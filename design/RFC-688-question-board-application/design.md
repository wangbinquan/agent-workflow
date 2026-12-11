# RFC-688 设计：提问看板与手动提问打开的用例归位 application

落点：collaboration 的 `application/questions/`（用例）、`application/ports/`（读端口、会话、运行器、存储与依赖）、`domain/`（任务是否接受提问）、`infrastructure/questions/`
（读端口、会话、存储与写入协议的实现）。RFC-294 S15 第七批之一。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿，§5）

1. **范围**：整个 `taskQuestions.ts`（1,482 行）与 `manualQuestionOpenWriter.ts`（178 行，本批补入 S15 清单），一个 RFC。
   - 不拆读与命令：列表的 GET 自己写（每轮一笔对账事务），`loadEntry`、`deriveEntryPhase`、`resolveDispatchedEntryHandler` 由列表与命令共用；17 个测试文件同时取列表与改派。
   - 打开写入随本批：它在可串行化事务里判定（任务缺失、终态两个 409 与重放的裸 `Error`）并拼装门请求，是用例；`rfc333` 的 T7 同时钉看板与写入，一批改一次。单拆成约 180 行的
     RFC 要另立守卫、黄金与账本。
   - 测试取 HEAD 签名的新助手 `tests/helpers/questionUseCases.ts`（以生产工厂构造，RFC-683 的做法；RFC-689 在其上补派发）。
2. **停靠预言**（`loadUndispatchedDesignerTargets`、`hasUndispatchedDesignerQuestions`、`loadUndispatchedSelfQuestionerTargets`、`loadUndispatchedParkTargets` 与助手，`:484-805`）：
   没有生产调用方（调度用 `taskDagCollaborationOperations.ts` 的副本，恢复用 `taskCollaborationReads.ts` 与 task-execution 的副本）。两个按角色的预言（设计者、自身 / 提问者）连同
   助手逐字移到 `tests/helpers/questionParkOracles.ts`，7 个测试文件改 import；`rfc128-p5-d` 的两处全角色调用（`:1401`、`:1422`）改问调度的生产读
   （`createTaskDagCollaborationOperations(db, …).loadUndispatchedParkTargets`）。全角色的 `loadUndispatchedParkTargets` 改指之后没有测试调用方，`hasUndispatchedDesignerQuestions`
   在 HEAD 就没有——两者不搬，搬过去只是与生产函数同名、无人调用的死助手（设计门细项 3）。调研实测 31 / 31 处调用与生产的结果相同（运行读一个走 `list({taskId})`、
   一个走 `familyHistory`，只在迁移写入的 history-only 行上可能分叉，现网引擎不写这种行）；20 处设计者与 9 处自身 / 提问者的断言按角色查，改指全角色的生产函数会改变断言的意思，
   所以不删。
