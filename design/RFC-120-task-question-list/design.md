# RFC-120 技术设计 — 任务问题清单 / 任务中心

> 读法：先 `proposal.md` 再本文。本文给接口契约、数据流、耦合点、失败模式、测试策略，并把「灵活改派」与「打回」两块最高风险机制讲透。证据 file:line 基于 2026-06-28 HEAD（行号以**符号名为锚**，RFC 并发改动后可能漂移）。

## 1. 现状回源（证据）

### 1.1 反问的单一历史台账 `clarify_rounds`

- `clarify_rounds`（`schema.ts:1127`）每轮一行、`kind ∈ {self,cross}`、`status ∈ {awaiting_human,answered,canceled,abandoned}`；`questions_json` 整批问题 blob、`answers_json` 整批答案 blob、每题只有轮内 `id`（≤64）。**无 per-question 行、无 per-question 状态**。REST 按 `intermediary_node_run_id`（clarify 表单节点的 node_run）定位一轮（`routes/clarify.ts` `getClarifyRoundDetail`）。
- 跨节点 scope（RFC-059）：`question_scopes_json` 是 `Record<questionId,'designer'|'questioner'>`、默认 `designer`（`shared/clarify.ts` `resolveQuestionScope`/`CLARIFY_QUESTION_SCOPE_DEFAULT`）。`scope=designer` 答案喂**设计者 External Feedback + 反问者级联**两方；`scope=questioner` 只喂反问者。反问者**永远**收全量答案（与 scope 无关）。
- RFC-099 协作列：`submitted_by_role`/`answer_attributions_json`/`draft_answers_json`（`schema.ts:1188`）——**只入审计/UI、从不进 prompt**（`buildPromptContext`/`buildClarifyPromptBlock` 不读，rfc099 测试锁）。

### 1.2 承接者两类角色的代码事实（决定改派可行性）

- **阻塞-产出型**：self 提问节点（`createClarifySession` `clarify.ts:128`，答后 `submitClarifyAnswers` `clarify.ts:335` 在 `clarify.ts:472` mint 一条 `cause='clarify-answer'` 的 rerun 续跑提问节点本身产出）；cross 反问者（`crossClarify.ts:952` mint `cause='cross-clarify-questioner-rerun'`）。**它们用提问代替了产出**，必须自我重跑、否则下游阻塞。
- **修订型**：cross 设计者。`triggerDesignerRerun`（`crossClarify.ts:772`）mint `cause='cross-clarify-answer'`、**无 worktree 回滚**（就地修订）、把答案经 `buildExternalFeedbackContext`（`crossClarify.ts:1089`）→ `buildExternalFeedbackBlock`（`shared/clarify.ts:441`）注入设计者 prompt。设计者节点经图边 `to_designer→__external_feedback__`（`shared/schemas/workflow.ts` `CROSS_CLARIFY_OUT_TO_DESIGNER_PORT`/`CROSS_CLARIFY_EXTERNAL_FEEDBACK_PORT`）解析（`findDesignerNodeForCrossClarify` `shared/clarify.ts:655`）。多源批处理：`evaluateDesignerRerunReadiness`（`crossClarify.ts:673`）——所有指向同一设计者的兄弟 cross 节点都 resolve 后才批量重跑设计者、合并各源 designer-scoped 子集。

**→ 改派的本质** = 把 `triggerDesignerRerun` 的「目标节点从 `findDesignerNodeForCrossClarify` 解析值」换成「人选的 `override_target_node_id`」，注入与级联完全复用。**只对修订型成立**（阻塞-产出型换节点=死锁）。

### 1.3 node_run 生命周期与 freshness（派生态的信号源）

- `node_runs`（`schema.ts:591`）：`status ∈ {pending,running,done,failed,canceled,interrupted,skipped,exhausted,awaiting_review,awaiting_human}`（`:612`）；`rerun_cause`（`:781`）记 mint 缘由；产出在 `node_run_outputs`（`schema.ts:792`，`(nodeRunId,portName)`）。
- 生命周期信号：mint pending（`nodeRunMint.ts:115`，`startedAt:null`）→ `mark-running` 置 `startedAt`（`runner.ts:773`）→ 解析信封落 `node_run_outputs`（`runner.ts:1390`）+ `mark-done`（`runner.ts:1483`）/ `mark-failed`。
- freshness 单一收口：`pickFreshestRun(rows,{topLevelOnly,statusIn})`（`freshness.ts:290`，按 ULID 取最大）、`isFresherNodeRun`（`freshness.ts:156`）。**问题条目派生态据此取承接节点的 freshest rerun，无需自建状态列。**

### 1.4 权限与前端接入点

- 答题权边界：`requireTaskMember`（`taskCollab.ts:67`，返回 `owner|user|admin` 角色快照或 403），路由经 `ensureClarifyMember`（`routes/clarify.ts:63`）。本 RFC 复用同一函数。
- 任务详情页 tab：`lib/task-detail-tabs.ts`（`TaskDetailTab` 联合 + `TAB_ORDER` + `availableTabs`）+ `tasks.detail.tsx`（每 pane `hidden` 切换、always-mounted）。`feedback` 页签是「列表面板升页签」的现成范例。clarify 跳转 `<Link to="/clarify/$nodeRunId">`。实时 `useTaskSync`（已在任务页订阅 `/ws/tasks/{taskId}`，收 `clarify.*`/`node.status` 失效 query）。

## 2. 接口契约

### 2.1 数据模型：`task_questions`（migration 0060）

每行 = 一个**承接条目**（问题 × 承接角色）。

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT PK | ULID |
| `task_id` | TEXT notNull | FK tasks（删任务级联） |
| `origin_node_run_id` | TEXT notNull | 来源反问轮的 `intermediary_node_run_id`（定位 `clarify_rounds`）。**条目恒锚定原轮**——打回采就地改答（§3.3），不再开「再答轮」、无 active 轮指针。 |
| `question_id` | TEXT notNull | 轮内问题 id |
| `question_title` | TEXT notNull | 问题标题快照（题面不随打回变，快照安全） |
| `source_kind` | TEXT notNull | `self` \| `cross` |
| `role_kind` | TEXT notNull | `self` \| `questioner` \| `designer`（仅 `designer` 可改派） |
| `iteration` / `loop_iter` | INTEGER notNull | 原轮 iteration / loopIter 快照（派生态按节点+迭代精确框定承接 lineage，**Codex F1**） |
| `default_target_node_id` | TEXT | 图解析的承接节点（设计者/反问者/提问节点；解析不到为 NULL） |
| `override_target_node_id` | TEXT | 改派目标（仅 `designer`；NULL=用 default） |
| `trigger_run_id` | TEXT | 本条目承接执行的**锚点 rerun** node_run id（未答为 NULL；打回时前移到新 re-fire run）。派生态据此 + lineage 框定（§2.2），**非**「freshest≥anchor」裸比较。 |
| `confirmation` | TEXT notNull default `'open'` | `open` \| `confirmed` |
| `confirmed_by` / `confirmed_by_role` / `confirmed_at` | TEXT/TEXT/INTEGER | 确认审计 |
| `last_reassigned_by` / `last_reassigned_at` | TEXT/INTEGER | 改派审计 |
| `reopen_count` | INTEGER notNull default 0 | 打回次数审计 |
| `prior_answer_snapshot_json` | TEXT | 打回就地改答前，原答案的快照（审计；保留「解冻前」历史，**Codex F2**） |
| `created_at` / `updated_at` | INTEGER notNull | |

唯一键 `UNIQUE(origin_node_run_id, question_id, role_kind)` = 条目天然身份。**有效承接节点** = `override_target_node_id ?? default_target_node_id`。**执行三态不落库**（派生）；落库的只有人工覆盖层（confirmation + override + 审计）。**仅新建 `task_questions` 一张表**——打回就地改 `clarify_rounds.answers_json`、不给 `clarify_rounds` 加列（migration 轻量、不动既有反问表结构）。

### 2.2 纯函数（可断言核心，独立单测）

放 `packages/shared/src/task-questions.ts`：

```ts
// 一轮 clarify_round → 该轮应有的条目身份集合（幂等、确定）
type DesiredEntry = { questionId; questionTitle; sourceKind; roleKind; defaultTargetNodeId }
reconcileDesiredEntries(round: {
  kind:'self'|'cross', questions: ClarifyQuestion[],
  scopes: Record<string,'designer'|'questioner'>,        // 未答时空 → 无 designer 条目
  graph: { askingNodeId; questionerNodeId?; designerNodeId? },
}): DesiredEntry[]
//  self  → [{q, roleKind:'self', default:askingNodeId}]
//  cross → 每题 [{q,'questioner',questionerNodeId}] ∪ (scope==='designer' ? [{q,'designer',designerNodeId}] : [])

// 条目当前展示态（纯、无 IO）
type Phase = 'pending'|'processing'|'awaiting_confirm'|'done'|'closed'
deriveQuestionPhase(input: {
  roundStatus:'awaiting_human'|'answered'|'canceled'|'abandoned',
  confirmation:'open'|'confirmed',
  handlerRun: { status: NodeRunStatus; startedAt: number|null; hasOutput: boolean } | null,
}): Phase
//  canceled|abandoned → 'closed'
//  confirmation==='confirmed' → 'done'
//  handlerRun==null || startedAt==null → 'pending'
//  status==='done' && hasOutput → 'awaiting_confirm'
//  else（running/failed/done-without-output 兜底）→ 'processing'   // 失败仍处理中（D3）

// 改派合法性（纯，Codex F5）
canReassign(entry: { roleKind }, targetNodeId, agentNodeIds: Set<string>): boolean
//  roleKind==='designer' && agentNodeIds.has(targetNodeId)
//  agentNodeIds = 工作流里 kind 为 agent（single/multi）的节点 id 集合——
//  **排除** input/output/review/clarify/cross-clarify/git/loop 等非 agent / wrapper 节点
//  （它们无可跑 prompt / 无产出契约，改派过去必 runtime 失败）。
```

`hasOutput` 由调用方按 `node_run_outputs` 行数预言（与 `runner.ts:1346` 的「有输出行=成功产出」同口径）。`agentNodeIds` 由调用方按任务冻结快照的节点 kind 过滤（`NODE_KIND_BEHAVIORS` / `kind==='agent'`）。

### 2.3 服务层 `services/taskQuestions.ts`

