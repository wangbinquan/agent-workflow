// RFC-682 (RFC-294 S15 batch 4b) — the `/api/tasks` route operations' factory, moved from
// `infrastructure/taskRouteOperations.ts` (HEAD 48971783) with its body unchanged except that the read projections, the
// commands' store (RFC-681), the repair store (RFC-675), the deletion and the multipart parser are ports the composition
// builds (`composition/taskRouteOperations.ts`) instead of being built here on the root handle.
import type { TaskRouteOperations } from '../../public/commands'
import type { TaskArchivedEventsReader } from '../../public/types'
import type { TaskNodeRunClarifyNavPort } from '../../composition/required-ports'
import {
  selectRepositoryWorkspaceReadQueries,
  type RepositoryWorkspaceReadQueries,
} from '@/modules/source-control/public/queries'
import { NotFoundError } from '@/platform/errors/domainErrors'
import { cancelAndReadTask } from '../digitalEmployeeExecution'
import type { TaskExecutionLaunchParticipant } from '../launch/taskExecutionLaunchParticipant'
import { requireNodeRunPromptOperations } from '../nodeRunPrompt'
import type { Actor } from '../ports/actor'
import type { AgentLaunchResourceOperations } from '../ports/agentLaunchResourceOperations'
import type { TaskClarifyRepairPort, TaskReviewRepairPort } from '../ports/collaborationRepair'
import type { CollaborationRuntimeMechanics } from '../ports/collaborationRuntimeMechanics'
import type { NodeRunPromptOperations } from '../ports/nodeRunPromptContent'
import type { RepositoryPreparationRetryCommand } from '../ports/taskAutoResumeCommand'
import type { TaskCommandContext } from '../ports/taskCommandContext'
import type { TaskDeletionResult } from '../ports/taskDeletion'
import type { TaskExecutionPersistence } from '../ports/taskExecutionPersistence'
import type { TaskExecutionResourceAuthority } from '../ports/taskExecutionResourceSnapshots'
import type {
  ActiveTaskExecutionParticipant,
  ChildTaskLifecycleParticipant,
} from '../ports/taskExecutionRuntimeParticipants'
import type { ChildResumeRuntime, SchedulerRuntimeTopology } from '../ports/taskExecutionTopology'
import type { TaskMembershipOperationsPort } from '../ports/taskMembershipOperations'
import type { TaskMemorySnapshotPort } from '../ports/taskMemorySnapshots'
import type { TaskRepairStore } from '../ports/taskRepairStore'
import type { TaskReviewersPort } from '../ports/taskReviewers'
import type { TaskRouteCommandStore } from '../ports/taskRouteCommands'
import type { TaskRouteReads } from '../ports/taskRouteReads'
import { loggedTaskCommand, taskCommandLog } from '../taskCommandContext'
import { createTaskRepairOperations, type TaskRepairOperations } from '../taskRepair'
import { retryNodeProjection } from './retryNode'
import { syncWorkflow, taskWorkflowSyncPreviewProjection } from './syncWorkflow'
import { assertManualExecutionAllowedProjection } from './taskRouteGates'
import {
  assertTaskVisibleProjection,
  launchMultipartTask,
  nodeRunEventsProjection,
  nodeRunStdoutProjection,
  replaceTaskMembersProjection,
  requireTaskOperatorProjection,
  taskDiffProjection,
  taskMembersProjection,
  taskNodeRunsProjection,
  type TaskRouteMultipartParser,
} from './taskRouteQueries'

/**
 * RFC-682 —— everything the route operations take: the collaborators HEAD's `TaskRouteOperationsDependencies` gave
 * (minus the handle and the statement fragments, which only the composition's adapters take) and the ports the
 * composition builds from them on the root handle.
 */
