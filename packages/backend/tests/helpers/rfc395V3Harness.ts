import { SQL } from 'bun'
import { postgresqlHistorySession } from '@/platform/persistence/postgresql/historySession'
import { sqliteHistorySession } from '@/platform/persistence/sqlite/historySession'
// V3 fixtures keep the frozen source and an independently empty target alive together.
import { afterAll, afterEach, beforeEach, describe } from 'bun:test'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/infrastructure/persistence/migrationMetaTables'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import {
  createPostgresqlDatabaseRuntime,
  type PostgresqlDatabaseRuntime,
} from '@/platform/persistence/postgresqlRuntime'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import {
  HistoryCatalogCache,
  compilePostgresqlHistoryCatalog,
  verifyPostgresqlCatalogArtifact,
  type PostgresqlCatalogArtifact,
} from '@/platform/persistence/schema/history/catalog'
import { digestSchemaContract } from '@/platform/persistence/schema/canonical'
import {
  sqliteHistoryConnection,
  type HistoryConnection,
} from '@/platform/persistence/schema/history/connection'
import {
  installConversionHead,
  installHistoryHead,
} from '@/platform/persistence/schema/history/apply'
import { admitHistory } from '@/platform/persistence/schema/history/admission'
import { verifyHistoryVersion } from '@/platform/persistence/schema/history/artifacts'
import type { MetaTableDeclaration } from '@/platform/persistence/schema/history/meta'
import type { HistoryStatement, HistoryVersion } from '@/platform/persistence/schema/history/types'
import { installConversionTarget } from '@/platform/persistence/migration/target/install'
import type { ConversionInput } from '@/platform/persistence/migration/conversion/plan'
import type {
  ConversionTargetConnection,
  EpochTargetLocation,
} from '@/platform/persistence/migration/run/types'
import type { VersionedSourceReader } from '@/platform/persistence/migration/sourceTypes'
import {
  OP_SOURCE_CATALOG_CACHE_ENV,
  withOpSourceCatalogBuildLock,
} from '@/platform/persistence/migration/freeze/sourceManifest'
import { describeV2Providers, type V2Harness } from './rfc395V2Harness'
import type { V1FixtureOptions } from './rfc395V1Harness'
import { integrationInput } from './rfc395V2/integration'
import { seedFrozenPostgresqlSource } from './rfc395V3/sourceSeeds'
import { migrationPostgresqlRuntime } from '@/platform/persistence/migration/freeze/postgresqlDatabases'
import { openConversionTarget } from '@/platform/persistence/migration/target/connection'
import {
  resolvePostgresqlTestUrlEnv,
  resolveTestProviders,
  closePostgresqlFixtureDatabases,
} from './eachProvider'
import {
  createRfc395FixtureDatabase,
  createRfc395FixtureRuntime,
  type FixtureDatabase,
} from './rfc395FixturePostgresql'
import {
  fixtureCacheKey,
  materializeTestFixtureBytes,
  TEST_FIXTURE_CACHE_ENV,
} from './testFixtureCache'

export const V3_HISTORY_CATALOG_CACHE_ENV = 'AW_V3_HISTORY_CATALOG_CACHE_DIR'

const EPOCH2_META_DIGEST = digestSchemaContract(EPOCH2_META_TABLES)
const V3_HEAD_TEMPLATE_KIND = 'pg-epoch2-v3-head-template'
const V3_CONV_TEMPLATE_KIND = 'pg-epoch2-v3-conv-template'
const V3_CONV_TEMPLATE_GENERATION_ID = '__template__'
const V3_HEAD_TEMPLATE_BUSY_MAX_ATTEMPTS = 16
const V3_HEAD_TEMPLATE_BUSY_BASE_DELAY_MS = 50
const V3_HEAD_TEMPLATE_BUSY_MAX_DELAY_MS = 600
const V3_HEAD_TEMPLATE_DRAIN_POLL_ATTEMPTS = 40
const V3_HEAD_TEMPLATE_DRAIN_POLL_DELAY_MS = 25

function postgresqlErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as {
    readonly code?: unknown
    readonly errno?: unknown
    readonly cause?: unknown
  }
  if (typeof record.code === 'string' && record.code.length > 0) return record.code
  if (typeof record.errno === 'string' && record.errno.length > 0) return record.errno
  return record.cause !== undefined ? postgresqlErrorCode(record.cause) : undefined
}

