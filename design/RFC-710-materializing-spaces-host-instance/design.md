# RFC-710 设计：platform/workspace 的物化租约归宿主实例

落点：`platform/workspace/materializingSpaces.ts`（工厂与类型）；task-execution 的 `scratchWorkspacePreparation.ts`、`preMaterializedRepositoryWorkspace.ts` 与路由工作区参与者（收实例）；source-control 的
`workspaceMaterializer.ts`、准备桥与 scratch 效果、`local/repositoryPreparation.ts`、`fileRepositoryPreparationEffects.ts`、`crewstation/crewstationWorkspace.ts`（`bind(materializingSpaces)`）与
`taskImageWorkspace.ts`（不收表：它的清理从不持有租约，改调只消费清理账的 `cleanupMaterializedSpaceLease`；设计门 S3，实现门 N3 订正措辞）；bootstrap 的 `deploymentProfile.ts`（宿主状态组加成员）；bootstrap 的宿主状态组（RFC-709 立）、两个部署配置与 worker 组合、`daemonSession.ts`（维护快照）、`daemonApplication.ts` 与任务执行包（交下去）。
RFC-294 S20 第六族。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **工厂留在原文件**：`createMaterializingSpaces(): MaterializingSpaces`（就是那张 `Map<string, MaterializingSpace>`，语句经局部解构或参数逐字保留）。
2. **谁造实例——宿主（部署配置）**，按 R35“按物化目标判互斥范围”与 design §10.4“共享资源另判”：租约保护的是应用 home 下的目录，提供方切换时源与候选共用应用 home；冻结排不空的工作在候选维护时仍可能持有
   租约，今天进程级的表让候选的快照看得见它们。按应用造就是“同一物理目标上的两把独立内存锁”，收窄了今天的保护（CLAUDE.md RFC 第 7 条）——否决。部署配置每个进程造一次（生产里即宿主），放进 RFC-709 立的
   `hostState`，配置自己的维护谓词用同一个实例。
   - 不做持久认领：纯搬迁不需要（一个应用 home 只有一个守护进程；跨进程的 worker 只拿快照；持久仲裁已由准备 journal 的比较交换与终态维护的认领承担），改成每次启动写库是行为变化，另立。
   - 否决记为账本例外（S20 退出门不成立）。
3. **注入**：`hostState.materializingSpaces` 必填；独立部署在 `standaloneSelections` 里造，谓词 `isMaterializingTask: (taskId) => materializingSpaces.has(taskId)` 用同一个 const；托管在 `composeCrewStationProfile` 里造，
   交给 `workspace.bind(...)` 与选择；worker realm 各一份从不写入的表（`standaloneMaintenanceWorkerEffects.workspaceMaintenance`、worker 图的准备输入、`createCrewStationMaintenanceEffects` 里的
   `workspace.bind(createMaterializingSpaces())`——设计门判每处一份胜过每个 worker 图一份：worker realm 里没人读写，按图共享要给 `MaintenanceWorkerScope` 与托管效果工厂的合同加字段，N5）。生产里恰好五处构造、都在函数里。
   会话：`snapshotMaintenanceTaskIds(activeTaskIds, input.hostState.materializingSpaces)`；应用：`composeDaemonApplication` 从 `input.hostState` 读出、以任务执行输入的顶层字段
   `DaemonTaskExecutionInput.materializingSpaces: DeploymentHostState['materializingSpaces']`（紧挨 `appHome`）交给任务执行包，包里简写交进准备输入（桥与效果）与路由工作区依赖（两种准备）→ `prepareScratchWorkspace` /
   `preparePreMaterializedRepository`；物化器经依赖收表（`deps.materializingSpaces` 必填，以交叉类型加在 `materializeSpaceWithProvider` 的依赖上、`WorkspaceMaterializationDependencies` 不变）——仓库物化从不取租约，
   但 `RepositoryPreparationInput`、`composeLocalRepositoryPreparationEffects` 与 `createFileRepositoryPreparationEffects` 因此要带着它（设计门 S3）；source-control：物化桥的 `commitMaterializedSpace(space, ms)`、`cleanupMaterializedSpace(space, ms, hook)` 与 scratch / 准备效果；任务镜像调 `cleanupMaterializedSpaceLease`
   的清理（它从不持有租约，行为相同）。
