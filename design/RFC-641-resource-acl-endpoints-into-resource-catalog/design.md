# RFC-641 技术设计：资源 ACL 端点挂载归 resource-catalog

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `730d33732`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **挂载函数进 resource-catalog 的入站层**：
   - `routes/resourceAcl.ts` → `modules/resource-catalog/inbound/http/resourceAclRoutes.ts`；
   - 函数体与类型逐字迁移，只改 import：`assertNotBuiltin` 改取本模块的 `domain/systemResources`。它在 public 上还有别的模块外读者，转出不动；
   - 模块根 `composition.ts` 转出 `mountAclEndpoints`，与本模块已有的路由挂载转出同一做法（`composition.ts:87-96`）。
2. **code-capability 改为注入挂载函数，调用原样**：
   - `CapabilityTemplateRouteDeps` 增加 `mountAclEndpoints: CapabilityTemplateAclMount`。它是本模块按调用形状声明的端口类型：
     `(app, { type: 'capability_template', base, param: 'id', load, canView, read, update })`；
   - 四个回调照旧经 `deps.capabilityTemplateAcl` 交入；
   - 路由在挂载函数开头 `const { mountAclEndpoints } = deps`，原来那一处调用逐字不变：同一个配置对象、同一组回调、同一个位置、同样不给
     `notFoundCode` / `coordinator` / `afterUpdate`；
   - bootstrap 把 resource-catalog 组合根转出的 `mountAclEndpoints` 放进这份依赖（`bootstrap/daemonHttpComposition.ts` 组装能力模版路由依赖的那一处）；
   - 不用 development-automation 那种“路由交出类型、基路径与加载，装配给策略”的绑定：设计门指出两道既有守卫
     （`api-contract-coverage` 与 `architecture/rfc317-acl-write-gate-guard`）按调用原文认这一处挂载，换成绑定会让它们看不见它。注入函数、
     调用原样，两道守卫的判据不必放宽。
3. **`routes/` 清空后按目录读它的地方改为容忍目录不存在**：
   - 用 `existsSync(dir) ? readdirSync(dir) : []` 一类写法，与 RFC-437 / RFC-443 / RFC-638 对 `services/` 的处理一致；
   - 判据不放宽：只扫 `routes/` 的守卫改扫各模块的 `inbound/`；只对 `routes/` 计数的语料下限改为断言 `routes/` 不在，R1 由架构报告全仓判定；
   - 集中验证时 `src/routes` 物理上不在（空目录会让 `readdirSync` 返回空数组，掩盖干净检出上的 ENOENT）；
   - 由 §2 的清单逐个核对。
4. **共用扫描用前缀锁住整个目录**：`RFC641_RULE` 的旧路径是 `routes/resourceAcl`，另加旧前缀 `routes/`，清空后的目录里再出现任何文件都会被认出。

## 1. 文件去向

| 旧位置                  | 新位置                                                       |
| ----------------------- | ------------------------------------------------------------ |
| `routes/resourceAcl.ts` | `modules/resource-catalog/inbound/http/resourceAclRoutes.ts` |

## 2. 读者

- **挂载函数**：
  - bootstrap 两处（`daemonModules/resourceCatalog.ts`、`daemonModules/digitalEmployee.ts`）改取 `@/modules/resource-catalog/composition`；
  - code-capability 的入站绑定改为取注入的函数（§0 第 2 条），`bootstrap/daemonHttpComposition.ts` 把它放进能力模版路由依赖；
  - `server.ts` 经 `Parameters<>` 取依赖类型，不用改。