export interface TaskRouteOperationsPorts {
  readonly memorySnapshots: TaskMemorySnapshotPort
  readonly reviewers: TaskReviewersPort
  readonly taskMembership: TaskMembershipOperationsPort
  readonly clarifyNav: TaskNodeRunClarifyNavPort
  readonly archivedEvents?: TaskArchivedEventsReader
  /** RFC-527: the deployment's workspace reads (required). */
  readonly workspaceReads: RepositoryWorkspaceReadQueries
  /** RFC-526: the deployment's prompt operations (required; the daemon gives its task run selection's). */
  readonly nodeRunPrompts: NodeRunPromptOperations
  readonly launches: TaskExecutionLaunchParticipant
  readonly resourceAuthorityFor: (actor: Actor) => TaskExecutionResourceAuthority
  readonly validateHostWorkflow: AgentLaunchResourceOperations['validateHostWorkflow']
  readonly canViewWorkflow: AgentLaunchResourceOperations['canViewWorkflow']
  readonly readWorkflow: AgentLaunchResourceOperations['readWorkflow']
  readonly persistence: TaskExecutionPersistence
  readonly children: ChildTaskLifecycleParticipant
  readonly activity: ActiveTaskExecutionParticipant
  readonly topology: SchedulerRuntimeTopology
  readonly resumeRuntimeFor: (
    actor: Actor,
    taskId: string,
  ) => ChildResumeRuntime | Promise<ChildResumeRuntime>
  readonly repositoryPreparationRetry: RepositoryPreparationRetryCommand
  readonly repair: Readonly<{
    readonly collaborationRuntime: CollaborationRuntimeMechanics
    readonly clarify: TaskClarifyRepairPort
    readonly review: TaskReviewRepairPort
  }>
  /** The installation root the repair's evidence paths resolve under (the composition defaults it). */
  readonly appHome: string
  readonly now?: () => number
  readonly id?: () => string
  /** RFC-682: the read projections and the statements the read use cases decide on. */
  readonly reads: TaskRouteReads
  /** RFC-681: the commands' transactions, reads, continuation effects and publication. */
  readonly commands: TaskRouteCommandStore
  /** RFC-675: the repair's alert, task, node-run and audit rows. */
  readonly repairStore: TaskRepairStore
  /** The task deletion (its transaction, effects and announcements); RFC-722: the route operation logs around it. */
  readonly deleteTask: (taskId: string) => Promise<TaskDeletionResult>
  /** The multipart launch's form parser. */
  readonly parseMultipart: TaskRouteMultipartParser
}

/**
 * RFC-359 AC-1（第 13 刀收尾）—— `/api/tasks` 这条经典路由面的**唯一**工厂，两个引擎共用。
 *
 * 合并之前它是一对同目录孪生的**绑定**（`sqlite…` 274 行 / `postgresql…` 215 行）：实现早就在
 * 本文件里，两个绑定只是把动词接到实现上。逐个动词量过之后，两边真正不同的只有三处，而且
 * 三处全都不是引擎差异：
 *   ①`assertManualExecutionAllowed` —— 第 13 刀（上）合一（SQLite 那份少一道「工作流还在不在」）；
 *   ②`syncWorkflow` —— 第 13 刀（下）合一（SQLite 那份是 `services/task.ts` 的第二台机器）；
 *   ③**启动参与者的取用位置** —— PostgreSQL 那个绑定除了收 `launches`，还自己用
 *     `dependencies.launch` 再造**第二个**实例给 `launchWorkflow` 用；SQLite 一直是一台。
 *     这一处由本刀收：`launches` 一律由装配方交，两个启动动词共用同一台。
 * 其余全是命名（`loadTask` / `loadTaskProjection` 这类纯别名）或「谁来构造」
 *（`resumeTaskAs` / `cancelChildTaskForCascade` 折成 `children` + `resumeRuntimeFor` + `topology`）。
 *
 * RFC-682: the factory is task-execution's application; the read projections, the commands' and the repair's stores, the
 * deletion and the multipart parser are ports the composition builds once (`composition/taskRouteOperations.ts`).
 */
