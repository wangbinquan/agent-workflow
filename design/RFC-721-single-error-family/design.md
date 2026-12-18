# RFC-721 设计：错误单一家族，platform 的 http / errors 去业务词

落点：identity-access 的 `domain/`（`UserAccessError` 入族）与 `inbound/http/`（删映射器）；task-execution 的 `domain/`（迁移拒绝的转译）、`infrastructure/`（两处调用点）
与 `inbound/http/`（启动表单解析、精确路径挂载的声明）；resource-catalog 的 `domain/`（`SkillQuarantinedError`）；`platform/http`、`platform/errors`、`platform/operations`
只留机制（RFC-294 design §3 的 platform 规则、§4.4 的错误合同）；`server.ts` 只把 owner 的声明交给覆盖检查。不新增上下文边。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **W9-C2 逐条裁定**（调研：只读 subagent，HEAD `431af5226`；本会话复核了标 ✓ 的证据）。“做”的分三步：第一步本 RFC；第二步“任务命令的余项带上下文”（第 2、5、8 项的一半）；
   第三步“恢复记录发起请求”（第 13 项）。第二、三步各自立 RFC；第三步与前两步无依赖，第二步排在第一步之后（两者都可能动 `taskRoutes.ts`）。

   | #   | 项                                                                               | 裁定                                              | 理由（可复核）                                                                                                                                                                                                                                                                                                                           | 重开条件                                     |
   | --- | -------------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
   | 1   | 驱动在命令返回后写的事件带 id                                                    | 不做                                              | `committed_events` 的 `correlation_ref` / `causation_ref` 只写不读 ✓（读只按生产者、类型、时间与 `operation_ref`：`platform/events/committed/committedEventReads.ts`）；精确实现要给 `task_execution_intents` 加列（两个引擎的 schema 版本），意图载荷参与请求哈希不能放 id；链路已可经聚合 id 与续跑 generation 的 `operation_ref` 追溯 | 出现第一个读这两列的功能                     |
   | 2   | 命令失败路径上的写带 id                                                          | 做（第二步）                                      | 写发生在命令自己的调用里（`retryNode.ts` 两处），上下文就在作用域内                                                                                                                                                                                                                                                                      | —                                            |
   | 3   | 子任务 / 调用、定时、webhook、事件自动化的启动带 id                              | 不做                                              | 来源已落在 `task_launch_contexts`（`launch_origin`、`scheduled_task_id`、`webhook_fire_id`、`event_delivery_id`、`parent_node_run_id` 等）；委托上下文的 causation 约定未定义；无读者                                                                                                                                                    | 出现跨启动的追溯需求或读者                   |
   | 4   | 查询的 `QueryContext`                                                            | 不做                                              | 查询不写事件、不写逐次日志；design §4.2 只要求按 actor 过滤的投影                                                                                                                                                                                                                                                                        | 出现查询审计或逐次日志的需求                 |
   | 5   | 修复、删除等其余命令                                                             | 任务的修复与删除做（第二步）；其余不做            | 只有 task-execution 与 collaboration 产生提交事件；其余模块的命令没有可带 id 的写                                                                                                                                                                                                                                                        | 其他模块开始产生提交事件                     |
   | 6   | 入站请求 id 头                                                                   | 不做                                              | 没有客户端发送或读取；直接上下文的 correlation = operation id 有用例钉住；design §12 只规定“有则映射到哪”                                                                                                                                                                                                                                | 出现发送请求 id 的客户端或代理               |
   | 7   | `causation_ref` 的索引                                                           | 不做                                              | 无人按它读 ✓                                                                                                                                                                                                                                                                                                                             | 随第 1、3 项的读者                           |
   | 8   | collaboration 与工作组任务房的 `correlationRef` 收敛                             | 任务房一半做（第二步）；collaboration 一半不做    | 任务房每次调用新铸事件组、无重放；collaboration 的决定写入可重放、可认领恢复的日志，日志表没有关联列，而重放要求逐字节相同的再追加                                                                                                                                                                                                       | collaboration 的操作日志加关联列，或出现读者 |
   | 9   | `UserAccessError` 并入 `DomainError`                                             | 做（本 RFC）                                      | AC-4 只许一份错误实现；今天 platform 两处鸭子识别 ✓，同一账号错误在 HTTP 与启动守卫里给出不同的码（F7）                                                                                                                                                                                                                                  | —                                            |
   | 10  | 启用 `stale` 类别                                                                | 不做                                              | 无构造点；与 `conflict` 同为 409、同一公开码 `conflict`；若映射到 `resource-operation-stale`，只声明 `conflict` 的操作会由 409 变 500                                                                                                                                                                                                    | 出现要区分 stale 与 conflict 的客户端        |
   | 11  | S21 交来的五处（a 挂载豁免、b 启动表单、c 非法迁移、d 资源联合、e 技能隔离错误） | 做（本 RFC）                                      | 只在 owner 那里有意义 ✓；第六处（路由观测的共享类型）归 run-observability，不在 W9-C2                                                                                                                                                                                                                                                    | —                                            |
   | 12  | logger / metrics / audit 端口                                                    | 不做                                              | `Logger` 是 RFC-604 认可的合同接口；日志与恢复计数是登记的进程级例外；审计表各归 owner（platform 已有的窄审计端口只有 MCP 令牌调用审计 `McpTokenCallAudit`，`platform/mcp/server.ts`）；没有共享端口的使用者                                                                                                                             | 出现跨模块的审计或指标使用者                 |
   | 13  | 恢复操作记录发起请求（RFC-715 交来，AC-17 的一半）                               | 做（第三步）                                      | 备份已记 `requestId`，恢复日志没有                                                                                                                                                                                                                                                                                                       | —                                            |
   | 14  | RFC-698 的 M02 断言（S20 交来，只改测试）                                        | 留给下一个改会话装配或 identity-access 组合的 RFC | 第一～三步都不碰那些文件                                                                                                                                                                                                                                                                                                                 | 同左                                         |

   W9-C2 的退出门：第一～三步各自的退出门成立；上表写入 RFC-294 plan §4.6（每个“不做”带重开条件）。

