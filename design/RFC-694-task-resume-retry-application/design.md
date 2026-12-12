# RFC-694 设计：任务续跑与 repo 准备重试的用例归位 application

落点：task-execution 的 `application/`（用例）、`application/ports/`（读端口、会话、运行器、效果与依赖）、`domain/`（重试的输入解析与规则）、`infrastructure/`（读端口、会话、效果的实现与依赖
工厂）。RFC-294 S15 第九批（2026-12-11 补入清单）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **范围**：续跑（`childTaskLifecycleParticipant.ts` 的续跑半边：`:86-103`、`:183-687`、`:1049-1208`）、repo 准备重试（`repositoryPreparationRetryCommand.ts` 整个文件）与 RFC-681 留下的
   两个守卫（`taskRecoveryOperations.ts:1062-1124` 的 `assertTaskHistoryExecutableInTx`、`frozenTaskTriggerPreflight.ts`）一个 RFC。
   - 续跑与重试共用一个准入形状（无主栅栏 → 聚合根锁 → 操作代 → 比较并交换到 `pending` → 提交续跑意图〔推进操作代〕→ 生命周期事件 → 提交后在根句柄上发布），一批迁、共用运行器与会话。
   - 叠在 RFC-692 上（同一个参与者文件，RFC-692 迁走取消的半边、保留工厂）；RFC-692 提交之后设计门在它的终版上模拟。
   - 不立入口模块：`modules/task-execution` 下没有 `await import(`，用例照 HEAD 静态绑定。
2. **死代码删除**（调研全仓核对）：续跑的持久命令选项（`DurableTaskResumeCommand` / `command`：`:198-202`、`:421-425`、`:474`、`:1075-1089`、`:1108-1114`、`:1129`、`:1136`）自 RFC-370 v3
   （`166e918bd`）引入起没有生产调用方、也没有测试调用方；`assertResumeTaskBusinessAdmission`（`:324-329`）全仓零引用。删除优于原样随迁（面向代码最合理）：它们不是“走不到的分支”，是没人用的 API 面。
   连带：`resume-command-conflict` 的构造点少一处（`:1077`，只在命令路径上），RFC-662 预言的该码计数 6 → 5，理由入档；两个只服务命令路径的事务作用域（`:1078`、`:1109`）随之消失。
   `continuation` 与 `completionMode` 选项保留（`rfc386-task-drive-coordinator-factory`、`single-nonroot-member-workspace`、`tests/helpers/resumeEngine.ts` 在用）。
