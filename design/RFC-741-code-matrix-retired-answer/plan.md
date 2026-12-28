# RFC-741 实施计划

路径简写同 [design](./design.md)：`BE/`、`DA/`、`INT/`、`BT/`、`FE/`、`FT/`。

## 1. 前置

- 设计门已做（2026-12-25），三位评审都是“改后通过”，意见已折入三份文档，结论在 design §9。
- 用户确认 [proposal](./proposal.md) §4 里标“否”的几条与 §5 的能力影响清单。设计没有偏离项。**确认之前不改代码。**
- 不必等 RFC-740；相交的文件见 design §8。

一个 RFC，一次推送。全部代码与用例写完之后集中验证一次。

## 2. 任务

| 编号 | 内容 | 依赖 | 做完的样子 |
| --- | --- | --- | --- |
| **RFC-741-T1** | 三件套；登记 `design/plan.md` 索引与 `STATE.md`；设计门；用户确认 | — | §1 的两条满足 |
| **RFC-741-T2** | 矩阵如实回答：类型、端口、用例、读取、接口说明（design §2.1～2.4） | T1 | 每格都答 `retired`，一次查询 |
| **RFC-741-T3** | 删九个后端文件，组合函数减为两个参数，过时的注释改准（design §2.5、§2.6） | T2 | RFC-732 列出的两份平台判断只剩一份 |
| **RFC-741-T4** | 后端用例：先搬 `redactedUrl` 的一条断言，再改写、新增与删除（§4.1；design §6.1、§6.3） | T3 | 五项收缩各有用例 |
| **RFC-741-T5** | 删四个前端文件及样式、文案、三个测试；新增防回归用例（design §3、§6.2） | T1 | 界面不变 |
| **RFC-741-T6** | 守卫与账本（design §7） | T4、T5 | 名单与磁盘一致 |
| **RFC-741-T7** | 文档（§4.3）与发布说明（§4.4） | T3、T5 | 各处说法与代码一致；发布说明已存进 `STATE.md` |
| **RFC-741-T8** | 集中验证（§5），结果写进 design §6.4 | T2～T7 | 全绿或逐条归因 |
| **RFC-741-T9** | 实现门：独立只读检视，只审功能；修发现并复验 | T8 | 结论写进 design §9 |
| **RFC-741-T10** | 发布，按确切提交跟踪 CI；索引与 `STATE.md` 标 Done | T9 | CI 有结论 |

## 3. 提交拆分

- 后端（T2、T3、T4 与 T6 的后端部分）合成一笔：类型、参数与用例一起变，拆开后中间一笔过不了类型检查。
- 前端（T5 与 T6 里的 `packages/frontend/vitest.config.ts`、`BT/rfc700-ci-wave3-consolidation.test.ts`）另一笔。
- 文档一笔。

直接在 `main` 上提交，三笔一起推送，不另开 PR。

## 4. 要跟着改的清单

### 4.1 旧用例

**整个删除：**

| 文件 | 原因 |
| --- | --- |
| `BT/rfc304-repo-provider.test.ts` | 只测第二份平台判断 |
| `BT/rfc304-readiness-facts.test.ts` | 只测就绪判断 |
| `BT/webhook-triggers-keep-creation-order.test.ts` | 只测删掉的触发器读取 |
| `BT/rfc655-code-capability-table-access-boundary.test.ts` | 钉的接线、必填参数、事实读取都没有了；“别的模块不读这几张表”由 `BT/architecture/rfc317-table-ownership.test.ts` 管。先做 design §6.3 的搬移 |
| `BT/rfc349-code-matrix-postgresql-adapter.test.ts` | 用假 PostgreSQL 钉五次读取与就绪值；真 PostgreSQL 另有覆盖 |
| `FT/rfc307-capability-flow.test.tsx`、`FT/rfc307-graph-response.test.ts`、`FT/rfc307-stage-layout.test.ts` | 只测删掉的前端文件 |

**改写：**

