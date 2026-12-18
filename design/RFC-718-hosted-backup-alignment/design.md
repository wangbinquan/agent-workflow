# RFC-718 技术设计：托管备份与恢复对齐（W9-E 第四批）

路径相对 `packages/backend/src`，另注明的除外。调研：RFC-717 的同一轮（只读 subagent，origin/main `8bb0cc3fd`，报告 §3 与探针 `w9e3-probe-hosted-catalog`、`w9e3-probe-hosted-builder`，存于会话 scratch）；本文只取结论与依据。

## 0. 本次裁定（按用户 2026-12-04 授权；(a)～(e) 经用户 2026-12-18 成组批准，proposal §4；设计门 2026-12-18 的结论已折入，§5）

1. **(a) 读回放进发布协议**：`platform/content/hostedObjectPublications.ts` 的 `HostedObjectPublishOptions` 加可选的 `readBack(receipts)`，在每次传输与它的上传回执比对之后、把发布标成 ready 并执行 `commit` 的围栏事务之前调用（空批不调）；它抛错时发布停在 `pending`，备份走既有失败路径（行 `failed`、发布 `releasing`，维护在放弃窗口之后解除钉住）。
   托管备份传入的读回是**完整下载一次、核对摘要与大小**：`objects.open` 流式下载、客户端在流结束时按上传回执核对 SHA-256 与大小（`platform/crewstation/objectStorage.ts`），字节丢弃，不落临时文件、不做 gzip / tar 遍历。
   理由（设计门实测）：上传前本地归档已由 RFC-716 的一遍读回核过，摘要相同即字节相同；对下载再做 gzip / tar 遍历不增加保证，却要多占一份归档大小的磁盘（托管 Pod 的临时存储）与约九成的读回 CPU。失败的码是 `backup-read-back-failed`（备份操作错误，不是 HTTP 映射的领域错误）。
   不取“两阶段提交”（先记 `objectId` 再翻 `ready`）：那会把发布与目录的原子翻转拆成两步，还要给 `building` 行加 `objectId` 与恢复时的归一。装配里 `objects` 由 `Pick<…, 'stat'>` 改为 `Pick<…, 'open'>`（`stat` 不再有使用者，`composition/crewstationDatabaseBackups.ts`）。
   `POST /api/backup` 随之多等一次下载（实测 54 MB 的归档多 1.2 秒；前端 300 秒、守护进程 255 秒空闲的上限是既有的）。
2. **(b) 验证下载并检查整个归档**：`infrastructure/crewstation/databaseBackupCatalog.ts` 的 `verify` 改为下载到一次性目录、用 RFC-716 的一遍读回（`platform/persistence/archiveReadBack.ts`：gzip CRC 与长度、tar 遍历）并取出 `manifest.json` 与 `hosted-backup.json`，
   检查托管恢复会接受的形状（清单 v2、PostgreSQL、不含工作区、无原始 SQLite、规范的托管旁车、清单与旁车一致，同 `databaseRestoreArtifact.ts`），再与目录行比（备份 id、种类、`schemaDigest`、`sourceGenerationId`、`contents`）。下载与读回共用一个助手（`databaseBackupReadBack.ts`）。
   错误映射：对象缺失（平台 404）→ `backup-archive-unavailable`（不变）；下载内容与回执不符（**含今天 `stat` 的事实不符，原报 unavailable**）、gzip / tar 坏、不是托管归档、清单与行不一致 → 新码 `backup-archive-damaged`（409）；其他平台与网络错误照旧上抛。
   成功结果的形状不变（8 个键）；`packages/shared/src/schemas/hostedBackup.ts` 的注释与锁定今天行为的用例（`tests/rfc370-hosted-backups.test.ts`）随改；前端经 `ErrorBanner` 显示新码（`errors.backup-archive-damaged` 与提示，中英）。并发的验证各自下载（用户触发，不做单飞）。