2. **`UserAccessError` 入族**：`identity-access/domain/userAccessError.ts` 的类改为 `extends DomainError`，构造签名不变（39 个构造点不动），类别即 `kind`，`kind` 保留给既有的识别点
   （`updateUserAccess.ts`、`syncOidcProfile.ts`、`oidcIdentityCrossContext.ts`、`userAccessPersistence.ts` 的 `instanceof UserAccessError`）。随之：
   - `platform/http/errorResponse.ts` 删去账号错误一支（领域错误一支已给出同一状态与同一 `{ ok, code, message, details? }`：`toPayload` 与 `httpStatusOf` 按类别查同一张表 ✓）；
   - `platform/operations/invoke.ts` 的 `declaredErrorCode`：领域错误一支已覆盖账号错误；按 `kind` 识别的一支**保留**、改用中性的名字与注释——`CrewStationApiError` 也带自由取值的 `kind`，
     今天它的 `kind` 恰为四个类别名之一时走这一支，删掉会让这些情形改按状态判别；
   - identity-access 的两个映射器（`authRoutes.ts` 的 `accessCall`、`userRoutes.ts` 的 `mapUserAccessError`）只是把它换成同码、同消息、同 details 的 `DomainError` 子类，删去；
   - `oidcIdentityCrossContext.ts:379-385` 的 `identityAccessDomainError` **保留**：OIDC 写把 validation / forbidden 两类映射成 409，不是同类换算（设计门）；
   - 错误对象多一个自有的 `category` 属性、键序随之变化；没有地方序列化它（设计门）。
