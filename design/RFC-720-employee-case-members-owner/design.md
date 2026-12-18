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
- 覆盖守卫（集中验证与实现门补）：`route-error-code-coverage` 的未覆盖基线里 `members-invalid` 销账——对拍的“金样覆盖”用例点名它钉住的五种拒绝，任务成员路由（同码的另一处）在 `rfc099-task-members` 补一条坏请求体的用例；边界守卫自查用的错误码改用伪造的 `rfc720-forged-code`（不靠变异文本偶然点名）。图设计回调的“ACL 读取失败”另补单元用例（只记日志、不发帧，不退化成只发给成员）。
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

## 7. 集中验证（2026-12-18，scratch 副本，与主树逐文件一致）

- **候选**：`86d1fd3b4` 之上 16 个路径（设计门模拟补丁的 14 个，加 PostgreSQL 通道一行与规划器用例），集中验证与实现门之后共 18 个路径（下文两轮修复）。
- **静态**：tsgo、eslint（`--max-warnings 0`）、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`sync:backend-pool --check` 全过。
- **核心层**（SQLite，四片，两组种子 7480 / 7490）：每组 26,460 过，唯一的红归本 RFC——`route-error-code-coverage` 的“基线只缩不涨”：`members-invalid` 在未覆盖基线里，而候选的语料点了它的名，
  却只是边界守卫变异文本里的字面量（真正钉住三次 422 的 JSON 金样不在该守卫的 `.ts` 语料里）。第一轮修复：对拍的“金样覆盖”用例断言金样里钉住的拒绝（403 `forbidden`、404 `employee-case-not-found`、
  404 `employee-definition-not-found`、422 `members-invalid`、422 `members-user-invalid`），基线销账；修复后核心层（种子 7500）四片 3,039 个文件 26,461 过、0 失败。
- **两个引擎**（PostgreSQL 17）：本 RFC 的三个用例文件、成员与访问的既有用例（rfc330、rfc671、rfc674、rfc436、rfc383、rfc310 案例运行时、rfc223、rfc317、rfc359-w12 等）与推送档 PostgreSQL 通道的 25 个文件，共 42 个文件 727 过、0 失败；
  行为用例在 PostgreSQL 上 10 秒，放得进通道。
- **改动前跑绿**（T1）：行为用例（含拒绝清单断言）在 `86d1fd3b4` 的生产代码上两个引擎 9/9 过——它钉的是今天的行为。

## 8. 实现门（2026-12-18，本会话派生的只读 subagent，只审功能）

结论**通过（有应改，无 blocking）**。它在 `86d1fd3b4` 与候选上各跑同一个探针（每个引擎 59 个请求：六种身份的读、无 owner / 系统 owner / 停用 owner / 缺行 / 五个成员的案例、11 次拒绝与 11 次成功替换、10 种启动案例；
每个请求的状态、内容类型、原始响应、帧与受众的插入次序、用户表与案例表上的 SQL 序列；写入的成员行与 `addedBy`；6 个案例的图设计回调：写返回时的帧数、帧与受众、7 个身份的帧门、缺失案例的 JSON 告警行），
两个引擎上 `cmp` 全同。变异 58 个（生产 52、守卫 6），设计 §0 各项都有用例抓到；存活的如下处理：

- **S1** 图设计回调的“ACL 读取失败”分支没有用例（变异 `getCaseAcl(caseId).catch(() => null)` 存活：瞬时的 ACL 读取错误会退化成只发给成员、owner 收不到刷新、也不记日志）→ 补单元用例（只记日志、不发帧）；
- **S2** `members-invalid` 的点名：员工案例路由一处是真实覆盖（改码时对拍、基线与 RFC-662 都红；金样删去三步时只有新断言红），但边界守卫的变异文本仍偶然点名，且同码的任务成员路由没有行为用例 →
  守卫自查改用伪造的错误码、任务成员路由补用例、销账注释写明两处；
- **小项**：PostgreSQL 通道一行的注释改正（两个引擎比的是同一份金样、成员行排序之后；各引擎自己的行序由单元用例经假端口钉住）；门面的两个成员方法收 `EmployeeCaseViewer`（§0.4 的“遗留 `Actor` 只剩在 ACL 成员里”就此成立，只动类型）；
  `canManageCaseMembers` 转出删去之后未加锁（无害，记录不改）；守卫的 `await` 检查与其他检查重叠（无害）、检查 ① 对整个捆绑文件生效（今后捆绑里出现无关的 `new Set` 等也会报，届时按真实规则收窄）；RFC-294 plan 的 Done 记录随收口提交。
- 补的两条用例各自对着它们要抓的变异跑过：两条变异都只被新用例抓到。
- **改后复验**（最终候选，18 个路径）：两个引擎上本 RFC 的三个用例文件、`rfc099-task-members`、`route-error-code-coverage`、rfc330 两个、rfc436、rfc627 规划器、rfc671、rfc383 捆绑，共 11 个文件 131 过；核心层（种子 7510）分片 2～4 全过（7,584 / 6,768 / 6,100），分片 1 有 5,996 过、15 失败——全部是 `rfc363-task-preparation-admission` 的〔sqlite〕用例一起挂满 60 秒（首条在克隆处停了 51 秒，超时后拆除使其余用例报 `startGitHttpRemote() must be awaited first`）。它是 backlog 里已有的偶发（第四次记录），不归本 RFC：本 RFC 没有动任务准备的代码与该用例，同一候选、同一种子单跑该文件 15 条全过，相近候选上三组种子的同一分片也都过；按“flaky 不能掩盖红 case”记录证据，不算通过、未重跑追绿。

## 9. CI

- `7477d561f`（实现，18 个代码与用例路径 + 文档）的主 CI run 50338903174：**全绿**，28 格全部通过——后端核心四片、PostgreSQL 通道（含本 RFC 的行为用例）、迁移层八片、前端两片、
  Ubuntu / Windows / macOS 的 e2e、两个系统的构建、lint 与类型检查、静态检查与设计链接；汇总门 `CI required` 通过。没有需要归因的红。
