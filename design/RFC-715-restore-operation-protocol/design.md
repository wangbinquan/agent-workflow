# RFC-715 技术设计：恢复成为持久、可续、互斥的操作（W9-E 第一批）

路径相对 `packages/backend/src`，另注明的除外。调研：只读 subagent，origin/main `7aa06a03c`，报告、探针补丁与探针日志存于会话的 scratch（`w9e/research.md`、`w9e/probes.patch`、`w9e/probe/logs/`），
本文只取结论与依据；证据分“读码”与“实测”（探针 M1～M18，两个引擎、真实进程的杀点与注入失败）。M9 的根因与 M8 的次序本会话另行读码核对（§1）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门 2026-12-17 的 2 条阻塞与 6 条应改已并入，标“设计门”）

1. **范围**：独立部署的**恢复**（立即与暂存，SQLite 与 PostgreSQL）。备份的原子发布与验证、托管恢复 Job、余下的落位是 W9-E 的后继（§5）。
2. **一份恢复操作，归 system-operations**：
   1. domain（`modules/system-operations/domain/restoreOperation.ts`，纯函数）：阶段 `accepted → staged → replaced → verified`；终态 `verified`（成功）、`canceled`、`rolled-back`；
      失败不改阶段，只记 `failure`（阶段、码、消息、时间），操作仍开着、可续；合法转移、操作 id 的推导、准入、启动与退回的判定都是这里的纯判定。
   2. **身份**：操作 id `dbm_restore_<h>`、新代次 id `dbg_restore_<h>`，`h` = sha256(备份文件字节的 sha256 + `:` + 接受时绑定的代次) 的前 32 个十六进制字符（pointer v2 的正则要求 `dbm_` / `dbg_` 前缀，
      `platform/persistence/generationPointerV2.ts:29,43-46`）；没有指针的家目录绑定常量 `none`，被杀之后重试仍续上同一个操作。PostgreSQL 现用的信封摘要要解包之后才知道，不能做 id。
      绑定代次在替换之后就变了，所以准入另有两条查找（设计门 S1）：**在途**——同一摘要、新代次正是当前代次的开着的恢复即同一请求（续）；**重复**——同一摘要、已 `verified`、新代次仍是当前代次且没有业务写的恢复返回记下的结果。
      首写标记在守护进程第一次启动时就被它自己的启动写打上（下条），所以“重复返回结果”的窗口到第一次启动为止；之后再恢复同一份备份是一次新的恢复（SQLite 照做，PostgreSQL 要求目标为空、照今天的提示拒绝）。
   3. **日志**：`<appHome>/restore-operations/<opId>/operation.json`，复用纪元切换日志的 `writeEpochFile` / `flushEpochFile` / `syncEpochDirectory`（`infrastructure/epochSwitch/fileJournal.ts:43-100`），
      比较并交换地重写（revision 与文档摘要都比），带持有者（pid、主机、随机数、时间）、各阶段时间、失败与结果。备份包在接受时复制进操作目录；被替换的配置与技能停在 `work/previous/`，待换入的在 `work/staged/`。
      结束的操作在同一 id 再被请求时移进 `.history/`。
   4. **接受是原子的**：在 `restore-operations/.tmp-<nonce>/` 写好备份包与日志、刷盘，再整目录 rename 成 `<opId>/`、目录 fsync；目标已存在即同一个操作。启动清理遗留的 `.tmp-*`（M5）。
3. **互斥**：`application/physicalOperations.ts` 读三类在途操作——开着的恢复、未 finalize / 回滚 / 取消的提供方迁移（迁移清单）、未完成 / 回滚 / 放弃的纪元切换日志；调用点：恢复的准入、提供方迁移的开始
   （`infrastructure/databaseMigrationCoordinator.ts`）、纪元切换的发现（`application/epochSwitch/planner.ts`，覆盖 plan、run、`restore-backup` 与自动升级，放在探查安装之前）。冲突答 409 `recovery-operation-open`
   （类别 `conflict`），细节 `{ kind, operationId, phase, next }`，`next` 写下一步命令（提供方迁移：`db migration finalize|rollback <op>`；恢复：`restore resume|cancel|rollback`）。
   暂存的恢复绑定接受时的代次（指针摘要一并记下、供诊断）：应用时代次已变就记为 `canceled`（`stale-binding`）、照常启动。**提供方迁移开着时**（含 RFC-714 的回滚窗口，直到 finalize 或回滚）恢复被拒——
   HEAD 上这时的恢复会以迁移的代次 id 激活恢复的数据、血统错乱（设计门 S4，实测 C1）；这是新的前置条件，列入 proposal §4。
