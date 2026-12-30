// An upgrade verifies the versions a database has recorded once. It used to read all of them back and recompute their digests
// for every version it applied: from version 20 to 30 that was 55 rows, or 255 in a database that had come from version 0, of
// 2 to 4 MB each (docs/audit-backlog.md, “跨多个版本升级时，每应用一版都把旧记录全部重核一遍”).
//   - The first step verifies every row, even when nothing is left to write. Each later one starts at the version the upgrade
//     finished with: the row just written, and whatever another process wrote meanwhile. A start on either database, the
//     migration Job of a hosted slot and the restore of an older backup all go this way.
//   - What was refused stays refused, with the same code: an altered row, the row just written altered or gone, a version that
//     does not follow, a difference other than the recorded one, a recorded version with other content, a version that does not
//     match its own digest. The old code passed these cases too. They are here because an upgrade that verifies too little looks
//     like any other, until a row really is altered.
//   - One refusal comes later: an older row altered while the upgrade runs. This upgrade finishes, the next one refuses. It
//     follows from the rule the user agreed to on 2026-12-25, “之后每版只核刚写下的那一版”.
// The first half works on a small history made here, on both engines; the second goes through the production entries with the
// history of this checkout and a program three versions behind (`helpers/olderBinary`).
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PostgresqlDatabaseConfigSchema } from '@agent-workflow/shared'
import { SQL } from 'bun'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { prepareDatabaseProviderForBoot } from '@/modules/system-operations/composition'
import { crewStationDatabaseConfig } from '@/modules/system-operations/infrastructure/crewstation/deploymentDatabase'
import { acquireLock, DaemonLockHeldError } from '@/platform/execution/local/daemonLock'
import { prepareHostedPostgresqlProviderRuntime } from '@/platform/persistence/databaseProviderRuntime'
import { hostedDatabaseGeneration } from '@/platform/persistence/generationValidation'
import { postgresqlHistorySession } from '@/platform/persistence/postgresql/historySession'
import type { PostgresqlPoolOptions } from '@/platform/persistence/postgresqlRuntime'
import { canonicalSchemaJson, digestSchemaContract } from '@/platform/persistence/schema/canonical'
import { column } from '@/platform/persistence/schema/dsl'
import {
  applyHistoryVersions,
  readSchemaHistoryRows,
} from '@/platform/persistence/schema/history/apply'
import { verifySchemaHistory } from '@/platform/persistence/schema/history/artifacts'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import { parameters } from '@/platform/persistence/schema/history/connection'
import { metaTableName } from '@/platform/persistence/schema/history/meta'
import type { HistorySession } from '@/platform/persistence/schema/history/session'
import type {
  HistoryPlanArtifact,
  HistoryVersion,
  SchemaEdge,
} from '@/platform/persistence/schema/history/types'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import { sqliteHistorySession } from '@/platform/persistence/sqlite/historySession'
import { removeTempDirSync } from './fixtures/tempDir'
import { createBackup } from './helpers/backups'
import {
  resolvePostgresqlTestUrlEnv,
  resolveTestProviders,
  type TestProvider,
} from './helpers/eachProvider'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import { observedPool } from './helpers/observedPostgresqlPool'
import { currentProgram, programUpTo, type TestProgram } from './helpers/olderBinary'
import { rejectionOf } from './helpers/rejectionOf'
import { liveSqlitePath, pointerPathOf } from './helpers/restoreLiveHome'
import {
  applyDueRestoreForTest,
  coldRestoreForTest,
  restoreOperationsForTest,
  stageRestoreForTest,
} from './helpers/restoreOperations'
import {
  createRfc395FixtureDatabase,
  type FixtureDatabase,
} from './helpers/rfc395FixturePostgresql'
import { describeR2Providers } from './helpers/rfc395R2Harness'
import { itemTable, parentTable, r2Registry } from './helpers/rfc395R2Schema'

// The second half applies three versions of the history of this checkout: seconds, but at load 40 the ten versions of
// `rfc744-postgresql-older-binary-reopen` were still running after 180 s.
ensureMinDefaultTimeout(180_000)

const range = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, offset) => from + offset)

// ── a small history, on both engines ─────────────────────────────────────────────────────────────────────────────────

