// RFC-630 §3.2 — lifecycle alerts and recovery events offered to run observation through the platform contract
// (`platform/contracts/processFacts.ts`). System operations owns both tables; run observation never reads them.
//
// No viewer is taken: the rows carry task ids, and the reader keeps the ones it may show through the task facts'
// lineage. Nothing here classifies: rule, severity and kind stay raw.

import { asc, count, desc, inArray, isNull } from 'drizzle-orm'

import {
  PROCESS_FACT_ID_BATCH,
  type ProcessAlertFacts,
  type ProcessAlertRow,
  type ProcessRecoveryEventRow,
} from '@/platform/contracts/processFacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

function bounded(taskIds: readonly string[]): string[] {
  if (taskIds.length > PROCESS_FACT_ID_BATCH)
    throw new RangeError(`process fact id batch exceeds ${PROCESS_FACT_ID_BATCH}`)
  return [...new Set(taskIds)]
}

// Built per query: schema columns are provider projections and must not be captured at load time.
function alertFields(db: object) {
  const { lifecycleAlerts } = tablesOf(db)
  return {
    id: lifecycleAlerts.id,
    taskId: lifecycleAlerts.taskId,
    rule: lifecycleAlerts.rule,
    severity: lifecycleAlerts.severity,
    detectedAt: lifecycleAlerts.detectedAt,
    resolvedAt: lifecycleAlerts.resolvedAt,
  }
}

function alertRow(row: {
  readonly id: string
  readonly taskId: string
  readonly rule: string
  readonly severity: string
  readonly detectedAt: number
  readonly resolvedAt: number | null
}): ProcessAlertRow {
  return {
    id: row.id,
    taskId: row.taskId,
    rule: row.rule,
    severity: row.severity,
    detectedAt: Number(row.detectedAt),
    resolvedAt: row.resolvedAt === null ? null : Number(row.resolvedAt),
  }
}

export function createProcessAlertFacts(db: PersistenceDb): ProcessAlertFacts {
  return {
    async alerts(taskIds) {
      const ids = bounded(taskIds)
      if (ids.length === 0) return []
      const { lifecycleAlerts } = tablesOf(db)
      // `idx_lifecycle_alerts_task` (task_id, detected_at).
      const rows = await db
        .select(alertFields(db))
        .from(lifecycleAlerts)
        .where(inArray(lifecycleAlerts.taskId, ids))
        .orderBy(
          asc(lifecycleAlerts.taskId),
          asc(lifecycleAlerts.detectedAt),
          asc(lifecycleAlerts.id),
        )
      return rows.map(alertRow)
    },

    async openAlerts(limit) {
      const { lifecycleAlerts } = tablesOf(db)
      // `idx_lifecycle_alerts_open` (resolved_at, severity) narrows both reads to the unresolved alerts.
      const totals = await db
        .select({ total: count() })
        .from(lifecycleAlerts)
        .where(isNull(lifecycleAlerts.resolvedAt))
      const total = Number(totals[0]?.total ?? 0)
      // A negative limit would mean "no limit" to SQLite.
      const take = Math.max(0, Math.floor(limit))
      if (take === 0 || total === 0) return { rows: [], total }
      const rows = await db
        .select(alertFields(db))
        .from(lifecycleAlerts)
        .where(isNull(lifecycleAlerts.resolvedAt))
        .orderBy(desc(lifecycleAlerts.detectedAt), desc(lifecycleAlerts.id))
        .limit(take)
      return { rows: rows.map(alertRow), total }
    },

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
