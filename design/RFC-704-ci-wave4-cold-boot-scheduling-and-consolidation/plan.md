# RFC-704 Plan: 后 RFC-700 CI 第四波零防护降级冷启消除、全通道调度与深度用例合并

- **Status**: Done (2026-12-15; 详见 [acceptance.md](./acceptance.md))
- **Date**: 2026-12-14
- **Execution Discipline**: 严格遵守 `AGENTS.md` 硬规则 —— 独立只读功能设计门 v2 通过后，一次性完成全部 Wave 1 + Wave 2 + Wave 3 生产/测试/配置实现与完整契约用例编写，再集中进行本地功能验证、独立只读功能实现门复核与主线 CI 闭环（绝不边写边跑验证循环）。

## 任务分解

### Wave 1 — 调度均衡、冷启冗余消除、全通道池化与管线缓存
- **RFC-704-T1a**: `run-backend-shard.ts`（`isolated-pg >= 5s`/未知拆单、`SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES = 2`、默认权重 `30_000`、Core `isolated` `2*workers` 细桶、`shared-sqlite-app` 语料重型切块）+ `backend-shards.ts`（`appCorpus → Shard 3`、`inmemCorpus → Shard 4` 含空片兜底、`migration` timings overlay）+ `ci-work.yml` / `ci-timings.yml` / `refresh-backend-timings.ts` / `compose-backend-timings.ts` / `classify-ci-changes.ts`（Full CI Migration timings 自动闭环 + 仅下行非截断步变 EWMA，同步 `ci-backend-timing-refresh.test.ts:499,738` 与 `rfc634:311-326`）。
- **RFC-704-T1b**: `persistenceHead.ts`（记忆化 `persistencePostgresqlCatalogs` / `postgresqlCatalogLoader` / 惰性 `persistenceCatalogCache`）、`databaseProviderRuntime.ts`（`installed >= head` 跳过 `binding.history?.()`）、`epoch1/bundle.ts` + 仅 SQLite-only 调用方（`offlineSourceUpgrade.ts:94`、`releaseUpgrade/{source,build}.ts`、`rfc398FrozenSqliteFixture.ts`，不改 `supportedSources.ts`/`artifactSourceReader.ts`，单一 `histories` Map 含并发升级与失败隔离清理）、`epochMigration.ts`（`options.env` + `isAbsolute` + 先校验 345 文件的 `bun:jsc` + SHA-256 SQLite manifest 磁盘缓存）+ `autoUpgradeSessionLock.ts` / `epochMigrationAuto.ts`（`200ms` 轮询）+ `rfc398AutoUpgradeResume.ts`（`SQLITE_RESUME_CONCURRENCY = 5`）。
- **RFC-704-T1c**: 导出带 per-command `env` + SQLite 三重门控 + `--timeout=30000` 的 `partitionBackendCoreExecutionChannels`，接入 `run-backend-file-list.ts`（`windows-platform.yml` 启用 `--shared-pool`，同步 `rfc634:534-563`）与 `run-backend-frontend-contract-tests.ts`（同步 `rfc631:341-348`）。
- **RFC-704-T1d**: `e2e-shards.ts` + `plan-e2e-shards.ts` + `playwright.ci.config.ts` 新增显式 `{ coalesceSingleProject: true }`（对 `OS_CORE` 合并为单 project 保持 4 参兼容 `rfc635:115-168`）+ `commit-push` 亲和捆绑。
- **RFC-704-T1e**: `ci-work.yml`（Lint Lane 4、Core 分片只读挂载 `AW_BACKEND_CLI_BINARY`）+ `scripts/build-binary.ts`（`--daemon-worker` 隔离 `tempCwd` 子进程并行编译，保持 `root-test-entrypoint` Windows 缓存与 `ci-design-link-selection` 不动）+ `maintenance-soak-nightly.yml` / `rfc338-maintenance-soak.ts`（`--prepared-db-cache` + `zstd` 缓存）+ `backend-macos-nightly.yml`（三件套缓存）+ `visual-regression-nightly.yml`（保留无条件 `install-deps` 字体一致性 + `--workers=2`）。

