// The real PostgreSQL pool with a window on it: which statements a start of the program sends, with their values. Pass it as the
// `postgresqlPoolFactory` of a preparation; everything still runs on the server.
import { SQL } from 'bun'
import type {
  PostgresqlPool,
  PostgresqlPoolOptions,
  PostgresqlReservedConnection,
} from '@/platform/persistence/postgresqlRuntime'

/** The real pool, with every statement passing `see`, which answers the text to send. */
export function observedPool(
  options: PostgresqlPoolOptions,
  see: (sql: string, values: readonly unknown[]) => string,
): PostgresqlPool {
  const physical = new SQL(options) as unknown as PostgresqlPool
  const pool: PostgresqlPool = {
    unsafe: (sql, values) => physical.unsafe(see(sql, values ?? []), values),
    close: (closing) => physical.close(closing),
    async reserve(reserving) {
      const connection = await physical.reserve(reserving)
      const reserved: PostgresqlReservedConnection = {
        unsafe: (sql, values) => connection.unsafe(see(sql, values ?? []), values),
        begin: (body) => connection.begin(body),
        release: () => connection.release(),
      }
      return reserved
    },
  }
  return pool
}