3. **形状**（调研逐笔核对，设计门按整批模拟定稿）：
   - **看板读端口**（根句柄，12 个成员，一成员一条 HEAD 语句或一次 task-execution 参与者调用，交回查询本身）：轮次、任务状态、条目、任务运行、有输出的运行、作答投影（整段投影）、
     单条条目、按来源的轮次、节点的运行 id、定义上下文、派发上下文、轮次状态。
   - **看板运行器与会话**：运行器是看板存储的 `transaction(body)` 成员（依赖里没有单独的运行器位；设计门细项 1），内联转交 `databaseSessionFor(db).transaction`（四笔事务唯一的
     原语）；会话 8 个成员：对账（`reconcileRoundEntriesTx`，与落定会话同一成员）、未派发条目读、手动条目换目标、设计者条目状态读、删条目、设计者条目读、改设计者目标、插设计者条目。
     四个回调（列表的逐轮对账、改派的三笔）内联在用例里，只调会话成员。
   - **看板存储**（根句柄的三条写）：确认、移入待下发（交回受影响行数）、移出待下发。移入在存储里用 `.then` 映射受影响行数，UPDATE 在调用时发出，比 HEAD 的 `await db.update(...)` 早一个微任务轮次（锁 B 的释放也早一轮）；都在锁 B 里，无功能差异，照此保留——完全等时要手写 thenable 或把映射拆成第二个存储成员（实现门细项 N1）。
   - **依赖**：`{ reads, store, permits: TaskExecutionPermits, commandContext() }`——锁 B 经执行许可（锚点 `getTaskQuestionWriteSem(entry.taskId).run` 原样可见）；手动提问的命令上下文由
     依赖里的工厂在 HEAD 的同一位置造出（RFC-684 的做法，infrastructure 以 `createCollaborationCommandContext` 实现，闭包取任务锁、历史限制与角色策略）。
   - **手动提问打开**：`ManualQuestionOpenCreation`（今天是转交）成为用例——事务前取 `at` 与三个 id，可串行化回调内联（读任务、两个 409、拼装投影与请求、开操作、重放的裸 `Error`、
     插入、标记准备、记已提交事件），运行器返回后发布。存储：可串行化运行器（内联转交 `databaseSessionFor(db).serializable`）、会话 5 个成员（任务上下文、`journal.beginTx`、
     插入、`journal.markPreparedTx`、打开事件）、提交后发布。决定日志留在 infrastructure、经会话成员取用（RFC-685 §0.2）。这个会话自成一个工厂，不与看板会话合并：唯一插入扫描
     （`rfc359-w8-t29`）把带 `tx` 形参的函数当一个作用域，`insertOne(tx, taskQuestions, …)` 没有 `onConflictDo*`，同一工厂里的 `.from(taskQuestions)` 读会成为精确账本上的新发现。会话的插入成员是 `async`、`await insertOne(...)`、返回 `Promise<void>`
     （`insertOne` 交回的写结果不能 await，直接交回 tsgo 报错；设计门细项 7）。
   - **写入协议**留在 infrastructure，移到 `infrastructure/questions/taskQuestionEntries.ts`：`reconcileRoundEntriesTx`（连同 `parseQuestions`、`graphForRound`；`excluded.*` upsert、`lastPerKey`、
     自己的时钟与 ULID）与 `loadSealedQuestionIds`；落定会话（`sealStore.ts`）、自动派发读端口（`autoDispatchStore.ts`）与看板会话共用。包一笔事务的 `reconcileTaskQuestionsForRound` 是用例，由 application 导出为
     `(dependencies, round)`（列表内部调用，2 个测试文件经助手取；设计门细项 4）。
   - **问题派发**（仍在 infrastructure，RFC-689 迁）：关闭集合 `QUESTION_DISPATCH_CLOSED_TASK_STATUSES` 与 `assertTaskAcceptsQuestions` 逐字进 `domain/taskQuestionAdmission.ts`；
     `taskNodeHasRun` 在 application，派发在自己的句柄上建看板读端口调用它（infrastructure → application 合乎分层规则，RFC-684 §0.3 同法）。
   - **类型与提示**：`ReassignTaskQuestionAction` 在 HEAD 声明了两次（`taskQuestions.ts:1008`、`application/ports/collaborationRouteOperations.ts:171`），用例复用路由合同的那个，
     迁走的名字各只声明一次（设计门细项 5）。RFC-633：HEAD 的看板写与打开写都不发 collaboration 的事实提示（打开写由已提交的门打开事件告知），本批不加，守卫锁定（设计门细项 6）。
4. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；
   - 列表：按读到的次序逐轮对账；取消 / 放弃的轮次在开事务之前跳过；没有问题的轮次照样开一笔空事务再提交（实测）；终态任务的过滤在对账之后（先写再返回 `[]`）；
   - 改派：三个 `alreadyDispatched` 409 照 HEAD 在**空提交之后**抛——回调里只置标记并正常返回，用例在运行器返回后抛（HEAD 先提交；改成回调里抛会把 COMMIT 变成 ROLLBACK）；
     澄清分支读两次轮次（HEAD 原样）；
   - 移入待下发：未落定的 409 在锁 B 之前；
   - 时钟与 id 的位置（对账事务内一次 `Date.now` 与每行一次 `ulid`；确认两次；手动换目标事务内两次；加设计者事务前一次、插入路径事务内一次 `ulid`；移入两次、移出一次，都在锁 B 里；
     打开写入事务前 `at` 与三个 `ulid(at)`、回调内一次 `ulid(at)`——PostgreSQL 40001 重放时再取）；
   - 错误构造点原样（看板 22、打开写入 2 个 409 与 1 个裸 `Error`；RFC-662 按码计），手动输入的 422 不合并成助手；
   - 延迟 `import`：路由适配的看板载入（`collaborationRouteOperations.ts:37`）照旧延迟，只延迟一个 import——入口 `infrastructure/questions/taskQuestionBoardEntry.ts`，五个函数各是用例
     与依赖工厂的一个同步绑定（RFC-685 实现门 N1：两个顺序的延迟 import 让用例晚几个微任务轮次才开始，锁与写的时序与 HEAD 不同；RFC-683 §0.4 的两个延迟不再沿用）。用例、依赖工厂
     与写入协议经问题派发在启动的静态闭包里（HEAD 的 `taskQuestions.ts` 也是，RFC-689 调研更正，见其 design §0.4）；入口本身没有静态取用者，第一次 `questions.*` 调用时载入一次，
     此后与 HEAD 一样是对已载入模块的一次延迟 import（设计门细项 2 订正“延迟不改变载入时机”；对拍不可观察）；命令上下文对打开写入存储的构造照旧静态；
   - 行类型：application 不取 `PersistenceTables`——轮次复用 RFC-683 的 28 列 `ClarifySealRound`，条目新立 29 列的 `task_questions` 结构化别名，infrastructure 做逐键、双向的类型相等检查；
     作答摘要的入参取 `Pick<ReturnType<typeof projectClarifyAnswers>, 'firstAnswer'>`；不加模块级状态（RFC-673）。
5. **文件布局**（设计门定稿）：

   | 文件                                                                              | 内容                                                                                                                                                                                                |
   | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `domain/taskQuestionAdmission.ts`（新）                                           | 关闭集合与 `assertTaskAcceptsQuestions`（逐字）；纯视图构造、`summarizeAnswer`、快照解析留在 application（设计门定稿）                                                                              |
   | `application/questions/taskQuestionBoard.ts`（新）                                | 列表、确认、改派、移入 / 移出、新建手动提问、`taskNodeHasRun`、`reconcileTaskQuestionsForRound`，各为 `(dependencies, args)`；私有助手                                                              |
   | `application/ports/taskQuestionBoard.ts`（新）                                    | 读端口、会话、存储（含运行器）、依赖、`task_questions` 的结构化别名、看板的 DTO、操作者与手动输入类型                                                                                               |
   | `application/createManualQuestionOpen.ts`                                         | `ManualQuestionOpenCreation` 成为用例（回调内联、错误原处抛、提交后发布）                                                                                                                           |
   | `application/ports/manualQuestionOpenWriter.ts`                                   | 改为打开写入的存储端口（运行器、会话、发布）与打开事件的结构化入参；`ManualQuestionOpenWriter` 接口删除                                                                                             |
   | `infrastructure/questions/taskQuestionEntries.ts`（新）                           | 写入协议（逐字）                                                                                                                                                                                    |
   | `infrastructure/questions/taskQuestionBoardStore.ts`（新）                        | 读端口、会话、存储的实现（语句逐字）、依赖工厂、行类型检查                                                                                                                                          |
   | `infrastructure/questions/taskQuestionBoardEntry.ts`（新）                        | 路由适配唯一延迟载入的入口：五个函数，各一个用例与依赖工厂的同步绑定                                                                                                                                |
   | `infrastructure/manualQuestionOpenWriter.ts`                                      | 改为打开写入的存储实现（可串行化运行器、会话、发布）；`DatabaseManualQuestionOpenWriter` 删除，命令上下文照旧构造                                                                                   |
   | `infrastructure/taskQuestions.ts`                                                 | 删除                                                                                                                                                                                                |
   | `collaborationRouteOperations.ts`                                                 | `questions.*` 改取入口（只延迟它一个）                                                                                                                                                              |
   | `taskQuestionDispatch.ts`、`clarify/sealStore.ts`、`clarify/autoDispatchStore.ts` | 改取 domain / application / 写入协议的新位置；`taskQuestionDispatch.ts`、`application/clarify/sealRound.ts`、`application/clarify/autoDispatch.ts` 里指向旧文件或停靠预言的注释随改（设计门细项 9） |
   | `tests/helpers/questionUseCases.ts`（新）                                         | HEAD 签名的看板用例助手（以生产工厂构造）                                                                                                                                                           |
   | `tests/helpers/questionParkOracles.ts`（新）                                      | 两个按角色的停靠预言与助手（逐字）                                                                                                                                                                  |

