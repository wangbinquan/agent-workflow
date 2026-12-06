# RFC-655 code-capability 读代码托管与仓库事实改经 owner 端口（RFC-294 S17 第二批）

- **状态**：In Progress（2026-12-05：设计门已过、按其修订；实现与用例已写完，集中验证与实现门已过，待 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17（design §12：跨 context 不读他域的表）；分批见
  [RFC-654 design 附录 A](../RFC-654-te-collab-table-access-batch1/design.md)。

## 1. 背景

S17 第一批（RFC-654）之后，表归属门的跨 context 集合还有 112 条。第二批是 code-capability 的 4 条：能力矩阵读模型（`infrastructure/capabilityMatrixRead.ts`）
与它内部的仓库端点解析（`infrastructure/repoEndpointRead.ts`）直接读 integration 的 `webhookEndpoints`、`codeHostConnections`、`webhookTriggers` 与
source-control 的 `cachedRepos`。code-capability 已经为这些事实声明了自己的端口（`RepoEndpointReadPort`），只是实现写在了自己的 infrastructure 里、读的是别人的表。

## 2. 目标

- **G1**：4 条改由 owner 实现：integration 提供代码托管事实（启用的 webhook 端点、连接、`code-round` 触发器），source-control 在已交给别的 context 的仓库身份读
  （RFC-565 的 `createRepositoryIdentityQueries`）上加仓库的脱敏 URL；bootstrap 用它们拼出 code-capability 的端口并交入。模块 JSON 账本 112 → 108。
- **G2**：行为逐字不变：能力矩阵的每个格子（是否配置了代码托管、有没有触发器、有没有唤醒源）与错误一致，两个引擎相同。

## 3. 非目标

- S17 的其余批次；integration 的 webhook / 连接管理面；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的跨 context 表访问集合少这 4 条；账本只删不加。
- **AC-2**：不新增越 DAG 边、跨 context 内部文件对、未消费的 public 名字与 public 面偏差。
- **AC-3**：既有的能力矩阵、仓库端点解析与代码查询用例照常通过（只因接线随改的列在 design）；新增 RFC-655 边界用例并登记。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
