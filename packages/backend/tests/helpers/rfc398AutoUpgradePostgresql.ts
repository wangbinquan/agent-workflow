import { SQL } from 'bun'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { postgresqlSqlState } from '@/platform/persistence/capabilities'
import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import { executePostgresqlReferenceStatements } from '@/platform/persistence/postgresql/referenceStatements'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { frozenValues } from './rfc395V2/contentFixtures'
import { plainDumpChunks, rfc398Postgresql, pgQuote } from './rfc398Postgresql'
import { autoUpgradeFixture } from './rfc398AutoUpgrade'
import {
  fixtureCacheKey,
  fixtureDigest,
  materializeTestFixtureBytes,
  TEST_FIXTURE_CACHE_ENV,
} from './testFixtureCache'
import type { ReleasedPostgresqlSource } from '@/platform/persistence/migration/epoch1/releasedPostgresql'

/**
 * Rows a native epoch-1 PostgreSQL daemon writes at boot rather than through its schema plan
 * (RFC-341 committed-event family cutovers). Taken verbatim from the captured real v0.19.2
 * install so the synthetic source satisfies the same epoch-2 required seeds as production.
 */
const NATIVE_BOOT_TABLES = ['committed_event_family_cutovers'] as const
const TEMPLATE_BUSY_MAX_ATTEMPTS = 16
const TEMPLATE_BUSY_BASE_DELAY_MS = 50
const TEMPLATE_BUSY_MAX_DELAY_MS = 600
const TEMPLATE_DRAIN_POLL_ATTEMPTS = 40
const TEMPLATE_DRAIN_POLL_DELAY_MS = 25

type NativeBootBlock = Extract<ReturnType<typeof plainDumpChunks>[number], { kind: 'copy' }>
let cachedNativeBootRows: readonly NativeBootBlock[] | undefined
let cachedNativeBootRowsDigest: string | undefined

function nativeBootRows(): readonly NativeBootBlock[] {
  if (cachedNativeBootRows) return cachedNativeBootRows
  const dump = gunzipSync(
    readFileSync(
      join(
        import.meta.dirname,
        '../fixtures/release-upgrade/rfc349-finalize/v0.19.2/before/postgres.sql.gz',
      ),
    ),
  ).toString()
  cachedNativeBootRows = NATIVE_BOOT_TABLES.map((table) => {
    const block = plainDumpChunks(dump).find(
      (chunk) => chunk.kind === 'copy' && chunk.target.startsWith(`agent_workflow.${table} (`),
    )
    if (block?.kind !== 'copy' || !block.rows.length)
      throw new Error(`captured v0.19.2 install has no ${table} boot rows`)
    return block
  })
  cachedNativeBootRowsDigest = fixtureDigest(JSON.stringify(cachedNativeBootRows))
  return cachedNativeBootRows
}

async function waitForZeroBackends(admin: SQL, databaseName: string): Promise<void> {
  for (let attempt = 0; attempt < TEMPLATE_DRAIN_POLL_ATTEMPTS; attempt += 1) {
    const result = (await admin.unsafe(
      'SELECT count(*)::int AS cnt FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [databaseName],
    )) as readonly Record<string, unknown>[]
    if (Number(result[0]?.['cnt'] ?? 0) === 0) return
    await new Promise((resolve) => setTimeout(resolve, TEMPLATE_DRAIN_POLL_DELAY_MS))
  }
}

