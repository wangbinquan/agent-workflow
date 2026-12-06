# RFC-665 技术设计：S17 第九批

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `1dcb32b3`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；按设计门定稿）

1. **`recoveryEvents`**（task-execution 3 个文件，4 条语句；全部在根句柄或归档快照上，**没有调用方事务里的写**）：
   - `taskRecoveryOperations.ts:555-556` 写（`insertOne`，根句柄，随后 `taskFactsChangedAfterCommit`）、`:564-571` 读（`task_id = ? ORDER BY created_at DESC LIMIT ?`，
     `queryRows`）；调用方：`recordRecoveryEvent`（auto-repair / auto-resume / graceful-shutdown / breaker / heartbeat-kill / orphan-reap / dead-run-reconcile，
     尽力而为）与 `taskDiagnostics.ts` 的恢复历史；
   - `taskIdleTimeoutPersistence.ts:237-252` 写（收割审计，根句柄，try / catch 吞错，随后通知）；
   - `taskArchiveContentCoordinator.ts:326-329` 读（`task_id IN (…)`，500 一块，无 ORDER BY），在 `snapshotRead` 的事务上（`:623` → `loadArchiveRows(tx…)`）；
   - 形状：system-operations `infrastructure/recoveryEventRows.ts` 的 `createRecoveryEventRows(handle)`（`append` / `listForTask` / `listForTasks`，语句原样），经
     `composition/recoveryEventRows.ts` 薄导出；task-execution `application/ports/taskRecoveryEvents.ts` 声明 `TaskRecoveryEventRows` /
     `TaskRecoveryEventRowsFactory`（`required-ports.ts` 再导出）；必填依赖：`TaskExecutionPersistenceDependencies.recoveryEvents`、
     `createTaskRecoveryAdministration` 第 4 参、`createTaskRecoveryOperations` 第 3 参（`reads` 仍可选，在其后）、`createTaskIdleTimeoutPersistence` 第 3 参、
     `createDrizzleTaskArchiveMaintenanceCommand` / `createTaskArchiveMaintenanceCommand` / `createTaskArchiveContentCoordinator` 第 3 参、
     `createTaskArchiveTaskSectionReader(recoveryEvents)`、`TaskExecutionProviderRuntimeDependencies.archiveRecoveryEvents`、`createTaskExecutionContext` 的输入；
     协调器内部把 `collaboration` 改为一个 `ArchiveSectionReaders { task, collaboration }` 传递；
   - 装配：`composeCrossContextClosure` 加 `recoveryEvents: createRecoveryEventRows`（工厂引用）；daemon 的 task-execution 模块包与维护 Worker 图交给持久化与归档；
     `daemonApplication.ts` 的空闲超时直接交 `createRecoveryEventRows`；
   - 不改 owner：RFC-656 已明确保留（`design.md:102`）；改归 task-execution 会留下 system-operations 的 `resourceLimitAudit.ts`（写）与
     `processRecoveryEventFacts.ts`（读）两条新跨越，净 −1，还要一个 owner 元数据 history 版本（RFC-656 四个约 27 MB）与 RFC-398 的种子 / 映射预言。
2. **`maintenanceState`**：
   - `platform/persistence/maintenanceState.ts` 原样迁入 `modules/system-operations/infrastructure/maintenanceState.ts`，加 `createMaintenanceStateStore(handle)`
     （`readState(key)` / `writeState(key, value, now?)`，只包这两句；`now` 缺省仍取墙钟），经 `composition/maintenanceState.ts` 薄导出；
   - 事件归档：平台端口 `eventsArchiveStorePort.ts` 加派生类型 `EventsArchiveNodeEvents`（设计门模拟另有一个 `EventsArchiveState`，实现门查出无人使用、已删）；task-execution 的
     `createTaskNodeEventArchiveStore(db)` 只剩事件与运行那一半；新 bootstrap 文件 `bootstrap/eventsArchiveStore.ts`（登记 `BOOTSTRAP_FILES`）的
     `composeEventsArchiveStore(db)` 在同一句柄上拼两半（`processAlertFacts.ts` 的形状），维护 Worker 两个适配器都用它；
   - development-automation：`application/ports/maintenanceState.ts` 声明 `DevelopmentMaintenanceState`；`createCutoverStore(state)`、
     `createDevelopmentMigrationPersistence(db, state, options?)`、`materializeMigrationCandidates(db, state, report, opts?)`、`readPersistedMigrationRun(state)`；
     `DevelopmentMissionOperationCompositionOptions.maintenanceState` 必填，daemon 的开发自动化模块包在根句柄上交 `createMaintenanceStateStore(db)`。
