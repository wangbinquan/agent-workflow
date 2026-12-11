# RFC-682 设计：任务路由的读投影、工厂与 `doc_versions` 跨越

落点：task-execution 的 `application/taskRoutes/`（工厂与读用例）、`application/ports/taskRouteReads.ts`（读端口）、`infrastructure/taskRouteReads.ts`（读适配）、
`composition/taskRouteOperations.ts`（装配）；collaboration 的 `infrastructure/taskCollaborationReads.ts`（`doc_versions` 的语句）、`application/ports/taskCollaborationReads.ts` 与
`application/adapters/task-execution-adapter.ts`，以及 task-execution 的 `composition/required-ports.ts`（SPI 方法）。RFC-294 S15 第四批之二。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿，见 §5）

1. **工厂进 application、不进 composition**：`createTaskRouteOperations` 里要调 `requireNodeRunPromptOperations`，放进 composition 会让 `rfc510` 红。工厂进
   `application/taskRoutes/taskRouteOperations.ts`，收 `TaskRouteOperationsPorts`：HEAD 依赖里的协作方，加 composition 构造的五个端口（`reads`、`commands`、`repairStore`、
   `deleteTask`、`parseMultipart`）。composition 新文件 `composition/taskRouteOperations.ts` 原样接手 `TaskRouteOperationsDependencies`，在根句柄上构造这五个端口：读适配、RFC-681
   的命令存储（其 `workflowIdentity` 经 application 的 `builtinCandidateWorkflow`）、RFC-675 的修复存储、删除（HEAD 的工厂直接调 infrastructure 的 `deleteTask`，application 取不到，
   改为端口；设计门 S2）与 multipart 解析器，并给出 `appHome ?? Paths.root`。composition 只有 `??` 与三元，没有语句级控制流（`composition-control-flow-task-execution` 仍为 9）。
   它导出三个装配：`composeTaskRouteOperations`、`composeTaskRouteCommandStore`，以及只有命令的用例取的 `composeTaskRouteCommandReads`（接替 RFC-681 的临时导出
   `taskRouteCommandReads`，它在 HEAD 上也只有用例取）。
2. **用例在 application，语句在读适配**（设计门 S1 定稿；依据 C10 与 RFC-681「infrastructure 不做判定」的先例）：
   - application 的 `application/taskRoutes/taskRouteQueries.ts`：访问门与成员面板（`taskAccessRow` 的 404）、multipart 启动、节点运行投影（`requireNodeRunPromptOperations`、
     任务 404、`Promise.all`、评审与澄清导航的判定、展示映射、输出与分支轨迹的取用）、事件与 stdout 的运行归属门（404）、diff（409 / 410）、内建候选工作流读。
   - 读适配 `infrastructure/taskRouteReads.ts` 经 `application/ports/taskRouteReads.ts` 的 `TaskRouteReads`（13 个成员）交给 application。只做行映射的整段投影 HEAD 原样：
     详情（`loadTask` / `taskProjection`）、工作流身份、列表摘要（连同单飞合并 `taskListFlights`）、列表项、事件页、stdout 尾巴。其余成员是用例据以判定的单条语句（访问行、
     运行归属、来源任务可见性、节点运行历史与输出、分支轨迹读取器、内容文本），交回查询或调用本身，开始时刻与 HEAD 相同。
   - 读适配与 composition 不构造任何错误：14 个读侧错误构造点全在 application（`taskRouteQueries.ts` 13 个，工厂里 resume 的 1 个）。
   - application 不取 infrastructure 类型：`WorkflowNameExpression`、`TaskMembershipSubquery`、`WorkflowExecutionQueriesFactory` 只在 composition 的依赖类型与读适配里，
     `TaskReadRow` 只在读适配里；`TasksListRealtimeTopic` 只是删除的依赖，留在 composition 的依赖类型（设计门 S2）。端口自带行类型：`TaskRouteWorkflowCatalogIdentity`
     （`TaskRouteWorkflowIdentity` 已是 RFC-681 的名字）、`TaskRouteAccessRow`、`TaskRouteNodeRunOutputRow`。
   - multipart 的解析器由 composition 注入（`parseMultipart: parseMultipartLaunch`，application 不取 `@/platform/http`），解析仍在 `logged('task.launch', …)` 里：HEAD 为
     `task-multipart-invalid` 写的 RFC-663 命令日志行保留。由入站路由自己解析会丢掉这一行（设计门 S3）。
