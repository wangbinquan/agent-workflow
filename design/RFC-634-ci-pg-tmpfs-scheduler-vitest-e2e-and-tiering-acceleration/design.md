# RFC-634 技术设计

## 0. 目标架构对齐（RFC-294 总纲）

本 RFC 属 CI 工具链、测试基础设施与构建/运行时性能工程，严格遵循 `design/RFC-294-backend-layered-target-architecture/` 分层边界：

- **生产源码触点（全部位于各自既定 `bootstrap/` / `platform/background/` / `modules/development-automation/application/` / `modules/event-center/infrastructure/` 层，零新增跨域耦合、零新增 `src/**`可变单例以严守`rfc546`28/28 & 9/9 上限、零触碰`routes/`/`services/`）\*\*：
  1. `packages/backend/src/bootstrap/persistenceSchema.ts:283-300`（`bootstrap/` 已排除在 `rfc546` 之外）：将剩余 3 处模块加载期同步编译 `logicalSchemaContract`、`schemaContract`、`sqlitePlan` 改为惰性缓存函数 `getLogicalSchemaContract()`、`getSchemaContract()`、`getSqlitePlan()`（与 RFC-632 `getPostgresqlPlan()` 同形，保持引用同一性，不导出任何 `set*/reset*`）；
  2. `packages/backend/src/platform/background/daemonCadence.ts`、`packages/backend/src/modules/event-center/infrastructure/eventStore.ts:37` 与 `packages/backend/src/modules/development-automation/application/playbookStepCoordinator.ts:1473,1490`：将既有纯函数 `effectiveObserverPollIntervalMs` 从 `event-center/infrastructure/eventStore.ts` 上移至平台基础层 `platform/background/daemonCadence.ts`（与 `effectiveDigitalEmployeeOsCadenceMs` 并列，供各模块 `application/` 合规导入，`eventStore.ts` 保留 `export { effectiveObserverPollIntervalMs }` 向后兼容并同步更新 `docs/env-flags.md:146`），再在 `playbookStepCoordinator.ts` 中对审批轮询间隔调用 `effectiveObserverPollIntervalMs(selected.pollIntervalMs)`（生产构建编译期常量折叠为原值 `30_000ms`，零生产行为变化）；
  3. `packages/backend/tsconfig.promises.json`：改为直接 `extends: "../../tsconfig.base.json"` 并显式设 `"incremental": false`（保持 `packages/backend/tsconfig.json` 100% 原样不变，不引入 `composite: true`）。
- **零偏离项**：不新增 facade、不绕过 TaskEngine / ExecutionKernel、不改动 `architecture/guard-manifest.json`、`.github/workflows/release.yml` 或并发会话的 `design/RFC-633-*`。

---

## 1. Track A1–A3：后端调度器修复、冷启动瘦身、批跑池三期与 Core 慢测治理

### 1.1 修复 `scripts/ci/run-backend-shard.ts` Shard 2 确定性 `+104s` 尾部空转

1. **原缺陷（`scripts/ci/run-backend-shard.ts:469-502`）**：
   - `buildShardExecutionUnits` 先将 `isolated` 均分为 `workers` 个独立 LPT 桶（忽略 `sharedReadOnly` 163.0s 与 `sharedSqliteMigration` 12.9s 权重），导致 Shard 2 产生 `[iso0(217.7s), iso1(217.7s), iso2(217.7s), ro(163.0s), mig(12.9s)]`。3 个 worker 先同时跑完 3 个 `iso` 桶，最后仅 1 个 worker 跑 `ro(163.0s)`，另 2 个空转 150–163s（总墙钟 380.7s vs 理想 276.3s）。
2. **修复算法（车道预置负载 LPT，保持 `workers === 1` 顺序契约）**：
   - 当 `workers === 1` 时保持原有确定性顺序：先全部非空共享单元（`sharedReadOnly` → `sharedSqliteMigration` → `sharedSqliteInMemory`），后单个 `isolated` 单元（100% 满足 `rfc631-ci-batch-and-tiering.test.ts:183-186`）。
   - 当 `workers > 1` 时：
     - 先收集全部非空共享单元 `sharedUnits`（含 `sharedReadOnly`、`sharedSqliteMigration` 以及分块后的 `sharedSqliteInMemory` 单元），按预估权重降序排列。
     - 初始化 `laneCount = Math.min(workers, Math.max(1, sharedUnits.length + isolated.length))` 条虚拟 worker 车道负载 `laneLoads = new Array(laneCount).fill(0)`。
     - 对每个共享单元，贪心分配至当前 `laneLoads` 最小的车道 `lane` 并累加 `laneLoads[lane] += unit.estimatedMs`。
     - 对全部 `isolated` 文件（按权重降序），贪心分配至当前 `laneLoads` 最小的车道 `lane` 并加入 `isolatedBuckets[lane]`，累加 `laneLoads[lane] += fileWeight`。
     - 仅保留非空 `isolatedBuckets[lane]` 作为独立 `isolated` 执行单元，与 `sharedUnits` 合并后按预估权重降序（仅 `workers > 1` 时排序）交给 `workers` 个并发槽位拉取。
   - **效果验证**：Shard 2（`K=3`）预置 `lane0 = 163.0s (ro)`、`lane1 = 12.9s (mig)`、`lane2 = 0s`，随后 `isolated`（653.1s）填补成 `iso0 ≈ 113s`、`iso1 ≈ 263s`、`iso2 ≈ 276s`；并发调度下三车道均为 `~276s`，峰值从 **`380.7s → 276.3s`（−104.4s）**！

### 1.2 `scripts/ci/refresh-backend-timings.ts` 可选 `--merge-base` 尖峰阻尼平滑

- 保持无 `--merge-base` 时 100% 精确透传当次实测值（零破坏既有单测 `ci-backend-timing-refresh.test.ts`）。
- 新增可选 CLI 标志 `--merge-base <existingTimingsPath>`（加载存在且合法的基准计时文件；缺失则按首次采集处理）：
  - 若 `!(file in prev)` 或 `prev <= 0` 或 `measured <= 0`：直接采用 `measured`（不阻尼 `0ms` 与首次实测）；
  - 否则（`prev > 0 && measured > 0`）：
    - 若单次向上尖峰超过 `3×` 且 `measured > 5_000ms`（典型 CI 瞬时抖动，如 `intent-privileged-node-capability.test.ts` 1.8s→30.4s）：`effective = Math.round(prev * 2)`，否则 `effective = measured`；
    - 阻尼输出 `Math.round(prev * 0.35 + effective * 0.65)`；
  - 当次消失文件直接删除。
- `.github/workflows/ci-timings.yml` 在 `core-ci`、`core-only-ci` 与 `full-nightly` 中均以 **`if grep -q -- '--merge-base' scripts/ci/refresh-backend-timings.ts; then ... else ... fi`** 守卫传递 `--merge-base`（同 `refresh-e2e-timings.ts` L222 兼容模式，确保合并初期完成的旧 SHA run 零报错）。T10 首次刷新 RFC-634 新基线时使用无 `--merge-base` 的干净实测值直接落库，后续日常运行启用 `--merge-base` 抑制尖峰。

