# RFC-683 设计：澄清答复链的用例归位 application 与按操作读已提交事件归平台

落点：collaboration 的 `application/clarify/`（用例）、`application/ports/`（会话、读端口与依赖）、`domain/`（纯规则）、`infrastructure/clarify/`（会话与读端口实现）；平台的
`platform/events/committed/committedEventReads.ts`（按操作读已提交事件）。RFC-294 S15 第五批之一；S17 模块账本的最后一条。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **拆两批**：澄清五个文件约 3.5k 行、约 100 个测试与锁文件。本 RFC 收答复链（`seal.ts` → `autoDispatch.ts` → `rerunLedger.ts`，连同 `service.ts` 里落定用的
   `sealAnswersServerSide` 与自动派发用的 `resolveClarifyNodeFromTaskSnapshot`）与 S17 收口；RFC-684 收 `service.ts` 余下的开轮、交叉澄清短路与运行期机制，并把
   `collaborationWorkgroupClarify.ts`（自治撤销反问、抑制判定，整段用例在 infrastructure）补入 S15 清单。两批取这些路径的测试文件约 61 与 42 个、重叠 33 个：本 RFC 新增
   `tests/helpers/clarifyUseCases.ts`（以生产工厂构造、保持旧签名的包装），重叠的文件一次改取助手，RFC-684 只改助手与其余文件。`queue.ts` 是读投影与提示渲染，留在 infrastructure。
2. **形状**（调研逐笔核对）：
   - **落定**：一笔事务里先读后判再写，7 个错误都在回调里抛，事务之间调 task-execution 的参与者与决定参与者（`acceptTx`）——取 RFC-679 / 681 的**事务内会话**：运行器一个成员，
     内联转交 HEAD 的 `databaseSessionFor(db).transaction`；会话的成员各为 HEAD 的一次调用（锁任务、锁轮次、轮次读、任务上下文、条目状态、作答投影、写端口的落定、`completeClarifyRun`、
     条目对账、三个 `task_questions` 更新、停止指令、两个延后翻转事件、决定参与者的接受），读成员返回查询本身；跟进空闲判定经端口（S20 以后可换注册表实例）。回调体由 application 内联写。
     不取“一笔事务一个存储方法”：判定留在 infrastructure 违反 C10；改成返回码再在外面抛会把 ROLLBACK 变成 COMMIT（`rfc359-t2b` 要求过期的门修订号回滚整笔落定）。
   - **自动派发**：自己不开事务——取 RFC-675 的**读端口**（一成员一条 HEAD 语句，根句柄，读成员返回查询本身），外加既有端口：执行许可（`permits.getTaskWriteSem(...).run`，锁 A 的锚点
     原样可见）、问题写锁 B、工作区回滚（`NodeRunWorkspaceRollbackPort`）、问题派发（`dispatchTaskQuestions` / `dispatchDeferredTaskQuestions`）、决定日志（重放 / 准备）、记忆蒸馏入队、
     提交屏障、提交后发布。任务执行侧的读经既有参与者绑定。
   - 不取 RFC-486 的请求对象：落定的集合与转移依赖事务内读到的行。
3. **`committed_events`**（S17 最后一条）：平台的 `committedEventReads.ts` 加 `listCommittedEventPayloadsByOperation(db, { producer, family, operationRef, eventType })`，HEAD 的语句逐字搬
   （谓词同序，无 `ORDER BY`、无 `LIMIT`，根句柄）；表归属门对该文件已有许可（`GLOBAL_INFRASTRUCTURE`）。collaboration 的读端口加一个成员（如 `questionDispatchEventPayloads(operationId)`），
   infrastructure 实现以 HEAD 的字面量调平台函数；解码与合并仍在 application / domain、次序不变。账本：删条目；`INITIAL_DEBT = new Set<string>([])`、`OPEN_SUCCESSORS = []`；
   `rfc317` 的负对照改用合成键（空账本下取不到两个真实键）；空 JSON 数组推成 `never[]`，读它的守卫（`rfc317:188`、`rfc656`、`rfc677`、`rfc678`）补类型；`rfc680` 钉的开放后继改为 `[]`；
   RFC-294 design §14 的“跨 context 表访问 = 0”与 plan S17 标 Done。
4. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄）；落定一笔事务、回调内联在用例里、7 个错误都在回调里抛；`afterCommit` 是运行器返回后的第一个 await，然后发布；
   - 锁序：落定里任务锁（只在决定路径）→ 轮次锁（两者只有 PostgreSQL 分得出，由守卫的源码判据钉）；自回滚区写信号量 A 包问题写锁 B，B 里读已领取的问题 → 开着的账本判定 → 回滚，
     放开 B 后再派发；
   - 快捷决定通道 `finally` 里发布决定的事件引用（派发抛错也发）；提交屏障闭包的抛点与等待次序；收敛重建的两个派发序号（自身与提问者 2、设计者 4）；
   - 时钟与 id：落定取一次 `ts`，条目对账每行一次 `Date.now` 与 `ulid`，延后翻转的操作引用 `ulid(ts)`；决定准备的 `ulid()`；自动派发不直接取时钟（转交 `args.now`）；
   - 错误构造点原样（自动派发 14、落定 7、作答整理 2；RFC-662 按码计），不合并成助手；`tryDispatch` 吞掉的可恢复冲突集合不变；
   - 延迟 `import` 原样（`backend-value-scc` 上限 0；`rfc349-collaboration-route-operations` 断言）；`mergeDurableDispatchResult` 的 `localeCompare` 随迁、`NODE_RUN_ORDER_EXCEPTIONS`
     的键改指新文件；不加模块级状态（RFC-673）；
   - 行类型：application 不取 `PersistenceTables`——行改为结构化类型别名，infrastructure 加类型级检查（RFC-681 的做法），或把助手参数收窄成 `Pick<>`。
5. **文件布局**（设计门定稿）：

   | 文件                                                                | 内容                                                                                                   |
   | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
   | `domain/clarifyDispatchMerge.ts`（新）                              | `mergeDurableDispatchResult`（逐字）、条目与派发结果的结构化类型；`resolveClarifyNodeFromTaskSnapshot` |
   | `application/clarify/sealRound.ts`（新）                            | 落定与 `sealAnswersServerSide`                                                                         |
   | `application/clarify/autoDispatch.ts`（新）                         | 自动派发的四个入口                                                                                     |
   | `application/clarify/rerunLedger.ts`（新）                          | 重跑账本规则（等待 task-execution 的公共查询助手，因此在 application 而不在 domain）                   |
   | `application/ports/clarifySeal.ts`、`clarifyAutoDispatch.ts`（新）  | 会话、运行器、读端口、依赖；提交屏障端口可复用                                                         |
   | `infrastructure/clarify/sealStore.ts`、`autoDispatchStore.ts`（新） | 运行器与会话、读端口实现（语句逐字）、转交问题派发 / 决定日志 / 屏障 / 发布 / 平台读                   |
   | `platform/events/committed/committedEventReads.ts`                  | 加按操作读                                                                                             |
   | `infrastructure/clarify/{seal,autoDispatch,rerunLedger}.ts`         | 删除                                                                                                   |
   | 四个适配（决定命令、收敛、任务 DAG 协作操作、路由操作）             | 改取 application 的用例，延迟 `import` 保留                                                            |

## 1. 盘点（HEAD `fb44014c`，调研）

- 落定 `seal.ts:162`：根句柄上的轮次身份读 → 事务 `:173-495`（锁任务 `:179` → 锁轮次 `:181` → 轮次 `SELECT *` `:186`（404）→ 终态判定 → 任务状态（409 `task-terminal`）→ 跟进空闲 →
  作答整理（422）→ 条目状态 → 思维导图 409 → 重落定 409 → 投影与转移 → 写端口落定 `:326` → `completeClarifyRun` `:345` → 条目对账 `:352` → 三个 `task_questions` 更新 → 停止指令 →
  延后翻转的两个事件（序号 0 / 1）→ `acceptTx` `:475`）→ `afterCommit` `:502` → 发布 `:507`。调用方：路由操作 `clarify.seal` 与自动派发。
- 自动派发 `autoDispatch.ts`：快捷决定通道 `:797`、整轮派发 `:919`、提交后收尾 `:664`、延后派发 `:1286`；锁 A `:1152`、锁 B `:1171`；`committed_events` 读 `:627-638`；14 个错误构造点。
  调用方：决定命令（`clarifyDecisionCommand.ts`）、收敛（`clarifyContinuationConvergence.ts`，经 task-execution 的继续驱动）、调度节拍（`taskDagCollaborationOperations.ts`）。
