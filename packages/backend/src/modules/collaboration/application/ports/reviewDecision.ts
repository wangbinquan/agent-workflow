// RFC-685 (RFC-294 S15 batch 6a) — the ports of the review decision (`application/review/reviewDecision.ts`), implemented
// in `infrastructure/review/reviewDecisionSession.ts`:
//   · the reads on the root handle — one member per HEAD 84fe72f50 statement or task-execution participant call of the
//     decision's preparation, handed back as is;
//   · the transaction runner — two members, each forwarding inline to the primitive HEAD called: the rerun plan's
//     per-upstream `databaseSessionFor(db).snapshotRead` and the decision's one `databaseSessionFor(db).transaction`,
//     opened with the sessions below, whose members are one HEAD call each;
//   · the use case's dependencies: the node-keyed mutation lock, the document bodies, the upstream agent profiles, the
//     workspace rollback snapshot inspector, the commit barrier and the after-commit publication.
// The use case reads, decides and throws inside the runner's callbacks; the members decide nothing.
import type { ReviewComment, ReviewCommentAnchor, TaskActorRole } from '@agent-workflow/shared'
import type {
  HumanGateNodeRunMintRequest,
  HumanGateNodeRunSetRequest,
  HumanGateNodeRunTransitionRequest,
  TaskDecisionParticipantInTx,
} from '@/modules/task-execution/public/participants'
import type {
  NodeRunCheckpointSnapshot,
  NodeRunFactSnapshot,
  TaskGateDefinitionContext,
} from '@/modules/task-execution/public/queries'
import type { TaskNodeRunReads, TaskRunSelectionReads } from '@/modules/task-execution/public/types'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import type { CanonicalHumanGateRequest } from '../../domain/canonicalGateRequest'
import type {
  CollaborationEventFamily,
  CollaborationGateRefV1,
  HumanGateDecisionCommittedPayloadV1,
  CollaborationProjectionFrame,
} from '../../domain/collaborationCommittedEvent'
import type { HumanGateOperationSnapshot } from '../../domain/humanGateOperation'
import type { ReviewCommentRow, ReviewDocumentRow } from '../../domain/reviewDocumentRows'
import type { ReviewUpstreamAgentPort } from '../../composition/required-ports'
import type { WorkspaceRollbackSnapshotInspector } from '../prepareWorkspaceRollbackPlan'
import type { CollaborationTaskRolePolicy } from './collaborationTaskRolePolicy'
import type { BegunHumanGateOperation } from './humanGateOperationStore'
import type { NodeRunWorkspaceRollbackScope } from './nodeRunWorkspaceRollback'
import type { ReviewDocumentBodies } from './reviewDocumentBodies'
import type { ReviewNodeMutationLock } from './reviewNodeMutationLock'
import type { TaskQuestionBoardReads } from './taskQuestionBoard'

/** The review gate's decide operation, as the compatibility replay reads it (`SELECT *`, the columns it uses). */
export type ReviewGateOperationRow = Readonly<{
  idempotencyKey: string
  requestHash: string
  actorUserId: string | null
  expectedTaskRevision: number
  expectedGateRevision: number
  manifestJson: string
  receiptJson: string | null
}>

/** The review decision's reads on the root handle: each member is one HEAD statement or call, handed back as is. */
export interface ReviewDecisionReads {
  /** The review run (task-execution's node-run read, `limit: 1`). */
  reviewRuns(nodeRunId: string): Promise<readonly NodeRunFactSnapshot[]>
  /** The task's definition context (task-execution's task-gate read; empty when the task is gone). */
  taskDefinitionContexts(taskId: string): Promise<readonly TaskGateDefinitionContext[]>
  /** The review gate's decide operations of the task, newest first (`ORDER BY created_at DESC`). */
  decisionOperations(
    input: Readonly<{ taskId: string; gateRef: string }>,
  ): PromiseLike<readonly ReviewGateOperationRow[]>
  /** Whether the user holds an acting membership of the task (collaboration's member rows). */
  isActingMember(taskId: string, userId: string): Promise<boolean>
  /** The run's pending documents, `item_index` ascending with NULL first. */
  pendingDocuments(nodeRunId: string): PromiseLike<readonly ReviewDocumentRow[]>
  /** One upstream run's output port (task-execution's node-output read; null when it is not there). */
  upstreamPort(
    upstreamRunId: string,
    portName: string,
  ): Promise<Readonly<{ archiveJson: string | null }> | null>
  /** Where the task's runs are, as the question board reads them: they tell where a rerun has to wait. */
  runPlaces: TaskQuestionBoardReads['runPlaces']
  /** The task's node-run workspace rollback scope (task-execution's; null when the task has no workspace record). */
  workspaceRollback(taskId: string): Promise<NodeRunWorkspaceRollbackScope | null>
  /** A sibling review node's runs at the iteration (task-execution's node-run read). */
  siblingRuns(
    input: Readonly<{ taskId: string; nodeId: string; iteration: number }>,
  ): Promise<readonly NodeRunFactSnapshot[]>
  /** A sibling run's pending document ids (no `ORDER BY`). */
  pendingDocumentIds(reviewNodeRunId: string): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** The gate's latest committed revision (`ORDER BY result_gate_revision DESC LIMIT 1`). */
  latestGateRevisions(
    gateRef: string,
  ): PromiseLike<readonly Readonly<{ revision: number | null }>[]>
}