3. **(c) 心跳与时限**：构建者在 `building` 期间每 30 秒以围栏更新续 `updatedAt`（`WHERE id = ? AND state = 'building'`；0 行即判这行已被别处判失败，在上传之前停下构建），定时器用 `platform/background/intervalTimer.ts` 的 `startInterval`（RFC-529：`architecture/counts.json` 的 `direct-setinterval-sites` 上限 7，业务模块不直接 `setInterval`）；续写失败下一拍再试。
   `recover()` 是一条带条件的 `UPDATE`：`building` 且（别的纪元，或 `updatedAt` 早于 10 分钟）→ `failed` 并释放发布，条件由更新本身复核（活的构建者刚续过的行不动）。不加列、不加迁移。维护 Worker 自己的实例走同一规则，心跳新鲜的行不会被它判失败。
   失败时的清理写在进程内重试（共 3 次，间隔 1 秒、2 秒），仍失败就留给心跳超时。时钟是同一进程的 `Date.now()`；别的纪元由纪元规则兜住。
   **目录读取把心跳超时的 `building` 行呈现为 `failed`（纯读）**，不在目录里执行 `recover()`：`GET /api/backup` 是 standby 也允许、不带执行组的查询（`inbound/http/backupRoutes.ts`），写库要围栏（实例不 active 时抛错，`deploymentDatabase.ts`），且设置页在有 `building` 行时每 3 秒轮询（`HostedBackupCard.tsx`）；“创建”只被列出的 `building` 行禁用，呈现为失败即解开。下一次请求或修剪在库里判失败。
   余项：心跳证明进程活着、不证明在推进（挂住但活着的构建者一直续）；构建期间写库冻结超过 10 分钟会使这次构建失败（可重试）；交接时旧纪元的 `building` 行在目录里最多显示 10 分钟（目录不知道纪元；今天要等下一次修剪或请求）。
4. **(d) 回执由事实推出**：托管恢复在定稿时把跑过的 owner 归一（名单与计数）记进 `hosted-restore` 回执（`infrastructure/crewstation/epoch2RestoreReceipt.ts` 的 `HostedEpoch2RestoreReceipt`，新增可选字段 `normalization`）。回执的读者不是严格 schema（`JSON.parse` 加对解析值的摘要，`epoch2RestoreReceipt.ts`），
   回滚到旧二进制照读（设计门用 HEAD 的二进制对候选恢复的库实测：读回执、摘要过、验证 Job 打印常量回执、恢复 Job 视为已定稿）。
   `verifyHostedDatabaseRestore`（`infrastructure/crewstation/databaseRestoreVerification.ts`）要求名单含 **bootstrap 为恢复 Job 绑定的每个 owner**（今天 = task-execution；由 `bootstrap/deployment.ts` 交入 `requiredNormalization`，system-operations 不写死 owner 名）；“跑过”指名单里有它，计数可为 0。
   不满足时以 `hosted-restore-normalization-missing` 失败：不打印回执行、退出码 1、原因进 stderr；CrewStation 记一次 `failure: 'exit'` 的可重试失败（不读日志）。满足时回执行与今天逐字节相同（`version: 1` 的五个字段，恰好一行）。
   旧形状的回执照读但不再通过验证——在同一个 CrewStation 恢复操作里不会出现（恢复 Job 与验证 Job 跑同一个镜像）。
   恢复 Job（`restoreCrewStationDatabaseFromEnvironment`，`infrastructure/crewstation/crewstationDatabaseRestore.ts`）保留恢复结果并打印一行：`hosted restore: restored operation=… generation=… backup=… restored=true normalized=<owner>:<计数>,…`，
   已定稿时 `hosted restore: already finalized … restored=false normalized=none`，续做时加 `resumedFrom=activated`；CrewStation 不解析恢复 Job 的标准输出（只看退出状态，`modules/release/adapters/k8s/databaseRestoreJobs.ts`），迁移 Job 只找自己的标记行，多一行无碍。
