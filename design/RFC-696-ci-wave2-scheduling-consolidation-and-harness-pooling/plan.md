# RFC-696 Plan (v2): 执行步骤与验收清单

> 严格执行硬规则 #1：先通过独立只读功能设计门 v2，再一次性完成 Track 1–4 全部实现、接线与测试用例编写，随后集中执行本地 + PG17 + 编译二进制 + Playwright + Vitest 验证与独立只读功能实现门。

## Phase 0：调研、落档与功能设计门

- [x] 完成 Backend/Migration 与 E2E/Frontend 全锁与热点只读调研。
- [x] 落档 `proposal.md`、`design.md`、`plan.md`，按功能设计门 v1 全部 9B / 7H / 3M 修订为 v2，登记 `design/plan.md` 与 `STATE.md`。
- [x] 通过独立只读功能设计门 v2 复核（只审功能，禁审安全）。

## Phase 1：一次性全量开发与测试编写（Track 1–4）

### Track 1（Wave 1）：调度、缓存、系统性隔离与前端 Timings
- [x] **T1a**：`eachProvider.ts` 在 `useSharedBatchPg` 签出路径经 `loadPostgresqlHarnessModules()` 重建全新 Drizzle 客户端与 `DatabaseHandleContext`（浅拷贝不改 `readonly`、保留 `snapshot`/`recordingRuntime` 与 `rfc359-w39` 兼容）。
- [x] **T1b**：`run-backend-shard.ts` 将 `pgIsolated` 切为细粒度工作窃取桶（保持 `maxPg === pgWorkers` 与槽位数不变），更新 `rfc635` 对应单测。
- [x] **T1c**：`run-backend-shard.ts` 在 16 GiB 上以 `{ exclusive: false }` 拆分 `MEMORY_HEAVY_BACKEND_TEST_FILES`（7 GiB 保持独占、`workers === 1` 不拆），更新 `rfc635-memory-heavy-units-on-small-runners`；`transactionEffects.ts` 仅对 `directTarget` 加单次扫描内缓存并倒置 `L1009-1037` 惰性 `isCallableParameter`；`rfc629-shared-program-guards.test.ts` 合并两个负控虚拟程序。
- [x] **T1d**：`rfc395SourceManifestFixture.ts` 新增带绝对路径 `ambientCacheRoot` 键与 `deepFreeze` 的进程内缓存，去掉 `rfc395V1Harness.ts` 冗余 `options.build`；`ci-work.yml` / `backend-full-nightly.yml` 隐藏 CLI 编译耗时并在 `test-backend-postgresql` 接入 `-pggate-` SQLite 模板 / mock opencode / CLI 缓存（零 `v3-history-catalogs-v1-`）。
- [x] **T1e**：新增 `timingReporter.ts` 与 `refresh-frontend-timings.ts`，接入 `vitest.config.ts`、`classify-ci-changes.ts`（独立 `isFrontendTimingsOnlyPath` 防误触 Cross-OS E2E + 登记 `STANDARD_ONLY_FRONTEND_CI_SCRIPTS` 更新 `rfc634`）、`ci-work.yml`、`ci-timings.yml`（后端/E2E 计数分支 + `frontend-only-ci` + 正交 `has_frontend_timings`）、`rfc627`、`rfc632`；生成初始 `.github/frontend-test-timings.json`；手术式 `try/finally` fake timers 改造 `workgroup-studio-panel.test.tsx` 与 `workgroups-pages.test.tsx`（推进后先恢复真实定时器再 `waitForPut`/`findBy*`）。

### Track 2（Wave 2）：Migration 共享 PG 批跑 + `release-upgrade-matrix` + Core 二次收回
- [x] **T2a**：新建 `minDefaultTimeout.ts`（`ensureMinDefaultTimeout`，保留原始 `setDefaultTimeout` 禁令）；修复 `rfc395FixturePostgresql` / `rfc395V3Harness` / `rfc395FixtureGeneration` 的 `AW_TEST_PG_SHARED_BATCH_PREFIX` 数据库命名与 `protocol//user@host?search` 缓存键；提升 `rfc395R2Harness` `artifacts` 与 `rfc395V3Harness` `convBaseline`/空闲目标库池至模块级；为 `ShardExecutionUnit` 增加 `timeoutMs` 并在全部 3 处 `buildBunTestCommand` 接线；在 `backendBatchPurityAnalyzer.ts` / `sync:backend-pool` / `backend-shared-pool.ts`（可选新字段保 `rfc690:186` 兼容）新增 `MIGRATION_PG_V2_V3_BATCH_POOL_FILES` 并于 `run-backend-shard.ts` 启用 `shared-pg-migration-v2v3-*`（`--timeout=120000` + prefix 清库）。
- [x] **T2b**：`releaseUpgrade/negative.ts:38` 只读打开 `sourcePath`、`build.ts` 同步拷贝避 WAL 竞态、`matrix.ts` 并行执行负控与 `buildExpectedCurrent`；在 `build.ts` 复用 `AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR` 缓存 epoch-1 空 schema 模板（含精确 `migrationSql` 原文与单文件 `DELETE` 模式落盘）与 epoch-2 `installNative` 模板（精确维持 `new Database(` 计数 === 7）。
- [x] **T2c**：新建 fail-closed `scopedSpy.ts`（收回 32 份）与 `scopedRouteRegistry.ts` + `routeRegistry.ts` 快照还原钩子（收回 21 份）；将 `rfc395-session-table-binding.test.ts:48-66` 迁至 `describeEachProvider` 并将 `schemaFixture.ts` 改为 `PRAGMA query_only = ON` 冻结只读单例（收回 13 份，更新 `rfc629` 24→22）；加固 `gitHttpRemote.ts`（`AW_TEST_SHARED_GIT_HTTP_BATCH=1` + `srv.unref()` + `clearAllGitHttpBasicAuth`）并新增明确白名单的 `SQLITE_GIT_HTTP_BATCH_POOL_FILES` 独立小批跑池（保持 5 路 `partitionBackendCoreChannels` 兼容 `rfc631`）；运行 `bun run sync:backend-pool`。

