# RFC-714 技术设计：提供方切换冻结之后（使命、即时回滚、SQLite 写防线）

路径相对 `packages/backend/src`，另注明的除外。调研：只读 subagent，origin/main `b69c73c8b`，报告与探针补丁存于会话的 scratch（`r714/research.md`、`r714/tools/all-probe-src-v2.patch`），本文只取结论与依据。
设计门（§6）在 `a1ad4c515` 上整批模拟，4 条阻塞与 7 条应改已并入下文（标“设计门”）。

## 0. 本次裁定（按用户 2026-12-04 授权）

1. **范围**：P1 切换丢写的第三批、最后一批——A 使命驱动与执行终态观察的中止与持久唤醒，B 切换之后的即时回滚，C SQLite 写防线。交付之后按 §9 核销 RFC-294 §7.1 AC-15（RFC-294 D24）。
2. **A 使命**：
   1. 每一次 drive 都经应用工作准入（`work.launch(kind, work, { abortOnClose: true })`）：路由变更之后的续推与执行终态观察（类 `mission-drive`、`mission-terminal-observation`），以及唤醒扫描与恢复的 drive（第 5 条；设计门 N4：否则排在扫描之后的续推会让排空等扫描自然结束）。
      使命操作与动作执行环境必填 `work`（`composeDevelopmentAutomation` 本身不需要，设计门 N5）。
   2. `driveMission` 收中止信号，在步与步之间检查（每一步都是已提交的持久决定）；被中止时在结算之前记一条唤醒提示（`mission-driver-interrupted:<missionId>:<revision>`，同“步数耗尽”的路径），返回 `stop: 'aborted'`。
   3. 续推的发起被拒时，在同一个请求里记一条提示（`mission-drive-deferred:<missionId>:<revision>`；请求计在业务排空里，所以落在 `frozen` 之前，同 RFC-713“被拒的发起在请求里结算”）；终态观察被拒或被中止时不写，attempt 留在 claimed / running，由扫描重新推出。
   4. 执行终态的等待（`watchTerminal`）作一份准入的工作、带信号（`watch` 已支持 `opts.signal`）：冻结时结束、不回调；被拒时不开始。
   5. **恢复持久唤醒**：会话句柄 `development-wake`（`DAEMON_CADENCE.developmentWakeSweep` = 30 秒，在 `DAEMON_BACKGROUND_JOBS` 声明），每拍的工作经准入（被拒则这一拍跳过）：第一拍先 `recover()`（设计门 S6：放进 `beforeStart` 会让启动、候选的 `resume`
      与失败冻结后的重开都等全部恢复——它会物化需求、启动任务），之后每拍 `sweepWakes()`。扫描另读“当前动作的最新 attempt（按 `(rerun_seq, attempt_seq)`）为 claimed / running 且带执行引用”的使命，先经启动器端口**只读**地探执行状态，
      **只在执行已不在跑时**才推进（设计门 B1：仍在跑时推进会每拍新写一份事实快照、一条决定并抬 revision——reconcile 的 `still-running` 会落到事实组装，`application/missionReconciler.ts:646`，新决定带着上一拍抬过的 revision，永不去重，`:992`）。
      重开的源与割接后的候选都靠它接着推进；它同时修好定时到期的延迟唤醒与 webhook 提示无人消费的既有缺口。
   6. **单飞**：每个应用、每个使命同一时刻只有一个 drive（续推、观察、扫描、恢复、子使命都经它）；推进中又来的调用加入一次补轮，补轮用最后一个调用者的选项与信号；失败只属于它自己那一轮。是组合造的实例，不是模块状态。
