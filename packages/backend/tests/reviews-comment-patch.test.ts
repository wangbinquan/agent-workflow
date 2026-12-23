import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import {
  databaseContentText,
  contentRowColumns,
} from '@/platform/content/infrastructure/contentStore'
import { inlineContentColumns } from './helpers/inlineContentColumns'
import { legacyContentRef } from '@/platform/content/contentRef'

// Locks in RFC-009-T1: PATCH /api/reviews/:nodeRunId/comments/:commentId.
//
// Coverage:
//   - 200 happy path: awaiting review + valid body → update + return new row
//   - 422 invalid body: zod rejects empty commentText (ValidationError handler)
//   - 404 not found: bad commentId / mismatched nodeRunId / dangling row
//   - 409 conflict: doc_version.decision !== 'pending' (already approved /
//     rejected / iterated)
//   - ws broadcast: emitReviewCommentUpdatedEvent fires on success
//
// Test harness seeds rows directly (workflow → task → node_run → doc_version
// → review_comment) so we don't have to spin up the scheduler. The service
// function is the source of truth for the 200/404/409 branches; the route is
// covered once via app.fetch for the happy path + 400 validation.
//
// RFC-359 AC-6：整份文件跑双引擎——`seed` 只收 harness 现建的库句柄，不再自建 SQLite 内存库。
// 每次 `seed` 用一组新 id：同一个用例里连着种两份夹具（作者矩阵那两条）在共库上会撞主键，
// 而合一前每次 `createInMemoryDb` 都是一个新库，天然不会。

import { nodeRunFixture, patchTaskFixture, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  type ProviderHttpApplicationInput,
  createProviderHttpApplication,
  type ProviderHttpApplication,
} from './helpers/providerHttpApplication'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { eq } from 'drizzle-orm'
import { deleteReviewComment, updateReviewCommentText } from './helpers/reviewUseCases'
import { ConflictError, NotFoundError } from '../src/platform/errors/domainErrors'
import { installCommittedEventProjectionHarness } from './helpers/committedEventHarness'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'

import { mkdtempSync as createFixtureDirectory, rmSync as removeFixtureDirectory } from 'node:fs'
import { tmpdir as fixtureTmpDirectory } from 'node:os'
import { join as joinFixturePath } from 'node:path'
import { testTaskRealtimeTopic } from './helpers/realtimeTopics'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

/** RFC-669: the task topic the projection harness publishes on (the module singleton's role before). */
const taskTopic = testTaskRealtimeTopic()

interface Seed {
  db: PersistenceDb
  taskId: string
  nodeRunId: string
  docVersionId: string
  commentId: string
}

let fixtureOrdinal = 0

async function seed(
  db: PersistenceDb,
  opts: { decision?: 'pending' | 'approved' } = {},
): Promise<Seed> {
  const decision = opts.decision ?? 'pending'
  const ordinal = (fixtureOrdinal += 1)
  const workflowId = `wf_test_${ordinal}`
  const taskId = `task_test_${ordinal}`
  const nodeRunId = `run_test_${ordinal}`
  const docVersionId = `dv_test_${ordinal}`
  const commentId = `cmt_test_${ordinal}`

  const { docVersions, reviewComments } = tablesOf(db)
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    description: '',
    version: 1,
    schemaVersion: 2,
    definition: JSON.stringify({ $schema_version: 2, nodes: [], edges: [], inputs: [] }),
    createdAt: 1,
    updatedAt: 1,
  })
  await taskFixture(db, {
    name: 'fixture-task',

    id: taskId,
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/x',
    worktreePath: '/tmp/x',
    baseBranch: 'main',
    branch: 'agent-workflow/x',
    status: 'awaiting_review',
    inputs: '{}',
    startedAt: 1,
    // SQLite 的 `rfc328_tasks_lineage_after_insert` 会补这两列，PostgreSQL 按设计没有对应
    // 触发器——直插 `tasks` 的夹具自己给，两个引擎的物理行才一样。
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
  })
  await nodeRunFixture(db, {
    id: nodeRunId,
    taskId,
    nodeId: 'rev_1',
    iteration: 0,
    retryIndex: 0,
    reviewIteration: 0,
    status: 'awaiting_review',
  })
  await insertOne(db, docVersions, {
    id: docVersionId,
    taskId,
    reviewNodeId: 'rev_1',
    reviewNodeRunId: nodeRunId,
    sourceNodeId: 'designer',
    sourcePortName: 'design',
    versionIndex: 1,
    reviewIteration: 0,
    ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', 'irrelevant')),
    commentsJson: '[]',
    decision,
    createdAt: 1,
  })
  await insertOne(db, reviewComments, {
    id: commentId,
    docVersionId,
    anchorSectionPath: '# Design',
    anchorParagraphIdx: 0,
    anchorOffsetStart: 0,
    anchorOffsetEnd: 5,
    selectedText: 'Hello',
    contextBefore: '',
    contextAfter: '',
    occurrenceIndex: 1,
    ...inlineContentColumns(Buffer.from('original')),
    author: 'local',
    createdAt: 1,
  })

  return { db, taskId, nodeRunId, docVersionId, commentId }
}

