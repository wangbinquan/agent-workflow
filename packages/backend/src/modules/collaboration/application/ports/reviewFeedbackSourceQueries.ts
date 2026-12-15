// RFC-657 (RFC-294 S17 batch 4): the review documents, review comments and task feedback memory distills, read by
// collaboration (their owner) the way `ClarifyAnswerQueries` reads the clarify sources. The two light reads serve the
// distillation monitoring surface; the full reads serve the distillation evidence.

import type { ReviewComment } from '@agent-workflow/shared'

export interface ReviewDocumentSummary {
  readonly id: string
  readonly taskId: string
  readonly decision: string
  readonly versionIndex: number
}

export interface ReviewDocumentSource {
  readonly id: string
  readonly taskId: string
  readonly reviewNodeId: string
  readonly decision: string
  /** The reference the committed review artifact reader resolves (a review body path, or `doc-content:<id>`). */
  readonly bodyPath: string
}

export interface ReviewCommentSource {
  readonly docVersionId: string
  readonly body: string
  readonly anchorParagraphIdx: number
  readonly selectedText: string
}

export interface TaskFeedbackSummary {
  readonly id: string
  readonly taskId: string
  readonly bodyMd: string
}

export interface TaskFeedbackSource extends TaskFeedbackSummary {
  readonly createdAt: number
}

export interface ReviewFeedbackSourceQueries {
  listReviewDocuments(ids: readonly string[]): Promise<readonly ReviewDocumentSummary[]>
  listReviewSources(ids: readonly string[]): Promise<readonly ReviewDocumentSource[]>
  /** The comments of the documents, by anchor paragraph then anchor offset. */
  listReviewComments(docVersionIds: readonly string[]): Promise<readonly ReviewCommentSource[]>
  listFeedback(ids: readonly string[]): Promise<readonly TaskFeedbackSummary[]>
  listFeedbackSources(ids: readonly string[]): Promise<readonly TaskFeedbackSource[]>
}

export interface ArchivedReviewQueries {
  committedComment(key: { taskId: string; docVersionId: string; commentId: string }): Promise<{
    comment: ReviewComment
    bodyPath: string
    nodeRunId?: string
    versionIndex: number
    decision: string
    nodeId: string
  } | null>
}
