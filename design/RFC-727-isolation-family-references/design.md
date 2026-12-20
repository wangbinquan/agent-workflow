# RFC-727 设计：隔离一族与引擎状态的引用品牌

路径相对 `packages/backend/src/`；SC = `modules/source-control/`，TE = `modules/task-execution/`。调研全文（只读 subagent，HEAD `e4c85dc6b`）在本会话的 scratch 里，结论与依据摘入本文。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；设计门 2026-12-19 的结论已折入，§5）

1. **品牌留在 source-control，删 platform 的隔离合同**（调研的方案 C）。删除 `platform/contracts/isolationWorkspace.ts`（rfc376 的不可达文件账本要求删除、不留孤儿）。
   - 引擎的句柄族（`IsoHandle`、`IsoRepo`、`CanonRepo`、`MergeBackConflict`、`MergeBackResult`、`DiscardLock`）移到 TE `application/ports/isolationHandle.ts`，名字不变、引用字段打品牌
     （`import type` 自 SC `public/types`，既有的 TE → SC 边）；TE 文件改 import（引擎文件按 rfc402 / 403 / 404 / 405 / 413 只能经 TE `application/ports` 拿到品牌）。
   - SC 的原生句柄族在 SC 内部另立（`infrastructure/local/nativeIsolationHandle.ts`，名字加 `Native` 前缀、字段保持 `string`）；本地适配器 `localIsolationWorkspace.ts` 在端口边界铸造（SC 内部），
     原生的 `runAgent` 选项是属性类型、端口的方法参数带品牌，所以本地适配器包一层（设计门 N2）。原生与引擎两份只经 SC 公开的隔离端口相接，今天就是各自翻译（`localIsolationWorkspace.ts` 与 TE `isolationWorkspaceView.ts`）。
   - 否决：A 品牌下沉到 platform（推翻 RFC-726 AC-1，platform 增加 SC 的词汇与跨上下文的业务形状，违背 RFC-294 design §3.4）；B platform 的形状改泛型（保留共享内核，泛型漏进每个引擎签名）。
2. **隔离端口的 19 个成员打品牌**（`IsolationCanonicalRepository`、`IsolationRepository`、`IsolationWorkspace`、`IsolationRestoreInput`、`IsolationConflict` 与作用域的方法，
   及 `RepositoryWorkspaceReadQueries.isolationRoot` 的入参）。未绑定只在 `recoverKey`、`isolationRoot` 的 `persistedWorkspaceRef` 与 `IsolationRestoreInput.workspaceRef` 用 `null`（后者保持可选）；
   仓库引用按存储的写法 `RepositoryRef | ''`（第 3 条）。冲突容器一链（`MergeConflictRequest.containerPath`、代理与脚本端口的冲突解决器、`resolveIsolatedConflict`）、`ChildCallWorkspacePort.restoreIso`
   与修复读取的端口随之带品牌。
   - node_runs 的 iso 根：在端口记录 `NodeExecutionSnapshot`（TE `application/ports/nodeExecutionPersistence.ts`）的体内收窄为 `WorkspaceRef | null`，在实现端口的 infrastructure
     （`infrastructure/nodeRunSnapshot.ts` 与 `nodeRunQueries.ts` 的列；修复读取经同一列，不另解码）以 `workspaceRefFromStored` 解码。等价性：唯一的写入点只写容器路径、passthrough 不写
     （`engine/kernel/isolation.ts:127-133`），清除只写 NULL，`git log -S` / `-G` 查不到写 `''` 的历史提交；新用例钉住写入点。domain 视图不动（rfc395 钉着它）；`mergeRecovery.ts` 只改了两处签名的类型、组合绑定不动，rfc210 与 rfc420 钉住的行文本照旧（实现门 N3 更正）。
   - 收窄按名字传到 15 个记录（TE 9 个，collaboration 6 个：经 TE 公开的 `NodeRunFactSnapshot`，图上既有的边，只在类型上，各门计数不变）；`nodeRunQueries.ts` 里到
     `NodeRunFactSnapshot` / `NodeRunHistoryFactSnapshot` 的两处记录强转列为铸造（列的解码处）；collaboration `rerunLedger.ts` 的 `'done' as NodeRunRow['status']` 改为 `'done' as const`
     （守卫按名字认记录，`Pick` 了不含根的字段也算带品牌，设计门 S1）。
