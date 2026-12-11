# RFC-689 设计：问题派发的用例归位 application

落点：collaboration 的 `application/questions/`（用例）、`application/ports/`（读端口、会话、运行器、存储与依赖）、`domain/`（派发规划的纯助手）、`infrastructure/questions/`
与 `infrastructure/clarify/`（读端口、会话与存储的实现、五个入口）。RFC-294 S15 第七批之二。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿，§5）

1. **范围**：整个 `taskQuestionDispatch.ts`（2,542 行），借壳在内，一个 RFC；文件删除、不留转出。
   - 借壳（`resolveBorrowForNode` 与两个解析器，约 360 行）只读、无事务 / 锁 / 时钟 / id，单拆会让运行期机制适配、`rfc127-borrow` 的区段锁、`rfc395-a3` B5、`rfc128-p5-bc`、
     RFC-624 规则与 guard-manifest 各改两次，且本批删不掉原文件；规划与提交交织（读、判、规划、提交共用类型），不按它拆。
   - 测试取 HEAD 签名的助手：在 RFC-688 的 `tests/helpers/questionUseCases.ts` 上补 `dispatchTaskQuestions`、`dispatchTaskQuestionsWithDecision`、`resolveBorrowForNode`、
     `buildFrontierMintPlan`、`resolveEntryShardKeys` 的包装（以生产工厂构造）；只取派发的 3 个文件（含 P0-7 的 `rfc359-t1`，套件与用例名不动）同样改取助手。
   - **RFC-683 的三处两段延迟 import 一并收口**（§0.4）：决定命令与调度节拍两处原在范围内；路由操作的作答落定（RFC-686 之后 `collaborationRouteOperations.ts:48-49, :195-197`）是 RFC-683 留下的第三处，
     没有别的 RFC 认领，形状相同，随本批收口（设计门细项 N3）。
   - **叠在 RFC-686 之上**：RFC-686 先提交（它的设计门先完成，集中验证已在进行），本批的候选建在 RFC-686 的候选上；两者共改路由操作适配、运行期机制适配、RFC-653 下限、RFC-624 规则、
     guard-manifest 与池文件，叠起来之后这些计数按两批合计实测。
2. **形状**（调研逐笔核对，设计门按整批模拟定稿）：
   - **读端口**（根句柄，19 个成员，一成员一条 HEAD 语句或一次 task-execution 参与者调用，交回查询本身）：重放读、延后条目 id、派发上下文（连同 HEAD 的映射）、请求的条目、轮次状态、
     轮次分片、开着的设计者条目、来源帧、已派发条目、派发事实、有输出的运行、目标运行、目标族史、最新门修订、首条延后条目的来源；借壳四个：是否有已派发条目、已派发的设计者条目、
     已派发的问者条目、来源的轮次。设计者就绪取 RFC-684 的轮次读端口、`taskNodeHasRun` 取 RFC-688 的看板读端口，都在同一个句柄上建。
     - 最新门修订交回 `first(…)`，同 HEAD；SQLite 上 `first(…)` 同步交回（`.get()`），端口类型因此是 `Row | undefined | Promise<Row | undefined>`（设计门细项 N6）。
     - `resolveEntryShardKeys(reader, entries)` 接受任何带 `roundShards` 的对象，读端口与会话（事务内 `:1444`）共用一个实现；正因如此，事务内把它交给根读端口也能过类型检查，
       守卫按文本拦（§2，设计门细项 N1）。
   - **运行器与会话**：运行器一个成员 `transaction(body)`，内联转交 `databaseSessionFor(db).transaction`（提交的唯一原语，RFC-653 记一处作用域）；会话 21 个成员，各为 HEAD 的一次调用——
     锁任务、任务上下文、决定日志（最新门修订、开操作、标记准备、提交、完成，RFC-685 的命名；入参带 `{ taskLock, historyRestrictions }`，日志无状态）、认领检查、派发事实、有输出的运行、
     已派发条目、轮次分片、盖派发戳、盖延后标记、铸造参与者、补 `sealed_at`、门的投影、接受门的决定、决定事件、问题派发事件、节点状态事件。
     - 人工门的持久化参与者在建会话时造（HEAD 在回调开头 `:1293-1294` 造，RFC-683 `sealStore.ts:53` 同法）。
     - **铸造参与者在 HEAD 的位置造一次**（设计门 S3）：HEAD 在计划循环之前 `:1496` 造它，零计划也造（造它不发语句，但工厂调用被黄金观测）。会话成员 `nodeRunMint()` 交回参与者，
       用例在同一位置调一次、逐个计划调它的 `mint`；原稿“会话里首次 `mint` 时造”会让没有计划可铸的决定提交少一次工厂调用（变异 M24，黄金 Q02d 抓）。
     - 其余六个被 RFC-683 黄金观测的工厂（`createTaskGateQueries`、`createNodeRunQueries`、`createNodeOutputQueries`、`createTaskDecisionParticipantInTx`、
       `createTaskNodeStatusEventsParticipantInTx`、`createRunSelectionReader`）在各自成员里、HEAD 的位置上调。
   - **存储**：`transaction(body)` 与根句柄上的一条写 `clearDeferredMarkers(ids, updatedAt)`（`:652-655`，用例在调用前紧挨着取 `Date.now()`，中间无语句）。
   - **依赖**：`{ reads, store, permits: TaskExecutionPermits, readinessReads, boardReads, waitAtHumanGateDecisionCommitBarrier, publishAfterCommit }`——锁 B 经执行许可
     （锚点 `getTaskQuestionWriteSem(taskId).run` 原样可见，`rfc140` 钉着）；屏障与提交后发布是依赖成员（RFC-683），infrastructure 从 RFC-683 的黄金助手所 mock 的同一模块取，发布拿根句柄。
   - **回调内联**：`:1291-1693` 全是成员调用、纯计算与判定——三个 409（`task-terminal`、旧门修订、未提交的同键操作）在回调里抛；三个哨兵（`ConcurrentClaim`、`NodeDispatchInFlight`、
     `TargetChanged`）在回调里抛、由包在 `store.transaction(…)` 外的 `catch` 映射（HEAD `:1282-1715` 的次序）；日志的错误从成员原样传出。回调里不出现 `dependencies` 的任何引用
     （读、发布都不在事务里取；守卫锁，设计门细项 N1）。
   - **纯助手与原因优先级**：纯助手逐字进 `domain/questionDispatchPlan.ts`；`CAUSE_PRIORITY` 以 `application/clarify/rerunLedger.ts:31` 的 `CauseClass` 为键，留在 application
     （设计门细项 N4；要进 domain 得先把类型挪下去，不在本批）。
