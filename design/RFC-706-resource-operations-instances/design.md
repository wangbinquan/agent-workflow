# RFC-706 设计：resource-catalog 的操作协调器、代理启动保留与资源包应用锁归应用实例

落点：resource-catalog 的 `application/agents/agentLaunchReservation.ts`（工厂与类型）、`composition/resourceOperationCoordinators.ts`（工厂）、`composition.ts`（两行普通转出）、
`infrastructure/agentPersistenceSemantics.ts` 与 `composition/classicCatalogs.ts`（删除检查收实例）、`infrastructure/resourcePackageAtomicApply.ts`（锁进引擎）、`public/participants.ts`（只转出类型）；
task-execution 的 `application/launch/taskLaunchArms.ts`（启动臂收实例）；bootstrap 的 `daemonApplication.ts`（MCP 协调器）、`daemonModules/resourceCatalog.ts`（插件协调器与保留）、
`daemonModules/observation.ts`、`daemonModules/taskExecution.ts`、`daemonHttpComposition.ts`（逐层交下去）；另 `composition/agentOperations.ts`（`composeDatabaseAgentCatalog` 也要交必填的保留）与
`application/mcps/ports.ts`、`composition/mcpProbeOperations.ts`、`infrastructure/resourceOperationCoordinator.ts` 的注释（设计门 N2）。RFC-294 S20 第四族（resource-catalog）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **工厂留在原文件**：`createAgentLaunchReservation(): AgentLaunchReservation`（Map 收进闭包，`acquire` / `release` / `isLaunching` 方法体逐字；类型与工厂同文件——没有适配器实现它；`public/participants.ts`
   只转出类型）；`createResourceOperationCoordinator()`（`resourceOperationCoordinators.ts`，`new ResourceOperationCoordinator()` 只在工厂里）；`const applyLock = createAtomicApplyLock()` 挪进
   `createResourcePackageAtomicApplyOperations` 的函数体（引擎每个应用一个，RFC-520；CLI 是另一个进程、本就自己一个）。都返回普通对象或类实例，不 `Object.freeze`（模块级的冻结持有者普查看不见）。
2. **谁造实例——按应用**（RFC-294 design §10.4 的“应用 / provider 会话”一行）：
   - MCP 协调器在 `composeDaemonApplication` 里以 `const mcpOperationCoordinator` 造一次（紧挨 `mcpProbe`，RFC-538 的先例）：观察包的诊断先于资源目录包组合、构造时就要它，放进任一个包都要重排包的
     次序（可行，但要动 rfc652 的次序锁等文本锁，设计门判不值）；交到观察包（运行时测试诊断）与资源目录包（MCP 目录与写时钟），HTTP 的探测用例从资源目录包的返回值取（同今天的 `mcpProbe`，设计门 N3）。
   - 插件协调器以 `const pluginOperationCoordinator`、代理启动保留以 `const agentLaunches` 在 `composeDaemonResourceCatalogModules` 里各造一次；保留交给 `composeClassicCatalogs`（代理删除的持久化语义），
     并经包的返回值交到任务执行包（路由启动与启动参与者两个启动臂共用的那一份路由启动依赖，字段在 `AgentRouteLaunchDependencies.agent` 里、与 `resources`、`integrity` 并列，设计门 N3）。
   - 否决“守护进程级”（RFC-698 的形状）：没有跨切换完成的东西。多数持有者在冻结时排空；排不空的两类（MCP 工具调用、webhook 入站派生的启动，设计门 S1）只写源库与每次操作新铸的路径，候选拿到新
     实例即可，不需要与源共用任何一个对象；宿主级反而保留这些跨应用的耦合，还要从 `daemonStart` 穿过会话与应用多一条必填字段。
   - 否决记为账本例外：S20 的退出门不成立。否决把保留放进 `composeClassicCatalogs` 或任务执行包：前者让实例跨 context 由目录装配持有，后者组合得比资源目录包晚。
3. **注入**：每一层必填、一个绑定名（`mcpOperationCoordinator`、`pluginOperationCoordinator`、`agentLaunches`；前两个名字沿用，rfc364 的文本锁 `coordinator:mcpOperationCoordinator` 照旧成立，守卫禁的是
   这两个名字的导出与模块级声明）；`composition.ts` 对两个工厂各一行普通转出（RFC-697 实现门 S1：守卫钉住不许记忆包装）；字段类型从作用域里已有的类型推出。
