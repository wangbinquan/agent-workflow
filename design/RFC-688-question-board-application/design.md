# RFC-688 设计：提问看板与手动提问打开的用例归位 application

落点：collaboration 的 `application/questions/`（用例）、`application/ports/`（读端口、会话、运行器、存储与依赖）、`domain/`（任务是否接受提问）、`infrastructure/questions/`
（读端口、会话、存储与写入协议的实现）。RFC-294 S15 第七批之一。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **范围**：整个 `taskQuestions.ts`（1,482 行）与 `manualQuestionOpenWriter.ts`（178 行，本批补入 S15 清单），一个 RFC。
   - 不拆读与命令：列表的 GET 自己写（每轮一笔对账事务），`loadEntry`、`deriveEntryPhase`、`resolveDispatchedEntryHandler` 由列表与命令共用；17 个测试文件同时取列表与改派。
   - 打开写入随本批：它在可串行化事务里判定（任务缺失、终态两个 409 与重放的裸 `Error`）并拼装门请求，是用例；`rfc333` 的 T7 同时钉看板与写入，一批改一次。单拆成约 180 行的
     RFC 要另立守卫、黄金与账本。
   - 测试取 HEAD 签名的新助手 `tests/helpers/questionUseCases.ts`（以生产工厂构造，RFC-683 的做法；RFC-689 在其上补派发）。
2. **停靠预言**（`loadUndispatchedDesignerTargets`、`hasUndispatchedDesignerQuestions`、`loadUndispatchedSelfQuestionerTargets`、`loadUndispatchedParkTargets` 与助手，`:484-805`）：
   没有生产调用方（调度用 `taskDagCollaborationOperations.ts` 的副本，恢复用 `taskCollaborationReads.ts` 与 task-execution 的副本），逐字移到 `tests/helpers/questionParkOracles.ts`，
   7 个测试文件改 import；`rfc128-p5-d` 的两处全角色调用（`:1401`、`:1422`）改指生产的调度函数。调研实测 31 / 31 处调用与生产的结果相同（运行读一个走 `list({taskId})`、
   一个走 `familyHistory`，只在迁移写入的 history-only 行上可能分叉，现网引擎不写这种行）；20 处设计者与 9 处自身 / 提问者的断言按角色查，改指全角色的生产函数会改变断言的意思，
   所以不删。
3. **形状**（调研逐笔核对，设计门按整批模拟定稿）：
   - **看板读端口**（根句柄，12 个成员，一成员一条 HEAD 语句或一次 task-execution 参与者调用，交回查询本身）：轮次、任务状态、条目、任务运行、有输出的运行、作答投影（整段投影）、
     单条条目、按来源的轮次、节点的运行 id、定义上下文、派发上下文、轮次状态。
   - **看板运行器与会话**：运行器一个成员，内联转交 `databaseSessionFor(db).transaction`（四笔事务唯一的原语）；会话 8 个成员：对账（`reconcileRoundEntriesTx`，与落定会话同一成员）、
     未派发条目读、手动条目换目标、设计者条目状态读、删条目、设计者条目读、改设计者目标、插设计者条目。四个回调（列表的逐轮对账、改派的三笔）内联在用例里。
   - **看板存储**（根句柄的三条写）：确认、移入待下发（交回受影响行数）、移出待下发。
   - **依赖**：`{ reads, store, permits: TaskExecutionPermits, commandContext() }`——锁 B 经执行许可（锚点 `getTaskQuestionWriteSem(entry.taskId).run` 原样可见）；手动提问的命令上下文由
     依赖里的工厂在 HEAD 的同一位置造出（RFC-684 的做法，infrastructure 以 `createCollaborationCommandContext` 实现，闭包取任务锁、历史限制与角色策略）。
   - **手动提问打开**：`ManualQuestionOpenCreation`（今天是转交）成为用例——事务前取 `at` 与三个 id，可串行化回调内联（读任务、两个 409、拼装投影与请求、开操作、重放的裸 `Error`、
     插入、标记准备、记已提交事件），运行器返回后发布。存储：可串行化运行器（内联转交 `databaseSessionFor(db).serializable`）、会话 5 个成员（任务上下文、`journal.beginTx`、
     插入、`journal.markPreparedTx`、打开事件）、提交后发布。决定日志留在 infrastructure、经会话成员取用（RFC-685 §0.2）。这个会话自成一个工厂，不与看板会话合并：唯一插入扫描
     （`rfc359-w8-t29`）把带 `tx` 形参的函数当一个作用域，`insertOne(tx, taskQuestions, …)` 没有 `onConflictDo*`，同一工厂里的 `.from(taskQuestions)` 读会成为精确账本上的新发现。
   - **写入协议**留在 infrastructure，移到 `infrastructure/questions/taskQuestionEntries.ts`：`reconcileRoundEntriesTx`（连同 `parseQuestions`、`graphForRound`；`excluded.*` upsert、`lastPerKey`、
     自己的时钟与 ULID）与 `loadSealedQuestionIds`；落定会话（`sealStore.ts`）、自动派发读端口（`autoDispatchStore.ts`）与看板会话共用。
   - **问题派发**（仍在 infrastructure，RFC-689 迁）：关闭集合 `QUESTION_DISPATCH_CLOSED_TASK_STATUSES` 与 `assertTaskAcceptsQuestions` 逐字进 `domain/taskQuestionAdmission.ts`；
     `taskNodeHasRun` 在 application，派发在自己的句柄上建看板读端口调用它（infrastructure → application 合乎分层规则，RFC-684 §0.3 同法）。
4. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；
   - 列表：按读到的次序逐轮对账；取消 / 放弃的轮次在开事务之前跳过；没有问题的轮次照样开一笔空事务再提交（实测）；终态任务的过滤在对账之后（先写再返回 `[]`）；
   - 改派：三个 `alreadyDispatched` 409 照 HEAD 在**空提交之后**抛——回调里只置标记并正常返回，用例在运行器返回后抛（HEAD 先提交；改成回调里抛会把 COMMIT 变成 ROLLBACK）；
     澄清分支读两次轮次（HEAD 原样）；
   - 移入待下发：未落定的 409 在锁 B 之前；
   - 时钟与 id 的位置（对账事务内一次 `Date.now` 与每行一次 `ulid`；确认两次；手动换目标事务内两次；加设计者事务前一次、插入路径事务内一次 `ulid`；移入两次、移出一次，都在锁 B 里；
     打开写入事务前 `at` 与三个 `ulid(at)`、回调内一次 `ulid(at)`——PostgreSQL 40001 重放时再取）；
   - 错误构造点原样（看板 22、打开写入 2 个 409 与 1 个裸 `Error`；RFC-662 按码计），手动输入的 422 不合并成助手；
   - 延迟 `import`：路由适配的看板载入（`collaborationRouteOperations.ts:37`）照旧延迟，只延迟一个 import——静态绑定用例与依赖工厂的入口（RFC-685 实现门 N1：两个顺序的延迟 import 让用例晚几个微任务轮次才开始，锁与写的时序与 HEAD 不同；RFC-683 §0.4 的两个延迟不再沿用）。看板经问题派发早已由组合根静态载入，延迟不改变载入时机，保留的是 HEAD 的写法（RFC-689 调研更正，见其 design §0.4）；命令上下文对打开写入存储的构造照旧静态；
   - 行类型：application 不取 `PersistenceTables`——轮次复用 RFC-683 的 28 列 `ClarifySealRound`，条目新立 29 列的 `task_questions` 结构化别名，infrastructure 做逐键、双向的类型相等检查；
     作答摘要的入参取 `Pick<ReturnType<typeof projectClarifyAnswers>, 'firstAnswer'>`；不加模块级状态（RFC-673）。
5. **文件布局**（设计门定稿）：

   | 文件                                                                              | 内容                                                                                                              |
   | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
   | `domain/taskQuestionAdmission.ts`（新）                                           | 关闭集合与 `assertTaskAcceptsQuestions`（逐字）；可选：纯视图构造、`summarizeAnswer`、快照到 agent 节点 id 的解析 |
   | `application/questions/taskQuestionBoard.ts`（新）                                | 列表、确认、改派、移入 / 移出、新建手动提问、`taskNodeHasRun`，各为 `(dependencies, args)`；私有助手              |
   | `application/ports/taskQuestionBoard.ts`（新）                                    | 读端口、运行器与会话、存储、依赖、`task_questions` 的结构化别名、操作者类型                                       |
   | `application/createManualQuestionOpen.ts`                                         | `ManualQuestionOpenCreation` 成为用例（回调内联、错误原处抛、提交后发布）                                         |
   | `application/ports/manualQuestionOpenWriter.ts`                                   | 改为打开写入的存储端口（运行器、会话、发布）与打开事件的结构化入参                                                |
   | `infrastructure/questions/taskQuestionEntries.ts`（新）                           | 写入协议（逐字）                                                                                                  |
   | `infrastructure/questions/taskQuestionBoardStore.ts`（新）                        | 读端口、运行器与会话、存储的实现（语句逐字）、依赖工厂、行类型检查                                                |
   | `infrastructure/manualQuestionOpenWriter.ts`                                      | 改为打开写入的存储实现（可串行化运行器、会话、发布）；命令上下文照旧构造                                          |
   | `infrastructure/taskQuestions.ts`                                                 | 删除                                                                                                              |
   | `collaborationRouteOperations.ts`                                                 | `questions.*` 改取入口（只延迟它一个，入口静态取用例与依赖工厂）                                                  |
   | `taskQuestionDispatch.ts`、`clarify/sealStore.ts`、`clarify/autoDispatchStore.ts` | 改取 domain / application / 写入协议的新位置                                                                      |
   | `tests/helpers/questionParkOracles.ts`（新）                                      | 四个停靠预言（逐字）                                                                                              |

