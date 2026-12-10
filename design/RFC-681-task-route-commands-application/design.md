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
     `withTaskExecutionAggregateWrite`），回调体由 application 内联写（端口 `TaskRouteCommandTransactions`）。
   - 会话九个成员，每个是 HEAD 的一次调用（多数是一条语句；`assertHistoryExecutable` 与 `mintNodeRun` 是 HEAD 既有助手的一次调用，内部多条语句）：`findTaskRun`、`assertHistoryExecutable`、
     `listRunsWithCheckpoints`、`interruptForRetry`（CAS）、`appendLifecycleTransition`、`lockTaskAggregate`、`mintNodeRun`、`appendNodeStatuses`、`syncDefinition`；查询成员返回查询本身；
     历史限制判定绑在会话上（同 RFC-679 的代理可见性）。
   - 事务外的读 `TaskRouteCommandReads`（十个成员，设计门补全）：任务投影 `loadTask`（六处）、根句柄上的 `listWithCheckpoints`（`:1425`、`:1960`）、运行选择读（同步摘要的家族历史
     `:1433`、仓库准备的槽位历史 `:2254`、铸行的继承读 `:2467`，`runSelection()` 每次调用新建，同 HEAD）、同步预览读（`syncPreviewReads()`，`:1608`，每次新建）、调用行状态、输出端口名、
     工作流版本与身份、冻结触发器预检。回滚效应 `TaskRouteContinuationEffects`：载入回滚目标（目标不带 `db`，`:1700`、`:1740`）、`git cat-file` 基线检查、杀进程树、回滚工作树。
     `TaskRouteCommandStore` 汇总运行器、读、效应与提交后发布；`TaskRetryDependencies`、`TaskWorkflowSyncDependencies` 在端口文件。
   - `requireTaskRow`（`:499-505`）只有命令侧调用方，连同它的 404 进 application；错误构造点因此是命令 30 个、读 14 个。
   - **值环**：`loadTask` 与工作流身份读（与 `taskProjection` 共用 `workflowIdentities`）留在 `taskRouteOperations.ts` 到 RFC-682；会话文件不得 import 它们（工厂也 import 会话文件，
     两边成值环，`backend-value-scc` 上限 0）。做法：会话文件的工厂以入参取 `loadTask` / 工作流身份，`taskRouteOperations.ts` 导出 `taskRouteCommandReads(source)`、
     `taskRouteCommandStore(source)` 供工厂与用例取用（临时，RFC-682 搬走）。
3. **`taskSplit.ts`**：任务创建的七种行改为 domain 里的结构化类型（由已结构化的 `TaskCreationInput` 各部分与新增列推出，`InitialTaskExecutionGeneration`、`taskMountAtCreation` 的返回类型
   覆盖其中两种），一律写成**类型别名**（如 `Pick<InitialTaskExecutionGeneration, keyof …>`）——接口没有隐式索引签名，`e2e/fixtures/model.ts:224-227` 以 `Record<string, unknown>` 传行，
   用接口 tsgo 就红（设计门实测）；infrastructure 的创建参与者加一处类型级检查（键是插入类型的子集且可赋值，多余键报错、类型不符也报错），放在插入语句之后
   （`rfc359-w7-task-insert-lineage-completeness` 按行号钉着 `taskCreationParticipant.ts` 的插入，新增的一个 import 使它下移一行，锁随改）；端口文件删除。
   余项：domain 的行类型取 application 端口里的类型（`domain/taskCreation.ts` 今天就这样）。
4. **不变量（实现与守卫都按这个写）**：
   - 四笔事务的回调仍内联在用例里、各自一个作用域；运行器内联转交（写成局部具名函数会让作用域消失、非字面量回调会抬高未解析回调，RFC-653 的下限 / 上限贴着，调研实测）；
     收口时按实测收紧 RFC-653 的下限；
   - 每个 404 / 409 仍在回调里抛；重试准入的 PostgreSQL 重放仍整段；重试铸行的继承读仍在根句柄上（PostgreSQL 上在事务之外）；
   - 时钟与 id：重试一次（`:2339`），子任务取消失败路径另两次（`:2436`、`:2438`）；同步一次（`:1990`）；升级各一次时钟（`:1651`）与 id（`:1669`）；
   - 30 个错误构造点原样（含随迁的 `requireTaskRow` 的 404；RFC-662 按码与状态计；动态码的表达式名 `code`、`input.code` 不变），不合并成助手；
   - 人工执行门用 `decodeTaskWorkgroupLaunchConfig(frozenTask.workgroupLaunchConfigJson).mode`（即 infrastructure 的 `taskWorkgroupConfigFromRow(...).launch`）：shared 有个同名的
     `taskWorkgroupConfigFromRow`（`schemas/workgroupRuntime.ts:176`）读的是运行期文档，不是启动配置，用错了两个引擎的黄金都看不出（设计门突变 M21），只有守卫拦；
   - 提交后的次序：重试是发布 → 子任务级联取消（失败时 `trySet(failed, allowTerminal)` 后 409）→ 铸行 → 发布 → 续跑 → 回读；同步是发布 → 回滚 → 续跑 → 回读；准入之前的回滚基线检查；
   - 同步七道门的次序、门里任务行的两次读、`awaitReleasedSettled` → `isActive` 的次序；回滚目标不带 `db`（否则会多出 RFC-328 的效应日志写）；
   - 升级与重试失败的 `trySet` 留在同一个文件（allowTerminal 账本与转移表预言按文件计），所以续跑安全与重试同在 `retryNode.ts`；`parseJson` 随读投影留下，application 用私有副本
     与 `frozenDefinitionOf`。
