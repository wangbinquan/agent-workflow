import { projectAdminBackupReceipt } from '../domain/backup'
import type { BackupListing } from './backupOperations'
import { operationRequestContextOf } from './operationRequest'
import { projectAdminRecoveryStatus } from '../domain/recovery'
import type { AdminBackupCoordinatorPort } from './ports/adminBackupCoordinator'
import type { AdminRestoreCoordinatorPort } from './ports/adminRestoreCoordinator'
import {
  backupResultViewSchema,
  cancelStagedRestoreResultSchema,
  localBackupCatalogViewSchema,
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

/** RFC-716: the standalone catalog view (`GET /api/backup/local`, `backup list --json`). */
export function projectLocalBackupCatalog(listing: BackupListing) {
  return localBackupCatalogViewSchema.parse({
    backups: listing.entries.map((entry) => ({
      name: entry.name,
      kind: entry.kind,
      state: entry.state,
      checked: entry.checked,
      restorable: entry.restorable,
      reason: entry.notRestorableReason ?? entry.reason,
      createdAt: entry.createdAt,
      sizeBytes: entry.sizeBytes,
      backupId: entry.backupId,
      archiveDigest: entry.archiveDigest,
      verifiedAt: entry.verifiedAt,
      provider: entry.provider,
    })),
    attempts: listing.attempts.map((attempt) => ({
      backupId: attempt.backupId,
      kind: attempt.kind,
      outcome: attempt.outcome,
      phase: attempt.phase,
      startedAt: attempt.startedAt,
      endedAt: attempt.endedAt,
      error: attempt.error,
    })),
    temporaries: listing.temporaries,
  })
}

export function createSystemOperationsApplication(deps: {
  readonly backup: AdminBackupCoordinatorPort
  readonly restore: AdminRestoreCoordinatorPort
  /** RFC-716: the local backup catalog (standalone; a hosted deployment lists its own catalog instead). */
  readonly localBackups?: { list(): BackupListing }
}): SystemOperationsApplication {
  const retire = deps.backup.catalog === undefined ? undefined : deps.backup.retire
  const commands: SystemOperationCommands = {
    // RFC-718: the hosted delete exists only beside the hosted catalog.
    ...(retire === undefined
      ? {}
      : ({
          deleteHostedBackup: {
            async execute(_context, input) {
              await retire(input.backupId)
              return { backupId: input.backupId, state: 'released' as const }
            },
          },
        } satisfies Pick<SystemOperationCommands, 'deleteHostedBackup'>)),
    requestBackup: {
      async execute(context, input) {
        // RFC-716: the command context (the request id) reaches the attempt record and the receipt.
        return backupResultViewSchema.parse(
          projectAdminBackupReceipt(
            await deps.backup.request(input, operationRequestContextOf(context, 'cli')),
          ),
        )
      },
    },
    stageRestore: {
      async execute(context, input) {
        // RFC-723: the request that accepts a restore is recorded in its journal (once, at acceptance).
        return stageRestoreResultSchema.parse(
          await deps.restore.stage(
            input.artifactRef,
            {
              noSafetyBackup: input.noSafetyBackup,
              noMigrate: input.noMigrate,
              skipIntegrityCheck: input.skipIntegrityCheck,
            },
            operationRequestContextOf(context, 'cli'),
          ),
        )
      },
    },
    cancelStagedRestore: {
      async execute() {
        return cancelStagedRestoreResultSchema.parse(await deps.restore.cancel())
      },
    },
    activateLocalRestore: {
      async execute(context, input) {
        return localRestoreActivationSchema.parse(
          await deps.restore.activateLocal(
            input.artifactRef,
            {
              noSafetyBackup: input.noSafetyBackup,
              noMigrate: input.noMigrate,
              skipIntegrityCheck: input.skipIntegrityCheck,
            },
            operationRequestContextOf(context, 'cli'),
          ),
        )
      },
    },
  }
  const localBackups = deps.localBackups
  const queries: SystemOperationQueries = {
    ...(deps.backup.catalog !== undefined || localBackups === undefined
      ? {}
      : ({
          localBackupCatalog: {
            execute: async () => projectLocalBackupCatalog(localBackups.list()),
          },
        } satisfies Pick<SystemOperationQueries, 'localBackupCatalog'>)),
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
