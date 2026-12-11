# RFC-691 Plan (v2): 执行步骤与验收标准

> 严格执行硬规则 #1：设计门通过后，先一次性完成 Track 1–4 全部生产/测试代码、接线与用例编写，再集中进行本地 + PG17 + 编译 CLI + Playwright 验证与独立只读功能实现门复核。

## Phase 0：设计与功能设计门

- [x] 完成 Backend Core / Migration / E2E / Frontend 全锁与热点调研。
- [x] 按设计门 v1 全部 6B/9H/5M 修订 `proposal.md`、`design.md`、`plan.md` 至统一目录 `design/RFC-691-ci-deep-consolidation-and-isolation-recovery/`，修正 `design/plan.md:724` 链接并同步 `STATE.md`。
- [x] 通过独立只读功能设计门 v2 复核（只审功能，禁审安全）。

## Phase 1：一次性全量开发与测试编写（Track 1–4）

### Track 1：P0 缓存修复 + Core 隔离池收回 + Top-3 热点

- [x] **T1a**：修复 `ci-work.yml` / `backend-full-nightly.yml` 的 `release-sqlite-templates-v2` 分片 key（`hashFiles` 补 `epoch1/**`）+ 新增精确哈希无宽松回退的 `AW_RELEASE_MOCK_OPENCODE_BINARY` 跨 run 只读缓存 + `daemon.ts` 接入 + `build.ts` 原子 `sha256` 绑定旁路 sentinel 重写缓存（保 3 参签名，不缓存 `expected-current`）+ `run-backend-shard.ts` 调 `batchSize=3` 并同步 `rfc690` 批断言。
- [x] **T1b-1**：拆分 `architectureReport.ts` git 壳至 `architectureReportGitSource.ts`，更新 `scripts/architecture-report.ts` 与 `rfc376-report.test.ts`（含 L472–488 导入白名单），收回 24 份架构测试。
- [x] **T1b-2**：`turnEngine.ts` 将 `liveTurnAborts.delete` 移入 `finally`（零新增生产导出，零碰 `rfc546`）并加入 `SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS`（保留 `MUTABLE_SINGLETON_FILES` 24 锁）；`rfc669` 改用 `[before, after]` 时间窗口断言替代 `Date.now` 覆写（零碰 `modules/collaboration`）；`rfc668`/`rfc669`/`rfc671` 迁 `census.ts`（共收回 27 份）。
- [x] **T1b-3**：`backendBatchPurityAnalyzer.ts` 仅放行 `routeRegistry.ts` 纯只读 `allRouteMeta()`（仍严禁 `registerRoute` / `resetRouteMetaRegistry` 且保留 `routeRegistry.ts` 在 `MUTABLE_SINGLETON_FILES`），补 `rfc629` 正负控（收回精确 6 份）。
- [x] **T1b-4**：37 份纯 `setDefaultTimeout` + 13 份组合隔离文件全部改为单测第 3 参数超时（保留 `setDefaultTimeout` 静态禁令不动）。
- [x] **T1b-5**：新建 `helpers/scopedEnv.ts`（`withScopedEnv`/`useScopedEnv`/`restoreAllUseScopedEnv`/`getActiveWithScopedEnvDepth`），在 `setup.ts`（先深度校验 → `restoreAllUseScopedEnv()` → `restoreEnv` → `sharedPoolResetFn`）与 `backendBatchPurityAnalyzer.ts`（区分顶层声明 vs 钩子/用例调用、字面量 key、完整保留前缀/精确键清单、禁并发、允许 `isReservedScopedEnvKey` 只读导入）加双重 fail-closed 门禁并在 `rfc629` 补正负控；迁移 154 份安全文件（`plugins-http`、`runtime-claude-capture` 留隔离）。
- [x] **T1c**：优化 `transactionEffects.ts`（`isCallableParameter` 前置过滤 + Step 3 `bindings(fn)` 移入 `if (direct !== null)`）与 `rfc629-shared-program-guards.test.ts`（`CompilerHost` 仅共享不可变文件文本/`fileExists` 缓存，绝不共享可变 `ts.SourceFile`）；重构 `rfc690`（T2c 全仓 8 表比对并入 `rfc629` + 抽 `cliCommand.ts`）；`backendBatchPurityAnalyzer.ts` 精确单键放行 `{ providers: ['sqlite'] }` + 优化 `rfc630` 批量投影步长（保留全部 AC-18 阈值）。

