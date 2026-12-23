// RFC-682 (RFC-294 S15 batch 4b) — the task route read projections' statements and row mappings, moved verbatim from
// `infrastructure/taskRouteOperations.ts` (HEAD 48971783; the read use cases, the access gates, the diff, the multipart
// launch and the factory are in `application/taskRoutes/`, the assembly in `composition/taskRouteOperations.ts`):
//   · the task detail projection (`loadTask` / `taskProjection`) and the workflow identities next to a task;
//   · the list summaries with their single-flight merge (`taskListFlights`, one coalescer per handle) and the list items;
//   · the event page and the stdout tail;
//   · `createTaskRouteReads`, the application's read port (`application/ports/taskRouteReads.ts`): the projections
//     above, bound to one root handle, and the single statements the read use cases decide on (the access row, the run
//     owner, the source task visibility, the node-run history and outputs, the branch trace reader, the content text).
// It decides nothing: no business error is built or thrown here (the 404 / 409 / 410 / 422s are the application's).
// The review document versions of the node-run projection are collaboration's (`TaskNodeRunClarifyNavPort`, RFC-682).
import { projectTaskMountReadRow } from './taskRepositorySql'
import { databaseContentText } from '@/platform/content/infrastructure/contentStore'
import { createNodeRunQueries } from './nodeRunQueries'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { WorkflowExecutionQueriesFactory, WorkflowReadSource } from './executionResourceReads'
import {
  type TaskReadRow,
  type WorkflowNameExpression,
  taskMountReadColumns,
  taskReadColumns,
  taskWorkflowNameSql,
} from './taskRepositorySql'
import {
  NodeRunEventsResponseSchema,
  TaskListItemSchema,
  TaskSchema,
  TaskSummarySchema,
  parseTriggerContextJson,
  taskListOriginMatches,
  webhookTaskSourceLinkOf,
  type Task,
  type TaskListItem,
  type TaskSummary,
} from '@agent-workflow/shared'
import { and, asc, count, desc, eq, gt, inArray, isNull, type SQL } from 'drizzle-orm'
import {
  definitionHost,
  projectTaskSubject,
  taskReadSubjectFromDefinition,
  taskSubjectWorkflowVersion,
} from '../domain/taskSubject'
import type { TaskWorkgroupLaunchConfig } from '../domain/taskWorkgroupConfig'
import type { TaskArchivedEventsReader, TaskRouteListFilters } from '../public/types'
import { decodeTaskRepositoryMount } from '../domain/taskRepositoryCodec'
import {
  projectStoredTaskRepositorySummary,
  projectStoredTaskRepositorySurface,
} from '../domain/storedTaskRepositorySurface'
import { taskWorkgroupConfigFromRow, taskWorkgroupLaunchSelection } from './taskWorkgroupConfig'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskRouteReads } from '../application/ports/taskRouteReads'
import { DrizzleBranchTraceSnapshotReader } from './branchTraceSnapshotReader'
import { createTaskAuthorizationQueries, type TaskMembershipSubquery } from './taskAuthorization'
import {
  defaultTaskListRowRef,
  taskListOwnershipScopeCondition,
} from './taskListPage/authorization'
import { readArchivedEvents } from '@/platform/background/eventsArchiveReader'
import { projectWorkflowSnapshotForRead } from '../domain/builtinWorkflowLayout'
import { loadTaskFailureCodes } from './taskDetailRead'
import { createInFlightCoalescer, type InFlightCoalescer } from '@/platform/contracts/inFlight'
import { Paths } from '@/platform/configuration/installationPaths'
import type { OwnerIdentityQueries } from '@/modules/identity-access/public/queries'

/**
 * RFC-311 T13 —— stdout 尾巴的两道闸。字节预算保持一个用户能记住的数字（1 MiB）；
 * 行数上限是内存侧的第二道闸（单行也可能很大）。
 */
export const STDOUT_TAIL_BUDGET_BYTES = 1024 * 1024
export const STDOUT_TAIL_ROW_CAP = 50_000
/** 截断必须**说出来**——静默丢日志会让人以为节点没输出过那段。 */
export const STDOUT_OMITTED_MARKER =
  '[… earlier output omitted: this view shows the most recent 1 MiB …]'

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
 * RFC-682: the run owner gate (404) is the application's (`application/taskRoutes/taskRouteQueries.ts`), before this.
 *
 * 归档（更旧）在前、库内活行在后，一路按 id 升序；`limit` 缺省 500、上限 1000（W7 把
 * PostgreSQL 从 1000 / 5000 拉齐到这份契约，前端的游标推进按条数判还有没有下一页，
 * 两侧不能各说各话）。等价性由 `rfc359-w5hn-task-read-route-provider-parity` 作证。
 */
