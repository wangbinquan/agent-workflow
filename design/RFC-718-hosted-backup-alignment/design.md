# RFC-718 技术设计：托管备份与恢复对齐（W9-E 第四批）

路径相对 `packages/backend/src`，另注明的除外。调研：RFC-717 的同一轮（只读 subagent，origin/main `8bb0cc3fd`，报告 §3 与探针 `w9e3-probe-hosted-catalog`、`w9e3-probe-hosted-builder`，存于会话 scratch）；本文只取结论与依据。

## 0. 本次裁定（按用户 2026-12-04 授权；(a)～(e) 经用户 2026-12-18 成组批准，proposal §4）

1. **(a) 读回放进发布协议**：`platform/content/hostedObjectPublications.ts` 的 `HostedObjectPublishOptions` 加可选的 `readBack(receipts)`，在传输与上传回执比对之后、把发布标成 ready 并执行 `commit` 的围栏事务之前调用；它抛错时发布失败，走既有失败路径（对象释放、备份行 `failed`）。
   托管备份传入的读回用 `objects.open` 下载（客户端在流结束时核对摘要与大小，`platform/crewstation/objectStorage.ts`），再用 RFC-716 的一遍读回（`platform/persistence/archiveReadBack.ts`：gzip CRC 与长度、tar 遍历、清单字节）核对归档。
   不取“两阶段提交”（先记 `objectId` 再翻 `ready`）：那会把发布与目录的原子翻转拆成两步。装配里 `objects: Pick<…, 'stat'>` 放宽到含 `open`（`composition/crewstationDatabaseBackups.ts`）。
2. **(b) 验证下载整个归档**：`infrastructure/crewstation/databaseBackupCatalog.ts` 的 `verify` 改为流式下载并读回（同上），再比归档里的 `manifest.json` / `hosted-backup.json` 与目录行（`schemaDigest`、`sourceGenerationId`、`contents`）。
   对象缺失 → `backup-archive-unavailable`（不变）；下载内容不符、归档损坏或清单与行不一致 → 新码 `backup-archive-damaged`（409）。成功结果的形状不变；`packages/shared/src/schemas/hostedBackup.ts` 的注释与锁定今天行为的用例（`tests/rfc370-hosted-backups.test.ts`）随改。
3. **(c) 心跳与时限**：构建者在 `building` 期间定期（建议 30 秒）以围栏更新续 `updatedAt`（`WHERE id = ? AND state = 'building'`，0 行即停止并让构建失败）；`recover()` 除了今天的“别的纪元的 `building`”，再判“`updatedAt` 早于时限（建议 10 分钟）的 `building`”为 `failed`。
   不加列、不加迁移（行上已有 `updatedAt`）。维护 Worker 自己的实例也走同一规则：正在构建的行心跳新鲜，它不会误判。失败时的清理写先在进程内重试（有界）。
   **目录读取也要能解开**：设置页在有 `building` 行时禁用“创建”、每 3 秒轮询目录（`packages/frontend/src/components/settings/HostedBackupCard.tsx`），所以超时的行必须在目录读取里显示为失败——目录列表先执行一次 `recover()`（只动超时行的围栏写），或列表把超时行按失败呈现；设计门以证据定其一。
4. **(d) 回执由事实推出**：托管恢复在定稿时把跑过的 owner 归一（名单与计数）记进 `hosted-restore` 回执（`infrastructure/crewstation/epoch2RestoreReceipt.ts` 的 `HostedEpoch2RestoreReceipt`，新增可选字段，旧回执照读）；
   `verifyHostedDatabaseRestore`（`infrastructure/crewstation/databaseRestoreVerification.ts`）要求名单含任务的 owner（task-execution），否则以 `hosted-restore-normalization-missing` 失败（不打印回执、非零退出）。回执的形状与字节不变（CrewStation 严格 schema，proposal §4 第 4 条）。
   恢复 Job（`restoreCrewStationDatabaseFromEnvironment`，`infrastructure/crewstation/crewstationDatabaseRestore.ts`）保留恢复结果并打印一行（操作、代次、备份、`restored`、计数）；CrewStation 不解析恢复 Job 的标准输出（只看退出状态，`modules/release/adapters/k8s/databaseRestoreJobs.ts`），迁移 Job 只找自己的标记行，多一行无碍。
5. **(e) 删除**：装配交出 `retire`（`composition/crewstationDatabaseBackups.ts`），托管部署独有的 `DELETE /api/backup/:backupId`（操作目录登记、权限与创建备份相同、合同登记表、MCP 面账本），设置页托管备份卡片给已完成且非恢复来源的行加删除（`Dialog` 确认、`.btn--danger`、中英文案）。
   错误码沿用 `retire` 今天的：`backup-restore-source-protected`、`backup-not-ready`（409），不存在 → 404。独立部署没有这条路由。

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

## 4. 偏离与余项

- 托管恢复较旧 schema 的备份、独立部署与托管恢复安装合一、`contents.skills` 口径：非目标（proposal §3）。
- 同一实例以同一纪元重新取得所有权的行为未从 CrewStation 源码确定；(c) 不依赖它。