3. **`doc_versions`**（S17 一条）：collaboration 的 `NodeRunClarifyNav` 与 task-execution 的 `TaskNodeRunClarifyNavPort`（`composition/required-ports.ts`）各加
   `reviewDocumentVersions(taskId)` 与 9 列的行类型；HEAD 的那条语句原样迁入 collaboration 的 `infrastructure/taskCollaborationReads.ts`。实现与 collaboration 的适配
   （`composeTaskNodeRunClarifyNavPort`）都写成非 async、不 `.then`，原样交回查询：适配写成 async，与方法写成 async 一样会改变语句次序（§5 的 M01 / M02；设计门 S4）。
   - 次序：`Promise.all` 的元素次序与 HEAD 相同（历史、评审文档版本、澄清导航）。三个读的函数开始次序是历史 → 澄清导航 → 评审文档版本（查询在 `Promise.all` 订阅时才发出）。
   - 语句实际发出的次序由设计门在 HEAD 与候选上实测相同。SQLite：澄清轮次 → `doc_versions` → 澄清历史 → `BEGIN IMMEDIATE` → 节点运行历史……；PostgreSQL：澄清轮次 →
     `doc_versions` → `BEGIN` / `SET TRANSACTION … READ ONLY` → 历史 → 澄清历史……。历史成员写成 async 在两个引擎上都不改变次序（M16）。
   - 不改端口名（`rfc294Target.ts:100` 的条目不动、不新增 required SPI 边）；两个用例桩补新方法。账本 2 → 1、`INITIAL_DEBT` 删一个哈希（`e3f7…94`）；`OPEN_SUCCESSORS` 保留
     `RFC-294 S15`（澄清的 `autoDispatch.ts` 一条还在，由 RFC-683 收）。
4. **不变量**：每条语句逐字；单飞合并的键与时机；访问门的次序与 404；14 个读侧错误构造点原样（RFC-662 预言零漂移）；`listRows` 的子查询与片段组合；节点运行投影的读次序；
   diff 的 409 / 410；multipart 的三个校验错误与来源任务可见性的 404；RFC-663 的命令日志行。
5. **删除**：`infrastructure/taskRouteOperations.ts` 删除、不留转出；RFC-624 迁移规则登记（规则 42 → 43）；RFC-673 单例普查里 `taskListFlights` 一条只改文件路径（计数 235 不变）。

## 1. 盘点（HEAD `48971783`，文件 1,648 行）

- 读投影：详情 `:326-434`；列表 `listRows` `:539-600`、告警计数 `:613`、批量失败码 `:622`、单飞合并 `:647-689`；节点运行 `:927`（`Promise.all` `:945`，`doc_versions` 读
  `:947-960`）；事件 `:1109`、stdout `:1161`；diff `:1242-1338`（409 / 410）。
- 访问门 `:767` / `:785` / `:799` / `:809` / `:819`（经 `taskAccessRow`，404）；multipart 启动 `:843`；内建候选工作流 `:319`；RFC-681 的临时导出 `:1345-1362`；工厂 `:1378`，
  其中删除直接调 infrastructure 的 `deleteTask`（`:1534-1544`）。
- 调用方：`composition/providerRuntime.ts`（`routes.tasks`、自动修复、托管恢复消费方）；HTTP `inbound/http/taskRoutes.ts`；MCP `inbound/mcp/taskTools.ts`；bootstrap
  `daemonHttpComposition.ts`、`daemonModules/digitalEmployee.ts`、`daemonModules/taskExecution.ts`；workspace-insight 的路由；`scripts/perf-sweep.ts`。

