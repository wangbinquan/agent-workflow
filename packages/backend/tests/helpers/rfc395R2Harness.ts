import { SQL } from 'bun'
import { postgresqlHistorySession } from '@/platform/persistence/postgresql/historySession'
import { sqliteHistorySession } from '@/platform/persistence/sqlite/historySession'
// RFC-395: native fixtures do not install an unused application database around every generation.
import { afterAll, afterEach, beforeAll, beforeEach, describe } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import {
  resolveTestProviders,
  resolvePostgresqlTestUrlEnv,
  closePostgresqlFixtureDatabases,
  type ProviderHarness,
} from './eachProvider'
import { Rfc395FixtureGeneration, type FixtureResetStrategy } from './rfc395FixtureGeneration'
import {
  createRfc395FixtureDatabase,
  createRfc395FixtureRuntime,
  type FixtureDatabase,
} from './rfc395FixturePostgresql'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type {
  PostgresqlPool,
  PostgresqlDatabaseRuntime,
} from '@/platform/persistence/postgresqlRuntime'
import {
  postgresqlHistoryConnection,
  type HistoryConnection,
} from '@/platform/persistence/schema/history/connection'
import {
  applyHistoryVersion,
  type ApplyHistoryOptions,
  installHistoryHead,
  type InstallHistoryHeadOptions,
} from '@/platform/persistence/schema/history/apply'
import {
  HistoryCatalogCache,
  compilePostgresqlHistoryCatalog,
  postgresqlCatalogLoader,
  verifyPostgresqlCatalogArtifact,
  type PostgresqlCatalogArtifact,
} from '@/platform/persistence/schema/history/catalog'
import { HISTORY_META_TABLES } from '@/platform/persistence/schema/history/meta'
import { admitHistory } from '@/platform/persistence/schema/history/admission'
import type { HistoryVersion } from '@/platform/persistence/schema/history/types'
import { withOpSourceCatalogBuildLock } from '@/platform/persistence/migration/freeze/sourceManifest'
import { TEST_FIXTURE_CACHE_ENV } from './testFixtureCache'

function resolveJobLocalR2CatalogCacheFile(
  planDigest: string,
  postgresqlMajor: number,
): string | null {
  const root = process.env[TEST_FIXTURE_CACHE_ENV]?.trim()
  if (!root || !isAbsolute(root)) return null
  return join(
    root,
    'r2-history-catalogs',
    `r2-history-catalog-${planDigest.replace(/^sha256:/, '')}-pg${postgresqlMajor}.json`,
  )
}

export interface R2Harness {
  readonly provider: DatabaseProvider
  readonly native: HistoryConnection
  readonly sqlite: Database
  readonly sqlitePath: string
  readonly runtime: PostgresqlDatabaseRuntime
  readonly pool: PostgresqlPool
  readonly cache: HistoryCatalogCache
  table(name: string): string
  apply(version: HistoryVersion, options?: Omit<ApplyHistoryOptions, 'version'>): Promise<boolean>
  admit(binary: HistoryVersion): Promise<HistoryVersion>
  transaction<T>(body: (connection: HistoryConnection) => Promise<T>): Promise<T>
}
export interface R2TargetHarness extends R2Harness {
  readonly referencePool: PostgresqlPool
  /** RFC-635: Lazily creates the owned PG reference database/runtime only on catalog/manifest cache miss. */
  ensureReferencePool(): Promise<PostgresqlPool>
  /** RFC-635: Base PG URL for lightweight read-only server identity queries. */
  readonly referenceIdentityUrl?: string
  installFixture(key: string, install: () => Promise<void>): Promise<void>
  afterTest(cleanup: () => Promise<void>): void
  catalog(version: HistoryVersion): Promise<PostgresqlCatalogArtifact>
  installHead(
    version: HistoryVersion,
    options?: Partial<Omit<InstallHistoryHeadOptions, 'version'>>,
  ): Promise<void>
}
export type SourceFixtureMode = 'eager' | 'none'

export interface R2FixtureOptions {
  readonly initialFixtureKey?: () => Promise<string>
  readonly resetStrategy?: FixtureResetStrategy
  readonly sourceMode?: SourceFixtureMode
}

export function describeR2Providers(
  name: string,
  body: (harness: R2TargetHarness) => void,
  initialFixtureKey?: () => Promise<string>,
  resetStrategy: FixtureResetStrategy = 'clone',
  sourceMode: SourceFixtureMode = 'eager',
): void {
  for (const provider of resolveTestProviders(process.env))
    describe(`${name} [${provider}]`, () =>
      describe('empty target generation', () =>
        body(createR2TargetHarness(provider, initialFixtureKey, resetStrategy, sourceMode))))
}

