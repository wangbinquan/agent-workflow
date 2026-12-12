# RFC-692 设计：任务取消与删除的用例归位 application

落点：task-execution 的 `application/`（用例）、`application/ports/`（读端口、会话、运行器、存储与依赖）、`domain/`（清理计划的类型）、`infrastructure/`（读端口、会话与存储的实现、依赖工厂）。
RFC-294 S15 第八批（2026-12-11 补入清单）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **范围**：取消（`childTaskLifecycleParticipant.ts:689-992`）与删除（`taskDelete.ts` 整个文件）一个 RFC，约 630 行、15 个错误构造点、2 个事务作用域。
   - **取消与续跑不共用助手**（调研逐行核对）：两者只共用 import、参与者工厂 `createChildTaskLifecycleParticipant`（`:999-1040`）与工厂的依赖类型；移走取消的半边、把参与者的 `cancel`
     成员改绑 application 的用例，续跑原样、不重复代码。续跑与 repo 准备重试是下一批（共这个文件，必须串行）。
   - **不立入口模块**：两条路径在 HEAD 都没有延迟 import（`modules/task-execution` 下没有 `await import(`），用例照 HEAD 静态绑定；加延迟 import 会改变载入与微任务时序。
   - **删除的启动恢复不随本批**（`taskDeleteRecovery.ts` 的 `recoverInterruptedTaskDeletes`）：它属于恢复与维护一族，交 2026-12-23 的对账定段；它与删除共用 `cleanupDeletedTaskResources`、
     计划类型与帧的形状，收尾事务在 HEAD 与删除的事务重复——记为余项。
   - 测试取 HEAD 签名的助手（以生产工厂构造）：`tests/helpers/cancelEngine.ts`（17 个导入者）与 `tests/helpers/taskCancellation.ts`（14 个）改在生产依赖工厂上重写、保留 `beforeStatusCas` 与
     位置参数；删除补 HEAD 签名的 `deleteTask(db, taskId, options)` 包装。
