# RFC-635 技术设计

## 0. 目标架构对齐（RFC-294 总纲）

本 RFC 属 CI 工具链、测试基础设施、构建/调度与开发期静态检查工程，严格遵守 `design/RFC-294-backend-layered-target-architecture/` 分层边界与 `rfc546` 模块可变单例上限（28/28 & 9/9）：

- **生产源码触点清单（全部落在既定 `platform/` / `modules/*/application/` / `db/` / `src/main.ts` 层，零新增跨域耦合、零新增 `src/**`可变单例、零触碰`routes/`/`services/`）\*\*：
  1. `packages/backend/src/platform/background/daemonCadence.ts`：新增两个纯函数 `effectiveE2eLeaseMs(defaultMs)` 与 `effectiveE2eRetryBackoffMs(defaultMs)`，均受构建期 define `AW_E2E_BUILD` 严格门控（生产构建 `AW_E2E_BUILD = false` 常量折叠为直接返回 `defaultMs`），环境变量 `AW_E2E_LEASE_MS`、`AW_E2E_RETRY_BACKOFF_CAP_MS` 登记于 `docs/env-flags.md`；
  2. `packages/backend/src/modules/event-center/application/eventCenterService.ts`（L126-127, L739）、`packages/backend/src/modules/digital-employee/application/runtimeService.ts`（L572）、`packages/backend/src/modules/development-automation/application/pipelineEvidenceChain.ts`（L299）、`playbookStepCoordinator.ts`（L1330）、`missionReconciler.ts`（L1755）：仅经平台层 `platform/background/daemonCadence.ts` 调用上述纯函数，符合模块 `application/` → `platform/` 依赖方向；
  3. `packages/backend/src/db/client.ts` 与 `packages/backend/src/platform/persistence/sqlite/baseline.ts`：新增两处纯基础设施能力——① 受 `AW_E2E_BUILD` 门控的 `AW_E2E_SQLITE_SYNC_OFF=1`（登记 `docs/env-flags.md`，严格保持 `opts.synchronous === 'FULL'` 最高优先级，生产不可达）；② 在 `platform/persistence/sqlite/baseline.ts` 的 `serializeSqliteBaseline` 中按完整复合键（`version + contractDigest + sqliteDigest + postgresqlDigest + metaTablesDigest`）在 `AW_TEST_FIXTURE_CACHE_DIR` 以临时文件 + `renameSync` 原子缓存模板字节，并抽出共享的 `stampHydratedSqliteBaselineMetadata()` 供 `createInMemoryDb()` 与空库 `openDb()`（严格门控 `!opts.skipMigrations && opts.path.length > 0 && opts.path !== ':memory:'` 且目标文件及 `-wal`/`-shm` 均不存在；先复制模板文件再打开并施加运行时 `PRAGMA`，最后戳记元信息并调用 `admitSqliteHistorySync` 与 `guardSqliteGenerationWrites`；复制失败无声回退原 `installSqliteBaseline`，生产环境不设置 `AW_TEST_FIXTURE_CACHE_DIR`，零行为变化）；
  4. `packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts`：保持 `readFixtureCacheReferenceCatalogs` 返回类型 `ReferenceCatalogs | null` 不变，在验签通过时直接把原始字节写入既有的 `referenceCatalogSerializedCache` `WeakMap`；在 `parseAndVerifyReferenceCatalogs` 增加对磁盘规范 2-space 缩进信封中 `"payload"` 切片的流式去 2 空格缩进 + 原生 `crypto.createHash('sha256')` 验签路径（遇非规范缩进但合法 JSON 自动回退原 `digestSchemaContract(payload)`，消除 37 MiB 三次递归序列化且不放松任何防篡改校验）；
  5. `packages/backend/src/main.ts`：将重型子命令处理模块改为按子命令动态 `await import(...)` 懒加载，保持全部 CLI 行为与出口零变化（满足 `rfc287-t14b-prep-window-blast-radius.test.ts`、`root-test-entrypoint.test.ts` 与同步更新后的 `rfc474-entry-adapter-bootstrap-assembly.test.ts`）；
  6. `packages/frontend/devProxy.ts`（扩展既有零依赖叶模块，保留 `daemonProxy` 与 `import type`）：承接 `resolveViteDaemonTarget` 与 `DEFAULT_DAEMON_TARGET`，`packages/frontend/vite.config.ts` 原样再导出，解除后端测试 `rfc632-ci-parallel-and-acceleration.test.ts` 对 `vite` npm 包的传递依赖；
  7. `packages/{backend,frontend}/tsconfig.json` 与 `packages/backend/tsconfig.promises.json`：移除 TS 7 已废弃的 `"baseUrl": "."`，将 `"@/*": ["src/*"]` 改为 `"@/*": ["./src/*"]`（同时兼容 TS 5.9、TS 7.0 `tsgo`、`oxlint-tsgolint`、Bun、Vite 与 `scripts/depcheck.ts`）。
- **零偏离项**：不新增 facade、不绕过 TaskEngine / ExecutionKernel、不触碰 `architecture/guard-manifest.json`、`.github/workflows/release.yml` 或并发会话的 `design/RFC-633-*`。

---

## 1. Track A：Playwright E2E 与视觉回归加速

### 1.1 A1：关闭首轮通过用例的 VP8 录屏（`playwright.config.ts:80`）

- 将 `video: process.env.CI ? 'retain-on-failure' : 'off'` 改为 `video: process.env.CI ? 'on-first-retry' : 'off'`，与 L79 `trace` 策略保持严格一致。
- CI 中 E2E 统一运行 `retries: 1`，首轮失败即触发 retry 并在 retry 期间同时录制完整 trace + video；首轮通过时零 CDP `Page.startScreencast` / `ffmpeg` 开销。`visual-regression-nightly`（`--retries=0`）不再无意义录制并删除 59 份 `.webm`。

### 1.2 A2：Shard 内 4-Tier LPT 派发与规范完备性对账

1. **分档纯函数（`scripts/ci/e2e-shards.ts`）**：
   - 保留跨分片 LPT 均衡算法 `planE2EShards()` 不变。
   - 新增 `E2E_DURATION_TIERS`（4 档阈值：`tier-0 >= 55_000ms`、`tier-1 >= 30_000ms`、`tier-2 >= 15_000ms`、`tier-3 < 15_000ms`）与纯函数 `partitionShardFilesIntoDurationTiers(files, timings)`，返回非空有序数组 `Array<{ tier: number; project: string; files: string[] }>`（项目名 `chromium-tier-0..3`）。Playwright 加载器在单个 project 内按字母序排列匹配文件，跨 project 按声明顺序（`tier-0` → `tier-3`）在单一 `Dispatcher` 池优先派发，实测模拟已覆盖 ~95% 理想 LPT 收益（Linux `−43.9s`、Win `os-core −88.8s`、macOS `os-core −23.6s`）。
   - `scripts/ci/plan-e2e-shards.ts` 支持 `--tiers-out <path>`，将当前 shard 的 4 档 JSON 计划写入文件并导出给 CI 执行步骤（`AW_E2E_SHARD_TIERS_JSON`）。
2. **Playwright 配置接入（`playwright.ci.config.ts`，防 `defineConfig` 追加重复 `chromium` project）**：
   - 因 Playwright 1.60 的 `defineConfig(base, override)` 会保留 `base.projects` 并追加 `override.projects`（否则不带 `--project=chromium` 时会同时执行 `chromium` + `chromium-tier-0..3` 共 5 个 project，把每个 spec 跑两遍！），当 `AW_E2E_SHARD_TIERS_JSON` 指向有效 JSON 时，**必须先剥离 `base` 中的 `projects` 与顶层 `testMatch`**：
     ```ts
     const { projects: baseProjects, testMatch: _ignoredMatch, ...baseRest } = base
     const canonicalUse = baseProjects?.[0]?.use ?? {}
     ```
     再以 `defineConfig(baseRest, { projects: tierProjects, ... })` 构造配置：
     - 每个 `chromium-tier-N` 完整复用 `canonicalUse`（保留 `...devices['Desktop Chrome']` 与 `viewport: canonicalDesktopViewport` = **`1280×800`**，绝不回退到 `1280×720`）；
     - `testMatch` 使用既有的 `exactE2EMatch(resolve(repoRoot, file))`；
     - 单元测试强制断言 `config.projects.map(p => p.name)` 严格只含 `chromium-tier-*`、绝不含 `chromium`。
   - 当 `AW_E2E_SHARD_TIERS_JSON` 未设置时，保持单个 `chromium` project（完全兼容 `--list` 发现、本地直跑与单 spec 调试）。
   - `.github/workflows/ci-work.yml` 与 `e2e-cross-os-nightly.yml` 在执行 sharded E2E 时传入 `AW_E2E_SHARD_TIERS_JSON` 并移除 `--project=chromium`；`--list` 发现阶段继续走 `--project=chromium`。
