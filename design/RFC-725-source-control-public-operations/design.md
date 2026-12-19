# RFC-725 设计：源码控制的公开面只交参与方

落点：source-control 的 `public/participants.ts` / `public/types.ts`（工作区 git 操作与位置解析两个参与方）、`application/ports/`、`infrastructure/local` 与 `infrastructure/crewstation`
（两种部署的实现）、`composition.ts`（删去路径绑定器）；task-execution、collaboration（经 bootstrap 的绑定）与 workspace-insight 的使用方；bootstrap 按部署绑定。不新增 context 边。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；设计门 2026-12-19 的结论已折入，§5）

1. **工作区 git 操作参与方** `WorkspaceGitOperations`（source-control 公开）：`rollbackToSnapshot(ref, sha)`、`filesChanged(ref, from)`、`commitExists(ref, sha)`——吸收今天转出的
   `rollbackToSnapshot` / `worktreeFilesChanged` 与节点回滚前用的平台 `gitCommitExists`。本地实现即今天的函数（只在 `standalone.ts` 选）；托管与维护 worker 选显式拒绝的实现
   （`crewstationWorkspace.ts`、`maintenanceWorkerGraph.ts` 的 `'maintenance-worker'`）：拒绝不带错误码，文案 `workspace git operation '<op>' is not available in the hosted realm (workspace '…')`。
   今天在托管里这三处绑的是本地 git（`bootstrap/crossContextClosure.ts`、`task-execution/composition/nodeExecution.ts`、`infrastructure/nodeRollback.ts`），生产镜像没有 git，失败为
   `ENOENT`；改后同样失败、只是码与文案变成显式拒绝（见 §0 第 6 条与 proposal §4）。零改动告警两边都静默，不变。
2. **位置解析参与方** `WorkspaceLocations`（source-control 公开）：`resolve(ref)` 返回带标签的位置——`{ kind: 'host', path }`（本地路径与原生引用；空引用照今天的处理）或
   `{ kind: 'volume', owner, path, relative }`（托管）——加 `reference(owner, path)` 铸造引用；只要卷的适配器拿到 `host` 时以今天的原文 `hosted-workspace-reference-required` 拒绝。
   它代替 `hostedWorkspaceOwnerFromReference` 与 bootstrap 交给 task-execution 托管适配器的 `locate` / `reference` 闭包；调用方限于点名清单——infrastructure/crewstation 的
   `taskAgentRunScope`、`portArtifactContent`、`taskDeletionContent`、`taskArchiveSources`、`executionWorkspaces`、`volumeActivity` 与新的 `hostedVolumeLocation`，以及 composition 的
   `crewstationTaskRunSelection`、`crewstationExecution`、`crewstationArchive`。合并代理没有自己的适配器（走代理运行族）；SCIP 索引不读位置（用 `capabilities.indexRoot`）。本地适配器仍把引用当
   主机路径（没有本地的位置解析，留给 W5 第二步下）；development-automation 与 resource-catalog 拿的闭包不动（W5 第三步）。
3. **workspace-insight 去掉本地默认值**：`composeLocalRepositoryRevisionContent`、`openContainedFileWithin` 不再从公开面转出，application（含 `deepStructuralDiff` 的默认值）改为必填输入，
   `standalone.ts` 从 composition 选本地实现；用例经测试助手取。
4. **存储根与准备回收归 source-control**：`IsolationWorkspaceBinding` 与 `isolationRoot` 去掉 `storageRootRef`，本地工厂构造时取 `appHome`；托管的线上请求仍以第二个键带 `storageRootRef: '/work'`
   （托管隔离适配器自己补上，`hosted_workspace_commands.request_json` 与任务镜像的输入逐字节不变）。陈旧准备的回收与 `{appHome}/worktrees/{slug}/{taskId}` 的拼装从
   `task-execution/infrastructure/deferredRepositoryPreparation.ts` 移进 source-control 的准备绑定（`reclaimStalePreparation(task, log)`，用调用方的 `'task'` 日志器，正文原样）；
   task-execution 的 `RepositoryPreparationLookup` 端口与 source-control → task-execution 的类型适配器随之删去（该方向的 context 对 1 → 0）；`IsolationMechanicsPorts.appHome` 等不再有读者的取值删去。
