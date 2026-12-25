// RFC-739 (design §2.3): what follows from the end of a task is decided by the consumers of its events. The daemon hands
// them the close of the human gates and the owner of the workspaces and decides nothing itself: which ends close the open
// reviews and questions and for which reason, and that a workspace somebody still works in is left to them.
import { describe, expect, test } from 'bun:test'
import { TASK_STATUS, type TaskStatus } from '@agent-workflow/shared'
import { createTaskLifecycleDurableConsumerDefinitions } from '@/modules/task-execution/application/taskLifecycleConsumers'
import type { CommittedEventEnvelopeV1 } from '@/platform/events/committed/types'

const AT = '2026-12-24T00:00:00.000Z'

function transition(status: TaskStatus, claimed = false): CommittedEventEnvelopeV1 {
  return {
    eventId: 'event-1',
    eventGroupId: 'group-1',
    eventGroupOrdinal: 0,
    schemaVersion: 1,
    producer: 'task-execution',
    family: 'task-lifecycle',
    aggregate: { kind: 'task', id: 'task-1', seq: 2 },
    operationRef: 'operation-1',
    correlationRef: null,
    causationRef: null,
    occurredAt: AT,
    type: 'task.lifecycle-transitioned.v1',
    payload: {
      taskId: 'task-1',
      lifecycleRevision: 2,
      previousStatus: 'running',
      status,
      updatedAt: AT,
      errorSummary: null,
      nodeChanges: [],
      workspacePruneClaim: claimed ? { claimedAt: AT, cause: 'webhook-terminal' } : null,
      sourceTerminationEffectRef: null,
      continuationHandoff: false,
    },
  }
}

function consumers(driven: readonly string[] = []) {
  const closed: unknown[] = []
  const finalized: string[] = []
  const definitions = createTaskLifecycleDurableConsumerDefinitions({
    isProductionTask: async () => true,
    markStatistics: async () => undefined,
    events: { observe: () => Promise.reject(new Error('nothing is observed here')) },
    terminalGates: { run: async (input) => void closed.push(input) },
    notifyChildBudget: async () => undefined,
    notifyExecutionWatch: async () => undefined,
    workspaces: {
      isTaskActive: (taskId) => driven.includes(taskId),
      finalizeClaimedWorkspace: async (taskId) => void finalized.push(taskId),
    },
    enqueueTaskRunDistill: async () => undefined,
  })
  const consumer = (id: string) => {
    const found = definitions.find((definition) => definition.id === id)
    if (found === undefined) throw new Error(`no consumer ${id}`)
    return found
  }
  return { consumer, closed, finalized }
}

describe('the reviews and questions a task leaves open', () => {
  test('are closed when it is done or canceled, and the reason says which', async () => {
    const { consumer, closed } = consumers()
    const close = consumer('task-terminal-gate-close')
    // Repeated until the gates are closed: the delivery is settled by the recorded effect, not by its arrival.
    expect([close.deliveryClass, close.settle]).toEqual(['critical', 'durable-effect-recorded'])
    await close.handle(transition('done'))
    await close.handle(transition('canceled'))
    expect(closed).toEqual([
      { taskId: 'task-1', cause: 'task-done' },
      { taskId: 'task-1', cause: 'task-canceled' },
    ])
  })

  test('stay open for a task that can go on, a failed or an interrupted one included', async () => {
    const { consumer, closed } = consumers()
    const others = TASK_STATUS.filter((status) => status !== 'done' && status !== 'canceled')
    expect(others).toContain('failed')
    expect(others).toContain('interrupted')
    for (const status of others)
      await consumer('task-terminal-gate-close').handle(transition(status))
    expect(closed).toEqual([])
  })
})

describe('a workspace whose removal was claimed with the end of its task', () => {
  const nudge = 'task-workspace-prune-nudge'

  test('is finalized for that task', async () => {
    const { consumer, finalized } = consumers(['another-task'])
    await consumer(nudge).handle(transition('done', true))
    expect(finalized).toEqual(['task-1'])
  })

  test('is left to the driver of a task that still runs in this process', async () => {
    const { consumer, finalized } = consumers(['task-1'])
    await consumer(nudge).handle(transition('done', true))
    expect(finalized).toEqual([])
  })

  test('is left alone when nobody claimed it', async () => {
    const { consumer, finalized } = consumers()
    await consumer(nudge).handle(transition('done'))
    expect(finalized).toEqual([])
  })
})
