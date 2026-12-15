# RFC-704 Proposal: 后 RFC-700 CI 第四波零防护降级冷启消除、全通道调度与深度用例合并

- **Status**: Done (2026-12-15; `6730ff03a` / `17d7e5bc1` / `11edb5186` / `9660e868e` / `df7f83ee0`; Full CI `49434206920`, `ci-timings` `49435824391`, `windows-platform` `49421432224`, `visual-regression-nightly` `49426576196`, `maintenance-soak-nightly` `49426730489`)
- **Date**: 2026-12-14
- **Predecessors**: [RFC-690](../RFC-690-ci-zero-loss-consolidation-and-throughput/proposal.md), [RFC-691](../RFC-691-ci-deep-consolidation-and-isolation-recovery/proposal.md), [RFC-696](../RFC-696-ci-wave2-scheduling-consolidation-and-harness-pooling/proposal.md), [RFC-700](../RFC-700-ci-wave3-scheduling-nightly-and-consolidation/proposal.md)

## 1. 背景与实测瓶颈

RFC-700（Full CI `49198819463` / Standard CI `49202205651`）落地后，经对主干最新托管日志与本地微基准逐项拆解，仍存在十项高 ROI 且 **100% 零防护降级** 的结构性瓶颈（并显式避让并发中的 RFC-698/699 与 RFC-701/702/703 活跃工作树文件）：

### 波次 1（纯调度 / 缓存 / 漏接闭环与生产冷启冗余消除）
1. **T1a · Migration & Core 调度长尾 + Full CI Migration Timings 自动闭环**：`run-backend-shard.ts:783` 未测迁移文件默认按 `10_000ms` 计权（与 `backend-shards.ts:28` `30_000ms` 不一致），`pgBucketCount` 把 2–5 份 `--isolate` 重型 PG 文件串行打包造成 `mig-8` `237.6s` / `mig-2` `197.6s` / `mig-1` `155.2s` 尾部阻塞；`SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES = 4` 形成 145–183s 巨块饿死 PG 槽位；`ci-work.yml:695` 已生成 `backend-migration-timings.json` 却从未上传，导致 Full CI 长期使用含 `--coverage` 的过时夜间权重。同时 Core 4 分片存在 `40–60s` 偏斜（`SQLITE_APP_CORPUS_CLUSTER_FILES` 未钉片、`SQLITE_INMEMORY` 无语料归簇、Core `isolated` 仅 4 桶、EWMA 下行步变滞后）。
2. **T1b · 生产 + CI 冷启历史冗余消除（单次 Full CI 省 `~1,100–1,600s` CPU）**：
   - `persistenceHead.ts:68-70`：`persistenceCatalogCache()` 在构造期急切调用未记忆化的 `persistencePostgresqlCatalogs()`，每次 SQLite `start`/`doctor` 与每次 PG admission 都白读并 SHA-256 校验 100 份 PG JSON 目录（**1,212ms** 本地 / **~5s** CI），既把 60 份 SQLite matrix 拖慢，也把 `rfc349-target-coverage-linear-grouping` 拖至 `30.3s`；
   - `databaseProviderRuntime.ts:632,790`：每次 `start` 在 `installed >= head.contract.version` 时仍无条件调用 `binding.history?.()` → `persistenceHistory()`（**631ms** 本地 / **~2.5s** CI）；
   - `epoch1/bundle.ts:75-105`：纯 SQLite-only 调用方（`offlineSourceUpgrade.ts:94`、`releaseUpgrade/{source,build}.ts`、`rfc398FrozenSqliteFixture.ts` 及 `epochMigration.ts` 缓存准入校验）无条件跑 `readPostgresqlMigrationHistoryPrefix()`（**1,488.5ms** 本地 / **~5.5–7.5s** CI，占函数 98.6%）；
   - `epochMigration.ts:448,491`：`auto` 子进程无视 `AW_TEST_FIXTURE_CACHE_DIR` 每次 `:memory:` 重放 262 步 SQLite 迁移（**885ms** 本地 / **~3.5–4.5s** CI）；`autoUpgradeSessionLock.ts` / `epochMigrationAuto.ts` 1–2s 轮询拖慢 `rfc398-auto-upgrade-resume-*`（6 份 692s）。
