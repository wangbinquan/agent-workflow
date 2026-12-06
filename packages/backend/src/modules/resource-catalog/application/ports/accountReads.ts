// RFC-659 (RFC-294 S17 batch 6) — the account reads resource-catalog takes from identity-access: the ACL snapshot's
// users, the ACL write's active check, the agent import's owner names, the package reads' member names and username
// lookup, the package apply's active checks, the workgroup write's human-member check and the MCP runtime test's owner
// authority. resource-catalog owns the port (a consumer-owned SPI); identity-access implements it and bootstrap binds the
// factory. Every call site passes the handle it held before, so a read inside a catalog transaction stays inside it.
// The rules (which statuses count, the system user, the error codes) stay with each caller.
import type { UserPublic } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

type UserStatus = UserPublic['status']

export interface ResourceCatalogAccountReads {
  /** The given users whose account status is `active` (the system user included). */
  activeUserIds(userIds: readonly string[]): Promise<readonly string[]>
  /** Id and status of the existing accounts among the given users. */
  statuses(
    userIds: readonly string[],
  ): Promise<ReadonlyArray<{ readonly id: string; readonly status: UserStatus }>>
  /** The public fields of the existing accounts among the given users. */
  publicUsers(userIds: readonly string[]): Promise<readonly UserPublic[]>
  /** Id and username of the existing accounts among the given users. */
  usernames(
    userIds: readonly string[],
  ): Promise<ReadonlyArray<{ readonly id: string; readonly username: string }>>
  /** Id, username and status of the accounts with the given usernames. */
  byUsernames(
    usernames: readonly string[],
  ): Promise<
    ReadonlyArray<{ readonly id: string; readonly username: string; readonly status: UserStatus }>
  >
  /** One account's role and status, or undefined. */
  roleAndStatus(
    userId: string,
  ): Promise<{ readonly role: UserPublic['role']; readonly status: UserStatus } | undefined>
  /** One account's stored additional permission grants. */
  permissionGrants(userId: string): Promise<readonly string[]>
}

export type ResourceCatalogAccountReadsFactory = (db: PersistenceDb) => ResourceCatalogAccountReads
