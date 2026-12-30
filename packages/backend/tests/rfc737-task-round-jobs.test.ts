// RFC-737: the periodic task work are jobs of the daemon's lifecycle program. A round may start, resume or wait for a
// task, so the order in which a session stops the jobs matters:
//   · a provider switch, a migration and the roll-back of a failed start: the round in progress ends, then the task
//     drivers stop — the other way round the task that round starts would be refused;
//   · a daemon shutdown: the drivers are told first — the round may itself be waiting for one of them;
//   · no job begins another round while the session is still waiting for the job before it.
// The jobs run in the real program and the real session here; only the rounds and the drivers are stand-ins.
import { uncheckedOutcomes } from './helpers/jobOutcomes'
import { describe, expect, test } from 'bun:test'

import {
  DAEMON_BACKGROUND_JOBS,
  DAEMON_INSTANCE_JOBS,
  DAEMON_RUNTIME_JOBS,
} from '../src/bootstrap/daemonLifecycleProgram'
import {
  createLazyPausableDaemonRuntimeServiceBindings,
  createPollingDaemonRuntimeHandleFactory,
} from '../src/bootstrap/daemonProviderRuntimeHandles'
import type { DaemonProviderRuntimeHandleFactory } from '../src/bootstrap/daemonProviderRuntimeSession'
import { startOnExecutionActive } from '../src/bootstrap/executionActivation'
import type { ExecutionFence } from '../src/modules/system-operations/public/participants'
import { lifecycle, lifecycleFixture, runtimeSession } from './helpers/daemonLifecycle'

type TaskRoundJob =
  | 'task-auto-repair'
  | 'task-heartbeat-kill'
  | 'task-orphan-reconcile'
  | 'scheduled-tasks'
  | 'workgroup-room-continuation'

/** One round of a job that stays in progress until the test lets it end. */
function heldRound(events: string[], id: string) {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let rounds = 0
  let aborted = false
  const factory = createPollingDaemonRuntimeHandleFactory({
    id,
    intervalMs: 1,
    outcomes: uncheckedOutcomes(),
    finishRoundBeforeStop: true,
    async run(_lifecycle, signal) {
      rounds += 1
      if (rounds > 1) return
      signal.addEventListener('abort', () => (aborted = true))
      entered.resolve()
      await release.promise
      events.push(`round-ended:${id}`)
    },
    onError(error) {
      throw error
    },
  })
  return {
    factory,
    entered: entered.promise,
    release: release.resolve,
    rounds: () => rounds,
    aborted: () => aborted,
  }
}

/** The session of the real program, with the given task round jobs and task drivers that record when they are told. */
async function sessionWith(
  jobs: (events: string[]) => Partial<Record<TaskRoundJob, DaemonProviderRuntimeHandleFactory>>,
  options: {
    readonly onDriversTold?: () => void
    readonly failingBackgroundJob?: (events: string[]) => Promise<never>
  } = {},
) {
  const fixture = lifecycleFixture('sqlite')
  const tellDrivers = (how: string) => {
    fixture.events.push(`drivers:${how}`)
    options.onDriversTold?.()
    return Promise.resolve()
  }
  const taskExecution = createLazyPausableDaemonRuntimeServiceBindings({
    runtimeId: 'task-execution',
    closeParticipantId: 'task-execution-final-close',
    start: () => undefined,
    service: {
      pause: (reason) => tellDrivers(reason ?? 'no-reason'),
      resume: async () => undefined,
      stop: async () => undefined,
    },
  })
  Object.assign(fixture.input.runtimeJobs, {
    'task-execution': taskExecution.runtimeFactory,
    ...jobs(fixture.events),
  })
  if (options.failingBackgroundJob !== undefined) {
    const fail = options.failingBackgroundJob
    Object.assign(fixture.input.backgroundJobs, {
      'development-wake': { id: 'development-wake', start: () => fail(fixture.events) },
    })
  }
  const session = await runtimeSession(fixture.compose().sessionOptions())
  return { session, events: fixture.events }
}

const orderOf = (events: readonly string[], ...names: string[]) =>
  names.map((name) => events.indexOf(name))

