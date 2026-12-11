import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { nodeRunFixtureColumns } from './helpers/model/nodeRun'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { withO2Closure } from './helpers/o2Closure'
// RFC-053 PR-A T1a — node_run.status transition matrix, *current* behavior.
//
// Each test exercises one service-layer entry point that mutates
// `node_runs.status`, asserting the post-state. This file is the LIVING
// state diagram for review / clarify / retry / orphan paths — when PR-B
// introduces `transitionNodeRunStatus()`, these tests must keep passing
// (and a sibling `lifecycle-transition-table.test.ts` will assert
// `nextNodeRunStatus()` directly on the same matrix).
//
// Skipped here on purpose (covered in dedicated files; touching runner /
// scheduler / shutdown requires stub-opencode and is expensive):
//   - runner.ts pending → running / running → done / running → failed /
//     running → awaiting_human (covered by scheduler-*.test.ts and
//     review-state-machine.test.ts via stub-opencode)
//   - task.ts cancelTask drives node_runs via scheduler abort (covered by
//     tasks.test.ts e2e routes)
//   - shutdown.ts graceful drives the same as cancel (covered by
//     daemon-related tests)

import {
  agentFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  patchNodeRunFixture,
  patchTaskFixture,
  readNodeRunOutputFixtures,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { createSqliteMemoryDistillEnqueuer } from './helpers/memoryDistill'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { createRetryEngine } from './helpers/retryEngine'
import { insertLegacySelfClarify } from './clarify-fixtures'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { dispatchReviewNode } from '@/modules/collaboration/infrastructure/review'
import { submitReviewDecision } from './helpers/reviewUseCases'
import { autoDispatchClarifyRound } from './helpers/clarifyUseCases'
import { reapOrphanRuns } from '../src/modules/task-execution/infrastructure/local/orphanRunReap'
import { runGit } from '../src/platform/execution/local/gitProcess'
import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import { taskRecoveryOperations } from './helpers/taskRecoveryOperations'

interface Harness {
  db: PersistenceDb
  appHome: string
  repoPath: string
  taskId: string
  definition: WorkflowDefinition
  cleanup: () => void
}

async function buildHarness(
  db: PersistenceDb,
  opts?: {
    /** When true, seed a sibling review node so reject-cascade tests have a target. */
    withSiblingReview?: boolean
  },
): Promise<Harness> {
  const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc053-t1a-'))
  const appHome = join(tmp, 'appHome')
  const repoPath = join(tmp, 'repo')
  mkdirSync(appHome, { recursive: true })
  mkdirSync(repoPath, { recursive: true })
  await runGit(repoPath, ['init', '-q', '-b', 'main'])
  await runGit(repoPath, ['config', 'user.email', 't@t.test'])
  await runGit(repoPath, ['config', 'user.name', 't'])
  writeFileSync(join(repoPath, 'README.md'), '# repo\n')
  await runGit(repoPath, ['add', '.'])
  await runGit(repoPath, ['commit', '-q', '-m', 'init'])

  const { agents } = tablesOf(db)
  // RFC-359 AC-1（第 9 刀）：库由 `describeEachProvider` 提供，一个用例内可能建**两次**
  // harness（A7 就在测试体里再建一次带兄弟评审节点的），两次共用同一个库。
  // 代理名是唯一键，所以这里按名字幂等地种——合并前每次 harness 各自建一个内存库，
  // 撞不上；现在撞得上，而且两个引擎都撞。
  const seededAgent = await db
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.name, 'doc'))
    .limit(1)
  if (seededAgent.length === 0) {
    await agentFixture(db, {
      id: ulid(),
      name: 'doc',
      description: '',
      outputs: JSON.stringify(['docpath', 'sidecar']),
      permission: '{}',
      skills: '[]',
      frontmatterExtra: '{}',
      bodyMd: '',
    })
  }

  const nodes: WorkflowNode[] = [
    { id: 'doc', kind: 'agent-single', agentName: 'doc', promptTemplate: '' } as WorkflowNode,
    {
      id: 'rev_1',
      kind: 'review',
      inputSource: { nodeId: 'doc', portName: 'docpath' },
    } as unknown as WorkflowNode,
  ]
  if (opts?.withSiblingReview === true) {
    nodes.push({
      id: 'rev_2',
      kind: 'review',
      inputSource: { nodeId: 'doc', portName: 'sidecar' },
    } as unknown as WorkflowNode)
  }
  const definition: WorkflowDefinition = {
    $schema_version: 2,
    inputs: [],
    nodes,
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

async function seedAgentDone(
  db: PersistenceDb,
  taskId: string,
  opts: { retryIndex?: number; clarifyIteration?: number; ports?: Record<string, string> } = {},
): Promise<string> {
  const id = ulid()
  const ports = opts.ports ?? { docpath: '# v1', sidecar: '# side v1' }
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
  for (const [portName, content] of Object.entries(ports)) {
    await nodeRunOutputFixture(db, { nodeRunId: id, portName, content })
  }
  return id
}

async function seedReviewRow(
  db: PersistenceDb,
  taskId: string,
  nodeId: string,
  status: 'pending' | 'awaiting_review',
  reviewIteration = 0,
): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId,
    iteration: 0,
    retryIndex: 0,
    reviewIteration,
    status,
    startedAt: Date.now() - 50,
  })
  return id
}

