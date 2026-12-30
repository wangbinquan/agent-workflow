// RFC-749: installations that another release took out of the previous format. Every file of the home is what a switch writes:
// the converter that did it is still in this program. It ends at the schema of this release, so where a test is about what
// v0.20.1 left, a database with its version takes the place of the converted one (`atVersionOfThatRelease`).
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { EpochSwitchJournalPayload } from '@/modules/system-operations/domain/epochSwitch/model'
import { UPGRADE_FLOOR } from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import { loadConfig } from '@/platform/configuration/fileConfiguration'
import { readGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { writeDatabaseGenerationAtomic } from '@/platform/persistence/generationStore'
import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import { parsePostgresqlProfileRef } from '@/platform/persistence/postgresqlProfileRef'
import {
  changeMeta,
  changeMetaOf,
  DATABASE_URL_ENV,
  databaseFileAtVersion,
  fillDatabaseAtVersion,
  KEPT_WORKFLOW,
  previousFormatOnSqlite,
  recordedVersion,
  writeSettings,
  type PostgresqlServer,
} from './earlierInstallations'
import { automaticUpgradeOf, converterMaterial, localEpochSwitch } from './epochSwitchProgram'
import type { ServerDatabase } from './installationState'
import { liveSqlitePath, pointerPathOf } from './restoreLiveHome'
import { nativeEpoch1Database } from './rfc398AutoUpgradePostgresql'

type OnServer = NonNullable<ServerDatabase> & { readonly url: string }

/** The database in use after a switch on the server, and the one before it, which the settings still name. */
export interface SwitchedDatabase extends OnServer {
  readonly before: OnServer
}

/**
 * What was converted. The captured home of v0.19.2 on PostgreSQL will not do: what its move from SQLite put away lies in files
 * that were not captured. This database was on the server from the first day.
 */
async function previousFormat(home: string, server: PostgresqlServer | null) {
  if (server === null) {
    await previousFormatOnSqlite(home)
    return null
  }
  const database = await nativeEpoch1Database(server)
  await database.sql.unsafe(`INSERT INTO agent_workflow.workflows ${KEPT_WORKFLOW}`)
  writeSettings(home, { database: { provider: 'postgresql', urlEnv: DATABASE_URL_ENV } })
  writeDatabaseGenerationAtomic({
    pointerPath: pointerPathOf(home),
    payload: {
      version: 1,
      generationId: 'dbg_of_the_previous_format',
      provider: 'postgresql',
      operationId: null,
      schemaDigest: (await loadFrozenEpoch1History()).postgresql.head.contract.digest,
      manifestDigest: null,
      activatedAt: 1,
    },
  })
  return database
}

/**
 * The previous format after `db migration plan` and `run`: switched, and nobody has checked the result. v0.20.1 leaves the
 * same when it is stopped there in its automatic upgrade; that one has records of its own beside it (`recordUpgrade`). On the
 * server the pointer names the new database through `AW_TARGET_URL`. One workflow is in it.
 */
export async function switchedByHand(
  home: string,
  server: PostgresqlServer | null,
  operationId: string,
): Promise<SwitchedDatabase | null> {
  const before = await previousFormat(home, server)
  const target = server && (await server.create())
  const scratch = server && (await server.create())
  const application = localEpochSwitch({
    appHome: home,
    config: loadConfig(join(home, 'config.json')),
    env: {
      [DATABASE_URL_ENV]: before?.url,
      AW_TARGET_URL: target?.url,
      AW_SCRATCH_URL: scratch?.url,
      // Whoever converts by hand says that nothing was put away at an earlier move.
      AGENT_WORKFLOW_SOURCE_BORN_ON_POSTGRESQL: '1',
    },
  })
  const { plan } = await application.plan({
    requestedOperationId: operationId,
    ...(target && {
      target: { provider: 'postgresql', urlEnv: 'AW_TARGET_URL' },
      scratchUrlEnv: 'AW_SCRATCH_URL',
    }),
  })
  await application.run({ operationId, approve: plan.approvalDigest })
  return target && before && { ...target, before }
}

/** The same databases once more: what one case does to them, the next does not find. */
export async function copyOf(
  server: PostgresqlServer,
  switched: SwitchedDatabase,
): Promise<SwitchedDatabase> {
  const copied = async ({ database, sql }: OnServer): Promise<OnServer> => {
    // The server copies only what nobody is connected to.
    await sql.close()
    const copy = await server.createFromTemplate(database)
    if (copy === null) throw new Error(`database ${database} could not be copied`)
    return copy
  }
  return { ...(await copied(switched)), before: await copied(switched.before) }
}

/** The previous format after an automatic upgrade that ended: converted, checked and in use. One workflow is in it. */
export async function upgradedByItself(
  home: string,
  server: PostgresqlServer | null,
): Promise<{ readonly operationId: string; readonly database: SwitchedDatabase | null }> {
  const before = await previousFormat(home, server)
  try {
    const upgrade = await automaticUpgradeOf({
      appHome: home,
      env: { ...process.env, [DATABASE_URL_ENV]: before?.url },
      material: converterMaterial(),
    })
    if (upgrade.outcome !== 'done') throw new Error(JSON.stringify(upgrade))
  } finally {
    // It made databases beside the one before; the server of the test puts away what it knows of.
    if (server && before)
      for (const { datname } of await server.admin.unsafe<{ datname: string }[]>(
        'SELECT datname FROM pg_database WHERE starts_with(datname, $1)',
        [before.database],
      ))
        server.databases.add(datname)
  }
  const { operationId, database } = readGenerationPointerV2(pointerPathOf(home)).payload
  if (operationId === null) throw new Error('the pointer names no operation')
  if (server === null || before === null) return { operationId, database: null }
  const profile =
    database.kind === 'postgresql-target' ? parsePostgresqlProfileRef(database.profileRef) : null
  if (profile?.kind !== 'env' || profile.databaseName === undefined)
    throw new Error('the pointer names no database of its own')
  const name = profile.databaseName
  return {
    operationId,
    database: { database: name, url: server.databaseUrl(name), sql: server.connect(name), before },
  }
}

/** What a person does before a restore on a server: the database keeps its name and has nothing in it. */
export async function emptied({ sql }: NonNullable<ServerDatabase>): Promise<void> {
  for (const schema of ['agent_workflow', 'agent_workflow_meta'])
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
}

/** Puts a database with the version v0.20.1 ends at in the place of the one a switch made. One repository group is in it. */
export async function atVersionOfThatRelease(
  home: string,
  server: PostgresqlServer | null,
  database: ServerDatabase,
): Promise<void> {
  const { generationId, operationId } = readGenerationPointerV2(pointerPathOf(home)).payload
  const { schemaVersion } = UPGRADE_FLOOR
  if (server && database) {
    await emptied(database)
    await fillDatabaseAtVersion(server, database, schemaVersion, {
      generationId,
      installPath: 'new-install',
    })
  } else {
    const file = liveSqlitePath(home)
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true })
    await databaseFileAtVersion(file, schemaVersion, generationId)
  }
  await changeMeta(
    home,
    database,
    'generations',
    `role = 'converted', operation_id = '${operationId}'`,
  )
}

/**
 * Makes a database that an operation is still building one that v0.20.1 was building: it carries the digests of the schema of
 * that release, and this one opens only what carries its own.
 */
export async function builtByThatRelease(
  home: string,
  server: ServerDatabase,
  { location }: EpochSwitchJournalPayload['target'],
): Promise<void> {
  const { contract, sqlite, postgresql } = recordedVersion(UPGRADE_FLOOR.schemaVersion)
  const carrying = (plan: { readonly digest: string }) =>
    `contract_digest = '${contract.contract.digest}', plan_digest = '${plan.digest}'`
  if (server) await changeMetaOf(server, 'generations', carrying(postgresql))
  else if (location?.kind === 'sqlite-file')
    await changeMetaOf(join(home, location.relativePath), 'generations', carrying(sqlite))
  else throw new Error('the operation has built no database')
}
