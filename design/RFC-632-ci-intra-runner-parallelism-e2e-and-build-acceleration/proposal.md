# RFC-632：CI 后端分片内多进程并行、构建与检测减负、E2E 与迁移体系加速及纯前端单测分层

状态：In Progress（2026-11-28；用户审阅 RFC-631 落地后实证剖析与 A1–A7 + B1 清单后回复「推进全部，直接落地」；完成三件套并通过独立只读功能设计门后立即进入 T1–T10 全量实施与托管 CI 验收）。

## 1. 背景与 RFC-631 后实测基线

RFC-631 将常规 `mode=standard` 压至 **8m 43s / 104.00 runner-分钟**（run `46215371246`），纯前端 `run_backend_full=false` 压至 **7m 52s / 54.32 runner-分钟**（run `46216308884`），纯后端测试 `run_e2e=false` 压至 **6m 38s / 55.25 runner-分钟**（run `46217211048`），`mode=full` 压至 **16m 01s / 260.68 runner-分钟**（run `46210942862`），`backend-full-nightly` 压至 **21m 13s / 297.50 runner-分钟**（run `46212268377`）。

对上述 6 次绿灯 runs 的原始作业/步骤时间戳与全仓源码做逐行审计后，确认仍存在 **8 处高杠杆实证瓶颈**（7 项零覆盖收缩 Track A + 1 项近零风险路径分层 Track B）：