3. **T1c · `windows-platform.yml` 未启共享池 + `frontend-contract` 单通道退化**：`windows-platform.yml:993` 跑 128 份后端测试未传 `--shared-pool`（115/128 = 89.8% 已在 Core AST 校验共享池内）；`run-backend-frontend-contract-tests.ts:359` 只认 `SHARED_BATCH_POOL_FILES`，把 `timings` 档 13 份已校验池文件（含 5 份 `census.ts` 文件）塞进 `--isolate` 导致 36 文件耗时 `113s`。
4. **T1d · Playwright 跨 Project 分层破坏 Worker 共享夹具**：`playwright.ci.config.ts:70-78` + `e2e-shards.ts:55` 按时长把每片切为 4 个 `chromium-tier-0..3` project，Playwright 不跨 project 复用 `{ scope: 'worker' }` 夹具，导致 macOS `OS_CORE` 拆散 `sharedBasicTest`、Windows 上 `commit-push` (`tier-3`) 与 `commit-push-rejection` (`tier-1`) 永不共享 `sharedCommitTest`。
5. **T1e · Lint / Build / Nightly 缓存补齐**：Full CI `Lint` Lane 4 在 `tsgo` 后空转 70s（把 `lint:promises`/`depcheck` 移至 Lane 4）；`build-binary.ts` 通过隔离临时 `cwd` 子进程并行编译 `agent-workflow-e2e` 与 `agent-workflow`；Core 分片挂载已有 `AW_BACKEND_CLI_BINARY` 缓存；`maintenance-soak-nightly` 缓存 `zstd` `perf-seed` SQLite 语料（`22m → ~8–9m`）；`backend-macos-nightly` 补齐三件套缓存；`visual-regression-nightly` 保留无条件 `playwright install-deps chromium` 以保持 0.2% 像素级字体基线一致并开启 `--workers=2`。

