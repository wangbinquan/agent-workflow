# RFC-693 澄清余部的用例归位 application（RFC-294 S15 第十一批）

- **状态**：Done（2026-12-11；`c73933c7`；设计门、集中验证与实现门见 design §5–§7）。CI：exact SHA `c73933c7` 的主 CI run 48904981814（完整档，池文件改动）第 1 次尝试全绿——28 个作业通过、3 个按档跳过，含后端 SQLite 四分片、真实 PostgreSQL、迁移八分片、前端两分片、两平台构建烟测与 Playwright e2e（macOS 1 片、Ubuntu 4 片、Windows 2 片）；同 SHA 的 windows-platform run 48904981754 通过。
  Draft 时的记载：2026-12-11 调研完成〔只读 subagent，HEAD `ced721404`；五项与 RFC-687 的候选 `fccd590` 逐字节相同〕，待设计门；设计门与实现排在 RFC-687 提交之后——
  共改 `rfc341`、`rfc633`、`rfc616` 等锁与 RFC-653 下限、RFC-624 规则、guard-manifest、池文件，叠在 RFC-687 上；与 RFC-692（task-execution 的任务取消与删除）不共源文件，只共计数）。
  用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读
  subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）。S15 原清单随 RFC-687 迁完；2026-12-11 的收口盘点（只读 subagent 把
  collaboration 与 task-execution `infrastructure/` 的 410 个文件逐个分类）在 collaboration 找到五项仍整段或部分在 infrastructure 的澄清用例，按 RFC-294 plan §0 第 12 条就地补入 S15 清单，
  本 RFC 迁这五项。

## 1. 背景（调研于 HEAD `ced721404`）

- **快捷决定的准备**（`infrastructure/clarifyDecision.ts`，411 行）：`replayCommittedClarifyDecision`（已提交决定的重放，含遗留清单的哈希路径）与 `prepareClarifyDecision`（门修订号的捕获、
  操作 id、交给作答落定事务的决定参与者 `acceptTx`：过时检查、遗留种子修订、决定日志的开 / 标记准备 / 提交 / 完成、task-execution 的决定参与者、已提交的决定事件）。是 RFC-685 为评审迁走的
  那一段在澄清里的对应物；经 RFC-683 的自动派发依赖成员由 `application/clarify/autoDispatch.ts` 调用，入口是 REST 与 MCP 的快捷澄清决定。4 个错误构造点。
- **终态扫门**（`infrastructure/humanGateTerminalSweep.ts`，97 行）：任务转入 done / canceled 后，由任务生命周期的已提交事件消费者调用：一笔事务里放弃交叉轮次、取消自身轮次、取消澄清运行与
  门运行、追加节点状态事件，提交后发布。
- **草稿保存**（`clarifyRounds.ts` 的 `saveClarifyDraft` 与 `clarifyAnswerWrite.ts` 的 `saveDraft`）：`PUT /api/clarify/:nodeRunId/draft` 与 MCP `save_clarify_draft`；事务里持轮次、读轮次、
  四个拒绝（轮次不在、不在等待、问题不在、问题有歧义），再写草稿与归属；提交后发草稿帧。
- **追问存储**（`clarifyFollowupStore.ts`，158 行）：读里的“可追加”规则与 4 个拒绝，追加事务里的关闭 / 取消 / 请求冲突 / 过时 / 非法 5 个判定（共 9 个错误构造点）。
- **工作组反问许可**（`workgroupClarifyAskGate.ts`，77 行）：工作组每轮问“能不能反问”的策略判定（人类成员、预算、指令、已问次数）。
- 判定与编排在 infrastructure，按 RFC-294 C10 应在 application。只读写 collaboration 自己的表与已提交事件，任务执行侧经既有参与者。

## 2. 目标

- **用例进 application**：五项的编排与判定进 collaboration 的 application（`application/clarify/` 与 `application/humanGateTerminalSweep.ts`），纯构造进 domain；`clarifyDecision.ts` 删除、
  不留转出，`clarifyRounds.ts` 去掉 `saveClarifyDraft`。
- **形状**（同 RFC-683 / 684 / 685 / 689）：根句柄上的读取读端口（一成员一条 HEAD 语句或参与者调用，交回查询本身）；事务取事务内会话（运行器内联转交 HEAD 的原语，会话成员各为 HEAD 的一次
  调用，回调与错误内联在用例里）；决定日志留在 infrastructure、经会话成员取用（RFC-685）；写入协议（作答的比较并交换写、草稿写、追加问题、轮次转移）留在 infrastructure；每处延迟 import 只载入
  一个入口（RFC-685 实现门 N1）；工厂签名不变的地方保留工厂作为绑定。
- **不变**：每条语句（SQL、绑定值、次序、句柄）、事务的原语与回调内次序、锁的位置、时钟与 id 的位置、错误构造点与码、RFC-633 的提示、已提交事件与发布；HTTP 与 MCP 的请求与应答。

## 3. 非目标

- 决定日志本身、门打开参与者、作答的写入协议与读投影（留在 infrastructure）；追问的模块级活动状态（`clarifyFollowupActivity.ts`，RFC-294 S20）；工作组许可与 `isTaskClarifySuppressed` 的
  外层合并（两者的输入与错误处理不同，design §0）；任何行为修正；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 落位**：五项的编排与判定在 application、纯构造在 domain；语句只在 infrastructure 的读端口、会话、存储与写入协议里；`clarifyDecision.ts` 删除、不留转出。
- **AC-2 分层**：application / domain 不取 infrastructure、drizzle、持久化类型（`module-layer-violations` 保持 0）；`backend-value-scc` 0；`application-direct-effect-files` 0。
- **AC-3 行为**：两个引擎上对 HEAD 完整对拍（设计门与实现门各一次）0 差异；新增入库的双引擎黄金（HEAD 录、候选重放）覆盖五项与 CI 今天走不到的分支；RFC-683、684、689 的黄金原样重放；
  既有澄清套件全过。
- **AC-4 门的计数**：RFC-653 不降、发现为 0（按实测收紧下限）；RFC-662 预言零漂移；RFC-673 单例普查不增；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
