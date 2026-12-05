# RFC-639 技术设计：identity-access 的认证一族归位

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `bfbba3d65`。§0 是设计门第 1 轮与实现门第 1 轮之后的版本（两道门的发现与处置见 §8、§9）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **按内容分层，文件粒度原样迁移**：函数体不改。为分层而拆的只有四处：
   - `hashAuthToken`（令牌的 SHA-256 摘要，纯函数）从认证运行时拆进 `domain/authToken.ts`。认证运行时、两个 infrastructure 凭据准入文件
     与登录路由取它。
   - OIDC provider 服务拆成三块（§3）：
     - application 的增删改查；
     - `application/ports` 的探测端口；
     - infrastructure 的探测实现。
   - `UserAccessError` 与 `UserAccessErrorKind` 从 `public/types.ts` 移进 `domain/userAccessError.ts`（见第 5 条）。
   - 认证运行时装配时读“测试夹具旧口令通道”标记的那一处移进 infrastructure（第 7 条）。
2. **OIDC 协议适配整体进 `infrastructure/oidc/`**：发现、端点解析与缓存、换码与 JWT 校验、身份获取、登录流状态。只有不做 IO 的账户开通判定
   （`provisioning.ts`）进 domain。身份获取里“走 id_token 还是 userinfo”的判定与对 IdP 的调用顺序绑在一起，原样留在适配层。
3. **路由原样迁入 `inbound/http`**：登录与 OIDC 回调的编排今天写在路由里（校验口令、换码、开通、建会话），本步不抽 application 用例（§6 余项）。
   入站绑定因此直接取本模块的 infrastructure（口令哈希、OIDC 适配）；分层门不禁止这条边，在此登记。
4. **配置读取改为路由自己的窄端口**：
   - `inbound/http/authRoutes.ts` 声明 `AuthenticationConfigurationReads { read(): Config | Promise<Config> }`（`Config` 取自 shared），
     `oidcAuthRoutes.ts` 取同一个声明；
   - bootstrap 交入的仍是 system-operations 的同一个配置对象，结构上满足；
   - identity-access 不新增到 system-operations 的边。
5. **public 的收与放**（架构报告把 legacy 目录里的读者算作消费方，路由迁入后它们读的符号就没有模块外读者了）：
   - 撤回：
     - `public/operations.ts` 的 `OidcProviderRepository`、`DrizzleOidcProviderRepository`（RFC-552 旧债，带一条 `Partial` 类型偏差）；
     - `public/commands.ts` 的 `UpdateOwnProfile`（文件只剩它，整个删除）；
     - `public/queries.ts` 的 `GetUserProfile`；
     - `public/types.ts` 的 `parseLocalBearerHeader`、`UserAccessError`、`UserAccessErrorKind`。
       路由改取模块内部；`platform/errors/domainErrors.ts` 只按名字认 `UserAccessError`，不 import，不受影响。
   - 新增：`public/types.ts` 转出 `REDACTED`、`redactMcpRecord`、`redactRepoUrl`，给留在 legacy 的 `auth/tokenRedaction.ts`。
   - 不新增：`mcp/server.ts` 自己声明只含 `record` 的审计端口，`server.ts` 交入 `core.tokenCallAudit`，结构上满足。
     若改为转出审计参与者，参与者签名里的 `unknown` 会添一条类型偏差。
6. **审计参与者的 actor 类型改用本模块的 `AuthenticatedAuthoritySnapshot`**（`public/participants.ts:83`）：与 legacy `Actor` 逐字段相同，
   只多 `readonly`，调用方照旧可传；identity-access 的 application 不再取 `@/auth/actor`。
