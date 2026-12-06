# RFC-657 技术设计：蒸馏来源、成员探查与已提交事件读改经 owner

源码路径如无特别说明均相对 `packages/backend/src/`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **逐条去向**：

   | 表                  | 文件                                                                        | 读什么                                                                 | 去向                         |
   | ------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------- |
   | `docVersions`       | `memory/infrastructure/memoryDistillReadStore.ts`（`listReviewSources`）    | 评审文档的 id、任务、决定、版本                                        | collaboration 的蒸馏来源查询 |
   | `taskFeedback`      | 同上（`listFeedbackSources`）                                               | 反馈的 id、任务、正文                                                  | 同上                         |
   | `docVersions`       | `memory/infrastructure/memoryDistillWorkStore.ts`（`listReviewSources`）    | 评审文档连同内容引用（得出 bodyPath，不解码正文）                      | 同上                         |
   | `reviewComments`    | 同上（`listReviewComments`）                                                | 文档的评论连同内容与锚点，按锚点排序                                   | 同上                         |
   | `taskFeedback`      | 同上（`listFeedbackSources`）                                               | 反馈                                                                   | 同上                         |
   | `taskCollaborators` | `integration/infrastructure/webhookDeliveryQueries.ts`（`terminalControl`） | 操作者在哪些目标任务上有成员行                                         | collaboration 的成员批量探查 |
   | `committedEvents`   | `collaboration/infrastructure/collaborationCommittedEventWsProjector.ts`    | collaboration 自己的问题派发已提交事件（不早于事件时间、按序、限 256） | 平台的已提交事件读接口       |

2. **形状**（按设计门修订）：
   - **collaboration 的蒸馏来源查询**：端口 `application/ports/reviewFeedbackSourceQueries.ts` 的 `ReviewFeedbackSourceQueries`，五个读——`listReviewDocuments`、
     `listReviewSources`、`listReviewComments`、`listFeedback`、`listFeedbackSources`（任务详情监控用的两个读保持轻量：不解码内容、不取内联字节，否则坏引用会抛、
     每个文档多读最多 64 KiB）；`public/queries.ts` 只导出接口类型；实现 `infrastructure/reviewFeedbackSourceQueries.ts` 的 `createReviewFeedbackSourceQueries(db)`
     （五条语句与 `contentRefOf`、`databaseContentText` 逐字搬，空输入不发语句），经 `composition.ts` 出口交给 bootstrap。memory 两份存储在 `clarifyAnswers` 之后必填接收
     `reviewFeedbackSources`；`ComposeMemoryOperationsOptions` 加这一项，`composeMemoryDistillQueries` 第三个参数接收。
   - **成员批量探查**：integration 在 `application/ports/webhookDeliveryQueries.ts` 声明 `WebhookDeliveryTaskMembership`；`createWebhookDeliveryQueries(db, taskTriggers,
members)` 与 `composeWebhookDeliveryRuntimeFor(db, taskTriggers, members)` 必填接收。collaboration 的实现放在只依赖 drizzle 与 sessionTables 的
     `infrastructure/taskMembershipProbe.ts`（`createTaskMembershipProbe(db).memberTaskIds(userId, taskIds)`）：纯内存批池里的用例要直接导入它，经 composition 或
     `taskCollaborationReads.ts` 导入会把带可变单例的模块图拉进来。语义：任何角色都算（含 observer）；按行返回，同一用户两个角色得两个 id，消费方的 Set 去重；
     特权操作者的捷径与空列表判断仍在 integration（管理员 / 系统 3 条 SELECT、普通操作者 4 条，与原来相同）。
   - **平台的已提交事件读**：`platform/events/committed/committedEventReads.ts` 的 `listCommittedEventPayloadsSince(db, { producer, family, eventType, occurredAtFrom,
limit })` 返回 `{ payloadJson }[]`，SQL 逐字搬；collaboration 的投影以原字面量调用。表归属门对模块以外的读有精确的逐文件许可（`rfc317-table-ownership` 的
     `GLOBAL_INFRASTRUCTURE`），为这个文件加一条（owner 自己的机制文件，不是债）；用通用文件名，S15 的 `autoDispatch` 按 `operationRef` 的读以后可进同一个文件。
   - **bootstrap**：`daemonModules/memory.ts` 交 `createReviewFeedbackSourceQueries(input.db)`，`daemonModules/integration.ts` 交 `createTaskMembershipProbe(input.db)`；两者都已在
     `BOOTSTRAP_FILES`，不新增装配文件。唯一的生产路径是 `composeDaemonApplication`（经 daemonSession）；CLI 与维护 worker 不建这些。
   - 不新增模块间依赖边：integration 与 collaboration 互不导入，collaboration 不导入 memory，memory 只经 public 导入 collaboration。
3. **账本**：JSON 账本删这 7 条（87 → 80）。

## 1. 改动

源码 15 个文件（11 个修改、4 个新增）；用例与登记 34 个文件——

- 新的 `reviewFeedbackSources` 参数或属性（25 个）：辅助文件 `memoryDistill.ts`、`productionPerformanceApplication.ts`；`memory-distill-*`、`memory-distiller-*`、
  `rfc349-memory-distill-postgresql-adapter`、`rfc359-w12-*` 三个、`rfc359-w4-b4a/b4c-adapters`、`rfc367-distill-*` 三个、`rfc370-node-run-prompt-bindings`、
  `rfc395-a2-task-*`、`rfc395-a3-oracle-query-cost`、`rfc395-w2fix-nb-regressions`、`rfc461-application-ws-push-through-ports`；
