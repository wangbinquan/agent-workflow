# RFC-668 技术设计：S18 第一步（11 个实时频道）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `9a5c59bb`。

## 0. 本次裁定（按用户 2026-12-04 授权，设计门按模拟定稿）

1. **platform 机制**（`platform/websocket/broadcaster.ts`）：
   - `TypedBroadcaster`（`:24-70`）保留为文件内部机制，去掉构造时登记进 `allBroadcasters`（`:22`、`:27-29`）；
   - 新增 `RealtimeTopic<M, C = never>`（`constructor(readonly key)`、`publish(msg, context?)`、`subscribe(channel, listener)`、`subscriberCount()`）与
     `RealtimeTopicFamily<M, C = never>`（`constructor(readonly keyOf)`、`publish(member, msg, context?)`、`subscribe`、`subscriberCount(member)`），
     各自私有持有一个 `TypedBroadcaster`。两者是**具体类**：owner 以类类型持有，`publish` 是具体方法，RFC-653 门经它跟到
     `TypedBroadcaster.broadcast` 那一行，**不需要新增行**（若改成以接口持有，门在“第二个端口”处停下，必须加行）；
   - 删除 11 个键（`:77`、`:79-92` 中除 `TASK_CHANNEL`、`TASKS_LIST_CHANNEL` 外的全部）、4 个业务上下文类型（`:116-124`、`:126-134`、`:162-166`、
     `:172-177`）与 11 个实例（`:182`、`:187-210`）；第二步的 `TASK_CHANNEL`、`TASKS_LIST_CHANNEL`、三个任务受众类型、`taskBroadcaster`、
     `tasksListBroadcaster` 原样保留，`resetBroadcastersForTests` 改为只重置这两个。
2. **registry.ts 的最小改动**：platform 不能取模块（`rfc650` ① 与 `platform-to-modules-file-pairs`），所以“这 11 个 kind 的类型从 owner 取”或
   “保留为类型转出”都不成立。做法：删 `ChannelBroadcastContextByKind`（`:89-104`）与它对 `./broadcaster` 的类型导入（`:35-41`）；新增
   `WsChannelContexts = { readonly [K in WsChannelKind]: unknown }`，`ChannelSpec` 增加类型参数 `X`（`broadcaster: WsBroadcasterLike<M, X>`），
   `WsChannelTable<P, A, X extends WsChannelContexts = WsChannelContexts>` 按 kind 取 `X[K]`；`frameGate` 改为**方法签名**（带业务上下文的表
   因此仍能交给只认擦除上下文的 `buildWebSocketAdapter`，`server.ts` 不改）；擦除声明的上下文为 `unknown`；`erasedSpecOf` / `channelKindsOf` /
   `parseWsChannel` 对 `X` 泛型。`ChannelParamsByKind` / `ChannelMessageByKind` 不动（第二步）。
3. **频道声明仍带 `broadcaster` + `channelKeyOf`**：`broadcaster` 就是主题，`channelKeyOf` 返回 `topic.key` / `topic.keyOf(p.batchId)`——发布方
   只调 `publish`、看不到键；频道表只经主题拿键；日志里的频道字符串不变。第二步可再把二者收成一个 `subscribe(params, listener)`。
4. **键与上下文类型的 owner**（proposal §2 表）：
   - 工厂在各 owner 的 `infrastructure/`（intent 写在 `intentSessionWsProjector.ts` 里，保持 rfc355“intent 只有投影一个文件认识传输层”），
     经各自 `composition` 转出，只有 `bootstrap/realtimeTopics.ts` 调用；
   - resource-catalog 的三个上下文类型声明在 `application/ports/realtimeContexts.ts`、经 `public/types` 转出：频道表（runtime-management）经已有的
     offered 边 `runtime-management → resource-catalog` 以类型取；
   - observation 的上下文由 runtime-management 声明（与 `observationFrameVisible` 同处）：run-observability 依赖 runtime-management，反向取会成环；
     帧的观察者由 bootstrap 从投影的受众翻译而来；
   - 频道表的入参类型 `RealtimeWebSocketTopics`（11 个主题）声明在 runtime-management 的 `infrastructure/realtimeTopics.ts`，经 composition 转出。
