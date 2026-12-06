// RFC-630 §3.2 / RFC-656 — the lifecycle alerts offered to run observation through the platform contract
// (`platform/contracts/processFacts.ts`). Task execution owns `lifecycle_alerts` (RFC-656 corrected the owner from
// system operations, which keeps the recovery events); run observation never reads the table.
//
// No viewer is taken: the rows carry task ids, and the reader keeps the ones it may show through the task facts'
// lineage. Nothing here classifies: rule and severity stay raw.

import { asc, count, desc, inArray, isNull } from 'drizzle-orm'

import {
  PROCESS_FACT_ID_BATCH,
  type ProcessAlertFacts,
  type ProcessAlertRow,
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

/** The alert half of `ProcessAlertFacts`; bootstrap adds system operations' recovery events. */
export function createProcessLifecycleAlertFacts(
  db: PersistenceDb,
): Pick<ProcessAlertFacts, 'alerts' | 'openAlerts'> {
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
  }
}
