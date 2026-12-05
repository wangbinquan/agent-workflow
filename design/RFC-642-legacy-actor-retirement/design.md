# RFC-642 技术设计：退役 legacy `auth/actor.ts`

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `81086f5a8`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **类型：每个使用方 context 在自己的 `application/ports/actor.ts` 声明一次**：
   - 内容只有 `export type Actor = AuthenticatedAuthoritySnapshot`，以类型取 identity-access 的 public 参与者。
     所有 context 都可以有这条 authority-type-only 边（`rfc294Gates.ts:510-516`）。用到来源类型的 context 同文件加
     `export type ActorSource = Actor['source']`。
   - 本 context 其余文件（含入站绑定）从这里取，于是：
     - 约 20 条“绑定只取本模块”的锁判据不变（`rfc577:71-97` 一类只认本模块的 application / domain / public）；
     - RFC-305 的复核清单每个 context 只多一行，而不是 139 行。
   - application/ports 里给他模块 public 类型起本域别名已有先例（`event-center/application/ports/eventCenterPorts.ts:8`），
     10 个 ports 文件已经以类型取 identity-access public。
   - **保留 `Actor` 这个名字**：
     - 它是全仓对“请求主体”的叫法，变量、函数名、锁里的类型名都用它；
     - 能力伪造启发式（`rfc294Gates.ts` 的 `SENSITIVE_TYPE`）按 `…Actor` 认它，换成 `…Snapshot` 会让这类检查静默失效（设计门 S1）。
   - **identity-access 自己**用本模块的原名 `AuthenticatedAuthoritySnapshot`：
     - `application/adapters/event-automation-adapter.ts:34` 的 `as Actor` 随之去掉。`admitted.actor` 是 `LegacyActorProjection`
       （`public/participants.ts:204`），本来就能赋给它；
     - preflight 的伪造账本因此少一条，是真的少了一次强转。
   - **resource-catalog 的两个 domain 作者门**（`domain/scriptAuthorGate.ts`、`domain/codeHostAuthorGate.ts`）只读
     `actor.permissions`：改用同一 domain 已有的 `ResourceAclActorProjection`（`domain/resourceAccess.ts:19`），domain 不去取 application。
   - **bootstrap 与 legacy 目录**没有自己的 ports：
     - 直接以类型取 identity-access public，在 import 处改名为 `Actor`，引用不动；
     - `server.ts`、`ws/` 三个文件、`cli/package.ts`、`bootstrap/daemonHttpComposition.ts`、`bootstrap/daemonModules/providerCore.ts`
       已在 RFC-305 清单上，`auth/tokenRedaction.ts`、`mcp/tools.ts`、`mcp/server.ts` 新增三行；
     - RFC-380 只许 providerCore 取 identity-access（`rfc380-daemon-module-bundles.test.ts:260-266`）：其余四个 bundle
       （digitalEmployee、intent、resourceCatalog、taskExecution）从 `./providerCore` 取，providerCore 转出这个类型；
     - RFC-639 ③（`rfc639…:420-434`）的本意是 `mcp/server.ts` 不取 identity-access 的**审计类型**（RFC-639 design §0 第 5 条、B2）。
       锁改为：它对 identity-access 只以类型取 public 的这一项，审计端口仍自己声明。
2. **取用函数：`platform/http/requestPrincipal.ts` 改为泛型**：
   - `requestPrincipalOf<P extends RequestPrincipal = RequestPrincipal>(c): P`，不在时抛 `UnauthorizedError('no actor on context')`；
     `tryRequestPrincipalOf<P …>(c): P | null`。读法、强转、错误与旧 `actorOf` / `tryActorOf`（`auth/actor.ts:94-103`）相同。
     快照能赋给 `RequestPrincipal`，缺省类型实参让既有调用照常编译；
   - 绑定写 `requestPrincipalOf<Actor>(c)`：373 处 `actorOf` 与 1 处 `tryActorOf`，共 55 个文件；identity-access 自己的 20 处写
     `requestPrincipalOf<AuthenticatedAuthoritySnapshot>(c)`；
   - `Parameters<typeof actorOf>[0]` 共 19 处、7 个文件，改为 hono 的 `Context`；
   - 不在每个 context 放一个 `actorOf` 包装：包装要取 hono，只能放 inbound，而“绑定只取本模块”的锁不认 inbound 内的相对 import。
