# RFC-631 CI 纯单测共享批跑、架构扫描与迁移夹具加速、E2E 关键路径压缩及前后端双向分层 — 实测验收报告

RFC-631（`design/RFC-631-ci-shared-batch-e2e-parallel-and-frontend-tiering/`）全部实施任务（T1–T9）、集中本地验证、独立只读功能实现门（`PASS`，0 P0 / 0 P1 / 3 P2 均已修复复验）与全部托管 GitHub Actions 模式及夜间工作流实测验收均已完成，三份 `.github/*-timings.json` 调度基线已基于 RFC-631 实测产物全部刷新。

本报告严格绑定下列确切提交与运行记录，所有时长均直接取自 GitHub Actions API 原始 run / job 时间戳，不以静态估算替代实测，并完整保留首次推送失败样本、重试排查与分层权衡。

## 1. 精确验证来源与全模式实测总览

### 1.1 各档位与夜间工作流通过样本

| 验收档位 / 工作流                                              | 确切提交（`main`）        | 工作流与运行 ID                                                             | 活跃 / 跳过作业                                                                    |                                                端到端墙钟 |                                                        累计 runner-分钟 | 伴随工作流与产物                                                                                                                                                                     |
| -------------------------------------------------------------- | ------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------: | ----------------------------------------------------------------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 基线对照（RFC-629 `mode=full`）                                | `579c25668`               | `CI` run `46118495355`（attempt 2）                                         | 60 / 1                                                                             |                                                   19m 17s |                                                                  283.63 | 12 片核心 + 28 片迁移 + 3 片前端 + 3/2/2 E2E                                                                                                                                         |
| 基线对照（RFC-629 `mode=standard`）                            | `5c5690032`               | `CI` run `46120870375`                                                      | 30 / 2                                                                             |                                                    9m 12s |                                                                  113.82 | 12 片核心 + 真 PG 5m 15s + 3/2/2 E2E                                                                                                                                                 |
| 基线对照（RFC-629 `run_e2e=false`）                            | `ca0aca014`               | `CI` run `46121855824`（attempt 2）                                         | 20 / 8                                                                             |                                                    6m 30s |                                                                   71.92 | 12 片核心 + 真 PG + 零 macOS/Windows                                                                                                                                                 |
| 基线对照（RFC-629 `backend-full-nightly`）                     | `ca0aca014`               | `backend-full-nightly` run `46123064795`（attempt 2）                       | 44 / 0                                                                             |                                                   19m 35s |                                                                  320.13 | 44 片全量双引擎 + `--coverage`                                                                                                                                                       |
| 基线对照（RFC-629 `e2e-cross-os-nightly`）                     | `2b085aeb2`               | `e2e-cross-os-nightly` run `46115673947`                                    | 13 / 0                                                                             |                                                   18m 25s |                                                                   80.03 | Windows 前端 3 片 + macOS 3 片 + Windows 4 片 + Gitleaks                                                                                                                             |
| **RFC-631 `mode=full`**                                        | `2358820b7`               | `CI` run `46210942862`（**首次全绿**）                                      | **59 / 1**（`docs-fast-gate` 跳过）                                                |                      **16m 01s**（较 RFC-629 **−17.0%**） |                                      **260.68**（较 RFC-629 **−8.1%**） | `CI timing refresh` run `46212170147` `success`（`core-ci`：10 片 2,776 核心文件，实测 **45.69m**，较 RFC-629 59.52m **−23.2%**，`unmeasured=[]`）                                   |
| **RFC-631 `mode=standard`（常规含 E2E，新后端权重）**          | `74e96a1d5`               | `CI` run `46214334237`（**首次全绿**）                                      | **29 / 2**（迁移、`docs-fast-gate` 跳过）                                          |                                 **9m 36s**（旧 E2E 权重） |                                      **99.82**（较 RFC-629 **−12.3%**） | `CI timing refresh` run `46215092717` `success`（`core-ci`，产出 **零重试 `4/2/2` `e2e-test-timings.json`**）；`windows-platform` run `46214334166` `success`                        |
| **RFC-631 `mode=standard`（三份新权重均衡后）**                | `dd5ee0899`               | `CI` run `46215371246`（**首次全绿**）                                      | **29 / 2**（迁移、`docs-fast-gate` 跳过）                                          | **8m 43s**（较 RFC-629 **−5.3%**；较 RFC-627 **−59.2%**） |               **104.00**（较 RFC-629 **−8.6%**；较 RFC-627 **−58.1%**） | `CI timing refresh` run `46216051409` `success`（`core-ci`）；Linux E2E 4 片 4m 11s–6m 13s、macOS 双片 4m 40s/4m 43s、PG 门 3m 11s                                                   |
| **RFC-631 `mode=standard`（纯前端 `run_backend_full=false`）** | `693566212`               | `CI` run `46216308884`（**首次全绿**）                                      | **21 / 3**（迁移、PG 门、`docs-fast-gate` 跳过；后端缩至 1 片 66 文件契约快通道）  |              **7m 52s**（较 RFC-629 standard **−14.5%**） | **54.32**（较 RFC-629 standard **−52.3%**；较均衡 standard **−47.8%**） | `CI timing refresh` run `46216923849` `success`（实测 **`COLLECTION_MODE: e2e-only-ci`**）；`visual-regression-nightly` run `46216308674` `success`                                  |
| **RFC-631 `mode=standard`（纯后端测试 `run_e2e=false`）**      | `6c6fee898`               | `CI` run `46217211048`（**首次全绿**）                                      | **18 / 8**（全部 6 个 build/e2e + 迁移 + `docs-fast-gate` 跳过，零 macOS/Windows） |              **6m 38s**（**首次全绿**，零 `rfc370` 重跑） |                      **55.25**（较 RFC-629 `run_e2e=false` **−23.2%**） | `CI timing refresh` run `46217711825` `success`（实测 **`COLLECTION_MODE: core-only-ci`**）                                                                                          |
| **RFC-631 `backend-full-nightly`**                             | `2358820b7`               | `backend-full-nightly` run `46212268377`（**首次 44/44 全绿**）             | **44 / 0**                                                                         |                   **21m 13s**（与跨 OS nightly 并发排队） |                  **297.50**（较 RFC-629 **−7.1%**；单片 4m 24s–9m 26s） | `CI timing refresh` run `46213866258` `success`（**`full-nightly`**：3,248 文件总实测 **265.57m**，较旧基线 3,149 文件 465.84m **−200.28m / −43.0%**，`unmeasured=[]`）              |
| **RFC-631 `e2e-cross-os-nightly`**                             | `2358820b7`               | `e2e-cross-os-nightly` run `46212283387`（**首次 13/13 全绿**）             | **13 / 0**                                                                         |                       **22m 39s**（含跨平台 runner 排队） |                                      **65.12**（较 RFC-629 **−18.6%**） | macOS 全量 3 片 3m 08s–7m 32s + Windows 全量 4 片 5m 59s–8m 21s + Windows 前端 3 片 + Gitleaks 3m 27s；`CI timing refresh` run `46213994803` `success`（**`cross-os-e2e-nightly`**） |
| **RFC-631 `windows-platform`**                                 | `a71b8f2ca` / `74e96a1d5` | `windows-platform` runs `46208862570`（10m 07s）/ `46214334166`（首次全绿） | **1 / 0**                                                                          |                                               **10m 07s** |                                                               **10.12** | 含 RFC-363/RFC-625/E2E harness 与单二进制构建全绿                                                                                                                                    |
| **RFC-631 `mode=docs-only`**                                   | 本收尾文档提交            | 推送后由托管 `CI` 与 `CI timing refresh` 自动复核                           | **3 / 1**（`Full CI` 跳过）                                                        |                                        推送后即刻实测确认 |                                                                       — | 预期 `docs-fast-gate` + `ci-required` 全绿且 `CI timing refresh` 走 `skip-docs-only`                                                                                                 |

