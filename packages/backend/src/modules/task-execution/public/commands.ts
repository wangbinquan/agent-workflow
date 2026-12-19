import type {
  NodeRunEventsResponse,
  RepairOptionsResponse,
  RepairResponse,
  ReplaceReviewNodeReviewersBody,
  ReviewNodeReviewerConfig,
  StartTask,
  TaskDiff,
  TaskListItem,
  TaskMembers,
  TaskNodeRuns,
  TaskSummary,
  UpdateTaskMembersBody,
  WorkflowSyncPreview,
} from '@agent-workflow/shared'
import type {
  NodeRunPromptOperations,
  TaskArchivedEventsReader,
  TaskRouteListFilters,
  TaskLifecycleAlertNotices,
  TaskRouteDeleteResult,
} from './types'
import type { ClarifyDirective, Task, TriggerContext } from '@agent-workflow/shared'
import type { AuthenticatedAuthoritySnapshot } from '@/modules/identity-access/public/participants'

import { parkPreparedHumanGate as parkPreparedHumanGateInternal } from '../composition/humanGate'
import type { TaskCommandContext } from '../application/ports/taskCommandContext'
import type { SourceTerminationSnapshot } from './types'

/** Frozen root-launch provenance shared by routes, schedules and webhooks. */
export type ExecutionInvoker =
  | Readonly<{ type: 'user'; launchKind: 'direct-json' | 'direct-multipart' }>
  | Readonly<{ type: 'scheduled'; scheduledTaskId: string }>
  | Readonly<{
      type: 'node'
      parentTaskId: string
      parentNodeRunId: string
      invocationDepth: number
    }>
  | Readonly<{
      type: 'event'
      eventSubscriptionId: string
      eventDeliveryId: string
      triggerContext: TriggerContext
      sourceTerminationSnapshot?: SourceTerminationSnapshot
    }>
  | Readonly<{
      type: 'webhook'
      webhookTriggerId: string
      webhookFireId: string
      triggerContext: TriggerContext
      sourceTerminationSnapshot?: SourceTerminationSnapshot
    }>

export type {
  InheritableRunConfig,
  SchedulerDriverPort,
  TaskDriveRequest,
  TaskDriveRuntimeOptions,
  TaskExecutionContextRef,
} from '../application/ports/taskExecutionTopology'
export type {
  TaskExecutionResourceAuthority,
  TaskExecutionResourceBinding,
} from '../application/ports/taskExecutionResourceSnapshots'
/** RFC-395 II-a：状态转移的伴随写（按目标表分组），legacy 生命周期 writer 经此取用。 */
export type { NodeRunLifecycleWrite } from '../application/ports/nodeRunWrites'

// RFC-333 temporary legacy-facing command seam. The service bridge supplies
// the required participant; consumers never reach task-execution internals.
export const parkPreparedHumanGate = parkPreparedHumanGateInternal

export { WORKGROUP_TURN_LEADER_NODE_ID } from '@agent-workflow/shared'

export interface WorkgroupTaskRoomClarifyProjection {
  readonly askingNodeRunIds: readonly string[]
  readonly stopDirectives: readonly Readonly<{
    nodeId: string
    shardKey: string
    directive: ClarifyDirective
  }>[]
}

/**
 * Collaboration-owned half of the workgroup task room's transaction (RFC-678: the room is Task Execution's).
 * Implementations are bound to the room's reserved transaction; Task Execution therefore never reads or mutates
 * clarify/directive tables.
 */
export interface WorkgroupTaskRoomOpenSelfClarifyPark {
  readonly nodeRunId: string
  readonly nodeId: string
  /** The room interprets/requeues the assignment shard (RFC-678). */
  readonly assignmentShardKey: string | null
}

export interface WorkgroupTaskRoomClarifyParticipantInTx {
  loadProjection(taskId: string): Promise<WorkgroupTaskRoomClarifyProjection>
  dismissOpenSelfClarifies(input: {
    readonly taskId: string
    readonly occurredAt: number
  }): Promise<
    Readonly<{
      dismissedSessions: number
      parks: readonly WorkgroupTaskRoomOpenSelfClarifyPark[]
    }>
  >
}

/** Bootstrap must supply one daemon-scoped driver to every command caller. */

/**
 * RFC-724 (RFC-294 W5 step one): finish a workspace-prune claim already attached to a terminal task — the driver release,
 * the `task-workspace-prune-nudge` consumer and the MR terminal control call it after the durable owner is released. A
 * transient claim conflict leaves the tombstone for the next pass; a failed removal keeps the claim for recovery and
 * rejects with `workspace-prune-finalization-failed:<taskId>`.
 */
