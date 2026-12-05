# RFC-640 技术设计：HTTP 操作机制归 platform/http

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `1322396f3`。§0 是设计门第 1 轮之后的版本（门的发现与处置见 §7）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **请求主体的中立合同放在 `platform/http/requestPrincipal.ts`**：
   - 声明 `REQUEST_PRINCIPAL_KEY`（Hono 上下文的键，值仍是 `'actor'`）、`RequestPrincipalSource`（`'session' | 'pat' | 'daemon'`）、
     `RequestPrincipal`（`user.id`、`source`、`permissions`、`purpose?`）与取用函数 `tryRequestPrincipalOf(c)`；
   - 字段只取 platform 的机制实际读的几项：
     - 登记表的闸门读来源、PAT 用途与权限点；
     - 操作记录读用户 id；
     - 删除快照与删除确认读来源；
     - 绑定调用器原样转交请求主体；
   - identity-access 铸出的完整 `Actor` 在结构上满足它，取用方照旧可传；
   - 不放 `platform/contracts`：RFC-294 design §3.4 不许那里放 `Actor` 一类业务 DTO，请求主体是 HTTP 传输面的概念。
2. **上下文的键只有一处字面量**：
   - 写入方 identity-access 的 `inbound/http/authentication.ts`、platform 的 `operations/boundOperationInvoker.ts` 改用 `REQUEST_PRINCIPAL_KEY`；
   - 读取方 legacy `auth/actor.ts` 的 `actorOf` / `tryActorOf` 与新的取用函数也改用它。
3. **登记表与操作路由迁入 `platform/http`**：
   - `routes/registry.ts` → `platform/http/routeRegistry.ts`，`routes/operationRoute.ts` → `platform/http/operationRoute.ts`；
   - 函数体与模块级状态逐字迁移，只改 import：元数据表，以及挂在应用对象上、以 Symbol 为键的路由操作接收端；
   - 闸门留在 platform（§5 第 1 条）。
4. **`operationAuthority` 删除，不另立函数**：
   - 三个函数是对 identity-access `DirectAuthorityBinding` 的调用。若从 identity-access 的 public 以值转出，5 个 context
     （integration、intent、knowledge-evolution、memory、system-operations）会多出取 identity-access 值的边，越出 RFC-294 的 context DAG：
     它们今天只以类型取 identity-access（`rfc294Target.ts:40-76`、`rfc294Gates.ts:510-534`）。
   - 只要请求授权的读者直接调用已注入绑定的 `authorityForLegacyProjection(actor)`。
   - 要“已登记的句柄 / 投影对”的读者改调 `DirectAuthorityBinding` 新增的方法 `authenticatedAuthorityForLegacyProjection(projection)`。
     它在 identity-access 的 `application/operationContext.ts` 实现为 `legacyProjectionForAuthority(authorityForLegacyProjection(projection))`，
     与旧函数同一组合；MCP 的那一处（原 `directMcpOperationAuthority`）调同一个方法。
   - 读者仍只以类型取 identity-access。
5. **platform 余下三处改用 `platform/http/requestPrincipal.ts`**：
   - `operations/boundOperationInvoker.ts` 的 `createBoundOperationInvoker(app, actor)` 收 `RequestPrincipal`：它只把对象原样放进上下文，对象身份不变；
   - `http/deleteSnapshot.ts` 的 `captureDeleteSnapshot` 与 `http/deleteConfirm.ts` 的 `assertTokenDeleteConfirm` 只读来源，分别改收
     `RequestPrincipal` 与 `RequestPrincipalSource`；
   - 这样 `platform/` 不再取 `@/auth/`。

## 1. 文件去向

| 旧位置                         | 新位置                                                       |
| ------------------------------ | ------------------------------------------------------------ |
| `routes/registry.ts`           | `platform/http/routeRegistry.ts`                             |
| `routes/operationRoute.ts`     | `platform/http/operationRoute.ts`                            |
| `routes/operationAuthority.ts` | 删除；读者改调 `DirectAuthorityBinding` 的方法（§0 第 4 条） |
| —                              | `platform/http/requestPrincipal.ts`（新）                    |

## 2. 读者

- **登记表与操作路由**：
  - 生产侧 71 个文件，全部是各模块的 `inbound/` 与少数 `infrastructure/`、`composition/`，加上 `server.ts` 与 `routes/resourceAcl.ts`；
  - `mcp/`、`ws/` 不取它们（`mcp/server.ts:195` 只是注释）；
  - application、domain、engine、public 层都不取；
  - 用例约 37 个；只改说明符。
- **授权函数**：生产侧 20 个文件（各模块的 `inbound/`、intent 的组合层、bootstrap 三处、`server.ts`），用例 6 个；改为方法调用。
- **platform 三个文件与上下文键的写读方**：见 §0 第 2、5 条。