3. **Opaque `test.id` 规范映射与 Fail-closed 完备性对账（`scripts/ci/e2e-shards.ts` & `scripts/ci/e2e-timings-reporter.ts`）**：
   - 因 Playwright 1.60 的 `test.id` 是包含 `[project=<id>]` 的不可逆 SHA-1 哈希，`chromium-tier-0..3` 运行时产生的 `test.id` 与 `--list --project=chromium` 产出的 `plan.tests[i].id` 不同。
   - 精确映射方案：
     - 在 `DiscoveredE2ETest`（`e2e-shards.ts:43-47`）增加可选字段 `titlePath?: readonly string[]`；
     - `parseE2EDiscovery`（`e2e-shards.ts` 既有导出函数）遍历 JSON 套件树时，仅当 `typeof spec.title === 'string'` 时收集 `[...nonEmptyDescribeTitles, spec.title]`（显式过滤匿名 `test.describe` 的空字符串标题 `""` 且不含顶层文件 `fileSuite.title`，与 Playwright 1.60 `TestCase.titlePath().slice(3)`（剔除 `[root(""), projectName, fileSuite.title]`）逐元素精确一致）；旧单测夹具（如 `ci-e2e-shards.test.ts:50-54` 省略 `spec.title`）时不附带 `titlePath`、向后兼容按 `id` 直匹配；
     - **`parseE2EShardPlan`（`e2e-shards.ts:247-258`）** 同步校验并按与 `parseE2EDiscovery` 完全一致的属性插入顺序保留可选 `titlePath?: readonly string[]`，确保反序列化后的 `discoveryDigest(tests)` 逐字节精确匹配；
     - 新增 `canonicalE2ETestLookupKey(file, titlePath)`（归一化相对路径 + `\0` 连接 `titlePath`），在 `plan.tests` 中校验所有非空 `titlePath` 键严格唯一（冲突即 fail-closed 报错）；
     - `playwright.ci.config.ts` 向 reporter 选项显式传递仓库根目录 **`['./scripts/ci/e2e-timings-reporter.ts', { planPath, repoRoot }]`**（复用 `const repoRoot = __dirname`），`E2ETimingsReporter` 若未收到 `repoRoot` 则按 `config.configFile ? dirname(config.configFile) : config.rootDir ? dirname(config.rootDir) : resolve(__dirname, '../..')` 兜底（绝不直接把 `config.rootDir` = `<repoRoot>/e2e` 传给 `relativeE2ESpec`！）；
     - 在 `E2ETimingsReporter.onBegin(config, suite)` 中，一次性遍历所有运行时 `TestCase`（通过 `relativeE2ESpec(repoRoot, test.location.file)` 归一化文件路径，取 `test.titlePath().slice(3)`），建立 **`runtimeTestId -> canonicalPlanId`** 映射表（未命中或重复映射即 fail-closed 标记未匹配并触发 `assertE2ERuntimeSelection` 失败）；
     - **`onTestBegin` 与 `onTestEnd` 两者**均通过 `runtimeTestId -> canonicalPlanId` 查找规范 `chromium` `planTest.id` 再调用 `this.collector.begin(canonicalId, ...)` 与 `this.collector.end(canonicalId, ...)`；
     - `assertE2ERuntimeSelection`、`E2ETimingCollector` 与落盘的 `e2e-timings.json` 全程使用规范 `chromium` `planTest.id`，使 `refresh-e2e-timings.ts:259-277`（`expectedById.get(test.id)`）零改动 100% 匹配并保持历史向后兼容！

### 1.3 A3：僵尸租约、未封顶 30s Backoff、Win AV 风暴与录制延时治理

1. **编译期门控辅助（`packages/backend/src/platform/background/daemonCadence.ts`）**：
   - 沿用 `AW_E2E_BUILD` + `effectiveObserverPollIntervalMs` 模式，新增：
     - `effectiveE2eLeaseMs(defaultMs: number): number`：仅当 `AW_E2E_BUILD` 为真且 `AW_E2E_LEASE_MS` 为正整数时，返回 `Math.min(defaultMs, Math.max(500, parsed))`；否则恒返回 `defaultMs`。
     - `effectiveE2eRetryBackoffMs(defaultMs: number): number`：仅当 `AW_E2E_BUILD` 为真且 `AW_E2E_RETRY_BACKOFF_CAP_MS` 为正整数时，返回 `Math.min(defaultMs, Math.max(100, parsed))`；否则恒返回 `defaultMs`。
   - 接入 5 处：`eventCenterService.ts:126-127`（`observerLeaseMs` / `deliveryLeaseMs`）与 `L739`（`30_000` 退避上限）、`runtimeService.ts:572`（`outboxLeaseMs`）、`pipelineEvidenceChain.ts:299`（`FENCE_RETRY_BACKOFF_MS`）、`playbookStepCoordinator.ts:1330`（子任务 30s 轮询）、`missionReconciler.ts:1755`（`DEFAULT_TRANSIENT_BACKOFF.baseMs`）。
   - 在 `e2e/helpers/rfc396GraphDevelopment.ts`、`e2e/rfc396-graph-care-repair.spec.ts`、`e2e/rfc310-digital-employee-journey.spec.ts` 等依赖 `SIGKILL` 恢复/轮询的 E2E 中显式注入 `AW_E2E_LEASE_MS: '2000'` 与 `AW_E2E_RETRY_BACKOFF_CAP_MS: '1500'`。
2. **`e2e/rfc396-graph-care-repair.spec.ts` Windows 71 MB AV 风暴修复**：
   - L231 将 `AW_E2E_OBSERVER_POLL_CAP_MS` 调为 `process.platform === 'win32' ? '2000' : '800'`（避免 500ms 高频拉起 71 MB `system-mock-tool.exe` 触发 Windows Defender 扫描拥堵）；
   - L299-324 的 3 个独立 `registerProgram()` 改用 `Promise.all` 并发注册校验。
3. **Mock 固定睡眠可配化**：
   - `packages/system-mocks/src/runtime/recordedDirectionsScenario.ts:96` 与 `recordedMindmapScenario.ts:63` 读取可选 `AW_MOCK_FOLLOWUP_DELAY_MS`（未设默认 `1000`），`mode-graph-development.ts:200` `rfc396-cancelable-call` 读取可选 `AW_MOCK_CANCELABLE_DELAY_MS`（未设默认 `3000`）；`rfc372Recorded.ts`、`rfc372-recorded-mindmap.spec.ts` 与 `rfc396GraphDevelopment.ts` 均在在途请求窗口内显式断言 `Generating questions` / `Cancel follow-up` / `/actions/:id/cancel` 竞态语义，因此默认保留安全的 `1000ms` / `3000ms` 窗口，同时为非竞态调用方提供环境变量覆盖入口。

### 1.4 A4：串行矩阵 / 多 daemon `os-core` / 浏览器重测并发化与 E2E SQLite `synchronous=OFF`

1. **纯 API 矩阵 `beforeAll` 分波并发（沿用 RFC-634 `workflow-matrix` 成熟范式）**：
   - `e2e/runtime-scenario-matrix.spec.ts` & `-claude.spec.ts`（`e2e/helpers/runtimeScenarioMatrix.ts`）：`maxConcurrentNodes: 8`，Wave 1 并发执行 6 项非计时场景（concurrency 4），Wave 2 并发执行 `timeout` + `cancel`（隔离负载抖动），`test.setTimeout(300_000)` 覆盖 `beforeAll`。
   - `e2e/rfc294-webhook-runtime-failures.spec.ts` & `-claude.spec.ts`：Wave 1 并发 3 项非超时场景，Wave 2 单独执行 `runTimeout`。
   - `e2e/workgroup-matrix.spec.ts` & `-claude.spec.ts`：`maxConcurrentNodes: 10`，`Promise.all` 并发执行 3 个独立工作组场景。
   - `e2e/business-workflow-scenarios.spec.ts`：`beforeAll` 并发执行 3 项独立纯 API 场景。
2. **4 份 `os-core` 多 daemon 规格精准并发化（同步更新 `rfc624-test-execution-contracts.test.ts`）**：
   - `e2e/crash-recovery.spec.ts`、`e2e/ops-local-recovery.spec.ts`、`e2e/rfc294-human-gate-restart-review.spec.ts`：每条用例均独立创建 tempdir + `allocateLoopbackPort()` 动态端口，启用 `test.describe.configure({ mode: 'parallel' })`。
   - `e2e/task-lifecycle-states.spec.ts`：保留共享 `sharedSlowDaemon` + `sharedHoldFile` 的 4 条用例在独立 `test.describe`（`mode: 'default'`，避免 worker 重复起 4 个 `sharedSlowDaemon`），将其余 3 条独立 daemon 用例（`failed`、`interrupted`、`awaiting_human`）移入同级 `test.describe` 开启 `mode: 'parallel'`。
   - 同步更新 `packages/backend/tests/rfc624-test-execution-contracts.test.ts:14-22,65-72` 的模式与 hook 预期。
3. **4 份浏览器重测并发化**：
   - `e2e/workflow-editor-inspector.spec.ts`：11 视口只读检查与 4 视口浅色 axe 扫面改为 3–4 并发 `browser.newPage()` 扇出，暗色/修改态用例保持末尾顺序执行。
   - `e2e/rfc310-digital-employee-journey.spec.ts`：`beforeAll` 中 15+ 独立工具草稿创建、校验与发布改用并发度 4 的有界并发池。
   - `e2e/ux-consistency.spec.ts`：只读浅色响应式/布局用例归入独立 `test.describe` 开启 `mode: 'parallel'`，主题/语言变更用例保留在独立串行 `describe` 中。
   - `e2e/rfc244-task-operations.spec.ts`：7 条纯 `page.route` 夹具用例共享 worker daemon 并发执行，第 8 条真实写库用例保持独立。
