# RFC-698 设计：OIDC 登录流程表归守护进程实例

落点：identity-access 的 `infrastructure/oidc/flow.ts`（工厂）、`composition/routes.ts`（转出工厂）、`inbound/http/oidcAuthRoutes.ts`（必填绑定）、bootstrap 的 `daemonStart.ts`（造一次）、
`daemonSessionInput.ts` / `daemonSession.ts` / `daemonApplication.ts` / `daemonHttpComposition.ts`（逐层交下去）。RFC-294 S20 第二族（identity-access）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **工厂留在原文件**：`createOidcLoginFlows(): OidcLoginFlows` 把 Map 收进闭包，`start` / `consume` / `sweepExpired` 的方法体逐字（返回普通对象字面量，不 `Object.freeze`——调研模拟：冻结的
   对象字面量在非 bootstrap 文件里被普查看漏，同 RFC-697 的变异 M01）；端口类型 `OidcLoginFlows` 与工厂同文件声明（这一族没有 application 端口：登录的编排在 inbound 路由里，规则允许 inbound 取
   自己模块的 infrastructure）；路由只取类型。`clear` 删除（只有测试与共享池复位在调，按实例之后不再需要）；`sweepExpired` 保留为实例方法、不接调度（接上要在守护进程会话里加一个后台作业，
   是行为变化，记为余项）。文件路径不变（RFC-624 规则、rfc284 与 S15 / S20 的冲突矩阵按路径记它）。
2. **谁造实例——宿主级，不按应用**：每次守护进程启动在 `daemonStart.ts` 造一次，放进会话输入（与 `secretBox`、`token` 同一条路：`DaemonProviderSessionComposeInput` →
   `composeDaemonApplication` 的输入 → `composeProviderAppComposition` → `identityRoutes.oidcAuth.bindings.oidcLoginFlows`）。源与候选两个提供方应用共用它：OIDC 登录流程是浏览器回到的那个
   守护进程的短暂状态、不碰数据库，自然属于宿主、比任何一个提供方应用活得久。
   - 否决“在 HTTP 组合里按应用造”（调研的首选）：它会让 RFC-349 提供方切换中途的登录作废——今天一个在冻结前开始、割接后 5 分钟内回调的登录在候选应用上能完成，按应用造之后回调会看到“登录会话已
     过期”。那是以隔离为名收缩既有能力（CLAUDE.md RFC 第 7 条要逐项呈用户确认）；宿主级既消掉模块状态、又不收缩任何能力。
   - 否决“守护进程之外的进程级持有者”或改记为账本例外：那样分别组合的两个应用（测试）又会共用，S20 的退出门不成立。
3. **注入**：每一层都是必填字段、同一个名字 `oidcLoginFlows`（会话输入、应用输入、HTTP 组合的输入、路由绑定；路由里调 `oidcLoginFlows.start(` / `.consume(`；守卫据此锚定并禁旧标识符）。端口类型
   `OidcLoginFlows` 只在 `flow.ts` 声明、不转出；bootstrap 各层的字段类型从已在作用域里的类型推出（会话输入取 `DaemonApplicationInput['oidcLoginFlows']`，应用输入取
   `ProviderAppOwnerInput<P>['oidcLoginFlows']`，HTTP 组合取 `ProviderAppCompositionInput<…>['identity']['oidcAuth']['bindings']['oidcLoginFlows']`），不再多出跨 context 的类型边（设计门 S4：从
   `composition/routes` 取类型会多两条跨 context 的类型边、rfc305 还要再登记一行）。`composeProviderAppComposition` 直接收这个顶层字段（与 `token`、`secretBox` 同样平铺，没有宿主服务对象）；会话
   把它与 `token` 并列交给应用，不经 `deploymentSelectionsOf`（它不是部署选择）。测试夹具：`helpers/providerHttpApplication.ts` 新增可选输入、默认每个应用新造一个（也覆盖
   `createProviderHttpApplication`、`registerProviderHttpApplicationLifetime` 与应用作用域的助手），`helpers/providerHttpComposition.ts` 每次 `compose()` 新造一个，
   `rfc391-neutral-daemon-graph` 每个夹具一个；`rfc370-v9-sqlite-root-selections` 不改（它对输入做类型断言、在开库之前就停）。CLI 与维护 worker 的根不组合 HTTP、不造表（守卫钉 `src` 里恰好一处构造）。