- `reconcileTaskQuestionsForRound(db, originNodeRunId, deps)`：读该轮 + scopes + 冻结工作流图解析角色节点 → `reconcileDesiredEntries` → upsert（按唯一键；**已存在的条目只补 default/快照、保留 confirmation/override/审计**——幂等）。在三处被调用（§3）。
- `resolveHandlerRun(entry, runs)`（**精确 lineage，Codex F1——非裸 `id≥anchor`**）：在 `runs` 里筛 `nodeId === 有效承接节点 && iteration === entry.iteration && loopIter === entry.loop_iter`；以 `entry.trigger_run_id` 为下界、以**下一条 clarify-cause rerun**（id> anchor 且 `rerun_cause ∈ {clarify-answer, cross-clarify-answer, cross-clarify-questioner-rerun}`）的 id 为**上界**（默认 +∞）框出本条目的承接 lineage（= 该 trigger run + 其 process-retry/级联子代，**排除**后续不相关反问轮在同节点的新 rerun）；窗内取 freshest（`pickFreshestRun`）。承接节点为多进程（fanout）时取 parent run + 聚合子 run 终态（全子 done→done）。`trigger_run_id` 为 NULL→未派发→null。
- `listTaskQuestions(db, taskId)`：取条目 + 原轮 status + 各有效承接节点 runs，逐条 `resolveHandlerRun`→`deriveQuestionPhase` 组装 DTO（含答复摘要、跳转用 origin nodeRunId、effectiveTargetNodeId、可改派候选 agent 节点列表、失效节点标注）。条目数 = Σ(轮问题数×角色) 有限，读时计算无虑。
- `confirmTaskQuestion(db, entryId, actor)`：CAS `confirmation open→confirmed`（仅当派生态 `awaiting_confirm`）；写 confirmed_by/role/at；纯收尾。
- `reassignTaskQuestion(db, entryId, targetNodeId, actor)`：`canReassign(entry, targetNodeId, agentNodeIds)` 守卫（agentNodeIds 取任务冻结快照 agent 节点）→写 `override_target_node_id`+审计。**仅改下次/本次承接目标**，不立即重跑（重跑在回答/打回时发生）。
- `reopenTaskQuestion(db, entryId, {editedAnswer, newOverrideTargetNodeId?}, actor)`（打回，**就地改答轻量版，Codex F2**）：见 §3.3。

### 2.4 改派注入：以**条目**为单位渲染反馈与消费（Codex F3）

`triggerDesignerRerun`（`crossClarify.ts:772`）/ `buildExternalFeedbackContext`（`:1089`）今天**以 session(轮) 为单位**——硬解析图设计者、把该 session 的全部 designer-scoped 子集聚合渲染、按 session 打消费/触发戳。**per-question 改派必须把这套下沉到「条目」粒度**，否则一题改派会污染同轮另一题（F3 的核心风险：session 级消费戳误抑、session 级 prompt builder 把 Q2 漏进 Q1 的 override run）。契约：

- **目标解析（per 条目）**：`effectiveTargetNodeId = entry.override ?? findDesignerNodeForCrossClarify(...)`。
- **反馈渲染（per 条目，不再 per session）**：override 命中的条目，其承接节点只收到**该条目对应问题**的 External Feedback 块（`buildExternalFeedbackBlock` 输入收窄到 `{thisQuestion, thisAnswer}`，**不**含同轮其他题）；默认设计者批次的 `buildExternalFeedbackContext` **排除所有已改派题**（按 `task_questions.override IS NOT NULL` 过滤后再聚合），保证 Q2 不漏进 Q1 的 override run、也不在默认批次里重复。
- **批处理就绪（per 条目剔除）**：默认设计者批次 `evaluateDesignerRerunReadiness` / `countDesignerScopedAcrossSources` 把**已改派题**从 designer-scoped 计数里剔除；override 题**单独 mint** 一条 rerun（`cause='cross-clarify-answer'`、`runtime` 冻结同设计者路径）、不参与就绪等待。
- **消费/触发戳（per 条目，不再 per session）**：`trigger_run_id` stamp 到**具体条目**（不是 session 级 `consumed_by_*`）；override 题的单独 rerun 只 stamp 它自己的条目；默认批次的设计者 rerun stamp 它聚合的那批默认条目。session 级 `consumed_by_consumer_run_id`/aging 仍服务既有反问 prompt 续跑（不被本 RFC 改写），但**条目派生态只读 `task_questions.trigger_run_id` + node_run**，与 session 消费戳解耦——避免一题改派的消费误伤另一题。
- **反问者条目零改动**：永远自我续跑，不受任何改派影响（改派只对 designer 角色）。

> 落地顺序硬约束：**先**把 designer 反馈/批处理改成读 `task_questions`（条目过滤），**再**接 override——否则 override 与 session 聚合并存期窗口会 cross-contaminate（测试须含「Q1 改派 + Q2 默认」同轮正反例）。

### 2.5 路由 `routes/taskQuestions.ts`（或并入 `routes/tasks.ts`）

全部经 `requireTaskMember` + 任务可见性中间件：

- `GET /api/tasks/:id/questions` → `listTaskQuestions`（支持 `?phase=` 过滤，服务端派生后过滤）。
- `POST /api/tasks/:id/questions/:entryId/confirm` → `confirmTaskQuestion`（非 `awaiting_confirm`→409）。
- `POST /api/tasks/:id/questions/:entryId/reassign` `{targetNodeId}` → `reassignTaskQuestion`（非 designer / 非工作流节点→422）。
- `POST /api/tasks/:id/questions/:entryId/reopen` → `reopenTaskQuestion`，返回 `{ reanswerNodeRunId }` 供前端跳 `/clarify/$id`（非 `awaiting_confirm`→409）。

## 3. 数据流

### 3.1 新反问 → 收录

`createClarifySession`/`createCrossClarifySession`（`clarify.ts:128`/`crossClarify.ts:185`）成功后 → `reconcileTaskQuestionsForRound`。此刻 cross 无 scopes → 仅出 questioner 条目（+ self 出 self 条目），均 `trigger_run_id=NULL` → 派生 `待处理`。

### 3.2 回答 → 派生推进 + 补 designer 条目

`submitClarifyAnswers`/`submitCrossClarifyAnswers`（`clarify.ts:335`/`crossClarify.ts:362`）在 mint 承接 rerun 后：① 把 rerun id stamp 进对应条目 `trigger_run_id`（self→提问节点 rerun；questioner→反问者 rerun）；② cross 按提交 scopes 重 `reconcile` 补出 designer 条目（默认承接=图设计者，`trigger_run_id` 待 `triggerDesignerRerun` 实际 mint 时回填——批处理可能延后到兄弟源齐备）。承接 rerun `running`→派生 `处理中`；`done`+输出→`已处理待确认`。**派生纯读 node_run，无需在调度热路径插钩子**（仅 mint 点 stamp `trigger_run_id` 一次）。

### 3.3 打回（reopen，就地改答轻量版，决策 D5 / Codex F2）

放弃「append-only 再答轮」（其 submit 路由 / 与 legacy session 表 dual-write / 单条目定位的契约都未定、风险高）。改为**就地改答 + 只 re-fire 本条目承接**——一个端点原子完成，**不开新 clarify 轮、不动 legacy session 表的 submit 路径**：

`已处理待确认` → `POST .../reopen {editedAnswer, newOverrideTargetNodeId?}`（同事务）：
1. 校验条目派生态 `awaiting_confirm`（否则 409）；`canReassign` 校验 newOverrideTarget（仅 designer）。
2. 把原答案存入 `prior_answer_snapshot_json`（审计「解冻前」），再就地改写 `clarify_rounds.answers_json[questionId]` = `editedAnswer`（重新 seal 这一题、`sealAnswersServerSide` 同口径防注入）；**只改这一题、不 re-park 整轮、不扰兄弟条目**（轮仍 `answered`）。
3. designer 条目可同时写 `override_target_node_id = newOverrideTarget`。
4. **只 re-fire 本条目有效承接节点**：mint 一条 fresh rerun（self→提问节点 / designer→effectiveTarget；`cause` 同各自原 cause），把「问题 + editedAnswer」按 §2.4 的**条目级**反馈注入；**绝不重跑兄弟反问者**（它早已续跑、不在打回范围）。
5. 条目 `confirmation→open`、`trigger_run_id→新 re-fire run`、`reopen_count++`。

CAS：以 `confirmation` + `trigger_run_id` 做乐观锁，保证并发打回恰一胜、re-fire 不重复 mint。派生态自然流转：re-fire run pending→`待处理`、running→`处理中`、done→`已处理待确认`。**UI 不跳 `/clarify`**——问题清单内弹 `Dialog` + 复用 `QuestionForm`（初值=当前答案）就地改，提交即 `POST reopen`。

> 取舍：就地改 `answers_json` 会让该题历史答案前移到编辑值（兄弟反问者早已消费旧值、不回放）——这是「解冻原答案再改」的字面落地；原值留 `prior_answer_snapshot_json` 可审计。比起「再答轮」省掉一整套轮/session 路由，且天然「只影响本条目」。

## 4. 数据模型变更

- migration `0060_rfc120_task_questions.sql`：`CREATE TABLE task_questions(...)`（多语句须 `--> statement-breakpoint`，CREATE TABLE 单起一行——见 [reference_migration_statement_breakpoint]）+ 索引 `(task_id)`、`UNIQUE(origin_node_run_id,question_id,role_kind)`。
- **回填**（Codex F4——**从既有消费戳解析、不靠 cause+节点+iteration 猜**）：遍历全部 `clarify_rounds` 调 `reconcileTaskQuestionsForRound` 建条目；`trigger_run_id` 优先取**既有持久消费戳**——questioner 条目读 `consumed_by_questioner_run_id`、self 条目读 `consumed_by_consumer_run_id`、designer 条目读 `designer_run_triggered_at` 对应的设计者 rerun（`cross_clarify_sessions`/`clarify_rounds` 上的 RFC-070 aging 戳是「哪个 run 消费了这一轮」的权威链）。**戳缺失 / 不可唯一证明**（如多源设计者批处理无法定位单题、老库无戳）→ `trigger_run_id` 留 NULL、派生**保守态**（轮 answered 但无可证承接 → `处理中`「执行态未知」而非乐观判 `已处理待确认`；轮 canceled/abandoned → `已关闭`）。回填幂等（唯一键），可重跑。fixtures 须覆盖：同节点多次 self 轮、多源设计者批、failed/pending 承接、canceled/abandoned 关闭行、戳缺失的歧义行。
- `schema.ts` 加 `taskQuestions` 表定义；`_journal.json` +1；`upgrade-rolling.test.ts` journal 断言 +1；binary smoke 验 0060 嵌入、无模块环（见 [reference_binary_build_module_cycle]）。
- **无新增 shared 导出环**：纯函数置 `packages/shared/src/task-questions.ts`，被 backend service + frontend 复用。

