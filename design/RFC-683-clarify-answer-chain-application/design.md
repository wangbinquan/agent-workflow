# RFC-683 设计：澄清答复链的用例归位 application 与按操作读已提交事件归平台

落点：collaboration 的 `application/clarify/`（用例）、`application/ports/`（会话、读端口与依赖）、`domain/`（纯规则）、`infrastructure/clarify/`（会话与读端口实现）；平台的
`platform/events/committed/committedEventReads.ts`（按操作读已提交事件）。RFC-294 S15 第五批之一；S17 模块账本的最后一条。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿，见 §5）

1. **拆两批**：澄清五个文件约 3.5k 行、约 100 个测试与锁文件。本 RFC 收答复链（`seal.ts` → `autoDispatch.ts` → `rerunLedger.ts`，连同 `service.ts` 里落定用的
   `sealAnswersServerSide` 与自动派发用的 `resolveClarifyNodeFromTaskSnapshot`）与 S17 收口；RFC-684 收 `service.ts` 余下的开轮、交叉澄清短路与运行期机制，并把
   `collaborationWorkgroupClarify.ts`（自治撤销反问、抑制判定，整段用例在 infrastructure）补入 S15 清单。两批取这些路径的测试文件约 61 与 42 个、重叠 33 个：本 RFC 新增
   `tests/helpers/clarifyUseCases.ts`（以生产工厂构造、保持旧签名的包装），重叠的文件一次改取助手，RFC-684 只改助手与其余文件。`queue.ts` 是读投影与提示渲染，留在 infrastructure
   （只改 `isTargetNodeConsumed` 的 import）。
2. **形状**（调研逐笔核对，设计门按整批模拟定稿）：
   - **落定**：一笔事务里先读后判再写，7 个错误都在回调里抛，事务之间调 task-execution 的参与者与决定参与者（`acceptTx`）——取 RFC-679 / 681 的**事务内会话**。
     - 存储 `ClarifySealStore`：事务前根句柄上的轮次身份读、运行器（一个成员，内联转交 HEAD 的 `databaseSessionFor(db).transaction`，在该事务上开会话）、跟进空闲判定（不发语句，
       进程内注册表自己拒绝，所以放在存储上而不在会话里；S20 以后可换注册表实例）、提交后发布。
     - 会话 `ClarifySealSession` 16 个成员，各为 HEAD 的一次调用：锁任务、锁轮次、轮次读、任务状态、条目状态、作答投影、写端口的落定、`completeClarifyRun`、条目对账、三个
       `task_questions` 更新（落定、重落定、自动暂存）、停止指令、两个延后翻转事件、决定参与者的接受；读成员返回查询本身。task-execution 的人工门参与者在事务开始时建一次（同 HEAD）。
       接受成员收 `participant | undefined`，未给时不调（HEAD `seal.ts:475` 是 `args.decisionParticipant?.acceptTx(...)`，控制通道没有参与者）。
     - 回调体由 application 内联写。不取“一笔事务一个存储方法”：判定留在 infrastructure 违反 C10；改成返回码再在外面抛会把 ROLLBACK 变成 COMMIT（`rfc359-t2b` 要求过期的门修订号
       回滚整笔落定）。
   - **自动派发**：自己不开事务——取 RFC-675 的**读端口**（`ClarifyAutoDispatchReads` 21 个成员，一成员一条 HEAD 语句或一次 task-execution 参与者调用，根句柄，读成员返回查询本身）。
     依赖 `ClarifyAutoDispatchDependencies`：读端口、落定存储、执行许可（`permits.getTaskWriteSem(...).run` 与 `getTaskQuestionWriteSem`，锁 A / B 的锚点原样可见）、工作区回滚
     （`NodeRunWorkspaceRollbackPort`）、两个问题派发（`dispatchTaskQuestions` / `dispatchDeferredTaskQuestions`）、决定日志（重放 / 准备）、记忆蒸馏入队、提交屏障、提交后发布。
     HEAD 直接 import 的两个函数（`waitAtHumanGateDecisionCommitBarrier`、`publishCommittedEventsAfterCommit`）成为依赖的成员、由 infrastructure 转交，不另立端口（RFC-685 同形照做）。
     调度节拍的适配只拿收窄的 `ClarifyDeferredDispatchDependencies`（只有延后派发；它没有记忆端口）。
   - 不取 RFC-486 的请求对象：落定的集合与转移依赖事务内读到的行。
