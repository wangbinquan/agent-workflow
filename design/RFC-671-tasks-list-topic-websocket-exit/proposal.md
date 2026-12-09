# RFC-671 tasks-list 频道改为组合根构造的主题、platform/websocket 达成 S18 退出门（RFC-294 S18 第二步之二）

- **状态**：Done（2026-12-09，`124b9307`）。exact SHA 的主 CI run 48266775717 第 2 次尝试全绿：第 1 次 macOS e2e 分片 1/2 没分到 runner（作业无步骤、无 runner 名，排队约 15 分钟后被取消，其余作业全绿），只重跑失败作业，第 2 次该分片 22 步跑完通过（21 个作业通过、4 个按范围跳过）。
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S18；前两步 [RFC-668](../RFC-668-realtime-topics-owner-instances/proposal.md)、
  [RFC-669](../RFC-669-task-topic-owner-instance/proposal.md)。

## 1. 背景（HEAD `f47a2d09` 加 RFC-669，只读调研）

RFC-669 之后 `platform/websocket` 只剩 tasks-list 一个模块级单例、它的键与三个受众上下文类型（任务成员变更、任务删除、员工案例成员变更）、
`resetBroadcastersForTests`（全仓约 91 个用例文件调用），`registry.ts` 仍以 13 个 kind 名写着按 kind 的参数与线上消息映射。tasks-list 频道的生产发布方九处：

- 任务生命周期投影器的列表帧（与 task 帧同一投影器）；
- 任务删除与删除恢复（task-execution）；
- 生命周期告警三处，帧逐字节相同但各写一份：HTTP 诊断 / 修复（`taskRoutes.ts` 的模块级常量）、自动修复（`daemonApplication.ts` 的闭包）、维护 Worker 增量
  （`daemonSession.ts`）；
- 任务成员变更（collaboration `taskCollab.ts`，先等实时撤销再发）；
- 员工案例变更与成员变更（bootstrap `daemonModules/digitalEmployee.ts` 的两个闭包，受众在 bootstrap 里算）。

- 九处发布方之外，`TypedBroadcaster.reset()` 只为 `resetBroadcastersForTests` 存在；`registry.ts` 的 `ChannelParamsByKind` / `ChannelMessageByKind`
  以 13 个 kind 名和 12 个 shared 线上类型写死，`WsConnectionData.channel` 是它们的并集；`rfc629-ci-optimization-invariants` 把 `broadcaster.ts`
  记为可变单例文件（`MUTABLE_SINGLETON_FILES`，`:684`）与 SQLite 应用池的可重置单例（`:3975`）。
- 告警帧三处来源（`taskRoutes.ts:48-72` 的模块级常量、`daemonApplication.ts` 的 `alerts.onAlert/onResolved`、`daemonSession.ts` 的 `onLifecycleDelta`）
  字段与顺序相同（`{type:'lifecycle.alert',taskId,rule,severity,transition}`、`{type:'lifecycle.alert.resolved',taskId}`，无上下文，先告警后解除）。
  HEAD 上 RFC-653 门看不见 HTTP 一侧：`LIFECYCLE_ALERT_NOTICES` 是 `Object.freeze` 的裸字面量，门绑不到 `TaskLifecycleAlertNotices`。

## 2. 目标

- **tasks-list 主题**：工厂 `createTasksListRealtimeTopic()`（键 `'tasks-list'`）与类型 `TasksListRealtimeTopic` 归 Task Execution 的
  `infrastructure/realtimeTopics.ts`（与 RFC-669 的 task 主题同文件），实例由 `bootstrap/realtimeTopics.ts` 每个守护进程应用构造一次，交给频道表与九处发布方；
  三个受众上下文类型归 runtime-management（频道表的读方，`application/ports/tasksListContexts.ts`，只把并集 `TasksListBroadcastContext` 经
  `public/types` 转出）。告警帧的唯一写法是 Task Execution 的两个具体函数 `publishLifecycleAlert` / `publishLifecycleAlertResolved`：提供者运行时以它们
  构造一次 `TaskLifecycleAlertNotices`（诊断 / 修复路由、自动修复共用），会话的维护增量直接经它们发（不经通知端口，RFC-653 一端口规则）。
  collaboration 的 `TaskMembershipRealtimeRevalidation` 多一个 `announceMembersChanged(taskId, visibleUserIds)`，帧与上下文由 bootstrap 绑定；
  员工案例两类帧经数字员工模块包输入（与 `composeDigitalEmployeeRoutePersistence` 输入）取主题。
- **platform 达成退出门**：删 tasks-list 的键、上下文类型、单例、`resetBroadcastersForTests` 与 `TypedBroadcaster.reset`；`registry.ts` 改为对频道目录
  泛型（`WsChannelTable<P, A, C extends WsChannelCatalog = WsChannelCatalog>`），13 个 kind 名、各自参数与线上类型、投递上下文由频道表的 owner
  （runtime-management 的 `RealtimeChannelCatalog`）声明，`server.ts` 一字不改。
- **S18 的 WebSocket 退出门**：`platform/websocket` 不声明频道键、业务上下文类型与广播器 / 主题实例，不导出 reset 钩子；守卫钉住。

本 RFC 的验收面：

- **G1**：tasks-list 的键与实例不在 platform；同一应用内只有一个 tasks-list 主题，频道表与全部发布方拿到同一个，两个应用互不相通。
- **G2**：帧的内容、顺序（含投影器的列表帧先于任务帧、成员变更先等撤销）与同步投递语义不变；告警帧三处来源逐字节同 HEAD。
- **G3**：`platform/websocket` 满足 S18 退出门的 WebSocket 部分。

## 3. 非目标

- MCP（S18 第三步）；单例普查扩展（第四步）；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无（WebSocket 帧逐字节相同）。

## 6. 验收标准

- **AC-1**：`platform/websocket` 不声明任何频道键、业务上下文类型、主题 / 广播器实例与 reset 钩子，`registry.ts` 不出现业务 kind 名与业务线上类型；守卫钉住，负对照会红。
- **AC-2**：经真实装配，九处发布方的帧（连同投递上下文）与 HEAD 逐字节相同、顺序相同（投影器每个事件的 tasks-list 帧先于它的 task 帧；成员变更在
  等待的重新校验之后）；主题的订阅者在 `publish` 内同步收到（tasks-list 频道有逐帧门，套接字发送在门判定之后，与 HEAD 相同：不同类型的帧可能
  因门的异步而交错，同类帧保持顺序）；同一应用内频道表与全部发布方共用一个实例，两个应用互不相通。
- **AC-3**：RFC-653 事务效应门认得出全部 tasks-list 发布：真实程序探针在事务内调用 11 个发布入口（主题、通知端口的 alert / resolved、自动修复的
  `notices`、成员变更端口、`updateTaskMembers`、`deleteTask`、`recoverInterruptedTaskDeletes`、维护服务的 `onLifecycleDelta` 端口、会话转发、投影器），
  全部报 `ws-broadcast`（HEAD 上同类 9 个入口里 7 个可见：通知端口两个看不见）；经任务成员操作端口（`TaskMembershipOperationsPort.updateTaskMembers`）
  进入的成员变更链也报 `ws-broadcast`（成员通知端口登记为目标行，见 design §2）；真实语料上例外账本为空。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