3. **引擎的挂载与任务根**：TE 自有的挂载类型 `TaskEngineMount`（单独的端口文件 `application/ports/taskEngineMount.ts`，`Omit<TaskRepositoryMount, 'repoPath' | 'worktreePath'>` 加
   `worktreePath: WorkspaceRef`、`repoPath: RepositoryRef | ''`），用于 `TaskMechanicsState.repos` 与携带它的端口（drive 快照的 `repositories`、`TaskRunPorts`、`IsolationMechanicsPorts`、
   `AutoCommitPushPorts`、`ReadonlyInspectionPorts`、`WrapperBodyMounts`）。
   - 在 drive 加载挂载的地方（`infrastructure/taskEngineApplicationPersistence.ts`）铸造一次：工作树以“已绑定”、仓库按存储的写法；零挂载的合成经 TE infrastructure 里包装 platform 投影的函数铸造
     （`infrastructure/taskRepositorySurface.ts` 的 `projectTaskEngineMounts`，不再在 composition）。同一处以“已绑定”铸造任务根 `TaskEngineTaskSnapshot.worktreePath`（设计门 S4：
     引擎的继承调用空间 `inheritedCallSpace` 用它回退，构造带品牌的物化记录；`ChildCallTaskFacts.worktreePath` 由它定型）。
   - 依据：drive 只在仓库准备答 `ready` 之后启动（`application/drive/taskDriveCoordinator.ts:207-209`），`ready` 检查的正是这个根（`infrastructure/deferredRepositoryPreparation.ts:108`）；
     挂载的工作树由根派生、根为 NULL 时才是 `''`。挂载的 `repoPath` 在零挂载的旧行里可能回退到 `''`（`platform/persistence/taskRepositorySurface.ts:104`），所以保留存储的写法并一路带到
     `IsolationCanonicalRepository.repositoryRef`、`IsolationRepository.repositoryRef`、引擎的 `IsoRepo` / `CanonRepo` 与提交的仓库身份；`RepositoryGitWorkspaceBinding.repositoryRef`（没有读者）放宽到
     `RepositoryRef | ''`（设计门 S6a：它的去处还有托管请求、场景摘要、模板变量与资源键，值都与今天相同）。
   - 去掉 canonicalDelta、commitPushBinding、taskEngineApplication 三条边与 commitPushAttempt 的工作区一半；两处 `IsolationCanonicalRepository` 的生产者、作用域的 `head` / `submodulePresence` 调用随之不必铸造。
     platform 的 `TaskRepositoryMount` 不动（创建路径与 DTO 的形状）；`TaskMechanicsState.scopeRoot` 与运行族端口随下一步。
4. **提交的回退**：`AutoCommitPushRequest.repositoryIdentity` 改为必填（`RepositoryRef | ''`）。生产总是给它（`engine/node/commit-push/runCommitPush.ts:199-205` 取挂载的 `repoPath`），
   `?? worktreePath` 的回退只有用例走到；省略它的用例显式传原先回退到的工作树，摘要与资源键不变（设计门在两个引擎上实测仓库围栏键前后相同）。commitPushAttempt 从点名清单消失。
5. **回滚目标（边 3）**：读出的目标保留存储的写法 `WorkspaceRef | ''`（续跑与重试也会为根为 NULL 的任务读目标，设计门 S6b）；回滚计划的条目——要求已记录的非空前快照，只由在已绑定工作区里跑过的节点写
   （`domain/taskCheckpointRollback.ts:19-22`）——在形成计划的 `infrastructure/taskRollbackCodec.ts` 以“已绑定”铸造；domain 的计划函数不动（门的模拟给它加了泛型，条目改在 codec 里铸造后不需要），
   不新增 domain → SC 的类型 import（RFC-726 已有的两处不扩大）。nodeRollback 不再铸造；collaboration 的回滚端口保持 `string`（返回值协变）。
