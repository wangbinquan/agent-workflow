# RFC-687 设计：评审派发的用例归位 application

落点：collaboration 的 `application/review/`（用例）、`application/ports/`（会话、运行器、读端口与依赖）、`domain/`（纯规则）、`infrastructure/review/`（会话、运行器与读端口的实现）。
RFC-294 S15 第六批之三。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **范围**：`review.ts` 在 RFC-685、RFC-686 之后余下的派发一族（`dispatchReviewNode` 与 `pickFreshestReviewRun`、`loadUpstreamPortKind`、文档版本创建等助手），约 1.3k 行；
   `review.ts` 删除、不留转出。测试改取 RFC-685 的 `tests/helpers/reviewUseCases.ts`，本批补派发的包装。
2. **形状**：
   - **锁**：任务键 FIFO（`withTaskReviewMutationLock`）经锁端口，取锁位置同 HEAD（`:378`）。
   - **快照读**（T1 `:484-501`）取快照运行器，内联转交 HEAD 的 `snapshotRead`，回调内的读是会话成员。
   - **三笔写事务**（T2 `:741-893`：刷新 / 复用待决 / 铸新三支，`review-refresh-stale` 的 409 在回调里；T3 `:1010-1031`；T4）取事务内会话：运行器内联转交 `withTaskExecutionWrite`，
     会话成员各为 HEAD 的一次调用（围栏照 HEAD：T2 带 `now`，T3 / T4 不带），回调由 application 内联写。
   - **开门**：准备 → 停门 → 收尾（`:917-973`）。停门取 RFC-684 的 `HumanGateParkPort`（infrastructure 以 HEAD 的入参对象调 `parkPreparedHumanGate`）；准备与收尾的命令上下文由依赖里的
     工厂在 HEAD 的位置造出（今天每次派发造两次，原样）。
   - **其余端口**：根句柄上的读取读端口（一成员一条 HEAD 语句，交回查询本身）；产物读取、文档文件写入、铸行经端口；提交后的信号与发布照 HEAD 的位置。
   - **延迟 import**：运行期机制适配的派发载入（`collaborationRuntimeMechanics.ts:52`）照旧延迟，只延迟一个 import——静态绑定用例与依赖工厂的入口（RFC-685 实现门 N1：两个顺序的延迟 import 让用例晚几个微任务轮次才开始，锁与写的时序与 HEAD 不同）；评审只经延迟 import 载入，这里的延迟守载入时机。
3. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；
   - 文档版本的创建先写文件、再取 id 与时钟（`:1353-1356`）；
   - 两处自动批准的分支逐字随迁，不合并；
   - 错误构造点与 11 个派发结果码原样（RFC-662 按码计）；
   - RFC-633：照 HEAD 的位置与次数发提示——`createDocVersion` 插入之后在根句柄上一次（`:1400`）、`dispatchReviewNodeUnlocked` 空源刷新的事务里一次（`:797`），由做这次写的成员调用；
     不给别的写加提示（RFC-685 设计门 S1：HEAD 经已提交事件得知的写，加提示会改生产行为）；
   - 行类型取 RFC-685 的结构化行类型；不加模块级状态（RFC-673）。
4. **删文件连带**：`rfc149` 在模块加载时读 `review.ts`；`rfc395-n-oracle-equivalence:476-479` 要一条以 `/review.ts` 结尾的账本路径；选择语义账本的 `pickFreshestReviewRun:1`、`:2`
   改指新文件——设计门逐条定改法。
5. **文件布局**（设计门定稿）：

   | 文件                                                 | 内容                                                       |
   | ---------------------------------------------------- | ---------------------------------------------------------- |
   | `application/review/reviewDispatch.ts`（新）         | 派发、最新评审运行的挑选、上游端口种类、文档版本创建的编排 |
   | `application/ports/reviewDispatch.ts`（新）          | 会话、运行器、读端口、依赖                                 |
   | `infrastructure/review/reviewDispatchStore.ts`（新） | 运行器、会话与读端口的实现（语句逐字）、依赖工厂           |
   | `infrastructure/review.ts`                           | 删除                                                       |
   | `collaborationRuntimeMechanics.ts`                   | 派发改取入口（只延迟它一个，入口静态取用例与依赖工厂）     |
   | `taskRepair.ts`、评审节点执行器                      | 改取新位置                                                 |