describe('RFC-737 task round jobs', () => {
  test('a provider switch lets the round in progress end before the task drivers stop, and does not abort it', async () => {
    let round!: ReturnType<typeof heldRound>
    const { session, events } = await sessionWith((e) => {
      round = heldRound(e, 'scheduled-tasks')
      return { 'scheduled-tasks': round.factory }
    })
    await session.resume(lifecycle)
    await round.entered
    const pause = session.pause(lifecycle)
    await Bun.sleep(5)
    expect(events).not.toContain('drivers:provider-switch')
    expect(round.aborted()).toBe(false)
    round.release()
    await pause
    const [ended, told] = orderOf(events, 'round-ended:scheduled-tasks', 'drivers:provider-switch')
    expect(ended).toBeGreaterThanOrEqual(0)
    expect(told).toBeGreaterThan(ended!)
    // The switch was refused and the source goes on: the job begins again, one interval later.
    await session.resume(lifecycle)
    for (let turn = 0; turn < 400 && round.rounds() < 2; turn += 1) await Bun.sleep(1)
    expect(round.rounds()).toBeGreaterThan(1)
    await session.close({ reason: 'daemon-shutdown' })
  })

  test('the roll-back of a failed start does the same (it names no reason)', async () => {
    let round!: ReturnType<typeof heldRound>
    const { session, events } = await sessionWith(
      (e) => {
        round = heldRound(e, 'workgroup-room-continuation')
        return { 'workgroup-room-continuation': round.factory }
      },
      {
        async failingBackgroundJob(e) {
          await round.entered
          e.push('start-failed')
          throw new Error('a later job cannot start')
        },
      },
    )
    const resume = session.resume(lifecycle)
    await round.entered
    await Bun.sleep(5)
    expect(events).toContain('start-failed')
    expect(events).not.toContain('drivers:no-reason')
    round.release()
    await expect(resume).rejects.toThrow('a later job cannot start')
    const [ended, told] = orderOf(
      events,
      'round-ended:workgroup-room-continuation',
      'drivers:no-reason',
    )
    expect(told).toBeGreaterThan(ended!)
  })

  test('a shutdown tells the task drivers while the round is still waiting for one of them', async () => {
    let round!: ReturnType<typeof heldRound>
    const { session, events } = await sessionWith(
      (e) => {
        round = heldRound(e, 'task-auto-repair')
        return { 'task-auto-repair': round.factory }
      },
      // The round ends only because its driver was told to.
      { onDriversTold: () => round.release() },
    )
    await session.resume(lifecycle)
    await round.entered
    const startedAt = Date.now()
    await session.close({ reason: 'daemon-shutdown' })
    expect(Date.now() - startedAt).toBeLessThan(5_000)
    const [told, ended] = orderOf(events, 'drivers:daemon-shutdown', 'round-ended:task-auto-repair')
    expect(told).toBeGreaterThanOrEqual(0)
    expect(ended).toBeGreaterThan(told!)
  })

  test('no job begins another round while the session waits for the one before it', async () => {
    let held!: ReturnType<typeof heldRound>
    let others = 0
    const counting = (id: string) =>
      createPollingDaemonRuntimeHandleFactory({
        id,
        intervalMs: 1,
        outcomes: uncheckedOutcomes(),
        finishRoundBeforeStop: true,
        run: async () => {
          others += 1
        },
        onError() {},
      })
    // Jobs stop in reverse order: the held one is waited for first, the other four after it.
    const { session } = await sessionWith((e) => {
      held = heldRound(e, 'workgroup-room-continuation')
      return {
        'workgroup-room-continuation': held.factory,
        'task-auto-repair': counting('task-auto-repair'),
        'task-heartbeat-kill': counting('task-heartbeat-kill'),
        'task-orphan-reconcile': counting('task-orphan-reconcile'),
        'scheduled-tasks': counting('scheduled-tasks'),
      }
    })
    await session.resume(lifecycle)
    await held.entered
    for (let turn = 0; turn < 400 && others < 8; turn += 1) await Bun.sleep(1)
    expect(others).toBeGreaterThanOrEqual(8)
    const pause = session.pause(lifecycle)
    // The admissions close first; the signal to begin nothing new comes with the first stop.
    await Bun.sleep(5)
    const begun = others
    await Bun.sleep(40)
    expect(others).toBe(begun)
    held.release()
    await pause
    expect(others).toBe(begun)
  })

  test('rounds of several jobs end side by side: the switch waits as long as the longest one', async () => {
    let last!: ReturnType<typeof heldRound>
    let first!: ReturnType<typeof heldRound>
    // The session stops the jobs in reverse order: it waits for the last one first.
    const { session, events } = await sessionWith((e) => {
      first = heldRound(e, 'task-auto-repair')
      last = heldRound(e, 'workgroup-room-continuation')
      return { 'task-auto-repair': first.factory, 'workgroup-room-continuation': last.factory }
    })
    await session.resume(lifecycle)
    await Promise.all([first.entered, last.entered])
    const pause = session.pause(lifecycle)
    await Bun.sleep(5)
    first.release()
    await Bun.sleep(5)
    // It ended while the session was still waiting for the other one.
    expect(events).toContain('round-ended:task-auto-repair')
    expect(events).not.toContain('round-ended:workgroup-room-continuation')
    expect(events).not.toContain('drivers:provider-switch')
    last.release()
    await pause
    expect([first.rounds(), last.rounds()]).toEqual([1, 1])
    const [longest, told] = orderOf(
      events,
      'round-ended:workgroup-room-continuation',
      'drivers:provider-switch',
    )
    expect(told).toBeGreaterThan(longest!)
  })

  test('the time a job is given to stop is the one its declaration states, in all four sections', () => {
    const declared = (jobs: readonly { readonly id: string; readonly stopTimeoutMs: number }[]) =>
      Object.fromEntries(jobs.map(({ id, stopTimeoutMs }) => [id, stopTimeoutMs]))
    for (const profile of ['standalone', 'crewstation'] as const) {
      const program = lifecycleFixture('postgresql', profile).compose()
      const effective = (factories: readonly DaemonProviderRuntimeHandleFactory[]) =>
        Object.fromEntries(factories.map(({ id, stopTimeoutMs }) => [id, stopTimeoutMs]))
      expect(effective(program.instanceFactories)).toEqual(declared(DAEMON_INSTANCE_JOBS))
      expect(effective(program.runtimeFactories)).toEqual(declared(DAEMON_RUNTIME_JOBS))
      expect(effective(program.backgroundWriterFactories)).toEqual(
        declared(
          DAEMON_BACKGROUND_JOBS.filter((job) => !('profile' in job) || job.profile === profile),
        ),
      )
    }
  })
})