3. **`committed_events`**（S17 最后一条）：
   - 平台的 `committedEventReads.ts` 加 `listCommittedEventPayloadsByOperation(db, { producer, family, operationRef, eventType })`，HEAD 的语句逐字搬（谓词同序，无 `ORDER BY`、
     无 `LIMIT`，根句柄）；表归属门对该文件已有许可（`GLOBAL_INFRASTRUCTURE`，`why` 补上按操作读）。读端口的成员 `questionDispatchEventPayloads(operationId)` 由 infrastructure
     以 HEAD 的字面量调平台函数；解码与合并仍在 application / domain、次序不变。
   - 账本：删条目；`INITIAL_DEBT = new Set<string>([])`、`OPEN_SUCCESSORS = []`。空 JSON 数组推成 `never[]`，读它的守卫补类型：`rfc317` 另立带 `module` / `kind` 的
     `MODULE_DEBT` 给 `:187` 的循环用（`const OWNERSHIP_DEBT: readonly OwnershipDebt[] = moduleDebt.entries` 一行逐字不动，`rfc654:123` 用正则钉着它），`rfc656`、`rfc677`、
     `rfc678`、`rfc682:608` 各补类型。
   - `rfc317` 另三处：S15 的探针 `:282` 改为 `['probe']`（S15 不再开放）；补一条正对照（显式传 `['RFC-294 S15']` 时，后继匹配仍接受具名的开放后继）；RFC-661 的清偿对照
     （`:238-249` 的 `const [first, second] = keys`）在空账本上取不到键，改在真实的空快照上加两个合成键做，过期哈希的反例保留。`rfc680` 钉的开放后继改为 `[]`。
   - RFC-294 design §14 的“跨 context 表访问 = 0”与 plan S17 在 Done 记录时标为达成。
4. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄）；落定一笔事务、回调内联在用例里、7 个错误都在回调里抛；`afterCommit` 是运行器返回后的第一个 await，然后发布；
   - 锁序：落定里任务锁（只在决定路径）→ 轮次锁（两者只有 PostgreSQL 分得出，由守卫的源码判据钉）；自回滚区写信号量 A 包问题写锁 B，B 里读已领取的问题 → 开着的账本判定 → 回滚，
     放开 B 后再派发；
   - 快捷决定通道 `finally` 里发布决定的事件引用（派发抛错也发）；提交屏障闭包的抛点与等待次序；收敛重建的两个派发序号（自身与提问者 2、设计者 4）；
   - 时钟与 id：落定取一次 `ts`，条目对账每行一次 `Date.now` 与 `ulid`，延后翻转的操作引用 `ulid(ts)`；决定准备的 `ulid()`；自动派发不直接取时钟（转交 `args.now`）；
   - 错误构造点原样（自动派发 14、落定 7、作答整理 2；RFC-662 按码计），不合并成助手；`tryDispatch` 吞掉的可恢复冲突集合不变。`clarify-answers-not-array` 经适配到不了
     （路由适配传 `[...request.answers]`、决定命令传类型化数组），逐字随迁，由守卫的构造点计数锁住；
   - **延迟 `import`**：HEAD 延迟的三处（决定命令、任务 DAG 协作操作、路由操作的 `loadClarifySeal`）照旧延迟。用例要的依赖由 infrastructure 构造，所以每处延迟两个 import
     （application 的用例、infrastructure 的存储工厂）；收敛的两个照旧静态。守的是载入时机——HEAD 的注释：“命令端口在 bootstrap 装配，业务实现仍在调用时才载入”“派发管线仍在 tick
     调用时才载入”——不是 `backend-value-scc`：设计门把 HEAD 的三处改成静态、把候选的三处存储工厂改成静态，`architecture-report --gates` 都仍是 `KNOWN_BACKEND_VALUE_SCC = []`。
     路由适配的延迟另有 `rfc349-collaboration-route-operations` 断言；推送上别的用例都看不出延迟变静态（变异 M15），所以新守卫按文本钉全部六处；
   - `mergeDurableDispatchResult` 的 `localeCompare` 随迁、`NODE_RUN_ORDER_EXCEPTIONS` 的键改指新文件；不加模块级状态（RFC-673）；
   - 行类型：application 不取 `PersistenceTables`。落定的轮次是 `clarify_rounds` 28 列的结构化别名——会话把整行交给作答投影（`readClarifyAnswerProjection`，HEAD `seal.ts:304`）
     与条目对账（`reconcileRoundEntriesTx`，`:352` 展开整行），两者都按持久化行定型，`Pick<>` 不够——`sealStore.ts` 做逐键、双向的类型相等检查（RFC-681 的写法）；账本的运行行是
     `Pick<NodeRunDispatchFacts, …>`，条目行是 6 列的结构化类型。