5. **实例由组合根构造**：新文件 `bootstrap/realtimeTopics.ts`（登记 `tests/architecture/census.ts` 的 `BOOTSTRAP_FILES`）的
   `createRealtimeTopics()` 调 11 个 owner 工厂；`daemonApplication.ts` 在 `createWebSocketConnections()`（`:414`）之后调一次，同一个常量交给：
   presence 投影（`:436`）、观测模块包的 `mcpRuntimeTestUpdates`（`:459`）、资源目录模块包的 `realtime.{workflows,workgroups}`（`:488`）、记忆模块包的
   `realtime.{memories,distillJobs}`（`:537`）、定时任务模块包（`:641`）、意图模块包（`:766`）、HTTP 装配的 `repoImportRealtime`（`:783`）、频道表的
   `topics`（`:1044`），并挂在应用句柄 `DaemonApplication.realtimeTopics` 上（会话的观测转发与用例夹具从这里取）。
6. **发布方取实例**（都是必填输入，没有缺省单例或回落）：
   - resource-catalog：`composeDatabaseWorkflowCatalog` / `composeWorkflowCatalog` 收 `realtime`（变更事件 `workflowBroadcastEvents(realtime)` 与 ACL 的
     `afterUpdated`），`composeClassicCatalogs` 收 `workflowsRealtime`；`composeWorkgroupCatalog` 收 `realtime`，`createWorkgroupEvents(realtime)`，
     适配器装配的 `events` 改为必填（`:117`、`:190` 两处 `?? createWorkgroupEvents()` 回落删除）；内建工作流目录 `createBuiltinWorkflowCatalog(db, realtime)`
     改由资源目录模块包装配（与工作流目录同一主题）、以 `builtinWorkflowCatalog` 交给数字员工模块包（`digitalEmployee.ts:210` 不再自己构造），
     `broadcastWorkflowCreated(realtime, created)`；MCP 诊断：`McpDiagnosticsEffectDependencies.updates`（随 `McpDiagnosticsSelectionInput` 到 local 与
     CrewStation 两族，后者的 `options` 取 `updates`）；
   - memory：`ComposeMemoryOperationsOptions.realtime: MemoryRealtimeTopics`；`DrizzleMemoryDistillWorkStore` 第 7 个构造参数（`events` 由它构造），
     `composeMemoryCatalogOperations({ realtime })`（模块级 `publish` 改为装配内闭包）；
   - integration：`composeScheduledTaskRuntime(For)` 收 `realtime`，`notifications.notify` 发到它；
   - intent：`createIntentSessionWsPublisher(realtime)`；
   - source-control：`RepoBatchImportDeps.emit` 改为必填（删掉单例回落，`repositoryBatchImport.ts:596-602`），`composeCachedRepositoryOperations` 收
     `realtime` 并把 `emit` 绑到 `realtime.publish(batchId, msg)`；
   - bootstrap：presence 投影发到 `realtimeTopics.presence`；`relayObservationFrames(frames, observation)` 由会话传 `application.realtimeTopics.observation`。
7. **生命周期**：每个守护进程应用一套。生产上只有 `composeDaemonApplication` 装配这些发布方：维护 Worker 图、standalone / CrewStation 选择（只选
   MCP 诊断族，调用在应用内带着选择输入）、CLI 都不发这 11 个频道。换 provider 时候选与源应用并存，但源暂停时先关掉它的全部连接
   （`daemonProviderRuntimeSession.ts:256` → `server.ts` 准入关闭，1012），候选在源暂停之后才构造；回滚时候选的连接同样被关掉、客户端重连到源。
   与进程级单例相比只有一处行为变化，而且是改善：源在冻结后、退场前（`daemonProviderSession.ts:239-257`，直到 `:271`）仍可能发帧（在途的宽限
   定时器把用户翻成离线、在途的 MCP 测试或意图轮次），此前经共享单例会落到候选的订阅者，现在留在源自己的主题上，不再出现换库后陈旧的“离线”。
   repo-import 本来就按应用各有一套批次（`daemonApplication.ts:383`），不受影响。开发热重载先停旧会话（`developmentReload.ts:81`）。同一进程里的多个应用（用例里常见）从此互不相扰。
