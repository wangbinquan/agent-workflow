# RFC-705 Technical Design: 后 RFC-704 CI 第五波零防护降级二进制瘦身、全链路调度与深度用例合并

- **状态**: Done (2026-12-15; 详见 [acceptance.md](./acceptance.md))
- **修订**: v3（已吸收独立功能设计门 r1 全部 10 P0 / 12 P1 / 4 P2 及 r2 全部 1 P1 / 2 P2 意见）
- **关联**: [proposal.md](./proposal.md) | [plan.md](./plan.md)

---

## 1. Wave 1 详细设计（T1a–T1e）

### T1a · 嵌入式 `schema-history/epoch2` Gzip 压缩

1. **构建端（`scripts/build-binary.ts`）**
   - 保持 `renderGenerated(managedProcessLauncherSource, gitCredentialHelperSource, options?)` 向后兼容：`options?: { readonly includeFrontend?: boolean; readonly compressedSchemaHistoryDir?: string }`。缺省 `compressedSchemaHistoryDir` 时仍直接 import 原始磁盘 `.json`（兼容既有单测 `build-binary-virtual-embed.test.ts` 与 `rfc370-maintenance-worker-real-effects.test.ts`）；传入时遍历 `walkFiles(schemaHistoryDir)` 将 `import` 指向 `join(compressedSchemaHistoryDir, `${rel}.gz`)`（`SCHEMA_HISTORY_FILES` 键名仍为原始 `rel`，如 `'0000_baseline.contract.json'`）。
   - 新增纯导出函数 `prepareCompressedSchemaHistory(targetDir: string, sourceDir?: string): { readonly dir: string; readonly rawBytes: number; readonly compressedBytes: number; readonly fileCount: number }`：
     - 使用 `node:zlib` `gzipSync(readFileSync(abs), { level: 9 })`（不传非法 `mtime` 字段），压缩后将 gzip 头的第 10 字节（OS 字节 `gz[9]`）规一化为 `0x03`（Unix），保证跨 Linux/macOS/Windows 逐字节确定性输出，并写入 `join(targetDir, `${rel}.gz`)`。
     - **Windows 跨盘符与生命周期安全约束**：在 `main()` 中，对所有非 `mocksOnly` 且非 `--daemon-worker` 的构建路径（**同时覆盖 `cliOnly` 分支与 production / e2e 编译分支**），在统一的外层 `try { ... } finally { await rm(compressedHistoryDir, { recursive: true, force: true }) }` 内创建同盘构建暂存目录 `join(outDir, `.schema-history-gz-${process.pid}-${Date.now()}`)`（与 `packages/backend/src/embed.generated.ts` 必在同一盘符，确保 `relImport(abs)` 在 Windows 上永远生成合法相对路径；且 `dist/` 已 gitignore），保证并行 `--daemon-worker` 子进程退出后才清理。
   - 同时为 `MIGRATION_FILES` 新增对称导出 `export const SQLITE_MIGRATION_BUNDLE_DIGEST = ${JSON.stringify(fileBundleDigest(migrationsDir, migFiles))}`，同步在 `packages/backend/src/embed.generated.ts` 增加空字符串开发桩并在 `packages/backend/src/embed.ts` 导出 `embeddedSqliteMigrationBundleDigest(): string`（供 T2a `migrationsFolder.ts` 使用）。
   - 同步更新 `packages/backend/tests/build-binary-virtual-embed.test.ts` 对 `renderGenerated(...)` 调用形态的字面量断言，并补充压缩嵌入编译烟测（验证单二进制体积大幅缩小且 `persistenceHead()` / `readSchemaHistoryFiles(SCHEMA_HISTORY_FILES)` 与磁盘原始历史逐字节一致）。

2. **运行端（`packages/backend/src/platform/persistence/schema/history/artifacts.ts`）**
   - 引入 `gunzipSync`（`node:zlib`），新增纯辅助函数：
     ```ts
     function readJsonArtifact(path: string): unknown {
       const raw = readFileSync(path)
       const text =
         raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b
           ? gunzipSync(raw).toString('utf8')
           : raw.toString('utf8')
       return JSON.parse(text) as unknown
     }
     ```
   - `artifacts.ts` 内全部 4 处 `JSON.parse(readFileSync(..., 'utf8'))`（`readHistoryPostgresqlCatalogs`、`selectVersionPostgresqlCatalog` 两处、`readVersionArtifacts`）统一改为 `readJsonArtifact(...)`。
   - 磁盘未压缩 `.json` 直接走 UTF-8 分支零开销；二进制内压缩 `.json.gz` 自动解压后进入同一条 SHA-256 摘要校验与链校验，篡改任意 1 字节仍 fail-closed。零模块级可变状态，完全遵守 `rfc546`/`rfc549`/`rfc632`。

---

### T1b · `e2e-macos` 3 核稳态化与双产物缓存严格隔离

1. **`e2e/rfc396-graph-care-repair.spec.ts:233`**
   - 将 `AW_E2E_OBSERVER_POLL_CAP_MS: process.platform === 'win32' ? '500' : '250'` 改为 `process.platform === 'linux' ? '250' : '500'`，在 3 核 macOS 上减半 69 MiB Mach-O 桩拉起频率。
2. **macOS 3 核有界并发**
   - `e2e/runtime-scenario-matrix.spec.ts` 与 `e2e/runtime-scenario-matrix-claude.spec.ts`：`const SCENARIO_CONCURRENCY = process.platform === 'darwin' ? 3 : 5`。
   - `e2e/rfc294-webhook-runtime-failures.spec.ts`、`e2e/rfc294-webhook-runtime-failures-claude.spec.ts` 与 `e2e/helpers/rfc294WebhookRuntimeFailures.ts`：在 `darwin` 下将无界 `Promise.all` 改为有界并发=3（其余平台保持原值），并在 `darwin` 下将 `TIMEOUT_STUB_DELAY_MS` 调整为 `NODE_TIMEOUT_MS + 2_000`。