export function resolveV3CatalogCacheFile(
  planDigest: string,
  metaDigest: string,
  postgresqlMajor: number,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const fileName = `v3-history-catalog-${planDigest.replace(/^sha256:/, '')}-${metaDigest.replace(/^sha256:/, '')}-pg${postgresqlMajor}.json`
  const v3Dir = env[V3_HISTORY_CATALOG_CACHE_ENV]?.trim()
  if (v3Dir !== undefined && v3Dir.length > 0) {
    if (!isAbsolute(v3Dir)) return null
    return join(v3Dir, fileName)
  }
  const opDir = env[OP_SOURCE_CATALOG_CACHE_ENV]?.trim()
  if (opDir !== undefined && opDir.length > 0) {
    if (!isAbsolute(opDir)) return null
    return join(opDir, fileName)
  }
  const fallbackRoot = env[TEST_FIXTURE_CACHE_ENV]?.trim()
  if (!fallbackRoot || !isAbsolute(fallbackRoot)) return null
  return join(fallbackRoot, 'v3-history-catalogs', fileName)
}

async function waitForZeroV3TemplateBackends(admin: SQL, databaseName: string): Promise<void> {
  for (let attempt = 0; attempt < V3_HEAD_TEMPLATE_DRAIN_POLL_ATTEMPTS; attempt += 1) {
    const rows = (await admin.unsafe(
      'SELECT count(*)::int AS cnt FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [databaseName],
    )) as readonly Record<string, unknown>[]
    if (Number(rows[0]?.['cnt'] ?? 0) === 0) return
    await new Promise((resolve) => setTimeout(resolve, V3_HEAD_TEMPLATE_DRAIN_POLL_DELAY_MS))
  }
}

async function ensureV3HeadClusterTemplate(
  sourceUrl: string,
  targetHead: HistoryVersion,
  generationId: string,
): Promise<string> {
  const parsedUrl = new URL(sourceUrl)
  const inputs = {
    format: 1 as const,
    protocol: parsedUrl.protocol,
    host: parsedUrl.host,
    username: parsedUrl.username,
    search: parsedUrl.search,
    planDigest: targetHead.postgresql.digest,
    metaDigest: EPOCH2_META_DIGEST,
    generationId,
    installPath: 'test-baseline' as const,
    now: 123,
  }
  const cacheKey = fixtureCacheKey(V3_HEAD_TEMPLATE_KIND, inputs)
  const templateName = `aw_tpl_e2_head_${cacheKey.slice(0, 16)}`
  await materializeTestFixtureBytes({
    kind: V3_HEAD_TEMPLATE_KIND,
    inputs,
    buildBytes: async () => {
      const adminUrl = new URL(sourceUrl)
      adminUrl.searchParams.set(
        'options',
        `${adminUrl.searchParams.get('options') ?? ''} -c statement_timeout=30000 -c lock_timeout=30000`.trim(),
      )
      const admin = new SQL(adminUrl.toString(), { max: 1, idleTimeout: 0, connectionTimeout: 10 })
      try {
        await admin.unsafe(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [templateName],
        )
        await waitForZeroV3TemplateBackends(admin, templateName)
        await admin.unsafe(`DROP DATABASE IF EXISTS "${templateName}" WITH (FORCE)`)
        await admin.unsafe(`CREATE DATABASE "${templateName}"`)

        const templateUrl = new URL(sourceUrl)
        templateUrl.pathname = `/${templateName}`
        const templateRuntime = migrationPostgresqlRuntime(
          createRfc395FixtureRuntime({
            generationId,
            config: {
              provider: 'postgresql',
              urlEnv: 'V3_HEAD_TEMPLATE_URL',
              poolMax: 2,
              connectTimeoutMs: 10_000,
              statementTimeoutMs: 30_000,
              idleTimeoutMs: 30_000,
            },
            env: { V3_HEAD_TEMPLATE_URL: templateUrl.toString() },
          }),
        )
        try {
          await installHistoryHead(postgresqlHistorySession(templateRuntime.providerPool()), {
            version: targetHead,
            metaTables: EPOCH2_META_TABLES,
            generationId,
            now: () => 123,
            installPath: 'test-baseline',
          })
        } finally {
          await templateRuntime.close()
        }
        await admin.unsafe(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [templateName],
        )
        await waitForZeroV3TemplateBackends(admin, templateName)
        return new TextEncoder().encode(JSON.stringify({ version: 1, templateName }))
      } finally {
        await admin.close({ timeout: 5 })
      }
    },
  })
  return templateName
}

