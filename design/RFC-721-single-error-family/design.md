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
   | 12  | logger / metrics / audit 端口                                                    | 不做                                              | `Logger` 是 RFC-604 认可的合同接口；日志与恢复计数是登记的进程级例外；审计表各归 owner；没有共享端口的使用者                                                                                                                                                                                                                             | 出现跨模块的审计或指标使用者                 |
   | 13  | 恢复操作记录发起请求（RFC-715 交来，AC-17 的一半）                               | 做（第三步）                                      | 备份已记 `requestId`，恢复日志没有                                                                                                                                                                                                                                                                                                       | —                                            |
   | 14  | RFC-698 的 M02 断言（S20 交来，只改测试）                                        | 留给下一个改会话装配或 identity-access 组合的 RFC | 第一～三步都不碰那些文件                                                                                                                                                                                                                                                                                                                 | 同左                                         |

   W9-C2 的退出门：第一～三步各自的退出门成立；上表写入 RFC-294 plan §4.6（每个“不做”带重开条件）。

2. **`UserAccessError` 入族**：`identity-access/domain/userAccessError.ts` 的类改为 `extends DomainError`，构造签名不变（39 个构造点不动），类别即 `kind`，`kind` 保留给既有的识别点
   （`updateUserAccess.ts`、`syncOidcProfile.ts`、`oidcIdentityCrossContext.ts`、`userAccessPersistence.ts` 的 `instanceof UserAccessError`）。随之：
   - `platform/http/errorResponse.ts` 删去账号错误一支（领域错误一支已给出同一状态与同一 `{ ok, code, message, details? }`：`toPayload` 与 `httpStatusOf` 按类别查同一张表 ✓）；
   - `platform/operations/invoke.ts` 的 `declaredErrorCode`：领域错误一支已覆盖账号错误；按 `kind` 识别的一支**保留**、改用中性的名字与注释——`CrewStationApiError` 也带自由取值的 `kind`，
     今天它的 `kind` 恰为四个类别名之一时走这一支，删掉会让这些情形改按状态判别；
   - identity-access 的两个映射器（`authRoutes.ts` 的 `accessCall`、`userRoutes.ts` 的 `mapUserAccessError`）只是把它换成同码、同消息、同 details 的 `DomainError` 子类，删去。
3. **节点运行的非法迁移在 owner 处转译**：共享状态机（`packages/shared/src/lifecycle.ts` 的 `nextNodeRunStatus`）抛普通 `Error` 的 `IllegalNodeRunTransition`；task-execution 只有两处调用它
   ✓（`infrastructure/nodeRunLifecycleTransition.ts:118`、`infrastructure/nodeRunLifecyclePersistence.ts:198`）。两处改调 task-execution `domain/` 的一个转译函数：
   捕获 `IllegalNodeRunTransition`，抛 `ValidationError('illegal-node-run-transition', 原消息)`，其余错误原样抛出。今天 HTTP 答的正是 validation 类别、无 details 的同一响应体 ✓；
   三处按码识别的捕获（`resolveSchedulerRunRow.ts`、`wrapperRunLedger.ts`、`runScope.ts`）只读 `code` ✓，不受影响。`errorResponse.ts` 删去这一支。共享包不改。
4. **启动表单解析归 task-execution**：`platform/http/multipartLaunch.ts`（解析与五个 `task-multipart-*` 码）移到 `modules/task-execution/inbound/http/multipartLaunch.ts`；
   导入方恰是 task-execution 的 `composition/taskRouteOperations.ts` 与 `inbound/http/agentTaskLaunchRoutes.ts` ✓。
5. **精确路径挂载由 owner 声明**：`EXEMPT_MOUNTS` 只留 platform 自己的 `*`（SPA 兜底）与 `/api/mcp`（MCP 传输）。`registerRouteMiddleware` 增加可选的
   `{ exactPathReason }`；task-execution 挂 `/api/tasks/:id` 时给出理由。声明随既有的按 app 的中间件表保存（`platform/operations/boundOperationInvoker.ts`，不加新的模块状态），
   `server.ts` 把该 app 已声明的路径交给 `assertRouteMetaCoverage`；没有声明的 `/api/` 精确路径 ALL 挂载仍让启动失败。
