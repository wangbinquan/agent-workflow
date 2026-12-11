# RFC-690 技术设计（v2 — 吸纳功能设计门 B1–B8 & S1–S8 全量修订）

## 0. 目标架构对齐（RFC-294 总纲）

本 RFC 属 CI 编排、测试基础设施、测试夹具与零降级用例合并工程，严格遵守 `design/RFC-294-backend-layered-target-architecture/` 分层边界及 `rfc546` / `rfc673` 模块可变单例与 `rfc653` 事务副作用门：

- **生产源码触点清单（仅 1 处，零新增可变单例、零新增跨层依赖、零触碰 `routes/` / `services/` / 模块业务域）**：
  1. `packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts`：在 `loadOperationSourceManifest`（L326-335）中，当 `cache.read(name)` 返回字节且调用方未禁掉 Layer A 内存缓存（`memoryCache !== null`）时，若既有 `referenceCatalogMemoryCache`（L30）已缓存对应 `${chainDigest}:pg${major}` 的已验签 `ReferenceCatalogs`，且既有 `referenceCatalogSerializedCache`（L31）已存有其规范 `Buffer`，先执行字节级精确比较 `expectedBuf.byteLength === bytes.byteLength && expectedBuf.equals(bytes)`；命中则直接复用已验签对象，跳过重复 37 MiB `JSON.parse` 与深度对象构造；任何 1 字节差异或缓存未命中均原样落入 `parseAndVerifyReferenceCatalogs(bytes, chainDigest, major, versions)`（并在验签通过后写回 `memoryCache`）。**不新增任何模块级 `Map`/`Set`/`let`**，满足 `rfc546` 与 `rfc673`。
- **环境变量登记（`docs/env-flags.md`）**：
  - 本 RFC 不在 `packages/backend/src` 或 `packages/shared/src` 新增任何 `AW_*` / `AGENT_WORKFLOW_*` 读取点（零触发 `rfc284-env-flags-registry.test.ts` 新增要求）；
  - 测试与 CI 基础设施新增的 4 个环境变量均登记于 `docs/env-flags.md` 测试加速开关节，保持文档单一事实源：
    1. `AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR`（仅 `packages/backend/tests/helpers/releaseUpgrade/build.ts` 读取）：内容寻址只读 epoch-1 SQLite 发布基线模板缓存目录，可安全挂载 `actions/cache@v6`；未设置时回退 `AW_TEST_FIXTURE_CACHE_DIR`。
    2. `AW_BACKEND_CLI_BINARY`（仅 `packages/backend/tests/helpers/releaseUpgrade/daemon.ts` 与 `rfc398AutoUpgrade.ts` 读取）：预编译的 `IS_EMBEDDED=true` 后端 CLI 二进制路径，用于加速 `in-process` 模式矩阵 daemon/doctor 及 `rfc398` 自动升级子进程（`AW_RELEASE_UPGRADE_MODE=start` 的 `startMode.ts` 显式传 `forceSource: true` 且检测到 `AW_RELEASE_UPGRADE_START_INPUT` 时 fail-closed 强制走源码 `bun run src/main.ts`）。
    3. `AW_TEST_PG_SHARED_BATCH`（仅 `packages/backend/tests/helpers/eachProvider.ts` 与 `scripts/ci/run-backend-shard.ts` 协作使用）：`=1` 时在同进程非隔离双引擎批跑中对满足 6 条前置条件的标准单库 `describeEachProvider` 复用进程内 PG 库池。
    4. `AW_TEST_PG_SHARED_BATCH_PREFIX`（仅 `eachProvider.ts` 与 `run-backend-shard.ts` 协作使用）：为当前批次子进程分配唯一 PG 数据库名前缀（如 `aw_pg_sb_<pid>_<unitIdx>_`），供 `run-backend-shard.ts` 在 unit 结束与外层 `finally` 确定性清理全部池化库。
- **零偏离项**：不修改 `architecture/guard-manifest.json`、不删减 `architecture/e2e-capability-ledger.json` 条目、不改动任何产品 schema 或业务模块代码。

---

## 1. Wave 1：分层收窄、三个小修与 macOS 作业合并

### 1.1 T1（P0-1）：精确固化 `CORE_RFC395_RUNTIME_FILES`（73 份，修复 B1）

- **全量盘点账目（251 份顶层 `packages/backend/tests/rfc395-*.test.ts`）**：
  - `CORE_MIGRATION_SMOKE`：精确 **3 份**（保持不动，锁定于 `rfc627-backend-shard-planner.test.ts:51-65` 与 `rfc631-ci-batch-and-tiering.test.ts:70-74`）；
  - 保留在 `migration`：**175 份**（涵盖全部 173 份含迁移/历史/切换/R2/Q1Parity/V1/V2/V3 依赖或 `rfc395-v2-generic-fixtures.test.ts` 的文件，外加 **2 份无迁移导入但含 PG-only 早退** 的文件：`rfc395-af1-hosted-installation.test.ts` 与 `rfc395-harness-stable-seed-reset.test.ts`）；
  - 迁入 `core` 的 **`CORE_RFC395_RUNTIME_FILES`：精确 73 份**（251 = 3 + 175 + 73，账目逐份闭合；迁移层 476 − 73 = **403 ≥ 300**）。
