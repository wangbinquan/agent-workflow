# RFC-700 Design: 后 RFC-696 CI 三波零防护降级调度均衡、Nightly 加速与深度用例合并

- **Status**: Done (2026-12-13; 设计门 v2 & 实现门 r2 PASS; Full CI run `49198819463` 全绿)
- **Date**: 2026-12-13
- **RFC-294 Architecture Alignment**: 本 RFC 98% 改动位于 `scripts/ci/`、`scripts/release-upgrade/`、`.github/`、`packages/backend/tests/`、`e2e/` 与 `packages/frontend/tests/`。唯三触及 `packages/backend/src/` 的改动为：
  1. `packages/backend/src/modules/run-observability/infrastructure/projection/projectionStore.ts`（`run-observability` bounded context 的 `infrastructure/projection/` 内部批处理优化，零跨 context 依赖、零对外接口变动）；
  2. `packages/backend/src/cli/stop.ts`（CLI 入口层的锁文件释放轮询间隔 `100ms → 25ms`）；
  3. `packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts`（`readFixtureCacheReferenceCatalogs` 增加可选纯参数 `memoryCache` 的字节全等校验缓存，零模块级单例，保留同毫秒等长篡改拦截）。
  无任何偏离 RFC-294 分层边界项。

---

## Wave 1: 纯调度 / 缓存 / 基线修复（P0-1 ~ P0-4）

### T1a (P0-1): `shared-readonly` 重型感知切块（`scripts/ci/run-backend-shard.ts`）
- **问题**：Core Shard 2 汇集 163 份 `SHARED_CORPUS_CLUSTER_FILES` + 166 份常规只读文件，抽出 1 份 `MEMORY_HEAVY_BACKEND_TEST_FILES` 后仍留 328 文件单进程（`325.2s / 9,381 MB`）；macOS Shard 2 留 271 文件单进程（`242.3s`）。
- **设计**：
  - 导出常量：`SHARED_READONLY_REGULAR_TARGET_FILES = 60`、`SHARED_READONLY_CORPUS_TARGET_FILES = 85`、`SHARED_READONLY_CORPUS_MAX_CHUNKS = 2`。
  - **小集合保单块守卫**：仅当 `workers > 1 && activeSharedReadOnly.length > SHARED_READONLY_REGULAR_TARGET_FILES` 时切块；`workers <= 1` 或 `length <= 60` 时保持单单元 `'shared-readonly'`（100% 兼容 `rfc634:97`、`rfc635-memory-heavy:304` 及小测试夹具）。
  - **重型感知切块（`splitReadOnlyClusteredChunks`）**：
    1. 将 `activeSharedReadOnly` 分为 `heavyFiles`（`MEMORY_HEAVY_BACKEND_TEST_FILES`）、`nonHeavyCorpus`（`SHARED_CORPUS_CLUSTER_SET` 且非 heavy）、`nonHeavyRegular`（其余）。
    2. 退化兜底（r1 P1-1）：若 `nonHeavyCorpus.length === 0 && nonHeavyRegular.length === 0 && heavyFiles.length > 0`，直接返回包含 `heavyFiles` 的单块，绝不返回空块列表。
    3. `nonHeavyCorpus` 按 `Math.min(SHARED_READONLY_CORPUS_MAX_CHUNKS, Math.max(1, Math.ceil(len / SHARED_READONLY_CORPUS_TARGET_FILES)))` 做 `splitFilesLpt`（Shard 2 精确切成 2 块各 81 文件 / 109.1s，仅多 1 次 ~2s `census.ts` 冷解析）。
    4. `nonHeavyRegular` 按 `Math.max(1, Math.ceil(len / SHARED_READONLY_REGULAR_TARGET_FILES))` 做 `splitFilesLpt`（每块 ~52–60 文件 / 10–26s）。
    5. `heavyFiles` 挂入最轻非空块（保持 `buildShardExecutionUnits` 返回完整文件集且不破坏 `splitMemoryHeavyUnits` 契约）；在 `lane-preseeded LPT`（`run-backend-shard.ts:1035–1051`）播种 `laneLoads` 时，**先从宿主块 `weightMs` 扣除其包含的 heavy 文件权重，再将宿主残块与各 heavy 文件作为独立虚拟负载分别播种**（r1 P1-1：严禁双重计权）。
    6. 命名：总块数 `=== 1` 为 `'shared-readonly'`，否则 `'shared-readonly-1'`, `'shared-readonly-2'`, ...。
  - `shared-sqlite-migration`（每片仅 16–25 文件 / 10–26s）保持单块不切。

### T1b (P0-2): 双维 PG 优先 LPT 分片 + 批块调优 + Timings 基线刷新
- **`scripts/ci/backend-shards.ts`**：
  - 复用零依赖导出 `isKnownPureSqliteBackendTest`（来自 `./backend-shared-pool`，已被第 5 行导入）。
  - 在 `planBackendShards` 中，当 `tier === 'migration' || tier === 'all'` 时改为两阶段 LPT（`tier === 'core'` 保持单阶段不变）：
    - 初始化 `pgLoads`（含已 pinned PG 文件权重；`tier === 'all'` 且 `total > 1` 且 `assignments[0].length > 0` 时对 `pgLoads[0]` 加 `Math.round(setupOffset * 0.75)` 以匹配 `pgWorkers=3 / workers=4`；`estimatedShardMs` 仍仅计真实文件权重，不掺 `setupOffset`）。
    - **阶段 1（PG 文件：`!isKnownPureSqliteBackendTest(file)`）**：按 `(ms desc, file asc)` 排序，逐个放入 `pgLoads` 最小 → 同值取 `lptLoads` 最小 → 再同值优先空片（r1 P2-1）的分片；保持 `mustFillEmpty` 兜底跨总剩余数（`remPg + remNonPg - placed`）防止空片。
    - **阶段 2（非 PG 文件：`isKnownPureSqliteBackendTest(file)`）**：按 `(ms desc, file asc)` 排序，逐个放入 `lptLoads` 最小（同值优先空片）的分片。
    - 实测模拟：Migration 8 片 PG 跨度 **`269.7s → 0.3s`**；Nightly 16 片 PG 跨度 **`204.9s → 0.1s`**，总负载跨度保持 `0.0s`。
