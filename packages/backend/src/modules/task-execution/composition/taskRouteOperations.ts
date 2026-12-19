// RFC-682 (RFC-294 S15 batch 4b) — the `/api/tasks` route operations' assembly. It takes the dependencies the
// infrastructure factory took before (`TaskRouteOperationsDependencies`, unchanged), builds the ports on the root handle
// — the read adapter (`infrastructure/taskRouteReads.ts`), the commands' store (RFC-681, with the task detail and the
// workflow identity of the read adapter), the repair store (RFC-675), the deletion (RFC-692: the application's use case
// over its store, `infrastructure/taskDeletionStore.ts`) and the multipart parser — and hands them to the application's
// factory (`application/taskRoutes/taskRouteOperations.ts`). Assembly only: no statement, no branch, no check.
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import { Paths } from '@/platform/configuration/installationPaths'
import { parseMultipartLaunch } from '../inbound/http/multipartLaunch'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { OwnerIdentityQueries } from '@/modules/identity-access/public/queries'
import type { RepositoryWorkspaceReadQueries } from '@/modules/source-control/public/queries'
import type { WorkspaceGitOperations } from '@/modules/source-control/public/participants'
import type { TaskExecutionLaunchParticipant } from '../application/launch/taskExecutionLaunchParticipant'
import type { Actor } from '../application/ports/actor'
import type { AgentLaunchResourceOperations } from '../application/ports/agentLaunchResourceOperations'
import type {
  TaskClarifyRepairPort,
  TaskReviewRepairPort,
} from '../application/ports/collaborationRepair'
import type { CollaborationRuntimeMechanics } from '../application/ports/collaborationRuntimeMechanics'
import type { NodeRunPromptOperations } from '../application/ports/nodeRunPromptContent'
import type { RepositoryPreparationRetryCommand } from '../application/ports/taskAutoResumeCommand'
import type { TaskDeletionCollaborationInTx } from '../application/ports/taskDeletionCollaboration'
import type { TaskDeletionEffects } from '../application/ports/taskDeletionContentEffects'
import type { TaskExecutionPermitRegistry } from '../application/ports/taskExecutionPermits'
import type { TaskExecutionPersistence } from '../application/ports/taskExecutionPersistence'
import type { TaskExecutionResourceAuthority } from '../application/ports/taskExecutionResourceSnapshots'
import type {
  ActiveTaskExecutionParticipant,
  ChildTaskLifecycleParticipant,
} from '../application/ports/taskExecutionRuntimeParticipants'
import type {
  ChildResumeRuntime,
  SchedulerRuntimeTopology,
} from '../application/ports/taskExecutionTopology'
import type { TaskMembershipOperationsPort } from '../application/ports/taskMembershipOperations'
import type { TaskMemorySnapshotPort } from '../application/ports/taskMemorySnapshots'
import type { TaskReviewersPort } from '../application/ports/taskReviewers'
import type {
  TaskRouteCommandReads,
  TaskRouteCommandStore,
} from '../application/ports/taskRouteCommands'
import type { TaskDeletionObservationPort } from '../application/ports/taskStatisticsProjection'
import type { TaskRepairOperations } from '../application/taskRepair'
import { deleteTask } from '../application/taskDeletion'
import { createTaskRouteOperations } from '../application/taskRoutes/taskRouteOperations'
import { builtinCandidateWorkflow } from '../application/taskRoutes/taskRouteQueries'
import type { TaskRouteOperations } from '../public/commands'
import type { TaskArchivedEventsReader } from '../public/types'
import type {
  WorkflowExecutionQueriesFactory,
  WorkflowReadSource,
} from '../infrastructure/executionResourceReads'
import type { TasksListRealtimeTopic } from '../infrastructure/realtimeTopics'
import type { TaskMembershipSubquery } from '../infrastructure/taskAuthorization'
import { createTaskDeletionDependencies } from '../infrastructure/taskDeletionStore'
import { createTaskRepairStore } from '../infrastructure/taskRepairStore'
import type { WorkflowNameExpression } from '../infrastructure/taskRepositorySql'
import {
  createTaskRouteCommandReads,
  createTaskRouteCommandStore,
} from '../infrastructure/taskRouteCommandSession'
import { createTaskDetailReads, createTaskRouteReads } from '../infrastructure/taskRouteReads'
import type { TaskNodeRunClarifyNavPort } from './required-ports'

