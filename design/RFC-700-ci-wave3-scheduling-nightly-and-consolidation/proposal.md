# RFC-700 Proposal: 后 RFC-696 CI 三波零防护降级调度均衡、Nightly 加速与深度用例合并

- **Status**: Done (2026-12-13; Full CI run `49198819463` / `windows-platform` `49198831089` / `ci-timings` `49200091860`)
- **Date**: 2026-12-13
- **Predecessors**: [RFC-690](../RFC-690-ci-zero-loss-consolidation-and-throughput/proposal.md), [RFC-691](../RFC-691-ci-deep-consolidation-and-isolation-recovery/proposal.md), [RFC-696](../RFC-696-ci-wave2-scheduling-consolidation-and-harness-pooling/proposal.md)

## 1. 背景与实测瓶颈

RFC-696 将主线 Full CI 墙钟压降至 **`9m14s`**（Run `48956060402`），但逐片拆解最新主线 Full CI 与昨晚 `22e731e3a` 全套 Nightly 日志后，仍存在十个明确且可零降级落地的结构性瓶颈：

### 波次 1（纯调度 / 缓存 / 基线断层）
1. **P0-1 · Core Shard 2/4 `shared-readonly` 巨型单进程（`325.2s / 9,381 MB RSS`）**：`backend-shards.ts` 将 163 份 `SHARED_CORPUS_CLUSTER_FILES` 全聚合至 Shard 2，而 `run-backend-shard.ts` 从不对 `shared-readonly` 切块。Core Shard 2 除 1 份 `rfc629-shared-program-guards`（`95.5s / 5.76 GB`）外，剩余 328 文件挤在 1 个 Bun 进程跑了 `325.2s` 且峰值 `9.38 GB`（合计 ~`15.2 GB` 顶满 16 GB runner，诱发 GC/换页抖动；7 GB macOS Shard 2 同样存在 271 文件单进程 `242.3s` 风险）。
2. **P0-2 · Migration 双维（PG / SQLite）偏斜 + 14 份缺失 timings + V2/V3 批块粒度**：`planBackendShards` 仅均衡总时长，忽略 `pgWorkers=3` 独立瓶颈，导致 Migration 8 片 PG 负载从 `613s` 偏斜到 `882.7s`（+270s 跨度，Nightly 16 片跨度 205s）；同时 `.github/backend-test-timings.json` 停留在 RFC-690 前的 `46975377475`，缺失 14 份 Migration 文件（含 `rfc626-release-upgrade-composite-postgresql` ~187s、`rfc395-q3-phase-conversion` ~80s），按默认 10s/30s 塞进 `isolated-pg-5` 最晚派发，直接造就 Shard 5/8 尾部 `221.3s` 长尾（总耗时 `538s` vs 其余 7 片 `341–412s`）。
3. **P0-3 · Nightly E2E 3.1× 字母序偏斜 + Ubuntu 单 worker**：`e2e-full-nightly.yml`（`35m06s`）与 `e2e-webkit-nightly.yml`（`42m20s` / 3.1 runner-hours）仍用 Playwright 原始字母序 `--shard=N/4 --workers=1`，96 份 `@nightly` spec 中 54 份 `rfc319-*` 扎堆第 3/4 区，造成 Shard 3/4 独占 `34m03s`（Chromium）/ `41m38s`（WebKit）。
4. **P0-4 · `Release upgrade nightly` 89 jobs / 5.5 runner-hours 浪费**：`L1 start`（`20m00s`）未复用主 CI 已有的 SQLite 模板 / mock-opencode / CLI / catalog 四件套缓存，且 `concurrency=3` 升序排队把最重 PG 放尾部；`Verify linux-*` 将 82 个 1-tag shard 拆成 82 个独立 Job（其中 60 个 SQLite-only + 14 个 unsupported 全部白起 Postgres 16 容器 + 重复无缓存 `bun install` / `bun build`），`Verify windows-latest`（`21m+`）未缓存 `binaries.ts` 历史构建产物。

