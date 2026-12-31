// RFC-695 (RFC-294 S15 batch 10) — the ports of the child task launch (`application/launch/childTaskLaunch.ts`) and the
// fusion engine task operations (`application/launch/fusionEngineTasks.ts`), moved from
// `infrastructure/childExecutionLaunchOperations.ts`, `infrastructure/fusionEngineTaskOperations.ts` and
// `infrastructure/fusionWorkspaceLaunch.ts` (HEAD 1ac7db6). Everything the two launches take from persistence and the
// event pump is here, implemented in `infrastructure/taskLaunchStore.ts`:
//   · one serializable runner, shared by both launches, which forwards inline to HEAD's primitive
//     (`withSerializableTaskExecution`: PostgreSQL SERIALIZABLE replays the whole callback on 40001 / 40P01, SQLite runs
//     it under BEGIN IMMEDIATE) and opens the session on its transaction;
//   · the session: thirteen members, each one call of HEAD's transaction callbacks (a statement, a write protocol or a
//     participant bound to the transaction); the fusion launch uses five of them;
//   · the fusion's reads on the root handle (its workflow document and member check before the transaction, the task
//     row behind `load`, `collect`, `release` and the failure probe);
//   · the after-commit publication of committed events on the root handle.
import type { WorkspaceRef } from '@/modules/source-control/public/types'
import type { TaskCatalogVisibility, TaskLaunchOrigin, TaskStatus } from '@agent-workflow/shared'
import type {
  WorkflowExecutionDocument,
  WorkflowReferenceSummary,
} from '@/modules/resource-catalog/public/queries'
import type { FusionWorkspaceEffects } from '@/modules/source-control/public/participants'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import type { TaskDriveCoordinatorFactory } from '../drive/taskDriveCoordinatorFactory'
import type { TaskDriveCoordinator } from '../drive/taskDriveTypes'
import type { TaskCancellationCommand } from './taskCancellationCommand'
import type { TaskCreationInput, TaskCreationReceipt } from '../../domain/taskCreation'
import type { TaskMemberRow } from './taskMemberAdmission'
import type { WorkgroupRouteLaunchResources } from './taskRouteLaunch'

/** One link of the parent chain the child launch walks (`tasks.id`, `tasks.parent_task_id`). */
export interface TaskLaunchAncestorLink {
  readonly id: string
  readonly parentTaskId: string | null
}

/** The parent task row the child launch reads after locking the chain. */
export interface TaskLaunchParentRow {
  readonly id: string
  readonly status: TaskStatus
  readonly ownerUserId: string | null
  readonly launchOrigin: TaskLaunchOrigin
  readonly catalogVisibility: TaskCatalogVisibility
  readonly executionPurpose?: 'production' | 'check-trial' | 'evaluation'
  readonly rootTaskId: string | null
  readonly executionLineageId: string | null
  readonly lineageSlotPathJson: string | null
  readonly invocationDepth: number
  readonly triggerContextJson: string | null
  readonly sourceTerminationBinding: string | null
  readonly sourceTerminationLaunchRev: number | null
  readonly sourceTerminationFence: 'closed' | 'merged' | null
  readonly sourceTerminationEffectRev: number | null
  readonly gitUserName: string | null
  readonly gitUserEmail: string | null
  readonly repoGroupId: string | null
  readonly repoGroupName: string | null
}

/** The parent call row the child launch reads after the parent task. */
export interface TaskLaunchParentRunRow {
  readonly taskId: string
  readonly status: string
  readonly childTaskId: string | null
  readonly continuationSlotKey: string | null
  readonly lineageSlotPathJson: string | null
  readonly operationGeneration: number
}

/** The hand-off of a workspace the caller already holds (the call node's iso, the fusion job's work tree). */
export interface TaskLaunchTransferredWorkspace {
  readonly kind: 'call' | 'fusion'
  readonly taskId: string
  readonly worktreePath: string
  readonly baseCommit: string | null
  readonly ownerRef: string
}

/** The launch intent row both launches insert (`task_execution_intents`). */
export interface TaskLaunchIntentRow {
  readonly id: string
  readonly taskId: string
  readonly kind: 'launch'
  readonly state: 'pending'
  readonly source: 'internal'
  readonly requestHash: string
  readonly payloadJson: string
  readonly executionLineageId: string
  readonly continuationSlotKey: string
  readonly slotPathJson: string
  readonly operationGeneration: number
  readonly expectedTaskRevision: number
  readonly createdAt: number
  readonly updatedAt: number
}

/** The workgroup gate a child workgroup task starts from (`workgroup_task_state`). */
export interface TaskLaunchWorkgroupGate {
  readonly gateStatus: 'idle'
  readonly dwStateJson: string | null
  readonly updatedAt: number
}

/** The `task.created.v1` event both launches append in their transaction. */
export interface TaskLaunchCreatedEvent {
  readonly taskId: string
  readonly status: 'pending' | 'failed'
  readonly errorSummary: string | null
  readonly occurredAt: number
}