8. **用例**：在应用之外自行装配发布方的用例交入主题（`tests/helpers/realtimeTopics.ts` 建一套新的；观察帧的用例传自己的那一份）；经 HTTP / 真实
   监听器观察帧的用例从应用取（`opened.realtimeTopics`）；`resetBroadcastersForTests` 只剩 task / tasks-list，其余调用方不改（模拟中 109 → 102 个文件：7 个改为订阅交入主题的用例不再需要它）。
9. **退出门订正**：RFC-294 plan S18 的“platform 不导出 reset 钩子”改为只针对 `platform/{mcp,websocket}`，其余 platform 的 reset 钩子须是登记的
   注册表或已入账的例外（现有 6 个：`operations/catalog.ts:739`、`http/routeRegistry.ts:435`、`execution/local/windowsJobObject.ts:160`、
   `persistence/archive.ts:63`、`persistence/postgresqlDatabaseClient.ts:56`、`logging/logger.ts:69`）。

## 1. 改动（设计门模拟：124 个文件，37 个生产文件 + 86 个用例文件 + 1 个账本）

| 范围          | 文件                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| platform 机制 | `platform/websocket/broadcaster.ts`、`platform/websocket/registry.ts`（`server.ts` 不改）                                                                                                                                                                                                                                                                                                                                                                 |
| 新文件（7）   | `bootstrap/realtimeTopics.ts`；`modules/{runtime-management,resource-catalog,memory,integration,source-control}/infrastructure/realtimeTopics.ts`；`modules/resource-catalog/application/ports/realtimeContexts.ts`                                                                                                                                                                                                                                       |
| owner 转出    | `resource-catalog/composition.ts`、`resource-catalog/public/types.ts`、`runtime-management/composition.ts`、`memory/composition.ts`、`source-control/composition.ts`、`integration/composition/scheduledTasks.ts`、`intent/composition/apply.ts`                                                                                                                                                                                                          |
| 频道表        | `runtime-management/infrastructure/realtimeWebSocketChannels.ts`                                                                                                                                                                                                                                                                                                                                                                                          |
| 发布方        | resource-catalog：`composition/{workflowOperations,workgroupOperations,classicCatalogs}.ts`、`infrastructure/{builtinWorkflowCatalog,legacy/workflow,local/mcpDiagnosticsEffects,crewstation/mcpDiagnosticsEffects}.ts`；memory：`infrastructure/{memoryCatalogOperations,memoryDistillWorkStore}.ts`；intent：`infrastructure/intentSessionWsProjector.ts`；source-control：`infrastructure/{cachedRepositoryOperations,local/repositoryBatchImport}.ts` |
| bootstrap     | `daemonApplication.ts`、`daemonSession.ts`、`daemonHttpComposition.ts`、`daemonModules/{resourceCatalog,digitalEmployee,observation,scheduledTasks,intent}.ts`                                                                                                                                                                                                                                                                                            |
| 用例          | 见 §2                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 账本          | `architecture/guard-manifest.json`（新守卫一条）                                                                                                                                                                                                                                                                                                                                                                                                          |

## 2. 测试策略

新增 `tests/rfc668-realtime-topics-owner-instances-boundary.test.ts`（名字匹配 `GUARD_FILE_NAME_PATTERN`，登记 guard-manifest：`ast`、
`corpusScanner`、`minCorpusFiles: 3000`、`negativeFixture`）：

- ① `platform/websocket` 六个文件（语料见证）：值位置不出现 11 个键与 `repo-import:` 前缀（类型与成员名位置除外：第二步的按 kind 映射表），
  不声明 HEAD 的 30 个名字（11 键、11 实例、7 个上下文类型、`ChannelBroadcastContextByKind`），模块级 `new` 只剩 `taskBroadcaster`、
  `tasksListBroadcaster`，`registry.ts` 不取 `./broadcaster`；