4. **C14 状态归属**：

   | 对象       | 创建者                   | 共享键                                      | 并存实例                                                                                                                                                                | 切换                                                                         | 停止                                                                                                                                                                                          |
   | ---------- | ------------------------ | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | 物化租约表 | 部署配置（每个进程一次） | 任务 id（目录在应用 home 下按任务 id 命名） | 同一守护进程的源与候选、各写者与维护快照共用；分别组合的配置各一个（隔离只在不同的 home 上成立：同一 home 上两张独立表无法互斥，生产里造不出来）；worker realm 只读快照 | 切换前后同一个实例，候选的维护快照看得见源上排不空的工作的租约（与今天相同） | 随进程释放；条目在提交或清理后删除；重启丢租约后，未准入的计划先被当作在用交给 source-control，24 小时下限只作用于补偿的计划与没有计划的目录（设计门 N2）；过期持有者的准入经持久比较交换 409 |

5. **不变量**：一个守护进程内每处登记 / 删除的位置、维护快照的内容、错误与时序不变；不加 facade。清单变化（设计门 N3）：`ambientWiring` −1、`crossContextImports` +4（+8 / −4）、`moduleSymbolOwners` +2、
   `mutationEntrypoints` +1；`publicSurfaces` 不变——架构报告的消费方正则读注释，`deploymentProfile.ts` 的注释里别写“task id”一类词。

## 1. 盘点（调研于 `94ed8f8cf` 的代码）

- 状态 `materializingSpaces.ts:6`；写者：`scratchWorkspacePreparation.ts:106`（登记）、`:172`、`:178`、`:188`（删除），`preMaterializedRepositoryWorkspace.ts:144`、`:255`、`:261`、`:271`，二者经
  `taskRouteWorkspaceParticipant.ts:231`、`:241` ← `rootTaskLaunch.ts:312`（提交 `launchTask.ts:63`、回滚 `rootTaskLaunch.ts:209-213`）；source-control `workspaceMaterializer.ts:846`、`:902`、`:494`、`:503`，经
  `repositoryPreparationBridge.ts:121`、`:149`、`:153` 与 `deferredRepositoryPreparation.ts:453`、`:798`，以及 `fileScratchWorkspaceEffects.ts:22`。
- 读者：`snapshotMaintenanceTaskIds`（`daemonSession.ts:931-933`，维护的载荷来源 `:318`）→ 准入时快照（`maintenanceService.ts:240-257`、`:474-489`）→ worker 的受保护集合（`workspacePreparationGc.ts:103-119`、
  `:48-52`；`workspaceMaintenance.ts:252`、`:320`、`:414-417`、`:446-449`）；部署配置的谓词（`standalone.ts:124`、`crewstationWorkspace.ts:179`）只被 worker 的清理用。
- 24 小时下限：`workspaceMaintenance.ts:29` 与 `nodeWorkspaceMaintenanceFilesystem.ts:148-152`、`workspacePreparationGc.ts:18`、`:52`；启动租约 `daemonStart.ts:200-209`；持久仲裁
  `scratchWorkspacePreparation.ts:18-39`、`:55-63`、`preMaterializedRepositoryWorkspace.ts:50-78`、`workspaceMaintenance.ts:97-137`。

## 2. 测试策略

- **新守卫** `tests/rfc710-materializing-spaces-host-instance-boundary.test.ts`：`materializingSpaces.ts` 无模块状态；工厂的生产构造点（两个部署配置的组装函数，worker 组合各一处）钉住、普查跳过 bootstrap 文件；每一层字段必填；
  登记 / 删除的位置；任务镜像的清理（`cleanupMaterializedSpaceLease(decodeMaterializedSpace(value).cleanup)`）；用伪造语料（rfc317 要求）与真实源码的改写做负对照。
- **两个应用的测试** `tests/rfc710-materializing-spaces-two-applications.test.ts`（按 plan §7 AC-15 物理资源一行）：一个配置、一个应用 home 交给两个应用时——进入 scratch 效果（物化器跑之前）时配置的表里已有路由的租约
  （设计门 S1：scratch 启动同一个键写两次，物化器在桥的 `legacy.commit` 里先于路由自己的 `commit()` 释放，只看快照与提交后的空表抓不到任务执行包给路由工作区一张新表的错接），A 的租约出现在 B 的维护快照里、
  B 的 scratch 清理跳过它，失败路径之后表为空；分别组合的配置与 home 互不影响；接管：重启丢租约、清理补偿、过期持有者的准入 409（调研指出这一条今天没有断言，补上）；表的单元用例。孤儿阶段要挂住仓库启动与
  git-HTTP 夹具（会进 git-HTTP 池），不在本测试里——设计门在两个引擎上对拍过它不变（S4）。