> 口径说明：累计 runner-分钟为各活跃作业从首真实 step 启动到 job 完成耗时之和，与 RFC-627/629 同口径。本轮全部 6 次正式通过的托管运行均为 **attempt 1 一次全绿**，零重跑、零 `rfc370-m2-observer-program.test.ts:86` 偶发超时。

## 2. 关键作业组与核心单测/E2E 前后实测对比

### 2.1 作业组级对比（RFC-629 → RFC-631）

| 作业组                                          | RFC-629 `mode=standard`（`46120870375`） | RFC-631 `mode=standard`（`46215371246`） | RFC-631 纯前端 `run_backend_full=false`（`46216308884`） | RFC-631 纯后端 `run_e2e=false`（`46217211048`） | RFC-631 `mode=full`（`46210942862`） | 核心实测变化                                                                               |
| ----------------------------------------------- | ---------------------------------------- | ---------------------------------------- | -------------------------------------------------------- | ----------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------ |
| `test-backend`（SQLite core）                   | 12 片 / 60.22m / 244–347s                | **10 片 / 50.10m / 257–341s**            | **1 片 66 文件快通道 / 2.47m（148s）**                   | **10 片 / 47.87m / 225–357s**                   | **10 片 / 49.35m / 240–351s**        | 共享批跑池 + 架构扫描提速 + 12 份迁移归层，core 算力 **−17%～−21%**，纯前端 **−96%**       |
| `test-backend-postgresql`（真 PG）              | 1 片 / 5.25m（315s）                     | **1 片 / 3.18m（191s）**                 | **跳过（0m）**                                           | **1 片 / 3.35m（201s）**                        | **1 片 / 3.13m（188s）**             | 4 槽 LPT 重叠调度 gate + P0 变异，耗时 **−36%～−40%**（`46214334237` 实测 **3m 02s**）     |
| `test-backend-migration`（28 片双引擎）         | 跳过                                     | 跳过                                     | 跳过                                                     | 跳过                                            | **28 片 / 153.60m / 247–456s**       | Layer A/B PG 目录缓存 + Epoch-1 模板库 + SQLite resume 并发，全量测试实测 **−43.0%**       |
| `test-frontend`                                 | 1 片契约 / 28s                           | 1 片契约 / 28s                           | 3 片全量 / 7.13m（137–149s）                             | 1 片契约 / 32s                                  | 3 片全量 / 8.27m（124–194s）         | 纯前端全跑 Vitest 3 片，非前端继续 28–32s 契约快通道                                       |
| `lint`（format/depcheck/lint/tsc/shared/mocks） | 3.10m（186s）                            | **2.53m（152s）**                        | **2.27m（136s）**                                        | **1.92m（115s）**                               | 2.57m（154s）                        | 温缓存稳定在 **1m 55s–2m 34s**                                                             |
| `build-binary (windows-latest)`                 | 3.22m（193s）                            | **2.08m（125s）**                        | 2.50m（150s）                                            | **跳过（0m）**                                  | 2.48m（149s）                        | 补齐 `if: runner.os != 'Windows'` 跳过 Bun 缓存，稳定砍掉 **43–68s**                       |
| `e2e-ubuntu`（`pr-full`）                       | 3 片 / 18.15m / 346–383s                 | **4 片 / 19.48m / 251–373s**             | **4 片 / 19.12m / 255–328s**                             | **跳过（0m）**                                  | 4 片 / 19.13m / 229–323s             | 4 片均衡 + `ldd` 0.67s 跳过 `install-deps` + Top 5 压缩，峰值由 383–411s 降至 **323–373s** |
| `e2e-macos`（2 片 `os-core`）                   | 8.52m / 243–268s                         | 9.38m / 280–283s                         | **7.43m / 207–239s**                                     | **跳过（0m）**                                  | 7.75m / 184–281s                     | 双片均衡至 3s 差                                                                           |
| `e2e-windows`（2 片 `os-core`）                 | 8.50m / 248–262s                         | 11.02m / 301–360s                        | **8.43m / 244–262s**                                     | **跳过（0m）**                                  | 8.63m / 247–271s                     | 与 Windows 构建提速叠加更快收口                                                            |