/** When a row was written: by the upgrade under test one tick after another from `OURS` on, by anybody else at `THEIRS`. */
const OURS = 100
const THEIRS = 7

/** The version after `previous`: its items have `columns` besides their own, the last of them new. */
function successor(previous: HistoryVersion, columns: readonly string[]): HistoryVersion {
  const added = columns.at(-1)!
  const items = {
    ...itemTable,
    columns: {
      ...itemTable.columns,
      ...Object.fromEntries(columns.map((name) => [name, column.text(name, { nullable: true })])),
    },
  }
  return createHistoryVersion({
    registry: r2Registry([parentTable, items]),
    slug: added,
    previous,
    edge: { kind: 'add-column', tableId: itemTable.id, column: added },
  })
}
/** Six versions: a baseline, then the columns `step_1` to `step_5` one by one. */
const HISTORY = range(1, 5).reduce<readonly HistoryVersion[]>(
  (history, step) => [
    ...history,
    successor(
      history.at(-1)!,
      range(1, step).map((number) => `step_${number}`),
    ),
  ],
  [createHistoryVersion({ registry: r2Registry(), slug: 'baseline' })],
)
const versions = (from: number, to: number) => HISTORY.slice(from, to + 1)

/** `version` with another difference recorded, under a digest that fits. The compiler refuses to build one. */
function claiming(version: HistoryVersion, edge: SchemaEdge): HistoryVersion {
  const { digest: _digest, ...contract } = { ...version.contract, edge }
  return { ...version, contract: { ...contract, digest: digestSchemaContract(contract) } }
}
/** `version` as another build has it whose plans hold one statement more, under digests that fit. The contract is the same. */
function withMoreStatements(version: HistoryVersion): HistoryVersion {
  const longer = ({ digest: _digest, ...plan }: HistoryPlanArtifact): HistoryPlanArtifact => {
    const changed = { ...plan, statements: [...plan.statements, 'SELECT 1'] }
    return { ...changed, digest: digestSchemaContract(changed) }
  }
  return { ...version, sqlite: longer(version.sqlite), postgresql: longer(version.postgresql) }
}
/** `version` with a statement more in its SQLite plan, under the digest it had before. */
function spoiled({ sqlite, ...version }: HistoryVersion): HistoryVersion {
  return { ...version, sqlite: { ...sqlite, statements: [...sqlite.statements, 'SELECT 1'] } }
}

