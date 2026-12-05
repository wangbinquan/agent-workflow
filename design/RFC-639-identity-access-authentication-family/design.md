# RFC-639 技术设计：identity-access 的认证一族归位

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `e879d97a9`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **按内容分层，文件粒度原样迁移**：函数体不改。只有两处为分层而拆：
   - `hashAuthToken`（令牌的 SHA-256 摘要，纯函数）从认证运行时拆进 domain：infrastructure 的三个凭据准入文件取它，不能反向取 application；
   - OIDC provider 服务拆成 application 的增删改查与 infrastructure 的连通性探测（§3）。
2. **OIDC 协议适配整体进 infrastructure**：
   - 进 `infrastructure/oidc/` 的是发现、端点解析与缓存、换码与 JWT 校验、身份获取、登录流状态；
   - 身份获取（`identity.ts`）含“走 id_token 还是 userinfo”的判定，但判定与对 IdP 的调用顺序绑在一起，原样留在适配层，不拆端口；
   - 只有不做 IO 的账户开通判定（`provisioning.ts`）进 domain。
3. **路由原样迁入 `inbound/http`**：
   - 登录与 OIDC 回调的编排今天就写在路由里（校验口令、换码、开通、建会话），本步不抽 application 用例，列为余项（§6，随 S15 的做法后续处理）；
   - 入站绑定因此直接取本模块的 infrastructure（口令哈希、OIDC 适配）；分层门不禁止这条边，design §3 把它列为目标外，在此登记。
4. **配置读取改为路由自己的窄端口**：
   - 路由声明 `AuthenticationConfigurationReads { read(): Config | Promise<Config> }`（`Config` 取自 shared），bootstrap 交入 system-operations
     的 `ApplicationConfigurationQueries`，结构上满足；
   - identity-access 不新增到 system-operations 的边。
5. **两个留在 legacy 的读者经 public 取**：
   - `mcp/server.ts` 取 `TokenCallAuditParticipant`、`TokenCallRecord` 两个类型，从 `public/participants`；
   - `auth/tokenRedaction.ts` 取 `REDACTED`、`redactMcpRecord`、`redactRepoUrl` 三个值，从 `public/types`；
   - 这五个符号在 S14 的后续步骤里随读者一起收回。
6. **审计参与者的 actor 类型改用本模块的 `AuthenticatedAuthoritySnapshot`**：与 legacy `Actor` 结构相同，调用方照旧可传；
   identity-access 的 application 不再取 `@/auth/actor`。
7. **认证运行时的装配进 `composition/authRuntime.ts`**：
   - 默认的凭据吊销回调仍取 `@/ws/revalidationHook`（组合层不在 R2 围栏内），随 `ws/` 一步改为必填注入；
   - `compatibleAuthRuntimeOf` 迁入 `infrastructure/local/`，它取本模块组合层的 `createAuthRuntimeFor`（infrastructure → composition，
     design §2 不建议，门不禁止），在此登记为余项；它服务的“传数据库句柄即可”的兼容入参只剩用例在用，随后续一步移进测试助手。

## 1. 文件去向

| 旧位置 | 新位置 | 层 |
| --- | --- | --- |
| `auth/application/authPersistence.ts` | `modules/identity-access/application/ports/authPersistence.ts` | application（端口） |
| `auth/application/authRuntime.ts` | `modules/identity-access/application/authRuntime.ts`（`hashAuthToken` 拆出） | application |
| — | `modules/identity-access/domain/authToken.ts`（`hashAuthToken`） | domain |
| `auth/application/maintenanceJobs.ts` | `modules/identity-access/application/tokenAuditMaintenanceJobs.ts` | application |
| `auth/application/patPolicy.ts` | `modules/identity-access/domain/patPolicy.ts` | domain |
| `auth/application/tokenCallAudit.ts` | `modules/identity-access/application/tokenCallAudit.ts` | application |
| `auth/application/tokenSnapshotRedaction.ts` | `modules/identity-access/domain/tokenSnapshotRedaction.ts` | domain |
| `auth/infrastructure/authPersistence.ts` | `modules/identity-access/infrastructure/authPersistence.ts` | infrastructure |
| `auth/infrastructure/tokenCallAudit.ts` | `modules/identity-access/infrastructure/tokenCallAuditPersistence.ts` | infrastructure |
| `auth/infrastructure/compatibleAuthRuntime.ts` | `modules/identity-access/infrastructure/local/compatibleAuthRuntime.ts` | infrastructure |
| `auth/composition.ts` | `modules/identity-access/composition/authRuntime.ts` | composition |
| `auth/passwords.ts` | `modules/identity-access/infrastructure/passwords.ts` | infrastructure |
| `auth/oidc/discovery.ts`、`endpoints.ts`、`tokens.ts`、`identity.ts`、`flow.ts` | `modules/identity-access/infrastructure/oidc/` 同名 | infrastructure |
| `auth/oidc/provisioning.ts` | `modules/identity-access/domain/oidcProvisioning.ts` | domain |
| `auth/oidc/providers.ts` | `modules/identity-access/application/oidcProviders.ts`（增删改查）+ `infrastructure/oidc/providerProbe.ts`（探测） | application / infrastructure |
| `routes/auth.ts`、`users.ts`、`oidc.ts`、`oidc-auth.ts`、`oidcResponse.ts` | `modules/identity-access/inbound/http/authRoutes.ts`、`userRoutes.ts`、`oidcProviderRoutes.ts`、`oidcAuthRoutes.ts`、`oidcResponse.ts` | inbound |

