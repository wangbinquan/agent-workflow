# RFC-709 设计：workspace-insight 的调用图索引缓存归宿主实例

落点：workspace-insight 的 `application/callGraph/callTargets.ts`（工厂与类型）、`composition.ts`（转出工厂与类型）与路由组合（收实例）；bootstrap 的 `deploymentProfile.ts` / `deploymentSelections.ts`（宿主状态组）、
`standalone.ts` 与托管配置（各造一次、失效接线）、`standaloneMaintenanceWorker.ts`（worker 自己的那份）、`daemonApplication.ts` 与 `daemonHttpComposition.ts`（交下去）。RFC-294 S20 第五族。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **工厂留在原文件**：`createCallGraphIndexCache(): CallGraphIndexCache`（`classIndexFor(root, content)` 与 `invalidate(root)`，方法体逐字；普通对象字面量，不冻结）；`getCallTargets(callGraphIndex, …)` 与
   `worktreeExpandCtx(callGraphIndex, root, content?)` 第一个参数收实例；`invalidateCallGraphIndex` 删除。
2. **谁造实例——宿主（部署配置）**，按 R35“按索引数据源判缓存范围”：数据源是工作区里的文件，提供方切换时源与候选共用同一个应用 home 与工作区；失效者是部署配置组装的维护文件系统适配器，它在任何应用存在之前就造好了。
   缓存与它的失效者放在同一个范围——部署配置每个进程造一次（`main.ts` 在启动前 `selectDeployment(...).profile()` 一次），即今天模块级状态的生存期，生产里就是守护进程宿主（design §10.4 的“宿主”一行）。
   - **宿主状态组**（本 RFC 立、RFC-710 沿用）：部署选择（`DeploymentSelections`）今天装的是部署选定的适配器；宿主范围的共享状态不是适配器，但要被配置自己的适配器闭包引用、又要随选择交到应用。新增一个必填的
     选择键 `hostState: DeploymentHostState`，把这类实例收在一处、写明其范围（C14 的创建者 = 部署配置），而不是把它们混成平铺的“选择”；本 RFC 放 `callGraphIndex`，RFC-710 加 `materializingSpaces`。
     选择的键清单（`DEPLOYMENT_SELECTION_KEYS`、rfc394、rfc431）多一个键。
   - 否决按应用（RFC-547 / 697 的形状）：要么把维护文件系统改成按会话造的工厂（改选择的合同、托管的 `bind()`、worker 的效果与两处文本锁），要么在宿主里再造一份缓存的扇出登记——都只为换来切换后候选重扫每个索引；
     按应用的缓存本身正确（被清理的工作区先 410、路径含任务 id、修剪过的工作区不会重建），但失效者在宿主范围。
   - 否决挪进 source-control 的版本内容（跨 context 搬家）；否决记为账本例外（S20 退出门不成立）。
3. **注入**：`hostState.callGraphIndex` 必填；独立部署在 `standaloneSelections` 里 `const callGraphIndex = createCallGraphIndexCache()`，维护文件系统的 `invalidateWorkspacePath: (path) => callGraphIndex.invalidate(path)`；
   托管在 `composeCrewStationProfile` 里造（不失效，同今天）；维护 worker 的组合给自己的 `invalidateWorkspacePath: () => undefined`（与今天的实际效果相同：它清的本就是 worker realm 里那份空表）。经
   `...profile.selections` → `deploymentSelectionsOf` → `daemonApplication.ts` → `daemonHttpComposition.ts`（`composeTaskWorkspaceInsight({ callGraphIndex })`）→ `getCallTargets`。
4. **C14 状态归属**：

   | 对象           | 创建者                   | 共享键                           | 并存实例                                                           | 切换                             | 停止                                             |
   | -------------- | ------------------------ | -------------------------------- | ------------------------------------------------------------------ | -------------------------------- | ------------------------------------------------ |
   | 调用图索引缓存 | 部署配置（每个进程一次） | 工作区根路径（托管为工作区引用） | 同一守护进程的源与候选、同一应用的各入口共用；分别组合的配置各一个 | 切换前后同一个实例（与今天相同） | 随进程释放；条目在工作区清理时失效、构建失败即删 |

5. **不变量**：一个守护进程内语句、错误、应答与时序不变（不加 await）；不加 facade；跨模块 import 只是 bootstrap 改取工厂与类型（替代原来的函数）。