async function ensureV3ConversionTargetClusterTemplate(
  sourceUrl: string,
  targetHead: HistoryVersion,
  metaTables: readonly MetaTableDeclaration[],
): Promise<string> {
  const parsedUrl = new URL(sourceUrl)
  const metaDigest = digestSchemaContract(metaTables)
  const inputs = {
    format: 1 as const,
    protocol: parsedUrl.protocol,
    host: parsedUrl.host,
    username: parsedUrl.username,
    search: parsedUrl.search,
    planDigest: targetHead.postgresql.digest,
    metaDigest,
    mode: 'conversion-target' as const,
  }
  const cacheKey = fixtureCacheKey(V3_CONV_TEMPLATE_KIND, inputs)
  const templateName = `aw_tpl_e2_conv_${cacheKey.slice(0, 16)}`
  await materializeTestFixtureBytes({
    kind: V3_CONV_TEMPLATE_KIND,
    inputs,
    buildBytes: async () => {
      const adminUrl = new URL(sourceUrl)
      adminUrl.searchParams.set(
        'options',
        `${adminUrl.searchParams.get('options') ?? ''} -c statement_timeout=30000 -c lock_timeout=30000`.trim(),
      )
      const admin = new SQL(adminUrl.toString(), { max: 1, idleTimeout: 0, connectionTimeout: 10 })
      try {
        await admin.unsafe(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [templateName],
        )
        await waitForZeroV3TemplateBackends(admin, templateName)
        await admin.unsafe(`DROP DATABASE IF EXISTS "${templateName}" WITH (FORCE)`)
        await admin.unsafe(`CREATE DATABASE "${templateName}"`)

        const templateUrl = new URL(sourceUrl)
        templateUrl.pathname = `/${templateName}`
        const templateRuntime = migrationPostgresqlRuntime(
          createRfc395FixtureRuntime({
            generationId: V3_CONV_TEMPLATE_GENERATION_ID,
            config: {
              provider: 'postgresql',
              urlEnv: 'V3_CONV_TEMPLATE_URL',
              poolMax: 2,
              connectTimeoutMs: 10_000,
              statementTimeoutMs: 30_000,
              idleTimeoutMs: 30_000,
            },
            env: { V3_CONV_TEMPLATE_URL: templateUrl.toString() },
          }),
        )
        try {
          await installConversionHead(postgresqlHistorySession(templateRuntime.providerPool()), {
            version: targetHead,
            metaTables,
            generationId: V3_CONV_TEMPLATE_GENERATION_ID,
            now: () => 0,
          })
        } finally {
          await templateRuntime.close()
        }
        await admin.unsafe(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [templateName],
        )
        await waitForZeroV3TemplateBackends(admin, templateName)
        return new TextEncoder().encode(JSON.stringify({ version: 1, templateName }))
      } finally {
        await admin.close({ timeout: 5 })
      }
    },
  })
  return templateName
}

