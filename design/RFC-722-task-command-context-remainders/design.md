# RFC-722 设计：任务命令的余项带上下文

落点：task-execution 的 `application/`（命令与房间命令）、`application/ports/`（生命周期写入的可选身份、房间端口的 causation）、`public/commands.ts`（删除与修复的上下文参数）、
`inbound/http/`（任务路由与房间路由创建上下文）；bootstrap 只把既有的上下文工厂交给房间路由（同任务路由）。不新增上下文边，不改 schema。约定沿用 RFC-663 design §0 第 3、4 条
（已写入 RFC-294 design §4.1 与 §12），本 RFC 只把它补到余下的命令上。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；设计门 2026-12-18 的结论已折入，§5）

1. **失败路径上的写带 id**：`TaskRuntimeLifecyclePersistence.trySet` 的输入加可选的 `committedEventIdentity`（适配器把输入原样展开交给写入序列，序列已转交这个字段）。
   重试与同步的升级 `escalateUnsafeContinuation` 有三个调用处，都传命令上下文的身份：`assertRollbackBaselinesPresent`（重试与同步的准入前检查）、`rollbackRunsForContinuation`
   （只有同步在准入之后调用，`live-child-survived` 与重置之后的 `snapshot-lost` 两处升级）；重试取消子任务失败时的置 `failed` 同样。这些帮助函数的身份参数**按类型必填**
   （`taskCommandEventIdentity(context: TaskCommandContext)` 的非空重载），漏传在编译期报错。升级同时写的 `recovery_events` 没有 id 列，不变。
2. **删除与修复收上下文**：`public/commands.ts` 的 `delete` 与 `applyRepair` 加**必填、非空**的上下文参数——它们的生产调用方只有任务路由（MCP 的 `delete_task`、`repair_alert`
   派发到同一路由），没有内部调用方（RFC-663 只在有真实内部调用方时才允许 `null`）；自动修复走私有的 `RepairExecutionInput`，那里是 `null`、事件 id 仍为空、不写日志。
   任务路由创建上下文（`taskRoutes.ts` 的上下文由 6 处变 8 处）。修复改变任务状态的写（`setTask`）带 id；修复交给恢复的那一步（`resumeTaskAs`）带上同一个上下文
   （端口签名加上下文参数，同重试与同步把上下文交给恢复）；修复经人工门重新派发时写的是 collaboration 的事件（其身份是 collaboration 的操作，W9-C2 第 8 项不做的那一半），不带修复的 id。
   删除不写已提交事件。
3. **工作组任务房收上下文**：房间命令的合同在 `application/workgroup/taskRoomContracts.ts`（不是 `public/`），七个命令都收**非空**上下文（房间没有无请求的调用方）；
   七个房间路由各创建一个（bootstrap 把任务路由已有的上下文工厂交给房间路由，测试装配 `tests/helpers/productionPerformanceApplication.ts` 同样）；端口 `ports/workgroupTaskRoom.ts`
   加 `causationRef`，参与方原样转交。房间事件的 `correlationRef` 由新铸的事件组 id 改为上下文的 correlationId、`causationRef` = operationId；`operationRef`（每个命令的常量，例如
   `workgroup-task-room.post-message.v1`）、`event_group_id` 与序号不变——事件组 id 仍在 `event_group_id`。
   **解散人员后的延迟唤醒**（`continueIfStillParked`：配置更新调用里立即一次、响应之后 2.5 秒再一次）两次都带配置更新的 id：它由那次命令引起（RFC-294 design §4.1），上下文在内存里，
   W9-C2 第 1 项“持久化”的障碍不适用。驱动（`engine/`、`application/drive/`）在命令返回之后写的事件仍不带 id。
4. **命令日志**：删除、修复与房间命令经 `loggedTaskCommand` 各写一行（`command`、`outcome`、失败时的 `errorCode`、`taskId`、`operationId`、`correlationId`、`causationId`、`transport`），
   成功与失败都写；`outcome` 指命令是否抛错（修复交给恢复失败时路由答 200 `{ ok: false, outcome: 'apply-failed' }`，日志的 `outcome` 仍是 `ok`）。命令名沿用路由的观测动作（RFC-616）：
   `task.delete`、`task.repair`，房间 `workgroup.message`、`workgroup.deliver`、`workgroup.confirm`、`workgroup.plan-confirm`、`workgroup.config`、`workgroup.cancel-assignment`、
   `workgroup.save-as-workflow`。没有上下文的内部调用不写。
