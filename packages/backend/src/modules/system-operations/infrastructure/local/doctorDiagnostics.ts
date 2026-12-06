import { databaseProviderName } from '@/platform/persistence/databaseProviderRuntime'
import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'
import { currentSqlitePath } from '@/platform/persistence/databaseProviderRuntime'
import type {
  DoctorRepositoryCredentialsPort,
  DoctorTaskLifecyclePort,
} from '../../composition/required-ports'
import {
  evaluateLifecycleHealth,
  evaluateGitCheck,
  evaluateSshCheck,
  evaluateMigrationsStatus,
  type CheckResult,
  type LifecycleHealthCounts,
} from '../../domain/doctorDiagnostics'
import type {
  DoctorDiagnosticsFamily,
  DoctorDiagnosticsFactory,
  DoctorRuntimeBinaryProbe,
  DoctorRuntimeSelectionRef,
} from '../../application/ports/doctorDiagnostics'
// `agent-workflow doctor` — run all health checks without starting daemon.
// Complete original native helpers; shared Doctor policy belongs to system-operations.

import { databaseProviderTraits } from '@/platform/persistence/providerTraits'
import type { DatabaseProvider } from '@/platform/persistence/schemaContract'
import type { Database } from 'bun:sqlite'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createSecretBox } from '@/platform/crypto/secretBox'
import { statMetadataIsAuthoritative } from '@/platform/execution/local/fileTrust'
import type { Config } from '@agent-workflow/shared'
import { composeFileDoctorConfigurationQueries } from '@/modules/system-operations/composition/doctorConfiguration'
import type { ApplicationConfigurationQueries } from '@/modules/system-operations/public/queries'
import { quickCheckDbFile } from '@/db/integrity'
import { countEmbeddedSqlMigrations, IS_EMBEDDED } from '@/embed'
import {
  resolveDatabaseProviderRuntime,
  requireDatabaseProviderRuntime,
  type ResolvedDatabaseProviderRuntime,
} from '@/platform/persistence/databaseProviderRuntime'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import type { LogicalSchemaContract } from '@/platform/persistence/schemaContract'
import type { RuntimeSchemaBinding } from '@/platform/persistence/schema/tables'
import { Paths } from '@/platform/configuration/installationPaths'
import { platformSpawnOptionsForHost } from '@/platform/execution/local/platformExec'
import { doctorEpochUpgrade } from './doctorEpochUpgrade'
import { readAutoUpgradeSessions } from './autoUpgradeState'

export async function checkPostgresqlLifecycleHealth(
  runtime: PostgresqlDatabaseRuntime,
  tasks: DoctorTaskLifecyclePort,
): Promise<CheckResult> {
  try {
    // RFC-656: task execution counts the tasks and its unresolved lifecycle alerts.
    return evaluateLifecycleHealth(
      await tasks.countLifecycleStates({
        provider: 'postgresql',
        pool: runtime.providerPool(),
      }),
    )
  } catch (error) {
    return {
      name: 'lifecycle',
      ok: true,
      message: `(unavailable: ${error instanceof Error ? error.message : String(error)})`,
    }
  }
}

export async function checkPostgresqlSealedCredentials(
  runtime: PostgresqlDatabaseRuntime,
  repositories: DoctorRepositoryCredentialsPort,
): Promise<CheckResult> {
  try {
    // RFC-664: source control (the owner of `cached_repos`) lists the sealed URLs on the provider pool.
    const rows = await repositories.listSealedUrls({
      provider: 'postgresql',
      pool: runtime.providerPool(),
    })
    if (rows.length === 0) {
      return { name: 'repo credentials', ok: true, message: 'no sealed credentials' }
    }
    if (!existsSync(Paths.secretKeyFile)) {
      return {
        name: 'repo credentials',
        ok: false,
        message: `${rows.length} sealed repo credential(s) but secret.key is MISSING — re-launch those repos to re-enter (restored from another machine?)`,
      }
    }
    const box = createSecretBox(Paths.secretKeyFile)
    let bricked = 0
    for (const row of rows) {
      try {
        box.unseal(row)
      } catch {
        bricked += 1
      }
    }
    if (bricked > 0) {
      return {
        name: 'repo credentials',
        ok: false,
        message: `${bricked}/${rows.length} sealed repo credential(s) cannot be decrypted (lost/mismatched secret.key) — re-launch those repos to re-enter`,
      }
    }
    return { name: 'repo credentials', ok: true, message: `${rows.length} sealed, all decryptable` }
  } catch (error) {
    return {
      name: 'repo credentials',
      ok: true,
      message: `(unavailable: ${error instanceof Error ? error.message : String(error)})`,
    }
  }
}

