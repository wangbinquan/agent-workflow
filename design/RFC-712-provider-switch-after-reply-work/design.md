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
   **暂存非空时它是唯一的有序写者**（设计门 S1）：暂存里还有条目、或本应用有暂存写入在途时，验证过的投递也追加进暂存、答 `deferred`——否则重开之后的实时投递会越过暂存里更早的投递
   （MR 状态按到达顺序线性化，`verifiedWebhookDeliveryPersistence.ts:167`）。代价是一条始终记不了账的条目会挡住其后所有投递，故加上限：连续 5 次记不了账（内部错误、抛错、超长）的条目移进
   `webhook-spool/failed/` 并记错误日志，其后的照常重放；准入关闭造成的未记账不计次。
5. **通知**经准入；准入关闭时不跑，持久投递由提供服务的应用的事件中心句柄接手（不加新机制）。
6. **任务执行**：只在 daemon 层中断（`isDaemonInterruptionAbortReason`）时让 `runScope` 等在途节点结算，用户取消保留硬短路；代理节点的持久状态用同一判据；工作区收尾经准入（不可中止；准入关闭时跳过，
   留给持久的修剪认领与 GC）。
7. **一份请求分类**：迁移准入与会话 HTTP 闸各有一份“控制请求”的判断（`databaseMigrationDaemonAdmission.ts:73-86`、`bootstrap/daemonSession.ts:110-123`），合成 system-operations 公开合同里的一份；
   `/webhooks/` 仍放行到处理器（由工作准入与暂存处理）。
8. **源库写窗口的合同**（`DatabaseSourceWriteWindow`，今天在 `modules/identity-access/application/ports/authPersistence.ts:162-169`）移到 `platform/contracts`：它已有 identity-access 之外的使用方。
   MCP 的审计**不**用它（设计门 S2）：窗口从 `draining` 起就关，正是排空等工具的时候，用它会丢掉每个被排空调用的审计；准入本身就是窗口——准入的工作在 `frozen` 之前结束，被拒的工作不审计。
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
  `database-admission-drain-timeout`，消息与细节列出在途的业务请求数与按类的工作数；失败恢复：暂停之前失败只重开准入与阶段（`reopenAfterFailedDrain`；此时调 `resume` 会因“没有暂停”而以 `daemon-provider-session-operation-conflict` 失败、掩盖排空超时），暂停之后失败按今天的路径恢复源会话
  （`restoreOpenAfterFailedFreeze`，`resume` 重开准入）。会话持有准入作第三对：创建时关着（候选在 `openPostgresqlAdmission` → `resume` 之前不准入任何工作），暂停与关闭时关，`resume` 在句柄全部启动之后、
  WebSocket 与 HTTP 之间重开；排空期限是绝对时间，与 `Date.now()` 比。
- 单一请求分类：`isDatabaseMaintenanceControlRequest`（system-operations `public/types`）替换两份副本，判据不变（`/api/database*`、`/api/health`、`/api/maintenance/status`、`/api/` 与 `/ws/` 之外）。

### 2.3 MCP（platform/mcp）

- MCP 传输必填 `work: ApplicationWork`（由 `src/server.ts` 交入）：每次工具执行 `work.run('mcp-tool', …)`；只读长轮询工具（今天只有 `watch_task`，由 task-execution 在工具声明里标出）用
  `work.run('mcp-long-poll', …, { abortOnClose: true })`，关闭时中止、按它既有的信号路径提前返回。未准入时工具返回维护错误（文案同 REST 的 `database-maintenance`）。
- 令牌审计在准入的工作里等写完（不再 `void`），不受写窗口约束（§0 第 8 条）；审计写失败只记日志，不改变工具的应答（否则一次审计失败会变成失败的工具应答外加第二条审计）。
- `watch_task` 由它的 owner 在工具声明里标 `longPoll: true`；中止时返回最新快照与 `stillRunning: true`（与 240 秒上限同一形状），不报错。

