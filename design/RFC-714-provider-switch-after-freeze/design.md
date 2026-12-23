# RFC-714 技术设计：提供方切换冻结之后（使命、即时回滚、SQLite 写防线）

路径相对 `packages/backend/src`，另注明的除外。调研：只读 subagent，origin/main `b69c73c8b`，报告与探针补丁存于会话的 scratch（`r714/research.md`、`r714/tools/all-probe-src-v2.patch`），本文只取结论与依据。
设计门（§6）在 `a1ad4c515` 上整批模拟，4 条阻塞与 7 条应改已并入下文（标“设计门”）；实现门（§8）的 1 条阻塞、2 条应改与细项也已并入（标“实现门”）。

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
      重开的源与割接后的候选都靠它接着推进；它同时修好定时到期的延迟唤醒与 webhook 提示无人消费的既有缺口。终态的使命不在在途之列（实现门 S-1：直接取消让使命终态而当前 attempt 仍 claimed，终态 reconcile 从不收取，
      照旧扫描会每拍推进它一次、永远）。一个使命的失败不结束整轮扫描或恢复：逐个记下、继续下一个使命，整轮之后合并抛出，句柄记日志、下一拍重试；恢复失败也不跳过这一拍的扫描（实现门 N-8）。
   6. **单飞**：每个应用、每个使命同一时刻只有一个 drive（续推、观察、扫描、恢复、子使命都经它）；推进中又来的调用加入一次补轮，补轮用最后一个调用者的选项与信号——不带信号的调用者（父步骤里的子使命 drive）保留补轮已有的信号，
      冻结仍能中止它（实现门 N-9）；失败只属于它自己那一轮。是组合造的实例，不是模块状态。恢复给悬挂 fence 分类的那一步是单次 reconcile、不经单飞（与并发 drive 的竞争由 settle 的 OCC 兜住，输家不改任何东西；实现门 N-4），之后的推进经单飞。
3. **B 即时回滚**：
   1. **首写时间界**（platform/persistence，每个 provider 运行时一个）：PostgreSQL 客户端的 `countsAsLiveWrite`（`platform/persistence/postgresqlDatabaseClient.ts:37-43`）由它给出——默认每条写都计；守护进程会话在装配开头（任何启动步骤之前）`holdUntilServing()`，
      `resume` 开头置 serving，其间的写（装配、启动步骤、恢复）不计；不装配会话的进程（CLI 命令、托管的发布作业）从头计入，同 RFC-714 之前（实现门 B-1：原先“serving 之前一律不计”放在运行时上，CLI 的 `user create`、`auth`、`package`、备份等写不打标，
      停机或在线回滚随后丢掉它们）。serving 之后，在“不计入的写”作用域里的写不计。首个计入的写提交之后客户端回调一次（`onFirstLiveWriteCommitted`），时间界关窗。SQLite 与从未迁入的代次的时间界恒为关。托管部署保留它自己的写窗口屏障（`modules/system-operations/composition/crewstationDeployment.ts:131-143`）。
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
- **扫描句柄**：`createPollingDaemonRuntimeHandleFactory({ id: 'development-wake', intervalMs: DAEMON_CADENCE.developmentWakeSweep, beforeStart, run })`：`beforeStart` 只把“恢复到期”置真（不做 I/O）；`run` 调 bundle 的 `wakeTick({ recover })`——
  development-automation application 的 `createMissionWakeTick`：以 `mission-wake-sweep` 准入（`abortOnClose`），到期先 `recover({ signal })` 再 `sweepWakes({ signal })`，被拒答 `false`（恢复留到下一拍）；`recoverMissions` 收信号、在下一个使命之前停。
  在途 attempt 的读在 development-automation infrastructure（`reconcilerReaders.ts`，返回 `{ missionId, actionRunId }`），扫描对每个先 `inFlightAttemptStillRunning`——与收取同一套选择（`inFlightAttemptOf`：pre-state 指名脚本则问脚本启动器，否则问 agent 启动器）只读地探执行状态，
  仍 `pending` 则跳过；两种启动器今天读同一个任务状态（`task-execution/application/actionExecutionRunners.ts` 的 `fetchOutcome`），探查跟随收取的选择只为两者不会不一致（实现门 N-2 更正：实现阶段“只问 agent 启动器会误判在跑的脚本动作”的说法不成立）。
  在途的读排除终态使命（实现门 S-1）；扫描与恢复逐个使命隔离失败（`createMissionPassFailures`，实现门 N-8）。会话与 `DAEMON_BACKGROUND_JOBS` 登记。