5. **文件布局**（设计门定稿）：

   | 文件                                                        | 内容                                                                                                                         |
   | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
   | `domain/clarifyDispatchMerge.ts`（新）                      | `mergeDurableDispatchResult`（逐字）、派发结果与条目事实的结构化类型；`resolveClarifyNodeFromTaskSnapshot`                   |
   | `application/clarify/sealRound.ts`（新）                    | 落定（回调内联）与 `sealAnswersServerSide`                                                                                   |
   | `application/clarify/autoDispatch.ts`（新）                 | 自动派发的四个入口，各为 `(dependencies, args)`                                                                              |
   | `application/clarify/rerunLedger.ts`（新）                  | 重跑账本规则（等待 task-execution 的公共查询助手，因此在 application 而不在 domain）                                         |
   | `application/ports/clarifySeal.ts`（新）                    | 会话（16 个成员）、存储（身份读、运行器、跟进空闲、提交后发布）、落定轮次的结构化别名                                        |
   | `application/ports/clarifyAutoDispatch.ts`（新）            | 读端口（21 个成员）、依赖（屏障与发布是依赖的成员）、节拍用的收窄依赖、账本行类型                                            |
   | `infrastructure/clarify/sealStore.ts`（新）                 | 运行器内联转交 `databaseSessionFor(db).transaction`、会话（语句逐字）、行类型检查                                            |
   | `infrastructure/clarify/autoDispatchStore.ts`（新）         | 读端口（语句逐字、平台读）、依赖与收窄依赖的工厂（转交问题派发、决定日志、屏障、发布）                                       |
   | `platform/events/committed/committedEventReads.ts`          | 加按操作读                                                                                                                   |
   | `infrastructure/clarify/{seal,autoDispatch,rerunLedger}.ts` | 删除                                                                                                                         |
   | 四个适配（决定命令、收敛、任务 DAG 协作操作、路由操作）     | 改取 application 的用例与 infrastructure 的工厂（每次调用在自己的句柄上建）；HEAD 延迟的三处两个 import 都延迟，收敛两个静态 |
   | `taskQuestionDispatch.ts`、`clarify/queue.ts`               | 改取 application 的 `rerunLedger`（提问批次 RFC-689 接手）                                                                   |

## 1. 盘点（HEAD `fb44014c`，调研；设计门在 `da32c89e` 上复核，行号仍准）

- 落定 `seal.ts:162`：根句柄上的轮次身份读 → 事务 `:173-495`（锁任务 `:179` → 锁轮次 `:181` → 轮次 `SELECT *` `:186`（404）→ 终态判定 → 任务状态（409 `task-terminal`）→ 跟进空闲 →
  作答整理（422）→ 条目状态 → 思维导图 409 → 重落定 409 → 投影与转移 → 写端口落定 `:326` → `completeClarifyRun` `:345` → 条目对账 `:352` → 三个 `task_questions` 更新 → 停止指令 →
  延后翻转的两个事件（序号 0 / 1）→ `acceptTx` `:475`）→ `afterCommit` `:502` → 发布 `:507`。调用方：路由操作 `clarify.seal` 与自动派发。
