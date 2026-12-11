# RFC-685 设计：评审决定的用例归位 application

落点：collaboration 的 `application/review/`（用例）、`application/ports/`（会话、运行器、读端口与依赖）、`domain/`（纯规则、结构化行类型与行映射）、`infrastructure/review/`
（会话与读端口实现、评论语句、正文读取）。RFC-294 S15 第六批之一。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿，§5）

1. **拆三批、按入口适配**：`review.ts` 4,709 行，59 个测试文件取它，27 个测试文件（另有选择语义账本与一条预言断言）钉它的路径、名字或文本。按调用它的三个适配拆，每批只改一个适配、
   各自保留延迟 import（用例要的依赖由 infrastructure 构造，所以每处延迟两个 import——用例与工厂，形状同 RFC-683 §0.4）。与澄清那几处不同（RFC-684 §0.5：那里的目标早在启动静态闭包里），`review.ts` 只经四处延迟 import 载入（`reviewDecisionCommand.ts:41`、`collaborationRouteOperations.ts:36`、`collaborationRuntimeMechanics.ts:64`、`:146`），这里的延迟确实推迟载入：
   - 本 RFC：决定（`reviewDecisionCommand.ts`），约 1.6k 行；取它的测试 30 个，锁 17 个。
   - RFC-686：路由操作（`collaborationRouteOperations.ts` 的读、徽标、评论、选择）与重跑提示上下文（运行期机制一行），约 1.5k 行。
   - RFC-687：派发（`collaborationRuntimeMechanics.ts` 的 `dispatchReviewNode`），约 1.3k 行，删 `review.ts`。

   不取 RFC-681 / 682 式的「命令 / 读」切法：那样第一批约 2.1k 行、跨两个适配。次序：本 RFC 在 RFC-683 之后（提交屏障与发布的形状、共享的锁文件）；RFC-686 在本 RFC 之后；
   RFC-687 在 RFC-684（共享运行期机制适配）与 RFC-686 之后。

2. **形状**：
   - **决定事务**（`:3314-3820`）取事务内会话。
     - 运行器一个成员，内联转交 HEAD 的 `databaseSessionFor(db).transaction`。
     - 会话成员各为 HEAD 的一次调用（定稿 27 个）：锁任务、运行与任务的实时读、成员判定、决定日志的最新修订号 / begin / mark / commit / complete（旧门补登与决定共用）、
       选择更新、评论候选读、评论正文读、评论插入、文档评论读与评论映射、文档归档、内容释放、评论删除、返回决定读、输出写、转移与状态 CAS、铸行、兄弟重置、门投影读、
       接受、已提交事件。读成员返回查询本身。决定日志与任务执行的人门持久化参与者在每笔事务开头各建一次（无状态，与 HEAD 在第一条语句前构造同序）。
     - 回调由 application 内联写，所有错误在回调里抛。
   - **准备**：根句柄上的读取 RFC-675 的读端口（`ReviewDecisionReads`，10 个成员，一成员一条 HEAD 语句或一次参与者调用）；`planRerun` 里的快照读取快照运行器（内联转交 HEAD 的
     `snapshotRead`，会话两个成员：上游运行读与 `familyHistory`）；工作区回滚计划经既有的 application 函数 `prepareWorkspaceRollbackPlan`，git 检查器由依赖提供。
   - **锁**：节点键锁端口（`application/ports/reviewNodeMutationLock.ts`，RFC-686 / 687 复用），语义同 `withReviewNodeMutationLock`（调用时查运行所属任务，再进任务的 FIFO），
     由 `reviewMutationLock.ts` 的 `createReviewNodeMutationLock` 实现，在用例的第一个 await 之前取得（`review-cancel-concurrency` 依赖）。查不到运行的 404 留在锁的实现里
     （`reviewMutationLock.ts:44`），不是 `review.ts` 的构造点。
   - **正文读取**：端口 `application/ports/reviewDocumentBodies.ts`（RFC-686 / 687 复用）。决定的读者（含内容存储）随依赖构造：HEAD 在锁里构造（`:2714-2726`），候选在锁之前；
     构造无副作用，生产适配两版都在锁之前构造，只有测试直调的路径上构造时刻前移（设计门 N4，不可观察）。
   - **提交后**：提交屏障与提交后发布是用例依赖的两个成员、由 infrastructure 转交（RFC-683 定稿的形状：它没有立独立端口，屏障与发布是其依赖的成员），本 RFC 在自己的依赖上同形照做。
   - **类型**：`HumanGateTaskLockPort` 与 `ReviewUpstreamAgentPort` 留在 `composition/required-ports.ts`，application 只取类型（与 RFC-682 的 `TaskNodeRunClarifyNavPort` 同一做法）；
     决定日志的 `*Tx` 接口在 infrastructure（`humanGateOperationJournal.ts:84-150`），经会话成员取用，不搬。