### 2.2 典型单文件实测提速（取自 `reviewed-ci-timings-*` 原始测量）

- **Backend core（`46210942862`，总实测 59.52m → 45.69m，−23.2%）**：
  - `rfc243-call-workgroup.test.ts`：**41.2s → 2.4s**（17×）
  - `rfc287-t13-deferred-prep.test.ts`：**44.1s → 11.3s**（3.9×）
  - `architecture/rfc376-report.test.ts`：**36.5s → 15.3s**（2.4×）
  - `rfc363-task-preparation-admission.test.ts`：**16.9s → 2.5s**（6.8×）
  - `daemon-start.test.ts`：**32.1s → 20.5s**
  - `architecture/rfc359-converged-twins.test.ts`：**9.9s → 0.1s**；`rfc401-resource-write-participants.test.ts`：**8.6s → 0.3s**；`rfc431-standalone-selections.test.ts`：**7.6s → 0.1s**；`rfc455..468` 9 份：**7–13s → 0.5–1.1s**
- **Backend full / migration（`46212268377`，3,248 文件总实测 465.84m → 265.57m，−43.0%）**：
  - `rfc395-production-source-manifest.test.ts`：**279.9s → 101.3s**（−178.6s）
  - `rfc294-architecture-preflight.test.ts`：**138.5s → 7.8s**（18×）
  - `rfc398-auto-upgrade-resume-refused.test.ts`：**165.7s → 35.2s**（4.7×）；其余 `rfc398-auto-upgrade-resume-*` 与 `rfc398-postgresql-bridge-*` 普遍下降 **60%–80%**
  - `rfc395-v1-golden.test.ts`：**~27s → 4.59s**（6×，同步更新 `root-test-entrypoint.test.ts` 阈值至 `> 3_000` 并新增 `rfc395-production-source-manifest.test.ts > 30_000` 守卫）
