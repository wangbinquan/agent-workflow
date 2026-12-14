# RFC-700 Acceptance: 后 RFC-696 CI 三波零防护降级调度均衡、Nightly 加速与深度用例合并

## 1. 验收结论

**PASS — RFC-700 全部三波（10 项核心交付物 + T4 契约回归套件）已完成生产/测试/配置实现、本地集中验证、独立只读功能设计与实现门评审，并通过主干托管 Full CI、`windows-platform` 与 `ci-timings` 全绿验收（零断言删减、零覆盖率降级、零生产行为改变）。**

- **实现提交**：
  - `f10db9cd3`：`perf(ci): implement RFC-700 Wave 1-3 scheduling, nightly acceleration, and zero-loss test consolidation`（197 份显式路径；完整保留前序并发提交 `646fb6bfe`）
  - `3471faa7d`：`fix(rfc700): resolve Core shard CI contract, singleton, W43, and identity-order regressions`（修复托管首轮 `49184976336` 暴露的 4 项 Core 分片回归：`root-test-entrypoint` 兼容 `useScopedLogger`/`useScopedEnv`、`sourceManifest.ts` 去模块单例改为调用方传入可选 `memoryCache`、`rfc210-alternates` 还原 W43 契约锚点、`processMetricsFakes` 保持 `identities` 插入序）
  - `5094ea742`：`fix(rfc700): clear leaked document.body nodes in dom-shared and await boot skill reverify in release matrix`（修复托管 `49193524009` 暴露的 2 项回归：`anchor.test.ts` + `packages/frontend/tests/setup.ts` 清理 `document.body` 残留、`releaseUpgrade/daemon.ts` 事件驱动等待启动 `boot snapshot reverify` 完成）
  - `9fb52188b`：`fix(rfc700): cap concurrent high-memory AST/corpus shard units to avoid 16 GiB swap thrashing`（修复托管 `49197321048` Core Shard 2/4 三重 ~5.2 GiB 进程并行触发 16 GiB 内存换页抖动问题，新增高内存单元并发上限 `<= 2` on `>= 12 GiB` / `<= 1` on `< 12 GiB`）
- **独立只读功能门**：
  - **功能设计门 v2**：`PASS`（只审功能，全部 6 P0 / 8 P1 / 5 P2 修订到位）
  - **功能实现门 r2**：`PASS`（首轮捕获 5 项 P1 + 3 项 P2，全部修复并复核后 **0 P0 / 0 P1 / 0 P2** 通过）
