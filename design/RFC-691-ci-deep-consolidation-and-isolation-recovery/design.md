# RFC-691 Design (v2): 后 RFC-690 CI 深度用例合并与隔离池收回

> **v2 修订说明**：完整吸纳独立只读功能设计门 v1 的全部 6 项 Blocker（B1–B6）、9 项 High（H1–H9）与 5 项 Medium（M1–M5）检视意见，补充全部显式文件清单与 fail-closed 边界契约。

## 0. 架构原则与零降级红线

1. **零静默覆盖丢失**：任何合并后的套件必须由静态守卫双向锁死覆盖集合精确相等（含负控），且 `architecture/guard-manifest.json`、`architecture/module-singleton-exceptions.json`（`rfc546`）、`rfc359-w5-t19f`、`rfc359-w5-t19d`、`OS_CORE_E2E_SPECS`（23 份）与 `rfc624-test-execution-contracts.test.ts` 保持 100% 合规，零增账本豁免。
2. **Fail-Closed 隔离**：凡涉及共享池放行（`withScopedEnv` / `useScopedEnv`、`allRouteMeta` 只读、精确单键字面量 `{ providers: ['sqlite'] }`、V3 deferred-FK 快速重置、`Rfc395FixtureGeneration` 长连接与脏表重置、`sourceMode: 'none'`、`sharedBasicTest` / `sharedCommitTest`），均附带运行期+静态双保险及对应负控测试。
3. **严格业务隔离边界**：不改动 `packages/backend/src/modules/collaboration/**` 等与并发 RFC-685/686/687/688/689 重叠的业务目录。唯一生产代码改动仅限于 `packages/backend/src/modules/intent/application/turnEngine.ts`（将已有 `liveTurnAborts.delete` 移入 `finally` 块，**零新增生产导出**，不碰 `rfc546` 账本）。

---

## 1. Track 1：P0 缓存修复 + Backend Core 隔离池收回 + Top-3 热点优化

### 1.1 T1a：修复 `release-sqlite-templates` 分片撞 key + 预缓存只读 `matrix-mock-opencode` + 定点 sentinel 重写 + `batchSize=3`

1. **分片独立模板缓存 key**（`.github/workflows/ci-work.yml`、`.github/workflows/backend-full-nightly.yml`）：
   - `hashFiles(...)` 覆盖影响 SQLite 基线构建的全部 7 组精确路径（**B1 补齐 `epoch1/**`\*\*）：
     - `packages/backend/tests/fixtures/release-upgrade/**`
     - `scripts/release-upgrade/**`
     - `packages/backend/db/migrations/**`
     - `packages/backend/src/platform/persistence/migration/epoch1/**`
     - `packages/backend/tests/helpers/releaseUpgrade/build.ts`
     - `packages/backend/tests/helpers/releaseUpgrade/effects.ts`
     - `packages/backend/tests/helpers/releaseUpgrade/data.ts`
   - key 按工作流档位与分片号隔离，彻底消除 8/16 分片不可变 key 冲突：
     - `ci-work.yml`: `release-sqlite-templates-v2-${{ runner.os }}-${{ runner.arch }}-bun-1.4.3-mig-s${{ matrix.shard }}of${{ matrix.shards }}-<hash>`（配 `restore-keys` 同 `(os, arch, mig, shard)` 前缀回退）
     - `backend-full-nightly.yml`: `release-sqlite-templates-v2-${{ runner.os }}-${{ runner.arch }}-bun-1.4.3-nightly-s${{ matrix.shard }}of${{ matrix.shards }}-<hash>`（配同 `(os, arch, nightly, shard)` 前缀回退）
   - **B1 决策（放弃跨 run 缓存 `buildExpectedCurrent`）**：由于 `oracle.ts` 对 `expected.rows` 同样执行 `normalizeSqlValue` 墙钟窗口校验 `[floor(built.startedAt/1000)*1000, Date.now()]` 且计算 `migrationExpectations` / `effects.ts`，本 RFC **不缓存 `expected-current.sqlite`**，100% 保留原 `buildExpectedCurrent` 实时重放与墙钟预言，消除一切假绿或窗口失配风险。
2. **跨 run 缓存只读 `matrix-mock-opencode`**（遵循 `rfc634` 不缓存 `aw-test-fixtures` 禁令；**H1 修正**）：
   - 新增测试环境变量 `AW_RELEASE_MOCK_OPENCODE_BINARY`（登记于 `docs/env-flags.md`）；
   - 工作流中独立使用 `actions/cache@v6` 缓存 `${{ runner.temp }}/aw-release-mock-opencode`，主 key 为精确内容哈希且**不设宽松 `restore-keys`**（防源码更新后跑旧二进制）：
     - `release-mock-opencode-bin-v1-${{ runner.os }}-${{ runner.arch }}-bun-1.4.3-${{ hashFiles('packages/backend/tests/fixtures/mock-opencode.ts', 'packages/backend/tests/helpers/releaseUpgrade/daemon.ts', 'bun.lock') }}`
   - miss 时单次执行 `bun build packages/backend/tests/fixtures/mock-opencode.ts --compile --target bun --outfile "$RUNNER_TEMP/aw-release-mock-opencode/matrix-opencode"`；
   - `packages/backend/tests/helpers/releaseUpgrade/daemon.ts` 的 `installMockRuntime` 检测到 `AW_RELEASE_MOCK_OPENCODE_BINARY` 存在且可执行时，直接将其只读绝对路径作为 `opencodePath` 返回（零 58×100MB 拷贝、零全文件 SHA-256），未设置时完整保留原本地编译回退路径。
