# RFC-748 实施计划

产品内容见 [proposal](./proposal.md)，做法见 [design](./design.md)。路径缩写同 design。

## 1. 前置

- 设计门通过，意见折入三份文档（[design §15](./design.md#15-设计门)）。
- proposal §5 的五件，用户 2026-12-27 已确认（「都按建议」）。
- 不依赖别的 RFC，也不等旧链删除。proposal §0 说的三处缺陷先于本 RFC 单独修、单独提交。

## 2. 任务

| 编号            | 内容                                                                                                                                                                                  | 依赖    | 做完的样子                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------ |
| **RFC-748-T1**  | 三件套；登记 `design/plan.md` 与 `STATE.md`；设计门；用户确认                                                                                                                         | —       | §1 满足                                                                  |
| **RFC-748-T2**  | 失败的种类与清单；校验记录写下 `failures`、基线、是哪一步发起的，候选形不成也写一条（合并请求之后也写）；读记录都走同一个函数；旧记录怎么推出来；停住的原因四处（design §3、§4、§13） | T1      | 每一种失败一个用例；没有一处没通过而清单是空的；没有候选的记录不弄断交接 |
| **RFC-748-T3**  | 启动不了的脚本算失败的步骤：单机、托管、旧的帮助程序；机器一时不够用照旧重试（design §9）                                                                                             | T1      | 今天崩掉的那个用例变绿                                                   |
| **RFC-748-T4**  | 开工前先收拾上一轮；从没通过的候选开始；过期的不恢复（design §5）                                                                                                                     | T2      | 崩掉、符号链接、有人推送三种用例变绿                                     |
| **RFC-748-T5**  | 材料：目录、索引、上限、按摘要放文件、提示词前面的一段（design §6）                                                                                                                   | T2、T4  | 工具拿到失败清单与文件                                                   |
| **RFC-748-T6**  | 给页面的状态；digital-employee 的投影多一个时限（design §8）                                                                                                                          | T2      | 每一种状态与次序各一例                                                   |
| **RFC-748-T7**  | 请求：`repair`、核对、去重、新的错误代码、`graph-case-terminal`、“重新验证候选”的一条（design §7）                                                                                    | T6      | design §7 每一行一个用例                                                 |
| **RFC-748-T8**  | 在 `implement-change` 停住后“继续”（design §10）                                                                                                                                      | T4、T7  | 调研的那个用例变绿                                                       |
| **RFC-748-T9**  | 合并请求之后：同一个按钮、`care.json`、冲突候选没有按钮（design §11）                                                                                                                 | T5、T7  | 同一个合并请求多一个提交，标题不变                                       |
| **RFC-748-T10** | 页面的提示、按钮、窗口与文字（design §12）                                                                                                                                            | T6、T7  | 页面用例；两种语言、浅色与深色都看过                                     |
| **RFC-748-T11** | 浏览器用例一条，自己一个文件，用仓内的假运行时                                                                                                                                        | T5～T10 | 编译好的程序上走通                                                       |
| **RFC-748-T12** | §3 的登记；文档与积压（§5）                                                                                                                                                           | T2～T11 | —                                                                        |
| **RFC-748-T13** | 集中验证；proposal AC-9；实现门；修复并复验                                                                                                                                           | T2～T12 | 结论写进 design                                                          |
| **RFC-748-T14** | 发布，按提交号看 CI；索引与 `STATE.md` 标 Done                                                                                                                                        | T13     | —                                                                        |

全部实现与用例写完之后集中验证一次，不拆推送。

## 3. 登记与要先读的旧用例

- 错误码：`BT/fixtures/rfc662-error-code-status-oracle.json`（已列代码的抛出处数目）；两种语言的文字。
- `BT/architecture/rfc726-workspace-ref-brand-boundary.test.ts:881-887`、`:1601-1605` 数 `mrCare.ts`、`platformWorkItems.ts`、`employeeWorkspace.ts` 里工作区引用的转换个数。
- 新的后端用例登记到共享池；新的浏览器用例登记到 `scripts/ci/e2e-shards.ts` 与 `architecture/e2e-capability-ledger.json`。
- 给步骤结果加 `notStarted` 之后，手写步骤结果的旧用例要跟着看：`BT/rfc396-verification.test.ts`、`BT/rfc396-mr-lifecycle.test.ts`，以及用到 `VerificationStepResult` 的其他几份。
- 自己动手拼出要改的几块的用例，签名一变就要跟着改：`BT/rfc396-mr-bridge.test.ts`、`BT/rfc396-verification.test.ts`、`BT/rfc396-execution-consumption.test.ts`、`BT/rfc396-h6-reimplementation.test.ts`、`BT/rfc396-workspace.test.ts`、`BT/rfc396-review-regressions.test.ts`、`BT/rfc396-design-application.test.ts`、`BT/rfc701-acceptance-review.test.ts`、`BT/rfc507-graph-development-evidence-and-acceptance.test.ts`、`BT/rfc370-m2-verification.test.ts`、`BT/rfc370-verification-command-family.test.ts`、`BT/rfc396-behavior-execution.test.ts`、`BT/rfc733-hosted-development-locations.test.ts`、`BT/rfc601-employee-compositions-required-providers-boundary.test.ts`、`BT/helpers/graphDesign.ts`、`BT/helpers/graphLimitationReview.ts`。
- 改之前先读：`BT/rfc396-verification.test.ts:726-729`、`:868-872`，`BT/rfc396-h6-reimplementation.test.ts:178-233`，`BT/rfc396-mr-lifecycle.test.ts:651-701`，`BT/rfc396-mr-bridge.test.ts:736-791`、`:1762-2183`，`BT/rfc396-case-intake.test.ts:22-116`。没有一个锁着那句固定的话，也没有一个锁着“继续”的缺陷。

## 4. 规模

后端约 900 行（两个新文件，约 18 个改动的文件），前端约 300 行（一个新组件），用例约 1,400～1,800 行。

## 5. 文档

- `docs/audit-backlog.md:5979` 那一条：写明去处——活着的路由本 RFC 解决，旧链随删除消失。
- RFC-396 的 `usage.md:14`：校验失败之后怎么办。
- RFC-310 的实施计划第 257 行（T57）把“`verification.repair` 的循环与预算”标成已完成，代码里不是；加一句更正，指向本 RFC。
- RFC-735 design §7 第 1 条加一句去处。

## 6. 验收清单

proposal §8 的 AC-1～AC-9 各对应 design §14 的用例；AC-5 的托管一侧用它的假帮助程序，AC-9 要真的打开页面与程序看。
