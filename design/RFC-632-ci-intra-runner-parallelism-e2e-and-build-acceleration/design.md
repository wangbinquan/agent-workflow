# RFC-632 技术设计

## 0. 目标架构对齐（RFC-294 总纲）

本 RFC 属 CI 工具链、测试基础设施与构建/启动性能工程，严格遵循 `design/RFC-294-backend-layered-target-architecture/` 分层边界：

- **生产源码触点（全部位于各自既定 `platform/` / `bootstrap/` / `auth/` / `source-control/` 层，零新增跨域耦合、零触碰 `routes/` / `services/`）**：
  1. `packages/frontend/vite.config.ts`：构建配置层，将 dev-proxy `.daemon.info` 探测限定在 `command === 'serve'`；
  2. `packages/backend/src/bootstrap/persistenceSchema.ts`：bootstrap 组合层，将 `export const postgresqlPlan = compilePostgresqlPlan(persistenceSchema)` 替换为惰性缓存函数 `export function getPostgresqlPlan()`（保持返回引用同一性），消除 SQLite 进程冷启编译 PG DDL 计划，并同步更新唯一调用方 `packages/backend/tests/rfc395-r1-target-contract.test.ts`；
  3. `packages/backend/src/auth/passwords.ts`：认证密码基础原语层，增加编译期常量 `AW_E2E_BUILD` 门控的快速哈希开关（`AW_E2E_FAST_AUTH=1`，生产构建常量折叠为不可达分支）；
  4. `packages/backend/src/platform/background/daemonCadence.ts` 与 `packages/backend/src/bootstrap/daemonSession.ts`：平台后台节拍常量层保持 `DAEMON_CADENCE.digitalEmployeeOs === 1_000` 不变（遵循 `rfc284-daemon-cadence.test.ts:33`），新增 `AW_E2E_BUILD` 门控的 `effectiveDigitalEmployeeOsCadenceMs()` 覆盖函数并在 `daemonSession.ts:552,570`（`digital-employee-os` 与 `event-center`）接线（生产构建恒返默认 `1_000ms`）；
  5. `packages/backend/src/modules/source-control/infrastructure/local/nodeIsolation.ts`（`chooseIsoWorkspaceKey`）：透传可选 `reclaimDelaysMs?: readonly number[]` 至已支持 `delaysMs` 的 `gitRepository.ts:2360`（`reclaimWorktreePath`）与 `fsReclaim.ts:removeDirectoryWithRetry`（默认行为 100% 不变）；
  6. `packages/backend/src/platform/persistence/migration/freeze/sourceManifest.ts`：平台持久化迁移冻结层（严格遵循 `rfc546-module-singleton-exceptions.test.ts`，不新增顶层 `let` 或 `set*/reset*` 导出，仅用 `const` 容器），为 Layer B `op-source-catalogs/*.json` 补跨进程 `mkdir` 构建锁并支持专用纯 JSON 目录缓存环境变量 `AW_OP_SOURCE_CATALOG_CACHE_DIR`（登记于 `docs/env-flags.md`），与测试辅助 `packages/backend/tests/helpers/rfc395SourceManifestFixture.ts`（其 `sourceManifestImplementationDigest(root)` 仅在 `resolve(root) === repositoryRoot` 时做进程内只读 memoize）互通复用。
- **零偏离项**：不新增 facade、不绕过 TaskEngine / ExecutionKernel、不改动 `architecture/guard-manifest.json`。

---

## 1. Track A1：后端单分片内多进程隔离并发池（`K=3`）与分片收拢

### 1.1 为什么采用「多进程隔离 worker 池」而非 `bun test --parallel`

`packages/backend/tests/local-gate-runner.test.ts:3-5` 已实证直接 `bun test --parallel` 会因多 worker 共享 `AGENT_WORKFLOW_HOME` 触发 `.daemon.lock` flock 死锁。相反，`scripts/test-backend-sharded.ts:136-179` 与 `packages/backend/tests/setup.ts:15-22` 已经建立经过生产验证的「独立子进程 + 每 worker 独立 `AGENT_WORKFLOW_HOME` / `AGENT_WORKFLOW_TEST_SHARD_HOME` / `AGENT_WORKFLOW_TEST_SHARD_TMP` / `TMPDIR`」隔离机制。

### 1.2 `scripts/ci/run-backend-shard.ts` `--workers=<K>` 契约

1. **CLI 接口**：
   - 新增可选 `--workers=<N>`（正整数 `1..8`，默认 `1` 保持本地调用 100% 向后兼容；托管 CI 传 `--workers=3`）。
   - `parseRunBackendShardArgs` 返回新增 `workers: number` 字段（更新 `rfc627-backend-shard-planner.test.ts`）。
2. **文件到 Worker 的调度分配**：
   - **非 coverage `core` 模式**（启用共享批跑池）：
     - 先将本分片文件按 `partitionBackendCoreChannels(files)` 分为 3 组：
       - `sharedReadOnly`: `SHARED_BATCH_POOL_FILES`（纯只读/AST 守卫，无 `--isolate`，进程内共享 `census.ts` 只读缓存）；
       - `sharedSqliteMigration`: `SQLITE_MIGRATION_BATCH_POOL_FILES`（Track A6 二期：无 env/mock/spawn/HTTP 的纯 SQLite `migration-0NNN` 文件，无 `--isolate`，进程内只执行 1 次 `verifyFrozenChain()`）；
       - `isolated`: 其余必须 `--isolate` 的文件。
     - 当 `workers === 1` 时保持顺序执行；当 `workers >= 2` 时：
       - 将每个非空共享批作为独立工作单元，并将 `isolated` 文件按 LPT（基于 `.github/backend-core-test-timings.json` 权重，未知文件默认 `1_000ms`）切分为 `isolatedBuckets = max(1, workers)` 个均衡子批，按权重降序由 `workers` 个并发槽位拉取执行（确保最慢单元如 `sharedReadOnly` 在 `t=0` 立即与 `isolated` 子批并行）。
   - **`migration` / `all`（含 `--coverage`）模式**：
     - 全部文件均执行 `bun test --isolate --randomize`（零共享批跑、保持 100% `--isolate`），按 LPT（基于 `.github/backend-test-timings.json` 权重）切分为 `min(workers, files.length)` 个均衡子批并发执行。
3. **每 Worker 环境与目录隔离（彻底杜绝 9 类共享冲突）**：
   - 创建父级临时根 `workRoot = mkdtempSync(join(tmpdir(), 'aw-backend-shard-'))`（退出时 `finally` 递归清理；位于 `$RUNNER_TEMP` / `os.tmpdir()`，**绝不落入 repo root**，确保 `setup.ts:50-105` repo-root CWD 残留检查 100% 不误报）。
   - Worker `i` 获取专属目录 `workerHome = join(workRoot, 'w' + i, 'home')`、`workerTmp = join(workRoot, 'w' + i, 'tmp')`、`workerTimings = join(workRoot, 'w' + i, 'timings.json')`、`workerCoverageDir = join(workRoot, 'w' + i, 'coverage')`。
   - 注入环境变量：`AGENT_WORKFLOW_HOME=workerHome`、`AGENT_WORKFLOW_TEST_SHARD_HOME=workerHome`、`AGENT_WORKFLOW_TEST_SHARD_TMP=workerTmp`、`TMPDIR=workerTmp`、`TMP=workerTmp`、`TEMP=workerTmp`；**透传共享 `AW_TEST_FIXTURE_CACHE_DIR` 与 `AW_OP_SOURCE_CATALOG_CACHE_DIR`**（跨进程只读/锁保护缓存）。
   - **每 Worker 独立 PG 槽位库（仅当 `baseEnv` 中至少存在 1 个非空 PG URL 且 `workers > 1`）**：
     - 复用 `scripts/ci/run-postgresql-gate.ts:106-136` 经生产验证的 `createSlotDatabase` / `dropSlotDatabase` 机制，以第一个存在的 PG URL 为管理基址，在执行前为每个 worker `i` 创建独立空库 `aw_shard_slot_${process.pid}_${i}`（退出时 `finally` `DROP DATABASE ... WITH (FORCE)`）。
     - **严格不注入未设定的环境变量**：仅重写 `baseEnv` 中**原本已定义且非空**的 PG URL 变量（`AW_TEST_POSTGRESQL_URL`、`RFC357_DATABASE_URL`、`RFC359_DATABASE_URL`）的 pathname 指向该槽位库，绝不向原本未设置 `RFC357_DATABASE_URL` 的 `test-backend-migration` / `test-backend-full` 注入 `RFC357_DATABASE_URL`。
     - 因集群级模板库命名（`eachProvider.ts:1150-1168`、`rfc395FixtureGeneration.ts:44-60`、`rfc398AutoUpgradePostgresql.ts:148-161`）均不含 URL pathname，所有 worker **继续共享同一组 PG 模板库**，同时 6 份 `migration` + 2 份 `core` 的直接 `DROP SCHEMA agent_workflow CASCADE` 完全隔离互不干扰。
     - 仅当 `workers === 1` 或无 PG URL 时不创建槽位库，零额外开销。
   - **stdout/stderr 缓冲输出**：各 worker 独立捕获 stdout/stderr，按 worker 完结顺序整块打印，避免日志交错；任一 worker 非 0 退出则等待其余 worker 结束、汇总打印失败详情并以非 0 码退出。