- **精确 73 份成员清单（逐文件验证零迁移夹具导入、零 PG-only 早退）**：
  - `rfc395-a2-{checkpoint-ports,repository-surface,subject-call-closure,task-creation,task-definition,task-subject}.test.ts`（6）
  - `rfc395-a3-{consumed-inputs,grouped-writes,identity-mint,operational-sweep,site-regressions,sites-a}.test.ts`（6）
  - `rfc395-a4-{clarify-model,content-adapters,content-codecs,skill-bytes}.test.ts`（4）
  - `rfc395-a5-{reference-collectors,reference-ports,reference-writers}.test.ts`（3）
  - `rfc395-a6-{atomic-apply-scenes,atomic-apply,maintenance-runner}.test.ts`（3）
  - `rfc395-a7-{horizontal-participants,horizontal-queries,owner-queries,participants}.test.ts`（4）
  - `rfc395-bfa2-storage-access.test.ts`、`rfc395-boot-drift-guidance.test.ts`、`rfc395-clarify-target-concurrency.test.ts`、`rfc395-d13-node-run-write-columns.test.ts`、`rfc395-d4-handler-lineage.test.ts`、`rfc395-database-defaults.test.ts`、`rfc395-demo-template-only.test.ts`、`rfc395-fin-owner-queries.test.ts`、`rfc395-ii-pre-architecture-lock.test.ts`、`rfc395-instr-capability.test.ts`、`rfc395-maintenance-soak-dataset.test.ts`、`rfc395-n-legacy-identity.test.ts`、`rfc395-n-slot-key.test.ts`、`rfc395-neutral-tables.test.ts`、`rfc395-o1-source-control-task-ports.test.ts`、`rfc395-o2-cross-context-ports.test.ts`、`rfc395-o3-owner-facts.test.ts`、`rfc395-postgresql-harness-lifecycle.test.ts`、`rfc395-publication-target-recovery.test.ts`、`rfc395-q1-archive-wire.test.ts`、`rfc395-q1-surface-projection.test.ts`、`rfc395-q3-cost-retention.test.ts`、`rfc395-query-helpers.test.ts`、`rfc395-query-surface.test.ts`、`rfc395-r1-negative-compilation.test.ts`、`rfc395-run-mint-identities.test.ts`、`rfc395-run-restrictions.test.ts`、`rfc395-run-row-presence.test.ts`、`rfc395-run-write-atomicity.test.ts`、`rfc395-schema-dsl.test.ts`、`rfc395-schema-invalid-contributions.test.ts`、`rfc395-session-table-binding.test.ts`、`rfc395-target-model-builders.test.ts`、`rfc395-task-aggregate-races.test.ts`、`rfc395-task-aggregate-write.test.ts`、`rfc395-task-facet-target.test.ts`、`rfc395-task-row-parity.test.ts`、`rfc395-w0-archive-contracts.test.ts`、`rfc395-w0-content-contracts.test.ts`、`rfc395-w0-task-contracts.test.ts`、`rfc395-w0-test-database-types.test.ts`、`rfc395-w2fix-nb-regressions.test.ts`、`rfc395-wave2-followup-composition.test.ts`、`rfc395-wave2-followup-review-content.test.ts`、`rfc395-wave2-followup-skill-binding.test.ts`、`rfc395-wave2-plugin-retention.test.ts`、`rfc395-workgroup-clarify-continuation.test.ts`（47）
- **双保险守卫（`rfc690` 新增 + 补强 `rfc627-backend-shard-planner.test.ts`）**：
  - `isMigrationTierTest(path)` 在 `CORE_MIGRATION_SMOKE_SET.has(path)` 之后排除 `CORE_RFC395_RUNTIME_FILES_SET.has(path)`；
  - 新增静态守卫断言 `CORE_RFC395_RUNTIME_FILES` 中**零**文件包含 `provider !== 'postgresql'`、`provider === 'sqlite') return`、任何 `rfc395V[123]`/`rfc395Q3`/`rfc395R2`/`rfc395Q1Parity`/`epochMigration`/`epochSwitch`/`schema/history`/`migration/` 导入，且断言 `rfc395-af1-hosted-installation.test.ts`、`rfc395-harness-stable-seed-reset.test.ts`、`rfc395-r2-target-history.test.ts`、`rfc395-v2-generic-fixtures.test.ts` 均留在 `migration`。

### 1.2 T2（P0-7）：system-mocks 退化修复、PG 门去 SQLite 重复、共享池 AST 自动同步

#### T2a：`scripts/ci/run-system-mocks-tests.ts`
- 保留 `partitionSystemMockTests` 导出；新增 `partitionSystemMockLanes(files)` 返回 2 条车道：
  - **Lane 0（隔离服务车道，2 份）**：`tests/dev-auth.test.ts`、`tests/dev-startup.test.ts`（执行 `bun test --isolate --randomize` + 独立 `TMPDIR`）；
  - **Lane 1（共享无状态车道，其余 20 份）**：执行 `bun test --randomize` + 独立 `TMPDIR`（零 `mock.module`，单进程消除 20× VM 冷启，降低 4 核 `lint` CPU 争抢）。
- 保持 CLI 零第三方依赖，兼容 `packages/system-mocks/package.json:29`。

#### T2b：`scripts/ci/run-postgresql-gate.ts`
- 导出 `POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES`（经全量 17 份实查确认精确 2 份同进程 SQLite vs PG 对比文件）：
  1. `packages/backend/tests/architecture/rfc359-w5-composition-root-route-surface.test.ts`
  2. `packages/backend/tests/rfc311-perf-guards.test.ts`
- 新增纯函数 `buildPostgresqlGateFileEnv(file, slotEnv, baseEnv)`：
  - 若 `POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES` 包含 `file`，或 `baseEnv.AW_TEST_PROVIDERS?.trim()` 非空（修复 M1：与 `eachProvider.ts:187` 一致，不把空串误判为显式覆盖），保持 `slotEnv` 原样；
  - 否则返回 `{ ...slotEnv, AW_TEST_PROVIDERS: 'postgresql' }`。
- `buildPostgresqlSlotEnv` 签名与返回键保持向后兼容，`assertNoSkippedRealPostgresql` 继续 fail-closed，`rfc359-w8-ci-dual-engine-wiring.test.ts` 保持全绿。

#### T2c：抽出共享纯 AST 判定器 + 自动同步 `scripts/ci/backend-shared-pool.ts`（修复 S2）
1. 将 `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts` 中的全部纯 AST 判定器、常量与传递闭合函数抽取至非测试助手 **`packages/backend/tests/helpers/backendBatchPurityAnalyzer.ts`**，`rfc629-ci-optimization-invariants.test.ts` 导入并原样再导出，不删减任何断言或负控夹具。
2. 同步补全 3 张静态检测表（S2）：
   - `usesCorpus` 识别集纳入 `backendTestUnits` 与 `repoTsFiles`（**不含**单文件读取器 `cachedSourceUnit`）；
   - `BACKEND_FS_OR_WALK_CALLS` / `hasDirWalk`（`rfc629:1351-1363, 1624-1635`）纳入 `repoTsFiles` 与 `cachedSourceUnit`；
   - `detectBackendTestsDirWalker`（`rfc629:4537`）纳入 `backendTestUnits` 以及针对 `packages/backend/tests` 的 `repoTsFiles(...)` 调用。
