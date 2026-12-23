import {
  parameters,
  type HistoryConnection,
} from '@/platform/persistence/schema/history/connection'
import { metaTableName } from '@/platform/persistence/schema/history/meta'

/**
 * Turns a fixture target into one that has taken its first business write at `at`. A live daemon records it in the same
 * transaction as the write itself (`sqliteGenerationFence.ts`, `postgresqlDatabaseClient.ts`); a fixture target is not
 * opened by either.
 */
export async function recordFirstLiveWrite(
  connection: HistoryConnection,
  generationId: string,
  at: number,
): Promise<void> {
  const [value, key] = parameters(connection, 2).split(', ')
  await connection.execute(
    `UPDATE ${metaTableName(connection.provider, 'first_write')} SET first_live_write_at = ${value} WHERE generation_id = ${key}`,
    [at, generationId],
  )
}
