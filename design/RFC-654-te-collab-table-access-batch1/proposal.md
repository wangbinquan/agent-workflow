# RFC-654 task-execution 与 collaboration 互读表改经 owner 端口（RFC-294 S17 第一批）

- **状态**：In Progress（2026-12-05：设计门已过、按其修订；实现与用例已写完，集中验证与实现门已过，待 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17（design §12：跨 context 不读他域的表）。

## 1. 背景

S17 的门是 `tests/architecture/rfc317-table-ownership.test.ts`，它把“文件引用了别的 context 拥有的表”的集合与两份精确账本逐条比对、只许删不许加。
2026-12-05 实测：模块账本 114 条 / 68 个文件（`tests/fixtures/rfc395-module-table-ownership-debt.json`），另有 10 条写在用例文件里的
`LEGACY_OWNERSHIP_DEBT`（其注释写“8 条”），横向账本 2 条；按表的 owner 族分成约 12 批（S17 调研）。

第一批是 task-execution 与 collaboration 之间的 12 条：collaboration 读写 task-execution 的 2 条（人工门打开时往 `nodeRunEvents` 插文本事件、续跑恢复
读 `taskExecutionIntents`），task-execution 读写 collaboration 的 10 条（删除恢复路径读 `taskCollaborators`、删除恢复与归档路径删 `taskFeedback`，恢复、读模型与空闲超时
路径读 `docVersions` / `taskQuestions` / `taskCollaborators` / `collaborationGateOperations`）。两个模块之间已经有成套端口（RFC-476 的删除参与者、
恢复用的人工门事实端口、澄清续跑端口、task-execution 的 `appendTextEvent`），多数读写只是没走它们；成员事实另开一个窄端口，评审门归属改由 collaboration 读自己的表。

## 2. 目标

- **G1**：这 12 条改经 owner 的端口（既有端口加窄方法；成员事实新开一个窄端口；评审门归属改由 collaboration 读自己的表），由 bootstrap 交入；模块 JSON 账本 114 → 112（删这 12 条、并入用例内 10 条），门的跨 context 集合 124 → 112。
- **G2**：账本整理：用例文件里的 10 条并入 JSON 账本（同一格式、写明后继），注释的条数随之正确；不新增条目。
- **G3**：行为逐字不变：删除、归档、恢复、读模型、空闲超时与人工门打开的结果、事务边界与错误码不变。

## 3. 非目标

- S17 的其余批次；读模型登记机制（等第一个需要登记联合投影的批次再加）；S15 的用例迁移。
- 任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的跨 context 表访问集合少这 12 条；账本只删不加；用例文件里不再有账本条目。
- **AC-2**：不新增越 DAG 边、跨 context 内部文件对、未消费的 public 名字与 public 面偏差（这些门都为 0 或钉死）。
- **AC-3**：既有的删除、归档、恢复、读模型、空闲超时、人工门与评审访问用例照常通过；只因接线或源码锁随改的用例列在 design §2；新增 RFC-654 边界用例并登记。
- **AC-3a**：评审访问判定不变；`resolveReviewAccess` 多一条按主键的点查（声明的差异）。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
