# RFC-709 设计：workspace-insight 的调用图索引缓存归宿主实例

落点：workspace-insight 的 `application/callGraph/callTargets.ts`（工厂与类型）、`composition.ts`（转出工厂与类型）与路由组合（收实例）；bootstrap 的 `deploymentProfile.ts` / `deploymentSelections.ts`（宿主状态组）、
`standalone.ts` 与托管配置（各造一次、失效接线）、`standaloneMaintenanceWorker.ts`（worker 自己的那份）、`daemonApplication.ts` 与 `daemonHttpComposition.ts`（交下去）。RFC-294 S20 第五族。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **工厂留在原文件**：`createCallGraphIndexCache(): CallGraphIndexCache`（`classIndexFor(root, content)` 与 `invalidate(root)`，方法体逐字——只是表名 `_indexCache` 成了局部的 `indexes`；普通对象字面量，不冻结）；`getCallTargets(callGraphIndex, …)` 与
   `worktreeExpandCtx(callGraphIndex, root, content?)` 第一个参数收实例；`invalidateCallGraphIndex` 删除。
2. **谁造实例——宿主（部署配置）**，按 R35“按索引数据源判缓存范围”：数据源是工作区里的文件，提供方切换时源与候选共用同一个应用 home 与工作区；失效者是部署配置组装的维护文件系统适配器，它在任何应用存在之前就造好了。
   缓存与它的失效者放在同一个范围——部署配置每个进程造一次（`main.ts` 在启动前 `selectDeployment(...).profile()` 一次），即今天模块级状态的生存期，生产里就是守护进程宿主（design §10.4 的“宿主”一行）。
   - **宿主状态组**（本 RFC 立、RFC-710 沿用）：部署选择（`DeploymentSelections`）今天装的是部署选定的适配器；宿主范围的共享状态不是适配器，但要被配置自己的适配器闭包引用、又要随选择交到应用。新增一个必填的
     选择键 `hostState: DeploymentHostState`，把这类实例收在一处、写明其范围（C14 的创建者 = 部署配置），而不是把它们混成平铺的“选择”；本 RFC 放 `callGraphIndex`，RFC-710 加 `materializingSpaces`。
     选择的键清单（`DEPLOYMENT_SELECTION_KEYS`、rfc394、rfc431）多一个键。设计门比较了调研的平铺键：只看本 RFC 两者改动量相同，但有组时 RFC-710 只加一个成员、不再动 rfc431 / 分区助手 / 键表的计数
     （平铺要再改一轮 63 → 65；rfc394 托管用例的成员清单 `Object.keys(hostState)` 是逐字的，RFC-710 照样要改它——实现门细项），组也把“宿主范围的状态”单独命名、范围只写一次——采用组。代价：只看顶层选择名的锁（rfc431 的“无默认值”）看不见组里的成员，守卫要钉构造点与读法（设计门 N3）。
     形状（设计门定稿）：`interface DeploymentHostState { readonly callGraphIndex: CallGraphIndexCache }` 在 `bootstrap/deploymentProfile.ts`（RFC-394 要求该文件只放类型）；`DeploymentSelections` 的必填组里
     `readonly hostState: DeploymentHostState`（不可空、不是工厂）；`DEPLOYMENT_SELECTION_KEYS.hostState: true`（`satisfies` 强制）；`deploymentSelectionsOf` 不变、按引用复制这个组；会话选择、会话输入与
     `DaemonApplicationInput` 继承它、不另写（rfc394 的架构锁只许 `secretBox`）；`ProviderAppOwnerInput.selections` 挑出 `'hostState'`。
   - 否决按应用（RFC-547 / 697 的形状）：要么把维护文件系统改成按会话造的工厂（改选择的合同、托管的 `bind()`、worker 的效果与两处文本锁），要么在宿主里再造一份缓存的扇出登记——都只为换来切换后候选重扫每个索引；
     按应用的缓存本身正确（被清理的工作区先 410、路径含任务 id、修剪过的工作区不会重建），但失效者在宿主范围。
   - 否决挪进 source-control 的版本内容（跨 context 搬家）；否决记为账本例外（S20 退出门不成立）。
