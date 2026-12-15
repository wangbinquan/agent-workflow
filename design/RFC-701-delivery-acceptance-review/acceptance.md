# RFC-701 按要求复核交付 · 使用与验收

2026-12-14 · [提案及验收标准](./proposal.md) · [实现检视](./implementation-gate.md) · [实施清单](./plan.md)

### 串联复验 · 从批准到交付复核

- 新生成的分阶段批准材料先按候选验收、MR 观察列出业务原话、预期、核验方式、依据、阻塞范围和待澄清点。空组明确写明本次未安排。完整数据保留在附录和导出文件中。旧版评语仍指向原文档。
- 没有 MR 观察项时保留原筛选并说明未安排，不显示无目标的跳转。有观察项时优先定位待处理项。英文界面翻译系统生成的来源和验收限制，用户原话及归档回执保持原文。
- [浏览器用例](../../e2e/helpers/rfc396GraphDevelopment.ts)在批准后从评语保存同仓检查，并继续按原依据实施。[复核用例](../../packages/frontend/tests/rfc701-review.test.tsx)覆盖重议条件预填、确认和来源回查。

### 交付后复验 · AC-06

终态仍有未决问题时，负责人在当前设计的「架构决定」点「记录判断」。填写依据后选择「维持」可结束提醒，选择「重议」只会预填后续工作草稿。关闭草稿后能从该判断重新打开。点击「启动后续工作」才创建新任务，原判断保留后续任务链接。若另一窗口已改判或已提交后续工作，旧草稿不能再启动任务。只读用户能看历史。终态禁止增删关联，补记不会改变设计、已审依据或 MR 结果。见[终态实操](../../e2e/rfc396-graph-care-repair.spec.ts)和[双语交互](../../packages/frontend/tests/rfc701-review.test.tsx)。

上一次人工选择了「重议」或「待补证」时，即使关注的依赖未变，新候选的功能回执全部通过，仍提示复核该决定。「只看变化」能找到换候选后的未决项。保留原判断，负责人依据新候选明确维持后关闭提醒。返回曾经用过的候选也按最近一次判断处理。此提醒不改变 MR 放行条件。见[换候选及重新判断](../../packages/backend/tests/rfc701-acceptance-review.test.ts)。

## 交付复核的操作细节

- 拆分时每一段原文都要指定去向。同一目标可接收多段，重新分配时保留其他手写行。手改后缺少原文可点「追加缺少的片段」，也可另建 MR 检查再分配。移除目标会把对应片段退回待分配。确认前核对检查的时点、方法、预期和对交付的影响。[拆分与回读](../../e2e/helpers/rfc396GraphDevelopment.ts)
- 人工验收先核对场景和候选，再主动选择通过、未通过或证据不足。单填观察不能保存。预期未经确认时不可通过，待补证继续阻塞交付。当前回执和旧候选分开，原件可展开回读。[人工结论与切换候选](../../packages/frontend/tests/rfc396-graph-workspace.test.tsx)
- 「只看变化」说明相对选定依据的新增、移出、方法、预期、来源、架构依赖及回执失效。选择当前依据时从冻结时算起。未解决但持续相同的失败可单独用「只看缺口」查看。缺历史回执时只列可核对的变化。[历史与当前对照](../../packages/backend/tests/rfc701-acceptance-review.test.ts)
- 按同仓设计名称或编号查找原决定并选择修订。新关联可定位原决定、当前依赖与候选代码，对照前后值。旧关联若没有冻结原值会明确提示。路径命中需要人工判断影响。窄屏点选场景后可直接读详情，再返回刚才的检查卡片。[窄屏和判断](../../packages/frontend/tests/rfc701-review.test.tsx)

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

### 保存 MR 观察后的键盘操作

[macOS 的浏览器轨迹](https://github.com/wangbinquan/agent-workflow/actions/runs/49307445903/job/151739892730)显示，保存请求成功后，复核列表先显示「通过」，Case 仍在刷新。提交窗口还拥有焦点，用例已向窗口背后的「查看材料」发送回车，浏览器没有发出读取材料的请求。

[修正后的旅程](../../e2e/rfc396-graph-care-repair.spec.ts)等待提交窗口关闭并核对焦点回到「补充 MR 观察」。再用回车打开「查看材料」，核对原始记录中的 MR 提交哈希。按 Escape 后，焦点回到「查看材料」，所选检查保持不变。本机 Chromium、WebKit 各复验通过，未加固定延时或延长超时。

## 主干验证

三项 RFC 的功能和交互改进均已合入，提交 [`4622353be`](https://github.com/wangbinquan/agent-workflow/commit/4622353bed238e38341d0ee2188f24cbc3cc01c5) 的 [完整 CI（28/28 个适用作业）](https://github.com/wangbinquan/agent-workflow/actions/runs/49318441033) 通过。按验证范围跳过 3 个作业。覆盖八个迁移分片、真实 PostgreSQL、前后端测试和 Linux、Windows、macOS 浏览器。

[0561999c2 的后端第 4 分片](https://github.com/wangbinquan/agent-workflow/actions/runs/49300687051/job/151691985473)发现测试分组缺项。提交 `c011eed6a` 补齐六个登记和两处计数，七个新增测试文件均已各归入一个组。[该次 CI](https://github.com/wangbinquan/agent-workflow/actions/runs/49307445903) 的 macOS 作业前两次未分配到执行机，第三次执行发现 MR 材料的键盘用例过早操作。随后只修改该用例，核对弹窗关闭与焦点恢复，生产代码保持不变。