4. **C14 状态归属**（RFC-294 proposal C14）：

   | 对象         | 创建者                                 | 共享键                      | 并存实例                                           | 切换                                                                                                       | 停止                                    |
   | ------------ | -------------------------------------- | --------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------- |
   | 代理启动保留 | 资源目录包（每个应用）                 | 代理 id                     | 同应用的两个启动臂与删除共用；两个应用各一个       | 候选新造；排不空的源上持有者（webhook 入站派生的启动）只写源库、在源的实例上放；回滚复用源的组合与它的实例 | 随应用释放；条目在启动的 `finally` 里放 |
   | MCP 协调器   | `composeDaemonApplication`（每个应用） | MCP id（去重另加探测哈希）  | 同应用的诊断、目录与 HTTP 探测共用；两个应用各一个 | 同上                                                                                                       | 随应用释放；id 空闲即删条目             |
   | 插件协调器   | 资源目录包（每个应用）                 | 插件 id（去重另加检查哈希） | 同应用的插件目录共用；两个应用各一个               | 同上                                                                                                       | 同上                                    |
   | 资源包应用锁 | 引擎（每个应用一个引擎）               | 用户:预览令牌               | 同应用的提交共用；跨应用、跨进程由持久认领决定     | 同上                                                                                                       | 键在结算后删除                          |

   表中“同上”的切换一列：MCP 工具调用排不空（设计门 S1），源上在途的工具只写源库、在源的协调器上排队，候选用自己的。物理资源（design §10.4“共享资源另判”）：四个对象串行的写都不落在共享的可变目标上
   ——插件安装每次写新铸的代次目录、更新检查 `mkdtemp`、探测进程不写文件，内存锁按应用足够；资源包应用本就以 journal 的持久唯一键互斥（设计门实测：同一个库上 409 `bundle-apply-unsettled`，两个库各自
   应用）。MCP 运行时测试的目录按会话 id 共享，但从来不归这些对象串行（设计门 N8），见 §3。

5. **不变量**：一个应用内语句、错误、应答、键与时序不变（不加 await）；跨模块 import：bootstrap 在三处改取两个工厂（设计门 N5）、task-execution 的两个值 import 换成一个类型 import（`crossContextImports` −2）；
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
  从构造到每个消费点的锚点与必填字段，连同位置（删除事务钩子 `assertDeleteInTransaction` 的第一条语句是引用检查、引用检查的第一项是启动保留〔实现门应改：此前只钉了后半〕；取保留紧挨 `try`、放在 `finally`；写时钟的实参；应用锁的键；每个工厂的调用方；绑定的值；public 只转出类型）；不用
  `Bun.sleep` 与计时器（设计门 N4：否则进内存池而不是只读池与语料簇）；负对照（提到 bootstrap 模块作用域——普查跳过 bootstrap 文件、第二处构造、某个消费点拿到新实例、可选字段加默认值、记忆包装）。
- **两个应用的测试** `tests/rfc706-resource-operations-two-applications.test.ts`（两个引擎，不登记 manifest；按 plan §7 AC-15 第一行）：同一应用两个入口共用（两个启动臂各自持有时本应用的删除 409；
  按住本应用的 MCP 协调器挡住本应用的诊断查询、`PUT /api/mcps/:id` 与探测读，不挡另一个应用的）；同宿主两个应用隔离——**两个库、复制的行**（`describeEachProvider(..., { databaseCount: 2 })`，设计门 S2：
  一个库上“B 较新的探测不取代 A”造不出来——配置哈希含 `updatedAt`，较新的探测总让 A 过时；“A 启动时 B 删除”在一个库上是只有测试才有的情形、会重开保留的 ABA 窗口）：A 的保留不挡 B 删除复制的代理、
  B 同哈希的探测自己跑、A 不被 B 的探测取代、同 id 插件写不跨应用等待、两个引擎同预览令牌不排队；**一个库**只用于持久认领一例（409 `bundle-apply-unsettled`）。挂住启动臂不靠 `spyOn` 与 `Bun.serve`：
  HTTP 多段上传臂用受控的 `workspaceUploads`，启动参与者臂用交给 `launches.launch` 的资源里受控的 `freezeCallClosure`。
