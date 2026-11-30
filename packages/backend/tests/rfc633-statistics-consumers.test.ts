// RFC-633 §2.3 / §5.1 (design/RFC-633-observability-complete-live-statistics/design.md) — the two
// durable committed-event consumers that mark units for the run statistics projection.
//
// Why this test exists: the statistics follow a task's lifecycle and its gates only through these
// two consumers — `observation-projection-task` (created by task-execution's consumer factory)
// and `observation-projection-collaboration` (created by collaboration's). Each must (a) be listed
// in its producer's delivery manifest, or no event is ever delivered to it
// (`committed-event-consumer-delivery-parity` locks the manifests in general; this file names the
// two consumers explicitly), (b) mark exactly the event's task with the urgency the design gives
// it — creation and lifecycle transitions are `transition`, node status batches and every gate
// step are `live` — and (c) settle as `durable-effect-recorded`: the mark is written before the
// delivery is accepted. A consumer built without a mark port (outside a daemon) accepts silently.
import { describe, expect, test } from 'bun:test'

import {
  createTaskLifecycleDurableConsumerDefinitions,
  taskStatisticsMarkUrgency,
} from '../src/modules/task-execution/application/taskLifecycleConsumers'
import {
  TASK_LIFECYCLE_COMMITTED_EVENT_TYPES,
  TASK_LIFECYCLE_DURABLE_CONSUMER_MANIFEST,
  taskLifecycleDurableConsumers,
} from '../src/modules/task-execution/domain/taskLifecycleCommittedEvent'
import { createCollaborationDurableConsumerDefinitions } from '../src/modules/collaboration/application/collaborationCommittedEventConsumers'
import {
  COLLABORATION_COMMITTED_EVENT_TYPES,
  COLLABORATION_DURABLE_CONSUMER_MANIFEST,
  collaborationDurableConsumers,
} from '../src/modules/collaboration/domain/collaborationCommittedEvent'
import type { CommittedEventEnvelopeV1 } from '../src/platform/events/committed/types'

const OCCURRED_AT = '2026-11-29T00:00:00.000Z'

function taskEvent(
  type: (typeof TASK_LIFECYCLE_COMMITTED_EVENT_TYPES)[number],
  taskId: string,
): CommittedEventEnvelopeV1 {
  const base = {
    eventId: `event-${type}-${taskId}`,
    eventGroupId: 'group',
    eventGroupOrdinal: 0,
    schemaVersion: 1,
    producer: 'task-execution',
    family: 'task-lifecycle',
    aggregate: { kind: 'task', id: taskId, seq: 1 },
    operationRef: 'operation',
    correlationRef: null,
    causationRef: null,
    occurredAt: OCCURRED_AT,
    type,
  }
  const payload =
    type === 'task.created.v1'
      ? {
          taskId,
          lifecycleRevision: 1,
          previousStatus: null,
          status: 'pending',
          createdAt: OCCURRED_AT,
          errorSummary: null,
        }
      : type === 'task.lifecycle-transitioned.v1'
        ? {
            taskId,
            lifecycleRevision: 2,
            previousStatus: 'running',
            status: 'done',
            updatedAt: OCCURRED_AT,
            errorSummary: null,
            nodeChanges: [],
            workspacePruneClaim: null,
            sourceTerminationEffectRef: null,
            continuationHandoff: false,
          }
        : {
            taskId,
            reason: 'scheduler',
            nodeChanges: [{ nodeRunId: 'run-1', nodeId: 'node-1', status: 'done', cause: null }],
            updatedAt: OCCURRED_AT,
          }
  return { ...base, payload } as unknown as CommittedEventEnvelopeV1
}

function clarifyOpenedEvent(taskId: string): CommittedEventEnvelopeV1 {
  return {
    eventId: `clarify-opened-${taskId}`,
    eventGroupId: 'group',
    eventGroupOrdinal: 0,
    schemaVersion: 1,
    producer: 'collaboration',
    family: 'clarify',
    aggregate: { kind: 'clarify-round', id: 'round-1', seq: 1 },
    operationRef: 'operation',
    correlationRef: null,
    causationRef: null,
    occurredAt: OCCURRED_AT,
    type: 'collaboration.human-gate-opened.v1',
    payload: {
      gate: {
        taskId,
        nodeRunId: 'run-1',
        gateKind: 'clarify',
        gateId: 'gate-1',
        roundId: 'round-1',
      },
      gateStatus: 'open',
      projectionFrames: [],
    },
  } as unknown as CommittedEventEnvelopeV1
}

function questionDispatchEvent(taskId: string): CommittedEventEnvelopeV1 {
  return {
    eventId: `question-dispatch-${taskId}`,
    eventGroupId: 'group',
    eventGroupOrdinal: 0,
    schemaVersion: 1,
    producer: 'collaboration',
    family: 'questions',
    aggregate: { kind: 'question-gate', id: 'gate-q', seq: 1 },
    operationRef: 'operation',
    correlationRef: null,
    causationRef: null,
    occurredAt: OCCURRED_AT,
    type: 'collaboration.question-dispatch-committed.v1',
    payload: {
      gate: {
        taskId,
        nodeRunId: 'run-q',
        gateKind: 'questions',
        gateId: 'gate-q',
        roundId: null,
      },
      questionIds: [],
      dispatchMode: 'none',
      reruns: [],
      projectionFrames: [],
    },
  } as unknown as CommittedEventEnvelopeV1
}

const TASK_INPUT = {
  events: { observe: async () => ({}) as never },
  closeTerminalGates: async () => {},
  notifyChildBudget: async () => {},
  notifyExecutionWatch: async () => {},
  nudgeWorkspacePrune: async () => {},
  enqueueTaskRunDistill: async () => {},
}

