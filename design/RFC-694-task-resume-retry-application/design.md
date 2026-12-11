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
     五个（H1 选择、H2 租约、H3 族史、H4 限制检查、H5 分批的记录模式）、`findIntent`、`assertOwnerless`、`lockTaskAggregate`、`openOperationGeneration`、`admitResume`（续跑的比较并交换）、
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
     `isTaskActive`、`awaitTaskSettled`、可选的 `id` / `now`（重试，`rfc349-repository-preparation-postgresql-adapter` 钉着取号次序）。依赖工厂惰性取用（`single-nonroot-member-workspace` 用会抛错的
     取值器，准备不能碰 `runtimeSessionLeases` / `coordinatorFactory`）。
   - **参与者**：`createChildTaskLifecycleParticipant` 只剩工厂与依赖类型、`ProviderTaskExecutionModule` 的 import（`rfc517` 钉着）；`resume` 成员改调用例。
4. **不变量（实现与守卫都按这个写）**：
   - 生产路径上每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；无 `ORDER BY` 的读（R6、`listWithCheckpoints`、H1 / H2、重放决定）次序原样；
   - 事务原语与回调内次序：准入事务里 历史检查 →（续跑）意图读与重放返回 → 无主栅栏 → 聚合根锁 → 操作代 → 比较并交换 → 提交续跑意图 →（续跑）意图 id 核对 → 生命周期事件；回滚目标的快照读；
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
   | `composition/providerRuntime.ts:364-369`                                | 重试绑用例与存储                                                       |
   | `childTaskLifecycleParticipant.ts`                                      | 只剩工厂；`resume` 改调用例                                            |
   | `.github/workflows/windows-platform.yml`                                | 两处清单加新文件                                                       |

## 1. 盘点（调研于 HEAD `3376c3d8c`；设计门在 RFC-692 的终版上复核行号）

- 续跑的调用链（都到参与者成员 `:1017-1038`，再以无选项调 `resumeTaskProjection`）：路由与 MCP 的续跑（`taskRouteOperations.ts:263-270` → `resumeTaskAs`）、节点重试（`retryNode.ts:605`）、
  工作流同步（`syncWorkflow.ts:368`）、人工修复（`taskRepair.ts:1219-1221`、`:1289-1290`）、自动生命周期修复（`providerBackground.ts:127-140` → `providerRuntime.ts:415-422`）、自动续跑
  （启动与宿主的定向续跑 → `autoResume.ts:183`）、宿主恢复（`recoveryConsumer.ts:157` → `providerRuntime.ts:448-451`）、引擎的 `resumeChild`（`runChildCallNode.ts:419` →
  `runtimeAssembly.ts:34-35`）。
- 重试的调用链：唯一的构造点 `providerRuntime.ts:364-369`；路由的 `__repo_prep__` 重试（`retryNode.ts:312-372`，自己的三道门在前）与自动续跑里 `preparing` 的任务（`autoResume.ts:113-160`）。
- 语句、事务、锁、时钟、错误：调研 §1.3～§1.8；事务作用域续跑 5、重试 1（删除持久命令后续跑 3）。
- CI 今天走不到：六处 `resume-command-conflict`（全部）、`task-git-identity-incomplete`、续跑的 `task-source-terminal-merged`、重试的 `workspace-pruning` 与栅栏 409、持有租约缺所有者、租约修复
  ≠ 1、持有租约的三种不安全结果、驱动的两处提前返回、`continuation` 未就绪的返回、两处比较并交换失手——由新黄金补（防御性的 409 以播种的行走到，RFC-689 的先例）。

## 2. 测试策略

- **新守卫** `tests/rfc694-task-resume-retry-application-boundary.test.ts`：落位（两个文件不在、无转出、续跑的名字不在参与者文件）；分层；语句只在读端口、会话与效果；运行器一处转交、两个回调
  内联；两条比较并交换各一个成员、409 码与次序锚点；历史片段只实现一次且组进两个会话；效果的日志器名；时钟与 id；按函数的错误构造点；负对照；语料下限与 guard-manifest 一行。