3. **节点运行的非法迁移在 owner 处转译**：共享状态机（`packages/shared/src/lifecycle.ts` 的 `nextNodeRunStatus`）抛普通 `Error` 的 `IllegalNodeRunTransition`；task-execution 只有两处调用它
   ✓（`infrastructure/nodeRunLifecycleTransition.ts:118`、`infrastructure/nodeRunLifecyclePersistence.ts:198`）。两处改调 task-execution `domain/` 的一个转译函数：
   捕获 `IllegalNodeRunTransition`，抛 `ValidationError('illegal-node-run-transition', 原消息)`，其余错误原样抛出。今天 HTTP 答的正是 validation 类别、无 details 的同一响应体 ✓；
   三处按码识别的捕获（`resolveSchedulerRunRow.ts`、`wrapperRunLedger.ts`、`runScope.ts`）只读 `code` ✓，不受影响。`errorResponse.ts` 删去这一支。共享包不改。
   转译后的错误是 `ValidationError`，不再带共享类的 `from` / `eventKind` 属性（无读者）；转译函数落在 `modules/task-execution/domain/nodeRunTransitionRefusal.ts`（`nodeRunTransitionTarget`），G3 检查只有它调用共享状态机。
4. **启动表单解析归 task-execution**：`platform/http/multipartLaunch.ts`（解析与五个 `task-multipart-*` 码）移到 `modules/task-execution/inbound/http/multipartLaunch.ts`；
   导入方恰是 task-execution 的 `composition/taskRouteOperations.ts` 与 `inbound/http/agentTaskLaunchRoutes.ts` ✓。
5. **精确路径挂载由 owner 声明**：`EXEMPT_MOUNTS` 只留 platform 自己的 `*`（SPA 兜底）与 `/api/mcp`（MCP 传输）。`registerRouteMiddleware(app, path, handler, { exactPathReason })`：
   理由非空、路径是 `/api/` 下的精确路径，在登记时检查；声明存在既有的按 app 的中间件表（`platform/operations/boundOperationInvoker.ts` 的 `MIDDLEWARE_BY_APP`，已登记的单例例外，普查不变），
   `declaredExactPathMiddleware(app)` 读出，`server.ts` 交给 `assertRouteMetaCoverage(routes, declared)`。声明只放行该路径的 `ALL` 一行（今天 `EXEMPT_MOUNTS` 按路径放行所有方法，
   `routeRegistry.ts:552`）；未声明的 `/api/` 精确路径 ALL 挂载仍让启动失败，提示文字改为点名 `registerRouteMiddleware`。task-execution 挂 `/api/tasks/:id` 时给出理由。
   不改为在各路由里做可见性检查：可见性中间件今天先于路由门运行，那样会改变 404 与 403 的先后（设计门）。
6. **资源联合交给调用方**：`staleConflictError(resource: string, …)`；码、`resource` 字段与 details 不变（44 个调用点传的仍是原来的字面量）。
7. **`SkillQuarantinedError` 归 resource-catalog**：移到 `modules/resource-catalog/domain/`；生产里唯一的使用读它的 `code` ✓（`taskExecutionResourceSnapshots.ts:327`）。
8. **删去没有调用方的第二套映射**：`platform/errors/publicError.ts` 的 `toPublicError`、`PublicErrorDTO` 与只为它们存在的 `PublicErrorDetailMap` 和五个私有助手（生产无调用方 ✓；`PublicErrorCode` 与其定义表 `invoke.ts` 仍在用，保留）；RFC-294 design §4.4 的“唯一的 public 映射是 `toPublicError`，由 HTTP / MCP / WS 映射”按代码改写（类别 → 状态一张表，HTTP 与 MCP 两个入站适配器按它换算；WebSocket 不映射错误），按 plan §0 第 12 条就地登记。
9. **退出门（可判定，各带会红的变异）**：
   - G1：RFC-719 的词汇扫描扩到 `platform/http/`、`platform/errors/`：代码字面量与声明名不含 `UserAccessError`、`illegal-node-run-transition`、`IllegalNodeRunTransition`、`task-multipart-`、
     `/api/tasks`、`SkillQuarantined`、`skill-quarantined` 与资源种类词（沿用 RFC-719 的词表，不扫注释），带负对照与中性对照；词表加 `user access`（`UserAccessError`、`isUserAccessError`、
     `USER_ACCESS_KINDS` 今天无词可抓）。设计门实测：五个目录在 HEAD 上 26 处（22 处是已有的词，4 处是新词），改后 0 处，不需要允许词；
   - G2：`EXEMPT_MOUNTS` 恰为 `{'*', '/api/mcp'}`；owner 声明的精确路径挂载恰为 task-execution 的 `/api/tasks/:id`、理由非空（登记时检查）、只放行 `ALL` 一行；未声明的精确路径 ALL 挂载让覆盖检查失败；
   - G3：`UserAccessError` 是 `DomainError` 且类别等于 `kind`；`errorResponse.ts` 只剩领域错误一支与内部错误兜底；共享状态机只由转译函数调用；
   - G4：AC-1 的对拍（REST 状态与响应体、MCP 输出、`declaredErrorCode`）改动前后逐字节相同，改动前在 HEAD 上跑绿；
   - G5：RFC-662 的码 / 状态预言的变化恰为 §6 列出的十个键（码总数 1138 不变）；
   - G6：启动表单解析在 task-execution，导入方恰为那两个文件；`platform/http` 下没有它；
   - G7：`toPublicError` / `PublicErrorDTO` 不存在；没有第二个按类别换算状态的表。

