import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { epoch2ReviewReader } from './helpers/epoch2RuntimePorts'
import type { TaskReadRow } from '@/modules/task-execution/infrastructure/taskRepositorySql'
import { inlineContentColumns } from '@/platform/content/infrastructure/contentStore'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { withO2Closure, o2Ports } from './helpers/o2Closure'
// RFC-079 PR-A — review multi-document mode (dispatch + selection + the three
// decisions) integration locks.
//
// WHY THIS FILE EXISTS (regression intent):
//   - C2: approve emits the accepted subset, order-preserving + accepted-only.
//   - C3: iterate aggregates EVERY item's comments (each File-headed) into the
//     upstream re-run prompt, no cross-item bleed; iterate does NOT roll back.
//   - C4: reject still drives the upstream-rerun path (cancel + mint fresh
//     pending) — multi-doc must not bypass it.
//   - A5: approve with any undecided document → 409 review-selection-incomplete.
//   - dispatch: a list<path<md>> upstream archives one doc_version per item with
//     item_index / item_path / selection='unselected'.
// Single-document review is locked separately by the full RFC-005 suite; here
// every doc_version carries item_index, so a leak into the single-doc path
// would change those (still-green) tests.
// RFC-359: PG scope lookups may finish out of invocation order. The two winning
// cases hold real writes until the intended winner owns the mutation queue and
// both requests are in flight; array order alone does not establish the winner.

