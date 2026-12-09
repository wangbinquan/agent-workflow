# RFC-669 技术设计：S18 第二步之一（task 频道）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `7993f137`（调研时的工作树即该提交）。

## 0. 本次裁定（按用户 2026-12-04 授权，设计门按模拟定稿）

1. **owner**：task-execution 的 `infrastructure/realtimeTopics.ts` 声明 `createTaskRealtimeTopic()`
   （`new RealtimeTopicFamily((taskId) => \`task:${taskId}\`)`，键与 HEAD 逐字相同）与类型 `TaskRealtimeTopic = RealtimeTopicFamily<TaskWsMessage>`，经
`modules/task-execution/composition.ts`转出，只有`bootstrap/realtimeTopics.ts`调用。R2 不许 application / domain / engine / public 取`@/platform/websocket/`（`tests/architecture/census.ts`的`FENCED_MODULE_LAYERS`/`LEGACY_TARGET_PREFIXES`）：task-execution 的 public 面不转出它；
collaboration、runtime-management 的 infrastructure / composition 直接写 platform 的 `RealtimeTopicFamily<TaskWsMessage>`（只取类型）。
2. **组合根**：`createRealtimeTopics()` 多 `task`；runtime-management 的 `RealtimeWebSocketTopics` 多 `readonly task: RealtimeTopicFamily<TaskWsMessage>`；
   频道表的 task 频道 `broadcaster: topics.task`、`channelKeyOf: (p) => topics.task.keyOf(p.taskId)`。`daemonApplication.ts` 把 `realtimeTopics.task` 交两处：
   任务执行模块包的 `realtime`（`composeDaemonTaskExecutionModules`）与 HTTP 装配的 `taskRealtime`（`composeProviderAppComposition`，与
   `repoImportRealtime` 同形）；会话的协作投影器取 `application.realtimeTopics.task`。应用句柄不加字段（`realtimeTopics` 已含 `task`）。
3. **发布方**（都改为必填输入，不留单例或缺省回落）：
   - 生命周期投影器：`createTaskLifecycleWsProjector(projection, realtime)`、`createDatabaseTaskLifecycleWsProjector(db, workflowName, realtime)`；
     tasks-list 帧仍发单例（下一步），每个事件的 tasks-list 帧仍先于它的 task 帧（语句顺序不变）。`TaskExecutionProviderRuntimeDependencies` 多顶层
     `realtime: TaskRealtimeTopic`，`providerRuntime.ts` 交给投影器与运行参与者（`runtime` 的 `Omit` 加 `'realtime'`）；模块包从 `input.realtime` 取。
   - 协作投影器：`createCollaborationWsProjector(projection, realtime)`，会话传 `application.realtimeTopics.task`。
   - 节点状态（`nodeStatusEvents.ts` 改写）：删模块级 `broadcastNodeStatus`，换成具体函数 `publishNodeStatus(realtime, taskId, nodeRunId, nodeId, status)`
     与端口工厂 `createNodeStatusEvents(realtime): NodeStatusEvents`（方法体调 `publishNodeStatus`，字面量带 `satisfies NodeStatusEvents`）。
     - 运行参与者（`TaskExecutionRuntimeParticipantsInput.realtime` 必填）在 `createTaskExecutionRuntimeParticipants` 里**每个应用构造一次**端口
       （`createNodeStatusEvents(input.realtime)`，全仓唯一调用）；每次驱动把 `realtime` 与 `nodeStatus` 都放进驱动选项（`RunTaskOptions` 可选、
       `BoundRunTaskOptions` 必填），并把 `nodeStatus` 放进交给 `taskRunBinding.bind(request, owners)` 的 owners。
     - 7 个文件 8 处节点执行端口包：`status: state.opts.nodeStatus`（`codeHostNodeExecution.ts` 的绑定类型 `Pick` 加 `'nodeStatus'`）。
     - 包装器状态发布与工作组引擎钩子本身就是端口：它们的实现不得再转调 `NodeStatusEvents` 端口——RFC-653 门不跨第二个端口
       （`transactionEffects.ts:20-24`，夹具 `n09-second-port`），设计门实测这样写会让门对这两条链失明（注入探针 9 → 7）。二者以具体函数发到驱动选项
       里的主题：`createWrapperStatusPublisher(state.opts.realtime)`、`publishNodeStatus(state.opts.realtime, taskId, …)`。这就是驱动选项同时带主题与端口的原因。
     - 两个智能体运行族：`TaskRunOwnerDependencies` 多 `readonly nodeStatus: NodeStatusEvents`（application 端口类型，R2 合规；`TaskRunFamilyBinding` 随之带上）；
       本地族经配置桥（`createLocalTaskRunConfigurationBridge`）→ `LocalTaskAgentRunFamilyBinding.nodeStatus` → `composeLocalTaskAgentRunFamily` →
       `LocalTaskAgentRunFamilyInput.nodeStatus`，`status: input.nodeStatus`；托管族 `openHostedTaskAgentRun` 的 `binding` 取 `'nodeStatus'`，
       `status: run.binding.nodeStatus`。部署选择本身不持有主题（见第 5 条）。
     - 端口方法名 `broadcastNodeStatus` 与 engine / application 里的调用文本不变（`rfc287-t1-*`、`rfc366`、`rfc182`、`rfc406`、`scheduler-*` 的文本锁不动）。
   - 协作：`createCollaborationClarifyDraftEventPublisher(realtime)`；模块级常量 `clarifyFollowupEvents` 改为工厂 `createClarifyFollowupEvents(realtime)`
     （字面量带 `satisfies ClarifyFollowupEvents`：HEAD 的 `Object.freeze` 字面量门看不见它实现了端口）；`composeCollaborationRouteOperations` 收 `realtime`；
     `saveClarifyDraft` 的 `draftEvents` 改必填并删缺省回落（无调用方受影响）；运行机制 `createCollaborationRuntimeMechanics(db, {…, realtime})`，
     `dismissOpenClarifyParksForAutonomous(db, participants, input, realtime)`。
   - 工作组房间：`daemonHttpComposition.ts` 的 `broadcast` 闭包发到 `input.taskRealtime.publish(taskId, { id: -1, ...event })`。
