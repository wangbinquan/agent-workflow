# RFC-687 评审派发的用例归位 application（RFC-294 S15 第六批之三）

- **状态**：Done（2026-12-11；`6f65373a`，叠在 RFC-689 的 `85bdff3c` 之上；设计门、集中验证与实现门见 design §5–§7）。exact SHA `6f65373a` 的主 CI run 48862057780 第 1 次尝试全绿（28 个作业通过、3 个按档跳过）；同 SHA 的 windows-platform run 48862057532 通过。
  Draft 时的记载：2026-12-10 调研完成〔与 RFC-685 同一份调研，只读 subagent，HEAD `d2deb49c`；`review.ts` 此后未变〕，待设计门；设计门与实现排在 RFC-684 与 RFC-686 提交之后——
  复用 RFC-684 的停门端口、与它共改运行期机制适配，`review.ts` 只在 RFC-686 之后剩派发一族；共享 `rfc633`、选择语义账本、RFC-624 迁移规则、RFC-653 下限与 guard-manifest）。
  用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读
  subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）第六批之三——清单的 `collaboration/infrastructure/review.ts`
  按入口适配拆的最后一批（[RFC-685](../RFC-685-review-decision-application/proposal.md) 决定、[RFC-686](../RFC-686-review-route-operations-application/proposal.md) 路由操作与提示上下文），
  本批迁走派发并删除 `review.ts`。

## 1. 背景（调研于 HEAD `d2deb49c`）

- 评审派发 `dispatchReviewNode`（`:374-379`，体 `:381-1273`）在任务执行到评审节点时开评审门：任务键 FIFO 锁里，快照读上游与既有评审行 → 一笔写事务（刷新 / 复用待决 / 铸新文档版本，
  旧刷新在回调里 409）→ 经 RFC-333 的准备、停门、收尾开人工门 → 两笔收尾事务 → 自动批准的分支（出现两处）；调用方是运行期机制适配（`collaborationRuntimeMechanics.ts:51-64`，
  延迟 import `review.ts`）、修复（`taskRepair.ts:1039`）与评审节点执行器。
- 连同它用到的 `pickFreshestReviewRun`、`loadUpstreamPortKind`、文档版本的创建（先写文件、再取 id 与时钟）。编排与判定整段在 infrastructure，按 RFC-294 C10 应在 application。
- 只读写 collaboration 自己的表，不在 S17 账本里。RFC-686 之后 `review.ts` 只剩这一族，本批迁完即删文件。

## 2. 目标

- **用例进 application、`review.ts` 删除**：派发及其助手进 collaboration 的 `application/review/`；文件删除、不留转出（派发没有可抽的纯规则，不立 domain 文件，design §0.1）。
- **形状**（同 RFC-681 / 684 / 685）：快照读取快照运行器（内联转交 HEAD 的 `snapshotRead`）；三笔写事务取事务内会话（运行器内联转交 `withTaskExecutionWrite`，会话成员各为 HEAD 的一次
  调用，参与者经取用器先取后调，回调与错误内联在用例里）；根句柄上的读取读端口；停门取 RFC-684 的 `HumanGateParkPort`（端口的时钟改为可选，评审照 HEAD 不传），命令上下文照 HEAD 的两处由依赖里的工厂造；
  产物读取、文件写入与铸行经端口；任务键 FIFO 经锁端口；运行期机制只延迟载入一个入口。
- **不变**：每条语句（SQL、绑定值、次序、句柄）；三笔事务与快照读的原语与回调内次序（T2 的围栏带 `now`、T3 / T4 不带）；准备 → 停门 → 收尾的次序（停门的时钟由 task-execution 取）；
  时钟与 id 的位置（文档版本在文件写入之后取 id 与时钟）；命令上下文造的次数与位置；错误构造点与 11 个派发结果码；RFC-633 的两处提示；两处自动批准分支的行为。

## 3. 非目标

- 评审决定（RFC-685）、路由操作与提示上下文（RFC-686）；两处自动批准的合并（本批逐字随迁）；任何行为修正；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 落位**：用例在 application；语句只在 infrastructure 的读端口、会话与存储里；`review.ts` 删除、不留转出；运行期机制只延迟载入一个入口。
- **AC-2 分层**：application / domain 不取 infrastructure、drizzle、持久化类型（`module-layer-violations` 保持 0）；`backend-value-scc` 0；`application-direct-effect-files` 0。
- **AC-3 行为**：两个引擎上对 HEAD 完整对拍（设计门与实现门各一次）0 差异；新增入库的双引擎黄金（HEAD 录、候选重放）；既有评审与任务执行套件全过。
- **AC-4 门的计数**：RFC-653 不降、发现为 0（按实测收紧下限）；RFC-662 预言零漂移；RFC-673 单例普查不增；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