2. **形状**（调研逐笔核对，设计门按整批模拟定稿）：
   - **取消**：`application/taskCancel.ts` 的 `cancelTaskProjection(dependencies, taskId, cause, options, context?)`（逐字随迁）。
     - **预约**：`slots.reserve(taskId)` 转交 `reserveTaskReviewMutationSlot`（进程内的评审变更队列，S20 的模块状态，不改那个文件），在用例里同步、第一条（HEAD `:720`）。
     - **读端口**（根句柄）：`pruneSource(taskId)`（R1，交回查询本身）、`pruneDecision(candidate)`（P1，闭包取 `persistence.terminalWorkspacePrune`；`resolveTerminalWorkspacePruneDecision`
       还被 `taskLifecycle.ts:485` 与 `taskRuntimeLifecyclePersistence.ts:195` 取用，留在 infrastructure）。
     - **运行器**：`serializable(body)` 内联 `withSerializableTaskExecution(db, async (tx) => body(session(tx)))`（PostgreSQL SERIALIZABLE、40001 / 40P01 重放整个回调；SQLite 即 `transaction`，
       BEGIN IMMEDIATE、BUSY 重放至多 3 次）。外层最多 8 次的重试循环、预算检查（`attempts++ >= 8` 再 409 `cancel-transition-starved`）、只在 `task-cancel-raced` 上重试，逐字在用例里。
     - **会话**（10 个成员，各为 HEAD 的一次调用；非 async，交回查询本身）：`findTask`（T1）、`stampCascadeOrigin`（T2）、`findOwner`（T3）、`revokeOwner(owner, updatedAt)`（T4；用例在 `tokenForOwner` 之后、调用前紧挨着
       取 `Date.now()`）、`cancelStatus`（T5）、`listCancelableRuns`（T6）、`cancelRun`（T7，节点运行的比较并交换写入协议）、`terminalizeIntents`（T8）、`listCancelableChildren`（T9）、
       `appendLifecycleTransition`（T10）。写语句保持 `.update(<标识符>)` 的写法（s14 与 RFC-328 的扫描只认标识符实参）。`revokeOwner` 绑 `owner.taskId`（所有者行按 `taskId` 读出，
       值相同，黄金 0 差异）。
     - **其余依赖**：`publishAfterCommit`（R2）；停止端口（`tokenForTask` / `tokenForOwner` / `requestStop` / `awaitStopped`，以 domain 的 `OwnershipToken` / `OwnershipTuple` / `TaskStopCause`
       给出结构化类型——application 不能点名 `ProviderTaskExecutionModule`）；所有权取既有端口的 `Pick<TaskOwnershipPersistence, 'read' | 'markRecoveryRequired'>`。
     - **跨尝试的闭包状态照 HEAD**：`stopToken` 只在 `:756` 取一次、之后 `??=`；`revokedRevision` 在事务里赋值、从不重置（回滚的尝试留下的值带进后续尝试）；清理判定在循环外算一次
       （已盖认领时每次比较并交换都失手、最终饥饿 409）。
     - **参与者**：`createChildTaskLifecycleParticipant` 的 `cancel` 成员改调用例（依赖由新存储的工厂 `createTaskCancelDependencies({ db, persistence, stop })` 造）；`children` 端口与成员签名
       不变，所有调用方不改。
   - **删除**：用例 `deleteTask(dependencies, taskId, options)` 进 application（`application/taskDeletion.ts`；设计门可按 RFC-682 的布局改落 `application/taskRoutes/`），清理计划类型
     `DeleteCleanupPlanV2` / `DeleteWorktreeTarget` 进 domain（`taskDeleteRecovery.ts` 与 `rfc370-task-deletion-effects:29` 改取）。
     - **存储**（根句柄）：`queries()`（既有端口 `createTaskDeletionQueries`）、`maintenance()`（既有 `TerminalMaintenanceStore`）、`transaction(body)`（内联 `databaseSessionFor(db).transaction`；
       SQLite BUSY 重放至多 3 次，PostgreSQL 的 `transaction` 不重放）、`afterDeletedCommit(ids)`、`cleanup(plan, effects)`（实现门 N3 订正：原写 `cleanup(plan)`）、`announceDeleted(audience)`（帧逐字）。`projectStoredTaskRepositorySurface`
       由 application 直接取（它不在 `PERSISTENCE_SURFACE`，`tests/architecture/rfc294Gates.ts:421-422`；先例 RFC-685 `reviewDecision.ts:50`），设计门核对。
     - **会话**（设计门定稿，4 个成员；设计门 S4）：`assertClaim`、`participants()`（在 `assertClaim` 之后、HEAD 的位置造删除参与者与 collaboration 的参与者，交回 `{ deletion, collaboration }`，
       两者都是 application 的端口类型；`cascade`、`status`、`members`、`deleteFeedback`、`ancestors`、`deleteRoot`、`recomputeAncestors` 照 HEAD 在这两个参与者上调——拆成会话的转交成员
       要么得在会话里存可变状态，要么每个成员各造一次参与者，改变黄金记着的工厂位置与次数；变异 D19“参与者提前造”由黄金与守卫抓）、`observeDeleted`（只在给了观测时存在，`ancestors` 的读照旧
       是有条件的）、`finalizeClaim(claim, now)`。
     - **其余依赖**：执行许可（`getTaskWriteSem(taskId).acquire()` 在 application 里原样可见，`finally` 释放）、`activity`、`effects`。
     - **绑定**：应用层工厂的 `deleteTask` 端口不变，组合根绑用例与存储工厂，不加控制流（`rfc682` 守卫 `:662`；工厂与组合里不出现语句标记，`:263-281`、`:545`）；`DeleteTaskResult` 无消费者，
       删除；用例的结果用删除端口文件里结构化的 `TaskDeletionResult`——不取公开的 `TaskRouteDeleteResult`：`rfc476` 钉着删除实现不取本模块自己的 `public/`（`:42`、`:369-374`，改指用例后
       照样成立；设计门 S5）。清理计划类型进 `domain/taskDeleteCleanupPlan.ts`。
   - **两处 HEAD 注释订正**（不改行为）：`:816-818` 说“已取消的子任务”盖戳分支只在竞争里走到——不对：父任务的活驱动级联经调用节点时这是常规路径（引擎的 `cancelChild` 先以 `parent-cascade`
     取消子任务，父的递归再看到它已 `canceled`；`childCallNodeExecution.ts:164-169`、`runChildCallNode.ts:367-374`）；`taskDelete.ts:238-242` 说 PostgreSQL 在串行化失败时重放回调——删除用的是
     `transaction`，只在 SQLite 上重放（`databaseTransaction.ts:264-321`、`:349-361`）。迁移时随文订正。
3. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；无 `ORDER BY` 的读（T6、T9；删除的 `workspaces`、`nonTerminalDescendant`、成员、级联 CTE）的次序原样（它们决定比较并交换、
     级联与 409 文案里的子任务）；
   - 取消的预约在第一个 await 之前；临界区只包重试循环，R1、P1 与停止令牌的读在预约之后、临界区之外，停止等待与级联在释放之后；删除的写信号量在事务之前取、`finally` 释放；
   - 时钟：取消 `:842`（只在有已认领的所有者时）、`:860`、`:964`，计时器 `:953`（5 秒）；删除的认领 `Date.now()`、`ulid` 认领 id 与收尾的 `Date.now()` 在存储与认领协议里原样；
   - 错误构造点原样（取消 5、删除 10；RFC-662 按码计，八个码只出自这两个文件，迁移后零漂移）；协议内部的拒绝留在协议里；
   - 已提交事件（T10）、提交后发布（R2）、RFC-633 的事实提示（节点运行写入协议里）、删除的 §7.2 观测钩子、`task.deleted` 帧与它们的次序原样；
   - `markRecoveryRequired` 在提交之后的过时抛错照旧可观测；
   - 行类型：application 不取 `PersistenceTables`；不加模块级状态（RFC-673）。
