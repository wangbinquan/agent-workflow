# RFC-684 设计：澄清开轮、交叉澄清短路与工作组澄清机制的用例归位 application

落点：collaboration 的 `application/clarify/`（用例）、`application/ports/`（会话、运行器、读端口、停门端口与依赖）、`domain/clarify/`（重跑就绪规则）、
`infrastructure/clarify/`（会话、运行器与读端口实现、轮次投影、停门端口实现）。RFC-294 S15 第五批之二。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **范围**：RFC-683 之后 `clarify/service.ts` 余下的全部用例与 `collaborationWorkgroupClarify.ts`（补入 S15 清单），约 1.0k 行，两个文件删除、不留转出。死导出随删：
   `findClarifyNodeIdForAgent`（无调用方）、末尾的常量与类型转出（`:856-869`，无消费方）。测试改取 RFC-683 新增的 `tests/helpers/clarifyUseCases.ts`（以生产工厂构造、保持旧签名），
   本批只给助手补上七个用例的包装；与 RFC-683 重叠的 33 个测试文件已改取助手，本批只改其余文件与文本锁。
2. **形状**：
   - **两笔写事务**——交叉澄清短路（`withTaskExecutionWrite`）、自治撤销（`databaseSessionFor(db).transaction`）——取 RFC-679 / 681 的事务内会话：运行器两个成员，各内联转交 HEAD 的原语；
     会话成员各为 HEAD 的一次调用（围栏、置完成；读开着的自身轮次、读停门运行状态、取消停门运行、取消轮次〔`createClarifyAnswerWritePort(db).transition(…, tx)`，根句柄造端口、
     事务句柄执行，原样〕、退回指派），读成员返回查询本身；回调体由 application 内联写，自治撤销里非法转移的裸 `Error` 仍在回调里抛。
   - **根句柄上的读**取 RFC-675 / 682 的读端口：一条语句的成员交回查询本身（同轮门运行的轮次、单条运行、交叉轮次的最大轮次、定义上下文、派发上下文、提问者与问者的停止指令、
     自身轮次的问者）；轮次投影（读行 → 作答投影 → `rowToRound`）整段交回 DTO（读回新轮次、交叉节点的最新轮次）——映射用 infrastructure 的解码器，不含判定。
   - **停门**经新端口 `HumanGateParkPort.park({ prepared, executionContext?, now })`，infrastructure 实现以 HEAD 的入参对象原样调 `parkPreparedHumanGate`
     （`createHumanGateOpenParticipantScope`、`db`、历史限制、工作区在场、终态工作区清理、内容存储）；RFC-687 的评审派发复用。task-execution 里闲置的
     `CollaborationTaskRuntimeOperations.humanGates.parkPrepared` 只收 `token`，与 HEAD 传整个执行上下文不同，不取用（§3）。
   - **准备开门**：application 直接调本模块的应用入口 `prepareClarifyGateOpen`，命令上下文由依赖里的工厂在 HEAD 的同一位置造出（`commandContext()`，infrastructure 以
     `createCollaborationCommandContext` 实现）；`currentTaskExecutionContext` 取 task-execution 的 public participants（application 已有先例）。
   - **实时帧**经依赖里的广播函数（RFC-679 `workgroupTaskRoom.ts:215` 的做法），application 不取 `RealtimeTopicFamily`；在运行器返回之后发，次序不变。
3. **设计者重跑就绪**归本批（调研问题 2）：逐个兄弟节点读最新轮次（读端口的轮次投影成员，顺序与 HEAD 相同——HEAD 的循环只 `continue`、不提前退出，读完全部兄弟再判与边读边判
   发出的语句相同），判定（待定、按派发来源放行、已消费跳过、continue 的来源）进 `domain/clarify/designerRerunReadiness.ts` 的纯函数。问题派发（仍在 infrastructure，RFC-689 迁）的
   `assertDesignerReady` 改调 application 的用例、以 infrastructure 的读端口实现取读（infrastructure → application 合乎分层规则，`rfc294-review-module-layer-rules.test.ts:13-14`）。