3. 在 `scripts/ci/backend-shared-pool.ts` 新增第 8 个导出数组 **`SQLITE_APP_CORPUS_CLUSTER_FILES`**（严格为 `SQLITE_APP_BATCH_POOL_FILES` 的子集，收纳其中使用 `backendUnits` / `backendTestUnits` / `repoTsFiles` 的文件，供 `run-backend-shard.ts` 在零 AST 运行时成簇切块，不影响 `SHARED_CORPUS_CLUSTER_FILES ⊆ SHARED_BATCH_POOL_FILES` 的 `rfc629:1901` 锁）。
4. 新增 **`scripts/sync-backend-shared-pool.ts`**（放在 `scripts/` 外置，零改动 `scripts/ci/*.ts` 分区锁与 no-install 约束）+ 根 `package.json` 脚本 `"sync:backend-pool": "bun scripts/sync-backend-shared-pool.ts"`，支持默认写入与 `--check` 校验。

### 1.3 T3（P0-6）：合并 `build-binary-macos` + `e2e-macos`（修复 B2 & S8，3 → 1 台 macOS runner）

- **零扰动结构设计**（保持 Linux `e2e` 与 `e2e-windows` 的 `&e2e-steps` 逐字不变！）：
  1. **`.github/workflows/ci-work.yml`**：
     - 删除独立作业 `build-binary-macos` 及其 `workflow_call.outputs.build-binary-macos`。
     - Linux `e2e`（L1283）与 `e2e-windows`（L1472）的 `&e2e-steps` / `*e2e-steps` **完全不改动**——100% 保持 `root-test-entrypoint.test.ts:685-739`（slim install）、`1026-1029`（`e2e` 不含 `bun install -g opencode-ai@`）以及 `rfc319-ci-topology.test.ts:92-121`（`Run e2e (shard` 之后精确 4 次 `bun run e2e --` 调用）！
     - **`e2e-macos`**（无 `needs:`，立即与后端/前端/lint 并发启动；`strategy.matrix: { os: [macos-latest], shard: [1], shards: [1] }`；`timeout-minutes: 25`；`AW_E2E_WORKERS: '3'`、`AW_E2E_TIER: os-core`）采用专属自包含步骤（全步骤显式声明 `shell: bash` 满足 `root-test-entrypoint.test.ts:852-884`）：
       1. `actions/checkout@v5` + `oven-sh/setup-bun@v2` (`1.4.3`)；
       2. 复用全部三项构建缓存（`actions/cache@v6`）：`frontend-dist-cache` + `frontend-dist-valid`、`mocks-cache`、`e2e-daemon-cache`（`E2E_ONLY`）；
       3. 条件 slim / full Bun 缓存与安装（命中 `frontend-dist-valid` 走 `--filter '!@agent-workflow/frontend'`，未命中走全量 `bun install --frozen-lockfile`，修复 B2 #1）；
       4. 单次内联构建 + 隔离 `PATH` 生产 smoke（修复 B2 #2/#3/#4）：
          - 复用与 `&build-binary-steps` 相同的单次构建分支（`E2E_ONLY` 缓存命中跳过或走 `--e2e-only`，常规模式只执行**一次** `bun run build:binary:e2e -- --reuse-frontend-dist --reuse-cached-mocks`，已同时产出生产二进制与 E2E 二进制）；
          - 非 `E2E_ONLY` 时在独立临时目录 `BUN_INSTALL="$RUNNER_TEMP/opencode-smoke"` 内安装 `opencode-ai@latest` 并在子 shell 中设置局部 `PATH` 执行 `"$bin" version` 与 `"$bin" doctor`，退出子 shell 后绝不污染后续 E2E 的 `PATH`；
          - `chmod +x dist/agent-workflow-e2e-* dist/stub-opencode-* dist/system-mock-tool-*`（零上传下载往返！）；
       5. Playwright 版本解析 + `actions/cache@v6` 浏览器缓存 + 条件 `bunx playwright install --with-deps --only-shell chromium`；
       6. 调用 **`bash scripts/run-e2e-shard.sh`**（位于 `scripts/` 而非 `scripts/ci/*.ts`，执行与 `ci-work.yml` 完全相同的 `--list --reporter=json --project=chromium --grep-invert "$AW_E2E_TIER_EXCLUDE"` + `plan-e2e-shards.ts` + `--config=playwright.ci.config.ts --grep-invert "$AW_E2E_TIER_EXCLUDE"`，不向 `ci-work.yml` 增加第 5/6 条 `bun run e2e --` 文本，同时由 `rfc690` 单测强锁 `scripts/run-e2e-shard.sh` 的参数与 `AW_E2E_TIER_EXCLUDE`）；
       7. 上传 `e2e-test-timings-${{ runner.os }}-${{ matrix.shard }}`（`e2e-test-timings-macOS-1`）与失败时的 `playwright-trace-...`。
  2. **`.github/workflows/ci.yml`**（`ci-required`）：移除 `BUILD_BINARY_MACOS_RESULT` 与 3 条 `expect_result build-binary-macos ...` 检查。
  3. **`scripts/ci/workflow-source.ts`**：`CI_WORK_JOB_IDS` 更新为 13 作业；保留 14 作业常数 `RFC635_CI_WORK_JOB_IDS` 于 `resolveCiWorkSource()` 历史列表（兼容 4 代历史 run）。
  4. **`.github/workflows/ci-timings.yml`**：`e2e_build_jobs` 门槛 `-ge 6` → `-ge 5`（仍兼容 6）；`cross_os_jobs` 门槛 `-ge 4` → `-ge 3`（仍兼容 4）。
  5. **`scripts/ci/refresh-e2e-timings.ts`**：`E2E_SHARD_COUNTS` 更新为 `{ linux: 4, macos: 1, windows: 2 }`，`isPartialOsCoreCiTopology` / `readE2EShardCounts` / `assertE2EShardTopology` 接受 `macos: 1` 同时兼容历史 `macos: 2`。
  6. **锁测试同步更新清单（补全 S8）**：
     - `packages/backend/tests/rfc615-ci-calculation-admission.test.ts`（13 作业、`e2e-macos` 超时 25m、`standardCalculationJobs: 18` / `fullCalculationJobs: 26`、`resolveCiWorkSource` 4 代历史）；
     - `packages/backend/tests/rfc635-ci-e2e-lpt-backend-pool-pg-smart-reset-toolchain-and-tiering.test.ts:1412-1443`（`resolveCiWorkSource` 4 代历史）；
     - `packages/backend/tests/root-test-entrypoint.test.ts`（`buildPlatforms` 仅 linux/windows、`e2ePlatforms` 中 `e2e-macos` 无 `needs` 且 `shard: [1], shards: [1]`、`expectedCiWorkDeadlines['e2e-macos'] = 25`、L1061-1120 `binary smoke and e2e` 与 `platformEdges`、L1143-1171 `conditionallySkippable`）；
     - `packages/backend/tests/rfc632-ci-parallel-and-acceleration.test.ts:865-1163`（`ci-timings.yml` mock 同步覆盖新 13 作业与历史 14 作业）；
     - `packages/backend/tests/ci-e2e-timing-refresh.test.ts`（`E2E_SHARD_COUNTS` 新值 + 历史 `{4,2,2}` 兼容测试）。