4. **E2E SQLite `PRAGMA synchronous = OFF`（编译期门控，严守 `FULL` 优先级）**：
   - 在 `packages/backend/src/db/client.ts:284` 严格按优先级设置：
     `const syncMode = opts.synchronous === 'FULL' ? 'FULL' : isE2eBuild && process.env.AW_E2E_SQLITE_SYNC_OFF === '1' ? 'OFF' : 'NORMAL'`（完全兼容 `rfc213-sqlite-synchronous.test.ts`；生产二进制将 `isE2eBuild` 常量折叠为 `false` 裁剪该分支）。
   - `e2e/harness.ts` `startDaemon()` 默认注入 `AW_E2E_SQLITE_SYNC_OFF: '1'`，提供 `sqliteSyncNormal?: boolean` 显式退出项。

### 1.5 A5：视觉回归 worker 级预置 daemon 与 slim install

1. **`e2e/visual-regression.spec.ts`**：
   - 保留现有 `cleanLightDaemon`（worker-scoped），新增 4 个 worker-scoped 只读预置夹具：`seededResourcesDaemon`（8 场景）、`editorWorkflowDaemon`（8 场景）、`rfc321SettingsDaemon`（4 场景）、`terminalTaskDaemon`（2 场景），每个均以 `if (!RUN_VISUAL_REGRESSION) { await use(null); return }` 守卫零启动。
   - 6 处只读暗色场景通过 `page.route('**/api/config')` 将只读响应的 `theme` 覆写为 `'dark'`（复用 L128 既有模式）；仅 3 处有唯一全局写副作用的场景保留 `isolatedDaemon`。
   - `waitForStableAuthenticatedShell(page: Page)` 保持签名与最后一行 `NAV_GROUPS` 锚点（严守 `e2e-visual-infrastructure.test.ts`），将末尾 500ms `page.waitForLoadState('networkidle')` 替换为 `await page.evaluate(() => document.fonts.ready)` + 既有显式 DOM 稳定断言。
2. **`e2e/rfc250-visual-states.spec.ts`**：
   - 新增专用的 worker-scoped `complexWorkflowDaemon`（幂等预置一次 `rfc250-visual-camera-agent` + `rfc250-complex-readable-workflow`，彻底消除 2 条 complex Workflow 用例共用 daemon 导致的 HTTP 409 `agent-name-in-use` 碰撞！）；
   - 逐场景审查其余 7 个场景的截图范围（尤其是 `fullPage: true` 页面是否渲染全局列表）：仅将确认不会受同 worker 兄弟测试行影响像素高度/列表项的场景并入 `sharedLightDaemon`，渲染全局资源/任务列表或需要特殊 stubMode（`clarify`）的场景继续保留 `isolatedDaemon` 确保 59/59 零像素漂移！
3. **`.github/workflows/visual-regression-nightly.yml`**：
   - 在 `Cache compiled frontend dist` 后增加 `.dist-input-digest` + `index.html` 验真步骤；命中且有效时走 `bun-e2e` 缓存 + `bun install --frozen-lockfile --filter '!@agent-workflow/frontend'`，失配自动回退全量安装。

---

## 2. Track B：后端运行时、调度与 PG/Migration 深度重构

### 2.1 B1：`SQLITE_APP_BATCH_POOL_FILES`、Nightly 纯 SQLite 批跑与 SQLite 基线缓存

1. **后端应用层共享批跑池（`SQLITE_APP_BATCH_POOL_FILES`）**：
   - 在 `packages/backend/tests/helpers/sharedPoolReset.ts` 集中导出 `resetBackendSharedPoolSingletons()`，由 `packages/backend/tests/setup.ts` 的 `afterEach` 在 `process.env.AW_TEST_SHARED_APP_POOL === '1'` 时调用，恢复已登记的 ~10 处可变进程单例状态（复用既有 `reset*ForTests()` 或模块自清理，绝不向 `src/` 新增违反 `rfc478`/`rfc546` 的公共导出或可变单例）。
   - 在 `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts` 新增 `analyzeSqliteAppBatchPurity` AST 守卫，强制池内文件满足：自身零 `mock.module` / `spyOn` / `process.chdir` / `setSystemTime` / `useFakeTimers` / `Bun.serve` / `http.createServer` / `Bun.spawn` / `startSystemMockSuite` / `setDefaultTimeout` / `process.env` 写操作 / 显式 `providers` 覆写；传递命中仅允许经审计的可重置单例清单与每测独立 tempdir 辅助；4 个批跑池严格两两不相交。
   - `scripts/ci/run-backend-shard.ts` 对 `SQLITE_APP_BATCH_POOL_FILES` 按目标每批 35 文件分块并发运行（在 `workers > 1` 与 `workers === 1` 两条 spawn 路径均透传 `{ ...baseEnv, AW_TEST_SHARED_APP_POOL: '1' }`）；含 `describeEachProvider` 的文件严守 `tier === 'core' && !hasPostgresqlUrl && AW_TEST_PROVIDERS === 'sqlite'`，经 AST 确证**零 `describeEachProvider` / 零 PG 引用**的纯 SQLite 子集（`PURE_SQLITE_UNIT_BATCH_FILES`）在 `tier === 'all'` Nightly 也开放非隔离批跑。
2. **`createInMemoryDb()` 与空库 `openDb()` 接入 SQLite 基线缓存（严守 `skipMigrations`/`generationId`/PRAGMA 与戳记顺序）**：
   - 在 `packages/backend/src/platform/persistence/sqlite/baseline.ts` 中：
     - `serializeSqliteBaseline(head)` 当 `process.env.AW_TEST_FIXTURE_CACHE_DIR` 为有效绝对路径时，按完整复合键 **`sha256(version | contractDigest | sqliteDigest | postgresqlDigest | metaTablesDigest)`** 在 `<cacheDir>/sqlite-template-<key>.sqlite` 以临时文件 + `renameSync` 原子缓存模板字节；
     - 抽出共享函数 `stampHydratedSqliteBaselineMetadata(sqlite, { generationId, now, bootstrap })`（被 `hydrateSqliteBaseline` 与 `openDb` 共同调用，确保 `applied_at`、`generation_id`、`created_at`/`activated_at`、定时种子列与 `bootstrap` 100% 逐字段戳记，绝不残留 `TEMPLATE_GENERATION` 或 `0` 时间戳）。
   - 在 `packages/backend/src/db/client.ts` 中（`OpenDbOptions` 无 `readOnly` 属性，按真实选项签名门控）：
     - `createInMemoryDb()` 经 `hydrateSqliteBaseline` 使用上述磁盘缓存的序列化基线字节；
     - `openDb(opts)` 仅当 `!opts.skipMigrations && opts.path.length > 0 && opts.path !== ':memory:' && !existsSync(opts.path) && !existsSync(opts.path + '-wal') && !existsSync(opts.path + '-shm')` 且 `AW_TEST_FIXTURE_CACHE_DIR` 有效时，在 `new Database(opts.path)` **之前**尝试 `copyFileSync` 预迁移基线模板文件到 `opts.path`（若复制异常则清理并静默回退正常 `installSqliteBaseline`，绝不落入 `DbCorruptionError`）；随后正常打开数据库、**先施加全部运行时 `PRAGMA`**，再在 `!opts.skipMigrations` 分支内执行 `stampHydratedSqliteBaselineMetadata(sqlite, { generationId: opts.generationId, now: Date.now(), bootstrap: 'required' })`，紧接着调用既有 `admitSqliteHistorySync` 与 `guardSqliteGenerationWrites(sqlite, opts.generationId)`。
3. **Core 分片偏移与 `5 → 4` 收拢（保留历史分片兼容）**：
   - `scripts/ci/backend-shards.ts:12-15` 将 `BACKEND_CORE_SHARDS` 由 `5` 调为 `4` 并把 `5` 移入 `HISTORICAL_BACKEND_CORE_SHARDS`；`SHARD_1_SETUP_OFFSET_MS` 随重叠安装与 `workers` 适配；同步更新 `ci-work.yml`、`root-test-entrypoint.test.ts`、`rfc631-ci-batch-and-tiering.test.ts`、`rfc627-backend-shard-planner.test.ts`、`ci-backend-timing-refresh.test.ts` 与 `ci-timings.yml`。

### 2.2 B2：`eachProvider.ts` 智能 PG 脏表重置 + 每 worker 模板槽 + P0 批跑

