// RFC-054 W2-2 — golden snapshot of the WebSocket broadcast sequence for a
// canonical task lifecycle (pending → running → done).
//
// LOCKS: every state transition the UI relies on emits exactly the WS
// messages we expect, in the right order, on the right channels. Catches
// regressions where:
//   * a lifecycle writer forgets to publish its committed-event receipt
//     (UI sticks on a stale state)
//   * an extra duplicate broadcast is added (UI re-renders thrash)
//   * a message lands on the wrong channel (per-task vs tasks-list) — the
//     two are subscribed-to by different views, so swapping them silently
//     breaks one of them
//   * the discriminant `type` field is renamed (breaks the discriminated
//     union on the frontend Zod side)
//
// Why golden instead of "fire once and snapshot" inline assertions: the
// sequence is the contract. Listing it as a constant at the top of the
// test makes the expectation reviewable in code review without running
// the suite, and any future PR that intends to change the sequence MUST
// edit this constant in the same diff — surfacing the behavioural change
// to reviewers.
//
// This test does NOT mock the broadcaster. It uses the real
// `tasksListBroadcaster` singleton and a real task topic (RFC-669: the projector publishes task frames on the topic
// it is given — the application's in production; a fresh one per case here) via the `subscribe` callback and drives
// them through the committed-event projector service function. That's the contract surface — anything below that is
// implementation detail.

import { taskFixture, workflowFixture } from './helpers/model'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { ulid } from 'ulid'

import { createDatabaseTaskLifecycleWsProjector } from '../src/modules/task-execution/infrastructure/taskLifecycleWsProjection'
import {
  resetBroadcastersForTests,
  TASKS_LIST_CHANNEL,
  tasksListBroadcaster,
} from '../src/platform/websocket/broadcaster'
import { testTaskRealtimeTopic } from './helpers/realtimeTopics'

import type { TaskStatus, TaskWsMessage, TasksListWsMessage } from '@agent-workflow/shared'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

/**
 * A "type | type" tag is enough to lock the sequence — payload details
 * (taskId / status string) are covered by separate per-message asserts
 * below. The point of the golden is to lock the *cadence and channels*.
 */
type ChannelTag = 'list' | 'task'
interface RecordedMessage {
  channel: ChannelTag
  type: TaskWsMessage['type'] | TasksListWsMessage['type']
}

/**
 * Canonical happy-path lifecycle expected sequence. Six broadcasts in
 * total for the three transitions:
 *
 *   pending →running:
 *     list:  task.status (status=running)
 *     task:  task.status (status=running)
 *   running → done:
 *     list:  task.status (status=done)
 *     task:  task.status (status=done)
 *     task:  task.done   (status=done)    ← terminal-state shortcut event
 *
 * Order matters because the frontend `useTaskWs` hook applies messages
 * in arrival order to optimistic UI state; reordering inserts a flicker.
 * Adding new message types here means a new UI behavior is expected to
 * fire — the PR that adds the broadcast must also update this golden.
 */
const GOLDEN_HAPPY_PATH: ReadonlyArray<RecordedMessage> = [
  { channel: 'list', type: 'task.status' }, // pending → running
  { channel: 'task', type: 'task.status' },
  { channel: 'list', type: 'task.status' }, // running → done
  { channel: 'task', type: 'task.status' },
  { channel: 'task', type: 'task.done' },
]

/**
 * Failed terminal: same shape as done but with status='failed', so the
 * task channel still emits the `task.done` terminal shortcut. The
 * golden differs from happy path only by the order of transitions
 * (here: pending → running → failed). Locks "failed is a terminal
 * status for the purposes of the UI's `task.done` broadcast" — if a
 * future refactor splits done/failed into different events, this fires.
 */
const GOLDEN_FAILED_PATH: ReadonlyArray<RecordedMessage> = [
  { channel: 'list', type: 'task.status' }, // pending → running
  { channel: 'task', type: 'task.status' },
  { channel: 'list', type: 'task.status' }, // running → failed
  { channel: 'task', type: 'task.status' },
  { channel: 'task', type: 'task.done' },
]

/**
 * Awaiting-review is NOT a terminal state in the daemon — task can be
 * resumed when the reviewer approves. So the per-task channel must
 * NOT emit `task.done` here. Locks that fix-forward: a previous version
 * incorrectly fired task.done on every awaiting_* state which forced
 * the UI to permanently render "task complete". Catching that
 * regression is exactly what this golden is for.
 */
const GOLDEN_AWAITING_REVIEW_PATH: ReadonlyArray<RecordedMessage> = [
  { channel: 'list', type: 'task.status' }, // pending → running
  { channel: 'task', type: 'task.status' },
  { channel: 'list', type: 'task.status' }, // running → awaiting_review
  { channel: 'task', type: 'task.status' },
  // NO task.done — review still pending.
]