4. **生命周期**：两个 provider 共用一个启动步骤，放在 `admitLocalEpochInstallation`（`application/epochBootAdmission.ts`）的**第一句**、读安装事实之前（设计门 B2：放在纪元准入之后时，
   没有指针、恢复了一半的 PostgreSQL 目标会被 `epochSourceEvidence` 认成纪元 1 而先启动自动升级，`platform/persistence/epochSourceEvidence.ts:28-34`）；在纪元 1 的家目录上遇到旧格式标记给纪元 1 的指引。
   PostgreSQL 删去 `afterCore` 里的应用（`bootstrap/daemonSessionAdapters.ts:143-145`，M8 的根因）。启动的决定（设计门 S3）：
   - 没有开着的操作 → 服务；暂存的、绑定仍是当前代次 → 现在推进；绑定已变 → `stale-binding` 结束、服务；`verified` 而清理未完 → 补完清理、服务；日志读不出 → 拒绝（不当作“没有恢复”）；
   - 带着失败的操作：每次启动重试一次；仍失败时，SQLite 在替换之前 → 服务绑定的代次、操作留着失败，替换之后 → 拒绝启动并给出 `restore resume|rollback`；PostgreSQL 一旦开始暂存（目标是被清空的配置库，没有可服务的东西）→ 拒绝启动。
     CLI `restore <tarball> --yes` 在进程内跑同一个驱动（持守护进程锁、守护进程在跑时拒绝）。
5. **SQLite 适配器**（`infrastructure/local/sqliteRestoreGeneration.ts`）：
   - **暂存**：解包与既有的检查（版本门、迁移前二进制门、WAL 归并、`quick_check`、原始与逻辑载荷比对、技能载荷）之后，新库拷进 `databases/.<newGen>.tmp/`、前向应用 schema 历史、
     在它的元数据里退役备份的活动代次并插入 `<newGen>`（活动；`role: installed`、`operation_id` 为恢复操作、`source_generation_id` 为备份的代次）与空的首写标记、截断 WAL、fsync，再 rename 成 `databases/<newGen>/`、目录 fsync。
     恢复前的安全备份照旧（`--no-safety-backup` 照旧跳过）。立即恢复的拒绝文案保持“restore refused:”（设计门 N4）。
   - **替换**（逐步记账、每步幂等）：配置与技能停进 `work/previous/`、换入 `work/staged/` 的；保留原指针字节——临时文件、fsync、rename、目录 fsync（设计门 N1：原地 `wx` 写加 fsync 仍可能留下撕裂的副本并被永久保留）；
     家目录原本没有 `skills/` 时停一棵空树（实现门 S4：否则退回留下恢复进来的技能、续做的一步会把恢复进来的树当原件停起来）；
     写指针 v2：**`role: 'installed'`**、`operationId`、`relativePath: databases/<newGen>/db.sqlite`、`previous`（设计门 B1：`role: 'restored'` 而没有纪元切换日志时启动抛 `v3-pointer-operation-missing`，
     `domain/epochSwitch/classification.ts:45-48`，较早的二进制同样起不来；`installed` + `operationId` 在严格 schema 里本就合法，血统由 `operationId` 与 `previous` 记）。只在当前指针仍是接受时绑定的那一个时写，否则 `restore-pointer-changed`。
   - **验证**：经 `openDb({ generationId: newGen })`（完整性、历史、代次围栏）打开，各表行数与暂存时的回执相符，跑 owner 归一参与方（各自一个事务），记恢复事件 `rst_<h>`，**清空首写标记**（设计门 S2：围栏在任何写上都打标，
     验证自己的写会打上，同托管恢复的做法，`infrastructure/crewstation/databaseRestoreInstallation.ts:233-236`），进 `verified`。工作区重建（`platform/persistence/portableApplicationAssets.ts:109-133`，只读任务表、做 git 与文件工作）在参与方之后由两个适配器调用，不进参与方的事务（设计门 N6，落位记为债，§5）。
   - **退回**（`restore rollback <op>`）：开着的（接受之后）可退；`verified` 之后要求首写标记为空、且没有更新的恢复（开着的或已验证的——更新的恢复绑定在它的代次上，实现门 S1：只看已验证的时，按旧到新的次序退回会删掉开着的那一个的退回目标、下次启动服务一个空库）——于是立即恢复在下一次启动之前可退，暂存的恢复在应用它的那次启动服务之后不可退。
     退回恢复原指针字节（家目录原本没有指针则删去指针）、移回配置与技能、删去新目录，记 `rolled-back`。
   - **保留**：原代次目录留到下一次恢复 `verified`；只删 `databases/` 下的目录。原本在根目录 `db.sqlite` 的家目录绑定 `none`、`previous: null`。
6. **PostgreSQL 适配器**（`infrastructure/postgresqlRestoreGeneration.ts`——不新开以 provider 命名的目录，`PROVIDER_NAMED_DIRECTORY_DEBT` 只减不增，`tests/architecture/rfc359-w5-t17-provider-file-location.test.ts:156-158`，设计门 N2）：
   - 目标仍是配置的库，须为空或只有本操作自己的半成品；每一步用配置档案开一个私有运行时（小连接池）、用完关闭（此时守护进程自己的运行时还不存在）。备份里的 `config.json` 在**暂存时**按守护进程的规则补默认值并校验（设计门 S5：今天以严格的 `ConfigSchema.parse` 校验，
     精简的配置在激活之后才失败，`infrastructure/postgresqlProviderRestoreApplicationAssets.ts:66-69`）。
   - 逻辑拷贝以操作 id 为运行 id、按块可续；`finalizeSchema` 之后以 `dbg_restore_<h>` 准备并激活（**绝不复用在用的代次 id**，M9）；`prepared` 续拷、`verified` 准备并激活、`activated` 做 `assertReady`、`finalized` 跳过（M12）。
   - 替换：配置与技能在激活**之后**、逐步记账；指针总是改写（`installed` + `operationId`；`previous` 为原指针，没有原指针则 `null`）。
   - 验证：按指针打开、代次活动、行数相符、owner 归一参与方、记恢复事件、清空首写标记，进 `verified`；清理时在目标上 `markFinalized`。
   - 退回：目标是被清空的原库，原代次已不在——拒绝（`restore-rollback-not-eligible`），指向续或恢复另一份备份（§5）。
