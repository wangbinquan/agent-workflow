# RFC-705 Acceptance: 后 RFC-704 CI 第五波零防护降级二进制瘦身、全链路调度与深度用例合并

## 1. 验收结论

**PASS — RFC-705 全部三波（Wave 1 T1a–T1e、Wave 2 T2a–T2e、Wave 3 T3a–T3b）与 T4 契约回归套件已完成生产/测试/配置实现、本地集中验证（含真实 Docker PostgreSQL 17 增量目录零差异对拍、压缩单二进制构建与烟测、Frontend 双随机种子洗牌与 Playwright E2E 验证）、独立只读功能设计与实现门评审，并通过主干托管 Full CI、`ci-timings`、`windows-platform`、`visual-regression-nightly`、`maintenance-soak-nightly`、`git-protocols-e2e`、`integration-opencode`、`release-upgrade-nightly`、`e2e-full-nightly`、`backend-full-nightly` 全绿验收（零断言删减、零覆盖率降级、零用户可见语义变化）。**

- **实现提交**：
  - `69b8b871a`：`ci(rfc705): wave 5 binary slimming, full-pipeline scheduling & deep consolidation`（Wave 1–3 与 T4 契约套件全量落地，避让并发工作区文件）
  - `1172cde2a`：`fix(rfc705): resolve 4 Core architecture guard & working-dir leak failures`（修复首轮托管 CI `49489975326` 暴露的 4 项 Core 守卫与工作目录检查：`build-binary-virtual-embed.test.ts` 暂存目录迁入 `tmpdir()` 避免 `setup.ts` 根快照误报并补 Windows 跨盘符处理、`migrationsFolder.ts` 避免手写 provider 联合类型、`embed.ts` 直接重导出 `SQLITE_MIGRATION_BUNDLE_DIGEST` 遵循 `RFC-359 AC-1`、`rfc395Q3SqliteSwitchHarness.ts` 经 `openFrozenSource` 访问只读源维持 `RFC-359 W5-T19d` 账本不变）
  - 收口提交（本提交）：回填四套官方复核 timings 基线（`backend-core`、`backend-migration`、`backend-test`、`frontend`），落档 `acceptance.md`，更新 `proposal.md`/`design.md`/`plan.md`/`design/plan.md`/`STATE.md` 为 `Done`。
- **独立只读功能门**：
  - **功能设计门 v3**：`PASS`（`0 P0 / 0 P1 / 0 P2`，吸收 r1 全部 10 P0 / 12 P1 / 4 P2 与 r2 全部 1 P1 / 2 P2 修订）
  - **功能实现门 Round 2**：`PASS`（`0 P0 / 0 P1 / 0 P2`，闭环修复 Round 1 全部 1 P0 / 4 P1 / 5 P2：`release-upgrade/lib/binaries.ts` Windows `.exe` 安全原子临时路径、`backendBatchPurityAnalyzer.ts` 严格字面量端口 `0` 校验与 `SQLITE_APP_BANNED_TEST_SYMBOLS` 恢复、`release-upgrade/verify.ts` 串行预热错误隔离、`intent-builder-workflow.spec.ts` / `rfc319-intent-access-boundaries.spec.ts` 清理隔离等）