- **单飞**：组合造 `createMissionDriveCoalescer(drive)`（实例），所有 drive 经它；补轮合并选项时，不带信号的调用者不替换已有的信号（实现门 N-9）。

### 2.2 B

- **时间界**（`platform/persistence/liveWriteHorizon.ts`，新）：`createLiveWriteHorizon({ rollbackWindow })` → `countsAsLiveWrite()`（serving 且不在不计入的作用域；创建时即 serving）、`holdUntilServing()`（只由守护进程会话调用，实现门 B-1）、`startServing()`、`rollbackWindowOpen()`、`onWindowClosed(listener)`（关过则立即回调）、
  `closeWindow(reason)`（`first-live-write` / `finalized` / `rolled-back` / `stopped`，第一个原因为准）、`firstLiveWriteCommitted()`；`closedLiveWriteHorizon()`；`runUncountedWrites(fn)`。
- **运行时**：`databaseProviderRuntime.ts` 给每个运行时一个时间界与 `primeRollbackWindow()`（PostgreSQL 读指针、保留文件、标记与目标的迁移阶段；SQLite 空操作）；守护进程的 PostgreSQL 客户端传 `countsAsLiveWrite` 与 `onFirstLiveWriteCommitted`；托管部署覆盖 `openClient`、保留它的屏障。
- **会话**：`composeDaemonSession` 开头 `provider.liveWriteHorizon.holdUntilServing()`，在启动步骤之前 `await provider.primeRollbackWindow()`；`resume` 开头 `startServing()`（任何句柄启动之前）；蒸馏、进程洞察的 `beforeStart` 与 `postReady` 在 `runUncountedWrites` 里。
- **写者声明**：run-observability 的组合包住各作业的 `start`；identity-access 的 touch 在自己的基础设施里包住；守卫锁住 `runUncountedWrites` 的调用点清单。
- **维护**：维护服务收推迟判据与关窗事件：窗口开着时 `start()` 等窗口以首写或 finalize 关闭再启动；以回滚关闭时不启动；会话暂停时关窗则在 `resume` 时启动；`status()` 推迟期间为 `stopped`；
  关窗时启动失败记一条错误日志（时间界的分发吞掉监听者的异常，否则维护静默地不启动；实现门 N-3）。
- **待命**：控制器 `resumeBackgroundWriters` 之后不再关待命；在 `onWindowClosed`、finalize（协调器的 `onFinalized`）、`stop()` 时关（关闭原因 `provider-switch`，不写、被看管）；回滚走既有的换回路径。
- **回滚**：协调器 `rollback` / `finalize` 先等同一实例在跑的运行，并对目标锁被占有界重试（`DATABASE_MIGRATION_ROLLBACK_RUN_WAIT_MS` = 30 秒）；运行器按 §0 第 3.5 条的次序，源会话的检查经准入端口的可选方法 `rollbackSourceAvailable`（缺省 = 离线准入，恒可用）在冻结之前；
  退役被拒时重开候选准入（既有）。
- **错误**：system-operations application 层的 `rethrowExpectedRefusal` 把运行器与准入的可预期码转为 `ConflictError` / 503 的领域错误（细节见 §0 第 3.6 条）；前端设置页：回滚窗口的提示（可回滚且 `accepting-writes` 时显示；说明第一笔业务写——含重新登录——之后不能即时回滚，
  重启过需停机用离线命令，设计门 N2）、7 种拒绝的文案（不可回滚的文案不带原始原因码，原因由状态面板本地化显示，实现门 N-6）、4 个新的在途工作类（含 `mission-wake-sweep`，实现门 N-1），两种语言；被拒之后重读状态（`onSettled: refresh`）。

### 2.3 C

- **防线**：provider 运行时载荷加 `writeFence: DatabaseWriteFence`（`engage` / `release` / `engaged`；SQLite：主连接 `PRAGMA query_only = ON / OFF`；PostgreSQL：空实现）；`createDaemonProviderRuntimeSession` 的输入加 `writeFence`，`pause` 成功后 `engage`，`resume` 开头 `release`（失败退回 `frozen` 时重开），`close` 不动。
- **关闭 0 写**：删关闭参与方 `memory-distill-recover-running`，蒸馏句柄 `beforeStart: () => runUncountedWrites(() => runtime.memory.distillWorker.recoverRunning())`；MCP 运行时测试服务 `shutdown()` 在已暂停时不重排空。