async function cloneV3HeadFromClusterTemplate(
  sourceUrl: string,
  templateName: string,
): Promise<FixtureDatabase | null> {
  const url = new URL(sourceUrl)
  const prefix = url.pathname
    .slice(1)
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .slice(0, 16)
  const name = `${prefix}_v3h_${randomUUID().replaceAll('-', '')}`
  const adminUrl = new URL(sourceUrl)
  adminUrl.searchParams.set(
    'options',
    `${adminUrl.searchParams.get('options') ?? ''} -c statement_timeout=30000 -c lock_timeout=30000`.trim(),
  )
  const admin = new SQL(adminUrl.toString(), { max: 1, idleTimeout: 0, connectionTimeout: 10 })
  let cloned = false
  try {
    for (let attempt = 1; attempt <= V3_HEAD_TEMPLATE_BUSY_MAX_ATTEMPTS; attempt += 1) {
      try {
        await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${templateName}"`)
        cloned = true
        break
      } catch (error) {
        const code = postgresqlErrorCode(error)
        if (code === '3D000') return null
        if (code === '55006' && attempt < V3_HEAD_TEMPLATE_BUSY_MAX_ATTEMPTS) {
          const delayMs =
            Math.min(
              V3_HEAD_TEMPLATE_BUSY_MAX_DELAY_MS,
              Math.round(V3_HEAD_TEMPLATE_BUSY_BASE_DELAY_MS * Math.pow(1.28, attempt - 1)),
            ) +
            ((attempt * 29) % 43)
          await new Promise((resolve) => setTimeout(resolve, delayMs))
          continue
        }
        if (code === '55006') return null
        throw error
      }
    }
  } finally {
    await admin.close({ timeout: 5 })
  }
  if (!cloned) return null
  url.pathname = `/${name}`
  let dropped = false
  return {
    name,
    url: url.toString(),
    async drop() {
      if (dropped) return
      const connection = new SQL(adminUrl.toString(), {
        max: 1,
        idleTimeout: 0,
        connectionTimeout: 10,
      })
      try {
        await connection.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
        dropped = true
      } finally {
        await connection.close({ timeout: 5 })
      }
    },
  }
}

export interface V3Harness {
  readonly source: V2Harness
  readonly sourceProvider: DatabaseProvider
  readonly targetProvider: DatabaseProvider
  readonly target: ConversionTargetConnection
  readonly targetLocation: EpochTargetLocation
  readonly sqlite: Database
  readonly runtime: PostgresqlDatabaseRuntime
  createTargetRuntime(
    poolFactory: NonNullable<Parameters<typeof createPostgresqlDatabaseRuntime>[0]['poolFactory']>,
  ): PostgresqlDatabaseRuntime
  readonly appHome: string
  readonly operationId: string
  readonly generationId: string
  readonly operationRoot: string
  readonly pointerPath: string
  readonly daemonLockPath: string
  readonly operationLockPath: string
  readonly targetPath: string
  readonly head: HistoryVersion
  readonly metaTables: typeof EPOCH2_META_TABLES
  readonly catalogCache: HistoryCatalogCache
  catalog(): Promise<PostgresqlCatalogArtifact>
  /** Fresh-baseline catalog fixture only. V3-R tests use its no-seed conversion installer. */
  installHead(): Promise<void>
  /**
   * RFC-634: Conversion target installer backed by a dedicated no-seed, deferred-FK PostgreSQL
   * cluster template (`aw_tpl_e2_conv_<digest>`). Delegates directly to live `installConversionTarget`
   * for SQLite, non-canonical heads/metaTables, `initialize` callbacks, or when cache/URL is absent.
   */
  installTargetFromTemplate(request: {
    head: HistoryVersion
    metaTables: readonly MetaTableDeclaration[]
    generationId: string
    now: number
    initialize?: (tx: HistoryConnection) => Promise<void>
  }): Promise<{ readonly deferred: readonly HistoryStatement[] }>
  admit(): Promise<HistoryVersion>
  input(
    options?: Partial<
      Pick<
        ConversionInput,
        | 'content'
        | 'operatorDecisions'
        | 'chunkLimit'
        | 'planTime'
        | 'candidateBuild'
        | 'sourceBackupId'
        | 'contentManifestDigest'
      >
    >,
  ): Promise<ConversionInput>
}

export function describeV3Providers(
  name: string,
  body: (harness: V3Harness) => void,
  options?: V1FixtureOptions,
): void {
  describeV2Providers(
    name,
    (source) => {
      describe('same-provider target', () =>
        withV3Target(source, source.sourceHarness.provider, body))
    },
    options,
  )
}
/** This lane requires both engines; explicit single-provider selections leave it to the dual lane. */
export function describeV3CrossProvider(
  name: string,
  body: (harness: V3Harness) => void,
  options?: V1FixtureOptions,
): void {
  if (!resolveTestProviders(process.env).includes('postgresql')) return
  describeV2Providers(
    name,
    (source) => {
      if (source.sourceHarness.provider === 'sqlite')
        describe('SQLite source to PostgreSQL target', () =>
          withV3Target(source, 'postgresql', body))
    },
    options,
  )
}

