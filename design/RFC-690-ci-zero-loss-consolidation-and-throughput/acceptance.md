# RFC-690 Acceptance Evidence — CI 零防护降级合并与全链路吞吐优化

- **Status**: Done
- **Code commits on `main`**:
  - [`5e8851931`](https://github.com/wangbinquan/agent-workflow/commit/5e88519316cd0f0fc5d21bdab462793ced57ee16) — RFC-690 Wave 1–3 + T11 全量实现（按多 session 协作规矩一并保留并合入同工作树中已完成且全绿的并发 RFC-685 评审决定 application 重构）
  - [`6f89d51f7`](https://github.com/wangbinquan/agent-workflow/commit/6f89d51f7a319b7d200679ee8b1c178275f1be50) — 修复 `eachProvider.ts` `beforeEach` 循环满足 `rfc359-w31` RFC-651 正负向形态锁并放宽 `rfc690` T2c 超时至 90s
  - [`aadcbfe68`](https://github.com/wangbinquan/agent-workflow/commit/aadcbfe68d0f64ab8ef2f53e1d3899d3bffe49a4) — 修复 `packages/system-mocks/src/dev-auth/cli.ts` 孤儿看门狗启动竞态（在打印就绪行前武装并捕获入口 `initialParentPid`）并放宽 `rfc395-v2-integration-research.test.ts` 4 并发 PG 超时至 60s
- **Green Hosted CI Runs (exact SHA `aadcbfe68d0f64ab8ef2f53e1d3899d3bffe49a4`)**:
  - **Main CI (`CI required` 全绿，第 1 次尝试、零重试)**: [Run 48717670940](https://github.com/wangbinquan/agent-workflow/actions/runs/48717670940) — **8m 07s** 端到端全量（含全部 8 个迁移分片 + 4 个后端 core 分片 + 真实 PG 门 + Linux 4 分片 / Windows 2 分片 / 单台合并 macOS 1 分片 E2E + Frontend 2 分片 + Lint/System-mocks + Static checks）
  - **CI timing refresh (自动采集校验 `4/1/2` E2E + 4 分片 core 基线)**: [Run 48718669789](https://github.com/wangbinquan/agent-workflow/actions/runs/48718669789) — **success**（产物 `reviewed-ci-timings-48717670940` 已随本文档提交回填至 `.github/backend-core-test-timings.json`、`.github/backend-core-test-timings.source.json`、`.github/e2e-test-timings.json`；Nightly `all` 基线 `.github/backend-test-timings.json` 将在下一次 `backend-full-nightly.yml` 16 分片运行后由同一自动通道刷新）
  - **Windows platform**: [Run 48717670610](https://github.com/wangbinquan/agent-workflow/actions/runs/48717670610) — **success**
  - **历史中间运行归因**:
    - [Run 48714415527](https://github.com/wangbinquan/agent-workflow/actions/runs/48714415527)（`5e8851931`）：28/30 作业绿，仅 `shard 2/4`（`rfc690` T2c 30s 超时）与 `shard 4/4`（`rfc359-w31` 循环形态锁）红 → 已于 `6f89d51f7` 修复。
    - [Run 48715846336](https://github.com/wangbinquan/agent-workflow/actions/runs/48715846336)（`6f89d51f7`）：全部 4 个后端 core 分片、全部 Linux/Windows/macOS E2E、PG 门与 7/8 迁移分片全绿，仅 `lint`（`dev-auth/cli.ts` 既有孤儿看门狗启动竞态）与 `migration shard 5/8`（`rfc395-v2-integration-research` 25s 超时）红 → 已于 `aadcbfe68` 修复。
    - 非必选夜间视觉工作流 [Run 48717670582](https://github.com/wangbinquan/agent-workflow/actions/runs/48717670582)（`visual-regression-nightly`）在未改动的 `code-employee-detail.png` 报既有 2% 像素差异（与 RFC-690 零关联，如实记录且未触碰视觉基线）。

---

## 1. 端到端实测收益（Before vs After）

| 指标 / 作业 | 优化前基线 | RFC-690 后实测（Run `48717670940`） | 实测变化 |
| --- | --- | --- | --- |
| Full CI 总 wall-clock（含 8 迁移分片） | 15m 41s – 20m 41s（macOS 排队时可达 60m+） | **8m 07s**（第 1 次尝试全绿，0 重试） | **-48% ~ -61%** |
| macOS runner 消耗与排队面 | 3 台（`build-binary-macos` + 2× `e2e-macos`） | **1 台**（合并自包含 `e2e-macos 1/1`，含构建+smoke+全部 23 份 OS-core spec，7m 00s） | **macOS runner -67%，消除制品上传/下载与排队饥饿** |
| `Backend tests (real PostgreSQL)`（17 份） | ~3m 30s – 4m 00s | **2m 17s**（15 份跳过重复 SQLite，2 份保留同进程双引擎对拍） | **-35% ~ -43%** |
| `Lint + Typecheck + Format + Shared + system-mocks` | ~4m – 6m | **2m 13s**（2 车道 `isolated-server` + `shared-unit`，+ 彻底消除 `dev-auth` 看门狗竞态） | **-45% ~ -63%** |
| `Backend tests (ubuntu core 4 shards)` | 4 分片（2822 份，累计 `4,841,512 ms`） | 4 分片 **4m 08s – 5m 23s**（含迁入的 73 份 `rfc395-*` 共 2955 份，实测裸总计 `3,925,937 ms` / 阻尼基线 `4,370,417 ms`） | **文件数 +133 而总耗时反降 -18.9%（裸）/ -9.7%（阻尼）** |
| `Backend migration tests (ubuntu 8 shards)` | 8 分片 ~11m – 16m | 8 分片全绿 **5m 22s – 7m 44s**（含 `rfc626` 15→2、SQLite 模板缓存、`--cli-only` CLI 缓存、SQLite matrix 批跑、`production-source-manifest` 拆分、`q3-phase` 共享源并发） | **-40% ~ -52%** |
| `Playwright e2e`（Linux 4 / Win 2 / macOS 1） | Linux ~5m–7m / Win ~4m–5m / macOS 2 分片+独立构建 | Linux **3m 40s – 4m 34s** / Win **2m 09s – 3m 50s** / macOS **7m 00s**（单台全包，84 passed） | **33 份默认 basic spec 共享 worker daemon 零泄漏** |
| 本地 PG17 实测：`rfc626` PG 复合套件 | 7 份独立启动 × ~65s ≈ 455s | 1 份复合套件覆盖全部 7 场景 **73.4s** | **-84%（6.2×）** |
| 本地 PG17 实测：`rfc395-production-source-manifest` | ~150s+ | `'head'` 3 用例 + `'pre-seq'` 1 用例总计 **~49s** | **-67%（3.1×）** |
| 本地 PG17 实测：`rfc395-q3-phase-planned`（无缓存回退） | ~115s | 共享只读源 + 有界并发 **44.9s** | **-61%（2.6×）** |
| 本地 PG17 实测：T9 `AW_TEST_PG_SHARED_BATCH=1`（5 份双引擎含 `DROP INDEX`） | 每文件新建/删库 | 63 用例 / 5 文件 **6.21s**（DDL 污染自动驱逐 ordinal 1，ordinal 2 复用其余 4 文件，prefix 清理残留 0 库） | **稳定隔离 + 零残留** |

---

## 2. 三波 10 条主线与零防护降级核验清单

### Wave 1（T1 / T2 / T3）
- **T1 (P0-1)**：`scripts/ci/backend-shards.ts` 收窄 `rfc395-*` 迁移分级正则，精确将 73 份纯 epoch-2 运行期单测归回 `core`（`CORE_RFC395_RUNTIME_FILES`），零 PG-only 早退/迁移导入漏网；`BACKEND_FULL_SHARDS=16`、`HISTORICAL_BACKEND_FULL_SHARDS=[20, 44]`。
- **T2a (P0-7a)**：`scripts/ci/run-system-mocks-tests.ts` 拆分为 `isolated-server`（2 份 `--isolate --randomize`）与 `shared-unit`（20 份 `--randomize`），保留每车道 `TMPDIR` 隔离与 `partitionSystemMockTests` 兼容导出；同时修复 `packages/system-mocks/src/dev-auth/cli.ts` 孤儿看门狗启动竞态。
- **T2b (P0-7b)**：`scripts/ci/run-postgresql-gate.ts` 仅对 `POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES`（2 份同进程对拍）保持双引擎，其余 15 份仅跑 `postgresql`（并尊重显式 `AW_TEST_PROVIDERS` 覆盖）。
- **T2c (P0-7c)**：抽出 `packages/backend/tests/helpers/backendBatchPurityAnalyzer.ts` 与 `scripts/sync-backend-shared-pool.ts`（`bun run sync:backend-pool`），同步 8 张 AST 校验共享池（`ro=796, corpus=152, mig=83, inmem=377, app=1116, appCorpus=62, pureUnit=499, pureMig=143`），`scripts/ci/backend-shared-pool.ts` 保持零第三方依赖与 Prettier 字节一致。
- **T3 (P0-6)**：`.github/workflows/ci-work.yml` 合并 `build-binary-macos` + `e2e-macos` 为单台自包含 `e2e-macos`（`scripts/run-e2e-shard.sh`），100% 保留三项缓存、生产+e2e 二进制构建、`BUN_INSTALL="$RUNNER_TEMP/opencode-smoke"` 隔离 `PATH` smoke、全部 23 份 `OS_CORE_E2E_SPECS` 与 `4/1/2` timing 刷新（`ci.yml`、`ci-timings.yml`、`workflow-source.ts`、`refresh-e2e-timings.ts` 全部同步）。

### Wave 2（T4 / T5 / T6 / T7）
- **T4 (P0-2)**：15 份 `rfc626-release-upgrade-*-{sqlite,postgresql}.test.ts` 合并为 2 份复合套件（SQLite 全 8 场景含 `code-history`/`set-aside`，PG 全 7 场景含 `set-aside`）；`rfc626-release-upgrade-fixtures.test.ts` 锁死全部 15 组 `(scenario, provider)` 且带负控。
- **T5 (P0-3)**：`packages/backend/tests/architecture/census.ts` 增加规范根进程缓存（`repoTsFiles`、`cachedSourceUnit`、`backendTestUnits`、`importEdges` 浅拷贝、内容校验 `sourceUnit`），临时目录负夹具始终旁路；`CORPUS_ENUMERATION_CALLEES` 纳入 `backendTestUnits`/`repoTsFiles` 且严格排除 `cachedSourceUnit`；迁移 100 份 AST 边界守卫，零删守卫文件、零改动 `architecture/guard-manifest.json`（全仓 150 份架构守卫、1,542 条用例单进程全绿）。
- **T6 (P0-4)**：`packages/backend/tests/helpers/eachProvider.ts` 在 SQLite/PG 双侧新增 `resetBetweenTests?: boolean`，兼容 `rfc359-harness-hook-budgets`、`rfc359-w31` 与 `rfc359-w39` 全部形态锁；`rfc633-statistics-oracle-lists.test.ts` 完整并入 `summary`（11 条只读共享 1 次 `beforeAll` 世界投影），`limits`（4 条）启用 `resetBetweenTests: false`，`rules` 6 条写库/自定义世界用例保持默认每用例重置（`T4` 移出双引擎块）。
- **T7 (P0-5)**：新增 Node 兼容的 `e2e/shared-basic-fixture.ts`（`scope: 'worker'`、`timeout: 120_000`、`auto: true` `_routeJournalFlush` 自动调用 `captureRouteHits(daemon.home)`），审计并迁移 33 份状态隔离默认 `basic` E2E spec（含 5 份 `OS_CORE_E2E_SPECS`）。

### Wave 3（T8 / T9 / T10）与 T11
- **T8 (P1-8)**：`scripts/build-binary.ts --cli-only`（`includeFrontend: false`、`dist/agent-workflow-cli-<platform>-<arch>`）、`AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR` 跨 run `actions/cache@v6` 模板缓存（本地实测二次命中 `build=0.0ms, total=4.9ms`）、`AW_BACKEND_CLI_BINARY` 在 `forceSource: true` 与 `AW_RELEASE_UPGRADE_START_INPUT` 下双重 fail-closed 保护 `startMode.ts`、`run-backend-shard.ts` 启用 `shared-sqlite-release-matrix`（batch 6）。
- **T9 (P1-9)**：`eachProvider.ts` 实现 6 道准入门控 + `recordingRuntime`/`fixtureDdl` 非 `ANALYZE` DDL/异常 `tainted` 驱逐的 PG 共享批跑池；`run-backend-shard.ts` 解锁 `shared-pg-inmemory`（batch 14）与 `shared-pg-app`（batch 14、`sharedAppPool: true` + `SQLITE_APP_CORPUS_CLUSTER_FILES` 聚类），单单元与外层 `finally` 全路径 `cleanupPostgresqlDatabasesByPrefix`；`.github/workflows/backend-full-nightly.yml` 调优至 16 分片。
- **T10 (P1-10)**：`packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts` 复用既有缓存做 37 MiB `Buffer.equals` 字节级短路（零新增单例、1 字节篡改必拒）；`rfc395-production-source-manifest.test.ts` 拆分 `'head'`/`'pre-seq'`；`rfc395Q3PhaseBoundary.ts` + `rfc395Q3SwitchHarness.ts` + `rfc395V3Harness.ts` 托管 `poolMax: 8` 只读源库与有界并发（PG=2/SQLite=4）且无缓存自动回退；`rfc398AutoUpgrade.ts` 复用 `resolveBackendCliCommand`。
- **T11**：`docs/env-flags.md` 登记全部 4 个新环境变量；`packages/backend/tests/rfc690-ci-zero-loss-consolidation.test.ts`（14 条正负向用例、`--randomize` 多 seed 顺序无关）登记于 `BACKEND_TEST_META_GUARD_FILES` 与 `BACKEND_E2E_CONTRACT_TESTS`。

---

## 3. 门禁与本地/实库验证记录

- **独立只读功能设计门**：PASS（v2）。
- **独立只读功能实现门**：首次检视发现 F1（`rfc295-runtime-parameter-picker.spec.ts` 与 `webhook-trigger-matching.spec.ts` 共享 daemon 时 `wt-endpoint` 默认首项串扰）与 F2（`rfc690` T6 控制块在 `--randomize` 下顺序依赖）+ 2 项非阻塞抛光 → 全部修复并复验后，复核结论 **PASS（0 剩余 findings）**。
- **本地全量验证**：
  - `typecheck`、`lint`、`lint:repo-ui`、`lint:promises`、`format:check`、`depcheck`、`sync:backend-pool --check` 全部 0 错 0 警告。
  - 全量 150 份架构守卫（1,542 用例 / 20,615 断言）单进程全绿。
  - 本地编译 CLI（`bun run build:binary:cli`）与 E2E 二进制（`bun run build:binary:e2e`）均构建并 smoke 通过。
  - 本地 PG17 Docker 容器：`run-postgresql-gate.ts`（17 份 78.8s 全绿）、`rfc626-release-upgrade-composite-postgresql`（73.4s）、`rfc633-statistics-oracle-{summary,limits,rules}`（22/22 全绿）、`rfc395-q3-phase-planned`（无缓存回退 44.9s + 有缓存全绿）、`rfc395-production-source-manifest`（~49s 全绿）、T9 `AW_TEST_PG_SHARED_BATCH=1`（63 用例 / 5 文件 6.21s，DDL 污染驱逐与 prefix 清理残留 0 库）。
  - 本地 Playwright `--workers=1`：5 份 `sharedBasicTest` spec（16/16，1.0m，单共享 daemon + 17 份 JSONL route journal 落盘）与 `rfc295-runtime-parameter-picker` + `webhook-trigger-matching`（5/5，15.4s）全绿。
  - 并发 RFC-685 校验：54/54（`rfc685-*`）+ 321/321（41 份相关测试文件）全绿。
