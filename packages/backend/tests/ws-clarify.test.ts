import { withO2Closure } from './helpers/o2Closure'
// RFC-023 PR-B T14 — verifies clarify.* events flow through the WS
// broadcaster on the /ws/tasks/{taskId} channel.
//
// The WS server itself just forwards every message dispatched to the
// channel, so this test pins the contract at the broadcaster boundary:
//   - createClarifyRound dispatches a `clarify.created` event whose
//     payload includes sourceShardKey + iterationIndex + a compact summary.
//   - answering the round dispatches a `clarify.answered` event whose
//     payload includes the rerunNodeRunId so subscribers can switch focus.
//     RFC-341: the collaboration committed-event projector emits it from the
//     same durable decision/question facts the production route commits.
//
// If the WS endpoint regresses, the broader integration tests (and the
// frontend's useClarifyWs hook tests landing in PR-C) catch that — here
// we lock the payload shape end-to-end through the runtime path.

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { createSqliteMemoryDistillEnqueuer } from './helpers/memoryDistill'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { encodeLineageSlotPath } from '../src/modules/task-execution/domain/executionIntent'
import { describeEachProvider } from './helpers/eachProvider'
import { createClarifyRound } from '../src/modules/collaboration/infrastructure/clarify/service'
import { autoDispatchClarifyRoundWithDecision } from '@/modules/collaboration/infrastructure/clarify/autoDispatch'
import {
  resetBroadcastersForTests,
  TASK_CHANNEL,
  taskBroadcaster,
} from '../src/platform/websocket/broadcaster'
import type { TaskWsMessage, WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import { installCommittedEventProjectionHarness } from './helpers/committedEventHarness'

const QUESTION = {
  id: 'q1',
  title: 'Pick?',
  kind: 'single' as const,
  recommended: false,
  options: [
    { label: 'A', description: '', recommended: false, recommendationReason: '' },
    { label: 'B', description: '', recommended: false, recommendationReason: '' },
  ],
}

async function seedTask(db: PersistenceDb): Promise<{ taskId: string; sourceRunId: string }> {
  const taskId = `task_${ulid()}`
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
  const wfId = `wf_${ulid()}`
  await workflowFixture(db, {
    id: wfId,
    name: 'wf',
    definition: JSON.stringify(def),
    description: '',
    version: 1,
    schemaVersion: 3,
  })
  await taskFixture(db, {
    name: 'fixture-task',

    id: taskId,
    executionLineageId: taskId,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    workflowId: wfId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp/aw-ws/repo',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  const sourceRunId = ulid()
  await nodeRunFixture(db, {
    id: sourceRunId,
    taskId,
    nodeId: 'designer',
    status: 'done',
    retryIndex: 0,
    iteration: 0,
  })
  return { taskId, sourceRunId }
}

beforeEach(() => {
  resetBroadcastersForTests()
})
afterEach(() => {
  installCleanup()
  resetBroadcastersForTests()
})

let installCleanup = (): void => {}

describeEachProvider('RFC-359 ws-clarify database behavior', (harness) => {
  describe('clarify.* events broadcast on TASK_CHANNEL (RFC-023 T14)', () => {
    test('createClarifyRound dispatches clarify.created with sourceShardKey + iterationIndex + session summary', async () => {
      const db = harness.db
      installCleanup = await installCommittedEventProjectionHarness(db)
      const { taskId, sourceRunId } = await seedTask(db)

      const received: TaskWsMessage[] = []
      taskBroadcaster.subscribe(TASK_CHANNEL(taskId), (m) => received.push(m))

      await createClarifyRound(
        withO2Closure({
          kind: 'self',
          db,
          taskId,
          askingNodeId: 'designer',
          askingNodeRunId: sourceRunId,
          askingShardKey: 'shard-A',
          intermediaryNodeId: 'c1',
          iteration: 0,
          questions: [QUESTION],
        }),
      )

      const created = received.find((m) => m.type === 'clarify.created')
      expect(created).toBeDefined()
      if (created?.type !== 'clarify.created') throw new Error('type narrowing')
      expect(created.clarifyNodeId).toBe('c1')
      expect(created.sourceShardKey).toBe('shard-A')
      expect(created.iterationIndex).toBe(0)
      expect(created.session.questionCount).toBe(1)
      expect(created.session.status).toBe('awaiting_human')
    })

    test('answering the round dispatches clarify.answered with rerunNodeRunId so subscribers can refocus', async () => {
      const db = harness.db
      installCleanup = await installCommittedEventProjectionHarness(db)
      const { taskId, sourceRunId } = await seedTask(db)
      const { intermediaryNodeRunId: clarifyNodeRunId } = await createClarifyRound(
        withO2Closure({
          kind: 'self',
          db,
          taskId,
          askingNodeId: 'designer',
          askingNodeRunId: sourceRunId,
          askingShardKey: null,
          intermediaryNodeId: 'c1',
          iteration: 0,
          questions: [QUESTION],
        }),
      )

      const received: TaskWsMessage[] = []
      taskBroadcaster.subscribe(TASK_CHANNEL(taskId), (m) => received.push(m))

      const res = await autoDispatchClarifyRoundWithDecision(
        withO2Closure({
          db,
          memoryDistillEnqueuer: createSqliteMemoryDistillEnqueuer(db),
          originNodeRunId: clarifyNodeRunId,
          answers: [
            {
              questionId: 'q1',
              selectedOptionIndices: [0],
              selectedOptionLabels: [],
              customText: '',
            },
          ],
          actor: { userId: 'u1', role: 'owner' },
        }),
      )
      expect(res.dispatch.reruns).toHaveLength(1)
      const rerunNodeRunId = res.dispatch.reruns[0]!.nodeRunId
      const answered = received.find((m) => m.type === 'clarify.answered')
      expect(answered).toBeDefined()
      if (answered?.type !== 'clarify.answered') throw new Error('type narrowing')
      expect(answered.rerunNodeRunId).toBe(rerunNodeRunId)
      expect(answered.iterationIndex).toBe(0)
      expect(answered.session.status).toBe('answered')
      expect(answered.session.answers?.[0]?.selectedOptionLabels).toEqual(['A'])
    })
  })
})