4. **platform**：删 `TASK_CHANNEL` 与 `taskBroadcaster`；`resetBroadcastersForTests` 只重置 tasks-list；文件头注释改写。
5. **生命周期**：每个守护进程应用一个 task 主题。生产上这些发布方只经 `composeDaemonApplication`（唯一调用方 `composeDaemonSession`，由
   `daemonStart.ts` 为初始会话与换 provider 的会话各调一次）装配：任务执行模块包、HTTP 装配、会话投影器三处取同一个 `realtimeTopics.task`。
   部署选择（`profile.selections`，含 `taskRunSelection`）在 `daemonStart.ts:337` 只构造一次、被两个会话共用，所以选择层的运行族**不能**在构造时持有
   主题，只能按次从驱动的 owners 拿端口（第 3 条）。维护 Worker、CLI 不装配这些发布方。与进程级单例相比的行为变化与 RFC-668 §0.7 同向：
   源应用冻结后、退场前（在途驱动、提交后泵的余量）发的 task 帧不再落到候选应用的订阅者。
6. **用例**：自行装配发布方的辅助收主题、缺省新建一份：`installCommittedEventProjectionHarness(db, realtime?)`、
   `installCommittedEventDeliveryHarness(db, realtime?)`、`installTaskLifecycleAfterCommitTestPump(db, { realtime? })`、`runWorkgroupTurns({ realtime? })`、
   `runTaskWithRealTestTopology({ realtime? })`、`composeTaskExecutionTestRuntime(db, { realtime? })`、`runNode({ realtime? })`、
   `bindNativeTaskAgentRunPurpose(opts, { status? })`；`tests/helpers/realtimeTopics.ts` 加 `testTaskRealtimeTopic` 与 `captureTaskFrames`。观察帧的用例把自己订阅的
   那一份交进去（每例新建，取代 `resetBroadcastersForTests`）；经组合好的应用观察的取 `opened.realtimeTopics.task`，经应用 HTTP 触发、靠投影 harness 投影的
   用例把应用那一份交给 harness。手搭驱动选项 / 执行状态（`as unknown as TaskMechanicsState`）的夹具要补 `nodeStatus`——tsgo 看不见，只在运行期红。