## 5. 与现有模块的耦合点

- `services/clarify.ts` / `services/crossClarify.ts`：create/submit 后加 reconcile + `trigger_run_id` stamp（加性、不改既有反问语义）；`triggerDesignerRerun`/`buildExternalFeedbackContext` 接受 override 目标（向后兼容，override 空 = 原行为字节不变，黄金回归锁）。
- `services/scheduler.ts`：**不碰**。派生态纯读 node_run，调度热路径零侵入。
- RFC-099 ACL：复用 `requireTaskMember`/任务可见性；新审计字段（confirmed_by/reassigned_by）同受 prompt-isolation 约束。
- RFC-108 lifecycle / RFC-109 sync：task 状态机不动；工作流 sync 改图后，条目的 `default_target_node_id`/override 可能指向已删节点——`listTaskQuestions` 对失效节点降级显示（标注「节点已不在当前工作流」），改派/打回时校验目标节点仍存在（否则 422/409）。
- 前端 `lib/task-detail-tabs.ts` + `tasks.detail.tsx` + i18n（zh-CN 类型字面 + 值、en-US 值，parity 测试锁）。

## 6. 失败模式

- **图解析不到承接节点**（边缺失/工作流畸形）：`default_target_node_id=NULL` → 条目仍收录、派生 `待处理`、改派/打回前端提示「无默认承接节点，请改派」（仅 designer 可救；阻塞-产出型无解则标错误态）。
- **改派目标非 agent / 被 RFC-109 sync 删除**（F5）：`canReassign` 的 `agentNodeIds` 取**任务当前冻结快照里 kind=agent 的节点**；指向 io/review/clarify/wrapper 或已删节点均命中失败→422。
- **派生 lineage 越界**（F1）：`resolveHandlerRun` 以「下一条 clarify-cause rerun」为上界框窗，**后续不相关反问轮在同节点的新 rerun 不会把本条目从 `awaiting_confirm` 误拉回 `处理中`**；fanout 承接取 parent + 子聚合，shard 子 run 不被 topLevel 过滤误删——测试含「同节点后续新轮」「fanout 承接」两类反例。
- **打回就地改答并发**：以 `confirmation`+`trigger_run_id` 乐观锁，原轮恒 `answered`、只改 `answers_json` 单题，并发打回恰一胜、re-fire 不重复 mint；兄弟反问者条目零扰动。
- **多源 designer 批处理 vs 改派**（F3）：反馈渲染 / 就绪 / 消费戳全下沉到**条目**粒度——override 题单独 mint 且只收自身问题反馈、默认批次按 `override IS NOT NULL` 剔除已改派题；同轮「Q1 改派 + Q2 默认」不交叉污染——测试正反例锁。**落地先改 session→条目过滤、再接 override**。
- **承接 rerun 失败**：派生 `处理中`（D3），不阻塞清单；UI 可在「处理中」内显失败子标记（红点 + 错误摘要），但不单立态、不自动打回。
- **条目与轮的 race**：reconcile 幂等（唯一键 upsert）；create 与首次 submit 间隔内 list 调用只见 questioner/self 条目，designer 条目答后才现——符合预期（未定 scope 前 designer 承接未知）。
- **task 删除**：FK 级联删 `task_questions`。

## 7. 测试策略（先红后绿）

**纯函数（shared，首选断言面）**
- `task-questions-reconcile.test.ts`：self→1 self 条目；cross 无 scope→仅 questioner；cross designer-scope→questioner+designer；幂等（重跑不增不改、保 override/confirmation）；scope 改变（designer→questioner）下 reconcile 收敛。
- `task-questions-phase.test.ts`：`deriveQuestionPhase` 全分支——canceled/abandoned→closed、confirmed→done、null/pending(startedAt null)→pending、running→processing、**failed→processing**（D3 回归锁）、done+output→awaiting_confirm、done 无 output→processing 兜底。
- `task-questions-reassign.test.ts`：`canReassign` 仅 designer + 工作流节点。

**服务（backend）**
- `rfc120-collect.test.ts`：create/submit 后条目收录、`trigger_run_id` stamp、designer 条目按 scope 补出。
- `rfc120-reassign-rerun.test.ts`：改派 designer→override 节点重跑、注入「问题+答案」、级联下游；绕过批处理；未改派题批处理仍成立（正反例）；阻塞-产出型改派 422。
- `rfc120-confirm-reopen.test.ts`：confirm 仅 awaiting_confirm、并发 CAS；reopen 开再答轮、active 前移、只重激本条目不扰兄弟、再答提交重跑。
- `rfc120-backfill.test.ts`：存量轮回填条目、状态按真实执行态派生、幂等可重跑。
- `rfc120-prompt-isolation.test.ts`（**双层锁，仿 rfc099**）：承接 rerun `promptText` 永不含 confirmed_by/reassigned_by/角色快照；源码层断言 prompt 构造不读这些字段。
- `rfc120-route-acl.test.ts`：非成员/不可见任务 404/403；confirm/reassign/reopen 非法态错误码。

**前端（vitest）**
- 页签显隐 + 表格渲染（`findByRole`）、状态 `StatusChip`、改派 `Select`（仅 designer 行可选）、确认 `ConfirmButton`、打回跳转 mutation；源码层断言无原生 modal/原生 select chrome；i18n parity。
- e2e（Playwright）：launch 带 cross-clarify 的工作流 → 回答 → 清单见条目 → 改派 designer 条目到另一节点 → 该节点重跑 → 确认关闭。

## 8. 已知限制（v1）

- 改派仅修订型（设计者域）；self / 反问者**永不可改派**（结构死锁）——按设计而非缺陷。
- 改派目标限**本任务工作流已有节点**；不支持图外任意 agent / 临时执行原语（用户明确）。
- 打回采 append-only 再答轮，原答案保留为初值；非「物理改写原行」（保审计；与「解冻」语义观感一致）。
- 派生态 best-effort 依赖 node_run 真实性；承接 rerun 被 GC / 跨任务异常时降级显示。
- 不做改派目标胜任度校验 / 推荐；由人判断。
- 失败的承接 rerun 留「处理中」，无自动打回 / 自动重派（沿用既有重试机制）。

## 9. 反问澄清记录（2026-06-28，落码前 4 轮）

- **轮1**：收录=全量自动（叠加层概念，后撤）；失败=保持处理中（4 态不增）；确认=纯关闭+可打回；历史=按真实执行态派生。
- **轮2**：撤销「重点/优先级标记」（用户「我什么时候要求标记重点了」——原话「标记进清单」指**收录**本身，既已全量自动则**无标记动作**）；打回=解冻原答案再改。
- **轮3（核心反转）**：用户澄清「任务中心目标=让问题的最终修改方灵活化」——① 取代式（非叠加）；② 限本工作流用到的 agent；③ 被选中节点触发重跑、和反问流程一致。
- **轮4**：仅**修订型**可取代（阻塞-产出型取代会死锁，照常自我继续）；被指定节点重跑=注入问题+答案、照常级联下游。

## 10. Codex 设计 gate fold（2026-06-28，落码前）

Codex adversarial 设计 gate（聚焦本三件套、显式忽略并发 RFC-119 工作树代码）= **needs-attention，6 findings（4 high + 2 medium）全采纳**：

- **F1 [high] 派生 lineage 不精确**（design.md:95-97 原文）：`freshest≥anchor` 会被同节点后续不相关 rerun 拉走、被 fanout 子 run 的 topLevel 过滤误删 → 错误生命周期态、误阻确认/打回。**Fold**：`resolveHandlerRun` 改为精确 lineage——按 `节点+iteration+loopIter`、以「下一条 clarify-cause rerun」为上界框窗、fanout 取 parent+子聚合（§2.2/§2.3/§6）；条目加 `iteration`/`loop_iter` 列（§2.1）。
- **F2 [high] 打回再答轮链路未定义**（design.md:130-134）：`reopen_of_entry_id` 落库位置 / submit 路由 / legacy dual-write / 单条目定位 / CAS 均缺。**Fold**：**放弃再答轮**，改「就地改答 + 只 re-fire 本条目承接」单端点（§3.3）；删 `active_node_run_id`、加 `prior_answer_snapshot_json`（§2.1）；不动 legacy session submit。
- **F3 [high] 改派与轮级批处理/消费不兼容**（design.md:104-108）：session 级消费戳/prompt builder 会让同轮「Q1 改派 + Q2 默认」互相抑制 / 泄漏。**Fold**：反馈渲染 / 就绪 / 消费戳 / trigger 全下沉**条目**粒度；override 题单独 mint 且只收自身问题反馈、默认批次按 `override IS NOT NULL` 剔除；**先改 session→条目过滤再接 override**（§2.4）。
- **F4 [high] 历史回填 trigger_run_id 不可证**（design.md:140-142）：cause+节点+iteration 猜测会把老条目指向新 run。**Fold**：改从既有消费戳（`consumed_by_questioner_run_id`/`consumed_by_consumer_run_id`/`designer_run_triggered_at`）解析；不可唯一证明 → NULL + 保守态；补 5 类 fixtures（§4）。
- **F5 [medium] 改派守卫接受非 agent 节点**（design.md:86-89）：io/review/clarify/wrapper 无 prompt/产出契约。**Fold**：`canReassign` 收窄到 `kind=agent` 节点集合（§2.2/§6）。
- **F6 [medium] plan 缺 RFC-119 协调栅栏**（plan.md:44-55）：并发 RFC-119 改 `shared/clarify.ts`（`CROSS_CLARIFY_*` 改名 + `composePriorOutputBlock`）、与 RFC-120 PR-B 要扩展的 `triggerDesignerRerun`/`buildExternalFeedbackContext` 同面。**Fold**：plan.md 风险段加显式栅栏——PR-A（新文件+schema，零 cross-clarify 改动）独立先行；**PR-B 在 RFC-119 合并后 rebase / 按落码当时真实符号名编码**，prompt-isolation 源码 grep 对齐改名后路径。

> 第二轮 Codex 复核留实现期（实现 gate，§见 plan 验收清单）。本轮的「native code review」误命中并发 RFC-119 代码（非本 RFC）已忽略、不代修。

