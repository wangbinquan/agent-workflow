// RFC-686 (RFC-294 S15 batch 6b) — the one module the route adapter (`../collaborationRouteOperations.ts`) loads for
// `reviews.*` (the badge count excepted: `./pendingReviewCount.ts`). HEAD 302cefa's adapter awaited a single
// `import('./review')` and called the read or the write, which asked for the node-keyed lock in that same turn. This module
// binds the use cases (`application/review/reviewQueries.ts`, `reviewComments.ts`) to the dependencies the factories build
// (`./reviewRouteStore.ts`), statically, so the adapter still awaits one import and the use case starts in the call
// (RFC-685 implementation gate N1). It holds no statement and decides nothing.
import type { ReviewComment, ReviewRoundSummary, ReviewSummary } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  ListReviewSummariesInput,
  ReviewCommentWriteAuthority,
} from '../../application/ports/collaborationRouteOperations'
import type { CommittedReviewArtifactReader } from '../../application/ports/committedReviewArtifactReader'
import {
  addReviewComment,
  deleteReviewComment,
  setDocumentSelection,
  updateReviewCommentText,
  type AddReviewCommentArgs,
  type AddReviewCommentResult,
  type SetDocumentSelectionArgs,
} from '../../application/review/reviewComments'
import {
  getDocVersionDetail,
  getReviewDetail,
  listDocVersionsForReview,
  listReviewRounds,
  listReviewSummaries,
} from '../../application/review/reviewQueries'
import type { TaskExecutionParticipantBindings } from '../taskExecutionParticipantBindings'
import {
  createReviewRouteBodies,
  createReviewRouteDependencies,
  createReviewRouteReads,
} from './reviewRouteStore'

/** The route adapter's handle and the reader it was given (none = the body read's default reader). */
export type ReviewRouteEntryInput = Readonly<{
  db: PersistenceDb
  taskExecutionParticipants: TaskExecutionParticipantBindings
  reviewReader?: CommittedReviewArtifactReader
}>

/** The document bodies of the request's app home, with the adapter's reader. */
function bodiesAt(input: ReviewRouteEntryInput, appHome: string) {
  return createReviewRouteBodies({
    db: input.db,
    appHome,
    ...(input.reviewReader === undefined ? {} : { reviewReader: input.reviewReader }),
  })
}

/** The reads and the document bodies of the request's app home. */
function documentReads(input: ReviewRouteEntryInput, appHome: string) {
  return { reads: createReviewRouteReads(input), ...bodiesAt(input, appHome) }
}

/** The review list. */
export function listReviews(
  input: ReviewRouteEntryInput,
  filter: ListReviewSummariesInput,
): Promise<ReviewSummary[]> {
  return listReviewSummaries({ reads: createReviewRouteReads(input) }, filter)
}

/** One review's detail (summary, current document and body, comments, round documents, rerun configuration). */
export function reviewDetail(
  input: ReviewRouteEntryInput,
  request: Readonly<{ appHome: string; nodeRunId: string }>,
): ReturnType<typeof getReviewDetail> {
  return getReviewDetail(documentReads(input, request.appHome), request.nodeRunId)
}

/** A review's document versions, newest version first. */
export function reviewVersions(
  input: ReviewRouteEntryInput,
  nodeRunId: string,
): ReturnType<typeof listDocVersionsForReview> {
  return listDocVersionsForReview({ reads: createReviewRouteReads(input) }, nodeRunId)
}

/** One document version of a review with its body and comments (null when it is not the review's). */
export function reviewVersionDetail(
  input: ReviewRouteEntryInput,
  request: Readonly<{ appHome: string; nodeRunId: string; versionId: string }>,
): ReturnType<typeof getDocVersionDetail> {
  return getDocVersionDetail(
    documentReads(input, request.appHome),
    request.nodeRunId,
    request.versionId,
  )
}

/** A multi-document review's rounds, oldest first. */
export function reviewRounds(
  input: ReviewRouteEntryInput,
  request: Readonly<{ appHome: string; nodeRunId: string }>,
): Promise<ReviewRoundSummary[]> {
  return listReviewRounds(documentReads(input, request.appHome), request.nodeRunId)
}

/** One multi-document item's selection (its node lock requested in the call). */
export function selectReviewDocument(
  input: ReviewRouteEntryInput,
  request: SetDocumentSelectionArgs,
): ReturnType<typeof setDocumentSelection> {
  return setDocumentSelection(createReviewRouteDependencies(input), request)
}

/** A new comment on the pending document (its node lock requested in the call). */
export function addComment(
  input: ReviewRouteEntryInput,
  appHome: string,
  args: AddReviewCommentArgs,
): Promise<AddReviewCommentResult> {
  return addReviewComment(
    { ...createReviewRouteDependencies(input), ...bodiesAt(input, appHome) },
    args,
  )
}

/** A comment's new text (its node lock requested in the call). */
export function updateComment(
  input: ReviewRouteEntryInput,
  request: Readonly<{
    nodeRunId: string
    commentId: string
    commentText: string
    authority: ReviewCommentWriteAuthority
  }>,
): Promise<ReviewComment> {
  return updateReviewCommentText(
    createReviewRouteDependencies(input),
    request.nodeRunId,
    request.commentId,
    request.commentText,
    request.authority,
  )
}

/** A comment's removal (its node lock requested in the call). */
export function deleteComment(
  input: ReviewRouteEntryInput,
  request: Readonly<{
    nodeRunId: string
    commentId: string
    authority: ReviewCommentWriteAuthority
  }>,
): Promise<void> {
  return deleteReviewComment(
    createReviewRouteDependencies(input),
    request.nodeRunId,
    request.commentId,
    request.authority,
  )
}