5. **行为不变**：HTTP 与 MCP 的状态与响应体、WebSocket 帧（任务主题与任务列表）、任务行、恢复与审计行、房间行逐字节相同；事件时间仍取原来的时钟。已提交事件的 `payload_json` 是包含两个 id 的规范信封、
   `payload_digest` 是它的 sha256，所以这些事件的摘要随之变化（设计门实测 40 条全变）；事件 id、组、序号、聚合序号与 `operation_ref` 不变。
6. **退出门（可判定，各带会红的变异）**：
   - R1：两个引擎上，AC-1 列出的每个调用里**命令自己写的**每条已提交事件，correlationRef = 上下文的 correlationId、causationRef = operationId（含同步准入之后的两处升级、修复交给恢复的那一步、
     延迟唤醒；三个 id 互不相同的用例，防止调换）；
   - R2：删除、修复（公开合同）与房间命令（`taskRoomContracts.ts`）声明非空的上下文参数（扩 RFC-663 的声明检查，带负对照）；自动修复的私有输入为 `null`；
   - R3：每次调用恰好一行命令日志（成功与失败）；自动修复不写日志、事件 id 仍为空；
   - R4：HTTP 与 MCP 的状态与响应体、WebSocket 帧改动前后逐字节相同——删除、修复、重试 / 同步失败的回答由提交的用例按规范化后**完全相等**钉住（房间由 rfc678 金样钉住）；
   - R5：房间事件的 `operationRef`、`event_group_id` 与序号不变，金样差异只在两个 id；
   - R6：驱动（`engine/`、`application/drive/`）在命令返回之后写的事件仍为空 id（源码不引用命令上下文的守卫，第 1 项的“不做”）。

## 1. 盘点（设计门实测）

| 位置                                                                                       | 今天                               | 之后                                                 |
| ------------------------------------------------------------------------------------------ | ---------------------------------- | ---------------------------------------------------- |
| `escalateUnsafeContinuation` 经 `assertRollbackBaselinesPresent`（重试与同步的准入前检查） | 无 id                              | 带命令的 id                                          |
| `rollbackRunsForContinuation`（同步准入之后，两处升级）                                    | 无 id                              | 带命令的 id                                          |
| 重试取消子任务失败时的置 `failed`（`retryNode.ts:498-513`）                                | 无 id                              | 带命令的 id                                          |
| 升级写的 `recovery_events`                                                                 | 无 id 列                           | 不变                                                 |
| 公开合同的 `delete` / `applyRepair`                                                        | 不收上下文                         | 必填、非空                                           |
| 修复的 `setTask` 与交给恢复的那一步                                                        | 无 id                              | 带命令的 id（端口加上下文）                          |
| 自动修复                                                                                   | 无 id、无日志                      | 不变                                                 |
| 修复经人工门重新派发                                                                       | collaboration 的 id                | 不变（W9-C2 第 8 项）                                |
| 房间的八处写（`taskRoomCommands.ts`）                                                      | `correlationRef` = 新铸的事件组 id | = 上下文 correlationId，`causationRef` = operationId |
| 延迟唤醒                                                                                   | 事件组 id                          | 配置更新的 id                                        |
| 七个房间路由                                                                               | 不创建上下文                       | 各创建一个                                           |
| 命令日志                                                                                   | 删除、修复、房间不写               | `task.delete`、`task.repair`、`workgroup.*`          |

钉住今天行为、需要随改的用例：`tests/rfc663-task-command-operation-context-boundary.test.ts`（上下文 6 → 8、声明检查、房间声明的负对照、R6 的源码守卫——随之成为语料扫描，guard-manifest 的行数与
`minCorpusFiles` 更新）、`tests/fixtures/rfc678-workgroup-task-room-goldens.json` 与 rfc678 的装配锚点、`rfc679-workgroup-room-session-handover`（两处 `correlationRef`）、
`rfc679-…-application-boundary`（五个锚点）、`rfc164-workgroup-engine.test.ts`、`rfc349-task-execution-provider-runtime.test.ts`、`rfc675-…`（顺序锚点）、迁移层的 `rfc395-a2-task-definition.test.ts`、
`tests/rfc359-w8-auto-repair-conformance.test.ts`（自动修复的 id 为空，不变），约 60 处只改类型的调用点（16 个用例与助手文件）、共享池（新用例进 SQLite 应用池）。