3. **铸造函数不再在生产代码里共享**：
   - 生产侧唯一调用在 memory 的 `infrastructure/memoryCatalogOperations.ts:225`（`currentActor`）。不做 IO 的组合抽到 memory
     application 的纯函数 `actorFromAccount`；infrastructure 只做重读。这是 RFC-294 S13“不做 IO 的规则离开 infrastructure”的方向，
     也让等价可以直接断言。
   - 与 `buildActor` 逐项相同：
     - 账户权限经 `resolveEffectiveAccountPermissions`，PAT 再以 `['memory:update']` 经 `resolveTokenPermissions` 收窄；
     - `user` 原样展开冻结，连同重读出的 `accessRevision`（设计门 N3）；
     - PAT 用途缺省 `mcp_only`；
     - 字段顺序不变。
   - 名字不以 create / mint 开头：它返回的是值，不是带品牌与登记表的能力（伪造启发式只管后者）。memory 自己读 identity-access 表
     这笔旧债仍归 S17。
   - 用例夹具改用 `tests/helpers/auth/actor.ts`：`Actor`、`ActorSource`、`buildActor`、`actorOf`、`tryActorOf`，用例只改 import 路径。
   - `restoreActorSnapshot` 全仓零调用（设计门 S3），直接删。
4. **`auth/actor.ts` 删除**，旧位置不留转出。

## 1. 文件去向