4. **文件布局**（设计门定稿）：

   | 文件                                              | 内容                                                                                |
   | ------------------------------------------------- | ----------------------------------------------------------------------------------- |
   | `application/taskCancel.ts`（新）                 | 取消（逐字）                                                                        |
   | `application/ports/taskCancel.ts`（新）           | 会话（10）、运行器、读端口（2）、停止、预约、所有权、依赖、选项、结构化行与事件类型 |
   | `infrastructure/taskCancelStore.ts`（新）         | 语句逐字、`NODE_CANCELABLE_STATUSES`、依赖工厂、双向类型检查                        |
   | `infrastructure/childTaskLifecycleParticipant.ts` | 去掉取消的半边与只给取消用的 import；参与者的 `cancel` 改调用例                     |
   | `application/taskDeletion.ts`（新）               | 删除（逐字）                                                                        |
   | `application/ports/taskDeletion.ts`               | 加存储、会话与依赖                                                                  |
   | `infrastructure/taskDeletionStore.ts`（新）       | 存储与会话的实现、依赖工厂                                                          |
   | `domain/`                                         | 清理计划类型                                                                        |
   | `infrastructure/taskDelete.ts`                    | 删除                                                                                |
   | `composition/taskRouteOperations.ts`              | 删除改绑用例与存储工厂（无控制流）                                                  |
   | `.github/workflows/windows-platform.yml`          | `:395`、`:852` 两处路径清单加新文件（`rfc473`、`rfc474` 要求清单里的路径都存在）    |

## 1. 盘点（调研于 HEAD `ced721404`）

- 取消的调用链：路由 / MCP 的取消（`application/taskRoutes/taskRouteOperations.ts:246-261` → `digitalEmployeeExecution.ts:658-669`）、数字员工的 `routes.tasks.cancel`、重试的级联
  （`taskRouteOperations.ts:143-153`）、`TaskCancellationCommand`（`composition/providerRuntime.ts:189-197`：触发器、融合、宿主任务、资源与空闲两个回收器）、引擎的 `cancelChild`
  （`composition/runtimeAssembly.ts:31-33`）、递归（`:975-981`）——都到参与者成员 `:1003-1016`。语句 R1、P1、T1～T10、R2、W1（调研 §1.1 的表）；错误 `:776`、`:807`、`:826`、`:856`、`:895`。
- 删除的调用链：`DELETE /api/tasks/:id`（`taskRoutes.ts:418-440`）与 MCP `delete_task`（`taskTools.ts:362-383`）→ 应用层工厂的 `delete`（`:262`）→ 组合根 `composition/taskRouteOperations.ts:192-202`。
  错误 `:112`、`:116`、`:130`、`:136`、`:147`、`:160`、`:173`、`:255`、`:258`、`:272`。
- 不在 CI 里的分支：取消——已有清理认领的饥饿、`tokenForOwner` 回退、撤销失手、意图终结无断言、停止超时与标记的两种结果、级联的两种吞错、节点运行比较并交换失手、盖戳分支未单独断言、
  两个引擎的事务重放；删除——经 `deleteTask` 的 404 与 `{status}` 细节、父行缺失、活跃成员、自有挂载行与去重、认领拒绝、事务内的认领 / 404 / 级联不符、写锁在抛错时的释放、帧在清理之后、事务重放。
- 推送上取消与删除的套件只跑 SQLite（`tasks.test.ts` 的 HTTP 取消格例外，进了推送的 PostgreSQL 门清单）；PostgreSQL 半在夜间。

## 2. 测试策略

- **新守卫** `tests/rfc692-task-cancel-delete-application-boundary.test.ts`：落位（`taskDelete.ts` 不在、无转出、取消的名字不在参与者文件）；分层；语句只在读端口、会话与存储；运行器一处转交、
  回调内联；取消的预约是第一条且同步；重试循环与预算；删除的信号量与 `finally`；时钟的个数与位置；按函数的错误构造点；参与者 `cancel` 的改绑；负对照；语料下限与 guard-manifest 一行。