### 波次 2（Core 守卫/黄金/隔离收编 + Frontend `dom-isolated` 减半 + E2E 共享夹具扩容）
6. **T2a · 后端边界守卫合入 `census.ts` + `backendBatchPurityAnalyzer.ts` 单遍 `FilePurityFacts`**：13 份 S15 `*-application-boundary.test.ts`（`104.7s`）每文件重解析 3,722 份 `src/` 4 遍、`rfc662`（`19.1s`）、`tableOwnership.ts`（加速 `rfc656` 及所有表属测试且不触碰并发中的 `rfc656` 测试文件）、`rfc678`（`20.9s`）、`directReads.ts`（`24.6s`）及 Top 手写遍历守卫迁入 `census.ts`；`backendBatchPurityAnalyzer.ts` 单遍提取池无关 `FilePurityFacts` + 补 4 个 `SHARED_POOL_CACHES` + `src/` 预过滤，将 `rfc629-ci-optimization-invariants` 从 `50.2s` 压至 `~12–15s`。
7. **T2b · 12 份 S15 黄金助手 `dump()` 优化 + Core 低摩擦隔离收回 + CLI 二进制接入**：12 份 S15 黄金助手（`128.3s`）每次 `call()` 前后扫 255 张表 `SELECT *`（347,310 次），改用 `total_changes()` 短路 + 分块 `UNION ALL EXISTS` 定位非空表保持逐比特黄金 SHA 等价；`rfc690` `backendTestUnits` 缩至目标目录验证缓存（`28s → ~2s`）；`rfc376-report` 缓存同 SHA `HEAD`（`25s → ~13s`）；Core 分片接入 `AW_BACKEND_CLI_BINARY` 加速 `daemon-start` / `cli` / `rfc395-boot-drift-guidance`；收回 ~28 份低摩擦 Core 隔离文件（含 `rfc396-mr-bridge` `36.3s`、`tasks.test.ts` `12.2s`、`single-nonroot-member-workspace` `19.3s`、3 份 `useScopedSpy`、3 份 `useScopedEnv`、纯 git `child_process`）。
8. **T2c · Frontend `dom-isolated` 减半（`84 → ~43`）+ 分片权重修正 + 纯 Node 剥离**：修复 `weightedShardLogic.ts` 漏计 `dom-isolated` 建壳开销；新增 `useWebSocket.ts:resetWebSocketPoolForTest()` 与 `MindmapCanvas.tsx` 零生产开销的 `MindmapCanvasOverrideContext`（保持 4-project Vitest 拓扑不变），配合 `renderWithMemoryRouter` 将 4 份零 `vi.mock` 单例 + 16 份 `@tanstack/react-router`（避让并发 `rfc396-graph-workspace`）+ 3 份 `__root+router` + 3 份 `useWebSocket` + 3 份 `RuntimeList+api` + 3 份 `useTaskSync+api` + 9 份 `MindmapCanvas` 共 ~41 份安全迁入 `dom-shared`；另迁 ~20 份纯 `.test.ts` 至 `source-guards`。
9. **T2d · Playwright E2E 慢 Spec 瘦身 + 零冲突共享 Worker Fixture 扩容**：优化 `repo-group-launch`、`main`、`focus-ring-clip`（`.sidebar` 仅桌面与 `@720` 首路由各审 1 次并等 `/api/*` 落定消除抖动）、`a11y`、`task-lifecycle-states`、`commit-push-rejection`；直接收编 3 份进现有夹具（`nav-redesign`、`rfc630-observability`、`rfc319-worktree-and-commit`）并新增 3 套零协议冲突的共享夹具（`sharedWorkflowMatrixTest` 3 份、`sharedDevelopmentTest` 4 份、`sharedWorkflowAclTest` 2 份；另评估 `sharedRuntimeScenarioTest` 4 份 `OS_CORE` 在不改 stub 协议的前提下成对复用）。

### 波次 3（Migration PG 深度提速 + Core 剩余超级单文件算法优化）
10. **T3a · Migration PG Harness 深度提速**：Q3 改用每 worker 池化 `truncate` PG 库 + `aw_tpl_e1_*` 模板源库 + PG 并发 `2 → 4`（`413.5s → ~145–180s`）；`postgresqlSourceReader.ts` 单条序号索引 `UNION ALL` `identityHighWater` + 复用 `fingerprint.postgresqlMajor`；为 7 份 V2V3（`245.7s`）+ 2 份 `PG_ISO`（`147.4s`）head-only 套件补全 `{ initialSourceVersion: 'head' }` 启用既有 `truncate` 复用，并合并 `computePgDdlFingerprint` 为单条 CTE；`rfc602-code-history-index-upgrade`（`64s`）接 `installFixture` + `truncate`；收回经逐一验证纯净的 `PG_ISO` 文件（6 份 `v3-switch-*` `182.1s`、`rfc395-v3-template-and-truncate-parity`、`rfc395-boot-rule-coverage` 与 4 份纯单测 → `PURE_SQLITE`、5 份零 `DROP SCHEMA` 近净 `EACH`）；并行化 `rfc395-production-source-manifest`（5 个独立 scratch 库用例）与 `rfc625-source-manifest-native`（`cold` + `uncached`）。
11. **T3b · Core 超级单文件算法提速**：`transactionEffects.ts` Phase 3 自顶向下 621 `scopes` 可达遍历（含具名方法与上下文匿名箭头函数双索引，零漏报）+ Phase 1/2/5 经全工作区类型/泛型/映射类型依赖闭包（`propSigNamesReachableFromTypes` + fail-open 通配符保护）与动态 `child_process.d.ts` 提取保护的零误漏预过滤（`rfc629-shared-program-guards` `71.8s / 6.5 GB → ~38–42s / ~2.2 GB`）；`statisticsOracle.ts` 在 `immutableWorld: true` 下为预言机侧 `env.oracle` `sources.calls` 加读穿缓存（被测 `env.projected` 100% 走真实 SQLite，`rfc633-statistics-oracle-summary` `60.7s → ~30–35s`）。