## 3. 行为对拍

- **闸门**：顺序与错误码逐字不变：
  - 没有请求主体且路由没有权限点 → 放行；没有请求主体但有权限点 → 401；
  - `tokenAccess: 'never'` 遇 PAT → 403 `token-forbidden-route`，先于用途检查，所以仅限 MCP 的 PAT 走 `never` 路由也得这个码；
  - 仅限 MCP 的 PAT 走 REST → 403 `token-mcp-only`，上下文标记 `operationTransport === 'mcp'` 时不拦；
  - 缺权限点 → 403 `forbidden`。
- **操作记录**：守护进程令牌的调用仍不记；记录的用户 id 仍取请求主体的 `user.id`。
- **登记表**：元数据表、`resetRouteMetaRegistry`、`EXEMPT_MOUNTS` 与覆盖自检的口径不变；模块级状态仍只有一份（文件搬家，不复制）。
- **调用器与授权**：
  - 绑定调用器放进上下文的仍是交入的那个对象，下游 `actorOf(c)` 与 identity-access 按对象身份认投影的逻辑不受影响；
  - 授权的两种取法与旧函数同一组合：请求授权是一次调用，操作授权是两次调用的复合。

## 4. 测试策略

新增 `tests/rfc640-http-operation-machinery-boundary.test.ts`。它不进任何批量池：`registerRoute` 与 `resetRouteMetaRegistry` 在池里禁用
（`architecture/rfc629-ci-optimization-invariants.test.ts:4080-4082`）。

1. **旧路径**：三个旧文件不在；`routes/` 下只剩 `resourceAcl.ts`；全仓说明符扫描登记为 `RFC640_RULE`。
2. **platform 中立**：
   - `platform/` 下没有说明符解析到 `auth/`、`routes/`、`ws/`、`mcp/` 或任何模块；
   - 登记表取请求主体只经 `platform/http/requestPrincipal.ts`；
   - `RequestPrincipal` 的字段正好是 §0 第 1 条的四项；
   - 上下文键的字面量 `'actor'` 只在那一个文件里出现。
3. **授权**：
   - `DirectAuthorityBinding` 有新方法，identity-access 的实现与旧函数同一组合；
   - 三个旧函数名在 `src` 里既不声明也不调用；
   - “不以值取 identity-access 的 public 来换授权”由架构报告的 `context-value-pairs-off-dag` 门全仓判定（计数上限 0），本用例不另钉；
   - 调用处数是迁移当时的事实（实现门实测：请求授权 24 处、操作授权 12 处，与旧函数的 21 + 3 与 11 + 1 一致），不钉进用例，
     以免日后正当新增的调用处把它弄红。
4. **闸门行为**：照 `rfc247-route-registry.test.ts:29-38` 的做法，在最小 Hono 应用上用合成路径并复位登记表，逐条对拍 §3 的结局，
   含 `never` 先于用途的顺序与 `operationTransport === 'mcp'` 的放行。不需要数据库。
5. **负对照**：本文件的判据认得出伪造的违例。登记进 `architecture/guard-manifest.json`，带语料下限。

既有用例与账本（按路径与符号 grep 选出；设计门已逐条点名，漏一条就红）：

- **import 路径**：取 `@/routes/registry`、`@/routes/operationRoute`、`@/routes/operationAuthority` 的用例与助手，后者改为方法调用。
- **读源码、钉旧路径或旧名字的锁**：
  - `rfc305`（`:602` 读登记表原文）；
  - `architecture/rfc371-v2-observation-boundaries:91`、`rfc437:135`、`rfc439:33,113`、`architecture/rfc616-process-metrics-boundaries:26`；
  - `rfc344:775,789-796`、`rfc347:317-319`、`rfc345:593-595,710,835`、`rfc349-fusion-route-provider:23`、`rfc317-work-start-bind:94`；
  - `api-contract-coverage:20`（import；`:180` 对 `operationRoute.ts` 的跳过随之失效，移除）；
  - `route-gate-single-source:99` 的提示文字；
  - `rfc440-transport-helpers-out-of-services`（两个 platform 删除辅助文件的依赖白名单：`@/auth/actor` 换成 `./requestPrincipal`）；
  - `rfc364-diagnostics-operations` 里 `DirectAuthorityBinding` 的测试替身补新方法；
  - `architecture/rfc376-report:187` 的 fixture 照旧可用（报告保留旧路径的口径）。
- **RFC-629 / RFC-634 名单，三处一起改**：可变单例名单 `:682`、应用池可复位单例 `:4036`、说明符解析表与负对照 `:1922-1923`、`:1975-1987`。
  只改一处会让三个应用池成员误红；三处都改，池内用例的纯度不变（import 闭包相同）。
