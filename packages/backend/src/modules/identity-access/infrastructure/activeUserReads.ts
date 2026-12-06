// RFC-658 (RFC-294 S17 batch 5) — the account status reads task-execution's launches and its recovery's member check
// take, moved verbatim from their four call sites (root admission, child launch, fusion launch, stuck-task snapshot).
// Bound to the handle the caller passes, so a read inside a launch transaction stays inside it. Unlike the public user
// directory this read does not leave out the system user: a daemon-credential launch checks and seeds it like any other.
import { and, eq, inArray } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'

export interface ActiveUserReads {
  activeUserIds(userIds: readonly string[]): Promise<readonly string[]>
  hasActiveUser(userIds: readonly string[]): Promise<boolean>
}

export function createActiveUserReads(db: PersistenceDb): ActiveUserReads {
  return Object.freeze({
    async activeUserIds(userIds: readonly string[]) {
      if (userIds.length === 0) return []
      const { users } = tablesOf(db)
      const rows = await db
        .select({ id: users.id })
        .from(users)
        .where(and(inArray(users.id, [...userIds]), eq(users.status, 'active')))
      return rows.map((row) => row.id)
    },
    async hasActiveUser(userIds: readonly string[]) {
      if (userIds.length === 0) return false
      const { users } = tablesOf(db)
      const active = await first(
        db
          .select({ id: users.id })
          .from(users)
          .where(and(inArray(users.id, [...userIds]), eq(users.status, 'active')))
          .limit(1),
      )
      return active !== undefined
    },
  })
}