### 2.4 webhook 暂存与重放（integration）

- 入站命令（`receiveCodeHostWebhook`）拆成只读的准备（端点查找、限流、读体、取允许的头、解封密钥、验签）与记账两段。准备照常（冻结中也只读）；签名不对照今天答 401（冻结中不记拒绝行）；
  其余在 `work.run('webhook-ingress', …)` 里记账与处理。未准入时把准备好的投递 `{ endpointId, provider, urlToken, 允许的头, 体, receivedAt }` 原子地写进 `{appHome}/webhook-spool/<ulid>.json`
  （点开头的临时文件以 `wx` 打开、fsync、rename、目录 fsync），答 200 `{ "status": "deferred" }`。重放经正常入站重新准备与验签，但不再过限流（到达时已计过，设计门 S3a），结果照常记账。
- 冻结期间的应答：未知令牌 404、限流 429、体超过 1 MiB 413、解封失败 500、签名不对 401（不记行），其余验证过的投递（含将被忽略的与非 JSON 的）一律 200 `deferred`；忽略类结果在重放时记账。
- 有序（§0 第 4 条）：`receive` 在暂存有条目或本应用有暂存写入在途时，验证过的投递追加进暂存、答 `deferred`；重放把暂存清空之后实时投递才直接记账。
- 重放：integration 的运行时句柄 `webhook-spool-replay`（随应用的句柄启动、暂停时排空，每秒一轮），按文件名顺序每条一次准入的工作（`webhook-spool-replay`）。记了账（接受含重复、忽略、非 JSON、签名不对、
  端点已删〔记告警后丢弃〕）才删除条目；限流、内部错误、超长、`deferred`（本轮中途准入关了）与抛错都不记账，条目保留、本轮停在这里，后面的不越过它（设计门 S3b）；连续 5 次记不了账的移进 `failed/`
  （§0 第 4 条）。去重靠 `eventUuid` 的唯一索引（崩在入站提交与删文件之间时第二次是重复）。读不出或格式不对的条目（外来写入、损坏）在 `list` 时就移进 `failed/`——留在原处它永远不会被重放，却让“有条目”一直为真、把所有实时投递都挡进暂存（实施时补，见 §7）。
- 暂存目录在应用 home 下、源与候选共享；即时回滚（PostgreSQL 冻结、SQLite 重开）走同一条路。托管部署从不冻结，暂存永远为空。

### 2.5 通知（integration、event-center）

- 入站与重放之后的 `void deps.events.notify(…)` 改为 `void work.run('event-notify', () => deps.events.notify(…))`；未准入时不跑。记账里另两处分离写——`deps.events.nudge()`（改观察者行）与
  `touchEndpointLastDelivery`（改 `webhook_endpoints`）——同样作为准入的分离工作并补 `.catch`（设计门 S4：只补 `.catch` 时排空可能先于它们结算）。
- 前提（设计门复核成立）：跳过的通知留下 `pending` 的 `event_deliveries` 行，提供服务的应用的事件中心句柄（每秒一轮、`resume` 时立即一轮）以比较交换认领，恰好投递一次（两个应用竞争时 1 次分派）。

### 2.6 任务执行

- `runScope`：中止原因属 daemon 层中断时，先等在途节点的承诺结算（含节点拒绝的路径；它们各自的中止路径在子进程退出后落终态，受既有的 TERM → KILL 升级约束）再返回 `canceled`；用户取消保留硬短路。
  daemon 关机也因此等在途节点的中止路径（仍在既有的 30 秒上限内）。
- `taskAgentRun.ts` 的两处判据改为 `isDaemonInterruptionAbortReason`；错误信息按原因说明是 daemon 关机还是会话暂停 / 关闭。
- 工作区收尾经 `work.run('workspace-finalization', …)`；未准入时跳过（持久的修剪认领由 nudge 消费者或 GC 收尾）。
- 冻结顺序改变（§2.2）之后，在途的 HTTP 启动在暂停之前完成认领；认领门的暂停时机不变（仍在任务执行句柄的暂停里）。

