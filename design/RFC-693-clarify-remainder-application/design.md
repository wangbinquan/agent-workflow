# RFC-693 设计：澄清余部的用例归位 application

落点：collaboration 的 `application/clarify/`、`application/humanGateTerminalSweep.ts`（用例）、`application/ports/`（读端口、会话、运行器与依赖）、`domain/`（决定载荷）、
`infrastructure/clarify/`（读端口、会话、存储与写入协议的实现、入口）。RFC-294 S15 第十一批（2026-12-11 补入清单）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **范围**：五项一个 RFC（迁约 650 行；RFC-689 一批迁了 2.5k 行）：五项共用 `rfc395-a4`、`rfc372`、`rfc490`、`rfc395-clarify-target-concurrency` 等测试与
   `rfc395-clarify-answer-boundary`、各账本，一批改一次。若设计门对第 1 项（决定参与者怎样在作答落定的事务上开会话）有异议，把第 1 项拆出另立，不拖住其余四项。
   - 测试取 HEAD 签名的助手：既有的 `tests/helpers/clarifyUseCases.ts` 补包装（以生产工厂构造，RFC-683 / 688 的做法；设计门细项 N3）。
   - 叠在 RFC-687 上（共改 `rfc341` 同一数组、`rfc616` 相邻行、`rfc633`、RFC-684 守卫与共有计数）；叠加后每个共有计数重新实测（`docs/dev-gotchas.md`：3-way 合并会吞掉一次）。
