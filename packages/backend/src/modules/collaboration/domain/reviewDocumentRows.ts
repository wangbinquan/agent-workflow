// RFC-685 (RFC-294 S15 batch 6a) — the review gate's structural rows and their row mappers, moved from HEAD 84fe72f50's
// `infrastructure/review.ts` (`rowToDocVersion`, `reviewBodyKey` verbatim; the comment mapper without its content read).
// The two rows are type aliases of the `doc_versions` / `review_comments` columns, key for key: the review module's
// infrastructure checks them against the tables (`infrastructure/review/reviewComments.ts`), so a column added to or
// retyped in a table is a compile error there. RFC-686 / RFC-687 reuse them.
import type { DocVersion, DocVersionDecision, ReviewComment } from '@agent-workflow/shared'
import { contentRefColumns } from '@/platform/content/contentStore'

/** A `doc_versions` row, every column (the DTO `DocVersion` leaves out `roundGeneration` and the content columns). */
export type ReviewDocumentRow = {
  readonly id: string
  readonly taskId: string
  readonly reviewNodeId: string
  readonly reviewNodeRunId: string
  readonly sourceNodeId: string
  readonly sourcePortName: string
  readonly versionIndex: number
  readonly reviewIteration: number
  readonly commentsJson: string
  readonly decision: 'pending' | 'approved' | 'rejected' | 'iterated' | 'superseded'
  readonly decisionReason: string | null
  readonly promptSnapshot: string | null
  readonly sourceFilePath: string | null
  readonly itemIndex: number | null
  readonly selection: 'unselected' | 'accepted' | 'not_accepted' | null
  readonly itemPath: string | null
  readonly selectionStale: boolean | null
  readonly roundGeneration: number | null
  readonly createdAt: number
  readonly decidedAt: number | null
  readonly decidedBy: string | null
  readonly decidedByRole: string | null
  readonly contentRefJson: string
  readonly contentInlineBytes: Buffer | null
}

/** A `review_comments` row, every column (the comment text lives behind the content columns). */
export type ReviewCommentRow = {
  readonly id: string
  readonly docVersionId: string
  readonly anchorSectionPath: string
  readonly anchorParagraphIdx: number
  readonly anchorOffsetStart: number
  readonly anchorOffsetEnd: number
  readonly selectedText: string
  readonly contextBefore: string
  readonly contextAfter: string
  readonly occurrenceIndex: number
  readonly author: string
  readonly authorRole: string | null
  readonly createdAt: number
  readonly contentRefJson: string
  readonly contentInlineBytes: Buffer | null
}

export function rowToDocVersion(row: ReviewDocumentRow): DocVersion {
  return {
    id: row.id,
    taskId: row.taskId,
    reviewNodeId: row.reviewNodeId,
    reviewNodeRunId: row.reviewNodeRunId,
    sourceNodeId: row.sourceNodeId,
    sourcePortName: row.sourcePortName,
    versionIndex: row.versionIndex,
    reviewIteration: row.reviewIteration,
    bodyPath: reviewBodyKey(row),
    commentsJson: row.commentsJson,
    decision: row.decision as DocVersionDecision,
    decisionReason: row.decisionReason,
    promptSnapshot: row.promptSnapshot,
    sourceFilePath: row.sourceFilePath,
    // RFC-079: multi-document fields (NULL on single-document rows).
    itemIndex: row.itemIndex,
    selection: row.selection,
    itemPath: row.itemPath,
    // RFC-129: inheritance staleness ({ mode: 'boolean' } → boolean | null).
    selectionStale: row.selectionStale ?? null,
    createdAt: row.createdAt,
    decidedAt: row.decidedAt,
    decidedBy: row.decidedBy,
    decidedByRole: (row.decidedByRole ?? null) as DocVersion['decidedByRole'],
  }
}

/** The comment DTO of a row whose text was read from its content columns (`infrastructure/review/reviewComments.ts`). */
export function reviewCommentFromRow(row: ReviewCommentRow, commentText: string): ReviewComment {
  return {
    id: row.id,
    docVersionId: row.docVersionId,
    anchor: {
      sectionPath: row.anchorSectionPath,
      paragraphIdx: row.anchorParagraphIdx,
      offsetStart: row.anchorOffsetStart,
      offsetEnd: row.anchorOffsetEnd,
      selectedText: row.selectedText,
      contextBefore: row.contextBefore,
      contextAfter: row.contextAfter,
      occurrenceIndex: row.occurrenceIndex,
    },
    commentText,
    author: row.author,
    authorRole: (row.authorRole ?? null) as ReviewComment['authorRole'],
    createdAt: row.createdAt,
  }
}

function reviewBodyKey(row: ReviewDocumentRow): string {
  const ref = contentRefColumns.decode(row.contentRefJson, row.contentInlineBytes)
  if (
    ref?.kind === 'local-file' &&
    ['review-body', 'review-body-path'].includes(ref.location.codec) &&
    typeof ref.location.value === 'string'
  )
    return ref.location.value
  return `doc-content:${row.id}`
}