async function populateNativeEpoch1Database(
  sql: SQL,
  runtime: PostgresqlDatabaseRuntime,
  installed: Pick<ReleasedPostgresqlSource, 'plan' | 'contract'>,
): Promise<void> {
  const connection = await runtime.providerPool().reserve()
  try {
    await executePostgresqlReferenceStatements(
      connection,
      installed.plan.statements.map((s) => s.sql),
    )
  } finally {
    connection.release()
  }
  // A native epoch-1 install keeps exactly one row: every frozen version shares the RFC-349
  // baseline id, and the row carries the installed (head) contract and plan digests.
  await sql.unsafe(
    'INSERT INTO agent_workflow_meta.schema_migrations (baseline_id,contract_digest,plan_digest,applied_at) VALUES ($1,$2,$3,$4)',
    [installed.plan.baselineId, installed.contract.digest, installed.plan.digest, 123],
  )
  for (const [table, overrides] of [
    [
      'users',
      { id: '__system__', username: '__system__', display_name: 'System', created_by: null },
    ],
    ['auth_login_policy', { id: 'global' }],
    [
      'employee_os_writer_state',
      {
        id: 'global',
        active_generation: 0,
        mode: 'pre-cutover',
        legacy_admissions_enabled: true,
        legacy_open_mission_count: 0,
      },
    ],
  ] as const) {
    const row = frozenValues(table, overrides)
    const columns = installed.contract.tables
      .find((t) => t.id === table)!
      .columns.map((c) => c.name)
    await sql.unsafe(
      `INSERT INTO agent_workflow.${pgQuote(table)} (${columns.map(pgQuote).join(',')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(',')}) ON CONFLICT DO NOTHING`,
      columns.map((c) => row[c]),
    )
  }
  for (const block of nativeBootRows())
    if (installed.contract.tables.some((t) => block.target.startsWith(`agent_workflow.${t.id} (`)))
      // Untyped literals take the column type, exactly as the captured COPY text did.
      await sql.unsafe(
        `INSERT INTO ${block.target} VALUES ${block.rows
          .map(
            (row) =>
              `(${row.map((v) => (v === null ? 'NULL' : `'${v.replaceAll("'", "''")}'`)).join(',')})`,
          )
          .join(',')}`,
      )
  await sql.unsafe(
    'INSERT INTO agent_workflow.maintenance_state (key,value,updated_at) VALUES ($1,$2,$3)',
    ['rfc398-source', 'preserved', 123],
  )
}

async function ensureEpoch1AutoUpgradeTemplate(
  pg: Awaited<ReturnType<typeof rfc398Postgresql>>,
  installed: Pick<ReleasedPostgresqlSource, 'plan' | 'contract'>,
): Promise<string> {
  nativeBootRows()
  const parsedUrl = new URL(pg.url)
  const inputs = {
    format: 1 as const,
    protocol: parsedUrl.protocol,
    host: parsedUrl.host,
    username: parsedUrl.username,
    search: parsedUrl.search,
    baselineId: installed.plan.baselineId,
    contractDigest: installed.contract.digest,
    planDigest: installed.plan.digest,
    bootDigest: cachedNativeBootRowsDigest!,
  }
  const key = fixtureCacheKey('pg-epoch1-auto-upgrade-template', inputs)
  const templateName = `aw_tpl_e1_${key.slice(0, 16)}`
  await materializeTestFixtureBytes({
    kind: 'pg-epoch1-auto-upgrade-template',
    inputs,
    buildBytes: async () => {
      const admin = new SQL(pg.url, { max: 1, idleTimeout: 0, connectionTimeout: 10 })
      try {
        await admin.unsafe(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [templateName],
        )
        await waitForZeroBackends(admin, templateName)
        await admin.unsafe(`DROP DATABASE IF EXISTS ${pgQuote(templateName)}`)
        await admin.unsafe(
          `CREATE DATABASE ${pgQuote(templateName)} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER libc LC_COLLATE 'C' LC_CTYPE 'C'`,
        )
        const templateRuntime = pg.runtime(templateName)
        const templateSql = new SQL(pg.databaseUrl(templateName), {
          max: 2,
          idleTimeout: 0,
          connectionTimeout: 10,
        })
        try {
          await populateNativeEpoch1Database(templateSql, templateRuntime, installed)
        } finally {
          await templateSql.close({ timeout: 5 })
          await templateRuntime.close()
        }
        await admin.unsafe(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [templateName],
        )
        await waitForZeroBackends(admin, templateName)
        return new TextEncoder().encode(JSON.stringify({ version: 1, templateName }))
      } finally {
        await admin.close({ timeout: 5 })
      }
    },
  })
  return templateName
}