### 1.3 解耦 `eachProvider.ts:2` 与懒加载 `persistenceSchema.ts:283-285`

1. **`packages/backend/tests/helpers/taskLifecycleEffectDrain.ts`（新增零依赖叶模块）**：
   - 仅持有 `const drains = new WeakMap<object, () => Promise<void>>()` 与导出 `registerTaskLifecycleEffectDrain(db, fn)`、`drainTaskLifecycleTestEffects(db)`（与 `providerFixtureCleanup.ts:1-20` 同形，零生产源码值级导入）。
   - `packages/backend/tests/helpers/taskLifecycleCommittedEvents.ts` 改为调用 `registerTaskLifecycleEffectDrain` 并 `export { drainTaskLifecycleTestEffects } from './taskLifecycleEffectDrain'`（100% 向后兼容）。
   - `packages/backend/tests/helpers/eachProvider.ts:2` 改为 `import { drainTaskLifecycleTestEffects } from './taskLifecycleEffectDrain'`，将 `eachProvider.ts` 传递模块图从 **439 砍至 ~112 模块**，彻底移除 1,161 个隔离文件对 `src/ws/broadcaster.ts` 等 327 模块的冷导入。
2. **`packages/backend/src/bootstrap/persistenceSchema.ts:283-300`**：
   - 将 `logicalSchemaContract` → `getLogicalSchemaContract()`、`schemaContract` → `getSchemaContract()`、`sqlitePlan` → `getSqlitePlan()`，各自用模块私有 `let` 缓存惰性初始化并保持引用同一性（与 `getPostgresqlPlan()` 一致，`bootstrap/` 不受 `rfc546` 限制，亦不导出 `set*/reset*`）。
   - 机械更新全部 91 处值调用点与全部 5 处字符串字面量合同测试：
     - `packages/backend/tests/rfc395-a3-embedded-history.test.ts:182`
     - `packages/backend/tests/rfc346-system-operations-cli.test.ts:65`
     - `packages/backend/tests/rfc370-doctor-diagnostic-family.test.ts:396,403`
     - `packages/backend/tests/rfc474-entry-adapter-bootstrap-assembly.test.ts:351`
     - `packages/backend/tests/rfc524-system-operations-development-automation-required-selections-boundary.test.ts:450,458`

### 1.4 批跑池三期（`SQLITE_INMEMORY_BATCH_POOL_FILES`）、`census.ts` 补录、Nightly 纯批跑与 Core `K=4`

1. **`SQLITE_INMEMORY_BATCH_POOL_FILES`（`scripts/ci/backend-shared-pool.ts`）**：
   - 收录经静态传递闭包校验严格洁净的纯内存 SQLite 核心单测（解耦 `eachProvider.ts:2` 后约 165 份 `describeEachProvider` + 18 份 `bun:sqlite`/`createTestDb`；另有 ~101 份无 DB 纯单测补入 `SHARED_BATCH_POOL_FILES`）。
   - **严格环境门控（防默认双引擎与 PG 泄漏）**：`SQLITE_INMEMORY_BATCH_POOL_FILES` **仅**在满足 **`tier === 'core' && !hasPostgresqlUrl && baseEnv.AW_TEST_PROVIDERS?.trim() === 'sqlite'`** 时以非 `--isolate` 分块（每块目标 ~40 份文件，生成多个独立执行单元供 4 worker 并发拉取）运行；任何未显式设为 `AW_TEST_PROVIDERS=sqlite`、存在 PG URL 或 `tier === 'all'` 的场景下，这些文件一律走 `--isolate`！
   - **AST 传递闭包守卫（`packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts`）**：
     - 参照 `SQLITE_MIGRATION_BATCH_POOL_FILES` 守卫（L2047-2384），对 `SQLITE_INMEMORY_BATCH_POOL_FILES` 定义精确审计支持集 `{eachProvider.ts, testDatabase.ts, testFixtureCache.ts, providerFixtureCleanup.ts, taskLifecycleEffectDrain.ts, db/client.ts, logger.ts, persistenceHead.ts, persistenceSchema.ts, sqliteWriteRetry.ts, postgresqlSerializationRetry.ts}`，静态禁止传递命中 `MUTABLE_SINGLETON_FILES`、测试侧 FS 写操作、`process.env`/`process.chdir`/`globalThis` 写操作、`spyOn`/`mock.module`/`setSystemTime`/`setDefaultTimeout`、`child_process`/`http`/`net`/`Bun.spawn`/`Bun.serve`/`fetch`、以及 `describeEachProvider` 的显式 `providers` 覆写选项（防止绕过 `AW_TEST_PROVIDERS=sqlite` 跑 PG），并断言 3 个批跑池严格两两不相交，附正负夹具单测。
2. **`SHARED_CORPUS_CLUSTER_FILES` 补录**：
   - 将 `rfc629-ci-optimization-invariants.test.ts` 与全部通过 `analyzeSharedBatchPurity` 的 `DIRECT-CLEAN` `census.ts` 守卫（~15 份）补入 `SHARED_BATCH_POOL_FILES` 与 `SHARED_CORPUS_CLUSTER_FILES`。
3. **Nightly（`tier === 'all'` + `--coverage`）启用纯单测共享批跑（`scripts/ci/run-backend-shard.ts:456-457`）**：
   - 对 `SHARED_BATCH_POOL_FILES`（零 DB）与 `SQLITE_MIGRATION_BATCH_POOL_FILES`（AST 禁 PG）在 **`tier === 'core' || tier === 'all'`**（含 `coverage: true`）均启用共享批跑；`SQLITE_INMEMORY_BATCH_POOL_FILES` 严格限于 §1.4.1 的纯 SQLite `core` 条件。
   - `runBackendShard` 已为每单元分配独立 `coverageDir` 并经 `mergeLcovReports` 确定性合并（L591-676）；同步更新 `rfc631-ci-batch-and-tiering.test.ts:62-67,216-250` 与 `rfc632-ci-parallel-and-acceleration.test.ts:303`。
4. **纯 SQLite `test-backend` 升级 `--workers=4`**：
   - `.github/workflows/ci-work.yml:242` `test-backend`（`AW_TEST_PROVIDERS: sqlite`，无 PG 容器）由 `--workers=3` 升级至 `--workers=4`（继续自动带 `--timeout=15000`）；同步更新 `root-test-entrypoint.test.ts:402-404`。`test-backend-migration` 与 `backend-full-nightly` 维持 `--workers=3`。
