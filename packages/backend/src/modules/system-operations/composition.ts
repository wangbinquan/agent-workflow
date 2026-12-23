import { selectedDatabaseConfiguration } from '@/platform/persistence/databaseProviderRuntime'
import type { RestoreArtifactVerifier } from './infrastructure/local/restoreArtifactVerification'
import {
  prepareFileDatabaseProviderForBoot,
  type FileDatabaseBootPreparation,
  type PreparedFileDatabase,
} from './infrastructure/local/fileDatabaseProviderBoot'
import type {
  DaemonStartupLease,
  DaemonStartupLeasePort,
} from './application/ports/daemonStartupLease'
import {
  acquireDaemonStartupLease,
  readDaemonStartupRecoveryAuthority,
  runDaemonStartupWithLease,
} from './application/daemonStartupLease'
import {
  createNativeDaemonStartupLease,
  type NativeDaemonStartupLeaseOptions,
} from './infrastructure/local/nativeDaemonStartupLease'

export type { DaemonStartupLease, DaemonStartupLeasePort }
export { readDaemonStartupRecoveryAuthority, runDaemonStartupWithLease }

/**
 * The daemon's startup lease: the native lock file. RFC-428: no deployment selects another provider, so the
 * `selected` branch left with the deployment selection slot; the acquisition protocol itself is
 * `acquireDaemonStartupLease`.
 */
export function composeDaemonStartupLease(input: {
  readonly local: () => NativeDaemonStartupLeaseOptions
}): Promise<DaemonStartupLease> {
  return acquireDaemonStartupLease(createNativeDaemonStartupLease(input.local()))
}

import type { DaemonHostLifecyclePort } from './application/ports/daemonHostLifecycle'
import {
  runDaemonHostApplication,
  type DaemonHostApplicationOptions,
} from './application/daemonHostApplication'

/** Bootstrap joins selected host effects with neutral listener/application lifetimes. */
export function composeDaemonHostApplication(
  input: Omit<DaemonHostApplicationOptions, 'host'> & {
    readonly host: DaemonHostLifecyclePort
  },
): Readonly<{ run(): Promise<never> }> {
  return Object.freeze({ run: () => runDaemonHostApplication(input) })
}

import type { ExecutionAuthorityPort } from './application/ports/executionAuthority'
import { executionStatusOf } from './application/executionStatus'
import { createLocalExecutionAuthority } from './infrastructure/local/localExecutionAuthority'

export { executionStatusOf }

/** A standalone daemon owns its execution; a hosted root selects its platform adapter instead. */
export function composeLocalExecutionAuthority(): ExecutionAuthorityPort {
  return createLocalExecutionAuthority()
}

import type { ApplicationConfigurationQueries } from './public/queries'
// RFC-370: bootstrap-only settings composition; the application has no paths.
import { createApplicationConfiguration } from './application/applicationConfiguration'
import type {
  ApplicationConfigurationDependencies,
  ApplicationConfigurationPersistencePort,
} from './application/ports/applicationConfiguration'
import { createFileApplicationConfiguration } from './infrastructure/local/fileApplicationConfiguration'
import type { ConfigAppliedListeners } from '@/platform/configuration/configAppliedListeners'
import { configureLogger } from '@/platform/logging/logger'

// RFC-346 — bootstrap-only System Operations composition.

import type { DatabaseConfig } from '@agent-workflow/shared'
import { join } from 'node:path'
import type { DatabaseConfigurationPort } from './application/ports/databaseConfiguration'
import type { DatabaseInstallationPort } from './application/ports/databaseInstallation'
import { prepareDatabaseInstallation } from './application/prepareDatabaseInstallation'
import { requireSchemaPlanForContract } from './application/schemaPlanAdmission'
import { releaseArtifactAfterStageRestore } from './application/stageRestoreArtifactRelease'

