# RFC-670 技术设计：S18 第三步之一（路由声明操作 id）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `f431a338`。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按模拟定稿）

1. **引用是纯值**：类型 `HttpOperationRef<P extends string = string> { id: OperationId; method: HttpMethod; path: P }` 放
   `platform/operations/contracts.ts`（只放数据）；构造函数 `httpOperationRef({ id, method, path })` 放 `platform/operations/catalog.ts`、
   紧挨 `operationId`（`:106-109`，模块已在用它），只校验 id 形状并返回冻结值，不写目录。**不带 `kind`**：75 个兼容 id 的 kind 全部等于
   按方法推出的值（GET → query，其余 → command），`declareHttpOperation`（`:213-248`）缺省即如此；多一个可选 kind 只多一种与绑定表不一致的写法。
   **不带 `implementation`**：普通 `registerRoute` 的处理器按定义就是兼容实现，描述符路由走 `registerOperationRoute`，从不带引用。
   **带方法与路径**（而不只是 id）：`describe_resource` 把每个操作的方法与路径发给客户端（`platform/mcp/tools.ts:1798-1823`，取自绑定表），
   第三步把资源 kind 数据交给 owner 时由引用直接提供；注册时校验这对值，发布出去的方法 / 路径就不会与路由漂移。
2. **路由元数据**：`RouteMeta<P>`（`platform/http/routeRegistry.ts:137-172`）增加可选 `operation?: HttpOperationRef<NoInfer<P>>`。
   必须是 `NoInfer<P>`：`registerRoute<P>` 的 `P` 只该从 `path` 推出；写成 `HttpOperationRef<P>` 时 TypeScript 把引用的路径也当推断候选，
   路径不同的引用照样编译通过（门检视实测：把 `/api/memories/facets` 的引用改成 `/api/memories/facet`，`HttpOperationRef<P>` 下 tsgo 绿，
   `NoInfer<P>` 下报 TS2322）。仓内已有 `NoInfer` 先例（`platform/atomic-apply/stateMachine.ts:33`）。路径相同、方法不同的错配（例如把
   `DELETE /api/tasks/:id` 的引用挂到 `GET /api/tasks/:id`）编译拦不住，只在运行时拦（见下）。
   - `validate()`（`:223-249`）：`operation` 的方法 / 路径与元数据不同即抛 `RouteMetaError`（在任何状态改动之前）。
   - `sameMeta()`（`:211-221`）：按值比较引用（id、方法、路径），两份都没有也算相同；带 / 不带引用的同一路由不是同一合同。
   - `registerRoute()`（`:325-372`）：在同合同检查之后、`REGISTRY.set`（`:349`）之前调用
     `declareHttpOperation({ id, method: meta.method, path: meta.path, implementation: 'compatibility' })`，随后 `registerHttpOperationProjection`
     （`:350`）照旧按路由查到这条声明。相同的重复声明（绑定表、另一个应用）是空操作；路由已绑别的 id、id 已绑别的路由都抛
     `OperationCatalogError`。路由声明的 id 不进 `ROUTE_DERIVED_DECLARATION_IDS`，`resetRouteMetaRegistry` 不清它们，与绑定表声明的同一批 id 一样常驻。
