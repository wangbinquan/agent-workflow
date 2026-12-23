# RFC-716 技术设计：备份成为可验证、原子发布、带回执的操作（W9-E 第二批）

路径相对 `packages/backend/src`，另注明的除外。调研：只读 subagent，origin/main `e099449fd`（代码与 `84e80c53` 相同），报告、探针脚本与日志存于会话的 scratch（`w9e2/research.md`、`w9e2/p*`、`w9e2/probe/logs/`），
本文只取结论与依据；证据分“读码”与“实测”（探针 P1～P14，两个引擎、真实进程）。保留策略按名字与修改时间数 `*.tar.gz` 的根因本会话另行读码核对（`platform/background/providerBackupScheduler.ts:61-80`）。

## 0. 本次裁定（按用户 2026-12-04 授权；能力影响清单经用户 2026-12-17 确认，proposal §4；设计门的更正已并入，见 §6）

1. **范围**：本地的每一种归档写者——W1 手动（SQLite）、W2 手动（PostgreSQL）、W3 定时（两个 provider）、W4 迁移前原样拷贝（SQLite，启动准备里）、W5 恢复前安全拷贝（RFC-715 的 SQLite 恢复里，库 + 文件系统两份）——
   与它们的读者。提供方迁移的安全备份（W7）与纪元切换的备份（W8）已有原子发布与回执，不动；托管（W9）只列对齐项（§5）——但托管的归档构建者用的是同一个写者，它在自己的一次性家目录里经同一套发布（暂存、回读、不覆盖），所以上传之前它的归档也被回读一遍，回读失败的托管备份报失败而不上传（与 proposal §4 第 3 (e) 项同理；实现门指出，记在这里）。
2. **备份操作，归 system-operations**：
   1. domain（`modules/system-operations/domain/backupOperation.ts`，纯函数）：一次尝试的阶段 `staged → archived → verified → published`（失败与被打断是终态记录）；`backupId` = `bkp_<ulid>`（接受时铸造，尝试与回执共用）；
      回执与尝试记录的 schema（严格）；目录的判定（已验证 / 无回执 / 验证失败 / 取证）；保留的决定（只在已验证的条目上算保留数；验证失败的不计入、不删；无回执的旧归档按今天的规则）；指引的排序（最新的已验证且可恢复的优先，取证、仅文件系统与损坏的另列）；
      取证拷贝的去重键（源库大小、修改时间与摘要）。
   2. application（`application/backupOperations.ts`）：`requestBackup`（手动、定时）、`preMigrationCopy` / `preRestoreCopies`（经端口给 platform 的启动准备与 RFC-715 的 SQLite 恢复调用）、`listBackups`、`verifyBackup`、`sweepBackupTemporaries`；
      命令上下文（请求 id）写进尝试记录（今天 `application/systemOperations.ts:25-31` 把它丢了）。
3. **发布协议**（infrastructure `infrastructure/local/backupPublication.ts`，platform 提供中性步骤）：
   - **暂存**：`backups/.staging-<backupId>-<pid>/`，内含 `attempt.json`（id、种类、provider、pid、主机、开始时间、源代次与指针摘要、请求上下文）、`root/`（tar 的源）与 tar 的输出（在 `root/` 之外，**永不在 `backups/` 顶层出现临时的 `*.tar.gz`**——较早的读者不跳过点文件以外的东西）。tar 先写 `archive.partial`，fsync 后在暂存里改名为 `archive.tar.gz`（设计门 N1）：
     清扫据暂存里有什么分辨被打断在哪一步（`archive.partial` = 写归档中，`archive.tar.gz` = 写完未验证，`receipt.json` = 已验证待发布），尝试记录的阶段由此推出。
   - **回读验证**：tar → fsync → 一遍流式读：gunzip（CRC / ISIZE）、sha-256、tar 头逐条与暂存清单比对（路径、大小、必需成员都在）、`manifest.json` 字节与写下的相同，读的过程中文件变了也报错（实测一遍 400 MB 用 0.6 秒；`tar -t` 不够，翻一个字节它看不出）。
     **tar 方言**（设计门 S2）：头的遍历认 ustar 的 prefix、pax 扩展头、GNU 的 `L` / `K` 长名与 base-256 大小（macOS 的 bsdtar、Linux 的 GNU tar、Windows 的 tar.exe 各写一种）；Bun 的 `cpSync` 搭暂存时保留扩展属性，bsdtar 因此写出 AppleDouble 成员 `._<名字>`——只有 `<名字>` 本身在暂存清单里时才容忍。
     回读放在新文件 `platform/persistence/archiveReadBack.ts`（RFC-572 锁着 `archive.ts` 的导出与依赖，它保持不变）。
   - **发布**：`receipt.json` 在暂存里写好并 fsync → **不覆盖地**发布归档（`link` 再 `unlink`，目标已存在即失败——`renameSync` 会覆盖同名归档；同一毫秒的两次备份撞名时加序号 `-<n>` 再发布；文件系统不支持硬链接（`EPERM` / `ENOTSUP`）时退回“先查再改名”）→ 回执改名为 `<名字>.tar.gz.receipt.json` → 目录 fsync → 删暂存。提交点是归档以最终名字出现；其后、回执改名之前被杀，由清扫**向前补完**（暂存里还有 `receipt.json`）。
   - **回执**（旁车文件，规范 JSON）：版本、`backupId`、种类 / 族、provider、文件名、大小、`archiveDigest`（`sha256:` 文件字节——与 RFC-715 `fileRestoreOperationJournal.ts:56-60` 的 `artifactDigest` 同值，恢复据此能指出来自哪份备份）、清单摘要（版本、schema 摘要、源代次、迁移身份、appVersion）、
     成员（工作流、技能文件、配置、库、捕获的与**跳过的工作区及原因**）、时间（开始、快照、成归档、验证、发布）、写者（pid、主机）、请求上下文、验证方法与结果、`createdAt`（保留策略按它排序，设计门 N2）；原样拷贝另记 `sourceIntegrity`（`quick_check` 通过 / 失败→取证）、迁移前的 `fromVersion` / `toVersion`、恢复前的 `restoreOperationId` 与配对的另一份（`pairedWith`）。
     回执指的是另一个文件名（归档被改名或复制过）时算“回执不可用”，按没有回执的旧归档对待、做一次校验（设计门 N3）——不算损坏，因为字节对得上的归档恢复的门照样接受。
   - **归档格式不变**：最终文件名与族前缀不变（Settings 与 e2e 读路径，保留策略按前缀分族）；可移植归档仍是清单 v2，原样拷贝仍是清单 v1 与原成员——较早的二进制照读（实测 v0.20.1 忽略旁车回执与隐藏目录，恢复多一个根成员的归档也照常）。
   - **尝试记录**：进程内失败写一条失败的尝试记录（`backups/.attempts/<backupId>.json`，有界，保留最近 50 条）并删暂存；暂存之前就失败的（准备参与方拒绝、打不开库）记在 `requested` 这一阶段；被打断的尝试由清扫转成 `interrupted` 记录。回执改名到位之后备份就已发布且有描述，其后的清理（目录 fsync、删暂存）失败只记警告、不让备份失败（实现门）。