import type { SecretBox } from '@/platform/contracts/secretBox'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import type { RepositoryBackupPreparation } from './application/ports/repositoryBackupPreparation'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import {
  type ResolvedDatabaseProviderRuntime,
  requireDatabaseConfig,
  requireDatabaseProviderRuntime,
} from '@/platform/persistence/databaseProviderRuntime'
import {
  type DatabaseProvider,
  type LogicalSchemaContract,
} from '@/platform/persistence/schemaContract'
import type { SchemaHistoryRuntime } from '@/platform/persistence/schema/history/runtime'
import {
  buildPostgresqlSchemaPlan,
  type PostgresqlSchemaPlan,
} from '@/platform/persistence/schema/postgresqlPlan'
import { Paths } from '@/platform/configuration/installationPaths'
import {
  createSystemOperationsApplication,
  type SystemOperationsApplication,
} from './application/systemOperations'
import type { AdminBackupCoordinatorPort } from './application/ports/adminBackupCoordinator'
import type { AdminRestoreCoordinatorPort } from './application/ports/adminRestoreCoordinator'
import { createLocalBackupCoordinator, type BackupOperations } from './application/backupOperations'
import { createLocalBackupOperations } from './infrastructure/local/localBackupOperations'
import { createSqliteBackupSnapshot } from './infrastructure/local/sqliteBackupSnapshot'
import { createRestoreOperationCoordinator } from './infrastructure/local/restoreOperationCoordinator'
import {
  composeLocalRestoreOperationCommands,
  composeLocalRestorePlanner,
  lazyLocalRestoreOperations,
  withRestoreArtifactVerifier,
  type LocalRestoreOperationCommands,
  type LocalRestoreOperationsInput,
} from './composition/restoreOperations'
import type { RestoreNormalizationParticipant } from './application/ports/restoreNormalization'
import type { BackupArchiveMembers } from './application/ports/backupArchiveMembers'
import type { RuntimeSchemaBinding } from '@/platform/persistence/schema/tables'

import { createPostgresqlAdminBackupCoordinator } from './infrastructure/postgresqlAdminBackupCoordinator'

/**
 * RFC-432: a deployment's PostgreSQL backup coordinator, built from the session's own runtime, client and backup
 * preparation. The standalone selection is the local coordinator itself; a hosted one returns its platform backup.
 */
export type PostgresqlBackupCoordinatorFactory = typeof createPostgresqlAdminBackupCoordinator
export { createPostgresqlAdminBackupCoordinator }
import { SCHEDULED_BACKUP_REQUEST } from './domain/backup'
import { SCHEDULED_REQUEST_CONTEXT } from './domain/operationRequest'
import {
  createLiveRestoreStageInputCodec,
  createRestoreArtifactIngress,
  type RestoreArtifactIngressHandle,
  type RestoreArtifactRegistry,
} from './infrastructure/restoreArtifactIngress'
import type {
  ActivateLocalRestoreCommand,
  RequestBackupCommand,
  StageRestoreCommand,
} from './public/commands'
import { type SystemOperationDescriptors } from './application/operationDescriptors'
import type { PlanLocalRestoreQuery } from './public/queries'
import type { LocalSystemOperationContext, RestoreArtifactRef } from './public/types'
import type { MaintenanceSystemOperations } from './application/ports/maintenanceSystemOperations'
import { createSystemOperationsMaintenanceJobHandlers as createSystemJobHandlers } from './application/maintenanceJobs'
import { pruneLocalBackups } from './infrastructure/local/localBackupPrune'
import { createSystemOperationDescriptors } from './application/operationDescriptors'
import type { SystemOperationCommands } from './application/systemOperationPorts'

export { readDatabaseSchemaUpgradeGeneration } from './infrastructure/databaseMigrationCoordinator'
export {
  createDatabaseMigrationDaemonAdmission,
  type DatabaseMigrationDaemonAdmission,
  type DatabaseMigrationDaemonAdmissionLiveState,
} from './infrastructure/databaseMigrationDaemonAdmission'
export { createProviderSessionHttpAdmission } from './infrastructure/providerSessionHttpAdmission'

/** Boot/manual-command preparation; the returned provider owns the prepared mechanism. */
export interface SelectedDatabaseBootPreparation<TPrepared> {
  readonly config: DatabaseConfig
  readonly contract: LogicalSchemaContract
  readonly configuration: DatabaseConfigurationPort
  readonly installation: DatabaseInstallationPort<TPrepared>
}