| 编号 | 瓶颈项 | RFC-631 后实测基线 | 实证根因（确切源码位置） |
| :--- | :--- | :--- | :--- |
| **A1** | 后端 4 vCPU 单核串行跑 `--isolate` + `mode=full` 20-runner 排队 | `test-backend` 10 片 **50.1m**、`test-backend-migration` 28 片 **153.6m**（47 作业堵 20 并发槽导致 Linux E2E 排队 11 分钟）、`backend-full-nightly` 44 片 **297.5m**（3 波排队）；纯前端 66 文件快通道 **125s** | `scripts/ci/run-backend-shard.ts:62-68,108-151` 与 `scripts/ci/run-backend-frontend-contract-tests.ts:219-222` 全程单进程单核串行执行 `bun test --isolate`，3/4 个 vCPU 空闲 95%；`test-backend` shard 1 共享 66 文件 17.0s，隔离 203 文件单核跑 309.8s |
| **A2** | `vite.config.ts` 30.1s 同步死等 + `build-binary` 冗余上传/串行装 `opencode` + `detect-changes` 301 MiB 全量检出 | `detect-changes` **27–31s**；三平台 `build-binary` **104–150s**（串行阻塞全部 8 个 E2E 分片） | ① `packages/frontend/vite.config.ts:58-79` 顶层无条件 `resolveDaemonTarget()` 在 CI 上用 `Atomics.wait` 死等 `.daemon.info` **30,114 ms**；② `.github/workflows/ci-work.yml:716-733` 上传 242 MiB 无消费生产产物、e2e 379 MiB 用默认 zlib-6 且串行 `bun install -g opencode-ai@latest`（10–15s）；③ `.github/workflows/ci.yml:44-47` 未配 `sparse-checkout` 仍下载 13,433 文件/300.8 MiB（实仅需 `scripts/ci/` 288 KiB），`scripts/ci/classify-ci-changes.ts:416-452` 串行拉 2 页 200 条记录 |
| **A3** | `e2e/a11y.spec.ts` 266.2s 单体瓶颈 + E2E 安装 819 包 + `os-core` 210 文件发现 + 多 daemon 重启与启动开销 | Linux Shard 1 **373s**（`a11y.spec.ts` 266.2s 独占 43%）；Windows Shard 1 **360s**（`Run e2e` 291s + `Install` 29–40s）；macOS `Cache bun` 27–33s | ① `e2e/a11y.spec.ts:223-492` 63 次串行 axe（RFC-630 新增 42 次 `/observability` 占 +172.9s）；② E2E 仅用 10 个外部 npm 包（116 传递包），却装全仓 819 包（580 MB，含 `mermaid` 73 MB、`tree-sitter-wasms` 49 MB）；③ `os-core` `--list` 扫描 210 文件后丢弃 191 份；④ `persistenceSchema.ts:286` SQLite 启动编 PG 计划、`e2e/harness.ts:614-646` 双次 Argon2id（19 MiB × 42 次 `os-core`）、`daemonCadence.ts:74` `digitalEmployeeOs=1000ms` 拖慢全部 RFC-396 用例 |
| **A4** | `test-backend-postgresql` 逐行插入 18.5 万次 SQL 与 P0 晚启 + `lint:promises` 多解析 3,644 份测试文件 | `test-backend-postgresql` **188–201s**（test 165s）；`lint` **115–154s** | ① `packages/backend/tests/rfc359-w6-t26-postgresql-plan-audit.test.ts:300-306`（107–124s，全仓后端最慢）与 `rfc311-perf-guards.test.ts:147-215` 逐行调用 `taskFixture`/`taskRepoFixture` 发 ~18.5 万次 SQL；`run-postgresql-gate.ts:268-295` 耗完 16 文件（t≈65s）才起 P0 `current-before`；② `eslint.promises.config.js:29` 引用含 `tests/**/*` 的 `packages/backend/tsconfig.json`，对仅限 `src/**` 的规则多解析 3,644 份测试（51.5%）；`ci-work.yml:128-180` 两步串行卡 25s `depcheck` |
| **A5** | Migration 472 文件体系级重复建库与双套分裂缓存 | Migration 472 文件实测 **143.40m**（`rfc395` V1/V2/V3/Q3 124 文件占 61.4m / 42.8%） | ① 111/112 个 V1/V2/V3 文件及 12 个 Q3 文件与 `skill-identity-migration.test.ts`（69.4s）每测双次 `CREATE/DROP DATABASE` + V3 每测重跑完整 Epoch-2 PG DDL + 每进程 2 次全仓 SHA-256；② 28 片各自冷编 `rfc395-source-manifest` 且 25/28 片重复编入 `op-source-catalogs`，无 `actions/cache`；③ 8 份 `v0.19.2` PG 升级测试无集群模板；3 份 PG resume 受 `max_connections=100` 阻塞未并发；57 份 SQLite 升级矩阵 500ms 轮询 |
| **A6** | Core Top 15 残留肥肉 + 批跑池二期空间 + 前端 116 份纯 Node 单测滞留 `happy-dom` | Core 2,776 文件 **45.69m**；前端 3 片每片 **124–194s** | ① `rfc356-iso-key-generations` 16.1s 含 15.75s `Bun.sleep`、`rfc400` 建 91 次 `ts.Program`、`single-nonroot-member-workspace` 500+ 串行 git、`scheduler-wrapper` 7s 负睡眠等；② ~25–30 份语料测试（95s）仅因只读导入 `persistenceSchema` 滞留 `--isolate`，~110 份纯 SQLite `migration-0NNN`（125s）重复 110 次 `verifyFrozenChain()`；③ `packages/frontend/vitest.config.ts` 中 116 份纯 Node `.test.ts` 仍在 `dom` |
| **A7** | 伴随工作流误触发与零缓存 | `windows-platform` 10m 07s 在 `74e96a1d5` 误触发；`visual-regression-nightly` 在 `693566212` 误触发 | `.github/workflows/windows-platform.yml:272` 等 13 处路径指向该工作流根本不执行的测试文件；`.github/workflows/visual-regression-nightly.yml:31` 用 `'packages/frontend/**'` 误扫 `tests/**` 且零 Bun/Playwright 缓存 |
| **B1** | 纯前端单测提交空跑 3 平台二进制构建 + 8 片 E2E | `693566212`（改 11 行前端单测）跑了 **7m 52s / 54.32 runner-min** | 全仓 4,638 份非测试源码/Vite/脚本/E2E 对 `packages/frontend/tests/**` 与 `packages/frontend/src/**/*.test.ts*` 导入数为 **0**；所有读前端测试的后端守卫已全部在 66 文件契约快通道运行 |

## 2. 目标与非目标

### 目标

