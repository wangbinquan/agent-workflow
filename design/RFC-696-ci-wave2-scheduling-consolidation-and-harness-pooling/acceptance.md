# RFC-696 Acceptance: 后 RFC-691 CI 三波零防护降级调度优化、夹具共享与用例合并

## 1. 验收结论

**PASS — RFC-696 全部四线（12 项交付物）已完成实现、集中验证、独立只读功能设计与实现门评审，并通过主干托管 Full CI 全绿验收（零断言删减、零覆盖率降级、零安全与棘轮放松）。**

- **实现提交**：
  - `8797e337d`：`ci(rfc696): wave-2 scheduling, harness pooling, and zero-protection-loss consolidation`（225 份显式路径）
  - `30ab33f5d`：`fix(rfc696): avoid SQLITE_LOCKED when materializing release-upgrade SQLite templates`（修复 Linux CI 下 T2b SQLite 模板构建 `PRAGMA wal_checkpoint` 句柄锁冲突）
  - `8687ecb0f`：`fix(rfc696): restore real timers before async QueryClient notifications in workgroup tests`（修复 T1e `flushDebounceAction` 异步推进与 TanStack Query `notifyManager` 竞态）
- **独立只读功能门**：
  - **功能设计门 v2**：`PASS`（只审功能，全部 9B / 7H / 3M 修订到位）
  - **功能实现门**：`PASS`（首轮捕获并发 RFC-697 漂移 `rfc382-http-task-execution-injection.test.ts:38` 裸 `spyOn` P0 与 3 项 P2，修复并复核后 0 阻塞项通过）
