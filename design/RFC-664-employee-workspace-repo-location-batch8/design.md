# RFC-664 技术设计：S17 第八批

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `3416b803`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；按设计门定稿）

1. **doctor**：
   - system-operations 在 `composition/required-ports.ts` 声明 `DoctorRepositoryCredentialsPort { listSealedUrls(source: DoctorDatabaseSource) }`（与
     `DoctorTaskLifecyclePort` 并列，同一种原生句柄）；
   - source-control 新增 `infrastructure/sealedRepositoryUrls.ts` 的 `listSealedRepositoryUrls(source)`，两句原生 SQL 原样迁入、按句柄分派（形状同
     task-execution 的 `countLifecycleStates`），经薄的 `composition/sealedRepositoryUrls.ts` 交给 bootstrap；
   - `bootstrap/doctorDiagnostics.ts` 是**唯一**生产构造点（CLI `doctor` 经 `commandBootstraps.runDoctorCommand`；daemon、维护 worker、CrewStation 根都不建
     doctor），交 `{ listSealedUrls: listSealedRepositoryUrls }`。两个模块互不导入，不新增 `REQUIRED_CONTEXT_EDGES`（task-execution 的 doctor 端口是经
     adapter 导入的登记边，这里由 bootstrap 结构绑定）；
   - 打开句柄、判断能否解开、`(unavailable: …)` 兜底仍在 doctor：`checkSealedCredentials(repositories)` 改为异步，`checkPostgresqlSealedCredentials(runtime,
repositories)`、`checkConfiguredDatabase(contract, liveSchema, tasks, repositories, configuration?)`、`createLocalDoctorDiagnosticsFactory(…, runtimeBinary,
repositories)` 多一个必填参数；同文件 provider 孪生账本那一条不变（名字与理由都不变）。
2. **development-automation 读 `cachedRepos`（4 个文件）**：全是按主键的点查，**没有可拆的联表**：
   - source-control 的 `createRepositoryIdentityQueries(db)` 加 `localPath(repositoryId)`（语句原样搬来）；MR 投影改用 RFC-655 已有的 `redactedUrl`（同一句）；
   - development automation 的端口：沿用 `RepositoryLocationRead`，新增 `DevelopmentRepositoryReads`（再加 `redactedUrl`）；
   - `composeDevelopmentAutomation` 的选项与 `composeDevelopmentMissionOperations` 的选项各加必填的 `repositories`；`createMissionReadModelQueries(db,
repositories)`、`getMissionMergeRequestView(db, repositories, missionId, repositoryId)`；
   - 删除：`gitBaselineReader.ts` 的 `createRepositoryLocationRead`、无调用方的 `resolveActionBaseline`、吃句柄的便捷 `createRepositoryBaselineResolver`，
     以及 `repositoryFactsCollector.ts` 吃句柄的 `createRepositoryFactsCollector`（用例改用 `…FromLocations` 加 source-control 的读）；
   - 装配：`bootstrap/daemonModules/developmentAutomation.ts` 在根句柄上建一次 `createRepositoryIdentityQueries(db)`，交给两个装配。
3. **development-automation 读写 digital-employee 的表**：两份文件实质上是 digital-employee 的持久化（见提案 §1），按 R22 搬代码，不改 owner、不做调用方
   事务参与者（没有调用方传事务）：
   - digital-employee 新增 `infrastructure/employeeCaseWorkspaceRows.ts`（工作区与轮次状态 7 个方法）与 `infrastructure/employeePlatformWorkItemRows.ts`
     （审批 saga、候选、发布、head、轮次校验 10 个方法，连同 RFC-633 的 `approvalsChanged` 与两笔事务），语句原样；
   - 两个工厂**经 digital-employee 的模块根 `composition.ts` 导出**，不走 `composition/<name>.ts`：RFC-310 的 OS 架构清单
     （`design/RFC-310-rule-driven-development-digital-employee/os-architecture-manifest.json`，由 `rfc310-digital-employee-os-architecture` 精确比对）只承认模块根与
     `public/*` 作为进入 digital-employee 的入口；清单同批加一条 `bootstrap/developmentEmployeeStores.ts -> composition`；
   - development automation 保留 `EmployeeWorkspacePersistence`、`EmployeePlatformWorkItemPersistence` 两个端口与原文件名，文件改为不读表的适配：
     `createEmployeeWorkspacePersistence(rows, repositories)`、`createEmployeePlatformWorkItemPersistence(stores)`；`currentWorkspace` 在这里由“digital employee 的
     工作区行 → source-control 的 `localPath`”两句组成（digital-employee → source-control 不在 offered DAG，路径读不能随代码迁走）；
   - 新端口类型：`EmployeeCaseWorkspaceRows`、`EmployeePlatformWorkItemRows`、`DevelopmentEmployeeStorePorts { caseWorkspaces, platformWorkItems, repositories }`；
   - 新装配文件 `bootstrap/developmentEmployeeStores.ts`（登记 `BOOTSTRAP_FILES`）：`composeDevelopmentEmployeeStores(db, processFactChanges)`（第二个参数必填可为 `undefined`，每个调用方都要表态），返回类型是
     digital employee 推断的行类型与 development automation 端口唯一的对照处；daemon 的数字员工模块包建一次（交会话的事实变更 sink），图交付、工作区、
     平台工作项与详情读者共用；`composeGraphDevelopment`、`composeDevelopmentEmployeeWorkspace`、`composeDevelopmentEmployeePlatformWorkItems` 以必填的
     `stores` 取代 `db` / `processFactChanges`，`createDevelopmentEmployeeCaseWorkspaceDetailReader(stores)`。