## 1. 盘点与可观察变化

| 位置                                                                             | 今天                                                                                                                                                   | 之后                                | 可观察变化                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `platform/http/errorResponse.ts:24-80`                                           | 领域错误、非法迁移（按码）、账号错误（按名与 `kind`）三支                                                                                              | 领域错误一支                        | 无（同状态、同响应体）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `platform/operations/invoke.ts:39-80`                                            | 领域错误按类别；带四个类别名之一的 `kind` 按 `kind`；其余按外来状态                                                                                    | 同左，`kind` 一支改中性命名         | 账号错误：无（类别同 `kind`）。非法迁移：`internal-error` → `validation-failed`，只在带 `publicErrors` 的描述符调用里有意义。设计门实测：除 `development-automation.run-one-activity-cycle.v1`（`activityOperations.ts:49`）外，所有描述符同时声明 `internal-error` 与 `validation-failed`，前后都放行、同为 422 与同一响应体；那一个够不着非法迁移（只以守护进程身份启动与查看，`#cancelQuietly` 吞掉错误），不补声明（补了会让它其他的校验错误由 500 变 422）                                                                                                                                                                                                                                        |
| `identity-access/inbound/http/authRoutes.ts:523-538`、`userRoutes.ts:252-264`    | 转成同码 `DomainError` 子类                                                                                                                            | 删去                                | 无                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `instanceof DomainError` 45 处、`instanceof ValidationError` 12 行               | 账号错误与共享状态机的迁移错误都不是领域错误                                                                                                           | 是                                  | 会变的只有启动守卫的失败码：`launchTask.ts:75` 与 `webhookDispatch.ts:799`（同一守卫写两次、后写者胜，`mrTerminalControlPersistence.ts:144-162`），只落在受保护 MR 的 webhook 启动守卫的 `webhook_mr_launch_guards.error` 列（生产无读者，只读 `.status` 与 `.id`）：账号错误时 `launch-failed` → 它自己的码（两个引擎实测 `git-identity-email-missing`）；fire 行的结果仍是 `launch-failed`、消息不变。定时启动不受影响（`scheduledTaskScheduler.ts:104-128` 只记消息、没有守卫）。`childCallErrors.ts` 两者都看不到（子任务沿用父任务的提交身份、不活跃 owner 先变 `call-owner-inactive`、驱动在后台）；`reviewRuns.ts:206` 看得到账号错误但结果不变；其余按码或类别判别、或够不着（设计门逐处列出） |
| RFC-662 的码 / 状态预言（`tests/fixtures/rfc662-error-code-status-oracle.json`） | 账号错误的码不计入领域错误一族                                                                                                                         | 计入                                | 十个键变化（§6）：五个账号错误码转由领域错误一族计数，非法迁移的转译站点多一个 422，删去的两个映射器使四个动态键减少或消失；码总数 1138 不变，读者清单不变                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `routeRegistry.ts:598-617` 的 `EXEMPT_MOUNTS`                                    | 三项（含 `/api/tasks/:id`）                                                                                                                            | 两项；task-execution 声明自己的挂载 | 无（同一路径同样放行、未声明的同样拒绝）；启动失败的提示文字改为点名 `registerRouteMiddleware`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `platform/http/multipartLaunch.ts`                                               | platform                                                                                                                                               | task-execution `inbound/http/`      | 无                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `domainErrors.ts:65-79` 的 `staleConflictError`                                  | 八种资源的联合                                                                                                                                         | `string`                            | 无                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `domainErrors.ts:111-121` 的 `SkillQuarantinedError`                             | platform                                                                                                                                               | resource-catalog `domain/`          | 无                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `publicError.ts` 的 `toPublicError` / `PublicErrorDTO`                           | 只有用例调用                                                                                                                                           | 删去                                | 无                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 合成输入（生产不产生）                                                           | 冒名 `UserAccessError` 的普通 `Error`、带 `illegal-node-run-transition` 码的普通 `Error`、未经转译的共享 `IllegalNodeRunTransition`（含 Drizzle 包裹） | 409 / 422 / 422                     | 500（不再特判）。生产里两处状态机调用点都转译，G3 检查只有转译函数调用它                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

