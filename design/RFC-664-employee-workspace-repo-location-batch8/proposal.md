# RFC-664 数字员工工作区、开发自动化的仓库位置读与 doctor 改经 owner（RFC-294 S17 第八批）

- **状态**：Draft（2026-12-06）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17；分批见 [RFC-654](../RFC-654-te-collab-table-access-batch1/design.md) 附录 A 第 8 批
  （“W4-E8 之前”）；账本条目的 `removeWhen` 已由 RFC-661 改指“S17 第 8 批”。

## 1. 背景（HEAD `3416b803` 实测）

模块 JSON 账本 49 条里 11 条属第 8 批：

- **source-control 的 `cachedRepos`，5 条**：development-automation 的 `employeePlatformWorkItemPersistence.ts`、`employeeWorkspacePersistence.ts`、`gitBaselineReader.ts`、
  `missionReadModels.ts`（仓库名称 / 路径的联表或解析），以及 system-operations 的 `infrastructure/local/doctorDiagnostics.ts`（以原生 SQL 读 `cached_repos.url_enc`，检查恢复后
  密封的仓库 URL 能否解开，RFC-213 AC-12；system-operations → source-control 不在 offered DAG 里）。
- **digital-employee 的表，6 条**：development-automation 的工作区持久化与平台工作项持久化读写 `employeeCaseWorkspaces`（2）、`employeeRoundWorkspaceStates`（2）、
  `employeeApprovalSagas`（1）、`employeeChangeCandidates`（1）（账本注明：联合投影，需要专用结果合同与事务 / 排序等价性用例）。

## 2. 目标

- **G1**：11 条改经 owner：source-control 提供仓库位置 / 名称与密封 URL 的读（consumer 自有端口、bootstrap 交入）；digital-employee 的表由它提供读写参与者，或把只服务这些表的
  持久化代码迁回 owner（按 review-2026-12-06 R22“能靠搬代码解决的不靠改 owner”，设计门逐文件裁定）。
- **G2**：查询结果、排序、事务边界与错误码不变；以现有用例与双引擎对拍原语句为准。
- **G3**：模块 JSON 账本 49 → 38，同批删开账快照里这 11 个哈希；“S17 第 8 批”是这些条目的最后去处，同批从门的开放后继词表删掉它（RFC-661 的规则）。

## 3. 非目标

- 读模型登记机制（第 12 批之前另行设计）；W4-E8 的物理合并；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的集合恰好少这 11 条、不多一条；账本、快照与开放后继词表同批更新。
- **AC-2**：每个被搬的读写与原语句双引擎逐项同结果（行、顺序、事务内可见性）；doctor 的诊断输出不变。
- **AC-3**：推送前本机后端全量（改的是共享的读写面）；推送后 exact SHA 的 GitHub Actions 全绿。