export function prepareDatabaseProviderForBoot<TPrepared>(
  input: SelectedDatabaseBootPreparation<TPrepared>,
): Promise<TPrepared>
export function prepareDatabaseProviderForBoot(
  input: FileDatabaseBootPreparation,
): Promise<PreparedFileDatabase>
export async function prepareDatabaseProviderForBoot<TPrepared>(
  input: SelectedDatabaseBootPreparation<TPrepared> | FileDatabaseBootPreparation,
): Promise<TPrepared | PreparedFileDatabase> {
  if ('installation' in input) {
    return await prepareDatabaseInstallation({
      config: input.config,
      contract: input.contract,
      configuration: input.configuration,
      effects: input.installation,
    })
  }
  return await prepareFileDatabaseProviderForBoot(input)
}

export interface SystemOperationsModule {
  readonly application: SystemOperationsApplication
  readonly operations: SystemOperationDescriptors
  readonly artifacts: RestoreArtifactIngressHandle
  /** Bootstrap-only authority for unattended local maintenance commands. */
  readonly localContext: LocalSystemOperationContext
  /**
   * RFC-426: bootstrap-only — this deployment's scheduled backup. The deployment's backup choice is already the
   * module's coordinator, so the daemon's backup ticker calls this and nothing else.
   */
  scheduledBackup(): Promise<unknown>
}

export interface SystemOperationsRecoveryAdapter {
  readonly backup: AdminBackupCoordinatorPort
  readonly restore: AdminRestoreCoordinatorPort
  /** RFC-426: the provider's scheduled backup (`SCHEDULED_BACKUP_REQUEST`). */
  scheduledBackup(): Promise<unknown>
  /** RFC-716: the local backup catalog (listed when the backup has no hosted catalog). */
  readonly localBackups?: Pick<BackupOperations, 'list'>
}

/** RFC-715: the PostgreSQL daemon has no post-open restore hook any more (the boot step runs before preparation). */
export type PostgresqlSystemOperationsModule = SystemOperationsModule

function bindRepositoryBackupPreparation(
  participant: RepositoryBackupPreparation,
): () => Promise<void> {
  return async () => {
    await participant.prepare({ blockOnCredentialedPath: true })
  }
}

/**
 * RFC-715: the restore half of a standalone installation — every physical restore is one restore operation; the
 * plan stays the provider's read-only inspection.
 */
function composeRestoreCoordinator(input: {
  readonly provider: DatabaseProvider
  readonly artifacts: RestoreArtifactRegistry
  readonly lockPath: string
  readonly operations: LocalRestoreOperationsInput
}) {
  const operations = withRestoreArtifactVerifier(input.operations)
  const resolve = lazyLocalRestoreOperations(operations)
  return {
    resolve,
    coordinator: createRestoreOperationCoordinator({
      operations: resolve,
      plan: composeLocalRestorePlanner({
        appHome: input.operations.appHome,
        provider: input.provider,
        contract: input.operations.contract,
        schemaHistory: input.operations.schemaHistory,
        databaseConfig: input.operations.databaseConfig,
        env: input.operations.env,
        artifactVerifier: operations.artifactVerifier,
        duplicateOf: (artifactPath) => resolve().duplicateOf(artifactPath),
        operationIdFor: (artifactPath) => resolve().operationIdFor(artifactPath),
      }),
      artifacts: input.artifacts,
      appHome: input.operations.appHome,
      lockPath: input.lockPath,
    }),
  }
}