6. **上传（边 6）留下**，理由改记为“由启动的上传规则保证已绑定”：只在 `earlyError === null` 且不延迟准备时上传（`application/launch/rootTaskLaunch.ts` 的两个条件）；延迟的占位是 `earlyError: null` 加 `''`，
   类型上去掉它要把准备好的工作区改成联合类型，不在本 RFC。
7. **collaboration（边 8）是最终形状**：组合根对 collaboration 已校验的存储计划解码（计划拒绝未绑定目标，`modules/collaboration/domain/workspaceRollbackPlan.ts:52-60`；collaboration → source-control 不是图上的边，
   类型 import 也计越图），改记为“存储的解码”；rfc592 的两处钉点不动。
8. **托管最后一跳（边 1）随下一步**：要先给运行族端口带品牌（≈25～30 个文件，`removeIfPresent` 混着工作区与保留期引用、两处原生路径用同一记录），再改用不铸造的 `workspaceRefOrNull`。
9. **物化空间**：SC 的记录（`application/workspaceMaterialization.ts`、`domain/gitRepositoryModel.ts` 的清理来源）与 TE 的结构副本（`application/ports/preparedWorkspace.ts`）一起打品牌：
   `worktreePath`、`repos[]` 的两个、`resolvedSources[].repoPath` 按存储的写法（`| ''`），清理来源的两个是品牌，失败的 `repoPath` 是 `RepositoryRef | undefined`，`cleanup.ownedRoot` 是 `WorkspaceRef | null`。
   - 不打品牌：`nodePaths`（任务根下的目录节点，存为 `task_space_nodes.node_path`，有 `['']` 字面量，设计门 S2）；清理事件的 `path`（打了就得给 `TaskRoutePreparedWorkspace` 带品牌，
     继而在借用开发自动化工作区的 `hostTaskLaunch.ts` 多一个铸造点，归 W5 第三步，设计门 S3）。
   - journal 回执的 zod 模式（`infrastructure/workspaceMaterializer.ts` 的 `materializedSpaceSchema`）以类型断言给字符串模式打品牌，不用 `.transform` / `z.custom`（解析管线与错误文本不变，新用例钉住）。
   - 两份副本加互相可赋值的类型断言（方法参数双变，单边漏改编译不报；设计门的变异只有这条断言抓到）。
   - `infrastructure/local/gitRepository.ts` 不 import 品牌（rfc377），清理来源经 `gitRepositoryModel.ts` 的记录类型（`WorktreeCleanupProvenance['…']`）；TE `infrastructure/deferredRepositoryPreparation.ts`
     不 import SC（rfc478 / rfc447），只用 TE 端口类型。
10. **SC 内部三项**：`WorkspaceMaintenanceFilesystem` 的 `listScratchDirectories` / `listWorktreeLeaves` 的 `path` 与 `removeAgedPath` 的参数打品牌（本地铸造 `join(...)` 的结果，托管已产出品牌）。
11. **引擎里的 18 处 `as IsoHandle`**（5 个文件）改写为类型上的写法，不把引擎文件列成铸造点：闭包捕获的 `IsoHandle | null` 用非空断言（10 处）；`runWorkgroupHost.ts` 的 3 处本就是同类型、直接删；
    `engine/kernel/assembly.ts` 的隔离钩子对句柄类型取泛型（`H extends IsoLike`，5 处），`persist` / `discardIso` 直接拿到 `IsoHandle`；TypeScript 不做部分推断，五处 `runAssembly<…>` 显式传第四个类型实参。
12. **守卫**（`tests/architecture/rfc726-workspace-ref-brand-boundary.test.ts`）：
    - DEFERRED 64 → 35（去掉隔离 19、物化 7、SC 内部 3），按去处的计数随之改；`BRANDED_MEMBERS` 加 `undefined`（负对照：`string | undefined` 仍报裸）。
    - T1 的入口加两个 TE 端口文件（`isolationHandle.ts`、`taskEngineMount.ts`）；名字正则加 `canonWorktreePath`、`isoWorktreePath`、`containerPath`、`ownedRoot`；普查 96 → 106 个键。
    - MINT_SITES 去掉 canonicalDelta、commitPushBinding、taskEngineApplication、commitPushAttempt、nodeRollback；加 drive 的加载器、零挂载合成的包装、iso 根的两处解码、回滚计划的条目；
      上传与 collaboration 改记理由。BRANDED_RECORDS 按源码精确增（等式检查）。新负对照：引擎里的 `as IsoHandle`、canonicalDelta 重新铸造。
    - SC 编解码里 `boundWorkspaceRef` 的文档注释改为“由调用方点名的不变量保证已绑定（drive 的准备门、回滚计划条目的前快照、上传规则、collaboration 已校验的计划）”。仓库引用一律按存储的写法携带之后，
      `boundRepositoryRef` 没有生产读者（source-control 未消费公开符号上限 0），撤下；用例的 `repoRef` 改为用例里的断言。
    - MINT_SITES 仍是 21 个文件（去五加五）。
