import type { AdminBackupReceipt } from '../../domain/backup'
import type { OperationRequestContext } from '../../domain/operationRequest'
import type { HostedBackupCatalog, HostedBackupVerification } from '@agent-workflow/shared'

export interface HostedBackupCatalogQueries {
  list(): Promise<HostedBackupCatalog>
  verify(backupId: string): Promise<HostedBackupVerification>
}

export interface AdminBackupCoordinatorPort {
  readonly catalog?: HostedBackupCatalogQueries
  /** RFC-718: hosted only (beside `catalog`) — delete a completed backup that is not the active restore source. */
  readonly retire?: (backupId: string) => Promise<void>
  request(
    input: Readonly<{ includeWorktrees: boolean; kind?: 'manual' | 'scheduled' }>,
    /** RFC-716: who asked (the command's request id is recorded in the attempt and the receipt). */
    context?: OperationRequestContext,
  ): Promise<AdminBackupReceipt>
}
