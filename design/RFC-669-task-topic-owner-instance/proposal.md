# RFC-669 task 频道改为组合根构造的主题、节点状态经实例下发（RFC-294 S18 第二步之一）

- **状态**：In Progress（2026-12-08：设计门已过、按其定稿；集中验证与实现门已过，等 exact SHA 的 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S18；前一步 [RFC-668](../RFC-668-realtime-topics-owner-instances/proposal.md)。

## 1. 背景（HEAD `7993f137`，只读调研）

RFC-668 之后 `platform/websocket/broadcaster.ts` 只剩 task 与 tasks-list 两个模块级单例、它们的键与三个任务受众类型、`resetBroadcastersForTests`。
task 频道（`task:<taskId>`）的生产发布方有八处，都直接或经端口取单例：

- 任务生命周期投影器（`taskLifecycleWsProjector.ts`，每个应用一个，会话的已提交事件分发器与提交后泵共用）；
- 协作已提交事件投影器（`collaborationCommittedEventWsProjector.ts`，每个会话在 `daemonSession.ts` 构造）；
- 节点状态：`nodeStatusEvents.ts:15-28` 的模块级函数 `broadcastNodeStatus`。它作为 `NodeStatusEvents` 端口接在 7 个文件 8 处节点执行端口包
  （`agentNodeExecution.ts:298`、`childCallNodeExecution.ts:213`、`codeHostNodeExecution.ts:151`、`humanGateNodeExecution.ts:89`、
  `nodeBranchActivation.ts:41`、`scriptNodeExecution.ts:166`、`virtualIoNodeExecution.ts:25,53`）与两个智能体运行族（`local/taskAgentRunFamily.ts:201`、
  `crewstation/taskAgentRunScope.ts:157`；这两族由部署选择在应用之外构造，`taskRunBinding.bind(request, owners)` 按次绑定），另有两处以别的端口
  转发它：包装器状态发布（`wrapperRuntime.ts:47-53`，`WrapperStatusPublisherPort`）与工作组引擎钩子（`nodeExecution.ts:137-138`，
  `WorkgroupTurnHostOperations.broadcastNodeStatus`）。合计 11 个文件 12 处。
- 协作的反问草稿发布方（`collaborationClarifyDraftEventPublisher.ts:6-21`）、反问追问事件（同文件 `:24-34` 的模块级常量）、`saveClarifyDraft` 的
  缺省回落（`clarifyRounds.ts:549-558`；**没有调用方走到它**：生产经 `createCollaborationRouteOperations` 必填的 `clarifyDraftEvents` 交入，直调它的三个
  用例 `rfc372-light-clarify`、`rfc395-a4-clarify-journeys`、`rfc490-mindmap-followup-targets` 都交了空操作 `draftEvents`）、工作组反问撤销
  （`collaborationWorkgroupClarify.ts:197-213`，经运行机制）；
- 工作组房间（bootstrap 的闭包）。

## 2. 目标

S18 第二步按频道拆成两个 RFC（调研结论：频道声明只有一个广播器槽，按发布方类型拆会让一部分发布方落到没人订阅的单例上）：

- **RFC-669（本 RFC）**：task 频道。键与主题工厂归 task-execution，实例由 `bootstrap/realtimeTopics.ts` 每个守护进程应用构造一次，交给频道表与上面八处
  发布方（含按次驱动的两个智能体运行族）；`TASK_CHANNEL` 与 `taskBroadcaster` 从 platform 删掉，`resetBroadcastersForTests` 只剩 tasks-list。
- 下一步（另立）：tasks-list 频道（九处发布方、三份重复的告警帧合一）、删掉剩下的单例与 `resetBroadcastersForTests`、`registry.ts` 的按 kind 映射泛型化、S18 退出门守卫。

本 RFC 的验收面：

- **G1**：task 频道的键与实例不在 platform；同一守护进程应用内只有一个 task 主题，频道表与全部发布方拿到同一个，两个应用互不相通。
  部署选择（standalone / CrewStation）在进程里只构造一次、被初始会话与换 provider 后的会话共用（`daemonStart.ts:337` 的 `sessionInput`），
  所以选择层的两个运行族不持有主题，每次驱动从 owners 拿驱动它的那个应用的端口。
- **G2**：帧的内容、顺序（含 tasks-list 与 task 的交错顺序）与同步投递语义不变。

## 3. 非目标

- tasks-list 频道与 `resetBroadcastersForTests` 的删除、`registry.ts` 泛型化（下一步）；MCP（S18 第三步）；单例普查（第四步）；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无（WebSocket 帧逐字节相同）。

## 6. 验收标准

- **AC-1**：`platform/websocket` 不再声明 task 的键与实例；守卫钉住，负对照会红。
- **AC-2**：经真实主题集合（与真实频道表），八处发布方发出的帧与 HEAD 逐字节相同、顺序相同（生命周期投影器每个事件的 tasks-list 帧仍先于
  它的 task 帧）；task 频道无逐帧门，帧在 `publish` 返回前送达；两个智能体运行族给每次运行的 `status` 就是该次驱动 owners 交入的端口；同一应用内
  频道表与全部发布方共用一个实例，组合好的应用的生命周期投影器与工作组房间发到它交出的 `realtimeTopics.task`，两个应用互不相通。
- **AC-3**：RFC-653 事务效应门认得出经主题族的发布：夹具加 p26（事务内直接 `family.publish`）、p27（节点状态端口 → 具体函数 → `family.publish`）
  两个正对照；真实语料上例外账本仍为空；在真实程序里注入“事务内调用九个发布端口”的探针，模拟上 9 个全部报 `ws-broadcast`（HEAD 为 8 个：
  反问追问事件的 `Object.freeze` 字面量门看不见，本步改用 `satisfies` 补上）。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