- **入库黄金** `tests/rfc692-task-cancel-delete-goldens.test.ts`（HEAD 录、候选重放）：经参与者的 `cancel`、HEAD 签名的取消包装（`beforeStatusCas` 场景）、路由操作的 `cancel`（命令日志、身份与
  重读 404）与 `delete`（实现门 N3：黄金只经路由操作的 `delete`；HEAD 签名的删除包装 `tests/helpers/taskDelete.ts` 由 7 个行为套件覆盖）；可选各一次经引擎的 `cancelChild` 与提供方的取消命令。记录结果、语句流（连同 BEGIN / 隔离级别 / COMMIT / ROLLBACK）、行差、已提交事件身份、
  端口调用及其前的语句数（预约、清理判定、每次停止端口调用连同原因、所有权读 / 标记；`isActive`、许可的取 / 放、效果、collaboration 与观测、帧；发布及其句柄）、时钟与 id、日志。
  - 可编排的钩子补 CI 走不到的分支：清理策略假件（已盖认领 → 饥饿）、停止端口假件（有无令牌、`tokenForOwner` 回退、超时且有无已撤销的所有者、`requestStop` 时删除或终结子任务以触发吞错）、
    `beforeStatusCas`（竞争与饥饿）；许可假件（`acquire` 时翻转状态、删根、插子任务或推进认领，记录抛错时的释放）、编排的效果（`pending`）、预先认领的树、活跃成员与自有挂载行。
  - 设计门补的覆盖义务（S3）：无 `ORDER BY` 的读（可取消的节点运行与子任务、后代遍历、工作区、级联查询）只有在夹具的行**不按 id 次序**插入时才看得出重排——世界按乱序插行（变异 M15 / M16
    排序、反转级联由此被抓）；加一个没有挂载行的成员任务（`d-legacy`），走到删除退回存储的仓库面的分支（`owned.length > 0 ? … : projectStoredTaskRepositorySurface(…)`；变异 D11）。
  - 走不到的分支（设计门 S3c，如实记载）：删除的“父行缺失”（`tasks_parent_task_id_tasks_id_fk` 级联删除，`schema.ts:1121`，守卫性的）；撤销所有者失手只能在 SQLite 上以同连接的同步写造出
    （PostgreSQL 的 SERIALIZABLE 下并发写表现为 40001 重放，那个场景的 PostgreSQL 半边不注入）；PostgreSQL 上每次尝试前都改状态的写者最终以 10 次串行化尝试后的原始 40001 收场，而不是 409
    `cancel-transition-starved`——HEAD 的行为，黄金记着。
  - 录制风险：真实的 5 秒停止计时器——设计门定为只在录制里给 `setTimeout` 打补丁：记下延时，只在编排的停止永不结束时让 5,000 毫秒的计时器立即触发（快计时器与做 PostgreSQL I/O 的钩子赛跑
    曾让第一次录制不确定；生产不改）；无 `ORDER BY` 的读（PostgreSQL 关 autovacuum、一场景一个世界）；遮蔽 `Date.now()` 与认领
    ULID；两个引擎的竞争结果不同（SQLite 只能经同连接的钩子写，PostgreSQL 的并发写表现为 40001 重放）；模块级变更队列没有复位钩子，黄金靠每次调用都走完（实现门 N3 订正：原写“场景之间清空”）；`visibleUserIds` 是 Set，记录时排序；清理用编排的效果、不碰
    文件系统；RFC-681～689 的规矩（驱动层时钟读不计、Buffer 先解码再遮蔽、多重集合窗口、`\b` 遮蔽、连接分类、日志级别、录完跑 prettier、一次性钩子在每次录制开始时清）。
