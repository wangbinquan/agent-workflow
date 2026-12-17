# RFC-716 技术设计：备份成为可验证、原子发布、带回执的操作（W9-E 第二批）

路径相对 `packages/backend/src`，另注明的除外。调研：只读 subagent，origin/main `e099449fd`（代码与 `84e80c53` 相同），报告、探针脚本与日志存于会话的 scratch（`w9e2/research.md`、`w9e2/p*`、`w9e2/probe/logs/`），
本文只取结论与依据；证据分“读码”与“实测”（探针 P1～P14，两个引擎、真实进程）。保留策略按名字与修改时间数 `*.tar.gz` 的根因本会话另行读码核对（`platform/background/providerBackupScheduler.ts:61-80`）。

## 0. 本次裁定（按用户 2026-12-04 授权；能力影响清单经用户 2026-12-17 确认，proposal §4）

1. **范围**：本地的每一种归档写者——W1 手动（SQLite）、W2 手动（PostgreSQL）、W3 定时（两个 provider）、W4 迁移前原样拷贝（SQLite，启动准备里）、W5 恢复前安全拷贝（RFC-715 的 SQLite 恢复里，库 + 文件系统两份）——
   与它们的读者。提供方迁移的安全备份（W7）与纪元切换的备份（W8）已有原子发布与回执，不动；托管（W9）只列对齐项（§5）。
2. **备份操作，归 system-operations**：
   1. domain（`modules/system-operations/domain/backupOperation.ts`，纯函数）：一次尝试的阶段 `staged → archived → verified → published`（失败与被打断是终态记录）；`backupId` = `bkp_<ulid>`（接受时铸造，尝试与回执共用）；
      回执与尝试记录的 schema（严格）；目录的判定（已验证 / 无回执 / 验证失败 / 取证）；保留的决定（只在已验证的条目上算保留数；验证失败的不计入、不删；无回执的旧归档按今天的规则）；指引的排序（最新的已验证且可恢复的优先，取证、仅文件系统与损坏的另列）；
      取证拷贝的去重键（源库大小、修改时间与摘要）。
   2. application（`application/backupOperations.ts`）：`requestBackup`（手动、定时）、`preMigrationCopy` / `preRestoreCopies`（经端口给 platform 的启动准备与 RFC-715 的 SQLite 恢复调用）、`listBackups`、`verifyBackup`、`sweepBackupTemporaries`；
      命令上下文（请求 id）写进尝试记录（今天 `application/systemOperations.ts:25-31` 把它丢了）。
3. **发布协议**（infrastructure `infrastructure/local/backupPublication.ts`，platform 提供中性步骤）：
   - **暂存**：`backups/.staging-<backupId>-<pid>/`，内含 `attempt.json`（id、种类、provider、pid、主机、开始时间、源代次与指针摘要、请求上下文）、`root/`（tar 的源）与 `archive.tar.gz`（tar 的输出在 `root/` 之外，**永不在 `backups/` 顶层出现临时的 `*.tar.gz`**——较早的读者不跳过点文件以外的东西）。
   - **回读验证**：tar → fsync → 一遍流式读：gunzip（CRC / ISIZE）、sha-256、tar 头逐条与暂存清单比对（路径、大小、必需成员都在）、`manifest.json` 字节与写下的相同（实测一遍 400 MB 用 0.6 秒；`tar -t` 不够，翻一个字节它看不出）。
   - **发布**：`receipt.json` 在暂存里写好并 fsync → **不覆盖地**发布归档（`link` 再 `unlink`，目标已存在即失败——`renameSync` 会覆盖同名归档；同一毫秒的两次备份撞名时加序号 `-<n>` 再发布；文件系统不支持硬链接（`EPERM` / `ENOTSUP`）时退回“先查再改名”）→ 回执改名为 `<名字>.tar.gz.receipt.json` → 目录 fsync → 删暂存。提交点是归档以最终名字出现；其后、回执改名之前被杀，由清扫**向前补完**（暂存里还有 `receipt.json`）。
   - **回执**（旁车文件，规范 JSON）：版本、`backupId`、种类 / 族、provider、文件名、大小、`archiveDigest`（`sha256:` 文件字节——与 RFC-715 `fileRestoreOperationJournal.ts:56-60` 的 `artifactDigest` 同值，恢复据此能指出来自哪份备份）、清单摘要（版本、schema 摘要、源代次、迁移身份、appVersion）、
     成员（工作流、技能文件、配置、库、捕获的与**跳过的工作区及原因**）、时间（开始、快照、成归档、验证、发布）、写者（pid、主机）、请求上下文、验证方法与结果；原样拷贝另记 `sourceIntegrity`（`quick_check` 通过 / 失败→取证）、迁移前的 `fromVersion` / `toVersion`、恢复前的 `restoreOperationId` 与配对的文件系统拷贝。
   - **归档格式不变**：最终文件名与族前缀不变（Settings 与 e2e 读路径，保留策略按前缀分族）；可移植归档仍是清单 v2，原样拷贝仍是清单 v1 与原成员——较早的二进制照读（实测 v0.20.1 忽略旁车回执与隐藏目录，恢复多一个根成员的归档也照常）。
   - **尝试记录**：进程内失败写一条失败的尝试记录（`backups/.attempts/<backupId>.json`，有界，保留最近 50 条）并删暂存；被打断的尝试由清扫转成 `interrupted` 记录。
