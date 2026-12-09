# RFC-669 技术设计：S18 第二步之一（task 频道）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `7993f137`（调研时的工作树即该提交）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；待设计门按模拟定稿）

1. **owner**：task-execution 的 `infrastructure/realtimeTopics.ts` 声明 `createTaskRealtimeTopic()`（`RealtimeTopicFamily<TaskWsMessage>`，键
   `task:<taskId>`）与类型 `TaskRealtimeTopic`；R2 不许 application / domain / engine / public 取 `@/platform/websocket/`，其他 context 的
   infrastructure 直接用 platform 的 `RealtimeTopicFamily<TaskWsMessage>` 类型，不经 task-execution 的公开面。
2. **组合根**：`createRealtimeTopics()` 多一个 `task`；runtime-management 的 `RealtimeWebSocketTopics` 多 `task`，频道表的 task 频道
   `channelKeyOf: (p) => topics.task.keyOf(p.taskId)`。
3. **发布方**（都改为必填输入，不留单例回落）：
   - 生命周期投影器 `createTaskLifecycleWsProjector(projection, task)`（tasks-list 仍是单例，下一步改）；`providerRuntime.ts` 多一个实时输入；
   - 协作投影器 `createCollaborationWsProjector(projection, task)`，会话取 `application.realtimeTopics.task`；
   - 节点状态：每个应用一个 `createNodeStatusEvents(task)`，经运行参与者 / 驱动选项交到九个装配点，经 `TaskRunOwnerDependencies` 交到两个按次绑定的
     智能体运行族；端口方法名 `broadcastNodeStatus` 不变；
   - 协作：草稿发布方与追问事件收主题；删 `saveClarifyDraft` 的缺省回落（`draftEvents` 必填）；运行机制收主题；
   - 工作组房间的闭包取 `realtimeTopics.task`。
4. **platform**：删 `TASK_CHANNEL` 与 `taskBroadcaster`；`resetBroadcastersForTests` 只重置 tasks-list。
5. **用例**：自行装配投影器 / 协作装配 / 节点执行的辅助（`committedEventHarness`、`taskLifecycleCommittedEvents`、`workgroupTurns`、`nativeTaskAgentRun`
   等）收或返回主题；经组合好的应用观察帧的用例取 `opened.realtimeTopics.task`。
6. **RFC-653**：发布方持具体类；避免属性引用式绑定与第二端口跳转（`transactionEffects.ts:33-50` 的盲区）；夹具加 `RealtimeTopicFamily.publish` 的正对照。

## 1. 改动

由设计门按模拟列全。

## 2. 测试策略

新增 `tests/rfc669-…-boundary.test.ts`（文件名匹配守卫命名规则，登记 guard-manifest）：platform 不声明 task 的键与实例（负对照）；主题只构造一次、
每处发布方的接线锚定（含会话的协作投影器与两个运行族）；经真实装配，八处发布方的帧与 HEAD 逐字节相同、顺序相同（tasks-list 与 task 交错的
golden 以 `ws-broadcast-golden` 为准）；组合好的应用的发布方发到它交出的 `realtimeTopics.task`；RFC-653 正对照。

## 3. 偏离与余项

- **偏离**：待设计门确认。
- **余项**：tasks-list、`resetBroadcastersForTests`、`registry.ts` 泛型化（下一步）。

## 4. RFC-294 演进

- **本步承担**：S18 第二步之一。