13. **行为不变**：存储、摘要（效果回执、资源键、提交的仓库围栏、任务镜像的场景摘要）、托管辅助命令的输入与输出、错误文本、日志逐字节不变；RFC-724 / 725 对拍、REST 金样（681 / 682 / 692 / 694 / 695）
    与 MCP 面（672）两个引擎全过。

## 1. 盘点（调研与设计门实测）

- 推迟清单里归本步的 29 个键：隔离 19、物化 7、SC 内部 3；普查今天 96 个键、0 违规；改后 106 个键、推迟 35 项（W5 第三步 34、共享 DTO 1）。
- platform 合同的引用方：生产 26 个文件（TE 24、SC 2），用例 23 个（都只引用类型）；引擎里 18 处 `as IsoHandle`。
- 引擎状态的来路：启动经数据库到 drive（根列、挂载行、请求的来源 JSON），drive 读回时三次丢掉品牌（platform 的挂载解码、platform 的表面投影、端口的 `string`）；子调用与 fusion 把父 iso 仓库拷进子任务的创建输入。
- 八条边：四条同源（引擎挂载：canonicalDelta、commitPushAttempt、commitPushBinding、taskEngineApplication），回滚目标一条，上传一条，托管最后一跳一条（运行族端口），collaboration 一条。
- 规模（设计门的整批模拟）：141 个路径——生产 68（SC 17、TE 49、collaboration 1，含 3 个新文件；platform 合同删除），用例 71（64 改、1 新、5 个助手、守卫 1），另有 guard-manifest 与共享池文件。
  用例侧：`wsRef` 96 处、`repoRef` 47 处、新助手 `engineIsoHandle` 41 处、`expect<unknown>` 16 处；四个文件显式传提交的仓库身份。
- 改动时同时要改的锁：`rfc726-workspace-ref-brand-boundary`；`rfc187-zero-delta-done` 的两处（canonicalDelta 的表达式、`TaskMechanicsState.repos` 的类型与挂载的 `Omit` 一行）；`rfc287-t1-discard-failure-paths`
  的两个正则（`discardIso: async (h: IsoHandle)`）；rfc412 不许 composition 之外出现 `TaskMechanicsState` 字样（端口注释不能写它）。按文本保持不动且全过：rfc395、rfc210、rfc420、rfc066、rfc193、rfc592、
  rfc376、rfc377、rfc402、rfc403、rfc404、rfc405、rfc408、rfc413、rfc478、rfc447、rfc604、rfc724、rfc527、rfc518、scheduler-audit-s13。
- 位置约束：platform → 模块 0；引擎文件不能 import SC `public/*`；`engine/kernel/` 钉死 9 个文件（rfc402）；`gitRepository.ts` 不 import 品牌（rfc377）；`deferredRepositoryPreparation.ts` 不 import SC；
  `isolationWorkspaceView.ts` 的两个 `WeakMap` 与 `workspaceView` 在单例例外账本里（文件与名字保留）。

## 2. 测试策略

