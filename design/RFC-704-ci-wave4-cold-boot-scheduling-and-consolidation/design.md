# RFC-704 Design: 后 RFC-700 CI 第四波零防护降级冷启消除、全通道调度与深度用例合并

- **Status**: Done (2026-12-15; 设计门 v2 & 实现门 v4 PASS; 详见 [acceptance.md](./acceptance.md))
- **Date**: 2026-12-14
- **RFC-294 Architecture Alignment**:
  - `packages/backend/src/bootstrap/persistenceHead.ts`（bootstrap 组合根只读叶）：新增私有进程级只读记忆化 + 惰性 PG loader（零 FS 写、零 mutator 导出、零 `module-singleton-exceptions.json` 变动）。
  - `packages/backend/src/platform/persistence/databaseProviderRuntime.ts`（platform persistence）：跳过已达 head 时的冗余 `binding.history?.()`，保留 `admitHistory` 全校验。
  - `packages/backend/src/platform/persistence/migration/epoch1/bundle.ts` + `offlineSourceUpgrade.ts`（platform persistence）：在既有 `histories` Map 内支持 `{ includePostgresql: false }` 惰性构建 `postgresql`（零新模块变量/导出 mutator，零 `module-singleton-exceptions.json` 变动），保留全量 345 文件 SHA-256 校验。
  - `packages/backend/src/bootstrap/epochMigration.ts` + `epochMigrationAuto.ts` + `packages/backend/src/modules/system-operations/infrastructure/local/autoUpgradeSessionLock.ts`（bootstrap + system-operations infrastructure）：`options.env` + `isAbsolute` 门控的 `bun:jsc` + SHA-256 SQLite manifest 磁盘缓存（命中前仍执行 345 文件校验）；锁轮询间隔由 1–2s 调至 200ms。
  - `packages/backend/src/platform/persistence/migration/postgresqlSourceReader.ts`（platform persistence）：`identityHighWater` 单条整数序号 `UNION ALL` 批查序列（含空序列短路）+ 复用 `fingerprint.postgresqlMajor`。
  - `packages/frontend/src/hooks/useWebSocket.ts`（frontend hook）：导出测试专用 `resetWebSocketPoolForTest()`，并在测试期通过 `Symbol.for('agent-workflow.vitest.moduleResets')` 惰性登记，生产零调用。
  - `packages/frontend/src/hooks/usePresence.ts` + `packages/frontend/src/stores/auth.ts`（frontend hook / store）：在测试期通过 `Symbol.for('agent-workflow.vitest.moduleResets')` 惰性登记既有 `resetPresence()` / `setGatewayReloadForTest()` 重置，避免 `setup.ts` 静态导入破坏 hoisted `vi.mock`，生产零开销。
  - `packages/frontend/src/components/clarify/mindmap/MindmapCanvas.tsx`（frontend component）：导出默认 `null` 的只读测试覆盖 Context `MindmapCanvasOverrideContext`，生产零开销、行为零变化。
  - **零偏离 RFC-294 分层边界，零修改 `architecture/module-singleton-exceptions.json`，零触碰并发 RFC-701/702/703 文件**。

---

## Wave 1: 调度均衡、生产冷启消除、全通道池化与管线缓存（T1a–T1e）

### T1a: Migration & Core 调度均衡 + Full CI Migration Timings 自动闭环
1. **`scripts/ci/run-backend-shard.ts`**:
   - **未测迁移默认权重对齐**：`defaultWeightMs = tier === 'core' ? 1_000 : DEFAULT_MIGRATION_FILE_MS`（`30_000`）。
   - **细粒度 `isolated-pg` 拆单**：导出 `ISOLATED_PG_SINGLE_FILE_THRESHOLD_MS = 5_000`。对于 `migration`/`all` tier 的 `pgIsolated` 文件，凡 `weightMs >= ISOLATED_PG_SINGLE_FILE_THRESHOLD_MS` 或未测（`!(file in weights)`）一律拆为 1 文件独立单元，仅将 `< 5_000ms` 已知小文件按桶合并。
   - **SQLite release-matrix 批粒度**：`SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES` 由 `4` 调至 `2`（同步更新 `rfc691:275` 与 `rfc700:212`）。
   - **Core `isolated` 细粒度分桶**：`tier === 'core' && workers > 1` 时将 `isolated` LPT 桶数由 `workers` 升至 `Math.min(isolated.length, workers * 2)`。
   - **`shared-sqlite-app` 语料块切块保护**：`splitAppClusteredChunks` 当 `appCorpus` 预计权重 `> 45_000ms` 且文件数 `>= 2` 时按 LPT 最多拆 2 块。
