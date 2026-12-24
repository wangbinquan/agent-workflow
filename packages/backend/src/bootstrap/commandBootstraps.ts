// RFC-427: the CLI commands' dependency assembly, moved verbatim from `main.ts` — the entry root only parses arguments,
// selects the deployment and dispatches. `bootstrap/` never imports `cli/` (RFC-393), so the CLI handler types
// (`UserCommandIdentityHandle`, `PackageCommandBootstrap`) are checked structurally where `main.ts` hands these results
// to the handlers.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { composeRestoreDrivers } from './restoreDrivers'
import { composeRepositoryBackupPreparation } from './repositoryBackupPreparation'
import { createLocalDoctorDiagnosticsFactory } from './doctorDiagnostics'
import { createLocalRuntimeContent } from './contentRuntime'
import { readActiveEpochInstallation } from '@/modules/system-operations/composition/epochInstallation'
import { createCodeHistoryIndexCommands } from '@/modules/development-automation/composition/codeHistoryQueries'
import { getLogicalSchemaContract, persistenceSchemaBinding } from './persistenceSchema'
import { unhandledDatabaseProvider } from '@/platform/persistence/databaseProviders'
import {
  resolveDatabaseProviderRuntime,
  resolveDatabaseProviderRuntimeForRestore,
} from '@/platform/persistence/databaseProviderRuntime'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import { createSecretBox } from '@/platform/crypto/secretBox'
import { loadConfig } from '@/platform/configuration/fileConfiguration'
import {
  composeDoctorApplication,
  formatDoctor,
} from '@/modules/system-operations/composition/doctorDiagnostics'
import { composeFileCliConfiguration } from '@/modules/system-operations/composition/cliConfiguration'
import { createFileDaemonRuntimeQueries } from '@/modules/system-operations/composition/daemonHostLifecycle'
import { composeLegacyAssetMigrationReport } from '@/modules/development-automation/composition/migrationReport'
import {
  composeLocalBackupOperations,
  composeLocalSystemOperations,
  createRestoreArtifactVerifier,
  prepareDatabaseProviderForBoot,
  projectLocalBackupCatalog,
  type RestoreArtifactVerifier,
} from '@/modules/system-operations/composition'
import { composeLocalDatabaseMigrationOperations } from '@/modules/system-operations/composition/databaseMigration'
import {
  createAuthRuntimeFor,
  createIdentityAccessRuntime,
  hashPassword,
} from '@/modules/identity-access/composition'
import { composeIdentityUserOperations } from '@/modules/identity-access/composition/userOperations'
import { createAccountDirectoryReads } from '@/modules/identity-access/composition/accountDirectoryReads'
import { createRuntimeAvailabilityLookup } from '@/modules/runtime-management/composition/runtimeProfileRows'
import {
  composeResourcePackageRuntime,
  createFileResourcePackagePluginArtifactOwner,
  createFileResourcePackageSkillArtifactOwner,
  createFileSkillPackageContentReader,
} from '@/modules/resource-catalog/composition/resourcePackageRuntime'
import {
  composeDisabledOwnerRuntimeTests,
  createMcpTransactionLifecycle,
} from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { createCapabilityTemplatePackageMutationOwner } from '@/modules/development-automation/composition/capabilityTemplateOperations'
import { createResourcePackagePluginInstaller } from '@/modules/resource-catalog/composition/resourcePackagePluginInstaller'
import { Paths } from '@/platform/configuration/installationPaths'
import type { Lock } from '@/platform/execution/local/daemonLock'

/** A command line process has no HTTP or WebSocket connection, so nobody waits to hear of authority or presence. */
const NO_LIVE_CONNECTIONS = {
  events: { authorityRevisionChanged() {} },
  presenceProjection: { publish() {} },
}

