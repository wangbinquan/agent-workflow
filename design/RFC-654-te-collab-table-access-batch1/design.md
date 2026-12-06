# RFC-654 技术设计：task-execution 与 collaboration 互读表改经 owner 端口

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `432f3f5a6`。S17 调研数据：会话临时目录 `s17-research/`（`crossings.json` 有每条的行号与读写）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；按设计门修订）

1. **逐条去向**：

   | #    | 表                                  | 文件（行号）                                                                                        | 去向                                                                                                                                                                                                | 接线                                                                                                                                        | 语句                                 |
   | ---- | ----------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
   | 1    | `nodeRunEvents`                     | `collaboration/infrastructure/humanGateOpenParticipant.ts`（`:261`、`:329`、`:435`、`:535`）        | task-execution 的 `appendTextEvent`（`humanGatePersistenceParticipant.ts:104`），经作用域里 task-execution 已交入的事务内持久化（`humanGateTaskLifecyclePersistence.ts:104`，类型放宽到含文本事件） | 构造参数                                                                                                                                    | 同一插入、同一事务、仍是最后一条     |
   | 2    | `taskExecutionIntents`              | `collaboration/infrastructure/humanGateContinuationRecovery.ts`（`:15-29`）                         | task-execution 新查询 `TaskExecutionIntentPersistence.listPendingGateContinuations()`（SQL 与旧载荷过滤逐字搬）；collaboration 的查询与端口删除                                                     | `bootstrap/daemonSession.ts:389` 把它交给续跑 worker 既有的 `listPending`                                                                   | 同行、同序（`createdAt`、`id`）      |
   | 3、4 | `taskCollaborators`、`taskFeedback` | `task-execution/infrastructure/taskDeleteRecovery.ts`（`:200`、`:261-272`）                         | RFC-476 删除参与者的 `members` / `deleteFeedback`                                                                                                                                                   | `recoverInterruptedTaskDeletes` 新参数；启动步骤（`bootstrap/daemonApplication.ts:869`）交 `createTaskDeletionCollaborationParticipantInTx` | 同语句、同事务、同序                 |
   | 5    | `taskFeedback`（删）                | `task-execution/infrastructure/taskArchiveContentCoordinator.ts`（`:589-592`）                      | `TaskArchiveCollaborationSectionsPort.deleteFeedback(tx, ids)`，collaboration 的实现委托 RFC-476 参与者                                                                                             | 无（既有端口）                                                                                                                              | 每块在删任务行之前、同一可串行化事务 |
   | 6、7 | `docVersions`、`taskQuestions`      | `task-execution/infrastructure/taskRecoveryOperations.ts`（`:216`、`:255-294`、`:430`、`:520-527`） | 恢复端口 `TaskRecoveryHumanGateFactsPort` 加 `lifecycleDocumentVersions`、`lifecycleQuestions`、`hasPendingDocVersion`                                                                              | 无（既有依赖）                                                                                                                              | 同 SQL；`Promise.all` 保留           |
   | 8    | `docVersions`                       | `task-execution/infrastructure/taskExecutionReadModels.ts`（`:128`）                                | 不加端口：collaboration 读自己的表，task-execution 只答任务所有人（第 2 条）                                                                                                                        | collaboration 内部                                                                                                                          | 一条联表变两条点查（声明的差异）     |
   | 9    | `taskCollaborators`                 | `task-execution/infrastructure/taskExecutionReadModels.ts`（`:303-336`）                            | 新成员端口 `members.hasMembership`                                                                                                                                                                  | `createTaskExecutionReadModels` 第三参数                                                                                                    | 同判定、同条数                       |
   | 10   | `taskQuestions`                     | `task-execution/infrastructure/gateContinuationPreDrivePersistence.ts`（`:57-75`）                  | 既有 `TaskClarifyContinuationPort` 加 `hasUndispatchedWork`                                                                                                                                         | 既有 `composeGateContinuationSupport`                                                                                                       | 同 SQL、同位置                       |
   | 11   | `taskCollaborators`                 | `task-execution/infrastructure/taskEngineApplicationPersistence.ts`（`:27`、`:39-42`）              | 新成员端口 `members.taskMembers`                                                                                                                                                                    | 构造参数                                                                                                                                    | 同                                   |
   | 12   | `collaborationGateOperations`       | `task-execution/infrastructure/taskIdleTimeoutPersistence.ts`（`:155-171`）                         | 恢复端口加 `committedDecisionTimes`                                                                                                                                                                 | `createTaskIdleTimeoutPersistence` 必填参数；`daemonApplication.ts:745` 交 collaboration 的组合出口 `composeTaskRecoveryHumanGateFacts(db)` | 同分块、同 SQL                       |

