// RFC-657: the distillation's review and feedback source reads, moved verbatim from memory's two distill stores
// (`memoryDistillReadStore.ts` and `memoryDistillWorkStore.ts` at 624ed4885), content decoding included.
import { contentRefOf, databaseContentText } from '@/platform/content/infrastructure/contentStore'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { committedReviewComment } from '../domain/archivedReview'
import { and, eq, asc, inArray } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  ArchivedReviewQueries,
  ReviewFeedbackSourceQueries,
} from '../application/ports/reviewFeedbackSourceQueries'

export function createReviewFeedbackSourceQueries(db: PersistenceDb): ReviewFeedbackSourceQueries {
  return Object.freeze({
    async listReviewDocuments(ids: readonly string[]) {
      if (ids.length === 0) return []
      const { docVersions } = tablesOf(db)
      return await db
        .select({
          id: docVersions.id,
          taskId: docVersions.taskId,
          decision: docVersions.decision,
          versionIndex: docVersions.versionIndex,
        })
        .from(docVersions)
        .where(inArray(docVersions.id, [...ids]))
    },

    async listReviewSources(ids: readonly string[]) {
      if (ids.length === 0) return []
      const { docVersions } = tablesOf(db)
      return await db
        .select({
          id: docVersions.id,
          taskId: docVersions.taskId,
          reviewNodeId: docVersions.reviewNodeId,
          decision: docVersions.decision,
          contentRefJson: docVersions.contentRefJson,
          contentInlineBytes: docVersions.contentInlineBytes,
        })
        .from(docVersions)
        .where(inArray(docVersions.id, [...ids]))
        .then((rows) =>
          rows.map((row) => {
            const ref = contentRefOf(row)
            return {
              id: row.id,
              taskId: row.taskId,
              reviewNodeId: row.reviewNodeId,
              decision: row.decision,
              bodyPath:
                ref.kind === 'local-file' &&
                ['review-body', 'review-body-path'].includes(ref.location.codec) &&
                typeof ref.location.value === 'string'
                  ? ref.location.value
                  : `doc-content:${row.id}`,
            }
          }),
        )
    },

    async listReviewComments(docVersionIds: readonly string[]) {
      if (docVersionIds.length === 0) return []
      const { reviewComments } = tablesOf(db)
      return await db
        .select({
          docVersionId: reviewComments.docVersionId,
          contentRefJson: reviewComments.contentRefJson,
          contentInlineBytes: reviewComments.contentInlineBytes,
          anchorParagraphIdx: reviewComments.anchorParagraphIdx,
          selectedText: reviewComments.selectedText,
        })
        .from(reviewComments)
        .where(inArray(reviewComments.docVersionId, [...docVersionIds]))
        .orderBy(asc(reviewComments.anchorParagraphIdx), asc(reviewComments.anchorOffsetStart))
        .then((rows) =>
          Promise.all(
            rows.map(async (row) => ({
              docVersionId: row.docVersionId,
              body: await databaseContentText(db, row),
              anchorParagraphIdx: row.anchorParagraphIdx,
              selectedText: row.selectedText,
            })),
          ),
        )
    },

    async listFeedback(ids: readonly string[]) {
      if (ids.length === 0) return []
      const { taskFeedback } = tablesOf(db)
      return await db
        .select({ id: taskFeedback.id, taskId: taskFeedback.taskId, bodyMd: taskFeedback.bodyMd })
        .from(taskFeedback)
        .where(inArray(taskFeedback.id, [...ids]))
    },

    async listFeedbackSources(ids: readonly string[]) {
      if (ids.length === 0) return []
      const { taskFeedback } = tablesOf(db)
      return await db
        .select({
          id: taskFeedback.id,
          taskId: taskFeedback.taskId,
          bodyMd: taskFeedback.bodyMd,
          createdAt: taskFeedback.createdAt,
        })
        .from(taskFeedback)
        .where(inArray(taskFeedback.id, [...ids]))
    },
  })
}

export function createArchivedReviewQueries(db: PersistenceDb): ArchivedReviewQueries {
  return {
    async committedComment(key) {
      const { docVersions: v } = tablesOf(db)
      const [row] = await db
        .select({
          id: v.id,
          taskId: v.taskId,
          decision: v.decision,
          commentsJson: v.commentsJson,
          versionIndex: v.versionIndex,
          nodeId: v.reviewNodeId,
          nodeRunId: v.reviewNodeRunId,
          contentRefJson: v.contentRefJson,
          contentInlineBytes: v.contentInlineBytes,
        })
        .from(v)
        .where(and(eq(v.id, key.docVersionId), eq(v.taskId, key.taskId)))
        .limit(1)
      const comment = committedReviewComment(row, key)
      if (!comment || !row) return null
      const ref = contentRefOf(row)
      const bodyPath =
        ref.kind === 'local-file' &&
        ['review-body', 'review-body-path'].includes(ref.location.codec) &&
        typeof ref.location.value === 'string'
          ? ref.location.value
          : 'doc-content:' + row.id
      return {
        comment,
        bodyPath,
        versionIndex: row.versionIndex,
        nodeId: row.nodeId,
        nodeRunId: row.nodeRunId,
        decision: row.decision,
      }
    },
  }
}
