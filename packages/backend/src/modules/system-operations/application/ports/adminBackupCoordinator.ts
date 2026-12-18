import type { AdminBackupReceipt } from '../../domain/backup'
import type { BackupRequestContext } from '../../domain/backupOperation'
import type { HostedBackupCatalog, HostedBackupVerification } from '@agent-workflow/shared'

export interface HostedBackupCatalogQueries {
  list(): Promise<HostedBackupCatalog>
  verify(backupId: string): Promise<HostedBackupVerification>
}

export interface AdminBackupCoordinatorPort {
  readonly catalog?: HostedBackupCatalogQueries
  request(
    input: Readonly<{ includeWorktrees: boolean; kind?: 'manual' | 'scheduled' }>,
    /** RFC-716: who asked (the command's request id is recorded in the attempt and the receipt). */
    context?: BackupRequestContext,
  ): Promise<AdminBackupReceipt>
}
