import type { TaskExecutionPermitRegistry } from '../application/ports/taskExecutionPermits'
import { projectTaskMountReadRow } from './taskRepositorySql'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import { databaseContentText } from '@/platform/content/infrastructure/contentStore'
import { createNodeRunQueries } from './nodeRunQueries'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { TaskNodeRunClarifyNavPort } from '../composition/required-ports'
import type { WorkflowExecutionQueriesFactory, WorkflowReadSource } from './executionResourceReads'
import {
  type TaskReadRow,
  type WorkflowNameExpression,
  taskMountReadColumns,
  taskReadColumns,
  taskWorkflowNameSql,
} from './taskRepositorySql'

// RFC-359 AC-1（命名债收尾 §5hj）—— `/api/tasks` 这条经典路由面的**共用实现**。
//
// 它从 `postgresqlTaskRouteOperations.ts` 改名而来：文件里 22 个导出，**15 个被
// `sqliteTaskRouteOperations.ts` 直接消费**——它早就不是「PostgreSQL 的那一份」，
// 而是两个引擎共用的那一份，只有名字还钉在 PG 上。
//
// 与它成对的两个 provider **绑定**各自在自己的文件里，形状对称：
//   · `postgresqlTaskRouteOperations.ts` —— PG 绑定（依赖面 + 工厂）
//   · `sqliteTaskRouteOperations.ts`     —— SQLite 绑定
// 本文件只放实现，不放任何一侧的装配。
//

import {
  canonicalRepoKeysWire,
  CommitPushMetaSchema,
  NodeRunEventsResponseSchema,
  NodeRunSchema,
  StartTaskSchema,
  TaskListItemSchema,
  TaskSchema,
  TaskSummarySchema,
  clarifyNavKindForRoundStatus,
  isHumanReviewConclusion,
  isSingleRootRepository,
  parseTriggerContextJson,
  rejectRetiredStartTaskKeys,
  selectCurrentReviewRound,
  taskListOriginMatches,
  webhookTaskSourceLinkOf,
  type NodeRun,
  type Task,
  type TaskDiff,
  type TaskListItem,
  type TaskMembers,
  type TaskSummary,
} from '@agent-workflow/shared'
import { and, asc, count, desc, eq, gt, inArray, isNull, type SQL } from 'drizzle-orm'
import type { TaskDeletionCollaborationInTx } from '../application/ports/taskDeletionCollaboration'
import type { TaskDeletionObservationPort } from '../application/ports/taskStatisticsProjection'
import type { TaskDeletionEffects } from '../application/ports/taskDeletionContentEffects'
import { cancelAndReadTask } from '../application/digitalEmployeeExecution'
import {
  definitionHost,
  projectTaskSubject,
  taskReadSubjectFromDefinition,
  taskSubjectWorkflowVersion,
} from '../domain/taskSubject'
import type { TaskWorkgroupLaunchConfig } from '../domain/taskWorkgroupConfig'
import type { TaskArchivedEventsReader, TaskRouteListFilters } from '../public/types'
import type { TaskRouteOperations } from '../public/commands'

import { decodeTaskRepositoryMount } from './taskRepositoryCodec'

import {
  projectStoredTaskRepositorySummary,
  projectStoredTaskRepositorySurface,
} from './taskRepositorySurface'
import { taskWorkgroupConfigFromRow, taskWorkgroupLaunchSelection } from './taskWorkgroupConfig'

import type { Actor } from '../application/ports/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { AgentLaunchResourceOperations } from '../application/ports/agentLaunchResourceOperations'
import type { TaskExecutionResourceAuthority } from '../application/ports/taskExecutionResourceSnapshots'
import type { TaskMembershipOperationsPort } from '../application/ports/taskMembershipOperations'
import type { CollaborationRuntimeMechanics } from '../application/ports/collaborationRuntimeMechanics'
import type {
  TaskClarifyRepairPort,
  TaskReviewRepairPort,
} from '../application/ports/collaborationRepair'

import { branchTraceForTask } from '../application/branchTrace'
import type { RepositoryPreparationRetryCommand } from '../application/ports/taskAutoResumeCommand'
import type { TaskExecutionPersistence } from '../application/ports/taskExecutionPersistence'
import type {
  ActiveTaskExecutionParticipant,
  ChildTaskLifecycleParticipant,
} from '../application/ports/taskExecutionRuntimeParticipants'
import type { ChildResumeRuntime } from '../application/ports/taskExecutionTopology'
import type { SchedulerRuntimeTopology } from '../application/ports/taskExecutionTopology'
import { DrizzleBranchTraceSnapshotReader } from './branchTraceSnapshotReader'
import { createTaskAuthorizationQueries, type TaskMembershipSubquery } from './taskAuthorization'
import {
  defaultTaskListRowRef,
  taskListOwnershipScopeCondition,
} from './taskListPage/authorization'
import type { TaskExecutionLaunchParticipant } from '../application/launch/taskExecutionLaunchParticipant'
import type { TaskCommandContext } from '../application/ports/taskCommandContext'
import { loggedTaskCommand, taskCommandLog } from '../application/taskCommandContext'

import { readArchivedEvents } from '@/platform/background/eventsArchiveReader'

import { parsePortValidationFailuresJson } from '../application/portOutputValidation'
import { parseMultipartLaunch } from '@/platform/http/multipartLaunch'

import type { TaskReviewersPort } from '../application/ports/taskReviewers'
import type { TaskMemorySnapshotPort } from '../application/ports/taskMemorySnapshots'

import {
  selectRepositoryWorkspaceReadQueries,
  type RepositoryWorkspaceReadQueries,
} from '@/modules/source-control/public/queries'
import {
  compareNodeRunsForTimeline,
  deriveReviewRoundTiming,
} from '../application/reviewRoundTiming'
import { projectWorkflowSnapshotForRead } from '../domain/builtinWorkflowLayout'
import { loadTaskFailureCodes } from './taskDetailRead'

