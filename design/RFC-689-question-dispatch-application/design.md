# RFC-689 设计：问题派发的用例归位 application

落点：collaboration 的 `application/questions/`（用例）、`application/ports/`（读端口、会话、运行器、存储与依赖）、`domain/`（派发规划的纯助手）、`infrastructure/questions/`
（读端口、会话与存储的实现）。RFC-294 S15 第七批之二。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **范围**：整个 `taskQuestionDispatch.ts`（2,530 行），借壳在内，一个 RFC；文件删除、不留转出。
   - 借壳（`resolveBorrowForNode` 与两个解析器，约 360 行）只读、无事务 / 锁 / 时钟 / id，单拆成 RFC-690 会让运行期机制适配、`rfc127-borrow` 的区段锁、`rfc395-a3` B5、`rfc128-p5-bc`、
     RFC-624 规则与 guard-manifest 各改两次，且本批删不掉原文件；规划与提交交织（读、判、规划、提交共用类型），不按它拆。
   - 测试取 HEAD 签名的助手：在 RFC-688 的 `tests/helpers/questionUseCases.ts` 上补派发的包装（以生产工厂构造）；只取派发的 3 个文件（含 P0-7 的 `rfc359-t1`，套件与用例名不动）
     同样改取助手。
2. **形状**（调研逐笔核对，设计门按整批模拟定稿）：
   - **读端口**（根句柄，约 19 个成员，一成员一条 HEAD 语句或一次 task-execution 参与者调用，交回查询本身）：重放读、延后条目 id、派发上下文（连同 HEAD 的映射）、请求的条目、轮次状态、
     轮次分片、开着的设计者条目、来源帧、已派发条目、派发事实、有输出的运行、目标运行、目标族史、最新门修订（交回 `first(…)`，同 HEAD）、首条延后条目的来源；借壳四个：是否有已派发条目、
     已派发的设计者条目、已派发的问者条目、来源的轮次。设计者就绪取 RFC-684 的轮次读端口、`taskNodeHasRun` 取 RFC-688 的看板读端口，都在同一个句柄上建。
     `resolveEntryShardKeys(reader, entries)` 接受任何带 `roundShards` 的对象，读端口与会话（事务内 `:1440`）共用一个实现。
   - **运行器与会话**：运行器一个成员 `transaction(body)`，内联转交 `databaseSessionFor(db).transaction`（提交的唯一原语，RFC-653 记一处作用域）；会话约 21 个成员，各为 HEAD 的
     一次调用——锁任务、任务上下文、决定日志（最新门修订、开操作、标记准备、提交、完成，RFC-685 的命名；入参带 `{ taskLock, historyRestrictions }`，日志无状态）、认领检查、派发事实、
     有输出的运行、已派发条目、轮次分片、盖派发戳、盖延后标记、铸造、补 `sealed_at`、门的投影、接受门的决定、决定事件、问题派发事件、节点状态事件。人工门的持久化参与者在建会话时造
     （HEAD 在回调开头 `:1289-1290` 造，RFC-683 `sealStore.ts:53` 同法）；铸造参与者在会话里首次 `mint` 时造一次（HEAD 在 `:1492` 造一次、逐个计划调用；造它不发语句）；
     其余六个被 RFC-683 黄金观测的工厂（`createTaskGateQueries`、`createNodeRunQueries`、`createNodeOutputQueries`、`createTaskDecisionParticipantInTx`、
     `createTaskNodeStatusEventsParticipantInTx`、`createRunSelectionReader`）在各自成员里、HEAD 的位置上调。
   - **存储**：`transaction(body)` 与根句柄上的一条写 `clearDeferredMarkers(ids, updatedAt)`（`:648-651`，用例在调用前紧挨着取 `Date.now()`，中间无语句）。
   - **依赖**：`{ reads, store, permits: TaskExecutionPermits, readinessReads, boardReads, waitAtHumanGateDecisionCommitBarrier, publishAfterCommit }`——锁 B 经执行许可
     （锚点 `getTaskQuestionWriteSem(taskId).run` 原样可见，`rfc140` 钉着）；屏障与提交后发布是依赖成员（RFC-683），infrastructure 从 RFC-683 的黄金助手所 mock 的同一模块取，
     发布拿根句柄。
   - **回调内联**：`:1288-1688` 全是成员调用、纯计算与判定——三个 409（`task-terminal`、旧门修订、未提交的同键操作）在回调里抛；三个哨兵（`ConcurrentClaim`、`NodeDispatchInFlight`、
     `TargetChanged`）在回调里抛、由包在 `store.transaction(…)` 外的 `catch` 映射（HEAD `:1278-1711` 的次序）；日志的错误从成员原样传出。
