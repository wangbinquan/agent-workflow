import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
// RFC-395 II-b package O3: the legacy enforcer tests receive production facts/audit/cancellation ports.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeResourceLimitOperations } from '@/bootstrap/resourceLimits'
import { enforceLimits as enforceLimitsWithPorts } from '@/modules/task-execution/application/resourceLimitEnforcement'
import type { TaskRoundFailureNews } from '@/modules/task-execution/application/ports/periodicRounds'
import { noTaskFails } from './jobOutcomes'
import { composeTaskCancellation } from './taskCancellation'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'

export function enforceLimits(
  db: PersistenceDb,
  now?: number,
  /** Runs between the scan and the cancel of a task over its limit: where a test lands a competing write. */
  beforeCancel: (taskId: string) => Promise<void> = async () => {},
  taskFailed: TaskRoundFailureNews = noTaskFails,
) {
  return enforceLimitsWithPorts(
    composeResourceLimitOperations({
      processFactChanges: NO_PROCESS_FACT_CHANGES,
      db,
      cancelTask: async (taskId, reason) => {
        await beforeCancel(taskId)
        return await composeTaskCancellation(
          db,
          epoch2RuntimeTestPorts(db).historyRestrictions,
          composeHumanGateOpenParticipantFactory(),
        ).cancel(taskId, {
          kind: 'resource-reaped',
          ...reason,
        })
      },
    }),
    taskFailed,
    now,
  )
}