| 文件 | 改什么 |
| --- | --- |
| `BT/rfc359-w8-code-capability-read-conformance.test.ts` | 四条矩阵用例（:223-478）改期望值与查询次数，数查询的一条另断言语句按能力名排序，另加一条“不看表里存的旧状态”；组合参数（:41-55）；import :7、:21；头注释 :8-11。代码度量的用例只改参数 |
| `BT/rfc304-code-queries.test.ts` | 两条就绪用例（:65-153）合成一条“都答已退役”；删 :181-196；顺序与隔离两条（:157-178）的断言不改；另加“读取报错时用例原样报错”；头注释、工厂函数（:43-50）与不再使用的 import 一并清掉 |
| `BT/rfc304-template-layers.test.ts` | 删 :12-16 与 :35 起的就绪用例；**保留** :18-27；头注释 |
| `BT/rfc359-w4-b5a-adapters.test.ts` | 删端点与连接的读取（:160-189）和只为它而留的格子种子（:149-159）；import :25、解构 :148、头注释 :9-10、用例名 :105 |
| `BT/api-code-routes.test.ts` | 现有两条不改；新增完整回答（一格条件齐全、一格关着，种子写在本文件里）与接口说明（从 `GET /api/docs/api` 取）两条 |
| `BT/rfc664-employee-workspace-repository-location-boundary.test.ts` | 加“仓库不存在答空” |
| `BT/rfc732-code-capability-merge-boundary.test.ts` | 下限 45；编译期断言；三个导出名不回来，带负对照 |

**只改组合函数的参数，断言不变**（第三行除外）：

| 文件 | 位置 |
| --- | --- |
| `BT/rfc304-code-metrics.test.ts` | :7、:34、:263-268 |
| `BT/rfc395-history-response-parity.test.ts` | :15-16、:101-106、:608-613、:752-757、:885-890 |
| `BT/rfc349-code-history-composition.test.ts` | :196-205 改参数；删 import :2、:15；**:245-247 断言装配文件里必须有 `createAgentExecutionQueries(input.db)`，改为断言用 `composeCodeHistoryQueries(input.db, input.codeHistory)` 生成 `codeHistoryQueries` 的整句，以及它只被原样交给路由**；另加“读表失败答 500”一条 |
| `BT/rfc602-code-history-query-index.test.ts` | :11、:92-101 |
| `BT/module-contract-code-capability.test.ts` | :8、:37-46、:305-317、:334-370 |

**只改注释：** `BT/rfc304-delivery-chain-read.test.ts:8-10`、`BT/rfc565-bound-owner-reads-boundary.test.ts:448`、`e2e/rfc319-de-config-and-policies.spec.ts:98-100` 与 `:1341`（改为“能力模板没有界面入口”，用例不动）。

### 4.2 守卫与账本

见 design §7 的第一张表，共七行。`scripts/ci/backend-shared-pool.ts` 由 `bun run sync:backend-pool` 写出，写完看差异：应当去掉五个文件，两个批池注释里的文件数（`:6`、`:1477`）跟着变；若改写的用例换了批池，也会体现在这里。实施那天的差异只有这些：五个文件，两处文件数 799 → 797、1471 → 1468，没有用例换批池。`main` 几乎每天都有新的用例文件，上库时两处的数以那一笔提交的差异为准；不随日子变的是减多少：只读批池（`:6`）少两个，应用批池（`:1477`）少三个。
工作树里有别人没入库的用例时加 `--tracked-only`（`scripts/sync-backend-shared-pool.ts:285`）。本 RFC 没有新的后端用例文件，不需要 `--include`。

### 4.3 文档

| 文件 | 改什么 |
| --- | --- |
| `design/plan.md` | 索引加 RFC-741；完工时改状态 |
| `STATE.md` | 顶部加一段；2026-12-25 那段的“B · RFC-732 留下的五件”结案（这一段在本副本基准的后一笔提交 `5eef7b022` 里）；更早几处把这几件写成“等用户”的（2026-12-24 的“仍等用户”、RFC-732 段的“待用户”）注明已由本 RFC 答复 |
| RFC-294 `plan.md:1745`（§5“等用户”行） | 五件的结果：六个读接口保留、矩阵改答、四个文件删除、链接去掉、表只读、两份平台判断只剩一份 |
| RFC-294 `plan.md:2057`（§9.2“第三个代码平台”） | 去掉“先由用户回答取哪一份”：两份里只剩 integration 的一份；其余两项照旧。补上一处要改的：`DA/infrastructure/missionReadModels.ts:326-343` 拼合并请求链接时自己猜平台，第三个平台会被当成 GitLab |
| RFC-294 `plan.md` §9.3 的 2026-12-25 答复 | 补上本 RFC 的编号与结果。这一段在本副本基准的后一笔提交 `5eef7b022` 里 |
| `docs/audit-backlog.md:3444-3448` | “能力模板的复制与上游合并没有任何界面入口”一条：组件已删，仍只有接口，结案。另记三条，见下 |
| `docs/module-contract-testing.md:60` | “验证 matrix 批读”改为“验证矩阵如实回答已退役、只读一次”；只改这一处，不对整份文件跑格式化 |

