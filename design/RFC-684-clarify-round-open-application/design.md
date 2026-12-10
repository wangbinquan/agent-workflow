# RFC-684 设计：澄清开轮、交叉澄清短路与工作组澄清机制的用例归位 application

落点：collaboration 的 `application/clarify/`（用例）、`application/ports/`（会话、运行器、读端口、停门端口与依赖）、`domain/clarifyDesignerRerunReadiness.ts`（重跑就绪规则）、
`infrastructure/clarify/`（会话、运行器与读端口实现、轮次投影、停门端口实现）。RFC-294 S15 第五批之二。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿，§5）

1. **范围**：RFC-683 之后 `clarify/service.ts` 余下的全部用例与 `collaborationWorkgroupClarify.ts`（补入 S15 清单），约 1.0k 行，两个文件删除、不留转出。死导出随删：
   `findClarifyNodeIdForAgent`（无调用方）、末尾的常量与类型转出（`:757-772`，无消费方）。另删两处死物（设计门核实零消费方）：task-execution
   `application/ports/collaborationRuntimeMechanics.ts` 的 `CollaborationTaskRuntimeOperations`（最后的使用者随 RFC-359 W7 `a51e1e363` 退役，公开转出随 RFC-375 `0360e116d` 删除）；
   `tests/fixtures/rfc372-clarify-service-inverse.json` 与读它的 `inverseRfc372ClarifyService`（无调用方；同文件的 `inverseRfc372ClarifyRootBinding` 照留）。测试改取 RFC-683 新增的
   `tests/helpers/clarifyUseCases.ts`（以生产工厂构造、保持旧签名），本批给助手补七个用例的包装；取这两个文件的 43 个测试文件都还从旧路径取用例——32 个已为别的名字取了助手
   （合并 import），11 个新取助手。
2. **形状**：
   - **两笔写事务**——交叉澄清短路（`withTaskExecutionWrite`）、自治撤销（`databaseSessionFor(db).transaction`）——取 RFC-679 / 681 的事务内会话：运行器
     `ClarifyRoundTransactions { shortCircuit, dismissal }` 两个成员，各内联转交 HEAD 的原语；会话成员各为 HEAD 的一次调用（短路 `fence`、`setNodeRunStatus`；撤销 `openSelfRounds`、
     `parkRunStatus`、`setNodeRunStatus`、`cancelRound`〔`createClarifyAnswerWritePort(db).transition(…, tx)`，根句柄造端口、事务句柄执行，原样〕、`requeueAssignments`），读成员返回
     查询本身；成员取 HEAD 的请求对象，转移字面量与时钟仍在 application（参与者工厂因此在取时之后才造，它不发语句，不可观察）；回调体由 application 内联写，自治撤销里非法转移的
     裸 `Error` 仍在回调里抛。
   - **根句柄上的读**取 RFC-675 / 682 的读端口 `ClarifyRoundReads`（10 个成员）：一条语句或一次参与者调用的成员交回查询本身（`selfGateRounds`、`gateRuns`、`latestCrossIterations`、
     `taskDefinitionContexts`、`questionerDirective`、`dispatchContexts`、`askerDirective`、`selfRoundAskers`）；轮次投影（读行 → 作答投影 → `rowToRound`）整段交回 DTO
     （`roundById` 读回新轮次、`latestCrossRound` 交叉节点的最新轮次）——映射用 infrastructure 的解码器，不含判定。
   - **停门**经新端口 `HumanGateParkPort.park({ prepared, executionContext?, now })`（`application/ports/humanGatePark.ts`），infrastructure 实现以 HEAD 的入参对象原样调
     `parkPreparedHumanGate`（`createHumanGateOpenParticipantScope`、`db`、历史限制、工作区在场、终态工作区清理、内容存储）；RFC-687 的评审派发复用。
   - **准备开门**：application 直接调本模块的应用入口 `prepareClarifyGateOpen`，命令上下文由依赖里的工厂在 HEAD 的同一位置造出（`commandContext()`，infrastructure 以
     `createCollaborationCommandContext` 实现）；`currentTaskExecutionContext` 取 task-execution 的 public participants（application 已有先例）。
   - **实时帧**经依赖里的广播函数（RFC-679 `workgroupTaskRoom.ts:215` 的做法），application 不取 `RealtimeTopicFamily`；在运行器返回之后发，次序不变。
   - **依赖类型**：`ClarifyRoundOpenDependencies`、`CrossClarifyShortCircuitDependencies`、`WorkgroupClarifyDependencies` 与 `ClarifyRoundDto` 在 `application/ports/clarifyRounds.ts`；
     轮次种类取 shared 的 `ClarifyRoundKind`（HEAD 在 `service.ts` 另声明了一份相同的，不再重复）。适配按调用造依赖（HEAD 也按调用传 `db`）；问题派发就地造读端口。