3. **RFC-683 的两个派发依赖成员保留**（`ClarifyAutoDispatchDependencies.dispatchTaskQuestions` / `.dispatchDeferredTaskQuestions`）：`autoDispatchStore.ts:288-300, :327-329` 改调 application
   的用例（以 `createQuestionDispatchDependencies({ db, taskExecutionParticipants })` 造依赖），静态 import 同 HEAD。RFC-683 的用例、端口、助手与守卫的钉不动；派发的结果类型取 domain 的
   孪生类型（`domain/clarifyDispatchMerge.ts`），操作者与身份类型放派发端口，两个端口互不取用。
4. **延迟 `import`**：决定命令（`questionDispatchCommand.ts:31`）与运行期机制的借壳（`collaborationRuntimeMechanics.ts:119`）照旧延迟，各只延迟一个 import——静态绑定用例与
   依赖工厂的入口（RFC-685 实现门 N1：两个顺序的延迟 import 让用例晚几个微任务轮次才开始，锁与写的时序与 HEAD 不同）。RFC-683 的两处（`clarifyDecisionCommand.ts:37-39`、`taskDagCollaborationOperations.ts:139-141`，用例与工厂两个顺序的延迟 import）随本批收口为同一形状。理由更正（调研实测）：派发早已由 collaboration 的组合根静态载入（`composition.ts:161` → `clarifyContinuationConvergence.ts:7` → `clarify/autoDispatchStore.ts:25`，
   RFC-683 之前经 `clarify/autoDispatch.ts`），这两处延迟不改变 daemon 的载入时机（入口模块本身除外：它没有静态取用者，第一次调用时载入一次，此后同 HEAD；RFC-688 设计门细项 2），保留的是 HEAD 的写法（`rfc349-collaboration-route-operations` 断言决定命令里有 `await import(`，
   `rfc395-wave2-followup-composition` 以模块 mock 依赖它）；推送上的行为测试分不出延迟与静态，新守卫按文本钉。
5. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；`Promise.all` 并发的前沿铸造计划原样（每个计划两条读、一次 `ulid()`，按完成次序）；
   - 锁 B 的三处持有原样：整条管线（`:549-562`）；决定入口里重放读在锁 B 之前（`:584`、`:588-595`）；延后入口的选批、管线与清标记在一次持有里（`:625-655`）；锁 B 不可重入；
   - 时钟：`:650`（清延后标记，锁 B 里、写之前）、`:1274`（事务之前）；id：遗留门修订种子里的 `ulid(input.now)`（事务内）、准备决定的 `ulid()`、无决定无身份时操作引用的 `ulid(now)`
     （事务内）、每个铸造计划一次 `ulid()`；SQLite 写争用重放回调时连同事务内的取号一起重跑（HEAD 原样），回调的状态（`committed`、`replayed`、`committedEventRefs`、
     `capture.envelope`）留在回调的闭包里；回调里的 `await` 只等数据库与微任务（SQLite 会话拒绝让出事件循环）；运行器转交拿到的那个句柄（`rfc120` 经代理句柄造竞态）；
   - 错误构造点原样（19 个：重放 1、未落定 1、决定入口 2、规划 1、锁内管线 3、提交 5、在途 1、借壳 2、安全目标 1、设计者就绪 1、铸造计划 1；RFC-662 按码计、零漂移）；
     哨兵的类名不以 `Error` 结尾，映射不变（认领输 → 空结果，决定入口再转 409 `question-dispatch-conflict`；在途 → 带阻塞细节的 409；目标变了 → 409）；
   - 提交后次序：`!committed` 返回空结果 → 屏障（只在新决定上，`kind: 'questions'`）→ 发布（总是，根句柄）→ 事务内重放时拷贝数组并返回，否则记日志（logger
     `task-questions.dispatch`、消息与字段次序原样）；决定入口在事务内重放之后回执仍是 `replayed: false`（`decisionResultFromEnvelope(…, false)`，HEAD 原样）；
   - 借壳逐字：两本账的过滤按有效目标（`override ?? default`），`isBorrowHomeFor` 在其下恒假——多借壳的 409（`task-question-home-multi-borrow`）到不了、`borrowAgentName` 恒为 null
     （HEAD 的注释也这么写），逐字随迁，由守卫的构造点计数锁住（RFC-683 处理 `clarify-answers-not-array` 的做法）；
   - 名字：保留 HEAD 的 `dispatchTaskQuestions`、`dispatchDeferredTaskQuestions`（`rfc140` 的切片要求两者声明在 `dispatchTaskQuestionsLocked` 之前、同一文件）；
     `application/commandEntries.ts:151` 的同名命令入口在守卫的“只声明一次”里列为同名异物；
   - 行类型：application 不取 `PersistenceTables`——条目取 RFC-688 的 `task_questions` 结构化别名（29 列），重放读的行、借壳的轮次行用窄的结构化类型，决定事件与问题派发事件的入参
     从 domain 的载荷类型给出结构化端口类型（RFC-683 `ClarifySealDecisionEvent` 的做法），infrastructure 做逐键、双向的类型相等检查；不加模块级状态（RFC-673）。
