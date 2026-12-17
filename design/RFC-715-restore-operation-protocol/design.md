# RFC-715 技术设计：恢复成为持久、可续、互斥的操作（W9-E 第一批）

路径相对 `packages/backend/src`，另注明的除外。调研：只读 subagent，origin/main `7aa06a03c`，报告、探针补丁与探针日志存于会话的 scratch（`w9e/research.md`、`w9e/probes.patch`、`w9e/probe/logs/`），
本文只取结论与依据；证据分“读码”与“实测”（探针 M1～M18，两个引擎、真实进程的杀点与注入失败）。M9 的根因与 M8 的次序本会话另行读码核对（§1）。

## 0. 本次裁定（按用户 2026-12-04 授权）

1. **范围**：独立部署的**恢复**（立即与暂存，SQLite 与 PostgreSQL）。备份的原子发布与验证、托管恢复 Job、余下的落位是 W9-E 的后继（§5）。
2. **一份恢复操作，归 system-operations**：
   1. domain（`modules/system-operations/domain/restoreOperation.ts`，纯函数）：阶段 `accepted → staged → replaced → verified`；终态 `verified`（成功）、`canceled`（只从 `accepted`，即还没动手的暂存）、`rolled-back`；
      失败不改阶段，只记 `failure`（阶段、码、消息、时间），操作仍开着、可续；合法转移、操作 id 的推导、冲突的判定与启动时的决定（服务 / 应用 / 续 / 拒绝）都是这里的纯判定。
   2. **身份**：操作 id `dbm_restore_<h>`、新代次 id `dbg_restore_<h>`，`h` = sha256(备份包字节的摘要 + `:` + 接受时指针的代次 id) 的前 32 个十六进制字符（pointer v2 的正则要求 `dbm_` / `dbg_` 前缀，`platform/persistence/generationPointerV2.ts:29,43-46`）。
      同一份备份对同一代次再请求即同一个操作：在途则续，已 `verified` 则返回记下的结果（M10、M18）；有意再恢复一次时代次已变，自然是新操作。
   3. **日志**：`<appHome>/restore-operations/<opId>/operation.json`，比较并交换地重写（临时文件、fsync、rename、目录 fsync——复用纪元切换日志的 `writeEpochFile` / `syncEpochDirectory`，`infrastructure/epochSwitch/fileJournal.ts:43-100`），
      带 revision、持有者（pid、主机、随机数）、各阶段时间、失败与结果。备份包在接受时复制进操作目录（`artifact.tar.gz`）；被替换的配置与技能移进 `previous/`，待换入的在 `staged/`。
   4. **接受是原子的**：在 `restore-operations/.tmp-<nonce>/` 里写好备份包与日志，再整目录 rename 成 `<opId>/`；目标已存在即“同一个操作”（续或返回结果）。启动清理持锁者之外遗留的 `.tmp-*`（M5）。
3. **互斥**：`application/physicalOperations.ts` 的 `assertNoConflictingPhysicalOperation(kind, selfId)` 读三类在途操作——未终结的恢复操作、未终结的提供方迁移（迁移清单）、在途的纪元切换（沿用 `settleEpochSwitchBeforePointerReplacement` 的判定，
   `infrastructure/epochSwitch/pointerReplacement.ts:36-243`）。恢复的接受（立即与暂存）、提供方迁移的开始与纪元切换的开始都先调它；冲突答 409 `recovery-operation-open`，细节带对方的种类、id、阶段与下一步命令。
   暂存的恢复还**绑定接受时的代次**：应用时指针代次已变（例如较早的二进制做了迁移）就不应用、记为 `canceled`（原因 `stale-binding`）并照常启动（M13 的最后一道防线）。
