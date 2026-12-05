# RFC-654 技术设计：task-execution 与 collaboration 互读表改经既有端口

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `55ab92cf7`。S17 调研数据：会话临时目录 `s17-research/`（`crossings.json` 有每条的行号与读写）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **本批 12 条**（表 | 文件）与去向：
   - `nodeRunEvents` | `collaboration/infrastructure/humanGateOpenParticipant.ts`（`:329`、`:535` 插文本事件）→ task-execution 已有的 `appendTextEvent`
     （`task-execution/.../humanGatePersistenceParticipant.ts:23`，`collaboration/.../review.ts:880` 已在用）；
   - `taskExecutionIntents` | `collaboration/infrastructure/humanGateContinuationRecovery.ts`（`:15-29` 读待续跑意图）→ task-execution 的查询
     （collaboration → task-execution 是 offered 边），经 collaboration 自有端口由 bootstrap 交入；
   - `taskCollaborators`、`taskFeedback` | `task-execution/infrastructure/taskDeleteRecovery.ts`（`:261-272`）与 `taskFeedback` |
     `task-execution/infrastructure/taskArchiveContentCoordinator.ts`（`:592`）→ RFC-476 的删除参与者（`TaskDeletionCollaborationInTx`，
     `collaboration/.../taskDeletionParticipant.ts:6-21`，bootstrap 在 `daemonModules/taskExecution.ts:473-474` 已交入）；
   - `docVersions`、`taskQuestions` | `task-execution/infrastructure/taskRecoveryOperations.ts`（`:255-294`，旁边已调 `humanGates.lifecycleClarifyRounds`）→
     既有的 `TaskRecoveryHumanGateFactsPort` 加窄方法；
   - `docVersions`、`taskCollaborators` | `task-execution/infrastructure/taskExecutionReadModels.ts` → 既有的澄清导航 / 成员端口
     （`TaskNodeRunClarifyNavPort`、任务成员端口）加窄方法；
   - `taskQuestions` | `task-execution/infrastructure/gateContinuationPreDrivePersistence.ts`、`taskCollaborators` |
     `task-execution/infrastructure/taskEngineApplicationPersistence.ts`、`collaborationGateOperations` | `task-execution/infrastructure/taskIdleTimeoutPersistence.ts`
     → 各自路径上已在用的 collaboration 端口（设计门按读码确定具体端口与方法）；
   - 原则：先复用 owner 已有的端口，确需新查询时加在既有端口上、由 owner 实现；需要在调用方事务里执行的用 tx-bound 形式（与 RFC-648 一致：
     public 合同不出现持久化句柄类型）；不新增 bootstrap 以外的跨模块装配。
2. **账本**：模块 JSON 账本删去这 12 条（只删）；`rfc317-table-ownership.test.ts:77-138` 的 `LEGACY_OWNERSHIP_DEBT` 10 条并入 JSON 账本（同格式，
   `removeWhen` 改指仍开的后继：W4-E8 的 4 条照旧，W4-E9 已核销的 6 条改指 S17 对应批次），用例里的注释（`:66` 写“8 条”）随之删除；
   `INITIAL_DEBT` 的哈希不变（只删不加）。
3. **不动**：读模型登记机制（`taskAuthorization.ts` 的可见性子查询等联合投影留给后面的批次）；S15 范围内的文件不在本批（本批 12 条不涉及）。

## 1. 改动

| 范围                                                  | 改动                 |
| ----------------------------------------------------- | -------------------- |
| collaboration 的 2 个文件、task-execution 的 7 个文件 | 改经端口             |
| 两个模块的端口文件（加窄方法）与实现                  | 由 owner 实现        |
| `bootstrap/` 的装配                                   | 交入（若有新端口）   |
| `rfc317-table-ownership.test.ts`、模块账本 JSON       | 删 12 条、并入 10 条 |

## 2. 读者与锁

由设计门按模拟结果列出；集中验证与实现门补全。

## 3. 行为对拍

既有用例覆盖删除（RFC-476 一族）、归档、恢复、读模型、空闲超时、人工门打开与续跑恢复；新守卫补：这 12 个文件不再引用对方的表（语法树判定，
复用门的扫描函数），以及改走的端口在两个 provider 上的结果与原查询相同（双引擎夹具）。

## 4. 测试策略

