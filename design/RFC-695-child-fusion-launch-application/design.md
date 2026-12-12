# RFC-695 设计：子任务与融合启动的用例归位 application

落点：task-execution 的 `application/launch/`（用例）、`application/ports/`（运行器、会话、读端口与依赖）、`domain/`（仓库挂载的编解码）、`infrastructure/`（会话与读端口的实现、依赖工厂）。
RFC-294 S15 第十批（2026-12-11 补入清单）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **范围**：子任务启动（`childExecutionLaunchOperations.ts` 整个文件）与融合（`fusionEngineTaskOperations.ts`、`fusionWorkspaceLaunch.ts` 整个文件，启动连同 `load` / `collect` / `release` /
   `cancel`）一个 RFC。
   - **根启动的准入不随本批**：`rootTaskAdmission.ts` 的事务由 RFC-486 裁定留在 infrastructure 适配器（RFC-486 proposal G3、AC-2，design 的表行与 §6 的细化），`rfc486` 守卫钉着它的事务内
     调用次序；移动它要明示推翻 RFC-486 并动约 12 处锁，且不在 S15 的清单里。
   - **不与根启动内核合流**：两者在预检、成员检查（事务内报第一个非法 id 与事务前列出全部非法 id）、工作区准入、意图行、事件身份、回滚驱动、提交配置等九处不同；共享的只是底层协议，而它们已经共享。
   - 测试取 HEAD 签名的助手（以生产工厂构造）；工厂名 `createChildExecutionLaunchOperations` / `createFusionEngineTaskOperations` 保留在 application（锁的改动最少）。
   - 不立入口模块：`modules/task-execution` 与 `knowledge-evolution` 下都没有 `await import(`。
2. **形状**（调研逐笔核对，设计门按整批模拟定稿）：
   - **运行器**（一个，两条启动共用）：`serializable(body)` 内联 `withSerializableTaskExecution(db, async (tx) => body(session(tx)))`。
   - **事务内会话**（13 个成员，各为 HEAD 的一次调用，查询交回本身）：`ancestorLink`、`lockTaskAggregateRoots`、`parent`、`parentRun`、`workflowAnchors`（即 `summaries`；`.then` 的映射照 HEAD
     留在用例里）、`activeUserIds`、`admitTransferredWorkspace`、`createTask`、`seedMembers`、`insertLaunchIntent`、`resetWorkgroupGate`、`advanceBranchStartedAt`、`appendTaskCreated`。融合用其中
     第 7～10 与 13 个（调用与子任务的相同，一个会话不改行为）。参与者照 HEAD 的位置造：`activeUsers(tx)` 只在父任务有所有者时、`createWorkflowExecutionQueries(tx)` 只在工作流分支且非宿主 id 时；
     普通成员即可（设计门定：成员参数没有副作用，黄金记着每次工厂调用连同句柄与位置，与 HEAD 一致；“参与者提前造”的变异由黄金与守卫抓）。`insertLaunchIntent` 交回单插入终端自己的结果
     （SQLite 上同步、PostgreSQL 上是 promise，`singleInsert.ts:11`），类型取 `unknown`，不包一层 `async`（否则多出微任务跳；设计门 N6）。
   - **融合读端口**（根句柄，3 个成员）：`workflowDocuments`、`activeUserIds`、`task`（失败探测的 `loadTask`）。
   - **依赖**：子任务——运行器、工作组资源（既有的 `Pick<WorkgroupRouteLaunchResources, 'loadExistingAgentIds' | 'integrity'>`）、`coordinatorFactory` 与 `CHILD_LAUNCH_FAILURE`（已在
     application）、根句柄上的提交后发布、可选的 `id` / `now`；融合——读端口、运行器、协调器、取消、工作区、提交后发布。未用的 `persistence` 依赖删除（行为中性）。
   - **纯构造**（设计门定）：`buildWorkgroupHostSnapshot` 早在 domain（`domain/workgroupRuntimeConfig.ts:67-85`，RFC-486 起）——子任务文件里那份（`:139-157`）是逻辑相同的私有副本，删除、改调
     domain 的（再在 domain 声明一份是同名重复，守卫的“只声明一次”会拒；设计门 S2）。仓库挂载的编解码整个文件（`infrastructure/taskRepositoryCodec.ts`，36 行纯函数）进
     `domain/taskRepositoryCodec.ts`：两条启动共用的 `createTask` 成员只能收 `TaskCreationInput`（`repos` 已是解码后的挂载），子任务从继承的租约解码、另加两个子任务专属的默认
     （`workingBranch: null, readonlyDirtyCount: null`，HEAD `:561-563`），融合传字面挂载——编解码留在 infrastructure 就只能给成员一个联合输入、在存储里分支（把这两个默认、一个判定挪进
     infrastructure），或者加第 14 个成员；挪进 domain 后用例的实参逐字、在同一处解码（设计门 S1）。代价：4 个生产 import（`rootTaskAdmission.ts:20`、`taskEngineApplicationPersistence.ts:22`、
     `taskRouteReads.ts:45`、`taskDetailQueries.ts:19`）、3 个测试文件（`rfc247-token-redaction.test.ts:238` 的路径锁、`rfc395-a2-task-domain.test.ts:31`、`helpers/rfc395V2/taskFixtures.ts:14`）、
     RFC-624 规则多一个旧路径；池文件改动本已让 CI 走完整档，不加成本。
   - **接线**（设计门定）：参与者工厂（`taskExecutionRuntimeParticipants.ts:153-161`）与提供方运行时都取 RFC-692 的形状 `createX(createXDependencies({…HEAD 的依赖记录…}))`，不加控制流
     （`composition-control-flow-task-execution` 仍是 9）；原文“提供方运行时照旧 `fusion: createFusionEngineTaskOperations({...})`”与 §2 要改 `rfc319-cfg45` / `rfc108` 自相矛盾（设计门 S3）。
     随改：`rfc319-cfg45-default-runtime-hot-read.test.ts:317` 的 `toHaveLength(1)` 找的是 `fusion: createFusionEngineTaskOperations\(\{`，会红；`rfc108-launch-budget-timeout-floor.test.ts:88-91`
     不会红而是悄悄落空（`matchAll` 什么都匹配不到，`coordinator: dependencies.coordinatorFactory.session` 的断言从不执行）——两处的正则改写，rfc108 加显式的 `toHaveLength(1)`。融合的用例不放进
     knowledge-evolution 的适配文件（`rfc560` 钉着它的导出）。
3. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；融合的两条读在根句柄上、事务之前；子任务的读都在事务里；
   - 祖先链在回调里算（重放时重算），锁按去重排序后的 id；`branch_started_at` 按排序后的祖先逐个推进；
   - 时钟与 id：子任务 `:353` 的 `(deps.id ?? ulid)()` 与 `:354` 的 `(deps.now ?? Date.now)()` 在事务之前（注入口保留）；融合 `:83` 的 `Date.now()` 与 `:84` 的 `ulid()`；转移工作区准入自己的
     `Date.now()` 在协议里原样；
   - 错误构造点：子任务 14 个带码（含 `ConflictError(issue.code)`，表达式名照旧）与 2 个裸 `Error`，融合 3 个带码与 `collect` 的 1 个裸 `Error`（设计门复数相同）；RFC-662 按码计、零漂移；错误类原样
     ——对子任务，类只决定“带码还是 `child-launch-failed`”（`application/childCallErrors.ts:13-19`），`ConflictError` → `ValidationError` 的互换不改调用行的码、只有黄金与守卫看得见；HTTP 状态只对融合
     由类决定（设计门 N5）；
   - 提交后：子任务先把 `space.cleanup.state` 置为 `committed`（改的是调用方的对象），再发布、再交协调器（回执不看）；融合先发布、再提交、未挂接则 409；事件引用的包装位置照 HEAD（子任务在回调外、
     融合在回调里）；失败时融合探任务行、不存在才以 `abandon` 释放，释放的失败被吞掉，再抛原错；
   - 不在事务之前加 await；不加模块级状态（RFC-673）；application 不取 `PersistenceTables`。
