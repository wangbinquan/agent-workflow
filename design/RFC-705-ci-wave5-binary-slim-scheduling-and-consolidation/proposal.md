# RFC-705: 后 RFC-704 CI 第五波零防护降级二进制瘦身、全链路调度与深度用例合并

- **状态**: Done (2026-12-15; `69b8b871a` / `1172cde2a`; Full CI `49492342719`, `ci-timings` `49493620451` / `49497006257` / `49497777836`, `release-upgrade-nightly` `49494289493`, `e2e-full-nightly` `49494257070`, `backend-full-nightly` `49494206906`; 设计门 v3 & 实现门 r2 PASS; [acceptance.md](./acceptance.md))
- **前置**: [RFC-690](../RFC-690-ci-zero-loss-consolidation-and-throughput/proposal.md)（Done）、[RFC-691](../RFC-691-ci-deep-consolidation-and-isolation-recovery/proposal.md)（Done）、[RFC-696](../RFC-696-ci-wave2-scheduling-consolidation-and-harness-pooling/proposal.md)（Done）、[RFC-700](../RFC-700-ci-wave3-scheduling-nightly-and-consolidation/proposal.md)（Done）、[RFC-704](../RFC-704-ci-wave4-cold-boot-scheduling-and-consolidation/proposal.md)（Done）
- **基线**: `origin/main` `d6c34e68d`（Standard CI `49449061894` `8m23s`，Full CI `49434206920` `10m28s`，Nightly 集群 `e2e-webkit-nightly` `49454694558` `30m34s` / `backend-macos-nightly` `49385136594` `29m02s` 失败 / `release-upgrade-nightly` `49458490226` `24m27s` / `e2e-full-nightly` `13m37s`）

---

## 1. 背景与量化基线

RFC-690 → RFC-704 五轮连续交付已将主 CI 活跃墙钟从 ~18m 压至 Standard `8m23s` / Full `10m28s`（Linux/Windows 关键路径 `7m20s`）。然而在 `d6c34e68d` 上对所有 PR 通道、Full CI 与 6 条 Nightly 流水线进行全量量化审计后，仍存在 **三大结构性高杠杆瓶颈** 尚未触及：