### Wave 2 — Core 守卫/黄金/隔离收编、Frontend `dom-isolated` 减半与 E2E 共享夹具
- **RFC-704-T2a**: 13 份 S15 边界守卫 + `errorCategoryCensus`/`rfc662` + `tableOwnership.ts` + `rfc678` + `directReads.ts` + Top 手写遍历归并 `census.ts`；`backendBatchPurityAnalyzer.ts` 池无关单遍 `FilePurityFacts`（零差异等价）+ `rfc629-ci-optimization-invariants.test.ts` 补 4 缓存与 `src/` 预过滤 + 新增 `SQLITE_INMEMORY_CORPUS_CLUSTER_FILES`。
- **RFC-704-T2b**: `goldenDbSnapshot.ts`（含 `serializeRow` 回调与 `<=64` 分块 `UNION ALL EXISTS`）优化全部 12 份 S15 黄金助手 `dump()`；优化 `rfc690` `backendTestUnits` 与 `rfc376-report` 同 SHA 缓存；`daemon-start`/`cli`/`rfc395-boot-drift-guidance` 接入 `resolveBackendCliCommand()`；收回 ~28 份低摩擦 Core 隔离文件（避让并发 `rfc396-current-evidence-git.test.ts`）。
- **RFC-704-T2c**: `weightedShardLogic.ts` `dom-isolated` 建壳底数（同步 `rfc635:993-996`）；`useWebSocket.ts:resetWebSocketPoolForTest()` + `setup.ts` 清理（含 `resetPresence` 与 `setGatewayReloadForTest(() => window.location.reload())`，同步 `rfc629:1961,2006,2900`）+ `MindmapCanvas.tsx` `MindmapCanvasOverrideContext` + `memoryRouter.tsx` 收编 ~41 份进 `dom-shared`（保持 4-project 拓扑、`domIsolatedFiles: 84 → ~43`，避让并发 `rfc396-graph-workspace` / `review-multidoc-view`，同步 `rfc624`/`rfc629`/`rfc691:558`/`rfc700` 下限 `>= 30`）+ ~20 份纯 `.test.ts` 迁入 `source-guards`（避让并发 `tab-callsite-contract.test.ts`）。
- **RFC-704-T2d**: E2E 慢 Spec 优化（`repo-group-launch`/`main`/`focus-ring-clip`/`a11y`/`task-lifecycle-states`/`commit-push-rejection`）+ 直接入现有夹具 3 份 + 新增 3 套零协议冲突共享夹具（`sharedWorkflowMatrixTest` 3 份、`sharedDevelopmentTest` 4 份、`sharedWorkflowAclTest` 2 份）。

### Wave 3 — Migration PG 深度提速 + Core 剩余超级单文件算法优化
- **RFC-704-T3a**: Q3 池化 PG truncate 库 + 模板源库 + 并发 4；7 份 V2V3 + 2 份 `PG_ISO` 显式补 `{ initialSourceVersion: 'head' }`；`postgresqlSourceReader.ts` 整数序号 `UNION ALL`（含空短路）+ 复用 `fingerprint.postgresqlMajor`；`rfc395FixtureGeneration.ts` CTE `computePgDdlFingerprint`；`rfc602` `installFixture`+`truncate`；收编经核实纯净 `PG_ISO`（6 份 `v3-switch-*` + `rfc395V3SwitchJourney` 审计 + `rfc395-v3-template-and-truncate-parity` + `rfc395-boot-rule-coverage` 与 4 份纯单测 → `PURE_SQLITE`，同步 `rfc700:640-647,695-705`，保持 `crash-matrix`/`hosted-job`/`DROP SCHEMA` 隔离）；并行化 `rfc395-production-source-manifest` 与 `rfc625-source-manifest-native`。
- **RFC-704-T3b**: `transactionEffects.ts` 零漏报自顶向下 621 `scopes` 可达遍历（含 `callablePropertyAliasNames`、`contextualFuncImplsByPortSymbol`、动态 `child_process.d.ts` 提取，验收逐项精确相等）；`statisticsOracle.ts` 预言机侧 `sources.calls` 读穿缓存。

### 契约用例与集中验证收口
- **RFC-704-T4**: `sync-backend-shared-pool.ts` 补 `--tracked-only`；编写 `packages/backend/tests/rfc704-ci-wave4-consolidation.test.ts` 并登记至 CI 契约清单。
- **RFC-704-T5**: 集中本地功能验证（静态门 + 全量相关 SQLite/PG17/Playwright/Vitest）→ 独立只读功能实现门复核 → 精确路径提交推送 `main` → 追踪 Full CI / `windows-platform` / `ci-timings` 全绿 → 落档 `acceptance.md`、刷新 timings 基线并转 `Done`。
