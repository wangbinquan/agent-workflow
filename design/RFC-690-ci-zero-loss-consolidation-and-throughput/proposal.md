# RFC-690：CI 零降级用例合并与全链路吞吐优化（三波 10 项全量交付）

- **状态**：In Progress
- **日期**：2026-12-10
- **承接**：RFC-627 / RFC-629 / RFC-631 / RFC-632 / RFC-634 / RFC-635（CI 分层分片、共享批跑池、夹具缓存与 LPT 调度）
- **核心原则**：**防护 100% 不下降**——不删减任何功能断言、边界规则、负控用例、跨引擎（SQLite + PostgreSQL）对拍、发布版本矩阵覆盖或端到端重启/崩溃验证；全部提速来自消除错误升档、消除重复进程冷启与重复重型夹具重建、以及共享无冲突运行环境。

---

## 1. 背景与量化基线（2026-12-10 主干实测）

基于当前主干（HEAD `cbe93b449`）与三份基线（`.github/backend-core-test-timings.json`、`.github/backend-test-timings.json`、`.github/e2e-test-timings.json`）及近期 80 次提交实测，CI 存在十处高杠杆、零防护损失的冗余瓶颈：

| 波次 | 编号 | 瓶颈现状 | 实测成本 | 根因 |
| --- | --- | --- | --- | --- |
| Wave 1 | **P0-1** | `MIGRATION_TIER_PATTERNS` 以 `/^packages\/backend\/tests\/rfc395-/` 泛匹配全部 `rfc395-*` | 近 80 次提交 22 次 `mode=full` 中 13 次（~59%）仅触及非迁移运行期 `rfc395-*` 或其关联代码；**73 份**纯 epoch-2 运行期/单测被错归 `migration` | 泛正则把普通 `rfc395-a2..a7` / `o1..o3` / `wave2-*` 运行期单测归入迁移档 |
| Wave 1 | **P0-7a** | `scripts/ci/run-system-mocks-tests.ts` 在 4 核 4 路并行 `lint` 作业内再拉起 3 个 `bun test --isolate` 进程 | `lint` 内 `test:system-mocks` 从 ~25s 退化至 ~57s | 22 份单测零 `mock.module`，却做 22× `--isolate` VM 冷启且按 `i % 3` 盲拆争抢 CPU |
| Wave 1 | **P0-7b** | `test-backend-postgresql` 对 17 份门禁文件全部跑双引擎 | 同一次 CI 运行中 `test-backend`（SQLite）与 `test-backend-postgresql` 重复执行 15 份非同进程对拍文件的 SQLite 侧 | 仅 2 份（`rfc359-w5-composition-root-route-surface`、`rfc311-perf-guards`）在同进程内做 SQLite vs PG 对比；其余 15 份中 14 份 SQLite 已由同次 `test-backend` 覆盖、1 份为纯 PG 套件 |
| Wave 1 | **P0-7c** | `scripts/ci/backend-shared-pool.ts` 手工维护漂移；RFC-636..689 新增 57 份单测全落入 `ISOLATED + usesPg=true` + 10s 缺省权重 | Core `isolated` 790 份（2,780.4s，占 Core 57.4%）；17 份纯只读 `backendUnits` 守卫仍在 `ISOLATED` | 缺少确定性 AST 同步脚本；纯 AST 解析规则深埋于 `rfc629-ci-optimization-invariants.test.ts` |
| Wave 1 | **P0-6** | 每次代码推送需申请 3 台 macOS runner（`build-binary-macos` + `e2e-macos` 2 分片），排队叠加上传下载产物 | 托管 macOS runner 经常排队 15–30 分钟甚至触发作业超时 | macOS 仅跑 23 份 `os-core` 规格，拆成 3 台 runner 排队与产物传输成本高于单机串行 |
| Wave 2 | **P0-2** | 15 份 `rfc626-release-upgrade-*-{postgresql,sqlite}.test.ts` 各自独立建 `v0.19.2` 库、自动升级、验签、启停 daemon | **864.1s**（7 份 PG 631.6s + 8 份 SQLite 232.2s） | 8 份叠加种子行键/内容/worktree **0 冲突**，操作前缀完全互斥，却重复建库与启停 15 次 |
| Wave 2 | **P0-3** | Core 中 365 份纯静态 AST/遍历守卫消耗 **720.1s**（含 115 份手工 `readdirSync + ts.createSourceFile` = 256.2s、38 份未聚合的 `backendUnits` = 289.6s） | ~450–720s Core 算力浪费 | `importEdges()` 未记忆化；`census.ts` 未提供 `backendTestUnits`/`cachedSourceUnit`/`repoTsFiles` 进程内缓存；大量纯只读守卫未入共享语料簇 |
| Wave 2 | **P0-4** | `rfc633-statistics-oracle-{summary,lists,limits,rules}.test.ts` 在不可变 `WORLD` 上重复调用 `oracleOf(db, WORLD)` 17 次/引擎（共 34 次） | **103s Core / 276.3s Full** | `describeEachProvider` 强制每个 `test` 之间 `beforeEach` 重置 DB，导致 15 条纯只读 `WORLD` 用例反复重建与投影同一世界 |
| Wave 2 | **P0-5** | 68+ 份默认 `basic` stub、无重启、无 `extraEnv`/`configOverrides` 的 E2E 规格各自在 `beforeAll` 启动独立编译 daemon | **1,050s Linux / 1,235s macOS / 1,264s Windows**（单次 daemon 启动在 macOS/Windows 高达 15–25s） | 缺少 Playwright worker 级共享默认 `basic` daemon 夹具 |
| Wave 3 | **P1-8** | 66 份 `release-upgrade-matrix-*.test.ts` 占 Migration **3,377.4s（27.6%）** | 58 份 SQLite 2,843s + 7 份 PG 533s | ① `RELEASE_SQLITE_TEMPLATE_KIND` 仅存 job 本地临时目录，跨 run 命中率 0%；② 198 次冷启 `bun run packages/backend/src/main.ts` 重复编译 TS；③ 58 份纯 SQLite 矩阵逐文件 `--isolate` 冷载入全量后端模块 |
| Wave 3 | **P1-9** | `backend-full-nightly.yml`（`tier=all`）将 800 份已通过 AST 纯度校验的双引擎核心单测（171 `InMemory` + 629 `App`）退回 `--isolate` | **3,644.7s**（800× Bun 进程冷启 + 800× `CREATE/DROP DATABASE`）；Nightly 需 20 分片 | `allowFullSqliteCoreBatches` 在有 PG URL 时一刀切禁用批跑，而 `eachProvider.ts` 已有 `resetToSnapshot()` 脏表快复位 |
| Wave 3 | **P1-10** | `rfc395-production-source-manifest.test.ts`（184.1s 单文件天花板）、11 份 `rfc395-q3-phase-*`（1,109.6s）、21+ 份 `rfc398-auto-upgrade-resume-*`（1,109.4s） | **2,403s** Migration 算力 + 单分片长尾瓶颈 | ① `production-source-manifest` 漏配 `initialSourceVersion` 模板复用且反复 `JSON.parse` 37 MiB 目录；② `q3-phase` 每文件 4 次重复造只读源库且串行执行；③ `rfc398` 触发 ~258 次冷启 `bun run main.ts`（父子进程双重 TS 转译） |

