// RFC-686 (RFC-294 S15 batch 6b) — the persistence adapter of the review route operations and the rerun prompt context
// (`application/ports/reviewRouteOperations.ts`; the use cases are `application/review/reviewQueries.ts`,
// `reviewComments.ts` and `reviewPromptContext.ts`):
//   · the reads on the root handle — one member per HEAD 302cefa statement or task-execution participant call of
//     `infrastructure/review.ts`'s reads, comment and selection preparations and prompt context, verbatim (the list's two
//     chunked participant reads keep HEAD's `chunkedAll`; the comment reads are RFC-685's comment store);
//   · the transaction runner — its one member forwards, inline, to the primitive HEAD's four comment and selection
//     transactions called (`databaseSessionFor(db).transaction`) and opens the session on that transaction: each member
//     is one call of HEAD's callbacks, verbatim, beside the committed event appends that signal the writes (RFC-633);
//   · the dependencies' factories: the node-keyed mutation lock, the document bodies with the reader the route operations
//     were given, the after-commit publication; the prompt context's reads and upstream agent profiles.
// It decides nothing: no business error is built or thrown here.
import { and, desc, eq, ne } from 'drizzle-orm'
import { SYSTEM_DECIDER } from '@agent-workflow/shared'
import {
  databaseContentColumnsInTx,
  releaseContentRowsInTx,
} from '@/platform/content/infrastructure/contentStore'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { chunkedAll } from '@/platform/persistence/sqlChunk'
import type { CommittedReviewArtifactReader } from '../../application/ports/committedReviewArtifactReader'
import type {
  ReviewDocumentBodyDependencies,
  ReviewPromptContextDependencies,
  ReviewRouteDependencies,
  ReviewRouteReads,
  ReviewRouteSession,
  ReviewRouteTransactions,
} from '../../application/ports/reviewRouteOperations'
import type { ReviewUpstreamAgentPort } from '../../composition/required-ports'
import {
  appendReviewCommentsChangedCommittedEvent,
  appendReviewSelectionChangedCommittedEvent,
} from '../collaborationCommittedEvents'
import { createReviewNodeMutationLock } from '../reviewMutationLock'
import type { TaskExecutionParticipantBindings } from '../taskExecutionParticipantBindings'
import { documentCommentRows, rowToReviewComment } from './reviewComments'
import { createReviewDocumentBodies } from './reviewDocumentBodies'

type Handle = Readonly<{
  db: PersistenceDb
  taskExecutionParticipants: TaskExecutionParticipantBindings
}>

