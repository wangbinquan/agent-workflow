import { projectAdminBackupReceipt } from '../domain/backup'
import { projectAdminRecoveryStatus } from '../domain/recovery'
import type { AdminBackupCoordinatorPort } from './ports/adminBackupCoordinator'
import type { AdminRestoreCoordinatorPort } from './ports/adminRestoreCoordinator'
import {
  backupResultViewSchema,
  cancelStagedRestoreResultSchema,
  localRestoreActivationSchema,
  recoveryStatusViewSchema,
  restorePlanViewSchema,
  stageRestoreResultSchema,
} from './systemOperationContracts'
import type { SystemOperationCommands, SystemOperationQueries } from './systemOperationPorts'

export interface SystemOperationsApplication {
  readonly commands: SystemOperationCommands
  readonly queries: SystemOperationQueries
}

export function createSystemOperationsApplication(deps: {
  readonly backup: AdminBackupCoordinatorPort
  readonly restore: AdminRestoreCoordinatorPort
}): SystemOperationsApplication {
  const commands: SystemOperationCommands = {
    requestBackup: {
      async execute(_context, input) {
        return backupResultViewSchema.parse(
          projectAdminBackupReceipt(await deps.backup.request(input)),
        )
      },
    },
    stageRestore: {
      async execute(_context, input) {
        return stageRestoreResultSchema.parse(
          await deps.restore.stage(input.artifactRef, {
            noSafetyBackup: input.noSafetyBackup,
            noMigrate: input.noMigrate,
            skipIntegrityCheck: input.skipIntegrityCheck,
          }),
        )
      },
    },
    cancelStagedRestore: {
      async execute() {
        return cancelStagedRestoreResultSchema.parse(await deps.restore.cancel())
      },
    },
    activateLocalRestore: {
      async execute(_context, input) {
        return localRestoreActivationSchema.parse(
          await deps.restore.activateLocal(input.artifactRef, {
            noSafetyBackup: input.noSafetyBackup,
            noMigrate: input.noMigrate,
            skipIntegrityCheck: input.skipIntegrityCheck,
          }),
        )
      },
    },
  }
  const queries: SystemOperationQueries = {
    ...(deps.backup.catalog === undefined
      ? {}
      : ({
          hostedBackupCatalog: { execute: () => deps.backup.catalog!.list() },
          verifyHostedBackup: {
            execute: (_context, input) => deps.backup.catalog!.verify(input.backupId),
          },
        } satisfies Pick<SystemOperationQueries, 'hostedBackupCatalog' | 'verifyHostedBackup'>)),
    planLocalRestore: {
      async execute(_context, input) {
        return restorePlanViewSchema.parse(
          await deps.restore.plan(input.artifactRef, {
            skipIntegrityCheck: input.skipIntegrityCheck,
          }),
        )
      },
    },
    getRecoveryStatus: {
      async execute() {
        return recoveryStatusViewSchema.parse(
          projectAdminRecoveryStatus(await deps.restore.status()),
        )
      },
    },
  }
  return Object.freeze({
    commands: Object.freeze(commands),
    queries: Object.freeze(queries),
  })
}
