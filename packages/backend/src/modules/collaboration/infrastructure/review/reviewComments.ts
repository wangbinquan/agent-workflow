// RFC-685 (RFC-294 S15 batch 6a) — the review comment store: the `review_comments` statements the review decision shares
// with the review route operations (RFC-686) on whatever handle the caller holds (the decision's transaction, a route's
// root handle), verbatim from HEAD 84fe72f50's `infrastructure/review.ts`. The comment writes of the decision stay with
// the decision's session (`./reviewDecisionSession.ts`), beside the committed event that signals them (RFC-633).
import { asc, eq } from 'drizzle-orm'
import type { ReviewComment } from '@agent-workflow/shared'
import { databaseContentText } from '@/platform/content/infrastructure/contentStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import {
  reviewCommentFromRow,
  type ReviewCommentRow,
  type ReviewDocumentRow,
} from '../../domain/reviewDocumentRows'

/**
 * RFC-685: the domain's structural rows are the `doc_versions` / `review_comments` rows, key for key and assignable both
 * ways — a column added to (or retyped in) a table turns a slot into `never` and the `true` below into a compile error
 * (the idiom of RFC-681's `taskCreationParticipant.ts` and RFC-683's `sealStore.ts`).
 */
type _SameRow<Port, Row> = [
  Exclude<keyof Port, keyof Row>,
  Exclude<keyof Row, keyof Port>,
] extends [never, never]
  ? Port extends Row
    ? Row extends Port
      ? true
      : never
    : never
  : never
const _DOCUMENT_ROW_IS_THE_ROW: _SameRow<
  ReviewDocumentRow,
  PersistenceTables['docVersions']['$inferSelect']
> = true
const _COMMENT_ROW_IS_THE_ROW: _SameRow<
  ReviewCommentRow,
  PersistenceTables['reviewComments']['$inferSelect']
> = true
void _DOCUMENT_ROW_IS_THE_ROW
void _COMMENT_ROW_IS_THE_ROW

/** The document's comments in anchor order (paragraph, then offset). */
export function documentCommentRows(handle: PersistenceDb, docVersionId: string) {
  const { reviewComments } = tablesOf(handle)
  return handle
    .select()
    .from(reviewComments)
    .where(eq(reviewComments.docVersionId, docVersionId))
    .orderBy(asc(reviewComments.anchorParagraphIdx), asc(reviewComments.anchorOffsetStart))
}

/** A comment row as the comment DTO, its text read from its content columns on the same handle. */
export async function rowToReviewComment(
  handle: PersistenceDb,
  row: ReviewCommentRow,
): Promise<ReviewComment> {
  return reviewCommentFromRow(row, await databaseContentText(handle, row))
}