7. **RFC-653**：发布方持具体类（`RealtimeTopicFamily`），端口实现以方法字面量或具体函数调 `publish`；不出现“端口实现再调第二个端口”与属性引用式绑定；
   新写的端口字面量必须有上下文类型——`Object.freeze({ … })` 的裸字面量门绑不到端口（`transactionEffects.ts:658-666` 只认 `getContextualType`），
   所以 `createNodeStatusEvents` 写 `Object.freeze({ … } satisfies NodeStatusEvents)`、`createClarifyFollowupEvents` 写 `satisfies ClarifyFollowupEvents`
   （设计门实测：去掉前者，“节点状态端口”“运行目的的 status”两个探针一起失明；HEAD 的追问事件常量正是因此一直在门外）。
   夹具 platform 加 `RealtimeTopicFamily`，正对照 p26、p27，`resolvedTargets['TypedBroadcaster.broadcast']` 13 → 14；`transactionEffects.ts` 不改。

## 1. 改动（设计门模拟：96 个文件 = 36 个生产文件 + 58 个用例文件 + 2 个账本）

| 范围                | 文件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| platform            | `platform/websocket/broadcaster.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 新文件（1）         | `modules/task-execution/infrastructure/realtimeTopics.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| owner 转出 / 频道表 | `modules/task-execution/composition.ts`；`modules/runtime-management/infrastructure/{realtimeTopics,realtimeWebSocketChannels}.ts`                                                                                                                                                                                                                                                                                                                                                                                        |
| task-execution      | `infrastructure/{taskLifecycleWsProjector,taskLifecycleWsProjection,nodeStatusEvents,taskExecutionRuntimeParticipants,local/taskAgentRunFamily,crewstation/taskAgentRunScope}.ts`；`application/ports/taskRunSelection.ts`；`composition/{providerRuntime,taskEngineRuntimeOptions,localTaskRunSelection,localTaskAgentRunFamily,wrapperRuntime,nodeExecution,agentNodeExecution,childCallNodeExecution,codeHostNodeExecution,humanGateNodeExecution,nodeBranchActivation,scriptNodeExecution,virtualIoNodeExecution}.ts` |
| collaboration       | `infrastructure/{collaborationCommittedEventWsProjector,collaborationClarifyDraftEventPublisher,clarifyRounds,collaborationWorkgroupClarify,collaborationRuntimeMechanics}.ts`；`composition/collaborationRouteOperations.ts`                                                                                                                                                                                                                                                                                             |
| bootstrap           | `realtimeTopics.ts`、`daemonApplication.ts`、`daemonSession.ts`、`daemonHttpComposition.ts`、`daemonModules/taskExecution.ts`                                                                                                                                                                                                                                                                                                                                                                                             |
| 用例                | 见 §2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 账本                | `architecture/guard-manifest.json`（新守卫一条；`rfc668` 一条的 `lines`）、`architecture/commons-manifest.json`（`ws-channel-registry` 的 `claimAudit`）                                                                                                                                                                                                                                                                                                                                                                  |

## 2. 测试策略

新增 `tests/rfc669-task-topic-owner-instance-boundary.test.ts`（名字匹配 `GUARD_FILE_NAME_PATTERN`，登记 guard-manifest：`ast`、`corpusScanner`、
`minCorpusFiles: 3000`、`negativeFixture`）：

- ① `platform/websocket` 六个文件（语料见证）：不声明 `TASK_CHANNEL` / `taskBroadcaster`，值位置不出现 `task:` 键或模板，模块级 `new` 只剩
  `tasksListBroadcaster`；
- ② 全 `src`（≥ 3000 个文件）：带 `task:` 模板的 `new RealtimeTopicFamily` 恰一处、在 owner 文件；`createTaskRealtimeTopic()` 恰一处、在
  `bootstrap/realtimeTopics.ts`；`daemonApplication.ts` 读 `realtimeTopics.task` 恰两次（模块包的 `realtime:`、HTTP 装配的 `taskRealtime:`）；会话投影器
  第二参是 `application.realtimeTopics.task`；其下 30 处接线锚定（模块包 → 提供者运行时 / 运行机制；HTTP → 路由操作 / 房间（接收者 `input.taskRealtime`）；
  提供者运行时 → 生命周期投影器 / 运行参与者；参与者 → 端口 / 驱动选项 / owners；8 处端口包、包装器发布、工作组钩子；两族的桥与 `status`；草稿 / 追问 / 撤销）；
  `createNodeStatusEvents`、`publishNodeStatus`、`createWrapperStatusPublisher`、`createCollaborationWsProjector`、两个协作事件工厂只出现在锚定文件；HEAD 的
  `{ broadcastNodeStatus }` 绑定形态不得复现；节点状态端口与追问事件的字面量带 `satisfies <端口>`；构造计数认得出别名导入（`import { RealtimeTopicFamily as X }`）；