- **`scripts/ci/run-backend-shard.ts`**：
  - 配合 T2a PG 批跑池扩容，将 `SHARED_PG_MIGRATION_V2_V3_BATCH_TARGET_FILES` 调整为 `4`（单块 PG 批跑 ~80–120s，为 `pgWorkers=3` 提供充足工作窃取粒度），并新增 `SHARED_PG_MIGRATION_EACH_PROVIDER_BATCH_TARGET_FILES = 6`。
  - 收口时同步刷新 `.github/backend-test-timings.json`（及 source）消除 14 份 Migration + 20 份 Core 缺失项。

### T1c (P0-3): Nightly E2E 加权 LPT 分片 + WebKit 项目精确裁剪 + Ubuntu `--workers=2`
（已吸收 r1 P0-1 与 P1-2 全部修订）
- **`scripts/ci/e2e-shards.ts`**：
  - 扩展 `E2ETier = 'pr-full' | 'os-core' | 'nightly-full'`（`parseE2ETier` 接受 `'nightly-full'`，仍拒绝 `'nightly'` / `'full'`，保持 `ci-e2e-shards.test.ts` 负控断言）。
  - **`filterE2EDiscoveryByTier`（`:107`）**：更新为 `if (tier === 'pr-full' || tier === 'nightly-full') return canonical`（r1 P0-1：避免 `nightly-full` 被静默截断为 23 份 `os-core`！）。
  - **`parseE2EDiscovery(value, repoRoot, expectedProject: E2EProject = 'chromium')`（`:206`）**：保持第 2 参数为 `repoRoot`，新增第 3 参数 `expectedProject`（默认 `'chromium'` 向后兼容；传入 `'webkit'` 时校验 `projectName === 'webkit'`）。
  - **`partitionShardFilesIntoDurationTiers`（`:146-177`）与 `parseE2EDurationTiers`**：新增 `project: E2EProject = 'chromium'` 参数，将项目前缀由硬编码 `'chromium-tier-'` 改为 `${project}-tier-`（r1 P0-1）。
  - **`E2EShardPlan` / `planE2EShards` / `parseE2EShardPlan`（`:261-375`）**：显式序列化、解析并校验可选字段 `project?: 'chromium' | 'webkit'` 与 `expectedWorkers?: number`（正整数 `1..8`）；`assertE2ERuntimeSelection` 校验 `plan.expectedWorkers ?? EXPECTED_E2E_WORKERS[plan.platform]`（未提供时保持 `{ linux: 4, macos: 3, windows: 4 }` 不变）。
- **`scripts/ci/plan-e2e-shards.ts`**：
  - 支持 `--project chromium|webkit`（默认 `chromium`）、`--workers <1..8>`（写入 `plan.expectedWorkers`）与 `--timings <path>`（默认 `.github/e2e-test-timings.json`；未知 `@nightly` spec 回退默认权重 20s 并按确定性 LPT 均摊 4 片，彻底消除 54 份 `rfc319-*` 扎堆 Shard 3）。
- **`playwright.ci.config.ts`**：
  - 确定目标项目 `const targetProject = plan.project ?? 'chromium'`，从 `baseConfig.projects` 精确查找 `p.name === targetProject`（缺失时 fail-closed 抛错，修复 `:51` 硬编码 `baseProjects[0].use`）。
  - **无 `tiers` 分支（`:63-67`）同样按 `targetProject` 裁剪为单 project `[{ ...matchedProject, testMatch }]`**（r1 P0-1：防止 `PLAYWRIGHT_WEBKIT=1` 时同时跑 `chromium + webkit` 两遍并触发 reporter 报错！）。
  - **有 `tiers` 分支（`:81`）**：透传 `targetProject` 至 `partitionShardFilesIntoDurationTiers` / `parseE2EDurationTiers`。
  - **`workers` 优先级（r1 P1-2）**：`AW_E2E_WORKERS` 仅允许显式覆盖且必须与 `plan.expectedWorkers` 一致（未设 `AW_E2E_WORKERS` 时直接使用 `plan.expectedWorkers ?? EXPECTED_E2E_WORKERS[plan.platform]`），保证 `assertE2ERuntimeSelection` 与实际执行 worker 数严格一致。
- **工作流与三处锁同步**：
  - `.github/workflows/e2e-full-nightly.yml`：先 `bun run e2e -- --list --reporter=json --project=chromium`（无 `--grep-invert`）→ `plan-e2e-shards.ts --tier nightly-full --platform linux --project chromium --shard ${{ matrix.shard }}/4 --workers 2` → `bun run e2e -- --config=playwright.ci.config.ts`；保持 step 名 `- name: Run e2e (full tier, ...)`、`runs-on: ubuntu-24.04`、4 片 route-journal 汇总与 `AW_E2E_ROUTE_JOURNAL` 完整不变；并上传 timings 工件。
  - `.github/workflows/e2e-webkit-nightly.yml`：Ubuntu（`--workers 2`）与 macOS（`--workers 2`）均在 **`PLAYWRIGHT_WEBKIT=1`** 环境下执行 `--list --reporter=json --project=webkit`（r1 P0-1）→ `plan-e2e-shards.ts --tier nightly-full --project webkit --shard ${{ matrix.shard }}/4 --workers 2` → `PLAYWRIGHT_WEBKIT=1 bun run e2e -- --config=playwright.ci.config.ts`。
  - 同步更新 3 处精确字符串锁：`packages/backend/tests/architecture/rfc319-ci-topology.test.ts:151`、`packages/backend/tests/rfc349-functional-evidence.test.ts:107`、`packages/backend/tests/helpers/rfc349PostgresqlHostedEvidence.ts:489`（继续严格锁定零 `--grep-invert` + 4 片全量执行）。

