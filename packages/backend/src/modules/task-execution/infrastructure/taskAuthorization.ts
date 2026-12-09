import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-359 W1-T2c —— 任务可见性判定的**一份**实现，两个引擎共用。
//
// 此前 `sqliteTaskAuthorization.ts`（同步 DbTxSync 孪生）与 `postgresqlTaskAuthorization.ts`
// 各一份，查询逐字相同。PostgreSQL 那份由本文件替代；SQLite 的同步孪生在其余 dbTxSync
// 调用方迁完前保留（W4 pair-deletion）。
//
// RFC-676（RFC-294 S17 收门）：成员行归 collaboration。本文件保留可见性规则（`owner = 我 OR 成员`、
// `tasks:read:all` 放行）并声明成员事实的类型；成员子查询与成员行读由 collaboration 构造、bootstrap
// 交入各读模型工厂（`collaboration/infrastructure/taskMembershipSubquery.ts`）——本文件不点名成员表。
// 「能否行动」（此前的 `canActOnTask`）只有 collaboration 的评审在问，改由它自己的 `hasActingMembership` 回答。

import { chunkedAll } from '@/platform/persistence/sqlChunk'
import {
  and,
  eq,
  inArray,
  isNotNull,
  or,
  type Placeholder,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm'

import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import type {
  AsyncTaskAuthorizationParticipantInTx,
  TaskAuthorizationLookupInput,
  TaskAuthorizationQueries,
  VisibleTaskIdsInput,
} from '../application/ports/taskAuthorization'

type TaskAuthorizationReader = Pick<PersistenceDb, 'select'>

function bind(db: TaskAuthorizationReader, memberTaskIds: TaskMembershipSubquery) {
  return Object.freeze({
    async canViewTask(input: TaskAuthorizationLookupInput) {
      if (input.taskId.length === 0) return false
      return (await visibleTaskIdsFor(db, memberTaskIds, input.subject, [input.taskId])).has(
        input.taskId,
      )
    },
    async visibleTaskIds(input: VisibleTaskIdsInput) {
      return await visibleTaskIdsFor(db, memberTaskIds, input.subject, input.taskIds)
    },
  })
}

/** 绑定到调用方已经开好的事务（两个引擎同一份判定）。 */
export function createTaskAuthorizationParticipantInTx(
  tx: PersistenceTx,
  /** RFC-676: collaboration's member task ids subquery (bootstrap hands it over). */
  memberTaskIds: TaskMembershipSubquery,
): AsyncTaskAuthorizationParticipantInTx {
  return bind(tx, memberTaskIds)
}

export function createTaskAuthorizationQueries(
  db: PersistenceDb,
  /** RFC-676: collaboration's member task ids subquery (bootstrap hands it over). */
  memberTaskIds: TaskMembershipSubquery,
): TaskAuthorizationQueries {
  return bind(db, memberTaskIds)
}

/**
 * 读侧句柄：只需要 `select`——库、事务、以及只暴露读面的窄类型都能传进来
 * （判据只读，不关心事务边界）。
 */
export type TaskVisibilityReader = Pick<PersistenceDb, 'select'>

/**
 * RFC-676 —— collaboration 交出的同语句片段：「该用户是成员（任意角色）的任务 id」子查询，可见性判据与列表的归属范围
 * 把它组合成 `id IN (…)`。`userId` 可以是 `Placeholder`（概览计数的预编译模板）。实现是 collaboration 的
 * `taskMembershipSubquery`，由 bootstrap 交给各读模型工厂（RFC-567 `WorkflowNameExpression` 同形）；两边都不点名对方的表。
 */
export type TaskMembershipSubquery = (
  db: TaskVisibilityReader,
  userId: string | Placeholder,
) => SQLWrapper

/**
 * 请求者的闭合投影。判据只认这两件事，不认整个 `Actor`。
 *
 * `userId` 允许是 `Placeholder`：`taskOverviewQuery` 把这条判据编进**预编译模板**
 * （每次调用只换绑定值，不重新编译 SQL）。不放宽这一处，那边就只能自己再抄一份判据——
 * 而它正是首页计数的口径，抄一份就等于给「概览和列表对不上」留了一条无人看守的路。
 */
export interface TaskVisibilitySubject {
  readonly userId: string | Placeholder
  readonly canReadAllTasks: boolean
}

/**
 * `Actor` → 判据认识的闭合投影。**结构化取值**，不 import identity-access 的 `Actor`：
 * 这条查询不需要知道谁是「演员」，只需要「哪个用户」「能不能看全部」。
 */
export function taskVisibilitySubjectOf(actor: {
  readonly user: { readonly id: string }
  readonly permissions: ReadonlySet<string>
}): TaskVisibilitySubject {
  return { userId: actor.user.id, canReadAllTasks: actor.permissions.has('tasks:read:all') }
}

/**
 * 判据作用的那一行。缺省是 `tasks` 本身；列表页的联表查询要对**别名列**求值，
 * 所以留成参数（RFC-357 `taskListPage/authorization.ts` 就是这个用法）。
 */
export interface TaskVisibilityRowRef {
  readonly id: SQLWrapper
  readonly ownerUserId: SQLWrapper
}

export function defaultTaskVisibilityRowRef(db: object): TaskVisibilityRowRef {
  const { tasks } = tablesOf(db)
  return { id: tasks.id, ownerUserId: tasks.ownerUserId }
}

/**
 * 给「已经 join 了 `tasks`」的查询用的可见性条件：owner 是本人，或本人是任务成员（collaboration 交入的
 * `memberTaskIds` 子查询）。`canReadAllTasks` 为真时返回 `undefined`（无需收窄），可以直接交给 `and(...)`。
 *
 * **仓里唯一的一份**。此前这条 `or(owner = me, id IN (我参与的))` 在六处逐字重复：
 * 本文件、`taskListPage/authorization.ts`、`collaborationTaskAccess.ts`、
 * `reviewTaskAccess.ts`、`taskOverviewQuery.ts`、`postgresqlTaskRouteOperations.ts`。
 * 它是**授权判据**——任何一处漂了，用户要么看见不该看见的任务，要么丢掉本该看见的，
 * 而六处里有一处还是 provider 专属的（那正是本 RFC 要消灭的形状）。
 */
export function taskVisibilityCondition(
  db: TaskVisibilityReader,
  memberTaskIds: TaskMembershipSubquery,
  subject: TaskVisibilitySubject,
  ref: TaskVisibilityRowRef = defaultTaskVisibilityRowRef(db),
): SQL | undefined {
  if (subject.canReadAllTasks) return undefined
  return or(eq(ref.ownerUserId, subject.userId), inArray(ref.id, memberTaskIds(db, subject.userId)))
}

/**
 * 「这些 taskId 里，哪些**存在且**对该请求者可见」。
 *
 * 存在性过滤是语义的一部分：不存在的 id 不会出现在结果里，`tasks:read:all` 也一样
 * （`rfc311-badge-counts` 的 `visibleTaskIdsOf drops unknown ids for every actor` 钉着这条）。
 *
 * **仓里唯一的一份**。此前四处各写一遍同一个「按 500 分块 + 逐块查存在性与可见性」的循环，
 * 其中 `collaborationTaskAccess.ts` 与 `reviewTaskAccess.ts` 的两份**逐字相同**、还各自把
 * 分块大小硬写成字面量 500（`platform/persistence/sqlChunk.ts` 的 `SQL_IN_CHUNK` 就是这个数，它存在的理由
 * 正是「别把某个具体数字写进判据」）。
 */
export async function visibleTaskIdsFor(
  db: TaskVisibilityReader,
  memberTaskIds: TaskMembershipSubquery,
  subject: TaskVisibilitySubject,
  taskIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (taskIds.length === 0) return new Set()
  const visibility = taskVisibilityCondition(db, memberTaskIds, subject)
  const rows = await chunkedAll([...new Set(taskIds)], (chunk) => {
    const { tasks } = tablesOf(db)
    return db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        visibility === undefined
          ? inArray(tasks.id, chunk)
          : and(inArray(tasks.id, chunk), visibility),
      )
  })
  return new Set(rows.map((row) => row.id))
}