3. **`.github/workflows/ci-work.yml` 二进制缓存隔离（`build-binary`、`build-binary-windows`、`e2e-macos`）**
   - 保持 `e2e-daemon-bin-v1-...` **严格仅用于 `E2E_ONLY == "true"`**（只缓存与校验 `dist/agent-workflow-e2e-*`），绝不与非 `E2E_ONLY` 混用缓存条目。
   - 为非 `E2E_ONLY` 路径新增独立键前缀 `prod-and-e2e-bin-v1-${{ runner.os }}-${{ runner.arch }}-bun-1.4.3-<hash>`（哈希覆盖 `packages/backend/{src,db}/**`、`packages/shared/src/**`、`packages/frontend/src/**`、`scripts/build-binary.ts`、`bun.lock` 等全部输入），缓存 `dist/agent-workflow-*` 与 `dist/agent-workflow-e2e-*` 两份产物：
     - 仅当**生产二进制与 e2e 二进制同时存在于 `dist/`** 时才跳过 `build-binary.ts` 编译；
     - 即使命中缓存，生产二进制的全部烟测步骤（`version`、`doctor` 及 Windows `__managed-process-output-probe`）**始终执行**，零防护降级。

---

### T1c · Frontend Vitest Worker 复用修复与分片均衡

1. **`packages/frontend/tests/weightedShardLogic.ts`**
   - **`sortWeightedSpecs<T>(files: readonly T[], sequence)`**：
     - 保持泛型签名与向后兼容：当 `sequence.shuffle` 关闭时返回 `null`。
     - 当开启洗牌时，检查首元素是否为携带 `project.name` 的对象（`typeof item === 'object' && item !== null && 'project' in item`）；若为纯 `string[]`（满足 `rfc635:1007-1015` 契约），退回原有 `deterministicShuffle(files, seed)`。
     - 若为 Vitest `SpecLike` 对象，按固定项目顺序 `['dom-isolated', 'node-isolated', 'dom-shared', 'source-guards']`（其余未知 project 按字典序排后）分组，并在**每个 project 组内部**执行 `deterministicShuffle(group, seed)`！保证同一 seed 可复现、不同 seed 组内重排，且同一 Vitest worker 连续跑完整个 project 不触发 `isEqualRunner` 销毁 `isolate: false` worker（消除 ~114 次冷 `happy-dom` 初始化并保留 `frontendSourceCorpus` 缓存）。
   - **`shardWeightedSpecs<T extends SpecLike>(files, root, shard)`**：
     - 先按 `project.name` 分组；在每个 project 组内按估算权重降序（tie-break 文件路径字典序），逐项贪心放入当前全局累计估算权重最小的分片（stratified LPT），保证两分片在 `dom-isolated`、`dom-shared`、`source-guards` 上同时均衡。
   - 保持 `export const DOM_ISOLATED_ENV_OVERHEAD_MS = 2_500` 及 `estimateFrontendTestWeight` 行为不变（满足 `rfc704:724-731`）。
2. **`packages/frontend/tests/timingReporter.ts`**
   - `extractModuleDurationMs(testModule)` 从 `testModule.diagnostic()` 累加 `prepareDuration + collectDuration + setupDuration + duration`（仅计入有限非负数；**刻意排除 `environmentSetupDuration`**，避免下次 timings 刷新后与 `weightedShardLogic.ts:66-70` 的 `DOM_ISOLATED_ENV_OVERHEAD_MS = 2_500` 双重计重；若 `diagnostic()` 缺省则退回旧逻辑）。
3. **`.github/workflows/ci-work.yml` `vitest-fs-cache`**
   - Full 模式（`test-frontend` 2 分片）：缓存 key 补 `-s${{ matrix.shard }}of2`。
   - `frontend-contract` 与 `test-frontend-targeted`：改为只读 `actions/cache/restore@v6`（不回写），防止小集合覆盖全量缓存。

---

### T1d · E2E `pr-full` 与 `nightly-full` 共享夹具亲和与单 Tier 聚合

1. **`scripts/ci/e2e-shards.ts`**（保持 100% 纯模块，不碰文件系统）
   - 在既有 `OS_CORE_SHARED_FIXTURE_AFFINITY_GROUPS` 之外，新增有界 `FULL_SHARED_FIXTURE_AFFINITY_GROUPS`（覆盖 `shared-workflow-acl`、`shared-workflow-matrix`、`shared-observability`、`shared-development`、`shared-rfc372-mindmap`、`shared-commit`、`shared-graph-development` 的 recovery+diagrams 对（`rfc396-graph-development.spec.ts` 保持独立）、以及 T2e 新增的 `shared-intent` 族）。
   - `planE2EShard` 当 `total > 1` 且 `tier === 'pr-full' || tier === 'nightly-full'` 时启用 `FULL_SHARED_FIXTURE_AFFINITY_GROUPS` 捆绑（保持 `remainingIfBundled >= total` 兜底与确定性排序）。
   - `partitionShardFilesIntoDurationTiers(files, timings, platform, options?)` 新增可选参数 `options?: { readonly fixtureGroups?: readonly (readonly string[])[] }`：
     - **不传 `options.fixtureGroups` 时行为 100% 保持原样**（完整通过 `rfc635:115-151` 与 `rfc704:389-395` 契约测试）。
     - 传入 `fixtureGroups` 时，同一分片内属于同一夹具族（包括该分片中的 `shared-basic-fixture` 集合与各专用共享夹具族）的全部 spec 聚合到该族成员所在的最小/代表 tier project 中，不再跨 `chromium-tier-1/2/3` 拆散重复起共享 daemon；其余非共享 spec 维持原 `chromium-tier-0..3` 时长分级（配合 `playwright.ci.config.ts`）。
2. **`scripts/ci/plan-e2e-shards.ts`**
   - 新增静态夹具族发现函数 `discoverSharedFixtureGroups(repoRoot, shardFiles)`：读取分片内各 `.spec.ts` 源码，提取 `from './shared-<name>-fixture'`（或 `../shared-<name>-fixture`）导入并将共享同一夹具文件的 spec 聚成组，传给 `partitionShardFilesIntoDurationTiers(..., { fixtureGroups })` 供 `playwright.ci.config.ts` 消费。

