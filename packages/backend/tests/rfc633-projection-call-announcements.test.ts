// RFC-633 §14 item 3 (design/RFC-633-observability-complete-live-statistics/design.md §2.3 rows
// "调用受理与结束" / "运行中调用的用量写入" / "启动时中断运行中的调用", §8.10) — what the call
// recorder tells the statistics projection after each write.
//
// Why this test exists: calls are the busiest write of the platform (a usage snapshot every three
// seconds per running call). Their accept and end change a unit's projected rows (`call-place`, the
// call slices), so they mark the unit (`live`); a usage snapshot does not — pages read running calls
// live — so it only moves the versions of the scopes holding the call (`usage`), merged to once a
// second. Projecting the unit on every snapshot would rebuild every running unit every three seconds;
// not announcing the end would leave its usage outside the projection until the next sweep. A call
// of no task (platform work) belongs to no unit: it only ever moves the scope "everything". At
// start, the calls a previous daemon left running are interrupted; their units must be projected
// again (`transition`). This file locks each announcement, that it comes after the write, the calls
// a recorder does not know, and the recorder feeding the hint merger (one versions move per second).
import { describe, expect, test } from 'bun:test'

import type {
  CallObservationStart,
  CallObservedUsage,
} from '@/modules/run-observability/application/callObservations'
import type { CallStore } from '@/modules/run-observability/application/ports/callStore'
import {
  USAGE_VERSION_MS,
  createHintMerger,
} from '@/modules/run-observability/application/projection/marks'
import { createCallRecorder } from '@/modules/run-observability/application/recordCalls'
import {
  NO_PROCESS_FACT_CHANGES,
  type ProcessFactChange,
  type ProcessFactChangeSink,
} from '@/platform/contracts/processFactChanges'
import { T0, handClock } from './helpers/rfc633ProjectionFixtures'

/** The call store's write side, in memory, logging every write. */
function memoryCalls(log: string[]) {
  const calls = new Map<string, { readonly runtimeId: string | null; readonly startedAt: number }>()
  let repaired: { calls: number; taskIds: string[]; platform: boolean } = {
    calls: 0,
    taskIds: [],
    platform: false,
  }
  const store = {
    async insert(call: {
      readonly id: string
      readonly runtimeId: string | null
      readonly startedAt: number
    }) {
      log.push(`insert ${call.id}`)
      calls.set(call.id, { runtimeId: call.runtimeId, startedAt: call.startedAt })
    },
    async pricingContext(callId: string) {
      return calls.get(callId) ?? null
    },
    async writeUsage(callId: string, write: { readonly end?: unknown }) {
      log.push(`${write.end === undefined ? 'usage' : 'final usage'} ${callId}`)
    },
    async end(callId: string) {
      log.push(`end ${callId}`)
    },
    async interruptRunning() {
      log.push('interrupt running')
      return repaired
    },
  } as unknown as CallStore
  return {
    store,
    repairs(value: { calls: number; taskIds: string[]; platform: boolean }) {
      repaired = value
    },
  }
}

function recordingSink(log: string[]): {
  readonly sink: ProcessFactChangeSink
  readonly changes: ProcessFactChange[]
} {
  const changes: ProcessFactChange[] = []
  return {
    changes,
    sink: {
      changed(change) {
        log.push(`told ${JSON.stringify(change)}`)
        changes.push(change)
      },
    },
  }
}

const start = (id: string, taskId: string | null): CallObservationStart => ({
  id,
  purpose: taskId === null ? 'system' : 'task',
  taskId,
  nodeRunId: null,
  systemKind: taskId === null ? 'title' : null,
  agentId: 'agent-1',
  agentName: 'coder',
  runtimeId: null,
  runtimeName: null,
  protocol: 'opencode',
  startedAt: T0,
})

const usage = (input: number): CallObservedUsage => ({
  state: 'partial',
  models: [{ model: 'model-a', input, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 }],
})

function recorder() {
  const log: string[] = []
  const calls = memoryCalls(log)
  const told = recordingSink(log)
  const recorded = createCallRecorder({
    store: calls.store,
    prices: { line: async () => [] },
    clock: () => T0,
    changes: told.sink,
  })
  return { log, calls, changes: told.changes, recorder: recorded }
}