3. **B 即时回滚**：
   1. **首写时间界**（platform/persistence，每个 provider 运行时一个）：PostgreSQL 客户端的 `countsAsLiveWrite`（`platform/persistence/postgresqlDatabaseClient.ts:37-43`）由它给出——会话 `resume` 开头置 serving，之前的写（装配、启动步骤、恢复）一律不计；
      serving 之后，在“不计入的写”作用域里的写不计。首个计入的写提交之后客户端回调一次（`onFirstLiveWriteCommitted`），时间界关窗。SQLite 与从未迁入的代次的时间界恒为关。托管部署保留它自己的写窗口屏障（`modules/system-operations/composition/crewstationDeployment.ts:131-143`）。
   2. **不计入的写**（可由源自行重算的派生 / 簿记写；默认计入、**逐个写者声明**）：蒸馏与进程洞察句柄的 `beforeStart` 修复、`postReady`（资源复核）、运行观察的各作业（投影、提示合并、统计作业、保留期清理、回填——在组合里包住各作业的 `start`）、认证的“最近使用”记录（`last_used_at`，只供显示）。
      作用域是 platform/persistence 的中性函数 `runUncountedWrites`（`AsyncLocalStorage`，与事务帧同一机制，`platform/persistence/databaseTransaction.ts:153`；设计门实测 Bun 1.4.3 经 `await`、`setTimeout` / `setInterval` 每一拍、微任务、`nextTick`、`setImmediate` 都传播，`run` 之后恢复调用方的帧）。
      不泛化地包句柄的 `beforeStart`（设计门 S1：`development-wake` 的恢复会启动任务，必须计入）。登录、业务请求、MCP、webhook 入站与重放、应用工作、任务执行、事件中心、数字员工、已提交事件的消费者、蒸馏与洞察的模型运行、调度、使命一律计入。
   3. **回滚窗口与维护推迟**：窗口开着 = 当前 PostgreSQL 代次由一次迁移操作迁入（指针记着操作、代次 id 为该操作的目标代次，保留的前一指针文件 `.<op>-previous-pointer.json` 在，`platform/persistence/generationPointerV2.ts:156`）、首写标记为空、目标的迁移阶段未 `finalized`。
      `primeRollbackWindow()` 在 `composeDaemonSession` 里、任何启动步骤之前读一次（设计门 B2：`refreshPointer` 总写 `previous: null`，`modules/system-operations/application/databaseMigrationRunner.ts:422`，不能按指针的 `previous` 判）。
      窗口开着时**整个维护服务推迟启动**（设计门 S3：worker 会自己认领复制过来的 `pending` / `deferred` 维护行，`platform/background/maintenanceWorkerRuntime.ts:505`，它的 PostgreSQL 客户端每条写都计，`bootstrap/maintenanceWorkerGraph.ts:174`）：窗口因首写或 finalize 关闭时启动，开机的各拍（含 30 秒首拍）从那时算起；
      因回滚关闭时不启动（候选随即关闭）；推迟期间状态显示 `stopped`。不作豁免的原因：维护会删工作树、备份、插件代次目录并把事件与任务归档成文件（`platform/background/daemonCadence.ts:229-256`），回滚之后源库还引用它们、或再归档一次。
   4. **待命**：候选 `resume` 成功之后，控制器继续保留冻结的源会话作待命（今天在 `bootstrap/daemonProviderSession.ts:320-329` 关掉），直到时间窗关闭（首写回调）、finalize、回滚（换回，既有路径 `:277-291`）或停机。待命期间源库在 C 的防线下。
   5. **回滚次序与应答**（`modules/system-operations/application/databaseMigrationRunner.ts:810-853`、协调器 `infrastructure/databaseMigrationCoordinator.ts:837-843`）：
      1. **等运行收尾**：协调器每个 provider 会话一个（`databaseMigrationCoordinator.ts:162` 的注释），割接之后回滚由候选的协调器服务、运行却在源的协调器里——所以等的是目标的 advisory 锁本身（`postgresql-target-lock-held` 有界重试 30 秒，另加同一实例在跑的运行；设计门 B4）；
         仍拿不到答 409 `database-migration-operation-busy`。finalize 同样等（设计门 N1）。
      2. 资格不合格答 409 `database-migration-rollback-not-eligible`（`details.reason`）。
      3. 没有可用的源会话——待命，或源仍是当前会话（退役结果未知之后的手动回滚，设计门 S5）——答 409 `database-migration-rollback-restart-required`，说明停机后执行 `agent-workflow db migration rollback <operationId>`（设计门 N6）。以上都在冻结候选之前。
      4. 冻结候选（RFC-713 的有界暂停）：排空 / 暂停超时或恢复中答 503（可重试，候选恢复服务）。
      5. 退役目标（CAS，`platform/persistence/postgresqlLogicalTarget.ts:501-518`）；被拒（有写）则重开候选、答 409 `not-eligible`。
      6. 写回滚回执、恢复指针、记回滚；控制器换回待命、`resume` 源；关闭候选。
   6. **错误**：运行器的可预期码转为领域错误——`not-eligible`、`restart-required`、`busy`、`finalize-not-ready` 答 409（`conflict`），准入的排空 / 暂停超时与恢复中答 503（`unavailable`），细节带原因与在途；迁移操作的 `publicErrors` 加 `unavailable`
      （设计门 S2：否则 503 被操作合同改成 500，`modules/system-operations/application/operationDescriptors.ts:306`、`platform/operations/invoke.ts:101`）。RFC-662 的错误码普查只比对 HEAD 冻结的码，不随改（设计门 S7）。