3. **RFC-683 的两个派发依赖成员保留**（`ClarifyAutoDispatchDependencies.dispatchTaskQuestions` / `.dispatchDeferredTaskQuestions`）：`autoDispatchStore.ts:288-300, :327-329` 改调 application
   的用例（以 `createQuestionDispatchDependencies({ db, taskExecutionParticipants })` 造依赖），静态 import 同 HEAD。RFC-683 的用例、端口、助手与守卫的钉不动（§2 的适配锚点除外）；
   派发的结果类型取 domain 的孪生类型（`domain/clarifyDispatchMerge.ts`），操作者与身份类型放派发端口，两个端口互不取用。
4. **延迟 `import`：每处只延迟一个 import，载入一个入口**。入口是同步函数：造依赖、交回用例的 promise，不 `await`（RFC-685 实现门 N1：两个顺序的延迟 import 让用例晚几个微任务轮次才开始，
   锁与写的时序与 HEAD 不同）。五个入口（设计门 S2 定名；显而易见的 `submitClarifyDecision` 与 `application/commandEntries.ts:159` 同名，不用；表里的行号是 RFC-686 之后的，`893a01b4`）：

   | 适配（延迟 import 所在）                                             | 入口                                                                              |
   | -------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
   | 决定命令 `questionDispatchCommand.ts:31`                             | `infrastructure/questions/questionDispatchEntry.ts#dispatchQuestionsWithDecision` |
   | 运行期机制的借壳 `collaborationRuntimeMechanics.ts:136`              | `infrastructure/questions/questionBorrowEntry.ts#resolveQuestionBorrowForNode`    |
   | RFC-683 澄清决定命令 `clarifyDecisionCommand.ts:37-39`               | `infrastructure/clarify/clarifyDecisionEntry.ts#submitClarifyDecisionCommand`     |
   | RFC-683 调度节拍 `taskDagCollaborationOperations.ts:139-141`         | `infrastructure/clarify/deferredDispatchEntry.ts#dispatchDeferredQuestions`       |
   | RFC-683 路由的作答落定 `collaborationRouteOperations.ts:48-49, :195` | `infrastructure/clarify/clarifySealEntry.ts#sealClarifyRoundQuestions`            |
   - **时序是有意改的**（设计门细项 N2，实测从适配调用到第一条 SQL 的微任务轮次，三次相同）：决定命令 11 → 11、借壳 11 → 11（HEAD 本来就是一个延迟 import）；澄清决定 20 → 11、
     调度节拍 21 → 12——RFC-683 的两段延迟 import 退回 RFC-683 之前的一段（`da32c89e7` 每处一个 `await import('./clarify/autoDispatch')`）。路由的作答落定同理（RFC-683 之前经
     `clarify/seal.ts` 一个延迟 import，`da32c89e7` 的 `collaborationRouteOperations.ts:38`）。没有黄金观测轮次，守卫按文本钉形状。
   - 理由更正（调研实测）：派发早已由 collaboration 的组合根静态载入（`composition.ts:161` → `clarifyContinuationConvergence.ts:7` → `clarify/autoDispatchStore.ts:25`，RFC-683 之前经
     `clarify/autoDispatch.ts`），这些延迟不改变 daemon 的载入时机（入口模块本身除外：它没有静态取用者，第一次调用时载入一次，此后同 HEAD；RFC-688 设计门细项 2），保留的是 HEAD 的写法
     （`rfc349-collaboration-route-operations` 断言决定命令里有 `await import(`，`rfc395-wave2-followup-composition` 以模块 mock 依赖它）。启动的静态闭包得到用例、domain 规则与存储，
     失去旧文件（设计门实测：严格 2,632 → 2,634、保守 2,650 → 2,652）。

5. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；`Promise.all` 并发的前沿铸造计划原样（每个计划两条读、一次 `ulid()`，按完成次序）；
   - 锁 B 的三处持有原样：整条管线（`:553-566`）；决定入口里重放读在锁 B 之前（`:588`、`:592-599`）；延后入口的选批、管线与清标记在一次持有里（`:629-659`）；锁 B 不可重入；
   - 时钟：`:654`（清延后标记，锁 B 里、写之前）、`:1278`（事务之前）；id：遗留门修订种子里的 `ulid(input.now)`（`:306`，事务内）、准备决定的 `ulid()`（`:1190`）、无决定无身份时
     操作引用的 `ulid(now)`（`:1634`，事务内）、每个铸造计划一次 `ulid()`（`:2491`）；SQLite 写争用重放回调时连同事务内的取号一起重跑（HEAD 原样），回调的状态（`committed`、`replayed`、
     `committedEventRefs`、`capture.envelope`）留在回调的闭包里；回调里的 `await` 只等数据库与微任务（SQLite 会话拒绝让出事件循环）；运行器转交拿到的那个句柄（`rfc120` 经代理句柄造竞态）；
   - 错误构造点原样（19 个：重放 1、未落定 1、决定入口 2、规划 1、锁内管线 3、提交 5、在途 1、借壳 2、安全目标 1、设计者就绪 1、铸造计划 1；RFC-662 按码计、零漂移）。其中两个是防御性的
     （设计门细项 N8）：事务内的重放与“未提交的同键操作”409 今天没有代码路径走到——锁 B 之前的已提交重放读先答；同键重试会先看到条目已派发或门修订已动，走不到 `beginTx`；开操作、
     标记、提交、完成在同一笔事务里，“准备”行不会单独提交。黄金以播种操作行（Q03c、Q03d）走到它们；
   - 哨兵的类名不以 `Error` 结尾，映射不变（认领输 → 空结果，决定入口再转 409 `question-dispatch-conflict`；在途 → 带阻塞细节的 409；目标变了 → 409）；
   - 提交后次序：`!committed` 返回空结果 → 屏障（只在新决定上，`kind: 'questions'`）→ 发布（总是，根句柄）→ 事务内重放时拷贝数组并返回，否则记日志（logger `task-questions.dispatch`、
     消息与字段次序原样，`:1716-1746`）；决定入口在事务内重放之后回执仍是 `replayed: false`（`decisionResultFromEnvelope(…, false)`，HEAD 原样）；
   - 借壳逐字：两本账的过滤按有效目标（`override ?? default`），`isBorrowHomeFor` 在其下恒假——多借壳的 409（`task-question-home-multi-borrow`）到不了、`borrowAgentName` 恒为 null
     （HEAD 的注释也这么写），逐字随迁，由守卫的构造点计数锁住（RFC-683 处理 `clarify-answers-not-array` 的做法）；
   - 名字：保留 HEAD 的 `dispatchTaskQuestions`、`dispatchDeferredTaskQuestions`（`rfc140` 的切片要求两者声明在 `dispatchTaskQuestionsLocked` 之前、同一文件）。守卫“只声明一次”的同名异物：
     `application/commandEntries.ts:151` 的命令入口 `dispatchTaskQuestions`、`task-execution/domain/repairOptions.ts:275` 的 `parseDefinition`、
     `task-execution/application/taskIdleTimeoutReaper.ts:56` 的 `EMPTY_RESULT`（设计门细项 N7）；
   - 行类型：application 不取 `PersistenceTables`——条目取 RFC-688 的 `task_questions` 结构化别名（29 列），重放读的行、借壳的轮次行用窄的结构化类型，决定事件与问题派发事件的入参从 domain
     的载荷类型给出结构化端口类型（RFC-683 `ClarifySealDecisionEvent` 的做法），infrastructure 做逐键、双向的类型相等检查；infrastructure 的入参带 HEAD 从不传的可选键
     （`HumanGateDecisionCommittedEventInput` 的 `distillSourceEventId`、`projectionFrames`，`QuestionDispatchCommittedEventInput` 的 `projectionFrames`），检查对它们用 `Omit`
     （设计门细项 N5）；不加模块级状态（RFC-673）。
6. **文件布局**（设计门定稿）：

   | 文件                                                                                                      | 内容                                                                                                                                                                                                     |
   | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `domain/questionDispatchPlan.ts`（新）                                                                    | 纯助手（逐字）：有效目标与宿主、定义解析、分片与前沿助手、请求载荷、回执、借壳宿主判定、节点 agent 解析、账本次序                                                                                        |
   | `application/questions/questionDispatch.ts`（新）                                                         | 四个入口、锁内管线、选批、前置检查、在途与目标查找、准备决定、遗留门修订种子、提交（回调内联）、前沿铸造计划、分片解析、借壳；原因优先级                                                                 |
   | `application/ports/questionDispatch.ts`（新）                                                             | 读端口（19 个成员）、运行器与会话（21 个成员）、存储、依赖、结构化行与事件类型、操作者与身份类型                                                                                                         |
   | `infrastructure/questions/questionDispatchStore.ts`（新）                                                 | 读端口、会话与存储的实现（语句逐字）、依赖工厂、行类型与事件入参的双向检查                                                                                                                               |
   | `infrastructure/questions/questionDispatchEntry.ts`、`questionBorrowEntry.ts`（新）                       | 决定命令与借壳的入口                                                                                                                                                                                     |
   | `infrastructure/clarify/clarifyDecisionEntry.ts`、`deferredDispatchEntry.ts`、`clarifySealEntry.ts`（新） | RFC-683 三处适配的入口                                                                                                                                                                                   |
   | `infrastructure/taskQuestionDispatch.ts`                                                                  | 删除                                                                                                                                                                                                     |
   | `questionDispatchCommand.ts`、`collaborationRuntimeMechanics.ts`                                          | 改取入口（每处只延迟它一个）；`collaborationRuntimeMechanics.ts:26-27` 讲启动载入链的注释随改（设计门细项 N12）                                                                                          |
   | `clarifyDecisionCommand.ts`、`taskDagCollaborationOperations.ts`、`collaborationRouteOperations.ts`       | RFC-683 的三处两段延迟 import 改为各载入一个入口                                                                                                                                                         |
   | `clarify/autoDispatchStore.ts`                                                                            | 两个派发依赖成员改调 application 的用例（静态）                                                                                                                                                          |
   | 五个文件的注释                                                                                            | `application/clarify/autoDispatch.ts`、`rerunLedger.ts`、`application/questions/taskQuestionBoard.ts`、`domain/taskQuestionAdmission.ts`、`collaborationCommittedEventWsProjector.ts` 里指向旧文件的注释 |
   | `tests/helpers/questionUseCases.ts`                                                                       | 补派发与借壳的 HEAD 签名包装                                                                                                                                                                             |