---

## 2. 方案总览（三波 10 项）

- **第一波（Wave 1：纯配置/编排与共享池治理）**：
  1. **P0-1**：在 `scripts/ci/backend-shards.ts` 新增精确固化的 `CORE_RFC395_RUNTIME_FILES`（精确 **73 份**纯 epoch-2 运行期/单测 `rfc395-*`，明确排除 `rfc395-af1-hosted-installation.test.ts`、`rfc395-harness-stable-seed-reset.test.ts`、`rfc395-r2-target-history.test.ts`、`rfc395-v2-generic-fixtures.test.ts` 及全部 175 份迁移/PG-only 文件），`migration` 476 → 403 ≥ 300，`CORE_MIGRATION_SMOKE` 精确 3 份锁不动。
  2. **P0-7**：
     - 修复 `scripts/ci/run-system-mocks-tests.ts`：2 路车道（Lane 0 隔离跑 `dev-auth` + `dev-startup`，Lane 1 非隔离 `--randomize` 跑其余 20 份无状态单测），消除 20× `--isolate` VM 重启与 4 核 CPU 争抢；
     - 优化 `scripts/ci/run-postgresql-gate.ts`：保留 2 份同进程双引擎对拍文件（`rfc359-w5-composition-root-route-surface`、`rfc311-perf-guards`）双跑，其余 15 份注入 `AW_TEST_PROVIDERS=postgresql` 跳过重复 SQLite；
     - 抽出 `packages/backend/tests/helpers/backendBatchPurityAnalyzer.ts`（非测试模块，零违反 `IMPORTED_BACKEND_TEST_FILES`），新增 `scripts/sync-backend-shared-pool.ts`（及 `package.json` `sync:backend-pool`），全量刷新扩容 `scripts/ci/backend-shared-pool.ts`（含 `SQLITE_APP_CORPUS_CLUSTER_FILES`）。
  3. **P0-6**：合并 `build-binary-macos` 与 `e2e-macos` 为单一 `e2e-macos` 作业（1 分片、无前置 `needs`、独立前置步骤复用 `frontend-dist-cache`/`mocks-cache`/`e2e-daemon-cache` 执行单次 `build:binary:e2e` 与隔离 `PATH` 生产 smoke，并通过 `scripts/run-e2e-shard.sh` 运行完整 23 份 `os-core`，保持 Linux `e2e` / `e2e-windows` 的 `&e2e-steps` 与 `rfc319-ci-topology` 零改动）；同步保留 `workflow-source.ts`、`refresh-e2e-timings.ts`、`ci-timings.yml` 历史拓扑兼容。