1. **PG 智能脏表重置（`packages/backend/tests/helpers/eachProvider.ts`）**：
   - 维护 `isPristineFromTemplate: boolean`：模板克隆刚完成时为 `true`；第 1 条测试跳过 `TRUNCATE`，若 `bootstrap !== 'required'` 则仅执行单行 `UPDATE auth_login_policy` 并同步刷新 `auth_login_policy` 的 `stableIdentity` 指纹，随后置 `isPristineFromTemplate = false`。
   - 初始化快照时（显式限定两个受管 schema：**`('agent_workflow', 'agent_workflow_meta')`**，绝不使用 `current_schema()`！），并将 `staticSnapshot` 缓存格式由 **`format: 1` 升级为 `format: 2`**（同步升级 `postgresqlTemplateCacheIdentity` 键避免读取缺字段旧缓存）：
     - 对**全部种子表**（移除 L662 `>= 64 KiB` 下限）记录 `seedTables` 集合、排序后的 `ctid::text || ':' || xmin::text` 指纹与行快照；
     - 查 `pg_constraint WHERE contype = 'f'` 计算**传递**父→子外键闭包 `fkDependents: Map<string, Set<string>>`（全限定 `schema.table` 键，父表被 `TRUNCATE CASCADE` 时必然连带清空所有后代子表）；
     - 查 `pg_sequences WHERE schemaname IN ('agent_workflow', 'agent_workflow_meta')` 发现全部序列，查 `pg_depend`（`deptype IN ('a', 'i')`）建立 `sequence -> owningTable` 映射（区分有表归属序列与无归属独立序列），并通过单条批量 `UNION ALL` 查询各序列关系本身（`SELECT '<schema>.<seq>' AS name, last_value::text, is_called FROM "schema"."seq"`——注意 PostgreSQL 17 的 `pg_sequences` 视图不含 `is_called` 列，直接查序列关系可同时精确捕获 `setval(seq, N, false)`！）记录每条序列的**基线状态 `(last_value, is_called)`**；
   - 第 2..N 条测试 `resetToSnapshot()` 时：
     - **非种子表脏检**：查 `pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('agent_workflow', 'agent_workflow_meta') AND c.relkind = 'r' AND pg_relation_size(c.oid) > 0`，并**严格过滤 `!seedTables.has(qualifiedName)`**（绝不对未动过的 4.2 MB `agent_workflow_meta.schema_history` 或 `auth_login_policy` 误标脏，100% 严守 `rfc395-harness-stable-seed-reset.test.ts:45-48`！）；
     - **序列脏检**：通过同一条批量 `UNION ALL` 查询所有已发现序列关系的 `(last_value::text, is_called)`（无序列时跳过），仅当当前 `(last_value, is_called)` **偏离快照基线**时才标记脏（有归属表的加入 `dirtyTables`，无归属表的加入 `dirtyUnownedSequences`）；
     - **种子表脏检**：仅通过 `ctid:xmin` 指纹对比、归属序列偏离、或下方 FK 级联闭合传播判定种子表变脏；
     - 按 `fkDependents` 展开整个受 `CASCADE` 影响的表闭合集 `truncatedSet`；若 `dirtyTables` 与 `dirtyUnownedSequences` 均为空则零 `TRUNCATE` 直接返回！否则仅对 `dirtyTables` 执行单条 `TRUNCATE TABLE ... RESTART IDENTITY CASCADE`，对 `dirtyUnownedSequences` 精确执行 `SELECT setval('<schema>.<seq>', <baselineLastValue>::bigint, <baselineIsCalled>)` 恢复至精确基线状态，再仅重插处于 `truncatedSet` 内的种子表并更新它们的 `stableIdentity`（若 `bootstrap !== 'required'` 且 `auth_login_policy` 被重插，补执行 `UPDATE auth_login_policy` 并更新指纹）。
     - 任意异常或未登记表出现时自动 fail-closed 回退完整 110 表 `TRUNCATE CASCADE`。
2. **每 worker 独立 PG 模板槽（严防空库污染 + 支持 0..7 槽位范围）**：
   - `run-backend-shard.ts`（`--pg-workers=3` 使用槽位 `0..2`）与 `run-postgresql-gate.ts`（`--concurrency=6` 使用槽位 `0..5`）租用 PG 槽位 `slotIndex` 时，向子进程显式注入 **`AW_TEST_PG_TEMPLATE_SLOT=<slotIndex>`**（不依赖库名正则解析）。
   - `eachProvider.ts` 校验 `AW_TEST_PG_TEMPLATE_SLOT` 为整数 **`0..7`**（匹配 `--workers=1..8` 与 `--concurrency=1..8`，其中 shard 最多建 3 份槽位模板、PG 门最多建 6 份 ~90 MB 远小于 4 GiB tmpfs），懒派生本槽专属模板 `<baseTemplate>_s<slot>`：创建 `<baseTemplate>_s<slot>` 时**严禁**在 `3D000`/`55006` 失败后回退 `CREATE DATABASE "<slotTemplate>"` 建空库——若克隆失败须立即 `DROP DATABASE IF EXISTS "<slotTemplate>" WITH (FORCE)` 并回退读取共享 `<baseTemplate>`，仅当 `CREATE DATABASE ... TEMPLATE "<baseTemplate>"` 成功后才视 `<baseTemplate>_s<slot>` 就绪！
3. **PG 门 P0 调度与模板槽一致性**：
   - `scripts/ci/rfc359-p0-mutations-core.ts` 既有的 `partitionBaselinePhase` 已将纯 SQLite/单元 P0 阶段按基线归并且严守 `validatePhaseLog` 与 `results.json` 合同；本项进一步在 `run-postgresql-gate.ts` 统一按 `workerIndex` 绑定每 worker 独立 `AW_TEST_PG_TEMPLATE_SLOT`，避免 P0 任务与普通 gate 文件跨 worker 争抢同一模板槽。

### 2.3 B3：V1/V2/V3/Q3 Harness 默认 `'truncate'` 与 `V3Harness` 冗余 DDL 修复

1. **`rfc395V1Harness.ts:345` vs `Rfc395FixtureGeneration`**：
   - 保持 `Rfc395FixtureGeneration` 自身构造默认值仍为 `'clone'`（严守 `rfc395-v3-template-and-truncate-parity.test.ts:320`）；
   - 将 `rfc395V1Harness.ts:345` 的默认 `resetStrategy` 切为 `'truncate'`，对显式断言新鲜数据库名/OID 的用例（如 `rfc625-source-manifest-native.test.ts:178-205`）显式标注 `{ resetStrategy: 'clone' }`，其余继续依赖 `rfc395FixtureGeneration.ts:385-425` `computePgStructureAndMeta` 在任何 DDL/`agent_workflow_meta` 漂移时 fail-closed 自动回退 `'clone'`。
2. **`rfc395V3Harness.ts:600-615,755-776`**：
   - 移除在即将 `DROP DATABASE WITH (FORCE)` 的库上白跑 `DROP SCHEMA agent_workflow CASCADE; DROP SCHEMA agent_workflow_meta CASCADE;` 的冗余步骤；当测试使用标准模板目标且未破坏目标库 DDL/meta 指纹时，以 `TRUNCATE` 复用目标库（同步通过 `installTargetSentinel(tx)` 恢复 `"agent_workflow_meta"."schema_migrations"` epoch-2 拒旧哨兵，并直接采样全部序列关系 `(last_value, is_called)` 准确捕获 `setval(seq, N, false)`）。
3. **补齐单版本 `initialSourceVersion` 与 `R2Harness` 惰性 `referenceDatabase`**：审计全部 `describeV1Providers`/`describeV2Providers`/`describeV3Providers` 套件并补齐缺失的单版本 `initialSourceVersion`（实盘审计补齐 2 处单版本套件 `rfc398-epoch1-codec-corrections.test.ts` 与 `rfc395-production-source-manifest.test.ts`，全仓合计 100 处声明覆盖 90 个测试文件；其余系多版本矩阵、自行 `installFrozenSqlite` 建库或无需该项的 V2/V3 套件），并将 `rfc395R2Harness.ts:129-145` 的 `referenceDatabase` 改为按需懒建。

### 2.4 B4：`main.ts` 子命令懒加载、SQLite release baseline 哨兵缓存与 Job 级摘要记忆化

1. **`packages/backend/src/main.ts` 懒加载**（放弃仓外 `main.bundle.js` 以零风险保留全部 10+ 处 `import.meta.dir`/`url`、`autoUpgradeChild.ts` 与 4 份 Worker 路径解析）：
   - 将重型子命令实现（`startCommand`、`developmentReload`、`commandBootstraps`、`epochMigration`、`backup`/`restore`）改为按子命令动态 `await import(...)`，并同步扩展 `packages/backend/tests/rfc474-entry-adapter-bootstrap-assembly.test.ts` 的 `sourceOfName` 使其同时识别解构式 `await import(...)` 与静态 `import`（严守精确模块来源边界不放松）。
2. **SQLite release baseline 哨兵缓存（`packages/backend/tests/helpers/releaseUpgrade/build.ts:767`）**：
   - 严格复刻同文件已验证的 `tryLoadPostgresqlBaselineFromTemplate`（L533-588）范式：
     - 当 `AW_TEST_FIXTURE_CACHE_DIR` 有效时，以完整键（`buildKey + tag + epoch1.sqlite receipts digest + seedsDigest + exemptions digest`）将首次生成的基线数据库（使用 `rowHome: BASELINE_HOME_SENTINEL, contentHome: null` 构建）原子写入 `<cacheDir>/sqlite-release-baselines/<key>.sqlite`；
     - 命中时 `copyFileSync` 到 `built.home`，严格复刻 `build.ts:821-843`（`buildExpectedCurrent`）与 `seed-ledger.ts:106-118`（`sqliteValue`）：在单个事务内先执行 `PRAGMA foreign_keys = OFF`、快照并 `DROP TRIGGER` 全部触发器（`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND sql IS NOT NULL`，防止 `obs_src_*_update`/`obs_delta_*_update` 与不可变 `BEFORE UPDATE` 触发器被哨兵改写误触！），再遍历所有用户表的全部列，筛选 **`typeof(col) = 'text' AND instr(col, ?) > 0`** 的匹配单元格——**逐单元格判断**：若 `JSON.parse(cell)` 成功则把 `BASELINE_HOME_SENTINEL` 替换为 JSON 转义后的 **`JSON.stringify(built.home).slice(1, -1)`**（妥善处理 Windows `C:\\Users\\...`），否则替换为原始 **`built.home`**（妥善处理普通路径列），随后重建全部触发器、恢复 `PRAGMA foreign_keys = ON` 并断言 `PRAGMA foreign_key_check` 为空，最后执行 `for (const seed of built.seeds) materializeSeedContent(seed, built.home)` 完整物化全部种子内容文件。