3. **设计者重跑就绪**归本批（调研问题 2）：逐个兄弟节点读最新轮次（读端口的 `latestCrossRound`，顺序与 HEAD 相同——HEAD 的循环只 `continue`、不提前退出，读完全部兄弟再判与边读边判
   发出的语句相同），判定（待定、按派发来源放行、已消费跳过、continue 的来源）进 `domain/clarifyDesignerRerunReadiness.ts` 的纯函数 `judgeDesignerRerunReadiness`（与模块里九个
   平铺的 `clarify*` 领域文件同列，不另开 `domain/clarify/`）。问题派发（仍在 infrastructure，RFC-689 迁）的 `assertDesignerReady` 改调 application 的用例、以 infrastructure 的读端口实现
   取读（infrastructure → application 合乎分层规则，`rfc294-review-module-layer-rules.test.ts:13-14`）。
4. **开轮**整段进 application：模式校验（自身走 `ClarifyEnvelopeBodySchema`、交叉逐题 `ClarifyQuestionSchema`）、同轮门运行查找（循环与帧内轮次的判定在 application，每轮一次单条运行读）、
   交叉轮次推导、定义上下文与 422、思维导图校验、来源快照摘要（`sha256Hex`）、准备、停门、读回与裸 `Error`、截断告警日志。入参保持 HEAD 的业务字段（含 `now` 覆盖与执行上下文）；
   数据库、参与者绑定、历史限制、内容存储、角色策略与任务锁不再进用例，由适配造端口时取用。
5. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄）；两笔事务的原语与回调内次序；读端口的单条成员交回查询本身；
   - 时钟：开轮取一次 `now()`（自身的门运行读之前），准备与停门都用它；短路在事务前取一次 `Date.now()`；自治撤销每次取消停门运行、每次退回指派各取一次 `Date.now()`，位置在相应语句的入参里；
     答复写端口每次取消轮次在端口内部另取一次（`clarifyAnswerWrite.ts` 的 `input.now ?? Date.now()`，不动，黄金照录）；本批无 `ulid`（准备里的 `ulid(requestedAt)` 在
     `prepareClarifyGateOpen`，不动）；
   - 错误构造点原样：开轮 3 个 `ValidationError`（`clarify-node-run-not-parkable`、`clarify-task-not-found`、`clarify-questions-malformed`）与读回缺失的裸 `Error`；自治撤销的裸 `Error`
     （`to` 只会是 `open` 或 `dispatched`，都被接受，HEAD 起就不可达；照原样留在回调里，位置只由守卫钉）；模式校验抛的 ZodError 由 zod 构造（RFC-662 按码计，预言零漂移）；
     `isTaskClarifySuppressed` 的 try / catch 范围原样（派发上下文读在 try 之外）；
   - 自治撤销：根句柄上的模式读只在入参无 `mode` 时发生；提交后先发全部 `node.status`、再发全部 `wg.assignment.updated`；
   - **运行期机制适配的 import 方式**：HEAD 在开轮与交叉澄清短路两处各 `await import('./clarify/service')` 一次，工作组两个用例静态取用。本批每处仍延迟一个 import——application 的用例；
     端口工厂取文件顶部对 `clarify/roundStore.ts` 的静态 import（工作组两个用例本来就要静态取它，再动态取同一个模块只多一次 `await`）。这只是沿用 HEAD 每个调用点的 import 方式
     （RFC-294 S15 各批同此），**不**守载入时机：HEAD 的 `clarify/service.ts` 经 `bootstrap/crossContextClosure.ts` → `collaboration/composition.ts:161` →
     `clarifyContinuationConvergence.ts:6-7` → `clarify/autoDispatchStore.ts:25` → `taskQuestionDispatch.ts:82` 早在启动的静态闭包里，延迟从未推迟载入；本批之后两个用例模块只经这两处
     载入，于是首次调用时才载入（HEAD 随 `service.ts` 在启动时载入）——除纯工厂造的日志器外无模块级状态（RFC-673），不可观察。也不是为了 `backend-value-scc`（设计门实测四处全改静态后
     架构报告不变、仍为 0）。同一错误理由在 RFC-683 的三处注释（`clarifyDecisionCommand.ts`、`taskDagCollaborationOperations.ts`、RFC-683 守卫）随本批订正；不加模块级状态；
   - 行类型：application 不取 `PersistenceTables`。`ClarifyRoundDto` 不是表行别名（`rowToRound` 留在 infrastructure），读端口的行是窄投影，编译器按赋值检查，不另加类型级检查。