3. **`maintenanceRuns`**：原样迁入 `modules/system-operations/infrastructure/maintenanceRunStore.ts`（经 `composition/maintenanceRunStore.ts`）；平台端口文件加
   `MaintenanceRunStoreFactory`；`openSqliteMaintenanceAdmissionStore(input, createStore)` 第二参必填；`maintenanceWorkerGraph.ts`、`daemonSessionAdapters.ts`
   从 system-operations 取工厂。平台不 import 模块（`platform-to-modules-file-pairs` 仍为 0）。
4. **账本与门**：模块账本 38 → 33、横向账本 2 → 0；`INITIAL_DEBT` 删 5 个哈希、`INITIAL_HORIZONTAL_DEBT` 清空；`OPEN_SUCCESSORS` 删“S17 第 9 批”（注释改为第
   10～12 批，负对照加“第 9 批”已关闭）；横向账本为空后 rfc317 的两处用例要改：`horizontalDebt.entries[0]!` 会在运行期抛错（改用一条全局基础设施键做陈旧 / 重复
   负对照，并加“清掉的横向键随条目放回会报 unsnapshotted”），空 JSON 数组推断为 `never[]`（改用带类型的 `HORIZONTAL_DEBT`）。
5. **W9-E**：恢复收据（`platform/persistence/sqlite/systemProviderRestore.ts`，`GLOBAL_INFRASTRUCTURE`）照旧直接写 `recovery_events`，不在本批；被搬的三份
   store 都不在备份 / 恢复路径上。
6. **RFC-653**：没有在事务回调里直接调工厂（归档在 `load` 里按它拿到的句柄绑定，不在回调字面量里），扫描与 HEAD 相同：601 / 162 / 67 / 25 / 0，转交与无法解析
   清单逐条相同（只有搬走的 run store 的作用域路径换了文件）。

## 1. 改动

模拟实测 185 个路径：源码 31 个（新增 7 个：system-operations 的 `infrastructure/recoveryEventRows.ts` 与三个 `composition/*.ts` 薄导出、
task-execution 的端口 `taskRecoveryEvents.ts`、development-automation 的端口 `maintenanceState.ts`、`bootstrap/eventsArchiveStore.ts`；改名 2 个；改动 22 个），
`tests/` 下 150 个（新守卫 1 个、既有用例 125 个、`architecture/` 3 个、辅助 18 个、夹具 3 个），另有 `scripts/rfc338-maintenance-soak.ts`、`scripts/perf-bench.ts`、
`.github/workflows/maintenance-soak-nightly.yml`、`architecture/guard-manifest.json`。

- typecheck 在 141 个文件报 366 处：266 处是 104 个文件里的 `createTaskExecutionPersistence(…)` 依赖字面量缺 `recoveryEvents`（与 `activeUsers` 并排补
  `o2Ports(…).recoveryEvents`），其余是归档命令 / 空闲超时 / 恢复操作的新参数、两个开发自动化装配、搬走的 store 的导入路径、事件归档 store 的拼合；
  `scripts/perf-bench.ts`（经 `rfc359-w12` 引入）与 `scripts/rfc338-maintenance-soak.ts` 也在 tsgo 的程序里。