7. **owner 归一**：托管的 `HostedRestoreNormalizationParticipant` 推广为 `RestoreNormalizationParticipant`（system-operations 的必需端口），task-execution 的实现改名 `createRestoreTaskNormalization`（托管 Job 跑的同一份代码），
   在 `bootstrap/restoreDrivers.ts` 绑定一次、两个 provider 的独立部署恢复都跑；托管独有的参与方不变。platform 直写任务表的挂起删去，RFC-317 对 `systemProviderRestore.ts` 的表归属例外收窄到只读的 `skills`。
8. **状态与入站**：`restoreStatus()` 给出在途或最近一次操作的视图（id、模式、provider、阶段、新旧代次、各阶段时间、持有者、失败、结果、可否退回）；日志读不出时报告“日志损坏”（设计门 N5）。
   `GET /api/restore/pending` 保留 `{ pending, failed }` 并加 `operation`（严格 schema 随之扩展，`application/systemOperationContracts.ts`）；`POST /api/restore` 返回 `staged` 或 `already-restored` 与操作 id；
   CLI `restore status | resume <op> | rollback <op> | cancel`（设计门 N3；`status` 遇到读不出的日志报告并指名文件，不抛）。**取消**只对还没动手的操作：SQLite 暂存在私有目录、取消即删；PostgreSQL 一旦有驱动开始往目标库写（`times.stagingStartedAt`；原来认领时就记，RFC-749 改为要写第一笔时才记，在那之前被拒绝的仍可取消）目标库就有了本操作的副本，不能再取消、指引只给 `resume`（实现门 S3）；CLI 的 `restore cancel` 与 `resume` / `rollback` 一样持守护进程锁（跑着的立即恢复或启动中的守护进程持锁，不再从驱动者脚下删文件），运行中的守护进程经 `DELETE /api/restore/pending` 在进程内取消。错误码：`recovery-operation-open`（409）、`restore-rollback-not-eligible`（409）、`restore-operation-not-found`（404）、`restore-pointer-changed`、
   `restore-operation-incomplete`、`restore-verification-failed`。RFC-662 的普查只比对 HEAD 冻结的码，新码不需登记；随旧路径删去的 3 个码从普查的处数里减去。设置页的横幅与按钮复用 `NoticeBanner`、`ConfirmButton`，两种语言。
9. **兼容**：指针只用 v2 既有字段、`role` 仍为 `installed`（较早的二进制照常启动，设计门实测 1.6 秒）；SQLite 按 `relativePath` 打开新目录（`platform/persistence/databaseProviderRuntime.ts:122-129`）。
   旧格式暂存（`.restore-pending/`、`.restore-pending-postgresql/`）：指针在标记写下之前就已激活（`activatedAt <= requestedAt`）才接管为绑定当前代次的暂存操作，否则按 `stale-binding` 结束（较早的二进制在其后做过迁移或恢复，设计门 S6）；
   没有指针的家目录绑定 `none`；根目录有 `db.sqlite` 而没有 v2 指针的纪元 1 家目录上的 SQLite 标记改名隔离（先自动升级，实现门 S2：接管之后它开着、会拒绝自动升级）；读不出的标记丢弃；没接管的标记都在启动日志里说明去向与原因。较早的二进制看不见 `restore-operations/`：在途操作期间降级，较早的二进制按指针服务（文档写明）。备份包格式与 `manifestVersion` 不变。
10. **测试检查点**：复用 RFC-398 的 `autoUpgradeTestCheckpoint` / `autoUpgradeTestFailure`（只在测试专用的环境变量存在时做 I/O），由 bootstrap 作为端口注入（模块不读 `AGENT_WORKFLOW_TEST_*`）；
    点名：`restore-accept-temporary`、`restore-accepted`、`restore-stage-checked`、`restore-stage-copied`、`restore-stage-published`、`restore-staged`、`restore-after-<step>`、`restore-replaced`、
    `restore-verify-counted`、`restore-verify-committed-<participant>`（归一的事务已提交、计数还没记下）、`restore-verify-normalized-<participant>`、`restore-verify-recorded`（恢复事件已写）、`restore-verified`
    （第二、四个为 2026-12-22 加，见 §9 的补记）。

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

- `domain/restoreOperation.ts`：`RestoreOperation`（id、模式 `cold` / `staged`、provider、备份摘要、绑定代次与指针摘要、新代次、阶段、各阶段时间、持有者、`failure`、结果）、合法转移、`restoreOperationIdOf`、
  准入的判定（同一 id 或在途查找 → 续；重复查找 → 返回结果；别的物理操作在途 → 冲突）、启动的决定（§0 第 4 条的表）、退回的资格。`domain/recovery.ts` 加状态视图的类型。