### T1d (P0-4): `Release upgrade nightly` 缓存、L1 Start 加速与 82→16 均衡分片
（已吸收 r1 P0-2 与 P1-3 全部修订）
- **82 → 16 均衡多 tag 分片**：
  - 在 `scripts/release-upgrade/lib/model.ts` 新增纯确定性函数 `assignNightlyShards(releases, targetShards = 16)`：
    - 筛选所有含 `binaries['linux-x86_64']` 的发布；
    - 权重：`l2.unsupported` = 1、`epoch1` SQLite-only = 10、`epoch2` + PG = 25、`epoch1` + PG = 35；
    - 两阶段通用 LPT（r1 P1-3：不硬编码 8 片上限，面向 `0..targetShards-1`）：阶段 1 先将全部 PG-capable Linux tag 按 LPT 均摊到 `linux-01..linux-16`（当前 8 个 PG tag 自然落于 `linux-01..linux-08`，未来超过 16 个也不越界）；阶段 2 再将剩余 SQLite-only 与 unsupported tag 按总负载最小均摊填入 `linux-01..linux-16`（精确覆盖全部 82 个 Linux tag 各一次）。
  - 更新 `scripts/release-upgrade/registry.ts` 调用 `assignNightlyShards` 生成 `release.l2.shard` 与 `registry.nightlyShards`，并重生成 `packages/backend/tests/fixtures/release-upgrade/releases.json`（确保 `registry.ts --check` 零字节 diff）。
  - 在 `.github/scripts/release-upgrade.ts:nightlyMatrix` 为每个 matrix 项计算 `needsPg`（分片内是否存在非 unsupported 且含 `epoch1?.postgresql || epoch2` 的 tag；桌面端 `false`；负控 `true`）；在 `.github/workflows/release-upgrade-nightly.yml` 中 `services.postgres.image: ${{ matrix.needsPg && 'postgres:16' || '' }}`（已在 `release.yml:126` 验证合法，仅 8 个含 PG 分片启动 PG16）。
- **`l1-start` 四件套缓存 + 调度加速**：
  - 保持 `~/.bun/install/cache` 为**首个** `actions/cache@v6` 步骤（满足 `release-upgrade.test.ts:350`）、保持 `Run L1 start entry` 的 `env:` 对象精确不变（满足 `release-upgrade.test.ts:364-367`），在前置步骤通过 `$GITHUB_ENV` 注入并缓存 `AW_OP_SOURCE_CATALOG_CACHE_DIR`、`AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR`、`AW_RELEASE_MOCK_OPENCODE_BINARY`、`AW_BACKEND_CLI_BINARY`、`AW_TEST_FIXTURE_CACHE_DIR`、`AW_TEST_JOB_IMMUTABLE_ROOT=1`。
  - 在 `.github/scripts/release-upgrade.ts:runL1Start` 中将队列重排为 **PG 优先 + 构建序号降序**，并发从 `3 → 4`（并设 `pgConcurrency = 3` 信号量），保留逐文件日志与 `results.json` 输出格式。
- **`plan` / `candidate` / `verify` 缓存与 pinned-verifier 隔离（r1 P0-2 & P1-3）**：
  - `plan` 加 `~/.bun/install/cache`；
  - `candidate` 加 `~/.bun/install/cache`，仅当 `inputs.candidate_ref == ''`（即构建当前 HEAD 时，防历史 `candidate_ref` 无该参数）缓存 `frontend-dist-v1` 并传入 `--reuse-frontend-dist`；**绝不在 `candidate` 编译 `stub-opencode`**；
  - `verify` 保持从固定 `tools-ref` 编译 `stub-opencode`，并在 `verify` 自身挂载按 `tools-ref` `packages/system-mocks/**` 哈希键控的 `actions/cache@v6`（命中直接跳过 `bun build --compile`，miss 时从 `tools-ref` 编译），完整保留 pinned-verifier 隔离契约；
  - `verify` Linux/macOS 改用 `bun install --frozen-lockfile --filter '!@agent-workflow/frontend'` + `~/.bun/install/cache`（Windows 仍跳过 Bun 缓存）；
  - `scripts/release-upgrade/lib/binaries.ts` / `verify.ts` 支持 `AW_RELEASE_UPGRADE_CACHE_DIR`（`scripts/release-upgrade/lib/daemon.ts:87` 将运行期 `runtime-homes/` 固定留在 `tmpdir()`，不落入 `AW_RELEASE_UPGRADE_CACHE_DIR`！），在 `verify` 作业用 `actions/cache@v6` 仅缓存内容寻址的 `tag-build`、`bun`、`binaries`、`runtime-shim`。

---

## Wave 2: 零防护下降的高收益用例合并与测试池扩容（P1-5 ~ P1-7）

### T2a (P1-5): Migration PG 共享批跑池扩容 + 误判解耦 + V1/Manifest/`rfc398` 加速
（已吸收 r1 P0-3、P0-4、P1-4 全部修订）
1. **20 份误判 PG-transitive 纯单测 + 14–16 份 Core `sourceManifest` 隔离文件一箭双雕解耦**：
   - 抽出纯只读叶子模块 `packages/backend/tests/helpers/rfc395V2PureFixtures.ts`（含 `emptyV2Content`、`fixtureLookup`、`v2LookupFixtures`、`V2LookupFixtures`，`rfc395V2Harness.ts` 保留 re-export 向后兼容）。
   - 更新 `packages/backend/tests/helpers/rfc395V2/runFixtures.ts`、`packages/backend/tests/architecture/rfc395-v2-coverage.test.ts`、`packages/backend/tests/rfc626-engine-fixtures.test.ts` 与 ~18 份 `rfc626-*` 文件（改从 `rfc395V2PureFixtures.ts` 和既有 PG-free 的 `rfc395V2/frozenValues.ts` 导入）→ 18–20 份纯单测彻底移出 `--pg-workers=3` 回归 `PURE_SQLITE_MIGRATION_TEST_FILES`，同时回收 Core 14–16 份被牵连的隔离文件且**零改动 `MUTABLE_SINGLETON_HAND_FILES`**！