2. **端口安放**：
   - **成员事实另开窄端口**：task-execution 在 `composition/required-ports.ts` 声明 `TaskMembershipFactsPort`（`hasMembership(taskId, userId)`、`taskMembers(taskId)`），collaboration 在
     `infrastructure/taskCollaborationReads.ts` 实现、经 `composeTaskCollaborationReads` 的新成员 `members` 交出。成员不是人工门事实，不挂在恢复端口上；S17 第 5 批
     （启动时的成员种子）在这里扩展。
   - **恢复端口**加 `lifecycleDocumentVersions`、`lifecycleQuestions`、`hasPendingDocVersion`、`committedDecisionTimes`——都是恢复与生命周期维护要读的人工门事实。
   - **依赖改为端口记录、必填**：`createTaskExecutionPersistence` 的可选依赖 `recoveryHumanGates?` 改为必填的 `collaborationReads: TaskCollaborationReadPorts`
     （`{ recovery, members }`），与 collaboration 组合出的 `collaborationReads` 记录同形：bootstrap 与测试整体交入记录，后续批次在记录里加端口不再改调用点；
     各消费方只收自己用的端口（或其 `Pick`）。必填让缺接线在编译期暴露，不在运行期抛错，也绝不回退成空成员表（子任务会悄悄丢成员）。
   - **#8 不加端口**：这是 collaboration（`application/reviewNodeReviewers.ts:132` 的 `resolveReviewAccess`）经 task-execution 的读模型绕回来读自己的
     `docVersions`。改为 collaboration 读自己的表（`ReviewNodeReviewerStore.reviewGateOf(nodeRunId)` → `{ taskId, reviewNodeId } | null`），任务所有人由 task-execution
     的读模型给出：`reviewGateSubjects.find(nodeRunId)` 换成只读 `tasks` 的 `taskOwners.find(taskId)`，公共类型 `ReviewGateSubject` / `ReviewGateSubjectReadModel` 换成
     `TaskOwner` / `TaskOwnerReadModel`。文档或任务缺一即返回 null，与内联接相同；task-execution 读模型的“四个投影 = 五条 SELECT”锁不变。
   - **读模型分两份**：端口读（`portArtifacts`）要探查成员，于是 `createTaskExecutionReadModels(db, members, content?)` 是全套、成员端口必填；
     `createTaskExecutionOwnReadModels(db, content?)` 是只读本模块表的其余读模型，给只取单个读模型的本地回退（`executionOutcome.ts`、`executionWatch.ts`、
     `startupVerificationRead.ts`、数字员工的 `executionOutcome`）与用例用。collaboration 对读模型的依赖收窄成它实际用的 `taskReviewNodes` / `taskOwners`
     （`CollaborationTaskExecutionReadModels`）。
   - **只收用得到的依赖**：停靠人工门与结清其义务的两个组合函数（`composition/humanGate.ts`）只取人工门参与者与运行时生命周期那几项
     （`HumanGateParkDependencies`），不要端口记录——collaboration 的停靠路径不必为此交入自己的读端口；`createTaskRecoveryAdministration` 的恢复端口改为必填
     （唯一调用方总交）。`createTaskRecoveryOperations` 的可选参数保持原状：用到它的两条快照读本来就要求它。
   - **#2 的公共名**：`isLegacyTaskGateContinuationPayload`（task-execution `public/participants.ts:52`、`:194`）随查询移回 task-execution 失去外部消费者，从 public 删除。