3. **形状**（调研逐笔核对，设计门按整批模拟定稿）：
   - **续跑**：`application/taskResume.ts`，保留 HEAD 的名字 `resumeTaskProjection` / `prepareResumeTaskProjection` / `drivePreparedTaskResume`（七个非路由的调用方，测试改动最少），私有助手逐字。
     准备先等释放落定（`awaitReleasedSettled`）、再查活跃（409）；驱动里活跃则静默返回；按父任务取 `inherit-parent` 运行配置；协调器以 `TASK_RESUME_FAILURE` 与准入后的回滚为
     `admittedContinuation` 提交（`background`）。
   - **重试**：`application/repositoryPreparationRetry.ts`（工厂与两步：快照读与准入），输入解析与重试状态集进 domain（状态集改名或保持私有，避开 `domain/taskRetry.ts` 的同名常量，
     设计门定）；先读任务行、再等落定、再查活跃（与续跑的次序不同，照 HEAD）。
   - **运行器与准入会话**（续跑与重试共用）：运行器 `serializable(body)` 内联 `withSerializableTaskExecution`，`snapshotRead(body)`（回滚目标的快照读）；会话成员各为 HEAD 的一次调用——历史片段
     六个（设计门 S2：HEAD 在 H1 之前先以 `task-history-restriction-provider-required` 拒绝未绑定的限制提供方〔`taskRecoveryOperations.ts:1070`〕，application 看不见提供方，片段多一个
     `historyRestrictionsBound()` 成员、守卫把它钉为第一个锚点——否则把这一检查挪到 H1 之后的变异 M35 什么都抓不到〔只在组合接错时才走到〕；H1 选择 `listSelectedRunIds`、H2 租约
     `listLeasedRunIds`、H3 族史 `taskRunHistory`〔不叫 `familyHistory`：选择语义账本把任何 `.familyHistory(` 调用记为站点，单条账本项随之改键〕、H4 限制检查 `checkHistoryRestrictions`、
     H5 分批的记录模式 `listRunRecordModes`）、`findIntent`、`assertOwnerless`、`lockTaskAggregate`、`openOperationGeneration`、`admitResume`（续跑的比较并交换）、
     `admitRepositoryPreparationRetry`（重试的比较并交换，多一个未绑定工作区的谓词）、`submitContinuation`、`appendLifecycleTransition`。两条比较并交换各一个成员；两个回调各自内联在用例里、
     各抛各的 409（`task-not-resumable` 与 `task-still-running`）——不抽共用回调（否则 409 码变成参数，RFC-662 与守卫的次序锚点都会糊）。
   - **历史可执行检查**：判定进 application（新名字，例如 `assertTaskHistoryExecutable`——RFC-681 守卫把 `assertTaskHistoryExecutableInTx(` 当语句标记），语句片段在 infrastructure 只实现一次，
     组进本批的会话与 RFC-681 的会话；RFC-681 的会话成员 `assertHistoryExecutable`（`retryNode.ts:302`、`:437`）随之改为片段，RFC-681 的端口、会话与守卫随改。
   - **冻结触发器预检**：判定与 422 进 application（与续跑私有的 `validateFrozenTrigger` 不是孪生、不合并——坏快照加非法触发器时续跑吞掉错误继续，预检先抛 422；任务行缺失时预检静默返回）；
     RFC-681 读端口的 `assertFrozenTriggerPreflight` 改为一条行读；文件删除；RFC-681 黄金助手对它的 `mock.module` 改指新位置，`triggerPreflight` 事件逐字节不变（夹具不重录）。
   - **读端口**（根句柄）：续跑——任务（R1）、父调用行状态（R2）、repo 准备行（R3）、回滚目标快照（R4）、持有的租约（R6）；重试——任务、最新的 repo 准备运行（`listFields` `retry-desc` `limit 1`）。
   - **效果**（经端口）：回滚目标（R5）、基线检查、杀陈旧进程树、工作树回滚——与 RFC-681 的续跑效果同形，但**以续跑自己的日志器**（`task-execution.postgresql-child-lifecycle`）构造；
     复用 RFC-681 的效果工厂会把 `rollbackNodeRunWorktrees` 的告警日志器悄悄改名，RFC-681 的黄金不记日志器、看不出来——守卫钉住日志器名。
   - **其余依赖**：`activity`、`workspacePresence`、`historyRestrictions`、`persistence`（`trySet`、`recordEvent`）、`runtimeSessionLeases`、`log`、`coordinatorFactory`（续跑）；`coordinator`、
     `isTaskActive`、`awaitTaskSettled`、可选的 `id` / `now`（重试；HEAD 的重试不带 `historyRestrictions`〔`repositoryPreparationRetryCommand.ts:71-78`〕，但共用的准入会话由历史片段组成、要提供方——
     重试的存储收它：`createRepositoryPreparationRetryStore({ db, historyRestrictions })`，`composition/providerRuntime.ts` 的构造点随之传入；设计门 S3），`rfc349-repository-preparation-postgresql-adapter` 钉着取号次序）。依赖工厂惰性取用（`single-nonroot-member-workspace` 用会抛错的
     取值器，准备不能碰 `runtimeSessionLeases` / `coordinatorFactory`）。
   - **参与者**：`createChildTaskLifecycleParticipant` 只剩工厂与依赖类型、`ProviderTaskExecutionModule` 的 import（`rfc517` 钉着）；`resume` 成员改调用例。