5. **Core Top 慢测外科手术（零断言删减）**：
   - `single-nonroot-member-workspace.test.ts` & `helpers/singleMemberWorkspaceFixture.ts`：不再修改全局 `process.env.AGENT_WORKFLOW_HOME`（显式传 `home`）、对同一 shape 下的只读查询用例复用 1 个已启动完成的只读任务工作区、写操作用例走限槽并发；
   - `rfc099-acl-endpoints-matrix.test.ts`：将 3 个 `describeEachProviderHttpApplication` 块合并为 1 个（省去 2 轮 PG 建/删库），并将同资源类的纯只读 404/列表/可见性矩阵用例合并进更少的 `test()` 块减少 79× `scope.open()`（**绝不**跨 `test()` 复用已由 `afterEach` 销毁的 `scope.open()` 实例）；
   - `tasks.test.ts`：用缓存模板 git 仓库 `cpSync` 替代 `beforeEach` 5×29×2 = 290 次 `git` 子进程；
   - `architecture/rfc376-report.test.ts`：二次 `readReportSource` 先比对原始 git blob 字节/SHA-256，一致时跳过二次解析 2,500 份 AST；
   - `clarify-review-combination-scenarios.test.ts`：经每任务独立 `env` 传入 `SCENARIO_PLAN_FILE`/`STATE_DIR` 替代 `process.env` 写，启限槽 `test.concurrent`；
   - `cli.test.ts`：4 个真实 daemon spawn 用例改用每例独立 `tmp` 并 `test.concurrent`；
   - `rfc396-mr-bridge.test.ts` & `rfc321-cached-repo-refresh-credential.test.ts` & `rfc363-task-workspace-process-recovery.test.ts`：模板 git 仓库 `cpSync`、收敛正常路径诊断刷屏与 `200ms→50ms` 轮询；
   - `rfc254-stub-differential.test.ts` & `rfc319-stop-not-graceful.test.ts`：独立模式/无效参数 spawn 改为 `test.concurrent` / `Promise.all`；
   - `rfc454-services-one-hop-facade-sweep.test.ts` & `rfc305-architecture-lock.test.ts`：复用 `census.ts` `backendUnits(ROOT)` 与子串预筛后再 `ts.createSourceFile`。

---

## 2. Track A4–A5：临时 CI PG 内存引擎、迁移专用模板、双缓存键隔离与 PG 门 P0 并发

### 2.1 `.github/scripts/ci-postgresql-service.sh` 调优

- 保持 CLI 签名 `start <dbName> | stop`、镜像 `postgres:17`、端口 `5432`、`template0`（`datlocprovider='c'`）、`work_mem`（4MB）与 `autovacuum`（on）100% 不变（完全满足 `rfc359-w8-ci-dual-engine-wiring.test.ts` 与 `rfc398-postgresql-provisioning.test.ts:223-230`）。
- 改动：
  1. 若 `/etc/docker/daemon.json` 已将 `https://mirror.gcr.io` 置于首位，跳过 `sudo systemctl restart docker`（仅在未配置时写入并重启）；
  2. `docker run` 新增 **`--tmpfs /var/lib/postgresql/data:rw,noexec,nosuid,size=4g`** 与 **`postgres -c max_connections=300 -c shared_buffers=256MB -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c wal_level=minimal -c max_wal_senders=0 -c checkpoint_timeout=15min -c max_wal_size=512MB`**（`max_wal_size=512MB` 远小于 `4g` tmpfs 空间，内存 checkpoint 极快且彻底规避 `ENOSPC`！）；
  3. `--health-interval 1s --health-timeout 2s --health-retries 60` 且等待循环改 `sleep 0.25`。

### 2.2 独立双缓存键隔离（保留 `op-source-catalogs-v2` + 新增 `AW_V3_HISTORY_CATALOG_CACHE_DIR`）

1. **保留 `test-backend-postgresql` 的 `op-source-catalogs` 缓存（升级为 `v2` 键）**：
   - `test-backend-postgresql` 的 `release-upgrade-matrix-56-v0_19_3-postgresql.test.ts` 通过 `releaseUpgrade/upgrade.ts:54-67` 实际读写 `AW_OP_SOURCE_CATALOG_CACHE_DIR`。
   - 全部 3 个 PG 作业（`test-backend-postgresql`、`test-backend-migration`、`backend-full-nightly`）继续缓存 `$RUNNER_TEMP/aw-op-source-catalogs`（键升级为 `op-source-catalogs-v2-...` 避开历史混合缓存）。
2. **拆分独立目录与缓存键 `AW_V3_HISTORY_CATALOG_CACHE_DIR`（仅挂 `migration` / `nightly`，严格专供 `V3Harness.catalog()`）**：
   - 新增环境变量 `AW_V3_HISTORY_CATALOG_CACHE_DIR`（登记于 `docs/env-flags.md`，绝对路径校验，未设时回退 `AW_OP_SOURCE_CATALOG_CACHE_DIR` / `AW_TEST_FIXTURE_CACHE_DIR`）。
   - **严格防分片竞态污染**：跨 run 的 `AW_V3_HISTORY_CATALOG_CACHE_DIR` **仅**由 `V3Harness.catalog()`（`rfc395V3Harness.ts:390-460`，规范 `head.postgresql` + `EPOCH2_META_TABLES`）读写，且仅在真实写入目录文件时 `mkdirSync(..., { recursive: true })`；**绝不**让 `R2Harness.catalog()`（`HISTORY_META_TABLES` 小型合成 schema）或 `epoch2HostedSuccessor.ts`（`rfc370_successor_probe`）写入该跨 run 缓存目录，避免非 V3 分片抢先保存不含主 V3 head 的不可变缓存！
   - `R2Harness.catalog()`（`rfc395R2Harness.ts:131-149`）与 `epoch2HostedSuccessor.ts:33` 改为读写 **job-local** `AW_TEST_FIXTURE_CACHE_DIR` 下的 `r2-history-catalogs/`（实现单分片内跨文件复用，零跨 run 污染风险）。
   - 仅在 `ci-work.yml:test-backend-migration` 与 `backend-full-nightly.yml` 中增加独立 `actions/cache@v6` 步骤：
     `path: ${{ runner.temp }}/aw-v3-history-catalogs`，`key: v3-history-catalogs-v1-${{ runner.os }}-pg17-${{ hashFiles(...) }}`（**不**提前 `mkdir -p` 空目录！非 V3 分片从不创建该目录，`actions/cache@v6` 自动跳过保存）。
   - 严守 `rfc615-ci-calculation-admission.test.ts:372-399`：`$RUNNER_TEMP/aw-test-fixtures`（`AW_TEST_FIXTURE_CACHE_DIR`）继续严格 job-local。
3. **修复 5 处急切 `persistencePostgresqlCatalogs()` 调用**：
   - `packages/backend/tests/helpers/releaseUpgrade/rfc626.ts:400` 改为 `catalogArtifacts: () => persistencePostgresqlCatalogs()`，并补齐 SQLite 缓存 `sourceManifest: () => prepareRfc395SourceManifest({ provider: 'sqlite' })`；
   - 同步改为惰性 thunk：`rfc395-production-source-manifest.test.ts:52`、`rfc395-restore-epoch-routing.test.ts:110,191`、`rfc398-wal-sidecar-open.test.ts:122`、`upgrade-rolling.test.ts:675`。