7. **装配进模块根 `composition.ts`，模块根保持轻**：
   - 进根的是三个工厂：`createAuthRuntimeFor`、`createTokenCallAudit`、`createOidcProvidersFor`。RFC-294 design §2 规定，
     `composition.ts` 与 `composition/required-ports.ts` 之外不再放新装配。
   - 测试夹具旧口令通道的标记（`allowsLegacyDaemonTestAccess`，`db/client.ts:454`）改由 infrastructure 的
     `legacyDaemonTestAccessFor(db)` 读，原因是组合层不得取 `db/`；装配仍把 `input.db` 原样交给它。它单独一个文件
     （`infrastructure/legacyDaemonTestAccess.ts`）：取 `db/client` 的文件会被 RFC-629 S-10 的事务守卫当作 SQLite 文件，认证持久化不是。
   - 凭据吊销回调改为必填，模块根不取 `ws/`（RFC-347 的锁与 `createIdentityAccessRuntime` 的注释都写明本模块不带 WS import）。
     两个生产调用方本来就交了：daemon 交 WS 重验钩子，独立 CLI 交空操作。依赖旧缺省的用例改经用例助手 `createTestAuthRuntime`，缺省不变。
   - 四个挂载函数与 OIDC 探测适配器经只有转出的 `composition/routes.ts` 交给 bootstrap（RFC-439 的形状，同 system-operations）。
     `createOidcProvidersFor` 收 `prober`，由 HTTP 装配交入。模块根因此不带进路由、路由登记表与 OIDC 适配的模块级缓存；
     CLI、维护 worker 与 SQLite 内存池里的用例都取模块根（RFC-634 的池纯度锁）。
8. **撤掉“传数据库句柄即可”的兼容入参**：
   - `auth/infrastructure/compatibleAuthRuntime.ts` 只为五个凭据准入函数接受数据库句柄，内部取组合层建运行时
     （RFC-294 design §2 不允许 infrastructure 取 composition）。生产调用方（HTTP 与 WebSocket 准入）都交认证运行时，
     传句柄的只有两个用例文件的 9 处调用。
   - 这五个函数只收 `AuthRuntime`，文件删除；那 9 处改为先用 `createAuthRuntimeFor({ db })` 建运行时；
   - `rfc359-w12-provider-neutral-compatibility` 里只验这个兼容入参的一个用例随之删除。
9. **`cli/` 不取组合根**（`cli/` 不是入口根，取组合根算 R1 入边）：
   - `cli/auth.ts` 声明只含 `getLoginPolicy`、`setPasswordLoginEnabled` 的结构类型；
   - `cli/userBootstrap.ts` 声明只含 `isBootstrapRequired`、`completeBootstrap` 的结构类型，`hashPassword` 改由
     `UserCommandBootstrapInput` 注入；
   - `bootstrap/commandBootstraps.ts` 从组合根取 `hashPassword` 交入。

## 1. 文件去向

| 旧位置                                                                          | 新位置                                                                                                                                 | 层                           |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `auth/application/authPersistence.ts`                                           | `modules/identity-access/application/ports/authPersistence.ts`                                                                         | application（端口）          |
| `auth/application/authRuntime.ts`                                               | `modules/identity-access/application/authRuntime.ts`（`hashAuthToken` 拆出）                                                           | application                  |
| —                                                                               | `modules/identity-access/domain/authToken.ts`（`hashAuthToken`）                                                                       | domain                       |
| `auth/application/maintenanceJobs.ts`                                           | `modules/identity-access/application/tokenAuditMaintenanceJobs.ts`                                                                     | application                  |
| `auth/application/patPolicy.ts`                                                 | `modules/identity-access/domain/patPolicy.ts`                                                                                          | domain                       |
| `auth/application/tokenCallAudit.ts`                                            | `modules/identity-access/application/tokenCallAudit.ts`                                                                                | application                  |
| `auth/application/tokenSnapshotRedaction.ts`                                    | `modules/identity-access/domain/tokenSnapshotRedaction.ts`                                                                             | domain                       |
| `auth/infrastructure/authPersistence.ts`                                        | `modules/identity-access/infrastructure/authPersistence.ts`                                                                            | infrastructure               |
| `auth/infrastructure/tokenCallAudit.ts`                                         | `modules/identity-access/infrastructure/tokenCallAuditPersistence.ts`                                                                  | infrastructure               |
| `auth/infrastructure/compatibleAuthRuntime.ts`                                  | 删除（§0 第 8 条）                                                                                                                     | —                            |
| `auth/composition.ts`                                                           | 并入 `modules/identity-access/composition.ts`                                                                                          | composition                  |
| —                                                                               | `modules/identity-access/infrastructure/legacyDaemonTestAccess.ts`（`legacyDaemonTestAccessFor`，§0 第 7 条）                          | infrastructure               |
| `auth/passwords.ts`                                                             | `modules/identity-access/infrastructure/passwords.ts`                                                                                  | infrastructure               |
| `auth/oidc/discovery.ts`、`endpoints.ts`、`tokens.ts`、`identity.ts`、`flow.ts` | `modules/identity-access/infrastructure/oidc/` 同名                                                                                    | infrastructure               |
| `auth/oidc/provisioning.ts`                                                     | `modules/identity-access/domain/oidcProvisioning.ts`                                                                                   | domain                       |
| `auth/oidc/providers.ts`                                                        | `application/oidcProviders.ts` + `application/ports/oidcProviderProbe.ts` + `infrastructure/oidc/providerProbe.ts`（§3）               | application / infrastructure |
| `public/types.ts` 的 `UserAccessError`、`UserAccessErrorKind`                   | `modules/identity-access/domain/userAccessError.ts`                                                                                    | domain                       |
| `routes/auth.ts`、`users.ts`、`oidc.ts`、`oidc-auth.ts`、`oidcResponse.ts`      | `modules/identity-access/inbound/http/authRoutes.ts`、`userRoutes.ts`、`oidcProviderRoutes.ts`、`oidcAuthRoutes.ts`、`oidcResponse.ts` | inbound                      |