2. **`scripts/ci/backend-shards.ts`**:
   - `loadBackendTimingWeights(repoRoot, tier)` 对 `tier === 'migration'` 叠加 `.github/backend-migration-test-timings.json`（缺失时优雅回退 `.github/backend-test-timings.json`）。
   - `planBackendShards`（`tier === 'core' && total >= 4`）：保持 `SHARED_CORPUS_CLUSTER_FILES` 钉入 Shard 2（索引 1），新增将 `SQLITE_APP_CORPUS_CLUSTER_FILES` 钉入 Shard 3（索引 2）、将 `SQLITE_INMEMORY_CORPUS_CLUSTER_FILES` 钉入 **Shard 4（索引 3，避开已带 45s `SHARD_1_SETUP_OFFSET_MS` 的 Shard 1）**；每次钉入前均检查 `remainingAfterCluster >= emptyShardCount`（r1 P1-2：小文件集绝不触发空片异常）。
3. **Full CI Migration Timings 自动闭环（`.github/workflows/ci-work.yml` / `.github/workflows/ci-timings.yml` / `scripts/ci/refresh-backend-timings.ts` / `scripts/ci/compose-backend-timings.ts` / `scripts/ci/classify-ci-changes.ts`）**:
   - `ci-work.yml` `test-backend-migration` 上传 `backend-migration-timings-${{ matrix.shard }}`（`if: success() && matrix.os == 'ubuntu-latest'`）。
   - `refresh-backend-timings.ts`（L261 产物正则增加 `migration`、L317 `jobId` 映射 `'migration' -> 'test-backend-migration'`、L360 `expectedFiles` 按 `'migration'` 过滤）与 `compose-backend-timings.ts` 支持 `--tier migration`，写入 `.github/backend-migration-test-timings.json`（+ `.source.json`）；同步更新 `ci-backend-timing-refresh.test.ts:499,738`。
   - **下行步变自适应 EWMA（r1 P1-1）**：仅在**下行下降且未被上界截断**（`eff < prev * 0.65 && !wasClamped`）时使用 `0.15 * prev + 0.85 * eff`（上行尖峰仍维持 `0.35 * prev + 0.65 * eff` 阻尼，绝不放大尖峰）；同步更新 `rfc634:311-326`。
   - `ci-timings.yml` 增加 `has_migration_timings`（要求 8/8 `ubuntu-latest` migration shard 成功）并产出 reviewed `backend-migration-test-timings.json`；`classify-ci-changes.ts` `isBackendTimingsOnlyPath` 识别 `.github/backend-migration-test-timings.json` 与 `.source.json`。

### T1b: 冷启历史冗余消除 & `rfc398` 提速
1. **`packages/backend/src/bootstrap/persistenceHead.ts`**:
   - 新增私有只读记忆化 `cachedPostgresqlCatalogs`、`cachedPostgresqlLoader`、`cachedCatalogCache`。
   - `persistenceCatalogCache()` 返回的 `HistoryCatalogCache` 接收惰性回调 `async (plan, metaTables, postgresqlMajor) => getPostgresqlCatalogLoader()(plan, metaTables, postgresqlMajor)`：SQLite 路径彻底零触发 `persistencePostgresqlCatalogs()`（`1,212ms → 0.01ms` 本地），PG 路径仅首次构建并全进程复用（`rfc349-target-coverage-linear-grouping` `30.3s → <1.5s`）。
2. **`packages/backend/src/platform/persistence/databaseProviderRuntime.ts:632,790`**:
   - SQLite（L632）与 PG（L790）处仅在 `installed < head.contract.version` 时调用 `binding.history?.()`；`installed >= head.contract.version` 时跳过冗余历史构建，保留下方 `admitHistory` 全量校验与 `maybePreMigrationBackup` / `substitutePersistenceSchemaHistory` 行为。
