// Released picker oracle; executable runtime selection is covered through RunSelectionReader.
import { isFresherNodeRun } from './helpers/model/frozenSelection/pickers'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { withO2Closure } from './helpers/o2Closure'
// RFC-053 PR-A T1b — multi-row dispatch consistency.
//
// When a (task, nodeId, iteration) has more than one top-level node_run row
// (which happens after retry-cascade, clarify-rerun, iterate-cancel, etc.),
// two independent code paths read the same DB and must agree on "which row
// is current":
//
//   1. `scheduler.runScope.latestPerNode` (via `isFresherNodeRun`:
//      clarifyIteration → retryIndex → ulid)
//   2. The dispatch of a review, which takes the newest row as well. A decision about the document holds while its row is the
//      newest one; a newer row asks for another decision, as after a retry of the review (C3, C5, C10).
//
// These cases enumerate the multi-row shapes we have seen in production
// (or believe the scheduler will produce).

import {
  agentFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
// Freshness follows the seq allocated in builder-call order: seed historical
// rows before their replacements so the scheduler picks the later row.
// Keep the monotonic ID factory for predictable fixture IDs; seq determines freshness.
import { monotonicFactory } from 'ulid'
const ulid = monotonicFactory()
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { dispatchReviewNode } from './helpers/reviewUseCases'

import { runGit } from '../src/platform/execution/local/gitProcess'
import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'

describeEachProvider('RFC-359 W25 multi-row dispatch providers', (harness) => {
  interface Harness {
    db: PersistenceDb
    appHome: string
    repoPath: string
    taskId: string
    definition: WorkflowDefinition
    cleanup: () => void
  }

  async function buildHarness(): Promise<Harness> {
    const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc053-t1b-'))
    const appHome = join(tmp, 'appHome')
    const repoPath = join(tmp, 'repo')
    mkdirSync(appHome, { recursive: true })
    mkdirSync(repoPath, { recursive: true })
    await runGit(repoPath, ['init', '-q', '-b', 'main'])
    await runGit(repoPath, ['config', 'user.email', 't@t.test'])
    await runGit(repoPath, ['config', 'user.name', 't'])
    writeFileSync(join(repoPath, 'README.md'), '# r\n')
    await runGit(repoPath, ['add', '.'])
    await runGit(repoPath, ['commit', '-q', '-m', 'i'])

    const db = harness.db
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
      name: 't',
      id: taskId,
      executionLineageId: taskId,
      lineageSlotPathJson: JSON.stringify([
        { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
      ]),
      workflowId,
      workflowSnapshot: JSON.stringify(definition),
      repoPath,
      worktreePath: repoPath,
      baseBranch: 'main',
      branch: 'agent-workflow/' + taskId,
      status: 'running',
      inputs: '{}',
      startedAt: Date.now(),
    })
    return {
      db,
      appHome,
      repoPath,
      taskId,
      definition,
      cleanup: () => rmSync(tmp, { recursive: true, force: true }),
    }
  }

  // Helper: mimic scheduler.runScope's latestPerNode pick for one nodeId at
  // one iteration. Uses the exported isFresherNodeRun comparator (same one
  // scheduler imports).
  async function pickLatestRow(
    db: PersistenceDb,
    taskId: string,
    nodeId: string,
    iteration = 0,
  ): Promise<{ id: string; status: string; retryIndex: number }> {
    const rows = await readNodeRunFixtures(db, { $and: [{ taskId }, { nodeId }] })
    let latest: (typeof rows)[number] | undefined
    for (const r of rows) {
      if (r.iteration !== iteration) continue
      if (r.parentNodeRunId !== null) continue
      if (isFresherNodeRun(r, latest)) latest = r
    }
    if (latest === undefined) throw new Error('no row matched')
    return latest
  }

  async function seedAgentDone(
    db: PersistenceDb,
    taskId: string,
    opts: { retryIndex?: number; clarifyIteration?: number; portContent?: string } = {},
  ): Promise<string> {
    const id = ulid()
    await nodeRunFixture(db, {
      id,
      taskId,
      nodeId: 'doc',
      iteration: 0,
      retryIndex: opts.retryIndex ?? 0,
      status: 'done',
      startedAt: Date.now() - 200,
      finishedAt: Date.now() - 100,
    })
    await nodeRunOutputFixture(db, {
      nodeRunId: id,
      portName: 'docpath',
      content: opts.portContent ?? '# v',
    })
    return id
  }

  async function seedReviewRow(
    db: PersistenceDb,
    taskId: string,
    opts: {
      status: 'pending' | 'awaiting_review' | 'done' | 'canceled' | 'failed'
      retryIndex?: number
      clarifyIteration?: number
      reviewIteration?: number
      errorMessage?: string
      finishedAt?: number
    },
  ): Promise<string> {
    const id = ulid()
    await nodeRunFixture(db, {
      id,
      taskId,
      nodeId: 'rev_1',
      iteration: 0,
      retryIndex: opts.retryIndex ?? 0,
      reviewIteration: opts.reviewIteration ?? 0,
      status: opts.status,
      errorMessage: opts.errorMessage ?? null,
      startedAt: Date.now() - 50,
      finishedAt: opts.finishedAt ?? null,
    })
    return id
  }

  describe('RFC-053 PR-A T1b — multi-row dispatch consistency', () => {
    let h: Harness

    beforeEach(async () => {
      h = await buildHarness()
    })
    afterEach(() => h.cleanup())

    test('C1 single pending row: scheduler picks it; dispatch parks it to awaiting_review', async () => {
      await seedAgentDone(h.db, h.taskId)
      const reviewId = await seedReviewRow(h.db, h.taskId, { status: 'pending' })
      const latest = await pickLatestRow(h.db, h.taskId, 'rev_1')
      expect(latest.id).toBe(reviewId)

      const { nodeRuns } = tablesOf(h.db)
      const task = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
      const res = await dispatchReviewNode(
        withO2Closure({
          db: h.db,
          taskId: h.taskId,
          scopeRoot: task.worktreePath,
          appHome: h.appHome,
          definition: h.definition,
          node: h.definition.nodes.find((n) => n.id === 'rev_1')!,
          iteration: 0,
        }),
      )
      expect(res.kind).toBe('awaiting_review')
      const after = (
        await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.id, reviewId))
      )[0]!
      expect(after.status).toBe('awaiting_review')
    })

    test('C2 single done row: scheduler picks it; dispatch short-circuits ok', async () => {
      await seedAgentDone(h.db, h.taskId)
      const doneId = await seedReviewRow(h.db, h.taskId, {
        status: 'done',
        finishedAt: Date.now() - 5,
      })
      const latest = await pickLatestRow(h.db, h.taskId, 'rev_1')
      expect(latest.id).toBe(doneId)

      const { nodeRuns } = tablesOf(h.db)
      const task = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
      const res = await dispatchReviewNode(
        withO2Closure({
          db: h.db,
          taskId: h.taskId,
          scopeRoot: task.worktreePath,
          appHome: h.appHome,
          definition: h.definition,
          node: h.definition.nodes.find((n) => n.id === 'rev_1')!,
          iteration: 0,
        }),
      )
      expect(res.kind).toBe('ok')
      const after = (
        await h.db.select(nodeRunFixtureColumns(h.db)).from(nodeRuns).where(eq(nodeRuns.id, doneId))
      )[0]!
      expect(after.status).toBe('done') // not touched
    })

    test('C3 decided row + placeholder of its retry: the scheduler picks the placeholder, and dispatch asks again', async () => {
      await seedAgentDone(h.db, h.taskId)
      const doneId = await seedReviewRow(h.db, h.taskId, {
        status: 'done',
        retryIndex: 0,
        finishedAt: Date.now() - 100,
      })
      const placeholderId = await seedReviewRow(h.db, h.taskId, {
        status: 'failed',
        retryIndex: 1,
        errorMessage: 'queued for retry',
        finishedAt: Date.now() - 50,
      })

      // The placeholder is minted after the done row, so the scheduler picks its later seq.
      const latest = await pickLatestRow(h.db, h.taskId, 'rev_1')
      expect(latest.id).toBe(placeholderId)

      const task = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
      const res = await dispatchReviewNode(
        withO2Closure({
          db: h.db,
          taskId: h.taskId,
          scopeRoot: task.worktreePath,
          appHome: h.appHome,
          definition: h.definition,
          node: h.definition.nodes.find((n) => n.id === 'rev_1')!,
          iteration: 0,
        }),
      )
      expect(res.kind).toBe('awaiting_review')

      // The decision and the placeholder stay as they are; the question stands on a run of its own.
      const rows = await readNodeRunFixtures(h.db, {
        $and: [{ taskId: h.taskId }, { nodeId: 'rev_1' }],
      })
      expect(rows.find((row) => row.id === doneId)!.status).toBe('done')
      expect(rows.find((row) => row.id === placeholderId)!.status).toBe('failed')
      expect(rows.map((row) => row.status).sort()).toEqual(['awaiting_review', 'done', 'failed'])
    })

    test('C4 retry=0 canceled (superseded) + retry=1 pending → scheduler picks retry=1 + dispatch parks it', async () => {
      await seedAgentDone(h.db, h.taskId)
      const canceledId = await seedReviewRow(h.db, h.taskId, {
        status: 'canceled',
        retryIndex: 0,
        errorMessage:
          'superseded-by-review-iterated: Replaced by retry_index 1 due to review iterated of rev_1',
        finishedAt: Date.now() - 100,
      })
      const pendingId = await seedReviewRow(h.db, h.taskId, {
        status: 'pending',
        retryIndex: 1,
        reviewIteration: 1,
      })

      const latest = await pickLatestRow(h.db, h.taskId, 'rev_1')
      expect(latest.id).toBe(pendingId)

      const { nodeRuns } = tablesOf(h.db)
      const task = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
      const res = await dispatchReviewNode(
        withO2Closure({
          db: h.db,
          taskId: h.taskId,
          scopeRoot: task.worktreePath,
          appHome: h.appHome,
          definition: h.definition,
          node: h.definition.nodes.find((n) => n.id === 'rev_1')!,
          iteration: 0,
        }),
      )
      expect(res.kind).toBe('awaiting_review')

      // Canceled row stays canceled (no done row exists in this shape, so the
      // ANY-done short-circuit does NOT fire).
      const canceledAfter = (
        await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.id, canceledId))
      )[0]!
      expect(canceledAfter.status).toBe('canceled')
      // Dispatch operates on the latest (pending row) and parks it.
      const pendingAfter = (
        await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.id, pendingId))
      )[0]!
      expect(pendingAfter.status).toBe('awaiting_review')
    })

    test('C5 decided row + a later pending one with a lower retryIndex: the later one is asked', async () => {
      await seedAgentDone(h.db, h.taskId)
      const decidedId = await seedReviewRow(h.db, h.taskId, {
        status: 'done',
        retryIndex: 1,
        finishedAt: Date.now() - 100,
      })
      const laterId = await seedReviewRow(h.db, h.taskId, {
        status: 'pending',
        retryIndex: 0,
      })

      const latest = await pickLatestRow(h.db, h.taskId, 'rev_1')
      expect(latest.id).toBe(laterId)

      const { nodeRuns } = tablesOf(h.db)
      const task = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
      const res = await dispatchReviewNode(
        withO2Closure({
          db: h.db,
          taskId: h.taskId,
          scopeRoot: task.worktreePath,
          appHome: h.appHome,
          definition: h.definition,
          node: h.definition.nodes.find((n) => n.id === 'rev_1')!,
          iteration: 0,
        }),
      )
      expect(res.kind).toBe('awaiting_review')

      const decidedAfter = (
        await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.id, decidedId))
      )[0]!
      expect(decidedAfter.status).toBe('done')
      const laterAfter = (
        await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.id, laterId))
      )[0]!
      expect(laterAfter.status).toBe('awaiting_review')
    })

    test('C6 three-row mixture: canceled + canceled + pending → scheduler picks pending, dispatch parks', async () => {
      await seedAgentDone(h.db, h.taskId)
      const c0 = await seedReviewRow(h.db, h.taskId, {
        status: 'canceled',
        retryIndex: 0,
        reviewIteration: 0,
        errorMessage: 'superseded',
        finishedAt: Date.now() - 200,
      })
      const c1 = await seedReviewRow(h.db, h.taskId, {
        status: 'canceled',
        retryIndex: 1,
        reviewIteration: 1,
        errorMessage: 'superseded',
        finishedAt: Date.now() - 100,
      })
      const p2 = await seedReviewRow(h.db, h.taskId, {
        status: 'pending',
        retryIndex: 2,
        reviewIteration: 2,
      })

      const latest = await pickLatestRow(h.db, h.taskId, 'rev_1')
      expect(latest.id).toBe(p2)

      const { nodeRuns } = tablesOf(h.db)
      const task = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
      const res = await dispatchReviewNode(
        withO2Closure({
          db: h.db,
          taskId: h.taskId,
          scopeRoot: task.worktreePath,
          appHome: h.appHome,
          definition: h.definition,
          node: h.definition.nodes.find((n) => n.id === 'rev_1')!,
          iteration: 0,
        }),
      )
      expect(res.kind).toBe('awaiting_review')
      const after = (
        await h.db.select(nodeRunFixtureColumns(h.db)).from(nodeRuns).where(eq(nodeRuns.id, p2))
      )[0]!
      expect(after.status).toBe('awaiting_review')
      expect(after.reviewIteration).toBe(2)
      // Canceled siblings untouched.
      expect(
        (
          await h.db.select(nodeRunFixtureColumns(h.db)).from(nodeRuns).where(eq(nodeRuns.id, c0))
        )[0]!.status,
      ).toBe('canceled')
      expect(
        (
          await h.db.select(nodeRunFixtureColumns(h.db)).from(nodeRuns).where(eq(nodeRuns.id, c1))
        )[0]!.status,
      ).toBe('canceled')
    })

    test('C7 mint order: two rows at identical (ci, retryIndex) → later seq wins', async () => {
      await seedAgentDone(h.db, h.taskId)
      const older = await seedReviewRow(h.db, h.taskId, {
        status: 'failed',
        retryIndex: 0,
        finishedAt: Date.now() - 100,
      })
      // Force a "newer" ULID by sleeping briefly (ULID is monotonic per ms).
      await Bun.sleep(2)
      const newer = await seedReviewRow(h.db, h.taskId, {
        status: 'pending',
        retryIndex: 0,
        finishedAt: null as never,
      })
      // The two share (ci=0, retry=0); the later builder call allocates the larger seq.
      const latest = await pickLatestRow(h.db, h.taskId, 'rev_1')
      expect(latest.id).toBe(newer)
      void older
    })

    test('C8 iteration filter: iter=0 done + iter=1 pending → at iter=1 scheduler picks iter=1 only', async () => {
      await seedAgentDone(h.db, h.taskId)
      // iter=0 done
      const iter0 = ulid()
      await nodeRunFixture(h.db, {
        id: iter0,
        taskId: h.taskId,
        nodeId: 'rev_1',
        iteration: 0,
        retryIndex: 0,
        reviewIteration: 0,
        status: 'done',
        startedAt: Date.now() - 200,
        finishedAt: Date.now() - 100,
      })
      // iter=1 pending (e.g., a loop wrapper second iteration)
      const iter1 = ulid()
      await nodeRunFixture(h.db, {
        id: iter1,
        taskId: h.taskId,
        nodeId: 'rev_1',
        iteration: 1,
        retryIndex: 0,
        reviewIteration: 0,
        status: 'pending',
        startedAt: Date.now(),
      })

      const latestIter1 = await pickLatestRow(h.db, h.taskId, 'rev_1', 1)
      expect(latestIter1.id).toBe(iter1)
      const latestIter0 = await pickLatestRow(h.db, h.taskId, 'rev_1', 0)
      expect(latestIter0.id).toBe(iter0)
    })

    test('C9 parentNodeRunId child rows are excluded from latest selection', async () => {
      await seedAgentDone(h.db, h.taskId)
      const top = await seedReviewRow(h.db, h.taskId, { status: 'pending' })
      // Fan-out shard child (parentNodeRunId set). Even though it would
      // dominate by retryIndex, it must be skipped.
      const childId = ulid()
      await nodeRunFixture(h.db, {
        id: childId,
        taskId: h.taskId,
        nodeId: 'rev_1',
        iteration: 0,
        retryIndex: 9,
        reviewIteration: 0,
        parentNodeRunId: top,
        shardKey: 'shard-1',
        status: 'pending',
        startedAt: Date.now(),
      })

      const latest = await pickLatestRow(h.db, h.taskId, 'rev_1')
      expect(latest.id).toBe(top)
    })

    test('C10 decided row + a later pending one of another review iteration: the later one is asked', async () => {
      // A done row at reviewIteration=4 + a pending row at reviewIteration=5.
      await seedAgentDone(h.db, h.taskId)
      const doneId = await seedReviewRow(h.db, h.taskId, {
        status: 'done',
        retryIndex: 0,
        reviewIteration: 4,
        finishedAt: Date.now() - 100,
      })
      const pendingId = await seedReviewRow(h.db, h.taskId, {
        status: 'pending',
        retryIndex: 1,
        reviewIteration: 5,
      })

      const { docVersions, nodeRuns } = tablesOf(h.db)
      const task = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
      const res = await dispatchReviewNode(
        withO2Closure({
          db: h.db,
          taskId: h.taskId,
          scopeRoot: task.worktreePath,
          appHome: h.appHome,
          definition: h.definition,
          node: h.definition.nodes.find((n) => n.id === 'rev_1')!,
          iteration: 0,
        }),
      )
      expect(res.kind).toBe('awaiting_review')

      const dvs = await h.db.select().from(docVersions).where(eq(docVersions.taskId, h.taskId))
      expect(dvs.map((version) => version.reviewIteration)).toEqual([5])

      expect(
        (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, doneId))
        )[0]!.status,
      ).toBe('done')
      expect(
        (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, pendingId))
        )[0]!.status,
      ).toBe('awaiting_review')
    })
  })
})