4. **文件布局**（设计门定稿）：

   | 文件                                                          | 内容                                                      |
   | ------------------------------------------------------------- | --------------------------------------------------------- |
   | `application/launch/childTaskLaunch.ts`（新）                 | 子任务启动（两种主体的准备、父准入、事务回调、提交后）    |
   | `application/launch/fusionEngineTasks.ts`（新）               | 融合的启动与 `load` / `collect` / `release` / `cancel`    |
   | `application/ports/taskLaunchSession.ts`（新）                | 运行器、会话、融合读端口、依赖、结构化行与事件类型        |
   | `domain/taskRepositoryCodec.ts`（自 infrastructure 整体移入） | 仓库挂载的编解码（宿主快照早在 domain，删子任务里的副本） |
   | `infrastructure/taskLaunchStore.ts`（新）                     | 语句逐字、发布转交、依赖工厂、意图行的双向类型检查        |
   | 三个 infrastructure 文件                                      | 删除                                                      |
   | `taskExecutionRuntimeParticipants.ts`、`providerRuntime.ts`   | 改调 application 的工厂                                   |
   | `.github/workflows/windows-platform.yml`                      | 两处清单列全四个新文件（RFC-687 实现门细项 1 的先例）     |

## 1. 盘点（调研于 HEAD `3376c3d8c`）

- 子任务启动的唯一调用链：`composition/nodeExecution.ts:70-71` 的两个调用节点执行器 → `runChildCallNode.ts`（`:240` 铸子任务 id、`:241-248` 先盖在调用行上、`:249-273` 启动）→
  `launchChildCall.ts:141` / `:272` → 端口 `childCallNodeExecution.ts:124-125`（组合根 `:144-155` 补运行期与调度驱动）→ `taskEngineRuntimeOptions.ts:80`、`:268` → 参与者 `:153-161`。错误经
  `childCallErrors.ts:13-19` 变成调用行的失败码（`DomainError` 子类取自己的码，否则 `child-launch-failed`）。
- 融合：`POST /api/fusions`（`createFusion`）与 `POST /api/fusions/:id/reject`（`rejectFusion`）启动；`reconcileFusion`（含守护进程的轮询）用 `load` / `collect` / `release`；
  `cancelFusionEngineTask` 用 `cancel`。构造在 `providerRuntime.ts:489-496`，协调器取会话协调器。
- 语句、事务、锁、时钟、错误：调研 §1.2（S1～S13）、§1.3。**根本走不到**的四处（设计门 S5；防御性代码，逐字随迁、由守卫按构造点计数，RFC-689 的先例）：`child-collaborator-owner-missing`
  （HEAD `:566-572`：所有者为空时 `activeCollaborators` 交回 `[]`〔`:297`〕，成员非空即所有者非空）、`child-materialized-space-missing-primary-repo`（`:356`：空仓库清单在 `:344` 已被拒）、
  空分支的回退（`space.branch === ''`，`:474`：继承的挂载带着同一个空分支，`task_repository_mounts_base_shape` 这条 CHECK 在事务里就拒了——黄金 C02 在两个引擎上记下这次 CHECK 失败与回滚）、
  父链中间的悬空指针（`tasks.parent_task_id` 的外键 `ON DELETE CASCADE` 不让它出现；黄金只在播种时关掉外键才造得出，C06；`parent-task-not-found` 覆盖深度 0）。CI 今天走不到的分支：子任务链上的工作组身份 / 就绪 / 完整性拒绝、物化空间、宿主 id 404、来源终止的继承、`legacy-call:` 回退、
  所有者缺失的 409、祖先链的环 / 悬空 / 65 层、PostgreSQL 的多祖先锁与 `greatest`、提交抛错、两个引擎的事务重放；融合的探测失败、释放失败、事务内失败后的释放、`collect` 的空基线与缺任务。

## 2. 测试策略

- **新守卫** `tests/rfc695-child-fusion-launch-application-boundary.test.ts`：落位（三个文件不在、无转出）；分层（RFC-486 守卫 ① 对 `application/launch/` 自动生效）；语句只在会话、读端口与存储；
  运行器一处转交、回调内联；祖先链在回调里、锁在准入之前且排序；清理状态的标记、发布与提交的次序；时钟与 id；按函数的错误构造点与错误类；负对照；语料下限与 guard-manifest 一行。