3. **`packages/backend/src/platform/persistence/migration/epoch1/bundle.ts` + 经核实的 SQLite-only 调用方（r1 P0-1）**:
   - 新增 `FrozenEpoch1SqliteHistory = Omit<FrozenEpoch1History, 'postgresql'>`。
   - 在现有单一 `const histories = new Map<string, { sqlite: Promise<FrozenEpoch1SqliteHistory>; postgresql?: Promise<PostgresqlMigrationHistory> }>()` 中支持重载 `loadFrozenEpoch1History()` 与 `loadFrozenEpoch1History({ includePostgresql: false })`：
     - **每次调用（含缓存命中）均先执行 `const folders = await resolveFrozenEpoch1Folders()` → `verifyFrozenEpoch1Files(folders)` 校验全部 345 份 SQLite+PG 文件**；
     - 同一 `chainDigest` 先被 `{ includePostgresql: false }` 命中后，若后续以默认/`includePostgresql: true` 调用，则在原条目上惰性填充 `entry.postgresql` 并校验 `postgresql.head.contract.digest === frozenEpoch1Contract.digest`；
     - 失败清理隔离：`sqlite` 失败仅当 `histories.get(chainDigest) === entry` 时删除整条；`postgresql` 失败仅清除 `entry.postgresql = undefined`，绝不污染成功缓存或残留拒收 Promise。
   - **仅在经核实完全不读取 `.postgresql` 的 SQLite 路径启用 `{ includePostgresql: false }`**（**绝不修改 `supportedSources.ts` 或 `artifactSourceReader.ts`**）：`packages/backend/src/platform/persistence/migration/offlineSourceUpgrade.ts:94`（`upgradeFileCopy`）、`packages/backend/tests/helpers/releaseUpgrade/source.ts:60`（`built.provider === 'sqlite'`）、`packages/backend/tests/helpers/releaseUpgrade/build.ts:1239`（`buildExpectedCurrent`）、`packages/backend/tests/helpers/rfc398FrozenSqliteFixture.ts` 与 `epochMigration.ts` 缓存准入校验。
4. **`packages/backend/src/bootstrap/epochMigration.ts` + `autoUpgradeSessionLock.ts` + `epochMigrationAuto.ts` + `rfc398AutoUpgradeResume.ts`（r1 P0-2）**:
   - 在 `epochMigration.ts` 抽出 `loadSqliteSourceManifestWithOptionalTestCache(env)`：
     - 从 `options.env ?? process.env` 读取 `AW_TEST_FIXTURE_CACHE_DIR`，仅当非空且 `isAbsolute(cacheDir)` 时启用（生产默认不启用）；
     - **命中前必先调用 `const history = await loadFrozenEpoch1History({ includePostgresql: false })`**（~15ms，全量校验 345 份冻结文件并获取 `history.chainDigest`，绝不绕过防篡改门禁）；
     - 采用 **`bun:jsc` `serialize`/`deserialize`**（保留 `compileSqlitePrefixCatalogs` 的对象引用共享，避免 JSON 膨胀）+ 紧凑二进制包头 `[magic, version=1, chainDigest, sha256(payload)]` + 原子写临时文件再 `renameSync`；任何摘要不匹配或解码异常一律 fail-closed 回退全量 `loadSupportedSourceManifest()`。
   - `autoUpgradeSessionLock.ts` 轮询间隔 `1000ms`/`2000ms → 200ms`（总超时与接管语义不变）；`epochMigrationAuto.ts:94` 监控轮询 `1000ms → 200ms`；`rfc398AutoUpgradeResume.ts:144` `SQLITE_RESUME_CONCURRENCY` 从 `3 → 5`。

### T1c: 全通道 Core 池化复用至 `windows-platform.yml` 与 `run-backend-frontend-contract-tests.ts`（r1 P1-3）
- 从 `scripts/ci/run-backend-shard.ts` 导出 `partitionBackendCoreExecutionChannels(files, options)`，产出带完整 per-command `env`、`--timeout=30000` 及 SQLite-only 三重门控（`!hasPostgresqlUrl && AW_TEST_PROVIDERS === 'sqlite'`）的通道列表（`shared-readonly`、`shared-sqlite-migration`、`shared-sqlite-inmemory`、`shared-sqlite-app`、`shared-sqlite-git-http`、`shared-sqlite-git-subprocess`、`isolated`），并在 `shared-readonly`/`shared-sqlite-app`/`shared-sqlite-inmemory` 保持语料归簇。
- **`scripts/ci/run-backend-file-list.ts`**: 扩展 `BackendFileListChannelCommand` 携带 `env?: Readonly<Record<string, string>>`，`--shared-pool` 改用 `partitionBackendCoreExecutionChannels`（统一 POSIX 路径比较以兼容 Windows）；在 `.github/workflows/windows-platform.yml:993` 启用 `--shared-pool`（128 份中 115 份批跑，仅 13 份隔离）；同步更新 `rfc634:534-563`。
- **`scripts/ci/run-backend-frontend-contract-tests.ts`**: 扩展 `ContractFastPathChannelCommand` 携带 `env`，改用 `partitionBackendCoreExecutionChannels` 并对内存重型单元沿用高内存并发上限（`timings` 档 36 份中 19 份隔离降至 6 份，消除 5 次冷 `census.ts` 解析）；同步更新 `rfc631:341-348`。