5. **(e) 删除**：装配交出 `retire`（`composition/crewstationDatabaseBackups.ts`），托管部署独有的 `DELETE /api/backup/:backupId` 绑定 `system-operations.delete-hosted-backup.v1`：命令，权限 `backup:run`（与创建备份相同），执行组 `maintenance`（standby 答 503），输出 `{ backupId, state: 'released' }`（共享的 `HostedBackupDeletionSchema`）；
   操作目录登记、合同登记表（`tests/contracts/registry.ts`）加一条。**不进 MCP 面账本**：RFC-329 的守卫只量独立部署挂出的路由，给没挂出的路由记一条会被判为过期（今天托管独有的 `GET /api/backup`、`POST …/verify` 也不在账本里）。
   `retire` 先查存在：今天不存在的 id 答 `backup-not-ready`（409），改为 `backup-not-found`（404）；恢复来源 → `backup-restore-source-protected`、未完成 → `backup-not-ready`（409）不变。独立部署没有这条路由（404 `route-not-found`）。
   设置页托管备份卡片只给已完成且不是恢复来源的行加删除（`.btn--sm .btn--danger`），确认走公共的 `ConfirmDialog`（danger），错误显示在对话框里，删除之后刷新目录，standby 时禁用；中英文案（`backup-not-ready` 的提示改为“验证或删除”，补 `backup-restore-source-protected` 的文案）。

## 1. CrewStation 一侧的合同（本会话读 `/Users/wangbinquan/dev/proj/CrewStation`，`bb5387ad`）

- 验证 Job 的日志里必须**恰好一行** `CS_DATABASE_RESTORE_RECEIPT=`，日志总长不超过 64 KiB，JSON 按 `DatabaseRestoreVerificationSchema` 严格解析（`packages/contracts/api/data/databaseRestore.ts:29-31`：`version: 1`、`backupReferenceDigest`、`schemaDigest`、`complete: true`、`autoResumeSuspended: true`，`z.strictObject`）；
  不符即 `receipt-invalid`，是一次可重试的失败尝试（`modules/release/adapters/k8s/databaseRestoreJobs.ts:24-32`）。
- 恢复 Job（`database-restore`）只看 Job 的终态与退出码，不读日志；迁移 Job 读日志找自己的标记（`databaseMigrationLogs.ts` 的 `parseMigrationMarker`）（`databaseRestoreJobs.ts:93-101`）。
- 未能从源码确定：同一实例能否以同一纪元重新取得所有权（调研 §7）；(c) 的心跳规则不依赖它。

## 2. 落位（RFC-294）

- system-operations：托管备份、目录与恢复验证（`infrastructure/crewstation/…`）、装配（`composition/…`）、路由（`inbound/http/backupRoutes.ts`）。
- platform/content：发布协议加中性的 `readBack` 钩子（任何托管对象发布都可用），不认识备份。
- platform/persistence：复用 RFC-716 的读回机制，不改。
- frontend：设置页托管备份卡片的删除与验证结果文案（复用 `Dialog`、`.btn`、`ErrorBanner`）。
- 不新增跨 context 的边；不新增 facade。

## 3. 测试策略

- (a)：对象存储夹具返回被改过的内容 → `failed`、无 `ready` 行、对象释放；正常 → 读回一次后 `ready`（两个引擎，`tests/helpers/rfc370Objects.ts` 可供改过的下载）。真实构建者的集成用例（PostgreSQL）随改。
- (b)：缺失 → `backup-archive-unavailable`；内容不符、gzip 坏、tar 坏、清单与行不一致 → `backup-archive-damaged`；完好 → 与今天形状相同。
- (c)：构建失败且清理写失败 → 超时前 `backup-in-progress`、超时后接受且旧行 `failed`；心跳新鲜的行不被另一个实例（维护 Worker）判失败；心跳更新 0 行时构建失败；目录读取在超时后显示失败。
- (d)：空的 owner 归一集合 → 验证 Job 失败、无回执行；正常 → 回执逐字节与今天相同；旧形状的 `hosted-restore` 回执照读；恢复 Job 打印的结果行区分恢复与重复。
- (e)：删除已完成 → `released`、对象释放；恢复来源 → 受保护；未完成 → 未完成；不存在 → 404；独立部署无路由；合同登记、MCP 面账本、操作目录唯一；前端卡片的删除与确认对话框（Vitest，按角色断言）。
- 守卫：RFC-317、RFC-562、操作目录（一条路由一个操作）、`api-contract-coverage`、前端公共组件约束。
- **(d) 在推送档也有行为用例**（设计门 should-fix 5：今天 Job 级的恢复与验证只在迁移层 `rfc370-m3-hosted-database-restore.integration` 里跑，`mode=full` 与夜间才有）：`rfc718` 用例文件的 PostgreSQL 一半在进程内恢复一份托管归档并验证——回执记下归一名单、缺 owner 时验证失败、成功回执的五个字段逐字节；恢复 Job 结果行的格式化是纯函数，单测加源码锁（迁移 Job 打印它）。
- 随改的钉与账本（设计门实测）：`rfc370-hosted-backups` 的夹具（构建接缝写真归档、“一个构建槽”的行用新鲜的 `updatedAt`）、合同登记表（+DELETE）、RFC-662 预言（`backup-archive-damaged` 409 两处、`backup-archive-unavailable` 409 2 → 1、`backup-not-found` 404 1 → 2）、RFC-518 的导出钉（结果行的格式化若在 `crewstationDatabaseRestore.ts`）、`scripts/ci/backend-shards.ts` 的 `TEST_BACKEND_POSTGRESQL_FILES`（+`rfc718` 文件）与共享池同步、`overlay-ux-inventory` 里 `HostedBackupCard` 的对话框计数 1 → 2；新用例不点名 `PostgresqlLogicalSource`（RFC-359 覆盖对等账本）。