4. **不变量（实现与守卫都按这个写）**：
   - 生产路径上每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；无 `ORDER BY` 的读（R6、`listWithCheckpoints`、H1 / H2、重放决定）次序原样；
   - 事务原语与回调内次序：准入事务里 历史检查 → 无主栅栏 → 聚合根锁 → 操作代 → 比较并交换 → 提交续跑意图 →（续跑）意图 id 核对 → 生命周期事件；回滚目标的快照读（设计门 S1 订正：原文在
     历史检查之后列了“（续跑）意图读与重放返回”——HEAD 里那一读与重放、连同 `await command?.admitted` 只在 `if (command)` 下〔参与者 `:384-388`、`:437`〕，§0.2 删掉持久命令后不存在；
     删命令也去掉两个 `await undefined` 的微任务跳〔`:437`、`:796`〕，两个引擎的黄金无差异）；
     两个引擎的重放行为照 HEAD（PostgreSQL SERIALIZABLE 40001 / 40P01 重放整个回调，SQLite BUSY 至多 3 次）；
   - 时钟与 id：续跑 `:417` 的 `ulid()`（无上下文时）、`:418` 与 `:507` 的 `Date.now()`、`:523` 的恢复事件 id；重试先取时钟、再（无授权时）取操作引用、再取意图 id；协议内部的取号原样；
   - 错误构造点：生产走得到的照 HEAD（续跑 17〔去掉持久命令那一处〕、重试 12、历史守卫 3、触发器预检 1）；RFC-662 按码计，只有 `resume-command-conflict` 6 → 5；
   - 已提交事件（每次准入一条 `task.lifecycle-transitioned.v1`）、提交后发布、端口里的 RFC-633 事实提示原样；日志与日志器名原样；
   - 行类型：application 不取 `PersistenceTables`（`PreparedTaskResume.state` 改取 domain 的 `TaskExecutionIntentState`）；不加模块级状态（RFC-673）。
5. **文件布局**（设计门定稿）：

   | 文件                                                                    | 内容                                                                   |
   | ----------------------------------------------------------------------- | ---------------------------------------------------------------------- |
   | `application/taskResume.ts`（新）                                       | 续跑（准备、准入、驱动、回滚、清理、标记不安全）                       |
   | `application/repositoryPreparationRetry.ts`（新）                       | repo 准备重试                                                          |
   | `application/taskHistoryExecutable.ts`（新）                            | 历史可执行检查                                                         |
   | 冻结触发器预检                                                          | 进 `application/taskRoutes/taskRouteGates.ts` 或新文件（单一定义处）   |
   | `domain/repositoryPreparationRetry.ts`（新）                            | 输入解析、状态集、可选的两条校验规则                                   |
   | `application/ports/taskResume.ts`（新，连同重试的端口）                 | 运行器、会话、读端口、效果、依赖、结构化行类型                         |
   | `infrastructure/taskContinuationStore.ts`（新）                         | 语句、运行器、两个会话、带续跑日志器的效果、惰性依赖工厂、双向类型检查 |
   | `infrastructure/taskHistoryExecutableSession.ts`（新）                  | 历史片段（也组进 RFC-681 的会话）                                      |
   | `repositoryPreparationRetryCommand.ts`、`frozenTaskTriggerPreflight.ts` | 删除                                                                   |
   | `taskRecoveryOperations.ts`                                             | 去掉守卫                                                               |
   | RFC-681 的端口、会话与 `retryNode.ts`                                   | 改接两个守卫                                                           |
   | `composition/providerRuntime.ts:364-369`                                | 重试绑用例与存储（存储收 `historyRestrictions`，设计门 S3）            |
   | `childTaskLifecycleParticipant.ts`                                      | 只剩工厂；`resume` 改调用例                                            |
   | `.github/workflows/windows-platform.yml`                                | 两处清单加新文件                                                       |

## 1. 盘点（调研于 HEAD `3376c3d8c`；设计门在 RFC-692 的终版上复核行号）

- 续跑的调用链（都到参与者成员 `:1017-1038`，再以无选项调 `resumeTaskProjection`）：路由与 MCP 的续跑（`taskRouteOperations.ts:263-270` → `resumeTaskAs`）、节点重试（`retryNode.ts:605`）、
  工作流同步（`syncWorkflow.ts:368`）、人工修复（`taskRepair.ts:1219-1221`、`:1289-1290`）、自动生命周期修复（`providerBackground.ts:127-140` → `providerRuntime.ts:415-422`）、自动续跑
  （启动与宿主的定向续跑 → `autoResume.ts:183`）、宿主恢复（`recoveryConsumer.ts:157` → `providerRuntime.ts:448-451`）、引擎的 `resumeChild`（`runChildCallNode.ts:419` →
  `runtimeAssembly.ts:34-35`）。