### Track 2：E2E 共享 Daemon 扩容 + Sweep 族提速 + `OS_CORE` 加速

- [x] **T2a**：迁移 49 份默认 basic spec（Tier A/B PR + `@nightly`；合计 83 份 `sharedBasicTest`，保留 `rfc232-owner-list.spec.ts` 独立隔离以防 390px 视口下累积任务导致滚动裁剪；含 `workflowEditor.ts` `WeakMap<DaemonHandle>` 共享 `agentAId` 与单调 `workflowSequence`、`a11yObservability.ts` `WeakMap` 缓存、4 份主题 `try/finally`、`settings-save-receipt` 还原保留天数）。
- [x] **T2b**：`ux-consistency.spec.ts` 完整迁 `sharedBasicTest`（播种显式设 `'light'`，`afterEach`/`finally` 还原 `'light'`/`'en-US'`/agent 运行时）；`a11y.spec.ts` 拆 `/auth` 未认证 Context + `/onboarding` 独立认证 Context（防 `aw-tour` `localStorage` 污染）+ 1 个共享认证 Context 扫其余 8 路由；`focus-ring-clip.spec.ts` 迁 `sharedBasicTest` + test 7 惰性播种 + `darwin` `routeWorkerCount=2`。
- [x] **T2c**：新增纯 Node `e2e/shared-commit-fixture.ts` 并迁 `commit-push` + `commit-push-rejection`；`rfc319-worktree-and-commit.spec.ts` PR 2→1 `runtime-scenario` daemon（注入 `AW_SCENARIO_TASK={{__task_id__}}` 隔离相邻任务会话）；收紧 `rfc294WebhookRuntimeFailures.ts` 与 `runtimeScenarioMatrix.ts` 的 `darwin` 超时空等常数。

### Track 3：Migration 深度合并与 V2/V3 PG Harness 加速

- [x] **T3a**：抽纯模块 `helpers/rfc395V2/frozenValues.ts`（`contentFixtures.ts` 原位 re-export）；在原 `helpers/rfc398AutoUpgradeResume.ts` 保留 SQLite 主体与第 106 行 `new Database`（仅删 PG import，零碰 `rfc359-w5-t19f`），新增 `helpers/rfc398AutoUpgradeResumePostgresql.ts`（0 处 `new Database`）；将 18 份 SQLite resume 合并为 6 份阶段族文件（每份 3 points，`beforeAll(..., 600_000)`、有界并发 = 3、per-case `outcomes` Map、`afterAll` 强制 `close()` 活跃夹具）；保留 3 份 PG 文件并更新 `rfc398-split-test-coverage.test.ts`（含负控）。
- [x] **T3b**：`rfc395Q3PhaseBoundary.ts` 新增 `describeQ3PhaseBoundaries`（`beforeAll(..., 420_000)`，保留单阶段 `180_000`）；11 份 `rfc395-q3-phase-*` 合并为 3 份复合套件（4+4+3）；更新 `rfc395-ci-partitions.test.ts` 并在全部 4 处 PG 守卫（`backendBatchPurityAnalyzer.ts` ×2、`rfc629` ×2、`rfc627` ×2）补齐 `describeQ3PhaseBoundaries` 识别与负控。
- [x] **T3c**：`rfc395V3Harness.ts` 在 `convBaseline` 记录 `baselineFkConstraints`，按 `schemaHistoryHash` → 仅卸非基线 `contype='f'` 外键 → 先复验 `ddlFingerprint` → 再 TRUNCATE 顺序改造；`rfc395FixtureGeneration.ts` + `rfc395R2Harness.ts` 落地内容寻址 `sha256:` baseline 缓存、单查询空表检测、仅 `truncate` 模式长连接复用（含 `RESET ALL / CLOSE ALL / UNLISTEN * / DISCARD PLANS / DISCARD SEQUENCES / DISCARD TEMP` 保留 `Bun.SQL` 预处理语句缓存 + 临时表/advisory lock fail-closed 检测与参数化查询存活断言）、脏表+`pg_sequences`+`relkind='p'` 定点 TRUNCATE（严禁 TRUNCATE `agent_workflow_meta`）；新增 fail-closed `sourceMode: 'none'` 接入 11 份纯 target-only V3 套件并为 `rfc395-boot-url-conversion.test.ts` 块 1 补 `{ initialSourceVersion: 'head' }`。