2. **形状**（调研逐笔核对，设计门按整批模拟定稿）：
   - **第 1 项 快捷决定的准备**（`clarifyDecision.ts` 删除）：重放、准备与 `acceptTx` 的回调体、遗留种子进 `application/clarify/clarifyDecision.ts`，纯的 `clarifyDecisionPayload` 进
     既有的 `domain/clarifyDecision.ts`（那里已有回执与清单的编解码；设计门细项 N2）。日志助手名不叫 `journalOf`（RFC-689 守卫把它列为只声明一次的名字），叫 `decisionJournalOf`（设计门 SF2b）。
     - 读（根句柄）：`decisionOperations(taskId, gateRef)`（`:151-163`，`ORDER BY created_at DESC`、无 `LIMIT`）、`latestGateRevisions(gateRef)`（`:234-248`）；重放的行带 `idempotencyKey`，
       用结构化类型。
     - 会话（作答落定的事务 `sealed.tx` 上，8 个成员，RFC-689 的命名；日志成员入参带 `{ taskLock, historyRestrictions }`）：`latestGateRevision`、`beginOperation`、
       `markOperationPrepared`、`commitOperation`、`completeOperation`（种子与决定共用）、`humanGateProjection`、`acceptGateDecision`、`appendDecisionEvent`；参与者工厂在成员里、HEAD 的位置
       上调（RFC-683 的黄金记着每次工厂调用的句柄与语句序号）。
     - **会话怎样打开**（设计门按整批模拟确认）：`ClarifySealDecisionParticipantInTx` 不变；决定参与者在内联的 `acceptTx` 里、过时检查之后紧接着经依赖成员 `session(sealed.tx)` 在落定事务上开会话（事务类型取落定参与者 `acceptTx` 的形参类型，application 不取持久化类型；每条语句、工厂位置与锁照旧，抛错照旧回滚落定）（先例：task-execution `application/ports/taskDeletionCollaboration.ts:17`、
       `humanGateOpenFactory.ts` 的 `inTransaction(tx, …)`）。另一案（把成员加到落定会话）要改 `sealRound.ts` / `sealStore.ts`，连带
       `fixtures/rfc395-serialized-insert-source-locks.json` 的 SHA、RFC-683 守卫的 `SEAL_SESSION_CALLS` 与 `participant?.acceptTx(` 计数、`rfc395-clarify-answer-boundary:95`——不取。
     - 依赖：`ClarifyAutoDispatchDependencies` 的两个成员合为 `decision: ClarifyDecisionDependencies`，实现在新文件 `infrastructure/clarify/clarifyDecisionStore.ts`（RFC-683 的
       `AUTO_READ_CALLS` 不动）；两次 `ulid` 不能落进 `autoDispatch.ts` 或 `autoDispatchStore.ts`（RFC-683 守卫要求两者为 0）。
   - **第 2 项 终态扫门**：用例 `application/humanGateTerminalSweep.ts`（扩既有端口 `application/ports/humanGateTerminalSweep.ts`）。运行器一个成员内联转交
     `databaseSessionFor(db).transaction`；会话：`openRounds`（`:30-41`，无 `ORDER BY`）、`humanGate()`（在读之后、HEAD 的位置造人工门参与者并交回它，同 RFC-689 的 `nodeRunMint()`；两次取消照 HEAD 在这个参与者上调——拆成会话成员会改变工厂位置，黄金 S01 记着；设计门细项 N1）、`transitionRound`、
     `appendNodeStatusEvent`；依赖 `publishAfterCommit`（提交后总发布，空时 `[]`）。保留 `createHumanGateTerminalSweepCommand(db, tep)` 作绑定工厂
     （六个行为测试、daemon、`composition.ts`、`architecture/rfc328TaskExecutionLedger.ts` 与 RFC-692 的取消测试都不必改）；`composition.ts:37-38` 两个无人用的别名删除（面向代码最合理）。
   - **第 3 项 草稿保存**：用例 `application/clarify/clarifyDraft.ts`（规范化、事务回调：持轮次、读轮次、四个拒绝连同 `JSON.parse`、写；提交后发布草稿帧）。运行器转交
     `databaseSessionFor(db).transaction`；会话 `holdRound`（`:32`）、`round`（`:33-36`，复用 RFC-683 的 28 列 `ClarifySealRound`）、`writeDraft(round, input)`。`writeDraft` 调
     `createClarifyAnswerWritePort(db).saveDraft(tx, round, input)`——`:58-145` 逐字留在写入协议里（连同时钟与 RFC-633 提示；同 RFC-683 的 `writeSeal`、RFC-688 的 `reconcileRoundEntriesTx`）。
     不拆成一条语句一个成员：RFC-633 守卫要求每个写的外层函数发提示（拆开要么无法登记、要么多发 `changed`），唯一插入扫描会多出会话工厂，RFC-662 会多一处 `clarify-question-set-changed`。
     入口：新 `infrastructure/clarify/clarifyDraftEntry.ts`；只有草稿保存那一处改为延迟载入这个入口，列表、详情与徽标照旧 `import('./clarifyRounds')`。
   - **第 4 项 追问存储的判定**：`read` 与 `append` 的判定进 application（`application/clarify/clarifyFollowupStore.ts`）。读者 4 个成员，根句柄与会话共用（同 RFC-689 的
     `resolveEntryShardKeys`）：`round`（`:39-45`）、`taskDefinitions`（`:47-54`，保留 HEAD 的 `.then`——它是 HEAD 的写法）、`sealedQuestionIds`（`:81-84`）、`answerProjection`（`:102`，整段
     投影交回）；会话加 `lockRound`（`:117`）与 `appendQuestions`（`:146`，写入协议）；运行器转交 `:116`；依赖含草稿事件发布器。保留 `createClarifyFollowupStore(db, tep, events)` 返回
     `{ read, append }`（约 9 个测试、`createClarifyFollowupOperations` 与 `ClarifyFollowupActivity` 都不改）。归属：判定是 S15 的；S20 只管 `clarifyFollowupActivity.ts` 的模块级活动状态，
     两者不冲突（RFC-683 design.md:117 的余项由本批了结其判定部分）。
   - **第 5 项 工作组反问许可**：规则 `isWorkgroupClarifyAskAllowed(reads, input)` 逐字进 `application/clarify/workgroupClarify.ts`（`:50-67`）——**照旧取 task-execution 公开的 `WORKGROUP_TURN_LEADER_NODE_ID`**（`@/modules/task-execution/public/commands`；HEAD 的门是它唯一的消费者，改用同文件里 shared 的别名会让 `unconsumed-public-symbols-task-execution` 0 → 1、rfc376 推送即红；设计门 SF1，守卫钉住），输入与门的类型 `WorkgroupClarifyAskInput` / `WorkgroupClarifyAskGate` 进 `application/ports/clarifyRounds.ts`（P0 夹具 `rfc359-p0-mutations.ts:24` 改取那里），已问次数复用 `countClarifyAsks` 与
     `selfRoundAskers`（同表、同列、同谓词，只有 JS 别名 `shard` / `shardKey` 不同；设计门实测两者的 SQL 相同）；指令读加一个照 HEAD `persistence.get(...)` 的成员 `ClarifyRoundReads.askGateDirective`（RFC-684 守卫的 `READ_MEMBERS` 随之加一项，设计门 SF2a）。**外层不与
     `isTaskClarifySuppressed` 合并**：许可先多读 `dispatchContexts`、成员与预算取自配置、吞掉所有错误返回 false、有 `nodeId === undefined` 分支、分片取 `?? null`；门取自轮次快照、错误外抛——
     输入合同不同，合并要改其中一边的调用路径（黄金会看到 `get` 与 `getRow` 的差别）与 RFC-684 守卫的 `permitFindings`。保留 `createWorkgroupClarifyAskGate(db, tep)` 作绑定工厂（P0-12 的
     模拟目标不变）。
3. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；无 `ORDER BY` 的读（扫门的开轮读、取消的 `RETURNING`、追问的轮次读）输出次序原样；
   - 锁：落定事务在决定路径上先锁任务根、再锁轮次（`sealRound.ts` 不改）；每次 `beginTx`（种子与决定）在日志里再锁一次任务（`humanGateOperationJournal.ts:392`）；草稿的 `holdAggregateRoot`
     （PostgreSQL `FOR KEY SHARE`）、按问题的咨询锁与条件的排序咨询锁原样；追问的 `lockClarifyRound` 原样；
   - 时钟与 id：决定的 `ulid()`（根读之后、落定之前）与种子的 `ulid(input.now)`（`now` 是落定的 `ts`），无 `Date.now`；扫门 `input.now ?? Date.now()` 在事务之前，扫门的计数器照 HEAD 在运行器回调之外声明（SQLite 写争用重放时计数与事件的 `nodeChanges` 会翻倍——HEAD 的缺陷，本批原样保留，随后单独修，见 §3；设计门观察 O1）；草稿的 `Date.now()` 在
     咨询锁之后（写入协议里）；追问的发布 `occurredAt: Date.now()` 在提交之后；
   - 错误构造点原样：决定 4、草稿 4（另 `JSON.parse` 的 500）、追问 9、扫门与许可 0；RFC-662 按码计；
   - RFC-633：决定不发提示（已提交事件携带）；扫门的轮次转移经写入协议发 `transition` 提示、取消门运行发任务事实提示；草稿与追加问题经写入协议发提示——都留在写入协议与参与者里，
     不加不减；
   - 已提交事件与发布：决定事件（`eventGroupOrdinal` 1、`correlationRef` `human-gate-node-run:<origin>`）在落定事务里追加，由自动派发的 `finally` 发布；扫门提交后总发布；草稿与追问提交后经
     发布器发帧（追问的幂等返回也发）；
   - 行类型：application 不取 `PersistenceTables`；不加模块级状态（RFC-673）。
4. **文件布局**（设计门定稿）：

   | 文件                                                                                 | 内容                                                           |
   | ------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
   | `domain/clarifyDecision.ts`（新）                                                    | 决定载荷（逐字）                                               |
   | `application/clarify/clarifyDecision.ts`（新）                                       | 重放、准备、决定参与者的回调体、遗留种子                       |
   | `application/clarify/clarifyDraft.ts`（新）                                          | 草稿保存                                                       |
   | `application/clarify/clarifyFollowupStore.ts`（新）                                  | 追问的读与追加的判定                                           |
   | `application/humanGateTerminalSweep.ts`（新）                                        | 终态扫门                                                       |
   | `application/clarify/workgroupClarify.ts`                                            | 加工作组反问许可的规则                                         |
   | `application/ports/`                                                                 | 决定、草稿、追问的端口；扫门端口扩展                           |
   | `infrastructure/clarify/clarifyDecisionStore.ts`（新）                               | 决定的读端口、会话与依赖的实现                                 |
   | `infrastructure/clarify/draftStore.ts`、`clarifyDraftEntry.ts`（新）                 | 草稿的会话、运行器与入口                                       |
   | `infrastructure/clarifyDecision.ts`                                                  | 删除                                                           |
   | `clarifyRounds.ts`                                                                   | 去掉 `saveClarifyDraft` 与它的两个类型                         |
   | `clarifyAnswerWrite.ts`                                                              | `saveDraft` 改为在调用方的事务上从咨询锁起写（`:58-145` 逐字） |
   | `humanGateTerminalSweep.ts`、`clarifyFollowupStore.ts`、`workgroupClarifyAskGate.ts` | 只留读端口 / 会话 / 运行器的实现与绑定工厂                     |

## 1. 盘点（调研于 HEAD `ced721404`；设计门在叠加 RFC-687 之后复核行号）

- 第 1 项：入口 `POST /api/clarify/:nodeRunId/answers`（非延后，`inbound/http/clarifyRoutes.ts:268-406`）与 MCP `answer_clarify`（`gateTools.ts:242-317`）→ `commandEntries.ts:158-164` →
  `clarifyDecisionCommand.ts:38-80`（一处延迟 import 入口 `clarify/clarifyDecisionEntry.ts`）→ `application/clarify/autoDispatch.ts:592-691`（`:613` 重放、`:639` 准备）→ 作答落定
  `sealRound.ts:162` 的事务里 `session.acceptDecision`（`:424-433`）→ `sealStore.ts:149-151` 的 `participant?.acceptTx`。4 个 `ConflictError`：`:208`、`:282`、`:300`、`:314`。
- 第 2 项：`task.lifecycle-transitioned.v1`（done / canceled）→ 消费者 `task-terminal-gate-close`（`task-execution/application/taskLifecycleConsumers.ts:78-91`）→
  `bootstrap/daemonSession.ts:449-451`；命令在 `:425` 造，不给 `now`。一笔事务 `:29`，提交后发布 `:93`。