- **用例（逐条点名，漏一条就红）**：
  - 读旧路径的锁：`rfc104-builtin-readonly:744`、`rfc444-builtin-resources-into-resource-catalog:118`、`rfc344-operation-catalog:891`、
    `rfc345-provider-neutral-classic-facades:187`、`architecture/rfc317-acl-mounter-type-neutrality:23`、`architecture/rfc317-acl-write-gate-guard:41`；
  - 依赖形状：`rfc309-template-upstream-wiring:515-546`（手建路由依赖的唯一用例，补 `mountAclEndpoints`）；bootstrap 束的键不变，
    `rfc380-daemon-module-bundles` 不用改；
  - 白名单与清单：`rfc439-code-capability-inbound-bindings:35`、`rfc640-http-operation-machinery-boundary:190`（期望改为空）；
  - `api-contract-coverage`：`:301` 的文件名前缀改为 `resourceAclRoutes.ts:`，`:81` 读 `routes/` 处容忍目录不存在；
  - RFC-624：`architecture/rfc624-migration-reference-guard` 的标题、规则清单与计数 33 → 34，`helpers/rfc624MigrationReferenceRules.ts` 登记规则。
- **按目录读 `routes/` 的地方（容忍不存在，判据不放宽）**：
  - `api-contract-coverage:81`、`architecture/rfc317-acl-write-gate-guard:68`；
  - `auth-session:266`、`routes-no-cast:179`、`rfc453-workspace-insight-module:90,130`；
  - `rfc301-task-launch-origin-architecture:191`：改扫各模块的 `inbound/`（今天那里没有 `launchOrigin`，已核）；
  - `rfc317-runtime-spawn-capability-guard:155-158,258`：改扫各模块的 `inbound/`，guard-manifest 的 `minCorpusFiles` 随最大下限同步；
  - `rfc439-code-capability-inbound-bindings:88-93`：只对 `routes/` 计数的非空断言改为断言 `routes/` 不在；
  - 不用改：`architecture/rfc317-route-contract-oracle`（运行时经 `allRouteMeta` 读）、`rfc222-delete-confirm:282`（只拼路径）、
    `route-error-code-coverage:77`（`git ls-files` 空结果退出码为 0，它的 `modules/*/inbound/*.ts` 已覆盖新文件）。

## 3. 行为对拍

ACL 端点的生成逻辑是同一个函数，逐字不变：

- 路径与参数；
- 权限点前缀映射，GET 读、PUT 写；
- PUT 拒 PAT；
- 404 码：缺省是 `{type}-not-found`，也可由配置给定；
- 校验错误 `acl-invalid`；
- 内置只读检查放在锁内新行上；
- 协调器的串行化与更新后钩子。

能力模版那一处调用逐字不变，四个回调仍是 bootstrap 组好、经路由依赖交入的同一组；变的只是挂载函数从注入的依赖取。缺省 404 码是
`capability_template-not-found`（`resourceAcl.ts:139`，下划线，与别处的 `capability-template-not-found` 不同），新用例把它钉住。

## 4. 测试策略

新增 `tests/rfc641-resource-acl-endpoints-boundary.test.ts`：

1. **旧路径**：`routes/resourceAcl.ts` 不在；`routes/` 下没有源文件；全仓说明符扫描登记为 `RFC641_RULE`。
2. **归位**：
   - 挂载函数在 resource-catalog 的 `inbound/http`，由模块根转出；
   - code-capability 的任何文件都不取 resource-catalog 的内部（exact public 与 required-ports 除外），挂载函数从依赖取；
   - 能力模版路由取注入的挂载函数，调用的配置仍是 `deps.capabilityTemplateAcl` 的四个回调。
3. **装配**：bootstrap 把 resource-catalog 组合根转出的 `mountAclEndpoints` 放进能力模版路由依赖。
4. **行为**：在合成的 Hono 应用上，经注入函数挂出的能力模版 ACL 端点，404（缺省码 `capability_template-not-found`）、PAT 拒写与读写结局
   与直接挂载一致。本用例不进任何批量池（它要 `registerRoute` 与 `resetRouteMetaRegistry`）。
5. **负对照**：判据认得出伪造的违例。登记进 `architecture/guard-manifest.json`，带语料下限。