3. **owner 声明**：引用文件放在使用它的路由文件**同目录**，各 owner 一个 `operationRefs.ts`（不叫 `operations.ts`：resource-catalog / memory /
   system-operations 的 `public/operations.ts` 已指描述符合同，路由依赖也多叫 `operations`），常量按路由族命名、键名沿用绑定表的键
   （`MCP_OPERATIONS` 的键或 `RESOURCE_OPERATIONS` 的动词），第二步可机械替换：
   | 文件 | 常量（条数） |
   | --- | --- |
   | `modules/task-execution/inbound/http/operationRefs.ts` | `TASK_OPERATION_REFS`（14） |
   | `modules/collaboration/inbound/http/operationRefs.ts` | `REVIEW_`（10）、`CLARIFY_`（4）、`TASK_QUESTION_`（6）、`CLARIFY_DIRECTIVE_OPERATION_REFS`（2） |
   | `modules/resource-catalog/inbound/http/operationRefs.ts` | `WORKGROUP_TASK_OPERATION_REFS`（8） |
   | `modules/knowledge-evolution/inbound/operationRefs.ts`（路由在 `inbound/fusionRoutes.ts`，该模块没有 `inbound/http/`） | `FUSION_OPERATION_REFS`（5） |
   | `modules/source-control/inbound/http/operationRefs.ts` | `REPO_`（1）、`CACHED_REPO_`（3）、`REPO_GROUP_OPERATION_REFS`（5） |
   | `modules/integration/inbound/http/operationRefs.ts` | `SCHEDULED_TASK_OPERATION_REFS`（5） |
   | `modules/code-capability/inbound/http/operationRefs.ts` | `CAPABILITY_TEMPLATE_OPERATION_REFS`（5） |
   | `modules/memory/inbound/http/operationRefs.ts` | `MEMORY_OPERATION_REFS`（6） |
   | `modules/development-automation/infrastructure/http/operationRefs.ts`（路由在 `infrastructure/http/graphDesignRoutes.ts`） | `GRAPH_DESIGN_OPERATION_REFS`（1） |

   14 个路由文件的 75 条元数据在 `path: '…'` 行之后加 `operation: <常量>.<键>,`，并 `import { <常量> } from './operationRefs'`。
   id、方法、路径与 HEAD 的绑定表逐字相同。分层：owner 入站（及 development-automation 的 `infrastructure/http`）→ `@/platform/operations/catalog`
   是模块到 platform 的边，允许（`rfc294Gates.ts:855-861` 只管入站跨模块取非 `public/`）；路由 → `./operationRefs` 是模块内边；platform 不取模块
   （`platform-to-modules-file-pairs` 仍为 0）。

4. **绑定表**：`operationBindings.ts` 本步不动（仍在加载时声明同一批 105 个 id；生产上它先加载，路由的声明都是空操作，`Map` 次序与对象都等价，
   `allOperationRoutes()` 的次序也不变），第二步随工具离开 platform。
5. **预加载**：删 `tests/helpers/sharedPoolReset.ts:4-6`（两行说明与 `import '@/platform/mcp/operationBindings'`），改写 `tests/setup.ts:24-27`
   的说明。可删的理由：75 条兼容路由自己声明 id；共享应用池的用例文件不得调用 `registerRoute` / `resetRouteMetaRegistry`
   （`tests/architecture/rfc629-ci-optimization-invariants.test.ts:4009-4021`），无从在兼容路径上留下 `legacy-http.*`；在真实路径上挂合成路由的
   `rfc247-route-registry`、`rfc247-token-purpose` 不在任何共享池，且在 `beforeEach` 重置。
6. **不改名**：前缀不是路由 owner 的 23 个 id（工作组房间 8、融合 5 用 `collaboration.*`；`scheduled-task.*` 5；`capability-catalog.*` 5）本步不改。
   目录把首段记作 `<bounded-context>`（`catalog.ts:101`），这是历史债：id 不上任何线（`tools/list`、`describe_*`、调用结果都不含 id），改名对用户
   无可见收益；`registerOperationAlias` 只接受描述符目标（`catalog.ts:164-168`），兼容 id 改名留不下旧名；合适的时点是该操作切到描述符时
   （新 id 用 owner 前缀，旧 id 作别名，同 RFC-346 对 system-operations 的做法），记为余项。
7. **约束**：`tests/api-contract-coverage.test.ts:44-46` 的扫描不许 `path` 前出现 `}`——引用用标识符传入，放在 `path` 行之后；保留字面量
   `path: '…'` 行（`rfc333-human-gate-source-locks.test.ts:73-95`）；resource-catalog 的描述符路由不动（`rfc345-resource-catalog-contracts.test.ts:1978-1986`）。

## 1. 改动

1. **platform（3 个文件）**：`platform/operations/contracts.ts` 加 `HttpOperationRef`；`platform/operations/catalog.ts` 加 `httpOperationRef`；
   `platform/http/routeRegistry.ts` 加 `RouteMeta.operation`（`HttpOperationRef<NoInfer<P>>`）、`validate()` 的一致性检查、`sameOperation()` 与
   `sameMeta()` 一项、`registerRoute()` 的声明。