6. **文件布局**（设计门定稿）：

   | 文件                                                             | 内容                                                                                                                             |
   | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
   | `domain/questionDispatchPlan.ts`（新）                           | 纯助手（逐字）：有效目标与宿主、原因优先级、定义解析、分片与前沿助手、请求载荷、回执、借壳宿主判定、节点 agent 解析、账本次序    |
   | `application/questions/questionDispatch.ts`（新）                | 四个入口、锁内管线、选批、前置检查、在途与目标查找、准备决定、遗留门修订种子、提交（回调内联）、前沿铸造计划、分片解析、借壳解析 |
   | `application/ports/questionDispatch.ts`（新）                    | 读端口、运行器与会话、存储、依赖、结构化行与事件类型、操作者与身份类型                                                           |
   | `infrastructure/questions/questionDispatchStore.ts`（新）        | 读端口、会话与存储的实现（语句逐字）、依赖工厂、行类型检查                                                                       |
   | `infrastructure/taskQuestionDispatch.ts`                         | 删除                                                                                                                             |
   | `questionDispatchCommand.ts`、`collaborationRuntimeMechanics.ts` | 改取入口（每处只延迟它一个，入口静态取用例与依赖工厂）                                                                           |
   | `clarify/autoDispatchStore.ts`                                   | 两个派发依赖成员改调 application 的用例（静态）                                                                                  |
   | `tests/helpers/questionUseCases.ts`                              | 补派发与借壳的 HEAD 签名包装                                                                                                     |

## 1. 盘点（调研于 HEAD `752ef5de`；RFC-684、RFC-688 提交后由设计门复核行号）

- 入口：决定 `:568-603`（`questionDispatchCommand.ts:30-51`，延迟 import `:31` ← `application/commandEntries.ts:151-156` ← 路由 `taskQuestionRoutes.ts:233-284` 与 MCP
  `gateTools.ts:442-467`）；自动 `:533-563`（`autoDispatchStore.ts:288-297` ← `application/clarify/autoDispatch.ts:439-448`〔设计者，收敛序号 4〕、`:845-850`〔问者，序号 2〕）；
  延后 `:611-656`（`autoDispatchStore.ts:298-300`、`:327-329` ← `application/clarify/autoDispatch.ts:1020` ← `taskDagCollaborationOperations.ts:137-145` ← `runScope.ts:235`）；
  借壳 `:2046-2123`（`collaborationRuntimeMechanics.ts:118-128`，延迟 import `:119` ← `agentNodeExecution.ts:159` ← `runAgentSingleNode.ts:84`）。`buildFrontierMintPlan` 与
  `resolveEntryShardKeys` 只在内部有生产调用方，测试另取。
- 语句：根句柄 R1–R17 与借壳 B1–B8（调研 §1.3），其中无 `ORDER BY` 且次序可见的有 R2、R4、R7、R11、R12、R14、B2、B5、B6；事务 `:1287-1689` 里 T1–T17 与日志 J1–J8。
- 锁 B 三处（`:549-562`、`:588-595`、`:625-655`）；时钟 `:650`、`:1274`；id `:302`、`:1186`、`:1630`、`:2479`。
- 错误 19 个（借壳以外 17 个）；三个哨兵 `:330-348`，映射 `:1691-1711`。提交后 `:1712-1742`。
- 依赖：设计者就绪（`clarify/service.ts:566-641`，RFC-684 迁）、`assertTaskAcceptsQuestions` 与关闭集合（RFC-688 进 domain）、`taskNodeHasRun`（RFC-688 进 application）、
  RFC-683 的 `causeClassForEntry` 等（application）。`manualQuestionOpenWriter.ts` 不取。