## 4. 偏离与余项

- 托管恢复较旧 schema 的备份、独立部署与托管恢复安装合一、`contents.skills` 口径：非目标（proposal §3）。
- 同一实例以同一纪元重新取得所有权的行为未从 CrewStation 源码确定；(c) 不依赖它。
- RFC-329 的 MCP 面守卫在同一进程里先组装过托管 HTTP 时报 “declared operation has no mounted binding: system-operations.hosted-backup-catalog.v1”（操作目录是进程级的，守卫只把路由表放进作用域）：设计门在 HEAD 与候选上同一种子都复现（同样 3 条），是既有的顺序依赖；CI 的分组不把它们放进同一单元（设计门按候选的分片计划核对过）。不在本 RFC 修，记入 backlog（与 RFC-696 T2c 操作目录的作用域恢复同一类）。

## 5. 设计门（2026-12-18，本会话派生的只读 subagent，只审功能）

在 `703481084` 的 scratch 副本里实现了全部设计（43 个文件，+2,092 / −117），补丁在 `703481084` 上干净地应用；结论**通过（有应改，无 blocking）**，应改都是设计与计划的文字，均已按上文改定：

- **S1** DELETE 不进 MCP 面账本（§0 第 5 条）；**S2** 不存在的 id 今天答 `backup-not-ready`，`retire` 加存在检查、改答 404（RFC-662 预言随改）；**S3** 心跳用 `startInterval`（直接 `setInterval` 使计数 7 → 8，RFC-376 的结构守卫红）；
  **S4** 计划 T7 / T9 列出随改的钉与账本（§3）；**S5** (d) 的事实只在迁移层有用例 → 推送档加进程内用例（§3）；**S6** 事实不符由 unavailable 改为 damaged（§0 第 2 条写明）。
- **小项**：(a) 的读回可以只核摘要（采纳，§0 第 1 条）；`objects` 只需 `open`；`POST /api/backup` 多等一次下载；交接时旧纪元的 `building` 行最多显示 10 分钟；心跳证明活着不证明推进；验证不做单飞；RFC-329 守卫的既有顺序依赖（§4）；前端卡片用例单独抓不到英文键缺失（`i18n-keys-symmetry` 抓得到）。
- **实测**：G1～G5 在两个引擎上都翻为 AC-1～AC-5；30 秒 / 10 分钟够用（真实构建 30.5 秒、事件循环最坏延迟 101 毫秒、16 次续写）；读回 19.9 MB 0.27 秒、197 MB 2.5 秒；HEAD 的二进制读候选恢复的库照常；成员之外的行为不变（架构 153 个文件 1,575 过、回归 45 个文件 1,044 过、PostgreSQL 矩阵 29 个文件 258 过、前端 921 个文件 8,471 过）；
  门禁前后都过（`architecture-report --gates` 的门数组与计数相同）；共享进程（不加 `--isolate`）15 个组装应用的文件 733 过；变异 50 个全抓，其中 4 个（D1、D3、D4、D6）只在迁移层抓到 → S5。
