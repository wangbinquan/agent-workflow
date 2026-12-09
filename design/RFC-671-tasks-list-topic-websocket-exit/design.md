# RFC-671 技术设计：S18 第二步之二（tasks-list 频道与 platform/websocket 收尾）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `f47a2d09` 加 RFC-669 的模拟补丁（`scratchpad/rfc669-gate-sim.patch`）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按模拟定稿）

1. **owner 与类型落位**：
   - 工厂 `createTasksListRealtimeTopic()`（`new RealtimeTopic('tasks-list')`）与 `TasksListRealtimeTopic = RealtimeTopic<TasksListWsMessage,
TasksListBroadcastContext>` 放 task-execution 的 `infrastructure/realtimeTopics.ts`，经 `composition.ts` 转出，只有 `bootstrap/realtimeTopics.ts` 调用。
     理由：九处发布方六处在 Task Execution（投影器、删除、删除恢复、通知、运行时、路由操作），它们就地取别名；runtime-management 不能取
     task-execution（成环），task-execution 也不能取 runtime-management 的 infrastructure，二者必有一方手写 platform 类型——放 TE 只需频道表一处手写。
   - 三个受众上下文类型（`TaskMembersChangedAudienceContext`、`TaskDeletedAudienceContext`、`EmployeeCaseMembersChangedAudienceContext`）与并集
     `TasksListBroadcastContext` 声明在 runtime-management 的 `application/ports/tasksListContexts.ts`（频道表的逐帧门读它们），`public/types` 只转出并集
     （TE 的主题别名经已有 offered 边 task-execution → runtime-management 以类型取）；成员变更与员工案例的上下文字面量写在 bootstrap，靠 `publish`
     的参数类型约束，不另取名。R2：application / public 不取 `@/platform/websocket/`（主题别名只在 TE 的 infrastructure）。
   - runtime-management 的 `RealtimeWebSocketTopics` 多 `readonly tasksList: RealtimeTopic<TasksListWsMessage, TasksListBroadcastContext>`；频道表
     `broadcaster: topics.tasksList`、`channelKeyOf: () => topics.tasksList.key`。
2. **发布方**（都是必填输入，无单例、无缺省回落）：
   - L1 生命周期投影器：`createTaskLifecycleWsProjector(projection, realtime, tasksList)`、`createDatabaseTaskLifecycleWsProjector(db, workflowName,
realtime, tasksList)`；语句顺序不变（每个事件 tasks-list 帧先于 task 帧）。`TaskExecutionProviderRuntimeDependencies.tasksList` 必填，模块包从
     `input.tasksList` 取（`DaemonTaskExecutionInput.tasksList`），根交 `realtimeTopics.tasksList`。
   - L2 删除：`deleteTask` 的 options 多必填 `tasksList`；`TaskRouteOperationsDependencies.tasksList`（运行时组装，进 `ProviderRouteOperationsAssembled`）。
   - L3 删除恢复：`recoverInterruptedTaskDeletes(db, permits, terminalMaintenance?, effects, collaboration, tasksList, observation?)`——插在可选的
     `observation` 之前（第 6 位，必填）；boot 步骤传 `realtimeTopics.tasksList`。三处参数锁（rfc359-t7c、rfc359-w3-t4、rfc370-task-deletion-root-bindings）
     改为 7 个实参。
   - L4～L6 告警：`infrastructure/taskLifecycleAlertNotices.ts` 声明两个具体写法 `publishLifecycleAlert(tasksList, notice, transition)`、
     `publishLifecycleAlertResolved(tasksList, taskId)`（全仓唯一写 `type: 'lifecycle.alert' / 'lifecycle.alert.resolved'` 字面量的地方）与
     `createTaskLifecycleAlertNotices(tasksList)`（`Object.freeze({ alert, resolved } satisfies TaskLifecycleAlertNotices)`，方法体调上面两个函数）。- 提供者运行时构造一次 `lifecycleAlerts = createTaskLifecycleAlertNotices(dependencies.tasksList)`，交 `taskRoutes.automaticRepair({ resume, notices:
lifecycleAlerts, ...dependencies.lifecycleRepair })`，并挂在 `SelectedTaskExecutionProviderRuntime.lifecycleAlerts`；`AutomaticTaskRepairOptions`
     的 `onAlert? / onResolved?` 换成必填 `notices`（自动修复与 HTTP 修复同样只交出一行告警的三个公开字段），`DaemonTaskExecutionInput.alerts?` 与
     `daemonApplication.ts` 的 `alerts` 闭包删除。- HTTP：`TaskRouteDependencies.lifecycleAlerts`（必填，缺则 `task-lifecycle-alerts-not-composed`），`daemonHttpComposition.ts` 交
     `taskExecutionProvider.lifecycleAlerts`；`taskRoutes.ts` 的模块级 `LIFECYCLE_ALERT_NOTICES` 与两个函数删除。- 会话：导出的 `relayLifecycleAlertDelta(delta, tasksList)`（与 RFC-668 的 `relayObservationFrames` 同处同形）经两个写法发，`onLifecycleDelta`
     调 `relayLifecycleAlertDelta(delta, application.realtimeTopics.tasksList)`。**不经通知端口**：`onLifecycleDelta` 本身是维护服务选项的端口成员，
     再转调 `TaskLifecycleAlertNotices` 就是第二个端口，RFC-653 门不跟（设计门实测：先按“会话共用通知对象”写，事务内调 `onLifecycleDelta` 的探针只剩
     `fact-signal`、丢了 `ws-broadcast`；改为写法函数后恢复）。
   - L7 成员变更：`TaskMembershipRealtimeRevalidation` 多 `announceMembersChanged(taskId, visibleUserIds)`；`updateTaskMembers` 在
     `await realtime.membersChanged()` 之后调它（RFC-244 次序）；`composeTaskMembershipOperations` 仍是四个实参（rfc649 锁不变）。根的绑定：
     `announceMembersChanged: (taskId, visibleUserIds) => realtimeTopics.tasksList.publish({ type: 'task.members.changed', taskId }, { kind:
'task.members-changed-audience', taskId, visibleUserIds })`。（端口名不再贴切，可在后续改名；本步不改，少动用例。）
   - L8 / L9 员工案例：`DaemonDigitalEmployeeInput.tasksList`；`changed(caseId)` 闭包发 `input.tasksList.publish(…)`；案例成员变更在导出的
     `composeDigitalEmployeeRoutePersistence(input)` 里，它的输入也多 `tasksList`（模块包交 `input.tasksList`）。受众计算原样留在 bootstrap。