6. **文件布局**（设计门定稿）：

   | 文件                                                                                   | 内容                                                                                                                      |
   | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
   | `domain/clarifyDesignerRerunReadiness.ts`（新）                                        | 重跑就绪的纯判定与其类型                                                                                                  |
   | `application/clarify/openRound.ts`（新）                                               | `createClarifyRound`、`findSelfGateRunForShard`                                                                           |
   | `application/clarify/designerReadiness.ts`（新）                                       | `evaluateDesignerRerunReadiness`                                                                                          |
   | `application/clarify/crossClarifyShortCircuit.ts`（新）                                | `dispatchCrossClarifyNode`、`resolveCrossNodeStopped`                                                                     |
   | `application/clarify/workgroupClarify.ts`（新）                                        | `isTaskClarifySuppressed`、`dismissOpenClarifyParksForAutonomous`（及 `canRequeueAssignment`、`countClarifyAsks` 的过滤） |
   | `application/ports/clarifyRounds.ts`、`humanGatePark.ts`（新）                         | `ClarifyRoundDto`、读端口、两个会话与运行器、三个依赖类型、广播帧类型；停门端口                                           |
   | `infrastructure/clarify/roundStore.ts`（新）                                           | 读端口、运行器与会话的实现（语句逐字）、`rowToRound`、`kindIs`、`frameIs`、停门端口与命令上下文工厂的实现、三个依赖工厂   |
   | `infrastructure/clarify/service.ts`、`infrastructure/collaborationWorkgroupClarify.ts` | 删除                                                                                                                      |
   | `infrastructure/collaborationRuntimeMechanics.ts`                                      | 改取 application 的四个用例：HEAD 延迟的两处各延迟一个 import（用例），端口工厂与工作组用例静态取                         |
   | `infrastructure/taskQuestionDispatch.ts`                                               | `assertDesignerReady` 改调 application 的就绪判定（读端口由 infrastructure 实现）                                         |
   | task-execution `application/ports/collaborationRuntimeMechanics.ts`                    | 删零消费方的 `CollaborationTaskRuntimeOperations`                                                                         |

## 1. 盘点（调研于 HEAD `da32c89e`；行号按 RFC-683 提交后的 HEAD `752ef5deb`，设计门复核）

- `service.ts`（772 行）：
  - `createClarifyRound` `:261-458`：`now` `:264`、一次取时 `:278`；模式校验 `:274-275`；自身查找 `:283`（`findSelfGateRunForShard` `:460-505`，按 `created_at` 升序 `:480-495`、
    每轮一次运行读 `:496-503`）与 422 `:298`；交叉轮次 `:307-321`；定义上下文 `:329-340` 与 422 `:342`、`:348`；摘要 `:360-378`；准备 `:379-422`；停门 `:425-436`；读回 `:438-444`、
    裸 `Error` `:446`；告警 `:450-455`。调用链：`collaborationRuntimeMechanics.ts:74-117`（延迟 import `:75`）← `task-execution/composition/agentNodeExecution.ts:162-168` ←
    `runAgentSingleNode.ts:1269`（交叉）、`:1320`（自身）、`runWorkgroupHost.ts:323`。41 个测试文件拿它做夹具。
  - `evaluateDesignerRerunReadiness` `:566-640`（类型 `:511-550`）：唯一的生产调用方 `taskQuestionDispatch.ts:2400`，只读 `ready` 与待定节点 id（`:2400-2413`），`sources` 在生产里无读者。
  - `dispatchCrossClarifyNode` `:664-716`（事务 `:693-712`）与 `resolveCrossNodeStopped` `:728-738`：机制 `inspectCrossClarify`（`:66-73`，延迟 import `:67`）←
    `humanGateNodeExecution.ts:92-93` ← `runCrossClarifyNode.ts:109`。
  - `rowToRound` `:134-165`（本文件内两处）；死导出 `findClarifyNodeIdForAgent` `:750-755`、`:757-772`。
- `collaborationWorkgroupClarify.ts`（211 行）：`isTaskClarifySuppressed` `:51-87`（机制 `:149-150` ← `agentNodeExecution.ts:169` ← `runWorkgroupHost.ts:211, :284, :350`）；
  `dismissOpenClarifyParksForAutonomous` `:94-211`（事务 `:113-191`，无 `ORDER BY` 的开着轮次 `:118-132`，提交后两轮发帧 `:193-209`；机制 `:151-157` ←
  `agentNodeExecution.ts:170-171` ← `runWorkgroupHost.ts:356`）。
- 错误：开轮 3 个（RFC-662），另有两个裸 `Error`（`service.ts:446`、`collaborationWorkgroupClarify.ts:171`）。RFC-653：两个内联作用域（`service.ts:693`、`collaborationWorkgroupClarify.ts:113`），
  0 转发、0 未解析；RFC-683 之后全仓 605 / 174 / 71 / 25 / 0。RFC-673：本批文件无条目。表：只有 `clarify_rounds`（collaboration 自有），S17 无变化。
