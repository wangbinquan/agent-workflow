# RFC-682 任务路由的读投影、工厂与 `doc_versions` 跨越（RFC-294 S15 第四批之二）

- **状态**：Done（2026-12-10，`da32c89e`）。exact SHA `da32c89e` 的主 CI run 48562226060（`mode=full`）第 1 次尝试一格红：迁移分片 5/8 的 `rfc395-v2-integration-research`〔postgresql〕超时（26.9 s，上限 25 s），属 `docs/audit-backlog.md` 已登记的环境性红格（归属待用户指定），与本提交无关（依据见 `STATE.md`），其余作业成功；只重跑失败作业的第 2 次全绿（30 成功、3 跳过；该用例 7.1 s）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，
  不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15 第四批之二（第四批之一为
  [RFC-681](../RFC-681-task-route-commands-application/proposal.md)）；S17 表归属账本的一条（`doc_versions`）。

## 1. 背景（调研于 HEAD `de57b4fc`；RFC-681 之后的位置以设计门为准）

- RFC-681 把 `task-execution/infrastructure/taskRouteOperations.ts` 的命令迁进 application 之后，这个文件还剩读投影（任务列表与摘要含单飞合并、详情、节点运行、事件、stdout、diff）、
  访问门、multipart 启动、内建候选工作流读、`createTaskRouteOperations` 工厂，以及 RFC-681 留下的临时导出；共 1,648 行（HEAD `48971783`），测试侧随改 83 个文件。
- 节点运行投影里直接读 collaboration 的 `doc_versions`（评审轮次的 9 列，喂给评审轮次的计时、当前轮选择与人工结论判定）——S17 表归属账本余下的两条之一（另一条是澄清的
  `autoDispatch.ts`，随 S15 的澄清批）。task-execution → collaboration 的边不在目标 DAG 里，合法的路是 task-execution 声明、collaboration 实现的 SPI。
- 工厂与访问门、multipart、diff 是用例编排，按 RFC-294 C10 应在 application；读投影的语句与行映射是查询实现，留在 infrastructure 的读适配里、经端口交给 application。

## 2. 目标

- **工厂与用例进 application**：`createTaskRouteOperations`、访问门、multipart 启动（解析器由 composition 注入，application 不取 `@/platform/http`）、节点运行投影的判定与映射、
  事件与 stdout 的归属门、diff、内建候选工作流读进 `task-execution/application/taskRoutes/`；composition 只装配端口（读适配、命令存储、RFC-675 留下的修复存储、删除、解析器），
  不含语句级控制流。
- **读投影进读适配**：列表 / 摘要（连同单飞合并）、详情、事件页与 stdout 尾巴的语句与映射，以及节点运行投影所读的各条语句，原样迁入 infrastructure 的读适配文件、经 application 的端口取用；
  `infrastructure/taskRouteOperations.ts` 删除、不留转出（RFC-681 的临时导出一并收掉）。
- **`doc_versions`**：collaboration 实现的 `TaskNodeRunClarifyNavPort` 加一个读评审文档版本的方法（语句原样迁入 collaboration），节点运行投影改经它读；账本 2 → 1。
- **不变**：每条语句（SQL、绑定值、次序；`Promise.all` 里各读的开始次序）、单飞合并、访问门的判定与 404、错误码与构造点、HTTP / MCP 的请求与应答、前台用到的投影形状。

## 3. 非目标

- 任何行为修正；读投影本身的重写或合并；W9-C2 的余项（`QueryContext`、请求 id 等，排在本 RFC 之后）；S15 的其他批次；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无（任务列表、详情、节点运行、事件、stdout、diff 与 multipart 启动的请求 / 应答不变）。

## 6. 验收标准

- **AC-1 落位**：`infrastructure/taskRouteOperations.ts` 删除、不留转出；工厂与用例在 application；读投影的语句只在 infrastructure 的读适配里；composition 无语句级控制流。
- **AC-2 分层与账本**：application 不取 infrastructure 类型（`WorkflowNameExpression`、`TaskMembershipSubquery`、`WorkflowExecutionQueriesFactory`、`TaskReadRow` 留在读适配，
  `TasksListRealtimeTopic` 随删除留在 composition 的依赖类型）；读适配与 composition 不构造错误；`doc_versions` 一条清偿，模块账本 2 → 1；RFC-673 单例普查的单飞合并一条随文件迁移、计数不增；模块分层门、R2 通过。
- **AC-3 行为**：两个引擎上对 HEAD 完整对拍（设计门与实现门各一次）0 差异；入库的双引擎黄金（于 HEAD 录制）在候选上回放 0 差异；节点运行投影的评审轮次字段在两个引擎上与 HEAD 相同；
  既有的读路由一致性与列表 / 详情 / 节点运行 / diff 套件全过。
- **AC-4 门的计数**：RFC-653 不降、发现为 0；RFC-662 预言零漂移；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
