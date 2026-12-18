# RFC-720 技术设计：员工案例的成员规则归 digital-employee（S21 第二步）

路径相对 `packages/backend/src`，另注明的除外。调研：RFC-719 的同一轮（报告 §2.3），本会话读码补齐。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门 2026-12-18 的结论已折入，§6）

1. **一个 application 用例**：`modules/digital-employee/application/caseMembership.ts` 收下 `bootstrap/daemonModules/digitalEmployee.ts` 里的四段规则——
   `assertActiveMembers`（成员与 owner 引用都须是活跃用户、不能是系统用户，`members-user-invalid`，`userIds` 先成员后 owner、去重）、`getCaseMembers`（面板投影）、`updateCaseMembers`（`canManageCaseMembers` 不过 → `ForbiddenError('forbidden')`；
   活跃校验；读当前成员；计划；`replaceCaseMembers`（`addedBy` = 操作者）；受众 = 旧 owner ∪ 新 owner ∪ 旧成员 ∪ 新成员；通知；返回新面板）、
   `announceCaseChanged(runtime, caseId)`（图设计回调：读 ACL 与成员，受众 = 成员 ∪ owner，通知；**返回 void**，`void Promise.all(…).then(通知).catch(记日志 graph design refresh unavailable)` 写在用例里——
   `module` 在 `graph` 之后组装，工厂捕获不到运行时，所以运行时随每次调用传入，同 §2 的另三段；返回 promise 再由 bootstrap `void` 会进 RFC-359 的无人看管 void 账本）。
   形同 RFC-674 的 `collaboration/application/taskMembership.ts`。逻辑放 application，不放 composition（`architecture/counts.json` 的 `composition-control-flow-digital-employee` 上限 0）。
2. **端口归 digital-employee、bootstrap 绑定**（`application/ports/caseMembership.ts`，端口文件不 import 任何 application 文件）：
   - 用户目录 `lookup(userIds) → UserPublic[]`——面板原样嵌入目录记录，所以端口交整条 `UserPublic`；digital-employee 到 identity-access 没有提供的边（`tests/architecture/rfc294Target.ts`），由 bootstrap 接 `input.core.userDirectory`（RFC-380 不许 `daemonModules` 直接 import identity-access）；
   - 成员替换的计划器——collaboration 的纯函数 `planMembersReplacement`（`modules/collaboration/domain/membersReplacement.ts`，任务与案例共用的规则，RFC-674 ① 钉住只有一份声明）由 bootstrap 交入，类型用共享的 `AssignableTaskMemberRole` 写成函数类型；digital-employee 不 import collaboration（直接 import 会让 RFC-376 红）；
   - 实时通知 `{ membersChanged(caseId, visibleUserIds), caseChanged(caseId, visibleUserIds) }`——bootstrap 接任务列表主题，帧（`employee-case.members.changed`、`employee-case.changed`）与上下文（`employee-case.members-changed-audience`）的字面量留在 bootstrap：
     算受众的一方不认识频道（RFC-671 的取舍）。
3. **bootstrap 只装配**：`composeDigitalEmployeeRoutePersistence` 的 `getCaseMembers` / `updateCaseMembers` / `assertMembersUsersActive` 转交用例（路由层的门面照旧，直接从路由调用用例要改 `mountDigitalEmployeeRoutes` 与 `server.ts`，与 W9-C2 的文件重叠，记余项）；
   资源目录授权的转交与 `mountAcl` 不动；`composeGraphDevelopment` 的 `changed` 转交 `announceCaseChanged`。用例不加进数字员工捆绑的返回值（它的 13 个键由 `rfc383-daemon-employee-automation-bundles` 钉住）；
   `modules/digital-employee/composition.ts` 对 `canManageCaseMembers` 的转出失去唯一的使用者，删去。
   通知保持今天的形状：成员替换在写入之后、读面板之前同步发出（响应返回之前已送达），图设计回调仍是不等待的（写操作返回时还没送达）。
4. **行为不变**：HTTP 的响应与错误码、两种帧的内容与受众、日志标签逐个不变。用例收 caseAccess 的 `EmployeeCaseViewer` 而不是遗留的 `Actor`；遗留 `Actor` 只剩在门面的 ACL 成员里（RFC-436 的余项收窄、性质不变）。
   `canOperate` 与 `caseAccess` 的 `canOperateCase` 等价，这次照原样搬、不合并（之后再复用）。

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
- 守卫与账本：RFC-671 的 `EMPLOYEE_BUNDLE` 三处锚点（`tests/rfc671-…:484-507`）随搬动改指（三处换成六处，锚点总数 30 → 33）；“根只读 `realtimeTopics.tasksList` 四次”不动（捆绑的输入没变）；新守卫 `tests/rfc720-employee-case-members-owner-boundary.test.ts` 锁四件事：bootstrap 不含成员规则、用例的位置与引用、替换的次序与不等待的通知形状、绑定只有一处且门面只转交（带伪造的负对照，登记 guard-manifest）；单例普查（新常量须无状态）；RFC-294 目标 DAG 不加边（124 对不变）。