4. **清扫**（`sweepBackupTemporaries`）：守护进程启动时（持锁之后、服务之前：落在 `application/epochBootAdmission.ts` 的启动准入里、RFC-715 的恢复步骤之前——RFC-376 不许在 composition 里放控制流，设计门 N4）、每次备份之前（任何进程）与每小时的保留任务里执行。名字带 pid、写者主机（`attempt.json` 的 `host`）与本机相同且 `pid !== process.pid && !isProcessAlive(pid)`（`platform/execution/local/process.ts:46`）的，或树内最后一次变化已超过 24 小时的（活着的写者一直在改它；“变化”取每个条目修改时间与状态变化时间的较晚者——`tar -x` 把归档里的时间设到解出的条目上，GNU tar 连解包根目录也设，只看修改时间会让旧备份的解包一出来就“过期”、被清扫删掉还在用的计划 / 校验 / 分类 / 检视目录，而每一次设时间本身都是一次状态变化、改不回去，实现门 SF1）：有 `receipt.json` 的向前补完，已发布且回执在位的（只是没清完暂存）静默删去，否则丢弃并记 `interrupted`；
   不带 pid 的旧名字（`.staging-<isoTs>`、`.raw-staging-…`、`.logical-inspect-…`）内最新修改时间超过 24 小时的删去；`.restore-upload/*` 在守护进程持锁启动时全部删去（唯一写者是守护进程自己的 HTTP 入口；RFC-715 在接受时已把上传复制进操作目录 `fileRestoreOperationJournal.ts:5,135-137`，暂存命令无论成败都释放上传 `application/stageRestoreArtifactRelease.ts`）；归档已不在的孤儿回执；
   RFC-715 留下的 `.skills.restore-<pid>.tmp` 与 `config.json.<uuid>.restore-tmp`。此后所有新的临时名字都带 `<pid>-<nonce>`（含检视目录与 RFC-715 的配置临时文件 `…restore-<pid>-<uuid>.tmp`，`infrastructure/postgresqlRestoreGeneration.ts:322`、`infrastructure/local/sqliteRestoreGeneration.ts:77`）；
   **RFC-715 不带 pid 的配置临时文件 `config.json.<uuid>.restore-tmp` 只在持守护进程锁时（或超过 24 小时）清，`.restore-upload/*` 只在持锁时清**（设计门 S7：CLI `backup` 在任何进程里先清扫，若清掉一个并发的 `restore --yes` 正在用的配置临时文件，那次恢复会在配置一步失败）；`backups/` 里不带 pid 的旧名字只可能来自较早的二进制或升级之前的崩溃，按 24 小时的年龄规则在任何进程里清。
   恢复的分类解包从 `$TMPDIR/aw-restore-contract-*`（`bootstrap/epochMigrationEntry.ts:63`）搬到 `backups/.classify-<pid>-<nonce>/`，好让清扫够得着。`backups/` 建不出来的家（调研 P11 那种 `backups` 是普通文件）照旧做不了恢复计划——HEAD 的计划本来就解包进 `backups/.plan-<ms>-<pid>`（SQLite，`platform/persistence/sqlite/systemProviderRestore.ts` 的 `planRestore`）与 `backups/.logical-inspect-*`（PostgreSQL），所以不加退路（设计门 N6 不采纳）。`$TMPDIR` 里旧的残留留给系统清理。
   同一主机上 pid 被复用（容器里的守护进程总是 pid 1）时，清扫判不出自己的旧暂存，靠 24 小时的年龄规则释放；Bun 的 Worker 共用 `process.pid`（设计门 N10）。Windows 上拿不到文件索引时证明不了硬链接，已写好的回执被丢弃而不是补完，归档留下、列为“无回执”（N11）。并发保持允许：每次尝试有自己的 id 与暂存，pid 复用只会让清扫跳过（漏清，绝不误删在用的）。