## 11. 任务中心 v2 — 看板 / 任务状态联动 / 两并存处理面（2026-06-28 设计讨论收敛）

> 本节是落码前与用户多轮设计讨论的收敛结论，**升级**了 §1–§8 把问题清单当「纯观察层」的早期设定：问题清单从被动台账升级为**主动的问题处理面（看板）**、并与任务生命周期联动。冲突处**以本节为准**。

### 11.1 为什么需要 gate（不再是纯观察）

「灵活指定修改方」要真能用，就必须有个**停顿窗口**让人在 handler 自动跑掉之前介入选择——否则图默认 handler 一被答题触发就抢跑、改派来不及。所以"还没决定/还没下发"的问题必须**把任务 hold 住**。又因为提问节点（self 提问节点 / cross 反问者）是「阻塞-产出型」（用提问代替了产出、下游在等它），只要它的问题没下发，任务**本就过不去**——这是真实的「等人」。

### 11.2 任务状态联动（gate，决策 D10）

- **复用 `awaiting_human`、不新开状态**：反问页 / 公共收件箱 / 问题看板都是同一个 `awaiting_human` 的不同 UI（用户洞察："状态只有一个，UI 可以有多张"）。新开状态要牵动 RFC-097 转移表 / RFC-108 恢复 / `TaskStatusChip` / i18n 一整圈，性价比低。
- **gate 条件**：只要还有问题处于 `待指派` 或 `待下发`（=**未下发**），任务停 `awaiting_human`。
- **放行点 = 下发（model A）**：「下发 = mint handler rerun」。反问页提交 / 看板批量下发都是下发动作，把问题推进 `处理中`、任务转 `running`。
- **确认非 gate（D5 保留）**：`已处理待确认 → 完成` 仍是事后台账、不二次挡下游；结果不满意走打回重跑。
- 结构边角：cross 反问者续跑只要答案、答完即可推进它那条 branch；真正被挂起的是设计者/修改方那条。任务可能"反问者已推进、设计者还 hold"的混合态，对外仍统一显示 `awaiting_human`。

### 11.3 问题看板（v1-A，决策 D11）

- **列**：`待指派 → 待下发 → 处理中 → 已处理待确认 → 完成`（+ `已关闭`）。multica 式问题流转看板是北极星。
- **卡片正面**：标 **来源节点**（谁提的）+ **目标处理节点**（谁来修）。
- **交互**：`待指派`（handler 未定/待答）→ 卡片详情答题 + 指定处理节点 → **拖到 `待下发`**（暂存·已批准未下发）→ 攒一批点 **批量提交执行** → 一起下发、转 `处理中`。
- **v1-A 边界**：看板雏形 + **复用现有 `QuestionForm`**（嵌卡片详情 Dialog）；全局跨任务看板 / 退役 `/clarify` / 拖拽流转留 **Phase 2**。

### 11.4 两并存处理面（决策 D11）

反问页与问题看板是**两个对等版本的处理面、同一套后端状态**：
- **反问页（`/clarify`，复用不重写）**：答题 → 确认 → 提交 → 该节点这批问题（默认 handler）**立即下发**。快路径、行为不变。
- **看板（新）**：跨任务看全部问题；**指定 agent（改派）+ 答题 → 拖 `待下发` → 批量下发**。控制路径。
- 两面动同一批 `task_questions`/`clarify_rounds`、最终都走同一个「下发」。**反问页现有自动下发不改**（避开 RFC-119 后端），看板只**新增**「答而不立即下发 + 暂存 + 批量下发 + 改派」路径——**加性、低风险**。

### 11.5 handler 单一事实源 + 两面对等选择器（决策 D12）

- **唯一事实源 = `task_questions.override_target_node_id`**；**有效 handler = `override ?? 默认（线上连着的图 agent）`**。
- **两面对等**：反问页**每个问题也挂一个和看板同款的处理 agent 选择器**（不是只读回显）；两边都只对**可改派的 designer/修订型**问题开放选择、对 self/反问者固定只读（与 F5 一致）。
- 实现：抽一个**共享 handler 选择器组件**，反问页（`clarify.detail.tsx`，纯前端）+ 看板卡都用它、都调 RFC-120 `reassign` 端点 → 写同一 `override`。**不动 clarify 后端**。改派后两面都显示最新 handler。

### 11.6 数据模型 / 状态机 delta（对已提交 PR-A 的小扩展）

- `task_questions` 加 **`待下发` 暂存**字段：`staged_at INTEGER` + `staged_by TEXT`（谁批准进待下发）。
- `TaskQuestionPhase` 枚举 **+1**：`'staged'`（待下发，已批准·未下发），夹在 `pending` 与 `processing` 之间。`deriveQuestionPhase` 增分支：`confirmation≠confirmed && handlerRun==null && staged_at!=null → 'staged'`（已批准但 trigger 还没 mint）。
- **新迁移 `0061`**（**不动已提交的 0060**，避免 shared `.git` amend 风险）。
- gate 判定：`待下发` = phase ∈ {`pending`, `staged`} 且 round 未取消（即"未下发"集合）。

### 11.7 实现影响（PR 调整）

- **PR-B（仍待 RFC-119 真正稳定落库）**：在「下发」backend 路径上加 ① `answer-without-immediate-dispatch`（看板路径）② `stage`（拖待下发）③ `batch-dispatch`（批量 mint handler rerun）④ task `awaiting_human` gate 联动（未下发即 hold、批量下发即放行）⑤ `reassign → override`。**反问页现有 submit-自动下发不变**（加性）。
- **PR-C**：问题看板（替代 §AC-14 的 table）+ **共享 handler 选择器**（反问页 + 看板卡）+ 反问页 handler 回显/可改 + 批量下发交互。
- **Phase 2（非 v1）**：全局跨任务看板（统一收件箱）、彻底退役 `/clarify`、multica 式拖拽流转。

> **实现状态（2026-06-28）**：
> - ✅ **已落地 + 全绿 + 已提交**（10 commit，本地领先 origin/main）：数据层（migration 0060/0061 + `task_questions` 表）+ shared 纯 oracle（reconcile/derive/canReassign/resolveHandlerRun，33 测）+ 读侧 service（lazy reconcile + 派生 + list，**全 read-time 派生、零碰 clarify/crossClarify**）+ 写侧（confirm/reassign/stage）+ 路由（`/api/tasks/:id/questions{,/confirm,/reassign,/stage}` + ACL）+ 前端看板页签（`TaskQuestionList`，列=phase、卡片标来源+目标、confirm/stage/reassign 接端点）+ i18n + api-contract 注册。backend 全量 4248 pass。
> - ✅ **D12 + D13 已落（15 commit）**：反问页 per-question handler 回显 + 选择器（`ClarifyQuestionHandler`，写同一 `override` 事实源、自包含·数据缺失即 null·不破 flaky clarify 页〔cross-clarify-scope-control 复跑 3/3 绿〕）+ 看板**来源节点过滤**（每来源节点一枚 chip 显待处理计数、点击收敛看板到该节点——交付 D13「节点级计数 + 点击查看该节点列表」功能于看板面）。各带组件测试。
> - 🔜 **唯一无冲突遗留（纯视觉占位）**：把 D13 的计数从看板 chip **搬到画布节点本体**（需 xyflow 自定义节点 CanvasNodeData 透传），功能已在看板交付、仅差画布位置。
> - ⛔ **RFC-119 门控（待其代码真正落库后做）**：派发执行半——批量下发 mint 承接 rerun、override 注入（推广 External Feedback 到任意节点）、`awaiting_human` gate（答非即时下发）、打回 re-fire。这些必须改 `crossClarify.ts`/`scheduler.ts`（当前被并发 RFC-119 未提交 WIP 占用，`d843036` 孤立）。**v1 现状**：reassign/stage 记录意图（override/staged 落库），执行仍走既有反问自动下发；override 暂"记录不执行"，待门控解除接入。

### 11.8 节点级待处理徽标（决策 D13）

- 任务详情画布（`TaskStatusCanvas`/`WorkflowCanvas` readOnly）上每个节点标一个**待处理问题数徽标**——计数 = 以该节点为**来源节点**、且**需人处理**的问题（phase ∈ `待指派`/`待下发`/`已处理待确认`；具体集合可在实现时收口）。
- **点徽标数字 → 打开问题看板/列表，过滤条件 = 该来源节点**（复用同一看板界面，仅给筛选加一个 **source-node 维度**，可与 phase 过滤叠加）。
- 数据来自 `GET /api/tasks/:id/questions`（按 source node 分组计数；列表/看板支持 `?sourceNodeId=` 过滤）；画布徽标复用既有节点渲染 + 角标，点击 `navigate` 到看板 tab 并预置 source-node 过滤。**纯前端 + 复用**，归 **PR-C**。

## 12. Codex 实现 gate fold（2026-06-28，落码后）

实现核心后经 Codex adversarial 实现 gate（聚焦本 RFC committed diff、忽略并发 RFC-119 工作树代码）= **needs-attention，4 findings（3 high + 1 medium）全采纳并修复（commit `78bb888`）**：

- **F1 [high] in-flight 条目绑到「freshest later rerun」而非自己的下发**：消费戳为 NULL 时旧实现按 cause+节点+iteration 取 freshest，多轮同节点会把老条目绑到**后一轮**的 rerun。**Fold**：`resolveTriggerForEntry` 只认 RFC-070 消费戳 id（不猜）；答而无戳=in-flight → `deriveQuestionPhase` 新增 `dispatchedInFlight` 分支判「处理中」（不绑具体 run）。
- **F2 [high] fanout 子 run 被 top-level 过滤丢掉**：承接 rerun 可能是 `parentNodeRunId` 非空的子行（含产出），旧 `resolveHandlerRun` 只留 top-level → 返回 null → 误判 pending。**Fold**：service 改按**消费戳 id 直取**承接 run（含子行），不再走 `resolveHandlerRun` 的 top-level 窗口（该纯函数保留为「未来 stamped-dispatch」oracle）。
- **F3 [high] reassign 可改派已下发/终态条目、破坏 lineage**：旧 reassign 只校验 role/节点、不看 phase。**Fold**：`reassignTaskQuestion` 拒 `done`/`closed` 终态（`task-question-terminal` 409）；前端终态卡隐藏改派 `Select`。
- **F4 [medium] 看板不随 node/clarify 事件刷新**：`['task-questions']` 未接 `useTaskSync`。**Fold**：`node.status` + `clarify.created/answered` 失效 `['task-questions', taskId]`，看板实时刷新。

