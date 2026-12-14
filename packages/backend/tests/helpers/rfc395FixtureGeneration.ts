// Per-test native generations, with immutable per-suite installation templates.
import { SQL } from 'bun'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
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
  buildRfc395FixtureDatabaseName,
  createRfc395FixtureDatabase,
  createRfc395FixtureRuntime,
  postgresqlFixtureClusterCacheKey,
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

/**
 * RFC-691 T3c (B5): Process-local baseline cache strictly for content-addressed cluster templates
 * (`key.startsWith('sha256:')`). Caches both baseline objects and `null` results keyed by
 * `(sourceUrl host:port, key)` so non-content-addressed keys never collide across suites.
 */
const pgTruncateBaselineCache = new Map<string, PgTruncateBaseline | null>()

function pgTruncateBaselineCacheKey(sourceUrl: string, key: string): string {
  return `${postgresqlFixtureClusterCacheKey(sourceUrl)}\0${key}`
}

async function inspectPgSessionCleanliness(pool: {
  unsafe(query: string, params?: unknown[]): PromiseLike<readonly Record<string, unknown>[]>
}): Promise<{
  tempTables: number
  advisoryLocks: number
  externalBackends: number
  busyOtherBackends: number
  ownBackends: number
}> {
  const [row] = await pool.unsafe(
    `SELECT
       (SELECT count(*)::int FROM pg_catalog.pg_class WHERE relpersistence = 't') AS temp_tables,
       (SELECT count(*)::int
        FROM pg_catalog.pg_locks l
        JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
        WHERE a.datname = current_database() AND l.locktype = 'advisory') AS advisory_locks,
       (SELECT count(*)::int
        FROM pg_catalog.pg_stat_activity
        WHERE datname = current_database()
          AND backend_type = 'client backend'
          AND application_name <> current_setting('application_name')) AS external_backends,
       (SELECT count(*)::int
        FROM pg_catalog.pg_stat_activity
        WHERE datname = current_database()
          AND backend_type = 'client backend'
          AND pid <> pg_backend_pid()
          AND state <> 'idle') AS busy_other_backends,
       (SELECT count(*)::int
        FROM pg_catalog.pg_stat_activity
        WHERE datname = current_database()
          AND backend_type = 'client backend'
          AND application_name = current_setting('application_name')) AS own_backends`,
  )
  return {
    tempTables: Number(row?.['temp_tables'] ?? 1),
    advisoryLocks: Number(row?.['advisory_locks'] ?? 1),
    externalBackends: Number(row?.['external_backends'] ?? 1),
    busyOtherBackends: Number(row?.['busy_other_backends'] ?? 1),
    ownBackends: Number(row?.['own_backends'] ?? 0),
  }
}

async function discardAllPooledSessions(
  pool: {
    reserve(): Promise<{
      unsafe(query: string, params?: unknown[]): PromiseLike<readonly Record<string, unknown>[]>
      release(): void
    }>
  },
  count: number,
): Promise<void> {
  const reserved: Array<{
    unsafe(query: string, params?: unknown[]): PromiseLike<readonly Record<string, unknown>[]>
    release(): void
  }> = []
  try {
    for (let i = 0; i < count; i += 1) {
      reserved.push(await pool.reserve())
    }
    for (const conn of reserved) {
      // Reset all session GUCs, cursors, listeners, cached plans, sequences, and temp state
      // WITHOUT executing `DEALLOCATE ALL` (which `DISCARD ALL` runs and which invalidates
      // Bun.SQL's per-connection client-side prepared-statement cache -> PG error 26000).
      await conn.unsafe('RESET ALL')
      await conn.unsafe('CLOSE ALL')
      await conn.unsafe('UNLISTEN *')
      await conn.unsafe('DISCARD PLANS')
      await conn.unsafe('DISCARD SEQUENCES')
      await conn.unsafe('DISCARD TEMP')
    }
  } finally {
    for (const conn of reserved) {
      try {
        conn.release()
      } catch {
        // ignore
      }
    }
  }
}