### 2.7 两处小漏

- `collaborationCommittedEventConsumers.ts:82-86` 等 `events.observe`。
- 会话的暂停等就绪后分离的步骤（`resource-reverify`）完成再返回（今天只在 `beforeClose` 等）；只等正在执行的，还在等 `whenActive` 的不等（否则托管部署的暂停会挂住）。

## 3. 测试策略

- **判据**：语句记录器（`tests/helpers/statementRecorder.ts`）从 `frozen` 记到放开并结算之后，断言 0 条 `insert` / `update` / `delete` / `replace`；两个引擎都可用（调研的探针已用）。
- **单元**：工作准入（准入、拒绝、中止、排空超时、重开、幂等关闭、按类计数、失败传播）；迁移准入的新步骤（顺序、超时细节、暂停之前与之后的失败恢复）；单一请求分类；`webhook-spool` 的原子写、顺序与删除。
- **两个引擎的行为用例**（真实 HTTP 应用经 `registerProviderHttpApplicationLifetime`，准入按监听器的方式包住；调研的探针为模板）：
  - MCP：写工具在排空中放开 → `frozen` 之后 0 写；超出时限 → 重试类失败、源重开；排空中新的调用 → 维护错误；`watch_task` 提前返回；审计在排空之内。
  - webhook：冻结中的投递 → 200 `deferred`、0 写、暂存一条；重开后重放 → 一条投递、一个事件、一次触发；换到另一个应用（同一 home）重放 → 同样恰好一次；崩在提交与删文件之间 → 去重。
  - 通知：在途的排空；准入关闭时跳过 → 事件中心句柄接手后恰好一次启动。
  - 任务执行：暂停时在跑的脚本与代理节点在暂停返回前结算、之后 0 写、代理节点记 `interrupted`；在途的 HTTP 启动照常认领（准入层）；收尾经准入由源码锁锁定（rfc359-w8 与守卫，实现门 N-3）。
  - I-18、I-19 的等待。
- **真实两库切换**（若设计门判定可行）：在协调器的集成测试上接真实的源应用与准入，在冻结中注入 MCP 写、webhook 与在跑节点，断言到达 `accepting-writes`、目标库有排空的效果、没有 `sqlite-source-mutated`；
  负对照：关掉准入则复现丢写或 `sqlite-source-mutated`。
- **设计门补的用例**：S1 的有序（实时 MR 打开 → 冻结 → 关闭进暂存 → 重开 → 再打开的实时投递排在暂存之后 → 流的终态是打开）；连续记不了账的条目移进 `failed/`、其后的照常重放；暂存写的原子性
  （写到一半失败时 `list` 与“有条目”都看不见它，设计门 M07 原本无人抓）；MCP 审计在应答之前落库（行为用例，M03 原本只有守卫抓）；审计写失败不改变工具应答。
- **真实两库切换**（设计门已写，`tests/rfc712-real-provider-switch.integration.test.ts`，约 5 秒；RFC-627 的不变量要求纯 PostgreSQL 的门控套件属迁移层或 `test-backend-postgresql`，与它所仿的协调器集成用例同放迁移层——完整档的每次推送都跑）：真实协调器路径、真实 SQLite 源应用、真实迁移准入，到达 `accepting-writes`、排空的插件与审计行在目标库、
  冻结窗口的 webhook 进暂存、冻结期间源库 0 写；负对照（准入不关不排）以 `source-integrity / sqlite-source-mutated.data-version` 失败
  （2026-12-22 起，在途工具在源快照取得之后才放行，并且是这一例唯一的写者：此前源一冻结就放行，机器忙时写可能赶在快照之前、照常被复制，对照什么也没证明）。候选侧重放由同库两个应用的用例覆盖。
- **守卫**：MCP 传输与 webhook 入站的 `work` 必填；两份请求分类不得复活；本批的分离写（MCP 审计、通知、`nudge`、端点最近投递、收尾）只经准入。

