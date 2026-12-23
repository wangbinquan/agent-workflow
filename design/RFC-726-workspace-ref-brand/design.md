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
   推迟的确切清单 64 项（按去处：隔离一族与物化空间等 19、开发自动化三个参与方与冲突合并 34、物化空间 7、`CommitPushMeta.repoPath` 1、source-control 内部的三段文件系统 3；实现门 S2 之后），守卫的放行表逐项写去处。
4. **铸造的位置**（守卫 T2 的点名清单，source-control 之外 21 个文件；第 21 个是启动恢复对存储的删除计划〔JSON 列，只存过已绑定的目标〕的解码 `taskDeleteRecovery.ts`，实现门 S1）：行映射（`taskRepositorySql` 的投影与挂载推导、`taskWorkspaceMaintenanceStore`、`taskDeletionQueries`、`taskRollbackQueries`、
   `taskCodeWorkspaceQueries`、`taskExecutionReadModels`、`reviewRuns`）；domain 的 `taskMountPath`；读任务 DTO 或平台投影的地方（`taskRouteQueries`、`worktreeResumePreflight`、`taskDeletion`、
   `changeNarrative`）；隔离一族那一步会去掉的边（`hostedVolumeLocation`、`canonicalDelta`、`nodeRollback`、`commitPushAttempt`、`taskWorkspaceUploads`、`commitPushBinding`、`taskEngineApplication`、
   `crossContextClosure`）。引擎与启动的状态由 platform / shared 的类型描述、引用不到品牌，所以“只在行映射里铸造”在本步做不到；投影本身就是任务读取的铸造点（`sql<WorkspaceRef | ''>`，
   不用逐行 `.then`——RFC-694 / 695 的守卫不许）。collaboration 保留它的属性端口，在 bootstrap 的绑定处显式解码（`boundWorkspaceRef`）；`TaskResumeWorkspacePresence` 改为
   `Pick<WorkspacePresenceQueries, 'exists'>`。
5. **行为不变**：存储写入仍把 `''` 写成 NULL、任务 DTO 出自投影（`''` 仍是 `''`）、托管辅助命令的输入不变、错误文本印存储的写法；RFC-724 / 725 的录制原样（RFC-725 对拍的用例源码与驱动只有类型上的改动）。
6. **退出门**：T1 类型普查（带位置名的公开成员不是裸 `string`，64 项推迟清单写去处，带负对照；设计时为 61 项，实现门 S2 补三项；2026-12-22 按 RFC-294 对账 F62 / R52 扩到公开面的每个裸字符串：名字说位置的逐个成员列出相对于什么，其余按名字入词表，新名字要登记；T2 同时增认类型谓词、断言签名与返回品牌的重载）；T2 铸造只在 source-control 与点名的 21 个文件（含 `sql<…Ref>` 的类型实参，带负对照；设计时为 20 个，实现门 S1 补一个）；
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

## 6. 集中验证（2026-12-19，scratch 副本，与主树逐文件一致）

- **候选**：`a50910694` 之上 146 个路径（设计门的模拟补丁原样应用，共享池在同步状态）；在副本里提交成 scratch 提交。
- **静态**：tsgo（backend、shared、frontend）、eslint（改动的 TS 文件）、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`sync:backend-pool --check` 全过。
- **核心层**（SQLite，种子 7270）：26,641 过、**1 失败**——`rfc187-zero-delta-done` 的源码锁钉着 `git.filesChanged(r.worktreePath, …)`，本 RFC 在这条边上把挂载的工作树经 `boundWorkspaceRef` 绑成引用
  （设计门的受影响集合里没有这个文件）。按新表达式改锁（去空白比较，仍钉“每个仓库在自己的工作树与基线上求差”），该文件 7 过；其余三片与本片别的用例本来就过。
- **两个引擎**（PostgreSQL 17）：改动的、与引擎相关的用例与 RFC-724 / 725 对拍、REST 金样共 43 个文件，两个引擎全过（1,003 条）。