- 第 3 项：`PUT /api/clarify/:nodeRunId/draft`（`clarifyRoutes.ts:412-447`）与 MCP `save_clarify_draft`（`gateTools.ts:510-546`）→ `composition/collaborationRouteOperations.ts:105-121` →
  `infrastructure/collaborationRouteOperations.ts:211-214`（延迟 import `./clarifyRounds`，与列表、详情、徽标共用）→ `saveClarifyDraft`（`:531-548`）→ `clarifyAnswerWrite.ts` `saveDraft`
  （`:29-147`，自己的事务 `:30`）。拒绝 `:38`、`:43`、`:49`、`:54`；比较并交换失败 `clarify-question-set-changed`。
- 第 4 项：`POST /api/clarify/:nodeRunId/followup`（`clarifyRoutes.ts:122-161`）→ `application/clarifyFollowup.ts`（`prepare` `:73` 读、`generate` `:195` 追加）；详情读 `followup.status`。
  9 个错误构造点。
- 第 5 项：工作组引擎 `engine/task/workgroup/workgroupTurns.ts:432-455` → `workgroupTurnsPersistence.ts:536-537` → `clarifyAskGate.allowed`；装配 `bootstrap/daemonModules/taskExecution.ts:442`。
- 测试：第 1 项 3 个文件取 `prepareClarifyDecision`，锁 `rfc341:198`、`rfc349-null-ordering-parity:52-54`（证明键改到新存储）、`rfc294-architecture-preflight:452`（排序清单）、RFC-683 守卫
  `:619-634`；第 2 项 6 个导入者与 `rfc202-source-locks:110-111`、`rfc328TaskExecutionLedger.ts:205,449`；第 3 项 3 个导入者、3 个直接调用写入协议的测试、`rfc395-clarify-answer-boundary:101,118`、
  `rfc341:159-166`、SHA 锁夹具、P0 的 `collaborationDraft`；第 4 项 6 个导入者；第 5 项经 `public/participants` 的导入者与 P0-12 的模拟目标。
- CI 今天走不到（设计门在 128 个既有澄清行为文件上逐个变异实测订正）：决定的过时 409（只能经 HEAD 签名的助手走到，黄金 D09）、事务内重放的分支、遗留清单的哈希重放、追问幂等返回时的发布、
  `canAppend` 对 done / canceled 任务；草稿的歧义、别的运行的轮次、坏的问题 JSON、比较并交换冲突；扫门里转移返回 false 时计数照加（已核实，黄金 S04）。门修订号已 ≥ 1 的非种子路径**有**覆盖
  （生产开的轮次都 ≥ 1，6 个既有套件走它；只有 RFC-683 的黄金播种没有门操作的轮次）；追问的 `task-not-found`（`:61`）经公开入口到不了（`clarify_rounds` 对任务的外键级联删除），“模式先于任务”
  只能由守卫钉（变异 M13）。

## 2. 测试策略

- **新守卫** `tests/rfc693-clarify-remainder-application-boundary.test.ts`：落位（`clarifyDecision.ts` 不在、无转出，迁走与新立的名字各只声明一次）；分层；语句只在读端口、会话、存储与写入协议；**每个会话与依赖工厂绑定的句柄**（`session: (tx) => createClarifyDecisionSession(tx, …)`、`dependencies.session(sealed.tx)`、草稿的持轮次与读轮次、追问的事务内重读——SQLite 上根句柄与事务同一连接、澄清的黄金不在推送的 PostgreSQL 清单里，挪到根句柄在推送上只有守卫看得见；设计门 SF3）；许可规则取 task-execution 的领导节点 id；
  决定参与者经依赖成员开会话、回调内联；运行器一处转交；草稿入口的单一延迟 import；时钟与 id 的位置；按函数的错误构造点；RFC-633 的提示只在写入协议与参与者；绑定工厂的签名；负对照；语料下限与
  guard-manifest 一行。