/** RFC-349: inspect the verified live provider. A retained pre-cutover SQLite
 * file is recovery evidence after PostgreSQL activation, not the live DB. */
/**
 * 各引擎自己那一组体检项。
 *
 * RFC-359 AC-10：原来是 `if (resolved.provider === 'sqlite') return […]` 加一道
 * `unhandledDatabaseProvider` 穷尽性围栏——「这个引擎要体检哪几项」这件事本来就该由**引擎
 * 各自声明一次**，而不是让 `doctor` 现场按品牌拐一下。改成按 provider 查表，形状与
 * `cli/start.ts` 的 `PRE_OPEN_STAGED_RESTORE` / `composeDaemonProviderSession` 一致：
 * `satisfies Record<DatabaseProvider, …>` 就是 forcing function，少一个 provider 编译不过，
 * 于是也不再需要那道手写的 never 汇。
 *
 * 句柄收窄走白名单层的 `requireDatabaseProviderRuntime`（与 `cli/start.ts` 同一个名字家族），
 * 品牌不符即抛——这一支本来就只会在自己那一格里被取到。
 */
const ENGINE_HEALTH_CHECKS = {
  sqlite: async (
    _resolved: ResolvedDatabaseProviderRuntime,
    tasks: DoctorTaskLifecyclePort,
    repositories: DoctorRepositoryCredentialsPort,
  ): Promise<readonly CheckResult[]> => [
    await checkLifecycleHealth(tasks),
    await checkSealedCredentials(repositories),
  ],
  postgresql: async (
    resolved: ResolvedDatabaseProviderRuntime,
    tasks: DoctorTaskLifecyclePort,
    repositories: DoctorRepositoryCredentialsPort,
  ): Promise<readonly CheckResult[]> => {
    const runtime = requireDatabaseProviderRuntime(resolved, 'postgresql').runtime
    return [
      await checkPostgresqlLifecycleHealth(runtime, tasks),
      await checkPostgresqlSealedCredentials(runtime, repositories),
    ]
  },
} satisfies Record<
  DatabaseProvider,
  (
    resolved: ResolvedDatabaseProviderRuntime,
    tasks: DoctorTaskLifecyclePort,
    repositories: DoctorRepositoryCredentialsPort,
  ) => Promise<readonly CheckResult[]>
>

export async function checkConfiguredDatabase(
  contract: LogicalSchemaContract,
  liveSchema: RuntimeSchemaBinding,
  tasks: DoctorTaskLifecyclePort,
  repositories: DoctorRepositoryCredentialsPort,
  configuration?: ApplicationConfigurationQueries,
): Promise<CheckResult[]> {
  let config: Config
  try {
    config = await (configuration ?? composeFileDoctorConfigurationQueries(Paths.config)).read()
  } catch (error) {
    return [
      {
        name: 'database provider',
        ok: false,
        message: `configuration unavailable: ${error instanceof Error ? error.message : String(error)}`,
      },
    ]
  }
  // Diagnostics follow the published installation, never an obsolete provider config.
  try {
    const upgrade = await doctorEpochUpgrade(Paths.root, config)
    if (upgrade) return [upgrade]
  } catch (error) {
    return [
      {
        name: 'database provider',
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      },
    ]
  }
  const absentLocalStore = databaseProviderTraits(config.database.provider).absentLocalStoreMessage
  if (
    !existsSync(Paths.databaseGenerationPointer) &&
    !existsSync(Paths.db) &&
    absentLocalStore !== null
  ) {
    return [
      {
        name: 'database provider',
        ok: true,
        message: absentLocalStore,
      },
      await checkLifecycleHealth(tasks),
      await checkSealedCredentials(repositories),
    ]
  }

  let resolved: ReturnType<typeof resolveDatabaseProviderRuntime>
  try {
    resolved = resolveDatabaseProviderRuntime({
      config: config.database,
      sqlitePath: diagnosticSqlitePath(),
      generationPointerPath: Paths.databaseGenerationPointer,
      operationsRoot: Paths.databaseMigrationsDir,
      contract,
      liveSchema,
    })
  } catch (error) {
    return [
      {
        name: 'database provider',
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      },
    ]
  }

  try {
    const report = await resolved.operations.doctor()
    const actualDatabase = await databaseProviderName(resolved)
    const details = report.checks
      .map((check) => `${check.code}=${check.ok ? 'ok' : check.message}`)
      .join(', ')
    const providerCheck: CheckResult = {
      name: 'database provider',
      ok: report.ok,
      message:
        `${report.provider}${actualDatabase ? ` database ${actualDatabase}` : ''} generation ${report.generationId}: ${details}` +
        // RFC-359 AC-10：提示语由各引擎自己声明一句（没有可给的就是 null），
        // 不再由调用方先问存储形态再自己拼。
        (report.ok ? '' : (databaseProviderTraits(report.provider).failureRecoveryHint ?? '')),
    }
    const auto = readAutoUpgradeSessions(Paths.root).at(-1)
    const receipt = auto?.outcome === 'completed' ? auto.records.at(-1)?.data.receipt : undefined
    return [
      providerCheck,
      ...(receipt
        ? [{ name: 'automatic upgrade', ok: true, message: JSON.stringify(receipt) }]
        : []),
      ...(await ENGINE_HEALTH_CHECKS[resolved.provider](resolved, tasks, repositories)),
    ]
  } finally {
    await resolved.close()
  }
}