- **原样重放**：RFC-682 的黄金（W01 钉着删除的语句流）、RFC-681 的黄金。
- **行为套件**（两个引擎）：调研 §3 列的取消与删除套件；时序敏感的（`review-cancel-concurrency` 等）不以重跑掩盖。
- **随改的锁**：`tests/architecture/rfc328TaskExecutionLedger.ts`——在 `:399` 之前给 `taskCancelStore.ts` 一个显式的块，交回 HEAD 的分类（control-revision / continuation-admission /
  `task-lifecycle-revision-and-provider-transaction-cas` / `CanonicalControlTransaction`）：HEAD 上 5 条被移的账本项（任务写 ×2、所有者写、节点运行协议的两条调用方项）都挂在
  `childTaskLifecycleParticipant.ts#runCancelTransaction` 下，靠的是名字里的大写 “C” 躲过 `/cancel/`；按本设计的成员名，`revokeOwner` 会被 `:407` 的可调用名规则、`cancelStatus` 与 `cancelRun`
  会被 `:576` 的 `/cancel/` 归成 terminal-control（换了谓词与证明），而没有测试断言子类型、改变不会被发现（设计门 S1；显式块后 108 项、0 未知、分布不变：14 continuation-admission /
  14 terminal-control）；网关规格（`:748`）改指 `application/taskCancel.ts#cancelTaskProjection`；
  `scheduler-audit-s14-tasks-status-blind-write-inventory`（只 `:55`、`:101` 要改，`:192`、`:222` 不动）；`fixtures/rfc395-direct-write-ledger.json` 加 `"helpers/taskCancelDeleteGoldens.ts":
"native-persistence-protocol"`（黄金助手两处同事务的竞争钩子直接写 `nodeRuns`；`tests/architecture/rfc395-fixture-direct-writes.test.ts:29` 在核心层、迁移模式不匹配它，漏了推送即红；设计门 S2）；
  guard-manifest 里 rfc671 那一行在 HEAD 就记错了行数（1576，文件 1568 行），随改订正；`rfc359-w8-runtime-participants-conformance:626-647`（改指 application，预约的钉按端口调用重写）；
  删除的 7 个导入文件与 `rfc476`、`rfc526`、`rfc359-t7c`、`rfc671`、`rfc370-task-deletion-root-bindings`、`rfc510` 的文本锁；RFC-653 下限（预计 +2 作用域 / +6 入口声明 / +2 转交）；RFC-624 新规则
  `RFC692_RULE`（旧路径 `infrastructure/taskDelete`，参与者文件的三个取消名字禁取）；guard-manifest；池文件重生成；`windows-platform.yml` 两处。不动：RFC-662 预言、`rfc626-*` 的注释（动了会把 CI
  推到完整档）、续跑专用的文本锁。

## 3. 偏离与余项

- 无偏离。
- 留下的过时注释：`e2e/task-lifecycle-gates.spec.ts:13`、`:351` 与引用参与者行号的结算注释（动 e2e 与 `rfc626-*` 的注释会把 CI 推到完整档，照设计不动）。
- 余项：续跑与 repo 准备重试（下一批，连同 RFC-681 留下的两个守卫与续跑的死导出）；删除的启动恢复与它重复的收尾事务（恢复与维护一族，2026-12-23 对账定段）；删除的命令上下文（W9-C2，排在本批之后）；
  评审变更队列的模块状态（S20）。

## 4. RFC-294 演进

S15 第八批：任务取消与删除进 application，`taskDelete.ts` 删除；task-execution 的路由操作在 infrastructure 只余续跑与 repo 准备重试（下一批）。

## 5. 设计门（2026-12-11；派生只读 subagent，只审功能；在发布的 RFC-687〔`1ac7db6`，代码即 `6f65373a`〕上按整批模拟）

- **结论**：通过，无阻断项；5 条应改（都是设计文档的缺口，形状本身无功能缺陷）与细项已并入 §0–§3。模拟补丁 42 个文件（新增 11、删除 1、修改 30，+7,167 / −770），在 `1ac7db6` 与
  origin/main `4f098d3bb` 上都干净合入。
  - S1 RFC-328 账本的子类型会被悄悄改掉（显式块保持 HEAD 的分类）；S2 直接写行账本漏了新黄金助手（推送即红）；S3 黄金的覆盖义务（乱序插行、没有挂载行的成员任务、走不到的分支与 5 秒计时器的
    录制）；S4 删除会话的形状（4 个成员，参与者整体交回）；S5 结果类型不取本模块的 `public/`。
  - 细项：行号（`windows-platform.yml` 是 `:395` / `:852`；s14 只 `:55`、`:101`）；guard-manifest 里 rfc671 的旧行数；`revokeOwner` 绑 `owner.taskId`（值相同）；留下的过时注释；
    `tasks.test.ts` 在 PostgreSQL 上 “GET /:id/diff includes untracked files” 负载约 15 时失败一次（5 秒的 repo 准备期限；环境性的，与本批无关，记录在此）。
- **对拍**：入库黄金 20 个场景、每个引擎 45 次调用，HEAD 录、候选重放，完整记录深比较 0 差异（HEAD 对 HEAD、候选对候选也 0 差异；负载下 SQLite 10 / 10、两个引擎 4 / 4，最终夹具 41 / 41）。
  记录：SQLite 1,269 条语句、BEGIN / COMMIT / ROLLBACK 97 / 61 / 36、旁路事件 769、错误结果 24、行增 / 删 301 / 210、时钟 / id 117 / 9、`task.deleted` 帧 19；PostgreSQL 1,681 条（根 112、
  事务 1,569）、117 / 80 / 37（76 个串行化）、713、25、301 / 163、104 / 9、13；两个引擎都是 9 个计时器（全部清除）、39 次预约的进出、26 次发布、许可 8 / 8。经参与者的 `cancel`、HEAD 签名的取消
  包装、路由操作的 `cancel` 与 `delete`、引擎的 `cancelChild`、提供方的取消命令。HTTP 与 MCP（POST cancel、DELETE、`cancel_task`、`delete_task`）每个引擎 10 次调用，遮蔽每次运行的 app home
  路径后 0 差异。行为套件 107 个文件（含 RFC-681～689 的黄金）：SQLite HEAD 1,476 / 1,476、候选 1,490（唯一的败是加 guard-manifest 行之前的检查，补上后通过）；两个引擎 HEAD 2,297 / 2,297、候选
  2,311 / 2,311；RFC-681、682 的黄金原样重放。