### 2.3 专用转换目标集群模板、V2 Opt-In `agent_workflow` `TRUNCATE`、迁移热点与 PG 门 P0 并发

1. **专用转换目标模板 `ensureV3ConversionTargetClusterTemplate` & `V3Harness.installTargetFromTemplate(request)`**：
   - **严禁复用 `ensureV3HeadClusterTemplate`**（`installHistoryHead` 含即时 `:fk:` 约束、install-only 种子与 `'active'` `generations` 行，与 `installConversionHead` 语义不兼容）。
   - 在 `packages/backend/tests/helpers/rfc395V3Harness.ts` 新增专用集群模板 **`aw_tpl_e2_conv_<digest>`**（`ensureV3ConversionTargetClusterTemplate`）：以 `request.head.postgresql.digest` + `digestSchemaContract(request.metaTables)` 为模板摘要，在模板库内调用 **`installConversionHead(postgresqlHistorySession(connection), { version: request.head, metaTables: request.metaTables, generationId: '__template__', now: () => 0 })`**（**零 install-only 种子、全部 `:fk:` 延迟未装、零 `generations` 行、`agent_workflow_meta.first_write` 为 `('__template__', NULL)`**），与 `ensureV3HeadClusterTemplate` 共用相同的锁、16× `55006` 退避重试与“先克隆成功再丢弃旧空库 `databases[0]`”机制。
   - **`V3Harness.installTargetFromTemplate(request)` 精确回退与安装契约**：
     - 满足以下任一条件时**直接委派原 `installConversionTarget(h.target, request)`**（不走模板）：
       1. SQLite 引擎；
       2. **`request.initialize !== undefined`**（严守 `installConversionTarget` 将 DDL 与 `request.initialize(tx)` 置于同一原子事务的回滚契约，确保 `rfc395-v3-target-finalize.test.ts:98-125` 异常回滚断言 100% 成立）；
       3. `request.head !== h.head` 或 `request.metaTables` 非规范 `EPOCH2_META_TABLES`（保护 `rfc626-target-fixtures.test.ts:93`、`rfc395-v3-target-finalize.test.ts:134,232`、`rfc395-v3-target-load.test.ts:186` 等合成 head 测试）；
       4. `sourceUrl` 或 `AW_TEST_FIXTURE_CACHE_DIR` 未设置，或模板克隆返回 `null`。
     - 其余规范 PG 路径下：先调用 `verifyHistoryVersion(request.head)`，克隆 `aw_tpl_e2_conv_<digest>` 替换 `h.target`/`databases[0]` 再关闭/删除旧空库，随后在单事务内执行：
       1. `UPDATE "agent_workflow_meta"."first_write" SET generation_id = $1 WHERE generation_id = '__template__'`（保持 `first_live_write_at` 为 **`NULL`**，与 `markers.ts:29-37` 逐字节一致）；
       2. `UPDATE "agent_workflow_meta"."schema_history" SET applied_at = $1`（写入 `request.now`）；
          返回与 `installConversionTarget` 精确一致的 `{ deferred }`（按 `apply.ts:248-255` 由 `request.head.postgresql.head` 提取延迟 `:fk:` 列表）。
   - **修复 `rfc395Q3SwitchHarness.ts:46` 静态快照陷阱**：将 `const connection = { ...h.target, async close() {} }` 改为动态转发对象（`get provider() { return h.target.provider; }`、`execute: (...args) => h.target.execute(...args)`、`transaction: (...args) => h.target.transaction(...args)`、`async close() {}`），确保 `f.deps.target.create(request)` 切换 `h.target` 后，`connection`、L78 `targetEvidence`、L104 `createTargetGenerationHandle`、L135 `createMigrationMetaStore`、L157 `open`、L203 `rows`、L208 `generations` 全程自动指向新克隆库！
   - 接入 `rfc395Q3SwitchHarness.ts:128-155` 与 V3 规范目标用例（`rfc395-v3-validation`、`rfc395-v3-sink`、`rfc395-v3-target-load:97`、`rfc395-v3-meta-store`、`rfc395-v3-receipt-export`、`rfc395-v3-trace`、`rfc395-v3-target-finalize:35`、`rfc626-sink-load-rejection`；保留 `rfc395-v3-postgresql-target-preflight` 与含 `initialize`/合成 head 的 `rfc395-v3-target-finalize:107,118,134,232`、`rfc395-v3-target-load:186`、`rfc626-target-fixtures:93` 直跑真 `installConversionTarget`）；新增等价测试断言模板安装结果与空库真 `installConversionTarget` 的全部表、索引、约束、延迟 FK 列表、`first_write`、`schema_history` 与 `generations` 逐项相等！
   - 同步补齐剩余单版本 V1/V2/V3 套件的 `{ initialSourceVersion: ... }`（`rfc395-v3-source-access.test.ts:509,738` `'pre-seq'`、`rfc395-v3-hosted-job.test.ts`、`rfc395-v1-source-evidence.test.ts`、`rfc395-v1-source-readers.test.ts`、`rfc626-source-readers-upgrade.test.ts`、`rfc626-sink-load-rejection.test.ts` 等）。
2. **Opt-In `resetStrategy: 'truncate'`（`packages/backend/tests/helpers/rfc395FixtureGeneration.ts`）**：
   - 新增可选配置 `resetStrategy?: 'clone' | 'truncate'`（默认严格为 `'clone'`，确保 `rfc395-ci-fixture-lifecycle.test.ts` 全套测试 100% 原样通过）。
   - 在 `resetStrategy: 'truncate'` 下：
     - **`closeCurrent()` 生命周期**：清洁退出时**保留 `this.physical`**（仅取消活跃查询并回收/排空池连接，不 `DROP DATABASE`；仅在发生异常、取消、版本键不匹配或 `afterAll` 调用 `close()` 时才真正释放/删除 `this.physical`）；
     - **完整初始快照采集（同时覆盖冷装与首次集群模板快克隆）**：无论 Test 1 经冷装 `installSnapshot` 还是经共享集群模板快克隆（`initialTemplate = { key, prepared: true }`），在首次交给用例前采集一次确定性基线快照：
       1. 跨 `('agent_workflow', 'agent_workflow_meta', 'public')` 三个 schema 的完整结构指纹（基于 `pg_namespace` + `pg_class` + `pg_attribute` + `pg_constraint` + `pg_index`，捕获表/列/类型/约束/索引及 `public` 新建表的任何 DDL 变动）；
       2. `agent_workflow` 全部业务表列表并核验初始行数为 0；
       3. `agent_workflow_meta` 全部元数据表的确定性行内容哈希。
     - **后续 `reset(key)` 快速重置与状态迁移**：当 `key === this.installedKey` 且 `this.physical` 健康存活时，重算上述完整 DDL 结构指纹与 `agent_workflow_meta` 行哈希；若与初始快照逐字节一致且无非空种子表，则在单语句 `TRUNCATE TABLE "agent_workflow"."t1", ... RESTART IDENTITY CASCADE`（套 `retryOnPostgresqlSerializationFailure`）快速清零业务表，并将状态置为 **`this.initialTemplate = { key, prepared: true }; this.installed = false`**（使下一例的 `h.install(key, ...)` 复用当前已重置库而不再重装）；一旦检测到异常、任何列/约束/索引/`public` DDL 变动、元数据变化或非空初始表，立刻自动丢弃并回退全量 `'clone'`（fail-closed 零跨测污染）。
   - 接入 DDL-clean 高频 V2 套件：`skill-identity-migration.test.ts`、`rfc395-v2-run-identity.test.ts`、`rfc395-v2-run-checkpoints.test.ts`、`rfc626-run-row-tolerance.test.ts`（同时严守 `rfc359-w5-t19f` `new Database` 精确计数！）。