4. **生命周期**：两个 provider 共用一个**数据库准备之前**的步骤 `applyDueRestoreOperation`（持守护进程锁、纪元准入之后，`application/epochBootAdmission.ts:73-74` 今天放 SQLite 预开恢复的位置），按 domain 的决定：
   没有开着的操作 → 继续启动；暂存的 `accepted` → 现在暂存、替换、验证；进行中 → 续；替换之后带着失败 → **拒绝启动**并给出续 / 退的命令（持久地失败即关闭，M7）；`verified` 而清理未完 → 补完清理。
   PostgreSQL 删去 `afterCore` 里的应用（`bootstrap/daemonSessionAdapters.ts:143-145`，M8 的根因）。CLI `restore <tarball> --yes` 在进程内跑同一个驱动（守护进程须已停、持锁）。
5. **SQLite 适配器**（`infrastructure/local/sqliteRestoreGeneration.ts`）：
   - **暂存**：解包与既有的检查（版本门、迁移前二进制门、WAL 归并、`quick_check`、原始与逻辑载荷比对、技能载荷，今天在 `platform/persistence/sqlite/systemProviderRestore.ts:597-661`）之后，
     新库写进 `databases/.<newGen>.tmp/`、对它前向应用 schema 历史、在它的元数据里退役备份里的活动代次并插入 `<newGen>`（活动）与空的首写标记，整目录 rename 成 `databases/<newGen>/`；配置与技能放进操作的 `staged/`。
     恢复前的安全备份（数据库原样拷贝 + 配置技能包）照旧、在暂存末尾做（`--no-safety-backup` 照旧跳过）。
   - **替换**（逐步记账、每步幂等）：`config.json` 与 `skills/` 先移进 `previous/` 再换入 `staged/` 的；保留原指针字节（`retainGenerationPointer`，补上 fsync）；写指针 v2：`role: 'restored'`、操作 id、
     `relativePath: databases/<newGen>/db.sqlite`、`previous: { 原代次, 原指针摘要 }`。原代次目录**不动**。
   - **验证**：经正常的 `openDb({ generationId: newGen })`（完整性、迁移为空、代次围栏）打开，各表行数与备份的逻辑载荷相符，跑 owner 归一参与方（§0 第 7 条，各自一个事务），记 `recovery_events`，进 `verified`。
   - **退回**（`restore rollback <op>`）：阶段在 `staged` / `replaced`，或 `verified` 而新代次的首写标记为空时可退：恢复原指针字节（`restorePreviousPointerBytes`）、配置与技能从 `previous/` 移回，记 `rolled-back`。
   - **保留**：原代次目录留到**下一次**恢复 `verified`，届时删去更早的（磁盘上至多多一份库）。
6. **PostgreSQL 适配器**（`infrastructure/postgresql/postgresqlRestoreGeneration.ts`，由 `portableDatabaseRestore.ts` 与 `platform/persistence/postgresqlLogicalTarget.ts` 组成）：
   - 目标仍是配置的库，须为空或只有本操作自己的半成品（今天的预检）；逻辑拷贝以操作 id 为运行 id、按块可续；`finalizeSchema` 之后以 `dbg_restore_<h>` 准备并激活（**绝不复用在用的代次 id**，M9），
     `verified` / `activated` 都接着往下走、`finalized` 跳过（M12）；`assertReady`。
   - 替换：配置与技能的换入挪到激活**之后**、同 SQLite 逐步记账（今天在激活之前，M9 留下混合的文件）；指针总是改写——已有家目录：新代次、`previous` 指原指针；新家目录：新指针、`previous: null`。
   - 验证：按指针打开、代次活动、行数相符、owner 归一参与方、记恢复事件，进 `verified` 之后在目标上 `markFinalized`。
   - 退回：目标通常就是被清空的原库，原代次已不在——本 RFC 不提供，拒绝并指向“恢复另一份备份”（§5）。
7. **owner 归一**：把托管的 `HostedRestoreNormalizationParticipant`（`application/ports/hostedRestoreNormalization.ts`）推广成 `RestoreNormalizationParticipant`，独立部署的两个 provider 的恢复都跑同一组参与方
   （task-execution 的任务、执行、intent、绑定的归一，`modules/task-execution/infrastructure/hostedRestoreNormalization.ts:26-127`）；托管独有的参与方（控制行、备份行）仍只给托管。
   SQLite 今天由 platform 直写任务表的挂起（`systemProviderRestore.ts:538-548`）删去；工作区重建按 owner 归到对应的参与方（设计门核对它的 owner）。
