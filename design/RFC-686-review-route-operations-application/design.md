# RFC-686 设计：评审路由操作与重跑提示上下文的用例归位 application

落点：collaboration 的 `application/review/`（用例）、`application/ports/`（读端口、会话、运行器与依赖）、`infrastructure/review/`（读端口与会话的实现、徽标读模型）。
RFC-294 S15 第六批之二。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **范围**：`review.ts` 里经路由操作适配与运行期机制的提示上下文走到的全部用例（读 6 个、徽标 1 个、评论 3 个与可写判定、选择 1 个、提示上下文 2 个），约 1.5k 行；三个死导出删除。
   `review.ts` 只余派发一族（RFC-687 迁走并删文件）。测试改取 RFC-685 的 `tests/helpers/reviewUseCases.ts`（以生产工厂构造、保持旧签名），本批补包装。
2. **形状**：
   - **读端口**（根句柄，一成员一条 HEAD 语句或一次 task-execution 参与者调用，交回查询本身）：列表、详情、版本、文档详情、轮次与提示上下文的读取；行到 DTO 的映射用 RFC-685 抽进 domain 的
     行映射；正文读取用 RFC-685 抽出的正文端口，两种读者构造原样（默认读者不含内容存储）。`getReviewDetail` 里两次相同的 `listDefinitionContexts` 读（`:1937`）各是一次成员调用，不合并。
   - **评论与选择的事务**：增（`:2323-2368`，无任务锁）、改（`:2488-2535`，先锁任务再锁聚合根、404 在回调里）、删（`:2600-2636`，404 在回调里、回调里取 `ulid(now)`）、选择
     （`:4161-4192`，回调里取 `ulid(now)`）取事务内会话：运行器内联转交 HEAD 的原语（设计门按 HEAD 逐笔确认是 `transaction` 还是 `withTaskExecutionWrite`），会话成员各为 HEAD 的
     一次调用，回调由 application 内联写、错误在回调里抛。评论语句取 RFC-685 的评论存储。
   - **锁**：RFC-685 的节点键锁端口（调用时查运行所属任务，再进任务的 FIFO），在用例的第一个 await 之前取得；查不到运行的 404 留在锁的实现里。
   - **徽标**：`countPendingReviews` 是一条计数语句、没有判定，作为读模型留在 infrastructure，单独成文件（`humanGateBadges.ts` 改取它）。
   - **提示上下文**：`buildReviewPromptContext` 与 `buildSiblingOutputsBlock` 进 application，读经读端口；运行期机制适配的那一处仍只延迟一个 import：载入一个入口，它静态取用例与读端口工厂、在同一调用里造读端口并进用例（RFC-685 实现门 N1：两个顺序的延迟 import 让用例晚几个微任务轮次才开始，锁与写的时序与 HEAD 不同）。
   - **延迟 import**：`review.ts` 只经三处适配的延迟 import 载入，这里的延迟确实守载入时机（RFC-689 调研核对：澄清、看板、派发的延迟不守，评审的守）；迁到 application 之后，每处仍只延迟一个 import——静态绑定用例与
     依赖工厂的入口（RFC-685 实现门 N1：两个顺序的延迟 import 让用例晚几个微任务轮次才开始，锁与写的时序与 HEAD 不同）。
3. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；`Promise.all` 的正文读（`:2048`）按 HEAD 的开始次序；`listReviewSummaries` 的主体读一次、不分块（`:1686-1688`）；
   - 输出里可见的并列次序原样：`/versions` 的并列（`:1986`）、锚点并列的评论（`:2047`）、并列中的代表行（`:1648-1655`、`:1704-1709`、`:1888`）；
   - 时钟与 id 的位置（删评论与选择在回调里的 `ulid(now)`）；错误构造点原样（评论与选择 21、读 4、正文读取 1；RFC-662 按码计）；
   - RFC-633：HEAD 的四个写者（增 / 改 / 删评论、选择）不发提示，统计经同一事务追加的已提交事件得知（`appendReviewCommentsChangedCommittedEvent`、
     `appendReviewSelectionChangedCommittedEvent`）；迁出后写表的会话成员在账本里按文件登记为对应事件，不加 `collaborationFactsChangedAfterCommit` 调用（RFC-685 设计门 S1 的做法：
     照抄“自己调”会给每次写多出提交后的 `changed` 调用）；
   - 行类型：application 不取 `PersistenceTables`，取 RFC-685 的结构化行类型；不加模块级状态（RFC-673）。
