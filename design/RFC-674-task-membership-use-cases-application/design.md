# RFC-674 技术设计：S15 第一批（任务成员）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `61e11ed7`。

## 0. 本次裁定（按用户 2026-12-04 授权，设计门按模拟定稿，可推翻）

1. **落位**（bounded context：collaboration；RFC-294 design §2「infrastructure 的含义」、§3 常驻规则 10）：
   - `application/taskMembership.ts`：`canViewTask`、`assertCanReplaySourceTask`、`requireTaskOperator`、`getTaskMembers`、`updateTaskMembers`，
     私有的 `updateTaskMembersLocked`（闸门 → 活跃用户校验 → 一次 `replaceMembers`）、`assertMembersUsersActive` 与 `toUserPublic`；依赖收
     `TaskMembershipDependencies { store, accounts, policy, realtime, lock }`，各函数只取所需的 `Pick`。
   - `domain/membersReplacement.ts`：`planMembersReplacement` 逐字搬迁（纯函数，任务与案例共用）。
   - `infrastructure/taskMembershipStore.ts`：`hasMembership`、`hasActingMembership`、`listCollaborators` 逐字搬迁（`taskCollaborationReads.ts`
     改从这里取 `hasMembership`），`createTaskMembershipStore(db, taskExecutionParticipants)` 实现端口：`findTask`（原锁内重读与重放闸门共用的
     `createTaskGateQueries(db).listContexts([id])` 投影）与 `replaceMembers`（原 `updateTaskMembersLocked` 的事务部分逐字搬迁，接缝只有
     `addedBy` 由请求带入）。
   - `infrastructure/taskCollab.ts` 删除；`requireTaskMember`、`buildLaunchCollabRows`、`recordLaunchContext` 随之删去（无生产调用方，见 §1 第 6 条）。
2. **端口**：
   - `application/ports/taskMembershipStore.ts`：`TaskMembershipStore`（`findTask`、`hasMembership`、`hasActingMembership`、`listCollaborators`、
     `replaceMembers`）及 `TaskRowForVisibility`、`TaskMembershipRow`、`TaskMembersReplacementRequest`、`TaskMembersReplacement`。
     application 取不到 `TaskExecutionParticipantBindings`（它声明在 collaboration 的 infrastructure 里），所以任务行重读也必须在端口里。
   - `application/ports/taskReviewMutationLock.ts`：`TaskReviewMutationLock.serialize(taskId, work)`。**这是新端口**：HEAD 上 collaboration 的
     application 没有评审 FIFO 的端口，只有 infrastructure 的 `withTaskReviewMutationLock`；实现 `createTaskReviewMutationLock()` 放在
     `infrastructure/reviewMutationLock.ts`，由 composition 交入。取号仍发生在调用时，用例在 `lock.serialize(` 之前不得有自己的 `await`
     （`rfc326-review-decision-transaction` 的「按调用次序入队」依赖它）。
   - 实时撤销与公告仍经 `TaskMembershipRealtimeRevalidation`（原文件不动，RFC-671 的 RFC-653 目标行按源路径照常匹配）。用例里保留局部名
     `realtime`，`realtime.membersChanged()` 与 `realtime.announceMembersChanged(task.id, visibleUserIds)` 的文本不变，RFC-671 的次序判据与锚点只改
     `MEMBERSHIP` 路径常量。
   - 事务内没有闸门：授权与活跃用户校验在事务之前（与 HEAD 相同），所以不需要 RFC-486 式的请求对象。
3. **账户读**：复用 `ReviewerAccountReads`（文档注释补 RFC-674）：面板 `publicUsers(wanted)`（HEAD 取整行、只留五个公开字段；现在只取这五列，
   `toUserPublic` 保留，线上形状不变），替换前校验 `activeUserIds(referenced)`（HEAD 取 `id, status` 再在 JS 里筛 active；现在由 identity-access 在
   SQL 里筛，结果集相同，语句数相同）。系统用户与禁用 / 邀请中的账户照旧不在读里排除，规则仍在用例里。bootstrap 以 `core.accountReads(db)` 交入，
   与上一行评审人配置相同。模块账本删 `users` | `collaboration/infrastructure/taskCollab.ts` 与 `INITIAL_DEBT` 的
   `677e05add4870b7a1fba63a6d9338fb65b86f206cf066770fb7abd6a5a89611f`，`OPEN_SUCCESSORS` 不变。
