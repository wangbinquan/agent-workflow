# RFC-703 工作流对照评测与能力分组 · 使用与验收

2026-12-14 · [提案及验收标准](./proposal.md) · [实现检视](./implementation-gate.md) · [实施清单](./plan.md)

### 交付后复验 · AC-02、04、05

- 首轮完整配对分别列出「转合格」和「转不合格」。三道正常留出题中，基线只误报第 1 题，候选只误报第 2 题，双方合格数均为 2，成本、时间相同，净改善为零。若候选还误报第 3 题，即使容许两次新增误报，合格数净减少仍不能推荐。超过阈值或出现必查退化时，沿用不采用的判定。见[独立新题反例及正对照](../../packages/backend/tests/rfc703-paired-evaluation.test.ts)。
- 修订判据后，按原批次核对每道题的输入、文件路径和内容，以及所有变体的执行提示。若新答案已在材料中出现，保留更正、原始回执和历次判定，标明受影响的题目或变体。相关题目无法组成完整配对，重判、重试或筛选均不能把它们算作独立改善。评测负责人可复制为新方案，移除污染材料再运行。切到历史版本时只读取当时生效的判据和冲突。见[冻结包、跨题命中与历史重放](../../packages/backend/tests/rfc703-workflow-evaluations.test.ts)及[报告切换](../../e2e/rfc703-workflow-evaluations.spec.ts)。
- 切换基线工作流时，预览与冻结同时核对原工作流历史和当前维护者同一题集的各次修订。已用于调整的任务及同族题不能重新充当独立留出题。不同维护者在不同工作流上使用同名题集时互不合并。见[更换基线及旧预览](../../packages/backend/tests/rfc703-workflow-evaluations.test.ts)。
- 选题时检查实际派发的文件路径、内容、输入和检视提示。四字中文结论、短语及文件名中出现的完整判据也需要移除。文本匹配不能识别所有改写，仍需人工核对修复前材料。
- 报告分别列出失败和缺失的强制检查编号。逐项比较基线曾发现的问题和通过的必查项。即使基线另有误报或候选误报在允许数量内，必查退化仍阻止采用，缺少必要回执也不能推荐。
- 「开发集回归」与「独立新题」分别报告首轮结果和完整配对数。全体首轮和独立新题均有改善且满足各项约束，才建议考虑采用。仅开发题或探索题改善时，留出题若持平则显示证据不足。重试或筛选不更改这两项结论。见[组合错误与独立收益对照](../../packages/backend/tests/rfc703-paired-evaluation.test.ts)。
- 历史批次的冻结输入与判定保留。旧修订没有冲突记录时，从冻结包复算。历史报告按原事实应用更新后的计算规则。对曾经换过基线或材料可能包含答案的旧题，应先复核来源与执行包再用其做决策。

## 怎样判断一次改动是否值得采用

1. 从工作流列表点「对照评测」，或从编辑器点「更多 → 对照评测」预选当前已保存版本。列表为空时仍可查看历史评测与待复核批次。也可在过程主题、已确认检查旁选「试一个改法」。可手工建集。从有权查看的任务中选择修复前文件，写清场景、来源族和独立判据。原题与派生题放入开发集，关系未知的题用于探索。
2. 在预览中核对改动、材料、重复次数、变体数量、单次限制及总预算。精简对照用 A 代表原模型原流程，B 只换模型，C 在新模型上精简。加 D 后可核对旧模型上的同一精简。改输入或变体后须重新预览。
3. 运行中按题次查尝试和回执。停止等在途任务结算，继续只补尚未发出的格。超时后的重试要由人明确发起。匿名复核包括双方都放行的题。补充或更正判据后重判相关变体，仍可选择旧报告。
4. 报告先看能否比较，再核对漏检、误报与未判。可切换全部、完整配对、首轮、最终和样本分组。点数字展开题目、证据与排除原因，返回保留筛选。另存候选时会复查基线，确认后生成独立工作流，发布仍沿用编辑器原流程。
5. 「运行观测与统计 → 能力分组」沿用时间窗。选择已有资源后预览、保存组修订，分别查看实际运行版本、运行记录、人工介入和最近的评测。重叠任务按组可见，团队总数去重。

<a id="first-template"></a>

### 第一次使用检视模板