- **随改的测试**（调研实测 26 个文件）：rfc546（`FAMILIES` 去掉 `resource-operations`、`MAX_PENDING`）、rfc629 清单、分析器三张清单、rfc700 的两个计数、账本与池文件；rfc448、rfc459、rfc504、
  rfc550、rfc380（包的新输入与两个新键，加运行期断言：每个会话拿到不同的保留）；tsgo 点名的助手与测试（`daemonTaskExecutionBundle`、`eachProviderTaskExecution`、`participantLaunch`、
  `productionTaskLaunch`、`webhookTaskExecution`、`model/resourceWrites`、`resourceCatalogDeletion`，`rfc165-agent-launch` 与 `rfc359-w4-d14-d15-regressions` 的启动与删除共用一个实例，等）。
- **计数预期**（叠在 RFC-699 之后，设计门实测）：普查 220 → 213；`pending` 17 → 10；族 4 → 3；rfc629 清单 20 → 19；手工清单 14 → 13、可复位 / 安全清单 15 → 14、池安全清单 10 → 8；rfc700 计数 14 / 20 → 13 / 19；
  守卫进只读池与语料簇、两个应用的测试进应用池，`rfc459` 从应用池进内存池；guard-manifest 新守卫一行，rfc629、rfc504、rfc550 三行的 `lines` 重数（设计门 N6）。`rfc546` 的负对照随 RFC-699 用
  `task-execution-runtime`，本 RFC 不再动（设计门 N7）。与 RFC-699 在账本、`rfc546`、分析器、rfc629、rfc700 各处相邻，后落地的一方重数。
- **集中验证**：按 RFC-294 plan §0 第 7 条（2026-12-13 修订）在共享 main 上进行、不建临时副本，确切提交以托管 CI 为准。

## 3. 偏离与余项

- 无偏离。说明：MCP 协调器在应用根而不在包里，是组合次序所迫（RFC-538 的 `mcpProbe` 同样在根）；rfc380 禁止根里出现成员工厂的清单不含它，由新守卫钉住这一处构造。
- 余项：没有生产调用方的 `composeDatabaseAgentCatalog`（只有测试助手用）；其余 S20 族（workspace-insight、platform/workspace、task-execution）。
- 范围外的既有问题（设计门 S1 / N8 / N9，登记在 `docs/audit-backlog.md` 2026-12-15 一条）：提供方切换的冻结排不空 MCP 工具调用与 webhook 入站派生的工作，冻结后它们仍可写源库（割接后丢失）；
  MCP 运行时测试的目录按会话 id、迁移后的库带同样的 id，割接后源与候选可能动同一个目录。二者都不归本 RFC 的四个对象，本 RFC 不改。

## 4. RFC-294 演进

S20 第四族：resource-catalog 的模块级服务状态清零（按应用的实例；应用锁归引擎）。

## 5. 设计门（2026-12-16；派生只读 subagent，只审功能；在 `00081870`〔origin/main 的后端代码〕上整批模拟，复核并沿用调研补丁、自写守卫与两个应用的测试）

- **结论**：通过，2 条应改与 8 条细项（都已并入上文）：
  - S1：“全部排空、那一刻对象为空”的前提不成立——MCP 工具调用（`/api/mcp` 在工具结束前返回流式应答，准入只计到应答返回，`databaseMigrationDaemonAdmission.ts:312-320`、`platform/mcp/server.ts:249-256`；工具经
    `boundOperationInvoker` 直接执行、不过会话的门）与 webhook 入站 / 重放的通知（`/webhooks/...` 冻结时放行，`void deps.events.notify(...)`）排不空。HEAD 上两个引擎实测：MCP `resource_write` 的插件创建
    挂在安装里时 `freezeAndDrain` 照样完成、在途 0，而创建仍持有源的插件协调器锁，放开后写进已冻结的源库；同样的创建走 `POST /api/plugins` 被计数、排空超时。按应用的裁定仍成立（晚到的持有者只写源库与
    每次操作新铸的路径），改写了论证与 §4（HEAD 在这些窗口里还多耦合几处）。
  - S2：两个应用的测试要写明库的拓扑与挂住各启动臂的位置（见 §2）。
  - 细项：N1 `resource-operation-superseded` 在一个应用内经 HTTP 本就到不了；N2 落点漏了 `composition/agentOperations.ts` 与三处注释；N3 HTTP 从包的返回值取 MCP 协调器、保留字段放在
    `AgentRouteLaunchDependencies.agent`；N4 守卫不用计时器；N5 “三个工厂”实为三处 import、两个工厂；N6 guard-manifest 另有三行的 `lines`；N7 `rfc546` 的负对照两个 RFC 都用 `task-execution-runtime`
    （可进一步把族集合传进 `ledgerFindings`，未做）；N8 物理资源一句不精确（运行时测试目录按会话 id 共享）；N9（信息）冻结后 MCP 工具与 webhook 入站仍可写源库——N8、N9 是范围外的既有问题，见 §3。