`docs/dev-gotchas.md:5559` 与 `design/` 下已完工的 RFC 记的是当时的事，不改。
`STATE.md`、`docs/audit-backlog.md` 与 RFC-294 `plan.md` 起草时在共享工作树里都有别人未提交的改动：按内容定位，不按行号，别人的部分原样保留。

**另记 `docs/audit-backlog.md` 的三条**（都不在本 RFC 里做）：

1. 前端还有几份没有使用者的旧文案，例如 `code.readiness`、`code.attempts`、`code.metrics`。只搜过一次，没有逐个核对。
2. 前端没有“到不了的文件”这道门。同一次扫描还发现别的目录有没人用的文件，如 `FE/components/TrendChart.tsx`、`FE/components/memory/MemoryScopedList.tsx`，没有逐个核对。
3. 样式 `.mission-stage-board*`（在 `FE/styles.css`）没有组件使用。只按类名搜过 `FE/` 与 `FT/`。

### 4.4 发布说明

随 T7 写好，先存进 `STATE.md` 的 RFC-741 段；下次发版时放进发布说明。原文：

> **接口变化**：`GET /api/code/matrix/:repoId` 的 `readiness` 一律是 `retired`。这是一个新值，原来的 `ready`、`misconfigured`、`disabled` 不再出现。`issues` 与 `repairActions` 恒为空数组。
> 旧的代码能力早已由数字员工取代，不能再运行。直接调用这个接口的脚本请检查对 `readiness` 的判断；要知道某项能力当时开没开，请看 `enabled`。`enabled` 与 `templateId` 的值不变。

## 5. 集中验证

写完全部代码与用例之后做一次：

- **静态**：四个包的类型检查、`lint`（`--max-warnings 0`）、格式检查、依赖检查。
- **后端**：§4.1 列出的全部用例与 `BT/rfc310-pr9-migration-analyzer.test.ts`、`BT/rfc439-code-capability-inbound-bindings.test.ts`、`BT/rfc395-history-readonly.test.ts`，SQLite 与 PostgreSQL 各一次。
- **守卫**：`BT/architecture/` 整个目录与守卫清单里的守卫；`bun run sync:backend-pool --check` 没有差异。
- **前端**：全部用例。
- **没有动表**：schema 历史的检查通过，没有新增历史版本、种子或映射。
- **没有新的写入**（AC-9）：在 `packages/backend/src` 的 `.ts` 文件里搜 `repoCapabilityConfig`，应当仍只有四个文件：表的声明 `DA/infrastructure/persistence/capabilityTemplateSchema.ts`、旧库迁移的冻结定义 `BE/platform/persistence/migration/epoch1/definitions.ts`、读取 `DA/infrastructure/migrationAssets.ts` 与 `DA/infrastructure/code-history/capabilityMatrixRead.ts`；两个读取文件里没有对它的 `insert`、`update`、`delete`。
- **画布样式没有变**（AC-10）：`FE/styles.css` 的差异只有删除 design §3 列出的那一段。
- **改前改后的对照**：design §6.4。
- **看一眼界面**：数字员工首页、任务画布、“API 文档”页，确认样式没有误删，矩阵接口的说明已换。

## 6. 验收清单

2026-12-28 逐条核对。后端用例只写文件名，省去 `.test.ts`，都在 `BT` 下；引用的用例都随落地那次推送在主 CI run 52236676151 里跑过并通过。断言每格回答的用例，主 CI 只在 SQLite 上跑；PostgreSQL 的通过来自本机：集中验证时、实现门的修补之后、合到主干的几次与收口时都跑过。
收口时在 `d6dadd852` 的代码上又跑了一次：PostgreSQL 17（Linux 容器）8 份文件 110 条通过（其中 101 条带 `[postgresql]` 标记，另 9 条不分引擎），SQLite（macOS）覆盖下面引用的全部后端用例，都通过。

- [x] AC-1：条件齐全的旧格子答 `retired`，两个引擎相同。
  用例：`rfc359-w8-code-capability-read-conformance`“能力矩阵：条件齐全、缺东西、关着的格子都答已退役，存下的选择原样给出”；`api-code-routes`“a complete cell and a switched-off one both answer retired, in exactly seven fields”。两个引擎都通过；同一份 `api-code-routes` 在改动前的代码上答 `ready`（design §6.4 的表）。