- 自动派发 `autoDispatch.ts`：快捷决定通道 `:797`、整轮派发 `:919`、提交后收尾 `:664`、延后派发 `:1286`；锁 A `:1152`、锁 B `:1171`；`committed_events` 读 `:627-638`；14 个错误构造点。
  调用方：决定命令（`clarifyDecisionCommand.ts`）、收敛（`clarifyContinuationConvergence.ts`，经 task-execution 的继续驱动）、调度节拍（`taskDagCollaborationOperations.ts:137`）。
- 重跑账本 `rerunLedger.ts`：四个规则函数，行类型取 `PersistenceTables`（`:35`）；调用方含 `taskQuestionDispatch.ts`（提问批次继承新位置）与 `clarify/queue.ts`。
- RFC-653 实测（调研）：五个文件 2 个作用域（`seal.ts:173`、`service.ts:694`）、0 个转交、0 个未解析回调；全仓 604 / 171 / 70 / 25、0 条发现（RFC-682 落地后重量）。

## 2. 测试策略

- **新守卫** `tests/rfc683-clarify-answer-chain-application-boundary.test.ts`（①–⑦）：落位（旧文件不在、无转出、迁走的名字各只在新文件声明一次）与四个适配的取法；分层；语句只在会话与读端口
  实现、存储不判定；落定回调内联、运行器一处转交；逐用例的次序锚点（锁序、A ⊃ B、`finally` 发布、提交后次序在回调之外）、时钟与 id 个数、按函数的错误构造点；可恢复冲突集合、延后派发
  的重规划上限（`attempt < 2`：没有用例连续驱动两次改派，变异 M26 在既有用例下存活，由守卫钉）、合并的排序；延迟 import 的六处；平台按操作读逐字（两个引擎上对内联的 HEAD 语句对拍）；
  账本为空、`OPEN_SUCCESSORS` 空；每条源码判据都有负对照；语料下限与 guard-manifest 一行。
- **入库黄金**（调研：这些语句流今天没有黄金）`tests/rfc683-clarify-answer-chain-goldens.test.ts`：13 个场景、每个引擎 53 次调用，经四个适配驱动——落定的拒绝（S01）与各条路径
  （S02：部分、补齐、自动暂存、重答、停止与延后翻转的事件）；快捷决定的新决定与重放（D01）、拒绝（D02，含过期门修订号回滚落定）、可恢复冲突与蒸馏失败（D03）、自回滚（D04：A ⊃ B、
  开着的账本延后、回滚失败；D07：工作组成员按分片自回滚，兄弟分片开着的账本不挡、自己分片的挡，读端口的 `roundShards` 只有这条路径取；D08：快照里缺澄清节点时按 isolated 回滚）、
  整轮落定把未答的题补成空白答复（D08）、交叉轮次的设计者聚合（D05）、落定提交后不可恢复的派发错误（D06：快照不可解析，落定已提交、决定的 2 个已提交事件仍在 `finally` 发布）；
  收敛重建（C01）与旧操作收尾（C02）；调度节拍的延后派发（T01）。D07、D08 与 D05 里等待中的兄弟轮次取 iteration 1 由实现门补（§7）。每次调用记语句流、锁区进出、端口调用、时钟与 id、
  已提交事件身份、各表行差、应答与错误、日志；HEAD 录、候选重放。按 RFC-681 §7：行差在 id 编号之后排序；PostgreSQL 每个场景前关掉本库各表的 autovacuum（多处读无 `ORDER BY`）；
  按 RFC-682 §7 第 4 条，zod 的报错文字在落定自己的前缀之后遮掉。
- **领域单测** `tests/rfc683-clarify-dispatch-merge-domain.test.ts`（实现期补）：合并后的重跑按节点运行合并、按节点运行 id 排序，各 id 列表排序，已盖派发戳的持久问题移出延后、未盖的按有效
  归属延后一次，其他类型的事件不计——变异 M17（排序反转）此前只有守卫的源码文本抓得到。