- `application/restoreOperations.ts`：`requestRestore`、`applyDueRestoreOperation`（启动步骤）、`resumeRestore`、`cancelStagedRestore`、`rollbackRestore`、`restoreStatus`；端口在 `application/ports/restoreOperations.ts`：
  日志、provider 的恢复代次适配器（暂存 / 替换 / 验证 / 退回 / 清理）、`RestoreNormalizationParticipant[]`、物理操作视图、恢复事件、测试检查点。
- `application/physicalOperations.ts`：冲突的判定与 `assertNoConflictingPhysicalOperation`；提供方迁移的开始与纪元切换的发现各一处调用。
- `application/epochBootAdmission.ts`：恢复步骤挪到第一句（§0 第 4 条）。`application/systemOperations.ts` 的恢复命令改走上面的用例；`application/ports/databasePreOpenRecovery.ts` 删去。

### 2.2 infrastructure

- `infrastructure/local/fileRestoreOperationJournal.ts`：§0 第 2.3、2.4 条；列出、读取、CAS 写、原子接受、清理 `.tmp-*`、`.history/`；旧格式标记的接管（§0 第 9 条）。
- `infrastructure/local/filePhysicalOperationsView.ts`：读开着的恢复、迁移清单与纪元切换日志。
- `infrastructure/local/sqliteRestoreGeneration.ts`：§0 第 5 条；恢复的用例部分从 `platform/persistence/sqlite/systemProviderRestore.ts` 搬入，platform 只留中性的文件机制（解包、`quick_check`、WAL 归并、原样拷贝、载荷比对）。
- `infrastructure/postgresqlRestoreGeneration.ts`：§0 第 6 条；`postgresqlAdminRestoreCoordinator.ts`、`postgresqlPendingRestore.ts`、`postgresqlProviderRestore.ts`、`postgresqlProviderRestoreApplicationAssets.ts` 并入后删去；托管的 `databaseRestoreInstallation.ts` 不动（§5）。
- `infrastructure/local/localRestoreOperations.ts`、`infrastructure/local/restoreOperationCoordinator.ts`：本地的装配逻辑（RFC-515：composition 只装配）。`local/filePendingRestore.ts`、`local/fileDatabasePreOpenRecovery.ts` 删去；
  `legacyPlatformRecoveryAdapter.ts` 只留备份部分（下一批）；`postOpenRecovery` 的死缝删去。
- `platform/persistence/generationPointerV2.ts`：保留原指针改为临时文件、fsync、rename、目录 fsync。

### 2.3 bootstrap 与入站

- 启动：`bootstrap/restoreDrivers.ts` 绑定 owner 参与方与测试检查点；PostgreSQL 的 `afterCore` 删去应用；拒绝启动时打印操作 id、失败与下一步命令。
- CLI（`cli/restore.ts`、`main.ts`）：`restore <tarball> [--yes|--stage|--dry-run]` 走新用例，新增 `restore status | resume <op> | rollback <op> | cancel`。HTTP（`inbound/http/restoreRoutes.ts`）：`POST /api/restore`、`GET` / `DELETE /api/restore/pending`，视图加 `operation`。
- 前端设置页（`routes/settings.tsx`）：在途、失败（带取消）、绑定过期与已验证的横幅，复用 `NoticeBanner`、`ConfirmButton`，两种语言的键。

## 3. 测试策略

- **真实进程的杀点矩阵**（两个引擎；PostgreSQL 的进迁移层，RFC-627）：§0 第 10 条的每个点被杀之后，立即恢复再跑同一条命令、暂存的恢复由下一次启动续完；数据、配置、技能与备份一致，指针在 `dbg_restore_<h>`、`previous` 正确，恰好一份 `verified` 的操作；
  PostgreSQL 另看被杀那一刻的状态（换配置之前配置未变、写指针之前指针未变、目标最终 `finalized`）。没有指针的 PostgreSQL 家目录被杀之后由启动续完、不触发自动升级。
- **失败与退回**：验证失败（注入）→ 启动拒绝并给出命令；SQLite 退回之后服务原状态；PostgreSQL 退回被拒、下一次启动续完。
- **缺陷回归**：M2、M4～M9、M11、M12、M18（续完与不再重复应用）、M5（暂存半途被杀）、M13～M15（冲突被拒、取消之后照常）、M10（立即重复返回结果）、C1（提供方迁移开着时恢复被拒，finalize 之后成功）、R1（指针 `installed`，较早的二进制照常启动）、S5（精简的配置在暂存时补全）。
- **单元**：domain（阶段、id、准入、启动决定、退回资格）、日志（原子接受、CAS、清理、旧标记的接管与过期）、互斥（三类在途操作）。
- **owner 归一**：两个 provider 的恢复之后非终态任务挂起、执行中断（托管参与方的同一套用例）；PostgreSQL 记恢复事件。
- **守卫**（`tests/rfc715-*-guard`，登记 guard-manifest）：恢复只经 system-operations 的用例；platform 不再写任务表；`postOpenRecovery` 不再出现；启动里只有一处恢复步骤、在 `admitLocalEpochInstallation` 的第一句；指针的 `role` 不写 `restored`。
- **既有用例随改**：`rfc213-restore`、`rfc213-pending-restore`、`rfc213-restore-route`、`rfc359-w8-system-operations-recovery-conformance`、`rfc349-postgresql-admin-restore`、`rfc359-t19h-logical-backup-restore`、
  `rfc349-portable-database-restore`、`rfc223-pr5-boot-restore-wiring`、`rfc370-database-pre-open-recovery`、`rfc346-system-operations-cli`、前端的恢复设置用例；池、guard-manifest、RFC-627 分层与 RFC-317 表归属账本随改。