4. **Timings 合并与 `--coverage` LCOV 确定性合并**：
   - 每个 worker 通过 `--timings=<workerTimings> --update-timings` 输出各自计时；仅当全部 worker 成功退出后，读取全部 `workerTimings`，验证跨 worker 键集严格两两不相交且并集精确等于 `plannedFiles`，再写入目标 `--timings-out`（按文件字典序输出），否则 fail-closed 报错。
   - 若指定 `--coverage` 且 `workers > 1`：每个 worker 传入 `--coverage --coverage-reporter=lcov --coverage-dir=<workerCoverageDir>`（Bun `1.4.3` 已验证支持 `--coverage-dir`），所有 worker 退出后调用纯函数 `mergeLcovReports(inputs: readonly string[]): string` 并确定性写出到 `./coverage/lcov.info`（此时全部 worker 已退出，不触发 `setup.ts` CWD 守卫）：
     - 保留可选 `TN:`，按 `SF:<file>` 归并并按 `SF:` 字典序输出；
     - `FN:<line>,<name>` 按函数名取并集（保留首次/最小行号），`FNDA:<hits>,<name>` 按函数名求和命中数；
     - `DA:<line>,<hits>[,<checksum>]` 按行号求和命中数（保留非空 checksum）并按行号升序输出；
     - `BRDA:<line>,<block>,<branch>,<taken>` 按 `(line, block, branch)` 归并：`'-' + '-' => '-'`、`'-' + n => n`、`a + b => a + b`；
     - 精确重算 `FNF`/`FNH`/`LF`/`LH`/`BRF`/`BRH`，每个 `SF:` 段以 `end_of_record` 结尾。
5. **PostgreSQL 服务端参数与 `55006` 重试预算**：
   - `.github/scripts/ci-postgresql-service.sh:43-48`：`docker run` 增加 `--shm-size=512m`（避免 Docker 默认 64 MiB `/dev/shm` 在 `K=3`/`concurrency=6` 下耗尽 POSIX DSM）与 `postgres -c max_connections=300 -c shared_buffers=256MB`（3 workers × 32 conns + 辅助连接 < 120 ≪ 300）。
   - `eachProvider.ts:1182-1212`、`rfc395FixtureGeneration.ts:91-106`、`rfc398AutoUpgradePostgresql.ts:208-226`：将 `CREATE DATABASE ... TEMPLATE` 的 `55006` 忙锁重试从 6 次线性 50ms 增至 **16 次指数退避+抖动（总预算 ~5s）**，杜绝 `K=3` 并发克隆模板库时的静默慢回退。
6. **分片数量升级与历史兼容（`scripts/ci/backend-shards.ts` / `refresh-backend-timings.ts` / `compose-backend-timings.ts`）**：
   - `BACKEND_CORE_SHARDS = 5`、`HISTORICAL_BACKEND_CORE_SHARDS = [10, 12, 16]`；
   - `BACKEND_MIGRATION_SHARDS = 12`、`HISTORICAL_BACKEND_MIGRATION_SHARDS = [28]`；
   - `BACKEND_FULL_SHARDS = 20`、`HISTORICAL_BACKEND_FULL_SHARDS = [44]`；
   - **Shard 1 `opencode` 内部 LPT 偏置**：在 `planBackendShards` 支持可选 `shard1SetupOffsetMs`（对 `core`/`all` 在 `totalShards > 1 && shard1Pinned.length > 0` 时默认 `SHARD_1_SETUP_OFFSET_MS = 75_000`，即 `K=3` 并行度下 25s 串行 `opencode-ai@latest` 安装对应的 `3 × 25_000ms` 串行文件时长权重）。偏置**仅计入内部贪心装箱负载数组 `loads[0]`**，对外返回的 `estimatedShardMs[i]` 仍严格等于该分片实际文件耗时之和（100% 保持 `rfc631-ci-batch-and-tiering.test.ts:58-130` 求和恒等式）。
   - `.github/workflows/ci-work.yml`：`test-backend` `matrix.shard: [1..5]` + `--workers=3`；`test-backend-migration` `matrix.shard: [1..12]` + `--workers=3`；`.github/workflows/backend-full-nightly.yml`：`matrix.shard: [1..20]` + `--workers=3`。
   - `refresh-backend-timings.ts` 与 `compose-backend-timings.ts` 同步允许 `core: [5, 10, 12, 16]` 与 `all: [20, 44]`。

### 1.3 `scripts/ci/run-backend-frontend-contract-tests.ts` 4-Worker LPT 并行

- 新增 `--workers=<N>`（`runBackendFrontendContractTests` 编程默认值保持 `1` 以 100% 兼容 `rfc631-ci-batch-and-tiering.test.ts:258-322` 的顺序短接断言；CLI `parseRunBackendFrontendContractArgs` 解析可选 `--workers=<N>`（未传默认 `1`），由 `ci-work.yml` 显式传入 `--workers=4`，并同步更新 `rfc631-ci-batch-and-tiering.test.ts` 的 parser 与并发测试断言）。
- 当 `workers >= 2` 时：`shared` 42 文件中，3 份独立重型文件（`rfc629-shared-program-guards.test.ts` 14.5s、`rfc629-ci-optimization-invariants.test.ts` 8.9s、`test-suite-policy.test.ts` 7.9s）各自作为独立任务单元，其余 39 份共享 `census.ts` 语料的文件保持为 1 个共享批单元（~12.6s）；24 份 `isolated` 文件按 `.github/backend-core-test-timings.json` 权重 LPT 均分至 `workers` 个独立子进程（每进程独立 `workerHome`/`workerTmp`）并发消费。预计 `125s → ~40–48s`。

---

## 2. Track A2：`vite.config.ts` 30s 修复、`build-binary` 减负与 `detect-changes` 稀疏检出

### 2.1 `packages/frontend/vite.config.ts`（−30.1s 串行关键路径）

- 将 `export default defineConfig({ ... })` 改为函数形态 `export default defineConfig(({ command }) => { const daemonTarget = resolveViteDaemonTarget(command); ... })`。
- `command === 'build'` 时绝不调用 `resolveDaemonTarget()`、`readDaemonTarget()` 或 `syncSleep()`；`command === 'serve'` 行为与 dev-proxy 100% 不变（导出纯函数 `resolveViteDaemonTarget(command)` 供单测直接锁定 `command === 'build'` 耗时 <50ms 且不触碰 `.daemon.info`）。

### 2.2 `scripts/build-binary.ts` & `.github/workflows/ci-work.yml`（−30～−45s 额外关键路径）

1. **`--e2e-only` 参数（优先于 `--include-e2e`）**：
   - 当传入 `--e2e-only`（即使同时存在 `--include-e2e`，如 `bun run build:binary:e2e -- --e2e-only`）时，`--e2e-only` 显式优先生效：仅构建 `agent-workflow-e2e-<os>` + `stub-opencode-<os>` + `system-mock-tool-<os>`，完全跳过 242 MiB 生产二进制 `agent-workflow-<os>` 编译与生产 smoke；接入 `e2e-cross-os-nightly.yml` 与 `visual-regression-nightly.yml`。
2. **跨 OS 复用 `packages/frontend/dist`（零污染嵌入产物、零脏 `git status`）**：
   - 摘要标记文件存放在 `packages/frontend/dist/` **外部**：`packages/frontend/.dist-input-digest`（同步将 `packages/frontend/.dist-input-digest` 加入 `.gitignore`，且 `walkFiles(frontendDist)` 仅遍历 `packages/frontend/dist`，绝不会污染二进制 `FRONTEND_FILES` 或 `git status`）。
   - `scripts/build-binary.ts` 新增 `--reuse-frontend-dist`：当 `AW_FRONTEND_DIST_KEY` 非空、`packages/frontend/.dist-input-digest` 与之精确匹配且 `packages/frontend/dist/index.html` 存在时跳过 `vite build`，否则 fail-closed 照常执行 `vite build`；仅在 `AW_FRONTEND_DIST_KEY` 非空时才写出 `packages/frontend/.dist-input-digest`（本地无 env 构建不落盘）。
   - `ci-work.yml` `&build-binary-steps` 加 `actions/cache@v6` 缓存 `packages/frontend/dist` 与 `packages/frontend/.dist-input-digest`，覆盖全部构建输入：
     `frontend-dist-v1-${{ hashFiles('packages/frontend/src/**', 'packages/frontend/public/**', 'packages/frontend/index.html', 'packages/frontend/package.json', 'packages/frontend/vite.config.ts', 'packages/frontend/devProxy.ts', 'packages/frontend/tsconfig.json', 'packages/shared/src/**', 'packages/shared/package.json', 'tsconfig.base.json', 'bun.lock') }}`，并将同一 key 经 `AW_FRONTEND_DIST_KEY` 传入 `build-binary.ts --reuse-frontend-dist`（跨 Linux/macOS/Windows 共享）。