## 3. 测试策略

- **A（两个引擎，语句记录器）**：在跑的续推与终态观察在 `frozen` 之后 0 写；被中止的续推在排空内记提示，被拒的续推在请求内记提示，被拒的终态观察不写；终态等待随准入关闭结束、之后不再轮询；扫描：重开之后（另一个应用上同样）每个被打断的使命恰好推进一次（计任务、attempt 与结算），
  三拍扫描在途执行仍在跑的使命 0 写（agent 与脚本动作各一）；在跑时被取消的使命不再被每拍推进（实现门 S-1）；单飞（并发的三路 drive 只推进一次；不带信号的调用者保留补轮的信号）；到期的延迟唤醒与 webhook 提示被消费（既有缺口的回归）；
  扫描、恢复与终态观察的 drive 带准入的信号、在冻结时被中止；一个使命的失败不结束整轮（扫描、恢复、一拍）。新文件 `tests/rfc714-mission-drive-freeze.test.ts`、`tests/rfc714-mission-drive-coalescer.test.ts`、`tests/rfc714-mission-wake-tick.test.ts`。
- **B**：时间界单元（`tests/rfc714-live-write-horizon.test.ts`）；PostgreSQL 门控（`tests/rfc714-live-write-horizon.integration.test.ts`，迁移层——推送 CI 只跑 SQLite，设计门 S4）：真实启动步骤、句柄启动、`postReady`、投影 / 统计 / touch 之后标记仍空，业务写之后非空并关窗，
  `primeRollbackWindow` 认标记与 finalized；没有会话持有时间界的进程（CLI）第一笔写就打标（实现门 B-1）；待命、维护推迟（关窗时启动失败记日志）、回滚次序与错误映射（`tests/rfc714-rollback-standby.test.ts`，含真实 SQLite 防线）；
  运行器的次序（不可行在不可逆步骤之前）、协调器等目标锁（集成用例，另一会话持锁 800 毫秒）；
  **真实守护进程**（PostgreSQL 门控、迁移层；从源码启动，`tests/daemon-start.test.ts` 的 spawn 助手；`tests/rfc714-real-daemon-rollback.integration.test.ts`）：切换后立即回滚 200、空闲 32 秒（设置页轮询，越过 `resume` 之后第一拍 30 秒）后回滚 200、SQLite 服务且数据仍在，
  业务写之后回滚 409 `not-eligible`，重启之后回滚 409 `restart-required` 且目标未退役、指针未动，`accepting-writes` 一出现就 finalize 等运行尾巴、关窗（推迟的维护以 `finalized` 启动）之后回滚 409 `operation-finalized`。
  AC-15 三格以控制器与运行器的用例锁住。
- **C（SQLite）**：`frozen` 之后写抛 `SQLITE_READONLY`、读与控制请求正常；`resume` 之后写正常（重开、取消、回滚到待命）；`resume` 失败退回 `frozen` 时防线重开（实现门）；关闭冻结或退役的源 0 写、不报错（两种关闭原因；`tests/rfc238-mcp-runtime-test-service.test.ts` 加“暂停的服务停止时不写”）；冻结之后的一条孤写大声失败。
- **守卫**（`tests/rfc714-provider-switch-after-freeze-guard.test.ts`，登记 guard-manifest）：使命的 drive 与终态等待只经准入、带信号；`development-wake` 句柄已登记、恢复不在不计入的作用域；`runUncountedWrites` 的调用点清单；会话在启动步骤之前 prime、`resume` 开头 serving；
  防线在暂停成功之后开；`memory-distill-recover-running` 不再是关闭参与方。
- **要抓的变异**：设计门 36 个，修补后全被抓（§6）；实现门 70 个（§8），修补后除等价变异与只由源码守卫锁住的几个之外都由行为用例抓住。
- **前端**（`packages/frontend/tests/rfc714-instant-rollback-settings.test.tsx`）：回滚窗口的提示、拒绝文案（不带原始原因码）、在途工作类，被拒的回滚之后重读状态（实现门）。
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

