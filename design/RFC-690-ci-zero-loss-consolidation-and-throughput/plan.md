# RFC-690 实施计划与验收清单（v2）

## 任务拆解（先完成全部开发与测试编写，再集中验证）

### Wave 1：纯配置 / 编排与共享池治理
- **T1（P0-1）**：在 `scripts/ci/backend-shards.ts` 新增精确固化的 `CORE_RFC395_RUNTIME_FILES`（73 份，排除 `rfc395-af1-hosted-installation`、`rfc395-harness-stable-seed-reset`、`rfc395-r2-target-history`、`rfc395-v2-generic-fixtures` 及全部 175 份迁移/PG-only 文件），在 `isMigrationTierTest` 排除该集合（不动 `CORE_MIGRATION_SMOKE` 精确 3 份锁）。
- **T2（P0-7）**：
  - T2a：重构 `scripts/ci/run-system-mocks-tests.ts` 为 2 车道（Lane 0 `dev-auth` + `dev-startup` 隔离，Lane 1 其余 20 份共享 `--randomize`），保留 `partitionSystemMockTests` 导出。
  - T2b：更新 `scripts/ci/run-postgresql-gate.ts`，导出 `POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES`（2 份）与 `buildPostgresqlGateFileEnv`（`baseEnv.AW_TEST_PROVIDERS?.trim()` 判断），其余 15 份注入 `AW_TEST_PROVIDERS=postgresql`。
  - T2c：将纯 AST 纯度与 PG 判定逻辑从 `rfc629-ci-optimization-invariants.test.ts` 抽出至 `packages/backend/tests/helpers/backendBatchPurityAnalyzer.ts`（同步更新 `usesCorpus`、`BACKEND_FS_OR_WALK_CALLS`/`hasDirWalk`、`detectBackendTestsDirWalker` 三张表），在 `backend-shared-pool.ts` 新增 `SQLITE_APP_CORPUS_CLUSTER_FILES`，新增 `scripts/sync-backend-shared-pool.ts` 与 `package.json` `sync:backend-pool`。
- **T3（P0-6）**：合并 `build-binary-macos` 与 `e2e-macos` 为单一 `e2e-macos` 作业（1 分片、无 `needs`、超时 25m、复用 3 项缓存单次 `build:binary:e2e` + 隔离 `PATH` smoke + `scripts/run-e2e-shard.sh`，保持 `&e2e-steps` 零改动）；同步更新 `.github/workflows/{ci-work,ci,ci-timings}.yml`、`scripts/ci/{workflow-source,refresh-e2e-timings}.ts` 及全部锁测试（`rfc615`、`rfc635:1412-1443`、`root-test-entrypoint`、`rfc632`、`ci-e2e-timing-refresh`）。

### Wave 2：高收益零降级用例合并与共享夹具
- **T4（P0-2）**：按 `rfc626.ts:1057-1070` 真实 `automaticUpgradeDirect` 链路在 `packages/backend/tests/helpers/releaseUpgrade/rfc626.ts` 实现 `applyOverlays`（分阶段先验非 `set-aside` 零 FK 违规再验 `set-aside` 3 表）、`checkCompositeResolutionOracle`（合并 8 条 settlement + 分场景 `MatchContext`）与 `registerCompositeResolutionCase`；将 15 份文件合并替换为 `rfc626-release-upgrade-composite-sqlite.test.ts`（全 8 场景含 `code-history`）与 `rfc626-release-upgrade-composite-postgresql.test.ts`（全 7 场景含 `set-aside`）；更新 `rfc626-release-upgrade-fixtures.test.ts`。
- **T5（P0-3）**：在 `packages/backend/tests/architecture/census.ts` 为 `importEdges` 增加 `WeakMap` 记忆化，新增规范仓根缓存 `cachedSourceUnit` / `backendTestUnits` / `repoTsFiles`（仅将 `backendTestUnits` 与 `repoTsFiles` 加入 `CORPUS_ENUMERATION_CALLEES`，不加 `cachedSourceUnit`）；在 `run-backend-shard.ts` 按 `SQLITE_APP_CORPUS_CLUSTER_FILES` 聚类；批量迁移高频手工遍历 AST 守卫复用缓存语料（零删文件、零改 `guard-manifest.json`）。
- **T6（P0-4）**：在 `packages/backend/tests/helpers/eachProvider.ts` 新增 `resetBetweenTests?: boolean`（`false` 时 PG `beforeAll` 执行一次初始 `resetToSnapshot()`，`afterEach` 保留 `closeProviderFixtureApplications` + `drainTaskLifecycleTestEffects`）；合并 `rfc633-statistics-oracle-{summary,lists}` + `rules` 4 条纯只读 `WORLD` 用例共用 1 次/引擎 `WORLD` 投影（`beforeAll(..., BUDGET_MS)`），删除 `lists.test.ts`，优化 `limits.test.ts`（`beforeAll(..., BUDGET_MS)`），将 `rules.test.ts` `T4` 移出 `describeEachProvider` 并保留写库用例在默认重置块。
- **T7（P0-5）**：新增 Node-only 夹具 `e2e/shared-basic-fixture.ts`（`timeout: 120_000` worker 级 `sharedBasicDaemon` + auto `captureRouteHits`），逐文件审计并采用 `import { sharedBasicTest as test }` 迁移状态隔离的默认 `basic` E2E 规格（含兼容 `os-core` 规格），零删改 spec 文件名。

