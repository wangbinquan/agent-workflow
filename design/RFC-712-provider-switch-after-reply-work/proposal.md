# RFC-712 提供方切换的冻结覆盖应答之后仍写库的工作（第一批：应用工作准入、MCP 与 webhook、任务执行的排空）（RFC-294 P1，R43 后继）

- **状态**：In Progress（2026-12-16：设计门通过〔在 `6cc99293b` 上整批模拟；两个引擎上每一类写都不再落到冻结的源库，真实的 SQLite → PostgreSQL 切换走完、去掉准入则以 `sqlite-source-mutated` 失败；4 条应改〔暂存非空时它是唯一的有序写者、MCP 审计不受写窗口约束、重放跳过限流且只在记了账之后删除、两处分离写进准入〕与 9 条细项已并入，design §6〕）。Draft 时的记载：调研完成〔只读 subagent，origin/main `436163708` 的后端代码；MCP 与 webhook 的缺口在两个引擎上实测复现〕。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §5 的 P1“提供方切换覆盖应答之后仍写库的工作”（review-2026-12-16 F52、R43；owner 为 system-operations 的提供方切换一族〔RFC-349 线〕的新后继）
  与 §7.1 AC-15 的“交接与停止”“切库后失败”；[RFC-349](../RFC-349-postgresql-provider-one-click-migration/design.md) design §11.2 与不变量 I6（冻结要排空 HTTP / MCP / worker / scheduler / outbox / apply / maintenance 的当前写）。
  证据：`docs/audit-backlog.md` 的“提供方切换的冻结排不空 MCP 工具调用与 webhook 入站派生的工作”一条。本 RFC 是该后继的第一批，第二批为 RFC-713（§3）。

## 1. 背景（调研于 `436163708` 的代码）

在线切换（`POST /api/database/migrations`，SQLite → PostgreSQL；即时回滚是反向）冻结源库、排空、复制快照、切到候选库。今天的冻结只计 `/api/` 与 `/ws/` 的请求，而且只计到处理器交出 `Response`
（`modules/system-operations/infrastructure/databaseMigrationDaemonAdmission.ts:73-86`、`:312-322`），并且先暂停后台句柄、再等请求排空（`:180-227`）。于是：

- **MCP**：工具在 SSE 响应头交出之后才执行（`platform/mcp/server.ts:249-256`）。冻结 0 毫秒就完成，工具随后把插件与 `token_audit` 写进已冻结的源库（调研在两个引擎上实测；同一创建走 `POST /api/plugins` 被计数）。
- **webhook**：`/webhooks/...` 不计也不拒（`databaseMigrationDaemonAdmission.ts:84`），冻结中照常写投递、事件与触发；入站之后 `void deps.events.notify(...)` 派生的启动更晚（`modules/integration/application/verifiedWebhookIngress.ts:46-54`）。
  发送方已拿到 200；GitLab 与 GitHub 不自动重投（RFC-257 proposal、RFC-259 design 的调研）。
- **任务执行**：暂停在驱动 `settle` 时就返回，节点的中止路径（脚本与代理节点的终态、子调用进度）与工作区收尾在此之后才写（`modules/task-execution/engine/scope/runScope.ts:210-217`、`:342-350`；
  `infrastructure/taskDriverRelease.ts:64-70`）。代理节点被切换中止时记成 `canceled` 而不是 `interrupted`（`application/taskAgentRun.ts:1610-1614`、`:2166-2168` 只认 `daemon-shutdown`；脚本节点用的是 daemon 层中断的判据），
  而续跑的回滚目标只选失败与中断的节点。暂停又先于请求排空：仍在途的 HTTP 启动撞上已暂停的认领门，提交一个 `pending` 任务后以 `task-execution-shutting-down` 失败。

后果：写落在冻结后的快照与最后一次 `assertUnchanged` 之间，切换以 `sqlite-source-mutated.*` 失败（`source-integrity`，不可重试；4.3 GB 的库冻结约 5.8 分钟）；落在那之后、源库关闭之前，写静默丢失（候选库里没有）。

## 2. 目标