- **第二波（Wave 2：零降级用例合并与共享夹具）**：
  4. **P0-2**：按 `rfc626.ts:1057-1070` 真实执行链路将 15 份 `rfc626-release-upgrade-*-{postgresql,sqlite}.test.ts` 合并为 2 份复合文件（`composite-sqlite` 全 8 场景含 `code-history` 与 `set-aside`、`composite-postgresql` 全 7 场景含 `set-aside` 不含 SQLite 专属 `code-history`），共享一次 `v0.19.2` 构库 + 分阶段 FK 校验 + `automaticUpgradeDirect` + 联合 oracle 校验 + daemon 启停 + 有序执行全部业务操作；更新 `rfc626-release-upgrade-fixtures.test.ts` 强锁全部 15 组 `(scenario, provider)` 覆盖与负控。
  5. **P0-3**：在 `packages/backend/tests/architecture/census.ts` 为 `importEdges()` 增加 `WeakMap` 记忆化，新增规范仓根进程内缓存 `cachedSourceUnit()`、`backendTestUnits()`、`repoTsFiles()`（仅将文件枚举器 `backendTestUnits`/`repoTsFiles` 加入 `CORPUS_ENUMERATION_CALLEES`，**严禁加入单文件读取器 `cachedSourceUnit`**）；同步更新 `rfc629` 三张静态检测表；晋升纯只读 `backendUnits` 守卫至共享语料簇、聚类 `SQLITE_APP_CORPUS_CLUSTER_FILES`，并批量迁移高频手工遍历守卫复用缓存语料。**零删守卫、零改 `architecture/guard-manifest.json`**。
  6. **P0-4**：在 `packages/backend/tests/helpers/eachProvider.ts` 新增 `resetBetweenTests?: boolean`（默认 `true`；`false` 时 PG `beforeAll` 必跑一次 `resetToSnapshot()` 确保 bootstrap 对拍一致，`afterEach` 保留 `closeProviderFixtureApplications` + `drainTaskLifecycleTestEffects`）；将 `rfc633-statistics-oracle-{summary,lists}` + `rules` 中 4 条纯只读 `WORLD` 共 11 条合并共享 1 次/引擎 `WORLD` 投影（带显式 `BUDGET_MS` `beforeAll` 超时），`limits` 4 条共享 1 次/引擎 `buildWideWorld` 投影，`rules` 写库用例留在默认重置块、`T4` 纯单测移出 `describeEachProvider`。
  7. **P0-5**：新增 Node-only 夹具 `e2e/shared-basic-fixture.ts`（避开既有目录 `e2e/fixtures/` 重名；worker 级 `sharedBasicDaemon` 带显式 `timeout: 120_000` + 自动 `captureRouteHits` 采集），将经逐文件审计确认状态隔离的默认 `basic` E2E 规格以 `import { sharedBasicTest as test }` 迁移复用 worker daemon。**零删改 spec 文件名、零影响 `e2e-capability-ledger.json` 与 `OS_CORE_E2E_SPECS`**。