1. **Track A（零覆盖收缩、零隔离降级的纯提速与修复）**：
   - **A1**：`run-backend-shard.ts` 支持 `--workers=K`（CI `K=3`）多进程隔离并发池，每 worker 独立 `home/tmp` 与 PG 槽位库（仅重写已配置的 PG URL 环境变量）、`postgres:17` `--shm-size=512m` + `max_connections=300`、Layer B `mkdir` 构建锁、退出后合并 timings 与 `--coverage-dir` LCOV；`run-backend-frontend-contract-tests.ts` 4-worker LPT 并行（默认 `1` 兼容单测，CI 传 `--workers=4`）；分片调整为 `BACKEND_CORE_SHARDS=5`、`BACKEND_MIGRATION_SHARDS=12`、`BACKEND_FULL_SHARDS=20`（补齐 `HISTORICAL_*` 与 Shard 1 `opencode` 内部 LPT 偏置）。
   - **A2**：修复 `packages/frontend/vite.config.ts:58-79` 顶层 30.1s 同步睡眠；`build-binary` 移除未消费 242 MiB 生产产物上传、`e2e` 产物 `compression-level: 1`、单步 bash 内后台并行装 `opencode`、跨平台 `actions/cache` 复用 `packages/frontend/dist`（摘要标记文件置于 `dist/` 外部 `packages/frontend/.dist-input-digest` 并写入 `.gitignore` 避免污染产物与 `git status`）、新增 `--e2e-only`（优先于 `--include-e2e`）供 nightly/visual 使用；`detect-changes` 加 `sparse-checkout: scripts/ci` 与无漏页懒分页原生 `fetch()`（`resolveCiClassificationAsync`）。
   - **A3**：`e2e/a11y.spec.ts` 拆为 3 份 + 每份 `/observability` 3 页并发（更新 `rfc319-ui-sweep-coverage.test.ts`）；无构建 E2E 作业精简安装（`--filter '!@agent-workflow/frontend'`）+ `os-core` 精准文件 `--list`；拆分 `runtime-scenario-matrix`、`rfc294-webhook-runtime-failures`、`crash-recovery`、`rfc294-human-gate-restart`、`rfc396-graph-development-recovery`（4 项 `os-core` 拆分使 `OS_CORE_E2E_SPECS` 19→23）并均衡 `workflow-matrix-advanced`/`focus-ring-clip`/`business-workflow-scenarios`；SQLite 懒编 PG 计划（`getPostgresqlPlan()`）+ `AW_E2E_BUILD` 门控 `AW_E2E_FAST_AUTH` 与 `AW_E2E_OS_CADENCE_MS`（接入 `daemonSession.ts` 并登记于 `docs/env-flags.md`）。
   - **A4**：在 `packages/backend/tests/helpers/model/` 新增规范批量 fixture `bulkSeedTasksWithReposFixture`，替代 `rfc359-w6-t26` 与 `rfc311-perf-guards` 18.5 万次逐行插入；`run-postgresql-gate.ts` 采用 P0 优先队列与 `freeSlots` 借还池（`t=0` 优先起 `current-before`）+ `--concurrency=6`；新增 `packages/backend/tsconfig.promises.json` 排除 `tests/**/*` 并合并 `lint` 两段串行步骤为单步并行。
   - **A5**：利用既有 `initialSourceVersion` 消除纯单版本 V1/V2/V3/Q3 与 `skill-identity-migration.test.ts` 双次 `CREATE/DROP DATABASE`（保持 `Rfc395FixtureGeneration.reset()` 急切隔离、不做跨测试 `TRUNCATE` 复用、混版本套件保留 `undefined`），为 `V3Harness.installHead()` 增加集群级模板 `aw_tpl_e2_head_<digest>` 并惰性按需创建 `V3Harness` 参考库，`sourceManifestImplementationDigest()` 仅对规范 `repositoryRoot` 做进程内 memoize；保持 `$RUNNER_TEMP/aw-test-fixtures` 严格 job-local（不进 `actions/cache`），改为新增独立纯 JSON 自验签目录缓存 `AW_OP_SOURCE_CATALOG_CACHE_DIR`（`$RUNNER_TEMP/aw-op-source-catalogs`，统一 `op-source-catalogs`、`rfc395-source-manifest` 与 `v3-history-catalog`）并接入 `actions/cache@v6`；`releaseUpgrade/build.ts` 增加集群 PG 模板；PG resume 启用 `test.concurrent`；SQLite 升级矩阵轮询 `500ms → 50ms`；并行化 `rfc625-source-manifest-native` 与 `rfc398-postgresql-provisioning`。
   - **A6**：外科手术清理 Top 10+ Core 慢测明确肥肉；Batch 池二期扩容（`persistenceSchema` 只读符号白名单 + `SQLITE_MIGRATION_BATCH_POOL_FILES` 第二类批跑通道，均配 AST 纯净守卫）；116 份纯 Node 前端 `.test.ts` 迁入 `source-guards`。
   - **A7**：清理 `windows-platform.yml` 13 处未执行测试路径与重复行（保留 `rfc491` 锁定的 3 个 native helper）；收窄 `visual-regression-nightly.yml` 排除前端单测并保留 `public/**`/`devProxy.ts`/`tsconfig.json`，同步更新 `rfc319-ui-sweep-coverage.test.ts`，保持完整 `bun install --frozen-lockfile`（因其单作业内含 `vite build`）并补齐 Bun/Playwright/frontend-dist 缓存、`ldd` 跳过与 `--e2e-only`；`e2e-cross-os-nightly.yml` 切换 `--e2e-only` + `compression-level: 1` + `--filter '!@agent-workflow/frontend'` 精简安装。