## 1. 盘点（调研于 RFC-683 的代码 `91f9053c`）

- 列表 `:317-455`：轮次（`:327`，根句柄，无 `ORDER BY`）→ 逐轮对账（`:328` 经 `:219`）→ 任务状态（`:335-338`），终态返回 `[]`（`:339`）→ 条目（`:341`，无 `ORDER BY`，即应答次序）→
  运行（`:344`，`list({taskId})` 是快照读）→ 输出（`:345-349`）→ 作答投影 `Promise.all`（`:351-355`）→ 映射（键序 `:380-405`、`:429-452`）。21 个测试文件。
- 确认 `:970-997`（3 个文件）；改派 `:1018-1238`：手动分支事务 `:1064-1081`、409 `:1082-1087`；澄清分支删除事务 `:1120-1140`、409 `:1141-1146`；加 / 改事务 `:1160-1230`
  （事务前 `Date.now()` `:1159`，插入 `ulid()` `:1194`）、409 `:1231-1236`（17 个文件）；移入 / 移出 `:1269-1333`（锁 B `:1287`；4 个文件，传测试的执行许可）；新建手动提问
  `:1384-1482`（命令上下文在 `:1466-1472` 造，2 个文件）。
- 写入协议 `reconcileRoundEntriesTx` `:147-208`（`sealStore.ts:98`）、`loadSealedQuestionIds` `:228-240`（`autoDispatchStore.ts:86`）；`reconcileTaskQuestionsForRound` `:213-220`
  （内部 `:328`，测试 2 个文件）。
- 派发取用：`QUESTION_DISPATCH_CLOSED_TASK_STATUSES` `:1349-1352`（`taskQuestionDispatch.ts:1311`）、`assertTaskAcceptsQuestions` `:1356-1363`（`:917`）、`taskNodeHasRun` `:893-906`
  （`:2342`）——派发的行号按 `a7c921f7f`（设计门订正）。
- 打开写入 `manualQuestionOpenWriter.ts:47-177`：可串行化事务 `:52`、409 `:65-67` / `:68-73`、回调内 `ulid(at)` `:78`、`journal.beginTx` `:140-146`、重放的裸 `Error` `:147`、
  插入 `:148`、`markPreparedTx` `:149-155`、打开事件 `:156-167`、提交后发布 `:175`。调用链：看板 `:1465-1480` → `application/commandEntries.ts:115-126` →
  `application/createManualQuestionOpen.ts:12-17` → 写入；构造在 `collaborationCommandContext.ts:89-93`。
- 错误：看板 22（`loadEntry` 1、工作组成员宿主 1、确认 1、改派 8、移入 2、`assertTaskAcceptsQuestions` 1、手动 8）；打开写入 2 个 409 与 1 个裸 `Error`。RFC-653：看板 4 个内联作用域
  （`:219`、`:1064`、`:1120`、`:1160`），打开写入 1 个（`:52`），0 转发、0 未解析；全仓 609 / 186 / 75 / 25 / 0（RFC-685 之后的 `a7c921f7f`；设计门订正，原写 RFC-683 之后的 605 / 174 / 71）。RFC-673 无条目。表全属 collaboration。