2. **扩充 `MIGRATION_PG_V2_V3_BATCH_POOL_FILES`（+R2/V1）与新增 `MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES`**：
   - 在 `backendBatchPurityAnalyzer.ts` 中将 `describeR2Providers`（+4 份）与已审计安全的 `describeV1Providers`（+15 份，显式排除 `rfc625-source-manifest-native`、`rfc395-ci-fixture-lifecycle`、`rfc395-v3-switch-backup`）纳入 `MIGRATION_PG_V2_V3_HARNESS_CALLEES`，并将对应 10 份 V1 文件与适用的 `describeEachProvider` 文件的 `setDefaultTimeout(...)` 迁为 `ensureMinDefaultTimeout(...)`。
   - 新增 AST 强制校验的 `MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES`（`analyzeMigrationPgEachProviderBatchPurity`）：
     - 要求直接调用 `describeEachProvider` 或 `describeEachProviderHttpApplication`；
     - 做完整 `SQLITE_APP` 纯度与 `SQLITE_APP_UNRESETTABLE_SINGLETONS` 校验（允许已审计只读/内容寻址缓存 `artifactDirectoryCache.ts`、`sourceAccess.ts` 及只读缓存路径）；
     - **r1 P0-4 强制裸 PG 连接与基库 DDL 禁令**：在被测文件及其本地测试助手传递闭包内，凡出现 `new SQL(`、`createTestDb`、`createPostgresqlDatabaseRuntime`、`openPostgresqlDatabaseRuntime`、`AW_TEST_POSTGRESQL_URL`、`RFC357_DATABASE_URL`、`RFC359_DATABASE_URL` 或 `DROP SCHEMA` 字面量（精确挡住 `rfc395-target-test-database`、`rfc359-w8-migrator-conformance`、`rfc395-provider-catalog-equivalence`、`rfc359-w8-logical-source-conformance`、`rfc395-harness-stable-seed-reset`、`rfc395-af1-hosted-installation`、`epoch1-permission-text-backup`、`rfc374-node-run-seq-migration` 及 4 份 raw-PG integration）一律 **fail-closed 拒绝入池**！
   - 在 `scripts/ci/run-backend-shard.ts` 新增 `shared-pg-migration-each-provider` 单元调度（`isolate: false, usesPg: true, pgSharedBatch: true, sharedAppPool: true, timeoutMs: 120_000`）。
   - 同步 `scripts/sync-backend-shared-pool.ts` 与 `scripts/ci/backend-shared-pool.ts`。
3. **`rfc625-source-manifest-native.test.ts`（128.3s）与 `rfc395-production-source-manifest.test.ts`（184.1s）**：
   - `rfc625-source-manifest-native.test.ts`：Test 2（跨进程命中验证）通过显式 opt-in `allowSharedOpCatalog: true` 允许子进程 1 复用预热 `AW_OP_SOURCE_CATALOG_CACHE_DIR` 序列化写入其私有 `cacheRoot`，仍完整覆盖冷 miss → 落盘 artifact → 跨进程进程 2 命中与校验和验证；取消 Test 1 与 Test 2 在同集群上的 `test.concurrent` PG 锁争用（保留 Test 1 真实冷 PG 编译 + `cacheRoot: null` 验证）。
   - `rfc395-production-source-manifest.test.ts`（r1 P0-3 & P1-4）：**保持 3 条 `head` 用例串行**（绝不对共享可变 `V3Harness` `h` 用 `test.concurrent`！）；仅在 `sourceManifest.ts:175-187`（`readFixtureCacheReferenceCatalogs`）增加基于**完整字节比对 / SHA-256 校验**的进程内解析对象缓存（绝不凭 `(path, size, mtimeMs)` 跳过内容校验，100% 保留 Test 3 的同毫秒等长篡改检测！）。
4. **`rfc398` PG 真实高收益优化（不合并 3 份已并行 resume 文件）**：
   - `packages/backend/tests/helpers/rfc398PostgresqlBridge.ts`（2 份 104s）：新增文件级 `beforeAll` PG 模板库（`CREATE DATABASE ... TEMPLATE`）、懒加载 `referencePool`、文件级缓存 `prepareRfc395SourceManifest`。
   - `packages/backend/tests/rfc398-rfc349-finalize.test.ts`（77.2s）：8 处子进程 CLI 启动改用 `resolveBackendCliCommand()`（复用 `AW_BACKEND_CLI_BINARY`）；对独立模板克隆库的 28 条测试使用**显式并发信号量（上限 `3`）**替代无界 `test.concurrent`（r1 P1-4：防 `poolMax: 16` × 20 并发冲破 `max_connections=300` 或触发 `55006` 模板锁竞争）。