export interface TaskWorkspaceFinalizationCommand {
  finalizeClaimedWorkspace(taskId: string, now?: number): Promise<void>
}

// RFC-587: the archive maintenance command port is taken by its binding from application/ports (no outside consumer).

// RFC-434: the `/api/tasks` route face, folded in from the former non-exact `public/taskRoutes`.
/** Closed TaskExecution command/query face consumed by `/api/tasks`. */
export interface TaskRouteOperations {
  readonly archivedEvents?: TaskArchivedEventsReader
  readonly nodeRunPrompts: NodeRunPromptOperations
  list(filters: TaskRouteListFilters): Promise<readonly TaskSummary[]>
  listItems(filters: TaskRouteListFilters): Promise<readonly TaskListItem[]>
  get(taskId: string): Promise<Task | null>

  assertVisible(actor: AuthenticatedAuthoritySnapshot, taskId: string): Promise<void>
  requireOperator(actor: AuthenticatedAuthoritySnapshot, taskId: string): Promise<void>
  assertReplayVisible(actor: AuthenticatedAuthoritySnapshot, sourceTaskId: string): Promise<void>

  getMembers(actor: AuthenticatedAuthoritySnapshot, taskId: string): Promise<TaskMembers>
  replaceMembers(
    actor: AuthenticatedAuthoritySnapshot,
    taskId: string,
    body: UpdateTaskMembersBody,
  ): Promise<TaskMembers>

  getReviewers(
    actor: AuthenticatedAuthoritySnapshot,
    taskId: string,
  ): Promise<ReviewNodeReviewerConfig>
  replaceReviewers(
    actor: AuthenticatedAuthoritySnapshot,
    taskId: string,
    body: ReplaceReviewNodeReviewersBody,
  ): Promise<ReviewNodeReviewerConfig>

  // RFC-663: the five task commands carry the operation context their inbound adapter created. `cancel` and `resume`
  // also serve daemon-internal callers (digital employees, hosted recovery), which pass `null`: no inbound request.
  // RFC-722: `delete` and `applyRepair` take it too, required and non-null: their only callers are the routes (MCP's
  // `delete_task` and `repair_alert` dispatch into them), and RFC-663 allows `null` only for a real internal caller —
  // the automatic repair loop runs through the repair operations' private input, where it is `null`.
  launchWorkflow(
    actor: AuthenticatedAuthoritySnapshot,
    task: StartTask,
    context: TaskCommandContext,
  ): Promise<Task>
  launchMultipart(
    request: Request,
    actor: AuthenticatedAuthoritySnapshot,
    context: TaskCommandContext,
  ): Promise<Task>
  cancel(taskId: string, context: TaskCommandContext | null): Promise<Task>
  delete(taskId: string, context: TaskCommandContext): Promise<TaskRouteDeleteResult>
  resume(input: {
    readonly actor: AuthenticatedAuthoritySnapshot
    readonly taskId: string
    readonly context: TaskCommandContext | null
  }): Promise<Task>
  retry(input: {
    readonly actor: AuthenticatedAuthoritySnapshot
    readonly taskId: string
    readonly nodeRunId: string
    readonly cascade: boolean
    readonly context: TaskCommandContext
  }): Promise<Task>

  nodeRuns(taskId: string): Promise<
    Omit<TaskNodeRuns, 'runs'> & {
      readonly runs: readonly TaskNodeRuns['runs'][number][]
    }
  >
  diff(taskId: string): Promise<TaskDiff>
  stdout(taskId: string, nodeRunId: string): Promise<string>
  events(
    taskId: string,
    nodeRunId: string,
    options: Readonly<{ since?: number; limit?: number }>,
  ): Promise<NodeRunEventsResponse>

  assertManualExecutionAllowed(actor: AuthenticatedAuthoritySnapshot, taskId: string): Promise<void>
  workflowSyncPreview(
    actor: AuthenticatedAuthoritySnapshot,
    taskId: string,
  ): Promise<WorkflowSyncPreview>
  syncWorkflow(input: {
    readonly actor: AuthenticatedAuthoritySnapshot
    readonly taskId: string
    readonly expectedVersion: number
    readonly context: TaskCommandContext
  }): Promise<Task>

  repairOptions(input: {
    readonly actor: AuthenticatedAuthoritySnapshot
    readonly taskId: string
    readonly alertId: string
  }): Promise<RepairOptionsResponse>
  applyRepair(input: {
    readonly actor: AuthenticatedAuthoritySnapshot
    readonly taskId: string
    readonly alertId: string
    readonly optionId: string
    /** RFC-569: where the repair reports alert changes — the closed interface the diagnose pass already takes. */
    readonly notices: TaskLifecycleAlertNotices
    readonly context: TaskCommandContext
  }): Promise<RepairResponse>
}