- **入库黄金** `tests/rfc695-child-fusion-launch-goldens.test.ts`（HEAD 录、候选重放）：子任务经 `ChildExecutionLaunchOperations` 端口（以 HEAD 的工厂签名、按 `inheritedCallSpace` 形状的请求），
  融合经 `createFusionEngineTaskOperations` 的五个成员；记录结果、错误类 / 码 / 消息、语句流（BEGIN / 隔离级别 / COMMIT / ROLLBACK 与连接类别）、行差、已提交事件身份、端口与效果调用及其前的语句数
  （工作组资源、活跃用户与工作流读及其句柄、协调器配置与提交、发布、发布与提交时的清理状态、融合的准备 / 释放 / 收集 / 取消、时钟与 id）。场景按调研 §4（三种子任务、成员与去重、空所有者、三层祖先且
  遍历次序与排序次序不同、环、悬空、65 层、每个拒绝与准入码的先后、两个栅栏、宿主 id、缺锚点、工作组的四种情形、来源终止的继承、空续跑槽、预置的日志行、提交抛错与未挂接、取号之后注入 40001；
  融合的成功、`await-settle`、成员与系统所有者、两种导致释放的拒绝、事务内失败、未挂接与提交抛错〔不释放〕、探测 / 释放 / 准备抛错、其余四个成员）。不用真实协调器（后台驱动在调用返回后写库，会卡住
  PostgreSQL 的清表）；按 RFC-681～694 的规矩录。
- **行为套件**（两个引擎）：调研 §3 所列；时序敏感的不以重跑掩盖。
- **随改的锁**：`architecture/architectureReport.ts:2012`（受控字段写者锚点改指新文件）与 `rfc376-report`、`rfc328TaskExecutionLedger.ts:569`（加新存储，并给 `taskLaunchStore.ts` 一个显式的块交回
  HEAD 的分类——设计门模拟里被移的写者 `advanceBranchStartedAt` 只是靠名字躲过终止类正则才仍是 control-revision / continuation-admission，没有测试断言子类型；RFC-692 设计门 S1 同一类，显式块
  不怕日后改名；设计门 N2）、`rfc386-drive-factory` 的 `CONSUMERS`、`rfc395-task-definition-boundary:627-635`、`rfc359-w7-task-insert-lineage-completeness`、`rfc359-w10` 的 `AUDITED`、
  `rfc349-task-execution-provider-runtime`、`rfc359-w8-runtime-participants-conformance:726`、`scheduler-audit-s14` 的非状态快照、`scheduler-subagent-live-capture-passthrough`、`rfc568`（`:166` 的类型检查、`:250-254` 的逐行清单）、
  `rfc658`（`BATCH` `:66-76` 的四个子任务与融合键并成两个 `taskLaunchStore.ts` 键，九 → 七，标题里的“nine”随改；`RequiredKey` `:192-193` 指向存储的绑定类型；句柄检查 `:274-296` 按存储〔会话在事务上、
  融合的读在根句柄上〕与用例重写）、`rfc349-task-execution-provider-runtime`（`:116-149`：启动代码里不再有 `await publishCommittedEventsAfterCommit`）、`rfc319-cfg45`、`rfc108-launch-budget-timeout-floor`
  （见 §0.2 接线）、去掉未用的 `persistence` 依赖动到的 7 处 HEAD 签名调用（rfc386 `:386`、`:834`，rfc349-child `:230`、`:464`，rfc359-w8-child-launch `:418`、`:450`，
  `helpers/productionTaskLaunch.ts:292`；`helpers/taskExecutionTestTopology.ts:545-553` 只为这个实参造了一整个 `TaskExecutionPersistence`）、编解码移入 domain 动到的 3 个测试文件（§0.2）、
  HEAD 签名的助手 `tests/helpers/childFusionLaunch.ts`（以生产工厂构造；实现门细项 4 订正：取用的是 7 个测试文件〔rfc199、rfc349-adapter、rfc359-w8-child-launch、rfc370-closure、rfc386、rfc387、rfc658〕与 3 个助手〔topology、productionTaskLaunch、childFusionLaunchGoldens〕，原写“9 个测试文件与 2 个助手”）；过时注释（`domain/workgroupRuntimeConfig.ts:3-4`、`:11-12`，
  `application/adapters/knowledge-evolution-adapter.ts:2-3`）；RFC-653 下限（实测 615 / 204 / 81 / 25 / 0 → 616 / 207 / 82 / 25 / 0：两个回调仍是两个作用域，运行器加 1 个作用域、1 个转交、3 个入口
  声明；设计门 N1）；RFC-624 新规则（四个旧路径，含编解码）；guard-manifest；池文件；`windows-platform.yml` 两处清单各列四个新文件。不动：P0 变异清单、推送的 PostgreSQL 门清单、RFC-662 预言总数。

## 3. 偏离与余项

