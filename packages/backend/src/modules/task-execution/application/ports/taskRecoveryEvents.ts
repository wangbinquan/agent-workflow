// RFC-665 (RFC-294 S17 batch 9) — the recovery audit log task execution writes and reads. System operations owns
// `recovery_events` and implements this port (`createRecoveryEventRows`); task execution owns the port (a consumer-owned
// SPI, the shape of RFC-658's `TaskActiveUserReadsFactory`) and binds it to the handle it holds: the audit append and the
// recovery history on its root handle, the archived rows on the archive's snapshot transaction. Bootstrap hands the
// factory over; what is recorded, when, and the best-effort handling stay here.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  RecordTaskRecoveryEventInput,
  TaskRecoveryEventRecord,
} from './taskRecoveryOperations'

export interface TaskRecoveryEventRows {
  /** One audit row, as given. */
  append(row: RecordTaskRecoveryEventInput): Promise<void>
  /** A task's newest rows first, at most `limit` (the task's recovery history). */
  listForTask(taskId: string, limit: number): Promise<readonly TaskRecoveryEventRecord[]>
  /** Every row of the given tasks, in the order the database returns them (the archive; it chunks the ids). */
  listForTasks(taskIds: readonly string[]): Promise<readonly TaskRecoveryEventRecord[]>
}

export type TaskRecoveryEventRowsFactory = (db: PersistenceDb) => TaskRecoveryEventRows