- **随改的测试**（调研实测约 35 个文件，设计门补了四处）：`rfc382-daemon-task-execution-bundle`（`snapshotMaintenanceTaskIds(...)` 的文本锁）、`rfc394-deployment-profile`（托管的 `hostState` 键清单多一项，并加
  运行期检查：托管绑定的 `isMaterializingTask` 读的是配置自己的表、每个配置各一张——抓 M03、M15）、`rfc527`（worker 的 `preparationInput` 文本锁）、RFC-709 守卫里删 `hostState: { callGraphIndex },` 字面量的那个
  真实源码负对照（RFC-709 实施时改成不依赖成员清单；否则本 RFC 改它）；助手收可选的租约表、默认新造；观察租约的测试经夹具共用一张；`rfc165` 的 GC 与 scratch、`rfc199`、`rfc363` 的准备准入与冻结物化、`rfc370` 的 scratch 效果、`rfc391`、
  `rfc395-ii-pre` 的叶子文本、分析器的池安全清单、`rfc546`、账本（−1 行）、选择键（宿主状态组里多一项不改键数）。
- **计数预期**（叠在 RFC-709 之后，设计门实测）：普查 211 → 210；`pending` 8 → 7；族 2 → 1（只剩 task-execution）；池安全清单 7 → 6；rfc629、rfc700、选择键不变（宿主状态组多一个成员）；池只读 828 → 829、语料簇
  179 → 180、应用 1,435 → 1,436；guard-manifest 495 → 496（基线上 rfc391、rfc395-ii-pre 两行已过期，连同 rfc546、RFC-709 守卫、rfc527 重数）。
- **集中验证**：按 RFC-294 plan §0 第 7 条在共享 main 上进行、不建临时副本，确切提交以托管 CI 为准。

## 3. 偏离与余项

- 无偏离。说明：租约表不改成持久认领是有意的（§0 第 2 条），由 R35 / design §10.4 的“多进程或接管时用持久认领”——本场景一个应用 home 只有一个守护进程、worker 只读快照、接管由既有的持久仲裁兜住。
- 余项（既有、本 RFC 不改）：维护看到的是准入时的租约快照；守护进程 realm 的 `isMaterializingTask` 谓词无人调；RFC-706 登记的冻结排不空问题（`docs/audit-backlog.md` 2026-12-15）。

## 4. RFC-294 演进

S20 第六族：platform/workspace 的模块级服务状态清零（宿主实例，经部署选择的宿主状态组）。

## 5. 设计门（2026-12-16；派生只读 subagent，只审功能；叠在 RFC-709 设计门的候选上整批模拟）

- **结论**：通过，4 条应改与 6 条细项（都已并入上文）：S1 两个应用的测试要在进入 scratch 效果时断言配置的表已有路由的租约、失败路径之后表为空，否则抓不到路由工作区的错接（M24）；S2 设计漏了四处既有的锁
  （rfc382、rfc394、rfc527、RFC-709 守卫的字面量负对照），并建议给 rfc394 的托管用例加运行期检查；S3 绑定名（会话读 `input.hostState.materializingSpaces`、任务执行输入的字段、物化器经依赖收表）与落点清单；S4 两个应用
  的测试只覆盖 scratch 阶段、孤儿阶段另有对拍。细项：N1 配置谓词在生产里从不被调；N2 C14 停止一栏；N3 清单变化与注释里的词；N4 计数；N5 worker realm 每处一份；N6 同一 home 上两个分别组合的配置。
- **对拍**（探针 1，HEAD 与候选、两个引擎、12 个场景，规整端口与仓库哈希后 **0 差异**）：scratch 启动的提交、建目录失败〔物化器提前释放路由的租约，同 HEAD〕、效果抛错〔500〕、上传失败后回滚〔422〕；仓库启动的同步
  提交、上传回滚、未知引用〔`repo-ref-not-found`〕、延后准备〔无租约调用〕；桥的遗留路径〔提交、清理、初始化失败〕；维护时持有租约〔scratch 租约：快照 `[ID1]`、一天后 worker 清理扫 2 删 0 跳 2、应用自己的清理
  在无保护时扫 1 删 0 跳 1；仓库租约的孤儿阶段同理〕；接管〔无保护的清理补偿扫 1 删 1，挂住的启动 409〕。探针 2（两个应用）：一个配置——HEAD 与候选相同；分别组合的配置与 home——HEAD 上 B 共享 A 的租约，候选隔离
  （预期的变化）；同一 home 上分别组合的配置见 N6。
