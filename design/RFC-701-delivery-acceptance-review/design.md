# RFC-701 按业务要求复核架构与交付证据 · 技术设计

> 状态：Done（2026-12-14 获批并完成，见[使用与验收记录](./acceptance.md)）。P0 业务验收与架构复核工作台，P1 架构决定持续看护。
> [产品提案](./proposal.md) · 技术设计 · [实施计划](./plan.md)

## 1. 现有路径与责任

基线 `d32eacd08`。按 [RFC-294 总纲](../RFC-294-backend-layered-target-architecture/proposal.md) 第 3 节与[技术设计](../RFC-294-backend-layered-target-architecture/design.md) 第 3、4.3、10 节 分层。新版合同见 [graphDesign](../../packages/shared/src/schemas/graphDesign.ts) 和 [graphReview](../../packages/shared/src/schemas/graphReview.ts)。

- `development-automation` 拥有设计、冻结依据、验证证据和 MR 交付关联。[实现依据生成](../../packages/backend/src/modules/development-automation/domain/graph-development/implementationBasis.ts)按选中元素收集义务，要求每项纳入的需求都有义务。[交付前检查](../../packages/backend/src/modules/development-automation/application/graph-development/platformWorkItems.ts)使用验证结果控制交付。
- [证据投影](../../packages/backend/src/modules/development-automation/domain/graph-development/evidence.ts)已有 `projectGraphEvidence` 与 `graphObligationCoverage`。[查询层](../../packages/backend/src/modules/development-automation/application/graph-development/designQueries.ts)还会核对产物可读性。复用这条路径，新增要求视角和时点规则，无第二套通过判定。
- [决定记录](../../packages/shared/src/schemas/clarifyDecision.ts)已有理由、代价、负责人和 `revisitWhen`。[设计合同](../../packages/shared/src/schemas/graphDesign.ts)已有来源、假设、义务、追溯和视图。决定字段是人的表述，不自行产生已核实的事实。
- [现行图驱动交付](../../packages/backend/src/modules/development-automation/application/graph-development/deliveryLifecycle.ts)第 3 版接入共享 MR 看护。保留历史类型和在途 Case。只在该上下文内聚合其已有的审核快照、候选回执与看护事实，不直读 collaboration、任务或代码托管表。

## 2. 分清执行方式、时点和判断依据

在现行严格 schema 旁增加显式版本。在图研发类型 `graph-development@4`、`mr-v3` 和 `mr-ci-v3` 岗位及相应工具修订中启用，历史类型使用原 reader 和原输入输出约定。新设计 v2 以 `requirementId` 和 `obligationId` 关联，单项只允许一种时点。

| 字段 | 约定 |
| --- | --- |
| `stage = candidate` | 验证方式沿用 execution 或 manual。草稿可 unassigned，冻结时必须指派。保留 profile 精确修订、测试引用、有限行为校验和人工观察说明。 |
| `stage = mergeRequest` | 每项指定一种 MR 事实与取证方式。当前流水线、首次失败、修复、留证、仅一个 MR、合入、合入或关闭分别表达。按单次提交、指定事件或完整交付历史限定范围。无法自动判定时指定人工操作和所需证据。 |
| `expectation` | 保存原话或业务基准的来源引用、预期观察及待确认点。模型推断单列。未确认的业务阈值不能用模型估计补齐。 |
| `decisionWatch` | 同仓手工选取旧决定，冻结来源设计 ID、修订、决定锚点、依赖元素或已核对的代码路径、原前提及重议条件。没有稳定锚点的条目需重新关联。 |

人工 `when` 仍可写说明。导入和编辑时由结构化时点确定合法来源。自由文本和自动提取条目必须在审核预览中逐项确认时点与取证方式。语义修改后重置确认。未确认、已知冲突或无法取证时阻止冻结并带回原条目。用户确认拆分后原 ID 留给候选条目，各后置项获新 ID，保留原来源与一对多拆分关系。不会用关键词把人工要求静默改成非阻塞项。

**冻结规则。** 新依据保持已选范围的依赖闭包。每项纳入的需求至少有一个候选检查。纯 MR 条件须挂到有候选义务的对应需求上，作为跟踪条件，不能代替候选检查。没有 MR 模式时拒绝该安排并给出重新归类入口。发布配置缺少需要的 CI 连接时，冻结前指出缺项，连接在运行中不可用时显示未知。MR 事实只作跟踪，不改变既有合并策略。F4 企业样例把首次失败绑定同一 MR 的首个流水线 ID 和原提交，修复绑定修复回执与后继提交，留证要求清单内产物可读，处置绑定最终事件。托管样例保留候选文件范围检查，另将单一 MR 与最终处置拆开。单一 MR 需覆盖整个交付期的关联历史，终态前待观察，历史不完整时未知。

## 3. 从审核到逐项复验

