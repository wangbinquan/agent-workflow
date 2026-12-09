# RFC-671 技术设计：S18 第二步之二（tasks-list 频道与 platform/websocket 收尾）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `f47a2d09` 加 RFC-669 的模拟补丁（`scratchpad/rfc669-gate-sim.patch`）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；待设计门按模拟定稿）

1. **上下文类型与工厂**：三个受众上下文类型由频道表消费，只能声明在频道表能取的地方：runtime-management（与 RFC-668 的 observation 同理；
   `tests/architecture/rfc294Target.ts` 有 task-execution → runtime-management，没有 runtime-management → task-execution / collaboration）。
   tasks-list 主题的工厂放 runtime-management 或 task-execution（取 runtime-management 的公开类型），由设计门按依赖边与 RFC-653 可见性裁定。
2. **发布方**（都改为必填输入，不留单例回落）：
   - 生命周期投影器同时收 task 与 tasks-list 两个主题（RFC-669 已收 task）；
   - `deleteTask` 与删除恢复收 tasks-list（删除恢复多一个参数，三处参数锁随改）；
   - 告警：task-execution 一个构造（例如 `createTaskLifecycleAlertNotices(tasksList)`，带 `satisfies TaskLifecycleAlertNotices`），HTTP 诊断 / 修复、自动修复、
     会话的维护增量共用；
   - 任务成员变更：collaboration 的 `TaskMembershipRealtimeRevalidation` 扩为“撤销后再发成员变更”的端口（或新加窄端口），bootstrap 接到 tasks-list 主题；保持 RFC-244
     的先撤销后发顺序与 `rfc649:220-229` 的四参数锁；
   - 员工案例两类帧：数字员工模块包输入多 `tasksList`，受众计算原样留在 bootstrap（本步不挪）。
3. **platform**：删 tasks-list 的键、三个上下文类型、单例、`resetBroadcastersForTests`、`TypedBroadcaster.reset`；`registry.ts` 的 `ChannelParamsByKind` /
   `ChannelMessageByKind` 泛型化（频道目录类型参数），13 个 kind 名与业务线上类型移到 runtime-management 的频道目录；`server.ts` 不动。
4. **用例**：约 91 个文件删 `resetBroadcastersForTests` 的 import 与调用（机械）；`sharedPoolReset.ts` 与 `providerWebSocketScope.ts` 去掉重置；订阅 tasks-list 单例的
   用例改为订阅交入的或应用的主题；`rfc629` 的 `MUTABLE_SINGLETON_FILES` / `SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS` 去掉 `broadcaster.ts` 时 CI 分批会变，由设计门
   评估后显式裁定。
5. **退出门守卫**：新守卫钉 `platform/websocket` 无频道键 / 业务上下文类型 / 实例 / reset 钩子、`registry.ts` 无业务 kind 名与业务线上类型（字段名 `authority` 不算）。

## 1. 改动

由设计门按模拟列全。

## 2. 测试策略

新增 `tests/rfc671-…-boundary.test.ts`（文件名匹配守卫命名规则，登记 guard-manifest）：① platform 词汇（含退出门的全部判据与负对照）；② tasks-list 主题只构造一次、
九处发布方接线锚定；③ 经真实装配，九处发布方的帧与 HEAD 逐字节相同、顺序相同（golden 在 HEAD 上录），告警三处来源同一构造；组合好的应用的发布方发到
`opened.realtimeTopics.tasksList`；④ 负对照。RFC-653：真实程序探针在事务内调用各发布端口，全部可见。

## 3. 偏离与余项

- **偏离**：待设计门确认。
- **余项**：员工案例受众在 bootstrap 计算（数字员工模块的下一次演进）。

## 4. RFC-294 演进

- **本步承担**：S18 第二步之二，S18 退出门的 WebSocket 部分达成。