describe('RFC-633 the call recorder tells the statistics what changed', () => {
  test('a task call accepted or ended marks its unit; a usage snapshot only moves versions; each after its write', async () => {
    const { log, changes, recorder: calls } = recorder()
    await calls.accept(start('call-1', 'task-1'))
    await calls.usage('call-1', usage(10))
    await calls.usage('call-1', usage(20))
    await calls.finish('call-1', {
      status: 'done',
      endedAt: T0 + 1_000,
      usage: { ...usage(30), state: 'complete' },
    })
    expect(changes).toEqual([
      { taskIds: ['task-1'], urgency: 'live' },
      { taskIds: ['task-1'], urgency: 'usage' },
      { taskIds: ['task-1'], urgency: 'usage' },
      { taskIds: ['task-1'], urgency: 'live' },
    ])
    expect(log).toEqual([
      'insert call-1',
      'told {"taskIds":["task-1"],"urgency":"live"}',
      'usage call-1',
      'told {"taskIds":["task-1"],"urgency":"usage"}',
      'usage call-1',
      'told {"taskIds":["task-1"],"urgency":"usage"}',
      'final usage call-1',
      'told {"taskIds":["task-1"],"urgency":"live"}',
    ])
  })

  test('a call that ends without a usage snapshot is announced too', async () => {
    const { log, changes, recorder: calls } = recorder()
    await calls.accept(start('call-2', 'task-2'))
    await calls.finish('call-2', { status: 'failed', endedAt: T0 + 1_000, usage: null })
    expect(changes.at(-1)).toEqual({ taskIds: ['task-2'], urgency: 'live' })
    expect(log.indexOf('end call-2')).toBeLessThan(log.length - 1)
  })

  test('a call of no task moves the scope "everything" only, never a unit', async () => {
    const { changes, recorder: calls } = recorder()
    await calls.accept(start('platform-1', null))
    await calls.usage('platform-1', usage(5))
    await calls.finish('platform-1', { status: 'done', endedAt: T0 + 1, usage: null })
    expect(changes).toEqual([
      { platform: true, urgency: 'usage' },
      { platform: true, urgency: 'usage' },
      { platform: true, urgency: 'usage' },
    ])
  })

  test('a call this recorder did not accept, or that has ended, is not announced', async () => {
    const { changes, recorder: calls } = recorder()
    await calls.usage('somebody-else', usage(5))
    await calls.accept(start('call-3', 'task-3'))
    await calls.finish('call-3', { status: 'canceled', endedAt: T0 + 1, usage: null })
    const told = changes.length
    await calls.usage('call-3', usage(7))
    expect(changes).toHaveLength(told)
    expect(changes.every((change) => change.taskIds?.[0] !== 'somebody-else')).toBe(true)
  })

  test('the calls a previous daemon left running are interrupted at start: their units are projected again', async () => {
    const { calls, changes, recorder: recorded } = recorder()
    expect(await recorded.repairInterrupted(T0)).toBe(0)
    expect(changes).toEqual([])
    calls.repairs({ calls: 3, taskIds: ['task-a', 'task-b'], platform: true })
    expect(await recorded.repairInterrupted(T0)).toBe(3)
    expect(changes).toEqual([
      { taskIds: ['task-a', 'task-b'], urgency: 'transition' },
      { platform: true, urgency: 'usage' },
    ])
  })

  test('without a projection the recorder records as before', async () => {
    const log: string[] = []
    const plain = createCallRecorder({
      store: memoryCalls(log).store,
      prices: { line: async () => [] },
      changes: NO_PROCESS_FACT_CHANGES,
    })
    await plain.accept(start('call-4', 'task-4'))
    await plain.usage('call-4', usage(1))
    await plain.finish('call-4', { status: 'done', endedAt: T0 + 1, usage: null })
    expect(log).toEqual(['insert call-4', 'usage call-4', 'end call-4'])
    expect(() =>
      NO_PROCESS_FACT_CHANGES.changed({ taskIds: ['x'], urgency: 'transition' }),
    ).not.toThrow()
  })
})

describe('RFC-633 §8.10 — running calls through the hint merger', () => {
  test('marks for accept and end, one versions move per second for the snapshots, `all` for platform calls', async () => {
    const clock = handClock(T0)
    const marked: { taskIds: string[]; reason: string }[] = []
    const moved: { tasks: string[]; platform: boolean }[] = []
    const merger = createHintMerger({
      marks: {
        async mark(change, reason) {
          if ((change.taskIds ?? []).length > 0)
            marked.push({ taskIds: [...(change.taskIds ?? [])], reason })
        },
      },
      clock: clock.now,
      report: (error) => {
        throw error
      },
      async usageMoved(tasks, platform) {
        moved.push({ tasks: [...tasks].sort(), platform })
      },
    })
    const calls = createCallRecorder({
      store: memoryCalls([]).store,
      prices: { line: async () => [] },
      clock: clock.now,
      changes: merger.sink,
    })
    await calls.accept(start('call-a', 'task-a'))
    await calls.accept(start('call-b', 'task-b'))
    await merger.flush()
    expect(marked).toEqual([{ taskIds: ['task-a', 'task-b'], reason: 'live' }])
    expect(moved).toEqual([])

    // Three seconds of snapshots from two calls: one move a second, never a mark.
    for (let second = 0; second < 3; second++) {
      for (let tick = 0; tick < 4; tick++) {
        await calls.usage('call-a', usage(second * 10 + tick))
        await calls.usage('call-b', usage(second * 10 + tick))
        clock.advance(USAGE_VERSION_MS / 4)
        await merger.flush()
      }
    }
    expect(moved.length).toBeGreaterThanOrEqual(3)
    expect(moved.length).toBeLessThanOrEqual(4)
    expect(moved.every((move) => move.tasks.join() === 'task-a,task-b' && !move.platform)).toBe(
      true,
    )
    expect(marked).toHaveLength(1)

    // The last snapshots move once more a second later; then a platform call moves `all` alone.
    clock.advance(USAGE_VERSION_MS)
    await merger.flush()
    expect(moved.at(-1)).toEqual({ tasks: ['task-a', 'task-b'], platform: false })
    clock.advance(USAGE_VERSION_MS)
    await calls.accept(start('platform-1', null))
    await merger.flush()
    expect(moved.at(-1)).toEqual({ tasks: [], platform: true })

    await calls.finish('call-a', { status: 'done', endedAt: clock.now(), usage: null })
    await merger.flush()
    expect(marked.at(-1)).toEqual({ taskIds: ['task-a'], reason: 'live' })
  })
})