1. `domain/graph-development` 建立 v2 范围投影。冻结时由同一文档生成互斥的 `candidateObligationIds` 与 `mrObservationIds`。二者并集等于全部纳入项。审核正文、导出清单与摘要共同包含两集合、预期来源、重议依据及版本。旧摘要和已获批正文不重算。
2. `application/graph-development` 的预览、冻结、实现、追溯、验证、人工验收、恢复和再交付显式分派版本。v2 验证及旧式候选接口只接收候选集合，拒绝误传后置 ID。原有设计审核、限制项、缺证据及候选失效规则不变。修复后沿原路径重验。
3. 看护通过已有的 Case、交付、MR、当前 head 与目标基线关联后置项。流水线按当前提交及适用的目标基线判定。合入或关闭按同一 MR 的终态回执判定，不能以合入后目标分支自然前进抹掉历史事实。换头后旧回执只能证明其绑定的历史事件，不能证明当前提交通过。未创建 MR 显示待观察，缺少适配器或事实不可读显示未知。终态仍有缺口时单列，保持原 Case 终态语义。
4. `domain` 按要求并排投影候选结论、后置事实、架构复核和未知项。对有明确失败的条目标失败，并保留同时存在的未知与过期原因。仅按当前、可读的匹配记录给通过。profile 级通过不推断每个命名测试都执行过。缺少逐场景回执时写明证据粒度。未覆盖的独立业务预期始终可见。
5. 旧决定由用户关联。比较冻结时的依赖指纹与新候选实际引用。路径命中只提示可能变化，引用丢失显示无法核实，布局变化不计。人记录维持、重议或待补证及理由。需要改变设计时走原提案和重新审核路径。旧 Case 和原决定保持原样，撤销关联只影响新版本。

## 4. 接口、页面与恢复

- 在[现有设计路由](../../packages/backend/src/modules/development-automation/infrastructure/http/graphDesignRoutes.ts)新增 `GET /api/development-designs/:id/acceptance-review`。返回 `target`、`requirements[]`、`excluded[]`、`decisionChanges[]`。每行有来源、场景、预期、观察、证据 ID、范围、时点、结论与原因。可传同设计既有依据作对照。服务端按当前目标重算，差异隐藏仅影响显示。
- 对明确安排的后置人工项，使用 `POST /api/development-designs/:id/mr-observations`。仅在 MR 已出现后追加观察，绑定冻结依据、义务 ID、MR、证据作用范围、事件或提交、操作人、判断与可读取的产物摘要。缺证据或作用范围不符不得判通过。见证外部结果的材料与系统回执冲突时展示冲突待复核。使用设计记录附加独立版本，不复用候选验收、不重开终态 Case。历史补证不触发交付。
- 拆分、确认和重议沿原 `changes`、`baseline-previews`、`review-requests` 等版本化命令。现有 `acceptance` 继续绑定精确候选，`verification-requests` 继续负责重跑。旧窗口遇到修订或候选变化时保留输入并要求刷新，不向新候选移植验收。
- 在 [GraphDesignEvidence](../../packages/frontend/src/features/development-automation/graph-development/GraphDesignEvidence.tsx) 与设计编辑器显示“按要求复核”“只看变化”“查看原始结果”。从 [GraphDesignDelivery](../../packages/frontend/src/features/development-automation/graph-development/GraphDesignDelivery.tsx) 回到同一条 MR 事实。沿用 Dialog、Field、Select、既有双语和键盘操作。无依据、未运行、结果过期、产物暂时不可读给出不同动作。
- 沿用不可变设计版本、摘要和 [GraphDesignStore](../../packages/backend/src/modules/development-automation/application/ports/graphDesignStore.ts) 回执。新增 v2 语义字段参与内容变化判定和读集。按 requestId 和请求摘要幂等，冲突返回原修订信息。事务重放复用稳定标识，提交后才通知。恢复时用同一摘要重读，缺失则未知，读取恢复后重新投影。查询不启动 Agent、不推动 MR、不修改批准状态。
- 工厂仍由 bootstrap 装配。沿用 SQLite 与 PostgreSQL 以及本地与托管适配器，不增新的跨模块依赖。使用既有设计记录存储观察和决定，未增新表。回退时停止新建新版类型，已有新版用支持该版本的读写路径完成，拒绝降格解释。

实现还提供 `checked-files/:traceId`、`decision-sources` 和 `mr-observations/:requestId` 读取入口，以及追加关联与判断的 `decision-watches` 命令。人工检查当前提交时可依据 MR head 和目标基线取证。首败、修复和留证均需先配置流水线，人工补入的材料也要绑定已结束的具体事件。仅选设计决定而未选中任何对应要求的范围不能携带 MR 观察。关联旧决定后的当前判断优先于自动变化提示。

## 5. 测试策略