4. **开轮**整段进 application：模式校验（自身走 `ClarifyEnvelopeBodySchema`、交叉逐题 `ClarifyQuestionSchema`）、同轮门运行查找（循环与帧内轮次的判定在 application，每轮一次单条运行读）、
   交叉轮次推导、定义上下文与 422、思维导图校验、来源快照摘要（`sha256Hex`）、准备、停门、读回与裸 `Error`、截断告警日志。入参保持 HEAD 的业务字段（含 `now` 覆盖与执行上下文）；
   数据库、参与者绑定、历史限制、内容存储、角色策略与任务锁不再进用例，由适配造端口时取用。
5. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄）；两笔事务的原语与回调内次序；读端口的单条成员交回查询本身；
   - 时钟：开轮取一次 `now()`（自身的门运行读之前），准备与停门都用它；短路在事务前取一次 `Date.now()`；自治撤销每次取消停门运行、每次退回指派各取一次 `Date.now()`，位置在相应语句的入参里；
     本批无 `ulid`（准备里的 `ulid(requestedAt)` 在 `prepareClarifyGateOpen`，不动）；
   - 错误构造点原样：开轮 3 个 `ValidationError`（`clarify-node-run-not-parkable`、`clarify-task-not-found`、`clarify-questions-malformed`）与读回缺失的裸 `Error`；自治撤销的裸 `Error`；
     模式校验抛的 ZodError 由 zod 构造（RFC-662 按码计，预言零漂移）；`isTaskClarifySuppressed` 的 try / catch 范围原样（派发上下文读在 try 之外）；
   - 自治撤销：根句柄上的模式读只在入参无 `mode` 时发生；提交后先发全部 `node.status`、再发全部 `wg.assignment.updated`；
   - 运行期机制适配的两处延迟 `import` 保留：用例要的端口与依赖由 infrastructure 构造，所以每处延迟两个 import（application 的用例、`roundStore.ts` 的工厂），同 RFC-683 §0.4；
     守的是载入时机，不是 `backend-value-scc`（RFC-683 设计门实测：延迟改静态后仍为 0）；`isTaskClarifySuppressed` / `dismissOpenClarifyParksForAutonomous` 照旧静态取用；
     不加模块级状态（RFC-673）；
   - 行类型：application 不取 `PersistenceTables`——`ClarifyRoundDto` 与读端口的行形状在端口文件里以结构化类型给出，infrastructure 加类型级检查（RFC-681 的做法）。
6. **文件布局**（设计门定稿）：

   | 文件                                                                                   | 内容                                                                                 |
   | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
   | `domain/clarify/designerRerunReadiness.ts`（新）                                       | 重跑就绪的纯判定与其类型                                                             |
   | `application/clarify/openRound.ts`（新）                                               | `createClarifyRound`、`findSelfGateRunForShard`                                      |
   | `application/clarify/designerReadiness.ts`（新）                                       | `evaluateDesignerRerunReadiness`                                                     |
   | `application/clarify/crossClarifyShortCircuit.ts`（新）                                | `dispatchCrossClarifyNode`、`resolveCrossNodeStopped`                                |
   | `application/clarify/workgroupClarify.ts`（新）                                        | `isTaskClarifySuppressed`、`dismissOpenClarifyParksForAutonomous`                    |
   | `application/ports/clarifyRounds.ts`、`humanGatePark.ts`（新）                         | `ClarifyRoundDto`、读端口、两个会话与运行器、停门端口、依赖                          |
   | `infrastructure/clarify/roundStore.ts`（新）                                           | 读端口、运行器与会话的实现（语句逐字）、`rowToRound`、停门端口与命令上下文工厂的实现 |
   | `infrastructure/clarify/service.ts`、`infrastructure/collaborationWorkgroupClarify.ts` | 删除                                                                                 |
   | `infrastructure/collaborationRuntimeMechanics.ts`                                      | 造端口、改取 application 的四个用例（HEAD 延迟的两处，用例与工厂都延迟）             |
   | `infrastructure/taskQuestionDispatch.ts`                                               | `assertDesignerReady` 改调 application 的就绪判定（读端口由 infrastructure 实现）    |