3. **共享抽取**（供 RFC-686 / 687）：
   - `doc_versions` 与 `review_comments` 的结构化行类型进 domain，infrastructure 加双向的类型级检查（RFC-681 的做法；`contentInlineBytes` 取 `Buffer | null`，`Uint8Array` 过不了
     双向检查，设计门 N6）；`DocVersion` 不带 `roundGeneration`，行类型不改它。
   - 行映射：`rowToDocVersion` 是纯函数，进 domain。`rowToReviewComment` 是异步的、经内容列读评论正文（`review.ts:4622-4644` → `databaseContentText`，超过 64 KiB 是两条 SQL），
     不能进 domain（设计门 S2）：拆成 domain 的纯 `reviewCommentFromRow(row, text)` 与 infrastructure 的 `rowToReviewComment(handle, row)`。`parseArchivedComments` 写日志
     （`:2085`），属 RFC-686 的 `commentsForDocVersion`，留在 `review.ts`。
   - 正文读取拆为端口，两种读者构造原样：`readDocVersionBody` 的默认读者不含内容存储（`:1537-1540`），决定构造的含（`:2717-2725`）。
   - 评论存储 `infrastructure/review/reviewComments.ts` 只放读（按锚点排序的文档评论读与行到评论的映射）：决定的评论插入与删除是写闸门轮次表的会话成员，必须与决定的已提交事件
     同在会话文件里（RFC-633 按文件登记，见 §0.4，设计门 S1）。
4. **不变量**（实现与守卫都按这个写）：
   - 每条语句逐字；决定一笔事务、回调内联、错误在回调里抛；准备阶段的拒绝都在任何写之前；提交屏障 → 发布在运行器返回之后。
   - 锁：节点锁在第一个 await 之前；事务里先锁任务。
   - 时钟与 id：
     - `decidedAt` 一次（`:3225`），`operationId = ulid(decidedAt)`（`:3264`）；
     - 重跑计划里每个节点一次 `ulid()`（`:4057`），旧门补登 `ulid(now)`（`:3009`）；
     - 批量评论每条一次 `ulid()` 与 `Date.now()`（`:3441-3442`）；
     - 上游取消与兄弟重置的 `Date.now()`（`:3603`、`:3660`）。
   - 错误构造点原样（决定族 23 个，另有 2 个裸 `Error`：`:3150`、`:4020`；RFC-662 按码计），不合并成助手。事务里 `kind: 'replayed'` 的返回（`:3375-3386`、`:3822-3827`）
     不可达——已提交的决定操作都推高了 `result_gate_revision`（`humanGateOperationJournal.ts:736`），`:3362` 的过期判定先抛；只有“已 begin 未提交”走到 409。原样保留（设计门 N2）。
   - `allowTerminal` 两处（`rfc317` 的账本）与转移表预言的两个站点改指新文件。
   - RFC-633 信号：HEAD 的决定从不调 `collaborationFactsChangedAfterCommit`，统计经决定在同一事务里追加的已提交事件得知（`appendHumanGateDecisionCommittedEvent`）。会话里写闸门轮次表的
     五个成员（选择更新、评论插入、文档归档、评论删除、兄弟重置）在 RFC-633 账本里登记为 `event('appendHumanGateDecisionCommittedEvent', 'file')`（先例
     `humanGateOpenParticipant.ts`），不加提示调用——生产的汇点是活的（`bootstrap/daemonModules/taskExecution.ts:226`），加了每个决定会多出提交后的 `changed` 调用（设计门 S1，
     变异 M22 由黄金与守卫抓）。
   - 行序：无 `ORDER BY` 的读逐字保留，不加排序。这些读包括 `planRerun` 里喂 `familyHistory` 绑定值的 `listWithCheckpoints`、评论候选、内容释放的 `IN` 列表、返回决定读与兄弟的
     待决文档 id。
