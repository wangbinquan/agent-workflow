// RFC-357 / RFC-359 —— 把 provider 中立的页查询绑到任一数据库客户端上（此前 sqlite.ts / postgresql.ts 两份
// 只差客户端类型）。`owners` 是**注入**的，不在这里 compose：跨 bounded context 去取另一个模块的 provider
// 实现是 RFC-328 明令的债，正解是由装配根注入。
//
// 这一页此前在两个 provider 上是**两份实现**：SQLite 走 `services/taskOperations.ts`
// 的下推查询，PostgreSQL 走目录源里「拉 1 万行进内存再过滤」的另一份。分叉的代价不止
// 性能——facets 数在 view 之后、origin 按 `scheduled_task_id` 猜（「事件」/「API」筛选
// 直接 400）、层级与排序写死，三处都是先在一侧修好、另一侧照旧。
//
// RFC-395 I-b：查询经 `PersistenceDb` 使用原生 Drizzle；表和能力从当前会话取得。
// rawRows 按投影的 contract codecs 解码 int8 / boolean；方言函数由 EngineCapabilities 渲染。
// WITH RECURSIVE、行值比较、NULLIF 与拼接保持原有的共同 SQL 语义。

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { loadTaskFailureCodes } from '../taskDetailRead'
import type { WorkflowNameExpression } from '../taskRepositorySql'
import type { TaskMembershipSubquery } from '../taskAuthorization'

import { createTaskListPage, type TaskListPage } from './page'
import type { OwnerIdentityQueries } from '@/modules/identity-access/public/queries'

export function createDatabaseTaskListPage(
  db: PersistenceDb,
  owners: OwnerIdentityQueries,
  /** RFC-567: Resource Catalog's workflow name fragment — injected like `owners`, by the assembly root. */
  workflowName: WorkflowNameExpression,
  /** RFC-676: Collaboration's member task ids subquery — injected the same way. */
  memberTaskIds: TaskMembershipSubquery,
): TaskListPage {
  return createTaskListPage({
    db,
    owners,
    workflowName,
    memberTaskIds,
    failureCodes: async (rows) => await loadTaskFailureCodes(db, rows),
  })
}