## 4. RFC-294 演进

- 原语在 platform/background（机制）与 platform/contracts（类型）；应用组合造实例、交给使用方——按应用的服务状态归实例（S20 的方向）。
- 冻结步骤归 system-operations（迁移准入）与 bootstrap（会话、控制器）；请求分类收成 system-operations 公开合同里的一份；`DatabaseSourceWriteWindow` 从 identity-access 的端口移到 platform 合同。
- webhook 暂存归 integration（inbound → application → infrastructure/local），宿主级；重放是 integration 的运行时句柄。
- 不新增跨 context 内部 import、不新增 facade；没有需要呈用户确认的偏离。

## 5. 偏离与余项

- 余项见 §1“归 RFC-713”；两批都关闭之前 AC-15 不整体核销。
- 冻结窗口里签名错的投递照常答 401，但不记拒绝行（今天会记一条 `rejected`）；端点停用、不支持的事件等照常暂存，重放时记成忽略；验证过但非 JSON 的投递答 200 `deferred`（开着时是 400），
  重放时记成 `ignored / parse-failed`；暂存投递的 `received_at` 是重放时间；`rejected` 与 `failed` 行不占去重索引位（迁移 0138:61-62），没有投递 id 头的投递不去重。
- 冻结时排空中结束的任务跳过工作区收尾（准入已关）：接管后候选的启动步骤 `workspace-maintenance-recovery` 收尾，源重开时等 nudge 消费者或下次启动。
- 后台写者在排空期间（至多 30 秒）照常跑：其间由定时或 webhook 派生的启动会被创建、随后被暂停中断（任务可续跑）；以前暂停在先，它们不会被启动。
- 提供方切换的暂停仍无上限（只有 `daemon-shutdown` 有，`daemonProviderRuntimeSession.ts:288`），本 RFC 让它等节点结算；实践中节点在 TERM → KILL 内结算（设计门实测捕获 TERM 的节点 0.7～0.8 秒），
  杀不掉的子进程走既有的 `childUnkillable → interrupted`。暂停若永不返回，准入停在 `draining`（业务请求一律 503）直到重启——残余风险，按剩余期限给暂停设上限并以可重试失败收场留作 RFC-713 的一项。
- 重放句柄在托管部署上也注册（每秒一次空目录读取）：托管从不冻结，暂存总为空；不为它加装配期的部署分支。
- 排空超时的在途细节（各类的数目）在错误信息与守护进程日志里；迁移操作存下的失败只有类别与细节码（`databaseMigrationRunner.ts:683-693`），设置页看不到在途的类（实现门 N-2）——留给 RFC-713 与失败展示一并处理。

## 6. 设计门（2026-12-16；派生只读 subagent，只审功能；在 `6cc99293b` 上整批模拟）

- **结论**：通过，4 条应改、9 条细项；不需要重新设计。模拟（81 个文件 +3,594 / −322，`rfc712-gate-sim.patch`，在 `6cc99293b` 上干净施加）在两个引擎上让每一类写都不再落到冻结的源库；真实的 SQLite →
  PostgreSQL 切换（真实源应用）走完，去掉准入则以 `sqlite-source-mutated` 失败；27 个计划的变异抓到 26 个（加 M28），漏的是 M07（暂存写的原子性）。
- **应改**（已并入 §0、§2、§3）：S1 暂存重放会让 MR 流乱序（实测：实时打开 → 冻结 → 关闭进暂存 → 重开 → 实时再打开记成第 2 版 → 重放把关闭记成第 3 版，流终态 `closed@3` 并生成 `fence-closed`，
  而代码主机最后的事件是再打开）→ 暂存非空时它是唯一的有序写者（另加连续 5 次记不了账移进 `failed/` 的上限，否则一条毒条目会挡住其后所有投递）；S2 MCP 审计受写窗口约束会丢掉每个被排空调用的审计
  （变异 M28 实测）→ 在准入的工作里无条件写；S3 重放再过一次限流会把冻结里攒下的投递变成 429，而限流、内部错误、`deferred` 都不记账、删掉就丢 → 重放跳过限流、只在记了账之后删除、否则保留并停本轮；
  S4 `nudge` 与端点最近投递两处分离写不在排空里 → 作为准入的分离工作。
