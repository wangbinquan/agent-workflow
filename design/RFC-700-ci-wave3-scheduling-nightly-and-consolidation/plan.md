# RFC-700 Plan: 后 RFC-696 CI 三波零防护降级调度均衡、Nightly 加速与深度用例合并

- **Status**: Done (2026-12-13; 见 [acceptance.md](./acceptance.md))
- **Date**: 2026-12-13
- **Execution Discipline**: 严格遵守 `AGENTS.md` 硬规则 —— 设计门通过后，一次性完成全部 Wave 1 + Wave 2 + Wave 3 生产/测试/配置实现与全部契约用例编写，再集中进行本地功能验证、实现门复核与主线 CI 闭环（绝不边写边跑验证循环）。

## 任务分解

### Wave 1 — 调度均衡、Nightly E2E 与 Release-Upgrade 缓存
- **RFC-700-T1a (P0-1)**: `scripts/ci/run-backend-shard.ts` 实现重型感知 `splitReadOnlyClusteredChunks`（仅 `workers > 1 && length > 60` 切块，退化全 heavy 兜底，corpus 最多 2 块，regular 60/块，lane-preseeded 先扣再播防双重计权）。
- **RFC-700-T1b (P0-2)**: `scripts/ci/backend-shards.ts` 实现 `migration`/`all` 双维 PG 优先 LPT 分片（含空片平局保护）；调优 `SHARED_PG_MIGRATION_V2_V3_BATCH_TARGET_FILES = 4` 并补 `SHARED_PG_MIGRATION_EACH_PROVIDER_BATCH_TARGET_FILES = 6`；收口时刷新 timings 基线。
- **RFC-700-T1c (P0-3)**: 扩展 `scripts/ci/e2e-shards.ts`（`nightly-full` + `filterE2EDiscoveryByTier` 放行 + `parseE2EDiscovery(..., repoRoot, expectedProject)` + `partitionShardFilesIntoDurationTiers`/`parseE2EDurationTiers` 项目前缀 + `planE2EShards`/`parseE2EShardPlan` 往返 `project`/`expectedWorkers`）、`scripts/ci/plan-e2e-shards.ts` 与 `playwright.ci.config.ts`（无 tiers 与有 tiers 均按 `plan.project` 精确裁剪单 project，`AW_E2E_WORKERS` 与 `plan.expectedWorkers` 对齐）；改造 `.github/workflows/e2e-full-nightly.yml` 与 `.github/workflows/e2e-webkit-nightly.yml`（含 `PLAYWRIGHT_WEBKIT=1` discovery）；同步更新 `rfc319-ci-topology.test.ts`、`rfc349-functional-evidence.test.ts`、`rfc349PostgresqlHostedEvidence.ts`。
- **RFC-700-T1d (P0-4)**: `scripts/release-upgrade/lib/model.ts` 实现通用两阶段 `assignNightlyShards(releases, 16)` 并更新 `registry.ts` 与 `releases.json`；`.github/scripts/release-upgrade.ts` 补 `needsPg` 与 `runL1Start` PG 优先 4 worker（`pgConcurrency=3`）调度；`scripts/release-upgrade/lib/{binaries,daemon}.ts` / `verify.ts` 支持 `AW_RELEASE_UPGRADE_CACHE_DIR` 且将 `runtime-homes/` 留在 `tmpdir()`；`.github/workflows/release-upgrade-nightly.yml` 补全 `plan`/`l1-start`/`candidate`（仅 `candidate_ref == ''` 复用 frontend-dist）/`verify`（保留 `tools-ref` 编译/缓存 `stub-opencode` + `needsPg` 条件 PG16）。