- 新的成员参数（3 个）：`rfc359-w4-b4b-adapters`（纯内存批池）、`rfc370-m3-event-inbox`、`rfc359-w7-integration-composition-roots`；
- 守卫随改：`rfc317-table-ownership`（`GLOBAL_INFRASTRUCTURE` 一条）、`rfc656-table-owner-corrections-boundary`（账本条数由“恰好 87”改为“不超过 87”——精确相等是 rfc317 的事，
  否则每一批都要改它）、`rfc565-bound-owner-reads-boundary`（投递运行时的调用文本锁改匹配新的多行前缀）；
- 账本 JSON、`architecture/guard-manifest.json`；新守卫。

## 2. 行为对拍

每条与原查询逐项同结果、同语句数、同排序，两个引擎一致；蒸馏读到的内容（含内联字节与内容引用解码）不变。

## 3. 测试策略

新增 `tests/rfc657-distill-membership-event-reads-boundary.test.ts`（登记 guard-manifest：ast、corpusScanner、语料下限 701、negativeFixture）。既有用例对这些读只覆盖
“`['missing']` → `[]`”，没有播种评论或成员行——设计门的 12 种突变在 11 个最相关的既有文件下全绿，所以本守卫是真正的检查：

1. **扫描**：7 个键既不是在用跨越也不在账本里；消费方文件不再读原来的表；正对照（owner 文件只读自己的表，平台文件唯一的模块外读是 `committedEvents`）；负对照
   （把任一张表加回消费方会被认出、逐字搬到 memory 的兄弟文件会生成账本里没有的键）。
2. **接线**：条件类型断言新依赖必填；锚定的源码锁（bootstrap memory 的导入、属性与 `Omit` 列表；bootstrap integration 整条语句；memory 组合的两份存储与蒸馏查询；五处委托；
   投递详情的捷径与空列表判断；投影以字面量调用）；导入隔离。
3. **双引擎对拍**（原语句内联为预言：值、SQL 文本与 SELECT 条数都相等）：评审文档（review-body-path、review-body、内联内容三种编码，另一任务的文档、缺失 id）；评论（乱序锚点、
   另一文档的评论、一条超过 64 KiB 存为库内字节的正文）；反馈（另一行、缺失 id）；成员（collaborator、observer、双角色、陌生人、别人的行、缺失任务；经
   `composeWebhookDeliveryRuntimeFor` 的可见 / 隐藏目标）；事件（恰在起始时间、`occurredAt` 并列由 `createdAt` 决定、更早或 producer / family / 类型不符被排除、上限 2、空区间）。
4. **突变**：31 种全部变红（m22 由既有 W9 投影用例、m28 由 rfc317 咬住，其余由本守卫）。

## 4. 偏离与余项

- **无偏离**。
- **余项**：S17 其余批次（RFC-654 design 附录 A）。

## 5. RFC-294 演进

- **本步承担**：S17 第四批，模块 JSON 账本 87 → 80。
- **留下**：见 §4。

## 6. 设计门记录

派生只读 subagent（只审功能）整批模拟：无阻断，4 应修全部采纳（S1 平台读的模块外许可；S2 成员探查放在只依赖 drizzle 的文件里；S3 两个既有守卫随改；S4 新接线只有新守卫
覆盖）。小项采纳：保留五个 owner 读（监控读保持轻量）；“时间之后”改“不早于”（查询用 `gte`）；写明成员语义；guard-manifest 行数同步。验证：门的集合 87 → 80、恰好这 7 条；
架构报告各计数相同（`composition-control-flow-integration` 只有行号平移，计数仍 1）；tsgo 0 错、改动的 46 个 TS 文件 eslint / prettier / oxlint 无告警；SQLite 358 个
选出文件 3,474 过（2 败即 S2 与 rfc565 锁，修后复验通过），117 个账本与语料扫描守卫 1,133 过（1 败即 S3，修后通过）；PostgreSQL 17.12 上守卫与蒸馏 / 投递 / 投影 /
组合 28 个文件 279 例全过。

## 7. 集中验证记录

- 以设计门的模拟补丁为底。tsgo 0 错；改动的 47 个 `.ts` 文件 eslint `--max-warnings 0` 无告警，oxlint 只有一条既有告警（`memory/composition.ts` 的 `export {}`，HEAD 已有）；
  prettier 无告警。
- 架构报告（工作树对 HEAD）：各门集合不变，只有 `composition-control-flow-integration` 一处行号平移（计数仍 1）。
- 选出的 431 个用例文件（全部改动用例、`tests/architecture/` 整目录、引用改动源码或改动辅助文件的用例）在 SQLite 上 4,039 例：4,035 过、4 跳过、0 败。
- PostgreSQL 取实现门与 CI（设计门已在 17.12 上跑过 28 个文件 279 例）。

## 8. 实现门记录

另起的派生只读 subagent（只审功能）：通过，无阻断、无应修。逐条对 HEAD 读过（读取次序、过滤、上限、语句数、内容解码与成员语义不变，同一数据库句柄，存储不开事务）；
唯一的生产构造点经 `composeDaemonApplication`，维护 worker 与 CLI 不建这些；src 里没有替身。PostgreSQL 17.12：指定的 20 个文件 183 例、相关的 22 个文件 261 例全过。
51 种突变（另 10 种在 PostgreSQL 上重跑）只有一种绿：成员探查自身的空输入判断（e4，今天 integration 先判空所以无害）。小项（采纳）：§1 文件计数订正为源码 15、用例与登记 34；
提案 G1 把成员探查写成 public 查询不准（它是 composition 出口、类型由 integration 的端口声明）；§0 表的工作存储一行写明只读内容引用；守卫补“空输入不发语句”的断言（e4 变红）。