describeR2Providers('an upgrade verifies the recorded versions once', (h) => {
  const table = () => metaTableName(h.provider, 'schema_history')
  const session = (): HistorySession =>
    h.provider === 'sqlite' ? sqliteHistorySession(h.sqlite) : postgresqlHistorySession(h.pool)

  /** Versions written by somebody else: an earlier upgrade, or another process. */
  const record = (recorded: readonly HistoryVersion[]) =>
    applyHistoryVersions(session(), { versions: recorded, now: () => THEIRS })
  /** A database that has the versions 0 to `last`, and one item. */
  const install = async (last: number) => {
    await record(versions(0, last))
    await h.native.execute(`INSERT INTO ${h.table('r2_items')} (id) VALUES ('kept')`)
  }
  /**
   * The upgrade under test: whether it wrote any version, and how many version rows each of its transactions read back.
   * `ahead[n]` is what somebody else does right before its nth transaction.
   */
  const upgrade = async (
    pending: readonly HistoryVersion[],
    ahead: Readonly<Record<number, () => Promise<unknown>>> = {},
  ) => {
    const real = session()
    const read: number[] = []
    const watched: HistorySession = {
      ...real,
      async transaction(body) {
        await ahead[read.length + 1]?.()
        const position = read.push(0) - 1
        return await real.transaction((connection) =>
          body({
            ...connection,
            async execute(sql, values) {
              const rows = await connection.execute(sql, values)
              read[position]! += rows.filter((row) => 'artifact_json' in row).length
              return rows
            },
          }),
        )
      },
    }
    let clock = OURS
    const wrote = await applyHistoryVersions(watched, { versions: pending, now: () => clock++ })
    return { wrote, read }
  }

  /** Every recorded version, with the time it was written. */
  const written = async () =>
    (await readSchemaHistoryRows(h.native)).map((row) => [row.version, row.appliedAt])
  const recorded = async () => (await written()).map(([version]) => version)
  /** The rows form one history: none is missing, each follows the one before. */
  const expectOneHistory = async () =>
    verifySchemaHistory((await readSchemaHistoryRows(h.native)).map((row) => row.artifact))
  /** Structure and content of all an upgrade could have touched. */
  const snapshot = () =>
    session().read(async (connection, catalog) =>
      canonicalSchemaJson({
        structure: await catalog(),
        history: await connection.execute(`SELECT * FROM ${table()} ORDER BY version`),
        items: await connection.execute(`SELECT * FROM ${h.table('r2_items')} ORDER BY id`),
      }),
    )

  const spoil = (version: number) =>
    h.native.execute(`UPDATE ${table()} SET contract_digest = 'changed' WHERE version = ${version}`)
  const remove = (version: number) =>
    h.native.execute(`DELETE FROM ${table()} WHERE version = ${version}`)
  const rewrite = async (
    version: number,
    change: (artifact: HistoryVersion) => HistoryVersion,
  ): Promise<void> => {
    const [row] = await readSchemaHistoryRows(h.native, version)
    await h.native.execute(
      `UPDATE ${table()} SET artifact_json = ${parameters(h.native, 1)} WHERE version = ${version}`,
      [canonicalSchemaJson(change(row!.artifact))],
    )
  }

  /** The upgrade is refused with `code`, and the database is as it was. */
  const expectUntouched = async (code: string, pending: readonly HistoryVersion[]) => {
    const before = await snapshot()
    expect(await rejectionOf(upgrade(pending))).toMatchObject({ code })
    expect((await snapshot()) === before).toBe(true)
  }
  /** The upgrade is refused with `code`, and the database has the versions up to `last`. */
  const expectStopAt = async (last: number, code: string, ...run: Parameters<typeof upgrade>) => {
    expect(await rejectionOf(upgrade(...run))).toMatchObject({ code })
    expect(await recorded()).toEqual(range(0, last))
  }

  describe('what its steps read back', () => {
    test.each([
      [0, 4, [1, 1, 1, 1]],
      [2, 5, [3, 1, 1]],
    ])(
      'from version %i to %i: every row in the first step, then only the version just written',
      async (has, to, read) => {
        await install(has)
        expect(await upgrade(versions(has + 1, to))).toEqual({ wrote: true, read })
        expect(await written()).toEqual([
          ...range(0, has).map((version) => [version, THEIRS]),
          ...range(has + 1, to).map((version, nth) => [version, OURS + nth]),
        ])
        await expectOneHistory()
      },
    )

    test('nothing to apply opens no transaction', async () => {
      await install(0)
      expect(await upgrade([])).toEqual({ wrote: false, read: [] })
    })

    test.each([4, 5])(
      'a process that comes last, to a database another one took to version %i, needs one transaction and writes nothing',
      async (last) => {
        await install(last)
        const before = await snapshot()
        expect(await upgrade(versions(1, 4))).toEqual({ wrote: false, read: [last + 1] })
        expect((await snapshot()) === before).toBe(true)
      },
    )

    test('versions another process wrote before it began are left alone, the rest is written', async () => {
      await install(2)
      expect(await upgrade(versions(1, 4))).toEqual({ wrote: true, read: [3, 1] })
      expect(await written()).toEqual([
        [0, THEIRS],
        [1, THEIRS],
        [2, THEIRS],
        [3, OURS],
        [4, OURS + 1],
      ])
      await expectOneHistory()
    })

    test('the step that finds all but the last one written writes it, and the upgrade says so', async () => {
      await install(2)
      expect(await upgrade(versions(1, 3))).toEqual({ wrote: true, read: [3] })
      expect(await recorded()).toEqual([0, 1, 2, 3])
    })

    test('a version another process writes in between is verified, kept, and followed by the next one', async () => {
      await install(0)
      const between = { 2: () => record(versions(2, 2)) }
      expect(await upgrade(versions(1, 4), between)).toEqual({ wrote: true, read: [1, 2, 1] })
      expect(await written()).toEqual([
        [0, THEIRS],
        [1, OURS],
        [2, THEIRS],
        [3, OURS + 1],
        [4, OURS + 2],
      ])
      await expectOneHistory()
    })

    test('it answers that it wrote something, even if another process wrote the last version', async () => {
      await install(0)
      const between = { 3: () => record(versions(3, 3)) }
      expect((await upgrade(versions(1, 3), between)).wrote).toBe(true)
      expect(await written()).toEqual([
        [0, THEIRS],
        [1, OURS],
        [2, OURS + 1],
        [3, THEIRS],
      ])
    })

    test('an older row altered while it runs is found by the next upgrade, not by this one', async () => {
      await install(0)
      expect(await upgrade(versions(1, 3), { 2: () => spoil(0) })).toEqual({
        wrote: true,
        read: [1, 1, 1],
      })
      expect(await recorded()).toEqual([0, 1, 2, 3])
      await expectUntouched('receipt-mismatch', versions(4, 4))
    })
  })

  describe('a row altered before the upgrade is refused by its first step, and the database stays as it was', () => {
    test.each([
      ['three versions to apply', versions(3, 5)],
      ['one version to apply', versions(3, 3)],
      ['nothing left to write, another process having written it', versions(1, 2)],
    ])('its digest, with %s', async (_case, pending) => {
      await install(2)
      await spoil(0)
      await expectUntouched('receipt-mismatch', pending)
    })

    test('its digest, the row being newer than the last version to apply', async () => {
      await install(5)
      await spoil(5)
      await expectUntouched('receipt-mismatch', versions(1, 4))
    })

    test('its content', async () => {
      await install(2)
      await rewrite(0, (artifact) => ({
        ...artifact,
        contract: { ...artifact.contract, slug: 'changed' },
      }))
      await expectUntouched('digest-mismatch', versions(3, 5))
    })

    // Only an upgrade on PostgreSQL stores one (RFC-744).
    if (h.provider === 'postgresql')
      test('its catalog', async () => {
        await record([
          { ...HISTORY[0]!, postgresqlCatalog: await h.catalog(HISTORY[0]!) },
          ...versions(1, 2),
        ])
        await rewrite(0, ({ postgresqlCatalog, ...artifact }) => ({
          ...artifact,
          postgresqlCatalog: {
            ...postgresqlCatalog!,
            postgresqlMajor: postgresqlCatalog!.postgresqlMajor + 1,
          },
        }))
        await expectUntouched('catalog-artifact-digest', versions(3, 5))
      })
  })

  describe('each later step goes by what the database holds, not by what the upgrade remembers', () => {
    test('the version just written was altered', async () => {
      await install(0)
      await expectStopAt(1, 'receipt-mismatch', versions(1, 3), { 2: () => spoil(1) })
    })

    test('the version just written is gone', async () => {
      await install(0)
      await expectStopAt(0, 'predecessor', versions(1, 3), { 2: () => remove(1) })
    })

    test('a version another process wrote in between was altered', async () => {
      await install(0)
      const between = async () => {
        await record(versions(2, 2))
        await spoil(2)
      }
      await expectStopAt(2, 'receipt-mismatch', versions(1, 3), { 2: between })
    })

    test('the first of two versions another process wrote in between was altered', async () => {
      await install(0)
      const between = async () => {
        await record(versions(2, 3))
        await spoil(2)
      }
      await expectStopAt(3, 'receipt-mismatch', versions(1, 4), { 2: between })
    })

    test('the first of two versions another process wrote in between is gone', async () => {
      await install(0)
      const between = async () => {
        await record(versions(2, 3))
        await remove(2)
      }
      expect(await rejectionOf(upgrade(versions(1, 4), { 2: between }))).toMatchObject({
        code: 'predecessor',
      })
      expect(await recorded()).toEqual([0, 1, 3])
    })
  })

  describe('a version that must not be applied stops the upgrade at the one before', () => {
    test('one that skips a version', async () => {
      await install(0)
      await expectStopAt(1, 'predecessor', [HISTORY[1]!, HISTORY[3]!])
    })

    test.each<[string, SchemaEdge, string]>([
      [
        'another column',
        { kind: 'add-column', tableId: 'r2_items', column: 'step_9' },
        'edge-diff-mismatch',
      ],
      ['another kind of change', { kind: 'add-table', tableId: 'r2_items' }, 'ambiguous-diff'],
    ])('one that records %s than it makes', async (_case, edge, code) => {
      await install(0)
      await expectStopAt(1, code, [HISTORY[1]!, claiming(HISTORY[2]!, edge)])
    })

    test.each([
      ['after the upgrade wrote the one before', 0],
      ['after the one another process wrote', 1],
    ])('one that does not match its own digest, %s', async (_case, last) => {
      await install(last)
      await expectStopAt(1, 'digest-mismatch', [HISTORY[1]!, spoiled(HISTORY[2]!)])
    })

    test('one that does not match its own digest, as the first of all', async () => {
      await install(1)
      await expectUntouched('digest-mismatch', [spoiled(HISTORY[2]!)])
    })

    test('one the database has with other content', async () => {
      await install(0)
      await record([successor(HISTORY[0]!, ['other'])])
      await expectUntouched('immutable-version', versions(1, 2))
    })

    test('one the database has with other statements, after one that is the same', async () => {
      await install(1)
      await record([withMoreStatements(HISTORY[2]!)])
      await expectUntouched('immutable-version', versions(1, 3))
    })

    test('one that fails: its changes are undone, the error is the one the database raised, and a new upgrade starts over', async () => {
      const raised = 'version 3 cannot be recorded today'
      await install(0)
      for (const statement of h.provider === 'sqlite'
        ? [
            `CREATE TRIGGER refuse_version BEFORE INSERT ON ${table()} WHEN NEW.version = 3 BEGIN SELECT RAISE(ABORT, '${raised}'); END`,
          ]
        : [
            `CREATE FUNCTION public.refuse_version() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${raised}'; END $$`,
            `CREATE TRIGGER refuse_version BEFORE INSERT ON ${table()} FOR EACH ROW WHEN (NEW.version = 3) EXECUTE FUNCTION public.refuse_version()`,
          ])
        await h.native.execute(statement)

      const error = await rejectionOf(upgrade(versions(1, 4)))
      expect((error as Error).message).toBe(raised)
      expect(await recorded()).toEqual([0, 1, 2])
      const [item] = await h.native.execute(`SELECT * FROM ${h.table('r2_items')}`)
      expect(Object.keys(item!).filter((name) => name.startsWith('step_'))).toEqual([
        'step_1',
        'step_2',
      ])

      await h.native.execute(
        `DROP TRIGGER refuse_version${h.provider === 'sqlite' ? '' : ` ON ${table()}`}`,
      )
      const again = await upgrade(versions(3, 4))
      expect([again.wrote, again.read[0]]).toEqual([true, 3])
      expect(await recorded()).toEqual([0, 1, 2, 3, 4])
      await expectOneHistory()
    })
  })
})