- **归属**（源码全部复核）：源与候选共用一个 home（`daemonSession.ts:279`，两次组合会话展开同一份 `sessionInput`，`daemonStart.ts:341`）；一个 home 一个守护进程（`daemonStart.ts:200-209`、`installationPaths.ts:33`）；
  worker 只读准入时的快照（`maintenanceService.ts:244-257`、`:484-489`，`maintenanceWorkerRuntime.ts:326`，`workspacePreparationGc.ts:103-119`）；持久仲裁已在（journal 按版本与属主 fence 的比较交换
  `workspacePreparationJournal.ts:50-57`，`workspace-preparation-owner-changed`）；排不空的工作经同一个路由工作区取租约。**按应用会收窄保护**：切换期间候选的快照漏掉源的租约，保护只剩“计划当作在用”与 24 小时
  下限——超过 24 小时的准备会在途被补偿、其启动 409，而今天成功（探针 S10 与两个应用的接管用例复现）。**宿主级、不加持久认领就够**。源与候选会话共用实例的证据是结构性的，没有经真实的 `startCommand` 跑切换——
  实现门可补。
- **门**：普查 211 → 210；账本 8 → 7、族 2 → 1；`rfc546` 7 / 1；`architecture-report --gates` 除提交头外相同，清单见 §0 第 5 条；模块分层、`backend-value-scc`、rfc376 报告、表归属、RFC-653 / 662 / 624 都过；
  分析器池安全 7 → 6；depcheck、`lint:promises`、tsgo、eslint、prettier 都过；计数见 §2。
- **测试**：SQLite 核心层 329 个文件 3,011 过 / 10 跳 / 4 败（S2 的四处锁，改后 23 个改动与新增文件 231 / 231、7 个治理文件 314 / 314）；PostgreSQL 两个应用的测试两个引擎 9 / 9、16 个文件的抽样 298 / 298
  （108 个 PostgreSQL 用例）；没有超时、没有重跑。
- **变异**（28 个，全在推送上被抓，新守卫抓每一个）：只有守卫抓的 M09（提交前就释放）、M14（路由依赖可选加兜底）、M18（任务镜像改回 `cleanupMaterializedSpace`）、M19（提交不释放）、M22（在 journal 行之后才取租约）、
  M27（遗留清理用新表）、M28（准备输入拿到新表）；M24、M04 在补了进入时的断言后由行为抓到；其余由两个应用的测试、rfc165、rfc199、rfc363、rfc382、rfc391、rfc394、rfc395-ii-pre、rfc431、rfc527 与类型检查抓。
- **补丁**：`rfc710-gate-sim.patch`（60 个文件 +2,004 / −120，对 RFC-709 的候选）。

## 6. 集中验证（2026-12-16；按 RFC-294 plan §0 第 7 条在共享 main 的工作树上，不建临时副本）

- **实施**：设计门的整批补丁（60 个文件，对 RFC-709 的候选）落在共享工作树上，叠在已提交的 RFC-709（`a9c14f97`）之上；与其他会话的在制改动不相交。三处与 RFC-709 入库时的修补相撞，按意图重做而非照抄：
  guard-manifest（新守卫一行，rfc391、rfc546、rfc395-ii-pre、rfc527 与新守卫重数）、池文件（重新同步）；RFC-709 守卫的真实源码负对照在 RFC-709 实施时已改为按成员匹配，本 RFC **不再改它**（设计门补丁里那一处丢弃）。
  RFC-709 入库的启动测试 `rfc709-start-command-host-state` 加三条断言：两个提供方会话拿到配置的同一张租约表、同一个配置再启动保留、另一个配置有自己的。冻结的候选补丁 `r710/rfc710-cand.patch`（60 个文件）在 `26688ffe7` 上干净施加，供实现门按路径审。
