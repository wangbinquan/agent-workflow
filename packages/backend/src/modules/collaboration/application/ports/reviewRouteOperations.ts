// RFC-686 (RFC-294 S15 batch 6b) — the ports of the review route operations and the rerun prompt context
// (`application/review/reviewQueries.ts`, `reviewComments.ts`, `reviewPromptContext.ts`), implemented in
// `infrastructure/review/reviewRouteStore.ts`:
//   · the reads on the root handle — one member per HEAD 302cefa statement or task-execution participant call of
//     `infrastructure/review.ts`'s reads, comment and selection preparations and prompt context, handed back as is;
//   · the transaction runner — one member forwarding, inline, to the primitive HEAD's four comment and selection
//     transactions called (`databaseSessionFor(db).transaction`), opened with the session below, whose members are one
//     HEAD call each;
//   · the use cases' dependencies: the node-keyed mutation lock, the document bodies, the after-commit publication, and
//     (for the prompt context) the upstream agent profiles.
// The use cases read, decide and throw inside the runner's callbacks; the members decide nothing.
import type { ReviewAuthorRole, ReviewComment, ReviewCommentAnchor } from '@agent-workflow/shared'
import type { TaskGateDefinitionContext } from '@/modules/task-execution/public/queries'
import type {
  TaskNodeRunReads,
  TaskSubjectQueries,
  TaskGateQueries,
} from '@/modules/task-execution/public/types'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import type {
  CollaborationGateRefV1,
  CollaborationProjectionFrame,
} from '../../domain/collaborationCommittedEvent'
import type { ReviewCommentRow, ReviewDocumentRow } from '../../domain/reviewDocumentRows'
import type { ReviewUpstreamAgentPort } from '../../composition/required-ports'
import type { ReviewDocumentBodies } from './reviewDocumentBodies'
import type { ReviewNodeMutationLock } from './reviewNodeMutationLock'

/** A task of the review list: the definition context's columns the list keeps. */
export type ReviewListTask = Readonly<
  Pick<TaskGateDefinitionContext, 'id' | 'name' | 'workflowId' | 'status' | 'workflowSnapshot'>
>

/** The review route operations' and the prompt context's reads on the root handle, each handed back as is. */
export interface ReviewRouteReads {
  /** The pending documents, newest first (`WHERE decision = 'pending' ORDER BY created_at DESC`; the inbox). */
  pendingDocuments(): PromiseLike<readonly ReviewDocumentRow[]>
  /** Every document, newest first (`ORDER BY created_at DESC`; the route's unbounded history read). */
  allDocuments(): PromiseLike<readonly ReviewDocumentRow[]>
  /** The newest documents (`ORDER BY created_at DESC LIMIT ?`). */
  newestDocuments(limit: number): PromiseLike<readonly ReviewDocumentRow[]>
  /** The runs' dispatch facts (task-execution's node-run history read, in SQL-safe chunks). */
  runDispatchFacts(
    runIds: readonly string[],
  ): Promise<Awaited<ReturnType<TaskNodeRunReads['listHistoryDispatchFacts']>>[number][]>
  /** The tasks the list names (task-execution's task-gate definition read, in SQL-safe chunks). */
  listTasks(taskIds: readonly string[]): Promise<ReviewListTask[]>
  /** The tasks' subject projection (task-execution's). */
  taskSubjects(taskIds: readonly string[]): ReturnType<TaskSubjectQueries['taskSubjectProjection']>
  /** A run's documents (`WHERE review_node_run_id = ?`, no `ORDER BY`). */
  runDocuments(nodeRunId: string): PromiseLike<readonly ReviewDocumentRow[]>
  /** A run's documents, version index descending (the version list). */
  runDocumentVersions(nodeRunId: string): PromiseLike<readonly ReviewDocumentRow[]>
  /** A run's pending documents (no `ORDER BY`). */
  pendingRunDocuments(nodeRunId: string): PromiseLike<readonly ReviewDocumentRow[]>
  /** One document (`WHERE id = ? LIMIT 1`). */
  document(docVersionId: string): PromiseLike<readonly ReviewDocumentRow[]>
  /** The review run in history (task-execution's node-run read, `limit: 1`). */
  runHistory(nodeRunId: string): ReturnType<TaskNodeRunReads['listHistory']>
  /** The review run (task-execution's node-run read, `limit: 1`). */
  reviewRuns(nodeRunId: string): ReturnType<TaskNodeRunReads['list']>
  /** A task's definition context (task-execution's task-gate read; empty when the task is gone). */
  taskDefinitionContexts(taskId: string): ReturnType<TaskGateQueries['listDefinitionContexts']>
  /** A task's status (task-execution's task-gate read). */
  taskStatuses(
    taskId: string,
  ): Promise<readonly Readonly<{ status: TaskGateDefinitionContext['status'] }>[]>
  /** A document's comments in anchor order (paragraph, then offset). */
  documentComments(docVersionId: string): PromiseLike<readonly ReviewCommentRow[]>
  /** A comment row as the comment DTO (its text read from its content columns). */
  reviewComment(row: ReviewCommentRow): Promise<ReviewComment>
  /** One comment (`WHERE id = ? LIMIT 1`). */
  comment(commentId: string): PromiseLike<readonly ReviewCommentRow[]>
  /**
   * The upstream's newest user-decided document (not pending, not system-decided;
   * `ORDER BY decided_at DESC NULLS LAST LIMIT 1`).
   */
  latestUserDecision(
    taskId: string,
    upstreamNodeId: string,
  ): PromiseLike<readonly ReviewDocumentRow[]>
  /** The upstream's user-iterated documents of one review iteration (`ORDER BY item_index ASC NULLS FIRST`). */
  iteratedDocuments(
    input: Readonly<{ taskId: string; upstreamNodeId: string; reviewIteration: number }>,
  ): PromiseLike<readonly ReviewDocumentRow[]>
  /** An upstream port's newest document (`ORDER BY review_iteration DESC, created_at DESC LIMIT 1`). */
  latestPortDocument(
    input: Readonly<{ taskId: string; upstreamNodeId: string; portName: string }>,
  ): PromiseLike<readonly ReviewDocumentRow[]>
}

