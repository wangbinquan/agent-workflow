import { killStaleRunProcessTree } from '@/platform/execution/local/process'
import {
  createTaskPeriodicRounds,
  type TaskPeriodicRoundDependencies,
} from '../application/periodicRounds'
import type { TaskPeriodicRounds } from '../application/ports/periodicRounds'
import type { TaskBackgroundConfigurationQuery } from '../application/ports/taskBackgroundConfiguration'
import { reconcileDeadRunningRuns } from '../infrastructure/local/deadRunReconcile'

/** RFC-737: the rounds of the daemon's task jobs, over the configuration the daemon session selected. */
export function composeTaskPeriodicRounds(
  runtime: Pick<TaskPeriodicRoundDependencies, 'lifecycleRepair' | 'recovery'> & {
    readonly taskHasDriver: (taskId: string) => boolean
  },
  configuration: TaskBackgroundConfigurationQuery,
): TaskPeriodicRounds {
  return createTaskPeriodicRounds(
    {
      lifecycleRepair: runtime.lifecycleRepair,
      recovery: runtime.recovery,
      killChild: killStaleRunProcessTree,
      reconcileOrphans: (taskFailed) =>
        reconcileDeadRunningRuns({
          operations: runtime.recovery,
          taskHasDriver: runtime.taskHasDriver,
          graceMs: 60_000,
          taskFailed,
        }),
    },
    configuration,
  )
}
