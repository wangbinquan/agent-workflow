# RFC-696 Technical Design (v2): 后 RFC-691 CI 三波零防护降级调度优化、夹具共享与用例合并

> v2 修订：完整吸收功能设计门 v1 的全部 9 项阻断（B1–B9）、7 项高优先级（H1–H7）与 3 项中优先级（M1–M3）修订意见。

## 0. RFC-294 目标架构对齐声明

- **受影响范围**：98% 位于测试基础设施、CI 调度脚本与工作流（`packages/backend/tests/`、`packages/frontend/tests/`、`e2e/`、`scripts/ci/`、`.github/`）。
- **仅有的 3 处生产代码触及点**（零新增跨模块依赖、零横向平铺层耦合、零新单例，且已确认通过 `rfc645`/`rfc334`/`rfc673` 边界守卫）：
  1. `packages/backend/src/modules/integration/application/mrTerminalControlWorker.ts`：引入既有平台时间节拍原语 `@/platform/background/daemonCadence`（`effectiveE2eLeaseMs`、`effectiveObserverPollIntervalMs`、`effectiveE2eRetryBackoffMs`），未设 `AW_E2E_*` 时生产默认值 `30_000 / 5_000 / 60_000` 逐字节不变。
  2. `packages/backend/src/modules/digital-employee/application/runtimeService.ts`：在重试退避计算中接入既有 `effectiveE2eRetryBackoffMs`（该文件第 11 行已导入 `effectiveE2eLeaseMs`），未设 `AW_E2E_RETRY_BACKOFF_CAP_MS` 时保持原退避上限不变。
  3. `packages/backend/src/platform/http/routeRegistry.ts`：新增测试态快照/还原钩子 `captureRouteMetaRegistryForTests` / `restoreRouteMetaRegistryForTests`（与 `platform/operations/catalog.ts:784-800` 同构；`routeRegistry.ts` 已在 `rfc673` `SINGLETON_REGISTRY_FILES` 账本中）。
- **偏离项**：无。

---

## 1. Track 1（Wave 1）：调度、缓存、系统性隔离与前端 Timings

### T1a：`eachProvider.ts` 共享 PG 批跑池系统性 `DatabaseHandleContext` 隔离（吸收 H1）
- **根因**：`packages/backend/tests/helpers/eachProvider.ts` 在 `AW_TEST_PG_SHARED_BATCH=1` 下复用 `sharedBatchPgIdlePool` 时直接沿用 `existing.database`，导致同一 `DatabaseHandleContext` 跨文件复用，造成所有按 `db`/`DatabaseHandleContext` 做键的 `WeakMap` 与 `databaseStateKey`（`clarifyHistoryProjection`、`dispositionArchive`、`resourceAcl`、`taskRouteReads`、`collaborationFactChanges`、`taskFactChanges`、`skillBootVerify`、`repositoryWorkspaceSqlStore`）发生跨文件缓存污染。
- **设计**：
  - 严格通过既有的延迟加载入口 `await loadPostgresqlHarnessModules()`（`eachProvider.ts:120-144`，严禁顶层导入以免拖慢 SQLite 冷启）获取 `createPostgresqlDatabaseClient` 与 `persistenceSchemaBinding`。
  - 在 `if (useSharedBatchPg)` 分支签出空闲句柄时（严格保护在 `typeof checkoutSharedBatchPgHandle === 'function'` 之内，确保 `rfc359-w39:66-152` AST 提取 `registerPostgresql` 的闭环 `bindings` 不受损），构造全新 Drizzle 客户端 `freshClient = createPostgresqlDatabaseClient(existing.database.applicationBinding.runtime, { liveSchema: persistenceSchemaBinding })`，并以浅拷贝构建新对象（不原地修改 `readonly` 属性）：
    `{ ...existing.database, client: freshClient, applicationBinding: Object.freeze({ ...existing.database.applicationBinding, db: freshClient, legacyDaemonTestAccess: options.bootstrap !== 'required' }) }`，保留共享的 `snapshot` 引用与 `recordingRuntime`（`sinks`/`taintWatch`）及 `closeAll` 清理链。
  - 每个文件获得唯一 `DatabaseHandleContext` 实例与干净 `states` Map，零 DDL/网络 I/O（~0.1ms）。