/** The rerun plan's statements in one upstream's snapshot read: each member is one HEAD call. */
export interface ReviewRerunSnapshotSession {
  /** The upstream node's runs at the iteration, with their checkpoints (no `ORDER BY` given). */
  upstreamRuns(
    input: Readonly<{ taskId: string; nodeId: string; iteration: number }>,
  ): Promise<readonly NodeRunCheckpointSnapshot[]>
  /** task-execution's run selection: the upstream family's top-level history over those runs. */
  familyHistory(
    ...args: Parameters<TaskRunSelectionReads['familyHistory']>
  ): ReturnType<TaskRunSelectionReads['familyHistory']>
}

/** The comment a batch writes, with the id, clock and role the use case drew for it. */
export type ReviewBatchCommentInsert = Readonly<{
  id: string
  docVersionId: string
  taskId: string
  anchor: ReviewCommentAnchor
  commentText: string
  author: string
  authorRole: TaskActorRole | null
  createdAt: number
}>

/** The decided columns a pending document is archived with. */
export type ReviewDocumentArchive = Readonly<{
  docVersionId: string
  decision: ReviewDocumentRow['decision']
  decisionReason: string | null
  decidedAt: number
  decidedBy: string
  decidedByRole: TaskActorRole | null
  commentsJson: string
}>

/** The `collaboration.human-gate-decision-committed.v1` event the decision appends in its transaction. */
export type ReviewDecisionEvent = Readonly<{
  family: CollaborationEventFamily
  gate: CollaborationGateRefV1
  decision: HumanGateDecisionCommittedPayloadV1['decision']
  gateStatus: HumanGateDecisionCommittedPayloadV1['gateStatus']
  continuationRef: string | null
  distillSourceEventId: string
  occurredAt: number
  projectionFrames: readonly CollaborationProjectionFrame[]
  identity: Readonly<{ operationRef: string; eventGroupOrdinal: number }>
}>

/**
 * The decision's statements inside its one transaction: each member is one call of HEAD's transaction callback, verbatim
 * (a statement, a task-execution participant call, a decision journal call or one shared helper). Reads hand back the
 * pending query itself (it runs when awaited). The members decide nothing: the use case picks the rows and the values.
 */