4. **清扫**（`sweepBackupTemporaries`）：守护进程启动时（持锁之后、服务之前）、每次备份之前（任何进程）与每小时的保留任务里执行。名字带 pid、写者主机（`attempt.json` 的 `host`）与本机相同且 `pid !== process.pid && !isProcessAlive(pid)`（`platform/execution/local/process.ts:46`）的，或树内最后修改已超过 24 小时的（活着的写者一直在写，修改时间是新的）：有 `receipt.json` 的向前补完，否则丢弃并记 `interrupted`；
   不带 pid 的旧名字（`.staging-<isoTs>`、`.raw-staging-…`、`.logical-inspect-…`）内最新修改时间超过 24 小时的删去；`.restore-upload/*` 在守护进程持锁启动时全部删去（唯一写者是守护进程自己的 HTTP 入口；RFC-715 在接受时已把上传复制进操作目录 `fileRestoreOperationJournal.ts:5,135-137`，暂存命令无论成败都释放上传 `application/stageRestoreArtifactRelease.ts`）；归档已不在的孤儿回执；
   RFC-715 留下的 `.skills.restore-<pid>.tmp` 与 `config.json.<uuid>.restore-tmp`。此后所有新的临时名字都带 `<pid>-<nonce>`（含检视目录）；恢复的分类解包从 `$TMPDIR/aw-restore-contract-*`（`bootstrap/epochMigrationEntry.ts:63`）搬到 `backups/.classify-<pid>-<nonce>/`，好让清扫够得着（`$TMPDIR` 里旧的残留留给系统清理）。并发保持允许：每次尝试有自己的 id 与暂存，pid 复用只会让清扫跳过（漏清，绝不误删在用的）。
