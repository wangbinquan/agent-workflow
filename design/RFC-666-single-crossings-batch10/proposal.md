# RFC-666 单条跨越改经 owner（RFC-294 S17 第十批）

- **状态**：Draft（2026-12-06）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17；分批见 [RFC-654](../RFC-654-te-collab-table-access-batch1/design.md) 附录 A 第 10 批
  （“第 3 批之后”）；账本条目的 `removeWhen` 已由 RFC-661 改指“S17 第 10 批”。

## 1. 背景（HEAD `3ca99af9`）

模块账本 33 条里 8 条属第 10 批，分散在六对 context 之间：

- resource-catalog 的 `mcpRuntimeTestSessions` × identity-access `infrastructure/userAccessPersistence.ts`；
- memory 的 `memories` × runtime-management `infrastructure/realtimeStore.ts`；
- resource-catalog 的 `plugins` × intent `infrastructure/intentApplyArtifactLifecycle.ts`（应用 journal 里插件与技能版本的事务清理）；
- runtime-management 的 `runtimes` × intent `infrastructure/intentSqlPersistence.ts` 与 resource-catalog `infrastructure/agentBranchPorts.ts`；
- resource-catalog 的 `resourceGrants`、`skills`、`skillVersions` × knowledge-evolution `infrastructure/fusionRepository.ts`（融合候选、技能版本、记忆成员的同事务写入）。

## 2. 目标

- **G1**：8 条改经 owner：owner 提供读写参与者（事务内调用就交事务句柄），消费方以自有端口取、bootstrap 交入；只服务 owner 表的代码按 review-2026-12-06 R22 优先迁回 owner；
  不加 DAG 边。
- **G2**：语句、排序、事务边界与错误码不变；以现有用例与双引擎对拍原语句为准。
- **G3**：模块 JSON 账本 33 → 25，同批删开账快照的 8 个哈希；“S17 第 10 批”出开放后继词表。

## 3. 非目标

- 读模型登记；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的集合恰好少这 8 条、不多一条；账本、快照与开放后继词表同批更新。
- **AC-2**：每个被搬的读写与原语句双引擎逐项同结果（行、顺序、事务内可见性与回滚）。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
