// RFC-749: installations that earlier releases left, for the tests of what this release says to them and of what it makes of
// them. v0.19.2 is the last release of the previous format. An installation of this format is installed from the recorded head of
// its version, as the release with that version did it. An installation one of them converted: `switchedInstallations.ts`.
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { persistenceHistory } from '@/bootstrap/persistenceHead'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import type { AutoUpgradeRecord } from '@/modules/system-operations/domain/epochSwitch/autoUpgrade'
import { UPGRADE_FLOOR } from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import { createAutoUpgradeRecords } from '@/modules/system-operations/infrastructure/epochSwitch/autoUpgradeRecords'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import {
  readGenerationPointerV2,
  writeGenerationPointerV2,
} from '@/platform/persistence/generationPointerV2'
import { hostedDatabaseGeneration } from '@/platform/persistence/generationValidation'
import { postgresqlHistorySession } from '@/platform/persistence/postgresql/historySession'
import {
  installedSchemaVersion,
  installHistoryHead,
  type InstallHistoryHeadOptions,
} from '@/platform/persistence/schema/history/apply'
import {
  sqliteHistoryConnection,
  type HistoryConnection,
} from '@/platform/persistence/schema/history/connection'
import { metaTableName } from '@/platform/persistence/schema/history/meta'
import { sqliteHistorySession } from '@/platform/persistence/sqlite/historySession'
import type { ServerDatabase } from './installationState'
import { liveSqlitePath, pointerPathOf } from './restoreLiveHome'
import { materializeFrozenEpoch1Sqlite, openFrozenTestSqlite } from './rfc398FrozenSqliteFixture'
import type { rfc398Postgresql } from './rfc398Postgresql'

export type PostgresqlServer = Awaited<ReturnType<typeof rfc398Postgresql>>

/** The variable that names the database of a PostgreSQL home; the settings v0.19.2 left name this one, too. */
export const DATABASE_URL_ENV = 'AW_PG_URL'

export function writeSettings(home: string, settings: object): void {
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'config.json'), JSON.stringify(settings))
}

/** The one workflow in a database of the previous format. */
export const KEPT_WORKFLOW = `(id, name, definition) VALUES ('kept-workflow', 'kept', '{"$schema_version":3,"inputs":[],"nodes":[],"edges":[]}')`

/** A database file of the previous format in its last state, four migrations after v0.19.2. One workflow is in it. */
export async function previousFormatFile(path: string): Promise<void> {
  await materializeFrozenEpoch1Sqlite(path)
  const database = openFrozenTestSqlite(path)
  try {
    database.exec(`INSERT INTO workflows ${KEPT_WORKFLOW}`)
    database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    database.close()
  }
}

/** The previous format on SQLite: the database beside the settings, no pointer. */
export async function previousFormatOnSqlite(home: string): Promise<void> {
  writeSettings(home, {})
  await previousFormatFile(join(home, 'db.sqlite'))
}

/** An installation of v0.19.2 on PostgreSQL was captured twice: while its move from SQLite could still be taken back, and once
 * that had ended. */
type Move = 'open' | 'ended'
const captured = (move: Move): string =>
  resolve(
    import.meta.dir,
    '../fixtures/release-upgrade/rfc349-finalize/v0.19.2',
    move === 'open' ? 'before' : 'after',
  )

/** v0.19.2 on PostgreSQL. */
export async function previousFormatOnPostgresql(
  server: PostgresqlServer,
  home: string,
  move: Move = 'ended',
) {
  cpSync(join(captured(move), 'home'), home, { recursive: true })
  const database = await server.create()
  await server.restore(database.database, join(captured(move), 'postgres.sql.gz'))
  return database
}

/** The file that names the database of a PostgreSQL home, as v0.19.2 wrote it. */
export function writePreviousFormatPointer(home: string): void {
  cpSync(pointerPathOf(join(captured('ended'), 'home')), pointerPathOf(home))
}

export const GENERATION = 'dbg_of_an_earlier_release'

/** Where every release of this format puts the file of its database, under the home. */
const fileOf = (generationId: string): string => `databases/${generationId}/db.sqlite`