3. **platform**：
   - `broadcaster.ts`：删 tasks-list 的键、三个上下文类型与并集、`tasksListBroadcaster`、`resetBroadcastersForTests`、`TypedBroadcaster.reset()`；
     文件只剩 `TypedBroadcaster`（私有）、`RealtimeTopic`、`RealtimeTopicFamily`。
   - `registry.ts` 泛型化（`server.ts` 不改）：
     - 删 `ChannelParamsByKind`、`ChannelMessageByKind`、`WsChannelKind`、`WsChannelContexts`、`AnyChannelParams`、`AnyChannelMessage`、`WsOutboundMessage`
       及 12 个 shared 线上类型的导入（只留 `Permission`、`WsControlMessage`：传输层自己的控制帧与权限名）。
     - 新增 `WsChannelParams { readonly kind: string; readonly [param: string]: unknown }`、`WsChannelShape { params; message: unknown; context: unknown }`、
       `WsChannelCatalog = { readonly [kind: string]: WsChannelShape }`；`WsChannelTable<P, A, C extends WsChannelCatalog = WsChannelCatalog>` =
       `{ [K in keyof C & string]: ChannelSpec<K, C[K]['params'], C[K]['message'], P, A, C[K]['context']> }`；`WsConnectionData.channel: WsChannelParams`；
       `ErasedChannelSpec` 改用 `WsChannelParams` / `unknown`；`channelKindsOf` / `erasedSpecOf(table, kind: string)` / `parseWsChannel` 对 `C` 泛型；
       `sendJson(ws, msg: unknown)`。
     - `ChannelSpec<K, Params, M, P, A, X>` 里**凡是取 params、帧、上下文或连接的成员都写成方法签名**：`helloName`、`channelKeyOf`、`upgradeGate`、
       `frameGate`（RFC-668 已是）、`onOpenExtra`、**`resync`**。只改前五个不够：`resync` 若仍是函数类型属性，`ChannelSpec` 对 `P` 不变，
       `buildWebSocketAdapter` 的 `P` 因表经索引签名推断（同态映射优先级）输给 `credentials` / `accountFence` 而落到约束 `WebSocketPrincipal`，
       Actor 型的表就交不进去（模拟中 `daemonApplication.ts` 与两个用例编译失败）。全为方法签名后可赋值（双变），`server.ts` 不改。
     - runtime-management 的频道目录 `RealtimeChannelCatalog` 必须写成**类型字面量**（`type … = { … }`），接口没有隐式索引签名，满足不了
       `C extends WsChannelCatalog`；同文件导出 `RealtimeChannelKind = keyof RealtimeChannelCatalog`、`RealtimeChannelParams`（用例取用）。