3. **原子 `sha256` 绑定旁路 sentinel 重写缓存**（`packages/backend/tests/helpers/releaseUpgrade/build.ts`；**M1 修正**）：
   - `rewriteSqliteReleaseBaselineSentinel(dbPath, fromSentinel, toHome)` **严格保持原有 3 参数签名向后兼容**（不破 `rfc635:732,774`）；新增可选第 4 参数或内部辅助 `rewriteSqliteReleaseBaselineSentinelCached(dbPath, fromSentinel, toHome, cacheMeta)`；
   - 旁路元数据 JSON（与基线缓存文件同目录、按制品 `sha256` 绑定并校验 `schemaVersion`）记录命中 `<AW_HOME>` 的 `{ table, column, isWithoutRowid, pkCols }[]`，严格区分“已扫描且命中集合为空 `[]`”与“缺失/校验失败”；采用 `tmpPath` + `renameSync` 原子写入防分片内并发写破；任何元数据缺失、格式不符或 `sha256` 不一致均 fail-closed 回退全表扫描。
4. **调优 `shared-sqlite-release-matrix` 批大小**（`scripts/ci/run-backend-shard.ts`）：
   - `SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES` 由 `6` 调为 `3`，消除 Shard 1/5/7/8 单批 285–306s 队头阻塞；同步更新 `rfc690-ci-zero-loss-consolidation.test.ts` 的批切分断言（8 份文件拆为 3 批，每批 ≤ 3）。

### 1.2 T1b：Backend Core 隔离池收回（~245 份 isolated 回归共享池）

1. **`architectureReport.ts` 剥离 git CLI 壳（收回 24 份 / 152.4s）**：
   - 保留 `packages/backend/tests/architecture/architectureReport.ts` 原路径与全部纯 AST/报告导出不动；
   - 将依赖 `node:child_process` 的 `git()` 与 `readReportSource()`（及内部 `readCommittedArchitectureSource`）迁入新文件 `packages/backend/tests/architecture/architectureReportGitSource.ts`；
   - 更新调用方：`scripts/architecture-report.ts`、`packages/backend/tests/architecture/rfc376-report.test.ts`（同步将 `'architectureReportGitSource.ts'` 加入 `rfc376-report.test.ts:472–488` 模块导入边界白名单）及按需 `rfc370-committed-architecture-source.test.ts`（如引用 `readReportSource`）。
   - 收回精确清单（24 份）：
     - `architecture/rfc376-structural-guards.test.ts`, `architecture/rfc389-maintenance-worker-root.test.ts`, `architecture/rfc479-governance-gap-fill.test.ts`, `architecture/rfc546-module-singleton-exceptions.test.ts`, `architecture/rfc633-statistics-read-worker-entry.test.ts`, `rfc480-te-collaboration-public-lock.test.ts`, `rfc535`..`rfc542`, `rfc545`, `rfc547`, `rfc548`, `rfc551`, `rfc619`, `rfc649`, `rfc651`, `rfc652`, `rfc673`, `rfc677`。

2. **`turnEngine.ts` `finally` 收口 + `rfc668`/`rfc669`/`rfc671` 语料接入（收回 27 份 / 85s；B2 + H2 修正）**：
   - **B2 修正（零新增生产导出、零触碰 `rfc546` 账本）**：不新增 `resetTurnEngineForTest()`；在 `packages/backend/src/modules/intent/application/turnEngine.ts` 的 `runIntentTurn` `finally` 块增加 `if (liveTurnAborts.get(input.sessionId) === controller) liveTurnAborts.delete(input.sessionId)`，确保任何正常/异常返回后 `liveTurnAborts` 与 `intentSem`（已有 `finally { releaseSlot() }`）100% 释放。保留 `turnEngine.ts` 在 `MUTABLE_SINGLETON_FILES`（`rfc629:1125` 24 文件锁不动），按 `clarifyFollowupActivity.ts` / `agentLaunchReservation.ts` 同口径加入 `SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS`。核验 26 份收回文件中仅 3 份调用 `runIntentTurn`（`rfc234-turn-engine`、`rfc370-retained-reference-retirement`、`rfc370-system-agent-callers`），均完整 `await` 每一轮 turn，零悬空后台 turn。
   - **H2 修正（零改动 `modules/collaboration`）**：不修改 `collaborationClarifyDraftEventPublisher.ts`；在 `packages/backend/tests/rfc669-task-topic-owner-instance-boundary.test.ts:810–821` 改用 `const before = Date.now()` / `const after = Date.now()` 断言实发帧的整数 `ts` 落在 `[before, after]` 内，随后将末帧 `ts` 归一化为 `1_700_000_000_001` 与 `GOLDEN_TASK_FRAMES` 逐字比对（既消除 `Date.now = ...` 全局覆写，又真实校验生产 `Date.now()` 语义且零碰 `modules/collaboration`）。
   - 将 `rfc668`、`rfc669`、`rfc671` 的手工 `readdirSync` + `ts.createSourceFile` 迁至 `census.ts`（`backendUnits`），进入 `SQLITE_APP_CORPUS_CLUSTER_FILES`。

