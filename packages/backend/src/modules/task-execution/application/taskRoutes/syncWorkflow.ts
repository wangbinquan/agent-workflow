// RFC-681 (RFC-294 S15 batch 4a) — `POST /api/tasks/:id/sync-workflow`, its seven gates and
// `GET /api/tasks/:id/workflow-sync` (the preview), moved from `infrastructure/taskRouteOperations.ts` (HEAD 68a8a1b0).
// The bodies are HEAD's; each statement became a call of the commands' ports (`application/ports/taskRouteCommands.ts`):
// the sync's serializable admission is the runner's, its callback inline with the session (the `task-not-syncable` 409
// still thrown inside it); the reads outside it and the rollback are the store's. The continuation safety is shared
// with the retry (`./retryNode.ts`).
import {
  allowedFromForTaskEvent,
  diffWorkflowForSync,
  isTaskWorkspaceUnbound,
  isWrapperKind,
  parseTriggerContextJson,
  type Task,
  type TaskStatus,
  type WorkflowSyncPreview,
} from '@agent-workflow/shared'
import type { WorkflowCatalogDetail } from '@/modules/resource-catalog/public/types'
import { assertNotBuiltin } from '@/modules/resource-catalog/public/types'
import { assertTriggerPreflight } from '@/modules/resource-catalog/public/queries'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { taskSubjectFromDefinition } from '../../domain/taskSubject'
import {
  builtinWorkflowSyncPreview,
  notSyncableWorkflowPreview,
} from '../../domain/workflowSyncPreview'
import { selectSyncRollbackTargets } from '../resumeRollbackTargets'
import { taskCommandEventIdentity } from '../taskCommandContext'
import { computeWorkflowSyncPreview } from '../workflowSyncPreviewQuery'
import type { Actor } from '../ports/actor'
import type { AgentLaunchResourceOperations } from '../ports/agentLaunchResourceOperations'
import type { NodeRunCheckpointSnapshot } from '../ports/nodeRunQueries'
import type { TaskExecutionResourceAuthority } from '../ports/taskExecutionResourceSnapshots'
import type { ActiveTaskExecutionParticipant } from '../ports/taskExecutionRuntimeParticipants'
import type {
  TaskRouteCommandReads,
  TaskWorkflowSyncDependencies,
} from '../ports/taskRouteCommands'
import type { TaskRouteOperations } from '../../public/commands'
import { assertRollbackBaselinesPresent, rollbackRunsForContinuation } from './retryNode'
import { frozenDefinitionOf, loadVisibleWorkflow, requireTaskRow } from './taskRouteGates'

type NodeRunRow = NodeRunCheckpointSnapshot

async function syncRunSummary(
  reads: Pick<TaskRouteCommandReads, 'listRunsWithCheckpoints' | 'runSelection' | 'producedPorts'>,
  taskId: string,
) {
  const runs = await reads.listRunsWithCheckpoints(taskId)
  const byNode = new Map<string, NodeRunRow[]>()
  for (const run of runs) {
    const existing = byNode.get(run.nodeId)
    if (existing === undefined) byNode.set(run.nodeId, [run])
    else existing.push(run)
  }
  const freshestDone = new Map<string, NodeRunRow>()
  const selection = reads.runSelection()
  for (const nodeId of byNode.keys()) {
    const selected = (
      await selection.familyHistory(taskId, { nodeId }, { topLevelOnly: true, statusIn: ['done'] })
    ).at(-1)
    const row = runs.find((run) => run.id === selected?.id)
    if (row !== undefined) freshestDone.set(nodeId, row)
  }
  const outputRows =
    freshestDone.size === 0
      ? []
      : await reads.producedPorts([...freshestDone.values()].map((row) => row.id))
  const ports = new Map<string, Set<string>>()
  for (const output of outputRows) {
    const existing = ports.get(output.nodeRunId)
    if (existing === undefined) ports.set(output.nodeRunId, new Set([output.portName]))
    else existing.add(output.portName)
  }
  const summary = new Map<
    string,
    {
      hasCompletedRun: boolean
      producedPorts: ReadonlySet<string>
      hasLiveWrapperState: boolean
    }
  >()
  for (const [nodeId, rows] of byNode) {
    const done = freshestDone.get(nodeId)
    const ids = new Set(rows.map((row) => row.id))
    summary.set(nodeId, {
      hasCompletedRun: done !== undefined,
      producedPorts: done === undefined ? new Set() : (ports.get(done.id) ?? new Set()),
      hasLiveWrapperState: rows.some(
        (row) =>
          (row.parentNodeRunId === null &&
            row.wrapperProgressJson !== null &&
            !['done', 'failed', 'exhausted'].includes(row.status)) ||
          (row.parentNodeRunId !== null &&
            ids.has(row.parentNodeRunId) &&
            !['done', 'failed', 'canceled', 'interrupted', 'skipped', 'exhausted'].includes(
              row.status,
            )),
      ),
    })
  }
  return summary
}