## 1. 盘点（调研于 HEAD `752ef5de`；行号按 HEAD `7b19076eb` 复核，`taskQuestionDispatch.ts` 自 RFC-688 的 `fdde7a191` 起未变）

- 入口：决定 `:572-607`（`questionDispatchCommand.ts:30-51`，延迟 import `:31` ← `application/commandEntries.ts:151-156` ← 路由 `taskQuestionRoutes.ts:233-284` 与 MCP
  `gateTools.ts:442-467`）；自动 `:537-567`（`autoDispatchStore.ts:288-297` ← `application/clarify/autoDispatch.ts:439-448`〔设计者，收敛序号 4〕、`:845-850`〔问者，序号 2〕）；
  延后 `:615-660`（`autoDispatchStore.ts:298-300`、`:327-329` ← `application/clarify/autoDispatch.ts:1020` ← `taskDagCollaborationOperations.ts:137-145` ← `runScope.ts:235`）；
  借壳 `:2050-2138`（`collaborationRuntimeMechanics.ts:134-144`，延迟 import `:135` ← `agentNodeExecution.ts` ← `runAgentSingleNode.ts`）。`buildFrontierMintPlan`（`:2446`）与
  `resolveEntryShardKeys`（`:467`）只在内部有生产调用方，测试另取。
- 语句：根句柄 R1–R17 与借壳 B1–B8（调研 §1.3），其中无 `ORDER BY` 且次序可见的有 R2、R4、R7、R11、R12、R14、B2、B5、B6；事务 `:1291-1693` 里 T1–T17 与日志 J1–J8。
- 锁 B 三处（`:553-566`、`:592-599`、`:629-659`）；时钟 `:654`、`:1278`；id `:306`、`:1190`、`:1634`、`:2491`。
- 错误 19 个（借壳以外 17 个）；三个哨兵 `:334-352`，映射 `:1695-1715`。提交后 `:1716-1746`。
- 依赖：设计者就绪（RFC-684 迁）、`assertTaskAcceptsQuestions` 与关闭集合（RFC-688 进 domain）、`taskNodeHasRun`（RFC-688 进 application）、RFC-683 的 `causeClassForEntry` 等
  （application）。`manualQuestionOpenWriter.ts` 不取。
- RFC-653：本文件一处内联作用域（`:1291`），0 转发、0 未解析；HEAD 611 / 192 / 77 / 25 / 0，本批 +1 / +3 / +1（设计门在 `fdde7a191` 上实测 612 / 195 / 78）；叠在 RFC-686
  （612 / 195 / 78）之上合计按实测。RFC-662 19（借壳以外 17）。RFC-673 无条目（模块值 `log`、`EMPTY_RESULT`、`CAUSE_PRIORITY`、`CLOSED_LEDGER` 不被写）。表全属 collaboration；
  模块账本空。
- 测试：取它的 26 个（24 个测试文件与 2 个黄金助手 `questionBoardGoldens.ts:46`、`clarifyRoundOpenGoldens.ts:42`），文本锁 23 个测试文件与选择语义账本（§2）。
- 分支覆盖（调研在 71 个相关测试文件上打桩实测）：CI 今天走不到——决定入口的空 id 422 与无信封的 409、任务 404、决定路径里的“没有请求 / 选不出目标”、从未运行的分片、旧门修订 409、
  事务内重放（连同它的 409 与拷贝）、认领输、事务内在途阻塞、同一个门上的第二次新决定（每次测到的决定都走遗留种子）、带工作组铸造 / 混合 / 空选择的决定提交、多借壳。

## 2. 测试策略

- **新守卫** `tests/rfc689-question-dispatch-application-boundary.test.ts`（13 个用例，每组判据各有负对照）：
  - 落位：旧文件不在、无转出，迁走的名字各只在新位置声明一次（§0.5 的同名异物列明）；
  - 适配：五处适配各只延迟一个 import（入口），入口静态取用例与依赖工厂、同步交回用例的 promise（不 `async`、不 `await`）；RFC-683 存储对派发用例的静态取用；
  - 分层：application / domain 不取 infrastructure、drizzle、持久化类型与 RFC-683 守卫列出的平台原语；
  - 语句只在读端口、会话与存储，读在根句柄、会话成员在事务上；
  - 提交：一个内联回调，三个 409 与三个哨兵在里面，映射在 `catch` 里；回调里没有 `dependencies` 的任何引用（根读端口、发布都不行——SQLite 上根句柄与事务同一连接，推送上只有这条
    文本判据看得见；设计门细项 N1）；锁 B 的三处持有，重放读在锁 B 之前；
  - HEAD 的次序：时钟与 id 的个数与位置锚点、按函数的错误构造点（19，含到不了的多借壳）、提交后的次序与日志、唯一的并发铸造计划块；铸造参与者在计划循环之前造一次；
  - RFC-633：这些写不碰门的轮次表，不登记、不加提示；
  - 语料下限 3,000 个文件与 guard-manifest 一行。
