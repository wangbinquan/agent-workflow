# RFC-696 Proposal: 后 RFC-691 CI 三波零防护降级调度优化、夹具共享与用例合并

- **Status**: In Progress
- **Date**: 2026-12-11
- **Predecessors**: [RFC-690](../RFC-690-ci-zero-loss-consolidation-and-throughput/proposal.md), [RFC-691](../RFC-691-ci-deep-consolidation-and-isolation-recovery/proposal.md)

## 1. 背景与实测瓶颈

RFC-690 与 RFC-691 将 Full CI 从 15–21 分钟压降至 8–9 分钟、Standard CI 压降至 5.5–6 分钟，但在最新托管主 CI（[Run 48905499741](https://github.com/wangbinquan/agent-workflow/actions/runs/48905499741)、[Run 48904981814](https://github.com/wangbinquan/agent-workflow/actions/runs/48904981814)）与 Nightly（[Run 48836339237](https://github.com/wangbinquan/agent-workflow/actions/runs/48836339237)）中，仍存在五个结构性高收益瓶颈：

1. **Backend Migration（8 分片，318–549s，Full CI #1 关键路径）**：
   - 分片内 `pgIsolated` 被硬切为 `pgWorkers=3` 个巨型串行桶（单桶 272–342s），无法工作窃取导致严重队头阻塞；
   - `prepareRfc395SourceManifest` 每次调用均从磁盘反序列化 7.5–20.4 MB 不可变 manifest（单 3 文件 worker 内重复 9 次，耗 400–1,658ms/次）；
   - 60+ 份 `rfc395-v2-*` / `rfc626-*` / `rfc395-v3-*` 迁移测试仍以 `--isolate` 逐文件冷启 PG 基线库；
   - 70 份 `release-upgrade-matrix-*`（占迁移总量 37%）串行跑负控与 `buildExpectedCurrent`，且未复用 epoch-1/epoch-2 空 schema 模板；
   - `eachProvider.ts` 共享 PG 批跑池跨文件复用了同一 `DatabaseHandleContext`，存在系统性 `WeakMap`/`databaseStateKey` 缓存跨文件泄漏隐患（Nightly `48836339237` 的根因暴露）。
2. **Backend Core（4 分片，217–347s，116s 偏载）**：
   - Ubuntu 16 GiB 上 `MEMORY_HEAVY_BACKEND_TEST_FILES`（`rfc629-shared-program-guards` 83.3s、3.5–6.1 GB RSS）未被拆出 167 文件 `shared-readonly` 进程，峰值 5.5 GB RSS 拖慢 Shard 4 全机 worker；
   - `transactionEffects.ts` 对全仓约 2 万个函数全部先做 `checker.getTypeAtLocation` 且未缓存 `directTarget`/`targetsOf`；
   - 剩余 338 份隔离文件占 Core 总耗时 32.5%（1,352s），其中 94 份仅被 `spyOn`（32）、`routeRegistry`（21）、`schemaFixture`（13）、`gitHttpRemote`（28）阻塞；
   - `rfc630-observation-performance`（49.3s）与 `rfc633-statistics-oracle-summary`（48.6s）存在多笔未合并事务与重复全量 oracle 扫描。
3. **Playwright E2E（macOS 347–361s #1 Standard CI 关键路径；Linux 218–288s + 54s 构建）**：
   - `mrTerminalControlWorker.ts` 硬编码 `LEASE_MS = 30_000` / `RECOVERY_SCAN_MS = 5_000` 未接入既有 `daemonCadence.ts` E2E 门控，导致 `webhook-mr-runtime-races.spec.ts`（#1 macOS `OS_CORE` 38.4s，Linux 43.3s）Test 6 纯空等 30–35 秒；
   - `rfc294-webhook-runtime-failures{,-claude}` 与 `runtime-scenario-matrix{,-claude}` 将 Wave 2 `timeout` 串行排在 Wave 1 之后且超时常数偏保守；
   - `rfc396-graph-care-repair`（#1 Windows `OS_CORE` 140s）、`rfc396-graph-development*`（4 份 205–553s）与 `rfc310-digital-employee-journey`（L=39s / W=71s）轮询/退避节拍偏慢；
   - `rfc630Observability` 的 `HOLD_MS=4000` 与 `preReviewMs*2` 放大等待、`workflow-matrix`（#1 Linux 55.3s）与 `rfc319-workflow-list-and-acl`（#2 Linux 54.7s）单文件过长、`clarify` / `intent-builder-workflow` 串行跑多 daemon、以及 3 份可独立隔离的默认 `basic` PR spec 尚未迁入 `sharedBasicTest`。
4. **Frontend Vitest（2 分片，176s vs 126s，50s 偏载）**：
   - `WeightedShardSequencer` 已支持 `.github/frontend-test-timings.json` 但从未采集落库；
   - `workgroup-studio-panel.test.tsx`（14.3s）与 `workgroups-pages.test.tsx`（~10s）共 19 处真实等待 `1,000ms` 防抖定时器；
   - `setup.ts` 在全新的 `dom-isolated` VM 启动时仍多跑一次顶层 `restoreWorkerBaseline()` + `act(createRoot)` 且无条件派发合成 `mouseup`；
   - `dom-isolated`（129 份）中仍有 25 份（6 份非 `vi.mock` WS + 19 份纯 `api/client` `vi.mock`）可零降级迁至 `dom-shared`（129→104，严守全部 `>= 100` 棘轮）。
5. **Real PostgreSQL Gate（126s，测试步 77.3s）**：
   - 71.3s 落在单一最慢文件 `release-upgrade-matrix-56-v0_19_3-postgresql.test.ts`（未接入预编译 mock opencode / CLI / 模板缓存），且其余 9–10 份轻型池安全文件仍逐一冷启独立进程与 PG 库。

## 2. 目标与非目标

### 目标（防护 100% 不降级）
- **零删除断言、零跳过场景、零降级 provider 覆盖、零放松生产默认参数**。
- 全部生产代码仅限三处最小且架构对齐的接线（`mrTerminalControlWorker.ts` 接入既有 `daemonCadence.ts`、`digital-employee/application/runtimeService.ts` 接入既有 `effectiveE2eRetryBackoffMs`、`routeRegistry.ts` 增加 `rfc673` 显式允许的 `captureRouteMetaRegistryForTests` / `restoreRouteMetaRegistryForTests`）。
- 预期落地收益：Full CI 峰值 **8–9m → ~5m**；Standard CI 峰值 **5.5–6m → ~3.5–4m**；Frontend 峰值 **176s → ~125–135s**；PG Gate **126s → ~80–90s**。

### 非目标
- 不删减任何历史版本升级矩阵、不缩小 `OS_CORE_E2E_SPECS`（维持 23 份）、不放宽 `dom-isolated >= 100` 棘轮、不放宽 `rfc630` 性能阈值与样本规模、不引入 `bun:*` 进 Playwright Node 环境。
- 不改变任何面向用户的产品行为或生产默认周期（`AW_E2E_*` 未设置时行为逐字节不变）。

## 3. 能力影响清单

本 RFC **不收缩或关闭任何生产能力或测试防护能力**；所有 `AW_E2E_*` 节拍覆盖均为既有 `daemonCadence.ts` 契约的延续，生产未设置时保持原值不变；新增的 `AW_FRONTEND_TIMINGS_OUT` 为纯测试观测输出开关，未设置时零行为变化。

## 4. 验收标准

1. 所有静态门禁全绿：`typecheck`、`lint`、`lint:repo-ui`、`lint:promises`、`format:check`、`depcheck`、`sync:backend-pool -- --check`、`check-design-links`。
2. 全部新建与既有契约测试（含 `rfc696-ci-wave2-consolidation.test.ts` 正负向用例、`rfc691`、`rfc690`、`rfc629`、`rfc629-shared-program-guards`、`rfc653`、`rfc635`、`rfc634`、`rfc632`、`rfc627`、`rfc625`、`rfc624`、`rfc359-w5-t19f`、`rfc673`）在 SQLite + Docker PG17 + 编译二进制 + Playwright + Frontend Vitest 全量通过。
3. 独立只读功能实现门复核 PASS。
4. `origin/main` 托管 Full CI 第 1 次尝试全绿，记录实测对比数据至 `acceptance.md`，刷新 timings 基线并确认收口 CI 全绿。