5. **文件布局**（设计门定稿）：

   | 文件                                                   | 内容                                                                                     |
   | ------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
   | `domain/reviewDocumentRows.ts`（新）                   | 结构化行类型、`rowToDocVersion`、`reviewCommentFromRow`                                  |
   | `domain/reviewDecisionRules.ts`（新）                  | 评论渲染、决定载荷规范化等纯规则                                                         |
   | `application/review/reviewDecision.ts`（新）           | 决定用例、批准计划、重跑计划、重放、旧门补登、准入                                       |
   | `application/ports/reviewDecision.ts`（新）            | 读端口、运行器与两种会话、依赖                                                           |
   | `application/ports/reviewNodeMutationLock.ts`（新）    | 节点键锁端口（后两批复用）                                                               |
   | `application/ports/reviewDocumentBodies.ts`（新）      | 正文读取端口（后两批复用）                                                               |
   | `infrastructure/review/reviewDecisionSession.ts`（新） | 读端口、运行器与会话的实现（语句逐字，含评论插入与删除）、依赖工厂                       |
   | `infrastructure/review/reviewComments.ts`（新）        | 评论存储的读：按锚点排序的文档评论、`rowToReviewComment`                                 |
   | `infrastructure/review/reviewDocumentBodies.ts`（新）  | `readDocVersionBody` 与正文读取端口的实现                                                |
   | `infrastructure/reviewMutationLock.ts`                 | 加 `createReviewNodeMutationLock`                                                        |
   | `infrastructure/prepareWorkspaceRollbackPlan.ts`       | 删除：唯一的消费者 `review.ts:22` 迁走，检查器由依赖提供（设计门 S3）                    |
   | `review.ts`                                            | 删去决定族（4,709 → 2,957 行），余下改取抽出的部分；`commentsForDocVersion` 改取评论存储 |
   | `reviewDecisionCommand.ts`                             | 改取 application 的用例，用例与工厂都延迟 import                                         |

## 1. 盘点（HEAD `d2deb49c`，调研）

- 入口 `submitReviewDecision` `:2711-2728`：节点锁，默认读者含内容存储 `:2717-2725`；体 `:3038-3853`。调用方：
  - `reviewDecisionCommand.ts:40-84`，延迟 import 在 `:41`，bootstrap 装配在 `daemonModules/taskExecution.ts:264`；
  - 经 `commandEntries.ts:143` 到路由 POST `/decision`（`reviewRoutes.ts:348`）与 MCP `submit_review`（`gateTools.ts:761-777`）。
- 准备：
  - 运行、任务与键校验（`:3046-3067`）；
  - 重放（`:2912-2971`；门操作按 created_at 倒序读，`:2920-2931`）；
  - 准入（`:2802-2871`）；待决文档按 `item_index` 升序、空在前；
  - 批量输入：选择、正文预读（`Promise.all`）、批量评论（锚点错误改包在 `:3207`）；
  - `decidedAt`（`:3225`）；批准计划读端口归档（`:291-307`）；
  - `planRerun`（`:4002-4108`，快照读 `:4034`）；回滚计划；
  - `operationId`（`:3264`）；最新门修订号（`:3267-3281`）；决定日志（`:3309`）。
- 事务 `:3314-3820`；提交屏障 `:3829`；发布 `:3834`。
- 错误：决定族 23 个构造点（`submitReviewDecisionUnlocked` 16、`assertActingMember` 1、`assertReviewTaskOpen` 1、`assertDecisionAdmissible` 2、`replayCommittedReviewDecision` 1、
  `readReviewWorkflowSnapshot` 1、`planRerun` 1），另有 2 个裸 `Error`（`:3150`、`:4020`；设计门 N1 订正）。