export function composeSystemOperations(deps: {
  readonly contract: LogicalSchemaContract
  /** RFC-549: the binary's schema history, from bootstrap. */
  readonly schemaHistory: SchemaHistoryRuntime
  readonly db: DbClient
  readonly secretBox: SecretBox | undefined
  /** Bootstrap-bound Source Control backup preparation participant. */
  readonly repositoryBackupPreparation: RepositoryBackupPreparation
  /**
   * RFC-717: the archive members (bootstrap binds the owners' participants) — the backup's members and the restore
   * door's skills payload check (`POST /api/restore`).
   */
  readonly members: BackupArchiveMembers
  readonly appHome?: string
  readonly dbPath?: string
  readonly lockPath?: string
}): SystemOperationsModule {
  const appHome = deps.appHome ?? Paths.root
  const artifacts = createRestoreArtifactIngress({
    uploadRoot: join(appHome, '.restore-upload'),
  })
  // RFC-716: the SQLite backup use case (the legacy platform adapter is gone); the scheduled backup keeps skipping the
  // manual path's preparation participant (RFC-426).
  const backups = createLocalBackupOperations({
    appHome,
    snapshot: () =>
      createSqliteBackupSnapshot({
        appHome,
        contract: deps.contract,
        db: deps.db,
        members: deps.members,
      }),
    prepare: bindRepositoryBackupPreparation(deps.repositoryBackupPreparation),
  })
  const backup = createLocalBackupCoordinator(backups, { scheduledPreparation: false })
  // A running daemon only accepts (stages), lists and cancels restores; it never drives one (no participants).
  const { coordinator } = composeRestoreCoordinator({
    provider: 'sqlite',
    artifacts,
    lockPath: deps.lockPath ?? join(appHome, '.daemon.lock'),
    operations: {
      appHome,
      contract: deps.contract,
      schemaHistory: deps.schemaHistory,
      databaseConfig: { provider: 'sqlite' } as DatabaseConfig,
      liveSchema: null,
      normalization: [],
      members: deps.members,
    },
  })
  return composeSystemOperationsWithArtifacts({
    artifacts,
    adapter: {
      backup: backup.backup,
      restore: coordinator,
      scheduledBackup: backup.scheduledBackup,
      localBackups: backups,
    },
  })
}

/** Provider-aware bootstrap entrypoint. The selected provider owns physical
 * backup/restore mechanics; System Operations keeps transport/application
 * descriptors and restore-artifact ingress unchanged. */
export function composeSystemOperationsWithRecoveryAdapter(deps: {
  readonly adapter: SystemOperationsRecoveryAdapter
  readonly appHome?: string
}): SystemOperationsModule {
  const appHome = deps.appHome ?? Paths.root
  const artifacts = createRestoreArtifactIngress({
    uploadRoot: join(appHome, '.restore-upload'),
  })
  return composeSystemOperationsWithArtifacts({ artifacts, adapter: deps.adapter })
}

/** Compose the full PostgreSQL administration surface against the already
 * verified target runtime. No SQLite handle or fallback enters this path. */