5. **读者**（都读由回执组成的目录，`infrastructure/local/backupCatalog.ts`）：
   - **目录的分类要便宜**：有回执且大小相符的算已验证（摘要只在发布、恢复的门与 `backup verify` 时整读比对）；没有回执的旧归档由保留任务各做一次 gunzip 校验（每份读一遍，结果写 `<名字>.tar.gz.check.json`，按名字、大小与修改时间作键），于是升级之前留下的截断归档（P3 的情形）也分到“损坏”。
     每次保留任务的校验有预算（设计门 S3）：从新到旧，每次至多 1 GiB / 2 秒，第一份总校验——保留任务跑在维护 Worker 里，暂停、停止与排空等 10 秒就终止 Worker（`platform/background/maintenanceWorkerSupervisor.ts:375-398,425-447`）；单份超过约 6 GB 的旧归档仍可能一次读超 10 秒，碰上排空就下一小时重来，接受。还没校验过的列为“未校验”，按今天的规则对待；名字是 `pre-migration-unknown-*` 的旧原样拷贝（只有损坏分支写 `unknown`，`platform/persistence/databaseProviderRuntime.ts:701-711`）按取证拷贝另列。
   - `doctor`：已验证（其中可恢复的，设计门 N8：只有配置的、取证的不算）/ 无回执 / 损坏的数量、最新的已验证备份、总大小、最近一次失败或被打断的尝试、过期临时项（数量、字节）。
   - 指引（库损坏 `bootstrap/daemonStart.ts:150-177`、schema 漂移 `infrastructure/local/schemaDriftGuidance.ts`）：先列最新的已验证且可恢复的（按种类）；取证、仅文件系统与损坏的另列，从不出现在“Recover with:”；无回执的排在已验证之后。
   - 保留（`application/maintenanceJobs.ts` 的 `backupPrune` → system-operations 的保留决定）：在目录条目上决定；时间取回执的 `createdAt`（无回执的取修改时间）；验证失败的不计入保留数、不自动删；无回执的照旧。
   - 恢复的计划与门：gunzip 校验一遍、有回执时比对摘要，失败答 `restore-artifact-damaged`（指出归档损坏；HTTP 是 400 带 `{error, code}`）；打印匹配的回执（备份 id、验证时间）或“无回执”。
     **校验放在三处、每个装配一个校验器实例**（设计门 S1：分类只在 CLI 做，`main.ts:374`；HTTP 暂存走 `inbound/http/restoreRoutes.ts:68,89` → `stageRestore` → application 的请求，从不分类）：application 的请求路径（算 `digestOf` 之前，`application/restoreOperations.ts:282`）、计划器（`infrastructure/local/localRestoreOperations.ts`）与 CLI 的分类（`bootstrap/epochMigrationEntry.ts`）；
     CLI 把分类用的校验器交给恢复操作，同一个归档只读一遍，校验得到的摘要就是操作的 `artifactDigest`。校验器是实例而不是模块级记忆（RFC-546 不许模块单例）。越过只在 CLI：既有的 `--skip-integrity-check` 今天跳过备份库的 `quick_check`（`platform/persistence/sqlite/systemProviderRestore.ts:143-159`），本 RFC 让它也跳过归档校验；HTTP 暂存今天固定不越过（`inbound/http/restoreRoutes.ts:89`），照旧。
   - 列表：CLI `backup list [--json]`、`backup verify <file|--all> [--deep]`；独立部署的 `GET /api/backup/local` 自有严格合同（托管的合同是托管形状，不复用）；`POST /api/backup` 与 CLI `backup` 加 `backupId`、`archiveDigest`（`system-operations.request-backup.output.v1` 加字段，必填）。这个输出合同托管与独立部署共用（`application/operationDescriptors.ts:206`），托管的协调器用它的备份行填这两个字段（设计门 S6：§0.1 说托管不动，但共享合同一加必填字段，托管的 `POST /api/backup` 就会输出校验失败）。独立部署的列表是自己的一条路由 `GET /api/backup/local`，只在没有托管目录时注册；托管的 `GET /api/backup` 照旧（`inbound/http/backupRoutes.ts:67-80`）。不共用 `GET /api/backup`：平台的操作目录在整个进程里让一条路由只绑一个操作（`platform/operations/catalog.ts` 的 `declareHttpOperation`），两种部署先后在一个进程里组装时（CI 的共享测试进程）就撞上——实现提交 `72e668f6` 的 CI 正是红在这里（§9）。Settings 按 `isGatewayIdentity()` 选托管卡片（`packages/frontend/src/routes/settings.tsx:1774-1779`），不靠探测路由。