## 2. 测试策略

- **先写、先在 HEAD 上跑绿**：删除、修复与重试 / 同步失败在 HTTP 与 MCP 上的状态与响应体按规范化后完全相等（R4，设计门的探针只在 scratch 里，这里提交成用例）；
  房间的回答与帧由 rfc678 金样钉住。改后的值（事件 id、命令日志）钉改后的值（在 HEAD 上红，红的原因正是缺 id 或缺日志）。
- R1～R6 各有用例：同步准入之后的升级与修复交给恢复的那一步各有驱动它们的用例；一条三个 id 互不相同的升级用例（防止调换 correlation 与 causation）；声明检查带负对照；房间金样只改两个 id；
  R6 是源码守卫。
- 新用例进推送档的 PostgreSQL 通道（`TEST_BACKEND_POSTGRESQL_FILES`，规划器用例 26 → 27），同 RFC-720 / 721。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`tests/architecture/` 全目录、守卫清单、共享池。

## 3. RFC-294 演进

W9-C2 第二步：task-execution 的命令都按 RFC-663 的约定带上下文（命令、事件、日志三者对得上）；工作组任务房的 `correlationRef` 收敛到约定。

## 4. 偏离与余项

- **偏离**：无。
- **余项**：W9-C2 第三步（恢复记录发起请求）另立；裁定为不做的项见 RFC-721 design §0 第 1 条。

## 5. 设计门（2026-12-18，本会话派生的只读 subagent，只审功能）

在 `1656b4b8c` 的 scratch 副本里整批模拟实现（40 个文件），补丁在 `1656b4b8c` 上干净应用；结论**通过（有应改，无 blocking）**：两个引擎各 32 个场景（重试 / 同步失败、删除、修复各选项、
房间七个命令，HTTP 与 MCP），HEAD 与候选的状态与响应体、MCP 结果、WebSocket 帧、事件行（两个 id 之外）、任务 / 恢复 / 审计 / 房间行 0 处差异；命令写的 40 条事件都带上下文的 id，
62 行日志每次调用一行。变异 32 个抓 28 个，存活的四个是用例缺口，已按上文处理：

- **S1** `escalateUnsafeContinuation` 有三个调用处，设计漏了同步准入之后的 `rollbackRunsForContinuation`（只改它的变异存活）→ 补进 §0 第 1 条，身份参数按类型必填；
- **S2** 修复交给恢复的那一步没有规定（交出去的 `pending` 准入事件不带 id）→ 端口加上下文，同重试与同步；
- **S3** “内部调用方显式传 `null`”的前提不成立：公开的 `delete` / `applyRepair` 只有路由调用，自动修复走私有输入 → 两者改为非空；
- **S4** 房间命令的合同不在 `public/` → 措辞改正、非空、声明检查覆盖 `taskRoomContracts.ts`；**S5** 延迟唤醒未定 → 带配置更新的 id；
- **S6** R4 没有提交的用例在响应体多出字段时变红（两个变异存活）→ 删除、修复、重试 / 同步失败的回答按规范化后完全相等提交成用例；
- **小项**：命令名沿用路由的观测动作；修复日志的 `outcome` 指是否抛错；R1 的措辞改为“命令自己写的”（房间的驱动在后台、修复的重新派发是 collaboration 的事件）；新用例进 PostgreSQL 通道；
  三个 id 互不相同的升级用例（调换的变异存活）；端口字段名 `committedEventIdentity`；§0 第 3 条括注改正（`operationRef` 是常量，组 id 在 `event_group_id`）；§1 的随改用例清单补全。
- **实测**：门禁前后都过（共享池重算后同步）；SQLite 969 个文件、两个引擎 25 个文件、共享进程各自都过；新用例在 HEAD 上 11 条红 10 条（各因缺 id 或缺日志，余下一条钉自动修复的空 id）。
