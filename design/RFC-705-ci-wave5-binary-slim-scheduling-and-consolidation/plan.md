# RFC-705 Implementation Plan

- **状态**: Done (2026-12-15; 详见 [acceptance.md](./acceptance.md))
- **修订**: v3（已对齐设计门 r1/r2 全部修订清单）
- **关联**: [proposal.md](./proposal.md) | [design.md](./design.md)
- **硬规则**: 严格遵循 `AGENTS.md`——先完成 Phase 0 设计门，再一次性写完全部 Phase 1–3 生产代码、工作流与测试用例（开发期间仅做读码与静态检查），最后集中进入 Phase 4 功能验证与实现门。

---

## Phase 0 — 设计文档与独立功能设计门
- [x] 完成 post-RFC-704 全通道定量审计与关键源码核对
- [x] 撰写 `proposal.md` / `design.md` / `plan.md` 并在 `design/plan.md` 与 `STATE.md` 登记 `In Progress`
- [x] 按设计门 r1/r2 全部意见修订三文档至 v3
- [x] 通过独立只读功能设计门 v3（`research` subagent，0 P0/P1/P2）

## Phase 1 — Wave 1 实施（T1a–T1e，不跑功能验证）
- [x] **T1a**: `packages/backend/src/platform/persistence/schema/history/artifacts.ts`、`scripts/build-binary.ts`（含 `cliOnly` 与全量 `finally` 清理 + `SQLITE_MIGRATION_BUNDLE_DIGEST`）、`packages/backend/src/embed.generated.ts`、`packages/backend/src/embed.ts`、`packages/backend/tests/build-binary-virtual-embed.test.ts`
- [x] **T1b**: `e2e/rfc396-graph-care-repair.spec.ts`、`e2e/runtime-scenario-matrix.spec.ts`、`e2e/runtime-scenario-matrix-claude.spec.ts`、`e2e/rfc294-webhook-runtime-failures.spec.ts`、`e2e/rfc294-webhook-runtime-failures-claude.spec.ts`、`e2e/helpers/rfc294WebhookRuntimeFailures.ts`、`.github/workflows/ci-work.yml`（`e2e-daemon-bin-v1` 专用于 `E2E_ONLY` + 新增 `prod-and-e2e-bin-v1` 必跑烟测）
- [x] **T1c**: `packages/frontend/tests/weightedShardLogic.ts`（泛型保护 + 按 project 洗牌 + 分层 LPT）、`packages/frontend/tests/timingReporter.ts`（`prepare+collect+setup+duration` 不含 `environmentSetupDuration`）、`.github/workflows/ci-work.yml`（`vitest-fs-cache` 分片与只读 restore）
- [x] **T1d**: `scripts/ci/e2e-shards.ts`（`FULL_SHARED_FIXTURE_AFFINITY_GROUPS` + 可选 `fixtureGroups` 单 tier 聚合）、`scripts/ci/plan-e2e-shards.ts`（静态发现 `./shared-*-fixture` 家族）、配合 `playwright.ci.config.ts`
- [x] **T1e**: `scripts/ci/backend-shards.ts`（提升 `MEMORY_HEAVY_BACKEND_TEST_FILES`、排除钉片、`tier=all`）、`scripts/ci/run-backend-shard.ts`（重导出 + `appCorpus` 上限 2 + 目标 55）、`scripts/depcheck.ts`（确定性 tsconfig + `--cache`）、`scripts/ci/run-postgresql-gate.ts`（`t=0` 重型槽位 + `dualEngine`/`sharedBatch` 安全批跑 Pair a/b，保 7 份共享池）、`.github/workflows/ci-work.yml`（Lint Lane 1 + `lint-caches-v2`，保留 `pg-probe.mjs` 并行冷编 `matrix-opencode` + CLI）、同步 `rfc704-ci-wave4-consolidation.test.ts:185-187` 与 `root-test-entrypoint.test.ts:296-317`

