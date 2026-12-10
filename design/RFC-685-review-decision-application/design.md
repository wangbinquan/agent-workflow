# RFC-685 设计：评审决定的用例归位 application

落点：collaboration 的 `application/review/`（用例）、`application/ports/`（会话、运行器、读端口与依赖）、`domain/`（纯规则、结构化行类型与行映射）、`infrastructure/review/`
（会话与读端口实现、评论语句、正文读取）。RFC-294 S15 第六批之一。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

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
     - 会话成员各为 HEAD 的一次调用：锁任务、运行与任务的实时读、成员判定、旧门修订号补登的 begin / commit / complete、决定日志 begin / mark / accept / commit / complete、
       选择更新、评论候选读与插入、文档归档与评论删除、内容释放、返回决定读、输出写、转移、上游取消与铸行、兄弟重置、门投影读、已提交事件。读成员返回查询本身。
     - 回调由 application 内联写，所有错误在回调里抛。
   - **准备**：根句柄上的读取 RFC-675 的读端口（一成员一条 HEAD 语句）；`planRerun` 里的快照读取快照运行器（内联转交 HEAD 的 `snapshotRead`）；工作区回滚计划经既有的
     application 函数 `prepareWorkspaceRollbackPlan` 与 git 检查端口。
   - **锁**：节点键锁端口，语义同 `withReviewNodeMutationLock`（调用时查运行所属任务，再进任务的 FIFO），在用例的第一个 await 之前取得（`review-cancel-concurrency` 依赖）。
     查不到运行的 404 留在锁的实现里（`reviewMutationLock.ts:44`），不是 `review.ts` 的构造点。
   - **提交后**：提交屏障与提交后发布是用例依赖的两个成员、由 infrastructure 转交（RFC-683 定稿的形状：它没有立独立端口，屏障与发布是其依赖的成员），本 RFC 在自己的依赖上同形照做。
   - **类型**：`HumanGateTaskLockPort` 与 `ReviewUpstreamAgentPort` 留在 `composition/required-ports.ts`，application 只取类型（与 RFC-682 的 `TaskNodeRunClarifyNavPort` 同一做法）；
     决定日志的 `*Tx` 接口在 infrastructure（`humanGateOperationJournal.ts:84-150`），经会话成员取用，不搬。
3. **共享抽取**（供 RFC-686 / 687）：
   - `doc_versions` 与 `review_comments` 的结构化行类型进 domain，infrastructure 加类型级检查（RFC-681 的做法）；`DocVersion` 不带 `roundGeneration`，行类型不改它。
   - 行映射（`rowToDocVersion`、`rowToReviewComment`）进 domain。
   - 正文读取拆为端口，两种读者构造原样：`readDocVersionBody` 的默认读者不含内容存储（`:1537-1540`），决定构造的含（`:2717-2725`）。
   - 评论语句进 infrastructure 的评论存储。
4. **不变量**（实现与守卫都按这个写）：
   - 每条语句逐字；决定一笔事务、回调内联、错误在回调里抛；准备阶段的拒绝都在任何写之前；提交屏障 → 发布在运行器返回之后。
   - 锁：节点锁在第一个 await 之前；事务里先锁任务。
   - 时钟与 id：
     - `decidedAt` 一次（`:3225`），`operationId = ulid(decidedAt)`（`:3264`）；
     - 重跑计划里每个节点一次 `ulid()`（`:4057`），旧门补登 `ulid(now)`（`:3009`）；
     - 批量评论每条一次 `ulid()` 与 `Date.now()`（`:3441-3442`）；
     - 上游取消与兄弟重置的 `Date.now()`（`:3603`、`:3660`）。
   - 错误构造点原样（决定族 23 个；RFC-662 按码计），不合并成助手。
   - `allowTerminal` 两处（`rfc317` 的账本）与转移表预言的两个站点改指新文件。
   - RFC-633 信号：写表的会话成员自己调 `collaborationFactsChangedAfterCommit`（守卫按函数名锁）。
   - 行序：无 `ORDER BY` 的读逐字保留，不加排序。这些读包括 `planRerun` 里喂 `familyHistory` 绑定值的 `listWithCheckpoints`、评论候选、内容释放的 `IN` 列表。