### T1d: 修复 Playwright 跨 Project 分层破坏 Worker 共享夹具（r1 P1-4）
- **`scripts/ci/e2e-shards.ts` + `scripts/ci/plan-e2e-shards.ts` + `playwright.ci.config.ts`**:
  - `partitionShardFilesIntoDurationTiers` 增加显式可选参数 `options?: { readonly coalesceSingleProject?: boolean }`（默认 `false`，100% 保持 4 参调用向后兼容 `rfc635:115-168`）；当 `coalesceSingleProject: true`（由 `plan-e2e-shards.ts` 对 `tier === 'os-core'` 传入）时返回单一合并 tier（`tier: 0`, `${project}-tier-0`，规格按耗时降序 + 同共享夹具亲和排序）。
  - `planE2EShards` 在 `os-core` 多分片（如 Windows 2 片）下将 `commit-push.spec.ts` 与 `commit-push-rejection.spec.ts` 捆绑为同一调度亲和项（保证同落一片同 project 100% 命中 `sharedCommitTest`）。

### T1e: `Lint` / `Build binaries` / Core CLI 缓存 / Nightly 缓存优化（r1 P0-3, P1-5）
- **`.github/workflows/ci-work.yml`**:
  - `lint` 作业：将 `lint:promises`（与条件 `depcheck`）移至 Lane 4 紧随 `bun run typecheck` 后串行执行；
  - `test-backend`（Core 4 分片）：只读挂载已有 `backend-cli-bin-v1-...` 缓存（命中时传入 `AW_BACKEND_CLI_BINARY`，未命中优雅回退 `bun run src/main.ts`）；
  - `build-binary` 作业：在 `scripts/build-binary.ts` 新增 `--daemon-worker <manifestPath>` 子进程入口，主流程将 `agent-workflow-e2e` 派发至以独立临时目录 `tempCwd` 为 `cwd` 的子进程（`tsconfig` / 入口 / 输出均用绝对路径，`generatedContents` 经 `tempCwd` 临时文件传递并在 `finally` 清理），与主进程 `agent-workflow` 编译并行执行（保留 `root-test-entrypoint.test.ts:650-734` Windows Bun 缓存排除与 `ci-design-link-selection.test.ts` `lychee-action@v2` 契约不动）。
- **Nightly 工作流**：
  - `.github/workflows/maintenance-soak-nightly.yml` + `scripts/rfc338-maintenance-soak.ts`：新增 `--prepared-db-cache` 选项与 `zstd` 缓存（key 含 `packages/backend/db/migrations/**`、`packages/backend/db/schema-history/**`、`scripts/perf-seed.ts`、`scripts/perf-corpus.ts`、`scripts/rfc338-maintenance-soak.ts`），复用已 `runSeed + prepareSoakDataset` 后的只读基线拷贝至临时路径执行完整 2×180s 浸泡窗口，并挂载 `backend-cli-bin` 缓存。
  - `.github/workflows/backend-macos-nightly.yml`：补齐 `release-sqlite-templates`、`release-mock-opencode-bin`、`backend-cli-bin` 三件套缓存。
  - `.github/workflows/visual-regression-nightly.yml`：保留 Linux 缓存命中下的无条件 `playwright install-deps chromium`（保证 0.2% 像素级字体栈一致）并启用 `--workers=2`。

---

## Wave 2: 边界守卫/黄金/隔离收回 + Frontend `dom-isolated` + E2E 共享夹具（T2a–T2d）

### T2a: 边界守卫归并 `census.ts` + `backendBatchPurityAnalyzer.ts` 单遍 `FilePurityFacts`（r1 P1-10）
1. **13 份 S15 `*-application-boundary.test.ts`（`rfc681..695`）**：新增 `packages/backend/tests/architecture/applicationBoundaryHelpers.ts` 基于 `backendUnits(REPO_ROOT)` 的已解析 `unit.source` 提供 `declaredNames` / `reExports` / `specifiers`，迁移全部 13 份文件（零断言变动，`104.7s → ~5s`），自动入 `SHARED_CORPUS_CLUSTER_FILES`。
2. **`errorCategoryCensus.ts` / `rfc662`、`tableOwnership.ts`、`rfc678`、`directReads.ts`、`test-suite-policy`、`rfc395-ii-pre-architecture-lock`、`rfc305-architecture-lock`**：
   - `errorCategoryCensus.ts` 复用 `census.ts` `SourceUnit` + 负控仅增量覆盖单文件；
   - `tableOwnership.ts` 用 `WeakMap` 提升 255 表 `Set/Map` 索引与 RegExp（零触碰并发中的 `rfc656-table-owner-corrections-boundary.test.ts`）；
   - `rfc678-workgroup-task-room-into-task-execution-boundary.test.ts` 迁入 `backendUnits(REPO_ROOT)`；
   - `packages/backend/tests/helpers/model/directReads.ts` 预编译 `Map<string, Set<string>>` + 零误报子串预过滤；
   - 迁移 `test-suite-policy`、`rfc395-ii-pre-architecture-lock`、`rfc305-architecture-lock` 复用 `census.ts`。