### Wave 3：Migration & Nightly 深度提速
- **T8（P1-8）**：
  - 新增 `AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR`（复用 `testFixtureCache.ts` `cacheRoot`、`releaseUpgrade/build.ts`）并在 `ci-work.yml:test-backend-migration` 与 `backend-full-nightly.yml` 挂载 `actions/cache@v6`（完整键含 `db/migrations/**` 与 `helpers/releaseUpgrade/**`）；
  - 在 `scripts/build-binary.ts` 新增 `--cli-only`（`includeFrontend: false`、`package.json` `build:binary:cli`，同步更新 `rfc632:419-446` 与 `rfc635:1027-1040`），在 `daemon.ts` 接入 `AW_BACKEND_CLI_BINARY`（`forceSource: true` 与 `AW_RELEASE_UPGRADE_START_INPUT` fail-closed 保护 `startMode.ts` preload），并在迁移/Nightly 作业通过 `actions/cache@v6` 复用；
  - 在 `scripts/ci/run-backend-shard.ts` 新增 `shared-sqlite-release-matrix`（`batchSize = 6`）运行 58 份纯 SQLite 矩阵文件。
- **T9（P1-9）**：在 `eachProvider.ts` 实现带 6 条准入门控（含 `resetBetweenTests !== false`）、空闲栈借还、`process.env[urlEnv]` 成对保存还原与 DDL/异常 `tainted` 强制淘汰的进程级 PG 库池（`AW_TEST_PG_SHARED_BATCH=1` + `AW_TEST_PG_SHARED_BATCH_PREFIX`）；在 `run-backend-shard.ts` 的 `tier=all` 解锁 `shared-pg-inmemory` 与 `shared-pg-app`（必传 `sharedAppPool: true`），在 per-unit 与外层 `finally`（含单 worker 路径）按前缀清理池化库；将 `BACKEND_FULL_SHARDS` 从 `20` 调优至 `16`（`HISTORICAL_BACKEND_FULL_SHARDS = [20, 44]`），更新 `backend-full-nightly.yml` 及锁测试。
- **T10（P1-10）**：
  - `sourceManifest.ts` 增加复用既有缓存的 37 MiB `Buffer.equals` 精确短路；
  - `rfc395-production-source-manifest.test.ts` 拆分 `'head'`（Tests 1–3）与 `'pre-seq'`（Test 4）复用模板；
  - `rfc395Q3PhaseBoundary.ts` + `rfc395Q3SwitchHarness.ts` 改由独立 `beforeAll(180_000)` / `afterAll` 托管 1 份 `poolMax >= 4` 只读源库，4 个场景各自独立 `VersionedSourceReader` 与独立克隆目标库有界并发执行（PG=2 / SQLite=4）；
  - `rfc398AutoUpgrade.ts` 接入 `AW_BACKEND_CLI_BINARY`。