- **入库黄金**（HEAD 录、候选重放）`tests/rfc689-question-dispatch-goldens.test.ts`、助手 `tests/helpers/questionDispatchGoldens.ts`、夹具 `fixtures/rfc689-question-dispatch-goldens.json`，
  经四个适配驱动：决定命令的 `dispatch`、RFC-683 的派发依赖成员、延后派发（谓词真 / 假，连同节拍适配）、运行期机制的借壳。32 个场景、每个引擎 53 次调用（实现门加 Q02h）：
  - Q01 决定的 11 种拒绝；Q02a–g 决定提交（带种子的第一次与同一个门上的第二次、显式旧修订、混合原因、选不出、工作组铸造、`sealed_at` 补齐、接受拒掉的显式任务修订；Q02d 零计划），
    实现门加 Q02h（同一时刻暂存的混合原因，由 `CAUSE_PRIORITY` 决出先后——此前没有 CI 用例锁它，HEAD 同样）；
  - Q03a–e 决定的重放（锁 B 前的已提交重放、键绑别的请求、事务内重放〔回执 `replayed: false`〕、未提交的同键操作 409、脚本化认领输 → 409），设计门加 Q03f（SQLite 写争用重放决定回调）、
    Q03g（决定提交前任务关闭；变异 M04 在推送上唯一的抓手）；
  - Q04a–g 无决定（身份序号 2 与 4、无身份带工作组铸造、脚本化认领输 → 空结果、目标变了、事务内阻塞、空与选不出的退出），设计门加 Q04h（SQLite 写争用重放自动回调）；
  - Q05a–c 延后；Q06a–e 借壳（无、单本账各一、共享锚点、分离锚点）。
  - 竞态用一次性的钩子在指名的参与者调用上触发（例如 `createRunSelectionReader.familyHistory` 之前），不经代理句柄；`rfc120` 经代理句柄造竞态的测试照旧通过。PostgreSQL 的连接按
    根、预留、事务三类记（不记后端 pid）；SQLite 的事务句柄就是根对象，由守卫的源码判据顶。
  - 按 RFC-681 §7 / 682 §7 / 683 §7：行差在 id 编号之后排序；PostgreSQL 每个场景前关掉本库各表的 autovacuum、不跑 `ANALYZE`、按预期次序种行；前沿铸造计划的 `Promise.all` 窗口按多重集合
    比较，保留一个多计划的场景；夹具不造 `ORDER BY … LIMIT 1` 的平局（R1 的 `created_at`、R16 的修订号、就绪读的轮次）；单调 ULID；不预期工具链文案。
- **RFC-683 的入库黄金原样重放**：它已逐语句录着无决定的派发（每个引擎 11 条派发日志、26 次锁 B、52 次发布、79 次 `createNodeRunQueries` 与 11 次 `createRunSelectionReader`；
  原稿的数字是两个引擎的合计，设计门细项 N10）；候选须保持工厂的调用位置、logger 的名字 / 消息 / 字段次序、屏障与发布的模块来源与句柄、取号相对语句的位置。RFC-681、682、684、685、688
  的黄金同样原样重放。
- **行为套件**（两个引擎）：取派发的 24 个测试文件与提问、澄清的相关套件（含 HTTP `rfc120-task-questions-route` 与 MCP `rfc329-mcp-gate-tools`），时序敏感的不以重跑掩盖。
- **随改的锁**（设计门 S1 补全；原清单照写推送即红：typecheck 一处、核心分片守卫四个文件）：
  - 20 个只改 import 的文件；`tests/helpers/questionBoardGoldens.ts:46`、`tests/helpers/clarifyRoundOpenGoldens.ts:42` 改 import（否则 typecheck 红）；
  - 文本锁：`architecture/rfc395-task-definition-boundary`、`node-run-mint`、`rfc098-rerun-cause-gates`、`rfc127-borrow`（区段改锚）、`rfc133-queued-run-obligation`、
    `rfc133-dispatch-queued-deadlock`、`rfc140`、`rfc144-stale-replay-regression`（跨文件改写）、`rfc147-system-channel-ports`、`rfc172`、`rfc182-room-execution`、
    `rfc341-collaboration-source-locks`、`rfc349-null-ordering-parity`（`resultGateRevision` 豁免改键到存储）、`rfc395-a3-site-regressions`（B5 以假读端口经 `rfc395SourceFunction`
    调 application 的函数）、`rfc675` 的同名异物、`scheduler-audit-s13-freshest-fork-source-guards`（用例与读成员各分一半）、`cross-clarify-designer-rerun-no-rollback`；
  - `rfc395-wave2-followup-composition` 两个用例都改：问题一支（`:126-183`）与澄清一支（`:52-124`，原 mock `./clarify/autoDispatchStore` 与 `../application/clarify/autoDispatch`，
    改 mock 入口）；
  - RFC-683 守卫（`:667-715`，三处适配原期望用例与存储两个动态 import 与 HEAD 的调用文本，改为各一个入口）；RFC-684 守卫（`:48`、`:813-818`）与 RFC-688 守卫（`:55`、`:948-962`）
    读被删的文件，改读新位置；
  - `fixtures/rfc395-selection-semantics-ledger.json` 两处（`buildFrontierMintPlan:1` 改为 `questionDispatchStore.ts#targetFamilyHistory:1`）；
  - RFC-624：新规则 `RFC689_RULE`（`oldPaths: ['modules/collaboration/infrastructure/taskQuestionDispatch']`），守卫的计数词、规则清单与 `toBe` 按叠加后的规则数改；RFC-653 下限按叠加后实测；
    guard-manifest（新守卫一行、受影响守卫按实测改行数）；`scripts/ci/backend-shared-pool.ts` 重生成（新守卫进共享批池；黄金不进池）。
  - P0 不动（P0-7 / P0-8 的阶段文件不变，`questionDispatchCommand.ts` 与 `tests/helpers/questionDispatchFixture.ts` 留在 `sourceFiles`）；SHA 锁的夹具不涉及本文件。