8. **状态**：`restoreStatus()` 给出在途或最近一次操作的视图（id、模式、provider、阶段、新旧代次、各阶段时间、持有者、失败、结果）；`GET /api/restore/pending` 保留 `{ pending, failed }` 并加 `operation`；
   CLI `restore status`、`restore rollback <op>`；`restore <tarball> --yes` 的重复请求打印已有的结果。
9. **兼容**：指针只用 v2 既有字段；较早的二进制读得懂恢复后的指针（SQLite 按 `relativePath` 打开，`platform/persistence/databaseProviderRuntime.ts:122-129`）。升级时还躺着的旧格式暂存
   （`.restore-pending/`、`.restore-pending-postgresql/`）在启动时被接管为一份绑定当前代次的暂存操作，旧目录随后删去。较早的二进制看不见 `restore-operations/`：在途操作期间降级，较早的二进制按指针服务（文档写明）。
   备份包格式与 `manifestVersion` 不变。
10. **错误**：`recovery-operation-open`（409）、`restore-operation-incomplete`（启动拒绝与状态）、`restore-rollback-not-eligible`（409）、`restore-verification-failed`；RFC-662 的错误码普查按新码登记。

## 1. 盘点（调研，读码 / 实测；本会话核对的标“核”）

- **五套协议**（调研 §0）：A SQLite 备份与立即 / 暂存恢复（`platform/persistence/sqlite/systemProvider*.ts`、`infrastructure/{legacyPlatformRecoveryAdapter,local/filePendingRestore}.ts`）；B PostgreSQL 逻辑恢复
  （`infrastructure/{postgresqlAdminRestoreCoordinator,portableDatabaseRestore,postgresqlProviderRestore,postgresqlPendingRestore}.ts`）；C 纪元切换与 `restore-backup`；D 提供方迁移；E 托管。只有 C、D、E 有日志或回执。
- **M9 的根因（核）**：独立部署的 PostgreSQL 恢复以运行时的当前代次为目标代次（`modules/system-operations/composition.ts:297`）；元数据恢复把源的活动代次以 `retired` 插入（`platform/persistence/schema/history/metadataSnapshot.ts:130-175`），
  `prepareGeneration` 是 `ON CONFLICT DO NOTHING`、`activateGeneration` 只认 `prepared` / `active` 且同一运行 id（`postgresqlLogicalTarget.ts:470-506`）——恢复本安装自己的备份必定失败。指针只在不存在时写（`postgresqlAdminRestoreCoordinator.ts:137-157`）。
- **M8 的根因（核）**：PostgreSQL 的暂存在 `afterCore` 应用（`bootstrap/daemonSessionAdapters.ts:143-145`），此时启动已往空目标装好新库；SQLite 的在数据库打开之前（`application/epochBootAdmission.ts:73-74`）。
- **SQLite 立即恢复**（`systemProviderRestore.ts:584-773`）：暂存与检查都在换库之前（强）；换库（`swapInDbFile`）之后依次拷配置、换技能、前向迁移、发布代次（新 id 但沿用原目录，`:258-313`）、`openDb`、挂起任务、重建工作区、记恢复事件——
  中间被杀即混合状态（M2、M4），没有日志与标记；暂存路径在失败时把标记改名隔离，于是第二次启动服务混合状态（M7）。