4. **用例**：91 个文件删 `resetBroadcastersForTests`（只剩它的 hook 整个删，连续两个 hook 都要删——设计门的机械脚本第一遍漏了第二个，留下 21 个空 hook；
   约 60 个文件随之删掉不再使用的 `beforeEach / afterEach / afterAll` 导入，否则 eslint `--max-warnings 0` 红）；`sharedPoolReset.ts`
   与 `providerWebSocketScope.ts` 去掉重置；辅助加 `testTasksListRealtimeTopic` 与可选的 `tasksList` 入参（投影器 harness、提交后泵）；订阅原单例的用例
   改订阅交入的或应用的主题；清单见 §2。
5. **rfc629 分批**：`broadcaster.ts` 从 `MUTABLE_SINGLETON_FILES` 与 `SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS` 删去（它不再有模块状态）。实测：3,336 个
   后端用例文件里 1,064 个经值导入传递到 `broadcaster.ts`；删去后只有 1 个池外文件（`rfc355-intent-session-events-port.test.ts`）在共享 / 迁移 /
   内存三类纯度判定上变为合格——但各池是静态清单，**没有文件自动换批**，也没有池内文件因此变得不安全（放宽只可能让更多文件合格）；SQLite 应用池
   本就把它当“可重置”，删去后重置钩子也一并没了。共享应用池抽样（`AW_TEST_SHARED_APP_POOL=1`、无 `--isolate`、35 个一块）见 §5。
6. **生命周期**：每个守护进程应用一个 tasks-list 主题与一个通知对象。生产上九处发布方只经 `composeDaemonApplication`（会话的转发取
   `application.realtimeTopics.tasksList`）；`createRealtimeTopics()`、`createTasksListRealtimeTopic()`、`createTaskLifecycleAlertNotices()` 各只有一个
   生产调用点；维护 Worker 只回传增量（由会话转发），CLI 不发。换 provider 与 RFC-668 §0.7 同向：源应用冻结后、退场前发的 tasks-list 帧（在途自动修复、
   维护增量、在途删除）留在源自己的主题上，不再落到候选应用的订阅者；候选应用的 boot 删除恢复发到候选自己的主题。

## 1. 改动（设计门模拟：161 个文件 = 27 个生产文件（新增 2）+ 132 个用例文件（新增 1 个守卫，改 10 个辅助）+ 2 个账本）

| 范围               | 文件                                                                                                                                                                                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| platform           | `platform/websocket/broadcaster.ts`、`platform/websocket/registry.ts`（`server.ts`、`connections.ts` 不改）                                                                                                                                                                                                         |
| 新文件（2）        | `modules/runtime-management/application/ports/tasksListContexts.ts`；`modules/task-execution/infrastructure/taskLifecycleAlertNotices.ts`                                                                                                                                                                           |
| runtime-management | `public/types.ts`；`infrastructure/{realtimeTopics,realtimeWebSocketChannels}.ts`                                                                                                                                                                                                                                   |
| task-execution     | `composition.ts`；`composition/providerRuntime.ts`；`inbound/http/taskRoutes.ts`；`infrastructure/{realtimeTopics,taskLifecycleWsProjector,taskLifecycleWsProjection,taskDelete,taskDeleteRecovery,taskRouteOperations,taskRouteRepairOperations}.ts`；`application/lifecycleAlerts/lifecycleInvariants.ts`（注释） |
| collaboration      | `application/ports/taskMembershipRealtime.ts`；`composition.ts`（注释）；`infrastructure/taskCollab.ts`                                                                                                                                                                                                             |
| bootstrap          | `realtimeTopics.ts`、`daemonApplication.ts`、`daemonSession.ts`、`daemonHttpComposition.ts`、`daemonModules/{taskExecution,digitalEmployee}.ts`                                                                                                                                                                     |
| 账本               | `architecture/guard-manifest.json`（新守卫一条；`rfc668`、`rfc649`、`rfc569` 的 `lines`）、`architecture/commons-manifest.json`（`ws-channel-registry` 的 `claimAudit` / `singleSourceOf`）                                                                                                                         |
| 用例               | 见 §2                                                                                                                                                                                                                                                                                                               |