/**
 * RFC-359 AC-1（命名债收尾 §5hj）—— 路由面依赖的**中立**形状：句柄只当 `PersistenceDb` 用，两个引擎共用。
 * 当时收它的三个共用函数（`loadVisibleWorkflow` / `syncWorkflow` / `rollbackRunsForContinuation`）已随
 * RFC-681 迁入 `application/taskRoutes/`，经命令端口（`TaskRouteCommandStore`）取持久化。
 * RFC-682: moved here from `infrastructure/taskRouteOperations.ts` (deleted): the composition builds the route
 * operations' ports from it — the read adapter, the commands' and the repair's stores, the deletion and the multipart
 * parser — and hands them with the collaborators to the application's factory.
 */
export interface TaskRouteOperationsDependencies {
  readonly executionPermits: TaskExecutionPermitRegistry
  readonly memorySnapshots: TaskMemorySnapshotPort
  readonly reviewers: TaskReviewersPort
  readonly taskMembership: TaskMembershipOperationsPort
  readonly historyRestrictions: HistoryRestrictionPort
  readonly clarifyNav: TaskNodeRunClarifyNavPort
  readonly archivedEvents?: TaskArchivedEventsReader
  /** RFC-527: the deployment's workspace reads (required). */
  readonly workspaceReads: RepositoryWorkspaceReadQueries
  /** RFC-725: the deployment's workspace git operations (the retry's and the sync's node rollback). */
  readonly workspaceGitOperations: WorkspaceGitOperations
  /** RFC-526: the deployment's prompt operations (required; the daemon gives its task run selection's). */
  readonly nodeRunPrompts: NodeRunPromptOperations
  readonly db: PersistenceDb
  /** RFC-567: Resource Catalog's same-statement workflow name fragment for the task list rows (handed over by bootstrap). */
  readonly workflowName: WorkflowNameExpression
  /**
   * RFC-676: Collaboration's same-statement member task ids subquery, for the task list's ownership scope and the multipart
   * launch's source task visibility (handed over by bootstrap).
   */
  readonly memberTaskIds: TaskMembershipSubquery
  /**
   * RFC-568: Resource Catalog's workflow read factory (the workflow identity next to a task, and the live version a
   * workflow sync re-checks). A factory reference: each call passes the handle it holds.
   */
  readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
  /**
   * RFC-359 AC-1（plan §5hn 批次二 ⑥）：**启动参与者**（两个引擎共用的那一个）。
   * 两条启动路由（JSON / multipart）都走它：路由只解析表单 + 跑路由级门，
   * 「冻结快照 → 版本围栏 → 静态校验 → 启动输入契约 → 根内核」那一串交给参与者。
   *
   * RFC-359 AC-1（第 13 刀收尾）：**由装配方交**。合并之前 PostgreSQL 那个绑定除了收这一格，
   * 还自己用 `dependencies.launch` 再 `createTaskExecutionLaunchParticipant(...)` 造**第二个**
   * 实例给 `launchWorkflow` 用——同一份依赖造两台，两个启动动词各用各的。SQLite 那侧一直是
   * 一台。收成一台，动词之间不再有「装配来源」这种看不见的差别。
   */
  readonly launches: TaskExecutionLaunchParticipant
  /** 把 admitted actor 绑成 provider 的资源目录鉴权句柄。 */
  readonly resourceAuthorityFor: (actor: Actor) => TaskExecutionResourceAuthority
  /**
   * RFC-359 AC-1（第 13 刀下）：`syncWorkflow` 的静态校验门。两个组合根交的是同一份
   * `composeAgentLaunchResourceOperations` 的这一个方法。
   */
  readonly validateHostWorkflow: AgentLaunchResourceOperations['validateHostWorkflow']
  /** RFC-466: workflow visibility for the sync preview and the sync gate, from the same seam. */
  readonly canViewWorkflow: AgentLaunchResourceOperations['canViewWorkflow']
  /** RFC-470: the workflow row for the sync preview and the sync gate, from the same seam. */
  readonly readWorkflow: AgentLaunchResourceOperations['readWorkflow']
  readonly persistence: TaskExecutionPersistence
  readonly children: ChildTaskLifecycleParticipant
  readonly activity: ActiveTaskExecutionParticipant
  /** RFC-526: the deployment's deletion effects (required; the daemon gives its selection's). */
  readonly effects: TaskDeletionEffects
  /** RFC-476: collaboration's in-transaction deletion participant, injected by the composition root. */
  readonly taskDeletionCollaboration: TaskDeletionCollaborationInTx
  /** RFC-633 §7.2: the run statistics projection's half of a deletion, bound by the composition root. */
  readonly taskDeletionObservation?: TaskDeletionObservationPort
  /** RFC-671: the application's tasks-list topic — a deletion announces each deleted task on it. */
  readonly tasksList: TasksListRealtimeTopic
  readonly topology: SchedulerRuntimeTopology
  readonly resumeRuntimeFor: (
    actor: Actor,
    taskId: string,
  ) => ChildResumeRuntime | Promise<ChildResumeRuntime>
  readonly repositoryPreparationRetry: RepositoryPreparationRetryCommand
  readonly owners: OwnerIdentityQueries
  /** Closed Collaboration facts used by the TaskExecution-owned repair engine. */
  readonly repair: Readonly<{
    readonly collaborationRuntime: CollaborationRuntimeMechanics
    readonly clarify: TaskClarifyRepairPort
    readonly review: TaskReviewRepairPort
  }>
  readonly appHome?: string
  readonly now?: () => number
  readonly id?: () => string
}