/**
 * RFC-359 AC-1（plan §5hn 之后的盘点，第 6 刀）—— `GET /api/tasks/:id/workflow-sync` 的预览，
 * 两个引擎共用一份。
 *
 * 域判据早就是共用的（`workflowSyncGateReason` / `diffWorkflowForSync` / 两个横幅构造器，W58 收的），
 * 分叉在**外层这几行**：合并前 SQLite 走可见性（`getWorkflow` + `canViewResource`），
 * PostgreSQL 走可启动性（`loadAuthorized({kind:'workflow-launch'})`）。
 *
 * **取可见性**——理由是 PG 那份自己的注释给的：它不得不在装载**之前**插一道内置工作流预检，
 * 因为「内置工作流在那里就被挡住，异常被下面的 catch 兜成 `workflow-deleted`——横幅内容
 * 直接是错的」。一个**预览**回答的是「同步会发生什么」，不是「我现在能不能启动它」；
 * 用可启动性去问这个问题，答案对内置工作流就是错的，只能再补一道前置门去绕。换成可见性之后
 * 那道门自然不需要——`computeWorkflowSyncPreview` 第一件事就是判 `workflow.builtin`。
 *
 * 另外两条门是 PostgreSQL 更强、合并时抬进来的：非工作流任务不给同步横幅，
 * 以及**进程内仍在跑**时报 `task-active`（此前 SQLite 的预览只看状态 + 工作树，
 * 一个刚重启守护进程、库里状态还没落定的任务会预览成可同步，点下去 409）。
 */
export async function taskWorkflowSyncPreviewProjection(
  dependencies: Readonly<{
    readonly reads: Pick<TaskRouteCommandReads, 'loadTask' | 'findTaskRow' | 'syncPreviewReads'>
    readonly activity: ActiveTaskExecutionParticipant
    readonly resourceAuthorityFor: (actor: Actor) => TaskExecutionResourceAuthority
    readonly canViewWorkflow: AgentLaunchResourceOperations['canViewWorkflow']
    readonly readWorkflow: AgentLaunchResourceOperations['readWorkflow']
    readonly validateHostWorkflow: AgentLaunchResourceOperations['validateHostWorkflow']
  }>,
  actor: Actor,
  taskId: string,
): Promise<WorkflowSyncPreview> {
  const task = await dependencies.reads.loadTask(taskId)
  if (task === null) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  const subject = taskSubjectFromDefinition(await requireTaskRow(dependencies.reads, taskId))
  // 非工作流任务（agent / workgroup / code-round）没有可同步的工作流定义。
  if (subject.kind !== 'workflow' && subject.kind !== 'digital-employee') {
    return notSyncableWorkflowPreview(task, 'workflow-deleted')
  }
  await dependencies.activity.awaitReleasedSettled(taskId)
  if (dependencies.activity.isActive(taskId)) {
    return notSyncableWorkflowPreview(task, 'task-active')
  }
  if (subject.kind === 'digital-employee') return builtinWorkflowSyncPreview(task, 1)
  const workflow = await dependencies.readWorkflow(task.workflowId)
  if (workflow === null) return notSyncableWorkflowPreview(task, 'workflow-deleted')
  if (!(await dependencies.canViewWorkflow(actor, workflow))) {
    return notSyncableWorkflowPreview(task, 'workflow-not-visible')
  }
  return await computeWorkflowSyncPreview(
    dependencies.reads.syncPreviewReads(),
    task,
    workflow,
    dependencies.resourceAuthorityFor(actor),
    dependencies.validateHostWorkflow,
  )
}