- **细项**（并入 §2、§5）：暂停无上限的残余风险；`watch_task` 中止时返回 `stillRunning` 而不报错；审计写失败只记日志；§5 的偏离补全（非 JSON 答 `deferred`、`received_at`、`rejected` 不去重、无投递 id 不去重）；
  测试缺口（M07、M03 只有守卫）；收尾在关闭期间跳过的去向；排空期间后台写者照跑；排空期限按墙钟；真实切换用例的分层（模拟放在核心层；它所仿的协调器集成用例在迁移层——实施时按 RFC-627 的不变量移到迁移层，§7）与托管上的重放句柄。
- **落位与门**（模拟实测）：tsgo、ESLint、prettier、`lint:promises`、depcheck（5,121 → 5,128 个模块）通过；`architecture-report --gates` 的 59 个门计数不变、value-SCC 仍空（+1 后台作业、+7 个文件、
  +1 公开面、+3 个改写入口）；单例普查与账本通过（原语不加模块状态）；池重新生成（只读 830 → 828）；guard-manifest 497 → 498（`rfc712-application-work-guard`）；`tests/architecture/` 150 个文件 1,554 / 0
  （分离 promise 的账本 14 → 12）。
- **行为**：切换之外两个引擎对 HEAD 只有预期的差异——会话暂停 / 关闭下代理节点记 `interrupted`、MCP 应答多等几毫秒的审计写、collaboration 的 `observe` 失败改为重投、`nudge` 失败记日志而不是未处理的拒绝、
  被中止的 `watch_task` 返回 `stillRunning`、关机等在途节点的中止路径（30 秒上限内）；用户取消不变。切换中（两个引擎）：MCP 写在排空中放开 → 约 200 毫秒后 `frozen`、之后 0 写；超时 → `{business: 0,
applicationWork: {mcp-tool: 1}}` 的可重试失败、源重开；webhook → 200 `deferred`、0 写、重放 1 条投递 1 次分派；两个脚本节点 → 冻结 686 / 783 毫秒、都 `interrupted`、0 写（HEAD 上冻结之后仍有属主行更新）。
- **模拟相对设计的偏离**（采纳）：S2～S4 如上；长轮询中止返回 `stillRunning`；审计失败记日志；重放每条一次准入的工作、每秒一轮的后台作业；会话暴露三个方法而不是控制对象；`beforePause` 只等正在执行的分离步骤；
  请求分类在 `system-operations/domain/maintenanceControlRequest.ts`、经 `public/types` 转出；I-15（在途的 HTTP 启动照常认领）只在准入层验证；真实切换用例只覆盖源侧。

## 7. 集中验证（2026-12-16；按 RFC-294 plan §0 第 7 条在共享 main 的工作树上，不建临时副本）

- **实施**：设计门的整批补丁（81 个文件）落在共享工作树上（`44aa0c9a1` 之上，与其他会话的在制改动不相交）。补上 S1（`receive` 在暂存有条目或本应用有暂存写入在途时追加进暂存；端口加 `hasEntries`、`quarantine`）、
  连续 5 次记不了账移进 `failed/`、`list` 把读不出或格式不对的条目移进 `failed/`（否则“有条目”永真，挡住全部实时投递——实施时发现，§2.4）、本地暂存的文件系统测试接缝。新测试：S1 的有序（含暂存写入在途）、
  隔离的三种情形（连续失败、抛错计次与清零、准入关闭不计次）、写到一半失败时看不见（M07）、`rfc712-mcp-tool-execution`（审计在应答之前落库、准入计数到审计写完、审计失败不改应答、准入关闭时不跑不审计；M03）。
  guard-manifest 里门改过的三个守卫（rfc202、rfc644、rfc672）行数随改。
