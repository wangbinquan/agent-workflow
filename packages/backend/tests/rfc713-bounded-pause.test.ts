// RFC-713 design §0 第 5 条 (RFC-294 P1, review-2026-12-16 R43) — the provider switch's pause is bounded, owned before it
// starts, and its failure leaves the source serving again.
//
// Through the real runtime session, the real session controller and the real migration admission (the research probe's
// shape). Before RFC-713: a handle whose drain rejected was masked as `daemon-provider-session-operation-conflict`
// (internal, not retryable) because the controller recorded the pause's owner only after a successful pause — the
// recovery's resume then failed, the admission said `open` while the session stayed frozen with its HTTP gate closed,
// and every business request answered 503 until a restart; a drain that never settled left the freeze in `draining`
// forever. Now: the pause gets what is left of the freeze's deadline (never less than its floor), outliving it fails
// retryably naming the step it waits on, the failure reaches the caller first, and the recovery waits for every handle
// that has not drained before restarting them (`recovering` meanwhile, business requests refused).
import { uncheckedOutcomes, uncheckedSessionJobs } from './helpers/jobOutcomes'
import { describe, expect, test } from 'bun:test'
import { createApplicationWork } from '@/platform/background/applicationWork'
import {
  APPLICATION_WORK_CLOSED_REASON,
  APPLICATION_WORK_SHUTDOWN_REASON,
} from '@/platform/contracts/applicationWork'
import {
  createDaemonProviderRuntimeSession,
  type DaemonProviderRuntimeHandleFactory,
} from '../src/bootstrap/daemonProviderRuntimeSession'
import { createDaemonProviderSessionController } from '../src/bootstrap/daemonProviderSession'
import { createDaemonProviderMigrationAdmission } from '../src/bootstrap/daemonProviderMigrationAdmission'
import { createPollingDaemonRuntimeHandleFactory } from '../src/bootstrap/daemonProviderRuntimeHandles'
import { createDatabaseMigrationDaemonAdmission } from '@/modules/system-operations/infrastructure/databaseMigrationDaemonAdmission'
import { classifyDatabaseMigrationFailure } from '@/modules/system-operations/application/databaseMigrationRunner'
import { admitsWork } from './helpers/applicationWorkFixture'
import { withLogLines } from './helpers/logLines'

type DrainBehaviour =
  | 'ok'
  | 'reject-once'
  | 'reject-always'
  | 'hang-once'
  | { readonly delayMs: number }

const LIFECYCLE = { operationId: 'daemon-start', provider: 'sqlite', generationId: 'g1' } as const

async function fixture(options: {
  readonly drain: DrainBehaviour
  readonly floorMs?: number
  readonly beforePause?: () => Promise<void>
}) {
  const events: string[] = []
  const work = createApplicationWork()
  let hang: () => void = () => {}
  let drains = 0
  let starts = 0
  const stopReasons: Array<string | undefined> = []
  const factory: DaemonProviderRuntimeHandleFactory = {
    id: 'probe-writer',
    start() {
      starts += 1
      events.push('start')
      return {
        stop(reason) {
          stopReasons.push(reason)
          events.push('stop')
        },
        drain() {
          drains += 1
          events.push('drain')
          if (options.drain === 'reject-once' && drains === 1)
            return Promise.reject(new Error('probe-drain-failed'))
          // Each handle is single-use: only the first handle's drain rejects (every time it is asked).
          if (options.drain === 'reject-always' && starts === 1)
            return Promise.reject(new Error('probe-drain-failed'))
          if (options.drain === 'hang-once' && drains === 1)
            return new Promise<void>((resolve) => {
              hang = resolve
            })
          if (typeof options.drain === 'object') return Bun.sleep(options.drain.delayMs)
          return undefined
        },
      }
    },
  }
  const session = await createDaemonProviderRuntimeSession({
    provider: 'sqlite',
    generationId: 'g1',
    runtime: {
      fetch: () => new Response('served'),
      tryUpgrade: () => false,
      websocketHandlers: {},
    },
    admission: {
      closeWriterAdmission: () => void events.push('http:close'),
      openWriterAdmission: () => void events.push('http:open'),
      closeWebSocketAdmission: () => void events.push('ws:close'),
      openWebSocketAdmission: () => void events.push('ws:open'),
    },
    applicationWork: work.control,
    jobOutcomes: uncheckedSessionJobs(),
    backgroundWriterFactories: [factory],
    ...(options.beforePause === undefined ? {} : { beforePause: options.beforePause }),
    shutdownIdentity: () => {},
    closeProvider: () => {},
  })
  await session.resume(LIFECYCLE)
  const controller = createDaemonProviderSessionController({
    initial: session,
    factory: {
      async create() {
        throw new Error('no candidate in this fixture')
      },
    },
  })
  const admission = createDaemonProviderMigrationAdmission({
    controller,
    createAdmission: (admissionOptions) =>
      createDatabaseMigrationDaemonAdmission({
        ...admissionOptions,
        ...(options.floorMs === undefined ? {} : { pauseBudgetFloorMs: options.floorMs }),
      }),
  })
  const business = () =>
    admission.runBusinessRequest(new Request('http://localhost/api/tasks'), async () => {
      // The session's own HTTP gate: closed while its writer admission is closed.
      const open = events.lastIndexOf('http:open') > events.lastIndexOf('http:close')
      return open ? new Response('served') : new Response('session-gate-closed', { status: 503 })
    })
  return {
    events,
    admission,
    session,
    controller,
    work,
    business,
    stopReasons,
    release: () => hang(),
    drains: () => drains,
  }
}