import { deleteTask } from './taskDelete'
import type { TasksListRealtimeTopic } from './realtimeTopics'
import { DomainError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { createInFlightCoalescer, type InFlightCoalescer } from '@/platform/contracts/inFlight'
import { Paths } from '@/platform/configuration/installationPaths'
import type { NodeRunPromptOperations } from '../application/ports/nodeRunPromptContent'
import { requireNodeRunPromptOperations } from '../application/nodeRunPrompt'
import { createTaskRepairOperations, type TaskRepairOperations } from '../application/taskRepair'
import type {
  TaskRouteCommandReads,
  TaskRouteCommandStore,
} from '../application/ports/taskRouteCommands'
import { retryNodeProjection } from '../application/taskRoutes/retryNode'
import {
  syncWorkflow,
  taskWorkflowSyncPreviewProjection,
} from '../application/taskRoutes/syncWorkflow'
import { assertManualExecutionAllowedProjection } from '../application/taskRoutes/taskRouteGates'
import { createTaskRouteCommandReads, createTaskRouteCommandStore } from './taskRouteCommandSession'
import { createTaskRepairStore } from './taskRepairStore'
import type { OwnerIdentityQueries } from '@/modules/identity-access/public/queries'

const TASK_DIFF_MAX_BYTES = 1024 * 1024
/**
 * RFC-311 T13 —— stdout 尾巴的两道闸。字节预算保持一个用户能记住的数字（1 MiB）；
 * 行数上限是内存侧的第二道闸（单行也可能很大）。
 */
export const STDOUT_TAIL_BUDGET_BYTES = 1024 * 1024
export const STDOUT_TAIL_ROW_CAP = 50_000
/** 截断必须**说出来**——静默丢日志会让人以为节点没输出过那段。 */
export const STDOUT_OMITTED_MARKER =
  '[… earlier output omitted: this view shows the most recent 1 MiB …]'

/**
 * RFC-359 AC-1（命名债收尾 §5hj）—— 路由面依赖的**中立**形状。
 *
 * 本文件里有三个共用函数（`loadVisibleWorkflow` / `syncWorkflow` /
 * `rollbackRunsForContinuation`）收整个依赖对象。它们此前收的是 PG 那个具名类型，
 * 而它们一行 PG 私有面都不碰——句柄只当 `PersistenceDb` 用。
 * PG 绑定的依赖面现在 `extends` 它、只把 `db` 收窄成 PG 客户端。
 * RFC-681：这三个函数已随任务路由的命令迁入 `application/taskRoutes/`，经命令端口
 *（`TaskRouteCommandStore`）取持久化；本接口只剩工厂用它装配命令端口（`taskRouteCommandStore`）。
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

type TaskRow = TaskReadRow

function parseJson(raw: string | null | undefined, fallback: unknown): unknown {
  if (raw === null || raw === undefined || raw === '') return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function parseStringRecord(raw: string): Record<string, string> {
  const parsed = parseJson(raw, {})
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

async function failedCode(
  db: PersistenceDb,
  task: Pick<TaskRow, 'id' | 'status' | 'failedNodeId'>,
): Promise<string | null | undefined> {
  if (task.status !== 'failed' || task.failedNodeId === null) return undefined
  return (await loadTaskFailureCodes(db, [task])).get(task.id) ?? null
}

/**
 * RFC-359 W7 —— 任务引用的工作流行（`name` / `builtin`）。
 *
 * 这两列**不是**装饰：`Task.workflowName` 是详情页、任务列表、sync 预览横幅显示的工作流名，
 * `builtin` 决定 `projectWorkflowSnapshotForRead` 要不要给框架内置宿主快照重新排版。此前这里
 * 恒写 `null` / 不排版，于是 PostgreSQL 部署上工作流名**永远空白**、agent / 工作组宿主任务的
 * 画布拿到的是未排版快照——而 SQLite 侧 `services/task.ts` 的 `getTask` 一直是
 * `leftJoin(workflows)` 取这两列的。`leftJoin` 语义保留：工作流已删（RFC-285 软链）时回 null，
 * 详情页照常渲染悬空引用。
 */
async function workflowIdentities(
  source: WorkflowReadSource,
  workflowIds: readonly string[],
): Promise<ReadonlyMap<string, Readonly<{ name: string; builtin: boolean; version: number }>>> {
  const wanted = [...new Set(workflowIds)].filter((id) => definitionHost(id) === null)
  if (wanted.length === 0) return new Map()

  const rows = await source
    .createWorkflowExecutionQueries(source.db)
    .summaries(wanted)
    .then((rows) =>
      rows.map((row) => ({
        id: row.id,
        name: row.name,
        builtin: row.builtin,
        version: row.version,
      })),
    )
  return new Map(
    rows.map((row) => [
      row.id,
      { name: row.name, builtin: row.builtin === true, version: row.version },
    ]),
  )
}

/**
 * RFC-359 W7（判据缺口账本 01a / 01b）—— 内置工作流只读锁要判的那一行。
 *
 * SQLite 侧 `assertManualExecutionAllowed` / `assertTaskSyncable` 都会
 * `assertNotBuiltin('workflow', workflow)`，PostgreSQL 侧两处都没有：同一个内置工作流在 PG
 * 部署上可被手动执行、可被 sync，在 SQLite 上是 403 `builtin-readonly`。判据只需要
 * `workflows.builtin`，而 `TaskExecutionWorkflowSnapshot` 不带这一列，所以按 SQLite 的
 * `getWorkflow` 同款直接读行；行不存在（工作流已删，RFC-285 软链）时回 null，调用方与
 * SQLite 一致地不拦。
 */
export async function builtinCandidateWorkflow(
  source: WorkflowReadSource,
  workflowId: string,
): Promise<Readonly<{ builtin: boolean; version: number }> | null> {
  return (await workflowIdentities(source, [workflowId])).get(workflowId) ?? null
}

async function taskProjection(source: WorkflowReadSource, row: TaskRow): Promise<Task> {
  const db = source.db
  const { taskSpaceNodes } = tablesOf(db)
  const { taskRepositoryMounts: taskRepos } = tablesOf(db)
  const [repoRows, nodeRows, failureCode, identities] = await Promise.all([
    db
      .select(taskMountReadColumns(db))
      .from(taskRepos)
      .where(eq(taskRepos.taskId, row.id))
      .orderBy(asc(taskRepos.ordinal))
      .then((rows) => rows.map(projectTaskMountReadRow)),
    db
      .select({ path: taskSpaceNodes.nodePath })
      .from(taskSpaceNodes)
      .where(eq(taskSpaceNodes.taskId, row.id)),
    failedCode(db, row),
    workflowIdentities(
      source,
      taskReadSubjectFromDefinition(row).kind === 'workflow' ? [row.workflowId] : [],
    ),
  ])
  const identity = identities.get(row.workflowId)
  const repository = projectStoredTaskRepositorySurface(
    row,
    repoRows.map(decodeTaskRepositoryMount),
    nodeRows.map((node) => node.path),
  )
  const trigger = parseTriggerContextJson(row.triggerContextJson)
  const sourceLink = trigger.kind === 'ok' ? webhookTaskSourceLinkOf(trigger.value) : null
  return TaskSchema.parse({
    id: row.id,
    name: row.name,
    ...projectTaskSubject(taskReadSubjectFromDefinition(row), identity?.name ?? null),
    workflowSnapshot: projectWorkflowSnapshotForRead(
      parseJson(row.workflowSnapshot, null),
      row.definitionOrigin === 'platform',
    ),
    workflowVersion: taskSubjectWorkflowVersion(
      taskReadSubjectFromDefinition(row),
      row.workflowVersion ?? null,
    ),
    repoPath: repository.repoPath,
    repoUrl: repository.repoUrl,
    cachedRepoId: repository.cachedRepoId,
    worktreePath: repository.worktreePath,
    workspaceState:
      row.workspacePrunedAt !== null
        ? 'pruned'
        : row.workspacePruningAt !== null
          ? 'pruning'
          : 'available',
    baseBranch: repository.baseBranch,
    branch: repository.branch,
    workingBranch: repository.workingBranch,
    autoCommitPush: row.autoCommitPush,
    baseCommit: repository.baseCommit,
    status: row.status,
    inputs: parseStringRecord(row.inputs),
    maxDurationMs: row.maxDurationMs,
    maxTotalTokens: row.maxTotalTokens,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    errorSummary: row.errorSummary,
    errorMessage: row.errorMessage,
    ...(failureCode === undefined ? {} : { failureCode }),
    failedNodeId: row.failedNodeId,
    expiresAt: row.expiresAt,
    deletedAt: row.deletedAt,
    schemaVersion: row.schemaVersion,
    gitUserName: row.gitUserName ?? null,
    gitUserEmail: row.gitUserEmail ?? null,
    repoCount: repository.repoCount,
    repos: repository.repos,
    spaceNodes: repository.spaceNodes,
    repoGroupId: repository.repoGroupId,
    repoGroupName: repository.repoGroupName,
    scheduledTaskId: row.scheduledTaskId ?? null,
    workgroupId: row.workgroupId ?? null,
    workgroupName: taskWorkgroupConfigFromRow(row).launch.workgroupName,
    goal: taskWorkgroupConfigFromRow(row).launch.goal,
    sourceAgentId: row.sourceAgentId ?? null,
    spaceKind: row.spaceKind,
    parentTaskId: row.parentTaskId ?? null,
    parentNodeRunId: row.parentNodeRunId ?? null,
    invocationDepth: row.invocationDepth ?? 0,
    sourceAgentName: row.sourceAgentName ?? null,
    codeRoundId: row.codeRoundId ?? null,
    digitalEmployeeCaseId: row.digitalEmployeeCaseId ?? null,
    webhookSourceLink: sourceLink,
  })
}

/**
 * RFC-359 AC-1（plan §5hn 之后的盘点，第 3 刀）—— `GET /api/tasks/:id` 的行投影，
 * 两个引擎共用一份。等价性由 `rfc359-w7-task-route-conformance` 的 A1 / A2 作证。
 */
export async function loadTaskProjection(
  source: WorkflowReadSource,
  taskId: string,
): Promise<Task | null> {
  return await loadTask(source, taskId)
}

export async function loadTask(source: WorkflowReadSource, taskId: string): Promise<Task | null> {
  const db = source.db
  const { tasks } = tablesOf(db)
  const rows = await db.select(taskReadColumns(db)).from(tasks).where(eq(tasks.id, taskId)).limit(1)
  return rows[0] === undefined ? null : await taskProjection(source, rows[0])
}

function summaryProjection(
  row: TaskListRow,
  openAlertCount: number,
  failureCode: string | null | undefined,
  workflowName: string | null,
): TaskSummary {
  const repository = projectStoredTaskRepositorySummary(row)
  return TaskSummarySchema.parse({
    id: row.id,
    name: row.name,
    workflowId: row.workflowId,
    workflowName,
    repoPath: repository.repoPath,
    repoUrl: repository.repoUrl,
    cachedRepoId: repository.cachedRepoId,
    status: row.status,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    errorSummary: row.errorSummary,
    ...(failureCode === undefined ? {} : { failureCode }),
    repoCount: repository.repoCount,
    openAlertCount,
    scheduledTaskId: row.scheduledTaskId ?? null,
    workgroupId: row.workgroupId ?? null,
    workgroupName: row.workgroupLaunch?.workgroupName ?? null,
    spaceKind: row.spaceKind,
    parentTaskId: row.parentTaskId ?? null,
    invocationDepth: row.invocationDepth ?? 0,
    sourceAgentName: row.sourceAgentName ?? null,
    sourceAgentId: row.sourceAgentId ?? null,
    codeRoundId: row.codeRoundId ?? null,
  })
}

/**
 * RFC-359 W57：归属范围判据走 `taskListPage/authorization.ts` 的**唯一一份**（同一个 bounded
 * context 内，直接用）。此前这里是仓里第七份手写副本，而且是 **provider 专属**的那一份——
 * 正是本 RFC 要消灭的形状：同一条授权判据，PostgreSQL 上一份、别处一份，谁漂了都表现为
 * 「用户看见不该看见的任务」或「丢掉本该看见的」。
 *
 * `shared` 那一支两边写法不同但等价：这里原本写 `IS DISTINCT FROM`，共享那份写
 * `or(isNull(owner), ne(owner, me))`——SQL 三值逻辑下同义（`owner IS NULL` 时 `ne` 是 NULL
 * 而不是真，所以必须并上 `isNull`）。三态由 `rfc357-task-list-authorization` 钉住。
 */
function visibilityCondition(
  db: PersistenceDb,
  memberTaskIds: TaskMembershipSubquery,
  visibility: NonNullable<TaskRouteListFilters['visibility']>,
): SQL<unknown> {
  return taskListOwnershipScopeCondition(
    db,
    memberTaskIds,
    defaultTaskListRowRef(db),
    visibility.actorUserId,
    visibility.scope,
  )
}

/**
 * RFC-357 —— `/api/tasks` 列表只投这些列。
 *
 * 之前是裸 `db.select()`（全列），于是每次列表请求都把 `workflow_snapshot`（整份工作流
 * 定义 JSON）、`inputs`、`error_message`、`trigger_context_json` 一起搬过来，而
 * `summaryProjection` 一个都不读。RFC-311 audit L1-8 在 SQLite 侧修掉的是同一个形状，
 * 注释里记着「每行上百 KB」（`services/task.ts` 的 `listTaskSummaryRows`）；PostgreSQL
 * 适配器把它原样重新引入了一遍。列清单 = `summaryProjection` 消费的那些，加上函数体自己
 * 要用的 `failedNodeId` / `ownerUserId`。
 */
const TASK_LIST_COLUMNS = (db: object) => {
  const { tasks } = tablesOf(db)
  return {
    id: tasks.id,
    name: tasks.name,
    workflowId: taskReadColumns(db).workflowId,
    subjectKind: taskReadColumns(db).subjectKind,
    sourceId: taskReadColumns(db).sourceId,
    sourceName: taskReadColumns(db).sourceName,
    repoPath: taskReadColumns(db).repoPath,
    repoUrl: taskReadColumns(db).repoUrl,
    cachedRepoId: taskReadColumns(db).cachedRepoId,
    status: tasks.status,
    startedAt: tasks.startedAt,
    finishedAt: tasks.finishedAt,
    errorSummary: tasks.errorSummary,
    repoCount: taskReadColumns(db).repoCount,
    scheduledTaskId: taskReadColumns(db).scheduledTaskId,
    workgroupId: taskReadColumns(db).workgroupId,
    workgroupLaunch: taskWorkgroupLaunchSelection(db),
    spaceKind: taskReadColumns(db).spaceKind,
    parentTaskId: tasks.parentTaskId,
    invocationDepth: tasks.invocationDepth,
    sourceAgentName: taskReadColumns(db).sourceAgentName,
    sourceAgentId: taskReadColumns(db).sourceAgentId,
    codeRoundId: taskReadColumns(db).codeRoundId,
    failedNodeId: tasks.failedNodeId,
    ownerUserId: tasks.ownerUserId,
  } as const
}

type TaskListRow = {
  [K in Exclude<keyof ReturnType<typeof TASK_LIST_COLUMNS>, 'workgroupLaunch'>]: TaskReadRow[K]
} & { workflowName: string | null; workgroupLaunch: TaskWorkgroupLaunchConfig | null }

async function listRows(
  db: PersistenceDb,
  workflowName: WorkflowNameExpression,
  memberTaskIds: TaskMembershipSubquery,
  filters: TaskRouteListFilters,
): Promise<readonly TaskListRow[]> {
  const predicates: SQL<unknown>[] = []
  const { tasks, taskLaunchContexts: launch } = tablesOf(db)
  if (filters.status !== undefined) predicates.push(eq(tasks.status, filters.status))
  if (filters.workflowId !== undefined)
    predicates.push(eq(taskReadColumns(db).workflowId, filters.workflowId))
  if (filters.repoPath !== undefined)
    predicates.push(eq(taskReadColumns(db).repoPath, filters.repoPath))
  if (filters.catalogVisibility !== undefined) {
    predicates.push(eq(tasks.catalogVisibility, filters.catalogVisibility))
  }
  if (filters.scheduledTaskId !== undefined) {
    predicates.push(
      inArray(
        tasks.id,
        db
          .select({ taskId: launch.taskId })
          .from(launch)
          .where(eq(launch.scheduledTaskId, filters.scheduledTaskId)),
      ),
    )
  }
  if (filters.origin !== undefined) {
    const origins = taskListOriginMatches(filters.origin)
    if (origins !== null)
      predicates.push(
        inArray(
          tasks.id,
          db
            .select({ taskId: launch.taskId })
            .from(launch)
            .where(inArray(launch.launchOrigin, origins)),
        ),
      )
  }
  if (filters.topLevelOnly === true) predicates.push(isNull(tasks.parentTaskId))
  if (filters.parentTaskId !== undefined)
    predicates.push(eq(tasks.parentTaskId, filters.parentTaskId))
  if (filters.visibility !== undefined)
    predicates.push(visibilityCondition(db, memberTaskIds, filters.visibility))
  // 工作流名与行**同一次查询**取回（此前 PostgreSQL 侧是行一次、名字再一次批量）。
  // 列表上界 10k、首页每 10s 轮一次，少一次往返在 PG 上是实打实的；SQLite 侧本来就是这么写的。
  return await db
    .select({
      ...TASK_LIST_COLUMNS(db),
      workflowName: taskWorkflowNameSql(
        {
          subjectKind: taskReadColumns(db).subjectKind,
        },
        workflowName(db, taskReadColumns(db).workflowId),
      ),
    })
    .from(tasks)
    .where(predicates.length === 0 ? undefined : and(...predicates))
    .orderBy(desc(tasks.startedAt))
    .limit(filters.limit ?? 100)
}

async function listSummaries(
  db: PersistenceDb,
  workflowName: WorkflowNameExpression,
  memberTaskIds: TaskMembershipSubquery,
  filters: TaskRouteListFilters,
): Promise<readonly Readonly<{ summary: TaskSummary; ownerUserId: string | null }>[]> {
  const rows = await listRows(db, workflowName, memberTaskIds, filters)
  if (rows.length === 0) return []
  const ids = rows.map((row) => row.id)
  const { lifecycleAlerts } = tablesOf(db)
  // RFC-108 T22：整页告警数一次分组查询，列表才能不按行探测就渲染「卡住」徽标。
  const alertRows = await db
    .select({ taskId: lifecycleAlerts.taskId, value: count() })
    .from(lifecycleAlerts)
    .where(and(inArray(lifecycleAlerts.taskId, ids), isNull(lifecycleAlerts.resolvedAt)))
    .groupBy(lifecycleAlerts.taskId)
  const alerts = new Map(alertRows.map((row) => [row.taskId, Number(row.value)]))
  // RFC-357：一次批量，不是每个失败任务一次。`failedCode` 逐行发 `SELECT … FROM node_runs`
  // 的形状在 10k 上界的列表上就是 N+1；`loadTaskFailureCodes` 的函数体只有一次批量查询加
  // 一个纯函数挑选，两个 provider 共用。
  const failureCodes = await loadTaskFailureCodes(db, rows)
  return rows.map((row) => ({
    summary: summaryProjection(
      row,
      alerts.get(row.id) ?? 0,
      failureCodes.has(row.id) ? (failureCodes.get(row.id) ?? null) : undefined,
      row.workflowName,
    ),
    ownerUserId: row.ownerUserId ?? null,
  }))
}

/**
 * RFC-359 AC-1（plan §5hn 之后的盘点，第 3 刀）—— 任务列表的**并发单飞合并**，两个引擎共用一份。
 *
 * 为什么列表要单飞：首页每 10s 轮一次 `GET /api/tasks`，多标签页 + WS 失效风暴下同一形状的
 * 查询会同时到达好几份。它们查的是同一批行，合并成一次库访问即可。
 *
 * **合并键对整个 filters 对象做规范序列化**，不是手写字段清单——手写清单漏过一次
 *（RFC-301 加 `origin` 时没同步加进来，于是 `?origin=scheduled` 与 `?origin=api` 并发到达时
 * 后者收到前者的行），而漏的症状是「列表偶尔少几条 / 串了」，没人会当成 bug 报。
 * 回归防护见 `tests/rfc359-task-list-inflight-key.test.ts`。
 *
 * 合并表按**库句柄**分桶（`WeakMap`），所以两个引擎、两套测试夹具互不串台。
 */
const taskListFlights = new WeakMap<object, InFlightCoalescer<string, readonly TaskSummary[]>>()

function taskListFlight(db: PersistenceDb): InFlightCoalescer<string, readonly TaskSummary[]> {
  const owner = db as unknown as object
  const existing = taskListFlights.get(owner)
  if (existing !== undefined) return existing
  const created = createInFlightCoalescer<string, readonly TaskSummary[]>()
  taskListFlights.set(owner, created)
  return created
}

function taskListFlightKey(filters: TaskRouteListFilters): string {
  const canonical = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value
    if (Array.isArray(value)) return value.map(canonical)
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      if (record[key] === undefined) continue
      out[key] = canonical(record[key])
    }
    return out
  }
  return JSON.stringify(canonical(filters))
}