4. **文件布局**（设计门定稿）：

   | 文件                                                | 内容                                                           |
   | --------------------------------------------------- | -------------------------------------------------------------- |
   | `application/review/reviewQueries.ts`（新）         | 列表、详情、版本、文档详情、轮次、正文读取                     |
   | `application/review/reviewComments.ts`（新）        | 增 / 改 / 删评论、可写判定、选择                               |
   | `application/review/reviewPromptContext.ts`（新）   | 重跑提示上下文与兄弟输出块                                     |
   | `application/ports/reviewRouteOperations.ts`（新）  | 读端口、会话与运行器、依赖                                     |
   | `infrastructure/review/reviewRouteStore.ts`（新）   | 读端口、会话与运行器的实现（语句逐字）、依赖工厂               |
   | `infrastructure/review/pendingReviewCount.ts`（新） | 徽标计数（逐字）                                               |
   | `review.ts`                                         | 删去本批各族与三个死导出，只余派发                             |
   | `collaborationRouteOperations.ts`                   | `reviews.*` 改取入口（只延迟它一个，入口静态取用例与依赖工厂） |
   | `collaborationRuntimeMechanics.ts`                  | 提示上下文改取入口（只延迟它一个）                             |

## 1. 盘点（HEAD `d2deb49c`，调研；`review.ts` 此后未变，RFC-685 提交后由设计门复核行号）

- 入口与调用方：路由操作适配 `collaborationRouteOperations.ts:58-143` 的 10 个成员（延迟 import `:35`，`rfc349-collaboration-route-operations:70` 钉着这个字符串）；
  运行期机制 `:129-140` → `agentNodeExecution.ts:160` → `runAgentSingleNode.ts:135`；徽标 `humanGateBadges.ts:20`。
- 事务：评论三笔（T5 `:2323-2368`、T6 `:2488-2535`、T7 `:2600-2636`）、选择一笔（T10 `:4161-4192`）；锁 `:2261`、`:2411`、`:2547`、`:4124`。读无事务。
- 错误：评论与选择 21、读 4、正文读取 1；提示上下文无。RFC-653：本批 4 个内联作用域。RFC-673 无条目。表全属 collaboration。
- 测试：取这些函数的 15 个文件；锁 8 处——`rfc633`（4 个写者键）、`rfc476:333-338`（节点锁）、`rfc483:211-216, :328-339`、`rfc319-task27:199-205`、
  `rfc349-collaboration-route-operations:70`。

## 2. 测试策略

- **新守卫** `tests/rfc686-review-route-operations-application-boundary.test.ts`：落位（迁走的名字不在 `review.ts`、无转出、死导出不在）；分层；语句只在读端口、会话、评论存储与徽标
  读模型；回调内联、运行器一处转交；节点锁在第一个 await 之前；时钟与 id 个数；按函数的错误构造点；RFC-633 的写者键；两处适配的延迟 import；负对照；语料下限与 guard-manifest 一行。
- **入库黄金**（今天没有评审读与评论的黄金；HEAD 录、候选重放）：列表（各状态、多文档、并列）、详情、版本（并列）、文档详情、轮次、正文读取（缺正文的 404）；评论增 / 改 / 删
  （各 404、不可写的轮次、锚点）；选择；提示上下文（有无兄弟输出）。按 RFC-681 §7 / 682 §7 / 683 §7：行差在 id 编号之后排序；PostgreSQL 每个场景前关 autovacuum、不跑 `ANALYZE`；
  并发读按多重集合；记每条语句跑在哪个连接上；夹具不造 `ORDER BY … LIMIT 1` 的平局；输出里可见的并列次序两个引擎各录一份，播种按预期次序。
- **行为套件**（两个引擎）：取这些函数的 15 个文件与评审路由、MCP 的测试；时序敏感的不以重跑掩盖。
- **随改的锁**：§1 的 8 处；RFC-624 迁移规则（迁走名字的禁止 import）；RFC-653 下限按实测收紧；guard-manifest（新守卫一行、受影响守卫的行数）。

## 3. 偏离与余项

- 无偏离。
- 余项：派发（RFC-687，届时删 `review.ts`）；徽标计数作为读模型留在 infrastructure（一条语句、无判定，不算用例）。

## 4. RFC-294 演进

S15 第六批之二：评审的读、评论、选择与提示上下文进 application；`review.ts` 只余派发（RFC-687）。

## 5. 设计门（待做；排在 RFC-685 与 RFC-688 提交之后）
