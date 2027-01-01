// RFC-689 (RFC-294 S15 batch 7b) — the ports of the question dispatch (`application/questions/questionDispatch.ts`: the
// decision entry, the automatic entry, the deferred entry and the borrow resolution), implemented in
// `infrastructure/questions/questionDispatchStore.ts`:
//   · the reads on the root handle — one member per HEAD fdde7a191 statement or task-execution participant call of
//     `infrastructure/taskQuestionDispatch.ts` (or the one shared output helper), handed back as is;
//   · the store — the transaction runner (one member, forwarding inline to HEAD's `databaseSessionFor(db).transaction`,
//     the dispatch's only primitive, opened with the session below, whose members are one HEAD call each) and the one
//     write on the root handle (the deferred markers' clear);
//   · the use cases' dependencies (the execution permits for the question write lock B; RFC-684's round reads for the
//     designer readiness and RFC-688's board reads for `taskNodeHasRun` and `rerunReachOf`, on the same handle;
//     the compiled-E2E commit barrier and the after-commit publication, as RFC-683's dependencies have them).
// The use cases read, decide and throw where HEAD did; the members decide nothing. The decision journal stays in
// infrastructure (stateless): its session members take the deployment's task lock and history restriction port.
import type { TaskActorRole } from '@agent-workflow/shared'
import type {
  AcceptHumanGateDecisionInput,
  AcceptedHumanGateDecision,
  HumanGateNodeRunMintRequest,
  HumanGateTaskNodeStatusesRequest,
  TaskExecutionPermits,
  TaskExecutionPostCommitEventRef,
} from '@/modules/task-execution/public/participants'
import type {
  NodeRunFactSnapshot,
  TaskDispatchContext,
  TaskGateContext,
} from '@/modules/task-execution/public/queries'
import type { TaskNodeRunReads, TaskRunSelectionReads } from '@/modules/task-execution/public/types'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import type { HumanGateTaskLockPort } from '../../composition/required-ports'
import type { CanonicalHumanGateRequest } from '../../domain/canonicalGateRequest'
import type {
  CollaborationEventFamily,
  CollaborationGateRefV1,
  HumanGateDecisionCommittedPayloadV1,
  QuestionDispatchCommittedPayloadV1,
  QuestionDispatchModeV1,
} from '../../domain/collaborationCommittedEvent'
import type { HumanGateOperationSnapshot } from '../../domain/humanGateOperation'
import type { ClarifyRoundReads } from './clarifyRounds'
import type { BegunHumanGateOperation } from './humanGateOperationStore'
import type { TaskQuestionBoardReads, TaskQuestionEntry } from './taskQuestionBoard'

/** Audit-only actor identity. NEVER enters a prompt (RFC-099 prompt-isolation). */
export interface DispatchTaskQuestionsActor {
  userId: string
  role: TaskActorRole
}

/** RFC-341 — lets a post-decision dispatch join the immutable decision event group. */
export interface DispatchTaskQuestionsCommittedEventIdentity {
  readonly operationRef: string
  readonly eventGroupOrdinal: number
}

export interface DispatchTaskQuestionsDecisionArgs {
  readonly expectedTaskRevision?: number
  readonly expectedGateRevision?: number
  readonly idempotencyKey?: string
}

/** The gate operation columns the committed replay reads (a `collaboration_gate_operations` row's, structurally). */
export type QuestionDispatchOperationRow = Readonly<{
  idempotencyKey: string
  requestHash: string
  actorUserId: string | null
  expectedTaskRevision: number
  expectedGateRevision: number
  manifestJson: string
  receiptJson: string | null
}>

/** The task's dispatch facts, as the locked pipeline maps them (task-execution's dispatch context). */
export type QuestionDispatchTaskContext = Readonly<
  { snapshot: TaskDispatchContext['workflowSnapshot'] } & Pick<
    TaskDispatchContext,
    | 'status'
    | 'lifecycleEventRevision'
    | 'subjectKind'
    | 'sourceId'
    | 'sourceName'
    | 'workgroupConfig'
  >
>

/** The clarify round columns the borrow's self / questioner ledger reads (a `clarify_rounds` row's, structurally). */
export type QuestionDispatchBorrowRound = Readonly<{
  intermediaryNodeRunId: string
  askingNodeRunId: string
}>

