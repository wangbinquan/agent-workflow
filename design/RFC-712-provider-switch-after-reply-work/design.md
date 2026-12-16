# RFC-712 设计：提供方切换的冻结覆盖应答之后仍写库的工作（第一批）

路径相对 `packages/backend/src`，除非以 `tests/`、`design/` 或 `packages/` 开头。调研于 `436163708`（只读 subagent；“实测”为其在副本里两个引擎运行，“读码”为读源码，本会话复核了 §1 标★的条目）。

## 0. 本次裁定（按用户 2026-12-04 授权）

1. **分两批**。本 RFC 收每次切换都会碰到、或已实测复现的一批：工作准入原语与冻结步骤、MCP、webhook 与通知、任务执行的排空完整、两处小漏。请求发起的长工作（intent 轮次、澄清追问、变更叙述、设计辅助、
   使命驱动与终态观察、批量导入、工作组延迟续跑、零散分离写、运行时测试、统计标记）、development-automation 的持久重新唤醒、SQLite `query_only` 防线与切换后的进程内回滚归 RFC-713。
   两批都关闭之前 AC-15 不整体核销（RFC-294 D24）。合成一个 RFC 分两波会违反“先写完全部再集中验证”。
2. **应用工作准入按应用**（RFC-294 design §10.4“应用 / provider 会话”一行；RFC-706 的按应用先例）：机制在 `platform/background/applicationWork.ts`，合同类型在 `platform/contracts/applicationWork.ts`；
   `composeDaemonApplication` 每个应用造一次，必填地交给使用方；它是实例、不是模块状态（不进单例账本）。源与候选各一个——冻结的是源的那一个。
3. **冻结顺序**改为：拒绝新请求（阶段 `draining`）→ 关闭当前应用的工作准入（拒绝新的、中止可中止的类）→ 在同一时限里同时等业务请求与应用工作排空 → 暂停后台句柄 → `frozen`。
   今天先暂停、后排空，在途的 HTTP 启动因此撞上已暂停的认领门（I-15）；先排空请求与应用工作，它们就能照常完成（含认领），句柄随后由暂停排空。
4. **webhook 冻结期间暂存，不拒绝**。拒绝（503）让窗口内的投递丢失：发送方不自动重投，GitLab 对 4xx / 5xx 累计自动停用 hook，RFC-257 约定 5xx 只给真内部错误。暂存归 integration，宿主级（应用 home 下的目录，
   源与候选共享，与 RFC-698 的登录流程表同为“跨源与候选”）；重放由提供服务的应用的运行时句柄经正常入站做，按投递 id（`eventUuid`，迁移 0138 的部分唯一索引）去重。
5. **通知**经准入；准入关闭时不跑，持久投递由提供服务的应用的事件中心句柄接手（不加新机制）。
6. **任务执行**：只在 daemon 层中断（`isDaemonInterruptionAbortReason`）时让 `runScope` 等在途节点结算，用户取消保留硬短路；代理节点的持久状态用同一判据；工作区收尾经准入（不可中止；准入关闭时跳过，
   留给持久的修剪认领与 GC）。
7. **一份请求分类**：迁移准入与会话 HTTP 闸各有一份“控制请求”的判断（`databaseMigrationDaemonAdmission.ts:73-86`、`bootstrap/daemonSession.ts:110-123`），合成 system-operations 公开合同里的一份；
   `/webhooks/` 仍放行到处理器（由工作准入与暂存处理）。
8. **源库写窗口的合同**（`DatabaseSourceWriteWindow`，今天在 `modules/identity-access/application/ports/authPersistence.ts:162-169`）移到 `platform/contracts`：它已有 identity-access 之外的使用方，MCP 的审计也要用。
9. **排空时限共用一个**（`drainTimeoutMs`，默认 30 秒）；失败细节列出仍在途的业务请求数与按类的应用工作数（RFC-294 design §10.4“超时和未移交工作必须可观察”）。

## 1. 盘点（编号沿用调研）

**本批**

- ★**I-3 MCP 工具执行**：`POST /api/mcp` 只计到 `handleRequest` 交出响应头（`platform/mcp/server.ts:236-258`），工具经绑定的操作调用器在两层 HTTP 闸之外执行（`platform/operations/boundOperationInvoker.ts:1-7`）；
  53 个工具里按名 29 个写库；每次调用一条 `void deps.tokenCallAudit.record`（`server.ts:240`），不受写窗口约束（REST 的审计受，`src/server.ts:776-789`）；`watch_task` 只读、最长阻塞 240 秒、遵守 `ctx.signal`
  （`modules/task-execution/inbound/mcp/watchTask.ts:36-70`）。实测：插件安装挂起时冻结 0 毫秒完成，随后写 `plugins` 与 `token_audit`；原型把工具执行计入排空后 `frozen` 之后 0 条写（两个引擎）。
