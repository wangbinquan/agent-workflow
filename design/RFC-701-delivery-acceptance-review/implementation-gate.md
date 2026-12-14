# RFC-701 功能实现检视

2026-12-14 · 复核通过。独立只读检视覆盖 AC-01 至 AC-07。首次检视有阻塞项，修正后按原复现路径复核。另由公共组件检视核对输入保护、焦点与重复操作。执行结果单列在[验收记录](./acceptance.md)。

| 首次发现或复核边界 | 处置与复核依据 |
| --- | --- |
| 只选决定时可冻结空候选，或已有 MR 项却找不到所属要求 | 预览、生成依据、共享 v2 契约均拒绝空候选。每条纳入的 MR 观察要有显式选中的关联要求，界面点名可补选的要求。纯候选仍可按决定选取。[范围生成](../../packages/backend/src/modules/development-automation/domain/graph-development/implementationBasis.ts) |
| 重新验证的预览和实际实现轮次可能不同 | 按已产生候选的实现、依据和读取集合创建[验证计划](../../packages/backend/src/modules/development-automation/domain/graph-development/verificationPlan.ts)，请求留存相同身份。整次失败的原因与单项结果分别显示。 |
| 预期只有模型推断或仍有待澄清点时可人工记通过 | 共享预期判定用于表单、验收命令、验证和投影。保留旧记录与未解决的预期，提供继续澄清入口。 |
| 首次失败、留证、修复可能早于实际事件，或无 CI 时无法绑定 | 流水线事件须有连接，手工观察当前提交仍可核对 head 和目标。待运行或运行中不能填首次失败。修复必须有同一 MR 原提交的后继回执。后续清单不可读不覆盖可读的首轮和修复。[观察投影](../../packages/backend/src/modules/development-automation/domain/graph-development/acceptanceReview.ts) |
| 取对照、刷新和跳转时丢失当前草稿或留在错误面板 | 保留当前快照和场景，依赖变更时禁用旧提交。跳转自动回到要求视图。保存中冻结输入，关闭前显式放弃草稿。[工作区用例](../../packages/frontend/tests/rfc396-graph-workspace.test.tsx) |
| 缺原文与澄清决定，缺候选时无从补项，预览遗漏混写提示 | 按场景查看原始材料和决定，可新增候选、拆分、取消和重看原文。提交前可逐项调整，未确认不能冻结。[界面用例](../../packages/frontend/tests/rfc701-review.test.tsx) |
| 撤销关联后历史丢失、重议无法跟到草稿、依赖未变时漏计待补证 | 按历史修订读取判断及其导入关系，保留原决定。对相同依赖取最新判断，待补证和重议计入提醒，维持消除提醒。提醒不会额外阻止交付。[服务与领域回归](../../packages/backend/tests/rfc701-acceptance-review.test.ts) |

核对顺序为先完成全部实现与测试用例，再集中验证。最终定点检视检查了无 CI 与待结束事件、部分范围、未变化依赖上的新判断。旧版职能与新规则分别回归。