- **静态**：tsgo、改动的 81 个文件 ESLint `--max-warnings 0`、prettier、`lint:promises`、depcheck（5,128 个模块 0 违例）、池同步（只读 828、语料簇 181、应用 1,441）、guard-manifest 498 行行数与 `wc -l` 相符，都过。
- **后端全量**（SQLite，`--isolate --randomize`，三块加两个内存重的架构文件，清单取自文件系统）：3,372 个文件 29,162 过 / 144 跳 / **4 败**，都是本 RFC 的缺陷（设计门只跑了相关文件）：
  ① `test-suite-policy` 的跳过账本没登记真实切换用例的 `skip` → 登记（与协调器集成用例同一选择）；② RFC-627 的分层不变量：纯 PostgreSQL 的门控套件须属迁移层或 `test-backend-postgresql` → 真实切换用例移到迁移层
  （`MIGRATION_TIER_PATTERNS`，与它所仿的协调器集成用例同层；完整档每次推送都跑）；③ `rfc395-w0-history-contracts` 锁定 `composeProviderAppComposition({` 的第一个参数是 `historyRestrictions` → 新参数排在其后；
  ④ `rfc359-w8-runtime-participants-conformance` 锁定公共收尾的接线 → 改为锁准入里的收尾（仍恰好一处；复跑时又暴露同一用例里的计数断言，一并改）。修复后复跑这四个文件与 `tests/architecture/`、分层与 RFC-712 的套件
  共 164 个文件，再复跑四个文件 34 / 0；真实 home 无残留。没有用重跑掩盖失败。
- **PostgreSQL**（两个引擎，75 个文件 1,333 / 0，其中 PostgreSQL 用例 552 个，0 跳过）：改动的测试里带提供方矩阵的、全部 RFC-712 测试（含真实的两库切换：正向 4.6 秒到达 `accepting-writes`，负对照 0.8 秒以
  `sqlite-source-mutated` 失败）、rfc349 的准入 / 会话 / 路由 / 交接套件、MCP 与 webhook / 事件中心的提供方矩阵套件、RFC-685 / 686 / 687 / 692 / 694 的黄金、RFC-697～711 的两个应用的测试与启动测试。

## 8. 实现门（2026-12-16；派生只读 subagent，只审功能；按路径审冻结的候选补丁，基线为 `44aa0c9a1`）

