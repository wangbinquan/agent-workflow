// RFC-633 §6 (design/RFC-633-observability-complete-live-statistics/design.md) — a test database
// whose statistics are complete: the history backfill reached the start of the retention period
// and every unit that had not ended was projected. That is what a daemon's first background
// round writes on an empty database; a test that composes the app without the background jobs
// seeds it, or every observation read would answer `observation-not-covered` (409).
import { PROJECTION_STATE_KEYS } from '@/modules/run-observability/application/projection/jobs'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'

export async function seedCompleteStatisticsCoverage(db: PersistenceDb, at = 0): Promise<void> {
  const { observationProjectionState: state } = tablesOf(db)
  await db
    .insert(state)
    .values([
      {
        key: PROJECTION_STATE_KEYS.backfill,
        valueJson: JSON.stringify({
          startedAt: at,
          task: null,
          taskDone: true,
          caseCursor: null,
          caseEdge: 0,
          caseDone: true,
          coveredFrom: 0,
        }),
        updatedAt: at,
      },
      { key: PROJECTION_STATE_KEYS.unfinishedProjected, valueJson: 'true', updatedAt: at },
    ])
    .onConflictDoNothing()
}