3. **`rfc398-rfc349-finalize.test.ts` 模板与只读 Oracle 重构 + 4 份 `rfc398-start-auto-upgrade*.test.ts` 并发**：
   - `rfc398-rfc349-finalize.test.ts`（56 次串行 PG dump 恢复 → 8 次恢复 + 32 次模板克隆）：在 `beforeAll` 对 4 个不可变 `before` dump 各建 1 个集群模板库并在每测克隆，对 4 个只读 `after` dump 各恢复 1 次供 `assertEquivalent` 复用。
   - 4 份 `rfc398-start-auto-upgrade*.test.ts`（`barriers`、主文件、`takeover`、`signals`）各自独立 temp `home` 改为 `test.concurrent`；`rfc398-doctor-epoch1.test.ts` 因写 `process.env.RFC398_URL`（L82,101）保持顺序不并发。
4. **PG 门 P0 `current-before` / `current-after` 多文件并发（`scripts/ci/rfc359-p0-mutations-core.ts:833-1054`）**：
   - 在 `createP0MutationCoordinator` 中，仅当 `!phase.mutation && phase.failures.length === 0` 且 `uniqueFiles(phase.passes).length > 1`（真实 `currentCases` 为 14 文件 26 用例；`syntheticPhases` 为 0 文件保持 1:1 不拆分）时：
     - 将 `phase.passes` 按文件切分为最多 `4` 个均衡子批（同文件所有用例落在同一子批），每子批写独立临时日志文件（`${provider}-${phase.id}.part-${idx}.log`）；
     - 复用共享 `concurrency` 槽位池并行调度各子批（全部接收 `baseEnv` 即 `rfc357`，绝不借用 `slotEnv`）；
     - 每子批独立执行 `validatePhaseLog(subRaw, subExitCode, subPhase, provider)`（严格满足 `summaryCount` `matches.length === 1`）；
     - 全部子批完成后方解除 provider 的 `current-before` 屏障进入 mutations（或完成 `current-after`），按子批顺序确定性合并写入 `${provider}-${phase.id}.log`（清理临时分片日志）并归并为单一 `PhaseRunResult` 写入 `resultsGrid[providerIndex][phaseIndex]`（`expectedPasses`/`actualPasses` 排序并集、`summary` 逐项求和、`logSha256` 对最终合并落盘日志计算），`results.json` 结构 100% 不变。

---

## 3. Track A6–A7：前端 Vitest 4-Project 双层并发与 `visual-regression-nightly` 4-Worker 并行

### 3.1 前端 Vitest 4-Project 架构（`packages/frontend/vitest.config.ts` & `packages/frontend/tests/setup.ts`）

1. **4 个严格互斥且完备的 Vitest projects（覆盖全部 909 文件，零遗漏、零重复）**：
   - **`source-guards`**（`environment: 'node'`, `pool: 'threads'`, `isolate: false`）：原 302 份减去 `tests/e2e-harness.test.ts` + 迁入 9 份严格纯 Node `.test.ts`（`draft-db-shared-facade`, `edit-scope`, `node-history-split`, `rfc270-draft-author-forbidden`, `rfc354-frame-breadcrumb`, `tab-callsite-contract`, `webhook-draft-history`, `workflow-editor-draft`, `workflow-editor-history`）= **310 文件**。
   - **`node-isolated`**（`environment: 'node'`, `pool: 'forks'`, `isolate: true`）：`['tests/e2e-harness.test.ts']`（修改 `process.env.TMPDIR` 并 spawn 子进程，独立进程隔离）。
   - **`dom-isolated`**（`environment: 'happy-dom'`, `pool: 'threads'`, `isolate: true`）：显式清单（~155–165 文件），收录全部使用 `vi.mock` / `vi.hoisted` / `vi.doMock` / `vi.unmock` / `vi.resetModules` / `vi.stubGlobal` / `vi.stubEnv` / `Object.defineProperty` 改全局或原型 / 任意 `Element|HTMLElement|SVGElement|Node|Window.prototype` 改写 / 直接赋值 `globalThis.*`、`window.*`、`URL.createObjectURL` / `setGatewayReloadForTest` / `document.body.style.overflow=` / `beforeAll`（含 `test-harness-isolation.test.ts`）以及引用 `canvasClipboard.ts` / `usePresence.ts` / `useWebSocket.ts` 模块单例的 DOM 测试。
   - **`dom-shared`**（`environment: 'happy-dom'`, `pool: 'threads'`, `isolate: false`）：除上述 3 组外全部其余 DOM 测试（~435–446 文件）；`src/i18n`（1.3 MB）与 React/RTL/happy-dom 每 worker 线程仅初始化 1 次。
2. **`packages/frontend/tests/setup.ts` 跨文件洁净复位**：
   - 在 `afterEach` 补齐 `vi.restoreAllMocks()`、`resetDeploymentModeForTest()`、`setInboxOpen(false)`，确保 `dom-shared` 下零 spy 与全局 store 串扰（`test-harness-isolation.test.ts` 留在 `dom-isolated` 中，语义 100% 不变）。
3. **AST 隔离守卫与合同同步**：
   - 在 `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts` 新增前端 Vitest 守卫：
     - 校验 `source-guards` 零 DOM/React/i18n/`vi.mock`/`process.env` 写；
     - 校验 `dom-shared` 零 `vi.mock`/`vi.hoisted`/`vi.doMock`/`vi.unmock`/`vi.resetModules`/`vi.stubGlobal`/`vi.stubEnv`/`Object.defineProperty`（全局或原型）/ `Element|HTMLElement|SVGElement|Node|Window.prototype` 赋值 / 直接 `globalThis.*`、`window.*`、`URL.createObjectURL` 赋值 / `beforeAll` / `setGatewayReloadForTest` / `canvasClipboard`/`usePresence`/`useWebSocket` 单例引用；
     - 校验 4 个 project 对全仓前端测试文件构成严格互斥完备划分。
   - 同步更新 `packages/backend/tests/rfc624-test-execution-contracts.test.ts:136-181`。
