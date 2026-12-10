import { createWorkgroupTaskRoomApplication } from '../application/workgroup/taskRoom'
import {
  createWorkgroupTaskRoomTransactionRunner,
  type WorkgroupTaskRoomDependencies,
} from '../infrastructure/workgroupTaskRoom'
import { createWorkgroupTaskRoomCommands } from '../application/workgroup/taskRoomCommands'
import { createWorkgroupTaskRoomQueries } from '../application/workgroup/taskRoomQueries'
import type { WorkgroupTaskRoomModule } from '../application/workgroup/taskRoomContracts'

// RFC-504: the room's active-user directory is an application adapter (RFC-678: task-execution's
// application/workgroup/taskRoomActiveUsers.ts); bootstrap takes it here together with the room assembly. The dynamic
// workflow revalidation / save-as and the agent visibility check are Resource Catalog's (its composition hands them out).
export { createWorkgroupTaskRoomActiveUsers } from '../application/workgroup/taskRoomActiveUsers'

/**
 * RFC-359 W4-D19b —— 工作组任务房一份装配（此前 SQLite 走 legacy engine 上的薄驱动、PG 走原生实现）。
 * 一笔事务同时交给房间与 TaskExecution 参与者；两个 provider 走同一条路。RFC-678：房间随其四张表归 task-execution。
 * RFC-679：用例在 application，事务运行器与房间会话在 infrastructure。
 */
export function composeWorkgroupTaskRoom(
  dependencies: WorkgroupTaskRoomDependencies,
): WorkgroupTaskRoomModule {
  const transaction = createWorkgroupTaskRoomTransactionRunner(dependencies)
  return createWorkgroupTaskRoomApplication({
    commands: createWorkgroupTaskRoomCommands(dependencies, transaction),
    queries: createWorkgroupTaskRoomQueries(transaction),
  })
}