回归：+3 backend（in-flight 不绑后轮 / fanout 子 run 承接 / reassign 拒终态）+ 2 phase 测；30 测全绿、typecheck×3/eslint/format 净。

## 13. PR-B 派发执行半 — RFC-119 落库后实现计划（2026-06-28）

RFC-119 已落库（HEAD `880dc4a`，代码 `4656fba` 单进程 + `f249855` 多进程聚合；`crossClarify.ts`/`scheduler.ts`/`runner.ts`/`shared/clarify.ts` 均干净）。F6 fence 条件满足，PR-B 解锁。

**已确认的流与键（前置调研，file:line）**：
- 双写两表同一 run id：`createCrossClarifySession` 把 `crossClarifyNodeRunId` 同时写入 `cross_clarify_sessions.crossClarifyNodeRunId`（dispatch 读）**和** `clarify_rounds.intermediaryNodeRunId`（reconcile 读）。⟹ **`task_questions.originNodeRunId === cross_clarify_sessions.crossClarifyNodeRunId`**，override 读可由 session 直接定位 task_questions。
- 派发链：`submitCrossClarifyAnswers`（crossClarify.ts:584 触发 `triggerDesignerRerun(designerNodeId=row.targetDesignerNodeId)`）→ 调度期 `buildExternalFeedbackContext(designerNodeId=node.id)`（:1089，按**图** `findCrossClarifyNodesPointingToDesigner` 找 sibling）→ done 时 `markClarifyRoundsConsumedBy`（clarifyRounds.ts:146，按 `targetDesignerNodeId==run.nodeId` 盖消费戳）。
- 消费戳 + 调度 dispatch 已是 **node-id 灵活**（盖谁/派谁都按实际 node.id）；唯两处**图查找**把承接钉死在图设计者。

**T7 改点（4 处，全部「golden-lock」结构——无 override 即逐字同原行为，保护现有 4248 测）**：
1. **override 读** helper（crossClarify.ts）：`resolveDesignerOverrides(db, crossClarifyNodeRunId)` → `Map<questionId, overrideNodeId>`（查 `task_questions` `roleKind='designer'` 且 `overrideTargetNodeId!=null`）。给 `DesignerRerunReadinessSource` 加 `crossClarifyNodeRunId` 字段（readiness 构造 source 时从 session 行带出）。
2. **submit 分组重跑**（crossClarify.ts:584）：用 `partitionDesignerQuestionsByTarget`（已落 oracle）把本批 designer 域问题按有效承接分组 → **逐有效目标** `triggerDesignerRerun`。默认目标（=图设计者、无 override）= 原单次调用。`readiness` **不动**（它定 sibling 是否齐、给 sources；override 只改「派给谁重跑」不改 source 集）。
3. **`buildExternalFeedbackContext` override 感知**（crossClarify.ts:1089）：候选 session = `targetDesignerNodeId==dispatchedNode`（原图路径）∪「有 designer 域问题 override 到 dispatchedNode 的 session」（新 DB 查 task_questions）；每个 session 内**只纳入有效承接==dispatchedNode 的问题**（被 override 走的从图设计者反馈里剔除）。无 override → 候选集 == 原图路径、逐字一致。
4. **消费戳 override 感知**（clarifyRounds.ts:146）：`markClarifyRoundsConsumedBy` 的 `targetDesignerNodeId==run.nodeId` 过滤补上「OR 该 session 有 designer 域问题 override 到 run.nodeId」，让 override 节点重跑 done 也能盖戳老化 session。

**测试（design §测试策略 + plan T7）**：`rfc120-reassign-rerun.test.ts` —— ① override 空 = 原行为黄金锁；② 同轮 Q1 改派 X + Q2 默认 Y → 两 rerun 不交叉污染（X 反馈无 Q2）；③ override 重跑 + 注入 + 级联下游；④ 未改派题批处理仍成立。**纪律**：每改一处跑全 cross-clarify 套（数百测）当护栏，红即回退该步。

**纯核心已交付**：`partitionDesignerQuestionsByTarget` + `isOverrideTarget`（commit 已上，8 测）。**T8（打回 reopen）/ T9（批量下发 + `awaiting_human` gate）在 T7 之后**，按 §11.7 / plan PR-B。

### 13.1 修正 — at-submit T7 经 Codex 实现 gate 判定**架构错位、已 revert**（2026-06-28）

§13 上面的「submit 分组重跑」做法（commit `ff5e1c8`，已 `git reset --hard` 回退、reflog 可取）经 Codex adversarial 实现 gate = **needs-attention，3 high，no-ship**：

- **F1（根因·致命）**：designer `task_questions` 条目**只在轮 `answered` 后由 reconcile 生成**（`reconcileDesiredEntries` 仅 `roundAnswered=true` 出 designer 条目），`reassign` 只改**既有**条目。⟹ **submit（=答的那一刻）时根本不存在 override 行**，at-submit 分组恒读到空 → 永远只 mint 图设计者。override 本质是**答后**的人工决策，at-submit 路径**结构上无法**承载它。更糟：若答后 reassign，graph run 已 mint、`buildExternalFeedbackContext` 后续按新 override 把该题从图设计者批次剔除、却**无 override run** → 该题被丢。
- **F2**：CP4 session 级消费戳——同会话 Q1→X + Q2→图设计者，谁先 done 就把**整会话**盖 consumed，饿死另一目标；且 `listTaskQuestions` 把这唯一戳当**所有** designer 条目的权威承接 run → 误归属。须 **per-(题×有效目标) 消费戳**。
- **F3**：`triggerDesignerRerun` 要求目标有既往 node_run；reassign 守卫放行任意 agent 节点（含尚未跑过的下游）→ override 到无既往 run 的节点会**抛错**，而 submit 已持久化答案 + cross-clarify 节点已 done → 用户卡死。须「答前校验目标可跑」或「dispatch 安全 mint 首跑」。

**正确架构（T9，本应如此）**：override 执行 = **答后 `reassign` → 显式批量下发**（model A 的延迟下发），**不是** at-submit 自动下发。难点「supersede 语义」：图设计者在答时已 mint 处理**全部** designer 问题；事后把某题改派给 X，需让 X 的 run **接管/取代**图设计者对该题的处理（图设计者已做的部分如何作废/共存）。这是 PR-B 真正的核心难度，需独立设计（建议先补一轮设计反问 + Codex 设计 gate 再编码）。

**仍有效的复用件**：纯 oracle `partitionDesignerQuestionsByTarget`（正确）；`buildExternalFeedbackContext` 的 override 感知 + per-target 消费 + 闸门放宽逻辑（在 `ff5e1c8` reflog 可取，待 T9 以正确触发点重新接入）。**教训**：写派发执行前应先确认 override 在生命周期中**何时存在**——这条 reconcile-post-answer 的时序本可在编码前的设计反问里问出来。

## 14. T9 — model A 延迟下发 + override 执行（设计，2026-06-28；用户拍板「延迟下发/干净分区」）

用户已定 supersede 语义 = **延迟下发、干净分区、零重做**（§11 model A）。这是 override 执行的**正确触发点**——批量下发发生在「答 → 改派」**之后**，override 此刻已存在（解 F1）；每题只派给其有效目标（解 F2 的交叉与误归属）；批量下发前校验目标可跑（解 F3）。

### 14.1 生命周期（designer 域 cross-clarify 问题）
1. **答（不立即下发）**：cross-clarify submit 记录 `answersJson` + 轮 `answered`，但对**含 ≥1 designer 域问题**的轮**不触发** designer rerun；任务停 `awaiting_human`（model A gate：有「待下发」问题即 park）。纯 questioner 域轮维持即时续跑（无 override 可能，不变）。
2. **看板/反问页管理**：问题进看板「待指派/待下发」；人工改派（override 落 `task_questions.override_target_node_id`）、`stage` 进「待下发」。
3. **批量下发**：人工点「批量下发」→ `dispatchTaskQuestions(taskId, entryIds)`：按有效承接 `override ?? 图设计者` 分组（`partitionDesignerQuestionsByTarget`），**逐目标** mint rerun（cause `cross-clarify-answer`）+ 该目标 Q&A 子集注入（复用 `ff5e1c8` 的 override-aware `buildExternalFeedbackContext` + scheduler 闸门放宽）。释放 gate（task → `running`）。

### 14.2 三个 Codex 发现的解法
- **F1（触发点）**：✅ 批量下发在改派之后，override 必存在。
- **F2（per-target 消费）**：弃用 session 级单戳。**每个 `task_questions` 条目带自己的承接 run + 消费**——条目的有效目标 rerun done+产出即「该条目」消费（非整 session）。`buildExternalFeedbackContext(目标 T)` 只纳入「有效目标==T 且其条目未被 T 消费」的题。这同时让读侧 `resolveTriggerForEntry` 从「session 级 stamp」升级为「条目级承接 run」（每条目解析到自己目标的 run，不再共享 session 戳）——更准且与 v2 看板每条目语义一致。
- **F3（无既往 run 目标）**：批量下发前对每个 override 目标校验「工作流里可跑」（有既往 node_run，或 DAG 可达可安全 mint 首跑）；`reassign` 守卫从「任意 agent 节点」收窄到「可跑 agent 节点」。答案持久化与各 mint 须在一个原子/幂等单元，部分失败可恢复。

### 14.3 待 Codex 设计 gate 复核的开放点
- **延迟范围**：designer 域轮**默认延迟**（override 需要）；这**改写**了 §13 时声称的「反问页 submit-自动下发不变」——designer 域的反问页 submit 也改成「记录答案 + 进待下发」，反问页与看板都给「下发」动作（即 §11「两并存处理面」）。纯 questioner 域不变。
- **gate 与 RFC-097 lifecycle CAS**：park/release 走 `setTaskStatus` 转移表，确认 `awaiting_human ↔ running` 合法且不与既有 review/clarify gate 抢。
- **条目级消费的回填**：历史 session 级 stamp 行如何与新条目级共存（读侧兼容）。

**实现顺序**：14 设计 →（本次教训）**Codex 设计 gate** → 编码（defer 机制 / `dispatchTaskQuestions` / 条目级消费 / F3 守卫 / 前端「批量下发」+ gate 回显）→ Codex 实现 gate → CI。**T8 打回**在 T9 之后（reopen 复用条目级承接 + 单题 re-fire）。

## 15. 手动问题：自主新增 / 复制（用户 2026-06-28 加需求；语义=「人提问→指派 agent 处理」）

