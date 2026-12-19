# RFC-727 设计：隔离一族与引擎状态的引用品牌

路径相对 `packages/backend/src/`；SC = `modules/source-control/`，TE = `modules/task-execution/`。调研全文（只读 subagent，HEAD `e4c85dc6b`）在本会话的 scratch 里，结论与依据摘入本文。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **品牌留在 source-control，删 platform 的隔离合同**（调研的方案 C）。删除 `platform/contracts/isolationWorkspace.ts`（rfc376 的不可达文件账本要求删除、不留孤儿）。
   - 引擎的句柄族（`IsoHandle`、`IsoRepo`、`CanonRepo`、`MergeBackConflict`、`MergeBackResult`、`DiscardLock`）移到 TE `application/ports/isolationHandle.ts`，名字不变、引用字段打品牌
     （`import type` 自 SC `public/types`，既有的 TE → SC 边）；24 个 TE 文件改 import（引擎文件按 rfc402 / 403 / 404 / 405 / 413 只能经 TE `application/ports` 拿到品牌）。
   - SC 的原生句柄族在 SC 内部另立（`infrastructure/local/nativeIsolationHandle.ts`，名字加 `Native` 前缀、字段保持 `string`）；本地适配器 `localIsolationWorkspace.ts` 在端口边界铸造（SC 内部）。
     原生与引擎两份只经 SC 公开的隔离端口相接，今天就是各自翻译（`localIsolationWorkspace.ts` 与 TE `isolationWorkspaceView.ts`）。
   - 否决：A 品牌下沉到 platform（推翻 RFC-726 AC-1，platform 增加 SC 的词汇与跨上下文的业务形状，违背 RFC-294 design §3.4）；B platform 的形状改泛型（保留共享内核，泛型漏进每个引擎签名）。
2. **隔离端口的 19 个成员打品牌**（`IsolationCanonicalRepository`、`IsolationRepository`、`IsolationWorkspace`、`IsolationRestoreInput`、`IsolationConflict` 与作用域的方法，
   及 `RepositoryWorkspaceReadQueries.isolationRoot` 的入参）。未绑定只在 `recoverKey`、`isolationRoot` 的 `persistedWorkspaceRef` 与 `IsolationRestoreInput.workspaceRef` 用 `null`（后者保持可选）。
   - node_runs 的 iso 根：在端口记录 `NodeExecutionSnapshot`（TE `application/ports/nodeExecutionPersistence.ts`）的体内收窄为 `WorkspaceRef | null`，在实现端口的 infrastructure
     （`infrastructure/nodeRunSnapshot.ts`、`nodeRunQueries.ts`，修复读取的 `taskRepairStore.ts`）以 `workspaceRefFromStored` 解码。等价性：唯一的写入点只写容器路径、passthrough 不写
     （`engine/kernel/isolation.ts:127-133`），清除只写 NULL，`git log -S` 查不到写 `''` 的历史提交；新用例钉住写入点。domain 视图不动（rfc395 钉着它）、`mergeRecovery.ts` 与组合绑定的文本不动（rfc210、rfc420）。
3. **引擎的挂载**：TE 自有的挂载类型 `TaskEngineMount`（`application/ports`，`worktreePath: WorkspaceRef`、`repoPath: RepositoryRef`，其余字段同 platform 的 `TaskRepositoryMount`），用于
   `TaskMechanicsState.repos` 与携带它的端口（drive 快照的 `repositories`、`TaskRunPorts`、`IsolationMechanicsPorts`、`AutoCommitPushPorts`、`ReadonlyInspectionPorts`、`WrapperBodyMounts`）。
   在 drive 加载挂载的地方（`infrastructure/taskEngineApplicationPersistence.ts`）以“已绑定”铸造一次；零挂载的合成经 TE infrastructure 里包装 platform 投影的函数铸造（不再在 composition）。
   依据：drive 只在仓库准备答 `ready` 之后启动（`application/drive/taskDriveCoordinator.ts:207-209`），`ready` 意味着根已绑定；挂载的工作树由根派生、根为 NULL 时才是 `''`。
   去掉 canonicalDelta、commitPushBinding、taskEngineApplication 三条边与 commitPushAttempt 的工作区一半；两处 `IsolationCanonicalRepository` 的生产者、作用域的 `head` / `submodulePresence` 调用随之不必铸造。
   挂载的 `repoPath` 只有零挂载的旧行在存储的来源没有路径时才是 `''`（今天的启动都写挂载行），而它唯一的去处 `RepositoryGitWorkspaceBinding.repositoryRef` 没有读者（RFC-726 门的 N2），运行时无差别。
   platform 的 `TaskRepositoryMount` 不动（创建路径与 DTO 的形状）；任务级的 `scopeRoot` 与运行族端口随下一步。
4. **提交的回退**：`AutoCommitPushRequest.repositoryIdentity` 改为必填并带品牌。生产总是给它（`engine/node/commit-push/runCommitPush.ts:199-205` 取挂载的 `repoPath`），`?? worktreePath` 的回退只有用例走到；
   省略它的用例显式传原先回退到的工作树，摘要与资源键不变。commitPushAttempt 从点名清单消失。