function withV3Target(
  source: V2Harness,
  provider: DatabaseProvider,
  body: (h: V3Harness) => void,
): void {
  const seededSource: V2Harness = {
    ...source,
    async install(which) {
      const version = await source.install(which)
      if (source.sourceHarness.provider === 'postgresql')
        await seedFrozenPostgresqlSource(source, version)
      return version
    },
  }
  const operationId = 'dbm_e2_v3_contract_fixture'
  const generationId = 'dbg_v3_target_fixture'
  const relativePath = `databases/${generationId}/db.sqlite`
  const head = createHistoryVersion({ registry: persistenceSchema, slug: 'baseline' })
  let appHome: string
  let database: Database | undefined
  let targetRuntimeInput: Parameters<typeof createPostgresqlDatabaseRuntime>[0] | undefined
  let runtime: PostgresqlDatabaseRuntime | undefined
  let reference: PostgresqlDatabaseRuntime | undefined
  const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
  const sourceUrl = urlEnv ? process.env[urlEnv] : undefined
  // databases[0] = target DB (allocated on first beforeEach); databases[1] = reference DB (allocated lazily only on catalog cache miss).
  const databases: FixtureDatabase[] = []
  let target: ConversionTargetConnection
  let cache: HistoryCatalogCache
  let artifact: PostgresqlCatalogArtifact | undefined
  let targetHead = head
  const readers = new Set<VersionedSourceReader>()

  const open = (index: number) => {
    const input: Parameters<typeof createPostgresqlDatabaseRuntime>[0] = {
      generationId,
      config: {
        provider: 'postgresql',
        urlEnv: 'V3_TARGET_URL',
        poolMax: 2,
        connectTimeoutMs: 10000,
        statementTimeoutMs: 30000,
        idleTimeoutMs: 30000,
      },
      env: { V3_TARGET_URL: databases[index]!.url! },
    }
    if (index === 0) targetRuntimeInput = input
    return migrationPostgresqlRuntime(createRfc395FixtureRuntime(input))
  }

  const ensureReference = async (): Promise<PostgresqlDatabaseRuntime> => {
    if (reference) return reference
    if (!databases[1]) {
      if (!sourceUrl)
        throw new Error('V3 PostgreSQL tests require AW_TEST_POSTGRESQL_URL or RFC357_DATABASE_URL')
      databases[1] = await createRfc395FixtureDatabase(sourceUrl)
    }
    reference = open(1)
    return reference
  }

  const catalog = async (): Promise<PostgresqlCatalogArtifact> => {
    if (provider !== 'postgresql' || !runtime)
      throw new Error('V3 catalog requires the PostgreSQL target runtime')
    if (artifact) return artifact
    const compileFresh = async (): Promise<PostgresqlCatalogArtifact> => {
      const refRuntime = await ensureReference()
      const connection = await refRuntime.providerPool().reserve()
      try {
        return await compilePostgresqlHistoryCatalog(
          connection,
          head.postgresql,
          EPOCH2_META_TABLES,
        )
      } finally {
        connection.release()
      }
    }
    const versionRows = await runtime
      .providerPool()
      .unsafe("SELECT current_setting('server_version_num') AS version")
    const serverVersion = Number(versionRows[0]?.version)
    const postgresqlMajor = Number.isSafeInteger(serverVersion)
      ? Math.floor(serverVersion / 10_000)
      : 0
    const cacheFile =
      postgresqlMajor > 0
        ? resolveV3CatalogCacheFile(head.postgresql.digest, EPOCH2_META_DIGEST, postgresqlMajor)
        : null
    if (!cacheFile) {
      artifact = await compileFresh()
      return artifact
    }

    const tryRead = (): PostgresqlCatalogArtifact | null => {
      try {
        const parsed = JSON.parse(
          readFileSync(cacheFile, 'utf8'),
        ) as PostgresqlCatalogArtifact | null
        if (!parsed) return null
        verifyPostgresqlCatalogArtifact(
          parsed,
          head.postgresql,
          EPOCH2_META_TABLES,
          postgresqlMajor,
        )
        return parsed
      } catch {
        return null
      }
    }

    artifact = await withOpSourceCatalogBuildLock(cacheFile, tryRead, async () => {
      const compiled = await compileFresh()
      const tmpPath = `${cacheFile}.${process.pid}.${randomUUID()}.tmp`
      try {
        mkdirSync(dirname(cacheFile), { recursive: true })
        writeFileSync(tmpPath, JSON.stringify(compiled), 'utf8')
        renameSync(tmpPath, cacheFile)
      } catch {
        // best-effort write
      } finally {
        try {
          rmSync(tmpPath, { force: true })
        } catch {
          // ignore
        }
      }
      return compiled
    })
    return artifact
  }

  beforeEach(async () => {
    appHome = mkdtempSync(join(tmpdir(), 'aw-rfc395-v3-'))
    mkdirSync(join(appHome, 'database-migrations', operationId), { recursive: true })
    targetHead = head
    if (provider === 'sqlite') {
      const path = join(appHome, relativePath)
      mkdirSync(dirname(path), { recursive: true })
      database = new Database(path)
      database.exec('PRAGMA foreign_keys = ON')
      const native = sqliteHistoryConnection(database)
      target = {
        ...native,
        async transaction(work) {
          database!.exec('BEGIN IMMEDIATE')
          try {
            const result = await work(native)
            database!.exec('COMMIT')
            return result
          } catch (error) {
            database!.exec('ROLLBACK')
            throw error
          }
        },
        async close() {
          database?.close()
          database = undefined
        },
      }
    } else {
      if (!databases[0]) {
        if (!sourceUrl)
          throw new Error(
            'V3 PostgreSQL tests require AW_TEST_POSTGRESQL_URL or RFC357_DATABASE_URL',
          )
        databases[0] = await createRfc395FixtureDatabase(sourceUrl)
      }
      // Tests that exercise owned-runtime closure must not poison the next test.
      runtime = open(0)
      const pool = runtime.providerPool()
      await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
      await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
      target = openConversionTarget({ runtime })
      // Own asynchronous reservation/setup even when the test only inspects a pure plan.
      await target.execute('SELECT 1')
    }
    cache = new HistoryCatalogCache(async () => catalog())
  }, 90000)
  afterEach(async () => {
    // A timed-out queued target operation must not prevent its physical pool from closing.
    const results = await Promise.allSettled([
      ...[...readers].map((reader) => reader.close()),
      ...[target, runtime, reference].map((resource) => resource?.close()),
    ])
    readers.clear()
    runtime = undefined
    reference = undefined
    if (appHome) rmSync(appHome, { recursive: true, force: true })
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason as unknown] : [],
    )
    if (errors.length) throw new AggregateError(errors, 'V3 fixture cleanup')
  }, 60000)
  afterAll(async () => {
    await closePostgresqlFixtureDatabases(
      [runtime, reference].filter((pool) => pool !== undefined),
      databases,
    )
  }, 90000)
  body({
    source: seededSource,
    sourceProvider: source.sourceHarness.provider,
    targetProvider: provider,
    operationId,
    generationId,
    head,
    metaTables: EPOCH2_META_TABLES,
    get appHome() {
      return appHome
    },
    get operationRoot() {
      return join(appHome, 'database-migrations', operationId)
    },
    get pointerPath() {
      return join(appHome, 'database-generation.json')
    },
    get daemonLockPath() {
      return join(appHome, '.daemon.lock')
    },
    get operationLockPath() {
      return join(appHome, 'database-migrations', operationId, '.lock')
    },
    get targetPath() {
      return join(appHome, relativePath)
    },
    get target() {
      return target
    },
    get targetLocation(): EpochTargetLocation {
      return provider === 'sqlite'
        ? { kind: 'sqlite-file', relativePath }
        : { kind: 'postgresql-target', profileRef: 'env:V3_TARGET_URL' }
    },
    get sqlite() {
      if (!database) throw new Error('not a SQLite target')
      return database
    },
    get runtime() {
      if (!runtime) throw new Error('not a PostgreSQL target')
      return runtime
    },
    createTargetRuntime(poolFactory) {
      if (!targetRuntimeInput) throw new Error('not a PostgreSQL target')
      return createPostgresqlDatabaseRuntime({ ...targetRuntimeInput, poolFactory })
    },
    get catalogCache() {
      return cache
    },
    catalog,
    async installHead() {
      if (provider === 'sqlite') {
        await installHistoryHead(sqliteHistorySession(database!), {
          version: targetHead,
          metaTables: EPOCH2_META_TABLES,
          generationId,
          now: () => 123,
          installPath: 'test-baseline',
        })
        return
      }
      // Step 1: compute targetHead via catalog() while runtime is still open.
      targetHead = { ...head, postgresqlCatalog: await catalog() }
      const options = {
        version: targetHead,
        metaTables: EPOCH2_META_TABLES,
        generationId,
        now: () => 123,
        installPath: 'test-baseline' as const,
      }
      if (sourceUrl && process.env[TEST_FIXTURE_CACHE_ENV]) {
        // Step 2: close active target & runtime without dropping the still-alive empty databases[0].
        await Promise.allSettled([target.close(), runtime!.close()])
        runtime = undefined
        // Step 3: materialize job-local cluster template & clone with 16x 55006 retry.
        let cloned: FixtureDatabase | null = null
        try {
          const templateName = await ensureV3HeadClusterTemplate(
            sourceUrl,
            targetHead,
            generationId,
          )
          cloned = await cloneV3HeadFromClusterTemplate(sourceUrl, templateName)
        } catch {
          cloned = null
        }
        if (cloned) {
          // Step 4a: template clone succeeded — drop old databases[0], swap, reopen runtime & target.
          const previous = databases[0]
          databases[0] = cloned
          if (previous) await previous.drop().catch(() => {})
          runtime = open(0)
          target = openConversionTarget({ runtime })
          await target.execute('SELECT 1')
          return
        }
        // Step 4b: fallback — reopen surviving empty databases[0] and install live.
        runtime = open(0)
        target = openConversionTarget({ runtime })
      }
      await installHistoryHead(postgresqlHistorySession(runtime!.providerPool()), options)
    },
    async installTargetFromTemplate(request) {
      const isCanonicalConversion =
        provider === 'postgresql' &&
        request.initialize === undefined &&
        request.head === head &&
        digestSchemaContract(request.metaTables) === EPOCH2_META_DIGEST &&
        Boolean(sourceUrl) &&
        Boolean(process.env[TEST_FIXTURE_CACHE_ENV])

      if (!isCanonicalConversion) {
        return await installConversionTarget(target, request)
      }

      verifyHistoryVersion(request.head)
      await Promise.allSettled([target.close(), runtime!.close()])
      runtime = undefined
      let cloned: FixtureDatabase | null = null
      try {
        const templateName = await ensureV3ConversionTargetClusterTemplate(
          sourceUrl!,
          request.head,
          request.metaTables,
        )
        cloned = await cloneV3HeadFromClusterTemplate(sourceUrl!, templateName)
      } catch {
        cloned = null
      }
      if (!cloned) {
        runtime = open(0)
        target = openConversionTarget({ runtime })
        return await installConversionTarget(target, request)
      }
      const previous = databases[0]
      databases[0] = cloned
      if (previous) await previous.drop().catch(() => {})
      runtime = open(0)
      target = openConversionTarget({ runtime })
      await target.transaction(async (tx) => {
        await tx.execute(
          'UPDATE "agent_workflow_meta"."first_write" SET generation_id = $1 WHERE generation_id = $2',
          [request.generationId, V3_CONV_TEMPLATE_GENERATION_ID],
        )
        await tx.execute('UPDATE "agent_workflow_meta"."schema_history" SET applied_at = $1', [
          request.now,
        ])
      })
      const deferred = request.head.postgresql.head.filter(
        (statement) => statement.kind === 'constraint' && statement.logicalId.includes(':fk:'),
      )
      return { deferred }
    },
    admit: () =>
      provider === 'sqlite'
        ? admitHistory(sqliteHistorySession(database!), {
            binary: targetHead,
            catalogCache: cache,
            metaTables: EPOCH2_META_TABLES,
          })
        : admitHistory(postgresqlHistorySession(runtime!.providerPool()), {
            binary: targetHead,
            catalogCache: cache,
            metaTables: EPOCH2_META_TABLES,
          }),
    async input(options = {}) {
      const input = await integrationInput(source, options)
      readers.add(input.source)
      return {
        ...input,
        ...options,
        targetGeneration: generationId,
        scratchRoot: join(appHome, 'scratch'),
      }
    },
  })
}