3. **账本**：JSON 账本删这 12 条；`rfc317-table-ownership.test.ts` 的 `LEGACY_OWNERSHIP_DEBT` 10 条并入 JSON（`kind: "other"`，`module` 与 `tableId` 取自登记表；W4-E8 的
   4 条照旧，指向已完结 W4-E9 的 6 条改指 S17 第 8 批），用例内账本及其注释（“8 条”）删除。`INITIAL_DEBT` 不动：它是开账锚点，已清键的哈希一直留在里面，
   所以“清掉的键不再回来”由 RFC-654 守卫按键断言。
4. **不动**：读模型登记机制（`taskAuthorization.ts` 的可见性子查询等联合投影留给末批）；`taskRecoveryOperations.ts` 里的 `taskCollaborators` / `users`（第 5 批）。

## 1. 改动

| 范围                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 改动                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| collaboration：`application/commandContext.ts`（读模型依赖收窄）、`humanGateOpenParticipant.ts`、`humanGateOpenFactory.ts`、`humanGateContinuationRecovery.ts`（删）及其端口、`taskCollaborationReads.ts`（端口与实现）、`clarifyContinuationConvergence.ts`（端口与实现）、`taskArchiveSections.ts`、`reviewNodeReviewers.ts`、`reviewNodeReviewerStore.ts`（端口与实现）、`application/adapters/task-execution-adapter.ts`、`composition.ts`                                                                                                                                                                                                                      | 实现 owner 侧方法、改读自己的表      |
| task-execution：`taskDeleteRecovery.ts`、`taskArchiveContentCoordinator.ts`、`taskRecoveryOperations.ts`、`taskRecoveryAdministration.ts`、`taskExecutionReadModels.ts`、`gateContinuationPreDrivePersistence.ts`、`taskEngineApplicationPersistence.ts`、`taskIdleTimeoutPersistence.ts`、`taskExecutionIntentPersistence.ts`（端口与实现）、`executionOutcome.ts`、`executionWatch.ts`、`startupVerificationRead.ts`、`composition/required-ports.ts`、`composition/taskExecutionPersistence.ts`、`composition/humanGate.ts`、`composition/sqliteTaskExecutionContext.ts`、`composition/digitalEmployeeExecution.ts`、`public/types.ts`、`public/participants.ts` | 改经端口；依赖记录必填；读模型分两份 |
| `bootstrap/`：`daemonModules/taskExecution.ts`、`maintenanceWorkerGraph.ts`、`daemonApplication.ts`、`daemonSession.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 交入                                 |
| 账本：`tests/fixtures/rfc395-module-table-ownership-debt.json`、`tests/architecture/rfc317-table-ownership.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 删 12 条、并入 10 条                 |

## 2. 随改的用例与源码锁

既有用例照常通过的前提下，下列用例只因接线或源码锁变化随改（设计门模拟实测）：

- **机械改动**：构造任务执行持久化的约 100 个用例与辅助文件把 `recoveryHumanGates: X.collaborationReads.recovery` 换成 `collaborationReads: X.collaborationReads`；
  原先不交的 8 处（`sqliteTaskExecutionContext.ts` 的调用方、`tests/helpers/legacyTaskDrive.ts`、`taskCancellation.ts`、`taskDriverLifecycle.ts`，
  `rfc128-p5-d-autodispatch`、`rfc395-task-aggregate-races`、`rfc534-session-process-registrations-boundary` 等）补交。
- **源码 / 接线锁**：`rfc333-human-gate-source-locks`（投影锁在 `insertOne(…nodeRunEvents…)`）、`rfc359-w3-t4-boot-recovery` 与 `rfc370-task-deletion-root-bindings`
  （启动调用的参数表）、`rfc333-human-gate-continuation-recovery`、`rfc341-human-gate-continuation-worker`（查询换到 task-execution）。
- **构造缺新依赖**：`rfc349-port-artifact-provider`、`rfc359-w4-b1-batch2c/2d-adapters`、`rfc359-w4-b3a-adapters`、`rfc395-a2-checkpoint-ports`、`rfc395-a2-task-definition`、
  `rfc350-idle-timeout-*`、`rfc359-t7c-task-delete-recovery`、`rfc370-task-archive-content`、`rfc370-task-deletion-effects`、`rfc395-gate-open-v2`、`rfc328-durable-ownership`、
  `rfc359-t25-batch-insert-hot-paths`。