const KEPT = "(id, name, created_at, updated_at) VALUES ('kept-group', 'kept', 1, 1)"

export function recordedVersion(version: number) {
  const recorded = persistenceHistory().find((entry) => entry.contract.version === version)
  if (recorded === undefined) throw new Error(`version ${version} of the schema is not recorded`)
  return recorded
}

const installation = (
  version: number,
  how: Pick<InstallHistoryHeadOptions, 'generationId' | 'installPath'> = {
    generationId: GENERATION,
    installPath: 'new-install',
  },
): InstallHistoryHeadOptions => ({
  ...how,
  version: recordedVersion(version),
  metaTables: EPOCH2_META_TABLES,
  now: () => 1,
})

/** A database file of this format at a version of the schema. One repository group is in it. */
export async function databaseFileAtVersion(
  path: string,
  version: number,
  generationId = GENERATION,
): Promise<void> {
  mkdirSync(dirname(path), { recursive: true })
  const database = openFrozenTestSqlite(path)
  try {
    database.exec('PRAGMA journal_mode = WAL')
    await installHistoryHead(
      sqliteHistorySession(database),
      installation(version, { generationId, installPath: 'new-install' }),
    )
    database.exec(`INSERT INTO repo_groups ${KEPT}`)
  } finally {
    database.close()
  }
}

/** The same in an empty database of the server. */
export async function fillDatabaseAtVersion(
  server: PostgresqlServer,
  { database, sql }: NonNullable<ServerDatabase>,
  version: number,
  generation?: Parameters<typeof installation>[1],
): Promise<void> {
  const pool = server.runtime(database).providerPool()
  await installHistoryHead(postgresqlHistorySession(pool), installation(version, generation))
  await sql.unsafe(`INSERT INTO agent_workflow.repo_groups ${KEPT}`)
}

/** A database of this format on the server, in use. */
async function databaseWith(
  server: PostgresqlServer,
  version: number,
  generation?: Parameters<typeof installation>[1],
) {
  const database = await server.create()
  await fillDatabaseAtVersion(server, database, version, generation)
  // Without this mark it is a first installation that was interrupted: the next start takes that over without a pointer.
  await database.sql.unsafe('UPDATE agent_workflow_meta.first_write SET first_live_write_at = 1')
  return database
}

/** The database of a hosted service, as the job of the release with this version of the schema left it. */
export async function hostedDatabaseAtVersion(
  server: PostgresqlServer,
  version: number,
  service: { readonly project: string; readonly service: string },
) {
  const { payload } = hostedDatabaseGeneration({
    ...service,
    schemaDigest: recordedVersion(version).contract.contract.digest,
  })
  const { generationId } = payload
  return await databaseWith(server, version, { generationId, installPath: 'hosted-installation' })
}

/** An installation of this format, in use, at a version of the schema: on the server when one is given, else on SQLite. */
export async function installAtVersion(
  home: string,
  version: number,
  server: PostgresqlServer | null,
) {
  const database = server && (await databaseWith(server, version))
  const provider = database ? 'postgresql' : 'sqlite'
  writeSettings(home, database ? { database: { provider, urlEnv: DATABASE_URL_ENV } } : {})
  if (database === null) {
    await databaseFileAtVersion(join(home, fileOf(GENERATION)), version)
    await markFirstWrite(home, null, 1)
  }

  const recorded = recordedVersion(version)
  writeGenerationPointerV2({
    pointerPath: pointerPathOf(home),
    payload: {
      version: 2,
      schemaEpoch: 2,
      generationId: GENERATION,
      provider,
      role: 'installed',
      database: database
        ? { kind: 'postgresql-target', profileRef: `env:${DATABASE_URL_ENV}` }
        : { kind: 'sqlite-file', relativePath: fileOf(GENERATION) },
      contractDigest: recorded.contract.contract.digest,
      planDigest: recorded[provider].digest,
      operationId: null,
      manifestDigest: null,
      activatedAt: 1,
      previous: null,
    },
  })
  return database
}

