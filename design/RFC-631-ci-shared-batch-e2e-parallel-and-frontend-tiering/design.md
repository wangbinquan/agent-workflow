# RFC-631 技术设计：CI 纯单测共享批跑、架构扫描与迁移夹具加速、E2E 关键路径压缩及前后端双向分层

## 1. 目标架构对齐（RFC-294 总纲）

本 RFC 90% 以上改动位于 `scripts/ci/`、`.github/workflows/`、`packages/backend/tests/` 与 `e2e/`。触及 `packages/backend/src/` 的 4 处生产改动全部按 RFC-294 目标分层落位，零新增 `routes/` / `services/` 平铺代码，零新增跨域内部 import，无偏离项：

| 生产文件路径                                                                                                                                                                                                                  | 所属 bounded context / 层                                     | 改动职责                                                                                                                                                                                                                                                                                          | 架构合规说明                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/backend/src/bootstrap/epochMigrationAuto.ts`、`epochMigrationEntry.ts`、`epochMigration.ts`、`epochMigrationHosted.ts`、`epochMigrationHostedEntry.ts`、`platform/persistence/migration/target/preflightAdapter.ts` | `bootstrap/` 装配层与 `platform/persistence/migration/target` | 将 `catalogArtifacts` 改为支持惰性函数 `readonly PostgresqlCatalogArtifact[] \| (() => readonly PostgresqlCatalogArtifact[])`，并在 `epochMigration.ts` 与 `epochMigrationHosted.ts` 复用同一 memoized resolver，仅在真正涉及 PostgreSQL 源/目标/scratch 时求值 `persistencePostgresqlCatalogs()` | 纯惰性求值，兼顾纯 SQLite 零加载、SQLite → PostgreSQL 跨引擎迁移/恢复与 hosted 组合层 100% 正确，零新增跨域边                                                             |
| `packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts`                                                                                                                                                | `platform/persistence/migration/freeze`                       | 在 `openPostgresqlScratch({ requireEmpty: true })` 通过之后缓存不可变 `ReferenceCatalogs`（进程内 `Map` + 可选 job 本地 `AW_TEST_FIXTURE_CACHE_DIR`）                                                                                                                                             | 纯 `platform/persistence` 内部优化；新增环境变量 `AW_TEST_FIXTURE_CACHE_DIR` 登记于 `docs/env-flags.md`                                                                   |
| `packages/backend/src/modules/system-operations/infrastructure/local/nativeDaemonStartupLease.ts`                                                                                                                             | `modules/system-operations/infrastructure/local`              | 在 `startup-waiting-upgrade` 日志与测试检查点之后，将 L43 无条件 `Bun.sleep(2000)` 改为每 50ms 探测 `!liveAutoUpgrade(appHome)`（上限仍为 2000ms）                                                                                                                                                | 纯 `infrastructure/local` 内部轮询优化，不重复触发日志或检查点，不改变外部超时语义与返回值                                                                                |
| `packages/backend/src/modules/event-center/infrastructure/eventStore.ts`                                                                                                                                                      | `modules/event-center/infrastructure`                         | 增加构建期 `AW_E2E_BUILD` 门控的 `AW_E2E_OBSERVER_POLL_CAP_MS` 观察器轮询上限                                                                                                                                                                                                                     | 严格对齐 `modules/collaboration/infrastructure/humanGateDecisionE2eBarrier.ts` 先例：生产编译 `AW_E2E_BUILD=false` 死代码消除，零生产行为变化；登记于 `docs/env-flags.md` |

---

## 2. Track A1：后端只读共享批跑池、`census.ts` 语料缓存与架构守卫算法优化

### 2.1 只读共享批跑池准入契约与 `scripts/ci/backend-shared-pool.ts`

1. **零依赖叶模块 `scripts/ci/backend-shared-pool.ts`**：
   - 作为无值导入（零第三方依赖、且不反向值导入 `./backend-shards`，避免与 `backend-shards.ts` 形成循环初始化依赖）的纯叶模块，纳入 `rfc615-ci-calculation-admission.test.ts` 零第三方依赖清单。
   - 导出：
     - `SHARED_BATCH_POOL_FILES: readonly string[]`：经 AST 传递闭包静态验证纯净的后端 `core` 测试文件有序列表（仅含 `HEAD` 已跟踪测试，绝不纳入工作树未跟踪的并发 RFC-630 文件；首批约 ~774 份：纯单测 + 只读 FS / AST / 架构源码守卫，含 7 份把 `setDefaultTimeout(...)` 改为单测参数超时后的 `architecture/*.test.ts`）。
     - `SHARED_CORPUS_CLUSTER_FILES: readonly string[]`：`SHARED_BATCH_POOL_FILES` 的严格子集（~83 份调用 `backendUnits(ROOT)` / `packageSrcUnits(ROOT, ...)` 的只读守卫）。
     - `partitionSharedBatchFiles(files: readonly string[]): { shared: string[]; isolated: string[] }`：确定性拆分为非隔离批跑组与隔离组，保持原排序且零重叠、并集等于输入。

2. **AST 传递闭包纯净守卫（扩展 `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts`）**：
   - 保持 `rfc629-ci-optimization-invariants.test.ts` 中 `toBeGreaterThanOrEqual(500)` 最大语料下限不变（**零修改 `architecture/guard-manifest.json`**，彻底规避与并发 RFC-630 的冲突），同时在 `packages/backend/tests/rfc631-ci-batch-and-tiering.test.ts`（文件名不命中 `GUARD_FILE_NAME_PATTERN`）断言更严格的 `>= 2500` 后端语料下限与 `SHARED_BATCH_POOL_FILES.length >= 700` 下限。
   - 导出纯函数 `analyzeSharedBatchPurity(entryRelPath, readSource)`：沿本地 helper（`packages/backend/tests/**`）与 `packages/backend/src/**` 全部 value import（跳过 `import type` 与类型专用导入）做传递闭包遍历，**遇任一污染向量即拒绝**：
     - **测试框架全局污染**：`mock.module`、`jest.mock`、`vi.mock`、`spyOn`、`setDefaultTimeout`、`expect.extend`、`setSystemTime`、`useFakeTimers`；
     - **进程与 JS 全局污染**：任何 `process.env` 写入/删除/`Object.assign(process.env, ...)`、`process.chdir`、`process.exit`、`process.kill`、`process.umask`、`process.on`/`once`、`process.stdout`/`stderr` 属性写、`globalThis`/`global`/`Date`/`Math`/`console`/`Bun`/`fetch`/`Object.prototype` 属性写；
     - **I/O、数据库、子进程、网络与定时器**：`writeFile*`/`appendFile*`/`mkdir*`/`mkdtemp*`/`rm*`/`unlink*`/`rename*`/`cp*`/`copyFile*`/`chmod*`/`openSync`/`Bun.write`、`bun:sqlite`/`pg`/`createTestDb`/`describeEachProvider`/`openDb`/`testDatabase`/`eachProvider`、`node:child_process`/`Bun.spawn`/`Bun.spawnSync`、`node:http`/`node:https`/`node:net`/`Bun.serve`/`fetch`/`WebSocket`/`Worker`、`setInterval`/`setTimeout`；
     - **可变模块单例传递闭集**：`architecture/module-singleton-exceptions.json` 中的全部可变项（排除明确不可变/WeakMap/WeakSet 记忆化白名单），**外加** AST 实证补全的 18 处未在例外表中的模块级可变状态文件（`routes/registry.ts`、`platform/operations/catalog.ts`、`bootstrap/persistenceSchema.ts`、`ws/broadcaster.ts`、`auth/oidc/{endpoints,flow}.ts`、`platform/health/recoveryCounters.ts`、`platform/configuration/fileConfiguration.ts`、`platform/execution/local/process.ts`、`modules/collaboration/infrastructure/clarifyFollowupActivity.ts`、`modules/intent/application/turnEngine.ts`、`modules/resource-catalog/application/agents/agentLaunchReservation.ts`、`modules/runtime-management/infrastructure/drivers/opencode/models.ts`、`modules/task-execution/infrastructure/taskDriverLifecycle.ts`、`platform/persistence/migration/artifactDirectoryCache.ts`、`platform/persistence/migration/freeze/sourceAccess.ts` 及可变测试 helper `gitHttpRemote.ts`、`schemaFixture.ts`、`rfc395SourceManifestFixture.ts`）。
   - **子集健全性断言（不锁死未来新单测）**：
     - `SHARED_BATCH_POOL_FILES` 内每一项必须：存在于磁盘、无重复、属于 `core` tier、且 `analyzeSharedBatchPurity` 返回空违规数组；
     - `SHARED_CORPUS_CLUSTER_FILES` 必须是 `SHARED_BATCH_POOL_FILES` 的严格子集；
     - 配齐 10+ 组负夹具（伪造 `mock.module`、`spyOn`、`setDefaultTimeout`、`process.env.X = '1'`、`writeFileSync`、`Bun.spawn`、传递 helper 写文件、传递引入 `routes/registry.ts` / `persistenceSchema.ts`、`import type` 放行对照）。
   - 为避免 7 份 `architecture/*.test.ts`（如 `rfc431-standalone-selections.test.ts:20` 等）因顶层 `setDefaultTimeout(N)` 被排除出共享池，将其改为单测级超时参数 `test(name, fn, N)`（不改变任何超时阈值或断言）。

### 2.2 `run-backend-shard.ts` 双通道执行与 `planBackendShards` 语料聚拢

1. **`scripts/ci/backend-shards.ts` 与 `scripts/ci/compose-backend-timings.ts`**：
   - `BACKEND_CORE_SHARDS = 10`；新增 `HISTORICAL_BACKEND_CORE_SHARDS = Object.freeze([12, 16] as const)`（供 `refresh-backend-timings.ts` 与 `compose-backend-timings.ts` 兼容历史 `12` / `16` 分片提交，`compose-backend-timings.ts:9,28` 同步改为 `[BACKEND_CORE_SHARDS, ...HISTORICAL_BACKEND_CORE_SHARDS]`）。
   - `planBackendShards()`：当 `tier === 'core'` 时：
     - 保持 `SHARD_1_PINNED_FILES`（`cli.test.ts`、`opencode-version.test.ts`）钉在 shard 1（索引 `0`）；
     - 新增语料聚拢规则：当 `total >= 2`、输入中扣除 `pinnedSet` 后命中 `SHARED_CORPUS_CLUSTER_FILES` 的文件非空，且扣除 shard 1 固定文件与本聚拢组后**剩余未分配文件数 `>= total - (pinnedShard1Count > 0 ? 2 : 1)`**（确保绝不会对小规模合成输入制造空分片）时，将全部命中的聚拢文件按字典序排序后集中分配至 shard 2（索引 `1`）；
     - 聚拢权重估算（严禁永久 500ms 封顶）：仅当这批聚拢文件当前 `weights` 的中位数 `> 2_000` ms（表示尚为 RFC-631 前未刷新的隔离冷启权重）时，对排序后的第 1 份文件计全权重、其余第 `2..N` 份按 `Math.max(100, weight - 2_000)` 扣除单次语料解析冷启；一旦刷新后中位数 `<= 2_000` ms，直接使用真实 `weight` 不做任何截断！排序确定选取首文件，严格保持输入顺序无关性（`reversed.toEqual(plan)`）；
     - 随后其余全部文件按 LPT 贪心均衡分配到全部 `total` 个分片（含 shard 1 与 shard 2），并补齐 **0ms 权重空分片保护**：当剩余待分配文件数 `<= 当前空分片数` 时仅在空分片中选最小桶，且 `estimatedShardMs` 打平时优先选择 `assignments[candidate].length === 0` 的空分片，彻底防止 0ms 预置文件导致尾部空分片异常；无空分片、零重复、并集严格等于 `files`。

2. **`scripts/ci/run-backend-shard.ts`**：
   - `buildBunTestCommand(options, files)` 新增可选参数 `isolate?: boolean`（缺省 `true`，完全向后兼容 `rfc349-functional-evidence.test.ts:78-81` 与既有调用）。仅当显式传 `isolate: false` 时省略 `--isolate`。日志直接输出 `${selectedFiles.length} files`（替换原 `command.length - (options.coverage ? 9 : 7)` 魔数计数）。
   - `runBackendShard()` 执行策略：
     - 当 `options.tier === 'core' && !options.coverage` 且 `partitionSharedBatchFiles(selectedFiles)` 中 `shared.length > 0`：
       1. 先清理 `timingsPath` 及两个临时文件 `${timingsPath}.shared.json`、`${timingsPath}.isolated.json`；
       2. 运行共享通道：`bun test --randomize --seed=${options.seed} --timings=${sharedPath} --update-timings ...shared`（无 `--isolate`，不注入多余 env 变量，`census.ts` 按规范仓库根自动生效）；若退出码非 0 立即清理临时文件并返回该退出码；
       3. 若 `isolated.length > 0`，运行隔离通道：`bun test --isolate --randomize --seed=${options.seed} --timings=${isolatedPath} --update-timings ...isolated`；若退出码非 0 立即清理并返回该退出码；
       4. 校验两份 timings JSON 的 `version === 1`、键集无交集、合并后经 `assertTimingsMatchPlannedFiles(merged, selectedFiles)` 精确闭合，最后原子写入 `timingsPath` 并删除临时文件。
     - 当 `options.coverage` 为 `true`（`backend-full-nightly.yml`）或 `tier !== 'core'` 时：维持原单次 `--isolate` 调用，彻底规避两次 `--coverage` 互相覆盖 `./coverage/lcov.info` 的风险。

### 2.3 `census.ts` 只读内存缓存与 6 处架构守卫 $O(N^2)$ 修复

1. **`packages/backend/tests/architecture/census.ts`**：
   - 定义 `CANONICAL_REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..')`。
   - 仅当 `resolve(repoRoot) === CANONICAL_REPO_ROOT` 时，对 `packageSrcUnits(repoRoot, pkg)` 启用模块级只读缓存 `Map<string, readonly SourceUnit[]>`，返回浅拷贝 `[...cached]`（保护调用方数组操作不污染缓存）；对任何其他路径（测试临时目录负夹具）永不缓存。
   - **双重收益**：
     - 在 `--isolate` 单文件内立刻消除重复调用（`rfc317-transition-table-oracle` 4×、`rfc380-daemon-module-bundles` 3×、`rfc395-v1-frozen-source` 2×、`rfc395-v2-dormancy` 2×、`rfc328-architecture-guards` 2×、`rfc475` 2×）；
     - 在共享批跑进程中跨 shard 2 全部 ~83 份只读守卫只解析 1 次 `backendUnits(ROOT)`（~2.5s 总计替代 ~225s）。
   - 注意：只缓存于 `CANONICAL_REPO_ROOT` 时，共享批跑池的 AST 守卫已保证池内零 FS 写入，因此磁盘源码在共享进程生命周期内恒定不变。

2. **6 处高收益算法优化（零断言变化、零 `guard-manifest.json` 改动）**：
   - **`architectureReport.ts`**：
     - `resolveSpecifier`（`L606-607`）：为 `allUnits` 建立 `WeakMap<readonly SourceUnit[], Map<string, SourceUnit>>` 路径索引，保持 `attemptsFor` 候选顺序逐一 `byPath.get(attempt)`（$O(N) \to O(1)$）；
     - `symbolImports(unit, allUnits)` 按 `(allUnits -> WeakMap<SourceUnit, ...>)` 记忆化（消除 3 遍重复扫描中的 2 遍）；
     - `topLevelNamedNodes(unit)` 用 `WeakMap<SourceUnit, ...>` 记忆化；
     - `buildPublicSurfaces`（`L1668`）与 `buildFacades`（`L2514`）预先按 `toFile` / `fromFile` 索引 `observedEdges`。
     - `rfc376-report.test.ts` 保留完整的双次 `readReportSource` + 双次 `buildArchitectureReport` 字节确定性校验（预计 36.6s → ~14–16s），`rfc376-structural-guards.test.ts` 同步提速 ~6s。
   - **`rfc349-schema-contract.test.ts`**：`sourceMentionsArchiveTable` 仅在 `unit.text.includes('CODE_HISTORY_TABLES')`（或目标表名子串）时再调 `ts.createSourceFile` 剥除注释/字符串，跳过其余 99.9% 无关文件（13.2s → ~2–3s）。
   - **`rfc359-converged-twins.test.ts`**：单遍扫描 `UNITS` 预建「声明函数名 → 文件」与「引用标识符 → 文件」索引替代逐 twin 线性遍历（9.9s → ~2–3s）。
   - **`rfc389-maintenance-worker-root.test.ts`、`rfc401-resource-write-participants.test.ts`、`rfc431-standalone-selections.test.ts`**：对单文件 AST 检查结果按 `SourceUnit` 对象引用做 `WeakMap` 缓存，使 10–25 次 `replace()` 负夹具只重新检查被替换的那 1 份新 `SourceUnit`（合计省 ~18s）。
   - **`rfc455..rfc468` 门面退役守卫（9 份，~73s）**：在逐文件调用 `sourceUnit()` 之前对原始文本做无损目标标识符/路径段子串预筛（不存在任何目标词根的文件绝不可能产生匹配引用），省 ~55–60s。

---

## 3. Track A2：Linux E2E 关键路径压缩与多 Daemon 复用

### 3.1 Linux `e2e` 3 → 4 分片与 `ldd` 门控 `playwright install-deps`

1. **分片拓扑升级（`4/2/2`）**：
   - `.github/workflows/ci-work.yml:756-757`：`e2e` 矩阵改为 `shard: [1, 2, 3, 4]`、`shards: [4]`。
   - `scripts/ci/refresh-e2e-timings.ts`：
     - `E2E_SHARD_COUNTS = Object.freeze({ linux: 4, macos: 2, windows: 2 } as const)`；
     - `E2EShardTopology` 联合类型同时保留 `{ linux: 4; macos: 2; windows: 2 }`（当前）、`{ linux: 3; macos: 2; windows: 2 }`（RFC-629 历史）、`{ linux: 3; macos: 3 | 4; windows: 4 }`（更早历史）与 `{ linux: 0; macos: 3; windows: 4 }`（cross-OS nightly）；
     - `isPartialOsCoreCiTopology` 接受 `(linux === 3 || linux === 4) && macos === 2 && windows === 2`；
     - `assertE2EShardTopology` 对 `e2e` 接受 `[3, 4]`；同步更新 L90/L101/L176 的报错文案包含 `4/2/2`；
     - `ci-timings.yml` 无需修改即可自动下载 4 片 Linux + 2 片 macOS + 2 片 Windows 并校验。
   - 同步更新 `root-test-entrypoint.test.ts`、`rfc615-ci-calculation-admission.test.ts`（含 `standardCalculationJobs: 30 → 29`、`fullCalculationJobs: 58 → 57`）、`ci-e2e-timing-refresh.test.ts`、`ci-e2e-shards.test.ts`。

2. **缓存命中时 `ldd` 按需检测动态库（`.github/workflows/ci-work.yml:811-814`）**：
   - 在 `steps.pw-cache.outputs.cache-hit == 'true' && runner.os == 'Linux'` 分支中，先开启 `shopt -s nullglob` 并逐项用 `[ -x "$candidate" ]` 收集 `${PLAYWRIGHT_BROWSERS_PATH}/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell` 与 `chromium-*/chrome-linux64/chrome` 中真实存在的可执行文件；
   - **禁止 `ldd | grep -q`**（在 `set -euo pipefail` 下 `grep -q` 提前关闭管道会引发 `ldd` SIGPIPE 141，反而 fail-open 跳过安装！），改为固定 `LC_ALL=C` 捕获输出并同时检查退出码与内容：
     ```bash
     if [ "${#BINS[@]}" -eq 0 ] || ! ldd_out=$(LC_ALL=C ldd "${BINS[@]}" 2>&1) || [[ "$ldd_out" == *"not found"* ]]; then
       bunx playwright install-deps chromium
     fi
     ```
   - 保留字面量 `bunx playwright install-deps chromium`，满足 `ci-playwright-runner-image.test.ts`；注释标明 `ldd` 仅验证 `.so` 动态库，缓存未命中分支（`L806-809`）与 `visual-regression*.yml` 继续无条件执行 `--with-deps`/`install-deps` 以确保像素级字体包与 `xvfb` 完整。

### 3.2 Top 5 重 PR E2E Spec 与多 Daemon 复用（零触碰 `e2e/a11y.spec.ts`）

1. **`AW_E2E_OBSERVER_POLL_CAP_MS` 加速 RFC-396 观察器等待**：
   - 在 `packages/backend/src/modules/event-center/infrastructure/eventStore.ts:1352,1462`（及 `declare const AW_E2E_BUILD: boolean | undefined`）封装纯辅助 `effectiveObserverPollIntervalMs(configuredMs, env = process.env, isE2eBuild = typeof AW_E2E_BUILD === 'boolean' && AW_E2E_BUILD)`：仅当 `isE2eBuild` 为 `true` 且 `env.AW_E2E_OBSERVER_POLL_CAP_MS` 为严格正整数时返回 `Math.min(configuredMs, capMs)`，否则恒返回原值 `configuredMs`（生产编译 `AW_E2E_BUILD=false` 与源码 `bun test` 中 `typeof AW_E2E_BUILD === 'undefined'` 均恒不生效；可选第 3 参数便于单测覆盖双分支）。
   - 在 `docs/env-flags.md` 登记 `AW_E2E_OBSERVER_POLL_CAP_MS`（注明仅 `AW_E2E_BUILD=true` 生效，生产二进制死代码消除）。
   - 在 `e2e/helpers/rfc396GraphDevelopment.ts` 的**两处** `startDaemon()`（`L109` 初启与 `L825` 重启）及 `e2e/rfc396-graph-care-repair.spec.ts` 均注入 `extraEnv: { AW_E2E_OBSERVER_POLL_CAP_MS: '1000' }`，消除每次 30s 观察器静默等待（三份 spec 合计省 Linux ~118s、macOS/Windows `os-core` ~35s）。

2. **`e2e/rfc294-webhook-runtime-failures.spec.ts`（130.5s → ~55–65s）**：
   - 将 `['opencode', 'claude-code']` 双循环合并至 1 个文件级 `beforeAll` 共享 `{ stubMode: 'runtime-scenario' }` daemon，单份 `scenario-plan.json` 按 `${protocol}-${scenario}` 区分代理名并并发创建全部代理；
   - **仅对 Linux 收紧 `NODE_TIMEOUT_MS`，保留 macOS/Windows 10s 冷启动余量**，同时给足晚到信封输出窗口与外层终态等待下限：`NODE_TIMEOUT_MS = process.platform === 'linux' ? 4_000 : 10_000`、`TIMEOUT_STUB_DELAY_MS = NODE_TIMEOUT_MS + 1_000`、`TIMEOUT_TERMINATION_DELAY_MS = process.platform === 'linux' ? 4_000 : (process.platform === 'darwin' ? 6_000 : 14_000)`，并将 `TIMEOUT_TASK_TERMINAL_WAIT_MS` 设为 `Math.max(45_000, ...)`（Linux 留 3s、macOS 留 5s stub 冷启窗口且外层终态等待不因缩时而过紧，保证晚到信封 `timeout-output-must-never-project` 必在退出 143 之前产出并被拒收，同时把 4×10s SIGKILL 宽限空等压至 4×4s / 4×6s；不改动 `mode-runtime-scenario.ts`，不影响 `webhook-mr-runtime-races.spec.ts`；保持 `execution-capability-coverage.ts` 全部测试标题锚点）。

3. **`e2e/focus-ring-clip.spec.ts`（109.6s → ~30–40s）**：
   - 保持 `const ROUTES = [...]`（供 `rfc319-ui-sweep-coverage.test.ts:51` 解析）、单测试标题 `'focus rings are not clipped anywhere'`（供 `rfc254-windows-e2e-exclusions.test.ts:55` 精确排除）与 `test-suite-policy.test.ts` 的 1 处 `.skip` 计数完全不变；
   - 并发化 `beforeAll` 中 `seededTaskId` / `revTask` / `wgTask` 三条夹具任务；
   - 通过 `context.addInitScript` 一次注入 `AUDIT_ENGINE`、每 CDP session 仅 `DOM.enable`/`CSS.enable` 一次、用单次 `DOM.querySelectorAll('[data-fr-audit]')` 批查元素后**必须校验 `nodeIds.length === count`**；若中途因 React 重渲染导致数量不等，则通过 `DOM.getAttributes` 解析精确 `data-fr-audit` 索引建立映射或回退逐索引 `DOM.querySelector`，绝不发生 off-by-one 错位测量；
   - 将原 `TASK_TABS` 中的组名 `'execution'`/`'artifacts'`（在 `packages/frontend/src/lib/task-detail-tabs.ts:10-29` 为 `TaskDetailGroup` 而非渲染按钮的 `TaskDetailTab`）对齐为真实 `TaskDetailTab`（基于页面实际渲染的 `[data-task-detail-section-link]` 按钮做 SPA tab 切换并断言核心 tab 全部覆盖）；
   - 在单一测试体内用 3 个并发 page 分摊 53 个只读路由/详情页/弹窗与 720px 窄屏扫描，汇总进同一 `allViolations` / `sweptPages` 断言，并以 DOM 就绪信号 + `requestAnimationFrame` 替代 18.8s 固定 `waitForTimeout`。

4. **`e2e/workflow-matrix.spec.ts`（124.1s → 2 文件各 ~55–60s）**：
   - 抽取共享装配与轮询辅助至 `e2e/helpers/workflowMatrix.ts`：`beforeAll` 代理/工作流创建与 `catalog`/`input contract` 校验改为 `Promise.all`，轮询步长 `250ms → 75ms`；
   - 拆分为 `e2e/workflow-matrix.spec.ts` 与 `e2e/workflow-matrix-advanced.spec.ts`（约各 12–13 条工作流用例），让 Playwright 4 worker 并行调度两半；同步更新 `packages/backend/tests/fixtures/execution-capability-coverage.ts` 与 `architecture/e2e-capability-ledger.json` 中迁出用例的文件路径（两文件均确认未被 RFC-630 修改）。

5. **`e2e/runtime-scenario-matrix.spec.ts`（119.6s → ~75–85s）**：
   - 保留单文件、`fullyParallel: false` 与 `"['opencode', 'claude-code'] as const"` 及全部测试标题锚点（供 `execution-capability-coverage.ts:47,155-171`；不启用 `mode: 'parallel'` 以免起双 worker 重跑 `beforeAll`）；
   - 双协议合并为 1 个共享 `beforeAll` daemon + 1 个共享 git repo，并发预建代理与工作流，`memory` 用例在 `finally` 调用 `DELETE /api/memories/${id}?confirm=true` 并断言删除成功，确保双协议间零串态；
   - 校准 `RUNTIME_SCENARIO_TIMEOUT_MS = process.platform === 'linux' ? 3_500 : 8_000`（`delayMs = timeout + 3_000`）。

6. **PR 与 Nightly 多 Daemon 复用**：
   - **PR**：
     - `e2e/rfc319-worktree-and-commit.spec.ts`：`commitDaemon`/`runDaemon`/`failDaemon` 改为按需懒启动（PR 档零启动未使用的 `commitDaemon`），`failDaemon` 显式传 `configOverrides: { defaultNodeRetries: 0, sessionRestartBudget: 0 }` 消除 `REPO-38c` 的 7 次多余失败重试；
     - `e2e/rfc319-intent-draft-and-commit.spec.ts`：3 个 `beforeAll` daemon 改为按需懒启动（PR 档 3→1）；
     - `e2e/task-lifecycle-states.spec.ts`：用 `mode-slow.ts` 原生文件门控 `STUB_OPENCODE_HOLD_FILE` 将 4 条 `slow` 用例合并至 1 个 `beforeAll` daemon（8→5 daemon）；每条受控用例前清理 `holdFile` 与 `${holdFile}.started`（对齐 `rfc319-worktree-and-commit.spec.ts:400-404`），且在 `running` 等不自行完结的用例 `finally` 中释放 `holdFile` 并取消/等待该任务进入终态，防止残留任务串态干扰后续用例；同步更新 `rfc624-test-execution-contracts.test.ts` 该文件 hooks 契约；
     - `e2e/intent-builder.spec.ts`：复用 `STUB_INTENT_HOLD_FILE` 合并 RFC-293 daemon（4→3 daemon），并在 `finally` 还原 `theme: 'light'`。
   - **Nightly**：
     - `e2e/rfc319-ops-boot-gates-and-sweepers.spec.ts`：`readyHome()` 改为拷贝 `beforeAll` 模板 `home` 并重写 `config.json`（−6 次冷启）；
     - `e2e/rfc319-intent-timeline-and-turns.spec.ts`：文件门控合并 `plainDaemon`/`failDaemon` 入 `holdDaemon`（9→7）且 `beforeAll` 改 `Promise.all`；
     - `e2e/rfc319-cli-lifecycle.spec.ts`（`OPS-004`/`OPS-009` 共享只读 daemon + `OPS-005` 模板拷贝，7→5）、`e2e/rfc319-task-detail-tabs.spec.ts`（`beforeAll` `Promise.all`）、`e2e/rfc319-plugin-registry-and-ops.spec.ts`（`EVENT-X5` 复用 `beforeAll` daemon 并在 `finally` 恢复配置，6→5）。

---

## 4. Track A3：Core 慢单测定点加速与 Migration 夹具复用

### 4.1 生产与测试共享的 SQLite 懒加载与接管轮询修复

1. **惰性求值 `persistencePostgresqlCatalogs()`（兼顾 SQLite 零加载、SQLite→PG 跨引擎迁移与 hosted 组合）**：
   - **禁止**调用方凭 `config.database.provider === 'sqlite'` 传 `[]`（SQLite → PostgreSQL 跨引擎迁移与备份恢复时源 `config.database.provider` 为 `'sqlite'`，目标/scratch 为 PostgreSQL）。
   - 将 `LocalEpochSwitchOptions.catalogArtifacts`（`packages/backend/src/bootstrap/epochMigration.ts`）与 `createExternalTargetPreflight` 的 `catalogArtifacts`（`packages/backend/src/platform/persistence/migration/target/preflightAdapter.ts:9,31`）扩展为 `readonly PostgresqlCatalogArtifact[] | (() => readonly PostgresqlCatalogArtifact[])`，在 `composeLocalEpochSwitchDependencies` 与 `packages/backend/src/bootstrap/epochMigrationHosted.ts`（其 `HostedEpochCompositionOptions` 继承 `Pick<LocalEpochSwitchOptions, 'catalogArtifacts'>`，同步将 L227/L237/L308/L319/L347 全部经 memoized resolver 解包）内按需 memoize 一次，且仅在真正触及 PostgreSQL 时求值：`epochMigration.ts:434,450`（仅存在 `scratch`）、`epochMigration.ts:477`（仅 `sourceRuntime !== null`）、`preflightAdapter.ts:31`（进入 `preflight()` 时）、`epochMigration.ts:539`（PG target `HistoryCatalogCache` miss 时）。
   - `epochMigrationAuto.ts:159`、`epochMigrationEntry.ts:42`、`epochMigrationHostedEntry.ts:33`、`tests/helpers/releaseUpgrade/upgrade.ts:58` 统一传 `() => persistencePostgresqlCatalogs()`。
2. **接管轮询替代 2s 盲等**：
   - `packages/backend/src/modules/system-operations/infrastructure/local/nativeDaemonStartupLease.ts:43`：严格放在 `options.log.info(...)` 与 `autoUpgradeTestCheckpoint('startup-waiting-upgrade')` **之后**（绝不重复写日志或触发测试检查点），将无条件 `Bun.sleep(2000)` 替换为每 50ms 探测 `!liveAutoUpgrade(appHome)`、最长等待 2000ms（自动升级已结束或 `active.json` 移除时 50ms 内即继续，仍存活时与 2000ms 上限完全一致）。

### 4.2 Core Top 慢单测零收缩加速

1. **`rfc243-call-workgroup.test.ts`（41.2s → ~1.2s）**：在 `buildHarness()` 接线 `installTaskLifecycleAfterCommitTestPump(db, { onExecutionWatch: (_db, taskId, status) => testTaskTerminalWatch(db).notify(taskId, status) })` 并在 `cleanup()` 卸载（与 `rfc243-call-workflow.test.ts:130-146` 一致），彻底消除 2×20s 兜底轮询。
2. **`rfc287-t13-deferred-prep.test.ts`（44.1s → ~4–6s）**：在 `beforeAll` 起本地 `Bun.serve({ hostname: '127.0.0.1', port: 0 })` 提供 `/fail-503/*.git`（真实 HTTP 503，真 `git clone` 20–40ms 速败并由 `gitFailureClass.ts` 归类为 `retryable-network`）与 `/hang/*.git`（可手动释放，供异步返回/取消/删除/超时测试使用，断言后立即释放为 503 速结 `settle()`）。
3. **`daemon-start.test.ts`（32.1s → ~8–10s）**：6 条独立临时目录生命周期测试封装为局部 `withTempHome(fn)` 并以有界并发（3–4）执行。
4. **`rfc363-preparation-process-recovery.test.ts`（22.0s → ~6–7s）与 `rfc363-task-workspace-process-recovery.test.ts`（18.9s → ~5–6s）**：SQLite 模式下先由父进程通过 `createTestDb({ provider: 'sqlite', filename })` 命中缓存序列化基线预水合独立 `join(f.root, 'db.sqlite')` 并关闭句柄后再 spawn worker（子 worker 仍跑真实 `openDb` + `admitSqliteHistorySync` + 真 SIGKILL 崩溃恢复，且天然不碰共享 `harness.db`）；并发运行的 SQLite 崩溃点用例改用局部 `try/finally` 管理各自临时目录（不再写入模块顶层 `roots` 依赖 `afterEach` 的 `roots.splice(0)`），启用有界并发（3–4）；PG 模式维持原串行共享库重置。
5. **`rfc363-task-preparation-admission.test.ts`（16.9s → ~5–7s）**：只读源仓与 bare repo 提至 `beforeAll` 建 1 次（省 60 次 `git` 子进程）；若在 SQLite 模式并发独立入场用例，须为每个并发任务分配局部 `try/finally` 临时目录与独立 `createTestDb({ provider: 'sqlite' })` 替代共享 `harness.db` 与顶层 `roots`（PG 模式维持原 `beforeEach` 串行共享库重置）。

### 4.3 Migration 41 版本 PG 参考目录复用与 Epoch-1 模板库

1. **消除 4 处 `prepareRfc395SourceManifest` 绕过**：
   - `packages/backend/tests/helpers/rfc398PostgresqlBridge.ts:69-77`、`packages/backend/tests/helpers/releaseUpgrade/negative.ts:32,69-71`、`packages/backend/tests/rfc395-v3-source-access.test.ts:750-759`、`packages/backend/tests/rfc395-history-response-parity.test.ts:640-653` 全部改调 `prepareRfc395SourceManifest(...)`。
   - `packages/backend/tests/helpers/releaseUpgrade/upgrade.ts:53` 为内存态 L1 矩阵 `automaticUpgrade()` 注入 `sourceManifest: () => prepareRfc395SourceManifest(...)`（`startMode.ts` 真 CLI 升级不受影响）。
2. **`loadOperationSourceManifest()` 两层安全缓存（`packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts`）**：
   - **必须严格保持的全部前置/后置不变式**：
     1. 每次操作缓存未命中（`!bytes`）时，**必须先执行 `await openPostgresqlScratch({ ...input, requireEmpty: true })`**（确保非空 scratch 仍以 `scratch-not-empty` 拒绝）；
     2. 命中加速层后，**必须照常序列化并执行 `await cache.writeOnce(name, ...)`**（确保每操作 `source-catalogs/*.json` 与 >32 MiB 分块产物写入/回读与 scratch 丢失恢复全链路逐字执行）；
     3. 无论读操作缓存还是读 job 缓存，均执行完全相同的 `stored.digest` + `chainDigest` + `postgresqlMajor` + 全量 `planDigest` 校验（篡改样本 100% 拒绝）。
   - **两层缓存结构**（仅位于 `openPostgresqlScratch({ requireEmpty: true })` 通过之后）：
     - Layer A（纯内存，严格遵守 `rfc546-module-singleton-exceptions.test.ts`）：仅声明内部 `const memoryCache = new Map<string, ReferenceCatalogs>()`（键 `${chainDigest}:pg${major}`），**严禁**顶层 `let` 及任何导出的 `reset*`/`set*`/`clear*` 可变入口；同时为 `loadOperationSourceManifest` 提供可选非 mutator 选项 `memoryCache?: Map<string, ReferenceCatalogs> | null`（默认用模块级 `memoryCache`，传 `null` 或独立 `new Map()` 供单测无假绿地独立验证 Layer B 损坏回退与禁用缓存路径）；
     - Layer B（可选 job 本地目录）：当 `process.env.AW_TEST_FIXTURE_CACHE_DIR` 为非空绝对路径且安全校验通过时，读写 `${cacheDir}/op-source-catalogs/${chainDigest.replace(/^sha256:/, '')}-pg${major}.json`（剥离 `sha256:` 冒号兼容 Windows 文件名；原子写使用 `${target}.${process.pid}.${randomUUID()}.tmp` 并在 `finally` 清理残留，读回执行完整摘要校验，缺损/并发冲突或校验失败自动忽略并现场编译回填）。
   - 在 `docs/env-flags.md` 登记 `AW_TEST_FIXTURE_CACHE_DIR`（测试专用 job 本地不可变夹具缓存，生产不设置）。
3. **`rfc398` 续跑并发（仅 SQLite）与 Epoch-1 PG 模板复用**：
   - `packages/backend/tests/helpers/rfc398AutoUpgradeResume.ts:146-215`：SQLite `registerResumePoint` 中 `child`/`parent`/`both` 三组独立 victim（每组独立 `mkdtempSync` home、独立 `--port 0`）改为 `Promise.all` 并发运行；PG `registerPostgresqlResumePoint`（`L219-253`）维持串行，避免并发逼近 `max_connections=100`；
   - `packages/backend/tests/helpers/rfc398FrozenSqliteFixture.ts:94-105`：进程内 memoize `fixtureFileDigest(process.execPath)`；
   - `packages/backend/tests/helpers/rfc398AutoUpgrade.ts:54`：`.daemon.info` 就绪轮询从 200ms 降至 50ms；
   - `packages/backend/tests/helpers/rfc398AutoUpgradePostgresql.ts`、`rfc395FixtureGeneration.ts`、`rfc395V3Harness.ts`：复用 RFC-629 的 `AW_TEST_FIXTURE_CACHE_DIR` 集群级 PG `TEMPLATE` 库协调协议（`aw_tpl_e1_<hash>` + `55006` 退避 / `3D000` 降级）与 `h.catalog()` 摘要缓存，消除反复全量执行 Epoch-1 PG DDL 与目录编译。

---

## 5. Track A4：基础设施修复与 `test-backend-postgresql` 重叠并发

1. **根治 `packages/backend/tests/rfc370-m2-observer-program.test.ts:86` 1s 冷启动抖动**：
   - `input(source?: string, timeoutMs = 10_000)`：正常路径与非 JSON 输出路径使用 `timeoutMs = 10_000`（给 3 次真实 `node` 子进程充足冷启动裕量），故意超时路径 `L108` 显式传 `input('setInterval(() => {}, 1000)', 1_000)` 保留 schema 下限验证；
   - 同步在 `helper` spy 断言 `options?.timeoutMs` 精确等于 `expectedTimeoutMs + 30_000`（正常 40,000ms、超时 31,000ms），完整锁定 `+30_000` 外层预算契约。
2. **修复 Windows `build-binary` 85s 缓存恢复（`.github/workflows/ci-work.yml:667`）**：
   - 在 `&build-binary-steps` 的 `Cache bun package downloads` 步补上 `if: runner.os != 'Windows'`（与同文件 `test-frontend:474`、`&e2e-steps:772` 及 `e2e-cross-os-nightly.yml` 保持一致；`&build-binary-steps` 锚点结构不变，`root-test-entrypoint.test.ts` 零破坏）。
3. **`test-backend-postgresql` 4 槽 LPT + `rfc359-p0-mutations` 重叠并发（严格遵守 `rfc615` `./*` 导入边界）**：
   - **抽取 `scripts/ci/rfc359-p0-mutations-core.ts`（零第三方依赖）**：
     - 将 `scripts/rfc359-p0-mutations.ts` 的阶段定义、日志校验、源文件指纹及池化执行核心迁至 `scripts/ci/rfc359-p0-mutations-core.ts`（同步登记入 `rfc615-ci-calculation-admission.test.ts` 的 `noInstallScripts` 与 `scripts/rfc359-p0-mutations.ts` 的 `sourceFiles` 自指纹清单）；
     - **仓库根解析**：因目录深了一层（`scripts/ci/`），默认仓库根显式改用 `resolve(import.meta.dir, '../..')`（对齐 `scripts/ci/run-postgresql-gate.ts:272`，并支持可选 `repoRoot` 覆盖），绝不沿用 `dirname(dirname(...))`；
     - `scripts/rfc359-p0-mutations.ts` 保留全部原导出（供 `rfc359-w14-p0-mutation-verdict.test.ts`）与原 CLI 参数 100% 兼容，同时支持 `sqlite` 与 `postgresql` 双 provider 流水线共享 `--concurrency` 槽位（各 provider 内仍严格保持 `current-before → 14 变异并发 → current-after` 的 DAG 依赖，最终按确定性 `(provider, phase)` 顺序写出 `results.json`）；
   - **`scripts/ci/run-postgresql-gate.ts`**：
     - 保持零第三方依赖（仅导入 `bun`、`node:*`、`./backend-shards` 与 `./rfc359-p0-mutations-core`）；
     - 启动前调用 `loadBackendTimingWeights(repoRoot, 'all')` 按耗时降序（LPT）调度 `TEST_BACKEND_POSTGRESQL_FILES`（默认 `--concurrency=4`），同时按原宣言下标填回 `orderedResults` 保持 `rfc357-postgres.log` 确定性顺序（向后兼容 `rfc629-backend-cold-start-and-cache.test.ts:424`）；
     - 新增可选参数 `--with-p0-mutations-dir=<dir>`，共享 4 槽池满足以下 3 条强并发不变量：
       1. **事件/Promise 唤醒屏障**：4 个 worker 先领完 16 份 gate 文件，每当一个 gate 槽无剩余 gate 文件时即转入 `rfc359-p0-mutations-core` DAG 就绪队列；当某 provider 的 `current-before` 正在执行（或等待最后变异以启动 `current-after`）导致就绪队列暂时为空时，空闲 worker **挂起等待新阶段入队唤醒**而非提前 `return`，直到全部 gate 文件与全部 provider DAG 阶段终止才退出，确保 28 项变异始终吃满 4 槽并发；
       2. **Env 严格隔离**：gate 文件使用各自 `slotEnv`（指向 `aw_pg_gate_<pid>_<slot>`），而回填执行的 `rfc359-p0-mutations-core` 阶段**必须使用 `baseEnv`**（`AW_TEST_POSTGRESQL_URL` 指向基准 `rfc357`），绝不沿用 gate 的 `slotEnv`；
       3. **完整证据落盘与综合退出码**：即使部分 gate 文件失败，仍完成同池 `rfc359-p0-mutations` 执行并落盘按确定性 `(provider, phase)` 排序的 `results.json`（保证 `if: always()` 上传不误报 `if-no-files-found: error`），最终统一汇总 gate 失败、`assertNoSkippedRealPostgresql` 与 p0-mutations 失败并非零退出；
   - **`.github/workflows/ci-work.yml:310-329`**：
     - 合并原两步为单步 `bun scripts/ci/run-postgresql-gate.ts --concurrency=4 --log-out=rfc357-postgres.log --with-p0-mutations-dir=test-results/rfc359-p0-mutations`，继续保留 `assertNoSkippedRealPostgresql` 与 `Upload RFC-359 P0 positive and mutation evidence`（`if-no-files-found: error`）；
     - 同步更新 `rfc627-backend-shard-planner.test.ts:53,114,116` 断言及 `rfc629-backend-cold-start-and-cache.test.ts` 单测（含新 flag 正负单测）；`rfc359-w8-ci-dual-engine-wiring.test.ts` 检查 `scripts/ci/run-postgresql-gate.ts` 自动保持全绿。

---

## 6. Track B1：重型升级/迁移测试归层与 `FULL_TRIGGER` 零盲区补齐

1. **`scripts/ci/backend-shards.ts`**：
   - `CORE_MIGRATION_SMOKE` 由 7 份精简为 3 份快速静态/契约测试（6.6s）：
     - `packages/backend/tests/rfc395-r1-target-contract.test.ts`
     - `packages/backend/tests/rfc395-schema-equivalence.test.ts`
     - `packages/backend/tests/rfc395-v3-plan-document.test.ts`
   - 原 4 份重型升级测试（`release-upgrade-matrix-55/56-*-sqlite`、`rfc398-auto-upgrade-resume-{intent,phase-frozen}`）自动被 `MIGRATION_TIER_PATTERNS` 归入 `migration` tier；
   - `MIGRATION_TIER_PATTERNS` 新增 8 份纯迁移/升级历史测试（62.8s）：
     - `/^packages\/backend\/tests\/rfc349-postgresql-migration-history(?:-load)?\.test\.ts$/`
     - `/^packages\/backend\/tests\/rfc625-source-manifest-cache\.test\.ts$/`
     - `/^packages\/backend\/tests\/epoch1-permission-text-contract\.test\.ts$/`
     - `/^packages\/backend\/tests\/rfc401-epoch2-history-bridge\.test\.ts$/`
     - `/^packages\/backend\/tests\/rfc374-postgresql-column-upgrade\.test\.ts$/`
     - `/^packages\/backend\/tests\/rfc366-postgresql-check-upgrade\.test\.ts$/`
     - `/^packages\/backend\/tests\/rfc359-t19h-postgresql-upgrade\.test\.ts$/`
2. **`scripts/ci/classify-ci-changes.ts`**：
   - `FULL_TRIGGER_EXACT_PATHS` 补齐全部 16 处经静态审计识别的引导/嵌入/夹具文件：
     - `packages/backend/src/main.ts`
     - `packages/backend/src/bootstrap/standalone.ts`
     - `packages/backend/src/bootstrap/daemonStart.ts`
     - `packages/backend/src/bootstrap/deployment.ts`
     - `packages/backend/src/bootstrap/commandBootstraps.ts`
     - `packages/backend/src/bootstrap/crewstation.ts`
     - `packages/backend/src/bootstrap/doctorDiagnostics.ts`
     - `packages/backend/src/bootstrap/repositoryBackupPreparation.ts`
     - `packages/backend/src/bootstrap/daemonProviderRuntimeRouter.ts`
     - `packages/backend/src/bootstrap/daemonProviderSession.ts`
     - `packages/backend/src/bootstrap/daemonProviderRuntimeSession.ts`
     - `packages/backend/src/bootstrap/daemonProviderRuntimeHandles.ts`
     - `packages/backend/src/embed.ts`
     - `packages/backend/src/embed.generated.ts`
     - `packages/backend/tests/helpers/testFixtureCache.ts`
     - `.github/scripts/release-upgrade.test.ts`
   - 既有结构守卫 `rfc627-ci-change-classification.test.ts:190-238` 自动校验全部路径均为 git 已跟踪文件且全部 `migration` 测试改动必升 `mode=full`。

---

## 7. Track B2：纯前端改动后端契约快通道（Option A — 精确镜像 `test-frontend`）

### 7.1 分类器规则（`scripts/ci/classify-ci-changes.ts`）

- 新增纯函数：
  ```ts
  export function isFrontendOnlyPath(path: string): boolean {
    return isValidRepoRelativePath(path) && path.startsWith('packages/frontend/')
  }
  ```
- `ChangeClassificationResult` 与 `classifyChangedPaths()` 新增 `runBackendFull: boolean`（fail-closed 缺省 `true`）：
  - 空 diff / 非法路径 / API 失败 / `workflow_dispatch` 非 `auto`：`mode: 'full', runBackendFull: true, runFrontendFull: true, runE2e: true`；
  - `paths.every(isDocsOnlyPath)`：`mode: 'docs-only', runBackendFull: false, runFrontendFull: false, runE2e: false`；
  - 其余：`runBackendFull = !paths.every((p) => isFrontendOnlyPath(p) || isDocsOnlyPath(p))`；
  - 数学不变量（单测与 `ci-required` 双重断言）：当 `mode !== 'docs-only'` 且 `runBackendFull === false` 时，必有 `mode === 'standard'`、`runFrontendFull === true`、`runE2e === true`（因为任何 `FULL_TRIGGER` 路径都不在 `packages/frontend/**` 或 `isDocsOnlyPath` 内）。
- `ci.yml:detect-changes.outputs` 透传 `run_backend_full`，`full-ci` 传入 `run_backend_full: ${{ needs['detect-changes'].outputs.run_backend_full != 'false' }}`。

### 7.2 后端前端契约快通道脚本与 `ci-work.yml` / `ci.yml` / `ci-timings.yml`

1. **零第三方依赖脚本 `scripts/ci/run-backend-frontend-contract-tests.ts`**（纳入 `rfc615` 零第三方依赖锁）：
   - 导出单一事实源清单（均仅基于 `HEAD` 已跟踪测试文件，绝不带入并发 RFC-630 未跟踪测试）：
     - `BACKEND_FRONTEND_CONTRACT_TESTS: readonly string[]`（经全仓扫描实证的 **52 份**读取/导入 `packages/frontend/**` 的后端测试文件）；
     - `BACKEND_DOC_CONTRACT_TESTS: readonly string[]`（与 `.github/workflows/ci.yml:docs-fast-gate` 一致的 23 份后端文档契约测试）；
     - `BACKEND_FRONTEND_FAST_PATH_TESTS: readonly string[]`（二者去重排序并集 = **63 份**文件，确保「前端 + 文档」混合提交不漏任何文档契约守卫）。
   - 执行策略：
     - 同样经 `partitionSharedBatchFiles(BACKEND_FRONTEND_FAST_PATH_TESTS)` 拆为共享只读批跑与隔离通道（在 `AW_TEST_PROVIDERS=sqlite` 下运行，`census.ts` 在规范仓库根自动命中只读缓存），结合 A1 加速后单 runner 预计仅需 **~60–90s**！
2. **`.github/workflows/ci-work.yml`（保持 14 个 `CI_WORK_JOB_IDS` 不变！）**：
   - 新增 `workflow_call` 输入 `run_backend_full`（`type: boolean, required: false, default: true`）。
   - `test-backend`：
     - `name: ${{ inputs.run_backend_full && format('Backend tests ({0} shard {1}/{2})', matrix.os, matrix.shard, matrix.shards) || format('Backend frontend-contract tests ({0})', matrix.os) }}`
     - `matrix.shard: ${{ fromJSON(inputs.run_backend_full && '[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]' || '[1]') }}`、`shards: [10]`
     - `Install current opencode`: `if: inputs.run_backend_full && matrix.shard == 1`
     - Core shard step: `if: inputs.run_backend_full && matrix.os == 'ubuntu-latest'`
     - Contract fast-path step: `if: ${{ !inputs.run_backend_full }}` → `bun scripts/ci/run-backend-frontend-contract-tests.ts --seed="$BUN_TEST_SEED"`
     - `Upload measured backend test timings`: `if: success() && inputs.run_backend_full && matrix.os == 'ubuntu-latest'`（纯前端快通道不上传 `backend-core-timings-*`）。
   - `test-backend-postgresql`: 新增 `if: ${{ inputs.run_backend_full }}`。
   - **同步更新全部锁死 `test-backend` 静态矩阵/步骤的既有测试**：`packages/backend/tests/rfc349-postgresql-hosted-evidence.test.ts:188-193,267-274`、`packages/backend/tests/rfc615-ci-calculation-admission.test.ts:141,161-182`（`standardCalculationJobs: 30 → 29`、`fullCalculationJobs: 58 → 57`、`test-backend` 动态 matrix、`RUN_BACKEND_FULL`）、`packages/backend/tests/root-test-entrypoint.test.ts:409,552-555,573-575`。
3. **`.github/workflows/ci.yml:ci-required`**：
   - 新增 env `RUN_BACKEND_FULL: ${{ needs['detect-changes'].outputs.run_backend_full }}`；
   - 在 `standard|full` 分支内：
     - 校验 `RUN_BACKEND_FULL` 必为 `true` 或 `false`，否则 fail closed；
     - 拒绝 `CI_MODE == full && RUN_BACKEND_FULL != true`；
     - `test-backend` 始终断言 `success`；
     - `RUN_BACKEND_FULL == true` 时断言 `test-backend-postgresql` 为 `success`；`RUN_BACKEND_FULL == false` 时断言 `test-backend-postgresql` 为 `skipped`。
4. **`.github/workflows/ci-timings.yml` 与 `scripts/ci/refresh-backend-timings.ts`**：
   - `ci-timings.yml` 新增 fail-closed **`e2e-only-ci`** 分支，**严格排在 `legacy-ci` 分支之后**，判定条件为 `legacy_count -eq 0 && core_count -eq 0 && full_count -eq 0 && e2e_count -gt 0`（绝不截断历史 `legacy-ci`）：调用 `gh api` 查源 run 全部 jobs，对齐 `core-only-ci` 的“显示名 + job ID 回退”防误报规则：
     - `test-backend-postgresql` 匹配 `^Full CI / (Backend tests \(real PostgreSQL\)|test-backend-postgresql)$`（断言匹配数 `>= 1` 且 `non_skipped -eq 0`）；
     - `test-backend` 快通道匹配 `^Full CI / Backend frontend-contract tests \(ubuntu-latest\)$`（断言匹配数 `== 1` 且 `conclusion == "success"`）；
     - 全量分片负校验匹配 `^Full CI / Backend tests \(ubuntu-latest shard `（断言匹配数 `== 0`）；
       通过后在 `ci-timings.yml:116,145,153,209` 四处 `if:` 与 `case` 中显式纳入 `e2e-only-ci`，仅下载并调用 `refresh-e2e-timings.ts --merge-base .github/e2e-test-timings.json` 刷新 E2E 权重；否则退出码 1 fail closed。
   - `scripts/ci/refresh-backend-timings.ts`：
     - `assertSafeBackendTimingUploads` 的 **YAML 分支（`L263-264`）与非 YAML 文本回退分支（`L277-280`）** 同步接受 `"success() && inputs.run_backend_full && matrix.os == 'ubuntu-latest'"` 及历史 `"success() && matrix.os == 'ubuntu-latest'"`；
     - `readBackendTimingSource` 对 `core` 允许 `[BACKEND_CORE_SHARDS, ...HISTORICAL_BACKEND_CORE_SHARDS]`（`10 / 12 / 16`）。

### 7.3 `BACKEND_FRONTEND_CONTRACT_TESTS` 符号感知 AST 完整性守卫

扩展 `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts`：

- 扫描全部 `packages/backend/tests/**/*.{test,spec}.ts`（及其传递本地 helper 与 `scripts/` helper，跳过多用途通用模块并改用精确符号调用检测）：
  1. 静态/动态 `import`/`export`/`require` 指向 `packages/frontend/**` 或 `@agent-workflow/frontend`；
  2. `path.resolve`/`path.join`/`new URL`/fs 调用/单参读取包装指向 `packages/frontend`、`packages/frontend/**` 或在执行目录遍历时指向 `packages`；
  3. 常量绑定与**内联数组字面量**（如 `for (const f of [...])`、`['backend','shared','frontend',...].flatMap(...)`）包含 `'packages'`、`'packages/frontend*'` 或 `'frontend'` 且文件含 fs/walk/git/program 调用；
  4. 多包符号调用：`packageSrcUnits(..., 'frontend')`、`guardTestFiles(...)`、`readReportSource(...)`、`readCommittedArchitectureSource(...)` 及 `frontendRouteCoverage` 导入；
- 断言检测结果与 `BACKEND_FRONTEND_CONTRACT_TESTS` **精确相等**；断言 `BACKEND_DOC_CONTRACT_TESTS` 与 `.github/workflows/ci.yml:docs-fast-gate` **精确相等**；断言全部条目存在于磁盘且属于 `core`；配齐 7+ 组正反负夹具覆盖全部 4 类检测模式与假阳性对照。

---

## 8. 失败模式与测试策略

| 风险 / 失败模式                                                     | 防护机制                                                                                                                                                  | 对应回归测试用例                                                                                                                                       |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 有状态单测误入共享批跑池导致随机串态                                | AST 传递闭包纯净守卫对每个池内文件及全部本地 helper / `src` 单例闭集强制拦截                                                                              | `rfc629-ci-optimization-invariants.test.ts`（10+ 负夹具）+ `rfc631-ci-batch-and-tiering.test.ts`                                                       |
| 共享批跑与隔离批跑 timings 漏记或重叠                               | `run-backend-shard.ts` 独立 temp timings + 零重叠断言 + `assertTimingsMatchPlannedFiles`                                                                  | `rfc627-backend-shard-planner.test.ts` + `rfc631-ci-batch-and-tiering.test.ts`                                                                         |
| `--coverage` 双通道互相覆盖 `lcov.info`                             | `run-backend-shard.ts` 在 `coverage=true` 或 `tier!=='core'` 严格走单次 `--isolate`                                                                       | `rfc627-backend-shard-planner.test.ts` + `rfc631-ci-batch-and-tiering.test.ts`                                                                         |
| `loadOperationSourceManifest()` 缓存绕过非空 scratch 检查或篡改检测 | 缓存读写严格位于 `openPostgresqlScratch({ requireEmpty: true })` 之后、`cache.writeOnce` 之前，且走完整摘要校验                                           | 既有 `rfc395-production-source-manifest.test.ts` 全部 5 条 + `rfc631-migration-cache-and-pg-gate.test.ts`（损坏缓存回退、禁用缓存、非空 scratch 拒绝） |
| `AW_E2E_OBSERVER_POLL_CAP_MS` 误影响生产构建                        | 仅 `AW_E2E_BUILD === true` 生效，生产构建 `define: { AW_E2E_BUILD: 'false' }` 死代码消除                                                                  | `rfc631-migration-cache-and-pg-gate.test.ts`（`AW_E2E_BUILD=false` 拒绝截断、非法值忽略、正整数截断）                                                  |
| Linux `ldd` 检查遗漏缺失动态库                                      | 无二进制或 `ldd` 命中 `'not found'` 即 fail-closed 执行 `playwright install-deps chromium`                                                                | `ci-playwright-runner-image.test.ts` + 托管 CI 实测                                                                                                    |
| 未来后端新测试读取 `packages/frontend/**` 漏进快通道                | AST 双向完整性守卫精确相等断言直接打红 CI                                                                                                                 | `rfc629-ci-optimization-invariants.test.ts`（7+ 负夹具）                                                                                               |
| 纯前端快通道与 `ci-timings.yml` / `ci-required` 失配                | `ci-required` 精确校验 `RUN_BACKEND_FULL` 与 `test-backend-postgresql` 结论；`ci-timings.yml` `e2e-only-ci` fail-closed 核验 job 结论                     | `rfc615-ci-calculation-admission.test.ts` + `rfc627-ci-change-classification.test.ts` + `ci-backend-timing-refresh.test.ts` + 托管纯前端 push 实测     |
| 与并发 RFC-630 撞文件或误提交其未追踪依赖                           | 显式排除 `e2e/a11y.spec.ts`、`architecture/guard-manifest.json`、RFC-630 修改的 5 份 `architecture/` 文件及 3 份待刷新 timings JSON；按精确 pathspec 提交 | `git diff --cached --stat` 核对 + 托管 CI 验证                                                                                                         |

---

## 9. 独立功能设计门记录

### Round 1（2026-11-28，独立只读 subagent，只审功能）— FAIL（5 P0 / 5 P1 / 4 P2，已全部采纳修订）

- **P0-1**：`epochMigrationEntry.ts:42` 按源 provider 传 `[]` 会破坏 SQLite → PG 跨引擎迁移/恢复 → 改为 `catalogArtifacts` 支持惰性函数并在 `epochMigration.ts:434,450,477,539` 与 `preflightAdapter.ts:31` 按需 memoize 求值，三处调用统一传 `() => persistencePostgresqlCatalogs()`。
- **P0-2**：`ldd | grep -q` 在 `set -euo pipefail` 下会因 SIGPIPE 141 反向 fail-open，且缺 `shopt -s nullglob` → 改为 `shopt -s nullglob` + 变量捕获 `! ldd_out=$(ldd "${BINS[@]}" 2>&1) || [[ "$ldd_out" == *"not found"* ]]`。
- **P0-3**：`run-postgresql-gate.ts` 跨目录导入 `../rfc359-p0-mutations` 违反 `rfc615` `./*` 守卫，且漏列 `rfc627-backend-shard-planner.test.ts:116` → 抽 `scripts/ci/rfc359-p0-mutations-core.ts`（并入 `noInstallScripts` 与 `sourceFiles` 自指纹），同步更新 `rfc627` L114/L116。
- **P0-4**：漏列 `compose-backend-timings.ts:9,28`、`rfc349-postgresql-hosted-evidence.test.ts:188-193,267-274`、`rfc615-ci-calculation-admission.test.ts:141,161-182`（净变化 `30→29` / `58→57`）与 `root-test-entrypoint.test.ts` 动态矩阵/上传条件 → 已全部补齐至 `design.md` 与 `plan.md`。
- **P0-5**：`focus-ring-clip.spec.ts` 原 `TASK_TABS` 含非 tab 组名 `'execution'`/`'artifacts'` 且批量 `DOM.querySelectorAll` 未防重渲染节点消失错位 → 对齐真实 `TaskDetailTab` 渲染按钮，并在批量查询后校验 `nodeIds.length === count`（不等时按 `data-fr-audit` 属性对齐或回退逐索引查询）。
- **P1-1**：移除 `planBackendShards` 永久 500ms 封顶，改为中位数 `> 2_000ms` 时一次性折减解析冷启、刷新后用真实权重，并补空分片护栏与确定性首文件排序。
- **P1-2**：`rfc294-webhook-runtime-failures.spec.ts` 仅对 Linux 缩 `NODE_TIMEOUT_MS` 至 4s（macOS/Windows 保持 10s），`TIMEOUT_TERMINATION_DELAY_MS` 设为 Linux 4s / macOS 6s / Windows 14s，保足冷启余量。
- **P1-3**：`sourceManifest.ts` Layer B 文件名剥离 `sha256:` 冒号兼容 Windows，临时写文件带 `${process.pid}.${randomUUID()}.tmp` 并在 `finally` 清理。
- **P1-4**：`runtime-scenario-matrix.spec.ts` `memory` 删除显式传 `?confirm=true` 且保持 `fullyParallel: false` 与锚点不变；`task-lifecycle-states.spec.ts` 受控用例前清理 `${holdFile}.started` 并在 `finally` 取消/等待任务终态。
- **P1-5**：`ci-timings.yml` 的 `e2e-only-ci` 排在 `legacy-ci` 之后且显式判 `legacy_count -eq 0 && core_count -eq 0 && full_count -eq 0 && e2e_count -gt 0`，并同步纳入 L116/L145/L153/L209 与 `case`。
- **P2-1～P2-4**：删除死 env `AW_TEST_SHARED_CORPUS_CACHE`、修 `run-backend-shard.ts:102` 魔数计数、`rfc396GraphDevelopment.ts` 两处 `startDaemon()` 均注 `AW_E2E_OBSERVER_POLL_CAP_MS` 并支持第 3 测试参数、`nativeDaemonStartupLease.ts` 50ms 探测 `!liveAutoUpgrade(appHome)` 位于日志与 checkpoint 之后、`rfc398AutoUpgradeResume` 并发仅限 SQLite、`refresh-e2e-timings.ts` 文案补 `4/2/2`、批跑与前端契约清单仅基于 `HEAD` 已跟踪文件生成。

### Round 2（2026-11-28，独立只读 subagent，只审功能）— FAIL（2 P0 / 5 P1 / 4 P2，已全部采纳修订）

- **P0-1**：`epochMigrationHosted.ts` 继承 `LocalEpochSwitchOptions['catalogArtifacts']` 并在 L227/L237/L308/L319/L347 直接 `.map()`/`.find()` → 同步在 `epochMigrationHosted.ts` 复用 memoized resolver 解包（及 `epochMigrationHostedEntry.ts:33` 统一传惰性函数）。
- **P0-2**：`scripts/ci/rfc359-p0-mutations-core.ts` 迁深一层后原 `dirname(dirname(...))` 会少退一层报 ENOENT → 明确改用 `resolve(import.meta.dir, '../..')`（并支持可选 `repoRoot` 覆盖 + 默认路径单测）。
- **P1-1**：共享 4 槽池需防 DAG 阶段空窗导致 worker 提前退出退化为 2 槽、严格向 `rfc359-p0-mutations-core` 传 `baseEnv`（不传 `slotEnv`）、按确定性 `(provider, phase)` 顺序写 `results.json` 并在 gate 失败时仍落盘后综合汇总退出码 → 已写明 3 条并发不变量。
- **P1-2**：`planBackendShards` 在 0ms 权重下严格 `<` 可能制造空分片 → 补齐空分片优先选桶保护并剔除 `pinnedSet` 重叠。
- **P1-3**：`sourceManifest.ts` Layer A 禁止顶层 `let` 与导出 `reset*` 以通过 `rfc546-module-singleton-exceptions.test.ts`，并增加可选 `memoryCache?: Map<...> | null` 参数供单测绕过内存层真实覆盖 Layer B 损坏回退与禁用路径。
- **P1-4**：`ci-timings.yml:e2e-only-ci` 对被跳过的 `test-backend-postgresql` 改用与 `core-only-ci` 一致的显示名 + job ID 回退正则 `^Full CI / (Backend tests \(real PostgreSQL\)|test-backend-postgresql)$`。
- **P1-5**：三份 `rfc363-*.test.ts` 并发改造明确采用局部 `try/finally` 临时目录脱离模块级 `roots`/`afterEach`，`rfc363-task-preparation-admission.test.ts` 若在 SQLite 并发则配独立 `createTestDb({ provider: 'sqlite' })` 替代共享 `harness.db`。
- **P2-1～P2-4**：补列 `rfc627-backend-shard-planner.test.ts:53`（`7 → 3`）、`refresh-backend-timings.ts:277-280` 文本回退分支同步更新、`ldd` 固定 `LC_ALL=C`、`rfc294-webhook-runtime-failures.spec.ts` `TIMEOUT_TASK_TERMINAL_WAIT_MS` 设 `Math.max(45_000, ...)` 下限。

### Round 3（2026-11-28，独立只读 subagent，只审功能）— **PASS**（0 P0 / 0 P1 / 1 P2，已采纳）

- 全量复核 Round 2 的 2 P0 / 5 P1 / 4 P2 及全仓 `catalogArtifacts` 消费者、`rfc359-p0-mutations` 依赖、16 处 `FULL_TRIGGER_EXACT_PATHS`、`rfc615` 精确计数（29/57）与并发 RFC-630 零冲突隔离均已闭环。
- **P2-1**：将 `scripts/ci/backend-shared-pool.ts` 保持为零值导入叶模块，避免与 `scripts/ci/backend-shards.ts` 形成循环依赖 → 已采纳写入 §2.1。
