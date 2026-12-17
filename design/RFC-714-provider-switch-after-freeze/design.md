# RFC-714 技术设计：提供方切换冻结之后（使命、即时回滚、SQLite 写防线）

路径相对 `packages/backend/src`，另注明的除外。调研：只读 subagent，origin/main `b69c73c8b`，报告与探针补丁存于会话的 scratch（`r714/research.md`、`r714/tools/all-probe-src-v2.patch`），本文只取结论与依据。

## 0. 本次裁定（按用户 2026-12-04 授权）

1. **范围**：P1 切换丢写的第三批、最后一批——A 使命驱动与执行终态观察的中止与持久唤醒，B 切换之后的即时回滚，C SQLite 写防线。交付之后按 §9 核销 RFC-294 §7.1 AC-15（RFC-294 D24）。
2. **A 使命**：
   1. 路由变更之后的续推与执行终态观察经应用工作准入（`work.launch(kind, work, { abortOnClose: true })`，类 `mission-drive` 与 `mission-terminal-observation`）；development-automation 的组合必填 `work`（同 RFC-713）。
   2. `driveMission` 收中止信号，在步与步之间检查（每一步都是已提交的持久决定）；被中止时在结算之前记一条唤醒提示（`mission-driver-interrupted:<missionId>:<revision>`，同“步数耗尽”的路径），返回 `stop: 'aborted'`。
   3. 续推的发起被拒时，在同一个请求里记一条提示（`mission-drive-deferred:<missionId>:<revision>`；请求计在业务排空里，所以落在 `frozen` 之前，同 RFC-713“被拒的发起在请求里结算”）；终态观察被拒时不写，由扫描从 attempt 行重新推出。
   4. 执行终态的等待（`watchTerminal`）作一份准入的工作、带信号（`watch` 已支持 `opts.signal`）：冻结时结束、不回调；被拒时不开始。
   5. **恢复持久唤醒**：会话句柄 `development-wake`（`DAEMON_CADENCE.developmentWakeSweep` = 30 秒，在 `DAEMON_BACKGROUND_JOBS` 声明）：`beforeStart` 跑 `recover()`，之后每拍跑 `sweepWakes()`；扫描另驱动“当前动作的最新 attempt 为 claimed / running 且带执行引用”的使命
      （终态通知丢了也能从持久状态推出：reconcile 经启动器端口读执行状态，终态就收取，仍在跑则不写）；扫描里的 drive 遵守句柄的停止信号（第 2 条）。重开的源与割接后的候选都靠它接着推进。
   6. **单飞**：每个应用、每个使命同一时刻只有一个 drive；推进中又来的调用置“脏”，结束后再补一轮。是组合造的实例，不是模块状态。
