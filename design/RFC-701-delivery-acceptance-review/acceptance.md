# RFC-701 按要求复核交付 · 使用与验收

2026-12-14 · [提案及验收标准](./proposal.md) · [实现检视](./implementation-gate.md) · [实施清单](./plan.md)

## 从一条业务要求开始

1. 使用新版图研发类型 `graph-development@4` 和相应的 MR 岗位进入 Case 的设计页。若要求核对首次失败、修复或留证，先选择有流水线连接的完整看护岗位。旧 Case 继续使用创建时的合同。
2. 在「按要求复核」选一条业务要求，展开原文、澄清决定和阻塞原因。每个场景单列预期、实测与证据。先选历史依据再看变化，筛选隐藏了待办时可一键显示全部。可切到「全部证据」导出原始记录，再返回原场景。
3. 在「调整检查」中补候选检查，或用「拆开检查」把混在一起的要求分别分配给交付前和 MR 后。逐项确认覆盖，再保存设计、预览范围和送审。取消拆分保留原文。未关联已选业务要求的 MR 观察会提示补选。
4. 对同一条通知要求，历史记录和及时可见性要分别举证。前者通过、后者待补时，左侧仍只有一条受阻要求。补交观察后确认整次验证范围，修复后重新验证。候选变化时旧回执保留，不能替新候选通过。
5. 在架构决定中关联同仓旧修订，写明前提、替代方案与重议条件。依赖变化有理由可查，选择待补证或重议后在缺口中继续跟踪。维持决定可移除当前提醒。重议进入澄清草稿，后续修改仍需审核。

## 逐项证据

| 验收 | 操作与已核结果 | 可复跑的用例 |
| --- | --- | --- |
| AC-01 | 要求原文、来源、澄清决定、冻结依据、已核代码、测试及原始回执可追查。第二个场景没有单独引用时显示提示，不串用第一项的链接。 | [双语页面](../../packages/frontend/tests/rfc701-review.test.tsx) · [浏览器公共旅程](../../e2e/helpers/rfc396GraphDevelopment.ts) |
| AC-02 | 回放 F4 的企业首次失败、修复、留证和最终处置，以及托管文件范围、单一 MR 和处置混写。拆开前可取消，确认后两组要求进入审核文件，MR 项独立跟踪。 | [阶段、确认与历史](../../packages/backend/tests/rfc701-acceptance-review.test.ts) · [修复与终态补证](../../e2e/rfc396-graph-care-repair.spec.ts) |
| AC-03 | 候选空集、后置项误投、未安排或未确认、无 MR、缺必要 CI、选择范围漏掉要求均不能放行。预期未确认不能人工通过。只按 head 与目标基线核对的人工观察可在无 CI 时安排。 | [依据和判定边界](../../packages/backend/tests/rfc701-acceptance-review.test.ts) · [工作区恢复](../../packages/frontend/tests/rfc396-graph-workspace.test.tsx) |
| AC-04 | 同一 MR 首次失败和修复后成功均保留。运行中不能为首败补通过，换头或目标前进会使当前性失效。关闭未合入与已合入分开，历史人工材料可从终态回读。 | [MR 看护](../../e2e/rfc396-graph-care-repair.spec.ts) · [合入](../../e2e/rfc396-graph-development.spec.ts) · [关闭与恢复](../../e2e/rfc396-graph-development-notification.spec.ts) |
| AC-05 | 同一要求下两项检查独立判断、按要求去重。读取故障是未知，保留原始材料和判断。修复、旧窗口、过期候选及恢复后重验均按对应身份核对。 | [候选验证](../../packages/backend/tests/rfc396-verification.test.ts) · [当前证据](../../packages/backend/tests/rfc396-current-evidence.test.ts) |
| AC-06 | 布局变化不触发重议，依赖内容变化、路径和提交变化分别核对。重议草稿可回查，解绑不删除旧判断。 | [决定及依赖](../../packages/backend/tests/rfc701-acceptance-review.test.ts) · [预约与并发](../../e2e/rfc396-graph-development.spec.ts) |
| AC-07 | 原 v1 设计及在途绑定保留。新旧设计在本地与托管工作区读取相同冻结材料，覆盖 SQLite 和 PostgreSQL。中英文、键盘、窄屏返回、原始记录导出与重启分别验证。 | [版本与工作区](../../packages/backend/tests/rfc396-workspace.test.ts) · [岗位升级](../../packages/backend/tests/rfc628-graph-catalog.test.ts) · [接续已有模块](../../e2e/rfc396-graph-development-recovery.spec.ts) |

## 证据边界

- 本地 SQLite 和 PostgreSQL 17 的图研发与相关兼容用例共 400 项通过，涉及 `rfc396-*`、`rfc701-*`、`rfc507-graph-*` 和 `rfc628-graph-catalog`。双引擎只用于声明了双库的测试。
- 浏览器使用单二进制测试构建，含预约、异步通知、已有模块、图形选择、MR 修复五条旅程。用本地代码托管、CI 和模型测试适配器再现 F4 条件。托管验证覆盖工作区接口和原始材料，未经外部生产项目部署，未对历史 MR 发起操作。
- 六个新增设计接口覆盖要求复核、代码、决定来源、决定动作、MR 观察写入与材料读取。路由日志核对实际调用，结果正确性由对应断言核对。