3. **移除未消费生产产物上传 + `compression-level: 1`**：
   - 从 `ci-work.yml:716-723` 删除 `Upload artifact`（`agent-workflow-${{ matrix.os }}`，242 MiB，全仓 0 消费、0 测试锁）；保留完整生产构建与 `Smoke-run binary` 验证。
   - `Upload test-only e2e artifact`（`ci-work.yml`、`e2e-cross-os-nightly.yml`）显式设置 `compression-level: 1`。
4. **单步 bash 内后台并行安装 `opencode-ai@latest`（Linux/macOS）**：
   - 因 GitHub Actions 后台进程无法跨 `steps:` 存活，将 `&build-binary-steps` 中原本的 `Install current opencode`、`Build production + test-only e2e binaries`、`Show artifact size` 与 `Smoke-run binary` 合并为**同一个 `shell: bash` 步骤**：在 `if [ "$RUNNER_OS" != "Windows" ]` 分支内先后台启动 `bun install -g opencode-ai@latest` 记录 `$OPENCODE_PID` 与日志，随即同步执行 `bun run build:binary:e2e -- --reuse-frontend-dist` 与产物大小打印，然后在执行 `opencode --version` 及 `"$bin" version && "$bin" doctor` 前 `wait "$OPENCODE_PID"`（失败则打印日志并非 0 退出）。Windows 分支仍正常编译与打印产物大小、执行既有非-Unix 校验。保留 100% 实时 `@latest` doctor 验真同时完全隐藏 10–15s 安装耗时。

### 2.3 `detect-changes`（`.github/workflows/ci.yml` + `scripts/ci/classify-ci-changes.ts`，−15～−20s）

1. `.github/workflows/ci.yml:44-47`：`actions/checkout@v5` 增加：
   ```yaml
   sparse-checkout: scripts/ci
   sparse-checkout-cone-mode: false
   ```
   配合既有 `fetch-depth: 200` + `filter: blob:none`，检出数据量从 **13,433 文件 / 300.8 MiB 降至 ~15 文件 / 288 KiB**；全部 `git` 命令仅访问 commit/tree 对象，功能 100% 等价。
2. `scripts/ci/classify-ci-changes.ts:317-452`：
   - **保持同步 `resolveCiClassification(...)` 签名 100% 不变**，确保所有现有同步单测（`rfc627-ci-change-classification.test.ts`、`rfc631-ci-batch-and-tiering.test.ts`）零破坏；
   - 新增异步入口 `resolveCiClassificationAsync(...)`（供 `if (import.meta.main)` 调用），接收分页拉取回调 `listCompletedMainPushRunsPage(page, perPage): Promise<readonly CompletedWorkflowRun[] | null>`（默认优先用原生 `fetch()` + `GH_TOKEN`/`GITHUB_TOKEN`，无 token 时回退 `gh api`）；
   - **无漏页懒分页策略**：
     1. 请求 `page=1, per_page=20`（覆盖最近 #1–#20）；
     2. 若未命中有效绿灯祖先且返回满 20 条，请求 `page=1, per_page=100`（覆盖 #1–#100，按 `run.id` 去重跳过已检过的 #1–#20）；
     3. 若仍未命中且返回满 100 条，请求 `page=2, per_page=100`（覆盖 #101–#200）。
     既保证常见绿主干 1 次 20 条轻量请求即命中，又严格覆盖 #1–#200 零跳段。

---

## 3. Track A3：E2E 关键路径全面压缩

### 3.1 `e2e/a11y.spec.ts` 3 路拆分 + 3 页 Scope 并发（266.2s → 3 份 × ~45–55s）

- 抽取公共辅助 `e2e/helpers/a11yObservability.ts`（含单一 `seedObservationScopes()`、3 页 `Promise.all` 并发扫 `all` / `workflow` / `task` 3 个 scope、每个 scope 顺序遍历 7 个 aspects，保留全部 21 light + 21 dark = 42 次 `AxeBuilder.analyze()` 零删减）。
- 拆分为 3 个 spec 文件：
  1. `e2e/a11y.spec.ts`：保留 Tests 1–15（全部 12 个路由 + `/agents` inbox dialog，保留 `e2e-capability-ledger.json` 条目，去除冗余二次 `seedTerminalTask()`）；
  2. `e2e/a11y-observability-light.spec.ts`：1280×800 light 模式 3 scope 并发 × 7 aspects；
  3. `e2e/a11y-observability-dark.spec.ts`：390×844 dark 模式 3 scope 并发 × 7 aspects。
- 更新 `packages/backend/tests/architecture/rfc319-ui-sweep-coverage.test.ts:67-73`：同时扫描 `e2e/a11y*.spec.ts` 与 `e2e/helpers/a11yObservability.ts`（确保 `axeSweptRoutes()` 正则精确匹配 `e2e/helpers/a11yObservability.ts` 中的 `page.goto(...)` 形式，并在 `a11y-observability-{light,dark}.spec.ts` 保留显式 `/observability` 路由引用），确保 `/observability` 与全部既有路由断言 100% 命中不降低任何下限。

### 3.2 E2E 精简依赖安装 + `os-core` 精准 `--list`（Windows/macOS 每片 −30～−55s）

1. **精简 `bun install`（仅限无构建 E2E 作业、零 `bun.lock` 改动、全覆盖 `pr-full` 与 `os-core` 传递依赖）**：
   - 仅在已单独通过 `build-binary*` 下载编译产物的**无构建 E2E 作业**（`ci-work.yml:790` `&e2e-steps` 与 `e2e-cross-os-nightly.yml` `&cross-os-e2e-steps`）将全仓 `bun install --frozen-lockfile` 改为：
     ```bash
     bun install --frozen-lockfile --filter '!@agent-workflow/frontend'
     ```
     整块跳过 ~480 包的 `@agent-workflow/frontend`（含 `mermaid` 73 MB、`happy-dom`、`shiki`、`katex`、`vitest`、`vite`、`codemirror`、`react`、`tailwindcss`），同时完整保留根包、`@agent-workflow/shared`、`@agent-workflow/system-mocks` 与 `@agent-workflow/backend`（完整满足 `pr-full` `e2e/fixtures/epoch2-upgrade-start.ts` 导入 `packages/backend/src/main` 以及 `os-core` `e2e/fixtures/model.ts` 导入 `ulid`），无需修改 `package.json` 或 `bun.lock`。
   - **重要边界**：`visual-regression-nightly.yml` 为单作业内先执行 `vite build`（`build:binary:e2e -- --e2e-only`）再跑 E2E，因此**保持完整 `bun install --frozen-lockfile`**（改为通过 Bun/Playwright/frontend-dist 缓存与 `--reuse-frontend-dist` 提速，绝不使用 `--filter '!@agent-workflow/frontend'`）。
   - `ci-work.yml:&e2e-steps` 的 `Cache bun package downloads` 保持 `if: runner.os != 'Windows'`（遵循 `root-test-entrypoint.test.ts:695` 契约），采用独立缓存键 `${{ runner.os }}-bun-e2e-${{ hashFiles('bun.lock') }}`，避免 macOS E2E 下载/解压完整前端 monorepo 大缓存。
2. **`os-core` 精准 `--list`（严格维持 `ci-work.yml` 命令计数锁）**：
   - `root-test-entrypoint.test.ts:680` 与 `rfc319-ci-topology.test.ts:95,99` 锁定 `ci-work.yml:&e2e-steps` 中精确存在 **2** 条 `bun run e2e -- --list` 与 **4** 条 `bun run e2e --`。
   - 因此在 `ci-work.yml:&e2e-steps` 先构建 bash 数组 `DISCOVERY_SPECS=()`：当 `AW_E2E_TIER == 'os-core'` 时通过 `bun -e "import { OS_CORE_E2E_SPECS } from './scripts/ci/e2e-shards'; console.log(OS_CORE_E2E_SPECS.join('\n'))"` 填充 `DISCOVERY_SPECS`（否则为空数组），再在原有 2 条 `--list` 命令末尾追加 `"${DISCOVERY_SPECS[@]}"`——保持精确 **2** 条 `--list` 行与 **4** 条 `bun run e2e --` 行，同时跳过 `os-core` 上对 ~191 份丢弃 spec 的转译扫描；`planE2EShards` 与 `discoveryDigest` 契约 100% 不变。

### 3.3 `os-core` & Top 重型 E2E 拆分与启动/节拍瘦身

