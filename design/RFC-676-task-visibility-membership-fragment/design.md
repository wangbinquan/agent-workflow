# RFC-676 技术设计：S17 收门（任务可见性的成员子查询）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `f71495a1`。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按模拟定稿，可推翻）

1. **A 案、不设读模型登记**：表归属门只看文件是否点名他域的表（`tests/architecture/tableOwnership.ts:20-153`），owner 交出无状态的同语句片段、消费方在装配期组合，
   与 RFC-483 / 565 / 567 同形；B 案（为一条设登记表与反向检测）与这些先例不一致、也与 design §13.1“例外须有后继、只减不增”相悖。落位：bounded context
   task-execution（规则与读模型，infrastructure 层）与 collaboration（成员行的 owner，infrastructure 层），bootstrap 唯一装配。
2. **类型与来源**：
   - task-execution `infrastructure/taskAuthorization.ts` 声明
     `TaskMembershipSubquery = (db: TaskVisibilityReader, userId: string | Placeholder) => SQLWrapper`、`TaskMembershipRow`、
     `TaskMembershipRowsRead = (db, taskIds) => Promise<readonly TaskMembershipRow[]>`、`TaskMembershipCheck = (db: PersistenceDb, taskId, userId) => Promise<boolean>`；
   - collaboration 新文件 `infrastructure/taskMembershipSubquery.ts`（只取 drizzle 与会话表，无 collaboration 内部 import、无模块级状态）：
     `taskMembershipSubquery`（`:115-121` 逐字）、`readTaskMemberships`（`:213-223` 逐字，按 SQL 安全块）；单点判断用 `taskMembershipStore.ts` 已有的 `hasMembership`；
   - `collaboration/composition.ts` 转出三者；collaboration 自己不取 task-execution 的类型（结构对齐，由 tsc 与守卫的编译期锚点证明，RFC-567 同形）。
3. **规则与读模型**（片段作为工厂 / 函数入参逐层传入，RFC-673 无模块级状态）：
   - `taskVisibilityCondition(db, memberTaskIds, subject, ref?)`、`visibleTaskIdsFor(db, memberTaskIds, subject, ids)`、
     `createTaskAuthorizationQueries(db, memberTaskIds)` / `createTaskAuthorizationParticipantInTx(tx, memberTaskIds)`（只剩 `canViewTask` / `visibleTaskIds`）、
     `readTaskAudiences(db, memberships, ids)`（先读 owner、再读成员行，次序不变）、`readRealtimeTaskAudience(db, isMember, taskId, userId)`；
   - 列表页：`taskListVisibilityCondition` / `taskListOwnershipScopeCondition` / `nonViewCondition` / `rootQuery` / `childQuery` / `fastDefaultRootQuery` /
     `fastFilteredRootQuery` 在 `workflowName` 之后收 `memberTaskIds`；`TaskListPageDeps.memberTaskIds`、`mapRows` 的富化入参带它、
     `createDatabaseTaskListPage(db, owners, workflowName, memberTaskIds)`、`createDatabaseTaskExecutionCatalogSourceFactory` / `composeTaskExecutionCatalogSources` 第 4 参；
   - `/api/tasks`：`TaskRouteOperationsDependencies.memberTaskIds`（`ProviderRouteOperationsAssembled` 加一项）、`taskListSummariesProjection(db, workflowName, memberTaskIds, filters)`、
     `taskListItemsProjection` 的依赖记录、`TaskRouteMultipartLaunchDependencies.memberTaskIds`；
   - `createRootTaskLaunchPorts({ …, memberTaskIds })`（重放可见性）、`createTaskOverviewQuery(db, memberTaskIds)`（模板缓存与 `overviewUserId` 占位符照旧，片段只在
     建模板时调用一次）、`createTaskChildrenRead(db, memberTaskIds)`、`composeWorkgroupTaskRoomTaskParticipantFactory({ …, memberTaskIds })` →
     `createWorkgroupTaskRoomTaskParticipantInTx(tx, clarify, membership, memberTaskIds)`（片段在同一事务句柄上组合）；
   - 门的读与条件改为绑定函数：`bindTaskGateQueries(memberTaskIds): (db) => TaskGateQueries`（`createTaskGateQueries` 不再导出）、
     `bindTaskGateVisibleCondition(memberTaskIds): TaskGateVisibleCondition`（与 RFC-567 `bindTaskGateOpenCondition` 同形）；task-execution `composition.ts` 改转出两个绑定函数，
     撤掉 `createTaskAuthorizationQueries` / `createTaskAuthorizationParticipantInTx`；
   - 过程事实：`createProcessTaskFacts(db, { memberTaskIds, memberships }, clock?)`（`ProcessTaskMembershipFacts`）；实时：`createRealtimeTaskFacts(db, isMember)` /
     `composeRealtimeTaskFacts(db, isMember)`；
   - 只有规则（`taskAuthorization.ts`）与归属范围（`taskListPage/authorization.ts`）直接调片段，其余读模型都经规则组合。