/** The reads on the root handle. Statement reads hand back the pending query (it runs when awaited). */
export function createReviewRouteReads(input: Handle): ReviewRouteReads {
  const db = input.db
  const taskExecutionParticipants = input.taskExecutionParticipants
  return Object.freeze<ReviewRouteReads>({
    pendingDocuments() {
      const { docVersions } = tablesOf(db)
      return db
        .select()
        .from(docVersions)
        .where(eq(docVersions.decision, 'pending'))
        .orderBy(desc(docVersions.createdAt))
    },
    allDocuments() {
      const { docVersions } = tablesOf(db)
      return db.select().from(docVersions).orderBy(desc(docVersions.createdAt))
    },
    newestDocuments(limit) {
      const { docVersions } = tablesOf(db)
      return db.select().from(docVersions).orderBy(desc(docVersions.createdAt)).limit(limit)
    },
    runDispatchFacts(runIds) {
      return chunkedAll(runIds, async (ids) => [
        ...(await taskExecutionParticipants
          .createNodeRunQueries(db)
          .listHistoryDispatchFacts({ runIds: ids })),
      ])
    },
    listTasks(taskIds) {
      return chunkedAll(taskIds, (ids) => {
        return taskExecutionParticipants
          .createTaskGateQueries(db)
          .listDefinitionContexts(ids)
          .then((rows) =>
            rows.map((row) => ({
              id: row.id,
              name: row.name,
              workflowId: row.workflowId,
              status: row.status,
              workflowSnapshot: row.workflowSnapshot,
            })),
          )
      })
    },
    taskSubjects(taskIds) {
      return taskExecutionParticipants.createTaskSubjectQueries(db).taskSubjectProjection(taskIds)
    },
    runDocuments(nodeRunId) {
      const { docVersions } = tablesOf(db)
      return db.select().from(docVersions).where(eq(docVersions.reviewNodeRunId, nodeRunId))
    },
    runDocumentVersions(nodeRunId) {
      const { docVersions } = tablesOf(db)
      return db
        .select()
        .from(docVersions)
        .where(eq(docVersions.reviewNodeRunId, nodeRunId))
        .orderBy(desc(docVersions.versionIndex))
    },
    pendingRunDocuments(nodeRunId) {
      const { docVersions } = tablesOf(db)
      return db
        .select()
        .from(docVersions)
        .where(and(eq(docVersions.reviewNodeRunId, nodeRunId), eq(docVersions.decision, 'pending')))
    },
    document(docVersionId) {
      const { docVersions } = tablesOf(db)
      return db.select().from(docVersions).where(eq(docVersions.id, docVersionId)).limit(1)
    },
    runHistory(nodeRunId) {
      return taskExecutionParticipants.createNodeRunQueries(db).listHistory({
        runIds: [nodeRunId],
        limit: 1,
      })
    },
    reviewRuns(nodeRunId) {
      return taskExecutionParticipants
        .createNodeRunQueries(db)
        .list({ runIds: [nodeRunId], limit: 1 })
    },
    taskDefinitionContexts(taskId) {
      return taskExecutionParticipants.createTaskGateQueries(db).listDefinitionContexts([taskId])
    },
    taskStatuses(taskId) {
      return taskExecutionParticipants
        .createTaskGateQueries(db)
        .listContexts([taskId])
        .then((rows) => rows.map((row) => ({ status: row.status })))
    },
    documentComments(docVersionId) {
      return documentCommentRows(db, docVersionId)
    },
    reviewComment(row) {
      return rowToReviewComment(db, row)
    },
    comment(commentId) {
      const { reviewComments } = tablesOf(db)
      return db.select().from(reviewComments).where(eq(reviewComments.id, commentId)).limit(1)
    },
    latestUserDecision(taskId, upstreamNodeId) {
      const { docVersions } = tablesOf(db)
      return db
        .select()
        .from(docVersions)
        .where(
          and(
            eq(docVersions.taskId, taskId),
            eq(docVersions.sourceNodeId, upstreamNodeId),
            ne(docVersions.decision, 'pending'),
            ne(docVersions.decidedBy, SYSTEM_DECIDER),
          ),
        )
        .orderBy(engineOf(db).descNullsLast(docVersions.decidedAt))
        .limit(1)
    },
    iteratedDocuments({ taskId, upstreamNodeId, reviewIteration }) {
      const { docVersions } = tablesOf(db)
      return db
        .select()
        .from(docVersions)
        .where(
          and(
            eq(docVersions.taskId, taskId),
            eq(docVersions.sourceNodeId, upstreamNodeId),
            eq(docVersions.decision, 'iterated'),
            eq(docVersions.reviewIteration, reviewIteration),
            ne(docVersions.decidedBy, SYSTEM_DECIDER),
          ),
        )
        .orderBy(engineOf(db).ascNullsFirst(docVersions.itemIndex))
    },
    latestPortDocument({ taskId, upstreamNodeId, portName }) {
      const { docVersions } = tablesOf(db)
      return db
        .select()
        .from(docVersions)
        .where(
          and(
            eq(docVersions.taskId, taskId),
            eq(docVersions.sourceNodeId, upstreamNodeId),
            eq(docVersions.sourcePortName, portName),
          ),
        )
        .orderBy(desc(docVersions.reviewIteration), desc(docVersions.createdAt))
        .limit(1)
    },
  })
}

