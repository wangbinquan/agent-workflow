// RFC-524 — system-operations selections the compositions used to build when the caller left them out, and the
// pre-open recovery entry with its application use case, both moved here verbatim: production no longer calls them (the
// daemon stopped preparing pre-open recovery when RFC-395 II-b activated the epoch-2 schema; it prepares its database
// through the selected installation or the local file preparation). Tests exercise the local file effects through them.
// RFC-715: the local file pre-open recovery (`fileDatabasePreOpenRecovery.ts`) is gone — a staged restore is a restore
// operation the boot step drives before the installation is classified (`applyDueLocalRestoreOperation`) — so the
// pre-open entry below takes a selected port only, and its table now applies a staged restore for BOTH providers (the
// PostgreSQL "nothing to apply before opening" decision was research M8's root cause).
import type { DatabaseConfig } from '@agent-workflow/shared'
import type { DatabaseGenerationBootstrapCandidate } from '@/platform/persistence/generationValidation'
import { createFileDatabaseConfiguration } from '@/modules/system-operations/infrastructure/local/fileDatabaseConfiguration'
import {
  resolveDatabaseProviderRuntimeForRestore,
  type ResolvedDatabaseProviderRuntime,
} from '@/platform/persistence/databaseProviderRuntime'
import type { PostgresqlMigrationHistory } from '@/platform/persistence/postgresqlMigrationSequence'
import type { DatabaseProvider, LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import { Paths } from '@/platform/configuration/installationPaths'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'

/**
 * `composeLocalSystemOperations`'s former fallbacks, in their former order: the local config file's database
 * configuration (read now, as the composition read it), then the restore provider runtime over the standard paths.
 */
export function composeStandaloneLocalSystemOperationsSelection(contract: LogicalSchemaContract): {
  readonly databaseConfig: DatabaseConfig
  readonly providerRuntime: ResolvedDatabaseProviderRuntime
} {
  const databaseConfig = createFileDatabaseConfiguration(Paths.config).read()
  const providerRuntime = resolveDatabaseProviderRuntimeForRestore({
    liveSchema: persistenceSchemaBinding,
    config: databaseConfig,
    sqlitePath: Paths.db,
    generationPointerPath: Paths.databaseGenerationPointer,
    operationsRoot: Paths.databaseMigrationsDir,
    contract,
  })
  return { databaseConfig, providerRuntime }
}

/**
 * The former pre-open recovery port (`application/ports/databasePreOpenRecovery.ts`), moved here with RFC-715: its
 * production implementation (`fileDatabasePreOpenRecovery.ts`) was replaced by the restore operation's boot step, so
 * only these test-side sequencing helpers still use it.
 */
export interface DatabasePreOpenRecoveryPort<THistory> {
  readMigrationHistory(): THistory | Promise<THistory>
  readGeneration(input: {
    readonly contract: LogicalSchemaContract
    readonly history: THistory
  }): DatabaseGenerationBootstrapCandidate | Promise<DatabaseGenerationBootstrapCandidate>
  applyStagedRestore(): boolean | Promise<boolean>
}

export type DaemonDatabasePreOpenRecoveryPort =
  DatabasePreOpenRecoveryPort<PostgresqlMigrationHistory>

// The former application use case (`application/prepareDatabasePreOpenRecovery.ts`).
// RFC-359's exhaustive pre-open table, with the RFC-715 decision: both providers apply a staged restore before the
// database is prepared (a PostgreSQL staged restore used to run only after the boot had installed a fresh schema into
// its empty target, research M8).
const PRE_OPEN_STAGED_RESTORE = {
  sqlite: async <THistory>(effects: DatabasePreOpenRecoveryPort<THistory>): Promise<boolean> =>
    await effects.applyStagedRestore(),
  postgresql: async <THistory>(effects: DatabasePreOpenRecoveryPort<THistory>): Promise<boolean> =>
    await effects.applyStagedRestore(),
} satisfies Record<
  DatabaseProvider,
  <THistory>(effects: DatabasePreOpenRecoveryPort<THistory>) => Promise<boolean>
>

export interface PreparedDatabasePreOpenRecovery<THistory> {
  readonly history: THistory
  applyStagedRestore(): Promise<boolean>
}

/** Reading generation and applying restore remain two separate error boundaries. */
async function prepareSelectedDatabasePreOpenRecovery<THistory>(input: {
  readonly contract: LogicalSchemaContract
  readonly effects: DatabasePreOpenRecoveryPort<THistory>
}): Promise<PreparedDatabasePreOpenRecovery<THistory>> {
  const { effects } = input
  const history = await effects.readMigrationHistory()
  const generation = await effects.readGeneration({ contract: input.contract, history })
  const payload = generation.kind === 'current' ? generation.generation.payload : generation.payload
  return {
    history,
    applyStagedRestore: () => PRE_OPEN_STAGED_RESTORE[payload.provider](effects),
  }
}

/** Pre-open effects are selected before either history or generation is read. */
export async function prepareDatabasePreOpenRecovery<THistory>(input: {
  readonly contract: LogicalSchemaContract
  readonly migrationsFolder: string
  readonly recovery: DatabasePreOpenRecoveryPort<THistory>
}): Promise<PreparedDatabasePreOpenRecovery<THistory>> {
  return await prepareSelectedDatabasePreOpenRecovery({
    contract: input.contract,
    effects: input.recovery,
  })
}