- 测试：取 `taskQuestions.ts` 的 30 个（22 个也用 RFC-683 的助手、17 个也取派发；RFC-684 之后已没有取 `clarify/service` 的），取打开写入的 1 个（`rfc359-w4-d26`）；文本锁约 9 个文件。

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
  用严格递增的假时钟，或在遮掉墙钟列之后再做行差。设计门补的确定性规矩与场景（S2）：同门冲突与重放的裸 `Error` 要固定 id（模拟 `ulid`）并预置同一请求的日志；回调内
  `ulid(at)` 的重取要在它之后注入一次 40001（注入在 `journal.beginTx`），单连接的黄金碰不到自然的串行化失败；PostgreSQL 的 `Promise.all` 投影窗口按带 schema 的 SQL 匹配；墙钟遮蔽用
  `\b` 边界（只看数字的环视曾把十六进制摘要里的 13 位数字遮掉，黄金因此抖动）；补场景：三个 `sealedAt` 来源与 `stagedAt` 各取遮蔽线以下的不同时刻（R04）、解析不了的冻结定义（R05）、
  轮次已不在的澄清条目（S01）、落定的空白回答（摘要为 null，L01）、`failed` 任务接受手动提问（M02）。
- **行为套件**（两个引擎）：取这两个文件的测试（`rfc120-task-questions-service`、`rfc120-task-questions-route`、`rfc120-manual-questions`、`rfc120-deferred-dispatch`、`rfc128-*`、`rfc140`、
  `rfc172`、`rfc359-t25`、`rfc359-w4-d26`、`cross-clarify-service`、`terminal-status-single-source`、`review-clarify-question-phase-stranded` 等）。
- **随改的锁**（调研盘点，设计门列全，S1）：`rfc140:488-497`（移入的切片与锁 B 的正则）、`rfc333:267-278`（对账的声明）与 `:281-300`（手动提问的调用清单与写入的文本）、
  `terminal-status-single-source:18`、`:44-51`、`architecture/rfc395-task-definition-boundary:412`、`architecture/rfc395-clarify-answer-boundary:13`、`:35`、`rfc172:546-566`、
  `rfc279:345`（读 `taskQuestions.ts`）；`rfc359-w4-d26` 除了文本锁 `:214-255`（写入的文本与构造个数）还有行为半边：`writerFor`（`:53-62`）构造被删的写面类，改为
  `new ManualQuestionOpenCreation(createManualQuestionOpenStore({...}))`；`fixtures/rfc395-serialized-insert-source-locks.json`（`sealStore.ts` 改 import、`sealRound.ts` 改注释，
  重算 SHA、补一句 `why`）；RFC-624：新立 `RFC688_RULE`（旧路径 `taskQuestions`，并禁取已删的 `DatabaseManualQuestionOpenWriter` 与 `ManualQuestionOpenWriter`），守卫的标题
  （forty-seven）、编号清单与 `toBe(47)` 三处随改；RFC-653 下限（看板运行器与打开写入运行器各 +1 作用域 / +3 入口声明 / +1 转交：609 / 186 / 75 → 611 / 192 / 77）；
  `scripts/ci/backend-shared-pool.ts` 以 `bun run sync:backend-pool` 重生成（新守卫与 `terminal-status-single-source` 进只读池，不重生成则 `rfc690` 的 T2c 红）；guard-manifest
  （新守卫一行、受影响守卫的行数）。池文件与 `rfc395-a4-clarify-journeys` 让推送的 CI 走 `mode=full`。

## 3. 偏离与余项

- 无偏离（RFC-294 目标形状之内）。改派的 409 在空提交之后抛是 HEAD 的行为，原样保留，不是形状上的例外。入口模块第一次调用时才载入（§0.4），是延迟 import 本来的语义，不算偏离。
- 余项：问题派发（RFC-689：届时 `taskNodeHasRun` 与规则的取用随派发进 application）；`intermediary_node_run_id` 没有唯一索引，重复时 `roundByOrigin` 取最后读到的一行、`LIMIT 1`
  的读取第一行（既有，不改）；停靠预言与生产副本的运行读来源不同（只在 history-only 行上分叉，既有，测试助手的注释写明）。