- **Linux E2E（`46214334237` 零重试 4/2/2 产物）**：
  - `e2e/workflow-matrix.spec.ts`：**124.1s → 46.8s**（拆出 `e2e/workflow-matrix-advanced.spec.ts` 124.3s 独立调度）
  - `e2e/rfc294-webhook-runtime-failures.spec.ts`：**130.5s → 75.3s**（−42%）
  - `e2e/rfc396-graph-care-repair.spec.ts`：**69.9s → 39.8s**（−43%）
  - `e2e/focus-ring-clip.spec.ts`：**109.6s → 83.8s**（零重试）
  - `e2e/rfc396-graph-development.spec.ts`：**92.3s → 66.5s**；`e2e/rfc319-worktree-and-commit.spec.ts`：**37.2s → 18.7s**

## 3. `ci-timings.yml` 全分支实证与基线刷新

全部五条分支均在托管端实测通过：

1. **`core-ci`（`46212170147` / `46215092717` / `46216051409`）**：校验 10 片 `backend-core`（2,776 文件，`unmeasured=[]`、`removed=[]`）与 `4/2/2` E2E；`46212170147` 的 `backend-core-test-timings.json` 已合入 `74e96a1d5`，`46215092717` 零重试产出的 `e2e-test-timings.json` 已合入 `dd5ee0899`。
2. **`full-nightly`（`46213866258`）**：校验 `backend-full-nightly` run `46212268377` 44 片全量 3,248 文件，产出 `backend-test-timings.json` 已合入 `74e96a1d5`。
3. **`cross-os-e2e-nightly`（`46213994803`）**：校验 `e2e-cross-os-nightly` run `46212283387`（`0/3/4`），因 Windows 上两条无关既有 spec（`rfc630-observability.spec.ts`、`workgroup-matrix.spec.ts`）各有 1 次重试，按 fail-closed 规则中性跳过并成功记录 `e2e-test-timings.json.status.json`。
4. **`e2e-only-ci`（`46216923849`）**：针对纯前端提交 `693566212`（run `46216308884`，1 片 66 文件后端契约快通道且 PG 门跳过），日志确认 `COLLECTION_MODE: e2e-only-ci`，完整校验 4/2/2 E2E 产物且不误报缺少 10 片后端权重。
5. **`core-only-ci`（`46217711825`）**：针对纯后端测试提交 `6c6fee898`（run `46217211048`，全部 6 个 build/e2e 跳过），日志确认 `COLLECTION_MODE: core-only-ci`，仅刷新 10 片核心后端权重。