- **行为套件**（两个引擎）：`rfc128-p5-d-autodispatch`、`rfc359-t2b-clarify-decision`、`rfc382-gate-continuation-bundle`、`rfc128-p1` / `p2` / `p5-0` / `p5-bc`、`rfc136-reanswer`、`rfc161`、
  `rfc140`、`rfc133-dispatch-queued-deadlock`、`rfc139`、`rfc172`、`rfc120-*`、`rfc127`、`clarify-*`、`routes-clarify`、`ws-clarify`、`scheduler-clarify-*`、`rfc372-*`、`rfc395-a4-clarify-journeys`、
  `rfc395-workgroup-clarify-continuation`、`rfc490`、`rfc616`；时序敏感的（`rfc128-p5-d` 的 5 秒看门狗、`rfc098-write-lock-registry`、`clarify-rerun-write-ordering`）按 CLAUDE.md 不以重跑掩盖。
- **随改的锁**（设计门列全）：
  - 文本锁改锚 13 个：`rfc098-rerun-cause-gates`、`rfc098-write-lock-registry`、`rfc123-clarify-directive-single-source`（`:451` 读 `clarify/seal.ts`）、`rfc128-p5-0`、`rfc128-p5-bc`、
    `rfc128-p5-d`、`rfc140`、`rfc333`、`rfc341`、`rfc372-review-followups`、`architecture/rfc395-clarify-answer-boundary`、`rfc395-wave2-followup-composition`、`rfc477`；另有 60 个测试文件只改 import
    （多数改取 `tests/helpers/clarifyUseCases.ts`）。
  - `fixtures/rfc395-serialized-insert-source-locks.json`：SHA-256 改钉 `sealStore.ts` 与 `sealRound.ts`，两者任何字节变化都让 `rfc359-w8-t29` 变红，所以最后一次改动之后重算。
  - P0-5（`fixtures/rfc359-p0-mutations.ts` 与 `scripts/ci/rfc359-p0-mutations-core.ts`）：锚点移到落定存储的 `completeClarifyRun` 成员，`flipNow` 条件留在 application；`mock.module`
    要同时换 `createClarifySealSession` 与 `createClarifySealStore`（运行器经模块自己的绑定调会话工厂）。
  - `rfc395-selection-semantics-ledger`；`helpers/rfc629SharedProgramRules.ts` 的 `NODE_RUN_ORDER_EXCEPTIONS` 键；`fixtures/rfc395-node-run-direct-access-inventory.json`（无人读，保持准确）。
  - 表归属账本与 `rfc317` / `rfc656` / `rfc677` / `rfc678` / `rfc680` / `rfc682`（§0.3）。
  - RFC-653 下限 604 / 171 / 70 → 605 / 174 / 71（`rfc629-shared-program-guards.test.ts:94-96`）；RFC-624 迁移规则 43 → 44（被删路径与迁走名字的禁止 import）；guard-manifest 改 14 条行数、
    新增 1 条（479 → 480）。
- **PostgreSQL 的推送覆盖**：黄金的 PostgreSQL 半与守卫的双引擎平台读不在推送的 `TEST_BACKEND_POSTGRESQL_FILES`（`scripts/ci/backend-shards.ts:56-80`），走夜间全量；设计里的
  `rfc395-*` 行为套件属迁移档（`backend-shards.ts:86`），只在 `mode=full` 推送与夜间跑。推送上锁序由源码判据钉住（守卫、`rfc395-clarify-answer-boundary`、串行插入 SHA 锁——
  变异 M02、M19 在推送上都被抓），因此推送清单不加，与 RFC-681 / 682 一致。

## 3. 偏离与余项

- 无偏离（RFC-294 目标形状之内）。
- 余项：RFC-684（开轮、交叉澄清短路、运行期机制、`collaborationWorkgroupClarify.ts` 补入 S15 清单）；`clarifyFollowupStore.ts` 的事务内判定（S20 追问族）与决定日志
  `clarifyDecision.ts`（与提问、评审的决定日志一并）；提问批次（RFC-689）接手 `rerunLedger` 的新位置与澄清派发端口；`countClarifyAsks` 与 `countWorkgroupClarifyAsks` 等重复不在 S15 处理；
  延后派发的重规划上限只有守卫的文本钉（既有缺口，见 §2）；实现门记下的余项见 §7。

## 4. RFC-294 演进

