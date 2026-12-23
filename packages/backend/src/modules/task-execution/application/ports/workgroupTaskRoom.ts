// RFC-678 (RFC-294 S17 batch 12, entry G) — the workgroup task room's ports. The room (its persistence, commands,
// queries, routes and MCP tools) moved here from resource-catalog; these are what it needs from outside its own tables:
//   · Task Execution's half of its transaction (the participant over tasks / node runs / intents / committed events,
//     formerly `public/commands`' `WorkgroupTaskRoomTaskParticipantInTx`; the room was its only consumer);
//   · Resource Catalog's agent visibility check for members added by a config update (`acl-missing-refs`: hidden first,
//     then missing) and its dynamic-workflow revalidation / save-as (consumer-owned: resource-catalog implements them
//     structurally, bootstrap hands them over);
//   · identity-access's active-user directory (through `taskRoomActiveUsers.ts`).
// RFC-679 (RFC-294 S15 batch 3): the room's use cases moved to `application/workgroup/`; what they need from the room's own
// four tables is the transaction-scoped session below (each method one statement, implemented in
// `infrastructure/workgroupTaskRoom.ts`), opened together with the participant by the transaction runner.
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type {
  DwState,
  FailureCode,
  NodeRunStatus,
  TaskStatus,
  WorkflowDefinition,
  WorkgroupAssignmentSource,
  WorkgroupAssignmentStatus,
  WorkgroupMessageAuthorKind,
  WorkgroupMessageKind,
  TaskWorkgroupConfig,
} from '@agent-workflow/shared'
import type { ProcessFactChangeSink } from '@/platform/contracts/processFactChanges'
import type { DirectAuthenticatedAuthority } from '@/modules/identity-access/public/participants'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { TaskSubject } from '../../domain/taskSubject'
import type { WorkgroupRunSelectionProjection } from '../../domain/runSelection/workgroupProjection'
import type { WorkgroupTurnGateStatus } from '../../domain/workgroup/turnTransitions'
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

/**
 * A room continuation's / failure's committed event identity. RFC-722: `correlationRef` / `causationRef` follow RFC-663's
 * convention (the command context's correlation id, the command's operation id); the operation ref and the per-call event
 * group stay the room's own.
 */