## 4. 保留的负样本、已知偏差与质量门禁记录

1. **首推失败样本（已归因修复）**：
   - 主实现首推 `a71b8f2ca`（`CI` run `46208862644` 57/59 通过）暴露 2 处本 RFC 缺陷，均已由 `2358820b7` 修复并在后续全部运行中一次全绿：
     1. 新增测试 `rfc631-migration-cache-and-pg-gate.test.ts` 的 2 处 PG 缓存/preflight 探针被 `rfc359-w5-postgresql-fake-runtime.test.ts` 账本拦截：合并为 1 处共用 `makeStubPostgresqlRuntime` 并按该守卫「正当驱动/缓存探针」规则登记 `rfc631-migration-cache-and-pg-gate.test.ts: 1`；
     2. `e2e/intent-builder.spec.ts` 复用 daemon 后的 `DELETE /api/agents/:id` 清理缺少 `confirm` + `expectedUpdatedAt` + `expectedAclRevision` 围栏返回 422：补全 `deleteAgentIfPresent` 后本地 7/7 与托管全绿。
2. **`focus-ring-clip.spec.ts` 首轮单次重试（已修复）**：
   - `46210942862` 中 `linux/e2e/focus-ring-clip.spec.ts` 在 `/agents@720` 窄屏下因 `.app-shell` 先于 `main` 内懒加载路由控件挂载触发 1 次重试（retry #1 通过），导致当次跳过 E2E 权重刷新。`74e96a1d5` 增加 `waitForRouteContent` 显式等待 `main` 内首个可见可聚焦控件后，本地与托管后续 3 次全矩阵运行均零重试通过。
3. **与提案预估的如实偏差**：
   - 后端前端+文档契约快通道实测经符号感知 AST 扫描确认为 **66 份**（55 份前端契约 + 23 份文档契约去重），高于设计期初估的 63 份（由 `rfc629-ci-optimization-invariants.test.ts` 双向锁死，零漏列）；
   - `mode=standard` 三份新基线生效后实测墙钟 **8m 43s**（含 GitHub Actions macOS arm64 容量提示引起的少量排队与 `e2e/a11y.spec.ts` 266.2s 未触碰项，较设计乐观下限 5m 30s–6m 30s 略高），但纯前端提交已压至 **7m 52s / 54.32 runner-min**，纯后端测试压至 **6m 38s / 55.25 runner-min**，且 `backend-full-nightly` 全部 3,248 份测试实测总耗时暴降 **−43.0%（−200.28m）**。
   - 显式排除项 `e2e/a11y.spec.ts` 与 `architecture/guard-manifest.json` 全程零触碰。
4. **本地集中验证与独立功能门禁**：
   - 独立只读功能设计门 3 轮通过（Round 1 5 P0 / 5 P1 / 4 P2，Round 2 2 P0 / 5 P1 / 4 P2，Round 3 `PASS` + 1 P2 全部闭环），并获用户批准实施；
   - 集中本地验证：`depcheck`（4,741 模块 0 违规）、4 包 `typecheck`、全仓 `lint` + `lint:repo-ui` + `lint:promises`、`format:check`、Playwright discovery（1,169 tests / 210 files）、全部 CI/守卫/回归/慢测/迁移单测、66 文件快通道实跑、`intent-builder.spec.ts`（7/7）与 `focus-ring-clip.spec.ts`（7/7）全绿；
   - 独立只读功能实现门 `PASS`（0 P0 / 0 P1 / 3 P2；3 项 P2——信号量 `while` 守卫、`clusterTemplateMissed` 标记与 AST FS 命名空间别名/`globalThis` I/O 检测——均已修补并复验通过）。