---

### T1e · Core Shard 2 `[HIGH-MEM]` 解堆、Lint Lane 1/`depcruise` 缓存与 Real PG Gate `t=0` 调度

1. **Backend Core 分片均衡与切块（`scripts/ci/backend-shards.ts` & `scripts/ci/run-backend-shard.ts`）**
   - 将 `MEMORY_HEAVY_BACKEND_TEST_FILES` **提升定义到 `scripts/ci/backend-shards.ts`**，在 `scripts/ci/run-backend-shard.ts` 重新导出（零循环依赖！）。
   - `backend-shards.ts` `pinCorpusClusterToShard`：
     - 排除 `MEMORY_HEAVY_BACKEND_TEST_FILES`（它们在执行期总会经 `splitMemoryHeavyUnits` 独立运行，不与其他语料文件共进程；此前被强制钉在 Shard 2 导致 Shard 2 独扛 3 份 `[HIGH-MEM]` 而 Shard 3/4 为 0）。
     - 在 `tier === 'core' || tier === 'all'` 上启用钉片（惠及 `backend-full-nightly`）。
     - 同步更新 `packages/backend/tests/rfc704-ci-wave4-consolidation.test.ts:185-187`（断言非 `MEMORY_HEAVY` 的 `SHARED_CORPUS_CLUSTER_FILES` 均落在 Shard 2）。
   - `run-backend-shard.ts`：新增 `SQLITE_APP_CORPUS_MAX_CHUNKS = 2`，将 `SQLITE_APP_CHUNK_TARGET_FILES` 由 `35` 提至 `55`。
2. **Lint 车道重平衡与 `depcruise` 增量缓存（`.github/workflows/ci-work.yml` & `scripts/depcheck.ts`）**
   - `scripts/depcheck.ts`：将随机 `mkdtemp` 临时 tsconfig 改为确定性路径 `node_modules/.cache/dependency-cruiser/tsconfig.<pkg>.json`（仅在内容变化时写盘），并对 `depcruise` 传入 `--cache node_modules/.cache/dependency-cruiser/<pkg> --cache-strategy content`。
   - `.github/workflows/ci-work.yml`（`lint` 作业）：
     - 将 `bun run depcheck` 移至 Lane 1（紧随 `format:check`），填补 Lane 1 空闲期。
     - `lint-caches-v1` 路径加入 `node_modules/.cache/dependency-cruiser`，从 `key`/`restore-keys` 移除 `package.json` 与 `packages/*/package.json`（保留 `bun.lock` 与 eslint/prettier/depcruise 配置文件），并同步更新 `packages/backend/tests/root-test-entrypoint.test.ts:296-317`。
3. **Real PostgreSQL Gate `t=0` 调度与无损小批跑（`scripts/ci/run-postgresql-gate.ts` & `.github/workflows/ci-work.yml` `test-backend-postgresql`）**
   - `run-postgresql-gate.ts`：
     - 重型单元（`weightMs >= 20_000`：`release-upgrade-matrix-56`、`tasks.test.ts`、`rfc099` 等）在 `t=0` 即刻分配初始槽位，不被 P0 队首饥饿。
     - 保持 `POSTGRESQL_GATE_SHARED_BATCH_FILES` 原 7 文件导出不变（遵守 `rfc696:558`）。
     - 为工作单元增加显式属性 `dualEngine?: boolean` 与 `sharedBatch?: boolean`：
       - **Pair (a)**（既有 `POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES`：`rfc311-perf-guards.test.ts` + `rfc359-w5-composition-root-route-surface.test.ts`）以 `dualEngine: true, sharedBatch: false` 同进程顺序批跑（**绝不注入 `AW_TEST_PROVIDERS: 'postgresql'`**，100% 保留 SQLite + PostgreSQL 双引擎对拍！）。
       - **Pair (b)**（新导出 `POSTGRESQL_GATE_SCHEMA_RESET_PAIR_FILES`：`rfc357-postgresql-page.integration.test.ts` + `rfc359-engine-capabilities.test.ts`）以 `dualEngine: false, sharedBatch: false` 同进程顺序批跑（设置 `AW_TEST_PROVIDERS: 'postgresql'`，不设 `AW_TEST_PG_SHARED_BATCH`）。
   - `.github/workflows/ci-work.yml`（`test-backend-postgresql`）：**保留 `pg-probe.mjs`**（<0.3s，严格遵守 `rfc359-w8-ci-dual-engine-wiring.test.ts:131-140,302-311,554-556`），并在 `matrix-opencode` 与 `backend-cli-bin` 双缓存均恢复后将两者的冷编译合并为单步后台并行重叠。

---

## 2. Wave 2 详细设计（T2a–T2e）

### T2a · Migration 4 项系统性提速 + Q3 拆分 + 3 份精准单文件提速

1. **临时转换库 PRAGMA（`packages/backend/src/platform/persistence/migration/conversion/staging.ts`）**
   - 打开临时 `staging.sqlite` 后立即执行 `PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY;`。保留 `SAVEPOINT` / `ROLLBACK TO SAVEPOINT` 与 `peakBytes` 统计，不触及源库或目标生产库。
2. **测试迁移路径接入 `createSourceWatch()`**
   - 扩展 `packages/backend/tests/helpers/rfc395V1Harness.ts` 的 `openV1Epoch1SourceReader` 接收并透传可选 `watch?: SourceWatch`。
   - 在 `packages/backend/tests/helpers/releaseUpgrade/upgrade.ts`、`packages/backend/tests/helpers/releaseUpgrade/rfc626.ts`、`packages/backend/tests/helpers/rfc395Q3SwitchHarness.ts` 构造 `sourceWatch = createSourceWatch(...)` 并在 `finally { sourceWatch.close() }` 中释放。