/**
 * RFC-681 / RFC-682 —— the task route commands' reads on the root handle, with the task detail and the workflow identity
 * of the read adapter (the commands' tests build their read port with it).
 */
export function composeTaskRouteCommandReads(source: WorkflowReadSource): TaskRouteCommandReads {
  const detail = createTaskDetailReads(source)
  return createTaskRouteCommandReads({
    ...source,
    loadTask: detail.loadTask,
    workflowIdentity: (workflowId) => builtinCandidateWorkflow(detail, workflowId),
  })
}

/** RFC-681 / RFC-682 —— the task route commands' whole store (transactions, reads, workspace effects, publication). */
export function composeTaskRouteCommandStore(
  source: WorkflowReadSource &
    Readonly<{
      historyRestrictions: HistoryRestrictionPort
      workspaceGitOperations: WorkspaceGitOperations
    }>,
): TaskRouteCommandStore {
  const detail = createTaskDetailReads(source)
  return createTaskRouteCommandStore({
    ...source,
    loadTask: detail.loadTask,
    workflowIdentity: (workflowId) => builtinCandidateWorkflow(detail, workflowId),
  })
}

/** RFC-682 —— the route operations: the application's factory over the ports built here on the root handle, once. */
export function composeTaskRouteOperations(
  dependencies: TaskRouteOperationsDependencies,
): TaskRouteOperations & Pick<TaskRepairOperations, 'automaticRepair'> {
  return createTaskRouteOperations({
    ...dependencies,
    // The read adapter's own fields, named one by one: HEAD's factory gave the event page and the stdout tail the handle
    // and the archive reader only, so the adapter's archive directory (`logsDir`, the tests' knob) never comes from here.
    reads: createTaskRouteReads({
      db: dependencies.db,
      archivedEvents: dependencies.archivedEvents,
      createWorkflowExecutionQueries: dependencies.createWorkflowExecutionQueries,
      workflowName: dependencies.workflowName,
      memberTaskIds: dependencies.memberTaskIds,
      owners: dependencies.owners,
    }),
    commands: composeTaskRouteCommandStore(dependencies),
    repairStore: createTaskRepairStore(dependencies.db),
    // RFC-692: the deletion's use case over its store and dependencies, built per call on the root handle (as HEAD
    // passed them per call).
    deleteTask: (taskId) =>
      deleteTask(
        createTaskDeletionDependencies({
          db: dependencies.db,
          executionPermits: dependencies.executionPermits,
          activity: dependencies.activity,
          effects: dependencies.effects,
          collaboration: dependencies.taskDeletionCollaboration,
          tasksList: dependencies.tasksList,
          ...(dependencies.taskDeletionObservation === undefined
            ? {}
            : { observation: dependencies.taskDeletionObservation }),
        }),
        taskId,
      ),
    parseMultipart: parseMultipartLaunch,
    appHome: dependencies.appHome ?? Paths.root,
  })
}
