// RFC-359 W4-B3 —— 评审节点评审人存储：一份实现，两个 provider 共用（替换走统一事务原语）。

import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq, inArray } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type {
  ReviewNodeReviewerAssignmentInput,
  ReviewNodeReviewerRow,
  ReviewNodeReviewerStore,
} from '../application/ports/reviewNodeReviewerStore'

export class DrizzleReviewNodeReviewerStore implements ReviewNodeReviewerStore {
  constructor(private readonly db: PersistenceDb) {}

  async reviewGateOf(
    nodeRunId: string,
  ): Promise<{ readonly taskId: string; readonly reviewNodeId: string } | null> {
    const { docVersions } = tablesOf(this.db)
    const rows = await this.db
      .select({ taskId: docVersions.taskId, reviewNodeId: docVersions.reviewNodeId })
      .from(docVersions)
      .where(eq(docVersions.reviewNodeRunId, nodeRunId))
      .limit(1)
    return rows[0] ?? null
  }

  async isAssigned(taskId: string, reviewNodeId: string, userId: string): Promise<boolean> {
    const { reviewNodeReviewers } = tablesOf(this.db)
    const rows = await this.db
      .select({ reviewerUserId: reviewNodeReviewers.reviewerUserId })
      .from(reviewNodeReviewers)
      .where(
        and(
          eq(reviewNodeReviewers.taskId, taskId),
          eq(reviewNodeReviewers.reviewNodeId, reviewNodeId),
          eq(reviewNodeReviewers.reviewerUserId, userId),
        ),
      )
      .limit(1)
    return rows.length > 0
  }

  async listAssignedKeys(
    reviewerUserId: string,
    taskIds: readonly string[],
  ): Promise<ReadonlySet<string>> {
    if (taskIds.length === 0) return new Set()
    const { reviewNodeReviewers } = tablesOf(this.db)
    const rows = await this.db
      .select({
        taskId: reviewNodeReviewers.taskId,
        reviewNodeId: reviewNodeReviewers.reviewNodeId,
      })
      .from(reviewNodeReviewers)
      .where(
        and(
          eq(reviewNodeReviewers.reviewerUserId, reviewerUserId),
          inArray(reviewNodeReviewers.taskId, [...taskIds]),
        ),
      )
    return new Set(rows.map((row) => `${row.taskId}\u0000${row.reviewNodeId}`))
  }

  // RFC-659: the reviewer rows only; the reviewers' accounts are read from identity-access by id (this used to join
  // `users`), and the active check moved there too.
  async listForTask(taskId: string): Promise<ReviewNodeReviewerRow[]> {
    const { reviewNodeReviewers } = tablesOf(this.db)
    return await this.db
      .select({
        reviewNodeId: reviewNodeReviewers.reviewNodeId,
        reviewerUserId: reviewNodeReviewers.reviewerUserId,
      })
      .from(reviewNodeReviewers)
      .where(eq(reviewNodeReviewers.taskId, taskId))
  }

  async replaceTask(
    taskId: string,
    assignments: readonly ReviewNodeReviewerAssignmentInput[],
    assignedByUserId: string,
    assignedAt: number,
  ): Promise<void> {
    await databaseSessionFor(this.db).transaction(async (tx) => {
      const { reviewNodeReviewers } = tablesOf(tx)
      await tx.delete(reviewNodeReviewers).where(eq(reviewNodeReviewers.taskId, taskId))
      if (assignments.length === 0) return
      await tx.insert(reviewNodeReviewers).values(
        assignments.map((assignment) => ({
          taskId,
          reviewNodeId: assignment.reviewNodeId,
          reviewerUserId: assignment.reviewerUserId,
          assignedByUserId,
          assignedAt,
        })),
      )
    })
  }
}