模块根 `composition.ts` 转出 bootstrap 与 `server.ts` 要用的工厂与类型；挂载函数与 OIDC 探测适配器在 `composition/routes.ts`（新增，
只有转出，§0 第 7 条）。

## 2. 读者

| 读者                                                                                                                                                                                                                        | 改法                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| bootstrap：`commandBootstraps.ts`、`daemonApplication.ts`、`daemonHttpComposition.ts`、`daemonModules/providerCore.ts`、`daemonSessionInput.ts`、`daemonStart.ts`、`maintenanceJobBindings.ts`、`maintenanceWorkerGraph.ts` | 改取 identity-access 的组合根；`daemonHttpComposition.ts` 改调 `createOidcProvidersFor`           |
| `server.ts`                                                                                                                                                                                                                 | 类型取组合根，挂载函数取 `composition/routes.ts`                                                  |
| `cli/auth.ts`、`cli/userBootstrap.ts`                                                                                                                                                                                       | 结构类型与注入（§0 第 9 条）                                                                      |
| identity-access 内取 `@/auth/` 的 6 个文件：组合层 2、infrastructure 4                                                                                                                                                      | 模块内改指；`hashAuthToken` 改取 domain；`localCredentialAdmission.ts` 去掉兼容入参（§0 第 8 条） |
| identity-access 内从 `public/types` 取 `UserAccessError` 的 10 个文件                                                                                                                                                       | 改取 `domain/userAccessError.ts`                                                                  |
| `mcp/server.ts`                                                                                                                                                                                                             | 自己声明审计端口（§0 第 5 条）                                                                    |
| `auth/tokenRedaction.ts`                                                                                                                                                                                                    | 三个值改取 `public/types`                                                                         |
| 用例与用例助手                                                                                                                                                                                                              | 见 §5                                                                                             |

## 3. OIDC provider 服务的拆分

现状（`auth/oidc/providers.ts`）：

- `createOidcProvidersService(deps)` 的入参是联合 `{ repository, secretBox } | { db, secretBox }`（`:66-73`），`db` 形态当场建
  `DrizzleOidcProviderRepository`。生产（`bootstrap/daemonHttpComposition.ts:260`）与 8 个用例文件都用 `db` 形态。
- `probe(provider, fetcher = globalThis.fetch)`（`:213-298`）调 `resolveEndpoints(..., { forceFresh: true })`、抓 JWKS，再按 RFC-220 §5 判就绪。
- `ProbeResult` 引用 `endpoints.ts:20` 的 `EndpointSource`。

目标：

- `application/ports/oidcProviderProbe.ts`：声明 `EndpointSource`、`ProbeResult`（原样）、`OidcProviderProbe { probe(provider, fetcher?) }`。
  `infrastructure/oidc/endpoints.ts` 改取这里的 `EndpointSource`，不再自己声明（application 不得取 infrastructure，类型也不行）。