- 重跑账本 `rerunLedger.ts`：四个规则函数，行类型取 `PersistenceTables`（`:35`）；调用方含 `taskQuestionDispatch.ts`（提问批次继承新位置）。
- RFC-653 实测（调研）：五个文件 2 个作用域（`seal.ts:173`、`service.ts:694`）、0 个转交、0 个未解析回调；全仓 604 / 171 / 70 / 25、0 条发现（RFC-682 落地后重量）。

## 2. 测试策略

- **新守卫** `tests/rfc683-clarify-answer-chain-application-boundary.test.ts`：落位（旧文件不在、无转出）；分层；语句只在会话与读端口实现；落定回调内联、运行器一处转交；逐用例的次序锚点
  （锁序、A ⊃ B、`finally` 发布、提交后次序在回调之外）、时钟与 id 个数、错误构造点；平台按操作读逐字（两个引擎上对内联的 HEAD 语句对拍）；账本为空、`OPEN_SUCCESSORS` 空；负对照；
  语料下限与 guard-manifest 一行。
- **入库黄金**（调研：这些语句流今天没有黄金）：落定、快捷决定（含重放与提交屏障）、整轮派发（自回滚、设计者聚合、可恢复冲突）、收敛重建与旧操作收尾、延后派发的语句流、锁区进出、端口调用、
  时钟与 id、已提交事件身份、各表行差、应答与错误、日志；HEAD 录、候选重放。按 RFC-681 §7：行差在 id 编号之后排序；PostgreSQL 每个场景前关掉本文件数据库各表的 autovacuum（多处读无
  `ORDER BY`，行序进到其后的 `IN (...)` 绑定值）。
- **行为套件**（两个引擎）：`rfc128-p5-d-autodispatch`、`rfc359-t2b-clarify-decision`、`rfc382-gate-continuation-bundle`、`rfc128-p1` / `p2` / `p5-0` / `p5-bc`、`rfc136-reanswer`、`rfc161`、
  `rfc140`、`rfc133-dispatch-queued-deadlock`、`rfc139`、`rfc172`、`rfc120-*`、`rfc127`、`clarify-*`、`routes-clarify`、`ws-clarify`、`scheduler-clarify-*`、`rfc372-*`、`rfc395-a4-clarify-journeys`、
  `rfc395-workgroup-clarify-continuation`、`rfc490`、`rfc616`；时序敏感的（`rfc128-p5-d` 的 5 秒看门狗、`rfc098-write-lock-registry`、`clarify-rerun-write-ordering`）按 CLAUDE.md 不以重跑掩盖。
- **随改的锁**（调研盘点，设计门列全）：约 20 个文本锁（`rfc341`、`rfc333`、`rfc395-clarify-answer-boundary`、`rfc128-*`、`rfc140`、`rfc098-*`、`rfc477`、`rfc372-review-followups`、
  `rfc395-wave2-followup-composition` 等）；`fixtures/rfc395-serialized-insert-source-locks.json`（`seal.ts` 的 SHA-256）、`fixtures/rfc359-p0-mutations.ts` 与
  `scripts/ci/rfc359-p0-mutations-core.ts`（P0-5 的文本锚点与 `mock.module`）、`rfc395-selection-semantics-ledger`；表归属账本与 `rfc317` / `rfc656` / `rfc677` / `rfc678` / `rfc680`；
  RFC-653 下限；RFC-624 迁移规则（被删路径与迁走名字的禁止 import）；guard-manifest。

## 3. 偏离与余项

- 无偏离。余项：RFC-684（开轮、交叉澄清短路、运行期机制、`collaborationWorkgroupClarify.ts` 补入 S15 清单）；`clarifyFollowupStore.ts` 的事务内判定（S20 追问族）与决定日志
  `clarifyDecision.ts`（与提问、评审的决定日志一并）；提问批次接手 `rerunLedger` 的新位置与澄清派发端口；`countClarifyAsks` 与 `countWorkgroupClarifyAsks` 等重复不在 S15 处理。

## 4. RFC-294 演进

S15 第五批之一：澄清的答复链进 application；S17 模块账本 1 → 0，S17 退出门达成（横向账本已于 RFC-665 清零）。

## 5. 设计门（待做；排在 RFC-682 提交之后）