5. **回滚目标（边 3）**：在已是铸造点的 `infrastructure/taskRollbackQueries.ts` 以“已绑定”铸造（回滚目标要求已记录的非空前快照，只由在已绑定工作区里跑过的节点写），`RollbackTarget` 与回滚计划带品牌；
   domain 的 `planTaskCheckpointRollback` 对引用类型取泛型，不新增 domain → SC 的类型 import（RFC-726 已有的两处不扩大）。collaboration 的回滚端口保持 `string`（返回值协变）。
6. **上传（边 6）留下**，理由改记为“由启动的上传规则保证已绑定”：只在 `earlyError === null` 且不延迟准备时上传（`application/launch/rootTaskLaunch.ts` 的两个条件）；延迟的占位是 `earlyError: null` 加 `''`，
   类型上去掉它要把准备好的工作区改成联合类型，不在本 RFC。
7. **collaboration（边 8）是最终形状**：组合根对 collaboration 已校验的存储计划解码（计划拒绝未绑定目标，`modules/collaboration/domain/workspaceRollbackPlan.ts:52-60`；collaboration → source-control 不是图上的边，
   类型 import 也计越图），改记为“存储的解码”；rfc592 的两处钉点不动。
8. **托管最后一跳（边 1）随下一步**：要先给运行族端口带品牌（≈25～30 个文件，`removeIfPresent` 混着工作区与保留期引用、两处原生路径用同一记录），再改用不铸造的 `workspaceRefOrNull`。
9. **物化空间**：SC 的记录（`application/workspaceMaterialization.ts`、`domain/gitRepositoryModel.ts` 的清理来源）与 TE 的结构副本（`application/ports/preparedWorkspace.ts`）一起按存储的写法打品牌
   （`WorkspaceRef | ''` / `RepositoryRef | ''`；`worktreePath`、`repos[]` 的两个、`resolvedSources[].repoPath`、`nodePaths[]`、`cleanup.ownedRoot`、清理来源的两个、清理事件的 `path` 与 `repoPath`）。
   - journal 回执的 zod 模式（`infrastructure/workspaceMaterializer.ts` 的 `materializedSpaceSchema`）以类型断言给字符串模式打品牌，不用 `.transform` / `z.custom`（解析管线与错误文本不变）。
   - 两份副本加互相可赋值的类型断言（方法参数双变，单边漏改编译不报，调研实测）。
   - `infrastructure/local/gitRepository.ts` 不 import 品牌（rfc377），清理来源经 `gitRepositoryModel.ts` 的记录类型；TE `infrastructure/deferredRepositoryPreparation.ts` 不 import SC（rfc478 / rfc447），只用 TE 端口类型。
10. **SC 内部三项**：`WorkspaceMaintenanceFilesystem` 的 `listScratchDirectories` / `listWorktreeLeaves` 的 `path` 与 `removeAgedPath` 的参数打品牌（本地铸造 `join(...)` 的结果，托管已产出品牌）。
11. **引擎里的 18 处 `as IsoHandle`**（5 个文件）改写为类型上的写法，不把引擎文件列成铸造点：闭包捕获的 `IsoHandle | null` 用非空断言；`engine/kernel/assembly.ts` 的隔离钩子对句柄类型取泛型
    （`H extends IsoLike`），`persist` / `discardIso` 直接拿到 `IsoHandle`。
12. **守卫**（`tests/architecture/rfc726-workspace-ref-brand-boundary.test.ts`）：
    - DEFERRED 64 → 35（去掉隔离 19、物化 7、SC 内部 3），按去处的计数随之改；`BRANDED_MEMBERS` 加 `undefined`（负对照：`string | undefined` 仍报裸）。
    - T1 的入口加引擎句柄与引擎挂载所在的 TE 端口文件；名字正则加 `canonWorktreePath`、`isoWorktreePath`、`containerPath`、`nodePaths`、`ownedRoot`（或进无名清单）。
    - MINT_SITES 去掉 canonicalDelta、commitPushBinding、taskEngineApplication、commitPushAttempt、nodeRollback；加 drive 的加载器、零挂载合成的包装、iso 根的解码处；`taskRollbackQueries.ts` 加 `boundWorkspaceRef`；
      上传与 collaboration 改记理由。BRANDED_RECORDS 按源码精确增（等式检查）。
    - SC 编解码里 `bound*` 的文档注释改为“由调用方点名的不变量保证已绑定（drive 的准备门、回滚目标的前快照、上传规则、collaboration 已校验的计划）”。
13. **行为不变**：存储、摘要（效果回执、资源键、任务镜像的场景摘要）、托管辅助命令的输入与输出、错误文本、日志逐字节不变；RFC-724 / 725 对拍、REST 金样（681 / 682 / 692 / 694 / 695）与 MCP 面（672）两个引擎全过。

## 1. 盘点（调研实测，HEAD `e4c85dc6b`）