3. **B 即时回滚**：
   1. **首写时间界**（platform/persistence，每个 provider 运行时一个）：PostgreSQL 客户端的 `countsAsLiveWrite`（`platform/persistence/postgresqlDatabaseClient.ts:37-43`，托管部署的先例见 `modules/system-operations/composition/crewstationDeployment.ts:131-143`）由它给出——
      会话 `resume` 开头置 serving，之前的写（装配、启动步骤、恢复）一律不计；serving 之后，在“不计入的写”作用域里的写不计。首个计入的写提交之后回调（`markedGenerations.add` 处，`:162`）。SQLite 的时间界恒为“无回滚窗口”。
   2. **不计入的写**（可由源自行重算的派生 / 簿记写；默认计入、显式豁免）：句柄 `beforeStart` 的修复（蒸馏放回 `pending`、洞察 `repairInterrupted`、统计作业释放）、`postReady`（资源复核）、运行观察的投影、提示合并、统计作业与保留期清理、认证的“最近使用”记录（`last_used_at`）。
      作用域是 platform/persistence 的中性函数（与事务帧同一种 `AsyncLocalStorage` 机制，`platform/persistence/databaseTransaction.ts:153`）；写者在自己的模块里声明，bootstrap 包句柄的 `beforeStart` 与 `postReady`。其余一律计入：业务请求（含登录）、MCP、webhook 入站与重放、应用工作、任务执行、
      事件中心、数字员工、已提交事件的消费者、蒸馏与洞察的模型运行、调度、使命。
   3. **维护在回滚窗口开着时推迟**：回滚窗口 = 当前代次是迁入的（指针保留着前一代次）且尚无首写、未 finalize。窗口开着时维护服务不执行任何任务（不写库、不动文件、不记运行），窗口关闭（首写、finalize、回滚）之后按原节拍执行。
      不作豁免的原因：维护会删工作树、备份、插件代次目录并把事件与任务归档成文件（`platform/background/daemonCadence.ts:229-256` 的 14 个整点任务与 30 秒首拍），回滚之后源库还引用它们、或再归档一次。
   4. **待命**：候选 `resume` 成功之后，控制器继续保留冻结的源会话作待命（今天在 `bootstrap/daemonProviderSession.ts:320-329` 关掉），直到时间窗关闭（首写回调）、finalize、回滚（换回，既有路径 `:277-291`）或停机。待命期间源库在 C 的防线下。
   5. **回滚次序与应答**（`modules/system-operations/application/databaseMigrationRunner.ts:810-853`、协调器 `infrastructure/databaseMigrationCoordinator.ts:837-843`）：
      1. 协调器先等同一操作在跑的运行收尾（有界，30 秒）；仍未收尾答 409 `database-migration-operation-busy`。
      2. 资格不合格答 409 `database-migration-rollback-not-eligible`（`details.reason`）。
      3. 没有匹配的待命（例如切换之后守护进程重启过）答 409 `database-migration-rollback-restart-required`（停机后用离线命令回滚，`cli/database.ts`）。以上都在冻结候选之前。
      4. 冻结候选（RFC-713 的有界暂停）：排空 / 暂停超时或恢复中答 503（可重试，候选恢复服务）。
      5. 退役目标（CAS，`platform/persistence/postgresqlLogicalTarget.ts:501-518`）；被拒（有写）则重开候选、答 409 `not-eligible`。
      6. 写回滚回执、恢复指针、记回滚；控制器换回待命、`resume` 源；关闭候选。
   6. 运行器的错误改为领域错误：`not-eligible`、`restart-required`、`busy`、`finalize-not-ready` 答 409；准入的排空 / 暂停超时与恢复中答 503。RFC-662 的错误码普查随改。
4. **C SQLite 写防线**：
   1. SQLite provider 运行时提供写防线（主连接上 `PRAGMA query_only`；PostgreSQL 无，退役代次已由代次围栏拒写）。运行时会话在暂停成功、进入 `frozen` 之后开，`resume` 开头关，关闭时保持开。暂停失败或超时不开（RFC-713 的 `recovering` 不受影响）。
   2. `memory-distill-recover-running` 从关闭参与方（`bootstrap/daemonSession.ts:837-843`）移到蒸馏句柄的 `beforeStart`（同进程洞察 `:783`），在不计入的作用域里。RFC-713 S-1 已让暂停把被停的批次放回 `pending`。
   3. 读事务不改：冻结中能到达源库的读都不开事务（实测控制请求 270 次全 200）。
5. **兼容**：不加清单字段、不改表；回滚回执格式不变。首写标记由更少的写打上，v0.20.1 读到空标记照样允许回滚（丢的只是按定义可重算的写），它自己服务时每条写都打标、更保守。

## 1. 盘点（调研，读码除注明外）

### 1.1 A 使命

- **驱动**：`modules/development-automation/application/missionDriver.ts:77-104`（最多 64 步，步数耗尽记提示）。入口：路由续推 `application/missionOperationHandlers.ts:127-144`（`void automation.drive`；调用点在 launch、answers、confirm-no-change、handoff、
  attach-mr、resume、adopt-MR）；子使命 `composition.ts:293-299`。使命在 epoch-2 库里仍会出现：legacy `launch` 已退役（`:198-204`），adopt-MR（`:631-675`）、重开与子使命仍建使命。