### 同步、测试与收尾
- **T11**：运行 `bun run sync:backend-pool` 全量刷新 `scripts/ci/backend-shared-pool.ts`；编写 `packages/backend/tests/rfc690-ci-zero-loss-consolidation.test.ts` 全量正负回归与不变量守卫；登记 `docs/env-flags.md`；核对全仓无断链。
- **集中验证**：静态检查全绿 + 本机 SQLite / Docker PG17 / `system-mocks` / `frontend` / 编译 CLI & E2E 全范围验证。
- **独立只读功能实现门**：仅审功能、零安全项，闭环全部功能 findings。
- **上库与托管 CI 验收**：精确路径提交推送至 `main`，等待 exact SHA 托管 CI 全绿并验证 timings 刷新，沉淀 `acceptance.md` 并转 Done。

---

## 验收标准（AC）

- [ ] **AC-1（P0-1）**：精确 73 份纯运行期 `rfc395-*` 归入 `core`，`migration` 剩余 403 份（≥ 300），`CORE_MIGRATION_SMOKE` 保持 3 份，PG-only 早退文件（含 `rfc395-af1-hosted-installation`）与 `rfc395-v2-generic-fixtures` 全部留在 `migration`，`rfc627` / `rfc631` / `rfc634` / `rfc690` 全绿。
- [ ] **AC-2（P0-7）**：`run-system-mocks-tests.ts` 2 车道全部 22 份单测 `--randomize` 通过；`run-postgresql-gate.ts` 保留 2 份同进程双引擎对比双跑、其余 15 份跳过重复 SQLite；`bun run sync:backend-pool -- --check` 通过且 `rfc629-ci-optimization-invariants.test.ts` 全绿。
- [ ] **AC-3（P0-6）**：`ci-work.yml` 13 作业（1 台 macOS runner 完成缓存复用构建 + 隔离 smoke + 23 份 `os-core`），`&e2e-steps` 零改动，`ci.yml` / `ci-timings.yml` / `workflow-source.ts` / `refresh-e2e-timings.ts` 与全部拓扑/刷新测试全绿且向后兼容历史 14 作业与 2 分片记录。
- [ ] **AC-4（P0-2）**：2 份 `rfc626` 复合文件完整通过 SQLite（8 场景含 `code-history`）与 PostgreSQL（7 场景含 `set-aside`）真实 `automaticUpgradeDirect`、分阶段 FK、联合 oracle 与全部业务操作验证，`rfc626-release-upgrade-fixtures.test.ts` 锁死全 15 组覆盖。
- [ ] **AC-5（P0-3）**：`census.ts` 共享语料缓存生效且负控夹具走新鲜解析；`cachedSourceUnit` 未进入 `CORPUS_ENUMERATION_CALLEES`；`rfc317-*`、`guard-manifest.json`（零改动）与迁移后的 AST 守卫全绿。
- [ ] **AC-6（P0-4）**：`eachProvider.ts` `resetBetweenTests: false` 在 SQLite 与 PG 均对齐 bootstrap 并保留 app 清理；`rfc633-statistics-oracle-*` 全部 22 条用例在 SQLite 与 PG 上全绿且不可变 `WORLD` / `buildWideWorld` 各只投影 1 次/引擎。
- [ ] **AC-7（P0-5）**：`e2e/shared-basic-fixture.ts` 通过 `rfc254-e2e-node-runtime-guard.test.ts`（120s worker 超时），迁移的默认 `basic` E2E 规格在编译 E2E 二进制上稳定通过且每测试触发 `captureRouteHits`。
- [ ] **AC-8（P1-8 & P1-10）**：`build:binary:cli`、`AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR`、`AW_BACKEND_CLI_BINARY`（`startMode` fail-closed 保护）、`shared-sqlite-release-matrix`、`sourceManifest.ts` 字节短路、`rfc395-production-source-manifest`、11 份 `rfc395-q3-phase-*`（独立 `VersionedSourceReader` + 独立目标库并发）与 21+ 份 `rfc398-auto-upgrade-resume-*` 在 SQLite 与 PG 上全部通过。
- [ ] **AC-9（P1-9）**：`tier=all` 启用 `shared-pg-inmemory` 与 `shared-pg-app`（含 `sharedAppPool: true`）、6 条门控 + `tainted` DDL/异常淘汰 + 单/多 worker 前缀删库清理；`BACKEND_FULL_SHARDS=16` 与 `HISTORICAL_BACKEND_FULL_SHARDS=[20,44]` 通过全部测试。
- [ ] **AC-10（托管 CI）**：exact SHA 推送至 `main` 后，托管 GitHub Actions 主 CI 全绿，实测数据记入 `acceptance.md`。