6. **迁移前拷贝**（W4）：失败时拒绝启动（fail closed，用户确认），报错说明原因与 `backupOnMigration=false`；代码的意图本来就是拒绝（`bootstrap/daemonStart.ts:330-332` 的注释：缺回滚拷贝的待迁移是致命的，`backupOnMigration=false` 是明确的关闭），错的是文档与报错：任何拷贝失败都给出说明原因的报错（调研 P11 把 `backups` 换成普通文件来制造失败，今天报裸的 `EEXIST`）。损坏分支上取证拷贝失败不得盖掉损坏指引（今天 `databaseProviderRuntime.ts:701-711` 先等拷贝再抛 `DbCorruptionError`，拷贝一抛错指引就不打印）：记日志与失败的尝试记录，照样抛损坏错误、打印指引。去重：同一个损坏库（大小、修改时间、摘要相同）的取证拷贝已存在且已验证时不再写新的。
   保住降级路径：新二进制升级较旧安装时写下的 `pre-migration-<from>-<to>-…`（清单 v1）可由较旧的二进制 `restore … --yes --no-migrate` 恢复（调研 P9）。验证分三层（设计门 S5：只靠仓内的真二进制用例，它在 CI 里哪儿也不跑）：
   - **push CI**：一条钉住格式的用例——原样拷贝的成员与清单 v1 的字段按较早二进制的读取器所需手写成预言（不从被测的写者生成）；
   - **发布升级门**（`scripts/release-upgrade/verify.ts` 的 `verifyCase`，夜间与发版都跑）：SQLite、epoch-2 的源版本、候选启动时写下了迁移前拷贝的用例，在候选的断言之后停机，用源版本的旧二进制 `restore <拷贝> --yes --no-migrate`、启动，断言健康、API 投影与升级之前抓的相同；
   - 仓内按环境变量门控的真二进制用例（`AW_TEST_OLDER_BACKEND_MAIN`），留给本地复核。
     被打断后续做的 RFC-715 恢复，复用回执里 `restoreOperationId` 相同、已发布且已验证的那一对恢复前拷贝，不再写第二对（设计门 N5；续做之前活状态没有变过：冷的操作开着时启动被拒，暂存的在服务之前应用）。
7. **落位**：备份的用例与策略从 `platform/persistence/sqlite/systemProviderBackup.ts`、`platform/background/providerBackupScheduler.ts`（保留与迁移前策略）、`modules/system-operations/infrastructure/legacyPlatformRecoveryAdapter.ts`（剩下的备份一半）搬进 system-operations；
   legacy 适配器删去；platform 只留中性机制（定时器、tar、回读、不覆盖的发布与 fsync、VACUUM worker，以及 SQLite 代次的 provider 名检查——它留在 SQLite 的 platform 层，挪出去会变成一处按 provider 名的分支，RFC-359 W5-T19 不许）；迁移前拷贝经注入的端口触发（platform 的启动准备不再自己决定策略）；
   生产代码里删去只有测试用到的路径（调度器的内部清理模式；`restorePortableDatabaseBackup` 挪进测试助手）。
   两条定时路径各自调用的准备参与方保持不变（SQLite 定时不调手动那条的预备参与方，`tests/rfc426-scheduled-backup-source.test.ts:39` 锁着）。
8. **文档**：`docs/disaster-recovery.md` §1.2、§1.3、§6、§7、`docs/release-upgrade-rollback.md`（“日常轮转”一条同样说手动与 `pre-*` 不自动删）与配置注释（`packages/shared/src/schemas/config.ts:310-312`）按实际行为改正（两族各保留 10 份、`backupIntervalMs=0` 时轮转照跑、迁移前拷贝失败拒绝启动）；
   降级一节补一句：较早的二进制不认 `backup list` / `backup verify`，会把它们当成 `backup`、写出一份完整备份（设计门 N7）。内容时间界（`infrastructure/local/contentBackupHorizon.ts`）照旧把损坏与无回执的归档也算上——保守、不丢东西，按回执决定留到以后（§5，设计门 N9）。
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
- **入站**：CLI `backup`（输出加字段）、`backup list`、`backup verify`；HTTP `POST /api/backup`（加字段）、独立部署的 `GET /api/backup/local`；Settings 不变（可选的列表留到以后）。
- **前端**：创建备份的结果显示备份 id（两种语言），复用既有组件。

## 3. 测试策略