## 2. 测试策略

- **新守卫** `tests/rfc682-task-route-queries-application-boundary.test.ts`，只读 `src/`：
  - ① 落位：旧文件不在、无转出；每个迁走的名字在 task-execution 里只声明一次；工厂在 application，composition 只导出三个装配与依赖类型。
  - ② 分层：application 与端口不取 infrastructure、inbound、composition（类型级的 required ports 除外）、drizzle / hono / bun:sqlite、持久化、HTTP、内容或归档模块，
    也不提读适配留下的 infrastructure 类型。
  - ③ 语句只在读适配；读适配不构造错误、不抛；单语句成员交回查询或调用本身。
  - ④ `doc_versions`：task-execution 不再提这张表、账本无此条；collaboration 的方法非 async 且是 HEAD 的语句，适配原样交回；`Promise.all` 的元素次序。
  - ⑤ composition 只装配。⑥ 每个函数的错误构造点（共 14）、门的次序（含事件 / stdout 的归属门在取页之前）、单飞合并的键。
  - 两个引擎上的行为：迁入 collaboration 的语句与内联的 HEAD 语句对拍（SQL、绑定值、行）；节点运行投影的评审轮次字段与 HEAD 行上的预言相同；评审文档版本紧跟澄清轮次读。
    每条源码判断有负对照。
- **新黄金**（设计门 S6）`tests/rfc682-task-route-read-goldens.test.ts`，helper `tests/helpers/taskRouteReadGoldens.ts`，fixture
  `tests/fixtures/rfc682-task-route-read-goldens.json`：
  - 11 个场景，每个引擎 136 次调用，经公开装配驱动（HEAD 上是 infrastructure 的工厂、同一份依赖），于 HEAD 录制、在候选上回放，不得重录。
  - 每次调用保留结果（应答的哈希，或错误的类、码、类别、文案与详情哈希）、语句数、语句流哈希，以及每次端口调用和它之前已发出的语句数。
  - SQLite 保留确切次序；PostgreSQL 上并发读按应答到达的次序继续，保留多重集合，并按 RFC-681 §7 关闭每个场景库的自动 vacuum。
  - 只有它能抓到 M18（来源任务可见性被跳过）与 M20（stdout 行数上限差一）。
- **行为套件**（两个引擎）：`rfc359-w5hn-task-read-route-provider-parity`、`rfc359-w7-task-route-conformance`、`api-task-review-nav-kind-rfc158`、`api-task-review-round-start`、
  `rfc161-clarify-nav-kind`、列表一族（rfc108、rfc232、rfc243、rfc298、rfc310、`tasks-*`）、`rfc359-task-list-inflight-key`、`rfc311-stdout-tail`、`events-archive`、`task-diff-*`、
  `rfc370-task-workspace-read-queries`、`module-contract-task-execution`；RFC-681 的黄金在候选上原样回放。
- **随改的用例与锁**（设计门 S5 列全，测试侧共 83 个文件；调研时估的「约 45」偏少）：
  - 节点运行（12 个）、diff（5 个）、事件 / stdout（5 个，加 `scripts/perf-sweep.ts`）的用例改调用形状：用例现在收读端口，经新 helper `tests/helpers/taskRouteReads.ts` 构造。
  - `rfc681` 守卫（`ROUTES` 常量，3 条）与 RFC-681 的黄金 helper；`rfc104`（存储锚点拆到 composition 与工厂）、`rfc349`（修复存储锚点）。
  - `rfc103`、`repo-prep-retry-secretbox`、`rfc165`、`rfc247`、`rfc292`、`rfc301`、`rfc345`、`rfc357`（2 处）、`rfc466`、`rfc470`、`rfc481`、`rfc526`、`rfc527`、`rfc567`、`rfc568`。
  - `rfc656`（一个已关的键）、`rfc671`（两行接线）、`rfc675`（`loadTask` 同名）、`rfc305`（composition 多一条类型级 identity-access 边）。
  - `rfc370-task-deletion-root-bindings`（2 处）、`rfc370-node-run-prompt-bindings`；`source-text-rfc066-pr-b-guards`（原先加载失败）、`rfc395-repository-boundary`、
    `rfc395-task-definition-boundary`。
  - 单例普查 JSON（`architecture/module-singleton-exceptions.json`）、`rfc317-table-ownership`、`rfc624`（42 → 43）；`converged-twins`（两条 `forkedFrom` 指向已删文件，改写）；
    `rfc510` 的调用点（application 2 处 + `sessionTreeRead`）、`rfc514`（`cancelAndReadTask` 的新调用方）；两个 clarify-nav 用例桩。
  - 前台 `packages/frontend/tests/diff.test.ts` 与两处前台源码注释；guard-manifest（+1 条，行数同步）。
  - 改到 9 个迁移层的 `rfc395-*` 用例，推送时 CI 走 `mode=full`。