3. **池无关单遍 `FilePurityFacts`（`backendBatchPurityAnalyzer.ts`）+ `rfc629-ci-optimization-invariants.test.ts`**：
   - `extractFilePurityFacts(relPath, source, resolveImport)` 单遍收集完全池无关的原始 AST 事实（imports、exports、calls、writes、string literals、scoped-helper usages、`describeEachProvider`/`describeV*` 选项、`git` 子进程参数等）；8 个 `analyze*` 函数保留各自独立的 `AUDITED_SUPPORT_FILES`、`BANNED_IMPORTS`、`BANNED_TEST_SYMBOLS`、`DROP SCHEMA` / `BANNED_PG_ENV_NAMES` / `--global`/`--system` / scoped-helper 校验规则，仅从缓存的 `FilePurityFacts` 派生判定，确保与原 8 遍遍历 **100% 逐条 violation 字符串等价**。
   - 在 `rfc629-ci-optimization-invariants.test.ts` `SHARED_POOL_CACHES` 补齐 `gitHttpCache`、`gitSubprocessCache`、`migV2V3Cache`、`migEachProviderCache` 与共享 `factsCache`，并在 `analyzeBackendE2eContractSource` / `findDesignPrototypeOrMetricsReads` / `findSnapshotDirReferences` 对 `src/` 加含 `\\u`/`\\x` 保护的子串预过滤。
   - 新增 `SQLITE_INMEMORY_CORPUS_CLUSTER_FILES`（同步更新 `sync-backend-shared-pool.ts` 与 `rfc629` 池同步守卫）。

### T2b: 12 份 S15 黄金助手 `dump()` 优化 + Core 隔离收回 + CLI 二进制接入（r1 P1-6）
1. **12 份 S15 黄金助手**：新增 `packages/backend/tests/helpers/goldenDbSnapshot.ts`：
   - 接收每助手专属 `serializeRow` 回调（完整保留 `taskRouteReadGoldens` `plain()` vs `reviewDispatchGoldens` `clone()` 的 `bytes-sha:`/`bytes:` 序列化契约）；
   - 缓存每连接 `tableNames`，SQLite 经 `total_changes()` 短路（`before` 匹配上次 `after` 时复用、`after` 未变时直接返回 `before`），变化时将 `UNION ALL EXISTS` **按 `<= 64` 表分块**查出非空表再 `SELECT *` 并与 `before` 键集合并求差（删除清空的表准确产出删除 diff，且全程不触发 `statementRecorder`）。
2. **Core 隔离提速与收回**：
   - `rfc690-ci-zero-loss-consolidation.test.ts:301` 改用 `packageUnits(REPO_ROOT, 'packages/backend/tests/architecture')` 验证缓存身份复用；`isExactSqliteOnlyProviderOption` 放行 `{ providers: ['sqlite'], resetBetweenTests: false }`。
   - `architecture/rfc376-report.test.ts`（或 `architectureReportGitSource.ts`）缓存不可变 commit OID 的 `readReportSource` 快照。
   - `daemon-start.test.ts`、`cli.test.ts`、`rfc395-boot-drift-guidance.test.ts` 接入 `resolveBackendCliCommand()`。
   - 收回 ~28 份低摩擦 Core 隔离文件：`rfc396-mr-bridge.test.ts`（L83 `process.once` → `afterAll`）、`tasks.test.ts`（`process.once` → `afterAll`）、`singleMemberWorkspaceFixture.ts`（`appHome` 参化 + `afterAll`）、3 份 `useScopedEnv`、3 份 `useScopedSpy`（避让并发 `rfc396-current-evidence-git.test.ts`）、以及纯 `execFileSync('git', ...)` 改用 `gitProcess` 的 ~11 份文件。

