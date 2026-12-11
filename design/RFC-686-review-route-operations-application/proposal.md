# RFC-686 评审路由操作与重跑提示上下文的用例归位 application（RFC-294 S15 第六批之二）

- **状态**：Done（2026-12-11；`893a01b4`；设计门、集中验证与实现门见 design §5–§7）。exact SHA `893a01b4` 的主 CI run 48828068839 第 2 次尝试全绿（28 个作业通过、3 个按档跳过；第 1 次尝试 macOS e2e 未获 GitHub 托管 runner、0 步被取消，其余 26 个作业通过，只重跑该作业）；同 SHA 的 windows-platform run 48828068380 通过。
  Draft 时的记载：2026-12-10 调研完成〔与 RFC-685 同一份调研，只读 subagent，HEAD `d2deb49c`；`review.ts` 此后未变〕，待设计门；设计门与实现排在 RFC-685 与 RFC-688
  提交之后——复用 RFC-685 抽出的结构化行类型、行映射、正文读取、节点键锁与评论存储，与 RFC-688 共改路由操作适配；共享 `rfc633`、RFC-624 迁移规则、RFC-653 下限与
  guard-manifest）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；
  设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）第六批之二——清单的 `collaboration/infrastructure/review.ts`
  按入口适配拆的第二批（第一批 [RFC-685](../RFC-685-review-decision-application/proposal.md) 评审决定，第三批 RFC-687 派发并删文件）。

## 1. 背景（调研于 HEAD `d2deb49c`）

- 路由操作适配（`collaborationRouteOperations.ts` 的 `reviews.*`，延迟 import `review.ts`）走到的是评审的读与小命令：
  - **读**：评审列表（`listReviewSummaries` `:1626-1747`，HTTP `/api/reviews` 与 MCP `list_reviews` / `list_pending_gates`）、详情（`getReviewDetail` `:1845-1975`，MCP `get_review`）、
    版本（`listDocVersionsForReview` `:1977-1988`，MCP `list_review_history`）、文档详情（`getDocVersionDetail` `:2012-2025`）、多文档轮次（`listReviewRounds` `:2142-2179`）、
    正文读取（`readDocVersionBody` `:1529-1545`；RFC-685 已把它移到 `infrastructure/review/reviewDocumentBodies.ts`、端口 `application/ports/reviewDocumentBodies.ts`，本批的用例取那个端口，设计门 S2）；
  - **徽标**：待评审计数（`countPendingReviews` `:1765-1843`，一条语句，`humanGateBadges.ts:20`）；
  - **评论**：增（`:2258-2262`，体 `:2304-2371`）、改（`:2403-2421`，体 `:2423-2538`）、删（`:2540-2550`，体 `:2552-2638`），可写判定 `assertReviewRoundWritable` `:2214-2251`；
  - **选择**：`setDocumentSelection`（`:4117-4125`，体 `:4127-4195`）。
- 运行期机制适配的一行（`collaborationRuntimeMechanics.ts` 的 `buildReviewPromptContext`，`:4384-4460` 与 `buildSiblingOutputsBlock` `:4489-4587`）给重跑的 agent 拼评审意见与兄弟输出，
  只读、无错误、无时钟与 id。
- 编排与判定整段在 infrastructure，按 RFC-294 C10 应在 application。只读写 collaboration 自己的表（`doc_versions`、`review_comments`、`review_node_reviewers`），不在 S17 账本里。

## 2. 目标

- **用例进 application**：读、评论、选择与提示上下文进 collaboration 的 `application/review/`；徽标的计数是一条读模型语句，留在 infrastructure 自成文件，由路由适配的徽标读模型单独延迟载入
  （`application/humanGateBadges.ts` 取的是读模型端口，不改）。
- **形状**（同 RFC-675 / 681 / 685）：根句柄上的读取读端口（一成员一条 HEAD 语句，交回查询本身；整段投影可整段交回）；评论三笔与选择一笔事务取事务内会话（运行器内联转交 HEAD 的原语，
  会话成员各为 HEAD 的一次调用，回调与错误内联在用例里）；锁取 RFC-685 的节点键锁端口，在第一个 await 之前取得；评论语句取 RFC-685 抽出的评论存储。
- **三个只在文件内用的导出去掉 `export`**（设计门 S1：调研的“无调用方、无测试”只看了文件外，三者在 `review.ts` 里都有调用方）：`getDocVersion`、`selectPendingDocVersion` 随唯一调用方进
  application 作私有助手；`docVersionRelativePath` 随派发留在 `review.ts`（RFC-687）。
- **不变**：每条语句（SQL、绑定值、次序、句柄）；事务的原语与回调内次序；时钟与 id 的位置（删评论与选择在回调里取 `ulid(now)`）；错误构造点与码；RFC-633 的写者信号；
  HTTP 与 MCP 的请求与应答（含无 `ORDER BY` 的读在输出里的次序）。

## 3. 非目标

- 评审决定（RFC-685）与派发（RFC-687）；`review.ts` 的删除（RFC-687）；任何行为修正；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 落位**：用例在 application；语句只在 infrastructure 的读端口、会话、评论存储与徽标读模型里；迁走的名字不在 `review.ts`，不留转出；三个文件内导出不再导出，没有文件提供或取用它们；
  两处适配各只延迟一个 import（入口静态绑定用例与依赖工厂），徽标计数单独延迟载入。
- **AC-2 分层**：application / domain 不取 infrastructure、drizzle、持久化类型（`module-layer-violations` 保持 0）；`backend-value-scc` 0；`application-direct-effect-files` 0。
- **AC-3 行为**：两个引擎上对 HEAD 完整对拍（设计门与实现门各一次）0 差异；新增入库的双引擎黄金（HEAD 录、候选重放）；既有评审套件全过。
- **AC-4 门的计数**：RFC-653 不降、发现为 0（按实测收紧下限）；RFC-662 预言零漂移；RFC-673 单例普查不增；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