- ③ 帧（HEAD 金样由设计门在 `7993f137` 上经单例录制）：经 `createRealtimeTopics()`，生命周期投影器 5 个事件的 tasks-list / task 交错时间线 11 帧逐字节
  相同；经真实频道表与假连接，协作投影器、节点状态端口、包装器发布、工作组钩子、草稿与追问事件 7 帧逐字节相同、各在 `publish` 返回前送达；本地与托管
  两族（由生产的选择函数构造、按次绑定）给运行的 `status` 就是 owners 的端口；两套主题互不相通；双引擎上自治撤销 2 帧（运行 id 归一）相同；双引擎组合好的
  应用：生命周期投影器发到 `opened.realtimeTopics.task` 而另一套收不到，工作组房间经 HTTP 发的帧（消息 id 归一）相同；
- ④ 负对照：伪造的键 / 实例、owner 外第二处构造、构造两次、HTTP / 会话 / 参与者 / 端口包 / 托管族接新建主题或 HEAD 形态，各报一条。

RFC-653：见 §0 第 7 条；真实语料上 `rfc629-shared-program-guards` 的 RFC-653 一例通过（例外账本为空、各行下限 ≥ 1；`TypedBroadcaster.broadcast`
命中 27 → 15，scopes 610、entries 162、forwarders 67、unresolved 25 不变）。

随改的用例与锁（设计门按 tsgo 与运行结果列全；45 个用例文件 + 12 个辅助）：

- **辅助（12）**：`committedEventHarness`、`taskLifecycleCommittedEvents`、`workgroupTurns`、`nativeTaskAgentRun`、`runner`、`taskExecutionTestTopology`、
  `eachProviderTaskExecution`、`repairEngine`、`daemonTaskExecutionBundle`、`productionPerformanceApplication`、`providerHttpComposition`、`realtimeTopics`；
- **订阅原单例、改为订阅交入的或应用的主题（24）**：`clarify-service`、`clarify-baseline-service`、`clarify-baseline-rest-ws`、`cross-clarify-service`、
  `ws-clarify`、`rfc128-p5-d-autodispatch`、`rfc333-human-gate-open-fault-baseline`、`rfc161-defer-full-seal-broadcast`（应用的主题交给 harness）、
  `rfc326-review-decision-batch`、`rfc326-review-decision-transaction`、`reviews-comment-patch`、`review-cancel-concurrency`、`ws-broadcast-golden`、
  `rfc359-w8-task-route-capability-parity`、`rfc164-workgroup-engine`、`rfc164-workgroup-room`（应用的主题）、`rfc181-autonomous-hardening`、
  `rfc372-async-followup`、`rfc461-application-ws-push-through-ports`（②改为“端口包接交入的端口（toBe）、端口在交入主题上发原字面量”）、
  `runner-inject-snapshot-eager-write`、`runner-parent-stdout-broadcast`、`scheduler-audit-s07-s28-wrapper-consumed-status`、`ws.test.ts`（投影器发到
  监听器的 `topics.task`）、`rfc152-ws-channel-registry`（键锁改取主题的 `keyOf`）；其中 11 个不再调 `resetBroadcastersForTests`（102 → 91 个文件）；
- **只为编译（16）**：`rfc359-w7-collaboration-mechanics-conformance`（24 处）、`rfc349-collaboration-runtime-mechanics`、`rfc359-w8-runtime-participants-conformance`、
  `rfc370-m2-review-artifacts`、`rfc370-port-artifact-bindings`、`rfc370-review-explicit-execution-context`、`rfc370-task-workspace-read-queries`、
  `rfc359-w12-collaboration-composition`、`rfc359-w7-collaboration-route-conformance`、`rfc370-task-agent-family`、`rfc370-task-agent-family-drive`、
  `rfc370-task-agent-selected`、`rfc370-m2-task-startup-inventory`、`rfc403-port-bindings`、`rfc417-port-bindings`、`rfc284-t20-child-inheritance`
  （`Record<keyof RunTaskOptions>` 与 dropped 快照各加 `realtime`、`nodeStatus`）；