- **真实进程的杀点矩阵**（两个引擎，迁移层，RFC-627）：W1～W5 在暂存中、写归档中、回读中、发布与回执改名之间被杀；之后最终名上没有截断归档、清扫补完或丢弃并记 `interrupted`、下一次备份照常。
- **缺陷回归**：P1（截断不出现在最终名）、P3（保留不删好备份；升级之前留下的截断旧归档经一次校验后分到“损坏”、不计入、不删）、P2b / P12（指引只推荐可恢复的已验证备份、取证拷贝去重）、P13（损坏归档被恢复拒绝、`--skip-integrity-check` 越过）、P11（迁移前拷贝失败的明确报错）、P9（降级路径：较早二进制恢复迁移前拷贝）。
- **单元**：domain（阶段、身份、回执与记录的 schema、目录分类、保留决定、指引排序、去重）；发布（回读抓截断与翻转、不覆盖、撞名加序号、不支持硬链接时的退路、向前补完）；清扫（带 pid / 不带 pid / 别的主机 / 年龄阈值 / 孤儿回执 / `.classify-` / `.restore-upload`）；损坏分支上拷贝失败照样打印指引。
- **读者**：`doctor` 的分开报告；保留在有截断与损坏归档时的决定；`backup list` / `verify [--deep]` 与 `GET /api/backup/local` 的合同（托管部署不注册它）；`POST /api/backup` 加字段；恢复的门在 CLI 与 HTTP 暂存两条路上的拒绝与 CLI 越过。
- **兼容**：较早二进制的清单读取器读新归档；旁车回执与隐藏目录被较早的读者忽略。
- **守卫**（登记 guard-manifest）：最终名只经不覆盖的发布写出（没有写者直接 `tar` 到 `backups/` 顶层的 `*.tar.gz`）；新的临时名字都带 pid；platform 不再有备份策略；legacy 适配器不再存在；启动清扫在 RFC-715 的恢复步骤之前。
- **要随改的守卫与账本**（设计门 S4，模拟里逐个红过）：RFC-359 W5-T19f 测试引擎账本、RFC-329 MCP 面账本（`GET /api/backup/local`）、RFC-546 模块单例、RFC-359 W5-T19 provider 名分支、RFC-572 `archive.ts` 的导出与依赖锁、RFC-254 platform 面（文件身份比较用 `assertSameFileIdentity`、路径用 `posix`）、RFC-517 `fileDatabaseProviderBoot.ts` 的 import 钉、RFC-524 调用形状锁、
  `test-suite-policy` 的 `ALLOWED_SKIP_COUNTS`（两条门控的跳过）、RFC-223 与 RFC-346 的源码锁、W5-T17 provider 文件账本、W8 能力对账本、RFC-213 持久化守卫（改查 fsync → link → 目录 fsync 的顺序）、RFC-346 消费者清单、`architectureReport` 的 W9-E 兼容清单、后端共享池、RFC-627 迁移层模式、guard-manifest 行；
  恢复一致性 ⑦ 与 RFC-349 管理员恢复用例里不是 tar.gz 的占位换成真归档。
- **降级路径**：push CI 上钉住格式的用例；发布升级门里的旧二进制恢复步骤（§0 第 6 条）。
- **随改**：`tests/backup.test.ts`、`rfc213-raw-snapshot`、`rfc213-backup-retention`、`rfc311-backup-*`、`rfc426-scheduled-backup-source`、`rfc213-boot-integrity`、`rfc213-pre-migration-backup`、`rfc349-postgresql-provider-backup`、托管备份用例（加一条真实构建者的用例）、`rfc346-system-operations-*`；
  nightly e2e 的 OPS-011、OPS-018、OPS-027、OPS-030、OPS-043（植入真归档）与 Settings 用例（改用 testid）的措辞与植入文件；收工前手动 `workflow_dispatch` 跑一次 `e2e-full-nightly`（`docs/dev-gotchas.md` 的 nightly 一条）。

## 4. RFC-294 演进

- system-operations：备份的阶段、身份、目录与策略归 domain / application；发布、目录与清扫归 `infrastructure/local`；legacy 适配器删去。
- platform：只留中性机制（定时器、tar、回读流、不覆盖的发布、VACUUM worker）；启动准备经端口调迁移前拷贝。
- 不新增跨 context 内部 import、不新增 facade；没有需要呈用户确认的偏离（能力影响已确认，proposal §4）。

## 5. 偏离与余项

- **W9-E 下一批**：归档成员（工作流、技能 → resource-catalog；工作区捕获与 `reconstructWorktrees` → task-execution 与 source-control；技能载荷检查 → resource-catalog）作为备份与恢复两侧的 owner 参与方，收窄 RFC-317 的表归属例外（`tests/architecture/rfc317-table-ownership.test.ts`）；
  托管（RFC-370）的对齐项（发布 `ready` 之前回读对象、同一纪元的孤儿 `building` 行、`retire(id)` 接线、目录验证只 `stat`、Job 输出）。
- PostgreSQL 在启动 schema 升级之前的检查点（今天没有，`databaseProviderRuntime.ts:880-901`）；由回执决定内容释放的时间界；默认深度验证；Settings 的本地备份列表。
- Windows（`tar.exe`、目录 fsync、`link` 语义）与断电级别的行为。

## 6. 设计门（2026-12-17，本会话派生的只读 subagent，只审功能）