4. **分片收拢 3→2**：
   - `ci-work.yml:test-frontend` 与 `e2e-cross-os-nightly.yml:test-frontend-windows` 均由 `[1, 2, 3]` / `--shard=N/3` 收拢为 `[1, 2]` / `--shard=N/2`；同步更新 `root-test-entrypoint.test.ts`、`rfc615-ci-calculation-admission.test.ts`、`packages/backend/tests/rfc349-functional-evidence.test.ts:84` 与 `packages/backend/tests/helpers/rfc349PostgresqlHostedEvidence.ts:483`。

### 3.2 `visual-regression-nightly` 4-Worker 并行（`e2e/visual-regression.spec.ts` & `e2e/rfc250-visual-states.spec.ts`）

- 严格遵守 `packages/frontend/tests/e2e-visual-infrastructure.test.ts:53,55,62,103` 与 `packages/backend/tests/test-suite-policy.test.ts:142,147` 全部源码锁：保留 `const test = base.extend<...>(...)`、2 空格缩进 `  test(` 精确计数（50 与 9）、`async function waitForStableAuthenticatedShell(page: Page)` 精确签名、`COMPONENT_SNAPSHOT_OPTS` 出现次数 10、每文件精确 1 处 `test.skip(!RUN_VISUAL_REGRESSION, ...)`。
- **`e2e/visual-regression.spec.ts`**：
  - 启用 `test.describe.configure({ mode: 'parallel' })`；
  - 定义 worker-scoped `cleanLightDaemon`（**入口先判断 `if (!RUN_VISUAL_REGRESSION) { await use(null); return; }` 避免非视觉运行误启 daemon**，启动后预设 `theme: 'light'`，**仅**用于经逐条静态核验零 DB/后端写操作的纯只读 `clean + light` 场景；明确排除任何调用 `seedTerminalTask()`、`seedResources()`、`setStableNetworkPort()`、`PUT/POST/PATCH` 后端写或 `dark` 主题的场景，那些场景一律走 test-scoped `isolatedDaemon`）。
- **`e2e/rfc250-visual-states.spec.ts`**：
  - `mode: 'serial'` → `mode: 'parallel'`；将模块级 `let daemon` / `let ownedTempDirs` 替换为 test-scoped fixture（按 `testInfo.title.includes('Clarify local-only')` 注入 `stubMode: 'clarify'`），9 场景在 4 worker 上并发且彼此完全隔离。

---

## 4. Track A8–A10：`build-binary` 验真精简安装、E2E Top 10、`lint`、`windows-platform` 与 `docs-fast-gate`

### 4.1 `build-binary*` 验真后精简安装（`ci-work.yml` & `e2e-cross-os-nightly.yml`）

- 将 `Cache compiled frontend dist`（`id: frontend-dist-cache`）移至 `Cache bun package downloads` 之前。
- 紧随其后新增轻量校验步骤 `id: frontend-dist-valid`（显式声明 **`shell: bash`** 以兼容 Windows runner，与 `scripts/build-binary.ts:198-225` `canReuseFrontendDist` 逻辑逐条一致）：仅当 `steps.frontend-dist-cache.outputs.cache-hit == 'true'`、`-f packages/frontend/dist/index.html`、`-f packages/frontend/.dist-input-digest` 且经 `tr -d '[:space:]'` 去除 `\r\n`/空白后的 `.dist-input-digest` 与 `AW_FRONTEND_DIST_KEY` 精确相等时输出 `usable=true`，否则 `usable=false`。
- `steps.frontend-dist-valid.outputs.usable == 'true'` 时：Linux/macOS 走 `bun-e2e` 缓存键、三平台执行 `bun install --frozen-lockfile --filter '!@agent-workflow/frontend'`；`usable != 'true'` 时（缓存未命中或任何残缺/摘要不一致）自动回退全量 `bun` 缓存与 `bun install --frozen-lockfile`。
- 同步更新 `root-test-entrypoint.test.ts` 对 `&build-binary-steps` 的步骤断言。

### 4.2 E2E Top 10 压缩与按需 E2E 节拍门控

1. **按需 E2E 节拍加速 + 审批轮询合规接线（`daemonCadence.ts` + `playbookStepCoordinator.ts:1473,1490`）**：
   - 将 `effectiveObserverPollIntervalMs` 上移至 `packages/backend/src/platform/background/daemonCadence.ts`（`eventStore.ts` 保留 `export { effectiveObserverPollIntervalMs }` 兼容既有调用与单测，同步更新 `docs/env-flags.md:146`），并在 `playbookStepCoordinator.ts:1473,1490` 合规导入调用（生产零影响）。
   - **不在 `e2e/harness.ts` 全局加速后台轮询**（避免 5Hz SQLite 轮询波及无关 ~100 份 E2E 并 5× 放大 `e2e/rfc319-ops-events-and-repo-sweeps.spec.ts:885-920` 手动 `run-due` 竞态）；改为在真正依赖 OS 节拍 / 观察器 / 审批轮询的专项套件（`rfc396-*`、`rfc310-digital-employee-journey.spec.ts`、`rfc319-digital-employee-p1.spec.ts`、`webhook-mr-runtime-races.spec.ts`）经 `opts.extraEnv` 显式传入 `AW_E2E_OBSERVER_POLL_CAP_MS: '500'` 与 `AW_E2E_OS_CADENCE_MS: '200'`。
2. **Top 10 慢测定点压缩与拆分（100% 同步账本与守卫）**：
   - **`e2e/rfc630-observability.spec.ts` → `+ e2e/rfc630-observability-aspects.spec.ts`**：`beforeAll` 传 `configOverrides: { maxConcurrentNodes: 8 }`，并将 `seedHintedWorkflow` 的等待改为按单任务真实执行时长计算（消除 4 槽排队被 `3×` 放大的 30–75s 白睡），拆为 2 份共享 `e2e/helpers/rfc630Observability.ts`（同步 `architecture/e2e-capability-ledger.json` 与 `architecture/e2e-endpoint-coverage.json`）。
   - **`e2e/workflow-matrix.spec.ts` & `e2e/workflow-matrix-advanced.spec.ts`**：纯 API 零浏览器，原文件名不变，将独立任务启动/等终态改为 4 路 `Promise.all` 批跑。
   - **`e2e/a11y.spec.ts`**：原文件名不变，无主题变更的浅色路由改 3 页签并发，深色与切换主题测试保留在末尾独立顺序块。
   - **`e2e/focus-ring-clip.spec.ts`**：原文件名不变，在 `auditPage()` 中对 `['focus', 'focus-visible']` 采用 `Promise.allSettled([clear(prev), force(next)])` 流水线化并在循环结束后显式清理最后一个节点的强制伪类状态（防止节点中途消失导致伪类残留），并将 Linux 单文件页签并发由 6 调至 4。
   - **`e2e/intent-builder.spec.ts` → `+ e2e/intent-builder-workflow.spec.ts`**：拆出 `workflowDaemon` 与 `nestedDaemon` 用例（同步 `execution-capability-coverage.ts` & `e2e-capability-ledger.json`）。
   - **`e2e/workflow-editor.spec.ts` → `+ e2e/workflow-editor-inspector.spec.ts`**：拆分画布主流程 vs 检查器/目录/响应式（同步 `e2e-capability-ledger.json` & `test-suite-policy.test.ts` `ALLOWED_SKIP_COUNTS`）。
   - **`e2e/rfc372-recorded-directions.spec.ts` → `+ e2e/rfc372-recorded-hierarchy.spec.ts`**：拆分 2 个串行录音 daemon `for` 循环（同步 `e2e-capability-ledger.json`）。
   - **`e2e/workgroup-matrix.spec.ts` → `+ e2e/workgroup-matrix-claude.spec.ts`**：拆分 `opencode` / `claude-code` 双协议 `for` 循环（同步 `execution-capability-coverage.ts` & `e2e-capability-ledger.json`）。
   - **`e2e/rfc396-graph-development.spec.ts` → `+ e2e/rfc396-graph-development-diagrams.spec.ts`**：拆分连线图验收用例压缩 macOS 307s / Win 208s 单体瓶颈（同步 `e2e-capability-ledger.json` & `rfc254-stub-differential.test.ts`）。
   - **`e2e-cross-os-nightly.yml` macOS 全量 `3→4` 片**：同步更新 `e2e-cross-os-nightly.yml`、`scripts/ci/refresh-e2e-timings.ts`（`CROSS_OS_NIGHTLY_E2E_SHARD_COUNTS` 更新为 `0/4/4`、历史兼容保留 `0/3/4`、`E2EShardTopology`/`isCrossOsNightlyTopology`/`readE2EShardCounts`/`assertCrossOsNightlyE2ETopology`）、`ci-e2e-timing-refresh.test.ts` 与 `root-test-entrypoint.test.ts`。