- RFC-653：本文件一处内联作用域（`:1287`），0 转发、0 未解析；全仓 605 / 174 / 71 / 25 / 0（等于下限；RFC-688 之后是 611 / 192 / 77 / 25 / 0，设计门复核）；一个运行器 +1 作用域 / +3 入口声明 / +1 转交。RFC-662 19（借壳以外 17）。
  RFC-673 无条目（模块值 `log`、`EMPTY_RESULT`、`CAUSE_PRIORITY`、`CLOSED_LEDGER` 不被写）。表全属 collaboration；模块账本空。
- 测试：取它的 24 个文件（18 个也用 RFC-683 的助手、17 个也取看板、15 个也取 `clarify/service`、14 个三者都取；只取派发的 3 个），文本锁约 17 个测试文件与选择语义账本。
- 分支覆盖（调研在 71 个相关测试文件上打桩实测）：CI 今天走不到——决定入口的空 id 422 与无信封的 409、任务 404、决定路径里的“没有请求 / 选不出目标”、从未运行的分片、旧门修订 409、
  事务内重放（连同它的 409 与拷贝）、认领输、事务内在途阻塞、同一个门上的第二次新决定（每次测到的决定都走遗留种子）、带工作组铸造 / 混合 / 空选择的决定提交、多借壳。

## 2. 测试策略

- **新守卫** `tests/rfc689-question-dispatch-application-boundary.test.ts`：落位（旧文件不在、无转出、迁走的名字各只在新位置声明一次，同名异物列明）；分层（application / domain
  不取 infrastructure、drizzle、持久化类型与 RFC-683 守卫列出的平台原语）；语句只在读端口、会话与存储；回调内联、运行器一处转交；三个 409 在回调里、哨兵的映射在运行器之外；锁 B 的三处
  持有与重放读在锁 B 之前；时钟与 id 的个数与位置锚点；按函数的错误构造点（含到不了的多借壳）；提交后的次序；两个适配与 RFC-683 的两处各只延迟一个 import（入口）、入口静态取用例与依赖工厂（§0.4），RFC-683 存储的静态取用；
  负对照（逐条喂伪造源码）；语料下限与 guard-manifest 一行。
- **入库黄金**（HEAD 录、候选重放）`tests/rfc689-question-dispatch-goldens.test.ts`，经四个适配驱动：决定命令的 `dispatch`、RFC-683 的派发依赖成员、延后派发（谓词真 / 假，连同节拍
  适配）、运行期机制的借壳。场景按调研 §8.4：Q01 决定的各拒绝；Q02 决定提交（带种子的第一次与同一个门上的第二次、显式旧修订、混合原因、选不出、工作组铸造、`sealed_at` 补齐、
  接受拒掉的显式任务修订）；Q03 决定的重放（锁 B 前的已提交重放、键绑别的请求、事务内重放〔回执 `replayed: false`〕、未提交的同键操作 409、脚本化认领输 → 409）；Q04 无决定
  （身份序号 2 与 4、无身份带工作组铸造、脚本化认领输 → 空结果、目标变了、事务内阻塞、空与选不出的退出）；Q05 延后；Q06 借壳（无、单本账各一、共享锚点、分离锚点）。竞态用给适配的
  句柄上的一次性代理钩子造（`rfc120:1213-1245` 的做法），不用真并发。每次调用记语句流（连同在哪个连接上跑：PostgreSQL 记后端 pid；SQLite 的事务句柄就是根对象，由守卫的源码判据顶）、
  锁区进出、端口与参与者调用、时钟与 id、已提交事件身份、各表行差、应答与错误、日志。按 RFC-681 §7 / 682 §7 / 683 §7：行差在 id 编号之后排序；PostgreSQL 每个场景前关掉本库各表的
  autovacuum、不跑 `ANALYZE`、按预期次序种行；前沿铸造计划的 `Promise.all` 窗口按多重集合比较，保留一个多计划的场景；夹具不造 `ORDER BY … LIMIT 1` 的平局（R1 的 `created_at`、
  R16 的修订号、就绪读的轮次）；单调 ULID；不预期工具链文案（解码器把 `JSON.parse` 的失败包成固定文字，重放吞掉清单错误）。
- **RFC-683 的入库黄金原样重放**：它已逐语句录着无决定的派发（两个引擎各 22 条派发日志、52 次锁 B、104 次发布、158 次 `createNodeRunQueries` 与 22 次 `createRunSelectionReader`）；
  候选须保持工厂的调用位置、logger 的名字 / 消息 / 字段次序、屏障与发布的模块来源与句柄、取号相对语句的位置。