async function cloneEpoch1SourceFromTemplate(
  pg: Awaited<ReturnType<typeof rfc398Postgresql>>,
  templateName: string,
): Promise<{ database: string; url: string; sql: SQL } | null> {
  const database = `aw_rfc398_${randomUUID().replaceAll('-', '')}`
  for (let attempt = 1; attempt <= TEMPLATE_BUSY_MAX_ATTEMPTS; attempt += 1) {
    try {
      await pg.admin.unsafe(
        `CREATE DATABASE ${pgQuote(database)} TEMPLATE ${pgQuote(templateName)}`,
      )
      pg.databases.add(database)
      return { database, url: pg.databaseUrl(database), sql: pg.connect(database) }
    } catch (error) {
      const code = postgresqlSqlState(error)
      if (code === '3D000') return null
      if (code === '55006' && attempt < TEMPLATE_BUSY_MAX_ATTEMPTS) {
        const delayMs =
          Math.min(
            TEMPLATE_BUSY_MAX_DELAY_MS,
            Math.round(TEMPLATE_BUSY_BASE_DELAY_MS * Math.pow(1.28, attempt - 1)),
          ) +
          ((attempt * 29) % 43)
        await new Promise((resolve) => setTimeout(resolve, delayMs))
        continue
      }
      if (code === '55006') return null
      throw error
    }
  }
  return null
}

/** A database of the previous format that a release installed on the server itself: no move from SQLite came before it. */
export async function nativeEpoch1Database(
  pg: Awaited<ReturnType<typeof rfc398Postgresql>>,
  release?: ReleasedPostgresqlSource,
): Promise<{ database: string; url: string; sql: SQL }> {
  const installed = release ?? (await loadFrozenEpoch1History()).postgresql.head
  if (process.env[TEST_FIXTURE_CACHE_ENV]) {
    const templateName = await ensureEpoch1AutoUpgradeTemplate(pg, installed)
    const cloned = await cloneEpoch1SourceFromTemplate(pg, templateName)
    if (cloned) return cloned
  }
  const source = await pg.create()
  const runtime = pg.runtime(source.database)
  await populateNativeEpoch1Database(source.sql, runtime, installed)
  await runtime.close()
  return source
}

/** Real native epoch-1 PG source; every process reuses the same source URL environment. */
export async function postgresqlAutoUpgradeFixture(release?: ReleasedPostgresqlSource) {
  const pg = await rfc398Postgresql()
  try {
    const source = await nativeEpoch1Database(pg, release)
    writeFileSync(
      join(pg.root, 'config.json'),
      JSON.stringify({
        database: { provider: 'postgresql', urlEnv: 'RFC398_URL' },
        defaultRuntime: 'opencode',
      }),
    )
    const f = await autoUpgradeFixture({ home: pg.root, env: { RFC398_URL: source.url } })
    const allocations = () => {
      const root = join(pg.root, 'database-migrations/auto-upgrade/allocations')
      return existsSync(root)
        ? readdirSync(root)
            .filter((name) => /^\d+\.json$/.test(name))
            .map(
              (name) =>
                JSON.parse(readFileSync(join(root, name), 'utf8')) as {
                  n: number
                  kind: string
                  database: string
                  sessionOperationId: string
                  runId: string
                  profileRef: string
                },
            )
        : []
    }
    return {
      ...f,
      pg,
      source,
      allocations,
      async close() {
        await f.close()
        // By name, not from `allocations`: a case may have moved the home, and then nothing is recorded where it was.
        const made: readonly { readonly name: string }[] = await pg.admin.unsafe(
          'SELECT datname AS name FROM pg_database WHERE starts_with(datname, $1)',
          [source.database],
        )
        for (const { name } of made) pg.databases.add(name)
        await pg.close()
      },
    }
  } catch (error) {
    await pg.close()
    throw error
  }
}
