// RFC-683 (RFC-294 S15 batch 5a) — the ports of the clarify automatic dispatch (`application/clarify/autoDispatch.ts`:
// the quick decision channel, the whole-round dispatch, the committed convergence and the scheduler tick's deferred
// dispatch), implemented in `infrastructure/clarify/autoDispatchStore.ts`. The automatic dispatch opens no transaction of
// its own (the seal and the question dispatch do):
//   · the reads on the root handle — one member per HEAD da32c89e7 statement (or task-execution participant call, or the
//     platform's by-operation committed event read), each handing back the pending query or call;
//   · the execution permits (lock A, the task write lock, around lock B, the question write lock), the node-run
//     workspace rollback, the question dispatch, the clarify decision's dependencies (RFC-693: its replay and preparation
//     are application's, `../clarify/clarifyDecision.ts`, over `./clarifyDecision`), memory distillation, the
//     compiled-E2E commit barrier and the after-commit publication; the seal store (`./clarifySeal`).
import type {
  TaskActorRole,
  TaskQuestionRoleKind,
  TaskQuestionSourceKind,
} from '@agent-workflow/shared'
import type {
  NodeRunCheckpointSnapshot,
  NodeRunDispatchFacts,
} from '@/modules/task-execution/public/queries'
import type { TaskExecutionPermits } from '@/modules/task-execution/public/participants'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import type {
  ClarifyDispatchEntryState,
  ClarifyDispatchResult,
} from '../../domain/clarifyDispatchMerge'
import type { ClarifyDecisionDependencies } from './clarifyDecision'
import type { ClarifySealStore } from './clarifySeal'
import type { NodeRunWorkspaceRollbackScope } from './nodeRunWorkspaceRollback'
import type { CollaborationMemoryDistillPort } from './taskFeedbackMemoryDistill'

/**
 * The task question columns the rerun ledger rules read of a dispatched entry (`application/clarify/rerunLedger.ts`;
 * a `task_questions` row's columns, structurally).
 */
export type ClarifyLedgerEntryRow = Readonly<{
  originNodeRunId: string
  triggerRunId: string | null
  defaultTargetNodeId: string | null
  overrideTargetNodeId: string | null
  roleKind: TaskQuestionRoleKind
  sourceKind: TaskQuestionSourceKind
}>

/**
 * RFC-311: the run columns the rerun ledger rules consume (the dispatch side's four per-task reads project to this;
 * a new consumed column is registered here first).
 */
export type ClarifyLedgerRunRow = Pick<
  NodeRunDispatchFacts,
  | 'id'
  | 'seq'
  | 'nodeId'
  | 'status'
  | 'iteration'
  | 'parentNodeRunId'
  | 'shardKey'
  | 'startedAt'
  | 'rerunCause'
  | 'supersededByReview'
>

/** The task question columns the designer aggregation reads of a sealed, undispatched, open designer entry. */
export type ClarifyDesignerEntryRow = Readonly<{
  id: string
  originNodeRunId: string
  questionId: string
  defaultTargetNodeId: string | null
  overrideTargetNodeId: string | null
}>

/** The collaboration gate operation columns the committed convergence checks. */
export type ClarifyGateOperationRow = Readonly<{
  id: string
  taskId: string
  gateKind: string
  gateRef: string
  operationKind: string
  state: string
  requestHash: string
  actorUserId: string | null
  expectedTaskRevision: number
  expectedGateRevision: number
  resultGateRevision: number | null
  manifestJson: string
  receiptJson: string | null
}>