/**
 * The dispatch's reads on the root handle: each member is one HEAD statement or task-execution participant call (or the
 * one shared output helper), handed back as is — a statement read runs when it is awaited.
 */
export interface QuestionDispatchReads {
  /** The gate's committed-or-not `decide` operations, newest first (`ORDER BY created_at DESC`). */
  replayOperations(
    taskId: string,
    gateRef: string,
  ): PromiseLike<readonly QuestionDispatchOperationRow[]>
  /** The deferred entries still undispatched and staged (no `ORDER BY`). */
  deferredEntryIds(taskId: string): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** The task's dispatch context, mapped as HEAD mapped it (empty when the task is gone). */
  dispatchContexts(taskId: string): Promise<readonly QuestionDispatchTaskContext[]>
  /** The requested still-undispatched open entries of the task (no `ORDER BY`). */
  requestedEntries(taskId: string, entryIds: string[]): PromiseLike<readonly TaskQuestionEntry[]>
  /** The statuses of the given origins' rounds (no `ORDER BY`). */
  roundStatuses(
    originIds: string[],
  ): PromiseLike<readonly Readonly<{ origin: string; status: string }>[]>
  /** The asking shard keys of the given origins' rounds (no `ORDER BY`). */
  roundShards(
    originIds: string[],
  ): PromiseLike<readonly Readonly<{ origin: string; askingShardKey: string | null }>[]>
  /** Every still-undispatched designer entry of the task (no `ORDER BY`). */
  openDesignerEntries(taskId: string): PromiseLike<readonly TaskQuestionEntry[]>
  /** The given origin runs' frames (task-execution's node-run fields). */
  originFrames(
    runIds: string[],
  ): Promise<readonly Pick<NodeRunFactSnapshot, 'id' | 'seq' | 'containerRunId'>[]>
  /** Every dispatched self / questioner / designer entry of the task (no `ORDER BY`). */
  dispatchedEntries(taskId: string): PromiseLike<readonly TaskQuestionEntry[]>
  /** The task's node runs, light projection (task-execution's dispatch facts; no `ORDER BY`). */
  listDispatchFacts(taskId: string): ReturnType<TaskNodeRunReads['listDispatchFacts']>
  /** Does a service drive the task at this moment (`TaskGateQueries.isDriven`)? */
  isTaskDriven(taskId: string): Promise<boolean>
  /** The subset of the runs that produced an output (no read for an empty list). */
  runIdsWithOutput(runIds: string[]): Promise<Set<string>>
  /** The target node's runs with their checkpoints (no `ORDER BY`). */
  targetRuns(
    taskId: string,
    targetNodeId: string,
  ): ReturnType<TaskNodeRunReads['listWithCheckpoints']>
  /** The target node's run history (one shard's, when a shard key is given). */
  targetFamilyHistory(
    taskId: string,
    targetNodeId: string,
    shardKey: string | null | undefined,
  ): ReturnType<TaskRunSelectionReads['familyHistory']>
  /**
   * The question gate's latest result revision (`ORDER BY … DESC LIMIT 1`), handed back as HEAD's `first(…)` hands it:
   * on SQLite the row itself (the statement runs in the call), on PostgreSQL the pending row.
   */
  latestGateRevision(
    gateRef: string,
  ):
    | Readonly<{ revision: number | null }>
    | undefined
    | Promise<Readonly<{ revision: number | null }> | undefined>
  /** One entry's origin (`LIMIT 1`); empty when it is gone. */
  entryOrigin(entryId: string): PromiseLike<readonly Readonly<{ originNodeRunId: string }>[]>
  /** Whether the task has any dispatched entry (`LIMIT 1`). */
  hasDispatchedEntry(taskId: string): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** The task's dispatched designer entries of one loop iteration (no `ORDER BY`). */
  dispatchedDesignerEntries(
    taskId: string,
    iteration: number,
  ): PromiseLike<readonly TaskQuestionEntry[]>
  /** The task's dispatched self / questioner entries (no `ORDER BY`). */
  dispatchedAskerEntries(taskId: string): PromiseLike<readonly TaskQuestionEntry[]>
  /** The task's rounds of the given origins (no `ORDER BY`; the last row read wins per origin). */
  roundsOfOrigins(
    taskId: string,
    originIds: string[],
  ): PromiseLike<readonly QuestionDispatchBorrowRound[]>
}