1. **按协议 / 独立重启拆分 5 份重型 spec + 3 份内部均衡**（零断言删减；4 项 `os-core` 拆分使 `OS_CORE_E2E_SPECS` 从 19 增至 23，同步更新 `OS_CORE_E2E_SPECS`、`packages/backend/tests/fixtures/execution-capability-coverage.ts`、`architecture/e2e-capability-ledger.json`、`rfc624-test-execution-contracts.test.ts`、`ci-e2e-shards.test.ts:363` 与 `rfc629-ci-optimization-invariants.test.ts:484-486`）：
   - `e2e/runtime-scenario-matrix.spec.ts`（150.8s Lin / 102.2s Mac / 80.0s Win）→ 抽公共 `e2e/helpers/runtimeScenarioMatrix.ts`，拆为 `e2e/runtime-scenario-matrix.spec.ts`（`opencode`）+ `e2e/runtime-scenario-matrix-claude.spec.ts`（`claude-code`），均纳入 `OS_CORE_E2E_SPECS`；
   - `e2e/rfc294-webhook-runtime-failures.spec.ts`（75.3s / 78.8s / 96.1s）→ 抽公共 `e2e/helpers/rfc294WebhookRuntimeFailures.ts`，拆为 `e2e/rfc294-webhook-runtime-failures.spec.ts`（`opencode`）+ `e2e/rfc294-webhook-runtime-failures-claude.spec.ts`（`claude-code`），均纳入 `OS_CORE_E2E_SPECS`；
   - `e2e/crash-recovery.spec.ts`（7 daemon，81.8s Lin / 59.7s Win）→ 拆为 `crash-recovery.spec.ts` + `crash-recovery-sigterm.spec.ts`（均纳入 `OS_CORE_E2E_SPECS`）；
   - `e2e/rfc294-human-gate-restart.spec.ts`（9 daemon，57.1s Lin / 48.5s Win）→ 拆为 `rfc294-human-gate-restart.spec.ts` + `rfc294-human-gate-restart-review.spec.ts`（均纳入 `OS_CORE_E2E_SPECS`）；
   - `e2e/rfc396-graph-development-recovery.spec.ts`（107.5s，2 条独立旅程，PR-only）→ 拆为 `e2e/rfc396-graph-development-recovery.spec.ts` + `e2e/rfc396-graph-development-notification.spec.ts`；
   - `e2e/workflow-matrix-advanced.spec.ts`（124.3s）与 `e2e/workflow-matrix.spec.ts`（46.8s）→ 将 5 条独立测试均衡迁回 `workflow-matrix.spec.ts`（两者均 ~80–85s）；
   - `e2e/focus-ring-clip.spec.ts`（83.8s）→ 将 Page 0 的 22 个 `ROUTES` 拆成 4 页并发（~65s）；
   - `e2e/business-workflow-scenarios.spec.ts`（63.2s，3 条独立纯 API 工作流）→ `Promise.all` 并发驱动（~35s）。
2. **Daemon 启动与节拍瘦身（全部零生产行为影响）**：
   - `packages/backend/src/bootstrap/persistenceSchema.ts:283-286`：将顶层立即执行的 `export const postgresqlPlan = compilePostgresqlPlan(persistenceSchema)` 改为惰性缓存函数 `export function getPostgresqlPlan()`（首次调用编译并缓存，后续返回同一引用），同步更新全仓唯一调用方 `packages/backend/tests/rfc395-r1-target-contract.test.ts:14,155-246`。SQLite daemon 冷启彻底免编 PG 计划。
   - `packages/backend/src/auth/passwords.ts` + `e2e/harness.ts`：新增 `AW_E2E_BUILD` 编译期门控的 `AW_E2E_FAST_AUTH`（仅当 `AW_E2E_BUILD === true && env.AW_E2E_FAST_AUTH === '1'` 时在 `hashPassword` / `verifyPassword` 使用轻量迭代参数；生产构建中常量 `AW_E2E_BUILD = false` 使分支不可达；登记于 `docs/env-flags.md`；`e2e/harness.ts` 仅对默认 E2E daemon 注入，显式密码强度单测仍跑真 Argon2id）。
   - `packages/backend/src/platform/background/daemonCadence.ts` + `packages/backend/src/bootstrap/daemonSession.ts`：保持 `DAEMON_CADENCE.digitalEmployeeOs === 1_000` 不变（遵循 `rfc284-daemon-cadence.test.ts:33`），新增 `effectiveDigitalEmployeeOsCadenceMs(env, isE2eBuild)`（仅当 `AW_E2E_BUILD === true` 时采纳正整数 `AW_E2E_OS_CADENCE_MS` 并钳制在 `[50, 1_000]ms`；生产构建恒返回 `1_000ms`；登记于 `docs/env-flags.md`），并在 `daemonSession.ts:552, 570`（`digital-employee-os` 与 `event-center`）均接入 `effectiveDigitalEmployeeOsCadenceMs()`；在 `e2e/helpers/rfc396GraphDevelopment.ts` 与 `e2e/rfc396-graph-care-repair.spec.ts` 传 `AW_E2E_OS_CADENCE_MS: '200'`。

---

## 4. Track A4：`test-backend-postgresql` 与 `lint` 定点清雷

1. **`rfc359-w6-t26-postgresql-plan-audit.test.ts`（107–124s → ~6s）与 `rfc311-perf-guards.test.ts`（18.7s → ~4s）**：
   - 严格遵守 `packages/backend/tests/architecture/rfc395-fixture-direct-writes.test.ts:16-33`（禁止在 `tests/helpers/model/` 外直接写表），在规范夹具层 **`packages/backend/tests/helpers/model/`** 新增批量辅助 `bulkSeedTasksWithReposFixture(db, ...)`：一次性查齐工作流引用，在内存按 `splitTaskCreation`、`taskMountAtCreation`、`taskRepositoryNodePaths` 规则构造全部 7 张 Epoch-2 规范化表（`tasks`、`task_definitions`、`task_launch_contexts`、`task_workspaces`、`task_execution_generations`、`task_repository_mounts`、`task_space_nodes`）的完整记录（自动对 `ordinal: 0` mount 去重，兼容 `taskRows` 带主 repo 列后 `repoRows` 传 `repoIndex: 0` 的调用形态），并在单事务内按 ≤500 行分块执行多行 Drizzle `.values(chunk)` 插入（严格低于 PG 65,535 绑定参数上限）。
   - `rfc359-w6-t26-postgresql-plan-audit.test.ts` 与 `rfc311-perf-guards.test.ts` 调用该批量夹具并保持 100% 相同的 10,000 行语料分布、`ANALYZE` 与全部 `EXPLAIN` 计划断言；同时核验并保持（或按需收紧）`rfc359-w5-postgresql-fake-runtime.test.ts:128` 与 `rfc359-w5-t19f-test-engine-hardcoding.test.ts:342` 对 `rfc359-w6-t26` 的精确计数棘轮。
2. **`scripts/ci/run-postgresql-gate.ts` 调度升级（165s → ~90–100s）**：
   - 采用**统一优先级工作队列 + `freeSlots` 借还池**：将 `p0/postgresql/current-before` 与 `p0/sqlite/current-before` 置入队列索引 `0, 1`（最慢 gate 文件紧随其后），并将原本按 `createdSlots[workerIndex]` 静态绑定改为动态 `freeSlots` 借用/归还池（避免 `files.length < concurrency` 时高编号 worker 取不到 slot DB）；任何空闲 worker 均可拉取队头执行——`concurrency >= 2` 时 `t=0` 立即与最慢 gate 文件并行，`concurrency === 1` 或 `2` 时绝不饿死普通 gate 文件（100% 兼容 `rfc631-migration-cache-and-pg-gate.test.ts:379-462`）；`current-before` 完成后立即将全部 14 项 PG 变异推入同一工作队列铺满槽位。
   - `.github/workflows/ci-work.yml:326` 将 `--concurrency=4` 调为 `--concurrency=6`（与 `ci-postgresql-service.sh` 的 `--shm-size=512m` + `-c max_connections=300` 配套）。
3. **`lint` 加速（152s → ~60–80s）**：
   - 新增 `packages/backend/tsconfig.promises.json`：继承 `./tsconfig.json` 并覆写 `"include": ["src/**/*", "db/**/*"]`（排除 3,644 份 `tests/**/*`）；更新 `eslint.promises.config.js:29` 指向 `./packages/backend/tsconfig.promises.json`。
   - `.github/workflows/ci-work.yml:128-180`：将原先两段串行 step（Step 1 `format:check + depcheck + shared + system-mocks` → 屏障 → Step 2 `lint + typecheck`）合并为**单步并发**，并行执行 `format:check`、`depcheck`、`test:shared`、`test:system-mocks`、`typecheck`、`lint:promises`、以及温缓存 `eslint`（`bun run --filter '*' lint && bun run lint:repo-ui`），确保覆盖根 `package.json:13` `lint` 的全部子脚本并逐 PID 检查退出码；同步更新 `packages/backend/tests/root-test-entrypoint.test.ts:266-287` 的精确命令锁。

---

## 5. Track A5：Migration 472 文件体系级提速