- AC-01、05 验证来源关联、未入范围、未确认预期、空回执、profile 级证据、候选或环境变化、证据不可读后恢复，以及两个告警承诺各自独立。
- AC-02、03、04 重放 F4 的两种误写，覆盖拆分审核正文、混合来源、纯后置空集、无 MR、错误 ID、连接失效、CI 重跑、同 MR 修复后换头、目标分支前进、关闭与合入。对首次失败后成功、修复回执缺失、单一 MR 历史不全、终态后人工补证和重复补证分别断言。
- AC-06 比较真实依赖变动、路径消失、纯布局变动与缺证据，保留原判断及重审回执。
- AC-07 在双库、单机及托管检查 v1 字节与在途行为、新旧版本恢复、请求重放。浏览器从设计审核到原始证据和 MR 回看，覆盖双语、窄屏和键盘。真实模型样本与确定性夹具分开记账。

<a id="interaction"></a>

## 6. 交互规格 · 先看缺口，再核对依据

### 在 Case 中找到本次需要处理的事

在 GraphDesignWorkspace 的交付进展旁放「复核要求 · 2 项待处理」，定位当前证据区，避免再堆一个整页工作台。数字取服务端交付阻塞项（含未分派、未运行的必要检查）与待人工、失败、过期、未知项的并集，按纳入的 requirementId 去重，单纯等待 MR 事件另列。既有 GraphDesignEvidence 保留为「按证据类型」，新版默认「按业务要求」。页眉固定展示正在核对的依据、候选短号和 MR，历史依据只作对照。旧版维持原视图和导出，说明缺少结构化时点。

列表列出要求原话、候选检查、MR 观察、架构提醒。优先展开阻塞交付的失败，其次待补证、待判断、已变化、其余项。右侧只展示选中项，窄屏进详情后可返回原行。「只看变化」要求先选同设计的对照依据，显示新增、变动、移出及证据失效原因，无法还原的对照标未知。无对照时解释并提供选择器。过滤后仍显示「另有 1 项阻塞未显示 · 查看」，一键清除过滤。未纳入区可查排除原因，不能在此验收。

例子中选「中断后迅速恢复也要让值班员知道」。上方并排展示「历史可查 · 已观察」及「当时可见 · 缺时限和通知回执」。下方每个场景按原话及出处 → 已确认预期 → 实际输入输出 → 本次能证明什么排列。提供「定位设计」「打开代码」「查看原始结果」，往返保持选中场景。只拿到整组通过时注明“未提供该场景的单独结果”。未定时限点「请求澄清」带原话到原设计变更草稿，经人确认再提交，不能在验收窗填写阈值后直接通过。

| 当前情形 | 主操作和返回结果 |
| --- | --- |
| 未冻结或没有候选 | 分别定位依据预览、原实现入口。只读用户看缺少的步骤与当前记录。 |
| 未运行、失败、过期 | 显示当前候选与失败原因。复用原验证请求，确认窗列实际影响的整次验证范围，提交后显示进度。修复走原路径，完成后回到同项对照新旧回执。 |
| 待人工 | 展开操作步骤、预期、证据和结论。提交前复述候选与义务。候选已换时旧输入只供对照，刷新后需重新取证和判断。 |
| 产物不可读、观察冲突 | 分开列出失败与缺失，提供重读或查看双方记录。重读不触发执行，不能用缓存绿灯替代。 |
| MR 尚未创建或已出现 | 前者显示「创建后观察」且不计候选阻塞。后者可从交付进展直达对应义务。人工项按作用范围选事件或提交、附产物及判断，回显绑定对象。已关闭仍可补历史材料，保留关闭与合入的区别。 |

### 设计审核前拆开时点

GraphDesignEditors 在原条目下显示「这里要求 MR 上的流水线结果，但当前还未创建 MR」。点「拆开检查」并排保留原文与可编辑行。候选行保留文件范围检查，后置行分别选首次失败、修复、留证、最终处置，每行选来源与时点、标明是否影响候选。可增删草拟行，未分配原文片段留在待处理区。手工确认完整覆盖后才可保存，取消不动原文。缺候选、未确认、缺连接或未启用 MR 时逐行定位到修订或配置，返回重校。保存生成设计修订，再预览两组清单和来源映射，仍需原审核。新 head 只重判依赖当前提交的项，历史事件显示绑定提交。

### 架构决定持续看护

从要求关联的元素打开「关联同仓决定」，按设计与版本选锚点，预览当时假设、代价、依赖、重议条件。对「告警是否可以合并」并列原始事件留存位置和本次写入路径，标出仅路径命中、引用丢失或有直接观察。负责人比较保留原事件与改用另一事件源的代价，选维持、重议、待补证并填理由。重议只打开待审变更，返回保留旧结论和新提案链接。无稳定锚点时引导重选。解除关联列出将影响的新版本，历史仍可回看。

查询补充逐项动作可用性及原因、对照与当前摘要、移出项和全量计数。界面按服务端投影呈现，重读后选中项消失时保留来源与去向，禁止跳到另一条直接提交。
