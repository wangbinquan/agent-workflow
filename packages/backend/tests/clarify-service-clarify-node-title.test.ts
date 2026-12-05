import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
// Locks in RFC-037 follow-up: clarify list + detail surface the user-set
// `WorkflowNode.title` for the *clarify* node itself (parallel to the
// existing `sourceAgentNodeTitle` enrichment), so the frontend can render
// "任务名 / 节点标题" exactly the way the review side already does.
//
// Three scenarios — same matrix the sourceAgentNodeTitle test uses:
//   1. Snapshot has `title: 'Ask user about the DB'` on the clarify node
//      → both listClarifySummaries and getClarifyDetail surface it.
//   2. Snapshot has no title (legacy node) → field is null and the frontend
//      falls back to clarifyNodeId.
//   3. Snapshot JSON is corrupt → field is null (no throw).

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { afterAll, beforeEach, expect, test } from 'bun:test'
import { insertLegacySelfClarify } from './clarify-fixtures'
import {
  getClarifyRoundDetail,
  listClarifyRoundSummaries,
} from '../src/modules/collaboration/infrastructure/clarifyRounds'
import { resetBroadcastersForTests } from '../src/platform/websocket/broadcaster'
import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'

function buildDef(clarifyNode: WorkflowNode): WorkflowDefinition {
  return {
    $schema_version: 3,
    inputs: [],
    nodes: [
      { id: 'agent_coder_01', kind: 'agent-single', agentName: 'coder' } as WorkflowNode,
      clarifyNode,
    ],
    edges: [
      {
        id: 'e1',
        source: { nodeId: 'agent_coder_01', portName: '__clarify__' },
        target: { nodeId: clarifyNode.id, portName: 'questions' },
      },
      {
        id: 'e2',
        source: { nodeId: clarifyNode.id, portName: 'answers' },
        target: { nodeId: 'agent_coder_01', portName: '__clarify_response__' },
      },
    ],
    outputs: [],
  }
}

async function seedSessionForSnapshot(
  db: PersistenceDb,
  snapshotJson: string,
  clarifyNodeId: string,
): Promise<{ taskId: string; intermediaryNodeRunId: string }> {
  const taskId = `task_${Math.random().toString(36).slice(2, 8)}`
  await workflowFixture(db, {
    id: `wf_${taskId}`,
    name: 'stub',
    description: '',
    definition: snapshotJson,
    version: 1,
    schemaVersion: 3,
  })
  await taskFixture(db, {
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    name: 'fixture-task',
    id: taskId,
    workflowId: `wf_${taskId}`,
    workflowSnapshot: snapshotJson,
    repoPath: '/tmp/aw-clarify-node-title-test/repo',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: JSON.stringify({}),
    startedAt: Date.now(),
  })
  const clarifyNodeRunId = `nr_clarify_${taskId}`
  await nodeRunFixture(db, {
    id: clarifyNodeRunId,
    taskId,
    nodeId: clarifyNodeId,
    status: 'awaiting_human',
    retryIndex: 0,
    iteration: 0,
  })
  const sessionId = `cs_${taskId}`
  await insertLegacySelfClarify(db, {
    id: sessionId,
    taskId,
    sourceAgentNodeId: 'agent_coder_01',
    sourceAgentNodeRunId: 'nr_src',
    sourceShardKey: null,
    clarifyNodeId,
    clarifyNodeRunId,
    iterationIndex: 0,
    status: 'awaiting_human',
    questionsJson: '[]',
    createdAt: Date.now(),
  })
  return { taskId, intermediaryNodeRunId: clarifyNodeRunId }
}

beforeEach(() => {
  resetBroadcastersForTests()
})
afterAll(() => {
  resetBroadcastersForTests()
})

describeEachProvider('clarify summary + detail — clarifyNodeTitle enrichment', (harness) => {
  test('list surfaces clarify node title from the workflow snapshot', async () => {
    const db = harness.db
    const def = buildDef({
      id: 'clarify_db',
      kind: 'clarify',
      title: 'Ask user about the DB',
    } as WorkflowNode)
    const { taskId } = await seedSessionForSnapshot(db, JSON.stringify(def), 'clarify_db')

    const out = await listClarifyRoundSummaries(db, taskExecutionParticipants)
    const row = out.find((r) => r.taskId === taskId)
    expect(row).toBeDefined()
    expect(row?.intermediaryNodeId).toBe('clarify_db')
    expect(row?.intermediaryNodeTitle).toBe('Ask user about the DB')
  })

  test('detail surfaces clarify node title from the workflow snapshot', async () => {
    const db = harness.db
    const def = buildDef({
      id: 'clarify_db',
      kind: 'clarify',
      title: 'Ask user about the DB',
    } as WorkflowNode)
    const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSessionForSnapshot(
      db,
      JSON.stringify(def),
      'clarify_db',
    )
    const session = await getClarifyRoundDetail(db, taskExecutionParticipants, clarifyNodeRunId)
    expect(session.intermediaryNodeId).toBe('clarify_db')
    expect(session.intermediaryNodeTitle).toBe('Ask user about the DB')
  })

  test('list returns null clarifyNodeTitle when the clarify node has no title set', async () => {
    const db = harness.db
    const def = buildDef({ id: 'clarify_legacy', kind: 'clarify' } as WorkflowNode)
    const { taskId } = await seedSessionForSnapshot(db, JSON.stringify(def), 'clarify_legacy')

    const out = await listClarifyRoundSummaries(db, taskExecutionParticipants)
    const row = out.find((r) => r.taskId === taskId)
    expect(row?.intermediaryNodeTitle).toBeNull()
    expect(row?.intermediaryNodeId).toBe('clarify_legacy')
  })

  test('detail returns null clarifyNodeTitle for whitespace-only title (no false-positive)', async () => {
    const db = harness.db
    const def = buildDef({
      id: 'clarify_blank',
      kind: 'clarify',
      title: '   ',
    } as WorkflowNode)
    const { intermediaryNodeRunId: clarifyNodeRunId } = await seedSessionForSnapshot(
      db,
      JSON.stringify(def),
      'clarify_blank',
    )
    const session = await getClarifyRoundDetail(db, taskExecutionParticipants, clarifyNodeRunId)
    expect(session.intermediaryNodeTitle).toBeNull()
  })

  test('list returns null clarifyNodeTitle when the workflow snapshot is corrupt', async () => {
    const db = harness.db
    const { taskId } = await seedSessionForSnapshot(db, '{not valid json', 'clarify_ghost')

    const out = await listClarifyRoundSummaries(db, taskExecutionParticipants)
    const row = out.find((r) => r.taskId === taskId)
    expect(row?.intermediaryNodeTitle).toBeNull()
    expect(row?.intermediaryNodeId).toBe('clarify_ghost')
  })
})