- 测试：43 个测试文件从这两个文件取用例（32 个已为别的名字取了 RFC-683 的助手），另有约 16 个文本锁文件。

## 2. 测试策略

- **新守卫** `tests/rfc684-clarify-round-open-application-boundary.test.ts`（9 个用例）：
  - 落位：两个文件删除、无转出；七个用例在 application、就绪规则在 domain，每个迁走或新增的名字只在其文件声明一次；
  - 分层：application / domain 不取 infrastructure、drizzle、持久化类型与实时主题类型；
  - 语句只在 `infrastructure/clarify/roundStore.ts`：读成员交回查询（两个投影交回 DTO），会话成员各为 HEAD 的一次调用且在事务句柄上，运行器各内联转交一次；它不做判定；
  - 回调内联在用例里、错误在回调里抛；停门与命令上下文的入参对象原样；
  - 次序锚点：开轮的取时在第一个读之前、准备 → 停门 → 读回；短路的取时在运行器之前；就绪读完全部兄弟（不提前退出）再判；许可的派发上下文读在 try / catch 之外；自治撤销的帧在运行器
    返回之后、`node.status` 在前；
  - 时钟个数、错误构造点（按函数）、机制适配的 import 方式（两处各一个延迟 import、工厂与工作组用例静态）、问题派发改调 application；
  - 负对照（逐条喂伪造源码）。
- **入库黄金** `tests/rfc684-clarify-round-open-goldens.test.ts`（助手 `tests/helpers/clarifyRoundOpenGoldens.ts`、夹具 `fixtures/rfc684-clarify-round-open-goldens.json`；HEAD 录、
  候选重放）：18 个场景、每个引擎 54 次调用——自身开新轮 / 重放 / 改形重发 / 父运行透传（S01）、同轮复用按门运行状态与不可复用 422（S02）、帧隔离（S03）、交叉推导轮次与截断日志（S04）、
  思维导图通过与 422（S05）、任务缺失与坏信封（S06）、显式的他人执行上下文（S07）、交叉短路的无提问者 / 等待 / continue / stop / 运行已前进（S08）、反问许可的各分支（S09）、自治撤销
  （领导者模式取自配置、调用方给的自由协作、无配置、配置里的自由协作；S10–S12、S18——生产调用方不传模式，S18 才分得出“取自配置”与缺省，实现门 N2）、经问题派发的设计者就绪（全部解决、缺轮次与等待、无兄弟的处理者、来源帧；S13–S16）、就绪入口直调（S17）。记每条语句
  及其 PostgreSQL 连接、端口调用（准备与停门的入参、参与者调用连同句柄）、帧、时钟与 id、行差、应答或错误与日志。沿用 RFC-681 / 682 / 683 §7 的做法：行差在 id 编号之后排序、
  PostgreSQL 每个场景关 autovacuum、zod 的报错文字遮掉、世界避开 `ORDER BY … LIMIT 1` 的并列；日志级别钉在 info（不随环境的 `LOG_LEVEL`），墙钟遮蔽覆盖到 2099（实现门 N1、N3）。RFC-682 那条“并发读保留多重集合”这里用不上：记录到的路径没有并发读（每个派发世界只有一个入口、一个前沿节点），本助手按派发次序记；日后加多入口的派发场景要补（实现门 N4）。本批新增三条：
  - **一个场景一个撤销世界**（设计门 S3）：撤销读开着轮次没有 `ORDER BY`，同一场景里前一次调用的 UPDATE 会让 PostgreSQL 把后一个世界的行排到插入次序之外（关了 autovacuum 也会；
    HEAD 与候选同样漂）。每个撤销世界单占一个场景，从刚截断的表起步；问题派发也有无序读，它的世界同样拆开。这条叠在 RFC-681 §7 的 autovacuum 规则之上。PostgreSQL 上撤销的帧序与结果序
    在 HEAD 就没有规定，不是回归。
  - **直调就绪入口**（设计门 S4）：就绪的 `sources` 没有生产读者（问题派发只读 `ready` 与待定 id），只经公开入口看不出“已消费 / answered continue / answered stop”的差别；S17 经
    `tests/helpers/clarifyUseCases.ts` 直接调就绪。HEAD 的录制经一次性的转出垫片取 HEAD 的函数（垫片只在录制副本里，不入库）。开轮返回的 `round` DTO 被机制适配丢弃（它只返回
    `intermediaryNodeRunId`），DTO 漏掉 `truncationWarnings`（变异 M31）CI 抓不到，生产里也没人能看到——明确接受。
  - **连接标签放旁表**（设计门 S5）：记“每条语句在哪条连接上跑”（RFC-683 §7）不得改记录项的形状——`rfc397-owner-fenced-writes-read-committed.test.ts:999` 断言整条
    `{ sql, values, failedWith }`。标签以 WeakMap 挂在记录项旁边（`tests/helpers/statementRecorder.ts` 的 `tagDispatchedConnection` / `dispatchedConnection`，`eachProvider.ts` 的记录运行时
    按池 / 保留连接 / 事务连接打标）。