## 4. RFC-294 演进

S15 第七批之一：提问看板与手动提问打开进 application，`taskQuestions.ts` 删除、`manualQuestionOpenWriter.ts` 只剩存储实现；S15 余问题派发（RFC-689）与评审（RFC-686、687）。

## 5. 设计门（2026-12-11；派生只读 subagent，只审功能；在 `a7c921f7f` 上按整批模拟）

- **结论**：通过，无阻断项；2 条应改与 11 条细项已并入 §0–§3 与模拟补丁（63 个文件，+8,566 / −1,805）。在 `4b95c0aa8`（RFC-691）上合入时两处冲突：
  `tests/scheduler-cross-clarify-dispatch.test.ts`（RFC-691 改写）重做 import，池文件重生成；连同细项 9 的注释与 `sealRound.ts` 的 SHA，共 66 个文件。
  - S1 §2 的锁清单不全、§1 的计数过时，照写推送即红：池文件要重生成（否则 `rfc690` 的 T2c 红）；RFC-624 要新立规则、守卫改三处；`rfc359-w4-d26` 的行为半边构造被删的写面类
    （tsgo 红）；RFC-653 的基数是 609 / 186 / 75 / 25 / 0，改后 611 / 192 / 77 / 25 / 0（§1、§2）。
  - S2 黄金计划证明不了 §0 的两条（同门冲突与重放的裸 `Error`、40001 重放时回调内重取 id），PostgreSQL 的 SQL 形状与墙钟遮蔽要改；首轮变异里 M40、M45、M46 过了全部推送测试，补五个
    场景（§2）。
  - 细项：运行器放在存储上（1，§0.3）；入口模块与载入时机的说法（2，§0.4、§0.5）；停靠预言只搬两个（3，§0.2）；`reconcileTaskQuestionsForRound` 的去处（4）；
    `ReassignTaskQuestionAction` 只声明一次（5）；RFC-633 不发提示（6）；打开会话的插入成员是 `async`（7，§0.3）；行号与过时的计数（8，§1）；指向旧文件与停靠预言的注释（9，§0.5）；
    主线已前进到 RFC-691（10，合入时处理）；派发的第一处安全前沿判定关掉时只有黄金的 D01 抓（11：随后的继承查询抛同一个码，既有套件都过；黄金的 SQLite 半边在推送上跑）。
- **对拍**（经路由操作的 `questions.*`、`createManualQuestionOpen(context)`〔重放、同门冲突、注入的 40001〕与派发的两个拒绝；逐条语句，外加锁 B、参与者调用、时钟与 id、命令上下文、
  决定日志、发布、行、日志与提示）：每个引擎 16 个场景、69 次调用，HEAD 与候选各跑两次并自比，0 差异。SQLite 527 条语句、38 次报错、BEGIN / COMMIT / ROLLBACK 74 / 69 / 5；
  PostgreSQL 665 条（根句柄 177、事务连接 473、多重集合投影窗口 15）、37 次报错、83 / 78 / 5（9 次可串行化，40001 重放时 id 照样重取）。两个引擎锁 B 请求 / 进入 / 退出各 8 次，
  参与者调用 128 / 129 次，时钟 41 次、id 82 / 83 次，命令上下文与手动打开各 8 次，决定日志 begin / mark 6 / 3 与 7 / 4，发布 3 / 4 次，行 +42 / −9 与 +48 / −9，日志与事实提示 0。
- **行为套件**（两个引擎，含 RFC-681～685 的黄金）：HEAD 76 个文件 1,417 个用例全过；候选 77 个文件 1,429 个用例全过（多出的 12 个是新守卫 11 个与 RFC-624 的 1 个）。HTTP 与 MCP
  两面由 `rfc120-task-questions-route` 与 `rfc329-mcp-gate-tools` 覆盖。