---

## 2. Wave 2：高收益零降级用例合并与共享夹具

### 2.1 T4（P0-2）：`rfc626-release-upgrade-*` 15→2 复合合并（修复 B3 & S3）

- **严格对齐 `packages/backend/tests/helpers/releaseUpgrade/rfc626.ts:1057-1070` 真实链路**（修复 B3）：
  1. **引擎与场景归属表（15 组，一字不差）**：
     - **SQLite 复合（全 8 场景）**：`content`、`set-aside`、`schedule`、`code-history`（仅 SQLite）、`multi-repo-mount`、`skills`、`settled-tasks`、`cached-repos`；
     - **PostgreSQL 复合（全 7 场景）**：`content`、`set-aside`（**SQLite + PG 双引擎**）、`schedule`、`multi-repo-mount`、`skills`、`settled-tasks`、`cached-repos`（不含 SQLite 专属 `code-history`）。
  2. **`applyOverlays(built, seeds)`（修复 S3 分阶段 FK 校验）**：
     - 先将零 FK 违规的种子（除 `set-aside` 外的全部 7 份 SQLite / 6 份 PG 种子）依次写入并按 SQLite 侧校验 `PRAGMA foreign_key_check === []`（防止任何非 `set-aside` 种子的意外 FK 违规被 `set-aside` 预期掩盖！）；
     - 最后再写入 `set-aside` 种子并断言 SQLite `PRAGMA foreign_key_check` 精确等于 `set-aside.json` 声明的 `['lifecycle_alerts', 'task_collaborators', 'users']`；
     - 统一采集一次 `built.before` 快照。
  3. **`checkCompositeResolutionOracle(built, seeds, oracle, target)`**：
     - 调用 `checkCompleteValidation` 一次；
     - 合并全部场景的 `settlements`（`settled-tasks` 7 条 + `content` 1 条 = 精确 8 条），验证 `plan.settlements` 精确匹配且 `built.before.get('tasks')` 中其余所有任务状态不变；
     - 逐场景以各自独立的 `MatchContext = { scenario, seed }` 校验该场景的 `rows`、`dispositions`、`records`、`artifacts`、`finalize`、`historyPackages`。
  4. **`registerCompositeResolutionCase(provider, entries)`**：
     - 严格沿用 `rfc626.ts:1057-1070` 真实执行序列（零多余 `missingAliasProof`/`buildExpectedCurrent`/`checkEpoch1`/重启/doctor）：
       `buildReleaseHome(v0.19.2, provider)` → `applyOverlays(built, seeds)` → `automaticUpgradeDirect(built)` → `target = await built.snapshotTarget()` → `checkCompositeResolutionOracle(built, seeds, oracle, target)` → `installMockRuntime(built)` → `daemon = await startSourceDaemon(built)` → `checkApiExpectations(built, daemon)` → 按确定性顺序逐个执行 `entry.operate({ built, seed, oracle, target, daemon })`：
       1. 只读操作：`content`、`set-aside`、`schedule`、`code-history`（SQLite）、`multi-repo-mount`；
       2. `skills`（等待隔离技能快照恢复 + 验证隔离工作流任务失败）；
       3. `settled-tasks`（`approveUntilDone` 跑通 `...ST...11`）；
       4. `cached-repos`（静默 daemon 上执行 `POST /api/backup`）；
       → `await daemon.stop()`；
     - 单文件预算保持 `240_000ms`。
  5. **文件替换与守卫同步**：
     - 删除 15 份单场景文件，替换为 `packages/backend/tests/rfc626-release-upgrade-composite-sqlite.test.ts` 与 `packages/backend/tests/rfc626-release-upgrade-composite-postgresql.test.ts`；
     - 更新 `packages/backend/tests/rfc626-release-upgrade-fixtures.test.ts:103-118` 解析复合注册（与单场景注册统一抽取可测试函数）并断言精确覆盖全部 15 组 `(scenario, provider)`、无重复无遗漏（含漏场景失败负控）。

### 2.2 T5（P0-3）：AST 语料库单遍缓存与共享池聚合（修复 B4 & S2）

1. **`packages/backend/tests/architecture/census.ts`**：
   - `importEdges(unit)` 增加 `WeakMap<SourceUnit, readonly ImportEdge[]>` 记忆化；
   - 新增规范仓根进程内缓存 `repoTsFiles(dir, repoRoot?)`、`cachedSourceUnit(absPath, repoRoot?)`、`backendTestUnits(repoRoot?)`（仅当目标位于规范 `REPO_ROOT` 时走缓存；临时 `tmpdir` 负控目录走新鲜读取解析）；
   - **修复 B4**：仅将文件枚举器 **`backendTestUnits`** 与 **`repoTsFiles`** 登记至 `CORPUS_ENUMERATION_CALLEES`（`census.ts:620-633`），**严禁登记单文件读取器 `cachedSourceUnit`**！