- **守卫**：§0 第 12 条的改动，每条带负对照（推迟项回裸、可选成员 `string | undefined`、引擎端口文件里的裸字段、点名清单外的铸造、引擎里的 `as IsoHandle`、去掉的边回来）。
- **新用例** `tests/rfc727-isolation-family-references.test.ts`（两个引擎；进 PostgreSQL 通道）：
  - iso 根：写入点只写容器路径、passthrough 不写（钉住 `''` 从不写入）；端口实现读回的解码（NULL → `null`、路径 → 原值；快照与列两处）。
  - drive：加载的挂载、任务根与零挂载合成的结果逐字段等于改动前（值不变，只多了品牌），不会把已存的挂载重新合成。
  - 托管 `isolationRoot` 用存储的根（改动的行，此前没有用例）；journal 回执的解析管线（`.min(1)` 与 `z.custom` 的变异都被抓到）；回滚计划的条目只来自有前快照的挂载。
  - 物化空间两份副本互相可赋值（类型断言，`tsgo` 在门禁里跑）。
- **既有用例**：RFC-724 / 725 对拍、托管适配器 / 归档 / 拒绝、RFC-726 的编解码与未绑定成员、REST 金样与 MCP 面不动且全过；隔离、启动与物化、维护的用例全过；提交的用例显式传仓库身份，仓库围栏键不变。
  集中验证除 CI 的 SQLite 核心层外，在本地另跑受影响的按引擎参数化文件的 PostgreSQL 半边（CI 推送只跑 PostgreSQL 通道的点名文件）。
- **改锁**：rfc187 的两处、rfc287-t1 的两个正则改成新写法并保留原意（零改动判定按每个仓库的挂载累计、挂载类型保留 `baseCommit`；丢弃钩子拿到隔离句柄）。

## 3. RFC-294 演进

W5 第二步下（二）：platform 去掉一份跨上下文的业务形状（延续 S21 的“platform 去业务词汇”）；引擎的状态由 task-execution 的端口定义，source-control 的原生表示留在它内部，二者之间只有 source-control 公开的隔离端口，
引用在类型上不透明；铸造进一步收拢到行映射与点名的不变量处。

## 4. 偏离与余项

- **偏离**：“已绑定”的铸造落在点名的不变量处（drive 的加载、回滚计划的条目、上传、collaboration 的解码），不是只在行映射里；RFC-726 在 TE domain 里的两处 SC 类型 import 保留、不扩大；
  守卫按名字认带品牌的记录，`Pick` 了不含引用字段的别名也算（本 RFC 改写一处 collaboration 的强转绕开，守卫的精度留作余项）。
- **余项**：运行族端口的引用与托管最后一跳、引擎的 `TaskMechanicsState.scopeRoot`（W5 第二步下·三）；没有读者的 `isolationRef` / `resolveWorkspaceRef`（删除会改托管线上字节，另行处理）；
  任务镜像把 `repositoryRef` 映射回来的那一步没有用例（HEAD 上就有的缺口，值只到描述与场景摘要，设计门 M20）；池目录（`IsoRepo.poolDirs` / `IsolationRepository.poolRefs`）与 `nodePaths` 不是工作区或仓库引用，
  不打品牌；开发自动化三个参与方与冲突合并（W5 第三步）；workspace-insight 的读模型（W4-E5）。

## 5. 设计门（2026-12-19，本会话派生的只读 subagent，只审功能）

- **对象**：`54e69605c` 上的三件套。门在 scratch 副本里整批模拟实现（141 个路径，补丁在 `54e69605c` 上干净应用、两种方式得到同一棵树），并先后在改动前后实测。
- **结论**：通过、无 blocking；应改七条，均已折入上文：S1 iso 根收窄按名字传到 15 个记录（§0 第 2 条）；S2 `nodePaths` 不打品牌、S3 清理事件的 `path` 不打品牌（§0 第 9 条）；S4 引擎的继承调用空间要求任务根带品牌（§0 第 3 条）；
  S5 锁的清单补 rfc287-t1、rfc412 与第四个类型实参（§0 第 11 条、§1）；S6 两处“已绑定”的依据不准——挂载的仓库路径改按存储的写法一路携带、回滚改为只铸造计划的条目（§0 第 3、5 条，本会话在门的模拟之上改定）；
  S7 补托管 `isolationRoot` 与回执解析的用例（§2）。细节：三处无效的强转删去、本地适配器的 `runAgent` 包一层、挂载类型单独成文件、修复读取不另解码、新用例进 PostgreSQL 通道。