3. **注入**：`hostState.callGraphIndex` 必填；独立部署在 `standaloneSelections` 里 `const callGraphIndex = createCallGraphIndexCache()`，维护文件系统的 `invalidateWorkspacePath: (path) => callGraphIndex.invalidate(path)`；
   托管在 `composeCrewStationProfile` 里造（不失效，同今天）；应用把 `hostState: input.hostState` 交进 HTTP 的选择，HTTP 组合交 `callGraphIndex: input.selections.hostState.callGraphIndex`；维护 worker 的组合给自己的 `invalidateWorkspacePath: () => undefined`（与今天的实际效果相同：它清的本就是 worker realm 里那份空表）。经
   `...profile.selections` → `deploymentSelectionsOf` → `daemonApplication.ts` → `daemonHttpComposition.ts`（`composeTaskWorkspaceInsight({ callGraphIndex })`）→ `getCallTargets`。
4. **C14 状态归属**：

   | 对象           | 创建者                   | 共享键                           | 并存实例                                                           | 切换                             | 停止                                             |
   | -------------- | ------------------------ | -------------------------------- | ------------------------------------------------------------------ | -------------------------------- | ------------------------------------------------ |
   | 调用图索引缓存 | 部署配置（每个进程一次） | 工作区根路径（托管为工作区引用） | 同一守护进程的源与候选、同一应用的各入口共用；分别组合的配置各一个 | 切换前后同一个实例（与今天相同） | 随进程释放；条目在工作区清理时失效、构建失败即删 |

5. **不变量**：一个守护进程内语句、错误、应答与时序不变（不加 await）；不加 facade。跨模块 import（设计门 N1）：`deploymentProfile.ts` 多一条对 workspace-insight `composition` 的类型边、worker 的那条删去、
   另两条换了名字（`crossContextImports` 8,489 → 8,490）；清单变化 `ambientWiring` −2、`moduleSymbolOwners` ±3、`mutationEntrypoints` +1（`createCallGraphIndexCache`）。`composition.ts` 的转出是两行（值与
   `export type`，N5）；注释里别写“close over”——架构报告把它认成对 `ExecutionAuthorityPort.close` 的消费边（N8）。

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

- **新守卫** `tests/rfc709-call-graph-index-host-instance-boundary.test.ts`（只读源码、不 import 生产代码——否则 `callTargets.ts` 经 source-control 的 public 带进 git 基础设施、守卫落进应用池，设计门 S2）：
  `callTargets.ts` 无模块状态（普查同判据外加 let / 集合 / 值检查）、`invalidateCallGraphIndex` 在 `src` 里不再出现、`_indexCache` 只在 workspace-insight 与 bootstrap 里禁（名字通用，N2）；工厂在 `src` 里恰好两处，分别在
  `standaloneSelections` 与 `composeCrewStationProfile` 的函数体里（普查跳过 bootstrap 文件）；`composition.ts` 一行普通转出；独立部署的失效接线指向同一个 const；`hostState` 在每一层必填，读法不许 `?.` / `??` 兜底（N3）；宿主状态的锚点按成员判、允许多出的成员（RFC-710 加成员不必改本守卫）；负对照。
- **两个应用的测试** `tests/rfc709-call-graph-index-two-applications.test.ts`（不登记 manifest；按 plan §7 AC-15）：两个应用拿**同一个配置的整份选择**（`helpers/providerHttpApplication.ts` 加可选的
  `deploymentSelections`，默认 `standaloneSelections({ appHome })`——只共享 `hostState` 的话两边共用路由的缓存、各自的清理却失效各自那份没人用的缓存，B 清理后 A 照旧给出陈旧索引，设计门 S1）时只建一次索引、
  B 的清理对 A 生效；两个分别组合的配置互不影响。缓存的单元用例（去重、失败即删、只删一个根、迟到的失败不删新条目）放在这里，不放进守卫（S2）。
- **随改的测试**（调研实测约 15 个文件）：六个调用图测试、`module-contract-workspace-insight`、`rfc453`、`rfc527` / `rfc528` 的文本锁、`rfc394` 与 `architecture/rfc431` 的选择键计数、
  `helpers/deploymentSelectionPartition`、分析器的池安全清单、`rfc546`、账本（−2 行）。