/** The automatic dispatch's reads on the root handle: each member is one HEAD statement or call, handed back as is. */
export interface ClarifyAutoDispatchReads {
  /** The quick decision's round (`LIMIT 1`): id, kind and task. */
  findDecisionRound(
    originNodeRunId: string,
  ): PromiseLike<readonly Readonly<{ id: string; kind: 'self' | 'cross'; taskId: string }>[]>
  /** The task's lifecycle revision (task-execution's gate context; empty when the task is gone). */
  taskLifecycleRevisions(
    taskId: string,
  ): Promise<readonly Readonly<{ lifecycleEventRevision: number }>[]>
  /** The dispatched round (`LIMIT 1`) with what the self rollback needs. */
  findDispatchRound(originNodeRunId: string): PromiseLike<
    readonly Readonly<{
      id: string
      kind: 'self' | 'cross'
      taskId: string
      status: 'awaiting_human' | 'answered' | 'canceled' | 'abandoned'
      iteration: number
      questionsJson: string
      askingNodeRunId: string
      intermediaryNodeId: string
    }>[]
  >
  /** The task's worktree and frozen workflow (task-execution's definition context; empty when the task is gone). */
  taskDefinitions(
    taskId: string,
  ): Promise<readonly Readonly<{ worktreePath: string; workflowSnapshot: string }>[]>
  /** The question ids of the origin's entries that carry a `sealed_at` stamp. */
  sealedQuestionIds(originNodeRunId: string): Promise<Set<string>>
  /** The round's sealed, undispatched, open self / questioner entries. */
  askerEntries(originNodeRunId: string): PromiseLike<
    readonly Readonly<{
      id: string
      questionId: string
      stagedAt: number | null
      stagedBy: string | null
    }>[]
  >
  /** The question ids of the round's undispatched designer entries. */
  undispatchedDesignerQuestions(
    originNodeRunId: string,
  ): PromiseLike<readonly Readonly<{ questionId: string }>[]>
  /** The asking run with its checkpoints (null when it is gone). */
  readRunWithCheckpoints(nodeRunId: string): Promise<NodeRunCheckpointSnapshot | null>
  /** Which of the entries a concurrent dispatch has already stamped (read under lock B). */
  claimedEntries(entryIds: readonly string[]): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** The task's runs (task-execution's node-run facts). */
  listTaskRuns(taskId: string): Promise<readonly ClarifyLedgerRunRow[]>
  /** The runs among `runIds` with an output, as rows of their ids. */
  runsWithOutput(runIds: readonly string[]): Promise<readonly Readonly<{ id: string }>[]>
  /** The task's dispatched self / questioner / designer entries. */
  dispatchedLedgerEntries(taskId: string): PromiseLike<readonly ClarifyLedgerEntryRow[]>
  /** The asking shard of the rounds of the given origins. */
  roundShards(
    origins: readonly string[],
  ): PromiseLike<readonly Readonly<{ origin: string; shard: string | null }>[]>
  /** The targets of the round's sealed, undispatched, open designer entries. */
  roundDesignerTargets(
    originNodeRunId: string,
  ): PromiseLike<
    readonly Readonly<{ defaultTargetNodeId: string | null; overrideTargetNodeId: string | null }>[]
  >
  /** The task's sealed, undispatched, open designer entries (whole rows). */
  undispatchedDesignerEntries(taskId: string): PromiseLike<readonly ClarifyDesignerEntryRow[]>
  /** The task's undispatched self / questioner entries' (origin, question) keys. */
  undispatchedAskerKeys(
    taskId: string,
  ): PromiseLike<readonly Readonly<{ originNodeRunId: string; questionId: string }>[]>
  /** The collaboration gate operation (`LIMIT 1`, whole row). */
  findOperation(operationId: string): PromiseLike<readonly ClarifyGateOperationRow[]>
  /** One sealed, open, undispatched entry of the origin (`LIMIT 1`). */
  pendingSealedEntry(
    taskId: string,
    originNodeRunId: string,
  ): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** The round's kind and status (`LIMIT 1`). */
  roundState(roundId: string): PromiseLike<
    readonly Readonly<{
      kind: 'self' | 'cross'
      status: 'awaiting_human' | 'answered' | 'canceled' | 'abandoned'
    }>[]
  >
  /** The operation's committed question dispatch events (the platform's by-operation read). */
  questionDispatchEventPayloads(
    operationId: string,
  ): PromiseLike<readonly { readonly payloadJson: string }[]>
  /** The dispatch facts of the given task questions. */
  dispatchEntryStates(ids: readonly string[]): PromiseLike<readonly ClarifyDispatchEntryState[]>
}

/** Audit-only actor of a question dispatch (never enters a prompt, RFC-099). */
export type ClarifyDispatchActor = Readonly<{ userId: string; role: TaskActorRole }>

/** RFC-341 — lets a post-decision dispatch join the immutable decision event group. */
export type ClarifyDispatchEventIdentity = Readonly<{
  operationRef: string
  eventGroupOrdinal: number
}>

/** Everything the automatic dispatch takes from persistence, task-execution, memory and the event pump. */
export interface ClarifyAutoDispatchDependencies {
  readonly reads: ClarifyAutoDispatchReads
  /** The answer seal the whole-round finalize runs. */
  readonly seal: ClarifySealStore
  /** Lock A (`getTaskWriteSem`) and lock B (`getTaskQuestionWriteSem`). */
  readonly permits: TaskExecutionPermits
  /** The task's node-run workspace rollback scope (null when the task has no workspace record). */
  loadWorkspaceRollback(taskId: string): Promise<NodeRunWorkspaceRollbackScope | null>
  /** The board's question dispatch (it takes lock B itself; callers must not hold it). What cannot go yet, since its node is
   *  at work or still owes a run to an earlier question, waits in the queue and is sent by itself later: `deferred`. In a
   *  workgroup whose members take turns nothing is sent by itself: there it is refused. */
  dispatchTaskQuestions(
    taskId: string,
    entryIds: string[],
    actor: ClarifyDispatchActor,
    committedEventIdentity?: ClarifyDispatchEventIdentity,
  ): Promise<ClarifyDispatchResult>
  /** The deferred redispatch: selection and dispatch in one lock-B holding. */
  dispatchDeferredTaskQuestions(
    taskId: string,
    actor: ClarifyDispatchActor,
    opts?: {
      clearMarkersOn?: (conflictCode: string) => boolean
      atWork?: ReadonlySet<string>
    },
  ): Promise<ClarifyDispatchResult>
  /** RFC-693: the quick decision's reads and session opener (its replay and preparation are application's). */
  readonly decision: ClarifyDecisionDependencies
  readonly memoryDistillEnqueuer: CollaborationMemoryDistillPort
  /** RFC-333 T11 compiled-E2E barrier (inert in production builds). */
  waitAtHumanGateDecisionCommitBarrier(input: {
    readonly kind: 'clarify'
    readonly taskId: string
    readonly operationId: string
  }): Promise<void>
  /** Hands committed events to the after-commit pump of the database the decision committed on. */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
}

/** What the scheduler sends on by itself: the questions that were held back, and those that were left behind. And what it
 *  cannot send on. */
export interface ClarifyDeferredDispatchDependencies extends Pick<
  ClarifyAutoDispatchDependencies,
  'dispatchDeferredTaskQuestions'
> {
  /** Leaves what is in the queue to a person. Returns how many questions that were. */
  handBackDeferredTaskQuestions(taskId: string): Promise<number>
  /** The runs that these nodes owe to what they were sent, when nothing runs in front of them any more. */
  dispatchTaskQuestionsLeftBehind(
    taskId: string,
    actor: ClarifyDispatchActor,
    nodeIds: ReadonlySet<string>,
  ): Promise<ClarifyDispatchResult>
}