- RFC-653：本族 2 个作用域（`:3314` 的 transaction、`:4034` 的 snapshotRead）；全仓在 RFC-684 提交后（`84fe72f5`）为 607 / 180 / 73 / 25 / 0，恰贴下限（设计门 N1 订正）。

## 2. 测试策略

- **新守卫** `tests/rfc685-review-decision-application-boundary.test.ts`：
  - 落位与分层；语句只在会话与读端口实现里；
  - 事务形状：运行器一处转交、回调内联、错误在回调里；
  - 次序锚点：节点锁在第一个 await 之前、事务里先锁任务、提交后屏障 → 发布；
  - 时钟与 id 个数、错误构造点、RFC-633 的写者键；
  - 迁走的名字各只声明一次（`application/commandEntries.ts:143` 的同名 `submitReviewDecision` 是无关的命令入口，守卫钉住它，设计门 N3）；
  - 负对照。
- **入库黄金**：HEAD 录、候选重放（`tests/rfc685-review-decision-goldens.test.ts`，助手 `tests/helpers/reviewDecisionGoldens.ts`，夹具 `fixtures/rfc685-review-decision-goldens.json`）。
  - 场景：approve（单 / 多文档）、reject、iterate（含重跑与兄弟重置、多文档的兄弟连带）、return-decision、批量评论（含两条超过内联上限的评论）与选择、幂等重放（含批量重放）与冲突、
    旧门补登、过期操作、过期的角色快照、各拒绝分支；设计门定稿 42 个场景、每个引擎 58 次调用（31 次报错、23 个码）。
  - 按 `docs/dev-gotchas.md`「双引擎入库黄金」一节：行差在编号后排序，PostgreSQL 每个场景关 autovacuum，并发读（正文预读的 `Promise.all`）在 PostgreSQL 上按多重集合记，
    连接标签记在 WeakMap 旁表，日志级别钉 info，墙钟遮蔽到 2099。
  - 设计门实测的四条新规矩（S4）：PostgreSQL 运行时为连接记账读时钟（`platform/persistence/postgresqlRuntime.ts:280`），落在并发预读里会挪动窗口边界——记录时钟时去掉调用方在
    `platform/persistence/` 下的读取；内联内容以 Buffer 绑定、`Buffer#toJSON` 先于 JSON replacer 执行——先解码字节再遮蔽，否则 `approval_meta` 的 `decidedAt` 漏进记录；PostgreSQL
    上多重集合里的 id 与摘要先遮蔽再排序，窗口按事件位置而不是语句个数划（文件读在最后一条 SQL 之后）；录完对夹具跑 prettier。
  - 播种避开输出可见的并列（返回决定原因的拼接、锚点并列的评论）。
- **行为套件**（两个引擎）：取决定的 30 个测试文件（`rfc326-*`、`review-decision-full-asserts`、`review-cancel-concurrency`、`review-multidoc*`、`review-iterate-*`、`rfc098`、`rfc131`、
  `rfc142`、`rfc202-*`、`rfc310`、`rfc398`、`lifecycle-*` 等）。时序敏感的四个（`review-cancel-concurrency`、`review-decision-full-asserts`、`review-multidoc`、
  `rfc326-review-decision-transaction`）不以重跑掩盖。
- **随改的锁**：
  - `rfc317` 的两个账本：allowTerminal 计数 2、转移表的两个站点；
  - `rfc633`（五个会话写者按文件登记，§0.4）；`rfc149`（模块加载时读 `review.ts`）；`rfc466`、`rfc676`、`rfc480`（`assertNodeRunSourceTerminationAdmission` 的取用迁走）、`rfc477`；
  - `node-run-mint`、`flag-audit-kind-canonicalization`、`rfc341`、`rfc349-null-ordering-parity`、`rfc099`；
  - `rfc395-wave2-followup-composition`（`:244` 模拟适配对 `'./review'` 的 import，改模拟用例与会话工厂两个模块；设计门 S3）；
  - 删掉回滚计划包装：否则 `unreachable-production-files` 4 → 5，`rfc376` 的 G14 变红（`rfc376-structural-guards.test.ts:167`、`:885-891`；设计门 S3）；
  - 选择语义账本：`planRerun:1` 改指 `application/review/reviewDecision.ts#planRerun:1`，会话的 `familyHistory(...args)` 转交新增一条（先例 `runHistory.ts#familyHistory:1`；设计门 N5）；
  - RFC-624 迁移规则（迁走名字的禁止 import、删掉的包装路径；守卫标题的条数）；RFC-653 下限；guard-manifest（新守卫一行与受影响守卫的行数）。