1. **消除 `rfc395` V1/V2/V3/Q3 Harness 双建库与重复 DDL（124 文件，61.4m）**：
   - **保持 `Rfc395FixtureGeneration.reset()` 急切隔离、不引入跨测试 `TRUNCATE ... CASCADE`**：完整维护 `.runtime`/`.native` 同步 getter 契约与 `rfc395-ci-fixture-lifecycle.test.ts:164-208,267-272,420-421` 的强 DDL 隔离语义。
   - **复用 RFC-624 既有的 `initialSourceVersion` 消除双次 `CREATE/DROP DATABASE`**：
     - 扩展 `describeV3CrossProvider` 支持 `options?: V1FixtureOptions`；
     - 审计并令同一 `describe*` 块内**固定单一版本**且总是先调用 `install()` 的 V1/V2/V3/Q3 套件（含 `skill-identity-migration.test.ts:65, 721` 两处 `describeV2Providers` 块）声明 `{ initialSourceVersion: 'head' }`（或 `'pre-seq'`/`'root'`），使 `beforeEach` 一次直接 `CREATE DATABASE ... TEMPLATE` 到位；**同一块内混用多版本（如同时调用 `install()` 与 `install('pre-seq')` 的 `rfc395-v3-source-access.test.ts`、`rfc395-production-source-manifest.test.ts`、`rfc626-source-readers-upgrade.test.ts`）或先访问空源库的套件保持 `initialSourceVersion: undefined`**（遵循 `rfc395FixtureGeneration.ts:311-314` 精确 key 校验）。
   - **`V3Harness` 集群模板与惰性参考库（精确生命周期）**：
     - **惰性 `databases[1]`（`reference`）与 `catalog()`**：`catalog()` 改为校验 `provider !== 'postgresql'`，先用已打开的 `runtime.providerPool()`（`databases[0]`）查询 `server_version_num` 推导 `postgresqlMajor`，从 `AW_OP_SOURCE_CATALOG_CACHE_DIR`（本地回退 `AW_TEST_FIXTURE_CACHE_DIR`）读取并经 `verifyPostgresqlCatalogArtifact` 验签 `v3-history-catalog-<planDigest>-<metaDigest>-pg<major>.json`；**仅在缓存未命中时**惰性创建 `databases[1]` 并打开 `reference` 执行 `compilePostgresqlHistoryCatalog`，温缓存命中时每个 V3/Q3 文件立省 1 整套 PG 建库/删库/连接池开销；
     - **`V3Harness.installHead()` 集群模板 `aw_tpl_e2_head_<digest>`**：在 PostgreSQL 模式下顺序执行：① 先计算 `targetHead = { ...head, postgresqlCatalog: await catalog() }`（确保 `h.admit()` 正常工作）；② 关闭当前 `target` 与 `runtime`（**暂不删除旧 `databases[0]`**）；③ 以 `AW_TEST_FIXTURE_CACHE_DIR`（严格 job-local，绝不进入 `AW_OP_SOURCE_CATALOG_CACHE_DIR`）协调一次性物化集群模板库 `aw_tpl_e2_head_<digest>`（冷缺时在临时建模板库跑 `installHistoryHead` 并彻底关闭其连接后再 publish 模板），再用 `CREATE DATABASE ... TEMPLATE`（带 16× `55006` 退避重试）克隆出新目标库；④ 若克隆成功，再释放旧 `databases[0]` 并用新目标库替换 `databases[0]`，重新打开 `runtime = open(0)`（同步更新 `targetRuntimeInput` 供 `createTargetRuntime` 使用）与 `target = openConversionTarget({ runtime })`；若 16 次 `55006` 重试全部失败，则直接重新打开仍存活的空 `databases[0]`（`runtime = open(0)`、`target = openConversionTarget({ runtime })`）并现场执行 `installHistoryHead`。**所有 `installConversionTarget()` 用例与 `rfc395Q3SwitchHarness.ts` 保持对空目标库真实执行 `installConversionTarget()`**，绝不跳过或魔改目标元数据。
   - **`packages/backend/tests/helpers/rfc395SourceManifestFixture.ts:91` `sourceManifestImplementationDigest(root)` 受控 memoize**：仅当 `resolve(root) === repositoryRoot`（不可变仓检出）时做进程内只读 memoize（使用模块顶层 `const` Map 满足 `rfc546-module-singleton-exceptions.test.ts`）；对任何非仓根的临时目录 `root` 每次现场哈希（100% 保持 `rfc625-source-manifest-cache.test.ts:232-276` 变异检测语义）。
2. **统一纯 JSON PG 参考目录缓存 + 独立跨 run `actions/cache@v6`（严格不缓存 `aw-test-fixtures`）**：
   - **保持 `$RUNNER_TEMP/aw-test-fixtures`（`AW_TEST_FIXTURE_CACHE_DIR`）100% job-local，绝不进入 `actions/cache@*`**：彻底避免集群级 PG 模板库 marker 在新 Docker `postgres:17` 容器上触发 `3D000` 假命中污染，并 100% 保持 `packages/backend/tests/rfc615-ci-calculation-admission.test.ts:363-390` 原样通过！
   - 新增专用纯 JSON、自验签、内容寻址目录缓存环境变量 **`AW_OP_SOURCE_CATALOG_CACHE_DIR`**（登记于 `docs/env-flags.md`；CI 设为 `$RUNNER_TEMP/aw-op-source-catalogs`，本地未设时回退到 `<fixtureCacheRoot>/op-source-catalogs`，当 `cacheRoot === null` 禁用模式时严格关闭读写以保持 `rfc625-source-manifest-cache.test.ts:109`；同步更新 `packages/backend/tests/rfc631-migration-cache-and-pg-gate.test.ts:106-203` 在测试 `AW_TEST_FIXTURE_CACHE_DIR` 回退前保存并清空 `AW_OP_SOURCE_CATALOG_CACHE_DIR`，同时新增对 `AW_OP_SOURCE_CATALOG_CACHE_DIR` 优先级、坏文件回退与相对路径拒收的直接单测）：
     - 仅存放**纯 JSON 自验签目录文件**（绝不存 PG 模板库 marker 或平台二进制）：
       1. 统一的 39 版本 Epoch-1 PG 参考目录 `<chainDigest>-pg<major>.json`（由 `sourceManifest.ts` Layer B 与 `rfc395SourceManifestFixture.ts` 共享，带跨进程 `mkdir` 构建锁及 `verifyReferenceCatalogs` 强验签）；
       2. `V3Harness` 的 Epoch-2 PG 历史目录 `v3-history-catalog-<planDigest>-<metaDigest>-pg<major>.json`（带 `verifyPostgresqlCatalogArtifact` 强验签）。
   - 在 `ci-work.yml`（`test-backend-migration`、`test-backend-postgresql`）与 `backend-full-nightly.yml`（`test-backend-full`）对 `$RUNNER_TEMP/aw-op-source-catalogs` 配置 `actions/cache@v6`：
     - `key: op-source-catalogs-${{ runner.os }}-pg17-${{ hashFiles('packages/backend/db/migrations/**', 'packages/backend/db/postgresql-migrations/**', 'packages/backend/src/platform/persistence/migration/freeze/**', 'packages/backend/src/platform/persistence/migration/epoch1/**', 'packages/backend/src/platform/persistence/schema/**', 'packages/backend/src/modules/system-operations/infrastructure/persistence/migrationMetaTables.ts', 'packages/backend/tests/fixtures/shipped-migrations/**') }}`
     - `restore-keys: op-source-catalogs-${{ runner.os }}-pg17-`（因每个文件均按精确 `chainDigest` / `planDigest` 命名且读取时做密码学验签，旧缓存永不误命中）。