3. **Job 级 `sourceManifestImplementationDigest` & `processExecutableDigest` 记忆化（严格仅 CI 启用）**：
   - `AW_TEST_JOB_IMMUTABLE_ROOT=1` **严格仅在 CI 不可变检出环境导出**（由 workflow YAML `env:` 注入，或 `run-backend-shard.ts` / `run-postgresql-gate.ts` 仅在 `baseEnv.CI === 'true'` 时设置，本地运行绝不默认开启！）。
   - `rfc395SourceManifestFixture.ts:126-199` 与 `rfc398FrozenSqliteFixture.ts:71-78` 仅当 `process.env.AW_TEST_JOB_IMMUTABLE_ROOT === '1'`、`AW_TEST_FIXTURE_CACHE_DIR` 为有效绝对路径、且 `root === canonicalRepoRoot` 时，在 `<cacheDir>/job-identity-<bunRev>-<execSize>-<execMtime>.json` 读写一次计算好的 `sourceManifestImplementationDigest` 与 `processExecutableDigest`。本地开发或自定义临时 `root` 变异测试恒走实时遍历哈希。

### 2.5 B5：`sourceManifest.ts` 37 MiB 流式验签、`setup.ts` 并发安全、`rfc625` 并发、架构守卫与 Core 热点

1. **`sourceManifest.ts:39-119,258-311`（保留既有返回类型与 2-space 去缩进流式验签）**：
   - `readFixtureCacheReferenceCatalogs` 保持返回类型 `ReferenceCatalogs | null` 不变；在 `parseAndVerifyReferenceCatalogs(bytes)` 验签通过且输入本身已是规范字节时，直接执行 `referenceCatalogSerializedCache.set(verified, Buffer.from(bytes))`，彻底消除 L310 的重复 `serializeReferenceCatalogs`。
   - 针对磁盘上 `canonicalSchemaJson` 产出的 2-space 缩进 `{ "digest": "<hex>", "payload": { ... } }` 信封：提取 `"payload": ` 后的完整字节切片，以流式去每行 2 空格缩进（对应嵌套层级差 1 级）送入 `crypto.createHash('sha256')` 直接比对 `stored.digest`；若输入不是规范 2-space 格式或快路径摘要不等，**无缝回退**至原 `digestSchemaContract(payload)` 做权威核验（零误杀合法 JSON、零放过篡改 JSON）。
2. **`packages/backend/tests/setup.ts` 并发安全化**：
   - 将模块级单槽 `envAtTestStart` / `cwdAtTestStart` / `cwdEntriesAtTestStart` 升级为引用计数 `activeTestDepth`：仅在 `activeTestDepth === 0` 时捕获基线并自增，在 `afterEach` 自减至 `0` 时统一核对与恢复，杜绝 `test.concurrent` 兄弟用例交错清空快照。
3. **`rfc625-source-manifest-native.test.ts`**：将 3 组独立冷编译测试改为 `test.concurrent`（每例独立 PG scratch 库），压低全仓最慢文件（`155.4s → ~65s`）。
4. **5 大架构守卫提速（严禁跨 live `ts.Program` 共享可变 `SourceFile`）**：
   - `rfc629-shared-program-guards.test.ts` + `rfc629SharedProgramRules.ts`：在 `countBareTransactions` 与 `detectNodeRunIdOrder` 加入零漏报文本预筛；在 `sqliteQueryFindings` 跳过内建全局接收者（`Object`/`Promise`/`Reflect`/`Math`/`JSON`/`Array`/`Map`/`Set`/`Headers`）后再调 `checker.getTypeAtLocation`；按需懒建 `frontendProgram`（绝不与 `backendSharedProgram` 共享可变 `SourceFile` AST 节点）。
   - `rfc629-ci-optimization-invariants.test.ts`：共享单份文件级 `Map<string, ts.SourceFile>` + 零漏报子串预筛，消灭 3–4 次重复解析 ~7,000 文件。
   - `rfc624-migration-reference-guard.test.ts` + `rfc624MigrationSpecifiers.ts`：`Bun.Transpiler.scanImports()`（预处理 `#!` shebang）快扫 + 命中 ~307 文件回退 TS AST。
   - `rfc305-architecture-lock.test.ts`：`readSourceText` 直接 `readFileSync`，消除急切全仓 `getCensusIndex()`。
   - `rfc376-report.test.ts` + `rfc370-committed-architecture-source.test.ts`：按 40 位 `HEAD` commit SHA 记忆化 `readCommittedArchitectureSource(root, sha)`。
5. **Core Top 5 运行时热点**：
   - `rfc310-digital-employee-system-mock-e2e.test.ts`（`test.concurrent.each`）、`rfc396-mr-bridge.test.ts`（模板 git `cpSync` + 有界并发）、`rfc311-task-page-filtered-fastpath.test.ts`（3 角色只读并发）、`rfc363-preparation-process-recovery.test.ts`（7 崩溃点有界并发）、`rfc359-w28-task-list-facets-index-conformance.test.ts`（批量 `taskFixture`）。

### 2.6 B6：Migration 槽位感知双信号量调度（`--workers=4 --pg-workers=3`）与 `12 → 8` 片

- `scripts/ci/run-backend-shard.ts` 新增 `--pg-workers <N>`（默认等于 `--workers`；同步更新 `rfc627-backend-shard-planner.test.ts:436-473` 对 `parseRunBackendShardArgs` 的精确断言）。
- **严格分离 PG 与非 PG 单元 + 消除队头阻塞（Head-of-Line Blocking）**：
  - 静态判定 `isPureSqliteBackendTest(file)`（fail-closed：未确证纯 SQLite 一律 `usesPg = true`）；
  - 当 `pgWorkers < workers` 时，`buildShardExecutionUnits` 将 `isolated` 明确拆为 `pgIsolated`（`usesPg = true`）与多块 `nonPgIsolated`（`usesPg = false`，拆成 `Math.max(workers, 2 * workers)` 份细粒度子桶，让早完工的 PG worker 也能帮忙排空剩余非 PG 单元！）；
  - **槽位感知派发器（取代原线性 `nextUnit++`）**：维护空闲 PG 槽位队列 `freePgSlots = [0, ..., pgWorkers - 1]` 与待派发队列 `pendingUnits`（按权重降序）：
    - 若 `freePgSlots.length > 0`：优先弹出最重的待执行单元（若该单元 `usesPg === true`，同时弹出 1 个 `slotIndex` 并注入 `AW_TEST_PG_TEMPLATE_SLOT=<slotIndex>` 与对应槽位库 URL `aw_shard_slot_${pid}_${slotIndex}`）；
    - 若 `freePgSlots.length === 0`：**跳过**队头 `usesPg === true` 单元，立刻弹出最重的 `usesPg === false` 单元在空闲的第 4 个 CPU worker 上执行；仅当剩余全部单元均为 `usesPg === true` 时才异步等待任一 PG 槽位归还！彻底消除队头阻塞！
- `scripts/ci/backend-shards.ts:12-15` 将 `BACKEND_MIGRATION_SHARDS` 由 `12` 调为 `8` 并把 `12` 移入 `HISTORICAL_BACKEND_MIGRATION_SHARDS`；`ci-work.yml` `test-backend-migration`（8 片）与 `backend-full-nightly.yml`（20 片）统一启用 `--workers=4 --pg-workers=3`。

---

## 3. Track C：前端 Vitest 深度加速

1. **自定义权重分片器（`packages/frontend/tests/weightedShardSequencer.ts`）**：
   - 继承 `BaseSequencer`（`vitest/node`），**同时覆写 `shard(files)` 与 `sort(files)`**：
     - `shard(files)`：按权重降序 LPT 分配（优先读 `.github/frontend-test-timings.json`，缺省按项目类别 + 文件大小估重 `dom-isolated > dom-shared > node-isolated > source-guards`）；
     - `sort(files)`：显式检查 `this.ctx.config.sequence.shuffle`（`shuffle === true || (typeof shuffle === 'object' && shuffle.files)`），为真时使用 `this.ctx.config.sequence.seed` 执行确定性洗牌（与 Vitest 4.1.8 `RandomSequencer.sort` 语义完全一致），为假时委托 `super.sort(files)`。
2. **`setup.ts` 复位与 `setImmediate`**：
   - L166 `setTimeout(resolve, 0)` → `setImmediate`；
   - `afterEach` 与 `restoreWorkerBaseline` 补齐 `vi.unstubAllGlobals()`、`vi.unstubAllEnvs()`，环境初始化补默认 `Element.prototype.scrollIntoView ??= () => {}`。
3. **精简 `dom-isolated` 与扩充 `source-guards`**：
   - 迁出 28+ 份洁净 `dom-isolated` → `dom-shared` 与 ~15–20 份纯 Node → `source-guards`，同步更新 `rfc629-ci-optimization-invariants.test.ts` 与 `rfc624-test-execution-contracts.test.ts:186`。
4. **`experimental.fsModuleCache: true` + `pool: 'vmThreads'`（E3）**：
   - `packages/frontend/vitest.config.ts` 开启 `experimental: { fsModuleCache: true }` 并在 `ci-work.yml` / `e2e-cross-os-nightly.yml` 缓存 `node_modules/.experimental-vitest-cache`；
   - `dom-isolated` 启用 `pool: 'vmThreads'`（同步更新 `rfc624-test-execution-contracts.test.ts:186`；集中验证全量 909 文件 `--sequence.shuffle`，若个别文件遇 Happy-DOM `vm.Context` 边界则精准保留在 `threads` 并在 `acceptance.md` 如实记录）。