/**
 * RFC-359 AC-1（同上，第 3 刀）—— `GET /api/tasks` 的行投影，两个引擎共用一份。
 *
 * 行、工作流名一次查询取回；未解决告警数与失败码各一次批量（都不是按行探测）。
 * 等价性由 `rfc359-w7-task-route-conformance` 的 A3 / A4 作证。
 */
export async function taskListSummariesProjection(
  db: PersistenceDb,
  workflowName: WorkflowNameExpression,
  /** RFC-676: Collaboration's member task ids subquery (the ownership scope composes it). */
  memberTaskIds: TaskMembershipSubquery,
  filters: TaskRouteListFilters,
): Promise<readonly TaskSummary[]> {
  return await taskListFlight(db)(taskListFlightKey(filters), async () =>
    (await listSummaries(db, workflowName, memberTaskIds, filters)).map((row) => row.summary),
  )
}

/** RFC-359 AC-1（同上）—— `GET /api/tasks?include_owner=true` 的行投影，两个引擎共用一份。 */
/** RFC-567: the list projections also take Resource Catalog's workflow name fragment (RFC-676: and Collaboration's member
 * task ids subquery). */
type TaskListItemsDependencies = Readonly<{
  db: PersistenceDb
  owners: OwnerIdentityQueries
  workflowName: WorkflowNameExpression
  memberTaskIds: TaskMembershipSubquery
}>