/** 判据放行的一个人，以及放行他的那层身份。 */
export interface TaskAudienceRow {
  readonly taskId: string
  readonly userId: string
  /** `owner`：任务的 owner（`tasks.owner_user_id` 或 owner 成员行）；其余即成员行的角色。 */
  readonly role: 'owner' | 'collaborator' | 'observer'
}

const AUDIENCE_ROLE_ORDER: Readonly<Record<TaskAudienceRow['role'], number>> = {
  owner: 0,
  collaborator: 1,
  observer: 2,
}

/** RFC-676 —— 一行成员事实（任意角色），由 collaboration 读出。 */
export interface TaskMembershipRow {
  readonly taskId: string
  readonly userId: string
  readonly role: TaskAudienceRow['role']
}

/**
 * RFC-676 —— collaboration 交出的成员行读：这些任务的全部成员行（任意角色，按 SQL 安全块分批）。实现是 collaboration 的
 * `readTaskMemberships`，由 bootstrap 交给过程事实。
 */
export type TaskMembershipRowsRead = (
  db: TaskVisibilityReader,
  taskIds: readonly string[],
) => Promise<readonly TaskMembershipRow[]>

/**
 * RFC-633 —— `taskVisibilityCondition` 的**反面**：每个任务被判据放行的人——owner，以及
 * 成员行里**任意角色**的一行（RFC-676：成员行由 collaboration 读出、交入）。放在判据旁边，两条路才不会漂：
 * 判据加一种身份，这里跟着加。
 *
 * 判据本身不看删除，这里也不看；不存在的任务没有行。同一 (任务, 人, 角色) 只出一次，
 * 按任务、角色（owner → collaborator → observer）、人排序。
 */
