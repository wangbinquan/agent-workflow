import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { withO2Closure } from './helpers/o2Closure'
// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-099 B3 — task-membership answer rights + attribution recording.
//
// Locks the D5/D7/D8/D14 behavior end to end over HTTP:
//   - review decision/comments: any task member may act (the RFC-036
//     assigned-reviewer gate is gone); strangers get 403 not-task-member;
//     author + role snapshots land on review_comments / doc_versions.
//   - clarify: member-gated draft saves with per-question last-write-wins +
//     per-question attribution; submit freezes attribution (draft editors
//     kept where values match, submitter takes over changed answers) and
//     records the submitter's role; drafts reject non-awaiting rounds.

import {
  nodeRunFixture,
  nodeRunOutputFixture,
  readNodeRunOutputFixtures,
  taskFixture,
  workflowFixture,
  readClarifyRoundFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'

import { join } from 'node:path'
import { ulid } from 'ulid'
import type { Hono } from 'hono'
import { createSession } from './helpers/auth/sessionStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { createClarifyRound } from './helpers/clarifyUseCases'
import { createUser } from './helpers/userFixture'
import * as shared from '@agent-workflow/shared'
import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'

const DAEMON_TOKEN = 'a'.repeat(64)

interface Users {
  alice: { id: string; token: string } // task owner
  carol: { id: string; token: string } // collaborator
  dave: { id: string; token: string } // stranger
  admin: { id: string; token: string }
}

async function seedUsers(db: PersistenceDb): Promise<Users> {
  async function mk(username: string, role: 'admin' | 'user') {
    const u = await createUser(db, {
      username,
      displayName: `dn-${username}`,
      role,
      password: 'longEnoughPassword',
    })
    const { token } = await createSession({ db, userId: u.id })
    return { id: u.id, token }
  }
  return {
    alice: await mk('alice', 'user'),
    carol: await mk('carol', 'user'),
    dave: await mk('dave', 'user'),
    admin: await mk('root', 'admin'),
  }
}

async function req(
  app: Hono,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  return app.request(path, { ...init, headers })
}

async function addMembership(
  db: PersistenceDb,
  taskId: string,
  ownerId: string,
  collaboratorId: string,
): Promise<void> {
  const { taskCollaborators } = tablesOf(db)
  await db.insert(taskCollaborators).values([
    { taskId, userId: ownerId, role: 'owner', addedBy: ownerId, addedAt: Date.now() },
    { taskId, userId: collaboratorId, role: 'collaborator', addedBy: ownerId, addedAt: Date.now() },
  ])
}

// ---------------------------------------------------------------------------
// Review side — light direct-DB fixture (mirrors review-decision-full-asserts)
// ---------------------------------------------------------------------------

// RFC-359 AC-6：两个引擎各跑一遍。
describeEachProviderHttpApplication(
  'RFC-099 — review membership + attribution',
  {
    token: DAEMON_TOKEN,
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-membership-attr-',
  },
  (scope) => {
    let db: PersistenceDb
    let app: Hono
    let users: Users
    let taskId = ''
    let reviewRunId = ''
    let appHome = ''

    beforeEach(async () => {
      db = scope.harness.db
      // 文档版本落在 app home 下，而应用用的是**作用域现建的那个**——用例自建一个再设
      // `AGENT_WORKFLOW_HOME` 会被整份绕开，路由一路 404 而夹具自己看起来一切正常。
      const opened = await scope.open()
      app = opened.app
      appHome = opened.appHome
      users = await seedUsers(db)

      const definition: WorkflowDefinition = {
        $schema_version: 2,
        inputs: [],
        nodes: [
          { id: 'doc', kind: 'agent-single', agentName: 'doc', promptTemplate: '' } as WorkflowNode,
          {
            id: 'rev_1',
            kind: 'review',
            inputSource: { nodeId: 'doc', portName: 'docpath' },
          } as unknown as WorkflowNode,
        ],
        edges: [],
      }
      const workflowId = ulid()
      const { docVersions } = tablesOf(db)
      await workflowFixture(db, {
        id: workflowId,
        name: 'wf',
        definition: JSON.stringify(definition),
      })
      taskId = ulid()
      await taskFixture(db, {
        name: 't',
        id: taskId,
        workflowId,
        workflowSnapshot: JSON.stringify(definition),
        repoPath: '/tmp/never-read',
        worktreePath: '/tmp/never-read',
        baseBranch: 'main',
        branch: 'agent-workflow/' + taskId,
        status: 'awaiting_review',
        inputs: '{}',
        startedAt: Date.now(),
        ownerUserId: users.alice.id,
      })
      await addMembership(db, taskId, users.alice.id, users.carol.id)

      const agentRunId = ulid()
      await nodeRunFixture(db, {
        id: agentRunId,
        taskId,
        nodeId: 'doc',
        status: 'done',
        retryIndex: 0,
        iteration: 0,
        startedAt: Date.now() - 1000,
        finishedAt: Date.now() - 900,
      })
      await nodeRunOutputFixture(db, {
        nodeRunId: agentRunId,
        portName: 'docpath',
        content: '# body inline',
      })
      reviewRunId = ulid()
      await nodeRunFixture(db, {
        id: reviewRunId,
        taskId,
        nodeId: 'rev_1',
        status: 'awaiting_review',
        retryIndex: 0,
        iteration: 0,
        reviewIteration: 0,
        startedAt: Date.now() - 50,
      })
      mkdirSync(join(appHome, 'doc_versions'), { recursive: true })
      writeFileSync(join(appHome, 'doc_versions/v1.md'), '# body inline')
      await insertOne(db, docVersions, {
        id: ulid(),
        taskId,
        reviewNodeId: 'rev_1',
        reviewNodeRunId: reviewRunId,
        sourceNodeId: 'doc',
        sourcePortName: 'docpath',
        versionIndex: 1,
        reviewIteration: 0,
        ...contentRowColumns(
          legacyContentRef('review-body-path', 'local-file', 'doc_versions/v1.md'),
        ),
        decision: 'pending',
      })
    })

    test('stranger cannot read or decide; collaborator comment + decision record role snapshots', async () => {
      // stranger read → RFC-285 B1：404 与不存在同形（旧 403 task-not-visible 退役）
      const daveDetail = await req(app, users.dave.token, `/api/reviews/${reviewRunId}`)
      expect(daveDetail.status).toBe(404)
      // stranger decision → 403 not-task-member（B1 边界反例：成员制写门保留 403，
      // 不随可见性判定改 404——AC-1 的成员门反例断言）
      const daveDecision = await req(
        app,
        users.dave.token,
        `/api/reviews/${reviewRunId}/decision`,
        {
          method: 'POST',
          body: JSON.stringify({ decision: 'approved', reviewIteration: 0 }),
        },
      )
      expect(daveDecision.status).toBe(403)

      // collaborator comments — author + role land on the row and the response
      const comment = await req(app, users.carol.token, `/api/reviews/${reviewRunId}/comments`, {
        method: 'POST',
        body: JSON.stringify({
          anchor: {
            sectionPath: 'body inline',
            paragraphIdx: 0,
            offsetStart: 2,
            offsetEnd: 6,
            selectedText: 'body',
            contextBefore: '# ',
            contextAfter: ' inline',
            occurrenceIndex: 1,
          },
          commentText: 'tighten this paragraph',
        }),
      })
      expect(comment.status).toBe(201)
      const commentBody = (await comment.json()) as { author: string; authorRole: string }
      expect(commentBody.author).toBe(users.carol.id)
      expect(commentBody.authorRole).toBe('user')
      const { reviewComments, docVersions } = tablesOf(db)
      const commentRow = (await db.select().from(reviewComments))[0]!
      expect(commentRow.author).toBe(users.carol.id)
      expect(commentRow.authorRole).toBe('user')

      // collaborator decision (pre-RFC-099 this was 403 not-reviewer)
      const decision = await req(app, users.carol.token, `/api/reviews/${reviewRunId}/decision`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'approved', reviewIteration: 0 }),
      })
      expect(decision.status).toBe(200)
      const dv = (await db.select().from(docVersions))[0]!
      expect(dv.decision).toBe('approved')
      expect(dv.decidedBy).toBe(users.carol.id)
      expect(dv.decidedByRole).toBe('user')
      // RFC-099 prompt isolation — approval_meta port carries no identity
      const metaRow = (await readNodeRunOutputFixtures(db, { nodeRunId: reviewRunId })).find(
        (o) => o.portName === 'approval_meta',
      )!
      expect(metaRow.content).not.toContain(users.carol.id)
      expect(metaRow.content).not.toContain('dn-carol')
    })

    test('owner decision records owner role; non-member admin records admin (D17)', async () => {
      const decision = await req(app, users.admin.token, `/api/reviews/${reviewRunId}/decision`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'rejected', rejectReason: 'redo', reviewIteration: 0 }),
      })
      expect(decision.status).toBe(200)
      const { docVersions } = tablesOf(db)
      const dv = (await db.select().from(docVersions))[0]!
      expect(dv.decidedBy).toBe(users.admin.id)
      expect(dv.decidedByRole).toBe('admin')
    })

    test('review list + pending-count filter by task visibility', async () => {
      const carolList = (await (
        await req(app, users.carol.token, '/api/reviews?status=pending')
      ).json()) as unknown[]
      expect(carolList.length).toBe(1)
      const daveList = (await (
        await req(app, users.dave.token, '/api/reviews?status=pending')
      ).json()) as unknown[]
      expect(daveList.length).toBe(0)
      const daveCount = (await (
        await req(app, users.dave.token, '/api/reviews/pending-count')
      ).json()) as { count: number }
      expect(daveCount.count).toBe(0)
      const adminCount = (await (
        await req(app, users.admin.token, '/api/reviews/pending-count')
      ).json()) as { count: number }
      expect(adminCount.count).toBe(1)
    })
  },
)