- **入库黄金** `tests/rfc693-clarify-remainder-goldens.test.ts`（HEAD 录、候选重放），复用 RFC-683 / 684 的记录面（语句流、参与者工厂及其句柄与位置、时钟与 id、发布及其句柄、RFC-633 汇、事件身份、
  行差、结果与日志）：
  - 决定（经 `createClarifyDecisionCommand(...).submit`）：门修订号已 ≥ 1 的非种子路径、同一门上的第二次决定、遗留清单的重放、无显式键的重放、跳过他人的已提交决定、派生键下播种的
    `preparing` 行 → 落定事务里 409 回滚、显式键绑着未提交的行、带回执的重放（固定 id，RFC-688 的教训）；
  - 扫门：混合的自身 / 交叉 / 评审停门、已取消的运行、无可扫（发布 `[]`）、给与不给 `now`、done 与 canceled、第二次扫门的幂等；
  - 草稿（经路由操作）：首存、更新、第二个问题的序号分配、带答复的跳过；每个拒绝，含歧义与坏 JSON；
  - 追问：每个读拒绝（模式先于任务）、空类目在第 0 与第 1 轮、`canAppend` 的各个 false、每个追加拒绝与仍会发布的幂等返回；场景之间重置模块级活动注册表；
  - 许可：无人类成员、预算 0、默认预算、节点级与分片级的 stop、预算之下与恰到、主持、消息分片、批分片、空分片。
  - 按 RFC-681～689 的规矩：驱动层的时钟读不计；PostgreSQL 每个场景前关 autovacuum；无 `ORDER BY` 的读与 `RETURNING` 按多重集合或一场景一个世界；单调 ULID；墙钟遮蔽按 `\b`；日志级别钉死；
    录完跑 prettier；一次性钩子在每次录制开始时清（RFC-689 实现门）。
- **原样重放**：RFC-683 的黄金（13 个场景，尤其 D01～D08）、RFC-684 的 S09 与撤销、RFC-689 的黄金。
- **行为套件**（两个引擎）：决定、扫门、草稿、追问、许可各自的套件（调研 §3 列全），时序敏感的不以重跑掩盖。
- **随改的锁**：§1 所列（`rfc341` 那一行在 RFC-687 之后是 `:201`；`rfc395-clarify-answer-boundary:101` 改为断言持轮次在 `draftStore.ts`，`:118` 不变；设计门细项 N7），另有设计门 SF2 补的：RFC-684 守卫的 `READ_MEMBERS`、RFC-689 守卫的 `journalOf`（新存储用 `decisionJournalOf`）、P0 夹具的类型 import、`fixtures/rfc395-direct-write-ledger.json`（新黄金助手直接写行）；直接调写入协议的三个测试（rfc616、rfc395-clarify-target-concurrency、rfc633）改经 `writeClarifyDraft(db, input)` 助手或用例，`rfc633-collaboration-fact-changes` 直接取用例与存储（经助手会把它从内存池推到应用池）；RFC-624 新规则（旧路径 `infrastructure/clarifyDecision` 与 `clarifyRounds` / `workgroupClarifyAskGate` 的禁取名字）；RFC-653 下限按叠加实测（预计 +3 作用域 / +9 入口声明 /
  +3 转交）；guard-manifest；池文件重生成；SHA 锁夹具（`clarifyAnswerWrite.ts` 与新的草稿运行器、用例作为依赖）；P0 清单。

## 3. 偏离与余项

- 无偏离。
- 余项：扫门的计数器在回调外，SQLite 写争用重放时 `sealedSelfRounds` / `abandonedCrossRounds` 翻倍、已提交的 `task.node-statuses-transitioned.v1` 的 `nodeChanges` 把澄清运行列两次（PostgreSQL 不受影响）——HEAD 的缺陷（设计门观察 O1），本批原样保留（黄金 S05 记着），RFC-693 提交之后单独修复——已由 `3667c39b` 修复（2026-12-11：清扫的计数在回调里建；全仓同形的 10 处一并改掉，RFC-653 的事务门加 `outerAccumulations` 账本，S05 修复后重录；见 `design/RFC-653-transaction-effect-gate/design.md` §9）；工作组许可与 `isTaskClarifySuppressed` 的外层合并（输入合同不同，另行处理）；追问的模块级活动状态（S20）；`clarify/queue.ts`（RFC-683 / 684 裁定留在 infrastructure，评审的对应物
  RFC-686 已迁——是否同样迁移留给 2026-12-23 的对账）。

## 4. RFC-294 演进

S15 第十一批：collaboration 的澄清余部进 application；collaboration 的提问与澄清在 infrastructure 只剩端口实现、写入协议、读投影与入口。

## 5. 设计门（2026-12-11；派生只读 subagent，只审功能；在 RFC-687 的候选 `fccd590` 上按整批模拟）