5. **读者**（都读由回执组成的目录，`infrastructure/local/backupCatalog.ts`）：
   - **目录的分类要便宜**：有回执且大小相符的算已验证（摘要只在发布、恢复的门与 `backup verify` 时整读比对）；没有回执的旧归档由保留任务各做一次 gunzip 校验（每份读一遍，结果写 `<名字>.tar.gz.check.json`），于是升级之前留下的截断归档（P3 的情形）也分到“损坏”；还没校验过的列为“未校验”，按今天的规则对待；名字是 `pre-migration-unknown-*` 的旧原样拷贝（只有损坏分支写 `unknown`，`platform/persistence/databaseProviderRuntime.ts:701-711`）按取证拷贝另列。
   - `doctor`：已验证 / 无回执 / 损坏的数量、最新的已验证备份、总大小、最近一次失败或被打断的尝试、过期临时项（数量、字节）。
   - 指引（库损坏 `bootstrap/daemonStart.ts:150-177`、schema 漂移 `infrastructure/local/schemaDriftGuidance.ts`）：先列最新的已验证且可恢复的（按种类）；取证、仅文件系统与损坏的另列，从不出现在“Recover with:”；无回执的排在已验证之后。
   - 保留（`application/maintenanceJobs.ts` 的 `backupPrune` → system-operations 的保留决定）：在目录条目上决定；时间取回执的 `createdAt`（无回执的取修改时间）；验证失败的不计入保留数、不自动删；无回执的照旧。
   - 恢复的计划与门：在恢复入口的分类解包之前（`bootstrap/epochMigrationEntry.ts:57-64`；计划、`--dry-run`、`--yes`、`--stage` 与 HTTP 暂存都经过它）gunzip 校验一遍、有回执时比对摘要，失败答 `restore-artifact-damaged`（指出归档损坏）；打印匹配的回执（备份 id、验证时间）或“无回执”。越过只在 CLI：既有的 `--skip-integrity-check` 今天跳过备份库的 `quick_check`（`platform/persistence/sqlite/systemProviderRestore.ts:143-159`），本 RFC 让它也跳过归档校验；HTTP 暂存今天固定不越过（`inbound/http/restoreRoutes.ts:89`），照旧。
   - 列表：CLI `backup list [--json]`、`backup verify <file|--all> [--deep]`；独立部署的 `GET /api/backup` 自有严格合同（托管的合同是托管形状，不复用）；`POST /api/backup` 与 CLI `backup` 加 `backupId`、`archiveDigest`（`system-operations.request-backup.output.v1` 加字段）。独立部署的 `GET /api/backup` 只在没有托管目录时注册（托管的照旧，`inbound/http/backupRoutes.ts:67-80`）；Settings 按 `isGatewayIdentity()` 选托管卡片（`packages/frontend/src/routes/settings.tsx:1774-1779`），不靠探测这条路由。
6. **迁移前拷贝**（W4）：失败时拒绝启动（fail closed，用户确认），报错说明原因与 `backupOnMigration=false`；代码的意图本来就是拒绝（`bootstrap/daemonStart.ts:330-332` 的注释：缺回滚拷贝的待迁移是致命的，`backupOnMigration=false` 是明确的关闭），错的是文档与报错：任何拷贝失败都给出说明原因的报错（调研 P11 把 `backups` 换成普通文件来制造失败，今天报裸的 `EEXIST`）。损坏分支上取证拷贝失败不得盖掉损坏指引（今天 `databaseProviderRuntime.ts:701-711` 先等拷贝再抛 `DbCorruptionError`，拷贝一抛错指引就不打印）：记日志与失败的尝试记录，照样抛损坏错误、打印指引。去重：同一个损坏库（大小、修改时间、摘要相同）的取证拷贝已存在且已验证时不再写新的。
   保住降级路径：新二进制升级较旧安装时写下的 `pre-migration-<from>-<to>-…`（清单 v1）可由较旧的二进制 `restore … --yes --no-migrate` 恢复（作为测试，调研 P9）。
7. **落位**：备份的用例与策略从 `platform/persistence/sqlite/systemProviderBackup.ts`、`platform/background/providerBackupScheduler.ts`（保留与迁移前策略）、`modules/system-operations/infrastructure/legacyPlatformRecoveryAdapter.ts`（剩下的备份一半）搬进 system-operations；
   legacy 适配器删去；platform 只留中性机制（定时器、tar、发布步骤、VACUUM worker）；迁移前拷贝经注入的端口触发（platform 的启动准备不再自己决定策略）；删去只有测试用到的路径（调度器的内部清理模式、`restorePortableDatabaseBackup`）。
   两条定时路径各自调用的准备参与方保持不变（SQLite 定时不调手动那条的预备参与方，`tests/rfc426-scheduled-backup-source.test.ts:39` 锁着）。
8. **文档**：`docs/disaster-recovery.md` §1.2、§1.3、§6、§7 与配置注释（`packages/shared/src/schemas/config.ts:310-312`）按实际行为改正（两族各保留 10 份、`backupIntervalMs=0` 时轮转照跑、迁移前拷贝失败拒绝启动）。
9. **兼容**：归档格式、清单版本、最终文件名与族前缀不变；回执是旁车文件、暂存是隐藏目录（较早的二进制忽略）；较早的二进制清理之后可能留下孤儿回执（清扫删去）；降级之后的新归档没有回执（列为“无回执”）。