/**
 * RFC-359 AC-1（plan §5hn 之后的盘点，第 7 刀）—— `POST /api/tasks/:id/sync-workflow` 的
 * **前置门**，两个引擎共用一份。主体（快照改写 / 节点回滚 / 续跑）仍各自一份，
 * 它与 `resume` / `retry` 是同一套准入机制，归那一刀（见 plan「第 7 刀的勘察」）。
 *
 * 七道门按这个次序（合并前两侧各缺几道）：
 *   1. 任务存在 → 404；
 *   2. 非工作流任务（agent / workgroup / code-round）→ `task-host-sync-unsupported`；
 *   3. 内置工作流 → `builtin-readonly`（RFC-104：永远不可被手动 sync，**先于**状态 / 工作树，
 *      否则一个内置工作流的任务会因为「正在跑」而拿到 `task-not-syncable`，文案是错的）；
 *   4. 进程内仍在跑 → `task-not-syncable`（合并前只有 PostgreSQL 有）；
 *   5. 状态转移表 → `task-not-syncable`（合并前只有 PostgreSQL 在这一层有；
 *      SQLite 靠 `syncTaskWorkflow` 内部再判一次，门提前了、码不变）；
 *   6. 工作树 → `worktree-missing`，**含 `workspace_pruned_at`**（原 B4）：
 *      取 PostgreSQL 那一档，判据与 `delete` 那一刀一致——工作区已回收是确定的
 *      「这条路走不通」，让它穿过去到 resumeKick 才报，错误来得更晚、现场更难读；
 *   7. 工作流存在 → `workflow-deleted` 404、可见 → `workflow-not-visible` 404。
 *      **授权用可见性**，与第 6 刀的预览同一条判据（预览与写侧对「看不看得见」必须同口径，
 *      否则横幅说能同步、按钮回 404）。
 */
export async function assertTaskWorkflowSyncable(
  dependencies: Readonly<{
    readonly reads: Pick<TaskRouteCommandReads, 'loadTask' | 'findTaskRow'>
    readonly activity: ActiveTaskExecutionParticipant
    readonly canViewWorkflow: AgentLaunchResourceOperations['canViewWorkflow']
    readonly readWorkflow: AgentLaunchResourceOperations['readWorkflow']
  }>,
  actor: Actor,
  taskId: string,
): Promise<Readonly<{ task: Task; workflow: WorkflowCatalogDetail }>> {
  const task = await dependencies.reads.loadTask(taskId)
  if (task === null) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  const subject = taskSubjectFromDefinition(await requireTaskRow(dependencies.reads, taskId))
  if (subject.kind === 'digital-employee') assertNotBuiltin('workflow', { builtin: true })
  if (subject.kind !== 'workflow') {
    throw new ValidationError(
      'task-host-sync-unsupported',
      'agent/workgroup host tasks run a synthesized snapshot — there is no workflow to sync from',
    )
  }
  const workflow = await dependencies.readWorkflow(task.workflowId)
  if (workflow !== null) assertNotBuiltin('workflow', workflow)
  await dependencies.activity.awaitReleasedSettled(taskId)
  if (dependencies.activity.isActive(taskId)) {
    throw new ConflictError('task-not-syncable', `task '${taskId}' is actively running`)
  }
  if (!allowedFromForTaskEvent({ kind: 'sync-workflow' }).includes(task.status)) {
    throw new ConflictError('task-not-syncable', `task '${taskId}' is ${task.status}; cannot sync`)
  }
  if (isTaskWorkspaceUnbound(task.worktreePath) || task.workspaceState === 'pruned') {
    throw new ConflictError('worktree-missing', `task '${taskId}' has no live worktree`)
  }
  if (workflow === null) {
    throw new NotFoundError('workflow-deleted', `workflow '${task.workflowId}' no longer exists`)
  }
  if (!(await dependencies.canViewWorkflow(actor, workflow))) {
    throw new NotFoundError('workflow-not-visible', `workflow '${task.workflowId}' not found`)
  }
  return { task, workflow }
}

