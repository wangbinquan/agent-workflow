# RFC-709 workspace-insight 的调用图索引缓存归宿主实例（RFC-294 S20 第五族：workspace-insight）

- **状态**：In Progress（2026-12-16：设计门通过〔整批模拟；一个守护进程内两个引擎对 HEAD 0 差异，一个配置交给两个应用与 HEAD 相同、两个分别组合的配置隔离；3 条应改与 8 条细项已并入，design §5；宿主状态组胜过平铺的键〕；待在共享 main 上实施）。Draft 时的记载：2026-12-16：调研完成〔只读 subagent，origin/main `94ed8f8cf` 的后端代码；关键事实本会话复核过源码〕，待设计门。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：
  按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能）。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S20（R35：组合根按 design §10.4 确定 owner 与生存期；“workspace-insight 按索引数据源判缓存范围”）。前四族：RFC-697（按应用）、
  RFC-698（按守护进程）、RFC-699（按应用）、RFC-706（按应用）。本 RFC 是第五族（workspace-insight）；第六族 platform/workspace 是 RFC-710，与本 RFC 共用 design §0 第 2 条立的宿主状态组。

## 1. 背景（调研于 `94ed8f8cf` 的代码）

- **状态**（账本族 `workspace-insight-index` 的 2 条 `pending`）：`modules/workspace-insight/application/callGraph/callTargets.ts` 的模块级 `_indexCache`（工作区根 → 类到文件索引的承诺；并发的首次请求共用一个承诺、构建失败即删）与
  `invalidateCallGraphIndex(root)`。没有过期、没有上限，只在构建失败或失效时删。
- **消费方**：只有 HTTP `GET /api/tasks/:id/call-targets`（经 `taskWorkspaceInsight` 组合，每个应用一次）；MCP、WebSocket、作业都没有。
- **失效的接线在部署配置里**：独立部署的 `standaloneSelections` 造维护用的文件系统适配器时把 `invalidateCallGraphIndex` 交给它（`bootstrap/standalone.ts:125`），工作区被清理（任务结束、修剪、启动恢复）时
  调用；托管部署从不失效；维护 worker 是另一个 realm，它调的 `invalidateCallGraphIndex` 清的是它自己那份空表（既有，见 design §3）。
- **数据源**：只有工作区里的文件（本地扫源文件；托管经任务卷的 `class-index` 操作）；数据库只把任务映射到路径、不缓存。提供方切换时源与候选共用应用 home 与工作区；分别组合的应用（测试）各有各的。

## 2. 目标

- **缓存归实例**：同一文件里的工厂 `createCallGraphIndexCache()`（`classIndexFor` / `invalidate` 方法体逐字，普通对象字面量），`getCallTargets` 与 `worktreeExpandCtx` 收实例；模块级状态删除。
- **实例随宿主**：每个部署配置造一次（独立部署在 `standaloneSelections`、托管在 `composeCrewStationProfile`），放进部署选择的宿主状态组 `hostState`（design §0 第 2 条），失效的接线指向同一个实例；
  经部署选择交到应用与 HTTP 组合。同一个守护进程里源与候选两个提供方应用共用（与今天相同）；分别组合的配置（测试）各有各的。
- **账本收口**：2 条 `pending` 删除、`workspace-insight-index` 族清零；`rfc546` 与分析器的池安全清单随之收紧。
- **不变**：一个守护进程内每条语句、错误（404 `task-not-found`、404 `call-target-repo-unresolved`、410 `task-worktree-missing`、422 `call-target-method-required`（`ValidationError` 的 `validation` 类别映射到 422，设计门 S3））、应答与时序；去重与失败即删的语义。

## 3. 非目标

- 其余 S20 族（platform/workspace 由 RFC-710、task-execution 最后）；让维护 worker 的清理也失效守护进程的缓存、给缓存加上限或随内容变化失效（既有缺口，记为余项）；任何安全加固。

## 4. 能力影响清单

无。同一个守护进程内语义不变（源与候选照旧共用一份缓存）；分别组合的配置不再共用——只在测试里出现，按 R35 的“不同范围隔离”是预期。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 无模块状态**：`callTargets.ts` 不再有模块级状态与 `invalidateCallGraphIndex` 导出；生产里工厂只在两个部署配置的组装函数里各造一次；失效的接线与路由用的是同一个实例。
- **AC-2 AC-15 的正反场景**：同一个配置交给两个应用时共用一份缓存、失效对两边都生效；两个分别组合的配置互不影响。
- **AC-3 行为**：调用图相关套件全过；一个守护进程内对 HEAD 0 差异。
- **AC-4 账本与门**：`pending` 少 2、族清零；单例普查、`architecture:report --gates` 通过；新守卫登记 guard-manifest；部署选择的键清单随之更新。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿（他人引入的红按归因单列）。