### Track 3（Wave 2 #8）：E2E `OS_CORE` 与 Linux 重型 Spec 加速
- [x] **T3a**：`mrTerminalControlWorker.ts` 接入 `effectiveE2eLeaseMs` / `effectiveObserverPollIntervalMs` / `effectiveE2eRetryBackoffMs`，`digital-employee/application/runtimeService.ts` 接入 `effectiveE2eRetryBackoffMs`；`webhook-mr-runtime-races.spec.ts` 传入 E2E 节拍环境变量消除 30–35s 租约空等。
- [x] **T3b**：4 份 `rfc294-webhook-runtime-failures*` / `runtime-scenario-matrix*` `.spec.ts` 将 `timeout`/`cancel` 前置队首并发并合理收紧超时常数（Linux `3_000/3_200`、macOS `4_000/3_500`、Windows `7_500/8_500`）；`rfc396-graph-care-repair` / `rfc396GraphDevelopment` / `rfc310-digital-employee-journey` / `rfc294-human-gate-restart-review` 收紧轮询与退避节拍。
- [x] **T3c**：`rfc630Observability.ts` 收紧 `HOLD_MS=2_000` / `preReviewMs*1.6+600` / 100ms 轮询 + `aspects` 窄屏 2 标签页并发；拆分 `workflow-matrix.spec.ts`（同步更新 `execution-capability-coverage.ts` 锚点）与 `rfc319-workflow-list-and-acl.spec.ts` 各为 2 份并预填 `.github/e2e-test-timings.json`；`clarify.spec.ts` 与 `intent-builder-workflow.spec.ts` 启用 `mode: 'parallel'`；扩迁 3 份至 `sharedBasicTest`（`rfc244-task-operations`、`rfc250-interaction-integrity-surfaces`、`identity-access` 默认块，唯一化名称并 `try/finally` 清理，83→88；保持 `a11y.spec.ts` 独立隔离）。

### Track 4（Wave 3）：PG Gate + Frontend `dom-isolated`/`setup.ts` + Core 热点 + 守卫
- [x] **T4a**：`run-postgresql-gate.ts` 对 7 份纯 `describeEachProvider` 轻型 PG-only 文件启用 `AW_TEST_PG_SHARED_BATCH=1` 批跑 + prefix 清库 + 失败自动逐文件复跑归因（保持 3 份直接 `DROP SCHEMA` 文件独立及 `options.runFile` 兼容回退）。
- [x] **T4b**：`packages/frontend/tests/setup.ts` 以 `isFreshWorker` 跳过新 VM 冗余顶层 `restoreWorkerBaseline()` 与 `afterAll` 冗余 `releaseReactPointerState()`（保留 `dom-shared` 文件间无条件重置与 `afterEach` detached-root 保护）；迁精确 25 份文件（6 WS + 19 `api/client` `vi.spyOn`，含 `rfc152-batch-import-ws-path.test.tsx` 双改造与 `plantuml-proxy-render.test.ts`）至 `dom-shared`（129→104，严守 `>= 100`）。
- [x] **T4c**：`rfc630-observation-performance.test.ts` 合并 `seedFixture` 为单笔事务并严格传递 `tx`；`rfc633-statistics-oracle-summary.test.ts` 消除 3 处重复全量 oracle 扫描、按需启用 `immutableWorld: true` 缓存 `versions()`、顺序抽完 `rng` 后再 `concurrency = 4` 并发求值。
- [x] **T4d**：更新 `docs/env-flags.md`；新建 `packages/backend/tests/rfc696-ci-wave2-consolidation.test.ts` 并登记至全部 3 张契约清单；执行 `bun run sync:backend-pool` 与 Prettier 格式化。

## Phase 2：集中验证、功能实现门、托管 CI 与收口

- [x] 静态全门（`typecheck`、`lint`、`lint:repo-ui`、`lint:promises`、`format:check`、`depcheck`、`sync:backend-pool -- --check`）。
- [x] 本地 SQLite + Docker PG17 + 编译二进制 + Playwright + Frontend Vitest 全量集中验证。
- [x] 通过独立只读功能实现门（只审功能，禁审安全）。
- [x] 显式路径提交上 `main`、核验 `Co-Authored-By`、追踪托管 Full CI 全绿（`48956060402`）及 `ci-timings` 自动闭环（`48957377609`）；写 `acceptance.md`、更新 `STATE.md` / `design/plan.md` 为 `Done`。
