# RFC-702 从检视意见到跨任务检查 · 技术设计

> 状态：Draft（2026-12-14 登记）。P0 检视纠偏、反例复用与试用反馈。仅登记设计，尚未批准实施。
> [产品提案](./proposal.md) · 技术设计 · [实施计划](./plan.md)

## 1. 责任与已有合同

以 `d32eacd08` 的 [RFC-294 总纲](../RFC-294-backend-layered-target-architecture/proposal.md)和[分层设计](../RFC-294-backend-layered-target-architecture/design.md)为准。以下名称均为提议。

- `collaboration` 仍拥有原始意见、原文锚点、文档版本和决定。[ReviewComment](../../packages/shared/src/schemas/review.ts)有 `id` 和 `docVersionId`，[提炼读取合同](../../packages/backend/src/modules/collaboration/application/ports/reviewFeedbackSourceQueries.ts)的评论投影没有评论 ID。拟在已有 `public/queries` 边上增加按文档版本与评论 ID 精确读取已提交来源的窄查询。相同段落的两条意见不能按文字猜配。
- [决定写入](../../packages/backend/src/modules/collaboration/application/review/reviewDecision.ts)后实时行已删除。沿用[已决定版读取](../../packages/backend/src/modules/collaboration/application/review/reviewQueries.ts)的 `commentsForDocVersion` 与 `parseArchivedComments` 语义，由原模块解析冻结的 `commentsJson`。仅允许已提交版本，按 taskId、docVersionId、commentId 精确匹配唯一归档项。归档缺失、损坏、旧记录无 ID 或匹配不唯一时明确不可提取。不可退回只查实时表的 `listReviewComments`，也不从其他版本补猜。
- `memory` 拥有一类有作用范围的、可供人工选择的检查记录及其版本。与 [MemorySchema](../../packages/shared/src/schemas/memory.ts) 分开存储，避免试用中内容进入 [日常注入](../../packages/backend/src/modules/memory/application/injection/injectMemory.ts)。候选文字按现有命令新建，经审批才能注入。`knowledge-evolution` 继续负责已批准记忆与 Skill 融合。
- `task-execution` 持有实际任务、运行状态、执行产物与终态。沿现有 memory 消费 task-execution 的方向，拟增加专用启动命令和结果查询。使用当前任务快照、源代码工作区和 TaskEngine → WrapperRuntime → NodeExecutor → ExecutionKernel。检查不自建 Agent 进程或另一个任务调度器。
- Case 证据和外部 MR 暂按用户选取的附件或引用处理。未能回读的引用标为待证实，不由客户端声明验证已通过。RFC-701 的关联用用户在设计编辑器显式采纳的来源快照，维持模块间既有依赖方向。RFC-703 的比较在独立的评测批次进行。

## 2. 记录与状态

拟新增以下逻辑记录，由 memory 的领域函数决定状态，应用命令组织事务，存储适配器负责写入。产物沿用引用和摘要，不复制整份仓库或在文档内保存绝对工作区路径。

| 记录 | 身份和内容 |
| --- | --- |
| `ReviewCheck` | checkId、repoId、editHead、activeRevision（可空）、条目状态（开放、合并、停用）、originTaskFamily、合并去向。主来源使用 repoId、taskId、docVersionId、commentId 组合唯一。额外来源保留独立引用。 |
| `CheckRevision` | checkId + revision，内容只追加。每版状态由按序追加的处置事件投影，含父版本、原评语及锚点摘要、业务约束、反例输入、预期与依据、实测、适用条件、例外、处置、运行方法引用及精确修订、确认人、确认时间、内容摘要。内容追加保存。 |
| `CheckTrial` | trialId、检查版本、目标任务及来源族、基线、候选树、输入摘要、执行方法与环境摘要、启动意图、底层 taskId、执行状态和回执引用。同一检查版本和冻结目标下以 requestId 去重。 |
| `TrialJudgment` | trialId + 顺序号，记录解释、补证、负责人、证据引用与替代前一判断的理由。保留历史，统计只取当前有效判断。 |

**草拟与生效。** `draft → needs-evidence / trial-ready / filed / rejected`。补证后可回到草稿。只有负责人显式确认、来源与预期可读、范围明确、方法已选择的版本才进入 trial-ready。已试用版本修订时建立新草稿，确认替换前仍显示原生效版本。保存草稿只前移 editHead。确认时按预期编辑头、原生效版本与条目状态，在同一事务内记录旧版被替代、新版就绪并切换 activeRevision。拒绝草稿不撤销原版本。新试用仅能选择开放条目的 activeRevision。合并、停用清空 activeRevision，并与版本替换一样终止旧版新试用。已在运行的试用继续绑定原版本，显示已停用或被替代，不改变新版本。撤回试用不回滚已另行批准的规则或代码。

**处置。** 回归用例、规则、环境改进和重议建议导出可查看的草稿，确认产生的外部引用作为后续事实。文字记忆经原有候选命令返回 memoryId。仅在建立关联成功后显示已移交。实际合入、记忆批准、试用确认分别呈现。合并指向现存条目，拒绝自指及循环，不将旧统计重复计入。

## 3. 命令与执行