## 2. 测试策略

新增 `tests/rfc671-tasks-list-topic-websocket-exit-boundary.test.ts`（登记 guard-manifest：`ast`、`corpusScanner`、`minCorpusFiles: 3000`、
`negativeFixture`）：

- ① `platform/websocket` 六个文件（语料见证）：无模块级实例；不声明 HEAD 的 14 个名字（tasks-list 键 / 单例 / reset / 三个上下文 / 并集 / 七个按 kind
  映射）；无 reset 钩子（名为 `reset*` / `clear*` / `…ForTest(s)` / `…ForTesting` 的函数、方法、函数值常量）；任何位置不出现 13 个频道名、7 个投递上下文
  `kind`、`task:` / `repo-import:` 键；`registry.ts` 只从 shared 取 `Permission` / `WsControlMessage`、不出现 `*WsMessage`、不取 `./broadcaster`、
  没有以频道名为名的成员（传输层自己的字段 `authority` 除外）。
- ② 全 `src`（≥ 3000 个文件）：`new RealtimeTopic('tasks-list')` 只在 owner 文件（认别名导入）；`createTasksListRealtimeTopic` 只在
  `bootstrap/realtimeTopics.ts`、`createTaskLifecycleAlertNotices` 只在提供者运行时、`relayLifecycleAlertDelta` 只在会话各一次，两个写法函数只在通知文件
  与会话；`daemonApplication.ts` 恰读 `realtimeTopics.tasksList` 四次；写 `lifecycle.alert` / `lifecycle.alert.resolved` 字面量的只有通知文件（两处）；
  30 个锚定项（根 → 两个模块包 / boot 恢复 / 成员绑定；模块包 → 运行时；运行时 → 投影器 / 路由操作 / 通知 / 自动修复 / 句柄；路由操作 → 删除；
  删除与恢复带受众上下文；投影器两帧；通知字面量 `satisfies`；HTTP → 路由 → 诊断 / 修复；会话 → 转发 → 写法；collaboration 经端口且在等待的重新校验
  之后（语句次序）；员工案例两帧及其上下文；频道表经主题订阅与取键）。
- ③ 帧（HEAD 金样由设计门在 `f47a2d09` + RFC-669 上经单例录制，两个引擎、多次录制一致）：投影器 5 个事件的 list → task 交错 11 帧；经真实频道表与假连接，
  通知（新 / 升级 / 解除）与会话转发逐字节相同，`task.deleted` 的受众上下文到达表的逐帧门（受众内收到、受众外丢弃）；两套主题互不相通；路由缺通知时
  组合失败；双引擎组合好的应用：投影器、HTTP 删除（根 + 子任务，冻结受众）、boot 删除恢复、HTTP 诊断、HTTP 修复、自动修复、成员变更共 10 帧连同上下文
  与 HEAD 相同、只到 `opened.realtimeTopics.tasksList`，另一套主题收不到；运行时交出的通知与会话转发发到应用交出的主题。
- ④ 负对照：伪造的 platform 词汇 / 实例 / reset 钩子 / 按 kind 成员 / 线上类型导入；别名构造、构造两次、数字员工模块包与 boot 恢复拿新主题、HTTP 拿新
  通知、会话直写帧或接新主题、成员通知提前或不等待、频道表订阅错主题，各报一条。

RFC-653：夹具不改（`TypedBroadcaster.broadcast` 夹具命中仍为 14；p24、p27 已覆盖“端口字面量 → 主题”“端口 → 具体函数 → 主题”）；真实语料命中 16 → 2
（`RealtimeTopic.publish`、`RealtimeTopicFamily.publish` 的函数体，live 下限 ≥ 1 仍成立），例外账本为空；真实程序探针见 AC-3。`transactionEffects.ts` 加一行目标
`TaskMembershipRealtimeRevalidation.announceMembersChanged`（`ws-broadcast`，live；与 `ProcessFactChangeSink.changed` 同为端口成员行）：成员变更经
collaboration 自己的端口发出（帧的投递上下文归频道表 owner，collaboration 不能取），扫描只跟一个端口，经 `TaskMembershipOperationsPort.updateTaskMembers`
进入的链会在这第二个端口处止步（HEAD 上可见，实现门实测）；登记为目标行后这条链重新可见（实测链：操作端口 → `taskCollab.ts#updateTaskMembers` →
`announceMembersChanged`），该行在真实语料上解析到 1 处调用。

