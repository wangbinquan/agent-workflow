// RFC-737: one round of each periodic job this module gives the daemon. The daemon's lifecycle program owns their names,
// their cadence and the order they stop in; whether a round is due is decided here, from the configuration as it is at
// that moment. Until 2026-12 they were loops inside the provider background control (RFC-349, RFC-418).
import {
  findStalledRunningChildren,
  runHeartbeatKillOnce,
  type HeartbeatKillDeps,
} from './recovery/heartbeatKill'
import type { TaskPeriodicRounds, TaskRoundFailure } from './ports/periodicRounds'
import type {
  TaskBackgroundConfiguration,
  TaskBackgroundConfigurationQuery,
} from './ports/taskBackgroundConfiguration'
import type { TaskLifecycleAutoRepairCommand } from './ports/taskLifecycleAutoRepairCommand'
import type { TaskRecoveryOperations } from './ports/taskRecoveryOperations'

export interface TaskPeriodicRoundDependencies {
  readonly lifecycleRepair: TaskLifecycleAutoRepairCommand
  readonly recovery: TaskRecoveryOperations
  readonly killChild: HeartbeatKillDeps['killChild']
  /** Ends the runs that no driver and no process belong to any more. */
  readonly reconcileOrphans: (taskFailed: TaskRoundFailure) => Promise<unknown>
}

/** The off position yields no sweep at all, not a sweep that reads rows and spares them. */
const periodicReconcileIsOff = (configuredMs: number): boolean =>
  !Number.isFinite(configuredMs) || configuredMs <= 0

/**
 * Is a periodic sweep due right now?
 *
 * Split out because it is the whole reason the knob is hot-apply: the job that
 * calls this wakes on a fixed supervisory tick (DAEMON_CADENCE.orphanReconcileSupervisory)
 * and decides HERE whether this wake-up owes a sweep.  Deriving the sleep from
 * the cadence instead — what the loop did between RFC-349 and this fix — means a
 * change to the knob is only observed after the PREVIOUS cadence elapses, and
 * with the knob off that was ten minutes: turning periodic reconciliation on
 * looked exactly like a knob that needs a daemon restart.
 */
export function isPeriodicReconcileDue(input: {
  readonly configuredMs: number
  readonly lastReconcileAt: number
  readonly now: number
}): boolean {
  if (periodicReconcileIsOff(input.configuredMs)) return false
  return input.now - input.lastReconcileAt >= input.configuredMs
}

const breakerOf = (current: TaskBackgroundConfiguration) => ({
  maxPerWindow: current.maxAutoRecoveriesPerWindow,
  windowMs: current.autoRecoveryWindowMs,
})

export function createTaskPeriodicRounds(
  dependencies: TaskPeriodicRoundDependencies,
  configuration: TaskBackgroundConfigurationQuery,
): TaskPeriodicRounds {
  let lastReconcileAt: number | null = null
  return Object.freeze({
    async autoRepair() {
      const current = await configuration.read()
      const enabledRules = Object.entries(current.autoRepair ?? {})
        .filter(([, value]) => value === true)
        .map(([rule]) => rule)
      if (enabledRules.length === 0) return
      await dependencies.lifecycleRepair.run({ enabledRules, ...breakerOf(current) })
    },
    async heartbeatKill() {
      const current = await configuration.read()
      const occurredAt = Date.now()
      await runHeartbeatKillOnce({
        operations: dependencies.recovery,
        enabled: current.autoKillStalledChild === true,
        breaker: breakerOf(current),
        findStalledRuns: () =>
          findStalledRunningChildren(dependencies.recovery, current.heartbeatStallMs, occurredAt),
        killChild: dependencies.killChild,
      })
    },
    startReconcilePeriod() {
      lastReconcileAt ??= Date.now()
    },
    async orphanReconcile(taskFailed: TaskRoundFailure) {
      if (lastReconcileAt === null) return 'not-due'
      const now = Date.now()
      const { periodicOrphanReconcileMs: configuredMs } = await configuration.read()
      if (periodicReconcileIsOff(configuredMs)) return
      if (!isPeriodicReconcileDue({ configuredMs, lastReconcileAt, now })) return 'not-due'
      lastReconcileAt = now
      await dependencies.reconcileOrphans(taskFailed)
    },
  })
}