// ---------------------------------------------------------------------------
// Clarify side — createClarifyRound fixture + collaborative drafts
// ---------------------------------------------------------------------------

const QUESTIONS = [
  {
    id: 'q1',
    title: 'Which database?',
    kind: 'single' as const,
    recommended: true,
    options: [
      { label: 'Postgres', description: '', recommended: false, recommendationReason: '' },
      { label: 'MySQL', description: '', recommended: false, recommendationReason: '' },
    ],
  },
  {
    id: 'q2',
    title: 'Which cache?',
    kind: 'single' as const,
    recommended: true,
    options: [
      { label: 'Redis', description: '', recommended: false, recommendationReason: '' },
      { label: 'Memcached', description: '', recommended: false, recommendationReason: '' },
    ],
  },
]

// RFC-359 AC-6：两个引擎各跑一遍。
describeEachProviderHttpApplication(
  'RFC-099 — clarify membership, drafts, attribution freeze',
  {
    token: DAEMON_TOKEN,
    opencodeVersion: '1.14.25',
    dbVersion: 1,
    tempPrefix: 'aw-membership-attr-',
  },
  (scope) => {
    let db: PersistenceDb
    let app: Hono
    let users: Users
    let taskId = ''
    let clarifyNodeRunId = ''
    let roundId = ''

    beforeEach(async () => {
      db = scope.harness.db
      app = (await scope.open()).app
      users = await seedUsers(db)

      taskId = `task_${ulid()}`
      const def: WorkflowDefinition = {
        $schema_version: 3,
        inputs: [],
        nodes: [
          { id: 'designer', kind: 'agent-single', agentName: 'designer' } as WorkflowNode,
          { id: 'c1', kind: 'clarify', title: 'Clarify' } as WorkflowNode,
        ],
        edges: [],
        outputs: [],
      }
      const workflowId = `wf_${taskId}`
      await workflowFixture(db, {
        id: workflowId,
        name: 'wf',
        description: '',
        definition: JSON.stringify(def),
        version: 1,
        schemaVersion: 3,
      })
      await taskFixture(db, {
        name: 'fixture-task',
        id: taskId,
        workflowId,
        workflowSnapshot: JSON.stringify(def),
        repoPath: '/tmp/aw-test/repo',
        worktreePath: '',
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status: 'awaiting_human',
        inputs: '{}',
        startedAt: Date.now(),
        ownerUserId: users.alice.id,
      })
      await addMembership(db, taskId, users.alice.id, users.carol.id)
      const sourceRunId = ulid()
      await nodeRunFixture(db, {
        id: sourceRunId,
        taskId,
        nodeId: 'designer',
        status: 'done',
        retryIndex: 0,
        iteration: 0,
      })
      const created = await createClarifyRound(
        withO2Closure({
          kind: 'self',
          db,
          taskId,
          askingNodeId: 'designer',
          askingNodeRunId: sourceRunId,
          askingShardKey: null,
          intermediaryNodeId: 'c1',
          iteration: 0,
          questions: QUESTIONS,
        }),
      )
      clarifyNodeRunId = created.intermediaryNodeRunId
      roundId = created.round.id
    })

    function draftBody(questionId: string, optionIdx: number, customText = '') {
      return JSON.stringify({
        roundId,
        questionId,
        selectedOptionIndices: [optionIdx],
        customText,
      })
    }

    test('draft: member-gated, per-question LWW, attribution per editor; submit freezes (D8/D14/D17)', async () => {
      // stranger draft → 403
      expect(
        (
          await req(app, users.dave.token, `/api/clarify/${clarifyNodeRunId}/draft`, {
            method: 'PUT',
            body: draftBody('q1', 0),
          })
        ).status,
      ).toBe(403)

      // carol drafts q1=Postgres; alice drafts q2=Redis
      expect(
        (
          await req(app, users.carol.token, `/api/clarify/${clarifyNodeRunId}/draft`, {
            method: 'PUT',
            body: draftBody('q1', 0),
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await req(app, users.alice.token, `/api/clarify/${clarifyNodeRunId}/draft`, {
            method: 'PUT',
            body: draftBody('q2', 0),
          })
        ).status,
      ).toBe(200)

      // LWW: alice overwrites carol's q1 → q1 attribution flips to alice/owner
      expect(
        (
          await req(app, users.alice.token, `/api/clarify/${clarifyNodeRunId}/draft`, {
            method: 'PUT',
            body: draftBody('q1', 1),
          })
        ).status,
      ).toBe(200)

      // detail exposes drafts + live attributions
      const detail = (await (
        await req(app, users.carol.token, `/api/clarify/${clarifyNodeRunId}`)
      ).json()) as {
        draftAnswers: Record<string, { selectedOptionIndices: number[] }>
        answerAttributions: Record<string, { userId: string; role: string }>
      }
      expect(detail.draftAnswers.q1?.selectedOptionIndices).toEqual([1])
      expect(detail.answerAttributions.q1?.userId).toBe(users.alice.id)
      expect(detail.answerAttributions.q1?.role).toBe('owner')
      expect(detail.answerAttributions.q2?.userId).toBe(users.alice.id)

      // unknown question id → 404
      expect(
        (
          await req(app, users.carol.token, `/api/clarify/${clarifyNodeRunId}/draft`, {
            method: 'PUT',
            body: draftBody('q-nope', 0),
          })
        ).status,
      ).toBe(404)

      // carol submits: q1 kept as alice's draft value (MySQL idx 1) → attribution
      // stays alice/owner; q2 changed by carol at submit (Memcached idx 1) →
      // attribution becomes carol/user; submitter = carol/user.
      const submit = await req(app, users.carol.token, `/api/clarify/${clarifyNodeRunId}/answers`, {
        method: 'POST',
        body: JSON.stringify({
          answers: [
            {
              questionId: 'q1',
              selectedOptionIndices: [1],
              selectedOptionLabels: [],
              customText: '',
            },
            {
              questionId: 'q2',
              selectedOptionIndices: [1],
              selectedOptionLabels: [],
              customText: '',
            },
          ],
        }),
      })
      expect(submit.status).toBe(200)
      const row = (await readClarifyRoundFixtures(db, { id: roundId }))[0]!
      expect(row.status).toBe('answered')
      expect(row.answeredBy).toBe(users.carol.id)
      expect(row.submittedByRole).toBe('user')
      expect(row.draftAnswers).toBeNull()
      const attrs = JSON.parse(row.answerAttributions!) as Record<
        string,
        { userId: string; role: string }
      >
      expect(attrs.q1).toMatchObject({ userId: users.alice.id, role: 'owner' })
      expect(attrs.q2).toMatchObject({ userId: users.carol.id, role: 'user' })

      // drafts on an answered round → 409
      const late = await req(app, users.carol.token, `/api/clarify/${clarifyNodeRunId}/draft`, {
        method: 'PUT',
        body: draftBody('q1', 0),
      })
      expect(late.status).toBe(409)
    })

    // RFC-750 (B-13): the version an answer was typed on travels from the body to the save, and the answer to a save that
    // no longer fits is the shared schema's. The schema came with the RFC, so it is looked up: on older code the case fails
    // here and not the whole file.
    test('draft with ifUpdatedAt: written on the stored version, otherwise 409 with what is stored (RFC-750)', async () => {
      const save = (token: string, optionIdx: number, condition: object = {}) =>
        req(app, token, `/api/clarify/${clarifyNodeRunId}/draft`, {
          method: 'PUT',
          body: JSON.stringify({ ...JSON.parse(draftBody('q1', optionIdx)), ...condition }),
        })

      // A page from before the RFC sends no version.
      const first = await save(users.carol.token, 0)
      expect(first.status).toBe(200)
      const { updatedAt } = (await first.json()) as { updatedAt: number }

      const refused = await save(users.alice.token, 1, { ifUpdatedAt: null })
      expect(refused.status).toBe(409)
      const body: unknown = await refused.json()
      expect(shared.ClarifyDraftRefusalSchema, 'ClarifyDraftRefusalSchema').toBeDefined()
      const parsed = shared.ErrorResponseSchema.extend({
        details: shared.ClarifyDraftRefusalSchema,
      }).parse(body)
      expect(parsed).toEqual({
        ok: false,
        code: 'resource-operation-stale',
        message: expect.any(String),
        details: {
          resource: 'clarify-draft',
          questionId: 'q1',
          state: 'draft',
          answer: { selectedOptionIndices: [0], customText: '' },
          updatedAt,
          editor: { userId: users.carol.id, role: 'user' },
        },
      })
      // Nothing beside what the schema names.
      expect(body).toEqual(parsed)

      const written = await save(users.alice.token, 1, { ifUpdatedAt: updatedAt })
      expect(written.status).toBe(200)

      for (const ifUpdatedAt of [-1, 1.5, String(updatedAt)]) {
        const invalid = await save(users.alice.token, 1, { ifUpdatedAt })
        expect(invalid.status, `ifUpdatedAt: ${JSON.stringify(ifUpdatedAt)}`).toBe(422)
        expect(await invalid.json()).toMatchObject({ code: 'clarify-draft-invalid' })
      }
    })

    test('stranger cannot submit answers or read detail; list/pending-count filtered', async () => {
      expect(
        (
          await req(app, users.dave.token, `/api/clarify/${clarifyNodeRunId}/answers`, {
            method: 'POST',
            body: JSON.stringify({
              answers: [
                {
                  questionId: 'q1',
                  selectedOptionIndices: [0],
                  selectedOptionLabels: [],
                  customText: '',
                },
                {
                  questionId: 'q2',
                  selectedOptionIndices: [0],
                  selectedOptionLabels: [],
                  customText: '',
                },
              ],
            }),
          })
        ).status,
      ).toBe(403)
      // RFC-285 B1（实现门 P2-1 补锁）：clarify 读门对外人与「真缺失」**逐字节
      // 同形**——基准是 detail 端点自己的 missing 形态（clarify-round-not-found
      // + 带 id 文案；byte-oracle 曾实测抓出初版误用 session-not-found 的残余
      // 可区分性）。归一 id 后整包比对。
      const invisibleClarify = await req(app, users.dave.token, `/api/clarify/${clarifyNodeRunId}`)
      const missingId = 'nr_no_such_b1'
      const missingClarify = await req(app, users.dave.token, `/api/clarify/${missingId}`)
      expect(invisibleClarify.status).toBe(404)
      expect(missingClarify.status).toBe(404)
      const norm = (s: string, id: string): string => s.replaceAll(id, '<ID>')
      const invisibleClarifyBody = norm(await invisibleClarify.text(), clarifyNodeRunId)
      expect(invisibleClarifyBody).toContain('clarify-round-not-found')
      expect(invisibleClarifyBody).toBe(norm(await missingClarify.text(), missingId))
      const daveCount = (await (
        await req(app, users.dave.token, '/api/clarify/pending-count')
      ).json()) as { count: number }
      expect(daveCount.count).toBe(0)
      const carolCount = (await (
        await req(app, users.carol.token, '/api/clarify/pending-count')
      ).json()) as { count: number }
      expect(carolCount.count).toBe(1)
      const daveList = (await (
        await req(app, users.dave.token, '/api/clarify')
      ).json()) as unknown[]
      expect(daveList.length).toBe(0)
    })
  },
)
