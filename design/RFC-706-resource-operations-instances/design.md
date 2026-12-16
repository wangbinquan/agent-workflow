# RFC-706 设计：resource-catalog 的操作协调器、代理启动保留与资源包应用锁归应用实例

落点：resource-catalog 的 `application/agents/agentLaunchReservation.ts`（工厂与类型）、`composition/resourceOperationCoordinators.ts`（工厂）、`composition.ts`（两行普通转出）、
`infrastructure/agentPersistenceSemantics.ts` 与 `composition/classicCatalogs.ts`（删除检查收实例）、`infrastructure/resourcePackageAtomicApply.ts`（锁进引擎）、`public/participants.ts`（只转出类型）；
task-execution 的 `application/launch/taskLaunchArms.ts`（启动臂收实例）；bootstrap 的 `daemonApplication.ts`（MCP 协调器）、`daemonModules/resourceCatalog.ts`（插件协调器与保留）、
`daemonModules/observation.ts`、`daemonModules/taskExecution.ts`、`daemonHttpComposition.ts`（逐层交下去）。RFC-294 S20 第四族（resource-catalog）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **工厂留在原文件**：`createAgentLaunchReservation(): AgentLaunchReservation`（Map 收进闭包，`acquire` / `release` / `isLaunching` 方法体逐字；类型与工厂同文件——没有适配器实现它；`public/participants.ts`
   只转出类型）；`createResourceOperationCoordinator()`（`resourceOperationCoordinators.ts`，`new ResourceOperationCoordinator()` 只在工厂里）；`const applyLock = createAtomicApplyLock()` 挪进
   `createResourcePackageAtomicApplyOperations` 的函数体（引擎每个应用一个，RFC-520；CLI 是另一个进程、本就自己一个）。都返回普通对象或类实例，不 `Object.freeze`（模块级的冻结持有者普查看不见）。
2. **谁造实例——按应用**（RFC-294 design §10.4 的“应用 / provider 会话”一行）：
   - MCP 协调器在 `composeDaemonApplication` 里以 `const mcpOperationCoordinator` 造一次（紧挨 `mcpProbe`，RFC-538 的先例）：观察包的诊断先于资源目录包组合、构造时就要它，放进任一个包都要重排包的
     次序；交到观察包（运行时测试诊断）、资源目录包（MCP 目录与写时钟）与 HTTP 的探测用例。
   - 插件协调器以 `const pluginOperationCoordinator`、代理启动保留以 `const agentLaunches` 在 `composeDaemonResourceCatalogModules` 里各造一次；保留交给 `composeClassicCatalogs`（代理删除的持久化语义），
     并经包的返回值交到任务执行包（路由启动与启动参与者两个启动臂共用一个）。
   - 否决“守护进程级”（RFC-698 的形状）：没有跨切换完成的东西——持有者都在冻结时排空，那一刻对象为空；宿主级反而保留跨应用的耦合，还要从 `daemonStart` 穿过会话与应用多一条必填字段。
   - 否决记为账本例外：S20 的退出门不成立。否决把保留放进 `composeClassicCatalogs` 或任务执行包：前者让实例跨 context 由目录装配持有，后者组合得比资源目录包晚。
3. **注入**：每一层必填、一个绑定名（`mcpOperationCoordinator`、`pluginOperationCoordinator`、`agentLaunches`；前两个名字沿用，rfc364 的文本锁 `coordinator:mcpOperationCoordinator` 照旧成立，守卫禁的是
   这两个名字的导出与模块级声明）；`composition.ts` 对两个工厂各一行普通转出（RFC-697 实现门 S1：守卫钉住不许记忆包装）；字段类型从作用域里已有的类型推出。
4. **C14 状态归属**（RFC-294 proposal C14）：

   | 对象         | 创建者                                 | 共享键                      | 并存实例                                           | 切换                                                         | 停止                                    |
   | ------------ | -------------------------------------- | --------------------------- | -------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------- |
   | 代理启动保留 | 资源目录包（每个应用）                 | 代理 id                     | 同应用的两个启动臂与删除共用；两个应用各一个       | 冻结排空启动请求与节拍后候选新造；回滚复用源的组合与它的实例 | 随应用释放；条目在启动的 `finally` 里放 |
   | MCP 协调器   | `composeDaemonApplication`（每个应用） | MCP id（去重另加探测哈希）  | 同应用的诊断、目录与 HTTP 探测共用；两个应用各一个 | 同上                                                         | 随应用释放；id 空闲即删条目             |
   | 插件协调器   | 资源目录包（每个应用）                 | 插件 id（去重另加检查哈希） | 同应用的插件目录共用；两个应用各一个               | 同上                                                         | 同上                                    |
   | 资源包应用锁 | 引擎（每个应用一个引擎）               | 用户:预览令牌               | 同应用的提交共用；跨应用、跨进程由持久认领决定     | 同上                                                         | 键在结算后删除                          |

   物理资源（design §10.4“共享资源另判”）：插件安装每次写新铸的代次目录、更新检查 `mkdtemp`、运行时测试按会话目录、探测进程不写共享文件，没有两个实例写同一个可变目标，内存锁按应用足够；资源包应用
   本就以 journal 的持久唯一键互斥。

5. **不变量**：一个应用内语句、错误、应答、键与时序不变（不加 await）；跨模块 import：bootstrap 改取三个工厂、task-execution 的两个值 import 换成一个类型 import（调研实测 `crossContextImports` −2）；
   不加 facade。清单变化预期（调研实测）：`ambientWiring` −7、`moduleSymbolOwners` −4、`publicSurfaces` −1、`mutationEntrypoints` 不变。