// ── the history of this checkout, through the production entries ─────────────────────────────────────────────────────

const HEAD = persistenceHead().contract.version
/** Three versions behind, so that the upgrade has a first step, one in the middle and a last one. */
const BEHIND = HEAD - 3
/** From which version on its three steps read the history back. */
const STEPS = [0, HEAD - 2, HEAD - 1]
const READ_BACK = /\bartifact_json FROM \S*schema_history" WHERE version >= /
const URL_ENV = 'UPGRADE_ONCE_DATABASE_URL'

const homes: string[] = []
const databases: FixtureDatabase[] = []
afterEach(async () => {
  for (const home of homes.splice(0)) removeTempDirSync(home)
  for (const database of databases.splice(0)) await database.drop()
}, 60_000)
const newHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'aw-upgrade-once-'))
  homes.push(home)
  return home
}
const newDatabase = async () => {
  const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
  const server = urlEnv ? process.env[urlEnv] : undefined
  if (!server) throw new Error('these cases need a disposable PostgreSQL server')
  const database = await createRfc395FixtureDatabase(server)
  databases.push(database)
  return database.url
}

/** What the daemon, `migrate` and the commands that open the database hand to their common preparation. */
const preparation = (home: string, program: TestProgram) => ({
  sqlitePath: join(home, 'db.sqlite'),
  generationPointerPath: pointerPathOf(home),
  operationsRoot: join(home, 'database-migrations'),
  lockPath: join(home, '.daemon.lock'),
  contract: program.contract,
  liveSchema: program.liveSchema,
  sqliteOptions: {},
  // The copy made before an upgrade has its own cases.
  backupOnMigration: false,
})

