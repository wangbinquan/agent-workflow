# RFC-674 任务成员用例归位 application（RFC-294 S15 第一批）

- **状态**：Draft（2026-12-09）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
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

- **用例进 application**：`updateTaskMembers`、`getTaskMembers` 与成员闸门的编排移到 collaboration 的 `application/`；`planMembersReplacement` 等规则进 `domain/`；
  infrastructure 只留端口实现（成员读写的事务体原样、按 RFC-486 的形状一次端口调用），原位置不留转出（S15 的退出门写法）。
- **清偿 `users` 跨越**：账户读改经 collaboration 自有的账户端口（复用或扩展 RFC-659 的端口），由 bootstrap 绑定到 identity-access；模块账本删该条与快照哈希。
- **不变**：成员读写的 HTTP / MCP 行为、事务边界与顺序（先撤销后公告，RFC-244 / RFC-671）、错误码、`composeTaskMembershipOperations` 的四参数形状（或随锁同步订正）。

## 3. 非目标

- S15 的其他批次（评审、提问、澄清、任务路由操作、修复）；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：清单内的用例入口只在 `application/` 定义，`taskCollab.ts` 里不再有它们，也不转出；application 不取 infrastructure、drizzle、会话表与发布运行时（守卫钉住，负对照会红）。
- **AC-2**：`users` | `taskCollab.ts` 从模块账本删去（门的集合 18 → 17）；成员读写在两个引擎上的行为、事务顺序与帧（`task.members.changed` 先撤销后发）与 HEAD 相同。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