4. **bootstrap 接线**（5 个文件）：`crossContextClosure.ts`（`createTaskGateQueries: bindTaskGateQueries(taskMembershipSubquery)`、
   `taskGateVisibleCondition: bindTaskGateVisibleCondition(taskMembershipSubquery)`，删两个授权工厂）、`daemonModules/memory.ts`（澄清答案的门读同样绑定）、
   `daemonModules/taskExecution.ts`（`memberTaskIds: taskMembershipSubquery`、目录源第 4 参）、`daemonModules/providerCore.ts`
   （`composeRealtimeTaskFacts(input.db, hasMembership)`）、`daemonHttpComposition.ts`（`createProcessTaskFacts(input.db, { memberTaskIds, memberships: readTaskMemberships })`）。
   维护进程、`daemonSession.ts` 与 `daemonHttpComposition.ts` 的参与者绑定都经 `composeTaskExecutionParticipantBindings`，自动带上绑定。
5. **普通读**：`review.ts:3086`、`:3349-3354` 改 `hasActingMembership(db | tx, run.taskId, actor.user.id)`（同一条语句）；task-execution 端口删 `canActOnTask` 与
   `TaskActingMembershipInput`；collaboration 绑定接口删两个授权工厂；task-execution `public/participants.ts` 撤回六个授权类型（实测不撤则
   `unconsumed-public-symbols-task-execution` 0 → 2：`AsyncTaskAuthorizationParticipantInTx`、`TaskAuthorizationQueries`，其余输入类型随之只剩它们可达）。`readTaskAudiences` 的成员行改经 `readTaskMemberships`；实时受众的成员判断改用 `hasMembership`
   （投影由 `user_id` 变整行，谓词与 `LIMIT 1` 不变、结果相同；逐字搬一份会在 collaboration 里留第二份同义判断）。
6. **账本与门**：删 JSON 条目、`INITIAL_DEBT` 的哈希 `1e559430…`、`OPEN_SUCCESSORS` 的“RFC-294 S17 收门”，补已关闭探针（原 `removeWhen` 全文与裸前缀各一条）；
   `rfc359-w57` 改钉两处来源（析取式仍在 `taskAuthorization.ts`，子查询在 collaboration 新文件），文件级限定改认 `taskCollaborator|TaskMembershipSubquery|memberTaskIds`。
7. **不拆分**：生产 30 个文件（+1 新文件、`scripts/perf-sweep.ts` 1 个），全部是 tsc 驱动的机械接线；先拆“普通读”一批不动账本、只把 `processTaskFacts.ts`、
   `taskAuthorization.ts`、`crossContextClosure.ts` 与测试助手各改两遍，CI 多跑一轮，没有可独立验收的门变化。单批交付。与 S15 的 `review.ts`、
   `taskRouteOperations.ts` 逐文件避让：本批在 RFC-675 之后落。
8. **守卫**：`tests/rfc676-task-visibility-membership-fragment-boundary.test.ts`（见 §2）。

## 1. 改动