2. **共享池与语料聚类（修复 S2）**：
   - 通过 T2c 的 `sync-backend-shared-pool.ts` 将 ~17+ 份纯只读 `ISOLATED` `backendUnits` 守卫晋升进 `SHARED_BATCH_POOL_FILES` + `SHARED_CORPUS_CLUSTER_FILES`，并生成 `SQLITE_APP_CORPUS_CLUSTER_FILES`；
   - 在 `scripts/ci/run-backend-shard.ts` 中对 `SQLITE_APP_BATCH_POOL_FILES` 内属于 `SQLITE_APP_CORPUS_CLUSTER_FILES` 的文件做同类前置聚合分批（同进程复用一次 `backendUnits` 解析）；
   - 批量迁移 Core 中高频手工 `readdirSync + ts.createSourceFile` 的 AST 守卫（覆盖 Top ~40–60 份高耗时守卫）改用 `backendUnits(REPO_ROOT)` / `backendTestUnits(REPO_ROOT)` / `cachedSourceUnit(...)` / `repoTsFiles(...)`，保持每份守卫文件名、规则名、负控用例与 `architecture/guard-manifest.json` 100% 不变。

### 2.3 T6（P0-4）：`rfc633-statistics-oracle-*` 不可变世界单次投影（修复 S1）

1. **`packages/backend/tests/helpers/eachProvider.ts`**：
   - `DescribeEachProviderOptions` 新增显式字面量布尔字段 `readonly resetBetweenTests?: boolean`（默认 `true`）。
   - 当 `resetBetweenTests === false`：
     - **SQLite 侧**：在 `beforeAll(..., databaseCount * SQLITE_DATABASE_RESET_TIMEOUT_MS)` 创建并绑定 `states`；跳过 `beforeEach` 重建与 `afterEach` 关闭，但 **`afterEach` 保留 `closeProviderFixtureApplications(state.db)` 与 `drainTaskLifecycleTestEffects(state.db)`**；在 `afterAll` 统一调用 `state.close()` 与 `clearState`；
     - **PostgreSQL 侧（修复 S1 #1/#2）**：在 `beforeAll(..., databaseCount * POSTGRESQL_DATABASE_SETUP_TIMEOUT_MS)` 建库并**执行一次初始 `resetToSnapshot(raw, snapshot, options)` + `resetPostgresqlGenerationWriteCache(...)`**（确保 `auth_login_policy.bootstrap_completed_at` 与 SQLite 侧完全对齐！）并绑定 `states`；跳过 `beforeEach` 复位与 `afterEach` `clearState`，但 **`afterEach` 保留 `closeProviderFixtureApplications(state.db)`、`drainTaskLifecycleTestEffects(state.db)` 与 `sinks.clear()`**；在 `afterAll` 统一关连删库与 `clearState`。
2. **合并重构 `rfc633-statistics-oracle-{summary,lists,limits,rules}.test.ts`（修复 S1 #3）**：
   - 将 `summary`（3 条）+ `lists`（4 条）+ `rules` 中 4 条纯只读 `WORLD` 用例合并至 `rfc633-statistics-oracle-summary.test.ts` 的单个 `describeEachProvider(..., { resetBetweenTests: false })`，在 **`beforeAll(..., BUDGET_MS)`** 中执行一次 `oracleOf(harness.db, WORLD)`（每引擎仅构建投影 1 次），保留全部 11 条原有用例名称与断言；
   - 删除已并入的 `rfc633-statistics-oracle-lists.test.ts`（已确认全仓无锁或文档引用）；
   - `rfc633-statistics-oracle-limits.test.ts` 改用 `{ resetBetweenTests: false }` 并在 **`beforeAll(..., BUDGET_MS)`** 执行一次 `oracleOf(harness.db, WORLD)`（4 → 1 次/引擎）；
   - `rfc633-statistics-oracle-rules.test.ts` 将 `T4` 纯单测移出 `describeEachProvider`，保留其余 6 条写库/小世界/扩展世界用例在默认 `resetBetweenTests: true` 块，零 `--randomize` 串扰风险。

### 2.4 T7（P0-5）：默认 `basic` E2E 规格 Worker 级共享 Daemon（修复 S4）

- 新增 Node-only 夹具模块 **`e2e/shared-basic-fixture.ts`**（避开既有目录 `e2e/fixtures/` 重名；零 `bun:*` 导入、零 `Bun` 全局引用、零 `e2e/fixtures/` 导入，自动受 `rfc254-e2e-node-runtime-guard.test.ts` 守卫）：
  ```ts
  export const sharedBasicTest = base.extend<
    { _routeJournalFlush: void },
    { daemon: DaemonHandle }
  >({
    daemon: [
      async ({}, use) => {
        const daemon = await startDaemon()
        try {
          await use(daemon)
        } finally {
          await daemon.stop()
        }
      },
      { scope: 'worker', timeout: 120_000 },
    ],
    _routeJournalFlush: [
      async ({ daemon }, use) => {
        await use()
        captureRouteHits(daemon.home)
      },
      { auto: true },
    ],
  })
  ```
- **关键约束落实（S4）**：
  1. Worker fixture 显式指定 `timeout: 120_000`，确保 macOS/Windows `READY_TIMEOUT_MS = 90_000` 不挤占首条用例的 `test.setTimeout` 预算；
  2. 所有迁移的 spec 统一采用 `import { sharedBasicTest as test } from './shared-basic-fixture'`，保持标识符为 `test`（兼容 `test-suite-policy.test.ts:27` `.skip` 扫描）与参数名为 `daemon`（兼容 `rfc319-ui-sweep-coverage` 与 `api-contract-coverage`）；
  3. 说明共享边界：`playwright.ci.config.ts:54-58` 的 4-tier projects（`chromium-tier-0..3`）彼此独立建 worker，daemon 在每个 `(worker, tier-project)` 内跨规格共享，并覆盖 `tier-3`（`<15s`）与 `tier-2`（`15..30s`）及 `os-core` 兼容规格；
  4. 零删除/重命名任何 `e2e/*.spec.ts`，逐文件审计迁移状态隔离的默认 `basic` 规格（目标 ~30–45 份，排除全局设置/auth 修改、空库总计数断言、`visual-regression`/`a11y`/`focus-ring-clip` 及 `rfc624` 锁定的 5 份重启规格）。

---

## 3. Wave 3：Migration & Nightly 深度提速

### 3.1 T8（P1-8）：`release-upgrade-matrix` 跨 run 缓存 + 预编译 CLI + SQLite 批跑（修复 B5 & S5）

