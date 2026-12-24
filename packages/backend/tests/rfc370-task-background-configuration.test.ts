import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-370: Task Execution's background awaits its selected settings: a start includes the pending read and the recovery
// it begins in every later pause and stop, and each periodic round goes by the settings as they are at that moment.
// The real provider persistence and TaskExecutionModule are used. RFC-737: when a round runs, and that it ends before
// the task drivers stop, is the daemon's lifecycle program's business (rfc737-task-round-jobs).
import { expect, test } from 'bun:test'
import { useScopedSpy } from './helpers/scopedSpy'
import { DEFAULT_CONFIG } from '@agent-workflow/shared'
import {
  TaskExecutionModule,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import { createTaskExecutionProviderBackground } from '@/modules/task-execution/application/providerBackground'
import { composeTaskPeriodicRounds } from '@/modules/task-execution/composition/periodicRounds'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import type { TaskLifecycleAutoRepairPolicy } from '@/modules/task-execution/application/ports/taskLifecycleAutoRepairCommand'
import { createIdentityAccessRuntime } from '@/modules/identity-access/composition'
import { createScheduledTaskRound } from '@/modules/integration/composition/scheduledTasks'
import { describeEachProvider } from './helpers/eachProvider'
import {
  scheduledTaskRuntime,
  taskExecutionResourceBinding,
} from './helpers/integrationTriggerResourceBinding'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'

const scopedSpies = useScopedSpy()

function barrier() {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  return { pending, release }
}

function fixture(db: PersistenceDb, resumeWait?: () => Promise<void>) {
  const module = new TaskExecutionModule('rfc370-background')
  const scheduled = scheduledTaskRuntime(db)
  const recovery = createTaskExecutionPersistence(db, {
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    collaborationReads: o2Ports(db).collaborationReads,
    activeUsers: o2Ports(db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(db).recoveryEvents,
  }).recoveryAdministration
  const identity = createIdentityAccessRuntime({
    db,
    runtimeTests: composeDisabledOwnerRuntimeTests(),
  })
  const calls = {
    resumed: [] as Array<{ readonly maxPerWindow: number; readonly windowMs: number }>,
    repaired: [] as TaskLifecycleAutoRepairPolicy[],
  }
  const control = createTaskExecutionProviderBackground({
    module,
    autoResume: {
      async run({ breaker }) {
        calls.resumed.push(breaker)
        await resumeWait?.()
        return { resumed: [], skipped: [] }
      },
    },
    // RFC-711: no driver attaches here, so the driver lifecycle's heartbeat table is always empty.
    driverLifecycle: { stop: () => undefined },
  })
  /** Every periodic round over the same settings: the task rounds, and the scheduled one of integration (RFC-438). */
  const roundsOver = (configuration: { read(): Promise<typeof DEFAULT_CONFIG> }) => ({
    ...composeTaskPeriodicRounds(
      {
        recovery,
        taskHasDriver: () => false,
        lifecycleRepair: {
          async run(policy) {
            calls.repaired.push(policy)
            return { repaired: [], skipped: [] }
          },
        },
      },
      configuration,
    ),
    scheduledTasks: createScheduledTaskRound({
      operations: scheduled.operations,
      identityAccess: {
        delegatedRequests: identity.delegatedRequests,
        integrationTriggerResources: scheduled.integrationTriggerResources,
        taskExecutionResources: taskExecutionResourceBinding(db),
      },
      buildLaunch: () => async () => {
        throw new Error('unexpected schedule launch')
      },
      configuration,
    }),
  })
  return { control, module, calls, recovery, scheduled, roundsOver }
}

describeEachProvider('RFC-370 Task background selected settings', (harness) => {
  test('startup waits for settings, recovery stays detached, and pause drains both', async () => {
    const readEntered = barrier(),
      readRelease = barrier(),
      resumeEntered = barrier(),
      resumeRelease = barrier()
    const { control, module, calls } = fixture(harness.db, async () => {
      resumeEntered.release()
      await resumeRelease.pending
    })
    let started = false,
      paused = false
    const current = { ...DEFAULT_CONFIG, autoResumeOnBoot: true, maxAutoRecoveriesPerWindow: 7 }
    const start = control
      .start({
        async read() {
          readEntered.release()
          await readRelease.pending
          return current
        },
      })
      .then(() => {
        started = true
      })
    try {
      await readEntered.pending
      expect(started).toBe(false)
      expect(calls.resumed).toEqual([])
      const pause = control.pause().then(() => {
        paused = true
      })
      await Promise.resolve()
      expect(paused).toBe(false)
      readRelease.release()
      await resumeEntered.pending
      await start
      expect(started).toBe(true)
      expect(paused).toBe(false)
      expect(calls.resumed).toEqual([{ maxPerWindow: 7, windowMs: current.autoRecoveryWindowMs }])
      resumeRelease.release()
      await pause
      expect(() => module.claimGate.enter()).toThrow()
      await control.resume()
      const permit = module.claimGate.enter()
      module.claimGate.leave(permit)
      expect(calls.resumed).toHaveLength(1)
    } finally {
      readRelease.release()
      resumeRelease.release()
      await start
      await control.stop()
    }
  })

  test('each round waits for the settings and goes by them as they are at that moment', async () => {
    const { calls, recovery, scheduled, roundsOver } = fixture(harness.db)
    const stalled = scopedSpies.spy(recovery, 'listStalledRunningChildren')
    const poll = scopedSpies.spy(scheduled.operations.persistence, 'pollAndClaim')
    let current = {
      ...DEFAULT_CONFIG,
      autoRepair: { selected: true },
      autoKillStalledChild: true,
      periodicOrphanReconcileMs: 0,
      scheduledTasksEnabled: true,
      maxAutoRecoveriesPerWindow: 7,
      heartbeatStallMs: 123_000,
    }
    const reconcile = scopedSpies.spy(recovery, 'listPeriodicReconcileCandidates')
    let readRelease = barrier()
    let readEntered = barrier()
    const rounds = roundsOver({
      async read() {
        readEntered.release()
        await readRelease.pending
        return current
      },
    })
    async function heldRound(round: () => Promise<void>, assertBefore: () => void) {
      readEntered = barrier()
      readRelease = barrier()
      let ended = false
      const pending = round().then(() => {
        ended = true
      })
      await readEntered.pending
      assertBefore()
      await Promise.resolve()
      expect(ended).toBe(false)
      readRelease.release()
      await pending
    }
    await heldRound(rounds.autoRepair, () => expect(calls.repaired).toEqual([]))
    expect(calls.repaired).toEqual([
      { enabledRules: ['selected'], maxPerWindow: 7, windowMs: current.autoRecoveryWindowMs },
    ])
    current = { ...current, autoRepair: { selected: false }, maxAutoRecoveriesPerWindow: 9 }
    await heldRound(rounds.autoRepair, () => expect(calls.repaired).toHaveLength(1))
    expect(calls.repaired).toHaveLength(1)
    await heldRound(rounds.heartbeatKill, () => expect(stalled).not.toHaveBeenCalled())
    expect(stalled).toHaveBeenCalledTimes(1)
    expect(stalled.mock.calls[0]?.[0].stallMs).toBe(123_000)
    rounds.startReconcilePeriod()
    await heldRound(rounds.orphanReconcile, () => expect(reconcile).not.toHaveBeenCalled())
    expect(reconcile).not.toHaveBeenCalled()
    // Switched on: due as soon as the configured time has passed, without a restart.
    current = { ...current, periodicOrphanReconcileMs: 1 }
    await Bun.sleep(2)
    await heldRound(rounds.orphanReconcile, () => expect(reconcile).not.toHaveBeenCalled())
    expect(reconcile).toHaveBeenCalledTimes(1)
    await heldRound(rounds.scheduledTasks, () => expect(poll).not.toHaveBeenCalled())
    expect(poll).toHaveBeenCalledTimes(1)
    current = { ...current, scheduledTasksEnabled: false }
    await heldRound(rounds.scheduledTasks, () => expect(poll).toHaveBeenCalledTimes(1))
    expect(poll).toHaveBeenCalledTimes(1)
  })

  test('settings that cannot be read fail the start, and nothing is recovered', async () => {
    const { control, calls } = fixture(harness.db)
    const failure = new Error('selected config unavailable')
    try {
      await expect(
        control.start({
          read: async () => {
            throw failure
          },
        }),
      ).rejects.toBe(failure)
      expect(calls.resumed).toEqual([])
      await control.awaitIdle()
    } finally {
      await control.stop()
    }
  })
})
