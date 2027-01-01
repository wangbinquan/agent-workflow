import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { TERMINAL_TASK_STATUSES } from '@agent-workflow/shared'
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  notExists,
  notInArray,
  or,
  sql,
  type AnyColumn,
  type SQL,
} from 'drizzle-orm'
import type { TaskGateQueries } from '../application/ports/taskGateQueries'
import {
  taskVisibilityCondition,
  visibleTaskIdsFor,
  type TaskMembershipSubquery,
} from './taskAuthorization'
import {
  taskReadColumns,
  taskWorkflowNameSql,
  type WorkflowNameExpression,
} from './taskRepositorySql'

import { taskWorkgroupConfigSelection } from './taskWorkgroupConfig'

/**
 * RFC-676: the task-gate reads collaboration takes through its participant bindings (and memory's clarify answers), bound
 * with Collaboration's member task ids subquery — `visibleTaskIds` composes it (bootstrap hands it over). The returned
 * factory keeps the old shape: each call site still passes the handle it holds.
 */
export function bindTaskGateQueries(
  memberTaskIds: TaskMembershipSubquery,
): (db: PersistenceDb) => TaskGateQueries {
  return (db) => createTaskGateQueries(db, memberTaskIds)
}

/** 每一种任务门读取都带的列。 */
function contextColumns(db: PersistenceDb) {
  const { tasks } = tablesOf(db)
  return {
    id: tasks.id,
    name: tasks.name,
    status: tasks.status,
    ownerUserId: tasks.ownerUserId,
    lifecycleEventRevision: tasks.lifecycleEventRevision,
    sourceTerminationFence: tasks.sourceTerminationFence,
    workflowId: taskReadColumns(db).workflowId,
    subjectKind: taskReadColumns(db).subjectKind,
    sourceId: taskReadColumns(db).sourceId,
    sourceName: taskReadColumns(db).sourceName,
    worktreePath: taskReadColumns(db).worktreePath,
  }
}

/** 与成员关系无关的那一项：一个任务的问题按什么下发。停靠原子在自己的事务里也用它。 */
export function createTaskDispatchContextQueries(
  db: PersistenceDb,
): Pick<TaskGateQueries, 'listDispatchContexts'> {
  const { tasks } = tablesOf(db)
  return {
    async listDispatchContexts(taskIds) {
      if (taskIds.length === 0) return []
      return db
        .select({
          ...contextColumns(db),
          workflowSnapshot: taskReadColumns(db).workflowSnapshot,
          workgroupId: taskReadColumns(db).workgroupId,
          codeRoundId: taskReadColumns(db).codeRoundId,
          sourceAgentName: taskReadColumns(db).sourceAgentName,
          workgroupConfig: taskWorkgroupConfigSelection(db),
        })
        .from(tasks)
        .where(inArray(tasks.id, [...taskIds]))
    },
  }
}

/** 与调用者共用当前会话（包括事务），不另开事务或解释冻结定义。 */
function createTaskGateQueries(
  db: PersistenceDb,
  memberTaskIds: TaskMembershipSubquery,
): TaskGateQueries {
  const { tasks } = tablesOf(db)
  const context = contextColumns(db)
  return {
    ...createTaskDispatchContextQueries(db),
    visibleTaskIds(subject, taskIds) {
      return visibleTaskIdsFor(db, memberTaskIds, subject, taskIds)
    },
    async isDriven(taskId) {
      const { taskExecutionOwners } = tablesOf(db)
      const [owner] = await db
        .select({ state: taskExecutionOwners.state })
        .from(taskExecutionOwners)
        .where(eq(taskExecutionOwners.taskId, taskId))
      return owner !== undefined && owner.state !== 'released'
    },
    async listContexts(taskIds) {
      if (taskIds.length === 0) return []
      return db
        .select(context)
        .from(tasks)
        .where(inArray(tasks.id, [...taskIds]))
    },
    async listDefinitionContexts(taskIds) {
      if (taskIds.length === 0) return []
      return db
        .select({ ...context, workflowSnapshot: taskReadColumns(db).workflowSnapshot })
        .from(tasks)
        .where(inArray(tasks.id, [...taskIds]))
    },
  }
}

/** The task gate open condition as collaboration's badge read model takes it (RFC-483). */
export type TaskGateOpenCondition = (
  db: PersistenceDb,
  taskId: AnyColumn | SQL,
  includeMissing?: boolean,
  requireSubjectName?: boolean,
) => SQL

/**
 * 同语句的半连接，保留徽标计数的孤儿/终态语义与单次往返。RFC-567：“任务有主体名”那一支要取工作流名，片段由装配根交入
 * （resource-catalog 的实现）——所以这个条件由绑定函数造出，签名与原来的 `taskGateOpenCondition` 相同。
 */
export function bindTaskGateOpenCondition(
  workflowName: WorkflowNameExpression,
): TaskGateOpenCondition {
  return function taskGateOpenCondition(
    db,
    taskId,
    includeMissing = false,
    requireSubjectName = false,
  ) {
    const { tasks } = tablesOf(db)
    const present = db
      .select({ one: sql`1` })
      .from(tasks)
      .where(eq(tasks.id, taskId))
    const open = exists(
      db
        .select({ one: sql`1` })
        .from(tasks)
        .where(
          and(
            eq(tasks.id, taskId),
            notInArray(tasks.status, [...TERMINAL_TASK_STATUSES]),
            requireSubjectName ? isNotNull(taskGateSubjectName(db, workflowName)) : undefined,
          ),
        ),
    )
    return includeMissing ? or(notExists(present), open)! : open
  }
}

/** RFC-395 II-a: keep subject-name filtering in the badge's single SQL statement. */
function taskGateSubjectName(db: PersistenceDb, workflowName: WorkflowNameExpression): SQL {
  return taskWorkflowNameSql(
    { subjectKind: taskReadColumns(db).subjectKind },
    workflowName(db, taskReadColumns(db).workflowId),
  )
}

/** The task gate visibility condition as collaboration's badge read model takes it (RFC-483). */
export type TaskGateVisibleCondition = (
  db: PersistenceDb,
  taskId: AnyColumn | SQL,
  viewer: {
    readonly userId: string
    readonly canReadAllTasks: boolean
  },
) => SQL

/**
 * 同语句的半连接：徽标计数的可见性。RFC-676：可见性判据组合 collaboration 的成员子查询，片段由装配根交入——所以这个条件由
 * 绑定函数造出，签名与原来的 `taskGateVisibleCondition` 相同（RFC-567 `bindTaskGateOpenCondition` 同形）。
 */
export function bindTaskGateVisibleCondition(
  memberTaskIds: TaskMembershipSubquery,
): TaskGateVisibleCondition {
  return function taskGateVisibleCondition(db, taskId, viewer) {
    const { tasks } = tablesOf(db)
    return exists(
      db
        .select({ one: sql`1` })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), taskVisibilityCondition(db, memberTaskIds, viewer))),
    )
  }
}