- **行为套件**（两个引擎）：取这两个文件的测试（`cross-clarify-*`、`clarify-baseline-*`、`scheduler-cross-clarify-dispatch`、`rfc359-w7-collaboration-mechanics-conformance`、
  `rfc349-collaboration-runtime-mechanics`、`rfc677`、`rfc181`、`rfc395-a2-task-definition`、`rfc395-a3-sites-b`、`rfc120-*`、`rfc128-*`、`rfc172`、`rfc490` 等）。时序敏感的
  （`cross-clarify-service:836-911`、`scheduler-cross-clarify-dispatch` 60 s、`rfc128-p5-d` 5 s 看门狗、`rfc395-workgroup-clarify-continuation:141-210`）不以重跑掩盖。
- **随改的锁**：`rfc317-transition-table-oracle`（`service.ts:done` 站点改键）、`rfc395-clarify-answer-boundary`、`rfc395-task-definition-boundary`、
  `cross-clarify-designer-rerun-no-rollback`、`rfc064`、`rfc123`、`rfc333-human-gate-source-locks`（调用清单）、`rfc341`、`rfc359-t7-owner-fences`（P0 阶段文件，用例名不动）、
  `rfc359-w55`（语法树抽取改写）、`rfc454`、`rfc481`、`rfc526`、`rfc677`（撤销的形状改按会话成员）、`rfc629-shared-program-guards`、`rfc098-write-lock-registry`、
  `scripts/ci/rfc359-p0-mutations-core.ts` 的 `sourceFiles`（`rfc359-w14` 逐条断言存在）；设计门补的四处（S1）：
  - `rfc683-clarify-answer-chain-application-boundary.test.ts:660-663` 读 `infrastructure/clarify/service`，删文件后 ENOENT——改断言它不在；
  - `rfc669-task-topic-owner-instance-boundary.test.ts:416-424` 在机制文件里锚 `dismissOpenClarifyParksForAutonomous(db, dependencies.taskExecutionParticipants, input, dependencies.realtime)`——
    改锚 `createWorkgroupClarifyDependencies` 的 `realtime: dependencies.realtime`，并补锚轮次存储里的 `input.realtime.publish(taskId, frame)`；
  - `.github/workflows/windows-platform.yml:402`、`:856` 的触发路径列着 `service.ts`，`test-suite-policy.test.ts:483-507` 逐条查字面路径存在——改为 `infrastructure/clarify/roundStore.ts`
    与 `application/clarify/openRound.ts`；
  - `rfc123-clarify-directive-single-source.test.ts` 在模块顶层读 `service.ts`（已在清单里）：读不到时红在“测试之间的未处理错误”，不是 junit 用例——只看 junit 的归因会漏掉它。

  另有 RFC-624 迁移规则（44 → 45）、RFC-653 下限（按实测收紧）、guard-manifest（新守卫一行、受影响守卫的行数）、RFC-624 守卫的标题数（“forty-five”）。三个迁移档的 `rfc395-*` 测试
  随改，推送走 `mode=full`。

- **PostgreSQL 黄金只在夜间跑**（同 RFC-681 / 683）：SQLite 上事务句柄就是根对象，把撤销的开着轮次读从事务句柄换到根句柄（变异 M01）在推送上只有守卫的源码钉抓；不加进
  `TEST_BACKEND_POSTGRESQL_FILES`。

## 3. 偏离与余项

- 无偏离。
- 余项：
  - `isTaskClarifySuppressed` 与 `workgroupClarifyAskGate.ts` 的规则重复（`countClarifyAsks` 与 `:35-48`、许可规则与 `:50-67`）：合一会改变一个调用方的取值路径，本批只搬不并，另行处理；
  - 就绪的 `sources` 与开轮返回的 `round` DTO 在生产里无读者（§2）：本批保留 HEAD 的合同，留给 RFC-689（派发进 application 时直接取就绪用例，届时一并定夺）；
  - 无效的延迟 import：目标模块早在启动静态闭包里的那些（RFC-683 的决定命令、DAG 节拍与路由各两处，机制适配取 `taskQuestionDispatch.ts` 的一处）改不改静态，不属用例搬迁，S15 各批只沿用
    HEAD 的 import 方式，另行一次统一处理；HEAD 时就写着“调用时才载入”的旧注释（`questionDispatchCommand.ts:11`、`collaborationRouteOperations.ts:35` 的澄清一半）随 RFC-689 / 686
    碰到这些文件时订正；
  - RFC-678 的房间黄金助手（`tests/helpers/workgroupTaskRoomGoldens.ts:113`、`:134`）的墙钟遮蔽到 2033-05 失效；它按数字边界匹配，放宽会命中摘要里的数字串（夹具里就有），要改成词边界并在 HEAD 重录，下次动这个助手时处理（实现门 N3 的同类项）；
  - 提问看板（RFC-688）与问题派发（RFC-689，届时 `assertDesignerReady` 随派发进 application，直接取就绪用例）。