3. **其余迁移热点**：
   - **`packages/backend/tests/helpers/releaseUpgrade/build.ts` 集群级 PG 基线模板 `aw_tpl_rel_<tag>_<digest>`**（8 份 `v0.19.2` PG 测试共用 1 份模板，立省 3–4m；严格保证每测试独立 `<AW_HOME>` 路径、磁盘内容与 `built.contract` 完整等价）：
     - 在 `scripts/release-upgrade/lib/seed-ledger.ts` 同步扩展两处接口：① `insertSeed(db, seed, home, contentHome: string | null = home)`（`contentHome === null` 时跳过 `materializeSeedContent`）；② `buildSeedDatabase(release, home, options)` 新增可选 `rowHome?: string` 与 `contentHome?: string | null`（传入 `insertSeed(db, seed, rowHome ?? contentHome ?? home, contentHome)`）；同步在 `loadPostgresqlBaseline`（`build.ts:93-377`）中解耦可写 `workHome`（供 `staging`、`:115` 与 `artifactRoot`、`:124` 使用）、`rowHome`（供 `buildSeedDatabase`、`:294` `insertSeed` 与 `:319` `sqliteValue` 使用）以及 `contentHome: string | null`——模板构建时以纯 ASCII 哨兵 `TEMPLATE_HOME_SENTINEL = '/__AW_RELEASE_TEMPLATE_HOME__'` 作为 `rowHome` 且 `contentHome = null`（绝不触碰 `/`），复用现有 `loadPostgresqlBaseline` 保持 `build.ts` 中 `new Database(...)` 计数精确为 `5`（遵守 `rfc359-w5-t19f-test-engine-hardcoding.test.ts:97`）；
     - 模板协调严格使用 job-local `AW_TEST_FIXTURE_CACHE_DIR`（绝不进入 `AW_OP_SOURCE_CATALOG_CACHE_DIR`），模板名按 `release.tag`（净化为 `[a-z0-9_]` 且总长 ≤63 字节）+ 哈希构成 `aw_tpl_rel_<tag>_<digest>`，key 哈希 PG 集群身份（`new URL(pg.url)` 的 `protocol/host/username/search`，同 `eachProvider.ts:1154-1160`）、`release.tag`、`release.epoch1.postgresqlSource`、frozen PG 链 digest、全部 `receipts` 与 `built.seeds` digest；模板库由专用管理连接在 `pg.databases` **之外**创建与排空（关闭连接 + `pg_terminate_backend` + `waitForZeroBackends`，防止 `built.close()` 误删共享模板，模式同 `rfc398AutoUpgradePostgresql.ts:166-198`）；
     - 在 `packages/backend/tests/helpers/rfc398Postgresql.ts` 新增 `pg.createFromTemplate(templateName)`（构造 `TEMPLATE ${pgQuote(templateName)}` 并带 16× `55006`/`3D000` 退避重试，同时将克隆出的每测试库登记入 `pg.databases` 随 `pg.close()` 回收）；`buildReleaseHome`（`build.ts:539-563`）对 Epoch-1 PostgreSQL（`!release.epoch2 && provider === 'postgresql'`）跳过前置急切 `pg.create()`（不泄漏空库），直接尝试经 `pg.createFromTemplate(templateName)` 分配 `built.database` 并设 `built.env.RFC398_URL = built.database.url`；
     - 模板克隆命中后严格按顺序执行：① 先按 `build.ts:354-358` 计算并赋值 `built.contract`；② 扫描 `built.seeds` 中含 `<AW_HOME>` 的 `(tableId, col, isJson)` 并**按 `built.contract.tables` 严格过滤存活 PG 表与列**（要求 `table.disposition !== 'ARCHIVE_THEN_OMIT' && !!table.providerTables.postgresql && table.columns.some((c) => c.name === col)`，自动排除已删除/归档的 `recent_repos.path`、`skill_sources.path`、`code_artifacts.repo_path`、`mcp_runtime_test_sessions.session_store_root`，并断言同一存活列不混用 JSON 与纯文本 `<AW_HOME>`），在单 PG 事务中对每条存活 `(providerTable, col)` 执行 `UPDATE agent_workflow.${q(providerTable)} SET ${q(col)} = replace(${q(col)}, $1, $2)`（纯文本替换为 `built.home`，JSON 列替换为 `JSON.stringify(built.home).slice(1, -1)`，与 `seed-ledger.ts:112-117` 逐字符等价）；③ 对 `built.seeds` 逐个调用 `materializeSeedContent(seed, built.home)` 物化全部 5 份带 `content` 的磁盘文件；
     - 若模板物化或 `createFromTemplate` 16× 重试失败，则回退 `built.database = await pg.create()`、`built.env.RFC398_URL = built.database.url` 并现场执行 `loadPostgresqlBaseline(built)`。
   - `packages/backend/tests/helpers/rfc398AutoUpgradeResume.ts:228`：配合 `--shm-size=512m`、`max_connections=300` 与 16× `55006` 重试预算，对 `registerPostgresqlResumePoint` 启用 `test.concurrent`（3 份 PG resume 测试共省 ~145s）。
   - `packages/backend/tests/helpers/releaseUpgrade/daemon.ts:361` & `rfc626.ts:1014`：轮询间隔 `500ms → 50ms`。
   - `packages/backend/tests/rfc625-source-manifest-native.test.ts` 与 `packages/backend/tests/rfc398-postgresql-provisioning.test.ts`：独立 provider / provisioning 用例改 `test.concurrent`。

---

## 6. Track A6：Core 慢测外科手术 + 批跑池二期 + 前端 `source-guards` 扩容

1. **Core 慢测清肥**：
   - `nodeIsolation.ts:170`（`chooseIsoWorkspaceKey`）透传可选 `reclaimDelaysMs?: readonly number[]` 至已支持 `delaysMs` 的 `gitRepository.ts:2360`（`reclaimWorktreePath`）与 `fsReclaim.ts:removeDirectoryWithRetry` + `rfc356-iso-key-generations.test.ts` 传 `[0, 1, 1]`（16.1s → 0.5s）；
   - `singleMemberWorkspaceFixture.ts` + `single-nonroot-member-workspace.test.ts`：每 shape `beforeAll` 预建模板 git repo 并 `cpSync`（27.9s → ~8–12s）；
   - `architecture/rfc400-collaboration-task-participants.test.ts`：在共享 `CompilerHost` 中缓存 `lib.*.d.ts` `SourceFile` 并复用 `backend+shared` Program（12.7s → ~2s）；
   - `dev-reload-cli.test.ts`：`test.concurrent` + `Atomics.wait` `1500ms → 400ms`（15.7s → ~7s）；
   - `architecture/rfc376-report.test.ts`：全仓 `buildArchitectureReport(SOURCE)` 仅构建 1 次，保留对 `readReportSource(ROOT, SOURCE.sourceSha)` 的快速双读一致性校验（~50ms）与代表性多模块子集确定性校验（15.3s → ~7.8s）；
   - `scheduler-wrapper-scope-dependencies.test.ts`：收紧负向空等窗 `2000ms → 300ms` / `1000ms → 250ms`（13.1s → ~7.5s）；
   - `rfc213-restore.test.ts`（13 个隔离用例 `test.concurrent`）、`rfc359-w19-task-page-cte-conformance.test.ts`（复用 prepared `Database.query`）、`clarify-review-combination-scenarios.test.ts` 与 `rfc310-digital-employee-system-mock-e2e.test.ts`（模板 git repo `cpSync`）、`rfc363-preparation-process-recovery.test.ts`（`200ms → 50ms`，并发 `3 → 4`）。
2. **Batch 池二期扩容（AST 守卫双向锁死）**：
   - 在 `rfc629-ci-optimization-invariants.test.ts` 中将 `'packages/backend/src/bootstrap/persistenceSchema.ts'` 移出 `MUTABLE_SINGLETON_FILES`（line 629）并新增 `substitutePersistenceSchemaHistory` 导入符号拦截守卫（模式同 `LOGGER_MUTATOR_SYMBOLS`），将通过全部传递闭包纯净校验的 ~25–30 份语料测试纳入 `SHARED_BATCH_POOL_FILES` 与 `SHARED_CORPUS_CLUSTER_FILES`；
   - 在 `scripts/ci/backend-shared-pool.ts` 新增 `SQLITE_MIGRATION_BATCH_POOL_FILES`（仅含 `migration-0NNN` 等使用独立临时 SQLite/目录、零 `process.env` 写、零 `mock.module`/`spyOn`/`setSystemTime`、零 `Bun.spawn`/`child_process`、零 HTTP/WS、零全局单例写的文件），配独立 AST 守卫与正负夹具，在非 coverage core 模式下由单独批跑进程执行（`verifyFrozenChain()` 只执行 1 次而非 ~110 次）。
3. **前端 `source-guards` 扩容**：
   - 经 AST/源码静态核查 `packages/frontend/tests/*.test.ts`（当前 209 份留在 `dom`），将零 DOM / React / Testing Library / `happy-dom` / `i18n` / `window` / `document` 引用的纯 Node `.test.ts` 迁入 `packages/frontend/vitest.config.ts` `sourceGuardFiles`（~110+ 文件，集中验证确认全量 Vitest 100% 绿灯）。

---

## 7. Track A7 & B1：伴随工作流清理与纯前端单测分层