### T1b：Migration 分片内 `pgIsolated` 细粒度工作窃取
- **改动文件**：`scripts/ci/run-backend-shard.ts`、`packages/backend/tests/rfc635-ci-e2e-lpt-backend-pool-pg-smart-reset-toolchain-and-tiering.test.ts`
- **设计**：
  - 在 `buildShardExecutionUnits` 的 `pgWorkers < workers` 分支，将 `pgIsolated` 拆分桶数从固定 `pgWorkers`（3）提升为 `Math.min(pgIsolated.length, Math.max(pgWorkers * 2, pgWorkers + 3))`（当 `pgWorkers=3` 且文件足够多时切为 6 个细粒度 LPT 桶），仍受 `pgWorkers` 并发信号量严格限流（PG 并发上限 `maxPg === pgWorkers`、槽位建库数 `provisioned.length === pgWorkers`、`AW_TEST_PG_TEMPLATE_SLOT` 严格不变）。
  - 同步更新 `rfc635-ci-e2e-lpt-backend-pool-pg-smart-reset-toolchain-and-tiering.test.ts:532` 断言新细粒度拆分（4 份 PG 文件在 `pgWorkers=3` 下拆为 4 个单文件桶，仍保持 `maxPg === 3`、`provisioned.length === 3`、`maxTotal === 4`）。

### T1c：全内存档位拆分 `MEMORY_HEAVY_BACKEND_TEST_FILES` + `transactionEffects.ts` / `rfc629` 加速（吸收 H2）
- **改动文件**：`scripts/ci/run-backend-shard.ts`、`packages/backend/tests/architecture/transactionEffects.ts`、`packages/backend/tests/architecture/rfc629-shared-program-guards.test.ts`、`packages/backend/tests/rfc635-memory-heavy-units-on-small-runners.test.ts`
- **设计**：
  1. `splitMemoryHeavyUnits(units, weights, tier, options?: { exclusive?: boolean })` 默认 `exclusive = true` 保持既有单测契约兼容。
  2. 在 `runBackendShard` 中，当 `workers > 1` 时：
     - `totalMemoryBytes < LOW_MEMORY_RUNNER_BYTES`（7 GiB macOS）：`splitMemoryHeavyUnits(..., { exclusive: true })`（独占先行）；
     - `totalMemoryBytes >= LOW_MEMORY_RUNNER_BYTES`（16 GiB Ubuntu）：`splitMemoryHeavyUnits(..., { exclusive: false })` 并按 `weightMs` 降序排列，使 `rfc629-shared-program-guards`（83.3s）与 `rfc629-ci-optimization-invariants` 从 `t=0` 并发独立启动、跑完立即释放 5.5 GB RSS，不再与另外 166 份 `shared-readonly` 文件绑定在同一进程中。`workers === 1` 仍保持不拆分。
     - 显式更新 `rfc635-memory-heavy-units-on-small-runners.test.ts:295-307`（16 GiB 并发独立拆出为 `[HEAVY]` 与 `[SHARED_A, SHARED_B]` 且两者并发重叠执行；7 GiB 仍保持独占先行）。
  3. `transactionEffects.ts`：
     - 保留 `targetsOf(call)` 既有 per-scan 记忆化（`L701-725`），仅对 `directTarget(call)`（`L1167-1177`）补充严格限定于**单次 `scanTransactionEffects` 调用作用域内**的 `Map<ts.Node, EffectTargetRow | null>` 记忆化（严禁模块级/进程级缓存！）。
     - 在 `L1009-1037` 倒置参数检查顺序：先按 `ts.isIdentifier(parameter.name)` 建立形参名索引（零 TypeChecker 调用），再复用**完全相同的既有 `visit(fn.body)` / `namesIn(skipOuter(argument))`**，仅当实参中命中候选形参名时才惰性调用 `isCallableParameter(parameter)`（带 per-parameter 结果缓存），数学上保证 100% 语义等价且跳过 ~95% 无关 `checker.getTypeAtLocation`。
  4. `rfc629-shared-program-guards.test.ts`：合并 L403–434 的 `bareProgram` 与 `orderProgram` 为单个包含 `/probe.ts` 与 `/order.ts` 的虚拟程序；严禁 `sourceFileCache`，保留 `SHARED_TEXT_CACHE`/`SHARED_EXISTS_CACHE` 与完整 `frontendProgram`。