拟新增 HTTP 入口，路由只解析与映射。命令均带 requestId，修订命令还需 expectedRevision。相同命令同摘要返回原回执，键相同内容不同或基线已变化时给出冲突和刷新入口。

| 入口 | 含义 |
| --- | --- |
| `POST /api/review-checks` | 用已提交来源创建或返回条目。先保存来源，再显式发起提炼任务。提炼失败可重试或手填，迟到的建议不能覆盖人工编辑。 |
| `GET /api/review-checks/:id` | 返回来源、版本、当前适用条件和按目标分组的试用历史。按 repoId 分页查询列表供接手人选取。 |
| `POST /api/review-checks/:id/revisions` 与 `/actions` | 追加版本，或确认、补证、移交、拒绝、合并、停用。对不满足的前提返回字段级原因。 |
| `POST /api/review-checks/:id/trials` | 指明版本及稳定目标快照，返回 trialId。开始前显示选择的方法、输入、预算和对正式流程无影响的范围。 |
| `POST /api/check-trials/:id/judgments` | 依据回执追加业务判断。结果页同时保留原始观察和负责人的解释。 |

1. 目标源于另一项同仓任务。界面允许选择原题复验，但必须标为回归。按原任务、重试、复制与派生的父链、来源标识和输入指纹归族。来源不明时不计独立，仅凭新 taskId 不能证明独立。
2. 第一版支持手工按步骤观察并上传证据，或从资源目录选择一个已发布、满足检查输入输出约定的检视 Workflow 精确修订。由 memory 沿已有 resource-catalog 公共查询读取选择项，任务域在本地或托管的独立任务副本执行。输入为只读候选引用、基线、选定样本和环境清单。输出须逐项带样本 ID、实测值、执行状态、产物引用与摘要。缺项或无法解析标为未判。不得直接调用图研发内部的验证配置。仅运行检查和读取产物，禁止在该模式调起交付、发评论、改动目标、正式验收或记忆提炼。不能确定支持的节点、外部副作用或环境时，执行前返回不支持及人工路径。任务域按普通、检查试用、配对评测三种用途区分，派生任务继承，试用开销单列。RFC-703 与本项先落地者一并实现共用用途与生产度量隔离，后落地者复用。
3. 稳定 trialId 在事务外产生。事务内保存试用及启动意图，提交后由已有后台机制按意图发起，执行侧按 trialId 唯一解析任务。重启先查 taskId 和已保存回执，确认未启动才重发同一请求。无法判定时显示待核实，不新开副本。结果以 taskId、选中运行代次及回执摘要去重。取消走现有任务取消，确认终态前显示取消中。
4. 独立取证后显示预期、实际、候选、证据和差异。自动比对只提出建议。目标变更后保留原快照结果并标出已过期。改判保留原文并更新统计。所有权、适配器、生命周期与事件投递按 RFC-294 确认，bootstrap 选用实现，事务重放期间不调用模型。

## 4. 统计和界面

负责人确认替换、试用启动和判定追加分别检查条目状态版本、当前生效版本和判定序号，避免用草稿版本替代运行版本。执行状态单独表示等待、运行、完成、超时、缺环境、错误和取消。业务判断包括新增发现、已有检查覆盖、已核对无问题、误报、不适用和无法判定。新增发现要求具备失败观察、独立预期、原检查在同一候选未发现该问题的证据，以及负责人的确认。缺任一项列入待核实。已在设计阶段促成改动的意见单列，不倒推一个原本一定会发生的错误。

同一独立目标下的多轮尝试全部保留，按检查版本、目标族和冻结目标统计首次有效结果与后续纠正，重试不重复创造新发现。已试用、未判、失败、无法运行均可追溯。条目被展示、选中、尝试、确认有增量分别计数。观察数据不能独立证明因果效果。

从[评语列表](../../packages/frontend/src/components/review/PriorCommentsSidebar.tsx)及当前评审的已提交意见进入，复用 Dialog、Field、Select 和现有差异视图。任务侧展示“同仓检查”“为什么适用”“运行试用”“原始结果”。支持中文和英文、键盘操作、无记录、来源失效、并发更新、缺环境和停用。

## 5. 兼容、失败与测试策略

新增记录用双库增量迁移，现存评语和记忆不回填为检查。按 [RFC-398](../RFC-398-cross-version-upgrade-guarantee/proposal.md) 提交种子、独立预期与升级用例。关闭新入口时停止接收新任务，待处理意图可对账，历史保持只读可查。恢复旧版本前核对其能否识别在途类型。

- AC-01、02 测通过、拒绝、迭代三种提交后实时表为空仍可提取，归档损坏与缺 ID 不可提取，同段同文不同 ID、已提交与未提交、原文不可读、重复点击、提炼失败、迟到覆盖、移交失败与恢复、冲突合并和审批边界。
- AC-03、06 测四个示例、来源不明、旧用例已覆盖、先有问题后有改动、误报、改判、重复回执与重试分母。
- AC-04、05、07 覆盖双库事务重放、提交后派发前退出、任务已启动未回写、环境缺失、取消、停用中完成和旧版本恢复。单机与托管各走一次原生评审到独立试用。检查原任务、MR、记忆注入及正式统计无额外变更。