## 3. 偏离与余项

- 不偏离 RFC-294。与本 RFC Draft 的差异均由设计门定稿并入上文：S1（判定留在 application）、S2（删除端口）、S3（解析器注入）、S4（collaboration 两层与次序的表述）、S6（黄金）。
- 余项：W9-C2 在这些路由上的 `QueryContext`、请求 id 与删除的上下文排在本 RFC 之后；S15 余评审、提问、澄清（RFC-683 收 `autoDispatch.ts` 的 S17 一条，并把 `rfc317` 里 RFC-661 的
  负对照改用合成键：账本为空时 `const [first, second] = keys` 取不到两个键）。

## 4. RFC-294 演进

S15 第四批之二：任务路由整份离开 infrastructure；S17 账本 2 → 1（余澄清的一条）。

## 5. 设计门（2026-12-10；派生只读 subagent，只审功能；在 `48971783` 上按整批模拟）

- **结论**：通过，无阻断项；6 条应改（S1–S6）与细项已并入 §0–§3 与模拟补丁（101 个文件，+10,107 / −1,875）。细项：§1 行号、提案的行数、`TaskRouteWorkflowCatalogIdentity` 改名、
  两处小类型修正（节点运行投影的 `versionsByRun` 映射类型、`rfc374-node-run-pickers` 的显式参数类型）。
- **对拍**：经公开工厂驱动的一次性对拍，每个引擎 134 次调用（其中 46 次报错）。SQLite 404 条语句、150 次端口调用；PostgreSQL 17.12 426 条语句、150 次端口调用；均 0 差异。
  行为套件（49 个文件、两个引擎）HEAD 911/911、候选 911/911；RFC-681 的黄金在候选上 78/78。
- **门的计数（HEAD → 候选）**：
  - RFC-653 604 / 171 / 70 / 25 / 0 不变，清单相同。
  - RFC-673 单例 235 不变（只改路径）。
  - RFC-662 构造点 2,472 不变、预言一致。
  - `architecture-report --gates` 除 SHA 与路径外一致（模块分层 0、composition 控制流 9、值级 SCC 0）。
  - S17 账本 2 → 1；RFC-624 规则 42 → 43；guard-manifest 478 → 479。
  - depcheck 0 违例；`lint:promises`、tsgo、eslint、prettier 无问题。
- **后端全量**（SQLite、`--isolate --randomize`）：3,349 个文件、28,429 个用例，28,284 过 / 144 跳 / 1 败。败的是 `rfc321`，它要可达的 git 历史，导出的副本没有，属环境原因。
- **变异**：20 个，全部类型检查干净。没有新守卫与黄金时，既有用例只抓到 10 个（M04、M06、M07、M08、M10、M11、M12、M14、M15、M17）；加上之后全部抓到，M18、M20 只有黄金抓。
- **`rfc167` 的负载失败**：设计门在约 30 并发的负载下见到 `rfc167-dynamic-workflow-engine` 的 dw-confirm 用例失败三次。它是已登记的既有时序问题（`docs/audit-backlog.md`「动态工作流确认门：`settleTask` 在 5 秒结算期限处到点」）：路径是 `/api/workgroup-tasks/:id/dw-confirm`、调度器与直接读库，不经本 RFC 改动的代码；不以单跑通过为依据，集中验证的全量结果见 §6。

