import type { AssignableTaskMemberRole, TaskCollaboratorRole } from '@agent-workflow/shared'

/** The task fields the membership gates read: task-execution's gate context (id and owner). */
export interface TaskRowForVisibility {
  readonly id: string
  readonly ownerUserId: string | null
}

/** One `task_collaborators` row as the members panel reads it. */
export interface TaskMembershipRow {
  readonly userId: string
  readonly role: TaskCollaboratorRole
}

/** The full member replacement the use case has admitted (authorization and the active-user check already passed). */
export interface TaskMembersReplacementRequest {
  /** The task row re-read inside the task's review mutation lock. */
  readonly task: TaskRowForVisibility
  /** Recorded as `added_by` on every row the replacement writes. */
  readonly addedBy: string
  readonly body: {
    readonly ownerUserId?: string
    readonly members?: ReadonlyArray<{
      readonly userId: string
      readonly role: AssignableTaskMemberRole
    }>
  }
}

/** What the replacement's transaction committed: both sides of the transition for the post-commit audience. */
export interface TaskMembersReplacement {
  readonly prevOwner: string | null
  readonly nextOwner: string | null
  /** The rows the transaction read before replacing them (owner, collaborators and observers). */
  readonly beforeCollaborators: readonly TaskMembershipRow[]
  readonly nextMembers: ReadonlyMap<string, AssignableTaskMemberRole>
}

/**
 * RFC-674 (RFC-294 S15 batch 1): the task membership persistence the membership use cases take. Collaboration owns the
 * member rows; the task row reads and the owner transfer go through task-execution's participants inside the
 * implementation. Each method is one read, or one transaction (`replaceMembers`).
 */
export interface TaskMembershipStore {
  /** Task-execution's gate context of one task (id and owner), or undefined when there is no such task. */
  findTask(taskId: string): Promise<TaskRowForVisibility | undefined>
  /** Any membership row at all, observers included (the visibility predicate). */
  hasMembership(taskId: string, userId: string): Promise<boolean>
  /** An owner or collaborator row (RFC-324: the acting membership; observers excluded). */
  hasActingMembership(taskId: string, userId: string): Promise<boolean>
  /** Every membership row of the task. */
  listCollaborators(taskId: string): Promise<readonly TaskMembershipRow[]>
  /**
   * One transaction: lock the task's aggregate root, read the rows before, plan the replacement
   * (`domain/membersReplacement.ts`), transfer the owner when it changes, replace the rows, then announce the task's
   * collaboration facts once the transaction commits.
   */
  replaceMembers(request: TaskMembersReplacementRequest): Promise<TaskMembersReplacement>
}