新增 `tests/rfc654-te-collab-table-access-boundary.test.ts`：① 本批 12 个（表、文件）对不在门的跨 context 集合里，JSON 账本不含它们，用例文件里没有账本
条目；② 改走的端口在双引擎夹具上与原查询逐项同结果；③ 负对照（伪造的跨表引用被门认出）。登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**。
- **余项**：S17 其余约 11 批（S17 调研的分批表）；读模型登记机制。

## 6. RFC-294 演进

- **本步承担**：S17 第一批，模块账本 114 → 102，账本整理（用例内条目并入 JSON）。
- **留下**：见 §5。

## 附录 A. S17 的分批（2026-12-05 调研，HEAD `55ab92cf7`）

现存跨 context 表访问 124 条 / 69 个文件（模块 JSON 账本 114 条 + 用例内 10 条）与横向账本 2 条。按表的 owner 族分批，每批一个 owner 族、单个会话能一次
实现并验证（约 ≤ 25 个生产文件）：

| 序  | 批次                                                                                                                                                                   | 组                              | 账本变化         | 前置 / 冲突                                                                                                                                                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 本 RFC：task-execution ↔ collaboration 的既有端口；用例内条目并入 JSON                                                                                                 | E（非启动部分）、F（2）         | −12              | 避开 S15 的文件                                                                                                                                                                                    |
| 2   | code-capability 的读取                                                                                                                                                 | L                               | −4               | 在 W4-E8 的物理合并之前                                                                                                                                                                            |
| 3   | 表 owner 订正：`resourceGrants` → resource-catalog、`userRepositoryTransportCredentials` → source-control、`lifecycleAlerts` / `lifecycleRepairAudit` → task-execution | A、D、H（告警与审计）           | −21              | 与 `table-mapping.md` 的旧裁定不同，需在该批的 RFC 里按 RFC-294 design（`:329`、`:341`、`:509-512`、`:540`）裁定并登记偏离；涉及 schema 历史、RFC-398 种子与映射预言、owner 映射与目标 schema 名册 |
| 4   | 蒸馏来源、成员、已提交事件的读取                                                                                                                                       | P                               | −7               | S15 的 `autoDispatch` 复用                                                                                                                                                                         |
| 5   | 启动时的成员种子与活跃用户校验                                                                                                                                         | E（启动）、C（task-execution）  | −9               | —                                                                                                                                                                                                  |
| 6   | identity-access 的用户目录                                                                                                                                             | C（其余）                       | −12              | S15 的 `taskCollab` 复用                                                                                                                                                                           |
| 7   | integration 与 memory 的参与者                                                                                                                                         | O、B（integration）             | −10              | 第 3 批之后                                                                                                                                                                                        |
| 8   | 数字员工工作区、source-control 位置查询、doctor                                                                                                                        | J、K                            | −11              | W4-E8 之前                                                                                                                                                                                         |
| 9   | 恢复事件日志与维护状态存储                                                                                                                                             | H（`recoveryEvents`）、I        | 模块 −5、横向 −2 | 与 W9-E 协调                                                                                                                                                                                       |
| 10  | 单条跨越                                                                                                                                                               | Q、B（knowledge-evolution）     | −8               | 第 3 批之后                                                                                                                                                                                        |
| 11  | development-automation 的 ACL 类型移出名册                                                                                                                             | M（含名册的盲区）               | −7               | 第 3 批之后                                                                                                                                                                                        |
| 12  | 工作组任务房迁入 task-execution                                                                                                                                        | G、F（重排队）                  | −10              | 第 3、5 批之后                                                                                                                                                                                     |
| —   | W4-E8                                                                                                                                                                  | N                               | −4               | —                                                                                                                                                                                                  |
| —   | S15                                                                                                                                                                    | `docVersions`、用户、已提交事件 | −3               | 第 4、6 批之后                                                                                                                                                                                     |
| 末  | 把 `taskAuthorization` 的可见性子查询登记为读模型并收门                                                                                                                | E（谓词）                       | −1（移入登记）   | 需先给门加读模型登记机制（带负对照）                                                                                                                                                               |

另：resource-catalog 的 ACL 名册（`resourceVisibility.ts:29-55` 的 `ACL_TABLES`）只在声明处被门认出，它的使用方不在账本里（第 11 批一并处理）；112 条账本的
`removeWhen` 仍指已完结的 RFC-395 T11，各批落地时改指自己。