- **实测**：131 个行为文件两个引擎改动前后都是 1,651 条通过、同名、零差异；托管隔离辅助命令 10 次请求与回答、隔离创建的效果请求、资源键与回执、begin-isolation 转移、引擎句柄与清理请求的 JSON 前后逐字节相同；
  提交的仓库围栏键在两个引擎上前后相同。静态门禁全过，`architecture-report --gates` 各门计数不变（只多两个生产文件）。用例：受影响的 437 个文件 SQLite、313 个按引擎参数化的文件 PostgreSQL 17 全过，
  CI 同形的共享进程切片全过。变异 35 个抓 33 个（tsgo 12、守卫 6、行为用例 15；两个存活：任务镜像的 `repositoryRef` 映射是 HEAD 上就有的缺口，`resolveWorkspaceRef` 恒为 `null` 对生产等价）。
- **实现**以门的模拟补丁为起点，在其上按 §0 第 3、5 条改定仓库路径的写法与回滚的铸造位置（domain 的计划函数因此不动、`boundRepositoryRef` 撤下），并把新用例加进 PostgreSQL 通道（31 个文件）。

## 6. 集中验证（2026-12-19，scratch 副本，与主树逐文件一致）

- **静态**（候选 `b61844025`）：全部包的 `tsgo`、改动的 142 个 TS 文件 eslint `--max-warnings 0`、prettier、`lint:promises`、depcheck（5,169 个模块，0 违规）、`sync:backend-pool --check`（新用例进应用池，1,456）、
  `architecture-report --gates` 全过。
- **核心层**（CI 同形的 SQLite 四分片）：26,661 过、0 失败、62 跳过。
- **PostgreSQL 半边**（受影响的按引擎参数化文件与 CI PostgreSQL 通道的 31 个文件，共 385 个，一个进程）：3,776 过、2 跳过、2 失败，逐条归因——
  - `rfc311-perf-guards` 的跨引擎对比只完成 0 / 8：本次只跑 PostgreSQL 一个引擎所致（CI 的通道两个引擎都跑）；两个引擎复跑 15 / 15 过。
  - `rfc678` 的 `updateConfigDismissalLateKick` [postgresql]：场景在调用后固定等 2.8 s 收集迟到踢人落库的事件身份，本次在另一个门并发跑用例的负载下用时 5,354 ms、漏记；安静的机器上基线 `986f6a7ba` 与候选各跑 3 次都通过（约 4.0 s），
    设计门的运行里也通过。与本 RFC 无关、测试不是本 RFC 的，未改，记入 `docs/audit-backlog.md`（owner 待定）；不以复跑转绿作为通过依据，归因依据是基线与候选同样表现与读码。

## 7. 实现门（2026-12-19，本会话派生的只读 subagent，只审功能）

- **对象**：候选 `b61844025`（`986f6a7ba` 之上 146 个路径）。结论：通过、无 blocking，规格完整实现；两个引擎、两种部署形态上行为与输出与基线逐字节相同，唯一的差异是文档里写明的、从未写入的 `''` iso 根解码为 `null`。
  探针 3,536 行 JSON（托管隔离 20 次请求与回答、引擎的效果请求 / 资源键摘要 / 回执与 begin-isolation 转移、本地端口输出、drive 加载的快照与投影挂载含键序、回滚计划、iso 根的 5 条读取路径）除这一行外逐字节相同；
  金样、托管与对拍两个引擎基线 467 → 候选 479 条（只多新用例与改名的守卫标题）；受影响的 290 个文件 SQLite 2,345 过。变异 42 个抓 33 个。
- **S1（drive 加载的用例不核对挂载的仓库引用）**：把加载器的 `repoPath` 换成工作树（B04）能过 9 个文件 → 用例逐个挂载对照存储的行（仓库、挂载路径、工作树），加两个挂载（一个是仓库路径为 `''` 的旧挂载），去掉同义反复的回环断言；B04 现被它与 `scheduler-commit-push` 抓到。
- **S2（围栏键的断言分不清仓库身份与工作树）**：`commit-push-runner` 的持久发布改用不同于工作树的身份（生产的形状）；`scheduler-commit-push` 在引擎一层断言发布的围栏键来自挂载的源克隆；
  B09（围栏键改取工作树）被两个文件抓到、B10（引擎传空身份）被 `scheduler-commit-push` 抓到。