- ★**I-1 webhook 入站**：`POST /webhooks/:provider/:urlToken`（`modules/integration/inbound/http/webhookIngressRoutes.ts:68-105`）在冻结中不计不拒（实测）。被拒或忽略的投递也写 `webhook_deliveries`
  （`application/receiveCodeHostWebhook.ts:121-176`）；验证通过的写投递、验证、MR 控制效果、流状态、启动守卫、事件中心记录与结果（`verifiedWebhookIngress.ts:17-61`），并分离出 `void deps.events.nudge()`（无 `.catch`）、
  `void touchEndpointLastDelivery` 与通知。去重键：`eventUuid`（适配器的投递 id 头），被拒的行不占唯一索引位（`receiveCodeHostWebhook.ts:99-120`）。
- **I-2 入站与重放之后的通知**（`verifiedWebhookIngress.ts:46-54`；重放 `replayWebhookDelivery.ts:134-136`）：`runOneNotification` 以 60 秒租约认领投递、消费、结算（`modules/event-center/application/eventCenterService.ts:681-759`）；
  消费者派生触发、任务或数字员工启动。投递是持久行，未认领或租约过期的由事件中心句柄再投（调研读码，设计门复核）。
- ★**I-13 节点的中止路径**：`runScope` 在中止时“不排空在途的节点承诺”就返回（`engine/scope/runScope.ts:210-217`、`:342-350`），暂停的停止票据在 `settle` 时结算（`infrastructure/inMemoryTaskRuntimeRegistry.ts:93-107`）；
  脚本节点的终态与进程效应结算（`engine/node/script/runOneScriptAttempt.ts:195-216`）、代理节点的 `finishCall` 与 `node_runs` 更新（`application/taskAgentRun.ts:2164-2177`）、子调用进度在暂停返回之后才写。
- ★**代理节点的状态**：`taskAgentRun.ts:1610-1614`、`:2166-2168` 只把 `daemon-shutdown` 记成 `interrupted`；切换暂停的原因是 `provider-session-paused`（`application/providerBackground.ts:294-306`），
  会话关闭是 `task-execution-provider-session-closed`（`:315-321`），二者都在 `DAEMON_INTERRUPTION_ABORT_REASONS` 里（`packages/shared/src/lifecycle.ts:251-271`），脚本节点用的就是这个判据。
- **I-14 工作区收尾**：`settle` 之后才 `finalizeWorkspace`（`infrastructure/taskDriverRelease.ts:64-70`），写修剪认领行并移除 worktree；只涉及冻结前刚以修剪认领结束的任务；持久认领让 nudge 消费者或 GC 收尾。
- **I-15 认领顺序**：暂停先于请求排空，在途的 HTTP 启动提交 `pending` 任务后撞上已暂停的认领门（`application/launch/launchTask.ts:60-80`、`application/taskClaimGate.ts:31-38`）。
- **I-18**：`event-center.collaboration` 消费者不等 `events.observe`（`modules/collaboration/application/collaborationCommittedEventConsumers.ts:82-86`），调度器在写落地前就受理（`platform/events/committed/dispatcherWorker.ts:190-191`）。
- **I-19**：`resource-reverify` 是就绪后的分离步骤，只在 `beforeClose` 里等（`bootstrap/daemonLifecycleProgram.ts:61`、`:321-355`），暂停不等，写 `skills.version_state`。

**归 RFC-713**：I-4 intent 轮次、I-5 澄清追问、I-6 变更叙述、I-7 设计辅助、I-8 使命驱动、I-9 批量导入、I-10 工作组延迟续跑、I-11 零散分离写、I-12 终态观察（暂停写的 `interrupted` 触发它）、
I-16 运行时测试、I-17 统计标记；SQLite `query_only` 防线；切换后即时回滚不能在进程内重建 SQLite（`bootstrap/daemonStart.ts:376-380`）。

**已被冻结覆盖**（不改）：任务驱动（I-13、I-14 之外）、提供方循环、人工门续跑、已提交事件调度、提交后泵、请求内等待的评审 / 提问 / 澄清、REST 的插件安装、探测与包、蒸馏、进程洞察、数字员工、
webhook 终态控制、WebSocket（只读消息）、OIDC 回调（在 `/api/` 下）、认证的最近使用与 REST 审计（写窗口）、维护 Worker（排空或终止）。

## 2. 设计