- **门的计数（HEAD → 候选）**：RFC-653 615 / 204 / 81 / 25、0 → 617 / 210 / 83 / 25、0（正好 +2 / +6 / +2，下限随之收紧）；RFC-673 235 不变；RFC-662 2,472 不变、预言相同；
  `architecture-report --gates` 退出 0（模块分层、`backend-value-scc`、上下文 SCC、application 直接副作用 0；task-execution 组合的控制流 9；不可达 4）；RFC-624 规则 50 → 51；guard-manifest
  486 → 487；s14 状态 / 非状态写 10 / 14 不变（参与者 2 → 1、取消存储 +1）；RFC-328 账本 108 项、分布不变；depcheck 5,024 → 5,029 个模块 0 违例；池文件只读池 814 → 815；启动静态闭包
  严格 2,998 → 3,001、保守 3,016 → 3,019（得取消与删除的用例与存储，失 `taskDelete.ts`）；tsgo、eslint（36 个 TS 文件）、prettier、`lint:promises` 无问题。
- **后端全量**（SQLite、提交后的副本）：3,329 个文件、28,769 个用例，28,629 过 / 138 跳 / 2 败——`rfc321`（副本没有 git 历史，HEAD 副本同样失败）与 `rfc395-fixture-direct-writes`（即 S2，补上后
  复跑通过）。
- **测试与变异**：新守卫 13 个用例（1,273 行，语料下限 3,000，每条判据带负对照）；入库黄金 `tests/rfc692-task-cancel-delete-goldens.test.ts`（助手 `tests/helpers/taskCancelDeleteGoldens.ts`、夹具
  `tests/fixtures/rfc692-task-cancel-delete-goldens.json`）。变异 51 个，全部在推送上被抓、0 个只在夜间、0 个漏；既有套件单独抓 17 个。只有守卫抓的：M05、D15、D17（设计门写“任何可达执行里行为等价”；实现门 N3 订正：M05 并不总等价——外层两次尝试之间有第三方以同一纪元撤销所有者、随后停止等待超时，HEAD 仍会读到并以
  `terminal-stop-timeout` 标记所有者〔`revokedRevision` 从回滚的尝试里留下，`application/taskCancel.ts:60`、`:125`、`:194`〕，变体两样都不做；今天没有测试造得出这个交错，逐字随迁、守卫是唯一的锁，接受）、M20
  （模块分层门按构造也抓）、M32（只在 PostgreSQL 上可见，夜间黄金也抓）；推送上只有黄金抓的：M26、M27、D12、D14。
- **模拟相对设计的偏离**（已并入上文）：S1 的显式账本块、S2 的直接写行账本项、S4 的 4 个成员的删除会话、S5 的 `TaskDeletionResult`；domain 文件名 `domain/taskDeleteCleanupPlan.ts`；停止端口就是
  注册表对象本身；`windows-platform.yml` 两处清单加 `application/taskCancel.ts` 与 `infrastructure/taskCancelStore.ts`；`application/ports/taskDeletionCollaboration.ts` 的头注释随改；
  rfc671 的 manifest 行订正。

## 6. 集中验证（2026-12-11；提交后的副本：叠在 RFC-693〔`c73933c71`〕与重放累加修复〔`3667c39bf`〕之上，RFC-692 一个提交，41 个路径）

- **候选**：设计门补丁 3-way 合到 RFC-693 的候选上，冲突只在共享计数（RFC-624 的规则列表与 `toBe` 计数——3-way 合并把两边相同的 “50 → 51” 吞成一处，手工改为 52；RFC-653 下限按两批相加
  620 / 219 / 86 并在叠合候选上实测；guard-manifest 两行都留、只同步改过的守卫行数；池文件重生成）。随后两次重叠到已发布的 RFC-693 终版与重放修复上，RFC-692 的差异逐字不变。
- **静态**：tsgo、eslint `--max-warnings 0`（36 个后端 TS 文件）、prettier（41 个文件）、`lint:promises` 无问题；depcheck 5,037 个模块 0 违例；`architecture:report --gates` 退出 0（模块分层、
  `backend-value-scc`、application 直接副作用、`unconsumed-public-symbols-task-execution` 0，不可达 4）；RFC-653 全仓扫描连同重放累加规则 61 / 61（新回调没有向回调外累加）。