模块根 `composition.ts` 转出 bootstrap、`cli/` 与 `server.ts` 要用的工厂、类型与挂载函数。路由的挂载照 RFC-578 的做法经组合根转出。

## 2. 读者

| 读者 | 改法 |
| --- | --- |
| bootstrap（`commandBootstraps.ts`、`daemonModules/providerCore.ts`、`daemonSessionInput.ts`、`daemonStart.ts`、`maintenanceJobBindings.ts`、`maintenanceWorkerGraph.ts`） | 改取 identity-access 的组合根 |
| `cli/auth.ts`、`cli/userBootstrap.ts`、`server.ts` | 改取 identity-access 的组合根 |
| identity-access 内 7 个文件（组合层 2、infrastructure 4、application adapter 1） | 模块内改指；`hashAuthToken` 改取 domain；adapter 的 `Actor` 不动（S14 下一步） |
| `mcp/server.ts` | 两个类型改取 `public/participants` |
| `auth/tokenRedaction.ts` | 三个值改取 `public/types` |
| 用例（约 70 处） | 改 import 路径；读源码的锁改指新路径 |

## 3. OIDC provider 服务的拆分

现状：`auth/oidc/providers.ts` 的 `createOidcProvidersService(repository, secretBox)` 返回 `list / listPublic / findById / findBySlug /
resolveClientSecret / create / patch / remove / probe`。`probe(provider, fetcher)` 调 `resolveEndpoints(..., { forceFresh: true })` 并抓 JWKS
（`:213-327`）。其余方法只用仓储端口与 SecretBox。

目标：
- `application/oidcProviders.ts`：服务本体，`probe` 委托给注入的 `OidcProviderProbe` 端口：
  `probe(provider: OidcProvider, fetcher?: typeof fetch): Promise<ProbeResult>`；
  `ProbeResult`、`redactedProvider`、`OidcValidationError` 的转出原样保留。
- `infrastructure/oidc/providerProbe.ts`：原 `probe` 的方法体原样，导出 `createOidcProviderProbe()`。
- 组合根装配两者，bootstrap 的取法改为经组合根拿到装好的服务。

## 4. 行为对拍

- 函数体逐字迁移；import 路径与上面两处拆分之外不改。
- 日志服务名不变（各文件 `createLogger('…')` 的参数逐个核对）。
- 模块级状态的位置与形状不变：OIDC 登录流的 `pending` 表、端点的正负缓存与 JWKS 实例表都仍是各自文件里的模块级常量。
- 路由：路径、方法、`RouteMeta`、Cookie 名与属性、错误码、响应体原样。配置读取经新端口时，交入的仍是同一个 system-operations 对象。

## 5. 测试策略

新增 `tests/rfc639-identity-access-authentication-family-boundary.test.ts`：

1. **旧路径**：
   - 23 个旧文件不在；
   - `auth/` 下只剩 `actor.ts`、`tokenRedaction.ts`；
   - 全仓说明符扫描登记为 `RFC639_RULE`（RFC-624 共用扫描）。
2. **分层**：
   - domain 新文件只取 shared 与平台合同；
   - application 新文件不取 infrastructure / composition / `@/auth/`；
   - 入站绑定不取 system-operations，配置端口由路由声明。
3. **public**：
   - `public/operations.ts` 的导出只剩操作描述与句柄合同；
   - 新增的五个 public 符号各有一个 legacy 读者。
4. **拆分**：
   - `oidcProviders.ts` 不取 `fetch`、不取 infrastructure；
   - `providerProbe.ts` 含原 `probe` 的方法体（对拍文本）。
5. **负 fixture**：判据认得出伪造的违例。登记进 `architecture/guard-manifest.json`，带语料下限。

既有用例：
- 认证、会话、PAT、OIDC（发现、端点、换码、身份获取、开通、登录流、provider 管理与探测）、用户管理与令牌审计相关的用例，
  只改 import 路径与依赖形状，断言不变；
- 读旧路径的源码锁改指新路径；
- 账本：
  - RFC-395 横向目录账本删 9 条；
  - RFC-552 清单删 identity-access 的旧债；
  - public 类型偏差清单删一条；
  - `architecture/counts.json` 收紧。

## 6. 偏离与余项

- **入站绑定直接取本模块的 infrastructure**：口令校验、OIDC 换码与身份获取。登录与 OIDC 回调的编排留在路由里，抽成 application 用例另立。
- **`compatibleAuthRuntimeOf` 取本模块组合层**：它服务的兼容入参只剩用例在用，另立一步移进测试助手。
- **认证运行时的吊销回调默认取 `@/ws/revalidationHook`**：随 S14 的 `ws/` 一步改为必填注入。
- **五个为 legacy 读者新增的 public 符号**：随读者迁走（S14 后续步骤）收回。

## 7. RFC-294 演进

- **本步承担**：
  - W9-D 的 `auth/` 18 个文件与 5 个路由；
  - S9 余项里 identity-access 的 `public/operations` 旧债与一条类型偏差；
  - S17 的横向目录表归属 9 条。
- **留下**：§6 的四项；`auth/actor`、`auth/tokenRedaction` 与 HTTP 路由机制（S14 下一步）。
