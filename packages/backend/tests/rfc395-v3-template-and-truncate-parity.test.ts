// RFC-634 A4–A5: dual-engine parity tests for dedicated V3 conversion target cluster templates,
// V3 catalog cache directory precedence, and opt-in `Rfc395FixtureGeneration` TRUNCATE fast reset.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import { EPOCH2_SENTINEL } from '@/platform/persistence/schema/history/markers'
import { metaTableName } from '@/platform/persistence/schema/history/meta'
import { migrationPostgresqlRuntime } from '@/platform/persistence/migration/freeze/postgresqlDatabases'
import { openConversionTarget } from '@/platform/persistence/migration/target/connection'
import { installConversionTarget } from '@/platform/persistence/migration/target/install'
import { targetTableName } from '@/platform/persistence/migration/target/loader'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import { Rfc395FixtureGeneration } from './helpers/rfc395FixtureGeneration'
import {
  createRfc395FixtureDatabase,
  createRfc395FixtureRuntime,
} from './helpers/rfc395FixturePostgresql'
import { itemTable, parentTable, r2Registry } from './helpers/rfc395R2Schema'
import {
  V3_HISTORY_CATALOG_CACHE_ENV,
  describeV3Providers,
  resolveV3CatalogCacheFile,
  type V3Harness,
} from './helpers/rfc395V3Harness'
import { TEST_FIXTURE_CACHE_ENV } from './helpers/testFixtureCache'

setDefaultTimeout(45_000)

interface TargetStructureSnapshot {
  readonly tables: readonly Record<string, unknown>[]
  readonly columns: readonly Record<string, unknown>[]
  readonly constraints: readonly Record<string, unknown>[]
  readonly indexes: readonly Record<string, unknown>[]
  readonly firstWrite: readonly Record<string, unknown>[]
  readonly schemaMigrations: readonly Record<string, unknown>[]
  readonly schemaHistory: readonly Record<string, unknown>[]
  readonly generations: readonly Record<string, unknown>[]
  readonly sequences: Readonly<
    Record<string, { readonly lastValue: string; readonly isCalled: boolean }>
  >
}

function normalizeRows(rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v]),
    ),
  )
}

