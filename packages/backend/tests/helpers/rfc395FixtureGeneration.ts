// Per-test native generations, with immutable per-suite installation templates.
import { SQL } from 'bun'
import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { migrationPostgresqlRuntime } from '@/platform/persistence/migration/freeze/postgresqlDatabases'
import {
  POSTGRESQL_SERIALIZATION_ATTEMPTS,
  retryPostgresqlSerialization,
} from '@/platform/persistence/postgresqlSerializationRetry'
import {
  postgresqlHistoryConnection,
  sqliteHistoryConnection,
  type HistoryConnection,
} from '@/platform/persistence/schema/history/connection'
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

export type FixtureResetStrategy = 'clone' | 'truncate'

interface PgTruncateBaseline {
  readonly key: string
  readonly ddlFingerprint: string
  readonly businessTables: readonly string[]
  readonly metaHash: string
}

function quotePgIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

export async function computePgDdlFingerprint(pool: {
  unsafe(query: string, params?: unknown[]): PromiseLike<readonly Record<string, unknown>[]>
}): Promise<{
  ddlFingerprint: string
  businessTables: string[]
  metaTables: string[]
}> {
  const [classes, attributes, constraints, indexes, triggers] = await Promise.all([
    pool.unsafe(
      `SELECT n.nspname, c.relname, c.relkind::text AS relkind
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta', 'public')
         AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
       ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C", c.relkind::text COLLATE "C"`,
    ),
    pool.unsafe(
      `SELECT n.nspname, c.relname, a.attnum, a.attname, format_type(a.atttypid, a.atttypmod) AS typ,
              a.attnotnull, a.atthasdef, a.attgenerated::text AS attgenerated, pg_get_expr(ad.adbin, ad.adrelid) AS defexpr
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
       WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta', 'public')
         AND c.relkind IN ('r', 'p')
         AND a.attnum > 0
         AND NOT a.attisdropped
       ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C", a.attnum`,
    ),
    pool.unsafe(
      `SELECT n.nspname, c.relname, con.conname, con.contype::text AS contype, pg_get_constraintdef(con.oid, true) AS condef
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta', 'public')
       ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C", con.conname COLLATE "C"`,
    ),
    pool.unsafe(
      `SELECT n.nspname, tc.relname AS table_name, ic.relname AS index_name,
              i.indisunique, i.indisprimary, pg_get_indexdef(i.indexrelid) AS idxdef
       FROM pg_index i
       JOIN pg_class tc ON tc.oid = i.indrelid
       JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = tc.relnamespace
       WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta', 'public')
       ORDER BY n.nspname COLLATE "C", tc.relname COLLATE "C", ic.relname COLLATE "C"`,
    ),
    pool.unsafe(
      `SELECT n.nspname, c.relname, t.tgname, pg_get_triggerdef(t.oid) AS tgdef
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE NOT t.tgisinternal
         AND n.nspname IN ('agent_workflow', 'agent_workflow_meta', 'public')
       ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C", t.tgname COLLATE "C"`,
    ),
  ])

  const ddlFingerprint = createHash('sha256')
    .update(JSON.stringify({ classes, attributes, constraints, indexes, triggers }))
    .digest('hex')

  const businessTables = classes
    .filter(
      (row) =>
        row['nspname'] === 'agent_workflow' && (row['relkind'] === 'r' || row['relkind'] === 'p'),
    )
    .map((row) => String(row['relname']))
    .sort((a, b) => a.localeCompare(b))

  const metaTables = classes
    .filter(
      (row) =>
        row['nspname'] === 'agent_workflow_meta' &&
        (row['relkind'] === 'r' || row['relkind'] === 'p'),
    )
    .map((row) => String(row['relname']))
    .sort((a, b) => a.localeCompare(b))

  return { ddlFingerprint, businessTables, metaTables }
}

async function computePgStructureAndMeta(pool: {
  unsafe(query: string, params?: unknown[]): PromiseLike<readonly Record<string, unknown>[]>
}): Promise<{
  ddlFingerprint: string
  businessTables: string[]
  metaHash: string
}> {
  const { ddlFingerprint, businessTables, metaTables } = await computePgDdlFingerprint(pool)

  const metaHasher = createHash('sha256')
  for (const table of metaTables) {
    const rows = await pool.unsafe(
      `SELECT row_to_json(t)::text AS r FROM "agent_workflow_meta".${quotePgIdent(table)} AS t ORDER BY row_to_json(t)::text COLLATE "C"`,
    )
    metaHasher.update(`${table}\0${JSON.stringify(rows.map((row) => row['r']))}\n`)
  }
  return { ddlFingerprint, businessTables, metaHash: metaHasher.digest('hex') }
}

