// RFC-398 design §1 / §2.1: provider-local discovery of a configured but unpublished store, and (RFC-749) of what the selected
// store holds. Both only read.
import type { Database } from 'bun:sqlite'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DatabaseConfig } from '@agent-workflow/shared'
import { pointerConfiguration, requireDatabaseConfig } from './databaseProviderRuntime'
import { unhandledDatabaseProvider } from './databaseProviders'
import type { GenerationPointerV2 } from './generationPointerDocument'
import { createPostgresqlDatabaseRuntime, type PostgresqlPool } from './postgresqlRuntime'
import { installedSchemaVersion } from './schema/history/apply'
import { postgresqlHistoryConnection, sqliteHistoryConnection } from './schema/history/connection'
import { openSqliteForRead } from './sqlite/openForRead'
import { activeGenerationsSql, adoptableWithoutPointer } from './unpublishedInstallation'

export interface EpochProbeInput {
  readonly database: DatabaseConfig
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Test seam; production uses Bun.SQL. */
  readonly poolFactory?: Parameters<typeof createPostgresqlDatabaseRuntime>[0]['poolFactory']
}

/**
 * Whether the configured PostgreSQL database is in use although no pointer names it. A first installation that was
 * interrupted before it wrote its pointer is not: the next start takes it over. Undefined: the store is a file.
 */
export async function probeConfiguredEpochSource(
  input: EpochProbeInput,
): Promise<boolean | undefined> {
  switch (input.database.provider) {
    case 'sqlite':
      return undefined
    case 'postgresql':
      return probePostgresql(input, input.database, async (pool) => {
        const present = async (tables: string) =>
          (await pool.unsafe(`SELECT 1 FROM information_schema.tables WHERE ${tables} LIMIT 1`))
            .length > 0
        if (!(await present("table_schema = 'agent_workflow' AND table_type = 'BASE TABLE'")))
          return false
        return (
          !(await present("table_schema = 'agent_workflow_meta' AND table_name = 'generations'")) ||
          !adoptableWithoutPointer(await pool.unsafe(activeGenerationsSql('postgresql')))
        )
      })
    default:
      return unhandledDatabaseProvider(input.database)
  }
}

/** What the database holds that the pointer selects. */
export interface SelectedDatabase {
  /** The version it stands at; null when it cannot be read: what is wrong is said where it is opened. */
  readonly schemaVersion: number | null
  /** Its file, when that lies there with nothing in it; null for every other one. */
  readonly emptyDatabaseFile: string | null
}

export async function probeSelectedDatabase(
  input: EpochProbeInput & { readonly appHome: string; readonly pointer: GenerationPointerV2 },
): Promise<SelectedDatabase> {
  const location = input.pointer.payload.database
  try {
    if (location.kind === 'sqlite-file')
      return await probeSqliteFile(resolve(input.appHome, location.relativePath))
    const schemaVersion = await probePostgresql(
      input,
      requireDatabaseConfig(pointerConfiguration(input.database, input.pointer), 'postgresql'),
      (pool) => installedSchemaVersion(postgresqlHistoryConnection(pool)),
    )
    return { schemaVersion, emptyDatabaseFile: null }
  } catch {
    return { schemaVersion: null, emptyDatabaseFile: null }
  }
}

async function probeSqliteFile(path: string): Promise<SelectedDatabase> {
  // Not opened: SQLite removes the log that lies beside a file of no bytes.
  if (statSync(path).size === 0) return { schemaVersion: null, emptyDatabaseFile: path }
  const database = openSqliteForRead(path)
  try {
    const schemaVersion = await installedSchemaVersion(sqliteHistoryConnection(database))
    return {
      schemaVersion,
      emptyDatabaseFile: schemaVersion === null && !hasTables(database) ? path : null,
    }
  } finally {
    database.close()
  }
}

/** Whether anything was ever installed in a SQLite database. */
export const hasTables = (database: Database): boolean =>
  database
    .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1")
    .get() !== null

async function probePostgresql<Answer>(
  input: EpochProbeInput,
  database: Extract<DatabaseConfig, { provider: 'postgresql' }>,
  read: (pool: PostgresqlPool) => Promise<Answer>,
): Promise<Answer> {
  const runtime = createPostgresqlDatabaseRuntime({
    // One query at a time. Bun.SQL opens a pool's full `max` on first use, so the configured
    // online poolMax would open that many connections for it.
    config: { ...database, poolMax: 1 },
    env: input.env,
    generationId: 'dbg_epoch_boot_probe',
    poolFactory: input.poolFactory,
  })
  try {
    return await read(runtime.providerPool('migration'))
  } finally {
    await runtime.close()
  }
}