describe('RFC-737 begin nothing new, on an instance without execution authority', () => {
  const standby = (
    handle: Awaited<ReturnType<DaemonProviderRuntimeHandleFactory['start']>>,
    started: string[],
  ) => {
    const active = Promise.withResolvers<ExecutionFence>()
    const factory = startOnExecutionActive(
      { current: () => ({ kind: 'standby', reason: 'test' }), whenActive: () => active.promise },
      {
        id: 'job',
        start: () => {
          started.push('started')
          return handle
        },
      },
      (error) => {
        throw error
      },
    )
    return { factory, activate: () => active.resolve({} as ExecutionFence) }
  }

  test('a job that is still waiting does not start any more', async () => {
    const started: string[] = []
    const { factory, activate } = standby({ stop() {}, drain() {} }, started)
    const handle = await factory.start(lifecycle)
    handle.quiesce?.()
    activate()
    await Bun.sleep(1)
    expect(started).toEqual([])
    await handle.stop('provider-switch')
    await handle.drain()
  })

  test('a job that runs is told', async () => {
    const started: string[] = []
    let told = 0
    const { factory, activate } = standby(
      { quiesce: () => void (told += 1), stop() {}, drain() {} },
      started,
    )
    const handle = await factory.start(lifecycle)
    activate()
    await Bun.sleep(1)
    expect(started).toEqual(['started'])
    handle.quiesce?.()
    expect(told).toBe(1)
    await handle.stop('provider-switch')
    await handle.drain()
  })
})