5. **公开面不转出 composition / infrastructure**：除第 1～3 条，今天还有七处公开导出解析到 composition / infrastructure（上传、git 工作区、隔离三组的选择函数，`bindWorkspaceExcludeProfile`、
   `HostedWorkspaceCommands` 类型、`bindWorkspaceChangePublication`、`selectRepositoryWorkspaceReadQueries`）。这些“选择函数”不构造实现，只校验、收窄注入的参与方——原样移到 application
   （`application/workspaceSelections.ts`、`application/workspaceChangePublicationBinding.ts`、`application/ports/hostedWorkspaceCommands.ts`），构造实现仍在 composition；这改写了 RFC-511 记的
   “选择留在 composition”（§4 偏离）。删去 `composition.ts` 的三个 RFC-308 路径绑定器与两处“待 W5”的注释。
6. **行为不变**：存储值与摘要（资源键、回滚计划摘要、清理计划、RFC-724 的对拍录制）、托管辅助命令与线上请求、REST / MCP / WebSocket、提示词变量、脚本环境、日志逐字节相同——
   唯一的例外是第 1 条：托管里已经失败的节点回滚与评审回滚，失败码与文案由 `ENOENT` 变为显式拒绝（这两条路径要 RFC-130 之前写下的快照，实际上走不到）。
7. **退出门（可判定，各带会红的变异）**：G1 `public/*` 的导出不解析到 `infrastructure/**` / `composition/**`；G2 `composition.ts` 不导出三个绑定器；G3 source-control 之外没有标识符
   `storageRootRef`（精确匹配，development-automation 的 `storageRootReference` 不算）；G4 位置解析参与方只在第 2 条的点名清单里被引用（含三个 task-execution 的 composition 文件）；
   G5 crossContextClosure、daemonApplication、daemonHttpComposition、daemonSession、daemonModules/taskExecution、maintenanceWorkerGraph 与 task-execution `composition/nodeExecution.ts`
   不按导入名绑定 source-control 的本地 git（参与方方法同名，按导入名判；gitQueries 的其它助手不算）；G6 两个引擎的行为对拍不变（对拍进推送档的 PostgreSQL 通道）。以上都带负对照。

## 1. 盘点（设计门实测，HEAD `8c08586e1`）

- 公开导出解析到 infrastructure / composition 的十条：两个本地 git 函数（使用方 crossContextClosure、nodeRollback、经 nodeExecution 的 canonicalDelta）、托管宿主解析（volumeActivity）、
  两个本地内容实现与类型（workspace-insight 五处默认值）、§0 第 5 条的七处。`composition.ts` 的三个绑定器没有模块外的生产读者。本地 git 对两种部署都绑定的三处见 §0 第 1 条。
  存储根三处（`executionWorkspaceBinding.ts`、`engine/kernel/isolation.ts`、`taskRepair.ts`），准备回收在 `deferredRepositoryPreparation.ts`。
- 规模：source-control 30、task-execution 32、workspace-insight 6、bootstrap 11 个源文件，用例 95 个文件。

## 2. 测试策略

- **先写、先在 HEAD 上跑绿**：对拍 `rfc725-...-parity`（节点回滚六个场景、零改动告警、评审回滚、上传、准备回收〔两个引擎〕、存储根、任务镜像与托管请求、托管位置），录制在 HEAD 上；
  托管适配器（端口产物、归档、删除兜底）的辅助命令请求与错误由一条用例钉住（设计门的探针改成用例）；托管拒绝由 `rfc725-hosted-workspace-git-refusal` 钉住。RFC-724 的对拍与录制原样不动。
- 对拍进推送档的 PostgreSQL 通道（规划器用例 28 → 29）。
- 守卫 G1～G5（带负对照）。钉着今天形状、要随改的用例：rfc066-pr-b、rfc187、rfc287-t13、rfc308-source-cutover、rfc394、rfc395-a3、rfc399、rfc414、rfc417、rfc431（计数）、rfc447、rfc475、
  rfc477、rfc478、rfc511（选择位置的表）、rfc526、rfc527、rfc565、rfc592、rfc593、rfc622、rfc627、rfc669、rfc677、rfc694（惰性工厂的放行表放宽）、rfc711、rfc724 P1（source-control →
  task-execution 的边表清空）、scheduler-audit-s02 / s15、deploymentSelectionPartition；guard-manifest、共享池、backend-shards 随改。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`tests/architecture/` 全目录、守卫清单、共享池。

## 3. RFC-294 演进

W5 第二步上：source-control 的公开面只交合同，按部署的实现选择在 bootstrap，存储根与布局知识归 owner；为第二步下（引用的品牌类型）铺路。

## 4. 偏离与余项

