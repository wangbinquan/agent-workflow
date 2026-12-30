import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { epoch2ReviewReader } from './helpers/epoch2RuntimePorts'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { withO2Closure, o2Ports } from './helpers/o2Closure'
// RFC-326 — batched decisions: comments[] + selections[] on the decision
// (proposal AC-14 / AC-15; design §4.2, §6.1 prepare B/C/D).
//
// WHY THIS FILE EXISTS (regression intent):
//   - AC-15: a batched iterate archives the batch together with the comments
//     posted one by one (commentsJson + decisionReason), and the upstream
//     re-run prompt (`buildReviewPromptContext`) carries ALL of them.
//   - AC-15: starting from every item `unselected`, one request with
//     selections[] + `approved` curates the round: the `accepted` /
//     `approval_meta` output rows equal — byte for byte — the subset computed
//     from the POST-batch view (`effectiveDvs`, design §6.1), and the judged rows
//     have selectionStale cleared. Reading the pre-batch rows instead (mutation
//     evidence ⑧) makes the "accepted" subset empty and this file red.
//   - AC-14: every refusal class (bad anchor, illegal selection target,
//     incomplete multi-doc approve, duplicate docVersionId, stale iteration,
//     non-member actor, closed source fence, terminal task, unnamed document)
//     is a 4xx with ZERO writes: the six persisted surfaces
//     (doc_versions / review_comments / node_runs / node_run_outputs /
//     merge_state / memory_distill_jobs) and the WS event count are compared
//     byte-for-byte before and after.
//
// RFC-359 AC-6：整份文件跑双引擎。库由 harness 现建（一个文件一个库、每个用例清回迁移态），
// 夹具只在那个库上种行；REST 那一组走 `describeEachProviderHttpApplication`——`AppDeps.db`
// 只收 SQLite 句柄，PostgreSQL 侧的应用必须由各自的组合根装配。