5. **文件布局**（设计门定稿）：

   | 文件                                                            | 内容                                                                                                   |
   | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
   | `application/taskRoutes/retryNode.ts`（新）                     | 重试与续跑安全                                                                                         |
   | `application/taskRoutes/syncWorkflow.ts`（新）                  | 同步、七道门、预览、同步摘要                                                                           |
   | `application/taskRoutes/taskRouteGates.ts`（新）                | `requireTaskRow`、人工执行门、可见工作流读取、`frozenDefinitionOf`                                     |
   | `domain/taskRetry.ts`（新）、`domain/taskCreationRows.ts`（新） | 重试的节点集合与可重试状态；任务创建的行类型                                                           |
   | `application/ports/taskRouteCommands.ts`（新）                  | 会话、运行器、事务外的读、回滚效应、提交后发布                                                         |
   | `infrastructure/taskRouteCommandSession.ts`（新）               | 运行器（三处转交）、会话（每成员 HEAD 的一次调用）、端口实现；0 个错误构造点                           |
   | `infrastructure/taskRouteOperations.ts`                         | 删去命令函数；读投影与工厂暂留，另导出 `taskRouteCommandReads` / `taskRouteCommandStore`（RFC-682 收） |
   | `application/ports/taskSplit.ts`                                | 删除                                                                                                   |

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
（会话每成员 HEAD 的一次调用、application 无语句构造）；事务形状（四个内联回调、运行器各一处转交）；逐用例的次序锚点、时钟与 id 个数、错误构造点、提交后次序；人工执行门用的解码器；
继承读在根句柄上。守卫要有语料下限与 guard-manifest 一行。设计门的 22 种突变守卫全抓（推送 CI 的 SQLite 核心分片即可），其中继承读挪进事务（M02）与快照读改可串行化（M18）
两个黄金都看不出（后者只有 PostgreSQL 黄金在夜跑里看得出）：这两条在推送 CI 上只靠守卫的源码判据，明确接受（不进推送 PostgreSQL 门——与 RFC-680 不同，这里没有只有 PostgreSQL
才能分辨、守卫又拦不住的判据）。

### 2.2 行为

- 新增入库的双引擎黄金：重试与同步的语句流、事件身份与行差（调研：这些命令今天没有语句级黄金），在 HEAD 上录、候选上对拍不重录；黄金助手里模拟并发写者的两处 `tasks`
  更新须在 `rfc395-fixture-direct-writes` 登记为 `native-persistence-protocol`；不用 `test.skipIf`（`test-suite-policy` 禁止未登记的），改用提前返回。
- 既有双引擎套件：`rfc359-w8-task-route-capability-parity`、`rfc359-w9-retry-rollback-parity`、`retry-cascade-kind-matrix`、`retry-node-guard-order`、`retry-node-no-review-cascade`、
  `rfc109-sync-task-workflow`、`rfc109-sync-route`、`rfc663-…-boundary`、`rfc359-w7-task-route-conformance`、`rfc395-run-mint-identities`、`lifecycle-property`、`lifecycle-transitions-current`；
  单引擎的 `helpers/retryEngine.ts` 一族。
- 设计门与实现门在两个引擎上对 HEAD 做完整对拍（全部语句含 BEGIN / 隔离级别 / COMMIT / ROLLBACK 与重放、端口与效应调用及位置、时钟与 id、已提交事件与身份、铸行、各表行差、应答与错误、日志）。

### 2.3 随改的锁（调研盘点，设计门复核）

设计门实测（只放生产改动与三处编译必改的用例时 23 个文件 26 例红，外加 `retryEngine`、`rfc395-a2-task-{definition,subject}` 的 tsgo 错）：