- **应用工作准入**：每个应用一个工作准入（平台原语，应用组合造）。请求发起、在应答之后继续的工作经它准入、按类计数；冻结关闭它（拒绝新的、中止可中止的类），在同一排空时限里等它排空。
- **冻结顺序**：先拒绝新请求、关闭工作准入，再在同一时限里等业务请求与应用工作排空，最后暂停后台句柄；超时以 `database-admission-drain-timeout` 失败（可重试），失败细节列出仍在途的类，源库重开。在途的 HTTP 启动照常认领。
- **MCP**：每次工具执行经准入（排空）；只读长轮询（`watch_task`）在冻结时中止、提前返回；MCP 的令牌审计在准入的工作里落库，与 REST 一样受源库写窗口约束。
- **webhook**：入站经准入（排空）。冻结期间端点查找等读照常，验证过的投递写进宿主级的持久暂存、答 200（`deferred`）；重开或切换之后由提供服务的应用按正常入站重放、按投递 id 去重——一条不丢、不重。
  入站与重放之后的通知经准入；准入关闭时不跑，持久投递由提供服务的应用的事件中心接手。
- **任务执行排空完整**：daemon 层中断（关机、会话暂停 / 关闭）时 `runScope` 等在途节点结算再返回；代理节点按 daemon 层中断的判据记 `interrupted`；工作区收尾经准入（准入关闭时留给持久的修剪认领）。
- **两处小漏**：collaboration 的事件中心消费者等 `events.observe` 写完（今天不等，切换之外也破坏声明的结算语义）；`resource-reverify` 在暂停时等完。
- **证据**：每类一个两个引擎的用例，以语句记录器断言“`frozen` 之后源库 0 条写”与用户可见的应答；一个真实的两库切换用例（可行性由设计门判定）。

## 3. 非目标（RFC-713，P1 第二批）

请求发起的长工作改走准入并定取消或交接：intent 轮次、澄清追问、变更叙述、设计辅助、使命驱动与终态观察、仓库批量导入、工作组延迟续跑、零散的分离写、MCP 运行时测试超出预算的轮次、统计标记；
development-automation 的持久重新唤醒；SQLite 冻结连接的 `query_only` 防线；切换之后即时回滚的进程内重建。托管部署从不在线切换，不涉及。

## 4. 能力影响清单

- 不关闭任何既有能力。
- 切换窗口内：`watch_task` 提前返回（只读）；新的 MCP 工具调用得到维护错误（今天新的 MCP 请求已得 503）；webhook 答 200 `deferred`、窗口之后才处理（今天答 200，写可能丢失或让切换失败）。
- 冻结窗口可能变长：排空要等在途的 MCP 工具、webhook 入站与节点结算（仍在同一个 30 秒时限内，超时可重试）。

## 5. 用户可见变化

切换窗口内的 MCP、webhook 与在跑任务的表现如 §4；切换之后，在跑任务的代理节点记 `interrupted`（与脚本节点一致，续跑从节点前快照重跑）；窗口内的写不再导致 `sqlite-source-mutated` 失败或静默丢失。

## 6. 验收标准

- **AC-1 应用工作准入**：准入、拒绝、中止、排空超时、重开、幂等关闭与按类计数的单元用例。
- **AC-2 冻结顺序与失败**：先拒新、关准入，再在同一时限里等请求与应用工作，最后暂停句柄；超时以 `database-admission-drain-timeout` 失败、列出在途的类，源库与准入重开；在途的 HTTP 启动照常认领。
- **AC-3 MCP**（两个引擎）：冻结时在途的写工具排空后，`frozen` 之后 0 条写；超出时限则切换失败可重试、源库重开；冻结中新的工具调用得维护错误；`watch_task` 提前返回；审计在排空之内。
- **AC-4 webhook**（两个引擎）：冻结中到达的投递答 200 `deferred`，`frozen` 之后 0 条写；重开或切到另一个应用之后恰好重放一次（一条投递、一个事件、一次触发），且不被重开之后的实时投递越过（同一 MR 流的顺序与到达顺序一致）；在途的通知排空；准入关闭时的通知由事件中心接手，恰好一次启动。
- **AC-5 任务执行**（两个引擎）：切换暂停时在跑的脚本与代理节点在暂停返回前结算（之后 0 条写），代理节点记 `interrupted`；工作区收尾不在冻结之后写。
- **AC-6**：collaboration 的消费者等写完；`resource-reverify` 在暂停时等完。
- **AC-7 AC-15**：plan §7.1“交接与停止”的本批证据（各类 0 写、一条不丢）；真实的两库切换用例（真实源应用与迁移准入，到达 `accepting-writes`；负对照以 `sqlite-source-mutated` 失败）。
- **AC-8**：推送后 exact SHA 的 GitHub Actions 全绿（他人引入的红按归因单列）。