1. **`.github/workflows/windows-platform.yml`**：删去 `on.push.paths` 与 `on.pull_request.paths` 中 13 个本工作流根本不执行的测试文件路径及 1 处重复 `persistenceSchema.ts`，维持 `push ⊇ pull_request`；**严格保留** `rfc491:382-384` 锁定的 `packages/backend/tests/helpers/nativeRuntimeSmoke.ts`、`nativeTaskAgentRun.ts`、`nativeTaskAgentRunOptions.ts`。
2. **`.github/workflows/visual-regression-nightly.yml`**：收窄 `'packages/frontend/**'` 为 `'packages/frontend/src/**'` + `'!packages/frontend/src/**/*.test.*'` + `'packages/frontend/public/**'` + `'packages/frontend/index.html'` + `'packages/frontend/package.json'` + `'packages/frontend/vite.config.ts'` + `'packages/frontend/devProxy.ts'` + `'packages/frontend/tsconfig.json'`（`push` 与 `pull_request` 一致，同步更新 `packages/backend/tests/architecture/rfc319-ui-sweep-coverage.test.ts:342-363`）；保持完整 `bun install --frozen-lockfile`（因单作业内需运行 `vite build`），补齐 Bun、Playwright 与跨作业 `packages/frontend/dist` `actions/cache@v6`、`ldd` 跳过与 `bun run build:binary:e2e -- --e2e-only --reuse-frontend-dist`。
3. **`.github/workflows/e2e-cross-os-nightly.yml`**：macOS/Windows 构建切 `--e2e-only` + `compression-level: 1`，无构建 E2E 作业（`&cross-os-e2e-steps`）改 `--filter '!@agent-workflow/frontend'` 精简安装。
4. **Track B1（纯前端单测 `run_e2e=false`）**：
   - `scripts/ci/classify-ci-changes.ts` 新增：
     ```ts
     export function isFrontendTestOnlyPath(path: string): boolean {
       if (!isValidRepoRelativePath(path)) return false
       if (
         path.startsWith('packages/frontend/tests/helpers/') ||
         path.startsWith('packages/frontend/tests/fixtures/')
       )
         return false
       return (
         /^packages\/frontend\/tests\/.*\.(?:test|spec)\.tsx?$/.test(path) ||
         /^packages\/frontend\/src\/.*\.(?:test|spec)\.tsx?$/.test(path)
       )
     }
     ```
   - `runE2e = !paths.every((p) => isDocsOnlyPath(p) || isBackendTestOnlyPath(p) || isFrontendTestOnlyPath(p))`；
   - `ci-required` 无需新增输入：既有 `RUN_BACKEND_FULL=false` + `RUN_E2E=false` 组合已精确校验 `test-backend=success`、`test-backend-postgresql=skipped`、`build-binary*=skipped`、`e2e*=skipped`；
   - **`.github/workflows/ci-timings.yml:80-82` fail-closed 零产物判定**（解决 `skip-frontend-test-only` 零产物与 `skip-docs-only` 冲突）：
     - 将原有 `if [ -z "$names" ]; then mode="skip-docs-only"` 升级为基于 `repos/${GITHUB_REPOSITORY}/actions/runs/${SOURCE_RUN}/jobs?per_page=100`（`--paginate`）的 fail-closed 作业核验分支：
       1. 若存在 `Docs fast gate (links + doc contract tests)` 且结论为 `success`，且 `Full CI / ...` 作业数为 `0` → `mode="skip-docs-only"`；
       2. 否则若存在 `Full CI / Backend frontend-contract tests (ubuntu-latest)`（结论 `success`）、`0` 个 `Full CI / Backend tests (ubuntu-latest shard ...)` 作业、`>= 1` 个 `Full CI / (Backend tests \(real PostgreSQL\)|test-backend-postgresql)` 且全为 `skipped`、`>= 6` 个 `Full CI / (Playwright e2e|e2e($|-)|Build production binary|build-binary($|-))` 且全为 `skipped` → `mode="skip-frontend-test-only"`；
       3. 否则 fail-closed 报错退出（`exit 1`）。
   - `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts` 新增 AST 守卫锁定：全部 `packages/frontend/src/**`（非测试）、`e2e/**`、`scripts/**` 对 `isFrontendTestOnlyPath` 文件 0 导入、0 文件读取（含正负夹具）；并将 `'isFrontendTestOnlyPath'` 加入 `BACKEND_NON_PATH_CALLEES`（line 1173）避免单测调用误报。

---

## 8. 失败模式与测试策略

| 风险 / 失败模式 | 防护措施 | 对应回归测试 |
| :--- | :--- | :--- |
| `K=3` worker 并发导致 PG `DROP SCHEMA CASCADE` 或 `53300`/`55006` 失败，或误注入 `RFC357_DATABASE_URL` | 每 worker 独立 PG 槽位库（仅重写已设 PG URL）+ `max_connections=300` + 16× 退避重试 + Layer B `mkdir` 锁 | `rfc632-ci-parallel-and-acceleration.test.ts` 并发槽位与 `mkdir` 锁测试 + 托管 `mode=full` / `backend-full-nightly` 实测 |
| `K=3` worker 写 repo root 触发 `setup.ts` CWD 残留检查或覆盖 `lcov.info` | 全部 worker 中间输出进 `$RUNNER_TEMP/aw-backend-shard-*`，退出后主进程确定性合并 `lcov.info` | `rfc632-ci-parallel-and-acceleration.test.ts` LCOV（含 `FN`/`FNDA`/`DA`/`BRDA`）合并与 timings 键集互斥/闭合测试 |
| 缓存 `aw-test-fixtures` 导致新容器 PG 模板库 `3D000` 假命中 | `AW_TEST_FIXTURE_CACHE_DIR` 严格 job-local 永不进 `actions/cache`；仅缓存纯 JSON 自验签 `AW_OP_SOURCE_CATALOG_CACHE_DIR` | `rfc615-ci-calculation-admission.test.ts:363-390` 原样通过 + `rfc632-ci-parallel-and-acceleration.test.ts` 验签复用测试 |
| `vite.config.ts` 修改破坏 `bun dev` 代理，或 `.dist-input-digest` 泄入二进制 | 仅门控 `command === 'serve'`；摘要文件落盘 `packages/frontend/.dist-input-digest`（`dist/` 之外） | `packages/frontend/tests/dev-proxy.test.ts` + `rfc632-ci-parallel-and-acceleration.test.ts` |
| `isFrontendTestOnlyPath` 漏跑 E2E，或 `ci-timings` 将异常零产物静默跳过 | AST 守卫全仓 0 引用 + `ci-timings` `-z "$names"` 分支全量作业结论 fail-closed 核验 | `rfc629-ci-optimization-invariants.test.ts` + `rfc627-ci-change-classification.test.ts` + `rfc631-ci-batch-and-tiering.test.ts` + `rfc615-ci-calculation-admission.test.ts` |
| `AW_E2E_FAST_AUTH` / `AW_E2E_OS_CADENCE_MS` 误泄至生产构建 | 双重门控：编译期常量 `AW_E2E_BUILD` + 环境变量，生产构建常量为 `false` | `rfc632-ci-parallel-and-acceleration.test.ts` 测 `isE2eBuild=false` 恒返生产默认值 |
| E2E 拆分/精简安装破坏 `pr-full`、`os-core` 或既有测试锁 | `--filter '!@agent-workflow/frontend'` 仅用于无构建 E2E 作业保留 backend 传递依赖；`DISCOVERY_SPECS=()` 维持精确 2 条 `--list`；同步全部账本与测试锁（`packages/backend/tests/fixtures/execution-capability-coverage.ts`、`ci-e2e-shards` 19→23、`rfc319-ui-sweep-coverage`、`root-test-entrypoint`、`rfc624`） | 全套守卫单测 + `playwright test --list` + 托管全三平台 E2E |
| Track A5 提速导致 `root-test-entrypoint.test.ts:435-450` 历史耗时下限误红 | T10 刷新 `.github/backend-test-timings.json` 时按实测重新校准非零下限，保留防退化语义 | `root-test-entrypoint.test.ts` + 托管 `backend-full-nightly` |

---

## 9. 独立只读功能设计门记录

### Round 1（2026-11-28，`FAIL` — 6 P0 / 7 P1 / 7 P2）

由独立只读评审 subagent `9fff73db-d45c-4f9c-a94b-7fba4396e885` 逐项对照 HEAD 源码审计，全部 findings 已在本文修订版与 `proposal.md` / `plan.md` 中完整闭环：

- **P0-1**：`ci-timings.yml:80-82` 空产物分支改造为 fail-closed 作业结论核验（区分 `skip-docs-only` / `skip-frontend-test-only` / `exit 1`），消除死代码。
- **P0-2**：取消对 `$RUNNER_TEMP/aw-test-fixtures` 的 `actions/cache`，保持其 100% job-local（兼容 `rfc615-ci-calculation-admission.test.ts:363-390`），改为独立纯 JSON 自验签目录缓存 `AW_OP_SOURCE_CATALOG_CACHE_DIR`（`$RUNNER_TEMP/aw-op-source-catalogs`）接入 `actions/cache@v6`。
- **P0-3**：E2E 精简安装改为 `bun install --frozen-lockfile --filter '!@agent-workflow/frontend'`，保留 `@agent-workflow/backend` 满足 `pr-full` `epoch2-upgrade-start.ts` 与 `os-core` `e2e/fixtures/model.ts`（`ulid`）且零改动 `bun.lock`。
- **P0-4**：保持同步 `resolveCiClassification()` 不变，新增 `resolveCiClassificationAsync()` 并采用无漏页懒分页（`p1/20 → p1/100 去重 → p2/100`）。
- **P0-5**：将 `rfc359-w6-t26` / `rfc311-perf-guards` 批量写入迁入规范夹具层 `packages/backend/tests/helpers/model/`（`bulkSeedTasksWithReposFixture`），覆盖全部 7 张 Epoch-2 表并满足 `rfc395-fixture-direct-writes.test.ts`。
- **P0-6**：保留 `Rfc395FixtureGeneration.reset()` 急切语义并移除跨测试 `TRUNCATE ... CASCADE`；改用 RFC-624 既有 `initialSourceVersion` / `initialFixtureKey` 消除双建库。
- **P1-1～P1-7**：摘要标记移至 `packages/frontend/.dist-input-digest`、补全缓存输入与 `--e2e-only` 优先级；补全 `rfc319-ui-sweep-coverage.test.ts` 与 `visual-regression-nightly.yml` 路径；限定 `sourceManifestImplementationDigest(root)` 仅对 `repositoryRoot` memoize；仅重写已设 PG URL 环境变量；`postgresqlPlan` 改 `getPostgresqlPlan()` 并更新 `rfc395-r1-target-contract.test.ts`；`aw_tpl_e2_head_<digest>` 仅用于 `V3Harness.installHead()` 且惰性创建 `V3Harness` 参考库；全面登记 `ci-e2e-shards.test.ts`、`root-test-entrypoint.test.ts`、`rfc319-ci-topology.test.ts`、`rfc631-ci-batch-and-tiering.test.ts`、`rfc359-w5-*` 全部既有锁。
- **P2-1～P2-7**：修正 `gitRepository.ts`/`nodeIsolation.ts` 路径、对齐三件套 5 份拆分清单（移除 `ops-local-recovery` 歧义）、补全 LCOV 全部记录合并规则、明确 Shard 1 `75_000ms` 仅计入内部 LPT 负载数组、明确 `run-postgresql-gate.ts` 统一优先队列、保留 `rfc376-report` 快速双读校验、保留 `windows-platform.yml` 中 `rfc491` 锁定的 3 个 native helper。