- 无偏离。
- 推送 CI 看不见的一类（设计门 N4，接受，同 RFC-681 §2.1）：SQLite 上 BEGIN IMMEDIATE 下锁不发语句、事务句柄就是根对象，锁的次序与位置（M02、M03）与句柄的挪动（M04、M42）在推送上
  只有源码守卫抓，夜间 PostgreSQL 黄金抓。
- 与姊妹批的共享文件（设计门 N3）：把本批补丁 3-way 合到 RFC-692 的模拟上，`windows-platform.yml`、guard-manifest、RFC-624 守卫与规则、RFC-629 下限、池文件 6 个文件冲突；与 RFC-694
  在 rfc386 `CONSUMERS`、实时捕获适配清单、rfc328 `:569` 与 `windows-platform.yml` 是相邻行——“不共源文件”只对 `src` 成立，叠合后所有共享计数重测。
- 余项：根启动的准入事务（RFC-486 的裁定，不在 S15）；创建事件的命令身份（W9-C2，排在本批之后）；协调器与生命周期端口（S20）。

## 4. RFC-294 演进

S15 第十批：子任务与融合的启动进 application；task-execution 的启动在 infrastructure 只剩根启动的准入适配器（RFC-486）与写入协议。

## 5. 设计门（2026-12-11；派生只读 subagent，只审功能；在发布的 RFC-687〔`1ac7db6`，代码即 `6f65373a`〕上按整批模拟）

- **结论**：通过，无阻断项；5 条应改（都是设计文字错、含糊或不全）与 7 条细项已并入 §0–§3。模拟补丁 51 个路径（+6,540 / −456）：两条启动进 `application/launch/`、一个运行器、13 个成员的
  会话、3 个成员的融合读端口、存储在 `infrastructure/taskLaunchStore.ts`、三个 infrastructure 文件删除。
  - S1 编解码进 domain（共用的建任务成员只能收解码后的挂载）；S2 宿主快照早在 domain、删子任务里的副本；S3 两处接线都取 RFC-692 的形状、rfc319-cfg45 与 rfc108 的正则随改（rfc108 否则悄悄落空）；
    S4 锁清单补全（去掉 `persistence` 的 7 处、rfc658、rfc568、rfc349 提供方运行时、路径清单四个文件、过时注释）；S5 四处根本走不到的分支记为防御性代码。
  - 细项：N1 RFC-653 计数；N2 RFC-328 的子类型靠名字躲正则（改为显式块）；N3 与 RFC-692 / 694 的共享文件；N4 只在 PostgreSQL 看得见的变异；N5 错误类对子任务的作用；N6 `insertLaunchIntent`
    的返回类型；N7 rfc658 标题。
- **对拍**（入库黄金：子任务经 `ChildExecutionLaunchOperations` 端口、请求由 `inheritedCallSpace` 造，融合经五个成员；25 个场景、每个引擎 64 次调用、其中 41 次走错误路径）：HEAD 对候选完整
  记录深比较两个引擎 0 差异（HEAD 对 HEAD、候选对候选的第二份也 0）；候选上重复 SQLite 10 / 10、两个引擎 3 / 3。每个引擎：语句 SQLite 799、PostgreSQL 1,347（根 30、事务 1,317）；BEGIN / COMMIT /
  ROLLBACK 39 / 19 / 20（PostgreSQL 每个都带 SET SERIALIZABLE）；失败语句 1 条 CHECK；行 +378 / −80；时钟 / id 60 / 36；发布 / 提交 19 / 14 个子任务 + 5 个融合；工厂调用（工作流读 / 活跃用户 /
  成员行）28 / 25 / 19；注入的重放 2 次（在取号之后）；日志 SQLite 2 行（BUSY 重试）、PostgreSQL 0。行为套件：相关 SQLite 集合 385 个文件候选 4,395 过 / 4 跳 / 1 败（rfc321，HEAD 383 个文件
  4,352 / 4 / 1 同样那一败）；双引擎选集（调用工作流、调用工作组、子任务启动、融合与融合路由、锁、RFC-681～689 的黄金）HEAD 48 个文件 999 / 0、候选 50 个文件 1,066 / 0（+67 是守卫 14、黄金 51 与
  rfc359-w10 两个新的 AUDITED 用例）；RFC-681～689 的黄金在两个引擎上原样重放。