- **计数预期**（叠在 RFC-706 之后，设计门实测）：普查 213 → 211；`pending` 10 → 8；族 3 → 2；池安全清单 8 → 7；rfc629 清单、rfc700 计数不变；选择键 63 → 64（rfc431 的必填 56 → 57）；池只读 827 → 828、
  只读语料 178 → 179、应用 1,434 → 1,435；guard-manifest 494 → 495（rfc546、rfc431 两行的 `lines` 随之重数——rfc431 的那行在基线上就已过期，N7）。`tests/helpers/providerHttpComposition.ts` 每次 `compose()` 新造
  `standaloneSelections`，它的 HTTP 图拿到的缓存应用的维护从不失效——五个使用方都不驱动调用目标，无害，加注释说明（N6）。
- **集中验证**：按 RFC-294 plan §0 第 7 条在共享 main 上进行、不建临时副本，确切提交以托管 CI 为准。

## 3. 偏离与余项

- 无偏离。说明：宿主状态组是部署选择的新类别（共享状态而非适配器），design §0 第 2 条写明理由；部署配置在开发热重载下随 `main.ts` 一起重建，与今天模块级状态的生存期相同。
- 余项（既有、本 RFC 不改）：维护 worker 的清理不失效守护进程的缓存（只占内存，被清理的工作区先 410）；托管从不失效；缓存无上限；内容变化后索引陈旧。其余 S20 族（platform/workspace、task-execution）。

## 4. RFC-294 演进

S20 第五族：workspace-insight 的模块级服务状态清零（宿主实例，经部署选择的宿主状态组）。

## 5. 设计门（2026-12-16；派生只读 subagent，只审功能；在 `00081870` 加 origin/main 之后的全部后端改动〔RFC-699、706、707、708〕上整批模拟）

- **结论**：通过，3 条应改与 8 条细项（都已并入上文）：S1 两个应用的测试要共用一个配置的整份选择、给助手加 `deploymentSelections`；S2 守卫只读源码、单元用例放进两个应用的测试，池的变化才与预期相同；
  S3 方法缺失的错误是 422 而不是 400；细项 N1 清单变化、N2 `_indexCache` 的禁令收窄、N3 只看顶层名的锁看不见组成员、N4 表名改为局部的 `indexes`、N5 两行转出、N6 `providerHttpComposition` 的注释、N7 rfc431 的
  manifest 行数在基线上已过期、N8 注释里的“close”。宿主状态组胜过平铺的键（§0 第 2 条）。
- **对拍**（一次性探针，规整后的 JSON，两个引擎）：S1 首建后命中（1 次构建）连同两次请求的 10 条语句、S2 三个并发的首请求共用一次构建、S3 构建失败 500 后重试重建再命中、S4 各错误（404 `task-not-found`、422
  `call-target-method-required`〔缺失与空〕、410 `task-worktree-missing`〔目录缺失与非 git〕、404 `call-target-repo-unresolved` 两例，0 次构建）、S5 多仓库加前缀（每个挂载一次构建）、S6 收尾（scratch）后 410、
  目录重现后重建、S7 webhook 终态认领的启动恢复、S8 单根链接工作区与多仓库工作区的收尾后重建——**HEAD 与候选都相同**；T1 一个配置交给两个应用：一次构建、B 的清理到达 A——相同；T2 两个分别组合的配置：HEAD 上
  1 → 2 次构建且 B 看到新索引，候选 2 → 3 次构建、B 留着自己那份陈旧的——即预期的隔离。收尾、修剪推动、webhook 终态收尾与任务收尾都调同一个按应用的 `workspaceMaintenance`。
- **归属**（全部复核）：数据源是工作区文件；配置每个进程造一次（`main.ts:148`，`src` 里唯一的 `.profile()` 调用）；开发热重载在 Bun 1.4.3 `--hot` 下实测每次重载都重新求值所有模块并重跑 main，今天的模块级表与
  新的配置同样重建、生存期相同；按应用的缓存本身也正确，但失效者在配置里。生产里没有可观察的变化，只有测试一侧分别组合的配置不再共用。源与候选会话共用实例的证据是结构性的（两次组合会话展开同一份
  会话输入、守卫锚定），没有经真实的 `startCommand` 跑过切换——实现门可补（RFC-698 的做法）。
- **门**：普查 213 → 211；账本 10 → 8、族 3 → 2；`rfc546` 8 / 2；`architecture-report --gates` 除提交头外相同；清单见 §0 第 5 条；模块分层、`backend-value-scc`、RFC-653 / 662 / 624、rfc305 都过；
  分析器池安全 8 → 7；选择键 63 → 64；池与 guard-manifest 见 §2；depcheck（5,121 个模块）、`lint:promises`、tsgo、eslint、prettier 都过；门相关 20 个文件基线与候选都 616 / 616。