### 2.1 应用工作准入（platform）

```ts
// platform/contracts/applicationWork.ts
export type ApplicationWorkKind = string // 例：'mcp-tool' | 'mcp-long-poll' | 'webhook-ingress' | 'event-notify' | 'workspace-finalization'
export interface ApplicationWork {
  /** 准入时运行 `work` 并返回其结果；准入关闭时不运行，返回 `{ admitted: false }`。`abortOnClose` 的工作在关闭时收到中止信号。 */
  run<T>(
    kind: ApplicationWorkKind,
    work: (signal: AbortSignal) => Promise<T>,
    options?: { abortOnClose?: boolean },
  ): Promise<ApplicationWorkOutcome<T>>
}
export type ApplicationWorkOutcome<T> =
  | { readonly admitted: true; readonly value: T }
  | { readonly admitted: false }
export interface ApplicationWorkControl {
  close(): void // 幂等：拒绝新的、中止 abortOnClose 的
  drain(
    deadline: number,
  ): Promise<
    | { readonly drained: true }
    | { readonly drained: false; readonly inFlight: Readonly<Record<string, number>> }
  >
  reopen(): void
  inFlight(): Readonly<Record<string, number>>
}
```

`createApplicationWork()`（`platform/background/applicationWork.ts`）返回 `{ work, control }`：工作的承诺失败照常传给调用方，计数在 `finally` 里减；`drain` 只等关闭之前准入的工作。

### 2.2 冻结步骤（system-operations 与 bootstrap）

- 迁移准入（`databaseMigrationDaemonAdmission.ts`，每次守护进程启动一个）的生命周期端口加 `closeApplicationWork()`、`drainApplicationWork(deadline)`、`reopenApplicationWork()`；会话控制器
  （`bootstrap/daemonProviderSession.ts`）转给当前会话，会话（`bootstrap/daemonProviderRuntimeSession.ts`）持有本应用的 `ApplicationWorkControl`，在写者、WebSocket 两对准入旁边成第三对；`resume` 重开它。
- `freezeAndDrain`：`draining` → `closeApplicationWork()` → `Promise.all([waitForBusinessDrain(deadline), drainApplicationWork(deadline)])` → `pauseBackgroundWriters` → `frozen`。超时抛
  `database-admission-drain-timeout`，消息与细节列出在途的业务请求数与按类的工作数；失败恢复：暂停之前失败只重开准入与阶段（不调句柄的 `resume`），暂停之后失败按今天的路径恢复源会话（`restoreOpenAfterFailedFreeze`）。
- 单一请求分类：`isDatabaseMaintenanceControlRequest`（system-operations `public/types`）替换两份副本，判据不变（`/api/database*`、`/api/health`、`/api/maintenance/status`、`/api/` 与 `/ws/` 之外）。

### 2.3 MCP（platform/mcp）

- MCP 传输必填 `work: ApplicationWork`（由 `src/server.ts` 交入）：每次工具执行 `work.run('mcp-tool', …)`；只读长轮询工具（今天只有 `watch_task`，由 task-execution 在工具声明里标出）用
  `work.run('mcp-long-poll', …, { abortOnClose: true })`，关闭时中止、按它既有的信号路径提前返回。未准入时工具返回维护错误（文案同 REST 的 `database-maintenance`）。
- 令牌审计在准入的工作里等写完（不再 `void`），并与 REST 一样只在写窗口打开时写（`DatabaseSourceWriteWindow`，§0 第 8 条）。

### 2.4 webhook 暂存与重放（integration）

- 入站命令（`receiveCodeHostWebhook`）拆成只读的准备（端点查找、限流、读体、取允许的头、解封密钥、验签）与记账两段。准备照常（冻结中也只读）；签名不对照今天答 401（冻结中不记拒绝行）；
  其余在 `work.run('webhook-ingress', …)` 里记账与处理。未准入时把准备好的投递 `{ endpointId, provider, urlToken, 允许的头, 体, receivedAt }` 原子地写进 `{appHome}/webhook-spool/<ulid>.json`
  （临时文件 + fsync + rename），答 200 `{ "status": "deferred" }`。重放经正常入站（重新准备与验签，结果照常记账）。
- 重放：integration 的运行时句柄 `webhook-spool-replay`（随应用的句柄启动、暂停时排空），启动时与之后每隔一段时间按文件名顺序把每条暂存经正常入站跑一遍，成功（含忽略、拒绝等记账的结果）后删除文件；入站抛错则保留、
  下次再试并记告警。去重靠 `eventUuid` 的唯一索引（崩在入站提交与删文件之间时第二次是重复）。