/**
 * From which versions on the steps of an upgrade read the history back while `work` runs, on SQLite: there only a step reads it
 * inside a transaction. A start also asks for the installed version with the same statement, outside of one.
 */
async function stepsReadFrom(work: () => Promise<unknown>): Promise<number[]> {
  const from: number[] = []
  const query = Database.prototype.query
  const watching = spyOn(Database.prototype, 'query').mockImplementation(function (
    this: Database,
    sql: string,
  ) {
    const statement = query.call(this, sql)
    if (!this.inTransaction || !READ_BACK.test(sql)) return statement
    return {
      all(fromVersion: number) {
        from.push(fromVersion)
        return statement.all(fromVersion)
      },
    }
  } as unknown as Database['query'])
  try {
    await work()
  } finally {
    watching.mockRestore()
  }
  return from
}
/** The same on PostgreSQL, for a pool that notes in `from`. The check of the opened database is in it too, as the last one. */
const watchedPool = (from: number[]) => (options: PostgresqlPoolOptions) =>
  observedPool(options, (sql, values) => {
    if (READ_BACK.test(sql)) from.push(Number(values[0]))
    return sql
  })

function inFile<T>(path: string, body: (database: Database) => T): T {
  const database = new Database(path)
  try {
    return body(database)
  } finally {
    database.close()
  }
}
const recordedIn = (path: string) =>
  inFile(path, (database) =>
    (
      database.query('SELECT version FROM aw_meta_schema_history ORDER BY version').all() as {
        version: number
      }[]
    ).map((row) => row.version),
  )