3. **`routeRegistry` 纯只读 `allRouteMeta()` 放行（收回精确 6 份；H3 修正）**：
   - 在 `backendBatchPurityAnalyzer.ts` 中，仅将对 `routeRegistry.ts` 的只读导出 `allRouteMeta` 从 `SQLITE_APP_BANNED_TEST_SYMBOLS` 移除，**继续严格禁止 `registerRoute` 与 `resetRouteMetaRegistry`**，并**保留 `routeRegistry.ts` 在 `MUTABLE_SINGLETON_FILES`**（保持 `rfc629:1433` 绿）。
   - 收回精确 6 份纯只读文件（调用 `resetRouteMetaRegistry()` 的 `rfc678` 等 12 份继续严格保持隔离）：
     1. `packages/backend/tests/architecture/rfc317-permission-domain-ownership.test.ts`
     2. `packages/backend/tests/architecture/rfc317-route-contract-oracle.test.ts`
     3. `packages/backend/tests/architecture/rfc319-endpoint-coverage.test.ts`
     4. `packages/backend/tests/architecture/rfc319-route-coverage.test.ts`
     5. `packages/backend/tests/architecture/rfc329-mcp-surface-guard.test.ts`
     6. `packages/backend/tests/rfc099-acl-endpoints-matrix.test.ts`
   - 在 `rfc629-ci-optimization-invariants.test.ts` 补齐正控（`allRouteMeta` 放行）与负控（`registerRoute` / `resetRouteMetaRegistry` 仍被拒绝）。

4. **`setDefaultTimeout` → 单用例第 3 参数超时（收回 37 份纯单项 + 13 份组合 = 50 份）**：
   - `backendBatchPurityAnalyzer.ts` 对 `setDefaultTimeout` 的禁令 **100% 保留不动**；
   - 批量将以下 37 份纯 `setDefaultTimeout` 违规文件与 13 份 `setDefaultTimeout + process-env-write` 组合文件中的模块级 `setDefaultTimeout(ms)` 替换为该文件内每条 `test(..., ms)` / `it(..., ms)`（以及按需 hook timeout），保留原超时阈值不变：
     - **37 份纯 `setDefaultTimeout`**：`architecture/rfc395-v1-frozen-source.test.ts`, `fusion-engine.test.ts`, `migration-0111-rfc223.test.ts`, `review-detail-render-rfc158.test.ts`, `rfc130-node-isolation.test.ts`, `rfc165-file-cache-key.test.ts`, `rfc310-pr3-adapter-runner.test.ts`, `rfc310-pr3-questions.test.ts`, `rfc310-pr3-requirement-materialize.test.ts`, `rfc310-pr4-orchestrator.test.ts`, `rfc310-pr5-analyze.test.ts`, `rfc310-pr5-answers-invalidation.test.ts`, `rfc310-pr5-delivery-chain.test.ts`, `rfc310-pr5-no-change.test.ts`, `rfc310-pr5-verification-runner.test.ts`, `rfc310-pr6-evidence-import.test.ts`, `rfc310-pr6-pipeline-chain.test.ts`, `rfc310-pr7-feedback-ledger.test.ts`, `rfc310-pr7-mr-care-chain.test.ts`, `rfc310-pr7b-crash-matrix.test.ts`, `rfc310-pr7b-handover.test.ts`, `rfc310-pr7b-reopen-generation.test.ts`, `rfc311-task-page-filtered-fastpath.test.ts`, `rfc319-fusion-manifest-merge-back.test.ts`, `rfc346-system-operations-contracts.test.ts`, `rfc349-logical-database-artifact.test.ts`, `rfc349-postgresql-schema.test.ts`, `rfc359-w21-task-page-non-view-inline-conformance.test.ts`, `rfc359-w5hn-workflow-route-launch-provider-parity.test.ts`, `rfc359-w9-retry-rollback-parity.test.ts`, `rfc370-digital-employee-invalid-body.test.ts`, `rfc370-employee-input-content.test.ts`, `rfc370-m2-plugin-generations.test.ts`, `rfc370-purpose-published-bindings.test.ts`, `rfc370-purpose-root-content.test.ts`, `routes-inventory.test.ts`, `scheduler-audit-s10-async-transaction-decorative.test.ts`。
     - **13 份 `setDefaultTimeout + process-env-write` 组合**：`clarify-inline-isolated-parity.test.ts`, `rfc130-merge-agent-scheduler.test.ts`, `rfc213-pending-restore.test.ts`, `rfc218-agent-launch-ports.test.ts`, `rfc223-pr9-cross-tenant-adversarial.test.ts`, `rfc243-call-workgroup.test.ts`, `rfc306-scheduler-branch.test.ts`, `rfc310-pr6-evidence-read.test.ts`, `rfc372-task-engine.test.ts`, `scheduler-clarify-inline.test.ts`, `scheduler-cross-clarify-dispatch.test.ts`, `scheduler-rfc040-wrapper-await.test.ts`, `scheduler.test.ts`。