### Wave 2 — Migration PG 池扩容、Release Matrix 瘦身与 E2E 共享 Fixture
- **RFC-700-T2a (P1-5)**: 抽出 `packages/backend/tests/helpers/rfc395V2PureFixtures.ts` 解耦 18–20 份误判 PG 的 `rfc626-*`/`rfc395-*` 与 14–16 份 Core 隔离文件；扩展 `MIGRATION_PG_V2_V3_BATCH_POOL_FILES`（+R2/V1）并新增 `MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES`（`sharedAppPool: true`，AST 严禁裸 PG 连接、`AW_TEST_POSTGRESQL_URL`/`RFC357_DATABASE_URL` 与 `DROP SCHEMA`）；加速 `rfc625-source-manifest-native.test.ts`、`sourceManifest.ts:readFixtureCacheReferenceCatalogs`（字节/SHA-256 校验缓存，`rfc395-production-source-manifest` 保持串行）、`rfc398PostgresqlBridge.ts`（PG 模板 + 懒 `referencePool` + manifest 缓存）、`rfc398-rfc349-finalize.test.ts`（`resolveBackendCliCommand()` + 信号量上限 3）。
- **RFC-700-T2b (P1-6)**: `releaseUpgrade/{build,matrix,daemon,oracle,negative}.ts` + `seed-ledger.ts` + `io.ts` + `cli/stop.ts` 消除 `buildExpectedCurrent` fsync 风暴（事务前 `PRAGMA foreign_keys = OFF`）、4/6 冗余 `sqliteSnapshot`（含模板 WAL 头校验）、规范路径只读深冻结夹具缓存、`oracle.ts` $O(N^2)$ 热循环、`negative.ts` 嵌套浅拷贝、`Promise.allSettled` 并发 `checkApiExpectations`；`SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES` 升至 `4` 并同步 `rfc691-ci-deep-consolidation.test.ts:275,290-291`。
- **RFC-700-T2c (P1-7)**: 新增 `shared-observability-fixture.ts`（timeout `300_000` + `statisticsSettled`）、`shared-graph-development-fixture.ts`（`rfc396-graph-development`/`-recovery`/`-diagrams` + 修复 `rfc396GraphDevelopment.ts:839-844` 重启节拍）、`shared-rfc372-mindmap-fixture.ts`（`rfc636` 还原 `en-US`、`sharedClarifyMindmapTest` 配 `AW_STUB_PROMPT_OUT` + `memoryDistillerEnabled: false`、保持 `AW_MOCK_FOLLOWUP_DELAY_MS` 默认 1000ms）、`shared-clarify-fixture.ts`（17 份，排除 `inbox-badge-live`）；`rfc294-human-gate-restart.spec.ts` 补 `AW_E2E_OS_CADENCE_MS: '150'`；扩迁 7 份安全 `sharedBasicTest`（86 → 93，排除 6 份空库/demo spec，`rfc319-workflow-entries-and-shell-prefs` 加 `afterAll` 还原 `en-US`）。

### Wave 3 — Core 隔离池收编、Top-4 单文件提速与 Frontend 共享语料
- **RFC-700-T3a (P2-8)**: 新增 `packages/backend/tests/helpers/scopedLogger.ts`（收回 6 份）与 AST 强约束 `SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES`（收回 ~57–60 份，禁 `--global`/`--system`，含 24–26 份 `useScopedEnv`/局部 `GIT_CONFIG_GLOBAL` 与 7 份 `rfc310-*` `ensureMinDefaultTimeout`）；迁 `rfc234-config-intent-runtime`、`rfc304-code-metrics`、`rfc602-code-history-index-cli`；运行 `scripts/sync-backend-shared-pool.ts` 同步 `scripts/ci/backend-shared-pool.ts`。
- **RFC-700-T3b (P2-9)**: 优化 `transactionEffects.ts`（`getNonNullableType` + `sigs.length === 1` 快路径 + 保留全 `sourceFiles` `resolvedTargets`）、`rfc629SharedProgramRules.ts`、`rfc629-shared-program-guards.test.ts`；优化 `rfc629-ci-optimization-invariants.test.ts`（共享纯度分析 + 含 `\\u`/`\\x` 保护的子串预过滤 + 内存释放）；优化 `projectionStore.ts`（锁后权威 `u.rowState` `placeholder` 跳过 `readExisting` + 保留 `tombstone` `changedScopes` + `insertInBatches`/`lastPerKey` 精确 `ON CONFLICT` + 定义去重）与 `rfc630-observation-performance.test.ts`；优化 `statisticsOracle.ts` 与 `processMetricsFakes.ts`。
- **RFC-700-T3c (P2-10)**: 新增 `packages/frontend/tests/helpers/frontendSourceCorpus.ts` 并优化 `ux-source-ratchets`（`.ts` 保留非 JSX 规则）、`tab-callsite-contract`、`overlay-ux-inventory`（含 `\\u` 保护）；剥离纯 Node `.test.ts` 至 `source-guards`；迁 ~18–22 份 `dom-isolated` 至 `dom-shared`（`FakeWebSocket.close()` 清连接池，同步 4 处 `>= 100 → >= 70` 下限）。

### 契约用例与集中验证收口
- **RFC-700-T4**: 编写 `packages/backend/tests/rfc700-ci-wave3-consolidation.test.ts` 并登记至 `classify-ci-changes.ts` 与 `run-backend-frontend-contract-tests.ts`。
- **RFC-700-T5**: 集中本地功能验证（静态门 + 全量相关 SQLite/PG17/Playwright/Vitest）→ 独立只读功能实现门复核 → 精确路径提交推送 `main` → 追踪 Full CI / Windows Platform / CI Timings 全绿 → 补写 `acceptance.md`、刷新 timings 基线并转 `Done`。

## 依赖顺序

`T1a–T1d` / `T2a`（先抽 `rfc395V2PureFixtures.ts`）→ `T2b`, `T2c`, `T3a`, `T3b`, `T3c` → `scripts/sync-backend-shared-pool.ts` + `T4` → `T5`。
所有改动落于单一 `main` 提交闭环（如需修 CI 归因再补修）。