4. **C SQLite 写防线**：
   1. SQLite provider 运行时提供写防线（主连接上 `PRAGMA query_only`；PostgreSQL 无，退役代次已由代次围栏拒写）。运行时会话在暂停成功、进入 `frozen` 之后开，`resume` 开头关（`resume` 失败退回 `frozen` 时重开），关闭时保持开。暂停失败或超时不开（RFC-713 的 `recovering` 不受影响）。
   2. 关闭冻结的源 0 写：`memory-distill-recover-running` 从关闭参与方（`bootstrap/daemonSession.ts:837-843`）移到蒸馏句柄的 `beforeStart`（同进程洞察 `:783`，在不计入的作用域里；RFC-713 S-1 已让暂停把被停的批次放回 `pending`）；
      MCP 运行时测试服务已暂停时，关闭不再重新排空轮次（设计门 B3：`modules/resource-catalog/application/mcps/runtimeDiagnostics.ts:172` 的 `shutdown()` 重排空，排空是写事务，`infrastructure/mcpRuntimeTestPersistence.ts:374`，空事务也是 `BEGIN IMMEDIATE`，防线下关闭失败）。
   3. 读事务不改：冻结中能到达源库的读都不开事务（实测控制请求 270 次全 200）。
5. **兼容**：不加清单字段、不改表；回滚回执格式不变。首写标记由更少的写打上，v0.20.1 读到空标记照样允许回滚（丢的只是按定义可重算的写），它自己服务时每条写都打标、更保守。

## 1. 盘点（调研与设计门，读码除注明外）

### 1.1 A 使命

- **驱动**：`modules/development-automation/application/missionDriver.ts:77-104`（最多 64 步，步数耗尽记提示）。入口：路由续推 `application/missionOperationHandlers.ts:127-144`（`void automation.drive`；调用点在 launch、answers、confirm-no-change、handoff、
  attach-mr、resume、adopt-MR）；子使命 `composition.ts:293-299`。使命在 epoch-2 库里仍会出现：legacy `launch` 已退役（`:198-204`），adopt-MR（`:631-675`）、重开与子使命仍建使命。
- **终态观察**：`modules/task-execution/application/actionExecutionRunners.ts:113-120` 的 `watchTerminal`（`void env.awaitTerminal(...)`，不带信号）→ `infrastructure/executionWatch.ts:85-138`（默认每秒轮询，读失败吞掉继续）→
  `bootstrap/daemonModules/developmentAutomation.ts:141-160` 的 `onTerminal: void developmentTerminalObserver.agent/script` → `application/executionTerminalObserver.ts:17-41`（先记提示，再 drive）。
- **持久唤醒**：`application/missionWakeSweep.ts:18-35`、`application/missionRecovery.ts:34-73`，组合只暴露 `sweepWakes` / `recover`（`composition.ts:426, 429`），全仓无生产调用方。RFC-395 II-b（`045abf20a`）删了只在 legacy-draining 时运行的
  `sweepWakesWhileDraining` / `recoverWhileDraining` 与 30 秒的 `development-wake` 句柄。提示在 `(mission_id, delivery_key)` 上唯一、幂等（`infrastructure/missionStore.ts:469-483`）；延迟唤醒 `fireWake` 是 CAS（`:600-610`）；
  `settleAttempt` 是无条件 UPDATE（`:737-748`）；reconcile 经启动器端口收取在途 attempt（`application/agentActionOrchestrator.ts:838-856`），仍在跑时落到事实组装并写快照与决定（`application/missionReconciler.ts:646`、`:992`，设计门 B1）。