用户定：手动问题 = **人写一条问题/指令，指派给某 agent 节点，下发后该节点带这条指令重跑**（不走「人回答」环节）。这与 override 执行同一管道——手动问题就是「来源=人、内容=人写指令」的 `task_questions` 条目，**复用 T9 的 mint rerun + 注入**。故 **§15 依赖 §14（T9）**。

### 15.1 数据模型（最小扩展 `task_questions`）
- `origin_node_run_id` 改 **nullable**（手动问题无 clarify 轮来源；migration 0062）。`source_kind` 枚举加 `'manual'`。
- 新增 `manual_title TEXT` + `manual_body TEXT`（人写的问题标题 + 指令正文）；`role_kind` 对手动问题恒 `'designer'`（修订型、可改派/可下发）。
- 派生兼容：`listTaskQuestions` 的 reconcile 只管 clarify 轮；手动问题是**直接插入**的条目（不经 reconcile），但**复用同一 phase 派生 + 承接 run 解析**（条目级，§14.2 F2）。`questionTitle`=`manual_title`、`answerSummary`=`manual_body`（即「指令」当作注入内容）。
- 来源节点 `source_node_id`：手动问题无来源节点 → 记 `null` / 特殊值；看板「来源」列显「手动」。

### 15.2 生命周期 + 下发
> **已修订（2026-06-29 Codex impl-gate fold，用户拍板）**：原 §15.2-1 允许「`待指派`（未指派）」手动行——但**无承接节点的手动行不进 park gate（有效目标为 null）→ 不 park 任务 → 可被调度器越过完成 → 孤儿**。故**收紧为：手动问题创建时必选承接 agent 节点**（与 §15 主语义「指派给某 agent 节点」一致），恒落 `待下发`（已指派、可后续 `reassignTaskQuestion` 改派）。**弃 `待指派`-manual 状态**。另：① park gate 纳入手动行（`source_kind='manual'` 第二查询、无 clarify 轮 join、同 undispatched/in-flight 分类）；② 创建 + 下发**仅 deferred-dispatch 任务**（注入/下发是 deferred-only），且**终态任务（done/canceled）拒**（`assertTaskAcceptsQuestions`，insert/stamp/mint 前；`failed`/`interrupted`/`awaiting_*` 可恢复故放行）。详见实现 commit。
1. **新增/复制**：人在「新增问题」表单填 标题+指令、**必选**承接 agent 节点 → 插入一条 `source_kind='manual'` 条目，恒 `待下发`（已指派）。**复制**=把某「待指派」条目（任一来源）的标题/指令预填进同一表单、选承接节点后另存为新手动条目。
2. **指派**：复用 `reassignTaskQuestion`（手动问题的「有效目标」就是它的 `override_target_node_id`，无图默认）。
3. **下发**：复用 §14 `dispatchTaskQuestions` → mint 承接 agent 的 rerun，把 `manual_body` 作为 External Feedback / 指令注入（复用 `buildExternalFeedbackContext` 的注入面，但内容源自手动条目而非 cross_clarify_session——需让注入支持「手动指令」来源）。
4. **处理中 → 已处理待确认 → 完成**：与 override 条目同（条目级承接 run + 人工确认）。

### 15.3 复用「新增问题界面」
现仓**无**人创建问题的 UI（问题只由 agent 经 clarify 协议产生；`QuestionForm` 只回答）。故**新建** `QuestionAuthorForm`（公共组件：`<Field>`+`<TextInput>` 标题、`<TextArea>` 指令、`Select` 承接节点——全走 §前台统一组件，禁原生）。**新增**与**复制**都打开这一个表单（复制时预填）。放在任务中心看板顶部「+ 新增问题」按钮 + 卡片「复制」动作。

### 15.4 与 T9 的依赖 + 开放点（待 Codex 设计 gate）
- **强依赖 T9**：下发注入机制（mint rerun + 注入内容）是 §14 的产物；§15 让注入内容多一个「手动指令」来源。**T9 未落则手动问题的「下发→agent 重跑」无法端到端**（可先做新增/复制/指派的记录 + UI，下发待 T9）。
- **注入面归一**：`buildExternalFeedbackContext` 当前只读 cross_clarify_session；要支持手动条目，需把「注入内容解析」抽成「按承接条目取内容」（cross 来自 session、manual 来自 `manual_body`）——这是 §14 条目级消费重构的自然延伸。
- **source_node_id 可空 / ACL**：手动问题的归属（创建者）走 §RFC-099 资源 ACL；任务成员可创建。
- **phase 派生对无轮条目**：`deriveQuestionPhase` 的 `roundStatus` 对手动条目无意义 → 手动条目恒视作「已答」（指令即内容），phase 只由 staged / 承接 run / confirmation 决定。

**实现顺序**：§15 依赖 §14——**先 T9（§14）落地**，再做手动问题（§15）。两者共一次 Codex 设计 gate + 实现 gate。

### 15.5 已知限制（窄、**非腐化**，立后续专项修 — 2026-06-29 用户拍板「先上线」同 RFC-122 残留）
**残留**：手动问题**创建**落在「调度器已 derive `done`、尚未执行 done-CAS」的窗口内、且任务是**运行中 deferred 任务** → stale done-CAS（`trySetTaskStatus(done, allowedFrom=['running'])`、状态仍 running）落库 → 手动行搁浅在 `done` 任务上。
**非腐化**：round-4 的 dispatch 终态 in-tx CAS 拒绝在 done 任务下发（无 stamp/mint）→ 搁浅手动行**绝不**产生 orphan node_run；残留仅一条**可见但不可下发**的 staged 手动问题。
**dispatch-first 变体不可达**：任何未下发 designer/manual 行都 park 任务（`awaiting_human`）→ 调度器有未下发行时绝不 derive `done` → 只能从 parked 态下发；唯一可达竞态是「新建手动行」落 done-derive 窗口（reassign 改既有行、已 park）。
**为何未当场修**：原子修需扩展 RFC-097 单一 s14 守卫 writer `setTaskStatus`（lifecycle.ts:253-293）的 CAS 加 WHERE 条件 + 把 JS 计算的 park gate（in-flight/consumed lineage + clarify_rounds join + manual union）翻 SQL（divergence 风险）+ deferred 门控（非 deferred 任务 lazy reconcile 合法留 `dispatched_at IS NULL` designer 行，ungated `NOT EXISTS` 会卡死非 deferred 完成 = golden-lock break）+ 新增 manual-create→scheduler kick 耦合（blocked done-CAS 后需 re-derive）。该组合对 heavily-tested 完成+lifecycle 的风险 > 窄非腐化残留（属 CLAUDE.md「比看上去更纠缠 → STOP green」）。
**后续专项修配方**（独立 PR、单独评审）：① `setTaskStatus` 加可选 `casExtraWhere`；done-CAS 传 `(deferred_question_dispatch=0 OR NOT EXISTS(SELECT 1 FROM task_questions WHERE task_id=tasks.id AND role_kind='designer' AND confirmation!='confirmed' AND dispatched_at IS NULL))` ② manual create 后 kick scheduler（blocked done 即 re-derive→`awaiting_human`）③ db Proxy 测（create 在 derive 后、done-CAS 前提交 → 任务落 awaiting_human、行可下发、无 orphan）。轻量替代（鉴于非腐化已足够）：manual create 后 best-effort kick（收窄窗口）+ 终态搁浅手动行的 UI 清理入口。

## 16. Codex 设计 gate fold（2026-06-28，编码前——吸取 §13.1 教训）

对 §14+§15 跑了 Codex adversarial **设计** gate（base `51a4ac8`）= **needs-attention / no-ship，4 findings（1 critical + 3 high）**，全采纳、折进设计后再实现：

- **C1 [critical] 延迟下发缺合法的人工 gate 锚点（§14.1）**：现码 `submitCrossClarifyAnswers` 一旦答即把 cross-clarify node_run `awaiting_human→done` + `/clarify` best-effort resume 任务（crossClarify.ts:426-470 / routes/clarify.ts:270）；调度只认 `status='awaiting_human'` 的 clarify session 为人工 gate 证据（scheduler.ts:934-967），且 `lifecycleInvariants` 把「task=awaiting_human 但无 awaiting_human node_run」判**损坏**（:380-397）。⟹ 只靠 task_questions 的 gate 会被 resume/完成（无 handler 下发）或被修复器当非法 park 清掉。**Fold**：把「未下发 task_questions」做成**一等人工 gate**——改调度 gate 装载/frontier、stuck 检测/repair/invariants、route resume；释放走 RFC-097 CAS 且**先复检无未下发条目**。这是 §14 真正的 crux，编码前必须先定。
- **H2 [high] 可跑 override 目标可能拿不到注入（§14.1/.2）**：注入是**拓扑门控**——scheduler 仅当 `agentHasExternalFeedbackChannel`（有 `__external_feedback__` 入边）才建 crossClarifyContext（scheduler.ts:1776-1782/2326-2334；shared/clarify.ts:652-660）。改派候选是任意 agent 节点，无该边的可跑节点会**无注入重跑**（这正是我 revert 的 T7 CP5 拿 `isDesignerOverrideTarget` 打的补丁）。**Fold**：下发改成**run-scoped 注入信号**（按 `node_run_id`/`trigger_run_id`+`rerun_cause` 选反馈，脱离图拓扑），而非放宽闸门；或限制目标到有注入边的节点 + 测负例。
- **H3 [high] per-entry 老化非 run-scoped → 重复下发会重复注入（§14.2）**：`buildExternalFeedbackContext` 无当前 run id、scheduler 只按目标节点调用；批量下发重试/并发时条目仍 unconsumed → 注入进多个 rerun。旧 session 路径有 `designerRunTriggeredAt` 当粗粒 already-triggered 守卫，§14 删了 session 戳却没补行级认领。**Fold**：定义**下发 CAS**——选 `trigger_run_id IS NULL` 的 staged 行、与 mint 原子地 stamp `trigger_run_id`/dispatch_id，prompt 构建只取「被该 run 认领」的条目。（这同时落实了读侧 `resolveTriggerForEntry` 一直想要的持久化 `trigger_run_id`。）
- **H4 [high] 手动问题破坏 task_questions 身份与读侧（§15.1）**：`origin_node_run_id` 改 nullable 撞 `UNIQUE(origin_node_run_id, question_id, role_kind)`——SQLite nullable-unique 允许重复 → 手动行可重复身份；且 list 按 origin 映射 clarify_rounds、跳过无轮条目 → 手动行不可见/卡死（schema.ts:1692-1741；taskQuestions.ts:43-64/205-245/292-318）。**Fold**：给手动行**独立契约**——partial unique index 或非空合成身份；`source_kind='manual'` 的 DTO + `source_node_id` 可空；list/phase 派生改为「无 clarify_round 时由 staged + trigger_run_id + confirmation 决定」；补「重复创建手动问题」+「已下发手动行可见」测试。