/**
 * RFC-213 AC-12 — after a cross-machine restore, `cached_repos` URLs sealed with
 * the OLD machine's secret.key can no longer be decrypted (the backup correctly
 * excludes secret.key). Surface that LOUDLY (fails doctor) so the operator knows
 * to re-launch those repos and re-enter credentials, rather than hit silent
 * clone failures. The WAL-aware reader also supports a stopped daemon without sidecars.
 */
export async function checkSealedCredentials(
  repositories: DoctorRepositoryCredentialsPort,
): Promise<CheckResult> {
  if (!existsSync(diagnosticSqlitePath())) {
    return { name: 'repo credentials', ok: true, message: '(no database yet)' }
  }
  let db: Database | null = null
  try {
    db = openSqliteForRead(diagnosticSqlitePath())
    // RFC-664: source control (the owner of `cached_repos`) lists the sealed URLs on this read-only handle.
    const rows = await repositories.listSealedUrls({ provider: 'sqlite', db })
    if (rows.length === 0) {
      return { name: 'repo credentials', ok: true, message: 'no sealed credentials' }
    }
    if (!existsSync(Paths.secretKeyFile)) {
      return {
        name: 'repo credentials',
        ok: false,
        message: `${rows.length} sealed repo credential(s) but secret.key is MISSING — re-launch those repos to re-enter (restored from another machine?)`,
      }
    }
    const box = createSecretBox(Paths.secretKeyFile)
    let bricked = 0
    for (const r of rows) {
      try {
        box.unseal(r)
      } catch {
        bricked++
      }
    }
    if (bricked > 0) {
      return {
        name: 'repo credentials',
        ok: false,
        message: `${bricked}/${rows.length} sealed repo credential(s) cannot be decrypted (lost/mismatched secret.key) — re-launch those repos to re-enter`,
      }
    }
    return { name: 'repo credentials', ok: true, message: `${rows.length} sealed, all decryptable` }
  } catch (err) {
    // cached_repos absent (old schema) / DB unreadable — informational.
    return {
      name: 'repo credentials',
      ok: true,
      message: `(unavailable: ${(err as Error).message})`,
    }
  } finally {
    db?.close()
  }
}

/**
 * RFC-213 — read-only DB integrity check. Uses quickCheckDbFile, which opens the
 * DB using the shared WAL-sidecar rule and never issues source writes (a
 * corruption report must not mutate the diagnosed bytes). A corrupt DB FAILS doctor.
 */
export function checkDbIntegrity(): CheckResult {
  if (!existsSync(diagnosticSqlitePath())) {
    return { name: 'db integrity', ok: true, message: '(no database yet)' }
  }
  const r = quickCheckDbFile(diagnosticSqlitePath())
  if (r.ok) return { name: 'db integrity', ok: true, message: 'quick_check ok' }
  return {
    name: 'db integrity',
    ok: false,
    message: `CORRUPT (${r.errors.slice(0, 2).join('; ')}) — recover: agent-workflow restore <backup>`,
  }
}

/** RFC-213 — backup health (informational; never fails doctor). */
export function checkBackups(): CheckResult {
  let files: string[] = []
  try {
    files = readdirSync(Paths.backupsDir).filter((f) => f.endsWith('.tar.gz'))
  } catch {
    /* no backups dir yet */
  }
  if (files.length === 0) {
    return {
      name: 'backups',
      ok: true,
      message: 'none yet — create one with `agent-workflow backup`',
    }
  }
  const stated = files
    .map((f) => {
      const p = join(Paths.backupsDir, f)
      const s = statSync(p)
      return { mtime: s.mtimeMs, size: s.size }
    })
    .sort((a, b) => b.mtime - a.mtime)
  const totalMb = (stated.reduce((n, x) => n + x.size, 0) / 1024 / 1024).toFixed(1)
  const newest = new Date(stated[0]!.mtime).toISOString()
  return {
    name: 'backups',
    ok: true,
    message: `${stated.length} backup${stated.length === 1 ? '' : 's'}, newest ${newest}, ${totalMb} MB total`,
  }
}

