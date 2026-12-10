# RFC-684 澄清开轮、交叉澄清短路与工作组澄清机制的用例归位 application（RFC-294 S15 第五批之二）

- **状态**：Draft（2026-12-10：调研完成〔只读 subagent，HEAD `da32c89e`〕；设计门、集中验证与实现门通过〔design §5–§7：设计门无阻断、5 条应改与细项已并入 §0–§3；实现门无阻断无应改、4 条细项已改〕，待推送与 CI；设计门与实现排在 RFC-683 提交之后——同一个 `clarify/service.ts`，共用 RFC-683 新增的
  `tests/helpers/clarifyUseCases.ts`，并共享 RFC-624 迁移规则、RFC-653 下限与 guard-manifest）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，
  不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）第五批之二。第五批之一为
  [RFC-683](../RFC-683-clarify-answer-chain-application/proposal.md)（答复链：落定、自动派发、重跑账本）；本批收 `clarify/service.ts` 余下的全部用例与
  `collaborationWorkgroupClarify.ts`（本批补入 S15 清单），两个文件删除。

## 1. 背景（调研于 HEAD `da32c89e`）

- RFC-683 迁走 `service.ts` 的 `sealAnswersServerSide` 与 `resolveClarifyNodeFromTaskSnapshot` 之后，这个文件还剩：
  - **开轮** `createClarifyRound`（`:262-459`）：自身澄清复用同轮的门运行（`findSelfGateRunForShard` `:461-506`），交叉澄清按 `(节点, loop_iter)` 推出轮次；读任务的定义上下文，
    思维导图模式校验，算来源快照摘要，经 collaboration 的应用入口 `prepareClarifyGateOpen` 准备开门，再经 task-execution 的 `parkPreparedHumanGate` 停门，最后读回轮次投影。
    运行期唯一的调用链：任务执行的 agent 节点 → 运行期机制适配 `openAgentClarify`（延迟 import）。
  - **设计者重跑就绪判定** `evaluateDesignerRerunReadiness`（`:567-641`）：逐个读指向设计者的交叉澄清节点的最新轮次，判定能否重跑、哪些轮次喂给外部反馈。唯一的生产调用方是问题派发
    （`taskQuestionDispatch.ts:2400`）。
  - **交叉澄清短路** `dispatchCrossClarifyNode`（`:665-717`）与 `resolveCrossNodeStopped`（`:729-739`）：提问者节点的持久停止指令在时，一笔写事务把待定的交叉澄清运行直接置完成。
  - 行到 DTO 的映射 `rowToRound` 与死导出（`findClarifyNodeIdForAgent` 无调用方、末尾的常量与类型转出无消费方）。
- `collaborationWorkgroupClarify.ts`（211 行）：工作组的**实时反问许可**（`isTaskClarifySuppressed`：成员构成、反问预算、停止指令、已问次数）与**自治时撤销开着的反问**
  （`dismissOpenClarifyParksForAutonomous`：一笔事务里逐轮取消停着的门运行、取消轮次、把工作组指派按模式退回，提交后发两类实时帧）。整段用例在 infrastructure，此前不在 S15 清单里。
- 判定与编排整段在 infrastructure，按 RFC-294 C10 应在 application，纯规则应在 domain。只读写 collaboration 自己的表（`clarify_rounds`），任务执行侧的读写经既有参与者绑定；
  不在 S17 账本里。

## 2. 目标

- **用例进 application**：开轮（连同同轮门运行的查找）、设计者重跑就绪、交叉澄清短路、实时反问许可、自治撤销，进 collaboration 的 `application/clarify/`；
  重跑就绪的判定规则进 domain。
- **形状**（同 RFC-683）：
  - 两笔写事务（短路、自治撤销）取 RFC-679 / 681 的事务内会话：运行器内联转交 HEAD 的原语，会话成员各为 HEAD 的一次调用，回调内联在用例里，错误都在回调里抛；
  - 根句柄上的读取 RFC-675 / 682 的读端口：一条语句的成员交回查询本身，轮次投影（读行、作答投影、映射）整段交回；
  - 停门经新端口（RFC-687 的评审派发复用）；实时帧经广播依赖（RFC-679 的做法），application 不取实时主题类型。
- **两个文件删除**：`clarify/service.ts`、`collaborationWorkgroupClarify.ts`；运行期机制适配改取 application（延迟 import 保留）；问题派发（仍在 infrastructure，RFC-689 迁）
  改调 application 的就绪判定。
- **不变**：
  - 每条语句（SQL、绑定值、次序、句柄）；两笔事务的原语与回调内的次序；
  - 每个错误的构造点与码、时钟的位置（开轮一次 `now()`、短路一次 `Date.now()`、自治撤销每次取消与每次退回各一次）；
  - 提交后实时帧的种类与次序；准备与停门的入参；
  - 运行期机制的合同与返回。

## 3. 非目标

- RFC-683 的范围；提问看板与问题派发（RFC-688、RFC-689）；评审（RFC-685～687）；`clarify/queue.ts`（读投影与提示渲染，留在 infrastructure，RFC-683 §0 已定）；
  `isTaskClarifySuppressed` 与 `workgroupClarifyAskGate.ts` 的规则重复（合一会改变一个调用方的取值路径，另行处理）；任何行为修正；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无（澄清开轮、交叉澄清短路、工作组反问许可与自治撤销的行为、事件与实时帧不变）。

## 6. 验收标准

- **AC-1 落位**：上述用例在 application、就绪规则在 domain；语句只在 infrastructure 的会话、运行器与读端口实现里；两个文件删除、不留转出；运行期机制适配与问题派发改取 application。
- **AC-2 分层**：application / domain 不取 infrastructure、drizzle、持久化类型与实时主题类型（`module-layer-violations` 保持 0）；`backend-value-scc` 0；
  `application-direct-effect-files` 0。
- **AC-3 行为**：两个引擎上对 HEAD 完整对拍（设计门与实现门各一次）0 差异；新增入库的双引擎黄金（HEAD 录、候选重放）；既有澄清套件全过。
- **AC-4 门的计数**：RFC-653 不降、发现为 0（按实测收紧下限）；RFC-662 预言零漂移；RFC-673 单例普查不增；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