- RFC-653 的下限（`rfc629-shared-program-guards.test.ts:91-94`）收紧到实测（模拟 604 / 171 / 70 / 25；RFC-680 落地后重量）——不收紧的话“运行器包进具名函数”（M03，603 / 168 / 69）照过；
- `rfc376-structural-guards.test.ts:131-135` 的已知违规清空、`architecture/counts.json` 的 `module-layer-violations` 上限 1 → 0；`rfc328TaskExecutionLedger.ts:569` 的路径正则加会话文件；
  `scheduler-audit-s13` / `s14` / `s15`；allowTerminal 账本与转移表预言的文件键改指 `retryNode.ts`；`rfc395-selection-semantics-ledger` 夹具（两处家族历史读随迁）；
  `rfc317-workspace-phase` 的豁免键；`rfc359-w7-task-insert-lineage-completeness` 的行号；
- 读这份文件路径或名字的文本 / 语法树锁：`source-text-rfc066-pr-b-guards`、`rfc104`、`rfc108`、`rfc287-t13`、`rfc319-task27`、`rfc359-w58`、`rfc466`、`rfc470`、`rfc568`、
  `rfc395-task-definition-boundary`、`converged-twins`（其 guard-manifest 行数在 HEAD 就已过期：408 对 468）、`rfc663`、`rfc349-task-aggregate-transaction`；
- 取命令函数的用例与 `helpers/retryEngine.ts`、`rfc395-a2-task-{definition,subject}`；`rfc510`、`rfc514`、`rfc395-o2-closure` 与取 `splitTaskCreation` 的夹具不用改（签名不变，设计门实测）；
- RFC-624 迁移规则加 `RFC-681`（被删的 `taskSplit.ts` 路径与迁走名字的禁止 import；排在 RFC-680 之后，规则数随之再加一）；`rfc317-guard-corpus-floor` 与 guard-manifest（新守卫一行）。

## 3. 偏离与余项

- 无偏离。余项：工厂暂留 infrastructure 并调用 application 的命令用例，`taskRouteOperations.ts` 临时导出 `taskRouteCommandReads` / `taskRouteCommandStore`（RFC-682 收掉）；
  读投影与 `doc_versions` 跨越（RFC-682）；`history-only` 409（`taskRecoveryOperations.ts:1106-1123`）与 `trigger-context-invalid`（`frozenTaskTriggerPreflight.ts:61-64`）仍在共用的
  infrastructure 助手里抛（本批经会话与读端口原样调用它们，不在 AC-1 的“新文件不抛业务错误”之内）；W9-C2 在这些命令上的余项（失败路径的写、`QueryContext`、删除的上下文）
  落在迁移后的代码上，排在 RFC-682 之后（plan §6：`taskRouteOperations.ts` 同批只允许一个后继）。

## 4. RFC-294 演进

S15 第四批之一：任务路由的命令进 application；`module-layer-violations` 清零（`taskSplit.ts`）；S15 余评审、提问、澄清与任务路由的读投影（RFC-682）。不动 S17 账本。

## 5. 设计门（2026-12-09，通过；本 session 派生的只读 subagent，只审功能）

在 HEAD `68a8a1b0` 的临时导出上把整批改动做完（47 个文件，含入库黄金），两个引擎上与 HEAD 对拍，量了门，跑了全量与 22 种突变。结论：形状成立、无阻断；应修七条都是本文的缺口，
已折入：读端口的清单补全与 `requireTaskRow` 随迁（S1，§0 第 2 条）、值环的避法（S2）、行类型须是别名与类型检查的位置（S3，§0 第 3 条）、人工执行门的解码器（S4，§0 第 4 条）、
锁清单订正（S5，§2.3）、推送 CI 的 PostgreSQL 覆盖（S6，§2.1：明确只靠守卫）、RFC-653 下限收紧（S7，§2.3）；小项（“一次调用”的措辞、留在共用助手里的两个业务错误、续跑安全与
重试同文件、`parseJson` 的副本、RFC-624 规则、守卫的语料下限与 manifest、黄金记录模式写出的 JSON 要过 prettier）也已折入。

