# RFC-698 设计：OIDC 登录流程表归守护进程实例

落点：identity-access 的 `infrastructure/oidc/flow.ts`（工厂）、`composition/routes.ts`（转出工厂）、`inbound/http/oidcAuthRoutes.ts`（必填绑定）、bootstrap 的 `daemonStart.ts`（造一次）、
`daemonSessionInput.ts` / `daemonSession.ts` / `daemonApplication.ts` / `daemonHttpComposition.ts`（逐层交下去）。RFC-294 S20 第二族（identity-access）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **工厂留在原文件**：`createOidcLoginFlows(): OidcLoginFlows` 把 Map 收进闭包，`start` / `consume` / `sweepExpired` 的方法体逐字（返回普通对象字面量，不 `Object.freeze`——调研模拟：冻结的
   对象字面量在非 bootstrap 文件里被普查看漏，同 RFC-697 的变异 M01）；端口类型 `OidcLoginFlows` 与工厂同文件声明（这一族没有 application 端口：登录的编排在 inbound 路由里，规则允许 inbound 取
   自己模块的 infrastructure）；路由只取类型。`clear` 删除（只有测试与共享池复位在调，按实例之后不再需要）；`sweepExpired` 保留为实例方法、不接调度（接上要在守护进程会话里加一个后台作业，
   是行为变化，记为余项）。文件路径不变（RFC-624 规则、rfc284 与 S15 / S20 的冲突矩阵按路径记它）。
2. **谁造实例——宿主级，不按应用**：每次守护进程启动在 `daemonStart.ts` 造一次，放进会话输入（与 `secretBox`、`token` 同一条路：`DaemonProviderSessionComposeInput` →
   `composeDaemonApplication` 的输入 → `composeProviderAppComposition` → `identityRoutes.oidcAuth.bindings.loginFlows`）。源与候选两个提供方应用共用它：OIDC 登录流程是浏览器回到的那个
   守护进程的短暂状态、不碰数据库，自然属于宿主、比任何一个提供方应用活得久。
   - 否决“在 HTTP 组合里按应用造”（调研的首选）：它会让 RFC-349 提供方切换中途的登录作废——今天一个在冻结前开始、割接后 5 分钟内回调的登录在候选应用上能完成，按应用造之后回调会看到“登录会话已
     过期”。那是以隔离为名收缩既有能力（CLAUDE.md RFC 第 7 条要逐项呈用户确认）；宿主级既消掉模块状态、又不收缩任何能力。
   - 否决“守护进程之外的进程级持有者”或改记为账本例外：那样分别组合的两个应用（测试）又会共用，S20 的退出门不成立。
3. **注入**：必填字段，绑定名 `oidcLoginFlows`（路由的绑定字段也叫这个名字，守卫据此禁旧标识符）；测试的组合夹具（`createProviderHttpCompositionFixture` 等）每次组合新造一个——设计门核对所有直接组合
   应用的调用方。
4. **不变量**：起始与回调的每一步（`:151`、`:185` 的调用点与前后次序）、错误与应答、同步与不碰数据库；RFC-662 预言不变；不加新的跨模块 import 或 facade（bootstrap 从 identity-access 的
   `composition/routes` 取工厂，那个文件本就转出 `createOidcProviderProbe`）。

## 1. 盘点（调研于 HEAD `aa9f2c573`）

- 流程表 `:20-92`；消费链：`composition/routes.ts:7`（只转出）→ `server.ts:630-631` → `routes.oidcAuth(app)`（`:726`）；绑定在 `daemonHttpComposition.ts:833-840`，`composeProviderAppComposition`
  每个应用调一次（`daemonApplication.ts:792`，rfc390 钉着），每个提供方会话组合一个应用（`daemonSession.ts:263`），源与候选会话都由 `daemonStart.ts:362`、`:392` 以同一份 `sessionInput` 组合。
- 走不到的：`linkUserId` 自 RFC-036 起没有调用方（账户绑定分支 `:243-269`）；`sweepExpiredFlows` 无生产调用方；MCP 与 WebSocket 没有这条面（`rfc329McpSurfaceLedger.ts:269`、`:279`）。
- 切换窗口：迁移期间所有 `/api` 业务请求 503 `database-maintenance`（`databaseMigrationDaemonAdmission.ts:88-97`、`:312-322`），`openPostgresqlAdmission` 之后监听转给候选
  （`daemonProviderRuntimeRouter.ts:135-148`、`daemonProviderSession.ts:239-257`），回滚复用冻结的源组合（`:220-234`）。

## 2. 测试策略

- **新守卫** `tests/rfc698-oidc-login-flows-host-instance-boundary.test.ts`：`flow.ts` 无模块状态（普查同判据外加 let / 集合 / 值检查）、`src` 里无旧的四个函数名；工厂在 `src` 里恰好调一次，以
  `const oidcLoginFlows` 在 `daemonStart.ts` 的启动函数体里（普查跳过 bootstrap 文件，模块作用域的构造只有守卫能拦）；从构造到消费的锚点（会话输入、应用输入、HTTP 组合、路由绑定、路由里的
  `loginFlows.start(` / `.consume(`、路由只取类型）；负对照（伪造语料一份、真实源码的变体一份）。
- **两个应用的测试** `tests/rfc698-oidc-login-flows-two-applications.test.ts`（两个引擎，不登记 manifest）：单元——两个实例，A 的 state 在 B 里为空、回收各自独立；组合——同一个库上组合两个应用
  （避开 `Bun.serve` 与 `spyOn`，以便落共享池），各自的实例：A 起始、B 回调“登录会话已过期”、A 回调走到“交换授权码失败”（发行方是关着的端口）、A 再回调过期；再反过来；同一个宿主实例交给两个
  应用时 A 起始、B 回调走到交换授权码（切换连续性）。运行期锚点：组合好的应用里路由用的就是交进来的那个实例。
- **随改的测试**：`oidc-login-chain`（每个用例新造实例）、`oidc-redirect-sanitize`（取工厂）、`rfc220-oauth2-callback-route`（去掉清表；它经 `composeDaemonApplication` 证明起始与回调共用实例）、
  `helpers/sharedPoolReset.ts`（去掉清表）、`rfc639` 的转出名字清单（加工厂）、直接组合应用的夹具与测试（加字段）；可选：rfc390 的 `HTTP_OWNERS`。
- **账本与锁**：`module-singleton-exceptions.json` 5 条 `pending` 删除；`rfc546` 的 `MAX_PENDING` 与 `FAMILIES`；分析器两张手工清单去掉这个文件；rfc629 的可变单例清单少一项（与 RFC-697、另一会话的
  RFC-696 逐文件避让，后落地的一方重数）；guard-manifest 一行；池文件重生成（调研模拟：`oidc-redirect-sanitize` 应用池 → 只读池、`oidc-login-chain` 应用池 → 内存池、新守卫进只读池与语料簇、两个应用
  的测试进应用池）。

## 3. 偏离与余项

- 无偏离。
- 余项：过期回收没有调度（`sweepExpired` 保留为实例方法）；走不到的账户绑定分支；回调的编排仍在 inbound；其余 S20 族（intent、resource-catalog、workspace-insight、platform/workspace、task-execution）。

## 4. RFC-294 演进

S20 第二族：identity-access 的模块级服务状态清零（宿主级实例）。

## 5. 设计门（待做）