- **行为套件**（两个引擎）：取派发的 24 个文件（`rfc120-*`、`rfc127-*`、`rfc128-*`、`rfc131`、`rfc133-*`、`rfc139`、`rfc140`、`rfc144`、`rfc172`、`rfc182`、`rfc223`、`rfc359-t1`、
  `rfc359-t2-question-dispatch-command`、`rfc359-w7`、`cross-clarify-*`、`clarify-baseline-rest-ws`、`scheduler-cross-clarify-dispatch` 等），时序敏感的不以重跑掩盖。
- **随改的锁**（调研 §7.2，设计门列全）：`architecture/rfc395-task-definition-boundary:415-418`、`node-run-mint:385-405`、`rfc098-rerun-cause-gates:181-193`、`rfc127-borrow:113-133`（区段改锚）、
  `rfc133-queued-run-obligation:255-267`、`rfc133-dispatch-queued-deadlock:535-546`、`rfc140:454-468, :471-487`、`rfc144-stale-replay-regression:909-922`（跨文件改写）、
  `rfc147-system-channel-ports:199-208`、`rfc172:339-358, :567-586`、`rfc182-room-execution:34-45`、`rfc341-collaboration-source-locks:31-61, :182-198`、
  `rfc349-null-ordering-parity:58-60`（`resultGateRevision` 豁免改键到持有 R16 的文件）、`rfc395-a3-site-regressions:265-330`（B5 改为以假读端口调 application 的函数）、
  `rfc395-wave2-followup-composition:126-183`（按其澄清一支的写法重写）、`rfc675` 的同名异物 `parseDefinition`、`scheduler-audit-s13-freshest-fork-source-guards:270-290`（用例与读成员
  各分一半）、`cross-clarify-designer-rerun-no-rollback:284-298`、`fixtures/rfc395-selection-semantics-ledger.json:7-18`（新路径；`buildFrontierMintPlan:1` 改为读成员的符号与源码）；
  RFC-624 迁移规则（`oldPaths: ['modules/collaboration/infrastructure/taskQuestionDispatch']`）；RFC-653 下限按实测收紧；guard-manifest（新守卫一行；登记的受影响守卫按实测改行数）。
  P0 不动（P0-7 / P0-8 的阶段文件不变，`questionDispatchCommand.ts` 与 `tests/helpers/questionDispatchFixture.ts` 留在 `sourceFiles`）；SHA 锁的夹具不涉及本文件。
- **PostgreSQL 的推送覆盖**：同 RFC-683 §2——黄金的 PostgreSQL 半与守卫的双引擎部分走夜间全量，推送上次序由源码判据钉住，推送清单不加。

## 3. 偏离与余项

- 无偏离（RFC-294 目标形状之内）。
- 余项：
  - MCP 工具 `dispatch_task_questions` 把 `entryIds` 描述成“省略则发送全部待下发”（`gateTools.ts:452-455`），实际省略时路由收到空列表、以 422 `entry-ids-required` 拒绝
    （`taskQuestionRoutes.ts:256-265`）——HEAD 行为，本批原样保留；改描述还是改行为是产品取舍，记 `docs/audit-backlog.md` 待定。
  - 借壳的多借壳分支到不了（逐字随迁，§0.5）；删掉它要改产品语义的说明，另行处理。
  - 延迟 import 的理由更正（§0.4）：澄清、看板与派发的延迟都不改变载入时机（目标早已静态载入），`review.ts` 与 `clarify/queue.ts` 只经延迟 import 载入、那里的延迟确实守载入时机；
    RFC-688 的文档随本 RFC 立 Draft 时订正，RFC-683 的在其 Done 记录里订正，RFC-684 的文档与 RFC-683 的三处代码注释（`clarifyDecisionCommand.ts`、`taskDagCollaborationOperations.ts`、
    RFC-683 守卫）随 RFC-684 订正（RFC-684 design §0.5）。RFC-684 起开轮与交叉澄清短路的用例模块只经运行期机制的延迟 import 载入，那两处延迟从此确实推迟载入（HEAD 时并不）。
  - `application/clarify/autoDispatch.ts` 里 RFC-683 内联的分片解析（`:156-176`，为避开当时的模块初始化环）与派发的 `resolveEntryShardKeys` 重复：两者都在 application 之后可以合一，
    语句相同，但会动 RFC-683 守卫的锚点，不在本批。

## 4. RFC-294 演进

S15 第七批之二：问题派发进 application，`taskQuestionDispatch.ts` 删除；collaboration 的提问与澄清在 infrastructure 只剩端口实现、写入协议与读投影。S15 余评审（RFC-685～687）。

## 5. 设计门（待做；排在 RFC-684 与 RFC-688 提交之后）