- **只在运行期才红（5）**：`rfc370-isolation-workspace-bindings`、`rfc395-a3-sites-a`（手搭驱动选项缺 `nodeStatus`，扇出分片 ping `pending` 时 TypeError）、
  `rfc349-collaboration-route-operations`（`createCollaborationClarifyDraftEventPublisher()` 与 `taskBroadcaster.broadcast(TASK_CHANNEL(...))` 两条原文锁）、
  `rfc668-realtime-topics-owner-instances-boundary`（②的构造集与 `WIRED` 加 task；① 的棘轮 `STEP_TWO_SINGLETONS` 收成 `['tasksListBroadcaster']`、负对照随之报
  `taskBroadcaster`）、`architecture/rfc653-transaction-effects`（p26、p27）；
- **核实不需要改**：`rfc331:329-339`（投影器仍取 `@/platform/websocket/broadcaster`：tasks-list）、`rfc649`（`composeTaskMembershipOperations` 四个实参，下一步）、
  `rfc629` 的 `MUTABLE_SINGLETON_FILES` / `SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS`（`broadcaster.ts` 仍持 tasks-list 单例）、`rfc152-ws-task-channel`
  （只用 reset 与测试频道表）、`saveClarifyDraft` 的三个直调用例、`rfc341` / `rfc128` / `rfc349` / `rfc461` 里对 `taskBroadcaster` 的“不得出现”锁。

## 3. 偏离与余项

- **偏离**：无绕过 kernel、无新 facade、无新跨 context 值依赖。两处保留形状：驱动选项同时带主题与端口（包装器发布与工作组钩子需要具体发布，见 §0 第 3 条）；
  其他 context 以 platform 类型 `RealtimeTopicFamily<TaskWsMessage>` 声明入参（task-execution 的 public 面不能转出 platform 类型）。
- **余项**：tasks-list 频道、`resetBroadcastersForTests`、`registry.ts` 泛型化（下一步）；`commons-debt.json` 中指向 `realtimeWebSocketChannels.ts` 的行号锚点会漂移
  （不受校验，按内容改指）。

## 4. RFC-294 演进

- **本步承担**：S18 第二步之一——`platform/websocket` 不再声明 task 频道的键与实例；节点状态不再是模块级函数，部署选择层的运行族按次拿驱动应用的端口。
- **架构报告**：59 个门计数与 HEAD 逐项相同；生产文件 4525 → 4526（后端 3598 → 3599）；跨 context 引用清单里 collaboration / runtime-management /
  task-execution 对 `@/platform/websocket/broadcaster` 的 14 条值边删去，新增 7 条：5 条类型边、owner 文件 1 条值边、`bootstrap/realtimeTopics.ts` → task-execution
  `composition` 1 条值边（与 RFC-668 其余 owner 同形；实现门按报表核对后订正）；`depcheck` 4924 个模块、0 违规。

## 5. 设计门记录

派生只读 subagent（只审功能）在临时副本里按本设计完整改写（96 个文件），跑了 tsgo、eslint `--max-warnings 0`、oxlint（promises）、prettier、depcheck、
前后两份架构报告；SQLite 后端全量（3332 个文件，两块：27,997 例通过、144 例跳过、5 例红——4 例是只在运行期才红的 `rfc395-a3-sites-a`，补夹具后复跑通过；
1 例是临时副本没有 git 历史的 `rfc321-repository-publication-ratchet`，HEAD 副本上同样红）、`tests/architecture/` 150 个文件加两个守卫（1,548 例）、改动的 46 个用例文件终态复跑、PostgreSQL 17.12（一次性 tmpfs 容器，已删）上 36 个改动的
双引擎文件（403 例）；在 HEAD 上经单例录制、在模拟上经真实装配逐字节对拍 21 帧（另 4 帧经组合好的应用复核）；RFC-653 注入九个发布端口的探针：
HEAD 8/9、模拟 9/9、第二端口变体 7/9、去掉 `satisfies` 7/9；对新守卫做 21 个源码变异，全部转红。