## 1. 盘点（HEAD `da32c89e`，调研；RFC-683 提交后由设计门复核行号）

- `service.ts`（869 行，RFC-683 迁走约 75 行）：
  - `createClarifyRound` `:262-459`：`now` `:265`、一次取时 `:279`；模式校验 `:275-276`；自身查找 `:284`（`findSelfGateRunForShard` `:461-506`，按 `created_at` 升序 `:481-496`、
    每轮一次运行读 `:497-504`）与 422 `:299`；交叉轮次 `:308-322`；定义上下文 `:330-341` 与 422 `:343`、`:349`；摘要 `:361-379`；准备 `:380-423`；停门 `:426-437`；读回 `:439-445`、
    裸 `Error` `:447`；告警 `:451-456`。调用链：`collaborationRuntimeMechanics.ts:74-117`（延迟 import `:75`）← `task-execution/composition/agentNodeExecution.ts:162-168` ←
    `runAgentSingleNode.ts:1269`（交叉）、`:1320`（自身）、`runWorkgroupHost.ts:323`。41 个测试文件拿它做夹具。
  - `evaluateDesignerRerunReadiness` `:567-641`（类型 `:512-551`）：唯一的生产调用方 `taskQuestionDispatch.ts:2400`。
  - `dispatchCrossClarifyNode` `:665-717`（事务 `:694-713`）与 `resolveCrossNodeStopped` `:729-739`：机制 `inspectCrossClarify`（`:66-73`，延迟 import `:67`）←
    `humanGateNodeExecution.ts:92-93` ← `runCrossClarifyNode.ts:109`。
  - `rowToRound` `:135-166`（本文件内两处）；死导出 `findClarifyNodeIdForAgent` `:816-821`、`:856-869`。
- `collaborationWorkgroupClarify.ts`（211 行）：`isTaskClarifySuppressed` `:51-87`（机制 `:149-150` ← `agentNodeExecution.ts:169` ← `runWorkgroupHost.ts:211, :284, :350`）；
  `dismissOpenClarifyParksForAutonomous` `:94-211`（事务 `:113-191`，无 `ORDER BY` 的开着轮次 `:118-132`，提交后两轮发帧 `:193-209`；机制 `:151-157` ←
  `agentNodeExecution.ts:170-171` ← `runWorkgroupHost.ts:356`）。
- 错误：开轮 3 个（RFC-662），另有两个裸 `Error`（`service.ts:447`、`collaborationWorkgroupClarify.ts:171`）。RFC-653：两个内联作用域（`service.ts:694`、`collaborationWorkgroupClarify.ts:113`），
  0 转发、0 未解析；全仓 604 / 171 / 70 / 25 / 0（RFC-683 之后以其实测为准）。RFC-673：本批文件无条目。表：只有 `clarify_rounds`（collaboration 自有），S17 无变化。
- 测试：取这两个文件的 43 个（与 RFC-683 重叠 33 个），另有约 16 个文本锁文件。

## 2. 测试策略

- **新守卫** `tests/rfc684-clarify-round-open-application-boundary.test.ts`：
  - 落位：两个文件删除、无转出；七个用例在 application；就绪规则在 domain；
  - 分层：application / domain 不取 infrastructure、drizzle、持久化类型与实时主题类型；
  - 语句只在 `infrastructure/clarify/roundStore.ts`；运行器两个成员各内联转交 HEAD 的原语；回调内联在用例里、错误在回调里抛；
  - 次序锚点：开轮的取时在第一个读之前、准备在停门之前、读回在停门之后；短路的取时在运行器之前；自治撤销的帧在运行器返回之后、`node.status` 在前；
  - 时钟个数、错误构造点、机制适配的延迟 import（两处，各两个目标）、问题派发改调 application；
  - 负对照（逐条喂伪造源码）。