钉住今天行为、需要随改的用例与清单（调研列出、设计门核对）：`tests/architecture/rfc317-route-gate-exemptions.test.ts`、`tests/architecture/rfc319-endpoint-coverage.test.ts`、
`tests/api-contract-coverage.test.ts`、`tests/rfc445-launch-multipart-and-recovery-counters.test.ts`、`tests/rfc682-…-boundary.test.ts`、`tests/routes-no-cast.test.ts`、
`tests/rfc285-b5-stale-code-unification.test.ts`、`tests/helpers/rfc624MigrationReferenceRules.ts`、`tests/skill-boot-verify.test.ts`（经 `tests/helpers/legacyTaskExecutionInjectionResolver.ts`）、
`tests/platform-public-error.test.ts`、`architecture/guard-manifest.json`、`architecture/commons-manifest.json`。设计门补出五个：`lifecycle-cas-race.test.ts`（三处 `instanceof IllegalNodeRunTransition`，改钉转译后的错误）、`rfc639-…-boundary.test.ts:79`（`userAccessError.ts` 的 domain 导入清单加 `@/platform/errors/domainErrors`）、`rfc589-…-boundary.test.ts`（代理启动绑定只许导入同目录的 `./multipartLaunch`，带负对照）、`rfc662-…-boundary.test.ts:534`（原样共享错误的处理用例改为转译后的错误）、`routes-no-cast.test.ts`（解析移进 `inbound/http` 后 `multipartLaunch.ts:91` 的断言进入扫描，加允许项）；`rfc319-endpoint-coverage`、`api-contract-coverage` 与 `skill-boot-verify` 的断言不需改（后者只有助手的导入变）；`rfc662` 的读者清单不需改。`rfc257-webhook-e2e` 加 webhook 一层的守卫用例。

## 2. 设计

- **一个家族**：platform 只认 `DomainError`；owner 在自己与外来错误（共享状态机）相接的地方转译，在自己的错误类型上继承 `DomainError`。
- **platform 只留机制**：状态表、渲染、描述符的声明检查、路由覆盖检查都不点名业务；业务的码、路径与理由由 owner 给出（同 RFC-719 的做法：机制在 platform，词与数据在 owner，装配根传递）。
- **逐字节不变的证明**：对拍先写、先在 HEAD 上跑绿（REST 与 MCP 两种入口；涉及存储的在两个引擎上）；HTTP 之外的判别变化逐个列在 §1，各有用例。

## 3. 测试策略

- **先写、先在 HEAD 上跑绿**：RFC-662 的对拍集扩到账号错误的四种 `kind` 与伪造 `kind`、经真实迁移路径抛出的非法迁移（两个引擎）、Drizzle 包裹的错误与未知错误；`declaredErrorCode` 的结果表。
- **守卫**：RFC-719 的词汇扫描扩到两个目录（负对照与中性对照）；`EXEMPT_MOUNTS` 与 owner 声明的挂载；`UserAccessError` 入族；启动表单解析的位置与导入方；第二套映射不存在。登记 guard-manifest。
- **HTTP 之外的判别**：启动守卫的两处写各一条用例（行为用例里的 `launchTask` 一条；`rfc257-webhook-e2e` 的 webhook 一层一条，两个引擎——只改 `webhookDispatch.ts:799` 的变异此前全部存活）；够不着的位置不写用例，理由见 §1。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`tests/architecture/` 全目录、守卫清单、共享池、`route-error-code-coverage`。