- **第三波（Wave 3：Migration & Nightly 深度提速）**：
  8. **P1-8**：
     - 新增 `AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR`（复用 `testFixtureCache.ts` 既有 `cacheRoot` 参数），在 `ci-work.yml:test-backend-migration` 与 `backend-full-nightly.yml` 通过 `actions/cache@v6` 持久化 58 份不可变 SQLite 基线模板（键覆盖 `fixtures/release-upgrade/**`、`scripts/release-upgrade/**`、`db/migrations/**`、`tests/helpers/releaseUpgrade/**`）；
     - 在 `scripts/build-binary.ts` 新增 `--cli-only` 模式（`includeFrontend: false`，跳过 Vite 构建），在 `daemon.ts`（`forceSource: true` 与 `AW_RELEASE_UPGRADE_START_INPUT` 存在时 fail-closed 强走源码以保护 `startMode.ts` preload）与 `rfc398AutoUpgrade.ts` 接入 `AW_BACKEND_CLI_BINARY`（`actions/cache@v6` 缓存复用）；
     - 在 `scripts/ci/run-backend-shard.ts` 允许 58 份纯 SQLite `release-upgrade-matrix-*-sqlite.test.ts` 非隔离小批次运行（`batchSize = 6`），保留全部 66 份矩阵文件、双重启与 doctor 断言。
  9. **P1-9**：在 `eachProvider.ts` 实现带 6 条准入门控（含 `options.resetBetweenTests !== false`）、空闲栈借还、`process.env[urlEnv]` 成对保存还原与 `tainted` 淘汰机制（拦截非 `ANALYZE` DDL 或 hook 异常后直接删库不归还）的进程级 PG 库复用（`AW_TEST_PG_SHARED_BATCH=1`）；在 `run-backend-shard.ts` 的 `tier=all` 解锁 `shared-pg-inmemory` 与 `shared-pg-app`（`shared-pg-app` 必设 `sharedAppPool: true` 注入 `AW_TEST_SHARED_APP_POOL=1`），并在每 unit 结束后与外层 `finally`（含单 worker 路径）按前缀清理池化 PG 库；将 `BACKEND_FULL_SHARDS` 从 `20` 调优至 `16`（保留 `HISTORICAL_BACKEND_FULL_SHARDS = [20, 44]`）。
  10. **P1-10**：
      - `sourceManifest.ts`：复用既有 `referenceCatalogMemoryCache` + `referenceCatalogSerializedCache` 做 37 MiB `Buffer.equals` 精确短路（零新增模块单例）；
      - `rfc395-production-source-manifest.test.ts`：按 `initialSourceVersion: 'head'`（Tests 1–3）与 `'pre-seq'`（Test 4）拆分复用预建模板，保留标准 `describeV3Providers` / `describeV3CrossProvider` 顺序结构与全部 5 条测试断言；
      - `rfc395Q3PhaseBoundary.ts` + `rfc395Q3SwitchHarness.ts`：以独立 `beforeAll(..., 180_000)` / `afterAll` 生命周期托管 1 份只读共享源库（PG `poolMax >= 4`），4 个 `(restore, side)` 场景各自打开独立 `VersionedSourceReader` 与独立克隆目标库有界并发执行（PG=2 / SQLite=4），零 `V3Harness` 单例冲突、零单连接 `ROLLBACK`/`BEGIN` 竞态；
      - `rfc398AutoUpgrade.ts`：接入 `AW_BACKEND_CLI_BINARY` 消除 ~258 次父子进程冷 TS 转译，保留全部 21+ 份文件与 `rfc398-split-test-coverage.test.ts` 锁。

---

## 3. 能力影响清单（必填，CLAUDE.md §RFC 流程 #7）