## 6. 集中验证（2026-12-10）

- **候选**：设计门的模拟补丁原样落到主树（HEAD `d2deb49c`；`48971783` 之后的两个提交只改文档，补丁无冲突），另改 `composition/taskRouteOperations.ts` 里
  `TaskRouteOperationsDependencies` 一段过期的注释与本 RFC 三件套；共 104 条路径。
- **静态检查**：tsgo（后端、前台）0；eslint `--max-warnings 0`（93 个改动的后端 TS 文件与 3 个前台文件）0；prettier（全部改动文件）无问题；depcheck 4,980 个模块、0 违例；
  `lint:promises` 无问题。
- **架构报表**（提交后的副本，`architecture-report --gates`）：通过；各计数与 RFC-681 候选的报表逐项相同（模块分层 0、task-execution 的 composition 控制流 9、值级 SCC 0）。
- **后端全量**（提交后的副本，SQLite、`--isolate --randomize`，四路并行加两个重型守卫单跑）：3,343 个文件、28,441 个用例，28,296 过 / 144 跳 / 1 败。败的是 `rfc321`
  （要可达的 git 历史，副本只有一个提交），主树上 10 / 10。`rfc167` 这次通过（既有时序问题见 §5，不以此为据）。测试未写入真实的 `~/.agent-workflow`。
- **PostgreSQL**（提交后的副本，两个引擎）：设计门的行为套件 49 个文件、全部改动的用例与新守卫、新黄金，共 84 个文件 1,446 例全过。
- **入库黄金的稳定性**（RFC-681 §7 的教训）：提交后的副本里 SQLite 连跑 20 次 20 / 20；`r681-pg` 上 `autovacuum_naptime=1s` 下两个引擎连跑 8 次 8 / 8（跑完复位）。

## 7. 实现门（2026-12-10，通过：无阻断、无应修，细项 5 条已处理；本 session 派生的只读 subagent，只审功能）

在主树 104 条路径的候选上（代码与提交后的副本逐字节相同；门期间 HEAD 从 `d2deb49c` 前进到 `2f208b23`，只有 RFC-685 文档，不触及候选路径），在只读副本里做：

- **对拍**（AC-3）：门自写的对拍桩经公开装配驱动 HEAD（infrastructure 的工厂）与候选（`composeTaskRouteOperations`），同一份依赖；记每条语句（SQL、绑定值、失败与次序）、
  每次端口调用（之前已发的语句数，含 RFC-663 的命令日志）与完整响应或错误（类、码、类别、消息、细节）。12 个场景、每个引擎 267 次调用（88 次错误路径）：SQLite 745 条语句、
  306 个端口事件，0 差异；PostgreSQL 17.12 770 / 306，只有单飞场景里两路独立飞行的并发读回包交错不同（HEAD 自比、候选自比各 4 轮里同样出现），不是行为差异。节点运行投影的
  语句次序两侧相同（§0 第 3 条）。顶层声明去注释比对：HEAD 的 44 个里 28 个逐字节相同，其余 14 个只差语句换成端口调用；事件页与 stdout 尾巴等于 HEAD 的投影去掉归属门一行。
  入库黄金在 HEAD 的新副本上重录，与入库夹具逐调用相等（每个引擎 136 次）；候选回放 5 次（两次在负载约 15 下）全过。
