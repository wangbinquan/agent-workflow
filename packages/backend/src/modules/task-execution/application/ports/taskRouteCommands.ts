// RFC-681 (RFC-294 S15 batch 4a) — the ports of the task route commands (node retry, workflow sync with its gates and
// preview, the continuation safety they share, the manual-execution gate and the visible-workflow read). The use cases
// live in `application/taskRoutes/`; everything they need from persistence, the workspace and the event pump is here,
// implemented in `infrastructure/taskRouteCommandSession.ts`:
//   · the transaction runner — the four transactions of HEAD 68a8a1b0's `taskRouteOperations.ts` on its three
//     primitives (the retry's snapshot read, the serializable admissions of retry and sync, the retry's aggregate mint
//     write), each opened with the session below, whose members are one HEAD statement each;
//   · the reads outside those transactions, on the root handle (the inheritance read of the retry mint included: on
//     PostgreSQL it stays outside the mint transaction, as in HEAD);
//   · the continuation's workspace effects (the `git cat-file` baseline check, the process-tree kill, the worktree
//     reset) and the after-commit publication of committed events.
import type { Task, TaskStatus } from '@agent-workflow/shared'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import type { WorkspaceRef } from '@/modules/source-control/public/types'
import type { RollbackOutcome } from '../../domain/nodeRunRollbackOutcome'
import type {
  TaskLifecycleTransitionedPayloadV1,
  TaskNodeChangeV1,
  TaskNodeStatusesTransitionedPayloadV1,
} from '../../domain/taskLifecycleCommittedEvent'
import type { TaskDefinitionSubject } from '../../domain/taskSubject'
import type { Actor } from './actor'
import type { AgentLaunchResourceOperations } from './agentLaunchResourceOperations'
import type { NodeRunMintInput } from './nodeRunLifecyclePersistence'
import type { NodeRunCheckpointSnapshot } from './nodeRunQueries'
import type { RunSelectionReader } from './runSelection'
import type { TaskHistoryExecutableSession } from './taskResume'
import type { RepositoryPreparationRetryCommand } from './taskAutoResumeCommand'
import type { TaskCommandContext } from './taskCommandContext'
import type { TaskDefinitionWritePort } from './taskDefinitionWrite'
import type { TaskExecutionPersistence } from './taskExecutionPersistence'
import type { TaskExecutionResourceAuthority } from './taskExecutionResourceSnapshots'
import type { ActiveTaskExecutionParticipant } from './taskExecutionRuntimeParticipants'
import type { WorkflowSyncPreviewReads } from './workflowSyncPreviewReads'

/** The task row the commands read: the columns of the task read projection they use. */
export interface TaskRouteTaskRow extends TaskDefinitionSubject {
  readonly id: string
  readonly status: TaskStatus
  readonly lifecycleEventRevision: number
  readonly errorSummary: string | null
  readonly workflowId: string
  readonly workflowSnapshot: string
  readonly triggerContextJson: string | null
  readonly worktreePath: string
  readonly sourceTerminationFence: 'closed' | 'merged' | null
  readonly parentTaskId: string | null
  readonly parentNodeRunId: string | null
  readonly workgroupLaunchConfigJson: string | null
}

/** The identity a task-route committed event carries (the lifecycle event helper's identity, structurally). */
export interface TaskRouteEventIdentity {
  readonly operationRef: string
  readonly eventGroupId?: string
  readonly eventGroupOrdinal?: number
  readonly correlationRef?: string | null
  readonly causationRef?: string | null
}

/** A `task.lifecycle-transitioned.v1` event a command appends in its transaction. */
export interface TaskRouteLifecycleTransitionEvent {
  readonly taskId: string
  readonly lifecycleRevision: number
  readonly previousStatus: TaskStatus
  readonly status: TaskStatus
  readonly errorSummary: string | null
  readonly occurredAt: number
  readonly identity?: Partial<TaskRouteEventIdentity>
  readonly continuationHandoff?: TaskLifecycleTransitionedPayloadV1['continuationHandoff']
}

/** A `task.node-statuses-transitioned.v1` event a command appends in its transaction. */
export interface TaskRouteNodeStatusesEvent {
  readonly taskId: string
  readonly reason?: TaskNodeStatusesTransitionedPayloadV1['reason']
  readonly nodeChanges: readonly TaskNodeChangeV1[]
  readonly occurredAt: number
  readonly identity: TaskRouteEventIdentity
}