3. **PG 迁移序列重放去冗余（`packages/backend/src/platform/persistence/migration/legacy/postgresqlMigrationSequence.ts`）**
   - 在 `replayStep` 内将 `buildPostgresqlSchemaPlan(contract)` 只计算一次并复用（替代原 3× 重复调用）。
   - 在 `appendLogicalTables` / `appendLogicalColumns` / `appendLogicalIndexes` 入口对空增量直接返回原对象。
   - 为 `exact()` 增加 `PostgresqlSchemaStatement` 结构快路径（`kind` / `logicalId` / `sql` 相等即快速通过，否则回退 `canonicalSchemaJson`），保持所有错误码与断言 100% 等价。
4. **Epoch-1 PG 参考目录增量编译器（`supportedSources.ts`、`freeze/sourceManifest.ts`、`rfc395SourceManifestFixture.ts`）**
   - 在 `packages/backend/src/platform/persistence/migration/supportedSources.ts` 新增导出 `compileEpoch1PostgresqlCatalogSequence(reference: PostgresqlReservedConnection, history: PostgresqlMigrationHistory, onStep?: () => void)`：
     - 开启**单笔** `BEGIN ... ROLLBACK` 事务，校验 `agent_workflow` / `agent_workflow_meta` 为空，并立即执行 `SET LOCAL search_path TO agent_workflow, public`（满足步骤 `0030` 未限定 `json_valid(...)` 表达式）。
     - 执行 `history.versions[0].plan.statements` 并采集第 0 版目录与 `postgresqlMajor`。
     - 依次对 `history.steps[i]` 执行 **`step.executableStatements.map((s) => postgresqlUpgradeStatementSql(history.versions[i]!, s))`**（绝不执行裸 `s.sql`，确保步骤 `0024` 正确映射步骤 `0022` 创建的 63 字节截断物理 FK 名！），每步后采集 `history.versions[i + 1]` 目录。
     - `finally` 统一 `ROLLBACK`。
   - 2 份独立发布源 `releasedPostgresqlSources`（`v0.18.18`、`v0.18.19`）继续通过 `compileEpoch1PostgresqlCatalog(connection, released)` 独立编译。
   - 在真实 PG17 验证与 `rfc705-ci-wave5-consolidation.test.ts` 中对增量编译目录与全量 `compileEpoch1PostgresqlCatalog` 做逐版本深相等校验（包含 `attnum`/`row_number()` 列序），确认 0 差异。
5. **发布升级夹具构建与快照加速（`releaseUpgrade/build.ts`、`data.ts`、`rfc626.ts`）**
   - 将 ~100 条串行 `ALTER TABLE ... DROP/ADD CONSTRAINT` 合并为 2 个 `DO $$ ... END $$;` 块。
   - 将 ~130 条 `DELETE FROM` 替换为单条 `TRUNCATE TABLE ... RESTART IDENTITY CASCADE`（**严格限定在 `version.contract.contract.tables` 所属的 `agent_workflow` 业务表，绝不碰 `agent_workflow_meta`**）。
   - `pgSnapshot`（`data.ts:48-93`）先以批量 `UNION ALL SELECT $i, EXISTS(SELECT 1 FROM ...)` 探查非空表，仅对非空表 `SELECT *`，同时对空表仍显式写入 `result.set(mappedName, [])` 保持 `Snapshot` 键集合 100% 相同。
   - 在 `applyPostgresqlOverlays` 紧接覆写 `built.before` 的调用点传入 `{ skipBeforeSnapshot: true }`。
6. **实例闭包记忆化与测试态嵌入迁移目录跨平台原子复用**
   - `packages/backend/src/bootstrap/epochMigration.ts`：在 `composeLocalEpochSwitchDependencies` 实例闭包内记忆化已校验的 `cachedSqliteManifest`（零模块级可变状态，完全遵守 `rfc546`）。
   - `packages/backend/src/platform/persistence/migration/migrationsFolder.ts`：
     - 仅当 `IS_EMBEDDED === true`、`opts.force !== true`、显式设置了绝对路径 `AW_TEST_FIXTURE_CACHE_DIR`、且对应 `bundleDigest` 剥离 `^sha256:` 后满足 `/^[a-f0-9]{64}$/` 时，定址到 `join(cacheDir, 'embedded-migrations', provider, safeDigest)`（无冒号，100% 兼容 Windows NTFS！）。
     - **并发安全**：先提取到唯一同级临时目录 `${targetDir}.${process.pid}.${randomUUID()}.tmp`，写完 `.bundle-digest` 与 `.ready` 后执行 `renameSync(tmpDir, targetDir)`；若遇 `EEXIST`/`ENOTEMPTY`/`EPERM`/`EBUSY` 并发竞争，清理 `tmpDir` 并校验 `targetDir/.ready` 与 `targetDir/meta/_journal.json`（任一校验失败则静默回退到本进程 `join(Paths.root, 'runtime', ...)` 解包）。
     - 未设置 `AW_TEST_FIXTURE_CACHE_DIR` 或 `opts.force === true` 时行为与 HEAD 100% 相同。
7. **Q3 目标模板克隆与纯 SQLite 分离的 3→6 拆分**
   - `packages/backend/tests/helpers/rfc395V3Harness.ts`：增加 SQLite 空目标模板 `copyFileSync` 克隆，**专门通过既有 `openV3SqliteDatabase(path)` 构造模板**，确保 `new Database(` 调用数仍严格为 `1`（满足 `rfc359-w5-t19f-test-engine-hardcoding.test.ts:106`）。
   - 拆出零 PG 传递导入的纯 SQLite Q3 夹具边界模块（确保 `usesPostgresqlTransitively === false`），将 3 份 Q3 单体按 provider 拆为 3 份纯 SQLite（脱离 `--pg-workers`）+ 3 份 PostgreSQL，总用例数与断言数严格 1:1 不变；同步更新 `packages/backend/tests/rfc395-ci-partitions.test.ts:86-98` 与 `packages/backend/tests/rfc691-ci-deep-consolidation.test.ts:90-94`（断言每个 phase 同时覆盖 SQLite 与 PostgreSQL 且同一 provider 内无重复 phase）。