### Round 2（2026-11-28，`FAIL` — 1 P0 / 4 P1 / 2 P2）

由独立只读评审 subagent `672f859c-916a-4090-93d8-7e3653a5f6b5` 逐项复核，全部 findings 已完成修订：

- **P0-1**：`visual-regression-nightly.yml` 为单作业内先 `vite build` 再跑 E2E，撤回对其使用 `--filter '!@agent-workflow/frontend'`（保持完整 `bun install --frozen-lockfile`，改以 Bun/Playwright/frontend-dist 缓存 + `--reuse-frontend-dist` + `--e2e-only` 提速），仅对无构建 E2E 作业（`ci-work.yml:&e2e-steps` 与 `e2e-cross-os-nightly.yml:&cross-os-e2e-steps`）应用 `--filter '!@agent-workflow/frontend'`。
- **P1-1**：将 `rfc631-migration-cache-and-pg-gate.test.ts` 纳入 T8（保存/清空 `AW_OP_SOURCE_CATALOG_CACHE_DIR` 并新增直接单测），并明确 `sourceManifest.ts` 遵循 `rfc546-module-singleton-exceptions.test.ts` 仅用 `const` 容器。
- **P1-2**：完整写明 `V3Harness.catalog()` 通过 `runtime.providerPool()` 查 `server_version_num` 仅在缓存未命中时惰性建 `databases[1]`，以及 `V3Harness.installHead()` 的 4 步精确重开顺序（含 `targetHead`、`targetRuntimeInput`、`AW_TEST_FIXTURE_CACHE_DIR` 模板协调与 `55006` 回退）。
- **P1-3**：将 `packages/frontend/.dist-input-digest` 加入 `.gitignore`、仅在 `AW_FRONTEND_DIST_KEY` 非空时写出，并在 `design.md §2.2` 明确将 `build-binary` 4 个子步骤合并为单步 bash 以维持后台 `$OPENCODE_PID`。
- **P1-4**：补齐 `daemonSession.ts:552,570` 接线（保持 `DAEMON_CADENCE.digitalEmployeeOs === 1_000`）；`run-backend-frontend-contract-tests.ts` 默认 `workers=1`、CI 传 `--workers=4` 并更新 `rfc631-ci-batch-and-tiering.test.ts:258-322`；`rfc629-ci-optimization-invariants.test.ts` 移出 `persistenceSchema.ts` 并将 `isFrontendTestOnlyPath` 加入 `BACKEND_NON_PATH_CALLEES`；`run-postgresql-gate.ts` 改用动态 `freeSlots` 借还池。
- **P2-1～P2-2**：修正第 7 表名为 `task_space_nodes` + `ordinal: 0` 去重；补充 `.github/scripts/ci-postgresql-service.sh` `--shm-size=512m`、仅改 `nodeIsolation.ts`、`skill-identity-migration.test.ts` 两处 `describeV2Providers`、混版本 V1/V2/V3 保持 `initialSourceVersion: undefined` 及 `axeSweptRoutes()` 正则匹配要求。

### Round 3（2026-11-28，`FAIL` — 1 P0 / 1 P1 / 2 P2）

由独立只读评审 subagent `d7aa4be6-1417-4f2b-a16a-35db2e2a167c` 确认全部 Round 2 findings 均已 `PASS` 并新检出 1 P0 / 1 P1 / 2 P2，现已全部修订完毕：

- **P0-1**：完整写明 `releaseUpgrade/build.ts` 集群级 PG 基线模板 `aw_tpl_rel_<version>_<digest>` 契约——`insertSeed` 支持可选 `contentHome: string | null` 与纯 ASCII 哨兵 `/__AW_RELEASE_TEMPLATE_HOME__`，`buildReleaseHome` 通过 `pg.create(templateName)` 克隆分配 `built.database`（job-local `AW_TEST_FIXTURE_CACHE_DIR` 协调、16× `55006` 重试与空库回退），模板命中后在单事务重写全部含 `<AW_HOME>` 的纯文本与 JSON 列为 `built.home`、调用 `materializeSeedContent(seed, built.home)` 物化磁盘文件、精确赋值 `built.contract`，并保持 `build.ts` `new Database(...)` 计数为 `5`（遵守 `rfc359-w5-t19f-test-engine-hardcoding.test.ts:97`）。
- **P1-1**：同步更新 `design/plan.md:665` 与 `STATE.md:4` 登记摘要，移除过时的 `单库 TRUNCATE` 与 `os-core 19 文件`，与修订后三件套（`V3Harness.installHead()` 模板、独立 `AW_OP_SOURCE_CATALOG_CACHE_DIR`、`os-core` 19→23）100% 一致。
- **P2-1**：修正 `V3Harness.installHead()` `55006` 回退顺序——保持旧 `databases[0]` 存活直至模板克隆成功后再释放，失败时直接重开空 `databases[0]` 现场跑 `installHistoryHead`。
- **P2-2**：修正 `design.md §0 (6)` 中 `sourceManifestImplementationDigest(root)` 归属至 `packages/backend/tests/helpers/rfc395SourceManifestFixture.ts`，并统一补全 `packages/backend/tests/fixtures/execution-capability-coverage.ts` 完整路径。

### Round 4（2026-11-28，`FAIL` — 1 P0 / 2 P1 / 2 P2）

由独立只读评审 subagent `16e8007f-315c-444f-8fda-5b92867412b6` 确认 Round 3 P1-1 / P2-1 / P2-2 及其余全部章节均已 `PASS`，仅对新增 `releaseUpgrade/build.ts` PG 模板契约检出 1 P0 / 2 P1 及 2 项笔误，现已全部修订完毕：

- **P0-1**：模板命中后改为先赋值 `built.contract`，再按 `built.contract.tables`（`disposition !== 'ARCHIVE_THEN_OMIT'`、存在 `providerTables.postgresql` 且列存活）过滤 `built.seeds` 中的 `<AW_HOME>` 目标，排除 4 个已删/归档的旧表列（`recent_repos.path`、`skill_sources.path`、`code_artifacts.repo_path`、`mcp_runtime_test_sessions.session_store_root`），彻底消除 `42P01`/`42703`。
- **P1-1**：同步扩展 `seed-ledger.ts:199-241` `buildSeedDatabase` 支持 `rowHome` 与 `contentHome: string | null`，并在 `loadPostgresqlBaseline` 中解耦可写 `workHome`、`rowHome` 与 `contentHome`，使基线阶段（`0000..0222`）同样安全写入哨兵且零触碰 `/`。
- **P1-2**：在 `rfc398Postgresql.ts` 新增 `pg.createFromTemplate(templateName)`（传 `TEMPLATE ${pgQuote(templateName)}` + 16× `55006`/`3D000` 重试），`buildReleaseHome` 对 Epoch-1 PG 跳过前置急切 `pg.create()`，模板库在 `pg.databases` 之外创建并排空，字段名改用真实的 `release.tag`（≤63 字节）并将 PG 集群身份纳入模板 key。
- **P2-1～P2-2**：修正 `proposal.md:3` `T1–T9 → T1–T10`，并在 `design.md` 与 `plan.md` T8 增补 `rfc629-ci-optimization-invariants.test.ts:484-486`（`OS_CORE_E2E_SPECS` 19→23）。

### Round 5（2026-11-28，`PASS` — 0 P0 / 0 P1 / 0 P2）

由独立只读评审 subagent `1a701e8d-d98e-4d7b-8515-11e7f52d31be` 逐项验证全部 5 个 Epoch-1 PG 版本（`v0.18.18`–`v0.19.2`）存活列集合与 Round 4 全部修订项，确认 **0 P0 / 0 P1 / 0 P2**，设计门正式通过，转入 T1–T8 全量实施。
