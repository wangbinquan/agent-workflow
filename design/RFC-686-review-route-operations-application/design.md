# RFC-686 设计：评审路由操作与重跑提示上下文的用例归位 application

落点：collaboration 的 `application/review/`（用例）、`application/ports/`（读端口、会话、运行器与依赖）、`infrastructure/review/`（读端口、会话与运行器的实现、两个入口、徽标读模型）。
RFC-294 S15 第六批之二。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿，§5）

1. **范围**：`review.ts` 里经路由操作适配与运行期机制的提示上下文走到的全部用例——读 5 个（列表、详情、版本、文档详情、轮次）、徽标计数 1 个、评论 3 个与可写判定、选择 1 个、
   提示上下文 2 个（重跑提示上下文与兄弟输出块），约 1.5k 行；`review.ts` 从 2,957 行减到 1,425 行，只余派发一族（RFC-687 迁走并删文件）。
   - **正文读取不在本批**：RFC-685 已把它移到 `infrastructure/review/reviewDocumentBodies.ts`、端口 `application/ports/reviewDocumentBodies.ts`；它读本地文件与内容存储，留在
     infrastructure，用例取那个端口（设计门 S2）。
   - **三个只在文件内用的导出去掉 `export`，不删**（设计门 S1：调研说的“无调用方”只看了文件外）：`getDocVersion`（`:1879`，唯一调用方文档详情 `:1908`）与
     `selectPendingDocVersion`（`:2156`，唯一调用方增评论 `:2192`，含 21 个构造点里的 3 个）随调用方进 application 作私有助手，语句成为读端口成员 `document`、`pendingRunDocuments`；
     `docVersionRelativePath`（`:155`，派发的 `createDocVersion` `:1253` 调它）随派发留在 `review.ts`、不再导出（RFC-687）。三者在 HEAD 都没有文件外的调用方与测试。
   - 测试改取 RFC-685 的 `tests/helpers/reviewUseCases.ts`（以生产工厂构造、保持 HEAD 签名），本批补 10 个包装；徽标计数从新文件直接取。