async function recordedAt(url: string): Promise<number[]> {
  const sql = new SQL(url, { max: 1 })
  try {
    const rows = (await sql.unsafe(
      'SELECT version FROM agent_workflow_meta.schema_history ORDER BY version',
    )) as { version: number | string }[]
    return rows.map((row) => Number(row.version))
  } finally {
    await sql.close({ timeout: 5 })
  }
}

/** One start of `program` on a SQLite installation; `during` runs while it is up. */
async function startSqlite(
  home: string,
  program: TestProgram,
  during: (db: DbClient) => Promise<void> = async () => {},
): Promise<void> {
  const prepared = await prepareDatabaseProviderForBoot({
    ...preparation(home, program),
    config: { provider: 'sqlite' },
  })
  try {
    await during(prepared.openBootstrapClient() as DbClient)
  } finally {
    await prepared.runtime.close()
  }
}
/** An installation. `start` starts a program on it once and answers from which versions on the history was read back. */
async function installation(provider: TestProvider) {
  const home = newHome()
  const { lockPath } = preparation(home, currentProgram())
  if (provider === 'sqlite')
    return {
      lockPath,
      start: (program: TestProgram) => stepsReadFrom(() => startSqlite(home, program)),
      recorded: async () => recordedIn(liveSqlitePath(home)),
    }
  const url = await newDatabase()
  const config = PostgresqlDatabaseConfigSchema.parse({
    provider: 'postgresql',
    urlEnv: URL_ENV,
    poolMax: 1,
  })
  return {
    lockPath,
    async start(program: TestProgram) {
      const from: number[] = []
      const prepared = await prepareDatabaseProviderForBoot({
        ...preparation(home, program),
        config,
        env: { [URL_ENV]: url },
        postgresqlPoolFactory: watchedPool(from),
      })
      await prepared.runtime.close()
      return from
    },
    recorded: () => recordedAt(url),
  }
}