async function parkTaskAtReviewForFixture(h: Harness): Promise<void> {
  await patchTaskFixture(h.db, { id: h.taskId }, { status: 'awaiting_review' })
}

// RFC-359 AC-1（第 9 刀）：本文件的重试段验的是**共用**那一份 `retry`（两份实现已合一），
// 所以整份矩阵在两个引擎上各跑一遍——合并前它只喂 SQLite 那一份。
describeEachProvider(
  'RFC-053 PR-A T1a — node_run.status transition matrix (current behavior)',
  (harness) => {
    let h: Harness

    beforeEach(async () => {
      h = await buildHarness(harness.db)
    })
    afterEach(() => h.cleanup())

    describe('Section A: review', () => {
      test('A1 dispatchReviewNode mints fresh awaiting_review row when none exists', async () => {
        await seedAgentDone(h.db, h.taskId)
        const { nodeRuns } = tablesOf(h.db)
        const task = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
        const reviewNode = h.definition.nodes.find((n) => n.id === 'rev_1')!

        const res = await dispatchReviewNode(
          withO2Closure({
            db: h.db,
            taskId: h.taskId,
            scopeRoot: task.worktreePath,
            appHome: h.appHome,
            definition: h.definition,
            node: reviewNode,
            iteration: 0,
          }),
        )
        expect(res.kind).toBe('awaiting_review')

        const rows = await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(and(eq(nodeRuns.taskId, h.taskId), eq(nodeRuns.nodeId, 'rev_1')))
        expect(rows.length).toBe(1)
        expect(rows[0]!.status).toBe('awaiting_review')
        expect(rows[0]!.reviewIteration).toBe(0)
      })

      test('A2 dispatchReviewNode reuse: pending row → awaiting_review (post-iterate path)', async () => {
        await seedAgentDone(h.db, h.taskId)
        const { nodeRuns } = tablesOf(h.db)
        const task = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
        const reviewRunId = await seedReviewRow(h.db, h.taskId, 'rev_1', 'pending', 3)
        const reviewNode = h.definition.nodes.find((n) => n.id === 'rev_1')!

        const res = await dispatchReviewNode(
          withO2Closure({
            db: h.db,
            taskId: h.taskId,
            scopeRoot: task.worktreePath,
            appHome: h.appHome,
            definition: h.definition,
            node: reviewNode,
            iteration: 0,
          }),
        )
        expect(res.kind).toBe('awaiting_review')

        const after = (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, reviewRunId))
        )[0]!
        expect(after.status).toBe('awaiting_review')
        expect(after.reviewIteration).toBe(3) // preserved
      })

      test('A3 dispatchReviewNode is idempotent on existing awaiting_review + pending doc_version', async () => {
        await seedAgentDone(h.db, h.taskId)
        const { docVersions } = tablesOf(h.db)
        const task = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
        const reviewRunId = await seedReviewRow(h.db, h.taskId, 'rev_1', 'awaiting_review', 0)
        // Pre-existing pending doc_version (simulates daemon restart resume).
        const dvId = ulid()
        mkdirSync(join(h.appHome, 'doc_versions'), { recursive: true })
        writeFileSync(join(h.appHome, 'doc_versions', 'v1.md'), '# v1')
        await insertOne(h.db, docVersions, {
          id: dvId,
          taskId: h.taskId,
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
        const reviewNode = h.definition.nodes.find((n) => n.id === 'rev_1')!

        await dispatchReviewNode(
          withO2Closure({
            db: h.db,
            taskId: h.taskId,
            scopeRoot: task.worktreePath,
            appHome: h.appHome,
            definition: h.definition,
            node: reviewNode,
            iteration: 0,
          }),
        )

        const dvs = await h.db.select().from(docVersions).where(eq(docVersions.taskId, h.taskId))
        expect(dvs.length).toBe(1) // no phantom v2
        expect(dvs[0]!.id).toBe(dvId)
      })

      test('A4 submitReviewDecision approve: awaiting_review → done + outputs written', async () => {
        await seedAgentDone(h.db, h.taskId)
        const reviewRunId = await seedReviewRow(h.db, h.taskId, 'rev_1', 'awaiting_review', 2)
        await parkTaskAtReviewForFixture(h)
        mkdirSync(join(h.appHome, 'doc_versions'), { recursive: true })
        writeFileSync(join(h.appHome, 'doc_versions', 'v3.md'), '# body')
        const { docVersions, nodeRuns } = tablesOf(h.db)
        await insertOne(h.db, docVersions, {
          id: ulid(),
          taskId: h.taskId,
          reviewNodeId: 'rev_1',
          reviewNodeRunId: reviewRunId,
          sourceNodeId: 'doc',
          sourcePortName: 'docpath',
          versionIndex: 3,
          reviewIteration: 2,
          ...contentRowColumns(
            legacyContentRef('review-body-path', 'local-file', 'doc_versions/v3.md'),
          ),
          decision: 'pending',
        })

        const res = await submitReviewDecision(
          withO2Closure({
            db: h.db,
            appHome: h.appHome,
            nodeRunId: reviewRunId,
            decision: 'approved',
            expectedReviewIteration: 2,
            author: 'tester',
          }),
        )
        expect(res.resumeRequired).toBe(true)

        const after = (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, reviewRunId))
        )[0]!
        expect(after.status).toBe('done')
        expect(after.finishedAt).not.toBeNull()
        const outs = await readNodeRunOutputFixtures(h.db, { nodeRunId: reviewRunId })
        const ports = new Set(outs.map((o) => o.portName))
        expect(ports.has('approved_doc')).toBe(true)
        expect(ports.has('approval_meta')).toBe(true)
      })

      test('A5 submitReviewDecision iterate: awaiting_review → pending + bumps reviewIteration + cancels upstream', async () => {
        const agentRunId = await seedAgentDone(h.db, h.taskId, { ports: { docpath: '# v1' } })
        const reviewRunId = await seedReviewRow(h.db, h.taskId, 'rev_1', 'awaiting_review', 0)
        await parkTaskAtReviewForFixture(h)
        mkdirSync(join(h.appHome, 'doc_versions'), { recursive: true })
        writeFileSync(join(h.appHome, 'doc_versions', 'v1.md'), '# v1')
        const { docVersions, nodeRuns } = tablesOf(h.db)
        await insertOne(h.db, docVersions, {
          id: ulid(),
          taskId: h.taskId,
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

        const res = await submitReviewDecision(
          withO2Closure({
            db: h.db,
            appHome: h.appHome,
            nodeRunId: reviewRunId,
            decision: 'iterated',
            expectedReviewIteration: 0,
            author: 'tester',
          }),
        )
        expect(res.resumeRequired).toBe(true)
        expect(res.reviewIteration).toBe(1)

        const reviewAfter = (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, reviewRunId))
        )[0]!
        expect(reviewAfter.status).toBe('pending')
        expect(reviewAfter.reviewIteration).toBe(1)

        // Old upstream agent row is canceled (supersede).
        const agentAfter = (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, agentRunId))
        )[0]!
        expect(agentAfter.status).toBe('canceled')
        expect(agentAfter.errorMessage ?? '').toContain('superseded-by-review-iterated')

        // A fresh upstream agent row at retryIndex+1 is minted as pending.
        const agentRows = await readNodeRunFixtures(h.db, {
          $and: [{ taskId: h.taskId }, { nodeId: 'doc' }],
        })
        const fresh = agentRows.find((r) => r.retryIndex === 1)
        expect(fresh).toBeDefined()
        expect(fresh!.status).toBe('pending')
      })

      test('A6 submitReviewDecision reject: awaiting_review → pending + decisionReason saved', async () => {
        const agentRunId = await seedAgentDone(h.db, h.taskId, { ports: { docpath: '# v1' } })
        const reviewRunId = await seedReviewRow(h.db, h.taskId, 'rev_1', 'awaiting_review', 0)
        await parkTaskAtReviewForFixture(h)
        mkdirSync(join(h.appHome, 'doc_versions'), { recursive: true })
        writeFileSync(join(h.appHome, 'doc_versions', 'v1.md'), '# v1')
        const dvId = ulid()
        const { docVersions, nodeRuns } = tablesOf(h.db)
        await insertOne(h.db, docVersions, {
          id: dvId,
          taskId: h.taskId,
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

        const res = await submitReviewDecision(
          withO2Closure({
            db: h.db,
            appHome: h.appHome,
            nodeRunId: reviewRunId,
            decision: 'rejected',
            expectedReviewIteration: 0,
            author: 'tester',
            rejectReason: 'try again',
          }),
        )
        expect(res.resumeRequired).toBe(true)

        const reviewAfter = (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, reviewRunId))
        )[0]!
        expect(reviewAfter.status).toBe('pending')

        const dvAfter = (await h.db.select().from(docVersions).where(eq(docVersions.id, dvId)))[0]!
        expect(dvAfter.decision).toBe('rejected')
        expect(dvAfter.decisionReason).toBe('try again')

        const agentAfter = (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, agentRunId))
        )[0]!
        expect(agentAfter.status).toBe('canceled')
        expect(agentAfter.errorMessage ?? '').toContain('superseded-by-review-rejected')
      })

      test('A7 submitReviewDecision sibling cascade on reject: sibling awaiting_review → awaiting_review (bumped iteration)', async () => {
        // RFC-005 A2: reject cascades to all siblings sharing the upstream port.
        // Sibling reviews stay awaiting_review (with bumped reviewIteration), so
        // the user re-reviews; the cascaded review row's reviewIteration moves
        // forward. (This intentionally exercises a same-status transition with a
        // side effect — kept here to lock the cascade behavior.)
        h = await buildHarness(harness.db, { withSiblingReview: true })
        const agentRunId = await seedAgentDone(h.db, h.taskId)
        const rev1RunId = await seedReviewRow(h.db, h.taskId, 'rev_1', 'awaiting_review', 0)
        const rev2RunId = await seedReviewRow(h.db, h.taskId, 'rev_2', 'awaiting_review', 0)
        await parkTaskAtReviewForFixture(h)
        mkdirSync(join(h.appHome, 'doc_versions'), { recursive: true })
        writeFileSync(join(h.appHome, 'doc_versions', 'v1.md'), '# v1')
        writeFileSync(join(h.appHome, 'doc_versions', 'v1s.md'), '# side v1')
        const { docVersions, nodeRuns } = tablesOf(h.db)
        await insertOne(h.db, docVersions, {
          id: ulid(),
          taskId: h.taskId,
          reviewNodeId: 'rev_1',
          reviewNodeRunId: rev1RunId,
          sourceNodeId: 'doc',
          sourcePortName: 'docpath',
          versionIndex: 1,
          reviewIteration: 0,
          ...contentRowColumns(
            legacyContentRef('review-body-path', 'local-file', 'doc_versions/v1.md'),
          ),
          decision: 'pending',
        })
        await insertOne(h.db, docVersions, {
          id: ulid(),
          taskId: h.taskId,
          reviewNodeId: 'rev_2',
          reviewNodeRunId: rev2RunId,
          sourceNodeId: 'doc',
          sourcePortName: 'sidecar',
          versionIndex: 1,
          reviewIteration: 0,
          ...contentRowColumns(
            legacyContentRef('review-body-path', 'local-file', 'doc_versions/v1s.md'),
          ),
          decision: 'pending',
        })

        await submitReviewDecision(
          withO2Closure({
            db: h.db,
            appHome: h.appHome,
            nodeRunId: rev1RunId,
            decision: 'rejected',
            expectedReviewIteration: 0,
            author: 'tester',
            rejectReason: 'r',
          }),
        )

        // rev_2 is cascaded — its row's reviewIteration bumped, status remains
        // awaiting_review (the sibling still waits for the user to re-review
        // the regenerated doc_version once upstream regenerates).
        const rev2After = (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, rev2RunId))
        )[0]!
        expect(rev2After.reviewIteration).toBeGreaterThan(0)
        // Status post-cascade: stays awaiting_review (waiting for re-review).
        expect(['awaiting_review', 'pending']).toContain(rev2After.status)

        void agentRunId
      })

      test('A8 submitReviewDecision on already-done row throws ConflictError(review-not-awaiting)', async () => {
        const reviewRunId = await seedReviewRow(h.db, h.taskId, 'rev_1', 'awaiting_review', 0)
        // Pre-flip to done — simulates a second concurrent approve.
        await patchNodeRunFixture(
          h.db,
          { id: reviewRunId },
          { status: 'done', finishedAt: Date.now() },
        )

        let threw = false
        let code: string | undefined
        try {
          await submitReviewDecision(
            withO2Closure({
              db: h.db,
              appHome: h.appHome,
              nodeRunId: reviewRunId,
              decision: 'approved',
              expectedReviewIteration: 0,
              author: 'tester',
            }),
          )
        } catch (err) {
          threw = true
          code = (err as { code?: string }).code
        }
        expect(threw).toBe(true)
        expect(code).toBe('review-not-awaiting')
      })

      test('A9 submitReviewDecision with stale reviewIteration throws ConflictError', async () => {
        const reviewRunId = await seedReviewRow(h.db, h.taskId, 'rev_1', 'awaiting_review', 3)
        let code: string | undefined
        try {
          await submitReviewDecision(
            withO2Closure({
              db: h.db,
              appHome: h.appHome,
              nodeRunId: reviewRunId,
              decision: 'approved',
              expectedReviewIteration: 0,
              author: 'tester',
            }),
          )
        } catch (err) {
          code = (err as { code?: string }).code
        }
        expect(code).toBe('review-iteration-mismatch')
      })
    })

    describe('Section B: retry cascade mint', () => {
      test('B1 retryNode on agent: mints retry+1 row at status=failed errorMessage=queued for retry', async () => {
        await patchTaskFixture(h.db, { id: h.taskId }, { status: 'failed', errorSummary: 'boom' })
        const agentRunId = ulid()
        await nodeRunFixture(h.db, {
          id: agentRunId,
          taskId: h.taskId,
          nodeId: 'doc',
          status: 'failed',
          retryIndex: 0,
          iteration: 0,
          startedAt: Date.now() - 100,
          finishedAt: Date.now() - 50,
        })

        await createRetryEngine(h.db, { appHome: h.appHome }).retry({
          taskId: h.taskId,
          nodeRunId: agentRunId,
          cascade: false,
        })

        const rows = await readNodeRunFixtures(h.db, { taskId: h.taskId })
        const fresh = rows.find((r) => r.nodeId === 'doc' && r.retryIndex === 1)
        expect(fresh).toBeDefined()
        expect(fresh!.status).toBe('failed')
        expect(fresh!.errorMessage).toBe('queued for retry')
      })

      test('B2 retryNode with cascade: review/clarify/output downstream are NOT minted (RFC-052)', async () => {
        const { nodeRuns } = tablesOf(h.db)
        // Already covered exhaustively in retry-node-no-review-cascade.test.ts;
        // re-asserted here as the canonical entry in the transition matrix.
        await patchTaskFixture(h.db, { id: h.taskId }, { status: 'failed', errorSummary: 'boom' })
        const agentRunId = ulid()
        await nodeRunFixture(h.db, {
          id: agentRunId,
          taskId: h.taskId,
          nodeId: 'doc',
          status: 'failed',
          retryIndex: 0,
          iteration: 0,
          startedAt: Date.now() - 100,
          finishedAt: Date.now() - 50,
        })
        await seedReviewRow(h.db, h.taskId, 'rev_1', 'awaiting_review', 0)

        await createRetryEngine(h.db, { appHome: h.appHome }).retry({
          taskId: h.taskId,
          nodeRunId: agentRunId,
          cascade: true,
        })

        const reviewRows = await h.db
          .select(nodeRunFixtureColumns(h.db))
          .from(nodeRuns)
          .where(eq(nodeRuns.nodeId, 'rev_1'))
        // Only the awaiting_review row exists — no placeholder.
        expect(reviewRows.length).toBe(1)
        expect(reviewRows[0]!.status).toBe('awaiting_review')
      })
    })

    describe('Section C: orphan reap', () => {
      test('C1 reapOrphanRuns flips running tasks → interrupted', async () => {
        const { nodeRuns } = tablesOf(h.db)
        await patchTaskFixture(h.db, { id: h.taskId }, { status: 'running' })
        const runRunId = ulid()
        await nodeRunFixture(h.db, {
          id: runRunId,
          taskId: h.taskId,
          nodeId: 'doc',
          status: 'running',
          retryIndex: 0,
          iteration: 0,
          startedAt: Date.now() - 100,
        })
        const pendingRunId = ulid()
        await nodeRunFixture(h.db, {
          id: pendingRunId,
          taskId: h.taskId,
          nodeId: 'doc',
          status: 'pending',
          retryIndex: 1,
          iteration: 0,
          startedAt: Date.now() - 50,
        })

        const result = await reapOrphanRuns(taskRecoveryOperations(h.db))
        expect(result.tasks).toBe(1)
        expect(result.runs).toBe(2)

        const taskAfter = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
        expect(taskAfter.status).toBe('interrupted')
        expect(taskAfter.errorSummary).toBe('daemon-restart')

        const runAfter = (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, runRunId))
        )[0]!
        expect(runAfter.status).toBe('interrupted')

        const pendingAfter = (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, pendingRunId))
        )[0]!
        expect(pendingAfter.status).toBe('interrupted')
      })

      test('C2 reapOrphanRuns leaves awaiting_review / done rows alone', async () => {
        const { nodeRuns } = tablesOf(h.db)
        await patchTaskFixture(h.db, { id: h.taskId }, { status: 'awaiting_review' })
        const awaitingId = await seedReviewRow(h.db, h.taskId, 'rev_1', 'awaiting_review', 0)
        const doneId = ulid()
        await nodeRunFixture(h.db, {
          id: doneId,
          taskId: h.taskId,
          nodeId: 'doc',
          status: 'done',
          retryIndex: 0,
          iteration: 0,
          startedAt: Date.now() - 100,
          finishedAt: Date.now() - 50,
        })

        await reapOrphanRuns(taskRecoveryOperations(h.db))

        const taskAfter = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
        // awaiting_review tasks are NOT reaped (only `running` is).
        expect(taskAfter.status).toBe('awaiting_review')
        const awaitingAfter = (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, awaitingId))
        )[0]!
        expect(awaitingAfter.status).toBe('awaiting_review')
        const doneAfter = (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, doneId))
        )[0]!
        expect(doneAfter.status).toBe('done')
      })
    })

    describe('Section D: clarify resume', () => {
      test('D1 answering the clarify round closes session, sets clarify node_run to done, mints fresh asker rerun', async () => {
        // Setup: agent node_run awaiting_human + clarify node_run awaiting_human
        // + clarify_session awaiting_human (+ its clarify_rounds mirror). The
        // 'doc' asker node must exist in the workflowSnapshot (buildHarness) —
        // the answer dispatch resolves its agent/target from the snapshot.
        const agentRunId = ulid()
        const { nodeRuns, clarifyRounds } = tablesOf(h.db)
        await nodeRunFixture(h.db, {
          id: agentRunId,
          taskId: h.taskId,
          nodeId: 'doc',
          status: 'awaiting_human',
          retryIndex: 0,
          iteration: 0,
          startedAt: Date.now() - 100,
          opencodeSessionId: 'opencode-session-1',
        })
        // The clarify node itself needs no workflow-definition entry — the
        // service keys off the clarify node_run id / round row. Seed the clarify
        // run row to be closed.
        const clarifyRunId = ulid()
        await nodeRunFixture(h.db, {
          id: clarifyRunId,
          taskId: h.taskId,
          nodeId: 'clarify_x',
          status: 'awaiting_human',
          retryIndex: 0,
          iteration: 0,
          startedAt: Date.now() - 50,
        })
        const sessionId = ulid()
        const questions = [
          {
            id: 'q1',
            title: 'Pick one',
            kind: 'single',
            recommended: false,
            options: [
              { label: 'A', description: '', recommended: false, recommendationReason: '' },
              { label: 'B', description: '', recommended: false, recommendationReason: '' },
            ],
          },
        ]
        await insertLegacySelfClarify(h.db, {
          id: sessionId,
          taskId: h.taskId,
          clarifyNodeId: 'clarify_x',
          clarifyNodeRunId: clarifyRunId,
          sourceAgentNodeId: 'doc',
          sourceAgentNodeRunId: agentRunId,
          iterationIndex: 0,
          status: 'awaiting_human',
          questionsJson: JSON.stringify(questions),
          answersJson: '{}',
          createdAt: Date.now() - 30,
        })
        await autoDispatchClarifyRound({
          taskExecutionParticipants,
          db: h.db,
          memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(h.db),
          originNodeRunId: clarifyRunId,
          answers: [
            {
              questionId: 'q1',
              selectedOptionIndices: [0],
              selectedOptionLabels: ['A'],
              customText: '',
            },
          ],
          actor: { userId: 'u1', role: 'owner' },
        })

        // Clarify node_run → done.
        const clarifyAfter = (
          await h.db
            .select(nodeRunFixtureColumns(h.db))
            .from(nodeRuns)
            .where(eq(nodeRuns.id, clarifyRunId))
        )[0]!
        expect(clarifyAfter.status).toBe('done')
        expect(clarifyAfter.finishedAt).not.toBeNull()
        // Session closed.
        const sessAfter = (
          await h.db.select().from(clarifyRounds).where(eq(clarifyRounds.id, sessionId))
        )[0]!
        expect(sessAfter.status).toBe('answered')

        // Fresh agent rerun minted by the answer dispatch. RFC-132: the dispatch
        // mints at retryIndex = max(top-level retryIndex at the anchor iteration)
        // + 1 — the seeded doc run sits at retryIndex 0, so the rerun lands at 1
        // (the legacy immediate mint used retryIndex 0).
        const agentRows = await readNodeRunFixtures(h.db, {
          $and: [{ taskId: h.taskId }, { nodeId: 'doc' }],
        })
        const fresh = agentRows.find((r) => r.status === 'pending')
        expect(fresh).toBeDefined()
        expect(fresh!.retryIndex).toBe(1)
        expect(fresh!.status).toBe('pending')
      })
    })
  },
)