- **结论**：通过，3 条应改与 6 条细项；主树与冻结的候选补丁逐字相同。
  - **S-1 `watch_task` 在读进行中准入关闭时仍继续轮询**：真实的 sleep 给已中止的信号加 `abort` 监听（永不触发），下一次睡前也不查 `signal.aborted`——冻结在 `taskGet` 读或心跳进行中关闭准入时，watch 睡满 2 秒并
    继续轮询到 240 秒上限，排空撞 30 秒期限，切换以 `{mcp-long-poll: 1}` 的可重试失败收场（经真实 MCP 传输实测：关闭后 5 秒仍未排空，读次数 2 → 4），违反 AC-3；既有用例依赖第一次读在 300 毫秒内完成，也是潜在的不稳定。
    **修补**：sleep 遇已中止的信号立即拒绝，睡前已中止就按上限的形状返回；`rfc712-mcp-tool-execution` 加回归用例。
  - **S-2 暂存条目的 id 在 `await fs.mkdir` 之后才取**：S1 把实时投递挡到在途写入之后，但在途写入还在 `mkdir` 里时，实时投递可能拿到更小的 id——两个引擎实测（关闭的写入卡在 `mkdir`）流终态 `closed@3`（应为
    `open@3`）；卡在 `open`（取 id 之后）则顺序正确；内存暂存在写入开始就取 id，掩盖了它。**修补**：在第一个 `await` 之前取 id；加回归用例。
  - **S-3 七个变异在所有 CI 层都活下来**：M32（准入关闭的一轮被计次——“准入关闭不计次”的用例用的是 `replaySpooled` 永远不会返回的 `deferred`，真实路径 `webhookSpoolReplay.ts:105` 没人测）、M33b（JSON 合法但
    形状不对的条目被跳过而不是移开，`hasEntries` 永真）、M41 / M47（会话拿到应用的准入、重放句柄调 `replay()` 两处接线无测试）、M44b / M45 / M45b（`nudge` 与最近投递换个写法就能逃出准入，守卫的锚点只认原写法）。
    **修补**：行为用例（关闭的轮次永不计次、格式不对的条目移开、分离效应开着时被计数而关着时跳过）与 daemon 接线的源码锁；七个都由推送 CI 的文件抓到。
  - **细项**：N-1 写窗口合同的注释说 MCP 审计读它（实际不读，§0 第 8 条）——订正；N-2 排空超时的在途细节只在错误信息与日志里——记作余项（§5）；N-3“收尾在关闭后不写”只有源码锁——§3 措辞订正；
    N-4 通知用例在 50 毫秒的固定等待后断言恰好 `{event-notify: 1}`，负载下准入的最近投递写可能还在途——改为等到只剩被挡住的通知；N-5 暂存写失败留下临时文件，而且暂存目录读不出时每个验证过的实时投递都变成 500
    （开着时也是；HEAD 上不读这个目录）——写失败时删临时文件，`hasEntries` 读不出时记日志并直接记账（读不出的内容也列不出来重放，越不过谁）；N-6 真实切换用例会删除重建 URL 里的数据库，不能对同一个库并发跑
    （CI 每个 worker 一个库）——测试头注释写明。
- **行为**：切换之外两个引擎与 HEAD 的差分记录逐行相同（MCP 9 次调用，含冲突、无权、校验、不存在与 `watch_task`，及其 `token_audit` 行与快照；webhook 13 种判定与手工重放，及其投递行与流版本、事件投递、端点最近投递、
  分派数）；回归集两个引擎 74 个文件 1,290 / 0（含 685 / 686 / 687 / 692 / 694 的黄金 263 例，夹具未动）；预期的差异逐项确认。切换中（两个引擎）：设计门的各场景照旧；新探针——S1 跨重开与跨接管、写入在途于 `open`、
  记不了账的条目（第 5 轮移开，其后的各重放一次，之后的实时投递直接记账）、读不出的条目、冻结中重复的投递 id——都过；写入在途于 `mkdir` 的两例失败即 S-2，修补后 16 / 0。冻结的源库上 0 写、无丢失、无重复。
- **落位与门**：每个应用一个 `createApplicationWork()`（`daemonApplication.ts:418`），到达 MCP、入站、通知 / `nudge` / 最近投递、手工重放、暂存重放、收尾、运行时会话（第三对）、控制器与迁移准入；冻结顺序与两段恢复
  同 §2.2；单一分类。`architecture-report --gates` 门计数与 value-SCC 不变（+1 后台作业、+7 个文件、+1 公开面、+3 改写入口）；tsgo、ESLint、prettier、`lint:promises`、depcheck、池、guard-manifest
  498 行与 `wc -l` 相符；普查、账本与分层 17 个文件 427 / 0。
- **变异**：SQLite 推送集上 59 个，52 个被抓、7 个活下来（S-3）；没有一个需要 PostgreSQL、迁移层或夜间才抓得到；补丁之后 7 个都由推送 CI 的文件抓到。
- **确定性**：6 个行为文件加真实切换在负载下（3 个并发运行加 4 个占满 CPU 的进程，10 核负载约 11）两个引擎重复 15 次 1,110 / 0；真实切换正向 4.9～6.6 秒到达 `accepting-writes`，负对照 15 / 15 以
  `sqlite-source-mutated` 失败。
