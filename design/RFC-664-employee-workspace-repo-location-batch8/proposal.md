# RFC-664 数字员工工作区、开发自动化的仓库位置读与 doctor 改经 owner（RFC-294 S17 第八批）

- **状态**：In Progress（2026-12-06：设计门已过、按其订正；实现与用例已写完，集中验证中）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17；分批见 [RFC-654](../RFC-654-te-collab-table-access-batch1/design.md) 附录 A 第 8 批
  （“W4-E8 之前”）；账本条目的 `removeWhen` 已由 RFC-661 改指“S17 第 8 批”。

## 1. 背景（HEAD `3416b803` 实测，按设计门订正）

模块 JSON 账本 49 条里 11 条属第 8 批：

- **source-control 的 `cachedRepos`，5 条**，没有一条是联表、排序或分页，也都不在事务里：
  - development-automation 四个文件都是**按主键的点查、根句柄**：
    - `employeePlatformWorkItemPersistence.ts:64-70`：`currentWorkspace` 的第二句（先读工作区行，有行才按 `cachedRepoId` 取 `local_path`）；
    - `employeeWorkspacePersistence.ts:41-51`：`repositoryLocalPath(cachedRepoId)`；
    - `gitBaselineReader.ts:110-124`：`createRepositoryLocationRead(db).localPath`（baseline 解析、仓库事实采集共用）；
    - `missionReadModels.ts:371-377`：Mission 详情 MR 投影的 `url_redacted`（先读 claim，有 claim 才读地址）。
  - system-operations 的 `infrastructure/local/doctorDiagnostics.ts:75`（PostgreSQL，provider 连接池）与 `:267`（SQLite，只读打开的库文件）：列出非空的
    `url_enc`，检查恢复后密封的仓库 URL 能否解开（RFC-213 AC-12）；system-operations → source-control 不在 offered DAG 里。
- **digital-employee 的表，6 条**：development-automation 的 `employeeWorkspacePersistence.ts`（工作区行的读 / 插入，轮次工作区状态的读 / 插入 / upsert /
  更新）与 `employeePlatformWorkItemPersistence.ts`（审批 saga 的幂等准备〔事务内插入 + 回读〕/ 读 / 两种状态写〔写后通知 RFC-633 的事实变更 sink〕，
  变更候选的插入 / 读 / 提交，发布〔一笔事务里改候选与工作区〕，工作区 head 更新，轮次最新校验）。两个文件除了上面两句 `cached_repos` 点查，**只碰
  digital-employee 的表**，两笔事务也只含这些表，调用方都不传事务句柄。账本“why”里的“联合投影 / 需要专用结果合同”与代码不符，按此订正。

## 2. 目标

- **G1**：11 条全部改经 owner：
  - digital-employee 的 6 条按 R22 **搬代码**：两份持久化里的语句原样迁入 digital-employee 的 infrastructure，development automation 保留自己的两个端口与
    不读表的适配；
  - development automation 的 4 条 `cachedRepos` 改由 source-control 的仓库读回答（`localPath` 新增在 RFC-655 的 `redactedUrl` 旁边）；
  - doctor 的 1 条由 system-operations 声明端口、source-control 实现、bootstrap 交入。
- **G2**：查询结果、排序、事务边界与错误码不变；以现有用例与双引擎对拍原语句为准。
- **G3**：模块 JSON 账本 49 → 38，开账快照同批删这 11 个哈希；“S17 第 8 批”的条目全部清掉，同批从开放后继词表删掉它；没有条目改指收门。

## 3. 非目标

- 读模型登记机制（第 12 批之前另行设计）；W4-E8 的物理合并；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的集合恰好少这 11 条、不多一条；账本、快照与开放后继词表同批更新。
- **AC-2**：每个被搬的读写与 HEAD 的原语句在两个引擎上 SQL 文本与绑定值逐字相同、行与次序相同；工作区当前态仍是“先工作区行、后仓库路径”两句、
  MR 投影无 claim 时仍只发一句；审批 saga 的插入与回读仍在同一事务；发布的两处更新随外层事务一起回滚；doctor 的诊断输出（无密封 / 全部可解 /
  部分解不开 / 读失败）不变。
- **AC-3**：集中验证（tsgo、eslint、prettier、depcheck、`tests/architecture/` 与选出的相关用例，PostgreSQL 抽改动与相关的双引擎文件）；推送后 exact SHA 的
  GitHub Actions 全绿。本会话在推送前另跑本机后端全量（RFC-662 的教训，作为做法而非门槛）。