- **实测**（两个引擎，以 `tests/rfc359-w14-legacy-mission-execution.test.ts` 为模板，冻结按 RFC-712 / 713 用例的方式模拟）：续推 36 条、终态观察 11 / 13 条写落在 `frozen` 之后。

### 1.2 B 即时回滚

- **路径**：路由 `modules/system-operations/inbound/http/databaseMigrationRoutes.ts:146-154` → 协调器 `rollback`（`infrastructure/databaseMigrationCoordinator.ts:837-843`，每次新开目标运行时，`pg_try_advisory_lock`，
  `platform/persistence/postgresqlLogicalTarget.ts:118-126`）→ 运行器 `rollback`（`application/databaseMigrationRunner.ts:810-853`）：资格（`domain/databaseMigration.ts:782-806`）→ 冻结候选 → `retireGenerationIfUnwritten`（`FOR UPDATE`）→
  `restoreSqliteAfterTargetRetired`（`:438-464`：回执、指针、记回滚、`reopenSqlite`）→ 准入的 `reopenSqlite`（`infrastructure/databaseMigrationDaemonAdmission.ts:382-416`）→ 控制器 `switchProviderComposition`。协调器每个 provider 会话一个（`bootstrap/daemonSession.ts:235`），
  在跑的运行按实例记（`databaseMigrationCoordinator.ts:288`）。
- **待命**：只保留到候选 `resume` 成功（`bootstrap/daemonProviderSession.ts:320-329`）；之后工厂拒绝重新装配源（`bootstrap/daemonStart.ts:375-380`）。
- **500**：`DatabaseMigrationRunnerError`（`databaseMigrationRunner.ts:86-99`）与 `DatabaseMigrationDaemonAdmissionError`（`databaseMigrationDaemonAdmission.ts:104-116`）都是普通 `Error`，`platform/http/errorResponse.ts:19-55` 答 500。
- **首写标记**：每条写语句之前、同一事务（`postgresqlDatabaseClient.ts:81-99, 136-145`，0 行也打标）；守护进程的 PostgreSQL 客户端不传 `countsAsLiveWrite`（`platform/persistence/databaseProviderRuntime.ts:321-322`）；候选的启动在 `composeDaemonSession` 里（`bootstrap/daemonSession.ts:941`），早于开准入。
  维护准入的 PostgreSQL 存储用会话自己的计入客户端（`bootstrap/daemonSessionAdapters.ts:149`）。RFC-349 I9 / §11.6 / §12.1 的定义是“第一笔**业务** mutation”。
- **实测**（真实守护进程，PostgreSQL `log_statement='mod'`）：割接后 16 毫秒回滚 500（目标锁）；稍后 500 `reverse-migration-required`，标记早于 `accepting-writes` 459 毫秒，由 `transport-projections` 的 0 行 `DELETE`（`bootstrap/daemonApplication.ts:1053-1058`）打上；
  启动写都不计时 500 `provider-session-source-retired`、之后 503 直到重启；保留待命时 200（空实例多约 41 MB RSS）；候选 resume 失败时 HEAD 卡 503，启动写不计时经既有待命自动退回。
  空闲候选 resume 之后 131 秒（设置页每 2 秒轮询；设计门）：`memory_distill_jobs` 1、`observation_insight_analyses` 1、`observation_statistic_jobs` 4、`observation_projection_state` 11、`user_sessions.last_used_at` 62——都不该计；登录（`insertLoginSession`）计。
- **竞争**：计入的写先对代次行 `for share`（`platform/persistence/capabilities.ts:578`），退役取 `FOR UPDATE` 之后读标记；写先提交则退役被拒，否则写以 `PostgresqlGenerationFenceError` 失败——回滚不会丢计入的写。

### 1.3 C SQLite

