# RFC-722 设计：任务命令的余项带上下文

落点：task-execution 的 `application/`（命令与房间命令）、`application/ports/`（生命周期写入的可选身份、房间端口的 causation）、`public/commands.ts`（删除与修复的上下文参数）、
`inbound/http/`（任务路由与房间路由创建上下文）；bootstrap 只把既有的上下文工厂交给房间路由（同任务路由）。不新增上下文边，不改 schema。约定沿用 RFC-663 design §0 第 3、4 条
（已写入 RFC-294 design §4.1 与 §12），本 RFC 只把它补到余下的命令上。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **失败路径上的写带 id**：`TaskRuntimeLifecyclePersistence.trySet` 的输入加可选的已提交事件身份（适配器已把输入原样交给写入序列，序列已转交 `committedEventIdentity`，调研
   `infrastructure/taskRuntimeLifecyclePersistence.ts`、`taskLifecycleWriteSequence.ts`）；`retryNode.ts` 的 `escalateUnsafeContinuation`（经 `assertRollbackBaselinesPresent`，重试与
   同步工作流都走它）与重试取消子任务失败时的置 `failed`，传命令上下文的身份。驱动在命令返回之后写的事件仍不带 id（W9-C2 第 1 项）。
2. **删除与修复收上下文**：`public/commands.ts` 的 `delete` 与 `applyRepair` 加必填、可为 `null` 的上下文参数（同 RFC-663 对取消与恢复的处理：每个调用方都要表态）；任务路由创建上下文
   （`taskRoutes.ts` 的上下文由 6 处变 8 处），MCP 有绑定的同样；内部调用方（自动修复等）显式传 `null`。修复改变任务状态时写的生命周期事件带 id；删除不写事件。
3. **工作组任务房收上下文**：七个房间路由创建上下文（bootstrap 把任务路由已有的上下文工厂交给房间路由）；房间事件的 `correlationRef` 由新铸的事件组 id 改为上下文的 correlationId，
   `causationRef` = operationId；`operationRef`、事件组 id 与序号不变（事件组 id 仍留在 `operationRef` 一侧可查）。
4. **命令日志**：删除、修复与房间命令经 `loggedTaskCommand` 各写一行（`command`、`outcome`、失败时的 `errorCode`、`taskId`、`operationId`、`correlationId`、`causationId`、`transport`），
   成功与失败都写；没有上下文的内部调用不写。命令名按既有前缀（`task.delete`、`task.repair`、`task.room.<动作>`，设计门按代码定名）。
5. **行为不变**：HTTP 与 MCP 的状态与响应体、WebSocket 帧逐字节相同；事件时间仍取原来的时钟。若已提交事件的摘要覆盖 id 两列，摘要随之变化，设计门实测并写入 §1。
6. **退出门（可判定，各带会红的变异）**：
   - R1：两个引擎上，AC-1 列出的每个调用期间追加的每条已提交事件，correlationRef = 上下文的 correlationId、causationRef = operationId；
   - R2：删除、修复与房间命令在公开合同里声明上下文参数（扩 RFC-663 的声明检查，带负对照）；内部调用方显式传 `null`；
   - R3：每次调用恰好一行命令日志（成功与失败）；自动修复不写日志、事件 id 仍为空；
   - R4：HTTP 与 MCP 的状态与响应体、WebSocket 帧改动前后逐字节相同；
   - R5：房间事件的 `operationRef`、事件组与序号不变，金样差异只在两个 id；
   - R6：驱动在命令返回之后写的事件仍为空 id（第 1 项的“不做”有用例钉住）。

## 1. 盘点（调研，设计门复核）

| 位置                                                                                                                                          | 今天                               | 之后                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------ |
| `application/taskRoutes/retryNode.ts` 的 `escalateUnsafeContinuation`（经 `assertRollbackBaselinesPresent`：重试与 `syncWorkflow.ts` 都调用） | 置 `failed` 的事件无 id            | 带命令的 id                                            |
| `retryNode.ts` 重试取消子任务失败时的置 `failed`                                                                                              | 无 id                              | 带命令的 id                                            |
| `public/commands.ts` 的 `delete`、`applyRepair`                                                                                               | 不收上下文                         | 必填、可为 `null`                                      |
| `application/taskRepair.ts` 修复写的生命周期事件                                                                                              | 无 id                              | 带命令的 id；自动修复仍为空                            |
| `application/workgroup/taskRoomLoad.ts` 与 `taskRoomCommands.ts` 的八处写                                                                     | `correlationRef` = 新铸的事件组 id | = 上下文的 correlationId，`causationRef` = operationId |
| `inbound/http/workgroupTaskRoutes.ts` 的七个路由                                                                                              | 不创建上下文                       | 创建                                                   |
| 命令日志                                                                                                                                      | 删除、修复、房间命令不写           | 各写一行                                               |

钉住今天行为、需要随改的用例（调研列出、设计门核对）：`tests/rfc663-task-command-operation-context-boundary.test.ts`（`taskRoutes.ts` 恰有 6 个上下文、声明检查）、
`tests/fixtures/rfc678-workgroup-task-room-goldens.json`、rfc678 / rfc679 的房间用例、`tests/rfc359-w8-auto-repair-conformance.test.ts`（自动修复的 id 为空）。

## 2. 测试策略

- **先写、先在 HEAD 上跑绿**：HTTP 与 MCP 的状态与响应体、WebSocket 帧的对拍（两个引擎）；改后的事件 id 与日志的用例钉改后的值（在 HEAD 上红，红的原因正是缺 id）。
- R1～R6 各有用例；声明检查带负对照；房间金样只改两个 id。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`tests/architecture/` 全目录、守卫清单、共享池。

## 3. RFC-294 演进

W9-C2 第二步：task-execution 的命令都按 RFC-663 的约定带上下文（命令、事件、日志三者对得上）；工作组任务房的 `correlationRef` 收敛到约定。

## 4. 偏离与余项

- **偏离**：无。
- **余项**：W9-C2 第三步（恢复记录发起请求）另立；裁定为不做的项见 RFC-721 design §0 第 1 条。