- **门的计数**（AC-1 / 2）：同 §6——架构报表门通过；模块分层 0；task-execution 的 composition 控制流 9（本 RFC 的 composition 文件里没有）；值级与 context SCC 0；RFC-653
  604 / 171 / 70 / 25 / 0（恰在 rfc629 的下限，清单相同）；单例普查 235（只有 `taskListFlights` 换路径）；RFC-662 2,472 个构造点、预言相同；S17 账本 2 → 1（余 `autoDispatch.ts`
  的 committedEvents，RFC-683）；RFC-624 规则 42 → 43；guard-manifest 478 → 479；tsgo 0（`perf-sweep.ts` 不在后端 tsconfig 里，单独查过 0）。
- **突变**（25 种：设计门的 M01–M20 原样，门新增 M21–M25）：推送 CI 抓 24 种，不靠迁移档、PostgreSQL 名单或夜跑；没有新守卫与黄金时既有用例抓 13 种。M04、M11、M12、M16、M19
  不改行为，只有源码守卫抓。漏的一种是 M23（多仓 diff 的表头放不下时整段写入，越过 1 MiB 预算）：这条分支此前就没有用例到达，代码逐字搬来（细项 2 补上）。
- **黄金的确定性**：没找到跑间不稳的来源。遮蔽只在工厂场景的删除调用里触发（一个运行期 ULID、墙钟、摘要与家目录下的清理目录）；进响应而无 `ORDER BY` 的读是 `node_run_outputs`
  与 `doc_versions`，PostgreSQL 夹具编码顺序扫描的计划（自动 vacuum 已关、无 ANALYZE；残余风险是 CI 浮动的 `postgres:17` 镜像换计划，只会在夜跑出现）；PostgreSQL 上并发读的语句与
  端口调用按多重集保存，回包次序不影响结果。
- **功能回归**：无。调用方（HTTP 路由、MCP 工具、workspace-insight）走不变的公开接口；`providerRuntime` 只换工厂；`appHome`、`now`、`id` 的取用次序与时机不变；multipart 解析仍在
  `logged` 里，`task-multipart-invalid` 的 RFC-663 日志行保留；随改用例删掉的 11 个断言都已在新文件里重新落锚。
- **细项（5 条，全部处理）**：
  1. §0 写 `TaskRouteReads` 14 个成员，实为 13：已改。
  2. M23 没有用例抓：采纳门给的 `tests/task-diff-budget-branches.test.ts`（4 例，桩读、不碰库与 git；候选过、M23 红）。
  3. composition 把整份依赖交给读适配，而读适配认可选的 `logsDir`（测试用的归档目录）：今天没有生产调用方给它，行为不变；但日后若把带 `logsDir` 的对象展开进路由依赖，事件页与
     stdout 尾巴会静默改读那个目录——HEAD 的工厂只给它们 `{ db, archivedEvents }`。已改为逐个点名读适配的字段（不含 `logsDir`）；守卫 ⑤ 钉这段绑定并断言装配里没有 `logsDir`；
     黄金 E01 加两次调用：依赖里带一个放了归档的目录时，事件页与 stdout 与不带时相同。退回整份依赖时守卫与黄金同红。
  4. 夹具钉了工具链的字面——Bun 的 multipart 解析报错原文、zod 的 issue 数组——Bun 或 zod 升级会让黄金在没有代码改动时红；multipart 的 `ok` 调用没有空间来源、以 `task-invalid`
     收场，文件部件从没到过启动端口。已改：助手遮蔽路由自带前缀之后的解析报错与 zod 写的 issue 文案（保留 code 与 path；schema 自写的 custom 文案保留）；`ok` 改为带一个文件的
     scratch 启动（启动端口收到 `uploads: [["doc", "a.txt"]]`；退回 M21 时黄金红），原调用改名 `no space source`。
  5. 前台 `diff.test.ts` 的历史注释仍写旧位置：已把搬家并入那段注释。
- **重录**：细项 3、4 改了黄金助手，按 RFC-681 §7 的先例只在 HEAD 上重录——门的 HEAD 副本（候选路径与 HEAD 逐字节相同）换入修后的助手、只把装配的 import 换回 HEAD 的
  infrastructure 工厂，两个引擎从空夹具录起（23 / 23）。与旧夹具逐调用比，只有上述调用变化（E01 新增 2 次；M01 的 `ok` 与新增的 `no space source`；遮蔽后的 `invalid` 与
  `form error`），其余逐调用相等，两个引擎相同。