- **结论**：通过，无阻断项；3 条应改与 7 条细项已并入 §0–§3（模拟补丁 55 个文件：新增 12、修改 42、重命名 1；在发布的 RFC-687〔`1ac7db6`，即 `6f65373a`〕上同样干净合入，tsgo、eslint、prettier 无问题）。
  - SF1 许可规则必须照旧取 task-execution 公开的领导节点 id（否则 `unconsumed-public-symbols-task-execution` 0 → 1，rfc376 推送即红；模拟第一版就撞上）；
  - SF2 锁清单不全：RFC-684 守卫的 `READ_MEMBERS`、RFC-689 守卫的 `journalOf`、P0 夹具的类型 import、直接写行账本、池文件与 `rfc633` 测试的取法、直接调写入协议的三个测试；
  - SF3 守卫要钉每个会话与依赖工厂绑定的句柄：变异 M01（决定会话开在根句柄上）在 40 个推送文件上全绿，PostgreSQL 上每个快捷决定都等在自己的落定事务之后直到连接空闲超时（RFC-683 黄金的 D01、
    D02、D03、D05、D06、C01 红）；M02、M11、M34、M39 同类，推送上只有守卫（或守卫加 SHA 锁）抓，夜间 PostgreSQL 黄金都抓；
  - 细项：扫门的取消在参与者上调（N1）；决定载荷进既有的 domain 文件（N2）；测试助手已存在（N3）；proposal 的“7 个拒绝”订正（N4）；“CI 今天走不到”订正（N5）；两个经公开入口到不了的拒绝
    （N6：追问的 `task-not-found`、过时 409）；行号（N7）。
  - 观察：O1 扫门计数器在回调外的 HEAD 缺陷（§3 余项）；O2 RFC-359 的 P0 运行器在本机能跑——Claude Code 的 shell 带 `CLAUDECODE=1`，bun 因此不打印通过行；以
    `env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT` 跑，SQLite 的 20 个阶段在候选上全过（`docs/dev-gotchas.md` 说本机跑不了的那一条待订正）。
- **对拍**：本批黄金 25 个场景、每个引擎 71 次调用，HEAD 与候选各 51 / 51；完整记录（调用、完整记录、RFC-633 汇的投递）25 × 2 × 3 部分 0 差异；REST 每个引擎 9 次调用相同；真实 `/api/mcp` 的
  `tools/call` 每个引擎 8 次（`save_clarify_draft` 连同拒绝与不在等待，`answer_clarify` 与它无键的重放）相同；RFC-681～689 与 687 的黄金在候选上两个引擎 449 / 0；澄清行为选集 130 个文件两个引擎
  2,429 / 0（HEAD 129 个文件 2,410 / 1——那一败是模拟的临时文件撞了 rfc629 的池检查）；黄金的确定性 SQLite 10 / 10、两个引擎 `autovacuum_naptime=1s` 下 4 / 4。记录总数：SQLite 1,239 条语句、
  PostgreSQL 1,603 条（根 285、事务 1,283、5 个多重集合铸造窗口里 35 条）；BEGIN / COMMIT / ROLLBACK 53 / 34 / 19 与 45 / 31 / 14；已提交事件身份各 20；发布各 23；RFC-633 提示 / 汇 32 / 25 与
  29 / 26。
- **门的计数（HEAD → 候选）**：RFC-653 615 / 204 / 81 / 25 / 0 → 618 / 213 / 84 / 25 / 0（正好 +3 / +9 / +3，下限随之收紧）；RFC-673 235 不变；RFC-662 2,472 不变（触及文件里的 22 个构造点
  是同一个多重集合）；rfc376 的 `counts.json` 全部相同（后端生产文件 3,699 → 3,707）；`architecture-report --gates` 除 SHA 与时间外一致；模块分层、`backend-value-scc`、application 直接副作用
  0；RFC-624 规则 50 → 51；guard-manifest 486 → 487（7 行的行数随之同步）；池文件只读池 814 → 815；depcheck 5,024 → 5,032 个模块 0 违例；`lint:promises`、tsgo、eslint、prettier 无问题；
  启动静态闭包 +3（实现门以设计门那份 `closure.ts` 的默认入口〔`daemonStart` + `deployment`〕复测：严格 2,634 → 2,637、保守 2,652 → 2,655；此处原记的 2,998 → 3,001 / 3,016 → 3,019 复现不出，差值与文件清单一致）（得决定与追问的用例、扫门的用例与决定存储，失旧文件；草稿的模块延迟载入、不进闭包）。RFC-359 P0 运行器的 SQLite 半边 20 个阶段全过。
- **后端全量**（SQLite、`--isolate --randomize`、三路、提交后的副本）：3,329 个文件、28,638 过 / 138 跳 / 1 败——`rfc321`（副本的合成历史里没有账本记的 SHA，HEAD 副本同样失败），不归本批；没有重跑。
- **变异**（46 个）：0 个只在夜间被抓、0 个漏；只有新黄金抓的 6 个（M14、M23、M24、M25b、M32、M43——今天 128 个澄清行为文件都不抓的分支）；只有守卫抓的：M01、M02、M11、M34、M39
  （句柄类，夜间 PostgreSQL 黄金也抓）、M13（不可观测）、M16（等价）、M20、M21（延迟 import 形状）。
