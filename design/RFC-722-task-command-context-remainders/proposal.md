# RFC-722 任务命令的余项带上下文（RFC-294 W9-C2 第二步）

- **状态**：Done（2026-12-18，`c60fba837`，CI run 50431941175 全绿；同日 Draft、设计门之后 In Progress）。依据：只读 subagent 的 W9-C2 调研（HEAD `431af5226`，RFC-721 design §0 第 1 条的第 2、5、8 项），本会话读码复核
  （`application/taskRoutes/retryNode.ts` 的失败升级、`application/ports/taskRuntimeLifecyclePersistence.ts` 与其适配器的身份转交、RFC-663 design §0 的约定）。
  用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；
  本 RFC 不关闭或收缩任何既有能力（§4）。设计门与实现门由本会话派生的只读 subagent 执行，只审功能；设计门 2026-12-18 通过（无 blocking，应改已折入 design §0 / §1 / §2，记录见 design §5）；实现门同日通过（无 blocking，处置与复验见 design §7）。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/plan.md) plan §4.6 的 W9-C2（逐条裁定见 [RFC-721](../RFC-721-single-error-family/design.md) §0 第 1 条）。

## 1. 背景

RFC-663 定下约定：入站适配器为每次命令调用创建一个上下文，命令在自己事务里写的任务 / 节点已提交事件带 `correlationRef` = 上下文的 correlationId、`causationRef` = 命令的
operationId，每个命令写一行结构化日志（`loggedTaskCommand`）。它覆盖了启动、取消、恢复、节点重试与同步工作流，余下三处没有跟上：

- **命令失败路径上的写**：节点重试与同步工作流发现回滚基线丢失时把任务升级为 `failed`（`escalateUnsafeContinuation`），重试取消被取代的子任务失败时也把任务置 `failed`——
  这两处的写发生在命令自己的调用里，上下文就在作用域内，事件却不带 id；
- **任务的删除与修复**：两个命令不收上下文；修复写的生命周期事件不带 id，删除不写事件；两者都不写命令日志；
- **工作组任务房**：七个房间路由不创建上下文，房间事件的 `correlationRef` 是每次调用新铸的事件组 id，与约定不一致。

## 2. 目标

1. 上述命令都收上下文：删除、修复与七个房间命令由入站适配器创建（HTTP，MCP 派发到同一路由）；它们没有无请求的调用方，上下文非空（自动修复走私有路径，事件 id 仍为空）。
2. 命令在自己调用里写的事件都按约定带 id：重试与同步的失败升级（三个调用处）、修复改动任务状态时的事件与它交给恢复的那一步、房间事件与解散人员后的延迟唤醒（`operationRef`、事件组与序号不变，只改两个 id）。
3. 每个命令调用写一行命令日志，成功与失败都写；没有上下文的内部调用不写。

## 3. 非目标

- 驱动在命令返回之后写的事件（W9-C2 第 1 项，裁定不做）；委托启动（第 3 项）；查询上下文（第 4 项）；task-execution 以外的命令（第 5 项其余）；collaboration 的
  `correlationRef`（第 8 项另一半）；schema 变化；HTTP / MCP / WebSocket 的请求、响应与帧的任何变化。
- 安全相关的任何内容。

## 4. 能力影响清单

没有关闭或收缩任何既有能力。可观察的变化（按 RFC-663 的约定补齐，没有新的对外接口）：

- 上述事件在 `committed_events` 里的 `correlation_ref` / `causation_ref` 由空（房间：事件组 id）变为命令上下文的 id；`payload_json` 含这两个 id，`payload_digest` 随之变化（设计门实测）；
- 删除、修复与房间命令各多一行命令日志；
- 修复交给恢复之后，恢复意图的 id 与恢复世代的 `operation_ref` 是请求的 operationId（RFC-663 的约定：命令引起的恢复以命令的 operation id 为意图；改前新铸一个 ULID），
  没有 API 暴露这两个值（实现门发现，design §0 第 2 条）。

## 5. 用户故事

- 作为排查一次失败重试的运维：任务被升级为 `failed` 的那条事件带着发起重试的请求的 operationId，和重试的其他事件、日志对得上。
- 作为排查任务房操作的运维：房间事件与命令日志按同一个 correlationId 关联。
- 作为 API 调用方：没有任何响应、错误或帧的变化。

## 6. 验收标准

- **AC-1**：两个引擎上，重试与同步因快照丢失或子任务存活失败、重试取消子任务失败、每种改变任务状态的修复选项（含交给恢复）、七个房间命令（HTTP，MCP 有绑定的同样）与延迟唤醒：命令自己写的每条已提交事件
  correlationRef = 上下文的 correlationId、causationRef = operationId；任一处丢掉或调换身份都让用例变红。
- **AC-2**：删除、修复（公开合同）与房间命令（`taskRoomContracts.ts`）声明非空的上下文参数（扩 RFC-663 的声明检查，带负对照）。
- **AC-3**：每次调用恰好一行命令日志，成功与失败都写；自动修复不写、事件 id 仍为空。
- **AC-4**：HTTP 与 MCP 的状态与响应体、WebSocket 帧改动前后逐字节相同（删除、修复、重试 / 同步失败由提交的用例按完全相等钉住）；房间事件的 `operationRef`、事件组与序号不变，金样的差异只在两个 id。
- **AC-5**：驱动（`engine/`、`application/drive/`）在命令返回之后写的事件仍不带 id（W9-C2 第 1 项的裁定，有源码守卫钉住）。