- **托管全量 CI 与 Nightly 验收证据（exact SHA `1172cde2a`）**：
  - **Full `CI`**：Run [`49492342719`](https://github.com/wangbinquan/agent-workflow/actions/runs/49492342719) — **`success`**（**28/28 适用作业全绿**，3 个按档跳过；端到端墙钟 **`8m12s`**，在刷新 timings 基线前即较 RFC-704 `10m28s` 缩短 **-21.6%**、较 pre-RFC-704 `16m56s` 缩短 **-51.6%**）
  - **后续热缓存 Standard `CI`（`e77c678bb`）**：Run [`49508233616`](https://github.com/wangbinquan/agent-workflow/actions/runs/49508233616) — **`success`**（Frontend **`1m00s / 1m04s`**、Lint **`2m04s`**、`e2e-macos` **`6m35s`**、Linux/Windows 关键路径 **`5m26s`**）
  - **`CI timing refresh` (`ci-timings.yml`)**：
    - Full CI 闭环：Run [`49493620451`](https://github.com/wangbinquan/agent-workflow/actions/runs/49493620451) — **`success`**（`40s`，刷新 Core `2,986` / Migration `373` / Frontend `918`）
    - `e2e-full-nightly` 增量管线首跑验证：Run [`49497006257`](https://github.com/wangbinquan/agent-workflow/actions/runs/49497006257) — **`success`**（`31s`，端到端下载 4 片 `e2e-shard-plan.json` + `e2e-timings.json` 并正确触发 `retried-tests` 防污染守卫）
    - `backend-full-nightly` 闭环：Run [`49497777836`](https://github.com/wangbinquan/agent-workflow/actions/runs/49497777836) — **`success`**（`25s`，刷新全量双引擎 `backend-test-timings.json` `3,359` 文件）
  - **`windows-platform`**：Run [`49492342615`](https://github.com/wangbinquan/agent-workflow/actions/runs/49492342615) — **`success`**（**`2m06s`**）
  - **`visual-regression-nightly`**：Run [`49492342737`](https://github.com/wangbinquan/agent-workflow/actions/runs/49492342737) — **`success`**（**`2m26s`**）
  - **`maintenance-soak-nightly`**：Run [`49492342563`](https://github.com/wangbinquan/agent-workflow/actions/runs/49492342563) — **`success`**（**`4m40s`**，较 RFC-704 `8m47s` 再降 **-46.9%**）
  - **`git-protocols-e2e` / `integration-opencode` / `Design links nightly`**（`69b8b871a`，后续无改动）：Runs [`49489975008`](https://github.com/wangbinquan/agent-workflow/actions/runs/49489975008)（**`50s`**）、[`49489974988`](https://github.com/wangbinquan/agent-workflow/actions/runs/49489974988)（**`27s`**）、[`49490330478`](https://github.com/wangbinquan/agent-workflow/actions/runs/49490330478)（**`32s`**）全部 **`success`**
  - **`release-upgrade-nightly`**：Run [`49494289493`](https://github.com/wangbinquan/agent-workflow/actions/runs/49494289493) — **`success`**（**26/26 作业全绿**：`Candidate ubuntu` `47s`、4 片 `L1 start entry` `3m17s–4m15s`、全部 16/16 `Verify linux-01..16` **`4m12s–6m32s`**、Windows `7m19s`、macOS `6m22s`）
  - **`e2e-full-nightly`**：Run [`49494257070`](https://github.com/wangbinquan/agent-workflow/actions/runs/49494257070) — **`success`**（**6/6 作业全绿**：`Build` `28s`、4 片 `7m47s–10m55s`、`RFC-319` 对账 `21s`）
  - **`backend-full-nightly`**：Run [`49494206906`](https://github.com/wangbinquan/agent-workflow/actions/runs/49494206906) — **`success`**（**18/18 作业全绿**，首跑 17/18 通过、Shard 8/16 因偶发子进程抖动重跑 `5m40s` 通过：`build-cli` `30s`，16 片 `4m16s–7m10s`，双引擎总裸工作量 `18,239.4s → 16,472.3s` **-9.7%**）
  - **其余两条 Nightly 专项抽验与归因**：
    - `backend-macos-nightly`（Run [`49494185286`](https://github.com/wangbinquan/agent-workflow/actions/runs/49494185286)）：RFC-705 全部改造均生效验证——`build-cli` 单次预编译 **`63s`**，Shard 1/3/5/6 四片均 **`14m08s–14m55s`** 全绿，原超时阻塞点 `rfc425-execution-authority-deployment.test.ts` 由 `40,000ms` 超时降至 **`401ms`（100×）**；Shard 2/6 3 项既有语料测试在 7 GB macOS 并发两份 86–88 文件语料块下超时及 Shard 4/6 既有 `rfc210-alternates` `git init` 挂起均属非 RFC-705 既有 macOS 约束。
    - `e2e-webkit-nightly`（Run [`49494237648`](https://github.com/wangbinquan/agent-workflow/actions/runs/49494237648)）：双 OS 构建（`39s` Ubuntu / `80s` macOS）、**全部 4/4 Ubuntu WebKit 分片（含新增 fail-closed `ldd` 检查）**及 macOS Shard 1/4（`8m50s`）/ 2/4 均全绿；macOS Shard 4/4 唯一失败为并发 RFC-701 `e2e/helpers/rfc396GraphDevelopment.ts:961` 时序问题（已在后续提交 `919b34472` 修复）。

---

## 2. 实测量化对比（零防护降级）

| 指标 / CI 作业 | 优化前基线（RFC-704 `49434206920` / `d6c34e68d`） | 优化后实测（RFC-705 `49492342719` 及配套 Nightly） | 变化说明 |
|---|---:|---:|---|
| **嵌入式 `schema-history/epoch2` 体积** | `192.4 MiB`（210 文件未压缩 JSON） | **`14.6 MiB`**（确定性 `gzip -9`，`OS=0x03`） | **-177.8 MiB（-92.4%）** |
| **单二进制体积（CLI / E2E 全量）** | `292 MiB` / `346 MiB` | **`146.5 MiB`** / **`167.3 MiB`** | **-49.8% / -51.6%**（体积减半） |
| **Full CI 端到端墙钟（含全平台）** | `10m28s`（pre-RFC-704 `16m56s`） | **`8m12s`**（刷新 timings 前实测） | **-2m16s（-21.6%）**；较 pre-RFC-704 **-51.6%** |
| **Frontend tests (ubuntu 2 shards)** | `1m58s / 2m37s` | **`55s / 1m24s`**（热缓存 `49508233616`: **`1m00s / 1m04s`**） | **约 2.3× 提速**（消除 46% `isEqualRunner` worker 误杀 + 分层 LPT + 5 份 `*-split-page` 轻量根） |
| **Backend Core (ubuntu 4 shards)** | `4m08s–5m56s`（裸工作量 `4,270.3s`） | **`3m20s–5m21s`**（Shard 2 `5m56s → 3m46s`，裸工作量 **`3,518.0s`**） | 裸工作量 **-752.2s（-17.6%）**；回填基线后 4 片有效负载 **`[854+45, 899, 899, 899]s`（`max/min = 1.000`）** 且 `highMem = [1,0,0,1]` 零堆叠 |
| **Backend Migration (ubuntu 8 shards)** | `4m30s–7m05s`（裸工作量 `8,739.3s`） | 7/8 分片 **`4m15s–5m35s`**（裸工作量 **`8,035.7s`** EWMA 阻尼后） | 单文件实测 `rfc395-q3-phase-activation` `-50.6%`、`rfc626-composite-pg` `-55.3%`、`rfc625-source-manifest-native` `-43.9%`；回填基线后 8 片计划负载 **`[1013 × 8]s`（`max/min = 1.000`）** |
| **Epoch-1 PG 参考目录编译（真实 PG17）** | `15,361ms`（全量重跑 24,600 DDL） | **`2,915ms`**（增量编译，**39/39 版本 0 差异**） | **5.27× 提速** |
| **Playwright E2E (`macos-latest 1/1`)** | `7m49s`（Full CI 曾达 `10m04s`） | **`7m27s`**（热缓存 `49508233616`: **`6m35s`**） | 3 核限流与轮询稳态化，零 OOM / 零超时 |
| **Lint + Typecheck + Format + Mocks** | `2m15s`（冷缓存更高） | **`2m04s`** 热缓存（`49508233616`；`49492342719` `2m47s`） | `depcheck` 并入 Lane 1 + `depcruise` 内容哈希 `--cache` + `lint-caches-v2` |
| **`maintenance-soak-nightly`** | `8m47s`（热缓存） | **`4m40s`**（Run `49492342563`） | **-4m07s（-46.9%）** |
| **`windows-platform`** | `2m24s` | **`2m06s`**（Run `49492342615`） | **-12.5%** |
| **`release-upgrade-nightly` Verify (Linux)** | `~12m–15m` / 片，整体 `24m27s` | **`4m12s–6m32s`** / 片（16/16 全绿），`L1` 4 片 **`3m17s–4m15s`** | **约 2.5× 提速**（`--concurrency 2` + 4 片 L1 + PG16 tmpfs & 目录缓存 + 原子 shim） |
| **`backend-full-nightly` (16 shards)** | `8m38s–9m23s`（裸工作量 `18,239.4s`） | `build-cli` **`30s`**，16 片 **`4m16s–7m10s`**（裸工作量 **`16,472.3s`**） | 消除 16× 重复 CLI 编译，双引擎总工作量 **-1,767.2s（-9.7%）** |

### 已随本收口提交回填的四套官方复核 Timings 基线
1. **`.github/backend-core-test-timings.json` + `.source.json`**：来自 `ci-timings` Run `49493620451`（Full CI `49492342719`，`2,986/2,986` 文件，`unmeasured: []`，`removed: []`，4 片有效负载 `[854+45, 899, 899, 899]s`，`max/min = 1.000`）。
2. **`.github/backend-migration-test-timings.json` + `.source.json`**：来自 `ci-timings` Run `49493620451`（Full CI `49492342719`，`373/373` 文件，`unmeasured: []`，`removed: []`，8 片计划负载 `[1013 × 8]s`，`max/min = 1.000`）。
3. **`.github/backend-test-timings.json` + `.source.json`**：来自 `ci-timings` Run `49497777836`（`backend-full-nightly` `49494206906`，`3,359/3,359` 文件，`unmeasured: []`，`removed: []`，16 片 `max/min = 1.147`、`highMemMax = 1`）。
4. **`.github/frontend-test-timings.json`**：来自 `ci-timings` Run `49493620451`（Full CI `49492342719`，`918/918` 文件，已计入精确的 `prepare + collect + setup + duration` 窗口）。
- *注*：Full CI `49492342719` 与 `e2e-full-nightly` `49494257070` 分别有 1/4 份 spec 触发重试，`ci-timings` 均按 fail-closed 守卫安全跳过写入（`retried-tests`），保持 `.github/e2e-test-timings.json` 洁净无污染。

---

## 3. 三波交付与本地集中验证摘要

### Wave 1 — 二进制瘦身、关键路径稳定化与全链路调度（T1a–T1e）
- **T1a**：`scripts/build-binary.ts` 确定性 `gzip -9`（`OS=0x03`）压缩 210 份 epoch-2 历史并输出 `SQLITE_MIGRATION_BUNDLE_DIGEST`；`artifacts.ts` 按 `0x1f 0x8b` 魔数透明 `gunzipSync`；`build-binary-virtual-embed.test.ts` 补齐压缩嵌入验证。
- **T1b**：`darwin` 下 `rfc396-graph-care-repair` 限频 `500ms`、`runtime-scenario-matrix*` 与 `rfc294-webhook-runtime-failures*` 限并发 `3`；`ci-work.yml` 隔离 `e2e-daemon-bin-v1` 与 `prod-and-e2e-bin-v1` 双产物缓存且保留全量生产烟测。
- **T1c**：`weightedShardLogic.ts` 按 `project.name` 同组确定性洗牌 + 分层 LPT；`timingReporter.ts` 记 `prepare+collect+setup+duration`（不重复记 `environmentSetupDuration`）；`ci-work.yml` 为 `vitest-fs-cache` 分片并把 `contract`/`targeted` 改为只读 restore。
- **T1d**：`e2e-shards.ts` 与 `plan-e2e-shards.ts` 将共享夹具亲和推广至 `pr-full`/`nightly-full` 并静态归并同片同夹具族到单 tier。
- **T1e**：`MEMORY_HEAVY_BACKEND_TEST_FILES` 提升至 `backend-shards.ts` 解除 Shard 2 堆叠、`appCorpus` 上限 2、`depcheck.ts` 确定性 tsconfig + `--cache` 并入 Lint Lane 1、`run-postgresql-gate.ts` `t=0` 重型调度与双引擎安全批跑对（保 7 份共享池与 `pg-probe.mjs`）。

### Wave 2 — 系统性冷启消除与深度零损合并（T2a–T2e）
- **T2a**：`staging.ts` Ephemeral PRAGMA、`createSourceWatch()` 复用、`postgresqlMigrationSequence` 消除 3× 重复 schema plan、`supportedSources.ts` 5.27× 增量 Epoch-1 PG 目录编译（真实 PG17 39/39 零差异）、`releaseUpgrade` 批量 DDL & 空表探测、`epochMigration.ts` 实例闭包记忆化、`migrationsFolder.ts` NTFS 安全原子解包缓存、Q3 3→6 SQLite/PG 拆分（经 `openFrozenSource` 保 `W5-T19d` 账本不变）、`rfc602` `describeR2Providers(..., 'truncate')`、`rfc398-rfc349-finalize` 预采快照与 `rfc395-restore-epoch-routing` 惰性历史。
- **T2b**：启用 `PURE_SQLITE_MIGRATION_UNIT_BATCH_POOL_FILES`（97 份）与安全重构入池 PG 单测，15 池 AST 全同步（`ro=823, corpus=175, mig=84, inmem=402, inmemCorpus=19, app=1434, appCorpus=81, pureUnit=629, pureMig=181, pureMigUnit=97, gitHttp=31, gitSubprocess=82, loopback=3, migPgV2V3=114, migPgEach=29`）。
- **T2c**：6 处守卫/黄金 O(N²) 修复（含 `rfc425` `40s → 401ms`、`rfc671/668/669` `WeakMap`、`workgroupTaskRoomGoldens` 空表跳过保 Drizzle 查询、`directReads` 保 `raw-sql`）、`rfc629-shared-program-guards` 前端根剪枝与并入 `rfc199`、`rfc349-null-ordering-parity` 单 Program 化、12 份 S15 黄金与 `rfc213-restore`（含 WAL sidecar 拷贝）夹具优化。
- **T2d**：`testGit.ts` 助手收回 12 份 git 子进程单测 + 严格字面量端口 `0` 的 `SQLITE_LOOPBACK_HTTP_BATCH_POOL_FILES`（3 份）。
- **T2e**：`mode-intent.ts` 统一 `INTENT.md`/prompt 标记与 `shared-intent-fixture.ts`（5 份 intent spec）+ `rfc250-interaction-integrity` 复用 `sharedClarifyTest`；Frontend 12 份文件逐文件消除 `vi.mock` 后移出 `domIsolatedFiles`（`38 → 26`，`analyzeFrontendDomSharedPurity` 0 违例）+ 5 份 `*-split-page` 轻量 `<Outlet />` 根。

### Wave 3 & T4 — Nightly 集群与契约回归套件（T3a–T3b、T4）
- **T3a**：`release-upgrade` Windows `.exe` 安全原子 `resolveRuntimeShim`、错误隔离预热、`--concurrency 2`、`--shard <k>/<n>` 4 分片 `l1-start`、PG16 目录缓存与 tmpfs。
- **T3b**：`e2e-full-nightly` 增量 timings 管线、`e2e-webkit-nightly` 带 Playwright `LD_LIBRARY_PATH` 的 fail-closed `ldd` 检查、`git-protocols-e2e` 重叠 `seed-gitea.sh`、`backend-full-nightly`/`backend-macos-nightly` `build-cli` 预编译分发与跨分片回退键。
- **T4**：新增 `packages/backend/tests/rfc705-ci-wave5-consolidation.test.ts`（10 项正反对照契约测试，1,144 断言），登记至全部元守卫与快速通道。

### 本地集中验证汇总
- 静态门全通：`typecheck`（0 错误）、`lint` / `lint:repo-ui` / `lint:promises`（0 告警/错误）、`depcheck`（5,117 模块 0/0 违规）、`format:check` / `format:check:repo-ui`、`sync:backend-pool -- --tracked-only --check`（15 池全同步）。
- 单元测试全通：`test:system-mocks` 69/69（5,143 断言）；Frontend Vitest `--sequence.shuffle` 双随机种子 918/918 文件 8,438/8,438 用例全通；真实 Docker PG17 全量增量目录校验 39/39 0 差异 + PG Wave 1/2 98/98 + 54/54 + 48/48 全通；Playwright `--workers=1` 压测压缩 E2E 二进制 28/28 + 18/18 全通；刷新基线后 6 份 CI 定时/分片/契约套件 128/128（3,046 断言）全通。

---

## 4. 生产代码变更核查（RFC-294 零偏离、零新增模块单例）

1. `packages/backend/src/platform/persistence/schema/history/artifacts.ts`：新增 `gunzipSync`（`node:zlib`）透明读取压缩嵌入式历史，保留全部 SHA-256 与契约校验。
2. `packages/backend/src/embed.generated.ts` & `packages/backend/src/embed.ts`：直接重导出 `SQLITE_MIGRATION_BUNDLE_DIGEST`（零新 provider 对偶名，遵循 `RFC-359 AC-1`）。
3. `packages/backend/src/platform/persistence/migration/conversion/staging.ts`：仅对临时 `staging.sqlite` 设置 ephemeral PRAGMA，不触及源库或生产目标库。
4. `packages/backend/src/platform/persistence/migration/legacy/postgresqlMigrationSequence.ts`：消除 3× 重复 `buildPostgresqlSchemaPlan` 与空变更短路。
5. `packages/backend/src/platform/persistence/migration/epoch1/supportedSources.ts` & `freeze/sourceManifest.ts`：单事务 `SET LOCAL search_path` 增量编译 Epoch-1 PG 参考目录（与全量逐字节等价）。
6. `packages/backend/src/bootstrap/epochMigration.ts` & `platform/persistence/migrationsFolder.ts`：实例闭包记忆化（零模块级可变单例）与仅在显式 `AW_TEST_FIXTURE_CACHE_DIR` 激活时的 NTFS 安全原子解包缓存。
7. `packages/system-mocks/src/runtime/mode-intent.ts`：支持可选 `INTENT.md`/prompt 标记覆盖（缺省保持 100% env 语义不变）。
