// RFC-678 (RFC-294 S17 batch 12, entry G) — the workgroup task room's ports. The room (its persistence, commands,
// queries, routes and MCP tools) moved here from resource-catalog; these are what it needs from outside its own tables:
//   · Task Execution's half of its transaction (the participant over tasks / node runs / intents / committed events,
//     formerly `public/commands`' `WorkgroupTaskRoomTaskParticipantInTx`; the room was its only consumer);
//   · Resource Catalog's agent visibility check for members added by a config update (`acl-missing-refs`: hidden first,
//     then missing) and its dynamic-workflow revalidation / save-as (consumer-owned: resource-catalog implements them
//     structurally, bootstrap hands them over);
//   · identity-access's active-user directory (through `taskRoomActiveUsers.ts`).
import type {
  FailureCode,
  NodeRunStatus,
  TaskStatus,
  WorkflowDefinition,
} from '@agent-workflow/shared'
import type { DirectAuthenticatedAuthority } from '@/modules/identity-access/public/participants'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { TaskWorkgroupConfig } from '../../domain/taskWorkgroupConfig'
import type { TaskSubject } from '../../domain/taskSubject'
import type { WorkgroupRunSelectionProjection } from '../../domain/runSelection/workgroupProjection'
import type { WorkgroupTaskRoomClarifyProjection } from '../../public/commands'

/**
 * The direct authority the room's commands and queries act for (its routes derive it from the request's actor). The room
 * moved here from resource-catalog, whose public participants named it `WorkgroupOperationContext`; the name moved with
 * it. It is declared here, not in `./actor` (RFC-642 pins that file to the one `Actor` alias), from identity-access's
 * public authority type — the authority-type-only edge every context may hold.
 */
export type WorkgroupOperationContext = DirectAuthenticatedAuthority

export interface WorkgroupTaskRoomTaskSnapshot {
  readonly subject: TaskSubject
  readonly id: string
  readonly name: string
  readonly ownerUserId: string | null
  readonly status: TaskStatus
  readonly workgroupId: string | null
  readonly workgroupConfig: TaskWorkgroupConfig | null
  readonly workflowSnapshot: string
  readonly triggerContextJson: string | null
}

export interface WorkgroupTaskRoomHostRunSnapshot {
  readonly selection: WorkgroupRunSelectionProjection
  readonly seq: number
  readonly id: string
  readonly nodeId: string
  readonly shardKey: string | null
  readonly status: NodeRunStatus
  readonly rerunCause: string | null
  readonly startedAt: number | null
  readonly finishedAt: number | null
  readonly failureCode: FailureCode | null
  readonly agentOverrideName: string | null
  readonly agentOverrideId: string | null
  readonly wgRound: number | null
}

export interface WorkgroupTaskRoomEventIdentity {
  readonly operationRef: string
  readonly eventGroupId: string
  readonly eventGroupOrdinal: number
  readonly correlationRef: string
}

export interface WorkgroupTaskRoomHolderClose {
  readonly rerunCause: 'wg-gate' | 'dw-gate'
  readonly reason: 'wg-gate-approved' | 'wg-gate-rejected' | 'dw-gate-approved' | 'dw-gate-rejected'
}

export interface WorkgroupTaskRoomAutonomyDismissalResult {
  readonly dismissedSessions: number
  readonly canceledParkRuns: readonly Readonly<{
    nodeRunId: string
    nodeId: string
  }>[]
  /** The room requeues only these assignment shards before committing. */
  readonly assignmentShardKeys: readonly string[]
}

/**
 * Task Execution's side of one room transaction: the task row, its host runs, the configuration CAS, the clarify
 * dismissal and the continuation / failure with their committed events, on the room's reserved connection.
 */
export interface WorkgroupTaskRoomTaskParticipantInTx {
  load(taskId: string): Promise<WorkgroupTaskRoomTaskSnapshot | null>
  loadVisible(
    authority: WorkgroupOperationContext,
    taskId: string,
  ): Promise<WorkgroupTaskRoomTaskSnapshot | null>
  listActive(): Promise<readonly WorkgroupTaskRoomTaskSnapshot[]>
  listVisibleActive(
    authority: WorkgroupOperationContext,
  ): Promise<readonly WorkgroupTaskRoomTaskSnapshot[]>
  loadClarifyProjection(taskId: string): Promise<WorkgroupTaskRoomClarifyProjection>
  listHostRuns(taskId: string): Promise<readonly WorkgroupTaskRoomHostRunSnapshot[]>
  replaceConfig(input: {
    readonly taskId: string
    readonly expectedConfigJson: string
    readonly nextConfigJson: string
    readonly newCollaborators: readonly Readonly<{
      userId: string
      addedBy: string
      addedAt: number
    }>[]
  }): Promise<boolean>
  dismissOpenClarifyParksForAutonomous(input: {
    readonly taskId: string
    readonly occurredAt: number
  }): Promise<WorkgroupTaskRoomAutonomyDismissalResult>
  continueTask(input: {
    readonly taskId: string
    readonly expectedStatus: 'awaiting_human' | 'interrupted' | 'awaiting_review'
    readonly actorUserId: string
    readonly occurredAt: number
    readonly identity: WorkgroupTaskRoomEventIdentity
    readonly closeHolder?: WorkgroupTaskRoomHolderClose
    readonly workflowSnapshot?: string
  }): Promise<Readonly<{
    intentId: string
    closedHolderIds: readonly string[]
  }> | null>
  failTask(input: {
    readonly taskId: string
    readonly expectedStatus: 'awaiting_review'
    readonly errorSummary: string
    readonly errorMessage: string
    readonly occurredAt: number
    readonly identity: WorkgroupTaskRoomEventIdentity
    readonly closeHolder?: WorkgroupTaskRoomHolderClose
  }): Promise<Readonly<{
    closedHolderIds: readonly string[]
  }> | null>
}

/** 房间只关心「这些人还在不在岗」；身份目录由 bootstrap 交进来，判据只有一份。 */
export interface WorkgroupTaskRoomActiveUserDirectory {
  findActiveUserIds(userIds: readonly string[]): Promise<ReadonlySet<string>>
}

/** Resource Catalog's dynamic-workflow pre-confirm revalidation and save-as (its implementation, bootstrap-bound). */
export interface WorkgroupTaskRoomDynamicWorkflowOperations {
  validateGenerated(
    authority: WorkgroupOperationContext,
    input: Readonly<{
      definition: WorkflowDefinition
      triggerContextJson: string | null
      poolAgentIds: readonly string[]
    }>,
  ): Promise<WorkflowDefinition>
  create(
    authority: WorkgroupOperationContext,
    input: Readonly<{ name: string; description: string; definition: WorkflowDefinition }>,
  ): Promise<Readonly<{ id: string; name: string }>>
}

/**
 * Resource Catalog's check of the agents a config update adds, in the room's transaction: the visible ones by id
 * (id and name); an agent the caller may not see, then one that does not exist, fails as `acl-missing-refs`.
 */
export interface WorkgroupTaskRoomAgentVisibility {
  resolveAddedAgents(
    authority: WorkgroupOperationContext,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, Readonly<{ id: string; name: string }>>>
}

/** Bound to the room's transaction handle (RFC-658 / RFC-665 shape: the room binds it in its own transaction). */
export type WorkgroupTaskRoomAgentVisibilityInTx = (
  tx: PersistenceTx,
) => WorkgroupTaskRoomAgentVisibility