- **接线**（模拟定稿）：MCP 协调器 `daemonApplication.ts` 造 → 观察包输入（诊断的 `coordinator:`）→ 资源目录包输入 → MCP 目录与写时钟 → 包的返回值 → HTTP 的探测用例；插件协调器在包里造、交给插件目录；
  保留在包里造 → `composeClassicCatalogs` → 代理持久化语义的删除检查；包的返回值 → 任务执行包 → 两个启动臂共用的一份路由启动依赖 → 取放。CLI 与维护 worker 的根都不造；CLI 的 `package import` 照旧在
  自己的进程里有自己的引擎与锁。普查在三个文件里 7 → 0；生产里恰好两处 `createResourceOperationCoordinator()`、一处 `createAgentLaunchReservation()`，都在函数里、经两行普通转出取得。
- **对拍**：一个应用内每个引擎 45 步（W1 HTTP 多段启动挂住时 HTTP 与 MCP `resource_write` 删除都 409 `agent-launching`、文案同 HEAD；W2 启动参与者同上；W3 MCP 创建 / 更新 / 改名、同哈希探测合并、探测读与列表、
  诊断、过时探测 409、冻结时钟的写、删除；W4 插件创建、更新挂住时改名排队〔随后 409 过时〕、检查更新合并、改名、升级、删除；W5 同一预览令牌两次并发提交〔第二个排队后重放〕与重放），SQLite 533 条、
  PostgreSQL 617 条语句与每个引擎 89 次调用——**两个引擎都 0 差异**（规整了临时 git SHA、预览令牌、探测延迟与一处 PostgreSQL `IN (...)` 次序，两次 HEAD 之间同样变化）。两个应用之间每个引擎 28 步里
  17 步不同、两个引擎一致、都出自预期：X1 复制的代理——HEAD 上 B 删除 409、候选 204；X2 探测——HEAD 上 B 同哈希的探测搭 A 的（不开自己的客户端、不写行、与 A 一起 409），候选自己跑、200；B 较新的探测
  在 HEAD 上拿代次 2、A 409 被取代且探测读 404，候选上 A 200 并存行；X3 插件——HEAD 上 B 的改名排在 A 挂住的更新后面，候选立即执行；X4 资源包——同一个库 HEAD 上 B 排队后重放 A 的回执、候选立刻 409
  `bundle-apply-unsettled` 再重放，另一个库 HEAD 上 C 也排在 A 后面、候选立即应用。
- **门**（`00081870` → 候选；第三列是 RFC-699 先落地之后）：普查 228 → 221（→ 213）；账本 203 / 25 / 5 → 203 / 18 / 4（→ 203 / 10 / 3）；`rfc546` 25 / 5 → 18 / 4（→ 10 / 3）；`architecture-report --gates`
  退出 0、基线除 SHA 行外相同；`crossContextImports` 8,487 → 8,485、`moduleSymbolOwners` 37,227 → 37,223、`publicSurfaces` 773 → 772、`mutationEntrypoints` 2,701 不变（两条互换）；模块分层与
  value-SCC 0；RFC-653（650 / 237 / 94 / 25 / 0 / 0）不变；RFC-662 2,597（`agent-launching` 只是行号移动）；RFC-624 54；guard-manifest 492 → 493；分析器四张清单 15 / 16 / 11 / 21 → 14 / 15 / 9 / 20；
  rfc629 21 → 20；rfc700 15 / 21 → 14 / 20；池只读 825 → 826、语料簇 176 → 177、内存 403 → 404、内存语料 19 → 20、应用 1,433 不变（一进一出）、应用语料 81 → 80；depcheck 0 违例。
- **测试**：SQLite 选出的 721 个文件 6,728 过 / 12 跳 / 1 败（`rfc321` 的可达历史用例，副本历史所致，基线副本同样败）；门相关 19 个文件 519 / 0；两个引擎 22 个文件 475 / 0；两个应用的测试 SQLite 5 个种子各
  9 / 9、两个引擎 2 个种子各 18 / 18；没有重跑掩盖。
- **变异**（28 个，抓手都在推送上，没有只在夜间、没有漏网）：只有守卫抓的 M13（写时钟用了插件协调器）、M20（`Object.freeze`）、M23（取保留挪到复核之后）、M24（删除检查挪到引用查询之后）、M25（应用锁的键
  只剩用户）、M27（插件目录用 MCP 协调器）；M19（去重键丢了哈希）由 `rfc201-mcp-exact-operation` 超时抓到；其余由守卫、两个应用的测试、rfc546、rfc448、rfc459、rfc380、rfc364、rfc504、rfc165 等抓。