随改的用例与锁（设计门按 tsgo 与运行结果列全）：

- **机械（91）**：删 `resetBroadcastersForTests` 的导入与调用（单行 hook 与只剩它的 hook 一并删，不留空 hook），约 60 个随之删去不再使用的 hook 导入；
- **辅助（10）**：`committedEventHarness`（两个 harness 多可选 `tasksList`）、`taskLifecycleCommittedEvents`（`tasksList?`）、`eachProviderTaskExecution`、
  `daemonTaskExecutionBundle`、`daemonEmployeeAutomationBundle`、`realtimeTopics`（`testTasksListRealtimeTopic`）、`realtimeWebSocketChannels`
  （`RealtimeChannelKind`）、`webSocketRevalidation`（`QUIET_MEMBERSHIP_REALTIME.announceMembersChanged`）、`providerWebSocketScope`、`sharedPoolReset`；
- **订阅原单例 → 交入的或应用的主题**：`api-tasks-diagnose`、`api-tasks-repair`（构建函数带出 `opened.realtimeTopics.tasksList`）、`rfc222-task-delete`、
  `rfc330-employee-case-access`（应用的主题）、`review-cancel-concurrency`、`tasks`（harness 的泵带 `tasksList`）、`ws-broadcast-golden`、
  `rfc359-w8-task-route-capability-parity`（交入的一对主题）、`rfc649`（两例经 `testSpecOf(…, topics)` 与同一套主题）、`rfc669` 守卫（投影器第三参）、
  `task-collab-launch`（改为记录端口的 `announceMembersChanged`，帧与上下文由新守卫经组合好的应用验）；
- **只为编译**：`rfc152-ws-channel-registry`、`rfc152-ws-paths-interlock`、`rfc212-revalidation-behavior`、`rfc212-revalidation-infrastructure`、`rfc668` 守卫
  （改取 `RealtimeChannelKind / Params`）；`rfc243`、`rfc287-t13`、`rfc311`、`rfc328`、`rfc359-t7c`、`rfc359-w7-terminal-maintenance-sync-cutover`、
  `rfc359-w8-t28`、`rfc370-task-deletion-effects`、`rfc633-task-deletion-statistics`、`rfc359-w7-task-route-conformance`（`deleteTask` / 恢复 / 路由操作
  多 `tasksList`）；`rfc602`、`rfc663`（路由依赖多 `lifecycleAlerts`）；`rfc326`（成员端口）；`ws.test`（投影器第四参）；`rfc359-w8-auto-repair-conformance`
  （`automaticRepair` 改交 `notices`；“自动修复回调拿整行”一例改为“自动修复与手动修复同一投影”——生产上 bootstrap 只读过三个字段）；
- **只在运行期才红**：`rfc244-alert-resolved-boot-wiring`（三段源码切片）、`rfc569`（`:167-184` 原文锁）、`rfc359-w3-t4-boot-recovery` 与
  `rfc370-task-deletion-root-bindings`（恢复实参）、`rfc359-t7c` 的源码正则、`rfc331-task-execution-topology`（`:329-339` 要求投影器取
  `@/platform/websocket/broadcaster`，改为取 `./realtimeTopics`、不取 broadcaster）、`rfc668` 守卫（`STEP_TWO_SINGLETONS` 收成 `[]`、`FACTORIES` /
  `KEYS` / `WIRED` 加 tasks-list）、`rfc669` 守卫（模块级实例棘轮收成空；④ 的 `freshSession` 替换串 `'application.realtimeTopics.task'` 现在先命中
  会话里的 `application.realtimeTopics.tasksList`，要写成 `'application.realtimeTopics.task,'`）、`architecture/rfc629-ci-optimization-invariants`
  （两份清单，§0 第 5 条）；
- **核实不需要改**：`rfc649` 的 `composeTaskMembershipOperations` 四实参锁、`rfc650`（文件清单与 kind 无关的判据）、`rfc653` 夹具与 `transactionEffects.ts`、
  `census.ts`（无新 bootstrap 文件）、`server.ts` 的 rfc152 棘轮。

