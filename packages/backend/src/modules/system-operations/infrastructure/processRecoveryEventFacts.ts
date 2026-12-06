// RFC-630 §3.2 / RFC-656 — the recovery events offered to run observation through the platform contract
// (`platform/contracts/processFacts.ts`). System operations owns `recovery_events`; the lifecycle alerts moved to
// task execution with their table (RFC-656). Run observation never reads either table.
//
// No viewer is taken: the rows carry task ids, and the reader keeps the ones it may show through the task facts'
// lineage. Nothing here classifies: the kind stays raw.

import { asc, inArray } from 'drizzle-orm'

import {
  PROCESS_FACT_ID_BATCH,
  type ProcessAlertFacts,
  type ProcessRecoveryEventRow,
} from '@/platform/contracts/processFacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

function bounded(taskIds: readonly string[]): string[] {
  if (taskIds.length > PROCESS_FACT_ID_BATCH)
    throw new RangeError(`process fact id batch exceeds ${PROCESS_FACT_ID_BATCH}`)
  return [...new Set(taskIds)]
}

/** The recovery-event half of `ProcessAlertFacts`; bootstrap adds task execution's lifecycle alerts. */
export function createProcessRecoveryEventFacts(
  db: PersistenceDb,
): Pick<ProcessAlertFacts, 'recoveryEvents'> {
  return {
    async recoveryEvents(taskIds) {
      const ids = bounded(taskIds)
      if (ids.length === 0) return []
      const { recoveryEvents } = tablesOf(db)
      // `idx_recovery_events_task` (task_id, created_at).
      const rows = await db
        .select({
          id: recoveryEvents.id,
          taskId: recoveryEvents.taskId,
          nodeRunId: recoveryEvents.nodeRunId,
          kind: recoveryEvents.kind,
          actor: recoveryEvents.actor,
          reason: recoveryEvents.reason,
          createdAt: recoveryEvents.createdAt,
        })
        .from(recoveryEvents)
        .where(inArray(recoveryEvents.taskId, ids))
        .orderBy(asc(recoveryEvents.taskId), asc(recoveryEvents.createdAt), asc(recoveryEvents.id))
      // The id filter leaves no row without a task; the check only narrows the type.
      return rows.flatMap((row): ProcessRecoveryEventRow[] =>
        row.taskId === null
          ? []
          : [
              {
                id: row.id,
                taskId: row.taskId,
                nodeRunId: row.nodeRunId,
                kind: row.kind,
                actor: row.actor,
                reason: row.reason,
                at: Number(row.createdAt),
              },
            ],
      )
    },
  }
}
