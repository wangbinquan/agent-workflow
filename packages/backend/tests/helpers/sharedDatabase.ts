// One database that several processes open, for the tests about what one process leaves to the next. The first process of
// such a test is the test itself: it writes into the harness's database, and then shares it.
import type { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import {
  recordPostgresqlStatements,
  type ProviderApplicationBinding,
  type ProviderDatabaseHarness,
} from './eachProvider'
import { openDb } from './sqliteDatabase'
import {
  recordStatements,
  type DispatchedStatement,
  type StatementRecording,
} from './statementRecorder'

export type SharedDatabase = Readonly<
  | { provider: 'sqlite'; path: string }
  | { provider: 'postgresql'; url: string; generationId: string }
>

const URL_ENV = 'AW_TEST_POSTGRESQL_URL'

/** The database that the processes share: PostgreSQL's own; for SQLite a file with everything written so far. */
export async function shareDatabase(
  harness: Pick<ProviderDatabaseHarness, 'applicationBinding'>,
  home: string,
): Promise<SharedDatabase> {
  const binding = harness.applicationBinding
  if (binding.provider === 'sqlite') {
    const path = join(home, 'db.sqlite')
    binding.db.$client.query('VACUUM INTO ?').run(path)
    return { provider: 'sqlite', path }
  }
  const [row] = await binding.runtime.providerPool().unsafe('SELECT current_database() AS name')
  const url = new URL(process.env[binding.databaseConfig.urlEnv]!)
  url.pathname = `/${String(row!['name'])}`
  return { provider: 'postgresql', url: url.toString(), generationId: binding.runtime.generationId }
}

export type StatementHearer = (statement: DispatchedStatement) => void

/** The recorder keeps a statement right before it hands it on: there somebody can hear of it in time. */
function tell({ dispatched }: StatementRecording, hears: StatementHearer): void {
  dispatched.push = (...statements) => {
    for (const statement of statements) hears(statement)
    return 0
  }
}

/**
 * Opens the shared database as a process of its own would. `hears` is told of each statement right before the database
 * gets it.
 */
export function openSharedDatabase(
  shared: SharedDatabase,
  hears?: StatementHearer,
): {
  readonly binding: ProviderApplicationBinding
  execute(statement: string): Promise<void>
  close(): Promise<void>
} {
  if (shared.provider === 'sqlite') {
    const db = openDb({ path: shared.path, skipMigrations: true })
    const native: Database = db.$client
    if (hears !== undefined) tell(recordStatements(native), hears)
    return {
      binding: { provider: 'sqlite', db },
      execute: async (statement) => void native.exec(statement),
      close: async () => native.close(),
    }
  }
  const databaseConfig = {
    provider: 'postgresql' as const,
    urlEnv: URL_ENV,
    poolMax: 8,
    connectTimeoutMs: 10_000,
    statementTimeoutMs: 30_000,
    idleTimeoutMs: 30_000,
  }
  const opened = createPostgresqlDatabaseRuntime({
    config: databaseConfig,
    generationId: shared.generationId,
    env: { [URL_ENV]: shared.url },
  })
  const told = hears === undefined ? undefined : recordPostgresqlStatements(opened)
  if (told !== undefined) tell(told.recording, hears!)
  const runtime = told?.runtime ?? opened
  return {
    binding: {
      provider: 'postgresql',
      db: createPostgresqlDatabaseClient(runtime, { liveSchema: persistenceSchemaBinding }),
      runtime,
      databaseConfig,
    },
    execute: async (statement) => void (await runtime.providerPool().unsafe(statement)),
    close: async () => await runtime.close(),
  }
}