- **模拟相对设计的偏离**（已并入上文）：名字照 Q1 定；许可的类型进 application 端口、RFC-624 规则禁取基础设施文件里的旧名；保留 task-execution 的领导节点 id；日志助手名 `decisionJournalOf`；扫门的取消在
  参与者上；载荷进既有的 domain 文件；守卫多钉工厂句柄；SHA 锁夹具把 `clarifyDraft.ts` 与 `draftStore.ts` 记为草稿插入点的依赖；黄金加 SQLite 写争用重放（D10、S05、W04、F04）、注入的比较并交换冲突（W03）
  与 F05。

## 6. 集中验证（2026-12-11；提交后的副本：origin/main 的代码〔`3376c3d8c`，含 RFC-682 黄金的修复〕加候选 `b996f38`，56 个路径）

- **候选**：设计门补丁 3-way 合到发布的 RFC-687 上，无冲突；池文件同步（只读池 815）；guard-manifest 487 行、受影响守卫的行数一致；tsgo 无问题。
- **静态**：tsgo、eslint `--max-warnings 0`（50 个后端 TS 文件）、prettier、`lint:promises` 无问题；depcheck 5,032 个模块 0 违例；`architecture:report --gates` 退出 0（模块分层、
  `backend-value-scc`、`context-value-sccs`、application 直接副作用、`export *`、legacy、`unconsumed-public-symbols-task-execution` 都是 0，不可达生产文件 4）。
- **后端全量**（SQLite、`--isolate --randomize`、三路并行，各自的 home 与临时目录）：3,329 个文件、28,778 个用例，28,639 过 / 138 跳 / 1 败——`rfc321` 是副本没有 git 历史；真实 home 下无遗留。
- **PostgreSQL**（`r681-pg`，17.12，两个引擎）：设计门的澄清行为选集 130 个文件（含 HTTP 与 MCP、RFC-681～689 与 687 的黄金、新守卫与新黄金），2,431 个用例全过（1,034 秒）。
- **黄金重复**：SQLite 20 / 20（每次 26 个用例）；两个引擎、`autovacuum_naptime=1s` 下 8 / 8（每次 51 个用例）。
- **RFC-359 P0 变异**（SQLite 半边，在候选的副本上、`env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT`）：16 个阶段（前后两次全绿与 14 个变异）全部有效，`status: passed`、源文件前后哈希一致；
  PostgreSQL 半边以 CI 那一格为准。

## 7. 实现门（2026-12-11；派生只读 subagent，只审功能；候选 `b996f38`，行为的 HEAD 是 `d6ec3bb`〔澄清代码与 `fccd590` 相同〕）

- **结论**：通过；无阻断、无应改，3 条细项，补丁修了其中两条（候选 `7d14615`）：
  - 细项 1：`application/ports/clarifyRounds.ts` 里 “What the workgroup clarify use cases … take.” 那段注释被新的 `WorkgroupClarifyAskInput` 顶到了它头上，`WorkgroupClarifyDependencies`
    丢了描述——移回原处；
  - 细项 2：黄金助手在每次录制开始时探 `clarifyFollowupActivity.current('missing-origin')`，那个键没有任何场景登记过，头注释“每个场景开始时登记表为空”从未被验证——改为 F03（唯一生成的场景）收尾时
    断言它的运行没有留在登记表里；
  - 细项 3：§5 的启动静态闭包绝对数复现不出（已订正，差值 +3 与文件清单一致）。
  - 观察（不是发现）：几处参数对象现在在参与者工厂调用之前求值（HEAD 相反，例如 `acceptGateDecision` 的参数里的 `humanGateNodeProjectionFence(sourceRows)`，还有 `transitionRound`、
    `appendNodeStatusEvent`、`beginOperation`）；这些参数都是纯的、工厂不发语句，日志按成员调用各造一个（类无状态）——记录上无差异。O1 的翻倍在 HEAD 与候选上完全一致（SQLite 4 / 2 /
    `[cl, cc, cl, cc, review-gate]`，PostgreSQL 2 / 1 / `[cl, cc, review-gate]`），照设计保留、随后单独修。
- **对拍**（两个引擎）：黄金在 HEAD（加 HEAD 签名的 `prepareClarifyDecision` 转出）与候选上各 51 / 0；完整记录 25 个场景 × 2 个引擎 × {常态、每个场景前预热澄清历史索引}，HEAD 对候选 100 份 0 差异；
  每个场景在同一库上不复位各跑两次 42 份 0 差异（8 个固定 id 的场景与自己撞，是探针的假象）。每个引擎 71 次调用：SQLite 1,239 条语句、BEGIN / COMMIT / ROLLBACK 53 / 34 / 19、旁路事件 598；
  PostgreSQL 1,603 条（根 285、事务 1,283、5 个铸造窗口里 35 条）、45 / 31 / 14、560；已提交身份各 20、发布各 23、RFC-633 提示 / 汇 32 / 25 与 29 / 26、错误结果 22 与 21——与 §5 完全一致。
  REST 每个引擎 19 次调用（草稿的首存 / 更新 / 另一题 / 跳过旁的答案、未知题、别的源的轮次、未知轮次、歧义 409、坏的题目 JSON 500、非法体 422；追问；详情；带键的答案、带键重放、同键冲突 409、
  无键重放、另一轮的新决定；决定后存草稿 409；之后的详情）连同归一后的语句清单相同；真实 `/api/mcp` `tools/call` 每个引擎 8 次相同。
