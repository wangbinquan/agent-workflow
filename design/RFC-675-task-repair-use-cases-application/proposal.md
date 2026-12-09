# RFC-675 任务修复用例归位 application（RFC-294 S15 第二批）

- **状态**：Done（2026-12-09，`75bbbf09`）。exact SHA 的主 CI run 48311106189 第 2 次尝试全绿：第 1 次 macOS e2e 分片 1/2 没分到 runner（无步骤、无 runner 名，排队约 15 分钟后被取消，其余作业全绿），只重跑失败作业（30 个作业通过、3 个按范围跳过）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15；前一批 [RFC-674](../RFC-674-task-membership-use-cases-application/proposal.md)（任务成员）。

## 1. 背景（HEAD `88720c75`，只读调研）

- task-execution 的 `infrastructure/taskRouteRepairOperations.ts`（1,765 行）整段是任务修复的用例：`createTaskRouteRepairOperations`（:1515）提供
  `repairOptions`（:1536）、`applyRepair`（:1564-1714）、`automaticRepair`（:1734），内部 `preflight`（:664）、`applyAction`（:1219）、`setTask`（:1183）、
  `latestCandidate`（:449）、`deriveScopeRoot`（:624）；15 处带错误码的拒绝。修复选项的定义与判定（`OPTION_DEFINITIONS` :219-311、`option()`、
  `TERMINAL_NON_DONE`、`ACTIVITY_GATED_OPTIONS`、细节解析 :385-419、`parseDefinition`）是规则。本域表的语句共**九处**：`loadAlert`（:483）、`loadTask`（:521）、
  `loadNodeRun(s)`（:547 / :572）、U1 的内联读（:906-915）、S1 wrapper 谱系的 `createNodeRunQueries(db).listFields`（:633-641）、`writeAudit`（:1442）、
  `openAlerts`（:1489）、告警消解与事实信号（:1672-1679）。状态写已经经端口走（`runtimeLifecycle.trySet`、`nodeRuns.set / transition`、评审 / 澄清修复端口、
  `dispatchReviewNode`），本文件没有自己的事务。
- 自动修复的绑定类型 `TaskLifecycleAutoRepairBinding` 声明在 `infrastructure/taskLifecycleAutoRepairCommand.ts`（23 行，修复文件 :60 取它作 `automaticRepair`
  的返回类型）；该文件的 `createTaskLifecycleAutoRepairCommand` 把策略绑到 `application/recovery/autoRepair.ts` 的 `runAutoRepairOnce`，本身也是被 composition
  绑定的用例工厂（RFC-294 design §3 常驻规则 10）。
- 调用方：`infrastructure/taskRouteOperations.ts`（:198-200 取用、:2580-2592 构造、:2803-2806 交出 `repairOptions` / `applyRepair` / `automaticRepair`）；
  `composition/providerRuntime.ts`（:64 取 `AutomaticTaskRepairOptions` 类型，:418-428 把 `taskRoutes.automaticRepair(...)` 交给
  `createTaskLifecycleAutoRepairCommand`）。RFC-671 起修复的告警通知经应用唯一的 `TaskLifecycleAlertNotices`。

## 2. 目标

- **用例进 application**：修复选项、应用修复、自动修复的编排移到 `application/taskRepair.ts`；选项定义与判定进 `domain/repairOptions.ts`；九处语句原样进
  `infrastructure/taskRepairStore.ts`，经 `application/ports/taskRepairStore.ts` 的 `TaskRepairStore`；自动修复的命令工厂与绑定类型移到
  `application/recovery/autoRepair.ts`（它们本是用例，且 application 不能取 infrastructure 的绑定类型）。`infrastructure/taskRouteRepairOperations.ts` 与
  `infrastructure/taskLifecycleAutoRepairCommand.ts` 删除，原位置不留转出（S15 的退出门写法）。
- **改名**：`createTaskRouteRepairOperations` → `createTaskRepairOperations`，`TaskRouteRepairOperationsDependencies` → `TaskRepairDependencies`（用例同时服务
  诊断面板与自动修复，不止路由）；依赖的 `db` 换成 `store`。`TaskRepairOperations`、`AutomaticTaskRepairOptions` 名字不变。
- **不变**：诊断 / 修复的 HTTP 与 MCP 行为；错误码与状态（15 个构造点只搬家，RFC-662 预言计数不变）；写的顺序与转移（`allowTerminal` 11 处、转移表预言 3 条、
  选择语义账本 5 处只换路径）；审计行（含自动 S4 的历史格式）；告警消解、事实信号与通知帧的顺序（RFC-671 golden）。

## 3. 非目标

- S15 的其他批次；修复选项的产品语义；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：用例入口与内部步骤只在 `application/taskRepair.ts` 声明，规则只在 `domain/repairOptions.ts`，存储端口与行类型只在
  `application/ports/taskRepairStore.ts`，实现只在 `infrastructure/taskRepairStore.ts`，自动修复的绑定与命令只在 `application/recovery/autoRepair.ts`（同名的
  无关声明逐个钉住）；两个旧文件不存在，`createTaskRouteRepairOperations` / `TaskRouteRepairOperationsDependencies` 无处声明；生产文件不从旧位置取任何东西，
  搬迁的名字只有 `composition/taskLifecycleRepair.ts` 转出 `createTaskLifecycleAutoRepairCommand` 一处转出；application 的三个文件不取任何模块的
  infrastructure / inbound / composition、drizzle、`@/db/schema`、会话表与发布运行时，用例依赖里没有 `db`；规则文件纯（无 IO、async、时钟、随机与进程全局）；
  存储只引用本域四张表。守卫钉住，负对照会红。
- **AC-2**：经修复引擎的每一次调用在两个引擎上与 HEAD 相同：选项、结果与错误、端口调用的次序（状态 CAS、评审 / 澄清端口、评审派发、resume）与各调用时刻已落的
  审计 / 告警、通知帧、调用后的任务 / 节点 / 告警 / 审计行；`architecture:report --gates` 的 60 份门清单与基线逐字相同；RFC-653 实扫数字不变。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