- **推送的档**：`rfc395-wave2-followup-composition` 与只改 import 的 `rfc395-af2-daemon-wiring`、`rfc395-content-target-runtime`、`rfc398-legacy-run-lineage` 是迁移档文件，推送走
  `mode=full`。
- **测试助手**：测试改取新 helper `tests/helpers/reviewUseCases.ts`（以生产工厂构造、保持旧签名），RFC-686 / 687 沿用。

## 3. 偏离与余项

- 无偏离。
- 余项：
  - RFC-686、RFC-687；提问批；评审、提问与澄清的决定日志一并处理（`humanGateOperationJournal.ts` 的 `*Tx` 接口在 infrastructure，本批经会话成员取用）。
  - 用例取 `platform/persistence/nodeRunLifecycleCore.ts` 的纯判据 `assertNodeRunSourceTerminationAdmission`（叶子文件，只依赖 shared 与领域错误；HEAD 由 `review.ts` 取）。
    位置是历史遗留，分层门不拦；随 task-execution 的节点运行生命周期内核归位再议，本批不挪。
  - 事务里不可达的 `kind: 'replayed'` 分支原样保留（§0.4），没有测试能锁它。

## 4. RFC-294 演进

S15 第六批之一：评审决定进 application；`review.ts` 余派发、路由操作与提示上下文（RFC-686 / 687）。

## 5. 设计门（2026-12-10；派生只读 subagent，只审功能；在 `84fe72f5` 上按整批模拟）

- **结论**：通过，无阻断项；4 条应改与 8 条细项已并入 §0–§3 与模拟补丁（73 个文件：新增 14、删除 1、改 58；+10,791 / −1,980）：
  - S1 §0.4 的 RFC-633 写法会改生产行为（HEAD 的决定不发提示，统计经已提交事件得知；照写每个决定多出提交后的 `changed` 调用）：五个会话写者按文件登记事件，评论插入与删除因此
    留在会话文件，评论存储只放读（§0.3、§0.4）。
  - S2 `rowToReviewComment` 是异步的、读内容列，不能进 domain：拆为 domain 的纯映射与 infrastructure 的读；`parseArchivedComments` 写日志，留在 `review.ts`（§0.3）。
  - S3 §2 漏了两处会红的：`rfc395-wave2-followup-composition` 模拟适配的 `'./review'`；回滚计划包装失去唯一消费者，`unreachable-production-files` 4 → 5 使 G14 变红——删包装、
    路径进 RFC-624 规则（§0.5、§2）。
  - S4 黄金的四条确定性规矩（PostgreSQL 驱动自己的时钟读、Buffer 先解码再遮蔽、多重集合先遮蔽再排序且窗口按事件位置、夹具跑 prettier；§2）。设计门实测：PostgreSQL 驱动的时钟读
    使 HEAD 自比失败一次（C04）。
  - 细项：§1 的裸 `Error` 是 2 个、RFC-653 计数订正（N1）；事务里的重放分支不可达、原样保留（N2，§0.4、§3）；同名的 `commentEntries.submitReviewDecision` 由守卫钉住（N3）；
    决定的读者构造前移到锁之前、不可观察（N4，§0.2）；选择语义账本多一条转交（N5）；行类型的 `contentInlineBytes` 取 `Buffer | null`（N6）；`rfc480`、RFC-624 标题与
    guard-manifest 随改（N7）；节点锁与正文读取各立端口文件（N8，§0.5）。