- **细节**：N1 新用例补回滚计划条目只来自有前快照的挂载（变异抓到）；N2 两处过期注释更正；N3 本文 §0 第 2 条更正；N4 普查里没有品牌、只有 `""` / `null` / `undefined` 的成员改为报裸（负对照），
  `any` 流入与品牌作类型实参的铸造并入 RFC-728 的守卫工作；N5 `ChildCallTaskFacts.repos[].worktreePath` 在 RFC-728 的清单里；N6“已绑定”的铸造依赖点名的不变量，已记；N7 两处写法整理。
- **复验**：改动文件的 `tsgo`、eslint、prettier 全过；RFC-727 与 `commit-push-runner` 两个引擎 55 过；守卫、编解码、未绑定成员、`scheduler-commit-push`、rfc317 三个、rfc627、`test-suite-policy`、rfc395-w2fix 共 128 过；
  B04 / B09 / B10 与回滚条目的变异各自被抓到。

## 8. CI（2026-12-20）

- 实现提交 `2bcc37dc8`（与本地已提交的 RFC-726 Done、RFC-727 Draft / 设计门、RFC-728 Draft 文档一起推送）：主 CI run 50560134373 红三格，逐条归因——
  - **Backend 分片 4/4**：`rfc395-fixture-direct-writes`（RFC-395 II-a A1 夹具写边界）报新用例成了账本外的直写者——实现门 S1 的修正在用例里直接插挂载行。本 RFC 引入，改用 `taskRepoFixture`；
    本地复跑全量核心层时又露出同一族的读边界（`rfc395-fixture-direct-reads`：新用例与 `scheduler-commit-push` 直读挂载表），一并改用 `readStoredTaskRepoFixtures`。实现门之后的复验只跑了被改的文件、
    没跑扫用例语料的守卫（`docs/dev-gotchas.md` 早已记下的坑），责任在本 session。
  - **Backend 分片 2/4**：runner 收到关机信号（exit 143，“The runner has received a shutdown signal”），分片没跑完、不是用例结果——R31 一类的环境性红格（owner 待用户指定），不算通过；修复提交的 CI 重新跑全部分片。
  - **`CI required`**：汇总门随上面两格。windows-platform run 50560134357 成功。
- CI 修复提交 `6a271258b`：主 CI run 50563956650 中分片 4/4 通过（夹具边界修好），其余 26 格通过、3 格按分档跳过；**分片 2/4 又一次被 runner 关机信号打断**（exit 143，分片开跑 2 分 12 秒、两个 92 个文件的单元正在跑时），
  `CI required` 随之红。归因：与 12-18 四次分片 2/4 的红（run 50313002781、50278381281、50266849423、50232155000，分属其他提交、含主要改文档的推送）完全同一签名，是 R31 一类（owner 待用户指定）；
  本 RFC 唯一可能相关的是守卫变重，实测守卫单独运行 985 MB → 1,054 MB、约 3 秒，可以忽略；分片 2 的内容在本地两次全量核心层都通过（26,661 / 26,662 过、0 失败）。依据不足以归给本 RFC，也不足以排除；
  未重跑追绿，分片 2/4 在 CI 上对本候选**没有通过证据**——由下一次包含本候选的完整 CI（核对祖先关系）补，作为后继证据记在这里。
- **后继证据（2026-12-20）**：分片 2/4 在 RFC-728 的实现提交 `0fb3eff77` 上第三次被打断；排查（RFC-728 design §8）：两个高内存单元的文件清单前后相同，RFC-726 起的品牌守卫在其中一个里自己再解析一遍约 3,800 个
  生产文件（RFC-727 / 728 又让它变重），本地同种子单跑该单元基线 13.1 / 13.6 GB、改前 13.5 / 13.8 GB、改后 11.7 / 10.0 GB；修复 `92bf8e269`（祖先含 `2bcc37dc8` 与 `6a271258b`，候选内容都在）的
  主 CI run 50580939153 全绿、分片 2/4 跑完——本候选在 CI 上的分片 2/4 通过证据来自这次后继运行。分片 2/4 依然贴着 runner 的内存上限（R31 一类），记录不变。