### 波次 2（高收益零降级用例合并与测试池扩容）
5. **P1-5 · Migration PG 共享批跑扩容 + V1/Manifest 缓存 + `rfc398` PG 模板**：18–20 份 `rfc626-*`/`rfc395-*` 纯单测因 barrel import 被误判为 PG-transitive；约 29 份零裸连接 `describeEachProvider`（含仅 `setDefaultTimeout`）+ 4 份 `describeR2Providers` + ~15 份 `describeV1Providers` 仍在 `--isolate` 冷启；`rfc625-source-manifest-native`（128.3s）执行 3 次冷 PG 编译；`rfc395-production-source-manifest`（184.1s）在 `readFixtureCacheReferenceCatalogs` 重复读取校验大文件；`rfc398PostgresqlBridge`（2 份 104s）无 PG 模板复用；`rfc398-rfc349-finalize`（77.2s）串行跑 28 例且 8 次冷启 `bun src/main.ts` 未用预编译 CLI。
6. **P1-6 · `release-upgrade-matrix-*-sqlite`（58 份、`2,842.6s`，占 Migration 31%）**：`buildExpectedCurrent` 在磁盘文件上无事务、默认 `PRAGMA synchronous=FULL` 逐条执行最多 266 个迁移（每份 800–1,800 次 fsync）；每份重复做 6 次全库 110 表 `sqliteSnapshot`（4 次冗余）；`readSeed`/`readOracle`/`readApprovedExemptions`/`readRegistry` 未做进程内只读缓存；`oracle.ts` 存在多处 $O(N^2)$ 热循环；`negative.ts` 对 7.5 MB manifest 做 `structuredClone`；`checkApiExpectations` 串行 GET；`cli/stop.ts` 100ms 轮询锁文件；批块目标仅 3。
7. **P1-7 · Playwright E2E Worker 级共享 Fixture 扩容**：剩余 139 份非共享 spec 占 Linux E2E 57% 耗时，集中在 `rfc630Observability`（3 份 85.5s）、`rfc396-graph-development*`（Linux 165s / Win 439s / Mac 336s，且 `notification` 重启节拍回归）、`rfc372`/`rfc490`/`rfc636`、`rfc294-human-gate-restart`（缺 `AW_E2E_OS_CADENCE_MS=150`）、7 份经严格核验无空库/demo 冲突的 `sharedBasicTest` 候选（`rfc232-owner-list` + 6 份 `@nightly`）以及 17 份无空角标冲突的 clarify spec（`sharedClarifyTest`）。

### 波次 3（Core 尾部收编 + 超级单文件提速 + Frontend 共享语料）
8. **P2-8 · Core 剩余 250 份隔离文件（`1,078.7s`）批量收编**：14–16 份仅因 `rfc395V2Harness.ts` barrel import 被 `sourceManifest` 单例牵连；6 份仅被 `setLoggerStdoutWriterForTest`/`configureLogger` 阻断；1 份仅非保留 `process-env-write`；~57–60 份仅调用字面量 `'git'` 子进程（其中 24–26 份加写非保留 env、7 份 `rfc310-*` 加写 `setDefaultTimeout`）可纳入 AST 强约束 `SQLITE_GIT_SUBPROCESS_BATCH_POOL_FILES`。12 份 RFC-681..695 黄金套件与 23 份非 git `Bun.spawn` 保持严格隔离。
9. **P2-9 · Core Top-4 巨型单文件（`218.8s`）**：`rfc629-shared-program-guards`（`83.3s / 5.76 GB`）在 `transactionEffects.ts` 重复调用 `getResolvedSignature`、做 5 遍 AST 遍历且未释放 `frontendProgram`；`rfc629-ci-optimization-invariants`（`37.7s / 3.4 GB`）对全仓做 2× 完整纯度分析与 4× 目录遍历且缺少零误报子串预过滤；`projectionStore.ts` 对 `placeholder` 单元仍 `readExisting` 且逐行执行 3,200 条 Drizzle `UPDATE`（同时拖慢 `rfc630` 49.3s 与 `rfc633` 48.6s）；`statisticsOracle.ts` 在 `immutableWorld: true` 下未缓存 `coverageOf(store, now)`（~1,500–2,250 条冗余 SQL）且 `fakeProcessSources` 每次查询做线性扫描。
10. **P2-10 · Frontend 共享源码语料 + 纯 Node 剥离 + `dom-isolated` 收编**：`ux-source-ratchets`（9.0s）/ `tab-callsite-contract`（6.7s）/ `overlay-ux-inventory`（3.7s）三份占 `source-guards` 73% 耗时，重复解析全量 `src/` 且做多遍 AST 遍历；~40–55 份纯 `.test.ts` 可从 `dom-shared` 剥离至零 jsdom 的 `source-guards`；~18–22 份仅 `vi.mock`（`useActor` / `api/client` / `react-i18next` / `clipboard` / `useScheduledTaskWs`）的 `dom-isolated` 测试（含全前端第 1 慢 `tasks-new-wizard.test.tsx` 11.1s）可改用 `vi.spyOn(api, ...)` / `meQueryOptions` / `fetch` 回归 `dom-shared`。

## 2. 目标与非目标

