# RFC-743 实施计划

`FE` = `packages/frontend/src`，`FT` = `packages/frontend/tests`，`BE` = `packages/backend/src`，`BT` = `packages/backend/tests`，`SH` = `packages/shared/src`。

## 1. 前置

- 设计门通过，意见折入三份文档（2026-12-25 已做，[design](./design.md) §9）。
- 用户确认 [proposal](./proposal.md) §4 标“否”的 13 条（含第 9 条样板例外）与 §5 里对应的收缩。**确认之前不改代码。**
- RFC-740 的连线一项已入库：它改 `workflow-connection-plan.ts`、`workflow-transition.ts`，本 RFC 要改这两个文件的 `import`。

一个 RFC，全部实现与用例写完之后集中验证一次。

## 2. 任务

| 编号 | 内容 | 依赖 | 做完的样子 |
| --- | --- | --- | --- |
| **RFC-743-T1** | 三件套；登记 `design/plan.md` 索引与 `STATE.md`；设计门；用户确认 | — | §1 的前两条满足 |
| **RFC-743-T2** | 重新取数：在当时的 `main` 上跑六条目录规则、数登记条数、搜旧路径，与 design 不同的地方先改 design | T1，RFC-740 入库 | 12 处与 545 条有当时的数 |
| **RFC-743-T3** | 搬家（design §1.3）：四个画布纯函数、两个图块、两个 hook 文件、两个函数；改 `import`、注释里的全路径与 27 个前端用例 | T2 | 代码、用例与配置里搜旧路径为 0 |
| **RFC-743-T4** | 目录规则（design §1.4、§1.5）：六条规则、报错说明、过期检查认 `pathNot`；用例 | T3 | 报 0 处，`KNOWN_VIOLATIONS` 为空 |
| **RFC-743-T5** | 合同的类型（design §2.2、§2.3）：`SH/api/endpoint.ts`、`exports` 一行、`exportsFields`；类型用例 | T2 | 正确的写法都能编译，反例都报 |
| **RFC-743-T6** | 后端登记函数（design §2.4）：`endpointRoute.ts`，`routeRegistry.ts` 与 `operationRoute.ts` 加 `contract`；隔离助手；行为用例 | T5 | 普通路由与描述符路由都走得通 |
| **RFC-743-T7** | 前端调用函数（design §2.5）：`FE/api/endpoint.ts`、`api.request`；用例 | T5 | 请求都经 `api.request` |
| **RFC-743-T8** | 样板（design §2.6）：取消变更导读的合同、路由、调用处、登记；调整它的用例 | T6、T7 | 线上不变 |
| **RFC-743-T9** | 登记与守卫（design §3）：`EndpointSpec` 两项、应答用例按合同核对（§3.5）、旧端点名单、改名并锁条数、新守卫文件与负对照；两份依赖名单放开 | T8 | 漏写合同会红，报错写明三条出路；可选字段名写错的应答用例会红 |
| **RFC-743-T10** | 文字：`CLAUDE.md` 三处（design §4）、design §5 的八处、§4.3 的其余文档 | T4、T9 | 规则、代码与守卫的说法一致 |
| **RFC-743-T11** | 集中验证（§5），植入故障，结果写进 design §8.7（植入故障在 §8.5） | T3～T10 | 全绿或逐条归因 |
| **RFC-743-T12** | 实现门（独立只读检视，只审功能），修发现并复验相关范围 | T11 | 结论写进 design §9 |
| **RFC-743-T13** | 发布，按确切提交跟踪 CI；索引、`STATE.md`、RFC-294 plan 标 Done | T12 | CI 有结论 |

## 3. 依赖与提交拆分

两半互不依赖，分两笔功能提交，一起推送：

1. **目录**：T3、T4 与 CLAUDE.md 第 1、2 处。搬家与规则放同一笔，单独落规则会红。
2. **合同**：T5～T9 与 CLAUDE.md 第 3 处、design §5。后端函数、样板与守卫必须同一笔：没有生产读者的导出、没有登记的平台文件都会红。`exports` 与 `exportsFields` 也必须与第一处引入同一笔。

直接在 `main` 上提交，没有 PR 拆分。开发期间只做语法与类型的静态自查，不逐项跑测试。

## 4. 要跟着改的清单

### 4.1 旧用例

**搬家：27 个前端用例，只改路径，不改断言。**

