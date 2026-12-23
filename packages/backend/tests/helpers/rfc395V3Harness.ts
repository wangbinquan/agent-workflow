import { SQL } from 'bun'
import { postgresqlHistorySession } from '@/platform/persistence/postgresql/historySession'
import { sqliteHistorySession } from '@/platform/persistence/sqlite/historySession'
// V3 fixtures keep the frozen source and an independently empty target alive together.
import { afterAll, afterEach, beforeEach, describe } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/infrastructure/persistence/migrationMetaTables'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import {
  createPostgresqlDatabaseRuntime,
  type PostgresqlDatabaseRuntime,
  type PostgresqlPool,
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
  installConversionHistoryHead,
  installHistoryHead,
} from '@/platform/persistence/schema/history/apply'
import {
  initializeFirstWriteMarker,
  installTargetSentinel,
} from '@/platform/persistence/schema/history/markers'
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
import type { SourceFixtureMode } from './rfc395R2Harness'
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
  buildRfc395FixtureDatabaseName,
  createRfc395FixtureDatabase,
  createRfc395FixtureRuntime,
  postgresqlFixtureClusterCacheKey,
  type FixtureDatabase,
} from './rfc395FixturePostgresql'
import { computePgDdlFingerprint } from './rfc395FixtureGeneration'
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
          await postgresqlHistorySession(templateRuntime.providerPool()).transaction((connection) =>
            installConversionHistoryHead(connection, {
              version: targetHead,
              metaTables,
              generationId: V3_CONV_TEMPLATE_GENERATION_ID,
              now: () => 0,
            }),
          )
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

interface V3ConvBaseline {
  readonly ddlFingerprint: string
  readonly businessTables: readonly string[]
  readonly metaTables: readonly string[]
  readonly schemaHistoryHash: string
  readonly baselineFkConstraints: ReadonlySet<string>
}

// RFC-696 T2a (B4): Module-level V3 conversion baseline & idle target DB pool keyed by
// `${postgresqlFixtureClusterCacheKey(sourceUrl)}\0${headDigest}\0${metaDigest}` (never `url.origin`).
const v3ConvBaselineCache = new Map<string, V3ConvBaseline>()
const v3IdleTargetPool = new Map<
  string,
  Array<{ db: FixtureDatabase; state: 'conv-template' | 'head-template' }>
>()