## 3. 偏离与余项

- **偏离**：无绕过 kernel、无新 facade、无新跨 context 值边。保留形状：成员变更端口名 `TaskMembershipRealtimeRevalidation` 已不全对（多了通知），本步不改名；
  成员与员工案例的帧字面量写在 bootstrap 的绑定 / 闭包里（受众计算方不认识频道）。
- **余项**：`platform/websocket/revalidation.ts` 的 `RevocationReason` 与 `connections.ts` 按 `authority-changed` / `resource-acl-changed` 发控制帧——不在 S18
  退出门四类判据内，留给后续（或 S18 第四步的普查口径）；员工案例受众在 bootstrap 计算（数字员工模块的下一次演进）；`commons-debt.json` 指向
  `registry.ts` / `realtimeWebSocketChannels.ts` 的行号锚点会漂移（不受校验，按内容改指）。

## 4. RFC-294 演进

- **本步承担**：S18 第二步之二——`platform/websocket` 不声明频道键、业务上下文类型、主题 / 广播器实例，不导出 reset 钩子，`registry.ts` 对频道目录泛型：
  S18 退出门的 WebSocket 部分达成（新守卫钉住）。
- **架构报告**（`architecture:report --gates`）：门基线输出（72 行）除首行 SHA 外逐字相同；生产文件 4535 → 4537（后端 3608 → 3610）；跨 context 引用
  8183 → 8176（删 14 条：collaboration / runtime-management / task-execution 七个文件对 `@/platform/websocket/broadcaster` 的值边与类型边、频道表对
  `registry` 的一条类型边；增 7 条：TE 主题文件取 platform 的值边与取 RM `public/types` 的类型边，`bootstrap/realtimeTopics.ts`、`daemonSession.ts`、
  `daemonModules/digitalEmployee.ts` 取 TE `composition` 的值 / 类型边——全在 offered DAG 与 bootstrap 内）；public 面多 1 个被消费的类型（RM 的
  `TasksListBroadcastContext`，消费者是 TE 的主题文件）；变更入口清单多 4 项（`create…` / `publish…` 命名的四个新函数，非门计数）；`depcheck` 4933 → 4935
  个模块、0 违规；`lint:promises` 通过。

## 5. 设计门记录

派生只读 subagent（只审功能）在临时副本里按本设计完整改写（161 个文件），在 HEAD 副本上经单例录制金样（两个引擎、六次录制一致），跑了 tsgo（0 错）、
eslint `--max-warnings 0`、oxlint（promises）、prettier、depcheck、前后两份架构报告、RFC-653 真实程序探针（HEAD 7/9、模拟 11/11）；SQLite 上
`tests/architecture/` 150 个文件 1,528 例全过，改动相关 1,326 个文件 12,575 例通过、3 例红——`rfc331`（`:329-339`）与 `rfc669` ④（替换串歧义）是
只在运行期才红的锁，补后复跑通过；`rfc321-repository-publication-ratchet` 是临时副本没有 git 历史，HEAD 副本上同样红；PostgreSQL 17.12（一次性
tmpfs 容器，已删）上 47 个双引擎改动文件 888 例全过；共享应用池抽样（`AW_TEST_SHARED_APP_POOL=1`、无 `--isolate`、含改动文件的 9 块 × 35 个）2,628 例
全过；对新守卫做 18 个源码变异，全部转红。

- **应修 1**（AC-3）：§0 草案“告警一个构造、会话共用”若照字面让会话转调通知端口，RFC-653 门对维护服务 `onLifecycleDelta` 这条链失明（探针：HEAD 报
  `ws-broadcast`，模拟只剩 `fact-signal`）。采纳：两个具体写法函数 + 端口字面量委托，会话经写法发（§0 第 2 条）。
- **应修 2**：`registry.ts` 泛型化的可行形状须写明：`resync` 也必须是方法签名、目录须是类型字面量、`WsChannelParams` 带索引签名（§0 第 3 条）；否则
  `server.ts` 不改的前提下编译不过。
- **应修 3**：接线与签名须写明（恢复的第 6 位参数、`AutomaticTaskRepairOptions.notices`、`TaskRouteDependencies.lifecycleAlerts` 的失败即关、
  `composeDigitalEmployeeRoutePersistence` 也要收主题、成员端口的 `announceMembersChanged`）；`rfc629` 两份清单的处置与影响须裁定（§0 第 5 条）。
