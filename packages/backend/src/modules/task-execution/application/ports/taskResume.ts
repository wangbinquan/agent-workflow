// RFC-694 (RFC-294 S15 batch 9) — the ports of the task resume (`application/taskResume.ts`), the repository preparation
// retry (`application/repositoryPreparationRetry.ts`) and the task history executable check
// (`application/taskHistoryExecutable.ts`), moved from `infrastructure/childTaskLifecycleParticipant.ts`, the deleted
// `infrastructure/repositoryPreparationRetryCommand.ts` and `infrastructure/taskRecoveryOperations.ts` (HEAD c5d064a).
// Everything they take from persistence, the workspace, the runtime and the event pump is here, implemented in
// `infrastructure/taskContinuationStore.ts` (the history fragment in `infrastructure/taskHistoryExecutableSession.ts`):
//   · one runner for both use cases — the serializable admission (and the drive's intent read) on HEAD's
//     `withSerializableTaskExecution` (PostgreSQL replays the whole callback on 40001 / 40P01, SQLite replays BUSY at most
//     three times) and the resume's snapshot read of its rollback targets, each opened with its session, whose members
//     are one HEAD statement (or one write protocol / participant call) each;
//   · the reads on the root handle, the resume's workspace and process effects (built with the resume's own logger) and
//     the after-commit publication on the root handle.
import type { TaskStatus } from '@agent-workflow/shared'
import type { WorkspacePresenceQueries } from '@/modules/source-control/public/queries'
import type { WorkspaceRef } from '@/modules/source-control/public/types'
import type {
  HistoryRestrictionDecision,
  HistoryRestrictionRequest,
} from '@/platform/contracts/historyRestriction'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import type { TaskExecutionIntentState } from '../../domain/executionIntent'
import type { RepositoryPreparationRetrySourceRow } from '../../domain/repositoryPreparationRetry'
import type { TaskDriveProfile } from '../drive/taskDriveCoordinatorFactory'
import type { TaskDriveCoordinator } from '../drive/taskDriveTypes'
import type { NodeRunMintGeneration } from '../nodeRunMintIdentity'
import type { NodeRunCheckpointSnapshot } from './nodeRunQueries'
import type { RunHistoryRef, RunSelectionReader } from './runSelection'
import type { RuntimeSessionLeaseOperations } from './runtimeSessionLeaseOperations'
import type {
  SubmitTaskContinuationInput,
  SubmittedTaskExecutionIntent,
} from './taskExecutionIntentPersistence'
import type { TaskExecutionPersistence } from './taskExecutionPersistence'
import type { ActiveTaskExecutionParticipant } from './taskExecutionRuntimeParticipants'
import type { TaskExecutionTopologyLogger } from './taskExecutionTopology'
import type { TaskRollbackTargetSnapshot } from './taskRollbackQueries'
import type { TaskRouteContinuationEffects } from './taskRouteCommands'

// ---------------------------------------------------------------- the history executable check

/**
 * The task history executable check's statements on a transaction (HEAD's `assertTaskHistoryExecutableInTx`, one call
 * each; composed into the continuation admission session below and into RFC-681's task route command session). Reads
 * hand back the pending query itself (it runs when awaited).
 */
export interface TaskHistoryExecutableSession {
  /** Whether the session was opened with a history restriction provider (HEAD refused a missing one before reading). */
  historyRestrictionsBound(): boolean
  /** H1: the task's selected runs (no `ORDER BY`: the read's own order). */
  listSelectedRunIds(taskId: string): PromiseLike<readonly Readonly<{ id: string | null }>[]>
  /** H2: the runs holding the task's native runtime session leases (no `ORDER BY`). */
  listLeasedRunIds(taskId: string): PromiseLike<readonly Readonly<{ id: string | null }>[]>
  /** H3: the task's whole run family history (the run selection reader on this transaction). */
  taskRunHistory(taskId: string): Promise<readonly RunHistoryRef[]>
  /** H4: the history restriction provider's check on this transaction. */
  checkHistoryRestrictions(request: HistoryRestrictionRequest): Promise<HistoryRestrictionDecision>
  /** H5: the record mode of a batch of the task's runs (at most 400 ids; no `ORDER BY`). */
  listRunRecordModes(
    taskId: string,
    nodeRunIds: readonly string[],
  ): PromiseLike<readonly Readonly<{ id: string; recordMode: string }>[]>
}

// ---------------------------------------------------------------- the continuation admission (resume and retry)

/** The resume intent row the drive (and, at HEAD, the durable command) read back (every column; these are used). */
export interface TaskResumeIntentRow {
  readonly taskId: string
  readonly kind: string
  readonly state: TaskExecutionIntentState
  readonly payloadJson: string
}