4. **不变量**：起始与回调的每一步（调用点、实参与前后次序）、错误与应答、同步与不碰数据库；RFC-662 预言不变；不加 facade。跨模块的 import 只多一条：`daemonStart.ts` 从 identity-access 的
   `composition/routes` 按值取工厂（那个文件本就转出 `createOidcProviderProbe`；`crossContextImports` +1，rfc305“组合与 public 合同只有审过的消费方”的清单登记这一行、它的“只有 HTTP”注释随之改写）。
   清单变化预期：`ambientWiring` −5、`crossContextImports` +1、`moduleSymbolOwners` −3、`mutationEntrypoints` 不变（`startFlow` 换成 `createOidcLoginFlows`）。

## 1. 盘点（调研于 HEAD `aa9f2c573`）

- 流程表 `:20-92`；消费链：`composition/routes.ts:7`（只转出）→ `server.ts:630-631` → `routes.oidcAuth(app)`（`:726`）；绑定在 `daemonHttpComposition.ts:833-840`（RFC-697 之后 `:835-842`），`composeProviderAppComposition`
  每个应用调一次（`daemonApplication.ts:792`，rfc390 钉着），每个提供方会话组合一个应用（`daemonSession.ts:263`），源与候选会话都由 `daemonStart.ts:362`、`:392` 以同一份 `sessionInput` 组合。
- 走不到的：`linkUserId` 自 RFC-036 起没有调用方（账户绑定分支 `:243-269`）；`sweepExpiredFlows` 无生产调用方；MCP 与 WebSocket 没有这条面（`rfc329McpSurfaceLedger.ts:269`、`:279`）。
- 切换窗口：迁移期间所有 `/api` 业务请求 503 `database-maintenance`（`databaseMigrationDaemonAdmission.ts:88-97`、`:312-322`），`openPostgresqlAdmission` 之后监听转给候选
  （`daemonProviderRuntimeRouter.ts:135-148`、`daemonProviderSession.ts:239-257`），回滚复用冻结的源组合（`:220-234`）。

## 2. 测试策略

- **新守卫** `tests/rfc698-oidc-login-flows-host-instance-boundary.test.ts`：① `flow.ts` 无模块状态（普查同判据外加 let / 集合 / 值检查，只留 `TTL_MS` 常量）、只导出工厂与
  `sanitizePostLoginRedirect`、工厂返回普通对象字面量、identity-access、bootstrap 与引用流程文件的文件里无旧的四个函数名（实现门 N4：名字通用，别的模块可以有自己的
  `startFlow`）、生产代码不调 `oidcLoginFlows.sweepExpired(`；② 工厂在 `src` 里恰好调一次，以 `const oidcLoginFlows` 在
  `daemonStart.ts` 的启动函数体里、从 `composition/routes` 按值取（普查跳过 bootstrap 文件，模块作用域的构造只有守卫能拦）；`flow.ts` 只被 `composition/routes`（转出）与路由（只取类型）引用，
  模块根不出现工厂名；③ 从构造到消费的锚点（会话输入、两次组合会话、会话交给应用、应用交给 HTTP 组合、路由绑定、路由的两处调用），连同两处调用的实参——`start(provider.id, { redirectUri, …有条件的
postLoginRedirect })` 与 `consume(state)`（设计门 S5：只锚 `.start(` / `.consume(` 时改调用处的时钟谁都抓不到，M30 起始把 `now` 提前一小时推送全过）；四个接口上的字段必填；五个文件里每个
  `oidcLoginFlows:` 属性都等于 `input.oidcLoginFlows`；④ 表的语义：两张表不共享、5 分钟 TTL 含边界、过期即删、回收按表、`start` 净化重定向；⑤ 负对照（伪造语料一份、真实源码的变体八份）。