- **入库黄金**（HEAD 录、候选重放；RFC-681 §7、RFC-682 §7 的做法：行差在编号后排序、PostgreSQL 每个场景关 autovacuum、并发读保留多重集合、遮蔽工具链写的文案——这里是 zod 的
  校验报错）：自身开新轮 / 同轮复用（pending、running、awaiting_human）/ 不可复用 422；交叉推导轮次与帧隔离；思维导图通过与 422；任务缺失 422；交叉短路的停止 / 等待 / 无提问者；
  反问许可的各分支（无配置、无人类成员、预算 0、停止指令、次数到顶、配置坏掉吞成 false）；自治撤销（自由协作与领导者两种模式、批量与消息分片键、停门运行在与不在）连同帧；
  设计者就绪（无兄弟、缺轮次、awaiting 且来源被派发 / 未派发、已消费、answered 的 continue / stop、abandoned、帧隔离）。记每条语句、端口调用（准备与停门的入参、参与者调用）、帧、
  行差与应答或错误。
- **行为套件**（两个引擎）：取这两个文件的测试（`cross-clarify-*`、`clarify-baseline-*`、`scheduler-cross-clarify-dispatch`、`rfc359-w7-collaboration-mechanics-conformance`、
  `rfc349-collaboration-runtime-mechanics`、`rfc677`、`rfc181`、`rfc395-a2-task-definition`、`rfc395-a3-sites-b`、`rfc120-*`、`rfc128-*`、`rfc172`、`rfc490` 等）。时序敏感的
  （`cross-clarify-service:836-911`、`scheduler-cross-clarify-dispatch` 60 s、`rfc128-p5-d` 5 s 看门狗、`rfc395-workgroup-clarify-continuation:141-210`）不以重跑掩盖。
- **随改的锁**：`rfc317-transition-table-oracle`（`service.ts:done` 站点改键）、`rfc395-clarify-answer-boundary`、`rfc395-task-definition-boundary`、
  `cross-clarify-designer-rerun-no-rollback`、`rfc064`、`rfc123`、`rfc333-human-gate-source-locks`（调用清单）、`rfc341`、`rfc359-t7-owner-fences`（P0 阶段文件，用例名不动）、
  `rfc359-w55`（语法树抽取改写）、`rfc454`、`rfc481`、`rfc526`、`rfc677`（撤销的形状）、`scripts/ci/rfc359-p0-mutations-core.ts` 的 `sourceFiles`（`rfc359-w14` 逐条断言存在）；
  RFC-624 迁移规则（迁走名字的禁止 import）；RFC-653 下限；guard-manifest（新守卫一行、受影响守卫的行数）。`fixtures/rfc372-clarify-service-inverse.json` 若确认无人读取，随删。

## 3. 偏离与余项

- 无偏离。
- 余项：
  - `isTaskClarifySuppressed` 与 `workgroupClarifyAskGate.ts` 的规则重复（`countClarifyAsks` 与 `:35-48`、许可规则与 `:50-67`）：合一会改变一个调用方的取值路径，本批只搬不并，另行处理；
  - task-execution 闲置的 `CollaborationTaskRuntimeOperations.humanGates.parkPrepared`（只收 `token`）：本批不取用，是否删除由设计门核对其消费方后在 §5 记；
  - 提问看板（RFC-688）与问题派发（RFC-689，届时 `assertDesignerReady` 随派发进 application，直接取就绪用例）。

## 4. RFC-294 演进

S15 第五批之二：澄清的用例全部进 application，`clarify/service.ts` 与 `collaborationWorkgroupClarify.ts` 删除；澄清的 infrastructure 只余 `queue.ts`（读投影与提示渲染）与端口实现。
S15 余提问（RFC-688 看板、RFC-689 派发）与评审（RFC-685～687）；建议次序 683 → 684 → 685 → 688 → 689 → 686 → 687（共享 RFC-624 规则、guard-manifest 与 RFC-653 下限，逐个收口）。

## 5. 设计门（待做；排在 RFC-683 提交之后）