## 7. 集中验证（2026-12-16；共享主树，候选冻结前）

- **静态**：tsgo（后端、前端）、ESLint（改动的 73 个文件，`--max-warnings 0`）、prettier、`lint:promises`、depcheck（5,132 个模块，0 违规）、共享池 `--check`、guard-manifest 行数（500 行）、`architecture-report --gates`、`lint:repo-ui` 都过。
- **后端 SQLite 全量**（`--isolate --randomize`，三块并行，每块独立 home 与临时目录；两个内存重的语料单元单跑）：3,385 + 2 个文件，29,306 通过 / 148 跳过 / 2 失败。两个失败都是本人的锁定用例没随改：RFC-383 bundle 的键锁定少了 `wakeTick`；
  RFC-370 的源码锁期望 `ports.attemptContext.load`（探查抽成 `inFlightAttemptOf` 后改写了那一行）——修后复跑全部 guard-manifest 守卫与受影响文件 471 个，4,221 / 18 跳过 / 0。
- **PostgreSQL**（两个引擎，一次性 tmpfs 容器）：71 个文件 1,063 / 0；迁移层的集成用例先 8 / 3——三个都是新用例自身的缺陷（重启之后的就绪行不带 `?token=`，改读就绪行与 token 文件；`accepting-writes` 先于准入打开〔RFC-349 次序〕，
  严格轮询前先等服务；协调器用例里“回滚过的 finalize 也开目标”的前提不成立，删去，N1 由真实守护进程的 finalize 用例与守卫覆盖），修后真实守护进程 5 例 + 协调器 3 例 8 / 0；RFC-712 真实切换与时间界集成用例通过。
- **前端**：41 个文件 338 / 0；guard-manifest 的 36 个前端守卫文件 293 / 0。
- **实现中的修正**（读码自查与验证所得）：唤醒一拍是准入的工作、恢复在第一拍而不是 `beforeStart`（设计门 S6 / N4 的落实，`createMissionWakeTick`）；扫描的探查跟随收取的启动器选择（`inFlightAttemptOf`；原以为是缺陷，实现门 N-2 更正为一致性）；
  回滚与 finalize 共用 `afterRunSettles`（等运行收尾与目标锁）。

## 8. 实现门（2026-12-16～17；派生只读 subagent，只审功能；在冻结的候选上，76 个文件）

- **结论**：阻塞 1 条、应改 2 条、细项 9 条；门给出的补丁与本人的追加修补均已并入上文（标“实现门”）。
  - **B-1 CLI 的写不再打首写标记**：时间界“serving 之前一律不计”放在运行时上，只有守护进程会话的 `resume` 置 serving；CLI 的 `user` / `auth` / `package` / 备份 / 代码历史重建与本地系统操作都经 `openBootstrapClient()` 写，从不 serving。
    真实守护进程复现：切到 PostgreSQL、停机、CLI `user create` → 标记仍空 → 离线回滚成功、用户从恢复的 SQLite 里消失；守护进程在服务时同样写、在线回滚 200、用户丢失；HEAD 的 CLI 打标。CI 影响：`tests/rfc395-af1-hosted-installation.test.ts`（PostgreSQL，迁移层）确定性失败。
    → 时间界创建即计入，`holdUntilServing()` 只由 `composeDaemonSession` 在启动步骤之前调用（守卫锁住唯一调用点）；守护进程的行为不变。
  - **S-1 取消过的使命被每拍推进、永远**：直接取消让使命终态而当前 attempt 仍 claimed（settle 路径才清 `current_action_run_id`），终态 reconcile 消费提示后停、从不收取；两个引擎实测每个使命每 30 秒一次 `BEGIN IMMEDIATE…COMMIT` 与 11 次读、`reconciled` 计数虚增
    → 在途的读排除终态使命，加回归（修前两个引擎都失败）。
  - **S-2 锚定不足**（变异）：只有源码守卫抓的 A3、A6、A14、A15、A21 保持守卫锁住；没有用例抓的 A18（扫描不看信号）、A23（观察不传信号）、B15（prime 不认 finalized）、C5（`resume` 失败不重开防线）由门补用例；B9（finalize 不关窗）补真实守护进程断言
    （finalize 之后推迟的维护以 `finalized` 启动）；F3（`onSettled` 改 `onSuccess`）补前端用例；A24（读取取最早的 attempt）把选取抽成纯函数 `inFlightOfLatestAttempts`（infrastructure）并加用例。
  - **细项**：N-1 `mission-wake-sweep` 缺两种语言的文案（补）；N-2 “只问 agent 启动器会误判脚本动作”不成立（两个启动器同一个 `fetchOutcome`；更正说明与用例名，代码保留）；N-3 关窗时维护启动失败被吞（记错误日志，加用例）；
    N-4 恢复的 fence 分类绕过单飞（OCC 兜住，写进 §0 第 2.6 条）；N-5 §3 的 35 秒与用例的 32 秒不一致（改文档）；N-6 不可回滚的文案带原始原因码（去掉，原因由状态面板本地化显示）；N-7 四个用例文件的新 import 在“为什么”注释之上（移到注释之后）；
    N-8 扫描没有逐使命隔离，一个总抛错的 drive 让每拍止步于它（扫描、恢复都逐使命隔离，恢复失败不跳过扫描，加用例）；N-9 不带信号的加入者替换补轮的信号（保留已有信号，加用例）。
