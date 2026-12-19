# RFC-726 设计：工作区引用的品牌类型（隔离一族之外）

落点：source-control 的 `domain/workspaceRef.ts`（品牌与编解码）、`public/types.ts`（交出）、各公开参与方的签名；task-execution 的端口、行映射与使用方；workspace-insight、collaboration
（经它自己的端口）与 bootstrap 的绑定。不新增 context 边，不改 schema。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；设计门 2026-12-19 的结论已折入，§5）

1. **品牌与编解码**（source-control `domain/workspaceRef.ts`，经 `public/types` 交出）：`WorkspaceRef` / `RepositoryRef` 以 `unique symbol` 打品牌（RFC-362 的先例），只在类型上、运行时就是原字符串。
   编解码：`workspaceRefFromStored`（`''` 与 NULL → `null`）、`storedWorkspaceRef` / `storedRepositoryRef`（恒等，存储的写法照旧）、`boundWorkspaceRef` / `boundRepositoryRef`（恒等，只给点名的边用）、
   `workspaceRefOrNull`（`''` → `null`，不铸造）；shared 的 `isTaskWorkspaceUnbound` 改为类型谓词。仓库版的空值解码没有读者，不加（未消费公开符号计数上限 0）。
2. **`null` 只用在未绑定真会到达的公开签名**：存在性 `exists`、`isGitWorkTree`、修订内容 `bind`、位置 `resolve`、fusion 的 `collect` / `release`——每个实现把 `null` 还原成它今天对 `''` 的行为
   （托管的读取对 `''` 以 `hosted-workspace-reference-required` 拒绝、本地答 `false`，调用方不能先滤掉；方法参数的双变性挡不住漏改，由新用例 `rfc726-unbound-reference-members` 逐个钉住）。
   回收参与方的记录与方法、内部记录保留存储的写法 `WorkspaceRef | ''`（RFC-724 的录制里 `removeWorkspace` 的 `worktreePath` 就是 `""`；错误文本若碰到 `null` 会悄悄印出 `'null'`）。
3. **改类型的公开成员**：存在性、工作区读取查询（`isolationRoot` 的结果在内，入参随隔离一族推迟）、上传绑定、排除配置、git 工作区的绑定与作用域、删除参与方、fusion（准备的结果、收集、释放）、
   发布会话 `runNetwork`、回收参与方、`WorkspaceLocations`（`reference` 返回品牌）、`WorkspaceGitOperations`、`RepositoryRevisionContentFactory.bind`、`StageCandidateTreeResult.ws`。
   推迟的确切清单 61 项（隔离一族 19、开发自动化三个参与方 25、冲突合并 9、物化空间 7、`CommitPushMeta.repoPath` 1），守卫的放行表逐项写去处。
4. **铸造的位置**（守卫 T2 的点名清单，source-control 之外 20 个文件）：行映射（`taskRepositorySql` 的投影与挂载推导、`taskWorkspaceMaintenanceStore`、`taskDeletionQueries`、`taskRollbackQueries`、
   `taskCodeWorkspaceQueries`、`taskExecutionReadModels`、`reviewRuns`）；domain 的 `taskMountPath`；读任务 DTO 或平台投影的地方（`taskRouteQueries`、`worktreeResumePreflight`、`taskDeletion`、
   `changeNarrative`）；隔离一族那一步会去掉的边（`hostedVolumeLocation`、`canonicalDelta`、`nodeRollback`、`commitPushAttempt`、`taskWorkspaceUploads`、`commitPushBinding`、`taskEngineApplication`、
   `crossContextClosure`）。引擎与启动的状态由 platform / shared 的类型描述、引用不到品牌，所以“只在行映射里铸造”在本步做不到；投影本身就是任务读取的铸造点（`sql<WorkspaceRef | ''>`，
   不用逐行 `.then`——RFC-694 / 695 的守卫不许）。collaboration 保留它的属性端口，在 bootstrap 的绑定处显式解码（`boundWorkspaceRef`）；`TaskResumeWorkspacePresence` 改为
   `Pick<WorkspacePresenceQueries, 'exists'>`。