const COLLABORATION_INPUT = {
  events: { observe: () => undefined },
  nudgeContinuation: () => {},
  enqueueReviewDistill: async () => {},
}

describe('RFC-633 observation-projection-task', () => {
  test('is defined, durable, rebuildable, and listed for all three task events', () => {
    const consumer = createTaskLifecycleDurableConsumerDefinitions(TASK_INPUT).find(
      (definition) => definition.id === 'observation-projection-task',
    )
    expect(consumer).toBeDefined()
    expect(consumer!.settle).toBe('durable-effect-recorded')
    expect(consumer!.deliveryClass).toBe('rebuildable')
    expect([...consumer!.eventTypes].sort()).toEqual(
      [...TASK_LIFECYCLE_COMMITTED_EVENT_TYPES].sort(),
    )
    const listed = TASK_LIFECYCLE_DURABLE_CONSUMER_MANIFEST.find(
      (entry) => entry.id === 'observation-projection-task',
    )
    expect(listed?.deliveryClass).toBe('rebuildable')
    for (const type of TASK_LIFECYCLE_COMMITTED_EVENT_TYPES)
      expect(taskLifecycleDurableConsumers(type).map(({ id }) => id)).toContain(
        'observation-projection-task',
      )
  })

  test('marks the event task: creation and transitions are transitions, node batches are live', async () => {
    const marks: Array<{ taskIds: readonly string[]; urgency: string }> = []
    const consumer = createTaskLifecycleDurableConsumerDefinitions({
      ...TASK_INPUT,
      async markStatistics(taskIds, urgency) {
        marks.push({ taskIds, urgency })
      },
    }).find((definition) => definition.id === 'observation-projection-task')!
    await consumer.handle(taskEvent('task.created.v1', 'task-created'))
    await consumer.handle(taskEvent('task.lifecycle-transitioned.v1', 'task-done'))
    await consumer.handle(taskEvent('task.node-statuses-transitioned.v1', 'task-running'))
    expect(marks).toEqual([
      { taskIds: ['task-created'], urgency: 'transition' },
      { taskIds: ['task-done'], urgency: 'transition' },
      { taskIds: ['task-running'], urgency: 'live' },
    ])
    expect(taskStatisticsMarkUrgency('task.created.v1')).toBe('transition')
    expect(taskStatisticsMarkUrgency('task.lifecycle-transitioned.v1')).toBe('transition')
    expect(taskStatisticsMarkUrgency('task.node-statuses-transitioned.v1')).toBe('live')
  })

  test('a failing mark fails the delivery (the dispatcher retries it)', async () => {
    const consumer = createTaskLifecycleDurableConsumerDefinitions({
      ...TASK_INPUT,
      async markStatistics() {
        throw new Error('mark failed')
      },
    }).find((definition) => definition.id === 'observation-projection-task')!
    await expect(
      Promise.resolve(consumer.handle(taskEvent('task.created.v1', 'task-x'))),
    ).rejects.toThrow('mark failed')
  })

  test('without a mark port the delivery is accepted with nothing to mark', async () => {
    const consumer = createTaskLifecycleDurableConsumerDefinitions(TASK_INPUT).find(
      (definition) => definition.id === 'observation-projection-task',
    )!
    await expect(
      Promise.resolve(consumer.handle(taskEvent('task.created.v1', 'task-y'))),
    ).resolves.toBeUndefined()
  })
})

describe('RFC-633 observation-projection-collaboration', () => {
  test('is defined, durable, rebuildable, and listed for every collaboration event of every family', () => {
    const consumer = createCollaborationDurableConsumerDefinitions(COLLABORATION_INPUT).find(
      (definition) => definition.id === 'observation-projection-collaboration',
    )
    expect(consumer).toBeDefined()
    expect(consumer!.settle).toBe('durable-effect-recorded')
    expect(consumer!.deliveryClass).toBe('rebuildable')
    expect([...consumer!.eventTypes].sort()).toEqual(
      [...COLLABORATION_COMMITTED_EVENT_TYPES].sort(),
    )
    expect(
      COLLABORATION_DURABLE_CONSUMER_MANIFEST.find(
        (entry) => entry.id === 'observation-projection-collaboration',
      )?.deliveryClass,
    ).toBe('rebuildable')
    for (const family of ['review', 'clarify', 'questions'] as const)
      for (const type of COLLABORATION_COMMITTED_EVENT_TYPES)
        expect(collaborationDurableConsumers(family, type).map(({ id }) => id)).toContain(
          'observation-projection-collaboration',
        )
  })

  test("marks the gate's task, live", async () => {
    const marks: Array<{ taskIds: readonly string[]; urgency: string }> = []
    const consumer = createCollaborationDurableConsumerDefinitions({
      ...COLLABORATION_INPUT,
      async markStatistics(taskIds, urgency) {
        marks.push({ taskIds, urgency })
      },
    }).find((definition) => definition.id === 'observation-projection-collaboration')!
    await consumer.handle(clarifyOpenedEvent('task-clarify'))
    await consumer.handle(questionDispatchEvent('task-questions'))
    expect(marks).toEqual([
      { taskIds: ['task-clarify'], urgency: 'live' },
      { taskIds: ['task-questions'], urgency: 'live' },
    ])
  })

  test('without a mark port the delivery is accepted with nothing to mark', async () => {
    const consumer = createCollaborationDurableConsumerDefinitions(COLLABORATION_INPUT).find(
      (definition) => definition.id === 'observation-projection-collaboration',
    )!
    await expect(
      Promise.resolve(consumer.handle(clarifyOpenedEvent('task-z'))),
    ).resolves.toBeUndefined()
  })
})