export async function composeUserCommandBootstrap() {
  const provider = await resolveCommandProvider()
  // Residual fence: the bootstrap carries exactly these two provider values, so this is
  // unreachable today; a third one widens `provider.provider` and stops this compiling
  // rather than silently letting a new provider fall through the composition below.
  // RFC-359 AC-10：收窄的对象不再是可辨识联合（bootstrap 客户端已由白名单层交出，
  // 这里不按品牌分叉），所以围栏喂给 `never` 汇的是**那个 provider 值**本身。
  if (provider.provider !== 'sqlite' && provider.provider !== 'postgresql') {
    return unhandledDatabaseProvider(provider.provider)
  }
  const identityAccess = createIdentityAccessRuntime({
    db: provider.db,
    // RFC-666: Resource Catalog ends a disabled account's MCP runtime tests in the account write's transaction.
    runtimeTests: composeDisabledOwnerRuntimeTests(),
    ...NO_LIVE_CONNECTIONS,
  })
  const auth = createAuthRuntimeFor({
    db: provider.db,
    // A standalone CLI has no live HTTP/WS credential cache to invalidate.
    onCredentialRevoked: () => undefined,
  })
  const operations = composeIdentityUserOperations({
    identityAccess,
    auth,
    // A command line runs nothing of a user's that would have to end with the account.
    afterDisabled: async () => {},
  })
  const localOperator = await identityAccess.localOperator.forUser(SYSTEM_USER_ID)
  if (localOperator === null) {
    identityAccess.shutdown()
    throw new Error('local-system-operator-not-active')
  }
  const identity = Object.freeze({
    operations,
    commandContext: () => localOperator.commandContext(),
    queryContext: () => localOperator.queryContext(),
  })

  return {
    auth,
    identity,
    // RFC-639: `cli/` never imports a composition root; the first-administrator bootstrap gets the hasher from here.
    hashPassword,
    async shutdown() {
      identityAccess.shutdown()
      await provider.runtime.close()
    },
  }
}

async function resolveCommandProvider(lock?: Lock) {
  const config = loadConfig(Paths.config)
  const contract = getLogicalSchemaContract()
  const prepared = await prepareDatabaseProviderForBoot({
    config: config.database,
    sqlitePath: Paths.db,
    generationPointerPath: Paths.databaseGenerationPointer,
    operationsRoot: Paths.databaseMigrationsDir,
    contract,
    liveSchema: persistenceSchemaBinding,
    lockPath: Paths.lock,
    ...(lock === undefined ? {} : { lock }),
    sqliteOptions: {},
  })
  const runtime = prepared.runtime
  try {
    // RFC-359 AC-10 —— bootstrap 客户端由 `prepareDatabaseProviderForBoot`（白名单层、品牌
    // 已知处）交出来，这里不再按品牌分叉。原来两支的唯一差别是 `openClient` 的入参个数，
    // 而 SQLite 那支还会**多算一次** `await resolveMigrationsFolder()` 然后把结果丢掉：
    // prepare 阶段早已用同一个值把库打开并 adopt 进 runtime，`openClient(input)` 此时
    // 根本不看 `input`。
    return Object.freeze({
      provider: runtime.provider,
      runtime,
      db: prepared.openBootstrapClient(),
    })
  } catch (error) {
    await runtime.close()
    throw error
  }
}