| 组 | 用例（都在 `FT/`） |
| --- | --- |
| 画布纯函数，13 个 | `rfc199-canvas-interaction-baseline.test.ts`、`clarify-reverse-drag-two-edges.test.ts`、`canvas-clarify-drag.test.ts`、`canvas-clarify-wiring.test.ts`、`cross-clarify-ui-bugs-2026-05-22.test.tsx`、`clarify-channel-stray-drop-guard.test.ts`、`connection-sync.test.ts`、`canvas-edit-old-workflow.test.ts`、`canvas-review-output-drag.test.tsx`、`canvas-review-output-drag-not-floating.test.ts`、`canvas-cross-clarify-wiring.test.ts`、`cross-clarify-drag-helper.test.ts`、`sync-input-defs.test.ts` |
| 图块，10 个 | `plantuml-block.test.ts`、`plantuml-proxy-render.test.ts`、`mermaid-block-theme.test.ts`、`mermaid-block-labels.test.ts`、`rfc105-markdown-preview-source.test.ts`、`rfc203-network-tagging-source-lock.test.ts`、`prose-code-plantuml.test.tsx`、`prose-code-mermaid.test.tsx`、`prose-code-mermaid-theme.test.tsx`、`rfc396-graph-model-view.test.tsx` |
| hook 与下载，4 个 | `mcp-probe-operation-cas.test.tsx`、`rfc372-async-followup.test.tsx`、`rfc372-followup-navigation.test.tsx`、`worktree-files-panel.test.tsx` |

要逐个看的两类：

- **按路径替换模块的**（旧路径不改也可能不红）：`prose-code-plantuml.test.tsx:9`、`prose-code-mermaid.test.tsx:11`、`prose-code-mermaid-theme.test.tsx:47`、`rfc396-graph-model-view.test.tsx:10`。
- **路径写成字符串或拆开拼的**（类型检查看不见）：`canvas-clarify-wiring.test.ts:29`、`canvas-cross-clarify-wiring.test.ts:35-40`、`canvas-review-output-drag-not-floating.test.ts:25`、`connection-sync.test.ts:235`、`rfc105-markdown-preview-source.test.ts:56`、`rfc203-network-tagging-source-lock.test.ts:44`。

**合同**：

| 用例 | 改什么 |
| --- | --- |
| `FT/change-narrative-card.test.tsx` | `api.request` 的替身转给同一个 `post` 替身；断言不变，另加方法的断言（design §8.4） |
| `BT/api-contract.test.ts` | 有合同的登记按合同核对，要求解析结果与线上相等（design §3.5）；加负对照 |
| `BT/rfc588-task-routes-split-by-owner-boundary.test.ts` | 取消端点改认合同的名字 |
| `BT/architecture/rfc317-route-contract-oracle.test.ts` | 名单改名并锁条数；加两组核对与负对照 |
| `BT/architecture/rfc719-platform-business-vocabulary-boundary.test.ts` | 41 改 42，两张表各加一项 |
| `BT/architecture/rfc371-v2-observation-boundaries.test.ts`、`BT/rfc439-code-capability-inbound-bindings.test.ts` | 允许的依赖加登记函数与合同路径 |
| `BT/route-error-code-coverage.test.ts` | 语料加 `endpointRoute.ts` |
| `BT/architecture/rfc721-single-error-family-boundary.test.ts` | `WRITTEN_ANSWERS` 加 `endpointRoute.ts` 一行：那几处 `status` 是成功状态码（集中验证时发现） |
| `BT/helpers/scopedRouteRegistry.ts`、`BT/helpers/backendBatchPurityAnalyzer.ts`、`BT/architecture/rfc629-ci-optimization-invariants.test.ts` | 隔离助手加 `registerEndpointRoute`；禁用名单与允许的方法加它；补一条负对照 |
| `BT/depcheck-gate.test.ts` | 六条规则的两向用例、`pathNot` 过期检查、报错说明 |

不改就该通过的：`BT/rfc239-route-error-codes.test.ts`、`BT/api-contract-coverage.test.ts`、`BT/rfc453-workspace-insight-module.test.ts`、`BT/architecture/rfc329-mcp-surface-guard.test.ts`。红了说明样板改变了行为。

### 4.2 账本

| 改什么 | 不改会红在哪里 |
| --- | --- |
| `architecture/guard-manifest.json` 登记 `rfc743-endpoint-contracts` | `BT/architecture/rfc317-architecture-ledgers.test.ts` |
| `architecture/guard-manifest.json` 已有的行：改动过的五个守卫按 `BT/architecture/census.ts` 重新核对各列，名单在 design §8.6 | `BT/architecture/rfc317-guard-negative-fixture.test.ts` |
| `scripts/ci/run-backend-frontend-contract-tests.ts` 的名单加新守卫 | `BT/architecture/rfc629-ci-optimization-invariants.test.ts` |
| `scripts/ci/backend-shared-pool.ts`，用 `bun run sync:backend-pool` 写出；工作树里有别人没入库的用例时加 `--tracked-only --include <本 RFC 的用例>`，写完看差异只有自己的行 | 同上 |
| `BT/fixtures/rfc662-error-code-status-oracle.json`：`validation-failed` 422 的抛出处 4 改 5，连同用例里的注释（集中验证时发现） | `BT/rfc662-transport-neutral-error-categories-boundary.test.ts` |
| 新建 `BT/contracts/endpointsBeforeContracts.ts`，由脚本从当时的登记生成 | 新守卫 |

