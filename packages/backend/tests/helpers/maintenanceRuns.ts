import {
  MaintenanceJobKeySchema,
  type FailingJob,
  type MaintenanceStatus,
} from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import type { HostedObjectMaintenanceReceipt } from '@/platform/content/hostedObjectPublications'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'

/** The maintenance jobs whose last run failed; the answer lists them among the daemon's other jobs (RFC-747). */
export function failedMaintenanceJobs(status: MaintenanceStatus): readonly FailingJob[] {
  return (status.failingJobs ?? []).filter(
    ({ job }) => MaintenanceJobKeySchema.safeParse(job).success,
  )
}

/** What a run over the hosted objects answers: nothing happened, except what the case says. */
export function hostedObjectReceipt(
  happened: Partial<HostedObjectMaintenanceReceipt>,
): HostedObjectMaintenanceReceipt {
  return {
    swept: 0,
    sweepFailures: 0,
    completed: 0,
    resolved: 0,
    released: 0,
    protected: 0,
    deferred: 0,
    failures: 0,
    purged: 0,
    ...happened,
  }
}

/** One row of the maintenance queue, as it stands. */
export async function readMaintenanceRun(db: PersistenceDb, runId: string) {
  const { maintenanceRuns } = tablesOf(db)
  return (
    (await first(db.select().from(maintenanceRuns).where(eq(maintenanceRuns.id, runId)))) ?? null
  )
}