---

## 4. Track D & E：Workflow、构建缓存、原生工具链、精准分层与 Nightly 现代化

### 4.1 D1：Mock 二进制独立缓存（完整缓存键 + 自愈兜底）与 `e2e-only` 二进制缓存

1. `scripts/build-binary.ts` 新增 `--reuse-cached-mocks`（缓存命中且 `.mock-input-digest` 有效时跳过编译 `stub-opencode` + `system-mock-tool`）与 `--mocks-only`（仅编译两份 mock 二进制供 E2E 缓存驱逐自愈）。
2. `ci-work.yml` 与 `e2e-cross-os-nightly.yml`：
   - `build-binary*` 挂载 `actions/cache@v6`（完整键：`system-mocks-bin-v1-${{ runner.os }}-${{ runner.arch }}-bun-1.4.3-${{ hashFiles('packages/system-mocks/src/**', 'packages/system-mocks/package.json', 'packages/system-mocks/tsconfig.json', 'packages/shared/src/**', 'packages/shared/package.json', 'packages/shared/tsconfig.json', 'scripts/build-binary.ts', 'tsconfig.base.json', 'package.json', 'bun.lock') }}`，与 `.mock-input-digest` 输入完全一致！），仅向 workflow artifact 上传 `agent-workflow-e2e-*`（242 MB，瘦身 **36%**）；
   - 每个下游 E2E 作业挂载同一 `system-mocks-bin-v1-...` cache；**若 `cache-hit != 'true'`，在该 E2E 作业内立刻执行 `bun run scripts/build-binary.ts --mocks-only` 自愈编译**；
   - 在 `e2e-only`（`run_backend_full == false && run_frontend_full == false && run_e2e == true`）时，`build-binary*` 传 `--e2e-only` 并挂载 `actions/cache@v6` 缓存 `dist/agent-workflow-e2e-*`（键覆盖 `packages/backend/src/**`、`packages/backend/db/**`、`packages/backend/package.json`、`packages/backend/tsconfig.json`、`packages/shared/src/**`、`packages/shared/package.json`、`packages/shared/tsconfig.json`、`tsconfig.base.json`、`package.json`、`scripts/build-binary.ts`、`bun.lock` 与 `frontend-dist` 摘要）；**生产二进制 `version` 与 `doctor` smoke（含合入的 Windows `version`/`doctor` smoke，且强制带 `! -name 'agent-workflow-e2e-*'` 排除测试二进制）均显式门控于 `!e2e_only`**，确保 `--e2e-only` 下零寻找不存在的生产二进制（`e2e`/`stub`/`__managed-process-output-probe`/`system-mock-tool` smoke 照常执行）。

### 4.2 D2：PG 启库/安装重叠、Slim Install 扩面、Playwright 版本缓存 + `--only-shell`、`static-checks` 合并

1. **PG 启库与 `bun install` 重叠（同步更新 `rfc359-w8-ci-dual-engine-wiring.test.ts`）**：
   - 在 `test-backend-postgresql`、`test-backend-migration`、`backend-full-nightly` 中，先 `Setup Bun` + `actions/cache`，再用单步 bash（保留 `id: postgres`）后台并行运行 `bash .github/scripts/ci-postgresql-service.sh start <dbName>` 与 `bun install`（捕获 `bun install` 退出码但不提前中止，务必执行 `wait "$pg_pid"` 待 PG 启动结算后再一并判定退出码，确保 `always()` `Stop PostgreSQL` 清理稳定），随后保留独立 PG 连通探针与 `always()` `stop` 步骤。
   - 同步更新 `packages/backend/tests/architecture/rfc359-w8-ci-dual-engine-wiring.test.ts:104-113` `hasUbuntuPostgresWiring`：校验步骤内真实包含精确命令行 `bash .github/scripts/ci-postgresql-service.sh start <dbName>` 且位于 `checkout` 之后、`pg` 探针之前，严格不减弱任何双引擎接线约束。
2. **Slim Install 精准扩面（严守 `rfc629-shared-program-guards` 前端类型完整）**：
   - 扩展既有 `packages/frontend/devProxy.ts` 承接 `resolveViteDaemonTarget` / `DEFAULT_DAEMON_TARGET`（保留 `daemonProxy`），将 `rfc624-test-execution-contracts.test.ts` 改为静态 AST 检查 `vitest.config.ts`。
   - 立即切换为 `bun-e2e` 缓存 + `bun install --frozen-lockfile --filter '!@agent-workflow/frontend'` 的作业：`test-backend-postgresql`、`test-backend-migration`×8、`static-checks`、`visual-regression-nightly`（`frontend-dist` 命中时）、`maintenance-soak-nightly`（`frontend-dist` 命中时）、`evidence-soak-nightly`、`integration-opencode`。
   - 对运行全部 Core/Full 测试的 `test-backend`（4 片）、`backend-full-nightly`（20 片）与 `backend-macos-nightly`（6 片）：在集中验证阶段实测 `rfc629-shared-program-guards.test.ts` 在无 `packages/frontend/node_modules` 下 `detectNodeRunIdOrder` / `NODE_RUN_ORDER_EXCEPTIONS` 命中结果是否 100% 逐条一致——若一致则同步切换 slim install，否则保留完整安装（或将前端 `detectNodeRunIdOrder` 迁至 `packages/frontend/tests/` 后再切换），绝不静默失明。
3. **Playwright 版本缓存 + `--only-shell`（E3）**：
   - 从 `node_modules/@playwright/test/package.json` 提取精确版本作为缓存键（`${{ runner.os }}-playwright-shell-v1-${{ steps.pw-ver.outputs.version }}`）；功能 E2E 使用 `bunx playwright install --only-shell chromium`，`visual-regression-nightly.yml` 保留完整 `chromium`。
4. **合并 `scans` + `perf` + `docs` 为 `static-checks`（严守 `ci-design-link-selection.test.ts` 与历史 SHA 解析）**：
   - 在 `ci-work.yml` 合并为单 job `static-checks`：
     - 先独占运行 `bun run tests/perf/run.ts` + `diff.ts`（0.15s，零干扰基准）；
     - 并行执行静态扫描（`audit:gate`、`actionlint`、`shellcheck`、`gitleaks`、`schema-history --check`）；
     - 保留独立的 `lycheeverse/lychee-action@v2`（`lycheeVersion: v0.24.2`, `args: --offline --no-progress --verbose 'design/**/*.md'`, `fail: true`, 无 `if`）与紧随其后的独立步骤 `bun scripts/ci/check-design-links.ts`（带 `GITHUB_TOKEN` 与 `AW_DESIGN_LINKS_BASE_SHA`、无 `continue-on-error`），确保与 `ci-design-link-selection.test.ts:283-311` 的链接检查语义 100% 等价（仅将该测试查找的作业键由 `main.jobs.docs` 更新为 `main.jobs['static-checks']`）。
   - 同步更新 `ci.yml`、`scripts/ci/workflow-source.ts:35-98`（`resolveCiWorkSource` 同时接纳历史 14-job 集合与新 RFC-635 job 集合；`resolveNightlyBackendSource` 同时接纳 1-job 历史集合与新增 `typecheck-tsc-parity` 的 2-job 集合）、`rfc615-ci-calculation-admission.test.ts` 与 `root-test-entrypoint.test.ts`。
5. **Shard 1 `opencode-ai@latest` 并行安装**：使用独立 `BUN_INSTALL_CACHE_DIR="$RUNNER_TEMP/bun-global-cache"` 与 `bun install` 并行。

### 4.3 D3 + E1：`lint` 提速与 `oxlint-tsgolint` / `tsgo` 原生工具链升级

1. **新增开发依赖**：`oxlint@1.95.0`、`oxlint-tsgolint@7.0.2009`、`@typescript/native-preview@7.0.0-dev.20260707.2`（验证 `bun run audit:gate` 0 high/critical）。
2. **清理废弃 `baseUrl`**：`packages/{backend,frontend}/tsconfig.json` 与 `packages/backend/tsconfig.promises.json` 移除 `"baseUrl": "."`，统一 `"@/*": ["./src/*"]`。
3. **`lint:promises` 切 `oxlint --type-aware`**（保留 `lint:promises:eslint` + 浮动/误用 Promise 负对照单测）；**`typecheck` 切 `tsgo --noEmit`**（保留 `typecheck:tsc` 并接 `backend-full-nightly.yml` 新增的 `typecheck-tsc-parity` 作业与 `windows-platform.yml` 定时作业；移除 `ci-work.yml` `lint` 中不再需要的 `.tsbuildinfo` 缓存步并同步 `root-test-entrypoint.test.ts:299-300`）。
4. **`lint` 4 通道并发**：`test:shared` 批跑、`test:system-mocks` 3-worker 并行、`runDepcheck` 条件门控、合并 Prettier + ESLint 缓存为单步。

### 4.4 D4 + E2：精准路径分层、独立 `test-backend-targeted` 作业与 `ci-timings.yml` 全分支 fail-closed 对齐