/** Existing application/target parity tests still own their application harness. */
export function withR2TargetHarness(
  harness: ProviderHarness,
  body: (target: R2TargetHarness) => void,
  options?: { readonly resetStrategy?: FixtureResetStrategy },
): void {
  describe('empty target generation', () =>
    body(
      createR2TargetHarness(() => harness.capabilities.provider, undefined, options?.resetStrategy),
    ))
}

// RFC-696 T2a: Process-local immutable PG history catalog artifacts keyed by `(planDigest, pgMajor)`
// so multiple files inside `shared-pg-migration-v2v3-*` reuse already-verified catalog artifacts in RAM.
const moduleLevelR2CatalogArtifacts = new Map<string, PostgresqlCatalogArtifact>()

const postgresqlServerMajorCache = new Map<string, Promise<number>>()

function readPostgresqlServerMajor(url: string): Promise<number> {
  const cached = postgresqlServerMajorCache.get(url)
  if (cached) return cached
  const pending = (async () => {
    const conn = new SQL(url, { max: 1, idleTimeout: 0, connectionTimeout: 10 })
    try {
      const rows = (await conn.unsafe(
        "SELECT current_setting('server_version_num') AS version",
      )) as { version?: unknown }[] | undefined
      const serverVersion = Number(rows?.[0]?.version)
      return Number.isSafeInteger(serverVersion) ? Math.floor(serverVersion / 10_000) : 0
    } finally {
      await conn.close({ timeout: 5 })
    }
  })().catch((error: unknown) => {
    postgresqlServerMajorCache.delete(url)
    throw error
  })
  postgresqlServerMajorCache.set(url, pending)
  return pending
}