| 通道 / 作业 | 实测耗时（`d6c34e68d`） | 根因诊断 |
| --- | --- | --- |
| **二进制构建 / 下载 / 冷启（跨 Linux/macOS/Windows 与所有 CLI/E2E）** | `agent-workflow-*` 达 **346 MiB**，`agent-workflow-cli-*` 达 **292 MiB** | `packages/backend/db/schema-history/epoch2`（193 MiB 纯 JSON，172 个文件）未压缩直嵌二进制；`gzip -9` 可压至 **15.6 MiB**（12.4× 压缩率，单二进制直降 ~177 MiB / -51%～-61%）。 |
| **`e2e-macos (1/1)`（Standard CI #1 关键路径）** | `7m49s`（Full CI 重试达 `10m04s`） | 3 核 macOS 上 `rfc396-graph-care-repair` 以 `250ms` 轮询拉起 69 MiB Mach-O 二进制；`runtime-scenario-matrix*` 与 `rfc294-webhook-runtime-failures*` 无界/5 路并发击穿 3 核；非 `E2E_ONLY` 构包无独立双产物缓存。 |
| **Frontend Vitest 2 分片** | `2m02s–2m37s`（预期可降至 `~1m20s`） | `sortWeightedSpecs()` 跨项目打散 `dom-isolated`/`dom-shared`/`source-guards` 导致 Vitest 4 `isEqualRunner` 反复杀掉约 46% 的 `isolate:false` worker（~114 次冷启 `happy-dom` 且丢弃 `frontendSourceCorpus` 缓存）；`shardWeightedSpecs()` 未按 project 分层 LPT；`timingReporter.ts` 只记测试体时长未计 prepare/collect/setup 耗时；`vitest-fs-cache` 未分片且 `contract`/`targeted` 会污染全量缓存。 |
| **Backend Core 4 分片 + Lint + Real PG Gate** | Core `3m30s–5m23s`（4,060s 裸工作量，148 隔离=782s）；Lint `2m15s`；PG Gate `2m24s` | Shard 2 因 `pinCorpusClusterToShard` 把 3 份 `[HIGH-MEM]` 全部堆到同一片（Shard 3/4 为 0）；`appCorpus` 切块过多；`rfc425` 负例 8× 全量 AST 遍历在 macOS 7 GB 上超时（直接导致 `backend-macos-nightly` Shard 2/6 挂掉）；5 处守卫/黄金存在 O(N²) 退化；Lint Lane 1 空转 >100s 且 `depcruise` 无 `--cache`；PG Gate 重型用例 `release-upgrade-matrix-56` 被排在 P0 之后饿死。 |
| **Backend Migration 8 分片** | `4m30s–7m05s`（370 文件 = `8,739.3s`） | `staging.sqlite` 无 ephemeral PRAGMA（每次转换 100–250 次 fsync）；测试迁移未接 `createSourceWatch()` 导致 4–6× 重复全表游标摘要；`postgresqlMigrationSequence` 每步重复 3× `buildPostgresqlSchemaPlan`；Epoch-1 PG 参考目录按版本全量重跑 24,600 条 DDL（经 `postgresqlUpgradeStatementSql` 增量仅 ~1,850 条，13×）；`releaseUpgrade/build.ts` 串行百条 FK/DELETE；3 份 Q3 单体占 210–259s；~76 份纯 SQLite 迁移单测与安全清理后的 PG 单测可入池。 |
| **Nightly 集群（`release-upgrade-nightly` / `backend-macos-nightly` / `e2e-full-nightly` / `e2e-webkit-nightly` / `git-protocols-e2e`）** | `24m27s` / `29m02s`（红）/ `13m37s` / `30m34s` / `git-protocols` | `verify.ts` 单线程串行跑发布变体；`l1-start` 未分片且多编无用 CLI；`backend-full-nightly`/`backend-macos-nightly` 每片重复编译 16×/6× CLI；`ci-timings` 未接入 `e2e-full-nightly` 89 份 `@nightly` E2E 权重；`e2e-webkit-nightly` 每次重装系统依赖；`git-protocols-e2e` 串行 `seed-gitea`。 |

---

## 2. 零防护降级红线（硬约束）

本 RFC 严格继承并执行与 RFC-690/691/696/700/704 相同的零防护降级红线：

1. **零删除测试用例、零删除断言、零 `.skip`/`.only`/`.todo`**：合并或迁移仅消除重复进程冷启与 O(N²) 重复计算，不减少任何一条断言、负例或双引擎覆盖。
2. **零放松架构守卫与静态下限**：不修改 `architecture/module-singleton-exceptions.json`，不向生产代码引入任何新的模块级可变状态，不绕过 `rfc546`/`rfc549`/`rfc629`/`rfc653`/`rfc317`/`rfc359-w5-t19d/t19f`/`rfc359-w8`。`domIsolatedFiles` 下限同步仅反映先完成 `vi.mock` 消除并经 `analyzeFrontendDomSharedPurity` 0 违例验证、安全迁入 `dom-shared` 的文件净减少，核心隔离守卫文件（`test-harness-isolation.test.ts`、`unexpected-network-guard.test.ts` 等）始终留在 `dom-isolated`。
3. **零用户可见行为回归**：
   - 压缩嵌入的 `schema-history/epoch2` 在运行时经 `gunzipSync` 解出与原始 `.json` 逐字节一致的内容并完整通过所有 SHA-256 摘要校验与链校验。
   - `staging.sqlite` 的 ephemeral PRAGMA 仅作用于临时转换库，保留完整 `SAVEPOINT` 回滚与 `peakBytes` 度量，不触及源库或目标生产库。
   - 所有测试专用缓存（`AW_TEST_FIXTURE_CACHE_DIR` 下的嵌入式迁移解包原子复用、`mode-intent.ts` 的 `INTENT.md` 标记回退）在未显式开启时行为与 HEAD 100% 一致；生产代码路径不改变默认语义。
