# RFC-675 任务修复用例归位 application（RFC-294 S15 第二批）

- **状态**：Draft（2026-12-09）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15；前一批 [RFC-674](../RFC-674-task-membership-use-cases-application/proposal.md)（任务成员）。

## 1. 背景（HEAD `88720c75`，只读调研）

- task-execution 的 `infrastructure/taskRouteRepairOperations.ts`（1,765 行，15 处规则拒绝）整段是任务修复的用例：`createTaskRouteRepairOperations` 提供
  `repairOptions`、`applyRepair`、`automaticRepair`，内部 `preflight`、`applyAction`、`setTask`；修复选项的定义与判定（`OPTION_DEFINITIONS`、`option()`、
  `TERMINAL_NON_DONE`、`ACTIVITY_GATED_OPTIONS`、细节解析）是规则；`loadAlert`、`loadTask`、`loadNodeRun(s)`、`writeAudit`、`openAlerts` 与告警消解是本域表的存储。
  写已经经端口走（`runtimeLifecycle.trySet`、`nodeRuns.set / transition`、评审 / 澄清修复端口、`dispatchReviewNode`），本文件没有自己的事务。
- 调用方：`taskRouteOperations.ts`（诊断 / 修复路由）与提供者运行时的自动修复（经 `taskLifecycleAutoRepairCommand.ts` → `application/recovery/autoRepair.ts`）。
  RFC-671 起修复的告警通知经应用唯一的 `TaskLifecycleAlertNotices`。

## 2. 目标

- **用例进 application**：修复选项、应用修复、自动修复的编排移到 task-execution 的 `application/`；选项定义与判定进 `domain/`；infrastructure 只留存储端口的实现
  （本域表的读、审计写、告警消解），原位置不留转出（S15 的退出门写法）。
- **不变**：诊断 / 修复的 HTTP 与 MCP 行为、错误码、写的顺序与转移（`allowTerminal` 计数、转移表预言、选择语义账本各处）、告警通知帧的顺序（RFC-671）。

## 3. 非目标

- S15 的其他批次；修复选项的产品语义；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：清单内的用例入口与规则只在新文件定义，`taskRouteRepairOperations.ts` 里不再有它们，也不转出；application 不取 infrastructure、drizzle、会话表与发布运行时；
  守卫钉住，负对照会红。
- **AC-2**：修复选项 / 应用修复 / 自动修复在两个引擎上的结果、写的顺序、审计行、告警消解与通知帧与 HEAD 相同。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
