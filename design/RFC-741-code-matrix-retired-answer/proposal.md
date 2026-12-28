# RFC-741 能力矩阵接口如实回答“已退役”，四个没有页面的前端文件删除（RFC-732 余项）

- **状态**：Done（2026-12-28）。实现、用例与文档随 `1b910dff5` 进了主干，它也是本 RFC 最后一个改了非文档文件的提交；`d6dadd852` 补记录，两笔一次推送。这次推送的主 CI run 52236676151 绿；`bun scripts/ci/macos-e2e.ts evidence` 对 `1b910dff5` 退出 0，通过的是 `e2e-macos` run 52236676136。
  验证的结果在 [design](./design.md) §6.4 与 §9.2，验收清单逐条的依据在 [plan](./plan.md) §6；还开着、不挡收口的列在 `STATE.md` 本 RFC 那一条的末尾。
  2026-12-25 起草，设计门同日做完，意见已折入（design §9）；§4 里标“否”的几条是会话里没有单独说过的，用户 2026-12-25 答复「按建议落地」，照草案确认。
- **来由**：RFC-732 留下五件要用户决定的产品事项。会话调研后逐件给了建议，用户 2026-12-25 答复「按你建议全部修掉和实现」。与本 RFC 有关的建议是三句：
  1. `GET /api/code/matrix/:repoId` 会把已经不能运行的能力报成“就绪”。保留接口，如实回答“已退役”，去掉六个修复链接。这是能力收缩：不再计算就绪，修复建议恒为空；只影响直接调这个接口的脚本。“仓库属于哪个代码平台”的第二份判断随之消失，只剩一份。
  2. 四个没有页面使用的前端文件删除，用户看不出变化。
  3. 表 `repo_capability_config` 留作只读历史：不加写入，也不删表。其余六个读接口原样不动。
- **更正一处**：上面第 1 句的“只剩一份”，指 RFC-732 列出的两份里只剩一份。设计门另查出，拼合并请求链接的地方还有一处按名字猜平台的写法（§3），本 RFC 不动它。
- **上一份**：[RFC-732](../RFC-732-code-capability-merge/proposal.md) §3 列出这五件事。**总纲**：[RFC-294](../RFC-294-backend-layered-target-architecture/plan.md) plan §5 的“等用户”行与 §9.3。

行号以提交 `5db8247e9` 为准。

## 1. 背景

旧的“代码能力”功能（按仓库给合并请求评审、修流水线等五项能力配模板）已由数字员工取代。执行部分、写入口和页面都已删除，留下几处没人收尾的东西。

**矩阵接口会误导人。** 它按仓库列出每项旧能力的一行，叫“一格”。每格现算一个“就绪”状态：选了模板、有触发器、配了代码平台、代理还在，就答 `ready`
（`packages/backend/src/modules/development-automation/domain/code-history/cellReadiness.ts:43-83`）。它不看这项能力还能不能执行，而执行早已没有了：

- 旧流程的节点一运行就以 `code-round-retired` 失败（`packages/backend/src/modules/task-execution/engine/node/retiredCodeRoundNodeExecutor.ts:11`）。
- 新建能唤醒它的触发器会被拒绝，错误码 `webhook-trigger-kind-retired`（`packages/backend/src/modules/integration/application/webhookTriggers.ts:217-222`）。

所以配置齐全的旧格子今天仍答 `ready`，而它永远不会运行。

**修复建议没有一条有用。** 没就绪的格子会带上“去哪里修”的链接，共六种（`packages/backend/src/modules/development-automation/domain/code-history/repairActions.ts:35-65`）：

| 链接 | 用在几种缺项 | 今天打开会怎样 |
| --- | --- | --- |
| `/settings/code-hosts` | 1 | 没有这个页面 |
| `/code/bindings` | 1 | 没有这个页面 |
| `/code/frameworks` | 1 | 没有这个页面 |
| `/code?tab=templates` | 1 | 一律转到数字员工首页（`packages/frontend/src/routes/code.tsx:36-38`），那里没有模板 |
| `/webhooks` | 2 | 转到事件中心（`packages/frontend/src/routes/webhooks.tsx:38-51`），但所需的触发器已不能新建 |

会话里说的“四个打不开”就是前四行；准确地说，三个没有页面，一个被带到别的页。

**四个前端文件没有页面使用。** 三个画旧能力的流程图，一个显示模板与来源的差异。从前端入口跟踪全部 import 到不了它们，仍在维护的还有它们的样式、两份文案和三个测试。

## 2. 目标

1. 矩阵接口对每一格都答“已退役”，不再出现“就绪”或“补齐就能用”的说法，也不再给修复链接。
2. 每格的原值照旧可查：哪个仓库、哪项能力、开没开、用哪个模板。
3. “仓库属于哪个代码平台”，RFC-732 列出的两份判断只剩一份。
4. 四个没有页面的前端文件连同只为它们存在的样式、文案、测试一起删除。

## 3. 非目标