### T1d：`rfc395SourceManifestFixture.ts` 进程内冻结缓存 + 分片内 CLI 编译并行隐藏（吸收 H3）
- **改动文件**：`packages/backend/tests/helpers/rfc395SourceManifestFixture.ts`、`packages/backend/tests/helpers/rfc395V1Harness.ts`、`.github/workflows/ci-work.yml`、`.github/workflows/backend-full-nightly.yml`
- **设计**：
  1. 在 `rfc395SourceManifestFixture.ts`（已登记于 `MUTABLE_SINGLETON_HAND_FILES`）新增进程内只读缓存 `inProcessFrozenSourceManifests: Map<string, SupportedSourceManifest>`。
  2. **严格安全门控**：校验 `const envCacheRoot = process.env[TEST_FIXTURE_CACHE_ENV]?.trim(); const ambientCacheRoot = envCacheRoot && isAbsolute(envCacheRoot) ? envCacheRoot : null`；仅当 `options.cacheRoot === undefined && !options.build && !options.admitHistory && !options.identity && ambientCacheRoot !== null` 时启用进程内缓存，键为 `${options.provider}\0${ambientCacheRoot}\0${key}`（防止进程内环境变量切换造成缓存根串用）。命中前仍执行 `loadFrozenEpoch1History()` admission 校验；入表前对纯数据 `SupportedSourceManifest`（`plainData()` 已确保零 TypedArray/Map/Set/Date）执行 `deepFreeze` 防原地篡改。所有 `rfc625-source-manifest-cache.test.ts` 与 `rfc625-source-manifest-native.test.ts` 均传入显式 `cacheRoot`/`build`，100% 走原磁盘路径。
  3. `rfc395V1Harness.ts:222-241`：当 `process.env[TEST_FIXTURE_CACHE_ENV]?.trim()` 为绝对路径时不再传入冗余 `options.build` 包装，使全部 V1/V2/V3 套件直接命中进程内冻结缓存。
  4. **工作流零排队延迟并行优化**（严守全部既有锁）：
     - 在 `ci-work.yml:test-backend-migration` 与 `backend-full-nightly.yml` 中，把 `bun run build:binary:cli` 放在 `pg-probe` 之前/并发执行，不破坏 `Prepare job-local immutable test fixture cache`（`rfc615:490-496`）、`Derive reproducible backend test seed`（`root-test-entrypoint:452-456`）与 `bun pg-probe.mjs`（`rfc359-w8:131-140,555`）步骤形态与顺序；
     - 在 `ci-work.yml:test-backend-postgresql`（非矩阵作业！）挂载 `release-sqlite-templates-v2-${{ runner.os }}-${{ runner.arch }}-bun-1.4.3-pggate-<hash>`（用 `-pggate-` 绝不用 `matrix.shard`，满足 `rfc691:155` 前缀要求且绝不引入 `v3-history-catalogs-v1-` 满足 `rfc634:868-870`）、`release-mock-opencode-bin-v1-...` 与 `backend-cli-bin-v1-...` 缓存及构建步骤，直接加速 PG Gate 头号瓶颈 `release-upgrade-matrix-56-v0_19_3-postgresql.test.ts`（71.3s）。

### T1e：Frontend `.github/frontend-test-timings.json` 全闭环 + 真实防抖定时器改造（吸收 B1、B2、H4）
- **改动文件**：`packages/frontend/tests/timingReporter.ts`（新）、`packages/frontend/vitest.config.ts`、`scripts/ci/refresh-frontend-timings.ts`（新）、`scripts/ci/classify-ci-changes.ts`、`.github/workflows/ci-work.yml`、`.github/workflows/ci-timings.yml`、`.github/frontend-test-timings.json`（新）、`packages/frontend/tests/workgroup-studio-panel.test.tsx`、`packages/frontend/tests/workgroups-pages.test.tsx`、`packages/backend/tests/rfc627-ci-change-classification.test.ts`、`packages/backend/tests/rfc632-ci-parallel-and-acceleration.test.ts`、`packages/backend/tests/rfc634-ci-pg-tmpfs-scheduler-vitest-e2e-and-tiering.test.ts`
- **设计**：
  1. `timingReporter.ts`：轻量 Vitest 4 Reporter，仅当 `process.env.AW_FRONTEND_TIMINGS_OUT` 非空时启用；在 `onTestRunEnd(testModules)` 收集每个全通过文件的 `module.diagnostic().duration`，原子写入 `{ version: 1, files: { "packages/frontend/<rel>": Math.round(ms) } }`。
  2. `refresh-frontend-timings.ts`：零第三方依赖（`node:*`），校验分片覆盖完整无重复、支持 `--merge-base` 阻尼合并、过滤已删文件并原子写入 `.github/frontend-test-timings.json`。
  3. **`classify-ci-changes.ts`（吸收 B2）**：
     - 新增 `isFrontendTimingsOnlyPath(path)`（精确匹配 `.github/frontend-test-timings.json`）并纳入 `isTimingsOnlyPath`；
     - 在 `L678-733` 的 timings-only 分支显式处理 `hasFrontendTimings`（仅改前端 timings 时跑 frontend + contract 检查，**不触发 E2E/Cross-OS E2E** 除非同时含 `hasE2eTimings`），并在 `L750` 豁免 `isFrontendTimingsOnlyPath` 触发 `runE2e`；
     - 将 `scripts/ci/refresh-frontend-timings.ts` 登记入 `STANDARD_ONLY_FRONTEND_CI_SCRIPTS`，并同步更新 `rfc634:735-736` 计数（`2 -> 3`、`11 -> 12`）与 `rfc627-ci-change-classification.test.ts`。
  4. **`ci-work.yml` + `ci-timings.yml`（吸收 B1）**：
     - `ci-work.yml:test-frontend` 2 分片设置 `AW_FRONTEND_TIMINGS_OUT="$RUNNER_TEMP/frontend-test-timings.json"` 并上传 `frontend-test-timings-${{ matrix.shard }}`；
     - `ci-timings.yml` `inspect` 步骤按**后端/E2E 计数**（`legacy_count=0 && core_count=0 && full_count=0 && e2e_count=0`）分支：
       - 全为 0 且 `frontend_count == 0`：100% 沿用既有 fail-closed 分支（`skip-frontend-test-only` / `skip-docs-only` / 报错）；
       - 全为 0 且 `frontend_count > 0`：严格校验 `frontend_count == 2`、2/2 `Full CI / Frontend tests` 成功且无 backend/E2E 作业运行 → 输出 `mode="frontend-only-ci"` + `has_frontend_timings="true"`（残缺如 `1` 或 `>2` 立刻 `exit 1`）；
       - 其他有效模式（`full-ci`/`core-ci`/`e2e-linux-only-ci`/`e2e-only-ci`/`nightly-backend`）：`frontend_count == 2` 且 2/2 `Full CI / Frontend tests` 成功 → `has_frontend_timings="true"`；`frontend_count == 0` → `has_frontend_timings="false"`（非致命，完全兼容 `rfc632:1081-1105`）；残缺 `frontend_count`（`!= 0 && != 2`）→ fail-closed `exit 1`；
     - 将 `has_frontend_timings == 'true'` 接入 `setup-bun`、`download-artifact`、`Validate`（`case "$COLLECTION_MODE"` 增加 `frontend-only-ci)` 与 `--merge-base .github/frontend-test-timings.json`）、`upload-artifact`；同步在 `rfc632:869-1192` 补全 `frontend-only-ci`、残缺 `frontend_count=1` 拒收、与 `e2e-linux-only-ci` 兼容用例。
  5. **防抖定时器手术式改造（吸收 H4）**：
     - `workgroup-studio-panel.test.tsx`（10 处）与 `workgroups-pages.test.tsx`（9 处）严格在 `try { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); <触发防抖的 fireEvent>; await act(async () => { await vi.advanceTimersByTimeAsync(1_100) }); } finally { vi.useRealTimers() }` 闭环内推进防抖，**必须在调用 `waitForPut` / `waitFor` / `findBy*` 之前恢复真实定时器**，并在 `afterEach` 兜底 `vi.useRealTimers()`；对 `releasePut` 后排队的第二笔防抖 PUT 同样在闭环内推进。

