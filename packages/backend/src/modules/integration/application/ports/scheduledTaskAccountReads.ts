// RFC-659 (RFC-294 S17 batch 6) — the account reads the scheduled-task persistence takes from identity-access: the list's
// owner identities, the ACL snapshot's users and the ACL write's status check. integration owns the port; identity-access
// implements it and bootstrap binds the factory. The ACL write passes its transaction, the reads the root handle.
// The rules (the system user is never a grantee, only `active` counts) stay with the persistence.
import type { OwnerIdentity, UserPublic } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

export interface ScheduledTaskAccountReads {
  /** Id, username and display name of the existing accounts among the given users (the system user included). */
  identities(userIds: readonly string[]): Promise<readonly OwnerIdentity[]>
  /** The public fields of the existing accounts among the given users. */
  publicUsers(userIds: readonly string[]): Promise<readonly UserPublic[]>
  /** Id and status of the existing accounts among the given users. */
  statuses(
    userIds: readonly string[],
  ): Promise<ReadonlyArray<{ readonly id: string; readonly status: UserPublic['status'] }>>
}

export type ScheduledTaskAccountReadsFactory = (db: PersistenceDb) => ScheduledTaskAccountReads