const freeze = (
  fx: Awaited<ReturnType<typeof fixture>>,
  operationId: string,
  timeoutMs: number,
): Promise<unknown> =>
  fx.admission.migration.freezeAndDrain({ operationId, sourceGenerationId: 'g1', timeoutMs }).then(
    () => null,
    (error: unknown) => error,
  )

async function waitFor(condition: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms
  while (!condition()) {
    if (Date.now() > end) throw new Error('condition not reached')
    await Bun.sleep(5)
  }
}

describe('RFC-713 the provider switch pause is bounded and recoverable', () => {
  test('a pause that hangs fails retryably, naming the handle; the recovery waits for it, then the source serves', async () => {
    const fx = await fixture({ drain: 'hang-once', floorMs: 150 })
    fx.events.length = 0
    const started = Date.now()
    const error = (await freeze(fx, 'dbm_op_hang', 50)) as {
      readonly code?: string
      readonly details?: { readonly pendingBackgroundWriters: readonly string[] }
    }
    const elapsed = Date.now() - started
    expect(error?.code).toBe('database-admission-pause-timeout')
    expect(error.details?.pendingBackgroundWriters).toEqual(['probe-writer'])
    // The floor, not the (already spent) 50 ms deadline.
    expect(elapsed).toBeGreaterThanOrEqual(140)
    expect(classifyDatabaseMigrationFailure(error, 'preflighted')).toEqual({
      category: 'drain-timeout',
      detailCode: 'database-admission-pause-timeout',
      retryable: true,
    })
    // The failure is reported while the recovery still waits for the undrained handle.
    expect(fx.admission.live().phase).toBe('recovering')
    expect((await fx.business()).status).toBe(503)
    // A retry meanwhile is refused retryably; a reopen leaves the recovery in charge.
    const retry = (await freeze(fx, 'dbm_op_hang', 50)) as { readonly code?: string }
    expect(retry.code).toBe('database-admission-recovering')
    expect(classifyDatabaseMigrationFailure(retry, 'preflighted')).toMatchObject({
      category: 'drain-timeout',
      retryable: true,
    })
    await fx.admission.migration.reopenSqlite({
      operationId: 'dbm_op_hang',
      sourceGenerationId: 'g1',
    })
    expect(fx.admission.live().phase).toBe('recovering')
    expect(fx.events).not.toContain('start')
    fx.release()
    await waitFor(() => fx.admission.live().phase === 'open')
    expect(fx.events.filter((event) => event === 'start')).toHaveLength(1)
    expect(fx.events.at(-1)).toBe('http:open')
    expect(admitsWork(fx.work.work)).toBe(true)
    expect(await (await fx.business()).text()).toBe('served')
    // The next freeze of the same operation works.
    expect(await freeze(fx, 'dbm_op_hang', 1_000)).toBeNull()
    expect(fx.admission.live().phase).toBe('frozen')
  })

  test('a pause whose drain rejects reports the real failure and the source session recovers', async () => {
    const fx = await fixture({ drain: 'reject-once' })
    fx.events.length = 0
    const { result, lines } = await withLogLines('lifecycle job stopped', () =>
      freeze(fx, 'dbm_op_reject', 1_000),
    )
    const error = result as Error & { readonly code?: string }
    // Before RFC-713 this was `daemon-provider-session-operation-conflict` (the recovery's own failure).
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toBe('probe-drain-failed')
    expect(error.code).toBeUndefined()
    await waitFor(() => fx.admission.live().phase === 'open')
    expect(fx.events.filter((event) => event === 'start')).toHaveLength(1)
    expect(fx.events.slice(fx.events.lastIndexOf('start'))).not.toContain('stop')
    expect(admitsWork(fx.work.work)).toBe(true)
    expect(await (await fx.business()).text()).toBe('served')
    // The receipt records the drain's failure.
    expect(lines).toMatchObject([
      { id: 'probe-writer', stopOutcome: 'error', error: 'Error: probe-drain-failed' },
    ])
  })

  // A drain that rejects has settled (its work ended with that failure): the recovery must not re-drain it forever.
  test('a handle whose drain keeps rejecting is settled once: the recovery restarts it and the source serves', async () => {
    const fx = await fixture({ drain: 'reject-always' })
    fx.events.length = 0
    const error = (await freeze(fx, 'dbm_op_reject_always', 1_000)) as Error
    expect(error.message).toBe('probe-drain-failed')
    await waitFor(() => fx.admission.live().phase === 'open')
    expect(fx.events.filter((event) => event === 'start')).toHaveLength(1)
    expect(fx.drains()).toBe(1)
    expect(await (await fx.business()).text()).toBe('served')
  })

  test('the controller owns the pause before it runs: a failed pause is resumed by the same operation only', async () => {
    const fx = await fixture({ drain: 'reject-once' })
    const op = { operationId: 'dbm_op_owner', provider: 'sqlite', generationId: 'g1' } as const
    await expect(fx.controller.pauseBackgroundWriters(op)).rejects.toThrow('probe-drain-failed')
    await expect(
      fx.controller.resumeBackgroundWriters({ ...op, operationId: 'dbm_op_other' }),
    ).rejects.toMatchObject({ code: 'daemon-provider-session-operation-conflict' })
    await fx.controller.resumeBackgroundWriters(op)
    expect(admitsWork(fx.work.work)).toBe(true)
  })

  test('the pause gets the remaining freeze deadline when it exceeds the floor', async () => {
    const fx = await fixture({ drain: { delayMs: 250 }, floorMs: 20 })
    expect(await freeze(fx, 'dbm_op_budget', 2_000)).toBeNull()
    expect(fx.admission.live().phase).toBe('frozen')
  })

  test('the floor applies when the drain spent the deadline', async () => {
    const fx = await fixture({ drain: { delayMs: 120 }, floorMs: 600 })
    // Application work holds the drain for most of a 100 ms deadline.
    const held = fx.work.work.launch('mcp-tool', () => Bun.sleep(80))
    expect(held.admitted).toBe(true)
    expect(await freeze(fx, 'dbm_op_floor', 100)).toBeNull()
    expect(fx.admission.live().phase).toBe('frozen')
  })

  test("the session's pause is a provider switch's stop, and names the pre-pause wait when that hangs", async () => {
    const steps = Promise.withResolvers<void>()
    const fx = await fixture({ drain: 'ok', floorMs: 80, beforePause: () => steps.promise })
    const error = (await freeze(fx, 'dbm_op_steps', 10)) as {
      readonly code?: string
      readonly details?: { readonly pendingBackgroundWriters: readonly string[] }
    }
    expect(error.code).toBe('database-admission-pause-timeout')
    expect(error.details?.pendingBackgroundWriters).toEqual(['before-pause'])
    steps.resolve()
    await waitFor(() => fx.admission.live().phase === 'open')
    expect(fx.stopReasons).toEqual(['provider-switch'])
    expect(admitsWork(fx.work.work)).toBe(true)
  })
})