## 4. RFC-294 演进

S15 第五批之二：澄清的用例全部进 application，`clarify/service.ts` 与 `collaborationWorkgroupClarify.ts` 删除；澄清的 infrastructure 只余 `queue.ts`（读投影与提示渲染）与端口实现。
S15 余提问（RFC-688 看板、RFC-689 派发）与评审（RFC-685～687）；建议次序 683 → 684 → 685 → 688 → 689 → 686 → 687（共享 RFC-624 规则、guard-manifest 与 RFC-653 下限，逐个收口）。

## 5. 设计门（2026-12-10；派生只读 subagent，只审功能；在 `752ef5deb` 上按整批模拟）

- **结论**：通过，无阻断项；5 条应改与 12 条细项已并入 §0–§3 与模拟补丁（85 个文件，+6,919 / −1,358）：
  - S1 §2 的锁清单漏了三处会变红的文件（`rfc683` 守卫读被删的 `service.ts`、`rfc669` 的调用锚点、`windows-platform.yml` 的触发路径），另记 `rfc123` 红在测试之间（§2）。
  - S2 延迟 import 的理由自相矛盾、写错：HEAD 的 `service.ts` 早在启动静态闭包里，延迟从未推迟载入；按原布局 `roundStore.ts` 在同一文件里既静态又动态取。本会话裁定：每处仍延迟一个
    import（用例），工厂取静态 import，理由订正（§0.5）；同一错误理由在 RFC-683 的三处注释随本批订正。
  - S3 PostgreSQL 黄金在一个场景含多个撤销世界时不稳（无 `ORDER BY` 的读 + 同场景前面的 UPDATE）：一个场景一个撤销世界，问题派发的世界同此（§2）。
  - S4 只经公开入口看不到就绪的 `sources` 与开轮的 `round` DTO：S17 直调就绪入口（HEAD 经一次性垫片录），M31 明确接受（§2、§3）。
  - S5 连接标签不得改记录项的形状（`rfc397` 断言整条记录项）：改用 WeakMap 旁表（§2）。
  - 细项：§1 行号按 `752ef5deb` 复核（N1）；“33 个重叠文件已改取助手”不实（N2）；类型级行检查无物可查，删去（N3）；删 `CollaborationTaskRuntimeOperations`（N4）与死夹具
    （N5，§0.1）；撤销的非法转移 `Error` 不可达、原样保留（N6，§0.5）；时钟清单补答复写端口的取时（N7）；RFC-624 守卫标题数（N8）；就绪规则改平铺的
    `domain/clarifyDesignerRerunReadiness.ts`（N9，本会话裁定，与模块里九个 `clarify*` 领域文件同列）；轮次种类改取 shared 的 `ClarifyRoundKind`（N10，本会话裁定）；M01 在推送上只有
    守卫的源码钉，PostgreSQL 黄金照 RFC-681 / 683 只在夜间跑（N11）；三个迁移档 `rfc395-*` 测试有改动，推送走 `mode=full`（N12）。
- **对拍**（驱动机制适配的四个入口 `openAgentClarify`、`inspectCrossClarify`、`isTaskClarifySuppressed`、`dismissOpenClarifyParksForAutonomous` 与 `dispatchTaskQuestions`，外加直调就绪；
  逐条语句比对，外加端口调用、帧、时钟与 id、行、应答、日志）：每个引擎 17 个场景、53 次调用（10 次报错），0 差异。SQLite 1,329 条语句、82 次 `BEGIN IMMEDIATE`、80 / 2 次
  COMMIT / ROLLBACK；PostgreSQL 17.12 1,747 条语句（216 条在池上、1,531 条在事务连接上）、82 次 BEGIN（12 次 repeatable read read only）、80 / 2 次 COMMIT / ROLLBACK、0 次可串行化重放。
  参与者调用两个引擎都是 100 次（各带句柄）、端口与生命周期事件 98 条、帧 18 个、日志 4 行、行 +279 / −51；时钟与 id SQLite 92 / 21、PostgreSQL 174 / 21。HEAD 与候选四轮（S3 拆分前后
  各两轮）两个引擎都 0 差异；自比也 0 差异，只有 S3 的漂移（HEAD 与候选同样发生）。入库黄金在 HEAD 录、候选上重放 35 / 35；拆分之后 PostgreSQL 在 `autovacuum_naptime=1s` 下 8 / 8、
  SQLite 8 / 8。
