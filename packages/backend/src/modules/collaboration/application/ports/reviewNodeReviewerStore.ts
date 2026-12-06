import type { UserPublic } from '@agent-workflow/shared'

export interface ReviewNodeReviewerAssignmentInput {
  readonly reviewNodeId: string
  readonly reviewerUserId: string
}

export interface ReviewNodeReviewerRow {
  readonly reviewNodeId: string
  readonly user: UserPublic
}

export interface ReviewNodeReviewerStore {
  /**
   * RFC-654: the review gate a review node run belongs to, from any one of its document versions (they all name the
   * same task and review node), or null when the run has none.
   */
  reviewGateOf(
    nodeRunId: string,
  ): Promise<{ readonly taskId: string; readonly reviewNodeId: string } | null>
  isAssigned(taskId: string, reviewNodeId: string, userId: string): Promise<boolean>
  listAssignedKeys(reviewerUserId: string, taskIds: readonly string[]): Promise<ReadonlySet<string>>
  listForTask(taskId: string): Promise<ReviewNodeReviewerRow[]>
  activeUserIds(userIds: readonly string[]): Promise<ReadonlySet<string>>
  replaceTask(
    taskId: string,
    assignments: readonly ReviewNodeReviewerAssignmentInput[],
    assignedByUserId: string,
    assignedAt: number,
  ): Promise<void>
}