- `query_only` 下失败：`BEGIN IMMEDIATE` / `EXCLUSIVE`、所有写（含 0 行，代次围栏 `platform/persistence/sqliteGenerationFence.ts:48` 先失败）、`transaction` / `serializable` / `snapshotRead`（SQLite 上都是 `BEGIN IMMEDIATE`，`platform/persistence/databaseTransaction.ts:262-341`）、
  `dbTxSync`、`PRAGMA optimize`、临时表；正常：延迟 `BEGIN` 的读、自动提交读、`wal_checkpoint`、`close()`。先例：统计读 worker（`modules/run-observability/infrastructure/statistics/readWorker/statisticsReadWorker.ts:39-43`）。
- 实测：冻结中控制请求 270 次全 200，复制、校验、备份各用自己的连接；关闭冻结的源有两处写事务——`memory-distill-recover-running` 的 UPDATE 与 MCP 运行时测试服务关闭时的重排空（设计门 B3：调研的语句记录只记增删改，空的写事务看不见）。

## 2. 设计

### 2.1 A

- **准入**：使命操作（`composeDevelopmentMissionOperations`）与动作执行环境（`composeAgentActionExecution` / `composeScriptActionExecution` 经 `hostTasks` 收 `work`）必填 `work`；`fireReconcile(id)` 改为 `launch('mission-drive', (signal) => drive(id, { signal }), { abortOnClose: true })`，
  未准入时在请求里 `recordWakeHint(mission-drive-deferred…)`；bootstrap 的 `onTerminal` 改为 `launch('mission-terminal-observation', …)`，未准入时不写。
- **驱动**：`driveMission(deps, id, { maxSteps?, signal? })`，每步之前看信号；被中止且使命存在时记 `mission-driver-interrupted:<id>:<revision>`（`onConflictDoNothing`，幂等），返回 `{ stop: 'aborted' }`。`MissionDriveOutcome.stop` 加 `'aborted'`。
- **终态等待**：`watchTerminal` 改为 `launch('action-terminal-watch', (signal) => awaitTerminal(ref, pollMs, signal)…, { abortOnClose: true })`；`awaitTerminal` 的端口加可选 `signal` 传给 `watch`；中止结果不回调。
- **扫描句柄**：`createPollingDaemonRuntimeHandleFactory({ id: 'development-wake', intervalMs: DAEMON_CADENCE.developmentWakeSweep, run })`，`run` 在准入里执行（被拒则跳过、第一拍的恢复留到下一拍）：第一拍 `recover({ signal })`，之后 `sweepWakes({ signal })`；
  在途 attempt 的读在 development-automation infrastructure（`reconcilerReaders.ts`，返回 `{ missionId, executionRef }`），扫描对每个先 `agentLauncher.fetchOutcome(ref)`、执行仍 `pending` 则跳过；会话与 `DAEMON_BACKGROUND_JOBS` 登记。
- **单飞**：组合造 `createMissionDriveCoalescer(drive)`（实例），所有 drive 经它。

### 2.2 B

- **时间界**（`platform/persistence/liveWriteHorizon.ts`，新）：`createLiveWriteHorizon({ rollbackWindow })` → `countsAsLiveWrite()`（serving 且不在不计入的作用域）、`startServing()`、`rollbackWindowOpen()`、`onWindowClosed(listener)`（关过则立即回调）、
  `closeWindow(reason)`（`first-live-write` / `finalized` / `rolled-back` / `stopped`，第一个原因为准）、`firstLiveWriteCommitted()`；`closedLiveWriteHorizon()`；`runUncountedWrites(fn)`。
