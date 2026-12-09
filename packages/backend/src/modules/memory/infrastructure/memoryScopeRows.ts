// RFC-666 (RFC-294 S17 batch 10) — a memory's scope, as runtime-management's realtime store reads it for the memory
// channel's access check. Memory owns `memories`; the statement moved here verbatim from
// `runtime-management/infrastructure/realtimeStore.ts`. Bootstrap hands the factory over; the store binds the handle it
// holds. What the scope means for a subscriber stays with runtime-management's channel access.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { eq } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export function createMemoryScopeRows(db: PersistenceDb) {
  return Object.freeze({
    /** The memory's scope type and id, or null when there is no such memory. */
    async scope(memoryId: string) {
      const { memories } = tablesOf(db)
      const rows = await db
        .select({ scopeType: memories.scopeType, scopeId: memories.scopeId })
        .from(memories)
        .where(eq(memories.id, memoryId))
        .limit(1)
      return rows[0] ?? null
    },
  })
}