---

## 2. Track 2（Wave 2）：Migration 共享 PG 批跑 + `release-upgrade-matrix` 加速 + Core 隔离池二次收回

### T2a：Migration 专属 V2/V3/626 共享 PG 批跑池（吸收 B3、B4、B5）
- **改动文件**：`packages/backend/tests/helpers/minDefaultTimeout.ts`（新）、`packages/backend/tests/helpers/rfc395FixturePostgresql.ts`、`packages/backend/tests/helpers/rfc395FixtureGeneration.ts`、`packages/backend/tests/helpers/rfc395R2Harness.ts`、`packages/backend/tests/helpers/rfc395V3Harness.ts`、`packages/backend/tests/helpers/backendBatchPurityAnalyzer.ts`、`scripts/sync-backend-shared-pool.ts`、`scripts/ci/backend-shared-pool.ts`、`scripts/ci/run-backend-shard.ts`、~30 份迁移候选文件
- **设计**：
  1. **消除 `setDefaultTimeout` 覆写冲突（吸收 B3）**：新建 `packages/backend/tests/helpers/minDefaultTimeout.ts` 导出 `ensureMinDefaultTimeout(ms)`，取 `Math.max(Number(process.env.AW_TEST_BATCH_MIN_TIMEOUT_MS ?? 0), currentFloorMs, ms)` 单调抬升默认超时（绝不压低批次的 `--timeout=120000`）；AST 判定器在 `MIGRATION_PG_V2_V3_BATCH_POOL_FILES` 中**继续严禁原始 `setDefaultTimeout`**，仅放行 `ensureMinDefaultTimeout`。将全部含顶层 `setDefaultTimeout` 的安全 V2/V3/626 候选文件切换为 `ensureMinDefaultTimeout(...)`。
  2. **PG 池化库前缀与基线缓存键修复（吸收 B4）**：
     - 当 `AW_TEST_PG_SHARED_BATCH === '1'` 且 `resolvePostgresqlSharedBatchPrefix(process.env)` 有效时，`createRfc395FixtureDatabase`（`rfc395FixturePostgresql.ts:28`）、`cloneV3HeadFromClusterTemplate`（`rfc395V3Harness.ts:302`）与 `cloneDatabaseFromClusterTemplate`（`rfc395FixtureGeneration.ts:404`）均以 `${batchPrefix}` 开头命名数据库（总长 `<= 63` 满足 `/^[a-z][a-z0-9_]{0,62}$/`），保证 `run-backend-shard.ts` `finally` 中的 `cleanupPostgresqlDatabasesByPrefix` 100% 回收所有池化库、零 tmpfs 残留；
     - `rfc395V3Harness.ts` 模块级 `convBaseline` 与空闲目标库池的缓存键采用 `${parsed.protocol}//${parsed.username}@${parsed.host}${parsed.search}`（与 `eachProvider.ts:1498-1503` 一致，**绝不使用永远返回 `"null"` 的 `url.origin`**！）。
     - `rfc395R2Harness.ts:253` `artifacts` 提升至模块级按 `${planDigest}\0${pgMajor}` 缓存。
  3. **`ShardExecutionUnit.timeoutMs` 与共享池模块兼容性（吸收 B5）**：
     - 为 `ShardExecutionUnit` 新增 `readonly timeoutMs?: number`，并在 `run-backend-shard.ts` 全部 3 处 `buildBunTestCommand` 调用点（L1100、L1176、L1254）接入（多 worker 时取 `Math.max(MULTI_WORKER_TEST_TIMEOUT_MS, unit.timeoutMs ?? MULTI_WORKER_TEST_TIMEOUT_MS)`），同时对带 `timeoutMs` 的共享批注入 `AW_TEST_BATCH_MIN_TIMEOUT_MS`；
     - `renderBackendSharedPoolModule` 中新增的 2 张池字段设为可选（默认 `[]`），保证 `rfc690:186` 零破坏；`partitionBackendCoreChannels()` 严格保持原 5 路划分（保证 `rfc631:62-69` 零破坏），`run-backend-shard.ts` 通过 `isMigrationPgV2V3BatchFile(file)` 从迁移 `rawIsolatedFiles` 划出 `shared-pg-migration-v2v3-*`（`isolate: false, usesPg: true, pgSharedBatch: true, timeoutMs: 120_000, targetFiles = 5`），绝不触碰 `SQLITE_INMEMORY_BATCH_POOL_FILES`（严守 `rfc634:213-220`）；在 `rfc629:3198-3208` 补充新池同步断言。