- **行为**（真实守护进程，PostgreSQL 语句日志为准）：设置页轮询空闲 125 秒之后 0 次 `first_write` 更新、回滚 200（2.08 秒，SQLite 服务、登录 200）；候选上登录 → 维护以 `first-live-write` 启动、回滚 409（9 毫秒）；带待命停机与首写释放待命都正常关闭；
  提交的真实守护进程用例 3 次全过；冻结时的 drive 与观察停下、在另一个应用上恰好恢复一次（两个引擎 13 次）。切换之外：受影响的 237 个文件两个引擎上除 af1（B-1）外无回归，集成 21 / 4 跳过（既有）/ 0。
- **v0.20.1 兼容**（Q4）：不改清单、回执、指针的结构或写者；新的唤醒提示来源在 v0.20.1 里是自由文本；新的在途工作类只进 RFC-713 的 `failure-detail.json`（v0.20.1 不读）；首写标记同一列、同一含义。
- **变异**：后端 55 个（其中 10 个另在 PostgreSQL 模式复跑）、前端 5 个。修补前逃逸的：A10、A22、F5 等价；A18、A23、A24、B9、B15、C5、F3 无用例抓；B2、B13、B14、B16 只在迁移层被抓。修补之后门的新用例在未修补的候选上 3 / 3 失败。
- **复验**（实现门的补丁与本人追加的修补之后，2026-12-17，共享主树）：静态（tsgo、ESLint、prettier、`lint:promises`、depcheck、`architecture-report --gates` 除时间戳外相同、guard-manifest 行数）都过；
  SQLite 受影响的 821 个文件 7,088 / 24 跳过 / 5 失败，都已归因并修复——3 个是门补丁把 `holdUntilServing()` 放在 `adapter.open` 之前，RFC-370 V9 的用例用只带 `provider` 的假运行时断言“打开数据库是部署检查之后的第一个效果”（挪到打开之后、`primeRollbackWindow` 之前，打开不写库；守卫改锁 hold 在 prime 之前）；
  2 个是本人 N-3 的用例换了进程级的日志写者，该文件不再属于批量池（`sync:backend-pool` 重新分类）。修后复跑全部 guard-manifest 守卫（459 个）与 RFC-714 用例共 468 个文件 4,224 / 19 跳过 / 0；
  PostgreSQL（两个引擎）171 个文件 2,233 / 1 跳过（RFC-626 既有的条件跳过）/ 0，含 af1 托管用例；迁移层集成 6 个文件 20 / 1 跳过（`RFC349_DATABASE_URL` 门控的真实驱动验收）/ 0，真实守护进程 5 例全过（finalize 之后维护以 `finalized` 启动）；
  前端 41 个文件 339 / 0、36 个守卫文件 293 / 0。

## 9. CI 与 AC-15 的证据（2026-12-17）