### 目标（防护 100% 不降级）
- **零断言删减、零场景跳过、零引擎覆面缩减、零生产语义改变**。
- 生产代码仅限三处最小且架构对齐的纯性能改进：
  1. `packages/backend/src/modules/run-observability/infrastructure/projection/projectionStore.ts`（`run-observability` 自身 `infrastructure/projection/` 内部批处理优化，零跨 context 耦合、零语义变化）；
  2. `packages/backend/src/cli/stop.ts`（锁文件释放轮询间隔 `100ms → 25ms`）；
  3. `packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts`（`readFixtureCacheReferenceCatalogs` 接受调用方可选 `memoryCache` 参数的字节全等校验缓存，零模块级单例，仍拒绝同毫秒等长篡改）。
- 显式与并发中的 **RFC-698 / RFC-699 零冲突**：不触碰 `docs/audit-backlog.md`、`architecture/module-singleton-exceptions.json`、`MUTABLE_SINGLETON_HAND_FILES` 或 `rfc629-ci-optimization-invariants.test.ts` 的 22 项单例精确列表。
- 预期收益：主线 Full CI 墙钟 **`9m14s → ~5m00s–5m30s`**；`e2e-full-nightly` **`35m → ~10–12m`**；`e2e-webkit-nightly` **`42m → ~15–17m`**；`release-upgrade-nightly` 算力 **`5.5h → ~1.5h`**。

### 非目标
- 不删减任何 `release-upgrade-matrix` 历史版本或 L2 升级变体、不合并 3 份 `rfc398` PG resume 文件、不缩小 `OS_CORE_E2E_SPECS`（维持 23 份）、不把 12 份 `mock.module` 黄金套件或非 git `Bun.spawn` 套件或有空库/demo 依赖的 E2E 塞进共享池、不缩短 `AW_MOCK_FOLLOWUP_DELAY_MS` 引入竞态、不放宽 `rfc653` 事务门下限或 `rfc630` 缩放/性能断言、不引入 `bun:*` 进 `e2e/`。

## 3. 能力影响清单

本 RFC **不收缩或关闭任何产品能力或 CI 质量防护能力**：
- 唯一主动下调的测试基建数字为 `domIsolatedFiles.length >= 100` 旧防空表下限（同步四处守卫从 `100` 下调至 `70`），因每一份迁入 `dom-shared` 的文件均受 `rfc629-ci-optimization-invariants.test.ts` 对 `analyzeFrontendDomSharedPurity` 的静态 AST 强制校验，迁移仅消除不必要的 `vi.mock` 隔离壳，不放松任何隔离语义。
- `SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES` 从 `3` 调至 `4`（同步 `rfc691-ci-deep-consolidation.test.ts:275,290-291`），仅调整同一分片内纯 SQLite 批跑粒度，用例与断言 100% 不变。
- `release-upgrade-nightly` 将 82 个 1-tag Linux shard 合并为 16 个均衡多 tag shard，仍覆盖全部 82 个 Linux 历史版本（`registry.ts --check` 与 `rfc398-release-registry.test.ts` 精确一一校验），且保持 `stub-opencode` 从固定 `tools-ref` 编译以维持跨版本验证隔离语义；仅 SQLite-only shard 跳过无用的 Postgres 16 容器启动。
- `e2e-full-nightly` 与 `e2e-webkit-nightly` 改用 LPT 加权分片 + Ubuntu `--workers=2`，仍执行全部 229 份 spec（零 `--grep-invert`）并保持 4 分片 route-journal 汇总门禁不变。

## 4. 验收标准

1. 全套静态检查通过：`typecheck`、`lint`、`lint:repo-ui`、`lint:promises`、`format:check`、`depcheck`、`sync:backend-pool -- --check`、`scripts/release-upgrade/registry.ts --check`、`check-design-links`。
2. 全部新增与既有契约测试（含 `rfc700-ci-wave3-consolidation.test.ts` 正负向守卫、`rfc696`、`rfc691`、`rfc690`、`rfc653`、`rfc635`、`rfc634`、`rfc632`、`rfc631`、`rfc629`、`rfc629-shared-program-guards`、`rfc627`、`rfc625`、`rfc624`、`rfc398-*`、`rfc359-w5-t19f`、`rfc349-*`、`rfc319-ci-topology`、`release-upgrade-matrix-guards`、`release-upgrade.test.ts`）在本地集中验证（SQLite + Docker PG17 + Playwright + Frontend Vitest）全量通过。
3. 独立只读功能实现门复核 PASS。
4. `origin/main` 托管 Full CI、Windows Platform 与 CI Timings 全绿，记录实测对比至 `acceptance.md` 并刷新 timings 基线后转 `Done`。