- **读模型**：`rfc359-task-execution-read-models` 的 `reviewGateSubjects` 断言换成 `taskOwners`（条数锁不变）；`clarifyNav` 的两个替身
  （`rfc395-run-mint-identities.test.ts:398`、`rfc395-w2fix-nb-regressions.test.ts:536`）不受影响（本 RFC 不给该端口加方法）。

## 3. 行为对拍

每条与原查询逐项同结果：同行、同序、同事务（事务内的读仍在调用方事务里）、同错误码，两个 provider 一致。唯一的语句形状变化是 #8：
`resolveReviewAccess` 由一条 `docVersions ⋈ tasks` 变成两条按键点查（先文档、后任务），结果相同，两种形状都不在事务里。

## 4. 测试策略

新增 `tests/rfc654-te-collab-table-access-boundary.test.ts`，登记进 `architecture/guard-manifest.json`（`ast`、`corpusScanner`、语料下限、`negativeFixture`）：

1. **账本与扫描**：本批 12 个（表、文件）对不在门的跨 context 集合里（语料下限），JSON 账本不含它们，门的用例文件里没有账本条目。
2. **次序与接线**：删除恢复按 成员 → 反馈 → 统计 → 删任务；归档每块先删反馈后删任务行；人工门打开参与者两处经 `appendTextEvent` 写文本事件；启动步骤的参数；
   `daemonSession` 经 task-execution 列待续跑意图；人工门打开工厂把同一事务的参与者交给投影；daemon 的空闲超时收割经 collaboration 的人工门事实读已提交决策；
   四处必填（`collaborationReads`、驱动快照与全套读模型的成员端口、空闲超时的人工门事实）由条件类型断言锁定（typecheck 时生效）。
3. **双引擎对拍**（播种行）：每个新端口方法与内联的原 SQL 预言逐项比对——排序与旧载荷过滤、只决定 / 只提交的门操作、已封 / 开放 / 未派发条件、文档或任务缺失返回
   null、观察者成员计数；删除参与者在调用方事务里写（之后抛错则行仍在）；`resolveReviewAccess` 的判定不变。
4. **负对照**：12 处中任一处重新引用对方的表都会被门的扫描认出；逐字搬到同模块别的文件会生成账本里没有的新键。

## 5. 偏离与余项

- **无 RFC-294 偏离**。**声明的差异**：`resolveReviewAccess` 多一条按主键的点查。
- **余项**：S17 其余约 11 批（附录 A）；`INITIAL_DEBT` 不收紧（逐批守卫按键断言）；读模型登记机制（末批）。

## 6. RFC-294 演进

- **本步承担**：S17 第一批，模块 JSON 账本 114 → 112（删这 12 条、并入用例内 10 条），门的跨 context 集合 124 → 112；用例内条目并入 JSON；task-execution 对 collaboration 的读依赖收成一份必填的端口记录（后续批次扩展零调用点改动）；
  一条读模型由“替对方读对方的表”改为各读各的。
- **留下**：见 §5。

## 7. 设计门记录

派生只读 subagent（只审功能）在临时副本里整批模拟（53 个文件），typecheck、eslint、oxlint、prettier 无告警；602 个用例文件 5,482 例中 12 例 / 7 个文件红，全是源码锁或接线，
机械随改后 97 例全过；门的集合恰好少这 12 条、不多一条；架构报告各计数不变。结论与处置：

- **阻断**：原 §0 第 1 条对 6 条写错了端口或接线（RFC-476 参与者只接到 HTTP 删除，不到删除恢复与归档；读模型、驱动快照、空闲超时路径上没有协作端口）→ 按模拟逐条改写为上表。
- **应修**：S1 `isLegacyTaskGateContinuationPayload` 失去消费者 → 删；S2 #6 漏了 `taskRecoveryOperations.ts:520-527` 的待决文档判定、守卫应按（表、文件）对断言 → 采纳；
  S3 #8 没有不联表的单语句形状 → 不采纳“加端口 + 改条数锁”或“推迟”两案，改为 collaboration 读自己的表（第 2 条）；S4 验收 3 字面不成立 → 改写并列出随改用例（§2）；
  S5 新依赖必须在构造时必填 → 采纳（依赖记录必填）；S6 `INITIAL_DEBT` 保留这 12 个哈希 → 守卫按键断言（第 3 条）。