export async function taskListItemsProjection(
  dependencies: TaskListItemsDependencies,
  filters: TaskRouteListFilters,
): Promise<readonly TaskListItem[]> {
  return await listItems(dependencies, filters)
}

export async function listItems(
  dependencies: TaskListItemsDependencies,
  filters: TaskRouteListFilters,
): Promise<readonly TaskListItem[]> {
  const rows = await listSummaries(
    dependencies.db,
    dependencies.workflowName,
    dependencies.memberTaskIds,
    filters,
  )
  if (rows.length === 0) return []
  const ownerIds = rows.map((row) => row.ownerUserId)
  const owners = await dependencies.owners.loadOwnerIdentities(ownerIds)
  const parentIds = rows.map((row) => row.summary.id)
  const { tasks } = tablesOf(dependencies.db)
  const childPredicates: SQL<unknown>[] = [inArray(tasks.parentTaskId, parentIds)]
  if (filters.visibility !== undefined) {
    childPredicates.push(
      visibilityCondition(dependencies.db, dependencies.memberTaskIds, filters.visibility),
    )
  }
  if (filters.catalogVisibility !== undefined) {
    childPredicates.push(eq(tasks.catalogVisibility, filters.catalogVisibility))
  }
  const childRows = await dependencies.db
    .select({ parentTaskId: tasks.parentTaskId, value: count() })
    .from(tasks)
    .where(and(...childPredicates))
    .groupBy(tasks.parentTaskId)
  const children = new Map(
    childRows.flatMap((row) =>
      row.parentTaskId === null ? [] : [[row.parentTaskId, Number(row.value)] as const],
    ),
  )
  return rows.map((row) =>
    TaskListItemSchema.parse({
      ...row.summary,
      ownerUserId: row.ownerUserId,
      owner: row.ownerUserId === null ? null : (owners.get(row.ownerUserId) ?? null),
      childCount: children.get(row.summary.id) ?? 0,
    }),
  )
}