- **静态**：tsgo、改动与新增的 57 个后端文件 eslint `--max-warnings 0`、prettier、`lint:promises`、depcheck（5,121 个模块 0 违例）、池 `--check`（只读 829、语料簇 180、应用 1,437——应用池比 §2 的预期多 1，是 RFC-709
  入库的启动测试）都过；guard-manifest 496 行。
- **后端全量**（SQLite，`--isolate --randomize`，三条线加两个内存重的架构文件；清单取自文件系统，两个新测试在内）：3,363 个文件，29,076 过 / 142 跳 / 0 败；真实 home 无残留。覆盖范围说明：按 `git ls-files`
  取语料的用例看不到两个未提交的新测试文件。
- **PostgreSQL**（两个引擎，50 个文件 576 / 0，其中 PostgreSQL 用例 261 个）：改动的测试里带提供方矩阵的 15 个、文件名涉及物化 / scratch / 准备 / 维护 / 任务镜像的套件、RFC-709 的两个应用与启动测试。

## 7. 实现门（2026-12-16；派生只读 subagent，只审功能；按路径审冻结的候选补丁，基线为 `26688ffe7`〔已含 RFC-709〕）

- **结论**：通过，1 条应改与 5 条细项：
  - **S1 守卫只认得叫 `materializingSpaces` 的表**：④“每处租约在 HEAD 取放的位置”只记接收者以 `materializingSpaces` 结尾的调用，没有别名检查、也不数交接（不像 RFC-709 的 `BOUND` / `SHORTHANDS`）——变异 N18
    （`admit()` 开头 `const leases = materializingSpaces; leases.delete(input.taskId)`，在启动事务里、任务行提交之前就释放）过了 tsgo、ESLint 与 258 个文件的测试（2,253 / 0）；46 个变异里 12 个只有守卫抓，其中
    M09、N11（准入时释放）、M22（journal 行之后才取租约）、N02（同步的仓库启动失败后租约留到重启）是真实的时序或泄漏变化。**修补**：守卫加 ⑥——不许别名（变量、解构、以 `MaterializingSpaces` 为类型而换了名的参数）、
    `materializingSpaces` 的交接恰好 13 处、表作为调用实参只在锚定的 4 处；三个负对照（准入时别名释放、多一处 `new Map()` 交接、换名的助手参数）与一处既有负对照随改；guard-manifest 行数 1092 → 1205。
  - 细项：N1 两个应用的测试里“B 的维护快照”用的是测试交进去的表，抓不到会话接错表（M06 由守卫、rfc382、rfc391 的文本与 AST 锁抓）——注释改为说清它检查什么；N2 `await held.gate.entered` 在启动于到达 scratch
    效果之前就失败时永不结算、只能等单测超时——改为与启动竞速（新助手 `reached`，启动先结算就带着应答失败）；N3 design 开头说 `taskImageWorkspace.ts` “收实例”，其实它不收表——措辞订正；N4（信息）仓库启动的失败路径释放
    与释放时序没有行为测试——行为用例要挂 git-HTTP 夹具（进 git-HTTP 池，§2 已说明不在本测试里），由守卫 ④ 的位置锚点与新的 ⑥ 兜住，不另加；N5（信息）两个应用的测试推送只跑 SQLite 半边、PostgreSQL 半边在夜间（与 RFC-709 相同）。
- **对拍**：设计门的探针 1 原样重跑，HEAD 与候选 SQLite 12 条、两个引擎 24 条记录，规整端口与仓库哈希后 **0 差异**（每个引擎 64 次租约表操作，加应答、任务行、journal 状态与 GC 回执）；探针 2：一个配置与 home——与 HEAD
  相同；分别组合的配置与 home——HEAD 共享、候选隔离（预期）；同一 home 上分别组合的两个配置（N6，只有测试造得出）——B 的 GC 删掉 A 在途的 scratch 目录，即 §0 第 4 条记的形状。**经真实的 `startCommand`**：
  `rfc709-start-command-host-state` 2 / 2；候选会话拿到新表（M17）、初始会话拿到新表（N06）都让它变红。
- **落位与门**：`materializingSpaces.ts` 无模块状态（一个接口、一个类型与工厂）；生产里恰好五处构造、都在函数里；每层字段必填、`src` 里没有 `?.` / `??` 兜底；15 处登记 / 删除 / 读的位置逐文件、按顺序与 HEAD 相同；
  普查 211 → 210，账本 8 → 7、族 2 → 1，池安全 7 → 6；`architecture-report --gates` 除提交头外相同，清单变化恰如 §0 第 5 条；分层、value-SCC、RFC-653 / 662 / 624、depcheck、池、guard-manifest（496 行）都过。
