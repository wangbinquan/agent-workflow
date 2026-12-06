# RFC-663 任务命令带上操作上下文：入站创建、经 command 传入、写进任务 / 节点事件与日志（RFC-294 W9-C 第二步）

- **状态**：In Progress（2026-12-06：设计门已过、按其修订；实现与用例已写完，集中验证中）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §4.6 W9-C 退出门第四条；第一步为 [RFC-662](../RFC-662-transport-neutral-error-categories/proposal.md)。

## 1. 背景（HEAD `7c0637ebe` 实测）

- identity-access 的 `CommandContext` / `QueryContext`（operationId / correlationId / causationId，RFC-347）只由它的工厂创建（`application/operationContext.ts`），operationId 是服务端
  ULID；直接创建的上下文 correlationId = operationId、无 causation。用到它的是 identity-access、system-operations、memory、resource-catalog 与 CLI 的少数路由；其中 memory 的
  仓库组作用域移动（`memoryRoutes.ts:405-410` → `memoryCatalogOperations.ts:814-951`）是“路由创建 → 命令带入 → 事件行与日志写入三个 id”的完整先例。
- **task-execution 没有任何入站命令创建上下文**：`taskRoutes.ts` 的启动（JSON / multipart）、取消、恢复、节点重试、同步工作流都只传操作者或 taskId；MCP 工具经 bound invoker 跑同一批
  路由，也没有。任务生命周期的已提交事件（`committed_events`，`taskLifecycleCommittedEvents.ts`）不传身份时 `operationRef` 默认 `task-lifecycle:<taskId>:<rev>`、
  `correlationRef` / `causationRef` 为空；节点重试自己造 `task-retry:<taskId>:<ulid>`；日志不带任何请求 id。
- `committed_events` 早有 `operation_ref`（非空）、`correlation_ref`、`causation_ref`（可空）三列，严格解码器已接受后两者为字符串，发布升级的映射预言也已保留三列——同步写入的事件
  填上它们**不需要改表**。

## 2. 目标

- **G1**：任务的入站命令（启动〔JSON、multipart、agent、workgroup〕、取消、恢复、节点重试、同步工作流）在路由处经注入的工厂创建 `CommandContext`（MCP 调用标 `mcp`，其余
  `http`），经 `TaskRouteOperations` 传入命令；没有入站请求的内部调用方（数字员工取消、托管恢复）显式传 `null`。
- **G2**：这些命令在自己事务里写的任务 / 节点已提交事件带上身份：`correlationRef` = 上下文的 correlationId，`causationRef` = 命令的 operationId（事件溯源的惯例：关联整条链、
  因果指向直接引起它的命令）。`operationRef` 与事件组保持原默认（改它会让级联取消的子任务事件在 `(event_group_id, ordinal)` 唯一键上相撞）；节点重试（含仓库准备分支）的生成名与恢复的意图
  用请求的 operationId，于是生成行的 `operation_ref` 把节点运行连回请求。
- **G3**：每个命令一条结构化日志，带 taskId、operationId、correlationId、causationId、传输与结果；失败也写（带错误码）。
- **G4**：各条有会红的变异用例。

## 3. 非目标

- 命令返回之后由驱动写的事件（终态、后续节点）带 id——需要持久的关联列与 schema 历史版本，另议；查询带 `QueryContext`；修复、删除、成员等其余命令；平台 logger 的作用域上下文；
  任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。可见变化只在新增的事件字段与日志行：上述命令写的已提交事件的 `correlationRef` / `causationRef` 由空变为请求的 id，节点重试的 `operationRef` 尾段由本地 ULID 变为请求的
operationId。旧版本读新行：两字段本就可为字符串，严格解码器接受，无版本偏差问题。

## 5. 用户可见变化

无（事件身份字段与日志只供排查）。

## 6. 验收标准

- **AC-1**：经 HTTP 执行全部命令、经 MCP 执行它到得了的四个（启动 JSON、取消、恢复、节点重试），各自写下的已提交事件 `correlationRef` / `causationRef` 等于路由创建的上下文的
  correlationId / operationId，节点重试与恢复的生成行 `operation_ref` 含该 operationId；日志行带齐四个 id、传输与结果。
- **AC-2**：负对照——路由不建上下文、命令丢掉上下文、事件不带身份、日志漏字段，各自都让用例变红。
- **AC-3**：未覆盖的路径（驱动后续事件、其余命令）行为不变；推送后 exact SHA 的 GitHub Actions 全绿。