- **PostgreSQL 的推送覆盖**：同 RFC-683 §2——推送的 PostgreSQL 清单（`scripts/ci/backend-shards.ts:140-160`）没有派发的测试，黄金的 PostgreSQL 半与守卫的双引擎部分走夜间全量，推送上
  次序与句柄由源码判据钉住，推送清单不加。

## 3. 偏离与余项

- 无偏离（RFC-294 目标形状之内）。
- 余项：
  - MCP 工具 `dispatch_task_questions` 把 `entryIds` 描述成“省略则发送全部待下发”（`gateTools.ts:452-455`），实际省略时路由收到空列表、以 422 `entry-ids-required` 拒绝
    （`taskQuestionRoutes.ts:256-265`）——HEAD 行为，本批原样保留；改描述还是改行为是产品取舍，记 `docs/audit-backlog.md` 待定。
  - 借壳的多借壳分支到不了（逐字随迁，§0.5）；删掉它要改产品语义的说明，另行处理。
  - 延迟 import 的理由更正（§0.4）：澄清、看板与派发的延迟都不改变载入时机（目标早已静态载入），`review.ts` 与 `clarify/queue.ts` 只经延迟 import 载入、那里的延迟确实守载入时机；
    RFC-688 的文档随本 RFC 立 Draft 时订正，RFC-683 的在其 Done 记录里订正，RFC-684 的文档与 RFC-683 的三处代码注释随 RFC-684 订正（RFC-684 design §0.5）。
  - `application/clarify/autoDispatch.ts` 里 RFC-683 内联的分片解析（`:156-176`，为避开当时的模块初始化环）与派发的 `resolveEntryShardKeys` 重复：两者都在 application 之后可以合一，
    语句相同，但会动 RFC-683 守卫的锚点，不在本批。
  - `CAUSE_PRIORITY` 留在 application（§0.2）。
  - Done 记录时（设计门细项 N11）：`docs/audit-backlog.md:64` 引的 `infrastructure/taskQuestionDispatch.ts:578-582`（HEAD 已是 `:582-587`）改指新位置；RFC-294 plan S15 清单里的这一项、
    `STATE.md` 与 `design/plan.md` 的行随改。

## 4. RFC-294 演进

S15 第七批之二：问题派发进 application，`taskQuestionDispatch.ts` 删除；collaboration 的提问与澄清在 infrastructure 只剩端口实现、写入协议、读投影与入口；RFC-683 留下的三处两段延迟 import
收口。S15 余评审派发（RFC-687）。

## 5. 设计门（2026-12-11；派生只读 subagent，只审功能；在 `fdde7a191` 上按整批模拟）

- **结论**：通过，无阻断项；3 条应改与 12 条细项已并入 §0–§3（模拟补丁 72 个路径，+9,862 / −1,033；生产 18 个条目）。补丁所改的 72 个文件自 `fdde7a191` 起未变。路由的作答落定
  （细项 N3）不在模拟里，按 §0.4 随本批收口，由实现门核对。
  - S1 §2 的锁清单与 §1 的取用计数不全，照写推送即红：RFC-683 守卫（期望两段动态 import）、RFC-684 与 RFC-688 守卫（读被删的文件）、两个黄金助手的 import（typecheck）、
    `rfc395-wave2` 的澄清一支（mock 的是旧模块）、池文件重生成、RFC-624 守卫的三处（§1、§2）；
  - S2 布局表没有入口与 RFC-683 的两处适配：四个入口按 RFC-685 / 688 的先例定名（§0.4、§0.6）；
  - S3 铸造参与者的造法照原稿写会让零计划的决定提交少一次工厂调用：改为 HEAD 的位置造一次（§0.2）；
  - 细项：提交回调里不许出现依赖的引用（N1，§2）；澄清决定与调度节拍的时序是有意改的（N2，§0.4）；路由的作答落定没有归属（N3，随本批收口）；`CAUSE_PRIORITY` 留在 application（N4）；
    双向类型检查用 `Omit`（N5）；最新门修订的端口类型是联合（N6）；两个同名异物（N7）；两个拒绝是防御性的（N8，§0.5）；行号过时（N9，§1）；RFC-683 黄金的数字是两个引擎的合计（N10，§2）；
    Done 记录要改的文档（N11，§3）；`collaborationRuntimeMechanics.ts:26-27` 的过时注释（N12，§0.6）。
- **对拍**（经四个适配；逐条语句连同连接〔根、预留、事务〕、锁 B 的请求 / 进入 / 退出、工厂与参与者调用及其句柄、决定日志、时钟与 id〔有无种子〕、屏障与发布、已提交事件身份、行差、
  应答与错误、日志）：31 个场景、每个引擎 52 次调用，HEAD 与候选 0 差异，HEAD 自比与候选自比也是 0（记录确定）。SQLite 1,942 条语句、22 次报错、BEGIN / COMMIT / ROLLBACK 57 / 47 / 10、
  工厂与参与者调用各 306、id 73、时钟 102、锁 B 42 次、日志 latest / begin / mark / commit / complete 17 / 30 / 13 / 25 / 25、屏障 11、发布 18、行 +361 / −62、日志 21 行；PostgreSQL 2,479 条
  （根连接 348、事务 1,903、25 个并发铸造计划窗口里 228 条按无序集合比）、28 / 20 / 8、工厂 269 与参与者 244、id 45、时钟 98、日志 16 / 28 / 13 / 24 / 24、屏障 11、发布 18、行 +361 / −62、
  日志 19 行。本批黄金在 HEAD 录、HEAD 与候选重放 63 / 63；RFC-681、682、683、684、685、688 的黄金两个引擎原样重放（RFC-683 的不用改）。
