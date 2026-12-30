// Another process can hold the whole database file for a moment: the last one to close it writes the WAL back first, and the first
// one to open it after a killed process rebuilds the WAL index.
import { retryableSqliteWriteErrorCode } from '@/platform/persistence/sqliteWriteRetry'

/**
 * What to report when a connection waited and the lock was still held; null for any other failure.
 * A file nobody could look at is not a damaged one.
 */
export function databaseHeldError(dbPath: string, error: unknown): Error | null {
  if (retryableSqliteWriteErrorCode(error) === undefined) return null
  return new Error(
    `another process holds the database ${dbPath}; try again when it has finished (${error instanceof Error ? error.message : String(error)})`,
    { cause: error },
  )
}