## 4. RFC-294 演进

W9-C2 第一步：错误合同成为一份实现（AC-4 的错误一项），platform 的 http / errors 不再认识业务（S21 交来的五处清零）。design §4.4 的措辞按代码改正。

## 5. 偏离与余项

- **偏离**：无。
- **余项**：W9-C2 第二步（任务命令的余项带上下文）与第三步（恢复记录发起请求）另立；第 14 项随改会话装配的 RFC；路由观测的共享类型归 run-observability（S21 已记）。

## 6. 设计门（2026-12-18，本会话派生的只读 subagent，只审功能）

在 `d3a145d73` 的 scratch 副本里整批模拟实现（43 个文件），补丁在 `d3a145d73` 上干净应用；结论**通过（有应改，无 blocking）**：真实路径上的 REST、MCP、CLI 与 WebSocket 回答在两个引擎上逐字节相同。
应改都是设计文字的事实订正，已按上文改定：

- **S1** HTTP 之外的变化清单写错：`childCallErrors.ts` 两者都看不到；漏了 `webhookDispatch.ts:799`（同一守卫的第二次写、后写者胜，只改它的变异此前全部存活）；可见效果只在
  `webhook_mr_launch_guards.error` 一列（无生产读者）；定时启动不受影响（proposal 原来的定时启动故事不成立）→ §1、proposal §1 / §4 / §5 改正，webhook 一层补用例；
- **S2** 预言变的是十个键，不是五个：

  | 键                                               | 前    | 后            |
  | ------------------------------------------------ | ----- | ------------- |
  | `identity-not-found`                             | 404:1 | 404:3         |
  | `provider-config-changed`                        | 409:1 | 409:2         |
  | `system-user-immutable`                          | 422:1 | 422:2         |
  | `user-not-found`                                 | 404:4 | 404:10        |
  | `username-taken`                                 | 409:2 | 409:4         |
  | `illegal-node-run-transition`（转译站点）        | 409:2 | 409:2 + 422:1 |
  | 动态 `ConflictError\|error.code`（删去的映射器） | 409:4 | 409:2         |
  | 动态 `NotFoundError\|error.code`                 | 404:4 | 404:2         |
  | 动态 `ValidationError\|error.code`               | 422:9 | 422:7         |
  | 动态 `ForbiddenError\|error.code`                | 403:2 | 删去          |

  码总数 1138 不变；普查的既有盲区（`createManagedUser.ts` 里别名为 `AccessError` 的构造点不计）记小项、不在本 RFC 改；

- **S3** 漏了五个钉住今天行为的用例（§1 末段已补）；**S4** G1 的词表要加 `user access`；**S5** 挂载声明只放行 `ALL` 一行、理由在登记时检查（§0 第 5 条）；
  **S6** 只有合成输入的渲染会变（§1 末行）。
- **小项**：`PublicErrorDetailMap` 与五个私有助手一并删去；第 12 项的理由提到已有的 MCP 令牌调用审计端口；RFC-294 design §4.4 关于 WebSocket 的说法一并改正；
  `identityAccessDomainError` 保留；`tests/helpers/userFixture.ts` 里映射器的旧副本与过时注释随实现处理。
- **实测**：45 处 `instanceof DomainError` 与 12 行 `instanceof ValidationError` 逐处判定（会变的只有守卫失败码两处）；描述符问题无需补声明；挂载声明不改单例普查；
  门禁前后都过（`architecture-report --gates` 基线不变；守卫与策略用例 477 → 478 个文件、0 失败）；SQLite 648 个文件、两个引擎 121 个文件、共享进程各自都过；变异 32 个，
  31 个被原有用例抓到，只改 webhook 写点的那个靠新增的 webhook 用例抓到。

## 7. 集中验证（2026-12-18，scratch 副本，与主树逐文件一致）