## 1. 盘点（调研于 `33ada77fd` 的代码）

- 保留：`agentLaunchReservation.ts:22-40`；启动臂取放 `taskLaunchArms.ts:159`、`:253-255`（持有期跨过复核、完整性检查、校验与 `launchRoot`）；启动臂每个应用造两次（`providerRuntime.ts:366` 路由启动、
  `:368` 启动参与者）；入口 HTTP `POST /api/agents/:id/tasks`、定时 / webhook / 事件触发的代理目标；删除检查 `agentPersistenceSemantics.ts:53-60`（删除事务里第一步）经 `composeClassicCatalogs`
  （`classicCatalogs.ts:84`）；入口 HTTP `DELETE /api/agents/:id` 与 MCP `resource_write`。
- 协调器：类在 `infrastructure/resourceOperationCoordinator.ts:19-136`；bootstrap 取用 `daemonModules/resourceCatalog.ts:46-55`、`:131-139`、`:148`，`daemonModules/observation.ts:13`、`:105`，
  `daemonHttpComposition.ts:116`、`:676`；MCP 的更新 / 删除 / 改名、探测（去重、代次、结算 409）、运行时测试诊断；插件的创建 / 更新 / 删除 / 改名 / 升级 / 检查更新。
- 应用锁：`resourcePackageAtomicApply.ts:623`、`:806-807`；引擎在 `composeResourcePackageRuntime`（`postgresqlResourcePackageCatalog.ts:131`）每个应用一次（`daemonHttpComposition.ts:282`），
  CLI 另一个进程（`commandBootstraps.ts:152`）。
- 切换：冻结暂停后台写者、排空业务请求（`databaseMigrationDaemonAdmission.ts:73-85`、`:137-164`、`:180-227`、`:312-322`），定时循环的暂停等在途节拍（`providerBackground.ts:89-99`、`:285-297`），
  运行时测试的暂停排空在途轮次；候选在监听静默后冻结组合（`daemonProviderSession.ts:216-239`），源留作回滚（`:223-234`），候选恢复后源关闭（`:263-272`）。

## 2. 测试策略

- **新守卫** `tests/rfc706-resource-operations-instance-boundary.test.ts`：三个文件无模块状态（普查同判据外加 let / 集合 / 值检查）；协调器文件只导出工厂、保留文件只导出工厂与类型；`createAtomicApplyLock()`
  只在引擎的函数体里；`createResourceOperationCoordinator(` 在 `src` 里恰好两处（`composeDaemonApplication` 里的 `const mcpOperationCoordinator`、资源目录包里的 `const pluginOperationCoordinator`），
  `createAgentLaunchReservation(` 恰好一处（资源目录包里的 `const agentLaunches`），`new ResourceOperationCoordinator(` 只在工厂里；`composition.ts` 两行普通转出；旧导出名与模块级声明不再出现；
  从构造到每个消费点的锚点与必填字段；负对照（提到 bootstrap 模块作用域——普查跳过 bootstrap 文件、第二处构造、某个消费点拿到新实例、可选字段加默认值、记忆包装）。
- **两个应用的测试** `tests/rfc706-resource-operations-two-applications.test.ts`（两个引擎，不登记 manifest；按 plan §7 AC-15 第一行）：同一应用两个入口共用（两个启动臂与删除看见同一个保留；观察包、
  目录包与 HTTP 探测同一个 MCP 协调器）；同宿主两个应用隔离：A 持有保留时 A 的删除 409、B 的删除成功（反之亦然），阻塞的探测下 B 同哈希的探测自己跑、A 不被 B 的探测取代，同 id 插件写不跨应用
  等待，同预览令牌的资源包应用不跨引擎排队、由持久认领决定。
- **随改的测试**（调研实测 26 个文件）：rfc546（`FAMILIES` 去掉 `resource-operations`、`MAX_PENDING`）、rfc629 清单、分析器三张清单、rfc700 的两个计数、账本与池文件；rfc448、rfc459、rfc504、
  rfc550、rfc380（包的新输入与两个新键，加运行期断言：每个会话拿到不同的保留）；tsgo 点名的助手与测试（`daemonTaskExecutionBundle`、`eachProviderTaskExecution`、`participantLaunch`、
  `productionTaskLaunch`、`webhookTaskExecution`、`model/resourceWrites`、`resourceCatalogDeletion`，`rfc165-agent-launch` 与 `rfc359-w4-d14-d15-regressions` 的启动与删除共用一个实例，等）。
- **计数预期**（叠在 RFC-699 之后）：普查 220 → 213；`pending` 17 → 10；族 4 → 3；rfc629 清单 20 → 19；手工清单 14 → 13、可复位 / 安全清单 15 → 14、池安全清单 10 → 8；rfc700 计数 14 / 20 → 13 / 19；
  守卫进只读池与语料簇、两个应用的测试进应用池，`rfc459` 从应用池进内存池。与 RFC-699 在账本、`rfc546`、分析器、rfc629、rfc700 各处相邻，后落地的一方重数。

## 3. 偏离与余项

- 无偏离。说明：MCP 协调器在应用根而不在包里，是组合次序所迫（RFC-538 的 `mcpProbe` 同样在根）；rfc380 禁止根里出现成员工厂的清单不含它，由新守卫钉住这一处构造。
- 余项：没有生产调用方的 `composeDatabaseAgentCatalog`（只有测试助手用）；其余 S20 族（workspace-insight、platform/workspace、task-execution）。

## 4. RFC-294 演进

S20 第四族：resource-catalog 的模块级服务状态清零（按应用的实例；应用锁归引擎）。

## 5. 设计门（待做）