export async function composePackageCommandBootstrap() {
  const provider = await resolveCommandProvider()
  // Residual fence: the bootstrap carries exactly these two provider values, so this is
  // unreachable today; a third one widens `provider.provider` and stops this compiling
  // rather than silently letting a new provider fall through the composition below.
  // RFC-359 AC-10：收窄的对象不再是可辨识联合（bootstrap 客户端已由白名单层交出，
  // 这里不按品牌分叉），所以围栏喂给 `never` 汇的是**那个 provider 值**本身。
  if (provider.provider !== 'sqlite' && provider.provider !== 'postgresql') {
    return unhandledDatabaseProvider(provider.provider)
  }
  const identityAccess = createIdentityAccessRuntime({
    db: provider.db,
    // RFC-666: Resource Catalog ends a disabled account's MCP runtime tests in the account write's transaction.
    runtimeTests: composeDisabledOwnerRuntimeTests(),
    ...NO_LIVE_CONNECTIONS,
  })
  const box = createSecretBox(Paths.secretKeyFile)
  // RFC-359 —— 资源包 apply **一台引擎两个 provider**。此处此前是一个
  // `provider === 'sqlite' ? … : …`：SQLite 走 `commitResourcePackage` + 同步事务里的
  // legacy 参与者，PostgreSQL 走 journal + prestage/compensate 的原子 apply。两份做的是
  // 同一件事，而判据只跑 SQLite 那一份（见 `rfc359-w13-…-conformance`）。现在只剩后者，
  // 装配所需的四件依赖本来就是中立的，此前就已经算在分叉之外。
  // RFC-520: the package command and the daemon routes share one resource-package graph (provider, atomic apply,
  // catalog and the authority registry); this root only states its local selections.
  const packages = composeResourcePackageRuntime({
    db: provider.db,
    // RFC-659: identity-access's account reads for the package reads, the apply reader and the workgroup arm.
    accounts: createAccountDirectoryReads,
    // RFC-666: Runtime Management's in-transaction runtime lookup (the agent arm's runtime check).
    runtimeLookup: createRuntimeAvailabilityLookup,
    appHome: Paths.root,
    box,
    mcpLifecycle: createMcpTransactionLifecycle(),
    capabilityTemplates: createCapabilityTemplatePackageMutationOwner({
      db: provider.db,
    }),
    // RFC-525: the package command is standalone — the local package content and artifact owners, built with the
    // arguments the provider used to default to.
    skillPackageContent: createFileSkillPackageContentReader(Paths.root, provider.db),
    skillArtifacts: createFileResourcePackageSkillArtifactOwner({
      db: provider.db,
      appHome: Paths.root,
    }),
    pluginArtifacts: createFileResourcePackagePluginArtifactOwner({
      pluginsDir: join(Paths.root, 'plugins'),
      installer: createResourcePackagePluginInstaller(),
    }),
  })
  const catalog = packages.catalog
  const identity = Object.freeze({
    async resolveLocalIdentityByUsername(username: string) {
      const user = await identityAccess.userDirectory.findByUsername(username)
      if (user === null) return null
      if (user.status !== 'active') return Object.freeze({ status: user.status, identity: null })
      const local = await identityAccess.localOperator.forUser(user.id)
      return Object.freeze({
        status: user.status,
        identity:
          local === null
            ? null
            : Object.freeze({
                actor: local.actor,
                commandContext() {
                  const context = local.commandContext()
                  packages.registerAuthority(context.authority, local.actor)
                  return context
                },
                queryContext() {
                  const context = local.queryContext()
                  packages.registerAuthority(context.authority, local.actor)
                  return context
                },
              }),
      })
    },
  })
  return {
    identity,
    catalog,
    async shutdown() {
      identityAccess.shutdown()
      await provider.runtime.close()
    },
  }
}

/** `backup`: the local system operations over the configured provider; the runtime closes if composition fails. */
export async function composeBackupCommandOperations() {
  const provider = await resolveCommandProvider()
  try {
    return composeLocalSystemOperations({
      repositoryBackupPreparationFactory: composeRepositoryBackupPreparation,
      contract: getLogicalSchemaContract(),
      schemaHistory: persistenceSchemaBinding.history,
      providerRuntime: provider.runtime,
      databaseConfig: loadConfig(Paths.config).database,
      restore: composeRestoreDrivers(),
    })
  } catch (error) {
    await provider.runtime.close()
    throw error
  }
}

/** RFC-716: `backup list | verify` — the local catalog of receipts (no database is opened). */
export function composeBackupCatalogCommand() {
  const backups = composeLocalBackupOperations({ appHome: Paths.root })
  return Object.freeze({
    list: () => projectLocalBackupCatalog(backups.list()),
    verify: (target: string, options: { readonly deep: boolean }) =>
      backups.verify(target, options),
  })
}