4. **严格遵守 `AGENTS.md` 硬规则**：完成全部 3 波生产/测试改造与 `rfc705-ci-wave5-consolidation.test.ts` 编写后再集中执行功能验证；不发跨 session 消息；不碰/不回退同工作树并发改动（`docs/audit-backlog.md`）。

---

## 3. 三波范围总览

### Wave 1 — 二进制瘦身、关键路径稳定化与全链路调度（T1a–T1e）
- **T1a · `schema-history/epoch2` 嵌入式 gzip 压缩**：`scripts/build-binary.ts` 在同盘构建暂存目录（`dist/.schema-history-gz-*`，覆盖 `cliOnly` 与全量分支并统一 `finally` 清理，兼容 Windows 盘符相对导入与 `--daemon-worker`）将 193 MiB epoch-2 JSON 压至 15.6 MiB 后嵌入；`artifacts.ts` 以 `0x1f 0x8b` 魔数透明 `gunzipSync` 读取；对称补充 `SQLITE_MIGRATION_BUNDLE_DIGEST`。
- **T1b · `e2e-macos` 3 核稳态化与双产物缓存隔离**：`rfc396-graph-care-repair` 在 `darwin` 下 `AW_E2E_OBSERVER_POLL_CAP_MS=500`；`runtime-scenario-matrix*` 与 `rfc294-webhook-runtime-failures*` 在 `darwin` 下有界并发=3 并放宽超时桩裕量；`ci-work.yml` 保持 `e2e-daemon-bin-v1` 专用于 `E2E_ONLY == "true"`，并为非 `E2E_ONLY` 增设独立的 `prod-and-e2e-bin-v1`（双产物校验 + 命中仍必跑全部生产二进制烟测）。
- **T1c · Frontend Vitest worker 复用修复与分片均衡**：`weightedShardLogic.ts` 对对象 spec 按 `project.name` 分组再组内确定性洗牌（对 `string[]` 保持向后兼容）+ 按 project 分层 LPT；`timingReporter.ts` 计入 `prepareDuration + collectDuration + setupDuration + duration`（不重复计入 `environmentSetupDuration`，避免与 `DOM_ISOLATED_ENV_OVERHEAD_MS` 双重计重）；`ci-work.yml` 给全量 `vitest-fs-cache` 加 `-sNof2` 后缀并把 `contract`/`targeted` 改为只读 `actions/cache/restore@v6`。
- **T1d · E2E `pr-full` / `nightly-full` 共享夹具亲和绑定与单 tier 聚合**：`e2e-shards.ts` 与 `plan-e2e-shards.ts` 将安全有界共享夹具族的同片亲和扩展到 `pr-full` 与 `nightly-full`，并在 `plan-e2e-shards.ts` 扫描 `./shared-*-fixture` 家族传给 `partitionShardFilesIntoDurationTiers` 使同片同夹具族归入单 tier（默认调用签名与 `playwright.ci.config.ts` 多 tier 契约不变）。
- **T1e · Core Shard 2 `[HIGH-MEM]` 解堆、Lint Lane 1 / `depcruise` 缓存与 Real PG Gate `t=0` 调度**：`MEMORY_HEAVY_BACKEND_TEST_FILES` 提升至 `backend-shards.ts` 并从 `pinCorpusClusterToShard` 排除（消除循环依赖与 Shard 2 堆叠），在 `tier='all'` 启用钉片；`run-backend-shard.ts` 限制 `appCorpus` 最多 2 块并将 `SQLITE_APP_CHUNK_TARGET_FILES` 提至 55；`ci-work.yml` + `scripts/depcheck.ts` 将 `depcheck` 移入 Lane 1 并为 `depcruise` 启用内容哈希 `--cache` 与精简 `lint-caches-v1`；`run-postgresql-gate.ts` 在 `t=0` 提前启动重型单元、保留 `pg-probe.mjs`（遵守 `rfc359-w8`）、保持 7 份 `POSTGRESQL_GATE_SHARED_BATCH_FILES` 不变并以显式 `dualEngine`/`sharedBatch` 标志安全批跑 2 组小文件对（保双引擎 SQLite+PG 覆盖零丢失）。