- **不删矩阵接口。** 它是查每格开关与模板的唯一接口；迁移报告只说哪几格不齐，不给原值（`packages/backend/src/modules/development-automation/application/migrationAnalyzer.ts:487-492`）。
- **不动其余六个读接口**：`/api/code/work-items`、`/api/code/deliveries`、`/api/code/rounds/:roundId/attempts`、`/api/code/capabilities`、`/api/code/capabilities/:capability/graph`、`/api/code/metrics`。
- **不动表 `repo_capability_config`**：不加写入，不删表，不改列，也不改已存的值。没有新的 schema 历史版本。
- 不动能力模板的接口、迁移报告、切换流程与数字员工。
- **不动合并请求链接的拼法。** 它自己猜平台：端点名或仓库主机名里有 `github` 就拼 `/pull/`，其余一律按 GitLab 拼
  （`packages/backend/src/modules/development-automation/infrastructure/missionReadModels.ts:326-343`）。加第三个平台时要改它，记进 RFC-294 plan §9.2（plan §4.3）。
- 不给旧能力重做页面，也不在回答里加“改用什么”的新字段。
- 不顺手删别的没人用的前端文件或文案；发现的记进积压（plan §4.3）。
- 安全相关的任何内容。

## 4. 能观察到的变化

“已告知用户”一列：**是**，表示来由里的三句话已经说到；**否**，表示没有单独说到，请特别留意。

| 编号 | 谁能看到 | 在哪里 | 今天 | 改后 | 已告知用户 |
| --- | --- | --- | --- | --- | --- |
| 1 | 直接调接口的人 | 矩阵接口，开着且配置齐全的格子 | `readiness` 是 `"ready"` | `"retired"` | 是 |
| 2 | 同上 | 开着但缺东西的格子 | `readiness` 是 `"misconfigured"` | `"retired"` | 是 |
| 3 | 同上 | **关着**的格子 | `readiness` 是 `"disabled"` | 也是 `"retired"`；开没开只看 `enabled` | 否 |
| 4 | 同上 | 字段 `issues`（缺哪几样） | 缺项列表，六种代码 | 恒为 `[]`，字段保留 | 否 |
| 5 | 同上 | 字段 `repairActions`（去哪里修） | 与缺项一一对应的链接 | 恒为 `[]`，字段保留 | 是 |
| 6 | 看接口文档的人 | “API 文档”页里这个接口的一句说明 | “Capability matrix for one repository, with readiness and its repairs” | 改为说明只列出存下的格子、能力已退役（原文见 design §2.4） | 否 |
| 7 | 直接调接口的人 | 矩阵接口有行时的查询次数 | 配置齐全时 5 次，最多 7 次 | 1 次 | 否 |
| 8 | 所有用户 | 界面 | 四个前端文件不被任何页面使用 | 文件没有了，界面没有变化 | 是 |
| 9 | 改代码的人 | “仓库属于哪个代码平台” | RFC-732 列出两份规则，结论可能不同 | 两份里只剩 `packages/backend/src/modules/integration/domain/repositoryProviderMatch.ts`；拼合并请求链接时的猜法不变（§3） | 是 |
| 10 | 改代码的人 | 装配函数 `composeCodeHistoryQueries` | 四个参数 | 两个参数 | 否 |
| 11 | 改代码的人 | 两条守卫里“这两族文件至少有几个” | 至少 50 个 | 至少 45 个（今天 55 个，删 7 个后剩 48 个） | 否 |

不变的：地址、所需权限、令牌能否调用、状态码、行的顺序、七个字段的名字与 JSON 类型（`readiness` 仍是字符串，取值变了）；没有配置过的仓库仍是 `200 {"rows":[]}`。

第 3 条的理由：能力已经不能执行，答 `disabled` 会让人以为打开就能用。第 4 条与“不再计算就绪”是同一件事，缺项就是就绪计算的结果；字段留着，是为了让遍历它的脚本不出错。

以上“今天”一列起草时来自读源码与现有测试。集中验证时又把改动前后的代码各编译成程序，用同一份数据调用过：第 1 到 6 条都如表所述，没有配置过的仓库仍答 `200 {"rows":[]}`，第 8 条看过的几页没有变化（design §6.4）。那份数据是造的，不是真实安装的。

## 5. 能力影响清单

受影响的部署：开过旧“代码能力”、库里还留着配置行，**并且**有脚本直接调 `GET /api/code/matrix/:repoId` 的安装。界面、命令行、MCP 工具都不用这个接口。仓库外有没有这样的脚本，无从核实。