- `application/oidcProviders.ts`：服务本体，入参只剩 `{ repository, secretBox, prober }`，`probe` 方法转给端口，不再有默认 fetcher；
  `OidcProvidersService`、`redactedProvider` 与其余方法原样。
- `infrastructure/oidc/providerProbe.ts`：`createOidcProviderProbe()`，方法体是原 `probe` 逐字，`fetcher = globalThis.fetch` 的默认值
  在这里，所以路由（原 `oidc.ts:172`）不传 fetcher 时行为不变。
- 组合根 `createOidcProvidersFor({ db, secretBox, prober })`：装 Drizzle 仓储与交入的探测。bootstrap 的 HTTP 装配交
  `createOidcProviderProbe()`（取自 `composition/routes.ts`）；用例经助手 `createTestOidcProviders` 同样交真实探测，因此
  `rfc220-probe` 的 8 处 `svc.probe(p, fetcher)` 仍走真实探测。
- 探测与登录路由取同一个 `infrastructure/oidc/endpoints` 模块，端点的正负缓存与 JWKS 实例表仍只有一份。

## 4. 行为对拍

- 函数体逐字迁移；import 与 §0 第 1、7、8、9 条之外不改。
- 日志服务名不变：本族唯一的 `createLogger('token-audit')`。
- 模块级状态的位置与形状不变：`flow.ts` 的 `pending` 表，`endpoints.ts` 的正负缓存与 JWKS 实例表。
- 路由：路径、方法、`RouteMeta`、Cookie 名与属性、错误码、响应体原样；`auth` 与 `oidcAuth` 两组路由收到的配置对象仍是 bootstrap 交入的同一个。
- 认证运行时：测试夹具旧口令通道的判定仍按交入的那个数据库对象；吊销回调两个生产调用方交的值不变（用例助手保留旧缺省）。

## 5. 测试策略

新增 `tests/rfc639-identity-access-authentication-family-boundary.test.ts`：

1. **旧路径**：
   - 23 个旧文件不在；
   - `auth/` 下只剩 `actor.ts`、`tokenRedaction.ts`；
   - `public/commands.ts` 不在；
   - 全仓说明符扫描登记为 `RFC639_RULE`（RFC-624 共用扫描，旧前缀 `auth/application/`、`auth/infrastructure/`、`auth/oidc/` 加单文件）。
2. **分层**：
   - domain 新文件只取 shared 与平台合同；
   - application 新文件不取 infrastructure、composition 与 `@/auth/`；
   - 入站绑定不取 system-operations，配置端口只在 `authRoutes.ts` 声明一次；
   - identity-access 的组合根不取 `db/`、`ws/`、入站绑定与 OIDC 适配，`composition/routes.ts` 只有转出；
   - infrastructure 与 `cli/` 不取任何模块的 composition。
3. **public**：
   - 撤回的七个名字不再出现在任何 public 文件；
   - `public/operations.ts` 的导出只剩操作描述与句柄合同；
   - 新增的三个符号由 `auth/tokenRedaction.ts` 读取；
   - `mcp/server.ts` 不取 identity-access 的审计类型。
4. **拆分与装配**：
   - `oidcProviders.ts` 不取 `fetch`、infrastructure 与仓储实现；
   - `providerProbe.ts` 含原 `probe` 的方法体（对拍文本）；
   - 探测与 OIDC 登录路由取同一个 `endpoints` 模块；
   - `createAuthRuntimeFor` 把 `input.db` 原样交给 `legacyDaemonTestAccessFor`，后者把它交给 `allowsLegacyDaemonTestAccess`；
   - bootstrap 给 `auth` 与 `oidcAuth` 两组路由交同一个 `configuration`；HTTP 装配给 OIDC provider 服务交探测；
   - 凭据吊销回调必填，两个生产调用方都交；
   - 五个凭据准入函数的第一个参数是 `AuthRuntime`。
5. **负对照**：每条判据（含具名的路径判定）认得出伪造的违例，安全的兄弟路径不算。登记进 `architecture/guard-manifest.json`，带语料下限。