- **终态观察**：`modules/task-execution/application/actionExecutionRunners.ts:113-120` 的 `watchTerminal`（`void env.awaitTerminal(...)`，不带信号）→ `infrastructure/executionWatch.ts:85-138`（默认每秒轮询，读失败吞掉继续）→
  `bootstrap/daemonModules/developmentAutomation.ts:141-160` 的 `onTerminal: void developmentTerminalObserver.agent/script` → `application/executionTerminalObserver.ts:17-41`（先记提示，再 drive）。
- **持久唤醒**：`application/missionWakeSweep.ts:18-35`、`application/missionRecovery.ts:34-73`，组合只暴露 `sweepWakes` / `recover`（`composition.ts:426, 429`），全仓无生产调用方。RFC-395 II-b（`045abf20a`）删了只在 legacy-draining 时运行的
  `sweepWakesWhileDraining` / `recoverWhileDraining` 与 30 秒的 `development-wake` 句柄。提示在 `(mission_id, delivery_key)` 上唯一、幂等（`infrastructure/missionStore.ts:469-483`）；延迟唤醒 `fireWake` 是 CAS（`:600-610`）；
  `settleAttempt` 是无条件 UPDATE（`:737-748`）；reconcile 经启动器端口收取在途 attempt（`application/agentActionOrchestrator.ts:838-856`）。
- **实测**（两个引擎，以 `tests/rfc359-w14-legacy-mission-execution.test.ts` 为模板，冻结按 RFC-712 / 713 用例的方式模拟）：续推 36 条、终态观察 11 / 13 条写落在 `frozen` 之后。

### 1.2 B 即时回滚

- **路径**：路由 `modules/system-operations/inbound/http/databaseMigrationRoutes.ts:146-154` → 协调器 `rollback`（`infrastructure/databaseMigrationCoordinator.ts:837-843`，每次新开目标运行时，`pg_try_advisory_lock`，
  `platform/persistence/postgresqlLogicalTarget.ts:118-126`）→ 运行器 `rollback`（`application/databaseMigrationRunner.ts:810-853`）：资格（`domain/databaseMigration.ts:782-806`）→ 冻结候选 → `retireGenerationIfUnwritten`（`FOR UPDATE`）→
  `restoreSqliteAfterTargetRetired`（`:438-464`：回执、指针、记回滚、`reopenSqlite`）→ 准入的 `reopenSqlite`（`infrastructure/databaseMigrationDaemonAdmission.ts:382-416`）→ 控制器 `switchProviderComposition`。
- **待命**：只保留到候选 `resume` 成功（`bootstrap/daemonProviderSession.ts:320-329`）；之后工厂拒绝重新装配源（`bootstrap/daemonStart.ts:375-380`）。
- **500**：`DatabaseMigrationRunnerError`（`databaseMigrationRunner.ts:86-99`）与 `DatabaseMigrationDaemonAdmissionError`（`databaseMigrationDaemonAdmission.ts:104-116`）都是普通 `Error`，`platform/http/errorResponse.ts:19-55` 答 500。
- **首写标记**：每条写语句之前、同一事务（`postgresqlDatabaseClient.ts:81-99, 136-145`，0 行也打标）；守护进程的 PostgreSQL 客户端不传 `countsAsLiveWrite`（`platform/persistence/databaseProviderRuntime.ts:321-322`）；候选的启动在 `composeDaemonSession` 里（`bootstrap/daemonSession.ts:941`），早于开准入。
  RFC-349 I9 / §11.6 / §12.1 的定义是“第一笔**业务** mutation”。