2. **owner（9 个新文件 + 14 个路由文件）**：见 §0 第 3 条的表；14 个路由文件各加 1 行 import，75 条元数据各加 1 行。
3. **用例助手**：`tests/helpers/sharedPoolReset.ts` 删预加载；`tests/setup.ts` 改说明。
4. **随改的锁（5 个，只改断言、不放宽别的判据）**：
   - `tests/rfc447-repository-groups-into-source-control.test.ts:183`：`repoGroupRoutes` 的 source-control 依赖集合加 `${SC}/inbound/http/operationRefs`；
   - `tests/rfc578-memory-source-control-routes-into-inbound-boundary.test.ts`、`tests/rfc579-collaboration-development-automation-routes-into-inbound-boundary.test.ts`、
     `tests/rfc580-resource-catalog-workflow-workgroup-routes-into-inbound-boundary.test.ts`、`tests/rfc588-task-routes-split-by-owner-boundary.test.ts`
     的 `bindingLeaks`：相对 import 除本模块 `application/` `domain/` `public/` 外，只再认这个绑定**同目录**的 `operationRefs`
     （`target === join(dirname(path), 'operationRefs')`）。
     其余锁不动：`rfc344-operation-catalog`、`rfc644-mcp-surface-into-platform-boundary`、`architecture/rfc329-mcp-surface-guard`、
     `architecture/rfc326-review-tool-route-guard`、`rfc345`（读绑定表文本）、`rfc247-api-docs`、`helpers/mcpOperationRecording.ts`、
     commons-manifest `mcp-tool-surface` 模拟中全绿、无需改。
5. **新守卫**：`tests/rfc670-route-declared-operation-ids-boundary.test.ts`，登记 `architecture/guard-manifest.json`
   （`ast`、`corpusScanner: true`、`minCorpusFiles: 3000`、`assertsAbsence: true`、`negativeFixture: true`）。
6. **架构报表**：`architecture:report --gates` 的门基线除 SHA 行外不变；报表指标 `backendProductionFiles` +9、`crossContextImports` +9
   （9 个引用文件到 `platform/operations/catalog` 的值边，不计门）。`depcheck` 通过。

## 2. 测试策略

1. **新守卫** `tests/rfc670-route-declared-operation-ids-boundary.test.ts`：
   - ① 归属（AST，扫 `src` 全部 `.ts`，语料下限 3000）：冻结的 75 行（路由文件、方法、路径、id）各由恰一条 `registerRoute` 元数据经
     `operation` 声明，引用经 import 解析到的 id / 方法 / 路径与元数据逐字一致；没有别的路由元数据带引用。
   - ② 引用文件：`httpOperationRef(` 只在 9 个 owner 引用文件里调用（入站目录，或 development-automation 路由旁的 `infrastructure/http`），
     每个引用恰被一条路由用到，路由只从同目录 `./operationRefs` 取引用。
   - ③ 加载顺序（真实挂载 14 个路由文件，桩依赖，不建库）：每个用例先把目录恢复成空检查点；“先路由”= 挂载后重放绑定表导出的 105 条声明，
     “先绑定表”= 先重放再挂载，两者的声明 / 投影 / 合成 id 逐项相同，75 个声明为 `compatibility`、kind 随方法；构造引用前后目录不变。
     （模块缓存使同一进程里无法“再加载一次”绑定表，故以重放其导出的声明代替；结束时恢复原检查点。）
   - ④ 负对照：引用与元数据方法 / 路径不符抛 `RouteMetaError` 且目录不写；路由已绑别的 id、id 已绑别的路由抛 `OperationCatalogError`；
     带 / 不带引用的同一路由重复声明抛 `RouteMetaError`；兼容路由缺引用时先挂路由，重放绑定表即抛 `already bound to operation legacy-http.`；
     ①② 的判据认得出伪造的缺引用、多余引用、平台内引用、跨目录引用与未用引用。
   - ⑤ 绑定表的兼容声明与冻结 75 行逐字相同；工具依赖的每个 HTTP id 要么在名单里、要么是 30 个描述符 id 之一。
   - 门检视对模拟守卫做了 14 条变异，全部转红：删一条元数据的引用、路径相同方法不同的引用互换、改引用 id、改引用路径（另由 tsgo TS2322 拦）、
     平台内构造引用、给不绑工具的路由加引用、`registerRoute` 不声明、以 `descriptor` 声明、`validate` 不查一致、`sameMeta` 不比引用、
     构造引用写目录、一个引用挂两条路由、跨目录取引用、声明时强行 `kind: 'command'`。