/**
 * The launches' calls inside their serializable transaction: each member is one call of HEAD's transaction callbacks,
 * verbatim, on the transaction; the use cases decide. Reads hand back the pending query itself (it runs when awaited).
 */
export interface TaskLaunchSession {
  /** S1: one link of the parent chain (`LIMIT 1`; empty when the row is gone). */
  ancestorLink(taskId: string): PromiseLike<readonly TaskLaunchAncestorLink[]>
  /** S2: lock the aggregate roots of the given tasks (deduplicated and sorted by the lock protocol). */
  lockTaskAggregateRoots(taskIds: readonly string[]): Promise<void>
  /** S3: the parent task row (`LIMIT 1`). */
  parent(taskId: string): PromiseLike<readonly TaskLaunchParentRow[]>
  /** S4: the parent call row (`LIMIT 1`). */
  parentRun(nodeRunId: string): PromiseLike<readonly TaskLaunchParentRunRow[]>
  /** S5: Resource Catalog's workflow summaries on the transaction (the child's workflow anchor). */
  workflowAnchors(workflowIds: readonly string[]): Promise<readonly WorkflowReferenceSummary[]>
  /** S6: identity-access's active users among the given ones, on the transaction. */
  activeUserIds(userIds: readonly string[]): Promise<readonly string[]>
  /** S7: admit the transferred workspace (the workspace preparation journal's hand-off; it refuses a moved plan). */
  admitTransferredWorkspace(artifact: TaskLaunchTransferredWorkspace): Promise<unknown>
  /** S8: the task creation participant's `create`. */
  createTask(input: TaskCreationInput): Promise<TaskCreationReceipt>
  /** S9: collaboration's member rows, in the transaction. */
  seedMembers(rows: readonly TaskMemberRow[]): Promise<void>
  /**
   * S10: insert the launch intent. The single-insert terminal's own result: SQLite runs the insert at the call and
   * answers synchronously, PostgreSQL answers a promise (the use case awaits either, as HEAD did).
   */
  insertLaunchIntent(row: TaskLaunchIntentRow): unknown
  /** S11: reset the new workgroup task's gate. */
  resetWorkgroupGate(taskId: string, gate: TaskLaunchWorkgroupGate): PromiseLike<unknown>
  /** S12: move an ancestor's `branch_started_at` forward to `occurredAt` (never back). */
  advanceBranchStartedAt(taskId: string, occurredAt: number): PromiseLike<unknown>
  /** S13: append the task's `task.created.v1`. */
  appendTaskCreated(input: TaskLaunchCreatedEvent): Promise<CommittedEventRef | null>
}

/** Opens a launch's serializable transaction with its session (a throw in the body rolls back). */
export interface TaskLaunchTransactions {
  serializable<T>(body: (session: TaskLaunchSession) => Promise<T>): Promise<T>
}

/** The fusion task row (`tasks`, with the workspace columns). */
export interface FusionLaunchTaskRow {
  readonly status: TaskStatus
  readonly errorSummary: string | null
  /** RFC-726: branded by the row mapper, in its stored spelling (the fusion port reads it back as a string). */
  readonly worktreePath: WorkspaceRef | ''
  readonly baseCommit: string | null
}

/** The fusion's reads on the root handle. */
export interface FusionLaunchReads {
  /** R1: Resource Catalog's workflow documents (the fusion workflow's stored document). */
  workflowDocuments(workflowIds: readonly string[]): Promise<readonly WorkflowExecutionDocument[]>
  /** R2: identity-access's active users among the given ones. */
  activeUserIds(userIds: readonly string[]): Promise<readonly string[]>
  /** R3: the fusion task's row (`LIMIT 1`; empty when the task is gone). */
  task(taskId: string): PromiseLike<readonly FusionLaunchTaskRow[]>
}

/** The workgroup resources the child workgroup launch checks (the route launch's, without the visible-row read). */
export type ChildWorkgroupLaunchResources = Pick<
  WorkgroupRouteLaunchResources,
  'loadExistingAgentIds' | 'integrity'
>

/** The child launch's whole dependency surface (built by `createChildExecutionLaunchDependencies`). */
export interface ChildExecutionLaunchDependencies {
  readonly transactions: TaskLaunchTransactions
  /** RFC-386: the session factory owns the provider lifecycle and live configuration. */
  readonly coordinatorFactory: TaskDriveCoordinatorFactory
  readonly workgroup: ChildWorkgroupLaunchResources
  /** Hands committed events to the after-commit pump on the root handle. */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
  /** Test seams for the intent id and the launch clock (production: `ulid` and `Date.now`). */
  readonly id?: () => string
  readonly now?: () => number
}

/** The fusion engine task operations' whole dependency surface (built by `createFusionEngineTaskDependencies`). */
export interface FusionEngineTaskDependencies {
  readonly reads: FusionLaunchReads
  readonly transactions: TaskLaunchTransactions
  readonly coordinator: TaskDriveCoordinator
  readonly cancellation: TaskCancellationCommand
  readonly workspaces: FusionWorkspaceEffects
  /** Hands committed events to the after-commit pump on the root handle. */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
}