4. **账本与门**：删 11 条与对应快照哈希（49 → 38）；`OPEN_SUCCESSORS` 删“S17 第 8 批”（无条目改指收门），注释改为第 9～12 批，负对照加一条已关闭的第 8 批；
   专属锁 `tests/rfc664-employee-workspace-repository-location-boundary.test.ts` 走 `tests/helpers/closedTableCrossings.ts`，不扫全仓，登记 guard-manifest。
5. **RFC-653 / RFC-380**：两笔事务原样迁到 digital employee，没有新的事务回调、没有在事务回调里直接调工厂；rfc629 的扫描与上限不变（见 §6 记录）。新的装配
   函数只在模块包里调用，rfc380 不受影响。

## 1. 改动

设计门模拟实测 63 个文件：

- 源码 25 个，其中新增 5 个：digital-employee 的 `infrastructure/employeeCaseWorkspaceRows.ts`、`infrastructure/employeePlatformWorkItemRows.ts`，source-control 的
  `infrastructure/sealedRepositoryUrls.ts`、`composition/sealedRepositoryUrls.ts`，`bootstrap/developmentEmployeeStores.ts`；
- `tests/` 下 36 个：31 个既有用例、新守卫、`architecture/census.ts`（`BOOTSTRAP_FILES`）、`architecture/rfc317-table-ownership.test.ts`、
  `helpers/developmentAutomation.ts`（独立部署选择多一个 `repositories`）、账本 JSON；
- `architecture/guard-manifest.json` 与 `design/RFC-310-rule-driven-development-digital-employee/os-architecture-manifest.json`。

typecheck 在 37 个用例文件报 68 处（新参数、`stores` 取代 `db`、doctor 端口、删除的便捷函数），机械随改。另有 9 处运行期的源码锁随改：

- `rfc633-fact-change-write-sites`：审批写的方法体改从 digital employee 的文件读；
- `rfc498-…-graph-delivery-bridge-out-of-composition-boundary`：图交付装配的两个字段；
- `rfc495-…-platform-work-items-out-of-composition-boundary` 两例：该 composition 只许交出三个名字，bootstrap 不得从它取新名字——
  `bootstrap/developmentEmployeeStores.ts` 的端口类型写成 `Parameters<typeof composeDevelopmentEmployeePlatformWorkItems>[0]['stores']`；
- `rfc359-w4-d12-adapters` / `rfc359-w4-d13-adapters` 的“无 provider 孪生”锁：不再持句柄的文件（`gitBaselineReader.ts`、`repositoryFactsCollector.ts`、
  DA 的平台工作项适配、两个员工 composition）改为断言不含 `PersistenceDb`，digital employee 的两个新文件断言含；
- `rfc370-doctor-configuration-bindings`：`checkConfiguredDatabase(...)` 的调用文本；
- `rfc310-digital-employee-os-architecture`：OS 清单 JSON 加一条边（见 §0 第 3 条）；
- `rfc317-table-ownership`：账本、哈希、后继词表、注释，负对照加“第 8 批”已关闭。
  另：本会话把 `composeDevelopmentEmployeeStores` 的事实变更 sink 改为必填可为 `undefined`（设计门小项 5），约 15 个用例调用点随之显式传 `undefined`。

## 2. 测试策略

新守卫 `tests/rfc664-employee-workspace-repository-location-boundary.test.ts`（文件名含 `boundary`，登记 guard-manifest，12 个用例、双引擎 19 例）：

- 扫描只取改动文件：11 键不在账本；消费方不引用这五张表，其中五个文件不再引用任何表；四个 owner 文件只引用自己的表、不越界；
- 一次的负对照：11 处引用加回、digital employee 的行文件拷进 development automation、密封 URL 文件拷进 system-operations、digital employee 读 `cached_repos`；
- 15 条必填断言（条件类型，typecheck 生效）与锚定接线锁：`bootstrap/developmentEmployeeStores.ts` 三个成员、数字员工模块包（交会话 sink、三处 `stores`、
  详情读者）、开发自动化模块包（两个装配都交同一个 `repositories`）、`bootstrap/doctorDiagnostics.ts`、三个装配的绑定，删除的便捷函数不回来；
- 双引擎录语句对拍内联的原语句：SQL 与绑定值、行与次序（三次 attempt 乱序播种、缺仓库的工作区、缺 claim / 缺地址的 MR 投影 1 / 2 句）；
- 会话 sink 经装配到达审批写（不匹配的写不通知、无 sink 不通知）；saga 事务内回读与重放；写入（工作区、轮次状态三种写、候选、发布、head）；
  发布在工作区表不可用时整笔回滚（两个引擎都能区分“同一事务”），以及随外层事务回滚；