- **补丁**：`rfc706-gate-sim.patch`（对 `00081870`，48 个文件 +2,327 / −192，生产 17 个文件 +108 / −57）。

## 6. 集中验证（2026-12-16；按 RFC-294 plan §0 第 7 条在共享 main 的工作树上，不建临时副本）

- **实施**：RFC-699（`2ee1e774c`）先落地；设计门补丁里不冲突的 41 个文件原样落在共享工作树上，与 RFC-699 相邻的 7 个文件按本 RFC 的意图在 RFC-699 的版本上逐处重做——账本删去 7 条
  `resource-operations`（17 → 10、族 4 → 3）、`rfc546`（`MAX_PENDING` 10、去掉该族、注释）、分析器（池安全清单两项、手工清单与可复位 / 安全清单各一项）、rfc629（19 项与注释）、rfc700（13 / 19 与注释）、
  guard-manifest（新守卫一行，rfc504、rfc550 两行的 `lines`）、池文件重生成（只读 827、语料簇 178、内存 404、内存语料 20、应用 1,434、应用语料 80，`rfc459` 应用池 → 内存池）。冻结的候选补丁
  `r706/rfc706-cand.patch`（48 个文件）供实现门按路径审。
- **静态**：tsgo、改动的 45 个文件 eslint `--max-warnings 0`、prettier、`lint:promises`、depcheck（5,119 个模块 0 违例）、池 `--check` 都过；`architecture:report --gates` 在共享树上只会复查 HEAD，本地不跑
  （设计门在提交后的整批模拟上跑过，确切提交以托管 CI 为准）。
- **后端全量**（SQLite，`--isolate --randomize`，三条线加两个内存重的架构文件；清单取自文件系统，两个新测试在内）：3,358 个文件，29,039 过 / 142 跳 / 0 败；真实 home 无残留。覆盖范围说明：按 `git ls-files`
  取语料的用例看不到两个未提交的新测试文件。
- **PostgreSQL**（两个引擎，54 个文件 741 过 / 8 跳 / 0 败）：资源目录、MCP、插件、代理启动、资源包与诊断相关套件，两个新测试，`rfc165`、`rfc201`、`rfc364`、`rfc380`、`rfc448`、`rfc459`、`rfc504`、
  `rfc520`、`rfc546`、`rfc550`、`rfc700` 等。

## 7. 实现门（2026-12-16；派生只读 subagent，只审功能；按路径审冻结的候选补丁，基线为 `00081870` 加 origin/main 之后的后端改动〔RFC-699、RFC-707〕）

- **结论**：通过，生产代码无问题，1 条应改（守卫的锚点，补丁已施加）与 4 条细项：
  - 应改：守卫只钉了 `assertNotReferenced(...)` 调用的实参与“启动检查是它的第一项”，没钉这次调用是删除事务钩子 `assertDeleteInTransaction` 的第一条语句（`agentPersistenceSemantics.ts:201-210`）——把工作流引用的拒绝或
    任何读挪到它前面（变异 N02），既在启动又被引用的代理删除就答 409 `agent-in-use` 而不是 `agent-launching`，引用查询也先于内存检查，38 个抓手文件全绿、推送与夜间都绿。修：加“删除事务钩子先跑引用检查”的锚点与
    两个负对照（伪造语料、真实源码的改写），guard-manifest 的 `lines` 1394 → 1434；修后守卫 11 / 11、抓到 N02。
  - 细项：proposal §1 与 design §2 的“删除事务的第一条”措辞已改（仓储事务先载入行并做 fence 检查，`agentRepository.ts:124-135`）；部分回归以用例超时而不是断言失败的形态出现（共享协调器下 B 的探测、模块级锁下 B 的
    提交会挂住），仍在 CI 的 15 秒内被抓，未改；两个应用的测试在 `finally` 里先删应用目录、再由生命周期的 `afterEach` 释放应用，未见影响，未改；§5 的 `crossContextImports` 与 `moduleSymbolOwners` 是在 `00081870`
    上量的，RFC-699 之后为 8,488 → 8,486、37,223 → 37,219，增减相同。
