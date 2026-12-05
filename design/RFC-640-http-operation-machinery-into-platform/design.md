# RFC-640 技术设计：HTTP 操作机制归 platform/http

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `6c34a4353`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **请求主体的中立合同进 `platform/contracts`**：
   - 新文件 `platform/contracts/requestPrincipal.ts` 声明 `RequestPrincipalSource`（`'session' | 'pat' | 'daemon'`）与 `RequestPrincipal`
     （`user.id`、`source`、`permissions`、`purpose?`）；
   - 字段只取 platform 的机制实际读的几项：登记表的闸门读来源、PAT 用途与权限点，操作记录读用户 id；删除快照与删除确认读来源；
     绑定调用器原样转交请求主体；
   - identity-access 铸出的完整 `Actor` 在结构上满足它，取用方照旧可传。
2. **取用函数进 `platform/http`**：新文件 `platform/http/requestPrincipal.ts` 只有 `tryRequestPrincipalOf(c)`。它读认证中间件放在 Hono
   上下文 `actor` 键上的对象，与 legacy `tryActorOf` 同一读法（同一个键、同样的强转）。登记表改用它，不再取 `@/auth/actor`。
3. **登记表与操作路由迁入 `platform/http`**：
   - `routes/registry.ts` → `platform/http/routeRegistry.ts`，`routes/operationRoute.ts` → `platform/http/operationRoute.ts`；
   - 函数体与模块级状态（元数据表、路由操作接收端的 WeakMap）逐字迁移，只改 import；
   - 闸门留在 platform：它只按路由自己的声明比对请求主体的事实；权限点集合、PAT 用途与来源都由 identity-access 的认证中间件算出并放在上下文里，
     判定所需的认证事实已经由 identity-access 注入。
4. **`operationAuthority` 归 identity-access，不进 platform**：
   - review-2026-12-04 把它列在 `platform/http` 名下；它的三个函数只是调用 identity-access 的 `DirectAuthorityBinding`
     （`authorityForLegacyProjection`、`legacyProjectionForAuthority`），参数与返回都是 identity-access 的 public 类型；
   - platform 不得取模块，所以三个函数从 identity-access 的 `public/participants.ts` 转出，参数从 legacy `Actor` 改为本模块的
     `AuthenticatedAuthoritySnapshot`（逐字段相同，只多 `readonly`）。函数体不变。
5. **platform 余下三处改用中立合同**：
   - `operations/boundOperationInvoker.ts` 的 `createBoundOperationInvoker(app, actor)` 收 `RequestPrincipal`：它只把对象原样
     `context.set('actor', actor)`，对象身份不变；
   - `http/deleteSnapshot.ts` 的 `captureDeleteSnapshot` 与 `http/deleteConfirm.ts` 的 `assertTokenDeleteConfirm` 只读来源，分别改收
     `RequestPrincipal` 与 `RequestPrincipalSource`；
   - 这样 `platform/` 不再取 `@/auth/`。

## 1. 文件去向

| 旧位置                         | 新位置                                                             |
| ------------------------------ | ------------------------------------------------------------------ |
| `routes/registry.ts`           | `platform/http/routeRegistry.ts`                                   |
| `routes/operationRoute.ts`     | `platform/http/operationRoute.ts`                                  |
| `routes/operationAuthority.ts` | identity-access `public/participants.ts` 末尾（三个函数）          |
| —                              | `platform/contracts/requestPrincipal.ts`（新）                     |
| —                              | `platform/http/requestPrincipal.ts`（新，`tryRequestPrincipalOf`） |

## 2. 读者

- **登记表与操作路由**：生产侧约 87 个文件，全部是各模块的 `inbound/` 与少数 `infrastructure/`、`composition/`，加上 bootstrap、`server.ts`、
  `mcp/`、`ws/` 与 `routes/resourceAcl.ts`；用例约 37 个。只改说明符。