export interface WorkgroupTaskRoomEventIdentity {
  readonly operationRef: string
  readonly eventGroupId: string
  readonly eventGroupOrdinal: number
  readonly correlationRef: string
  readonly causationRef: string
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

/** The frames the room publishes after commit (the task topic wraps them; RFC-679: moved here from infrastructure). */
export type WorkgroupTaskRoomEvent =
  | Readonly<{ type: 'wg.message.created'; messageId: string; kind: string }>
  | Readonly<{ type: 'wg.assignment.updated'; assignmentId: string; status: string }>
  | Readonly<{ type: 'wg.gate.updated'; awaitingConfirmation: boolean }>
  | Readonly<{ type: 'node.status'; nodeRunId: string; nodeId: string; status: 'done' }>

/**
 * RFC-387 / RFC-708 —— 两种数据库共用房间驱动。预检失败时，决定和消息随事务回滚。
 * 提交后由当前应用的任务执行模块先就地唤醒，再对原请求有限补偿。
 * 房间请求沿用 gate-continuation 类别，人工门工作程序排除这种载荷。
 */
export interface WorkgroupTaskRoomContinuationDriver {
  /** 提交前的可恢复性预检；不可恢复就抛（房间的写入随事务回滚）。 */
  assertResumable(taskId: string, verb: string): Promise<void>
  /** 房间的改动已经照存；停着的任务还唤得醒吗？确定不能继续（工作区没了）才是 false，任务保持原样。 */
  canResume(taskId: string): Promise<boolean>
  /** 提交后驱动这条**已准入**的继续意图：只认领它，不做第二次生命周期转移、不落第二条意图。 */
  driveAfterCommit(continuation: Readonly<{ taskId: string; intentId: string }>): Promise<void>
}

/** What the room's commands take besides the transaction runner (bootstrap's room dependencies carry it). */
export interface WorkgroupTaskRoomCommandDependencies {
  readonly continuation: WorkgroupTaskRoomContinuationDriver
  readonly activeUsers: WorkgroupTaskRoomActiveUserDirectory
  readonly dynamicWorkflow: WorkgroupTaskRoomDynamicWorkflowOperations
  readonly systemUserId: string
  readonly broadcast: (taskId: string, event: WorkgroupTaskRoomEvent) => void
  /**
   * RFC-713: the application's work admission. The late dismissed-humans kick (2.5 s after the configuration update)
   * runs as its work: a provider switch's freeze cuts the wait short and kicks at once (before the freeze completes);
   * refused while closed, the kick is skipped (the task stays parked until someone moves it).
   */
  readonly work: ApplicationWork
  /**
   * RFC-633 §2.3 / D7: told after each committed room write (messages, assignments, the
   * completion and dynamic-workflow gates, configuration) — none of them carries a committed
   * event. Absent: nobody listens.
   */
  readonly processFactChanges?: ProcessFactChangeSink
  readonly now?: () => number
  readonly id?: () => string
}

/** The room's state row as the use cases read it (an absent row reads as an idle gate; a corrupt checkpoint as none). */
export interface WorkgroupTaskRoomState {
  readonly gateStatus: WorkgroupTurnGateStatus
  readonly gateSummary: string | null
  readonly gateRejectedComment: string | null
  readonly pauseReason: string | null
  readonly dw: DwState | null
}

/** An assignment card, the columns the room reads. */
export interface WorkgroupTaskRoomAssignment {
  readonly id: string
  readonly round: number
  readonly source: WorkgroupAssignmentSource
  readonly createdByUserId: string | null
  readonly assigneeMemberId: string | null
  readonly title: string
  readonly briefMd: string
  readonly status: WorkgroupAssignmentStatus
  readonly nodeRunId: string | null
  readonly resultMessageId: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

/** A room message, the columns the room reads. */
export interface WorkgroupTaskRoomMessage {
  readonly id: string
  readonly round: number
  readonly authorKind: WorkgroupMessageAuthorKind
  readonly authorMemberId: string | null
  readonly authorUserId: string | null
  readonly kind: WorkgroupMessageKind
  readonly bodyMd: string
  readonly templateKey: string | null
  readonly templateParamsJson: string | null
  readonly mentionsJson: string
  readonly assignmentId: string | null
  readonly triggerMessageId: string | null
  readonly createdAt: number
}

/** The card a human @-dispatch inserts. */
export interface WorkgroupTaskRoomAssignmentInsert {
  readonly id: string
  readonly taskId: string
  readonly round: number
  readonly source: 'human'
  readonly createdByUserId: string
  readonly assigneeMemberId: string
  readonly title: string
  readonly briefMd: string
  readonly status: 'dispatched'
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * A message row exactly as the use case builds it: a key left out is the column default, an explicit `null` a bound
 * value (the session hands the object to the insert unchanged).
 */
export interface WorkgroupTaskRoomMessageInsert {
  readonly id: string
  readonly taskId: string
  readonly round: number
  readonly authorKind: WorkgroupMessageAuthorKind
  readonly authorMemberId?: string
  readonly authorUserId?: string
  readonly kind: WorkgroupMessageKind
  readonly bodyMd: string
  readonly templateKey?: string
  readonly templateParamsJson?: string
  readonly mentionsJson: string
  readonly assignmentId?: string | null
  readonly createdAt: number
}

/** What a card transition writes besides its status and time. */
export interface WorkgroupTaskRoomAssignmentPatch {
  readonly resultMessageId?: string
  readonly assigneeMemberId?: null
  readonly nodeRunId?: null
}

/**
 * The room's own rows inside one room transaction: each member is one statement over the four room tables (the agent
 * visibility check is Resource Catalog's, bound to the same transaction). Reads return the pending query itself — it
 * runs when awaited, so the room projection's `Promise.all` keeps HEAD's statement order (the two participant reads
 * first); a member must not be `async` and must not chain onto the query.
 */
export interface WorkgroupTaskRoomSession {
  loadState(taskId: string): Promise<WorkgroupTaskRoomState>
  findAssignment(
    taskId: string,
    assignmentId: string,
  ): PromiseLike<readonly WorkgroupTaskRoomAssignment[]>
  listAssignments(taskId: string): PromiseLike<readonly WorkgroupTaskRoomAssignment[]>
  listAssignmentsOrdered(taskId: string): PromiseLike<readonly WorkgroupTaskRoomAssignment[]>
  listMessages(taskId: string): PromiseLike<readonly WorkgroupTaskRoomMessage[]>
  listMessageIds(taskId: string): PromiseLike<readonly Readonly<{ id: string }>[]>
  listGateStatuses(
    taskIds: readonly string[],
  ): PromiseLike<readonly Readonly<{ taskId: string; gateStatus: WorkgroupTurnGateStatus }>[]>
  listDispatchedCards(
    taskIds: readonly string[],
  ): PromiseLike<readonly Readonly<{ taskId: string; assigneeMemberId: string | null }>[]>
  insertAssignment(row: WorkgroupTaskRoomAssignmentInsert): Promise<unknown>
  insertMessage(row: WorkgroupTaskRoomMessageInsert): Promise<unknown>
  insertJoinCursor(
    input: Readonly<{ taskId: string; memberId: string; messageId: string; now: number }>,
  ): Promise<unknown>
  /** CAS one card `from` → `to`; true when it moved. */
  transitionAssignment(
    input: Readonly<{
      id: string
      taskId: string
      from: WorkgroupAssignmentStatus
      to: WorkgroupAssignmentStatus
      now: number
      patch?: WorkgroupTaskRoomAssignmentPatch
    }>,
  ): Promise<boolean>
  /** CAS an open / dispatched card to canceled; true when it moved. */
  cancelOpenAssignment(
    input: Readonly<{ id: string; taskId: string; now: number }>,
  ): Promise<boolean>
  /** Requeue the parked cards a dismissal released (to `status`, the assignee cleared when told); the ids that moved. */
  requeueAwaitingHuman(
    input: Readonly<{
      taskId: string
      assignmentIds: readonly string[]
      status: WorkgroupAssignmentStatus
      clearAssignee: boolean
      now: number
    }>,
  ): Promise<readonly string[]>
  /** CAS the completion gate out of `awaiting_confirmation`; true when it moved. */
  decideGate(
    input: Readonly<{
      taskId: string
      gateStatus: 'approved' | 'rejected'
      gateRejectedComment: string | null
      now: number
    }>,
  ): Promise<boolean>
  writeDynamicWorkflowState(
    input: Readonly<{ taskId: string; dwStateJson: string; now: number }>,
  ): Promise<unknown>
  /** Resource Catalog's check of the agents a config update adds (`acl-missing-refs`), in this transaction. */
  resolveAddedAgents(
    authority: WorkgroupOperationContext,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, Readonly<{ id: string; name: string }>>>
}

/** Opens one room transaction (serializable; replayed whole on PostgreSQL) with the session and the participant. */
export type WorkgroupTaskRoomTransactionRunner = <T>(
  body: (
    room: WorkgroupTaskRoomSession,
    participant: WorkgroupTaskRoomTaskParticipantInTx,
  ) => Promise<T>,
) => Promise<T>
