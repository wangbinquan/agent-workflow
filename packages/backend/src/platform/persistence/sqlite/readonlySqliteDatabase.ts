import { openSqliteForRead } from '@/platform/persistence/sqlite/openForRead'

export interface ReadonlySqliteStatement<Row, Parameters extends readonly unknown[]> {
  get(...parameters: Parameters): Row | null
  all(...parameters: Parameters): Row[]
}

/** Narrow read-only capability for provider-owned/native SQLite artifacts. */
export interface ReadonlySqliteDatabase {
  query<Row, Parameters extends readonly unknown[]>(
    sql: string,
  ): ReadonlySqliteStatement<Row, Parameters>
  close(): void
}

/** These files are read on the daemon's main thread, where a wait stops everything else. */
const NATIVE_LOCK_WAIT_MS = 1_000

export function openReadonlySqliteDatabase(path: string): ReadonlySqliteDatabase {
  return openSqliteForRead(path, NATIVE_LOCK_WAIT_MS) as unknown as ReadonlySqliteDatabase
}