## Phase 2 — Wave 2 实施（T2a–T2e，不跑功能验证）
- [x] **T2a**: `conversion/staging.ts`、`rfc395V1Harness.ts`、`releaseUpgrade/{upgrade,rfc626,build,data}.ts`、`rfc395Q3SwitchHarness.ts`、`legacy/postgresqlMigrationSequence.ts`、`supportedSources.ts`（经 `postgresqlUpgradeStatementSql` + `SET LOCAL search_path` 增量编译）、`freeze/sourceManifest.ts`、`rfc395SourceManifestFixture.ts`、`bootstrap/epochMigration.ts`（闭包记忆化）、`migrationsFolder.ts`（去 `^sha256:` + 原子临时目录 `renameSync`）、`rfc395V3Harness.ts`（复用唯一 `openV3SqliteDatabase`）、纯 SQLite Q3 夹具与 Q3 3→6 按 provider 拆分（同步 `rfc395-ci-partitions.test.ts` 与 `rfc691`）、`rfc602-code-history-index-upgrade.test.ts`（`describeR2Providers(..., 'truncate')`）、`rfc398-rfc349-finalize.test.ts`、`rfc395-restore-epoch-routing.test.ts`
- [x] **T2b**: `packages/backend/tests/helpers/backendBatchPurityAnalyzer.ts`、`scripts/sync-backend-shared-pool.ts`（新字段可选兼容 `rfc690`）、`scripts/ci/backend-shared-pool.ts`、`scripts/ci/run-backend-shard.ts` 启用 `PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_FILES` + 5 份 `ensureMinDefaultTimeout` + 安全重构可入池 PG 文件（`rfc395-v3-hosted-job` 等；5 份结构隔离保持不动），同步 `rfc704-ci-wave4-consolidation.test.ts:135-156` 与 `rfc629-ci-optimization-invariants.test.ts:3356-3377`
- [x] **T2c**: 静态冻结工具目录优化（零新单例）、6 处守卫/黄金修复（`goldenDbSnapshot.ts` + `workgroupTaskRoomGoldens.ts` 保留 Drizzle 查询、`packages/backend/tests/helpers/model/directReads.ts` 保 `raw-sql`、`rfc671/668/669`、`rfc425-execution-authority-deployment.test.ts`、`test-suite-policy.test.ts`、`rfc629-ci-optimization-invariants.test.ts`）、`rfc629-shared-program-guards.test.ts` 前端根剪枝（留 `.d.ts`/`declare module`）+ 迁入 `rfc199` 实时语料检查（`rfc400` 已具备窄根剪枝与虚拟 `CompilerHost`）、`rfc349-null-ordering-parity.test.ts` 单 Program 化、`rfc396-verification` / `rfc213-restore` / 12 份 S15 黄金序列化优化（`rfc396-mr-bridge` R24 用例写入并提交 git 故维持独立夹具）
- [x] **T2d**: `packages/backend/tests/helpers/testGit.ts` + 12 份 git 单测入池、Core 只读迁移缓存白名单、作用域隔离改造（`plugins-http.test.ts` 含可变单例 `filePluginInstallation.ts` 与 `PATH` 改写故维持隔离）、零 PG 依赖严格字面量端口 `0` 的 `SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES`（不碰 `rfc210-alternates.test.ts` 与 `dev-reload.test.ts`）
- [x] **T2e**: `packages/system-mocks/src/runtime/mode-intent.ts`（统一解析 `INTENT.md`/prompt 标记覆 `workflow`/`update`/`questions`/`mountRequests`）+ `e2e/shared-intent-fixture.ts` + 5 份 intent spec + `rfc250-interaction-integrity`（保持 `rfc354-nested-frames-ui` 与 `oidc-provisioning-refusals` 独立）；Frontend 12 份文件逐文件消除 hoisted `vi.mock` 后移出 `domIsolatedFiles`（38→26，经 `analyzeFrontendDomSharedPurity` 0 违例，同步全部 5 处下限守卫：`rfc624`/`rfc629`/`rfc691`/`rfc700`/`rfc704`）+ 5 份 `*-split-page` 轻量 `<Outlet />` 根（`ux-source-ratchets.test.ts` 已具单遍索引）

