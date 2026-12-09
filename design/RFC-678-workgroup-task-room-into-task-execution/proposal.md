# RFC-678 工作组任务房并入 task-execution（RFC-294 S17 第 12 批之二）

- **状态**：Draft（2026-12-09）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17 第 12 批（工作组任务房，RFC-654 附录 A 的 G 行）；
  第 12 批之一是 [RFC-677](../RFC-677-workgroup-requeue-participant/proposal.md)（F 行）。

## 1. 背景（HEAD `8e7ceabf`，只读调研）

- RFC-294 design：resource-catalog「不拥有执行」，工作组的运行时归 task-execution（design.md:428、:515）。可工作组任务房（`/api/workgroup-tasks/*` 的房间读、发消息、交付、
  确认步骤、动态工作流确认 / 另存、改配置、取消指派，七个 MCP 工具）至今落在 resource-catalog：三份基础设施文件直接读写 task-execution 的四张表
  （`workgroup_task_state`、`workgroup_assignments`、`workgroup_messages`、`workgroup_member_cursors`），占 S17 模块账本 9 条（G）；task-execution 为它在 `public/commands`
  开了一个事务内参与者（`WorkgroupTaskRoomTaskParticipantInTx`），resource-catalog → task-execution 还有一条 required SPI 绑定（`workgroup-task-room-provider`）。
- 房间里只有一件事真属于 resource-catalog：改配置时按调用者的代理可见性校验成员引用（`visibleAgentRows` 读 `agents` / `resource_grants`）；动态工作流另存为工作流
  也走 resource-catalog 的工作流目录（已经是 bootstrap 交入的端口）。

## 2. 目标

- **房间整体并入 task-execution**：持久化与命令 / 查询（基础设施）、用例与合同（application）、房间投影、HTTP 路由与操作引用、MCP 工具，逐字迁入 task-execution 的
  对应层；装配经 task-execution 的 composition，bootstrap 一处调用。
- **resource-catalog 只留它自己的**：代理可见性校验移到 resource-catalog 的新基础设施文件，以事务内工厂经 composition 交出，由 bootstrap 交给房间（task-execution 声明端口）；
  动态工作流的另存与校验照旧由 resource-catalog 提供。
- **不变**：七个命令的事务（SERIALIZABLE、可重放、校验在写之前）、提交后的顺序（`factsChanged` → 帧 → 驱动 → 迟到的唤醒）、帧的内容与顺序、`correlationRef =
eventGroupId`、错误码与优先级（`acl-missing-refs` 先隐藏后缺失）、操作 id（`collaboration.*` 前缀不改）与路由元数据、MCP 工具的线上输出与在装配表里的次序。
- **账本**：模块 JSON 删 G 的 9 条（15 → 6）；第 12 批关闭（出 `OPEN_SUCCESSORS`、探针翻转）；S17 余 W4-E8 4 条与 S15 2 条。resource-catalog → task-execution 的
  required SPI 绑定随之退役；task-execution `public/commands` 撤回房间参与者类型。

## 3. 非目标

- 房间行为的任何修正（包括 `updateConfig` 不发 node.status{canceled} 帧、房间与 RFC-677 两处重排队写法不同）；S15；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无（路由路径、请求 / 应答、WebSocket 帧、MCP 工具与操作 id 全不变）。

## 6. 验收标准

- **AC-1**：resource-catalog 不再点名 task-execution 的四张房间表；房间的代码都在 task-execution（resource-catalog 只剩代理可见性校验与动态工作流两个端口实现）；模块账本 15 → 6，
  第 12 批出开放后继；required SPI 绑定退役；守卫钉住，负对照会红。
- **AC-2**：七个命令与两个查询在两个引擎上与 HEAD 逐项相同：应答、落库、提交后的帧（含顺序）、事实变更与驱动调用、错误码；HTTP 路由元数据与 MCP 线上输出与 HEAD 相同。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
