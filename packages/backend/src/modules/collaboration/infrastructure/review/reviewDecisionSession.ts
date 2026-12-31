// RFC-685 (RFC-294 S15 batch 6a) — the review decision's persistence adapter (`application/ports/reviewDecision.ts`; the
// use case is `application/review/reviewDecision.ts`):
//   · the reads on the root handle — one member per HEAD 84fe72f50 statement or task-execution participant call of the
//     decision's preparation (`infrastructure/review.ts`), verbatim;
//   · the transaction runner — its two members forward, inline, to the primitives HEAD called
//     (`databaseSessionFor(db).snapshotRead` for each rerun upstream, `databaseSessionFor(db).transaction` for the
//     decision) and open the sessions on those transactions: each member is one call of HEAD's callback, verbatim (the
//     task-execution human-gate persistence participant and the decision journal are built once per transaction, at
//     its start, as HEAD built them before its first statement);
//   · the dependencies' factory: the node-keyed mutation lock, the document bodies with the reader HEAD built, the
//     upstream agent profiles, the rollback snapshot inspector, the commit barrier and the after-commit publication.
// It decides nothing: no business error is built or thrown here.
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm'
import { SYSTEM_DECIDER } from '@agent-workflow/shared'
import type { ContentStore } from '@/platform/content/contentStore'
import {
  databaseContentColumnsInTx,
  databaseContentText,
  releaseContentRowsInTx,
} from '@/platform/content/infrastructure/contentStore'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { CommittedReviewArtifactReader } from '../../application/ports/committedReviewArtifactReader'
import type { CollaborationTaskRolePolicy } from '../../application/ports/collaborationTaskRolePolicy'
import type {
  ReviewDecisionDependencies,
  ReviewDecisionReads,
  ReviewDecisionSession,
  ReviewDecisionTransactions,
  ReviewRerunSnapshotSession,
} from '../../application/ports/reviewDecision'
import type { WorkspaceRollbackSnapshotInspector } from '../../application/prepareWorkspaceRollbackPlan'
import type {
  HumanGateTaskLockPort,
  ReviewUpstreamAgentPort,
} from '../../composition/required-ports'
import { appendHumanGateDecisionCommittedEvent } from '../collaborationCommittedEvents'
import { DatabaseCommittedReviewArtifactReader } from '../committedReviewArtifactReader'
import { GitWorkspaceRollbackSnapshotInspector } from '../gitWorkspaceRollbackSnapshotInspector'
import { waitAtHumanGateDecisionCommitBarrier } from '../humanGateDecisionE2eBarrier'
import { DatabaseHumanGateOperationJournal } from '../humanGateOperationJournal'
import { createFileReviewArtifactContent } from '../local/fileReviewArtifactContent'
import { createReviewNodeMutationLock } from '../reviewMutationLock'
import type { TaskExecutionParticipantBindings } from '../taskExecutionParticipantBindings'
import { hasActingMembership } from '../taskMembershipStore'
import { readTaskRunPlaces } from '../taskRunPlaces'
import { documentCommentRows, rowToReviewComment } from './reviewComments'
import { createReviewDocumentBodies } from './reviewDocumentBodies'