8. **3 份精准单文件提速**
   - `rfc602-code-history-index-upgrade.test.ts`：将 `describeEachProvider` + `withR2TargetHarness` 替换为 `describeR2Providers('RFC-602 code history query index upgrade', (h) => { ... }, undefined, 'truncate')`（`rfc395R2Harness.ts:99`），100% 保留 SQLite + PostgreSQL 双引擎覆盖并消除外层未消费的应用库构建。
   - `rfc398-rfc349-finalize.test.ts`：在既有 `beforeAll` 恢复 4 份 `afterOracles` 之后立即预采集它们的不可变表行快照（`Map<tableName, rows>`，配合批量 `EXISTS` 跳过空表），避免每条用例重扫 ~130 张 oracle 表。
   - `rfc395-restore-epoch-routing.test.ts`：改用 `materializeFrozenEpoch1Sqlite` + `{ includePostgresql: false }`。

---

### T2b · Migration 批跑池扩编

1. **`PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_FILES` 落地**
   - 在 `packages/backend/tests/helpers/backendBatchPurityAnalyzer.ts`、`scripts/sync-backend-shared-pool.ts`、`scripts/ci/backend-shared-pool.ts`、`scripts/ci/run-backend-shard.ts` 启用纯 SQLite 迁移单测批跑池（~71 份已有纯文件 + 5 份 `setDefaultTimeout` → `ensureMinDefaultTimeout` 改造 = ~76 份）。
   - `renderBackendSharedPoolModule` 中新池字段均设为可选（默认 `[]`），保证 `packages/backend/tests/rfc690-ci-zero-loss-consolidation.test.ts:186-197` 100% 向后兼容；同步在 `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts:3356-3377` 加入新池一致性校验。
2. **严格审计门控的 `pgIsolated` 收回**
   - **明确保持隔离**（零跨文件库污染）：`rfc374-node-run-seq-migration`、`rfc395-af1-hosted-installation`（均在共享库上执行 `DROP SCHEMA CASCADE`）、`rfc395-harness-stable-seed-reset`（裸 `new SQL` 验证 `ctid:xmin`）、`rfc395-r1-engine-parity`（嵌套 `providers:['sqlite']` + `FROZEN_MIGRATIONS`）、`rfc395-boot-schedule-conversion`（`execFile` 调真实 `git`）。
   - 对真正可无损重构的候选（`rfc395-v3-hosted-job.test.ts` 改用 `createRfc395FixtureDatabase` + `ensureMinDefaultTimeout`；以及实现期逐一复核 `rfc395-reference-target-relations.test.ts` / `rfc395-apply-target-recovery.test.ts` 若可安全去 `createTestDb` 则迁移，否则维持隔离），经 `sync-backend-shared-pool.ts --tracked-only` 自动入池，并同步更新 `packages/backend/tests/rfc704-ci-wave4-consolidation.test.ts:135-156` 改用仍留隔离的文件样本。

---

### T2c · Backend Core 系统性提速 + 6 处守卫/黄金 O(N²) 修复 + TS Program 剪枝 + 重型夹具复用

1. **`providerHttpApplication` 装配瘦身**
   - 仅冻结/提升纯静态不可变描述符（绝不在 `packages/backend/src/` 引入新的模块级可变 `Map`/`let`，严格遵守 `rfc546`），消除内层循环重复 Zod `.parse()` 与多余磁盘配置往返。
2. **6 处守卫/黄金 O(N²) 修复**
   - `packages/backend/tests/helpers/workgroupTaskRoomGoldens.ts`（第 12 份遗漏的 S15 黄金）：从 `goldenDbSnapshot.ts` 导出 `findNonEmptyTables` 与 `total_changes()` 辅助函数，在 `workgroupTaskRoomGoldens.ts:snapshot()` 中跳过空表，**对非空表继续使用 Drizzle `db.select().from(handle)`**，确保 `rfc678-workgroup-task-room-goldens.json` 全部 `roomRows` SHA-256 哈希逐字节不变！
   - `packages/backend/tests/helpers/model/directReads.ts`：收窄 `'from'` 宽泛子串预过滤为 `.from(` / `FROM `（配合 `\u` 逃逸防漏）；对无 Drizzle 表别名的文件仅跳过 Drizzle 表链扫描，**绝不跳过 `raw-sql`（`RAW_SQL_METHOD_NAMES` / 模板 `` sql`...` ``）检查**！
   - `rfc671` / `rfc668` / `rfc669` 守卫：用 `WeakMap<ts.SourceFile, FileFacts>` 缓存单文件扫描事实，使 `swap()` 负例仅重扫被替换的 1 个文件。
   - `packages/backend/tests/architecture/rfc425-execution-authority-deployment.test.ts`：`deploymentSplitViolations()` 对非 `PORT`/`SERVER`/`EMBED` 文件增加逃逸保护预过滤（仅同时含 `current`、`whenActive`、`onLost`、`mode` 或含 `\u` 时才走 AST 遍历），将 `negative fixtures` 从 macOS 40.4s 降至 <20ms，**根治 `backend-macos-nightly` Shard 2/6 失败**。
   - `packages/backend/tests/test-suite-policy.test.ts`：单次目录盘点复用 + 逃逸保护预过滤。
   - `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts`：对剩余 3 处无预过滤双遍扫描补逃逸保护预过滤。
3. **TS Program 剪枝与真同进程合并**
   - `packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts`：前端 `ts.createProgram` 的 `rootNames` 保留全部预过滤命中文件 + **所有 `.d.ts` 文件与含 `declare module` 的声明文件** + 含 `\u`/`\x` 逃逸的文件；L314 遍历 `FRONTEND_CANDIDATE_FILES`，L222 维持全量 `FRONTEND_FILES` 语料下限不变。
   - 真同进程 Program 共享（因 `rfc629-shared-program-guards.test.ts` 属 `MEMORY_HEAVY` 独立进程运行，跨文件无法共享）：
     - 将 `rfc199-workflow-validation-context-ratchet.test.ts` 的实时语料检查迁入 `rfc629-shared-program-guards.test.ts` 复用已建的 `backendSharedProgram`（原测试文件保留全部单元测试与负例，零删文件！；`rfc400-collaboration-task-participants.test.ts` 经实测已自带 RFC-704 `publicRoots` 窄根剪枝与自定义虚拟 `CompilerHost`，故维持独立无额外收益）。
     - 优化 `rfc349-null-ordering-parity.test.ts`：将循环里逐文件建数百次 `ts.createProgram([file], { noLib: true, noResolve: true }, host)` 合并为单次多文件 `{ noLib: true, noResolve: true }` Program。
     - `scheduler-audit-s10-async-transaction-decorative.test.ts` 实时语料检查已在 `rfc629-shared-program-guards` 中，其单条虚拟负例保持原状（零误动）。