- **生产（30 个 src 文件，其中 1 个新增；另 `scripts/perf-sweep.ts`）**：
  - collaboration：`infrastructure/taskMembershipSubquery.ts`（新）、`composition.ts`（转出三个名字）、`infrastructure/review.ts`（两处 `hasActingMembership`）、
    `infrastructure/taskExecutionParticipantBindings.ts`（删两个授权工厂）；
  - task-execution：`application/ports/taskAuthorization.ts`、`public/participants.ts`、`composition.ts`、`composition/providerRuntime.ts`、
    `composition/taskRouteLaunch.ts`、`composition/workgroupTaskRoomTask.ts`、`infrastructure/{taskAuthorization,taskChildrenRead,taskOverviewQuery,realtimeTaskFacts,
processTaskFacts,taskGateQueries,taskCatalogSources,taskRouteOperations,workgroupTaskRoomTaskParticipant}.ts`、
    `infrastructure/taskListPage/{authorization,database,filters,page,projection,query}.ts`；
  - bootstrap：`crossContextClosure.ts`、`daemonHttpComposition.ts`、`daemonModules/{memory,providerCore,taskExecution}.ts`；
  - `packages/backend/scripts/perf-sweep.ts`（`taskListSummariesProjection` 的新参数）。
- **账本**：`tests/fixtures/rfc395-module-table-ownership-debt.json`（17 → 16）、`tests/architecture/rfc317-table-ownership.test.ts`、`architecture/guard-manifest.json`
  （登记新守卫，刷新 8 个改动守卫的行数）。
- **测试**：73 个用例文件（含新守卫）、14 个助手（含新 `taskMembershipFacts.ts`）。

## 2. 测试策略

- **新守卫** `rfc676-task-visibility-membership-fragment-boundary`（登记 guard-manifest，`minCorpusFiles` 3000，扫描 task-execution 863 个、全模块 3071 个文件）：
  ① 账本键已删；task-execution 全部文件经表归属扫描器不引用 `taskCollaborators`；collaboration 新文件只引用自己的表、不越界；
  ② 成员集合子查询（`.from(taskCollaborators).where(eq(…userId…))`）全模块恰一处，在 collaboration 新文件；task-execution 不取 collaboration 的三个名字；
  直接调片段的只有规则与归属范围两个文件；
  ③ 三个类型只在 `taskAuthorization.ts` 声明、collaboration 不重声明；owner 文件只有 import、类型与函数（无顶层变量 / 类 / 带副作用的语句）；编译期锚点：
  owner 实现即声明类型，全部 11 个入参与两个绑定函数收得下，绑定结果即 collaboration 绑定接口的两个成员；
  ④ collaboration 转出三个名字；bootstrap 5 个文件从 `@/modules/collaboration/composition` 取并在锚定行交入；评审两处 `await hasActingMembership(`；
  绑定接口不含两个授权工厂；task-execution 与 collaboration 的代码（去注释）不含 `canActOnTask`；任何模块的 `public/*` 都不导出片段、两个读、两个绑定函数与三个类型
  （与 S9 的片段同一规则）；
  ⑤ 两个方言（`nativeQueryFixture`，不连库）上，规则、概览占位符形态、`shared` / `mine` 归属范围渲染的 SQL 与参数与 f71495a1 构造器的冻结副本逐字相同；列表页语句里
  子查询出现次数等于规则与范围的次数（受限查看者根查询 2、`tasks:read:all` 的 `all` / `mine` / `shared` 为 0 / 1 / 1、子页递归两臂加范围为 3），无 `;`；
  ⑥ 两个引擎上经交入的读：可见 id（owner / collaborator / observer / 陌生人 / 读全量）、受众行、实时受众（成员 / 非成员 / 不存在）。
  每条源码判据带负对照；设计门跑了 18 种变异，全部至少一条红（见设计门报告）。
- **随改的调用点（tsc 抓得到）**：生产改完后 tsc 报 195 处、79 个文件（65 个用例、13 个助手、`scripts/perf-sweep.ts`）——都是新参数；
  `tests/helpers/taskMembershipFacts.ts`（新，按 bootstrap 的交法给用例）；
  `rfc359-w10`（行动权改测 `hasActingMembership`，三条语义不变）、`rfc349-task-transaction-participants`（同上，在事务内）、`rfc359-w55`、`rfc395-a7` / `rfc395-o2`
  （门读经绑定）。