// RFC-285 B6①：service 签名新增作者校验 authz——本文件既有用例全走 owner 旁路
// 保持原语义；作者矩阵的专项覆盖在 reviews-comment-patch 的 B6① describe。
const OWNER_AUTHZ = { actorUserId: 'u_owner_authz', role: 'owner' as const }

describeEachProvider('RFC-009-T1 updateReviewCommentText service', (harness) => {
  test('large comment edits and deletion release their prior publication without losing text', async () => {
    const fixture = await seed(harness.db)
    const { reviewComments, contentPublications } = tablesOf(harness.db)
    const large = '﻿' + 'long comment\r\n'.repeat(6000)
    const stored = async () =>
      (
        await harness.db
          .select()
          .from(reviewComments)
          .where(eq(reviewComments.id, fixture.commentId))
      )[0]!
    await updateReviewCommentText(
      harness.db,
      taskExecutionParticipants,
      fixture.nodeRunId,
      fixture.commentId,
      large,
      OWNER_AUTHZ,
    )
    const first = await stored()
    expect(await databaseContentText(harness.db, first)).toBe(large)
    expect(JSON.parse(first.contentRefJson).kind).toBe('database-bytes')
    await updateReviewCommentText(
      harness.db,
      taskExecutionParticipants,
      fixture.nodeRunId,
      fixture.commentId,
      'short',
      OWNER_AUTHZ,
    )
    expect(await databaseContentText(harness.db, await stored())).toBe('short')
    expect(JSON.parse((await stored()).contentRefJson).kind).toBe('inline')
    expect((await harness.db.select().from(contentPublications)).map((row) => row.state)).toEqual([
      'releasing',
    ])
    await updateReviewCommentText(
      harness.db,
      taskExecutionParticipants,
      fixture.nodeRunId,
      fixture.commentId,
      large,
      OWNER_AUTHZ,
    )
    const second = await stored()
    expect(JSON.parse(second.contentRefJson).contentId).not.toBe(
      JSON.parse(first.contentRefJson).contentId,
    )
    expect(await databaseContentText(harness.db, second)).toBe(large)
    await deleteReviewComment(
      harness.db,
      taskExecutionParticipants,
      fixture.nodeRunId,
      fixture.commentId,
      OWNER_AUTHZ,
    )
    expect((await harness.db.select().from(contentPublications)).map((row) => row.state)).toEqual([
      'releasing',
      'releasing',
    ])
    expect(await stored()).toBeUndefined()
  })

  test('two large PATCHes release the immediately preceding content; DELETE leaves no ready orphan', async () => {
    const fixture = await seed(harness.db)
    await Promise.all([
      updateReviewCommentText(
        harness.db,
        taskExecutionParticipants,
        fixture.nodeRunId,
        fixture.commentId,
        'a'.repeat(70_000),
        OWNER_AUTHZ,
      ),
      updateReviewCommentText(
        harness.db,
        taskExecutionParticipants,
        fixture.nodeRunId,
        fixture.commentId,
        'b'.repeat(70_000),
        OWNER_AUTHZ,
      ),
    ])
    const { reviewComments, contentPublications } = tablesOf(harness.db)
    const [row] = await harness.db
      .select()
      .from(reviewComments)
      .where(eq(reviewComments.id, fixture.commentId))
    const publications = await harness.db.select().from(contentPublications)
    const ready = publications.filter((publication) => publication.state === 'ready')
    expect(ready).toHaveLength(1)
    expect(ready[0]!.contentId).toBe(JSON.parse(row!.contentRefJson).contentId)
    expect(publications.filter((publication) => publication.state === 'releasing')).toHaveLength(1)
    await Promise.allSettled([
      deleteReviewComment(
        harness.db,
        taskExecutionParticipants,
        fixture.nodeRunId,
        fixture.commentId,
        OWNER_AUTHZ,
      ),
      updateReviewCommentText(
        harness.db,
        taskExecutionParticipants,
        fixture.nodeRunId,
        fixture.commentId,
        'c'.repeat(70_000),
        OWNER_AUTHZ,
      ),
    ])
    expect(
      await harness.db
        .select()
        .from(reviewComments)
        .where(eq(reviewComments.id, fixture.commentId)),
    ).toEqual([])
    expect(
      (await harness.db.select().from(contentPublications)).filter(
        (publication) => publication.state === 'ready',
      ),
    ).toEqual([])
  })

  test('200 happy path — updates commentText, returns new row, fires ws event', async () => {
    const s = await seed(harness.db)
    const uninstallProjection = await installCommittedEventProjectionHarness(s.db, taskTopic)

    let captured: unknown = null
    const unsub = taskTopic.subscribe(taskTopic.keyOf(s.taskId), (evt) => {
      captured = evt
    })

    const updated = await updateReviewCommentText(
      s.db,
      taskExecutionParticipants,
      s.nodeRunId,
      s.commentId,
      'revised text',
      OWNER_AUTHZ,
    ).finally(() => {
      unsub()
      uninstallProjection()
    })

    expect(updated.commentText).toBe('revised text')
    expect(updated.id).toBe(s.commentId)
    expect(updated.anchor.selectedText).toBe('Hello')

    const { reviewComments } = tablesOf(s.db)
    const stored = await s.db
      .select()
      .from(reviewComments)
      .where(eq(reviewComments.id, s.commentId))
    expect(await databaseContentText(s.db, stored[0]!)).toBe('revised text')

    expect(captured).toMatchObject({
      type: 'review.comment_updated',
      nodeRunId: s.nodeRunId,
      docVersionId: s.docVersionId,
    })
  })

  test('404 — commentId does not exist', async () => {
    const s = await seed(harness.db)
    await expect(
      updateReviewCommentText(
        s.db,
        taskExecutionParticipants,
        s.nodeRunId,
        'cmt_missing',
        'x',
        OWNER_AUTHZ,
      ),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test('404 — nodeRunId mismatched (cross-review write)', async () => {
    const s = await seed(harness.db)
    await expect(
      updateReviewCommentText(
        s.db,
        taskExecutionParticipants,
        'run_other',
        s.commentId,
        'x',
        OWNER_AUTHZ,
      ),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test('409 — doc_version no longer pending (review already decided)', async () => {
    const s = await seed(harness.db, { decision: 'approved' })
    await expect(
      updateReviewCommentText(
        s.db,
        taskExecutionParticipants,
        s.nodeRunId,
        s.commentId,
        'too late',
        OWNER_AUTHZ,
      ),
    ).rejects.toBeInstanceOf(ConflictError)

    const { reviewComments } = tablesOf(s.db)
    // Original commentText untouched.
    const stored = await s.db
      .select()
      .from(reviewComments)
      .where(eq(reviewComments.id, s.commentId))
    expect(await databaseContentText(s.db, stored[0]!)).toBe('original')
  })
})

describeEachProvider('review comment ownership and terminal guards', (harness) => {
  test('delete refuses a comment owned by a different review and preserves it', async () => {
    const s = await seed(harness.db)
    const { docVersions, reviewComments } = tablesOf(s.db)
    await nodeRunFixture(s.db, {
      id: 'run_other',
      taskId: s.taskId,
      nodeId: 'rev_2',
      iteration: 0,
      retryIndex: 0,
      reviewIteration: 0,
      status: 'awaiting_review',
    })
    await insertOne(s.db, docVersions, {
      id: 'dv_other',
      taskId: s.taskId,
      reviewNodeId: 'rev_2',
      reviewNodeRunId: 'run_other',
      sourceNodeId: 'designer',
      sourcePortName: 'other',
      versionIndex: 1,
      reviewIteration: 0,
      ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', 'irrelevant')),
      commentsJson: '[]',
      decision: 'pending',
      createdAt: 1,
    })
    await insertOne(s.db, reviewComments, {
      id: 'cmt_other',
      docVersionId: 'dv_other',
      anchorSectionPath: '# Other',
      anchorParagraphIdx: 0,
      anchorOffsetStart: 0,
      anchorOffsetEnd: 5,
      selectedText: 'Other',
      contextBefore: '',
      contextAfter: '',
      occurrenceIndex: 1,
      ...inlineContentColumns(Buffer.from('belongs elsewhere')),
      author: 'local',
      createdAt: 1,
    })

    await expect(
      deleteReviewComment(s.db, taskExecutionParticipants, s.nodeRunId, 'cmt_other', OWNER_AUTHZ),
    ).rejects.toMatchObject({
      code: 'review-comment-not-found',
    })
    const preserved = await s.db
      .select()
      .from(reviewComments)
      .where(eq(reviewComments.id, 'cmt_other'))
    expect(preserved).toHaveLength(1)
  })

  test('terminal task rejects comment edits before touching the row', async () => {
    const s = await seed(harness.db)
    const { reviewComments } = tablesOf(s.db)
    await patchTaskFixture(s.db, { id: s.taskId }, { status: 'canceled' })

    await expect(
      updateReviewCommentText(
        s.db,
        taskExecutionParticipants,
        s.nodeRunId,
        s.commentId,
        'too late',
        OWNER_AUTHZ,
      ),
    ).rejects.toMatchObject({ code: 'task-terminal' })
    const stored = await s.db
      .select()
      .from(reviewComments)
      .where(eq(reviewComments.id, s.commentId))
    expect(await databaseContentText(s.db, stored[0]!)).toBe('original')
  })
})

describeEachProvider('RFC-009-T1 PATCH /api/reviews/:nodeRunId/comments/:id route', (harness) => {
  describe('fixture lifetime', () => {
    let application: ProviderHttpApplication | undefined
    let ownedHome: string | undefined
    let previousHome: string | undefined
    let homeAssigned = false
    async function composeProviderApp(input: ProviderHttpApplicationInput & { db: PersistenceDb }) {
      ownedHome = createFixtureDirectory(
        joinFixturePath(fixtureTmpDirectory(), 'rfc359-w49-review-'),
      )
      previousHome = process.env.AGENT_WORKFLOW_HOME
      scopedEnv.set('AGENT_WORKFLOW_HOME', ownedHome)
      homeAssigned = true
      application = await createProviderHttpApplication(harness, {
        token: input.token,
        configPath: joinFixturePath(ownedHome, 'config.json'),
        opencodeVersion: input.opencodeVersion,
        dbVersion: input.dbVersion,
        appHome: ownedHome,
      })
      return application.app
    }

    const HEADERS = { Authorization: 'Bearer tok' }
    let s: Seed
    beforeEach(async () => {
      s = await seed(harness.db)
    })
    afterEach(async () => {
      try {
        await application?.dispose()
      } finally {
        application = undefined
        if (homeAssigned) {
          if (previousHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
          else scopedEnv.set('AGENT_WORKFLOW_HOME', previousHome)
        }
        if (ownedHome !== undefined)
          removeFixtureDirectory(ownedHome, { recursive: true, force: true })
        ownedHome = undefined
        homeAssigned = false
      }
    })

    test('200 — round-trip via HTTP, response body matches db', async () => {
      const app = await composeProviderApp({
        secretBox: createSecretBoxFromKey(Buffer.alloc(32, 7)),
        token: 'tok',
        configPath: '',
        opencodeVersion: '1.14.99',
        dbVersion: 1,
        db: s.db,
      })
      const res = await app.fetch(
        new Request(`http://localhost/api/reviews/${s.nodeRunId}/comments/${s.commentId}`, {
          method: 'PATCH',
          headers: { ...HEADERS, 'content-type': 'application/json' },
          body: JSON.stringify({ commentText: 'edited via http' }),
        }),
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as { id: string; commentText: string }
      expect(body.commentText).toBe('edited via http')
      expect(body.id).toBe(s.commentId)

      const { reviewComments } = tablesOf(s.db)
      const stored = await s.db
        .select()
        .from(reviewComments)
        .where(eq(reviewComments.id, s.commentId))
      expect(await databaseContentText(s.db, stored[0]!)).toBe('edited via http')
    })

    test('422 — empty commentText rejected by zod (min length 1)', async () => {
      const app = await composeProviderApp({
        secretBox: createSecretBoxFromKey(Buffer.alloc(32, 7)),
        token: 'tok',
        configPath: '',
        opencodeVersion: '1.14.99',
        dbVersion: 1,
        db: s.db,
      })
      const res = await app.fetch(
        new Request(`http://localhost/api/reviews/${s.nodeRunId}/comments/${s.commentId}`, {
          method: 'PATCH',
          headers: { ...HEADERS, 'content-type': 'application/json' },
          body: JSON.stringify({ commentText: '' }),
        }),
      )
      // ValidationError surfaces as 422 in this project's error handler.
      expect(res.status).toBe(422)
    })
  })
})

// ---------------------------------------------------------------------------
// RFC-285 B6① —— 作者校验矩阵（此前 PATCH/DELETE 无 actor 入参：任何任务成员
// 可改/删他人评论的冒名洞）。角色语义：owner 与资源管理员（admin/manager）
// 旁路；普通协作者（'user'）只能动 author === 本人 的行；LOCAL_DECIDER
// 兜底行（'local'）不等于任何真实 user id ⇒ 自然 owner/admin-only（用户拍板）。
// ---------------------------------------------------------------------------

describeEachProvider('RFC-285 B6① — review comment authorship matrix', (harness) => {
  async function seedAuthored(author: string): Promise<Seed> {
    const s = await seed(harness.db)
    const { reviewComments } = tablesOf(s.db)
    await s.db.update(reviewComments).set({ author }).where(eq(reviewComments.id, s.commentId))
    return s
  }

  test('协作者改他人评论 → 403 review-comment-not-author，行不动', async () => {
    const s = await seedAuthored('u_author')
    await expect(
      updateReviewCommentText(s.db, taskExecutionParticipants, s.nodeRunId, s.commentId, 'hijack', {
        actorUserId: 'u_other',
        role: 'user',
      }),
    ).rejects.toMatchObject({ code: 'review-comment-not-author', category: 'forbidden' })
    const { reviewComments } = tablesOf(s.db)
    const row = (
      await s.db.select().from(reviewComments).where(eq(reviewComments.id, s.commentId))
    )[0]!
    expect(await databaseContentText(s.db, row)).toBe('original')
  })

  test('作者本人（user 角色）改自己的评论 → 成功', async () => {
    const s = await seedAuthored('u_author')
    const updated = await updateReviewCommentText(
      s.db,
      taskExecutionParticipants,
      s.nodeRunId,
      s.commentId,
      'mine',
      {
        actorUserId: 'u_author',
        role: 'user',
      },
    )
    expect(updated.commentText).toBe('mine')
  })

  test('节点评审人只能编辑自己的评论，不能删除任何评论或编辑他人评论', async () => {
    const own = await seedAuthored('u_reviewer')
    const updated = await updateReviewCommentText(
      own.db,
      taskExecutionParticipants,
      own.nodeRunId,
      own.commentId,
      'reviewer edit',
      { actorUserId: 'u_reviewer', role: 'reviewer' },
    )
    expect(updated.commentText).toBe('reviewer edit')
    await expect(
      deleteReviewComment(own.db, taskExecutionParticipants, own.nodeRunId, own.commentId, {
        actorUserId: 'u_reviewer',
        role: 'reviewer',
      }),
    ).rejects.toMatchObject({ code: 'review-comment-delete-not-allowed', category: 'forbidden' })
    const { reviewComments } = tablesOf(own.db)
    expect(
      await own.db.select().from(reviewComments).where(eq(reviewComments.id, own.commentId)),
    ).toHaveLength(1)

    const other = await seedAuthored('u_other')
    await expect(
      updateReviewCommentText(
        other.db,
        taskExecutionParticipants,
        other.nodeRunId,
        other.commentId,
        'hijack',
        {
          actorUserId: 'u_reviewer',
          role: 'reviewer',
        },
      ),
    ).rejects.toMatchObject({ code: 'review-comment-not-author', category: 'forbidden' })
    await expect(
      deleteReviewComment(other.db, taskExecutionParticipants, other.nodeRunId, other.commentId, {
        actorUserId: 'u_reviewer',
        role: 'reviewer',
      }),
    ).rejects.toMatchObject({ code: 'review-comment-delete-not-allowed', category: 'forbidden' })
  })

  test('任务 owner 或显式 resource-acl:bypass 可改他人评论', async () => {
    for (const authz of [
      { role: 'owner' as const, resourceAclBypass: false },
      { role: 'user' as const, resourceAclBypass: true },
    ]) {
      const s = await seedAuthored('u_author')
      const marker = authz.role === 'owner' ? 'owner' : 'acl-bypass'
      const updated = await updateReviewCommentText(
        s.db,
        taskExecutionParticipants,
        s.nodeRunId,
        s.commentId,
        `by-${marker}`,
        {
          actorUserId: 'u_priv',
          ...authz,
        },
      )
      expect(updated.commentText).toBe(`by-${marker}`)
    }
  })

  test('LOCAL_DECIDER 兜底行：协作者 403（即便自称 local）、owner 可动（Q 拍板 owner/admin-only）', async () => {
    const s = await seedAuthored('local')
    await expect(
      updateReviewCommentText(s.db, taskExecutionParticipants, s.nodeRunId, s.commentId, 'x', {
        actorUserId: 'u_random',
        role: 'user',
      }),
    ).rejects.toMatchObject({ code: 'review-comment-not-author' })
    const ok = await updateReviewCommentText(
      s.db,
      taskExecutionParticipants,
      s.nodeRunId,
      s.commentId,
      'owner-touch',
      {
        actorUserId: 'u_owner',
        role: 'owner',
      },
    )
    expect(ok.commentText).toBe('owner-touch')
  })

  test('delete 同矩阵：协作者删他人 403、作者删自己成功', async () => {
    const s = await seedAuthored('u_author')
    await expect(
      deleteReviewComment(s.db, taskExecutionParticipants, s.nodeRunId, s.commentId, {
        actorUserId: 'u_other',
        role: 'user',
      }),
    ).rejects.toMatchObject({ code: 'review-comment-not-author' })
    await deleteReviewComment(s.db, taskExecutionParticipants, s.nodeRunId, s.commentId, {
      actorUserId: 'u_author',
      role: 'user',
    })
    const { reviewComments } = tablesOf(s.db)
    const rows = await s.db.select().from(reviewComments).where(eq(reviewComments.id, s.commentId))
    expect(rows.length).toBe(0)
  })

  // B6① 冻结回归锁（v1 虚项降级产物）：update/delete 对 decided 行的 409 对称
  // 冻结由上方既有「409 conflict」用例双向锁定——此处只锁语序：作者校验在
  // 冻结判之后（decided 行对任何人都是 409，绝不因作者不符而先泄 403）。
  test('冻结优先于作者校验：decided 行对非作者也是 409 而非 403', async () => {
    const s = await seed(harness.db, { decision: 'approved' })
    await expect(
      updateReviewCommentText(s.db, taskExecutionParticipants, s.nodeRunId, s.commentId, 'x', {
        actorUserId: 'u_other',
        role: 'user',
      }),
    ).rejects.toMatchObject({ code: 'review-not-awaiting', category: 'conflict' })
  })
})
