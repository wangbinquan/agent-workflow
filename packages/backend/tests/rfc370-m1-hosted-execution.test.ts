// RFC-370 §9.2 V1: durable hosted execution binding + per-event journal on both
// engines, observed with the v3 platform contract. Interruptions are decided by
// the execution layer: a daemon shutdown or authority loss DETACHES (the remote
// subtask keeps running for the successor), a user cancel / node deadline sends
// one platform cancel and waits for the result, transient platform failures only
// delay, and an unobservable outcome (410, rejected request, identity mismatch)
// settles the binding as an explicit unknown so it never blocks a volume.
// Boot and the settler share the unsettled scan. Keep damaged rows visible as occupied.
import { eventually } from './helpers/eventually'
import { recordRounds, uncheckedRounds } from './helpers/jobOutcomes'
import { eq } from 'drizzle-orm'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { nodeRunFixture, patchTaskFixture, taskFixture, workflowFixture } from './helpers/model'
import { expect, test } from 'bun:test'
import { DAEMON_SHUTDOWN_ABORT_REASON, emptyDeclaredManifest } from '@agent-workflow/shared'
import type {
  BusinessEvent,
  BusinessEventPage,
  BusinessSubtask,
  CrewStationBusinessExecution,
} from '@/platform/crewstation/businessExecution'
import { CrewStationApiError } from '@/platform/crewstation/platformApi'
import type { CrewStationMutationFence } from '@/platform/crewstation/mutationFence'
import { createDatabaseHostedExecutionControl } from '@/modules/system-operations/infrastructure/hostedExecutionControl'
import {
  createHostedExecutionStore,
  type HostedExecutionIntent,
} from '@/modules/task-execution/infrastructure/crewstation/executionStore'
import {
  createHostedExecution,
  currentExecutionId,
  HostedExecutionDetachedError,
  HostedExecutionUnknownError,
  type HostedExecutionSink,
} from '@/modules/task-execution/infrastructure/crewstation/execution'
import { createHostedExecutionSettler } from '@/modules/task-execution/infrastructure/crewstation/executionSettler'
import { createBackgroundJobOutcomes, jobOutcomeReporter } from '@/platform/background/jobOutcomes'
import { describeEachProvider } from './helpers/eachProvider'

const lease = {
  epoch: 1,
  leaseId: '01a0bf5d-8f4b-7100-8000-000000000001',
  instanceId: '01a0bf5d-8f4b-7100-8000-000000000002',
}
const intent: HostedExecutionIntent = {
  executionId: 'run-1',
  taskId: 'task-1',
  businessTaskId: 'parent-1',
  requestKey: 'request-1',
  request: { kind: 'command', name: 'test', argv: ['echo', 'hello'] },
}
const receipt: BusinessSubtask = {
  id: 'subtask-1',
  taskId: 'parent-1',
  kind: 'command',
  attempt: 1,
  state: 'running',
  executionId: 'platform-execution-1',
}
const output = (cursor: string, text: string): BusinessEvent => ({
  taskId: 'parent-1',
  subtaskId: 'subtask-1',
  attempt: 1,
  cursor,
  sourceEventId: cursor,
  occurredAt: new Date(1000).toISOString(),
  type: 'output',
  data: { stream: 'stdout', text },
})
/** The platform reports the process started (the deadline's origin). */
const live = (cursor: string, at: number): BusinessEvent => ({
  taskId: 'parent-1',
  subtaskId: 'subtask-1',
  attempt: 1,
  cursor,
  sourceEventId: cursor,
  occurredAt: new Date(at).toISOString(),
  type: 'execution-state',
  data: { state: 'running', process: 'live' },
})
const result = (cursor = 'c2', reason = 'completed'): BusinessEvent => ({
  taskId: 'parent-1',
  subtaskId: 'subtask-1',
  attempt: 1,
  cursor,
  sourceEventId: cursor,
  occurredAt: new Date(1001).toISOString(),
  type: 'result',
  data: {
    exitCode: reason === 'completed' ? 0 : null,
    reason,
    stdout: '',
    stderr: '',
    truncated: false,
    finalCursor: cursor,
  },
})
const apiError = (status: number, message = `platform ${status}`) =>
  new CrewStationApiError(status, 'test', message, {})
const unused = async (): Promise<never> => {
  throw new Error('unexpected platform call')
}
/** Waits (without polling) until the observer's signal stops the stream. */
async function* idleUntilAbort(signal?: AbortSignal): AsyncGenerator<BusinessEvent> {
  if (signal !== undefined && !signal.aborted)
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
  yield* []
}
function platform() {
  const submits: unknown[] = [],
    cancels: unknown[] = [],
    queries: unknown[] = []
  let pages: BusinessEventPage[] = []
  const api: CrewStationBusinessExecution = {
    createTask: unused,
    getTask: unused,
    closeTask: unused,
    finalizeTask: unused,
    pauseTask: unused,
    resumeTask: unused,
    listSubtasks: unused,
    createMaterial: unused,
    getSubtask: unused,
    readFile: unused,
    listFiles: unused,
    async submitSubtask(taskId, request) {
      submits.push({ taskId, request })
      return receipt
    },
    async cancelSubtask(taskId, subtaskId, request) {
      cancels.push({ taskId, subtaskId, request })
    },
    async events(taskId, query) {
      queries.push({ taskId, query })
      return pages.shift() ?? { items: [], hasMore: false, nextCursor: null }
    },
    async *streamEvents() {
      yield* []
      throw new Error('disconnected')
    },
  }
  return {
    api,
    submits,
    cancels,
    queries,
    pages(...items: readonly BusinessEvent[][]) {
      pages = items.map((events, index) => ({
        items: events,
        nextCursor: events.at(-1)?.cursor ?? null,
        hasMore: index < items.length - 1,
      }))
    },
  }
}
function sink() {
  const records: BusinessEvent[] = []
  const calls: string[] = []
  const consumer: HostedExecutionSink = {
    async started() {
      calls.push('started')
    },
    async event(event) {
      records.push(event)
      calls.push(event.cursor)
    },
    async checkpoint() {
      calls.push('checkpoint')
    },
  }
  return { consumer, records, calls }
}