- **测试**：SQLite 301 个核心层文件 2,637 过 / 1 跳 / 1 败（`rfc321` 的可达历史用例，副本历史所致，基线同样败）；新测试 16 / 16；PostgreSQL 抽样 9 个文件 185 过（含 83 个 PostgreSQL 用例）。
- **变异**（29 个，全在推送上被抓）：只有守卫抓的 M08（切换的候选会话拿到新的宿主状态）与 M24（`getCallTargets` 自带默认缓存）；M10、M11、M15～M17（失败即删、并发去重、只删一个根、迟到的失败）只有新的
  缓存语义用例抓——今天没有任何测试覆盖去重、驱逐或按根失效；其余由守卫、两个应用的测试、rfc546、rfc394、rfc431、rfc453、rfc527 / rfc528、rfc370-v16 与类型检查抓。
- **补丁**：`rfc709-gate-sim.patch`（31 个文件，对设计门的基线）。

## 6. 集中验证（2026-12-16；按 RFC-294 plan §0 第 7 条在共享 main 的工作树上，不建临时副本）

- **实施**：设计门的整批补丁（31 个文件）原样落在共享工作树上（设计门的基线与 origin/main 的后端逐 blob 相同；其后 origin 只有文档提交），与其他会话的在制改动不相交。冻结的候选补丁 `r709/rfc709-cand.patch` 供实现门按路径审。
- **静态**：tsgo、改动的 28 个文件 eslint `--max-warnings 0`、prettier、`lint:promises`、depcheck（5,121 个模块 0 违例）、池 `--check`（只读 828、语料簇 179、应用 1,435，与设计相同）都过；`architecture:report --gates`
  在共享树上只会复查 HEAD，本地不跑（设计门在提交后的整批模拟上跑过，确切提交以托管 CI 为准）。
- **后端全量**（SQLite，`--isolate --randomize`，三条线加两个内存重的架构文件；清单取自文件系统，两个新测试在内）：3,360 个文件，29,063 过 / 142 跳 / 0 败；真实 home 无残留。覆盖范围说明：按 `git ls-files`
  取语料的用例看不到两个未提交的新测试文件。
- **PostgreSQL**（两个引擎，61 个文件 753 / 0）：调用图、workspace-insight、部署配置、维护与 scratch 相关套件，两个新测试，`rfc394`、`rfc431`、`rfc453`、`rfc527`、`rfc528`、`rfc546`，以及用到改过助手的 RFC-698 / 706
  两个应用的测试。

## 7. 实现门（2026-12-16；派生只读 subagent，只审功能；按路径审冻结的候选补丁，基线为 `00081870` 加 origin/main 的后端代码）

- **结论**：通过，只有细项：
  - `tests/helpers/providerHttpComposition.ts` 缺 §2 说的注释（每次 `compose()` 新造 `standaloneSelections`，它的缓存应用的维护从不失效；五个使用方都不请求调用目标，无害）——补了（实现门补丁）。
  - §0 第 2 条高估了组为 RFC-710 省下的改动：rfc394 托管用例逐字断言 `Object.keys(hostState)`、守卫的一个真实源码负对照删的是字面量 `hostState: { callGraphIndex },`——前者照旧由 RFC-710 改（措辞已改），后者本 RFC 改成
    按成员匹配（RFC-710 加成员不必再改本守卫，兑现 §2 的说法）。
  - 守卫的两处锚点比 §2 的意图松：启动锚点只拒绝**具名**的 `hostState` / `callGraphIndex` 属性，之后再展开一份替换整个组的对象能过（变异 N01：编译与 lint 都过、变异清单里 24 个测试全过，只有实现门经真实
    `startCommand` 的探针红）——把探针入库为 `tests/rfc709-start-command-host-state.test.ts`（见下）；`TARGETS_SPECIFIER` 认不出同目录的 `'./callTargets'`——补上。