async function truncateDirtyAgentWorkflowTablesAndSequences(pool: {
  unsafe(query: string, params?: unknown[]): PromiseLike<readonly Record<string, unknown>[]>
}): Promise<void> {
  // Run sequentially on the single warm connection so Bun.SQL does not open a 2nd pooled backend
  // (keeping `pg_stat_activity` backends === 1 for strict fail-closed session reuse).
  const dirtyTableRows = await pool.unsafe(
    `SELECT c.relname
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'agent_workflow'
       AND c.relkind IN ('r', 'p')
       AND (c.relkind = 'p' OR pg_catalog.pg_relation_size(c.oid) > 0)`,
  )
  const allSeqRows = await pool.unsafe(
    `SELECT s.schemaname, s.sequencename, s.start_value::text AS start_value,
            tn.nspname AS owner_schema, tc.relname AS owner_table
     FROM pg_catalog.pg_sequences s
     JOIN pg_catalog.pg_namespace sn ON sn.nspname = s.schemaname
     JOIN pg_catalog.pg_class sc ON sc.relnamespace = sn.oid AND sc.relname = s.sequencename AND sc.relkind = 'S'
     LEFT JOIN pg_catalog.pg_depend d ON d.objid = sc.oid AND d.deptype IN ('a', 'i')
     LEFT JOIN pg_catalog.pg_class tc ON tc.oid = d.refobjid
     LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid = tc.relnamespace
     WHERE s.schemaname = 'agent_workflow'`,
  )

  const tablesToTruncate = new Set<string>()
  for (const row of dirtyTableRows) {
    tablesToTruncate.add(`"agent_workflow".${quotePgIdent(String(row['relname']))}`)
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
      if (ownerSchema === 'agent_workflow' && ownerTable) {
        tablesToTruncate.add(`"agent_workflow".${quotePgIdent(ownerTable)}`)
      } else {
        unownedSequences.push(`${quotePgIdent(schema)}.${quotePgIdent(name)}`)
      }
    }
  }

  if (tablesToTruncate.size > 0) {
    const tableList = [...tablesToTruncate].join(', ')
    for (let attempt = 0; attempt < POSTGRESQL_SERIALIZATION_ATTEMPTS; attempt += 1) {
      try {
        await pool.unsafe(`TRUNCATE TABLE ${tableList} RESTART IDENTITY CASCADE`)
        break
      } catch (error) {
        if (!(await retryPostgresqlSerialization(attempt, error))) throw error
      }
    }
  }
  for (const seq of unownedSequences) {
    await pool.unsafe(`ALTER SEQUENCE ${seq} RESTART`)
  }
}

function quotePgIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

function parseJsonArrayColumn(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value as Record<string, unknown>[]
  if (typeof value === 'string') {
    const parsed = JSON.parse(value) as unknown
    if (Array.isArray(parsed)) return parsed as Record<string, unknown>[]
  }
  return []
}