S15 第五批之一：澄清的答复链进 application；S17 模块账本 1 → 0，S17 退出门达成（横向账本已于 RFC-665 清零）。

## 5. 设计门（2026-12-10；派生只读 subagent，只审功能；在 `da32c89e` 上按整批模拟）

- **结论**：通过，无阻断项；4 条应改与细项已并入 §0–§3 与模拟补丁（107 个文件，+7,890 / −913）：
  - S1 读账本的守卫没列全：`rfc682:608` 对空账本推成的 `never[]` 取属性，tsgo 报错；`rfc317` 的类型修正又不能动 `OWNERSHIP_DEBT` 那一行（`rfc654` 钉着）——另立 `MODULE_DEBT`（§0.3）。
  - S2 `rfc317` 不止合成键：S15 探针翻转、补正对照、RFC-661 清偿对照改写（§0.3）。
  - S3 §2 的锁清单漏了会变红的 `rfc123`，并补全 `NODE_RUN_ORDER_EXCEPTIONS`、RFC-653 下限、guard-manifest、RFC-624 规则数、SHA 锁的重算（§2）。
  - S4 延迟 import 的理由写错、两个 import 的后果没写（§0.4）。
  - 细项：落定轮次用 28 列别名而非 `Pick<>`；屏障与发布没有现成端口，成为依赖的成员；接受成员保留 HEAD 的可选调用；黄金补 D06 锁 `finally` 发布（`rfc128-p5-d`、`rfc341` 本已在推送上
    抓到 M05，补的是深度）；`clarify-answers-not-array` 经适配不可达；P0-5 的改法；PostgreSQL 半只在夜间跑；`committedEventReads.ts` 的 `why`；变异存活项（M26 加钉、M25 等价、
    M17 只有守卫文本——实现期补了领域单测）。
- **对拍**（四个公开适配驱动 11 个场景，逐条语句比对，外加事件、行、应答、日志）：每个引擎 49 次调用（22 次报错），0 差异。SQLite 2,071 条语句、56 次 `BEGIN IMMEDIATE`、
  45 / 11 次 COMMIT / ROLLBACK；PostgreSQL 17.12 2,831 条语句、60 次 BEGIN（42 次 read committed、18 次 repeatable read read only）、49 / 11 次 COMMIT / ROLLBACK、0 次可串行化重放。
  锁事件两个引擎都是 75 条。没有 D06 的早几轮（48 次调用）SQLite 3 轮、PostgreSQL 2 轮与 HEAD 自比也都 0 差异。入库黄金在候选上两个引擎 23 / 23；加 D06 之前 SQLite 连跑 10 / 10、
  PostgreSQL 8 / 8（含 `autovacuum_naptime=1s`）。
- **行为套件**（两个引擎）：HEAD 115 个文件 1,948 过 / 0 败；候选 117 个文件 1,985 过 / 0 败；时序敏感的三个首跑即过，未重跑。
- **门的计数（HEAD → 候选）**：RFC-653 604 / 171 / 70 / 25 → 605 / 174 / 71 / 25（0 条发现，下限收紧）；RFC-673 单例 235 不变；RFC-662 构造点 2,472 不变、预言零漂移；
  `architecture-report --gates` 除基线 SHA 外一致（模块分层 0、`backend-value-scc` 0、`repo-value-scc` 0、application 直接副作用文件 0、R2 模块 → legacy 边 0）；S17 账本 1 → 0、
  `INITIAL_DEBT` 1 → 0、`OPEN_SUCCESSORS` `['RFC-294 S15']` → `[]`；RFC-624 规则 43 → 44；guard-manifest 479 → 480；depcheck 4,985 个模块 0 违例；`lint:promises`、tsgo、eslint、prettier 无问题。
- **后端全量**（SQLite、`--isolate --randomize`，候选提交 `c930b95`）：3,353 个文件、28,472 个用例，28,325 过 / 144 跳 / 3 败。`rfc321` 是环境原因（副本没有 git 历史）；另两个
  （`rfc317-guard-negative-fixture`、`rfc317-architecture-ledgers`）只因副本里留着设计门自己的四个探针文件，删掉后 `tests/architecture/` 的 150 个文件加守卫、黄金与 `rfc321` 共
  1,572 过 / 4 跳 / 1 败（`rfc321`）。之后的提交只改守卫、黄金与 manifest，均已重跑。