async function snapshotTargetStructure(
  provider: 'sqlite' | 'postgresql',
  execute: (
    sql: string,
    values?: readonly unknown[],
  ) => Promise<readonly Record<string, unknown>[]>,
): Promise<TargetStructureSnapshot> {
  const firstWrite = normalizeRows(
    await execute(
      `SELECT generation_id, first_live_write_at FROM ${metaTableName(provider, 'first_write')}`,
    ),
  )
  const schemaMigrations = normalizeRows(
    await execute(
      provider === 'sqlite'
        ? 'SELECT id, hash, created_at FROM "__drizzle_migrations" ORDER BY id'
        : `SELECT baseline_id, contract_digest, plan_digest, applied_at FROM ${metaTableName(provider, 'schema_migrations')} ORDER BY baseline_id`,
    ),
  )
  const schemaHistory = normalizeRows(
    await execute(`SELECT * FROM ${metaTableName(provider, 'schema_history')} ORDER BY version`),
  )
  const generations = normalizeRows(
    await execute(
      `SELECT generation_id, state FROM ${metaTableName(provider, 'generations')} ORDER BY generation_id`,
    ),
  )
  if (provider === 'sqlite') {
    const objects = normalizeRows(
      await execute(
        `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
      ),
    )
    return {
      tables: objects.filter((row) => row['type'] === 'table'),
      columns: [],
      constraints: [],
      indexes: objects.filter((row) => row['type'] === 'index'),
      firstWrite,
      schemaMigrations,
      schemaHistory,
      generations,
      sequences: {},
    }
  }
  const [tables, columns, constraints, indexes, seqList] = await Promise.all([
    execute(
      `SELECT n.nspname, c.relname, c.relkind::text AS relkind
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta')
         AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
       ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C", c.relkind::text COLLATE "C"`,
    ),
    execute(
      `SELECT n.nspname, c.relname, a.attnum, a.attname, format_type(a.atttypid, a.atttypmod) AS typ,
              a.attnotnull, a.atthasdef, a.attgenerated::text AS attgenerated, pg_get_expr(ad.adbin, ad.adrelid) AS defexpr
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
       WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta')
         AND c.relkind IN ('r', 'p')
         AND a.attnum > 0
         AND NOT a.attisdropped
       ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C", a.attnum`,
    ),
    execute(
      `SELECT n.nspname, c.relname, con.conname, con.contype::text AS contype, pg_get_constraintdef(con.oid, true) AS condef
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta')
       ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C", con.conname COLLATE "C"`,
    ),
    execute(
      `SELECT n.nspname, tc.relname AS table_name, ic.relname AS index_name,
              i.indisunique, i.indisprimary, pg_get_indexdef(i.indexrelid) AS idxdef
       FROM pg_index i
       JOIN pg_class tc ON tc.oid = i.indrelid
       JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = tc.relnamespace
       WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta')
       ORDER BY n.nspname COLLATE "C", tc.relname COLLATE "C", ic.relname COLLATE "C"`,
    ),
    execute(
      `SELECT schemaname, sequencename
       FROM pg_sequences
       WHERE schemaname IN ('agent_workflow', 'agent_workflow_meta')
       ORDER BY schemaname COLLATE "C", sequencename COLLATE "C"`,
    ),
  ])
  const sequences: Record<string, { readonly lastValue: string; readonly isCalled: boolean }> = {}
  for (const seq of seqList) {
    const schema = String(seq['schemaname'])
    const name = String(seq['sequencename'])
    const rows = await execute(
      `SELECT last_value::text AS last_value, is_called FROM "${schema.replaceAll('"', '""')}"."${name.replaceAll('"', '""')}"`,
    )
    sequences[`${schema}.${name}`] = {
      lastValue: String(rows[0]!['last_value']),
      isCalled: Boolean(rows[0]!['is_called']),
    }
  }
  return {
    tables,
    columns,
    constraints,
    indexes,
    firstWrite,
    schemaMigrations,
    schemaHistory,
    generations,
    sequences,
  }
}

describe('RFC-634 A4: V3 history catalog cache directory resolution', () => {
  test('prefers AW_V3_HISTORY_CATALOG_CACHE_DIR over OP and fixture cache dirs, and rejects relative paths', () => {
    const expectedName = 'v3-history-catalog-abc-def-pg17.json'
    expect(
      resolveV3CatalogCacheFile('sha256:abc', 'sha256:def', 17, {
        [V3_HISTORY_CATALOG_CACHE_ENV]: '/tmp/v3-cache',
        AW_OP_SOURCE_CATALOG_CACHE_DIR: '/tmp/op-cache',
        [TEST_FIXTURE_CACHE_ENV]: '/tmp/fixture-cache',
      }),
    ).toBe(join('/tmp/v3-cache', expectedName))

    expect(
      resolveV3CatalogCacheFile('sha256:abc', 'sha256:def', 17, {
        AW_OP_SOURCE_CATALOG_CACHE_DIR: '/tmp/op-cache',
        [TEST_FIXTURE_CACHE_ENV]: '/tmp/fixture-cache',
      }),
    ).toBe(join('/tmp/op-cache', expectedName))

    expect(
      resolveV3CatalogCacheFile('sha256:abc', 'sha256:def', 17, {
        [TEST_FIXTURE_CACHE_ENV]: '/tmp/fixture-cache',
      }),
    ).toBe(join('/tmp/fixture-cache', 'v3-history-catalogs', expectedName))

    expect(
      resolveV3CatalogCacheFile('sha256:abc', 'sha256:def', 17, {
        [V3_HISTORY_CATALOG_CACHE_ENV]: 'relative/v3-cache',
      }),
    ).toBeNull()
    expect(resolveV3CatalogCacheFile('sha256:abc', 'sha256:def', 17, {})).toBeNull()
  })
})