describeEachProvider('RFC-370 hosted execution binding, journal and lifecycle', (harness) => {
  const setup = async () => {
    const control = createDatabaseHostedExecutionControl({ db: harness.db })
    for (const phase of ['preparing', 'active'] as const)
      await control.write({
        epoch: lease.epoch,
        owner: lease.instanceId,
        leaseId: lease.leaseId,
        phase,
        expiresAt: Date.now() + 60_000,
      })
    let authority = true
    const fence: CrewStationMutationFence = {
      current: () => {
        if (!authority) throw new Error('execution authority lost')
        return lease
      },
      assertHeld: (tx, value) => control.assertHeld(tx, value),
    }
    const store = createHostedExecutionStore({ db: harness.db, fence })
    const transport = platform()
    const execute = (now = Date.now) =>
      createHostedExecution({
        api: transport.api,
        store,
        fence,
        now,
        sleep: async () => undefined,
        workspaceTaskId: async () => 'parent-1',
      })
    return {
      control,
      fence,
      store,
      transport,
      execute,
      loseAuthority: () => {
        authority = false
      },
    }
  }

  test('accepted Agent interpretation survives a cold store and cannot change under the original request key', async () => {
    const f = await setup()
    const original: HostedExecutionIntent = {
      ...intent,
      nodeRunId: 'run',
      request: {
        kind: 'agent',
        name: 'frozen',
        prompt: 'original prompt',
        agentProfileId: 'profile',
        materialId: 'material',
      },
      agentContext: {
        version: 1,
        protocol: 'opencode',
        startupInventory: true,
        declared: { ...emptyDeclaredManifest(), skills: ['original-skill'] },
        node: {
          id: 'run',
          nodeId: 'n1',
          iteration: 2,
          retryIndex: 3,
          containerRunId: 'frame',
          parentNodeRunId: null,
          shardKey: null,
          envelopeNonce: 'original-nonce',
          preSnapshot: 'original-git-snapshot',
        },
      },
    }
    await f.store.prepare(original)
    const cold = createHostedExecutionStore({ db: harness.db, fence: f.fence })
    expect((await cold.get(original.executionId))?.agentContext).toEqual(original.agentContext)
    await expect(
      cold.prepare({
        ...original,
        agentContext: {
          ...original.agentContext!,
          declared: { ...emptyDeclaredManifest(), skills: ['changed'] },
        },
      }),
    ).rejects.toThrow('hosted-execution-intent-mismatch')
    await expect(cold.prepare({ ...original, nodeRunId: 'other' })).rejects.toThrow(
      'hosted-agent-context-node-mismatch',
    )
    await expect(cold.prepare({ ...original, request: intent.request })).rejects.toThrow(
      'hosted-command-agent-context-invalid',
    )
    expect(f.transport.submits).toHaveLength(0)
    expect((await cold.get(original.executionId))?.agentContext?.node?.envelopeNonce).toBe(
      'original-nonce',
    )
  })

  test('ACK precedes events, every event is journaled with its cursor, replay never resubmits', async () => {
    const f = await setup(),
      first = sink()
    f.transport.pages([output('c1', 'hello')], [result()])
    const completed = await f.execute().run(intent, first.consumer)
    expect(first.calls[0]).toBe('started')
    expect(first.records.map((event) => event.cursor)).toEqual(['c1', 'c2'])
    expect(completed).toMatchObject({ timedOut: false, cancelled: false })
    expect(await f.store.get(intent.executionId)).toMatchObject({
      state: 'running',
      lastCursor: 'c2',
      result: { reason: 'completed' },
    })
    expect((await f.store.replay(intent.executionId)).map((event) => event.cursor)).toEqual([
      'c1',
      'c2',
    ])
    await completed.settle()
    const replay = sink()
    await f.execute().adopt(intent.executionId, replay.consumer)
    expect(replay.records.map((event) => event.cursor)).toEqual(['c1', 'c2'])
    expect(f.transport.submits).toHaveLength(1)
    expect((await f.store.get(intent.executionId))?.state).toBe('settled')
  })

  test('a lost submit response is retried with the original frozen request key', async () => {
    const f = await setup()
    let lost = 2
    f.transport.api.submitSubtask = async (_task, request) => {
      f.transport.submits.push(request)
      if (lost-- > 0) throw new Error('response lost after acceptance')
      return receipt
    }
    f.transport.pages([result()])
    const completed = await f.execute().run(intent, sink().consumer)
    expect(completed.result.reason).toBe('completed')
    expect(f.transport.submits).toEqual(
      Array.from({ length: 3 }, () => ({
        ...intent.request,
        requestKey: intent.requestKey,
        fence: lease,
      })),
    )
  })

  test('a parent paused before the submit is resumed and the same request repeated', async () => {
    const f = await setup()
    let refusals = 0
    const resumed: string[] = []
    f.transport.api.submitSubtask = async (_task, request) => {
      f.transport.submits.push(request)
      if (refusals < 2) {
        refusals += 1
        throw new CrewStationApiError(409, 'conflict', 'task paused', {
          code: refusals === 1 ? 'task_paused' : 'task_not_running',
        })
      }
      return receipt
    }
    f.transport.pages([result()])
    const completed = await createHostedExecution({
      api: f.transport.api,
      store: f.store,
      fence: f.fence,
      sleep: async () => undefined,
      workspaceTaskId: async () => 'parent-1',
      readyWorkspace: async (taskId) => {
        resumed.push(taskId)
      },
    }).run(intent, sink().consumer)
    expect(completed.result.reason).toBe('completed')
    expect(resumed).toEqual(['task-1', 'task-1'])
    expect(f.transport.submits).toHaveLength(3)
  })

  test('a rejected submission settles the binding as an explicit unknown outcome', async () => {
    const f = await setup()
    f.transport.api.submitSubtask = async () => {
      throw apiError(422, 'agent profile is not available')
    }
    await expect(f.execute().run(intent, sink().consumer)).rejects.toBeInstanceOf(
      HostedExecutionUnknownError,
    )
    expect(await f.store.get(intent.executionId)).toMatchObject({
      state: 'settled',
      result: { exitCode: null, truncated: true },
    })
    expect((await f.store.get(intent.executionId))?.result?.reason).toStartWith('abandoned:')
    expect(await f.store.unsettled()).toEqual([])
  })

  test('a projection failure keeps the journaled prefix and resumes after its durable cursor', async () => {
    const f = await setup()
    f.transport.pages([output('c1', 'kept')])
    await expect(
      f.execute().run(intent, {
        ...sink().consumer,
        async event() {
          throw new Error('projection crashed')
        },
      }),
    ).rejects.toThrow('projection crashed')
    // Journal first, projection second: the event is durable and is replayed.
    expect((await f.store.get(intent.executionId))?.lastCursor).toBe('c1')
    f.transport.pages([result()])
    const replay = sink()
    await f.execute().adopt(intent.executionId, replay.consumer)
    expect(replay.records.map((event) => event.cursor)).toEqual(['c1', 'c2'])
    expect(f.transport.queries.at(-1)).toEqual({
      taskId: 'parent-1',
      query: { after: 'c1', subtaskId: 'subtask-1' },
    })
    expect(f.transport.submits).toHaveLength(1)
  })

  test('a cancel recorded without a live observer is durable; the adopting observer sends it to the acknowledged attempt', async () => {
    const f = await setup()
    await f.store.prepare(intent)
    await f.store.accepted(intent.executionId, receipt)
    await f.store.requestCancel(intent.executionId, 'user')
    expect((await f.store.get(intent.executionId))?.cancelRequested).toBe(true)
    expect(f.transport.cancels).toEqual([])
    f.transport.pages([result('c2', 'cancelled')])
    const completed = await f.execute().adopt(intent.executionId, sink().consumer)
    expect(completed).toMatchObject({ cancelled: true, result: { reason: 'cancelled' } })
    expect(f.transport.cancels).toEqual([
      {
        taskId: 'parent-1',
        subtaskId: 'subtask-1',
        request: { requestKey: 'request-1:cancel', expectedAttempt: 1, fence: lease },
      },
    ])
    await completed.settle()
  })

  test('a daemon shutdown detaches: no platform cancel, the binding stays for the successor', async () => {
    const f = await setup()
    const shutdown = new AbortController()
    f.transport.api.streamEvents = async function* (_task, _query, signal) {
      shutdown.abort(DAEMON_SHUTDOWN_ABORT_REASON)
      yield* idleUntilAbort(signal)
    }
    await expect(f.execute().run(intent, sink().consumer, shutdown.signal)).rejects.toBeInstanceOf(
      HostedExecutionDetachedError,
    )
    expect(f.transport.cancels).toEqual([])
    expect(await f.store.get(intent.executionId)).toMatchObject({
      state: 'running',
      cancelRequested: false,
      result: null,
    })
    // The successor adopts the same subtask from the durable cursor.
    f.transport.pages([result()])
    const adopted = await f.execute().adopt(intent.executionId, sink().consumer)
    expect(adopted.result.reason).toBe('completed')
    expect(f.transport.submits).toHaveLength(1)
  })

  test('losing the execution authority detaches instead of failing the node', async () => {
    const f = await setup()
    f.transport.api.streamEvents = async function* () {
      f.loseAuthority()
      yield* []
      throw new Error('disconnected')
    }
    await expect(f.execute().run(intent, sink().consumer)).rejects.toBeInstanceOf(
      HostedExecutionDetachedError,
    )
    expect(f.transport.cancels).toEqual([])
  })

  test('a user abort sends one platform cancel and waits for the platform result', async () => {
    const f = await setup()
    const user = new AbortController()
    f.transport.api.streamEvents = async function* (_task, _query, signal) {
      if (f.transport.cancels.length === 0) {
        user.abort('user-cancel')
        yield* idleUntilAbort(signal)
        return
      }
      yield result('c9', 'cancelled')
    }
    const completed = await f.execute().run(intent, sink().consumer, user.signal)
    expect(completed).toMatchObject({ cancelled: true, result: { reason: 'cancelled' } })
    expect(f.transport.cancels).toHaveLength(1)
    expect((await f.store.get(intent.executionId))?.cancelReason).toBe('user')
  })

  test('a user abort before the platform receipt records the cancel and leaves it to settlement', async () => {
    const f = await setup()
    const user = new AbortController()
    user.abort('user-cancel')
    await expect(f.execute().run(intent, sink().consumer, user.signal)).rejects.toBeInstanceOf(
      HostedExecutionDetachedError,
    )
    expect(f.transport.submits).toEqual([])
    expect(await f.store.get(intent.executionId)).toMatchObject({
      state: 'submitting',
      cancelRequested: true,
      cancelReason: 'user',
    })
  })

  test('the node deadline cancels once and reports a timeout with the platform result', async () => {
    const f = await setup()
    f.transport.api.streamEvents = async function* (_task, _query, signal) {
      if (f.transport.cancels.length === 0) {
        yield live('c1', Date.now())
        yield* idleUntilAbort(signal)
        return
      }
      yield result('c3', 'cancelled')
    }
    const completed = await f.execute().run({ ...intent, timeoutMs: 0 }, sink().consumer)
    expect(completed).toMatchObject({ timedOut: true, result: { reason: 'cancelled' } })
    expect(f.transport.cancels).toHaveLength(1)
    expect((await f.store.get(intent.executionId))?.cancelReason).toBe('timeout')
  })

  // Until 2026-12 the timer of an execution that was picked up late fired while what it had done meanwhile was still
  // being read: work that had ended in time was reported as out of time.
  test('what has ended while nobody watched has not run out of time, however late it is picked up', async () => {
    const f = await setup()
    let clock = 1_000_000
    const limited = { ...intent, timeoutMs: 60_000 }
    const shutdown = new AbortController()
    f.transport.api.streamEvents = async function* (_task, _query, signal) {
      yield live('c1', clock)
      shutdown.abort(DAEMON_SHUTDOWN_ABORT_REASON)
      yield* idleUntilAbort(signal)
    }
    await expect(
      f.execute(() => clock).run(limited, sink().consumer, shutdown.signal),
    ).rejects.toBeInstanceOf(HostedExecutionDetachedError)

    clock += 10 * 60_000
    f.transport.pages(
      [output('c2', 'the work\n')],
      [output('c3', 'and its answer\n')],
      [result('c4')],
    )
    const { events } = f.transport.api
    f.transport.api.events = async (...query) => {
      await Bun.sleep(5)
      return events(...query)
    }
    const next = sink()
    const adopted = await f.execute(() => clock).adopt(intent.executionId, next.consumer)
    expect(adopted).toMatchObject({
      timedOut: false,
      cancelled: false,
      result: { reason: 'completed' },
    })
    expect(next.records.map(({ cursor }) => cursor)).toEqual(['c1', 'c2', 'c3', 'c4'])
    expect(f.transport.cancels).toEqual([])
    expect((await f.store.get(intent.executionId))?.cancelReason).toBeNull()
  })

  test('what is still at work when it is picked up after its time is ended then', async () => {
    const f = await setup()
    let clock = 1_000_000
    const shutdown = new AbortController()
    f.transport.api.streamEvents = async function* (_task, _query, signal) {
      if (f.transport.cancels.length > 0) {
        yield result('c9', 'cancelled')
        return
      }
      if (!shutdown.signal.aborted) {
        yield live('c1', clock)
        shutdown.abort(DAEMON_SHUTDOWN_ABORT_REASON)
      }
      yield* idleUntilAbort(signal)
    }
    await expect(
      f
        .execute(() => clock)
        .run({ ...intent, timeoutMs: 60_000 }, sink().consumer, shutdown.signal),
    ).rejects.toBeInstanceOf(HostedExecutionDetachedError)
    clock += 10 * 60_000
    const adopted = await f.execute(() => clock).adopt(intent.executionId, sink().consumer)
    expect(adopted).toMatchObject({ timedOut: true, result: { reason: 'cancelled' } })
    expect(f.transport.cancels).toHaveLength(1)
    expect((await f.store.get(intent.executionId))?.cancelReason).toBe('timeout')
  })

  test('a result that is being recorded while the time runs out counts as it is', async () => {
    const f = await setup()
    f.transport.api.streamEvents = async function* () {
      yield live('c1', Date.now())
      yield result('c2')
    }
    const slow = sink()
    const completed = await f.execute().run(
      { ...intent, timeoutMs: 0 },
      {
        ...slow.consumer,
        async event(event) {
          if (event.type === 'result') await Bun.sleep(20)
          await slow.consumer.event(event)
        },
      },
    )
    expect(completed).toMatchObject({ timedOut: false, result: { reason: 'completed' } })
    expect(f.transport.cancels).toEqual([])
  })

  // Until 2026-12 a run that started over in its own row read the end of its first execution once more: the shards of a
  // fan-out which a database switch had interrupted all failed with their own cancellation.
  test('a run goes on with its execution until that is settled; then it begins another', async () => {
    const f = await setup()
    const current = () => currentExecutionId(f.execute(), intent.executionId)
    expect(await current()).toBe('run-1')
    await f.store.prepare(intent)
    expect(await current()).toBe('run-1')
    await f.store.requestCancel('run-1', 'user')
    expect(await current()).toBe('run-1')
    await f.store.abandon('run-1', 'cancelled')
    expect(await current()).toBe('run-1:2')
    await f.store.prepare({ ...intent, executionId: 'run-1:2', requestKey: 'request-2' })
    expect(await current()).toBe('run-1:2')
    await f.store.abandon('run-1:2', 'cancelled')
    expect(await current()).toBe('run-1:3')
  })

  // 2026-10-19 hosted acceptance: a change narrative (120 s budget) waited six
  // minutes for project capacity; once admitted it was cancelled before it
  // started, because the deadline had run from the binding's creation.
  test('the node deadline runs from the reported process start, not while the submission waits for capacity', async () => {
    const f = await setup()
    let clock = 1_000_000
    const store = createHostedExecutionStore({ db: harness.db, fence: f.fence, now: () => clock })
    let refusals = 0
    f.transport.api.submitSubtask = async () => {
      if (refusals < 2) {
        refusals += 1
        throw apiError(429, 'agent concurrency quota exceeded')
      }
      return receipt
    }
    let streams = 0
    f.transport.api.streamEvents = async function* (_task, _query, signal) {
      streams += 1
      if (streams === 1) {
        yield live('c1', clock)
        // Long enough for a deadline counted from the binding's creation
        // (twenty minutes earlier) to fire first.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 50)
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              resolve()
            },
            { once: true },
          )
        })
        if (signal?.aborted) return
      }
      yield result('c2', 'completed')
    }
    const completed = await createHostedExecution({
      api: f.transport.api,
      store,
      fence: f.fence,
      now: () => clock,
      // Each capacity refusal waits ten minutes.
      sleep: async () => {
        clock += 10 * 60_000
      },
      workspaceTaskId: async () => 'parent-1',
    }).run({ ...intent, timeoutMs: 60_000 }, sink().consumer)
    expect(refusals).toBe(2)
    expect(completed).toMatchObject({ timedOut: false, result: { reason: 'completed' } })
    expect(f.transport.cancels).toHaveLength(0)
    expect((await store.get(intent.executionId))?.cancelReason).toBeNull()
  })

  test('cancellation arriving before ACK is applied to the acknowledged original attempt', async () => {
    const f = await setup(),
      submitted = Promise.withResolvers<void>(),
      ack = Promise.withResolvers<BusinessSubtask>()
    const execution = f.execute()
    const user = new AbortController()
    f.transport.api.submitSubtask = async () => {
      submitted.resolve()
      return ack.promise
    }
    const running = execution.run(intent, sink().consumer, user.signal)
    await submitted.promise
    expect(execution.observing(intent.executionId)).toBe(true)
    user.abort()
    expect(f.transport.cancels).toHaveLength(0)
    f.transport.pages([result('c1', 'cancelled')])
    ack.resolve(receipt)
    expect((await running).result.reason).toBe('cancelled')
    expect(f.transport.cancels).toHaveLength(1)
    expect(execution.observing(intent.executionId)).toBe(false)
  })

  test('a refused receipt cancels the remote run and leaves the binding to settlement', async () => {
    const f = await setup()
    await expect(
      f.execute().run(intent, {
        ...sink().consumer,
        async started() {
          throw new Error('caller fenced')
        },
      }),
    ).rejects.toBeInstanceOf(HostedExecutionUnknownError)
    expect(f.transport.cancels).toHaveLength(1)
    expect(await f.store.get(intent.executionId)).toMatchObject({
      state: 'running',
      cancelRequested: true,
      cancelReason: 'user',
    })
  })

  test('restart preserves the first cancellation cause', async () => {
    const f = await setup()
    await f.store.prepare(intent)
    await f.store.accepted(intent.executionId, receipt)
    await f.store.requestCancel(intent.executionId, 'timeout')
    await f.store.requestCancel(intent.executionId, 'user')
    f.transport.pages([result('c1', 'cancelled')])
    expect((await f.execute().adopt(intent.executionId, sink().consumer)).timedOut).toBe(true)
    expect((await f.store.get(intent.executionId))?.cancelReason).toBe('timeout')
  })

  test('a restored binding without a receipt is looked up by its request key, cancelled and settled', async () => {
    const f = await setup()
    await f.store.prepare(intent)
    await f.store.requestCancel(intent.executionId, 'restored')
    f.transport.pages([result('c1', 'cancelled')])
    const stopped = await f.execute().adopt(intent.executionId, sink().consumer)
    expect(stopped).toMatchObject({ cancelled: true, result: { reason: 'cancelled' } })
    expect(f.transport.submits).toHaveLength(1)
    expect(f.transport.cancels).toHaveLength(1)
    expect((await f.store.get(intent.executionId))?.cancelReason).toBe('restored')
    await stopped.settle()
    expect(await f.store.unsettled()).toEqual([])
  })

  test('expired platform history settles the binding as an explicit unknown outcome', async () => {
    const f = await setup()
    await f.store.prepare(intent)
    await f.store.accepted(intent.executionId, receipt)
    f.transport.api.events = async () => {
      throw apiError(410, 'history expired')
    }
    await expect(f.execute().adopt(intent.executionId, sink().consumer)).rejects.toBeInstanceOf(
      HostedExecutionUnknownError,
    )
    const binding = await f.store.get(intent.executionId)
    expect(binding?.state).toBe('settled')
    expect(binding?.result?.reason).toStartWith('abandoned: expired')
    expect(binding?.result?.exitCode).toBeNull()
  })

  test('a result whose cursor is not its own is unknown, never a model result', async () => {
    const f = await setup()
    const bad = result()
    if (bad.type !== 'result') throw new Error('fixture')
    f.transport.pages([{ ...bad, data: { ...bad.data, finalCursor: 'missing-output' } }])
    await expect(f.execute().run(intent, sink().consumer)).rejects.toThrow('result cursor mismatch')
    expect((await f.store.get(intent.executionId))?.result?.reason).toStartWith(
      'abandoned: identity',
    )
    expect(await f.store.unsettled()).toEqual([])
  })

  test('transient platform failures only delay the observation', async () => {
    const f = await setup()
    const failures = [apiError(503), apiError(429), new Error('socket closed'), apiError(502)]
    f.transport.api.events = async (taskId, query) => {
      f.transport.queries.push({ taskId, query })
      const failure = failures.shift()
      if (failure !== undefined) throw failure
      return { items: [result()], hasMore: false, nextCursor: 'c2' }
    }
    const completed = await f.execute().run(intent, sink().consumer)
    expect(completed.result.reason).toBe('completed')
    expect(f.transport.queries).toHaveLength(5)
  })

  test('a retention gap is journaled and the observation continues to the platform result', async () => {
    const f = await setup(),
      consumer = sink()
    f.transport.pages(
      [
        {
          ...output('gap', ''),
          type: 'gap',
          data: { reason: 'retention-expired', earliestCursor: 'later' },
        },
      ],
      [result('c3')],
    )
    const completed = await f.execute().run(intent, consumer.consumer)
    expect(completed.result.reason).toBe('completed')
    expect(consumer.records.map((event) => event.type)).toEqual(['gap', 'result'])
    expect((await f.store.replay(intent.executionId)).map((event) => event.type)).toEqual([
      'gap',
      'result',
    ])
  })

  test('physical volume settlement includes inherited children and excludes other volumes', async () => {
    const f = await setup()
    await f.store.prepare({
      ...intent,
      executionId: 'child',
      taskId: 'logical-child',
      requestKey: 'child',
      request: {
        kind: 'command',
        name: 'child writer',
        argv: ['write'],
        cwd: '/work/shared/child',
      },
    })
    await f.store.prepare({
      ...intent,
      executionId: 'other',
      taskId: 'other-task',
      businessTaskId: 'other-parent',
      requestKey: 'other',
      request: { kind: 'command', name: 'other volume', argv: ['write'], cwd: '/work/shared' },
    })
    const execution = f.execute()
    expect(await execution.workspaceSettled('physical-parent', '/work/shared')).toBe(false)
    expect(await execution.workspaceSettled('physical-parent', '/work/unrelated')).toBe(true)
    await f.store.record('child', result('done'))
    await f.store.settle('child')
    expect(await execution.workspaceSettled('physical-parent', '/work/shared')).toBe(true)
    expect(f.transport.submits).toEqual([])
    expect(f.transport.cancels).toEqual([])
  })

  test('old epochs cannot journal, cancel or settle and phase cannot regress', async () => {
    const f = await setup()
    await f.store.prepare(intent)
    await expect(
      f.control.write({
        epoch: 1,
        owner: lease.instanceId,
        leaseId: lease.leaseId,
        phase: 'preparing',
        expiresAt: Date.now() + 60_000,
      }),
    ).rejects.toThrow('phase-regression')
    await f.control.write({
      epoch: 2,
      owner: 'successor',
      leaseId: 'new',
      phase: 'preparing',
      expiresAt: Date.now() + 60_000,
    })
    await expect(f.store.requestCancel(intent.executionId)).rejects.toThrow('epoch changed')
    await expect(f.store.record(intent.executionId, output('c1', 'late'))).rejects.toThrow(
      'epoch changed',
    )
    await expect(f.store.abandon(intent.executionId, 'late')).rejects.toThrow('epoch changed')
    await expect(f.store.settle(intent.executionId)).rejects.toThrow('epoch changed')
  })

  test('SSE disconnect refills after the last durable cursor without starting another attempt', async () => {
    const f = await setup(),
      consumer = sink()
    let streamed = 0
    f.transport.api.streamEvents = async function* () {
      streamed += 1
      yield output('c1', 'before disconnect')
      f.transport.pages([output('c2', 'after disconnect'), result('c3')])
      throw new Error('connection lost')
    }
    await f.execute().run(intent, consumer.consumer)
    expect(streamed).toBe(1)
    expect(consumer.records.map((event) => event.cursor)).toEqual(['c1', 'c2', 'c3'])
    expect(f.transport.queries.at(-1)).toEqual({
      taskId: 'parent-1',
      query: { subtaskId: 'subtask-1', after: 'c1' },
    })
    expect(f.transport.submits).toHaveLength(1)
  })

  test('a replay projection failure stays recoverable with the complete original journal', async () => {
    const f = await setup()
    f.transport.pages([output('c1', 'kept'), result()])
    await f.execute().run(intent, sink().consumer)
    await expect(
      f.execute().adopt(intent.executionId, {
        ...sink().consumer,
        async event() {
          throw new Error('replay consumer failed')
        },
      }),
    ).rejects.toThrow('replay consumer failed')
    expect(await f.store.replay(intent.executionId)).toHaveLength(2)
    expect((await f.store.get(intent.executionId))?.state).toBe('running')
  })

  test('one execution has at most one observer per process', async () => {
    const f = await setup()
    const execution = f.execute()
    const shutdown = new AbortController(),
      streaming = Promise.withResolvers<void>()
    f.transport.api.streamEvents = async function* (_task, _query, signal) {
      streaming.resolve()
      yield* idleUntilAbort(signal)
    }
    const running = execution.run(intent, sink().consumer, shutdown.signal)
    await streaming.promise
    expect(execution.observing(intent.executionId)).toBe(true)
    await expect(execution.adopt(intent.executionId, sink().consumer)).rejects.toThrow(
      'hosted-execution-observer-already-running',
    )
    shutdown.abort(DAEMON_SHUTDOWN_ABORT_REASON)
    await expect(running).rejects.toBeInstanceOf(HostedExecutionDetachedError)
  })
})