- 运行期才红的源码锁（typecheck 看不到）：`rfc338-maintenance-mutations`（`readBackend` 读旧路径，ENOENT）、`rfc338-maintenance-architecture`
  （`openSqliteMaintenanceAdmissionStore({` 被 prettier 折行）、`rfc395-o3-cross-context-closure`（两处 `eventsArchiveStore:` 绑定）、
  `rfc526-…-required-selections-boundary`（归档命令签名与 Worker 实参）、`rfc370-archive-content-root-bindings`（两处归档命令实参）、
  `rfc654-…-boundary`（空闲超时 `createTaskIdleTimeoutPersistence(…)` 的调用正则）、`rfc658-…-boundary`（`createTaskRecoveryAdministration(…)` 的调用正则；两个根里
  `recoveryEvents` 放在 `terminalWorkspacePrune` 之后，RFC-658 对两个根的正则就不用改）、rfc317（账本 / 哈希 / 后继词表 / 横向两例）、`test-suite-policy`
  （workflow `paths:` 的字面路径）。
- owner 的追加必须保留 `insertOne`（RFC-542 根句柄上的围栏单行插入）：改成普通 `insert` 在 PostgreSQL 上语句外框就变了（新守卫按完整语句比对并加了源码锁）。

## 2. 测试策略

新增 `tests/rfc665-recovery-events-maintenance-stores-boundary.test.ts`（含 `boundary`，登记 guard-manifest）：

- 静态：5 个模块键不在模块账本、2 个横向键不在横向账本（且横向账本为空）；消费方逐个不引用该表，`cutoverStore.ts` 不再引用任何表，
  `taskNodeEventArchiveStore.ts` 不引用 `maintenanceState`；两个平台文件已不存在；平台的三个端口文件不引用表、不 import 模块；三个 owner 文件只引用自己的表；
- 一次的负对照（只在改动文件上）：5 处引用加回、`recoveryEventRows.ts` 拷进 task-execution、`maintenanceState.ts` 拷进 development-automation、水位语句放回
  task-execution 的归档 store、两份 store 放回平台（横向扫描报出两个键）、平台准入文件 import owner；
- 15 条必填断言（条件类型）+ 3 条端口位置断言，锚定接线锁（closure、daemon 模块包两处、Worker 图四处、daemon 适配器两处、空闲超时、开发自动化、事件归档拼合；
  消费方按自己的句柄绑定，归档在 `loadArchiveRows(tx, …)` 里）；
- 双引擎对拍内联的原语句：恢复历史（乱序播种、`limit`、缺任务）、归档读（快照事务上同语句同行）、追加（两个库同输入；两库各先写一行预热后比全部语句，含围栏单行插入的外框）、
  收割审计行、事实变更通知仍在追加之后、尽力而为、写在给定句柄上（外层事务内可见、随回滚消失）、事件归档水位（含 `now` 缺省）、cutover（缺行 / 坏行回初始）、
  迁移报告（缺 / 坏 / 物化后）。
- 另：`rfc370-task-archive-content` 的“同一快照”用例加一条：恢复事件的读也在活动事务上、恰好一次。

## 3. 偏离与余项

- **偏离**：无（平台端口沿用 `MaintenanceRunStore`，只加工厂类型；`EventsArchiveStore` 只加一个派生类型）。
- **余项**：`readMaintenanceNumber` 只有用例调用（可随后挪进 `tests/helpers`）；恢复收据的直写属 W9-E。

## 4. RFC-294 演进

- **本步承担**：S17 第 9 批；横向账本清空。

## 5. 设计门记录

派生只读 subagent（只审功能）在临时副本（`1dcb32b3`）整批模拟 185 个路径：门与架构报告干净、不加 DAG 边、RFC-653 扫描不变；7 条全部清偿（模块 38 → 33、横向 2 → 0）；
tsgo、eslint、prettier、depcheck、oxlint 通过；`tests/architecture/` 两个引擎 1,524 例过；SQLite 897 个相关文件 8,138 例过（4 例为本 RFC 的运行期锁、已修，`rfc321` 环境性）；
PostgreSQL 355 个双引擎文件 3,325 例过（`rfc311` 需两引擎同跑、`lifecycle-property` 负载下超时，无负载复跑全过）；守卫 23 种突变全部变红。