export async function computePgDdlFingerprint(pool: {
  unsafe(query: string, params?: unknown[]): PromiseLike<readonly Record<string, unknown>[]>
}): Promise<{
  ddlFingerprint: string
  businessTables: string[]
  metaTables: string[]
}> {
  // RFC-704 T3a: coalesce the 5 pg_catalog structure queries into one CTE round trip on the
  // single warm connection (keeping `backends === 1` and preserving exact deterministic ordering).
  const rows = await pool.unsafe(
    `WITH
       classes AS (
         SELECT n.nspname, c.relname, c.relkind::text AS relkind
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta', 'public')
           AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
       ),
       attributes AS (
         SELECT n.nspname, c.relname, a.attnum, a.attname, format_type(a.atttypid, a.atttypmod) AS typ,
                a.attnotnull, a.atthasdef, a.attgenerated::text AS attgenerated, pg_get_expr(ad.adbin, ad.adrelid) AS defexpr
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
         WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta', 'public')
           AND c.relkind IN ('r', 'p')
           AND a.attnum > 0
           AND NOT a.attisdropped
       ),
       constraints AS (
         SELECT n.nspname, c.relname, con.conname, con.contype::text AS contype, pg_get_constraintdef(con.oid, true) AS condef
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta', 'public')
       ),
       indexes AS (
         SELECT n.nspname, tc.relname AS table_name, ic.relname AS index_name,
                i.indisunique, i.indisprimary, pg_get_indexdef(i.indexrelid) AS idxdef
         FROM pg_index i
         JOIN pg_class tc ON tc.oid = i.indrelid
         JOIN pg_class ic ON ic.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = tc.relnamespace
         WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta', 'public')
       ),
       triggers AS (
         SELECT n.nspname, c.relname, t.tgname, pg_get_triggerdef(t.oid) AS tgdef
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE NOT t.tgisinternal
           AND n.nspname IN ('agent_workflow', 'agent_workflow_meta', 'public')
       )
     SELECT
       COALESCE((SELECT json_agg(row_to_json(classes) ORDER BY nspname COLLATE "C", relname COLLATE "C", relkind COLLATE "C") FROM classes), '[]'::json) AS classes,
       COALESCE((SELECT json_agg(row_to_json(attributes) ORDER BY nspname COLLATE "C", relname COLLATE "C", attnum) FROM attributes), '[]'::json) AS attributes,
       COALESCE((SELECT json_agg(row_to_json(constraints) ORDER BY nspname COLLATE "C", relname COLLATE "C", conname COLLATE "C") FROM constraints), '[]'::json) AS constraints,
       COALESCE((SELECT json_agg(row_to_json(indexes) ORDER BY nspname COLLATE "C", table_name COLLATE "C", index_name COLLATE "C") FROM indexes), '[]'::json) AS indexes,
       COALESCE((SELECT json_agg(row_to_json(triggers) ORDER BY nspname COLLATE "C", relname COLLATE "C", tgname COLLATE "C") FROM triggers), '[]'::json) AS triggers`,
  )
  const snapshot = rows[0] ?? {}
  const classes = parseJsonArrayColumn(snapshot['classes'])
  const attributes = parseJsonArrayColumn(snapshot['attributes'])
  const constraints = parseJsonArrayColumn(snapshot['constraints'])
  const indexes = parseJsonArrayColumn(snapshot['indexes'])
  const triggers = parseJsonArrayColumn(snapshot['triggers'])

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
  // Verify every `agent_workflow` business table starts strictly empty so TRUNCATE restores exact
  // baseline state. A single pg_relation_size scan replaces ~105 serial SELECT 1 LIMIT 1 roundtrips
  // on empty templates; any non-zero regular table or partitioned parent ('p') is still checked.
  const candidateRows = await pool.unsafe(
    `SELECT c.relname
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'agent_workflow'
       AND c.relkind IN ('r', 'p')
       AND (c.relkind = 'p' OR pg_catalog.pg_relation_size(c.oid) > 0)`,
  )
  for (const row of candidateRows) {
    const table = String(row['relname'])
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
  const name = buildRfc395FixtureDatabaseName(sourceUrl, 'r395')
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

/**
 * RFC-704 T3a: Clone a PostgreSQL fixture database from the shared `aw_tpl_e1_*` cluster template
 * when available; otherwise allocate a fresh database, build its schema once, and publish the
 * cluster template for cross-file reuse (falling back to a direct database when fixture caching
 * is disabled).
 */
export async function cloneOrBuildEpoch1ClusterTemplateDatabase(
  sourceUrl: string,
  key: string,
  build: (db: FixtureDatabase) => Promise<void>,
): Promise<FixtureDatabase> {
  const cacheRoot = process.env[TEST_FIXTURE_CACHE_ENV]
  const canUseTemplate =
    typeof cacheRoot === 'string' && isAbsolute(cacheRoot) && key.startsWith('sha256:')
  if (canUseTemplate) {
    const { cacheKey, templateName } = clusterTemplateIdentity(sourceUrl, key)
    if (existsSync(join(cacheRoot, `${CLUSTER_TEMPLATE_KIND}-${cacheKey}`, 'manifest.json'))) {
      const cloned = await cloneDatabaseFromClusterTemplate(sourceUrl, templateName)
      if (cloned) return cloned
    }
  }
  const fresh = await createRfc395FixtureDatabase(sourceUrl)
  try {
    await build(fresh)
    if (canUseTemplate) {
      await publishClusterTemplateFromPhysical(sourceUrl, fresh, key).catch(() => {})
    }
    return fresh
  } catch (error) {
    await fresh.drop().catch(() => {})
    throw error
  }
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
          if (this.runtimeValue) {
            let needsFreshPool = false
            try {
              const preservedPool = this.runtimeValue.providerPool()
              const cleanliness = await inspectPgSessionCleanliness(preservedPool)
              if (
                cleanliness.tempTables === 0 &&
                cleanliness.advisoryLocks === 0 &&
                cleanliness.externalBackends === 0 &&
                cleanliness.busyOtherBackends === 0 &&
                cleanliness.ownBackends >= 1 &&
                cleanliness.ownBackends <= 2
              ) {
                await discardAllPooledSessions(preservedPool, cleanliness.ownBackends)
              } else {
                needsFreshPool = true
              }
            } catch {
              needsFreshPool = true
            }
            if (needsFreshPool) {
              await this.runtimeValue.close().catch(() => undefined)
              this.runtimeValue = undefined
              this.openPostgresql()
              const freshState = await inspectPgSessionCleanliness(
                this.runtimeValue!.providerPool(),
              )
              if (
                freshState.tempTables > 0 ||
                freshState.advisoryLocks > 0 ||
                freshState.externalBackends > 0
              ) {
                throw new Error('RFC-395 fixture database still holds external session state')
              }
            }
          } else {
            this.openPostgresql()
          }
          const pool = this.runtimeValue!.providerPool()
          const current = await computePgStructureAndMeta(pool)
          const baseline = this.truncateBaseline
          if (
            current.ddlFingerprint === baseline.ddlFingerprint &&
            current.metaHash === baseline.metaHash &&
            baseline.businessTables.length > 0
          ) {
            await truncateDirtyAgentWorkflowTablesAndSequences(pool)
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
    const cacheKey = this.canUseSharedClusterTemplate(key)
      ? pgTruncateBaselineCacheKey(this.sourceUrl!, key)
      : undefined
    if (cacheKey !== undefined && pgTruncateBaselineCache.has(cacheKey)) {
      this.truncateBaseline = pgTruncateBaselineCache.get(cacheKey) ?? undefined
      return
    }
    try {
      const captured = await capturePgTruncateBaseline(this.runtimeValue.providerPool(), key)
      if (cacheKey !== undefined) pgTruncateBaselineCache.set(cacheKey, captured)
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
      // RFC-691 T3c (H8): keep the PG runtime pool alive across tests on the same truncate DB.
      // Next `reset(key)` runs strict cleanliness/health checks (`DISCARD ALL`, zero temp tables,
      // zero advisory locks) and fails closed by closing and recreating the pool on any anomaly.
      this.truncatePreserved = true
      return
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