- **候选**：`fb894aa04` 之上 47 个路径（设计门模拟补丁的 43 个文件，加行为用例进 PostgreSQL 通道一行与规划器用例、用户夹具里过时的注释改正）。
- **静态**：tsgo、eslint（`--max-warnings 0`）、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`sync:backend-pool --check` 全过。
- **核心层**（SQLite，四片，两组种子 7520 / 7530）：两组各 26,489 过、0 失败。
- **两个引擎**（PostgreSQL 17）：本 RFC 的行为用例、改到的既有用例（`rfc257-webhook-e2e`、`lifecycle-cas-race`、`rfc445` 启动表单、`rfc662`、`rfc639`、`rfc285-b5`、`skill-boot-verify`、
  用户与认证路由等）与推送档 PostgreSQL 通道的 26 个文件，共 47 个文件 832 过、0 失败；行为用例在两个引擎上 11 秒，放得进通道。
- **改动前跑绿**（T1）：行为用例在 `fb894aa04` 的生产代码上（`SkillQuarantinedError` 的导入指回旧位置）两个引擎 16 过、3 失败，失败的恰是标着“changed (design §1)”的三条
  （③ 的两个引擎各一条、⑥ 一条）——其余对拍钉的都是今天的行为。

## 8. 实现门（2026-12-18，本会话派生的只读 subagent，只审功能）

结论**通过（有应改，无 blocking）**。它在 `fb894aa04` 与候选上各跑同一个探针（两个引擎，归一 id 与时间之后）：21 个账号错误回答（四种 `kind`、删去的两个映射器、资料路由、`__system__`）、
31 个启动与可见性回答（两个启动入口的启动表单错误各 6 种、缺邮箱账号经 REST 与 MCP `launch_task` 的启动、不可见与不存在任务的读改删、子任务、取消、事件、MCP `get_task`、owner 与守护进程的 200）、
操作目录的 159 个描述符——**0 处差异**；差异只有 §1 列出的那些（webhook 启动守卫的失败码、合成输入、非法迁移在管道里的类别、启动失败的提示文字、错误对象多 `category`）。
变异 52 个、51 个被抓（全部在每次推送的核心层；行为用例也在 PostgreSQL 通道）。应改与小项：

- **S1** AC-6 只做了一半：RFC-294 plan §4.6 记了每项的做 / 不做与重开条件，理由只给了链接 → 每项补一句理由（裁定——理由——重开条件）；
- **N1** 启动失败的提示文字（§1 列为可见变化）没有用例钉住（变异存活）→ 行为用例 ⑤ 补“changed (design §1)”一条；**N2** RFC-294 plan §3 S21 的“余项与 owner”仍把五处记为未办 → 记由本 RFC 收口；
  **N3** `rfc589` 新加的注释块把原注释与函数隔开 → 调回原位；**N4** `rfc719` 守卫头注释仍写三个目录 → 改为五个；**N5** G6 断言 `platform/http` 恰有 13 个文件（无关的新文件会让本守卫误报）→
  改为“`platform/http` 下没有文件导出 `parseMultipartLaunch`”；**N6** G3 的调用点扫描只认名字 `nextNodeRunStatus`，别名导入可绕过（行为 ③ 仍抓得到效果）→ 扫描也认导入说明符（含别名）与成员访问，
  补两个负对照；**N7** 守卫头说本文件锁 G7，而“没有第二张类别 → 状态表”一半其实是 RFC-662 的 AC-2 用例 → 头注释写明。
- 补的三处断言各自对着要抓的变异跑过（提示文字改回旧文、别名调用共享状态机、`platform/http` 下换名的解析副本）：三个变异都只被新断言抓到（别名一个也让行为 ③ 红）。
- **改后复验**（最终候选，仍是 47 个路径）：核心层（种子 7540）四片 26,490 过、0 失败；两个引擎上行为用例、`rfc257-webhook-e2e`、`lifecycle-cas-race`、`rfc589` 共 55 过、0 失败。

## 9. CI

- `d8d4038d3`（实现，47 个代码与用例路径 + 文档）的主 CI run 50372772712：**全绿**，28 格全部通过——后端核心四片、PostgreSQL 通道（含本 RFC 的行为用例）、迁移层八片、前端两片、
  Ubuntu / Windows / macOS 的 e2e、两个系统的构建、lint 与类型检查、静态检查与设计链接；汇总门 `CI required` 通过。没有需要归因的红。
