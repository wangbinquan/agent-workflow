// RFC-357 —— 测试侧保留 `listTaskOperationsPage(db, actor, raw, options)` 的旧调用形状。
//
// 生产代码里这条依赖由装配根注入（`bootstrap/daemonModules/taskExecution.ts` 把 identity-access 的
// `OwnerIdentityQueries` 传进 `composeTaskExecutionCatalogSources`）——模块自己去 compose
// 另一个 context 的 provider 是 RFC-328 精确判红的跨 context 桥。测试不在那份守卫的语料里，
// 这里就地组装即可，于是 29 个既有调用点一行都不用改。

import type { Actor } from './auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/ownerIdentityQueries'
import { createDatabaseTaskListPage } from '@/modules/task-execution/infrastructure/taskListPage/database'
import { taskListViewerOf } from '@/modules/task-execution/infrastructure/taskListPage/authorization'
import type {
  TaskOperationsPageOptions,
  TaskOperationsRawQuery,
} from '@/modules/task-execution/infrastructure/taskListPage/filters'
import type { TaskOperationsPage } from '@agent-workflow/shared'
import { workflowNameExpression } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { taskMembershipSubquery } from './taskMembershipFacts'

export async function listTaskOperationsPage(
  db: PersistenceDb,
  actor: Actor,
  rawQuery: TaskOperationsRawQuery,
  options: TaskOperationsPageOptions = {},
): Promise<TaskOperationsPage> {
  return await createDatabaseTaskListPage(
    db,
    composeOwnerIdentityQueries(db),
    workflowNameExpression,
    taskMembershipSubquery,
  ).list(taskListViewerOf(actor), rawQuery, options)
}