- 重试的调用链：唯一的构造点 `providerRuntime.ts:364-369`；路由的 `__repo_prep__` 重试（`retryNode.ts:312-372`，自己的三道门在前）与自动续跑里 `preparing` 的任务（`autoResume.ts:113-160`）。
- 语句、事务、锁、时钟、错误：调研 §1.3～§1.8；事务作用域续跑 5、重试 1（删除持久命令后续跑 3）。
- 走不到的：`readResumeIntent` 的坏 JSON 分支（`:186-190`）——载荷有 JSON 检查约束，两个引擎都到不了（设计门细项）。删除持久命令后 `resume-command-conflict` 剩 5 处（不是 6 处），黄金走到其中 4 处。
- CI 今天走不到：`resume-command-conflict`（全部）、`task-git-identity-incomplete`、续跑的 `task-source-terminal-merged`、重试的 `workspace-pruning` 与栅栏 409、持有租约缺所有者、租约修复
  ≠ 1、持有租约的三种不安全结果、驱动的两处提前返回、`continuation` 未就绪的返回、两处比较并交换失手——由新黄金补（防御性的 409 以播种的行走到，RFC-689 的先例）。

## 2. 测试策略

- **新守卫** `tests/rfc694-task-resume-retry-application-boundary.test.ts`（只扫 `src`——扫 `packages/backend/tests` 就成了未登记的元守卫，`rfc629-ci-optimization-invariants:3317` 红；测试一侧交给
  `RFC694_RULE`；设计门 S7）：落位（两个文件不在、无转出、续跑的名字不在参与者文件）；分层；语句只在读端口、会话与效果；运行器一处转交、两个回调
  内联；两条比较并交换各一个成员、409 码与次序锚点；历史片段只实现一次且组进两个会话；效果的日志器名；时钟与 id；按函数的错误构造点；负对照；语料下限与 guard-manifest 一行。
- **入库黄金** `tests/rfc694-task-resume-retry-goldens.test.ts`（在 RFC-692 之后的 HEAD 上录、候选重放）：经参与者的 `resume`、路由操作的 `resume` 与 `__repo_prep__` 重试、自动续跑的两支、
  引擎的 `resumeChild` 与 HEAD 签名的准备 / 驱动 / 重试包装驱动；约 30 个续跑场景（每个准入拒绝、栅栏、操作代重放、续跑冲突、`requires-actor`、比较并交换失手、回滚的各种结果、驱动的返回、
  子任务配置、两个引擎的 40001 / BUSY 重放）、约 15 个重试场景（每个拒绝、两种来源、取号次序）、约 5 个守卫场景（含 400 个 id 的分批）。记录结果、语句流、行差、已提交事件身份、端口与效果调用
  及其前的语句数（等待、活跃、存在性、限制检查、协调器配置、提交与回执、引擎驱动、杀 / 检查 / 重置、租约修复、`trySet`、`recordEvent`、发布及其句柄）、时钟与 id（含协议内部的）、日志连同日志器名。
  - 确定性风险：后台尾巴（每次调用等落定，`rfc386` 的 `awaitDriverSettled` 做法）；挂接会起 15 秒心跳与取评审变更锁（场景之间 `clearTaskDriverLifecycleForTesting()`）；真实注册表的
    `awaitReleasedSettled` 受残留驱动影响（用假活动或新模块）；无 `ORDER BY` 的读（PostgreSQL 每个文件关 autovacuum）；ULID 与墙钟按首次出现遮蔽；PostgreSQL 的退避随机——以脚本注入 40001
    而不靠竞争；文件系统存在性用真实临时目录或编排的端口；`mock.module` 进程级，黄金独立成文件；RFC-681～689 的其余规矩。
  - 设计门补的（S5、S8）：400 个 id 的分批场景不能靠播种选择行——H1 无 `ORDER BY`，批次按插入次序切 `[...ids]`，超过 400 行时每批的 `IN` 清单随 PostgreSQL 的计划（索引扫描或堆扫描）变，
    关了 autovacuum 也一样（HEAD 与候选同样两种哈希）；改从运行历史取 401 个依赖（按 seq 有序）、删掉那个世界的选择行、让夹具分配 seq。夹具搭建里引用被移列的 Drizzle 写法会让
    `rfc395-fixture-direct-reads`（`:29`）红——搭建用原生 SQL。