5. **行为不变**：存储写入仍把 `''` 写成 NULL、任务 DTO 出自投影（`''` 仍是 `''`）、托管辅助命令的输入不变、错误文本印存储的写法；RFC-724 / 725 的录制原样（RFC-725 对拍的用例源码与驱动只有类型上的改动）。
6. **退出门**：T1 类型普查（带位置名的公开成员不是裸 `string`，61 项推迟清单写去处，带负对照）；T2 铸造只在 source-control 与点名的 20 个文件（含 `sql<…Ref>` 的类型实参，带负对照）；
   T3 每个收 `null` 的实现有用例；T4 两个引擎的既有对拍、金样与 MCP 面全过。

## 1. 盘点（设计门实测）

source-control 31 个文件（内部铸造 14 处）、task-execution 34、workspace-insight 5、bootstrap 1、shared 1；约 28 个改类型的普查键；用例改动或新增 64 个文件（Bun 的 `expect<T>` 对品牌值的字面期望要
`expect<unknown>`，约 20 处）。

## 2. 测试策略

- 新用例：编解码 `rfc726-workspace-ref-codec`、收 `null` 的实现 `rfc726-unbound-reference-members`、守卫 `architecture/rfc726-workspace-ref-brand-boundary`（T1 / T2，负对照）。
- 行为：RFC-724 对拍（78）、RFC-725 对拍（20）、托管适配器 / 归档 / 拒绝、REST 金样（681、682、692、694、695）与 MCP 面（672）改动前后两个引擎相同；未绑定路径的探针逐字节相同。
- 钉着今天文本、要随改的：rfc592、rfc682（锚点与负对照）、rfc694、rfc695、rfc725 拒绝用例（`resolve('')` → `resolve(null)`）、rfc370 恢复存在性（`exists('')`）；RFC-395 A2 的守卫不许行内
  `worktreePath || null`（用不铸造的 `workspaceRefOrNull`）。
- 门禁：tsgo（backend、shared、frontend、system-mocks）、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`（计数不变）、`tests/architecture/` 全目录、守卫清单、共享池。

## 3. RFC-294 演进

W5 第二步下（一）：工作区引用在类型上不透明，铸造收拢到 owner；为隔离一族与 W5 第三步铺路。

## 4. 偏离与余项

- **偏离**：铸造不止行映射（§0 第 4 条：引擎与启动的状态在 platform / shared 类型里，隔离一族那一步去掉这些边）；回收参与方与内部记录保留 `''` 的写法（§0 第 2 条）。
- **余项**：隔离一族、`IsoHandle`、引擎与启动状态、物化空间（下一步，同时去掉 §0 第 4 条的八条边）；`RepositoryGitWorkspaceBinding.repositoryRef` 没有读者（门的 N2，保留并打品牌）；
  HEAD 上已有的两个覆盖缺口（`taskDeletion.ts` 的 `repoPath !== ''` 过滤、多仓叙述，门的 N7）；开发自动化的三个参与方与冲突合并（W5 第三步）；workspace-insight 的读模型（W4-E5）。

## 5. 设计门（2026-12-19，本会话派生的只读 subagent，只审功能）

在 `669dd4584` 的 scratch 副本里整批模拟实现（146 个文件）；结论**通过（有应改，无 blocking）**——按下列改定之后两个引擎、两种部署行为中立：RFC-724 / 725 对拍、托管适配器、REST 金样与 MCP 面
改动前后 359 条相同，37 条未绑定路径的探针逐字节相同。应改已按上文改定：S1 “只在行映射里铸造”做不到（20 个点名文件、投影即铸造点）；S2 `null` 只在未绑定真会到达的公开签名、各实现还原 `''` 行为，
回收参与方与内部记录保留 `''`；S3 成员清单补修订内容 `bind`、`StageCandidateTreeResult.ws`、`isolationRoot` 的结果，物化空间明确推迟，仓库版空值解码不加；S4 collaboration 在绑定处显式解码；
S5 钉着今天文本的用例清单。小项：`unique symbol` 品牌、无读者的 `repositoryRef`、守卫的盲点、用例里的 `expect<unknown>`、守卫的内存、HEAD 上已有的覆盖缺口。门禁前后都过（计数不变）；
SQLite 614 个文件 5,195 过、PostgreSQL 398 个文件 3,693 过、共享进程三组都过；变异 28 个，非等价的 25 个抓 23 个（两个是 HEAD 上已有的缺口）。补丁 `rfc726-gate-sim.patch` 在 `669dd4584` 上干净应用。