- **授权函数**：生产侧 20 个文件（各模块的 `inbound/`、intent 的组合层、bootstrap、`server.ts`），用例 6 个，改取
  `@/modules/identity-access/public/participants`。legacy 目录里的读者（`server.ts` 在 bootstrap 名单上）取的是 identity-access 的 exact public。
- **platform 三个文件**：见 §0 第 5 条。

## 3. 行为对拍

- 闸门的顺序与错误码逐字不变：没有请求主体且没有权限点 → 放行；没有请求主体但有权限点 → 401；`tokenAccess: 'never'` 遇 PAT → 403
  `token-forbidden-route`；仅限 MCP 的 PAT 走 REST → 403 `token-mcp-only`；缺权限点 → 403 `forbidden`。
- 操作记录：守护进程令牌的调用仍不记；记录的用户 id 仍取请求主体的 `user.id`。
- 元数据表、`resetRouteMetaRegistry`、`EXEMPT_MOUNTS` 与覆盖自检的口径不变；模块级状态仍只有一份（文件搬家，不复制）。
- 绑定调用器放进上下文的仍是交入的那个对象，下游 `actorOf(c)` 与 identity-access 按对象身份认投影的逻辑不受影响。

## 4. 测试策略

新增 `tests/rfc640-http-operation-machinery-boundary.test.ts`：

1. **旧路径**：三个旧文件不在；`routes/` 下只剩 `resourceAcl.ts`；全仓说明符扫描登记为 `RFC640_RULE`。
2. **platform 中立**：`platform/` 下没有说明符解析到 `auth/`、`routes/`、`ws/`、`mcp/` 或任何模块；登记表与操作路由取请求主体只经
   `platform/http/requestPrincipal.ts`；`RequestPrincipal` 的字段正好是 §0 第 1 条的四项。
3. **授权函数**：三个函数从 identity-access 的 `public/participants.ts` 转出，参数取本模块的 public 类型；函数体与旧版一致（关键语句）。
4. **闸门行为**：在一张最小的 Hono 应用上逐条对拍 §3 的五种结局（这是纯 platform 的行为，不需要数据库）。
5. **负对照**：本文件的判据认得出伪造的违例。登记进 `architecture/guard-manifest.json`，带语料下限。

既有用例与账本（按路径与符号 grep 选出）：

- import 路径：取 `@/routes/registry`、`@/routes/operationRoute`、`@/routes/operationAuthority` 的用例与助手；
- 读源码、钉旧路径的锁：`architecture/rfc371-v2-observation-boundaries`、`architecture/rfc376-report`、
  `architecture/rfc616-process-metrics-boundaries`、`architecture/rfc629-ci-optimization-invariants`（可变单例名单、说明符解析表与负对照）
  以及 grep 到的其余锁，逐条保留原意；
- `architecture/commons-manifest.json` 的公共内核文件清单改指新路径；
- RFC-305 的 identity-access 外部消费者清单随读者变化更新；
- `architecture/counts.json` 收紧。

## 5. 偏离与余项

- **闸门留在 platform**：review 的说法是“认证判定经 identity-access 的 public 合同注入”。本步的理解：认证事实（权限点集合、来源、用途）由
  identity-access 的中间件算出并放进请求，闸门只是按路由声明比对，属于 HTTP 机制。若之后要把授权策略本身交给 identity-access，另立一步。
- **`operationAuthority` 不进 platform**：见 §0 第 4 条。
- **`RequestPrincipal` 与 legacy `Actor` 并存**：S14 下一步把 `Actor` 归 identity-access 时一并决定 `actorOf` 的去向，必要时扩充本合同。

## 6. RFC-294 演进

- **本步承担**：W9-D 里 `routes/` 的三个 HTTP 操作机制文件；`platform/` 对 legacy `auth/` 的三条依赖。
- **留下**：`routes/resourceAcl.ts`、`auth/actor.ts`、`auth/tokenRedaction.ts`（S14 下一步），`ws/`、`mcp/`（其后）。
