# RFC-682 设计：任务路由的读投影、工厂与 `doc_versions` 跨越

落点：task-execution 的 `application/taskRoutes/`（工厂与用例）、`application/ports/`（读端口）、`infrastructure/`（读适配）、`composition/`（装配）；collaboration 的
`infrastructure/taskCollaborationReads.ts`（`doc_versions` 的语句）与 task-execution 的 `composition/required-ports.ts`（SPI 方法）。RFC-294 S15 第四批之二。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **工厂进 application、不进 composition**：`createTaskRouteOperations` 里要调 `requireNodeRunPromptOperations`，放进 composition 会让 `rfc510` 红；工厂与访问门、multipart
   （解析器由入站注入）、diff、内建候选工作流读进 `application/taskRoutes/`。composition 新文件 `composition/taskRouteOperations.ts` 接手 `TaskRouteOperationsDependencies`，
   构造读适配、RFC-681 的命令存储与 RFC-675 留下的修复存储并交给 application 的工厂，不含语句级控制流（`composition-control-flow-task-execution` 上限 9）。
2. **读投影进读适配**：列表 / 摘要（`listRows`、告警计数、批量失败码，连同单飞合并 `taskListFlights`）、详情（`taskProjection`）、节点运行（历史、评审、澄清导航、提示、记忆、输出、
   分支轨迹、内容文本）、事件与 stdout 的语句与映射原样迁入 `infrastructure/taskRouteReads.ts`，经 `application/ports/taskRouteReads.ts` 交给 application；
   application 不能取的 infrastructure 类型（`TasksListRealtimeTopic`、`WorkflowNameExpression`、`TaskMembershipSubquery`、`WorkflowExecutionQueriesFactory`、`TaskReadRow`）留在读适配。
   RFC-681 的临时导出（`taskRouteCommandReads`、`taskRouteCommandStore`）收掉：命令存储改由 composition 构造，`loadTask` 与工作流身份由读适配交入。
3. **`doc_versions`**（S17 一条）：在 collaboration 实现的 `TaskNodeRunClarifyNavPort`（`composition/required-ports.ts:129`）加 `reviewDocumentVersions(taskId)`，HEAD 的那条语句
   （9 列）原样迁入 collaboration 的 `infrastructure/taskCollaborationReads.ts`；方法写成非 async、返回查询本身，让节点运行投影的 `Promise.all` 里各读的开始次序（历史 → 澄清导航 →
   评审文档版本）与 HEAD 相同。不改端口名（`rfc294Target.ts:100` 的条目不动、不新增 required SPI 边）；两个用例桩补新方法。账本 2 → 1、`INITIAL_DEBT` 删一个哈希；`OPEN_SUCCESSORS`
   保留 `RFC-294 S15`（澄清的 `autoDispatch.ts` 一条还在）。
4. **不变量**：每条语句逐字；单飞合并的键与时机；访问门的次序与 404；14 个读侧错误构造点原样（RFC-662）；`listRows` 的子查询与片段组合；节点运行投影的并发读的开始次序；
   diff 的 409 / 410；multipart 的三个校验错误与来源任务可见性的 404。
5. **删除**：`infrastructure/taskRouteOperations.ts` 删除、不留转出；RFC-624 迁移规则登记（被删路径与迁走名字的禁止 import）。

## 1. 盘点（调研于 `de57b4fc`；RFC-681 之后由设计门复核行号）

- 读投影：列表 / 摘要（`:610-671` 的 `listRows`、`:684` 告警计数、`:693` 批量失败码、`:718-742` 单飞合并）、详情（`:389-479`）、节点运行（`:1006` 起，`:1024` 的 `Promise.all` 含
  `doc_versions` 读 `:1026-1039`）、事件与 stdout（`:1149-1240`）、diff（`:1321` 起，409 / 410）。
- 访问门 `:856`、`:870`、`:880`、`:890`（经 `taskAccessRow`，404）；multipart 启动 `:922`；内建候选工作流 `:382`；工厂 `:2565`（RFC-681 之后行号变）。
- 调用方：`composition/providerRuntime.ts:56-59`、`:374`（`routes.tasks`、自动修复、托管恢复消费方）；HTTP `inbound/http/taskRoutes.ts`；MCP `inbound/mcp/taskTools.ts`；
  bootstrap `daemonHttpComposition.ts:325-341`、`daemonModules/digitalEmployee.ts`、`daemonModules/taskExecution.ts`；workspace-insight 的路由；`scripts/perf-sweep.ts`。

## 2. 测试策略

- **新守卫** `tests/rfc682-task-route-queries-application-boundary.test.ts`：落位（旧文件不在、无转出；工厂在 application；读投影语句只在读适配）、分层（application 不取 infrastructure
  类型、drizzle、hono）、`doc_versions` 键不在账本与实测集合、collaboration 的方法非 async 且是那条语句、composition 无控制流；两个引擎上对拍迁入 collaboration 的那条语句（内联 HEAD
  语句作预言）与节点运行投影的评审轮次字段；负对照。
- **行为套件**（两个引擎）：`rfc359-w5hn-task-read-route-provider-parity`、`rfc359-w7-task-route-conformance`、`api-task-review-nav-kind-rfc158`、`api-task-review-round-start`、
  `rfc161-clarify-nav-kind`、列表一族（rfc108、rfc232、rfc243、rfc298、rfc310、`tasks-*`）、`rfc359-task-list-inflight-key`、`rfc311-stdout-tail`、`events-archive`、`task-diff-*`、
  `rfc370-task-workspace-read-queries`、`module-contract-task-execution`。
- **随改的锁**（调研盘点，设计门列全）：RFC-673 单例清单（`taskListFlights` 的文件）；S17 账本与 `INITIAL_DEBT`；`rfc510` 的调用点计数、`rfc514`；读这个文件路径的文本 / 语法树锁
  （`rfc395-o2-closure`、`converged-twins` 等）；`packages/frontend/tests/diff.test.ts:160`（读后台路径）；取读投影函数的用例与 `scripts/perf-sweep.ts`；两个 clarify-nav 用例桩
  （`rfc395-w2fix-nb-regressions.test.ts:539`、`rfc395-run-mint-identities.test.ts:401`）；RFC-624 迁移规则；guard-manifest。

## 3. 偏离与余项

- 无偏离。余项：W9-C2 在这些路由上的 `QueryContext`、请求 id 与删除的上下文排在本 RFC 之后；S15 余评审、提问、澄清（含 `autoDispatch.ts` 的 S17 一条）。

## 4. RFC-294 演进

S15 第四批之二：任务路由整份离开 infrastructure；S17 账本 2 → 1（余澄清的一条）。

## 5. 设计门（待做；排在 RFC-681 的实现门之后）