- **暂存**（`filePendingRestore.ts:154-200`）：O_EXCL 建目录、拷包、非原子地写标记（M5）；标记不绑代次（`:52-58`），立即恢复与提供方迁移都不看它（M13～M15）；成功后先删包再删目录（`:292-300`），之间被杀则下次再应用（M18）。
- **指针原语**（核）：`role` 已含 `restored`，`previous` 与 `operationId` 已有（`generationPointerV2.ts:36,43-50`）；`retainGenerationPointer` 不 fsync（`:156-161`）；`restorePreviousPointerBytes` 只在首写标记为空时退（`:141-153`）。
- **测试的杀点机制**（核）：RFC-398 的 `autoUpgradeTestCheckpoint`（`infrastructure/local/autoUpgradeTestHooks.ts`）——只在测试专用的环境变量存在时做 I/O，屏障文件跨 SIGKILL 保持；本 RFC 复用（§3）。
- **测试现状**（调研 §6）：12 个核心文件 106 例两个引擎通过；没有一例在普通的备份 / 恢复中杀真实进程并看下一次启动；SQLite 唯一的故障用例在进程内抛错（`__afterSwapForTest`）。

## 2. 设计

### 2.1 domain 与 application（system-operations）

- `domain/restoreOperation.ts`：`RestoreOperation`（id、模式 `cold` / `staged`、provider、备份摘要、绑定代次、新代次、阶段、各阶段时间、持有者、`failure`、结果）、`legalRestoreTransition`、`restoreOperationIdOf`、
  `decideRestoreAdmission`（同一 id 在途 → 续；已 `verified` → 返回结果；别的物理操作在途 → 冲突）、`decideBootRestoreAction`（§0 第 4 条）、`restoreRollbackEligibility`。
- `application/restoreOperations.ts`：`requestRestore({ artifactRef, mode, options })`、`applyDueRestoreOperation()`（启动步骤）、`cancelStagedRestore()`、`rollbackRestore(opId)`、`restoreStatus()`；
  经端口驱动：`RestoreOperationJournal`（日志）、`RestoreGenerationAdapter`（provider 的暂存 / 替换 / 验证 / 退回）、`RestoreNormalizationParticipant[]`、`PhysicalOperationsView`（互斥读）、`RecoveryEventRecorder`、`TestCheckpoint`。
- `application/physicalOperations.ts`：`assertNoConflictingPhysicalOperation`；提供方迁移的控制面（`application/databaseMigrationControlPlane.ts`）与纪元切换的开始（`application/epochSwitch/*`）各加一处调用。
- `application/systemOperations.ts` 的恢复命令改走上面的用例（今天是转手，`:20-88`）；`legacyPlatformRecoveryAdapter.ts` 的恢复部分删去（备份部分留到下一批）；`postOpenRecovery` 的死缝（`systemProviderRestore.ts:349-354` 等四处）删去。

### 2.2 infrastructure

- `infrastructure/local/fileRestoreOperationJournal.ts`：§0 第 2.3、2.4 条；列出、读取、CAS 写、原子接受、清理 `.tmp-*`；旧格式暂存的接管。
- `infrastructure/local/sqliteRestoreGeneration.ts`：§0 第 5 条；从 `platform/persistence/sqlite/systemProviderRestore.ts` 搬入恢复的用例部分（检查、暂存、发布代次），platform 只留中性的文件机制（解包、`quick_check`、WAL 归并、原样拷贝）。
- `infrastructure/postgresql/postgresqlRestoreGeneration.ts`：§0 第 6 条；`postgresqlAdminRestoreCoordinator.ts`、`postgresqlPendingRestore.ts` 的恢复与暂存部分并入；托管的 `databaseRestoreInstallation.ts` 不动（§5）。
- `platform/persistence/generationPointerV2.ts`：`retainGenerationPointer` 写后 fsync 文件与目录。

### 2.3 bootstrap 与入站

- 启动：`applyDueRestoreOperation` 放进数据库准备之前的那一步（两个 provider）；PostgreSQL 的 `afterCore` 删去应用；拒绝启动时打印操作 id、失败与下一步命令。
- CLI：`restore <tarball> [--yes|--stage|--dry-run]` 走新用例；新增 `restore status`、`restore rollback <op>`。HTTP：`POST /api/restore`（暂存）、`GET` / `DELETE /api/restore/pending` 走新用例，视图加 `operation`。
- 前端设置页：拒绝与状态的文案（两种语言），复用既有组件（`ErrorBanner`、`NoticeBanner`）。

