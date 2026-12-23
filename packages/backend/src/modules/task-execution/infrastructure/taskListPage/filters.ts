// RFC-357 —— 列表页的查询参数解析与过滤谓词。
//
// 平移自 `services/taskOperations.ts`（RFC-244 / RFC-311），逐条判据不变；改动只有两处：
//   · 数据库参数类型放宽到 provider 中立的 `PersistenceDb`（见 `database.ts` 的调查记录）；
//   · 启动来源不再在这里手写 `IN ('event','webhook')`，改走 shared 的
//     `taskListOriginMatches`——`origin` 的映射在 PostgreSQL 目录源上曾另写一份并猜错
//     （「事件」/「API」筛选直接 400），2026-09-04 收成一份判据后这里跟着用同一份。

import {
  TASK_LIST_ACTIVE_STATUSES,
  TASK_LIST_ATTENTION_STATUSES,
  TASK_LIST_FINISHED_STATUSES,
  TaskListOriginSchema,
  TaskListSubjectSchema,
  TaskListViewSchema,
  canonicalTaskStatuses,
  parseTaskStatusList,
  taskListOriginMatches,
  type TaskCatalogVisibility,
  type TaskListOrigin,
  type TaskListScope,
  type TaskListSubject,
  type TaskListView,
  type TaskOperationsFilters,
} from '@agent-workflow/shared'
import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import {
  taskSubjectSqlColumns,
  taskWorkflowNameSql,
  type WorkflowNameExpression,
} from '../taskRepositorySql'
import type { TaskMembershipSubquery } from '../taskAuthorization'
import { taskWorkgroupNameExpression } from '../taskWorkgroupConfig'