4. **装配**：`composeTaskMembershipOperations(db, policy, taskExecutionParticipants, realtime, accounts)` 建一次依赖对象（store、lock 在此构造），
   五个操作转给 application。参数由四个变为五个：composition 只能取本模块各层、他模块 public 与 required-ports，账户读只能由 bootstrap 交入；
   `rfc649` 的参数锁订正为五个，用例的 `helpers/o2Closure.ts` 同步交 `createAccountDirectoryReads(db)`。
5. **守卫**：新增 `tests/rfc674-task-membership-use-cases-application-boundary.test.ts`（登记 `architecture/guard-manifest.json`，
   `corpusScanner: true`、`minCorpusFiles: 3000`），见 §2。只扫生产文件：旧文件已删，测试若再取它会编译失败，不必扫用例树
   （扫 `packages/backend/tests/` 的守卫须登记进 `scripts/ci/classify-ci-changes.ts` 的 `BACKEND_TEST_META_GUARD_FILES`，本守卫不需要）。

## 1. 改动（设计门模拟实测，HEAD `61e11ed7`）

1. **新增**（生产）：`modules/collaboration/application/taskMembership.ts`、`application/ports/taskMembershipStore.ts`、
   `application/ports/taskReviewMutationLock.ts`、`domain/membersReplacement.ts`、`infrastructure/taskMembershipStore.ts`。
2. **删除**：`modules/collaboration/infrastructure/taskCollab.ts`（537 行）。
3. **修改**（生产）：
   - `collaboration/composition.ts`：`planMembersReplacement` 改从 `./domain/membersReplacement` 转出；`composeTaskMembershipOperations` 增第五参数
     `accounts`，构造 `TaskMembershipDependencies`；
   - `collaboration/infrastructure/reviewMutationLock.ts`：增 `createTaskReviewMutationLock()`；
   - `collaboration/infrastructure/taskCollaborationReads.ts`：`hasMembership` 改从 `./taskMembershipStore` 取；
   - `collaboration/application/ports/reviewerAccountReads.ts`：文档注释；
   - `bootstrap/daemonModules/taskExecution.ts`：`composeTaskMembershipOperations(..., input.taskMembershipRealtime, core.accountReads(db))`；
   - 注释改指新位置：`platform/http/routeRegistry.ts:76`、`modules/digital-employee/application/caseAccess.ts:2,78`
     （`task-execution/infrastructure/taskRouteOperations.ts:807-808` 是历史叙述，留给 S15 的任务路由批次；
     `collaboration/inbound/http/taskClarifyDirectiveRoutes.ts:9` 的 `requireTaskMember` 字样被 `rfc122-clarify-directive-route` 的文本锁钉着，不改）。
4. **数字员工**：bootstrap 的 `planMembersReplacement` 导入不变（仍取 collaboration 的 `composition.ts`）。
5. **错误码**：活路径上的构造点只搬家（`forbidden`、`task-not-found` 两处、`members-user-invalid`、`task-observer-read-only` 计数不变）；
   删去的两个死构造点按 RFC-662 design 第 51 行的生命周期条款同批更新预言：`not-task-member` 403 7 → 6、`invalid-collaborator` 422 3 → 2。
6. **删去的三个导出**：`requireTaskMember` 与生产的回答权判定（`collaborationTaskAccess.ts` 的 `resolve`、bootstrap 的 change-narrative 闸门）同一判据，
   用例改断言生产判定；`recordLaunchContext` / `buildLaunchCollabRows` 只被 `task-collab-launch.test.ts` 使用，那里两条只测它们的用例删去，其余用例的
   成员改为直接种行。
7. **架构报告**：`--gates` 的 61 个门清单与基线逐字相同；变化只在非门的明细（`crossContextImports` 8222 → 8221、`moduleSymbolOwners`、
   `mutationEntrypoints`、`publicSurfaces` 的消费边、生产文件数 +4）。`architecture/counts.json` 不动。

## 2. 测试策略

- **新守卫** `rfc674-task-membership-use-cases-application-boundary`（AST + 双引擎行为）：
  ① 搬迁的名字在全部生产文件（语料下限 3,000）里只在新文件声明一次，删去的三个导出无处声明，旧文件不存在；
  ② 生产文件不从旧位置取任何东西（import / type-only / export-from / 动态 import）；
  ③ application 与两个新端口不取 infrastructure / inbound / composition、drizzle、`@/db/schema`、会话表与发布运行时（正对照：确实取了四个端口与
  平台错误），规则文件纯（无 IO、async、时钟与进程全局）；
  ④ 次序：用例在取号前无自己的 await，锁内依次重读 → 闸门 → 账户校验 → 一次 `replaceMembers` → 响应读，锁外先等撤销再公告；
  存储一个非 SERIALIZABLE 事务，`Date.now()` → 事务 → `lockTask` → 读变更前 → `planMembersReplacement` → `transferTaskOwner` → 删 → 插 →
  `collaborationFactsChangedAfterCommit(tx, …)` 各一次、按序；
  ⑤ 批次键不在账本（`helpers/closedTableCrossings`），存储只引用 `taskCollaborators`、其余新文件不引用表，探针放回 `users` 读即报跨越；
  ⑥ 第五参数必填（编译期 `RequiredArgument`）；
  ⑦ 双引擎：面板的账户与替换前的拒绝集合等于删去的两条 `users` 语句（内联为预言），含禁用、邀请中、缺失与系统用户，拒绝时不写任何行。
  每条带负对照（改文本的反例）。