1. **`scripts/ci/classify-ci-changes.ts` 零外网/零盘扫静态契约（兼容 `sparse-checkout: scripts/ci`）**：
   - 在 `scripts/ci/` 内维护受 `rfc629-ci-optimization-invariants.test.ts` AST 守卫锁定的静态常量清单：
     - `IMPORTED_BACKEND_TEST_FILES`（3 份被他文件导入的 fixture-test：`rfc395-v2-generic-fixtures.test.ts`、`rfc626-engine-fixtures.test.ts`、`rfc626-target-fixtures.test.ts`）；
     - `IMPORTED_FRONTEND_TEST_FILES`；
     - `BACKEND_TEST_META_GUARD_FILES`（全部扫描 `packages/backend/tests/` 的元守卫清单）；
     - `FRONTEND_TEST_META_GUARD_FILES`（全部扫描 `packages/frontend/tests/` 的元守卫清单）；
     - `PURE_SQLITE_BACKEND_TEST_FILES`（或复用 `isKnownPureSqliteBackendTest(file)` = `SHARED_BATCH_POOL_FILES ∪ SQLITE_MIGRATION_BATCH_POOL_FILES ∪ PURE_SQLITE_UNIT_BATCH_FILES` 的 AST 零 PG 静态白名单，由 `classify-ci-changes.ts` 与 `run-backend-shard.ts` B6 共同消费，**不触碰磁盘**即可判定 `targetedBackendNeedsPg`：任一改动测试不在该 AST 零 PG 白名单内——包括迁移测试、双引擎测试、PG 测试与任何新增测试——一律 fail-closed 设 `targetedBackendNeedsPg = true`！）。
   - **已删除测试文件处理**：`finalizeClassificationFromDiff` 改用 `git diff --name-status -z --no-renames`（或逐路径 `git cat-file -e ${compareHead}:${path}`）区分存在与已删除文件；`targetedBackendTests` / `targetedFrontendTests` 仅收录在 `compareHead` 真实存在的测试文件，绝不向 `bun test`/`vitest` 传入不存在路径；若全部改动均为删除测试文件，`test-backend-targeted` / `test-frontend-targeted` 仍执行非空的 `BACKEND_TEST_META_GUARD_FILES` / `FRONTEND_TEST_META_GUARD_FILES` 清单（绝不以 0 文件路径调用 `vitest` 或 `bun test`）。
   - **清晰统一的模式矩阵 + 独立 `test-backend-targeted` / `test-frontend-targeted` 作业**：
     - 当全部改动严格限于 `1..10` 份纯后端测试文件（+ `docs-only`），不含 `helpers/`/`fixtures/`，不含任何 `IMPORTED_BACKEND_TEST_FILES`：统一归类为 **`mode = 'standard'`、`backendTestMode = 'targeted'`、`runBackendFull = false`、`runFrontendFull = false`、`runE2e = false`、`runCrossOsE2e = false`**，并按上述纯静态白名单计算 `targetedBackendNeedsPg = targetedBackendTests.some((f) => !isKnownPureSqliteBackendTest(f))`（删除场景为空数组时 `false`）。
     - 在 `ci-work.yml` 新增**独立作业 `test-backend-targeted`**（不复用自带 `AW_TEST_PROVIDERS: sqlite` 的 `test-backend`！）：
       - 始终设 `RUN_CHAOS: '1'`、`RUN_GIT_NETWORK: '1'` 与 `AW_TEST_FIXTURE_CACHE_DIR`；
       - 当 `targeted_backend_needs_pg == true` 时：启动 PostgreSQL、同时设置 **`AW_TEST_POSTGRESQL_URL` 与 `RFC357_DATABASE_URL`**（防 `rfc357-postgresql-page.integration.test.ts:26-27` 静默跳过！）、保持 `AW_TEST_PROVIDERS` **未设置**（双引擎运行！）、挂载 `op-source-catalogs-v2` 与 `v3-history-catalogs-v1` 缓存防 41 目录冷编超时；
       - 当 `targeted_backend_needs_pg == false` 时：在执行步骤显式设 `AW_TEST_PROVIDERS: sqlite` 并登记到 `rfc359-w8-ci-dual-engine-wiring.test.ts:310-335` 精确白名单；
       - 当 `targetedBackendTests` 包含任一 `SHARD_1_PINNED_FILES`（`cli.test.ts`、`opencode-version.test.ts`）时条件安装 `opencode-ai@latest`；
       - 执行 `targetedBackendTests` + 全部 `BACKEND_TEST_META_GUARD_FILES`。
     - 在 `ci-work.yml` 新增**独立作业 `test-frontend-targeted`**（纯前端测试 `1..10` 份时触发）：将仓库相对路径剥离 `packages/frontend/` 前缀后传给 `bun run --filter @agent-workflow/frontend test`（附 `FRONTEND_TEST_META_GUARD_FILES`）。
     - 超 10 份、涉及共享夹具/被导入测试、或混入非测试/非文档文件时自动 fail-closed 回退完整 `standard` 或 `full`。
   - **修复过宽规则与保持 `scripts/ci/` 磁盘划分不变量**：
     - `FULL_TRIGGER_PATTERNS` L186 收窄为 `/^packages\/backend\/tests\/helpers\/.*(?:rfc395|rfc398|rfc625|rfc626)/`；
     - `scripts/ci/compose-backend-timings.ts` 与 `scripts/ci/refresh-backend-timings.ts` 移出 `FULL_TRIGGER_EXACT_PATHS` 归入 `STANDARD_ONLY_NON_FRONTEND_CI_SCRIPTS`（保持 `rfc634` `fullCiScripts ∪ STANDARD_ONLY_CI_SCRIPTS === readdirSync('scripts/ci')` 磁盘划分不变量！）；`.github/workflows/ci-timings.yml` 与 `.github/workflows/backend-full-nightly.yml` 单独归入新常量 `STANDARD_ONLY_NON_MIGRATION_WORKFLOWS`（绝不混入 `scripts/ci/` 数组）；
     - `isDocsOnlyPath()` 新增 `/^design\/[^/]+\/prototype\/.+$/` 与 `/^design\/[^/]+\/metrics\.json$/`（经 AST 零读取守卫锁定；保持 `docs/*.svg` 为 `standard`，完全兼容 `rfc627-ci-change-classification.test.ts:84`）；
     - Timings JSON 分流：纯后端 timings（`.github/backend-*-test-timings*.json`）→ `backendContractScope = 'timings', runE2e = false`；纯 E2E timings（`.github/e2e-test-timings.json`）→ `backendContractScope = 'e2e', runE2e = true, runCrossOsE2e = true`；**同时刷新后端与 E2E timings（混合提交）** → 取并集 `runBackendFull = false, runFrontendFull = false, runE2e = true, runCrossOsE2e = true, backendContractScope = 'all'`；
     - 新增 `runCrossOsE2e`（E2：纯 `packages/frontend/**` + docs/视觉快照设为 `false`）、`runDepcheck`、`backendContractScope`（`all | frontend | e2e | visual | timings`）。
2. **`ci.yml` `CI required` + `ci-timings.yml` + `refresh-e2e-timings.ts` + `refresh-backend-timings.ts` 端到端闭环**：
   - `ci.yml` `CI required` Bash 脚本显式校验 `BACKEND_TEST_MODE`、`FRONTEND_TEST_MODE`、`RUN_CROSS_OS_E2E`、`static-checks`、`test-backend-targeted`、`test-frontend-targeted` 全部结果（fail-closed）；
   - `scripts/ci/refresh-e2e-timings.ts` 新增 `--source=ci-linux-only`：在 `readE2EShardCounts` / `assertE2EShardTopology` 中将 `ci-work.yml` 拓扑投影为 `{ linux: counts.linux, macos: 0, windows: 0 }`，`requiresMergeBase = true`，`expectedArtifacts = counts.linux`，严格保留 `validatedBase.platforms.{macos,windows}` 不被覆写；
   - `.github/workflows/ci-timings.yml`：
     - 保持精确作业名匹配（`^Full CI / Backend frontend-contract tests \(ubuntu-latest\)$` 等与 `ci-work.yml` 严格一致）；
     - 新增 `e2e-linux-only-ci`（fail-closed 验证 `build-binary-{macos,windows}` 与 `e2e-{macos,windows}` 均为 `skipped`、4 片 Linux E2E 均为 `success`，且将 `e2e-linux-only-ci` 接入全部 4 处步骤 `if:` 条件：`setup-bun`、`download-artifact`、`Validate`、`upload-artifact`，调用 `--source=ci-linux-only --merge-base .github/e2e-test-timings.json`）；
     - 新增 `skip-targeted-test-only`（fail-closed 验证全部全量后端/E2E 分片均为 `skipped` 后干净退出）；
   - `scripts/ci/refresh-backend-timings.ts:264-270` `assertSafeBackendTimingUploads` 同步允许 `ci-work.yml:test-backend` 的上传条件（保留历史 `inputs.run_backend_full` 并支持 `inputs.backend_test_mode == 'full'`）。

### 4.5 D5：Nightly 现代化与 `windows-platform` 去重