**结论**：§14（model A 延迟下发）的真正难点是 **C1 的一等 gate 集成 + H3 的下发 CAS + H2 的 run-scoped 注入**——这三者是「正确实现 override/手动问题下发」的地基，必须在写 `dispatchTaskQuestions` 前先把调度/lifecycle/注入面设计补全。**下一步**：按 C1/H2/H3/H4 修订 §14/§15 的接口契约（调度 gate 集成、run-scoped 注入、下发 CAS、手动行 schema），再进实现。**已交付且在线**：读侧全链 + 改派 + 答案路径 + 卡片布局（问→答相邻）。

## 17. C1 gate 机制锁定（编码前核实现状，2026-06-28）

核实现有码（confirm 假设、避免又一次 F1）：
- **gate 锚点**：`loadOpenClarify`（scheduler.ts:934-967）按 `cross_clarify_sessions.status='awaiting_human'` 判任务是否 park。
- **submit 现行**：`submitCrossClarifyAnswers`（crossClarify.ts:426-470）把 session+round `status='answered'`、并 `transitionNodeRunStatus(resume-clarify)` 把 cross node_run `awaiting_human→done`，随后才按 readiness 触发 designer rerun + questioner cascade。

**关键发现**：不能简单「答后保持 session `awaiting_human` 当 gate」——因为 **questioner cascade（反问者续跑，阻塞-产出型、不可改派、必须立即跑）依赖 status='answered'**；保持 awaiting_human 会同时卡住 questioner cascade。故 **C1 必须是独立的新 gate 源**（Codex C1 正解），不是复用 session 状态。

**锁定机制**：
1. **submit 拆「答」与「designer 下发」**：designer 域轮答时——照常 `status='answered'` + node_run done + **questioner cascade 立即跑**（不变，golden-lock）；但 **designer rerun 不在此触发**（延迟）。questioner-only 轮：完全不变。
2. **新 gate 源**：任务有「**已答、designer 域、未下发**（无 `trigger_run_id`）的 task_questions 条目」即视为 park。`loadOpenClarify`（或并行 gate）加这一源；`lifecycleInvariants`（:380-397）放行「task awaiting_human 且有未下发 designer 条目、即使无 awaiting_human node_run」；stuck-repair 同步；route resume 释放前复检无未下发条目（RFC-097 CAS）。
3. **`dispatchTaskQuestions(taskId, entryIds)`**：H3 CAS 认领（`trigger_run_id IS NULL`→原子 stamp）+ 逐有效目标 mint rerun（cause `cross-clarify-answer`）+ H2 run-scoped 注入（按 `trigger_run_id`/run 选反馈，非拓扑边）+ 释放 gate（任务回 running）。
4. **golden-lock**：无「未下发 designer 条目」时，新 gate 源恒空 → 调度/invariants/repair/resume 逐字同现行；questioner-only 与现有自动下发路径完全不动。

**实现地基顺序**：①新 gate 源（scheduler+invariants+repair+resume，golden-lock，全 backend 套护栏）→ ②submit 拆答/延迟 designer → ③`dispatchTaskQuestions`（CAS+mint+run-scoped 注入）→ ④读侧 `resolveTriggerForEntry` 改用持久化 `trigger_run_id` → ⑤前端「批量下发」→ ⑥手动问题（§15 H4 schema + `QuestionAuthorForm`）。①是核心 lifecycle、最高风险，须最谨慎。

### 17.1 待编码前核实的「分支时序」难点（勿凭假设，避免又一个 F1）
混合轮（Q1 designer 域 + Q2 questioner 域）里两分支**下发时序不同**：Q2→questioner 续跑**立即**（阻塞-产出型不可改派）、Q1→designer **延迟**。但任务 `status` 单值，「questioner 在跑」与「designer 待人工下发」并存时该如何表达？初步设想：gate 不是「立即 park」而是「**完成门控**」——任务有「未下发 designer 条目」时**不得 finalize/done**；当无其它 ready 工作（questioner 跑完）且仍有未下发条目 → 落 `awaiting_human`。**但这要先核实 cross-clarify 真实拓扑**（questioner 是先于还是后于 designer 跑？RFC-056 里 questioner 审计 designer 产出、designer 经 External Feedback 修订、questioner 再审——若 questioner 等 designer，则延迟 designer 即 park 整链、无并存问题；若并存则需完成门控）。**编码前必须 read 调度 frontier/completion + RFC-056 拓扑确认**，再定 gate 落点。这条不核实就写 = 重蹈 at-submit T7 覆辙。**故 ①（核心 lifecycle gate）的实现须独立聚焦 session、先核拓扑再编码、全程 backend 套护栏。**

## 18. 一键下发 = 前沿 mint + 逐节点队列（2026-06-28，用户纠正并确认）

**前因**：①（run-scoped 注入 + override 执行，6 个未推送 commit）按「**给每个有效目标节点一次性 mint 重跑**」（A、B 同时 mint）实现，经 ~6 轮 Codex gate 反复爆出 double-execution / 顺序 / 消费错配——**根因是 mint-all-upfront 在和调度器抢活**。用户纠正了正确模型，并确认「**只 mint 上游前沿 + 靠新鲜度级联**」。

### 18.1 正确模型
1. **逐节点队列**：问题归属其**承接节点**（designer 题 = `override ?? 图设计者`；self/questioner = 提问节点）。每节点持有一条「已下发未处理」问题队列。问题不绑定到某条特定 run，只是节点队列里的一项。
2. **下发**：选中问题（部分/全部待下发）置 `dispatched_at`（已提交执行）；**只给「受影集合的上游前沿」节点** mint 重跑——前沿 = 受影承接节点里**在 DAG 中无受影祖先**的那些（A 是 B 上游且二者都受影 → 只 mint A；A、C 互不依赖都受影 → 都 mint）；kick 调度器。
3. **级联（复用调度器现有机制）**：前沿 A 跑出 fresh done → `recomputeFreshnessAndDemote`（RFC-074）把下游受影节点 demote + 重派 → B 对 **A 的新输出**重跑。**A、B 绝不同时 mint-to-run**；顺序由调度器新鲜度保证。
4. **注入（逐节点队列）**：节点 X **重跑时**（前沿触发或级联），`buildExternalFeedbackContext(X)` 取「承接节点==X 且 `dispatched_at` 已置、未消费」的问题 → 绑定到本 run（stamp `trigger_run_id`）→ 注入其 Q&A。**绑定发生在节点重跑时，不在 batch-dispatch 时**（级联节点的 run 在 dispatch 时还不存在）。
5. **消费（逐节点）**：X 的 run done+output → 本 run 绑定的问题消费（已处理）。X 再次重跑只取仍未消费的。
6. **read-side 相位**：pending（未 staged 未 dispatched）→ staged（`staged_at` 置、未 dispatched）→ **processing**（`dispatched_at` 置、承接节点将/在重跑）→ **awaiting_confirm**（承接节点 post-dispatch run done+output、问题已消费）→ done（人工确认）。
7. **park gate**：键改为 `dispatched_at IS NULL`（未下发的 designer 问题即 park）——而非旧的 `trigger_run_id IS NULL`。释放 = 选中问题全 `dispatched_at` 置 + resumeTask。
8. **golden-lock**：非 deferred 任务无 `dispatched_at`、无队列 → 即时流 + 图注入 + 消费**逐字不变**。

### 18.2 与现 6 个未推送 commit 的 rework 差异
- `dispatchTaskQuestions`：mint-per-target → **mint-前沿-only**（算受影集合的 DAG 上游前沿；下游交级联）。
- 注入绑定：batch-dispatch 时 stamp → **节点重跑时 stamp**（`buildExternalFeedbackContext` 取队列 + 绑定 + 注入）。
- 加 **`task_questions.dispatched_at`**（已提交执行标记；区别于「绑定到处理 run 的 `trigger_run_id`」）。
- gate / read-side 相位 / 防御 改键 `dispatched_at`。
- **复用不动**：deferred-flag、submit 拆分（答不即时下发）、dispatch-route、reassign-CAS、directive=stop 过滤、多源就绪 barrier（仍在前沿 mint 前校验）。
- 旧「per-target 消费 / C1 graph 排除 / run-scoped trigger_run_id 绑定 batch-dispatch」全部由逐节点队列模型取代——这些正是反复爆 bug 的 mint-all-upfront 残留。

### 18.3 为何这一模型消解了反复爆的 bug
double-execution（A 被图设计者+override 双跑）、顺序（B 抢在 A 前对旧输出跑）、消费错配（图 prompt 排除但消费仍盖）——全部是 mint-all-upfront 绕过调度器导致的。改成「只触发前沿、注入/消费按节点队列、顺序交调度器新鲜度」后，这些都由调度器现有 DAG-order + freshness 天然保证，不再需要 per-target 消费/排除的层层补丁。

### 18.4 补记（2026-12-31）：排在后面的，等不到前面那个时
- **从前**：前沿之外的承接节点只记 `dispatched_at`，靠前面那个节点执行之后再跟着执行（18.1 第 2、3 条）。发出之后、前面那个还没有执行成之前，同步工作流把它删了、换了，或者剪断了线，就没有谁再带它执行：看板上写着已下发，它再也听不到。它自己提过问的更糟：答案丢了，它算做完了却什么也没交，后面的节点读到空的，任务照样“已完成”。
- **现在**：调度器每一步开始时先看一眼，发过、还没有听到、前面也没有要等的节点了的，补给它一次运行（只补运行，谁在什么时候下发的照旧）。换上来的节点还没有执行过的，先等它，跟在它后面执行时听到。同一批里几个都没有谁带的，仍照 18.1 只给最前面的补，后面的跟着执行。
- **听到没有，只看它执行时有没有把这一条带上，不比时间**：发出时它正在做、开始时还没有这一条的，也补。它的分支没有被选中、那一次是跳过的：跳过在发出之前，补；在发出之后，是决定这条分支的节点又决定了一次，不补。这一轮提问后来被撤回了的，没有谁还要它的回答，不补。
- **每一条最多补一次**：补运行的同时就把这几条记在那一次名下（`trigger_run_id`）。平时是代理执行、读到它的时候才记；内容已经读不出来的（例如那一轮的答案坏了）一直不会记，就成了做完一次又补一次。
- **没有管的**：同步把节点挪进了分片包装器，或者编号没变、换成了脚本、评审、调用工作流这类不是代理的节点，之前发给它的就一直没有听到，卡片停在“处理中”，直到任务结束。分片里的代理听不到问题和回答，别的种类根本不读，补一次运行也没有用。
- 会话与目录的规矩同平时：提问的节点凭自己的回答接着做，选“续接”的是原来的会话、原来的隔离树（RFC-130 D19）。
- 代码：`packages/backend/src/modules/collaboration/application/questions/questionDispatch.ts` 的 `dispatchTaskQuestionsLeftBehind`、`packages/backend/src/modules/task-execution/engine/scope/dagFrontier.ts` 的 `nodesThatAreThrough`；用例 `what-was-sent-is-heard-after-a-sync`。