- **小项**：门用例第 2 行注释过期、guard-manifest 行数、计划 T4 用词（报告读已提交的 ref）、#12 之后 `isNotNull` 成未用导入、提案把删反馈写成“读” → 全部采纳。
- **端口安放**：设计门建议全部挂在恢复端口上；本 RFC 改为成员事实另开窄端口、依赖改成端口记录（第 2 条），理由是成员不是人工门事实，且第 5 批要在同一处扩展。

## 8. 集中验证记录

- tsgo 0 错；改动的 169 个文件 eslint `--max-warnings 0`、prettier 无告警（oxlint 两条既有告警不在本次改动行）。
- 架构报告（工作树对 HEAD）：各门集合不变，只有 `composition-control-flow-task-execution` 三处行号随文件内容平移（9 → 9）。
- 选出的 533 个用例文件（全部改动用例、`tests/architecture/` 整目录、引用改动源码或改动辅助文件的用例）在 SQLite 上 4,649 例：
  - `rfc629-ci-optimization-invariants` 1 例红，由本次引起：`rfc349-port-artifact-provider` 在纯内存批池里，新加的 `o2Ports` 导入把带可变单例的
    collaboration 模块图拉了进来。改为在该用例里跑同一条成员查询（语句数不变），复验通过；
  - `rfc167-dynamic-workflow-engine` 1 例红，是既有时序余量（机器负载 9～16 时 `settleTask` 的期限先到，任务仍是 `running`；RFC-652 验证时同样出现）：该文件单跑两次
    29 例全过。
- PostgreSQL 一半取 CI。

## 9. 实现门记录

另起的派生只读 subagent（只审功能）：无阻断。12 条逐条对 HEAD 读过——同行、同事务、同序、同结果；生产装配（daemon、维护 worker、PostgreSQL 同一条
`composeDaemonApplication`）全部接对，无别的生产构造点。PostgreSQL（tmpfs 17.12 容器）：指定的 7 个文件 64 例、全部 111 个改动用例文件 1,088 例、引用改动源码的
164 个未改用例文件 1,369 例全过；架构目录 SQLite 1,505 过、4 跳过。23 种突变中：

- **应修（采纳）**：三处新接线没有用例咬住——daemon 的空闲超时收割交空的已提交决策（m09）、人工门打开工厂交空的文本事件参与者（m10，且没有用例检查打开时的
  文本事件行，改载荷也绿）、组合处给驱动快照交空成员（m20，即“子任务悄悄丢成员”）；守卫的续跑意图用例两行 `createdAt` 相同、没有旧载荷，倒序与去掉旧载荷过滤都绿。
  按实现门给的补丁：续跑意图用例播 4 / 5 / 5 与一条旧 resume 载荷、断言 `b, a, c`；两条源码锁（工厂绑定、空闲超时绑定）；成员两例也经
  `createTaskExecutionPersistence(...)` 的 `drive.load` 与 `reads.portArtifacts` 走一遍；`rfc395-gate-open-v2` 加行为断言（消费回滚后没有打开事件行，提交后恰好一行、
  载荷逐字）。补丁后这几种突变全红。
- **小项（采纳）**：账本计数写错——模块 JSON 账本是 114 → 112（删 12、并入 10），门的集合 124 → 112；STATE 与提案仍写“既有端口 / 澄清导航 / 成员端口”；§4 写的
  `@ts-expect-error` 实为条件类型断言（typecheck 时生效）；`resource-catalog/infrastructure/workgroupTaskRoom.ts` 的注释仍指已删的文件；`commandContext.ts` 的类型
  声明夹在导入块中间。