### T2b：`release-upgrade-matrix` 内部并行与空 Schema 模板复用（吸收 M1）
- **改动文件**：`packages/backend/tests/helpers/releaseUpgrade/matrix.ts`、`packages/backend/tests/helpers/releaseUpgrade/negative.ts`、`packages/backend/tests/helpers/releaseUpgrade/build.ts`
- **设计**：
  1. `negative.ts:38` 改为 `new Database(built.sourcePath, { readonly: true })`（已核实 `collectSourceFingerprint` 纯只读，`new Database` 计数严格为 1）；`build.ts:1151-1160` 在 `buildExpectedCurrent` 入口先同步 `copyFileSync(built.sourcePath, path)` 再 `await loadFrozenEpoch1History()`；`matrix.ts:52-54` 用 `Promise.all([missingAliasProof(built), missingBridgeProof(built), buildExpectedCurrent(built)])` 并行执行。
  2. 在 `build.ts` 复用既有 `AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR` 原子 `.tmp` + `renameSync` + `sha256` 旁路校验机制：
     - **Epoch-1 PG `buildExpectedCurrent` 空 schema 模板**：缓存键包含每条 receipt 的精确 `migrationSql(built.release, receipt)` 原文（覆盖 `0111` 等 `releasedSql` 覆写）与 SQLite ABI，落盘前执行 `PRAGMA wal_checkpoint(TRUNCATE)`，命中时拷贝空模板后插入 `built.before` 并补跑剩余迁移；
     - **Epoch-2 `installNative` SQLite head 模板**：按 epoch-2 head 摘要缓存，落盘前执行 `PRAGMA wal_checkpoint(TRUNCATE)`；
     - **严格守恒 `build.ts` 中 `new Database(` 的字面出现次数精确等于 `7`**（满足 `rfc359-w5-t19f:92,893-902` 精确相等锁 `.toEqual`）。

### T2c：Core 隔离池二次收回（吸收 B5、B6、B7）
1. **`scopedSpy.ts`（收回 32 份 / 68.3s）**：新建 `packages/backend/tests/helpers/scopedSpy.ts`（`useScopedSpy` / `withScopedSpy` / `restoreAllUseScopedSpies` / `getActiveWithScopedSpyDepth`），接入 `setup.ts` `afterEach` 深度校验与逆序恢复及 `backendBatchPurityAnalyzer.ts` AST 门禁（仅放行用例/`beforeEach`/`afterEach` 内调用，禁顶层/`beforeAll`/`.concurrent`，原始 `spyOn` 继续 100% 禁止）。迁移 32 份单一阻塞文件。
2. **`scopedRouteRegistry.ts`（收回 21 份 / 61.4s）**：`routeRegistry.ts` 新增 `captureRouteMetaRegistryForTests` / `restoreRouteMetaRegistryForTests`；新建 `packages/backend/tests/helpers/scopedRouteRegistry.ts` 原子快照并同步还原 `routeRegistry` 与 `OperationCatalog`（`catalog.ts:784-800`），接入 `setup.ts` `afterEach` 与 `backendBatchPurityAnalyzer.ts`（原始 `resetRouteMetaRegistry`/`registerRoute` 继续 100% 禁止）。迁移 21 份文件。
3. **真正只读不可变的 `schemaFixture.ts`（收回 13 份 / 24.0s，吸收 B6）**：
   - 将 `rfc395-session-table-binding.test.ts:48-66` 迁至 `describeEachProvider(..., { providers: ['sqlite'] })`（零新增 `new Database(` 债务），消除全仓唯一对 `schemaFixtureDb()` 做 DDL/DML 的写入点；
   - `schemaFixture.ts` 改为模块级单一只读实例并执行 `raw.exec('PRAGMA query_only = ON')`（精确保持 `new Database` 计数 === 1，满足 `rfc359-w5-t19f:118`）、冻结 `afterCommitEventPumpSlotOf(HANDLE)` 与 `HANDLE`，移除 `afterAll(close)`；从 `MUTABLE_SINGLETON_HAND_FILES` 移除并更新 `rfc629:1126-1151` 账本（24→23）。
