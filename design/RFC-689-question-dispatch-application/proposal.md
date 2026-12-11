# RFC-689 问题派发的用例归位 application（RFC-294 S15 第七批之二）

- **状态**：In Progress（2026-12-11：设计门通过〔在 `fdde7a191` 上按整批模拟，两个引擎 0 差异；3 条应改与 12 条细项已并入，design §5〕；RFC-686 先提交（`893a01b4`），本批叠在其上；集中验证与实现门通过，实现门的 1 条应改与 2 条细项已修〔design §6、§7〕；待 exact SHA CI）。
  Draft 时的记载：2026-12-10 调研完成〔只读 subagent，HEAD `752ef5de`，代码即 RFC-683 的 `91f9053c`〕，待设计门；设计门与实现排在 RFC-684 与 RFC-688 提交之后——
  派发取 RFC-684 迁走的设计者重跑就绪、RFC-688 迁走的看板规则与 `taskNodeHasRun`；宜在 RFC-685 之后，沿用其决定日志作会话成员的命名；共享 RFC-624 迁移规则、RFC-653 下限与
  guard-manifest）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由
  本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）第七批之二——清单的 `collaboration/infrastructure/taskQuestionDispatch.ts`。
  第七批之一为 [RFC-688](../RFC-688-question-board-application/proposal.md)（提问看板与手动提问打开）。

## 1. 背景（调研于 HEAD `752ef5de`）

- `taskQuestionDispatch.ts`（调研时 2,530 行，HEAD 2,542 行；行号为调研时的，HEAD 的见 design §1）是问题派发：
  - **决定入口** `dispatchTaskQuestionsWithDecision`（`:568-603`）：HTTP `POST /api/tasks/:id/questions/dispatch` 与 MCP `dispatch_task_questions` 经决定命令适配
    （`questionDispatchCommand.ts`）到这里——幂等重放、在问题写锁 B 里选批、规划前沿、一笔大事务里认领条目、铸造重跑、经决定日志接受门的决定并记已提交事件，提交后过屏障再发布；
  - **自动入口** `dispatchTaskQuestions`（`:533-563`）：RFC-683 的自动派发经依赖成员调它（答复链的设计者聚合与问者派发）；
  - **延后入口** `dispatchDeferredTaskQuestions`（`:611-656`）：调度节拍经 RFC-683 的延后派发调它，派不出的按谓词清掉延后标记（根句柄上的一条写）；
  - **借壳** `resolveBorrowForNode`（`:2046-2123`）：运行期机制在节点运行前问“这次是不是借另一个节点的 agent”，只读；
  - 共用的规划（选批、上游前沿、在途检查、设计者就绪、安全目标、按分片铸造计划）与提交（`commitDispatchPlan`，事务 `:1287-1689`）。
- 判定与编排整段在 infrastructure，按 RFC-294 C10 应在 application，纯规则应在 domain。只读写 collaboration 自己的表（`task_questions`、`clarify_rounds`、`collaboration_gate_operations`
  与已提交事件），任务执行侧经既有参与者；不在 S17 账本里（两份账本皆空）。
- 测试面：24 个测试文件取它（18 个也用 RFC-683 的测试助手），约 18 个文件钉它的路径、名字或文本；RFC-683 入库的双引擎黄金已经逐语句录着无决定的派发（22 次派发日志）。

## 2. 目标

- **用例进 application、规则进 domain**：四个入口与共用的规划、提交进 collaboration 的 `application/questions/`；纯助手逐字进 domain；`taskQuestionDispatch.ts` 删除、不留转出。
- **形状**（同 RFC-679 / 681 / 683 / 685）：
  - 根句柄上的读取读端口（一成员一条 HEAD 语句或一次参与者调用，交回查询本身）；设计者就绪与看板的读取取 RFC-684、RFC-688 的读端口，在同一个句柄上建；
  - 提交的大事务取事务内会话：运行器内联转交 `databaseSessionFor(db).transaction`，会话成员各为 HEAD 的一次调用，回调与三个 409 内联在用例里；三个哨兵在回调里抛、在运行器之外映射；
  - 决定日志留在 infrastructure、经会话成员取用（RFC-685）；屏障与发布为依赖成员（RFC-683）；问题写锁 B 经执行许可；
  - RFC-683 的两个派发依赖成员保留，改调 application 的用例；
  - 每处延迟 import 只载入一个入口（入口静态绑定用例与依赖工厂）；RFC-683 留下的三处两段延迟 import（澄清决定命令、调度节拍、路由的作答落定）随本批收口（design §0.4）。
- **不变**：每条语句（SQL、绑定值、次序、句柄）；事务的原语与回调内次序；锁 B 的三处持有；时钟与 id 的位置；19 个错误构造点与码、三个哨兵的映射；提交后屏障、发布与日志的次序；
  HTTP 与 MCP 的请求与应答（含回执的 `replayed`）；借壳的结果。

## 3. 非目标

- 评审（RFC-685～687）；RFC-683 / 684 / 688 的范围；MCP 工具对 `entryIds` 的描述与路由行为不一致（HEAD 行为，记 design §3）；借壳里到不了的多借壳分支（逐字随迁）；任何行为修正；
  任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无（派发、延后派发、借壳的行为、次序、错误、回执与事件不变）。

## 6. 验收标准

- **AC-1 落位**：用例在 application、规则在 domain；语句只在 infrastructure 的读端口、会话与存储里；`taskQuestionDispatch.ts` 删除、不留转出；五处适配各只延迟一个 import（入口）。
- **AC-2 分层**：application / domain 不取 infrastructure、drizzle、持久化类型（`module-layer-violations` 保持 0）；`backend-value-scc` 0；`application-direct-effect-files` 0。
- **AC-3 行为**：两个引擎上对 HEAD 完整对拍（设计门与实现门各一次）0 差异；RFC-683 的入库黄金原样重放；新增入库的双引擎黄金（HEAD 录、候选重放）覆盖决定入口、延后标记、借壳与
  CI 今天走不到的分支；既有提问与澄清套件全过。
- **AC-4 门的计数**：RFC-653 不降、发现为 0（按实测收紧下限）；RFC-662 预言零漂移；RFC-673 单例普查不增；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