- **偏离**：① §0 第 5 条的选择函数移到 application，改写 RFC-511 的“选择留在 composition”——它们只校验、收窄注入的参与方，公开面要转出它们又不能指向 composition；
  ② 托管里已经失败的两处回滚改为显式拒绝（码与文案变，§0 第 6 条）；③ 位置解析只替换 task-execution 托管适配器拿的闭包；development-automation 与 resource-catalog 的留给 W5 第三步，task-execution 的 `mcpDiagnosticSessions` 与 runtime-management 的 `crewstationSystemAgentMaterial` 仍拿一个由参与方造出的 `reference` 闭包（实现门 N5）。
- **余项**：引用的品牌类型（W5 第二步下）；开发自动化的三个参与方与冲突合并的工作区效果（W5 第三步）；托管部署补上零改动告警与评审回滚的 git 操作（能力增加，另立）；
  task-execution 交给 workspace-insight 的读模型（W4-E5）。

## 5. 设计门（2026-12-19，本会话派生的只读 subagent，只审功能）

在 `8c08586e1` 的 scratch 副本里整批模拟实现（177 个文件），先在 HEAD 上录对拍：22 个场景两个引擎前后相同，托管位置与辅助命令参数逐字节相同；结论**通过（有应改，无 blocking）**。
应改已按上文改定：S1 托管里的回滚今天以 `ENOENT` 失败、改后是显式拒绝——不是“结果相同”，记为可见变化（§0 第 1、6 条，proposal §4）；S2 G1 还抓到七处导出，原样移到 application（§0 第 5 条，
§4 偏离）；S3 位置参与方的形状（`reference`、`relative`、原生引用归 `host`、只要卷的适配器的原文拒绝）与点名清单（§0 第 2 条）；S4 对拍进推送档的 PostgreSQL 通道；S5 钉着今天形状的用例与
账本清单（§2）；S6 G5 的文件清单含维护 worker、本地 git 两用的是三处、按导入名判（§0 第 1、7 条）；S7 托管线上请求的 `'/work'`、回收用调用方的日志器、删去的端口与适配器（§0 第 4 条）。
小项：不再有读者的 `appHome` 取值删去、RFC-694 的放行表放宽、`deepStructuralDiff` 的默认值、托管适配器的用例、G3 精确匹配、G4 含三个 composition 文件。
实测：门禁前后都过（越图与 context 对计数不变，source-control → task-execution 1 → 0）；SQLite 743 个文件 6,457 过、PostgreSQL 382 个文件 3,536 过（rfc311 的一条须两个引擎同进程，单独跑过）、
共享进程四组都过；变异 29 个全抓，全在推送的核心层。补丁 `rfc725-gate-sim.patch` 在 `8c08586e1` 与 `9709224cc` 上都干净应用。

## 6. 集中验证（2026-12-19，scratch 副本，与主树逐文件一致）

- **候选**：`eaf818008` 之上 183 个路径（设计门的模拟补丁原样应用，另补：托管适配器的用例 `rfc725-hosted-workspace-adapters`〔录制即设计门在 HEAD 上跑的探针输出〕、
  删去不再有读者的 `IsolationMechanicsPorts.appHome`〔`rfc413-port-bindings` 随改〕、共享池重同步）；在副本里提交成 scratch 提交。
- **静态**：tsgo、eslint（173 个改动的 TS 文件）、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`sync:backend-pool --check` 全过。
- **核心层第一次**（SQLite，种子 7250，CI 的分片执行器）：26,616 过、**4 失败**——`rfc243-call-workflow` 的重启恢复、`rfc095-wrapper-canceled-revival` 两条、`clarify-review-combination-scenarios`
  的 S13。根因是本 RFC 的改动在测试装配里的后果：存储根改由本地隔离工厂在构造时取 app home（§0 第 4 条）之后，`createTaskExecutionTestTopology` 组装的调度运行时用默认的 `Paths.root`
  （分片 worker 的家目录），而这几条用例的驱动跑在它们自己的临时 app home 下——第一次驱动在用例的家目录下建隔离场景，恢复时的驱动去 worker 的家目录里找，合并回写报
  `cannot change to '<worker home>/iso/…'`。改动前存储根随每次驱动的 app home 逐次传入，所以一致。生产不受影响（`standalone.ts` 用驱动同一个 app home 构造工厂）。
  处置（只改用例装配）：`createTaskExecutionTestTopology` 收 app home 并交给运行时，三个用例文件传各自的 app home；在同样的环境里实测改前的用例确定地红这 4 条、改后全过（33 条）。
- **两个引擎**（PostgreSQL 17）：受影响的 252 个用例文件里与引擎相关的 102 个，两个引擎全过（1,897 条）。
- **核心层复跑**（种子 7260，含上面的用例装配修正）：四片 26,620 过、0 失败、62 跳过——其余用到真调度器测试拓扑的用例里没有同样的隐患。