- **托管全量 CI 证据**：
  - **Full CI（exact SHA `8687ecb0f`）**：Run [`48956060402`](https://github.com/wangbinquan/agent-workflow/actions/runs/48956060402) — **`success`**（28/28 适用作业全绿，3 个按档跳过）
  - **Windows Platform（`8797e337d`）**：Run [`48952818638`](https://github.com/wangbinquan/agent-workflow/actions/runs/48952818638) — **`success`**（`2m46s`）
  - **CI Timings 自动闭环**：Run [`48957377609`](https://github.com/wangbinquan/agent-workflow/actions/runs/48957377609) — **`success`**（含 `Backend Core` / `Backend Migration` / `E2E` / `Frontend` 四套基线采集与合入闭环）

---

## 2. 托管 Full CI 实测耗时对比（零防护降级）

基线取自 RFC-691 之后主干 Full CI（`48905499741` / `48904981814`），验收取自全绿 Full CI（`48956060402`）：

| CI 作业 / 关键路径 | 优化前基线（RFC-691 后） | 优化后实测（`48956060402`） | 降幅 |
|---|---:|---:|---:|
| **Full CI 活跃墙钟总时长**（`Classify` → `CI required`） | `11m38s`（698s） | **`9m14s`（554s）** | **-2m24s（-20.6%）** |
| **Backend tests (real PostgreSQL)** | `6m55s`（415s） | **`2m13s`（133s）** *(首轮 2m07s)* | **-4m42s（-68.0% / 3.1×）** |
| **Playwright E2E (macos-latest 1/1)** | `7m44s`（464s） | **`2m22s`（142s）** | **-5m22s（-69.4% / 3.3×）** |
| **Playwright E2E (ubuntu-24.04 max/4 shards)** | `7m14s`（434s） | **`3m37s`（217s）**（188s–217s，极差 29s） | **-3m37s（-50.0% / 2.0×）** |
| **Playwright E2E (windows-latest max/2 shards)** | `6m30s`（390s） | **`3m39s`（219s）**（160s / 219s） | **-2m51s（-43.8% / 1.8×）** |
| **Backend Core (ubuntu max/4 shards)** | `7m20s`（440s） | **`5m52s`（352s）**（230s–352s） | **-1m28s（-20.0%）** |
| **Backend Migration (ubuntu max/8 shards)** | `11m38s`（698s） | **`8m58s`（538s）**（中位 407s / 7 分片 ≤ 6m52s） | **-2m40s（-22.9%）** |
| **Frontend tests (ubuntu max/2 shards)** | `3m14s`（194s） | **`2m13s`（133s）**（116s / 133s，极差 17s） | **-1m01s（-31.4%）** |
| **Lint + Typecheck + Format + Shared + Mocks** | `~2m50s` | **`2m21s`（141s）** | **-17%** |
| **Static checks (perf + scans + design links)** | `~48s` | **`26s`** | **-46%** |

---

## 3. 四线 12 项交付与本地集中验证记录

### Track 1（Wave 1：调度、缓存、系统性隔离与前端 Timings）
- **T1a (`eachProvider.ts`)**：共享 PG 批跑池签出时经惰性 `loadPostgresqlHarnessModules()` 重建独立 Drizzle 客户端与全新 `DatabaseHandleContext`（实测 `rfc357-page-parity` + `rfc682-task-route-read-goldens` + `rfc357-task-list-authorization` 同进程共享 PG 批跑 18/18 通过，耗时 22.85s）。
- **T1b (`run-backend-shard.ts`)**：`pgIsolated` 细化为工作窃取桶并维持 `maxPg === pgWorkers` 上限。
- **T1c (`run-backend-shard.ts` / `transactionEffects.ts` / `rfc629-shared-program-guards.test.ts`)**：`>= 12 GiB` runner 对内存重型用例按 `exclusive: false` 拆分并发，`< 12 GiB` 维持独占；`transactionEffects.ts` 增加单次扫描 `directTargetCache` 并倒置惰性 `isCallableParameter`；`rfc629-shared-program-guards` 合并为单虚拟 TS Program（保留全部 6 项负控断言）。
- **T1d (`rfc395SourceManifestFixture.ts` / `ci-work.yml`)**：环境默认只读路径增加绝对路径键 + 深冻结进程内缓存（实测 PG17 4 文件批跑中文件 2–4 的 `source-manifest` 加载从 `25.5s` 降至 `35–73ms`）；`test-backend-postgresql` 挂载 `-pggate-` SQLite 模板、mock opencode 与 CLI 缓存。
- **T1e (`timingReporter.ts` / `refresh-frontend-timings.ts` / `classify-ci-changes.ts` / `ci-timings.yml` / `.github/frontend-test-timings.json` / `workgroup-*.test.tsx`)**：落库完整 915 份前端实测耗时基线并接入自动刷新闭环（`ci-timings` 实测全绿）；改造 19 处真实防抖为同步 fake-timer `flushDebounceAction`（在异步 `fetch`/QueryClient 通知前恢复真实定时器，10 轮 `--sequence.shuffle` 620/620 通过）。

### Track 2（Wave 2：Migration 共享 PG 批跑 + `release-upgrade-matrix` + Core 二次收回）
- **T2a (`minDefaultTimeout.ts` / `rfc395Fixture*` / `rfc395R2Harness.ts` / `rfc395V3Harness.ts` / 46 份迁移单测 / `MIGRATION_PG_V2_V3_BATCH_POOL_FILES`)**：收编 88 份 V2/V3/626 迁移单测进入共享 PG 批跑池（实测 PG17 4 文件跨 V2/V3/626 同进程批跑 68/68 通过、866 断言、81.3s，退出后 `pg_database` 残留池库为 0）。
- **T2b (`releaseUpgrade/{negative,matrix,build}.ts`)**：`negative.ts` 只读打开 `sourcePath`、`matrix.ts` `Promise.all` 并行执行负控与 `buildExpectedCurrent`、`build.ts` 复用 `AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR` 缓存 Epoch-1 空前缀模板（miss `1314ms` → hit `41.6ms`）与 Epoch-2 native head 模板（miss `97.9ms` → hit `18.4ms`），精确保持 `rfc359-w5-t19f` `new Database(` 计数锁（`negative.ts: 1`, `build.ts: 7`）。
- **T2c (`routeRegistry.ts` / `scopedSpy.ts` / `scopedRouteRegistry.ts` / `setup.ts` / `schemaFixture.ts` / `gitHttpRemote.ts` / `rfc165-agent-launch.test.ts` / `backendBatchPurityAnalyzer.ts` / `backend-shared-pool.ts`)**：`routeRegistry` 提供测试快照还原钩子；`scopedSpy` / `scopedRouteRegistry` / 只读 `PRAGMA query_only = ON` `schemaFixture` 收回 69 份隔离单测入共享 Core 池（同进程 `--randomize` 验证无串味）；新增 26 份 `SQLITE_GIT_HTTP_BATCH_POOL_FILES` 常驻 `127.0.0.1` 批跑池（修复 `rfc165-agent-launch.test.ts` `afterEach` 活跃任务清理后同进程 `--randomize` 178/178 通过、880 断言、无进程挂起）；10 池 AST 同步全通过（`ro=822, corpus=163, mig=84, inmem=399, app=1395, appCorpus=78, pureUnit=618, pureMig=154, gitHttp=26, migPgV2V3=88`）。

### Track 3（Wave 2：E2E `OS_CORE` 与重型 Spec 加速）
- **T3a (`mrTerminalControlWorker.ts` / `digital-employee/application/runtimeService.ts`)**：经编译期 `AW_E2E_BUILD` 与运行期 `AW_E2E_*` 双门控的 `daemonCadence` 消除 30–35s 租约空等，生产二进制与默认运行零行为变化。
- **T3b / T3c (`e2e/` / `architecture/e2e-capability-ledger.json` / `.github/e2e-test-timings.json` / `execution-capability-coverage.ts`)**：`timeout`/`cancel` 前置并发队首；`clarify` / `intent-builder-workflow` / `rfc630-observability-aspects` 并行化；拆分 4 份重型 spec（`workflow-matrix-part2`、`rfc319-workflow-acl-matrix`、`rfc250-interaction-integrity-surfaces`、`identity-access-bootstrap`）；`sharedBasicTest` 扩至 88 份（保持 `a11y.spec.ts` 独立空库隔离）；本地编译 E2E 二进制单 worker 共享 daemon 验证 25/25 通过，全部 18 份修改/拆分 spec 92/92 通过。

### Track 4（Wave 3：PG Gate + Frontend `dom-shared` + Core 热点 + 契约守卫）
- **T4a (`scripts/ci/run-postgresql-gate.ts`)**：7 份纯 `describeEachProvider` 门禁文件合入单进程 `AW_TEST_PG_SHARED_BATCH=1` 批跑 + `aw_pg_gb_<pid>_<slot>_` 强制清库 + 失败自动逐文件复跑归因且 fail-closed 拒静默变绿（本地 PG17 实测 7 文件单进程 61.7s 一次通过、`pg_database` 残留 0；CI PG Gate 整作业从 `6m55s` 降至 `2m13s`）。
- **T4b (`packages/frontend/tests/setup.ts` / `vitest.config.ts` / 25 份前端测试)**：`isFreshWorker` 跳过新 worker 冗余顶层恢复；精确迁移 25 份单测由 `dom-isolated` → `dom-shared`（`129 → 104`，严守 `>= 100` 棘轮）；全量前端 Vitest `--sequence.shuffle` 915/915 文件、8,397/8,397 用例全通过。
- **T4c (`rfc630-observation-performance.test.ts` / `statisticsOracle.ts` / `rfc633-statistics-oracle-summary.test.ts`)**：`seedFixture` 收敛为单事务传 `tx`；`statisticsOracle` 增加默认关闭的 opt-in `immutableWorld` 缓存；`rfc633` 消除 3 次重复全量 oracle 扫描并顺序抽完 `rng` 后以并发度 4 求值。
- **T4d (`docs/env-flags.md` / `packages/backend/tests/rfc696-ci-wave2-consolidation.test.ts`)**：全部环境变量入文档；20 项 437 断言契约回归套件登记至全部 CI meta/contract 清单。

---

## 4. 生产代码变更清单（仅 3 处且均严格门控）

1. `packages/backend/src/platform/http/routeRegistry.ts`：新增测试用 `captureRouteMetaRegistryForTests` / `restoreRouteMetaRegistryForTests` 快照还原函数（生产零调用）。
2. `packages/backend/src/modules/integration/application/mrTerminalControlWorker.ts`：接入编译期 `AW_E2E_BUILD` + 运行期 `AW_E2E_*` 门控的 `daemonCadence` 节拍辅助（生产二进制恒返回原常数）。
3. `packages/backend/src/modules/digital-employee/application/runtimeService.ts`：接入同门控的 `effectiveE2eRetryBackoffMs`（生产二进制恒返回原常数）。