export async function readTaskAudiences(
  db: TaskVisibilityReader,
  memberships: TaskMembershipRowsRead,
  taskIds: readonly string[],
): Promise<readonly TaskAudienceRow[]> {
  const ids = [...new Set(taskIds)]
  if (ids.length === 0) return []
  const owners = await chunkedAll(ids, (chunk) => {
    const { tasks } = tablesOf(db)
    return db
      .select({ taskId: tasks.id, userId: tasks.ownerUserId })
      .from(tasks)
      .where(and(inArray(tasks.id, chunk), isNotNull(tasks.ownerUserId)))
  })
  const members = await memberships(db, ids)
  const audience = new Map<string, TaskAudienceRow>()
  const admit = (row: TaskAudienceRow) =>
    audience.set(`${row.taskId}\u0000${row.userId}\u0000${row.role}`, row)
  for (const owner of owners)
    if (owner.userId !== null) admit({ taskId: owner.taskId, userId: owner.userId, role: 'owner' })
  for (const member of members)
    admit({ taskId: member.taskId, userId: member.userId, role: member.role })
  return [...audience.values()].sort(
    (left, right) =>
      (left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0) ||
      AUDIENCE_ROLE_ORDER[left.role] - AUDIENCE_ROLE_ORDER[right.role] ||
      (left.userId < right.userId ? -1 : left.userId > right.userId ? 1 : 0),
  )
}

/**
 * RFC-676 —— collaboration 交出的单点成员判断：该用户在该任务上有没有成员行（任意角色）。实现是 collaboration 的
 * `hasMembership`，由 bootstrap 交给实时任务事实。
 */
export type TaskMembershipCheck = (
  db: PersistenceDb,
  taskId: string,
  userId: string,
) => Promise<boolean>

export async function readRealtimeTaskAudience(
  db: PersistenceDb,
  isMember: TaskMembershipCheck,
  taskId: string,
  userId: string,
) {
  const { tasks } = tablesOf(db)
  const taskRows = await db
    .select({ ownerUserId: tasks.ownerUserId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1)
  const task = taskRows[0]
  if (task === undefined) return null
  return { ownerUserId: task.ownerUserId, member: await isMember(db, taskId, userId) }
}
