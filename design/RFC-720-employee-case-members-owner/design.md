# RFC-720 技术设计：员工案例的成员规则归 digital-employee（S21 第二步）

路径相对 `packages/backend/src`，另注明的除外。调研：RFC-719 的同一轮（报告 §2.3），本会话读码补齐。

## 0. 本次裁定（按用户 2026-12-04 授权）

1. **一个 application 用例**：`modules/digital-employee/application/caseMembership.ts` 收下 `bootstrap/daemonModules/digitalEmployee.ts` 里的四段规则——
   `assertActiveMembers`（成员与 owner 引用都须是活跃用户、不能是系统用户，`members-user-invalid`）、`getCaseMembers`（面板投影）、`updateCaseMembers`（`canManageCaseMembers` 不过 → `ForbiddenError('forbidden')`；
   活跃校验；读当前成员；计划；`replaceCaseMembers`；受众 = 旧 owner ∪ 新 owner ∪ 旧成员 ∪ 新成员；通知；返回新面板）、`announceCaseChanged(caseId)`（图设计回调：读 ACL 与成员，受众 = 成员 ∪ owner，通知；失败记日志 `graph design refresh unavailable`）。
   形同 RFC-674 的 `collaboration/application/taskMembership.ts`。逻辑放 application，不放 composition（`architecture/counts.json` 的 `composition-control-flow-digital-employee` 上限 0）。
2. **端口归 digital-employee、bootstrap 绑定**（`application/ports/caseMembership.ts`）：
   - 用户目录 `lookup(userIds) → { id, status, … }[]`——digital-employee 到 identity-access 没有提供的边（`tests/architecture/rfc294Target.ts`），由 bootstrap 接 identity-access 的 `userDirectory`；
   - 成员替换的计划器——collaboration 的纯函数 `planMembersReplacement`（`modules/collaboration/domain/membersReplacement.ts`）由 bootstrap 交入，digital-employee 不 import collaboration；
   - 实时通知 `{ membersChanged(caseId, visibleUserIds), caseChanged(caseId, visibleUserIds) }`——bootstrap 接任务列表主题，帧（`employee-case.members.changed`、`employee-case.changed`）与上下文（`employee-case.members-changed-audience`）的字面量留在 bootstrap：
     算受众的一方不认识频道（RFC-671 的取舍）。
3. **bootstrap 只装配**：`composeDigitalEmployeeRoutePersistence` 的 `getCaseMembers` / `updateCaseMembers` / `assertMembersUsersActive` 转交用例；资源目录授权的转交与 `mountAcl` 不动；`composeGraphDevelopment` 的 `changed` 转交 `announceCaseChanged`。
   通知保持今天的形状：成员替换在写入之后同步发出（不等待订阅者），图设计回调仍是不等待的 `void …then(publish).catch(log)`。
4. **行为不变**：HTTP 的响应与错误码、两种帧的内容与受众、日志标签逐个不变；遗留的 `Actor` 形状照旧经路由层进入用例（RFC-436 已记的余项，不在本 RFC 改）。

## 1. 盘点（读码）

| 段               | 今天的位置                                 | 用到                                                                                 |
| ---------------- | ------------------------------------------ | ------------------------------------------------------------------------------------ |
| 活跃用户校验     | `digitalEmployee.ts` `assertActiveMembers` | identity-access 用户目录、`SYSTEM_USER_ID`                                           |
| 面板投影         | `getCaseMembers`                           | 案例运行时的 `listCaseMembers`、用户目录、`canManageCaseMembers`                     |
| 成员替换         | `updateCaseMembers`                        | `canManageCaseMembers`、`planMembersReplacement`、`replaceCaseMembers`、任务列表主题 |
| 图设计“案例变了” | `composeGraphDevelopment` 的 `changed`     | `getCaseAcl`、`listCaseMembers`、任务列表主题                                        |

消费者：任务列表频道的帧门（`modules/runtime-management/infrastructure/realtimeWebSocketChannels.ts`）、上下文类型（`application/ports/tasksListContexts.ts`）、前端（`hooks/useTasksSync.ts`、`useTaskOperationsSync.ts`、`routes/employee-cases.$caseId.tsx`）。

## 2. 设计

- `application/ports/caseMembership.ts`：三个端口的类型（结构性，bootstrap 用现成实现满足）。
- `application/caseMembership.ts`：`createCaseMembership({ directory, planner, announcements, log })` 返回 `{ assertActiveMembers, getCaseMembers, updateCaseMembers, announceCaseChanged }`；运行时（`queries` / `commands`）按今天的形状由调用方传入。
- digital-employee 的 composition 交出工厂；bootstrap 绑定三个端口并把结果交给路由持久层与图设计。
- 守卫与账本：RFC-671 的锚点（`EMPLOYEE_BUNDLE`、`:484-506` 三处、“根只读 `realtimeTopics.tasksList` 四次”）随搬动改指；新守卫（或扩 RFC-674 的同类守卫）锁“bootstrap 的数字员工装配不构造受众、不调计划器、不查活跃用户”；单例普查（新常量须无状态）；RFC-294 目标 DAG 不加边。

## 3. 测试策略

- **先写、先在 HEAD 上跑绿**：图设计“案例变了”的受众（成员 ∪ owner，非成员收不到；ACL 或成员读取失败只记日志不抛）；成员面板与替换的 HTTP 对拍（两个引擎：响应、错误码、帧与受众）。
- 既有：`rfc330-employee-case-access`（替换的受众 = owner + 协作者）、`rfc330-case-members-ws-gate`、RFC-674 / RFC-671 的守卫。
- 用例本身的单元用例：活跃校验（系统用户、停用用户、空引用）、权限拒绝、计划器的结果原样写入、受众并集、面板的 `canOperate`。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`（含 `composition-control-flow-digital-employee`）、`tests/architecture/` 全目录、守卫清单、共享池。

## 4. RFC-294 演进

落在 digital-employee 的 application（用例与端口）与 bootstrap（只绑定）；收 RFC-671 / RFC-674 留给数字员工后继的余项，完成 S21。留下：路由层的遗留 `Actor`（RFC-436 的余项）。

## 5. 偏离与余项

- 帧的字面量留在 bootstrap（RFC-671 的取舍：算受众的一方不认识频道），不移进 digital-employee。