for (const provider of resolveTestProviders(process.env))
  describe(`the production entries verify the recorded versions once [${provider}]`, () => {
    // A start ends by checking the database it opened. On PostgreSQL that reads its own version with the statement of a step.
    const opening = provider === 'postgresql' ? [HEAD] : []

    test('a start three versions behind', async () => {
      const { start, recorded } = await installation(provider)
      await start(programUpTo(BEHIND))
      expect(await start(currentProgram())).toEqual([...STEPS, ...opening])
      expect(await recorded()).toEqual(range(BEHIND, HEAD))
    })

    test('a start with nothing to apply does not ask for the upgrade lock, which a running daemon holds', async () => {
      const { lockPath, start } = await installation(provider)
      await start(programUpTo(BEHIND))
      await start(currentProgram())
      const daemon = acquireLock(lockPath)
      try {
        expect(await start(currentProgram())).toEqual(opening)
        expect(daemon.isHeld!()).toBe(true)
      } finally {
        daemon.release()
      }
    })

    test('a start with versions to apply asks for the lock before the first of them', async () => {
      const { lockPath, start, recorded } = await installation(provider)
      await start(programUpTo(BEHIND))
      const daemon = acquireLock(lockPath)
      try {
        expect(await rejectionOf(start(currentProgram()))).toBeInstanceOf(DaemonLockHeldError)
        expect(await recorded()).toEqual([BEHIND])
      } finally {
        daemon.release()
      }
    })

    if (provider === 'postgresql')
      test('the migration Job of a hosted slot three versions behind', async () => {
        const url = await newDatabase()
        const env = { CS_DATABASE_URL: url, AW_DATABASE_POOL_MAX: '1' }
        const migrate = async (program: TestProgram) => {
          const from: number[] = []
          const prepared = await prepareHostedPostgresqlProviderRuntime({
            config: crewStationDatabaseConfig(env),
            contract: program.contract,
            liveSchema: program.liveSchema,
            generation: hostedDatabaseGeneration({
              project: 'upgrade-once',
              service: 'aw',
              schemaDigest: program.contract.digest,
            }),
            schema: 'apply',
            env,
            postgresqlPoolFactory: watchedPool(from),
          })
          await prepared.runtime.close()
          return from
        }
        await migrate(programUpTo(BEHIND))
        expect(await migrate(currentProgram())).toEqual([...STEPS, ...opening])
        expect(await recordedAt(url)).toEqual(range(BEHIND, HEAD))
      })

    if (provider === 'sqlite') {
      /** A backup the user made with `program`, not the copy an upgrade makes: a newer program refuses that one. */
      const backupMadeBy = async (program: TestProgram, home: string) => {
        let path = ''
        await startSqlite(home, program, async (db) => {
          path = (await createBackup({ contract: program.contract, db, appHome: home })).path
        })
        return path
      }

      test.each(['the command line', 'the next start'])(
        'the restore of a backup three versions behind, by %s',
        async (by) => {
          const backup = await backupMadeBy(programUpTo(BEHIND), newHome())
          const appHome = newHome()
          await startSqlite(appHome, currentProgram())
          const from = await stepsReadFrom(async () => {
            if (by === 'the command line') {
              await coldRestoreForTest(backup, { appHome, noSafetyBackup: true })
              return
            }
            await stageRestoreForTest(backup, { appHome, noSafetyBackup: true })
            expect(await applyDueRestoreForTest({ appHome })).toBe('applied')
          })
          expect(from).toEqual(STEPS)
          expect(recordedIn(liveSqlitePath(appHome))).toEqual(range(BEHIND, HEAD))
        },
      )

      test('a backup whose older row was altered before it was made is not restored', async () => {
        const source = newHome()
        const writer = programUpTo(BEHIND + 1)
        await startSqlite(source, programUpTo(BEHIND))
        await startSqlite(source, writer)
        expect(recordedIn(liveSqlitePath(source))).toEqual([BEHIND, BEHIND + 1])
        inFile(liveSqlitePath(source), (database) =>
          database.exec(
            `UPDATE aw_meta_schema_history SET contract_digest = 'changed' WHERE version = ${BEHIND}`,
          ),
        )
        const backup = await backupMadeBy(writer, source)

        const appHome = newHome()
        await startSqlite(appHome, currentProgram())
        const live = liveSqlitePath(appHome)
        const pointer = readFileSync(pointerPathOf(appHome), 'utf8')
        /** What a reader finds in the live file, whether or not its log has been merged into it. */
        const content = () => inFile(live, (database) => database.serialize())
        const before = content()
        expect(
          await rejectionOf(coldRestoreForTest(backup, { appHome, noSafetyBackup: true })),
        ).toMatchObject({ code: 'restore-operation-incomplete' })
        const { operation } = await restoreOperationsForTest({ appHome }).status()
        expect(operation?.payload.failure).toMatchObject({
          step: 'stage',
          code: 'receipt-mismatch',
        })
        expect(readFileSync(pointerPathOf(appHome), 'utf8')).toBe(pointer)
        expect(content().equals(before)).toBe(true)
      })
    }
  })