function createR2TargetHarness(
  selection: DatabaseProvider | (() => DatabaseProvider),
  initialFixtureKey?: () => Promise<string>,
  resetStrategy: FixtureResetStrategy = 'clone',
  sourceMode: SourceFixtureMode = 'eager',
): R2TargetHarness {
  if (sourceMode === 'none') {
    const provider: DatabaseProvider = typeof selection === 'string' ? selection : selection()
    const cleanups: (() => Promise<void>)[] = []
    const disabled = (member: string): never => {
      throw new Error(
        `R2 source fixture is disabled (sourceMode: 'none'); cannot access '${member}'`,
      )
    }
    afterEach(async () => {
      const results = await Promise.allSettled(cleanups.map((cleanup) => cleanup()))
      const errors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason as unknown] : [],
      )
      if (errors.length) throw new AggregateError(errors, 'R2 fixture cleanup')
    }, 30_000)
    return {
      get provider() {
        return provider
      },
      get native() {
        return disabled('native')
      },
      get sqlite() {
        return disabled('sqlite')
      },
      get sqlitePath() {
        return disabled('sqlitePath')
      },
      get runtime() {
        return disabled('runtime')
      },
      get pool() {
        return disabled('pool')
      },
      get referencePool() {
        return disabled('referencePool')
      },
      ensureReferencePool() {
        return Promise.reject(
          new Error(
            "R2 source fixture is disabled (sourceMode: 'none'); cannot call 'ensureReferencePool'",
          ),
        )
      },
      get referenceIdentityUrl() {
        return undefined
      },
      get cache() {
        return disabled('cache')
      },
      installFixture() {
        return Promise.reject(
          new Error(
            "R2 source fixture is disabled (sourceMode: 'none'); cannot call 'installFixture'",
          ),
        )
      },
      afterTest(cleanup) {
        cleanups.push(cleanup)
      },
      table: (name) => (provider === 'sqlite' ? `"${name}"` : `"agent_workflow"."${name}"`),
      catalog() {
        return Promise.reject(
          new Error("R2 source fixture is disabled (sourceMode: 'none'); cannot call 'catalog'"),
        )
      },
      installHead() {
        return Promise.reject(
          new Error(
            "R2 source fixture is disabled (sourceMode: 'none'); cannot call 'installHead'",
          ),
        )
      },
      apply() {
        return Promise.reject(
          new Error("R2 source fixture is disabled (sourceMode: 'none'); cannot call 'apply'"),
        )
      },
      admit() {
        return Promise.reject(
          new Error("R2 source fixture is disabled (sourceMode: 'none'); cannot call 'admit'"),
        )
      },
      transaction() {
        return Promise.reject(
          new Error(
            "R2 source fixture is disabled (sourceMode: 'none'); cannot call 'transaction'",
          ),
        )
      },
    }
  }
  let provider: DatabaseProvider = typeof selection === 'string' ? selection : undefined!
  let root: string
  let generation: Rfc395FixtureGeneration
  let referenceDatabase: FixtureDatabase | undefined
  let reference: ReturnType<typeof createRfc395FixtureRuntime> | undefined
  let referenceOpening: Promise<ReturnType<typeof createRfc395FixtureRuntime>> | undefined
  const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
  const sourceUrl = urlEnv ? process.env[urlEnv] : undefined
  let cache: HistoryCatalogCache
  // Artifacts are immutable plan-digest values, not part of a test's mutable database state.
  const artifacts: PostgresqlCatalogArtifact[] = []
  const pendingCatalogs = new Map<string, Promise<PostgresqlCatalogArtifact>>()
  const cleanups: (() => Promise<void>)[] = []
  let initialization: Promise<void> | undefined
  const initializeGeneration = async () => {
    provider = typeof selection === 'string' ? selection : selection()
    root ??= mkdtempSync(join(tmpdir(), 'aw-rfc395-r2-'))
    generation ??= new Rfc395FixtureGeneration(provider, root, sourceUrl, undefined, resetStrategy)
    if (provider === 'postgresql' && !sourceUrl) {
      throw new Error('R2 PostgreSQL tests require AW_TEST_POSTGRESQL_URL or RFC357_DATABASE_URL')
    }
  }
  const ensureReference = async (): Promise<ReturnType<typeof createRfc395FixtureRuntime>> => {
    if (reference) return reference
    if (referenceOpening) return referenceOpening
    referenceOpening = (async () => {
      if (!sourceUrl)
        throw new Error('R2 PostgreSQL tests require AW_TEST_POSTGRESQL_URL or RFC357_DATABASE_URL')
      referenceDatabase ??= await createRfc395FixtureDatabase(sourceUrl)
      reference = createRfc395FixtureRuntime({
        generationId: 'dbg_rfc395_reference',
        config: {
          provider: 'postgresql',
          urlEnv: 'R2_REFERENCE_URL',
          poolMax: 1,
          connectTimeoutMs: 10_000,
          statementTimeoutMs: 30_000,
          idleTimeoutMs: 30_000,
        },
        env: { R2_REFERENCE_URL: referenceDatabase.url },
      })
      return reference
    })().finally(() => {
      referenceOpening = undefined
    })
    return referenceOpening
  }
  const initialize = () =>
    (initialization ??= initializeGeneration().finally(() => {
      initialization = undefined
    }))
  const catalog = (version: HistoryVersion): Promise<PostgresqlCatalogArtifact> => {
    const key = version.postgresql.digest
    const existing = artifacts.find((artifact) => artifact.planDigest === key)
    if (existing) return Promise.resolve(existing)
    const pending = pendingCatalogs.get(key)
    if (pending) return pending
    const compiling = (async () => {
      const compileFresh = async (): Promise<PostgresqlCatalogArtifact> => {
        const refRuntime = await ensureReference()
        const connection = await refRuntime.providerPool('migration').reserve()
        try {
          return await compilePostgresqlHistoryCatalog(connection, version.postgresql)
        } finally {
          connection.release()
        }
      }
      const postgresqlMajor = sourceUrl ? await readPostgresqlServerMajor(sourceUrl) : 0
      const moduleKey = `${key}\0${postgresqlMajor}`
      const moduleHit = moduleLevelR2CatalogArtifacts.get(moduleKey)
      if (moduleHit) {
        artifacts.push(moduleHit)
        return moduleHit
      }
      const cacheFile =
        postgresqlMajor > 0 ? resolveJobLocalR2CatalogCacheFile(key, postgresqlMajor) : null
      let artifact: PostgresqlCatalogArtifact
      if (!cacheFile) {
        artifact = await compileFresh()
      } else {
        const tryRead = (): PostgresqlCatalogArtifact | null => {
          try {
            const parsed = JSON.parse(
              readFileSync(cacheFile, 'utf8'),
            ) as PostgresqlCatalogArtifact | null
            if (!parsed) return null
            verifyPostgresqlCatalogArtifact(
              parsed,
              version.postgresql,
              HISTORY_META_TABLES,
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
      }
      moduleLevelR2CatalogArtifacts.set(moduleKey, artifact)
      artifacts.push(artifact)
      return artifact
    })().finally(() => pendingCatalogs.delete(key))
    pendingCatalogs.set(key, compiling)
    return compiling
  }
  // V1 can compile its immutable manifest before the first default-5s test starts.
  beforeAll(async () => {
    if (typeof selection === 'string') await initialize()
  }, 60_000)
  beforeEach(async () => {
    await initialize()
    await generation.reset(await initialFixtureKey?.())
    cache = new HistoryCatalogCache(postgresqlCatalogLoader(artifacts))
  }, 60_000)
  afterEach(async () => {
    const cancelled = await Promise.allSettled([
      generation?.cancelQueries(),
      reference?.cancelQueries(),
    ])
    const readers = await Promise.allSettled(cleanups.map((cleanup) => cleanup()))
    const closed = await Promise.allSettled([generation?.closeCurrent(), reference?.close()])
    reference = undefined
    const errors = [...cancelled, ...readers, ...closed].flatMap((result) =>
      result.status === 'rejected' ? [result.reason as unknown] : [],
    )
    if (errors.length) throw new AggregateError(errors, 'R2 fixture cleanup')
  }, 30_000)
  afterAll(async () => {
    await initialization?.catch(() => undefined)
    try {
      await closePostgresqlFixtureDatabases(
        [generation, reference].filter((value) => value !== undefined),
        referenceDatabase ? [referenceDatabase] : [],
      )
    } finally {
      if (root) rmSync(root, { recursive: true, force: true })
    }
  }, 90_000)
  return {
    get provider() {
      return provider
    },
    get native() {
      return generation.native
    },
    get sqlite() {
      return generation.sqlite
    },
    get sqlitePath() {
      return generation.sqlite.filename
    },
    get runtime() {
      return generation.runtime
    },
    get pool() {
      return generation.runtime.providerPool()
    },
    get referencePool() {
      if (!reference)
        throw new Error(
          'R2 referencePool is lazy; call ensureReferencePool() when compiling PostgreSQL catalogs',
        )
      return reference.providerPool('migration')
    },
    async ensureReferencePool() {
      const refRuntime = await ensureReference()
      return refRuntime.providerPool('migration')
    },
    get referenceIdentityUrl() {
      return provider === 'postgresql' ? sourceUrl : undefined
    },
    get cache() {
      return cache
    },
    installFixture: (key, install) => generation.install(key, install),
    afterTest: (cleanup) => {
      cleanups.push(cleanup)
    },
    table: (name) => (provider === 'sqlite' ? `"${name}"` : `"agent_workflow"."${name}"`),
    catalog,
    async installHead(version, options = {}) {
      if (provider === 'postgresql')
        version = { ...version, postgresqlCatalog: await catalog(version) }
      const input = {
        generationId: 'dbg_r2_install_head',
        installPath: 'test-baseline' as const,
        ...options,
        version,
      }
      if (provider === 'sqlite')
        await installHistoryHead(sqliteHistorySession(generation.sqlite), input)
      else
        await installHistoryHead(postgresqlHistorySession(generation.runtime.providerPool()), input)
    },
    apply: async (version, options = {}) => {
      if (provider === 'postgresql')
        version = { ...version, postgresqlCatalog: await catalog(version) }
      return await (provider === 'sqlite'
        ? applyHistoryVersion(sqliteHistorySession(generation.sqlite), { ...options, version })
        : applyHistoryVersion(postgresqlHistorySession(generation.runtime.providerPool()), {
            ...options,
            version,
          }))
    },
    admit: (binary) =>
      provider === 'sqlite'
        ? admitHistory(sqliteHistorySession(generation.sqlite), { binary, catalogCache: cache })
        : admitHistory(postgresqlHistorySession(generation.runtime.providerPool()), {
            binary,
            catalogCache: cache,
          }),
    async transaction(body) {
      const native = generation.native
      if (provider === 'sqlite') {
        const database = generation.sqlite
        database.exec('BEGIN')
        try {
          const value = await body(native)
          database.exec('COMMIT')
          return value
        } catch (error) {
          database.exec('ROLLBACK')
          throw error
        }
      }
      const connection = await generation.runtime.providerPool().reserve()
      try {
        return await connection.begin((transaction) =>
          body(postgresqlHistoryConnection(transaction)),
        )
      } finally {
        connection.release()
      }
    },
  }
}