export function composePostgresqlSystemOperations(deps: {
  readonly headContract: LogicalSchemaContract
  /** RFC-549: the binary's schema history, from bootstrap. */
  readonly schemaHistory: SchemaHistoryRuntime
  readonly runtime: PostgresqlDatabaseRuntime
  /**
   * RFC-359 W9：备份 / 还原要读的 workflow 与 worktree 行没有 provider 差异，走中立
   * 客户端（RFC-717: read by their owners' archive members）。runtime 仍然只负责真正按引擎分叉的那一半
   * ——逻辑快照 / 逻辑还原目标与 advisory lock。
   */
  readonly db: PersistenceDb
  /** RFC-432: the deployment's backup coordinator factory; other callers get the local coordinator. */
  readonly backup?: PostgresqlBackupCoordinatorFactory
  readonly databaseConfig: Extract<DatabaseConfig, { provider: 'postgresql' }>
  readonly repositoryBackupPreparation: RepositoryBackupPreparation
  readonly appHome?: string
  readonly lockPath?: string
  readonly contract: LogicalSchemaContract
  readonly plan?: PostgresqlSchemaPlan
  /** RFC-715: only an assembly that drives restores passes these (the CLI); the daemon stages and lists. */
  readonly liveSchema?: RuntimeSchemaBinding
  readonly restoreNormalization?: readonly RestoreNormalizationParticipant[]
  /**
   * RFC-717: the archive members (bootstrap binds the owners' participants) — the backup's members and the restore
   * door's skills payload check (`POST /api/restore`), also in the daemon.
   */
  readonly members: BackupArchiveMembers
}): PostgresqlSystemOperationsModule {
  const appHome = deps.appHome ?? Paths.root
  const contract = deps.contract
  const plan =
    deps.plan ?? buildPostgresqlSchemaPlan(contract, { schemaHistory: deps.schemaHistory })
  requireSchemaPlanForContract(plan, contract)
  const artifacts = createRestoreArtifactIngress({
    uploadRoot: join(appHome, '.restore-upload'),
  })
  // A running daemon only accepts (stages), lists and cancels restores; the boot step drives them before preparation.
  const { coordinator: restore } = composeRestoreCoordinator({
    provider: 'postgresql',
    artifacts,
    lockPath: deps.lockPath ?? join(appHome, '.daemon.lock'),
    operations: {
      appHome,
      contract,
      schemaHistory: deps.schemaHistory,
      databaseConfig: deps.databaseConfig,
      liveSchema: deps.liveSchema ?? null,
      normalization: deps.restoreNormalization ?? [],
      members: deps.members,
    },
  })
  // RFC-370 / RFC-426: the hosted platform backup when the deployment selects one, otherwise the local PostgreSQL
  // backup — manual and scheduled backups alike.
  const backup = (deps.backup ?? createPostgresqlAdminBackupCoordinator)({
    headContract: deps.headContract,
    schemaHistory: deps.schemaHistory,
    contract,
    runtime: deps.runtime,
    db: deps.db,
    members: deps.members,
    appHome,
    prepare: bindRepositoryBackupPreparation(deps.repositoryBackupPreparation),
  })
  return composeSystemOperationsWithArtifacts({
    artifacts,
    adapter: {
      backup,
      restore,
      scheduledBackup: () => backup.request(SCHEDULED_BACKUP_REQUEST, SCHEDULED_REQUEST_CONTEXT),
      localBackups: createLocalBackupOperations({ appHome }),
    },
  })
}

export interface LocalSystemOperations {
  readonly context: LocalSystemOperationContext
  readonly requestBackup: RequestBackupCommand
  readonly planLocalRestore: PlanLocalRestoreQuery
  readonly stageRestore: StageRestoreCommand
  readonly activateLocalRestore: ActivateLocalRestoreCommand
  /** RFC-715: `restore status | resume | rollback | cancel` (resume / rollback take the daemon lock). */
  readonly restoreOperations: LocalRestoreOperationCommands
  prepareRestoreArtifact(path: string): Promise<RestoreArtifactRef>
  releaseRestoreArtifact(ref: RestoreArtifactRef): void
  shutdown(): Promise<void>
}

/**
 * 一个 provider 的本地系统运维装配：交出 `module` 与 `prepareRestoreArtifact` 两件东西。
 *
 * RFC-359 AC-10 第十波：这两支原来是 `composeLocalSystemOperations` 体内的一个
 * `if (provider.provider === 'postgresql') … else …`。它是账本开账时归的「**组合根装配**」
 * 那一堆——「装配期按 provider 选一次实现」本该只发生一次，而这里就是那一次，所以处方不是
 * 「把答案声明进 traits」，也不是在原地查表判品牌，而是**把两套装配各自收成一个组合根**、
 * 由一张按 `DatabaseProvider` 穷举的表选一次。
 *
 * 两支的形状本来就不同、也不该被抹平：外部服务器侧一次装好；本地库文件侧是**惰性**装配
 * （`resolveDatabase()` / `resolveRestoreMigrations()` 到用时才开库、才解析迁移目录），
 * 因为 `doctor` / `restore` 这类路径可能在库还不存在时就调到它。
 */
interface LocalSystemOperationsComposeInput {
  readonly provider: ResolvedDatabaseProviderRuntime
  readonly databaseConfig: DatabaseConfig
  readonly appHome: string
  readonly contract: LogicalSchemaContract
  readonly schemaHistory: SchemaHistoryRuntime
  readonly repositoryBackupPreparationFactory: (db: PersistenceDb) => RepositoryBackupPreparation
  readonly repositoryBackupPreparation?: RepositoryBackupPreparation | undefined
  readonly restore: LocalRestoreDrivers
}