- doctor：密封 URL 与原语句同行（空串与 NULL 被跳过），报告（无库 / 无密封 / 全部可解 / 部分解不开 / 读失败）两个引擎端到端（SQLite 用文件库）。
  设计门对守卫做了 22 种突变（含引擎专属的 4 种），全部变红。

## 3. 偏离与余项

- **偏离**：无。
- **余项**：无联合投影留给读模型登记；memory 拿到的仓库身份读多了一个它不用的 `localPath`。

## 4. RFC-294 演进

- **本步承担**：S17 第 8 批。

## 5. 设计门记录

派生只读 subagent（只审功能）在临时副本（`3416b803`）整批模拟 63 个文件：11 条全部清偿、门的集合 49 → 38 恰好这 11 个键、无新增；RFC-653 扫描、RFC-376 结构计数与架构报告各门
与基线相同；tsgo、eslint、prettier、oxlint、depcheck 通过；`tests/architecture/` 1,521 例过，475 个相关文件 4,156 例过（随改的锁已修，`rfc321` 为导出副本缺 git 历史的环境性红），
PostgreSQL 17.12 + SQLite 改动与相关的双引擎文件全过；守卫 22 种突变全部变红。

- **阻断（文档，已改）**：原 §0 第 2、3 条把选择留给设计门，且前提不成立——四处 `cached_repos` 都是按主键的点查、没有可拆的联表；两份持久化实质上属于 digital-employee。按模拟定稿。
- **应修（全部采纳）**：S1 digital-employee 的工厂经模块根 `composition.ts` 导出（RFC-310 OS 清单）；S2 RFC-495 锁的端口类型在 bootstrap 推断；S3 运行期源码锁列全；S4 doctor 的形状写明；
  S5 删四个吃句柄的便捷函数；S6 审批事实变更通知的接线锁。
- **小项**：N1 过期注释改写；N2 AC-3 改为“本会话做法”；N3 rfc317 头注释注明为历史；N4 不加（可选）；N5 sink 改为必填可空（采纳）；N6 模拟里已改写注释。

## 6. 集中验证（2026-12-06）

- **候选**：设计门模拟补丁原样应用到 HEAD `656cb1e5`（与模拟基线代码相同，干净应用），加本会话的 sink 必填可空（约 15 个用例调用点显式传 `undefined`）、过期注释与 rfc317 头注释。
- **静态**：tsgo 0 错，67 个改动路径 eslint `--max-warnings 0`、prettier 无告警；`bun run depcheck` 通过（4,894 个模块，0 条违规）；guard-manifest 四处行数按实际刷新
  （其中一处是模拟里的新守卫）。
- **后端全量（SQLite）**：3,321 个用例文件 27,951 例过、1 例红——`rfc167-dynamic-workflow-engine` 的 approve 一例在四路并行负载下超过自设的 5 秒期限，既有时序余量；本 RFC 改的是
  开发自动化、数字员工与 doctor，不在那条路径上。
- **PostgreSQL**：设计门在两个引擎上跑过改动与相关的双引擎文件（476 例）与守卫；以 exact SHA 的 CI 为准。

## 7. 实现门记录（2026-12-06）

另起的派生只读 subagent（只审功能）：**通过，带一条应修（只在用例）**，无功能回归。搬走的语句与 HEAD 原文件 `diff -w` 只差类型注解与去掉的身份包装（过滤、`ORDER BY attempt_ordinal
DESC LIMIT 1`、三种冲突处理、RETURNING、LIMIT、事务与事务句柄上的语句、`approvalsChanged` 逐字相同），都绑在守护进程根句柄上；`currentWorkspace` 与 MR 投影的语句次序、短路与空值处理不变；
doctor 15 个场景（SQLite 文件路径 8 个、PostgreSQL 连接池 7 个）在基线与候选上输出逐字节相同；唯一的生产装配点接对；账本恰好少 11 个键、架构报告除来源 SHA 行外相同。SQLite + PostgreSQL 17.12
26 个核心文件 277 例、另 14 个改动文件 53 例过；SQLite 323 个相关文件与 `tests/architecture/` 3,067 例过（`rfc321` 为副本缺 git 历史的环境性红）。

- **应修（采纳）**：标题写“提交后通知”的用例在事务外写，`queueAfterCommit` 立即执行，分不出“提交后”与“立即”——把通知改成直接调用（提交前、回滚也通知）全部用例仍绿（HEAD 上同样缺）。
  守卫加一例：事务内的审批写只在提交后通知、回滚不通知；本会话复验该突变下这一例变红。
- **另（采纳）**：守护进程把统计会话的 sink 交给数字员工模块包（`daemonApplication.ts`）此前没有用例钉住——守卫加一条锚定锁，补齐“会话 → 模块包 → 装配 → 审批写”整条链。