- **架构报告**：`architectureReport.ts:2764` 的单例排除正则加新路径，旧路径保留（报告要能在旧的 rev 上跑）。
- **错误码覆盖**：`route-error-code-coverage` 的语料（`:77,82`）加入两个新的 `platform/http` 文件，`token-forbidden-route` 与
  `token-mcp-only` 只在登记表里抛出。
- **其余账本**：
  - RFC-624 共用扫描的规则清单 32 → 33；
  - RFC-305 的 identity-access 外部消费者清单随读者变化更新（扫描逐行记录，同一路径的第二行 import 会记两次）；
  - `architecture/commons-manifest.json` 的公共内核文件清单改指新路径；
  - `architecture/counts.json` 收紧。

## 5. 偏离与余项

- **闸门留在 platform**：RFC-294 plan S14 第 2 项写“认证判定经 identity-access 的 public 合同注入”。本步的理解：认证事实（权限点集合、
  来源、用途）由 identity-access 的中间件算出并放进请求，闸门只是按路由声明比对，属于 HTTP 机制。若之后要把授权策略本身交给
  identity-access，另立一步。
- **`operationAuthority` 不进 platform、也不进 identity-access 的 public 值面**：review R14 与 plan S14 第 2 项把它归 `platform/http`；
  它只是对 identity-access 合同的调用，platform 不得取模块，以值转出又越 DAG（§0 第 4 条）。改为绑定上的方法。
- **`RequestPrincipal` 与 legacy `Actor` 并存**：S14 下一步把 `Actor` 归 identity-access 时一并决定 `actorOf` 的去向，必要时扩充本合同。
- T10 在 RFC-294 plan S14 第 2 项与“下一步”一行记下前两条偏离。

## 6. RFC-294 演进

- **本步承担**：W9-D 里 `routes/` 的三个 HTTP 操作机制文件；`platform/` 对 legacy `auth/` 的三条依赖。
- **留下**：`routes/resourceAcl.ts`、`auth/actor.ts`、`auth/tokenRedaction.ts`（S14 下一步），`ws/`、`mcp/`（其后）。

## 7. 设计门记录

第 1 轮（派生只读 subagent，只审功能；在 HEAD 语料上叠加本 RFC 的改动做内存模拟）结论“未就绪”，1 个阻断、6 条应修与 5 条小项全部采纳：

- **B1**：三个函数从 identity-access 的 public 以值转出，`context-value-pairs-off-dag` 0 → 5、`off-dag-offered-file-context-pairs` 1 → 11。
  改为绑定上的方法（§0 第 4 条），模拟确认只剩 `legacy-horizontal-files` 变化。
- **应修**：
  - 报告的单例排除正则按路径写死，加新路径；
  - RFC-629 的三处名单一起改；
  - 错误码覆盖的语料加入新文件；
  - 点名全部要改的锁（§4）；
  - 母 RFC 的原文与本 RFC 的转述对齐（§5）；
  - `RequestPrincipal` 改放 `platform/http`。
- **小项**：
  - 读者数更正；
  - 登记表状态的描述更正（接收端是应用对象上以 Symbol 为键的属性）；
  - 闸门用例的写法与池外放置；
  - 上下文键只留一处字面量；
  - 三处过期注释与提示改指。

## 8. 实现门与集中验证记录

- **集中验证**：
  - tsc、eslint、oxlint、prettier 无告警；工作树架构报告只有 `legacy-horizontal-files` 17 → 14；
  - 按路径与符号选出的 623 个用例文件四路并行：
    - 查出 `rfc440` 的依赖白名单未在 §4 清单里（已补）；
    - `rfc632` 一例在并行负载下失败，单独跑 11/11 全过；
    - `route-error-code-coverage` 读 `git ls-files`，在临时 index 上暂存本次改动后 4/4 通过。
- **实现门**（派生只读 subagent，只审功能）结论“无阻断”，1 条应修与 4 条小项全部采纳：
  - §4 第 3 项许诺的两条断言改写为由哪道门判定、为何不钉计数；
  - `rfc347` 改为钉组合原文：它改指的文件自己声明了 `authorityForLegacyProjection`，原断言恒真；
  - `rfc344` 对 API 文档的检查改为任何写法的 `routeRegistry` import 都算；
  - 登记表一处注释、两个用例的旧函数名注释与 guard-manifest 的行数更正；
  - 新用例补认 `typeof import(...)`、`c.var.actor` 与第二个 `'actor'` 常量（带负对照）；
  - `rfc376-report` 的单例排除 fixture 补上新路径。