- **对拍**（经 `createReviewDecisionCommand(...).submit`，套件独有的分支经旧签名；逐条语句比对，外加锁、端口调用及其位置、决定日志、内容存储、时钟与 id、行、已提交事件、应答、日志）：
  每个引擎 42 个场景、58 次调用（31 次报错、23 个码），0 差异。SQLite 2,891 条语句、114 次 `BEGIN IMMEDIATE`、105 / 9 次 COMMIT / ROLLBACK；PostgreSQL 17.12 3,777 条（池上 446、
  事务连接上 3,331、保留连接 0）、118 次 BEGIN（77 次 repeatable read read only）、109 / 9 次 COMMIT / ROLLBACK、0 次可串行化重放。两个引擎相同的旁路事件：节点锁 58 次（1 次查不到
  运行）、参与者调用 426 次、决定日志 30 / 32 / 26 / 28 / 28 次（最新修订号 / begin / mark / commit / complete）、正文读 67 次、提交屏障与发布各 24 次、任务事实汇点 55 次、
  collaboration 事实提示 0 次、时钟 134 次、id 111 次、行 +623 / −174、日志 0 行。夹具稳定性：SQLite 15 / 15，PostgreSQL 四路并行 12 / 12、`autovacuum_naptime=1s` 下 2 / 2。
- **行为套件**（两个引擎）：HEAD 72 个文件 957 个用例 0 败；候选 74 个文件 1,053 个用例 0 败（含 RFC-681～684 的黄金，回放不变）；时序敏感的四个套件两次都首跑即过。
- **门的计数（HEAD → 候选）**：RFC-653 607 / 180 / 73 / 25 → 609 / 186 / 75 / 25（0 条发现，下限收紧）；RFC-673 单例 235 不变、站点相同；RFC-662 构造点 2,472 不变、预言零漂移
  （`review.ts` 50 → 26，`reviewDecision.ts` 23 个加 2 个裸 `Error`，`reviewDocumentBodies.ts` 1 个）；`architecture-report --gates` 两边退出 0、JSON 一致（模块分层、`backend-value-scc`、
  `repo-value-scc`、`context-value-sccs`、application 直接副作用文件、legacy、`export *` 都是 0，不可达生产文件 4）；RFC-624 规则 45 → 46；guard-manifest 481 → 482；depcheck
  4,991 → 4,999 个模块 0 违例；`lint:promises`、tsgo、eslint（67 个 TS 文件）、prettier（70 个文件）无问题。启动的静态闭包两边都是 3,321 个模块，`review.ts` 与新文件都不在其中。
- **后端全量**（SQLite、`--isolate --randomize`、四路，提交后的副本）：3,358 个文件、28,561 个用例，28,415 过 / 144 跳 / 2 败：`rfc321` 是环境原因（副本没有 git 历史）；`rfc167`
  “dw-confirm approve” 在负载 15～20 下撞上自己 5 秒的 `settleTask` 墙钟期限，与评审决定无关，事后单跑（不作掩盖）候选与 HEAD 都是 29 / 29。全量在最后几处守卫、黄金与两处注释改动之前
  跑，这些改动经定向复核 233 / 233 与最终的行为套件。
- **变异**（45 个，全部过类型检查）：加上守卫与黄金，45 个全部在推送 CI 上被抓；只靠既有测试抓 12 个。首轮变异找出的缺口已补：M42（释放行逆序）谁都没抓，M13、M38 各只有一个测试抓——
  补了两条超过内联上限的评论、多文档的兄弟连带（R06）、过期的角色快照（A07）与一次批量重放。只在守卫上被抓的：M07（回调拆开，嵌套事务并入外层，不可观察）、M24（延迟 import 改静态）、
  M29（去重的正文读改串行，在录到的世界上等价）。黄金的 PostgreSQL 半边与守卫不在推送的 PostgreSQL 清单上，照 RFC-681 / 683 / 684 在夜间跑。
- **模拟相对设计的偏离**（已并入上文）：RFC-633 由提示改为按文件登记事件；评论存储只放读；评论映射拆在 domain 与 infrastructure；删回滚计划包装；选择语义账本的转交条目；节点锁与正文
  读取各立端口文件；决定日志每笔事务在会话工厂里建一次（无状态）；黄金去掉 PostgreSQL 驱动的时钟读；两处过时的源码注释（`nodeRunWorkspaceRollback.ts`、`rerunLedger.ts`）随改。