/** What the decision journal's session members take: the deployment's task lock and history restriction port. */
export type QuestionDispatchJournalPorts = Readonly<{
  taskLock: HumanGateTaskLockPort
  historyRestrictions: HistoryRestrictionPort
}>

/** The identity a dispatch's committed events carry. */
export type QuestionDispatchEventIdentity = Readonly<{
  operationRef: string
  eventGroupId?: string
  eventGroupOrdinal?: number
  correlationRef?: string | null
  causationRef?: string | null
}>

/** The decision's committed event (the human-gate decision event's input, structurally). */
export type QuestionDispatchDecisionEvent = Readonly<{
  family: CollaborationEventFamily
  gate: CollaborationGateRefV1
  decision: HumanGateDecisionCommittedPayloadV1['decision']
  gateStatus: HumanGateDecisionCommittedPayloadV1['gateStatus']
  continuationRef: string | null
  occurredAt: number
  identity: QuestionDispatchEventIdentity
}>

/** The question dispatch's committed event (its input, structurally). */
export type QuestionDispatchCommittedEvent = Readonly<{
  gate: CollaborationGateRefV1
  questionIds: readonly string[]
  dispatchMode: QuestionDispatchModeV1
  reruns?: QuestionDispatchCommittedPayloadV1['reruns']
  occurredAt: number
  identity: QuestionDispatchEventIdentity
}>

/** The task-execution node-run mint participant the commit mints the frontier reruns with. */
export interface QuestionDispatchNodeRunMint {
  mint(input: HumanGateNodeRunMintRequest): Promise<string>
}

/**
 * The dispatch's statements inside its one transaction: each member is one call of HEAD's transaction callback,
 * verbatim. Reads hand back the pending query itself. The members decide nothing.
 */