- **原样重放**：RFC-681（助手的触发器模拟改指新位置、事件逐字节不变——事件的 `root` 字段原是 `db === state.db`，迁移后预检收的是 `Pick<TaskRouteCommandReads, 'frozenTrigger'>` 不是句柄：
  助手包住 `createTaskRouteCommandStore`、追踪读对象来重新得出 `root`，不得写死 `root: true`；设计门 S6）、RFC-682 的黄金。
- **行为套件**（两个引擎）：调研 §3.6 所列；时序敏感的不以重跑掩盖。
- **随改的锁**：调研 §3.2～§3.5——`rfc108`、`scheduler-audit-s02`、`s15`、`subagent-live-capture`、`source-text-rfc066`、`rfc359-w8` 一致性测试、`rfc386-drive-factory`、`rfc517`、
  `rfc395-port-role-classification`、`rfc319-task27`、`rfc663`、`scheduler-audit-s13`、`rfc395-repository-boundary`、`rfc349-repository-preparation-postgresql-adapter`、
  `rfc395-a3-site-regressions`（以注入的绑定求值 `loadRetrySnapshot` 的源码，须改写）、`rfc386-task-drive-coordinator-factory`（从参与者取三个续跑名字 `:52-58`、手造依赖 `:223-236`）、
  `single-nonroot-member-workspace`（`:57`、`:672-690`）、`rfc387-continuation-semantics`（以 `db` 造重试 `:42`、`:366`、`:426`、`:488`）、RFC-624 守卫的 `toBe` 计数（设计门 S4 补；
  原列的 rfc359-w8 一致性测试、`rfc517`、`rfc395-port-role-classification` 实测不用改）、RFC-681 守卫与 HOMONYMS、`rfc395-run-restrictions`、`rfc359-converged-twins`、
  `rfc359-w8-frozen-trigger-preflight`、选择语义账本的站点键、`rfc328TaskExecutionLedger.ts`（`:388` 改键、`:569` 加新文件、新名字避开 `cancel` / `terminalize`）、s14 的两行、RFC-653 下限、
  RFC-624 新规则 `RFC694_RULE`（旧路径两个，禁取名字：参与者里的续跑名字、`taskRecoveryOperations` 里的守卫）、RFC-662 预言（`resume-command-conflict` 6 → 5，理由入档）、guard-manifest、池文件、
  `windows-platform.yml` 两处；测试助手 `tests/helpers/resumeEngine.ts`（20 个导入者）与 `retryEngine.ts`（16 个）改在生产工厂上、保持 HEAD 签名。不碰
  `infrastructure/migration/settlement/*.ts` 的注释（引用取消的行号；改它会把 CI 推到完整档）。

## 3. 偏离与余项

- 无偏离；删除死代码见 §0.2（RFC-662 预言的变化入档）。
- 余项：协调器的生命周期端口与心跳（S20）；内部续跑的命令上下文、驱动返回后写的事件、失败路径的写（W9-C2）；子任务与融合的启动（RFC-695）。

## 4. RFC-294 演进

S15 第九批：任务续跑、repo 准备重试与 RFC-681 留下的两个守卫进 application；task-execution 的路由操作在 infrastructure 只剩端口实现与写入协议。

## 5. 设计门（2026-12-11；派生只读 subagent，只审功能；在 RFC-692 的候选〔`c5d064a`，代码即已发布的 `6886219f` 去掉测试的细改〕上按整批模拟）

- **结论**：通过，无阻断项；8 条应改（都是设计文档的缺口与不一致）与细项已并入 §0–§2。模拟补丁 53 个文件（+9,651 / −1,407），在 RFC-692 的终版（`2bd3edb`）上只有 s14 一处同 hunk 的注释冲突
  （`markCanceled` → `cancelStatus`），手工合后 tsgo 通过、两个引擎上 RFC-692 与 RFC-694 的黄金与守卫、RFC-681 的黄金、s14 共 190 个用例通过。
  - S1 准入次序里不存在的“意图读与重放”；S2 历史片段第六个成员 `historyRestrictionsBound()`（变异 M35 否则谁都抓不到）；S3 重试存储收 `historyRestrictions`；S4 锁清单补全；S5 400 个 id 分批场景的
    PostgreSQL 不确定性与改法；S6 RFC-681 事件 `root` 字段的推导规则；S7 守卫只扫 `src`；S8 夹具搭建用原生 SQL。
  - 细项：坏 JSON 分支走不到、`resume-command-conflict` 剩 5 处（黄金走到 4 处、5 个结果）；H3 成员名避开 `familyHistory`；删命令去掉两个 `await undefined`；R4 是根读、与快照读成员分开，无须改。
  - 与 RFC-692 / 695 的依赖：结论假定 RFC-692 保留参与者工厂、依赖类型与 `ProviderTaskExecutionModule` 的 import（已发布的终版如此）；RFC-695 在 `rfc328TaskExecutionLedger.ts` 改同一行正则
    （约 `:581`）、`windows-platform.yml` 改相邻行——叠合时都是文本冲突。