### Wave 2 — 系统性冷启消除与深度零损合并（T2a–T2e）
- **T2a · Migration 4 项系统性提速 + Q3 拆分 + 3 份精准单文件提速**：
  1. `conversion/staging.ts` Ephemeral SQLite PRAGMA（`journal_mode=MEMORY`, `synchronous=OFF`, `temp_store=MEMORY`）。
  2. `releaseUpgrade/upgrade.ts`、`releaseUpgrade/rfc626.ts`、`rfc395V1Harness.ts` + `rfc395Q3SwitchHarness.ts` 接入 `createSourceWatch()` 并在 `finally` 关闭。
  3. `legacy/postgresqlMigrationSequence.ts` 消除每步 3× 重复 `buildPostgresqlSchemaPlan`、空变更短路、`exact()` 快速路径。
  4. `supportedSources.ts` + `freeze/sourceManifest.ts` + `rfc395SourceManifestFixture.ts` 增量编译 Epoch-1 PG 参考目录（单事务 `BEGIN...ROLLBACK` + `SET LOCAL search_path TO agent_workflow, public`，先跑 `versions[0]` 再逐条执行 `postgresqlUpgradeStatementSql(versions[i], statement)` 正确处理 0024 截断 FK 名与 0030 `json_valid`，24,600 → ~1,850 DDL；2 份独立 `releasedPostgresqlSources` 单独编译并校验与全量编译逐字节等价）。
  5. `releaseUpgrade/build.ts` / `data.ts` / `rfc626.ts` 批量 `DO $$` 删/建 FK、`TRUNCATE TABLE`（仅限 `agent_workflow` 业务表，绝不碰 `agent_workflow_meta`）、`pgSnapshot` 空表批量 `EXISTS` 跳过（保留 `[]` 键集合）与 `skipBeforeSnapshot`。
  6. `bootstrap/epochMigration.ts` 实例闭包内只读清单记忆化（零模块级可变单例）+ `migrationsFolder.ts`（仅 `AW_TEST_FIXTURE_CACHE_DIR` 显式设置且 `opts.force !== true`）剥离 `^sha256:`（兼容 Windows NTFS）+ 原子临时目录 `renameSync`（零并发写竞态）复用内容寻址解包目录。
  7. `rfc395V3Harness.ts` 复用唯一 `openV3SqliteDatabase` 建 SQLite 目标模板（保 `t19f` `new Database` 计数=1）+ 拆出零 PG 传递导入的纯 SQLite Q3 夹具模块并将 3 份 Q3 单体按 provider 拆为 6 份均衡文件（同步 `rfc395-ci-partitions.test.ts` 与 `rfc691`）。
  8. 3 份外科手术优化：`rfc602-code-history-index-upgrade` 改用 `describeR2Providers(..., 'truncate')`（完整保留 SQLite+PG 双引擎并去外层空应用库）、`rfc398-rfc349-finalize` `beforeAll` 预采集 4 份不可变 oracle 行快照、`rfc395-restore-epoch-routing` 改用 `materializeFrozenEpoch1Sqlite` + `{ includePostgresql: false }`。
