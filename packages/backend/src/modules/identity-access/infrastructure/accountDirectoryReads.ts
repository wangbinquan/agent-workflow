// RFC-659 (RFC-294 S17 batch 6) — the account reads collaboration, integration, memory and resource-catalog take,
// moved verbatim from their twelve call sites (each statement keeps its columns and filter; the two that selected whole
// rows now select the five public columns they kept). Bound to the handle the caller passes, so a read inside a
// caller's transaction stays inside it. Like RFC-658's active-user read, none of these leaves out the system user, and
// none filters on status unless its caller did: callers keep their own rules for disabled and invited accounts.
// Empty input sends no statement.
import { eq, inArray } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { createActiveUserReads } from './activeUserReads'

type UserRow = PersistenceTables['users']['$inferSelect']

export interface AccountDirectoryReads {
  /** Ids among `userIds` whose account is active (RFC-658's statement). */
  activeUserIds(userIds: readonly string[]): Promise<readonly string[]>
  /** Id and status of the existing accounts among `userIds`. */
  statuses(
    userIds: readonly string[],
  ): Promise<ReadonlyArray<Readonly<Pick<UserRow, 'id' | 'status'>>>>
  /** The public fields (id, username, display name, role, status) of the existing accounts among `userIds`. */
  publicUsers(
    userIds: readonly string[],
  ): Promise<
    ReadonlyArray<Readonly<Pick<UserRow, 'id' | 'username' | 'displayName' | 'role' | 'status'>>>
  >
  /** Id, username and display name of the existing accounts among `userIds`. */
  identities(
    userIds: readonly string[],
  ): Promise<ReadonlyArray<Readonly<Pick<UserRow, 'id' | 'username' | 'displayName'>>>>
  /** Id and username of the existing accounts among `userIds`. */
  usernames(
    userIds: readonly string[],
  ): Promise<ReadonlyArray<Readonly<Pick<UserRow, 'id' | 'username'>>>>
  /** Id, username and status of the accounts named `usernames`. */
  byUsernames(
    usernames: readonly string[],
  ): Promise<ReadonlyArray<Readonly<Pick<UserRow, 'id' | 'username' | 'status'>>>>
  /** One account's identity, role, status and access revision, or undefined. */
  account(
    userId: string,
  ): Promise<
    | Readonly<
        Pick<UserRow, 'id' | 'username' | 'displayName' | 'role' | 'status' | 'accessRevision'>
      >
    | undefined
  >
  /** One account's role and status, or undefined. */
  roleAndStatus(userId: string): Promise<Readonly<Pick<UserRow, 'role' | 'status'>> | undefined>
  /** One account's stored additional permission grants. */
  permissionGrants(userId: string): Promise<readonly string[]>
}

export function createAccountDirectoryReads(db: PersistenceDb): AccountDirectoryReads {
  const active = createActiveUserReads(db)
  return Object.freeze({
    activeUserIds: (userIds: readonly string[]) => active.activeUserIds(userIds),
    async statuses(userIds: readonly string[]) {
      if (userIds.length === 0) return []
      const { users } = tablesOf(db)
      return await db
        .select({ id: users.id, status: users.status })
        .from(users)
        .where(inArray(users.id, [...userIds]))
    },
    async publicUsers(userIds: readonly string[]) {
      if (userIds.length === 0) return []
      const { users } = tablesOf(db)
      return await db
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          role: users.role,
          status: users.status,
        })
        .from(users)
        .where(inArray(users.id, [...userIds]))
    },
    async identities(userIds: readonly string[]) {
      if (userIds.length === 0) return []
      const { users } = tablesOf(db)
      return await db
        .select({ id: users.id, username: users.username, displayName: users.displayName })
        .from(users)
        .where(inArray(users.id, [...userIds]))
    },
    async usernames(userIds: readonly string[]) {
      if (userIds.length === 0) return []
      const { users } = tablesOf(db)
      return await db
        .select({ id: users.id, username: users.username })
        .from(users)
        .where(inArray(users.id, [...userIds]))
    },
    async byUsernames(usernames: readonly string[]) {
      if (usernames.length === 0) return []
      const { users } = tablesOf(db)
      return await db
        .select({ id: users.id, username: users.username, status: users.status })
        .from(users)
        .where(inArray(users.username, [...usernames]))
    },
    async account(userId: string) {
      const { users } = tablesOf(db)
      const rows = await db
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          role: users.role,
          status: users.status,
          accessRevision: users.accessRevision,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1)
      return rows[0]
    },
    async roleAndStatus(userId: string) {
      const { users } = tablesOf(db)
      const rows = await db
        .select({ role: users.role, status: users.status })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1)
      return rows[0]
    },
    async permissionGrants(userId: string) {
      const { userPermissionGrants } = tablesOf(db)
      const rows = await db
        .select({ permission: userPermissionGrants.permission })
        .from(userPermissionGrants)
        .where(eq(userPermissionGrants.userId, userId))
      return rows.map((row) => row.permission)
    },
  })
}