- **实测**（真实守护进程，PostgreSQL `log_statement='mod'`）：割接后 16 毫秒回滚 500（目标锁）；稍后 500 `reverse-migration-required`，标记早于 `accepting-writes` 459 毫秒，由 `transport-projections` 的 0 行 `DELETE`（`bootstrap/daemonApplication.ts:1053-1058`）打上；
  启动写都不计时 500 `provider-session-source-retired`、之后 503 直到重启；保留待命时 200（空实例多约 41 MB RSS）；候选 resume 失败时 HEAD 卡 503，启动写不计时经既有待命自动退回。空闲候选 resume 之后的写：维护记录 +28 毫秒、蒸馏 / 洞察 / 统计的修复、投影 +145 毫秒之后约每 15 秒、
  不变量扫描 +5 秒、维护首拍 +30 秒；每个已认证请求（间隔 ≥ 1 秒）写一次 `user_sessions.last_used_at`（`modules/identity-access/application/authRuntime.ts:242-273`）。
- **竞争**：计入的写先对代次行 `for share`（`platform/persistence/capabilities.ts:578`），退役取 `FOR UPDATE` 之后读标记；写先提交则退役被拒，否则写以 `PostgresqlGenerationFenceError` 失败——回滚不会丢计入的写。

### 1.3 C SQLite

- `query_only` 下失败：`BEGIN IMMEDIATE` / `EXCLUSIVE`、所有写（含 0 行，代次围栏 `platform/persistence/sqliteGenerationFence.ts:48` 先失败）、`transaction` / `serializable` / `snapshotRead`（SQLite 上都是 `BEGIN IMMEDIATE`，`platform/persistence/databaseTransaction.ts:262-341`）、
  `dbTxSync`、`PRAGMA optimize`、临时表；正常：延迟 `BEGIN` 的读、自动提交读、`wal_checkpoint`、`close()`。先例：统计读 worker（`modules/run-observability/infrastructure/statistics/readWorker/statisticsReadWorker.ts:39-43`）。
- 实测：冻结中控制请求 270 次全 200，复制、校验、备份各用自己的连接；关闭冻结的源（两种原因）唯一的写是 `memory-distill-recover-running`，防线下它让关闭失败；同一参与方让回滚之后退役的 PostgreSQL 候选关不掉。

## 2. 设计

### 2.1 A

- **准入**：`composeDevelopmentAutomation` 与 `composeDevelopmentMissionOperations` 必填 `work`；`fireReconcile(id)` 改为 `launch('mission-drive', (signal) => drive(id, { signal }), { abortOnClose: true })`，未准入时在请求里 `recordWakeHint(mission-drive-deferred…)`；
  bootstrap 的 `onTerminal` 改为 `launch('mission-terminal-observation', …)`，未准入时不写。
- **驱动**：`driveMission(deps, id, { maxSteps?, signal? })`，每步之前看信号；被中止且使命存在时记 `mission-driver-interrupted:<id>:<revision>`（`onConflictDoNothing`，幂等），返回 `{ stop: 'aborted' }`。`MissionDriveOutcome.stop` 加 `'aborted'`。
- **终态等待**：task-execution 的动作执行环境收 `work`，`watchTerminal` 改为 `launch('action-terminal-watch', (signal) => awaitTerminal(ref, pollMs, signal)…, { abortOnClose: true })`；`awaitTerminal` 的端口加可选 `signal` 传给 `watch`；中止结果不回调。
- **扫描句柄**：`createPollingDaemonRuntimeHandleFactory({ id: 'development-wake', intervalMs: DAEMON_CADENCE.developmentWakeSweep, beforeStart: () => automation.recover(), run: (_l, signal) => automation.sweepWakes({ signal }) })`；
  `sweepMissionWakes` 的读加“在途 attempt 的使命”（development-automation infrastructure 的读，经既有 `wakeReaders`）；会话与 `DAEMON_BACKGROUND_JOBS` 登记。
- **单飞**：组合造 `createMissionDriveCoalescer()`（实例），`drive` 经它：同一使命在推进时，新调用置脏并等当前一轮之后的补轮；补轮用最新的信号。

### 2.2 B