export async function syncWorkflow(
  dependencies: TaskWorkflowSyncDependencies,
  input: Parameters<TaskRouteOperations['syncWorkflow']>[0],
): Promise<Task> {
  // RFC-359 AC-1（plan §5hn 之后的盘点，第 7 刀）：七道前置门与 SQLite 共用**同一份**
  //（`assertTaskWorkflowSyncable`）。主体仍是这一侧自己的——它与 `resume` / `retry` 是同一套
  // 准入机制，归那一刀。
  await assertTaskWorkflowSyncable(
    {
      reads: dependencies.store.reads,
      activity: dependencies.activity,
      canViewWorkflow: dependencies.canViewWorkflow,
      readWorkflow: dependencies.readWorkflow,
    },
    input.actor,
    input.taskId,
  )
  const row = await requireTaskRow(dependencies.store.reads, input.taskId)
  const { authority, workflow } = await loadVisibleWorkflow(
    { resourceAuthorityFor: dependencies.resourceAuthorityFor },
    input.actor,
    row.workflowId,
  )
  if (workflow.version !== input.expectedVersion) {
    throw new ConflictError(
      'workflow-sync-preview-stale',
      `workflow advanced to v${workflow.version} since the preview (v${input.expectedVersion})`,
    )
  }
  const closureJson = await authority.resources.freezeCallClosure(authority, {
    id: workflow.id,
    definition: workflow.definition,
  })
  assertTriggerPreflight({
    root: workflow.definition,
    closureJson,
    source: parseTriggerContextJson(row.triggerContextJson),
  })
  const validation = await dependencies.validateHostWorkflow(workflow.definition)
  const validationErrors = validation.issues.filter(
    (issue) => (issue.severity ?? 'error') === 'error',
  )
  if (!validation.ok && validationErrors.length > 0) {
    throw new ValidationError('workflow-invalid', `workflow '${workflow.id}' is invalid`, {
      issues: validation.issues,
    })
  }
  const frozenDefinition = frozenDefinitionOf(row)
  const diff = diffWorkflowForSync(
    frozenDefinition,
    workflow.definition,
    await syncRunSummary(dependencies.store.reads, input.taskId),
  )
  if (!diff.differs) {
    throw new ConflictError(
      'workflow-sync-noop',
      `task '${input.taskId}' already uses that workflow definition`,
    )
  }
  if (diff.blockers.length > 0) {
    throw new ConflictError(
      'wrapper-structure-changed-with-live-state',
      diff.blockers.map((blocker) => blocker.detail).join('; '),
    )
  }

  // RFC-359 W8（判据缺口账本 —— ② sync 回滚）:被取消的**写**节点在 RFC-095 下是可再派发的,
  // 新定义会在同一棵工作树上从它继续跑,所以它上次被取消时写了一半的东西必须先回滚到
  // `pre_snapshot`。这一档 `children.resume` 永远够不着——`rollbackForResume` 用的是 **resume**
  // 选择器(只收 failed / interrupted),canceled 从不进它的集合。failed / interrupted 两档
  // 反过来由紧随其后的 `children.resume` 连同 native-session 租约围栏一并处理,本处不重复,
  // 免得在租约围栏之前就动工作树。判据本身复用 SQLite 的权威选择器
  // `selectSyncRollbackTargets`(每个节点最新的顶层行 + 状态过滤 + wrapper 豁免)。
  //
  // wrapper 豁免按 **旧** 定义判(RFC-109 impl-gate F2):一条 canceled 行要不要回滚取决于它
  // 跑的时候**是什么**——旧图里是 agent 写节点就回滚,是 wrapper 就放过(RFC-095 原地复活,
  // 回滚会把已完成的内层工作抹掉)。
  const frozenWrapperNodeIds = new Set(
    frozenDefinition.nodes.filter((node) => isWrapperKind(node.kind)).map((node) => node.id),
  )

  // The sync ends in a resume. Gate 6 above refuses an unbound or reclaimed workspace; the resume also refuses one that is being
  // reclaimed or gone from disk, which has to be known before the baseline check and the new definition are written.
  await dependencies.assertResumableWorkspace(input.taskId)

  const syncRuns = await dependencies.store.reads.listRunsWithCheckpoints(input.taskId)
  const syncRollbackRuns = await selectSyncRollbackTargets(syncRuns, ['canceled'], (nodeId) =>
    frozenWrapperNodeIds.has(nodeId),
  )
  // 跨行 all-or-nothing 预检(零副作用)先于准入 CAS:任一行的基线已被 gc prune 时,任务
  // 失败关闭而不是被推进 interrupted 之后才在半截回滚里发现。
  await assertRollbackBaselinesPresent(dependencies, {
    taskId: input.taskId,
    runs: syncRollbackRuns,
    allowedFrom: allowedFromForTaskEvent({ kind: 'sync-workflow' }),
    reason: 'syncTaskWorkflow',
    // RFC-722: an escalation in the sync's own call carries the request's ids (as its hand-over event does).
    context: input.context,
  })

  // RFC-109 F5 TOCTOU 复检:上面的校验 / diff 全是本地读,并发的 workflow PUT 可能在这个
  // 窗口里把版本推走。紧挨着准入 CAS 再断言一次,保证写进任务的永远是用户确认过的那一版。
  const liveVersion = (await dependencies.store.reads.workflowVersions(row.workflowId))[0]
  if (liveVersion?.version !== input.expectedVersion) {
    throw new ConflictError(
      'workflow-sync-preview-stale',
      `workflow advanced since validation; refresh and re-confirm`,
    )
  }

  const now = dependencies.now?.() ?? Date.now()
  const eventRef = await dependencies.store.transactions.serializable(async (session) => {
    const revision = await session.syncDefinition({
      taskId: input.taskId,
      expectedStatus: row.status,
      expectedLifecycleRevision: row.lifecycleEventRevision,
      snapshot: JSON.stringify(workflow.definition),
      sourceRevision: workflow.version,
      resourceClosure: closureJson,
      occurredAt: now,
    })
    if (revision === null) {
      throw new ConflictError(
        'task-not-syncable',
        `task '${input.taskId}' changed during workflow sync`,
      )
    }
    const identity = taskCommandEventIdentity(input.context)
    return await session.appendLifecycleTransition({
      taskId: input.taskId,
      lifecycleRevision: revision,
      previousStatus: row.status as TaskStatus,
      status: 'interrupted',
      errorSummary: row.errorSummary,
      occurredAt: now,
      identity,
      // RFC-359 W8：这是两段式准入的**内部交棒**，不是任务真的中断了——第二段
      // `children.resume` 的 `admitResume` 马上把它 CAS 回 pending。不打这个标记，
      // 三个只看「状态值是不是终态」的消费者会在 PG 上把「同步进行中」谎报成
      // 「任务已结束」（唤醒会话终态看门上的等待者 / 放掉子任务预算名额 / 发 task.done），
      // 而 SQLite 的一段式直接落 pending，一条都不会发生。
      continuationHandoff: true,
    })
  })
  await dependencies.store.publishAfterCommit(eventRef === null ? [] : [eventRef])
  // 准入拿下之后才动工作树(与 SQLite 的 `resumeKick` 同序:CAS 是命令准入的胜者,
  // 输的一方零副作用)。此时任务已在 `interrupted`,升级的 allowedFrom 随之收敛到它。
  await rollbackRunsForContinuation(dependencies, {
    taskId: input.taskId,
    runs: syncRollbackRuns,
    allowedFrom: ['interrupted'],
    reason: 'syncTaskWorkflow',
    context: input.context,
  })
  await dependencies.resumeTaskAs(input.actor, input.taskId, input.context)
  const updated = await dependencies.store.reads.loadTask(input.taskId)
  if (updated === null)
    throw new NotFoundError('task-not-found', `task '${input.taskId}' not found`)
  return updated
}