4. **重型夹具与 S15 黄金序列化优化**
   - `rfc396-mr-bridge.test.ts`：经源码复核，9 条 R24 用例均写入 `booking.js` 并向 `f.repo` 提交真实 commit，故维持每用例独立 git 夹具以确保零跨用例 git 污染。
   - `rfc396-verification.test.ts`：一次初始化的 git 仓库模板 `cpSync` + 共享 5 处不匹配只读夹具。
   - `rfc213-restore.test.ts`：`beforeAll` 生成不可变备份 tarball 模板供各用例复制。
   - 12 份 S15 黄金助手：去除热点中冗余 `Error().stack` 与双重 `JSON.stringify(clone(row))`。
   - （`rfc629-backend-cold-start-and-cache.test.ts` 的两次 `--check` 分别为干净正照与篡改反照，完整保留不动。）

---

### T2d · Core 隔离池安全收回

1. **经审计 `packages/backend/tests/helpers/testGit.ts` 助手**：封装只读/临时目录 `git` 子进程调用，把 12 份安全 git 单测收编进 `SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES`。
2. **Core 只读迁移缓存白名单扩编**：在 `packages/backend/tests/helpers/backendBatchPurityAnalyzer.ts` 中将只读冻结历史白名单扩至安全 Core 单测。
3. **作用域隔离改造**：将仅因未收口 `process.env`/`spyOn`/`globalThis` 落入隔离的 Core 文件改为 `useScopedEnv` / `useScopedSpy` / `finally` 还原（经审计，`plugins-http.test.ts` 引入可变单例 `filePluginInstallation.ts` 且改写 `PATH` 调用 `fake-npm`，故显式维持隔离）。
4. **新增 `SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES`（`shared-sqlite-loopback` 池）**：
   - 仅吸纳满足 AST 严格 fail-closed 纯度判据（仅绑定字面量 `'127.0.0.1'` / `'localhost'` 与字面量端口 `0` / `'0'`、所有 `Bun.serve` 实例均经 `afterEach`/`finally` 调用 `.stop(true)`、无全局 env/spy/module-mock 泄漏、且 **`usesPostgresqlTransitively === false`**）的 3 份纯 SQLite 文件（`dev-reload.test.ts` 含非零变量端口重绑用例且所有传递导入 PG 的 `Bun.serve` 测试均由 fail-closed 分析器自动保持隔离）。
   - **绝不触碰 `rfc210-alternates.test.ts`**（被 `rfc359-w43-alternates-hook-diagnostics.test.ts` `new Function` 求值）。
   - 同步接入 `sync-backend-shared-pool.ts`（可选参数保持 `rfc690` 兼容）、`run-backend-shard.ts` 与 `rfc629-ci-optimization-invariants.test.ts:3356-3377`。

---

### T2e · E2E 与 Frontend 深度零冲突合并

1. **E2E `shared-intent-fixture.ts` 与安全迁移**
   - `packages/system-mocks/src/runtime/mode-intent.ts`：新增统一解析助手 `resolveStubIntentControls(call, intentDocText)`，从 `INTENT.md` 与 `call.prompt` 解析可选内联标记 `<!-- stub-variant:<v> -->`、`<!-- stub-layout:<l> -->`、`<!-- stub-mount-requests:1 -->`，未携带时 100% 回退 `process.env.STUB_INTENT_VARIANT`、`process.env.STUB_INTENT_LAYOUT_FIXTURE`、`process.env.STUB_INTENT_MOUNT_REQUESTS === '1'`；**在 L265-267（`workflow`/`update`）与 L319-322（`questions`/`mountRequests`）两处统一消费解析结果**。
   - 新建 `e2e/shared-intent-fixture.ts`（worker 级共享默认 `intent` 模式 daemon，每测试用独立项目/工作区/会话隔离），逐份审计 UI 断言确认内联注释不影响文本匹配后，迁入 PR-full 与 Nightly 安全 intent spec。
   - 迁入 `e2e/rfc250-interaction-integrity.spec.ts` → `sharedClarifyTest` 与经审计零全局配置/用户/OIDC 污染的安全 `@nightly` spec。
   - **明确保持独立隔离**：`e2e/rfc354-nested-frames-ui.spec.ts`（避免 `'matrix-nested-worker'` 409 冲突，遵守 `rfc704:789`）与 `e2e/oidc-provisioning-refusals.spec.ts`（避免向共享 worker 泄漏 4 个启用 OIDC 提供方与 `alice` 用户）。
2. **Frontend `dom-isolated → dom-shared`（先消除 `vi.mock`）、轻量路由根与单遍 `ux-source-ratchets`**
   - **先重构、再迁移（零 `vi.mock` 残留）**：针对候选 `domIsolatedFiles`（记忆 WS 三件套、`review-multidoc-view`、`resource-split-route-states`、`rfc630-observation-breakdown`、`index-page-routing`、`task-output-panel`、`rfc630/633-observation-page` 等），逐文件将顶层 hoisted `vi.mock(...)` / `vi.hoisted(...)` 替换为 `vi.spyOn` + `afterEach` 还原、`fetch` 桩、或显式只读 prop/context 依赖注入；**仅将经 `analyzeFrontendDomSharedPurity` 检查 0 违例且通过 Vitest `--sequence.shuffle` 多随机种子验证的文件移出 `domIsolatedFiles`**。
   - 同步更新全部 **5** 处 `domIsolatedFiles.length >= 30` 下限守卫为 `>= 18`（`rfc624-test-execution-contracts.test.ts:292`、`rfc629-ci-optimization-invariants.test.ts:2541`、`rfc691-ci-deep-consolidation.test.ts:556`、`rfc700-ci-wave3-consolidation.test.ts:1170`、`rfc704-ci-wave4-consolidation.test.ts:735`），同时锁定 `test-harness-isolation.test.ts` 与 `unexpected-network-guard.test.ts` 永驻 `dom-isolated`。
   - 为 5 份 `*-split-page` 主体测试提供轻量 `<Outlet />` 路由壳（保留全部路由参数与页面断言）。
   - `ux-source-ratchets.test.ts` 改为单遍遍历 `frontendSourceCorpus` AST。

