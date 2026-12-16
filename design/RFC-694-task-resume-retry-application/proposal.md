# RFC-694 任务续跑与 repo 准备重试的用例归位 application（RFC-294 S15 第九批）

- **状态**：Done（2026-12-11；`bb0db168`，叠在 RFC-695 `337264d1` 之上；设计门、集中验证与实现门见 design §5–§7）。CI：exact SHA `bb0db168` 的主 CI run 48941786155（完整档，池文件改动）第 1 次尝试全绿——28 个作业通过、3 个按档跳过，含后端 SQLite 四分片、真实 PostgreSQL、迁移八分片、前端两分片、两平台构建烟测与 Playwright e2e（macOS 1 片、Ubuntu 4 片、Windows 2 片）；同 SHA 的 windows-platform run 48941786069 通过。Done 之后（2026-12-16 对账 F54 补记）：新守卫读全语料的用例没带 `CORPUS_TIMEOUT`、逐用例重解析，在下一个后继 RFC-697 的 run 48951987412 上超时（后端 4 / 4 分片），由 `aca5b5b7d` 修（按文件的解析备忘、读全语料的用例都带 `CORPUS_TIMEOUT` 并加自检；记在 RFC-697 design §8）。
  Draft 时的记载：2026-12-11：调研完成〔只读 subagent，HEAD `3376c3d8c`〕，待设计门；设计门与实现排在 RFC-692 提交之后——共 `childTaskLifecycleParticipant.ts`、它的依赖类型、
  `rfc359-w8` 一致性测试、rfc328 与 s14 账本、`windows-platform.yml` 的两处清单与共有计数，必须串行）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：
  按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）。2026-12-11 的收口盘点就地补入 S15 清单的 task-execution 余项之二：任务续跑与
  repo 准备重试，连同 RFC-681 留下的两个守卫（RFC-681 design §3）。

## 1. 背景（调研于 HEAD `3376c3d8c`）

- **续跑**（`infrastructure/childTaskLifecycleParticipant.ts` 的续跑半边，约 600 行）：准备（等释放落定、准入：活跃、状态、调用行已终结、冻结触发器、repo 准备、工作区阶段与存在性、来源栅栏）、
  一笔可串行化的准入事务（历史可执行检查、无主栅栏、聚合根锁、操作代、比较并交换到 `pending`、提交续跑意图、生命周期事件）、驱动（按父任务选运行配置、协调器提交、准入后的回滚：持有的租约、
  清理陈旧进程树、检查与重置工作树、不安全时标记失败）。所有生产调用都经 `children` 端口的 `resume`：路由与 MCP 的续跑、节点重试、工作流同步、人工与自动修复、自动续跑、宿主恢复、引擎的
  `resumeChild`。18 个错误构造点。
- **repo 准备重试**（`infrastructure/repositoryPreparationRetryCommand.ts`，330 行）：路由的 `__repo_prep__` 节点重试与自动续跑用它；11 个准入拒绝，再走与续跑同形的准入事务，最后协调器提交。
  12 个错误构造点。
- **RFC-681 留下的两个守卫**：`taskRecoveryOperations.ts` 的 `assertTaskHistoryExecutableInTx`（历史可执行检查，续跑与节点重试共用）与 `frozenTaskTriggerPreflight.ts`（冻结触发器的预检，422）。
- 续跑的“持久命令”选项（`DurableTaskResumeCommand`）自 RFC-370 v3 引入起没有任何调用方（生产与测试都没有），`assertResumeTaskBusinessAdmission` 全仓零引用。
- 判定与编排在 infrastructure，按 RFC-294 C10 应在 application。只读写 task-execution 自己的表。

## 2. 目标

- **用例进 application**：续跑、repo 准备重试与两个守卫的判定进 task-execution 的 application，纯规则进 domain；`repositoryPreparationRetryCommand.ts` 与 `frozenTaskTriggerPreflight.ts`
  删除、不留转出，`taskRecoveryOperations.ts` 去掉守卫；参与者的 `resume` 成员改调 application 的用例（`children` 端口与调用方不变）。
- **形状**（同 RFC-681 / 685 / 689 / 692）：根句柄上的读取读端口；续跑与重试共用一个运行器与准入会话（两条比较并交换各一个成员）；历史检查的语句片段只实现一次，组进本批与 RFC-681 的会话；
  写入协议（无主栅栏、聚合根锁、操作代、续跑意图提交、生命周期事件）与端口实现留在 infrastructure；效果（杀进程树、工作树检查与重置）经端口，用续跑自己的日志器名。
- **删除死代码**：续跑的持久命令选项与 `assertResumeTaskBusinessAdmission`（没有任何调用方）；`continuation` 与 `completionMode` 选项保留（测试在用）。
- **不变**：生产路径上的每条语句（SQL、绑定值、次序、句柄）、事务的原语与回调内次序、锁与栅栏、等待、时钟与 id 的位置、生产走得到的错误构造点与码、已提交事件与发布、日志与日志器名；HTTP 与 MCP 的请求与应答。

## 3. 非目标

- 协调器与生命周期端口（`taskDriverLifecycle.ts`，S20 的模块状态）；取消与删除（RFC-692）；子任务与融合的启动（RFC-695）；内部续跑的命令上下文（W9-C2）；任何行为修正；任何安全加固
  （CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无（删除的持久命令选项没有任何调用方，不是既有能力）。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 落位**：续跑、重试与两个守卫的编排与判定在 application、纯规则在 domain；语句只在 infrastructure 的读端口、会话、存储与写入协议里；两个文件删除、不留转出；参与者的 `resume` 改调用例。
- **AC-2 分层**：application / domain 不取 infrastructure、drizzle、持久化类型（`module-layer-violations` 保持 0）；`backend-value-scc` 0；`application-direct-effect-files` 0。
- **AC-3 行为**：两个引擎上对 HEAD 完整对拍（设计门与实现门各一次）0 差异；新增入库的双引擎黄金（HEAD 录、候选重放）覆盖续跑与重试的每个拒绝、回滚的各种结果与两个引擎的事务重放；RFC-681 与
  RFC-682 的黄金原样重放；既有续跑与重试套件全过。
- **AC-4 门的计数**：RFC-653 不降、发现为 0（按实测收紧下限）；RFC-662 预言只因删除死代码而变（持久命令那一处，理由入档），其余零漂移；RFC-673 单例普查不增；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