export interface QuestionDispatchSession {
  /** The task aggregate root lock (first, before any read). */
  lockTask(taskId: string): Promise<void>
  /** The task's live status and lifecycle revision (task-execution's gate context on this transaction). */
  taskContexts(
    taskId: string,
  ): Promise<readonly Pick<TaskGateContext, 'status' | 'lifecycleEventRevision'>[]>
  /** The decision journal's latest revision of the question gate. */
  latestGateRevision(journal: QuestionDispatchJournalPorts, gateRef: string): Promise<number>
  /** The decision journal's begin (an operation, or the one its idempotency key replays). */
  beginOperation(
    journal: QuestionDispatchJournalPorts,
    input: Readonly<{
      operationId: string
      request: CanonicalHumanGateRequest
      idempotencyKey: string
      now: number
    }>,
  ): Promise<BegunHumanGateOperation>
  /** The decision journal's `preparing` → `prepared` with the manifest. */
  markOperationPrepared(
    journal: QuestionDispatchJournalPorts,
    input: Readonly<{
      operationId: string
      expectedClaimEpoch: number
      manifestJson: string
      now: number
    }>,
  ): Promise<HumanGateOperationSnapshot>
  /** The decision journal's commit with the receipt. */
  commitOperation(
    journal: QuestionDispatchJournalPorts,
    input: Readonly<{
      operationId: string
      expectedClaimEpoch: number
      receiptJson: string
      now: number
    }>,
  ): Promise<HumanGateOperationSnapshot>
  /** The decision journal's completion. */
  completeOperation(
    journal: QuestionDispatchJournalPorts,
    input: Readonly<{ operationId: string; expectedClaimEpoch: number; now: number }>,
  ): Promise<HumanGateOperationSnapshot>
  /** The CAS read: the selected entries still undispatched and open, with their planned targets and origins. */
  claimCheck(dispatchIds: string[]): PromiseLike<
    readonly Readonly<{
      id: string
      override: string | null
      def: string | null
      origin: string
    }>[]
  >
  /** The task's node runs, light projection (task-execution's dispatch facts on this transaction). */
  listDispatchFacts(taskId: string): ReturnType<TaskNodeRunReads['listDispatchFacts']>
  /** The runs that produced an output (task-execution's node-output read on this transaction). */
  runsWithOutput(runIds: string[]): Promise<readonly Readonly<{ nodeRunId: string }>[]>
  /** Every dispatched self / questioner / designer entry of the task (no `ORDER BY`). */
  dispatchedEntries(taskId: string): PromiseLike<readonly TaskQuestionEntry[]>
  /** The asking shard keys of the given origins' rounds (no `ORDER BY`). */
  roundShards(
    originIds: string[],
  ): PromiseLike<readonly Readonly<{ origin: string; askingShardKey: string | null }>[]>
  /** Stamps `dispatched_at` on the still-undispatched open entries. */
  stampDispatched(
    stamp: Readonly<{ entryIds: string[]; dispatchedBy: string; now: number }>,
  ): PromiseLike<unknown>
  /** Stamps the auto-serial redispatch marker on the still-undispatched deferred entries. */
  stampDeferredMarkers(stamp: Readonly<{ entryIds: string[]; now: number }>): PromiseLike<unknown>
  /** Puts those of the entries into the queue that are not in it and not dispatched. */
  stampStaged(
    stamp: Readonly<{ entryIds: string[]; stagedBy: string; now: number }>,
  ): PromiseLike<unknown>
  /** task-execution's node-run mint participant on this transaction (built once per commit, as HEAD built it). */
  nodeRunMint(): QuestionDispatchNodeRunMint
  /** Writes down that this run is the one for these entries. */
  bindTriggerRun(
    bind: Readonly<{ entryIds: string[]; triggerRunId: string; now: number }>,
  ): PromiseLike<unknown>
  /** Backfills `sealed_at` on the stamped clarify entries that have none. */
  stampSealed(stamp: Readonly<{ entryIds: string[]; now: number }>): PromiseLike<unknown>
  /** The minted reruns' human-gate projection (task-execution's node-run read on this transaction). */
  humanGateProjection(runIds: string[]): ReturnType<TaskNodeRunReads['humanGateProjection']>
  /** task-execution accepts the gate decision on this transaction (release, continuation, events). */
  acceptGateDecision(input: AcceptHumanGateDecisionInput): Promise<AcceptedHumanGateDecision>
  /** Appends the decision's committed event. */
  appendDecisionEvent(input: QuestionDispatchDecisionEvent): Promise<CommittedEventRef | null>
  /** Appends the question dispatch's committed event. */
  appendQuestionDispatchEvent(
    input: QuestionDispatchCommittedEvent,
  ): Promise<CommittedEventRef | null>
  /** task-execution appends the workgroup hosts' pending node-status event on this transaction. */
  appendNodeStatusEvent(
    input: HumanGateTaskNodeStatusesRequest,
  ): Promise<TaskExecutionPostCommitEventRef | null>
}

/** The dispatch's transaction runner and its one write on the root handle. */
export interface QuestionDispatchStore {
  /** Opens the dispatch's transaction with its session. A throw in the body rolls back. */
  transaction<T>(body: (session: QuestionDispatchSession) => Promise<T>): Promise<T>
  /** Clears the deferred markers of the still-undispatched given entries. */
  clearDeferredMarkers(entryIds: string[], updatedAt: number): PromiseLike<unknown>
}

/** Everything the dispatch's use cases take, on the caller's handle (the adapters build one per call). */
export interface QuestionDispatchDependencies {
  readonly reads: QuestionDispatchReads
  readonly store: QuestionDispatchStore
  /** The question write lock B (`getTaskQuestionWriteSem`), non-reentrant. */
  readonly permits: TaskExecutionPermits
  /** RFC-684's round reads (the designer readiness), on the same handle. */
  readonly readinessReads: ClarifyRoundReads
  /** RFC-688's board reads (`taskNodeHasRun`, `rerunReachOf`, `nodesNotThroughYet`), on the same handle. */
  readonly boardReads: Pick<TaskQuestionBoardReads, 'nodeRunIds' | 'runPlaces' | 'rounds'>
  /** RFC-333 T11 compiled-E2E barrier (inert in production builds). */
  waitAtHumanGateDecisionCommitBarrier(input: {
    readonly kind: 'questions'
    readonly taskId: string
    readonly operationId: string
  }): Promise<void>
  /** Hands committed events to the after-commit pump of the database the dispatch committed on. */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
}