---

## 3. Wave 3 详细设计（T3a–T3b、T4）

### T3a · `release-upgrade-nightly` 深度提速

1. **`scripts/release-upgrade/verify.ts` & `scripts/release-upgrade/lib/binaries.ts`**
   - 加固 `resolveRuntimeShim(cacheDir)`（`binaries.ts:387-406`）：先编译到同级临时文件 `${shimPath}.${process.pid}.${randomUUID()}.tmp` 再原子 `renameSync`（兼容跨并发写竞争）。
   - 新增 `--concurrency=<N>` 参数（默认 `1`；工作流传 `--concurrency=2` 于 macOS/Windows、`--concurrency=2` 于 Linux）。
   - 在启动并发工作池前**串行执行预热**：
     1. 串行调用 `await resolveRuntimeShim(binaryOptions.cacheDir)`；
     2. 仅对唯一**非 `release.l2.unsupported`** 且至少存在 1 个未跳过 variant 的发布版本调用 `resolveBinary`，若任务列表包含 `chain` variant 则同时预解析 `intermediate`；
   - 以有界 worker 池执行 `(release, variant)`，每任务独立 `homeDir`/`port`/`pgDatabase`，将结果按预分配任务索引写入 `resultsByIndex`，每次落盘按原始任务顺序输出 `summary.results = resultsByIndex.filter(Boolean)`。
2. **`.github/scripts/release-upgrade.ts` & `.github/scripts/release-upgrade.test.ts` & `.github/workflows/release-upgrade-nightly.yml`**
   - `.github/scripts/release-upgrade.ts`：`parseArgs` 与 `runL1Start` 新增 `--shard <k>/<n>`（确定性切片，默认 `1/1` 兼容旧调用），并在 `.github/scripts/release-upgrade.test.ts` 增加分片单测并同步 L330-370 对 `l1-start` 作业步骤/浅克隆的契约断言。
   - `.github/workflows/release-upgrade-nightly.yml`：
     - `l1-start`：拆为 4 分片矩阵（`shard: [1, 2, 3, 4]`, `shards: [4]`），传入 `--shard ${{ matrix.shard }}/${{ matrix.shards }}`，产物名唯一化为 `release-upgrade-l1-start-shard-${{ matrix.shard }}`（零 409 冲突），删除 `start` 模式绕过的死 `AW_BACKEND_CLI_BINARY` 缓存/构建，重叠 PG 启动与 `bun install`。
     - `verify`：在 `if: matrix.needsPg` 上接入 `AW_OP_SOURCE_CATALOG_CACHE_DIR` 缓存，键前缀严格使用 **`op-source-catalogs-v2-${{ runner.os }}-pg16-...`**（与 PG17 键隔离不互踩）；PostgreSQL 16 容器增加 `--mount type=tmpfs,destination=/var/lib/postgresql/data` 与 `--health-interval 2s`。
     - `fetch-depth`：仅 Windows 非负控 `verify` 与负控 `candidate` 保留 `fetch-depth: 0`，其余全部改用 `fetch-depth: 1`。

### T3b · 其余 Nightly 与 DAG 卫生

1. **端到端打通 `e2e-full-nightly` → `ci-timings.yml`（增量不覆写 `pr-full`）**
   - `.github/workflows/e2e-full-nightly.yml`：在每片上传产物 `e2e-full-timings-Linux-${{ matrix.shard }}` 中**同时包含 `e2e-shard-plan.json` 与 `e2e-timings.json`**。
   - `scripts/ci/workflow-source.ts`：新增 `resolveFullNightlyE2ESource` 验证 `e2e-full-nightly.yml` 作业与分片拓扑。
   - `scripts/ci/refresh-e2e-timings.ts` & `scripts/ci/refresh-backend-timings.ts`：新增 `E2ETimingSourceKind = 'ci' | 'ci-linux-only' | 'cross-os-nightly' | 'full-nightly'`、`FULL_NIGHTLY_E2E_TIMING_SOURCES`（与 `CROSS_OS_NIGHTLY_E2E_TIMING_SOURCES` 对称）及 `--source=e2e-full-nightly` 增量合并模式（只增补/更新 `nightly-full` 中不属于当前 `pr-full` 集合的 `@nightly` spec 在 `linux` 下的权重，绝不改动或覆盖任何已有 `pr-full` Linux/macOS/Windows 权重）。
   - `.github/workflows/ci-timings.yml`：在 `on.workflow_run.workflows` 与 `jobs.collect.if`（匹配 `e2e-full-nightly` 的 `schedule`/`workflow_dispatch` 事件）以及 inspect/download/merge 步骤接入 `e2e-full-nightly`。
   - 同步更新 `packages/backend/tests/root-test-entrypoint.test.ts:206-219` 与 `packages/backend/tests/ci-e2e-timing-refresh.test.ts`。
2. **`.github/workflows/e2e-webkit-nightly.yml`**
   - 在 `bunx playwright install-deps webkit` 前增加 fail-closed `ldd` 检查：定位 Playwright WebKit 缓存目录下 `minibrowser-gtk` 与 `minibrowser-wpe` 可执行文件，配置与其 `pw_run.sh` 一致的 **`LD_LIBRARY_PATH`（包含各自 `sys/lib` 与 `lib` 目录）**后执行 `ldd`，任一二进制缺失或任一依赖报 `not found` 即执行完整 `install-deps`，仅当全部存在且零缺失共享库时跳过。