- **变异**（29 个；“推送”指类型检查加 SQLite 核心分片）：27 个在推送上被抓；M26（重规划上限）在加钉之后被抓；M25（系统操作者角色 admin → owner）等价，这条路径不读角色；M15、M17 只有守卫
  抓（M17 实现期已补领域单测）。

## 6. 集中验证（2026-12-10）

- **候选**：设计门的模拟补丁原样落到主树（HEAD `6669acb1`；`da32c89e` 之后的两个提交只改文档，补丁里 RFC-294 plan 的两段留给 Done 记录），另改：决定命令与守卫里延迟 import
  理由的注释（§0.4）、`rfc317` 中 `committedEventReads.ts` 条目的 `why`、新增领域单测 `rfc683-clarify-dispatch-merge-domain`，以及本 RFC 的 design / proposal 与 RFC-684、RFC-685 design
  的两段；共 114 条路径（110 条代码 / 测试 / 锁路径与 4 份文档）。
- **静态检查**：tsgo（后端）0；eslint `--max-warnings 0`（101 个改动的 TS 文件）0；prettier（全部改动文件）无问题；depcheck 4,985 个模块、0 违例；`lint:promises` 无问题。
- **架构报表**（提交后的副本，`architecture-report --gates`）：通过；除基线 SHA 外与 RFC-682 候选的报表逐项相同。
- **后端全量**（提交后的副本，SQLite、`--isolate --randomize`，四路并行加两个重型守卫单跑）：3,347 个文件、28,477 个用例，28,332 过 / 144 跳 / 1 败。败的是 `rfc321`（要可达的
  git 历史，副本只有几个提交），主树上 3 遍 30 / 30。测试未写入真实的 `~/.agent-workflow`。
- **PostgreSQL**（提交后的副本，两个引擎）：§2 的行为套件与全部改动的用例、新守卫、新黄金、领域单测，共 118 个文件 1,991 例全过（守卫 15 / 15、黄金 23 / 23、领域单测 4 / 4）。
- **入库黄金的稳定性**（RFC-681 §7 的教训）：提交后的副本里 SQLite 连跑 20 次 20 / 20；`r681-pg` 上 `autovacuum_naptime=1s` 下两个引擎连跑 8 次 8 / 8（跑完复位）。

## 7. 实现门（2026-12-10；派生只读 subagent，只审功能；在提交后的副本 `9c45995` 上）

- **结论**：通过，无阻断项；2 条应改与 3 条细项已改，另 2 条细项与 2 条黄金的确定性风险记为余项。
- **对拍**（HEAD `da32c89e` 对候选，经四个适配与 `clarify/queue.ts`；入库黄金的 11 个场景加门自己的 9 个：分片自回滚、节拍改派的 3 次上限与各类失败、停止决定、控制通道部分落定后
  快捷补齐、派发与屏障的注入故障、收敛的序号 2 与 4、`selectAgentQueue` / `bindTriggerRun` 的老化、重落定、规范化、已取消与已失败的任务）：每个引擎 20 个场景 96 次调用（33 次报错），
  0 差异；SQLite 4,630 条语句，PostgreSQL 6,264 条（872 条在根连接、5,392 条在事务连接）；再跑一轮、HEAD 自比、候选自比也都 0 差异。门的计数与 §5 相同，静态检查无问题。
- **变异**（55 个）：41 个被推送上的行为或类型检查抓到；9 个只被推送上的源码判据抓到（M02、M19、M46 另由夜间的 PostgreSQL 黄金抓到）；M25 等价；M41、M47、M53、M54 两个引擎都存活，
  即应改 1。
- **应改 1（已改）**：搬过来的代码有三条分支没有 CI 用例走到——工作组成员自回滚的分片作用域（`application/clarify/autoDispatch.ts` 的 `buildDispatchedEntryShardResolver` 与
  `selfShardKey` 的转交、读端口的 `roundShards`）、整轮落定对未答题的空白补齐、快照里缺澄清节点时默认 isolated。HEAD 同样没有覆盖（`rfc172` 的 T6 只对纯函数
  `hasOpenDispatchedEntryOnHome` 传桩解析器）。黄金补 D07 与 D08（§2），两个引擎都在 HEAD 录。
