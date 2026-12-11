# RFC-688 提问看板与手动提问打开的用例归位 application（RFC-294 S15 第七批之一）

- **状态**：Done（2026-12-11；`fdde7a19`；设计门、集中验证与实现门见 design §5–§7）。exact SHA `fdde7a19` 的主 CI run 48781264828（完整档）31 个作业里 28 个通过、3 个按档跳过，同 SHA 的 windows-platform run 48781264784 通过。
  Draft 时的记载：调研完成〔只读 subagent，在 RFC-683 的代码上（`91f9053c`）；`taskQuestions.ts` 与 `manualQuestionOpenWriter.ts` 自 `da32c89e` 起未变〕，待设计门；
  设计门与实现排在 RFC-685 提交之后——RFC-683 的落定与自动派发调本批的写入协议，RFC-684 与本批共改问题派发与 20 个测试文件，RFC-685 立决定日志作会话成员的先例；
  共享 RFC-624 迁移规则、RFC-653 下限与 guard-manifest）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）第七批之一——清单的 `collaboration/infrastructure/taskQuestions.ts`，
  补入同链的 `manualQuestionOpenWriter.ts`。第七批之二为 RFC-689（问题派发 `taskQuestionDispatch.ts`）。

## 1. 背景（调研于 RFC-683 的代码 `91f9053c`）

- `taskQuestions.ts`（1,482 行）是提问看板：
  - **列表** `listTaskQuestions`（`:317-455`）：每次 GET 先把任务的每一轮澄清**懒对账**成看板条目（每轮一笔写事务），再读条目、运行、输出与作答投影，推出每条的阶段（待指派、待下发、
    处理中、待确认……）给看板、澄清页与节点徽标；
  - **命令**：确认（`confirmTaskQuestion`）、改派（`reassignTaskQuestion`：手动条目换目标、给澄清条目加 / 改 / 删设计者，三笔事务之一）、移入 / 移出待下发（`stageTaskQuestion`，
    问题写锁 B 里）、新建手动提问（`createManualTaskQuestion`，校验后经 collaboration 的应用入口 `createManualQuestionOpen` 打开门）；
  - 写入协议：轮次条目的 upsert `reconcileRoundEntriesTx` 与已落定问题的读 `loadSealedQuestionIds`——RFC-683 之后由落定的会话与自动派发的读端口调用；
  - 四个停靠查询（`:484-805`）没有生产调用方（调度与恢复用的是各自的副本），只在 7 个测试文件里当预言用（31 处调用）。
- `manualQuestionOpenWriter.ts`（178 行）：手动提问的打开写入。在一笔可串行化事务里读任务、判定任务缺失与终态（两个 409）、拼装门请求、经决定日志开操作、插入条目、记已提交事件，
  提交后发布。判定在 infrastructure 的事务里，此前不在 S15 清单上。
- 两者的判定与编排整段在 infrastructure，按 RFC-294 C10 应在 application，纯规则应在 domain。只读写 collaboration 自己的表（`task_questions`、`clarify_rounds`、门操作与已提交事件），
  任务执行侧的读经既有参与者绑定；不在 S17 账本里（RFC-683 之后两份账本皆空）。

## 2. 目标

- **用例进 application**：看板的列表与四个命令、手动提问的打开进 collaboration 的 `application/`；任务是否接受提问的规则进 domain。
- **形状**（同 RFC-683 / 684）：
  - 看板：根句柄上的读取读端口（一成员一条 HEAD 语句，交回查询本身）；四笔事务（列表的逐轮对账、改派的三笔）取事务内会话——运行器内联转交 HEAD 的原语，会话成员各为 HEAD 的一次调用，
    回调内联在用例里；根句柄上的三条写（确认、移入、移出）为存储成员；问题写锁 B 经执行许可；
  - 手动提问打开：可串行化运行器与会话（成员各为 HEAD 的一次调用，决定日志留在 infrastructure、经会话成员取用），用例在回调里判定与拼装，提交后发布；
  - 写入协议（对账 upsert、已落定问题读）留在 infrastructure，单独成文件，落定、自动派发与看板共用。
- **`taskQuestions.ts` 删除、不留转出**；`manualQuestionOpenWriter.ts` 改为存储实现；四个停靠预言都没有生产调用方：两个按角色的移入测试助手，另两个删除（一个在 HEAD 就没有测试调用方，另一个的两处测试调用改问调度的生产读；design §0.2）。路由适配改取 application（经一个延迟载入的入口，入口静态取用例与依赖工厂）；
  问题派发（仍在 infrastructure，RFC-689 迁）改取 domain 的规则与 application 的 `taskNodeHasRun`。
- **不变**：
  - 每条语句（SQL、绑定值、次序、句柄）、五笔事务的原语与回调内次序、锁 B 的位置；
  - 每个错误的构造点与码（看板 22、打开写入 2 个 409 与 1 个裸 `Error`），包括改派在空提交之后抛的三个 409；
  - 时钟与 id 的位置、提交后发布、HTTP 与 MCP 的请求与应答（含看板的条目次序）。

## 3. 非目标

- 问题派发（RFC-689）；RFC-683 / 684 / 685 的范围；`intermediary_node_run_id` 没有唯一索引带来的“读到哪一轮”（既有，不改）；任何行为修正；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无（看板的列表、确认、改派、移入 / 移出待下发与手动提问的行为、次序、错误与事件不变）。

## 6. 验收标准

- **AC-1 落位**：用例在 application、规则在 domain；语句只在 infrastructure 的读端口、会话、存储与写入协议里；`taskQuestions.ts` 删除、不留转出；停靠预言只在测试助手里。
- **AC-2 分层**：application / domain 不取 infrastructure、drizzle、持久化类型（`module-layer-violations` 保持 0）；`backend-value-scc` 0；`application-direct-effect-files` 0。
- **AC-3 行为**：两个引擎上对 HEAD 完整对拍（设计门与实现门各一次）0 差异；新增入库的双引擎黄金（HEAD 录、候选重放）；既有提问与澄清套件全过。
- **AC-4 门的计数**：RFC-653 不降、发现为 0（按实测收紧下限）；RFC-662 预言零漂移；RFC-673 单例普查不增；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