- **运行时**：`databaseProviderRuntime.ts` 给每个运行时一个时间界与 `primeRollbackWindow()`（PostgreSQL 读指针、保留文件、标记与目标的迁移阶段；SQLite 空操作）；守护进程的 PostgreSQL 客户端传 `countsAsLiveWrite` 与 `onFirstLiveWriteCommitted`；托管部署覆盖 `openClient`、保留它的屏障。
- **会话**：`composeDaemonSession` 在启动步骤之前 `await provider.primeRollbackWindow()`；`resume` 开头 `startServing()`（任何句柄启动之前）；蒸馏、进程洞察的 `beforeStart` 与 `postReady` 在 `runUncountedWrites` 里。
- **写者声明**：run-observability 的组合包住各作业的 `start`；identity-access 的 touch 在自己的基础设施里包住；守卫锁住 `runUncountedWrites` 的调用点清单。
- **维护**：维护服务收推迟判据与关窗事件：窗口开着时 `start()` 等窗口以首写或 finalize 关闭再启动；以回滚关闭时不启动；会话暂停时关窗则在 `resume` 时启动；`status()` 推迟期间为 `stopped`。
- **待命**：控制器 `resumeBackgroundWriters` 之后不再关待命；在 `onWindowClosed`、finalize（协调器的 `onFinalized`）、`stop()` 时关（关闭原因 `provider-switch`，不写、被看管）；回滚走既有的换回路径。
- **回滚**：协调器 `rollback` / `finalize` 先等同一实例在跑的运行，并对目标锁被占有界重试（`DATABASE_MIGRATION_ROLLBACK_RUN_WAIT_MS` = 30 秒）；运行器按 §0 第 3.5 条的次序，源会话的检查经准入端口的可选方法 `rollbackSourceAvailable`（缺省 = 离线准入，恒可用）在冻结之前；
  退役被拒时重开候选准入（既有）。
- **错误**：system-operations application 层的 `rethrowExpectedRefusal` 把运行器与准入的可预期码转为 `ConflictError` / 503 的领域错误（细节见 §0 第 3.6 条）；前端设置页：回滚窗口的提示（可回滚且 `accepting-writes` 时显示；说明第一笔业务写——含重新登录——之后不能即时回滚，
  重启过需停机用离线命令，设计门 N2）、7 种拒绝的文案、3 个新的在途工作类，两种语言；被拒之后重读状态（`onSettled: refresh`）。

### 2.3 C

- **防线**：provider 运行时载荷加 `writeFence: DatabaseWriteFence`（`engage` / `release` / `engaged`；SQLite：主连接 `PRAGMA query_only = ON / OFF`；PostgreSQL：空实现）；`createDaemonProviderRuntimeSession` 的输入加 `writeFence`，`pause` 成功后 `engage`，`resume` 开头 `release`（失败退回 `frozen` 时重开），`close` 不动。
- **关闭 0 写**：删关闭参与方 `memory-distill-recover-running`，蒸馏句柄 `beforeStart: () => runUncountedWrites(() => runtime.memory.distillWorker.recoverRunning())`；MCP 运行时测试服务 `shutdown()` 在已暂停时不重排空。

## 3. 测试策略

- **A（两个引擎，语句记录器）**：在跑的续推与终态观察在 `frozen` 之后 0 写；被中止的续推在排空内记提示，被拒的续推在请求内记提示，被拒的终态观察不写；终态等待随准入关闭结束、之后不再轮询；扫描：重开之后（另一个应用上同样）每个被打断的使命恰好推进一次（计任务、attempt 与结算），
  三拍扫描在途执行仍在跑的使命 0 写；单飞（并发的三路 drive 只推进一次）；到期的延迟唤醒与 webhook 提示被消费（既有缺口的回归）；扫描与恢复的 drive 在冻结时被中止。新文件 `tests/rfc714-mission-drive-freeze.test.ts`、`tests/rfc714-mission-drive-coalescer.test.ts`。
- **B**：时间界单元（`tests/rfc714-live-write-horizon.test.ts`）；PostgreSQL 门控（`tests/rfc714-live-write-horizon.integration.test.ts`，迁移层——推送 CI 只跑 SQLite，设计门 S4）：真实启动步骤、句柄启动、`postReady`、投影 / 统计 / touch 之后标记仍空，业务写之后非空并关窗，
  `primeRollbackWindow` 认标记与 finalized；待命、维护推迟、回滚次序与错误映射（`tests/rfc714-rollback-standby.test.ts`，含真实 SQLite 防线）；运行器的次序（不可行在不可逆步骤之前）、协调器等目标锁（集成用例，另一会话持锁 800 毫秒）；
  **真实守护进程**（PostgreSQL 门控、迁移层；从源码启动，`tests/daemon-start.test.ts` 的 spawn 助手）：切换后立即回滚 200、空闲 35 秒（设置页轮询）后回滚 200、SQLite 服务且数据仍在，业务写之后回滚 409 `not-eligible`，重启之后回滚 409 `restart-required` 且目标未退役、指针未动。
  AC-15 三格以控制器与运行器的用例锁住。