`architecture/counts.json` 不应有变化；有的话先查原因，不调上限。

### 4.3 文档

| 文件 | 改什么 |
| --- | --- |
| `CLAUDE.md` | design §4 的三处；`AGENTS.md` 不改 |
| design §5 的八处 | 照表 |
| `STATE.md` | 2026-12-25 一节（`5eef7b022` 加入）的 F 件指到本 RFC；顶部加“进行中 RFC”一条，完工时改 Done |
| `design/plan.md` | 索引登记 RFC-743，状态随进度改 |
| RFC-294 `plan.md` §9.3 | “前端与前后端接口合同要不要立目标架构”一行（`5db8247e9` 时在 `:2080`，`5eef7b022` 之后在 `:2085`；按标题找）的结果列写 RFC-743；完工时注明 |
| RFC-294 `proposal.md:457` | “需要时另立 RFC”后面加“（RFC-743）” |
| `docs/audit-backlog.md` | 不关闭任何一条。记忆对话框仓库下拉那一条（`:2949`）保持未修，只注明本 RFC 不处理；另记三条：`FE/components/` 旧址目录随功能迁、合同还不支持下载与上传、前端有 28 处改坏了没有用例变红 |

`STATE.md`、`docs/audit-backlog.md` 与 RFC-294 `plan.md` 常有别人未提交的修改：原样保留，提交前逐段核对差异。`design/` 与 `docs/` 下的文件不跑格式化。

## 5. 集中验证

全部代码与用例写完之后做一次，结果写进 design §8.7（植入故障在 §8.5）：

- **静态**：四个包的类型检查（`tsgo`，另用 `tsc` 跑一遍类型用例）；`lint`；代码文件的格式检查；`bun run depcheck`。记下前后端类型检查的耗时。
- **前端**：全部用例。
- **后端**：§4.1 与 design §8 列出的新旧用例，加 `BT/architecture/` 整个目录与三份语料守卫名单。样板的行为用例 SQLite 与 PostgreSQL 各一次。
- **打包**：前端构建、单二进制构建并启动一次。子路径引入合同是新做法，这一步不能省。
- **端到端**：`e2e/rfc319-canvas-inspectors.spec.ts`、`e2e/rfc319-canvas-editing-ops.spec.ts`、`e2e/canvas-connection-dialog.spec.ts`、`e2e/rfc319-mcp-management.spec.ts`、`e2e/rfc319-task-detail-tabs.spec.ts`、`e2e/rfc372-mindmap-journey.spec.ts`。
- **界面**：搬动不改样式。看一眼带 Mermaid 与 PlantUML 的评审文档、设置页的 PlantUML 测试、工作区文件下载、MCP 详情页、反问的追问，与改动前相同。
- **植入故障**：design §8.5 的清单，在仓库外的副本里做，含把 4 处模块替身各改坏一次。
- **照文档走一遍**：在副本里只照 `docs/code-map.md`、`BT/contracts/README.md` 与 CLAUDE.md 的文字加一个假端点和一个假功能，看能不能一次做对、漏一步时报错说不说得清。

## 6. 验收清单

- [ ] AC-1：六条目录规则在 CI 里查，零例外。
- [ ] AC-2：每条规则两向都有用例，过期的名字会红。
- [ ] AC-3：12 处清零；27 个用例改好，4 处模块替身仍生效。
- [ ] AC-4：报错里有该怎么做。
- [ ] AC-5：合同写错编译不过。
- [ ] AC-6：后端应答的必填字段、类型、枚举值写错编译不过，正确的写法都能编译。
- [ ] AC-7：前端调用写错编译不过，转发函数能收合同。
- [ ] AC-8：解析、422、204 与成功状态码，普通路由与描述符路由都对，`mapError` 改不了合同的 422。
- [ ] AC-9：新端点没有合同也没有理由会红；两份旧名单锁死条数。
- [ ] AC-10：合同与路由、登记、前端引用对得上，过不了 JSON 的应答会红，都有负对照。
- [ ] AC-11：样板线上不变。
- [ ] AC-12：CLAUDE.md 与各处说明文字已改。
- [ ] AC-13：前端构建与单二进制通过并能启动。
- [ ] AC-14：没有改变其他存量端点。
- [ ] AC-15：应答用例按合同核对，可选字段名写错会红。