- **门的计数（HEAD → 候选）**：RFC-653 609 / 186 / 75 / 25 / 0 → 611 / 192 / 77 / 25 / 0；RFC-673 235 不变；RFC-662 2,472 不变（看板的 22 = application 21 + domain 1）；
  `architecture-report --gates` 一致（模块分层、三个 value-scc、application 直接副作用、`export *` 为 0，不可达 4）；生产文件 3,675 → 3,680；RFC-624 规则 46 → 47；guard-manifest
  482 → 483；depcheck 5,000 → 5,005 个模块 0 违例；启动的静态闭包 2,523 → 2,526（入口不在其中）；tsgo、eslint、prettier、`lint:promises` 无问题。
- **后端全量**（SQLite，模拟副本）：3,340 个文件、28,594 个用例，28,453 过 / 138 跳 / 3 败，都不来自本批：`rfc321` 是副本没有 git 历史；`rfc603` 是 subagent 留在树里的临时探针
  （删后重跑过）；草稿守卫的一个负对照依赖格式（已修）。之后只改测试文件，两个引擎复跑 155 过。
- **变异**（49 个加基线）：47 个在推送 CI 上被抓，余 2 个是等价对照（M38 命令上下文先放局部变量；M44 派发阶段的拒绝挪到锁 B 释放之后，语句、锁事件与错误都相同）；没有只在夜间
  被抓的。只有 SQLite 黄金抓的 9 个（M28、M29、M31、M35、M39、M40、M42、M45、M46），只有守卫抓的 3 个（M23、M24、M37：延迟 import 改静态、加倍、推迟）；PostgreSQL 黄金按设计把
  投影窗口当多重集合比，漏 M16、M17（投影串行、换序），由守卫与 SQLite 黄金抓。推送的 PostgreSQL 门清单没有黄金，PostgreSQL 半边照 RFC-681～685 在夜间跑。
- **模拟相对设计的偏离**（已并入上文）：运行器在存储上；停靠预言只留两个；纯助手留在 application；黄金多了重放、40001 注入、R05 与补齐分支的场景；HTTP 与 MCP 经行为套件核对，
  不逐条录语句。

## 6. 集中验证（2026-12-11；提交后的副本：`4b95c0aa8` 的导出加候选 `302cefa`，66 个路径）

- **静态**：tsgo、eslint `--max-warnings 0`（61 个 TS 文件）、prettier（65 个文件）、`lint:promises` 无问题；depcheck 5,005 个模块 0 违例；`architecture:report --gates` 退出 0
  （模块分层、`backend-value-scc`、`repo-value-scc`、`context-value-sccs`、application 直接副作用、`export *` 都是 0，不可达生产文件 4）。
- **后端全量**（SQLite、`--isolate --randomize`、四路并行，各自的 home 与临时目录）：3,321 个文件、28,583 个用例，28,445 过 / 138 跳 / 0 败，真实 home 下无遗留。有两路各报少一个
  文件：只在 PostgreSQL 上登记用例的 V3 套件（如 `rfc395-production-source-manifest`）在只开 SQLite 时一个用例也不登记，本批没碰它们；本批改过的测试文件都跑了。
- **PostgreSQL**（`r681-pg`，17.12，两个引擎）：看板、澄清与手动提问的行为套件、本批改过的测试、RFC-681～685 与本批的黄金，77 个文件、1,431 个用例全过（521 秒）。
- **黄金重复**：SQLite 20 / 20（每次 17 个用例）；两个引擎、`autovacuum_naptime=1s` 下 8 / 8（每次 33 个用例）。

## 7. 实现门（2026-12-11；派生只读 subagent，只审功能；候选 `302cefa`，行为 HEAD `4b95c0aa8`）