既有用例与账本：见 §2 的清单；`architecture/commons-debt.json` 的两处锚点改指新文件的同一内容（RFC-639 同样处理过）；`architecture/counts.json` 收紧。
被改到的、在共享池里的守卫（ACL 写门、挂载器类型中立、`routes-no-cast`、`rfc444`、`rfc345-provider-neutral`）只改路径与读法，不新增会碰到
路由登记表的值 import。

## 5. 偏离与余项

无偏离。RFC-294 plan S14 的记录原想把 `resourceAcl` 与 `Actor` 的去向一起设计；拆开是安全的：

- 51 个入站文件（resource-catalog 里 8 个）本来就取 `@/auth/actor`；
- code-capability 不再在自己的类型里写 ACL 回调之外的挂载细节。
  `resourceAclRoutes.ts` 仍从 legacy `@/auth/actor` 取 `Actor` / `actorOf`，随 S14 下一步改指。

## 6. RFC-294 演进

- **本步承担**：W9-D 里 `routes/` 的最后一个文件；`routes/` 清空。
- **留下**：`auth/actor.ts`、`auth/tokenRedaction.ts`（S14 下一步），`ws/`、`mcp/`（其后）。

## 7. 设计门记录

第 1 轮（派生只读 subagent，只审功能；HEAD 语料上叠加本 RFC 的改动做内存模拟：只有 `legacy-horizontal-files` 14 → 13，其余 59 门不变，
没有 R1、R2 边，池纯度不变）结论“未就绪”，1 个阻断、5 条应修与小项全部采纳：

- **B1**：原方案给 code-capability 换成“交出类型与基路径”的绑定，两道既有守卫按调用原文认这一处挂载，会看不见它。改为注入挂载函数、
  调用原样（§0 第 2 条），两道守卫的判据不放宽。
- **应修**：
  - 补上漏列的 `rfc301` 目录读者；
  - 逐条点名要改的锁（§2）；
  - 只对 `routes/` 计数的语料下限改为断言目录不在；
  - 集中验证时 `src/routes` 物理上不在；
  - 钉住缺省 404 码。
- **小项**：
  - 共用扫描加旧前缀 `routes/`；
  - 写明新用例不进批量池；
  - 写明与 S14 记录的拆分关系；
  - 若干过期注释（`capabilityTemplateRoutes.ts:5-6`、`api-contract-coverage:5,283,299`、`contracts/registry.ts:1217`、
    `shared/src/schemas/resourceAcl.ts:53`）。

## 8. 实现门与集中验证记录

- **集中验证**：
  - tsc、eslint、oxlint、prettier 无告警；工作树架构报告只有 `legacy-horizontal-files` 14 → 13；`src/routes` 物理上不在；
  - 按路径与符号选出的 621 个用例文件四路并行：
    - 查出 `rfc504` 钉住 bootstrap 从资源目录组合根取的具名清单（同一条 import 多了 `mountAclEndpoints`，已改）；
    - `rfc167` 一例负载超时，单独跑全过。
- **实现门**（派生只读 subagent，只审功能）结论“无阻断”，5 条应修与小项全部采纳：
  - 新用例 ④ 改为经真实的能力模版路由与注入函数挂载，用 spy 钉住四个回调是同一组对象，钉住四个错误结局（含 `builtin-readonly`）；
  - 发布注册表的 `auth` / `profile` 两项能力探测仍只读 `routes/auth.ts`。这是 RFC-639 的遗漏：下一个版本登记时会被记成 token、无 profile。
    改为与其余能力同样经 HTTP 面兜底，`rfc578-release-registry-http-surface` 补三个认证端点；
  - guard-manifest 里运行时 spawn 守卫的说明随下限更新；
  - `rfc453` 的 `walk` 恢复严格，`routes/` 那条改为断言目录不在；
  - 本设计里仍描述被否方案的几处改正；
  - 小项：
    - ③ 改为钉具名 import；
    - ① 钉住规则的旧前缀；
    - 端口注释独占一行；
    - 若干过期注释。