- 采纳后复验：守卫、`rfc395-gate-open-v2`、`rfc340-review-access`、`rfc349-port-artifact-provider`、rfc317 的账本 / 语料下限 / 负对照、`rfc629-ci-optimization-invariants`
  共 9 个文件 135 例全过；tsgo 0 错、eslint 与 prettier 无告警。

## 附录 A. S17 的分批（2026-12-05 调研，HEAD `55ab92cf7`）

现存跨 context 表访问 124 条 / 69 个文件（模块 JSON 账本 114 条 + 用例内 10 条）与横向账本 2 条。按表的 owner 族分批，每批一个 owner 族、单个会话能一次
实现并验证（约 ≤ 25 个生产文件）：

| 序  | 批次                                                                                                                                                                   | 组                              | 账本变化         | 前置 / 冲突                                                                                                                                                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 本 RFC：task-execution ↔ collaboration 的既有端口；用例内条目并入 JSON                                                                                                 | E（非启动部分）、F（2）         | −12              | 避开 S15 的文件                                                                                                                                                                                    |
| 2   | code-capability 的读取                                                                                                                                                 | L                               | −4               | 在 W4-E8 的物理合并之前                                                                                                                                                                            |
| 3   | 表 owner 订正：`resourceGrants` → resource-catalog、`userRepositoryTransportCredentials` → source-control、`lifecycleAlerts` / `lifecycleRepairAudit` → task-execution | A、D、H（告警与审计）           | −21              | 与 `table-mapping.md` 的旧裁定不同，需在该批的 RFC 里按 RFC-294 design（`:329`、`:341`、`:509-512`、`:540`）裁定并登记偏离；涉及 schema 历史、RFC-398 种子与映射预言、owner 映射与目标 schema 名册 |
| 4   | 蒸馏来源、成员、已提交事件的读取                                                                                                                                       | P                               | −7               | S15 的 `autoDispatch` 复用                                                                                                                                                                         |
| 5   | 启动时的成员种子与活跃用户校验                                                                                                                                         | E（启动）、C（task-execution）  | −9               | —                                                                                                                                                                                                  |
| 6   | identity-access 的用户目录                                                                                                                                             | C（其余）                       | −12              | S15 的 `taskCollab` 复用                                                                                                                                                                           |
| 7   | integration 与 memory 的参与者                                                                                                                                         | O、B（integration）             | −10              | 第 3 批之后                                                                                                                                                                                        |
| 8   | 数字员工工作区、source-control 位置查询、doctor                                                                                                                        | J、K                            | −11              | W4-E8 之前                                                                                                                                                                                         |
| 9   | 恢复事件日志与维护状态存储                                                                                                                                             | H（`recoveryEvents`）、I        | 模块 −5、横向 −2 | 与 W9-E 协调                                                                                                                                                                                       |
| 10  | 单条跨越                                                                                                                                                               | Q、B（knowledge-evolution）     | −8               | 第 3 批之后                                                                                                                                                                                        |
| 11  | development-automation 的 ACL 类型移出名册                                                                                                                             | M（含名册的盲区）               | −7               | 第 3 批之后                                                                                                                                                                                        |
| 12  | 工作组任务房迁入 task-execution                                                                                                                                        | G、F（重排队）                  | −10              | 第 3、5 批之后                                                                                                                                                                                     |
| —   | W4-E8                                                                                                                                                                  | N                               | −4               | —                                                                                                                                                                                                  |
| —   | S15                                                                                                                                                                    | `docVersions`、用户、已提交事件 | −3               | 第 4、6 批之后                                                                                                                                                                                     |
| 末  | 把 `taskAuthorization` 的可见性子查询登记为读模型并收门                                                                                                                | E（谓词）                       | −1（移入登记）   | 需先给门加读模型登记机制（带负对照）                                                                                                                                                               |

另：resource-catalog 的 ACL 名册（`resourceVisibility.ts:29-55` 的 `ACL_TABLES`）只在声明处被门认出，它的使用方不在账本里（第 11 批一并处理）；112 条账本的
`removeWhen` 仍指已完结的 RFC-395 T11，各批落地时改指自己。（2026-12-06 补注：RFC-661 已把余下 51 条一次改指各自批次，门以开放后继词表判定。）