/**
 * RFC-359 AC-1（plan §5hn 之后的盘点，第 4 刀）—— 任务的**访问门 + 成员四件**，两个引擎共用一份。
 *
 * 合并前这一族在两侧是两套：SQLite 转给 `modules/collaboration/infrastructure/taskCollab.ts`
 * 的中立实现，PostgreSQL 在本文件里另写了一份内联的。对读之后取 `taskCollab` 那一份——
 * 它**严格更全**：RFC-324 的观察者只读文案（PG 那份统一回泛化的 `not-task-member`）、
 * 与评审写同一把任务 FIFO 锁（`withTaskReviewMutationLock`，PG 那份只锁聚合根事务，
 * 成员变更与评审写可以交错）、锁内重读任务行（路由读到的行可能已过期）、
 * 以及提交后的 WS 重校验 + 列表广播。聚合根锁本身两份都有（RFC-359 W9 实测的
 * 32 并发 22.9% 冲突那条），所以取它不丢 PostgreSQL 的并发性质。
 *
 * **存在性口径统一成「不存在即 404」**（原 PG 那一档）。合并前 SQLite 取不到行就**不判**、
 * 静默放行，靠路由随后自己 404——两侧最终 HTTP 状态相同，但方法层面的契约不同：
 * 一道对不存在的 id 说「行」的门，在别的调用方手里就是个谎。
 */