- **托管全量 CI 证据（exact SHA `9fb52188b`）**：
  - **Full `CI`**：Run [`49198819463`](https://github.com/wangbinquan/agent-workflow/actions/runs/49198819463) — **`success`**（**28/28 适用作业全绿**，0 失败，3 个按档跳过：`Docs fast gate` / `Backend targeted` / `Frontend targeted`）
  - **`windows-platform`**：Run [`49198831089`](https://github.com/wangbinquan/agent-workflow/actions/runs/49198831089) — **`success`**（`Windows platform surface` `2m34s`、`Windows typecheck + binary smoke` `4m53s`）
  - **`CI timing refresh` (`ci-timings.yml`)**：Run [`49200091860`](https://github.com/wangbinquan/agent-workflow/actions/runs/49200091860) — **`success`**（`24s`）

---

## 2. 托管 Full CI 实测耗时对比（零防护降级）

基线取自 RFC-696 全绿 Full CI（`48956060402`），验收取自 exact SHA `9fb52188b` 的全绿 Full CI（`49198819463`）：

| CI 作业 / 关键路径 | 优化前基线（RFC-696 `48956060402`） | 优化后实测（RFC-700 `49198819463`） | 变化说明 |
|---|---:|---:|---|
| **Backend Core Shard 2/4（原最大瓶颈 `shared-readonly` + `rfc629`）** | `5m52s`（352s） | **`4m03s`（243s）** | **-1m49s（-31.0%）** |
| **Backend Core (ubuntu max/4 shards)** | `5m52s`（352s） | **`5m22s`（322s）**（`4m03s / 4m09s / 4m59s / 5m22s`） | **-30s（-8.5%）**；裸工作量 `4,057s → 3,939s`（+21 个新测试文件仍降 `-118s`） |
| **Frontend tests (ubuntu 2 shards)** | `1m56s / 2m13s` | **`1m54s / 2m14s`** | 持平（Shard 2 降至 `1m54s`，且已收编 `dom-isolated` `104 → 84` 与 `source-guards` `333` 文件） |
| **Real PostgreSQL Gate** | `2m13s`（133s） | **`2m15s`（135s）** | 持平 |
| **Lint + Typecheck + Format + Shared + system mock** | `2m21s`（141s） | **`2m02s`（122s）** | **-19s（-13.5%）** |
| **Static checks (perf + scans + design links)** | `26s` | **`31s`** | 持平 |
| **Build binaries (Ubuntu / Windows)** | `~1m` | **`50s` / `1m01s`** | 稳定 1 分钟内 |
| **Playwright E2E (macos-latest 1/1)** | `2m22s` | **`2m40s`** | 含共享夹具扩容，稳定 `< 3m` |
| **Playwright E2E (ubuntu-24.04 4 shards)** | `3m08s–3m37s` | **`3m20s / 3m22s / 3m22s / 4m04s`** | 3 片稳定 `3m20s–3m22s`；Shard 3/4 因 `focus-ring-clip.spec.ts` 单次 flakiness 重试多 ~40s |
| **Playwright E2E (windows-latest 2 shards)** | `2m40s / 3m39s` | **`3m37s / 3m38s`** | 极差收窄至 **1s**（原 59s） |
| **Backend Migration (ubuntu 8 shards)** *(回填 timings 前)* | `8m58s`（中位 `6m47s`） | **7 片 `5m28s–8m08s`（中位 `6m34s`）**；Shard 8/8 `9m44s` *(含 14 份未测文件且晚启动 1m03s)* | `49198819463` 运行于刷新 `.github/backend-test-timings.json` 之前；本收口提交已回填 `0` 缺失的 3,346 文件全量 timings，8 分片 PG 预计极差 **`1s`**（736–737s）、总负载预计极差 **`0s`**（1,227s） |

### 已随本收口提交回填的 4 套官方复核 Timings 基线
- `.github/backend-core-test-timings.json` + `.source.json`：来自 Run `49198819463`（`9fb52188b`，`ci-timings` `49200091860`，`sourceFiles: 2977`，`unmeasured: []`，Core 缺失文件 **`21 → 0`**，含 `rfc700-ci-wave3-consolidation.test.ts`）。
- `.github/backend-test-timings.json` + `.source.json`：来自 `backend-full-nightly` Run `49126928519`（`22e731e3a`，`ci-timings` `49127840758`，`sourceFiles: 3346`，`unmeasured: []`，Migration 缺失文件 **`14 → 0`**，彻底消除 `rfc626-release-upgrade-composite-postgresql` / `rfc395-q3-phase-conversion` 等默认 30s 错配）。
- `.github/frontend-test-timings.json`：来自 Run `49198819463`（`9fb52188b`，915 份前端测试实测耗时）。
- `.github/e2e-test-timings.json`：来自 `e2e-cross-os-nightly` Run `49152472949`（`22e731e3a`，`ci-timings` `49153447019`，保留全部 142 份 Linux 耗时并刷新全量 `pr-full` 142 份 macOS / 141 份 Windows 耗时）。

> 注：Nightly 工作流（`e2e-full-nightly.yml`、`e2e-webkit-nightly.yml`、`release-upgrade-nightly.yml`）的新 LPT 加权分片、Ubuntu `--workers=2`、WebKit discovery 修复、82→16 均衡分片与条件 PG16 已在本地 `plan-e2e-shards.ts --tier nightly-full`、`scripts/release-upgrade/registry.ts --check` 及 `rfc700-ci-wave3-consolidation.test.ts` 中完整验证，将于下次定时 cron 或 `workflow_dispatch` 实跑生效。

---

## 3. 三波 10 项交付与本地集中验证记录

### Wave 1 — 调度均衡、Nightly E2E 与 Release-Upgrade 缓存
- **T1a (`scripts/ci/run-backend-shard.ts`)**：实现重型感知 `splitReadOnlyClusteredChunks`（`workers > 1 && length > 60` 切块，corpus 最多 2 块，regular 60/块，lane-preseeded 先扣 heavy 权重再播防双重计权）与高内存单元并发信号量 `isHighMemoryExecutionUnit()`（`>= 12 GiB` 上限 2、`< 12 GiB` 上限 1），Core Shard 2/4 实测由 `5m52s` 降至 **`4m03s`**（-31%）。
- **T1b (`scripts/ci/backend-shards.ts` / `run-backend-shard.ts`)**：`migration`/`all` 升级为双维 PG 优先 LPT 分片（空片平局保护，8 片 PG 预计跨度 `1s`，总负载跨度 `0s`）；`SHARED_PG_MIGRATION_V2_V3_BATCH_TARGET_FILES = 4`，新增 `SHARED_PG_MIGRATION_EACH_PROVIDER_BATCH_TARGET_FILES = 6`。
- **T1c (`scripts/ci/e2e-shards.ts` / `plan-e2e-shards.ts` / `playwright.ci.config.ts` / `.github/workflows/e2e-{full,webkit}-nightly.yml`)**：新增 `nightly-full` tier、project 前缀过滤与 `project`/`expectedWorkers` 往返契约；`e2e-full-nightly` 与 `e2e-webkit-nightly` 接入加权 LPT 分片（含 `PLAYWRIGHT_WEBKIT=1` discovery 修复）与 Ubuntu `--workers=2`，零 `--grep-invert` 保持 229 份 spec 与 4 片 route-journal 全量门禁。
- **T1d (`scripts/release-upgrade/lib/{model,binaries,daemon}.ts` / `registry.ts` / `verify.ts` / `releases.json` / `.github/scripts/release-upgrade.ts` / `.github/workflows/release-upgrade-nightly.yml`)**：实现两阶段 `assignNightlyShards(releases, 16)` 将 82 个 Linux 单 tag job 收敛为 16 个均衡多 tag shard，SQLite-only shard 按 `needsPg` 跳过 Postgres 16 容器，补齐 `AW_RELEASE_UPGRADE_CACHE_DIR` 与 L1 缓存/PG 优先 4-worker 调度，保留 `stub-opencode` `tools-ref` 隔离语义与 `registry.ts --check` 全量校验。

### Wave 2 — Migration PG 池扩容、Release Matrix 瘦身与 E2E 共享 Fixture
- **T2a (`rfc395V2PureFixtures.ts` / `backendBatchPurityAnalyzer.ts` / `backend-shared-pool.ts` / `rfc625` / `sourceManifest.ts` / `rfc398PostgresqlBridge.ts` / `rfc398-rfc349-finalize.test.ts` / `minDefaultTimeout.ts`)**：解耦误判 PG 与 Core 隔离文件；`MIGRATION_PG_V2_V3_BATCH_POOL_FILES` 扩至 **105** 份（+R2/V1），新增 AST 强校验 `MIGRATION_PG_EACH_PROVIDER_BATCH_POOL_FILES` **28** 份（`sharedAppPool: true`）；修复 `ensureMinDefaultTimeout()` 在 Bun 批跑跨文件重置默认超时后的重设；`rfc625-source-manifest-native` / `rfc398PostgresqlBridge` / `rfc398-rfc349-finalize`（`resolveBackendCliCommand()` + 并发上限 3）在本地 Docker PG17 全绿；`readFixtureCacheReferenceCatalogs` 保持纯函数并接受调用方传入的可选 `memoryCache`（由测试 helper 持有，零模块单例）。
- **T2b (`releaseUpgrade/{build,matrix,daemon,oracle,negative}.ts` / `seed-ledger.ts` / `io.ts` / `cli/stop.ts`)**：`buildExpectedCurrent` 事务前关闭 `PRAGMA foreign_keys` 并消除 fsync 风暴；跳过 4/6 冗余全库 `sqliteSnapshot`（保留模板 WAL 头校验）；加规范路径深冻结夹具缓存、消除 `oracle.ts` $O(N^2)$ 热循环、`negative.ts` 嵌套浅拷贝、`Promise.allSettled` 并发 `checkApiExpectations`、启动事件驱动等待 `boot snapshot reverify`；`SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES` 提至 `4`。
- **T2c (`e2e/shared-{observability,graph-development,rfc372-mindmap,clarify}-fixture.ts` / `e2e/*.spec.ts`)**：新增 4 套 worker 级共享 fixture（`observability` 2 份、`graph-development` 3 份、`rfc372-mindmap` 4 份、`clarify` 17 份，保留 `inbox-badge-live` 隔离），修复 `rfc396GraphDevelopment.ts` 重启节拍、`rfc294-human-gate-restart` 补 `AW_E2E_OS_CADENCE_MS=150`；`sharedBasicTest` 扩迁至 **93** 份（排除 6 份空库/demo 依赖 spec）。本地 Playwright 单 worker 共享夹具 4 批 85/85 全通。

### Wave 3 — Core 隔离池收编、Top-4 单文件提速与 Frontend 共享语料
- **T3a (`scopedLogger.ts` / `backendBatchPurityAnalyzer.ts` / `backend-shared-pool.ts`)**：借助 `useScopedLogger` 与 AST 强约束 `SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES`（**65** 份，严禁 `--global`/`--system`）大幅收回 Core 隔离池；12 池 AST 自动同步全通（`ro=822, corpus=163, mig=84, inmem=400, app=1418, appCorpus=78, pureUnit=623, pureMig=173, gitHttp=26, gitSubprocess=65, migPgV2V3=105, migPgEachProvider=28`）。
- **T3b (`transactionEffects.ts` / `rfc629SharedProgramRules.ts` / `rfc629-shared-program-guards.test.ts` / `rfc629-ci-optimization-invariants.test.ts` / `projectionStore.ts` / `statisticsOracle.ts` / `processMetricsFakes.ts`)**：优化 `transactionEffects` 签名解析与 `rfc629` 共享纯度分析 + 零误报子串预过滤；`projectionStore.ts` 锁后按 `u.rowState` 跳过 `placeholder` 冗余读并批量写入（保留 `tombstone` `changedScopes`）；`statisticsOracle.ts` 在 `immutableWorld` 下缓存 `coverageOf`，`processMetricsFakes.ts` 预建索引并保持 `identities` 插入序。
- **T3c (`packages/frontend/tests/helpers/frontendSourceCorpus.ts` / `packages/frontend/vitest.config.ts` / `packages/frontend/tests/setup.ts` / 前端测试)**：建共享前端源码语料加速 `ux-source-ratchets` / `tab-callsite-contract` / `overlay-ux-inventory`；剥离纯 Node `.test.ts` 归入 `source-guards`（**333** 份）；将 20 份 `dom-isolated` 测试迁入 `dom-shared`（`domIsolatedFiles`: **104 → 84**，同步 4 处防空表下限 `100 → 70`）；`restoreWorkerBaseline` 补 `document.body.replaceChildren()` 防 DOM 节点泄露串味。

### T4 契约回归套件
- 新增 `packages/backend/tests/rfc700-ci-wave3-consolidation.test.ts`（16 项正负向契约测试，覆盖全部 10 项交付物与退化边界），已登记至 `scripts/ci/classify-ci-changes.ts` 与 `scripts/ci/run-backend-frontend-contract-tests.ts`。

---

## 4. 生产代码变更清单（仅 3 处且均零语义改变）

1. `packages/backend/src/modules/run-observability/infrastructure/projection/projectionStore.ts`：`run-observability` 自身 `infrastructure/projection/` 内部批处理优化（`placeholder` 跳过冗余读、批量 `ON CONFLICT` 更新、定义去重），零跨 bounded context 依赖、零对外接口与语义变化。
2. `packages/backend/src/cli/stop.ts`：CLI 锁文件释放轮询间隔由 `100ms` 调至 `25ms`。
3. `packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts`：`readFixtureCacheReferenceCatalogs` 增加可选纯参数 `memoryCache?: Map<string, ...>`（默认 `undefined`，零模块级单例，测试 helper 可传入内存缓存并仍执行全字节校验拒绝同毫秒等长篡改）。