### 18.5 补记（2026-12-31）：承接节点正在执行时
- **从前**：一个节点提了问题，任务停下来等人，旁边的节点照样往下做（RFC-333）。人这时把一个问题下发给正在执行的节点，当场给它另起一次运行，顶掉正在执行的那一次：做了一半的白做，新的那次从头开始。它的改动正在合并时更糟，合并被拒，任务失败一次。还在排队、没有轮到的，两次都执行，前一次白做。
- **现在**：正在执行的，和改动正在合并的，同“之前下发给它的还没有处理完”（RFC-133）一样处理：这一批里还有别的能发，别的先发，给它的扣下，做完之后自动补发；没有别的，整批拒绝，仍是 409 `task-question-node-dispatch-in-flight`，`details` 里多一项 `isAtWork`（没有服务在推进任务时收下，见下）。还在排队的不另起一次，问题由排着的那一次带着执行。
- 排在它后面、还从没执行过的节点，这一批里的问题一起扣下：它没有自己的运行可接，单独发不出去，整批都会被拒绝。前面那个做完一起补发，它第一次执行时就听到。排在它后面、执行过的照发：它的那次运行先排着，前面的都做完才开始，只执行一次，读到的是前面最后一次的结果。提了问题的节点排在后面时尤其要照发：它没有听到回答就不算做完，回答跟着扣下，就成了自己等自己。
- 在“反问”页给出的回答由系统替人下发，没有谁会再点一次，所以不拒绝：节点正在执行（它被人重试过），或者还欠着更早一条问题的那次运行，回答就排进待下发，之后自动补发，应答里的 `dispatchDeferredReason` 照旧写明原因。从前前一种当场另起一次运行，后一种留在看板上等人去发，页面不提。轮流发言的工作组不会自动补发，照旧留给人。
- 回答排着队的时候，看板上照样可以动它。再交给别的节点的，两份都排着，一起补发，先后照 18.1；已经发走的再增派，仍是单独一张卡，由人下发（RFC-163）。移出待下发的，系统不再替人发：移出来就是撤回（RFC-140 §3.1），多半是要改答案（RFC-136）。移出时 `staged_by` 记下是谁移的；任务往下走之前，系统会把答完的这一轮再过一遍，凭它跳过这一条。重答过、或者放回去的又算数，那时也会发出去；系统只这样过一遍，任务已经往下走过之后再放回去的，等人来发。提交这一轮的当时不看这一条：一轮的回答一起发，早先在看板上移出过的也一样。跨节点反问（`clarify-cross-agent`）是例外，从前也这样：回答已经发走、任务还没有往下走时再增派的那一份，系统会自己发，移出过的也发（积压“写 RFC-751 时看到、那份 RFC 不改的几处”第 45 条）。
- 整张卡都在排队的，不再算进“全部下发”的数字，“问题”页签上提醒人处理的数字也不算它；只剩这样的卡时没有下发栏。它已经下发过，再发一次只会答节点还没有做完、叫人等它做完再来，而它到时候自己会发。还有别的卡要发时，它跟着一起发：别的里面可能有给它后面、还没执行过的节点的，单独发不出去。它自己还发不了的，照旧扣下。（补发自己还会再等一等的——它的节点又提了问题、没有听到回答——这时也跟着发走：节点多执行一次，都听得到。）有两种带着标记、却还要人做点什么的，看板不写它们在排队，按钮和数字都算上它们：轮流发言的工作组里的（没有谁替它补发，见上，要再发一次），和节点的合并正等人解决的（它等的就是这个人：合并解决了，任务往下走时它自己发；没有解决就再发一次，节点照着它重做，没合并的那次改动不要了）。
- 排着队的让它的节点停着，但不算等人。它等的那个节点失败了，任务就照实报那个失败；从前任务说在等人，失败看不见，人也没有什么可做的。继续任务、那个节点补上之后，它照旧自己发。只剩评审要做时，任务是等评审。什么都不能往下走、又没有别的可说时，才照旧算等人（RFC-095 §3）。排着队的节点在 git 包装器或循环里时一样：包装器跟着停下，里面没有别的事等人做，它也只算排着队。任务每次往下走，都把这样的包装器再接起来一次：里面有节点失败了，或者有评审在等，这时就照实说；从前排着的那一条让它停在原处，谁也看不见。
- 最后还有一道兜底：任务停下来等人，而等着的只剩排队的，没有谁会再来补发（补发只在任务往下走时做），就把它们都交还给人。卡片留在待下发里，不再写着“自动下发排队中”，下发栏也就回来了。照上面几条本来走不到这里，走到了也有路可走。
- 队里有几条怎么也发不出去时，只有它们所在的那几轮退出队列，留在待下发里，别的照发；从前整队都交还给人，页面上没有哪里说为什么。发不出去的有两种。一种给从没执行过的节点，队里又没有给它前面节点的（那一条被人移出去了，或者本来就没有）：它单独发不出去（§16 的 F3），人再发时页面写明是哪个节点，要改派，或者和给它前面节点的问题一起再发。另一种是同一轮的几个问题分别交给了几个节点（RFC-128 §5.2.13 定的是一轮只交给一个）：页面写明要先统一成一个节点。一轮的几份不拆开，提问节点自己的回答和交给别的节点的一起留给人（RFC-163 AC-3）：不然提问节点带着回答先往下做，答的又是“停止反问”时，交出去的那一份不拦任务，任务没有等人就结束了，那个节点再也听不到。拒绝时 `details.entryIds` 写着是哪几条，补发就看它；没有写的，这一次要发的全部交还给人（RFC-140 §3.2），先等着的那几条还在队里。交给了几个节点的一轮，什么时候发都会被拒；这几个节点都还有事没完时，交出去的几份都先等着，没有哪一份当场被拒，所以补发一开始就看有没有这样的一轮，有就整轮交还。
- 排着队时取消任务，或者取消之后同步工作流，队都还在，任务再往下走时照旧自己发。
- 自动补发一次发一整队，要等谁，分三种：
  - 节点的改动还没有合并进去，或者它自己又提了问题、还没有听到回答：它的那条先等着，排在它后面的一起等，旁边的和它前面的照发。
  - 节点正在执行，或者还欠着更早一条问题的那次运行：整队等它。
  - 它欠着的那次运行，别的用不着等，或者等不来：它被同步拿掉了；它进了分片（那里的节点不读问题）；它那条路没有选到，或者它所在的循环用完了轮数；它排在这一队里某个节点的后面（前面的用不着等它，那次运行还没有开始的话，它还得等前面的，两边会互相等下去）。这时别的照发，它的那条留在原处。这一趟里正在执行的不分这些，整队等它；人点下发时才一样看待。

  节点被同步拿掉了、换成别的种类了的，给它的问题怎样收场，见 `docs/audit-backlog.md` “写 RFC-751 时看到、那份 RFC 不改的几处”第 44 条。
- 扣下之后，同一批再下发一次，照当时的情形重新算：能发的发出去；还发不了、仍排着队的，照旧答它排着队；被人移出过待下发的，按新的一批处理。自己带幂等键的重发，仍然原样拿回第一次的结果（RFC-333 §7.2）。
- 提了问题、正等回答的不算正在执行：它的改动留在自己的隔离树里，回答当场就能发给它。合并在等人解决、或者合并出过错的也不算，人要它再执行一次，就再执行一次（从前也这样）。轮流发言的工作组不看这一条：几个成员共用一个节点，各做各的。
- 要等得来，得有服务在推进这个任务。没有的时候，不管挡着的是哪一种，再等也没有用：任务停着等人时服务重启了，没合并完的改动没有谁去收尾，还在执行的代理也没有谁接回；之前发给它的那次执行已经失败，而它又问了第二轮，任务只显示在等那一轮的回答，不提有节点失败了，也没有“继续任务”；排着队的另一类问题，也要任务往下走才发。这时单独发给它的也收下，全部扣下，任务随之往下走：先让它把手上的做完，失败了的马上再试一次（在包装器里，要等包装器再接起来：里面别的节点的问题，有一条答了、发了就接；没答的都是它自己的，要都答了、发了），再自动补发；又失败的，任务照实报失败，继续任务之后照旧。有没有在推进，看任务的归属记录：没有，或者已经释放，就是没有（`TaskGateQueries.isDriven`；每次启动都先收回旧服务留下的归属）。
- 补发出去的照常开始，不等它头一轮里还没有答的那几条：一轮可以先答一部分、先下发（RFC-128），剩下的也许很久以后才答。从前要等，为它写好的那次执行在同一趟里就再也轮不到，任务误报失败（2026-12-31，RFC-092 `design.md` §1.2b）。
- 扣下的一律排进待下发：补发只认待下发里的（RFC-128 §11.1 说的是“其余留 staged”）。经接口或 MCP 点名下发的可以不在待下发里，从前这样的扣下之后没有谁再发，看板上也不写“自动下发排队中”。
- 只在下发时拒绝还不够：服务重启之后没有谁去合并，任务又在起跑前为这一条停下，就没有出路。所以起跑前也不为这样的问题停下（RFC-333 §5.3），代理还在执行的节点也不因为有一条没下发的问题而停着不接。
- 代码：`questionDispatch.ts` 的 `planDispatchFrontier` 与 `planBatch`、`rerunReach.ts` 的 `nodesAtWork`，`packages/backend/src/modules/task-execution/domain/rerunReach.ts` 的 `LastRun`；用例 `a-question-for-a-node-at-work`。