- **要抓的变异**：设计门 48 个，47 个被抓，存活的 1 个等价（日志的 CAS 只去掉 revision 比较，文档摘要已覆盖）；实现门复核。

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
- 工作区重建（`reconstructWorktrees`，`platform/persistence/portableApplicationAssets.ts:109-133`）留在 platform、由两个适配器在参与方之后调用（设计门 N6）——随备份一批与备份包里的业务成员一起归位。
- 首写标记在守护进程第一次启动时被它自己的启动写打上（SQLite 代次围栏对每条写打标；PostgreSQL 由 RFC-714 的首写时间界只认业务写）：SQLite 恢复的“重复返回结果”与“验证之后可退回”的窗口到第一次启动为止——要让启动写不关窗，需要 SQLite 代次围栏按同一个首写时间界计入（见 backlog“epoch 1 → 2 切换的即时回滚时间窗可能被启动写关上”一条），另议。

- **实现门记下的余项**：冷恢复解包与 `quick_check` 两次（校验与暂存各一次）、备份包整份复制进操作目录（没有 reflink 的文件系统上磁盘峰值上升）；被杀之后留下的
  `.skills.restore-<pid>.tmp` 与 `config.json.<uuid>.restore-tmp` 无人清扫；设置页的恢复指引复用 `ErrorDetails` 的样式类（不新增 CSS，等公共的命令块组件）；三个用例假定 pid 999999 已死。

## 6. 设计门（2026-12-17；派生只读 subagent，只审功能；在 `7bb8782c3` 上整批模拟，118 个文件）

- **结论**：阻塞——2 条，模拟里各有小修补、已以真实进程核实；另 6 条应改、7 条细项。均已并入上文（标“设计门”）。本会话读码核对了两条阻塞（`classification.ts:45-48`、`activeInstallation.ts:19-30`；`epochBootAdmission.ts:38-74`、`epochSourceEvidence.ts:28-34`）。
  - **B1 指针 `role: 'restored'`**：没有纪元切换日志时启动抛 `v3-pointer-operation-missing`（候选与 HEAD 都 1.1 秒退出）；改写 `installed` + `operationId` + `previous`，候选的指针在 HEAD 上 1.6 秒启动。
  - **B2 启动步骤在纪元准入之后**：没有指针、恢复了一半的 PostgreSQL 目标被认成纪元 1，先启动自动升级（HEAD 的 M12）；按 RFC-715 的互斥则自动升级被拒、守护进程永远起不来 → 挪到准入的第一句。
  - **应改**：S1 id 规则做不到“重跑即续、重复返回结果”（加在途与重复两条查找）；S2 首写标记被验证与启动的写打上（验证之后清空；写明退回与重复的窗口）；S3 启动决定按 provider 分（PostgreSQL 开始暂存之后的失败都拒绝启动、每次启动重试一次）；
    S4 提供方迁移开着时恢复被拒是新的前置条件（列入 proposal §4，`next` 写 `db migration finalize|rollback`）；S5 精简配置的备份在 PostgreSQL 激活之后才失败（暂存时补全校验）；S6 旧格式标记无条件接管会重现 M13 / M14（按激活时间判断）。
  - **细项**：N1 保留原指针要原子写；N2 不新开 `infrastructure/postgresql/`；N3 补 `resume` / `cancel`；N4 立即恢复保留“restore refused”的文案；N5 日志读不出时状态不抛、启动拒绝；N6 工作区重建的 owner（留在 platform，记债）；N7 独立部署只有一个参与方。
- **行为**（真实进程，两个引擎）：M2、M4～M9、M12～M15、M18 全部翻转；M3 照旧（启动算写，再恢复即新的恢复）；M10 立即重复 0.5 秒返回结果、启动之后再恢复按新恢复处理；M11 照旧可续；M16 照旧（非目标）。
  杀点矩阵：SQLite 立即 / 暂存、PostgreSQL 立即 / 暂存在每个点被杀之后都续完（3.4～8.6 秒），没有指针的 PostgreSQL 家目录不触发自动升级；验证失败 → 拒绝启动、SQLite 退回 0.4 秒、PostgreSQL 退回被拒。
  恢复之外（备份、`--dry-run`、提供方迁移全流程、纪元切换与 `restore-backup`、自动升级、托管恢复与验证 Job、启动、doctor）与 HEAD 相同。