2. **随改的锁**：见 §1 第 4 条。
3. **一次性对拍（T4，不进守卫）**：在 `f431a338` 与候选上各跑一次同一探针，逐字节比较——真实 `mountMcpTransport`（桩依赖、全权限 PAT）的
   `tools/list`、`describe_capabilities`、11 个 kind 的 `describe_resource`、166 行分派矩阵（54 个工具按 schema 取值、两类资源工具按 kind × 方法展开，
   覆盖全部 105 个 HTTP id）；SQLite 真实装配后的目录快照（含 `Map` 插入次序）与去掉 `operation` 字段后的 `allRouteMeta()`。门检视实测：
   各份输出与 HEAD 逐字节相同（`wire.json` sha256 efbfb1c3…、`catalog-sqlite.json` 453f4d32…、`routemeta-sqlite.json` 82970c32…）；
   在裸应用上挂 14 个路由文件：HEAD 先路由后绑定表即抛 `POST /api/tasks: already bound to operation legacy-http.post-tasks.v1`，候选两种次序
   都得 166 条声明、136 条投影、61 个合成 id，且与 HEAD 先绑定表的结果逐项相同。
4. **预加载删除的验证**：先在“HEAD 只删预加载”的副本上复现危险（共享应用池进程里 `rfc602-task-children-page` 直挂任务路由后加载绑定表，
   抛 `POST /api/tasks: already bound to operation legacy-http.post-tasks.v1`），再在候选上同序全绿；候选上按 CI 的 35 个文件一块在共享模式
   （`AW_TEST_SHARED_APP_POOL=1`、不隔离）跑完 `SQLITE_APP_BATCH_POOL_FILES`（门检视实测：994 个文件、29 块、8595 过 / 16 跳过 / 0 失败）。

## 3. 偏离与余项

- **偏离**（均为过渡，呈用户确认）：
  1. 75 个兼容 id 在第二步之前有两处声明（owner 路由与 `platform/mcp/operationBindings.ts`）：启动时由“相同即空操作、不同即抛错”保证一致，
     守卫 ⑤ 钉住；第二步删掉绑定表的这一份。
  2. development-automation 的引用文件在 `infrastructure/http/`（其 HTTP 适配器按 RFC-360 所在处），不在 `inbound/`。
  3. 23 个 id 的前缀不是路由 owner（见 §0 第 6 条），本步不改。
- **余项**：绑定表与 50 个具名工具（第二步）——跨 owner 的组合工具（`list_pending_gates` 取 collaboration、resource-catalog、
  knowledge-evolution 的 id；`launch_task` 取 resource-catalog 的描述符 id 与 task-execution 的 id）在工具进入 owner 的 `inbound/mcp/` 后，要由第二步
  决定拿别的 owner 的 id 的方式（owner `public/` 导出裸 id，或由 bootstrap 组合）；资源 kind 数据（第三步）；兼容 id 的改名随描述符切换。

## 4. RFC-294 演进

- **本步承担**：S18 第三步之一——操作 id 的事实从 platform 的静态表移到 9 个 owner 的入站层（各自路由旁），platform 只留机制
  （纯值引用的类型与构造、注册时声明）；共享用例不再靠 import 次序。
- **落位**：`platform/operations`（机制）、`platform/http`（注册）、9 个 context 的 `inbound/`（development-automation 为 `infrastructure/http`）。
- **留下的债**：§3 的三条偏离与余项。

## 5. 设计门记录（2026-12-08）

派生只读 subagent（只审功能）在 `f431a338` 的临时副本里按本设计完整改写（35 个文件），跑了 tsgo、eslint、prettier、depcheck、前后两份架构报表；
`tests/architecture/`（150 个文件，1525 过、4 跳过，跑两遍）、相关用例 193 个文件（2038 过、1 跳过；唯一失败 `rfc321` 需要 git 历史，副本没有，HEAD 副本同样红）、
共享应用池模式 994 个文件（29 块，8595 过、16 跳过、0 失败）、双引擎 14 个文件（PostgreSQL 17.12，389 过）；先在 HEAD 录制、再在模拟上对拍 MCP 线上输出与 166 行
分派矩阵、装配后的目录快照，逐字节相同。结论：通过，应修 6 条、无阻断，全部采纳：

