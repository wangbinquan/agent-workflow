// RFC-633 §7.2: a deletion takes the statistics of its tasks with it. The half of the statistics, for tests of a deletion that
// look at something else (its own test: `rfc633-task-deletion-statistics`).
import type { TaskDeletionObservationPort } from '@/modules/task-execution/application/ports/taskStatisticsProjection'

export const NO_DELETION_STATISTICS: TaskDeletionObservationPort = {
  deletedInTx: async () => undefined,
  afterDeletedCommit: () => undefined,
}