async function checkLifecycleHealth(tasks: DoctorTaskLifecyclePort): Promise<CheckResult> {
  if (!existsSync(diagnosticSqlitePath())) {
    return { name: 'lifecycle', ok: true, message: '(no database yet)' }
  }
  let dbh: Database | null = null
  try {
    dbh = openSqliteForRead(diagnosticSqlitePath())
    // RFC-656: task execution counts the tasks and its unresolved lifecycle alerts.
    const counts: LifecycleHealthCounts = await tasks.countLifecycleStates({
      provider: 'sqlite',
      db: dbh,
    })
    return evaluateLifecycleHealth(counts)
  } catch (err) {
    // DB locked / pre-migration / missing column — informational, never fatal.
    return { name: 'lifecycle', ok: true, message: `(unavailable: ${(err as Error).message})` }
  } finally {
    dbh?.close()
  }
}

async function checkGit(): Promise<CheckResult> {
  try {
    const proc = Bun.spawn({
      ...platformSpawnOptionsForHost(),
      cmd: ['git', '--version'],
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    if (exitCode !== 0) {
      return { name: 'git', ok: false, message: 'git --version failed' }
    }
    return evaluateGitCheck(out)
  } catch (err) {
    return { name: 'git', ok: false, message: `git not executable: ${(err as Error).message}` }
  }
}

async function checkSsh(): Promise<CheckResult> {
  try {
    const proc = Bun.spawn({
      ...platformSpawnOptionsForHost(),
      cmd: ['ssh', '-V'],
      stdout: 'pipe',
      stderr: 'pipe',
    })
    // `ssh -V` prints the version banner to STDERR and exits 0.
    const [err, out, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      new Response(proc.stdout).text(),
      proc.exited,
    ])
    const banner = (err.trim() || out.trim()).split('\n')[0] ?? ''
    return evaluateSshCheck(exitCode === 0 ? banner : null, process.platform)
  } catch {
    return evaluateSshCheck(null, process.platform)
  }
}

function checkAppHome(): CheckResult {
  try {
    const exists = existsSync(Paths.root)
    if (!exists) {
      return {
        name: 'app home',
        ok: true,
        message: `${Paths.root} (will be created on first daemon start)`,
      }
    }
    const st = statSync(Paths.root)
    if (!st.isDirectory()) {
      return { name: 'app home', ok: false, message: `${Paths.root} exists but is not a directory` }
    }
    return { name: 'app home', ok: true, message: Paths.root }
  } catch (err) {
    return { name: 'app home', ok: false, message: (err as Error).message }
  }
}

export async function checkConfig(
  configuration?: ApplicationConfigurationQueries,
  checkLocalPresence = configuration === undefined,
): Promise<CheckResult> {
  if (checkLocalPresence && !existsSync(Paths.config)) {
    return { name: 'config', ok: true, message: '(not yet created; defaults will apply)' }
  }
  try {
    const cfg = await (configuration ?? composeFileDoctorConfigurationQueries(Paths.config)).read()
    return { name: 'config', ok: true, message: `loaded ($schema_version=${cfg.$schema_version})` }
  } catch (err) {
    return {
      name: 'config',
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * RFC-254 T7 / D19 — report the protection that is ACTUALLY in force on each
 * at-rest secret, per platform.
 *
 * The previous version asserted mode 600 unconditionally. Windows does not
 * carry POSIX permission bits — `statSync().mode & 0o777` there reports
 * something like 666 regardless of the ACL — so on any Windows box that had
 * ever started the daemon, `doctor` failed on a file that was not actually
 * insecure. Reporting a protection the platform does not implement is the
 * mirror of the mistake D19 forbids: it must say which one is in force, not
 * pretend every platform has the same one.
 */
function checkSecretFileProtection(platform: NodeJS.Platform = process.platform): CheckResult {
  // Every at-rest secret the daemon writes into the app home. The control file
  // carries the shutdown nonce (RFC-254 T7) and belongs in this list for the
  // same reason the token does.
  const secrets: Array<[string, string]> = [
    ['token', Paths.tokenFile],
    ['control (shutdown nonce)', Paths.controlFile],
  ]
  const present = secrets.filter(([, path]) => existsSync(path))
  if (present.length === 0) {
    return {
      name: 'secret file protection',
      ok: true,
      message: '(created on first daemon start)',
    }
  }

  if (!statMetadataIsAuthoritative(platform)) {
    // Honest, not reassuring: the mode bits exist but mean nothing here, so the
    // confidentiality comes from the per-user ACL on the app home. Say that,
    // and say it is not verified by this check.
    return {
      name: 'secret file protection',
      ok: true,
      message:
        `per-user ACL on ${Paths.root} (win32 has no POSIX mode bits; ` +
        `this check does not verify the DACL — see docs/audit-backlog.md) ` +
        `[${present.map(([label]) => label).join(', ')}]`,
    }
  }

  const wrong: string[] = []
  for (const [label, path] of present) {
    try {
      const mode = statSync(path).mode & 0o777
      if (mode !== 0o600) wrong.push(`${label} has mode ${mode.toString(8)} (expected 600)`)
    } catch (err) {
      wrong.push(`${label}: ${(err as Error).message}`)
    }
  }
  if (wrong.length > 0) {
    return { name: 'secret file protection', ok: false, message: wrong.join('; ') }
  }
  return {
    name: 'secret file protection',
    ok: true,
    message: `mode 600 ✓ [${present.map(([label]) => label).join(', ')}]`,
  }
}

function checkMigrations(): CheckResult {
  if (IS_EMBEDDED) {
    return evaluateMigrationsStatus({
      embedded: true,
      embeddedSqlCount: countEmbeddedSqlMigrations(),
      fsExists: false,
      fsSqlCount: 0,
      fsPath: Paths.migrationsDir,
    })
  }
  const fsExists = existsSync(Paths.migrationsDir)
  const fsSqlCount = fsExists
    ? readdirSync(Paths.migrationsDir).filter((f) => f.endsWith('.sql')).length
    : 0
  return evaluateMigrationsStatus({
    embedded: false,
    embeddedSqlCount: 0,
    fsExists,
    fsSqlCount,
    fsPath: Paths.migrationsDir,
  })
}

export function createLocalDoctorDiagnostics(input: {
  readonly tasks: DoctorTaskLifecyclePort
  /** RFC-664: bootstrap binds source control's sealed repository URL read. */
  readonly repositories: DoctorRepositoryCredentialsPort
  readonly contract: LogicalSchemaContract
  readonly liveSchema: RuntimeSchemaBinding
  /** RFC-487: bootstrap binds runtime-management's default-binary probe. */
  readonly runtimeBinary: DoctorRuntimeBinaryProbe
  readonly configuration?: ApplicationConfigurationQueries
}): DoctorDiagnosticsFamily {
  const selected = input.configuration
  const configuration = selected ?? composeFileDoctorConfigurationQueries(Paths.config)
  return {
    async loadRuntimeConfiguration() {
      if (selected !== undefined || existsSync(Paths.config)) {
        return (await configuration.read()).opencodePath
      }
      return undefined
    },
    async probeRuntime(selection: DoctorRuntimeSelectionRef) {
      const opencodePath = selection as Config['opencodePath']
      return await input.runtimeBinary.probe('opencode', { opencodePath })
    },
    git() {
      return checkGit()
    },
    ssh() {
      return checkSsh()
    },
    home() {
      return checkAppHome()
    },
    configuration() {
      return checkConfig(configuration, selected === undefined)
    },
    installation() {
      return checkSecretFileProtection()
    },
    migrations() {
      return checkMigrations()
    },
    database() {
      return checkConfiguredDatabase(
        input.contract,
        input.liveSchema,
        input.tasks,
        input.repositories,
        configuration,
      )
    },
    backups() {
      return checkBackups()
    },
  }
}

export function createLocalDoctorDiagnosticsFactory(
  contract: LogicalSchemaContract,
  liveSchema: RuntimeSchemaBinding,
  tasks: DoctorTaskLifecyclePort,
  runtimeBinary: DoctorRuntimeBinaryProbe,
  repositories: DoctorRepositoryCredentialsPort,
): DoctorDiagnosticsFactory {
  return {
    create(input) {
      return createLocalDoctorDiagnostics({
        ...input,
        contract,
        liveSchema,
        tasks,
        repositories,
        runtimeBinary,
      })
    },
  }
}

function diagnosticSqlitePath(): string {
  try {
    return currentSqlitePath(Paths.databaseGenerationPointer, Paths.db)
  } catch {
    return Paths.db
  }
}