- **C（SQLite）**：`frozen` 之后写抛 `SQLITE_READONLY`、读与控制请求正常；`resume` 之后写正常（重开、取消、回滚到待命）；关闭冻结或退役的源 0 写、不报错（两种关闭原因；`tests/rfc238-mcp-runtime-test-service.test.ts` 加“暂停的服务停止时不写”）；冻结之后的一条孤写大声失败。
- **守卫**（`tests/rfc714-provider-switch-after-freeze-guard.test.ts`，登记 guard-manifest）：使命的 drive 与终态等待只经准入、带信号；`development-wake` 句柄已登记、恢复不在不计入的作用域；`runUncountedWrites` 的调用点清单；会话在启动步骤之前 prime、`resume` 开头 serving；
  防线在暂停成功之后开；`memory-distill-recover-running` 不再是关闭参与方。
- **要抓的变异**：设计门 36 个，修补后全被抓（§6）；实现门复核。
- **夹具与账本**（设计门 S7）：`work` 必填让使命与动作执行的夹具随改；RFC-497 的使命组合形状、RFC-371 v2 的观察导入允许清单、RFC-629 未看管的 `void` 账本（新的待命关闭要被看管）、RFC-317 新守卫的语料下限、RFC-713 守卫计数、RFC-379 的作业清单、RFC-284 的节拍锁、
  `rfc359-t3` 与 `rfc359-w3-t14` 的锁、guard-manifest 与共享池、RFC-627 的分层（PostgreSQL 门控的文件进迁移层）。

## 4. RFC-294 演进

- A：development-automation 的 application（驱动收信号、提示、扫描的只读探查）、infrastructure（在途 attempt 的读）、composition（单飞实例）；task-execution 的 application 与 ports（终态等待收 `work` 与信号）；bootstrap 的 `daemonModules/developmentAutomation.ts`、`daemonSession.ts`、句柄声明。
- B：platform/persistence（时间界、不计入的作用域与 prime，中性）、platform/background（维护服务的推迟）；system-operations 的 application（运行器次序、领域错误）、infrastructure（协调器等锁、准入的源会话检查）；bootstrap（控制器的待命寿命、会话的 serving 与 prime）；
  run-observability 与 identity-access 在自己的组合或基础设施里声明不计入的写，只依赖 platform。
- C：platform/persistence（SQLite 写防线）；resource-catalog（暂停的服务关闭不重排空）；bootstrap（会话开关、蒸馏恢复挪到 `beforeStart`）。
- 不新增跨 context 内部 import、不新增 facade；没有需要呈用户确认的偏离。不计入的写清单是正确性的取舍（§0 第 3.2 条），由守卫锁住、逐项有用例。

## 5. 偏离与余项

- 重启之后没有待命，回滚答 409 `restart-required`、用离线命令；状态里的资格仍显示可回滚（它是持久的判定，设计门 N3），设置页的提示说明这一点。在进程内重新装配源会话要在恢复指针之前解析源运行时并先跑一遍源的启动，留作后继（若有需要）。
- 回滚请求自身让控制器的静默等待白等约 2 秒（`bootstrap/daemonProviderBootstrap.ts:101`；实测 2.08～2.37 秒）——功能正确，留作余项。
- 待命让空实例多约 41 MB RSS，大库的源连接页缓存最多 128 MiB（推断），直到时间窗关闭。
- 维护推迟期间（只在迁入的代次尚无业务写时）过期数据不清理；窗口关闭之后开始按节拍执行。
- epoch 1 → 2 切换的回滚时间窗推断同样被启动写关上（SQLite 代次围栏对每条写打标），未实测、不在本 RFC，记入 backlog。

## 6. 设计门（2026-12-16；派生只读 subagent，只审功能；在 `a1ad4c515` 上整批模拟，68 个文件）

