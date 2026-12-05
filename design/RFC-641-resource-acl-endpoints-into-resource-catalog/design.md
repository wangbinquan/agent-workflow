# RFC-641 技术设计：资源 ACL 端点挂载归 resource-catalog

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `730d33732`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **挂载函数进 resource-catalog 的入站层**：
   - `routes/resourceAcl.ts` → `modules/resource-catalog/inbound/http/resourceAclRoutes.ts`；
   - 函数体与类型逐字迁移，只改 import：`assertNotBuiltin` 改取本模块的 `domain/systemResources`。它在 public 上还有别的模块外读者，转出不动；
   - 模块根 `composition.ts` 转出 `mountAclEndpoints`，与本模块已有的路由挂载转出同一做法（`composition.ts:87-96`）。
2. **code-capability 改为注入 ACL 路由绑定**：
   - `CapabilityTemplateRouteDeps.capabilityTemplateAcl`（四个回调）换成 `capabilityTemplateAclRoutes: CapabilityTemplateAclRouteBinding`；
   - 这个绑定只有 `mount({ app, type: 'capability_template', base })`。路由在原来调用挂载函数的位置调用它，交出资源类型与基路径；
   - bootstrap（`daemonModules/resourceCatalog.ts`）用 resource-catalog 的 `mountAclEndpoints` 与它已组好的四个回调实现这个绑定；
   - 与 development-automation 的 `DevelopmentConfigAclRouteBinding` 同一形状：模块管自己的 HTTP 位置，策略与持久化回调由装配交入；
   - 路由登记顺序不变：ACL 两条仍在能力模版路由的最后登记。
3. **`routes/` 清空后按目录读它的地方改为容忍目录不存在**：
   - 用 `existsSync(dir) ? readdirSync(dir) : []` 一类写法，与 RFC-437 / RFC-443 / RFC-638 对 `services/` 的处理一致；
   - 判据不放宽：语料下限照旧，只扫 `routes/` 的守卫同时扫各模块的 `inbound/`；
   - 由 §2 的清单逐个核对。

## 1. 文件去向

| 旧位置                  | 新位置                                                       |
| ----------------------- | ------------------------------------------------------------ |
| `routes/resourceAcl.ts` | `modules/resource-catalog/inbound/http/resourceAclRoutes.ts` |

## 2. 读者

- **挂载函数**：
  - bootstrap 两处改取 `@/modules/resource-catalog/composition`；
  - code-capability 的入站绑定改为调用注入的绑定（§0 第 2 条）；
  - `bootstrap/daemonHttpComposition.ts` 与 `server.ts` 的依赖形状随之改名。
- **用例**：约 28 个文件取挂载函数、读旧路径或钉 `capabilityTemplateAcl` 的形状。只改说明符或依赖形状；读源码的锁改指新位置，保留原意。
- **按目录读 `routes/` 的地方**：
  - `tests/api-contract-coverage`、`tests/architecture/rfc317-acl-write-gate-guard`、`tests/architecture/rfc317-route-contract-oracle`；
  - `tests/auth-session`、`tests/rfc222-delete-confirm`、`tests/rfc317-runtime-spawn-capability-guard`、`tests/rfc439-code-capability-inbound-bindings`；
  - `tests/rfc453-workspace-insight-module`、`tests/rfc640-http-operation-machinery-boundary`、`tests/routes-no-cast`、`tests/route-error-code-coverage`；
  - 前端路由目录的读法与此无关（`packages/frontend/src/routes`）。

## 3. 行为对拍

ACL 端点的生成逻辑是同一个函数，逐字不变：

- 路径与参数；
- 权限点前缀映射，GET 读、PUT 写；
- PUT 拒 PAT；
- 404 码：缺省是 `{type}-not-found`，也可由配置给定；
- 校验错误 `acl-invalid`；
- 内置只读检查放在锁内新行上；
- 协调器的串行化与更新后钩子。

能力模版交给挂载函数的四个回调与改动前同一组：bootstrap 原先组装好交给路由，现在由 bootstrap 直接交给挂载函数。

## 4. 测试策略

新增 `tests/rfc641-resource-acl-endpoints-boundary.test.ts`：

1. **旧路径**：`routes/resourceAcl.ts` 不在；`routes/` 下没有源文件；全仓说明符扫描登记为 `RFC641_RULE`。
2. **归位**：
   - 挂载函数在 resource-catalog 的 `inbound/http`，由模块根转出；
   - code-capability 的任何文件都不取 resource-catalog 的内部，也不再名 `mountAclEndpoints`；
   - 能力模版路由经注入的绑定挂 ACL，交出 `capability_template` 与 `/api/capability-templates`。
3. **装配**：bootstrap 用 `mountAclEndpoints` 实现能力模版的 ACL 绑定，四个回调与资源目录的授权 / ACL 操作一一对应。
4. **行为**：在合成的 Hono 应用上，经绑定挂出的能力模版 ACL 端点，404、PAT 拒写与读写结局与直接挂载一致。
5. **负对照**：判据认得出伪造的违例。登记进 `architecture/guard-manifest.json`，带语料下限。

既有用例与账本：按路径与符号 grep 选出；`architecture/commons-debt.json` 的两处锚点改指新文件的同一内容；RFC-624 共用扫描的规则清单 33 → 34；
`architecture/counts.json` 收紧。

## 5. 偏离与余项

无偏离。`resourceAclRoutes.ts` 仍从 legacy `@/auth/actor` 取 `Actor` / `actorOf`，随 S14 下一步改指。

## 6. RFC-294 演进

- **本步承担**：W9-D 里 `routes/` 的最后一个文件；`routes/` 清空。
- **留下**：`auth/actor.ts`、`auth/tokenRedaction.ts`（S14 下一步），`ws/`、`mcp/`（其后）。