- **行为套件**（两个引擎）：104 个文件 1,927 个用例 0 败、未重跑（双引擎各 646 个、单引擎 635 个）；黄金 RFC-681 79 / 79、RFC-682 23 / 23、RFC-683 27 / 27、RFC-684 35 / 35；
  时序敏感的四个套件首跑即过。
- **门的计数（HEAD → 候选）**：RFC-653 605 / 174 / 71 / 25 → 607 / 180 / 73 / 25（0 条发现，下限收紧）；RFC-673 单例 235 不变、站点相同；RFC-662 构造点 2,472 不变、预言零漂移（3 个
  `ValidationError` 移到 `openRound.ts`，两个裸 `Error` 由守卫钉位置）；`architecture-report --gates` 除基线 SHA 外一致（模块分层、`backend-value-scc`、`repo-value-scc`、
  `context-value-sccs`、application 直接副作用文件、R2 legacy 边、`export *` 都是 0）；RFC-624 规则 44 → 45；guard-manifest 480 → 481（17 行行数更新）；depcheck 4,991 个模块 0 违例；
  `lint:promises`、tsgo、eslint、prettier 无问题。
- **后端全量**（SQLite、`--isolate --randomize`，提交后的副本）：3,356 个文件、28,507 个用例，28,356 过 / 144 跳 / 7 败：6 个 `rfc397` 来自 S5 的第一版（改旁表后两个引擎复核 347 / 347），
  `rfc321` 是环境原因（副本没有 git 历史）。
- **变异**（38 个，全部过类型检查；“推送”指 tsgo 加 SQLite 核心分片）：37 个在推送上被抓，只有 M31 存活（输出无读者，已接受）；只靠既有测试（含改写的锁）只抓 16 个。变异找出黄金初稿的
  两处缺陷：M25 因一个世界在预算上限处并列而存活（已改、现被抓），M20 的第一种写法过不了类型检查（已重写）。
- **本会话在模拟补丁之上的改动**（由集中验证覆盖）：机制适配每处一个延迟 import（S2）；就绪规则平铺（N9）；`ClarifyRoundKind` 取 shared（N10）；RFC-683 三处注释订正；守卫与
  `rfc359-w55` 随改；guard-manifest 两行行数。

## 6. 集中验证（2026-12-10；提交后的副本 `19e9dc8`）

- **候选**：设计门的模拟补丁加本会话的改动（§5 末条）与文档；副本由主树工作区（只取存在的文件）提交成一次性仓库，装好依赖后在其中跑。
- **静态**：tsgo 0 错；eslint `--max-warnings 0`（81 个改动的 TS 文件）0；prettier 无问题；depcheck 4,991 个模块 0 违例；`lint:promises` 无问题；`architecture-report --gates` 退出 0，
  门的计数与 RFC-683 提交后的副本逐项相同（模块分层、`backend-value-scc`、`repo-value-scc`、`context-value-sccs`、application 直接副作用文件、legacy 三项、`export *` 都是 0）；
  RFC-653 实测 607 / 180 / 73 / 25、0 条发现，与设计门相同。
- **后端全量**（SQLite、`--isolate --randomize`，四块并行，两个重的 `rfc629` 文件单跑）：3,349 个文件、28,507 个用例，28,362 过 / 144 跳 / 1 败。`rfc321` 是环境原因（副本没有可达的
  git 历史，RFC-683 的副本同样）；日志里的 “unhandled error” 行是错误路径测试的预期日志，条数与 RFC-683 那次逐块相同；真实 home 无遗留。
- **PostgreSQL 段**（两个引擎，`r681-pg` 上的 PostgreSQL 17.12）：取这两个文件的行为套件、改动的测试、语句记录器与 `clarifyUseCases` 助手的使用者、四个黄金，213 个文件 3,469 个用例
  全过（双引擎用例 PostgreSQL 侧 1,517 个、SQLite 侧 1,470 个），未重跑。
- **黄金稳定性**：SQLite 连跑 20 次 20 / 20；`autovacuum_naptime=1s` 下两个引擎连跑 8 次 8 / 8（跑完复位）。

## 7. 实现门（2026-12-10；派生只读 subagent，只审功能；候选 `f53e634b2`）

