# RFC-704 Acceptance: 后 RFC-700 CI 第四波零防护降级冷启消除、全通道调度与深度用例合并

## 1. 验收结论

**PASS — RFC-704 全部三波（11 项核心交付物 + T4 契约回归套件）已完成生产/测试/配置实现、本地集中验证、独立只读功能设计与实现门评审，并通过主干托管 Full CI、`windows-platform`、`visual-regression-nightly`、`maintenance-soak-nightly`（冷启建缓存 + 热缓存命中双跑）与 `ci-timings` 全绿验收（零断言删减、零覆盖率降级、零用户可见语义变化）。**

- **实现提交**：
  - `6730ff03a`：`perf(ci): land RFC-704 Wave 4 cold-boot elimination, full-channel scheduling & test consolidation`（214 份显式路径，完整避让并发 RFC-698/699/701/702/703 文件与 `docs/audit-backlog.md`）
  - `17d7e5bc1`：`fix(ci): resolve RFC-704 actionlint, corpus-floor, parity ledger & visual font deps`（修复托管首轮 `49421432502` / `49421432198` 暴露的 4 项问题：`ci-timings.yml` SC2129 重定向分组、`census.ts` 补 `packageUnits`/`backendBoundaryFiles`/`walkBackendBoundaryPaths` 与 7 份 S15 守卫直调及 `rfc662` `SOURCES` 初始化使 `rfc317-guard-corpus-floor` 零降级全通、`rfc359-w5-t19d` 收敛账本更新 15 vs 5 → 15 vs 6、`visual-regression-nightly.yml` 保留 Linux 无条件 `playwright install-deps chromium` 以维持 0.2% 像素级字体一致并保持 `--workers=2`、清理 `transactionEffects.ts` 实现门 P3 死循环）
  - `11edb5186`：`fix(ci): restore rfc210-alternates W43 setup shape and ledger rfc704 soak DB calls`（恢复 `rfc210-alternates.test.ts` 的 `spawn` + `prevGlobal` + `markSetupPhase` 形态兼容 `rfc359-w43-alternates-hook-diagnostics` 并重同步 `backend-shared-pool.ts`；将 `rfc704-ci-wave4-consolidation.test.ts` 的 2 处 `new Database()` 实盘 SQLite 浸泡缓存句柄按 `real-file-database` 登记进 `rfc359-w5-t19f`，`OPEN_MIGRATION_DEBT` 零增加）
  - `9660e868e`：`fix(ci): align rfc635 memory-heavy unit test with DEFAULT_MIGRATION_FILE_MS (30s)`（将 `rfc635-memory-heavy-units-on-small-runners.test.ts` 中硬编码的旧默认权重 `10_000` 对齐为 `DEFAULT_MIGRATION_FILE_MS` = `30_000`）
  - `df7f83ee0`：`fix(ci): cap rfc395-production-source-manifest concurrency to 2 with per-case scheduling`（将 `rfc395-production-source-manifest.test.ts` 并发度由 3 降至 2 并改用每用例懒调度 1 活跃 + 1 预取 + 180s 独立预算，消除 4-vCPU PG 争抢与 `--randomize` 下的单体超时悬崖）
- **独立只读功能门**：
  - **功能设计门 v2**：`PASS`（吸收首轮全部 8 P0 / 10 P1 / 4 P2 修订）
  - **功能实现门 v4**：`PASS`（经 v1–v3 闭环修复 `rfc338-maintenance-soak` SQLite 世代围栏重写与 WAL 独立化、`transactionEffects` 全工作区可调用/泛型/映射类型依赖闭包与通配符 fail-open 保护、`e2e/a11y.spec.ts` 预取清理，v4 评审 **0 P0 / 0 P1 / 0 P2** 通过）
