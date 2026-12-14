# RFC-702 从评语到同仓检查 · 使用与验收

2026-12-14 · [提案及验收标准](./proposal.md) · [实现检视](./implementation-gate.md) · [实施清单](./plan.md)

## 把一次漏检交给下一位评审人

1. 打开已提交的评语，选择「下次也检查」，核对原文、任务和文档版本，先保存来源。未提交时页面会说明何时可以使用。可手填或请 Agent 起草。收到建议后即可逐项采用，读取详情较慢时仍能对照，不会改写手填内容。
2. 写明反例、预期及独立出处、原观察、适用条件和例外。人工方式要列出步骤及每一项必传材料。自动方式选择可运行的检视工作流和修订。首次使用可以从「工作流修订」旁[新建检视模板](../RFC-703-workflow-evaluation/acceptance.md#first-template)，取消后仍保留已填的检查内容。切回人工方法时，当前表单会恢复刚填写的步骤和材料。保存新修订时只写入选中的方法。保存草稿后核对与生效版的差异，再确认供本仓使用。
3. 下一位评审人在另一任务打开「同仓检查」，从「为什么适用」查阅条件。核对目标文件和来源关系，预览后再启动。改选文件或方法后须重新确认。返回同一记录可继续检查回执，不必重新派发。
4. 提交实测后单独作业务判断。比如两个订阅者用了相同键，只能作为线索。确认新增发现还需实发记录、独立预期、相同候选上的原检查及证据引用。用「补证或改判」追加说明，原始观察和历次判断均保留。
5. 从「后续效果」点击计数，逐次回读原目标和证据。停用只阻止新试用，原记录可查。关联记忆候选后，仍按原审批流程决定是否使用。

### 用同一条检查比较工作流

在「查看检查」选择当前生效修订，点「试一个改法」。例如通知检查的 v2 是人工检查，v3 还在起草。查看草稿时不显示试验入口。确认 v3 后进入对照评测，原题归入开发集，左边要补候选文件并确认是修复前材料，右边保留独立判断依据和「应投递两份」的预期。按 Esc 可继续编辑或放弃草稿。放弃后返回原修订的入口，检查版本、判断和试用统计不变。[从归档评语到评测的双人用例](../../e2e/rfc702-review-checks.spec.ts)与[评测说明](../RFC-703-workflow-evaluation/acceptance.md)可一起核对。

## 逐项证据

| 验收 | 操作与已核结果 | 可复跑的用例 |
| --- | --- | --- |
| AC-01 | 通过、拒绝、迭代后按归档版本和评语 ID 读取。相同文字不同 ID 不混淆，未提交、坏归档及缺少 ID 不冒充正式来源。重复进入同一记录，起草与手填可并行。 | [来源和记录](../../packages/backend/tests/rfc702-checks.test.ts) · [HTTP](../../packages/backend/tests/rfc702-review-http.test.ts) |
| AC-02 | 仅记录、待补证、驳回、合并、移交和生效状态独立。移交恢复使用原修订和原候选，确认检查不改写评审决定。 | [命令和恢复](../../packages/backend/tests/rfc702-checks.test.ts) · [编辑器](../../packages/frontend/tests/rfc702-review-checks.test.tsx) |
| AC-03 | 用通知漏发、正确实现、需求前提已变和原题回归四种输入校验独立结果。人工证据缺项不可提交，自动任务结束时仍须业务判断。 | [四种结果](../../packages/backend/tests/rfc702-checks.test.ts) · [双人旅程](../../e2e/rfc702-review-checks.spec.ts) |
| AC-04 | 目标漂移须重选，失败、超时、无环境、取消与回执不明区分。丢失已写入的响应后刷新重试找回同一试用。恢复先核对在途任务，未知状态不会盲目启动第二个任务。 | [试用与恢复](../../packages/backend/tests/rfc702-checks.test.ts) · [任务终态](../../packages/backend/tests/rfc366-task-terminal-consumer.test.ts) |
| AC-05 | 草稿和生效版可并存，拒绝新稿不撤销原版。补充来源、合并来源均可回查。停用后保留进行中的记录与其旧修订。 | [版本与状态](../../packages/backend/tests/rfc702-checks.test.ts) · [浏览器](../../e2e/rfc702-review-checks.spec.ts) |
| AC-06 | 同源和独立、人工与自动、尝试与判断分别记数。浏览器在相同候选及输入上重新发起并取消第二次，结果是两次尝试、一个独立目标、一次新增发现。 | [归组规则](../../packages/backend/src/modules/memory/domain/reviewCheck.ts) · [判断下钻](../../e2e/rfc702-review-checks.spec.ts) |
| AC-07 | 本地测试构建使用两个账号和中英文界面。托管用例从已提交评语对象读取内容，确认检查、启动隔离任务并取回结果。两类存储验证重启、快照及记录。 | [托管路径](../../packages/backend/tests/rfc703-hosted-material.test.ts) · [升级回读](../../packages/backend/tests/rfc703-workflow-evaluations.test.ts) |

## 证据边界

- 试用和评测共用任务用途、材料和回执。SQLite 与 PostgreSQL 17 的两项 RFC 及相关托管用例共 154 项通过。另在 SQLite 与 PostgreSQL 16 环境核对原评审、记忆注入、Skill 绑定、任务启动及观测等 321 项回归。按各用例声明使用数据库，组间存在重叠。
- 归档对象使用真实存储适配器，测试控制远端工作区、执行边界与模型输出。浏览器故意延迟建议和观察写入，截断首次启动响应后刷新。一次 Chromium 复验中，起草请求已成功，但再次读取详情未返回，建议没有显示。现直接从回执补入同一检查的建议历史，不替换已编辑的正文或较新判断。[迟到建议回归](../../packages/frontend/tests/rfc702-review-checks.test.tsx)及双浏览器阻塞详情读取、切换检查方法和返回原输入的用例均通过。以上结果验证接续和统计口径，不代表真实业务漏检率。
- 新版使用任务用途、检查记录和重新发起来源三个持久化变更。先前的任务按生产用途读取，缺少来源证据时保留未知。共同的升级验证见 [RFC-703 验收](../RFC-703-workflow-evaluation/acceptance.md)。

## 主干验证

三项 RFC 的功能和交互改进均已合入，提交 [`4622353be`](https://github.com/wangbinquan/agent-workflow/commit/4622353bed238e38341d0ee2188f24cbc3cc01c5) 的 [完整 CI（28/28 个适用作业）](https://github.com/wangbinquan/agent-workflow/actions/runs/49318441033) 通过。按验证范围跳过 3 个作业。覆盖八个迁移分片、真实 PostgreSQL、前后端测试和 Linux、Windows、macOS 浏览器。

[0561999c2 的后端第 4 分片](https://github.com/wangbinquan/agent-workflow/actions/runs/49300687051/job/151691985473)发现测试分组缺项。提交 `c011eed6a` 补齐六个登记和两处计数，七个新增测试文件均已各归入一个组。[该次 CI](https://github.com/wangbinquan/agent-workflow/actions/runs/49307445903) 的 macOS 作业前两次未分配到执行机，第三次执行发现 MR 材料的键盘用例过早操作。随后只修改该用例，核对弹窗关闭与焦点恢复，生产代码保持不变。
