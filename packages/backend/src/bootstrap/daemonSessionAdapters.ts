// RFC-391 — all provider differences for the two neutral daemon graphs.
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import type { Config } from '@agent-workflow/shared'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { PostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import {
  requireDatabaseProviderRuntime,
  requireDatabaseConfig,
  type ResolvedDatabaseProviderRuntime,
} from '@/platform/persistence/databaseProviderRuntime'
import {
  DAEMON_PROVIDER_CORE_ADAPTERS,
  DAEMON_TASK_EXECUTION_ADAPTERS,
} from '@/bootstrap/daemonModules/adapters'
import type {
  DaemonProviderCoreAdapters,
  SelectedDaemonProviderCore,
} from '@/bootstrap/daemonModules/providerCore'
import type { DaemonTaskExecutionAdapters } from '@/bootstrap/daemonModules/taskExecution'
import type { DaemonApplicationInput } from './daemonApplication'
import { DAEMON_GENERATION } from '@/platform/execution/daemonGeneration'
import { fileSnapshotTrackerOf } from '@/platform/persistence/sessionTables'
import { openSqliteMaintenanceAdmissionStore } from '@/platform/persistence/sqlite/maintenanceAdmissionStore'
import { STAGED_RESTORES_ONLY } from '@/modules/system-operations/composition'
import { createMaintenanceRunStore } from '@/modules/system-operations/composition/maintenanceRunStore'
import type { createMaintenanceService } from '@/platform/background/maintenanceService'
import type { startMaintenanceWorkerSupervisor } from '@/platform/background/maintenanceWorkerSupervisor'
import type { StatisticsReadWorkerSource } from '@/modules/run-observability/composition/runObservation'
import { join } from 'node:path'
import { composeBackupArchiveMembers } from './backupArchiveMembers'
import { STATISTICS_READ_WORKER_ENTRY } from './statisticsReadWorkerPath'

type ApplicationProviders = {
  readonly sqlite: Pick<
    Extract<ResolvedDatabaseProviderRuntime, { provider: 'sqlite' }>,
    'provider' | 'telemetry'
  >
  readonly postgresql: Pick<
    Extract<ResolvedDatabaseProviderRuntime, { provider: 'postgresql' }>,
    'provider' | 'runtime' | 'telemetry'
  >
}
export type DaemonApplicationProvider<P extends DatabaseProvider> = ApplicationProviders[P]
type ApplicationDatabases = {
  readonly sqlite: DbClient
  readonly postgresql: PostgresqlDatabaseClient
}
export type DaemonApplicationDatabase<P extends DatabaseProvider> = ApplicationDatabases[P]
type MaintenanceOptions = Parameters<typeof createMaintenanceService>[0]
export interface DaemonSessionAdapter<P extends DatabaseProvider = DatabaseProvider> {
  open(
    provider: ResolvedDatabaseProviderRuntime,
    migrationsFolder: string,
  ): DaemonApplicationDatabase<P>
  core(input: DaemonApplicationInput<P>): DaemonProviderCoreAdapters<P>
  taskExecution(input: DaemonApplicationInput<P>): DaemonTaskExecutionAdapters<P>
  afterCore(core: SelectedDaemonProviderCore<P>): Promise<void>
  maintenance(input: {
    config: Config
    db: DaemonApplicationDatabase<P>
    dbPath: string
    migrationsFolder: string
    generationId: string
  }): Pick<MaintenanceOptions, 'provider' | 'fileSnapshotInFlight' | 'openAdmissionStore'> & {
    readonly databaseInit: (
      current: Config,
    ) => Parameters<typeof startMaintenanceWorkerSupervisor>[0]['databaseInit']
  }
  /** RFC-633 D6: SQLite read Worker connection settings; PostgreSQL returns null (reads over pool). */
  statisticsDatabase(input: DaemonApplicationInput<P>): StatisticsReadWorkerSource | null
  recoveryProofGeneration(provider: DaemonApplicationProvider<P>): string
}

export const DAEMON_SESSION_ADAPTERS: {
  readonly [P in DatabaseProvider]: DaemonSessionAdapter<P>
} = {
  sqlite: {
    open: (provider, migrationsFolder) =>
      requireDatabaseProviderRuntime(provider, 'sqlite').openClient({ migrationsFolder }),
    core: (input) =>
      DAEMON_PROVIDER_CORE_ADAPTERS.sqlite({
        contract: getLogicalSchemaContract(),
        schemaHistory: persistenceSchemaBinding.history,
        db: input.db,
        appHome: input.appHome,
        dbPath: input.dbPath ?? join(input.appHome, 'db.sqlite'),
        lockPath: input.lockPath,
        secretBox: input.secretBox,
        // RFC-717: the daemon runs the restore door of `POST /api/restore` — its skills check is the skills member.
        members: composeBackupArchiveMembers(),
      }),
    taskExecution: (input) => DAEMON_TASK_EXECUTION_ADAPTERS.sqlite({ db: input.db }),
    afterCore: async () => {},
    maintenance: ({ db, dbPath, migrationsFolder }) => ({
      provider: 'sqlite',
      // RFC-539: the checkpoint skips while a whole-file snapshot of the session's own database is in flight.
      fileSnapshotInFlight: fileSnapshotTrackerOf(db).inFlight,
      // RFC-665: the run store is system operations' (the owner of `maintenance_runs`); the platform opens the connection.
      openAdmissionStore: (current) =>
        openSqliteMaintenanceAdmissionStore(
          {
            dbPath,
            liveSchema: persistenceSchemaBinding,
            migrationsFolder,
            synchronous: current.sqliteSynchronous,
            pageCacheMib: current.sqlitePageCacheMib,
            mmapMib: current.sqliteMmapMib,
          },
          createMaintenanceRunStore,
        ),
      databaseInit: (current) => ({
        dbPath,
        migrationsFolder,
        sqlite: {
          synchronous: current.sqliteSynchronous,
          pageCacheMib: current.sqlitePageCacheMib,
          mmapMib: current.sqliteMmapMib,
          busyTimeoutMs: 50,
        },
      }),
    }),
    statisticsDatabase: (input) =>
      input.dbPath === undefined || input.dbPath === ':memory:'
        ? null
        : {
            workerEntry: STATISTICS_READ_WORKER_ENTRY,
            database: {
              path: input.dbPath,
              busyTimeoutMs: 5_000,
              pageCacheMib: input.config.sqlitePageCacheMib,
              mmapMib: input.config.sqliteMmapMib,
            },
          },
    recoveryProofGeneration: () => DAEMON_GENERATION,
  },
  postgresql: {
    open: (provider) => requireDatabaseProviderRuntime(provider, 'postgresql').openClient(),
    core: (input) =>
      DAEMON_PROVIDER_CORE_ADAPTERS.postgresql({
        contract: getLogicalSchemaContract(),
        schemaHistory: persistenceSchemaBinding.history,
        db: input.db,
        runtime: input.provider.runtime,
        databaseConfig: requireDatabaseConfig(input.config.database, 'postgresql'),
        backup: input.databaseBackup,
        restore: STAGED_RESTORES_ONLY,
        appHome: input.appHome,
        lockPath: input.lockPath,
        // RFC-717: the daemon runs the restore door of `POST /api/restore` — its skills check is the skills member.
        members: composeBackupArchiveMembers(),
      }),
    taskExecution: (input) =>
      DAEMON_TASK_EXECUTION_ADAPTERS.postgresql({ db: input.db, runtime: input.provider.runtime }),
    // RFC-715: no post-open restore — the boot's restore step runs before the database is prepared (research M8).
    afterCore: async () => {},
    maintenance: ({ config, db, generationId }) => ({
      provider: 'postgresql',
      fileSnapshotInFlight: () => false,
      openAdmissionStore: () => ({ store: createMaintenanceRunStore(db) }),
      databaseInit: () => ({
        provider: 'postgresql',
        generationId,
        database: requireDatabaseConfig(config.database, 'postgresql'),
      }),
    }),
    statisticsDatabase: () => null,
    recoveryProofGeneration: (provider) => provider.runtime.generationId,
  },
} satisfies { readonly [P in DatabaseProvider]: DaemonSessionAdapter<P> }
