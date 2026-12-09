# RFC-668 实时频道改为组合根构造的实例、频道词汇归 owner（RFC-294 S18 第一步）

- **状态**：In Progress（2026-12-08：设计门已过、按其定稿；集中验证与实现门已过，等 exact SHA 的 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S18（来由 review-2026-12-06 F28 / F29 / R20；RFC-644、RFC-650 design §5 记为余项）。

## 1. 背景（HEAD `9a5c59bb`，只读调研）

- `platform/websocket/broadcaster.ts` 是机制（`TypedBroadcaster`），却同时声明 13 个业务频道键、11 个业务受众 / 上下文类型、13 个模块级广播器实例与 `resetBroadcastersForTests`；
  `registry.ts` 以 13 种 kind 的三张映射表写着业务消息类型。生产上 26 个文件取它（4 个 bootstrap、20 个发布方、runtime-management 的频道表），用例 136 个文件取它、109 个文件调 reset。
- WS 服务端不认识广播器：频道声明带 `broadcaster` 与 `channelKeyOf`，频道表由 runtime-management 的 `buildRealtimeWebSocketChannels` 直接取单例拼成。组合根已有先例：
  `createWebSocketConnections()`（RFC-649）在 `daemonApplication.ts` 构造一次再交出端口。
- 已提交事件的两个投影器（任务生命周期、协作）与节点状态推送直接调单例。

## 2. 目标

S18 按调研拆成四步（本 RFC 为第一步）：

- **RFC-668（本 RFC）**：`platform/websocket` 只留机制——内部的键控扇出（`TypedBroadcaster`，不再导出、不再登记进模块级集合）与两种主题
  （`RealtimeTopic(key)`：固定键；`RealtimeTopicFamily(keyOf)`：按成员分键，用于 `repo-import:<batchId>`，第二步的 `task:<taskId>` 也用它）；
  除 task / tasks-list 外的 11 个频道的键与上下文类型归 owner，实例由组合根每个守护进程应用构造一次，交给 owner 的发布方与频道表。
  owner 划分如下（键与 HEAD 逐字相同）：

  | 频道                | 键                      | owner（键与主题工厂所在） | 上下文类型                                         | 发布方（取实例的入口）                                                   |
  | ------------------- | ----------------------- | ------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------ |
  | authority           | `authority`             | runtime-management        | —                                                  | 无（静默频道，帧由 `connections.ts` 直发）                               |
  | presence            | `presence`              | runtime-management        | —                                                  | bootstrap `daemonApplication.ts:432-441` 的 `presenceProjection.publish` |
  | observation         | `observation`           | runtime-management        | `ObservationJobWatchersContext`（随频道表声明）    | bootstrap `daemonSession.ts:941` 的 `relayObservationFrames`             |
  | workflows           | `workflows`             | resource-catalog          | `WorkflowsBroadcastContext`（`public/types`）      | 工作流目录（变更事件、ACL 更新）与内建工作流目录                         |
  | workgroups          | `workgroups`            | resource-catalog          | `WorkgroupsBroadcastContext`（`public/types`）     | 工作组目录（`createWorkgroupEvents`、ACL 更新）                          |
  | mcp-runtime-tests   | `mcp-runtime-tests`     | resource-catalog          | `McpRuntimeTestBroadcastContext`（`public/types`） | MCP 诊断两族效果（local / CrewStation）                                  |
  | memories            | `memories`              | memory                    | —                                                  | 记忆目录与蒸馏工作存储                                                   |
  | memory-distill-jobs | `memory-distill-jobs`   | memory                    | —                                                  | 蒸馏工作存储                                                             |
  | scheduled-tasks     | `scheduled-tasks`       | integration               | —                                                  | 定时任务运行时的 `notifications.notify`                                  |
  | intent-sessions     | `intent-sessions`       | intent                    | —                                                  | `createIntentSessionWsPublisher`                                         |
  | repo-import         | `repo-import:<batchId>` | source-control            | —                                                  | 缓存仓库操作的批量导入进度                                               |

- 第二步（另立）：task 与 tasks-list（两个投影器、节点状态、三处重复的告警帧合一），删掉剩余单例与 `resetBroadcastersForTests`。
- 第三步（另立）：MCP 工具表与操作绑定改由 owner 贡献、bootstrap 汇总。
- 第四步（另立，只改测试）：单例普查补认 const 持有、被外部改写的模块级实例与改名的 reset 钩子。

本 RFC 的验收面：

- **G1**：上述 11 个频道的键、上下文类型与实例都不在 `platform/websocket`（`registry.ts` 也不再读任何业务上下文类型）；同一守护进程应用内每个频道
  只有一个主题实例，频道表与发布方拿到同一个，两个应用的主题互不相通。`registry.ts` 的 `ChannelParamsByKind` / `ChannelMessageByKind`
  （13 个 kind 名与 `@agent-workflow/shared` 的线上消息类型）本步不动，随第二步泛型化。
- **G2**：帧的内容、顺序与同步投递语义不变；订阅、受众过滤与撤销行为不变。
- **G3**：RFC-294 plan S18 的退出门订正：“platform 不导出 reset 钩子”只针对 `platform/{mcp,websocket}`，其余 platform 的 reset 钩子须是登记的注册表或已入账的例外。

## 3. 非目标

- task / tasks-list 两个频道（第二步）；MCP（第三步）；单例普查（第四步）；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。开发者可见：`resetBroadcastersForTests` 只覆盖 task / tasks-list；在应用之外自行装配发布方（目录、工作存储、定时任务运行时、MCP 诊断、
缓存仓库操作）的用例要交入主题（夹具缺省新建一份，观察帧的用例传自己的或应用的那一份）。

## 5. 用户可见变化

无（WebSocket 帧逐字节相同）。

## 6. 验收标准

- **AC-1**：`platform/websocket` 不再声明这 11 个频道的键、上下文类型与实例，模块级实例只剩第二步的两个；新守卫钉住，负对照会红。
- **AC-2**：经真实主题集合与真实频道表，owner 的真实发布方发出的帧（连同旁路上下文）与 HEAD 逐字节相同、顺序相同（设计门已在 HEAD 与模拟上
  对拍 20 帧）；无逐帧门的频道仍在 `publish` 调用内同步送达；组合好的应用的发布方发到它交出的 `realtimeTopics`；两个应用的主题互不相通。
- **AC-3**：RFC-653 事务效应门仍认得出经主题的发布（直接调用、端口之后、装配内闭包三种形态各一个正对照），真实语料上例外账本仍为空。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