## Phase 3 — Wave 3 与 T4 契约套件（不跑功能验证）
- [x] **T3a**: `scripts/release-upgrade/lib/binaries.ts`（Windows `.exe` 尾缀安全原子化 `resolveRuntimeShim`）、`scripts/release-upgrade/verify.ts`（错误隔离串行预热非 unsupported 旧版与 intermediate + `--concurrency` + 确定性结果序）、`.github/scripts/release-upgrade.ts`（新增 `--shard <k>/<n>`）+ `.github/scripts/release-upgrade.test.ts`、`.github/workflows/release-upgrade-nightly.yml`（`l1-start` 4 分片独立产物名、`verify` `pg16` 目录缓存、tmpfs、`fetch-depth`）
- [x] **T3b**: `.github/workflows/e2e-full-nightly.yml`（同时上传 `e2e-shard-plan.json` 与 `e2e-timings.json`）+ `scripts/ci/workflow-source.ts`（`resolveFullNightlyE2ESource` + `build-cli` `allowedPopulations`）+ `scripts/ci/refresh-e2e-timings.ts` & `scripts/ci/refresh-backend-timings.ts`（`FULL_NIGHTLY_E2E_TIMING_SOURCES` + `full-nightly` 增量合并）+ `.github/workflows/ci-timings.yml`（同步 `root-test-entrypoint.test.ts` 与 `ci-e2e-timing-refresh.test.ts`）、`.github/workflows/e2e-webkit-nightly.yml`（带 Playwright `LD_LIBRARY_PATH` 的 fail-closed `ldd` 检查）、`.github/workflows/git-protocols-e2e.yml`（重叠 `seed-gitea.sh`）、`.github/workflows/backend-full-nightly.yml` & `.github/workflows/backend-macos-nightly.yml`（`build-cli` `actions/cache@v6` + `upload-artifact@v6` / `download-artifact@v8` 分发与跨分片 SQLite 模板回退键）
- [x] **T4**: 运行 `bun run sync:backend-pool -- --tracked-only` 刷新池清单；编写 `packages/backend/tests/rfc705-ci-wave5-consolidation.test.ts` 并登记到全部元守卫/契约/覆盖率账本

## Phase 4 — 集中本地验证与独立实现门
- [x] 全部静态检查通过（`typecheck`、`lint`、`lint:repo-ui`、`lint:promises`、`depcheck`、`format:check`、`format:check:repo-ui`、`sync:backend-pool -- --tracked-only --check`）
- [x] 单二进制压缩构建实测 + 后端全量契约/守卫/Core/Migration 集中验证 + 真实 Docker PG17 增量参考目录 0 差异实测
- [x] Frontend Vitest `--sequence.shuffle` 与 Playwright E2E 受影响套件验证
- [x] 通过独立只读功能实现门（`research` subagent，0 P0/P1/P2）

## Phase 5 — 托管 CI 验证、Timings 刷新与关单
- [x] 按精确路径提交（不碰 `docs/audit-backlog.md`，带 `Co-Authored-By: Antigravity <noreply@google.com>`），推送 `origin/main`
- [x] 托管 Full CI、辅助工作流（`windows-platform`、`visual-regression-nightly`、`maintenance-soak-nightly`、`ci-timings`）与关键 Nightly（`release-upgrade-nightly`、`e2e-full-nightly`、`backend-full-nightly` 等）验收完成
- [x] 回填刷新后的 timings 基线，落档 `acceptance.md`，更新 `proposal.md`/`design.md`/`plan.md`/`design/plan.md`/`STATE.md` 为 `Done` 并推送收口提交确认最终 CI 全绿