- **门**：tsgo、ESLint（后端 93、前端 12 个文件）、prettier、`lint:promises`、depcheck（5,137 个模块、0 违规）、`architecture-report --gates`（计数与 HEAD 相同）都过；`tests/architecture` 151 个文件 1,561 / 0；
  guard-manifest 501 行、全部守卫 460 个文件 4,165 / 0；池随改；RFC-627 分层、test-suite-policy、RFC-317、RFC-662 通过；前端恢复设置 31 / 0。
- **用例与变异**：两个引擎 23 个文件 204 例（PostgreSQL 杀点矩阵 22 / 22、SQLite 19 / 19）；48 个变异 47 个被抓（存活 1 个等价）；`rfc398-postgresql-provisioning` 在三个 PostgreSQL 套件共用服务器时一次连接超时，单跑 11 / 11，与恢复无关。
- **模拟与设计的差异**：即上文标“设计门”的各条；另把本地装配放进 `infrastructure/local/localRestoreOperations.ts`（RFC-515）。

## 7. 集中验证（2026-12-17；共享主树，在 `d3b5397aa` 上）

- **候选**：设计门的模拟补丁并入共享主树（118 个文件），冻结后集中验证；验证中的修正之后再冻结为 120 个文件（+8,553 / −3,212）。
- **静态**：tsgo（后端、前端）、ESLint（110 个改动文件，`--max-warnings 0`）、prettier、`lint:promises`、depcheck（5,137 个模块，0 违规）、`architecture-report --gates`、`lint:repo-ui`、共享池（同步无差异）、guard-manifest（501 行，行数一致）都过。
- **后端 SQLite 全量**（`--isolate --randomize`，三块并行，每块独立 home 与临时目录；两个内存重的语料单元单跑）：3,394 个文件，29,386 通过 / 171 跳过 / 3 失败，三个都是候选打破的源码锁（设计门只跑了守卫与选定的套件）：
  ① RFC-349 T10-A 的功能证据登记（`tests/helpers/rfc349FunctionalEvidence.ts`）钉着管理恢复用例里的一个用例名，模拟改写时删了它——同名用例补回（`tests/rfc349-postgresql-admin-restore.test.ts`），经两个可选的测试缝（`inspectBackup`、`preflightTarget`，缺省即真实实现，同旧协调器）在没有服务器的推送分层里证明“活动的非空目标被拒、给出稳定的指引、什么也不暂存”；
  ② 四个新文件手写了提供方联合类型（`rfc349-provider-completeness`）——改用 `DatabaseProvider`；③ RFC-445 的恢复计数锁仍指向 `systemProviderRestore.ts`——计数随恢复用例搬进两个提供方的恢复机制（PostgreSQL 的恢复从此也计数），锁改指这两处。
  修后复跑 guard-manifest 的全部守卫、改动的用例与三处锁共 494 个文件 4,406 / 36 跳过 / 0。
- **PostgreSQL**（两个引擎，一次性 tmpfs 容器，两半并行）：恢复、备份、纪元切换、提供方迁移、托管恢复与改动用例 572 个文件 6,647 / 3 跳过 / 1 失败——失败的是 RFC-714 的一个用例（取消过的使命不被每拍推进）：它记录整个库的语句，任务结束之后的终态观察
  （记执行提示并推进终态使命）与任务执行关闭启动意图的写落进了记录窗口，与扫描无关（本会话的用例，时序缺陷）→ 先等终态观察结算（提示已记并已消费、应用工作没有在途），断言只看 development-automation 表的写；负载下复跑 4 / 4 通过，撤掉 RFC-714 的终态过滤时两个引擎上仍失败（变异照抓）。
  迁移层集成 18 个文件 90 / 3 跳过（`RFC349_DATABASE_URL` 门控）/ 0：两个杀点矩阵（PostgreSQL 22 / 22、SQLite 19 / 19）、RFC-714 的真实守护进程回滚 5 / 5、托管恢复集成、RFC-712 真实切换。
- **前端**：恢复与设置相关 39 个文件 281 / 0；guard-manifest 的 36 个前端守卫文件 293 / 0。
- **用户确认**：proposal §4 的 3 项前置条件，用户 2026-12-17 确认三项都批准（CLAUDE.md RFC 工作流第 7 条）。

## 8. 实现门（2026-12-17；派生只读 subagent，只审功能；在冻结的候选 `rfc715-cand2` 上，120 个文件）