1. **跨 run SQLite 发布基线模板缓存（`AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR`，修复 S5）**：
   - 在 `packages/backend/tests/helpers/releaseUpgrade/build.ts` 新增 `resolveReleaseSqliteTemplateCacheDir()`：优先读取绝对路径 `AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR`，未设时回退 `AW_TEST_FIXTURE_CACHE_DIR`，通过 `materializeTestFixture` 既有 **`cacheRoot`** 参数（`testFixtureCache.ts:268`）定向读写；
   - 在 `.github/workflows/ci-work.yml:test-backend-migration` 与 `.github/workflows/backend-full-nightly.yml` 挂载 **`actions/cache@v6`**，路径 `${{ runner.temp }}/aw-release-sqlite-templates`，键覆盖 `release-sqlite-templates-v1-${{ runner.os }}-${{ runner.arch }}-bun-1.4.3-${{ hashFiles('packages/backend/tests/fixtures/release-upgrade/**', 'scripts/release-upgrade/**', 'packages/backend/db/migrations/**', 'packages/backend/tests/helpers/releaseUpgrade/**') }}`。
2. **预编译 `IS_EMBEDDED=true` 后端 CLI 二进制（`AW_BACKEND_CLI_BINARY`，修复 B5 & S5）**：
   - 在 `scripts/build-binary.ts`：
     - `BuildBinaryOptions` 新增 `cliOnly: boolean`（`--cli-only`，`package.json` 新增 `"build:binary:cli": "bun run scripts/build-binary.ts --cli-only"`），同步更新 `rfc632-ci-parallel-and-acceleration.test.ts:419-446` 与 `rfc635-...:1027-1040` 的 `parseBuildBinaryArgs` 测试；
     - `renderGenerated` 支持 `includeFrontend: boolean`（`--cli-only` 传 `false`，确保本地残留 `packages/frontend/dist` 绝不被打入 CLI 二进制），跳过 Vite 前端构建，仅编译 `dist/agent-workflow-cli-<platform>-<arch>`（含全部 5 个 `WORKER_ENTRIES`、嵌入式 SQLite/PG 迁移、schema-history 与插件）。
   - 在 `packages/backend/tests/helpers/releaseUpgrade/daemon.ts` 与 `startMode.ts`（**修复 B5**）：
     - `resolveBackendCliCommand(options?: { forceSource?: boolean; env?: Record<string, string | undefined> })`：当 `options?.forceSource` 为 `true` 或 **`env?.AW_RELEASE_UPGRADE_START_INPUT !== undefined`** 时 **fail-closed 强制返回 `[process.execPath, 'run', mainTs]`**；仅在普通 `in-process` 模式且 `AW_BACKEND_CLI_BINARY` 指向存在的可执行文件时返回 `[cliBinary]`；
     - `startSourceDaemon` 接收透传 `forceSource?: boolean`，`startMode.ts:95` 显式传 `forceSource: true`（双保险保护 `bunfig.toml` `startPreload.ts` `mock.module` 拦截！）。
   - 在 `ci-work.yml:test-backend-migration` 与 `backend-full-nightly.yml` 通过 **`actions/cache@v6`** 按完整键（`${{ runner.os }}-${{ runner.arch }}-bun-1.4.3` + `packages/backend/{src,db,package.json,tsconfig.json}` + `packages/shared/{src,package.json,tsconfig.json}` + `scripts/build-binary.ts` + `tsconfig.base.json` + `package.json` + `bun.lock`）缓存 `dist/agent-workflow-cli-*`，未命中时执行 `bun run build:binary:cli`，随后 `chmod +x` 并导出 `AW_BACKEND_CLI_BINARY`。
3. **纯 SQLite `release-upgrade-matrix` 非隔离小批次运行（`scripts/ci/run-backend-shard.ts`）**：
   - 在 `tier === 'migration' || tier === 'all'` 时，将同属 `PURE_SQLITE_MIGRATION_TEST_FILES` 且匹配 `/^packages\/backend\/tests\/release-upgrade-matrix-.*-sqlite\.test\.ts$/` 的 58 份文件编入 `shared-sqlite-release-matrix`（`usesPg: false`、`isolate: false`、`batchSize = 6`），保留全部 66 份矩阵文件名、双重启、doctor 与 `release-upgrade-matrix-guards.test.ts` 锁。

### 3.2 T9（P1-9）：Nightly 800 份双引擎共享 PG 库批跑 + 分片调优 20→16（修复 B6、B7 & S6）

1. **防污染进程级可复用 PG 数据库池（`packages/backend/tests/helpers/eachProvider.ts`，修复 B7）**：
   - **6 条严格前置准入条件**（缺一不可，否则走原有每文件独立建库删库路径）：
     1. `process.env.AW_TEST_PG_SHARED_BATCH === '1'`；
     2. `databaseCount === 1`；
     3. `!options.sqliteMigrationsFolder`；
     4. `options.bootstrap !== 'required'`；
     5. `!options.providers`；
     6. **`options.resetBetweenTests !== false`**（修复 B7 #2）。
   - **空闲栈借还 + `process.env[urlEnv]` 成对保存还原（修复 B7 #3）**：
     - 维护模块级空闲栈 `sharedBatchPgIdlePool: SharedBatchPgHandle[]`（每项含 `{ fileDatabase, database, tainted: boolean }`），支持同文件内多个/嵌套 `describeEachProvider` 安全借出与归还（不让两个活跃套件共用同一句柄）；
     - 每次 `beforeAll` 检出句柄时，把 `process.env[urlEnv]` 改写为该库的 URL 并保存 `restoreUrlEnv` 闭包，在该套件 `afterAll` 归还时成对还原；
     - 每次归还时强制将 `POSTGRESQL_RAW_PRISTINE_STATE.get(raw).isPristineFromTemplate = false`，保证下一个借出者的第一条 `beforeEach` 必执行 `resetToSnapshot()`。
   - **DDL 与异常 `tainted` 强制淘汰机制（修复 B7 #1）**：
     - 定义 `PG_DDL_MUTATION_PATTERN = /\b(?:CREATE|DROP|ALTER|REINDEX|CLUSTER)\s+(?:UNIQUE\s+|CONCURRENTLY\s+|TEMP\s+|TEMPORARY\s+|OR\s+REPLACE\s+)?(?:TABLE|INDEX|TRIGGER|FUNCTION|VIEW|SCHEMA|CONSTRAINT|SEQUENCE|EXTENSION|TYPE|RULE|POLICY)\b/i`；
     - 在 `executeFixtureDdl`（非 `^\s*ANALYZE\b`）以及池化句柄的 `raw` 查询包装层检测任意匹配 `PG_DDL_MUTATION_PATTERN` 的语句——一旦命中即标记 `handle.tainted = true`；
     - 若该套件的 `beforeAll` / `beforeEach` / `afterEach` 发生任何未捕获异常，同样标记 `handle.tainted = true`；
     - `afterAll` 中：若 `handle.tainted === true`，**直接 `closeAll()` 并 `fileDatabase.drop()` 彻底淘汰**（绝不归还池中！覆盖 `rfc223-pr6-injection-identity.test.ts` 的 `DROP INDEX` 等全部 16 份 DDL 文件）；仅在 `handle.tainted === false` 时归还空闲栈供下一文件 0ms 复用！
   - 池化库命名遵循 `AW_TEST_PG_SHARED_BATCH_PREFIX`（合法 `[a-z][a-z0-9_]{0,48}` 校验 + 递增序号），确保外层 runner 可确定性按前缀删库。
