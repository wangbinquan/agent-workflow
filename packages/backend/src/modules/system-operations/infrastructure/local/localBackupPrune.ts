// RFC-399 B1: standalone backup-directory retention for the System Operations backupPrune job. RFC-346 keeps node:path
// out of SO application; composition injects this into the job handlers.
//
// RFC-716: one run = the sweep of stale temporaries, the one-time gunzip check of archives without a receipt (bounded per
// run) and the retention decision on the receipt catalog (`domain/backupOperation.ts`); a damaged archive is neither
// counted nor deleted.
import type { LocalBackupMaintenance } from '../../application/ports/maintenanceSystemOperations'
import { createLocalBackupOperations } from './localBackupOperations'

export async function pruneLocalBackups(
  input: Parameters<LocalBackupMaintenance['prune']>[0],
): ReturnType<LocalBackupMaintenance['prune']> {
  const result = await createLocalBackupOperations({ appHome: input.appHome }).prune({
    count: input.retentionCount,
    days: input.retentionDays,
    maxTotalBytes: input.maxTotalBytes,
    protectedKeepCount: input.protectedKeepCount,
  })
  return {
    deleted: result.deleted,
    kept: result.kept,
    excluded: result.excluded,
    checked: result.checked,
    swept: result.swept,
  }
}