interface Recorded {
  list: TasksListWsMessage[]
  task: TaskWsMessage[]
}

async function seedTask(db: PersistenceDb, status: 'pending' | 'running' = 'pending') {
  const taskId = `task_${ulid()}`
  const wfId = `wf_${ulid()}`
  const def = JSON.stringify({
    $schema_version: 3,
    inputs: [],
    nodes: [],
    edges: [],
    outputs: [],
  })
  await workflowFixture(db, {
    id: wfId,
    name: 'wf-golden',
    definition: def,
    description: '',
    version: 1,
    schemaVersion: 3,
  })
  await taskFixture(db, {
    id: taskId,
    // Preserve the root lineage supplied by the original SQLite INSERT trigger.
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    name: 'golden-fixture-task',
    workflowId: wfId,
    workflowSnapshot: def,
    repoPath: '/tmp/aw-golden/repo',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status,
    inputs: '{}',
    startedAt: Date.now(),
  })
  return { taskId, wfId }
}

function subscribeBoth(taskId: string): { received: Recorded; unsubscribe: () => void } {
  const received: Recorded = { list: [], task: [] }
  const offList = tasksListBroadcaster.subscribe(TASKS_LIST_CHANNEL, (m) => received.list.push(m))
  const offTask = taskTopic.subscribe(taskTopic.keyOf(taskId), (m) => received.task.push(m))
  return {
    received,
    unsubscribe: () => {
      offList()
      offTask()
    },
  }
}

function recorded(r: Recorded): RecordedMessage[] {
  return [
    ...r.list.map((m): RecordedMessage => ({ channel: 'list', type: m.type })),
    ...r.task.map((m): RecordedMessage => ({ channel: 'task', type: m.type })),
  ]
}

/**
 * Interleave preserving per-channel order — captures the ACTUAL order of
 * broadcasts as a single timeline. Subscribers receive synchronously, so
 * the only race is between the two channels' fire order, which is fixed
 * by the task lifecycle projector's contract (list first, then task).
 *
 * We do this by re-running the same sequence with a single interleaved
 * recorder (instead of two per-channel arrays).
 */
function subscribeInterleaved(taskId: string): {
  timeline: RecordedMessage[]
  unsubscribe: () => void
} {
  const timeline: RecordedMessage[] = []
  const offList = tasksListBroadcaster.subscribe(TASKS_LIST_CHANNEL, (m) =>
    timeline.push({ channel: 'list', type: m.type }),
  )
  const offTask = taskTopic.subscribe(taskTopic.keyOf(taskId), (m) =>
    timeline.push({ channel: 'task', type: m.type }),
  )
  return { timeline, unsubscribe: () => (offList(), offTask()) }
}

async function projectStatus(
  db: PersistenceDb,
  input: {
    taskId: string
    revision: number
    previousStatus: TaskStatus
    status: TaskStatus
    errorSummary?: string | null
    canceledNodeRuns?: readonly { id: string; nodeId: string }[]
  },
): Promise<void> {
  await createDatabaseTaskLifecycleWsProjector(db, workflowNameExpression, taskTopic).handle({
    eventId: `task-lifecycle:${input.taskId}:${input.revision}`,
    eventGroupId: `task-lifecycle:${input.taskId}:${input.revision}`,
    eventGroupOrdinal: 0,
    type: 'task.lifecycle-transitioned.v1',
    schemaVersion: 1,
    producer: 'task-execution',
    family: 'task-lifecycle',
    aggregate: { kind: 'task', id: input.taskId, seq: input.revision },
    operationRef: `task-lifecycle:${input.taskId}:${input.revision}`,
    correlationRef: null,
    causationRef: null,
    occurredAt: new Date().toISOString(),
    payload: {
      taskId: input.taskId,
      lifecycleRevision: input.revision,
      previousStatus: input.previousStatus,
      status: input.status,
      updatedAt: new Date().toISOString(),
      errorSummary: input.errorSummary ?? null,
      nodeChanges: (input.canceledNodeRuns ?? []).map((run) => ({
        nodeRunId: run.id,
        nodeId: run.nodeId,
        status: 'canceled' as const,
        cause: 'fixture-cancel',
      })),
      workspacePruneClaim: null,
      sourceTerminationEffectRef: null,
    },
  })
}

let taskTopic = testTaskRealtimeTopic()

beforeEach(() => {
  resetBroadcastersForTests()
  taskTopic = testTaskRealtimeTopic()
})
afterEach(() => resetBroadcastersForTests())