## 1. 盘点（HEAD `d2deb49c`，调研；`review.ts` 此后未变，RFC-686 提交后由设计门复核行号）

- 入口 `dispatchReviewNode` `:374-379`（体 `:381-1273`）；调用方 `collaborationRuntimeMechanics.ts:51-64`（延迟 import `:52`）→ task-execution `CollaborationRuntimeMechanics.dispatchReviewNode`；
  `humanGateNodeExecution.ts:40-41` → `reviewNodeExecutor.ts:10`；`taskRepair.ts:1039`；bootstrap 装配 `daemonModules/taskExecution.ts:428`。助手 `pickFreshestReviewRun` `:267-278`、
  `loadUpstreamPortKind` `:4656-4698`。
- 事务：锁 `:378`；T1 `snapshotRead` `:484-501`；T2 `withTaskExecutionWrite` `:741-893`（`ConflictError('review-refresh-stale')` 在回调里 `:772`，信号 `:797`）；准备 → 停门 → 收尾
  `:917-973`；T3 `:1010-1031`；T4。
- 错误：派发 1 个构造点与 11 个结果码。RFC-673 无条目。表全属 collaboration。
- 测试：取派发的 13 个文件；锁 18 处——`rfc633`（2 个写者键）、选择语义账本（`pickFreshestReviewRun:1`、`:2`）、`rfc395-n-oracle-equivalence:476-479`、`rfc476`（任务锁）、
  `rfc333-human-gate-source-locks:150-167`、`rfc370:621-639`、`rfc526:82, :288-289, :402-408`、`rfc193:454, :479-482`、`rfc395-a3-site-regressions:240-262`、`rfc395-content-boundary:38`、
  `review-dispatch-cci:59-67, :508-529`、`rfc395-o2:25, :51`、`rfc493:30, :243-261`、`clarify-review-enqueue-distill:187-206`、`rfc341:171-183`，以及 `rfc149`（加载时读文件）。

## 2. 测试策略

- **新守卫** `tests/rfc687-review-dispatch-application-boundary.test.ts`：落位（`review.ts` 不在、无转出）；分层；语句只在会话、运行器与读端口；回调内联、运行器一处转交；锁的位置；
  围栏带不带 `now` 的位置；准备 → 停门 → 收尾的次序；文档版本先写文件后取号；时钟与 id 个数；错误构造点与结果码；RFC-633 的写者键；适配的延迟 import；负对照；语料下限与
  guard-manifest 一行。
- **入库黄金**（HEAD 录、候选重放）：首次派发、刷新、复用待决、旧刷新的 409、上游缺失、两处自动批准、修复路径的派发、多文档。按 RFC-681 §7 / 682 §7 / 683 §7：行差在 id 编号之后排序；
  PostgreSQL 每个场景前关 autovacuum、不跑 `ANALYZE`；并发读按多重集合；记每条语句跑在哪个连接上；夹具不造 `ORDER BY … LIMIT 1` 的平局；文件写入在临时目录、跑完清理。
- **行为套件**（两个引擎）：取派发的 13 个文件与评审、修复、任务执行的相关套件；时序敏感的（`review-cancel-concurrency` 等）不以重跑掩盖。
- **随改的锁**：§1 的 18 处与 `rfc149`；RFC-624 迁移规则（`oldPaths` 加 `review`）；RFC-653 下限按实测收紧；guard-manifest（新守卫一行、受影响守卫的行数）。

## 3. 偏离与余项

- 无偏离。
- 余项：两处自动批准分支的合并（逐字随迁，另行处理）；评审、提问与澄清的决定日志仍经会话成员取用 infrastructure 的 `*Tx` 接口（三者一并处理）。

## 4. RFC-294 演进

S15 第六批之三：评审派发进 application，`review.ts` 删除；collaboration 的评审在 infrastructure 只剩端口实现。S15 的评审一族收口。

## 5. 设计门（待做；排在 RFC-684 与 RFC-686 提交之后）