- 推迟清单里归本步的 29 个键：隔离 19、物化 7、SC 内部 3；普查今天 96 个键、0 违规；改后推迟 35 项。普查打印出的可选成员（`IsolationRestoreInput.workspaceRef`、`WorkspaceCleanupFailure.repoPath`）带 `undefined`。
- platform 合同的引用方：生产 26 个文件（TE 24、SC 2：`nodeIsolation.ts`、`localIsolationWorkspace.ts`），用例 23 个（都只引用类型）；引擎里 18 处 `as IsoHandle`（`runScriptNode.ts`、`runFanoutAggregator.ts`、
  `runWorkgroupHost.ts`、`runFanoutShard.ts`、`runAgentSingleNode.ts`）。
- 引擎状态的来路：启动经数据库到 drive（根列、挂载行、请求的来源 JSON），drive 读回时三次丢掉品牌（platform 的挂载解码、platform 的表面投影、端口的 `string`）；子调用与 fusion 把父 iso 仓库拷进子任务的创建输入。
- 八条边：四条同源（引擎挂载：canonicalDelta、commitPushAttempt、commitPushBinding、taskEngineApplication），回滚目标一条，上传一条，托管最后一跳一条（运行族端口），collaboration 一条。
- 规模：生产 ≈75～90 个文件（不含托管最后一跳）；用例 23 个改 import，6 / 5 / 22 / 1 个手写的 `IsoHandle` / `IsoRepo` / `CanonRepo` / `MergeBackConflict` 字面量，≈15～18 个用例文件把原生句柄交给引擎函数（需要一个转换助手）。
- 改动时同时要改的锁：`rfc726-workspace-ref-brand-boundary`；`rfc187-zero-delta-done` 的三处（canonicalDelta 的表达式、`TaskMechanicsState.repos` 的类型）。按文本保持不动的：rfc395（domain 的 iso 根字段）、
  rfc210（`mergeRecovery.ts` 的两行与 `recoverKey: isoKeyOf,`）、rfc420（绑定文件里不出现 `isoWorktreePath` / `recoverKey(`）、rfc066（`canonRepos: state.repos` 两处）、rfc193（两处 `scopeRoot` 赋值）、rfc592。
- 位置约束：platform → 模块 0；引擎文件不能 import SC `public/*`；`engine/kernel/` 钉死 9 个文件（rfc402）；`gitRepository.ts` 不 import 品牌（rfc377）；`deferredRepositoryPreparation.ts` 不 import SC；
  `isolationWorkspaceView.ts` 的两个 `WeakMap` 与 `workspaceView` 在单例例外账本里（文件与名字保留）。

## 2. 测试策略

- **守卫**：§0 第 12 条的改动，每条带负对照（推迟项回裸、可选成员 `string | undefined`、引擎端口文件里的裸字段、点名清单外的铸造、去掉的边回来）。
- **新用例**：
  - iso 根：写入点只写容器路径、passthrough 不写（钉住 `''` 从不写入）；端口实现读回的解码（NULL → `null`、路径 → 原值）。
  - 引擎挂载：drive 加载的挂载与零挂载合成的结果逐字段等于改动前（值不变，只多了品牌）。
  - 物化空间两份副本互相可赋值（类型断言，`tsgo` 在门禁里跑）。
  - 提交：`repositoryIdentity` 必填（类型）且摘要与资源键对省略前的用例不变。
- **既有用例**：RFC-724 / 725 对拍、托管适配器 / 归档 / 拒绝、RFC-726 的编解码与未绑定成员、REST 金样与 MCP 面不动且全过；隔离、启动与物化、维护的用例全过。
  集中验证除 CI 的 SQLite 核心层外，在本地另跑受影响文件的 PostgreSQL 半边（CI 推送只跑 PostgreSQL 通道的点名文件）。
- **改锁**：rfc187 的三处钉点改成新写法并保留原意（零改动判定按每个仓库的挂载累计、挂载类型保留 `baseCommit`）。

## 3. RFC-294 演进

W5 第二步下（二）：platform 去掉一份跨上下文的业务形状（延续 S21 的“platform 去业务词汇”）；引擎的状态由 task-execution 的端口定义，source-control 的原生表示留在它内部，二者之间只有 source-control 公开的隔离端口，
引用在类型上不透明；铸造进一步收拢到行映射与点名的不变量处。

## 4. 偏离与余项

- **偏离**：“已绑定”的铸造落在点名的不变量处（drive 的加载、回滚查询、上传、collaboration 的解码），不是只在行映射里；RFC-726 在 TE domain 里的两处 SC 类型 import 保留、不扩大。
- **余项**：运行族端口的引用与托管最后一跳、引擎任务级的 `scopeRoot`（W5 第二步下·三）；没有读者的 `isolationRef` / `resolveWorkspaceRef`（删除会改托管线上字节，另行处理）；
  池目录（`IsoRepo.poolDirs` / `IsolationRepository.poolRefs`）不是工作区或仓库引用，不打品牌；开发自动化三个参与方与冲突合并（W5 第三步）；workspace-insight 的读模型（W4-E5）。