- **随改的用例与锁**（tsgo 报出的）：`task-collab-launch`、`rfc324-task-observer`、`rfc326-review-decision-transaction`、
  `rfc326-tx-primitives-equivalence`、`rfc359-w9-task-members-conformance`、`change-narrative`、`helpers/o2Closure.ts`；新增
  `tests/helpers/taskMembership.ts`（按 daemon 装配的五个操作，与生产回答权判定的 `actorRole`）。
- **只在运行时报出的**：`rfc349-task-aggregate-transaction`（锚点改指 `taskMembershipStore.ts#replaceMembers`）、
  `rfc671-tasks-list-topic-websocket-exit-boundary`（`MEMBERSHIP` 常量）、`rfc476-task-delete-and-review-queue-owners`（协作者写入方经端口，
  改钉 `composition.ts` 取 `createTaskReviewMutationLock`）、`rfc212-revalidation-behavior`（写面棘轮的文件）、`rfc633-fact-change-write-sites`、
  `architecture/rfc359-w8-t29-unnormalized-unique-insert`（账本键改为 `taskMembershipStore.ts: 1`，顺带订正过期的 why）、
  `rfc649-websocket-connections-instance-boundary`（五参数）、`architecture/rfc317-table-ownership`（`INITIAL_DEBT`）、
  `fixtures/rfc395-module-table-ownership-debt.json`、`fixtures/rfc662-error-code-status-oracle.json`、`architecture/guard-manifest.json`
  （新条目；改到的守卫刷新 `lines`）。
- **不需改**：`architecture/transactionEffects.ts`（目标行按端口源路径匹配）、`rfc629-shared-program-guards` 的实扫下限（实测数字与 HEAD 相同）、
  RFC-671 的成员帧 golden（帧不变）。
- **对拍**：SQLite 与 PostgreSQL 各跑成员相关的双引擎用例（`rfc099-task-members`、`rfc359-w9`、`rfc324`、`task-collab-launch`、`rfc326`、
  `rfc671`、`rfc330-employee-case-access`、新守卫 ⑦ 等）。

## 3. 偏离与余项

- **偏离**：无。`composeTaskMembershipOperations` 的参数由四个变为五个是随锁订正，不是偏离（理由见 §0 第 4 条）。
- **余项**：
  - S15 其余批次（评审、提问、澄清、任务路由操作、修复）；评审批次搬 `review.ts` 时复用本 RFC 的 `TaskReviewMutationLock`（按需加节点作用域的入口）。
  - `ReviewerAccountReads` 现在有两个使用方，名字仍是评审人；如需改成模块级的名字，单独做。
  - 数字员工案例成员的规则（活跃用户校验、面板投影、受众）仍写在 `bootstrap/daemonModules/digitalEmployee.ts` 里，与本 RFC 的用例重复，归数字员工的后继。
  - `task-execution/infrastructure/taskRouteOperations.ts:807-808` 的历史注释随 S15 任务路由批次改写。
- **并行改动**：RFC-673（单例普查，只改用例与账本）与本 RFC 的文件面只交在 `architecture/guard-manifest.json`（各加一条守卫、可能插在同一位置），
  后提交者合并时保留对方条目、各自刷新自己改到的 `lines`；本 RFC 不新增模块级状态（`createTaskReviewMutationLock()` 是工厂，在 composition 的函数体里调用），
  RFC-673 的普查计数不受影响。

## 4. RFC-294 演进

- **本步承担**：S15 第一批；S17 模块账本 18 → 17。

## 5. 设计门记录（2026-12-09）

派生只读 subagent（只审功能）在 `61e11ed7` 的临时副本里按本设计完整改写（33 个文件），跑了 tsgo、eslint、prettier、depcheck、lint:promises、`architecture:report --gates`
（61 份门清单与基线相同）；`tests/architecture/` 150 个文件 1,528 例、成员与改动相关 200 个文件 1,794 例、其余守卫 263 个文件（唯一失败 `rfc321` 需要 git 历史，副本没有）、
双引擎成员子集 37 个文件 614 例全过。结论：通过，应修 6 条、无阻断，全部采纳：