- **应改 2（已改）**：D05 第 3 次调用的世界里同一交叉节点的两轮都是 iteration 0，就绪读（`infrastructure/clarify/service.ts:586-599`，`ORDER BY iteration DESC LIMIT 1`）打平：SQLite
  取到等待中的一轮（停），PostgreSQL 取到已答的一轮（派发设计者），入库的 PostgreSQL 录像钉的是后者、与用例名相反，有统计信息或换计划就会翻。生产里同一（节点、循环轮次、帧）的新轮次
  取 max + 1（`service.ts:304-320`），打平只有夹具造得出来，不是回归。改为等待中的轮次取 iteration 1 并在 HEAD 重录：SQLite 录像不变，PostgreSQL 也停。
- **细项（已改）**：守卫 ⑦ 的负对照没调用提取函数，改为对一条非空声明调用它；守卫 ① 的 `|| name === '*'` 是死分支，删掉（`export *` 由架构报表的 `export-star-barrels` 门全仓拒绝），
  guard-manifest 的行数 1092 → 1094；`tests/helpers/clarifyUseCases.ts` 无人用的 `DESIGNER_DEFERRABLE_CONFLICTS` 转出，删掉。
- **余项**：
  - 黄金助手不还原 `Date.now`、日志写出与三处 `mock.module`：`--isolate` 下按文件隔离，与 RFC-681 的助手一致。
  - 黄金不记每条语句跑在哪个连接上：SQLite 的事务句柄就是根对象，换句柄看不出，M24（在根句柄上重读轮次）只有源码判据抓；M46 推送上由源码判据、夜间由 PostgreSQL 黄金抓。
  - 确定性风险：PostgreSQL 录像依赖若干无 `ORDER BY` 的读，每个场景前关掉 autovacuum 只是缓解，首次冻结前已有统计信息或换计划仍可能改变次序。
  - 确定性风险：`taskQuestionDispatch.ts:847` 对前沿改派计划 `Promise.all`，现有调用都只有一个前沿目标；加多目标场景时要按多重集比较。
- **复核（本 session）**：
  - 在提交后的副本里把 `packages/backend/src` 换回 HEAD（树哈希与 `da32c89e` 相同），两个引擎重录：与门交来的录像 JSON 完全相同（13 个场景、各 53 次调用）；D05 的 SQLite 录像与改前相同，
    PostgreSQL 第 3 次调用的应答改为与 SQLite 相同。
  - 补丁后的候选：黄金、守卫、领域单测两个引擎 46 / 46；SQLite 黄金上 M41、M47 由 D08 抓到，M53、M54 由 D07 抓到；`tests/architecture/` 的 150 个文件加 53 个扫测试树的文件
    2,116 过 / 4 跳 / 0 败；`architecture-report --gates` 通过，除基线 SHA 外与补丁前相同；tsgo、eslint、prettier 无问题。
  - 改动只在测试、夹具、guard-manifest 与文档，§6 的全量与 PostgreSQL 结果沿用。

## 8. 勘误（2026-12-10，RFC-689 调研）

- §0.4 说三处延迟 import “守的是载入时机”，不准确：被延迟的目标（`application/clarify/autoDispatch.ts`、`sealRound.ts` 与两个存储）早已由 collaboration 的组合根静态载入（`composition.ts:161` → `clarifyContinuationConvergence.ts:6-7`；`autoDispatch.ts:86` 取落定用例、`autoDispatchStore.ts:8` 取落定存储），HEAD 时经收敛适配对 `clarify/autoDispatch.ts` 的静态取用同样如此。延迟不改变 daemon 的载入时机，保留的是 HEAD 的写法（路由那处有 `rfc349-collaboration-route-operations` 断言，守卫按文本钉六处）。`clarifyDecisionCommand.ts:14` 与守卫 `:680` 的注释随 RFC-684 订正。
