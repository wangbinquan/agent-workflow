# RFC-665 恢复事件与维护状态 / 运行记录改经 owner（RFC-294 S17 第九批）

- **状态**：In Progress（2026-12-06：设计门已过、按其定稿；实现与用例已写完，集中验证中）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17；分批见 [RFC-654](../RFC-654-te-collab-table-access-batch1/design.md) 附录 A 第 9 批
  （“与 W9-E 协调”）；账本条目的 `removeWhen` 已由 RFC-661 改指“S17 第 9 批”。

## 1. 背景（HEAD `1dcb32b3`）

第 9 批 5 条模块账本 + 2 条横向账本，三张表都归 system-operations：

- **`recoveryEvents`**：task-execution 的 `taskArchiveContentCoordinator.ts`、`taskIdleTimeoutPersistence.ts`、`taskRecoveryOperations.ts`（task-execution → system-operations 不在
  offered DAG）。
- **`maintenanceState`**：development-automation 的 `cutoverStore.ts`（cutover 阶段：读 `:18-26`、upsert `:29-36`）、`migrationAssets.ts`（迁移报告：upsert `:224-232`、读 `:239-251`）；
  横向 `platform/persistence/maintenanceState.ts` 的**唯一**生产调用方是 task-execution 的 `taskNodeEventArchiveStore.ts:43-44`（平台
  `EventsArchiveStore` 端口的 `readState` / `writeState`，事件归档的水位 `events_archive_high_water` / `events_archive_pending_append_v1`）；平台的归档机制
  `systemEventsArchive.ts` 早已只经该端口取，没有“平台迁移调用方”（原账本 `why` 已过期）。`readMaintenanceNumber` 只有用例调用。
- **`maintenanceRuns`**：横向 `platform/persistence/maintenanceRunStore.ts`，平台的调度与 Worker 只经已有的平台端口 `MaintenanceRunStore`
  （`platform/background/maintenanceRunStorePort.ts`）使用；构造点三处：`bootstrap/maintenanceWorkerGraph.ts:279`（Worker，单机 / CrewStation 同一个图）、
  `bootstrap/daemonSessionAdapters.ts:145`（PostgreSQL 准入）、`platform/persistence/sqlite/maintenanceAdmissionStore.ts:59`（SQLite 准入连接，唯一调用方是
  `daemonSessionAdapters.ts:95`）。CLI、备份 / 恢复都不构造。

## 2. 目标

- **G1**：7 条改经 owner，不改 owner、不加 DAG 边、不加 `REQUIRED_CONTEXT_EDGES`：
  - `recoveryEvents`：system-operations 新增 `infrastructure/recoveryEventRows.ts`（`append` / `listForTask` / `listForTasks`，语句原样）；task-execution 声明
    `TaskRecoveryEventRowsFactory`，按它持有的句柄绑定（审计与历史在根句柄、归档在快照事务）；bootstrap 经 `composeCrossContextClosure` 交给两个根，空闲超时由
    daemon 根直接交；
  - 两份横向 store 原样迁入 system-operations 的 infrastructure；`maintenanceRuns` 的平台消费方本来就只认平台端口，只给 SQLite 准入连接加一个必填的
    `MaintenanceRunStoreFactory`；`maintenanceState` 给 development-automation 一个自有端口，事件归档的 `EventsArchiveStore` 由 bootstrap 把 task-execution 的事件一半与
    system-operations 的水位一半拼成（`bootstrap/eventsArchiveStore.ts`）。
- **G2**：语句、排序、事务边界与错误码不变；以现有用例与双引擎对拍原语句为准。
- **G3**：模块 JSON 账本 38 → 33、横向账本 2 → 0，同批删开账快照的 7 个哈希；“S17 第 9 批”出开放后继词表。

## 3. 非目标

- W9-E 物理恢复的实现（本批只挪表访问，不改恢复流程）；读模型登记；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的集合恰好少这 7 条、不多一条；横向账本清空；账本、快照与开放后继词表同批更新。
- **AC-2**：每个被搬的读写与原语句双引擎逐项同结果：SQL 与绑定值（PostgreSQL 夹具给每个库的首次写加一次首写标记、给自动提交的写包代际围栏事务：比对前
  两库各预热一次，或只比该表的语句）、行与次序（历史倒序、`limit`）、归档读在快照事务上执行；写在给定的句柄上执行（外层事务内可见、随其回滚）；审计写仍是尽力而为。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
