// RFC-418 / RFC-737: Task Execution's provider-session control and its periodic rounds reach everything outside the
// application through ports. These cases drive both with fake ports: a round calls what it is bound to with the
// configured arguments, a switched-off round calls nothing, the control starts once and refuses to start again, and its
// terminal stop drains the task drivers before it ends their heartbeats. When the rounds run is the daemon's lifecycle
// program's business (rfc737-task-round-jobs); the real persistence is behind them in rfc370-task-background-configuration.
import { noTaskFails } from './helpers/jobOutcomes'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  DAEMON_SHUTDOWN_ABORT_REASON,
  PROVIDER_SESSION_CLOSE_ABORT_REASON,
  PROVIDER_SESSION_PAUSE_ABORT_REASON,
} from '@agent-workflow/shared'
import { createTaskPeriodicRounds } from '@/modules/task-execution/application/periodicRounds'
import { composeTaskPeriodicRounds } from '@/modules/task-execution/composition/periodicRounds'
import { createTaskExecutionProviderBackground } from '@/modules/task-execution/application/providerBackground'
import type { ProviderBackgroundControl } from '@/modules/task-execution/application/ports/providerBackground'
import type { TaskBackgroundConfiguration } from '@/modules/task-execution/application/ports/taskBackgroundConfiguration'
import { useScopedSpy } from './helpers/scopedSpy'

const scopedSpies = useScopedSpy()
const controls: ProviderBackgroundControl[] = []
afterEach(async () => {
  for (const control of controls.splice(0)) await control.stop()
})

const enabled: TaskBackgroundConfiguration = {
  autoRepair: { 'stuck-running': true, 'other-rule': false } as never,
  maxAutoRecoveriesPerWindow: 3,
  autoRecoveryWindowMs: 1_000,
  autoKillStalledChild: true,
  heartbeatStallMs: 500,
  periodicOrphanReconcileMs: 60_000,
  autoResumeOnBoot: true,
}

const disabled: TaskBackgroundConfiguration = {
  ...enabled,
  autoRepair: {} as never,
  autoKillStalledChild: false,
  periodicOrphanReconcileMs: 0,
  autoResumeOnBoot: false,
}

const first = (calls: unknown[][], name: string) => calls.find((call) => call[0] === name)

describe('periodic rounds', () => {
  function roundsOver(read: () => TaskBackgroundConfiguration) {
    const calls: unknown[][] = []
    const rounds = createTaskPeriodicRounds(
      {
        lifecycleRepair: {
          run: async (policy) => {
            calls.push(['lifecycleRepair', policy])
            return { repaired: [], skipped: [] }
          },
        },
        recovery: {
          listStalledRunningChildren: async (input: unknown) => {
            calls.push(['listStalledRunningChildren', input])
            return []
          },
        } as never,
        killChild: async () => {
          throw new Error('no child is stalled')
        },
        reconcileOrphans: async () => void calls.push(['reconcileOrphans']),
      },
      { read },
    )
    return { rounds, calls }
  }

  test('a round calls what it is bound to with the configured arguments', async () => {
    const { rounds, calls } = roundsOver(() => enabled)
    await rounds.autoRepair()
    await rounds.heartbeatKill()
    expect(first(calls, 'lifecycleRepair')).toEqual([
      'lifecycleRepair',
      { enabledRules: ['stuck-running'], maxPerWindow: 3, windowMs: 1_000 },
    ])
    expect(first(calls, 'listStalledRunningChildren')![1]).toMatchObject({ stallMs: 500 })
  })

  test('a switched-off round calls nothing', async () => {
    const now = scopedSpies.spy(Date, 'now')
    now.mockReturnValue(1_000_000)
    const { rounds, calls } = roundsOver(() => disabled)
    rounds.startReconcilePeriod()
    now.mockReturnValue(1_000_000 + 24 * 60 * 60 * 1_000)
    await rounds.autoRepair()
    await rounds.heartbeatKill()
    // Switched off is not "not due": what the job failed at before is no longer its business (RFC-747).
    expect(await rounds.orphanReconcile(noTaskFails)).toBeUndefined()
    expect(calls).toEqual([])
  })

  test('the reconciliation runs once per period, counted from the first start of its job', async () => {
    const now = scopedSpies.spy(Date, 'now')
    const at = (ms: number) => now.mockReturnValue(1_000_000 + ms)
    let current = enabled
    const { rounds, calls } = roundsOver(() => current)
    at(0)
    // Nothing is due before the period has begun.
    expect(await rounds.orphanReconcile(noTaskFails)).toBe('not-due')
    rounds.startReconcilePeriod()
    at(59_999)
    expect(await rounds.orphanReconcile(noTaskFails)).toBe('not-due')
    expect(calls).toEqual([])
    // The job starts again after a refused database switch: the period goes on, it does not begin anew.
    rounds.startReconcilePeriod()
    at(60_000)
    expect(await rounds.orphanReconcile(noTaskFails)).toBeUndefined()
    expect(calls).toHaveLength(1)
    at(119_999)
    expect(await rounds.orphanReconcile(noTaskFails)).toBe('not-due')
    expect(calls).toHaveLength(1)
    // Off, then on again long after the last one: due at the very next round.
    current = disabled
    at(600_000)
    await rounds.orphanReconcile(noTaskFails)
    expect(calls).toHaveLength(1)
    current = enabled
    await rounds.orphanReconcile(noTaskFails)
    expect(calls).toHaveLength(2)
  })
})