/** RFC-715: what an assembly that drives restores (the CLI, the boot step) binds — owners and the live schema. */
export interface LocalRestoreDrivers {
  readonly liveSchema: RuntimeSchemaBinding
  readonly normalization: readonly RestoreNormalizationParticipant[]
  /** RFC-717: the archive members (the owners' participants) every backup and restore of the assembly uses. */
  readonly members: BackupArchiveMembers
  /** RFC-716: the restore door's verifier the command already used (the CLI classification). */
  readonly artifactVerifier?: RestoreArtifactVerifier
}

interface ComposedLocalSystemOperations {
  readonly module: SystemOperationsModule
  readonly prepareRestoreArtifact: (path: string) => Promise<RestoreArtifactRef>
  readonly restoreOperations: LocalRestoreOperationCommands
}

function composePostgresqlLocalSystemOperations({
  provider,
  databaseConfig,
  appHome,
  contract,
  schemaHistory,
  repositoryBackupPreparation: injectedBackupPreparation,
  repositoryBackupPreparationFactory,
  restore,
}: LocalSystemOperationsComposeInput): ComposedLocalSystemOperations {
  // RFC-359 AC-10：「运行时选了这一支、配置也必须是这一支」的收窄，与紧挨着的
  // `requireDatabaseProviderRuntime` 同一层、同一个名字家族（§5fd 把它从 `cli/start.ts`
  // 的手写版搬进 `platform/persistence/`）。这里是它的第二个消费者。
  const postgresqlConfig = requireDatabaseConfig(
    selectedDatabaseConfiguration(databaseConfig, provider.generation),
    'postgresql',
  )
  const runtime = requireDatabaseProviderRuntime(provider, 'postgresql')
  const database = runtime.openClient()
  const repositoryBackupPreparation =
    injectedBackupPreparation ?? repositoryBackupPreparationFactory(database)
  const module = composePostgresqlSystemOperations({
    headContract: contract,
    schemaHistory,
    runtime: runtime.runtime,
    db: database,
    databaseConfig: postgresqlConfig,
    repositoryBackupPreparation,
    appHome,
    lockPath: Paths.lock,
    contract,
    liveSchema: restore.liveSchema,
    restoreNormalization: restore.normalization,
    members: restore.members,
  })
  const prepareRestoreArtifact = async (path: string) => module.artifacts.ingestLocalPath(path)
  const restoreOperations = composeLocalRestoreOperationCommands(
    lazyLocalRestoreOperations({
      appHome,
      contract,
      schemaHistory,
      databaseConfig: postgresqlConfig,
      liveSchema: restore.liveSchema,
      normalization: restore.normalization,
      members: restore.members,
      artifactVerifier: restore.artifactVerifier,
    }),
    Paths.lock,
  )
  return { module, prepareRestoreArtifact, restoreOperations }
}

function composeSqliteLocalSystemOperations({
  contract,
  schemaHistory,
  provider,
  appHome,
  databaseConfig,
  repositoryBackupPreparation: injectedBackupPreparation,
  repositoryBackupPreparationFactory,
  restore,
}: LocalSystemOperationsComposeInput): ComposedLocalSystemOperations {
  const artifacts = createRestoreArtifactIngress({
    uploadRoot: join(appHome, '.restore-upload'),
  })
  let database: DbClient | null = null
  let composedBackupPreparation: RepositoryBackupPreparation | null = null
  const sqliteRuntime = requireDatabaseProviderRuntime(provider, 'sqlite')
  const resolveDatabase = async (): Promise<DbClient> =>
    (database ??= sqliteRuntime.openClient({
      migrationsFolder: '',
    }))
  const resolveBackupPreparation = async (): Promise<RepositoryBackupPreparation> => {
    if (composedBackupPreparation !== null) return composedBackupPreparation
    composedBackupPreparation = repositoryBackupPreparationFactory(await resolveDatabase())
    return composedBackupPreparation
  }
  const repositoryBackupPreparation =
    injectedBackupPreparation ??
    Object.freeze({
      async prepare(input: Parameters<RepositoryBackupPreparation['prepare']>[0]) {
        return (await resolveBackupPreparation()).prepare(input)
      },
    })
  // RFC-716: the database opens on the first backup (a restore plan or doctor never opens it).
  const backups = createLocalBackupOperations({
    appHome,
    snapshot: async () =>
      createSqliteBackupSnapshot({
        appHome,
        contract,
        db: await resolveDatabase(),
        members: restore.members,
      }),
    prepare: bindRepositoryBackupPreparation(repositoryBackupPreparation),
  })
  const backup = createLocalBackupCoordinator(backups, { scheduledPreparation: false })
  const { coordinator, resolve } = composeRestoreCoordinator({
    provider: 'sqlite',
    artifacts,
    lockPath: Paths.lock,
    operations: {
      appHome,
      contract,
      schemaHistory,
      databaseConfig,
      liveSchema: restore.liveSchema,
      normalization: restore.normalization,
      members: restore.members,
      artifactVerifier: restore.artifactVerifier,
    },
  })
  const module = composeSystemOperationsWithArtifacts({
    artifacts,
    adapter: {
      backup: backup.backup,
      restore: coordinator,
      scheduledBackup: backup.scheduledBackup,
      localBackups: backups,
    },
  })
  const prepareRestoreArtifact = async (path: string) => module.artifacts.ingestLocalPath(path)
  return {
    module,
    prepareRestoreArtifact,
    restoreOperations: composeLocalRestoreOperationCommands(resolve, Paths.lock),
  }
}