1. **`.github/workflows/backend-macos-nightly.yml`**：18 片串行 → **6 片** `run-backend-shard.ts --tier=all --shard=N --total=6 --workers=3` + Shard-1-only 并行 `opencode-ai@latest` + `AW_TEST_FIXTURE_CACHE_DIR`（同步更新 `root-test-entrypoint.test.ts:582-586`）。
2. **`.github/workflows/e2e-full-nightly.yml` & `e2e-webkit-nightly.yml`**：新增共享 `build-binary --e2e-only` 作业与全套缓存（含 `system-mocks-bin` 自愈）；`e2e-full-nightly.yml` 维持 `--workers=1` 严守 `AW_E2E_ROUTE_JOURNAL` 并发稳定性与 `rfc349-functional-evidence.test.ts:107` 契约，直接享受共享 `--e2e-only` 构建与全套缓存节省的 65%–75% 准备开销。
3. **`.github/workflows/git-protocols-e2e.yml` & `maintenance-soak-nightly.yml`**：补齐 `bun-e2e`、`frontend-dist` 验真 slim install（`maintenance-soak-nightly` 仅在 `frontend-dist` 有效命中时走 slim install，失配自动回退全量安装）、`--e2e-only --reuse-frontend-dist` 与版本化 Playwright 缓存。
4. **`.github/workflows/windows-platform.yml`**：将 Windows 编译二进制 4 项 smoke 合入 `ci-work.yml:build-binary-windows`（其中生产二进制 `version` 与 `doctor` 均门控于 `!e2e_only` 且带 `! -name 'agent-workflow-e2e-*'` 排除测试二进制）；`windows-platform.yml` `typecheck-and-build` 仅在 `schedule` / `workflow_dispatch` 运行（并跑 `typecheck:tsc` 对拍）。

---

## 5. 测试策略

1. **新增综合回归套件 `packages/backend/tests/rfc635-ci-e2e-lpt-backend-pool-pg-smart-reset-toolchain-and-tiering.test.ts`**：
   - A2：4-Tier LPT 分档、`playwright.ci.config.ts` 严格不残留重复 `chromium` project 且保留 `1280×800` viewport、`parseE2EDiscovery` 跳过匿名 `describe` 空标题与 `parseE2EShardPlan` 保留 `titlePath`、`E2ETimingsReporter` 在 `onBegin`/`onTestBegin`/`onTestEnd` 统一按 `runtimeTestId -> canonicalPlanId` 映射及重复/未匹配键 fail-closed 测试；
   - A3/A4：`effectiveE2eLeaseMs`/`effectiveE2eRetryBackoffMs`/`AW_E2E_SQLITE_SYNC_OFF`（含 `opts.synchronous === 'FULL'` 优先级）及 `docs/env-flags.md` 登记校验；
   - B1/B6：`SQLITE_APP_BATCH_POOL_FILES` 四池互斥、`openDb` 基线复用（含 `skipMigrations`、`generationId`、PRAGMA 与时间戳校验）、`run-backend-shard.ts --workers=4 --pg-workers=3` PG/非 PG 单元分离与槽位感知无队头阻塞调度单测；
   - B2：真实 PostgreSQL（双引擎）下智能脏表重置 vs 全量 110 表 `TRUNCATE CASCADE` 逐表/两 schema（`agent_workflow` + `agent_workflow_meta`）/不动种子表零重建（`schema_history`）/传递 FK 级联/基线非空序列与无归属序列/小种子表/删空行等价性测试；
   - B4/B5：`sourceManifest.ts` 2-space 去缩进流式验签（规范字节 + 紧凑/重排合法 JSON 回退 + 篡改字节拒绝）、`releaseUpgrade` SQLite 哨兵缓存路径改写（含 Windows 反斜杠 JSON 转义）与内容文件物化、`AW_TEST_JOB_IMMUTABLE_ROOT` 仅 CI 隔离测试；
   - C1：`WeightedShardSequencer` 均衡度与 `--sequence.shuffle` 两个不同 seed 产生不同确定顺序的验证；
   - D4/E1/E2：`classify-ci-changes.ts` 全部新分支（含已删除测试文件、>10 文件 fail-closed、被导入测试 fail-closed、混合 timings 并集、`runCrossOsE2e`、`runDepcheck`、`backendContractScope`）、`refresh-e2e-timings.ts --source=ci-linux-only`、`workflow-source.ts` 新旧 job 集合兼容与 `oxlint-tsgolint` 浮动/误用 Promise 负对照自证测试。
2. **同步更新既有契约/守卫测试与登记文档**：
   - `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts`
   - `packages/backend/tests/architecture/rfc359-w8-ci-dual-engine-wiring.test.ts`（`hasUbuntuPostgresWiring` 重叠启库校验 + `test-backend-targeted` 非 PG 步骤显式白名单）
   - `packages/backend/tests/ci-design-link-selection.test.ts`（`main.jobs['static-checks']` 保持 `lychee-action@v2` 与 `check-design-links.ts` 全部约束）
   - `packages/backend/tests/rfc474-entry-adapter-bootstrap-assembly.test.ts`（`sourceOfName` 兼容动态 `await import(...)` 来源验证）
   - `packages/backend/tests/rfc615-ci-calculation-admission.test.ts`
   - `packages/backend/tests/root-test-entrypoint.test.ts`（L299-300 缓存数、L582-586 6 片 macOS、L965-967 `static-checks`、Core 4 片 / Migration 8 片）
   - `packages/backend/tests/rfc624-test-execution-contracts.test.ts`（L8 AST 读 `vitest.config`、L14-22/65-72 并发模式、L186 `domIsolated.pool`）
   - `packages/backend/tests/ci-e2e-shards.test.ts`（兼容可选 `titlePath` + 4-Tier 回归）
   - `packages/backend/tests/rfc627-ci-change-classification.test.ts`（L127-144/158-163/234-240 新分层预期）
   - `packages/backend/tests/rfc627-backend-shard-planner.test.ts`（L227 `SHARD_1_SETUP_OFFSET_MS`、L436-473 `parseRunBackendShardArgs` `pgWorkers`）
   - `packages/backend/tests/ci-backend-timing-refresh.test.ts`（4 片 core 与 `backend_test_mode == 'full'`）
   - `packages/backend/tests/rfc631-ci-batch-and-tiering.test.ts`（L53-56 新分片数与历史分片数组）
   - `packages/backend/tests/rfc632-ci-parallel-and-acceleration.test.ts`（L39 改从 `devProxy.ts` 导入、L912 `ci-timings.yml` 新模式）
   - `packages/backend/tests/rfc634-ci-pg-tmpfs-scheduler-vitest-e2e-and-tiering.test.ts`
   - `packages/frontend/tests/e2e-visual-infrastructure.test.ts`
   - `docs/env-flags.md`（登记 `AW_E2E_LEASE_MS`、`AW_E2E_RETRY_BACKOFF_CAP_MS`、`AW_E2E_SQLITE_SYNC_OFF`，更新 `AW_TEST_FIXTURE_CACHE_DIR` 说明）
3. **集中验证（严格遵守硬规则 1）**：先完成 Track A–E 全部实现与全部测试用例编写，再统一执行本地验证 → 独立只读功能实现门 → 推送托管全模式验收 → 刷新三份 timing 基线并落档 `acceptance.md`。

## 6. 验收期修订（2026-12-02，托管验收之后）

托管验收查出的问题与处置见 [acceptance.md](./acceptance.md) §4。其中改变了本设计的有下面几处，以此为准：

1. **§4.5 第 1 条：`backend-macos-nightly` 用 `--workers=2`，不是 3；`timeout-minutes: 40`。** macOS 机器是 3 核、7 GB。3 个 worker 时，起真 daemon 和跑整条场景的用例抢不到 CPU（run `46838438935` 分片 5、6 的 30 秒超时）。
2. **`scripts/ci/run-backend-shard.ts` 新增一条调度规则：内存大户在小内存机器上单独先跑。**
   - `MEMORY_HEAVY_BACKEND_TEST_FILES`：自己的进程要几个 GB 的用例文件，目前只有 `architecture/rfc629-shared-program-guards.test.ts`（建两个带类型检查器的 TypeScript program，单独 3.5 GB）。
   - 机器内存小于 `LOW_MEMORY_RUNNER_BYTES`（12 GiB）且 `--workers` 大于 1 时，`splitMemoryHeavyUnits` 把这些文件从所在的批里取出来，各自成为一个 `exclusive` 批；调度器先逐个跑完 `exclusive` 批，再启动 worker 池。文件沿用原批的隔离方式与环境变量。
   - 16 GB 的 Ubuntu 机器上不触发，§2.1 / §2.6 描述的调度不变。
   - 每个批的汇总行多一项 `peak rss`（子进程的内存峰值）。
   - 这条规则是为 D5 补的：6 片多 worker 的布局让分片 2 的共享只读批（4.5 GB）与别的 worker 同时运行，7 GB 的机器换页，批内用例超时。
3. **§4.4：`ci-timings.yml` 判断 `e2e-linux-only-ci` 时，被跳过的 macOS / Windows 作业按未展开的矩阵作业名识别。** 被作业级 `if` 跳过的矩阵作业在 jobs API 里只列一条，名字里是字面的 `${{ matrix.os }}`，不带操作系统名。
4. **`packages/backend/tests/rfc213-restore.test.ts` 不再用 `test.concurrent`**（RFC-632 引入）。macOS 上 `bun test` 的并发用例里子进程的退出可能收不到，备份会卡到用例超时；确切触发条件没有查到，所以只去掉这份文件的并发。
5. **§3 C2：`packages/frontend/tests/setup.ts` 在每个用例之后、每个文件前后复位 react-dom 的指针状态。** `dom-shared`（`isolate: false`）里同一 worker 的文件共用一份 react-dom，前一个用例留下的「鼠标按下」会让后面用例的 `onSelect` 不触发。
6. **§1.4 A4：`e2e/workflow-matrix.spec.ts` 并发预跑的单任务等待上限是 120 秒**（助手默认 45 秒，慢的 Windows 机器上不够）。
