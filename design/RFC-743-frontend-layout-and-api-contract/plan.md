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
| **RFC-743-T13** | 发布，按确切提交跟踪 CI；索引、`STATE.md`、RFC-294 plan 标 Done（2026-12-30：都做了。主 CI run 52667323566 绿，见 [design](./design.md) §8.7 末尾） | T12 | CI 有结论 |

## 3. 依赖与提交拆分

两半互不依赖，分两笔功能提交，一起推送（2026-12-30：落地时两半放在同一笔 `6c9f8961b`，记录另一笔 `bbf78ae26`，一起推送）：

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

2026-12-30 逐条核对，行号按 `8dcc4dec6`。后端用例只写文件名，省去 `.test.ts`，都在 `BT` 下。引用的后端与前端用例都随落地那次推送在主 CI run 52667323566 里跑过并通过；后端的在核心档，只开 SQLite。编译的反例由同一次运行的“Lint + Typecheck + Format + Shared + system mock tests”作业判定，四个包的类型检查在那里都通过。
收口时在 `8dcc4dec6` 的代码上（macOS，后端用 SQLite）又各跑一次，都通过：后端 7 个文件 718 条（另跑了没有引用的 3 个文件 25 条，也过），前端 29 个文件 282 条（`6c9f8961b` 动过的前端用例文件都在内），shared、前端、后端三个包的类型检查，与 `bun run depcheck`。

- [x] AC-1：六条目录规则在 CI 里查，零例外。
  六条在 `.dependency-cruiser.cjs:129`、`:140`、`:151`、`:162`、`:179`、`:191`。主 CI 的同一个作业跑 `bun run depcheck`（`.github/workflows/ci-work.yml:172`），落地那次打印“已接受 0 / 0 条存量违规”。`KNOWN_VIOLATIONS` 是空表（`scripts/depcheck.ts:76`），`architecture/counts.json:29` 的 `depcheck-known-violations` 是 0。
  用例：`depcheck-gate`“the table covers every frontend rule, and none of them has a known exception”。
- [x] AC-2：每条规则两向都有用例，过期的名字会红。
  用例：`depcheck-gate` 里一条规则一条“<规则名> catches its pairs and lets the lawful neighbours through”，共六条，判断时计入 `pathNot`；“every folder a rule names exists”，里面喂了一条 `pathNot` 写着不存在的目录的规则，认得出来。
- [x] AC-3：12 处清零；27 个用例改好，4 处模块替身仍生效。
  12 处：`bun run depcheck` 报 0 处违规。八个文件原样搬走，在 `6c9f8961b` 里 git 都认作 100% 相同的改名；两个函数移进 `FE/lib/worktree-download.ts`，代码没有改，`worktreeFilePath` 的注释改准了半句（它给的是路径，不是完整的地址）。
  27 个用例（§4.1）只改了路径；`packages/`、`e2e/`、`scripts/`、`architecture/` 与 `.github/` 里搜旧路径为 0。四处模块替身：design §8.5“4 处模块替身改回旧路径”一行；收口时在副本里又种了一次，四份用例各自都红。
- [x] AC-4：报错里有该怎么做。
  用例：`depcheck-gate`“违规后面打印一次规则的说明：同一条规则多处违反也只一次”“处置方式：前端目录规则不提允许列表，其他规则照旧；两种都有就两段都有”“every rule of the file says what to do, not only these”。收口时在副本里造了四处违反（三条规则）看真的报错：每条规则后面一句说明，末尾写着不要写进 `KNOWN_VIOLATIONS`。
- [x] AC-5：合同写错编译不过。
  `rfc743-endpoint-contract-types`：反例在 `wrongContracts`（`:63`），每个带一条 `@ts-expect-error`，哪个反例编译得过，后端的类型检查就失败；正确写法在 `rightContracts`（`:148`）。缺一项、多一项、各种不收的路径、`GET` 带请求体、应答写成 `z.unknown()` 或 `z.any()` 都在反例里。
- [x] AC-6：后端应答的必填字段、类型、枚举值写错编译不过，正确的写法都能编译。
  同一份用例：反例在 `wrongRoutes`（`:176`）与 `wrongOperations`（`:276`），缺必填字段、类型不对、枚举值不对、返回 `Response`、没有声明应答却返回了东西都有；正确写法在 `rightRoutes`（`:378`）与 `rightJsonRoutes`（`:332`），字面量、只读数组、联合、可空与描述符都有。
- [x] AC-7：前端调用写错编译不过，转发函数能收合同。
  `FT/rfc743-call-endpoint.test.ts`：反例在 `wrongCalls`（`:115`），漏路径参数、漏请求体的必填字段、就地写了多余的名字、读应答里没有的字段都有；正确写法在 `rightCalls`（`:159`），直接调用、经转发函数、经两道、经 hook 都有。用例“a function that hands a contract on, and a hook around it, send the contract’s request”核对了经转发函数与经 hook 发出的方法、地址与请求体（`fetch` 用的是替身）。
  不是 `defineEndpoint` 交出来的合同、改过的副本，编译不过（`notContracts`，`:51`）。靠的是合同类型上的记号（design §2.3、§9.2），所以转发函数写得出来。