export async function nodeRunEventsPage(
  dependencies: TaskReadProjectionDependencies,
  taskId: string,
  nodeRunId: string,
  options: Readonly<{ since?: number; limit?: number }>,
) {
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
 * RFC-682: the run owner gate (404) is the application's, before this.
 */
export async function nodeRunStdoutTail(
  dependencies: TaskReadProjectionDependencies,
  taskId: string,
  nodeRunId: string,
): Promise<string> {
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
 * RFC-682 —— the read port's dependencies: the root handle with Resource Catalog's workflow read factory (the
 * workflow identity next to a task), Resource Catalog's same-statement workflow name fragment and Collaboration's member
 * task ids subquery (the list rows and their ownership scope, the source task visibility), identity-access's owner
 * identities (the list items) and the archive reader / directory of the event page and the stdout tail.
 */
export interface TaskRouteReadsDependencies extends TaskReadProjectionDependencies {
  readonly createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
  readonly workflowName: WorkflowNameExpression
  readonly memberTaskIds: TaskMembershipSubquery
  readonly owners: OwnerIdentityQueries
}

/**
 * RFC-682 —— the task detail projection and the workflow identities on one root handle (the read port's two members the
 * task route commands' reads take too: their `loadTask` and, through the application, their `workflowIdentity`).
 */
export function createTaskDetailReads(
  source: WorkflowReadSource,
): Pick<TaskRouteReads, 'loadTask' | 'workflowIdentities'> {
  return Object.freeze({
    loadTask: (taskId: string) => loadTask(source, taskId),
    workflowIdentities: (workflowIds: readonly string[]) => workflowIdentities(source, workflowIds),
  })
}

/**
 * RFC-682 —— the application's read port on one root handle. The projections are HEAD's functions above; every other
 * member is one HEAD statement (or call) handed back as is, so it starts when HEAD started it.
 */
export function createTaskRouteReads(dependencies: TaskRouteReadsDependencies): TaskRouteReads {
  const db = dependencies.db
  return Object.freeze<TaskRouteReads>({
    ...createTaskDetailReads(dependencies),
    listSummaries: (filters) =>
      taskListSummariesProjection(
        db,
        dependencies.workflowName,
        dependencies.memberTaskIds,
        filters,
      ),
    listItems: (filters) =>
      listItems(
        {
          db,
          owners: dependencies.owners,
          workflowName: dependencies.workflowName,
          memberTaskIds: dependencies.memberTaskIds,
        },
        filters,
      ),
    findTaskAccessRow(taskId) {
      const { tasks } = tablesOf(db)
      return db
        .select({ id: tasks.id, ownerUserId: tasks.ownerUserId })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
    },
    canViewTask: (input) =>
      createTaskAuthorizationQueries(db, dependencies.memberTaskIds).canViewTask(input),
    nodeRunHistory: (taskId) => createNodeRunQueries(db).listHistory({ taskId }),
    nodeRunOutputRows(nodeRunIds) {
      const { nodeRunOutputs } = tablesOf(db)
      return db
        .select()
        .from(nodeRunOutputs)
        .where(inArray(nodeRunOutputs.nodeRunId, [...nodeRunIds]))
    },
    branchTraceReader: () => new DrizzleBranchTraceSnapshotReader(db),
    outputText: (row) => databaseContentText(db, row),
    findNodeRunOwner(nodeRunId) {
      const { nodeRuns } = tablesOf(db)
      return db
        .select({ taskId: nodeRuns.taskId })
        .from(nodeRuns)
        .where(eq(nodeRuns.id, nodeRunId))
        .limit(1)
    },
    nodeRunEventsPage: (taskId, nodeRunId, options) =>
      nodeRunEventsPage(dependencies, taskId, nodeRunId, options),
    nodeRunStdoutTail: (taskId, nodeRunId) => nodeRunStdoutTail(dependencies, taskId, nodeRunId),
  })
}