4. **独立 `shared-sqlite-git-http` 批跑池（吸收 B5、B7）**：
   - `gitHttpRemote.ts` 新增常驻批跑模式（仅在 `process.env.AW_TEST_SHARED_GIT_HTTP_BATCH === '1'` 时激活）：`startGitHttpRemote()` 首次启动后调用 **`srv.unref()`** 防止 Bun worker 退出挂起；`stopGitHttpRemote()` 在共享批跑模式下仅清理 `basicAuthRules`、不关闭 `srv`（隔离模式下保留原 `srv.close()` 语义）；新增 `clearAllGitHttpBasicAuth()` 并接入 `setup.ts` `afterEach`；继续保留 `gitHttpRemote.ts` 在 `MUTABLE_SINGLETON_FILES` 锁表中，`SQLITE_APP` 禁令一丝不动。
   - **明确定义 `collectTransitiveSqliteGitHttpBatchPurity` 准入/禁入白名单**：
     - 属于 `core` tier、引用 `gitHttpRemote.ts`；
     - 允许：`gitHttpRemote.ts` 及其 `node:http` / `node:child_process` 传递依赖、测试文件内本地 git 夹具 `execFileSync('git', ...)` / `spawnSync('git', ...)`、`scopedEnv`、`scopedSpy`、`describeEachProvider`（SQLite）；
     - **严禁**：`Bun.serve`（隔离 `rfc287-t13-deferred-prep`）、非 git `Bun.spawn` 进程崩溃恢复测试（隔离 `rfc363-*`）、`process.once`、`process.on`、`setDefaultTimeout`、原始 `process.env` 写、原始 `spyOn`、`provider-override`、`globalThis`/`console` 写。
   - 将合格候选文件中的 `setDefaultTimeout` 转为单测第 3 参数超时（如 `rfc321-cached-repo-refresh-credential.test.ts` 保留 `120_000` 单测超时）、`process.env` 写转为 `scopedEnv`、`spyOn` 转为 `scopedSpy`；在 `run-backend-shard.ts` 通过 `isSqliteGitHttpBatchFile(file)` 从 `rawIsolatedFiles` 划出 `shared-sqlite-git-http-*`（`isolate: false, usesPg: false, timeoutMs: 30_000, batchSize = 8`，注入 `AW_TEST_SHARED_GIT_HTTP_BATCH=1`）。
5. 运行 `bun run sync:backend-pool` 同步全仓 10 张 AST 池（含新合入的 RFC-686/687/688/689/692/693/695 测试）。

---

## 3. Track 3（Wave 2 #8）：E2E `OS_CORE` 与 Linux 重型 Spec 加速（吸收 B8、H5）

### T3a：`mrTerminalControlWorker.ts` 与 `runtimeService.ts` 节拍接线 + `webhook-mr-runtime-races.spec.ts`
- `mrTerminalControlWorker.ts`：`LEASE_MS` 经 `effectiveE2eLeaseMs(LEASE_MS)`、`RECOVERY_SCAN_MS` 经 `effectiveObserverPollIntervalMs(RECOVERY_SCAN_MS)`、`retryDelay` 经 `effectiveE2eRetryBackoffMs(...)`。
- `digital-employee/application/runtimeService.ts`：退避上限经 `effectiveE2eRetryBackoffMs(...)`。
- `e2e/webhook-mr-runtime-races.spec.ts`：两次 `startDaemon` 传入 `AW_E2E_LEASE_MS: '1500'`、`AW_E2E_OBSERVER_POLL_CAP_MS: '250'`、`AW_E2E_RETRY_BACKOFF_CAP_MS: '500'`，消除 Test 6 的 30–35s 租约死等。