1. 在「选改法」里点 A 旁的「新建检视模板」，填工作流名称。也可以从同仓检查的「如何检查 → 已发布工作流」进入。在批次列表新建模板只保存工作流，使用哪个版本仍由建立评测的人决定。
2. 选择已有的检视 Agent。若还没有，可填写 Agent 名称，例如 `review-delivery`，选择启用并固定模型版本的 OpenCode 环境，再点「创建并选用这个 Agent」。没有可用环境时，可在另一页打开运行环境设置，配置后回到原页点「刷新运行环境」。没有创建权限时可请资源维护者准备模板，检查仍可先用人工步骤。
3. 填通用检视提示，例如「逐个订阅者核对投递记录，并给出对应证据」。试题的正确答案单独放在复核侧。模板以 `reviewSample` 接收材料，通过 `reviewResult` 回传结果。只用已选材料，检视 Agent 禁用工具。
4. 点「保存为新工作流」，核对名称和修订，再点「选用此版本」。首次选择 A 时，尚未配置的 B 会沿用相同基线，可在 B 追加提示做单项对照。已单独选过的其他版本保留。创建的 Agent 与工作流是独立资源，放弃评测草稿也不会删除它们。

### 下一步不可用时

- 每一步开头列出待核对的字段。点击「Q2 · 候选文件」可切换到第 2 道题并聚焦输入框，第一题内容保留。路径每行一个，按仓库相对路径填写。改动文件后须重新确认是修复前的内容。
- 「按所有尝试计算预算」依据题数、变体数、重复和额外重试次数计算。如果计算结果超出单批上限，页面会保留已填的 Token 和时长预算，并说明限制。可以减少重复次数、重试次数或每次上限，也可在有效范围内手填总预算，余额不足时停止新增派发。
- 选择另一名在用成员独立复核。双方都放行的题也须逐项复核，未决问题与缺少的配对均会列出。

## 逐项证据

| 验收 | 操作与已核结果 | 可复跑的用例 |
| --- | --- | --- |
| AC-01 | 手工建集与从已归档评语形成的过程主题两条路径均可冻结。变体、预算、工作流修订与输入变化会使旧预览失效。 | [浏览器交互用例](../../e2e/rfc703-workflow-evaluations.spec.ts) · [向导与报告](../../packages/frontend/tests/rfc703-workflow-evaluations.test.tsx) |
| AC-02 | 原题、同族、重新发起和已调参家族不能冒充新留出题。执行材料剥离隐藏判据，浮动模型、缺少输入或不受支持的节点给出原因。 | [预览与手算](../../packages/backend/tests/rfc703-paired-evaluation.test.ts) · [冻结与修订](../../packages/backend/tests/rfc703-workflow-evaluations.test.ts) |
| AC-03 | 交替派发、预算预留、停止、续跑、重启、重试和超时沿同一格追踪。独立任务结算不改变正式交付、记忆、生产统计和原发布资源。 | [批次执行](../../packages/backend/tests/rfc703-workflow-evaluations.test.ts) · [托管执行](../../packages/backend/tests/rfc703-hosted-material.test.ts) · [终态边界](../../packages/backend/tests/rfc366-task-terminal-consumer.test.ts) |
| AC-04 | 第二个账号匿名复核，冲突保留原题和输入。改判、修改判据与早解盲保留历史。已知误报与未决问题并存时保留误报，漏检暂不计。零合格及缺价格不生成虚构单位成本。 | [统计规则](../../packages/backend/src/modules/run-observability/domain/evaluationReport.ts) · [界面下钻](../../packages/frontend/tests/rfc703-workflow-evaluations.test.tsx) |
| AC-05 | 以 `fixture/review-202611`、`fixture/review-202612` 和减少通用提示构造四格。分别核对 A/B、B/C、A/D、D/C，交互差为零。缺格时不推断效果，组合变化不单独归因。成功另存保留新提示且原工作流定义、版本不变。另存前旧版 A 从 v1 更新到 v2 时，服务返回 409，展示两版，保留输入并阻止保存。 | [四格与候选另存](../../e2e/rfc703-workflow-evaluations.spec.ts) · [对照与退化](../../packages/backend/tests/rfc703-paired-evaluation.test.ts) |
| AC-06 | 同一任务出现在两组，团队计一次。按保存修订、实际资源版本及半开时间窗读取可用证据，投影未完整时不显示虚假零值。 | [分组与时间边界](../../packages/backend/tests/rfc703-capability-groups.test.ts) |
| AC-07 | 本地二进制、托管对象与工作区适配器、双库恢复和升级均有针对性验证。自动执行限定为可固定版本、仅消费快照并产出检视结果的工作流，其他资源保留过程事实。 | [升级回读](../../packages/backend/tests/rfc703-workflow-evaluations.test.ts) · [托管工作区](../../packages/backend/tests/rfc703-hosted-material.test.ts) |