- **两个应用的测试** `tests/rfc698-oidc-login-flows-two-applications.test.ts`（两个引擎，不登记 manifest；单张表的单元用例在守卫的 ④，同 RFC-697）：同一个库上组合两个应用（避开 `Bun.serve` 与
  `spyOn`，以便落共享池），各自的实例：A 起始、B 回调“登录会话已过期”、A 回调走到“交换授权码失败”（提供方配手工的授权与令牌端点、指向关着的端口——只关发行方的话起始就 503）、A 再回调过期；再反过来；
  同一个宿主实例交给两个应用时 A 起始、B 回调走到交换授权码（切换连续性）；运行期锚点：组合好的应用里路由用的就是交进来的那个实例。PostgreSQL 半边与 RFC-697 一样只在夜间（推送的核心层跑 SQLite）。
- **随改的测试**：`oidc-login-chain`（每个用例新造实例）、`oidc-redirect-sanitize`（取工厂）、`rfc220-oauth2-callback-route`（去掉清表；它经 `composeDaemonApplication` 证明起始与回调共用实例）、
  `helpers/sharedPoolReset.ts`（去掉清表）、`rfc639` 的转出名字清单（加工厂）、`rfc305` 的审过的消费方清单（加 `daemonStart.ts` 这一行，设计门 S1：不加即红）、直接组合应用的夹具与测试（加字段，
  见 §0 第 3 条）。rfc390 的 `HTTP_OWNERS` 不动（设计门 S2：它禁止 `daemonStart.ts` 出现其中任何名字，而宿主级的构造正在那里）。
- **账本与锁**：`module-singleton-exceptions.json` 5 条 `pending` 删除；`rfc546` 的 `MAX_PENDING` 与 `FAMILIES`；分析器两张手工清单去掉这个文件；rfc629 的可变单例清单少一项（与 RFC-697、另一会话的
  RFC-696 逐文件避让，后落地的一方重数）；guard-manifest 一行；池文件重生成（调研模拟：`oidc-redirect-sanitize` 应用池 → 只读池、`oidc-login-chain` 应用池 → 内存池、新守卫进只读池与语料簇、两个应用
  的测试进应用池）。

## 3. 偏离与余项

- **偏离一条**（设计门 S6）：RFC-294 plan S20 的目标写的是“由组合根构造、随应用启停”；这张表由守护进程的启动构造、比任何一个提供方应用活得久，源与候选两个应用有意共用——理由是不收缩切换中
  登录的连续性（§0 第 2 条）。S20 退出门的“两个应用不串”在本族指分别组合的应用（测试与任何新的组合根各造各的）。
- 余项：过期回收没有调度（`sweepExpired` 保留为实例方法）；走不到的账户绑定分支；回调的编排仍在 inbound；其余 S20 族（intent、resource-catalog、workspace-insight、platform/workspace、task-execution）。

## 4. RFC-294 演进

S20 第二族：identity-access 的模块级服务状态清零（宿主级实例）。

## 5. 设计门（2026-12-12；派生只读 subagent，只审功能；在叠合的 `ed5b18b`〔RFC-697 的设计门候选〕上按整批模拟，期间 RFC-697、RFC-696 与 `aca5b5b7d` 上库，又在 `aca5b5b7d` 上重放一遍）

