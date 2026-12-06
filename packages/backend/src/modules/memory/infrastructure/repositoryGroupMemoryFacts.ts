// RFC-660 (RFC-294 S17 batch 7) — the repository-group scoped memory facts source-control's repository workspace store
// reads and writes: how many live memories each group scope has (the group list and detail) and, inside the store's
// group-delete transaction, archiving the deleted group's live memories. Memory owns `memories`; the statements moved
// here verbatim from `source-control/infrastructure/repositoryWorkspace{Sql,}Store.ts`. Bootstrap binds the factory; the
// store calls it with the handle it holds (its transaction for the archive).
//
// The one declared difference: the group list's "all groups" count no longer filters `scope_id` by
// `IN (SELECT id FROM repo_groups)` — that subquery read source-control's table. It counts every repo-group scope with a
// live memory; the list looks counts up by the groups it lists, so a scope whose group no longer exists is never shown.

import { rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq, inArray, sql } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

/** The statuses a repo-group scope's memory still counts in (archived ones do not). */
const LIVE_STATUSES = ['candidate', 'approved', 'superseded', 'rejected'] as const

export function createRepositoryGroupMemoryFacts(db: PersistenceDb) {
  return Object.freeze({
    /** Live memories per repo-group scope id: the given groups, or every repo-group scope (`'all'`). */
    async scopeCounts(groupIds: readonly string[] | 'all'): Promise<ReadonlyMap<string, number>> {
      if (groupIds !== 'all' && groupIds.length === 0) return new Map()
      const { memories } = tablesOf(db)
      const selected = groupIds === 'all' ? sql`true` : inArray(memories.scopeId, [...groupIds])
      const rows = await rawRows<{ scope_id: string; count: number }>(
        db,
        sql`
        SELECT ${memories.scopeId} AS scope_id, count(*) AS count
        FROM ${memories}
        WHERE ${memories.scopeType} = 'repo_group'
          AND ${memories.status} IN ('candidate', 'approved', 'superseded', 'rejected')
          AND ${memories.scopeId} IS NOT NULL
          AND ${selected}
        GROUP BY ${memories.scopeId}
      `,
        { count: 'int' },
      )
      return new Map(rows.map((row) => [row.scope_id, Number(row.count)]))
    },
    /** Archives the group scope's live memories; returns how many (no update when there are none). */
    async archiveGroupScope(groupId: string): Promise<number> {
      const { memories } = tablesOf(db)
      const memoryRows = await db
        .select({ id: memories.id })
        .from(memories)
        .where(
          and(
            eq(memories.scopeType, 'repo_group'),
            eq(memories.scopeId, groupId),
            inArray(memories.status, [...LIVE_STATUSES]),
          ),
        )
      if (memoryRows.length > 0) {
        await db
          .update(memories)
          .set({ status: 'archived' })
          .where(
            inArray(
              memories.id,
              memoryRows.map((row) => row.id),
            ),
          )
      }
      return memoryRows.length
    },
  })
}
