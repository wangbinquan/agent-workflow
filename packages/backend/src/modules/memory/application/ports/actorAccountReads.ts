// RFC-659 (RFC-294 S17 batch 6) — the account facts a memory move re-reads inside its transaction (before and after the
// authorization checks): the actor's identity, role, status and access revision, and its stored permission grants.
// memory owns the port; identity-access implements it and bootstrap binds the factory, which the move calls with its
// transaction. The rule (an inactive or missing account is refused) and the actor composition stay with memory.
import type { UserPublic } from '@agent-workflow/shared'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'

export interface MemoryActorAccountReads {
  /** The account's identity, role, status and access revision, or undefined when there is none. */
  account(userId: string): Promise<
    | (Pick<UserPublic, 'id' | 'username' | 'displayName' | 'role' | 'status'> & {
        readonly accessRevision: number
      })
    | undefined
  >
  /** The account's stored additional permission grants. */
  permissionGrants(userId: string): Promise<readonly string[]>
}

export type MemoryActorAccountReadsFactory = (tx: PersistenceTx) => MemoryActorAccountReads