## 可复算的四题对照

[独立预期](../../packages/backend/tests/rfc703-paired-evaluation.test.ts)中每侧计划四格，首次只有三对完整。按全部题计算，正常题误报的分母只含可判的正常样本。

| 口径 | A | B |
| --- | --- | --- |
| 关键问题发现 | 1/2 | 2/2 |
| 正常题误报 · 全部 | 0/2 | 1/1 |
| 正常题误报 · 完整配对 | 0/1 | 1/1 |
| 首轮合格 · 全部 | 3/4 | 2/4 |
| 总成本与单位合格成本 | 12 ÷ 3 = 4 | 10 ÷ 2 = 5 |

B 少漏一项，但多一次误报且第四题超时，因此不推荐采用。另一组中第四题重试成功并追加 2 个成本单位。B 首轮仍为 2/4，最终为 3/4。全部尝试的 12 个成本单位折算后分别为 6 和 4。数字来自固定测试题，不预测实际费用或模型效果。

## 共同验证与边界

- SQLite 与 PostgreSQL 17 的 RFC-702、703 及托管执行、评审产物组合共 154 项通过。原任务、评审、记忆和统计等相关回归另有 321 项通过。各套件有交集，未相加作为独立用例数。
- epoch-2 的 0025 至 0029 依次保存任务用途、检查记录、评测批次、能力组和重新发起来源。包含 SQLite 与 PostgreSQL 升级计划、PostgreSQL 15 至 18 的目录记录、[独立映射预期](../../packages/backend/tests/fixtures/release-upgrade/mapping-oracle.json)及[版本种子](../../packages/backend/tests/fixtures/release-upgrade/seeds/epoch2/)。历史校验匹配。升级矩阵第 56、57 组、发布登记、历史桥接、归属和备份组合 53 项通过。真实存储回读检查、批次和分组种子，并恢复暂停的评测。目录版本覆盖与各版本完整执行覆盖分开记录。
- 三项 RFC 共用的架构和路由验证 609 项通过，共享库 2,455 项通过，前端选定 22 个文件 252 项通过。新增 HTTP 接口共 40 个，按设计 6 个、共享目标与检视方法 2 个、检查和试用 13 个、评测与观测 19 个。浏览器请求日志按方法与路由模板核对，Chromium、WebKit 各覆盖 40/40。
- Chromium、WebKit 各通过 10 条不同旅程，含 5 条图研发、1 条双人评审与同仓试用、4 条对照评测。按影响范围复验，已通过且未受影响的旅程沿用原记录。选择目标时等候实际查询和选中结果，键盘操作前等候焦点落在列表。
- [首次使用与过期修订](../../e2e/rfc703-workflow-evaluations.spec.ts)覆盖空列表转为有内容、刷新环境、创建 Agent 和工作流、从旧目录恢复以及 390 像素宽度的选择与焦点。初始空列表、停用及浮动模型选项、同名不同 ID 和更新修订由测试构造。写入与最终版本解析调用真实服务。两个浏览器都复验了[切换检查方式与延迟响应](../../e2e/rfc702-review-checks.spec.ts)。首次使用相关的前端 13 个文件共 165 项通过，建议回读修复后复验 4 个相关文件共 49 项通过，包含重叠用例。
- 测试使用受控模型、代码托管与 CI 应答，浏览器访问本地构建的服务。托管路径用真实存储、内容发布与执行记录，并控制远端工作区和派发应答。没有在生产集群下发工作、合入变更或发布工作流。

### 工作流入口与视觉回归