/** The comment the add writes, with the id, clock and role the use case drew for it. */
export type ReviewCommentInsert = Readonly<{
  id: string
  docVersionId: string
  taskId: string
  anchor: ReviewCommentAnchor
  commentText: string
  author: string
  authorRole: ReviewAuthorRole | null
  createdAt: number
}>

/** The `collaboration.review-comments-changed.v1` event a comment write appends in its transaction. */
export type ReviewCommentsChangedEvent = Readonly<{
  gate: CollaborationGateRefV1
  occurredAt: number
  projectionFrames: readonly Extract<
    CollaborationProjectionFrame,
    { type: 'review.comment_added' | 'review.comment_deleted' | 'review.comment_updated' }
  >[]
  identity: Readonly<{ operationRef: string }>
}>

/** The `collaboration.review-selection-changed.v1` event the selection appends in its transaction. */
export type ReviewSelectionChangedEvent = Readonly<{
  gate: CollaborationGateRefV1
  occurredAt: number
  projectionFrames: readonly Extract<
    CollaborationProjectionFrame,
    { type: 'review.selection_changed' }
  >[]
  identity: Readonly<{ operationRef: string }>
}>

/**
 * The comment and selection writes inside their transaction: each member is one call of HEAD's transaction callbacks,
 * verbatim (a statement, a task-execution participant call, a content store call or a committed event append). Reads
 * hand back the pending query itself (it runs when awaited). The members decide nothing.
 */
export interface ReviewRouteSession {
  /** The task aggregate root lock (task-execution's human-gate persistence participant on this transaction). */
  lockTask(taskId: string): Promise<void>
  /** The comment's aggregate root lock. */
  lockComment(commentId: string): Promise<void>
  /** The comment as it is now (`WHERE id = ? LIMIT 1`). */
  currentComment(commentId: string): PromiseLike<readonly ReviewCommentRow[]>
  /** Releases the content publications of the given comment rows. */
  releaseComments(rows: readonly ReviewCommentRow[], now: number): Promise<void>
  /** Writes one comment (its content columns first, then the row). */
  insertComment(comment: ReviewCommentInsert): Promise<void>
  /** Rewrites a comment's text (its new content columns under the operation's key, then the row). */
  updateCommentText(
    input: Readonly<{ commentId: string; contentKey: string; commentText: string; taskId: string }>,
  ): Promise<void>
  /** Drops one comment row. */
  deleteComment(commentId: string): PromiseLike<unknown>
  /** One document's selection (and its inherited-stale flag cleared). */
  updateSelection(
    docVersionId: string,
    selection: 'accepted' | 'not_accepted',
  ): PromiseLike<unknown>
  /** The comments-changed committed event. */
  appendCommentsChanged(event: ReviewCommentsChangedEvent): Promise<CommittedEventRef | null>
  /** The selection-changed committed event. */
  appendSelectionChanged(event: ReviewSelectionChangedEvent): Promise<CommittedEventRef | null>
}

/** The runner: forwards, inline, to the primitive HEAD's comment and selection transactions called. A throw rolls back. */
export interface ReviewRouteTransactions {
  /** `databaseSessionFor(db).transaction`. */
  transaction<T>(body: (session: ReviewRouteSession) => Promise<T>): Promise<T>
}

/** Everything the review comments and selection take from persistence and the event pump. */
export interface ReviewRouteDependencies {
  /** The node-keyed review mutation FIFO (taken before the use case's first await). */
  readonly lock: ReviewNodeMutationLock
  readonly reads: ReviewRouteReads
  readonly transactions: ReviewRouteTransactions
  /** Hands committed events to the after-commit pump of the database the write committed on. */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
}

/**
 * What a use case that reads a document body takes besides: the document bodies of the request's app home, with the
 * reader the route operations were given (none = the body read's default reader, which has no content store).
 */
export interface ReviewDocumentBodyDependencies {
  readonly bodies: ReviewDocumentBodies
}

/** What the rerun prompt context takes: the reads and the upstream agent profiles. */
export interface ReviewPromptContextDependencies {
  readonly reads: ReviewRouteReads
  readonly upstreamAgents: ReviewUpstreamAgentPort
}