## 1. 盘点（调研，读码 / 实测；本会话核对的标“核”）

- **写者**（调研 §1.1）：W1 `cli/backup.ts:16-40`、`inbound/http/backupRoutes.ts:41-66` → `application/systemOperations.ts:25-31` → `infrastructure/legacyPlatformRecoveryAdapter.ts:41-53` → `platform/persistence/sqlite/systemProviderBackup.ts:169-259` → `platform/persistence/portableBackupArchive.ts:77-156`
  （`tar -czf` 直接写最终名 `:87,138`，暂存只在 `finally` 删 `:145-149`）；W2 `infrastructure/postgresqlAdminBackupCoordinator.ts:21-51` → `postgresqlProviderBackup.ts:65-138`；W3 `bootstrap/daemonSession.ts:703-731` → `providerBackupScheduler.ts:196-269`（失败只记日志 `:238`）；
  W4 `platform/persistence/databaseProviderRuntime.ts:701-711,737-743` → `providerBackupScheduler.ts:300-331` → `platform/persistence/sqlite/rawDbSnapshot.ts:93-188`（最终名 `:102,175`）；W5 `infrastructure/local/sqliteRestoreGeneration.ts:211-225` → `rawCopyDb` 与 `systemProviderRestore.ts:317-338`（`pre-restore-fs-*`，最终名 `:332-333`）。
- **读者**（调研 §1.2）：`doctor` `infrastructure/local/doctorDiagnostics.ts:334-363`（数 `*.tar.gz`）；损坏指引 `bootstrap/daemonStart.ts:150-177`（按修改时间推荐最新）；保留 `providerBackupScheduler.ts:61-142`（核：只按名字族与修改时间数 `*.tar.gz`）；内容时间界 `infrastructure/local/contentBackupHorizon.ts:5-20`（任何 `*.tar.gz` 都算）；
  恢复 RFC-715 的门（`application/restoreOperations.ts:325-331`）；`GET /api/backup` 只有托管（`backupRoutes.ts:67-80`）。
- **实测**（调研 §2）：P1 截断归档 + 389 MB 暂存；P1-main 孤儿 `tar` 写完无人知晓的归档；P3 保留删掉好备份、留下截断的；P2b 损坏库上每次启动多一份取证拷贝且被推荐；P12 推荐 `pre-restore-fs-*`；P13 技能里翻一个字节被恢复接受；P11 迁移前拷贝失败中止启动、报 `EEXIST`；P9 降级路径今天可用。
- **临时名字**（调研 §1.3）：`.staging-<isoTs>`、`.raw-staging-…`、`.logical-inspect-…`、`aw-restore-contract-*` 不带 pid、无人清扫；带 pid 的照 RFC-715 `sweepTemporary` 的规则（`fileRestoreOperationJournal.ts:249-261`）可安全清扫。

## 2. 设计

- **domain**（`domain/backupOperation.ts`）：§0 第 2.1 条的类型与纯判定（阶段、身份、回执与尝试记录的 schema、目录分类、保留决定、指引排序、取证去重）。
- **application**（`application/backupOperations.ts`、`application/ports/backupOperations.ts`）：§0 第 2.2 条的用例；端口：发布机制、目录、尝试记录、源快照（SQLite 的 VACUUM / PostgreSQL 的逻辑导出）、原样拷贝、成员（这一批仍是现有的 platform 成员函数，下一批换成 owner 参与方）、测试检查点（复用 RFC-398 / RFC-715 的检查点）。
- **infrastructure**：`infrastructure/local/backupPublication.ts`（暂存、回读、发布、回执、尝试记录、清扫）、`infrastructure/local/backupCatalog.ts`（目录）、PostgreSQL 的备份并入（`postgresqlAdminBackupCoordinator.ts` 收进用例）；`legacyPlatformRecoveryAdapter.ts` 删去。
- **platform**：`portableBackupArchive.ts` / `sqlite/rawDbSnapshot.ts` / `archive.ts` 只留中性步骤（写暂存、tar、回读流、不覆盖的发布）；`providerBackupScheduler.ts` 只留定时器，保留与迁移前策略移走；启动准备经端口调迁移前拷贝。
- **bootstrap**：启动时的清扫（持锁之后）；指引改读目录；迁移前拷贝端口的绑定。
- **入站**：CLI `backup`（输出加字段）、`backup list`、`backup verify`；HTTP `POST /api/backup`（加字段）、独立部署的 `GET /api/backup`；Settings 不变（可选的列表留到以后）。
- **前端**：创建备份的结果显示备份 id（两种语言），复用既有组件。

