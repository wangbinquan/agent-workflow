# RFC-679 工作组任务房的用例归位 application（RFC-294 S15 第三批）

- **状态**：Done（2026-12-09，`30dc70f3`）。exact SHA `30dc70f3` 的主 CI run 48446300967 一次全绿（29 成功、3 跳过）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）第三批；承接
  [RFC-678](../RFC-678-workgroup-task-room-into-task-execution/proposal.md) design §3 偏离 1（C10），RFC-678 收口时已把这一项写进 S15 的范围清单。

## 1. 背景（HEAD `0f5f7719`，只读调研）

- RFC-678 把工作组任务房逐字迁入 task-execution（逐字才能对 HEAD 黄金逐项比），七个命令与三个查询因此整段落在 `infrastructure/`：
  `workgroupTaskRoomCommands.ts`（932 行）与 `workgroupTaskRoomQueries.ts`（210 行）里，用例编排（输入校验、终态 / 闸门 / 状态判定、提及解析、
  配置补丁与名单规则、轮次计数、id 与时钟、提交后的事实变更 → 帧 → 驱动、遣散人类成员后的补跑）与持久化语句（drizzle 的查询、插入与 CAS）交织在同一个函数里；
  `workgroupTaskRoom.ts`（370 行）同时放着纯规则（五个 zod 模式、`parseConfig`、`mentions` 等）、事务内加载与语句助手、事务运行器。
  这违反 RFC-294 proposal C10 / design §3 规则 10（编排在 application，基础设施只留端口实现）。
- S15 前两批（[RFC-674](../RFC-674-task-membership-use-cases-application/proposal.md) 任务成员、[RFC-675](../RFC-675-task-repair-use-cases-application/proposal.md)
  任务修复）的做法：用例进 application、规则进 domain、本域表的读写留在 infrastructure 的端口实现。房间与它们不同：房间的决定依赖事务内的先读后判
  （读状态、指派、消息之后再决定写什么、写不写），四个外部端口（TaskExecution 参与者、代理可见性、在岗用户、可恢复性预检）夹在语句之间调用，分支决定哪些
  语句执行。事务体既不能整段作为一个存储方法下沉（RFC-674 的形状，编排仍在 infrastructure），也不能把读提到事务外（改变事务边界与 PostgreSQL 的整段重放）。

## 2. 目标

- **用例进 application**：七个命令与三个查询，连同提交后的编排（`factsChanged`、帧、`drive`、遣散后的立即补跑与 2.5 s 迟到补跑、日志），进
  `task-execution/application/workgroup/`；事务内的加载（`loadVisibleTask`）、轮次（`messageRound`）、事件身份（`identity`）、文档包装与提交体解析随用例进 application。
- **规则进 domain**：五个 zod 模式、`parseConfig`、`isResumable`、`firstLine`、`mentions`、`mentionIds`、遣散重排队的分片键 → 指派 id 推导与重排队的去向
  （目标状态、是否清空指派人）进 `domain/workgroup/`（纯函数）。
- **基础设施只留端口实现**：`infrastructure/workgroupTaskRoom.ts` 保留事务运行器（唯一的 `withTaskExecutionSerializable` 调用），并实现新的**事务内房间会话**端口——
  每个方法就是 HEAD 的一条语句（逐字）：读状态、读 / 写指派与消息、闸门与动态工作流状态的写、CAS 转移、加入游标、重排队，以及绑定在本事务上的代理可见性校验。
- **不变**：每个操作的事务个数与边界；事务内的语句（SQL、绑定值、次序）；外部端口调用的位置；`now()` 与 `nextId()` 的次数与位置；错误码、错误优先级与
  构造点；提交后的事实变更 → 帧 → 驱动顺序；帧与回执内容；组合函数 `composeWorkgroupTaskRoom` 的签名与 bootstrap 的装配。

## 3. 非目标

- 房间行为的任何修正。
- 把用例里内联的决策块（改名单时的状态 × 模式矩阵、动态工作流的下一状态、配置补丁的变更说明）再抽成 domain 函数：它们与语句和抛错交织，抽取改变错误优先级
  与语句次序的风险大于收益，留在 application 的用例里（design §3）。
- S15 的其他条目（评审、提问、澄清、任务路由操作）；S17 的余项；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无（路由、请求 / 应答、WebSocket 帧、MCP 工具与操作 id、错误码全不变）。

## 6. 验收标准

- **AC-1 落位**：`infrastructure/workgroupTaskRoomCommands.ts`、`workgroupTaskRoomQueries.ts` 与 `workgroupTaskSubmission.ts` 删除，原位置不留转出（S15 退出门）；
  十个用例的入口在 `application/workgroup/`；`infrastructure/workgroupTaskRoom.ts` 只剩运行器、会话实现与（私有的）状态行解析，以及组合入参
  `WorkgroupTaskRoomDependencies` 与参与者工厂两个类型；它不抛业务错误、不决定写什么（重排队的去向也由 domain 给出）。
- **AC-2 分层**：新的 application 文件不 import infrastructure / composition / inbound、`drizzle-orm`、`hono` 与持久化表面（`sessionTables`、schema、`PersistenceTables`
  行类型）；domain 文件不做 IO、不 async、不读时钟、不 import `@/platform`；模块分层门、R2、`rfc376` 的已知违规名单与 RFC-673 单例普查都不放宽。
- **AC-3 行为**：RFC-678 的 HEAD 黄金（守卫 ⑧，两个引擎）不重录、全部通过；另在两个引擎上对 HEAD 做完整对拍（全部语句含 task-execution 的语句与次序、
  外部端口调用、事实变更、帧、驱动、回执与错误、各表行差）——0 差异。
- **AC-4 门的计数**：RFC-653 事务效应门的事务作用域、入口声明与转发者个数不降、发现为 0；RFC-662 错误码构造点普查不变；`architecture:report --gates` 与基线一致。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