import {
  agentFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  readNodeRunOutputFixtures,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { dispatchReviewNode } from '@/modules/collaboration/infrastructure/review'
import {
  buildReviewPromptContext,
  getReviewDetail,
  listReviewSummaries,
  setDocumentSelection,
} from './helpers/reviewUseCases'
import { submitReviewDecision } from './helpers/reviewUseCases'
import { ConflictError } from '../src/platform/errors/domainErrors'
import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import { acquireWriterLease } from '../src/platform/persistence/writerLease'
import { __hasTaskReviewMutationQueueForTesting } from '../src/modules/task-execution/infrastructure/reviewMutationQueue'

import { describeEachProvider } from './helpers/eachProvider'

describeEachProvider('RFC-079 — review multi-document mode', (harness) => {
  let db: PersistenceDb
  let appHome: string
  let worktree: string

  beforeEach(() => {
    const tmp = mkdtempSync(join(tmpdir(), 'aw-rev-multidoc-'))
    appHome = join(tmp, 'appHome')
    worktree = join(tmp, 'worktree')
    mkdirSync(appHome, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    db = harness.db
  })
  afterEach(() => {
    rmSync(appHome, { recursive: true, force: true })
    rmSync(worktree, { recursive: true, force: true })
  })

  const PATHS = ['cases/a.md', 'cases/b.md', 'cases/c.md']

  function gate(): { promise: Promise<void>; release: () => void } {
    let release!: () => void
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    return { promise, release }
  }

  async function holdReviewWrites(
    taskId: string,
    docVersionId: string,
  ): Promise<() => Promise<void>> {
    if (harness.capabilities.isolation === 'exclusive') {
      // Hold the actual writer lease before BEGIN, leaving ordinary scope
      // SELECTs outside any foreign SQLite transaction free to finish.
      const release = await acquireWriterLease(db)
      return async () => release()
    }

    const acquired = gate()
    const release = gate()
    const transaction = harness.session.transaction(async (tx) => {
      const { tasks, docVersions } = tablesOf(tx)
      // A decision writes the task; a selection writes the document. Both locks
      // belong to this one real PG transaction and neither changes fixture data.
      await harness.session.engine.lockAggregateRoot(tx, tasks, tasks.id, taskId)
      await harness.session.engine.lockAggregateRoot(tx, docVersions, docVersions.id, docVersionId)
      acquired.release()
      await release.promise
    })
    try {
      await Promise.race([acquired.promise, transaction])
    } catch (error) {
      release.release()
      await Promise.allSettled([transaction])
      throw error
    }
    return async () => {
      release.release()
      await transaction
    }
  }

  async function waitForMutationQueue(taskId: string, winner: Promise<unknown>): Promise<void> {
    let immediate: ReturnType<typeof setImmediate> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        const inspect = (): void => {
          if (__hasTaskReviewMutationQueueForTesting(taskId)) resolve()
          else immediate = setImmediate(inspect)
        }
        // This bounds a broken fixture; progress depends on the real queue
        // state, never on sleeping long enough to guess that a SELECT finished.
        timer = setTimeout(() => reject(new Error('review winner did not enter its queue')), 2_000)
        void winner.then(
          () => reject(new Error('review winner settled before the write barrier was released')),
          reject,
        )
        inspect()
      })
    } finally {
      if (immediate !== undefined) clearImmediate(immediate)
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async function concurrentReviewMutations<Winner, Contender>(
    taskId: string,
    docVersionId: string,
    winner: () => Promise<Winner>,
    contender: () => Promise<Contender>,
  ) {
    expect(__hasTaskReviewMutationQueueForTesting(taskId)).toBe(false)
    const release = await holdReviewWrites(taskId, docVersionId)
    const started: Promise<unknown>[] = []
    try {
      let winnerSettled = false
      const first = winner()
      started.push(first)
      void first.then(
        () => {
          winnerSettled = true
        },
        () => {
          winnerSettled = true
        },
      )
      await waitForMutationQueue(taskId, first)
      const second = contender()
      started.push(second)
      const results = Promise.allSettled([first, second])
      expect(__hasTaskReviewMutationQueueForTesting(taskId)).toBe(true)
      expect(winnerSettled).toBe(false)
      await release()
      return await results
    } finally {
      try {
        await release()
      } finally {
        await Promise.allSettled(started)
      }
    }
  }

  async function seed(): Promise<{
    taskId: string
    task: TaskReadRow
    definition: WorkflowDefinition
    reviewNode: WorkflowNode
  }> {
    const caseGenId = ulid()
    await agentFixture(db, {
      id: caseGenId,
      name: 'caseGen',
      description: '',
      outputs: JSON.stringify(['cases']),
      permission: '{}',
      skills: '[]',
      // RFC-079: list<path<md>> upstream port → multi-document review.
      frontmatterExtra: JSON.stringify({ outputKinds: { cases: 'list<path<md>>' } }),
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
    // RFC-359: the old SQLite fixture received these root fields from migration 0210's
    // task INSERT trigger. Keep its JSON key order: continuationSlotKey hashes the raw string.
    const lineageSlotPathJson = JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ])
    await taskFixture(db, {
      id: taskId,
      name: 'multidoc',
      workflowId,
      workflowSnapshot: JSON.stringify(definition),
      repoPath: worktree,
      worktreePath: worktree,
      baseBranch: 'main',
      branch: 'agent-workflow/' + taskId,
      status: 'running',
      inputs: '{}',
      startedAt: Date.now(),
      executionLineageId: taskId,
      lineageSlotPathJson,
    })
    // Both providers must start from the original SQLite-materialized row.
    expect(
      (
        await readTaskFixtures(db, { id: taskId }).then((rows) =>
          rows.map((row) => ({
            executionLineageId: row.executionLineageId,
            lineageSlotPathJson: row.lineageSlotPathJson,
          })),
        )
      )[0],
    ).toEqual({ executionLineageId: taskId, lineageSlotPathJson })
    const task = (await readTaskFixtures(db, { id: taskId }))[0]!
    const reviewNode = definition.nodes.find((n) => n.id === 'rev_1')!
    return { taskId, task, definition, reviewNode }
  }

  /** Seed the upstream done run + its `cases` list output, write the case files. */
  async function seedSrc(taskId: string, srcId: string, paths: string[]): Promise<void> {
    await nodeRunFixture(db, {
      id: srcId,
      taskId,
      nodeId: 'src',
      status: 'done',
      retryIndex: 0,
      iteration: 0,
      startedAt: Date.now(),
      finishedAt: Date.now(),
    })
    await nodeRunOutputFixture(db, {
      nodeRunId: srcId,
      portName: 'cases',
      content: paths.join('\n'),
    })
    for (const p of paths) {
      const abs = join(worktree, p)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, `# Case ${p}\n\nsteps for ${p}\n`, 'utf8')
    }
  }

  /** Dispatch the review and return its node_run id + ordered doc_versions. */
  async function dispatchRound(): Promise<{
    taskId: string
    task: TaskReadRow
    definition: WorkflowDefinition
    reviewNode: WorkflowNode
    reviewNodeRunId: string
    docs: PersistenceTables['docVersions']['$inferSelect'][]
  }> {
    const { taskId, task, definition, reviewNode } = await seed()
    await seedSrc(taskId, '01SRC', PATHS)
    const result = await dispatchReviewNode(
      withO2Closure({
        db,
        taskId,
        scopeRoot: task.worktreePath,
        appHome,
        definition,
        node: reviewNode,
        iteration: 0,
      }),
    )
    expect(result.kind).toBe('awaiting_review')
    const { docVersions } = tablesOf(db)
    const docs = await db
      .select()
      .from(docVersions)
      .where(eq(docVersions.taskId, taskId))
      .orderBy(docVersions.itemIndex)
    const reviewNodeRunId = docs[0]!.reviewNodeRunId
    return { taskId, task, definition, reviewNode, reviewNodeRunId, docs }
  }

  test('dispatch archives one doc_version per list item', async () => {
    const { docs } = await dispatchRound()
    expect(docs.length).toBe(3)
    docs.forEach((d, i) => {
      expect(d.itemIndex).toBe(i)
      expect(d.itemPath).toBe(PATHS[i]!)
      expect(d.selection).toBe('unselected')
      expect(d.decision).toBe('pending')
      expect(d.versionIndex).toBe(1) // each item has its own v1 sequence
      expect(d.sourcePortName).toBe('cases')
    })
    // all share one review node_run
    expect(new Set(docs.map((d) => d.reviewNodeRunId)).size).toBe(1)
  })

  test('setDocumentSelection updates a pending item; rejects unknown/decided', async () => {
    const { reviewNodeRunId, docs } = await dispatchRound()
    const res = await setDocumentSelection({
      taskExecutionParticipants,
      db,
      nodeRunId: reviewNodeRunId,
      docVersionId: docs[0]!.id,
      selection: 'accepted',
    })
    expect(res.selection).toBe('accepted')
    const { docVersions } = tablesOf(db)
    const after = (await db.select().from(docVersions).where(eq(docVersions.id, docs[0]!.id)))[0]!
    expect(after.selection).toBe('accepted')

    await expect(
      setDocumentSelection({
        taskExecutionParticipants,
        db,
        nodeRunId: reviewNodeRunId,
        docVersionId: 'does-not-exist',
        selection: 'accepted',
      }),
    ).rejects.toThrow()
  })

  test('approve emits the accepted subset (order-preserving, accepted-only) — C2', async () => {
    const { taskId, reviewNodeRunId, docs } = await dispatchRound()
    // accept a (0) + c (2), reject b (1)
    await setDocumentSelection({
      taskExecutionParticipants,
      db,
      nodeRunId: reviewNodeRunId,
      docVersionId: docs[0]!.id,
      selection: 'accepted',
    })
    await setDocumentSelection({
      taskExecutionParticipants,
      db,
      nodeRunId: reviewNodeRunId,
      docVersionId: docs[1]!.id,
      selection: 'not_accepted',
    })
    await setDocumentSelection({
      taskExecutionParticipants,
      db,
      nodeRunId: reviewNodeRunId,
      docVersionId: docs[2]!.id,
      selection: 'accepted',
    })

    const result = await submitReviewDecision(
      withO2Closure({
        db,
        appHome,
        nodeRunId: reviewNodeRunId,
        decision: 'approved',
        expectedReviewIteration: 0,
      }),
    )
    expect(result.taskId).toBe(taskId)
    expect(result.resumeRequired).toBe(true)

    const { nodeRuns } = tablesOf(db)
    const accepted = (
      await readNodeRunOutputFixtures(db, { nodeRunId: reviewNodeRunId, portName: 'accepted' })
    )[0]!
    expect(accepted.content).toBe('cases/a.md\ncases/c.md') // order preserved, b excluded
    expect(accepted.kind).toBe('list<path<md>>')

    const metaRow = (
      await readNodeRunOutputFixtures(db, { nodeRunId: reviewNodeRunId, portName: 'approval_meta' })
    )[0]!
    const meta = JSON.parse(metaRow.content)
    expect(meta.itemCount).toBe(3)
    expect(meta.acceptedCount).toBe(2)
    expect(meta.acceptedItemIndices).toEqual([0, 2])

    const run = (
      await db
        .select(nodeRunFixtureColumns(db))
        .from(nodeRuns)
        .where(eq(nodeRuns.id, reviewNodeRunId))
    )[0]!
    expect(run.status).toBe('done')
  })

  test('decision winning against a concurrent selection keeps output and audit selection consistent', async () => {
    const { taskId, reviewNodeRunId, docs } = await dispatchRound()
    for (const doc of docs) {
      await setDocumentSelection({
        taskExecutionParticipants,
        db,
        nodeRunId: reviewNodeRunId,
        docVersionId: doc.id,
        selection: 'accepted',
      })
    }

    const results = await concurrentReviewMutations(
      taskId,
      docs[0]!.id,
      () =>
        submitReviewDecision(
          withO2Closure({
            db,
            appHome,
            nodeRunId: reviewNodeRunId,
            decision: 'approved',
            expectedReviewIteration: 0,
          }),
        ),
      () =>
        setDocumentSelection({
          taskExecutionParticipants,
          db,
          nodeRunId: reviewNodeRunId,
          docVersionId: docs[0]!.id,
          selection: 'not_accepted',
        }),
    )
    expect(results[0]!.status).toBe('fulfilled')
    expect(results[1]!.status).toBe('rejected')
    if (results[1]!.status === 'rejected') {
      expect((results[1]!.reason as { code?: string }).code).toBe('review-not-awaiting')
    }

    const { docVersions } = tablesOf(db)
    const first = (await db.select().from(docVersions).where(eq(docVersions.id, docs[0]!.id)))[0]!
    expect(first.selection).toBe('accepted')
    const accepted = (
      await readNodeRunOutputFixtures(db, { nodeRunId: reviewNodeRunId, portName: 'accepted' })
    )[0]!
    expect(accepted.content).toBe(PATHS.join('\n'))
  })

  test('selection winning against a concurrent decision is included in the approved subset', async () => {
    const { taskId, reviewNodeRunId, docs } = await dispatchRound()
    for (const doc of docs) {
      await setDocumentSelection({
        taskExecutionParticipants,
        db,
        nodeRunId: reviewNodeRunId,
        docVersionId: doc.id,
        selection: 'accepted',
      })
    }

    const results = await concurrentReviewMutations(
      taskId,
      docs[1]!.id,
      () =>
        setDocumentSelection({
          taskExecutionParticipants,
          db,
          nodeRunId: reviewNodeRunId,
          docVersionId: docs[1]!.id,
          selection: 'not_accepted',
        }),
      () =>
        submitReviewDecision(
          withO2Closure({
            db,
            appHome,
            nodeRunId: reviewNodeRunId,
            decision: 'approved',
            expectedReviewIteration: 0,
          }),
        ),
    )
    expect(results.every((result) => result.status === 'fulfilled')).toBe(true)

    const { docVersions } = tablesOf(db)
    const second = (await db.select().from(docVersions).where(eq(docVersions.id, docs[1]!.id)))[0]!
    expect(second.selection).toBe('not_accepted')
    const accepted = (
      await readNodeRunOutputFixtures(db, { nodeRunId: reviewNodeRunId, portName: 'accepted' })
    )[0]!
    expect(accepted.content).toBe('cases/a.md\ncases/c.md')
  })

  test('approve with an undecided document → 409 review-selection-incomplete — A5', async () => {
    const { reviewNodeRunId, docs } = await dispatchRound()
    await setDocumentSelection({
      taskExecutionParticipants,
      db,
      nodeRunId: reviewNodeRunId,
      docVersionId: docs[0]!.id,
      selection: 'accepted',
    })
    // docs[1], docs[2] left 'unselected'
    await expect(
      submitReviewDecision(
        withO2Closure({
          db,
          appHome,
          nodeRunId: reviewNodeRunId,
          decision: 'approved',
          expectedReviewIteration: 0,
        }),
      ),
    ).rejects.toMatchObject({ code: 'review-selection-incomplete' })
    expect(ConflictError).toBeDefined()
  })

  test('iterate aggregates per-item comments with File headers, no bleed — C3', async () => {
    const { taskId, reviewNodeRunId, docs } = await dispatchRound()
    // comment on a (0) and c (2); b (1) gets none.
    const addComment = async (docVersionId: string, text: string): Promise<void> => {
      const { reviewComments } = tablesOf(db)
      await insertOne(db, reviewComments, {
        id: ulid(),
        docVersionId,
        anchorSectionPath: 'h0',
        anchorParagraphIdx: 0,
        anchorOffsetStart: 0,
        anchorOffsetEnd: 4,
        selectedText: 'Case',
        contextBefore: '',
        contextAfter: '',
        occurrenceIndex: 1,
        ...inlineContentColumns(Buffer.from(text, 'utf8'), 'text/plain'),
        createdAt: Date.now(),
      })
    }
    await addComment(docs[0]!.id, 'tighten case a')
    await addComment(docs[2]!.id, 'expand case c')

    const result = await submitReviewDecision(
      withO2Closure({
        db,
        appHome,
        nodeRunId: reviewNodeRunId,
        decision: 'iterated',
        expectedReviewIteration: 0,
      }),
    )
    expect(result.reviewIteration).toBe(1) // bumped

    const { docVersions } = tablesOf(db)
    // each item is now iterated; review back to pending for the scheduler rerun.
    const after = await db
      .select()
      .from(docVersions)
      .where(eq(docVersions.reviewNodeRunId, reviewNodeRunId))
    expect(after.every((d) => d.decision === 'iterated')).toBe(true)

    const ctx = await buildReviewPromptContext(
      db,
      taskExecutionParticipants,
      appHome,
      'src',
      taskId,
      0,
      o2Ports(db).upstreamAgents,
    )
    expect(ctx).toBeDefined()
    const comments = ctx?.comments ?? ''
    expect(comments).toContain('cases/a.md')
    expect(comments).toContain('tighten case a')
    expect(comments).toContain('cases/c.md')
    expect(comments).toContain('expand case c')
    // b had no comment → its (empty) section is not present.
    expect(comments).not.toContain('cases/b.md')
  })

  test('reject drives the upstream-rerun path (cancel + mint fresh pending) — C4', async () => {
    const { taskId, reviewNodeRunId, docs } = await dispatchRound()
    const result = await submitReviewDecision(
      withO2Closure({
        db,
        appHome,
        nodeRunId: reviewNodeRunId,
        decision: 'rejected',
        rejectReason: 'cases too coarse',
        expectedReviewIteration: 0,
      }),
    )
    expect(result.reviewIteration).toBe(1)

    const { docVersions } = tablesOf(db)
    // every item recorded the round-level reject reason.
    const after = await db
      .select()
      .from(docVersions)
      .where(eq(docVersions.reviewNodeRunId, reviewNodeRunId))
    expect(after.every((d) => d.decision === 'rejected')).toBe(true)
    expect(after.every((d) => d.decisionReason === 'cases too coarse')).toBe(true)

    // upstream src was superseded + a fresh retry_index=1 pending row minted —
    // the rerun path ran (not bypassed by multi-doc).
    const srcRuns = await readNodeRunFixtures(db, { $and: [{ taskId }, { nodeId: 'src' }] })
    expect(srcRuns.length).toBe(2)
    const pending = srcRuns.find((r) => r.status === 'pending')
    expect(pending?.retryIndex).toBe(1)
    expect(srcRuns.some((r) => r.status === 'canceled')).toBe(true)
    void docs
  })

  test('getReviewDetail exposes documents[] + listReviewSummaries.isMultiDoc', async () => {
    const { taskId, reviewNodeRunId, docs } = await dispatchRound()
    await setDocumentSelection({
      taskExecutionParticipants,
      db,
      nodeRunId: reviewNodeRunId,
      docVersionId: docs[1]!.id,
      selection: 'accepted',
    })

    const detail = await getReviewDetail(
      db,
      taskExecutionParticipants,
      appHome,
      reviewNodeRunId,
      epoch2ReviewReader(db, appHome),
    )
    expect(detail.documents).toBeDefined()
    expect(detail.documents!.length).toBe(3)
    // ordered by item_index, titles extracted from each file's first heading
    expect(detail.documents!.map((d) => d.itemIndex)).toEqual([0, 1, 2])
    expect(detail.documents!.map((d) => d.itemPath)).toEqual(PATHS)
    expect(detail.documents![0]!.title).toBe('Case cases/a.md')
    expect(detail.documents![1]!.selection).toBe('accepted')
    expect(detail.documents![0]!.selection).toBe('unselected')
    // currentVersion defaults to the first item
    expect(detail.currentVersion.itemIndex).toBe(0)

    const summaries = await listReviewSummaries(db, taskExecutionParticipants, { taskId })
    const summary = summaries.find((s) => s.nodeRunId === reviewNodeRunId)
    expect(summary?.isMultiDoc).toBe(true)
  })
})
