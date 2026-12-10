# RFC-681 设计：任务路由的命令用例归位 application

落点：task-execution 的 `application/taskRoutes/`（命令用例）、`application/ports/taskRouteCommands.ts`（端口）、`domain/`（规则与任务创建的行类型）、
`infrastructure/taskRouteCommandSession.ts`（运行器、会话与端口实现）。RFC-294 S15 第四批之一。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **拆两批**：S15 第四批（`taskRouteOperations.ts`，约 2,840 行、约 75 个测试与锁文件）分 RFC-681（命令与 `taskSplit.ts`）与 RFC-682（读投影、工厂、`doc_versions` 跨越、删旧文件）。
   命令先行：工厂暂留 infrastructure、调用 application 的命令用例（RFC-675 先例，记为 §3 余项，RFC-682 收掉）；读先行则要先给读投影立端口、命令却仍在 infrastructure，中间态更乱。
   `doc_versions` 的读在读投影 `taskNodeRunsProjection` 里，随 RFC-682 走。
2. **形状：事务内会话**（RFC-679 的形状；调研逐笔核对）：
   - 四笔事务都先读后判，两笔在语句之间调外部端口，每个 404 / 409 都在回调里抛（`snapshotRead` 与 `transaction` 遇抛回滚，`databaseTransaction.ts:303`、`:339`）。
   - 不取 RFC-674 / 675 的“一笔事务一个存储方法”：重试铸行的“读 → 判 → 铸”循环会整段留在 infrastructure（违反 C10）；改成存储返回 `null` 再在外面抛，会把 ROLLBACK 变成 COMMIT。
   - 不取 RFC-486 的请求对象：铸行的输入依赖事务内读到的行（`nodeRunMintIdentityForSlot`、`nextRetryIndex`），只能退化成回调。
   - 运行器三个成员（`snapshotRead`、`serializable`、`aggregateWrite`）各自一处内联转交 HEAD 的原语（`databaseSessionFor(db).snapshotRead`、`withSerializableTaskExecution`、
     `withTaskExecutionAggregateWrite`），回调体由 application 内联写；会话成员每个是 HEAD 的一条语句（初拟：`findTaskRun`、`assertHistoryExecutable`、`listRunsWithCheckpoints`、
     `interruptForRetry`、`appendLifecycleTransition`、`lockTaskAggregate`、`mintNodeRun`、`appendNodeStatuses`、`syncDefinition`，以设计门模拟为准）；事务外的读（任务行、调用行状态、
     输出端口名、工作流版本与身份、冻结触发器预检、根句柄上的继承读）与回滚效应（`git cat-file` 基线检查、杀进程树、回滚工作树）各成端口；提交后发布经端口。
3. **`taskSplit.ts`**：任务创建的七种行改为 domain 里的结构化类型（由已结构化的 `TaskCreationInput` 各部分与新增列推出，`InitialTaskExecutionGeneration`、`taskMountAtCreation` 的返回类型
   覆盖其中两种）；infrastructure 的创建参与者加一处类型级检查（键是插入类型的子集且可赋值），保住今天显式注解给的多余键防护；端口文件删除。
4. **不变量（实现与守卫都按这个写）**：
   - 四笔事务的回调仍内联在用例里、各自一个作用域；运行器内联转交（写成局部具名函数会让作用域消失、非字面量回调会抬高未解析回调，RFC-653 的下限 / 上限贴着，调研实测）；
     收口时按实测收紧 RFC-653 的下限；
   - 每个 404 / 409 仍在回调里抛；重试准入的 PostgreSQL 重放仍整段；重试铸行的继承读仍在根句柄上（PostgreSQL 上在事务之外）；
   - 时钟与 id：重试一次（`:2339`），子任务取消失败路径另两次（`:2436`、`:2438`）；同步一次（`:1990`）；升级各一次时钟（`:1651`）与 id（`:1669`）；
   - 29 个错误构造点原样（RFC-662 按码与状态计；动态码的表达式名 `code`、`input.code` 不变），不合并成助手；
   - 提交后的次序：重试是发布 → 子任务级联取消（失败时 `trySet(failed, allowTerminal)` 后 409）→ 铸行 → 发布 → 续跑 → 回读；同步是发布 → 回滚 → 续跑 → 回读；准入之前的回滚基线检查；
   - 同步七道门的次序、门里任务行的两次读、`awaitReleasedSettled` → `isActive` 的次序；回滚目标不带 `db`（否则会多出 RFC-328 的效应日志写）；
   - 升级与重试失败的 `trySet` 留在同一个文件（allowTerminal 账本与转移表预言按文件计）。
5. **文件布局**（初拟，设计门定稿）：

   | 文件                                                            | 内容                                                                          |
   | --------------------------------------------------------------- | ----------------------------------------------------------------------------- |
   | `application/taskRoutes/*.ts`（新）                             | 重试、同步（七道门、预览、同步摘要）、续跑安全、人工执行门、可见工作流读取    |
   | `domain/taskRetry.ts`（新）、`domain/taskCreationRows.ts`（新） | 重试的节点集合与可重试状态；任务创建的行类型                                  |
   | `application/ports/taskRouteCommands.ts`（新）                  | 会话、运行器、事务外的读、回滚效应、提交后发布                                |
   | `infrastructure/taskRouteCommandSession.ts`（新）               | 运行器（三处转交）、会话（每成员一条语句）、端口实现                          |
   | `infrastructure/taskRouteOperations.ts`                         | 删去命令函数；读投影与工厂暂留（工厂调用 application 的命令用例，RFC-682 收） |
   | `application/ports/taskSplit.ts`                                | 删除                                                                          |