/** On the server, or in this file. */
type DatabaseAt = NonNullable<ServerDatabase> | string

const databaseInUse = (home: string, server: ServerDatabase): DatabaseAt =>
  server ??
  (existsSync(pointerPathOf(home)) ? liveSqlitePath(home) : join(home, fileOf(GENERATION)))

/** Runs a statement on one of the tables in which a database says what it is. */
async function runOnMeta(
  database: DatabaseAt,
  table: string,
  statement: (table: string) => string,
): Promise<void> {
  if (typeof database !== 'string') {
    await database.sql.unsafe(statement(metaTableName('postgresql', table)))
    return
  }
  const file = openFrozenTestSqlite(database)
  try {
    file.exec(statement(metaTableName('sqlite', table)))
  } finally {
    file.close()
  }
}

/** Changes one of the tables in which a database says what it is. */
export const changeMetaOf = (database: DatabaseAt, table: string, set: string) =>
  runOnMeta(database, table, (name) => `UPDATE ${name} SET ${set}`)

/** The same in the database in use. */
export const changeMeta = (home: string, server: ServerDatabase, table: string, set: string) =>
  changeMetaOf(databaseInUse(home, server), table, set)

/** Nothing in the database in use says any more which version of the schema it has. No release leaves that behind. */
export const forgetVersion = (home: string, server: ServerDatabase) =>
  runOnMeta(databaseInUse(home, server), 'schema_history', (name) => `DROP TABLE ${name}`)

/** What is recorded about the version of an installation cannot be read any more. Which version it is, still can. */
export const spoilRecord = (home: string, server: ServerDatabase) =>
  changeMeta(home, server, 'schema_history', "artifact_json = 'spoiled'")

/** Whether somebody has written to the database in use since it was made: with a time yes, with null not yet. */
export const markFirstWrite = (home: string, server: ServerDatabase, at: number | null) =>
  changeMeta(home, server, 'first_write', `first_live_write_at = ${at ?? 'NULL'}`)

/** Makes it a first installation that was interrupted before it wrote its pointer. */
export async function interruptedInstallation(home: string, server: ServerDatabase) {
  rmSync(pointerPathOf(home))
  await markFirstWrite(home, server, null)
}

/** The records of an automatic upgrade that v0.20.1 began, as their writer leaves them. */
export async function recordUpgrade(
  home: string,
  provider: DatabaseProvider,
  operationId: string,
  ...then: AutoUpgradeRecord['kind'][]
): Promise<void> {
  const records = createAutoUpgradeRecords(home)
  await records.append(operationId, 'intent', {
    sessionSequence: 1,
    provider,
    candidateBuild: UPGRADE_FLOOR.through,
    trigger: 'epoch1',
  })
  for (const kind of then) await records.append(operationId, kind, {})
}

/** The version of the schema a database is at now, and what is left of its content. */
async function contentOf(connection: HistoryConnection, schema: string) {
  const names = async (table: string) =>
    (await connection.execute(`SELECT name FROM ${schema}${table} ORDER BY name`)).map((row) =>
      String(row.name),
    )
  return {
    version: await installedSchemaVersion(connection),
    groups: await names('repo_groups'),
    workflows: await names('workflows'),
  }
}

export const databaseNow = ({ sql }: NonNullable<ServerDatabase>) =>
  contentOf(
    {
      provider: 'postgresql',
      execute: async (query, values = []) => await sql.unsafe(query, [...values]),
    },
    'agent_workflow.',
  )

/** The same of the database an installation of this format uses now, and which one that is. */
export async function installedNow(home: string, server: ServerDatabase) {
  const { payload } = readGenerationPointerV2(pointerPathOf(home))
  const { generationId } = payload
  if (payload.database.kind === 'postgresql-target') {
    if (server === null) throw new Error('the pointer names a PostgreSQL database')
    return { generationId, ...(await databaseNow(server)) }
  }
  const database = openFrozenTestSqlite(resolve(home, payload.database.relativePath))
  try {
    return { generationId, ...(await contentOf(sqliteHistoryConnection(database), '')) }
  } finally {
    database.close()
  }
}