6. **资源联合交给调用方**：`staleConflictError(resource: string, …)`；码、`resource` 字段与 details 不变（44 个调用点传的仍是原来的字面量）。
7. **`SkillQuarantinedError` 归 resource-catalog**：移到 `modules/resource-catalog/domain/`；生产里唯一的使用读它的 `code` ✓（`taskExecutionResourceSnapshots.ts:327`）。
8. **删去没有调用方的第二套映射**：`platform/errors/publicError.ts` 的 `toPublicError` 与 `PublicErrorDTO`（生产无调用方 ✓；`PublicErrorCode` 与其定义表 `invoke.ts` 仍在用，保留）；
   RFC-294 design §4.4 的“唯一的 public 映射是 `toPublicError`”按代码改写（类别 → 状态一张表，HTTP 与 MCP 两个入站适配器按它换算），按 plan §0 第 12 条就地登记。
9. **退出门（可判定，各带会红的变异）**：
   - G1：RFC-719 的词汇扫描扩到 `platform/http/`、`platform/errors/`：代码字面量与声明名不含 `UserAccessError`、`illegal-node-run-transition`、`IllegalNodeRunTransition`、`task-multipart-`、
     `/api/tasks`、`SkillQuarantined`、`skill-quarantined` 与资源种类词（沿用 RFC-719 的词表，不扫注释），带负对照与中性对照；
   - G2：`EXEMPT_MOUNTS` 恰为 `{'*', '/api/mcp'}`；owner 声明的精确路径挂载恰为 task-execution 的 `/api/tasks/:id`、理由非空；未声明的精确路径 ALL 挂载让覆盖检查失败；
   - G3：`UserAccessError` 是 `DomainError` 且类别等于 `kind`；`errorResponse.ts` 只剩领域错误一支与内部错误兜底；
   - G4：AC-1 的对拍（REST 状态与响应体、MCP 输出、`declaredErrorCode`）改动前后逐字节相同，改动前在 HEAD 上跑绿；
   - G5：RFC-662 的码 / 状态预言只按 §1 列出的方式变化（账号错误的五个共享码转为由领域错误一族计数）；
   - G6：启动表单解析在 task-execution，导入方恰为那两个文件；`platform/http` 下没有它；
   - G7：`toPublicError` / `PublicErrorDTO` 不存在；没有第二个按类别换算状态的表。

## 1. 盘点与可观察变化

| 位置                                                                             | 今天                                                                | 之后                                | 可观察变化                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `platform/http/errorResponse.ts:24-80`                                           | 领域错误、非法迁移（按码）、账号错误（按名与 `kind`）三支           | 领域错误一支                        | 无（同状态、同响应体）                                                                                                                                                                                                                                                                                                                                                       |
| `platform/operations/invoke.ts:39-80`                                            | 领域错误按类别；带四个类别名之一的 `kind` 按 `kind`；其余按外来状态 | 同左，`kind` 一支改中性命名         | 账号错误：无（类别同 `kind`）。非法迁移：今天是 `internal-error`，之后是 `validation-failed`——只在带 `publicErrors` 的操作描述符的调用里有意义（development-automation、identity-access、resource-catalog、system-operations 四个模块；task-execution 的操作不经描述符调用 ✓）。设计门判定这些调用能否看到非法迁移；能看到的描述符补声明 `validation-failed`，让回答保持 422 |
| `identity-access/inbound/http/authRoutes.ts:523-538`、`userRoutes.ts:252-264`    | 转成同码 `DomainError` 子类                                         | 删去                                | 无                                                                                                                                                                                                                                                                                                                                                                           |
| `instanceof DomainError` 的 45 处判别                                            | 账号错误与共享状态机的迁移错误都不是领域错误                        | 是                                  | 已知两处会变：任务启动的启动守卫失败码（`application/launch/launchTask.ts:75`：账号错误经提交身份查询出现在启动里，`launch-failed` → 账号错误自己的码）、调用节点的子任务启动失败码（`application/childCallErrors.ts:13-19`：若能看到）。其余 43 处由设计门逐个判定能否看到这两种错误，结论回填本表                                                                          |
| RFC-662 的码 / 状态预言（`tests/fixtures/rfc662-error-code-status-oracle.json`） | 账号错误的码不计入领域错误一族                                      | 计入                                | 只改预言里五个共享码的计数（`user-not-found`、`username-taken`、`identity-not-found`、`system-user-immutable`、`provider-config-changed`），设计门实测确认                                                                                                                                                                                                                   |
| `routeRegistry.ts:598-617` 的 `EXEMPT_MOUNTS`                                    | 三项（含 `/api/tasks/:id`）                                         | 两项；task-execution 声明自己的挂载 | 无（同一路径同样放行、未声明的同样拒绝）                                                                                                                                                                                                                                                                                                                                     |
| `platform/http/multipartLaunch.ts`                                               | platform                                                            | task-execution `inbound/http/`      | 无                                                                                                                                                                                                                                                                                                                                                                           |
| `domainErrors.ts:65-79` 的 `staleConflictError`                                  | 八种资源的联合                                                      | `string`                            | 无                                                                                                                                                                                                                                                                                                                                                                           |
| `domainErrors.ts:111-121` 的 `SkillQuarantinedError`                             | platform                                                            | resource-catalog `domain/`          | 无                                                                                                                                                                                                                                                                                                                                                                           |
| `publicError.ts` 的 `toPublicError` / `PublicErrorDTO`                           | 只有用例调用                                                        | 删去                                | 无                                                                                                                                                                                                                                                                                                                                                                           |

