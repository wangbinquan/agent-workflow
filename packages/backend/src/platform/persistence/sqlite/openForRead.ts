import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'

/** How long the primary client and the shared reader wait for a lock another process holds, unless their opener says otherwise. */
export const SQLITE_LOCK_WAIT_MS = 5_000

/**
 * RFC-398 §5: a checkpointed WAL database may have no sidecars. Allow SQLite to
 * create them without creating a missing database. An existing WAL must remain
 * read-only so closing this reader cannot checkpoint somebody else's writes.
 * Callers must only read the source database. It waits for another process's lock
 * like the primary client does; setting that reads nothing.
 */
export function openSqliteForRead(path: string, lockWaitMs = SQLITE_LOCK_WAIT_MS): Database {
  const database = existsSync(`${path}-wal`)
    ? new Database(path, { readonly: true })
    : new Database(path, { readwrite: true, create: false })
  database.exec(`PRAGMA busy_timeout = ${lockWaitMs};`)
  return database
}