在[工作流列表的桌面和手机场景](../../e2e/visual-regression.README.md)核对「对照评测」的入口，并保留编辑器常用操作的空间。更新了这两个场景在 macOS 和 Linux 的截图。未修改比较阈值。Linux 上[工作流基线更新](https://github.com/wangbinquan/agent-workflow/actions/runs/49292454594)和[首次使用修正](https://github.com/wangbinquan/agent-workflow/actions/runs/49300687005)两次视觉回归均为 59/59。macOS 上工作流相关 6 项通过。

macOS 初次全量比较有 11 项差异。除上述两个场景外，其余 9 项用此前已构建的 `v0.20.1-180-g76779ffd4` 也可复现。涉及凭据展示、变更侧栏、计划任务、任务、数字员工和代码策略。新旧版本的实测图有 7 项像素一致，另外 2 项有少量像素差异。保留这些场景的原基线，未将本机整套视觉回归记为通过。

### PostgreSQL 版本对照

对照三项 RFC 中名称带 `[postgresql]` 的同一组 31 项，涵盖设计复核、同仓检查、HTTP、托管执行、评测恢复与能力分组。每个版本按用例名去重，结果如下。

| 版本 | 通过 | 说明 |
| --- | --- | --- |
| 15 | 30/31 | [托管检视旅程](../../packages/backend/tests/rfc703-hosted-material.test.ts)在准备首个任务时受阻，未执行到托管检视。 |
| 16 | 31/31 | 该组全部通过。旧取消顺序用例另列于下。 |
| 17 | 31/31 | 对应上述双库验证及 [RFC-701 图研发验收](../RFC-701-delivery-acceptance-review/acceptance.md)中的 PostgreSQL 用例。 |
| 18 | 31/31 | 该组全部通过。 |

PostgreSQL 15 的失败与 12 月 5 日登记的[版本兼容问题](../../docs/audit-backlog.md)一致。对照此前未改的 [RFC-630 流程用例](../../packages/backend/tests/rfc630-process-facts.test.ts)，两者经[任务夹具](../../packages/backend/tests/helpers/model/task.ts)回读[任务完整投影](../../packages/backend/src/modules/task-execution/infrastructure/taskRepositorySql.ts)。两段 SQL 完全相同，均在位置 6903 调用 [`pg_input_is_valid`](../../packages/backend/src/platform/persistence/capabilities.ts) 时报 `42883`。同一对照在 PostgreSQL 16 通过。未更改版本预检、数据库函数、通用夹具或断言来绕过此项。

### 旧任务兼容性

[任务行与语句校验](../../packages/backend/tests/helpers/productionTaskGolden.ts)先检查历史任务的用途为 `production`、重新发起来源为空，以及新增列的位置、占位符和绑定值，再与旧记录逐字核对。未重录历史快照。SQLite 和 PostgreSQL 17 的 13 个原有任务套件共 631 项通过，另有 [RFC-678 工作组任务房行为](../../packages/backend/tests/rfc678-workgroup-task-room-into-task-execution-boundary.test.ts) 30 项通过。

在 SQLite 与 PostgreSQL 16 的同组回归中，629 项通过，[RFC-692](../../packages/backend/tests/rfc692-task-cancel-delete-goldens.test.ts) 的 C01、C11 两项级联取消次序和录制结果不同。单独复查这两项时 PostgreSQL 15、16 出现差异，17、18 通过。按 epoch-2 版本 0024、0029 的任务列和 13 个索引分别在临时表重放[子任务选择](../../packages/backend/src/modules/task-execution/infrastructure/taskCancelStore.ts)，两套结构在同一数据库版本上返回顺序相同。15、16 选择父任务索引，C01 返回 `ca,cm,cz`。17、18 选择状态与父任务索引，返回 `cm,cz,ca`。原查询无排序，[原契约](../RFC-692-task-cancel-delete-application/design.md)要求保留数据库原顺序。本次保留该差异，完整回归结论限于实际通过的版本。

## 主干验证

三项 RFC 的功能和交互改进均已合入，提交 [`4622353be`](https://github.com/wangbinquan/agent-workflow/commit/4622353bed238e38341d0ee2188f24cbc3cc01c5) 的 [完整 CI（28/28 个适用作业）](https://github.com/wangbinquan/agent-workflow/actions/runs/49318441033) 通过。按验证范围跳过 3 个作业。覆盖八个迁移分片、真实 PostgreSQL、前后端测试和 Linux、Windows、macOS 浏览器。

[0561999c2 的后端第 4 分片](https://github.com/wangbinquan/agent-workflow/actions/runs/49300687051/job/151691985473)发现测试分组缺项。提交 `c011eed6a` 补齐六个登记和两处计数，七个新增测试文件均已各归入一个组。[该次 CI](https://github.com/wangbinquan/agent-workflow/actions/runs/49307445903) 的 macOS 作业前两次未分配到执行机，第三次执行发现 MR 材料的键盘用例过早操作。随后只修改该用例，核对弹窗关闭与焦点恢复，生产代码保持不变。