- ② 全 `src`（≥ 3000 个文件）：`new RealtimeTopic` / `new RealtimeTopicFamily` 恰 11 处、各在 owner 文件、键与 HEAD 相同；11 个 owner 工厂只在
  `bootstrap/realtimeTopics.ts` 各调一次；`createRealtimeTopics()` 只在 `daemonApplication.ts` 调一次且绑定为 `realtimeTopics`；它以
  `topics: realtimeTopics` 进 `buildRealtimeWebSocketChannels`、以简写进应用句柄；`realtimeTopics.<name>` 的取用恰为 9 个发布方接线；会话的
  `relayObservationFrames` 第二参是 `application.realtimeTopics.observation`；
- ③ 帧：`createRealtimeTopics()` + `buildRealtimeWebSocketChannels` + 假连接（`gatedSubscribe`），由 owner 的真实发布方发出，与 HEAD 记录的
  13 帧逐字节相同（golden）；无逐帧门 / 行级捷径的频道在 `publish` 返回前已发出；repo-import 经真实的缓存仓库操作（`composeCachedRepositoryOperations`
  的批量导入与两次重试，远端登记桩先扣住首个克隆直到用例订阅）经频道表收到 7 帧，与 HEAD 记录的相同（批次 / 行 id 与时间归一），无效重试的帧在调用
  返回前已到；两套主题互不相通；经组合好的应用（`describeEachProviderHttpApplication`），记忆目录与定时任务通知发到 `opened.realtimeTopics`，
  一个真实会话租约经应用根的投影闭包把 `presence.changed` 发到 `opened.realtimeTopics.presence`（实现门应修 1：此前这两条是直接往主题上发的）；
- ④ 负对照：伪造的键 / 上下文类型 / 实例 / `registry` 取 `./broadcaster`、owner 外的第二处构造、工厂调两次、频道表拿新建的一套、发布方接到
  新建的主题、观测转发接新主题，各报一条。

RFC-653：`tests/architecture/rfc653-transaction-effects.test.ts` 的夹具 `broadcaster.ts` 增加 `RealtimeTopic`，正对照 p23（事务内直接
`topic.publish`）、p24（端口之后）、p25（装配内闭包，记忆目录的形态）都报 `ws-broadcast`，链条经 `RealtimeTopic.publish` 到
`TypedBroadcaster.broadcast`；`resolvedTargets['TypedBroadcaster.broadcast']` 12 → 13；`transactionEffects.ts` 不改；真实语料上
`rfc629-shared-program-guards` 的 RFC-653 一例通过（例外账本为空、各行下限 ≥ 1）。

随改的用例与锁（设计门按 tsgo 与运行结果列全）：

- **只为编译**（新必填输入或构造参数，交新建主题）约 55 个文件，含 helpers：`daemonEmployeeAutomationBundle`、`daemonIntegrationBundles`、
  `daemonTaskExecutionBundle`、`integrationTriggerResourceBinding`、`memoryCatalog`、`memoryDistill`、`model/resourceWrites`、`productionOverview`、
  `productionPerformanceApplication`、`providerHttpComposition`、`resourceCatalogDeletion`、`workflowCatalog`；
- **订阅原单例、改为订阅交入的或应用的主题**（19 个）：`memory-service`、`memory-service-patch`、`rfc099-acl-endpoints-matrix`、`rfc099-ws-acl-filter`、
  `rfc152-ws-channel-registry`、`rfc152-ws-frame-gates`、`rfc199-workflow-revision`、`rfc225-workgroups-ws`、`rfc342-memory-scope-move`、
  `rfc355-intent-session-event-callsites`、`rfc355-intent-session-events-port`、`rfc359-w4-d4-adapters`、`rfc370-node-run-prompt-bindings`、
  `rfc370-websocket-authentication-adapter`、`rfc438-scheduled-tasks-into-integration`、`rfc461-application-ws-push-through-ports`、
  `rfc633-statistics-bootstrap-bindings`、`scheduled-tasks-ws`（“共享重置清掉订阅者”一例改为“两个应用互不相通”）、`ws-repo-imports`；