- **应修 1**：§0 第 3 条只写“经驱动选项交到九个装配点”，没写包装器发布与工作组钩子怎么发：二者本身是端口，转调节点状态端口会落进 RFC-653 的第二端口
  盲区（实测注入探针 9 → 7）。采纳：驱动选项同时带主题与端口，二者以 `publishNodeStatus` 直发（§0 第 3 条）。
- **应修 2**：调研把 `saveClarifyDraft` 的缺省回落记成有三个用例走到；实际无调用方。采纳：proposal §1 订正，删回落零用例改动。
- **应修 3**：缺生命周期一条；部署选择被初始会话与换 provider 的会话共用，运行族必须按次从 owners 拿端口。采纳：§0 第 5 条。
- **应修 4**：随改用例与锁未列；`rfc668` 守卫、`rfc284-t20` 继承登记、`rfc461`、`rfc349` 原文锁、两个只在运行期才红的夹具要改。采纳：§2 清单。
- **应修 5**：新写的端口工厂若照仓里常见写法 `return Object.freeze({ method() {…} })`，RFC-653 门绑不到端口；节点状态端口一旦这样写，十处
  `status.broadcastNodeStatus` 的事务内调用全部失明（HEAD 的 `{ broadcastNodeStatus }` 引用绑定门看得见）。采纳：§0 第 7 条要求 `satisfies`，守卫锚定。
- **小项**：计数措辞（7 个文件 8 处端口包 + 包装器 + 钩子 + 两族 = 11 个文件 12 处）；追问事件顺手补 `satisfies`（HEAD 的盲区）；`commons-manifest` 文字；
  守卫的房间锚点认接收者、构造计数认别名导入（`rfc668` 守卫同样只认字面名 `RealtimeTopicFamily`，可一并补）。

## 6. 集中验证（2026-12-08）

- 候选 = 设计门的模拟补丁原样套用在 `f47a2d09`（RFC-670 之后，无冲突），只另刷新了 guard-manifest 的行数。
- 静态：tsgo 0 错；改动文件 eslint `--max-warnings 0`、prettier 通过；`bun run lint:promises` 通过；`bun run depcheck` 4,933 个模块、0 条违规。
- 后端全量（SQLite，`--isolate`，四块加两个重文件）：3,327 个用例文件、28,026 例通过、0 失败。
- 双引擎（SQLite + PostgreSQL 17.12，一次性容器，已删）：改动的 36 个双引擎用例文件，746 例通过。

## 7. 实现门（2026-12-08）

派生只读 subagent（只审功能），结论：通过，无阻断；应修 1 条（守卫强度）、小项 3 条，均已处理。

- **应修 1**：守卫的运行族用例只把每个部署选择绑定一次，选择若缓存首次驱动的端口（例如 `crewstationTaskRunSelection.ts` 里 `nodeStatus: (first ??= …)`）守卫照样绿，
  而换 provider 后托管运行会发到退场应用的主题（§0 第 5 条说的正是这一危险）。已改：同一个选择由两个应用（两套主题）各绑一次、各驱动一次，断言每次运行的 `status`
  就是该次驱动的端口，并核对经第二个应用的运行发的帧只到它自己的主题。本地与托管两族的缓存变异现在都红。生产代码本就按次读取 `binding.nodeStatus`，无需改。
- **小项**：守卫头注释“nine node-execution ports”订正为 7 个文件 8 处；§4 的边计数按报表订正；`rfc668` 守卫只认字面类名（非本步引入，§5 已列为可选，留待下一步）。
- 其余结论：帧（直接对拍、广播器层录制 45 个用例文件、真实守护进程一次工作组任务）与 HEAD 逐字节相同、顺序相同；每个工厂只在一处调用、无回落，两个应用互不相通；
  RFC-653 真实语料计数与 HEAD 相同，事务内九处调用探针候选全部可见（HEAD 8 个），去掉 `satisfies` 即降到 7 个且守卫红；tasks-list 单例与 reset 行为不变，
  `rfc668` 守卫更严；23 种变异 21 种变红（余下两种即应修 1，已补）。