- **门的计数（HEAD → 候选）**：RFC-653 615 / 204 / 81 / 25 / 0 → 616 / 207 / 82 / 25 / 0（下限收紧）；RFC-673 235 不变（同样的点）；RFC-662 2,472 不变（17 个带码的点移进 application，预言相同）；
  `architecture-report --gates` 退出 0、计数相同；模块分层、`backend-value-scc`、上下文值 SCC、application 直接副作用 0；不可达 4；RFC-624 规则 50 → 51；guard-manifest 486 → 487（8 个触及行的行数
  同步）；s14 非状态快照 `childExecutionLaunchOperations.ts` 1 → `taskLaunchStore.ts` 1；RFC-328 账本 `launchPreparedChild` → `advanceBranchStartedAt`、同一类、总数不变；depcheck 5,024 → 5,025
  个模块 0 违例；`lint:promises`、tsgo、eslint（46 个文件）、prettier 无问题；池文件只读池 814 → 815；启动静态闭包两种口径都不变（出 4 个文件、进 4 个）。
- **后端全量**（SQLite、提交后的副本）：3,329 个文件、28,777 个用例，28,638 过 / 138 跳 / 1 败——`rfc321`（副本没有可达的账本历史，HEAD 同样失败）；重的一对（rfc629 两个）35 / 35；最后一次守卫
  修改连同 rfc317 与 rfc624 复验 129 / 129。
- **测试与变异**：新守卫 15 个用例（语料下限 3,000，每条判据带负对照）；入库黄金 `tests/rfc695-child-fusion-launch-goldens.test.ts`（助手 `tests/helpers/childFusionLaunchGoldens.ts`、夹具 2,984 行）——
  C01～C17（子任务）与 F01～F08（融合）。变异 42 个，全部在推送上被抓：守卫抓 39 个、SQLite 黄金 34 个、夜间 PostgreSQL 黄金 39 个；只有守卫抓的 M03、M21、M24、M25（后两个行为等价），只有黄金抓的
  M20、M31、M41；既有行为套件只抓 8 个。
- **模拟相对设计的偏离**（已并入上文）：编解码进 domain（S1）；两处接线取存储的依赖工厂、rfc319 与 rfc108 的正则随改（S3）；删宿主快照的副本（S2）；`windows-platform.yml` 列四个文件、RFC-624
  规则四个旧路径、rfc658 七个键；`insertLaunchIntent` 返回 `unknown`（N6）；黄金在 C06 关掉外键播种；HEAD 签名助手定名 `tests/helpers/childFusionLaunch.ts`。

## 6. 集中验证（2026-12-11；提交后的副本：叠在 RFC-692 的候选之上〔其下是已发布的 RFC-693 与重放累加修复〕，RFC-695 一个提交，51 个路径）

- **候选**：设计门补丁 3-way 合到 RFC-692 的候选上，冲突只在共享文件（`windows-platform.yml`、guard-manifest、RFC-624 守卫与规则、RFC-629 下限、池文件）——各取 RFC-692 一侧，再逐项加上本批的改动
  （两处路径清单：删掉的两个旧文件换成四个新文件；RFC-624 规则列表加 `RFC695_RULE`、`toBe` 52 → 53；下限按两批相加并实测；guard-manifest 加一行、只同步改过的守卫行数；池文件重生成）。另按设计门
  N2 的裁定给 RFC-328 账本加 `taskLaunchStore.ts` 的显式块（交回 HEAD 的 continuation-admission），去掉模拟加进文件正则的那一项（显式块在前，那一项已走不到；RFC-692 的存储同样不在正则里）。
- **静态**：tsgo、eslint `--max-warnings 0`（46 个后端 TS 文件）、prettier、`lint:promises` 无问题；depcheck 5,038 个模块 0 违例；`architecture:report --gates` 退出 0（模块分层、`backend-value-scc`、
  application 直接副作用、`unconsumed-public-symbols-task-execution` 0；task-execution 组合的控制流 9 不变；不可达 4）。
- **RFC-653 全仓实测**（叠合候选上）：作用域 / 入口声明 / 转交 / 未解析 621 / 222 / 87 / 25、0 条发现、0 处外层累加——下限 621 / 222 / 87 正好贴住。关键检查一次跑：rfc629 全仓扫描、rfc653 对照、
  `rfc328-architecture-guards`（显式块后账本总数与分布不变）、`rfc376-report`、新守卫、SQLite 黄金、RFC-624 守卫，185 / 185。