- **后端全量**（SQLite、`--isolate --randomize`、三路并行，叠在 RFC-693 候选与重放修复上）：3,332 个文件、28,819 个用例，28,679 过 / 138 跳 / 2 败——`rfc321`（副本没有 git 历史）；
  `rfc167-dynamic-workflow-engine` 的 “approve: snapshot swap …” 在 5 秒的轮询期限到时任务仍是 `running`（5.27 秒；那一刻机器负载 25～30、10 核，两个门的测试进程与三路全量同跑），同一个文件在同一候选上
  单独跑 29 / 29——判为负载造成的超时，不是本批的缺陷（失败形态是轮询期限，没有错误、没有错的终态）。RFC-695 的全量（叠在本批之上）里同一条又在 5.31 秒失败，于是在同一负载下交错测时（基线 `d6ec3bb` 对本批的叠合候选各 4 次）：基线 3.62 / 3.43 / 2.92 / 3.52 秒，候选 3.26 / 2.99 / 3.08 / 2.90 秒——没有回归，是这条用例本身在高负载下离 5 秒太近；按仓库规则修测试：`settleTask` 的上限 5 → 12 秒（到终态即返回，仍低于 CI 的 15 秒单用例超时；`972219eb`）。真实 home 下无遗留。
- **PostgreSQL**（`r681-pg`，17.12，两个引擎；在最终叠合候选上〔RFC-693 终版与重放修复之上〕）：设计门的取消 / 删除行为选集 107 个文件（含 HTTP 与 MCP、RFC-681～689 的黄金、新守卫与新黄金），
  2,312 个用例全过（971 秒）。
- **黄金重复**：SQLite 20 / 20（每次 21 个用例）；两个引擎、`autovacuum_naptime=1s` 下 8 / 8（每次 41 个用例）。

## 7. 实现门（2026-12-11；派生只读 subagent，只审功能；候选 `c5d064a`，行为的 HEAD 是 `ff937ae`〔即已发布的重放修复 `3667c39b`〕）

- **结论**：通过；无阻断、无应改，4 条细项（候选 `2bd3edb` 修了 N1、N2、N4，N3 订正在上文）：
  - N1：黄金的停止端口与所有权端口从不用 `this`——生产绑定若把这些方法从对象上拆下来（`infrastructure/taskCancelStore.ts:211`、`:217`），黄金看不出，只有守卫的文本检查抓（变异 K17：拆下所有权后，
    停止等待超时且撤销过所有者的取消在提交后抛 `TypeError`，HTTP 取消对已提交的取消回 500、级联被跳过）。补丁把停止端口换成 `ScriptedStop` 类、所有权端口转交自己的接收者；夹具原样 41 / 41，
    K17 让两个引擎的 C05 / C06 / C07 红，K25（拆下停止端口）让 SQLite 的 14 个取消场景全红。
  - N2：`scheduler-audit-s14-tasks-status-blind-write-inventory.test.ts:55` 写的会话成员 `markCanceled` 不存在，是 `cancelStatus`——已改。
  - N3：设计文字与代码的四处出入（`cleanup(plan, effects)`、黄金不经删除包装、变更队列无复位、M05 的“等价”说过头）——已订正。
  - N4：D05 的写争用注入在 `collaboration.members`，在建受众之前，黄金看不见“向 `deletedAudiences` 累加”的重放（变异 E16 推进外层数组：黄金与守卫都放过，只有 eslint `prefer-const` 与 rfc629 的
    重放累加规则抓；赋值式累加 `x = [...x, …]` 三者都放过）。补了 D07：注入改在建受众之后的 `collaboration.deleteFeedback`，在 HEAD（`ff937ae`）上录（SQLite 重放后每个受众各发一次帧；
    PostgreSQL 的 `transaction` 不重放，注入的 40001 原样抛出——与 D05 同理），夹具只多 D07、其余逐字不变。
  - 观察（不是发现）：存储以 `async (tx) => body(session)` 转交事务原语，比 HEAD 晚两个微任务提交——与 RFC-681 / 685 / 689 同形，在预约或写信号量里，任何运行都无差异。
