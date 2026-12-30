// RFC-715 — test drivers for the restore operation (in process). A cold restore, a staged one, the boot step and the
// administration verbs run through the same System Operations use cases the CLI and the daemon boot compose
// (`composeLocalRestoreOperations`), with the real owner participants (`composeRestoreDrivers`).
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { composeRestoreNormalization } from '@/bootstrap/restoreDrivers'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'
import type { DatabaseConfig } from '@agent-workflow/shared'
import { type LocalRestoreOperationsInput } from '@/modules/system-operations/composition/restoreOperations'
import { createLocalRestoreOperations as composeLocalRestoreOperations } from '@/modules/system-operations/infrastructure/local/localRestoreOperations'
import { admitUnpackedBackup } from '@/modules/system-operations/infrastructure/local/olderBackup'
import type {
  BackupArchiveMembers,
  RestoreNormalizationParticipant,
} from '@/modules/system-operations/composition/required-ports'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import type { RestoreOperation } from '@/modules/system-operations/domain/restoreOperation'

export interface RestoreForTestOptions {
  readonly appHome: string
  readonly schemaHistory?: SchemaHistoryRuntime
  readonly databaseConfig?: DatabaseConfig
  readonly normalization?: readonly RestoreNormalizationParticipant[]
  /** RFC-717: the archive members (default: the owners' participants, as bootstrap binds them). */
  readonly members?: BackupArchiveMembers
  readonly noSafetyBackup?: boolean
  readonly noMigrate?: boolean
  readonly skipIntegrityCheck?: boolean
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Test checkpoint (instance port); e.g. `failAt('restore-verify-counted')`. */
  readonly checkpoint?: (point: string) => Promise<void>
  /** PostgreSQL seams (server-less administration tests). */
  readonly inspectBackup?: LocalRestoreOperationsInput['inspectBackup']
  readonly preflightTarget?: LocalRestoreOperationsInput['preflightTarget']
}

/** A checkpoint that throws at the named points while `points` holds them. */
export function failAt(points: Set<string>) {
  return async (point: string) => {
    if (points.has(point)) throw new Error(`test failure injected at ${point}`)
  }
}

export function restoreOperationsForTest(options: RestoreForTestOptions) {
  return composeLocalRestoreOperations({
    appHome: options.appHome,
    contract: getLogicalSchemaContract(),
    schemaHistory: options.schemaHistory ?? persistenceSchemaBinding.history,
    databaseConfig: options.databaseConfig ?? ({ provider: 'sqlite' } as DatabaseConfig),
    liveSchema: persistenceSchemaBinding,
    normalization: options.normalization ?? composeRestoreNormalization(),
    members: options.members ?? composeBackupArchiveMembers(),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.checkpoint === undefined ? {} : { checkpoint: options.checkpoint }),
    ...(options.inspectBackup === undefined ? {} : { inspectBackup: options.inspectBackup }),
    ...(options.preflightTarget === undefined ? {} : { preflightTarget: options.preflightTarget }),
  })
}

const optionsOf = (options: RestoreForTestOptions) => ({
  noSafetyBackup: options.noSafetyBackup === true,
  noMigrate: options.noMigrate === true,
  skipIntegrityCheck: options.skipIntegrityCheck === true,
})

/** The RFC-213 result shape of a cold restore, over a restore operation. */
export function legacyResultOf(operation: RestoreOperation) {
  const staged = operation.payload.staged
  return {
    direction: staged?.direction ?? 'same',
    safetyBackupPath: staged?.safetyBackupPath ?? null,
    migrated: staged?.migrated ?? false,
    restored: {
      db: true,
      config: staged?.restoredConfig ?? false,
      skills: staged?.restoredSkills ?? false,
    },
    operation,
  }
}

/** A cold restore (`restore <tarball> --yes` without the CLI's lock and plan), driven to `verified`. */
export async function coldRestoreForTest(tarballPath: string, options: RestoreForTestOptions) {
  const outcome = await restoreOperationsForTest(options).request({
    artifactPath: tarballPath,
    mode: 'cold',
    options: optionsOf(options),
  })
  return { ...legacyResultOf(outcome.operation), outcome: outcome.kind }
}

/** A staged restore (`restore --stage` / `POST /api/restore`): accepted, applied by the next boot step. */
export async function stageRestoreForTest(tarballPath: string, options: RestoreForTestOptions) {
  return await restoreOperationsForTest(options).request({
    artifactPath: tarballPath,
    mode: 'staged',
    options: optionsOf(options),
  })
}

/** The boot's restore step (before the installation is classified and the database prepared). */
export async function applyDueRestoreForTest(options: RestoreForTestOptions) {
  return await restoreOperationsForTest(options).applyDue()
}

/**
 * RFC-717: the restore door's member payload check as the SQLite door binds it (`validateBackupForStage`'s
 * `checkPayload`) — the skills archive member over the extracted archive and its incoming database.
 */
export function doorPayloadCheck(
  options: {
    readonly skipIntegrityCheck?: boolean
    readonly refusal?: 'stage refused' | 'restore refused'
  } = {},
) {
  const skills = composeBackupArchiveMembers().skills
  return (extracted: string, incomingDb: string) =>
    skills.validate(
      extracted,
      { tableRows: null, rawDatabase: incomingDb },
      {
        skipIntegrityCheck: options.skipIntegrityCheck === true,
        refusal: options.refusal ?? 'stage refused',
      },
    )
}

/** RFC-749: the restore door's first check as the doors bind it (`admitArchive`): no backup from before the floor. */
export function doorArchiveAdmission(
  schemaHistory: SchemaHistoryRuntime = persistenceSchemaBinding.history,
) {
  return (extracted: string) =>
    admitUnpackedBackup(extracted, { contract: getLogicalSchemaContract(), schemaHistory })
}