- **后端全量**（SQLite、`--isolate --randomize`、三路并行）：3,334 个文件、28,863 个用例，28,723 过 / 138 跳 / 2 败——`rfc321`（副本没有 git 历史）；`rfc167` 的 “approve: snapshot swap …” 又在 5 秒轮询上限
  越线（5.31 秒；那一段负载 25～35，两个门同跑）。同一负载下交错测时证明与本批及其下各层无关（见 RFC-692 design §6），按仓库规则修测试：`settleTask` 上限 5 → 12 秒（`972219eb`）。真实 home 下无遗留。
- **PostgreSQL**（`r681-pg`，17.12，两个引擎）：设计门的双引擎选集（调用工作流、调用工作组、子任务启动、融合与融合路由、锁）加 RFC-681～689、692、693 的黄金与新守卫、新黄金，52 个文件 1,159 个用例
  全过（993 秒）。
- **黄金重复**：SQLite 20 / 20（每次 26 个用例）；两个引擎、`autovacuum_naptime=1s` 下 8 / 8（每次 51 个用例）。

## 7. 实现门（2026-12-11；派生只读 subagent，只审功能；候选 `3c22aba`〔叠在 RFC-692 的候选 `c5d064a` 上〕，行为的 HEAD 是 `c5d064a`）

- **结论**：通过；无阻断、无应改，4 条细项，只动测试的补丁修了前三条（候选在 RFC-692 终版上的叠合是 `745d03e`）：
  - 细项 1：黄金助手只在模块载入时装一次日志捕获（`tests/helpers/childFusionLaunchGoldens.ts:161-166`）；设了 `AW_TEST_SHARED_APP_POOL=1` 时 `sharedPoolReset` 每个用例后
    `resetLoggerForTest()`，C16 与 F08 在 SQLite 上丢掉记录的 BUSY 重试行（单独跑在那种复位下 49 / 2、排在共享 PostgreSQL 批末尾 128 / 2）。CI 碰不到（分析器因 `Date` 写、`mock.module` 与日志改写器把黄金隔离），
    但这是黄金唯一依赖进程状态的地方——改为每次录制开始时再装一次（那种复位下 51 / 51、隔离两个引擎 51 / 51）。
  - 细项 2：C06 的外键开关（SQLite `PRAGMA foreign_keys`、PostgreSQL `DISABLE TRIGGER ALL`）在播种写抛错时不复原——改用 try / finally（PostgreSQL 一侧要超级用户，CI 用 `postgres`）。
  - 细项 3：守卫只按位置检查清理状态的标记——把标记挪进可串行化回调、在追加事件与 COMMIT 之前（变异 N17）能过正面判据，只因一个负对照的前置 `childText.includes(from)` 断了才在推送上被抓
    （后果：追加或 COMMIT 失败时调用节点的清理会读到 `committed`）。补了显式检查“回调里不碰 `space.cleanup.state`”与它的负对照，guard-manifest 的行数 1099 → 1110；修补后的守卫 15 / 15，对 N17
    正面用例红“the cleanup state marked in the callback”。
  - 细项 4：§2 里取用 HEAD 签名助手的文件数订正（已改）。
- **对拍**：黄金完整记录（`AW_RFC695_FULL_DUMP`）深比较两个引擎 0 差异；HEAD 的记录与设计门在 `1ac7db6` 上的相同、候选的与设计门的候选相同；入库夹具在 `c5d064a` 上原样重放 51 / 51，证实 `1ac7db6`
  的录制在 HEAD 上仍成立。每个引擎 HEAD 与候选各项计数相等：25 个场景 / 64 次调用 / 41 个错误结果；语句 SQLite 799、PostgreSQL 1,347（根 30、事务 1,317）；BEGIN / COMMIT / ROLLBACK 39 / 19 / 20
  （PostgreSQL 39 个 BEGIN 都是 SERIALIZABLE）；失败语句 1 条（挂载的 CHECK）；行 +378 / −80；时钟 / id 60 / 36；发布 19（都在根句柄上）；提交 14 个子任务 + 5 个融合、`coordinatorFor` 14；
  工厂调用 28 / 25 / 19；事件 368。融合路由：一个一次性记录器经引导的 `composeDaemonTaskExecutionModules`（提供方运行时的 `fusion` 成员由新的存储工厂造）驱动 `createFusion`、`reconcileFusion`、
  `rejectFusion`、`cancelFusion`、再 `reconcileFusion`、缺技能的 `createFusion`，每步记结果、语句（连同值、失败与连接）、驱动请求与行差，每个引擎 6 步（SQLite 182 条语句、PostgreSQL 252 条）
  ——HEAD 对候选 0 差异（HEAD 对 HEAD 的噪声底只有 PostgreSQL 驳回一步里两条独立根读的良性换序）。调用节点执行器未逐语句对比（真实驱动在后台写），执行器套件两个引擎 HEAD 39 个文件 550 / 0、
  候选 41 个文件 618 / 0（差的正好是守卫 15、黄金 51 与 rfc359-w10 两个新的审计项）。