- **只在运行期才红**（tsgo 抓不到）：`ws.test.ts`（夹具自己装配的工作流目录此前经进程级单例到达应用监听器，现交 `opened.realtimeTopics.workflows`）、
  `helpers/providerWebSocketScope.ts`（自建的频道表必须用应用的主题，否则经 HTTP 触发的帧到不了用例连接）、`rfc345-resource-catalog-contracts`
  （`:2215`、`:2217` 原文锁）、`rfc504`（内建工作流目录的唯一调用方与 bootstrap 取用、`broadcastWorkflowCreated` 实参）、`rfc380-daemon-module-bundles`
  （资源目录模块包多 `builtinWorkflowCatalog`）、`architecture/rfc521-composition-adapter-fallbacks`（删 `workgroupOperations.ts` 两条 `process-local` 登记）、
  `architecture/census.ts`（`BOOTSTRAP_FILES`）、`rfc653` 夹具；
- **核实不需要改**：`rfc649`（连接实例只由组合根构造；`platform/websocket` 普查为空）、`rfc650`（文件清单六个不变；无权限字面量与按频道名分支）、
  `rfc331:337`、`rfc341:25`、`ws-broadcast-golden`、`rfc152-ws-task-channel` / `-paths-interlock`、`rfc629` 的 `MUTABLE_SINGLETON_FILES`（`:684`）与
  `SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS`（`:3975`，`broadcaster.ts` 仍持两个第二步单例）、`helpers/sharedPoolReset.ts`、`transactionEffects.ts`。

## 3. 偏离与余项

- **偏离**：无绕过 kernel、无新 facade。两处保留形状（均为第二步收口）：`registry.ts` 的 `ChannelParamsByKind` / `ChannelMessageByKind` 仍写着
  13 个 kind 名与 shared 线上类型；频道声明仍是 `broadcaster` + `channelKeyOf` 两个槽。
- **余项**：task / tasks-list 与 `resetBroadcastersForTests`、三个任务受众类型（第二步）；`commons-manifest.json` `ws-channel-registry` 的
  `claimAudit`（原为“platform keeps … the channel vocabulary”）与 `singleSourceOf`（原为“broadcaster key”）本步已改写；`commons-debt.json` 中指向
  `registry.ts` / `realtimeWebSocketChannels.ts` 的行号锚点（`:771-773`、`:833-834`、`:846-849`）会漂移（不受校验，按内容改指）。

## 4. RFC-294 演进

- **本步承担**：S18 第一步——`platform/websocket` 不再声明 11 个频道的键、上下文类型与实例；频道实例按应用由组合根构造；新增频道不再改
  platform（只在 owner 写工厂、在 `bootstrap/realtimeTopics.ts` 与 `RealtimeWebSocketTopics` 各加一项、频道表加声明）。
- **架构报告**：各门计数与 HEAD 相同（实测 59 个计数逐项相等）；生产文件 3591 → 3598；新增的跨 context 边只有 runtime-management 的频道表 /
  主题文件以类型取 resource-catalog 的 `public/types`（已在 offered DAG 内）；resource-catalog 的 public 面多 3 个已被消费的类型；
  `unconsumed-public-symbols-*`、`composition-control-flow-*`、`platform-to-modules-file-pairs`、`module-layer-violations` 不变。
- **留下**：见 §3。

## 5. 设计门记录

派生只读 subagent（只审功能）在临时副本里按本设计完整改写（124 个文件），跑了 tsgo、eslint、oxlint（promises）、prettier、depcheck、
前后两份架构报告、单二进制打包；SQLite 上约 1,290 个用例文件（WebSocket / 改动相关 192、`tests/architecture/` 150、引用被改文件的 610、组装应用的
122、扫语料的 219），另 53 个双引擎用例文件（SQLite + PostgreSQL 17.12）；并在 HEAD 与模拟上用同一组输入驱动真实发布方，逐字节对拍 20 帧
（连同旁路上下文）。除临时副本没有 git 历史导致的 `rfc321`（HEAD 副本上同样红）外全绿。