async function capturePgTruncateBaseline(
  pool: {
    unsafe(query: string, params?: unknown[]): PromiseLike<readonly Record<string, unknown>[]>
  },
  key: string,
): Promise<PgTruncateBaseline | null> {
  const { ddlFingerprint, businessTables, metaHash } = await computePgStructureAndMeta(pool)
  if (businessTables.length === 0) return null
  // Verify every `agent_workflow` business table starts strictly empty so TRUNCATE restores exact baseline state.
  for (const table of businessTables) {
    const rows = await pool.unsafe(
      `SELECT 1 AS present FROM "agent_workflow".${quotePgIdent(table)} LIMIT 1`,
    )
    if (rows.length > 0) return null
  }
  return { key, ddlFingerprint, businessTables, metaHash }
}

const CLUSTER_TEMPLATE_KIND = 'pg-epoch1-r395-template'
const CLUSTER_TEMPLATE_BUSY_MAX_ATTEMPTS = 16
const CLUSTER_TEMPLATE_BUSY_BASE_DELAY_MS = 50
const CLUSTER_TEMPLATE_BUSY_MAX_DELAY_MS = 600
const CLUSTER_TEMPLATE_DRAIN_POLL_ATTEMPTS = 40
const CLUSTER_TEMPLATE_DRAIN_POLL_DELAY_MS = 25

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

function clusterTemplateIdentity(sourceUrl: string, key: string) {
  const parsedUrl = new URL(sourceUrl)
  const inputs = {
    format: 1 as const,
    protocol: parsedUrl.protocol,
    host: parsedUrl.host,
    username: parsedUrl.username,
    search: parsedUrl.search,
    key,
  }
  const cacheKey = fixtureCacheKey(CLUSTER_TEMPLATE_KIND, inputs)
  return {
    cacheKey,
    templateName: `aw_tpl_e1_${cacheKey.slice(0, 16)}`,
    inputs,
  }
}

async function waitForZeroClusterTemplateBackends(admin: SQL, databaseName: string): Promise<void> {
  for (let attempt = 0; attempt < CLUSTER_TEMPLATE_DRAIN_POLL_ATTEMPTS; attempt += 1) {
    const rows = (await admin.unsafe(
      'SELECT count(*)::int AS cnt FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [databaseName],
    )) as readonly Record<string, unknown>[]
    if (Number(rows[0]?.['cnt'] ?? 0) === 0) return
    await new Promise((resolve) => setTimeout(resolve, CLUSTER_TEMPLATE_DRAIN_POLL_DELAY_MS))
  }
}

