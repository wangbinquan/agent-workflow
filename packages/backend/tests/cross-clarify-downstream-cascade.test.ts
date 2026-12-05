import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { withO2Closure } from './helpers/o2Closure'
// RFC-074 (was RFC-056 patch 2026-05-22 "Layer A sibling cascade").
//
// HISTORY: RFC-056 made the designer-rerun mint eagerly insert a fresh pending
// node_run for EVERY downstream node on a cross-clarify designer rerun, because
// the scheduler's cci-based freshness couldn't propagate a rerun lazily and
// downstream rows stayed `done` against stale upstream output.
//
// RFC-074 (PR-B, T-B8) REMOVES that eager cascade. Downstream propagation is now
// lazy + provenance-driven: the answer mints ONLY the designer's own rerun row
// (plus, since RFC-132, the questioner's unconditional continuation — which is a
// clarify-channel rerun, NOT a downstream cascade); the scheduler's per-batch
// `recomputeFreshnessAndDemote` demotes a downstream node once the designer's
// rerun actually produces a fresher done row (the node consumed the OLD designer
// run → stale → re-dispatched). The eager pre-mint was exactly the speculative
// over-trigger the RFC eliminates.
//
// These tests therefore now LOCK THE ABSENCE of the cascade: after answering the
// round with directive=continue (unified quick channel), the designer gets a
// rerun row but downstream nodes (rev1, …) keep their existing rows untouched.
//
//   in → designer → rev1 → questioner → rev2 → out
//                                  ↘  cross_clarify (clarify-channel; SKIP)
//
// End-to-end downstream re-run after a cross-clarify is covered by the
// combination scenarios (S13/S15) running the real scheduler.

import {
  type NodeRunFixtureSpec,
  nodeRunFixture,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createSqliteMemoryDistillEnqueuer } from './helpers/memoryDistill'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import type { ClarifyAnswer, ClarifyQuestion, WorkflowDefinition } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { encodeLineageSlotPath } from '../src/modules/task-execution/domain/executionIntent'
import { describeEachProvider } from './helpers/eachProvider'
import { autoDispatchClarifyRound } from '@/modules/collaboration/infrastructure/clarify/autoDispatch'
import { createClarifyRound } from '../src/modules/collaboration/infrastructure/clarify/service'
import {
  listTaskQuestions,
  reassignTaskQuestion,
} from '../src/modules/collaboration/infrastructure/taskQuestions'
import { dispatchTaskQuestions } from '../src/modules/collaboration/infrastructure/taskQuestionDispatch'
import { resetBroadcastersForTests } from '../src/platform/websocket/broadcaster'

const actor = { userId: 'u1', role: 'owner' as const }

// RFC-162: designer-by-default is DELETED — answering a cross round no longer auto-creates a
// designer entry. The "let the designer revise" is now a human reassign of the answered round's
// questioner card to the graph designer node (ADDS a roleKind='designer' row); dispatching that
// designer entry mints the designer rerun. The RFC-074 no-eager-cascade contract this file locks
// is unchanged — the dispatch still mints ONLY the frontier designer rerun, never downstream rows.
async function reassignThenDispatchDesigner(
  db: PersistenceDb,
  taskId: string,
  crossClarifyNodeRunId: string,
) {
  const questioner = (await listTaskQuestions(db, taskExecutionParticipants, taskId)).find(
    (e) => e.roleKind === 'questioner' && e.originNodeRunId === crossClarifyNodeRunId,
  )
  if (!questioner) throw new Error(`no questioner entry for round ${crossClarifyNodeRunId}`)
  await reassignTaskQuestion(db, taskExecutionParticipants, questioner.id, 'designer', actor)
  const designer = (await listTaskQuestions(db, taskExecutionParticipants, taskId)).find(
    (e) => e.roleKind === 'designer' && e.originNodeRunId === crossClarifyNodeRunId,
  )
  if (!designer) throw new Error(`no designer entry after reassign for ${crossClarifyNodeRunId}`)
  return dispatchTaskQuestions(db, taskExecutionParticipants, taskId, [designer.id], actor)
}