- **入库黄金** `tests/rfc694-task-resume-retry-goldens.test.ts`（在 RFC-692 之后的 HEAD 上录、候选重放）：经参与者的 `resume`、路由操作的 `resume` 与 `__repo_prep__` 重试、自动续跑的两支、
  引擎的 `resumeChild` 与 HEAD 签名的准备 / 驱动 / 重试包装驱动；约 30 个续跑场景（每个准入拒绝、栅栏、操作代重放、续跑冲突、`requires-actor`、比较并交换失手、回滚的各种结果、驱动的返回、
  子任务配置、两个引擎的 40001 / BUSY 重放）、约 15 个重试场景（每个拒绝、两种来源、取号次序）、约 5 个守卫场景（含 400 个 id 的分批）。记录结果、语句流、行差、已提交事件身份、端口与效果调用
  及其前的语句数（等待、活跃、存在性、限制检查、协调器配置、提交与回执、引擎驱动、杀 / 检查 / 重置、租约修复、`trySet`、`recordEvent`、发布及其句柄）、时钟与 id（含协议内部的）、日志连同日志器名。
  - 确定性风险：后台尾巴（每次调用等落定，`rfc386` 的 `awaitDriverSettled` 做法）；挂接会起 15 秒心跳与取评审变更锁（场景之间 `clearTaskDriverLifecycleForTesting()`）；真实注册表的
    `awaitReleasedSettled` 受残留驱动影响（用假活动或新模块）；无 `ORDER BY` 的读（PostgreSQL 每个文件关 autovacuum）；ULID 与墙钟按首次出现遮蔽；PostgreSQL 的退避随机——以脚本注入 40001
    而不靠竞争；文件系统存在性用真实临时目录或编排的端口；`mock.module` 进程级，黄金独立成文件；RFC-681～689 的其余规矩。
- **原样重放**：RFC-681（助手的触发器模拟改指新位置、事件逐字节不变）、RFC-682 的黄金。
- **行为套件**（两个引擎）：调研 §3.6 所列；时序敏感的不以重跑掩盖。
- **随改的锁**：调研 §3.2～§3.5——`rfc108`、`scheduler-audit-s02`、`s15`、`subagent-live-capture`、`source-text-rfc066`、`rfc359-w8` 一致性测试、`rfc386-drive-factory`、`rfc517`、
  `rfc395-port-role-classification`、`rfc319-task27`、`rfc663`、`scheduler-audit-s13`、`rfc395-repository-boundary`、`rfc349-repository-preparation-postgresql-adapter`、
  `rfc395-a3-site-regressions`（以注入的绑定求值 `loadRetrySnapshot` 的源码，须改写）、RFC-681 守卫与 HOMONYMS、`rfc395-run-restrictions`、`rfc359-converged-twins`、
  `rfc359-w8-frozen-trigger-preflight`、选择语义账本的站点键、`rfc328TaskExecutionLedger.ts`（`:388` 改键、`:569` 加新文件、新名字避开 `cancel` / `terminalize`）、s14 的两行、RFC-653 下限、
  RFC-624 新规则 `RFC694_RULE`（旧路径两个，禁取名字：参与者里的续跑名字、`taskRecoveryOperations` 里的守卫）、RFC-662 预言（`resume-command-conflict` 6 → 5，理由入档）、guard-manifest、池文件、
  `windows-platform.yml` 两处；测试助手 `tests/helpers/resumeEngine.ts`（20 个导入者）与 `retryEngine.ts`（16 个）改在生产工厂上、保持 HEAD 签名。不碰
  `infrastructure/migration/settlement/*.ts` 的注释（引用取消的行号；改它会把 CI 推到完整档）。

## 3. 偏离与余项

- 无偏离；删除死代码见 §0.2（RFC-662 预言的变化入档）。
- 余项：协调器的生命周期端口与心跳（S20）；内部续跑的命令上下文、驱动返回后写的事件、失败路径的写（W9-C2）；子任务与融合的启动（RFC-695）。

## 4. RFC-294 演进

S15 第九批：任务续跑、repo 准备重试与 RFC-681 留下的两个守卫进 application；task-execution 的路由操作在 infrastructure 只剩端口实现与写入协议。

## 5. 设计门（待做；排在 RFC-692 提交之后）