- **T2b · Migration 批跑池扩编**：启用 `PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_FILES`（~76 份纯 SQLite 迁移单测）；严格按 AST 纯度审计重构安全可入池的 PG 单测（如 `rfc395-v3-hosted-job` 改用 `createRfc395FixtureDatabase` + `ensureMinDefaultTimeout`），而 5 份结构隔离文件（`DROP SCHEMA CASCADE` / `new SQL` / `provider-override` / `git execFile`）保持隔离，零跨文件库污染。
- **T2c · Backend Core 系统性提速 + 6 处守卫/黄金 O(N²) 修复 + TS Program 剪枝 + 重型夹具复用**：
  - 冻结静态工具目录定义（零模块级可变状态，`rfc546` 洁净）+ 减少重复解析。
  - 修复 6 处退化：`workgroupTaskRoomGoldens.ts` 导出并复用 `findNonEmptyTables`/`total_changes()` 跳过空表同时保留 Drizzle `db.select().from(handle)`（确保 `roomRows` 哈希逐字节不变）、`packages/backend/tests/helpers/model/directReads.ts` 精确匹配且绝不跳过 `raw-sql` 检查、`rfc671`/`668`/`669` `WeakMap<ts.SourceFile, FileFacts>`、`rfc425-execution-authority-deployment.test.ts` 逃逸保护预过滤（根治 `backend-macos-nightly` 40s 超时）、`test-suite-policy.test.ts` 单次盘点预过滤、`rfc629-ci-optimization-invariants.test.ts` 3 处剩余双遍扫描预过滤。
  - `rfc629-shared-program-guards.test.ts` 前端 TS Program 根剪枝（必留 `.d.ts` 与 `declare module` 声明 + `\u`/`\x` 逃逸回退）+ 将 `rfc199`（及适配的 `rfc400`）实时语料检查迁入 `rfc629-shared-program-guards.test.ts` 真共享同一后端 Program + `rfc349-null-ordering-parity.test.ts` 合并为单次 `{ noLib: true, noResolve: true }` Program + 迁高收益非语料手写扫描至 `census.ts`。
  - 重型夹具复用：`rfc396-mr-bridge`、`rfc396-verification`、`rfc213-restore` 与 12 份 S15 黄金单次栈采集去重序列化（`rfc629-backend-cold-start-and-cache` 保持正/反篡改双照不动）。
- **T2d · Core 隔离池安全收回（~40 份）**：经审计 `testGit.ts` 助手、Core 只读迁移缓存白名单、低摩擦 `useScopedEnv`/`useScopedSpy` 改造、及零 PG 依赖的 `SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES`（仅 `127.0.0.1:0` + `stop(true)` 清理）。
- **T2e · E2E 与 Frontend 深度零冲突合并**：
  - E2E：`packages/system-mocks/src/runtime/mode-intent.ts` 统一解析 `INTENT.md`/prompt 可选内联标记（覆盖 `workflow`/`update`/`questions` 与 `mountRequests`，缺省回退 env）+ 新建 `e2e/shared-intent-fixture.ts`；迁 `rfc250-interaction-integrity` → `sharedClarifyTest` 及经审计零全局污染的 `@nightly` spec（**保持 `rfc354-nested-frames-ui` 与 `oidc-provisioning-refusals` 独立隔离**，零 409/OIDC 污染）。
  - Frontend：先逐文件消除 hoisted `vi.mock`（改用 `vi.spyOn` / `fetch` 桩 / context 注入，通过 `analyzeFrontendDomSharedPurity` 0 违例）后再将安全候选迁出 `domIsolatedFiles`（同步全部 5 处下限守卫）；为 5 份 `*-split-page` 主体测试提供轻量 `<Outlet />` 根路由；单遍收集 `ux-source-ratchets.test.ts` AST。