## 2. 目标与非目标

### 目标（防护 100% 不降级 + 与并发 RFC 零冲突）
- **零断言删减、零场景/版本/引擎跳过、零安全/完整性校验放松、零用户可见语义变化**。
- **生产代码仅限 9 处最小、RFC-294 对齐、零 `module-singleton-exceptions.json` 变动的纯性能/测试支撑改进**：
  1. `packages/backend/src/bootstrap/persistenceHead.ts`（bootstrap 只读纯记忆化 + 惰性 PG loader，零 FS 写、零 mutator 导出）；
  2. `packages/backend/src/platform/persistence/databaseProviderRuntime.ts`（`installed >= head.contract.version` 时跳过冗余 `binding.history?.()`，保留 `admitHistory` 全校验）；
  3. `packages/backend/src/platform/persistence/migration/epoch1/bundle.ts` + `offlineSourceUpgrade.ts`（保留 345 文件 SHA-256 校验，在现有 `histories` Map 内支持 `{ includePostgresql: false }` 惰性加载 PG 历史，零新模块单例）；
  4. `packages/backend/src/bootstrap/epochMigration.ts` + `epochMigrationAuto.ts` + `packages/backend/src/modules/system-operations/infrastructure/local/autoUpgradeSessionLock.ts`（仅当 `options.env` 含绝对路径 `AW_TEST_FIXTURE_CACHE_DIR` 且通过 345 文件完整性校验时启用 `bun:jsc` + SHA-256 校验 SQLite manifest 磁盘缓存；锁轮询 `1000–2000ms → 200ms`）；
  5. `packages/backend/src/platform/persistence/migration/postgresqlSourceReader.ts`（`identityHighWater` 单条 `UNION ALL` 批查序列 + 复用 `fingerprint.postgresqlMajor`）；
  6. `packages/frontend/src/hooks/useWebSocket.ts`（导出测试清理钩子 `resetWebSocketPoolForTest()`，并通过 `Symbol.for('agent-workflow.vitest.moduleResets')` 惰性登记，生产零调用）；
  7. `packages/frontend/src/hooks/usePresence.ts`（在 Vitest 测试期通过 `Symbol.for('agent-workflow.vitest.moduleResets')` 惰性登记既有 `resetPresence()`，避免 `setup.ts` 静态导入破坏 hoisted `vi.mock`，生产零开销）；
  8. `packages/frontend/src/stores/auth.ts`（在 Vitest 测试期通过 `Symbol.for('agent-workflow.vitest.moduleResets')` 惰性登记既有 `setGatewayReloadForTest()` 重置，生产零开销）；
  9. `packages/frontend/src/components/clarify/mindmap/MindmapCanvas.tsx`（新增默认 `null` 的只读测试覆盖 Context `MindmapCanvasOverrideContext`，生产零开销、行为零变化）。
- **显式避让并发 RFC-698/699 与 RFC-701/702/703 活跃工作树文件**：不触碰 `docs/audit-backlog.md`、`architecture/module-singleton-exceptions.json`、`e2e/rfc396-graph-care-repair.spec.ts`、`e2e/helpers/rfc396GraphDevelopment.ts`、`mrCare.ts`、`verification.ts`、`daemonCadence.ts`、`GraphDesignWorkspace.tsx`、`mode-basic.ts`、`mode-graph-development.ts`、`packages/frontend/tests/tab-callsite-contract.test.ts`、`packages/frontend/tests/rfc396-graph-workspace.test.tsx`、`packages/frontend/tests/review-multidoc-view.test.tsx`、`packages/backend/tests/rfc656-table-owner-corrections-boundary.test.ts`、`packages/backend/tests/rfc396-current-evidence-git.test.ts`、`daemonSession.ts`、`daemonApplication.ts`、`persistenceSchema.ts` 及任何 RFC-701/702/703 未追踪/修改文件。