5. **Fail-Closed `withScopedEnv` / `useScopedEnv` 通道（收回 142 + 13 = 155 份安全文件；H4 修正）**：
   - 新增 `packages/backend/tests/helpers/scopedEnv.ts`（列入 `SQLITE_APP_AUDITED_SUPPORT_FILES` 与 `SHARED_BATCH_AUDITED_SUPPORT_FILES`），提供：
     - `withScopedEnv(patch, fn)`：在 `try/finally` 内精确保存/还原每个 key（原为 `undefined` 则 `delete`），追踪 `activeWithScopedEnvDepth`（运行期同样校验禁止保留键前缀）；
     - `useScopedEnv()`：返回 `{ set(key, value), unset(key), apply(patch), restore() }`，内部将当前实例注册到活跃列表，并自动挂接幂等 `afterEach(() => restore())`；同时导出 `restoreAllUseScopedEnv()` 与 `getActiveWithScopedEnvDepth()` 供 `setup.ts` 调度。
   - **H4 运行期钩子顺序修正（`packages/backend/tests/setup.ts`）**：
     - 因 `setup.ts` 通过 `bunfig.toml:4` 预加载，其 `afterEach` 执行早于各测试文件内 `useScopedEnv()` 注册的 `afterEach`。因此在 `setup.ts` 的 `afterEach` 内严格按序执行：
       1. 断言 `getActiveWithScopedEnvDepth() === 0`（任何未 `await` 的悬空 `withScopedEnv` 立即抛错）；
       2. 主动调用 `restoreAllUseScopedEnv()`（`useScopedEnv` 自身的 `afterEach` 为幂等 no-op）；
       3. 执行既有 `restoreEnv(envAtTestStart)` 与 `sharedPoolResetFn()`。
   - **H4 静态 AST 门禁修正（`backendBatchPurityAnalyzer.ts`）**：
     - 保留全部既有裸 `process.env.*` 写删禁令 100% 不动；
     - 精确限定调用位置与形态：
       1. `useScopedEnv()` **仅允许**在模块顶层或 `describe` 体作为独立 `const <ident> = useScopedEnv()` 声明（禁止在 `test`/`it`/`beforeAll`/`afterAll` 调用，禁止解构或别处传递别名逃逸）；
       2. `<ident>.set(key, val)` / `<ident>.unset(key)` / `<ident>.apply(patch)` 与 `withScopedEnv(patch, fn)` **仅允许**在 `test`/`it`/`beforeEach`/`afterEach`（含其内部声明的嵌套函数，禁止模块顶层与 `beforeAll`/`afterAll` 直接调用）内调用；
       3. 强制所有 key 必须为编译期字符串字面量（禁止计算属性、spread、变量 key、动态对象表达式）；
       4. 静态拒绝全部保留环境变量前缀与精确键：
          - 保留前缀：`AW_TEST_`、`AGENT_WORKFLOW_TEST_`、`AW_RELEASE_`、`AW_BACKEND_CLI_`、`AW_OP_SOURCE_`、`AW_V3_HISTORY_`、`RFC357_`、`RFC359_`、`BUN_`、`NODE_`；
          - 保留精确键：`CI`、`TZ`、`TMPDIR`、`TMP`、`TEMP`、`HOME`、`PATH`；
       5. 文件内若存在 `test.concurrent` / `describe.concurrent` 或未受 `scopedEnv` 约束的别名导入则静态拒绝。
   - **目标迁移清单（155 份安全文件；2 份改写保留键者严格保持隔离）**：
     - **保持隔离（2 份）**：`plugins-http.test.ts`（写 `PATH`）、`runtime-claude-capture.test.ts`（写 `HOME`）；
     - **目标迁移（142 份纯 `process-env-write` + 13 份 `comboTimeoutEnv` = 155 份）**：除上述 2 份外，涵盖经脚本核验的全部 142 份 `onlyProcessEnv`（`admin-only-gate.test.ts` 至 `worktree-files-proxy.test.ts`，其中 1 份经 `fixtures/mock-opencode-legacy-mission.ts` 若仍由 fixture 直接写 `process.env` 则同步改为传 `env` 选项或留隔离）及上述 13 份 `comboTimeoutEnv`。
   - 在 `rfc629-ci-optimization-invariants.test.ts` 补齐正控（`useScopedEnv` / `withScopedEnv` 合法用法）与全套负控（改写 `AW_TEST_PROVIDERS` / `PATH` / `HOME` / `AW_RELEASE_*`、变量 key、spread、`beforeAll` 调用、模块顶层调用、配合 `test.concurrent`）。

### 1.3 T1c：Core Top-3 单文件热点瘦身

1. **`packages/backend/tests/architecture/transactionEffects.ts` & `rfc629-shared-program-guards.test.ts`（59.5s → ~25–30s；H5 修正）**：
   - `sitesByDeclaration` 前置复用 type-checker 驱动的 `isCallableParameter(parameter)` 过滤，跳过无 callable 参数函数的函数体遍历（数学 100% 语义等价）；
   - Step 3 反向图构造将 `bindings(fn)` 移入 `if (direct !== null)` 内部（worklist 按需调 `bindings(fn)`），消除 ~98% 无谓的 `getContextualType`；
   - **H5 修正**：在 `rfc629-shared-program-guards.test.ts` 中，backend 与 frontend 的 `ts.CompilerHost` **仅共享不可变磁盘文件文本与存在性缓存（`readFile` / `fileExists`）**，**绝不跨 `ts.Program` 共享已绑定/可变的 `ts.SourceFile` 实例**。
2. **`packages/backend/tests/rfc690-ci-zero-loss-consolidation.test.ts`（43.4s → <5s）**：
   - 将 T2c 的全仓 8 表 `computeBackendSharedPools(REPO_ROOT)` 一致性比对移入 `rfc629-ci-optimization-invariants.test.ts`（直接复用其已解析 AST 与缓存，省 ~35s 重复扫描），`rfc690` T2c 改为验证 `renderBackendSharedPoolModule` 渲染器契约与合成池输入；
   - 将纯函数 `resolveBackendCliCommand` 从 `packages/backend/tests/helpers/releaseUpgrade/daemon.ts` 抽入 `packages/backend/tests/helpers/releaseUpgrade/cliCommand.ts`（`daemon.ts` re-export 保持兼容），解除 T8 对 `child_process`/`Bun.spawn` 的传递依赖。
3. **`packages/backend/tests/rfc630-observation-performance.test.ts`（41.8s → ~22–28s + 收回 `SQLITE_INMEMORY_BATCH_POOL`；M2 修正）**：
   - **M2 修正**：`backendBatchPurityAnalyzer.ts` 在 `analyzeSqliteInMemoryBatchPurity`（及 `analyzeSqliteAppBatchPurity`）中**仅**放行精确单键字面量对象 `{ providers: ['sqlite'] }`（严格拒绝额外键如 `sqliteMigrationsFolder` / `resetBetweenTests`、拒绝 `'postgresql'`、拒绝变量/计算属性/spread，在 `rfc629` 增补正负控）；
   - 增大 `packages/backend/tests/helpers/statisticsOracle.ts` 测试填充批量投影步长（严格保持 `BENCHMARK_UNITS = 2_000`、`SCALING_LIMIT = 8`、`SCALING_ROUNDS = 5` 与产物 DB 状态 100% 字节等价）。