/**
 * The task route commands' statements inside one of their transactions: each member is one statement (or one call of a
 * participant) of HEAD's transaction callbacks, verbatim; the use case decides which run and what they write. Reads
 * hand back the pending query itself (it runs when awaited). RFC-694: the history executable check's statements are the
 * shared fragment (`TaskHistoryExecutableSession`); the check is `application/taskHistoryExecutable.ts`.
 */
export interface TaskRouteCommandSession extends TaskHistoryExecutableSession {
  /** The requested run under the task (`LIMIT 1`); empty when it is not there. */
  findTaskRun(taskId: string, nodeRunId: string): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** Every executable run of the task with its checkpoints. */
  listRunsWithCheckpoints(taskId: string): Promise<readonly NodeRunCheckpointSnapshot[]>
  /** The retry admission CAS to `interrupted` (status, revision and no source-termination fence); the new revision. */
  interruptForRetry(
    input: Readonly<{
      taskId: string
      expectedStatus: TaskStatus
      expectedLifecycleRevision: number
      now: number
    }>,
  ): PromiseLike<readonly Readonly<{ revision: number }>[]>
  appendLifecycleTransition(
    input: TaskRouteLifecycleTransitionEvent,
  ): Promise<CommittedEventRef | null>
  lockTaskAggregate(taskId: string): Promise<void>
  mintNodeRun(input: NodeRunMintInput): Promise<string>
  appendNodeStatuses(input: TaskRouteNodeStatusesEvent): Promise<CommittedEventRef | null>
  /** The sync's definition write (the task definition participant); null when the task moved. */
  syncDefinition(
    input: Parameters<TaskDefinitionWritePort['syncWorkflow']>[0],
  ): Promise<number | null>
}

/**
 * Opens the task route commands' transactions, each with its session: the retry's snapshot read, a serializable
 * admission (replayed whole on PostgreSQL) and the retry's aggregate-root mint write. A throw in the body rolls back.
 */
export interface TaskRouteCommandTransactions {
  snapshotRead<T>(body: (session: TaskRouteCommandSession) => Promise<T>): Promise<T>
  serializable<T>(body: (session: TaskRouteCommandSession) => Promise<T>): Promise<T>
  aggregateWrite<T>(body: (session: TaskRouteCommandSession) => Promise<T>): Promise<T>
}

/** A workflow's catalog identity as the manual-execution gate reads it; null when the workflow is gone. */
export type TaskRouteWorkflowIdentity = Readonly<{ builtin: boolean; version: number }> | null

/** The commands' reads outside their transactions, on the root handle. */
export interface TaskRouteCommandReads {
  /** The task detail projection (null when the task is gone). */
  loadTask(taskId: string): Promise<Task | null>
  /** The task read row (`LIMIT 1`); empty when the task is gone. */
  findTaskRow(taskId: string): PromiseLike<readonly TaskRouteTaskRow[]>
  /** The workflow's builtin flag and version (null when the workflow is gone or a definition host). */
  workflowIdentity(workflowId: string): Promise<TaskRouteWorkflowIdentity>
  /** The workflow's live version (empty when it is gone), re-read next to the sync admission. */
  workflowVersions(workflowId: string): Promise<readonly Readonly<{ version: number }>[]>
  /** A child task's parent call row status (`LIMIT 1`); empty when the row is gone. */
  callRowStatus(callRowId: string): PromiseLike<readonly Readonly<{ status: string }>[]>
  /** Every executable run of the task with its checkpoints. */
  listRunsWithCheckpoints(taskId: string): Promise<readonly NodeRunCheckpointSnapshot[]>
  /** A run selection reader on the root handle (each call a new reader, as HEAD built one per read). */
  runSelection(): RunSelectionReader
  /** The output port names of the given runs. */
  producedPorts(
    nodeRunIds: readonly string[],
  ): PromiseLike<readonly Readonly<{ nodeRunId: string; portName: string }>[]>
  /** RFC-292: the frozen task's trigger provenance row (`LIMIT 1`; empty when the task is gone). */
  frozenTrigger(taskId: string): PromiseLike<readonly FrozenTaskTriggerRow[]>
  /** The sync preview's reads (RFC-478 port; a new set per preview, as HEAD built one). */
  syncPreviewReads(): WorkflowSyncPreviewReads
}