- **时间界**（`platform/persistence/liveWriteHorizon.ts`，新）：
  - `createLiveWriteHorizon({ rollbackWindow })`：`countsAsLiveWrite()`（serving 且不在不计入的作用域）、`startServing()`、`rollbackWindowOpen()`、`onWindowClosed(listener)`（关过则立即回调）、`closeWindow(reason)`；
  - `runUncountedWrites(fn)`：不计入的作用域（`AsyncLocalStorage`）。
  - PostgreSQL 运行时：`openClient` 传 `countsAsLiveWrite: horizon.countsAsLiveWrite` 与首写提交回调；窗口初值 = 指针保留着前一代次（`platform/persistence/generationPointerV2.ts:50` 的 `previous`）且标记为空（装配时读一次）。SQLite：恒为关。
- **会话**：`resume` 开头 `horizon.startServing()`（在任何句柄启动之前）；bootstrap 用 `runUncountedWrites` 包各句柄的 `beforeStart` 与 `postReady`。
- **写者声明**：run-observability 的投影排空、提示合并、统计作业、保留期清理与回填在各自的组合或基础设施里以 `runUncountedWrites` 包住写；identity-access 的 touch 同样。
- **维护**：维护服务（`platform/background/maintenanceService.ts`）收一个推迟判据（bootstrap 给 `() => horizon.rollbackWindowOpen()`）；为真时任务的这一拍跳过（不记运行、不写、不动文件）。
- **待命**：控制器 `resumeBackgroundWriters` 之后不再关待命；在时间界的 `onWindowClosed`、`finalize` 提交、`stop()` 时关（关闭原因 `provider-switch`，不写）；回滚走既有的换回路径。
- **回滚**：协调器 `rollback` 先等 `activeRuns` 里同一操作（有界）；运行器按 §0 第 3.5 条的次序，待命的检查经准入的新方法（`rollbackSourceAvailable({ operationId, sourceGenerationId })`）在冻结之前；退役被拒时重开候选准入（既有）。
- **错误**：`DatabaseMigrationRunnerError` 的可预期码与准入的排空 / 暂停 / 恢复码在 system-operations application 层转为 `ConflictError` / 503 的领域错误（`platform/errors/domainErrors.ts`），细节带原因与在途；RFC-662 的普查预言随改；前端设置页的回滚原因与错误文案两种语言补齐（复用 `ErrorBanner`）。

### 2.3 C

- **防线**：provider 运行时载荷加可选的 `writeFence: { engage(): void; release(): void }`（SQLite：主连接 `PRAGMA query_only = ON / OFF`）；`createDaemonProviderRuntimeSession` 的输入加 `writeFence`，`pause` 成功后 `engage`，`resume` 开头 `release`，`close` 不动。
- **蒸馏**：删关闭参与方 `memory-distill-recover-running`，蒸馏句柄 `beforeStart: () => runUncountedWrites(() => runtime.memory.distillWorker.recoverRunning())`。

## 3. 测试策略

- **A（两个引擎，语句记录器）**：在跑的续推与终态观察在 `frozen` 之后 0 写；被中止的续推在排空内记提示，被拒的续推在请求内记提示，被拒的终态观察不写；终态等待随准入关闭结束、之后不再轮询；扫描句柄 `beforeStart` 与每拍：重开之后（另一个应用上同样）每个被打断的使命恰好推进一次（计 reconcile 与 attempt 结算），
  重复唤醒不重复推进（单飞），在途执行仍在跑时 0 写；到期的延迟唤醒与 webhook 提示被消费（既有缺口的回归）。模板 `tests/rfc359-w14-legacy-mission-execution.test.ts`、`tests/rfc713-provider-switch-request-work.test.ts`。
- **B（PostgreSQL 门控与真实守护进程）**：真实启动步骤跑完、句柄启动、`postReady`、投影 / 统计 / touch 各跑一遍之后标记仍空；业务写之后非空；维护在窗口开着时 0 任务、0 写、0 文件改动，窗口关闭后执行；真实守护进程（`tests/daemon-start.test.ts` 的 spawn 助手）：切换后立即回滚 200、
  空闲 35 秒后回滚 200（SQLite 服务、数据仍在），业务写之后回滚 409 `not-eligible`，重启之后回滚 409 `restart-required` 且目标未退役、指针未动，运行尾巴未完时回滚等它；AC-15 三格（目标未写自动退回、已写保留目标并标记、退役结果未知不回源）；
  运行器、会话控制器、协调器的单元用例（`tests/rfc349-database-migration-runner.test.ts`、`tests/rfc349-daemon-provider-session.test.ts`、协调器集成用例）：次序（不可行在不可逆步骤之前）、待命寿命（首写回调、finalize、停机）、错误映射。