- **行为套件**（两个引擎，含 HTTP 与 MCP）：HEAD 106 个文件 1,928 个用例 0 失败；候选 107 个文件 1,942 个用例，唯一的失败是 subagent 自己遗留的临时文件触发 `tests/setup.ts` 的泄漏检查，删后
  该文件两个引擎 33 / 33 过。
- **门的计数（HEAD → 候选，`fdde7a191` 上单独计）**：RFC-653 611 / 192 / 77 / 25 / 0 → 612 / 195 / 78 / 25 / 0；RFC-673 235 不变；RFC-662 2,472 不变（19 个派发构造点进用例文件）；
  模块分层、`backend-value-scc` 0；不可达 4；depcheck 5,005 → 5,012 个模块 0 违例；RFC-624 规则 47 → 48；guard-manifest 483 → 484；启动的静态闭包见 §0.4；`lint:promises`、tsgo、
  eslint `--max-warnings 0`、prettier 无问题；RFC-633 无需登记。
- **后端全量**（SQLite，提交后的候选）：3,323 个文件、28,659 个用例，唯一的失败是 `rfc321`（需要真实的仓库历史，在 HEAD 副本上同样失败）；两个语料重的 rfc629 守卫单独跑 35 / 35 过。
- **变异**（44 个，M41 是无效变异，计 43 个）：43 个都在推送上被抓（推送 = tsgo、eslint 与 25 个核心分片文件的 SQLite 子集）。只有守卫抓的 9 个：其中 M01、M02、M27、M43、M44 夜间 PostgreSQL
  黄金也抓；M21、M39（只改时序）、M22（只改类型的 import）、M25（等价）没有黄金看得见，按设计由文本钉住。M27（事务内的分片读交给根读端口）只有守卫的终版抓（初版漏掉，见 N1）；M04 在推送上
  只有黄金 Q03g 抓。
- **模拟相对设计的偏离**（已并入上文）：铸造参与者在 HEAD 的位置造；`CAUSE_PRIORITY` 留在 application；端口类型用联合与 `Omit`；入口按 S2 定名与落位；竞态钩子在指名的参与者调用上触发、
  不经代理句柄；PostgreSQL 的连接按三类记；黄金加 Q03f、Q03g、Q04h；`collaborationRuntimeMechanics.ts:26-27` 的注释未改（随本批改）。

## 6. 集中验证（2026-12-11；提交后的副本：`7b19076eb` 的导出加 RFC-686 的候选 `9df7c6c` 再加本批 `2dbd602`，74 个路径）

- **候选**：设计门补丁 3-way 合到 RFC-686 的候选上，冲突只在 RFC-653 下限文件（两批的注释与数字，合为 613 / 198 / 79）；两批把 RFC-624 守卫各自从 47 改到 48 的同一行无冲突合并，
  改为 forty-nine / 49；池文件重生成（只读池 812 → 813）；guard-manifest 同步 4 个受影响守卫的行数（485 行）。另加路由的作答落定入口（§0.1、§0.4）与它在 RFC-683 守卫、本批守卫里的判据，
  `collaborationRuntimeMechanics.ts` 的过时注释随改。
- **静态**：tsgo、eslint `--max-warnings 0`（70 个 TS 文件）、prettier（74 个文件）、`lint:promises` 无问题；depcheck 5,021 个模块 0 违例；`architecture:report --gates` 退出 0
  （模块分层、`backend-value-scc`、`context-value-sccs`、application 直接副作用、`export *`、legacy 都是 0，不可达生产文件 4）。
- **后端全量**（SQLite、`--isolate --randomize`、三路并行，各自的 home 与临时目录）：3,325 个文件、28,688 个用例，28,549 过 / 138 跳 / 1 败——`rfc321` 是副本没有 git 历史；真实 home 下
  无遗留。
- **PostgreSQL**（`r681-pg`，17.12，两个引擎）：两个设计门的行为选集之并（184 个文件：评审、提问、澄清与派发的套件，HTTP 与 MCP，RFC-681～689 的八个黄金与守卫），2,962 个用例全过
  （1,693 秒，机器负载 15～23）。
- **黄金重复**：SQLite 20 / 20（每次 32 个用例）；两个引擎、`autovacuum_naptime=1s` 下 8 / 8（每次 63 个用例；负载 23～30）。
- **重放到 RFC-686 的终版上**（RFC-686 的实现门两条细项只动它自己的守卫清单与一处注释，随 `893a01b46` 发布）：本批的差异原样 3-way 重放到 RFC-686 的 cand1（`b591895`）上，得
  `acc94db`，差异逐行相同（`index` 行除外）；tsgo 无问题，受影响的 RFC-686 / 689 / 683 守卫、RFC-317 的语料下限与负夹具、RFC-624 守卫 6 个文件 136 / 0；其余结果沿用（本批内容未变）。

## 7. 实现门（2026-12-11；派生只读 subagent，只审功能；候选 `acc94db`，行为 HEAD `b591895`〔代码即 `893a01b4`〕）