async function cloneDatabaseFromClusterTemplate(
  sourceUrl: string,
  templateName: string,
): Promise<FixtureDatabase | null> {
  const url = new URL(sourceUrl)
  const prefix = url.pathname
    .slice(1)
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .slice(0, 16)
  const name = `${prefix}_r395_${randomUUID().replaceAll('-', '')}`
  const adminUrl = new URL(sourceUrl)
  adminUrl.searchParams.set(
    'options',
    `${adminUrl.searchParams.get('options') ?? ''} -c statement_timeout=30000 -c lock_timeout=30000`.trim(),
  )
  const admin = new SQL(adminUrl.toString(), { max: 1, idleTimeout: 0, connectionTimeout: 10 })
  let cloned = false
  try {
    for (let attempt = 1; attempt <= CLUSTER_TEMPLATE_BUSY_MAX_ATTEMPTS; attempt += 1) {
      try {
        await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${templateName}"`)
        cloned = true
        break
      } catch (error) {
        const code = postgresqlErrorCode(error)
        if (code === '3D000') return null
        if (code === '55006' && attempt < CLUSTER_TEMPLATE_BUSY_MAX_ATTEMPTS) {
          const delayMs =
            Math.min(
              CLUSTER_TEMPLATE_BUSY_MAX_DELAY_MS,
              Math.round(CLUSTER_TEMPLATE_BUSY_BASE_DELAY_MS * Math.pow(1.28, attempt - 1)),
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

async function publishClusterTemplateFromPhysical(
  sourceUrl: string,
  physical: FixtureDatabase,
  key: string,
): Promise<string> {
  const { templateName, inputs } = clusterTemplateIdentity(sourceUrl, key)
  await materializeTestFixtureBytes({
    kind: CLUSTER_TEMPLATE_KIND,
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
        await waitForZeroClusterTemplateBackends(admin, templateName)
        await admin.unsafe(`DROP DATABASE IF EXISTS "${templateName}"`)
        await admin.unsafe(`CREATE DATABASE "${templateName}" TEMPLATE "${physical.name}"`)
        return new TextEncoder().encode(JSON.stringify({ version: 1, templateName }))
      } finally {
        await admin.close({ timeout: 5 })
      }
    },
  })
  return templateName
}

export class Rfc395FixtureGeneration {
  private database: Database | undefined
  private runtimeValue: (PostgresqlDatabaseRuntime & { cancelQueries(): Promise<void> }) | undefined
  private physical: FixtureDatabase | undefined
  private readonly templates = new Map<string, Buffer | FixtureDatabase>()
  private readonly sharedClusterTemplates = new Map<string, string>()
  private installed = false
  private installedKey: string | undefined
  private truncateBaseline: PgTruncateBaseline | undefined
  private truncatePreserved = false
  private initialTemplate: { key: string; prepared: boolean } | undefined
  private stopping = false
  private pending: Promise<void> | undefined

  private assertRunning(): void {
    if (this.stopping) throw new Error('RFC-395 fixture setup was cancelled')
  }
  private run(work: () => Promise<void>): Promise<void> {
    if (this.pending) throw new Error('RFC-395 fixture installation is already in progress')
    const operation = work().finally(() => {
      if (this.pending === operation) this.pending = undefined
    })
    this.pending = operation
    return operation
  }
  private canUseSharedClusterTemplate(key: string): boolean {
    const cacheRoot = process.env[TEST_FIXTURE_CACHE_ENV]
    return (
      this.provider === 'postgresql' &&
      this.sourceUrl !== undefined &&
      this.createDatabase === createRfc395FixtureDatabase &&
      typeof cacheRoot === 'string' &&
      isAbsolute(cacheRoot) &&
      key.startsWith('sha256:')
    )
  }
  private resolveExistingClusterTemplateName(key: string): string | undefined {
    if (!this.canUseSharedClusterTemplate(key)) return undefined
    const known = this.sharedClusterTemplates.get(key)
    if (known) return known
    const cacheRoot = process.env[TEST_FIXTURE_CACHE_ENV]!
    const { cacheKey, templateName } = clusterTemplateIdentity(this.sourceUrl!, key)
    if (existsSync(join(cacheRoot, `${CLUSTER_TEMPLATE_KIND}-${cacheKey}`, 'manifest.json'))) {
      this.sharedClusterTemplates.set(key, templateName)
      return templateName
    }
    return undefined
  }

  constructor(
    readonly provider: DatabaseProvider,
    private readonly root: string,
    private readonly sourceUrl: string | undefined,
    private readonly createDatabase = createRfc395FixtureDatabase,
    private readonly resetStrategy: FixtureResetStrategy = 'clone',
  ) {}

  get sqlite(): Database {
    if (!this.database) throw new Error('Not a live SQLite fixture')
    return this.database
  }
  get runtime(): PostgresqlDatabaseRuntime {
    if (!this.runtimeValue) throw new Error('Not a live PostgreSQL fixture')
    return this.runtimeValue
  }
  get native(): HistoryConnection {
    return this.provider === 'sqlite'
      ? sqliteHistoryConnection(this.sqlite)
      : postgresqlHistoryConnection(this.runtime.providerPool())
  }
  private openSqlite(path: string): void {
    this.database = new Database(path)
    this.database.exec('PRAGMA foreign_keys = ON')
  }
  private openPostgresql(): void {
    const runtime = createRfc395FixtureRuntime({
      generationId: 'dbg_rfc395_r2_engine',
      config: {
        provider: 'postgresql',
        urlEnv: 'R2_ENGINE_URL',
        poolMax: 2,
        connectTimeoutMs: 10_000,
        statementTimeoutMs: 30_000,
        idleTimeoutMs: 30_000,
      },
      env: { R2_ENGINE_URL: this.physical!.url },
    })
    this.runtimeValue = {
      ...migrationPostgresqlRuntime(runtime),
      cancelQueries: runtime.cancelQueries,
    }
  }
  /** Opt in only when the first install key is known before allocating the generation. */
  reset(initialTemplateKey?: string): Promise<void> {
    return this.run(async () => {
      // A rejected overlapping reset must not clear another operation's cancellation.
      this.stopping = false
      if (
        this.resetStrategy === 'truncate' &&
        this.provider === 'postgresql' &&
        this.truncatePreserved &&
        this.physical !== undefined &&
        initialTemplateKey !== undefined &&
        initialTemplateKey === this.installedKey &&
        this.truncateBaseline?.key === initialTemplateKey
      ) {
        this.truncatePreserved = false
        try {
          this.openPostgresql()
          const pool = this.runtimeValue!.providerPool()
          const current = await computePgStructureAndMeta(pool)
          const baseline = this.truncateBaseline
          if (
            current.ddlFingerprint === baseline.ddlFingerprint &&
            current.metaHash === baseline.metaHash &&
            baseline.businessTables.length > 0
          ) {
            const tableList = baseline.businessTables
              .map((table) => `"agent_workflow".${quotePgIdent(table)}`)
              .join(', ')
            for (let attempt = 0; attempt < POSTGRESQL_SERIALIZATION_ATTEMPTS; attempt += 1) {
              try {
                await pool.unsafe(`TRUNCATE TABLE ${tableList} RESTART IDENTITY CASCADE`)
                break
              } catch (error) {
                if (!(await retryPostgresqlSerialization(attempt, error))) throw error
              }
            }
            this.assertRunning()
            this.initialTemplate = { key: initialTemplateKey, prepared: true }
            this.installed = false
            return
          }
        } catch {
          // Fail closed: fall back to full clone/recreate on any DDL/meta drift or truncate error.
        }
        await this.disposeCurrent()
      } else {
        this.truncatePreserved = false
        await this.disposeCurrent()
      }
      this.assertRunning()
      this.installed = false
      this.installedKey = undefined
      const cached =
        initialTemplateKey === undefined ? undefined : this.templates.get(initialTemplateKey)
      if (this.provider === 'sqlite') {
        this.initialTemplate =
          initialTemplateKey === undefined
            ? undefined
            : { key: initialTemplateKey, prepared: cached !== undefined }
        const path = join(this.root, `${crypto.randomUUID()}.sqlite`)
        if (Buffer.isBuffer(cached)) writeFileSync(path, cached)
        this.openSqlite(path)
      } else {
        if (!this.sourceUrl) throw new Error('PostgreSQL fixture requires a test database URL')
        let prepared = cached !== undefined
        if (cached && !Buffer.isBuffer(cached)) {
          this.physical = await this.createDatabase(this.sourceUrl, cached)
        } else {
          const clusterTemplateName =
            initialTemplateKey === undefined
              ? undefined
              : this.resolveExistingClusterTemplateName(initialTemplateKey)
          const cloned = clusterTemplateName
            ? await cloneDatabaseFromClusterTemplate(this.sourceUrl, clusterTemplateName)
            : null
          if (cloned) {
            this.physical = cloned
            prepared = true
          } else {
            if (clusterTemplateName && initialTemplateKey !== undefined)
              this.sharedClusterTemplates.delete(initialTemplateKey)
            this.physical = await this.createDatabase(this.sourceUrl, undefined)
          }
        }
        this.initialTemplate =
          initialTemplateKey === undefined ? undefined : { key: initialTemplateKey, prepared }
        this.assertRunning()
        this.openPostgresql()
      }
    })
  }
  /** A second install in one test is an upgrade of its current rows, never a snapshot reset. */
  install(key: string, install: () => Promise<void>): Promise<void> {
    this.assertRunning()
    return this.run(async () => {
      await this.installSnapshot(key, install)
    })
  }
  private async ensureTruncateBaselineCaptured(key: string): Promise<void> {
    if (this.resetStrategy !== 'truncate' || this.provider !== 'postgresql' || !this.runtimeValue)
      return
    if (this.truncateBaseline?.key === key) return
    try {
      const captured = await capturePgTruncateBaseline(this.runtimeValue.providerPool(), key)
      this.truncateBaseline = captured ?? undefined
    } catch {
      this.truncateBaseline = undefined
    }
  }
  private async installSnapshot(key: string, install: () => Promise<void>): Promise<void> {
    if (this.installed) return await install()
    if (this.initialTemplate && key !== this.initialTemplate.key)
      throw new Error(
        `RFC-395 initial fixture key mismatch: expected ${this.initialTemplate.key}, received ${key}`,
      )
    if (this.initialTemplate?.prepared) {
      await this.ensureTruncateBaselineCaptured(key)
      this.assertRunning()
      this.initialTemplate = undefined
      this.installedKey = key
      this.installed = true
      return
    }
    const cached = this.templates.get(key)
    if (cached) {
      if (Buffer.isBuffer(cached)) {
        const path = this.sqlite.filename
        this.sqlite.close()
        writeFileSync(path, cached)
        this.openSqlite(path)
      } else {
        await this.disposeCurrent()
        this.assertRunning()
        this.physical = await this.createDatabase(this.sourceUrl!, cached)
        this.assertRunning()
        this.openPostgresql()
      }
    } else {
      const existingClusterTemplate = this.resolveExistingClusterTemplateName(key)
      let clonedFromCluster: FixtureDatabase | null = null
      let clusterTemplateMissed = false
      if (existingClusterTemplate) {
        await this.disposeCurrent()
        this.assertRunning()
        clonedFromCluster = await cloneDatabaseFromClusterTemplate(
          this.sourceUrl!,
          existingClusterTemplate,
        )
        if (clonedFromCluster) {
          this.physical = clonedFromCluster
          this.assertRunning()
          this.openPostgresql()
        } else {
          clusterTemplateMissed = true
          this.sharedClusterTemplates.delete(key)
          this.physical = await this.createDatabase(this.sourceUrl!, undefined)
          this.assertRunning()
          this.openPostgresql()
        }
      }
      if (!clonedFromCluster) {
        await install()
        this.assertRunning()
        if (this.provider === 'sqlite') this.templates.set(key, this.sqlite.serialize())
        else {
          // CREATE DATABASE ... TEMPLATE requires zero sessions on the source database.
          await this.runtime.close()
          this.runtimeValue = undefined
          try {
            if (!clusterTemplateMissed && this.canUseSharedClusterTemplate(key)) {
              try {
                const templateName = await publishClusterTemplateFromPhysical(
                  this.sourceUrl!,
                  this.physical!,
                  key,
                )
                this.sharedClusterTemplates.set(key, templateName)
              } catch {
                // Fall back to a per-suite private template if shared cluster publication fails.
                this.templates.set(key, await this.createDatabase(this.sourceUrl!, this.physical))
              }
            } else {
              this.templates.set(key, await this.createDatabase(this.sourceUrl!, this.physical))
            }
          } finally {
            if (!this.stopping) this.openPostgresql()
          }
        }
      }
    }
    await this.ensureTruncateBaselineCaptured(key)
    this.assertRunning()
    this.initialTemplate = undefined
    this.installedKey = key
    this.installed = true
  }
  private async disposeCurrent(): Promise<void> {
    this.truncatePreserved = false
    this.database?.close()
    this.database = undefined
    try {
      await this.runtimeValue?.close()
    } finally {
      this.runtimeValue = undefined
      await this.physical?.drop()
      this.physical = undefined
    }
  }
  async closeCurrent(): Promise<void> {
    const hadPending = this.pending !== undefined
    if (
      this.resetStrategy === 'truncate' &&
      this.provider === 'postgresql' &&
      !this.stopping &&
      !hadPending &&
      this.physical !== undefined &&
      this.installed &&
      this.installedKey !== undefined &&
      this.truncateBaseline?.key === this.installedKey
    ) {
      const closed = await Promise.allSettled([this.runtimeValue?.close()])
      this.runtimeValue = undefined
      const errors = closed.flatMap((result) =>
        result.status === 'rejected' ? [result.reason as unknown] : [],
      )
      if (errors.length === 0) {
        this.truncatePreserved = true
        return
      }
      await this.disposeCurrent().catch(() => undefined)
      throw new AggregateError(errors, 'RFC-395 current fixture cleanup')
    }
    this.stopping = true
    // Setup may be between CREATE DATABASE and assigning the result. Drain it before DROP.
    const closed = await Promise.allSettled([this.runtimeValue?.close()])
    await this.pending?.catch(() => undefined)
    const disposed = await Promise.allSettled([this.disposeCurrent()])
    const errors = [...closed, ...disposed].flatMap((result) =>
      result.status === 'rejected' ? [result.reason as unknown] : [],
    )
    if (errors.length) throw new AggregateError(errors, 'RFC-395 current fixture cleanup')
  }
  async cancelQueries(): Promise<void> {
    await this.runtimeValue?.cancelQueries()
  }
  async close(): Promise<void> {
    this.stopping = true
    this.truncatePreserved = false
    const current = await Promise.allSettled([this.closeCurrent()])
    const results = [
      ...current,
      ...(await Promise.allSettled(
        [...this.templates.values()].flatMap((template) =>
          Buffer.isBuffer(template) ? [] : [template.drop()],
        ),
      )),
    ]
    this.templates.clear()
    this.sharedClusterTemplates.clear()
    this.truncateBaseline = undefined
    this.installedKey = undefined
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason as unknown] : [],
    )
    if (errors.length) throw new AggregateError(errors, 'RFC-395 fixture generations cleanup')
  }
}