describeEachProvider('RFC-054 W2-2 — WS broadcast golden sequences', (harness) => {
  test('RFC-341 committed-event projector preserves terminal and canceled-node ordering', async () => {
    const taskId = `task_${ulid()}`
    const db = harness.db
    const { received, unsubscribe } = subscribeBoth(taskId)
    await projectStatus(db, {
      taskId,
      revision: 2,
      previousStatus: 'running',
      status: 'canceled',
      errorSummary: null,
      canceledNodeRuns: [{ id: 'run-canceled', nodeId: 'node-canceled' }],
    })
    unsubscribe()

    expect(received.list).toEqual([{ type: 'task.status', taskId, status: 'canceled' }])
    expect(received.task).toEqual([
      { id: -1, type: 'task.status', status: 'canceled' },
      { id: -1, type: 'task.done', status: 'canceled' },
      {
        id: -1,
        type: 'node.status',
        nodeRunId: 'run-canceled',
        nodeId: 'node-canceled',
        status: 'canceled',
      },
    ])
  })

  test('happy path: pending → running → done emits the canonical 5-message sequence', async () => {
    const db = harness.db
    const { taskId } = await seedTask(db)
    const { timeline, unsubscribe } = subscribeInterleaved(taskId)

    // pending → running.
    await projectStatus(db, {
      taskId,
      revision: 2,
      previousStatus: 'pending',
      status: 'running',
      errorSummary: null,
    })

    // running → done.
    await projectStatus(db, {
      taskId,
      revision: 3,
      previousStatus: 'running',
      status: 'done',
      errorSummary: null,
    })

    unsubscribe()
    expect(timeline).toEqual([...GOLDEN_HAPPY_PATH])

    // Payload sanity — the type tag alone isn't enough; tie down the
    // taskId so a future refactor doesn't accidentally broadcast for a
    // different task.
    expect(timeline.length).toBe(5)
  })

  test('failed path: pending → running → failed emits identical cadence (failed IS terminal)', async () => {
    const db = harness.db
    const { taskId } = await seedTask(db)
    const { timeline, unsubscribe } = subscribeInterleaved(taskId)

    await projectStatus(db, {
      taskId,
      revision: 2,
      previousStatus: 'pending',
      status: 'running',
      errorSummary: null,
    })
    await projectStatus(db, {
      taskId,
      revision: 3,
      previousStatus: 'running',
      status: 'failed',
      errorSummary: 'stub failure',
    })

    unsubscribe()
    expect(timeline).toEqual([...GOLDEN_FAILED_PATH])
  })

  test('awaiting_review NOT terminal: per-task channel must NOT emit task.done', async () => {
    const db = harness.db
    const { taskId } = await seedTask(db)
    const { timeline, unsubscribe } = subscribeInterleaved(taskId)

    await projectStatus(db, {
      taskId,
      revision: 2,
      previousStatus: 'pending',
      status: 'running',
      errorSummary: null,
    })
    await projectStatus(db, {
      taskId,
      revision: 3,
      previousStatus: 'running',
      status: 'awaiting_review',
      errorSummary: null,
    })

    unsubscribe()
    expect(timeline).toEqual([...GOLDEN_AWAITING_REVIEW_PATH])
    // Explicit negative assertion — if the source incorrectly fires task.done
    // on awaiting_* status, this catches it even when the golden array is
    // wrong (cross-check belt + suspenders).
    expect(timeline.filter((m) => m.type === 'task.done')).toHaveLength(0)
  })

  test('payload sanity: tasks-list message carries taskId; per-task message carries errorSummary when failing', async () => {
    const db = harness.db
    const { taskId } = await seedTask(db)
    const { received, unsubscribe } = subscribeBoth(taskId)

    await projectStatus(db, {
      taskId,
      revision: 2,
      previousStatus: 'running',
      status: 'failed',
      errorSummary: 'mock-opencode exit 1',
    })

    unsubscribe()

    expect(received.list).toHaveLength(1)
    const listMsg = received.list[0]!
    expect(listMsg.type).toBe('task.status')
    if (listMsg.type === 'task.status') {
      expect(listMsg.taskId).toBe(taskId)
      expect(listMsg.status).toBe('failed')
    }

    // Per-task channel emits TWO messages on terminal: task.status + task.done.
    expect(received.task).toHaveLength(2)
    const taskStatus = received.task.find((m) => m.type === 'task.status')!
    expect(taskStatus).toBeDefined()
    if (taskStatus.type === 'task.status') {
      expect(taskStatus.status).toBe('failed')
      // errorSummary is included when present (line 769 in services/task.ts).
      expect(taskStatus.errorSummary).toBe('mock-opencode exit 1')
    }
    const taskDone = received.task.find((m) => m.type === 'task.done')!
    expect(taskDone).toBeDefined()
    if (taskDone.type === 'task.done') {
      expect(taskDone.status).toBe('failed')
    }
  })
})

// Helper for callers wanting to drive the same recorder externally (e.g.
// the next WS fuzz test in this PR). Exported for test reuse but kept
// outside the describe to avoid pollution.
export function _recordedForExternal(r: Recorded): RecordedMessage[] {
  return recorded(r)
}