---

## 2. Track 2：E2E 共享 Daemon 扩容 + Sweep 族提速 + `OS_CORE` macOS 加速

### 2.1 T2a：第二批默认 `basic` E2E 迁入 `sharedBasicTest`（+50 份：29 Tier A PR + 13 Tier B PR + 8 Nightly）

- **29 份 Tier A PR spec 精确清单**（直接迁至 `sharedBasicTest`，采用 `WeakMap<DaemonHandle>` 幂等播种）：
  1. `e2e/main.spec.ts` (**OS_CORE**; `e2e-fixture-task` 加 spec 前缀避免与 `review.spec.ts` 同名)
  2. `e2e/focus-ring-clip.spec.ts`（见 T2b）
  3. `e2e/task-wizard.spec.ts`
  4. `e2e/collab-multi-user.spec.ts`
  5. `e2e/rfc099-ownership-acl.spec.ts`
  6. `e2e/config-package-import.spec.ts`
  7. `e2e/review.spec.ts`
  8. `e2e/rfc324-graded-grants.spec.ts`
  9. `e2e/rfc330-digital-employee-acl.spec.ts`
  10. `e2e/rfc247-api-docs-page.spec.ts`
  11. `e2e/agent-authoring.spec.ts`
  12. `e2e/memory-distill-gating.spec.ts`
  13. `e2e/task-lifecycle-gates.spec.ts`
  14. `e2e/tour-spotlight.spec.ts`
  15. `e2e/session-invalidation.spec.ts`
  16. `e2e/memory-manual-create-edit.spec.ts`
  17. `e2e/rfc372-category-configuration.spec.ts`
  18. `e2e/agent-import.spec.ts`
  19. `e2e/auth-isolation.spec.ts`
  20. `e2e/rfc338-maintenance-settings.spec.ts`
  21. `e2e/rfc223-tenant-identity.spec.ts`
  22. `e2e/settings-outcome-unknown.spec.ts`
  23. `e2e/fusion-access.spec.ts`
  24. `e2e/event-automation-guards.spec.ts`
  25. `e2e/memory-access.spec.ts`
  26. `e2e/event-response-rules.spec.ts`
  27. `e2e/account-profile.spec.ts`
  28. `e2e/skill-lifecycle.spec.ts`
  29. `e2e/git-protocols.spec.ts`

- **13 份 Tier B PR spec 精确清单（含 H6 + M3 状态收尾修正）**：
  1. `e2e/workflow-editor-inspector.spec.ts` + 2. `e2e/workflow-editor.spec.ts`：**H6 修正**——`e2e/helpers/workflowEditor.ts` 改为模块级 `WeakMap<DaemonHandle, { agentAId: string; workflowSequence: number }>` 按 daemon 维度共享幂等 agent 播种与单调递增 `workflowSequence`（彻底消除两文件同 worker 撞 `w2-3-editor-workflow-1` HTTP 409），`workflow-editor-inspector.spec.ts` 主题切 dark 加 `try/finally` 恢复 `'light'`；
  2. `e2e/a11y-observability-light.spec.ts` + 4. `e2e/a11y-observability-dark.spec.ts`：`e2e/helpers/a11yObservability.ts` 用 `WeakMap<DaemonHandle>` 缓存 `seedObservationScopes`，`-dark` 切主题放入 `try/finally` 必恢复 `'light'`（保留两文件拆分与 `page.goto` 模板字面量）；
  3. `e2e/rfc305-user-permissions.spec.ts`、6. `e2e/mcp-runtime-playground.spec.ts`、7. `e2e/rfc229-workgroup-message-quotes.spec.ts`、8. `e2e/rfc225-workgroup-autosave.spec.ts`：所有 `'dark'` 主题切换统一纳入 `try/finally` 还原 `'light'`；
  4. `e2e/rfc232-owner-list.spec.ts`：**M3 修正**——在 `afterAll` 既还原 admin 原 `displayName`，又禁用/删除测试创建的 `enabled: true` 定时任务，防止后台误触发；
  5. `e2e/settings-save-receipt.spec.ts`：在 `finally` 用 `PUT /api/config` 精确还原 `webhookDeliveryBodyRetentionDays`；
  6. `e2e/rfc298-webhook-task-source-link.spec.ts`、12. `e2e/lifecycle-diagnose.spec.ts`、13. `e2e/diagnose-repair.spec.ts`：仅按自有 `taskId` 执行 `runSqlite`（含 `busy_timeout=5000`），确保 agent/workflow 命名唯一并 `afterEach` 清理。

- **8 份 Tier A `@nightly` spec 精确清单**：
  1. `e2e/scheduled-task-firing.spec.ts`
  2. `e2e/rfc319-mcp-management.spec.ts`
  3. `e2e/rfc319-resource-management-rest.spec.ts`
  4. `e2e/rfc319-workgroup-acl.spec.ts`
  5. `e2e/rfc319-workgroup-editor.spec.ts`
  6. `e2e/rfc319-workflow-inspector-and-packages.spec.ts`
  7. `e2e/rfc319-task-wizard.spec.ts`
  8. `e2e/task-feedback-distill.spec.ts`（保留 L270 按自有 task 过滤）

- **5 份 Tier C PR spec 严格保持隔离**：`e2e/a11y.spec.ts`、`e2e/nav-redesign.spec.ts`、`e2e/system-mocks.spec.ts`、`e2e/oidc-provisioning-refusals.spec.ts`、`e2e/identity-credentials.spec.ts`。

