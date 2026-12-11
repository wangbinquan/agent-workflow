# RFC-691 Proposal: 后 RFC-690 CI 深度用例合并与隔离池收回

## 1. 背景与实测基线

RFC-690 已将全量 CI（含 8 个迁移分片）从 15–20+ 分钟压至 **8m 07s**（[Run 48717670940](https://github.com/wangbinquan/agent-workflow/actions/runs/48717670940)），并将 macOS runner 从 3 台收敛为 1 台。但基于最新回填的实测基线与 Run `48717670940` 逐作业日志，仍存在四类清晰的高收益、零防护降级优化空间：

1. **迁移链路（当前 Full CI #1 瓶颈：464s / 7m 44s）**：
   - `release-sqlite-templates-v1` 在 8 个迁移分片与 16 个夜间分片间共用同一个不可变 `actions/cache@v6` 主 key，导致仅首个完成的分片保存了其 ~7 个版本模板，其余 ~50 个 SQLite 基线模板每次 CI 永久 miss；同时 `matrix-mock-opencode` 未跨 run 缓存且每份 SQLite matrix（58 份）都执行 ~100MB 拷贝 + 全文件 SHA-256（累计 5.8 GB 磁盘写/哈希）；`rewriteSqliteReleaseBaselineSentinel` 每次命中缓存后仍扫描 1,000+ 空列；`shared-sqlite-release-matrix` `batchSize=6` 造成 Shard 1/5/7/8 单 worker 队头阻塞。
   - 18 份纯 SQLite `rfc398-auto-upgrade-resume-*` 因 `rfc398AutoUpgradeResume.ts` 顶层静态导入 PG helper 以及经 `contentFixtures.ts` 传递导入 `rfc395V2Harness` → `rfc395R2Harness`，被误判 `usesPg=true` 挤占 `--pg-workers=3` 队列；且 11 份 `rfc395-q3-phase-*`（1,110s）各自重建完全相同的只读 PG `'head'` 源库。
   - `describeV3Providers` 的 `installTargetFromTemplate` 因 finalize/validate 挂载延迟外键导致 `ddlFingerprint` 必然失配、100% 退化为全库 `DROP/CREATE DATABASE`；`Rfc395FixtureGeneration` 每条用例销毁重连 PG pool 并全量 TRUNCATE 全部 ~105 张表；且 11 份纯 target-only V3 套件每条用例都为未使用的 V2 源库执行 `DROP/CREATE DATABASE`。
2. **E2E 链路（当前 Standard CI #1 瓶颈：`e2e-macos` 420s / 7m 00s；Linux 274s）**：
   - 全仓仍有 42 份经审计安全的 PR 默认 `basic` spec（29 份 Tier A + 13 份 Tier B，含 `OS_CORE` `main.spec.ts`、Linux 最重 `workflow-editor-inspector.spec.ts` 77.9s 等，合计 715s Linux）与 8 份 `@nightly` 默认 spec 尚未迁入 `sharedBasicTest`。
   - Sweep 族中 `ux-consistency.spec.ts` 在 `parallel` 模式下触发 2–5 个私有 daemon；`a11y.spec.ts` 逐路由冷建 10 个 `BrowserContext` 重载前端 bundle；`focus-ring-clip.spec.ts` 在 3 vCPU macOS 上开 6 个并发 CDP 标签页导致耗时飙至 97.8s。
   - `OS_CORE` 中 `commit-push.spec.ts` + `commit-push-rejection.spec.ts` 可共用 worker-scoped `sharedCommitTest`；`rfc319-worktree-and-commit.spec.ts` PR 可由 2→1 daemon；`rfc294-webhook-runtime-failures` / `runtime-scenario-matrix` 在 macOS 的超时空等余量过高（合计 96s 空等）。
3. **Backend Core 4 分片（当前 323s / 5m 23s）**：
   - 583 份 `isolated` 文件仅占 20% 数量却吞掉 51% 耗时（2,214s）：其中 `architectureReport.ts` 含 `child_process` 拉下水 24 份架构测试（152s）；`turnEngine.ts` 拉下水 26 份（70s）；纯只读 `allRouteMeta()` 拉下水 6 份；`setDefaultTimeout` 单项违规 37 份（125s）；非保留键 `process-env-write` 单项违规 142 份 + `setDefaultTimeout` 组合 13 份（共 155 份，~485s）；Top 3 单文件（`rfc629-shared-program-guards` 59.5s、`rfc690` 43.4s、`rfc630-observation-performance` 41.8s）存在可精准消除的算法/重复扫描浪费。
4. **Frontend Vitest（182s）**：
   - 140 份 `dom-isolated` 中有 11 份非 `vi.mock`、非单例、非测试夹具自测的测试可无损迁入 `dom-shared`（仍严格保持 `dom-isolated = 129 >= 100` 双锁）。

## 2. 目标与不可违背约束

- **零防护降级**：100% 保留所有断言、负向控制、全部 23 份 `OS_CORE_E2E_SPECS` 文件名与能力账本、全部 58 份 SQLite + 7 份 PG release-upgrade 覆盖、全部 11 个 Q3 phase 与 21 个 auto-upgrade resume 崩溃点、零改动 `architecture/guard-manifest.json`、零增 `rfc546` / `rfc359-w5-t19f` / `rfc359-w5-t19d` 账本。
- **目标收益**：
  - Standard CI wall-clock：**7m 00s → ~3.5–4.5m**
  - Full CI wall-clock（含 8 迁移分片）：**8m 07s → ~4.5–5.5m**
  - 总 runner-minutes 再降 **30%–45%**。

## 3. 非目标

- 不删减任何历史版本测试、不降级任何 E2E 能力覆盖、不缓存 `expected-current.sqlite` 以避免绕过或削弱 `oracle.ts` 墙钟窗口与 `migrationExpectations` 校验、不把 `e2e-macos` 盲目扩到 4 worker（避免 3 vCPU 抖动）、不触碰 `packages/backend/src/modules/collaboration/**` 等并发 RFC 业务目录。
