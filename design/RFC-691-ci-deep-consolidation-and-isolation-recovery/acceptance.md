# RFC-691 Acceptance Evidence — 后 RFC-690 CI 深度用例合并与隔离池收回

- **Status**: Done
- **Code commits on `main`**:
  - [`4b95c0aa8`](https://github.com/wangbinquan/agent-workflow/commit/4b95c0aa8be10c771e19e37ebf2947485e0287a2) — RFC-691 Track 1–4 全量实现（四线零防护降级优化、共享池同步、文档与守卫）
  - [`09b7b61c4`](https://github.com/wangbinquan/agent-workflow/commit/09b7b61c40048dfa06e2fbae58f1d886cf59fcfc) — 修复 `Rfc395FixtureGeneration` 长连接池复用清除 `Bun.SQL` 预处理语句缓存的问题（`DISCARD ALL` 改为 `RESET ALL / CLOSE ALL / UNLISTEN * / DISCARD PLANS / DISCARD SEQUENCES / DISCARD TEMP`，补参数化查询跨重置存活断言），以及 `backendBatchPurityAnalyzer.ts` 放行 `isReservedScopedEnvKey` / `SCOPED_ENV_RESERVED_*` 只读导入以恢复 `rfc629-ci-optimization-invariants.test.ts` 的 `ro` 共享池成员资格（`ro=809`）
- **Green Hosted CI Runs (exact SHA `09b7b61c40048dfa06e2fbae58f1d886cf59fcfc`)**:
  - **Main CI (`CI required` 全绿，第 1 次尝试、零重试)**: [Run 48770320822](https://github.com/wangbinquan/agent-workflow/actions/runs/48770320822) — **29/29 适用作业全绿、3 跳过**（含全部 8 迁移分片 + 4 后端 core 分片 + 真实 PG 门 + Linux 4 分片 / Windows 2 分片 / macOS 1 分片 E2E + Frontend 2 分片 + Lint/System-mocks + Static checks）
  - **CI timing refresh**: [Run 48771787184](https://github.com/wangbinquan/agent-workflow/actions/runs/48771787184) — **success**（产物 `reviewed-ci-timings-48770320822` 已随本收口提交回填至 `.github/backend-core-test-timings.json`、`.github/backend-core-test-timings.source.json`、`.github/e2e-test-timings.json`；9 份新建迁移复合套件将在下一次 `backend-full-nightly.yml` 16 分片全量运行后由同一自动通道刷新 `.github/backend-test-timings.json`）
  - **辅助工作流（`4b95c0aa8`）**：
    - **Windows platform**: [Run 48746818288](https://github.com/wangbinquan/agent-workflow/actions/runs/48746818288) — **success**
    - **Visual regression nightly**: [Run 48746818363](https://github.com/wangbinquan/agent-workflow/actions/runs/48746818363) — **success**
    - **Git protocols E2E**: [Run 48746818229](https://github.com/wangbinquan/agent-workflow/actions/runs/48746818229) — **success**
  - **历史中间运行归因**：
    - [Run 48746818415](https://github.com/wangbinquan/agent-workflow/actions/runs/48746818415)（`4b95c0aa8`）：全部 E2E（Linux/Windows/macOS）、Frontend、Lint/System-mocks、PG 门与 3/4 core 分片第 1 次即全绿，仅迁移分片 1–8（`DISCARD ALL` 清除 `Bun.SQL` 客户端缓存的预处理语句）与 core 分片 4/4（`isReservedScopedEnvKey` 只读导入误判导致 `rfc629` 掉出共享池）红 → 已于 `09b7b61c4` 根治并在 `48770320822` 第 1 次尝试全绿通过。

---

## 1. 端到端实测收益（Before vs After，对比 RFC-690 全绿基线 Run `48717670940`）

| 指标 / 作业                                    | RFC-690 基线（Run `48717670940`）                                                          | RFC-691 实测（Run `48770320822`）                                                              | 实测变化 / 说明                                                                                                                                                                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Playwright E2E（macOS 1/1，含内联构建）**    | **420s（7m 00s）**                                                                         | **168s（2m 48s）**                                                                             | **-252s（-60.0%）**，直接打穿 Standard CI 关键路径                                                                                                                                                                                                 |
| **Playwright E2E（Linux 4 分片）**             | 239 / 220 / 227 / **274s**（合计 960s）                                                    | 223 / **241s** / 209 / 215s（合计 888s）                                                       | 峰值 **-33s**、总时长 **-72s**（且采集前仍沿用旧 timings；新 E2E 基线 Linux 总计 `2,804s → 2,430s` [-13.4%]、macOS `3,556s → 3,007s` [-15.4%]）                                                                                                    |
| **Playwright E2E（Windows 2 分片）**           | 230 / 129s                                                                                 | 261 / 172s                                                                                     | 全绿                                                                                                                                                                                                                                               |
| **Frontend Vitest（2 分片）**                  | **182s** / 172s                                                                            | **150s / 150s**                                                                                | **-32s（-17.6%）**，双分片 150/150 精确均衡                                                                                                                                                                                                        |
| **Lint + Typecheck + Format + System mocks**   | 133s                                                                                       | **124s**                                                                                       | **-9s**                                                                                                                                                                                                                                            |
| **Static checks**                              | 34s                                                                                        | **33s**                                                                                        | -1s                                                                                                                                                                                                                                                |
| **Backend tests（real PG gate）**              | 137s                                                                                       | 152s                                                                                           | 全绿                                                                                                                                                                                                                                               |
| **Backend Core（4 分片，2,956 份）**           | 294 / 323 / 248 / 256s（阻尼基线总计 `4,370,417 ms`）                                      | 258 / 361 / 263 / 322s（裸实测总计 **`4,057,544 ms`**，阻尼基线 **`4,153,456 ms`**）           | 总工作量 **-313s**；`48770320822` 仍使用旧 core timings 导致分片 2 偏载，随本收口回填 `.github/backend-core-test-timings.json` 后均衡至 ~4m 45s                                                                                                    |
| **Backend Migration（8 分片）**                | 361 / 448 / 464 / 432 / 328 / 386 / 322 / 464s                                             | 532 / 471 / **361 / 393** / 540 / **393** / 434 / **382s**                                     | 命中已有权重的分片 3/4/6/8 已降至 **361–393s（较 464s 降 71–103s）**；分片 1/2/5 偏载系 9 份新复合迁移文件在旧 12-02 `.github/backend-test-timings.json` 中落入 `unknownFiles`（10s 默认权重），待下次 `backend-full-nightly.yml` 刷新后自动重平衡 |
| **后端共享池规模（`backend-shared-pool.ts`）** | `ro=796, corpus=152, mig=83, inmem=377, app=1116, appCorpus=62, pureUnit=499, pureMig=143` | **`ro=809, corpus=162, mig=84, inmem=388, app=1342, appCorpus=76, pureUnit=591, pureMig=154`** | **`app` +226、`pureUnit` +92、`ro` +13、`inmem` +11、`pureMig` +11**                                                                                                                                                                               |
| **E2E `sharedBasicTest` 覆盖数**               | 34 份                                                                                      | **83 份**（+49 份，保留 `rfc232-owner-list.spec.ts` 独立隔离防 390px 视口滚动裁剪）            | 额外新增 `sharedCommitTest`（2 份）与 `rfc319-worktree` 2→1                                                                                                                                                                                        |
| **Frontend `dom-isolated` 数量**               | 140 份                                                                                     | **129 份**（迁移精确 11 份至 `dom-shared`，仍稳居 `>= 100` 下限之上）                          | 全量 `dom-shared` 460 文件 / 4,348 用例乱序全绿                                                                                                                                                                                                    |

---

## 2. 四线交付与零防护降级核验清单

### Track 1：P0 缓存修复 + Core 隔离池收回 + Top-3 热点

- **T1a（缓存与矩阵批跑）**：修复 `.github/workflows/ci-work.yml` 与 `backend-full-nightly.yml` 的 `release-sqlite-templates-v2` 分片 key（补齐 `epoch1/**` 共 7 项 `hashFiles` 源路径，消除 8/16 分片缓存撞 key）；新增精确哈希无宽松回退的 `AW_RELEASE_MOCK_OPENCODE_BINARY` 跨 run 只读缓存（`scripts/ci/matrix-mock-opencode-entry.ts` + `daemon.ts` 接入）；`build.ts` 落地原子 `sha256` 绑定 `.sentinel-targets.v1.json` 旁路重写缓存（保持 3 参签名、永不缓存 `expected-current`）；`run-backend-shard.ts` 将 `SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES` 调为 `3` 并同步 `rfc690` 批断言。
- **T1b（隔离池收回）**：
  - `architectureReport.ts` 拆分 git 壳至 `architectureReportGitSource.ts`（同步 `scripts/architecture-report.ts` 与 `rfc376-report.test.ts` 导入白名单）；
  - `turnEngine.ts` 将 `liveTurnAborts.delete` 移入 `finally`（全 RFC 唯一生产代码改动：3 行，零新增导出、零碰 `rfc546`）并登记至 `SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS`；`rfc669` 改用 `[before, after]` 时间窗口断言，`rfc668`/`rfc669`/`rfc671` 改用 `census.ts`；
  - `backendBatchPurityAnalyzer.ts` 仅放行 `routeRegistry.ts` 纯只读 `allRouteMeta()`（保留 `registerRoute`/`resetRouteMetaRegistry` 禁令与 `MUTABLE_SINGLETON_FILES` 24 锁），并允许 `isReservedScopedEnvKey` / `SCOPED_ENV_RESERVED_*` 只读导入；
  - 50 份 `setDefaultTimeout` 文件全部转为单测第 3 参数超时（保留静态禁令）；
  - 新建 `packages/backend/tests/helpers/scopedEnv.ts`（`withScopedEnv`/`useScopedEnv`/`restoreAllUseScopedEnv`/`getActiveWithScopedEnvDepth`），接入 `setup.ts` 与 `backendBatchPurityAnalyzer.ts` 双重 fail-closed 门禁，安全迁移 154 份文件（`plugins-http`、`runtime-claude-capture` 留隔离）。
- **T1c（Top-3 热点）**：优化 `transactionEffects.ts`（`isCallableParameter` 前置过滤 + Step 3 `bindings(fn)` 延后）与 `rfc629-shared-program-guards.test.ts`（`CompilerHost` 仅共享不可变文件文本/`fileExists` 缓存）；`rfc690` T2c 全仓 8 表比对并入 `rfc629` 并抽出 `cliCommand.ts`；`statisticsOracle.ts` 批量投影步长调至 `1_000`（完整保留所有 AC-18 阈值）。

### Track 2：E2E 共享 Daemon 扩容 + Sweep 族提速 + `OS_CORE` 加速

- **T2a**：扩迁 49 份默认 `basic` E2E spec 至 `sharedBasicTest`（合计 **83 份**；保留 `rfc232-owner-list.spec.ts` 独立 `startDaemon()` 以避免 390px 移动端视口下累积任务将第 4 行推入滚动裁剪区）；`workflowEditor.ts` 与 `a11yObservability.ts` 引入 `WeakMap<DaemonHandle>` 缓存。
- **T2b**：`ux-consistency.spec.ts` 与 `focus-ring-clip.spec.ts`（test 7 惰性播种、`darwin` `routeWorkerCount = 2`）迁入 `sharedBasicTest`；`a11y.spec.ts` 拆为 `/auth` 未认证 Context + `/onboarding` 独立认证 Context（隔离 `aw-tour` `localStorage`）+ 其余 8 路由共享认证 Context。
- **T2c**：新增纯 Node `e2e/shared-commit-fixture.ts` 承载 `commit-push` 与 `commit-push-rejection`；`rfc319-worktree-and-commit.spec.ts` 收敛至单 `runtime-scenario` daemon（`promptTemplate` 注入 `AW_SCENARIO_TASK={{__task_id__}}\nAW_SCENARIO_NODE=w\n` 隔离相邻任务会话）；收紧 `rfc294WebhookRuntimeFailures.ts` 与 `runtimeScenarioMatrix.ts` 的 `darwin` 超时空等常数。

### Track 3：Migration 深度合并与 V2/V3 PG Harness 加速

- **T3a**：抽出纯模块 `helpers/rfc395V2/frozenValues.ts`；保留 `helpers/rfc398AutoUpgradeResume.ts` SQLite 主体与第 106 行 `new Database`（去 PG 耦合，零碰 `rfc359-w5-t19f`），拆出 `helpers/rfc398AutoUpgradeResumePostgresql.ts`；18 份 SQLite resume 合并为 6 份阶段族复合套件（3 points/文件，有界并发 = 3，`PURE_SQLITE_MIGRATION_TEST_FILES`），同步更新 `rfc398-split-test-coverage.test.ts`。
- **T3b**：`rfc395Q3PhaseBoundary.ts` 新增 `describeQ3PhaseBoundaries`（`420_000`），11 份 `rfc395-q3-phase-*` 合并为 3 份复合套件（`early`/`conversion`/`activation`），同步更新 `rfc395-ci-partitions.test.ts` 与全部 4 处 PG 守卫。
- **T3c**：`rfc395V3Harness.ts` 实现 `baselineFkConstraints` 记录、仅卸非基线 `contype='f'` 外键并强制在 TRUNCATE 前复验 `ddlFingerprint`；`rfc395FixtureGeneration.ts` + `rfc395R2Harness.ts` 落地内容寻址 `sha256:` baseline 缓存、脏表/`pg_sequences`/`relkind='p'` 定点 TRUNCATE、以及仅 `truncate` 模式全连接池安全会话重置（`RESET ALL; CLOSE ALL; UNLISTEN *; DISCARD PLANS; DISCARD SEQUENCES; DISCARD TEMP;`——保留 `Bun.SQL` 客户端预处理语句缓存，兼顾临时表/advisory lock fail-closed 检验与参数化查询存活断言）；`sourceMode: 'none'` 接入全部 11 份纯 target-only V3 套件，`rfc395-boot-url-conversion.test.ts` 块 1 显式传 `{ initialSourceVersion: 'head' }`。

### Track 4：Frontend `dom-shared` + Docs + RFC-691 锁与池同步

- **T4a**：迁移精确 11 份 `dom-isolated` 前端测试至 `dom-shared`（`domIsolatedFiles` 140 → 129，满足 `>= 100` 棘轮），在 `packages/frontend/tests/setup.ts` 补齐 `Element.prototype.getAnimations` 与可配置 `document.execCommand` shim。
- **T4b**：`docs/env-flags.md` 登记 `AW_RELEASE_MOCK_OPENCODE_BINARY`；新建 `packages/backend/tests/rfc691-ci-deep-consolidation.test.ts`（13 条正负向契约测试）并登记于 `BACKEND_TEST_META_GUARD_FILES`、`BACKEND_E2E_CONTRACT_TESTS` 与 `BACKEND_FRONTEND_CONTRACT_TESTS`。

---

## 3. 门禁与本地/实库验证记录

- **独立只读功能设计门**：PASS（v2）。
- **独立只读功能实现门**：PASS（0 P0 / 0 P1 / 5 项 P2 抛光建议已全部收口并复验）。
- **本地全量验证**：
  - `typecheck`、`lint`、`lint:repo-ui`、`lint:promises`、`format:check`、`depcheck`、`sync:backend-pool -- --check`、`check-design-links` 全部 0 错 0 警告。
  - 后端元守卫全集（`rfc691` 13/13、`rfc690`、`rfc629`、`rfc629-shared-program-guards`、`rfc630`、`rfc635`、`rfc376-report`、`rfc546`、`rfc359-w5-t19f`、`rfc395-ci-partitions`、`rfc398-split-test-coverage`、`rfc624`、`rfc627`、`rfc634` 等）及共享池跨文件泄漏抽样全绿。
  - 本地 Docker PG17：`rfc395-ci-fixture-lifecycle.test.ts`（25/25，含连接池 PID 复用、参数化查询跨重置存活与 6 项负控）、`rfc395-v3-validation.test.ts`（与 lifecycle 同进程 57/57）、3 份 Q3 复合套件、V3 `sourceMode: 'none'` 套件、`rfc395-v3-sink`、`rfc626-run-settlement`、`rfc395-boot-url-conversion` 全部通过。
  - 本地编译二进制（`AW_RELEASE_MOCK_OPENCODE_BINARY` + `AW_BACKEND_CLI_BINARY` + `AW_RELEASE_SQLITE_TEMPLATE_CACHE_DIR`）：SQLite release matrix 与合并后 resume 族 20/20 全绿，模板旁路缓存二次命中 4.7ms。
  - 本地 Playwright（`--workers=1`）：全部代表性 `sharedBasicTest` spec、`a11y.spec.ts`、`sharedCommitTest` 2 份、`main` + `rfc232-owner-list`（9/9）、`rfc319-worktree-and-commit`（9/9，单测试 ~3s）全部通过。
  - 本地 Frontend Vitest：11 份迁移文件单 `dom-shared` worker 串行 210/210（4.41s）+ 全量 `dom-shared` 乱序 **460/460 文件 / 4,348/4,348 用例（23.16s）** 全绿。
