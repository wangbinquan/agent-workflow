# RFC-645 来源终止能力的铸造改经 integration 自有端口（RFC-294 S14 第八步）

- **状态**：In Progress（2026-12-05：实现与用例已写完，设计门与实现门已过，待 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14 第 7 项；接
  [RFC-644](../RFC-644-mcp-surface-into-platform/proposal.md)（S14 第七步）。

## 1. 背景

架构报告的 `cross-context-internal-file-pairs` 只剩 2 条，都是 integration 以类型取 task-execution 的 application 内部文件
`sourceTerminationCapability.ts`：

- `integration/application/mrTerminalControlWorker.ts`；
- `integration/composition/webhookTerminalControl.ts`。

两处都只为写一个依赖的类型：`typeof mintSourceTerminationEffectCapability`，即 MR 终态控制要用的“铸造来源终止效果能力”的函数。
函数的实现由 task-execution 的组合根交给 integration 的组合（RFC-303）；它的入参与返回值两个类型，task-execution 早已从
`public/participants.ts` 转出。

## 2. 目标

- **G1**：integration 在自己的端口文件 `application/ports/mrTerminalControl.ts` 声明 `SourceTerminationCapabilityMint`，即
  `(claim: TaskSourceTerminationEffectInput) => SourceTerminationEffectCapability`，两个类型取 task-execution 的 public；两处读者改用它。
- **G2**：`cross-context-internal-file-pairs` 2 → 0，达成 RFC-294 plan S14 的这一条退出门。
- **G3**：行为逐字不变：组合根交入的仍是 task-execution 的同一个铸造函数。

## 3. 非目标

- 能力本身（品牌、登记表、核对）的任何改动；
- 任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：integration 的生产代码对 task-execution 只取 `public/`（语法树判定），`cross-context-internal-file-pairs` 为 0。
- **AC-2**：不新增 context 之间的值边；task-execution 的 public 不新增名字；其余各门不升，`counts.json` 收紧。
- **AC-3**：既有用例照常通过；新增 RFC-645 边界用例并登记。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因、如实记录。
