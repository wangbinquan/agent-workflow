// RFC-660 (RFC-294 S17 batch 7) — the configured code-host connection rows source-control's repository transport
// repository reads and writes: the admin list and lookup, the upsert and delete it runs inside its own transaction (with
// the fence check before and its transport projection after), and the last-test stamp. Integration owns
// `code_host_connections`; the five statements moved here verbatim from
// `source-control/infrastructure/repositoryTransportCredentialRepository.ts`. Bootstrap binds the factory; the repository
// calls it with the handle it holds (its transaction for the upsert and the delete).

import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { affectedRows } from '@/platform/persistence/databaseTransaction'
import { asc, eq } from 'drizzle-orm'
import type { CodeHostProvider } from '@agent-workflow/shared'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

type ConnectionRow = PersistenceTables['codeHostConnections']['$inferSelect']
type ConnectionInsert = PersistenceTables['codeHostConnections']['$inferInsert']

export function createConfiguredCodeHostConnectionRows(db: PersistenceDb) {
  return Object.freeze({
    /** Every configured connection row, by provider. */
    async list(): Promise<readonly ConnectionRow[]> {
      const { codeHostConnections } = tablesOf(db)
      return await db.select().from(codeHostConnections).orderBy(asc(codeHostConnections.provider))
    },
    async find(provider: CodeHostProvider): Promise<ConnectionRow | null> {
      const { codeHostConnections } = tablesOf(db)
      const rows = await db
        .select()
        .from(codeHostConnections)
        .where(eq(codeHostConnections.provider, provider))
        .limit(1)
      return rows[0] ?? null
    },
    /** Inserts the row or replaces the provider's row with it. */
    async upsert(connection: ConnectionInsert): Promise<void> {
      const { codeHostConnections } = tablesOf(db)
      await db
        .insert(codeHostConnections)
        .values(connection)
        .onConflictDoUpdate({ target: codeHostConnections.provider, set: connection })
    },
    /** Deletes the provider's row; true when one row was deleted. */
    async remove(provider: CodeHostProvider): Promise<boolean> {
      const { codeHostConnections } = tablesOf(db)
      const result = await db
        .delete(codeHostConnections)
        .where(eq(codeHostConnections.provider, provider))
      return affectedRows(result) === 1
    },
    async recordTest(provider: CodeHostProvider, lastTestJson: string): Promise<void> {
      const { codeHostConnections } = tablesOf(db)
      await db
        .update(codeHostConnections)
        .set({ lastTestJson })
        .where(eq(codeHostConnections.provider, provider))
    },
  })
}
