// RFC-346 — compatibility adapter around the existing RFC-213 backup mechanism. RFC-715 (RFC-294 W9-E, first batch)
// removed its restore half: every restore is a restore operation (`application/restoreOperations.ts`). The backup half
// moves with the next W9-E batch (atomic, verified backup publication).

import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { DbClient } from '@/db/client'
import { createBackup } from '@/platform/persistence/sqlite/systemProviderBackup'
import type { AdminBackupCoordinatorPort } from '../application/ports/adminBackupCoordinator'
import { SCHEDULED_BACKUP_REQUEST } from '../domain/backup'

interface BackupResources {
  readonly db: DbClient
}

export interface LegacySystemOperationMechanisms {
  readonly createBackup: typeof createBackup
}

const DEFAULT_MECHANISMS: LegacySystemOperationMechanisms = { createBackup }

export interface LegacyPlatformBackupAdapter {
  readonly backup: AdminBackupCoordinatorPort
  /** RFC-426: the in-process scheduled snapshot (as before, without the backup preparation step). */
  scheduledBackup(): Promise<unknown>
}

export function createLegacyPlatformBackupAdapter(deps: {
  readonly contract: LogicalSchemaContract
  readonly backupResources: () => Promise<BackupResources> | BackupResources
  /** Source Control owns credential sealing and the credential-in-path safety
   * gate. Its closed public participant is bound by bootstrap; System
   * Operations never receives RepositoryWorkspaceStore. */
  readonly prepareBackup: () => Promise<void>
  readonly appHome: string
  readonly mechanisms?: Partial<LegacySystemOperationMechanisms>
}): LegacyPlatformBackupAdapter {
  const mechanisms: LegacySystemOperationMechanisms = {
    ...DEFAULT_MECHANISMS,
    ...deps.mechanisms,
  }
  const backup: AdminBackupCoordinatorPort = {
    async request(input) {
      const resources = await deps.backupResources()
      await deps.prepareBackup()
      return mechanisms.createBackup({
        contract: deps.contract,
        db: resources.db,
        includeWorktrees: input.includeWorktrees,
        kind: input.kind,
        appHome: deps.appHome,
      })
    },
  }
  const scheduledBackup = async (): Promise<unknown> =>
    mechanisms.createBackup({
      contract: deps.contract,
      db: (await deps.backupResources()).db,
      appHome: deps.appHome,
      ...SCHEDULED_BACKUP_REQUEST,
    })
  return Object.freeze({ backup: Object.freeze(backup), scheduledBackup })
}