### T2b (P1-6): `release-upgrade-matrix-*-sqlite`（58 份、`2,842.6s`）无损深度瘦身
（已吸收 r1 P0-5 与 P1-5 全部修订）
严格遵守 `rfc359-w5-t19f` 对 `new Database(` 字面量精确计数锁（`build.ts: 7`, `negative.ts: 1`, `rfc626.ts: 1`）与 `release-upgrade-matrix-guards.test.ts`（`guard-manifest.json`）：
1. **根治 `buildExpectedCurrent` fsync 风暴（`packages/backend/tests/helpers/releaseUpgrade/build.ts:1248-1293`）**：复用现有 `new Database(...)` 调用；**在 `BEGIN` 之前**执行 `PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY; PRAGMA foreign_keys = OFF;`（r1 P1-5：SQLite 事务内忽略 `PRAGMA foreign_keys`，11 份历史迁移依赖建表改表阶段关闭外键！），再以单笔 `BEGIN`/`COMMIT` 包裹迁移回放，提交后恢复 `PRAGMA foreign_keys = ON`。
2. **削减 4/6 冗余全库 110 表 `sqliteSnapshot`**：`matrix.ts:62` 将已拍摄的 `targetSnapshot` 传入 `installMockRuntime`；`startSourceDaemon`（`daemon.ts:255`）改调单表查询 `built.readTable('auth_login_policy')`（复用 `openTarget` 仅 1 处 `new Database(`）；`build.ts:1168-1181` 模板命中跳过 WAL checkpoint 前**先核验文件头字节 `[18, 20]` 已为 `[2, 2]` 且无 `-wal` sidecar**（r1 P1-5）。
3. **只读夹具进程内缓存（r1 P1-5）**：缓存 `readSeed`（`scripts/release-upgrade/lib/seed-ledger.ts`）、`readApprovedExemptions`（`build.ts`）、`readOracle`（`oracle.ts`）、`readRegistry`（`io.ts`）——**限定仅命中仓内规范路径且深度冻结（或返回防御拷贝）**，防止负向测试原地变更污染后续用例。
4. **消除 `oracle.ts` $O(N^2)$ 热循环**：预解析 `aw_meta_migration_records`、预建 `Map` 索引 `aw_meta_migration_archives` / `actualByKey`、外提 `persistenceHead()` + `canonicalSchemaJson` 计算。
5. **`negative.ts:30`（r1 P1-5）**：用嵌套浅拷贝 `{ ...manifest, sqliteJournalAliases: { ...manifest.sqliteJournalAliases } }` 替换 7.5 MB `structuredClone(manifest)`（避免对深冻结 `manifest` 顶层拷贝抛 `TypeError`）。
6. **`daemon.ts:314-346` (`checkApiExpectations`)（r1 P1-5）**：去重只读 GET 路径并用 **`Promise.allSettled`** 并发请求，完整保留原循环收集全部失败路径的语义。
7. **`packages/backend/src/cli/stop.ts:108`**：锁文件释放轮询从 `100ms → 25ms`。
8. **`scripts/ci/run-backend-shard.ts:597` + `rfc691-ci-deep-consolidation.test.ts:275,290-291`（r1 P0-5）**：`SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES` 从 `3 → 4`，并同步更新 `rfc691-ci-deep-consolidation.test.ts:275,290-291`（期望 `4`、7 份切为 `2` 批且每批 `<= 4`）。

### T2c (P1-7): Playwright E2E Worker 级共享 Fixture 扩容与节拍修复
（已吸收 r1 P0-6、P1-6、P2-2 全部修订）
严格遵守 `rfc254`（零 `bun:`）、`rfc624`（5 份重启 spec 精确结构）、`rfc690`/`691`/`696`（`sharedBasicTest` 规则与 `OS_CORE` 精确 23 份）与 `e2e-capability-ledger.json`（零删改 spec 文件名）：
1. **新增 4 个 worker 级共享 fixture（均为 `scope: 'worker'` + `auto: true` 每测试 `captureRouteHits(daemon.home)`，零 `bun:`）**：
   - `e2e/shared-observability-fixture.ts`（`sharedObservabilityTest`，**worker timeout = `300_000`** per r1 P1-6）：服务 `rfc630-observability-aspects.spec.ts`、`rfc633-observability-jobs.spec.ts`（共用 `includeHinted: false` daemon 与基础种子；`rfc630-observability.spec.ts` 因显式断言 `capabilitiesOf('digital-employee')` 为空而保持独立隔离，与 `aspects` 创建 digital-employee 不冲突）。
   - `e2e/shared-graph-development-fixture.ts`（`sharedGraphDevelopmentTest`，timeout `120_000`）：服务 `e2e/rfc396-graph-development.spec.ts`（r1 P2-2 精确文件名）、`e2e/rfc396-graph-development-recovery.spec.ts`、`e2e/rfc396-graph-development-diagrams.spec.ts`；`notification` 因 SIGKILL 保持独立，并同步修复 `rfc396GraphDevelopment.ts:839-844` 重启节拍回归对齐 `:113-116`。
   - `e2e/shared-rfc372-mindmap-fixture.ts`（timeout `120_000`）：
     - `sharedRfc372HierarchyTest` 服务 `rfc372-recorded-hierarchy.spec.ts` + `rfc636-mindmap-workspace-density.spec.ts`（`rfc372-recorded-hierarchy` 记录 pre-test ndjson 偏移；**`rfc636` 在 `afterAll`/`finally` 强制恢复 `PUT /api/config { language: 'en-US' }`**, r1 P0-6！）；
     - `sharedClarifyMindmapTest` 服务 `rfc372-mindmap.spec.ts` + `rfc490-mindmap-guided-journey.spec.ts`（**配置 `AW_STUB_PROMPT_OUT` 与 `memoryDistillerEnabled: false`** per r1 P1-6，并按 spec 唯一化 agent 名防 `${CLARIFY_STUB_STATE}/${agent}.${shard}` 碰撞）；
     - **保持 `AW_MOCK_FOLLOWUP_DELAY_MS` 默认 `1000ms` 不缩减**（r1 P0-6：避免破坏 `Cancel follow-up` 与并发编辑窗口！）。
   - `e2e/shared-clarify-fixture.ts`（`sharedClarifyTest`，timeout `120_000`）：服务 `human-gate-access.spec.ts` + **16 份**无重启、无空角标前置契约的 `@nightly` clarify spec（**显式剔除 `e2e/inbox-badge-live.spec.ts`** per r1 P0-6，因该 spec 精确断言角标 `1 → 0 → 2` 会被残留未决门打红；且剔除 `e2e/rfc319-memory-and-workgroup-ops.spec.ts`；每份按 spec 唯一化 agent 名）。
   - *调度效益注记（r1 P1-6）*：上述 worker fixture 在同 shard 同 worker 复跑时直接免去重复冷启（在 Nightly `workers=2`、macOS 1 分片与后续 `sharedBasicTest` 同池调度中收益最显著；PR-Full 4 分片若大文件分落不同分片，至少保障 `diagrams` / `rfc633-observability-jobs` 等中小文件与同族文件同片共池时不另起 daemon）。