2. **形状**（设计门按整批模拟定稿）：
   - **读端口** `ReviewRouteReads`（根句柄，20 个成员，一成员一条 HEAD 语句或一次 task-execution 参与者调用，交回查询本身）：三种列表读（待审、全部、最新 N 条）、运行的派发事实、
     任务定义（列表保留的五列）、主体投影、运行的文档、版本、运行的待审文档、单个文档、历史里的运行、评审运行、任务定义上下文、任务状态、文档评论（RFC-685 的评论存储）、
     评论行到 DTO（读内容列）、单条评论，提示上下文的三条（上游最近的用户决定、某轮被重跑的文档、端口最新文档）。行到 DTO 的映射用 RFC-685 抽进 domain 的行映射。
   - **运行器与会话**：HEAD 的四笔事务（增 `:2207-2252`、改 `:2372-2419`、删 `:2484-2520`、选择 `:2575-2606`）都是 `databaseSessionFor(db).transaction`，没有
     `withTaskExecutionWrite`。运行器 `ReviewRouteTransactions` 只一个成员，内联转交它并在该事务上开会话；会话 `ReviewRouteSession` 10 个成员，各为 HEAD 回调里的一次调用：任务锁
     （task-execution 人工门持久化参与者的 `lockTask`）、评论的聚合根锁（`engineOf(tx).lockAggregateRoot`）、当前评论读、释放评论内容、插评论（`async`，先内容列后行，HEAD 的两次 await）、
     改评论文本（`async`，同上）、删评论、改选择（连同清掉继承的过期标记）、两种已提交事件的追加。四个回调由 application 内联写、错误在回调里抛。
   - **依赖拆两份**（设计门 S5）：`appHome` 随每个请求来，只有详情、文档详情、轮次与增评论读正文；一份含 `bodies` 的依赖会让列表、版本、改、删与选择凭空要一个 `appHome`。因此
     `ReviewRouteDependencies` 为 `{ lock, reads, transactions, publishAfterCommit }`，`ReviewDocumentBodyDependencies` 为 `{ bodies }`——按请求以该请求的 `appHome` 与路由操作拿到的读者
     构造（没有读者时用正文读取自己的默认读者，与 HEAD 相同，默认读者不含内容存储）；提示上下文取 `ReviewPromptContextDependencies` `{ reads, upstreamAgents }`。
   - **锁**：RFC-685 的节点键锁端口（`createReviewNodeMutationLock({ db, taskExecutionParticipants })`，调用时查运行所属任务，再进任务的 FIFO）。四个写的导出函数体只有
     `return dependencies.lock.serialize(nodeRunId, () => …Unlocked(...))`，锁在第一个 await 之前请求；查不到运行的 404 留在锁的实现里。增评论只取节点锁、事务里不取任务锁；
     改与删在事务里先取任务锁、再取评论锁。
   - **入口与延迟 import**（设计门 S3）：`review.ts` 只经三处适配的延迟 import 载入，这里的延迟确实守载入时机（RFC-689 调研核对：澄清、看板、派发的延迟不守，评审的守）。迁走之后
     每处仍只延迟一个 import（RFC-685 实现门 N1：两个顺序的延迟 import 让用例晚几个微任务轮次才开始，锁与写的时序与 HEAD 不同）：
     - 路由适配的 `reviews.*` 载入 `infrastructure/review/reviewRouteEntry.ts`：9 个函数，各是一个用例与依赖工厂的同步绑定，不 await；
     - 徽标：今天路由适配的徽标读模型（`collaborationRouteOperations.ts:63-67`）为了计数把整个 `review.ts` 延迟载入。计数自成 `infrastructure/review/pendingReviewCount.ts`，由徽标读模型
       单独延迟载入（与 HEAD 一样一次 await，不进启动的静态闭包；静态 import 会给闭包加一个模块）。`application/humanGateBadges.ts` 不改——它是 application，取的是
       `HumanGateBadgeReadModel` 端口；
     - 运行期机制的 `buildReviewPromptContext` 载入 `infrastructure/review/reviewPromptContextEntry.ts`（1 个函数），载入后立即调用。
     - 入口本身没有静态取用者，第一次调用时载入（RFC-688 设计门细项 2）；路由入口第一次载入时比启动闭包多带约 9 个模块，提示上下文入口约 6 个。
   - **类型**（设计门 N2、N3）：迁走的名字各只声明一次。HEAD 的 `ListReviewSummariesFilter` 与路由合同的 `ListReviewSummariesInput`、`ReviewCommentAuthz` 与
     `ReviewCommentWriteAuthority` 逐键相同，用例取合同的，两个重复类型退役。HEAD 的提示上下文不读 `appHome`（`void appHome`），用例去掉这个参数，测试助手保留 HEAD 签名。
     application 的事件入参（`ReviewCommentsChangedEvent`、`ReviewSelectionChangedEvent`）由 domain 类型拼出（infrastructure 的事件入参类型不能进 application）。
3. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`、不改 `LIMIT`；评论文本的 `Promise.all`（`:1932`）按 HEAD 的开始次序；
   - 分块（设计门 N1）：列表的 `doc_versions` 主读与主体投影各一条语句，不分块；运行的派发事实与任务定义两读照 HEAD 用 `chunkedAll`（每块 500），分块留在 infrastructure 的成员里，
     application 不取 `sqlChunk`；
   - 详情的读次序原样，含两次相同的定义上下文读（`:1762`、`:1826`，各是一次成员调用，不合并）；
   - 输出里可见的并列次序原样：列表的新者在前与代表行、`/versions` 的并列、锚点并列的评论、详情的代表行；
   - 时钟与 id 的位置：增评论 `ulid()` 后 `Date.now()`，都在事务前；改评论 `Date.now()` 与 `ulid(now)` 都在事务前；删评论与选择 `Date.now()` 在事务前、`ulid(now)` 在回调里；
   - 错误构造点原样：评论与选择 21（application `reviewComments.ts`）、读 4（`reviewQueries.ts`），正文读取的 1 个仍在 `reviewDocumentBodies.ts`；RFC-662 按码计，`review.ts` 26 → 1
     （派发的 `ConflictError` `:679`；`:887` 的裸 `Error` 不计）。事务里唯一的拒绝是改与删的 `review-comment-not-found`（根句柄读之后评论在事务前消失），在内联回调里抛，事务回滚；
   - RFC-633：HEAD 的四个写者不发提示，统计经同一事务追加的已提交事件得知（`appendReviewCommentsChangedCommittedEvent`、`appendReviewSelectionChangedCommittedEvent`）。迁出后写在会话
     成员里，账本对会话成员只能按文件登记为对应事件（`event(…, 'file')`，比 HEAD 的按函数弱）；新守卫补上：每次写之后同一回调里紧跟它的事件追加。不加
     `collaborationFactsChangedAfterCommit` 调用（RFC-685 设计门 S1 的做法）；
   - 行类型：application 不取 `PersistenceTables`，取 RFC-685 的 `ReviewDocumentRow` 与 `ReviewCommentRow`；不取实时类型与事务原语；不加模块级状态（RFC-673 普查 235 不变）。
4. **文件布局**（设计门定稿）：

   | 文件                                                      | 内容                                                                                                                                       |
   | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
   | `application/ports/reviewRouteOperations.ts`（新）        | 读端口（20 个成员）、会话（10 个成员）、运行器、三份依赖；列表任务、评论插入与两种事件入参的类型                                           |
   | `application/review/reviewQueries.ts`（新）               | 列表、详情、版本、文档详情、轮次；私有助手 `parseReviewNodeMeta`、`assembleReviewSummary`、`getDocVersion`、评论读、归档评论解析、轮次成员 |
   | `application/review/reviewComments.ts`（新）              | 增 / 改 / 删评论、选择；私有助手 `assertReviewRoundWritable`、`selectPendingDocVersion`、`assertCommentWriteAllowed`                       |
   | `application/review/reviewPromptContext.ts`（新）         | 重跑提示上下文、各决定的拼装表、兄弟输出块                                                                                                 |
   | `infrastructure/review/reviewRouteStore.ts`（新）         | 读端口、会话与运行器的实现（语句逐字）、依赖工厂（含按请求的正文依赖）                                                                     |
   | `infrastructure/review/pendingReviewCount.ts`（新）       | 徽标计数（逐字）                                                                                                                           |
   | `infrastructure/review/reviewRouteEntry.ts`（新）         | 路由适配 `reviews.*` 唯一延迟载入的入口：9 个函数，各一个用例与依赖工厂的同步绑定                                                          |
   | `infrastructure/review/reviewPromptContextEntry.ts`（新） | 运行期机制唯一延迟载入的入口：1 个函数                                                                                                     |
   | `review.ts`                                               | 删去本批各族；`docVersionRelativePath` 不再导出；只余派发                                                                                  |
   | `collaborationRouteOperations.ts`                         | `reviews.*` 改取路由入口、徽标读模型改取计数文件（各只延迟一个 import）                                                                    |
   | `collaborationRuntimeMechanics.ts`                        | 提示上下文改取提示上下文入口（只延迟它一个）                                                                                               |
   | `task-execution/application/ports/taskAgentRun.ts`        | 只改指向 `services/review.ts:buildReviewPromptContext` 的过时注释（设计门 N10）                                                            |
   | `tests/helpers/reviewUseCases.ts`                         | 补 HEAD 签名的 10 个包装（以生产工厂构造）                                                                                                 |

## 1. 盘点（HEAD `7b19076eb`；`review.ts` 与两处适配自 RFC-688 的候选 `302cefa` 起逐字节未变，设计门按 `302cefa` 复核）

- 入口与调用方：路由操作适配 `collaborationRouteOperations.ts` 的 10 个成员（延迟 import `:37`，`rfc349-collaboration-route-operations:70` 钉着这个字符串；徽标读模型 `:63-67`）；
  运行期机制 `collaborationRuntimeMechanics.ts:145-156`（`import('./review')` `:146`）→ `agentNodeExecution.ts` → `runAgentSingleNode.ts`；徽标用例 `humanGateBadges.ts:20` 经读模型端口。
- `review.ts` 的行号：列表 `1515-1636`；徽标 `1654-1732`；详情 `1734-1864`（两次定义上下文读 `:1762`、`:1826`）；版本 `1866-1877`；文档详情 `1901-1914`；评论文本的 `Promise.all`
  `:1932`；轮次 `2026-2063`；可写判定 `2098-2135`；增评论 `2188-2255`（事务 `2207-2252`）；改评论 `2307-2422`（事务 `2372-2419`）；删评论 `2436-2522`（事务 `2484-2520`）；选择
  `2541-2609`（事务 `2575-2606`）；提示上下文 `2631-2781`；兄弟输出 `2810-2908`。
- 错误：`review.ts` 按码计 26（评论与选择 21、读 4、派发 1）；提示上下文无。RFC-653：本批 612 / 195 / 78 / 25 / 0（HEAD 611 / 192 / 77 / 25 / 0）。RFC-673 无条目。表全属 collaboration。
- 测试：取迁走名字的测试文件 32 个（其中 8 个取 `countPendingReviews`），不是调研说的 15 个。锁（设计门 S4 补全，照调研的 8 处推送必红）：
  - `rfc633`：4 个写者键改为会话成员按文件登记；
  - `rfc476:334-335`（节点锁）、`rfc349-collaboration-route-operations:70`（延迟 import 字符串）；
  - `rfc483` 两处读 `review.ts`（`:208`、`:325`），都改读 `pendingReviewCount.ts`；
  - `rfc319-task27:199-205` 读 `review.ts` 找 `taskSubjectProjection(`，改读路由存储；
  - RFC-685 守卫 `:789-790` 钉着 `review.ts` 的两个 import（`documentCommentRows, rowToReviewComment` 与 `readDocVersionBody`），两者都离开 `review.ts`，改钉到路由存储；
  - 后端共享池重生成（只读池 811 → 812，否则 `rfc690` 的 T2c 红）；guard-manifest 新守卫一行与 5 个受影响守卫的行数；RFC-624 新规则 `RFC686_RULE`，标题、清单与 `toBe` 改为 48；
    RFC-653 下限改为 612 / 195 / 78。
  - 不改：`rfc493:283` 的负对照用 `getReviewDetail` 当“不在 RFC-493 迁移名单里的名字”，与它是否仍在 `review.ts` 无关，照旧通过（设计门 N9）。

## 2. 测试策略

- **新守卫** `tests/rfc686-review-route-operations-application-boundary.test.ts`（12 个用例，生产语料下限 3,000 个文件），锁：
  - 落位：每个迁走或新立的名字只声明一次；`review.ts` 不声明、不提供、不转出、不供给它们（含三个去掉 `export` 的名字：没有文件提供或取用它们）；两个退役类型无处声明；
  - 适配：路由适配对入口的延迟 import 与徽标自己的延迟 import；运行期机制唯一的延迟 import 与紧跟的调用；每个入口的绑定；
  - 静态闭包：除入口外，没有生产文件静态取新模块；
  - 分层：application 文件不取 infrastructure、持久化、语句构造与事务原语；
  - 存储形状：读成员非 `async`、在根句柄上，只在 HEAD 分块处分块；会话成员跑在事务上；运行器只一次转交、转交给 `transaction`；infrastructure 不构造错误；
  - 事务形状与次序：每个写的头几条语句、先任务锁后评论锁、事务内的 404、写后紧跟事件、运行器之后发布；节点锁是每个写的第一条语句；
  - 时钟与 id：每次取用的个数与位置；按函数的错误构造点（读 4、评论与选择 21）；
  - 读：详情的读次序（含两次定义上下文读）、列表的一次主体读、唯一的 `Promise.all`、无 `ORDER BY` 的读不加、有序的读保留 `ORDER BY` 与 `LIMIT`；
  - RFC-633：每个写者紧挨它的事件追加，不加提示；
  - 每条判据都有负对照。
- **入库黄金** `tests/rfc686-review-route-operations-goldens.test.ts`、助手 `tests/helpers/reviewRouteGoldens.ts`、夹具 `fixtures/rfc686-review-route-operations-goldens.json`：只经公开入口
  （路由操作的 `reviews.*`：列表 14 种过滤、详情、版本、文档详情、轮次、选择、增改删评论、经 `countPending` 的 5 种看者徽标；运行期机制的 `buildReviewPromptContext`），15 个场景、
  每个引擎 135 次调用，HEAD 录、候选重放。按 RFC-681 §7 / 682 §7 / 683 §7 与 RFC-688 的规矩：驱动层的时钟读不计；Buffer 内容先解码再遮蔽；PostgreSQL 的多重集合窗口以事件位置分界、
  先遮 id 与摘要再排序；墙钟遮蔽按 `\b`；记每条语句跑在哪个连接上；日志级别钉死；录完跑 prettier；每个场景前关 autovacuum。夹具不造 `ORDER BY … LIMIT 1` 的平局
  （`p_tie` 给不同的创建时间）；合同保留的可见并列（列表的新者在前与代表行、`/versions`、锚点并列的评论、详情的代表行）按插入次序播种、两个引擎各录一份。两个钩子播种边界分支：
  事务内评论消失、节点锁下运行消失。
  - 黄金看不到的（设计门 N6、N7，同 RFC-685 N4）：SQLite 上评论锁不发语句、`serializable` 与 `transaction` 同形、事务句柄就是根对象，M04、M32、M33 在推送上只由守卫抓，PostgreSQL 半边
    在夜间抓；评论文本 `Promise.all` 的开始次序（M18）在 id 按首次出现编号之后归一，只由守卫的文本检查钉住。
- **行为套件**（两个引擎）：取迁走名字的 32 个文件、评审路由与 MCP 的测试、RFC-681～686 与 688 的黄金；时序敏感的不以重跑掩盖。
- **随改的锁**：§1 的清单。

## 3. 偏离与余项

- 无偏离。
- 余项：派发（RFC-687，届时删 `review.ts`，`docVersionRelativePath` 随之迁走）；徽标计数作为读模型留在 infrastructure（一条语句、无判定，不算用例）。
- 记录在案、不改：
  - 首次调用的时机（设计门 N8，实现门细项 3 补全）：HEAD 的 `review.ts` 通常在第一次派发或徽标轮询时就已载入；候选有三个模块各在第一次用到时才载入——路由入口在第一次 `reviews.*`
    调用时（比启动闭包多约 9 个模块），所以进程里第一次评论或选择请求节点锁比 HEAD 晚；徽标计数 `pendingReviewCount.ts` 与提示上下文入口在第一次徽标计数、第一次重跑提示上下文时（冷的
    PostgreSQL 探针上 HEAD 第 11 个微任务轮次发出第一条语句，候选在 400 个轮次的窗口里还在载入模块；冷的 SQLite 上“读与写竞争”的交错 4 次里 3 次与 HEAD 不同，只因徽标模块的冷载入）。
    后两者是读、不取锁。与 RFC-685 N1 的第一次决定同类，只在时序上可见；热调用两个引擎上 10 个路由操作与提示上下文的轮次与 HEAD 相同（写在第 9 个轮次请求节点锁，第一条语句都在第 11 个轮次）。
  - RFC-633 账本对会话成员只能按文件登记（设计门 N4），由新守卫的“写后紧跟事件”补上。
  - CI 档位（设计门 N11）：池文件的改动让推送跑 `mode=full`。

## 4. RFC-294 演进

S15 第六批之二：评审的读、评论、选择与提示上下文进 application；`review.ts` 只余派发（RFC-687）。

## 5. 设计门（2026-12-11；派生只读 subagent，只审功能；在 RFC-688 的候选 `302cefa` 上按整批模拟）

- **结论**：通过，无阻断项；5 条应改与 11 条细项已并入 §0–§3 与模拟补丁（58 个路径：新增 12、修改 46，+11,992 / −1,715；生产 12 个文件 +2,130 / −1,600）。补丁对
  `7b19076eb` 只有池文件一块不合（RFC-691 的 `09b7b61c4` 改过它），其余 57 个路径直接合入，池文件重生成（只读池 812）。`review.ts` 与两处适配在 `302cefa` 与 `7b19076eb` 逐字节相同。
  - S1 “三个死导出”在文件内有调用方，照写删除会弄坏文档正文路径、文档详情与增评论：改为去掉 `export`（§0.1）；
  - S2 正文读取已由 RFC-685 移到 infrastructure 的正文端口，不再搬（§0.1、§0.4）；
  - S3 布局表缺两个入口，`humanGateBadges.ts` 改取计数的写法行不通：改的是路由适配的徽标读模型，计数单独延迟载入（§0.2、§0.4）；
  - S4 锁清单不全、计数与行号过时，照写推送即红：补 RFC-685 守卫、`rfc483` 两处、`rfc319-task27`、池文件、manifest 与 RFC-624；行号按 HEAD（§1）；
  - S5 依赖拆为路由依赖与按请求的正文依赖（§0.2）；
  - 细项：分块的读（N1，§0.3）、两个重复类型退役（N2）、提示上下文去掉 `appHome`（N3）、RFC-633 账本按文件（N4，§0.3）、外键级联让几个拒绝分支到不了（N5：详情的运行缺失与任务缺失、
    可写判定的 `task-not-found`；可写判定的 `review-not-found` 只在锁查到之后运行消失时可达，黄金以钩子播种）、黄金看不到的三处与 `Promise.all` 的开始次序（N6、N7，§2）、首次调用的
    时机（N8，§3）、`rfc493` 的负对照（N9，§1）、`taskAgentRun.ts` 的过时注释（N10，已改）、CI 档位（N11，§3）。
- **对拍**（经公开入口，逐条语句，外加节点锁、参与者调用、徽标条件、内容列与释放、正文读、发布、时钟与 id、上游代理读、行、日志与提示）：每个引擎 15 个场景、135 次调用，HEAD 两个
  引擎录、候选重放 31 / 31 过；完整归一记录的深比较在 SQLite 与 PostgreSQL 上都是 0 差异（转储只差 `--randomize` 带来的场景次序）。SQLite 1,151 条语句；PostgreSQL 17.12 1,373 条
  （根句柄 519、事务连接 834、8 个多重集合窗口里 20 条）；BEGIN / COMMIT / ROLLBACK 95 / 93 / 2 与 98 / 96 / 2；两个引擎相同的：报错 42 次（14 个码，含一个裸 `Error`）、节点锁查找 /
  进入 / 退出 / 缺失 59 / 56 / 56 / 3、参与者调用 324、徽标条件 16、内容列 / 释放 15 / 9、正文读 52、发布 21、时钟 / id 29 / 22、上游代理读 9、行 +110 / −36、日志 5、事实提示 0。
  `autovacuum_naptime=1s` 下两个引擎 4 次全过，SQLite 单独 10 / 10。
- **行为套件**（两个引擎，含 RFC-681～686 与 688 的黄金、评审路由与 MCP 的测试）：HEAD 97 个文件 1,525 个用例；候选 98 个文件 1,537 个用例（多出的 12 个是新守卫）。两边唯一的失败是
  黄金自己的 P01（录完之后改过助手：显式写出代理的退出选项、加并列场景），在 HEAD 重录后两边都 31 / 31 过；其余 0 失败。HTTP 与 MCP 两面在路由操作处汇合，由行为套件覆盖，不逐条录语句。
- **门的计数（HEAD → 候选）**：RFC-653 611 / 192 / 77 / 25 / 0 → 612 / 195 / 78 / 25 / 0；RFC-673 235 不变；RFC-662 2,472 不漂移（`review.ts` 26 → 1、`reviewComments` 21、
  `reviewQueries` 4）；`architecture-report --gates` 一致（模块分层、三个 value-scc、application 直接副作用、`export *`、legacy 为 0，不可达 4）；生产文件 3,680 → 3,688；RFC-624
  规则 47 → 48；guard-manifest 483 → 484；depcheck 5,005 → 5,013 个模块 0 违例；`lint:promises`、tsgo、eslint `--max-warnings 0`（55 个 TS 文件）、prettier（57 个文件）无问题；
  启动的静态闭包（78 个装配文件 3,010 个模块、`daemonStart.ts` 2,530 个）不增不减。
- **后端全量**（SQLite、`--isolate --randomize`、两路并行，提交后的模拟副本）：3,328 个文件、28,626 个用例，28,496 过 / 128 跳 / 2 败，都不来自本批：`rfc321` 是副本没有 git 历史；
  `rfc635` 的内存重分片在 `302cefa` 上本来就红（`rfc629-ci-optimization-invariants` 在重分片清单里、不在共享池里），主线 `09b7b61c4` 已修。没有重跑。
- **变异**（M01～M50，去掉格式有误的 M34，共 49 个；每个过 tsgo、ESLint、守卫、两个引擎的黄金、69 个行为文件与 PostgreSQL 上的 `rfc359-t2c`）：49 个都在推送 CI 上被抓，没有只在夜间
  被抓或漏掉的。守卫抓 33 个、SQLite 黄金 37 个、既有行为套件 10 个、ESLint 1 个；只有守卫抓的 9 个（M01、M04、M18、M33、M41、M45、M46、M47、M49），只有 SQLite 黄金抓的 9 个
  （M19、M20、M22、M23、M26、M27、M28、M29、M50）。PostgreSQL 黄金在夜间另抓 39 个。
- **模拟相对设计的偏离**（已并入上文）：三个导出去掉 `export` 而非删除；正文读取不搬；两个入口与徽标的单独载入，`humanGateBadges.ts` 不改；依赖拆分；两个重复类型退役、提示上下文去掉
  `appHome`；锁的改动多于原清单；黄金覆盖路由操作与运行期机制，HTTP 与 MCP 经行为套件核对。

## 6. 集中验证（2026-12-11；提交后的副本：`7b19076eb` 的导出加候选 `9df7c6c`，58 个路径）

- **静态**：tsgo、eslint `--max-warnings 0`（55 个 TS 文件）、prettier（58 个文件）、`lint:promises` 无问题；depcheck 5,013 个模块 0 违例；`architecture:report --gates` 退出 0
  （模块分层、`backend-value-scc`、`context-value-sccs`、application 直接副作用、`export *`、legacy 都是 0，不可达生产文件 4）。
- **后端全量**（SQLite、`--isolate --randomize`、三路并行，各自的 home 与临时目录）：3,323 个文件、28,642 个用例，28,502 过 / 138 跳 / 2 败，都不来自本批：
  - `rfc321` 是副本没有 git 历史；
  - `rfc632` B1 的一个用例超时（15,003 ms，用例自设 15 s 上限）：它用 `spawnSync` 逐次起 bash 跑 `ci-timings.yml` 的检查脚本，本批不碰该工作流与脚本；当时机器负载 14～16（10 核，
    两个设计门与本批全量并行）。事后在负载 12～14 下单独量过一次，用时 8.5 s——只说明它离上限多近，不作通过依据，以 CI 为准。
  - 真实 home 下无遗留。
- **PostgreSQL**（`r681-pg`，17.12，两个引擎）：设计门的 98 个文件（32 个改指的文件、评审路由与 MCP、RFC-681～686 与 688 的黄金、新守卫），1,539 个用例全过（614 秒）。
- **黄金重复**：SQLite 20 / 20（每次 16 个用例）；两个引擎、`autovacuum_naptime=1s` 下 8 / 8（每次 31 个用例）。

## 7. 实现门（2026-12-11；派生只读 subagent，只审功能；候选 `9df7c6c`，行为 HEAD `7b19076eb`）

- **结论**：通过；无阻断、无应改，3 条细项：
  - 1 守卫的 `MOVED[ROUTE_ENTRY]` 漏了入口的第 9 个函数 `addComment`，“只声明一次 / `review.ts` 不提供”对它不生效（在 `review.ts` 末尾加 `export function addComment(): void {}`
    原守卫照绿）——已补，guard-manifest 的行数随改；
  - 2 RFC-013 的文档注释叠在私有的 `getDocVersion` 上，`getDocVersionDetail` 失去注释——已移回；
  - 3 §3 的首次调用时机只写了路由入口——已补徽标计数与提示上下文入口。
  - 两条可选的加强不做：O1 以 SQLite 上的热竞争场景从行为上钉“锁在第一个 await 之前”（M01、M46 今天只有守卫的文本判据抓）——竞争场景在 PostgreSQL 上 HEAD 自比也不稳定，只能做成
    单引擎的时序用例，文本判据已足（同 RFC-689 的 M21 / M39）；O2 黄金从未从内容存储读正文——读者的传递由黄金与行为套件抓（N02），正文端口本身是 RFC-685 的、未改，实现门另以 Z01
    场景两个引擎对拍 0 差异。
  - 既有、与本批无关：PostgreSQL 上同一评审节点的并发写按锁查找完成的次序进任务队列（`serializeAfterTaskLookup` 在 `lookup.then` 里入队），不按调用次序；HEAD 自比亦然。
- **对拍**（黄金的 15 个场景加实现门的 3 个：内容存储与数据库字节的正文、篡改的本地文件、提示上下文的各种边界、列表的 0 与上限、被取代与取消的轮次、中断与取消的任务上的写；完整归一记录
  逐字段比，非哈希）：每个引擎 192 次调用，0 差异；15 个黄金场景的计数与设计门逐项相同（SQLite 1,151 条语句、PostgreSQL 1,373 条；报错 42 次 14 个码；节点锁 59 / 56 / 56 / 3；参与者调用
  324；时钟 / id 29 / 22；行 +110 / −36）。HTTP 与 MCP（启动装配的应用，`mcpSurfaceEnabled`）62 次调用（HTTP 48：200 ×32、201 ×2、403 ×4、404 ×5、409 ×1、422 ×4；MCP 14），SQLite 上
  连同语句流（590 条）相同，PostgreSQL 上四次应答相同（每个请求的语句窗口在 HEAD 上也因提交后的工作落到下一个请求而不定）。入库夹具在 HEAD 上回放 31 / 31（录在 HEAD，不是自证）。
- **门的计数**：与 §5 相同（RFC-653 612 / 195 / 78 / 25 / 0、RFC-673 235、RFC-662 2,472、RFC-624 48、guard-manifest 484、depcheck 5,013）；启动静态闭包（78 个装配文件）3,255 个模块不变；
  新模块没有顶层副作用。
- **时序**：热调用两个引擎上 10 个路由操作与提示上下文的轮次与 HEAD 相同——写在第 9 个微任务轮次请求节点锁，第一条语句都在第 11 个轮次；冷调用见 §3。没有新的
  `collaborationFactsChangedAfterCommit` 调用。
- **变异**（36 个）：都在推送 CI 上被抓，没有只在夜间被抓或漏掉的。只有守卫抓的：M01、M04、M46、M47、M49、N06（徽标计数改静态 import）；只有 SQLite 黄金抓的：M19、M50。推送的 PostgreSQL
  门子集一个也不抓（预期：评审的 PostgreSQL 覆盖在夜间）。
- **黄金的确定性**：负载 15～44 下两个引擎 3 次、SQLite 6 次全过；`LOG_LEVEL=debug` 与 `error` 下也过；HEAD 与候选的转储来自不同的随机种子与场景次序仍逐字节相同。余险低：`LIMIT 2` 的
  并列依赖 PostgreSQL 的 top-N 排序（CI 拉浮动的 `postgres:17`，夹具录于 17.12）；栈帧判别依赖 Bun 的栈格式（Bun 1.4.3 已钉）。
- **CI 基础设施**（RFC-690 / 691）：守卫在只读共享池（判定器 0 违例），黄金独立进程；池文件同步。按运行器自己的函数重建 8 个 CI 执行单元（推送核心 4 个、夜间 4 个）全过，唯一的失败是
  `rfc321`（副本没有 git 历史）。本次推送走 `mode=full`（池文件改动）。
- **收尾复验**（候选 `b591895` = `9df7c6c` 加细项 1、2）：tsgo、eslint、prettier 无问题；新守卫、RFC-317 的守卫清单 / 语料下限 / 负夹具、RFC-662、账本与黄金 6 个文件 101 / 0。