### 4.3 `lint`、`windows-platform.yml` 与 `docs-fast-gate`

1. **`lint`（`ci-work.yml`、`packages/backend/tsconfig.promises.json`、`classify-ci-changes.ts`）**：
   - 保持 `packages/backend/tsconfig.json` 原样不变（完全兼容 `packages/shared` 源码导出、Bun/TS `tsc --noEmit` 与 3 份 `tsconfig` AST 守卫）；
   - `packages/backend/tsconfig.promises.json` 改为直接 `extends: "../../tsconfig.base.json"`，并显式补齐与 `packages/backend/tsconfig.json` 等价的非增量编译项：`{ "baseUrl": ".", "types": ["bun"], "lib": ["ES2022"], "paths": { "@/*": ["src/*"] }, "noEmit": true, "incremental": false }` 以及 `"include": ["src/**/*", "db/**/*"]`，根除与并发 `tsc --noEmit` 的 `.tsbuildinfo` 竞态；
   - `classify-ci-changes.ts` 输出 `runBackendSrcLint`（`mode === 'full'` 或 `failClosedFull()` 时恒 `true`；匹配根 `tsconfig.base.json`、`packages/{backend,shared}/tsconfig*.json`、`packages/backend/src/**`、`packages/backend/db/**`、`packages/shared/src/**`、`eslint.promises.config.js`、`package.json`、`packages/{backend,shared}/package.json`、`bun.lock`、`.github/workflows/ci*.yml`、`scripts/ci/**`），接入 `ci.yml` → `ci-work.yml` 输入 `run_backend_src_lint`（默认 `true`）条件执行 `bun run lint:promises`；同时将 4 项轻量任务（`format:check`、`depcheck`、`shared test`、`system-mocks`）合并至 1 条顺序后台车道，让 `typecheck` / `eslint` / `lint:promises` 独占核心；同步更新 `root-test-entrypoint.test.ts:266-289` 与 `rfc615-ci-calculation-admission.test.ts:123-130`。
2. **通用多 Worker 文件清单执行器 `scripts/ci/run-backend-file-list.ts`**：
   - 仅使用 `bun` / `node:*` / `./*`（满足 `rfc615` 零第三方依赖），接受 `--workers=<N>`、`--shared-pool`（对列表中属于 `SHARED_BATCH_POOL_FILES` 的文件合并 1 批无 `--isolate` 执行，其余文件按 LPT 分发至并发隔离 worker，每 worker 独立 `home`/`tmp` 与 `workers > 1` 透传 `--timeout=15000`）与显式后端测试文件路径清单。
3. **`windows-platform.yml`（2 并行作业 + 双缓存 + `--workers=3`）**：
   - 作业 1 `platform`（保留 `env.AW_TEST_PROVIDERS: sqlite`，满足 `rfc359-w8` 4 条全局允许清单）：用 `bun scripts/ci/run-backend-file-list.ts --workers=3` 并行跑全部纯后端 Windows 测试（移除原本重复列于 L972、已由下方 `Shared package suite` 运行的 `packages/shared/tests/rfc370-workflow-output-evidence.test.ts`），**单独保留** `packages/backend/tests/rfc308-workspace-exclude.test.ts --test-name-pattern 'rebinds a platform profile copied|still rejects a worktree profile outside'` 步骤以防执行 POSIX-only 用例，随后跑 `shared` 与 `e2e-harness.test.ts`。
   - 作业 2 `typecheck-and-build`（无 `AW_TEST_PROVIDERS`）：加 `node_modules/.cache/tsc` 缓存与 `frontend-dist-v1-...` 缓存（**缓存 `path:` 一律使用 YAML 块标量 `path: |` 或裸值，绝不用单引号列表行 `- '...'`**，严守 `rfc473:429-433` 与 `rfc474:400` 路径正则扫描），在构建步骤**显式传入与缓存键一致的 `env.AW_FRONTEND_DIST_KEY`**（确保 `build-binary.ts:206` `--reuse-frontend-dist` 生效），跑 `bun run typecheck`、`bun run build:binary:e2e -- --reuse-frontend-dist` 与全部 4 项 Windows 二进制烟测（保留原有 `paths:` 双份精确一致，满足 `rfc473..573` 全部路径守卫）。
4. **`docs-fast-gate`（`ci.yml:64-147`）**：
   - 切换 `bun-e2e` 缓存 + `bun install --frozen-lockfile --filter '!@agent-workflow/frontend'`；
   - `Run backend doc-contract tests` 保留 `env.AW_TEST_PROVIDERS: sqlite` 与全部 23 份精确文件路径，改为调用 `bun scripts/ci/run-backend-file-list.ts --workers=4 --shared-pool <23 files>`（13 份纯单测 1 批共享 `census.ts` + 10 份隔离单测 3 worker 并行，保持 `rfc627-backend-shard-planner.test.ts:123-159` 23 文件锁定）。

---

## 5. Track B：精准零/低风险分层（`classify-ci-changes.ts` & `ci-timings.yml`）