## 1. 盘点（HEAD `de57b4fc`，调研）

| 事务     | 位置         | 原语                                       | 事务内（按次序）                                                                                               | 回调里抛                |
| -------- | ------------ | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ----------------------- |
| 重试读   | `:2201-2223` | `databaseSessionFor(db).snapshotRead`      | 读请求的运行行 → 404 → 历史限制判定（外部端口）→ 带检查点的运行列表                                            | 404、409 `history-only` |
| 重试准入 | `:2355-2404` | `withSerializableTaskExecution`（PG 重放） | 历史判定 → 任务行 CAS 到 `interrupted`（状态 / 修订 / `fence IS NULL`，RETURNING）→ 409 → 生命周期事件（交棒） | 409 ×2                  |
| 重试铸行 | `:2453-2542` | `withTaskExecutionAggregateWrite`          | 锁根 → 逐受影响节点：根句柄上的继承读 → 跳过判定 → 铸行 → 有铸行则节点状态事件                                 | —                       |
| 同步     | `:1991-2023` | `withSerializableTaskExecution`            | 定义写参与者 `syncWorkflow` → `null` 则 409 → 生命周期事件                                                     | 409                     |

- 命令侧的错误构造点 29 个（文件共 44 个，读投影 15 个随 RFC-682）；命令侧事务外的读、效应与发布见调研记录。
- RFC-653 实测：本文件 4 个作用域（`:1991`、`:2201`、`:2355`、`:2453`，全部内联），0 个转交、0 个入口声明、0 个未解析回调；全仓 601 / 162 / 67 / 25、0 条发现。

## 2. 测试策略

### 2.1 新守卫 `tests/rfc681-task-route-commands-application-boundary.test.ts`

源码判据带负对照：落位（命令函数只在 application、旧位置不留转出、`taskSplit.ts` 不在）；分层（application / domain 不取 infrastructure、drizzle、hono、持久化表面）；语句只在会话
（会话每成员一条语句、application 无语句构造）；事务形状（四个内联回调、运行器各一处转交）；逐用例的次序锚点、时钟与 id 个数、错误构造点、提交后次序。

### 2.2 行为

- 新增入库的双引擎黄金：重试与同步的语句流、事件身份与行差（调研：这些命令今天没有语句级黄金），在 HEAD 上录、候选上对拍不重录。
- 既有双引擎套件：`rfc359-w8-task-route-capability-parity`、`rfc359-w9-retry-rollback-parity`、`retry-cascade-kind-matrix`、`retry-node-guard-order`、`retry-node-no-review-cascade`、
  `rfc109-sync-task-workflow`、`rfc109-sync-route`、`rfc663-…-boundary`、`rfc359-w7-task-route-conformance`、`rfc395-run-mint-identities`、`lifecycle-property`、`lifecycle-transitions-current`；
  单引擎的 `helpers/retryEngine.ts` 一族。
- 设计门与实现门在两个引擎上对 HEAD 做完整对拍（全部语句含 BEGIN / 隔离级别 / COMMIT / ROLLBACK 与重放、端口与效应调用及位置、时钟与 id、已提交事件与身份、铸行、各表行差、应答与错误、日志）。

### 2.3 随改的锁（调研盘点，设计门复核）

RFC-653 的下限（`rfc629-shared-program-guards.test.ts:91-94`，收口收紧）；`rfc376-structural-guards.test.ts:131-135` 的已知违规与 `architecture/counts.json` 的 `module-layer-violations`；
`rfc328TaskExecutionLedger.ts:569` 的路径正则；`scheduler-audit-s14` 的状态写键；allowTerminal 账本与转移表预言的文件键；`rfc510`、`rfc514` 的调用点计数；读这份文件路径的文本 / 语法树锁
（`rfc395-o2-closure`、`rfc395-task-definition-boundary`、`converged-twins`、`rfc663`、`rfc349-task-aggregate-transaction` 等，设计门列全）；取命令函数的用例与 `helpers/retryEngine.ts`；
取 `TaskCreationSplit` 的夹具（`helpers/model/task.ts`、`taskBulk.ts`、rfc244、rfc630、rfc395-task-subject-target）；RFC-624 迁移规则（若有路径删除）；guard-manifest。

## 3. 偏离与余项

- 无偏离。余项：工厂暂留 infrastructure 并调用 application 的命令用例（RFC-682 收掉）；读投影与 `doc_versions` 跨越（RFC-682）；W9-C2 在这些命令上的余项（失败路径的写、`QueryContext`、
  删除的上下文）落在迁移后的代码上，排在 RFC-682 之后（plan §6：`taskRouteOperations.ts` 同批只允许一个后继）。

## 4. RFC-294 演进

S15 第四批之一：任务路由的命令进 application；`module-layer-violations` 清零（`taskSplit.ts`）；S15 余评审、提问、澄清与任务路由的读投影（RFC-682）。不动 S17 账本。

## 5. 设计门（待做；排在 RFC-680 的设计门之后）