/** The comment and selection writes on one transaction. Reads hand back the pending query itself. */
export function createReviewRouteSession(
  tx: PersistenceTx,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ReviewRouteSession {
  return Object.freeze<ReviewRouteSession>({
    lockTask(taskId) {
      return taskExecutionParticipants
        .createHumanGatePersistenceParticipantInTx(tx)
        .lockTask(taskId)
    },
    lockComment(commentId) {
      const { reviewComments } = tablesOf(tx)
      return engineOf(tx).lockAggregateRoot(tx, reviewComments, reviewComments.id, commentId)
    },
    currentComment(commentId) {
      const { reviewComments } = tablesOf(tx)
      return tx.select().from(reviewComments).where(eq(reviewComments.id, commentId)).limit(1)
    },
    releaseComments(rows, now) {
      return releaseContentRowsInTx(tx, 'review-comment', rows, now)
    },
    async insertComment(comment) {
      const { reviewComments } = tablesOf(tx)
      await insertOne(tx, reviewComments, {
        id: comment.id,
        docVersionId: comment.docVersionId,
        anchorSectionPath: comment.anchor.sectionPath,
        anchorParagraphIdx: comment.anchor.paragraphIdx,
        anchorOffsetStart: comment.anchor.offsetStart,
        anchorOffsetEnd: comment.anchor.offsetEnd,
        selectedText: comment.anchor.selectedText,
        contextBefore: comment.anchor.contextBefore,
        contextAfter: comment.anchor.contextAfter,
        occurrenceIndex: comment.anchor.occurrenceIndex,
        ...(await databaseContentColumnsInTx(
          tx,
          'review-comment',
          comment.id,
          Buffer.from(comment.commentText),
          comment.taskId,
        )),
        author: comment.author,
        authorRole: comment.authorRole,
        createdAt: comment.createdAt,
      })
    },
    async updateCommentText({ commentId, contentKey, commentText, taskId }) {
      const { reviewComments } = tablesOf(tx)
      await tx
        .update(reviewComments)
        .set(
          await databaseContentColumnsInTx(
            tx,
            'review-comment',
            contentKey,
            Buffer.from(commentText),
            taskId,
          ),
        )
        .where(eq(reviewComments.id, commentId))
    },
    deleteComment(commentId) {
      const { reviewComments } = tablesOf(tx)
      return tx.delete(reviewComments).where(eq(reviewComments.id, commentId))
    },
    updateSelection(docVersionId, selection) {
      const { docVersions } = tablesOf(tx)
      return tx
        .update(docVersions)
        .set({ selection, selectionStale: false })
        .where(eq(docVersions.id, docVersionId))
    },
    appendCommentsChanged(event) {
      return appendReviewCommentsChangedCommittedEvent(tx, event)
    },
    appendSelectionChanged(event) {
      return appendReviewSelectionChangedCommittedEvent(tx, event)
    },
  })
}

/** The runner on the root handle: its member forwards inline to HEAD's primitive and opens the session. */
export function createReviewRouteTransactions(input: Handle): ReviewRouteTransactions {
  return Object.freeze<ReviewRouteTransactions>({
    transaction: <T>(body: (session: ReviewRouteSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(input.db).transaction(async (tx) =>
        body(createReviewRouteSession(tx, input.taskExecutionParticipants)),
      ),
  })
}

/** The review comments' and selection's dependencies on the root handle, built per call. */
export function createReviewRouteDependencies(input: Handle): ReviewRouteDependencies {
  const db = input.db
  return Object.freeze<ReviewRouteDependencies>({
    lock: createReviewNodeMutationLock({
      db,
      taskExecutionParticipants: input.taskExecutionParticipants,
    }),
    reads: createReviewRouteReads(input),
    transactions: createReviewRouteTransactions(input),
    publishAfterCommit(eventRefs) {
      return publishCommittedEventsAfterCommit(db, eventRefs)
    },
  })
}

/** What a body read takes: the request's app home and the reader the route operations were given. */
export type ReviewRouteBodyInput = Readonly<{
  db: PersistenceDb
  appHome: string
  /** None = the body read's default reader (no content store), as HEAD's `readDocVersionBody`. */
  reviewReader?: CommittedReviewArtifactReader
}>

/** The document bodies of one request (RFC-685's body port over HEAD's `readDocVersionBody`). */
export function createReviewRouteBodies(
  input: ReviewRouteBodyInput,
): ReviewDocumentBodyDependencies {
  return Object.freeze<ReviewDocumentBodyDependencies>({
    bodies: createReviewDocumentBodies({
      db: input.db,
      appHome: input.appHome,
      ...(input.reviewReader === undefined ? {} : { reader: input.reviewReader }),
    }),
  })
}

/** The rerun prompt context's dependencies on the root handle, built per call. */
export function createReviewPromptContextDependencies(
  input: Handle & Readonly<{ upstreamAgents: ReviewUpstreamAgentPort }>,
): ReviewPromptContextDependencies {
  return Object.freeze<ReviewPromptContextDependencies>({
    reads: createReviewRouteReads(input),
    upstreamAgents: input.upstreamAgents,
  })
}