- **定下的细节**：续跑用例 `application/taskResume.ts` 保留 HEAD 的名字；重试 `application/repositoryPreparationRetry.ts` 导出 `createRepositoryPreparationRetryCommand({ store, coordinator, isTaskActive,
awaitTaskSettled, id?, now? })`；历史检查 `application/taskHistoryExecutable.ts` 的 `assertTaskHistoryExecutable`；触发器预检 `assertFrozenTaskTriggerPreflight(reads, taskId, candidate?)` 只在
  `application/taskRoutes/taskRouteGates.ts`、唯一调用方 `retryNode.ts` 经 RFC-681 的读成员 `frozenTrigger`；domain 收 `REPOSITORY_PREPARATION_RETRYABLE_TASK_STATUSES` /
  `…_ATTEMPT_STATUSES`、`retryPreparationInput`、`retryGitIdentity`（RFC-681 守卫 HOMONYMS 里这几个名字的项清空）；运行器 `TaskContinuationTransactions { serializable, snapshotRead }` 各内联转交一次；
  准入会话 = 片段六个成员 + `findIntent`、`assertOwnerless`、`lockTaskAggregate`、`openOperationGeneration`、`admitResume`、`admitRepositoryPreparationRetry`、`submitContinuation`、
  `appendLifecycleTransition`；快照会话 `listRunsWithCheckpoints`、`runSelection`；效果取 RFC-681 的形状、在存储里以 `task-execution.postgresql-child-lifecycle` 日志器造；惰性依赖工厂对
  `runtimeSessionLeases` / `coordinatorFactory` 用取值器；参与者 868 → 93 行，只留工厂与类型，`resume` 成员改调用例。
- **对拍**（入库黄金：18 个场景、78 次调用——续跑 47、重试 19、守卫 12，52 次拒绝覆盖 22 个码）：与 HEAD 深比较两个引擎 0 差异。SQLite 1,317 条语句、事务 86 / 71 / 15、注入的争用重放 3；
  PostgreSQL 1,683 条（根 263、事务 1,420）、90 / 74 / 16、注入 3 次加一次真实的 40001 重放、65 个 SERIALIZABLE 与 14 个只读快照事务；时钟 / id 74 / 44（SQLite）、发布 32；日志行与日志器名一致。
  行为套件 110 个文件两个引擎（PostgreSQL 833 格）：HEAD 1,841 过 / 1 败、候选 1,856 / 1——两边同一个 G01 的 PostgreSQL 不确定（即 S5，随后修好）；RFC-681～693 的黄金原样重放、没有夹具重录。
- **门的计数（HEAD → 候选）**：depcheck 5,037 → 5,042 个模块 0 违例；`architecture:report --gates` 60 个基线相同；rfc376 计数（分层、`backend-value-scc`…）全 0、226 过；RFC-653 620 / 219 / 86 / 25 / 0 / 0 →
  620 / 225 / 88 / 25 / 0 / 0（下限随之更新）；RFC-673 235 不变；RFC-662 2,472 → 2,471（预言 6 → 5）；RFC-328 108 项、0 未知、两项改键（`admitResume`、`admitRepositoryPreparationRetry`）、分类不变；
  s14 参与者 1 + 重试 1 → `taskContinuationStore` 2；RFC-624 52 → 53；guard-manifest +1 行、行数同步；池文件同步；启动静态闭包 3,004 → 3,008（新 6 个、删 2 个）；tsgo、eslint（src + tests）、
  prettier（51 个文件）、`lint:promises` 无问题。