### T3b：其余 `OS_CORE` 高耗 Spec 调度与节拍优化（吸收 H5）
- `e2e/rfc294-webhook-runtime-failures{,-claude}.spec.ts` + `e2e/helpers/rfc294WebhookRuntimeFailures.ts` & `e2e/runtime-scenario-matrix{,-claude}.spec.ts` + `e2e/helpers/runtimeScenarioMatrix.ts`：
  - 将 `timeout` / `cancel` 场景移至 4 份 `.spec.ts` 并发队列**队首**与 Wave 1 重叠启动（避免串行拖尾），同时保守收紧超时常数防并发误超时：`NODE_TIMEOUT_MS / TIMEOUT_TERMINATION_DELAY_MS` 调整为 Linux `3_000/3_200`、macOS `4_000/3_500`、Windows `7_500/8_500`；`RUNTIME_SCENARIO_TIMEOUT_MS` 调整为 Linux `3_000`、macOS `4_000`、Windows `6_500`。
- `e2e/rfc396-graph-care-repair.spec.ts`、`e2e/helpers/rfc396GraphDevelopment.ts`、`e2e/rfc310-digital-employee-journey.spec.ts`：收紧 `AW_E2E_OBSERVER_POLL_CAP_MS`（Win `2000→500`、POSIX `800/500→250`）、`AW_E2E_OS_CADENCE_MS`（`200→100`）、`AW_E2E_LEASE_MS`（`2000→1000`）、`AW_E2E_RETRY_BACKOFF_CAP_MS`（`1500→300`）。
- `e2e/rfc294-human-gate-restart-review.spec.ts` + `e2e/helpers/humanGateRestart.ts`：注入 `AW_E2E_OS_CADENCE_MS: '150'`、轮询 `250→100ms`（严格保持 `cases: 2, modes: ['parallel'], hooks: []`）。

### T3c：Linux PR & Nightly 重型 Spec 拆分、并行与 `sharedBasicTest` 扩迁（吸收 B8、H5）
- `e2e/helpers/rfc630Observability.ts` + `e2e/rfc630-observability-aspects.spec.ts`：`HOLD_MS` `4_000→2_000`、持有公式 `Math.max(2_000, Math.ceil(preReviewMs * 1.6) + 600)`（为 `postReviewMs` 留足安全裕度防 `waitShare < 0.50` 抖动）、`statisticsSettled` 轮询 `500→100ms`、`aspects` 10 路由窄屏巡检 2 标签页并发。
- 拆分 2 份最长 Linux 单文件：
  - `e2e/workflow-matrix.spec.ts`（20 场景）→ `e2e/workflow-matrix.spec.ts`（10 场景）+ `e2e/workflow-matrix-part2.spec.ts`（10 场景），**同步在 `packages/backend/tests/fixtures/execution-capability-coverage.ts` 新增 `workflowMatrixPart2` 并更新所有迁出锚点**（吸收 B8）；POSIX `runWithConcurrency` `4→6`、`maxConcurrentNodes: 12`。
  - `e2e/rfc319-workflow-list-and-acl.spec.ts`（9 用例）→ `e2e/rfc319-workflow-list-and-acl.spec.ts`（WF-03/04/05/50）+ `e2e/rfc319-workflow-acl-matrix.spec.ts`（其余 5 条独立私有用例）。
  - 在 `.github/e2e-test-timings.json` 为新增拆分文件预填入初值权重。
- 为 `e2e/clarify.spec.ts`（3 独立 daemon）与 `e2e/intent-builder-workflow.spec.ts`（2 独立 daemon）启用 `test.describe.configure({ mode: 'parallel' })`。
- 扩迁 **3 份**已验证状态隔离的 PR spec 至 `sharedBasicTest`（**83 → 86 份**；保留 `e2e/a11y.spec.ts` 独立隔离因 `/` `onboarding-hero` 真实依赖空库，吸收 B8）：
  - `e2e/rfc244-task-operations.spec.ts`（每次运行唯一化 workflow 名称，并在 `try/finally` 删除/禁用定时任务与 webhook 触发器，吸收 H5）；
  - `e2e/rfc250-interaction-integrity-surfaces.spec.ts`（从 `rfc250-interaction-integrity.spec.ts` 拆出 5 条默认 daemon 用例走 `sharedBasicTest`，原文件留 `clarify` 隔离用例）；
  - `e2e/identity-access.spec.ts`（保留 `bootstrap` 块隔离；5 条默认 daemon 块迁至 `sharedBasicTest`，唯一化用户名并在 `try/finally` 清理 public visibility，吸收 H5）。

---

## 4. Track 4（Wave 3）：PG Gate + Frontend `dom-isolated`/`setup.ts` + Core 热点 + 守卫（吸收 B9、H6、H7、M2、M3）