/** The decision's reads on the root handle. Reads hand back the query or the participant call itself. */
export function createReviewDecisionReads(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ReviewDecisionReads {
  return Object.freeze<ReviewDecisionReads>({
    reviewRuns(nodeRunId) {
      return taskExecutionParticipants
        .createNodeRunQueries(db)
        .list({ runIds: [nodeRunId], limit: 1 })
    },
    taskDefinitionContexts(taskId) {
      return taskExecutionParticipants.createTaskGateQueries(db).listDefinitionContexts([taskId])
    },
    decisionOperations({ taskId, gateRef }) {
      const { collaborationGateOperations } = tablesOf(db)
      return db
        .select()
        .from(collaborationGateOperations)
        .where(
          and(
            eq(collaborationGateOperations.taskId, taskId),
            eq(collaborationGateOperations.gateKind, 'review'),
            eq(collaborationGateOperations.gateRef, gateRef),
            eq(collaborationGateOperations.operationKind, 'decide'),
          ),
        )
        .orderBy(desc(collaborationGateOperations.createdAt))
    },
    isActingMember(taskId, userId) {
      return hasActingMembership(db, taskId, userId)
    },
    pendingDocuments(nodeRunId) {
      const { docVersions } = tablesOf(db)
      return db
        .select()
        .from(docVersions)
        .where(and(eq(docVersions.reviewNodeRunId, nodeRunId), eq(docVersions.decision, 'pending')))
        .orderBy(engineOf(db).ascNullsFirst(docVersions.itemIndex))
    },
    upstreamPort(upstreamRunId, portName) {
      return taskExecutionParticipants.createNodeOutputQueries(db).readPort(upstreamRunId, portName)
    },
    runPlaces(taskId) {
      return readTaskRunPlaces(db, taskExecutionParticipants, taskId)
    },
    workspaceRollback(taskId) {
      return taskExecutionParticipants.createNodeRunWorkspaceRollback(db).load(taskId)
    },
    siblingRuns({ taskId, nodeId, iteration }) {
      return taskExecutionParticipants.createNodeRunQueries(db).list({ taskId, nodeId, iteration })
    },
    pendingDocumentIds(reviewNodeRunId) {
      const { docVersions } = tablesOf(db)
      return db
        .select({ id: docVersions.id })
        .from(docVersions)
        .where(
          and(
            eq(docVersions.reviewNodeRunId, reviewNodeRunId),
            eq(docVersions.decision, 'pending'),
          ),
        )
    },
    latestGateRevisions(gateRef) {
      const { collaborationGateOperations } = tablesOf(db)
      return db
        .select({ revision: collaborationGateOperations.resultGateRevision })
        .from(collaborationGateOperations)
        .where(
          and(
            eq(collaborationGateOperations.gateKind, 'review'),
            eq(collaborationGateOperations.gateRef, gateRef),
            isNotNull(collaborationGateOperations.resultGateRevision),
          ),
        )
        .orderBy(desc(collaborationGateOperations.resultGateRevision))
        .limit(1)
    },
  })
}

/** The rerun plan's statements on one upstream's snapshot read. */
export function createReviewRerunSnapshotSession(
  tx: PersistenceTx,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ReviewRerunSnapshotSession {
  return Object.freeze<ReviewRerunSnapshotSession>({
    upstreamRuns(input) {
      return taskExecutionParticipants.createNodeRunQueries(tx).listWithCheckpoints(input)
    },
    familyHistory(...args) {
      return taskExecutionParticipants.createRunSelectionReader(tx).familyHistory(...args)
    },
  })
}

/** The decision's statements on its one transaction. Reads hand back the pending query itself. */
export function createReviewDecisionSession(
  tx: PersistenceTx,
  input: Readonly<{
    taskExecutionParticipants: TaskExecutionParticipantBindings
    taskLock: HumanGateTaskLockPort
    historyRestrictions: HistoryRestrictionPort
  }>,
): ReviewDecisionSession {
  const participants = input.taskExecutionParticipants
  const taskHumanGate = participants.createHumanGatePersistenceParticipantInTx(tx)
  const operations = new DatabaseHumanGateOperationJournal(
    input.taskLock,
    input.historyRestrictions,
  )
  return Object.freeze<ReviewDecisionSession>({
    lockTask(taskId) {
      return taskHumanGate.lockTask(taskId)
    },
    liveRuns(nodeRunId) {
      return participants.createNodeRunQueries(tx).listDispatchFacts({ runIds: [nodeRunId] })
    },
    liveTasks(taskId) {
      return participants
        .createTaskGateQueries(tx)
        .listContexts([taskId])
        .then((rows) =>
          rows.map((row) => ({
            status: row.status,
            ownerUserId: row.ownerUserId,
            sourceTerminationFence: row.sourceTerminationFence,
          })),
        )
    },
    isActingMember(taskId, userId) {
      return hasActingMembership(tx, taskId, userId)
    },
    latestGateRevision(gateRef) {
      return operations.latestGateRevisionTx({ tx, gateKind: 'review', gateRef })
    },
    beginOperation(begin) {
      return operations.beginTx({ tx, ...begin })
    },
    markOperationPrepared(prepared) {
      return operations.markPreparedTx({ tx, ...prepared })
    },
    commitOperation(commit) {
      return operations.commitTx({ tx, ...commit })
    },
    completeOperation(complete) {
      return operations.completeTx({ tx, ...complete })
    },
    applySelection(nodeRunId, s) {
      const { docVersions } = tablesOf(tx)
      return tx
        .update(docVersions)
        .set({ selection: s.selection, selectionStale: false })
        .where(
          and(
            eq(docVersions.id, s.docVersionId),
            eq(docVersions.reviewNodeRunId, nodeRunId),
            eq(docVersions.decision, 'pending'),
          ),
        )
        .returning({ id: docVersions.id })
    },
    commentCandidates(docVersionId, anchor) {
      const { reviewComments } = tablesOf(tx)
      return tx
        .select()
        .from(reviewComments)
        .where(
          and(
            eq(reviewComments.docVersionId, docVersionId),
            eq(reviewComments.anchorOffsetStart, anchor.offsetStart),
            eq(reviewComments.anchorOffsetEnd, anchor.offsetEnd),
            eq(reviewComments.selectedText, anchor.selectedText),
          ),
        )
    },
    commentText(row) {
      return databaseContentText(tx, row)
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
    documentComments(docVersionId) {
      return documentCommentRows(tx, docVersionId)
    },
    reviewComment(row) {
      return rowToReviewComment(tx, row)
    },
    archiveDocument(archive) {
      const { docVersions } = tablesOf(tx)
      return tx
        .update(docVersions)
        .set({
          decision: archive.decision,
          decisionReason: archive.decisionReason,
          decidedAt: archive.decidedAt,
          decidedBy: archive.decidedBy,
          decidedByRole: archive.decidedByRole,
          commentsJson: archive.commentsJson,
        })
        .where(and(eq(docVersions.id, archive.docVersionId), eq(docVersions.decision, 'pending')))
        .returning({ id: docVersions.id })
    },
    releaseComments(rows, now) {
      return releaseContentRowsInTx(tx, 'review-comment', rows, now)
    },
    deleteDocumentComments(docVersionId) {
      const { reviewComments } = tablesOf(tx)
      return tx.delete(reviewComments).where(eq(reviewComments.docVersionId, docVersionId))
    },
    decidedDocuments(ids) {
      const { docVersions } = tablesOf(tx)
      return tx
        .select()
        .from(docVersions)
        .where(inArray(docVersions.id, [...ids]))
    },
    writeReviewOutput(output) {
      return taskHumanGate.writeReviewOutput(output)
    },
    transitionNodeRunStatus(request) {
      return participants
        .createHumanGateNodeRunStateParticipantInTx(tx)
        .transitionNodeRunStatus(request)
    },
    setNodeRunStatus(request) {
      return participants.createHumanGateNodeRunStateParticipantInTx(tx).setNodeRunStatus(request)
    },
    mintNodeRun(request) {
      return participants.createHumanGateNodeRunMintParticipantInTx(tx).mint(request)
    },
    rejectSiblingDocument(docVersionId, decidedAt) {
      const { docVersions } = tablesOf(tx)
      return tx
        .update(docVersions)
        .set({
          decision: 'rejected',
          decisionReason: 'invalidated by sibling reject (RFC-005 A2)',
          decidedAt,
          decidedBy: SYSTEM_DECIDER,
        })
        .where(eq(docVersions.id, docVersionId))
    },
    humanGateProjection(runIds) {
      return participants.createNodeRunQueries(tx).humanGateProjection(runIds)
    },
    acceptGateDecision(acceptance) {
      return participants.createTaskDecisionParticipantInTx(tx).acceptGateDecisionTx(acceptance)
    },
    appendDecisionEvent(event) {
      return appendHumanGateDecisionCommittedEvent(tx, event)
    },
  })
}

/** The runner on the root handle: each member forwards inline to HEAD's primitive and opens its session. */
export function createReviewDecisionTransactions(
  db: PersistenceDb,
  input: Readonly<{
    taskExecutionParticipants: TaskExecutionParticipantBindings
    taskLock: HumanGateTaskLockPort
    historyRestrictions: HistoryRestrictionPort
  }>,
): ReviewDecisionTransactions {
  return Object.freeze<ReviewDecisionTransactions>({
    snapshotRead: <T>(body: (session: ReviewRerunSnapshotSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).snapshotRead(async (tx) =>
        body(createReviewRerunSnapshotSession(tx, input.taskExecutionParticipants)),
      ),
    transaction: <T>(body: (session: ReviewDecisionSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).transaction(async (tx) =>
        body(createReviewDecisionSession(tx, input)),
      ),
  })
}

/** What the decision command adapter hands the dependency factory: the handles, ports and readers of one call. */
export type ReviewDecisionDependencyInput = Readonly<{
  db: PersistenceDb
  appHome: string
  taskExecutionParticipants: TaskExecutionParticipantBindings
  taskRolePolicy: CollaborationTaskRolePolicy
  taskLock: HumanGateTaskLockPort
  historyRestrictions: HistoryRestrictionPort
  upstreamAgents: ReviewUpstreamAgentPort
  content?: ContentStore
  reviewReader?: CommittedReviewArtifactReader
  rollbackSnapshots?: WorkspaceRollbackSnapshotInspector
}>

/**
 * The review decision's dependencies on the root handle, built per call. The document reader is HEAD's: the caller's,
 * else (when the caller gave a content store) the journal-checking reader over the local files and that store, else
 * none (the body read's own default reader, which has no content store).
 */
export function createReviewDecisionDependencies(
  input: ReviewDecisionDependencyInput,
): ReviewDecisionDependencies {
  const db = input.db
  return Object.freeze<ReviewDecisionDependencies>({
    lock: createReviewNodeMutationLock({
      db,
      taskExecutionParticipants: input.taskExecutionParticipants,
    }),
    reads: createReviewDecisionReads(db, input.taskExecutionParticipants),
    bodies: createReviewDocumentBodies({
      db,
      appHome: input.appHome,
      reader:
        input.reviewReader ??
        (input.content === undefined
          ? undefined
          : new DatabaseCommittedReviewArtifactReader(
              db,
              createFileReviewArtifactContent(input.appHome),
              input.content,
            )),
    }),
    transactions: createReviewDecisionTransactions(db, input),
    upstreamAgents: input.upstreamAgents,
    taskRolePolicy: input.taskRolePolicy,
    rollbackSnapshots: input.rollbackSnapshots ?? new GitWorkspaceRollbackSnapshotInspector(),
    waitAtHumanGateDecisionCommitBarrier(barrier) {
      return waitAtHumanGateDecisionCommitBarrier(barrier)
    },
    publishAfterCommit(eventRefs) {
      return publishCommittedEventsAfterCommit(db, eventRefs)
    },
  })
}