- **结论**：通过，6 条应改（都在文档，已并入）与 3 条细项：
  - S1：§2 漏了 `rfc305-architecture-lock` 的“组合与 public 合同只有审过的消费方”清单——`daemonStart.ts` 取 identity-access 的 `composition/routes` 是新消费方，不登记即红（对照 D1）。
  - S2：§2 的“可选：rfc390 `HTTP_OWNERS`”是被否决的按应用方案的遗留——rfc390 禁止 `daemonStart.ts` 出现这张清单里的任何名字，加上工厂名就红（对照 V1）；删去。
  - S3：绑定名三处说法不一（§0 第 2 条 `bindings.loginFlows`、第 3 条 `oidcLoginFlows`、§2 的 `loginFlows.start(`）；统一为 `oidcLoginFlows`（RFC-697 的“一个名字一以贯之”）。
  - S4：没说 bootstrap 各层怎么写端口类型，而显然的写法（从 `composition/routes` 取类型）违背 §0 第 4 条“不加跨模块 import”——`crossContextImports` 8385 → 8388、rfc305 还要再登记一行；改为从作用域里
    已有的类型推出，只多 `daemonStart.ts` 按值取工厂这一条；并写明清单变化预期。
  - S5：守卫应钉住两处路由调用的实参——只锚 `.start(` / `.consume(` 时，改调用处的时钟谁都抓不到（M30：起始传 `now: Date.now() + 3_600_000`，推送全过；M29：`consume(state, 0)` 只是碰巧被真实源码
    变体的锚点失配抓到）；没有任何测试驱动路由层的过期，HEAD 上就有这个缺口。
  - S6：§3 写“无偏离”，而 S20 的目标是“随应用启停”；记为有意的偏离并写明退出门的含义。
  - 细项：N1 §1 的 `daemonHttpComposition.ts:833-840` 在 RFC-697 之后是 `:835-842`（其余行号复核相符）；N2 两个应用的测试要给提供方配手工端点（只关发行方的话起始就 503）；N3 两个应用测试的
    PostgreSQL 半边只在夜间，同 RFC-697。
- **接线**（模拟定稿，名字一律 `oidcLoginFlows`）：`daemonStart.ts` 的 `startCommand` 里、`runDaemonStartupWithLease` 回调中紧挨 `token` 造一次 → 冻结的 `sessionInput` 简写带上 → 初始与候选两次
  `composeDaemonSession` 都展开 `sessionInput`、不覆盖这个字段 → `DaemonProviderSessionComposeInput` → 会话与 `token` 并列交给应用 → `DaemonApplicationInput` → `ProviderAppOwnerInput` 的顶层字段 →
  `identityRoutes.oidcAuth.bindings.oidcLoginFlows` → 路由只取类型、在原调用点调 `oidcLoginFlows.start(` / `.consume(`。候选由 `sessionFactory.create` → `composeDaemonSession({...sessionInput, …})`
  组合，拿到同一个实例；回滚复用冻结的源组合（`daemonProviderSession.ts:220-234`），实例不变；迁移期间非控制请求一律 503，冻结前开始的登录在 5 分钟内可在候选上完成，同 HEAD。`src` 里
  `composeDaemonSession` 只有 daemonStart 的两处调用、`composeDaemonApplication` 只有 `daemonSession.ts:263`、`composeProviderAppComposition` 只有 `daemonApplication.ts:794`。
- **对拍**（一次性探针驱动组合好的 HTTP 应用；HEAD 用 `spyOn`、候选用记录表；22 步：起始的成功、未知 slug 404、停用的提供方 404、无端点 503、绝对重定向被净化、相对重定向保留；回调缺 code / state、
  未知 state、有效 state 走到对关着端口的交换授权码、重放、起始后停用提供方再重放、TTL + 1 毫秒过期再重放、恰在 TTL 边界仍有效）：记录状态、内容类型、`location`、正文、每条语句及规整后的值
  （SQLite 43 条、PostgreSQL 44 条）与 16 次表调用的实参和结果——**两个引擎都 0 差异**。新行为：两个应用的测试 4 条（分别组合 A→B、B→A；一张表交给两个应用；运行期锚点）两个引擎 4 / 4，
  SQLite 重复 5 遍、两个引擎重复 3 遍都绿；HEAD 上同样的两个应用场景 B 的回调走到交换授权码（两个引擎），正是本 RFC 去掉的共用。
- **套件**：两个引擎的 OIDC 相关 16 个文件 160 / 160（HEAD 14 个文件 142 / 142）：`oidc-login-chain`、`oidc-redirect-sanitize`、`rfc220` 的回调路由 / 展示名同步 / 探测 / 提供方模式服务、`rfc221`
  的引导认证 / 登录策略路由 / 账户认证策略、`rfc312-default-grant`、`rfc443-oidc-into-auth`、`oidc-providers-service`、两个 rfc391 文件、`rfc370-v9` 与两个新文件；推送 PostgreSQL 门里的路由面与性能
  守卫两个引擎 17 / 17。