- **对拍**：经公共工厂驱动（回滚、杀进程、发布与触发器预检在模块级包装），每个引擎 39 个场景，覆盖重试的各分支（`history-only`、仍在运行、子任务级联取消含失败路径、继承与跳过、
  评审节点与调用行）、同步的七道门、预览与过期预览、回滚与续跑、PostgreSQL 的 40001 重放。SQLite 66 次调用（43 次错误路径）、1,658 条语句、509 个侧效事件（89 BEGIN / 84 COMMIT /
  5 ROLLBACK、40 个已提交事件、22 个铸行）；PostgreSQL 17.12 67 次调用、2,292 条语句、526 个事件（95 / 89 / 6、一次 40001 重放、43 个已提交事件、25 个铸行）。候选对 HEAD 0 差异，
  HEAD 自比 0 差异（ULID、nonce、摘要与墙钟按首次出现次序掩码）。行为套件（§2.2 与 `retryEngine` 一族、直接调用方，29 个文件，两个引擎）HEAD 与候选各 598 / 598；入库黄金在 HEAD
  录、候选重放 79 / 79。
- **门**：RFC-653 601 / 162 / 67 / 25 / 0 → 604 / 171 / 70 / 25 / 0；单例普查 235 逐条相同；rfc376 的 `module-layer-violations` 1 → 0；RFC-662 预言逐码逐类逐构造点相同；
  架构报表门只差 `module-layer-violations`；rfc328 账本分类相同；allowTerminal 与转移表的键改指 `retryNode.ts`、计数不变；模块分层、R2、depcheck、`lint:promises`、tsgo、eslint、prettier 通过。
- **全量**（SQLite）：3,340 个文件 28,398 例，28,247 过、144 跳过、7 红——5 例环境性（负载 35～80 下的超时与时序，复跑都过；`rfc321` 缺仓库历史），2 例是守卫草稿自己的问题
  （直写夹具登记、`skipIf`），已改；改动本身在锁随改之后 0 红。
- **突变**（22 种，都能过类型检查）：守卫全抓、SQLite 黄金抓 16 种，每种至少被一个推送 CI 的 SQLite 用例抓住；既有行为套件只抓得住其中 4 种。

模拟补丁（`rfc681-gate-sim.patch`）基于 `68a8a1b0`，待 RFC-680 提交后落到主树（guard-manifest、RFC-624 规则与 RFC-653 下限要与 RFC-680 的改动合并）。

## 6. 集中验证（2026-12-09）

模拟补丁基于 `68a8a1b0`；RFC-680 先提交（`7569ce15`），本批的补丁落到其后的主树：除 guard-manifest 与 RFC-624 迁移规则的两个文件外原样应用，这三处手工合并（本批的规则因此是第 42 条，
manifest 的新守卫一行排在 RFC-680 那行之后，各改动守卫的行数按实测同步）。候选 = HEAD `d0fc000d` + 工作树改动：

- **静态**：tsgo 0 错；eslint `--max-warnings 0`（改动的 41 个 TS 文件）、prettier、depcheck（4,976 个模块，0 违规）、`lint:promises` 干净；`architecture:report --gates` 在
  “HEAD + 候选”提交后的副本里退出 0，`module-layer-violations` 实测 0、门清单为空（在主树里它读已提交的源码，仍是 HEAD 的 1）。
- **后端全量**（SQLite，`--randomize`；四块并行、两个重文件单跑，每块独立 home 与临时目录；在提交后的副本里跑）：3,341 个文件 28,413 例，28,268 过、144 跳过、1 红——`rfc321`
  要可达的仓库历史，副本没有；同一用例在主树里 10 / 10 过。真实的 `~/.agent-workflow` 没有残留。
- **两个引擎**（临时 PostgreSQL 17.12，tmpfs）：设计门的 29 个行为文件、入库黄金与新守卫共 31 个文件 693 例全过，其中 283 例是 PostgreSQL 半边。
- **完整对拍**（AC-3）与突变：由实现门在最终候选上重做（§7）。

## 7. 实现门（2026-12-10，阻断项只在测试、已修；本 session 派生的只读 subagent，只审功能）

在最终候选（HEAD `d0fc000d` + 工作树；其间 HEAD 前进到 `06fb74dc`，只改文档；主树的 47 个路径与门所验的副本逐字节相同）上重做：

- **对拍**（AC-3）：沿用设计门的对拍、改用自己的路径归一，另补 8 个场景（同步遇不可解析的快照与无效的触发上下文、重试评审 / 澄清目标、同步准入的 PostgreSQL 40001 重放、运行中与
  已完成任务的预览、混合帧、人工执行门一例），经公共工厂驱动，每个引擎 47 个场景。SQLite 74 次调用（46 次错误路径）、1,991 条语句（103 BEGIN IMMEDIATE / 98 COMMIT / 5 ROLLBACK）、
  594 个侧效事件（484 次端口 / 效应调用、51 次发布、28 次时钟与 5 次 id）；PostgreSQL 17.12 76 次调用（46 次）、2,824 条语句（115 BEGIN，其中 50 个只读可重复读、25 个可串行化；
  108 COMMIT / 7 ROLLBACK；两次 40001 重放）、638 个侧效事件。候选对 HEAD 每个引擎各两轮 0 差异（语句文本、绑定值与次序、侧效位置、结果、错误的类与码 / 类别 / 消息 / 细节、行差、
  已提交事件与日志）；强制 `ANALYZE` 后 PostgreSQL 仍 0 差异；HEAD 重放入库黄金两个引擎各 40 / 40。
