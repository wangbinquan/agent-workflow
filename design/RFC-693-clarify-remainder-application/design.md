# RFC-693 设计：澄清余部的用例归位 application

落点：collaboration 的 `application/clarify/`、`application/humanGateTerminalSweep.ts`（用例）、`application/ports/`（读端口、会话、运行器与依赖）、`domain/`（决定载荷）、
`infrastructure/clarify/`（读端口、会话、存储与写入协议的实现、入口）。RFC-294 S15 第十一批（2026-12-11 补入清单）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **范围**：五项一个 RFC（迁约 650 行；RFC-689 一批迁了 2.5k 行）：五项共用 `rfc395-a4`、`rfc372`、`rfc490`、`rfc395-clarify-target-concurrency` 等测试与
   `rfc395-clarify-answer-boundary`、各账本，一批改一次。若设计门对第 1 项（决定参与者怎样在作答落定的事务上开会话）有异议，把第 1 项拆出另立，不拖住其余四项。
   - 测试取 HEAD 签名的新助手 `tests/helpers/clarifyUseCases.ts`（以生产工厂构造，RFC-683 / 688 的做法）。
   - 叠在 RFC-687 上（共改 `rfc341` 同一数组、`rfc616` 相邻行、`rfc633`、RFC-684 守卫与共有计数）；叠加后每个共有计数重新实测（`docs/dev-gotchas.md`：3-way 合并会吞掉一次）。
2. **形状**（调研逐笔核对，设计门按整批模拟定稿）：
   - **第 1 项 快捷决定的准备**（`clarifyDecision.ts` 删除）：重放、准备与 `acceptTx` 的回调体、遗留种子进 `application/clarify/clarifyDecision.ts`，纯的 `clarifyDecisionPayload` 进
     `domain/clarifyDecision.ts`。
     - 读（根句柄）：`decisionOperations(taskId, gateRef)`（`:151-163`，`ORDER BY created_at DESC`、无 `LIMIT`）、`latestGateRevisions(gateRef)`（`:234-248`）；重放的行带 `idempotencyKey`，
       用结构化类型。
     - 会话（作答落定的事务 `sealed.tx` 上，8 个成员，RFC-689 的命名；日志成员入参带 `{ taskLock, historyRestrictions }`）：`latestGateRevision`、`beginOperation`、
       `markOperationPrepared`、`commitOperation`、`completeOperation`（种子与决定共用）、`humanGateProjection`、`acceptGateDecision`、`appendDecisionEvent`；参与者工厂在成员里、HEAD 的位置
       上调（RFC-683 的黄金记着每次工厂调用的句柄与语句序号）。
     - **会话怎样打开**：`ClarifySealDecisionParticipantInTx` 不变；决定参与者经依赖成员 `session(tx)` 在落定事务上开会话（先例：task-execution `application/ports/taskDeletionCollaboration.ts:17`、
       `humanGateOpenFactory.ts` 的 `inTransaction(tx, …)`）。另一案（把成员加到落定会话）要改 `sealRound.ts` / `sealStore.ts`，连带
       `fixtures/rfc395-serialized-insert-source-locks.json` 的 SHA、RFC-683 守卫的 `SEAL_SESSION_CALLS` 与 `participant?.acceptTx(` 计数、`rfc395-clarify-answer-boundary:95`——不取。
     - 依赖：`ClarifyAutoDispatchDependencies` 的两个成员合为 `decision: ClarifyDecisionDependencies`，实现在新文件 `infrastructure/clarify/clarifyDecisionStore.ts`（RFC-683 的
       `AUTO_READ_CALLS` 不动）；两次 `ulid` 不能落进 `autoDispatch.ts` 或 `autoDispatchStore.ts`（RFC-683 守卫要求两者为 0）。
   - **第 2 项 终态扫门**：用例 `application/humanGateTerminalSweep.ts`（扩既有端口 `application/ports/humanGateTerminalSweep.ts`）。运行器一个成员内联转交
     `databaseSessionFor(db).transaction`；会话：`openRounds`（`:30-41`，无 `ORDER BY`）、`humanGate()`（在读之后、HEAD 的位置造参与者，同 RFC-689 的 `nodeRunMint()`）、`transitionRound`、
     `cancelClarifyRun`、`cancelTaskGateRuns`、`appendNodeStatusEvent`；依赖 `publishAfterCommit`（提交后总发布，空时 `[]`）。保留 `createHumanGateTerminalSweepCommand(db, tep)` 作绑定工厂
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
   - **第 5 项 工作组反问许可**：规则 `isWorkgroupClarifyAskAllowed(reads, input)` 逐字进 `application/clarify/workgroupClarify.ts`（`:50-67`），已问次数复用 `countClarifyAsks` 与
     `selfRoundAskers`（同表、同列、同谓词，只有 JS 别名 `shard` / `shardKey` 不同；设计门实测两者的 SQL 相同）；指令读加一个照 HEAD `persistence.get(...)` 的成员。**外层不与
     `isTaskClarifySuppressed` 合并**：许可先多读 `dispatchContexts`、成员与预算取自配置、吞掉所有错误返回 false、有 `nodeId === undefined` 分支、分片取 `?? null`；门取自轮次快照、错误外抛——
     输入合同不同，合并要改其中一边的调用路径（黄金会看到 `get` 与 `getRow` 的差别）与 RFC-684 守卫的 `permitFindings`。保留 `createWorkgroupClarifyAskGate(db, tep)` 作绑定工厂（P0-12 的
     模拟目标不变）。
3. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；无 `ORDER BY` 的读（扫门的开轮读、取消的 `RETURNING`、追问的轮次读）输出次序原样；
   - 锁：落定事务在决定路径上先锁任务根、再锁轮次（`sealRound.ts` 不改）；每次 `beginTx`（种子与决定）在日志里再锁一次任务（`humanGateOperationJournal.ts:392`）；草稿的 `holdAggregateRoot`
     （PostgreSQL `FOR KEY SHARE`）、按问题的咨询锁与条件的排序咨询锁原样；追问的 `lockClarifyRound` 原样；
   - 时钟与 id：决定的 `ulid()`（根读之后、落定之前）与种子的 `ulid(input.now)`（`now` 是落定的 `ts`），无 `Date.now`；扫门 `input.now ?? Date.now()` 在事务之前；草稿的 `Date.now()` 在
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
- CI 今天走不到：决定的过时 409、`beginTx` 重放（带 / 不带回执）、遗留清单的哈希重放、门修订号已 ≥ 1 的非种子路径（黄金都走种子）、同一门上的第二次决定；草稿的歧义、别的运行的轮次、
  坏的问题 JSON、比较并交换冲突；扫门里转移返回 false 时计数照加（未核实）。

## 2. 测试策略

- **新守卫** `tests/rfc693-clarify-remainder-application-boundary.test.ts`：落位（`clarifyDecision.ts` 不在、无转出，迁走与新立的名字各只声明一次）；分层；语句只在读端口、会话、存储与写入协议；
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
- **随改的锁**：§1 所列；RFC-624 新规则（旧路径 `infrastructure/clarifyDecision` 与 `clarifyRounds` / `workgroupClarifyAskGate` 的禁取名字）；RFC-653 下限按叠加实测（预计 +3 作用域 / +9 入口声明 /
  +3 转交）；guard-manifest；池文件重生成；SHA 锁夹具（`clarifyAnswerWrite.ts` 与新的草稿运行器、用例作为依赖）；P0 清单。

## 3. 偏离与余项

- 无偏离。
- 余项：工作组许可与 `isTaskClarifySuppressed` 的外层合并（输入合同不同，另行处理）；追问的模块级活动状态（S20）；`clarify/queue.ts`（RFC-683 / 684 裁定留在 infrastructure，评审的对应物
  RFC-686 已迁——是否同样迁移留给 2026-12-23 的对账）。

## 4. RFC-294 演进

S15 第十一批：collaboration 的澄清余部进 application；collaboration 的提问与澄清在 infrastructure 只剩端口实现、写入协议、读投影与入口。

## 5. 设计门（待做；排在 RFC-687 提交之后）