1. **B1 `isVisualSnapshotOnlyPath(path)`**：
   - 精确正则：`/^e2e\/(?:visual-regression|rfc250-visual-states)\.spec\.ts-snapshots\/[^/]+\.png$/`。
   - 若全部改动落入 `isVisualSnapshotOnlyPath || isDocsOnlyPath`：`mode = 'standard', runBackendFull = false, runFrontendFull = false, runE2e = false, runBackendSrcLint = false`。
   - 若混有 `isFrontendTestOnlyPath`：`runFrontendFull = true, runBackendFull = false, runE2e = false, runBackendSrcLint = false`。
   - AST 守卫锁定两项精确不变量：① 生产代码（`packages/{backend,frontend,shared}/src/`）零读取 `*-snapshots/`；② 全部读取 `*-snapshots/` 的非视觉单测（`rfc319-ui-sweep-coverage.test.ts` 与 `rfc323-adapter-surface-retirement.test.ts`）均 100% 纳入 `BACKEND_FRONTEND_CONTRACT_TESTS` 或 `FRONTEND_CROSS_PACKAGE_TESTS`（两者在 B1 上均执行）。
2. **B2 `isE2eOnlyPath(path)` & 后端契约快通道扩展**：
   - 匹配 `^e2e\/`（排除 `isVisualSnapshotOnlyPath`）或 `^playwright(?:\.[^/]+)?\.config\.ts$`。
   - 若全部改动落入 `isE2eOnlyPath || isVisualSnapshotOnlyPath || isDocsOnlyPath`（且至少含 1 份 `isE2eOnlyPath`）：`mode = 'standard', runBackendFull = false, runFrontendFull = false, runE2e = true, runBackendSrcLint = false`。
   - 扩展 `scripts/ci/run-backend-frontend-contract-tests.ts`（继续保留作业显示名 `Full CI / Backend frontend-contract tests (ubuntu-latest)` 无缝兼容 `ci-timings.yml`）：纳入全仓 71 份读取/导入 `e2e/` 的后端测试与原 67 份前端/文档契约测试的去重并集（约 105 份，其中约 65 份在 `SHARED_BATCH_POOL_FILES` 内共享 `census.ts`，`--workers=4` 实跑仅 ~60–90s），由 `rfc629-ci-optimization-invariants.test.ts` 新增双向 AST 守卫锁定。
   - 将 `isE2eOnlyPath`、`isVisualSnapshotOnlyPath` 登记入 `rfc629-ci-optimization-invariants.test.ts` `BACKEND_NON_PATH_CALLEES`。
3. **B3 `scripts/ci/` fail-closed 细粒度分类（全部 18 份已核实追踪文件）**：
   - `FULL_TRIGGER_EXACT_PATHS` 中 `scripts/ci/` 10 份：`scripts/ci/backend-shards.ts`、`scripts/ci/backend-shared-pool.ts`、`scripts/ci/classify-ci-changes.ts`、`scripts/ci/compose-backend-timings.ts`、`scripts/ci/plan-backend-shards.ts`、`scripts/ci/refresh-backend-timings.ts`、`scripts/ci/rfc359-p0-mutations-core.ts`、`scripts/ci/run-backend-shard.ts`、`scripts/ci/run-postgresql-gate.ts`、`scripts/ci/workflow-source.ts`（另保留 `scripts/rfc359-p0-mutations.ts`）。
   - `STANDARD_ONLY_CI_SCRIPTS` 8 份（分为 6 份非前端 + 2 份触发 `runFrontendFull: true`）：
     - 非前端 6 份：`scripts/ci/check-design-links.ts`、`scripts/ci/e2e-shards.ts`、`scripts/ci/e2e-timings-reporter.ts`、`scripts/ci/plan-e2e-shards.ts`、`scripts/ci/refresh-e2e-timings.ts`、`scripts/ci/run-backend-file-list.ts`；
     - 触发 `runFrontendFull: true` 2 份：`scripts/ci/run-frontend-contract-tests.ts`、`scripts/ci/run-backend-frontend-contract-tests.ts`。
   - **双重 fail-closed 规则**：
     - 任何位于 `scripts/ci/` 但不在 `STANDARD_ONLY_CI_SCRIPTS` 的文件均默认触发 `mode = 'full'`；
     - 任何位于 `scripts/ci/` 但不在上述 6 份非前端子集的文件均默认触发 `runFrontendFull = true`（确保 `classify-ci-changes.ts`、契约运行器与未来新增脚本全部 fail-closed！）。
4. **`ci-timings.yml` 零产物 fail-closed 分支对齐**：
   - 既有零产物分支已核验 `pg_jobs >= 1 && pg_non_skipped == 0 && contract_jobs == 1 && contract_success == 1 && full_shard_jobs == 0 && e2e_build_jobs >= 6 && e2e_non_skipped == 0`，纯前端单测与纯视觉 `.png` 均自然满足该严格不变量（保持既有 `skip-frontend-test-only` 日志/状态语义并扩充注释覆盖 `visual-snapshot-only`，在 `rfc632-ci-parallel-and-acceleration.test.ts` 补齐 `visualSnapshotOnlyJobs` 模拟用例，不破坏既有 L922–947 mock 结构）。

---

## 6. 测试策略

- **集中编写后统一验证**：新增 `packages/backend/tests/rfc634-ci-pg-tmpfs-scheduler-vitest-e2e-and-tiering.test.ts` 覆盖：
  1. `buildShardExecutionUnits` Shard 2 车道预置负载均衡、`workers === 1` 共享先于隔离、`tier=all` + `coverage=true` 共享批跑及 `SQLITE_INMEMORY_BATCH_POOL` 严格三重门控（`tier === 'core' && !hasPostgresqlUrl && AW_TEST_PROVIDERS === 'sqlite'`）；
  2. `refresh-backend-timings.ts --merge-base` 尖峰阻尼、`prev <= 0`/`measured === 0` 边界与无 `--merge-base` 精确透传；
  3. `V3Harness.installTargetFromTemplate` 与空库真 `installConversionTarget` 逐表/延迟 FK/元数据等价，以及 `Rfc395FixtureGeneration` `resetStrategy: 'truncate'`（`agent_workflow` 清理、DDL/元数据变更回退 `'clone'`）与默认 `'clone'` 隔离语义；
  4. `createP0MutationCoordinator` 多文件 `current-before`/`current-after` 并发拆批、逐批独立 `validatePhaseLog` 与单条 `PhaseRunResult` 归并（含单批失败阻断 mutations 负例）；
  5. `run-backend-file-list.ts` 多 worker 与 `--shared-pool` 确定性；
  6. `isVisualSnapshotOnlyPath`、`isE2eOnlyPath`、`runBackendSrcLint`（含 `mode=full` 强制 `true` 与 `tsconfig.base.json`/`packages/{backend,shared}/tsconfig*.json` 匹配）、`scripts/ci/` 双重 fail-closed 穷尽分类（含未知脚本默认 `full` + `runFrontendFull=true` 负例）；
  7. `ci-postgresql-service.sh` 调优参数（`size=4g`、`max_wal_size=512MB`、`fsync=off`、保留 `work_mem`/`autovacuum` 默认）与 `AW_V3_HISTORY_CATALOG_CACHE_DIR` 独立缓存键校验。
- 同步扩展 `rfc629-ci-optimization-invariants.test.ts` 并同步全部受影响合同/拓扑/入口单测。