- **门的计数**（提交后的副本）：`architecture:report --gates` 退出 0，59 个计数全同（除 SHA 与时间）；模块分层、`unconsumed-public-symbols-task-execution`、`backend-value-scc`、application 直接副作用 0；
  不可达 4；后端生产文件 3,699 → 3,707；RFC-653 615 / 204 / 81 / 25 / 0 → 618 / 213 / 84 / 25 / 0（等于下限）；RFC-673 235；RFC-662 2,472（触及文件里的 22 个构造点是同一个多重集合）；RFC-624
  50 → 51；guard-manifest 486 → 487；池文件同步（只读 / 内存 / 应用 815 / 387 / 1,342）；depcheck 5,024 → 5,032 个模块 0 违例；tsgo、`lint:promises`、eslint（51 个文件）、prettier（55 个文件）
  无问题。迁走的函数体除会话与端口的替换外逐 token 与 HEAD 相同（草稿从问题锁起的写入 701 个 token 相等）。
- **草稿的延迟 import**：`collaborationRouteOperations.ts:50` 一处（`:215-218` 用），入口同步，用例的第一个 await 就是运行器——事务在同一轮开始；列表、详情与角标仍取 `import('./clarifyRounds')`。
  PostgreSQL 上从调用到第一条语句的微任务轮数：草稿 13 / 13、扫门 4 / 4（HEAD / 候选；SQLite 的写原语在后一个宏任务开始，两边一样）。草稿的三个模块与 `clarifyRounds.ts` 两边都不在启动闭包里。
  RFC-633：没有新的 `collaborationFactsChangedAfterCommit`、没有丢失的提示。
- **变异**（62 个，在最终候选上）：61 个在推送上被抓；N11（去掉重放的执行者检查）是等价变异——请求哈希已含 `actorUserId`；0 个只在夜间被抓。句柄与锁类的 M01 / M02 / M11 / M34 / M39 与新增的
  N03（追问锁节点运行而不是轮次）、N17（草稿的持有变成咨询锁）在推送上由守卫（草稿另有 SHA 锁）抓，夜间 PostgreSQL 黄金也抓；M14、M23、M24、M25b、M32、M43、N05（扫门的操作引用）只由黄金抓
  （去掉 RFC-693 测试的 135 个澄清核心文件在这些变异下 1,914 个用例全过）；M13（不可观测）、M16（等价）、M20 / M21（只有时序）只由守卫抓。
- **确定性**：PostgreSQL 上 9 个独立进程、不同种子都过；夜间模式在 CI 规划器的 `isolated-pg-1` 单元里排在 686、684、688、681 的黄金之后、同进程同槽位库也过；同一句柄上每个场景录两次、
  之间恢复快照，50 个全过且两次都等于夹具；每个场景前预热 `initializeClarifyHistory` 无变化（追问投影只读活表）；`LOG_LEVEL=debug` 与 `=error` 各 51 / 0。残余风险（都低）：时钟与 id 的
  归属看第 4 个栈帧；`Date.now` 与 5 个 `mock.module` 是文件级、不恢复（分析器因 `mock.module` 与 `configureLogger` 把这个文件排除在所有池外）；PostgreSQL 上无序的读靠只插入的世界与关掉的
  autovacuum。
- **共享测试设施**：推送（核心层、只 SQLite）守卫在 `shared-readonly`、`rfc633-collaboration-fact-changes` 在 `shared-sqlite-inmemory`、黄金在 `isolated-1`；夜间（全层、PostgreSQL）分别是
  `shared-readonly`、`shared-pg-inmemory`、`isolated-pg-1`——都是分析器预期的池。
- **测试运行**：推送模式 137 个文件 1,957 / 0；夜间模式 139 个文件 2,880 / 0（含 RFC-681～689 与 693 的黄金与澄清行为套件，两个引擎）；只读池 815 个文件加 10 个额外导入者 7,581 / 0；RFC-359 P0
  运行器 SQLite 与 PostgreSQL 32 个阶段全过、源文件不变。
- **补丁复验**（本会话，`7d14615`）：tsgo、eslint、prettier 无问题；两个引擎上 RFC-693 的黄金与守卫、RFC-684 的守卫 77 / 0。