## 7. 实现门（2026-12-19，本会话派生的只读 subagent，只审功能）

- **对象**：候选 `97a34e315`（`eaf818008` 之上 186 个路径）。门在改动前的代码上用设计门的驱动重录对拍，20 个场景两个引擎与提交的录制 JSON 相同；托管适配器的录制与设计门在 HEAD 上的探针输出相同；
  无 git 的托管里改动前后只差记下的拒绝（码与文案）；归档来源两个引擎前后相同；线上请求与键序相同。变异 51 个抓 45 个，全在推送的核心层。结论：通过、无 blocking；应改两条、细节六条，处置如下。
- **S1（对拍的临时根经软链接时红）**：git 打印真实路径，macOS 的 `/var/folders`、`/tmp` 是软链接，回收场景的转写留下 `/private<root>`、规范化替换不到（夜间的 macOS 档会红）→ 临时根取
  `realpathSync`；用软链接的 TMPDIR 实测改前红、改后过（录制不变）。
- **S2（几处改绑的托管调用点没有用例钉住）**：归档来源的宿主路由与文件引用、托管脚本的路径（`.path` 改成 `.relative` 不红）、System Agent / MCP 诊断的引用闭包、回收里分组成员的镜像 → 新用例
  `rfc725-hosted-archive-sources`（两个引擎，录制即门在 HEAD 上的探针输出，进推送档的 PostgreSQL 通道，规划器 29 → 30）；脚本路径与诊断闭包在守卫里钉住确切的表达式（带负对照）。四个变异复验都抓到。
  分组成员的镜像回收（门的 M51）仍只靠门的探针核过前后相同，没有补对拍场景（要在 HEAD 上重录），记为余项。
- **N1**：三处过期的注释（“选择留在 composition”、根仍转出、已删去的 `groupCachedRepoIds`）→ 改正。**N2**：`hostedWorkspaceOwnerFromReference` 不再有读者 → 删去；`ContainedFileHooks` 的转出仍有用例在用，不动。
- **N3**：守卫按名字认（别名转出、会话里的 `standaloneSelections(...)`、collaboration 回滚只靠文本锁）→ 不改：这些由 RFC-711 / RFC-477 的锁兜着，记明。
- **N4**：`deepStructuralDiff` 新的 `build-failed` 分支没有用例 → 不加：生产唯一的调用方总传摘要，走不到。
- **N5**：§0 第 2 条与 §4 只点名 development-automation 与 resource-catalog 仍拿闭包，实际 task-execution 的 `mcpDiagnosticSessions` 与 runtime-management 的 `crewstationSystemAgentMaterial`
  也拿着一个由参与方造出的 `reference` 闭包 → §4 订正。
- **N6**：测试拓扑在组装时读 `Paths.root`，驱动跑在自己 app home 下的用例会把隔离场景建在分片的家目录里 → 集中验证已为三个红的用例改成传 app home（§6）；其余用例今天不受影响（门在 962 个文件上 0 失败）。
- **复验**（scratch 提交）：tsgo、eslint、`sync:backend-pool --check`、`architecture-report --gates`、depcheck 全过；`tests/architecture/` 1,631 过；本 RFC 的五个用例文件、规划器、rfc565 与 task-file-content
  在软链接的 TMPDIR 下两个引擎 77 过。

## 8. CI

- `c7c29d91a`（实现，代码、用例与账本 + 文档；连同 RFC-724 Done 记账与 RFC-725 设计门文档一起推送）的主 CI run 50474055207：**全绿**，28 格通过——后端核心四片、PostgreSQL 通道（含本 RFC 的对拍与
  归档来源）、迁移层八片、前端两片、三个系统的 e2e、两个系统的构建、lint 与类型检查、静态检查与设计链接；汇总门 `CI required` 通过；另 3 格按分档跳过。windows-platform、git-protocols-e2e、
  maintenance-soak-nightly 都成功。没有需要本 RFC 归因的红。
- 随推送触发的 e2e-cross-os-nightly run 50474904350 后来以 1 格红结束：Frontend tests（windows-latest 分片 1/2）的 `tasks-list-surgery`“a searched destination can commit after the task page has
  settled”在 `waitFor` 里等到的仍是 `/tasks`（期望 `/memory?tab=all`），其余 12 格通过。本提交与它的父提交之间前端与 shared 没有任何改动，与本 RFC 无关；该夜间档此前几天也多次以失败结束
  （失败格未逐一核对）。归属不明，未重跑、不算通过，如实记在此处并向用户报告。