/** A task status compare-and-set to `pending`: the status and lifecycle revision the use case read. */
export interface TaskContinuationStatusWrite {
  readonly taskId: string
  readonly expectedStatus: TaskStatus
  readonly expectedLifecycleRevision: number
}

/** The identity a continuation's committed event carries (the lifecycle event helper's identity, structurally). */
export interface TaskContinuationEventIdentity {
  readonly operationRef?: string
  readonly eventGroupId?: string
  readonly eventGroupOrdinal?: number
  readonly correlationRef?: string | null
  readonly causationRef?: string | null
}

/** The `task.lifecycle-transitioned.v1` event an admission appends in its transaction. */
export interface TaskContinuationLifecycleTransitionEvent {
  readonly taskId: string
  readonly lifecycleRevision: number
  readonly previousStatus: TaskStatus
  readonly status: TaskStatus
  readonly errorSummary: string | null
  readonly occurredAt: number
  readonly identity?: TaskContinuationEventIdentity
}

/**
 * The resume's and the repository preparation retry's statements inside their serializable admission (and the resume
 * drive's intent read): each member is one statement (or one write protocol call) of HEAD's callbacks, verbatim; the use
 * cases decide. The two compare-and-set writes are two members (the retry's carries the unbound-workspace predicate).
 */
export interface TaskContinuationAdmissionSession extends TaskHistoryExecutableSession {
  /** The intent row by id (`LIMIT 1`); empty when it is not there. */
  findIntent(intentId: string): PromiseLike<readonly TaskResumeIntentRow[]>
  /** The ownerless fence (it refuses a claimed owner itself, `task-execution-stale-owner`). */
  assertOwnerless(taskId: string): Promise<void>
  /** The task aggregate root lock. */
  lockTaskAggregate(taskId: string): Promise<void>
  /** Open (or replay) the operation generation (the generation protocol; it draws its own clock). */
  openOperationGeneration(
    taskId: string,
    request: Extract<NodeRunMintGeneration, { readonly kind: 'operation' }>,
  ): Promise<number>
  /** The resume's CAS to `pending` (status, revision, no prune / pruned / source fence); the new revision. */
  admitResume(
    input: TaskContinuationStatusWrite,
  ): PromiseLike<readonly Readonly<{ lifecycleEventRevision: number }>[]>
  /** The retry's CAS to `pending` (the resume's predicate plus an unbound workspace); the new revision. */
  admitRepositoryPreparationRetry(
    input: TaskContinuationStatusWrite,
  ): PromiseLike<readonly Readonly<{ revision: number }>[]>
  /** Submit the continuation intent (the continuation admission protocol; it advances the operation generation). */
  submitContinuation(input: SubmitTaskContinuationInput): Promise<SubmittedTaskExecutionIntent>
  /** Append the lifecycle transition's committed event. */
  appendLifecycleTransition(
    input: TaskContinuationLifecycleTransitionEvent,
  ): Promise<CommittedEventRef | null>
}

/** The resume's rollback snapshot read: the runs with their checkpoints and a run selection reader, on one snapshot. */
export interface TaskResumeSnapshotSession {
  listRunsWithCheckpoints(taskId: string): Promise<readonly NodeRunCheckpointSnapshot[]>
  /** A run selection reader on the snapshot (a new reader per call, as HEAD built one). */
  runSelection(): RunSelectionReader
}

/**
 * Opens the continuation transactions with their sessions: the serializable admission (replayed whole on PostgreSQL;
 * SQLite replays a busy writer) and the resume's snapshot read. A throw in the body rolls back.
 */
export interface TaskContinuationTransactions {
  serializable<T>(body: (session: TaskContinuationAdmissionSession) => Promise<T>): Promise<T>
  snapshotRead<T>(body: (session: TaskResumeSnapshotSession) => Promise<T>): Promise<T>
}

// ---------------------------------------------------------------- the resume

/** The task row the resume reads (R1). */
export interface TaskResumeTaskRow {
  readonly id: string
  readonly status: string
  readonly lifecycleEventRevision: number
  readonly parentTaskId: string | null
  readonly parentNodeRunId: string | null
  readonly workflowSnapshot: string
  readonly refClosureJson: string | null
  readonly triggerContextJson: string | null
  /** RFC-726: branded where the row is read, in its stored spelling (`''` is unbound). */
  readonly worktreePath: WorkspaceRef | ''
  readonly workspacePruningAt: number | null
  readonly workspacePrunedAt: number | null
  readonly sourceTerminationFence: 'closed' | 'merged' | null
}