### 2.2 T2b：Sweep 族专项提速（H7 + M3 修正）

- `e2e/ux-consistency.spec.ts`（**M3 修正**）：完整迁入 `sharedBasicTest` 替代 `uxLightEnv` 与 `statefulDaemon`（零 `startDaemon(`）；WeakMap 幂等播种时显式 `setDaemonTheme(daemon, 'light')`（覆盖 `sharedBasicTest` 默认 `'system'`）；Block 2（`mode: 'serial'`）中修改 `statefulAgentId` 运行时、语言（`zh-CN`）与主题（`dark` / `system`）全部在 `afterEach` / `try/finally` 严格还原 `'light'`、`'en-US'` 与默认运行时。
- `e2e/a11y.spec.ts`（保持独立空库 daemon；**H7 修正**）：
  - 1 个未认证 `BrowserContext` 扫 `/auth`；
  - 1 个独立已认证 `BrowserContext` 专跑 `/onboarding`（因为 L124–126 点击 `guide-start-first-task` 会向 `localStorage` 写入 `aw-tour` / `aw-tour-seen='1'` 挂载 `<div className="spotlight-tour">` 遮罩，独立 Context 100% 杜绝污染其他 8 个只读路由）；
  - 1 个共享已认证 `BrowserContext` 托管 3 个可复用 `Page` worker 扫其余 8 个只读路由（消除 7 次冷 Vite bundle 加载）；
  - 完整保留所有 `page.goto(\`${daemon.baseUrl}...\`)`模板字面量供`rfc319-ui-sweep-coverage.test.ts` 静态扫描。
- `e2e/focus-ring-clip.spec.ts`：迁入 `sharedBasicTest` + test 7 惰性播种 + `darwin` `routeWorkerCount` 由 `4` 改为 `2`（保留 `const ROUTES`、主标题与 `skip` 计数 100% 不动）。

### 2.3 T2c：`OS_CORE` macOS 加速（保留全部 23 文件名与 `rfc624` 锁）

- 新增纯 Node 兼容的 `e2e/shared-commit-fixture.ts`（`sharedCommitTest`，`stubMode: 'commit'`、`scope: 'worker'`、`timeout: 120_000`、`auto: true` `_routeJournalFlush`），迁移 `e2e/commit-push.spec.ts` 与 `e2e/commit-push-rejection.spec.ts`；
- `e2e/rfc319-worktree-and-commit.spec.ts`：将 PR 阶段 2 个 `slow` daemon（`runDaemon` + `failDaemon`）合为 1 个 `runtime-scenario` daemon（0 标题变更、0 `rfc624` 锁冲突）；
- `e2e/helpers/rfc294WebhookRuntimeFailures.ts` 与 `e2e/helpers/runtimeScenarioMatrix.ts`：仅收紧 macOS（`process.platform === 'darwin'`）超时空等常数（`NODE_TIMEOUT_MS` 10s→6s、`TIMEOUT_TERMINATION_DELAY_MS` 6s→3.5s、`RUNTIME_SCENARIO_TIMEOUT_MS` 8s→5s，Windows 与 Linux 不动）；
- 保持 `e2e-macos` `AW_E2E_WORKERS: '3'`。

---

## 3. Track 3：Migration 套件合并与 V2/V3 PG Harness 加速

### 3.1 T3a：切断 `frozenValues` 传递 PG 依赖 + 保留 `rfc398AutoUpgradeResume.ts` SQLite 主体 + 18 份 SQLite Resume 合并为 6 份（B3 + H8 修正）

- **B3 根治传递 PG 传染**：
  1. 将纯函数 `frozenValues`（仅依赖 `@/platform/persistence/migration/epoch1/definitions`，`usesPg: false`）抽至 `packages/backend/tests/helpers/rfc395V2/frozenValues.ts`（`contentFixtures.ts` 原位 `export { frozenValues } from './frozenValues'` 保持向后兼容），并将 `rfc398AutoUpgrade.ts` 与 `rfc398AutoUpgradeResume.ts` 改从 `./rfc395V2/frozenValues` 导入（同步解锁 `rfc398-start-auto-upgrade*.test.ts` 一并退出 PG 误判）。
  2. **保留 SQLite resume 主体（含第 106 行 `new Database(...)` 与 `RESUME_POINTS` / `POSTGRESQL_RESUME_POINTS`）在原文件 `packages/backend/tests/helpers/rfc398AutoUpgradeResume.ts`**，仅移除其中的 PG import（`rfc398AutoUpgradePostgresql` / `rfc398Postgresql`），将 `registerPostgresqlResumePoint` 迁至新文件 `packages/backend/tests/helpers/rfc398AutoUpgradeResumePostgresql.ts`（0 处 `new Database`）→ **100% 零触碰 `rfc359-w5-t19f:111` 账本**。