/** 按 provider 查表；表按 `DatabaseProvider` 穷举，少一个 provider 就编译不过。 */
const LOCAL_SYSTEM_OPERATIONS_COMPOSERS = {
  postgresql: composePostgresqlLocalSystemOperations,
  sqlite: composeSqliteLocalSystemOperations,
} satisfies Record<
  DatabaseProvider,
  (input: LocalSystemOperationsComposeInput) => ComposedLocalSystemOperations
>

export function composeLocalSystemOperations(deps: {
  readonly repositoryBackupPreparationFactory: (db: PersistenceDb) => RepositoryBackupPreparation
  readonly contract: LogicalSchemaContract
  /** RFC-549: the binary's schema history, from bootstrap. */
  readonly schemaHistory: SchemaHistoryRuntime
  readonly repositoryBackupPreparation?: RepositoryBackupPreparation
  /** RFC-524: the caller reads it (the command roots read the local config file). */
  readonly databaseConfig: DatabaseConfig
  /** RFC-524: the provider runtime the caller resolved. */
  readonly providerRuntime: ResolvedDatabaseProviderRuntime
  /** RFC-715: the restore drivers (owner participants and the live schema). */
  readonly restore: LocalRestoreDrivers
}): LocalSystemOperations {
  const appHome = Paths.root
  const databaseConfig = deps.databaseConfig
  const contract = deps.contract
  const provider = deps.providerRuntime
  const { module, prepareRestoreArtifact, restoreOperations } = LOCAL_SYSTEM_OPERATIONS_COMPOSERS[
    provider.provider
  ]({
    provider,
    databaseConfig,
    appHome,
    contract,
    schemaHistory: deps.schemaHistory,
    repositoryBackupPreparation: deps.repositoryBackupPreparation,
    repositoryBackupPreparationFactory: deps.repositoryBackupPreparationFactory,
    restore: deps.restore,
  })
  const context = Object.freeze({}) as LocalSystemOperationContext

  const localOperations: LocalSystemOperations = {
    context,
    requestBackup: module.application.commands.requestBackup,
    planLocalRestore: module.application.queries.planLocalRestore,
    stageRestore: module.application.commands.stageRestore,
    activateLocalRestore: module.application.commands.activateLocalRestore,
    restoreOperations,
    prepareRestoreArtifact,
    releaseRestoreArtifact(ref) {
      module.artifacts.release(ref)
    },
    shutdown: () => provider.close(),
  }
  return Object.freeze(localOperations)
}