钉住今天行为、需要随改的用例与清单（调研列出、设计门核对）：`tests/architecture/rfc317-route-gate-exemptions.test.ts`、`tests/architecture/rfc319-endpoint-coverage.test.ts`、
`tests/api-contract-coverage.test.ts`、`tests/rfc445-launch-multipart-and-recovery-counters.test.ts`、`tests/rfc682-…-boundary.test.ts`、`tests/routes-no-cast.test.ts`、
`tests/rfc285-b5-stale-code-unification.test.ts`、`tests/helpers/rfc624MigrationReferenceRules.ts`、`tests/skill-boot-verify.test.ts`（经 `tests/helpers/legacyTaskExecutionInjectionResolver.ts`）、
`tests/platform-public-error.test.ts`、`tests/rfc662-…-boundary.test.ts` 的读者清单、`architecture/guard-manifest.json`、`architecture/commons-manifest.json`。

## 2. 设计

- **一个家族**：platform 只认 `DomainError`；owner 在自己与外来错误（共享状态机）相接的地方转译，在自己的错误类型上继承 `DomainError`。
- **platform 只留机制**：状态表、渲染、描述符的声明检查、路由覆盖检查都不点名业务；业务的码、路径与理由由 owner 给出（同 RFC-719 的做法：机制在 platform，词与数据在 owner，装配根传递）。
- **逐字节不变的证明**：对拍先写、先在 HEAD 上跑绿（REST 与 MCP 两种入口；涉及存储的在两个引擎上）；HTTP 之外的判别变化逐个列在 §1，各有用例。

## 3. 测试策略

- **先写、先在 HEAD 上跑绿**：RFC-662 的对拍集扩到账号错误的四种 `kind` 与伪造 `kind`、经真实迁移路径抛出的非法迁移（两个引擎）、Drizzle 包裹的错误与未知错误；`declaredErrorCode` 的结果表。
- **守卫**：RFC-719 的词汇扫描扩到两个目录（负对照与中性对照）；`EXEMPT_MOUNTS` 与 owner 声明的挂载；`UserAccessError` 入族；启动表单解析的位置与导入方；第二套映射不存在。登记 guard-manifest。
- **HTTP 之外的判别**：§1 列出的每一处变化各一条用例（启动守卫的失败码、调用节点的失败码，若能看到）；设计门判定够不着的位置不写用例，理由记入 §1。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`tests/architecture/` 全目录、守卫清单、共享池、`route-error-code-coverage`。

## 4. RFC-294 演进

W9-C2 第一步：错误合同成为一份实现（AC-4 的错误一项），platform 的 http / errors 不再认识业务（S21 交来的五处清零）。design §4.4 的措辞按代码改正。

## 5. 偏离与余项

- **偏离**：无。
- **余项**：W9-C2 第二步（任务命令的余项带上下文）与第三步（恢复记录发起请求）另立；第 14 项随改会话装配的 RFC；路由观测的共享类型归 run-observability（S21 已记）。