/** `restore` (epoch-2 archives): the local system operations over the provider a restore targets. */
export function composeRestoreCommandOperations(
  artifactVerifier: RestoreArtifactVerifier = createRestoreArtifactVerifier(),
) {
  const contract = getLogicalSchemaContract()
  const databaseConfig = loadConfig(Paths.config).database
  const providerRuntime = resolveDatabaseProviderRuntimeForRestore({
    config: databaseConfig,
    sqlitePath: Paths.db,
    generationPointerPath: Paths.databaseGenerationPointer,
    operationsRoot: Paths.databaseMigrationsDir,
    contract,
    liveSchema: persistenceSchemaBinding,
  })
  return composeLocalSystemOperations({
    repositoryBackupPreparationFactory: composeRepositoryBackupPreparation,
    contract,
    schemaHistory: persistenceSchemaBinding.history,
    providerRuntime,
    databaseConfig,
    restore: { ...composeRestoreDrivers(), artifactVerifier },
  })
}

/** `doctor`: the local diagnostics and the report the command prints (RFC-474: the report moved here from `cli/doctor.ts`). */
export async function runDoctorCommand() {
  const result = await composeDoctorApplication({
    diagnostics: createLocalDoctorDiagnosticsFactory(getLogicalSchemaContract()),
  }).run()
  return { ok: result.ok, output: formatDoctor(result) }
}

/** `db …`: the local database migration operations. */
export function composeLocalDatabaseMigrationCommandOperations() {
  const migration = composeLocalDatabaseMigrationOperations(
    getLogicalSchemaContract(),
    persistenceSchemaBinding.history,
  )
  return {
    ...migration,
    async codeHistoryRebuild(lock: Lock) {
      const provider = await resolveCommandProvider(lock)
      try {
        const installation = await readActiveEpochInstallation(provider.db)
        return await createCodeHistoryIndexCommands({
          db: provider.db,
          content: createLocalRuntimeContent(provider.db, Paths.root),
          installation: installation.history,
        }).rebuild()
      } finally {
        await provider.runtime.close()
      }
    },
  }
}

/** `config get|set` (RFC-474): the installation's configuration file; the daemon need not run. */
export function composeConfigCommandPersistence() {
  return composeFileCliConfiguration(Paths.config)
}

/** `status` (RFC-573): the installation's run-info file, read through system-operations' query port; the daemon need not run. */
export function composeStatusCommandDaemonRuntime() {
  return createFileDaemonRuntimeQueries()
}

/**
 * `migration-report` (RFC-474): the legacy asset analysis over the installed database. The database is opened as it is
 * (nothing is created, prepared or migrated; RFC-395 AF-D10) and closed before the command prints.
 */
export async function readLegacyAssetMigrationReport() {
  if (!existsSync(Paths.databaseGenerationPointer))
    throw new Error('migration-report requires an installed database generation')
  const runtime = resolveDatabaseProviderRuntime({
    config: loadConfig(Paths.config).database,
    sqlitePath: Paths.db,
    generationPointerPath: Paths.databaseGenerationPointer,
    operationsRoot: Paths.databaseMigrationsDir,
    contract: getLogicalSchemaContract(),
    liveSchema: persistenceSchemaBinding,
  })
  try {
    if ('sqlitePath' in runtime && !existsSync(runtime.sqlitePath))
      throw new Error('migration-report requires an installed database generation')
    const analysis = composeLegacyAssetMigrationReport(runtime.openClient({ skipMigrations: true }))
    // `now` is read after the rows are collected.
    const report = await analysis.analyze(() => Date.now())
    return Object.freeze({ report, render: () => analysis.render(report) })
  } finally {
    // 与 migrate.ts 相同的收尾纪律：Windows 上泄漏的 bun:sqlite 句柄会锁目录。
    await runtime.close()
  }
}