## 3. 测试策略

- **先写、先在 HEAD 上跑绿**：图设计“案例变了”的受众（成员 ∪ owner，非成员收不到；ACL 或成员读取失败只记日志不抛）；成员面板与替换的 HTTP 对拍——**每个引擎上**改动前后逐字节相同（`listCaseMembers` 没有排序，两个引擎的成员行序本来不同；跨引擎比较或提交的金样按 userId 排序成员）；对拍也走**启动案例**（`POST /api/digital-employees/:id/cases` 的协作者活跃校验，第三个调用方，此前没有行为用例）。
- **只有单元用例够得着的分支**（设计门 S4）：用例里的 owner 门（路由层的 `requireCaseOwner` 先抛同样的码与消息）、`SYSTEM_USER_ID` 的两处判断（identity-access 的目录不返回系统用户）、`addedBy` = 操作者、空案例不查目录——单元用例配假端口钉住；RFC-662 预言的 `forbidden 403×18`、`members-user-invalid 422×2` 计数不变（位置移动、门不变）。
- 行为用例的 PostgreSQL 一半进推送档的 PostgreSQL 通道（`TEST_BACKEND_POSTGRESQL_FILES`，RFC-627 规划器用例 24 → 25），同 RFC-717 / 718。
- 既有：`rfc330-employee-case-access`（替换的受众 = owner + 协作者）、`rfc330-case-members-ws-gate`、RFC-674 / RFC-671 的守卫。
- 用例本身的单元用例：活跃校验（系统用户、停用用户、空引用）、权限拒绝、计划器的结果原样写入、受众并集、面板的 `canOperate`。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`（含 `composition-control-flow-digital-employee`）、`tests/architecture/` 全目录、守卫清单、共享池。

## 4. RFC-294 演进

落在 digital-employee 的 application（用例与端口）与 bootstrap（只绑定）；收 RFC-671 / RFC-674 留给数字员工后继的余项，完成 S21。留下：路由层的遗留 `Actor`（RFC-436 的余项）。

## 5. 偏离与余项

- 帧的字面量留在 bootstrap（RFC-671 的取舍：算受众的一方不认识频道），不移进 digital-employee。
- 路由层仍经 `DigitalEmployeeRoutePersistence` 门面转交用例（改成直接调用要动 `server.ts`，与 W9-C2 重叠）；门面的 ACL 成员仍收遗留 `Actor`（RFC-436 的余项）。
- 邻近而不属本 RFC 的余项：`bootstrap/daemonApplication.ts` 里 memory 评审的 `designTargets` / `watchDestination` 检查在根里做权限判断与案例访问（含控制流），留给它的 owner（设计门 N6）。

## 6. 设计门（2026-12-18，本会话派生的只读 subagent，只审功能）

在 `00d781f73` 的 scratch 副本里实现了全部设计（14 个文件，+2,743 / −138，其中 961 行是对拍的金样），补丁在 `00d781f73` 与之后的 `7998c8ab9` 上都干净地应用；结论**通过（有应改，无 blocking）**，应改都是设计与测试计划的文字，均已按上文改定：

- **S1** `announceCaseChanged(caseId)` 拿不到运行时（`module` 在 `graph` 之后组装）→ 运行时随调用传入、返回 void、不等待写在用例里（返回 promise 再 `void` 会进 RFC-359 的无人看管 void 账本，变异 M33 实测）；
- **S2** §3 漏了启动案例这第三个调用方（绑成空操作时全部既有用例照过，M28）→ 对拍加启动案例三步，先在 HEAD 上跑绿；
- **S3** “两个引擎上逐字节相同”只能按引擎成立（成员行序无排序）→ AC-1 改写；**S4** 七个变异只有单元用例够得着 → §3 列出这些分支，单元用例补强（系统用户可见的目录、旁路操作者记为写入者）。
- **小项**：端口形状（`UserPublic`、共享的角色类型）、用例收 `EmployeeCaseViewer`、锚点只动 `EMPLOYEE_BUNDLE` 三处、用例不进捆绑的返回值与删去失去使用者的转出、行为用例进 PostgreSQL 通道、邻近余项（memory 评审检查）、`canOperate` 与 `canOperateCase` 等价照搬、门面照旧。
- **实测**：38 步的成员脚本（六种身份、缺失 / 无 owner / 系统 owner 的案例、4 个坏请求、3 次拒绝、3 次 `members-user-invalid`、7 次成功替换、之后 8 次读、启动案例 3 步）在两个引擎上各自改动前后逐字节相同；7 个帧与图设计回调的帧、受众、“写返回时尚未送达”与日志行相同；任务列表的帧门相同；
  门禁前后都过（`architecture-report --gates` 计数全同、上下文边 124、单例普查 203）；守卫与用例 471 个文件 4,281 过、SQLite 超集 753 个文件 6,920 过、两个引擎 52 个文件 789 过、共享进程 159 / 214 过；变异 33 个全抓。
