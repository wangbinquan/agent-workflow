import { DrizzleQueryError } from 'drizzle-orm'

/**
 * A failed PostgreSQL query as its caller receives it: Drizzle's wrapper names the statement; the database's own error is
 * its cause, with the SQLSTATE in `errno` as text, under a `code` that is the same for every server error.
 */
export const failedPostgresqlQuery = (sqlState: string, reason: string) =>
  new DrizzleQueryError(
    'update "tasks" set "status" = $1',
    ['interrupted'],
    Object.assign(new Error(reason), { code: 'ERR_POSTGRES_SERVER_ERROR', errno: sqlState }),
  )
