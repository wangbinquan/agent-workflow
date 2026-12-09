# RFC-676 任务可见性的成员子查询由 collaboration 交出（RFC-294 S17 收门）

- **状态**：Done（2026-12-09，`dfcc4d73`）。exact SHA 的主 CI run 48324541190 第 5 次尝试全绿（29 成功、3 跳过；第 1～4 次尝试里 macOS 作业没分到 runner、0 步、排队 15 分钟后被取消，只重跑未执行的作业，执行过的作业每次都绿）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17（跨 context 表访问清偿）的“收门”条目。

## 1. 背景（HEAD `f71495a1`，只读调研）

- S17 模块账本余 17 条，其中 `taskCollaborators` | `task-execution/infrastructure/taskAuthorization.ts` 记在“S17 收门”名下：任务可见性谓词
  `owner = 我 OR id IN (SELECT task_id FROM task_collaborators WHERE user_id = 我)`（`taskVisibilityCondition` / `taskCollaboratorTaskIds`）被组合进任务列表分页、
  概览计数、子任务分页、门的计数（含 collaboration 的徽标计数）、过程事实等单语句查询（分页、`LIMIT`、递归 CTE、facet 计数都要求在同一语句里过滤）；同文件另有三条普通读
  （`canActOnTask`、`readTaskAudiences`、`readRealtimeTaskAudience`）。
- 计划原想为这类联合投影设一套“读模型登记”。调研结论：表归属门只按文件是否点名他域的表判定（schema 符号与 SQL 文本，`tests/architecture/tableOwnership.ts`）、
  不追生成的 SQL；仓内已有三次“owner 交出同语句片段、消费方读模型在装配期组合”的先例（RFC-483 门的条件、RFC-565 非终态任务存在、RFC-567 工作流名表达式），
  都没进账本也没设登记。其余 16 条都是只读写单一 owner 表的语句（无跨 owner 的联合投影），各有后继（S17 第 12 批 10 条、W4-E8 4 条、S15 2 条），不需要登记。

- **collaboration 交出成员事实**：成员子查询（“该用户是成员的任务 id”，同语句片段）与成员行的分块读由 collaboration 的
  `infrastructure/taskMembershipSubquery.ts` 构造（逐字搬自 `taskAuthorization.ts:115-121`、`:213-223`），单点成员判断用其已有的 `hasMembership`；
  三者经 `collaboration/composition.ts` 转出给 bootstrap。task-execution 在 `infrastructure/taskAuthorization.ts` 声明三个类型（`TaskMembershipSubquery`、
  `TaskMembershipRowsRead`、`TaskMembershipCheck`），保留可见性规则（`owner = 我 OR 成员`、`tasks:read:all` 放行）；bootstrap 把实现作为工厂入参交给各读模型
  （无登记、无模块级状态）。
- **普通读归 owner**：`canActOnTask` 的两处调用（collaboration 评审决定的准入与提交点复核）改用 collaboration 自己的 `hasActingMembership`（同一语句），
  task-execution 删去 `canActOnTask` 及其输入类型；collaboration 的参与者绑定随之去掉 `createTaskAuthorizationQueries` / `createTaskAuthorizationParticipantInTx`，
  task-execution 的 `public/participants.ts` 撤回此后无人消费的六个授权类型（未消费 public 符号保持 0）。
- **S17 收门**：账本删该条与快照哈希，`OPEN_SUCCESSORS` 删“RFC-294 S17 收门”并补一条已关闭探针；RFC-294 plan 的 S17 做法与退出门改为“联合投影不另设登记：
  owner 经 composition 交出同语句片段、消费方读模型装配期组合，读模型文件不点名他域的表”，design §12、§14 该行同步。
- **不变**：每条查询的结果、语句条数（单语句仍是单语句）与分页 / 计数；生成的 SQL 文本与参数逐字不变，唯一例外是实时受众的成员判断（见 AC-2）；门不放宽。

## 3. 非目标

- S17 第 12 批（工作组房间并入 task-execution）、W4-E8、S15 余下两条；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

- **AC-1**：task-execution 的文件不再以 schema 符号或 SQL 文本引用 `task_collaborators`（表归属门的判据；注释不算）；成员集合子查询全仓只在
  `collaboration/infrastructure/taskMembershipSubquery.ts` 构造一次，可见性析取式仍只在 `taskAuthorization.ts`；模块账本 17 → 16，“S17 收门”出开放后继词表；
  新守卫 `rfc676-task-visibility-membership-fragment-boundary` 钉住并登记 guard-manifest，负对照会红。
- **AC-2**：任务列表分页（默认 / 过滤快路径、穷举管线、子页、facet、游标翻页、`catalogVisibility`）、`/api/tasks` 的两种投影、概览计数（预编译模板与占位符不变）、
  子任务分页、门的可见 id 与两个徽标计数、过程事实（units / activeUnits / unit / lineage / viewers）、实时受众、授权查询与评审的行动权判断，在两个引擎上的结果与
  HEAD 相同，执行的语句条数相同；SQL 文本与绑定值逐字相同，只有实时受众的成员判断改用 collaboration 的 `hasMembership`（同一谓词与 `LIMIT 1`，投影由
  `user_id` 变为整行）。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