3. **`.github/workflows/git-protocols-e2e.yml`**
   - 将 `seed-gitea.sh` 与 `bun install` + `build:binary:e2e` 并行重叠。
4. **`.github/workflows/backend-full-nightly.yml` & `.github/workflows/backend-macos-nightly.yml` & `scripts/ci/workflow-source.ts`**
   - 新增前置 `build-cli` 作业：内部用 `actions/cache@v6`（`backend-cli-bin-v1-...`，保留 `rfc704:452` 检查点）命中即跳过重编，随后通过 `actions/upload-artifact@v6`（`compression-level: 1`）上传，下游 16 / 6 分片通过 `actions/download-artifact@v8` 确定性获取并 `chmod +x`，消除 16× / 6× 重复编译。
   - 在 `scripts/ci/workflow-source.ts:130-133` 的 `allowedPopulations` 加入 `['build-cli', 'test-backend-full', 'typecheck-tsc-parity']`（保持 `rfc615-ci-calculation-admission.test.ts:642` 与 `ci-backend-timing-refresh.test.ts` 全绿）。
   - 为 `release-sqlite-templates-v2-...` 补充不含 `-sNofM` 后缀的跨分片 `restore-keys` 回退前缀。

### T4 · 契约与行为回归套件

- 新增 `packages/backend/tests/rfc705-ci-wave5-consolidation.test.ts`，覆盖 Wave 1–3 所有核心契约与正/反对照：
  - T1a：压缩与未压缩 `schema-history/epoch2` 经 `readSchemaHeadFile` / `readSchemaHistoryFiles` 逐字节一致 + 篡改 1 字节 fail-closed；`SQLITE_MIGRATION_BUNDLE_DIGEST` 非空。
  - T1b：macOS 3 核参数与 `ci-work.yml` `prod-and-e2e-bin-v1` / `e2e-daemon-bin-v1` 双缓存隔离。
  - T1c：`sortWeightedSpecs` 对对象 spec 同项目连续、对 `string[]` 向后兼容、`shardWeightedSpecs` 分层 LPT、`timingReporter` 计入 prepare/collect/setup 且不含 `environmentSetupDuration`。
  - T1d：`planE2EShard` `pr-full` 亲和绑定 + `partitionShardFilesIntoDurationTiers` 传 `fixtureGroups` 单 tier 聚合与不传时原多 tier 兼容。
  - T1e：`backend-shards` `MEMORY_HEAVY` 排除与 `tier=all` 钉片、`run-postgresql-gate` 双引擎 Pair (a) 不设 `AW_TEST_PROVIDERS=postgresql` 且保持 `POSTGRESQL_GATE_SHARED_BATCH_FILES` 长度 7、`depcheck.ts` `--cache`。
  - T2a：`staging.ts` PRAGMA 保留 `SAVEPOINT` 回滚、`compileEpoch1PostgresqlCatalogSequence` 接口、`migrationsFolder` `^sha256:` 剥离与 `force:true` 旁路、`rfc602` 使用 `describeR2Providers`。
  - T2b/T2c/T2d/T2e：新批跑池一致性、`rfc425` 逃逸保护预过滤负例全检、`directReads` 不跳过 `raw-sql`、`workgroupTaskRoomGoldens` 保持 Drizzle 查询与空表跳过、`mode-intent` `INTENT.md` 标记在 `workflow`/`update`/`questions` 均生效且缺省回退 env。
  - T3a/T3b：`verify.ts --concurrency` 与确定性排序、`release-upgrade.ts --shard`、`refresh-e2e-timings.ts --source=e2e-full-nightly` 增量合并、各 workflow YAML 关键结构校验。
- 完整登记至 `BACKEND_TEST_META_GUARD_FILES`、`BACKEND_FRONTEND_CONTRACT_TESTS`、`BACKEND_E2E_CONTRACT_TESTS`、`BACKEND_TIMINGS_CONTRACT_TESTS` 并核查 `rfc359-w5-t19d/t19f` / `rfc317` / `rfc546` / `rfc629` 零违例。

---

## 4. 集中验证策略

严格遵循 `AGENTS.md` 硬规则 #1：**全部 3 波生产代码、脚本、工作流与测试用例编写完毕后再集中运行验证**：
1. 静态门：`typecheck`、`lint`、`lint:repo-ui`、`lint:promises`、`depcheck`、`format:check`、`format:check:repo-ui`、`sync:backend-pool -- --tracked-only --check`。
2. 编译与单二进制实测：`bun run build:binary:cli` 与 `build-binary-virtual-embed.test.ts` 验证压缩后二进制体积降幅、启动 `version` 与 epoch-2 历史完整加载。
3. 后端与真实 PG17 实测：全量 CI/架构/守卫/契约套件（含 `rfc317`、`rfc359-w5-t19d/t19f`、`rfc359-w8`、`rfc359-w43`、`rfc395-ci-partitions`、`rfc546`、`rfc549`、`rfc615`、`rfc624`、`rfc629-shared-program-guards`、`rfc629-ci-optimization-invariants`、`rfc635`、`rfc653`、`rfc690`、`rfc691`、`rfc696`、`rfc700`、`rfc704`、`rfc705`、`ci-e2e-shards`、`ci-e2e-timing-refresh`、`root-test-entrypoint`、`.github/scripts/release-upgrade.test.ts`），所有改动的 Core / Migration 测试，以及在真实 Docker PG17 上验证增量 Epoch-1 参考目录与全量编译逐版本 0 差异。
4. 前端与 E2E 实测：Frontend Vitest `--sequence.shuffle` 验证 worker 复用与 0 失败；Playwright E2E 验证 `shared-intent-fixture` 与变更 spec。
5. 独立只读功能实现门复核 → 提交推送 → 托管 Full CI + 辅助工作流验证 → 回填 timings 基线 → 写 `acceptance.md` 并关闭 RFC-705。