- **门（`ed5b18b` → 候选）**：RFC-673 普查 233 → 228；账本例外 / `pending` / 族 203 / 30 / 6 → 203 / 25 / 5；`rfc546` 30 / 6 → 25 / 5（`OPEN_SUCCESSORS` 不变）；`architecture:report --gates`
  退出 0、60 个门基线除 SHA 行外相同；清单 `ambientWiring` 233 → 228、`crossContextImports` 8385 → 8386、`moduleSymbolOwners` 36,535 → 36,532、`mutationEntrypoints` 2,678 不变；模块分层与
  `backend-value-scc` 0；RFC-653 621 / 228 / 89 / 25（0 发现、0 回调外累加）、RFC-662 2,471、RFC-624 54、depcheck 5,043 个模块 0 违例都不变；guard-manifest 491 → 492；分析器两张手工清单各少一项；
  rfc629 清单 23 → 22；池：只读 820 → 822、语料簇 163 → 164、内存 386 → 387、应用 1,344 → 1,343、纯单元 590 → 589（`oidc-redirect-sanitize` 应用池 → 只读池、`oidc-login-chain` 应用池 → 内存池、
  新守卫进只读池与语料簇、两个应用的测试进应用池）。在已上库的 `aca5b5b7d`（RFC-696 先落地）上：rfc629 清单 22 → 21、手工清单 16 → 15、可复位 / 安全清单 17 → 16、池只读 822 → 824、语料簇
  163 → 164、内存 399 → 400、应用 1,395 → 1,394、纯单元 618 → 617（RFC-696 新立的池不变），`crossContextImports` 8,389 → 8,390、`moduleSymbolOwners` 36,538 → 36,535，其余同上。
- **全量**（SQLite，`461b817` 提交后的副本，`--isolate --randomize`，三条线）：3,347 个文件、28,927 条用例，28,787 过 / 138 跳 / 2 败——`rfc321-repository-publication-ratchet`（副本的历史里没有账本的
  提交，`ed5b18b` 的副本同样败，环境所致）与 `rfc370-m2-git-credentials`（本地 HTTP `git clone` 在负载 20～25 时 185 毫秒退出 128；计入上面的总数、没有靠重跑掩盖，事后单独跑只为归因：HEAD 与候选各
  7 / 7；任务镜像的 git 凭据助手与 OIDC、bootstrap 的接线无关，判为环境）。在 `aca5b5b7d` 上重放的候选：tsgo 干净、`architecture:report --gates` 退出 0、27 个关键文件 SQLite 531 / 531。
- **变异**（28 个，全在推送上被抓、没有只在夜间的；“守卫”指新守卫、“两个应用”指新测试）：只有守卫抓的——M03 构造提到 daemonStart 的模块作用域、M07 切换的候选拿到新表、M15b 带类型参数的
  `Object.freeze`、M19 在会话里排每小时回收、M20 路由里可选字段加新表兜底、M29 / M30 两处调用的实参（钉实参之后）；只有两个应用的测试抓的——M12 过期或未知 state 答 `invalid-callback`、M13 改
  `state-expired` 页面文案、M14 400 改 401、M24 测试助手默认共用一张模块级表；`rfc546` 看不见冻结的持有者（M16，由 tsgo、守卫与两个应用的测试抓）；其余由 `oidc-login-chain`、`oidc-redirect-sanitize`、
  rfc220、rfc305、tsgo 连同守卫抓。对照：V1（设计里的 rfc390 选项）让 rfc390 红，D1（漏登 rfc305）让 rfc305 红。
- **模拟与设计的差别**（都已并入上文）：一个名字一以贯之；bootstrap 字段类型从作用域推出、不多转出；rfc305 登记、rfc390 不动；守卫多了普通字面量返回、`TTL_MS` 的值、两处调用的实参、引用方清单、
  生产不调回收、字段必填；单张表的单元用例在守卫里；夹具字段如 §0 第 3 条。补丁：`rfc698-gate-sim.patch`（对 `ed5b18b`，25 个文件 +1,158 / −146）与 `rfc698-gate-sim-on-aca5b5b7d.patch`
  （重放到已上库的 `aca5b5b7d`，rfc629 清单与重生成的池两处重放）。