- [x] AC-2：各种格子都答 `retired`、两个数组为空，四个原值不变。
  用例：上一条的第一个，五格里有关着的、没选模板的、模板已删的，整行逐字相等；`rfc304-code-queries`“every cell answers retired, with nothing to repair, whatever was configured”；`rfc359-w8-code-capability-read-conformance`“能力矩阵：仓库 URL 认不出归属哪个代码托管，也只答已退役”。
- [x] AC-3：表里存的旧状态不影响回答。
  用例：`rfc359-w8-code-capability-read-conformance`“能力矩阵：表里存着的旧状态不影响回答”（先断言两种旧状态确实存进了表里）。
- [x] AC-4：七个字段、顺序、隔离、空表与 401 都符合。
  用例：七个字段见 AC-1 的第二个；`rfc304-code-queries`“the cells are in capability order and an edit does not move one”“another repository’s cells are not returned”；`api-code-routes`“a repository with no cells returns an empty list, not an error”，与“reading the capability matrix”一组里的“without a bearer token it is refused”（401）。
- [x] AC-5：一张表、一次查询。
  用例：`rfc359-w8-code-capability-read-conformance`“能力矩阵：只读配置表、只读一次，增加格子也一样”（一格与五格）“能力矩阵：一个格子都没有的仓库只读配置后返回空表”。代码：`DA/infrastructure/code-history/capabilityMatrixRead.ts:15-24`。
- [x] AC-6：类型只允许 `'retired'`。
  类型在 `DA/application/ports/code-history/codeQueries.ts`，编译期断言在 `BT/rfc732-code-capability-merge-boundary.test.ts:61`。收口时各试一次：用例里写回 `'ready'`，类型检查报 TS2322；把类型放宽成 `'retired' | 'ready'`，那条断言报 TS2322。两次都已改回。
- [x] AC-7：九个后端文件已删，三道上限为 0 的门通过。
  design §2.5 的九个文件在 `1b910dff5` 里删除。用例：`architecture/rfc376-structural-guards`“the committed counts file covers every live measurement and permits only documented maxima”，主 CI 的日志里 `unreachable-production-files`、`exported-names-nobody-reads`、`operations-nobody-calls` 三项都量得 0；`rfc732-code-capability-merge-boundary`“RFC-741: the matrix has one readiness, and nothing in the two families computes another”。
- [x] AC-8：其余六个读接口、能力模板接口、迁移报告查回答的断言没有改；只有 `rfc349-code-history-composition` 查装配原文的一条跟着改。
  收口时逐份看过 `1b910dff5` 的差异：`rfc395-history-response-parity`、`rfc304-code-metrics`、`rfc602-code-history-query-index`、`module-contract-code-capability` 只改组合函数的参数与 import，`rfc310-pr9-migration-analyzer`、`rfc304-capability-templates`、`rfc309-template-upstream-wiring` 没有改；`rfc349-code-history-composition` 改的是查装配原文的那一条，另加一条读表失败。都通过。改前改后的程序对比见 design §6.4。
- [x] AC-9：表、schema 历史与种子没有改动，没有新的写入。
  `1b910dff5` 没有动表的声明所在的 `DA/infrastructure/persistence/`、`BE/platform/`、`packages/backend/db/` 与 `BT/fixtures/`。收口时按 §5 重搜：`.ts` 文件里提到 `repoCapabilityConfig` 的仍是那四个，没有对它的写入。
- [x] AC-10：四个前端文件及连带内容已删，防回归用例带负对照。
  用例：`packages/frontend/tests/rfc741-retired-code-surfaces.test.ts` 七条，其中三条是负对照。`FE/styles.css` 的差异只有连续删掉的 86 行，没有新增；页面的对比见 design §6.4。
- [x] AC-11：接口说明写明已退役，不再说会算就绪或给修复建议。
  用例：`api-code-routes`“the API documentation says the matrix is retired, not that it judges readiness or names repairs”。原文在 `DA/inbound/http/codeRoutes.ts:72`。
- [x] AC-12：“仓库不存在答空”仍有用例。
  用例：`rfc664-employee-workspace-repository-location-boundary`“the redacted URL of a repository that does not exist is null, like one without a URL”。
- [x] AC-13：发布说明已存进 `STATE.md`，写明新值与 `enabled`。
  `STATE.md` 本 RFC 那一条的“发布说明”，与 §4.4 的原文逐字相同；下次发版时放进发布说明。