2. **`rfc294-human-gate-restart.spec.ts` 节拍对齐**：为 3 处 `startDaemon` 补齐 `AW_E2E_OS_CADENCE_MS: '150'`（不改动用例数或 hooks，100% 满足 `rfc624`）。
3. **扩迁经严格审计无空库/demo 冲突的 7 份 `sharedBasicTest`（实际基线 86 → 93 份，r1 P0-6）**：
   - PR-Full 1 份：`e2e/rfc232-owner-list.spec.ts`（`afterAll` 还原 admin `displayName` + 唯一 peer 名）；
   - Nightly 6 份：`e2e/rfc319-event-center-views.spec.ts`、`e2e/rfc319-repo-mirrors-and-launch.spec.ts`、`e2e/rfc319-users-and-account.spec.ts`、`e2e/rfc319-workflow-entries-and-shell-prefs.spec.ts`（**加 `afterAll` 兜底还原 `/api/config { language: 'en-US' }`** per r1 P1-6）、`e2e/rfc319-scheduled-tasks.spec.ts`（`afterAll` 还原 `/api/config`）、`e2e/rfc366-execution-end-distill.spec.ts`（`afterAll` 还原 `/api/config`）。
   - **明确保持隔离（不迁入 `sharedBasicTest`）的 6 份（r1 P0-6）**：`nav-redesign`（依赖 `inbox-footer-badge=0`）、`rfc319-memory-panels`（依赖零记忆/零蒸馏任务）、`rfc319-repos-list-and-import`（依赖 `repos-empty`）、`rfc319-repo-groups-and-hosts`（依赖 `repo-groups-empty`）、`rfc319-agent-and-resource-config` & `rfc319-ui-primitives-a11y`（依赖 `.demo-seeded` 禁用 demo 种子）。

---

## Wave 3: Core 尾部收编 + 超级单文件提速 + Frontend 共享语料（P2-8 ~ P2-10）

### T3a (P2-8): Core 剩余隔离池批量收编（`250 → ~168`，收回 ~80 份隔离文件）
（已吸收 r1 P2-3 修订）
1. **14–16 份 `sourceManifest` 牵连文件**：已由 T2a 的 `rfc395V2PureFixtures.ts` 自动收回（加 `rfc304-code-metrics` 用 `useScopedRouteRegistry`、`rfc602-code-history-index-cli` 用 `useScopedEnv`）。
2. **1 份纯非保留 `process-env-write` 文件**：`rfc234-config-intent-runtime.test.ts` 迁用 `useScopedEnv`（保留 `plugins-http` 的 `PATH` 与 `runtime-claude-capture` 的 `HOME` 隔离）。
3. **`packages/backend/tests/helpers/scopedLogger.ts`（收回 6 份 `24.6s`）**：
   - 采用与 `scopedRouteRegistry.ts` 完全相同的零冷启 `Symbol.for('agent-workflow.backendTestSetup.afterEachHooks')` 自注册模式；暴露 `useScopedLogger()` / `withScopedLogger(fn)` 封装 `setStdoutWriter` / `configure` / `reset`，并在 `finally` 与 `afterEach` 调用 `resetLoggerForTest()` + 悬空深度检测。
   - 在 `backendBatchPurityAnalyzer.ts` 中新增 fail-closed `validateScopedLoggerUsage` AST 校验（禁 `.concurrent`、顶层/`beforeAll` 调用、命名空间/别名/重导出/未知方法逃逸），迁移 6 份纯 logger 隔离文件（`rfc213-raw-snapshot`、`rfc266-concurrency-hot-apply`、`rfc359-database-transaction`、`rfc395-run-write-atomicity`、`rfc663-task-command-operation-context-boundary`、`lifecycle-alert-log-tiering`）。
4. **AST 强约束 `SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES`（收回 ~57–60 份，~200s）**：
   - 复用 `analyzeSqliteGitHttpBatchPurity` 的 fail-closed 字面量 `'git'` 检查，新增 `analyzeSqliteGitSubprocessBatchPurity`：要求满足 `SQLITE_APP_BATCH_POOL_FILES` 全部纯度条件，且仅放行字面量 `'git'` 第一参数的 `execFileSync('git', ...)` / `spawnSync('git', ...)` 与 `Bun.spawnSync(['git', ...])` / `Bun.spawnSync({ cmd: ['git', ...] })`（禁止别名/动态命令/重导出逃逸，**额外禁止 `--global` / `--system` git 参数** per r1 P2-3，并显式排除重内存 `architecture/rfc376-report.test.ts`）。
   - 将 24–26 份 `node:child_process | process-env-write` 文件的本地 `withEnv` 迁至 `useScopedEnv` / `withScopedEnv`（其中 `rfc210-alternates.test.ts` 与 `rfc210-subrepo-snapshot-rollback.test.ts` 改用局部 `env: { ...process.env, GIT_CONFIG_GLOBAL }` 传入 `git` 子进程而非在 `beforeAll` 改写 `process.env`，per r1 P2-3），并将 7 份 `rfc310-*` 的 `setDefaultTimeout` 迁至 `ensureMinDefaultTimeout`。
   - 在 `scripts/ci/run-backend-shard.ts` 紧接 `afterGitHttp` 划出 `shared-sqlite-git-subprocess` 单元（`isolate: false, usesPg: false, sharedAppPool: true, timeoutMs: 30_000`, `SHARED_SQLITE_GIT_SUBPROCESS_BATCH_TARGET_FILES = 12`），保持 `partitionBackendCoreChannels` 5 键契约不变。
   - 严守不入池清单：12 份 RFC-681..695 黄金套件、23 份非 git `Bun.spawn` 套件、`plugins-http`、`runtime-claude-capture` 保持隔离；**零修改 `MUTABLE_SINGLETON_HAND_FILES` 与 `rfc629:1131` 22 项列表**。