- **C（SQLite）**：`frozen` 之后写抛 `SQLITE_READONLY`、读与控制请求正常；`resume` 之后写正常（重开、取消、回滚到待命）；关闭冻结或退役的源 0 写、不报错（两种关闭原因）；真实切换里不出现 `SQLITE_READONLY`；冻结之后的一条孤写大声失败、切换完成、不出现 `sqlite-source-mutated`。
- **守卫**（扩 `tests/rfc712-application-work-guard.test.ts` 或新守卫，登记 guard-manifest）：development-automation 与 task-execution 不再有 `void automation.drive` / `void developmentTerminalObserver` / 不带信号的 `awaitTerminal`；`runUncountedWrites` 只出现在登记的写者里（清单锁住，新增要改清单）；
  `memory-distill-recover-running` 不再是关闭参与方。
- **要抓的变异**（设计门与实现门核对）：A——续推或观察退回 `void`、`driveMission` 无视信号、中止不记提示、扫描句柄未注册或无 `beforeStart`、漏掉在途 attempt 的读、去掉单飞、`watchTerminal` 不传信号；B——serving 从不置或置得过早、不计入的作用域包住业务写、
  恢复“resume 即关待命”、不可逆步骤先于可行性判定、错误映射退回 500、回滚不等在途运行、维护不推迟；C——防线不开、`resume` 不关、暂停开始时就开、蒸馏恢复仍在关闭时。
- **夹具与账本**：`work` 必填让使命与动作执行的夹具随改；RFC-662 的普查、RFC-629 未看管的 `void` 账本（续推与观察各 −1）、guard-manifest 与共享池、受影响的源码锁随改。

## 4. RFC-294 演进

- A：development-automation 的 application（驱动收信号、提示、扫描的读）、infrastructure（在途 attempt 的读）、composition（`work` 必填、单飞实例）；task-execution 的 application 与 ports（终态等待收 `work` 与信号）；bootstrap 的 `daemonModules/developmentAutomation.ts`、`daemonSession.ts`、句柄声明。
- B：platform/persistence（时间界与不计入的作用域，中性）；system-operations 的 application（运行器次序、领域错误）、infrastructure（协调器等运行、准入的待命检查）；bootstrap（控制器的待命寿命、会话的 serving、维护的推迟判据）；各写者模块在自己的组合或基础设施里声明不计入的写，只依赖 platform。
- C：platform/persistence（SQLite 写防线）；bootstrap（会话开关、蒸馏恢复挪到 `beforeStart`）。
- 不新增跨 context 内部 import、不新增 facade；没有需要呈用户确认的偏离。不计入的写清单是正确性的取舍（§0 第 3.2 条），由守卫锁住、逐项有用例。

## 5. 偏离与余项

- 重启之后没有待命，回滚答 409 `restart-required`、用离线命令（§3 非目标）；在进程内重新装配源会话要在恢复指针之前解析源运行时并先跑一遍源的启动，留作后继（若有需要）。
- 回滚请求自身让控制器的静默等待白等约 2 秒（`bootstrap/daemonProviderBootstrap.ts:101`）——功能正确，留作余项。
- 待命让空实例多约 41 MB RSS，大库的源连接页缓存最多 128 MiB（推断），直到时间窗关闭。
- 维护推迟期间（只在迁入的代次尚无业务写时）过期数据不清理；窗口关闭之后的下一拍补上。
- epoch 1 → 2 切换的回滚时间窗推断同样被启动写关上（SQLite 代次围栏对每条写打标），未实测、不在本 RFC，记入 backlog。