5. **文件布局**（设计门定稿）：

   | 文件                                                   | 内容                                               |
   | ------------------------------------------------------ | -------------------------------------------------- |
   | `domain/reviewDocumentRows.ts`（新）                   | 结构化行类型与行映射                               |
   | `domain/reviewDecisionRules.ts`（新）                  | 评论渲染、决定载荷规范化、归档评论解析等纯规则     |
   | `application/review/reviewDecision.ts`（新）           | 决定用例、批准计划、重跑计划、重放、旧门补登、准入 |
   | `application/ports/reviewDecision.ts`（新）            | 会话、运行器、读端口、依赖                         |
   | `infrastructure/review/reviewDecisionSession.ts`（新） | 运行器、会话与读端口实现（语句逐字）               |
   | `infrastructure/review/` 下的评论存储与正文读取（新）  | 供后两批复用                                       |
   | `review.ts`                                            | 删去决定族，余下改取抽出的部分                     |
   | `reviewDecisionCommand.ts`                             | 改取 application 的用例，用例与工厂都延迟 import   |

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
  `readReviewWorkflowSnapshot` 1、`planRerun` 1），另有 3 个裸 `Error`。
- RFC-653：本族 2 个作用域（`:3314` 的 transaction、`:4034` 的 snapshotRead）；全仓 604 / 171 / 70 / 25 / 0，恰贴下限。

## 2. 测试策略

- **新守卫** `tests/rfc685-review-decision-application-boundary.test.ts`：
  - 落位与分层；语句只在会话与读端口实现里；
  - 事务形状：运行器一处转交、回调内联、错误在回调里；
  - 次序锚点：节点锁在第一个 await 之前、事务里先锁任务、提交后屏障 → 发布；
  - 时钟与 id 个数、错误构造点、RFC-633 的写者键；
  - 负对照。
- **入库黄金**：HEAD 录、候选重放。
  - 场景：approve（单 / 多文档）、reject、iterate（含重跑与兄弟重置）、return-decision、批量评论与选择、幂等重放与冲突、旧门补登、过期操作、各拒绝分支。
  - 按 RFC-681 §7：行差在编号后排序，PostgreSQL 每个场景关 autovacuum；按 RFC-682：PostgreSQL 上并发读保留多重集合。
  - 播种避开输出可见的并列（返回决定原因的拼接、锚点并列的评论）。
- **行为套件**（两个引擎）：取决定的 30 个测试文件（`rfc326-*`、`review-decision-full-asserts`、`review-cancel-concurrency`、`review-multidoc*`、`review-iterate-*`、`rfc098`、`rfc131`、
  `rfc142`、`rfc202-*`、`rfc310`、`rfc398`、`lifecycle-*` 等）。时序敏感的四个（`review-cancel-concurrency`、`review-decision-full-asserts`、`review-multidoc`、
  `rfc326-review-decision-transaction`）不以重跑掩盖。
- **随改的锁**：
  - `rfc317` 的两个账本：allowTerminal 计数 2、转移表的两个站点；
  - `rfc633`；`rfc149`（模块加载时读 `review.ts`）；`rfc466`、`rfc676`、`rfc480`、`rfc477`；
  - `node-run-mint`、`flag-audit-kind-canonicalization`、`rfc341`、`rfc349-null-ordering-parity`、`rfc099`；
  - 选择语义账本（`planRerun:1`）；RFC-624 迁移规则（迁走名字的禁止 import）；RFC-653 下限；guard-manifest。
- **测试助手**：测试改取新 helper `tests/helpers/reviewUseCases.ts`（以生产工厂构造、保持旧签名），RFC-686 / 687 沿用。

## 3. 偏离与余项

- 无偏离。
- 余项：RFC-686、RFC-687；提问批；评审、提问与澄清的决定日志一并处理（`humanGateOperationJournal.ts` 的 `*Tx` 接口在 infrastructure，本批经会话成员取用）。

## 4. RFC-294 演进

S15 第六批之一：评审决定进 application；`review.ts` 余派发、路由操作与提示上下文（RFC-686 / 687）。

## 5. 设计门（待做；排在 RFC-683 提交之后）