### T3b (P2-9): Core Top-4 巨型单文件优化（`218.8s`）
（已吸收 r1 P1-7、P1-8、P2-4 全部修订）
1. **`packages/backend/tests/architecture/transactionEffects.ts` & `rfc629SharedProgramRules.ts` & `rfc629-shared-program-guards.test.ts`（`83.3s / 5.76 GB`）**：
   - `transactionEffects.ts`（r1 P1-7）：`targetsOf` 对非 `NewExpression` 且已有 `PropertySignature`/`Parameter` 声明的调用，先取 `const sigs = checker.getNonNullableType(checker.getTypeAtLocation(calleeOf(call))).getCallSignatures()`，**仅在 `sigs.length === 1 && sigs[0]!.declaration !== undefined` 时走快路径**，对 `0` 或 `> 1`（联合/重载）一律回退 `checker.getResolvedSignature(call)?.declaration`；缓存 `locate(node)` 按 `Map<ts.SourceFile, Located>`；按名称建 `EFFECT_TARGET_ROWS` 索引与 `describe(decl)` 缓存；合并遍历时**保持 `resolvedTargets` 统计全 `sourceFiles` 的所有 `CallLike`**（含模块顶层与豁免函数内调用，绝不并入过滤后的 `followed`）。验证 `rfc653-transaction-effects.test.ts` 全对照用例与全仓下限 0 差异。
   - `rfc629SharedProgramRules.ts`：在 `sqliteQueryFindings` 缓存 `Map<ts.Symbol, boolean>` 跳过重复 `Map.get`/`Set.values` 类型推导。
   - `rfc629-shared-program-guards.test.ts`：`RFC-395 D4` 纯语法扫描改用 `ts.createSourceFile` 而不拉起 `frontendProgram`；`RFC-374` 在 `finally` 中释放 `loadedFrontend = undefined`。
2. **`packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts`（`37.7s / 3.4 GB`）**：
   - 共享单次 `computeBackendSharedPools(REPO_ROOT)` + 单份 `BackendPurityWorkspace` 消除 2× 完整纯度重算；所有原始 `readFileSync` 换为 `readCachedRepoFile`；去重 4 处 `walkFiles`；子串预过滤补 `&& !text.includes('\\u') && !text.includes('\\x')` 防转义绕过（r1 P2-4）；在 `afterAll` 清理非 backend AST 缓存降内存。
3. **`packages/backend/src/modules/run-observability/infrastructure/projection/projectionStore.ts` + `rfc630-observation-performance.test.ts`（`49.3s`）**：
   - `projectionStore.ts`（r1 P1-8 全部 4 项严格等价约束）：
     1. `rowState === 'placeholder'` 判定读取事务内 `lockAggregateRoot` 之后查询（`:676-685`）返回的**权威 `u.rowState`**，绝不用锁前 `outcome.claimed.rowState`；
     2. 仅对 `outcome.kind === 'projected'` 且权威 `rowState === 'placeholder'` 跳过 `readExisting`（对 `tombstone` / `non-unit` 保持 `changedScopes` 补 `'all'` 语义不变）；
     3. `writeDefinitions` 在 `stableJson` 前按 `(subjectKind, subjectId, revision)` 去重；
     4. 仅将 `outcome.kind === 'projected'` 的 `live` 行纳入批量 upsert，直接复用平台 `insertInBatches(tx, u, lastPerKey(rows, r => r.unitId), ...)`（68 列自动服从 RFC-359 W6-T25 批大小上限且防 PG `21000`）；`VALUES` 填入全部 `NOT NULL` 列并编入 `finalAt: outcome.final ? now : null`、`dirtyFirstAt: outcome.claimed.claimedAt ?? now`、`projectedSeq: outcome.claimed.claimedSeq`；`ON CONFLICT(unit_id) DO UPDATE SET` 保持 `dirtySeq`/`archivedAt`/`deletedAt` 不覆盖，并以 `excluded.projected_seq` / `excluded.final_at` / `excluded.dirty_first_at` 精确还原 `:238-239` 与 `:817-819` 的 `CASE` 语义。
   - `rfc630-observation-performance.test.ts`：非 `STRICT` 模式下 `MEASURED_RUNS = STRICT ? 3 : 1`（保留全量正确性断言与 `SCALING_ROUNDS = 5`）。
4. **`packages/backend/tests/helpers/statisticsOracle.ts` + `processMetricsFakes.ts`（`rfc633` `48.6s` SQLite / `132.5s` Nightly）**：
   - `statisticsOracle.ts`：在 opt-in `immutableWorld: true`（默认 `false` 不变）下按 `now` 缓存 `coverageOf(store, now)`。
   - `processMetricsFakes.ts`：新增 opt-in `{ immutable?: boolean }`（仅 `installOracleWorld` 启用），懒建 `Map<taskId, ...>` 索引与预排序 `tasks`，输出与顺序逐项相同。

### T3c (P2-10): Frontend 共享源码语料 + 纯 Node 剥离 + `dom-isolated` 收编
（已吸收 r1 P2-5 修订）
1. **`packages/frontend/tests/helpers/frontendSourceCorpus.ts`**：
   - 纯 Node 模块（仅 `node:fs` / `node:path` / `typescript`，只读 `packages/frontend/src/**`），提供 worker 级只读冻结缓存：`frontendSrcFiles()`、`frontendTsxFiles()`、`readFrontendSrcFile(rel)`、`readFrontendStylesCss()`、`frontendParsedTsFiles()`、`frontendParsedTsxFiles()`。
   - 接入三大耗时守卫并做无损单遍优化：
     - `ux-source-ratchets.test.ts`（9.0s → ~2.5s）：9 遍遍历合并为单遍索引；`.ts` 文件仅跳过 JSX 规则，**继续运行 `alert`/`prompt`/`confirm`（`:274-280`）等非 JSX 规则**（r1 P2-5）；保留 `SOURCES.length >= 250` 与 `guard-manifest.json` 全部守卫；
     - `tab-callsite-contract.test.ts`（6.7s → ~1.5s）：按 unit 缓存 `jsxCallsites(unit)`；
     - `overlay-ux-inventory.test.ts`（3.7s → ~0.3s）：预过滤 `if (!text.includes('Dialog') && !text.includes('\\u')) continue`（r1 P2-5）并复用 `frontendSourceCorpus`。
2. **纯 Node `.test.ts` 剥离（`dom-shared` → `source-guards`）**：
   - 将静态 AST 验证零 React/RTL/DOM/i18n/`vi.mock` 依赖且在纯 Node 运行通过的纯工具 `.test.ts` 纳入 `sourceGuardFiles`（严守 `domShared.length >= 400`、`sourceGuardFiles.length >= 200` 与 `analyzeFrontendSourceGuardPurity`）。
