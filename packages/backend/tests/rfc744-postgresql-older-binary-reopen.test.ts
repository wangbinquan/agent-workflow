// RFC-744: after an upgrade on PostgreSQL the program the database was upgraded from did not start again
// (`catalog-artifact-missing`; v0.20.1 on a database this checkout upgraded, 2026-12-25). It compares the database with the
// catalog of the last history row, and the upgrade wrote rows without one.
//   - every row an upgrade writes carries the catalog of the server's major, standalone and hosted, wherever it stops;
//   - at its own version a program uses its own catalog, so a server moved to another major still opens;
//   - a major without catalogs is refused before the first write; a start with nothing to apply reads the version number only;
//   - fresh installs and conversions write no catalog: a program older than their head is refused all the same.
// Everything goes through the production entries; the "older program" is `helpers/olderBinary`. An upgrade is stopped by the
// release gate's own `withSchemaHistoryStop`, a trigger that refuses the later history rows.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PostgresqlDatabaseConfigSchema } from '@agent-workflow/shared'
import { SQL } from 'bun'
import { persistenceHead, persistenceHistory } from '@/bootstrap/persistenceHead'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import { prepareCrewStationDatabase } from '@/modules/system-operations/infrastructure/crewstation/deploymentDatabase'
import {
  prepareEpoch2DatabaseProviderRuntime,
  type PreparedPostgresqlProviderSchema,
} from '@/platform/persistence/databaseProviderRuntime'
import { openConversionTarget } from '@/platform/persistence/migration/target/connection'
import { installConversionTarget } from '@/platform/persistence/migration/target/install'
import { openPostgresqlLogicalSource } from '@/platform/persistence/postgresqlLogicalSource'
import { openPostgresqlLogicalTarget } from '@/platform/persistence/postgresqlLogicalTarget'
import {
  createPostgresqlDatabaseRuntime,
  type PostgresqlPool,
  type PostgresqlPoolOptions,
  type PostgresqlReservedConnection,
} from '@/platform/persistence/postgresqlRuntime'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import { readPostgresqlCatalogArtifact } from '@/platform/persistence/schema/history/artifacts'
import {
  collectPostgresqlHistoryCatalog,
  type PostgresqlCatalogArtifact,
} from '@/platform/persistence/schema/history/catalog'
import type { HistoryVersion } from '@/platform/persistence/schema/history/types'
import { buildPostgresqlSchemaPlan } from '@/platform/persistence/schema/postgresqlPlan'
import { withSchemaHistoryStop } from '../../../scripts/release-upgrade/lib/postgresql'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import {
  currentProgram,
  EPOCH2_HISTORY_DIRECTORY,
  olderOpens,
  programUpTo,
  type TestProgram,
} from './helpers/olderBinary'
import {
  createRfc395FixtureDatabase,
  type FixtureDatabase,
} from './helpers/rfc395FixturePostgresql'

// A case installs a head, reads the lineage with its catalogs once and applies ten versions. Measured on 2026-12-26 and 12-27: at
// most 51 s at load 17 to 20, 182 s at load 40, which the former limit of 180 s turned red.
ensureMinDefaultTimeout(300_000)

/** The newest version v0.20.0 and v0.20.1 carry. */
const RELEASED = 20
const HEAD = persistenceHead().contract.version
const URL_ENV = 'RFC744_DATABASE_URL'
const MAJOR_QUERY = "SELECT current_setting('server_version_num') AS version"

const range = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, offset) => from + offset)

/** The real pool, with every statement passing `see`, which answers the text to send. */
function observedPool(
  options: PostgresqlPoolOptions,
  see: (sql: string, values: readonly unknown[]) => string,
): PostgresqlPool {
  const physical = new SQL(options) as unknown as PostgresqlPool
  const pool: PostgresqlPool = {
    unsafe: (sql, values) => physical.unsafe(see(sql, values ?? []), values),
    close: (closing) => physical.close(closing),
    async reserve(reserving) {
      const connection = await physical.reserve(reserving)
      const reserved: PostgresqlReservedConnection = {
        unsafe: (sql, values) => connection.unsafe(see(sql, values ?? []), values),
        begin: (body) => connection.begin(body),
        release: () => connection.release(),
      }
      return reserved
    },
  }
  return pool
}