## 3. 测试策略

- **真实进程的杀点矩阵**（两个引擎，迁移层按 RFC-627 放 PostgreSQL 门控的文件）：复用 RFC-398 的测试检查点（同一个环境变量、屏障文件、`SIGKILL`），点位：接受之后、暂存中（SQLite 新库写到一半、PostgreSQL 拷贝到一半）、暂存完成、
  配置换入之后、技能换入之后、指针写入之后、验证中（归一参与方之间）、`verified` 之后清理之前。每个点被杀之后：再跑同一条命令（立即）或启动（暂存）续完；数据、配置、技能与备份一致；指针新代次、`previous` 正确。
- **失败**：验证失败（注入）→ 启动拒绝、状态给出失败；SQLite 退回之后服务原状态；PostgreSQL 退回被拒。
- **缺陷回归**：M9（本安装自己的备份）、M10（重复返回结果）、M12（`verified` / `activated` 之后续）、M8（暂存在准备之前应用）、M5（暂存半途被杀）、M13～M15（冲突被拒、绑定过期的暂存不应用）、M18（已完成的不再应用、之间的写不丢）。
- **owner 归一**：两个 provider 的恢复之后非终态任务挂起、执行中断（同托管的参与方用例）；PostgreSQL 记恢复事件。
- **兼容**：旧格式暂存被接管；较早二进制的指针解析器读得懂恢复后的指针（以冻结的旧解析器或其 schema 断言）。
- **守卫**：恢复只经 system-operations 的用例；platform 不再写任务表（RFC-317 表归属例外随之收窄）；`postOpenRecovery` 不再出现；启动里只有一处恢复步骤、且在数据库准备之前。
- **既有用例随改**：`rfc213-restore`、`rfc213-pending-restore`、`rfc213-restore-route`、`rfc359-w8-system-operations-recovery-conformance`、`rfc349-postgresql-admin-restore`、`rfc359-t19h-logical-backup-restore`、
  `rfc349-portable-database-restore`、`rfc223-pr5-boot-restore-wiring`、`rfc370-database-pre-open-recovery`、前端的恢复设置用例。

## 4. RFC-294 演进

- system-operations：恢复的阶段、决定与日志归 domain / application（今天 application 是转手、用例在 platform）；provider 的机制归 `infrastructure/local`、`infrastructure/postgresql`；owner 归一经必需端口（参与方），platform 不再写任务表。
- platform/persistence：只留中性机制（指针原语、逻辑目标、解包与校验）。
- bootstrap：一个预开恢复步骤，两个 provider 同一位置。
- 不新增跨 context 内部 import、不新增 facade；没有需要呈用户确认的偏离。

## 5. 偏离与余项

- **W9-E 后继**：备份的原子发布、写后验证与回执，过期临时目录（`.staging-*`、`.restore-staging-*`、`.raw-staging-*`、`.logical-*`、`.restore-upload/`）的清理，`doctor` 与保留只认已验证的备份（M1）；
  备份的落位（`legacyPlatformRecoveryAdapter` 的备份部分、`providerBackupScheduler` 的策略、备份包里的业务成员）；恢复与备份的统一回执视图。
- **托管（RFC-370）的对齐项**（只列）：恢复不接受较早 schema 的备份（独立部署有桥接）；Job 输出与验证回执不带代次 / 操作 / 备份 id、`autoResumeSuspended` 写死；备份 `ready` 之前不回读；同一纪元的孤儿 `building` 行；`retire(id)` 没接线；独立部署与托管的 PostgreSQL 恢复安装合成一份。
- **纪元切换**（只列）：手动 `run` 在 `activated` 报成功、`settle` 不经验收就完成、失败历史被覆盖。
- PostgreSQL 恢复的退回、在运行中的守护进程上暂存到另一个空库——新能力，另议。