- **托管全量 CI 证据**：
  - **Full `CI`（exact SHA `df7f83ee0`）**：Run [`49434206920`](https://github.com/wangbinquan/agent-workflow/actions/runs/49434206920) — **`success`**（**28/28 适用作业全绿**，含 `CI required`，3 个按档跳过）
  - **`CI timing refresh` (`ci-timings.yml`)**：Run [`49435824391`](https://github.com/wangbinquan/agent-workflow/actions/runs/49435824391) — **`success`**（`27s`，首次生成全量 `.github/backend-migration-test-timings.json` 并刷新 Core / Frontend 基线）
  - **`windows-platform`**：Run [`49421432224`](https://github.com/wangbinquan/agent-workflow/actions/runs/49421432224) — **`success`**（**`2m24s`**，较优化前 `3m38s–4m57s` 缩短 **-34% 至 -51%**）
  - **`visual-regression-nightly`**：Run [`49426576196`](https://github.com/wangbinquan/agent-workflow/actions/runs/49426576196) — **`success`**（**`2m39s`**，59/59 像素基线通过）
  - **`maintenance-soak-nightly`**：
    - 冷缓存建库 + 保存：Run [`49421432420`](https://github.com/wangbinquan/agent-workflow/actions/runs/49421432420) — **`success`**（**`13m15s`**）
    - 热缓存命中复验：Run [`49426730489`](https://github.com/wangbinquan/agent-workflow/actions/runs/49426730489) — **`success`**（**`8m47s`**，较优化前 `16m07s–21m59s` 缩短 **-45% 至 -60%**）

---

## 2. 托管 Full CI 与 Nightly 实测耗时对比（零防护降级）

Full CI 基线取自 RFC-704 落地前主干最后一次全绿 Full CI（Run `49318441033`，SHA `4622353be`），验收取自 exact SHA `df7f83ee0` 的全绿 Full CI（Run `49434206920`）：

| CI 作业 / 关键路径 | 优化前基线（`49318441033`） | 优化后实测（RFC-704 `49434206920`） | 变化说明 |
|---|---:|---:|---|
| **Full CI 端到端墙钟（含全平台）** | `16m56s` | **`10m28s`**（Linux/Windows 关键路径 **`7m20s`**） | **-6m28s（-38.2%）** |
| **Backend Migration (ubuntu 8 shards)** *(回填新 migration timings 前)* | `5m15s–8m00s`（最大 **`8m00s`**，中位 `6m16s`） | **`4m30s–7m05s`**（最大 **`7m05s`**，中位 **`5m10s`**） | 最大分片 **-55s（-11.5%）**、中位 **-1m06s（-17.6%）**；本收口随新 `.github/backend-migration-test-timings.json`（370/370 文件，0 缺失）回填后，8 片计划负载 **`[1092 × 8]s`（`max/min = 1.000`）** |
| **Backend Core (ubuntu 4 shards)** | `5m15s–6m26s`（`5m15s / 5m52s / 6m03s / 6m26s`） | **`4m08s–5m56s`**（`4m08s / 4m47s / 4m58s / 5m56s`） | 最快片 **-1m07s**、最慢片 **-30s**；回填新 Core timings（2,985/2,985 文件，0 缺失）后，4 片有效负载 **`[981+45, 1026, 1026, 1026]s`（0s 有效极差）** |
| **Frontend tests (ubuntu 2 shards)** | `2m00s / 2m40s` | **`1m58s / 2m37s`** | `dom-isolated` 减半（**`84 → 38`**，-54.8%），`source-guards` 扩至 **`380`**（+47），并补齐 `DOM_ISOLATED_ENV_OVERHEAD_MS` 分片权重 |
| **Playwright E2E (ubuntu-24.04 4 shards)** | `3m27s–4m57s` | **`3m20s / 3m57s / 4m19s / 4m49s`** | 稳态下降，含 3 套新共享 worker 夹具与慢 spec 优化 |
| **Playwright E2E (windows-latest 2 shards)** | `3m44s / 3m48s` | **`3m33s / 4m19s`**（无重试 `49426576309` 实测 **`2m43s / 3m01s`**） | 单 project 合并 + commit 亲和捆绑消除跨 project 销毁 worker 夹具 |
| **Static checks (perf + scans + design links)** | `42s` | **`26s`** | **-16s（-38.1%）** |
| **Build binaries (Ubuntu / Windows)** | `46s / 1m20s` | **`1m00s / 1m03s`**（`49430983528` 实测 **`48s / 44s`**） | `--daemon-worker` 并行编译稳定 ~1 分钟内 |
| **`windows-platform`** | `3m38s–4m57s` | **`2m24s`**（Run `49421432224`） | **-34% 至 -51%**（启用 `--shared-pool` 全通道批跑） |
| **`maintenance-soak-nightly`** | `16m07s–21m59s` | **`8m47s`** 热缓存（Run `49426730489`；冷建缓存 `13m15s`） | **-45% 至 -60%**（`--prepared-db-cache` + `zstd` 缓存 + 世代围栏安全重写） |
| **`visual-regression-nightly`** | ~4–5m | **`2m39s`**（Run `49426576196`） | `--workers=2` 并发 + 无条件 Linux 字体依赖保持 59/59 零像素漂移 |

### 已随本收口提交回填的官方复核 Timings 基线（来自 `ci-timings` Run `49435824391`）
- **新增 `.github/backend-migration-test-timings.json` + `.source.json`**：来自 Run `49434206920`（`df7f83ee0`，`tier: migration`，`sourceFiles: 370`，`unmeasured: []`，`removed: []`，`finalRunAttempt: 1`），首次实现 Full CI Migration 8 分片专属无 `--coverage` 实测基线自动闭环（8 分片计划负载 `max/min = 1.000`）。
- **刷新 `.github/backend-core-test-timings.json` + `.source.json`**：来自 Run `49434206920`（`df7f83ee0`，`tier: core`，`sourceFiles: 2985`，`unmeasured: []`，`removed: []`，`damped: true`，含下行自适应 85/15 EWMA 与 `rfc704-ci-wave4-consolidation.test.ts`）。
- **刷新 `.github/frontend-test-timings.json`**：来自 Run `49434206920`（`df7f83ee0`）。
- *注*：Run `49434206920` 中 `e2e-test-timings.json` 因 2 份跨平台 spec 重试被安全守卫跳过（`retried-tests`），保留现有 `.github/e2e-test-timings.json` 不引入污染样本，将在下次零重试主干 CI 自动刷新。

---

## 3. 三波 11 项交付与验证摘要

### Wave 1 — 调度均衡、生产冷启消除、全通道池化与管线缓存
- **T1a (`run-backend-shard.ts` / `backend-shards.ts` / `ci-work.yml` / `ci-timings.yml` / `refresh-backend-timings.ts` / `compose-backend-timings.ts` / `classify-ci-changes.ts`)**：对齐迁移默认权重 `30_000ms`、`isolated-pg >= 5s`/未测拆单、SQLite release-matrix 批粒度 `4 → 2`、Core 语料分片钉片（`SHARED_CORPUS → Shard 2`、`APP_CORPUS → Shard 3`、`INMEMORY_CORPUS → Shard 4` 避开 Shard 1 45s 启动偏移且带小集合空片兜底）、Core `isolated` `2*workers` 细桶、`shared-sqlite-app` >45s 双块切分、Full CI Migration timings 自动闭环与下行自适应 EWMA（85/15）。
- **T1b (`persistenceHead.ts` / `databaseProviderRuntime.ts` / `epoch1/bundle.ts` / `offlineSourceUpgrade.ts` / `epochMigration.ts` / `epochMigrationAuto.ts` / `autoUpgradeSessionLock.ts` / `rfc398AutoUpgradeResume.ts`)**：进程级记忆化 `persistenceHead` 与惰性 PG 目录加载、达 head 跳过冗余 `binding.history?.()`、保留 345 文件 SHA-256 校验的 `{ includePostgresql: false }` 惰性 PG 历史、门控 `bun:jsc` + SHA-256 fail-closed SQLite manifest 测试磁盘缓存、自动升级锁轮询 `1–2s → 200ms`、SQLite resume 并发 `5`。
- **T1c (`run-backend-shard.ts` / `run-backend-file-list.ts` / `run-backend-frontend-contract-tests.ts` / `windows-platform.yml`)**：抽取共享 `partitionBackendCoreExecutionChannels`（带 SQLite 三重门控与 per-command `env`），接入 `windows-platform.yml`（`--shared-pool`，`2m24s`）与 `frontend-contract` 快速通道。
- **T1d (`e2e-shards.ts` / `plan-e2e-shards.ts` / `playwright.ci.config.ts`)**：`OS_CORE` 显式 `{ coalesceSingleProject: true }` 单 project 合并（兼容旧 4 参调用）+ `commit-push` 3 份共享夹具亲和捆绑。
- **T1e (`scripts/build-binary.ts` / `ci-work.yml` / `maintenance-soak-nightly.yml` / `scripts/rfc338-maintenance-soak.ts` / `backend-macos-nightly.yml` / `visual-regression-nightly.yml`)**：`--daemon-worker` 隔离临时 cwd 并行编译、Lint Lane 4 平衡、Core CLI 缓存挂载、`maintenance-soak` `--prepared-db-cache`（WAL 转 `DELETE` 独立落盘 + `.meta.json` 校验 + `BEGIN IMMEDIATE` 世代围栏 `aw_meta_generations`/`aw_meta_first_write` 重写，`8m47s` 热命中）、macOS 三件套缓存、`visual-regression-nightly` `--workers=2`。

### Wave 2 — Core 守卫/黄金/隔离收编、Frontend `dom-isolated` 减半与 E2E 共享夹具
- **T2a (`applicationBoundaryHelpers.ts` / `census.ts` / 13 份 S15 边界守卫 / `errorCategoryCensus.ts` / `tableOwnership.ts` / `directReads.ts` / `backendBatchPurityAnalyzer.ts` / `rfc629-ci-optimization-invariants.test.ts` / `sync-backend-shared-pool.ts`)**：13 份 S15 边界守卫与多份全树扫描守卫归并共享 `census.ts`（在 `CORPUS_ENUMERATION_CALLEES` 注册 `packageUnits`/`backendBoundaryFiles`/`walkBackendBoundaryPaths` 保持 `rfc317-guard-corpus-floor` 零降级）、单遍 `FilePurityFacts` 与 4 项池缓存、新增 `SQLITE_INMEMORY_CORPUS_CLUSTER_FILES`（19 份）及 `--tracked-only` 同步模式。
- **T2b (`goldenDbSnapshot.ts` / 12 份 S15 黄金助手 / Core 隔离收编 / CLI 缓存接入)**：`<= 64` 分块 `UNION ALL EXISTS` + `total_changes()` 短路消除 34.7 万次空表扫描（逐比特 diff 等价）；13 池 AST 自动同步全绿（`ro=823, corpus=175, mig=84, inmem=402, inmemCorpus=19, app=1428, appCorpus=80, pureUnit=627, pureMig=178, gitHttp=31, gitSubprocess=69, migPgV2V3=112, migPgEach=30`）。
- **T2c (`useWebSocket.ts` / `usePresence.ts` / `stores/auth.ts` / `MindmapCanvas.tsx` / `memoryRouter.tsx` / `mockWebSocket.ts` / `mindmapCanvasStub.tsx` / `vitest.config.ts` / `weightedShardLogic.ts`)**：保持 4-project Vitest 拓扑不变，`domIsolatedFiles` 从 **84 降至 38**（-54.8%，4 处防空表下限同步 `>= 30`），`sourceGuardFiles` 扩至 **380**，修正 `DOM_ISOLATED_ENV_OVERHEAD_MS = 2500` 权重。
- **T2d (`e2e/shared-{workflow-matrix,development,workflow-acl}-fixture.ts` / 12 份 E2E 迁入共享夹具 / 6 份慢 spec 优化)**：新增 3 套零协议冲突 worker 共享夹具并优化 `a11y`、`focus-ring-clip`、`main`、`repo-group-launch`、`task-lifecycle-states`、`commit-push-rejection`。

### Wave 3 — Migration PG 深度提速与 Core 超级单文件算法优化
- **T3a (`postgresqlSourceReader.ts` / `rfc395FixtureGeneration.ts` / `rfc395Q3SwitchHarness.ts` / `rfc395-production-source-manifest.test.ts` / `rfc625-source-manifest-native.test.ts` / V2V3/EACH/PURE_SQLITE 池收编)**：单条 `UNION ALL` 序列批查、CTE DDL 指纹、Q3 目标库池化与并发 4、head-only `truncate` 复用、安全收编 7 份 V2V3 + 2 份 EachProvider（保留 `crash-matrix` 隔离）、`rfc395-production-source-manifest` 并发 2 懒调度与 `rfc625-source-manifest-native` 双通道并行。
- **T3b (`transactionEffects.ts` / `statisticsOracle.ts`)**：Phase 3 自顶向下 648 `scopes` 可达遍历 + 全工作区可调用/泛型/映射类型依赖闭包与通配符 fail-open 保护（相对 HEAD 逐项精确一致：`648 scopes / 236 entryDecls / 94 forwarders / 25 unresolvedCallbacks / 0 findings / 0 outerAccumulations`，解析调用 `-70%`，运行 `28.36s → 19.08s` / `1.49×`，35/36 负对抗全中）；`statisticsOracle` 在 `immutableWorld: true` 下为预言机侧 `env.oracle` 启用读穿缓存（被测 `env.projected` 保持 100% 真实 SQLite）。

### T4 契约回归套件
- 新增 `packages/backend/tests/rfc704-ci-wave4-consolidation.test.ts`（14 项正负向契约与行为回归测试，460 断言，含 SQLite 世代围栏实盘测试、`transactionEffects` 20+ 合成场景与通配符负对照、`goldenDbSnapshot` 精准查询计数测试与 `statisticsOracle` 缓存失效测试），已完整登记至元守卫及全部快速通道。

---

## 4. 生产代码变更清单（仅 9 处，RFC-294 零偏离、零模块单例变动）

1. `packages/backend/src/bootstrap/persistenceHead.ts`：只读记忆化与惰性 PG 目录加载（零 FS 写、零 mutator 导出）。
2. `packages/backend/src/platform/persistence/databaseProviderRuntime.ts`：已达 `head.contract.version` 时跳过冗余 `binding.history?.()`，保留 `admitHistory` 全校验。
3. `packages/backend/src/platform/persistence/migration/epoch1/bundle.ts` + `packages/backend/src/platform/persistence/migration/offlineSourceUpgrade.ts`：既有 `histories` Map 支持 `{ includePostgresql: false }` 惰性加载 PG 历史，保留全部 345 文件 SHA-256 校验。
4. `packages/backend/src/bootstrap/epochMigration.ts` + `epochMigrationAuto.ts` + `packages/backend/src/modules/system-operations/infrastructure/local/autoUpgradeSessionLock.ts`：`options.env` + `isAbsolute` 门控 fail-closed `bun:jsc` + SHA-256 SQLite manifest 测试缓存与 200ms 锁轮询。
5. `packages/backend/src/platform/persistence/migration/postgresqlSourceReader.ts`：`identityHighWater` 单条 `UNION ALL` 序列批查 + 复用 `fingerprint.postgresqlMajor`。
6. `packages/frontend/src/hooks/useWebSocket.ts`：导出测试清理钩子 `resetWebSocketPoolForTest()` 并经 `Symbol.for('agent-workflow.vitest.moduleResets')` 惰性登记。
7. `packages/frontend/src/hooks/usePresence.ts`：测试期经同一 `Symbol.for` 注册表惰性登记既有 `resetPresence()`。
8. `packages/frontend/src/stores/auth.ts`：测试期经同一 `Symbol.for` 注册表惰性登记既有 `setGatewayReloadForTest()` 重置。
9. `packages/frontend/src/components/clarify/mindmap/MindmapCanvas.tsx`：新增默认 `null` 的只读测试覆盖 Context `MindmapCanvasOverrideContext`（生产零开销、行为零变化）。