/** The resume's reads on the root handle. */
export interface TaskResumeReads {
  /** R1: the task (`LIMIT 1`); empty when it is gone. */
  findTask(taskId: string): PromiseLike<readonly TaskResumeTaskRow[]>
  /** R2: a child task's parent call row status (`LIMIT 1`); empty when the row is gone. */
  callRowStatus(nodeRunId: string): PromiseLike<readonly Readonly<{ status: string }>[]>
  /** R3: one repository preparation run of the task (`LIMIT 1`); empty when there is none. */
  findRepositoryPreparationRun(taskId: string): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** R4: the task's rollback target snapshot (its root and mounts); null when the task is gone. */
  rollbackTargetSnapshot(taskId: string): Promise<TaskRollbackTargetSnapshot | null>
  /** R6: the runs holding the task's native runtime session leases (no `ORDER BY`). */
  listHeldLeaseRuns(taskId: string): PromiseLike<readonly Readonly<{ nodeRunId: string | null }>[]>
}

/**
 * The resume's workspace and process effects (outside any transaction): R5 the rollback target, the `git cat-file`
 * baseline check, the stale process-tree kill and the worktree reset — RFC-681's continuation effects' shape, built with
 * the resume's own logger.
 */
export type TaskResumeEffects = TaskRouteContinuationEffects

/** The workspace presence probe the admission asks (a real filesystem check; source-control's presence queries). */
/** RFC-726: source-control's presence query itself (a re-declared `string` port would accept an unbranded path). */
export type TaskResumeWorkspacePresence = Pick<WorkspacePresenceQueries, 'exists'>

/** The resume's whole dependency surface (built lazily by `createTaskResumeDependencies`). */
export interface TaskResumeDependencies {
  readonly reads: TaskResumeReads
  readonly transactions: TaskContinuationTransactions
  readonly effects: TaskResumeEffects
  readonly activity: ActiveTaskExecutionParticipant
  readonly workspacePresence: TaskResumeWorkspacePresence
  readonly persistence: Pick<
    TaskExecutionPersistence,
    'runtimeLifecycle' | 'recoveryAdministration'
  >
  readonly runtimeSessionLeases: Pick<RuntimeSessionLeaseOperations, 'repairAfterOrphanReap'>
  readonly log: TaskExecutionTopologyLogger
  readonly coordinatorFactory: Readonly<{
    coordinatorFor(profile: TaskDriveProfile): TaskDriveCoordinator
  }>
  /** Hands committed events to the after-commit pump on the root handle (after the transaction that wrote them). */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
}

/** The admitted resume: its task, intent and the intent's state when admission returned. */
export interface PreparedTaskResume {
  readonly taskId: string
  readonly intentId: string
  readonly state: TaskExecutionIntentState
}

// ---------------------------------------------------------------- the repository preparation retry

/** The task row the retry reads (every column it selects at HEAD). */
export interface RepositoryPreparationRetryTaskRow extends RepositoryPreparationRetrySourceRow {
  readonly subjectKind: string
  readonly sourceId: string
  readonly sourceName: string | null
  readonly status: string
  readonly finishedAt: number | null
  readonly errorSummary: string | null
  readonly errorMessage: string | null
  readonly failedNodeId: string | null
  readonly repoUrl: string | null
  readonly cachedRepoId: string | null
  readonly baseBranch: string
  readonly repoGroupId: string | null
  readonly repoGroupName: string | null
  readonly spaceKind: string
  readonly worktreePath: string
  readonly lifecycleEventRevision: number
  readonly workspacePruningAt: number | null
  readonly workspacePrunedAt: number | null
  readonly sourceTerminationFence: 'closed' | 'merged' | null
}

/** The latest repository preparation attempt's id, status and retry index. */
export interface RepositoryPreparationAttemptRow {
  readonly id: string
  readonly status: string
  readonly retryIndex: number
}

/** The retry's reads on the root handle. */
export interface RepositoryPreparationRetryReads {
  /** The task (`LIMIT 1`); empty when it is gone. */
  findTask(taskId: string): PromiseLike<readonly RepositoryPreparationRetryTaskRow[]>
  /** The latest preparation attempt by retry index (`retry-desc`, `LIMIT 1`); empty when there is none. */
  latestAttempt(taskId: string): Promise<readonly RepositoryPreparationAttemptRow[]>
}

/** Everything the retry takes from persistence and the event pump (bound to one root handle). */
export interface RepositoryPreparationRetryStore {
  readonly reads: RepositoryPreparationRetryReads
  readonly transactions: TaskContinuationTransactions
  /** Hands committed events to the after-commit pump on the root handle (after the transaction that wrote them). */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
}

/** The retry's whole dependency surface (HEAD's, with the store in place of the handle). */
export interface RepositoryPreparationRetryDependencies {
  readonly store: RepositoryPreparationRetryStore
  readonly coordinator: TaskDriveCoordinator
  readonly isTaskActive: (taskId: string) => boolean
  readonly awaitTaskSettled: (taskId: string) => Promise<void>
  readonly id?: () => string
  readonly now?: () => number
}
