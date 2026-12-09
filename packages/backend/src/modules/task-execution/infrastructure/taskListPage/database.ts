// RFC-357 / RFC-359 —— 把 provider 中立的页查询绑到任一数据库客户端上（此前 sqlite.ts / postgresql.ts 两份
// 只差客户端类型）。`owners` 是**注入**的，不在这里 compose：跨 bounded context 去取另一个模块的 provider
// 实现是 RFC-328 明令的债，正解是由装配根注入。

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