async function taskAccessRow(
  db: PersistenceDb,
  taskId: string,
): Promise<Readonly<{ id: string; ownerUserId: string | null }>> {
  const { tasks } = tablesOf(db)
  const rows = await db
    .select({ id: tasks.id, ownerUserId: tasks.ownerUserId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1)
  const row = rows[0]
  if (row === undefined) {
    throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  }
  return row
}

/** 可见性门：全读权限直接放行；否则不存在与不可见同形（都 404）。 */
export async function assertTaskVisibleProjection(
  db: PersistenceDb,
  membership: TaskMembershipOperationsPort,
  actor: Actor,
  taskId: string,
): Promise<void> {
  if (actor.permissions.has('tasks:read:all')) return
  const task = await taskAccessRow(db, taskId)
  if (!(await membership.canViewTask(actor, task))) {
    throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  }
}

/** 操作权门：owner / collaborator / bypass 放行，observer 拿 RFC-324 的只读文案。 */
export async function requireTaskOperatorProjection(
  db: PersistenceDb,
  membership: TaskMembershipOperationsPort,
  actor: Actor,
  taskId: string,
): Promise<void> {
  await membership.requireTaskOperator(actor, await taskAccessRow(db, taskId))
}

/** 成员面板的读投影。 */
export async function taskMembersProjection(
  db: PersistenceDb,
  membership: TaskMembershipOperationsPort,
  actor: Actor,
  taskId: string,
): Promise<TaskMembers> {
  return await membership.getTaskMembers(actor, await taskAccessRow(db, taskId))
}

/** 成员面板的全量替换。 */
export async function replaceTaskMembersProjection(
  db: PersistenceDb,
  membership: TaskMembershipOperationsPort,
  actor: Actor,
  taskId: string,
  body: Parameters<TaskRouteOperations['replaceMembers']>[2],
): Promise<TaskMembers> {
  return await membership.updateTaskMembers(actor, await taskAccessRow(db, taskId), body)
}

/**
 * RFC-359 AC-1（plan §5hn 批次二 ⑥）—— multipart `POST /api/tasks` 的**唯一编排**，两个引擎共用。
 *
 * 形参刻意收窄到它真正用的三格（库句柄、启动参与者、鉴权句柄工厂），而不是整个路由依赖束：
 * SQLite 的路由依赖是另一个类型，收窄之后两侧都交得起，不必为了共用而把类型硬凑成一个。
 */
export interface TaskRouteMultipartLaunchDependencies {
  readonly db: PersistenceDb
  /** RFC-676: Collaboration's member task ids subquery (the source task's visibility composes it). */
  readonly memberTaskIds: TaskMembershipSubquery
  readonly launches: TaskExecutionLaunchParticipant
  readonly resourceAuthorityFor: (actor: Actor) => TaskExecutionResourceAuthority
}

export async function launchMultipartTask(
  dependencies: TaskRouteMultipartLaunchDependencies,
  request: Request,
  actor: Actor,
  context: TaskCommandContext,
): Promise<Task> {
  const parsedMultipart = await parseMultipartLaunch(request)
  const payload = parsedMultipart.payloadJson
  if (
    typeof payload === 'object' &&
    payload !== null &&
    Object.prototype.hasOwnProperty.call(payload, 'assignments')
  ) {
    throw new ValidationError(
      'assignments-removed',
      'RFC-099 removed per-node assignments; task members answer reviews/clarifications now',
    )
  }
  const retired = rejectRetiredStartTaskKeys(payload)
  if (retired !== null) {
    const clientOwnedGitIdentity = retired === 'gitUserName' || retired === 'gitUserEmail'
    throw new ValidationError(
      clientOwnedGitIdentity ? 'task-git-identity-client-owned' : 'start-task-path-retired',
      clientOwnedGitIdentity
        ? `RFC-320 derives Git commit identity from the task creator; remove '${retired}'`
        : `RFC-165 retired path-mode launches; remove '${retired}'`,
    )
  }
  const task = StartTaskSchema.safeParse(payload)
  if (!task.success) {
    throw new ValidationError('task-invalid', 'invalid task payload', {
      issues: task.error.issues,
    })
  }
  if (task.data.sourceTaskId !== undefined) {
    const visible = await createTaskAuthorizationQueries(
      dependencies.db,
      dependencies.memberTaskIds,
    ).canViewTask({
      subject: {
        userId: actor.user.id,
        canReadAllTasks: actor.permissions.has('tasks:read:all'),
      },
      taskId: task.data.sourceTaskId,
    })
    if (!visible) {
      throw new NotFoundError('task-not-found', `task ${task.data.sourceTaskId} not found`)
    }
  }
  // RFC-359 AC-1（plan §5hn 批次二 ⑥）：**两个引擎共用这一条 multipart 路**。
  //
  // 此前这里手拼了一遍「冻结快照 → 版本围栏 → 静态校验 → 启动输入契约 → 根内核」，
  // 而那正是启动参与者工作流臂**逐字在做**的事——同一件事的第二份写法，
  // 于是每补一道门就要记得补两处（批次二 ④ 的启动输入契约、批次二 ⑥ 的候选上下文，
  // 两次都是只补了一处才被基线照出来）。现在这条路只负责**解析 multipart 与路由级门**
  //（`assignments` / 退役键 / `sourceTaskId` 可见性），其余交给参与者。
  //
  // 上传分片只交 `parts`：上传声明与体积上限由参与者从**冻结快照** + `configPath` 派生。
  return await dependencies.launches.launch({
    actor,
    target: { kind: 'workflow', refId: task.data.workflowId, payload: task.data },
    invoker: { type: 'user', launchKind: 'direct-multipart' },
    resources: dependencies.resourceAuthorityFor(actor),
    uploads: { parts: parsedMultipart.parts },
    context,
  })
}

function commitPush(raw: string | null) {
  const value = parseJson(raw, null)
  const parsed = CommitPushMetaSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/**
 * RFC-359 AC-1（plan §5hn 之后的盘点，第 1 刀）—— **任务 node-runs 投影的唯一实现**，两个引擎共用。
 *
 * 形参收窄到它真正用的那一格（库句柄），而不是整个路由依赖束：SQLite 的路由依赖是另一个类型，
 * 收窄之后两侧都交得起，不必为了共用而把类型硬凑成一个（与 `launchMultipartTask` 同一条判据）。
 *
 * 合并前的等价性由 `rfc359-w5hn-task-read-route-provider-parity` 作证：同一批
 * `node_runs` / `doc_versions` / `clarify_rounds` 播种下，两个引擎投影出的响应体逐字相同
 * （变异实证：把 PG 侧 `reviewNavKind = 'awaiting'` 改成 `null`，当场红）。
 */
export async function taskNodeRunsProjection(
  dependencies: Readonly<{
    db: PersistenceDb
    /** RFC-568: Resource Catalog's workflow read factory (the task detail read names the task's workflow). */
    createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
    /** RFC-526: the deployment's prompt operations (required; the route operations give theirs). */
    nodeRunPrompts: NodeRunPromptOperations
    memorySnapshots: TaskMemorySnapshotPort
    clarifyNav: TaskNodeRunClarifyNavPort
  }>,
  taskId: string,
) {
  const nodeRunPrompts = dependencies.nodeRunPrompts
  requireNodeRunPromptOperations(nodeRunPrompts)
  const task = await loadTask(dependencies, taskId)
  if (task === null) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  const { docVersions } = tablesOf(dependencies.db)
  const { nodeRunOutputs } = tablesOf(dependencies.db)
  const [runRows, versions, latestRoundByRun] = await Promise.all([
    createNodeRunQueries(dependencies.db).listHistory({ taskId }),
    dependencies.db
      .select({
        reviewNodeRunId: docVersions.reviewNodeRunId,
        createdAt: docVersions.createdAt,
        versionIndex: docVersions.versionIndex,
        decision: docVersions.decision,
        decidedAt: docVersions.decidedAt,
        decidedBy: docVersions.decidedBy,
        itemIndex: docVersions.itemIndex,
        roundGeneration: docVersions.roundGeneration,
        reviewIteration: docVersions.reviewIteration,
      })
      .from(docVersions)
      .where(eq(docVersions.taskId, taskId)),
    dependencies.clarifyNav.latestRoundStatusByRun(taskId),
  ])
  const versionsByRun = new Map<string, typeof versions>()
  for (const version of versions) {
    const existing = versionsByRun.get(version.reviewNodeRunId)
    if (existing === undefined) versionsByRun.set(version.reviewNodeRunId, [version])
    else existing.push(version)
  }
  const runs: NodeRun[] = await Promise.all(
    runRows.map(async (row) => {
      const runVersions = versionsByRun.get(row.id) ?? []
      const timing = deriveReviewRoundTiming(row, runVersions)
      const currentRound = selectCurrentReviewRound(runVersions)
      let reviewNavKind: 'awaiting' | 'decided' | null = null
      if (currentRound !== null) {
        if (
          row.status === 'awaiting_review' &&
          currentRound.representative.decision === 'pending'
        ) {
          reviewNavKind = 'awaiting'
        } else if (isHumanReviewConclusion(currentRound.representative)) {
          reviewNavKind = 'decided'
        }
      }
      let clarifyNavKind = clarifyNavKindForRoundStatus(latestRoundByRun.get(row.id))
      if (
        clarifyNavKind === 'awaiting' &&
        (task.status === 'canceled' || task.status === 'failed')
      ) {
        clarifyNavKind = null
      }
      const display = {
        id: row.id,
        seq: row.seq,
        taskId: row.taskId,
        nodeId: row.nodeId,
        parentNodeRunId: row.parentNodeRunId,
        iteration: row.iteration,
        shardKey: row.shardKey,
        retryIndex: row.retryIndex,
        wgRound: row.wgRound ?? null,
        rerunCause: row.rerunCause ?? null,
        reviewIteration: row.reviewIteration,
        // RFC-354 — the frame (generation row + breadcrumb) for grouping / labels.
        containerRunId: row.containerRunId ?? null,
        scopePath: row.scopePath,
        status: row.status,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        pid: row.pid,
        exitCode: row.exitCode,
        errorMessage: row.errorMessage,
        failureCode: row.failureCode ?? null,
        childTaskId: row.childTaskId ?? null,
        supersededByReview: row.supersededByReview ?? null,
        rolledBack: row.rolledBack ?? null,
        promptText: await nodeRunPrompts.read(row),
        tokInput: row.tokInput,
        tokOutput: row.tokOutput,
        tokTotal: row.tokTotal,
        tokCacheCreate: row.tokCacheCreate,
        tokCacheRead: row.tokCacheRead,
        opencodeSessionId: row.opencodeSessionId,
        injectedMemories: dependencies.memorySnapshots.parseSnapshotJson(row.injectedMemoriesJson),
        portValidationFailures: parsePortValidationFailuresJson(row.portValidationFailuresJson),
        commitPush: commitPush(row.commitPushJson),
        reviewRoundStartedAt: timing?.roundStartedAt ?? null,
        reviewDecidedAt: timing?.decidedAt ?? null,
        reviewNavKind,
        clarifyNavKind,
      }
      return NodeRunSchema.parse(display)
    }),
  )
  // RFC-078 —— 评审行的时间线锚是它这一轮**内容**的时间，不是槽位首次打开时钉住的
  // `started_at`；没有这次重排，评审行会排在它所评审的产物**之前**。
  // RFC-395 II-pre：生产投影统一在这里按时间线排序，测试也直接覆盖这一条路径。
  runs.sort(compareNodeRunsForTimeline)
  const outputRows =
    runs.length === 0
      ? []
      : await dependencies.db
          .select()
          .from(nodeRunOutputs)
          .where(
            inArray(
              nodeRunOutputs.nodeRunId,
              runs.map((run) => run.id),
            ),
          )
  const branchTrace = await branchTraceForTask(
    new DrizzleBranchTraceSnapshotReader(dependencies.db),
    taskId,
  )
  return {
    runs,
    outputs: await Promise.all(
      outputRows.map(async (row) => ({
        nodeRunId: row.nodeRunId,
        port: row.portName,
        value: await databaseContentText(dependencies.db, row),
        kind: row.kind,
        ...(row.active === false ? { active: false } : {}),
      })),
    ),
    ...(branchTrace === undefined ? {} : { branchTrace }),
  }
}

async function assertNodeRunOwner(
  db: PersistenceDb,
  taskId: string,
  nodeRunId: string,
): Promise<void> {
  const { nodeRuns } = tablesOf(db)
  const rows = await db
    .select({ taskId: nodeRuns.taskId })
    .from(nodeRuns)
    .where(eq(nodeRuns.id, nodeRunId))
    .limit(1)
  if (rows[0]?.taskId !== taskId) {
    throw new NotFoundError(
      'node-run-not-found',
      `node_run '${nodeRunId}' not found under task '${taskId}'`,
    )
  }
}

/**
 * 任务纯读投影的共同依赖。
 *
 * `logsDir` 是归档事件的落盘根目录，缺省 `Paths.logsDir`；用例要一个可控目录时从这里给。
 * 这个旋钮此前只存在于 SQLite 那一份上（`services/task.ts` 的 `opts.logsDir`），
 * PostgreSQL 那份写死 `Paths.logsDir`——合并成一份后两个引擎同样可测。
 */
export interface TaskReadProjectionDependencies {
  readonly archivedEvents?: TaskArchivedEventsReader
  readonly db: PersistenceDb
  readonly logsDir?: string
}

/**
 * RFC-359 AC-1（plan §5hn 之后的盘点，第 2 刀）—— node-run 事件分页，两个引擎共用同一份。
 *
 * 归档（更旧）在前、库内活行在后，一路按 id 升序；`limit` 缺省 500、上限 1000（W7 把
 * PostgreSQL 从 1000 / 5000 拉齐到这份契约，前端的游标推进按条数判还有没有下一页，
 * 两侧不能各说各话）。等价性由 `rfc359-w5hn-task-read-route-provider-parity` 作证。
 */
export async function nodeRunEventsProjection(
  dependencies: TaskReadProjectionDependencies,
  taskId: string,
  nodeRunId: string,
  options: Readonly<{ since?: number; limit?: number }>,
) {
  await assertNodeRunOwner(dependencies.db, taskId, nodeRunId)
  const since = options.since ?? 0
  const limit = Math.min(options.limit ?? 500, 1000)
  const logsDir = dependencies.logsDir ?? Paths.logsDir
  const archived =
    dependencies.archivedEvents === undefined
      ? await readArchivedEvents(logsDir, taskId, nodeRunId, since, limit)
      : await dependencies.archivedEvents.read(taskId, nodeRunId, since, limit)
  const events = archived.map((event) => ({
    id: event.id,
    nodeRunId,
    ts: event.ts,
    kind: event.kind,
    payload: parseJson(event.payload, event.payload),
  }))
  const remaining = limit - events.length
  if (remaining > 0) {
    const lowerBound = events.at(-1)?.id ?? since
    const { nodeRunEvents } = tablesOf(dependencies.db)
    const rows = await dependencies.db
      .select()
      .from(nodeRunEvents)
      .where(and(eq(nodeRunEvents.nodeRunId, nodeRunId), gt(nodeRunEvents.id, lowerBound)))
      .orderBy(asc(nodeRunEvents.id))
      .limit(remaining)
    events.push(
      ...rows.map((row) => ({
        id: row.id,
        nodeRunId: row.nodeRunId,
        ts: row.ts,
        kind: row.kind,
        payload: parseJson(row.payload, row.payload),
      })),
    )
  }
  return NodeRunEventsResponseSchema.parse({ events, cursor: events.at(-1)?.id ?? null })
}

/**
 * RFC-359 AC-1（同上，第 2 刀）—— node-run 的 stdout **尾巴**，两个引擎共用同一份。
 *
 * RFC-311 T13 的保尾 + 有界读原样保留：库内倒序取到预算即停（那就是尾巴）；尾巴被库内
 * 填满则归档严格更旧、根本不读；没填满才读归档并给行数上限，上限命中时整段标为省略——
 * 归档读取器只能从头顺读、取不到它的尾巴，拿最旧的一段来充数比明说省略更误导。
 * `stderr` 不进这个视图（那个频道在 Events 页）。
 */
export async function nodeRunStdoutProjection(
  dependencies: TaskReadProjectionDependencies,
  taskId: string,
  nodeRunId: string,
): Promise<string> {
  await assertNodeRunOwner(dependencies.db, taskId, nodeRunId)
  const tail: string[] = []
  let bytes = 0
  let omitted = false
  const push = (value: string): boolean => {
    const size = Buffer.byteLength(value, 'utf8') + 1
    if (bytes + size > STDOUT_TAIL_BUDGET_BYTES) return false
    tail.push(value)
    bytes += size
    return true
  }
  const { nodeRunEvents } = tablesOf(dependencies.db)
  const rows = await dependencies.db
    .select({ payload: nodeRunEvents.payload, kind: nodeRunEvents.kind })
    .from(nodeRunEvents)
    .where(eq(nodeRunEvents.nodeRunId, nodeRunId))
    .orderBy(desc(nodeRunEvents.id))
    .limit(STDOUT_TAIL_ROW_CAP + 1)
  const capped = rows.length > STDOUT_TAIL_ROW_CAP
  for (const row of capped ? rows.slice(0, STDOUT_TAIL_ROW_CAP) : rows) {
    if (row.kind === 'stderr') continue
    if (!push(row.payload)) {
      omitted = true
      break
    }
  }
  if (capped) omitted = true
  if (!omitted) {
    const archived =
      dependencies.archivedEvents === undefined
        ? await readArchivedEvents(
            dependencies.logsDir ?? Paths.logsDir,
            taskId,
            nodeRunId,
            0,
            STDOUT_TAIL_ROW_CAP + 1,
          )
        : await dependencies.archivedEvents.read(taskId, nodeRunId, 0, STDOUT_TAIL_ROW_CAP + 1)
    if (archived.length > STDOUT_TAIL_ROW_CAP) {
      omitted = true
    } else {
      for (let index = archived.length - 1; index >= 0; index -= 1) {
        const row = archived[index]!
        if (row.kind === 'stderr') continue
        if (!push(row.payload)) {
          omitted = true
          break
        }
      }
    }
  }
  tail.reverse()
  const body = tail.join('\n')
  return omitted ? `${STDOUT_OMITTED_MARKER}\n${body}` : body
}

/**
 * RFC-359 AC-1（同上，第 2 刀）—— 任务工作树的累计 diff，两个引擎共用同一份。
 *
 * 单根仓库（唯一成员挂根，前 RFC-066 的字节基线）：先查 base commit（缺 → 409），
 * 再查工作树（不是 git 工作树 → 410），然后回 `worktreeDiff` 的 1 MiB 封顶结果。
 * **检查次序不能调**：两门同时失败时必须先报 409——「任务在准备阶段就没成」是主因，
 * 工作树在不在是次要信息（`rfc359-w5hn-task-read-route-provider-parity` 专门钉了这一格）。
 *
 * 410 的文案**分两句说**：目录根本不存在 / 目录还在但已不是有效的 git 仓库（源仓被移动或
 * 删除，链接工作树的 gitdir 指针悬空）。这是两种完全不同的现场，用户要据此决定是重建工作树
 * 还是去找源仓。合并前 PostgreSQL 那一份把两种压成一句泛化的 `is unavailable`，SQLite 分得清
 * ——取 SQLite 这份，因为信息严格更多。
 *
 * 多仓（RFC-066 PR-B T12）：按 `repoIndex` 顺序逐仓对各自的 `base_commit` 出 diff，
 * 每段冠一行 `# === Repo: <挂载路径> ===`（RFC-248 D15 的规范 key，与结构化 diff 同源），
 * 空 diff 的仓不出头。只读成员不进任务 diff（RFC-248 D11）。坏分片（缺 base / 目录没了 /
 * 已不是 git 仓）逐个跳过，不为一个坏分片短掉整次调用；但**一个可用的都没有时报 409**，
 * 而不是回一个空 diff——「没东西可比」与「比过了没有改动」在用户面前是两件事。
 * 总预算同为 1 MiB，与单仓分支共用的 `worktreeDiff` 一样按字符串长度记账。
 */
export async function taskDiffProjection(
  dependencies: Readonly<{
    db: PersistenceDb
    /** RFC-568: Resource Catalog's workflow read factory (the task detail read names the task's workflow). */
    createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
    /** RFC-527: required (the route operations give theirs). */
    workspaceReads: RepositoryWorkspaceReadQueries
  }>,
  taskId: string,
): Promise<TaskDiff> {
  const task = await loadTask(dependencies, taskId)
  if (task === null) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  const workspaceReads = selectRepositoryWorkspaceReadQueries(dependencies.workspaceReads)
  if (isSingleRootRepository(task.repos.map((repo) => repo.mountPath))) {
    if (task.baseCommit === null) {
      throw new DomainError(
        'task-no-base-commit',
        `task '${taskId}' has no base commit recorded; cannot compute diff`,
        'conflict',
      )
    }
    // `existsSync` 不够：工作树目录可以比它的源仓活得久（源仓被移动 / 删除），留下一个
    // git 解析不了的目录。在这里探一次，把 `git diff` 那份 600 行的 `--no-index` 用法转储
    // 换成一个干净的 410。
    if (!(await workspaceReads.isGitWorkTree(task.worktreePath))) {
      throw new DomainError(
        'task-worktree-missing',
        (await workspaceReads.exists(task.worktreePath))
          ? `worktree '${task.worktreePath}' is no longer a valid git repository (its source repo was moved or deleted); cannot compute diff`
          : `worktree '${task.worktreePath}' does not exist; cannot compute diff`,
        'gone',
      )
    }
    const result = await workspaceReads.worktreeDiff(task.worktreePath, task.baseCommit)
    return { ...result, baseCommit: task.baseCommit }
  }

  // 多仓：父工作树目录必须在（它是 runtime 子进程的 cwd）。
  if (!(await workspaceReads.exists(task.worktreePath))) {
    throw new DomainError(
      'task-worktree-missing',
      `worktree '${task.worktreePath}' does not exist; cannot compute diff`,
      'gone',
    )
  }
  const candidates: (typeof task.repos)[number][] = []
  for (const repo of task.repos) {
    if (
      repo.baseCommit !== null &&
      repo.baseCommit !== '' &&
      (await workspaceReads.exists(repo.worktreePath))
    )
      candidates.push(repo)
  }
  const valid = await Promise.all(
    candidates.map((repo) => workspaceReads.isGitWorkTree(repo.worktreePath)),
  )
  const usable = candidates.filter((_, index) => valid[index] === true)
  if (usable.length === 0) {
    throw new DomainError(
      'task-no-base-commit',
      `task '${taskId}' has no repo with a recorded base commit; cannot compute diff`,
      'conflict',
    )
  }
  const labels = canonicalRepoKeysWire(task.repos)
  const labelOf = new Map(task.repos.map((repo, index) => [repo, labels[index] ?? '.']))
  let diff = ''
  let truncated = false
  for (const repo of usable) {
    if (repo.readonly === true) continue
    const value = await workspaceReads.gitDiffSnapshot(repo.worktreePath, repo.baseCommit as string)
    if (value === '') continue
    const header = `# === Repo: ${labelOf.get(repo) ?? '.'} ===\n`
    const remaining = TASK_DIFF_MAX_BYTES - diff.length
    if (remaining <= 0) {
      truncated = true
      break
    }
    if (header.length >= remaining) {
      // 连表头都放不下——能写多少写多少然后收手。
      diff += header.slice(0, remaining)
      truncated = true
      break
    }
    diff += header
    const bodyBudget = TASK_DIFF_MAX_BYTES - diff.length
    if (value.length > bodyBudget) {
      diff += value.slice(0, bodyBudget)
      truncated = true
      break
    }
    diff += value
    if (!diff.endsWith('\n')) diff += '\n'
  }
  return { diff, baseCommit: null, truncated }
}

/**
 * RFC-681 —— the task route commands' reads on the root handle, with the task detail projection and the workflow
 * identity that stay here with the read projections (RFC-682 moves them). The factory below and the commands' tests
 * build the commands' ports with these two.
 */
export function taskRouteCommandReads(source: WorkflowReadSource): TaskRouteCommandReads {
  return createTaskRouteCommandReads({
    ...source,
    loadTask: (taskId) => loadTask(source, taskId),
    workflowIdentity: (workflowId) => builtinCandidateWorkflow(source, workflowId),
  })
}

/** RFC-681 —— the task route commands' whole store (transactions, reads, workspace effects, publication). */
export function taskRouteCommandStore(
  source: WorkflowReadSource & Readonly<{ historyRestrictions: HistoryRestrictionPort }>,
): TaskRouteCommandStore {
  return createTaskRouteCommandStore({
    ...source,
    loadTask: (taskId) => loadTask(source, taskId),
    workflowIdentity: (workflowId) => builtinCandidateWorkflow(source, workflowId),
  })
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
 */
export function createTaskRouteOperations(
  dependencies: TaskRouteOperationsDependencies,
): TaskRouteOperations & Pick<TaskRepairOperations, 'automaticRepair'> {
  const workspaceReads = selectRepositoryWorkspaceReadQueries(dependencies.workspaceReads)
  const nodeRunPrompts = dependencies.nodeRunPrompts
  requireNodeRunPromptOperations(nodeRunPrompts)
  // RFC-681: the commands' ports, bound to the route's root handle once.
  const store = taskRouteCommandStore(dependencies)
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
    store: createTaskRepairStore(dependencies.db),
    persistence: dependencies.persistence,
    activity: dependencies.activity,
    resumeTaskAs,
    collaborationRuntime: dependencies.repair.collaborationRuntime,
    clarify: dependencies.repair.clarify,
    review: dependencies.repair.review,
    appHome: dependencies.appHome ?? Paths.root,
    ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
    ...(dependencies.id === undefined ? {} : { id: dependencies.id }),
  })

  const operations: TaskRouteOperations = {
    nodeRunPrompts,
    archivedEvents: dependencies.archivedEvents,
    // 列表三件：筛选 / 倒序 / 告警数 / owner 身份 / 子任务数由 `rfc359-w7` 的 A1–A5 对拍锁住。
    list: (filters) =>
      taskListSummariesProjection(
        dependencies.db,
        dependencies.workflowName,
        dependencies.memberTaskIds,
        filters,
      ),
    listItems: (filters) =>
      listItems(
        {
          db: dependencies.db,
          owners: dependencies.owners,
          workflowName: dependencies.workflowName,
          memberTaskIds: dependencies.memberTaskIds,
        },
        filters,
      ),
    get: (taskId) => loadTask(dependencies, taskId),
    // 访问门 + 成员四件：存在性口径统一成「不存在即 404」。
    assertVisible: (actor, taskId) =>
      assertTaskVisibleProjection(dependencies.db, dependencies.taskMembership, actor, taskId),
    requireOperator: (actor, taskId) =>
      requireTaskOperatorProjection(dependencies.db, dependencies.taskMembership, actor, taskId),
    assertReplayVisible: (actor, sourceTaskId) =>
      dependencies.taskMembership.assertCanReplaySourceTask(actor, sourceTaskId),
    getMembers: (actor, taskId) =>
      taskMembersProjection(dependencies.db, dependencies.taskMembership, actor, taskId),
    replaceMembers: (actor, taskId, body) =>
      replaceTaskMembersProjection(
        dependencies.db,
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
              db: dependencies.db,
              memberTaskIds: dependencies.memberTaskIds,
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
            read: (id) => loadTask(dependencies, id),
          },
          taskId,
        ),
      )
    },
    delete: (taskId) =>
      deleteTask(dependencies.db, taskId, {
        executionPermits: dependencies.executionPermits,
        activity: dependencies.activity,
        effects: dependencies.effects,
        collaboration: dependencies.taskDeletionCollaboration,
        tasksList: dependencies.tasksList,
        ...(dependencies.taskDeletionObservation === undefined
          ? {}
          : { observation: dependencies.taskDeletionObservation }),
      }),
    async resume({ actor, taskId, context }) {
      return logged('task.resume', context, taskId, async () => {
        await resumeTaskAs(actor, taskId, context)
        const task = await loadTask(dependencies, taskId)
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
          db: dependencies.db,
          createWorkflowExecutionQueries: dependencies.createWorkflowExecutionQueries,
          nodeRunPrompts,
          clarifyNav: dependencies.clarifyNav,
          memorySnapshots: dependencies.memorySnapshots,
        },
        taskId,
      ),
    diff: (taskId) =>
      taskDiffProjection(
        {
          db: dependencies.db,
          createWorkflowExecutionQueries: dependencies.createWorkflowExecutionQueries,
          workspaceReads,
        },
        taskId,
      ),
    stdout: (taskId, nodeRunId) =>
      nodeRunStdoutProjection(
        { db: dependencies.db, archivedEvents: dependencies.archivedEvents },
        taskId,
        nodeRunId,
      ),
    events: (taskId, nodeRunId, options) =>
      nodeRunEventsProjection(
        { db: dependencies.db, archivedEvents: dependencies.archivedEvents },
        taskId,
        nodeRunId,
        { ...options },
      ),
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
            resumeTaskAs,
            ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
            ...(dependencies.id === undefined ? {} : { id: dependencies.id }),
          },
          input,
        ),
      )
    },
    repairOptions: (input) => repairs.repairOptions(input),
    applyRepair: (input) => repairs.applyRepair(input),
  }
  return Object.freeze({ ...operations, automaticRepair: repairs.automaticRepair })
}