- **阻断（文档，已改）**：原 §0 第 2 条的前提不成立——`platform/persistence/maintenanceState.ts` 唯一的生产调用方是 task-execution 的事件归档 store（实现平台端口），没有“平台迁移调用方”；
  §1～§3 是占位。按模拟定稿。
- **应修（全部采纳）**：S1 没有“按任务删”、也没有调用方事务里的写，措辞改为“按持有的句柄绑定，归档读在快照事务上”；S2 必填依赖的随改量写进计划；S3 列出 src / tests 之外的文件
  （夜间 soak workflow、两份脚本）；S4 横向账本清空后 rfc317 两例的改写；S5 运行期锁列全；S6 PostgreSQL 夹具的首写标记与围栏事务，追加保留 `insertOne`；S7 恢复收据的直写留给 W9-E，
  被搬的 store 都不在备份 / 恢复路径上；S8 §2 与 S1 一致。
- **不改 owner**：改归 task-execution 净只少 1 条、还要一个 owner 元数据 history 版本与 RFC-398 种子 / 映射预言，按 R22 保留 system-operations。

## 6. 集中验证（2026-12-06）

- **候选**：设计门模拟补丁原样应用到 HEAD `939c54d7`（与模拟基线代码相同，干净应用）。
- **静态**：tsgo 0 错；改动的 181 个现存 TS 文件 eslint `--max-warnings 0`、prettier 无告警（另有两个被搬走的平台文件为删除）；`bun run depcheck` 通过（4,901 个模块，0 条违规）。
- **后端全量（SQLite）**：3,322 个用例文件 27,961 例过、1 例红——`rfc363-workspace-content` 的“完整排序分页越过旧显示上限”在四路并行负载（1 分钟负载约 25）下超过自设的 30 秒期限：
  它在真实目录里建 5,004 个条目并完整枚举六次，纯文件系统读写，不引用恢复事件、维护状态或归档；单跑该文件两次 4 例全过（约 5～6 秒）。归为负载性超时，与本 RFC 无关。
- **PostgreSQL**：设计门在两个引擎上跑过 `tests/architecture/` 与 355 个双引擎文件；以 exact SHA 的 CI 为准。

## 7. 实现门记录（2026-12-06）

另起的派生只读 subagent（只审功能）：**通过**，无阻断、无应修。逐条对 `git show HEAD:` 核对：历史读、归档读（500 一块、无 ORDER BY、在 `snapshotRead` 的事务上）、追加（`insertOne`、
根句柄、随后的提交后通知）、收割审计（尽力而为）、维护状态与运行记录 store（除注释与新增的 `createMaintenanceStateStore` 外逐字节相同，`now` 缺省仍取墙钟）都在原来的句柄上；七类恢复
动作、诊断历史、空闲超时、任务归档、事件归档水位、cutover、迁移报告、两种 provider 的准入与 Worker 图无可见变化；每个生产根都交真实 owner、无默认值；平台不取模块；账本恰好少 7 个键，
横向账本与快照清空，负对照各自会红；架构报告只有 `composition-control-flow-task-execution` 两处行号平移、生产文件 +7。SQLite 276 + 352 个文件 6,448 例、SQLite + PostgreSQL 17.12
27 个文件 468 例与守卫 13 例全过；23 种生产突变全部让守卫变红；既有用例是翻译而非削弱。

- **小项（采纳）**：1 `rfc370-task-archive-content` 新加的断言弱于注释——`databaseTransactionIsActive` 在快照回调里对根句柄也为真，把归档读绑到根句柄的突变在两个引擎上都能过 → 改为记下
  协作 `load` 拿到的事务与恢复事件工厂拿到的句柄、断言是同一个对象（PostgreSQL 上能区分）；2 `EventsArchiveState` 导出而无人使用 → 删除，留下的 `EventsArchiveNodeEvents` 补注释。