### 非目标
- 不删减 `OS_CORE_E2E_SPECS`（维持 23 份）、不触碰 `mode-intent.ts`/`mode-workgroup-matrix.ts` 协议、不把 24 份含重启/强杀/OIDC/全局配置的 E2E 塞进共享夹具、不放松 `rfc653` 事务门任何计数下限（`621/228/89/25`）、不把 `rfc395-v3-switch-crash-matrix`/`rfc395-v3-hosted-job`/`DROP SCHEMA` 测试塞入 PG 批跑池、不把 2 份前端 harness 自测移出 `dom-isolated`、不新增第 5 个 Vitest project、不启用 Windows Bun 下载缓存（保留 `root-test-entrypoint` 既有契约）、不削弱 `evidence-soak-nightly` 或 `maintenance-soak-nightly` 浸泡窗口。

## 3. 能力影响清单

本 RFC **不收缩或关闭任何产品能力或 CI 质量防护能力**：
- `SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES` 从 `4` 调至 `2`（同步更新 `rfc691:275` 与 `rfc700:212`），仅优化同分片调度粒度，用例与断言 100% 不变。
- `domIsolatedFiles.length` 防空表下限由 `>= 70` 同步调整至 `>= 30`（同步 `rfc624`、`rfc629`、`rfc691:558`、`rfc700` 四处契约），保持 4-project Vitest 结构不变，且每份迁入 `dom-shared` 的文件均受 `rfc629` `analyzeFrontendDomSharedPurity` AST 强制校验。
- `MIGRATION_PG_V2_V3_BATCH_POOL_FILES` 收编 6 份纯无副作用 `v3-switch-*` 文件与 `rfc395-v3-template-and-truncate-parity`（同步收窄 `MIGRATION_PG_V2_V3_EXCLUDED_FILENAME_RE` 仅保留 `crash-matrix|pre-seq` 并更新 `rfc700:640-647,695-705`），严禁 `Bun.spawn` / `new SQL` / `process.env` 写操作。
- Playwright `OS_CORE` 通过显式选项 `{ coalesceSingleProject: true }` 收敛为单 project 避免跨 project 销毁 worker 夹具（保留 4 参 `partitionShardFilesIntoDurationTiers` 默认多档行为兼容 `rfc635:115-168`），23 份 `OS_CORE` 与 142 份 Linux `pr-full` 全量执行零删减。

## 4. 验收标准

1. 全套静态门通过：`typecheck`、`lint`、`lint:repo-ui`、`lint:promises`、`format:check`、`depcheck`、`sync:backend-pool -- --tracked-only --check`。
2. 全套新增 `rfc704-ci-wave4-consolidation.test.ts` 与既有契约测试（`rfc700`、`rfc696`、`rfc691`、`rfc690`、`rfc653`、`rfc635`、`rfc634`、`rfc632`、`rfc631`、`rfc629`、`rfc629-shared-program-guards`、`rfc627`、`rfc624`、`rfc549`、`rfc546`、`rfc398-*`、`rfc359-w5-t19f`、`rfc349-*`、`rfc319-ci-topology`、`ci-backend-timing-refresh`）及 SQLite / Docker PG17 / Frontend Vitest / Playwright 本地集中验证全量通过。
3. 独立只读功能设计门 v2 与功能实现门均 PASS。
4. `origin/main` 托管 Full CI、`windows-platform` 与 `ci-timings` 全绿，落档 `acceptance.md` 并回填刷新后的 timings 基线后转 `Done`。