if (resolveTestProviders(process.env).includes('postgresql'))
  describe('RFC-744 — an upgraded database and the program it was upgraded from [postgresql]', () => {
    const root = mkdtempSync(join(tmpdir(), 'aw-rfc744-'))
    afterAll(() => rmSync(root, { recursive: true, force: true }))
    const databases: FixtureDatabase[] = []
    let url = ''
    let home = ''
    let homes = 0
    const newDatabase = async () => {
      const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
      const server = urlEnv ? process.env[urlEnv] : undefined
      if (!server) throw new Error('these cases need a disposable PostgreSQL server')
      const database = await createRfc395FixtureDatabase(server)
      databases.push(database)
      url = database.url
      home = join(root, `home-${++homes}`)
      mkdirSync(home)
    }
    beforeEach(newDatabase, 60_000)
    afterEach(async () => {
      for (const database of databases.splice(0)) await database.drop()
    }, 60_000)

    /** Looks at the database beside the program, on a connection of its own. */
    const direct = async <T>(body: (sql: SQL) => Promise<T>): Promise<T> => {
      const sql = new SQL(url, { max: 1 })
      try {
        return await body(sql)
      } finally {
        await sql.close({ timeout: 5 })
      }
    }
    const readRows = () =>
      direct(async (sql) =>
        (
          (await sql.unsafe(
            'SELECT version, applied_at::text AS applied_at, artifact_json FROM agent_workflow_meta.schema_history ORDER BY version',
          )) as { version: number | string; applied_at: string; artifact_json: string }[]
        ).map((row) => ({
          version: Number(row.version),
          appliedAt: row.applied_at,
          text: row.artifact_json,
          artifact: JSON.parse(row.artifact_json) as HistoryVersion,
        })),
      )
    const installedVersions = () =>
      direct(async (sql) =>
        (
          (await sql.unsafe(
            'SELECT version FROM agent_workflow_meta.schema_history ORDER BY version',
          )) as { version: number | string }[]
        ).map((row) => Number(row.version)),
      )
    const serverMajor = () =>
      direct(async (sql) => {
        const rows = (await sql.unsafe(MAJOR_QUERY)) as { version: string }[]
        return Math.floor(Number(rows[0]!.version) / 10_000)
      })
    const catalogOf = (version: number, major: number) =>
      readPostgresqlCatalogArtifact(
        EPOCH2_HISTORY_DIRECTORY,
        persistenceHistory()[version]!,
        EPOCH2_META_TABLES,
        major,
      )
    /** Rewrites the catalog of one row (none: takes it out), as if another program or server had written it. */
    const storeCatalog = (version: number, catalog: PostgresqlCatalogArtifact | null) =>
      direct(async (sql) => {
        const rows = (await sql.unsafe(
          'SELECT artifact_json FROM agent_workflow_meta.schema_history WHERE version = $1',
          [version],
        )) as { artifact_json: string }[]
        const { postgresqlCatalog, ...plain } = JSON.parse(rows[0]!.artifact_json) as HistoryVersion
        // The row under test really had one, so taking it out or changing it is what makes the difference.
        expect(postgresqlCatalog?.version).toBe(version)
        await sql.unsafe(
          'UPDATE agent_workflow_meta.schema_history SET artifact_json = $2 WHERE version = $1',
          [
            version,
            canonicalSchemaJson(catalog ? { ...plain, postgresqlCatalog: catalog } : plain),
          ],
        )
      })

    // One connection only: an upgrade that kept the one it asked the version with would wait for itself.
    const config = PostgresqlDatabaseConfigSchema.parse({
      provider: 'postgresql',
      urlEnv: URL_ENV,
      poolMax: 1,
    })
    const env = () => ({ [URL_ENV]: url })

    /** One standalone start of `program`; `during` runs while it is up. */
    const start = async (
      program: TestProgram,
      during: (prepared: PreparedPostgresqlProviderSchema) => Promise<void> = async () => {},
      postgresqlPoolFactory?: (options: PostgresqlPoolOptions) => PostgresqlPool,
    ) => {
      const prepared = await prepareEpoch2DatabaseProviderRuntime({
        config,
        env: env(),
        sqlitePath: join(home, 'db.sqlite'),
        generationPointerPath: join(home, 'database-generation.json'),
        operationsRoot: join(home, 'database-migrations'),
        contract: program.contract,
        liveSchema: program.liveSchema,
        sqliteOptions: {},
        ...(postgresqlPoolFactory ? { postgresqlPoolFactory } : {}),
      })
      if (prepared.provider !== 'postgresql') throw new Error('expected PostgreSQL')
      try {
        await during(prepared)
        return prepared.receipt
      } finally {
        await prepared.runtime.close()
      }
    }
    /** One start of a hosted slot: the migration Job applies, a serving instance verifies. */
    const hosted = async (program: TestProgram, schema: 'apply' | 'verify') => {
      const prepared = await prepareCrewStationDatabase({
        contract: program.contract,
        liveSchema: program.liveSchema,
        environment: { project: 'rfc744', service: 'aw' },
        schema,
        env: { CS_DATABASE_URL: url, AW_DATABASE_POOL_MAX: '1' },
      })
      try {
        return prepared.receipt
      } finally {
        await prepared.runtime.close()
      }
    }

    /** Lets this checkout's program upgrade until `version` is the last row, and fail there. */
    const upgradeUntil = async (version: number) => {
      await withSchemaHistoryStop(url, version, async (signature) => {
        await expect(start(currentProgram())).rejects.toThrow(signature)
      })
      expect((await installedVersions()).at(-1)).toBe(version)
    }
    /** What a start answers when the database is at `version` and the program is older: nothing applied, the successor named. */
    const openedAt = (version: number) => {
      const { contract, postgresql } = persistenceHistory()[version]!
      return {
        applied: false,
        contractDigest: contract.contract.digest,
        planDigest: postgresql.digest,
        successorContractDigest: contract.contract.digest,
      }
    }

    /** The rows an upgrade from `RELEASED` to the head leaves: the first untouched, each new one with its catalog. */
    const expectUpgradedRows = async (before: Awaited<ReturnType<typeof readRows>>) => {
      const major = await serverMajor()
      const rows = await readRows()
      expect(before.map((row) => row.version)).toEqual([RELEASED])
      expect(rows.map((row) => row.version)).toEqual(range(RELEASED, HEAD))
      expect(rows[0]!.appliedAt).toBe(before[0]!.appliedAt)
      expect(rows[0]!.text === before[0]!.text).toBe(true)
      expect('postgresqlCatalog' in rows[0]!.artifact).toBe(false)
      const embedded = persistenceHistory()
      for (const row of rows.slice(1)) {
        expect([row.version, row.artifact.postgresqlCatalog?.postgresqlMajor]).toEqual([
          row.version,
          major,
        ])
        // The very text: the embedded version and the embedded catalog of this major, nothing else.
        const expected = canonicalSchemaJson({
          ...embedded[row.version]!,
          postgresqlCatalog: catalogOf(row.version, major),
        })
        expect([row.version, row.text === expected]).toEqual([row.version, true])
      }
    }

    test('a standalone upgrade stores the catalog of the server major with every new row', async () => {
      expect((await start(programUpTo(RELEASED))).applied).toBe(true)
      const before = await readRows()
      const receipt = await start(currentProgram())
      expect(receipt.applied).toBe(true)
      expect(receipt.successorContractDigest).toBeUndefined()
      await expectUpgradedRows(before)
      expect(await olderOpens(start(programUpTo(RELEASED)))).toMatchObject(openedAt(HEAD))
    })

    test('a hosted migration Job does the same; the older slot serves, and its Job run again applies nothing', async () => {
      const older = programUpTo(RELEASED)
      expect((await hosted(older, 'apply')).applied).toBe(true)
      const before = await readRows()
      expect((await hosted(currentProgram(), 'apply')).applied).toBe(true)
      await expectUpgradedRows(before)
      const upgraded = await readRows()
      expect(await olderOpens(hosted(older, 'verify'))).toMatchObject(openedAt(HEAD))
      // Going back to the older release may run its migration Job again.
      expect(await olderOpens(hosted(older, 'apply'))).toMatchObject(openedAt(HEAD))
      expect((await readRows()).map((row) => row.text)).toEqual(upgraded.map((row) => row.text))
    })

    test('the older program opens the database wherever the upgrade stopped, and the newer one finishes it', async () => {
      const older = programUpTo(RELEASED)
      await start(older)
      const stops = range(RELEASED + 1, HEAD - 1)
      expect(stops.length).toBeGreaterThan(0)
      for (const version of stops) {
        await upgradeUntil(version)
        expect(await olderOpens(start(older))).toMatchObject(openedAt(version))
      }
      expect((await start(currentProgram())).applied).toBe(true)
      expect(await olderOpens(start(older))).toMatchObject(openedAt(HEAD))
      expect((await start(currentProgram())).applied).toBe(false)
    }, 600_000)

    test('two programs that start the upgrade at once both come up, and every version is written once', async () => {
      const older = programUpTo(RELEASED)
      await start(older)
      const before = await readRows()
      const receipts = await Promise.all([start(currentProgram()), start(currentProgram())])
      expect(receipts.map((receipt) => receipt.contractDigest)).toEqual(
        receipts.map(() => openedAt(HEAD).contractDigest),
      )
      expect(receipts.some((receipt) => receipt.applied)).toBe(true)
      await expectUpgradedRows(before)
      expect(await olderOpens(start(older))).toMatchObject(openedAt(HEAD))
    })

    test('negative control: without the catalog in the last row the older program refuses', async () => {
      const older = programUpTo(RELEASED)
      await start(older)
      await start(currentProgram())
      expect(await olderOpens(start(older))).toMatchObject(openedAt(HEAD))
      await storeCatalog(HEAD, null)
      await expect(start(older)).rejects.toMatchObject({ code: 'catalog-artifact-missing' })
      // The program that carries the version needs nothing from the row.
      expect((await start(currentProgram())).applied).toBe(false)
    })

    test('a server moved to another major: the same program opens and may back up, the older one is refused', async () => {
      const older = programUpTo(RELEASED)
      const program = currentProgram()
      await start(older)
      await start(program)
      const major = await serverMajor()
      const former = major === 17 ? 16 : 17
      await storeCatalog(HEAD, catalogOf(HEAD, former))
      const receipt = await start(program, async ({ runtime }) => {
        const source = await openPostgresqlLogicalSource({
          runtime: runtime.runtime,
          generationId: runtime.generation.payload.generationId,
          contract: program.contract,
          schemaHistory: program.liveSchema.history,
        })
        try {
          expect((await source.preflight()).schemaDigest).toBe(program.contract.digest)
        } finally {
          await source.close()
        }
      })
      expect(receipt.applied).toBe(false)
      const refusal = await olderOpens(start(older)).then(
        () => null,
        (error: unknown) => error,
      )
      expect(refusal).toMatchObject({
        code: 'catalog-postgresql-major',
        message: `schema-history catalog-postgresql-major: artifact ${former}; database ${major}`,
      })
    })

    test('the next version applied after such a move lets the older program in again', async () => {
      const older = programUpTo(RELEASED)
      await start(older)
      await upgradeUntil(HEAD - 1)
      const major = await serverMajor()
      const former = major === 17 ? 16 : 17
      await storeCatalog(HEAD - 1, catalogOf(HEAD - 1, former))
      await expect(olderOpens(start(older))).rejects.toMatchObject({
        code: 'catalog-postgresql-major',
      })
      expect((await start(currentProgram())).applied).toBe(true)
      expect(
        (await readRows()).slice(-2).map((row) => row.artifact.postgresqlCatalog?.postgresqlMajor),
      ).toEqual([former, major])
      expect(await olderOpens(start(older))).toMatchObject(openedAt(HEAD))
    })

    test('a server major without catalogs is refused before the first write', async () => {
      await start(programUpTo(RELEASED))
      /** Structure and content of both schemas. */
      const snapshot = () =>
        direct(async (sql) => {
          const catalog = await collectPostgresqlHistoryCatalog({
            provider: 'postgresql',
            execute: async (statement, values = []) =>
              (await sql.unsafe(statement, [...values])) as Record<string, unknown>[],
          })
          const tables = catalog.filter((entry) => entry.kind === 'relation')
          expect(tables.length).toBeGreaterThan(50)
          const contents: [string, string][] = []
          for (const { relation } of tables) {
            const [schema, table] = relation.split('.')
            const rows = (await sql.unsafe(
              `SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest FROM "${schema}"."${table}" t`,
            )) as { digest: string }[]
            contents.push([relation, rows[0]!.digest])
          }
          return canonicalSchemaJson({ catalog, contents })
        })
      const before = await snapshot()
      let asked = 0
      const refusal = await start(currentProgram(), undefined, (options) =>
        observedPool(options, (sql) => {
          if (sql !== MAJOR_QUERY) return sql
          asked++
          return "SELECT '190000' AS version"
        }),
      ).then(
        () => null,
        (error: unknown) => error,
      )
      expect(asked).toBe(1)
      expect(refusal).toMatchObject({
        code: 'catalog-postgresql-major',
        message: 'schema-history catalog-postgresql-major: 19',
      })
      expect((await snapshot()) === before).toBe(true)
      // On a server it does carry catalogs for, the same program goes on.
      expect((await start(currentProgram())).applied).toBe(true)
    })

    test('a fresh install and both conversions write a head without a catalog', async () => {
      const onlyRow = async () =>
        (await readRows()).map((row) => [row.version, 'postgresqlCatalog' in row.artifact])
      const withoutCatalog = [[HEAD, false]]
      const program = currentProgram()
      expect((await start(program)).applied).toBe(true)
      expect(await onlyRow()).toEqual(withoutCatalog)

      const convert = async (
        body: (runtime: ReturnType<typeof createPostgresqlDatabaseRuntime>) => Promise<void>,
      ) => {
        await newDatabase()
        const runtime = createPostgresqlDatabaseRuntime({
          config,
          env: env(),
          generationId: 'dbg_rfc744_conversion',
        })
        try {
          await body(runtime)
        } finally {
          await runtime.close()
        }
        expect(await onlyRow()).toEqual(withoutCatalog)
      }
      // The provider move and the restore of a backup into a new database.
      await convert(async (runtime) => {
        const target = await openPostgresqlLogicalTarget({
          runtime,
          operationId: 'lcop_rfc744_conversion',
          sourceGenerationId: 'dbg_rfc744_source',
          headContract: program.contract,
          contract: program.contract,
          plan: buildPostgresqlSchemaPlan(program.contract, {
            schemaHistory: persistenceSchemaBinding.history,
          }),
          schemaHistory: persistenceSchemaBinding.history,
        })
        try {
          await target.prepare(1)
        } finally {
          await target.close()
        }
      })
      // The conversion of an epoch-1 database.
      await convert(async (runtime) => {
        const target = openConversionTarget({ runtime })
        try {
          await installConversionTarget(target, {
            head: persistenceSchemaBinding.history.head(),
            metaTables: persistenceSchemaBinding.history.metaTables,
            generationId: 'dbg_rfc744_conversion',
            now: 1,
          })
        } finally {
          await target.close()
        }
      })
    })

    test('a start with nothing to apply asks for the version number, reads its own row once and no lineage with catalogs', async () => {
      await start(programUpTo(RELEASED))
      await start(currentProgram())
      const statements: { sql: string; values: readonly unknown[] }[] = []
      const receipt = await start(currentProgram(), undefined, (options) =>
        observedPool(options, (sql, values) => {
          statements.push({ sql, values })
          return sql
        }),
      )
      expect(receipt.applied).toBe(false)
      const history = statements.filter(({ sql }) =>
        /FROM "agent_workflow_meta"\."schema_history"/.test(sql),
      )
      expect(history.map(({ sql }) => /\bmax\(version\)/.test(sql))).toEqual([true, false])
      const reads = statements.filter(({ sql }) => /artifact_json|SELECT \*/.test(sql))
      expect(reads).toHaveLength(1)
      expect(reads[0]!.sql).toContain('WHERE version >= $1')
      expect(reads[0]!.values).toEqual([HEAD])
      // The major is asked for by the check of the structure alone. A second question would be the upgrade's, which then
      // reads every version with its catalog, for nothing.
      expect(statements.filter(({ sql }) => sql === MAJOR_QUERY)).toHaveLength(1)
    })

    test('a database installed by a later program goes back to that program, not to one older still', async () => {
      const installer = programUpTo(25)
      await start(installer)
      expect(await installedVersions()).toEqual([25])
      await start(currentProgram())
      expect(await installedVersions()).toEqual(range(25, HEAD))
      expect(await olderOpens(start(installer))).toMatchObject(openedAt(HEAD))
      await expect(start(programUpTo(RELEASED))).rejects.toMatchObject({
        code: 'non-expand-successor',
      })
    })
  })