/** RFC-292: the frozen definition and trigger provenance the trigger preflight reads (a candidate can replace the first two). */
export interface FrozenTaskTriggerRow {
  readonly workflowSnapshot: string
  readonly refClosureJson: string | null
  readonly triggerContextJson: string | null
}

/** The workspace a continuation rolls back: the task's root and mounts, never a database handle. */
export interface TaskRouteRollbackTarget {
  taskId?: string
  worktreePath: WorkspaceRef | ''
  repos: Array<{ worktreePath: WorkspaceRef | ''; mountPath: string }>
}

/** What the live-child kill reports (the platform's stale-run kill outcome). */
export type TaskRouteKillOutcome =
  | 'no-pid'
  | 'not-alive'
  | 'window-expired'
  | 'command-mismatch'
  | 'killed'
  | 'kill-failed'

/** The continuation's workspace effects (outside any transaction). */
export interface TaskRouteContinuationEffects {
  /** The task's rollback target (null when the task is gone). */
  loadRollbackTarget(taskId: string): Promise<TaskRouteRollbackTarget | null>
  /** `git cat-file` the run's pre-snapshot in every mount; touches no worktree. */
  checkRollbackBaseline(
    target: TaskRouteRollbackTarget,
    run: NodeRunCheckpointSnapshot,
  ): Promise<RollbackOutcome>
  /** Group-kill the run's runtime child if it is still ours and alive. */
  killRunProcessTree(run: NodeRunCheckpointSnapshot): Promise<TaskRouteKillOutcome>
  /** Reset the run's worktrees to its pre-snapshot. */
  rollbackRunWorktrees(
    target: TaskRouteRollbackTarget,
    run: NodeRunCheckpointSnapshot,
  ): Promise<RollbackOutcome>
}

/** Everything the task route commands take from persistence, the workspace and the event pump. */
export interface TaskRouteCommandStore {
  readonly transactions: TaskRouteCommandTransactions
  readonly reads: TaskRouteCommandReads
  readonly continuation: TaskRouteContinuationEffects
  /** Hands committed events to the after-commit pump (after the transaction that wrote them). */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
}

/** `syncWorkflow`'s whole dependency surface (RFC-359 AC-1 cut 13: small enough for both composition roots). */
export interface TaskWorkflowSyncDependencies {
  readonly store: TaskRouteCommandStore
  readonly persistence: TaskExecutionPersistence
  readonly activity: ActiveTaskExecutionParticipant
  readonly resourceAuthorityFor: (actor: Actor) => TaskExecutionResourceAuthority
  readonly validateHostWorkflow: AgentLaunchResourceOperations['validateHostWorkflow']
  readonly canViewWorkflow: AgentLaunchResourceOperations['canViewWorkflow']
  readonly readWorkflow: AgentLaunchResourceOperations['readWorkflow']
  /** The resume's workspace gate, asked before the sync's first write (`ChildTaskLifecycleParticipant`). */
  readonly assertResumableWorkspace: (taskId: string) => Promise<void>
  /** RFC-663: the sync's context reaches the resume admission it hands over to. */
  readonly resumeTaskAs: (
    actor: Actor,
    taskId: string,
    context?: TaskCommandContext | null,
  ) => Promise<void>
  readonly now?: () => number
  readonly id?: () => string
}

/** The retry's dependency surface (RFC-359 AC-1 cut 9: the resume and the child cancel are two ports). */
export interface TaskRetryDependencies {
  readonly store: TaskRouteCommandStore
  readonly persistence: TaskExecutionPersistence
  readonly activity: ActiveTaskExecutionParticipant
  readonly repositoryPreparationRetry: RepositoryPreparationRetryCommand
  /** The resume's workspace gate, asked before the retry's first write (`ChildTaskLifecycleParticipant`). */
  readonly assertResumableWorkspace: (taskId: string) => Promise<void>
  /** RFC-663: the retry's context reaches the resume admission it hands over to. */
  readonly resumeTaskAs: (
    actor: Actor,
    taskId: string,
    context?: TaskCommandContext | null,
  ) => Promise<void>
  /** 终态子任务是幂等空操作——实现方按各自的参与者处理，抛 `task-not-cancelable` 即可。 */
  readonly cancelChildTaskForCascade: (
    childTaskId: string,
    parentTaskId: string,
    context?: TaskCommandContext | null,
  ) => Promise<void>
  readonly now?: () => number
  readonly id?: () => string
}