- **应修 1**：5 个既有锁会红而文档未列（`rfc447` 的依赖集合、`rfc578` / `rfc579` / `rfc580` / `rfc588` 的相对 import 判据）：采纳 §1 第 4 条，只认同目录的
  `operationRefs`。
- **应修 2**：`HttpOperationRef<P>` 让引用的路径也参与推断，错路径照样编译通过；采纳 `NoInfer<P>`（§0 第 2 条）。
- **应修 3**：knowledge-evolution 的路由在 `inbound/fusionRoutes.ts`，“入站 `http/` 目录”的说法不成立；采纳“引用文件与路由文件同目录”（§0 第 3 条）。
- **应修 4**：守卫无法长期对拍 `tools/list`（没有存档）；采纳 T4 一次性对拍、守卫钉 75 行与工具依赖闭包（§2）。
- **应修 5**：同一进程里不能“再加载一次”绑定表；采纳以空目录检查点重放绑定表导出的声明（§2 ③）。
- **应修 6**：去掉引用里的 `kind`，写明声明次序与按值比较（§0 第 1、2 条）。
- **小项**：id 计数口径、文件名 `operationRefs.ts`、偏离清单与第二步余项、预加载可删的理由、改名不在本步（全部采纳）。守卫 14 种变异全部变红。

## 6. 集中验证（2026-12-08）

- 候选与设计门的模拟逐字节相同（补丁原样套用、无改动）。
- 静态：tsgo 0 错；改动文件 eslint `--max-warnings 0`、prettier 通过；`bun run depcheck` 4,932 个模块、0 条违规。
- 后端全量（SQLite，`--isolate`，四块加两个重文件）：3,326 个用例文件、28,012 例通过、0 失败。
- 双引擎（SQLite + PostgreSQL 17.12，一次性容器，已删）：新守卫与 MCP / 操作目录相关的 22 个双引擎用例文件，503 例通过。
- 设计门已在同一内容上做过的一次性对拍（MCP 线上输出、166 行分派矩阵、装配后的目录快照逐字节相同）与共享应用池全量（994 个文件、0 失败）见 §5、§2 第 3、4 条。

## 7. 实现门（2026-12-08）

派生只读 subagent（只审功能），结论：通过，无阻断、无应修；一条可选文字修正已改。

- 75 个引用经真实装配读出，id / 方法 / 路径与 HEAD 绑定表的兼容行、与所挂路由逐一相同，各在 `src` 恰一处注册。
- 生产加载次序（绑定表先）下，目录检查点（含 `Map` 插入次序：545 条声明、308 个合成 id、4 个别名、158 个描述符、541 条路由、54 个工具、11 个资源）、
  去掉 `operation` 的 `allRouteMeta()` 与分派矩阵，候选与 HEAD 逐字节相同；先挂路由的新进程里 HEAD 抛 `already bound to operation legacy-http.post-tasks.v1`，候选正常装配且目录与 MCP 线上输出相同。
- `registerRoute`：先校验后写；按值比较引用；同一进程两个应用（SQLite、PostgreSQL）与重挂都是空操作；`resetRouteMetaRegistry` 照旧只清合成 id。
- 预加载删除：共享应用池全量 994 个文件 0 失败；危险次序（`rfc602-task-children-page` 先挂任务路由）下候选 343 例全过，HEAD 只删预加载则 14 例报 `already bound`（负对照）。
- MCP 线上：`tools/list`、`describe_capabilities`、11 个 kind 的 `describe_resource` 与 117 次真实工具调用，与 HEAD 逐字节相同（PostgreSQL 同）。
- 守卫 20 种变异 19 种变红；唯一存活的是“只按 id 比较引用”，因校验已把方法 / 路径钉在路由上，无行为差别。5 个随改的锁只多认同目录的 `operationRefs`，4 种锁变异仍红。
- **可选**：`platform/operations/contracts.ts` 的注释说“挂错路由的引用编译不过”，同路径不同方法的错配其实能编译、只在注册时拦；已改为与 §0 第 2 条一致的措辞。