- **应修 1**：§0 第 1 条“本步只让这 11 个 kind 的类型从 owner 取（或保留为类型转出）”不成立（platform 不能取模块）。采纳：删
  `ChannelBroadcastContextByKind`，上下文改为表的类型参数、`frameGate` 改方法签名（§0 第 2 条）。
- **应修 2**：上下文类型不能只写在 owner 的 infrastructure：频道表在另一个 context，只能取 `public/*`；observation 的 owner 不能是
  run-observability（成环）。采纳：§0 第 4 条。
- **应修 3**：发布方的接线路径与“谁构造内建工作流目录、谁给观测转发主题”未写明；`ws.test.ts` 与 `providerWebSocketScope` 两处只在运行期才红。
  采纳：§0 第 5～8 条与 §2 清单。
- **应修 4**：RFC-653 门的保持条件未写明（主题必须是具体类，否则需加行）。采纳：§0 第 1 条、§2 的 p23～p25。
- **小项**：新守卫经 `describeEachProviderHttpApplication` 装应用，等逐帧门的 `setTimeout` 须带 `// sleep-ok:` 注释（`test-suite-policy` 的“共用 HTTP 作用域不许直线式睡眠”）；G1 的措辞（按 kind 映射表留到第二步）；退出门订正列出现有 6 个 platform reset 钩子；commons 账本文字与锚点；用例里同一模块的重复
  import 合并；`RealtimeTopic.subscribe` 收到的键必须是自己的（频道表经 `topic.key` 传入，写进注释）。

## 6. 集中验证（2026-12-08）

- 静态：tsgo 0 错；改动文件 eslint `--max-warnings 0`、prettier 通过；`bun run depcheck` 4,923 个模块、0 条违规。
- 后端全量（SQLite，`--isolate`，四块加两个重文件）：3,325 个用例文件、27,997 例通过、0 失败。
- 新守卫（含实现门应修 1 的改动）：SQLite + PostgreSQL 17.12（一次性容器，已删）11 例通过；`test-suite-policy`、commons 与 guard-manifest 的账本测试通过。
- 实现门另在临时副本上跑：SQLite 418 个相关文件 3,829 例、双引擎 53 个改动文件 844 例全过；`architecture:report --gates` 门基线与 HEAD 逐项相同（生产文件 3591 → 3598）。

## 7. 实现门（2026-12-08）

派生只读 subagent（只审功能），结论：通过，应修 1 条、提示 1 条、小项 1 条，均已处理。

- **应修 1**：守卫 ③ 的 repo-import 与 presence 两帧是直接往主题上发的，没经过真实发布方：把 `cachedRepositoryOperations.ts:50` 的 `emit` 改成空操作
  （变异 j）或调换应用根 presence 帧的键序（变异 f）守卫照样绿（HEAD 上批量导入的 `emit` 同样无行为用例覆盖）。已改：repo-import 经真实的缓存仓库
  操作（批量导入加两次重试，经频道表订阅，与 HEAD 记录的 7 帧对拍）；presence 经组合好的应用开一个真实会话租约，两个引擎都跑。两个变异现在都红。
- **提示**：换 provider 时源应用冻结后、退场前发的帧不再落到候选的订阅者，是改善；§0 第 7 条“与进程级单例的结局相同”的措辞已改。
- **小项**：`commons-manifest.json` `ws-channel-registry` 的 `claimAudit` 与 `singleSourceOf` 已改写；plan §2 重复的回滚句已合并。
- 其余结论：11 个频道经真实发布方的 27 帧（连同旁路上下文）与 HEAD 逐字节相同，无逐帧门的频道仍在 `publish` 内同步送达；同一应用只构造一次、
  无残留回落，两个应用互不相通；registry 的类型改动无行为变化，task / tasks-list 照旧；RFC-653 门经主题仍认得出发布；16 个变异中 14 个被抓到
  （余下两个即应修 1）。