| 编号 | 被收缩的能力 | 影响谁 | 替代 | 关闭判据（在提交 `5db8247e9` 上核对；C3～C5 引的文件会被本 RFC 改写或删除） |
| --- | --- | --- | --- | --- |
| C1 | 判断某格“就绪” | 按 `readiness === "ready"` 判断的脚本，改后恒为“否” | 没有。能力已不能执行，“就绪”没有意义 | 执行已删：`packages/backend/src/modules/task-execution/engine/node/retiredCodeRoundNodeExecutor.ts:11` |
| C2 | 区分“开着但没配齐”与“齐全” | 按 `"misconfigured"` 分支的脚本 | 没有。补齐也跑不起来 | 同 C1；另见触发器已不能新建：`packages/backend/src/modules/integration/application/webhookTriggers.ts:217-222` |
| C3 | 从 `readiness` 看出某格关着 | 按 `"disabled"` 判断的脚本 | 看同一行的 `enabled`，值不变 | `enabled` 原样返回：`packages/backend/src/modules/development-automation/application/code-history/codeMatrixQuery.ts:95` |
| C4 | 看缺哪几样：`no-binding`、`no-trigger`、`code-host-unconfigured`、`agent-not-visible`、`framework-missing`、`no-wake-source` | 读 `issues` 的脚本，改后恒为空 | “没选模板”看 `templateId` 是否为空。“模板已删”可拿 `templateId` 去查 `GET /api/capability-templates/:id`，查不到就是已删，或者你无权看它；开着的格子，命令 `agent-workflow migration-report` 也会报 `matrix-conflict:template-missing`（`packages/backend/src/modules/development-automation/application/migrationAnalyzer.ts:495`）。其余没有 | 缺项只由就绪计算产生：`packages/backend/src/modules/development-automation/domain/code-history/cellReadiness.ts:49-82` |
| C5 | 修复建议与链接 | 读 `repairActions` 的脚本，改后恒为空 | 没有。六种里没有一种能修好（§1 的表） | 地址表：`packages/backend/src/modules/development-automation/domain/code-history/repairActions.ts:35-65` |

需要改脚本的情形：只接受 `ready`、`misconfigured`、`disabled` 三个值、遇到别的值就报错的脚本，会遇到新值 `retired`（推断）。

没有收缩的：每格的开关与模板 id；六个读接口；能力模板的新建、修改、复制、看上游差异、合并上游，仍经接口使用（`packages/backend/src/modules/development-automation/inbound/http/capabilityTemplateRoutes.ts:111-246`）。
删除的“模板与来源的差异”组件今天就没有页面使用，不算收缩。

## 6. 用户故事

- 作为写过脚本的管理员：我查一个仓库的旧能力配置，看到的是“已退役”，不会再以为它在工作。
- 作为迁移旧配置的人：我仍能查到每个仓库开过哪几项旧能力、各用哪个模板，照着在数字员工里重新配。
- 作为维护者：我不必再弄清“仓库属于哪个平台”的两份规则为什么结论不同，也不必两份一起维护。
- 作为维护者：我不必再维护这四个没人看得到的文件，以及它们的样式、文案和测试。

## 7. 验收标准

- **AC-1**：条件齐全的旧格子（端点、连接、触发器、模板、代理都在，改动前答 `ready`），改后整行是 `readiness: "retired"`、`issues: []`、`repairActions: []`，SQLite 与 PostgreSQL 相同。
- **AC-2**：开着、关着、没选模板、模板已删的格子，`readiness` 都是 `"retired"`，两个数组都是 `[]`；`repoId`、`capability`、`enabled`、`templateId` 与表里相同。
- **AC-3**：表里存着的旧状态（`ready`、`misconfigured`）不影响回答。
- **AC-4**：接口回答恰好七个字段，按能力名升序，不含别的仓库的行；没有配置过的仓库仍是 `200 {"rows":[]}`；没有登录仍是 401。
- **AC-5**：读矩阵只查一张表、一次查询，格子多少都一样。
- **AC-6**：类型上 `readiness` 只能是 `'retired'`，写回旧值编译不过。
- **AC-7**：就绪判断、修复链接、第二份平台判断及只为它们存在的读取与装配都已删除，生产代码里没有到不了的文件、没人读的导出、没人调的操作（三道上限为 0 的门）。
- **AC-8**：其余六个读接口、能力模板接口、迁移报告的回答不变，查它们回答的既有断言不改，全部通过。一处例外：`rfc349-code-history-composition` 有一条断言查的是装配文件的原文，随参数减少而改（plan §4.1）。
- **AC-9**：表 `repo_capability_config` 的声明、已发布的 schema 历史与升级种子都没有改动；生产代码里没有新的写入。
- **AC-10**：四个前端文件、三个测试、对应样式与两份文案都已删除，有一条用例防止它们回来；画布的样式不变。
- **AC-11**：“API 文档”里这个接口的说明写明能力已退役、`readiness` 一律是 `retired`，不再说会算就绪或给修复建议。
- **AC-12**：仓库读取“仓库不存在答空”这一条仍有用例覆盖（原来的两处断言随旧用例删除，见 design §6.3）。
- **AC-13**：发布说明已写好并存进 `STATE.md` 的本 RFC 段，写明 `retired` 是新值、开没开看 `enabled`（原文见 plan §4.4）。