| 能力面 / 门禁面 | 变更分类 | 说明与零降级等价证明 |
| --- | --- | --- |
| 产品运行时行为（API / UI / CLI / DB / 迁移语义 / 权限 / 配置） | **无变动** | 唯一生产源码触点为 `sourceManifest.ts` 的只读字节级精确相等缓存短路（复用既有记忆缓存，字节不等或 `memoryCache=null` 时走原 `parseAndVerifyReferenceCatalogs` 完整路径，防篡改语义逐字节等价） |
| 后端 `core` 与 `migration` 分层（`scripts/ci/backend-shards.ts`） | **修改** | 精确 73 份纯 epoch-2 运行期 `rfc395-*` 测试从 `migration` 移回 `core`（所有含 `provider !== 'postgresql'` / `provider === 'sqlite'` 早退或迁移夹具的文件均留在 `migration`）：标准档每次推送覆盖**增加** 73 份测试，完整档仍通过 `core + migration` 覆盖 100% 全部后端测试 |
| 后端 `test-backend-postgresql` 门禁 | **修改** | 2 份同进程双引擎对比测试保持 SQLite+PG 双跑；其余 15 份中 14 份 SQLite 侧已在同一 CI 运行的 `test-backend` 完整执行、1 份为纯 PG 套件，零覆盖缺失 |
| macOS 构建与 `os-core` E2E CI 拓扑（`ci-work.yml` / `ci.yml`） | **修改** | `build-binary-macos` 合并进 `e2e-macos` 单分片作业（14 → 13 作业，3 → 1 macOS runner）：仍执行完整的 macOS 生产二进制 + E2E 二进制构建、smoke 检查与全部 23 份 `OS_CORE_E2E_SPECS`，仅消除冗余 runner 排队与产物上传下载 |
| `rfc626-release-upgrade-*` 发布升级分辨率套件 | **修改**（合并 15 → 2 文件） | 15 组 `(scenario, provider)`（SQLite 8 场景含 `code-history`/`set-aside`；PG 7 场景含 `set-aside`）的全部叠加种子、分阶段 FK 校验、`automaticUpgradeDirect`、oracle 行/处置/记录/产物/finalize/historyPackages、23 条 API 预期与全部业务操作在 2 份复合文件中完整执行，由更新后的 `rfc626-release-upgrade-fixtures.test.ts` 强锁覆盖完备性 |
| `rfc633-statistics-oracle-*` 统计对拍套件 | **修改**（共享只读世界投影） | 全部 22 条测试用例、两个引擎与全部差异断言 100% 保留；不可变只读 `WORLD` / `buildWideWorld` 仅建库投影一次/引擎，消除重复初始化 |
| E2E 默认 `basic` 规格运行方式（`e2e/shared-basic-fixture.ts`） | **新增**（测试夹具） | 新增 worker 级 `sharedBasicDaemon` 夹具（120s worker 超时 + 每用例自动 `captureRouteHits` 采集）；零删减 spec 文件、零改动 `OS_CORE_E2E_SPECS` 与 `e2e-capability-ledger.json`；失败重试自动重建干净 worker/daemon |
| `release-upgrade-matrix-*` 与 `rfc398-auto-upgrade-*` 执行基础设施 | **修改**（缓存 + 编译 CLI + SQLite 批跑） | 全部 66 份发布矩阵与 21+ 份自动升级断点恢复测试文件名、版本覆盖、双重启与 doctor 断言 100% 不变；`AW_RELEASE_UPGRADE_MODE=start` fail-closed 保留源码 preload |
| Nightly `backend-full-nightly.yml` 批跑与分片数 | **修改**（20 → 16 分片 + 共享 PG 批跑） | 800 份已 AST 验纯双引擎核心单测继续运行完整 SQLite + PostgreSQL 双引擎与覆盖率采集，每条用例前严格 `resetToSnapshot()`，DDL/异常自动 `tainted` 淘汰；历史 20/44 分片保留在 `HISTORICAL_BACKEND_FULL_SHARDS` |
| 后端共享池自动同步工具（`scripts/sync-backend-shared-pool.ts`） | **新增**（开发期脚本） | 复用从 `rfc629-ci-optimization-invariants.test.ts` 抽出的同一套纯 AST 判定器（`backendBatchPurityAnalyzer.ts`），支持一键同步与 `--check` 校验，不放松任何纯度规则 |
| 既有产品能力、API、存储 schema、安全门禁与护栏测试 | **无删除** | 无任何产品功能或架构护栏被删除或削弱 |

---

## 4. 非目标（Explicit Non-Goals）

- 不削减 `release-upgrade-matrix` 的 66 个版本覆盖或任意版本的双重启 / doctor / oracle 校验；
- 不删减 `OS_CORE_E2E_SPECS`（23 份）或任何 E2E spec 文件；
- 不修改 `.github/workflows/release.yml`、`postgresql-evidence.yml` 或产品数据库 schema；
- 不触碰并发会话正在推进的 RFC-685..689（`design/RFC-685..689*` 与其 `collaboration` 生产重构）；
- 不弱化 `rfc317`、`rfc319`、`rfc359`、`rfc546`、`rfc629`、`rfc653`、`rfc673` 等任何架构或双引擎守卫。