## 1. 盘点（调研于 RFC-683 的代码 `91f9053c`）

- 列表 `:317-455`：轮次（`:327`，根句柄，无 `ORDER BY`）→ 逐轮对账（`:328` 经 `:219`）→ 任务状态（`:335-338`），终态返回 `[]`（`:339`）→ 条目（`:341`，无 `ORDER BY`，即应答次序）→
  运行（`:344`，`list({taskId})` 是快照读）→ 输出（`:345-349`）→ 作答投影 `Promise.all`（`:351-355`）→ 映射（键序 `:380-405`、`:429-452`）。21 个测试文件。
- 确认 `:970-997`（3 个文件）；改派 `:1018-1238`：手动分支事务 `:1064-1081`、409 `:1082-1087`；澄清分支删除事务 `:1120-1140`、409 `:1141-1146`；加 / 改事务 `:1160-1230`
  （事务前 `Date.now()` `:1159`，插入 `ulid()` `:1194`）、409 `:1231-1236`（17 个文件）；移入 / 移出 `:1269-1333`（锁 B `:1287`；4 个文件，传测试的执行许可）；新建手动提问
  `:1384-1482`（命令上下文在 `:1466-1472` 造，2 个文件）。
- 写入协议 `reconcileRoundEntriesTx` `:147-208`（`sealStore.ts:98`）、`loadSealedQuestionIds` `:228-240`（`autoDispatchStore.ts:86`）；`reconcileTaskQuestionsForRound` `:213-220`
  （内部 `:328`，测试 2 个文件）。
- 派发取用：`QUESTION_DISPATCH_CLOSED_TASK_STATUSES` `:1349-1352`（`taskQuestionDispatch.ts:1310`）、`assertTaskAcceptsQuestions` `:1356-1363`（`:916`）、`taskNodeHasRun` `:893-906`（`:2341`）。
- 打开写入 `manualQuestionOpenWriter.ts:47-177`：可串行化事务 `:52`、409 `:65-67` / `:68-73`、回调内 `ulid(at)` `:78`、`journal.beginTx` `:140-146`、重放的裸 `Error` `:147`、
  插入 `:148`、`markPreparedTx` `:149-155`、打开事件 `:156-167`、提交后发布 `:175`。调用链：看板 `:1465-1480` → `application/commandEntries.ts:115-126` →
  `application/createManualQuestionOpen.ts:12-17` → 写入；构造在 `collaborationCommandContext.ts:89-93`。
- 错误：看板 22（`loadEntry` 1、工作组成员宿主 1、确认 1、改派 8、移入 2、`assertTaskAcceptsQuestions` 1、手动 8）；打开写入 2 个 409 与 1 个裸 `Error`。RFC-653：看板 4 个内联作用域
  （`:219`、`:1064`、`:1120`、`:1160`），打开写入 1 个（`:52`），0 转发、0 未解析；全仓 605 / 174 / 71 / 25 / 0（RFC-683 之后）。RFC-673 无条目。表全属 collaboration。
- 测试：取 `taskQuestions.ts` 的 30 个（22 个也用 RFC-683 的助手、17 个也取派发、20 个也取 `clarify/service`——RFC-684 先改），取打开写入的 1 个（`rfc359-w4-d26`）；文本锁约 9 个文件。

## 2. 测试策略