2. **Track B（精准路径感知分层）**：
   - **B1**：`classify-ci-changes.ts` 新增 `isFrontendTestOnlyPath(path)`，纯前端单测改动（及可选纯文档）跳过 `build-binary*` 与 `e2e*`（`run_e2e=false`）；同步补齐双向 AST 守卫与 `ci-timings.yml` `skip-frontend-test-only` 分支。
3. **综合目标**（均以托管实测 `acceptance.md` 为准）：
   - `mode=standard`（常规含 E2E）：**8m 43s / 104.0m → ~4m 30s–5m 30s / ~52–65m**；
   - `mode=standard`（纯前端单测，B1）：**7m 52s / 54.3m → ~2m 30s / ~12m**；
   - `mode=standard`（纯后端测试）：**6m 38s / 55.3m → ~3m 00s–3m 45s / ~22–28m**；
   - `mode=full`：**16m 01s / 260.7m → ~7m 00s–8m 30s / ~100–125m**；
   - `backend-full-nightly`：**21m 13s / 297.5m → ~8m–10m / ~110–140m**。

### 非目标

- **绝不修改 `architecture/guard-manifest.json`**（所有新增守卫断言并入既有 `rfc629-ci-optimization-invariants.test.ts` 与新非守卫功能测试 `rfc632-ci-parallel-and-acceleration.test.ts`）。
- 不删减任何生产测试断言、不放宽作业超时、不对有状态 DB/mock/env/spawn 测试取消 `--isolate`、不启用直跑 `bun test --parallel`（规避已知 flock 死锁）。
- 不做「纯非 PG 后端测试跳过 `test-backend-postgresql`」（A4 后 PG 门仅 ~110s，新增矩阵维度性价比低）。
- 不改动 `release.yml` 发版流程的资产上传与校验语义。

## 3. 能力影响清单（强制逐项确认）

依据 `CLAUDE.md` §RFC workflow 第 7 条，以下列出本 RFC 变更既有 CI 行为的全部条目（已于 2026-11-28 获用户确认「推进全部，直接落地」）：

| # | 被变更/收缩的既有能力 | 原行为与源码依据 | 新行为与替代防线 | 风险与权衡 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **纯前端单测改动（`packages/frontend/tests/**/*.test.ts*` 或 `packages/frontend/src/**/*.test.ts*`）运行 3 平台二进制构建与 8 片 Playwright E2E（B1）** | `scripts/ci/classify-ci-changes.ts:228-271` 仅对纯后端测试设 `runE2e = false`，纯前端单测改动仍跑 3 平台 `build-binary*` + 8 片 `e2e*`（~42 runner-min） | `classify-ci-changes.ts` 新增 `isFrontendTestOnlyPath(path)`（严格排除 `tests/helpers/` 与 `tests/fixtures/` 等非 `.test/.spec` 文件），仅当最近绿灯祖先累计 diff 100% 限于前端单测（+ 后端单测 / 纯文档白名单）时设 `runE2e = false`；`lint`、`test-frontend` 3 片全量、`test-backend` 66 文件契约快通道（含全部读前端测试的后端守卫）、`scans`、`perf`、`docs` 照旧全跑；`rfc629-ci-optimization-invariants.test.ts` 新增 AST 守卫双向锁死全部非测试前端源码、`e2e/**` 与 `scripts/**` 对前端单测 0 导入/0 读取；`ci-timings.yml` 新增 fail-closed `skip-frontend-test-only` 分支 | 实际覆盖零收缩：全仓 4,638 份非测试文件零引用前端单测，构建产物与浏览器 bundle 与上一绿灯祖先逐字节一致；任何 `packages/frontend/src/**` 业务文件、helper、CSS 或 `e2e/**` 改动均立刻运行全量构建与 E2E |
| 2 | **CI `build-binary` 上传未消费的 `agent-workflow-<os>` 生产二进制工作流产物（A2）** | `.github/workflows/ci-work.yml:716-723` 每次构建上传 242 MiB `agent-workflow-${{ matrix.os }}` artifact | 保留完整生产二进制编译与 `Smoke-run binary`（`version + doctor + hidden RFC-224 entrypoints`），仅移除全仓 `0` 消费者且 `0` 测试锁定的 CI workflow artifact 上传；`agent-workflow-e2e-${{ matrix.os }}` 仍正常上传（`compression-level: 1`）供 `e2e` 消费；`release.yml` 发版上传不受影响 | 无功能影响：无任何工作流下载 CI 中的生产二进制 artifact，且生产二进制完整编译与 smoke 验真 100% 保留 |
| 3 | **`windows-platform.yml` 与 `visual-regression-nightly.yml` 路径过滤收窄（A7）** | `windows-platform.yml:239-483` 列出 13 个本工作流根本不运行的测试路径；`visual-regression-nightly.yml:31,53` 用 `'packages/frontend/**'` 误含 `packages/frontend/tests/**` | 仅剔除 13 个未执行测试路径与 1 处重复项，保留全部真实执行代码与依赖路径且保持 `push ⊇ pull_request`；`visual-regression-nightly.yml` 仅排除纯前端单测 `packages/frontend/tests/**` 与 `packages/frontend/src/**/*.test.*`，保留所有前端业务代码、样式、i18n 与 E2E 视觉基线触发，且每日定时 cron 照旧运行 | 无覆盖损失：剔除的均为 100% 不影响对应工作流执行结果的误触发路径 |