const pgUrlEnv = resolvePostgresqlTestUrlEnv(process.env)
const pgSourceUrl = pgUrlEnv ? process.env[pgUrlEnv] : undefined

describeV3Providers('RFC-634 A5: V3 conversion target cluster template parity', (h: V3Harness) => {
  test('installTargetFromTemplate matches raw installConversionTarget across tables, columns, constraints, indexes, deferred FKs, and metadata', async () => {
    const prevCacheDir = process.env[TEST_FIXTURE_CACHE_ENV]
    let tempCacheDir: string | undefined
    if (!prevCacheDir && h.targetProvider === 'postgresql') {
      tempCacheDir = mkdtempSync(join(tmpdir(), 'aw-rfc634-v3-tpl-'))
      process.env[TEST_FIXTURE_CACHE_ENV] = tempCacheDir
    }
    const request = {
      head: h.head,
      metaTables: h.metaTables,
      generationId: h.generationId,
      now: 456_789,
    }
    let rawDb: Awaited<ReturnType<typeof createRfc395FixtureDatabase>> | undefined
    let rawRuntime: ReturnType<typeof migrationPostgresqlRuntime> | undefined
    let rawTarget: ReturnType<typeof openConversionTarget> | undefined
    try {
      const templateResult = await h.installTargetFromTemplate(request)
      const templateSnapshot = await snapshotTargetStructure(h.targetProvider, (sql, values) =>
        h.target.execute(sql, values),
      )

      if (h.targetProvider === 'sqlite') {
        rawTarget = openConversionTarget({
          databasePath: join(h.appHome, 'raw-conversion-oracle.sqlite'),
          create: true,
        })
      } else {
        rawDb = await createRfc395FixtureDatabase(pgSourceUrl!)
        rawRuntime = migrationPostgresqlRuntime(
          createRfc395FixtureRuntime({
            generationId: h.generationId,
            config: {
              provider: 'postgresql',
              urlEnv: 'V3_RAW_ORACLE_URL',
              poolMax: 2,
              connectTimeoutMs: 10_000,
              statementTimeoutMs: 30_000,
              idleTimeoutMs: 30_000,
            },
            env: { V3_RAW_ORACLE_URL: rawDb.url },
          }),
        )
        rawTarget = openConversionTarget({ runtime: rawRuntime })
      }

      const rawResult = await installConversionTarget(rawTarget, request)
      const rawSnapshot = await snapshotTargetStructure(h.targetProvider, (sql, values) =>
        rawTarget!.execute(sql, values),
      )

      expect(templateResult.deferred).toEqual(rawResult.deferred)
      expect(templateSnapshot).toEqual(rawSnapshot)
      expect(templateSnapshot.firstWrite).toEqual([
        { generation_id: request.generationId, first_live_write_at: null },
      ])
      expect(templateSnapshot.schemaMigrations).toHaveLength(1)
      expect(Object.values(templateSnapshot.schemaMigrations[0]!)).toContain(EPOCH2_SENTINEL)
      expect(templateSnapshot.generations).toEqual([])
      expect(templateSnapshot.schemaHistory).toHaveLength(1)
      expect(Number(templateSnapshot.schemaHistory[0]!['applied_at'])).toBe(request.now)

      // RFC-635 B3: Exercise the PostgreSQL TRUNCATE reuse path directly after dirtying a
      // business table, deleting the epoch-2 refusal sentinel, and modifying a sequence with
      // `setval(seq, 500, false)` (where pg_sequences.last_value stays NULL).
      if (h.targetProvider === 'postgresql') {
        const beforeDb = String(
          (await h.target.execute('SELECT current_database() AS name'))[0]!['name'],
        )
        await h.target.execute(
          `INSERT INTO ${targetTableName('postgresql', 'maintenance_state')} (key, value, updated_at) VALUES ('v3-truncate-dirty', 'v', 1)`,
        )
        await h.target.execute(`DELETE FROM ${metaTableName('postgresql', 'schema_migrations')}`)
        const seqKey = Object.keys(templateSnapshot.sequences)[0]
        expect(seqKey).toBeDefined()
        const [seqSchema, seqName] = seqKey!.split('.')
        await h.target.execute(`SELECT setval('"${seqSchema}"."${seqName}"', 500, false)`)
        const reusedResult = await h.installTargetFromTemplate(request)
        const afterDb = String(
          (await h.target.execute('SELECT current_database() AS name'))[0]!['name'],
        )
        expect(afterDb).toBe(beforeDb)
        expect(reusedResult.deferred).toEqual(rawResult.deferred)
        const reusedSnapshot = await snapshotTargetStructure('postgresql', (sql, values) =>
          h.target.execute(sql, values),
        )
        expect(reusedSnapshot).toEqual(rawSnapshot)
        expect(reusedSnapshot.schemaMigrations).toHaveLength(1)
        expect(Object.values(reusedSnapshot.schemaMigrations[0]!)).toContain(EPOCH2_SENTINEL)
        expect(
          await h.target.execute(
            `SELECT * FROM ${targetTableName('postgresql', 'maintenance_state')}`,
          ),
        ).toEqual([])
      }
    } finally {
      await rawTarget?.close().catch(() => undefined)
      await rawRuntime?.close().catch(() => undefined)
      await rawDb?.drop().catch(() => undefined)
      if (tempCacheDir) {
        if (prevCacheDir === undefined) delete process.env[TEST_FIXTURE_CACHE_ENV]
        else process.env[TEST_FIXTURE_CACHE_ENV] = prevCacheDir
        rmSync(tempCacheDir, { recursive: true, force: true })
      }
    }
  })

  test('installTargetFromTemplate falls back atomically for initialize hooks and synthetic heads', async () => {
    const table = targetTableName(h.targetProvider, 'maintenance_state')
    await expect(
      h.installTargetFromTemplate({
        head: h.head,
        metaTables: h.metaTables,
        generationId: h.generationId,
        now: 123,
        initialize: async (tx) => {
          await tx.execute(
            `INSERT INTO ${table} (key, value, updated_at) VALUES ('atomic', 'v', 1)`,
          )
          throw new Error('initialize-rollback-sentinel')
        },
      }),
    ).rejects.toThrow('initialize-rollback-sentinel')
    await expect(h.target.execute(`SELECT * FROM ${table}`)).rejects.toThrow()

    const syntheticRegistry = r2Registry([
      parentTable,
      { ...itemTable, foreignKeys: [{ ...itemTable.foreignKeys[0]!, name: 'r2_synthetic_fk' }] },
    ])
    const syntheticHead = createHistoryVersion({
      registry: syntheticRegistry,
      slug: 'rfc634-synthetic',
    })
    const syntheticResult = await h.installTargetFromTemplate({
      head: syntheticHead,
      metaTables: h.metaTables,
      generationId: h.generationId,
      now: 999,
    })
    if (h.targetProvider === 'postgresql') {
      expect(syntheticResult.deferred.length).toBeGreaterThanOrEqual(1)
    } else {
      expect(syntheticResult.deferred).toEqual([])
    }
    expect(
      await h.target.execute(`SELECT * FROM ${targetTableName(h.targetProvider, itemTable.id)}`),
    ).toEqual([])
  })
})