2. **`scripts/ci/run-backend-shard.ts` 解锁 `tier=all` 双引擎批跑（修复 B6 & S6）**：
   - 当 `tier === 'all'` 且 `hasPostgresqlUrl` 且 `AW_TEST_PROVIDERS !== 'sqlite'` 时：
     - `remainingSqliteInMemory` 编入 **`shared-pg-inmemory`**（`isolate: false`、`usesPg: true`、`sharedAppPool: false`、`pgSharedBatch: true`、`batchSize = 14`）；
     - `remainingSqliteApp`（先按 `SQLITE_APP_CORPUS_CLUSTER_FILES` 聚类）编入 **`shared-pg-app`**（`isolate: false`、`usesPg: true`、**`sharedAppPool: true`** 注入 `AW_TEST_SHARED_APP_POOL=1`、`pgSharedBatch: true`、`batchSize = 14` —— 修复 B6！）；
     - `PURE_SQLITE_UNIT_BATCH_FILES` 继续走 `shared-sqlite-inmemory` / `shared-sqlite-app`（`usesPg: false`）。
   - **确定性前缀删库清理（修复 S6）**：
     - 无论是多 worker 路径还是单 worker 路径（`workers === 1` / `activeWorkers === 1`），凡 `pgSharedBatch === true` 的 unit 均分配唯一前缀 `AW_TEST_PG_SHARED_BATCH_PREFIX = aw_pg_sb_<pid>_<unitIdx>_`；
     - 每个 `pgSharedBatch` unit 进程退出后立即在 per-unit `finally` 中按 `datname LIKE '<prefix>%'` 终止残留连接并 `DROP DATABASE IF EXISTS`（防 tmpfs 磁盘累积）；外层 `finally` 再对全部已派发前缀做兜底清理。
3. **Nightly 分片调优（20 → 16）**：
   - `scripts/ci/backend-shards.ts`：`BACKEND_FULL_SHARDS = 16`，`HISTORICAL_BACKEND_FULL_SHARDS = Object.freeze([20, 44] as const)`；
   - `.github/workflows/backend-full-nightly.yml`：`shard: [1..16]`，`shards: [16]`；
   - 同步更新 `rfc631-ci-batch-and-tiering.test.ts`、`ci-backend-timing-refresh.test.ts`、`rfc634-ci-pg-tmpfs-scheduler-vitest-e2e-and-tiering.test.ts`，并补全 `tier=all + hasPostgresqlUrl` 批跑与 LCOV 覆盖率合并的专项测试。

### 3.3 T10（P1-10）：三大 Migration 热点专项加速（修复 B8 & S7）

1. **`sourceManifest.ts` + `rfc395-production-source-manifest.test.ts`（修复 S7）**：
   - `sourceManifest.ts:326-335` 接入 §0 所述 `expectedBuf.byteLength === bytes.byteLength && expectedBuf.equals(bytes)` 37 MiB 字节级精确短路（零新增模块单例）；
   - `rfc395-production-source-manifest.test.ts` 拆分为两个标准 `describeV3Providers` 块：`{ initialSourceVersion: 'head' }`（Tests 1–3，复用预建 `'head'` PG 模板）与 `{ initialSourceVersion: 'pre-seq' }`（Test 4 托管作业，复用预建 `'pre-seq'` PG 模板），外加原 `describeV3CrossProvider(..., { initialSourceVersion: 'pre-seq' })`（Test 5）；保持标准顺序 `test(...)` 与全部 5 条用例/负控断言 100% 不变，无 `V3Harness` 单例并发风险。
2. **`rfc395Q3PhaseBoundary.ts` + `rfc395Q3SwitchHarness.ts`（修复 B8）**：
   - 保持 `describeQ3PhaseBoundary(phase)` 导出签名与每文件 4 条 `test(...)` × 2 引擎不变（100% 满足 `rfc395-ci-partitions.test.ts:37-41` 与 `rfc627-backend-shard-planner.test.ts:69`）；
   - **不再嵌套于 `describeV3Providers` 的 `beforeEach` 生命周期**，改为在 `rfc395Q3PhaseBoundary.ts` 中对每个启用的 provider（`resolveTestProviders(process.env)`）使用独立 `describe` + **`beforeAll(..., 180_000)` / `afterAll(..., 90_000)`**：
     1. `beforeAll` 仅建 **1 份**只读 epoch-1 `'head'` 源库（SQLite 为临时文件；PG 通过 `rfc395FixturePostgresql` / `rfc395V1Harness` 模板克隆 1 份临时 PG 源库，配置独立连接池 `max >= 4`），一次性种入 `seedRequiredRows`、`seedSimpleTask`、`maintenance_state`、`retainedConfigurations`；
     2. 4 个 `(restore ∈ [false, true] × side ∈ ['before', 'after'])` 场景以有界并发执行（**PG 并发 2、SQLite 并发 4**）：
        - **每个场景独立打开自己的 `VersionedSourceReader`**（PG 各自从源池预留独立连接执行 `preflight` / `freeze` / `assertUnchanged()`，彻底消除 `postgresqlSourceReader.ts:281-374` 单连接 `ROLLBACK`/`BEGIN` 竞态！）；
        - **每个场景独立创建自己的目标库**（SQLite 为独立临时 DB 文件；PG 通过 `rfc395V3Harness.ts` 导出的独立目标库模板克隆助手克隆 1 份专属临时目标库，绝不共用 `V3Harness` 单例 `databases[0]`！）与独立 `makeSwitchFixture()` 临时目录；
        - 每个场景完成切流/恢复、边界故障注入、恢复完成、生成物校验与 `assertSourceUnchanged()` 后，将结果（完整校验状态或抛出的异常）写入结果表，并在自身 `finally` 立即关闭 `VersionedSourceReader`、释放目标连接并 `DROP DATABASE` 自身临时目标库 + 删除临时目录；
     3. 4 条独立 `test(...)` 各自消费对应场景的结果并执行完整 `expect` 断言（任意场景异常均精确定位到对应 `test`）；
     4. `afterAll` 确定性关闭并 `DROP DATABASE` 共享源库及清理源临时目录。
