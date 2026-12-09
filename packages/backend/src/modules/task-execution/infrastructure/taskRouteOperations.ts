import type { TaskExecutionPermitRegistry } from '../application/ports/taskExecutionPermits'
import { projectTaskMountReadRow } from './taskRepositorySql'
import {
  taskAggregateWrite,
  createTaskDefinitionWriteParticipantInTx,
} from './taskDefinitionWriteParticipant'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import { databaseContentText } from '@/platform/content/infrastructure/contentStore'
import type { NodeRunCheckpointSnapshot } from '../application/ports/nodeRunQueries'
import { createNodeRunQueries } from './nodeRunQueries'
import { assertTaskHistoryExecutableInTx } from './taskRecoveryOperations'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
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
  WorkflowDefinitionSchema,
  allowedFromForTaskEvent,
  clarifyNavKindForRoundStatus,
  diffWorkflowForSync,
  isHumanReviewConclusion,
  isSingleRootRepository,
  isTaskWorkspaceUnbound,
  isTerminalNodeRunStatus,
  isWrapperKind,
  migrateWorkflowDefinitionToLatest,
  nodeKindParticipatesInRetryCascade,
  parseTriggerContextJson,
  rejectRetiredStartTaskKeys,
  selectCurrentReviewRound,
  taskListOriginMatches,
  webhookTaskSourceLinkOf,
  type NodeRun,
  type NodeRunStatus,
  type Task,
  type TaskDiff,
  type TaskListItem,
  type TaskMembers,
  type TaskStatus,
  type TaskSummary,
  type WorkflowDefinition,
  type WorkflowSyncPreview,
} from '@agent-workflow/shared'
import { and, asc, count, desc, eq, gt, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { TaskDeletionCollaborationInTx } from '../application/ports/taskDeletionCollaboration'
import type { TaskDeletionObservationPort } from '../application/ports/taskStatisticsProjection'
import type { TaskDeletionEffects } from '../application/ports/taskDeletionContentEffects'
import { nodeRunMintIdentityForSlot } from '../application/nodeRunMintIdentity'
import { cancelAndReadTask } from '../application/digitalEmployeeExecution'
import { hasTaskRollbackCheckpoint } from '../domain/taskCheckpointRollback'
import {
  definitionHost,
  isTurnEngineTaskSubject,
  projectTaskSubject,
  taskSubjectFromDefinition,
  taskReadSubjectFromDefinition,
  taskSubjectWorkflowVersion,
} from '../domain/taskSubject'
import type { TaskWorkgroupLaunchConfig } from '../domain/taskWorkgroupConfig'
import {
  builtinWorkflowSyncPreview,
  notSyncableWorkflowPreview,
} from '../domain/workflowSyncPreview'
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

import type {
  FrozenTaskExecutionResourceSnapshot,
  WorkflowCatalogDetail,
} from '@/modules/resource-catalog/public/types'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'

import { branchTraceForTask } from '../application/branchTrace'
import { nextRetryIndex } from '../application/nextRetryIndex'
import type { RepositoryPreparationRetryCommand } from '../application/ports/taskAutoResumeCommand'
import type { TaskExecutionPersistence } from '../application/ports/taskExecutionPersistence'
import type {
  ActiveTaskExecutionParticipant,
  ChildTaskLifecycleParticipant,
} from '../application/ports/taskExecutionRuntimeParticipants'
import type { ChildResumeRuntime } from '../application/ports/taskExecutionTopology'
import { sourceTerminationRevivalError } from '../domain/sourceTermination'
import type { SchedulerRuntimeTopology } from '../application/ports/taskExecutionTopology'
import { DrizzleBranchTraceSnapshotReader } from './branchTraceSnapshotReader'
import { createNodeRunMintParticipantInTx } from './nodeRunMintParticipant'
import { createTaskAuthorizationQueries, type TaskMembershipSubquery } from './taskAuthorization'
import {
  defaultTaskListRowRef,
  taskListOwnershipScopeCondition,
} from './taskListPage/authorization'
import { DrizzleTaskRollbackQueries } from './taskRollbackQueries'
import type { TaskExecutionLaunchParticipant } from '../application/launch/taskExecutionLaunchParticipant'
import type { TaskCommandContext } from '../application/ports/taskCommandContext'
import {
  loggedTaskCommand,
  taskCommandEventIdentity,
  taskCommandLog,
} from '../application/taskCommandContext'

import { readArchivedEvents } from '@/platform/background/eventsArchiveReader'
import {
  appendTaskLifecycleTransitionCommittedEvent,
  appendTaskNodeStatusesCommittedEvent,
} from './taskLifecycleCommittedEvents'
import { withSerializableTaskExecution } from './taskLifecycleTransaction'
import { withTaskExecutionAggregateWrite } from './ownedTaskExecution'

import { parsePortValidationFailuresJson } from '../application/portOutputValidation'
import { parseMultipartLaunch } from '@/platform/http/multipartLaunch'

import type { TaskReviewersPort } from '../application/ports/taskReviewers'
import type { TaskMemorySnapshotPort } from '../application/ports/taskMemorySnapshots'

import {
  selectRepositoryWorkspaceReadQueries,
  type RepositoryWorkspaceReadQueries,
} from '@/modules/source-control/public/queries'
import { assertTriggerPreflight } from '@/modules/resource-catalog/public/queries'
import { loadRollbackTargetFrom, rollbackNodeRunWorktrees } from './nodeRollback'
import { snapshotMissingDetail } from '../domain/nodeRunRollbackOutcome'
import {
  compareNodeRunsForTimeline,
  deriveReviewRoundTiming,
} from '../application/reviewRoundTiming'
import { assertNotBuiltin } from '@/modules/resource-catalog/public/types'
import { computeWorkflowSyncPreview } from '../application/workflowSyncPreviewQuery'
import { selectSyncRollbackTargets } from '../application/resumeRollbackTargets'
import { projectWorkflowSnapshotForRead } from '../domain/builtinWorkflowLayout'
import { loadTaskFailureCodes } from './taskDetailRead'
import { createWorkflowSyncPreviewReads } from './workflowSyncPreviewReads'

import { deleteTask } from './taskDelete'
import type { TasksListRealtimeTopic } from './realtimeTopics'
import {
  ConflictError,
  DomainError,
  NotFoundError,
  ValidationError,
} from '@/platform/errors/domainErrors'
import { createInFlightCoalescer, type InFlightCoalescer } from '@/platform/contracts/inFlight'
import { createLogger } from '@/platform/logging/logger'
import { Paths } from '@/platform/configuration/installationPaths'
import { killStaleRunProcessTree } from '@/platform/execution/local/process'
import type { NodeRunPromptOperations } from '../application/ports/nodeRunPromptContent'
import { requireNodeRunPromptOperations } from '../application/nodeRunPrompt'

import { assertFrozenTaskTriggerPreflight } from './frozenTaskTriggerPreflight'
import { createRunSelectionReader } from './runSelection/table/reader'
import { createTaskRepairOperations, type TaskRepairOperations } from '../application/taskRepair'
import { createTaskRepairStore } from './taskRepairStore'
import type { OwnerIdentityQueries } from '@/modules/identity-access/public/queries'

const log = createLogger('task-execution.postgresql-task-routes')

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
const RETRYABLE_TASK_STATUSES = [
  'done',
  'failed',
  'canceled',
  'interrupted',
  'awaiting_review',
  'awaiting_human',
] as const satisfies readonly TaskStatus[]

/**
 * RFC-359 AC-1（命名债收尾 §5hj）—— 路由面依赖的**中立**形状。
 *
 * 本文件里有三个共用函数（`loadVisibleWorkflow` / `syncWorkflow` /
 * `rollbackRunsForContinuation`）收整个依赖对象。它们此前收的是 PG 那个具名类型，
 * 而它们一行 PG 私有面都不碰——句柄只当 `PersistenceDb` 用。
 * PG 绑定的依赖面现在 `extends` 它、只把 `db` 收窄成 PG 客户端。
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
type NodeRunRow = NodeRunCheckpointSnapshot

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

export async function requireTaskRow(db: PersistenceDb, taskId: string): Promise<TaskRow> {
  const { tasks } = tablesOf(db)
  const rows = await db.select(taskReadColumns(db)).from(tasks).where(eq(tasks.id, taskId)).limit(1)
  const row = rows[0]
  if (row === undefined) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  return row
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

function workflowLaunchSnapshot(snapshots: readonly FrozenTaskExecutionResourceSnapshot[]) {
  const snapshot = snapshots[0]
  if (snapshot?.kind !== 'workflow-launch') {
    throw new Error('task-execution-resource-kind-mismatch:workflow-launch')
  }
  return snapshot.workflow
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

function definitionOf(value: unknown): WorkflowDefinition {
  return migrateWorkflowDefinitionToLatest(WorkflowDefinitionSchema.parse(value))
}

async function syncRunSummary(db: PersistenceDb, taskId: string) {
  const { nodeRunOutputs } = tablesOf(db)
  const runs = await createNodeRunQueries(db).listWithCheckpoints({ taskId })
  const byNode = new Map<string, NodeRunRow[]>()
  for (const run of runs) {
    const existing = byNode.get(run.nodeId)
    if (existing === undefined) byNode.set(run.nodeId, [run])
    else existing.push(run)
  }
  const freshestDone = new Map<string, NodeRunRow>()
  const selection = createRunSelectionReader(db)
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
      : await db
          .select({ nodeRunId: nodeRunOutputs.nodeRunId, portName: nodeRunOutputs.portName })
          .from(nodeRunOutputs)
          .where(
            inArray(
              nodeRunOutputs.nodeRunId,
              [...freshestDone.values()].map((row) => row.id),
            ),
          )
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
 * RFC-359 AC-1（第 13 刀）—— `assertManualExecutionAllowed` 的**唯一**实现，两个引擎共用。
 *
 * 合并之前这是 `TaskRouteOperations` 这一对里三处真分叉之一：SQLite 那半是本地 27 行
 *（`getTask` + bun:sqlite 的同步读 `.all()[0]` 取 `workgroup_config_json` + `getWorkflow`
 * 判内置），PostgreSQL 那半多一道**工作流当前可见 / 仍在**的判据（`rfc359-w7` 的 B3 当年
 * 就是为这条差异开的账）。
 *
 * **取强的那一半**：内置判据两侧本来就有，多出来的那道门回答的是「这个工作流现在还在不在、
 * 我还看不看得见」——手动执行要按当前定义跑，工作流已被删 / 已不可见时放行只会在更靠后的
 * 地方炸，而且两个引擎给出的答案不一样，正是本 RFC 要消灭的形状。
 *
 * 依赖面刻意只收两样（库句柄 + 授权工厂），好让两条组合根都交得起——PG 那侧在
 * `dependencies.launch.resourceAuthorityFor`，SQLite 那侧在 `dependencies.resourceAuthorityFor`，
 * 同一个东西、两个位置。
 */
export async function assertManualExecutionAllowedProjection(
  dependencies: Readonly<{
    readonly db: PersistenceDb
    /** RFC-568: Resource Catalog's workflow read factory (the task detail read names the task's workflow). */
    readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
    readonly resourceAuthorityFor: (actor: Actor) => TaskExecutionResourceAuthority
  }>,
  actor: Actor,
  taskId: string,
): Promise<void> {
  const task = await loadTask(dependencies, taskId)
  if (task === null) return
  const frozenTask = await requireTaskRow(dependencies.db, taskId)
  const subject = taskSubjectFromDefinition(frozenTask)
  const kind = subject.kind
  if (kind === 'agent' || kind === 'code-round') return
  if (
    kind === 'workgroup' &&
    !isTurnEngineTaskSubject(subject, taskWorkgroupConfigFromRow(frozenTask).launch.mode)
  ) {
    return
  }
  // 合成定义沿用宿主存在时的只读错误；不再读取 catalog 占位行。
  if (kind !== 'workflow') assertNotBuiltin('workflow', { builtin: true })
  // 判据缺口账本 01a —— 内置工作流不可被手动执行（403 `builtin-readonly`）。
  const candidate = await builtinCandidateWorkflow(dependencies, task.workflowId)
  if (candidate !== null) assertNotBuiltin('workflow', candidate)
  const authority = dependencies.resourceAuthorityFor(actor)
  workflowLaunchSnapshot(
    await authority.resources.loadAuthorized(authority, [
      { kind: 'workflow-launch', workflowId: task.workflowId },
    ]),
  )
}

export async function loadVisibleWorkflow(
  dependencies: Readonly<{
    readonly resourceAuthorityFor: (actor: Actor) => TaskExecutionResourceAuthority
  }>,
  actor: Actor,
  workflowId: string,
) {
  const authority = dependencies.resourceAuthorityFor(actor)
  return {
    authority,
    workflow: workflowLaunchSnapshot(
      await authority.resources.loadAuthorized(authority, [
        { kind: 'workflow-launch', workflowId },
      ]),
    ),
  }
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
    readonly db: PersistenceDb
    /** RFC-568: Resource Catalog's workflow read factory (the task detail read names the task's workflow). */
    readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
    readonly activity: ActiveTaskExecutionParticipant
    readonly resourceAuthorityFor: (actor: Actor) => TaskExecutionResourceAuthority
    readonly canViewWorkflow: AgentLaunchResourceOperations['canViewWorkflow']
    readonly readWorkflow: AgentLaunchResourceOperations['readWorkflow']
    readonly validateHostWorkflow: AgentLaunchResourceOperations['validateHostWorkflow']
  }>,
  actor: Actor,
  taskId: string,
): Promise<WorkflowSyncPreview> {
  const task = await loadTask(dependencies, taskId)
  if (task === null) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  const subject = taskSubjectFromDefinition(await requireTaskRow(dependencies.db, taskId))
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
    createWorkflowSyncPreviewReads(dependencies.db),
    task,
    workflow,
    dependencies.resourceAuthorityFor(actor),
    dependencies.validateHostWorkflow,
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// RFC-359 W8 —— retry / syncWorkflow 共用的三件事：冻结溯源预检、快照基线判据、
// 被取消写节点的工作树回滚。其中**冻结溯源预检已经合一**：两个 provider 都调
// 触发预检（RFC-477 起在 resource-catalog `domain/triggerPreflight.ts`）之上的 `assertFrozenTaskTriggerPreflight`
// （RFC-359 W8 收掉了那对逐字相同的私有副本）。另外两件里，`selectSyncRollbackTargets` 仍在
// `services/task.ts`；快照基线丢失与存活子进程的升级，`services/task.ts` 那份随测试专用的 resume
// 入口在 RFC-424 删除，下面这份是 retry / sync 唯一的实现（resume 的在
// `childTaskLifecycleParticipant.ts` 的 `markUnsafeResume`）。
// ─────────────────────────────────────────────────────────────────────────────

/** RFC-359 W8 —— MR/PR 终结栅栏的透传（SQLite 侧由准入 CAS 抛出同名码）。 */
function assertNotSourceTerminated(task: Pick<TaskRow, 'id' | 'sourceTerminationFence'>): void {
  const code = sourceTerminationRevivalError(task.sourceTerminationFence)
  if (code === null) return
  throw new ConflictError(
    code,
    `task '${task.id}' is fenced by an MR/PR ${task.sourceTerminationFence} event`,
  )
}

/**
 * RFC-098 WP-9 —— 承诺要恢复的基线已被 gc prune：失败关闭。任务落 `failed`
 * （`errorSummary='snapshot-lost'` / `'live-child-survived'`），调用方拿 409。返回 `never`。
 */
async function escalateUnsafeContinuation(
  dependencies: Pick<TaskRetryDependencies, 'db' | 'persistence' | 'now' | 'id'>,
  input: Readonly<{
    taskId: string
    run: Pick<NodeRunRow, 'id' | 'nodeId'>
    allowedFrom: readonly TaskStatus[]
    code: 'snapshot-lost' | 'live-child-survived'
    detail: string
    reason: string
  }>,
): Promise<never> {
  const now = dependencies.now?.() ?? Date.now()
  await dependencies.persistence.runtimeLifecycle.trySet({
    taskId: input.taskId,
    to: 'failed',
    allowedFrom: [...input.allowedFrom],
    // 来源可能已经是终态（retry 的准入门放行 done/failed/canceled/… 六档），所以这条
    // 「终态→failed」的升级必须显式允许覆写终态，否则升级会被生命周期内核静默丢掉。
    allowTerminal: true,
    extra: {
      finishedAt: now,
      errorSummary: input.code,
      errorMessage: input.detail,
      failedNodeId: input.run.nodeId,
    },
    now,
    reason: `${input.reason}:${input.code}`,
  })
  await dependencies.persistence.recoveryAdministration.recordEvent({
    id: dependencies.id?.() ?? ulid(),
    taskId: input.taskId,
    nodeRunId: input.run.id,
    actor: 'system',
    kind: input.code,
    reason: input.detail,
    beforeJson: JSON.stringify({ status: 'pending' }),
    afterJson: JSON.stringify({ status: 'failed' }),
    createdAt: now,
  })
  throw new ConflictError(input.code, input.detail)
}

/**
 * 副作用为零的**跨行**快照存在性预检（RFC-108 T7 AR-17 的同口径实现）：每一条要回滚的行的
 * `pre_snapshot` 都必须还能解析成一个 commit，否则失败关闭。`checkOnly` 只跑
 * `git cat-file`，不碰任何工作树，所以它可以安全地放在准入 CAS **之前**。
 */
async function assertRollbackBaselinesPresent(
  dependencies: Pick<TaskRetryDependencies, 'db' | 'persistence' | 'now' | 'id'>,
  input: Readonly<{
    taskId: string
    runs: readonly NodeRunRow[]
    allowedFrom: readonly TaskStatus[]
    reason: string
  }>,
): Promise<void> {
  // 没记过任何快照的行在 resume 口径下本来就是「什么都不动」，连 git 都不会跑到——
  // 提前滤掉，别为最常见的那条路径多发一次 rollback-target 查询。
  const candidates = input.runs.filter((run) => hasTaskRollbackCheckpoint(run.rollback, false))
  if (candidates.length === 0) return
  const target = await loadRollbackTargetFrom(
    new DrizzleTaskRollbackQueries(dependencies.db),
    input.taskId,
  )
  if (target === null) return
  for (const run of candidates) {
    const outcome = await rollbackNodeRunWorktrees(target, run.rollback, { checkOnly: true }, log)
    const detail = snapshotMissingDetail(outcome)
    if (detail !== null) {
      await escalateUnsafeContinuation(dependencies, {
        taskId: input.taskId,
        run,
        allowedFrom: input.allowedFrom,
        code: 'snapshot-lost',
        detail: `node_run ${run.id} (node ${run.nodeId}) pre-snapshot is missing from the object database (pruned by gc?): ${detail}`,
        reason: input.reason,
      })
    }
  }
}

/**
 * 真回滚：先把该行可能还活着的运行时子进程组杀掉，再把工作树重置回它开跑前的快照。
 *
 * 与 SQLite 的 `reapRunBeforeWorktreeReset` 的差别只有一处，且是**刻意**的：held native
 * session 租约的围栏与修复留在紧随其后的 `children.resume`
 * （`childTaskLifecycleParticipant.rollbackForResume` 对整棵任务做同一件事，
 * 且它持有 `RuntimeSessionLeaseOperations`）。本处只做 SQLite 在**没有**租约那一支的判据：
 * 杀不掉就失败关闭。
 */
async function rollbackRunsForContinuation(
  dependencies: Pick<TaskRetryDependencies, 'db' | 'persistence' | 'now' | 'id'>,
  input: Readonly<{
    taskId: string
    runs: readonly NodeRunRow[]
    allowedFrom: readonly TaskStatus[]
    reason: string
  }>,
): Promise<void> {
  if (input.runs.length === 0) return
  const target = await loadRollbackTargetFrom(
    new DrizzleTaskRollbackQueries(dependencies.db),
    input.taskId,
  )
  if (target === null) return
  for (const run of input.runs) {
    const killed = await killStaleRunProcessTree(run)
    if (killed === 'killed') {
      log.warn('stale runtime child group-killed before workspace rollback', {
        taskId: input.taskId,
        nodeRunId: run.id,
        pid: run.pid,
      })
    }
    if (killed === 'kill-failed') {
      await escalateUnsafeContinuation(dependencies, {
        taskId: input.taskId,
        run,
        allowedFrom: input.allowedFrom,
        code: 'live-child-survived',
        detail: `node_run ${run.id} child reap could not be proven (kill-failed, pid ${run.pid ?? '?'}); refusing to reset the worktree while a writer may still be alive`,
        reason: input.reason,
      })
    }
  }
  for (const run of input.runs) {
    const outcome = await rollbackNodeRunWorktrees(target, run.rollback, {}, log)
    const detail = snapshotMissingDetail(outcome)
    if (detail !== null) {
      await escalateUnsafeContinuation(dependencies, {
        taskId: input.taskId,
        run,
        allowedFrom: input.allowedFrom,
        code: 'snapshot-lost',
        detail: `node_run ${run.id} (node ${run.nodeId}) pre-snapshot is missing from the object database (pruned by gc?): ${detail}`,
        reason: input.reason,
      })
    }
  }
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
    readonly db: PersistenceDb
    /** RFC-568: Resource Catalog's workflow read factory (the task detail read names the task's workflow). */
    readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
    readonly activity: ActiveTaskExecutionParticipant
    readonly canViewWorkflow: AgentLaunchResourceOperations['canViewWorkflow']
    readonly readWorkflow: AgentLaunchResourceOperations['readWorkflow']
  }>,
  actor: Actor,
  taskId: string,
): Promise<Readonly<{ task: Task; workflow: WorkflowCatalogDetail }>> {
  const task = await loadTask(dependencies, taskId)
  if (task === null) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
  const subject = taskSubjectFromDefinition(await requireTaskRow(dependencies.db, taskId))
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

/**
 * RFC-359 AC-1（第 13 刀下）—— `syncWorkflow` 这条路**唯一**需要的依赖面。
 *
 * 比整个路由依赖窄得多，而且窄得有道理：合并之前 SQLite 那一侧走的是 `services/task.ts` 的
 * `syncTaskWorkflow`（160 行的第二份实现），换成共用这一份的前提就是它的依赖面得小到
 * **两条组合根都交得起**——尤其是 `server.ts` 那条**不装配完整 runtime** 的路
 *（与第 9 刀给 `retry`、第 10 刀给 `resume` 做的收窄同形）。
 *
 * 三格收窄：
 *   · `launch.resourceAuthorityFor` → `resourceAuthorityFor`（同一个东西，两个位置）；
 *   · `launch.agent.resources.validateHostWorkflow` → `validateHostWorkflow`（只用到这一个方法）；
 *   · `children` + `topology` + `resumeRuntimeFor` 三格 → 一个 `resumeTaskAs`
 *     （`retryNodeProjection` 早就是这个形状）。
 */
export interface TaskWorkflowSyncDependencies {
  readonly db: PersistenceDb
  /** RFC-568: Resource Catalog's workflow read factory (the task detail read, and the live version a sync re-checks). */
  readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
  readonly persistence: TaskExecutionPersistence
  readonly activity: ActiveTaskExecutionParticipant
  readonly resourceAuthorityFor: (actor: Actor) => TaskExecutionResourceAuthority
  readonly validateHostWorkflow: AgentLaunchResourceOperations['validateHostWorkflow']
  readonly canViewWorkflow: AgentLaunchResourceOperations['canViewWorkflow']
  readonly readWorkflow: AgentLaunchResourceOperations['readWorkflow']
  /** RFC-663: the sync's context reaches the resume admission it hands over to. */
  readonly resumeTaskAs: (
    actor: Actor,
    taskId: string,
    context?: TaskCommandContext | null,
  ) => Promise<void>
  readonly now?: () => number
  readonly id?: () => string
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
      db: dependencies.db,
      createWorkflowExecutionQueries: dependencies.createWorkflowExecutionQueries,
      activity: dependencies.activity,
      canViewWorkflow: dependencies.canViewWorkflow,
      readWorkflow: dependencies.readWorkflow,
    },
    input.actor,
    input.taskId,
  )
  const row = await requireTaskRow(dependencies.db, input.taskId)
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
  const frozenDefinition = definitionOf(parseJson(row.workflowSnapshot, null))
  const diff = diffWorkflowForSync(
    frozenDefinition,
    workflow.definition,
    await syncRunSummary(dependencies.db, input.taskId),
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

  const syncRuns = await createNodeRunQueries(dependencies.db).listWithCheckpoints({
    taskId: input.taskId,
  })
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
  })

  // RFC-109 F5 TOCTOU 复检:上面的校验 / diff 全是本地读,并发的 workflow PUT 可能在这个
  // 窗口里把版本推走。紧挨着准入 CAS 再断言一次,保证写进任务的永远是用户确认过的那一版。
  const liveVersion = (
    await dependencies
      .createWorkflowExecutionQueries(dependencies.db)
      .summaries([row.workflowId])
      .then((rows) => rows.map((row) => ({ version: row.version })))
  )[0]
  if (liveVersion?.version !== input.expectedVersion) {
    throw new ConflictError(
      'workflow-sync-preview-stale',
      `workflow advanced since validation; refresh and re-confirm`,
    )
  }

  const now = dependencies.now?.() ?? Date.now()
  const eventRef = await withSerializableTaskExecution(dependencies.db, async (tx) => {
    const revision = await createTaskDefinitionWriteParticipantInTx(tx).syncWorkflow({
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
    return await appendTaskLifecycleTransitionCommittedEvent(tx, {
      taskId: input.taskId,
      lifecycleRevision: revision,
      previousStatus: row.status as TaskStatus,
      status: 'interrupted',
      errorSummary: row.errorSummary,
      occurredAt: now,
      ...(identity === undefined ? {} : { identity }),
      // RFC-359 W8：这是两段式准入的**内部交棒**，不是任务真的中断了——第二段
      // `children.resume` 的 `admitResume` 马上把它 CAS 回 pending。不打这个标记，
      // 三个只看「状态值是不是终态」的消费者会在 PG 上把「同步进行中」谎报成
      // 「任务已结束」（唤醒会话终态看门上的等待者 / 放掉子任务预算名额 / 发 task.done），
      // 而 SQLite 的一段式直接落 pending，一条都不会发生。
      continuationHandoff: true,
    })
  })
  await publishCommittedEventsAfterCommit(dependencies.db, eventRef === null ? [] : [eventRef])
  // 准入拿下之后才动工作树(与 SQLite 的 `resumeKick` 同序:CAS 是命令准入的胜者,
  // 输的一方零副作用)。此时任务已在 `interrupted`,升级的 allowedFrom 随之收敛到它。
  await rollbackRunsForContinuation(dependencies, {
    taskId: input.taskId,
    runs: syncRollbackRuns,
    allowedFrom: ['interrupted'],
    reason: 'syncTaskWorkflow',
  })
  await dependencies.resumeTaskAs(input.actor, input.taskId, input.context)
  const updated = await loadTask(dependencies, input.taskId)
  if (updated === null)
    throw new NotFoundError('task-not-found', `task '${input.taskId}' not found`)
  return updated
}

function retryNodeIds(
  definition: WorkflowDefinition,
  targetNodeId: string,
  cascade: boolean,
): ReadonlySet<string> {
  const affected = new Set([targetNodeId])
  if (!cascade) return affected
  const adjacency = new Map<string, string[]>()
  for (const edge of definition.edges) {
    // RFC-359 AC-1（第 9 刀）：**wrapper 边界边不是数据流边，不参与重试级联**。
    //
    // `wrapper-output` 边由 `migrateWorkflowDefinitionToLatest` 从 wrapper 的
    // `outputBindings` 合成（`inner → wrapper`），`wrapper-input` 同理。它表达的是
    // 「这个内层端口喂 wrapper 的输出」，**不是**「wrapper 是要重跑的下游节点」。
    // 顺着它级联会给**容器自己**铸一条 failed 占位行，而那条占位行会盖住 wrapper
    // 那条可复活的 canceled / interrupted 行 ⇒ wrapper 从第 0 轮重来，而不是从中断处续跑
    // （正是 RFC-095 / RFC-098 B3 要防的形态）。
    //
    // 实撞：`rfc095-wrapper-canceled-revival` 在 retry 合一之后当场红——退役那份读的是
    // **未迁移**的原始快照（`edges: []`）所以撞不到，而边界边一旦落进快照（当前版本的定义
    // 都带），同一个坑对两个引擎都成立。
    if (edge.boundary !== undefined) continue
    const existing = adjacency.get(edge.source.nodeId)
    if (existing === undefined) adjacency.set(edge.source.nodeId, [edge.target.nodeId])
    else if (!existing.includes(edge.target.nodeId)) existing.push(edge.target.nodeId)
  }
  const pending = [targetNodeId]
  while (pending.length > 0) {
    const current = pending.pop()!
    for (const next of adjacency.get(current) ?? []) {
      if (affected.has(next)) continue
      affected.add(next)
      pending.push(next)
    }
  }
  return affected
}

/**
 * RFC-354 —— 级联占位行的继承源：**被点行所在帧**里该节点最新的顶层行。
 *
 * 帧 = `(container_run_id, iteration)`：wrapper 的那一代行 + 代内的轮次。级联要重新武装的
 * 是「用户正在重试的那一代」，所以先按帧过滤，再在帧内取 id 序最新的顶层行。
 *
 * 为什么不能只按纯 id 序取（这是 RFC-359 W8 修掉的实测缺口）：嵌套 wrapper 下同一个节点在
 * **不同代**里各有一条顶层行，而 id 序只反映铸造先后。loop 套 loop 时重试外层第 0 轮里的
 * 节点，纯 id 序会选中第 1 轮那一代的行，占位行于是继承了**别的 generation** 的
 * `container_run_id` —— 调度器在用户正在重试的那一帧里根本看不到这条新行，级联对当前帧
 * 静默失效，反倒把另一代无端重开。
 *
 * 帧内无行时回落到全行集（与 SQLite 的 `retryNode` 逐字同形）：下游节点可能住在外层作用域、
 * 或住在某个嵌套 wrapper 里由该 wrapper 自己的占位行重开，那时按老口径取最新顶层行即可。
 */
async function inheritanceSourceInFrame(
  db: PersistenceDb,
  rows: readonly NodeRunRow[],
  nodeId: string,
  frame: Readonly<{ containerRunId: string | null; iteration: number }>,
): Promise<NodeRunRow | undefined> {
  const existing = rows.filter((row) => row.nodeId === nodeId)
  const sameFrame = existing.filter(
    (row) => row.containerRunId === frame.containerRunId && row.iteration === frame.iteration,
  )
  const candidates = sameFrame.length > 0 ? sameFrame : existing
  const selection = createRunSelectionReader(db)
  const selected = (
    await selection.familyHistory(
      candidates[0]?.taskId ?? '',
      { nodeId, runIds: candidates.map((row) => row.id) },
      { topLevelOnly: true },
    )
  ).at(-1)
  return candidates.find((row) => row.id === selected?.id)
}

/**
 * RFC-243 §4.2 —— 子任务的父调用行**已经收场**时它的状态；否则 null。判据与 SQLite 的
 * `assertChildTaskDrivable` 逐字相同：不是子任务、没有父调用行、父调用行已不存在
 * （被删 / 老数据）都算可驱动。
 */
async function finalizedParentCallRowStatus(
  db: PersistenceDb,
  task: Pick<TaskRow, 'parentTaskId' | 'parentNodeRunId'>,
): Promise<string | null> {
  const callRowId = task.parentNodeRunId ?? null
  if ((task.parentTaskId ?? null) === null || callRowId === null) return null
  const { nodeRuns } = tablesOf(db)
  const rows = await db
    .select({ status: nodeRuns.status })
    .from(nodeRuns)
    .where(eq(nodeRuns.id, callRowId))
    .limit(1)
  const row = rows[0]
  if (row === undefined) return null
  return isTerminalNodeRunStatus(row.status as NodeRunStatus) ? row.status : null
}

/**
 * RFC-359 AC-1（第 9 刀）—— `retry` 这个动词**真正需要的**依赖面。
 *
 * 它是 `PostgresqlTaskRouteOperationsDependencies` 的一个子集，加上两处**收窄**：
 * 原来的 `children.resume` + `resumeRuntimeFor` + `topology` 三样只组合成一句
 * 「以这个 actor 把这个任务拉起来」，`children.cancel` 只用来「按父级联取消一个子任务」。
 * 收成两个端口之后，**没有装配完整 runtime 的组合根**（`server.ts` 那条）也接得上同一份实现
 * ——否则这一刀在那条路上根本落不了地。与第 8 刀给修复做的收窄同形。
 */
export interface TaskRetryDependencies {
  readonly historyRestrictions: HistoryRestrictionPort
  readonly db: PersistenceDb
  /** RFC-568: Resource Catalog's workflow read factory (the task detail read names the task's workflow). */
  readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
  readonly persistence: TaskExecutionPersistence
  readonly activity: ActiveTaskExecutionParticipant
  readonly repositoryPreparationRetry: RepositoryPreparationRetryCommand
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

export async function retryNodeProjection(
  dependencies: TaskRetryDependencies,
  input: Parameters<TaskRouteOperations['retry']>[0],
): Promise<Task> {
  const task = await requireTaskRow(dependencies.db, input.taskId)
  await dependencies.activity.awaitReleasedSettled(input.taskId)
  if (dependencies.activity.isActive(input.taskId)) {
    throw new ConflictError(
      'task-still-running',
      `task '${input.taskId}' has an active scheduler attached`,
    )
  }
  if (!RETRYABLE_TASK_STATUSES.includes(task.status as (typeof RETRYABLE_TASK_STATUSES)[number])) {
    throw new ConflictError(
      'task-still-running',
      `task '${input.taskId}' is ${task.status}; cancel it before retrying`,
    )
  }
  // 判据缺口账本 02（RFC-243 §4.2 子侧门）—— 父任务的调用行已经收场时，重跑这个子任务
  // 的产物没有任何人会去消费（父的 outputs / merge 源已经结算完）。SQLite 侧 `retryNode`
  // 走 `assertChildTaskDrivable`，PG 侧的 **resume** 有这道门（`assertResumeAdmission`）而
  // retry 没有——同一个子任务在 PG 上 resume 被拒、retry 却放行。
  const finalizedCallRow = await finalizedParentCallRowStatus(dependencies.db, task)
  if (finalizedCallRow !== null) {
    throw new ConflictError(
      'call-row-finalized',
      `task '${input.taskId}' is a child execution whose call node run already settled ` +
        `('${finalizedCallRow}'); retry the parent's call node instead`,
    )
  }

  const runs = await databaseSessionFor(dependencies.db).snapshotRead(async (tx) => {
    // Existence includes converted history. Only after the requested row belongs to this task
    // may the restriction provider decide whether it can participate in a retry.
    const { nodeRuns } = tablesOf(tx)
    const [requested] = await tx
      .select({ id: nodeRuns.id })
      .from(nodeRuns)
      .where(and(eq(nodeRuns.taskId, input.taskId), eq(nodeRuns.id, input.nodeRunId)))
      .limit(1)
    if (requested === undefined)
      throw new NotFoundError(
        'node-run-not-found',
        `node_run '${input.nodeRunId}' not found under task '${input.taskId}'`,
      )
    await assertTaskHistoryExecutableInTx(
      tx,
      dependencies.historyRestrictions,
      'retry',
      input.taskId,
      [input.nodeRunId],
    )
    return createNodeRunQueries(tx).listWithCheckpoints({ taskId: input.taskId })
  })
  const target = runs.find((row) => row.id === input.nodeRunId)
  if (target === undefined) {
    throw new NotFoundError(
      'node-run-not-found',
      `node_run '${input.nodeRunId}' not found under task '${input.taskId}'`,
    )
  }
  if (target.nodeId === '__repo_prep__') {
    // RFC-359 AC-1（第 9 刀）：**三道门随合并从退役那份移植过来**。合并前这条路只有一句
    // 「整条转交给 `RepositoryPreparationRetryCommand`」（它自己只认最新那一行），
    // 于是三种情形在 PostgreSQL 上都会**对一个已经准备好的任务重做准备**：
    //
    //   ① 被点的准备行已经 `done`（AC-16：对已有工作树的任务再物化一次）；
    //   ② 被点的是一条**过期**的准备行——自然序列 `r1 failed → r2 done → n1 failed` 下，
    //      r1 自身确实是 failed，只看状态的门会放行；
    //   ③ 任务已经有工作树。
    //
    // 判据用 `retryIndex` 而不是全仓的 id 序比较器，理由见退役那份的原注：`__repo_prep__`
    // 没有 clarify / parent / iteration 任何一种分叉，`nextRetryIndex` 严格递增分配的
    // `retryIndex` **就是**因果尝试序；而 `nodeRunMint` 用的是普通 `ulid()`，同毫秒内近半数
    // 逆序，按 id 序判会把真正过期的那一行当成最新。
    const RETRYABLE_PREP_STATUSES = ['failed', 'interrupted'] as const
    if (!(RETRYABLE_PREP_STATUSES as readonly string[]).includes(target.status)) {
      throw new ConflictError(
        'repo-prep-not-retryable',
        `repository preparation for task '${input.taskId}' is '${target.status}'; ` +
          `only ${RETRYABLE_PREP_STATUSES.join(' / ')} preparation can be retried`,
      )
    }
    // RFC-395 II-a: runs contains every row of this task, including synthetic attempts.
    const newer = await createRunSelectionReader(dependencies.db).slotHistory(
      input.taskId,
      {
        kind: 'synthetic',
        owner: { kind: 'task', id: input.taskId },
        syntheticKind: 'repo-prep',
        discriminator: '__repo_prep__',
      },
      { attemptIndexGreaterThan: target.retryIndex },
    )
    if (newer.length > 0) {
      throw new ConflictError(
        'repo-prep-superseded',
        `node_run '${target.id}' is a superseded repository-preparation attempt ` +
          `(${newer.length} newer attempt(s) exist); retry the latest one instead`,
      )
    }
    if (!isTaskWorkspaceUnbound(task.worktreePath)) {
      throw new ConflictError(
        'repo-prep-already-complete',
        `task '${input.taskId}' already has a worktree at '${task.worktreePath}'; ` +
          'repository preparation cannot be re-run over a prepared task',
      )
    }
    // 这是**演员发起**的重试，授权必须交进去：`taskContinuationAdmission` 对留着
    // `requires-actor` 重放决定的血缘只接受演员命令（`mayAuthorizeReplay`）。不交的话这次重试
    // 会被判成 `task-execution-outcome-unknown`，提示「use a manual resume/retry/sync command」
    // ——而用户刚刚用的**就是**那条命令，于是卡在仓库准备的任务从界面上永远重试不了（e2e TASK-27）。
    await dependencies.repositoryPreparationRetry.retry(input.taskId, {
      actorUserId: input.actor.user.id,
      context: input.context,
    })
    const prepared = await loadTask(dependencies, input.taskId)
    if (prepared === null) {
      throw new NotFoundError('task-not-found', `task '${input.taskId}' not found`)
    }
    return prepared
  }
  // RFC-359 W8（判据缺口账本 —— ① retry 的三道前置门）。三条都必须落在准入 CAS **之前**：
  // 一个注定要被拒绝的重试不得先把任务状态推走、铸出「queued for retry」的假尝试、再拒绝。
  // SQLite 的同位实现在 `services/task.ts` 的 `retryNode`（RFC-292 预检 → CAS → 回滚）。
  //
  // ① RFC-292：重试复用任务不可变的 webhook 溯源。
  await assertFrozenTaskTriggerPreflight(dependencies.db, input.taskId)
  // ② MR/PR 终结栅栏透传：SQLite 侧由准入 CAS（`setTaskStatus`）抛出这两个码并原样上抛；
  //    PG 的 CAS 是裸条件 UPDATE，栅栏既不在谓词里也没人判，于是被栅栏的任务照样被推进
  //    `interrupted`，直到 `children.resume` 才发现——那时任务已经改坏了。
  assertNotSourceTerminated(task)

  // 快照要在 ③ 之前解出来：③ 是否适用取决于被点行是不是「被取消的 wrapper」，而那要查
  // 节点 kind。解不出快照同样是「什么都还没动」的拒绝，提前发生不改变任何已落库的状态。
  const definition = definitionOf(parseJson(task.workflowSnapshot, null))
  const kinds = new Map(definition.nodes.map((node) => [node.id, node.kind]))

  // RFC-095 design.md:43-48 —— 被点的行是**被取消的 wrapper** 时，它自己就是复活信号：
  // wrapper ledger 原地复用这一行（`createWrapperRunLedger.openGeneration` 的 allowedFrom
  // 含 'canceled'），按持久化 progress **续跑**，git baseline 保持 pre-inner。它的
  // `pre_snapshot` 因此永远不会被恢复——`selectSyncRollbackTargets` 早已为 sync 那一侧写死
  // 同一条豁免（services/task.ts：「rolling it back would undo completed inner work」）。
  // 基线既然不会被用，它在不在就与本次重试的安全性无关；拿它去拒绝只会让一条早被 gc 掉的
  // 存量快照把一次合法的复活永久封死。
  const canceledWrapperRevival =
    isWrapperKind(kinds.get(target.nodeId)) && target.status === 'canceled'

  // ③ RFC-098 WP-9：被点行承诺要恢复的基线还在不在。`checkOnly` 只跑 `git cat-file`、
  //    不碰工作树，所以可以放在 CAS 之前——基线没了就失败关闭，一条占位行都不铸。
  //    真正的（破坏性）回滚仍由紧随其后的 `children.resume` 执行：被点行的 `pre_snapshot`
  //    随占位行继承下去，`rollbackForResume` 会连同 native-session 租约围栏一并处理它。
  if (!canceledWrapperRevival) {
    await assertRollbackBaselinesPresent(dependencies, {
      taskId: input.taskId,
      runs: [target],
      allowedFrom: RETRYABLE_TASK_STATUSES,
      reason: 'retryNode',
    })
  }

  const affected = retryNodeIds(definition, target.nodeId, input.cascade)
  const childTaskIds = [
    ...new Set(
      runs.flatMap((row) =>
        affected.has(row.nodeId) && row.childTaskId !== null ? [row.childTaskId] : [],
      ),
    ),
  ]
  const now = dependencies.now?.() ?? Date.now()
  // RFC-663: the request's operation id names the retry — the generation row and the event group point back at it.
  const operationRef = `task-retry:${input.taskId}:${input.context.operation.operationId}`
  const identity = taskCommandEventIdentity(input.context)
  // RFC-359 AC-1（第 9 刀）：准入 CAS / 取消旧世代子任务 / 铸占位行是**三段**，顺序承重。
  //
  // 合并前 PostgreSQL 这条路把「准入 + 铸行」放在同一笔事务里、取消排在其后，于是
  // 「子任务取消失败」时占位行**已经落库**了。退役那份实现的原注把这条不变量写得很明白：
  // 「never reset/mint after a partially failed cancellation set」——道理是占位行会成为该
  // 调用节点的**最新一代**，而上一代的子任务还活着；任务之后一旦被 resume，调度器按最新行
  // 重新派发这个调用节点，就会在旧子任务仍在 `awaiting_human` 时**再开一个子任务**。
  // `retry-cascade-kind-matrix` 的两条注入用例（写失败 / CAS 被持续挤掉）照出了这处。
  //
  // 取消放在准入 CAS **之后**同样承重：反过来会在一次最终被拒的重试里白杀一批子任务。
  // 事务因此拆成两笔——事件组 id 不变、ordinal 仍是 0 / 1（`appendProgram` 按
  // `(eventGroupId, eventGroupOrdinal)` 幂等，投递按同一对排序），跨两次提交不影响消费端。
  const admitted = await withSerializableTaskExecution(dependencies.db, async (tx) => {
    await assertTaskHistoryExecutableInTx(
      tx,
      dependencies.historyRestrictions,
      'retry',
      input.taskId,
      [input.nodeRunId],
    )
    const { tasks } = tablesOf(tx)
    const changed = await tx
      .update(tasks)
      .set({
        status: 'interrupted',
        finishedAt: now,
        lifecycleEventRevision: sql`${tasks.lifecycleEventRevision} + 1`,
      })
      .where(
        and(
          eq(tasks.id, input.taskId),
          eq(tasks.status, task.status),
          eq(tasks.lifecycleEventRevision, task.lifecycleEventRevision),
          // 上面的 `assertNotSourceTerminated` 是快失败门（给得出对的错误码）；栅栏进谓词
          // 才是真判据——否则栅栏在读到写之间落下时重试仍会得手。
          isNull(tasks.sourceTerminationFence),
        ),
      )
      .returning({ revision: tasks.lifecycleEventRevision })
    const changedTask = changed[0]
    if (changedTask === undefined) {
      throw new ConflictError(
        'task-still-running',
        `task '${input.taskId}' changed while retry was admitted`,
      )
    }
    const lifecycle = await appendTaskLifecycleTransitionCommittedEvent(tx, {
      taskId: input.taskId,
      lifecycleRevision: changedTask.revision,
      previousStatus: task.status as TaskStatus,
      status: 'interrupted',
      errorSummary: task.errorSummary,
      occurredAt: now,
      identity: { operationRef, eventGroupId: operationRef, eventGroupOrdinal: 0, ...identity },
      // RFC-359 W8：同上——重试的第一段只是把任务推到一个**可 resume 的终态**交给
      // `children.resume`，任务并没有结束。`pending` 不能当这个中转态（不在
      // `RESUMABLE_TASK_STATUSES` 里，会被 `assertResumeAdmission` 当场拒掉），所以
      // 分家只能落在事件的语义上，而不是状态值上。
      continuationHandoff: true,
    })
    return [lifecycle].filter((ref) => ref !== null)
  })
  await publishCommittedEventsAfterCommit(dependencies.db, admitted)
  for (const childTaskId of childTaskIds) {
    try {
      await dependencies.cancelChildTaskForCascade(childTaskId, input.taskId, input.context)
    } catch (error) {
      // RFC-359 AC-1（第 9 刀）：**已经收场的子任务是幂等空操作，不是失败**。
      // 参与者对终态子任务抛 `task-not-cancelable`（`childTaskLifecycleParticipant`
      // 的 `cancel`），而它自己的级联 helper 早就把这个码与 NotFound 一并 continue；
      // SQLite 的 `retryNode` 也是两个都 continue。只有这条路是例外，后果是用户可见的：
      // 重试一个子任务已完成的调用节点，PostgreSQL 上会报 `retry-child-cancel-failed`
      // 并把任务**卡在 `interrupted`**，SQLite 上正常继续（`rfc359-w9` 的对拍照出了这处）。
      if (
        error instanceof NotFoundError ||
        (error instanceof ConflictError && error.code === 'task-not-cancelable')
      ) {
        continue
      }
      const detail = error instanceof Error ? error.message : String(error)
      // RFC-359 AC-1（第 9 刀）：`interrupted` **是终态**（`TERMINAL_TASK_STATUSES` 含它），
      // 所以这笔收场 CAS 不带 `allowTerminal` 会**静默返回 false**（`trySet` 不抛）——
      // 任务卡在 `interrupted`、`errorSummary` 空着，前端据此当「daemon 重启，可恢复」渲染，
      // 而调用方拿到的却是 `retry-child-cancel-failed`。退役那份实现此处是从 `pending` 收场的
      // （它把中转态放在 `pending`），换成 `interrupted` 中转就必须补上这个逃生口。
      //
      // 这里**不**因为 `trySet` 返回 false 就改抛别的：并发的终态赢家同样算 fail-closed，
      // 判据只有一个——调用方必须看到 `retry-child-cancel-failed`（同退役实现的 `closeErr` 分支）。
      await dependencies.persistence.runtimeLifecycle.trySet({
        taskId: input.taskId,
        to: 'failed',
        allowedFrom: ['interrupted'],
        allowTerminal: true,
        now: dependencies.now?.() ?? Date.now(),
        extra: {
          finishedAt: dependencies.now?.() ?? Date.now(),
          errorSummary: 'retry-child-cancel-failed',
          // 退役实现把「是哪个子任务」写进了任务行的 errorMessage——那是用户唯一能看到
          // 这个 id 的地方（抛出的 ConflictError 只进 HTTP 响应，不落库），跟着留下。
          errorMessage: `failed to cancel superseded child task '${childTaskId}': ${detail}`,
          failedNodeId: target.nodeId,
        },
        reason: 'retry-child-cancel-failed',
      })
      throw new ConflictError(
        'retry-child-cancel-failed',
        `cannot retry node '${target.nodeId}': superseded child task '${childTaskId}' could not be canceled (${detail})`,
      )
    }
  }
  const minted = await withTaskExecutionAggregateWrite(dependencies.db, async (tx) => {
    await taskAggregateWrite.lockTaskAggregateRoot(tx, input.taskId)
    const mint = createNodeRunMintParticipantInTx(tx)
    const nodeChanges: Array<{
      nodeRunId: string
      nodeId: string
      status: NodeRunStatus
      cause: string
    }> = []
    for (const nodeId of affected) {
      const kind = kinds.get(nodeId)
      const selected =
        nodeId === target.nodeId
          ? target
          : await inheritanceSourceInFrame(dependencies.db, runs, nodeId, {
              containerRunId: target.containerRunId,
              iteration: target.iteration,
            })
      const wrapperRevival =
        nodeId === target.nodeId &&
        isWrapperKind(kind) &&
        (target.status === 'canceled' || target.status === 'interrupted')
      if (
        wrapperRevival ||
        (nodeId !== target.nodeId &&
          kind !== undefined &&
          !nodeKindParticipatesInRetryCascade(kind))
      ) {
        continue
      }
      const nodeRows = runs.filter((row) => row.nodeId === nodeId)
      const nodeRunId = await mint.mint({
        ...nodeRunMintIdentityForSlot(
          selected?.slot ?? { kind: 'node', nodeId, frame: { containerRunId: null, iteration: 0 } },
          { kind: 'operation', cause: 'retry', operationRef },
        ),
        taskId: input.taskId,
        nodeId,
        status: 'failed',
        cause: nodeId === target.nodeId ? 'retry-node' : 'retry-node-cascade',
        retryIndex: nextRetryIndex(nodeRows),
        iteration: selected?.iteration ?? 0,
        inheritFrom:
          selected === undefined
            ? null
            : {
                reviewIteration: selected.reviewIteration,
                shardKey: selected.shardKey,
                parentNodeRunId: selected.parentNodeRunId,
                containerRunId: selected.containerRunId,
                checkpointInheritance: selected.checkpointInheritance,
                continuationSlotKey: selected.continuationSlotKey,
                lineageSlotPathJson: selected.lineageSlotPathJson,
                operationGeneration: selected.operationGeneration,
              },
        overrides: {
          identity: {
            finishedAt: now,
            errorMessage: 'queued for retry',
            ...(nodeId === target.nodeId && target.status === 'skipped'
              ? { forceActivated: true }
              : {}),
          },
        },
      })
      nodeChanges.push({
        nodeRunId,
        nodeId,
        status: 'failed',
        cause: nodeId === target.nodeId ? 'retry-node' : 'retry-node-cascade',
      })
    }
    const nodeStatuses =
      nodeChanges.length === 0
        ? null
        : await appendTaskNodeStatusesCommittedEvent(tx, {
            taskId: input.taskId,
            reason: 'scheduler',
            nodeChanges,
            occurredAt: now,
            identity: {
              operationRef: `${operationRef}:nodes`,
              eventGroupId: operationRef,
              eventGroupOrdinal: 1,
              correlationRef: null,
              ...identity,
            },
          })
    return [nodeStatuses].filter((ref) => ref !== null)
  })
  await publishCommittedEventsAfterCommit(dependencies.db, minted)
  await dependencies.resumeTaskAs(input.actor, input.taskId, input.context)
  const updated = await loadTask(dependencies, input.taskId)
  if (updated === null)
    throw new NotFoundError('task-not-found', `task '${input.taskId}' not found`)
  return updated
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
            db: dependencies.db,
            createWorkflowExecutionQueries: dependencies.createWorkflowExecutionQueries,
            persistence: dependencies.persistence,
            activity: dependencies.activity,
            repositoryPreparationRetry: dependencies.repositoryPreparationRetry,
            historyRestrictions: dependencies.historyRestrictions,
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
          db: dependencies.db,
          createWorkflowExecutionQueries: dependencies.createWorkflowExecutionQueries,
          resourceAuthorityFor: dependencies.resourceAuthorityFor,
        },
        actor,
        taskId,
      ),
    workflowSyncPreview: (actor, taskId) =>
      taskWorkflowSyncPreviewProjection(
        {
          db: dependencies.db,
          createWorkflowExecutionQueries: dependencies.createWorkflowExecutionQueries,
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
            db: dependencies.db,
            createWorkflowExecutionQueries: dependencies.createWorkflowExecutionQueries,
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