import { engineOf } from '@/platform/persistence/databaseTransaction'
import { ValidationError } from '@/platform/errors/domainErrors'
import { sha256Hex } from '@/platform/contracts/hash'
import { taskListOwnershipScopeCondition, type TaskListViewer } from './authorization'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
const MAX_QUERY_CODE_POINTS = 100
export interface TaskOperationsRawQuery {
  view?: string
  q?: string
  statuses?: string
  subject?: string
  scope?: string
  origin?: string
  parent_id?: string
  cursor?: string
  limit?: string
}
/** Internal execution-query controls; wire filters remain unchanged. */
export interface TaskOperationsPageOptions {
  pipeline?: 'auto' | 'exhaustive'
  catalogVisibility?: TaskCatalogVisibility
}
export interface ParsedTaskOperationsQuery {
  filters: TaskOperationsFilters
  parentId?: string
  cursor?: TaskPageCursorV1
  limit: number
  filterFingerprint: string
}
export interface TaskPageCursorV1 {
  v: 1
  branchStartedAt: number
  taskId: string
  filterFingerprint: string
}
const TaskPageCursorSchema = z
  .object({
    v: z.literal(1),
    branchStartedAt: z.number().int().nonnegative(),
    taskId: z.string().min(1),
    filterFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
function filterError(message: string): never {
  throw new ValidationError('task-page-filter-invalid', message)
}
function cursorError(message: string): never {
  throw new ValidationError('task-page-cursor-invalid', message)
}
function parseEnum<T>(raw: string | undefined, fallback: T, schema: z.ZodType<T>, name: string): T {
  if (raw === undefined) return fallback
  const parsed = schema.safeParse(raw)
  if (!parsed.success) filterError(`unknown ${name}: ${raw}`)
  return parsed.data
}
function effectiveScope(viewer: TaskListViewer, raw: string | undefined): TaskListScope {
  if (raw !== undefined && raw !== 'mine' && raw !== 'shared' && raw !== 'all') {
    filterError(`unknown scope: ${raw}`)
  }
  const requested = raw === undefined ? (viewer.canReadAllTasks ? 'all' : 'mine') : raw
  return requested === 'all' && !viewer.canReadAllTasks ? 'mine' : requested
}
function decodeCursor(raw: string): TaskPageCursorV1 {
  let decoded: unknown
  try {
    const bytes = Buffer.from(raw, 'base64url')
    if (bytes.toString('base64url') !== raw) cursorError('cursor is not canonical base64url')
    decoded = JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    if (error instanceof ValidationError) throw error
    cursorError('cursor is malformed')
  }
  const parsed = TaskPageCursorSchema.safeParse(decoded)
  if (!parsed.success) cursorError('cursor has an unsupported shape')
  return parsed.data
}
export function encodeCursor(cursor: TaskPageCursorV1): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}
function fingerprint(
  viewer: TaskListViewer,
  filters: TaskOperationsFilters,
  parentId?: string,
  catalogVisibility?: TaskCatalogVisibility,
): string {
  const canonical = JSON.stringify({
    actorUserId: viewer.userId,
    canReadAll: viewer.canReadAllTasks,
    parentId: parentId ?? null,
    view: filters.view,
    q: filters.q ?? null,
    statuses: canonicalTaskStatuses(filters.statuses),
    subject: filters.subject,
    scope: filters.scope,
    origin: filters.origin,
    catalogVisibility: catalogVisibility ?? null,
  })
  return sha256Hex(canonical)
}
export function parseTaskOperationsQuery(
  viewer: TaskListViewer,
  raw: TaskOperationsRawQuery,
  options: Pick<TaskOperationsPageOptions, 'catalogVisibility'> = {},
): ParsedTaskOperationsQuery {
  const view = parseEnum<TaskListView>(raw.view, 'all', TaskListViewSchema, 'view')
  const subject = parseEnum<TaskListSubject>(raw.subject, 'all', TaskListSubjectSchema, 'subject')
  const origin = parseEnum<TaskListOrigin>(raw.origin, 'all', TaskListOriginSchema, 'origin')
  const scope = effectiveScope(viewer, raw.scope)

  const trimmedQuery = raw.q?.trim()
  if (trimmedQuery !== undefined && Array.from(trimmedQuery).length > MAX_QUERY_CODE_POINTS) {
    filterError(`q must be at most ${MAX_QUERY_CODE_POINTS} code points`)
  }
  const statuses =
    raw.statuses === undefined
      ? []
      : (parseTaskStatusList(raw.statuses) ?? filterError('statuses must contain known values'))

  let limit = DEFAULT_LIMIT
  if (raw.limit !== undefined) {
    if (!/^\d+$/.test(raw.limit)) filterError('limit must be an integer from 1 to 100')
    limit = Number(raw.limit)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      filterError('limit must be an integer from 1 to 100')
    }
  }

  const parentId = raw.parent_id
  if (parentId !== undefined && parentId.length === 0) filterError('parent_id must not be empty')
  const filters: TaskOperationsFilters = {
    view,
    ...(trimmedQuery ? { q: trimmedQuery } : {}),
    statuses,
    subject,
    scope,
    origin,
  }
  const filterFingerprint = fingerprint(viewer, filters, parentId, options.catalogVisibility)
  const cursor = raw.cursor === undefined ? undefined : decodeCursor(raw.cursor)
  if (cursor !== undefined && cursor.filterFingerprint !== filterFingerprint) {
    cursorError('cursor does not match the current viewer or filters')
  }

  return { filters, parentId, cursor, limit, filterFingerprint }
}
export function list(values: readonly string[]): SQL {
  return sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )
}
export function andConditions(conditions: SQL[]): SQL {
  return conditions.length === 0 ? sql`1 = 1` : sql.join(conditions, sql` AND `)
}
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}
export function catalogVisibilityCondition(
  alias: string,
  catalogVisibility?: TaskCatalogVisibility,
): SQL {
  if (catalogVisibility === undefined) return sql`1 = 1`
  const col = (name: string): SQL => sql.raw(`${alias}.${name}`)
  return sql`${col('catalog_visibility')} = ${catalogVisibility}`
}
export function nonViewCondition(
  db: PersistenceDb,
  /** RFC-567: Resource Catalog's workflow name fragment (the fast path matches the search term against it). */
  workflowName: WorkflowNameExpression,
  /** RFC-676: collaboration's member task ids subquery (the ownership scope composes it). */
  memberTaskIds: TaskMembershipSubquery,
  viewer: TaskListViewer,
  filters: TaskOperationsFilters,
  // 旧管线在已物化的 `base b` 上求值；G1 的快路径直接打 `tasks t`，谓词逐字
  // 相同、只换别名——两条路径共用这一个函数，避免过滤语义在两处漂移。
  alias: string = 'b',
): SQL {
  const col = (name: string): SQL => sql.raw(`${alias}.${name}`)
  const ref = { id: col('id'), ownerUserId: col('owner_user_id') }
  const conditions: SQL[] = [
    taskListOwnershipScopeCondition(db, memberTaskIds, ref, viewer.userId, filters.scope) as SQL,
  ]

  if (filters.statuses.length > 0) {
    conditions.push(sql`${col('status')} IN (${list(filters.statuses)})`)
  }
  if (filters.subject !== 'all') {
    const kinds =
      filters.subject === 'workflow'
        ? ['workflow', 'digital-employee', 'code-round']
        : [filters.subject]
    conditions.push(sql`${col('id')} in (
      select task_id from task_definitions where subject_kind in (${list(kinds)})
    )`)
  }
  // RFC-357：来源 → 存储值的映射只有 shared 的 `taskListOriginMatches` 一份。
  // 它此前在这里是手写的 `IN ('event','webhook')`，而 PostgreSQL 目录源另写了一份按
  // `scheduled_task_id` 猜的实现——「事件」/「API」两个选项直接 400（2026-09-04 修）。
  const originMatches = taskListOriginMatches(filters.origin)
  if (originMatches !== null) {
    conditions.push(
      sql`${col('id')} in (select task_id from task_launch_contexts where launch_origin in (${list(originMatches)}))`,
    )
  }

  if (filters.q !== undefined) {
    const pattern = `%${escapeLike(filters.q.toLocaleLowerCase('en-US'))}%`
    const escape = '\\'
    const engine = engineOf(db)
    // `base` 里的两个**派生**列在裸 tasks 上不存在，快路径按同一定义还原：
    // workflow_name 是 workflows 的 JOIN，workgroup_name 走 `workgroupNameExpression`
    // ——RFC-359 W6-T24 之前这里与 `baseCtes` 各写了一遍同一段三层 CASE（注释里写着
    // 「改一处必须改两处」），现在四处共用一份，那条纪律不再需要人来遵守。
    const derived = (name: 'workflow_name' | 'workgroup_name'): SQL => {
      if (alias === 'b') return col(name)
      if (name === 'workflow_name') {
        return taskWorkflowNameSql(
          taskSubjectSqlColumns(alias),
          workflowName(db, col('workflow_id')),
        )
      }
      return workgroupNameExpression(db, alias)
    }
    conditions.push(sql`(
      ${engine.likeCaseInsensitive(sql`lower(${col('name')})`, pattern, escape)}
      OR ${engine.likeCaseInsensitive(sql`lower(${col('id')})`, pattern, escape)}
      OR ${engine.likeCaseInsensitive(sql`lower(COALESCE(${derived('workflow_name')}, ''))`, pattern, escape)}
      OR ${engine.likeCaseInsensitive(sql`lower(COALESCE(${derived('workgroup_name')}, ''))`, pattern, escape)}
      OR ${engine.likeCaseInsensitive(sql`lower(COALESCE(${col('source_agent_name')}, ''))`, pattern, escape)}
      OR ${engine.likeCaseInsensitive(sql`lower(COALESCE(${col('repo_path')}, ''))`, pattern, escape)}
      OR ${engine.likeCaseInsensitive(sql`lower(COALESCE(${col('repo_url')}, ''))`, pattern, escape)}
      OR EXISTS (
        SELECT 1 FROM task_repository_mounts tr
        WHERE tr.task_id = ${col('id')}
          AND (
            ${engine.likeCaseInsensitive(sql`lower(COALESCE(tr.repo_path, ''))`, pattern, escape)}
            OR ${engine.likeCaseInsensitive(sql`lower(COALESCE(tr.repo_url, ''))`, pattern, escape)}
          )
      )
    )`)
  }
  return andConditions(conditions)
}
/**
 * RFC-359 W6-T24 —— 列表页唯一的 JSON 取值：工作组名。
 *
 * 四处共用一份（`baseCtes` 的物化列 + 两条快路径 `paged` 投影 + 上面 `q` 搜索的派生列）。
 * 表达式本身由能力矩阵的 `jsonMemberText` 按引擎渲染：SQLite 仍是三个内建 JSON 函数、
 * PostgreSQL 换成原生 `->>`（此前走的是 `agent_workflow.json_extract` 等 plpgsql shim，
 * 带 EXCEPTION 块 ⇒ 每行一个子事务）。
 *
 * **实测（2026-09-07，PostgreSQL 17.11，2 万任务 / 95% 有 workgroup_config_json）**：
 *   · `q` 搜索（过滤快路径，谓词逐行求值）  160.7ms → **78.0ms**（2.06×）
 *   · 默认视图首页（只对返回的 21 行求值）    7.8ms →   7.9ms（0.99×，本来就不热）
 * 三处 `paged` 投影是冷的，但它们与热的那处**是同一段表达式**——分开写才是风险。
 *
 * 外层 `NULLIF(…, '')` 是产品判据（空名字视同没有），不进矩阵。
 */
export function workgroupNameExpression(db: PersistenceDb, alias: string): SQL {
  return taskWorkgroupNameExpression(db, alias)
}

/** `openAlert` 覆盖 attention 视图里「有未结告警」这一半：旧管线读已物化的
 *  `open_alert_count`，快路径直接打裸 tasks，只能用 EXISTS 子查询。其余分支
 *  两条路径逐字相同。 */
export function viewCondition(view: TaskListView, alias: string = 'nvm', openAlert?: SQL): SQL {
  const col = (name: string): SQL => sql.raw(`${alias}.${name}`)
  if (view === 'all') return sql`1 = 1`
  if (view === 'active') return sql`${col('status')} IN (${list(TASK_LIST_ACTIVE_STATUSES)})`
  if (view === 'finished') return sql`${col('status')} IN (${list(TASK_LIST_FINISHED_STATUSES)})`
  return sql`(
    ${col('status')} IN (${list(TASK_LIST_ATTENTION_STATUSES)})
    OR ${openAlert ?? sql`${col('open_alert_count')} > 0`}
  )`
}