- **对拍**：设计门的探针加实现门自己的三个场景，SQLite 13 个场景 11 个相同、两个引擎 26 条记录 22 条相同——不同的只有 T2、T4（两个分别组合的配置），正是预期；四条守护进程 realm 的失效路径（任务收尾、webhook 终态收尾、
  修剪推动、启动恢复）都经同一个按配置的文件系统组装的 `workspaceMaintenance`。**经真实的 `startCommand`**（夹具仿 rfc394 的启动序列，模拟的引导同时调初始组合与 `sessionFactory.create`）：两个会话的输入与
  各自的 `deploymentSelectionsOf` 输出都持有配置的那个 `hostState` 与 `callGraphIndex`、同一个维护文件系统；候选会话的 `removeWorkspace` 删掉真实目录后源会话下一次 `classIndexFor` 重建（1 → 2 次）；同一个配置
  再启动保留缓存、另一个配置有自己的；M08、N01 下这个探针 0 / 2。
- **落位与门**：普查 213 → 211；账本 10 → 8、族 3 → 2；池安全 8 → 7；生产里恰好两处构造（`standalone.ts:111`、`crewstation.ts:291`）；一个实例贯穿失效与路由；worker 自己的空操作；`hostState` 处处必填、`src` 里没有 `?.` /
  `??`；`architecture-report --gates` 除提交头外相同；分层、value-SCC、RFC-653 / 662 / 624、rfc305 都过；静态检查都过；池同步；guard-manifest 行数相符；选择键 64、必填 57。
- **变异**（34 个：设计门的 M01～M28、M14b 加 N01～N03、N06、N07）：33 个在推送上被抓，没有只在夜间的；漏网的只有 N01（M08 的变体，候选会话展开一份新的独立部署配置）——由入库的启动测试补上。
- **确定性与助手**：两个应用的测试两个引擎随机种子 5 遍 60 / 0；`providerHttpApplication` 的 261 个使用方、`deploymentSelectionPartition` 的 20 个、分析器的 4 个，SQLite 278 个文件 3,012 过 / 4 跳 / 0 败，PostgreSQL 抽样
  12 个文件 320 / 0。按 CI 的规划与环境跑：守卫在推送 2 号分片的只读池单元（89 个文件 1,025 / 0）、两个应用的测试在 3 号分片的应用池单元（49 个文件 391 / 0），夜间的 PostgreSQL 共享批 179 / 0。
- **修补与复验**（本会话，共享 main）：施加实现门的注释补丁；守卫的真实源码负对照改为按成员匹配、`TARGETS_SPECIFIER` 加同目录；新增 `tests/rfc709-start-command-host-state.test.ts`——实现门的启动探针入库，
  另加 RFC-698 的断言（一次守护进程启动、两个会话同一张登录流程表；同一个配置再启动时缓存保留、登录流程表新建——两种宿主范围），由此也补上 RFC-698 design §8 记的缺口；它调 `startCommand`，按
  `rfc359-w5-t19c-startup-sequence` 的规矩在启动序列调用点表里登记一行并写明理由（夹具驱动同一条启动序列、不是第二条启动路径），池同步（新测试进 SQLite 应用池）。按 RFC-294 plan §0 第 7 条复跑
  `tests/architecture/` 全部、扫测试树的守卫与 RFC-709 的测试共 186 个文件：一处失败正是上面那张调用点表（登记后连同新测试、rfc394 的启动序列与 rfc317 账本 53 / 0），其余全过。

## 8. CI 与 AC-15 的证据（2026-12-16）

- **CI**：CI：exact SHA `a9c14f97` 的主 CI run 49753892262（完整档）第 1 次尝试全绿——28 个作业通过、3 个按档跳过；同 SHA 的 windows-platform run 49753892704、推送触发的 maintenance-soak-nightly run 49753891802 与 CI timing refresh run 49756781847 通过。
- **AC-15**（RFC-294 plan §7.1 第一行）：同宿主两个应用共用一份缓存、一个应用的清理对另一个生效（`rfc709-call-graph-index-two-applications`，两个引擎，推送跑 SQLite 半边、夜间跑 PostgreSQL 半边）；分别组合的配置（独立宿主）隔离；
  经真实 `startCommand` 的提供方切换——两个会话拿到配置的同一个 `hostState`、候选的维护失效源的缓存、同一个配置再启动保留缓存（`rfc709-start-command-host-state`，同时补上 RFC-698 的切换连续性断言）。C14 的
  状态归属表见 §0 第 4 条。**缺口**：维护 worker 的清理不失效守护进程的缓存、托管从不失效、缓存无上限（既有，§3 的余项）。