### T2c: Frontend `dom-isolated` 减半（保持 4-Project 契约）+ 分片权重修正 + 纯 Node 剥离（r1 P0-4, P1-7）
1. **`packages/frontend/tests/weightedShardLogic.ts`**: 为 `dom-isolated` 项的调度权重增加可配置的建壳底数 `DOM_ISOLATED_ENV_OVERHEAD_MS = 2_500`（在 `estimateFrontendTestWeight` 叠加并同步更新 `rfc635:993-996` 契约断言，使分片均衡不再低估快速 `dom-isolated` 文件的 VM/setup 开销）。
2. **`packages/frontend/src/hooks/useWebSocket.ts` + `usePresence.ts` + `stores/auth.ts` + `packages/frontend/tests/setup.ts`**: 导出 `resetWebSocketPoolForTest()` 清空 `sharedConns`；三个前端模块在检测到测试期 `Symbol.for('agent-workflow.vitest.moduleResets')` 钩子时惰性登记各自清理函数（`resetWebSocketPoolForTest()`、`resetPresence()` 与既有 `setGatewayReloadForTest(() => window.location.reload())`，避免 `setup.ts` 静态导入干扰 `dom-isolated` hoisted `vi.mock`）；在 `setup.ts` 的 `afterEach` 与 `restoreWorkerBaseline` 执行全部已加载模块清理函数；同步放行 `rfc629-ci-optimization-invariants.test.ts:1961,2006,2900` 中对应已由 `setup.ts` 清理的三项。
3. **`packages/frontend/src/components/clarify/mindmap/MindmapCanvas.tsx` + `packages/frontend/tests/helpers/memoryRouter.tsx`**:
   - 在 `MindmapCanvas.tsx` 导出 `MindmapCanvasOverrideContext`（默认 `null`，生产零调用/零分支开销），9 份（避让并发文件）`MindmapCanvas` 测试各自在测试内以 `<MindmapCanvasOverrideContext.Provider value={...}>` 精确保留原有静态/交互 stub 并直接迁入 `dom-shared` — **保持精确 4-project Vitest 拓扑不变**！
   - 配合 `renderWithMemoryRouter` 迁移 4 份零 `vi.mock` 单例 + 16 份 `@tanstack/react-router`（避让并发 `rfc396-graph-workspace.test.tsx` 与 `review-multidoc-view.test.tsx`）+ 3 份 `__root + router` + 3 份 `useWebSocket` + 3 份 `RuntimeList + api/client` + 3 份 `useTaskSync + api/client` + 9 份 `MindmapCanvas` 共 ~41 份进入 `dom-shared`（`domIsolatedFiles: 84 → ~43`，同步更新 `rfc624`、`rfc629`、`rfc691:558`、`rfc700` 四处 `>= 70 → >= 30` 防空表下限，严保 `test-harness-isolation.test.ts` 与 `unexpected-network-guard.test.ts` 留在 `dom-isolated`）。
4. **纯 Node 剥离**：将 ~20 份纯 `.test.ts` 文件从 `dom-shared` 迁入 `source-guards`（跳过并发中的 `tab-callsite-contract.test.ts`）。

### T2d: Playwright E2E 慢 Spec 瘦身 + 零冲突共享 Worker Fixture 扩容（r1 P0-5, P2-3）
1. **慢 Spec 内部优化**（严格避让并发 `rfc396-graph-care-repair` / `rfc396GraphDevelopment` / `mode-basic.ts`）：
   - `e2e/repo-group-launch.spec.ts`：`beforeAll` 建 2 个只读夹具库复用，解除无关测试串行；
   - `e2e/main.spec.ts`：RFC-027 与 RFC-029 复用同一已建任务查抽屉（保留全部断言），poll 间隔 `300–500ms → 100ms`；
   - `e2e/focus-ring-clip.spec.ts`：`.sidebar` 仅在首个桌面路由与首个 `@720` 路由各审一次（省 ~700 次冗余 CDP 往返），`auditPage` 前等在途 `/api/*` 落定消除抖动重试，Linux `routeWorkerCount 2 → 3`；
   - `e2e/a11y.spec.ts`：`beforeAll` 并发启动 `seedTerminalTask()`，多 tab 并行跑 Axe；
   - `e2e/task-lifecycle-states.spec.ts`：共享只读夹具库，将 `done`/`awaiting_review` 并发化；
   - `e2e/commit-push-rejection.spec.ts`：并行初始化 bare/working 仓库（并随 T1d 与 `commit-push.spec.ts` 同片同 project 共享 `sharedCommitTest`）。
2. **零协议冲突共享 Fixture 扩编**：
   - 直接迁入现有共享夹具（3 份）：`nav-redesign` → `sharedBasicTest`；`rfc630-observability` → `sharedObservabilityTest`；`rfc319-worktree-and-commit` → `sharedCommitTest`。
   - 新增 3 套零协议冲突的共享夹具（覆盖 9 份 PR-full spec，不改任何 `mode-intent`/`mode-workgroup-matrix`/`mode-basic` 协议）：
     - `e2e/shared-workflow-matrix-fixture.ts`（**3 份**：`workflow-matrix`、`workflow-matrix-part2`、`workflow-matrix-advanced` — 均已共用 `workflowMatrix.ts` + `AGENT_FIXTURES`；排除 `rfc354-nested-frames-ui` 避免 `'matrix-nested-worker'` 409 冲突）；
     - `e2e/shared-development-fixture.ts`（**4 份**：`rfc310-digital-employee-journey`、`rfc319-digital-employee-p1`、`rfc310-zero-config-onboarding`、`rfc319-de-authoring-and-scope`）；
     - `e2e/shared-workflow-acl-fixture.ts`（**2 份**：`rfc319-workflow-acl-matrix`、`rfc319-workflow-list-and-acl` — 共用 `helpers/rfc319WorkflowList`）。