3. **`domIsolatedFiles` 收编（`104 → ~82–86`，收回 ~18–22 份，含 #1 慢 `tasks-new-wizard.test.tsx` 11.1s）**：
   - 遵循 Vitest ESM 约束：对 `useActor` 族（7 份）改用 `setToken` + `meQueryOptions` 预填 QueryClient 或 `vi.spyOn(api, 'get')`；对 `api/client` 族（7 份）改用 `vi.spyOn(api, ...)` / `vi.stubGlobal('fetch', ...)`；对 `react-i18next`（2 份）、`clipboard`（1 份）、`useScheduledTaskWs`（3 份，确保 `FakeWebSocket.close()` 无抛错彻底清空 `sharedConns`, r1 P2-5）迁移至 `dom-shared`。
   - 同步全部 4 处 `domIsolatedFiles.length >= 100` 下限至 `>= 70`（`rfc629:2488`、`rfc624:291`、`rfc691:558`、`rfc696:657`），保持 `test-harness-isolation.test.ts` 与 `unexpected-network-guard.test.ts` 永久隔离及 `analyzeFrontendDomSharedPurity` 全量强制校验。

---

## 测试与契约策略

新增契约测试 `packages/backend/tests/rfc700-ci-wave3-consolidation.test.ts`（并登记至 `scripts/ci/classify-ci-changes.ts:BACKEND_TEST_META_GUARD_FILES` 与 `scripts/ci/run-backend-frontend-contract-tests.ts` 三张契约列表），覆盖全部 10 项的正向与负向分支：
1. **T1a**：重型感知 `shared-readonly` 切块（Core Shard 2 切成均衡 2 corpus + 3 regular 且 `splitMemoryHeavyUnits` 后 0 偏斜；退化全 heavy 不返回空块；`laneLoads` 不双重计权；`<= 60` 文件与 `workers=1` 保持单块 `'shared-readonly'`）。
2. **T1b**：2D PG-first `planBackendShards`（Migration 8 片 & Nightly 16 片 PG 跨度 < 5s、`core` 保持单阶段、小集合无空片、反序确定性）。
3. **T1c**：`parseE2ETier('nightly-full')`、`filterE2EDiscoveryByTier(..., 'nightly-full')` 不截断、`parseE2EDiscovery(..., repoRoot, 'webkit')`（默认拒绝 webkit）、`buildCiPlaywrightConfig` 在无 tiers 与有 tiers 下均精确单选 webkit（缺失 fail-closed 抛错）、`assertE2ERuntimeSelection` 校验 `plan.expectedWorkers`、`e2e-full-nightly.yml` 与 `e2e-webkit-nightly.yml` 零 `--grep-invert` + `PLAYWRIGHT_WEBKIT=1` discovery + 加权分片 + Ubuntu `--workers=2`。
4. **T1d**：`assignNightlyShards` 通用 16 片覆盖全 82 个 Linux tag 各一次且 PG 均匀分散、`needsPg` 精确仅对含 PG 分片为 `true`、`l1-start` 首缓存为 `~/.bun/install/cache` 且不改 `env:` 锁、`verify` 保持 `tools-ref` 编译/缓存 `stub-opencode`、`daemon.ts` 将 `runtime-homes/` 留在 `tmpdir()`。
5. **T2a**：`rfc395V2PureFixtures.ts` 零 PG / 零 `sourceManifest` 传递导入、`MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES` 下发 `sharedAppPool: true` + `pgSharedBatch: true` 且 AST 强制拒绝 `new SQL`/`createTestDb`/`createPostgresqlDatabaseRuntime`/`DROP SCHEMA`、R2/V1 进 PG 批跑、4 份 raw-PG integration 保持隔离、`readFixtureCacheReferenceCatalogs` 缓存仍拒绝同毫秒等长篡改。
6. **T2b**：`buildExpectedCurrent` 事务前 `PRAGMA foreign_keys = OFF` 且产出行与预期逐项相等、`readTable('auth_login_policy')` 不增 `new Database(` 计数、`SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES === 4`（同步 `rfc691` 锁）、`negative.ts` 嵌套浅拷贝兼容深冻结 manifest。
7. **T2c**：4 个新 worker 级共享 E2E fixture 满足 `scope: 'worker'`、`captureRouteHits`、零 `bun:`（`sharedObservabilityTest` timeout `300_000`）；`sharedBasicTest` 总量 `>= 93`（86 + 7）且无任何 `startDaemon(`；6 份空库/demo spec 与 `inbox-badge-live` 保持隔离；`rfc636` 与 `rfc319-workflow-entries-and-shell-prefs` 恢复 `language: 'en-US'`；`rfc396GraphDevelopment.ts` 重启节拍与首启对齐；`rfc294-human-gate-restart` 带 `AW_E2E_OS_CADENCE_MS`。
8. **T3a**：`scopedLogger.ts` 自注册清理 + 悬空报错 + AST 校验拒绝 `.concurrent`/顶层调用/别名逃逸；`SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES` 仅放行字面量 `'git'`、拒绝 `--global`/`--system`/非 git 命令、不触碰 12 份黄金套件与 `MUTABLE_SINGLETON_HAND_FILES`。
9. **T3b**：`projectionStore.ts` 批更新与 `placeholder` 快路径在 SQLite & PostgreSQL 上与全量读模型完全等价（覆盖新 placeholder、已存在行 `dirtySeq`/`archivedAt` 保留、`tombstone` `changedScopes` 包含 `'all'`）；`statisticsOracle.ts` `immutableWorld` 默认 `false`；`fakeProcessSources({ immutable: true })` 输出逐项一致；`rfc653` 计数与对照 0 差异。
10. **T3c**：`frontendSourceCorpus.ts` 只读纯 Node 无 DOM/跨包依赖、`domIsolatedFiles` 降低至 `<= 86`（且 `>= 70`）同时所有非隔离 DOM 文件 100% 通过 `analyzeFrontendDomSharedPurity`。