- **结论**：通过，无阻断、无应改；4 条细项（都在测试与文档），已处理：
  - N1 黄金的日志随环境的 `LOG_LEVEL` 变（`LOG_LEVEL=warn` 时 S13、S15、S16 掉问题派发的 INFO 行而红；CI 不设）：助手钉 `configureLogger({ level: 'info' })`；RFC-681、RFC-683 的黄金
    助手同形，一并钉。
  - N2 S10 配的 `leader_worker` 等于缺省，分不出“模式取自配置”与缺省（变异 M39 过黄金，推送上由 `rfc359-w7`、`rfc677`、`rfc395-task-definition-boundary` 抓）：补 S18（配置里的
    `free_collab`），实现门在 HEAD `752ef5deb` 上经一次性垫片两个引擎录入；加了 S18 之后 M39 黄金也抓。
  - N3 墙钟遮蔽 2030 年失效（数值上限 1.9e12、ISO 年份 2025–2029；已提交事件的 `occurredAt` 是 ISO）：RFC-681 / 683 / 684 三个助手放宽到 2099（数值 1.7e12–4.1e12、ISO 2025–2099）。
    三份夹具按词边界与解析后的数值重扫，没有值新落进范围，回放不变。RFC-678 的房间黄金按数字边界匹配、上限 2033，放宽会命中摘要里的数字串，未动（§3）。
  - N4 §2 照抄 RFC-682 写了“并发读保留多重集合”，本助手按派发次序记、没有多重集合逻辑；记录到的路径没有并发读（每个派发世界一个入口、一个前沿节点），§2 已改写。
- **对拍**（黄金助手加额外仪表——命令上下文的角色策略身份；外加 8 个场景：配置里的自由协作、无模式的配置、不改动的退回与仍在跑的停门运行、真实受信的环境上下文里开轮与短路、
  七个 `clarifyUseCases` 包装对 HEAD 的函数、显式他人上下文的交叉开轮）：每个引擎 25 个场景、68 次调用，HEAD 对候选三轮（第三轮负载约 18）0 差异，也没有只差行序的。SQLite 1,801 条
  语句、114 / 111 / 3 次 BEGIN / COMMIT / ROLLBACK；PostgreSQL 2,402 条（池上 248、事务连接上 2,154）、0 次可串行化重放；参与者调用 149 次、帧 38 个、行 +392 / −94、12 个错误
  （类、码、类别、文案）两边相同。用候选的助手在 HEAD 上重录黄金，与入库夹具逐字相同；黄金子集复现 §5 的全部计数。
- **门的计数**：与 §5、§6 相同（RFC-653 607 / 180 / 73 / 25、0 发现；RFC-673 235、站点相同；RFC-662 2,472、多重集合相同；RFC-624 45；guard-manifest 481，触及的 15 行行数等于文件
  行数；架构报告除基线 SHA 外相同）。
- **import 方式**：经语法树与运行期（载入 `bootstrap/daemonStart.ts` 不调用、列 `require.cache`）两次核对——HEAD 的 `clarify/service.ts` 在启动闭包里；候选的 `openRound.ts`、
  `crossClarifyShortCircuit.ts` 不在、首次调用时载入；`review.ts`、`clarify/queue.ts` 两边都不在。改写的四处注释与 §0.5 的链都属实；工厂只造冻结对象，除首次调用的模块求值外功能等价。
- **变异**（54 个加一个空白对照；每个跑 tsgo、142 个核心档测试文件与 PostgreSQL 黄金）：52 个在推送上被抓；M43（答复写端口改在事务句柄上造——端口拿到事务时不用这个句柄）只在夜间的
  PostgreSQL 黄金上抓；M31 存活（已接受）。设计门的 38 个里 37 个推送上抓，与 §5 一致。
- **确定性**：除 N1、N3 外没有别的风险——`ORDER BY … LIMIT 1` 无并列，ULID 单调且分前缀，墙钟与临时目录不进记录，模块 mock 在 `--isolate` 下不外泄（本黄金不在共享的非隔离池），
  `call()` 抛错时也复位。余险：撤销读开着轮次无序，每个种入的轮次是 INSERT 再 UPDATE（`clarifyRoundFixture` 的 `afterWrite`），读之前已有死元组；PostgreSQL 不保证这个次序，CI 用浮动的
  `postgres:17` 镜像——只在夜间跑，§2 已接受 HEAD 本就没规定这个次序。
- **复验**（候选加实现门补丁与三个助手的修改，副本 `0cf0538`）：RFC-681 / 683 / 684 三个黄金两个引擎 143 / 143；`LOG_LEVEL=warn` 下三个黄金 73 / 73（修前 RFC-684 的 3 个红）；
  RFC-684 黄金 SQLite 连跑 20 次 20 / 20、`autovacuum_naptime=1s` 下两个引擎 8 次 8 / 8（每次 37 / 37，跑完复位）；tsgo、eslint、prettier 无问题。