3. **`rfc398-auto-upgrade-resume-*`**：
   - `packages/backend/tests/helpers/rfc398AutoUpgrade.ts` 接入 `resolveBackendCliCommand()`（使用 `AW_BACKEND_CLI_BINARY`），消除 ~258 次父子进程冷 TS 转译，保留全部 21+ 份文件、3 受害进程、`AGENT_WORKFLOW_TEST_EPOCH_UPGRADE` 屏障钩子与 `rfc398-split-test-coverage.test.ts` 全部锁。

---

## 4. 关键锁与风险对账清单

| 风险点 | 受影响守卫 / 文件 | 防护措施 |
| --- | --- | --- |
| PG-only 早退 `rfc395-*` 误入 `core`（B1） | `rfc395-af1-hosted-installation`、`rfc627`、`rfc690` | 固化精确 73 份白名单 + 静态守卫强扫 `provider !== 'postgresql'` / `provider === 'sqlite') return` |
| macOS 合并破坏 `e2e` slim install / `opencode-ai@` / 4-call 锁（B2, S8） | `root-test-entrypoint`、`rfc319-ci-topology`、`rfc615`、`rfc632`、`rfc635`、`ci-e2e-timing-refresh` | 保持 `&e2e-steps` 零改动；`e2e-macos` 专属前置步骤复用 3 缓存单次构建 + 隔离 `PATH` smoke + `scripts/run-e2e-shard.sh` |
| `rfc626` 合并混淆流程/引擎/FK 掩盖（B3, S3） | `rfc626-release-upgrade-fixtures.test.ts`、`rfc626.ts` | 严格走 `automaticUpgradeDirect` 真实链路；`code-history` 仅 SQLite、`set-aside` 双引擎；分阶段先验 7 份零违规再验 `set-aside` |
| `cachedSourceUnit` 污染语料下限守卫（B4, S2） | `rfc317-guard-corpus-floor.test.ts`、`rfc629` | 仅 `backendTestUnits`/`repoTsFiles` 入 `CORPUS_ENUMERATION_CALLEES` 与 `usesCorpus`；补齐 3 张 `rfc629` 检测表；新增 `SQLITE_APP_CORPUS_CLUSTER_FILES` |
| `resetBetweenTests: false` PG bootstrap 分叉 / hook 超时（S1） | `eachProvider.ts`、`rfc633-statistics-oracle-*` | PG `beforeAll` 执行一次初始 `resetToSnapshot()`；`afterEach` 保留 `closeProviderFixtureApplications`；`beforeAll` 传 `BUDGET_MS` |
| E2E 共享 daemon 超时 / 重名 / `.skip` 别名（S4） | `test-suite-policy`、`rfc254-e2e-node-runtime-guard`、`route-journal` | 命名为 `e2e/shared-basic-fixture.ts`；`timeout: 120_000`；统一 `import { sharedBasicTest as test }`；auto teardown 调 `captureRouteHits` |
| `startMode.ts` preload 被编译 CLI 旁路 / 锁失败（B5, S5） | `startMode.ts`、`rfc632:419-446`、`rfc635:1027-1040`、`root-test-entrypoint` | `forceSource: true` + `AW_RELEASE_UPGRADE_START_INPUT` fail-closed；`renderGenerated` 支持 `includeFrontend: false`；全仓统一 `actions/cache@v6` |
| `shared-pg-app` 单例污染 / 跨文件 PG DDL 永久删索引 / 单 worker 泄漏（B6, B7, S6） | `eachProvider.ts`、`run-backend-shard.ts`、`rfc223-pr6-injection-identity` | 必传 `sharedAppPool: true`；6 条准入门控含 `resetBetweenTests !== false`；空闲栈借还 + `process.env` 还原 + DDL/异常 `tainted` 淘汰；单/多 worker 均按前缀清库 |
| Q3 `beforeAll` 未初始化与 PG 源单连接 `ROLLBACK` 竞态（B8） | `rfc395Q3PhaseBoundary.ts`、`postgresqlSourceReader.ts`、`rfc395-ci-partitions` | 独立 `beforeAll(180_000)`/`afterAll` 托管 `poolMax >= 4` 只读源库；每场景独立 `VersionedSourceReader` 与独立克隆目标库 |

---

## 5. 验证与验收计划（严格遵循集中验证硬规则）

1. 完成全部 T1–T11 代码、接线与 `packages/backend/tests/rfc690-*.test.ts` 回归与负控测试编写后，再集中验证；
2. 静态检查：`bun run typecheck`、`bun run lint`、`bun run lint:promises`、`bun run format:check`、`bun run depcheck`、`bun run sync:backend-pool -- --check`；
3. 本地单测与架构锁：运行全部受影响 CI/架构/合并/统计/迁移单测（SQLite + `packages/system-mocks` + `packages/frontend` 相关单测）以及本地 Docker PostgreSQL 17 下的真实 PG 门禁、复合 `rfc626` PG、`rfc633` PG、`rfc395-production-source-manifest` PG、`rfc395-q3-phase-*` PG、共享 PG 批跑（含 `rfc223-pr6-injection-identity` `tainted` 淘汰验证）与 `rfc398` PG 回归；
4. 本地 E2E 验证：执行 `bun run build:binary:e2e` 与 `bun run build:binary:cli`，验证编译 CLI 启动/doctor 与 `sharedBasicTest` 多规格共享同一 daemon 实跑通过；
5. 独立只读功能实现门（仅审功能、严禁安全项）；
6. 精确路径提交并推送至 `main`，盯到 exact SHA 托管 GitHub Actions CI 全绿，验证 timings 刷新并沉淀 `acceptance.md` 转 Done。