## 6. 集中验证（2026-12-12；候选 `ff8c9f4a`〔设计门在 `aca5b5b7d` 上重放的补丁，原样施加在 origin/main `30ab33f5d` 的代码 `59effe57` 上〕，提交后的副本）

- **静态**：工作区 tsgo、改动的 23 个文件 eslint `--max-warnings 0`、prettier、`lint:promises`、depcheck（5,043 个模块 0 违例）、`architecture:report --gates`（退出 0）、池 `--check`（只读 824、
  语料簇 164、内存 400、应用 1,394、纯单元 617，与设计门在 `aca5b5b7d` 上的数相同）都过。另一会话 RFC-696 改过的 `eachProvider.ts`、`scopedRouteRegistry.ts`、`scopedSpy.ts` 等测试助手与本 RFC 改的
  助手无交叠，补丁无冲突地落上去（RFC-696 之后的 `30ab33f5d` 只改了 `releaseUpgrade/build.ts`）。
- **后端全量**（SQLite，`--isolate --randomize`，三条线加两个内存重的架构文件单独一条）：3,341 个文件，28,810 过 / 138 跳 / 1 败——`rfc321-repository-publication-ratchet` 的“可由可达历史复现”
  （副本的历史里没有账本的提交；同一条在基线 `59effe57` 的副本上同样败，环境所致，与设计门所见相同）；真实 home 里没有残留。
- **PostgreSQL**（两个引擎，36 个文件 416 / 0）：OIDC 相关 21 个文件（`oidc-login-chain`、`oidc-providers-service`、`oidc-redirect-sanitize`、`rfc220` 的端点解析 / 身份获取 / 回调路由 / 提供方
  模式服务 / 展示名同步 / 探测、`rfc221` 的账户认证策略 / 认证策略 / 引导认证 / CLI 认证 / 登录策略路由、`rfc312-default-grant`、两个 `rfc370-v9` 文件、`rfc391-neutral-daemon-graph`、
  `rfc443-oidc-into-auth` 与两个新文件），改过的组合助手的 221 个使用方里按种子抽的 12 个，`rfc305`、`rfc639`、`rfc546`。
- **换基与复验**（2026-12-15）：三天暂停期间 origin/main 从 `30ab33f5d` 到 `c7888cd77`（另一会话的 RFC-700 / 704 / 705 CI 三波与 RFC-701 / 702 / 703 的产品改动，824 个文件，其中 8 个与本 RFC 的
  文件相交）。按三方合并把候选的改动施加上去：批纯度分析器冲突（主线改了那一段的形状）取主线版本再从两张手工清单各去掉 `flow.ts`；池文件取主线版本重生成（移动与设计门相同：
  `oidc-redirect-sanitize` 应用池 → 只读池、`oidc-login-chain` 应用池 → 内存池、新守卫进只读池与语料簇、两个应用的测试进应用池；只读 823 → 825、语料簇 175 → 176、内存 402 → 403、应用
  1,434 → 1,433、纯单元 629 → 628）；guard-manifest 里本 RFC 改动的两个守卫的 `lines` 按新基线重数（rfc305 991、rfc629 3,535）。新基线上另一会话的 `rfc700-ci-wave3-consolidation`
  钉了 `MUTABLE_SINGLETON_HAND_FILES` 的长度与 `MUTABLE_SINGLETON_FILES` 的大小（全量里唯一由本 RFC 引起的红），随本 RFC 改为 15 与 21（`f27e46a0`）。复验：静态检查全过（depcheck 5,119 个模块
  0 违例）；后端全量 SQLite 3,354 个文件 28,983 过 / 142 跳 / 3 败——`rfc321` 的可达历史用例（同上，环境所致）、上述 `rfc700` 计数（已改，连同 rfc629 与 rfc546 43 / 0）、`rfc632` Track B1
  的零产物判定用例在全量负载下越过 15 秒（单独跑基线与候选都是 10.5 秒、相差不到 0.1 秒，另一会话的慢用例，与本 RFC 无关）；PostgreSQL 两个引擎同样 36 个文件 418 / 0。

