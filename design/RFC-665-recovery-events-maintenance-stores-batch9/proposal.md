# RFC-665 恢复事件与维护状态 / 运行记录改经 owner（RFC-294 S17 第九批）

- **状态**：Draft（2026-12-06）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17；分批见 [RFC-654](../RFC-654-te-collab-table-access-batch1/design.md) 附录 A 第 9 批
  （“与 W9-E 协调”）；账本条目的 `removeWhen` 已由 RFC-661 改指“S17 第 9 批”。

## 1. 背景（HEAD `1dcb32b3`）

第 9 批 5 条模块账本 + 2 条横向账本，三张表都归 system-operations：

- **`recoveryEvents`**：task-execution 的 `taskArchiveContentCoordinator.ts`、`taskIdleTimeoutPersistence.ts`、`taskRecoveryOperations.ts`（task-execution → system-operations 不在
  offered DAG）。
- **`maintenanceState`**：development-automation 的 `cutoverStore.ts`、`migrationAssets.ts`；横向 `platform/persistence/maintenanceState.ts`（平台归档与迁移调用方直接依赖）。
- **`maintenanceRuns`**：横向 `platform/persistence/maintenanceRunStore.ts`（平台 worker 与适配器共用；直接迁入模块会新增平台反向边）。

## 2. 目标

- **G1**：7 条改经 owner：system-operations 提供这三张表的读写（事务内调用就交事务句柄），消费方以自有端口取、bootstrap 交入；两份横向 store 迁入 system-operations 的
  infrastructure，平台调用方经平台自己声明的端口取（不新增平台 → 模块的边）。按 review-2026-12-06 R22 优先搬代码，不改 owner。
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
- **AC-2**：每个被搬的读写与原语句双引擎逐项同结果（行、顺序、事务内可见性与回滚）。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