### Wave 3 — Nightly 集群提速与契约回归套件（T3a–T3b、T4）
- **T3a · `release-upgrade-nightly` 深度提速**：`scripts/release-upgrade/verify.ts` 串行预编译/加固 `resolveRuntimeShim`、仅预解析非 `unsupported` 唯一旧版与 `intermediate` 二进制、新增 `--concurrency` 有界并行并按原任务序确定性输出 `summary.json`；`.github/scripts/release-upgrade.ts` 新增 `--shard <k>/<n>`（同步 `.github/scripts/release-upgrade.test.ts`）；`release-upgrade-nightly.yml` 将 `l1-start` 拆为 4 分片（独立产物名）、删除死 CLI 构建、重叠 PG 启动与依赖安装、`verify` 按 `if: matrix.needsPg` 接入 `pg16` `AW_OP_SOURCE_CATALOG_CACHE_DIR`、启用 PG16 tmpfs 与 `2s` 健康探针、收窄 `fetch-depth: 0`。
- **T3b · 其余 Nightly 与 DAG 卫生**：端到端打通 `e2e-full-nightly` → `workflow-source.ts` → `refresh-e2e-timings.ts`（增量仅补 `@nightly` 权重、不动 `pr-full`）→ `ci-timings.yml`（同步 `root-test-entrypoint.test.ts` 与 `ci-e2e-timing-refresh.test.ts`）；`e2e-webkit-nightly.yml` 带 Playwright 内置 `LD_LIBRARY_PATH` 的 fail-closed `ldd` 检查；`git-protocols-e2e.yml` 重叠 `seed-gitea.sh` 与安装/构建；`backend-full-nightly.yml`（同步 `workflow-source.ts` `allowedPopulations`）与 `backend-macos-nightly.yml` 抽出 `build-cli`（`actions/cache@v6` + `upload/download-artifact` 确定性分发）消除 16×/6× 重复编译并补跨分片 `release-sqlite-templates-v2` 回退键。
- **T4 · 契约与行为回归套件**：新增 `packages/backend/tests/rfc705-ci-wave5-consolidation.test.ts`，覆盖 Wave 1–3 正/反对照断言，并完整登记到所有元守卫与契约清单。

---

## 4. RFC-294 架构对齐与能力影响检查表

| 检查项 | 结论 |
| --- | --- |
| **分层 DAG（`domain` / `application` / `infrastructure` / `platform` / `bootstrap`）** | 完全合规。`artifacts.ts` 仅引入 Node 内置 `node:zlib`（`gunzipSync`），不引入跨模块或向下依赖；`supportedSources.ts`、`staging.ts`、`migrationsFolder.ts`、`postgresqlMigrationSequence.ts` 均留在原 `platform/persistence` 边界内。 |
| **模块级可变单例（`rfc546` / `rfc549`）** | 零新增。`module-singleton-exceptions.json` 零修改；`epochMigration.ts` 仅使用实例闭包缓存，`builtinToolCatalog.ts` 仅冻结纯常量，绝不在 `packages/backend/src/` 新增顶层可变 `Map`/`let`。 |
| **双引擎契约（SQLite + PostgreSQL，RFC-359）** | 完全合规。`rfc602` 改用 `describeR2Providers`、PG Gate Pair (a) 保持双引擎、Q3 按 provider 拆分均维持 100% SQLite + PostgreSQL 覆盖；PG 增量目录编译器逐版本产出与全量编译逐字节等价的 `HistoryCatalog`。 |
| **用户可见能力与 CLI/HTTP 协议** | 零变更。单二进制体积减半但 `version`/`doctor`/启动/迁移/恢复/HTTP/WebSocket 行为保持 100% 一致；未设测试 env 时运行路径与 HEAD 完全一致。 |
| **预期收益** | 单二进制 `-51%～-61%`（`346 → ~168 MiB`、`292 → ~115 MiB`）；Standard CI `8m23s → ~5m00s–5m30s`（`e2e-macos` `7m49s → ~4m30s–5m00s`）；Full CI `10m28s → ~5m30s–6m30s`；Frontend `2m37s → ~1m15s–1m30s`；Core `5m23s → ~3m15s–3m45s`；Migration `7m05s → ~3m30s–4m15s`；`release-upgrade-nightly` `24m27s → ~11m–13m`；`backend-macos-nightly` 由红/超时转全绿 `~12m–15m`。 |