- **方法**：在自己的 scratch 副本里按本文把整个 RFC 实现了一遍（生产、用例、夹具、账本、池、前端、文档、nightly spec；13 个提交，补丁 122 个文件 +7954 / −1555，在 `ca0350a2b` 上 `git apply --check` 通过），两个引擎上真实进程重跑调研探针 P1～P14 与新协议各阶段的杀点，量门禁的前后，做变异。
- **结论**：通过，带 7 条应改、11 条小项，没有阻塞；§0 的裁定在两个引擎上整体实现后成立，AC-1～AC-7 在真实进程上全部翻转。应改与小项都已并入 §0 / §3：
  - S1 恢复的校验只放在 CLI 的分类前，HTTP 暂存绕过它 → 三处、每个装配一个实例；S2 回读的 tar 方言与 AppleDouble；S3 旧归档校验没有每次的上限 → 预算；S4 文中没列的 17 处守卫与账本；S5 降级用例在 CI 里哪儿也不跑 → 三层；S6 托管走共享的输出合同 → 托管填字段；S7 RFC-715 不带 pid 的临时项没有清扫规则 → 带 pid，旧名字只在持锁时清。
  - N1 `archive.partial`；N2 回执的 `createdAt` 与 `pairedWith`；N3 回执指着别的文件；N4 启动清扫的位置；N5 续做的恢复复用恢复前拷贝；N6 分类解包退回 `$TMPDIR`（不采纳：HEAD 的计划本来就在 `backups/` 里解包）；N7 较早二进制把新动词当 `backup`；N8 doctor 的“可恢复”数；N9 内容时间界照旧；N10 pid 复用；N11 Windows 没有文件索引。
- **实测**（门的副本，`ca0350a2b` 对候选）：
  - 探针：P1 / P1-main / P2a / P2b / P3 / P3b / P6 / P7 / P11 / P12 / P13 全部翻转到 proposal §6 的行为；P9 的降级路径（v0.20.1 `--yes --no-migrate` 恢复候选写下的迁移前拷贝并启动）9.5 秒通过；较早二进制（v0.20.1 与 HEAD 各当一次）忽略回执、`.attempts` 与暂存。
  - 杀点矩阵：SQLite 18/18（69.5 秒）、PostgreSQL 10/10（70.5 秒）——W1～W5 在暂存、暂存完、成归档、回读中、回读完、回执就位、发布之后，以及 tar 写到一半（整组进程与只杀主进程）。
  - 代价：400 MB 的备份 SQLite 8.32～8.47 秒 → 9.03～9.05 秒（+7.6%），PostgreSQL 9.83～9.84 秒 → 10.39 秒（+5.6%）；回读 0.64 秒 / 400 MB。
  - 门禁：tsgo、lint、format、`lint:promises`、depcheck（0 违规）、`architecture-report --gates`（只差 SHA 一行）、全部 guard-manifest 文件与 `tests/architecture`（461 个文件 4173 / 14 / 0）、RFC-627、test-suite-policy、RFC-662、RFC-349 功能证据、前端 23 个文件都过；备份、恢复、纪元切换、提供方迁移、托管、doctor、守护进程的 77 个文件两个引擎 1419 / 3 / 0（HEAD 72 个文件 1360 / 3 / 0）。
  - 变异 45 个：42 个第一轮就被抓；M18、M19（不覆盖的发布与撞名加序号）、M42（每次备份先清扫）补了两条用例后全抓。抓到它们的都是默认分片里的单元或源码用例（push CI 就跑）；杀点矩阵只在完整档与夜间跑，不是任何一个变异的唯一抓手。
- **门顺带发现（不属本 RFC）**：夜间 e2e 的 OPS-019 两条在 HEAD 上就红——RFC-715 改了 `--stage` 的措辞与落盘布局、冷恢复写进新代次，用例没跟上（push 档不跑 `@nightly`）。归属 RFC-715、由本会话修：`e3351066f`（本地以 HEAD 的 e2e 二进制跑整个 spec 7/7 通过），记入 RFC-715 design §9。

## 7. 集中验证（2026-12-18；共享主树，在 `236174abc` 上）

- **候选**：设计门的模拟补丁（122 个文件）并入共享主树，本会话逐文件读过生产代码后补上 N5（续做的恢复复用本次接受之后发布的恢复前拷贝）、N8（doctor 的“其中可恢复”数）、S5（push CI 钉住原样拷贝的格式、发布升级门的降级步骤与它的选取用例）与两处文档；N6 不采纳（HEAD 的计划本来就在 `backups/` 里解包）。冻结后集中验证；验证与实现门（§8）的修正之后终稿 128 个文件（+8,686 / −1,570），即 `72e668f6c`。
- **静态**：tsgo（全部包）、lint（含 repo-ui 与 `lint:promises`）、format:check、depcheck（5,147 个模块，0 违规）都过；发布工具（`scripts/release-upgrade`、`.github/scripts/release-upgrade.test.ts`，只在发布与夜间跑）：prettier、eslint、`tsc`（tsgo 不认这份 tsconfig 的 `baseUrl`，与本 RFC 无关）、策略用例 26 / 26。
- **后端 SQLite 全量**（`--isolate --randomize`，四块并行，每块独立 home 与临时目录；两个内存重的语料单元单跑）：3,402 个文件，29,482 通过 / 182 跳过 / 4 失败，四个都是候选的：
  ① RFC-716 W5 的杀点用例仍按“续做再拍一对”断言——N5 之后只留一对（改断言，并核对复用的就是被杀时已发布的那一份）；② RFC-370 的源码锁要求调度器的 `pruneMode:'external'`——调度器已没有清理模式，锁改为“不带保留参数、结算后唤醒 `backupPrune`”；
  ③ RFC-399 的维护任务对拍拿垃圾字节当归档——一次校验把它们分到损坏、不计入，改用完整归档并断言新增的计数；④ RFC-349 的提供方完整性守卫抓到备份的 domain 与端口手写了 `'sqlite' | 'postgresql'`——改从 `DATABASE_PROVIDERS` 推出。
  修后复跑受影响的 19 个文件 160 / 11 跳过 / 0；guard-manifest 的全部守卫与 `tests/architecture`（461 个文件）4,173 / 14 跳过 / 0。