- **对拍**（复用设计门的记录器并加两个场景：W6 按住包的 MCP 协调器时诊断、探测读、探测、ACL 更新、更新与改名都排在后面；W7 按住插件更新时 ACL 更新、检查更新、升级与删除都排在后面）：一个应用内 W1～W7 每个引擎
  78 步，SQLite 718 条、PostgreSQL 827 条语句，147 / 148 次协调器 / 保留 / 锁调用——**两个引擎都 0 差异**；每个场景里所有调用都落在同一个实例上。两个应用 X1～X4 每个引擎 28 步里 17 步不同、两个引擎同样、都出自预期。
- **落位与门**：普查 220 → 213（三个文件 7 → 0）；账本 203 / 17 → 10 / 4 → 3，RFC-699 的删除完好；`rfc546` 10 / 3 族；构造在 `daemonApplication.ts:494`（MCP 协调器）、`daemonModules/resourceCatalog.ts:91`（插件协调器）与
  `:92`（保留），`new` 只在 `resourceOperationCoordinators.ts:9`，锁在 `resourcePackageAtomicApply.ts:628`、键在 `:808`；两行普通转出；CLI 与维护 worker 的根都不造（CLI 在 `commandBootstraps.ts:152` 组合自己的资源包
  运行时）；`architecture-report --gates` 两边退出 0、基线除 SHA 行外相同；模块分层、value-SCC 0；RFC-653 / 662 / 624 不变；depcheck 0 违例；池、分析器清单与 guard-manifest 同设计；静态检查都过。
- **变异**（34 个：M01～M28 加 N01、N02、N08、N15、N16、N17）：都在推送的核心层被抓，没有只在夜间的；修补前漏网的只有 N02（修后被抓）。只有守卫抓的 M13、M20、M23、M24、M25、M27、N08；只有两个应用的测试抓的
  N01（`try` 里提前释放）；守卫漏掉、行为测试抓到的 N01、N17（`try` 里再取一次）。
- **确定性**：两个应用的测试 PostgreSQL 12 个种子 108 / 108、SQLite 8 个种子 72 / 72、两个引擎 18 / 18；在推送 CI 的应用池单元（与 49 个文件同进程）与夜间 PostgreSQL 共享批（13 个文件）里都过；没有 PostgreSQL 独有的
  重叠。改过的助手的 170 个使用方 SQLite 全过，PostgreSQL 抽样 27 个文件 509 / 509。
- **CI 的池**：守卫在推送 2 号分片 `shared-readonly-1`、两个应用的测试在 2 号分片 `shared-sqlite-app-4`、`rfc459` 在 4 号分片 `shared-sqlite-inmemory-1`；按 CI 的方式跑 12 个推送单元（610 个文件）全绿（一处
  `test-suite-policy` 的失败是克隆里缺 `e2e/fixtures/recoveryBarrier.ts`——基线补丁只带后端文件，克隆所致）。
- **修补复验**（本会话，共享 main）：tsgo、eslint、prettier 无问题，池同步；按 RFC-294 plan §0 第 7 条复跑 `tests/architecture/` 全部、扫测试树的守卫与两个新测试，183 个文件 1,932 过 / 4 跳 / 0 败。

## 8. CI 与 AC-15 的证据（2026-12-16）

- **CI**：CI：exact SHA `855f9af2` 的主 CI run 49729799182（完整档）第 1 次尝试全绿——28 个作业通过、3 个按档跳过；同 SHA 的 windows-platform run 49729799114 与推送触发的 maintenance-soak-nightly run 49729799191 通过。
- **AC-15**（RFC-294 plan §7.1 第一行与物理资源一行）：同一应用两个入口共享——两个启动臂各自持有时本应用的删除 409、按住本应用的 MCP 协调器挡住本应用的诊断与写（`rfc706-resource-operations-two-applications`，两个引擎，推送跑
  SQLite 半边、夜间跑 PostgreSQL 半边；守卫钉每个消费点拿到的是同一个绑定）；同宿主两个应用隔离——两个库的复制行上保留、探测去重与取代、同 id 插件写与同令牌资源包应用互不影响；物理资源——资源包应用在一个库上
  由持久认领互斥（409 `bundle-apply-unsettled`）、插件安装写各自的代次目录。C14 的状态归属表见 §0 第 4 条。**缺口**：提供方切换的冻结排不空 MCP 工具与 webhook 入站派生的工作（范围外的既有问题，`docs/audit-backlog.md`
  2026-12-15）；交接与停止（§7.1 第二行）对这四个纯内存对象没有可释放的外部资源，未单列测试。