- **结论**：通过；1 条应改（低）已修，3 条细项已修或记录在案。
  - S1 `CAUSE_PRIORITY` 的平局裁决（`application/questions/questionDispatch.ts:284-288`，只在同一节点两个原因同龄时用，`:525-531`）没有 CI 用例锁住：把优先级对调（变异 N7）在推送集、
    184 个文件的 SQLite 选集与 PostgreSQL 黄金上都绿。`rfc128-p5-bc` 自称“自身先派（优先级 0）”，但两个条目的 `createdAt` 在不同时刻取、中间还播了一轮，先后由年龄决定。HEAD 同样，
    不是回归；AC-3 要黄金覆盖 CI 走不到的分支，所以补黄金场景 Q02h（同一时刻暂存的混合原因），两个引擎都在 HEAD `b591895` 上录，夹具只增不改（+177 行）；候选加补丁 78 / 78，加 N7 两个引擎
    都红（本会话另在 SQLite 上复核：Q02h 失败）。黄金变为 32 个场景、每个引擎 53 次调用。
  - 细项 1 守卫的用例标题写“四个适配”，实际查五个——已改。细项 2 黄金助手的竞态钩子与脚本化争用只在 `call()` 末尾清，超时的用例体不被取消，残留的一次性钩子会让下一个场景连带失败——
    改为在每次录制开始时清（只能缓解，跑着的用例体停不下来）。细项 3 文档：§0.4 表的行号改为 RFC-686 之后的；黄金助手的文件头说播种的时刻“在遮蔽之下”，实际从 1,780,000,000,000 起、
    落在遮蔽区间里，与活时钟一样被遮——注释已改。
  - 观察（非 finding）：N3、S3、G21、G39、G22 只有守卫的文本判据抓（时序、类型或接线文本，按设计）；没有行为测试经运行期机制适配在 iteration > 0 上走借壳；MCP 省略 `entryIds` 仍是 422
    `entry-ids-required`（§3 的余项，HEAD 原样）。
- **对拍**（RFC-689、683、684、688 四个黄金助手的完整记录，不只哈希；加一次性的 HTTP 与 MCP 对拍：派发路由 200 / 重放 / 422 / 404 / 409 ×4 / 带键与键冲突，真实 `/api/mcp` 的
  `dispatch_task_questions` 4 次）：HEAD 与候选各录两次，两两比较（含同侧重复）0 差异。RFC-689 黄金的计数与 §5 逐项相同（每个引擎 52 次调用；SQLite 1,942 条语句、PostgreSQL 2,479 条〔根 348、
  事务 1,903，25 个铸造计划窗口里 228 条〕；报错 22；锁 B 42；行 +361 / −62；RFC-633 提示 0）；RFC-683 黄金 2,629 / 3,511 条、RFC-684 1,355 / 1,789、RFC-688 531 / 659、HTTP 与 MCP
  435 / 559 条语句。PostgreSQL 上没有真实差异，也没有次序差异。
- **门的计数**：RFC-653 612 / 195 / 78 / 25 / 0 → 613 / 198 / 79 / 25 / 0（等于下限）；RFC-673 235；RFC-662 2,472（19 个构造点进用例）；RFC-624 48 → 49；guard-manifest 484 → 485
  （改过的行与文件相符）；depcheck 5,013 → 5,021；池文件同步（只读池 813）；`architecture-report --gates` 除基线 SHA 外一致；application 与 domain 不取 infrastructure、drizzle、
  持久化类型与事务原语，代码逐字随迁、只把句柄换成端口成员。
- **时序**（热调用、三次相同、两个引擎）：决定命令第一条语句 11 → 11、锁 B 请求 11 → 11；借壳 11 → 11；澄清决定 20 → 11；节拍 21 → 12（锁 B 请求 18 → 9）；路由的作答落定 20 → 11。
  启动静态闭包（`src/bootstrap/*` 加 `main.ts`）严格 2,996 → 2,998、保守 3,014 → 3,016；五个入口各只有它的适配一个取用者、经一个 `import()`，都不在启动闭包里。没有新的
  `collaborationFactsChangedAfterCommit` 调用。
- **变异**（40 个，tsgo 与 eslint 全过，捕获都靠测试）：39 个在推送上被抓（42 个文件的 SQLite 核心子集）；只有守卫抓的是时序、类型与接线文本（G21、G39、G22、S2、S3、N3）与夜间
  PostgreSQL 黄金也抓的 G01、G27；只有黄金抓的是 SQL 文本（G28、G30、N5、N6）；漏的 N7 由 Q02h 补上。推送的 PostgreSQL 门清单没有派发的测试，只在 PostgreSQL 上看得见的都在夜间。
- **黄金的确定性**：没有具体的抖动源——源 id 经单调模拟、按首次出现编号；每个测试一个新世界（SQLite 新库、PostgreSQL TRUNCATE，场景开始时关 autovacuum）；Q03a 的遗留种子与决定行在
  `created_at` 上并列，但种子被过滤（空操作者）、结果不变；墙钟遮蔽；PostgreSQL 运行时自己的时钟读排除；`LOG_LEVEL` 钉在 info（error 与 debug 下也 32 / 32）；写争用场景
  （`retrySqliteWrite` 两次、固定 100 ms 退避）确定；余险是超时连带（细项 2，已缓解）。负载 8～14 下四次转储 × 两个引擎相同。
- **CI 基础设施**（RFC-690 / 691）：守卫在只读共享池，黄金在 `core` 与 `all` 两档都独立进程；照推送（`run-backend-shard.ts --tier=core`、SQLite、180 个文件）1,917 / 0，照夜间
  （`--tier=all`、两个引擎、`--coverage`、28 个文件）635 / 0。
- **收尾复验**（候选 `4e40be3` = `acc94db` 加 Q02h、钩子重置、守卫标题与助手注释）：tsgo、eslint、prettier 无问题；守卫与 RFC-317 的语料下限、负夹具全过；黄金重复 SQLite 20 / 20
  （每次 33 个用例）、两个引擎 `autovacuum_naptime=1s` 下 8 / 8（每次 65 个用例）；本会话复核加 N7 时 Q02h 在 SQLite 上失败。其余结果沿用（候选的生产代码未变）。