test('the reconciliation leaves a run alone for its first minute, and a task that has a driver', async () => {
  const now = scopedSpies.spy(Date, 'now')
  now.mockReturnValue(1_000_000)
  const calls: unknown[][] = []
  const run = { id: 'run-1', nodeId: 'n', status: 'running', pid: null, spawnBinaryPath: null }
  const rounds = composeTaskPeriodicRounds(
    {
      lifecycleRepair: { run: async () => ({ repaired: [], skipped: [] }) },
      recovery: {
        listPeriodicReconcileCandidates: async (before: number) => {
          calls.push(['candidates started before', before])
          return ['driven', 'left behind'].map((taskId) => ({ ...run, taskId, startedAt: 1 }))
        },
        loadPeriodicReconcileSnapshot: async (taskId: string) => {
          calls.push(['judged', taskId])
          return null
        },
      } as never,
      taskHasDriver: (taskId) => taskId === 'driven',
    },
    { read: () => enabled },
  )
  rounds.startReconcilePeriod()
  now.mockReturnValue(1_060_000)
  const failed: string[] = []
  await rounds.orphanReconcile((taskId) => void failed.push(taskId))
  expect(calls).toEqual([
    ['candidates started before', 1_000_000],
    ['judged', 'left behind'],
  ])
  // Without its workflow snapshot the task cannot be judged, and shows as running for ever: it is named (RFC-747).
  expect(failed).toEqual(['left behind'])
})

describe('provider-session control', () => {
  function control(resumeWait?: () => Promise<void>) {
    const calls: unknown[][] = []
    const tickets = [{ token: { taskId: 'task-1' } }]
    const background = createTaskExecutionProviderBackground({
      module: {
        pause: async (reason: string) => {
          calls.push(['pause', reason])
          return tickets
        },
        resume: () => void calls.push(['resume']),
        dispose: async (reason: string) => {
          calls.push(['dispose', reason])
          return tickets
        },
        awaitIdle: async () => undefined,
        runtimeRegistry: {
          awaitStopped: async (ticket: { token: { taskId: string } }) =>
            void calls.push(['awaitStopped', ticket.token.taskId]),
        },
      },
      autoResume: {
        run: async (input) => {
          calls.push(['autoResume', input])
          await resumeWait?.()
          calls.push(['autoResumed'])
          return { resumed: [], skipped: [] }
        },
        resumeRecovered: async () => {},
      },
      driverLifecycle: { stop: () => void calls.push(['heartbeatsStop']) },
    })
    controls.push(background)
    return { background, calls, names: () => calls.map(([name]) => name) }
  }

  test('the start goes on with interrupted tasks when the settings say so', async () => {
    const on = control()
    await on.background.start({ read: () => enabled })
    await on.background.awaitIdle()
    expect(first(on.calls, 'autoResume')).toEqual([
      'autoResume',
      { breaker: { maxPerWindow: 3, windowMs: 1_000 } },
    ])
    const off = control()
    await off.background.start({ read: () => disabled })
    await off.background.awaitIdle()
    expect(off.calls).toEqual([])
  })

  test('it starts once, and not at all after a terminal stop', async () => {
    const { background } = control()
    await background.start({ read: () => disabled })
    await expect(background.start({ read: () => disabled })).rejects.toThrow(
      'task-execution-provider-background-already-started',
    )
    const stoppedFirst = control().background
    await stoppedFirst.stop()
    await expect(stoppedFirst.start({ read: () => disabled })).rejects.toThrow(
      'task-execution-provider-background-stopped',
    )
    await expect(stoppedFirst.resume()).rejects.toThrow(
      'task-execution-provider-background-stopped',
    )
  })

  test('a switch waits for the work of the start before the drivers stop; a shutdown tells the drivers first', async () => {
    for (const reason of ['provider-switch', 'daemon-shutdown'] as const) {
      const release = Promise.withResolvers<void>()
      const { background, names, calls } = control(() => release.promise)
      await background.start({ read: () => enabled })
      const pause = background.pause(reason)
      await Bun.sleep(1)
      expect(names()).toEqual(
        reason === 'provider-switch' ? ['autoResume'] : ['autoResume', 'pause'],
      )
      release.resolve()
      await pause
      expect(names()).toEqual(
        reason === 'provider-switch'
          ? ['autoResume', 'autoResumed', 'pause', 'awaitStopped']
          : ['autoResume', 'pause', 'autoResumed', 'awaitStopped'],
      )
      expect(first(calls, 'pause')).toEqual([
        'pause',
        reason === 'provider-switch'
          ? PROVIDER_SESSION_PAUSE_ABORT_REASON
          : DAEMON_SHUTDOWN_ABORT_REASON,
      ])
      await background.resume()
      expect(names().at(-1)).toBe('resume')
    }
  })

  test('the terminal stop and close drain the drivers, then end their heartbeats', async () => {
    const stopped = control()
    await stopped.background.stop()
    expect(stopped.calls).toEqual([
      ['dispose', PROVIDER_SESSION_CLOSE_ABORT_REASON],
      ['awaitStopped', 'task-1'],
      ['heartbeatsStop'],
    ])
    const closed = control()
    expect(await closed.background.close('daemon-lost-execution')).toEqual(['task-1'])
    expect(closed.calls).toEqual([
      ['dispose', 'daemon-lost-execution'],
      ['awaitStopped', 'task-1'],
      ['heartbeatsStop'],
    ])
  })
})