- **H8 优化：18 份 SQLite Resume 合并为 6 份阶段族文件（每份精确 3 个 point，避免单文件长尾超时）**：
  1. `rfc398-auto-upgrade-resume-discovery.test.ts`：`['intent', 'discovered', 'plan']`
  2. `rfc398-auto-upgrade-resume-freeze.test.ts`：`['refused', 'phase-frozen', 'conversion-finished']`
  3. `rfc398-auto-upgrade-resume-activation.test.ts`：`['phase-validated', 'awaiting-approval', 'phase-activated']`
  4. `rfc398-auto-upgrade-resume-verify-failure.test.ts`：`['phase-verified', 'failure-source-changed', 'verify-failed']`
  5. `rfc398-auto-upgrade-resume-acceptance.test.ts`：`['acceptance-unpublished', 'acceptance-published', 'acceptance-referenced']`
  6. `rfc398-auto-upgrade-resume-rollback.test.ts`：`['acceptance-journal-failed', 'rollback-retired', 'rollback-pointer-restored']`
  - 全部 6 份自动归入 `PURE_SQLITE_MIGRATION_TEST_FILES`（彻底退出 `--pg-workers=3` 队列）。
  - `registerResumePoints(points)`：显式设置 `beforeAll(..., 600_000)`，使用有界并发池 **`concurrency = 3`**（每 victim 独立 `appHome`），对每个 `(point, victim)` 用 `try/catch` 将结果/异常写入 `outcomes` Map 保留单用例精确错误归因，并维护活跃 `Set<AutoUpgradeFixture>` 在 `afterAll` 强制调用 `close()` 防止超时残留子进程。
  - 保留 3 份 PG resume 文件不动（零触碰 `ci-backend-timing-refresh.test.ts:375` 与 `root-test-entrypoint.test.ts:422`）；更新 `rfc398-split-test-coverage.test.ts` 支持 `registerResumePoints([...])` 与 `registerPostgresqlResumePoint(...)` 并强校验精确 18 SQLite + 3 PG 不重不漏（含负控）。

### 3.2 T3b：11 份 `rfc395-q3-phase-*` 合并为 3 份复合套件（4 + 4 + 3；B4 修正）

- 在 `packages/backend/tests/helpers/rfc395Q3PhaseBoundary.ts` 新增 `describeQ3PhaseBoundaries(phases)`：
  - **B4 超时与锁修正**：`describeQ3PhaseBoundaries` 使用 `beforeAll(..., 420_000)` 支撑 16 用例（8 波 PG）流水线执行；保留单阶段 `describeQ3PhaseBoundary` 的 `beforeAll(..., 180_000)` 不动（100% 保持 `rfc690:693` 绿）。
- 删除原 11 份单阶段文件，新建 3 份平衡复合文件：
  1. `rfc395-q3-phase-early.test.ts`：`['discovered', 'planned', 'quiescing', 'frozen']`
  2. `rfc395-q3-phase-conversion.test.ts`：`['backed-up', 'converting', 'validated', 'activation-prepared']`
  3. `rfc395-q3-phase-activation.test.ts`：`['activated', 'verified', 'completed']`
- **B4 补齐全部 4 处 PG 守卫识别 `describeQ3PhaseBoundaries`**（并补负控）：
  - `packages/backend/tests/helpers/backendBatchPurityAnalyzer.ts`（第 796 行、第 1656 行）
  - `packages/backend/tests/architecture/rfc629-ci-optimization-invariants.test.ts`（第 1280 行、第 3164 行）
  - `packages/backend/tests/rfc627-backend-shard-planner.test.ts`（第 53 行、第 69 行）
- 同步更新 `packages/backend/tests/rfc395-ci-partitions.test.ts` 支持 `describeQ3PhaseBoundaries([...])` 并强校验精确覆盖全部 11 个 `EPOCH_SWITCH_PHASES`（含负控）。

### 3.3 T3c：V2/V3 PG Harness 重置加速（B5 + H8 + M4 修正；零触碰 `rfc359-w5-t19f` / `t19d`）

1. **V3 Target Deferred-FK 快速卸载 + 先复验再 TRUNCATE**（`packages/backend/tests/helpers/rfc395V3Harness.ts`；**M4 修正**）：
   - 在 `convBaseline` 中补存 `baselineFkConstraints: ReadonlySet<string>`（`agent_workflow` schema 下基线 `contype = 'f'` 的 `table.conname` 集合）；
   - 重置路径严格按序执行：
     1. 先比对 `currentSchemaHistoryHash === convBaseline.schemaHistoryHash`（不等即直接回退全库重克隆）；
     2. 若 `currentDdl.ddlFingerprint !== convBaseline.ddlFingerprint`，查询当前 `agent_workflow` 下所有不在 `convBaseline.baselineFkConstraints` 中的 `contype = 'f'` 外键并在单事务内 `ALTER TABLE ... DROP CONSTRAINT IF EXISTS ...`；
     3. **先 fail-closed 复验** `computePgDdlFingerprint(pool) === convBaseline.ddlFingerprint`，完全一致才继续执行 TRUNCATE，任何不符立即回退全库 `DROP/CREATE DATABASE TEMPLATE`。
2. **`Rfc395FixtureGeneration` 内容寻址 baseline 缓存 + 长连接池复用（含会话态清洁校验）+ 脏表与脏序列定点 TRUNCATE**（`packages/backend/tests/helpers/rfc395FixtureGeneration.ts` + `rfc395R2Harness.ts`；**B5 + H8 修正**）：
   - **B5 缓存键修正**：进程级 `capturePgTruncateBaseline` 缓存**仅**对满足 `canUseSharedClusterTemplate(key)`（`key.startsWith('sha256:')`）的内容寻址模板生效，缓存键包含 `(sourceUrl host:port, key)` 且同时缓存 `null` 结果（非内容寻址 key 如 `'baseline'` 绝不跨套件缓存）；同时将 `capturePgTruncateBaseline` 的 ~105 次串行 `SELECT 1 LIMIT 1` 改为单条基于 `pg_relation_size(c.oid) > 0` + 必要非空核验查询。
   - **B5 严禁 TRUNCATE `agent_workflow_meta`**：保持 `current.metaHash === baseline.metaHash` 检查，任何不一致直接 fail-closed 回退全库重克隆，绝不 TRUNCATE meta 表。
   - **B5 脏表 + 脏序列 + 分区表处理**：复刻 `rfc395V3Harness.ts:1201–1258`，除 `pg_relation_size(c.oid) > 0`（对 `relkind = 'p'` 分区父表保守视作脏表）外，同步查询 `pg_sequences`（`last_value, is_called`），将有脏序列的所属表纳入 `TRUNCATE ... RESTART IDENTITY CASCADE`，对无属主脏序列执行 `ALTER SEQUENCE ... RESTART`。
   - **H8 长连接池安全复用**：仅在 `resetStrategy === 'truncate'` 且目标 key 与上次 `templateKey` 一致时在 `afterEach` 保留连接池（`clone` 策略语义 100% 不变）；下次 `reset(key)` 复用前，执行健康与会话清洁检查（池未关闭、`DISCARD ALL`、零 `pg_class` 临时表 `relpersistence = 't'`、零会话级 `pg_locks` advisory lock），任何异常或非默认态均 fail-closed 关闭并重建连接池；在 `rfc395-ci-fixture-lifecycle.test.ts` 增补负控单测覆盖临时表/advisory lock/显式 `runtime.close()`。
