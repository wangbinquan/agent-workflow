# RFC-695 设计：子任务与融合启动的用例归位 application

落点：task-execution 的 `application/launch/`（用例）、`application/ports/`（运行器、会话、读端口与依赖）、`domain/`（工作组宿主快照）、`infrastructure/`（会话与读端口的实现、依赖工厂）。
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
     第 7～10 与 13 个（调用与子任务的相同，一个会话不改行为）。参与者照 HEAD 的位置造：`activeUsers(tx)` 只在父任务有所有者时、`createWorkflowExecutionQueries(tx)` 只在工作流分支且非宿主 id 时
     （是否需要 RFC-687 的取用器形状，看黄金是否观测工厂调用——设计门定）。
   - **融合读端口**（根句柄，3 个成员）：`workflowDocuments`、`activeUserIds`、`task`（失败探测的 `loadTask`）。
   - **依赖**：子任务——运行器、工作组资源（既有的 `Pick<WorkgroupRouteLaunchResources, 'loadExistingAgentIds' | 'integrity'>`）、`coordinatorFactory` 与 `CHILD_LAUNCH_FAILURE`（已在
     application）、根句柄上的提交后发布、可选的 `id` / `now`；融合——读端口、运行器、协调器、取消、工作区、提交后发布。未用的 `persistence` 依赖删除（行为中性）。
   - **纯构造**：`buildWorkgroupHostSnapshot` 进 domain。`decodeTaskRepositoryMount` 留在建任务的成员里解码（挪到 domain 要动 5 个 infrastructure 文件与几个夹具，重排不可观测，不值）——设计门核对。
   - **接线**：参与者工厂（`taskExecutionRuntimeParticipants.ts:153-161`）以存储的依赖调 application 的工厂（RFC-692 的先例）；提供方运行时照旧 `fusion: createFusionEngineTaskOperations({...})`，
     不加控制流。融合的用例不放进 knowledge-evolution 的适配文件（`rfc560` 钉着它的导出）。
3. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；融合的两条读在根句柄上、事务之前；子任务的读都在事务里；
   - 祖先链在回调里算（重放时重算），锁按去重排序后的 id；`branch_started_at` 按排序后的祖先逐个推进；
   - 时钟与 id：子任务 `:353` 的 `(deps.id ?? ulid)()` 与 `:354` 的 `(deps.now ?? Date.now)()` 在事务之前（注入口保留）；融合 `:83` 的 `Date.now()` 与 `:84` 的 `ulid()`；转移工作区准入自己的
     `Date.now()` 在协议里原样；
   - 错误构造点：子任务 14 个带码（含 `ConflictError(issue.code)`，表达式名照旧）与 2 个裸 `Error`，融合 3 个带码与 `collect` 的 1 个裸 `Error`；RFC-662 按码计、零漂移；错误类原样（决定调用行的
     失败码与 HTTP 状态）；
   - 提交后：子任务先把 `space.cleanup.state` 置为 `committed`（改的是调用方的对象），再发布、再交协调器（回执不看）；融合先发布、再提交、未挂接则 409；事件引用的包装位置照 HEAD（子任务在回调外、
     融合在回调里）；失败时融合探任务行、不存在才以 `abandon` 释放，释放的失败被吞掉，再抛原错；
   - 不在事务之前加 await；不加模块级状态（RFC-673）；application 不取 `PersistenceTables`。
4. **文件布局**（设计门定稿）：

   | 文件                                                        | 内容                                                   |
   | ----------------------------------------------------------- | ------------------------------------------------------ |
   | `application/launch/childTaskLaunch.ts`（新）               | 子任务启动（两种主体的准备、父准入、事务回调、提交后） |
   | `application/launch/fusionEngineTasks.ts`（新）             | 融合的启动与 `load` / `collect` / `release` / `cancel` |
   | `application/ports/taskLaunchSession.ts`（新）              | 运行器、会话、融合读端口、依赖、结构化行与事件类型     |
   | `domain/`                                                   | 工作组宿主快照                                         |
   | `infrastructure/taskLaunchStore.ts`（新）                   | 语句逐字、发布转交、依赖工厂、意图行的双向类型检查     |
   | 三个 infrastructure 文件                                    | 删除                                                   |
   | `taskExecutionRuntimeParticipants.ts`、`providerRuntime.ts` | 改调 application 的工厂                                |
   | `.github/workflows/windows-platform.yml`                    | 两处清单改指新文件                                     |

## 1. 盘点（调研于 HEAD `3376c3d8c`）

- 子任务启动的唯一调用链：`composition/nodeExecution.ts:70-71` 的两个调用节点执行器 → `runChildCallNode.ts`（`:240` 铸子任务 id、`:241-248` 先盖在调用行上、`:249-273` 启动）→
  `launchChildCall.ts:141` / `:272` → 端口 `childCallNodeExecution.ts:124-125`（组合根 `:144-155` 补运行期与调度驱动）→ `taskEngineRuntimeOptions.ts:80`、`:268` → 参与者 `:153-161`。错误经
  `childCallErrors.ts:13-19` 变成调用行的失败码（`DomainError` 子类取自己的码，否则 `child-launch-failed`）。
- 融合：`POST /api/fusions`（`createFusion`）与 `POST /api/fusions/:id/reject`（`rejectFusion`）启动；`reconcileFusion`（含守护进程的轮询）用 `load` / `collect` / `release`；
  `cancelFusionEngineTask` 用 `cancel`。构造在 `providerRuntime.ts:489-496`，协调器取会话协调器。
- 语句、事务、锁、时钟、错误：调研 §1.2（S1～S13）、§1.3；CI 今天走不到的分支：子任务链上的工作组身份 / 就绪 / 完整性拒绝、物化空间、宿主 id 404、来源终止的继承、`legacy-call:` 回退、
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
- **随改的锁**：`architecture/architectureReport.ts:2012`（受控字段写者锚点改指新文件）与 `rfc376-report`、`rfc328TaskExecutionLedger.ts:569`（加新存储；新名字避开 `cancel` / `terminalize` /
  `SourceTermination` / `revoke`）、`rfc386-drive-factory` 的 `CONSUMERS`、`rfc395-task-definition-boundary:627-635`、`rfc359-w7-task-insert-lineage-completeness`、`rfc359-w10` 的 `AUDITED`、
  `rfc349-task-execution-provider-runtime`、`rfc359-w8-runtime-participants-conformance:726`、`scheduler-audit-s14` 的非状态快照、`scheduler-subagent-live-capture-passthrough`、`rfc568`、
  `rfc658`、`rfc319-cfg45`、`rfc108-launch-budget-timeout-floor`、两个测试助手（`productionTaskLaunch.ts`、`taskExecutionTestTopology.ts`）与导入工厂的测试；RFC-653 下限；RFC-624 新规则（三个旧路径）；
  guard-manifest；池文件；`windows-platform.yml` 两处。不动：P0 变异清单、推送的 PostgreSQL 门清单、RFC-662 预言总数。

## 3. 偏离与余项

- 无偏离。
- 余项：根启动的准入事务（RFC-486 的裁定，不在 S15）；创建事件的命令身份（W9-C2，排在本批之后）；协调器与生命周期端口（S20）。

## 4. RFC-294 演进

S15 第十批：子任务与融合的启动进 application；task-execution 的启动在 infrastructure 只剩根启动的准入适配器（RFC-486）与写入协议。

## 5. 设计门（待做）