- **新守卫** `tests/rfc688-question-board-application-boundary.test.ts`：落位（旧文件不在、无转出、迁走的名字各只在新位置声明一次、停靠预言只在测试助手里）；分层；语句只在读端口、会话、
  存储与写入协议；回调内联、运行器一处转交；改派的三个 409 在运行器返回之后、回调之外；锁 B 在未落定的 409 之后；时钟与 id 个数；按函数的错误构造点；路由适配只延迟一个 import（入口）；
  打开写入的会话自成工厂；负对照；语料下限与 guard-manifest 一行。
- **入库黄金**（今天没有看板的黄金；HEAD 录、候选重放）：经路由操作的 `questions`（列表、新建手动、确认、改派、移入 / 移出）、经 `createManualQuestionOpen(context)`（写入在事务里的拒绝与
  同门冲突）、派发取用这几个规则的两个拒绝（`task-terminal`、`task-question-unsafe-dispatch-target`）。场景按调研 §8：列表（各轮次状态、重复的问题 id、零问题的轮次、各阶段的手动条目、
  两个过滤、终态任务、无条目、消失的轮次、作答摘要、重复 GET）；确认（404、409、成功、已确认）；改派（非 agent 目标；手动——终态、未运行、工作组成员宿主、CAS 输、换成；澄清——终态、
  轮次缺失、删除的三态、加设计者时 `sealedAt` 的三个来源与 `stagedAt` 继承、改目标、已派发）；移入 / 移出（未落定、移入、已派发、连带移出、手动条目、旧的整轮作答）；新建手动（各拒绝、
  成功与发布的事件）。按 RFC-681 §7 / RFC-682 §7：行差在 id 编号之后排序；PostgreSQL 每个场景前关掉本库各表的 autovacuum（条目、轮次、运行的读都无 `ORDER BY`，条目次序就是应答次序，
  两个引擎各录一份）；`Promise.all` 的作答投影按多重集合记；单调 ULID。**新的抖动源**：每次 GET 改写每条问者条目的 `updated_at`，重复 GET 的行在行差里出不出现取决于毫秒有没有跳——
  用严格递增的假时钟，或在遮掉墙钟列之后再做行差。
- **行为套件**（两个引擎）：取这两个文件的测试（`rfc120-task-questions-service`、`rfc120-task-questions-route`、`rfc120-manual-questions`、`rfc120-deferred-dispatch`、`rfc128-*`、`rfc140`、
  `rfc172`、`rfc359-t25`、`rfc359-w4-d26`、`cross-clarify-service`、`terminal-status-single-source`、`review-clarify-question-phase-stranded` 等）。
- **随改的锁**（调研盘点，设计门列全）：`rfc140:488-497`（移入的切片与锁 B 的正则）、`rfc333:267-278`（对账的声明）与 `:281-300`（手动提问的调用清单与写入的文本）、
  `terminal-status-single-source:18`、`:44-51`、`architecture/rfc395-task-definition-boundary:414`、`architecture/rfc395-clarify-answer-boundary:13`、`:35`、`rfc172:546-566`、
  `rfc279:345`（读 `taskQuestions.ts`）、`rfc359-w4-d26:214-255`（写入的文本与构造个数）；`fixtures/rfc395-serialized-insert-source-locks.json`（`sealStore.ts` 改 import，重算 SHA、
  补一句 `why`）；RFC-624 迁移规则（`oldPaths` 加 `taskQuestions`）；RFC-653 下限（看板运行器与打开写入运行器各 +1 作用域 / +3 入口声明 / +1 转交）；guard-manifest（新守卫一行、
  受影响守卫的行数）。

## 3. 偏离与余项

- 无偏离（RFC-294 目标形状之内）。改派的 409 在空提交之后抛是 HEAD 的行为，原样保留，不是形状上的例外。
- 余项：问题派发（RFC-689：届时 `taskNodeHasRun` 与规则的取用随派发进 application）；`intermediary_node_run_id` 没有唯一索引，重复时 `roundByOrigin` 取最后读到的一行、`LIMIT 1`
  的读取第一行（既有，不改）；停靠预言与生产副本的运行读来源不同（只在 history-only 行上分叉，既有，测试助手的注释写明）。

## 4. RFC-294 演进

S15 第七批之一：提问看板与手动提问打开进 application，`taskQuestions.ts` 删除、`manualQuestionOpenWriter.ts` 只剩存储实现；S15 余问题派发（RFC-689）与评审（RFC-686、687）。

## 5. 设计门（待做；排在 RFC-685 提交之后）