- **应修 4**：随改用例与锁未列（§2 清单）。
- **小项**：标题“去尽业务词汇”过宽（§3 余项）；AC-2“无逐帧门时同步送达”不适用于 tasks-list（有逐帧门，异类帧可交错——守卫初版按全序断言即失败）；
  HTTP / 运行时 / 主题文件注释按“通知对象 + 写法函数”的分工写；`TaskLifecycleAlertNotices` 不再是“路由的”而是应用的。

## 6. 集中验证（2026-12-09）

- 候选 = 设计门的模拟补丁原样套用在 `c4cae2e5`（RFC-669 之后，无冲突），另刷新 guard-manifest 行数，并按实现门补一行 RFC-653 目标、改两处过时注释（§7）。
- 静态：tsgo 0 错；改动文件 eslint `--max-warnings 0`、prettier 通过；`bun run lint:promises` 通过；`bun run depcheck` 4,935 个模块、0 条违规。
- 后端全量（SQLite，`--isolate`，四块加两个重文件）：3,328 个用例文件、28,035 例通过、1 例失败。失败的是 `route-error-code-coverage` 的“新错误码须有用例点名”：
  本 RFC 新增的 `task-lifecycle-alerts-not-composed` 由新守卫点名，但守卫在本地是未跟踪文件，而该用例只读 `git ls-files` 的语料（`docs/dev-gotchas.md` 已记的同类盲区）；
  在把候选提交进库的临时副本里（守卫、路由文件与该用例逐字节相同）该用例 4 例全过，CI 的干净检出同样会看到守卫。
- 双引擎（SQLite + PostgreSQL 17.12，一次性容器，已删）：改动的 108 个双引擎用例文件，1,967 例通过。
- 补 RFC-653 目标行与注释之后复跑：RFC-653 夹具、`rfc629-shared-program-guards`（真实语料扫描与各行下限）、三个主题守卫与 WebSocket 各锁，10 个文件 144 例全过。

## 7. 实现门（2026-12-09）

派生只读 subagent（只审功能），结论：通过，无阻断；应修 1 条、小项 4 条，均已处理或记下。

- **应修 1**（AC-3）：成员变更经 collaboration 的第二个端口（`announceMembersChanged`）发出，RFC-653 门只跟一个端口，经任务成员操作端口
  （`TaskMembershipOperationsPort.updateTaskMembers`，生产经 `taskRouteOperations.ts` 调用）进入的链在 HEAD 上可见、候选上失明（今天没有真实事务进入它）。
  已改：`transactionEffects.ts` 把该端口成员登记为 `ws-broadcast` 目标行（§2）；在真实程序里注入“事务内调用操作端口”的探针，不加该行时无报告、加后报
  `ws-broadcast`（链：操作端口 → `taskCollab.ts#updateTaskMembers` → `announceMembersChanged`），该行解析到 1 处真实调用。
- **小项**：`platform/websocket/server.ts` 一段注释仍说连接数据来自已删的 `ChannelParamsByKind`，已改（编译产物不变，`server.ts` 的逻辑一字未动）；
  `taskDiagnostics.ts` 的端口注释“由路由广播”已过时，已改为“每个应用一份、路由与自动修复共用”；新守卫的自动修复场景结束后被唤醒任务的续跑仍在进行，
  下一个应用打开时记一条 `Cannot use a closed database`（HEAD 同样，非回归）；员工案例“变更”帧只有锚点覆盖（两侧相同，成员变更帧由 `rfc330` 行为覆盖）。
- 其余结论：九处发布方的帧（含投递上下文与顺序）与 HEAD 录制的 golden 在两个引擎上相同，只落在 `opened.realtimeTopics.tasksList`；每个工厂只一处生产调用、
  无回落，两个应用互不相通；registry 泛型化后 `registry.ts` / `server.ts` / `connections.ts` / `revalidation.ts` 去类型后的产物与 HEAD 相同；
  RFC-653 真实语料计数与 HEAD 相同、例外账本为空；共享应用池抽样 576 例全过；26 种变异全部变红；85 个机械删除只动 reset 的 import / 调用 / 钩子行，
  无空钩子；`rfc359-w8-auto-repair-conformance` 改为三字段投影与生产一致。
