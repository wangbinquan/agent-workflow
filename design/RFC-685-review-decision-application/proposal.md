# RFC-685 评审决定的用例归位 application（RFC-294 S15 第六批之一）

- **状态**：Done（2026-12-10；代码 `5e885193`〔RFC-690 的会话并发合入，内容与本会话验证的候选逐字节相同〕、收尾 `a7c921f7`〔实现门的 1 条应改与 N1〕；设计门、集中验证与
  实现门见 design §5–§7）。exact SHA `a7c921f7` 的主 CI run 48740215003（标准档）23 个作业里 19 个通过、4 个按档跳过（迁移分片、两个定向作业与文档快速门），含后端四分片、真实 PostgreSQL、构建与三平台 e2e（macOS 一片、Linux 四片、Windows 两片）；代码提交 `5e885193` 的 run 48714415527 红在 RFC-690 的两条用例（归因见 design §6），包含本批代码的后继 `aadcbfe68` 的 run 48717670940 完整档全绿（后继证据）。
  Draft 时的记载：调研完成〔只读 subagent，HEAD `d2deb49c`〕；设计门与实现排在 RFC-683 提交之后——复用其提交屏障与提交后发布的端口形状，
  并共享 `rfc341`、`rfc477`、RFC-624 迁移规则、RFC-653 下限、选择语义账本与 guard-manifest）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，
  不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）第六批之一——清单的 `collaboration/infrastructure/review.ts`
  （4,709 行）按调用它的三个入口适配拆三批：本 RFC（评审决定，`reviewDecisionCommand.ts`）、RFC-686（路由操作的读、徽标、评论、选择与重跑提示上下文）、
  RFC-687（派发，删 `review.ts`）。

## 1. 背景（调研于 HEAD `d2deb49c`）

- 评审决定（`review.ts` 的 `submitReviewDecision` `:2711-2728`，体 `:3038-3853`）：
  - 节点键锁（按运行查任务，再进任务的 FIFO）；
  - 根句柄上的准备：运行与任务、幂等重放、准入、待决文档、批量评论与选择、正文预读、重跑计划（含一笔快照读）、工作区回滚计划、决定日志；
  - 一笔事务（`:3314-3820`）：锁任务 → 在提交点重判准入 → 旧门修订号补登 → 决定日志 begin / mark → 选择 → 批量评论 → 文档归档与评论删除 → 返回决定 → 输出与转移或重跑
    （上游取消与铸行、兄弟重置）→ 门投影围栏 → 接受 → commit / complete → 已提交事件。每个错误都在回调里抛。
  - 提交后：提交屏障 → 发布。
- 编排整段在 infrastructure，按 RFC-294 C10 应在 application，`renderCommentsForPrompt` 等纯规则应在 domain。
- 决定是 `review.ts` 三族里最重的一族：23 个错误构造点、最大的一笔事务、17 个文本锁、30 个取它的测试文件。其余两批要用的行类型、行映射、正文读取、节点键锁与评论语句也由本批先抽出。
- 只读写 collaboration 自己的表（`doc_versions`、`review_comments`、`collaboration_gate_operations`），不在 S17 账本里。

## 2. 目标

- **用例进 application**：评审决定（准备、事务回调、提交后）、单文档 / 多文档批准计划、重跑计划、幂等重放、旧门修订号补登与准入判定，进 collaboration 的
  `application/review/`；纯规则（评论渲染、决定载荷规范化、归档评论解析等）进 domain。
- **形状**：
  - 决定的那笔事务取 RFC-679 / 681 的事务内会话：运行器内联转交 HEAD 的原语，会话成员各为 HEAD 的一次调用，回调内联在用例里，错误都在回调里抛。
  - 准备阶段的读取 RFC-675 的读端口（一成员一条 HEAD 语句）与快照运行器。
  - 提交屏障与提交后发布经端口。
- **共享抽取**（供 RFC-686 / 687）：`doc_versions` 与 `review_comments` 的结构化行类型和行映射、正文读取、节点键锁端口、评论语句。`review.ts` 余下的派发、评论、选择、读与提示上下文
  改取它们。
- **不变**：
  - 每条语句（SQL、绑定值、次序、句柄）；
  - 锁的取得时刻与次序（节点锁在用例的第一个 await 之前；事务里先锁任务）；
  - 每个错误的构造点与码、时钟与 id 的位置；
  - 提交后次序、已提交事件身份；
  - HTTP / MCP 的请求与应答。

## 3. 非目标

- RFC-686 / 687 的范围；提问批；决定日志（`humanGateOperationJournal.ts`）本身的归位（与澄清、提问的决定日志一并处理）；任何行为修正；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无（评审决定的请求 / 应答、事件与继续驱动不变）。

## 6. 验收标准

- **AC-1 落位**：决定的用例与计划在 application、纯规则在 domain；语句只在 infrastructure 的会话与读端口实现里；`review.ts` 不再含决定族；适配 `reviewDecisionCommand.ts` 改取 application
  （延迟 import 保留）。
- **AC-2 分层**：application / domain 不取 infrastructure、drizzle、持久化类型（`module-layer-violations` 保持 0）；`backend-value-scc` 0；`application-direct-effect-files` 0。
- **AC-3 行为**：两个引擎上对 HEAD 完整对拍（设计门与实现门各一次）0 差异；新增入库的双引擎黄金（HEAD 录、候选重放）；既有评审套件全过。
- **AC-4 门的计数**：RFC-653 不降、发现为 0（按实测收紧下限）；RFC-662 预言零漂移；RFC-673 单例普查不增；RFC-633 信号守卫随迁；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