- **只在运行期红的锁**（tsc 抓不到，必须随改）：`rfc317-table-ownership`（账本、哈希、开放后继、探针）、`rfc359-w57`（两处来源）、`rfc483`（`COMPOSITION_EXPORTS` 与
  `bindTaskGateVisibleCondition(taskMembershipSubquery)`）、`rfc485`（closure 取 `bindTaskGateQueries`、绑定行）、`rfc395-clarify-answer-boundary`（memory 的绑定行）、
  `rfc657`（memory 的 import 与绑定行）、`rfc658`（closure 的 import、两处 providerRuntime 正则）、`rfc370-workspace-upload-bindings`（`createRootTaskLaunchPorts`
  文本）、`rfc359-w25-task-page-bounded-prefix`（`query.ts` 源码哈希 → `16d6ec07…`）、`rfc359-w26`（`workgroupTaskRoomTaskParticipant.ts` → `90b744fa…`）、
  `rfc359-w27`（`query.ts` → `294f0a59…`）、`rfc359-w39`（`query.ts` → `16726331…`）。guard-manifest 刷新 8 个改动守卫的行数并登记新守卫。
- **对拍**：设计门以差分捕获在两个引擎上跑 84 个读（上列 AC-2 全部），与 HEAD 比较：结果 84 / 84 相同；语句逐条相同（SQLite 80 / 84、PostgreSQL 75 / 84），
  差异只有实时受众的 4 个读（`hasMembership` 的整行投影）与 PostgreSQL 概览的 5 个读（`Promise.all` 并发到达次序，多重集相同）。实现门用同一捕获复验。
- **集中验证**：tsc、eslint（改动文件 `--max-warnings 0`）、prettier、`depcheck`（4963 → 4964 个模块，0 违规）、`lint:promises`、`architecture:report --gates`
  （基线逐字相同；报告 `publicSurfaces` 782 → 776、跨 context import 8221 → 8228 为 bootstrap 新取用）、后端全量（每块独立 home）、PostgreSQL 抽相关文件。

## 3. 偏离与余项

- **偏离**：无。片段与读以入参交入，不新增 facade、不越 DAG（task-execution → collaboration 不取任何名字；collaboration 不取 task-execution 的新类型）。
- **余项**：S17 第 12 批（工作组任务房，11 条）、W4-E8（4 条）、S15 余下两条（`docVersions` | `taskRouteOperations.ts`、`committedEvents` | `autoDispatch.ts`）。
  RFC-654 的 `TaskMembershipFactsPort.hasMembership`（绑定端口）与本 RFC 的 `TaskMembershipCheck`（函数引用）描述同一个 owner 事实，实现都是 collaboration 的
  `hasMembership`；实时事实在 provider core 里按库句柄构造，用函数引用与 RFC-658 / 665 的“工厂引用”同形，此后若合并另立。
  `application/ports/taskAuthorization.ts` 的同步孪生 `TaskAuthorizationParticipantInTx` 已无使用方（随 W4 pair-deletion 删）。

## 4. RFC-294 演进

- **本步承担**：S17 收门条目（模块账本 17 → 16）；S17 的做法与退出门改为不设读模型登记（owner 经 composition 交出同语句片段、消费方读模型装配期组合）；
  design §12、§14 该行同步。S17 余第 12 批，退出门（两份账本为空）随它与 W4-E8、S15 达成。

## 5. 设计门记录（2026-12-09）

派生只读 subagent（只审功能）在 `f71495a1` 加 RFC-675 候选的临时副本里按本设计完整改写（120 个文件：生产 31、用例 73、辅助 14、账本 2），跑了 tsgo、eslint、prettier、
depcheck、lint:promises、`architecture:report --gates`（门基线与基线逐字相同）、RFC-653 扫描与 RFC-673 普查（都不变）；约 730 个相关用例文件在 SQLite 上、54 个在两个引擎上通过；
84 条读在两个引擎上的差分捕获（语句文本、绑定值、行数与结果）：结果 84 / 84 相同，语句 SQLite 80 / 84、PostgreSQL 75 / 84 逐字相同（差异只在实时成员判断改用
`hasMembership` 选整行、谓词与 `LIMIT 1` 不变，以及 PostgreSQL 概览四个计数并发到达的次序），单语句仍是单语句。结论：A 案通过，应修 6 条、无阻断，全部采纳：