- **后端全量**（SQLite，两路）：3,334 个文件里 3,325 个跑了（另 9 个只 PostgreSQL）、28,854 个用例、3 败——设计门自己的守卫草稿（S7，已修）、黄金助手（S8，已修）、`rfc321`（副本缺历史，
  HEAD 同样失败）；两处修复后，守卫、黄金与所有遍历测试树的文件（80 个已登记的元守卫加 manifest、账本、扫描与普查测试）98 个文件 1,400 个用例 0 败。
- **变异**（42 个）：推送上由新守卫与黄金抓的 M01～M11、M17～M20、M22～M26、M28、M29、M31、M32、M36、M37、M40（M09、M40 另有 RFC-653 扫描，M26、M37 另有 RFC-662 预言）；只有黄金抓的 M21、
  M27（rfc386、rfc663 也抓）、M33、M34、M41（M34、M41 也让 RFC-681 的黄金红）、M38（RFC-681 的黄金与守卫也抓）；只有守卫抓、行为不变的 M05b（s14 也抓）、M12（单非根成员测试也抓）、M13
  （选择账本也抓）、M15（rfc376 分层也抓）、M30；M14 由黄金、RFC-662 预言与守卫的错误点计数抓；M16（外层累加）只由 RFC-653 扫描抓；M39（快照读取串行化）推送上由守卫在 SQLite 上抓、行为上只有
  夜间 PostgreSQL 黄金抓；0 个只在夜间；未抓 1 个——M35（S2，加第六个成员与守卫锚点后可抓）。
- **模拟相对设计的偏离**（已并入上文）：片段第六个成员（S2）；重试存储收历史提供方（S3）；H3 成员名 `taskRunHistory`；守卫只扫 `src`；黄金 G01 从运行历史取依赖、原生 SQL 搭建；RFC-681 助手从读对象
  推导 `root`；黄金只覆盖坏载荷拒绝的外形一半。

## 6. 集中验证（2026-12-11；提交后的副本：叠在已发布的 RFC-695〔`337264d1`〕之上，RFC-694 一个提交，53 个路径）

- **候选**：设计门补丁（基于 RFC-692 的候选 `c5d064a`）3-way 合到 RFC-695 的终版上，11 个文件冲突，都在共享的清单与计数：rfc386 的 `CONSUMERS`（RFC-695 的 `childTaskLaunch.ts` 与本批的
  `taskResume.ts`，参与者那一项随本批去掉）、实时捕获清单（同理）、s14（RFC-692 订正后的会话成员名 `cancelStatus`、参与者那一项随本批去掉）、`windows-platform.yml` 两处（两批各四个新文件、删掉两个旧路径）、
  rfc386 协调器工厂测试与 rfc387 的 import（RFC-695 改指 HEAD 签名的助手、本批加续跑与重试的 import）、RFC-624 规则列表与 `toBe`——3-way 合并把两边相同的“52 → 53”吞成一处，手工改为 54、
  RFC-653 下限按两批相加（621 / 228 / 89）、guard-manifest（加本批一行、同步改过的守卫行数，490 行）、池文件重生成（只读池 819）。tsgo 无问题。
- **RFC-653 全仓实测**：作用域 / 入口声明 / 转交 / 未解析 621 / 228 / 89 / 25、0 条发现、0 处外层累加——下限贴住。
- **静态**：tsgo、eslint `--max-warnings 0`（45 个后端 TS 文件）、prettier、`lint:promises` 无问题；depcheck 5,043 个模块 0 违例；`architecture:report --gates` 退出 0（模块分层、`backend-value-scc`、
  application 直接副作用、`unconsumed-public-symbols-task-execution` 0；task-execution 组合的控制流 9；不可达 4）。
- **后端全量**（SQLite、`--isolate --randomize`、三路并行）：3,336 个文件、28,899 个用例，28,760 过 / 138 跳 / 1 败——`rfc321`（副本没有 git 历史）；真实 home 下无遗留。
- **PostgreSQL**（`r681-pg`，17.12，两个引擎）：设计门的续跑 / 重试行为选集加 RFC-681、692、695 的黄金与新守卫、新黄金，111 个文件 1,912 个用例全过（1,438 秒）。
- **黄金重复**：SQLite 20 / 20（每次 19 个用例）；两个引擎、`autovacuum_naptime=1s` 下 8 / 8（每次 37 个用例）。
