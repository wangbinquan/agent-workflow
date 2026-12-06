// RFC-658 (RFC-294 S17 batch 5) — what a task launch, the workgroup task room and the recovery's member check need from
// the owners of the account and member tables. task-execution owns these ports (consumer-owned SPIs, the same shape as
// RFC-476's `TaskDeletionCollaborationInTx`): identity-access implements the active-user read, collaboration the member
// rows; bootstrap binds both. The admission policy (who is checked, the error codes, the roles) stays in task-execution.
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'

/**
 * identity-access's account status read, bound to the handle the caller holds: a launch that checks its members inside
 * its transaction passes that transaction, so the check reads what the launch commits against.
 */
export interface TaskActiveUserReads {
  /** The given users whose account status is `active` (the system user included), in the order the database returns. */
  activeUserIds(userIds: readonly string[]): Promise<readonly string[]>
  /** Whether at least one of the given users is active. */
  hasActiveUser(userIds: readonly string[]): Promise<boolean>
}

export type TaskActiveUserReadsFactory = (db: PersistenceDb) => TaskActiveUserReads

export interface TaskMemberRow {
  readonly taskId: string
  readonly userId: string
  readonly role: 'owner' | 'collaborator'
  readonly addedBy: string
  readonly addedAt: number
}

/** collaboration's member rows, written in the caller's transaction: they commit or roll back with the task rows. */
export interface TaskMembershipSeed {
  /** One insert of the rows (a launch: the task is new). */
  seed(rows: readonly TaskMemberRow[]): Promise<void>
  /** One insert that skips rows already present (the workgroup room adding human members to its task). */
  addCollaborators(rows: readonly TaskMemberRow[]): Promise<void>
}

export type TaskMembershipSeedInTx = (tx: PersistenceTx) => TaskMembershipSeed

/** The two together, as the launches take them (bootstrap hands the record over whole). */
export interface TaskMemberAdmissionPorts {
  readonly activeUsers: TaskActiveUserReadsFactory
  readonly seedMembers: TaskMembershipSeedInTx
}
