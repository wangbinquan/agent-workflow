# RFC-683 澄清答复链的用例归位 application 与按操作读已提交事件归平台（RFC-294 S15 第五批之一；S17 收口）

- **状态**：Done（2026-12-10，`91f9053c`；设计门、集中验证与实现门见 design §5–§7）。exact SHA `91f9053c` 的主 CI run 48625235633：33 个作业里 26 个通过，三格红——design links（本 RFC 删 `clarify/seal.ts` 后 RFC-395 research 的一条 Markdown 链接失效，修复提交 `0189a0ac` 改指新位置，其 run 48631540072 的 static checks 通过）、system-mocks 孤儿进程超时与 macOS e2e 分片 2/2 两次没分到 runner（环境性，见 `docs/audit-backlog.md`）；后继证据：`6041f44f`（只多文档）的 run 48638111757 完整档 30 个作业全绿，含 macOS e2e 两个分片。
  用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读
  subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）第五批之一——清单的 `collaboration/infrastructure/clarify/autoDispatch.ts`
  与 `clarify/service.ts` 的答复链部分，补入同链的 `clarify/seal.ts` 与 `clarify/rerunLedger.ts`；S17（跨 context 表访问清偿）模块账本的最后一条（`committed_events`）。
  第五批之二为 RFC-684（`service.ts` 余下的开轮、交叉澄清短路与运行期机制，及 `collaborationWorkgroupClarify.ts`）。

## 1. 背景（调研于 HEAD `fb44014c`）

- 澄清的答复链：作答落定（`clarify/seal.ts` 的 `sealRoundQuestions`，一笔事务里先读后判再写，7 个错误都在回调里抛，事务之间调 task-execution 的参与者）→ 自动派发
  （`clarify/autoDispatch.ts`，1,350 行：快捷决定通道、整轮落定、自回滚的两层锁区、设计者聚合派发、提交后的收敛重建、调度节拍里的延后派发）→ 重跑账本规则（`clarify/rerunLedger.ts`）。
  三个文件里的编排都整段停在 infrastructure，按 RFC-294 C10 应在 application，规则进 domain，infrastructure 只留端口实现。
- `autoDispatch.ts` 自己不开事务：事务边界只在落定与问题派发里；其余是根句柄上的读（21 处）、进程内的两层锁区与端口调用。
- S17 模块账本在 RFC-682 之后只剩一条：`autoDispatch.ts:627-638` 按 `operation_ref` 读回一次决定所派发的
  `collaboration.question-dispatch-committed.v1` 事件（重建幂等的派发结果）——不是游标、也不是发布（账本 `why` 的描述不准）。平台的已提交事件读文件
  （`platform/events/committed/committedEventReads.ts`，RFC-657）当时就为这条读预留了位置。

## 2. 目标

- **用例进 application**：落定、自动派发（四个入口）与重跑账本规则进 collaboration 的 `application/clarify/`；纯规则（派发结果合并、从任务快照解析澄清节点）进 domain；
  三个旧文件删除、不留转出；`service.ts` 里落定用的作答整理随迁，其余留给 RFC-684。
- **形状**：落定用 RFC-679 / 681 的事务内会话；自动派发用一成员一条 HEAD 语句的读端口，外加既有端口（写信号量、工作区回滚、问题派发、决定日志、记忆蒸馏、提交屏障、提交后发布）。
- **S17 收口**：平台加按操作读已提交事件的函数（语句逐字），collaboration 经端口取用；模块账本 1 → 0、`INITIAL_DEBT` 与 `OPEN_SUCCESSORS` 清空，S17 退出门达成。
- **不变**：每条语句（SQL、绑定值、次序、句柄）、事务边界与锁序（任务锁 → 轮次锁；写信号量 A 包问题写锁 B）、每个错误在原处抛、时钟与 id、提交后次序、已提交事件身份、
  HTTP / MCP 的请求与应答。

## 3. 非目标

- RFC-684 的范围（开轮 `createClarifyRound`、交叉澄清短路、运行期机制、`collaborationWorkgroupClarify.ts`）；提问与评审两批；`clarifyFollowupStore.ts`（S20 的追问族）与决定日志
  `clarifyDecision.ts`（与提问、评审的决定日志一并处理）；任何行为修正；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无（澄清的作答、落定、快捷决定、自动派发与延后派发的请求 / 应答 / 事件不变）。

## 6. 验收标准

- **AC-1 落位**：三个旧文件删除、无转出；用例在 application、纯规则在 domain；语句只在 infrastructure 的会话与读端口实现里；平台的按操作读在 `committedEventReads.ts`。
- **AC-2 分层与账本**：application / domain 不取 infrastructure、drizzle、持久化类型（`module-layer-violations` 保持 0）；模块账本 1 → 0、`INITIAL_DEBT` 空、`OPEN_SUCCESSORS` 空，
  S17 在 RFC-294 plan / design 标为 Done。
- **AC-3 行为**：两个引擎上对 HEAD 完整对拍（设计门与实现门各一次）0 差异；新增入库的双引擎黄金（HEAD 录、候选重放）；既有澄清套件全过。
- **AC-4 门的计数**：RFC-653 不降、发现为 0（按实测收紧下限）；RFC-662 预言零漂移；RFC-673 单例普查不增；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