## 7. 实现门（2026-12-15；派生只读 subagent，只审功能；候选 `ff8c9f4a`，行为的 HEAD 是 `59effe57`〔origin/main `30ab33f5d` 的代码〕；中途因用量上限停了三天，续跑时候选的功能改动不变）

- **结论**：通过，没有阻断与应改，5 条细项：
  - N1：守卫 ④ 没钉回收的边界——把 `flow.ts` 回收里的 `<` 改成 `<=`（M47）所有测试都过，而 `consume` 在边界上仍算有效；今天回收无生产调用方、影响为零，但 ④ 说“各自保持 HEAD 的语义”。补了一条恰在
    回收时刻到期的流程（保留，同 `consume` 的边界）；修补后 M47 只让这一条红（本会话复验）。
  - N2：`helpers/providerHttpComposition.ts` 每次 `compose()` 新造的表没有用户观察到（它的五个使用方都不驱动 OIDC），M24b（改成共用一张模块级表）存活；无害，不改。
  - N3：rfc305、rfc629 两个守卫的 manifest `lines` 漂移（HEAD 上就有）；换基时已按新基线重数（§6）。
  - N4：守卫在整个 `src` 里禁旧的四个函数名，而 `startFlow` 在工作流产品里是通用名，将来无关的模块有自己的 `startFlow` 会被误拦——收窄到 identity-access、bootstrap 与引用流程文件的
    文件，加了负对照（无关模块的 `startFlow` 不报、同名出现在 identity-access 或引用流程文件的文件里照报）。
  - N5：“不多类型 import”不严格成立——`daemonSessionInput.ts` 多一条 bootstrap 内部的类型 import（取 `DaemonApplicationInput`，不跨 context、无环）；§0 第 3 条改写为“不再多出跨 context 的类型边”。
- **对拍**：一个应用内 28 步（提供方列表；起始的未知 slug 404、停用 404、无端点 503、成功、绝对重定向被净化、相对重定向保留、非字符串重定向、空正文；回调缺 code / 缺 state / 都缺、未知 state、
  有效 state 走到对 1 号端口的交换授权码、重放、两种重定向、在另一个 slug 的路径上用 state；起始后停用提供方再重放；TTL + 1 毫秒过期再重放；恰在 TTL 仍有效再重放），记录状态、内容类型、`location`、
  头名、正文、规整后的每条语句（SQLite 55、PostgreSQL 56）与 21 次表调用——**两个引擎都 0 差异**。两个应用每个场景 14 步：HEAD 分别组合 vs 候选把一张表交给两个应用 0 差异；候选分别组合 vs HEAD
  恰好 8 步不同，都是跨应用的回调（“交换授权码失败”与“已过期”互换，语句数 3 与 1 互换），别无差异。经真实的 `startCommand`（形如 rfc394 的启动序列夹具，模拟的引导同时调初始组合与切换的
  `sessionFactory.create`）：初始与候选会话收到同一张表、源上开始的登录可在候选的表里消费、第二次守护进程启动造新表。开发热重载不受影响（`bun --hot` 每次重载都重新求值未改的模块，HEAD 的模块级表
  同样每次重载丢失）。
- **落位与接线**：`flow.ts` 的普查点 5 → 0；普查 233 → 228；账本 203 / 30 / 6 → 203 / 25 / 5；rfc546 30 / 6 → 25 / 5；生产里恰好一处构造（`daemonStart.ts` 的 `startCommand` 里，运行期确认每次启动一个、
  两个会话同一个）；CLI 与维护 worker 的根不造；路由只取类型、两处调用实参同 HEAD；`crossContextImports` 8,389 → 8,390（唯一新边是 `daemonStart.ts` → `composition/routes`）；`ambientWiring` /
  `moduleSymbolOwners` / `mutationEntrypoints` 233 → 228 / 36,538 → 36,535 / 2,679 不变；`architecture-report --gates` 两边退出 0、基线除 SHA 行外相同；模块分层与 `backend-value-scc` 0；RFC-653 /
  662 / 624 不变；depcheck 0 违例；池与清单同设计门；rfc305 / 390 / 639 / 546 / 629 都过。