---

## Wave 3: Migration PG 深度提速 + Core 剩余超级单文件算法优化（T3a–T3b）

### T3a: Migration PG Harness 深度提速（r1 P0-6, P0-7, P1-8, P1-9, P2-1, P2-2）
1. **Q3 Harness（`rfc395Q3SwitchHarness.ts` / `rfc395Q3PhaseBoundary.ts`）**：
   - 目标库改用每 worker 池化 PG 库 + 脏表/脏序列 `TRUNCATE RESTART IDENTITY CASCADE`（含完整 meta 表清理与 `shared.close()` 连接池关闭），替代 ~44 次每用例 `CREATE/DROP DATABASE`；
   - 共享源库改从集群模板 `aw_tpl_e1_*` 克隆替代每文件从头 `migratePostgresqlSchema`；
   - `rfc395Q3PhaseBoundary.ts:192` PG 并发度由 `2` 调至 `4`。
2. **V2V3 / V1 / `rfc602` / `PG_ISO` 批量优化**：
   - 使用既有 `initialSourceVersion: 'head'` 契约（r1 P0-6：不隐式保留未重置 DB），为 7 份 V2V3（`rfc626-source-readers-upgrade`、`rfc395-v1-source-readers`、`rfc395-v1-offline-upgrade`、`rfc626-freeze-record`、`epoch1-permission-text-backup`、`rfc395-v1-source-identification`、`rfc395-v2-integration-sources`）+ 2 份 `PG_ISO`（`rfc395-v3-source-access`、`rfc395-v1-source-evidence` 的 head-only describe）显式传 `{ initialSourceVersion: 'head' }` 启用 `truncate` 复用；
   - `packages/backend/src/platform/persistence/migration/postgresqlSourceReader.ts:93–115`：`if (sequences.length === 0) return []` 短路，用整数序号 `idx` 单条 `UNION ALL` 批查序列并按 `idx` 精确还原顺序；复用 `fingerprint.postgresqlMajor`（断言 PG 下非空）去掉 L291 重复查询；
   - `rfc395FixtureGeneration.ts:227–274` 合并 `computePgDdlFingerprint` 5 条串行 `pg_catalog` 查询为单条 CTE（r1 P1-9：保持会话重置各 `DISCARD` 语句独立执行，不引入隐式事务块风险）；
   - `rfc602-code-history-index-upgrade.test.ts` 接入 `h.installFixture(...)` + `withR2TargetHarness(..., { resetStrategy: 'truncate' })`；
   - 收编经逐一核实的纯净 `PG_ISO` 文件（r1 P0-7：严保 `rfc395-v3-switch-crash-matrix.test.ts`、`rfc395-v3-hosted-job.test.ts`、`rfc395-af1-hosted-installation.test.ts`、`rfc374-node-run-seq-migration.test.ts` 保持隔离）：
     - 6 份 `v3-switch-*`（`rfc395-v3-switch-providers`、`rfc395-v3-switch-rollback-providers`、`rfc395-v3-switch-missing-plan-providers`、`rfc395-v3-switch-missing-freeze-providers`、`rfc395-v3-switch-backup`、`rfc626-family-cutover-mode-switch`）：审计并将 `rfc395V3SwitchJourney.ts` 加入 `MIGRATION_PG_V2_V3_AUDITED_SUPPORT_FILES` + `describeV3SwitchJourney` 加入 `MIGRATION_PG_V2_V3_HARNESS_CALLEES`，收窄 `MIGRATION_PG_V2_V3_EXCLUDED_FILENAME_RE` 为 `/(?:^|[-/])crash-matrix(?:[-.]|$)|pre-seq/`，迁移 `setDefaultTimeout → ensureMinDefaultTimeout`，并更新 `rfc700:640-647,695-705`（以 `rfc395-v3-switch-crash-matrix` 维持排除负控）；
     - `rfc395-v3-template-and-truncate-parity.test.ts` 改用 `useScopedEnv` + `ensureMinDefaultTimeout` 入 `V2V3` 池；
     - `rfc395-boot-rule-coverage.test.ts` 改从 `rfc395V2PureFixtures` 导入 `emptyV2Content`，4 份纯单测（`rfc398-split-test-coverage`、`release-upgrade-matrix-negative-sidecar`、`rfc626-release-upgrade-fixtures`、`release-upgrade-matrix-negative-seed`）去 PG 运行时导入 → 回归 `PURE_SQLITE`；
     - 5 份无 `DROP SCHEMA` 的近净 `EACH` 文件按实测纯净度收编（若需 helper 变更且超出最小范围则保持隔离）；
   - 并行化 `rfc395-production-source-manifest.test.ts`（5 个独立 scratch 库测试并发 3）与 `rfc625-source-manifest-native.test.ts`（`cold` + `uncached` `Promise.all`）。