async function cloneV3HeadFromClusterTemplate(
  sourceUrl: string,
  templateName: string,
): Promise<FixtureDatabase | null> {
  const url = new URL(sourceUrl)
  const name = buildRfc395FixtureDatabaseName(sourceUrl, 'v3h')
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

/**
 * RFC-690 P1-10: Compile or load the cached PostgreSQL history catalog for a standalone
 * V3/Q3 fixture without coupling to `describeV3Providers`'s per-test singleton state.
 */
export async function loadV3HistoryCatalog(options: {
  readonly sourceUrl: string
  readonly head: HistoryVersion
  readonly pool: PostgresqlPool
}): Promise<PostgresqlCatalogArtifact> {
  const { sourceUrl, head, pool } = options
  const compileFresh = async (): Promise<PostgresqlCatalogArtifact> => {
    const refDb = await createRfc395FixtureDatabase(sourceUrl)
    const refRuntime = migrationPostgresqlRuntime(
      createRfc395FixtureRuntime({
        generationId: 'dbg_v3_standalone_ref',
        config: {
          provider: 'postgresql',
          urlEnv: 'V3_STANDALONE_REF_URL',
          poolMax: 2,
          connectTimeoutMs: 10_000,
          statementTimeoutMs: 30_000,
          idleTimeoutMs: 30_000,
        },
        env: { V3_STANDALONE_REF_URL: refDb.url },
      }),
    )
    try {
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
    } finally {
      await closePostgresqlFixtureDatabases([refRuntime], [refDb])
    }
  }
  const versionRows = await pool.unsafe("SELECT current_setting('server_version_num') AS version")
  const serverVersion = Number(versionRows[0]?.version)
  const postgresqlMajor = Number.isSafeInteger(serverVersion)
    ? Math.floor(serverVersion / 10_000)
    : 0
  const cacheFile =
    postgresqlMajor > 0
      ? resolveV3CatalogCacheFile(head.postgresql.digest, EPOCH2_META_DIGEST, postgresqlMajor)
      : null
  if (!cacheFile) return await compileFresh()

  const tryRead = (): PostgresqlCatalogArtifact | null => {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as PostgresqlCatalogArtifact | null
      if (!parsed) return null
      verifyPostgresqlCatalogArtifact(parsed, head.postgresql, EPOCH2_META_TABLES, postgresqlMajor)
      return parsed
    } catch {
      return null
    }
  }

  return await withOpSourceCatalogBuildLock(cacheFile, tryRead, async () => {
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
}

export interface StandaloneV3ConversionTarget {
  readonly target: ConversionTargetConnection
  readonly deferred: readonly HistoryStatement[]
  close(): Promise<void>
}

/**
 * Single SQLite database factory for V3/Q3 migration-target harnesses (keeps RFC-359 W5-T19f
 * engine-hardcoding ledger exact without adding duplicate `new Database(...)` call sites).
 */
export function openV3SqliteDatabase(sqlitePath: string): Database {
  return new Database(sqlitePath)
}

interface SqliteV3TargetTemplate {
  readonly path: string
  readonly deferred: readonly HistoryStatement[]
}

const sqliteV3TargetTemplateCache = new Map<string, Promise<SqliteV3TargetTemplate>>()
let sqliteV3TemplateRoot: string | undefined

function ensureSqliteV3TemplateRoot(): string {
  if (!sqliteV3TemplateRoot) {
    sqliteV3TemplateRoot = mkdtempSync(join(tmpdir(), 'aw-v3-sqlite-target-tpl-'))
    process.once('exit', () => {
      if (sqliteV3TemplateRoot) {
        rmSync(sqliteV3TemplateRoot, { recursive: true, force: true })
        sqliteV3TemplateRoot = undefined
      }
    })
  }
  return sqliteV3TemplateRoot
}

function wrapSqliteTargetDatabase(database: Database): ConversionTargetConnection {
  database.exec('PRAGMA foreign_keys = ON')
  const native = sqliteHistoryConnection(database)
  let closed = false
  return {
    ...native,
    async transaction(work) {
      database.exec('BEGIN IMMEDIATE')
      try {
        const result = await work(native)
        database.exec('COMMIT')
        return result
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
    },
    async close() {
      if (closed) return
      closed = true
      database.close()
    },
  }
}

function getOrBuildSqliteV3TargetTemplate(
  head: HistoryVersion,
  metaTables: readonly MetaTableDeclaration[],
): Promise<SqliteV3TargetTemplate> {
  const key = `${head.sqlite.digest}:${digestSchemaContract(metaTables)}`
  let pending = sqliteV3TargetTemplateCache.get(key)
  if (!pending) {
    pending = (async () => {
      const root = ensureSqliteV3TemplateRoot()
      const templatePath = join(
        root,
        `${createHash('sha256').update(key).digest('hex').slice(0, 16)}.sqlite`,
      )
      const database = openV3SqliteDatabase(templatePath)
      const target = wrapSqliteTargetDatabase(database)
      try {
        const { deferred } = await installConversionTarget(target, {
          head,
          metaTables,
          generationId: V3_CONV_TEMPLATE_GENERATION_ID,
          now: 1,
        })
        database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        return { path: templatePath, deferred }
      } finally {
        await target.close()
        rmSync(`${templatePath}-wal`, { force: true })
        rmSync(`${templatePath}-shm`, { force: true })
      }
    })().catch((error) => {
      sqliteV3TargetTemplateCache.delete(key)
      throw error
    })
    sqliteV3TargetTemplateCache.set(key, pending)
  }
  return pending
}

/**
 * RFC-690 P1-10 / RFC-705 T2a: Create an independent conversion target database for concurrent Q3 cases.
 * On SQLite, clones from an in-process immutable template built via `openV3SqliteDatabase` and
 * re-stamps `generation_id` + `applied_at` (zero new `new Database(` call sites).
 * On PostgreSQL, clones from the canonical conversion cluster template when `AW_TEST_FIXTURE_CACHE_DIR`
 * is configured, and cleanly falls back to live `installConversionTarget(...)` when unset or busy.
 */
export async function installStandaloneV3ConversionTarget(request: {
  readonly provider: DatabaseProvider
  readonly sourceUrl?: string
  readonly sqlitePath?: string
  readonly head: HistoryVersion
  readonly metaTables: readonly MetaTableDeclaration[]
  readonly generationId: string
  readonly now: number
}): Promise<StandaloneV3ConversionTarget> {
  if (request.provider === 'sqlite') {
    if (!request.sqlitePath)
      throw new Error('SQLite standalone conversion target requires sqlitePath')
    mkdirSync(dirname(request.sqlitePath), { recursive: true })
    const template = await getOrBuildSqliteV3TargetTemplate(request.head, request.metaTables)
    copyFileSync(template.path, request.sqlitePath)
    const database = openV3SqliteDatabase(request.sqlitePath)
    const target = wrapSqliteTargetDatabase(database)
    try {
      await target.transaction(async (tx) => {
        await tx.execute(
          'UPDATE "aw_meta_first_write" SET generation_id = ? WHERE generation_id = ?',
          [request.generationId, V3_CONV_TEMPLATE_GENERATION_ID],
        )
        await tx.execute('UPDATE "aw_meta_schema_history" SET applied_at = ?', [request.now])
      })
      return {
        target,
        deferred: template.deferred,
        close: () => target.close(),
      }
    } catch (error) {
      await target.close().catch(() => {})
      throw error
    }
  }

  if (!request.sourceUrl) {
    throw new Error('PostgreSQL standalone conversion target requires sourceUrl')
  }
  const openTargetForDb = (db: FixtureDatabase) => {
    const targetRuntime = migrationPostgresqlRuntime(
      createRfc395FixtureRuntime({
        generationId: request.generationId,
        config: {
          provider: 'postgresql',
          urlEnv: 'V3_TARGET_URL',
          poolMax: 2,
          connectTimeoutMs: 10_000,
          statementTimeoutMs: 30_000,
          idleTimeoutMs: 30_000,
        },
        env: { V3_TARGET_URL: db.url },
      }),
    )
    const target = openConversionTarget({ runtime: targetRuntime })
    let closed = false
    return {
      targetRuntime,
      target,
      close: async () => {
        if (closed) return
        closed = true
        await closePostgresqlFixtureDatabases([target, targetRuntime], [db])
      },
    }
  }

  const canUseTemplate =
    digestSchemaContract(request.metaTables) === EPOCH2_META_DIGEST &&
    Boolean(process.env[TEST_FIXTURE_CACHE_ENV])
  if (canUseTemplate) {
    verifyHistoryVersion(request.head)
    let cloned: FixtureDatabase | null = null
    try {
      const templateName = await ensureV3ConversionTargetClusterTemplate(
        request.sourceUrl,
        request.head,
        request.metaTables,
      )
      cloned = await cloneV3HeadFromClusterTemplate(request.sourceUrl, templateName)
    } catch {
      cloned = null
    }
    if (cloned) {
      const handle = openTargetForDb(cloned)
      try {
        await handle.target.transaction(async (tx) => {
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
        return {
          target: handle.target,
          deferred,
          close: handle.close,
        }
      } catch (error) {
        await handle.close().catch(() => {})
        throw error
      }
    }
  }

  // Local / non-cache / template-busy fallback: allocate a fresh DB and run live installation.
  const freshDb = await createRfc395FixtureDatabase(request.sourceUrl)
  const handle = openTargetForDb(freshDb)
  try {
    const { deferred } = await installConversionTarget(handle.target, {
      head: request.head,
      metaTables: request.metaTables,
      generationId: request.generationId,
      now: request.now,
    })
    return {
      target: handle.target,
      deferred,
      close: handle.close,
    }
  } catch (error) {
    await handle.close().catch(() => {})
    throw error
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
    /** Exercise the PG cluster-template path even when AW_TEST_FIXTURE_CACHE_DIR is unset. */
    forceTemplate?: boolean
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
  const sourceMode: SourceFixtureMode = options?.sourceMode ?? 'eager'
  describeV2Providers(
    name,
    (source) => {
      describe('same-provider target', () =>
        withV3Target(source, source.sourceHarness.provider, body, sourceMode))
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
  const sourceMode: SourceFixtureMode = options?.sourceMode ?? 'eager'
  describeV2Providers(
    name,
    (source) => {
      if (source.sourceHarness.provider === 'sqlite')
        describe('SQLite source to PostgreSQL target', () =>
          withV3Target(source, 'postgresql', body, sourceMode))
    },
    options,
  )
}

function withV3Target(
  source: V2Harness,
  provider: DatabaseProvider,
  body: (h: V3Harness) => void,
  sourceMode: SourceFixtureMode = 'eager',
): void {
  const sourceProvider = source.sourceHarness.provider
  const seededSource: V2Harness | undefined =
    sourceMode === 'none'
      ? undefined
      : {
          ...source,
          async install(which) {
            const version = await source.install(which)
            if (sourceProvider === 'postgresql') await seedFrozenPostgresqlSource(source, version)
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
  let rawRuntime: PostgresqlDatabaseRuntime | undefined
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
  let targetDbState: 'empty' | 'conv-template' | 'head-template' | 'dirty' = 'empty'
  let needsEmptyBeforeRawUse = false
  let emptyPromise: Promise<void> | undefined
  const v3ModulePoolKey = sourceUrl
    ? `${postgresqlFixtureClusterCacheKey(sourceUrl)}\0${head.postgresql.digest}\0${EPOCH2_META_DIGEST}`
    : undefined
  let convBaseline: V3ConvBaseline | undefined = v3ModulePoolKey
    ? v3ConvBaselineCache.get(v3ModulePoolKey)
    : undefined

  const quotePgIdent = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`

  const queryAgentWorkflowFkConstraints = async (
    pool: PostgresqlPool,
  ): Promise<Array<{ table: string; conname: string; key: string }>> => {
    const rows = await pool.unsafe(
      `SELECT c.relname AS table_name, con.conname
       FROM pg_catalog.pg_constraint con
       JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'agent_workflow' AND con.contype = 'f'
       ORDER BY c.relname COLLATE "C", con.conname COLLATE "C"`,
    )
    return rows.map((row) => {
      const table = String(row['table_name'])
      const conname = String(row['conname'])
      return { table, conname, key: `${table}\0${conname}` }
    })
  }

  const computeSchemaHistoryHash = async (pool: PostgresqlPool): Promise<string> => {
    const rows = await pool.unsafe(
      'SELECT row_to_json(t)::text AS r FROM "agent_workflow_meta"."schema_history" AS t',
    )
    const normalized = rows
      .map((row) => {
        const parsed = JSON.parse(String(row['r'])) as Record<string, unknown>
        delete parsed.applied_at
        return JSON.stringify(
          Object.fromEntries(Object.entries(parsed).sort(([a], [b]) => a.localeCompare(b))),
        )
      })
      .sort((a, b) => a.localeCompare(b))
    return createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
  }

  const ensureEmptyTarget = async (): Promise<void> => {
    if (!needsEmptyBeforeRawUse || !rawRuntime) return
    if (!emptyPromise) {
      emptyPromise = (async () => {
        const pool = rawRuntime!.providerPool()
        await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
        await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
        needsEmptyBeforeRawUse = false
        targetDbState = 'empty'
      })().finally(() => {
        emptyPromise = undefined
      })
    }
    await emptyPromise
  }

  const wrapRuntimeForLazyEmpty = (base: PostgresqlDatabaseRuntime): PostgresqlDatabaseRuntime => {
    const wrappedPools = new Map<string, PostgresqlPool>()
    const wrapPool = (role?: Parameters<PostgresqlDatabaseRuntime['providerPool']>[0]) => {
      const cacheKey = role ?? '__default__'
      const existing = wrappedPools.get(cacheKey)
      if (existing) return existing
      const rawPool = base.providerPool(role)
      const wrapped = new Proxy(rawPool, {
        get(target, prop, receiver) {
          if (prop === 'reserve') {
            return async (options?: Parameters<PostgresqlPool['reserve']>[0]) => {
              if (needsEmptyBeforeRawUse) await ensureEmptyTarget()
              return target.reserve(options)
            }
          }
          if (prop === 'unsafe') {
            return (
              query: Parameters<PostgresqlPool['unsafe']>[0],
              parameters?: Parameters<PostgresqlPool['unsafe']>[1],
            ) => {
              if (!needsEmptyBeforeRawUse) return target.unsafe(query, parameters)
              return {
                then(onfulfilled: unknown, onrejected: unknown) {
                  return ensureEmptyTarget()
                    .then(() => target.unsafe(query, parameters))
                    .then(
                      onfulfilled as ((value: unknown) => unknown) | undefined,
                      onrejected as ((reason: unknown) => unknown) | undefined,
                    )
                },
                values() {
                  return ensureEmptyTarget().then(() => target.unsafe(query, parameters).values())
                },
              }
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      })
      wrappedPools.set(cacheKey, wrapped)
      return wrapped
    }
    return {
      ...base,
      providerPool(role) {
        return wrapPool(role)
      },
      async readiness() {
        if (needsEmptyBeforeRawUse) await ensureEmptyTarget()
        return base.readiness()
      },
      health() {
        return base.health()
      },
      acquireMigrationAdvisoryLock(id) {
        return base.acquireMigrationAdvisoryLock(id)
      },
      close() {
        return base.close()
      },
    }
  }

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
    if (provider !== 'postgresql' || !rawRuntime)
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
    const versionRows = await rawRuntime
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
      database = openV3SqliteDatabase(path)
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
        const pooledEntry =
          process.env.AW_TEST_PG_SHARED_BATCH === '1' && v3ModulePoolKey
            ? v3IdleTargetPool.get(v3ModulePoolKey)?.pop()
            : undefined
        if (pooledEntry) {
          databases[0] = pooledEntry.db
          targetDbState = pooledEntry.state
          needsEmptyBeforeRawUse = true
          if (!convBaseline && v3ModulePoolKey) {
            convBaseline = v3ConvBaselineCache.get(v3ModulePoolKey)
          }
        } else {
          databases[0] = await createRfc395FixtureDatabase(sourceUrl)
          targetDbState = 'empty'
          needsEmptyBeforeRawUse = false
        }
      } else if (targetDbState === 'conv-template' || targetDbState === 'head-template') {
        // RFC-635 B3: Do not wastefully DROP SCHEMA CASCADE on a template-populated DB that is
        // about to be TRUNCATE-reused by canonical installTargetFromTemplate() or dropped by
        // installHead(). Any raw DB access transparently triggers ensureEmptyTarget() first.
        needsEmptyBeforeRawUse = true
      } else if (targetDbState === 'dirty') {
        const cleanupRuntime = open(0)
        try {
          const pool = cleanupRuntime.providerPool()
          await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
          await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
        } finally {
          await cleanupRuntime.close()
        }
        targetDbState = 'empty'
        needsEmptyBeforeRawUse = false
      }
      // Tests that exercise owned-runtime closure must not poison the next test.
      rawRuntime = open(0)
      runtime = wrapRuntimeForLazyEmpty(rawRuntime)
      if (needsEmptyBeforeRawUse) {
        let materializedTarget: ConversionTargetConnection | undefined
        const ensureTarget = (): ConversionTargetConnection =>
          (materializedTarget ??= openConversionTarget({ runtime: runtime! }))
        target = {
          provider: 'postgresql',
          execute: (sql, values) => ensureTarget().execute(sql, values),
          transaction: (work) => ensureTarget().transaction(work),
          close: async () => {
            if (materializedTarget) {
              const current = materializedTarget
              materializedTarget = undefined
              await current.close()
            }
          },
        }
      } else {
        target = openConversionTarget({ runtime })
        // Own asynchronous reservation/setup even when the test only inspects a pure plan.
        await target.execute('SELECT 1')
      }
    }
    cache = new HistoryCatalogCache(async () => catalog())
  }, 90000)
  afterEach(async () => {
    // A timed-out queued target operation must not prevent its physical pool from closing.
    const results = await Promise.allSettled([
      ...[...readers].map((reader) => reader.close()),
      ...[target, rawRuntime, reference].map((resource) => resource?.close()),
    ])
    readers.clear()
    if (targetDbState === 'empty') {
      // Conservative: a test that started on an empty DB may have created tables or schemas.
      targetDbState = 'dirty'
    }
    needsEmptyBeforeRawUse = false
    emptyPromise = undefined
    rawRuntime = undefined
    runtime = undefined
    reference = undefined
    if (appHome) rmSync(appHome, { recursive: true, force: true })
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason as unknown] : [],
    )
    if (errors.length) throw new AggregateError(errors, 'V3 fixture cleanup')
  }, 60000)
  afterAll(async () => {
    const reusableState =
      targetDbState === 'conv-template' || targetDbState === 'head-template' ? targetDbState : null
    const canReturnTarget =
      process.env.AW_TEST_PG_SHARED_BATCH === '1' &&
      v3ModulePoolKey !== undefined &&
      databases[0] !== undefined &&
      reusableState !== null
    const toDrop = canReturnTarget ? databases.slice(1) : databases
    if (canReturnTarget && reusableState !== null) {
      const bucket = v3IdleTargetPool.get(v3ModulePoolKey) ?? []
      bucket.push({ db: databases[0]!, state: reusableState })
      v3IdleTargetPool.set(v3ModulePoolKey, bucket)
    }
    await closePostgresqlFixtureDatabases(
      [rawRuntime, reference].filter((pool) => pool !== undefined),
      toDrop,
    )
  }, 90000)
  body({
    get source(): V2Harness {
      if (!seededSource) {
        throw new Error(
          "V3 source fixture is disabled (sourceMode: 'none'); cannot access 'source'",
        )
      }
      return seededSource
    },
    sourceProvider,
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
        // Step 2: close active target & runtime without dropping the still-alive databases[0].
        await Promise.allSettled([target.close(), rawRuntime!.close()])
        rawRuntime = undefined
        runtime = undefined
        needsEmptyBeforeRawUse = false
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
          rawRuntime = open(0)
          runtime = wrapRuntimeForLazyEmpty(rawRuntime)
          target = openConversionTarget({ runtime })
          targetDbState = 'head-template'
          await target.execute('SELECT 1')
          return
        }
        // Step 4b: fallback — reopen surviving databases[0], clean any residual schemas, and install live.
        rawRuntime = open(0)
        runtime = wrapRuntimeForLazyEmpty(rawRuntime)
        const pool = rawRuntime.providerPool()
        await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
        await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
        target = openConversionTarget({ runtime })
      } else if (needsEmptyBeforeRawUse) {
        await ensureEmptyTarget()
      }
      targetDbState = 'dirty'
      await installHistoryHead(postgresqlHistorySession(runtime!.providerPool()), options)
    },
    async installTargetFromTemplate(request) {
      const isCanonicalConversion =
        provider === 'postgresql' &&
        request.initialize === undefined &&
        request.head === head &&
        digestSchemaContract(request.metaTables) === EPOCH2_META_DIGEST &&
        Boolean(sourceUrl) &&
        (Boolean(process.env[TEST_FIXTURE_CACHE_ENV]) || request.forceTemplate === true)

      if (!isCanonicalConversion) {
        if (needsEmptyBeforeRawUse) await ensureEmptyTarget()
        targetDbState = 'dirty'
        return await installConversionTarget(target, request)
      }

      verifyHistoryVersion(request.head)
      const deferred = request.head.postgresql.head.filter(
        (statement) => statement.kind === 'constraint' && statement.logicalId.includes(':fk:'),
      )

      // RFC-635 B3 / RFC-691 T3c (M4): Reuse intact canonical conversion target DB via TRUNCATE
      // instead of DROP DATABASE + CREATE DATABASE TEMPLATE. When schema_history matches but the
      // previous test finalized deferred FKs, drop ONLY non-baseline `contype = 'f'` FKs in
      // `agent_workflow` in one transaction and fail-closed re-verify `ddlFingerprint` BEFORE
      // truncating; any mismatch falls back to a fresh cluster template clone.
      if (targetDbState === 'conv-template' && convBaseline && rawRuntime) {
        try {
          const pool = rawRuntime.providerPool()
          const [currentDdl, currentSchemaHistoryHash] = await Promise.all([
            computePgDdlFingerprint(pool),
            computeSchemaHistoryHash(pool),
          ])
          if (currentSchemaHistoryHash === convBaseline.schemaHistoryHash) {
            let ddlMatches = currentDdl.ddlFingerprint === convBaseline.ddlFingerprint
            if (!ddlMatches) {
              const currentFks = await queryAgentWorkflowFkConstraints(pool)
              const extraFks = currentFks.filter(
                (fk) => !convBaseline!.baselineFkConstraints.has(fk.key),
              )
              if (extraFks.length > 0) {
                const rawTargetForFkDrop = openConversionTarget({ runtime: rawRuntime })
                try {
                  await rawTargetForFkDrop.transaction(async (tx) => {
                    for (const fk of extraFks) {
                      await tx.execute(
                        `ALTER TABLE "agent_workflow".${quotePgIdent(fk.table)} DROP CONSTRAINT IF EXISTS ${quotePgIdent(fk.conname)}`,
                      )
                    }
                  })
                } finally {
                  await rawTargetForFkDrop.close()
                }
                const recheckedDdl = await computePgDdlFingerprint(pool)
                ddlMatches = recheckedDdl.ddlFingerprint === convBaseline.ddlFingerprint
              }
            }
            if (ddlMatches) {
              const [dirtyTableRows, allSeqRows] = await Promise.all([
                pool.unsafe(
                  `SELECT n.nspname, c.relname
                   FROM pg_class c
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                   WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta')
                     AND c.relkind IN ('r', 'p')
                     AND (c.relkind = 'p' OR pg_relation_size(c.oid) > 0)`,
                ),
                pool.unsafe(
                  `SELECT s.schemaname, s.sequencename, s.start_value::text AS start_value,
                          tn.nspname AS owner_schema, tc.relname AS owner_table
                   FROM pg_sequences s
                   JOIN pg_namespace sn ON sn.nspname = s.schemaname
                   JOIN pg_class sc ON sc.relnamespace = sn.oid AND sc.relname = s.sequencename AND sc.relkind = 'S'
                   LEFT JOIN pg_depend d ON d.objid = sc.oid AND d.deptype IN ('a', 'i')
                   LEFT JOIN pg_class tc ON tc.oid = d.refobjid
                   LEFT JOIN pg_namespace tn ON tn.oid = tc.relnamespace
                   WHERE s.schemaname IN ('agent_workflow', 'agent_workflow_meta')`,
                ),
              ])
              const tablesToTruncate = new Set<string>()
              for (const row of dirtyTableRows) {
                const schema = String(row['nspname'])
                const rel = String(row['relname'])
                if (schema === 'agent_workflow_meta' && rel === 'schema_history') continue
                tablesToTruncate.add(`${quotePgIdent(schema)}.${quotePgIdent(rel)}`)
              }
              const unownedSequences: string[] = []
              if (allSeqRows.length > 0) {
                const seqParts = allSeqRows.map((row) => {
                  const schema = String(row['schemaname'])
                  const name = String(row['sequencename'])
                  const key = `${schema}.${name}`
                  return (
                    `SELECT '${key.replaceAll("'", "''")}' AS seq_key, ` +
                    `last_value::text AS last_value, is_called ` +
                    `FROM ${quotePgIdent(schema)}.${quotePgIdent(name)}`
                  )
                })
                const seqStateRows = await pool.unsafe(seqParts.join(' UNION ALL '))
                const seqStates = new Map<string, { lastValue: string; isCalled: boolean }>()
                for (const row of seqStateRows) {
                  seqStates.set(String(row['seq_key']), {
                    lastValue: String(row['last_value']),
                    isCalled: Boolean(row['is_called']),
                  })
                }
                for (const row of allSeqRows) {
                  const schema = String(row['schemaname'])
                  const name = String(row['sequencename'])
                  const startValue = String(row['start_value'])
                  const state = seqStates.get(`${schema}.${name}`)
                  if (state && state.lastValue === startValue && !state.isCalled) continue
                  const ownerSchema = row['owner_schema'] ? String(row['owner_schema']) : null
                  const ownerTable = row['owner_table'] ? String(row['owner_table']) : null
                  if (ownerSchema && ownerTable) {
                    if (ownerSchema === 'agent_workflow_meta' && ownerTable === 'schema_history') {
                      unownedSequences.push(`${quotePgIdent(schema)}.${quotePgIdent(name)}`)
                      continue
                    }
                    tablesToTruncate.add(`${quotePgIdent(ownerSchema)}.${quotePgIdent(ownerTable)}`)
                  } else {
                    unownedSequences.push(`${quotePgIdent(schema)}.${quotePgIdent(name)}`)
                  }
                }
              }
              tablesToTruncate.add('"agent_workflow_meta"."first_write"')
              tablesToTruncate.add('"agent_workflow_meta"."schema_migrations"')
              const rawTarget = openConversionTarget({ runtime: rawRuntime })
              try {
                await rawTarget.transaction(async (tx) => {
                  if (tablesToTruncate.size > 0) {
                    await tx.execute(
                      `TRUNCATE TABLE ${[...tablesToTruncate].join(', ')} RESTART IDENTITY CASCADE`,
                    )
                  }
                  for (const seq of unownedSequences) {
                    await tx.execute(`ALTER SEQUENCE ${seq} RESTART`)
                  }
                  await initializeFirstWriteMarker(tx, request.generationId)
                  await installTargetSentinel(tx)
                  await tx.execute(
                    'UPDATE "agent_workflow_meta"."schema_history" SET applied_at = $1',
                    [request.now],
                  )
                })
              } finally {
                await rawTarget.close()
              }
              needsEmptyBeforeRawUse = false
              targetDbState = 'conv-template'
              return { deferred }
            }
          }
        } catch {
          // Fail closed: fall through to fresh clone from cluster template.
        }
      }

      await Promise.allSettled([target.close(), rawRuntime!.close()])
      rawRuntime = undefined
      runtime = undefined
      needsEmptyBeforeRawUse = false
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
        rawRuntime = open(0)
        runtime = wrapRuntimeForLazyEmpty(rawRuntime)
        const pool = rawRuntime.providerPool()
        await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
        await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
        target = openConversionTarget({ runtime })
        targetDbState = 'dirty'
        return await installConversionTarget(target, request)
      }
      const previous = databases[0]
      databases[0] = cloned
      if (previous) await previous.drop().catch(() => {})
      rawRuntime = open(0)
      runtime = wrapRuntimeForLazyEmpty(rawRuntime)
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
      if (!convBaseline) {
        try {
          const pool = rawRuntime.providerPool()
          const [{ ddlFingerprint, businessTables, metaTables }, schemaHistoryHash, baselineFks] =
            await Promise.all([
              computePgDdlFingerprint(pool),
              computeSchemaHistoryHash(pool),
              queryAgentWorkflowFkConstraints(pool),
            ])
          convBaseline = {
            ddlFingerprint,
            businessTables,
            metaTables,
            schemaHistoryHash,
            baselineFkConstraints: new Set(baselineFks.map((fk) => fk.key)),
          }
          if (v3ModulePoolKey) v3ConvBaselineCache.set(v3ModulePoolKey, convBaseline)
        } catch {
          convBaseline = undefined
        }
      }
      targetDbState = 'conv-template'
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
      if (sourceMode === 'none') {
        throw new Error("V3 source fixture is disabled (sourceMode: 'none'); cannot call 'input'")
      }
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
