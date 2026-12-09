# RFC-671 tasks-list 频道改为组合根构造的主题、platform/websocket 去尽业务词汇（RFC-294 S18 第二步之二）

- **状态**：Draft（2026-12-08）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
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

## 2. 目标

- **tasks-list 主题**：实例由 `bootstrap/realtimeTopics.ts` 每个守护进程应用构造一次，交给频道表与九处发布方；三份告警帧合成 task-execution 的一个构造
  （诊断 / 修复、自动修复、维护增量共用）；collaboration 经自己的端口发成员变更（bootstrap 接线），员工案例帧经模块包输入取主题。
- **platform 去尽业务词汇**：删 tasks-list 的键、上下文类型、单例、`resetBroadcastersForTests` 与 `TypedBroadcaster.reset`；`registry.ts` 的按 kind 映射泛型化，
  kind 名与业务线上类型归频道表的 owner（runtime-management），`server.ts` 不动。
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
- **AC-2**：经真实装配，九处发布方的帧与 HEAD 逐字节相同、顺序相同，无逐帧门时在 `publish` 内同步送达；同一应用内频道表与全部发布方共用一个实例。
- **AC-3**：RFC-653 事务效应门仍认得出全部 tasks-list 发布（端口字面量带上下文类型、无第二端口跳转），真实语料上例外账本为空。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