function makeQ(id: string): ClarifyQuestion {
  return {
    id,
    title: `Question ${id}`,
    kind: 'single',
    recommended: false,
    options: [
      { label: 'A', description: '', recommended: false, recommendationReason: '' },
      { label: 'B', description: '', recommended: false, recommendationReason: '' },
    ],
  }
}

function makeAns(qid: string): ClarifyAnswer {
  return { questionId: qid, selectedOptionIndices: [0], selectedOptionLabels: [], customText: '' }
}

function cascadeDef(): WorkflowDefinition {
  return {
    $schema_version: 4,
    inputs: [{ kind: 'text', key: 'requirement', label: 'r' }],
    nodes: [
      { id: 'in', kind: 'input' },
      { id: 'designer', kind: 'agent-single', agentName: 'designer' },
      { id: 'rev1', kind: 'review', sourceNodeId: 'designer', sourcePortName: 'docpath' },
      { id: 'questioner', kind: 'agent-single', agentName: 'questioner' },
      { id: 'rev2', kind: 'review', sourceNodeId: 'questioner', sourcePortName: 'docpath' },
      { id: 'out', kind: 'output', ports: [] },
      { id: 'cross1', kind: 'clarify-cross-agent' },
    ],
    edges: [
      {
        id: 'e_in_d',
        source: { nodeId: 'in', portName: 'requirement' },
        target: { nodeId: 'designer', portName: 'requirement' },
      },
      {
        id: 'e_d_r1',
        source: { nodeId: 'designer', portName: 'docpath' },
        target: { nodeId: 'rev1', portName: 'src' },
      },
      {
        id: 'e_r1_q',
        source: { nodeId: 'rev1', portName: 'approved_doc' },
        target: { nodeId: 'questioner', portName: 'requirement' },
      },
      {
        id: 'e_q_r2',
        source: { nodeId: 'questioner', portName: 'docpath' },
        target: { nodeId: 'rev2', portName: 'src' },
      },
      {
        id: 'e_r2_out',
        source: { nodeId: 'rev2', portName: 'approved_doc' },
        target: { nodeId: 'out', portName: 'final' },
      },
      // cross-clarify channel — questioner asks designer
      {
        id: 'e_q_cross',
        source: { nodeId: 'questioner', portName: '__clarify__' },
        target: { nodeId: 'cross1', portName: 'questions' },
      },
      {
        id: 'e_cross_d',
        source: { nodeId: 'cross1', portName: 'to_designer' },
        target: { nodeId: 'designer', portName: '__external_feedback__' },
      },
      {
        id: 'e_cross_q',
        source: { nodeId: 'cross1', portName: 'to_questioner' },
        target: { nodeId: 'questioner', portName: '__external_feedback__' },
      },
    ],
    outputs: [],
  }
}

async function seedTask(db: PersistenceDb): Promise<string> {
  const taskId = `task_${Math.random().toString(36).slice(2, 8)}`
  const def = cascadeDef()
  const wfId = `wf_${taskId}`
  await workflowFixture(db, {
    id: wfId,
    name: 'cascade',
    description: '',
    definition: JSON.stringify(def),
    version: 1,
    schemaVersion: 4,
  })
  await taskFixture(db, {
    id: taskId,
    executionLineageId: taskId,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    name: 'fixture-task',
    workflowId: wfId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp/aw-cascade',
    worktreePath: '/tmp/fixture-bound-root',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  return taskId
}

async function seedDoneRun(
  db: PersistenceDb,
  taskId: string,
  nodeId: string,
  fields: Partial<NodeRunFixtureSpec> = {},
): Promise<string> {
  const id = `nr_${nodeId}_${Math.random().toString(36).slice(2, 8)}`
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId,
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    ...fields,
  })
  return id
}

beforeEach(() => {
  resetBroadcastersForTests()
})
afterAll(() => {
  resetBroadcastersForTests()
})