*(其余 A1、A3、A4、A5、A6 均为零覆盖收缩、零隔离降级的纯提速与缺陷修复；`AW_E2E_FAST_AUTH` 与 `AW_E2E_OS_CADENCE_MS` 均由编译期常量 `AW_E2E_BUILD` 硬门控，在生产二进制中 100% 不可生效。)*

## 4. 验收标准

1. **A1 多进程并发与 LCOV/timings 零漂移**：`run-backend-shard.ts --workers=3` 在 core（5 片）、migration（12 片）、all（20 片 + `--coverage`）均保持 100% `--isolate` 文件隔离、每 worker 独立 `home/tmp` 与 PG 槽位库、零 repo-root CWD 残留、精确键集无漏无重 timings 合并及确定性 LCOV 合并；`run-backend-frontend-contract-tests.ts --workers=4` 全部 66 文件一次全绿。
2. **A2 串行门头与构建加速**：`vite.config.ts` 在 `command === 'build'` 时 0ms 等待 `.daemon.info`（单测锁定）；`build-binary` 全三平台实测缩短 50s+ 且 `Smoke-run binary` 全过；`detect-changes` 稀疏检出实测缩短至 ~10–15s 且所有分类单测全绿。
3. **A3 E2E 关键路径压缩与零覆盖收缩**：`a11y` 3 文件覆盖全部 12 路由 + 42 `/observability` 变体且通过 `rfc319-ui-sweep-coverage`；`os-core` 全部拆分 spec（19→23）同步登记于 `OS_CORE_E2E_SPECS`、`packages/backend/tests/fixtures/execution-capability-coverage.ts`、`architecture/e2e-capability-ledger.json` 与 `ci-e2e-shards.test.ts`；E2E 精简安装（`--filter '!@agent-workflow/frontend'`）与 `os-core` 精准文件发现全三平台全绿；`AW_E2E_FAST_AUTH` / `AW_E2E_OS_CADENCE_MS` 生产构建零生效且登记于 `docs/env-flags.md`。
4. **A4/A5/A6 定点与体系提速**：`rfc359-w6-t26` 实测 <15s、`test-backend-postgresql` 实测 ~110–130s、`lint` 实测 ~60–90s、`backend-full-nightly` 20 片一次全绿、Batch 池二期与 116 份前端 `source-guards` 均通过 AST 守卫与全量单测。
5. **A7/B1 与托管全模式实测验收**：托管实测通过 `mode=full`、`mode=standard`（常规、纯前端源码 `e2e-only-ci`、纯前端单测 `skip-frontend-test-only`、纯后端测试 `core-only-ci`、`mode=docs-only` `skip-docs-only`）、`backend-full-nightly`、`e2e-cross-os-nightly`、`windows-platform`、`visual-regression-nightly`，并基于 RFC-632 绿灯产物刷新 3 份 `.github/*-timings.json`、落档 `acceptance.md` 并收口为 `Done`。