export interface ReviewDecisionSession {
  /** The task aggregate root lock (first, before any read). */
  lockTask(taskId: string): Promise<void>
  /** The review run's live dispatch facts (task-execution's node-run read on this transaction). */
  liveRuns(nodeRunId: string): ReturnType<TaskNodeRunReads['listDispatchFacts']>
  /** The task's live status, owner and source termination fence (task-execution's gate context on this transaction). */
  liveTasks(taskId: string): Promise<
    readonly Readonly<{
      status: TaskGateDefinitionContext['status']
      ownerUserId: string | null
      sourceTerminationFence: TaskGateDefinitionContext['sourceTerminationFence']
    }>[]
  >
  /** Whether the user holds an acting membership of the task, on this transaction. */
  isActingMember(taskId: string, userId: string): Promise<boolean>
  /** The decision journal's latest revision of the gate. */
  latestGateRevision(gateRef: string): Promise<number>
  /** The decision journal's begin (an operation, or the one its idempotency key replays). */
  beginOperation(
    input: Readonly<{
      operationId: string
      request: CanonicalHumanGateRequest
      idempotencyKey: string
      now: number
    }>,
  ): Promise<BegunHumanGateOperation>
  /** The decision journal's `preparing` → `prepared` with the manifest. */
  markOperationPrepared(
    input: Readonly<{
      operationId: string
      expectedClaimEpoch: number
      manifestJson: string
      now: number
    }>,
  ): Promise<HumanGateOperationSnapshot>
  /** The decision journal's commit with the receipt. */
  commitOperation(
    input: Readonly<{
      operationId: string
      expectedClaimEpoch: number
      receiptJson: string
      now: number
    }>,
  ): Promise<HumanGateOperationSnapshot>
  /** The decision journal's completion. */
  completeOperation(
    input: Readonly<{ operationId: string; expectedClaimEpoch: number; now: number }>,
  ): Promise<HumanGateOperationSnapshot>
  /** One batch selection on a still-pending document of the run; the ids it changed. */
  applySelection(
    nodeRunId: string,
    selection: Readonly<{ docVersionId: string; selection: 'accepted' | 'not_accepted' }>,
  ): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** The document's comments on the same range and selected text (no `ORDER BY`). */
  commentCandidates(
    docVersionId: string,
    anchor: ReviewCommentAnchor,
  ): PromiseLike<readonly ReviewCommentRow[]>
  /** A comment row's text, read from its content columns. */
  commentText(row: ReviewCommentRow): Promise<string>
  /** Writes one batch comment (its content columns first, then the row). */
  insertComment(comment: ReviewBatchCommentInsert): Promise<void>
  /** The document's comments in anchor order (paragraph, then offset). */
  documentComments(docVersionId: string): PromiseLike<readonly ReviewCommentRow[]>
  /** A comment row as the comment DTO (its text read from its content columns). */
  reviewComment(row: ReviewCommentRow): Promise<ReviewComment>
  /** Archives a still-pending document with its decision; the ids it claimed. */
  archiveDocument(archive: ReviewDocumentArchive): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** Releases the content publications of the given comment rows. */
  releaseComments(rows: readonly ReviewCommentRow[], now: number): Promise<void>
  /** Drops the document's comment rows. */
  deleteDocumentComments(docVersionId: string): PromiseLike<unknown>
  /** The decided documents (no `ORDER BY`). */
  decidedDocuments(ids: readonly string[]): PromiseLike<readonly ReviewDocumentRow[]>
  /** One review output port (task-execution's human-gate persistence). */
  writeReviewOutput(
    output: Readonly<{
      nodeRunId: string
      portName: string
      content: string
      kind: string | null
      archiveJson: string | null
    }>,
  ): Promise<void>
  /** The node-run lifecycle transition (task-execution's human-gate node-run state participant). */
  transitionNodeRunStatus(input: HumanGateNodeRunTransitionRequest): Promise<unknown>
  /** The node-run status CAS (task-execution's human-gate node-run state participant). */
  setNodeRunStatus(input: HumanGateNodeRunSetRequest): Promise<unknown>
  /** Mints one rerun (task-execution's human-gate node-run mint participant). */
  mintNodeRun(input: HumanGateNodeRunMintRequest): Promise<string>
  /** Rejects a sibling review's pending document (the sibling cascade). */
  rejectSiblingDocument(docVersionId: string, decidedAt: number): PromiseLike<unknown>
  /** The node projection of the lineage runs (task-execution's node-run read on this transaction). */
  humanGateProjection(
    runIds: readonly string[],
  ): ReturnType<TaskNodeRunReads['humanGateProjection']>
  /** task-execution's acceptance of the gate decision on this transaction. */
  acceptGateDecision(
    input: Parameters<TaskDecisionParticipantInTx['acceptGateDecisionTx']>[0],
  ): ReturnType<TaskDecisionParticipantInTx['acceptGateDecisionTx']>
  /** The decision's committed event. */
  appendDecisionEvent(input: ReviewDecisionEvent): Promise<CommittedEventRef | null>
}

/** The two transactions: each member forwards, inline, to the primitive HEAD called. A throw rolls back. */
export interface ReviewDecisionTransactions {
  /** The rerun plan's per-upstream `databaseSessionFor(db).snapshotRead`. */
  snapshotRead<T>(body: (session: ReviewRerunSnapshotSession) => Promise<T>): Promise<T>
  /** The decision's one `databaseSessionFor(db).transaction`. */
  transaction<T>(body: (session: ReviewDecisionSession) => Promise<T>): Promise<T>
}

/** Everything the review decision takes from persistence, task-execution, the workspace and the event pump. */
export interface ReviewDecisionDependencies {
  /** The node-keyed review mutation FIFO (taken before the use case's first await). */
  readonly lock: ReviewNodeMutationLock
  readonly reads: ReviewDecisionReads
  readonly bodies: ReviewDocumentBodies
  readonly transactions: ReviewDecisionTransactions
  readonly upstreamAgents: ReviewUpstreamAgentPort
  readonly taskRolePolicy: CollaborationTaskRolePolicy
  /** The git snapshot check of the workspace rollback plan. */
  readonly rollbackSnapshots: WorkspaceRollbackSnapshotInspector
  /** RFC-333 T11 compiled-E2E barrier (inert in production builds). */
  waitAtHumanGateDecisionCommitBarrier(input: {
    readonly kind: 'review'
    readonly taskId: string
    readonly operationId: string
  }): Promise<void>
  /** Hands committed events to the after-commit pump of the database the decision committed on. */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
}