- **对拍**（两个引擎）：黄金的入口（参与者的 `cancel`、带 `beforeStatusCas` 的 `cancelViaEngine`、路由操作的 `cancel` / `delete`、引擎的 `cancelChild`、提供方的取消命令）完整记录逐字段深比较 0 差异
  ——每个引擎 45 次调用：SQLite 1,269 条语句、BEGIN / COMMIT / ROLLBACK 97 / 61 / 36、错误结果 24、行 +301 / −210、时钟 / id 117 / 9、日志 8、`task.deleted` 帧 19；PostgreSQL 1,681 条（池 112、
  事务 1,569）、117 / 80 / 37（76 个串行化）、25、+301 / −163、104 / 9、6、13；两个引擎都是预约进出 39 / 39 / 39、发布 26（都在根句柄上）、许可 8 / 8、计时器 9（全清）、停止面 `tokenForTask` 35 /
  `tokenForOwner` 3 / `requestStop` 9 / `awaitStopped` 9 / 释放 4。完整守护进程应用上的 HTTP 与 MCP（POST cancel ×6、`cancel_task` ×3、带确认的 DELETE ×8、`delete_task` ×4，每个引擎 21 次）0 差异。
- **门的计数**：`architecture:report --gates` 退出 0、计数与已知清单相同；模块分层 / 值 SCC / application 直接副作用 0；task-execution 组合控制流 9、不可达 4；RFC-653 618 / 213 / 84 / 25 / 0 / 0 →
  620 / 219 / 86 / 25 / 0 / 0（等于下限）；RFC-673 235；RFC-662 2,472、预言相同（取消 5 + 删除 10 个点）；RFC-624 51 → 52；guard-manifest 487 → 488（改过的守卫行数都等于 `wc -l`，rfc671 那一行订正）；
  RFC-328 108 项、0 未知、14 / 14，5 条被移项保持 HEAD 的分类、网关指向 `application/taskCancel.ts#cancelTaskProjection`；depcheck 5,032 → 5,037；池文件只读池 816 → 817；tsgo、eslint、prettier、
  `lint:promises` 无问题。
- **跨尝试的闭包状态**：与 HEAD 相同（`stopToken` 一次取、之后 `??=`；`revokedRevision` 从不重置；清理判定只算一次）；C13 的 PostgreSQL 串行化重放与 SQLite 写争用重放里 `tokenForOwner` 只调一次、
  重放复用令牌；RFC-653 扫描两边 0 处外层累加，新回调（`taskCancel.ts:93`、`taskDeletion.ts:207`）都在作用域里（扫 E16 与 K12 的变体各报 1 条，证明扫得到里面）。
- **变异**（40 个，在 `c5d064a` 上）：全部在推送上被抓、0 个只在夜间、0 个漏；守卫 33、SQLite 黄金 35、夜间 PostgreSQL 黄金 36、既有套件 13、eslint 4、推送的 PostgreSQL 门 1（K03）、rfc629
  （扫变体）K12 与 E16。推送上只有黄金守住存储的谓词与取号（K14、K21、K23、E07）；推送的 PostgreSQL 从不走删除、只有 `tasks.test.ts` 的 3 个 HTTP 取消格碰取消——这是既有 CI 的设计。
- **确定性**：ULID 按首次出现编号、墙钟 `\b` 遮蔽、PostgreSQL 运行时自己的时钟读排除；无序读的行乱序插入（C01、C11、D02），每个场景冻结 autovacuum；钩子、注入的争用与快计时器标记每次录制开始时复位；
  `setTimeout` 补丁录制之外无作用（`--isolate` 每次新全局）；`LOG_LEVEL` 钉住；启动预热的只有澄清历史索引，记录的路径不读它；夹具在夜间计划的 PostgreSQL 隔离单元里排在 9 个文件之后通过；
  `--coverage` 41 / 41、四个新文件行覆盖 100%。强行放进非隔离的共享 PostgreSQL 批里，语句、事件、行与结果都相同，只丢日志行（每个黄金装自己的进程级日志写入器）——黄金不能入批，分析器把它隔离是对的。
  残余风险：C11 的释放与真实的 5 秒计时器赛跑（负载 55 时 PostgreSQL ≤ 2 秒）；变更队列无复位（N3）。
- **测试运行**：黄金两个引擎（候选与带黄金文件的 HEAD）各 41 / 41；HTTP / MCP 探针两个引擎 2 / 2；CI 核心 SQLite 87 个文件经运行器 9 个单元 1,163 / 0；夜间形态两个引擎 12 个单元 1,740 过 / 1 败——
  RFC-678 的 PostgreSQL 迟到踢出黄金在负载 55 时撞了 2.8 秒的等待窗，复跑 48 / 48，房间代码不调取消；`tasks.test.ts` 只 PostgreSQL（推送门）29 / 29；全局守卫（rfc629 ×2、rfc317 ×3、rfc653、rfc673、
  rfc662、rfc294）176 / 176。单元都落在分析器预期的池（守卫在 `shared-readonly`、黄金在隔离单元）。
- **补丁复验**（本会话，`2bd3edb`）：tsgo、eslint、prettier 无问题；两个引擎上黄金（连同 D07，43 个用例）、守卫与 s14 清单 59 / 0；池文件与 guard-manifest 无漂移。