既有用例（按路径与符号 grep 选出，不按 import 闭包选，读源码的锁 import 闭包选不到）：

- **只改 import 路径或依赖形状**（断言不变）：认证、会话、PAT、OIDC（发现、端点、换码、身份获取、开通、登录流、provider 管理与探测）、
  用户管理、令牌审计、用户 CLI 的用例与助手。
  - 用到 `createOidcProvidersService({ db, ... })` 的 8 个文件改用助手 `createTestOidcProviders`（真实探测）；
  - 依赖吊销回调旧缺省的 8 个文件改用助手 `createTestAuthRuntime`（缺省不变）；用户 CLI 的用例照独立 CLI 交空操作，并交入 `hashPassword`。
- **读源码、钉旧路径或旧形状的锁，改指新位置**（每条保留原意）：
  - `test-suite-policy`（经 `.github/workflows/maintenance-soak-nightly.yml`）；
  - `rfc619-util-emptied-boundary`（RFC-619 迁移表的目的地 `routes/oidcResponse`）；
  - `rfc443-oidc-into-auth`；
  - `routes-no-cast`（白名单键由文件名改为 src 路径）；
  - `auth-session`（Authorization 读者扫描的范围）；
  - `rfc305-architecture-lock`；
  - `rfc551-public-unconsumed-sweep-lock`、`rfc552-public-operations-exemption-lock`、`rfc294-architecture-preflight` 的
    `PUBLIC_SURFACE_DEBT`；
  - `rfc359-w4-d9-adapters`、`rfc359-w31-provider-fixture-registration`；
  - `rfc349-auth-provider-contract`、`rfc349-auth-token-audit-provider`、`rfc349-auth-caller-closure`；
  - `rfc347`（组合根的取用方清单、模块根不取 `ws/`）、`rfc440`、`rfc441`、`rfc472` 与 `rfc247-token-audit` 中读旧路径的断言；
  - `architecture/rfc624-migration-reference-guard`（登记的规则 31 → 32）；
  - `docs-implementation-parity`；
  - `architecture/rfc390-neutral-http-binding`（HTTP 装配名单的 `createOidcProvidersService` 换成 `createOidcProvidersFor`，加 `createOidcProviderProbe`）；
  - `rfc629-ci-optimization-invariants`（可变单例名单里的 `auth/oidc/{endpoints,flow}.ts`，不改不会变红，但会悄悄失效）。
- **用例助手的相对 import**：`helpers/sharedPoolReset.ts`、`helpers/realtimeRuntime.ts`、`fixtures/rfc338-maintenance-contention-worker.ts`。
- **账本**：
  - RFC-395 横向目录账本删 9 条；
  - RFC-317 T25 的开放 Record 账本销 identity-access 一条（`UserAccessError` 的 details 包离开 public）；
  - RFC-552 清单删 identity-access 的旧债；
  - public 类型偏差清单删一条；
  - `architecture/counts.json` 收紧；
  - `architectureReport.ts` 的 legacy owner 表保留旧条目，报告要能在旧的 rev 上跑。

## 6. 偏离与余项

- **入站绑定直接取本模块的 infrastructure**：口令校验、OIDC 换码与身份获取。登录与 OIDC 回调的编排抽成 application 用例另立。
- **OIDC 探测的就绪判定留在探测适配器里**：与上一条一起抽。
- **为 `auth/tokenRedaction.ts` 新增的三个 public 符号**：随它迁走（S14 下一步）收回。

## 7. RFC-294 演进

- **本步承担**：
  - W9-D 的 `auth/` 18 个文件与 5 个路由；
  - 认证运行时的吊销回调改为必填注入（原定随 `ws/` 一步做，实现门指出模块根取 `ws/` 违反既有的锁，提前到本步）；
  - S9 余项里 identity-access 的 `public/operations` 旧债与一条类型偏差，另撤回四个只剩路由在读的 public 符号；
  - S17 的横向目录表归属 9 条；
  - 去掉一条 infrastructure → composition 的边（兼容入参）。
- **留下**：§6 的三项；`auth/actor`、`auth/tokenRedaction` 与 HTTP 路由机制（S14 下一步）。

## 8. 设计门记录