- **结论**：通过；1 条应改已修，3 条细项记录在案。
  - S1 澄清条目的轮次已不在时，`deriveEntryPhase` 按暂存给出 'staged' / 'pending'（`application/questions/taskQuestionBoard.ts:347`），只有确认的 409 文案看得见；黄金只经改派走到这里
    （改派只看 `done`），把已暂存说成 'pending' 的变异（N07）过了全部 CI 测试。补黄金场景 C02（轮次已不在的已暂存条目与未暂存条目各确认一次）：两个引擎都在 HEAD 上录，原 16 个场景的
    录制逐字节不变，候选回放通过；黄金变为 17 个场景、每个引擎 71 次调用。
  - 细项 N1：移入的写早一个微任务轮次（§0.3），照原样留。N2：每个进程第一次 `questions.*` 调用要等入口模块载入（约 1 毫秒），§0.4 已接受。N3：主线前进到 RFC-691 的修复
    `09b7b61c4`（改了批纯度判定器与池文件），池文件只在表头计数上冲突，重生成后只读池为 811 个文件。
- **对拍**（经黄金助手驱动路由操作、`createManualQuestionOpen(context)`〔同门冲突、重放的身份、注入的 40001〕与派发的两个拒绝，HEAD 与候选各两次）：每个引擎 69 次调用 0 差异，计数与设计门
  逐项相同；在 `4b95c0aa8` 上重录的夹具与 `a7c921f7f` 录的逐字节相同（两次）。另写 HTTP 对拍（真实应用、6 个场景、每个引擎 34 个请求：200 ×16、404 ×3、409 ×7、422 ×8）0 差异。
- **门的计数**：RFC-653 609 / 186 / 75 / 25 / 0 → 611 / 192 / 77 / 25 / 0；RFC-673 235；RFC-662 2,472（看板 21 + domain 1，打开 2）；RFC-624 46 → 47；guard-manifest 482 → 483；
  `architecture-report --gates` 除 SHA 行外一致；depcheck 5,000 → 5,005 个模块 0 违例。启动静态闭包（从 `daemonStart.ts` 与 `deployment.ts` 自算）2,629 → 2,632：增看板用例、看板存储、
  写入协议与准入规则，减 `taskQuestions.ts`；入口没有静态取用者。
- **时序**：热调用时两个引擎、两边的第一条语句都在第 11 个微任务轮次发出，参与者调用与锁 B 请求的轮次相同；12 个操作在第一次 I/O 之前的轨迹相同，唯一例外是 N1。没有新的
  `collaborationFactsChangedAfterCommit` 调用（源码与黄金的 0 次提示）。
- **变异**（44 个加基线）：42 个在推送 CI 上被抓，0 个只在夜间被抓；余 N07（S1，已补）与 N13（等价对照）。只有守卫抓的：M23、M24、M37（延迟 import 改静态、加倍、推迟）；只有 SQLite
  黄金抓的：M28、M31、N04、N06、N10、N11、N12、N15；PostgreSQL 黄金按设计漏 M16（投影串行）。
- **黄金的确定性**：负载到 28 时，录制、回放、覆盖率、`LOG_LEVEL=warn` 与默认超时下都没有抖动。两个潜在风险今天的场景碰不到：只在行差里首次出现的 id 会按原始排序编号；将来的世界若在
  列表调用之前只更新无序读里的一部分行，PostgreSQL 上会改变次序（RFC-684 的教训；今天每次 GET 都 upsert 全部问者行）。
- **CI 基础设施**（RFC-690 / 691）：候选的池文件与判定器同步——守卫与 `terminal-status-single-source` 在只读共享池，行为套件在 SQLite 应用池，黄金（`Date`、`mock.module`、日志）不进池；
  CI 基础设施测试 109 / 0。照推送 CI 的跑法（分片运行器、`CI=true`、批池，限本批的 99 个文件）98 个文件、7 个单元 1,123 / 0；照夜间（全档、两个引擎、`--pg-workers=3`、`--coverage`）
  99 个文件、13 个单元 1,713 / 0。
- **收尾复验**（`5215a190c` 上的候选：原候选、C02、重生成的池文件）：tsgo、eslint、prettier、depcheck、`lint:promises`、`architecture:report --gates` 无问题；CI 基础设施、池同步、
  RFC-624 / 317、看板守卫与黄金、移入与确认的套件 19 个文件 305 / 0，两个 rfc629 重守卫 35 / 0；PostgreSQL 包 77 个文件 1,433 / 0；黄金重复 SQLite 8 / 8、两个引擎 3 / 3。
