// RFC-749: what "the database and its content were not changed" is measured with when the program itself is asked: the files of
// the home, the rows of its PostgreSQL database, and the databases beside that one (an upgrade makes its new database there).
import type { SQL } from 'bun'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import {
  changedFiles,
  homeState,
  type HomeState,
} from '../../../../scripts/release-upgrade/lib/home-state'
import { normalized, pgSnapshot, type Snapshot } from './releaseUpgrade/data'

/** The PostgreSQL database of an installation; null where the database is a file of the home. */
export type ServerDatabase = { readonly database: string; readonly sql: SQL } | null

export interface InstallationState {
  readonly files: HomeState
  readonly rows: Snapshot
  readonly databases: readonly string[]
}

export async function installationState(
  home: string,
  server: ServerDatabase,
): Promise<InstallationState> {
  const files = homeState(home)
  if (server === null) return { files, rows: new Map(), databases: [] }
  const databases = await server.sql.unsafe<{ datname: string }[]>(
    'SELECT datname FROM pg_database WHERE starts_with(datname, $1) ORDER BY datname',
    [server.database],
  )
  return {
    files,
    rows: await pgSnapshot(server.sql),
    databases: databases.map((row) => row.datname),
  }
}

/** What is new, gone or different, by name, so that a test which expects nothing says what was touched. */
export function installationChanges(before: InstallationState, after: InstallationState): string[] {
  const rowsOf = (state: InstallationState, table: string) => {
    const rows = state.rows.get(table)
    return rows && canonicalSchemaJson(normalized(rows))
  }
  const only = (these: readonly string[], those: readonly string[]) =>
    these.filter((name) => !those.includes(name))
  return [
    ...changedFiles(before.files, after.files),
    ...[...new Set([...before.rows.keys(), ...after.rows.keys()])]
      .filter((table) => rowsOf(before, table) !== rowsOf(after, table))
      .map((table) => `table ${table}`),
    ...only(before.databases, after.databases).map((name) => `database ${name} is gone`),
    ...only(after.databases, before.databases).map((name) => `database ${name} is new`),
  ]
}