第 1 轮（派生只读 subagent，只审功能；在 HEAD 语料上叠加本 RFC 的改动做内存模拟）结论“未就绪”，四个阻断与五条应修全部采纳：

- **B1**：路由迁入后，四个 public 符号没有模块外读者，未消费计数 0 → 4。撤回（§0 第 5 条）。
- **B2**：转出审计参与者会添一条 `unknown` 类型偏差，偏差计数停在 9。改为 `mcp/server.ts` 自己声明端口。
- **B3**：组合层取 `db/client`，`composition-forbidden-import-files` 0 → 1。改由 infrastructure 读（§0 第 7 条）。
- **B4**：`cli/` 取组合根算 3 条 R1 入边。改为结构类型加注入（§0 第 9 条）。
- **应修**：
  - 读者表补 `daemonApplication.ts`、`daemonHttpComposition.ts`；
  - OIDC 拆分写清入参联合、`EndpointSource` 的位置、默认 fetcher 与真实探测的装配；
  - 装配放模块根；
  - 补全要改指的锁，并按 grep 选用例；
  - 边界用例补四条判据。
- **本会话追加**：撤掉兼容入参（§0 第 8 条）。原稿把 infrastructure → composition 列为余项，但 RFC-294 design §2 明文不允许这条边，
  而生产调用方并不用这个入参。

门的模拟结果：四处修正全部叠加后，`legacy-horizontal-files` 40 → 17、`public-surface-deviations` 9 → 8；
未消费 public 符号、不可达文件、跨 context 内部文件对、越 DAG 边、模块分层与组合层各门都不升；没有 R1、R2 边。

## 9. 实现门记录

第 1 轮（派生只读 subagent，只审功能，逐个跑了它指出的用例）结论“未就绪”，四个阻断、两条应修与几条小项全部采纳：

- **B1**：RFC-624 共用扫描的规则清单仍是 31 条。登记 `RFC-639`，改为 32。
- **B2**：`rfc443` 改指后的语料下限写成了 100，identity-access 与 `auth/` 合计只有 86 个文件。改为不低于 80。
- **B3**：RFC-347 的锁未在 §5 清单里。它钉住组合根的取用方，又要求 identity-access 的组合根不含 `/ws/`。取用方清单补四个 bootstrap 文件；
  吊销回调改为必填，模块根不再取 `ws/`（§0 第 7 条）。
- **B4**：RFC-634 的 SQLite 内存池纯度锁。模块根转出挂载函数、装配探测，把路由登记表、操作目录与 OIDC 端点 / 登录流两个可变单例带进了
  6 个池内用例的 import 闭包。挂载函数与探测适配器移到只有转出的 `composition/routes.ts`，`createOidcProvidersFor` 改收 `prober`
  （§0 第 7 条）。
- **应修**：
  - `rfc390` 的 HTTP 装配名单补新名；
  - 边界用例的内联路径判定抽成具名函数，逐个加负对照；
  - “方法体逐字”的说法改为“关键语句都在”：逐字对照由两道门做过，用例只钉关键语句。
- **小项**：
  - 前端 `settings.tsx` 一处注释的旧路径改指；
  - e2e 规格头部注释里的 `file:line` 锚点保持历史原样（行号本就随时间漂移，无校验）；
  - `route-error-code-coverage` 读 `git ls-files`，未暂存时会报旧路径 ENOENT，提交后自然消失。

集中验证（本机 SQLite 全量，跑在实现门修正之前、期间又改了文件，结果只用来找问题）另查出三处本人遗漏，已修：

- RFC-629 S-10 的事务守卫：`legacyDaemonTestAccessFor` 起初放在认证持久化文件里，那个文件因取 `db/client` 被当作 SQLite 文件，
  它的中立会话事务被数成裸事务。读取移到单独的 `infrastructure/legacyDaemonTestAccess.ts`。
- RFC-317 T25 的开放 Record 账本：identity-access 那一条（`UserAccessError` 的错误 details 包）随这个类离开 `public/types.ts`，销账。
- RFC-440 的锁：legacy `auth/tokenRedaction.ts` 原先只许取 `auth/application`、不许取任何模块；脱敏规则进了 identity-access 的 domain，
  改为只许取 identity-access 的 public。