- **结论**：阻塞——4 条，模拟里各有小修补、已核实；修补之后两个引擎与真实守护进程上每条验收标准都满足。另 7 条应改、7 条细项。均已并入上文。
  - **B1 扫描不是只读的**：照字面推进在途 attempt 的使命，三拍里每拍写事实快照、决定并抬 revision（两个引擎、真实启动器，子进程挡住）→ 扫描先只读地探执行状态，只在不再 `pending` 时推进（0 写）。
  - **B2 回滚窗口不能按指针的 `previous` 判**：`refreshPointer` 总写 `null`；照字面窗口永不打开、维护不推迟，它的维护记录在 resume 后约 28 毫秒打标，空闲回滚答 409 → 按操作、目标代次 id、保留文件、标记与阶段判，启动步骤之前 prime。
  - **B3 关闭冻结的源不是 0 写**：MCP 运行时测试服务关闭时重排空（写事务，防线下 `BEGIN IMMEDIATE` 被拒）；真实守护进程停机报错，关窗时的关闭静默失败、源连接留着 → 已暂停时不重排空。
  - **B4 回滚的有界等待看不见运行**：协调器每会话一个，割接之后运行在源的协调器里；照字面答 409 busy 而不是等 → 等目标锁本身（有界重试）；真实守护进程上 `accepting-writes` 一出现就回滚，2.37 秒得 200。
  - **应改**：S1 不泛化包 `beforeStart`；S2 `publicErrors` 加 `unavailable`；S3 推迟整个维护服务（含 worker）；S4 PostgreSQL 的时间界用例进迁移层；S5 源仍是当前会话也算可用；S6 恢复不放 `beforeStart`（本 RFC 改为第一拍）；S7 设计未列的账本。
  - **细项**：N1 finalize 也等运行收尾；N2 登录是业务写（设置页提示）；N3 重启之后状态仍显示可回滚（§5）；N4 排在扫描之后的续推会让排空等扫描（本 RFC：扫描与恢复的 drive 也经准入）；N5 `composeDevelopmentAutomation` 不需要 `work`；N6 `restart-required` 写明命令；N7 约 2 秒的静默等待（§5）。
- **行为**（真实守护进程、PostgreSQL 语句日志）：`accepting-writes` 一出现就回滚 200（2.37 秒，SQLite 服务、业务与登录 200）；空闲 42 秒、131 秒（设置页轮询）之后回滚 200，131 秒内 0 条计入的写；登录之后回滚 409 `not-eligible`（7 毫秒，PostgreSQL 照常服务）；
  重启之后 409 `restart-required`（指针字节不变、目标仍 active、标记为空，离线回滚随后成功）；运行尾巴未完时等它再 200；finalize 在尾巴里先 409 busy（N1 之前）；AC-15 三格：目标未写进程内退回（业务与登录 200），已写保留目标并标记，退役结果未知不回源；
  冻结之后的孤写在写者处 `SQLITE_READONLY`、切换照常完成；冻结中取消，源 0.15 秒内重开、写 200；续推 / 观察在 `frozen` 之后 0 写，提示记在排空之内。切换之外：任务、使命、维护、认证、观察、统计、蒸馏、洞察的 160 + 180 个文件无回归（预期的差异见上）。
- **门**：tsgo、ESLint、prettier、`lint:promises`、depcheck 都过；`architecture-report --gates` 除 SHA 行外相同；`tests/architecture` 150 个文件 1,554 / 0；guard-manifest 列出的 `tests/architecture` 之外的守卫 309 个文件 2,601 / 0；guard-manifest 499 → 500 行；池随改；
  RFC-627 分层与 test-suite-policy 通过；前端设置页 8 个文件 45 / 0。
- **用例与变异**：新文件 6 个（另加运行器 3 例、协调器等锁 1 例、rfc238 1 例、前端 1 个文件 4 例）；两个引擎 17 个文件 202 例通过。36 个变异（M1～M36）修补后全被抓，其中 M16、M23、M26、M27 只在迁移层（PostgreSQL）被抓，其余在推送 CI 上。
- **模拟与设计的差异**：B1～B4、S3、S5 的修补；运行观察的作业在组合里各包一层；观察者的选项类型内联（RFC-509 的声明名账本不变）；协调器的 `onFinalized`；没有提交真实守护进程的用例（模拟用仓库外的脚本）——本 RFC 实现时补（§3）。