- **结论**：通过（带应改）——没有阻塞；协议在两个引擎、真实进程上端到端成立（身份、日志、阶段、续、重复、互斥、准入之前应用暂存、验证、SQLite 退回），§0 第 10 条能到达的每个杀点都续完到 `verified`；
  6 条应改与细项已修（门的补丁并入；S3 与细项由本会话补）。
  - **S1 按旧到新的次序退回丢数据**：“最新”只看已验证的恢复，开着的更新恢复绑定在旧恢复的代次上时，旧恢复的退回删掉那个目录，新恢复再退回就指向被删的目录、下次启动服务一个空库（实测 A4）→ 开着的恢复也算更新的。
  - **S2 纪元 1 家目录带旧格式暂存升级之后起不来**：SQLite 旧标记在没有 v2 指针的纪元 1 家目录上被接管，暂存失败、操作开着，自动升级被互斥拒绝、指引只给 `restore resume`（实测 E1；HEAD 隔离标记并启动）→ 这种标记改名隔离、先升级；失败的接受态操作的指引补 `restore cancel`。
  - **S3 取消不看活着的驱动者与已开始的 PostgreSQL 拷贝**：跑着的立即恢复被 CLI 取消从脚下删文件（实测 M15）；PostgreSQL 拷贝到一半被杀之后指引给取消，取消之后启动报误导的 schema 漂移（实测 P1）
    → 认领时记 `times.stagingStartedAt`，PostgreSQL 开始暂存之后不能取消、指引只给 `resume`；CLI 的 `restore cancel` 持守护进程锁（本会话补，加域与锁的用例）。
  - **S4 全新安装的退回留下恢复进来的技能**：家目录没有 `skills/` 时什么也没停起来（实测 RB1）→ 停一棵空树。
  - **S5 提供方迁移冲突的 `next` 写错命令**（`db migration status`）→ `db migration finalize|rollback <op>`，加两种 `next` 的用例。
  - **S6 文档与代码不一致**：proposal 仍写 `role: 'restored'`（改）；`docs/disaster-recovery.md` §2.1～2.2 仍写原地换库与旧暂存标记（本会话按新协议改写：操作、续、拒绝启动、退回、互斥、暂存的位置与取消、旧标记的接管、降级）。
  - **细项**（本会话修）：CLI 打印两次“restore failed:”；日志损坏的报错指名文件、`restore status` 报告而不抛；没接管的旧标记在启动日志里说明；杀点矩阵一个用例名与内容不符；PostgreSQL 的状态不再为读首写标记开连接；
    PostgreSQL 机制不再从 SQLite 机制取东西（`infrastructure/local/restoreBinding.ts`）。存活的变异补锚：M15（重复的候选抽成纯函数 `latestVerifiedDuplicate`，加用例）、M20（接受之后取消答“未取消”）、M31 / M32（开着的判定抽成 `providerMoveOpen` / `epochSwitchOpen` 加用例，守卫锁住视图对两类日志都用它）。
  - **记为余项**（§5）：冷恢复解包与 `quick_check` 两次、备份包复制进操作目录（磁盘峰值）；被杀留下的 `.skills.restore-<pid>.tmp` 与 `config.json.<uuid>.restore-tmp` 无人清扫；设置页的指引复用 `ErrorDetails` 的样式类（不新增 CSS）；三个用例假定 pid 999999 已死；暂存的绑定只比代次（指针摘要只记不比，design §0 第 3 条已改）。
- **行为**（真实进程）：恢复之外与 HEAD 相同（备份、计划、提供方迁移与回滚、纪元切换、自动升级、托管恢复 Job、启动、doctor）；研究探针 M2、M4～M18 全部翻转；杀点矩阵 SQLite 19 / 19、PostgreSQL 22 / 22，各 3 次；
  验证失败拒绝启动、SQLite 退回恢复原指针字节与配置技能、PostgreSQL 退回被拒、下次启动续完；v0.20.1 与 HEAD 的指针 / 代次读取逐字节相同，恢复后的代次行被认作 `epoch2`。
- **变异**：63 个；修补之前逃逸的 M01、M07、M15、M20、M25、M31、M32 都已补锚；M23 近等价，M26 / M27 等价，M39 死分支；M33、M46、M48～M50 只在迁移层（PostgreSQL 杀点矩阵与 t19h）被抓。
- **复验**（实现门的补丁与本会话的修补之后）：SQLite 全部 guard-manifest 守卫与恢复相关套件 512 个文件，修补中途 4,574 / 36 跳过 / 0，最终 4,579 / 36 跳过 / 0；PostgreSQL（两个引擎）恢复相关 12 个文件含两个杀点矩阵通过（编辑与运行交错导致两个文件载入失败，一致之后重跑 5 个文件 50 / 0）。

## 9. CI 与 AC-17 的证据（2026-12-17）

- **CI**：exact SHA `7b233fff` 的主 CI run 50103472303（完整档）第 1 次尝试 25 个作业通过、3 个按档跳过、2 个失败——都是本 RFC 的缺陷：
  ① 后端分片 2/4 的 RFC-715 守卫按语料遍历的目录次序比较两个文件名（macOS 与 Linux 的目录次序不同，本机过、CI 不过）；② 静态检查的 gitleaks（`generic-api-key`，按键名与熵）命中两处测试夹具（杀点矩阵的测试登录、互斥用例的迁移幂等键）。
  `84e80c53` 改为排序后比较、夹具行内 `gitleaks:allow`，并把 `7b233fff` 上那两条的指纹加进 `.gitleaksignore`（增量扫描从上一次绿的提交起扫）；其 run 50108149387 第 1 次尝试 26 个作业通过（后端四分片与静态检查都过），
  唯一未过的 macOS e2e 排队 15 分钟没分到 runner、0 步取消（环境类，RFC-294 review R31，不归本 RFC，未重跑），汇总作业随之红。`7b233fff` 的 run 里迁移八分片（含 PostgreSQL 杀点矩阵）、真实 PostgreSQL、Linux / Windows / macOS 的 e2e 全过；
  同 SHA 的 windows-platform、visual-regression-nightly、maintenance-soak-nightly、integration-opencode 通过。两次 run 合起来每个作业都至少通过一次，两次之间只差测试文件与 `.gitleaksignore`。