- **应修 1**：§1 / §2 留给设计门填——补全：撤回 task-execution public 的授权类型（否则 `unconsumed-public-symbols` 门 0 → 2 红）、composition 的绑定函数改名与 memory 装配里的门读绑定、
  只在运行期才红的 12 份锁、guard-manifest、`scripts/perf-sweep.ts`、provider core 的取用。
- **应修 2**：AC-2 写明 SQL 文本除实时成员判断外逐字相同、PostgreSQL 概览语句的次序是并发到达而非改动。
- **应修 3**：W57 的文件级过滤 `/\btaskCollaborator/` 须放宽到 `/\b(?:taskCollaborator|TaskMembershipSubquery|memberTaskIds)/`，否则析取检查命中 0 而红。
- **应修 4**：§0 第 2 条定为新文件 `collaboration/infrastructure/taskMembershipSubquery.ts`（守卫与 W57 有自描述的锚点，RFC-657 的探查不动）。
- **应修 5**：不拆批——先拆“普通读”一批不会动账本（`taskAuthorization.ts` 仍点名该表），还要两次改同几个文件、多一轮 CI。
- **应修 6**：RFC-294 的措辞（plan S17 的做法与退出门、2026-12-06 补注、design §12 与 §14 行）改为“owner 经 composition 交出同语句片段、消费方读模型装配期组合、不设登记”。
- **小项**：其余 16 条是“只读写单一 owner 表”而非“单表”；AC-1 的“点名”按门的判据（注释里提到表名不算）；RFC-654 的 `TaskMembershipFactsPort.hasMembership` 与新的
  `TaskMembershipCheck` 同一事实两种形状（provider core 先于装配闭包构造实时事实，记为余项）；`TaskAuthorizationParticipantInTx` 同步孪生无人用；标题“S17 收门”不代表 S17 完成
  （第 12 批 10 条仍在）。守卫 18 种变异全部变红。

## 6. 集中验证（2026-12-09）

- 候选 = 设计门的模拟补丁原样套用在 `cc144921`（RFC-675 之后，无冲突），另刷新 guard-manifest 行数，并订正 proposal / design 里余项的计数（第 12 批 10 条）。
- 静态：tsgo 0 错；改动文件 eslint `--max-warnings 0`、prettier 通过；`bun run lint:promises` 通过；`bun run depcheck` 4,964 个模块、0 条违规。
- 后端全量（SQLite，`--isolate`，四块加两个重文件，每块独立 home 与临时目录）：3,333 个用例文件、28,114 例通过、0 失败；真实 home 无残留。
- 双引擎（SQLite + PostgreSQL 17.12，一次性容器，已删）：改动的 62 个双引擎用例文件，884 例通过。

## 7. 实现门（2026-12-09）

派生只读 subagent（只审功能），结论：通过，无阻断；应修 1 条（只涉及用例）已处理。

- **应修 1**：本批新增的两处“把收到的片段转交读模型”没有用例钉住——`taskCatalogSources.ts` 交给 `/api/task-catalog` 的列表页、`providerRuntime.ts` 交给
  `/api/tasks/:id/children` 的子任务读：换成别的片段（例如空成员集），经真实 bootstrap 的 300 个 HTTP 应答里目录有 42 个变了（协作者与观察者看不到共享任务）、子任务路由少了 4 个，
  而新守卫与 557 / 184 个相关用例文件都绿。已改：守卫 ④ 钉住三处转交（列表页、概览、子任务读）；⑥ 在两个引擎上经真实的目录源组合列表，断言 owner、协作者、观察者、陌生人各自看到的任务；
  两种变异现在都红（目录：锚点与行为都红；子任务：锚点红）。
- 其余结论：361 条读在两个引擎上结果 361 / 361 相同，语句计数处处相等（单语句仍单语句）；语句文本只有实时成员判断（整行投影，谓词与 `LIMIT` 不变）与 PostgreSQL 概览的并发到达次序不同；
  各读模型都从 bootstrap 拿到 collaboration 的真实片段，无桩、无默认值、无模块状态；同一进程两个应用 300 次交错请求与 HEAD 相同、互不泄漏；架构报表门与 HEAD 相同；
  守卫对请求的与另加的变异全部变红；73 个改动的用例文件没有一个少了用例或断言。