- 暂存目录在应用 home 下、源与候选共享；即时回滚（PostgreSQL 冻结、SQLite 重开）走同一条路。托管部署从不冻结，暂存永远为空。

### 2.5 通知（integration、event-center）

- 入站与重放之后的 `void deps.events.notify(…)` 改为 `void work.run('event-notify', () => deps.events.notify(…))`；未准入时不跑。`void deps.events.nudge()` 补 `.catch`。
- 前提（设计门复核）：未认领的持久投递由事件中心句柄再投；准入关闭时跳过的通知在提供服务的应用上恰好被消费一次。

### 2.6 任务执行

- `runScope`：中止原因属 daemon 层中断时，先等在途节点的承诺结算（它们各自的中止路径在子进程退出后落终态，受既有的 TERM → KILL 升级约束）再返回 `canceled`；用户取消保留硬短路。
- `taskAgentRun.ts` 的两处判据改为 `isDaemonInterruptionAbortReason`；错误信息按原因说明是 daemon 关机还是会话暂停 / 关闭。
- 工作区收尾经 `work.run('workspace-finalization', …)`；未准入时跳过（持久的修剪认领由 nudge 消费者或 GC 收尾）。
- 冻结顺序改变（§2.2）之后，在途的 HTTP 启动在暂停之前完成认领；认领门的暂停时机不变（仍在任务执行句柄的暂停里）。

### 2.7 两处小漏

- `collaborationCommittedEventConsumers.ts:82-86` 等 `events.observe`。
- 会话的暂停等就绪后分离的步骤（`resource-reverify`）完成再返回（今天只在 `beforeClose` 等）。

## 3. 测试策略

- **判据**：语句记录器（`tests/helpers/statementRecorder.ts`）从 `frozen` 记到放开并结算之后，断言 0 条 `insert` / `update` / `delete` / `replace`；两个引擎都可用（调研的探针已用）。
- **单元**：工作准入（准入、拒绝、中止、排空超时、重开、幂等关闭、按类计数、失败传播）；迁移准入的新步骤（顺序、超时细节、暂停之前与之后的失败恢复）；单一请求分类；`webhook-spool` 的原子写、顺序与删除。
- **两个引擎的行为用例**（真实 HTTP 应用经 `registerProviderHttpApplicationLifetime`，准入按监听器的方式包住；调研的探针为模板）：
  - MCP：写工具在排空中放开 → `frozen` 之后 0 写；超出时限 → 重试类失败、源重开；排空中新的调用 → 维护错误；`watch_task` 提前返回；审计在排空之内。
  - webhook：冻结中的投递 → 200 `deferred`、0 写、暂存一条；重开后重放 → 一条投递、一个事件、一次触发；换到另一个应用（同一 home）重放 → 同样恰好一次；崩在提交与删文件之间 → 去重。
  - 通知：在途的排空；准入关闭时跳过 → 事件中心句柄接手后恰好一次启动。
  - 任务执行：暂停时在跑的脚本与代理节点在暂停返回前结算、之后 0 写、代理节点记 `interrupted`；在途的 HTTP 启动照常认领；收尾在关闭后不写。
  - I-18、I-19 的等待。
- **真实两库切换**（若设计门判定可行）：在协调器的集成测试上接真实的源应用与准入，在冻结中注入 MCP 写、webhook 与在跑节点，断言到达 `accepting-writes`、目标库有排空的效果、没有 `sqlite-source-mutated`；
  负对照：关掉准入则复现丢写或 `sqlite-source-mutated`。
- **守卫**：MCP 传输与 webhook 入站的 `work` 必填；两份请求分类不得复活；本批的分离写（MCP 审计、通知、收尾）只经准入。

## 4. RFC-294 演进

- 原语在 platform/background（机制）与 platform/contracts（类型）；应用组合造实例、交给使用方——按应用的服务状态归实例（S20 的方向）。
- 冻结步骤归 system-operations（迁移准入）与 bootstrap（会话、控制器）；请求分类收成 system-operations 公开合同里的一份；`DatabaseSourceWriteWindow` 从 identity-access 的端口移到 platform 合同。
- webhook 暂存归 integration（inbound → application → infrastructure/local），宿主级；重放是 integration 的运行时句柄。
- 不新增跨 context 内部 import、不新增 facade；没有需要呈用户确认的偏离。

## 5. 偏离与余项

- 余项见 §1“归 RFC-713”；两批都关闭之前 AC-15 不整体核销。
- 冻结窗口里签名错的投递照常答 401，但不记拒绝行（今天会记一条 `rejected`）；端点停用、不支持的事件等照常暂存，重放时记成忽略。