- **变异**（46 个：设计门的 M01～M28 加 N01～N18）：除 N18 外全在推送上被抓、没有只在夜间的；N18 由修补后的守卫抓（另：N16 会话以 `new Map()` 重述 `hostState`，原来只有 RFC-709 守卫与 rfc394 抓，修补后本守卫也抓）。
- **确定性与助手**：两个应用的测试两个引擎随机种子 6 遍各 9 / 9；改过的助手的 217 个使用方 SQLite 1,516 / 0，PostgreSQL 抽样 25 个文件 364 / 0（169 个 PostgreSQL 用例）。按 CI 的规划与环境跑：守卫在推送 2 号分片的只读池单元
  （754 / 0）、两个应用的测试在 2 号分片的应用池单元（489 / 0）、启动测试在 4 号分片的应用池单元（425 / 0），夜间的 PostgreSQL 共享批 178 / 0。
- **修补与复验**（本会话，共享 main）：施加实现门的守卫补丁（S1）；两个应用的测试改 N1 注释、N2 竞速；design 开头订正 N3。按 RFC-294 plan §0 第 7 条复跑 `tests/architecture/` 全部、扫测试树的守卫与 RFC-709 / 710 的
  测试共 186 个文件 1,946 个用例 0 败；两个应用的测试 PostgreSQL 两个引擎 9 / 9；tsgo、ESLint、prettier 都过，guard-manifest 行数相符。

## 8. CI 与 AC-15 的证据（2026-12-16）

- **CI**：CI：exact SHA `6260c604` 的主 CI run 49775192988（完整档）第 1 次尝试**红**——26 个作业通过、3 个按档跳过、2 个失败：Frontend tests（ubuntu 分片 1/2）里 `skills-detail-save-channels.test.tsx` 的“response loss stops the pipeline and stable reconciliation marks an applied intent clean”在 afterEach 报 `PUT http://daemon.test/api/clarify/nr_clarify/draft` 逃出了 mock（4,240 个用例里唯一的失败），以及随之红的汇总作业 `CI required`。**不归本 RFC**：本 RFC 不改前端（`a9c14f97..6260c604` 的 `packages/frontend` 差异为空），`a9c14f97`（RFC-709）的 run 49753892262 在同一棵前端树上两个前端分片都通过；泄漏的请求是 `rfc490-clarify-route.test.tsx`（路由 `nr_clarify`）驱动的澄清草稿保存，从它的用例逃到同一个 dom-shared worker 里的下一个用例——证据与待办入 `docs/audit-backlog.md`（归属待定）。未重跑、不以重跑转绿为据。同 SHA 的 windows-platform run 49775192797 与推送触发的 maintenance-soak-nightly run 49775192692 通过（CI timing refresh run 49777442189 跳过）。
- **后继证据**（不是本提交的 CI，按 CLAUDE.md 标明）：`712a0a6d7`（`6260c604` 的子提交，只改 6 个文档，代码逐字保留）的主 CI run 49778322651（完整档）第 1 次尝试全绿——28 个作业通过、3 个按档跳过，两个前端分片都通过，与上面那格红是同一棵前端树，再次说明它看调度。
- **AC-15**（RFC-294 plan §7.1 物理资源一行）：同宿主（同一个配置、同一个应用 home）两个应用共用一张租约表——A 在途的租约在 B 的维护快照里、B 的清理（worker 的 GC 与 B 自己的谓词）跳过它，提交后表为空；分别组合的配置与 home 隔离；
  接管——重启的配置表为空、24 小时下限保住年轻的工作、一天后持久认领补偿、过期持有者 409（`rfc710-materializing-spaces-two-applications`，两个引擎，推送跑 SQLite 半边、夜间跑 PostgreSQL 半边）；经真实 `startCommand` 的提供方切换——
  两个会话拿到配置的同一张表、同一个配置再启动保留、另一个配置各一张（`rfc709-start-command-host-state`）。C14 的状态归属表见 §0 第 4 条。**缺口**：同一 home 上分别组合的两个配置各一张表（N6，生产里造不出来）；仓库启动失败路径的释放没有行为用例（实现门 N4，由守卫兜住）；
  维护看到的是准入时的快照、冻结排不空的工作（既有，§3 的余项）。