- **后继证据**（不是实现提交的 CI，按 CLAUDE.md 标明）：记账提交 `e099449f`（代码与 `84e80c53` 逐字相同，只改文档）的主 CI run 50112132191（完整档）第 1 次尝试**全绿**——28 个作业通过、3 个按档跳过（macOS e2e 这次分到了 runner）。
- **Done 之后发现的用例遗漏**（RFC-716 设计门在本地跑 nightly spec 时发现；归属本 RFC，由本会话修）：夜间 e2e `e2e/rfc319-ops-backup-restore-cli.spec.ts` 的 OPS-019 两条仍按旧协议断言——`--stage` 的旧措辞与 `.restore-pending/` 标记、冷恢复之后读恢复之前那一代的库文件、对同一个包重复冷恢复（本 RFC 起只报出上次的结果，`--no-safety-backup` 那一步因此改用第二个包）。产品行为符合本 RFC，改的是用例；修复提交 `test(e2e): RFC-715 的夜间 e2e 修复…`，本地以 HEAD 的 e2e 二进制跑整个 spec 7/7 通过。nightly 最近一次（run 50052142886）跑在 `7bb8782c` 上，还没跑到本 RFC 的实现，所以 CI 上没有红过。
- **Done 之后发现的缺陷**（RFC-717 调研发现，其 D1；归属本 RFC，由本会话修）：验证每次都拿库里的行数比暂存回执，而 owner 归一各自的事务先提交了写入（中断备份里运行中的任务会写它的事件）。在归一提交之后、`verified` 之前被打断的恢复，续做时重数到归一改过的行（`row count of committed_event_aggregate_heads is 1, staged 0`），永远验证不过；PostgreSQL 上替换之后既不能取消也不能退回，于是安装卡死（续做失败、`cancel` 清不掉、别的恢复一律被拒）。修法：比数通过与每个 owner 的计数在事务提交后记进操作的工作目录（`work/verify-progress.json`，落盘 + 改名 + 目录 fsync，`infrastructure/local/restoreVerifyProgress.ts`），续做跳过已完成的、计数跨尝试累计，清理时删去。两个引擎上的回归用例（注入失败在 `restore-verify-normalized-task-execution`，SQLite 在 `rfc715-restore-operation-sqlite`、PostgreSQL 在 `rfc715-restore-kill-matrix-postgresql`）修前都以上面的报错失败、修后续做到 `verified` 并保留首次的 `interruptedTasks: 1`。
  `f33cb0279` 的主 CI run 50232155000（完整档）：PostgreSQL 的回归用例在迁移层通过；后端核心分片 2/4 两次尝试都在测试步骤开跑 2～3 分钟时收到 runner 关机信号（exit 143），日志中断、没有失败用例，都落在该分片两个内存重的语料单元还在跑的窗口里，SQLite 的回归用例所在的轻量隔离单元没跑到——归入已登记的容量边一类（`docs/audit-backlog.md`「后端核心分片 2/4」，证据在那一条），不算通过；SQLite 的回归用例待下一个完整档的 run 取 CI 证据（本机：修前失败、修后通过）。
  补记（2026-12-18）：SQLite 的回归用例（`rfc715-restore-operation-sqlite` 的“a restore interrupted after the owners normalized resumes to verified with the first attempt's counters”）在 `c3c5dc0d` 的 run 50246538105（分片 2/4）与 `70348108` 的 run 50266849423（分片 3/4）里都通过。
  补记（2026-12-22，RFC-294 对账 F63 / R53）：上面的用例停在计数记下之后，缺陷所在的窗口（事务已提交、计数还没记下）与恢复事件写下之后都没有用例走到，把“比数通过”的落盘去掉、或续做时再记一条恢复事件，全部恢复用例照样全绿。
  加两个检查点（`restore-verify-committed-<participant>`、`restore-verify-recorded`，与既有的同形），两个引擎都在三处停下再续做：到 `verified`、备份里运行中的任务是中断的、恢复事件恰有一条且属于这次操作；上面两种改动各自在两个引擎上被抓住。
- **AC-17**（RFC-294 plan §7.1“物理恢复与诊断”）——本批收**恢复**：checkpoint（恢复前安全备份与保留的原代次）、stage（新代次）、replace（一次指针切换）、verify 分别被杀，两个引擎上都续完到 `verified`（`rfc715-restore-kill-matrix`、
  `rfc715-restore-kill-matrix-postgresql`，迁移层），重启与接管同样（下一次启动的恢复步骤，持守护进程锁）；未验证完成不报成功、不服务（拒绝启动并给出命令），失败回退：SQLite 退回原代次（恢复原指针字节、配置与技能），PostgreSQL 续完；
  由命令或作业追到失败的阶段与步骤、实例（持有者 pid 与主机）、新旧代次与操作（`restore status`、`GET /api/restore/pending`、启动日志）；重试与重复分开（同一操作续上，已验证且未写的重复返回记下的结果）。
  **缺口**：备份的一半（原子发布、写后验证、回执）、托管恢复 Job 的对齐、请求 id 进操作记录（W9-C2）——W9-E 的后继（§5）。