// Implementation gate: the runtime session's close hands its reason to the application's work admission — a daemon
// shutdown must not settle the long work as a provider switch (intent `intent-run-daemon-restart`, no late kick).
describe('RFC-713 the session closes the work admission with its reason', () => {
  test('a daemon shutdown closes it with the shutdown reason; a pause with the switch reason', async () => {
    for (const [reason, expected] of [
      ['daemon-shutdown', APPLICATION_WORK_SHUTDOWN_REASON],
      ['provider-switch', APPLICATION_WORK_CLOSED_REASON],
    ] as const) {
      const fx = await fixture({ drain: 'ok' })
      let seen: unknown = null
      const held = fx.work.work.launch(
        'intent-turn',
        (signal) =>
          new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => {
              seen = signal.reason
              resolve()
            })
          }),
        { abortOnClose: true },
      )
      expect(held.admitted).toBe(true)
      if (reason === 'daemon-shutdown') await fx.session.close({ reason })
      else await fx.session.pause(LIFECYCLE)
      expect(seen).toBe(expected)
      expect(fx.work.work.launch('intent-turn', async () => {})).toEqual({
        admitted: false,
        reason,
      })
    }
  })
})

describe('RFC-713 the model-run handles stop their tick on a provider switch', () => {
  async function polling(reason: 'provider-switch' | 'daemon-shutdown' | undefined) {
    const entered = Promise.withResolvers<AbortSignal>()
    const release = Promise.withResolvers<void>()
    const factory = createPollingDaemonRuntimeHandleFactory({
      id: 'model-run',
      intervalMs: 10_000,
      outcomes: uncheckedOutcomes(),
      runImmediately: true,
      async run(_input, signal) {
        entered.resolve(signal)
        await Promise.race([
          release.promise,
          new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
        ])
      },
      onError() {},
    })
    const handle = await factory.start(LIFECYCLE)
    const signal = await entered.promise
    await handle.stop(reason)
    return { handle, signal, release: () => release.resolve() }
  }

  test('stop for a provider switch (or with no reason) aborts the tick in flight; the drain settles with it', async () => {
    for (const reason of ['provider-switch', undefined] as const) {
      const fx = await polling(reason)
      expect(fx.signal.aborted).toBe(true)
      await fx.handle.drain()
    }
  })

  test("a daemon shutdown's stop leaves the tick to finish within the stop budget, as before", async () => {
    const fx = await polling('daemon-shutdown')
    expect(fx.signal.aborted).toBe(false)
    let drained = false
    const drain = Promise.resolve(fx.handle.drain()).then(() => {
      drained = true
    })
    await Bun.sleep(30)
    expect(drained).toBe(false)
    fx.release()
    await drain
  })
})