- **变异**（40 个，加 2 个对照与一次干净运行；每个跑 tsgo、改动文件的 eslint 与 36 个检测文件）：除 M24b（N2）与修补前的 M47（N1）外都被抓，**全在推送 CI 上**（静态作业与核心层）；只有守卫抓的
  M03、M07、M07b、M15b、M20、M29、M30、M46；只有两个应用的测试抓的 M12、M13、M14、M24、M28；对照 V1（rfc390 选项）、D1（漏登 rfc305）各让对应的锁红。
- **确定性与助手**：两个应用的测试两个引擎都确定（1 号端口立刻拒绝；没有计时器；每例之后释放应用，SQLite 每例新库、PostgreSQL 快照恢复；SQLite 五个种子各 4 / 4、两个引擎三个种子各 18 / 18）；
  `providerHttpApplication.ts` / `providerHttpComposition.ts` 的 253 个核心层传递使用方 SQLite 2,740 过 / 4 跳 / 0 败，OIDC 25 个文件两个引擎 284 / 0，PostgreSQL 抽样 17 个文件 277 / 0。
- **CI 的池**（按 `run-backend-shard.ts` 规划，4 个 worker）：守卫在推送 2 / 4 `shared-readonly`、两个应用的测试在推送 2 / 4 的应用池、`oidc-login-chain` 在推送 3 / 4 的内存池、`oidc-redirect-sanitize`
  在推送 4 / 4 `shared-readonly`、rfc220 回调路由隔离；七个单元按 CI 的命令与环境整单元跑，4,010 条 0 败。
- **修补复验**（本会话，换基后的候选 `00081870`）：tsgo、eslint、prettier 无问题；守卫（加 N4 的负对照）、`oidc-login-chain`、rfc317 的三个 manifest 校验、两个 rfc390 文件与 rfc639 共 116 / 0；
  M47 只让守卫 ④ 的回收用例红。

## 8. CI 与 RFC-294 R35 的对照（2026-12-15）

- **CI**：CI：exact SHA `33ada77f` 的主 CI run 49687835880（完整档）第 1 次尝试全绿——28 个作业通过、3 个按档跳过；同 SHA 的 windows-platform run 49687835728 与 CI timing refresh 通过；同 SHA 的 maintenance-soak-nightly：推送触发的 run 49687835756 被随后按时排起的同 SHA run 49688086782 取代（cancelled），后者 Maintenance 100-client nightly 通过。
- **C14（状态有主）**：创建者是守护进程的启动（`daemonStart.ts` 的 `startCommand`，每次启动一个）；共享键是 OAuth `state`；并存实例——同一守护进程的源与候选两个提供方应用共用（RFC-294 design
  §10.4 的“宿主 / daemon”一行），分别启动的守护进程与分别组合的应用各有各的表；切换——RFC-349 切换前开始的登录在候选上可完成，回滚复用冻结的源组合与同一张表；停止——表在内存里，随宿主进程结束释放；
  回调取用即消费，授权码交换失败也不恢复条目，5 分钟过期。
- **AC-15 的证据**（RFC-294 plan §7.1 第一、二行）：同宿主两应用共用一张表、切换前开始的登录在另一个应用进入授权码交换、交换失败后再回调已失效、分别组合的应用（其他宿主）不能消费——
  `rfc698-oidc-login-flows-two-applications`（两个引擎，推送跑 SQLite 半边、夜间跑 PostgreSQL 半边）；同一应用两个入口（登录起始与回调）共用——守卫的锚点与 `rfc220-oauth2-callback-route`；
  初始与候选会话拿到同一个实例——守卫的静态锚点（两次组合会话都展开同一份冻结的输入、不覆盖这个字段），另有实现门经真实 `startCommand` 的运行期探针（未入库）。**缺口**：经真实启动序列的
  运行期断言没有入库的测试（2026-12-22 已补，RFC-294 对账 F64 / R54：`rfc714-real-daemon-rollback` 的“业务写关窗”一例在切换之前开始一次 OIDC 登录、切换之后回调——进入授权码交换，再回调已失效；会话改用自己新造的表时失败）；部分启动失败、接管后旧代关闭失败与重复停止（§7.1 第二行）对这张纯内存表没有可释放的外部资源，未单列测试。