- **PostgreSQL**（两个引擎，一次性 tmpfs 容器）：备份、恢复、保留、托管、提供方与 RFC-716 的用例 23 个文件 220 / 0（含 PostgreSQL 杀点矩阵）。
- **前端**：备份卡片、设置、恢复界面、托管备份与 i18n 24 个文件 225 / 0。
- **e2e**（候选的 e2e 二进制在 scratch 副本里构建——共享主树的 `dist/` 别的会话也在用；副本与候选逐文件核对一致）：改动的 5 个夜间 spec 44 / 0（含 OPS-019 两条与 doctor 的新措辞）。
- **发布升级门的一个真实用例**（scratch 副本里构建的候选生产二进制、v0.20.1 的发布资产）：`v0.20.1 sqlite` 通过，36 秒——候选把它从 20 升到 29、续完迁移来的评审与提问、跑完新任务、重启、doctor，之后新加的降级步骤：v0.20.1 `restore pre-migration-20-29-….tar.gz --yes --no-migrate`、启动、API 投影与升级之前相同（AC-5 的真二进制证据）。

## 8. 实现门（2026-12-18；派生只读 subagent，只审功能；在候选的精确副本上，128 个文件）

- **结论**：通过，带 2 条应改与几条小项，没有阻塞；设计 §0（S1～S7、N 项处置）与计划 T1～T8 逐项对过。
- **应改（均已修）**：
  - SF1 清扫把还在用的解包目录当过期删掉：年龄规则先于 pid 判断、只看修改时间，而 GNU tar 把归档里的时间设到解出的条目与解包根目录上——两天前的备份一解开就“24 小时没写”，保留任务、每次备份之前与启动时的清扫会删掉活着的计划、校验、分类、检视与 `verify --deep` 目录（连清扫者自己的）。改为取修改与状态变化时间的较晚者（设时间本身就是状态变化、改不回去）；补用例（GNU tar 的落盘状态：条目与根目录都是旧时间、写者活着 → 不删）；两条靠回拨修改时间模拟过期的用例改用清扫的时钟。
  - SF2 设计门 N3 没按设计落地：回执能解析但指着别的文件时，目录不读那份一次性校验——保留任务每次都重读、截断的改名副本一直算“无回执、可恢复”（还会被 Recover with 推荐），`backup verify` 把完好的改名副本报成“与回执不符”。改为回执不指本文件时读校验、`verify` 把它当无回执；补用例。
- **小项（均已处理）**：回执到位之后清理失败不再让备份失败，清扫对已发布的暂存不再记“被打断”（新检查点 `backup-receipt-published` + 用例）；暂存之前就失败的尝试记在 `requested` 阶段（用例）；PostgreSQL 协调器上无效的 `scheduledPreparation: true` 去掉（抽出 `createLocalBackupPort`）；补三处用例缺口——N5 的 `acceptedAt` 接线（取消后再请求同一份备份要拍新的一对）、HTTP 400 的 `code` 字段（含翻一个字节的上传）、降级选取的回执名 / 归档存在 / 新者优先。
- **门报告的行为差异**：托管的构建者经同一发布、上传之前回读（已记入 §0 第 1 条）；N6（每个 CLI 恢复动词需要可写的 `backups/`——HEAD 的计划本来就要）。
- **门的测量**：RFC-716 用例与 SQLite 杀点矩阵 18 / 18、PostgreSQL 杀点矩阵 10 / 10；对着 v0.20.1 源码的门控降级用例 1 / 1（9.5 秒）；覆盖改动代码的 199 个文件 2,009 / 31 跳过 / 0，其中有 PostgreSQL 矩阵的 59 个 944 / 0；设计 §3 列的守卫与账本 16 个文件 197 / 0；发布工具 26 / 0；前端 13 个文件 125 / 0；变异 33 个：25 个被抓、2 个等价、6 个存活（即上面补的用例缺口）。
- **修后本会话复验**：受影响的 29 个文件 263 / 11 跳过 / 0；发布工具 26 / 0；全部守卫 461 个文件 4,173 / 14 / 0；PostgreSQL 24 个文件 231 / 0；对修正做的 11 个变异全部被抓（含门里存活的 `acceptedAt` 接线、HTTP `code` 与选取的三处）；门里存活的 `>=` 边界由 Done 提交补的同一毫秒用例抓住（变异复核）。