- **修补与复验**（本会话，共享 main）：施加实现门的补丁（7 个文件 +278 / −7：S-1、S-2、S-3、N-1，guard-manifest 随改）；N-4、N-5、N-6 本会话修（N-5 加两条用例）。按 RFC-294 plan §0 第 7 条复跑 `tests/architecture/` 全部、扫测试树的守卫、RFC-712 的全部测试、webhook / MCP / watch / rfc349 套件与集中验证时失败过的四个文件，共 419 个文件（SQLite，`--isolate --randomize`）3,364 过 / 19 跳 / 0 败，真实 home 无残留；PostgreSQL（两个引擎）75 个文件 1,341 / 0（其中 PostgreSQL 用例 552 个，0 跳过）；tsgo、ESLint、prettier、`lint:promises`、池都过，guard-manifest 498 行与 `wc -l` 相符。

## 9. CI 与 AC-15 的证据（2026-12-16）

- **CI**：exact SHA `da651cdf` 的主 CI run 49859283147（完整档）第 1 次尝试**红**——25 个作业通过（后端四分片、迁移 7 / 8 个分片、真实 PostgreSQL、前端两分片、lint / 类型检查 / 格式、静态检查、ubuntu 与 windows 的二进制构建、Playwright e2e ubuntu 四分片与 windows 两分片）、3 个按档跳过、1 个失败、1 个取消，汇总作业 `CI required` 随之红。**都不归本 RFC**：迁移分片 5/8 的 `rfc602-code-history-index-upgrade`〔postgresql〕“version 3 upgrades to head…”超出 60 秒用例时限（61.4 秒；同文件 version 2 用了 43.4 秒，整文件 154.5 秒，计时表记 121 秒——runner 慢约 28%；其后“RFC-395 fixture connection is closed”是超时的连带），该用例的静态导入闭包（261 个后端文件）与本提交改动的 82 个后端文件无交集，属 `docs/audit-backlog.md` 环境性红格里“PostgreSQL / macOS 的时限类”；macOS Playwright e2e 没分到 runner（0 步、空 runner 名，17:27:37 排队、17:42:38 取消，整 15 分钟），属“macOS 作业没分到 runner”一类——两类的 owner 都未指定（RFC-294 review R31），已记入该条。未重跑、不以重跑转绿为据。本 RFC 的真实两库切换用例在迁移层通过（正向 7.1 秒、负对照 1.7 秒）。同 SHA 的 windows-platform run 49859283029、integration-opencode run 49859282666 与推送触发的 maintenance-soak-nightly run 49859282537 通过。**后继证据**（不是本提交的 CI，按 CLAUDE.md 标明）：`4e4d2f02`（`da651cdf` 的子提交，只改 7 个文档，代码逐字保留）的主 CI run 49864298926（完整档）第 1 次尝试 26 个作业通过、3 个按档跳过——后端四分片、迁移八分片（含 5/8）、真实 PostgreSQL 全过；只有 macOS Playwright e2e 再次没分到 runner（0 步取消，环境类），汇总作业随之红。
- **AC-15**（RFC-294 plan §7.1）：
  - 交接与停止（本批）：冻结之后源库 0 写——MCP 工具与审计排空、`watch_task` 提前返回；webhook 冻结中暂存，重开或接管之后恰好一次、按到达顺序重放（S1，含写入在途）；通知排空或交给事件中心恰好一次；脚本与代理节点在暂停返回前结算并记
    `interrupted`；收尾经准入（两个引擎的行为用例，`rfc712-provider-switch-after-reply-work` 等）。真实的两库切换到达 `accepting-writes`，负对照以 `sqlite-source-mutated` 失败（`rfc712-real-provider-switch`，迁移层）。
  - 切库后失败：不在本批——第二批 RFC-713（连同切换之后即时回滚的进程内重建）。
  - **缺口**：请求发起的长工作（RFC-713）；排空超时的在途细节不进存下的失败（实现门 N-2）；提供方切换的暂停无上限（§5）。在它们关闭之前 AC-15 不整体核销（RFC-294 D24）。
