import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'

/** One row of the maintenance queue, as it stands. */
export async function readMaintenanceRun(db: PersistenceDb, runId: string) {
  const { maintenanceRuns } = tablesOf(db)
  return (
    (await first(db.select().from(maintenanceRuns).where(eq(maintenanceRuns.id, runId)))) ?? null
  )
}