- **CI**：exact SHA `6a193de4` 的主 CI run 50025379397（完整档）第 1 次尝试：26 个作业通过、3 个按档跳过——后端四分片、迁移八分片、真实 PostgreSQL、前端两分片、Lint / 类型检查 / 格式、静态检查、两个平台的构建与 Linux / Windows 的 e2e 全过；
  唯一未过的 macOS e2e 排队 15 分钟没分到 runner、0 步被取消（环境类，RFC-294 review R31，owner 待用户指定；期间 main 没有新提交，不是并发取消），不归本 RFC，未重跑；汇总作业 `CI required` 随之红（它把 `full-ci` 记为 abandoned、其余记为 missing）。
  同 SHA 的 windows-platform、visual-regression-nightly、maintenance-soak-nightly 通过。
- **后继证据**（不是实现提交的 CI，按 CLAUDE.md 标明）：记账提交 `7aa06a03`（代码与 `6a193de4` 逐字相同，只改 7 个文档）的主 CI run 50029463542（完整档）第 1 次尝试 26 个作业通过、3 个按档跳过，macOS e2e 同样排队 15 分钟无 runner、0 步被取消（10:16:17 → 10:31:18），汇总作业随之红。
- **AC-15**（RFC-294 plan §7.1）：
  - 交接与停止（本批）：使命续推、执行终态观察、终态等待与唤醒一拍以准入的工作运行，冻结时在步与步之间停下并留唤醒提示，`frozen` 之后源库 0 写；重开（同一个或另一个应用）之后被打断的使命恰好推进一次，在途执行仍在跑时扫描 0 写
    （`rfc714-mission-drive-freeze` 两个引擎、`rfc714-mission-wake-tick`、`rfc714-mission-drive-coalescer`）；SQLite 防线在暂停成功后开、`resume` 开头关、失败退回 `frozen` 时重开，关闭冻结的源 0 写（`rfc714-rollback-standby` 含真实 SQLite，`rfc238-mcp-runtime-test-service` 的暂停关闭用例）。
  - 切库后失败：**目标未写**——`accepting-writes` 一出现就回滚、设置页轮询空闲 32 秒之后回滚，都退回 SQLite（200，数据不变；真实守护进程 `rfc714-real-daemon-rollback`，迁移层）；控制器保留待命、在进程内换回（`rfc714-rollback-standby`；
    RFC-349 的“目标写者恢复失败时保留冻结的源”`rfc349-daemon-provider-session`）。**已写**——登录之后回滚 409 `not-eligible`，目标保留并照常服务（真实守护进程）；退役在有写时被拒（`rfc626-target-retire`）。**无法判明**——重启之后没有待命，回滚在任何不可逆步骤之前答 409 `restart-required`，
    指针字节不变、目标仍 active、标记为空（真实守护进程；运行器的次序用例 `rfc349-database-migration-runner`）。不装配会话的进程（CLI）的写照旧关窗（`rfc714-live-write-horizon.integration`，实现门 B-1）。
  - **P1 关闭**：切换丢写（review-2026-12-16 F52、R43）三批全部 Done——RFC-712（MCP、webhook、通知、节点结算与收尾）、RFC-713（请求发起的长工作、有界暂停）、本 RFC（使命、切库后即时回滚、SQLite 防线）；D24 对 AC-15 的阻断解除。
    AC-15 四行：同范围共享与隔离、物理资源见 S20 七族的 design §8（物理资源一行 W5 的部分随 W5），交接与停止见 RFC-711 与 RFC-712～714，切库后失败见上。plan §8 “AC-15～AC-17 的 §7.1 场景逐项有证据”一项仍待 AC-16、AC-17。
  - **缺口**：两个引擎的行为用例（`rfc714-mission-drive-freeze` 等）在推送 CI 上只跑 SQLite 半边，PostgreSQL 半边在夜间（不在 `TEST_BACKEND_POSTGRESQL_FILES`）——其中 `rfc714-mission-drive-freeze` A 的“扫描 0 写”一处自落地起在后端全量夜跑里每次都红（RFC-294 review-2026-12-22 F59）：有真实延迟时，在途任务自己的引擎续租落进了记录窗口，断言把它也算进去；使命的推进与扫描没有写，产品行为不变；2026-12-22 已改（RFC-294 对账 R49）：语句按发起它的那次扫描归属（`tests/helpers/ownStatements.ts`），断言仍是“扫描 0 写”，唤醒使命的那次扫描则必须有写；PostgreSQL 半边在每条语句 4 毫秒的延迟下旧用例失败、新用例通过；epoch 1 → 2 切换的回滚时间窗（读码推断，`docs/audit-backlog.md` 另立一条）；§5 的余项。