export function createTaskRouteOperations(
  dependencies: TaskRouteOperationsPorts,
): TaskRouteOperations & Pick<TaskRepairOperations, 'automaticRepair'> {
  const workspaceReads = selectRepositoryWorkspaceReadQueries(dependencies.workspaceReads)
  const nodeRunPrompts = dependencies.nodeRunPrompts
  requireNodeRunPromptOperations(nodeRunPrompts)
  // RFC-681: the commands' ports, bound to the route's root handle once (RFC-682: by the composition).
  const store = dependencies.commands
  const resumeTaskAs = async (
    actor: Actor,
    taskId: string,
    context?: TaskCommandContext | null,
  ): Promise<void> => {
    await dependencies.children.resume(
      {
        taskId,
        runtime: await dependencies.resumeRuntimeFor(actor, taskId),
        ...(context === null || context === undefined ? {} : { context }),
      },
      dependencies.topology,
    )
  }
  const assertResumableWorkspace = (taskId: string): Promise<void> =>
    dependencies.children.assertResumableWorkspace(taskId)
  const cancelChildTaskForCascade = async (
    childTaskId: string,
    parentTaskId: string,
    context?: TaskCommandContext | null,
  ): Promise<void> => {
    await dependencies.children.cancel({
      taskId: childTaskId,
      cause: { kind: 'parent-cascade', parentTaskId },
      ...(context === null || context === undefined ? {} : { context }),
    })
  }
  // RFC-663: each task command writes one log line with its context's ids (`loggedTaskCommand`).
  const logged = <T>(
    command: string,
    context: TaskCommandContext | null,
    taskId: string | null,
    run: () => Promise<T>,
    taskIdOf?: (result: T) => string,
  ): Promise<T> => loggedTaskCommand(taskCommandLog, command, context, taskId, run, taskIdOf)
  const repairs = createTaskRepairOperations({
    workspaceReads,
    store: dependencies.repairStore,
    persistence: dependencies.persistence,
    activity: dependencies.activity,
    resumeTaskAs,
    collaborationRuntime: dependencies.repair.collaborationRuntime,
    clarify: dependencies.repair.clarify,
    review: dependencies.repair.review,
    appHome: dependencies.appHome,
    ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
    ...(dependencies.id === undefined ? {} : { id: dependencies.id }),
  })

  const operations: TaskRouteOperations = {
    nodeRunPrompts,
    archivedEvents: dependencies.archivedEvents,
    // 列表三件：筛选 / 倒序 / 告警数 / owner 身份 / 子任务数由 `rfc359-w7` 的 A1–A5 对拍锁住。
    list: (filters) => dependencies.reads.listSummaries(filters),
    listItems: (filters) => dependencies.reads.listItems(filters),
    get: (taskId) => dependencies.reads.loadTask(taskId),
    // 访问门 + 成员四件：存在性口径统一成「不存在即 404」。
    assertVisible: (actor, taskId) =>
      assertTaskVisibleProjection(dependencies.reads, dependencies.taskMembership, actor, taskId),
    requireOperator: (actor, taskId) =>
      requireTaskOperatorProjection(dependencies.reads, dependencies.taskMembership, actor, taskId),
    assertReplayVisible: (actor, sourceTaskId) =>
      dependencies.taskMembership.assertCanReplaySourceTask(actor, sourceTaskId),
    getMembers: (actor, taskId) =>
      taskMembersProjection(dependencies.reads, dependencies.taskMembership, actor, taskId),
    replaceMembers: (actor, taskId, body) =>
      replaceTaskMembersProjection(
        dependencies.reads,
        dependencies.taskMembership,
        actor,
        taskId,
        body,
      ),
    getReviewers: (actor, taskId) => dependencies.reviewers.get(actor, taskId),
    replaceReviewers: (actor, taskId, body) => dependencies.reviewers.replace(actor, taskId, body),
    async launchWorkflow(actor, task, context) {
      // 参与者自己做冻结快照（`loadAuthorized` 里含 `assertNotBuiltin`）、版本围栏、带候选的
      // 静态校验与 payload 解析，终端是根启动内核。
      // RFC-287 G7：JSON body 启动延后仓库准备——这一格只有路由自己知道（隔壁 multipart
      // 必须保持预物化，上传物要写进真工作树），所以判据不能放在内核里按 invoker 猜。
      return logged(
        'task.launch',
        context,
        null,
        () =>
          dependencies.launches.launch({
            actor,
            target: { kind: 'workflow', refId: task.workflowId, payload: task },
            invoker: { type: 'user', launchKind: 'direct-json' },
            resources: dependencies.resourceAuthorityFor(actor),
            deferRepoPreparation: true,
            context,
          }),
        (launched) => launched.id,
      )
    },
    async launchMultipart(request, actor, context) {
      return logged(
        'task.launch',
        context,
        null,
        () =>
          launchMultipartTask(
            {
              parseMultipart: dependencies.parseMultipart,
              reads: dependencies.reads,
              launches: dependencies.launches,
              resourceAuthorityFor: dependencies.resourceAuthorityFor,
            },
            request,
            actor,
            context,
          ),
        (launched) => launched.id,
      )
    },
    // 取消 / 复活：共用实现返回 void，路由契约要的是任务行，所以都要重读一遍。
    // RFC-530 correction: the one cancel-then-read use case (RFC-514), now that the digital-employee ports' `tasks`
    // default that also called it is gone — the daemon's digital employees cancel through this route.
    async cancel(taskId, context) {
      return logged('task.cancel', context, taskId, () =>
        cancelAndReadTask(
          {
            cancel: (id) =>
              dependencies.children.cancel({
                taskId: id,
                cause: { kind: 'user' },
                ...(context === null ? {} : { context }),
              }),
            read: (id) => dependencies.reads.loadTask(id),
          },
          taskId,
        ),
      )
    },
    // RFC-722: the deletion writes no committed event (the cascade drops the rows; the lifecycle facts survive as Event
    // Center records); the command's ids reach its log line only.
    delete: (taskId, context) =>
      logged('task.delete', context, taskId, () => dependencies.deleteTask(taskId)),
    async resume({ actor, taskId, context }) {
      return logged('task.resume', context, taskId, async () => {
        await resumeTaskAs(actor, taskId, context)
        const task = await dependencies.reads.loadTask(taskId)
        if (task === null) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
        return task
      })
    },
    async retry(input) {
      return logged('task.retry-node', input.context, input.taskId, () =>
        retryNodeProjection(
          {
            store,
            persistence: dependencies.persistence,
            activity: dependencies.activity,
            repositoryPreparationRetry: dependencies.repositoryPreparationRetry,
            assertResumableWorkspace,
            resumeTaskAs,
            cancelChildTaskForCascade,
            ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
            ...(dependencies.id === undefined ? {} : { id: dependencies.id }),
          },
          input,
        ),
      )
    },
    nodeRuns: (taskId) =>
      taskNodeRunsProjection(
        {
          reads: dependencies.reads,
          nodeRunPrompts,
          clarifyNav: dependencies.clarifyNav,
          memorySnapshots: dependencies.memorySnapshots,
        },
        taskId,
      ),
    diff: (taskId) =>
      taskDiffProjection(
        {
          reads: dependencies.reads,
          workspaceReads,
        },
        taskId,
      ),
    stdout: (taskId, nodeRunId) =>
      nodeRunStdoutProjection({ reads: dependencies.reads }, taskId, nodeRunId),
    events: (taskId, nodeRunId, options) =>
      nodeRunEventsProjection({ reads: dependencies.reads }, taskId, nodeRunId, { ...options }),
    assertManualExecutionAllowed: (actor, taskId) =>
      assertManualExecutionAllowedProjection(
        {
          reads: store.reads,
          resourceAuthorityFor: dependencies.resourceAuthorityFor,
        },
        actor,
        taskId,
      ),
    workflowSyncPreview: (actor, taskId) =>
      taskWorkflowSyncPreviewProjection(
        {
          reads: store.reads,
          activity: dependencies.activity,
          resourceAuthorityFor: dependencies.resourceAuthorityFor,
          canViewWorkflow: dependencies.canViewWorkflow,
          readWorkflow: dependencies.readWorkflow,
          validateHostWorkflow: dependencies.validateHostWorkflow,
        },
        actor,
        taskId,
      ),
    async syncWorkflow(input) {
      return logged('task.sync-workflow', input.context, input.taskId, () =>
        syncWorkflow(
          {
            store,
            persistence: dependencies.persistence,
            activity: dependencies.activity,
            resourceAuthorityFor: dependencies.resourceAuthorityFor,
            validateHostWorkflow: dependencies.validateHostWorkflow,
            canViewWorkflow: dependencies.canViewWorkflow,
            readWorkflow: dependencies.readWorkflow,
            assertResumableWorkspace,
            resumeTaskAs,
            ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
            ...(dependencies.id === undefined ? {} : { id: dependencies.id }),
          },
          input,
        ),
      )
    },
    repairOptions: (input) => repairs.repairOptions(input),
    // RFC-722: the repair's lifecycle events (its own transition and the resume it hands over to) carry the context's ids.
    applyRepair: (input) =>
      logged('task.repair', input.context, input.taskId, () => repairs.applyRepair(input)),
  }
  return Object.freeze({ ...operations, automaticRepair: repairs.automaticRepair })
}