describeEachProvider('RFC-370 hosted execution settlement in the background', (harness) => {
  const snapshot = JSON.stringify({ $schema_version: 2, inputs: [], nodes: [], edges: [] })
  const current = { ...lease, epoch: 2 }
  const subtaskOf = (executionId: string): BusinessSubtask => ({
    ...receipt,
    id: `sub-${executionId}`,
  })
  const resultOf = (executionId: string, cursor: string, reason = 'completed'): BusinessEvent => {
    const event = result(cursor, reason)
    return { ...event, subtaskId: `sub-${executionId}` }
  }
  const setup = async () => {
    const control = createDatabaseHostedExecutionControl({ db: harness.db })
    for (const phase of ['preparing', 'active'] as const)
      await control.write({
        epoch: current.epoch,
        owner: lease.instanceId,
        leaseId: lease.leaseId,
        phase,
        expiresAt: Date.now() + 60_000,
      })
    const fence: CrewStationMutationFence = {
      current: () => current,
      assertHeld: (tx, value) => control.assertHeld(tx, value),
    }
    await workflowFixture(harness.db, {
      id: 'workflow',
      name: 'hosted',
      definition: snapshot,
      version: 1,
      schemaVersion: 2,
    })
    await taskFixture(harness.db, {
      id: 'task-1',
      name: 'hosted',
      workflowId: 'workflow',
      workflowSnapshot: snapshot,
      workflowVersion: 1,
      repoPath: 'cs-workspace:task-1/repos/repo',
      worktreePath: 'cs-workspace:task-1/worktrees/task-1',
      baseBranch: 'main',
      branch: 'aw/task-1',
      status: 'running',
      inputs: '{}',
      startedAt: Date.now(),
    })
    await nodeRunFixture(harness.db, [
      { id: 'pending-run', taskId: 'task-1', nodeId: 'a', status: 'pending' },
      { id: 'canceled-run', taskId: 'task-1', nodeId: 'b', status: 'canceled' },
      { id: 'done-run', taskId: 'task-1', nodeId: 'c', status: 'done' },
    ])
    const store = createHostedExecutionStore({ db: harness.db, fence })
    const transport = platform()
    // One platform subtask per execution; each observation reads its own history.
    const histories = new Map<string, BusinessEvent[] | 'gone'>()
    transport.api.events = async (taskId, query) => {
      transport.queries.push({ taskId, query })
      const history = histories.get(query.subtaskId ?? '')
      if (history === 'gone') throw apiError(404, 'subtask not found')
      return { items: history ?? [], hasMore: false, nextCursor: null }
    }
    transport.api.cancelSubtask = async (taskId, subtaskId, request) => {
      transport.cancels.push({ taskId, subtaskId, request })
      if (histories.get(subtaskId) === 'gone') throw apiError(404, 'subtask not found')
    }
    const executions = createHostedExecution({
      api: transport.api,
      store,
      fence,
      sleep: async () => undefined,
      workspaceTaskId: async () => 'parent-1',
    })
    const logs: { level: string; message: string }[] = []
    const settler = createHostedExecutionSettler({
      db: harness.db,
      store,
      executions,
      fence,
      log: {
        info: (message: string) => logs.push({ level: 'info', message }),
        warn: (message: string) => logs.push({ level: 'warn', message }),
      },
    })
    const bind = async (
      executionId: string,
      extra: Partial<HostedExecutionIntent> = {},
      epoch = current.epoch,
    ) => {
      const writer =
        epoch === current.epoch
          ? store
          : createHostedExecutionStore({
              db: harness.db,
              fence: { current: () => ({ ...lease, epoch }), assertHeld: async () => undefined },
            })
      await writer.prepare({ ...intent, executionId, requestKey: executionId, ...extra })
      await writer.accepted(executionId, subtaskOf(executionId))
    }
    const history = (executionId: string, events: BusinessEvent[] | 'gone') =>
      histories.set(`sub-${executionId}`, events)
    return { store, transport, executions, settler, logs, bind, history }
  }
  const unsettled = async (f: Awaited<ReturnType<typeof setup>>) =>
    (await f.store.unsettled()).map((binding) => binding.executionId)
  /**
   * One pass of the background owner: `run` starts a pass at once and is stopped before the next. The pass settles every
   * binding but `left`, and observes none of those.
   */
  const settlesAllBut = async (
    left: readonly string[],
    f: Awaited<ReturnType<typeof setup>>,
  ): Promise<void> => {
    const stop = new AbortController()
    const running = f.settler.run(stop.signal, uncheckedRounds())
    const limit = Date.now() + 5_000
    while ((await unsettled(f)).length > left.length && Date.now() < limit) await Bun.sleep(1)
    const observed = left.filter((id) => f.executions.observing(id))
    stop.abort(DAEMON_SHUTDOWN_ABORT_REASON)
    await running
    // A settlement reports what it met right after its binding is settled.
    await Bun.sleep(1)
    expect(await unsettled(f)).toEqual([...left])
    expect(observed).toEqual([])
  }

  /** One pass, stopped once it has said `last` and left nothing but `left` unsettled; answers with what it said (RFC-747). */
  const passesOf = (f: Awaited<ReturnType<typeof setup>>) => {
    const rounds = recordRounds()
    return async (last: string, left: readonly string[]): Promise<readonly string[]> => {
      const before = rounds.reports.length
      const stop = new AbortController()
      const running = f.settler.run(stop.signal, rounds)
      await eventually(
        async () => ({ said: rounds.reports.slice(before), left: await unsettled(f) }),
        ({ said, left: still }) => said.includes(last) && still.length === left.length,
        { what: 'the end of the settlement pass' },
      )
      stop.abort(DAEMON_SHUTDOWN_ABORT_REASON)
      await running
      expect(await unsettled(f)).toEqual([...left])
      return rounds.reports.slice(before)
    }
  }

  test('a pending run keeps its execution for the scheduler; ended runs are cancelled or settled', async () => {
    const f = await setup()
    await f.bind('pending', { nodeRunId: 'pending-run' })
    await f.bind('canceled', { nodeRunId: 'canceled-run' })
    await f.bind('done', { nodeRunId: 'done-run' })
    await f.store.record('done', resultOf('done', 'c5'))
    f.history('canceled', [resultOf('canceled', 'c7', 'cancelled')])
    await settlesAllBut(['pending'], f)
    expect(f.logs).toEqual([])
    // Only the canceled run's unconsumed execution is cancelled on the platform.
    expect(f.transport.cancels).toEqual([
      {
        taskId: 'parent-1',
        subtaskId: 'sub-canceled',
        request: { requestKey: 'canceled:cancel', expectedAttempt: 1, fence: current },
      },
    ])
    expect((await f.store.get('canceled'))?.result?.reason).toBe('cancelled')
    expect((await f.store.get('done'))?.result?.reason).toBe('completed')
  })

  test('an unreadable binding keeps its volume in use without blocking unrelated settlement', async () => {
    const f = await setup()
    await f.bind('broken', { taskId: 'broken-task' }, 1)
    await f.bind('good', {}, 1)
    await f.bind('restored', { taskId: 'broken-task', nodeRunId: 'pending-run' })
    await f.store.requestCancel('restored', 'restored')
    f.history('restored', [resultOf('restored', 'c1', 'cancelled')])
    const { hostedExecutionBindings } = tablesOf(harness.db)
    await harness.db
      .update(hostedExecutionBindings)
      .set({ requestJson: 'null' })
      .where(eq(hostedExecutionBindings.executionId, 'broken'))
    f.history('good', [resultOf('good', 'c1')])
    await settlesAllBut(['broken'], f)
    expect(await f.executions.workspaceSettled('broken-task', '/work/src')).toBe(false)
    expect(f.transport.cancels).toMatchObject([{ subtaskId: 'sub-restored' }])
    expect((await f.store.get('good'))?.state).toBe('settled')
  })

  test('an interrupted run awaiting owner reconciliation keeps its remote execution', async () => {
    const f = await setup()
    const { taskExecutionOwners } = tablesOf(harness.db)
    await insertOne(harness.db, taskExecutionOwners, {
      taskId: 'task-1',
      ownerId: 'old',
      daemonGeneration: 'old',
      epoch: 1,
      state: 'revoked',
      leaseUntil: 10,
      revision: 1,
      lastHeartbeatAt: 1,
      updatedAt: 1,
    })
    await nodeRunFixture(harness.db, {
      id: 'interrupted-run',
      taskId: 'task-1',
      nodeId: 'x',
      status: 'interrupted',
    })
    await f.bind('deferred', { nodeRunId: 'interrupted-run' }, 1)
    await f.bind('good', {}, 1)
    f.history('deferred', [resultOf('deferred', 'c1', 'cancelled')])
    f.history('good', [resultOf('good', 'c1')])
    await settlesAllBut(['deferred'], f)
    expect(f.transport.cancels).toEqual([])
    await f.store.requestCancel('deferred', 'user')
    await settlesAllBut([], f)
    expect(f.transport.cancels).toMatchObject([{ subtaskId: 'sub-deferred' }])
  })

  // A drive that ends with its task leaves such runs behind; nothing will ever take them up. An interrupted task is not
  // over: its run waits for whoever resumes it.
  for (const [status, left] of [
    ['done', []],
    ['failed', []],
    ['canceled', []],
    ['interrupted', ['pending']],
  ] as const)
    test(`the pending run of a task that is ${status} ${left.length === 0 ? 'does not keep' : 'keeps'} its execution`, async () => {
      const f = await setup()
      await patchTaskFixture(harness.db, { id: 'task-1' }, { status })
      await f.bind('pending', { nodeRunId: 'pending-run' })
      f.history('pending', [resultOf('pending', 'c1', 'cancelled')])
      await settlesAllBut(left, f)
      expect(f.transport.cancels).toHaveLength(1 - left.length)
    })

  test('restored bindings are always stopped and settled, even for a pending run', async () => {
    const f = await setup()
    await f.bind('restored', { nodeRunId: 'pending-run' })
    await f.store.requestCancel('restored', 'restored')
    f.history('restored', [resultOf('restored', 'c1', 'cancelled')])
    await settlesAllBut([], f)
    expect(f.transport.cancels).toHaveLength(1)
  })

  test('ownerless executions from an earlier epoch are observed to their result, never cancelled', async () => {
    const f = await setup()
    await f.bind('earlier', {}, 1)
    await f.bind('current', {})
    f.history('earlier', [resultOf('earlier', 'c1')])
    await settlesAllBut(['current'], f)
    expect(f.transport.cancels).toEqual([])
    expect((await f.store.get('earlier'))?.result?.reason).toBe('completed')
  })

  // RFC-370 hosted acceptance (2026-10-19): a system agent that never got
  // capacity cancelled its submission and detached. The binding stayed
  // unsettled for the rest of the epoch, so `system:shared` stayed in use and
  // its parent was never paused, holding the project's quota and memory.
  test('an ownerless execution cancelled in this epoch is settled once nobody observes it', async () => {
    const f = await setup()
    await f.bind('cancelled', {})
    await f.store.requestCancel('cancelled', 'user')
    await f.bind('current', {})
    f.history('cancelled', [resultOf('cancelled', 'c1', 'cancelled')])
    await settlesAllBut(['current'], f)
    expect((await f.store.get('cancelled'))?.result?.reason).toBe('cancelled')
    expect(f.transport.cancels).toHaveLength(1)
  })

  test('a cancelled submission the platform never admitted is abandoned instead of waiting for capacity', async () => {
    const f = await setup()
    await f.store.prepare({ ...intent, executionId: 'unadmitted', requestKey: 'unadmitted' })
    await f.store.requestCancel('unadmitted', 'user')
    let submits = 0
    f.transport.api.submitSubtask = async () => {
      submits += 1
      throw apiError(429, '项目并发额度已满，子任务未启动；请稍后重试')
    }
    await settlesAllBut([], f)
    expect(submits).toBe(1)
    expect((await f.store.get('unadmitted'))?.result?.reason).toStartWith(
      'abandoned: cancelled before admission',
    )
    expect(f.logs).toEqual([
      { level: 'info', message: 'hosted execution settled with an unknown outcome' },
    ])
    expect(f.transport.cancels).toEqual([])
  })

  test('an unobservable execution is settled as unknown without blocking the others', async () => {
    const f = await setup()
    await f.bind('gone', { nodeRunId: 'canceled-run' })
    await f.bind('done', { nodeRunId: 'done-run' })
    await f.store.record('done', resultOf('done', 'c5'))
    f.history('gone', 'gone')
    await settlesAllBut([], f)
    // The refused cancel is left to the observation, which reports the 404.
    expect(f.logs).toEqual([
      { level: 'info', message: 'hosted execution settled with an unknown outcome' },
    ])
    expect((await f.store.get('gone'))?.result?.reason).toStartWith('abandoned: rejected')
    expect((await f.store.get('done'))?.state).toBe('settled')
  })

  test('a daemon shutdown during settlement detaches without cancelling', async () => {
    const f = await setup()
    await f.bind('earlier', {}, 1)
    const shutdown = new AbortController()
    f.transport.api.streamEvents = async function* (_task, _query, signal) {
      shutdown.abort(DAEMON_SHUTDOWN_ABORT_REASON)
      yield* idleUntilAbort(signal)
    }
    const rounds = recordRounds()
    await f.settler.run(shutdown.signal, rounds)
    while (f.executions.observing('earlier')) await Bun.sleep(1)
    await Bun.sleep(1)
    expect(f.transport.cancels).toEqual([])
    expect(await unsettled(f)).toEqual(['earlier'])
    expect(f.logs).toEqual([])
    // RFC-747: an interrupted settlement is no failure.
    expect(rounds.reports).toEqual(['ended, open: earlier'])
  })

  test('RFC-747: an execution that cannot be settled is named every pass until it is, the others are settled', async () => {
    const f = await setup()
    for (const id of ['one', 'three', 'two']) {
      await f.bind(id, {}, 1)
      f.history(id, [resultOf(id, 'c1')])
    }
    let broken = true
    const adopt = f.executions.adopt
    f.executions.adopt = async (executionId, ...rest) => {
      if (broken && executionId === 'two') throw new Error('its result could not be written')
      return await adopt(executionId, ...rest)
    }
    const pass = passesOf(f)
    const failed = 'two failed: its result could not be written'
    expect(await pass(failed, ['two'])).toEqual(['ended, open: one, three, two', failed])
    expect(await pass(failed, ['two'])).toEqual(['ended, open: two', failed])
    broken = false
    // It stays open for the pass that settles it, and is gone with the next one.
    expect(await pass('ended, open: two', [])).toEqual(['ended, open: two'])
    expect(await pass('ended', [])).toEqual(['ended'])
  })

  // Only the start of the daemon said a word about such a record (gate, small finding 13).
  test('RFC-747: an execution whose record cannot be read is named every pass until it can be', async () => {
    const f = await setup()
    for (const id of ['broken', 'good']) {
      await f.bind(id, {}, 1)
      f.history(id, [resultOf(id, 'c1')])
    }
    const { hostedExecutionBindings } = tablesOf(harness.db)
    const isBroken = eq(hostedExecutionBindings.executionId, 'broken')
    const [record] = await harness.db
      .select({ requestJson: hostedExecutionBindings.requestJson })
      .from(hostedExecutionBindings)
      .where(isBroken)
    const write = async (requestJson: string) =>
      await harness.db.update(hostedExecutionBindings).set({ requestJson }).where(isBroken)
    await write('null')
    const pass = passesOf(f)
    const failed = 'broken failed: the record of this execution cannot be read'
    expect(await pass('ended, open: good', ['broken'])).toEqual([failed, 'ended, open: good'])
    expect(await pass('ended', ['broken'])).toEqual([failed, 'ended'])
    await write(record!.requestJson)
    expect(await pass('ended, open: broken', [])).toEqual(['ended, open: broken'])
    expect(await pass('ended', [])).toEqual(['ended'])
  })

  // A result can take longer than the time between two passes. Those in between do not try it again, and must not forget it.
  test('RFC-747: a settlement that is still under way keeps its count', async () => {
    const f = await setup()
    await f.bind('slow', {}, 1)
    f.history('slow', [resultOf('slow', 'c1')])
    const { adopt, observing } = f.executions
    let write = (): Promise<void> => Promise.reject(new Error('its result could not be written'))
    let underWay = false
    f.executions.observing = (executionId) => underWay || observing(executionId)
    f.executions.adopt = async (...args) => {
      underWay = true
      await write().finally(() => {
        underWay = false
      })
      return await adopt(...args)
    }
    const pass = passesOf(f)
    const failed = 'slow failed: its result could not be written'
    expect(await pass(failed, ['slow'])).toEqual(['ended, open: slow', failed])
    const slowly = Promise.withResolvers<void>()
    write = () => slowly.promise
    for (const _ of ['it is started', 'it is under way'])
      expect(await pass('ended, open: slow', ['slow'])).toEqual(['ended, open: slow'])
    slowly.reject(new Error('its result could not be written'))
    await eventually(
      async () => f.logs.length,
      (lines) => lines === 2,
      { what: 'the failure of the slow one' },
    )
    write = () => Promise.resolve()
    expect(await pass('ended, open: slow', [])).toEqual(['ended, open: slow'])
    expect(await pass('ended', [])).toEqual(['ended'])
  })

  // Eight are settled at a time. The first eight had the places in every pass, so while they failed nobody else had a turn.
  test('RFC-747: those that fail leave the others their turn, and one without a place keeps its count', async () => {
    const f = await setup()
    const failing = Array.from({ length: 17 }, (_, index) => `a${String(index).padStart(2, '0')}`)
    for (const id of [...failing, 'b']) {
      await f.bind(id, {}, 1)
      f.history(id, [resultOf(id, 'c1')])
    }
    // Which come first is up to the database; here it is those that fail.
    const { unsettled: rows } = f.store
    f.store.unsettled = async () =>
      [...(await rows())].sort((left, right) => (left.executionId < right.executionId ? -1 : 1))
    const adopt = f.executions.adopt
    f.executions.adopt = async (executionId, ...rest) => {
      if (executionId !== 'b') throw new Error('its result could not be written')
      return await adopt(executionId, ...rest)
    }
    const outcomes = createBackgroundJobOutcomes<'settlement'>({ now: Date.now })
    /** One pass, stopped once it has left `left` unsettled and so many failures of each counted, a digit for each. */
    const pass = async (failures: string, left: readonly string[]) => {
      const stop = new AbortController()
      const running = f.settler.run(stop.signal, jobOutcomeReporter(outcomes, 'settlement'))
      const expected = Object.fromEntries(
        failing
          .map((id, index) => [id, Number(failures[index])])
          .filter(([, count]) => count !== 0),
      )
      await eventually(
        async () => ({
          counted: Object.fromEntries(
            outcomes.failing().map((entry) => [entry.piece!, entry.failures]),
          ),
          left: await unsettled(f),
        }),
        (now) => Bun.deepEquals(now, { counted: expected, left: [...left] }),
        { what: 'the end of the settlement pass' },
      )
      stop.abort(DAEMON_SHUTDOWN_ABORT_REASON)
      await running
    }
    await pass('11111111000000000', [...failing, 'b'])
    await pass('11111111111111110', [...failing, 'b'])
    // The last two come first now. The seventh and the eighth have waited for two passes, and still count one failure.
    await pass('22222211111111111', failing)
    await pass('22222222222222111', failing)
  })
})
