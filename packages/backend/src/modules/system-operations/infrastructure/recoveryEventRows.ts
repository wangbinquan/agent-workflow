// RFC-665 (RFC-294 S17 batch 9) — system operations owns `recovery_events`; task execution's recovery actors, idle-timeout
// reaper, recovery history and task archive used to run these statements on the table themselves
// (task-execution → system-operations is not an offered edge). The statements moved here verbatim; task execution
// declares the port (`application/ports/taskRecoveryEvents.ts`) and binds it to the handle it holds — its root handle for
// the audit append and the history read, the archive's snapshot transaction for the archived rows — so every statement
// still runs where it ran. Bootstrap hands this factory over (`crossContextClosure.ts`, the daemon root's idle timeout).
import { desc, eq, inArray } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { queryRows } from '@/platform/persistence/queryHelpers'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'

type RecoveryEventRow = PersistenceTables['recoveryEvents']['$inferSelect']
type RecoveryEventInsert = PersistenceTables['recoveryEvents']['$inferInsert']

export interface RecoveryEventRows {
  /** One audit row, as given (the fenced single-row insert of the handle). */
  append(row: RecoveryEventInsert): Promise<void>
  /** A task's newest rows first, at most `limit`. */
  listForTask(taskId: string, limit: number): Promise<readonly RecoveryEventRow[]>
  /** Every row of the given tasks, in the order the database returns them (one IN list; the caller chunks). */
  listForTasks(taskIds: readonly string[]): Promise<readonly RecoveryEventRow[]>
}

export function createRecoveryEventRows(db: PersistenceDb): RecoveryEventRows {
  return Object.freeze({
    async append(row: RecoveryEventInsert): Promise<void> {
      const { recoveryEvents } = tablesOf(db)
      await insertOne(db, recoveryEvents, row)
    },

    async listForTask(taskId: string, limit: number): Promise<readonly RecoveryEventRow[]> {
      const { recoveryEvents } = tablesOf(db)
      return queryRows(
        db
          .select()
          .from(recoveryEvents)
          .where(eq(recoveryEvents.taskId, taskId))
          .orderBy(desc(recoveryEvents.createdAt))
          .limit(limit),
      )
    },

    async listForTasks(taskIds: readonly string[]): Promise<readonly RecoveryEventRow[]> {
      const { recoveryEvents } = tablesOf(db)
      return await db
        .select()
        .from(recoveryEvents)
        .where(inArray(recoveryEvents.taskId, [...taskIds]))
    },
  })
}