- **推送 CI 的 PostgreSQL 名单**（门的知会，不改）：黄金与守卫的双引擎行为在推送 CI 上只跑 SQLite 半边（不在 `TEST_BACKEND_POSTGRESQL_FILES`），PostgreSQL 半边在夜跑；与 RFC-681 的
  黄金一致，且推送 CI 抓得到的突变都在 SQLite 上抓到。本次推送改了迁移档的 `rfc395-*` 用例，CI 走 `mode=full`。
- **修后复验**（主树）：tsgo 0；eslint 0（改动的 5 个 TS 文件）；prettier 无问题（另含夹具与 guard-manifest，守卫行数 967 → 971）；两个引擎 14 个文件 270 例全过（黄金、守卫、
  `events-archive`、`rfc311`、w5hn / w7 / w8 路由对拍、`rfc370-m3` 归档、模块合同、`tasks`、`tasks-multipart`、三个 diff 用例）；`tests/architecture/` 全目录（SQLite）150 个文件 1,539 例全过（4 跳）；
  前台 `diff.test.ts`（vitest）13 / 13；入库黄金 SQLite 连跑 10 次、两个引擎连跑 4 次全过。突变核对（提交后的副本）：退回整份依赖时守卫 ⑤ 与黄金 E01 红；M21 时黄金 M01 红；
  M23 时新 diff 用例红。测试未写入真实的 `~/.agent-workflow`。

## 8. Done 之后（2026-12-11）

- **现象**：夜间 `backend-full-nightly` 的 run 48836339237（`d3ec50985`，分片 3/16）红在 `RFC-682 task route read goldens [postgresql] > N01 node runs`：第一个调用 `t1` 录得 17 条语句、夹具是 18 条
  （结果相同，只少一条）。RFC-687 的实现门在 RFC-690 的夜间共享 PostgreSQL 应用批（同一进程跑 14 个文件）里以种子 5151 复现，单独跑通过。
- **原因**：少的是澄清历史索引的血统读（`WITH RECURSIVE lineage … migration_row_dispositions … LIMIT 1`，`platform/persistence/schema/history/dispositionArchive.ts`）。索引按数据库句柄的运行期上下文
  缓存在进程里（`WeakMap`）；守护进程在服务之前预热一次（`bootstrap/daemonApplication.ts` 的 `initializeClarifyHistory`），所以生产上没有任何路由调用会发这条读。黄金不预热：单独的进程里
  场景第一个读澄清导航的调用会发它（录夹具时就是这样），同一进程里先跑过别的文件、句柄被复用时就不发——共享批里由文件次序决定，是黄金对“新进程”的假设被批跑打破，不是行为变化。
- **修复**（本提交，测试与夹具，生产代码不动）：`tests/helpers/taskRouteReadGoldens.ts` 在每个场景录制之前、不计入录制地调一次 `initializeClarifyHistory(harness.db)`，与守护进程一样预热；
  夹具在当前代码上重录，只有 N01 的 `t1` 变：两个引擎各少这一条（SQLite 17 → 16、PostgreSQL 18 → 17），SQLite 的事件位置随之前移一位，结果与其余调用逐字节不变；新的 PostgreSQL 流哈希
  `d85fdb78…` 正是夜间 run 报出的“Received”。
- **验证**：同一 14 个文件的单元、种子 5151、夜间模式（全档、两个引擎、`--coverage`）经 CI 分片运行器自己的规划：修复前 181 / 1（就是 N01），修复后 182 / 0；黄金单独跑两个引擎 3 / 3；
  tsgo、eslint、prettier 无问题，池文件不变。
- **归属**：黄金是本会话 RFC-682 的产出，由 RFC-690 的夜间共享 PostgreSQL 批跑暴露；本会话修复。