## 9. CI 与验收的证据（2026-12-18）

- **实现 `72e668f6`**：主 CI run 50218286145 红在后端分片 4/4（另一格是汇总的 `CI required`）——33 条“应用生命周期”用例同一瞬间失败，第一条报 `GET /api/backup: already bound to operation …`。
  平台的操作目录在整个进程里让一条路由只绑一个操作，本 RFC 让 `GET /api/backup` 按部署绑两个操作；CI 把可共享的文件编进同一个进程跑，两种部署的应用先后组装就撞上（本机全量按文件隔离，看不到）。
  其余 26 个作业通过：迁移层 8 片（两个引擎的杀点矩阵）、真实 PostgreSQL、三个平台的 Playwright e2e、静态扫描（含 gitleaks）。本 RFC 的缺陷。
- **CI 修复 `c4135b15`**：独立部署的列表改走 `GET /api/backup/local`（§0 第 5 条），补路由用例；本机按 CI 的跑法把组装应用的文件放进一个进程，修前 33 败、修后 0 败。其主 CI run 50221215645：后端全过；
  Playwright e2e 在 macOS、Ubuntu 1/4、Windows 2/2 确定地失败——OPS-020（`e2e/ops-local-recovery.spec.ts:226`）仍读 `GET /api/backup`，得 404（修复漏扫了 e2e，`docs/dev-gotchas.md` 那条“在 e2e/ 里扫一遍旧路径”没用上）。本 RFC 的缺陷。
  同一 run 的 Ubuntu 3/4 另有 `e2e/rfc396-graph-care-repair.spec.ts:411` 两次失败（焦点回到“补充 MR 观察”按钮的断言超时，`:964`）：同一提交在 macOS 上通过，父提交 `72e668f6` 的 run 全部通过，两个提交都没碰图谱与评审界面，
  该用例最近一次改动（`4622353b`，RFC-701）正是这一步的焦点时序——不属本 RFC，证据记在这里与 `docs/audit-backlog.md`，未改动。
- **CI 修复（二）`b53bb698`**：OPS-020 改读新路由；本地以 `c4135b15` + 本改动构建的 e2e 二进制跑改动过的 5 个 spec 44 / 0。
  其主 CI run 50223537432 **全绿**：28 个作业通过、3 个按档跳过（完整档）——后端 4 片、迁移层 8 片（两个引擎的杀点矩阵）、真实 PostgreSQL、三个平台的 Playwright e2e（Ubuntu 3/4 那条图谱用例这次通过）、静态扫描。
- **AC-17**（RFC-294 plan §7.1“物理恢复与诊断”的备份部分，2026-12-22 对账补记）：发布之前回读，不符就不发布；遇同名归档失败、不覆盖；真实进程的杀点矩阵逐阶段中断（SQLite 18 例、PostgreSQL 10 例，`rfc716-backup-kill-matrix` 与 `-postgresql`），没有验证完成就没有成功的回执。
- **验收**：
  - AC-1：两个引擎的真实进程杀点矩阵（SQLite 18 / 18、PostgreSQL 10 / 10；本机、实现门与 CI 迁移层都跑过）。
  - AC-2：`rfc716-backup-publication`（回执摘要与文件字节、恢复操作的 `artifactDigest` 同值；回读失败不发布、留失败记录）。
  - AC-3：`rfc716-backup-readers` 与 `rfc213-restore-route`（读者只认已验证的；损坏归档在 CLI 与 HTTP 两条路上被拒、HTTP 400 带 `code`，CLI 可越过）。
  - AC-4：`rfc716-backup-readers` 的保留用例（P3 翻转）、`rfc716-pre-migration-copy` 与杀点矩阵 W4（同一个损坏库只留一份取证拷贝）。
  - AC-5：`rfc716-pre-migration-copy`（说明原因的报错、损坏分支照样打印指引、push CI 上的格式钉）；发布升级门的真实用例 `v0.20.1 sqlite` 在本机通过（§7），每晚的发布升级门对登记的每个 SQLite 版本都跑这一步。
  - AC-6：`rfc716-backup-readers` 的 CLI 用例、`backup.test.ts` 与 `rfc370-v3-standalone-backup-request`（`GET /api/backup/local`）。
  - AC-7：设计门在真实进程上核过较早的二进制（v0.20.1 与 HEAD）忽略回执、`.attempts` 与暂存；发布升级门的降级步骤里 v0.20.1 恢复了旁边带着回执的迁移前拷贝。
- 补记（2026-12-18，发布升级夜间 run 50311524471，`85558fb9`）：降级步骤在 CI 里的第一次真实证据——抽看的两个 Linux 分片里每个 `chain` 用例都记下 `downgrade-restored:pre-migration-20-29-….tar.gz` 与 `downgrade-projections-equal`（较早的二进制 `restore … --yes --no-migrate` 恢复候选写下的迁移前拷贝、服务的状态与升级前相同）；单版本的 sqlite 用例记 `downgrade-restore-not-applicable`（经纪元自动升级的家目录没有迁移前拷贝）。同一 run 的 Windows 校验红在检出表达式（与本 RFC 无关，见 `docs/audit-backlog.md`）。
