// RFC-739: what a start does about the archives and workspace reclamations an earlier daemon left half done. Each says in
// the log what it settled, and nothing when there was nothing to settle.
import type { Logger } from '@/platform/logging/logger'
import type {
  TaskArchiveMaintenanceCommand,
  TaskArchiveMaintenanceOptions,
} from '../ports/taskArchiveMaintenanceCommand'
import type { TaskWorkspacePruneCommand } from '../ports/taskWorkspacePrune'

export async function recoverTaskArchivesAtBoot(input: {
  readonly archive: Pick<TaskArchiveMaintenanceCommand, 'recover'>
  readonly directories: Pick<TaskArchiveMaintenanceOptions, 'archiveDir' | 'runsDir' | 'logsDir'>
  readonly log: Pick<Logger, 'info'>
}): Promise<void> {
  const receipt = await input.archive.recover(input.directories)
  if (receipt.promoted.length > 0 || receipt.discarded.length > 0)
    input.log.info('terminal task archive recovery', { ...receipt })
}

/** The start holds the single-instance lock and has reaped the orphans, so it takes over every claim, not only stale ones. */
export async function recoverTaskWorkspacesAtBoot(input: {
  readonly workspaces: Pick<TaskWorkspacePruneCommand, 'recover'>
  readonly log: Pick<Logger, 'info'>
}): Promise<void> {
  const receipt = await input.workspaces.recover({ activeTaskIds: [], webhookClaims: 'all' })
  if (receipt.completed > 0 || receipt.failed > 0 || receipt.healed > 0)
    input.log.info('terminal workspace maintenance recovery', { ...receipt })
}