| 旧内容                   | 新位置                                                                                                                                             |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Actor` / `ActorSource`  | 各 context 的 `application/ports/actor.ts`（`= AuthenticatedAuthoritySnapshot`）；identity-access 用原名；bootstrap 与 legacy 目录在 import 处改名 |
| `ActorUser`              | 无读者，删                                                                                                                                         |
| `actorOf` / `tryActorOf` | `platform/http/requestPrincipal.ts` 的 `requestPrincipalOf` / `tryRequestPrincipalOf`（泛型）                                                      |
| `buildActor`             | memory application 的 `actorFromAccount`（生产）；`tests/helpers/auth/actor.ts`（用例）                                                            |
| `restoreActorSnapshot`   | 删（零调用）                                                                                                                                       |

## 2. 读者与改法

- **生产侧 181 个文件**：180 个经 `@/auth/actor`，另有 `auth/tokenRedaction.ts` 经 `./actor`。在语法树上改：
  - 17 个使用方 context 各新增 `application/ports/actor.ts`。本 context 的文件以相对路径取它（`@/modules/<本模块>/application/…`
    在 RFC-577 一类判据里算“本模块 public 之外”）；
  - 调用 `actorOf(x)` → `requestPrincipalOf<Actor>(x)`，`tryActorOf(x)` 同理；
  - `typeof actorOf` 出现在别处一律报错停下；
  - 已有的同一说明符 import 合并，字符串字面量不碰（RFC-639 的教训）。
- **用例 329 个文件**：说明符改指 `tests/helpers/auth/actor.ts`（相对路径），含两处动态 import（`rfc243-call-workflow.test.ts:935`、
  `rfc287-t13-deferred-prep.test.ts:1163`）。没有 `mock.module('@/auth/actor')`。
- **按原文读旧路径、名字或调用的锁**，逐条改指新位置并保留原意（设计门 S1、S2 与实现门的核对结果）：
  - 依赖面与白名单：
    - rfc437、rfc439、rfc371 的传输层白名单把 `@/auth/actor` 换成 `@/platform/http/requestPrincipal`；rfc371 另收 identity-access
      public 参与者（run-observability 的 ports 文件）；
    - rfc501～rfc504 的闭集去掉 `@/auth/actor`（actor 改取本模块端口，已在闭集内），负对照的伪造 import 随之改指端口；
    - rfc506 的精确清单、rfc639 ③（`mcp/server.ts` 只以类型取 public 的这一项）；
    - 判据只认本模块的 rfc436、rfc577～rfc590 不用改（绑定取的是本模块 `application/` 与 platform）；
  - 文本与正则锁：rfc103、rfc104、rfc201、rfc326、rfc270、rfc453（`actorOf(c)` 改为 `requestPrincipalOf<Actor>(c)`）。
    按 `actor: Actor` 认的锁（fusion-engine、rfc466、rfc486、rfc553、rfc345-workgroup-task-room-provider，以及 rfc345 两处
    `/…|Actor/` 正则）因名字保留而照常成立，不用改；
  - 账本：
    - rfc347 的调用清单：`buildActor(` 为空，`actorFromAccount(` 是定义文件与 memory 的调用处；
    - rfc305：复核清单多 20 行；role 读者清单里 `auth/actor.ts` 换成 memory 的 `actorFromAccount.ts`（入参名 `user`，判据看得见它）；
    - rfc639 的 `auth/` 目录清单（只剩 `tokenRedaction.ts`）；
    - preflight 的伪造账本少 event-automation 一条；
    - `architectureReport.ts` 的 legacy 文件归属表去掉 `auth/actor.ts`；
    - RFC-624 规则清单与标题（35 条）；
  - 会静默变空的：
    - rfc349-postgresql-daemon-system-identity、rfc285-b3、rfc345 的“组合根 / 调度臂不手捏 actor”改为同时认 `buildActor(` 与
      `actorFromAccount(`；
    - rfc344、rfc349-resource-catalog-t4、rfc345 的 public 面检查改认端口路径；
    - rfc400 的泄漏判据改认各 context 的 ports 文件，并补一组与真实别名同形的夹具；
  - rfc247 的用例原来只跑共享 builder，现在跑的是用例夹具；另加一组直接驱动 identity-access `projectDirectLegacyActor`
    的用例，把同一推导钉在生产路径上。

## 3. 行为对拍

- **取用**：同一个上下文键、同一次强转；缺主体时同一个 `UnauthorizedError` 与消息。
- **memory 的铸造**：见 §0 第 3 条；新用例对 session 与 PAT 两种输入，直接比 `actorFromAccount` 与 `buildActor` 的结果。
- **类型**：只改编译期，不改运行时对象。设计门在内存里模拟过同形的全量改写，tsgo 的错误集与 HEAD 相同。

## 4. 测试策略

新增 `tests/rfc642-legacy-actor-retirement-boundary.test.ts`：

1. **旧路径**：`auth/actor.ts` 不在；全仓说明符扫描登记为 `RFC642_RULE`。
2. **类型**（语法树判定）：
   - 生产代码里声明 `Actor` 的只有各 context 的 `application/ports/actor.ts`，外加 development-automation application 里四个早已存在的
     私有别名（`type Actor = DirectAuthenticatedAuthority`，RFC-497 起，指受信授权），逐个钉死；
   - 每个 ports 文件只有这个别名（与可选的 `ActorSource`），且别名指向 identity-access public 的快照；
   - 模块文件里取 `Actor` 的，都取本模块的 ports 文件；
   - resource-catalog 的两个作者门不取 application。
3. **取用**：
   - 两个泛型函数返回放进上下文的同一个对象；
   - 缺主体时抛 401 且消息不变，`try` 版返回 null；
   - 生产代码里没有名为 `actorOf` / `tryActorOf` 的声明。
4. **铸造**：
   - 生产代码里没有名为 `buildActor` / `restoreActorSnapshot` 的函数；
   - memory 的 `currentActor` 经 `actorFromAccount` 组合；
   - `actorFromAccount` 与用例助手的 `buildActor` 对 session、PAT 两种输入给出相同字段、相同权限点集合，且都已冻结。
5. **负对照**：判据认得出伪造的违例。登记进 `architecture/guard-manifest.json`，带语料下限。

既有用例与账本见 §2；RFC-624 规则清单 34 → 35；`counts.json` 收紧。

## 5. 偏离与余项

- **偏离**：RFC-294 plan S14 第 1 项写 `auth/` 归 identity-access。本步的处理：
  - 类型留在 identity-access 已有的 public 快照，由各 context 的 ports 声明消费；
  - 取用函数归 `platform/http`（以值跨界只能在 platform）；
  - 铸造函数不再共享。
- **余项**：
  - memory 的重读与组合（S17：改为 identity-access 的事务内 current authority 参与者）；
  - 入站绑定改走 `CommandContext` / `QueryContext`（W9-C）后，各 context 的 `Actor` 别名与取用函数的类型实参随之退场；
  - bootstrap 与 legacy 目录里改名导入的 `Actor`，随 `ws/`、`mcp/` 的迁移进各自 owner 的 ports。

## 6. RFC-294 演进

- **本步承担**：
  - 仓里取用最多的 legacy 文件退役；
  - 每个 context 对 identity-access 权限快照的依赖收拢成一个显式声明；
  - memory 的一处不做 IO 的规则离开 infrastructure。
- **留下**：`auth/tokenRedaction.ts`（S14 下一步）、`ws/`、`mcp/`。

## 7. 设计门记录

派生只读 subagent（只审功能），在内存里对 HEAD 模拟了全量改写（直接取 identity-access 的方案），跑了 tsgo、架构报告与 762 个读源码 /
架构用例文件的前后对比。

- **B1（阻断）**：约 20 条锁不许绑定、bundle、`mcp/server.ts` 取 identity-access，直接取会全红，RFC-305 清单要多 139 行。
  采纳：改为每个 context 一个 ports 别名（§0 第 1 条）。
- **S1**：读原文的文本、正则锁与账本会红。采纳，列入 §2。
- **S2**：几条守卫会静默变空；新用例 #4 要有可执行的判据。采纳：抽出纯函数直接断言，相关守卫改指它（§0 第 3 条、§4）。
- **S3**：用例助手要导出 `ActorSource`；两处动态 import；`restoreActorSnapshot` 零调用。采纳。
- **N1～N4**：
  - 计数更正（§2）；
  - `Parameters<typeof actorOf>[0]` 的 19 处（§0 第 2 条）；
  - memory 保留 `user` 原样展开（§0 第 3 条）；
  - 新用例不再重复 rfc640 的上下文键检查（§4）。
- **核实为正确的**：
  - 架构报告只有 legacy 横向文件 13 → 12；
  - 快照能赋给 `RequestPrincipal`；
  - 只读化不引出新的编译错；
  - `buildActor` 生产侧只有 memory 一处；
  - 用例助手放在 `tests/helpers` 没有规则拦。

## 8. 实现门与集中验证记录

- **集中验证**：
  - tsgo、eslint、oxlint、prettier 无告警；工作树架构报告只有 `legacy-horizontal-files` 13 → 12；
  - 本机全量 SQLite 后端用例（3299 个文件，四分片）：
    - 查出 rfc447 钉住仓库组路由对本模块的精确 import 清单（多了本模块的 actor 端口，已补）；
    - 其余新红是实现门已指出的四处（下文）；
    - rfc396-mr-bridge 两例、rfc167-dynamic-workflow-engine 两例负载超时（5 s），单独跑 66 例全过；
  - 门后改动涉及的 20 个文件（新用例、各账本、memory 的移动与补丁用例、rfc247、rfc380、depcheck、guard-manifest 元用例等）
    再跑 325 例全过。
- **实现门**（派生只读 subagent，只审功能）4 阻断、2 应修与若干小项，全部采纳：
  - 新用例 ② 漏算 development-automation application 里四个早已存在的私有别名 `type Actor = DirectAuthenticatedAuthority`
    （RFC-497 起，指受信授权）：逐个钉死，不计入 ports；
  - 新用例 ④ 按一行原文认 memory 的调用，格式化后断行：改为折叠空白后匹配；
  - rfc347 的子串扫描也会扫到定义文件（与原来扫到 `auth/actor.ts` 同理）：清单补上定义文件；
  - rfc371 的白名单补 identity-access public 参与者（run-observability 的 ports 文件），并改写 RFC-630 那句过期注释；
  - rfc344 改为按端口路径的模式认，不只认一种写法；
  - 本设计 §0、§2、§4 与代码对齐（计数、实际改过与不用改的锁、四个私有别名）；
  - 小项：
    - memory 的纯函数入参改名 `user`，RFC-305 的 role 读者清单因而看得见它，取代原来的 `auth/actor.ts`；
    - rfc247 另加驱动 identity-access `projectDirectLegacyActor` 的用例，同一推导钉在生产路径上；
    - rfc400 补与真实别名同形的泄漏夹具与直接取快照的对照；
    - 新用例补调用判据的负对照；
    - identity-access 快照类型补回 `purpose` / `patId` / `authorityRevision` 的字段说明；
    - providerCore 的转出挪到原接口说明之前；
    - `.dependency-cruiser.cjs` 一句过期注释。