- **应修 1**：评审 FIFO 锁在 application 没有现成端口——新端口 `taskReviewMutationLock`，取号前不得有 `await`（队列在调用时取号，`rfc326` 依赖调用顺序）。
- **应修 2**：端口清单漏了任务行的重读（`findTask`）——须进端口（application 不能取 infrastructure 的参与者绑定）。
- **应修 3**：删两个死导出会改 RFC-662 的错误码预言计数（`not-task-member` 403 7 → 6、`invalid-collaborator` 422 3 → 2），须同批更新；“错误码不变”加限定。
- **应修 4**：四参数形状保不住——五参数（账户读由 bootstrap 交入），同批订正 `rfc649` 锁与 `helpers/o2Closure.ts`。
- **应修 5**：随改的用例与锁清单不全——补齐只在运行期才红的锚点（`rfc349`、`rfc671`、`rfc476`、`rfc212`、`rfc633`、`rfc359-w8-t29`、`rfc649`、`rfc317` 与账本 / 预言 / manifest）。
- **应修 6**：三处 `users` 读只有两处改道，第三处随 `recordLaunchContext` 删除；写明 `assertMembersUsersActive` 与 `hasMembership` 的去处。
- **小项**：`ReviewerAccountReads` 的名字（现也服务成员）；`taskClarifyDirectiveRoutes.ts:9` 的注释被 `rfc122` 钉住勿改；`rfc359-w8-t29` 的“为什么”过时；与 RFC-673 都改
  guard-manifest；数字员工的案例成员逻辑重复不在本批。守卫 16 种运行期变异全部变红，另一种（第五参数改可选）由 tsgo 拦下。
- **与 RFC-673 的衔接**：RFC-673 先落地，本批套用在其后（无冲突），按其放宽后的普查复验：本批不新增模块级状态（`rfc546`、`rfc673` 通过）。

## 6. 集中验证（2026-12-09）

- 候选 = 设计门的模拟补丁原样套用在 `4a7a9896`（RFC-673 之后，无冲突），另刷新 guard-manifest 行数，并按实现门补一处断言与两处注释（§7）。
- 静态：tsgo 0 错；改动文件 eslint `--max-warnings 0`、prettier 通过；`bun run lint:promises` 通过；`bun run depcheck` 4,961 个模块、0 条违规。
- RFC-673 放宽后的普查与 S17 的表归属门：`rfc546`、`rfc673`、`rfc317-table-ownership` 通过（本批不新增模块级状态，模块账本 18 → 17）。
- 后端全量（SQLite，`--isolate`，四块加两个重文件，每块独立 home 与临时目录）：3,331 个用例文件、28,081 例通过、0 失败；真实 home 无残留。
- 双引擎（SQLite + PostgreSQL 17.12，一次性容器，已删）：成员相关的 14 个双引擎用例文件，234 例通过；补断言后的新守卫两个引擎 17 例通过。

## 7. 实现门（2026-12-09）

派生只读 subagent（只审功能），结论：通过，无阻断；应修 1 条（测试缺口）、小项 1 条，均已处理。

- **应修 1**：迁出的事务里唯一的接缝——`addedBy` 改由请求带入——没有用例断言：把存储改成每行都写 `task.ownerUserId ?? addedBy`，六个文件 55 例照样绿。已改：新守卫 ⑦
  的正对照里由不是 owner 的管理员替换成员，断言新行的 `added_by` 是管理员；该变异现在红（两个引擎都过）。生产行为本来就对（探针在两个引擎上 `added_by` 都是操作者，与 HEAD 相同）。
- **小项**：`taskQuestionRoutes.ts` 与 `changeNarrative.ts` 两处注释仍把已删的 `requireTaskMember` 当现行闸门，已改（`taskClarifyDirectiveRoutes.ts:9` 那处被 `rfc122` 钉住，照旧不动）。
- 其余结论：68 步对拍探针（读、14 种替换、并发 FIFO）在 SQLite 与 PostgreSQL 17.12 上结果、语句（文本、取值、顺序）、事件与落库行与 HEAD 零差异（账户读两条按预期变窄）；
  PostgreSQL 的事务形状与 HEAD 相同；错误码不变，RFC-662 预言两处计数与余下的构造点一致；每个应用一套依赖；RFC-653 扫描与 HEAD 相同、目标行仍解析到 1 处；20 种变异 19 种变红
  （余下即应修 1，已补）；既有用例是翻译而非放宽。