describeEachProvider('RFC-359 cross-clarify-downstream-cascade database behavior', (harness) => {
  describe('RFC-074 — designer rerun no longer eagerly cascades downstream', () => {
    test('submit mints ONLY the designer rerun; downstream nodes are NOT pre-cascaded', async () => {
      const db = harness.db
      const taskId = await seedTask(db)
      // Seed a done designer + done downstream chain mirroring the
      // production failure shape.
      await seedDoneRun(db, taskId, 'in')
      await seedDoneRun(db, taskId, 'designer', {
        checkpoints: [{ mountPath: '', preSnapshot: 'snap-a' }],
      })
      await seedDoneRun(db, taskId, 'rev1')
      const qRun = await seedDoneRun(db, taskId, 'questioner')
      // rev2 / out haven't run yet — exercise the "node never ran" branch.

      const sess = await createClarifyRound({
        ...withO2Closure({
          kind: 'cross',
          db,
          taskId,
          intermediaryNodeId: 'cross1',
          askingNodeId: 'questioner',
          askingNodeRunId: qRun,
          targetConsumerNodeId: 'designer',
          loopIter: 0,
          questions: [makeQ('q1')],
        }),
        taskExecutionParticipants,
      })

      await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: sess.intermediaryNodeRunId,
        answers: [makeAns('q1')],
        actor,
      })
      const disp = await reassignThenDispatchDesigner(db, taskId, sess.intermediaryNodeRunId)
      expect(disp.reruns.some((r) => r.targetNodeId === 'designer')).toBe(true)

      const { nodeRuns } = tablesOf(db)
      // Designer's new pending row carries clarifyIteration=1.
      const designerRows = await db
        .select()
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, taskId), eq(nodeRuns.nodeId, 'designer')))
      expect(designerRows.length).toBe(2)
      const designerFresh = designerRows.find((r) => r.status === 'pending')
      // RFC-074 PR-C: the designer rerun is a fresh pending insert (latest id wins).
      expect(designerFresh).toBeDefined()

      // RFC-074 NO-CASCADE LOCK: rev1 is NOT pre-minted a pending row. It keeps
      // exactly its single done row from iteration 0; the scheduler will demote +
      // re-dispatch it lazily once the designer rerun produces a fresher done row
      // (provenance freshness, recomputeFreshnessAndDemote).
      const rev1Rows = await db
        .select()
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, taskId), eq(nodeRuns.nodeId, 'rev1')))
      expect(rev1Rows.length, 'rev1 should NOT be pre-cascaded (single done row)').toBe(1)
      expect(rev1Rows[0]?.status).toBe('done')

      // RFC-132 (§6 delta 1): the questioner DOES get exactly one pending rerun — its
      // unconditional clarify continuation (cause 'cross-clarify-questioner-rerun'),
      // minted by the unified dispatch alongside the designer rerun. It is a
      // clarify-channel rerun, NOT an eager downstream cascade.
      const qRows = await db
        .select()
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, taskId), eq(nodeRuns.nodeId, 'questioner')))
      const qPending = qRows.filter((r) => r.status === 'pending')
      expect(qPending.length, 'exactly one questioner continuation rerun').toBe(1)
      expect(qPending[0]?.rerunCause).toBe('cross-clarify-questioner-rerun')

      // Nodes that NEVER ran (rev2, out) have no rows either way.
      for (const nodeId of ['rev2', 'out']) {
        const rows = await db
          .select()
          .from(nodeRuns)
          .where(and(eq(nodeRuns.taskId, taskId), eq(nodeRuns.nodeId, nodeId)))
        expect(rows.length, `${nodeId} should have NO rows (never ran)`).toBe(0)
      }

      // STRICT downstream only: the upstream `in` node is NOT cascaded.
      const inRows = await db
        .select()
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, taskId), eq(nodeRuns.nodeId, 'in')))
      expect(inRows.length, 'in should have its single done row only — not cascaded').toBe(1)
      expect(inRows[0]?.status).toBe('done')
    })

    test('submit does not pre-mint a downstream rev1 row (no cascade to be idempotent about)', async () => {
      const db = harness.db
      const taskId = await seedTask(db)
      await seedDoneRun(db, taskId, 'designer')
      await seedDoneRun(db, taskId, 'rev1')
      const qRun = await seedDoneRun(db, taskId, 'questioner')

      const sess = await createClarifyRound({
        ...withO2Closure({
          kind: 'cross',
          db,
          taskId,
          intermediaryNodeId: 'cross1',
          askingNodeId: 'questioner',
          askingNodeRunId: qRun,
          targetConsumerNodeId: 'designer',
          loopIter: 0,
          questions: [makeQ('q1')],
        }),
        taskExecutionParticipants,
      })
      await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: sess.intermediaryNodeRunId,
        answers: [makeAns('q1')],
        actor,
      })
      const { nodeRuns } = tablesOf(db)
      const rev1Count = (
        await db
          .select()
          .from(nodeRuns)
          .where(and(eq(nodeRuns.taskId, taskId), eq(nodeRuns.nodeId, 'rev1')))
      ).length
      // RFC-074: no cascade row is minted on rev1 — it keeps its single done row.
      // (The answer mints only the designer rerun + the questioner continuation;
      // downstream re-runs are driven lazily by the scheduler's freshness recompute.)
      expect(rev1Count).toBe(1)
    })

    test('clarify-channel edges are skipped — cascade does NOT mint a pending row on the cross-clarify node itself', async () => {
      const db = harness.db
      const taskId = await seedTask(db)
      await seedDoneRun(db, taskId, 'designer')
      const qRun = await seedDoneRun(db, taskId, 'questioner')

      const sess = await createClarifyRound({
        ...withO2Closure({
          kind: 'cross',
          db,
          taskId,
          intermediaryNodeId: 'cross1',
          askingNodeId: 'questioner',
          askingNodeRunId: qRun,
          targetConsumerNodeId: 'designer',
          loopIter: 0,
          questions: [makeQ('q1')],
        }),
        taskExecutionParticipants,
      })
      await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: sess.intermediaryNodeRunId,
        answers: [makeAns('q1')],
        actor,
      })
      const { nodeRuns } = tablesOf(db)
      // The cross-clarify node itself is reachable from designer ONLY via
      // a clarify-channel edge (to_designer → __external_feedback__), so
      // the BFS skips it. The cross-clarify node_run minted by
      // createClarifyRound is the only row, and it transitioned
      // pending → awaiting_human → done via the answer's full seal.
      const crossRows = await db
        .select()
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, taskId), eq(nodeRuns.nodeId, 'cross1')))
      expect(crossRows.length, 'cross-clarify node should NOT receive a cascade-minted row').toBe(1)
    })

    test('a downstream rev1 with rich clarify/retry history is left untouched (no cascade overwrite)', async () => {
      const db = harness.db
      const taskId = await seedTask(db)
      await seedDoneRun(db, taskId, 'designer')
      // rev1 had been through 3 self-clarify rounds + 2 retries by the time
      // cross-clarify fired — the cascade must not destroy this history.
      await seedDoneRun(db, taskId, 'rev1', {
        retryIndex: 2,
        checkpoints: [{ mountPath: '', preSnapshot: 'snap-r1-final' }],
      })
      const qRun = await seedDoneRun(db, taskId, 'questioner', {
        checkpoints: [{ mountPath: '', preSnapshot: 'snap-q-final' }],
      })

      const sess = await createClarifyRound({
        ...withO2Closure({
          kind: 'cross',
          db,
          taskId,
          intermediaryNodeId: 'cross1',
          askingNodeId: 'questioner',
          askingNodeRunId: qRun,
          targetConsumerNodeId: 'designer',
          loopIter: 0,
          questions: [makeQ('q1')],
        }),
        taskExecutionParticipants,
      })
      await autoDispatchClarifyRound({
        taskExecutionParticipants,
        db,
        memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
        originNodeRunId: sess.intermediaryNodeRunId,
        answers: [makeAns('q1')],
        actor,
      })
      const rev1Rows = await readNodeRunFixtures(db, {
        $and: [{ taskId }, { nodeId: 'rev1' }],
      })
      // RFC-074: no cascade row is minted, so rev1's hard-won history (cci=3,
      // retry=2, preSnapshot) is left exactly as-is — there is no append-only
      // pending row to validate. The designer rerun + lazy freshness will
      // re-dispatch rev1 later (recording fresh consumed) without destroying this.
      expect(rev1Rows.length, 'rev1 keeps its single done row').toBe(1)
      expect(rev1Rows[0]?.status).toBe('done')
      expect(
        rev1Rows[0]?.checkpoints.find((checkpoint) => checkpoint.mountPath === '')?.preSnapshot ??
          null,
      ).toBe('snap-r1-final')
      expect(rev1Rows[0]?.retryIndex).toBe(2)
    })
  })
})