- **门的计数**：`architecture:report --gates` 退出 0、除 SHA 外输出相同；模块分层 / 值 SCC / application 直接副作用 0；task-execution 组合控制流 9；不可达 4；RFC-653 620 / 219 / 86 / 25 / 0 / 0 →
  621 / 222 / 87 / 25 / 0 / 0（下限贴住）；RFC-673 235（同样的点）；RFC-662 2,472、预言相同（17 个带码的点移进 application）；RFC-624 52 → 53；guard-manifest 488 → 489（8 个触及行的行数都等于
  `wc -l`，rfc386 与 rfc568 在 HEAD 上就是旧数，现已正确）；RFC-328 108 项、分布相同——启动存储只有一条账本项 `taskLaunchStore.ts#advanceBranchStartedAt#tasks#1`，分类与 HEAD 的
  `launchPreparedChild#tasks#1` 相同，显式块对它正确；depcheck 5,037 → 5,038；tsgo、eslint（46 个文件）、prettier、`lint:promises` 无问题，池文件同步。
- **四处走不到的分支**：都逐字随迁（所有者缺失的 409、主仓库的裸 `Error`、空分支回退、遍历遇悬空链接即停）；守卫数两个错误点、锚定另两处，负对照覆盖 64 链上限与重复检查；HEAD 上重放证实 C02
  （第二次调用两个引擎都撞挂载 CHECK、回滚）与 C06（遍历读 `t-parent`、再读不存在的 `t-gone` 即停、只锁 `[t-parent]`、启动成功）记录的就是 HEAD 的行为。
- **变异**（48 个）：全部在推送上被抓；只有守卫抓的 M03、N09（`insertLaunchIntent` 变 async）、N16 / N17（N17 原来只靠负对照的前置，补丁后正面判据直接抓）；只有黄金抓的 M20、M31、M41；
  N05 / N06（提供方接线的等价改写）由 rfc108 与 rfc319-cfg45 抓。推送的 PostgreSQL 门清单里的 17 个文件都不碰子任务与融合启动，PostgreSQL 黄金只在夜间。
- **确定性**：ULID 按语句次序编号、编号后行再排序；启动里的读都按主键或当集合用，C04 乱序插入；墙钟遮蔽有词边界；PostgreSQL 驱动的时钟读按帧排除；一次性钩子每个场景开始与 `finally` 里复位；
  注入在取号之后、一次性；`LOG_LEVEL=warn` 26 / 0；模块 mock、`Date.now` 补丁与日志不复原——只因文件隔离才安全。两个引擎隔离再跑 4 次都过；非隔离的共享 PostgreSQL 批（排在 rfc349-adapter、
  rfc359-w8、rfc370-v20、rfc658 之后，三种次序）130 / 130——没有 RFC-682 那样对新进程的依赖；唯一的进程状态依赖是细项 1。
- **共享测试设施**：守卫在只读池（推送 2 / 4、夜间 15 / 16，分析器无违例）；黄金隔离（推送 4 / 4 只 SQLite、夜间 11 / 16 `isolated-pg-1` 双引擎）。经分片运行器自己的单元规划跑守卫、黄金与 43 个
  启动 / 融合 / 锁文件：推送形态只读 135 / 0、内存 26 / 0、应用池 214 / 0、隔离 154 / 0；夜间形态 135 / 0、9 / 0、128 / 0、PostgreSQL 内存 29 / 0、PostgreSQL 应用 18 / 0 与 128 / 0、隔离 304 / 0。
- **其他运行**：候选的相关 SQLite 集 385 个文件 4,401 过 / 4 跳 / 1 败（`rfc321`，HEAD 同样）。
- **补丁复验**（本会话，叠在 RFC-692 终版上的 `745d03e`）：tsgo、eslint、prettier 无问题；两个引擎上黄金与守卫 66 / 0；guard-manifest 与池文件无漂移。