3. **消除 11 份纯 target-only V3 套件的冗余 V2 源库建删 + 补齐纯 `'head'` 套件**（**B6 显式清单**）：
   - 在 `R2FixtureOptions` / `V1FixtureOptions` 新增 fail-closed 选项 `sourceMode?: 'eager' | 'none'`（默认 `'eager'`）：当 `sourceMode: 'none'` 时，`beforeEach` 跳过 `generation.reset()`（零 PG 源库分配/删除），且任何对 `h.sourceHarness` / `native` / `sqlite` / `runtime` / `pool` / `install` 的访问立即抛出明确错误。
   - 对经逐文件核验 **0 处源库调用**的精确 11 份 V3 target-only 文件传入 `{ sourceMode: 'none' }`：
     1. `packages/backend/tests/rfc349-postgresql-logical-target-finalization.test.ts`
     2. `packages/backend/tests/rfc395-epoch2-copy-batched-chunks.test.ts`
     3. `packages/backend/tests/rfc395-provider-move-recovery.test.ts`
     4. `packages/backend/tests/rfc395-v3-native-connection.test.ts`
     5. `packages/backend/tests/rfc395-v3-postgresql-target-preflight.test.ts`
     6. `packages/backend/tests/rfc626-finalize-dangling.test.ts`
     7. `packages/backend/tests/rfc626-sink-load-rejection.test.ts`
     8. `packages/backend/tests/rfc626-target-retire.test.ts`
     9. `packages/backend/tests/rfc626-trace-resolutions.test.ts`
     10. `packages/backend/tests/rfc626-validation-reconciliation.test.ts`
     11. `packages/backend/tests/rfc637-meta-store-scan.test.ts`
   - 对经核验纯 `'head'` 源库块 `packages/backend/tests/rfc395-boot-url-conversion.test.ts`（第 1 个 `describeV2Providers` 块）传入 `{ initialSourceVersion: 'head' }`（`epoch1-permission-text-backup.test.ts`、`rfc395-v2-integration-sources.test.ts`、`rfc395-v3-template-and-truncate-parity.test.ts` 涉及非 head 版本或自管 `Rfc395FixtureGeneration`，严格保留原状）。

---

## 4. Track 4：Frontend `dom-isolated` → `dom-shared` + Docs & RFC-691 回归锁

### 4.1 T4a：精确 11 份 `dom-isolated` → `dom-shared`（B6 + M5 修正）

以下精确 11 份经 AST 核实为非 `vi.mock`、非直接/传递 WS 单例、非测试基础设施自测的测试文件，改用 `vi.spyOn` / `vi.stubGlobal` / `beforeEach` / `setProperty`+`afterEach` 后从 `packages/frontend/vitest.config.ts` 的 `domIsolatedFiles` 迁入 `dom-shared`（`dom-isolated` 140 → 129，严格守住 `>= 100` 双锁；`test-harness-isolation.test.ts`、`unexpected-network-guard.test.ts` 及全部 10 份单例/WS 测试严格留在 `dom-isolated`）：

1. `packages/frontend/tests/clipboard-copy-text.test.ts`
2. `packages/frontend/tests/token-create-dialog.test.tsx`
3. `packages/frontend/tests/workgroup-room-lib.test.ts`
4. `packages/frontend/tests/use-popover-position.test.ts`
5. `packages/frontend/tests/use-resolved-theme.test.tsx`
6. `packages/frontend/tests/dialog-nested.test.tsx`
7. `packages/frontend/tests/plantuml-block.test.ts`
8. `packages/frontend/tests/employee-capability-panorama-active.test.tsx`
9. `packages/frontend/tests/responsibility-swimlane-auxiliary-cards.test.tsx`
10. `packages/frontend/tests/rfc616-employee-panorama-heat.test.tsx`
11. `packages/frontend/tests/workgroup-room.test.tsx`

### 4.2 T4b：Docs、RFC-691 守卫锁与池同步（H9 修正）

- 更新 `docs/env-flags.md` 登记 `AW_RELEASE_MOCK_OPENCODE_BINARY`；
- 新增 `packages/backend/tests/rfc691-ci-deep-consolidation.test.ts`（覆盖 Track 1–4 全部正控与负控），按 **H9** 同步登记于全部 3 份契约清单：
  - `BACKEND_TEST_META_GUARD_FILES`（`scripts/ci/classify-ci-changes.ts`）
  - `BACKEND_E2E_CONTRACT_TESTS`（`scripts/ci/run-backend-frontend-contract-tests.ts`）
  - `BACKEND_FRONTEND_CONTRACT_TESTS`（`scripts/ci/run-backend-frontend-contract-tests.ts`，因检查 `packages/frontend/vitest.config.ts`）
- 执行 `bun run sync:backend-pool` 保持 `scripts/ci/backend-shared-pool.ts` 8 表与实测 AST 100% 同步。
