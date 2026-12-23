import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'

/** SQLite physical checkpoint (RFC-213 G4c: TRUNCATE, so the `-wal` file shrinks). Kept in infrastructure so the scheduler
 * and worker dispatch a capability instead of importing DbClient/PRAGMA. The maintenance service queues it only while no
 * whole-file snapshot of the database is in flight (RFC-311 / RFC-539). */
export function checkpointSqliteWal(db: DbClient): void {
  db.$client.exec('PRAGMA wal_checkpoint(TRUNCATE);')
}