- [x] AC-8：解析、422、204 与成功状态码，普通路由与描述符路由都对，`mapError` 改不了合同的 422。
  用例都在 `rfc743-endpoint-route`。普通路由：“the handler gets the parsed request: defaults filled in, text converted, unknown fields gone”“the success status is the declared one”（200、201、202）“without an answer: 204 and nothing in it, and the request body is not read”，拒收五条“… is refused before the handler runs”（不合格 422 `validation-failed`，坏 JSON 与空正文 422 `invalid-json`）。
  描述符路由：“contract, descriptor and encode in turn; encode reads the request”“`decode` gets the query as the contract reads it: text converted; without `status` it is 200”“without an answer: 204”，拒收五条“… is refused the same way, and `mapError` does not get it”，“`mapError` gets every other error: of the use case, and of the descriptor’s own input check”。
- [x] AC-9：新端点没有合同也没有理由会红；两份旧名单锁死条数。
  用例：`architecture/rfc317-route-contract-oracle`“每条登记都答了：有合同，或写明理由，或在旧端点名单里；名单逐条相等，条数锁死”“没有登记的端点与账本**逐条相等**，条数锁死”，负对照“负对照：没有合同也没有理由、理由为空、两项都有、有合同又写了 schema”“负对照：旧端点名单多一行、少一行，或加了一行而条数没改”。条数 42 与 545 在这个文件的 `:74`、`:76`，与名单分开写，加一行要改两处；报错里的三条出路在 `:80`。
- [x] AC-10：合同与路由、登记、前端引用对得上，过不了 JSON 的应答会红，都有负对照。
  登记写了合同而路由仍是手写的：`architecture/rfc317-route-contract-oracle`“登记引用的合同就是路由绑的那一份”与“负对照：路由手写、绑了另一份、没有挂上都认得出；只在托管部署挂的跳过”。
  合同没有登记、应答过不了 JSON、没有被前端用到：`architecture/rfc743-endpoint-contracts` 的 ③、⑤、⑦，负对照是同一文件“RFC-743 what the checks above recognize”一组里同号的几条。
- [x] AC-11：样板线上不变。
  后端的回答：`rfc239-route-error-codes`（本 RFC 没有改这个文件）“RFC-731: canceling with nothing generated → 204, repeated too, and GET stays 404”“RFC-731: canceling for a task that does not exist → 404 task-not-found”“RFC-731: an observer reads the status, and is refused canceling as generating”（403），`api-contract`“POST /api/tasks/:id/change-narrative/cancel → 401”“POST /api/tasks/:id/change-narrative/cancel → 204 matches schema”。进 main 之前，前三条在 PostgreSQL 17 上也跑过，都过（design §8.7，2026-12-28 那一轮）；`api-contract` 的两条总是开内存里的 SQLite。
  前端发出的请求：`FT/change-narrative-card.test.tsx`“the task id is encoded in every request”“Cancel posts to the cancel endpoint only, and the card reads what became of it”（方法是 `POST`），`FT/rfc743-call-endpoint.test.ts`“canceling the narrative sends what the page sent before it had a contract”（编码后的 id）。
  真的程序：31 个请求与基底一致（design §9.2）；在浏览器里生成到一半取消，`e2e/rfc319-task-detail-tabs.spec.ts:1051`，收口时跑过，通过（它带 `@nightly`，推送的 CI 不跑）。
- [x] AC-12：CLAUDE.md 与各处说明文字已改。
  design §4 的三段在 `CLAUDE.md:62`、`:135`、`:145-146`，收口时比过，逐字相同；技术栈一行（`:263`）也跟着改了。
  design §5 的八处：RFC-733 `design.md:51`、RFC-734 `design.md:57`、RFC-294 `design.md:410`（三处都是加注，没有改原文），`BE/platform/operations/catalog.ts:12-14`，`design/design.md:524`，`BT/contracts/README.md` 的文件表与“Adding a new route”第 0～3 步，`BT/contracts/registry.ts:12-16`，`docs/code-map.md:5` 与 `:86`。
- [x] AC-13：前端构建与单二进制通过并能启动。
  主 CI run 52667323566 的 Linux 与 Windows 两个构建作业都通过，打出的单二进制答得出 `version`；两个系统的端到端作业跑的是同两个作业打出的端到端专用程序，守护进程起得来。macOS 上由 `e2e-macos` run 52667323481 编译，同样起得来。
  收口时在 macOS 上又从头打了一次（`bun run build:binary:e2e`），§5 的六份端到端在它上面 44 条全过。
- [x] AC-14：没有改变其他存量端点。
  `6c9f8961b` 只动了一个路由文件，就是样板那一份（`BE/modules/workspace-insight/inbound/http/taskWorkspaceInsightRoutes.ts`，一处登记）。收口时把装好的单机应用里的路由全部取出来，在 `951975c8a`（这笔提交之前）与 `8dcc4dec6` 上各取一次：都是 584 条，方法、路径与声明的其他各项逐条相同，只有取消变更导读多了合同。登记前后都是 546 条，引用合同的只有样板一条。
  状态码与应答由原有的用例看着，主 CI 里全部后端用例文件都跑过，没有失败。
- [x] AC-15：应答用例按合同核对，可选字段名写错会红。
  `BT/contracts/answerOfContract.ts` 按合同的应答 schema 解析，结果要与线上的 JSON 相等；`api-contract` 只对有合同的登记这样核对（`:136`），没有合同的照旧。
  用例：`api-contract`“the declared answer passes, optional field present or absent, defaults filled in”“an optional field under another name, a field too many, a default left out: each is named”“a required field missing, no JSON, an empty body and a body where none is declared”。