function composeSystemOperationsWithArtifacts(deps: {
  readonly artifacts: RestoreArtifactRegistry
  readonly adapter: SystemOperationsRecoveryAdapter
}): SystemOperationsModule {
  const application = createSystemOperationsApplication(deps.adapter)
  const httpCommands: SystemOperationCommands = Object.freeze({
    ...application.commands,
    stageRestore: releaseArtifactAfterStageRestore(
      application.commands.stageRestore,
      deps.artifacts,
    ),
  })
  return Object.freeze({
    application,
    operations: createSystemOperationDescriptors({
      commands: httpCommands,
      queries: application.queries,
      stageRestoreInput: createLiveRestoreStageInputCodec(deps.artifacts),
    }),
    artifacts: deps.artifacts,
    localContext: Object.freeze({}) as LocalSystemOperationContext,
    scheduledBackup: () => deps.adapter.scheduledBackup(),
  })
}

export function composeApplicationConfiguration(deps: ApplicationConfigurationDependencies) {
  return createApplicationConfiguration(deps)
}

export function composeFileApplicationConfiguration(
  input: Omit<Parameters<typeof composeApplicationConfiguration>[0], 'persistence' | 'applied'> & {
    readonly configPath: string
    /** RFC-536: the listeners saving notifies (the caller's own set). */
    readonly listeners: Pick<ConfigAppliedListeners, 'notify'>
  },
) {
  const { configPath, listeners, ...deps } = input
  const persistence: ApplicationConfigurationPersistencePort =
    createFileApplicationConfiguration(configPath)
  return composeApplicationConfiguration({
    ...deps,
    persistence,
    applied: {
      notify: (config) => listeners.notify(config),
      setLogLevel: (level) => configureLogger({ level }),
    },
  })
}

/** Standalone configuration reads retain the file adapter's live-read semantics. */
export function composeFileApplicationConfigurationQueries(
  configPath: string,
): ApplicationConfigurationQueries {
  const persistence = createFileApplicationConfiguration(configPath)
  return Object.freeze({ read: () => persistence.load() })
}

export { createResourceLimitAudit } from './infrastructure/resourceLimitAudit'

/**
 * RFC-715: the boot's restore step (daemon lock held, before the installation is classified and the database is
 * prepared — both providers): apply a staged restore, resume an interrupted one, finish a cleanup, or refuse to start
 * while a restore that already replaced live state is not verified.
 */
export async function applyDueLocalRestoreOperation(
  input: Omit<LocalRestoreOperationsInput, 'appHome'> & { readonly appHome?: string },
): Promise<string> {
  return lazyLocalRestoreOperations({ ...input, appHome: input.appHome ?? Paths.root })().applyDue()
}

/** RFC-715: every open physical recovery operation (restore, provider move, epoch switch) of a standalone home. */
export { createFilePhysicalOperationsView as composeFilePhysicalOperationsView } from './infrastructure/local/filePhysicalOperationsView'

export { composeMaintenanceSystemOperations } from './infrastructure/maintenanceSystemOperations'

// RFC-399 B1: bootstrap's maintenance job table takes these handlers via composition; the
// standalone backup-directory fallback is local infrastructure injected here.
export type { MaintenanceSystemOperations } from './application/ports/maintenanceSystemOperations'
export function createSystemOperationsMaintenanceJobHandlers(
  system: MaintenanceSystemOperations,
): ReturnType<typeof createSystemJobHandlers> {
  return createSystemJobHandlers(system, { prune: pruneLocalBackups })
}

// RFC-518: the CrewStation / task-image adapters live in infrastructure/crewstation; bootstrap takes them here.
export { verifyCrewStationDatabaseRestore } from './infrastructure/crewstation/crewstationDatabaseRestore'

// RFC-716: the local backups of a standalone home — the use cases without a live database (CLI `backup list|verify`,
// the daemon's start sweep), the restore door's archive check and the recovery candidates the guidance prints.
export {
  createLocalBackupOperations as composeLocalBackupOperations,
  sweepBackupTemporariesAtStart,
} from './infrastructure/local/localBackupOperations'
export {
  createRestoreArtifactVerifier,
  type RestoreArtifactVerifier,
} from './infrastructure/local/restoreArtifactVerification'
export { recoveryCandidateLines as localRecoveryCandidates } from './infrastructure/local/backupGuidance'
export { projectLocalBackupCatalog } from './application/systemOperations'