### Track 4：Frontend `dom-shared` + Docs + RFC-691 锁与池同步

- [x] **T4a**：迁移精确 11 份非 `vi.mock`/非单例/非基础设施自测 `dom-isolated` 前端测试至 `dom-shared`（更新 `packages/frontend/vitest.config.ts`，保持 `dom-isolated = 129 >= 100`）。
- [x] **T4b**：更新 `docs/env-flags.md`；新建 `packages/backend/tests/rfc691-ci-deep-consolidation.test.ts` 并同步登记于 `BACKEND_TEST_META_GUARD_FILES`、`BACKEND_E2E_CONTRACT_TESTS` 与 `BACKEND_FRONTEND_CONTRACT_TESTS`；执行 `bun run sync:backend-pool` 并 Prettier 格式化全量改动文件。

## Phase 2：集中验证、实现门、托管 CI 与收口

- [x] 静态全门：`typecheck`、`lint`、`lint:repo-ui`、`lint:promises`、`format:check`、`depcheck`、`sync:backend-pool -- --check`、`check-design-links`。
- [x] 本地 SQLite 架构/CI 锁/迁移与合并套件（含全部 `rfc691`/`rfc690`/`rfc629`/`rfc629-shared-program-guards`/`rfc630`/`rfc376-report`/`rfc546`/`rfc359-w5-t19f`/`rfc395-ci-partitions`/`rfc398-split-test-coverage`/`rfc624`/`rfc627`/`rfc634`/`rfc635`/新收回批跑池抽样）+ Frontend Vitest 4-project 验证。
- [x] 本地 Docker PG17 实库验证：V3 deferred-FK 快速重置、`Rfc395FixtureGeneration` 脏表与长连接负控（`rfc395-ci-fixture-lifecycle`）、`sourceMode: 'none'` V3 套件、3 份 Q3 复合套件、6 份 SQLite resume（配编译 CLI）与编译 `AW_RELEASE_MOCK_OPENCODE_BINARY` SQLite matrix。
- [x] 本地编译二进制 + Playwright 验证（`--workers=1`）：`main` + `workflow-editor` + `workflow-editor-inspector` + `ux-consistency` + `focus-ring-clip` + `a11y-observability-light/dark` + `rfc305` 共用 `sharedBasicTest`；`main` + `rfc232-owner-list`（独立隔离）；`a11y.spec.ts` 独立验证；`commit-push` + `commit-push-rejection` 共用 `sharedCommitTest`；`rfc319-worktree-and-commit`。
- [x] 通过独立只读功能实现门（只审功能，禁审安全；PASS + 5 项 P2 加固全部收口）。
- [x] 按显式路径提交上 `main`（`4b95c0aa8` + `09b7b61c4`）、核验 `Co-Authored-By`、推送并确认托管 Full CI 全绿（Run `48770320822` 第 1 次尝试 29/29 全绿）；更新 `acceptance.md`、将 `STATE.md` / `design/plan.md` 标为 `Done`、回填新 core/E2E timings 基线并确认收口 CI 全绿。