for (const provider of resolveTestProviders(process.env)) {
  describe(`RFC-634 A5: Rfc395FixtureGeneration resetStrategy ['truncate' vs 'clone'] [${provider}]`, () => {
    let root: string
    const table = provider === 'sqlite' ? '"items"' : '"agent_workflow"."items"'
    const metaTable =
      provider === 'sqlite' ? '"agent_workflow_meta_marker"' : '"agent_workflow_meta"."marker"'

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), `aw-rfc634-truncate-${provider}-`))
    })
    afterAll(() => {
      rmSync(root, { recursive: true, force: true })
    })

    const installSchema = async (gen: Rfc395FixtureGeneration) => {
      if (provider === 'postgresql') {
        await gen.native.execute('CREATE SCHEMA agent_workflow')
        await gen.native.execute('CREATE SCHEMA agent_workflow_meta')
      }
      await gen.native.execute(
        `CREATE TABLE ${table} (id integer PRIMARY KEY, label text NOT NULL)`,
      )
      await gen.native.execute(
        `CREATE TABLE ${metaTable} (key text PRIMARY KEY, value text NOT NULL)`,
      )
      await gen.native.execute(`INSERT INTO ${metaTable} VALUES ('baseline', 'v1')`)
    }

    const dbIdentity = async (gen: Rfc395FixtureGeneration) =>
      provider === 'sqlite'
        ? gen.sqlite.filename
        : String((await gen.native.execute('SELECT current_database() AS name'))[0]!['name'])

    test('reuses clean PG database via TRUNCATE, falls back to clone on DDL or meta drift, and preserves default clone isolation', async () => {
      const truncateGen = new Rfc395FixtureGeneration(
        provider,
        root,
        pgSourceUrl,
        undefined,
        'truncate',
      )
      const cloneGen = new Rfc395FixtureGeneration(provider, root, pgSourceUrl)
      try {
        // Test 1: cold install + business write.
        await truncateGen.reset('v1-clean')
        await truncateGen.install('v1-clean', () => installSchema(truncateGen))
        const firstDb = await dbIdentity(truncateGen)
        await truncateGen.native.execute(`INSERT INTO ${table} VALUES (1, 'ephemeral')`)
        await truncateGen.closeCurrent()

        // Test 2: clean reset truncates business table while reusing the same PG database.
        await truncateGen.reset('v1-clean')
        await truncateGen.install('v1-clean', () => installSchema(truncateGen))
        const secondDb = await dbIdentity(truncateGen)
        expect(await truncateGen.native.execute(`SELECT * FROM ${table}`)).toEqual([])
        expect(await truncateGen.native.execute(`SELECT key, value FROM ${metaTable}`)).toEqual([
          { key: 'baseline', value: 'v1' },
        ])
        if (provider === 'postgresql') {
          expect(secondDb).toBe(firstDb)

          // Test 3: DDL mutation in public schema triggers fail-closed fallback to a new cloned DB.
          await truncateGen.native.execute('CREATE TABLE public.probe_ddl (id integer PRIMARY KEY)')
          await truncateGen.closeCurrent()

          await truncateGen.reset('v1-clean')
          await truncateGen.install('v1-clean', () => installSchema(truncateGen))
          const thirdDb = await dbIdentity(truncateGen)
          expect(thirdDb).not.toBe(secondDb)
          await expect(
            truncateGen.native.execute('SELECT * FROM public.probe_ddl'),
          ).rejects.toThrow()

          // Test 4: agent_workflow_meta mutation triggers fail-closed fallback to a new cloned DB.
          await truncateGen.native.execute(
            `UPDATE ${metaTable} SET value = 'mutated' WHERE key = 'baseline'`,
          )
          await truncateGen.closeCurrent()

          await truncateGen.reset('v1-clean')
          await truncateGen.install('v1-clean', () => installSchema(truncateGen))
          const fourthDb = await dbIdentity(truncateGen)
          expect(fourthDb).not.toBe(thirdDb)
          expect(await truncateGen.native.execute(`SELECT key, value FROM ${metaTable}`)).toEqual([
            { key: 'baseline', value: 'v1' },
          ])
        }

        // Default 'clone' strategy always allocates a fresh database per test.
        await cloneGen.reset('v1-clone')
        await cloneGen.install('v1-clone', () => installSchema(cloneGen))
        const cloneDb1 = await dbIdentity(cloneGen)
        await cloneGen.closeCurrent()

        await cloneGen.reset('v1-clone')
        await cloneGen.install('v1-clone', () => installSchema(cloneGen))
        const cloneDb2 = await dbIdentity(cloneGen)
        expect(cloneDb2).not.toBe(cloneDb1)
      } finally {
        await Promise.allSettled([truncateGen.close(), cloneGen.close()])
      }
    })
  })
}
