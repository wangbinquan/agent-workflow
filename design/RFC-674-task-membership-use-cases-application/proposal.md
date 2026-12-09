# RFC-674 任务成员用例归位 application（RFC-294 S15 第一批）

- **状态**：Done（2026-12-09，`7a78ecec`）。exact SHA 的主 CI run 48299308874 全绿（第 1 次尝试，21 个作业通过、4 个按范围跳过）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）；顺带清偿 S17 模块账本里 S15 名下的一条
  （`users` | `collaboration/infrastructure/taskCollab.ts`）。

## 1. 背景（HEAD `61e11ed7`，只读调研）

- `collaboration/infrastructure/taskCollab.ts`（537 行）整段是任务成员的用例：`updateTaskMembers`（评审 FIFO 锁 → 重读任务 → 授权与活跃用户校验 → 一个事务
  （锁任务、读变更前、规划、转移 owner、删插成员、事实）→ 提交后等实时撤销 → 公告成员变更）、`getTaskMembers`，以及 `canViewTask`、
  `assertCanReplaySourceTask`、`requireTaskOperator` 等闸门；规则 `planMembersReplacement`（数字员工也用）；存储读 `hasMembership`、`hasActingMembership`、
  `listCollaborators`。它直接读 identity-access 的 `users` 表三处（模块账本的 S15 条目之一）。
- 唯一生产调用方是 `collaboration/composition.ts` 的 `composeTaskMembershipOperations`（四个参数，`rfc649` 锁），经 task-execution 的
  `TaskMembershipOperationsPort` 被任务路由操作取用；bootstrap 在 `daemonModules/taskExecution.ts` 装配。
- 先例：RFC-486（任务启动用例进 application，事务体原样留在 infrastructure 适配器、一次端口调用）、RFC-659（collaboration 经自有端口读账户目录，bootstrap 绑到
  identity-access 的 `createAccountDirectoryReads`）。

## 2. 目标

- **用例进 application**：`updateTaskMembers`、`getTaskMembers` 与三道闸门 `canViewTask`、`requireTaskOperator`、`assertCanReplaySourceTask`
  移到 collaboration 的 `application/taskMembership.ts`（替换前的活跃用户校验随之成为它的私有步骤）；共用规则 `planMembersReplacement`
  原样进 `domain/membersReplacement.ts`（数字员工仍经 `composition.ts` 取用）；三条成员读与替换事务体原样进
  `infrastructure/taskMembershipStore.ts`，经 `TaskMembershipStore` 端口一次调用。`infrastructure/taskCollab.ts` 整个删除，原位置不留转出
  （S15 的退出门写法）。
- **删去无生产调用方的三个导出**：`requireTaskMember`（回答权的生产判定在 `CollaborationTaskAccessPort.resolveTask` 的 `actorRole`）、
  `buildLaunchCollabRows` 与 `recordLaunchContext`（只被用例使用；启动成员早已由 RFC-658 的根启动准入写入）。
- **清偿 `users` 跨越**：面板的账户读与替换前的活跃用户校验改经 collaboration 自有的 `ReviewerAccountReads`（RFC-659 的端口原样复用，
  `publicUsers` / `activeUserIds` 两个方法正好够用），bootstrap 绑定 identity-access 的 `createAccountDirectoryReads`；第三处（`recordLaunchContext`
  读全部用户）随函数删除。模块账本删该条与 `INITIAL_DEBT` 里的哈希，`OPEN_SUCCESSORS` 保留 S15（`autoDispatch.ts`、`taskRouteOperations.ts` 两条仍在）。
- **不变**：成员读写的 HTTP 行为（MCP 没有成员工具，任务类 MCP 工具经路由操作走同样的可见性与操作权闸门）、两个引擎上的事务边界与语句次序、
  评审 FIFO 的入队时刻（调用即取号）、先等撤销后公告（RFC-244 / RFC-671）、每条活路径的错误码与状态。
- **随锁订正**：`composeTaskMembershipOperations` 由四参数变为五参数（第五个是账户读；composition 不能取 identity-access 的 composition，
  只能由 bootstrap 交入），`rfc649` 的参数锁同步订正。

## 3. 非目标

- S15 的其他批次（评审、提问、澄清、任务路由操作、修复）；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`canViewTask`、`assertCanReplaySourceTask`、`requireTaskOperator`、`getTaskMembers`、`updateTaskMembers`（及私有的活跃用户校验）只在
  `application/taskMembership.ts` 声明，`planMembersReplacement` 只在 `domain/membersReplacement.ts`，三条成员读只在
  `infrastructure/taskMembershipStore.ts`；`taskCollab.ts` 不存在，删去的三个导出在生产源码里不再声明；application 与两个新端口不取任何模块的
  infrastructure / inbound / composition、drizzle、`@/db/schema`、会话表与已提交事件发布运行时，规则文件是纯的（守卫钉住，负对照会红）。
- **AC-2**：`users` | `collaboration/infrastructure/taskCollab.ts` 从模块账本删去（账本 18 → 17 条；架构报告的门清单不变）；成员读写在两个引擎上的
  行为、事务语句与次序、帧（`task.members.changed` 先撤销后发，RFC-671 golden 不变）与 HEAD 相同；RFC-653 实扫数字不变
  （事务回调 601、入口 162、转交 67、未解析 25、发现 0，目标行 `TaskMembershipRealtimeRevalidation.announceMembersChanged` 仍解析到 1 处）。
- **AC-3**：RFC-662 预言按其生命周期条款同批更新两处计数（删去的两个构造点：`not-task-member` 403 7 → 6、`invalid-collaborator` 422 3 → 2），
  其余码与状态逐个不变。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