- **门**（AC-1 / 2 / 4）：同 §6——`module-layer-violations` 1 → 0、架构报表门只差这一项（`backend-value-scc` 仍 0）；RFC-653 601 / 162 / 67 / 25 / 0 → 604 / 171 / 70 / 25 / 0
  （rfc629 的下限即此）；单例普查 235 逐条相同；RFC-662 2,472 个构造点、预言逐条相同（命令 30 + 读 14 = HEAD 的 44）；`taskSplit.ts` 删除、无转出；tsgo、eslint、prettier、depcheck、
  `lint:promises` 通过。
- **突变**（37 种：设计门的 22 种按定稿改写，另加 15 种）：推送 CI 全抓（SQLite 核心分片 36 种、类型检查 1 种）。推送 CI 上继承读移进事务（M02）与快照读改可串行化（M18）只有守卫抓
  （M18 的 PostgreSQL 黄金在夜跑另抓），人工执行门改读运行期文档（M21）只有源码锁抓——同设计门的结论、已在 §0 / §5 接受；行为面上 M13、M16、M17、M22、M24、M28 只有入库黄金抓得住。
  §5 记既有行为套件抓 22 种里的 4 种，实现门在定稿的突变上量得 3 种（M14、M19、M20）。
- **阻断（只在测试）**：入库黄金的 SQLite 半边约 8% 的运行会红，而推送 CI 的 SQLite 核心分片跑它。`dump()` 按行的原始文本排序，同一毫秒铸出的两条 `node_runs` 的先后由 ULID 的随机部分
  决定；id 按在语句里首次出现编号，编号本身稳定，但 `added` 的次序随之变，`rows` 摘要跟着变（R12 整文件跑 1 / 12、1 / 24 红，单跑 30 / 30 过；R01、R10 同样暴露）。修法：编号之后
  再给每张表的 `removed` / `added` 排序；在 HEAD 上用修后的助手重录，夹具逐字节相同（79 / 79）。
- **应修（夜跑）**：黄金的 PostgreSQL 半边依赖查询计划。`listWithCheckpoints({ taskId })` 不给次序时没有 `ORDER BY`（`infrastructure/nodeRunQueries.ts:170-176`，HEAD 同此），
  自动 analyze 改了计划之后行序与其后语句 `IN (...)` 的绑定值跟着变（统计信息熬过每例的 TRUNCATE；HEAD 自比也出现过，强制 `ANALYZE` 在 HEAD 与候选上同样翻转——不是行为差异；
  缺省设置 10 / 10 过，`autovacuum_naptime=1s` 时 8 次里 4 次红）。修法：每个场景开始前关掉本文件数据库各表的 autovacuum（经 `executeFixtureDdl` 的一个 `DO` 块，幂等），
  `autovacuum_naptime=1s` 下 12 / 12 过。只有夜跑的 `backend-full-nightly` 在两个引擎上跑这个文件。
- **小项**：两处注释订正（端口文件的“三笔事务”改为三个原语上的四笔事务；`TaskRouteOperationsDependencies` 的注释注明三个函数已迁走、只剩工厂用它装配命令端口）；`rfc104` 新加的
  文本锁两处绑定都能匹配、分不出工厂那一处，改为只在 `taskRouteCommandStore` 的函数体里找并钉住工厂取它；黄金助手的临时仓库目录在文件跑完后删除。接受不改：工厂把命令存储构造一次
  （展开依赖对象），HEAD 每次调用读 `db` 与 `historyRestrictions`——唯一的生产调用方（`composition/providerRuntime.ts:374`）交的是普通值，等价；RFC-682 由 composition 构造，同样一次。
  另：本次推送因改了迁移档的 `rfc395-a2-task-definition` 会以 `mode=full` 跑 CI（含两个引擎的 8 分片迁移档）。
- **修后复验**：静态（tsgo；改动的 5 个文件的 eslint 与 prettier）通过；受影响的 78 个文件两个引擎 1,629 例全过（同实现门）；入库黄金 SQLite 连跑 20 次全过（每次 40 例），
  `autovacuum_naptime=1s` 下两个引擎连跑 8 次全过（每次 79 例）；跑完不再残留临时仓库目录。
