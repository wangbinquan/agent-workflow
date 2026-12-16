# RFC-698 OIDC 登录流程表归守护进程实例（RFC-294 S20 第二族：identity-access）

- **状态**：Done（2026-12-15；实现提交 `33ada77f`，换基到 `c7888cd7` 之上；设计门、集中验证与换基复验、实现门见 design §5–§7，CI 与 RFC-294 R35 的对照见 §8）。CI：exact SHA `33ada77f` 的主 CI run 49687835880（完整档）第 1 次尝试全绿——28 个作业通过、3 个按档跳过；同 SHA 的 windows-platform run 49687835728 与 CI timing refresh 通过；同 SHA 的 maintenance-soak-nightly：推送触发的 run 49687835756 被随后按时排起的同 SHA run 49688086782 取代（cancelled），后者 Maintenance 100-client nightly 通过。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S20（模块级服务状态归实例）。第一族是 RFC-697（collaboration 的追问在途表）；本 RFC 是第二族
  （identity-access）。

## 1. 背景（调研于 HEAD `aa9f2c573`）

- **流程表**（`modules/identity-access/infrastructure/oidc/flow.ts`，96 行）：模块级的 `pending` Map（`:21`）、5 分钟 TTL；`startFlow`（铸 state、PKCE 校验串与挑战、nonce，存条目）、
  `consumeFlow`（取即删、过期返回空）、`sweepExpiredFlows`、`clearPendingFlows`。账本 `architecture/module-singleton-exceptions.json` 有 5 条 `pending`（族 `identity-login-flows`）。
- **消费方**：只有 `inbound/http/oidcAuthRoutes.ts` 的两条路由——登录起始（`:151-154` 调 `startFlow`）与回调（`:185` 调 `consumeFlow`，过期即 400 `state-expired`）；路由的绑定在
  `bootstrap/daemonHttpComposition.ts:833-840` 的 `composeProviderAppComposition` 里造，每个应用一次。`sweepExpiredFlows` 从未有生产调用方（RFC-036 计划的每小时回收没有接上）；
  `clearPendingFlows` 只有测试与共享池的复位在调。
- **一个进程里的两个应用**：测试按用例组合应用，靠共享池复位清表；生产里只有 RFC-349 的提供方切换会在一个守护进程里先后有两个应用（源 SQLite、候选 PostgreSQL）——今天一个在切换冻结前开始、
  在割接后 5 分钟内回调的登录会在候选应用上完成（`oidc_providers` 以同一个 id 复制过去）。

## 2. 目标

- **流程表归实例**：同一文件里的工厂 `createOidcLoginFlows()` 把 Map 收进闭包（方法体逐字），模块级状态删除；`sanitizePostLoginRedirect`、类型与 TTL 常量留在模块顶层。
- **实例随守护进程**：每次守护进程启动在 `bootstrap/daemonStart.ts` 造一次，与 `secretBox`、`token` 一样作为宿主级的服务放进会话输入，经会话、应用与 HTTP 组合必填地交到 OIDC 路由——源与候选
  两个提供方应用共用同一个实例，切换中的登录照旧能完成；分别组合的两个应用（测试）各有各的实例。
- **账本收口**：5 条 `pending` 删除；`rfc546` 的上限与族清单、批纯度分析器的手工清单、rfc629 的可变单例清单随之收紧。
- **不变**：起始与回调的每一步、错误与应答、时序（都同步、不碰数据库）；跨提供方切换的登录连续性。

## 3. 非目标

- 其余 S20 族；接上过期回收（`sweepExpired` 保留为实例方法、不接调度，记为余项）；删除走不到的账户绑定分支（`linkUserId`，`docs/audit-backlog.md` P3 第 5 项）；把回调的编排从 inbound 挪进
  application；任何行为修正；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无（同一个守护进程里的语义不变，切换中的登录连续性保留——设计里否决了“按应用造”的做法，正因为它会让切换中的登录作废，见 design §0）。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 无模块状态**：`flow.ts` 不再有模块级状态与旧的四个函数导出；生产里工厂只在 `daemonStart.ts` 造一次；同一个实例到达起始与回调两条路由（经会话、应用与 HTTP 组合，字段必填）。
- **AC-2 两个应用不串、切换连续**（两个引擎）：两套分别组合的应用各用自己的实例——A 起始的 state 在 B 的回调里过期、反之亦然；同一个宿主实例交给两个应用时，A 起始的登录可在 B 回调完成。
- **AC-3 行为**：既有 OIDC 登录链、重定向净化、OAuth2 回调路由套件两个引擎全过；一个应用内对 HEAD 0 差异。
- **AC-4 账本与门**：`pending` 少 5、族与上限收紧；单例普查、`architecture:report --gates` 通过；新守卫登记 guard-manifest。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