import {
  agentFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  patchTaskFixture,
  readNodeRunOutputFixtures,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { asc, eq } from 'drizzle-orm'
import type { Hono } from 'hono'
import { ulid } from 'ulid'
import {
  joinMarkdownDocs,
  type ReviewCommentAnchor,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@agent-workflow/shared'

import { buildActor, type Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { dispatchReviewNode } from './helpers/reviewUseCases'
import { addReviewComment, buildReviewPromptContext } from './helpers/reviewUseCases'
import { submitReviewDecision, type SubmitReviewDecisionArgs } from './helpers/reviewUseCases'
import { DomainError } from '../src/platform/errors/domainErrors'
import { installCommittedEventProjectionHarness } from './helpers/committedEventHarness'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { describeEachProviderHttpApplication } from './helpers/providerHttpApplicationScope'
import { httpStatusOf } from '@/platform/http/errorStatus'
import { testTaskRealtimeTopic } from './helpers/realtimeTopics'

/** RFC-669: the task topic the projection harness publishes on (the module singleton's role before). */
const taskTopic = testTaskRealtimeTopic()

const NOW = 1_700_000_000_000
const HEADERS = { Authorization: 'Bearer tok', 'content-type': 'application/json' }

// ---------------------------------------------------------------------------
// Six-surface snapshot + WS counter
// ---------------------------------------------------------------------------

interface Snapshot {
  docVersions: unknown[]
  reviewComments: unknown[]
  nodeRuns: unknown[]
  nodeRunOutputs: unknown[]
  mergeStates: unknown[]
  memoryDistillJobs: unknown[]
}

async function snapshot(db: PersistenceDb): Promise<Snapshot> {
  const { memoryDistillJobs } = tablesOf(db)
  const { docVersions, reviewComments } = tablesOf(db)
  const runs = await readNodeRunFixtures(db, undefined, {
    orderBy: [{ field: 'id', direction: 'asc' }],
  })
  return {
    docVersions: await db.select().from(docVersions).orderBy(asc(docVersions.id)),
    reviewComments: await db.select().from(reviewComments).orderBy(asc(reviewComments.id)),
    nodeRuns: runs,
    nodeRunOutputs: await readNodeRunOutputFixtures(db, undefined, {
      orderBy: [
        { field: 'nodeRunId', direction: 'asc' },
        { field: 'portName', direction: 'asc' },
      ],
    }),
    mergeStates: runs.map((r) => ({ id: r.id, mergeState: r.mergeState })),
    memoryDistillJobs: await db.select().from(memoryDistillJobs).orderBy(asc(memoryDistillJobs.id)),
  }
}

function countTaskEvents(taskId: string): {
  count: () => number
  types: string[]
  stop: () => void
} {
  const types: string[] = []
  const unsubscribe = taskTopic.subscribe(taskTopic.keyOf(taskId), (msg) => {
    types.push((msg as { type: string }).type)
  })
  return { count: () => types.length, types, stop: unsubscribe }
}

interface Refusal {
  code: string
  status: number
  message: string
  details: unknown
}

async function refusalOf(fn: () => Promise<unknown>): Promise<Refusal> {
  try {
    await fn()
  } catch (err) {
    if (err instanceof DomainError) {
      return {
        code: err.code,
        status: httpStatusOf(err),
        message: err.message,
        details: err.details,
      }
    }
    throw err
  }
  throw new Error('expected the decision to be refused')
}

function actorFor(id: string): Actor {
  return buildActor({
    user: { id, username: `u-${id}`, displayName: id, role: 'user', status: 'active' },
    source: 'session',
  })
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SINGLE_BODY = [
  '# Design v1',
  '',
  'The `order_status` enum should include partially_refunded.',
  '',
  '## Notes',
  '',
  'The export job reads the enum too.',
  '',
].join('\n')

/** harness 现建的库；每个用例前由 `seedFixture` 指过来。 */
let db: PersistenceDb

function seedFixture(providerHarness: ProviderHarness): void {
  db = providerHarness.db
}

interface SingleFixture {
  db: PersistenceDb
  appHome: string
  taskId: string
  reviewRunId: string
  docRunId: string
  dvId: string
  ownerId: string
  memberId: string
  strangerId: string
  cleanup: () => void
}

async function buildSingle(
  taskStatus: 'awaiting_review' | 'running' = 'awaiting_review',
  /** REST 那一组把夹具种进应用作用域自建的 app home（应用读的就是那一个）。 */
  homeOverride?: string,
): Promise<SingleFixture> {
  const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc326-batch-'))
  const appHome = homeOverride ?? join(tmp, 'appHome')
  mkdirSync(join(appHome, 'doc_versions'), { recursive: true })
  const uninstallProjection = await installCommittedEventProjectionHarness(db, taskTopic)

  const [ownerId, memberId, strangerId] = ['owner', 'member', 'stranger'].map(() => ulid())
  const { users, taskCollaborators } = tablesOf(db)
  const { docVersions } = tablesOf(db)
  await db.insert(users).values(
    [ownerId!, memberId!, strangerId!].map((id, i) => ({
      id,
      username: `u-${i}-${id.slice(-6)}`,
      displayName: id,
      role: 'user' as const,
      status: 'active' as const,
      createdAt: NOW,
      updatedAt: NOW,
    })),
  )
  await agentFixture(db, {
    id: ulid(),
    name: 'doc',
    description: '',
    outputs: JSON.stringify(['docpath']),
    permission: '{}',
    skills: '[]',
    frontmatterExtra: '{}',
    bodyMd: '',
  })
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
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    definition: JSON.stringify(definition),
  })
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId,
    workflowSnapshot: JSON.stringify(definition),
    repoPath: tmp,
    worktreePath: tmp,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: taskStatus,
    inputs: '{}',
    startedAt: NOW,
    ownerUserId: ownerId!,
    // SQLite 的 `rfc328_tasks_lineage_after_insert` 会补这两列，PostgreSQL 按设计没有对应
    // 触发器——直插 `tasks` 的夹具自己给，两个引擎的物理行才一样。
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
  })
  await db.insert(taskCollaborators).values([
    { taskId, userId: ownerId!, role: 'owner', addedBy: ownerId!, addedAt: NOW },
    { taskId, userId: memberId!, role: 'collaborator', addedBy: ownerId!, addedAt: NOW },
  ])
  const docRunId = ulid()
  await nodeRunFixture(db, {
    id: docRunId,
    taskId,
    nodeId: 'doc',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    startedAt: NOW - 1000,
    finishedAt: NOW - 900,
  })
  await nodeRunOutputFixture(db, {
    nodeRunId: docRunId,
    portName: 'docpath',
    content: SINGLE_BODY,
  })
  const reviewRunId = ulid()
  await nodeRunFixture(db, {
    id: reviewRunId,
    taskId,
    nodeId: 'rev_1',
    status: 'awaiting_review',
    retryIndex: 0,
    iteration: 0,
    reviewIteration: 0,
    startedAt: NOW - 50,
  })
  const dvId = ulid()
  const bodyPath = `doc_versions/${dvId}.md`
  writeFileSync(join(appHome, bodyPath), SINGLE_BODY)
  await insertOne(db, docVersions, {
    id: dvId,
    taskId,
    reviewNodeId: 'rev_1',
    reviewNodeRunId: reviewRunId,
    sourceNodeId: 'doc',
    sourcePortName: 'docpath',
    versionIndex: 1,
    reviewIteration: 0,
    ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', bodyPath)),
    decision: 'pending',
  })
  return {
    db,
    appHome,
    taskId,
    reviewRunId,
    docRunId,
    dvId,
    ownerId: ownerId!,
    memberId: memberId!,
    strangerId: strangerId!,
    cleanup: () => {
      // 库的生命周期归 harness；这里只收自己建的目录与挂在这个库上的投影泵（RFC-537）。
      uninstallProjection()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

const PATHS = ['cases/a.md', 'cases/b.md', 'cases/c.md']
const bodyFor = (p: string): string => `# Case ${p}\n\nsteps for ${p}\n`

interface MultiFixture {
  db: PersistenceDb
  appHome: string
  worktree: string
  taskId: string
  reviewRunId: string
  /** Pending members in item order (a, b, c). */
  docs: PersistenceTables['docVersions']['$inferSelect'][]
  cleanup: () => void
}

/** A real multi-document round produced by `dispatchReviewNode` (all items unselected). */
async function buildMulti(
  kind: 'list<path<md>>' | 'list<markdown>',
  taskStatus: 'awaiting_review' | 'running' = 'awaiting_review',
  /** 同 `buildSingle`：REST 那一组复用应用作用域自建的 app home。 */
  homeOverride?: string,
): Promise<MultiFixture> {
  const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc326-batch-multi-'))
  const appHome = homeOverride ?? join(tmp, 'appHome')
  const worktree = join(tmp, 'worktree')
  mkdirSync(appHome, { recursive: true })
  mkdirSync(worktree, { recursive: true })
  const uninstallProjection = await installCommittedEventProjectionHarness(db, taskTopic)
  const caseGenId = ulid()
  const { docVersions } = tablesOf(db)
  await agentFixture(db, {
    id: caseGenId,
    name: 'caseGen',
    description: '',
    outputs: JSON.stringify(['cases']),
    permission: '{}',
    skills: '[]',
    frontmatterExtra: JSON.stringify({ outputKinds: { cases: kind } }),
    bodyMd: '',
  })
  const definition: WorkflowDefinition = {
    $schema_version: 4,
    inputs: [],
    nodes: [
      {
        id: 'src',
        kind: 'agent-single',
        agentId: caseGenId,
        agentName: 'caseGen',
        promptTemplate: '',
      } as WorkflowNode,
      {
        id: 'rev_1',
        kind: 'review',
        inputSource: { nodeId: 'src', portName: 'cases' },
      } as unknown as WorkflowNode,
    ],
    edges: [],
  }
  const workflowId = ulid()
  await workflowFixture(db, {
    id: workflowId,
    name: 'w',
    description: '',
    definition: JSON.stringify(definition),
    version: 1,
  })
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    name: 'multidoc',
    workflowId,
    workflowSnapshot: JSON.stringify(definition),
    repoPath: worktree,
    worktreePath: worktree,
    baseBranch: 'main',
    branch: 'agent-workflow/' + taskId,
    status: taskStatus,
    inputs: '{}',
    startedAt: NOW,
    // 同 buildSingle：PostgreSQL 没有 SQLite 那条血缘回填触发器，夹具自己给。
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
  })
  const srcRunId = ulid()
  await nodeRunFixture(db, {
    id: srcRunId,
    taskId,
    nodeId: 'src',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    startedAt: NOW,
    finishedAt: NOW,
  })
  const content =
    kind === 'list<path<md>>' ? PATHS.join('\n') : joinMarkdownDocs(PATHS.map(bodyFor))
  await nodeRunOutputFixture(db, { nodeRunId: srcRunId, portName: 'cases', content })
  for (const p of PATHS) {
    const abs = join(worktree, p)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, bodyFor(p), 'utf8')
  }
  const task = (await readTaskFixtures(db, { id: taskId }))[0]!
  const r = await dispatchReviewNode(
    withO2Closure({
      db,
      taskId,
      scopeRoot: task.worktreePath,
      appHome,
      definition,
      node: definition.nodes.find((n) => n.id === 'rev_1')!,
      iteration: 0,
    }),
  )
  if (r.kind !== 'awaiting_review') throw new Error(`dispatch → ${JSON.stringify(r)}`)
  const docs = await db
    .select()
    .from(docVersions)
    .where(eq(docVersions.taskId, taskId))
    .orderBy(asc(docVersions.itemIndex))
  if (docs.length !== 3) throw new Error(`expected 3 pending items, got ${docs.length}`)
  return {
    db,
    appHome,
    worktree,
    taskId,
    reviewRunId: docs[0]!.reviewNodeRunId,
    docs,
    cleanup: () => {
      // 库的生命周期归 harness；这里只收自己建的目录与挂在这个库上的投影泵（RFC-537）。
      uninstallProjection()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

function webAnchor(body: string, quote: string, occurrence = 1): ReviewCommentAnchor {
  let offset = -1
  for (let i = 0; i < occurrence; i++) offset = body.indexOf(quote, offset + 1)
  if (offset < 0) throw new Error(`fixture: '${quote}' #${occurrence} not in body`)
  return {
    sectionPath: '',
    paragraphIdx: 0,
    offsetStart: offset,
    offsetEnd: offset + quote.length,
    selectedText: quote,
    contextBefore: body.slice(Math.max(0, offset - 30), offset),
    contextAfter: body.slice(offset + quote.length, offset + quote.length + 30),
    occurrenceIndex: occurrence,
  }
}

// ---------------------------------------------------------------------------
// AC-15 — batched iterate carries every comment into the archive + re-run prompt
// ---------------------------------------------------------------------------

describeEachProvider('RFC-326 评审批量决定（双引擎）', (providerHarness) => {
  beforeEach(() => {
    seedFixture(providerHarness)
  })

  describe('RFC-326 AC-15 — batched iterate', () => {
    let f: SingleFixture
    let events: ReturnType<typeof countTaskEvents>
    afterEach(() => {
      events?.stop()
      f?.cleanup()
    })

    test('batch comments join the earlier one-by-one comment in commentsJson / decisionReason / the re-run prompt', async () => {
      f = await buildSingle()
      events = countTaskEvents(f.taskId)
      const earlier = await addReviewComment({
        taskExecutionParticipants,
        reviewReader: epoch2ReviewReader(f.db, f.appHome),

        db: f.db,
        appHome: f.appHome,
        nodeRunId: f.reviewRunId,
        anchorRequest: { quote: 'partially_refunded' },
        commentText: 'ONE: name the state',
      })
      expect(earlier.warnings).toEqual([])

      const result = await submitReviewDecision(
        withO2Closure({
          db: f.db,
          appHome: f.appHome,
          nodeRunId: f.reviewRunId,
          decision: 'iterated',
          expectedReviewIteration: 0,
          author: 'reviewer',
          comments: [
            { commentText: 'TWO: also the export job', anchorRequest: { quote: 'export job' } },
            { commentText: 'THREE: web form', anchor: webAnchor(SINGLE_BODY, 'Design v1') },
            // Exact duplicate of TWO inside the same batch → skipped, not double-posted.
            { commentText: 'TWO: also the export job', anchorRequest: { quote: 'export job' } },
          ],
        }),
      )
      expect(result.batch).toEqual({
        commentsAdded: 2,
        commentsSkippedAsDuplicate: 1,
        selectionsApplied: 0,
      })
      expect(result.reviewIteration).toBe(1)
      expect(result.resumeRequired).toBe(true)

      const { docVersions, reviewComments, nodeRuns } = tablesOf(f.db)
      const dv = (await f.db.select().from(docVersions).where(eq(docVersions.id, f.dvId)))[0]!
      expect(dv.decision).toBe('iterated')
      const archived = JSON.parse(dv.commentsJson) as Array<{
        commentText: string
        anchor: ReviewCommentAnchor
      }>
      // Archive order is (anchorParagraphIdx, anchorOffsetStart) — the same order
      // the page lists comments in. No sorting on either side: reversing the
      // comparator must turn this red.
      const offsetOf = (text: string): number => SINGLE_BODY.indexOf(text)
      expect(offsetOf('Design v1')).toBeLessThan(offsetOf('partially_refunded'))
      expect(offsetOf('partially_refunded')).toBeLessThan(offsetOf('export job'))
      expect(archived.map((c) => [c.commentText, c.anchor.offsetStart])).toEqual([
        ['THREE: web form', offsetOf('Design v1')],
        ['ONE: name the state', offsetOf('partially_refunded')],
        ['TWO: also the export job', offsetOf('export job')],
      ])
      for (const text of ['ONE: name the state', 'TWO: also the export job', 'THREE: web form']) {
        expect(dv.decisionReason ?? '').toContain(text)
      }
      // Row-side comments are archived away; the review row re-opened at iteration 1.
      expect(await f.db.select().from(reviewComments)).toEqual([])
      const run = (
        await f.db
          .select(nodeRunFixtureColumns(f.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.id, f.reviewRunId))
      )[0]!
      expect(run.status).toBe('pending')
      expect(run.reviewIteration).toBe(1)

      // The upstream re-run prompt sees ALL comments.
      const ctx = await buildReviewPromptContext(
        f.db,
        taskExecutionParticipants,
        f.appHome,
        'doc',
        f.taskId,
        0,
        o2Ports(f.db).upstreamAgents,
      )
      expect(ctx?.comments ?? '').toContain('ONE: name the state')
      expect(ctx?.comments ?? '').toContain('TWO: also the export job')
      expect(ctx?.comments ?? '').toContain('THREE: web form')

      // Events: the one-by-one comment, the two batch comments, the decision.
      expect(events.types.filter((t) => t === 'review.comment_added').length).toBe(3)
      expect(events.types.at(-1)).toBe('review.decision_made')
    })

    test('a batch comment identical to an existing row is skipped, not duplicated', async () => {
      f = await buildSingle()
      await addReviewComment({
        taskExecutionParticipants,
        reviewReader: epoch2ReviewReader(f.db, f.appHome),

        db: f.db,
        appHome: f.appHome,
        nodeRunId: f.reviewRunId,
        anchorRequest: { quote: 'partially_refunded' },
        commentText: 'same',
      })
      const result = await submitReviewDecision(
        withO2Closure({
          db: f.db,
          appHome: f.appHome,
          nodeRunId: f.reviewRunId,
          decision: 'approved',
          expectedReviewIteration: 0,
          comments: [{ commentText: 'same', anchorRequest: { quote: 'partially_refunded' } }],
        }),
      )
      expect(result.batch).toEqual({
        commentsAdded: 0,
        commentsSkippedAsDuplicate: 1,
        selectionsApplied: 0,
      })
      const { docVersions } = tablesOf(f.db)
      const dv = (await f.db.select().from(docVersions).where(eq(docVersions.id, f.dvId)))[0]!
      expect((JSON.parse(dv.commentsJson) as unknown[]).length).toBe(1)
    })

    test('a plain decision (no batch) reports no batch counters', async () => {
      f = await buildSingle()
      const result = await submitReviewDecision(
        withO2Closure({
          db: f.db,
          appHome: f.appHome,
          nodeRunId: f.reviewRunId,
          decision: 'approved',
          expectedReviewIteration: 0,
        }),
      )
      expect(result.batch).toBeUndefined()
    })
  })

  // ---------------------------------------------------------------------------
  // AC-15 — selections[] + approved from an all-unselected round
  // ---------------------------------------------------------------------------

  describe('RFC-326 AC-15 — selections[] + approved curate the round in one request', () => {
    let m: MultiFixture
    let events: ReturnType<typeof countTaskEvents>
    afterEach(() => {
      events?.stop()
      m?.cleanup()
    })

    test('list<path<md>>: the accepted subset is computed from the batched view', async () => {
      m = await buildMulti('list<path<md>>')
      events = countTaskEvents(m.taskId)
      expect(m.docs.map((d) => d.selection)).toEqual(['unselected', 'unselected', 'unselected'])
      const [a, b, c] = m.docs as [
        PersistenceTables['docVersions']['$inferSelect'],
        PersistenceTables['docVersions']['$inferSelect'],
        PersistenceTables['docVersions']['$inferSelect'],
      ]

      const result = await submitReviewDecision(
        withO2Closure({
          db: m.db,
          appHome: m.appHome,
          nodeRunId: m.reviewRunId,
          decision: 'approved',
          expectedReviewIteration: 0,
          selections: [
            { docVersionId: a.id, selection: 'accepted' },
            { docVersionId: b.id, selection: 'not_accepted' },
            { docVersionId: c.id, selection: 'accepted' },
          ],
        }),
      )
      expect(result.batch).toEqual({
        commentsAdded: 0,
        commentsSkippedAsDuplicate: 0,
        selectionsApplied: 3,
      })

      const { docVersions, nodeRuns } = tablesOf(m.db)
      const outs = await readNodeRunOutputFixtures(m.db, { nodeRunId: m.reviewRunId })
      const byPort = new Map(outs.map((o) => [o.portName, o]))
      expect(byPort.get('accepted')?.content).toBe('cases/a.md\ncases/c.md')
      expect(byPort.get('accepted')?.kind).toBe('list<path<md>>')
      const meta = JSON.parse(byPort.get('approval_meta')!.content) as Record<string, unknown>
      expect(meta).toMatchObject({
        decision: 'approved',
        itemCount: 3,
        acceptedCount: 2,
        acceptedItemIndices: [0, 2],
        reviewIteration: 0,
      })

      const rows = await m.db
        .select()
        .from(docVersions)
        .where(eq(docVersions.taskId, m.taskId))
        .orderBy(asc(docVersions.itemIndex))
      expect(rows.map((r) => [r.selection, r.selectionStale, r.decision])).toEqual([
        ['accepted', false, 'approved'],
        ['not_accepted', false, 'approved'],
        ['accepted', false, 'approved'],
      ])
      const run = (
        await m.db
          .select(nodeRunFixtureColumns(m.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.id, m.reviewRunId))
      )[0]!
      expect(run.status).toBe('done')
      expect(events.types.filter((t) => t === 'review.selection_changed').length).toBe(3)
      expect(events.types.at(-1)).toBe('review.decision_made')
    })

    test('list<markdown>: the accepted bodies are joined in item order', async () => {
      m = await buildMulti('list<markdown>')
      const [a, b, c] = m.docs as [
        PersistenceTables['docVersions']['$inferSelect'],
        PersistenceTables['docVersions']['$inferSelect'],
        PersistenceTables['docVersions']['$inferSelect'],
      ]
      await submitReviewDecision(
        withO2Closure({
          db: m.db,
          appHome: m.appHome,
          nodeRunId: m.reviewRunId,
          decision: 'approved',
          expectedReviewIteration: 0,
          selections: [
            { docVersionId: c.id, selection: 'accepted' },
            { docVersionId: a.id, selection: 'not_accepted' },
            { docVersionId: b.id, selection: 'accepted' },
          ],
        }),
      )
      const outs = await readNodeRunOutputFixtures(m.db, { nodeRunId: m.reviewRunId })
      const accepted = outs.find((o) => o.portName === 'accepted')!
      expect(accepted.kind).toBe('list<markdown>')
      expect(accepted.content).toBe(
        joinMarkdownDocs([bodyFor('cases/b.md'), bodyFor('cases/c.md')]),
      )
      const meta = JSON.parse(outs.find((o) => o.portName === 'approval_meta')!.content) as {
        acceptedItemIndices: number[]
      }
      expect(meta.acceptedItemIndices).toEqual([1, 2])
    })

    test('a stale inherited selection re-judged in the batch is no longer stale', async () => {
      m = await buildMulti('list<path<md>>')
      const [a, b, c] = m.docs as [
        PersistenceTables['docVersions']['$inferSelect'],
        PersistenceTables['docVersions']['$inferSelect'],
        PersistenceTables['docVersions']['$inferSelect'],
      ]
      const { docVersions } = tablesOf(m.db)
      await m.db
        .update(docVersions)
        .set({ selection: 'accepted', selectionStale: true })
        .where(eq(docVersions.id, a.id))
      await submitReviewDecision(
        withO2Closure({
          db: m.db,
          appHome: m.appHome,
          nodeRunId: m.reviewRunId,
          decision: 'approved',
          expectedReviewIteration: 0,
          selections: [
            { docVersionId: a.id, selection: 'accepted' },
            { docVersionId: b.id, selection: 'not_accepted' },
            { docVersionId: c.id, selection: 'not_accepted' },
          ],
        }),
      )
      const rowA = (await m.db.select().from(docVersions).where(eq(docVersions.id, a.id)))[0]!
      expect(rowA.selectionStale).toBe(false)
      const accepted = (await readNodeRunOutputFixtures(m.db, { nodeRunId: m.reviewRunId })).find(
        (o) => o.portName === 'accepted',
      )!
      expect(accepted.content).toBe('cases/a.md')
    })
  })

  // ---------------------------------------------------------------------------
  // AC-14 — every refusal is a 4xx with zero writes
  // ---------------------------------------------------------------------------

  describe('RFC-326 AC-14 — refusals write nothing (six surfaces + WS count)', () => {
    let f: SingleFixture
    let m: MultiFixture
    let events: ReturnType<typeof countTaskEvents>
    afterEach(() => {
      events?.stop()
      f?.cleanup()
      m?.cleanup()
    })

    async function expectZeroWrites(
      db: PersistenceDb,
      ev: ReturnType<typeof countTaskEvents>,
      run: () => Promise<unknown>,
    ): Promise<Refusal> {
      const before = await snapshot(db)
      const eventsBefore = ev.count()
      const refusal = await refusalOf(run)
      expect(await snapshot(db)).toEqual(before)
      expect(ev.count()).toBe(eventsBefore)
      return refusal
    }

    test('single-document: bad anchors, stale iteration, non-member, fence, terminal task', async () => {
      f = await buildSingle()
      events = countTaskEvents(f.taskId)
      const base: SubmitReviewDecisionArgs = withO2Closure({
        db: f.db,
        appHome: f.appHome,
        nodeRunId: f.reviewRunId,
        decision: 'iterated',
        expectedReviewIteration: 0,
      })
      const run = (extra: Partial<SubmitReviewDecisionArgs>) => () =>
        submitReviewDecision(withO2Closure({ ...base, ...extra }))

      const notFound = await expectZeroWrites(
        f.db,
        events,
        run({
          comments: [
            { commentText: 'ok', anchorRequest: { quote: 'export job' } },
            { commentText: 'bad', anchorRequest: { quote: 'never in the document' } },
          ],
        }),
      )
      expect(notFound.status).toBe(422)
      expect(notFound.code).toBe('review-anchor-not-found')
      expect(notFound.message.startsWith('comments[1]: ')).toBe(true)
      expect((notFound.details as { index: number }).index).toBe(1)

      const ambiguous = await expectZeroWrites(
        f.db,
        events,
        run({
          comments: [{ commentText: 'x', anchorRequest: { quote: 'enum' } }],
        }),
      )
      expect(ambiguous.code).toBe('review-anchor-ambiguous')
      expect((ambiguous.details as { candidates: unknown[] }).candidates.length).toBe(2)

      const both = await expectZeroWrites(
        f.db,
        events,
        run({
          comments: [
            {
              commentText: 'x',
              anchor: webAnchor(SINGLE_BODY, 'enum'),
              anchorRequest: { quote: 'enum' },
            },
          ],
        }),
      )
      expect(both.code).toBe('review-comment-invalid')
      expect(both.status).toBe(422)

      const webMissing = await expectZeroWrites(
        f.db,
        events,
        run({
          comments: [
            {
              commentText: 'x',
              anchor: { ...webAnchor(SINGLE_BODY, 'enum'), selectedText: 'nope-nope' },
            },
          ],
        }),
      )
      expect(webMissing.code).toBe('anchor-selection-not-found')
      expect(webMissing.status).toBe(422)

      const selectionOnSingle = await expectZeroWrites(
        f.db,
        events,
        run({
          selections: [{ docVersionId: f.dvId, selection: 'accepted' }],
        }),
      )
      expect(selectionOnSingle.code).toBe('review-not-multi-doc')
      expect(selectionOnSingle.status).toBe(409)

      const unknownTarget = await expectZeroWrites(
        f.db,
        events,
        run({
          selections: [{ docVersionId: 'nope', selection: 'accepted' }],
        }),
      )
      expect(unknownTarget.code).toBe('doc-version-not-found')
      expect(unknownTarget.status).toBe(404)

      const stale = await expectZeroWrites(f.db, events, run({ expectedReviewIteration: 7 }))
      expect(stale.code).toBe('review-iteration-mismatch')
      expect(stale.status).toBe(409)

      const stranger = await expectZeroWrites(f.db, events, run({ actor: actorFor(f.strangerId) }))
      expect(stranger.code).toBe('not-task-member')
      expect(stranger.status).toBe(403)

      await patchTaskFixture(f.db, { id: f.taskId }, { sourceTerminationFence: 'closed' })
      const fenced = await expectZeroWrites(f.db, events, run({}))
      expect(fenced.code).toBe('task-source-terminal-closed')
      expect(fenced.status).toBe(409)
      await patchTaskFixture(f.db, { id: f.taskId }, { sourceTerminationFence: null })

      await patchTaskFixture(f.db, { id: f.taskId }, { status: 'done' })
      const terminal = await expectZeroWrites(f.db, events, run({}))
      expect(terminal.code).toBe('task-terminal')
      expect(terminal.status).toBe(409)
      await patchTaskFixture(f.db, { id: f.taskId }, { status: 'awaiting_review' })

      // The fixture is still decidable afterwards — the refusals really were dry.
      const ok = await submitReviewDecision(
        withO2Closure({
          ...base,
          actor: actorFor(f.memberId),
          comments: [{ commentText: 'fine', anchorRequest: { quote: 'export job' } }],
        }),
      )
      expect(ok.batch?.commentsAdded).toBe(1)
    })

    test('multi-document: unnamed document, foreign / decided target, incomplete approve', async () => {
      m = await buildMulti('list<path<md>>')
      events = countTaskEvents(m.taskId)
      const [a, b, c] = m.docs as [
        PersistenceTables['docVersions']['$inferSelect'],
        PersistenceTables['docVersions']['$inferSelect'],
        PersistenceTables['docVersions']['$inferSelect'],
      ]
      const base: SubmitReviewDecisionArgs = withO2Closure({
        db: m.db,
        appHome: m.appHome,
        nodeRunId: m.reviewRunId,
        decision: 'approved',
        expectedReviewIteration: 0,
      })
      const run = (extra: Partial<SubmitReviewDecisionArgs>) => () =>
        submitReviewDecision(withO2Closure({ ...base, ...extra }))

      const unnamed = await expectZeroWrites(
        m.db,
        events,
        run({
          selections: [
            { docVersionId: a.id, selection: 'accepted' },
            { docVersionId: b.id, selection: 'accepted' },
            { docVersionId: c.id, selection: 'accepted' },
          ],
          comments: [{ commentText: 'which doc?', anchorRequest: { quote: 'steps' } }],
        }),
      )
      expect(unnamed.code).toBe('review-doc-version-required')
      expect(unnamed.status).toBe(422)
      expect((unnamed.details as { index: number }).index).toBe(0)

      const incomplete = await expectZeroWrites(
        m.db,
        events,
        run({
          selections: [
            { docVersionId: a.id, selection: 'accepted' },
            { docVersionId: b.id, selection: 'not_accepted' },
          ],
        }),
      )
      expect(incomplete.code).toBe('review-selection-incomplete')
      expect(incomplete.status).toBe(409)

      const foreign = await expectZeroWrites(
        m.db,
        events,
        run({
          selections: [{ docVersionId: 'not-a-member', selection: 'accepted' }],
        }),
      )
      expect(foreign.code).toBe('doc-version-not-found')

      // A refusal AFTER a valid selection in the same batch still writes nothing.
      const mixed = await expectZeroWrites(
        m.db,
        events,
        run({
          selections: [
            { docVersionId: a.id, selection: 'accepted' },
            { docVersionId: b.id, selection: 'accepted' },
            { docVersionId: c.id, selection: 'accepted' },
          ],
          comments: [
            { docVersionId: c.id, commentText: 'bad', anchorRequest: { quote: 'absent text' } },
          ],
        }),
      )
      expect(mixed.code).toBe('review-anchor-not-found')
      expect(m.docs.map((d) => d.selection)).toEqual(['unselected', 'unselected', 'unselected'])
    })
  })
})

// ---------------------------------------------------------------------------
// AC-14 over REST — the wire shape and the schema-level refusals
// ---------------------------------------------------------------------------

describeEachProviderHttpApplication(
  'RFC-326 AC-14 — POST /api/reviews/:id/decision with a batch（双引擎）',
  {
    tempPrefix: 'aw-rfc326-batch-http-',
    token: 'tok',
    opencodeVersion: '1.14.99',
    dbVersion: 1,
  },
  (scope) => {
    let m: MultiFixture
    let f: SingleFixture
    let events: ReturnType<typeof countTaskEvents>
    beforeEach(() => {
      seedFixture(scope.harness)
    })
    afterEach(() => {
      events?.stop()
      m?.cleanup()
      f?.cleanup()
    })

    async function post(app: Hono, path: string, body: unknown) {
      const res = await app.fetch(
        new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify(body),
        }),
      )
      return { status: res.status, json: (await res.json()) as Record<string, unknown> }
    }

    test('selections + comments land in one request; the response carries the counters', async () => {
      // The HTTP route returns the durable continuation receipt; the scheduler
      // wake itself remains outside this response contract.
      const application = await scope.open({
        contentStore: epoch2RuntimeTestPorts(scope.harness.db).content,
      })
      m = await buildMulti('list<path<md>>', 'running', application.appHome)
      events = countTaskEvents(m.taskId)
      const [a, b, c] = m.docs as [
        PersistenceTables['docVersions']['$inferSelect'],
        PersistenceTables['docVersions']['$inferSelect'],
        PersistenceTables['docVersions']['$inferSelect'],
      ]
      const { status, json } = await post(
        application.app,
        `/api/reviews/${m.reviewRunId}/decision`,
        {
          decision: 'approved',
          reviewIteration: 0,
          selections: [
            { docVersionId: a.id, selection: 'accepted' },
            { docVersionId: b.id, selection: 'not_accepted' },
            { docVersionId: c.id, selection: 'not_accepted' },
          ],
          comments: [
            { docVersionId: b.id, quote: 'steps for cases/b.md', commentText: 'why b is out' },
            { docVersionId: b.id, quote: 'steps for cases/b.md', commentText: 'why b is out' },
          ],
        },
      )
      expect(status).toBe(200)
      expect(json).toMatchObject({
        ok: true,
        taskId: m.taskId,
        reviewIteration: 0,
        receipt: {
          gate: { kind: 'review', ref: `review:${m.reviewRunId}` },
          gateRevision: 2,
          replayed: false,
        },
        commentsAdded: 1,
        commentsSkippedAsDuplicate: 1,
        selectionsApplied: 3,
      })
      expect(json.resume).toBeUndefined()
      expect(json.resumeRequired).toBeUndefined()
      const { docVersions } = tablesOf(m.db)
      const accepted = (await readNodeRunOutputFixtures(m.db, { nodeRunId: m.reviewRunId })).find(
        (o) => o.portName === 'accepted',
      )!
      expect(accepted.content).toBe('cases/a.md')
      const rowB = (await m.db.select().from(docVersions).where(eq(docVersions.id, b.id)))[0]!
      expect(
        (JSON.parse(rowB.commentsJson) as Array<{ commentText: string }>).map((x) => x.commentText),
      ).toEqual(['why b is out'])
    })

    test('schema refusals (duplicate docVersionId / oversized batch / both anchor forms) are 422 with zero writes', async () => {
      const application = await scope.open({
        contentStore: epoch2RuntimeTestPorts(scope.harness.db).content,
      })
      m = await buildMulti('list<path<md>>', 'running', application.appHome)
      events = countTaskEvents(m.taskId)
      const a = m.docs[0]!
      const before = await snapshot(m.db)
      const bodies: unknown[] = [
        {
          decision: 'approved',
          reviewIteration: 0,
          selections: [
            { docVersionId: a.id, selection: 'accepted' },
            { docVersionId: a.id, selection: 'not_accepted' },
          ],
        },
        {
          decision: 'approved',
          reviewIteration: 0,
          comments: Array.from({ length: 201 }, () => ({
            docVersionId: a.id,
            quote: 'steps',
            commentText: 'x',
          })),
        },
        {
          decision: 'approved',
          reviewIteration: 0,
          selections: Array.from({ length: 501 }, () => ({
            docVersionId: a.id,
            selection: 'accepted',
          })),
        },
        {
          decision: 'iterated',
          reviewIteration: 0,
          comments: [
            {
              docVersionId: a.id,
              quote: 'steps',
              anchor: webAnchor(bodyFor('cases/a.md'), 'steps'),
              commentText: 'both',
            },
          ],
        },
        { decision: 'rejected', reviewIteration: 0 },
      ]
      for (const body of bodies) {
        const { status, json } = await post(
          application.app,
          `/api/reviews/${m.reviewRunId}/decision`,
          body,
        )
        expect(status).toBe(422)
        expect(json.code).toBe('review-decision-invalid')
      }
      expect(await snapshot(m.db)).toEqual(before)
      expect(events.count()).toBe(0)
    })

    // RFC-746: the three quoted texts of an anchor are the document's; refused, a passage an agent wrote a NUL character
    // into could not be commented on in a decision.
    test('a NUL character is refused in what the reviewer types, not in the texts an anchor quotes', async () => {
      const application = await scope.open({
        contentStore: epoch2RuntimeTestPorts(scope.harness.db).content,
      })
      f = await buildSingle('running', application.appHome)
      events = countTaskEvents(f.taskId)
      const before = await snapshot(f.db)
      const quoting = {
        ...webAnchor(SINGLE_BODY, 'Design v1'),
        selectedText: 'not in the document\u0000',
        contextBefore: 'before\u0000',
        contextAfter: 'after\u0000',
      }
      const decide = (commentText: string) =>
        post(application.app, `/api/reviews/${f.reviewRunId}/decision`, {
          decision: 'iterated',
          reviewIteration: 0,
          comments: [{ anchor: quoting, commentText }],
        })
      // Past the entrance, the anchor is judged like any other.
      const quoted = await decide('fine')
      expect([quoted.status, quoted.json.code]).toEqual([422, 'anchor-selection-not-found'])
      const typed = await decide('typed\u0000')
      expect([typed.status, typed.json.code]).toEqual([422, 'text-nul-character'])
      expect((typed.json.details as { field: string }).field).toBe('comments.0.commentText')
      expect(await snapshot(f.db)).toEqual(before)
      expect(events.count()).toBe(0)
    })

    test('service-level refusals surface with their own code over REST (single-document)', async () => {
      const application = await scope.open({
        contentStore: epoch2RuntimeTestPorts(scope.harness.db).content,
      })
      f = await buildSingle('running', application.appHome)
      events = countTaskEvents(f.taskId)
      const before = await snapshot(f.db)
      const { status, json } = await post(
        application.app,
        `/api/reviews/${f.reviewRunId}/decision`,
        {
          decision: 'iterated',
          reviewIteration: 0,
          comments: [{ quote: 'enum', commentText: 'ambiguous on purpose' }],
        },
      )
      expect(status).toBe(422)
      expect(json.code).toBe('review-anchor-ambiguous')
      expect(String(json.message)).toContain('comments[0]:')
      expect(await snapshot(f.db)).toEqual(before)
      expect(events.count()).toBe(0)
    })
  },
)