## 1. 盘点（调研于 `94ed8f8cf` 的代码）

- 缓存 `callTargets.ts:25-46`；读者 `worktreeExpandCtx`（`:57-67`）← `getCallTargets`（`:108-153`）；路由 `taskWorkspaceInsightRoutes.ts:249-271` → `taskWorkspaceInsight.ts:67-68`（每个应用一次，
  `daemonHttpComposition.ts:355-374`）；MCP 不在范围（`rfc329McpSurfaceLedger.ts:1153`）。
- 失效：`standalone.ts:122-126` → `nodeWorkspaceMaintenanceFilesystem.ts:45`、`:58`、`:70`（`removeWorkspace` 里）← `workspaceMaintenance.ts:167`；在守护进程 realm 里生效的路径：任务执行的 `finalizeWorkspace`
  （`daemonApplication.ts:641`）、持久消费者 `nudgeWorkspacePrune`（`daemonSession.ts:462-465`）、webhook 终态的收尾（`daemonModules/integration.ts:105-107`）、启动的 `workspace-maintenance-recovery`
  （`daemonApplication.ts:1069-1081`）；维护 worker（`maintenanceWorkerSupervisor.ts:119`）里的 `invalidateCallGraphIndex`（`standaloneMaintenanceWorker.ts:16`、`:43`）清的是 worker realm 自己的空表；托管不失效
  （`crewstationWorkspace.ts:176-180`、`taskImageWorkspace.ts:517-518`）。
- 数据源：`local/repositoryRevisionContent.ts:85-97`、`:140`（扫源文件、读文件），托管 `crewstation/repositoryRevisionContent.ts:259-261`；切换时两个会话拿同一份 `...profile.selections`（`daemonStart.ts:341-352`、
  `:368`、`:398`）与同一个 `appHome`（`daemonSession.ts:279`）；被清理的工作区先 410（`callTargets.ts:142-149`），修剪过的工作区不会重建（`taskLifecycle.ts:442-444`、`repositoryPreparationRetry.ts:60-61`）。

## 2. 测试策略

- **新守卫** `tests/rfc709-call-graph-index-host-instance-boundary.test.ts`：`callTargets.ts` 无模块状态（普查同判据外加 let / 集合 / 值检查）、旧名字不再出现；工厂在 `src` 里恰好两处，分别在
  `standaloneSelections` 与 `composeCrewStationProfile` 的函数体里（普查跳过 bootstrap 文件）；`composition.ts` 一行普通转出；独立部署的失效接线指向同一个 const；`hostState` 在每一层必填；负对照。
- **两个应用的测试** `tests/rfc709-call-graph-index-two-applications.test.ts`（不登记 manifest；按 plan §7 AC-15）：一个配置交给两个应用时只建一次索引、失效对两边都生效；两个分别组合的配置互不影响。
- **随改的测试**（调研实测约 15 个文件）：六个调用图测试、`module-contract-workspace-insight`、`rfc453`、`rfc527` / `rfc528` 的文本锁、`rfc394` 与 `architecture/rfc431` 的选择键计数、
  `helpers/deploymentSelectionPartition`、分析器的池安全清单、`rfc546`、账本（−2 行）。
- **计数预期**（叠在 RFC-706 之后）：普查 213 → 211；`pending` 10 → 8；族 3 → 2；池安全清单 8 → 7；rfc629 清单、rfc700 计数不变；选择键 +1；守卫进只读池与语料簇、两个应用的测试进应用池。
- **集中验证**：按 RFC-294 plan §0 第 7 条在共享 main 上进行、不建临时副本，确切提交以托管 CI 为准。

## 3. 偏离与余项

- 无偏离。说明：宿主状态组是部署选择的新类别（共享状态而非适配器），design §0 第 2 条写明理由；部署配置在开发热重载下随 `main.ts` 一起重建，与今天模块级状态的生存期相同。
- 余项（既有、本 RFC 不改）：维护 worker 的清理不失效守护进程的缓存（只占内存，被清理的工作区先 410）；托管从不失效；缓存无上限；内容变化后索引陈旧。其余 S20 族（platform/workspace、task-execution）。

## 4. RFC-294 演进

S20 第五族：workspace-insight 的模块级服务状态清零（宿主实例，经部署选择的宿主状态组）。

## 5. 设计门（待做）
