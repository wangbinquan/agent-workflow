# RFC-710 设计：platform/workspace 的物化租约归宿主实例

落点：`platform/workspace/materializingSpaces.ts`（工厂与类型）；task-execution 的 `scratchWorkspacePreparation.ts`、`preMaterializedRepositoryWorkspace.ts` 与路由工作区参与者（收实例）；source-control 的
`workspaceMaterializer.ts`、准备桥与 scratch 效果（收实例）；bootstrap 的宿主状态组（RFC-709 立）、两个部署配置与 worker 组合、`daemonSession.ts`（维护快照）、`daemonApplication.ts` 与任务执行包（交下去）。
RFC-294 S20 第六族。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **工厂留在原文件**：`createMaterializingSpaces(): MaterializingSpaces`（就是那张 `Map<string, MaterializingSpace>`，语句经局部解构或参数逐字保留）。
2. **谁造实例——宿主（部署配置）**，按 R35“按物化目标判互斥范围”与 design §10.4“共享资源另判”：租约保护的是应用 home 下的目录，提供方切换时源与候选共用应用 home；冻结排不空的工作在候选维护时仍可能持有
   租约，今天进程级的表让候选的快照看得见它们。按应用造就是“同一物理目标上的两把独立内存锁”，收窄了今天的保护（CLAUDE.md RFC 第 7 条）——否决。部署配置每个进程造一次（生产里即宿主），放进 RFC-709 立的
   `hostState`，配置自己的维护谓词用同一个实例。
   - 不做持久认领：纯搬迁不需要（一个应用 home 只有一个守护进程；跨进程的 worker 只拿快照；持久仲裁已由准备 journal 的比较交换与终态维护的认领承担），改成每次启动写库是行为变化，另立。
   - 否决记为账本例外（S20 退出门不成立）。
3. **注入**：`hostState.materializingSpaces` 必填；独立部署在 `standaloneSelections` 里造，谓词 `isMaterializingTask: (taskId) => materializingSpaces.has(taskId)` 用同一个 const；托管在 `composeCrewStationProfile` 里造，
   交给 `workspace.bind(...)` 与选择；worker realm（`standaloneMaintenanceWorker`、`maintenanceWorkerGraph`、`crewstationMaintenance`）各自的、从不写入的一份（与今天的实际效果相同——worker 只认快照；设计门可改为每个 worker 图一份
   交给效果）。会话：`snapshotMaintenanceTaskIds(activeTaskIds, input.materializingSpaces)`；应用：`daemonApplication` → 任务执行输入 → 准备输入与路由工作区依赖 → `prepareScratchWorkspace` /
   `preparePreMaterializedRepository`；source-control：物化桥的 `commitMaterializedSpace(space, ms)`、`cleanupMaterializedSpace(space, ms, hook)` 与 scratch / 准备效果；任务镜像调 `cleanupMaterializedSpaceLease`
   的清理（它从不持有租约，行为相同）。
4. **C14 状态归属**：

   | 对象       | 创建者                   | 共享键                                      | 并存实例                                                                                  | 切换                                                                         | 停止                                                                                                       |
   | ---------- | ------------------------ | ------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
   | 物化租约表 | 部署配置（每个进程一次） | 任务 id（目录在应用 home 下按任务 id 命名） | 同一守护进程的源与候选、各写者与维护快照共用；分别组合的配置各一个；worker realm 只读快照 | 切换前后同一个实例，候选的维护快照看得见源上排不空的工作的租约（与今天相同） | 随进程释放；条目在提交或清理后删除；重启丢租约由清理的 24 小时下限补偿、过期持有者的准入经持久比较交换 409 |

5. **不变量**：一个守护进程内每处登记 / 删除的位置、维护快照的内容、错误与时序不变；不加 facade。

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
  登记 / 删除的位置；任务镜像的清理；负对照。
- **两个应用的测试** `tests/rfc710-materializing-spaces-two-applications.test.ts`（按 plan §7 AC-15 物理资源一行）：一个配置、一个应用 home 交给两个应用时 A 的租约出现在 B 的维护快照里、B 的 scratch / 孤儿清理跳过它；
  分别组合的配置与 home 互不影响；接管：重启丢租约、清理补偿、过期持有者的准入 409（调研指出这一条今天没有断言，补上）。
- **随改的测试**（调研实测约 35 个文件）：助手收可选的租约表、默认新造；观察租约的测试经夹具共用一张；`rfc165` 的 GC 与 scratch、`rfc199`、`rfc363` 的准备准入与冻结物化、`rfc370` 的 scratch 效果、`rfc391`、
  `rfc395-ii-pre` 的叶子文本、分析器的池安全清单、`rfc546`、账本（−1 行）、选择键（宿主状态组里多一项不改键数）。
- **计数预期**（叠在 RFC-709 之后）：普查 211 → 210；`pending` 8 → 7；族 2 → 1（只剩 task-execution）；池安全清单 7 → 6；rfc629、rfc700 不变；守卫进只读池与语料簇、两个应用的测试进应用池。
- **集中验证**：按 RFC-294 plan §0 第 7 条在共享 main 上进行、不建临时副本，确切提交以托管 CI 为准。

## 3. 偏离与余项

- 无偏离。说明：租约表不改成持久认领是有意的（§0 第 2 条），由 R35 / design §10.4 的“多进程或接管时用持久认领”——本场景一个应用 home 只有一个守护进程、worker 只读快照、接管由既有的持久仲裁兜住。
- 余项（既有、本 RFC 不改）：维护看到的是准入时的租约快照；守护进程 realm 的 `isMaterializingTask` 谓词无人调；RFC-706 登记的冻结排不空问题（`docs/audit-backlog.md` 2026-12-15）。

## 4. RFC-294 演进

S20 第六族：platform/workspace 的模块级服务状态清零（宿主实例，经部署选择的宿主状态组）。

## 5. 设计门（待做）