## 3. 测试策略

- **真实进程的杀点矩阵**（两个引擎，迁移层，RFC-627）：W1～W5 在暂存中、写归档中、回读中、发布与回执改名之间被杀；之后最终名上没有截断归档、清扫补完或丢弃并记 `interrupted`、下一次备份照常。
- **缺陷回归**：P1（截断不出现在最终名）、P3（保留不删好备份；升级之前留下的截断旧归档经一次校验后分到“损坏”、不计入、不删）、P2b / P12（指引只推荐可恢复的已验证备份、取证拷贝去重）、P13（损坏归档被恢复拒绝、`--skip-integrity-check` 越过）、P11（迁移前拷贝失败的明确报错）、P9（降级路径：较早二进制恢复迁移前拷贝）。
- **单元**：domain（阶段、身份、回执与记录的 schema、目录分类、保留决定、指引排序、去重）；发布（回读抓截断与翻转、不覆盖、撞名加序号、不支持硬链接时的退路、向前补完）；清扫（带 pid / 不带 pid / 别的主机 / 年龄阈值 / 孤儿回执 / `.classify-` / `.restore-upload`）；损坏分支上拷贝失败照样打印指引。
- **读者**：`doctor` 的分开报告；保留在有截断与损坏归档时的决定；`backup list` / `verify [--deep]` 与 `GET /api/backup` 的合同（有托管目录时不注册独立部署的那条）；`POST /api/backup` 加字段；恢复的门在 CLI 与 HTTP 暂存两条路上的拒绝与 CLI 越过。
- **兼容**：较早二进制的清单读取器读新归档；旁车回执与隐藏目录被较早的读者忽略。
- **守卫**（登记 guard-manifest）：最终名只经不覆盖的发布写出（没有写者直接 `tar` 到 `backups/` 顶层的 `*.tar.gz`）；新的临时名字都带 pid；platform 不再有备份策略；legacy 适配器不再存在。
- **随改**：`tests/backup.test.ts`、`rfc213-raw-snapshot`、`rfc213-backup-retention`、`rfc311-backup-*`、`rfc426-scheduled-backup-source`、`rfc213-boot-integrity`、`rfc213-pre-migration-backup`、`rfc349-postgresql-provider-backup`、托管备份用例（加一条真实构建者的用例）、`rfc346-system-operations-*`；
  nightly e2e 的 OPS-011、OPS-018、OPS-027、OPS-030、OPS-043 与 Settings 用例的措辞与植入文件。

## 4. RFC-294 演进

- system-operations：备份的阶段、身份、目录与策略归 domain / application；发布、目录与清扫归 `infrastructure/local`；legacy 适配器删去。
- platform：只留中性机制（定时器、tar、回读流、不覆盖的发布、VACUUM worker）；启动准备经端口调迁移前拷贝。
- 不新增跨 context 内部 import、不新增 facade；没有需要呈用户确认的偏离（能力影响已确认，proposal §4）。

## 5. 偏离与余项

- **W9-E 下一批**：归档成员（工作流、技能 → resource-catalog；工作区捕获与 `reconstructWorktrees` → task-execution 与 source-control；技能载荷检查 → resource-catalog）作为备份与恢复两侧的 owner 参与方，收窄 RFC-317 的表归属例外（`tests/architecture/rfc317-table-ownership.test.ts`）；
  托管（RFC-370）的对齐项（发布 `ready` 之前回读对象、同一纪元的孤儿 `building` 行、`retire(id)` 接线、目录验证只 `stat`、Job 输出）。
- PostgreSQL 在启动 schema 升级之前的检查点（今天没有，`databaseProviderRuntime.ts:880-901`）；由回执决定内容释放的时间界；默认深度验证；Settings 的本地备份列表。
- Windows（`tar.exe`、目录 fsync、`link` 语义）与断电级别的行为。