## 7. 实现门（2026-12-19，本会话派生的只读 subagent，只审功能）

- **对象**：候选 `53e0c241a`（`a50910694` 之上 147 个路径）。门在改动前后跑同一份未绑定路径的探针：66 个结果里 65 个逐字节相同，余下一个是托管存在性对未绑定答同步的 `false` 而不是 Promise（结果相同）；
  托管辅助命令的 11 份转写全同；RFC-724 / 725 对拍、托管适配器 / 归档 / 拒绝、REST 金样与 MCP 面两个引擎改动前后 359 条同名全过。门另用类型检查器对 3,802 个源文件做独立扫描，找到点名的 20 个铸造文件
  之外还有第 21 个。变异 40 个抓 28 个（2 个等价）。结论：通过、无 blocking；应改三条、细节若干，由本会话派生的 subagent 在指定的五个文件里改正、在 scratch 副本里复验，本会话再复核：
- **S1（T2 关不住铸造）**：`taskDeleteRecovery.ts` 的 `as DeleteWorktreeTarget[]` 是第 21 个铸造点 → 列入点名清单（钉住 21 个）；检测扩到联合类型的强转、别名导入的编解码函数、不是调用的引用
  （`.map(boundWorkspaceRef)`、转出、赋值）、到带品牌的记录类型的强转（守卫里维护 31 个这样的记录，另有用例让清单与源码里带品牌字段的记录保持一致），每种都有负对照。
- **S2（T1 按名字认）**：补回收参与方的 `exists`、`CandidateDeliveryParticipant.stage=>.ws`（`StageCandidateTreeResult` 不导出）、`WorkspaceLocations.reference` 与 `isolationRoot` 的返回值；
  品牌检查改为按联合成员逐个判（只许 `WorkspaceRef`、`RepositoryRef`、`''`、`null`，`WorkspaceRef | string` 报出）；三段文件系统的三个成员进推迟清单（source-control 内部），推迟清单钉住 64 项；
  清单里有而普查够不着的键报 `unreached`。
- **S3（两处未绑定的错误文本没有用例）**：差异投影（单根与多仓）与恢复预检在本地与托管下的确切文本钉住（打印存储的 `''`；托管的读取以 `hosted-workspace-reference-required` 拒绝且不调辅助命令）。
- **细节**：编解码用例调用 `workspaceRefOrNull`（N1）；本地 fusion 的 `collect(null)` 与 `collect('')` 结果相同（N2）；释放用例改为对临时 app home 下 fusions 树的前后列举、并有正向对照（N3，
  去掉了对进程工作目录的依赖）；`import type` 移到文件头（N4）。门的 M09（释放把 `null` 映射到 fusions 根）是等价变异：`resolve` 去掉末尾分隔符后 `startsWith` 不成立、提前返回，与 `''` 相同；
  更强的变体（映射到某个任务的 fusion 目录）由新的释放用例抓到。
- **复验**：子代理在 scratch 副本里 tsgo、eslint、prettier 全过，三个 rfc726 文件两组种子 28 过，`tests/architecture/` 全目录 159 个文件 1,642 过，另 34 个扫用例语料的守卫 374 过；
  要求的变异除 M09（等价）外全被抓到。本会话把五个文件同步进自己的副本，tsgo 过，三个 rfc726 文件、rfc395 仓库边界、rfc317 账本 / 语料下限 / 负对照共 88 过。

## 8. CI（2026-12-19）

- 实现提交 `e4c85dc6b`（与本地的 RFC-725 Done 记账、RFC-726 Draft 与设计门文档一起推送）：主 CI run 50500170872 全绿（28 格；3 格按分档跳过：完整 CI 的前后端定向用例与文档快速门）；
  windows-platform run 50500170778、CI timing refresh run 50501031221、visual-regression-nightly run 50501026880 都成功。没有需要归因的红。