### T4a：Real PostgreSQL Gate 加速（吸收 H6）
- `.github/workflows/ci-work.yml`（`test-backend-postgresql`）：接入 `AW_RELEASE_MOCK_OPENCODE_BINARY`、`AW_BACKEND_CLI_BINARY` 与 `-pggate-` SQLite 模板缓存。
- `scripts/ci/run-postgresql-gate.ts`（零第三方依赖，仅 `bun` / `node:*` / `./*`）：
  - 保留 3 份直接执行 `DROP SCHEMA ... CASCADE` 的独立文件（`rfc357-postgresql-page.integration.test.ts`、`rfc359-engine-capabilities.test.ts`、`rfc359-w6-t26-postgresql-plan-audit.test.ts`）、5 份重型隔离文件与 2 份双引擎对拍文件在各自独立槽位；
  - 将其余 **7 份**纯 `describeEachProvider` 轻型 PG-only 文件（`rfc357-page-parity`、`rfc357-task-list-authorization`、`rfc357-provider-portability`、`rfc359-each-provider-harness`、`rfc359-w8-migration-lock-scope`、`rfc359-t2c-review-decision`、`rfc680-development-adapter-definition-rows-boundary`）合为 **1 个 `AW_TEST_PG_SHARED_BATCH=1` 共享批**（配 `AW_TEST_PG_SHARED_BATCH_PREFIX` 与外层 `finally` `cleanupPostgresqlDatabasesByPrefix`）；
  - **失败归因兜底（吸收 H6）**：当共享批 `exitCode !== 0` 时，自动对该批内文件逐一调用 `runFile` 复跑以恢复精确的逐文件 `failedFiles` 归因；当单测仅传入自定义 `options.runFile` 而未传 `options.runBatch` 时，自动走原逐文件调用兼容 `rfc629:345-472`。

### T4b：Frontend `setup.ts` 减负 + 25 份 `dom-isolated` → `dom-shared`（吸收 B9、M2）
- `packages/frontend/tests/setup.ts`：
  - 在 `getOrCaptureWorkerBaseline()` 之前先判定 `const isFreshWorker = (globalThis as Record<PropertyKey, unknown>)[WORKER_BASELINE_KEY] === undefined`；仅当 `isFreshWorker === true` 时跳过 L294 顶层 `await restoreWorkerBaseline()`（100% 跳过全部 104 份 `dom-isolated` VM 与 `dom-shared` 首文件的冗余 `act(createRoot)` 与 DOM/storage 重置；而在 `dom-shared` 任意相邻两份文件之间始终无条件重置，哪怕前一份只在模块顶层或 `beforeAll` 修改了全局状态！）。
  - 保留 `afterEach` 中的 `releaseReactPointerState()`（兼顾 detached root 的 `fireEvent.mouseDown`，已建 `host` 后仅 ~0.01ms），仅在 `afterAll` 时跳过冗余调用（`afterEach` 已清理，且未建过 `host` 时不触发 `createRoot`）。
- 迁精确 **25 份**至 `dom-shared`（`domIsolatedFiles` 129 → **104**，严格满足全部 3 处 `>= 100` 棘轮）：
  - 6 份非 `vi.mock` WS 测试：`ws-hooks.test.tsx` + 5 份 `vi.stubGlobal('WebSocket', ...)`；
  - 19 份纯 `api/client` `vi.mock` 测试（含 `plantuml-proxy-render.test.ts` 与同时改 `vi.spyOn(api, ...)` + `vi.stubGlobal('WebSocket', ...)` 的 `rfc152-batch-import-ws-path.test.tsx`，吸收 M2）。

### T4c：Core Top-2/3 热点提速（吸收 H7、M3）
- `packages/backend/tests/rfc630-observation-performance.test.ts`：将 `seedFixture` 整体合并为 1 笔 SQLite 事务，且在 `session.transaction(async (tx) => ...)` 内严格传递 **`tx`**（不传外层 `db`，吸收 M3），零改动预算阈值与样本量。
- `packages/backend/tests/rfc633-statistics-oracle-summary.test.ts` + `packages/backend/tests/helpers/statisticsOracle.ts`：
  - `readListDifferences` 返回 `{ failures, expected }` 消除 L888 / L952 / L989 3 处重复全量 oracle 扫描；
  - `store.versions()` 缓存严格**默认关闭、按需显式开启**（`oracleOf(harness.db, WORLD, { immutableWorld: true })`，零影响可变世界套件 `rfc633-statistics-oracle-rules` 与 `rfc633-summary-takeover-review`，吸收 H7）；
  - 列表循环先**顺序消费 `rng`** 物化全部查询描述符，再以 `concurrency = 4` 并行求值并按原下标收集失败结果，保证 100% 确定性（吸收 H7）。

### T4d：文档、守卫与共享池同步
- `docs/env-flags.md` 登记 `AW_FRONTEND_TIMINGS_OUT`、`AW_TEST_SHARED_GIT_HTTP_BATCH`、`AW_TEST_BATCH_MIN_TIMEOUT_MS`。
- 新建 `packages/backend/tests/rfc696-ci-wave2-consolidation.test.ts` 并登记于全部 3 张契约清单；执行 `bun run sync:backend-pool`。