### T3b: Core 剩余超级单文件算法提速（r1 P0-8, P1-8）
1. **`packages/backend/tests/architecture/transactionEffects.ts`**（`rfc629-shared-program-guards.test.ts`）：
   - **零漏报纯 AST 别名与类型依赖闭包**：在初始单遍 AST 扫描中覆盖全工作区非 `node_modules` 源文件（含 `packages/shared/src/**`），建立 `nameAliases`、`typeDependentsByRef`（含 `import`/`export` 重命名、`interface`/`class` 继承、类型别名、泛型容器 `Box<T>`/`Holder<F>` 与推断泛型调用）、`propSigNamesByRefType`（含 `PropertySignature`、`PropertyDeclaration`、构造函数参数属性 `ParameterDeclaration`、字面量 `Record<'k', V>` 与字面量重映射 `MappedTypeNode`）、`wildcardMemberRefTypes`（对动态键 `Record<string, V>`、索引签名与非字面量 `MappedTypeNode` fail-open 退回全量检查）以及 `defaultExportedNames`（覆盖 `export default ident` 与 `export { ident as default }`）+ `defaultImportNames`。
   - **Phase 1 & Phase 2（按需转发索引与零漏报预过滤）**：Phase 1 按 `pending` runner 需求解析 `forwardSitesByCalleeName`；Phase 2 对 `PropertyAccessExpression` 经 `phase2PropertyNames`（`runnerBaseNames` + `propSigNamesReachableFromTypes` + `expandAliases`）预过滤，裸标识符经精确词法符号解引用检查零漏报跳过非 runner 具名函数。
   - **Phase 3（自顶向下可达遍历 + 上下文匿名箭头双索引）**：由全仓 ~10 万调用自底向上改为从 621 个 `scopes` 自顶向下可达遍历；同时维护具名 `objectMemberFnsByName`/`classMethodFnsByName` 与延迟构建的 `contextualFuncImplsByPortDecl`（确保 `const h: Notifier = () => ...` 零漏报）。
   - **Phase 5（动态提取 `child_process.d.ts` + 全量保留 `new` + 零漏报预过滤）**：从 TypeScript `Program` 动态提取 `@types/node/child_process.d.ts` 中所有声明与成员名，结合全部 `EFFECT_TARGET_ROWS` 精确容器类型种子与 `propSigNamesReachableFromTypes` / `expandAliases` 过滤属性访问，全部 `ts.NewExpression` 不做预过滤，裸标识符走精确词法符号解引用检查。
   - **强校验验收**：优化前后 `scopes`（`621`）、`entryDeclarations`（`228`）、`forwarders`（`89`）、`unresolvedCallbacks`、`resolvedTargets`、`allowanceHits`、`findings`、`outerAccumulations` 必须**逐项精确相等**，且 `rfc653-transaction-effects.test.ts` 与 RFC-704 合成差分回归（构造函数参数属性、别名类型导入、`export default ident`、`export { ident as default }`、`new MyWs(...)`）全部通过。
2. **`packages/backend/tests/helpers/statisticsOracle.ts`**:
   - 在 `immutableWorld: true` 下仅为预言机侧 `env.oracle` 的 `sources.calls` 包一层按查询键记忆化的只读代理（`env.projected` 100% 直连真实 SQLite `db`）。

---

## T4: 契约回归套件与 `--tracked-only` 池同步（r1 P2-4）

- 为 `scripts/sync-backend-shared-pool.ts` 增加 `--tracked-only` 参数（经 `git ls-files` 过滤 `discoverBackendTests`，绝不把并发会话未追踪的 RFC-701/702/703 新测试扫入 `scripts/ci/backend-shared-pool.ts`）。
- 新增 `packages/backend/tests/rfc704-ci-wave4-consolidation.test.ts` 覆盖全部 T1a–T1e、T2a–T2d、T3a–T3b 正负向契约与防回退断言，登记至 `scripts/ci/classify-ci-changes.ts` 与 `scripts/ci/run-backend-frontend-contract-tests.ts`。
