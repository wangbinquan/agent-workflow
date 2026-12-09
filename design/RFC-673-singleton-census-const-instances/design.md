# RFC-673 技术设计：S18 第四步（单例普查补洞）

记号：`S/` = `packages/backend/src/`，`T/` = `packages/backend/tests/`。数字取 HEAD `07d980e1`（`61e11ed7` 只多文档）。生产代码不改。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；设计门按模拟定稿）

### D1 判据（`T/architecture/architectureReport.ts` 的 `mutableSingletons`）

- **范围**：与 RFC-546 相同——bootstrap / CLI / `main` / `server` / `embed` 与登记的注册表文件不普查；它们对别的文件状态的写照算。注册表文件
  收成一份导出的清单 `SINGLETON_REGISTRY_FILES`（`routes/registry.ts` 旧路径、`platform/http/routeRegistry.ts`、`platform/operations/catalog.ts`），
  reset 钩子规则读同一份。
- **模块绑定**：顶层 `let` / `const` 声明、函数声明与类声明；`declare` 的环境声明不算。只是别名的顶层 const（`const scope = self`、
  `const t = imported.x`）不持有状态：写落到它读的东西上（全局不算，别的文件的导出算那个文件的）。
- **写**：
  1. 赋值（含复合赋值）、`++` / `--` 落在绑定本身（只认顶层 `let`）或它的成员上；`delete` 成员；
  2. 容器改写调用 `set / add / delete / clear / push / pop / shift / unshift / splice / sort / reverse / fill / copyWithin`；
  3. 生命周期调用 `reset / close / dispose / stop / abort / cancel / release / resize / destroy / terminate / kill`（不论接收者的类）——
     F29 点名的 `broadcaster.reset()` 只有这样认得出；
  4. `Object.assign / defineProperty / defineProperties / setPrototypeOf`、`Reflect.set / defineProperty / deleteProperty` 的第一个参数；
  5. 有状态实例的改写成员：绑定的初值是 `new C()`（`C` 是后端语料里的类，成员体写 `this` 或调写 `this` 的成员即为改写成员），或 `F()`
     （`F` 是后端语料里的工厂，返回的对象字面量里写工厂闭包的成员即为改写成员）；外部类（`AsyncLocalStorage`、drizzle 方言、`TextDecoder`、
     `RegExp`）没有改写成员；
  6. 把绑定交给一个会写该参数的后端函数（传递闭合）。
- **抵达**：按词法作用域解析接收者——直接、局部别名（`const a = B`、`B.x`、`B.get(k)`、解构）、条件别名（`?:`、`??`、`||`、`&&` 的两支）、
  `for … of` 变量（含 `.values() / .entries() / .keys()`、展开、`Array.from`、`Object.values / entries`）、迭代回调的第一个参数
  （`forEach / map / flatMap / filter / some / every / find / findLast`）、取出的元素（`get / at / find / findLast`）。同名的局部、参数与 catch 变量
  遮蔽模块绑定；重绑局部别名不是写。
- **何时**：本文件里只认模块求值之后运行的代码（函数、方法、访问器体，立即调用的函数除外；实例成员初值）；别的文件的写不论何时都算。
- **种类**：
  - `top-level-let`：不变；
  - `module-instance`：非 `let` 的模块绑定，本文件模块求值之后的代码写它，或它是有状态实例且这样的代码用到它；
  - `exported-mutable-instance`：导出的非 `let` 绑定，被别的文件写，或它是有状态实例且被别的文件按值取用；优先于 `module-instance`；
  - `exported-state-mutator`：导出声明（函数、类、变量，不论名字），其模块求值之后的代码写本文件的模块状态；`register(Route|Operation|BoundOperation)`
    开头的注册入口不计（design §3 第 5 条），它们写的表照记。
- **已知盲区**（记下不补）：
  - 实测语料里为 0：经命名空间导入取用的有状态实例；取出元素的非生命周期方法调用；静态方法里的 `this` 写；经对象字段传给辅助函数的参数写；
    无局部名的条件接收者（`(f ? a : b).set()`、`(m ?? a).set()`）；继承自后端基类的改写成员；`export default { … }` 里的改写成员。
  - 实测 2 处（实现门订正，原写“为 0”）：工厂返回 `Object.freeze({ … })` 而非对象字面量——两个 Worker 入口文件持有的处理器
    （`statisticsReadWorker.ts:58`，工厂在 `statisticsReadWorkerHandler.ts:250`；`sqliteLogicalSourceWorker.ts:11`，工厂在
    `sqliteLogicalSourceWorkerHandler.ts:150`）。它们是每个 Worker 线程自己的状态（RFC-540 / RFC-633，线程即进程入口），不计。
  - 进程入口只认 `src/main.ts`、`src/server.ts`、`src/embed.ts`（实现门订正：此前按文件名后缀跳过，`platform/mcp/server.ts` 与
    `platform/websocket/server.ts` 也被跳过，而它们正在 S18 退出门的目录里；收紧后实测条目数不变）。

### D2 分类与账本

- 账本格式沿用 RFC-546（按文件、符号、种类排序）：例外 `{ file, symbol, kind, category, reason }`；待迁多一个必填的 `removeWhen`，以开放后继开头。
- 类别：RFC-546 的八类加四类——`host-resource-lock`（按主机路径或内容哈希的进程内互斥 / 排队，每个实例碰的是同一批文件）、`external-cache`
  （文件、远端端点或已装二进制的事实缓存，按路径 / URL 记，经 stat、签名、TTL 或显式失效校验）、`process-registry`（本进程拥有的 OS 资源，如进程树）、
  `process-gauge`（`/health` 报告的开机以来计数）。按身份记的标记与侧表（WeakMap / WeakSet）归 `identity-keyed`；只增、按内容寻址的备忘归 `immutable-memo`。
- 待迁 7 族（一个应用的活服务状态，两个应用会串）：`identity-login-flows`、`intent-turns`、`resource-operations`、`collaboration-followup`、
  `task-execution-runtime`、`workspace-insight-index`、`workspace-materialization`；`removeWhen` 一律以 `RFC-294 S20` 开头（本 RFC 在 RFC-294 plan
  新立 S20；现有开放项 S15、S17 第 12 批 / 收门、W4-E5、W4-E8、W5、W9-D、W9-E 都不处理模块级状态，S14 已关）。`rfc546` 加
  `OPEN_SUCCESSORS = ['RFC-294 S20']` 闭集：每条待迁恰好点名一个，每个开放后继至少被一条点名（同 `rfc317-table-ownership`）。
- 导出的改写函数随它写的状态归类；写多份状态的必须同类（实测无跨类的）。
- 实测：235 条 = 例外 203（`identity-keyed` 113、`host-probe` 22、`immutable-memo` 16、`external-cache` 14、`host-resource-lock` 9、`unique-counter` 7、
  `runtime-initialisation` 7、`process-output` 5、`process-registry` 3、`process-gauge` 3、`dynamic-scope-cache` 3、`warn-once` 1）+ 待迁 32
  （`intent-turns` 8、`resource-operations` 7、`task-execution-runtime` 7、`identity-login-flows` 5、`collaboration-followup` 2、`workspace-insight-index` 2、
  `workspace-materialization` 1）。上限 `MAX_EXCEPTIONS 203`、`MAX_PENDING 32`。逐条见附录 A。
- 两处与 F29 抽样不同的判定：`platform/http/deleteSnapshot.ts` 的 `pendingSnapshots` 按请求上下文对象记（WeakMap），归 `identity-keyed`；
  OIDC 发现文档与 JWKS 缓存按 issuer / JWKS URL 记、带 TTL，归 `external-cache`。

### D3 platform 的 reset 钩子

- 钩子：`S/platform/**` 的导出函数或值，名字匹配 `^_*(reset|clear)(?=[A-Z_]|$)` 或以 `ForTest / ForTests / ForTesting` 结尾。
- 规则：`platform/mcp`、`platform/websocket` 里一个也不许有；其余每个钩子在 `SINGLETON_REGISTRY_FILES` 里，或是账本 `exceptions` 里同名的
  `exported-state-mutator`；记在 `pending` 的报错；判据看得到而账本没有的报错；判据看不到（不写模块状态）的须列在守卫的
  `NON_STATE_TEST_SEAMS`（现为 `daemonLock.ts#writePidFileForTest`），列名过期或开始写模块状态都报错。
- 实测 13 个，全部合规（注册表 4、例外 8、列名接缝 1）。

### D4 `rfc629` 的清单

- 可变单例文件集照旧 = 账本里非纯类别的例外与待迁的文件 + 手写清单；新增 `POOL_SAFE_SINGLETON_FILES`（11 个文件，各带理由：按键的锁与队列
  随每次等待的操作结束释放，缓存与租约按每个用例自己的临时路径或新铸的 id 记），从派生集合里减去；默认失败封闭——此后新入账的文件照旧算可变。
- 手写清单命名为 `MUTABLE_SINGLETON_HAND_FILES`（注册表两份单列），交叉核对：池安全清单里的每个文件都有非纯类别或待迁的条目、不在可变集合里；
  手写清单里的生产文件要么是注册表，要么仍在账本里。
- 实测有效集合与 HEAD 逐项相同（24 个文件），`SHARED_BATCH_POOL_FILES`、`SQLITE_INMEMORY_BATCH_POOL_FILES`、`SQLITE_APP_BATCH_POOL_FILES` 不动。

### D5 随判据改动的锁

- `rfc546`：种类 4 个、类别 12 个、族 7 个、`OPEN_SUCCESSORS`、上限 203 / 32、负对照随“导出函数不论名字”改（3 条）并加 `removeWhen` 的负对照。
- `rfc376-report`：夹具里 `registerValue` 写的 const Map 也报出（4 → 5 条），注册入口照旧不计。
- `rfc535`、`rfc541`、`rfc542`、`rfc651`（负对照）：伪造源码里被写的 const 容器多报一条；`rfc548`（负对照）：`__resetBatchImportForTests` 多报一条；
  `rfc536`：负对照多报三条；真实语料里 `db/transactionScope.ts` 的 `openDepth`（按客户端记的事务深度，`identity-keyed`）与写它的
  `runInExplicitTransactionScope` 现在可见——该文件移出“判据下为空”的清单，改为“判据下恰为这两条”。
- `rfc652`：账本 `pending` 为空的全局断言收窄为本文件与 `skill-boot-reverify` 一族（S14 退出门按 RFC-546 判据成立，见 §3）。

## 1. 改动（只动 `T/`、`architecture/` 与 RFC-294 计划文档）

- `T/architecture/architectureReport.ts`：D1（`mutableSingletons` 重写，导出 `SINGLETON_REGISTRY_FILES`）。
- `architecture/module-singleton-exceptions.json`：D2（235 条）；`architecture/guard-manifest.json`：登记新守卫、`rfc546` 行数。
- `T/architecture/rfc546-module-singleton-exceptions.test.ts`、`T/rfc673-singleton-census-boundary.test.ts`（新）。
- `T/architecture/rfc629-ci-optimization-invariants.test.ts`：D4。
- `T/architecture/rfc376-report.test.ts`、`T/rfc535-…`、`T/rfc536-…`、`T/rfc541-…`、`T/rfc542-…`、`T/rfc548-…`、`T/rfc651-…`、`T/rfc652-…`：D5。
- RFC-294 plan：新立 S20（附文本）、S14 补注、§1.2 一行与 S18 收口；design §14 该行可加“RFC-673 起含 const 持有的实例”（须保留
  “不计登记的进程级例外”与账本路径，`rfc546` 读它）。

## 2. 测试策略

- `rfc546`：真实语料下判据 = 两份清单之和（语料下限 3,000）；字段、类别、族、开放后继；上限；design §14 该行。
- `rfc673-singleton-census-boundary`（新，guard-manifest：`ast`、语料扫描、下限 3,000、断言不存在、带负对照）：
  - 判据各形状的负对照：任意名字的导出函数与 const 容器的五种写；循环变量的 `.reset()`（RFC-668 之前的形状）、迭代回调的 `.stop()`、
    取出元素的 `.push`、条件别名的两支、局部别名、辅助函数参数；后端类 / 工厂的改写成员与只读成员、外部无状态类、`AbortController.abort()`；
    别的文件写的导出 Map 与被 bootstrap 按值取用的有状态实例；只读访问、局部、同名遮蔽、参数、重绑别名、模块求值期的循环与 IIFE、
    `declare`、全局别名一律不报；顶层 `let` 只认按自己名字的写；注册入口不计、它写的表照记、注册表与 bootstrap 不普查。
  - reset 钩子规则的真实语料与负对照（websocket 里的钩子、清单外、记为待迁、没列名的接缝、过期列名、开始写状态的接缝）；注册表清单逐项钉住。
- `rfc629`：池安全清单的交叉核对；三个池的纯度断言即“分批不变”的证明。
- 变异（设计门已跑 17 个，全部变红）：见 RFC 设计门记录。

## 3. 偏离与余项

- **偏离**：
  1. S14 的退出门“账本 `pending` 为空”（2026-12-05）是 RFC-546 判据下的结论；放宽判据后新认出的 32 条活服务状态记为待迁、归 S20，S14 不重开；
     `rfc652` 的全局断言随之收窄（D5）。design §14“模块级可变单例 0”的实测值此后是 32，不再写“达标”。
  2. 写的判定对类型不可知的元素只认生命周期动词（D1 第 3 条），是名字表；把它扩到“任意方法”会把只读调用算成写。
- **余项**：
  - 待迁 32 条由 S20 的各族迁移；D1 末列的盲区不补。
  - 判据每次全仓约 0.9～1.5 秒（旧判据约 0.02～0.09 秒），CI 里全仓调用约 5 次。
  - 导出的改写函数 117 条入账：以后在已入账的状态上加一个写它的导出函数，要随 RFC 补一行并抬上限。

## 4. RFC-294 演进

- **本步承担**：S18 第四步，S18 退出门的最后一项（判据认出 const 持有、被导出函数改写的模块级实例并按 RFC-546 分例外 / 待迁；platform 的 reset
  钩子只在注册表或例外里）。
- **留下**：新立 S20（模块级服务状态归实例）。

## 附录 A（新条目 207 条）

“写点”列给出判据认定的写（文件:行 与源码片段）；导出的改写函数列出它写的绑定。原有 28 条不变，不重复列出。
| # | 种类 | 位置 | 符号 | 入账 | 为什么是写（写点） |
| --- | --- | --- | --- | --- | --- |
| 1 | module-instance | `db/schemaAdmission.ts:313` | `expectedPhysicalSchemaCache` | exception/immutable-memo | db/schemaAdmission.ts:347 `expectedPhysicalSchemaCache.delete(oldest)`; db/schemaAdmission.ts:349 `expectedPhysicalSchemaCache.set(cacheKey, manifest)` |
| 2 | module-instance | `db/transactionScope.ts:23` | `openDepth` | exception/identity-keyed | db/transactionScope.ts:67 `openDepth.set(client, (openDepth.get(client) ?? 0) + 1)`; db/transactionScope.ts:72 `openDepth.delete(client)` |
| 3 | module-instance | `modules/collaboration/application/commandContext.ts:49` | `dependencies` | exception/identity-keyed | modules/collaboration/application/commandContext.ts:72 `dependencies.set(context, Object.freeze({ ...input }))` |
| 4 | module-instance | `modules/collaboration/domain/reviewAnchor.ts:472` | `FOLDED_CACHE` | exception/identity-keyed | modules/collaboration/domain/reviewAnchor.ts:505 `FOLDED_CACHE.set(doc, built)` |
| 5 | module-instance | `modules/collaboration/infrastructure/clarifyFollowupActivity.ts:9` | `active` | pending/collaboration-followup | modules/collaboration/infrastructure/clarifyFollowupActivity.ts:19 `active.set(nodeRunId, inFlight)`; modules/collaboration/infrastructure/clarifyFollowupActivity.ts:21 `active.delete(nodeRunId)` |
| 6 | module-instance | `modules/collaboration/infrastructure/clarifyHistoryProjection.ts:32` | `runtimeIndexes` | exception/identity-keyed | modules/collaboration/infrastructure/clarifyHistoryProjection.ts:36 `runtimeIndexes.set(runtime, pending)`; modules/collaboration/infrastructure/clarifyHistoryProjection.ts:38 `runtimeIndexes.delete(runtime)` |
| 7 | module-instance | `modules/development-automation/infrastructure/uploadPlacement.ts:148` | `seedPublications` | exception/host-resource-lock | modules/development-automation/infrastructure/uploadPlacement.ts:161 `seedPublications.run(seedRoot, async () => { const entries = [...plan.entries].sort((a, b)`; modules/development-automation/infrastructure/uploadPlacement.ts:161 `seedPublications.run` |
| 8 | module-instance | `modules/digital-employee/application/adapters/integration-trigger-resource-adapter.ts:81` | `trustedIntegrationTriggerParticipants` | exception/identity-keyed | modules/digital-employee/application/adapters/integration-trigger-resource-adapter.ts:117 `trustedIntegrationTriggerParticipants.add(participant)` |
| 9 | module-instance | `modules/identity-access/infrastructure/oidc/endpoints.ts:77` | `jwksInstances` | exception/external-cache | modules/identity-access/infrastructure/oidc/endpoints.ts:82 `jwksInstances.clear()`; modules/identity-access/infrastructure/oidc/endpoints.ts:94 `jwksInstances.set(jwksUri, instance)` |
| 10 | module-instance | `modules/identity-access/infrastructure/oidc/endpoints.ts:76` | `negativeCache` | exception/external-cache | modules/identity-access/infrastructure/oidc/endpoints.ts:81 `negativeCache.clear()`; modules/identity-access/infrastructure/oidc/endpoints.ts:205 `negativeCache.delete(provider.issuerUrl)` |
| 11 | module-instance | `modules/identity-access/infrastructure/oidc/endpoints.ts:75` | `positiveCache` | exception/external-cache | modules/identity-access/infrastructure/oidc/endpoints.ts:80 `positiveCache.clear()`; modules/identity-access/infrastructure/oidc/endpoints.ts:204 `positiveCache.set(provider.issuerUrl, { doc, fetchedAt: now })` |
| 12 | module-instance | `modules/identity-access/infrastructure/oidc/flow.ts:21` | `pending` | pending/identity-login-flows | modules/identity-access/infrastructure/oidc/flow.ts:24 `pending.clear()`; modules/identity-access/infrastructure/oidc/flow.ts:69 `pending.set(state, flow)` |
| 13 | module-instance | `modules/intent/application/turnEngine.ts:127` | `intentSem` | pending/intent-turns | modules/intent/application/turnEngine.ts:447 `intentSem.acquire()`; modules/intent/application/turnEngine.ts:447 `intentSem.acquire` |
| 14 | module-instance | `modules/intent/application/turnEngine.ts:128` | `liveTurnAborts` | pending/intent-turns | modules/intent/application/turnEngine.ts:177 `controller.abort()`; modules/intent/application/turnEngine.ts:220 `liveTurnAborts.delete(input.sessionId)` |
| 15 | module-instance | `modules/intent/infrastructure/intentApplyEngine.ts:106` | `applyLock` | pending/intent-turns | modules/intent/infrastructure/intentApplyEngine.ts:116 `applyLock.run(sessionId, fn)`; modules/intent/infrastructure/intentApplyEngine.ts:396 `applyLock.run(request.command.sessionId, () => applyUnlocked(request))` |
| 16 | module-instance | `modules/memory/application/memoryMembership.ts:42` | `trustedMemoryMembershipParticipants` | exception/identity-keyed | modules/memory/application/memoryMembership.ts:62 `trustedMemoryMembershipParticipants.add(participant)` |
| 17 | module-instance | `modules/resource-catalog/application/agents/agentLaunchReservation.ts:22` | `launchingAgentIds` | pending/resource-operations | modules/resource-catalog/application/agents/agentLaunchReservation.ts:26 `launchingAgentIds.set(agentId, (launchingAgentIds.get(agentId) ?? 0) + 1)`; modules/resource-catalog/application/agents/agentLaunchReservation.ts:33 `launchingAgentIds.delete(agentId)` |
| 18 | module-instance | `modules/resource-catalog/application/participants/mcpAclIdentity.ts:7` | `trustedMcpAclIdentityParticipants` | exception/identity-keyed | modules/resource-catalog/application/participants/mcpAclIdentity.ts:35 `trustedMcpAclIdentityParticipants.add(participant)` |
| 19 | module-instance | `modules/resource-catalog/application/participants/resourcePackageCapabilities.ts:18` | `trustedResourcePackageCapabilities` | exception/identity-keyed | modules/resource-catalog/application/participants/resourcePackageCapabilities.ts:22 `trustedResourcePackageCapabilities.add(capability)` |
| 20 | module-instance | `modules/resource-catalog/application/participants/taskExecutionResourceSnapshot.ts:38` | `trustedTaskExecutionSnapshots` | exception/identity-keyed | modules/resource-catalog/application/participants/taskExecutionResourceSnapshot.ts:69 `trustedTaskExecutionSnapshots.add(participant)` |
| 21 | module-instance | `modules/resource-catalog/application/runtimeProfileTestInvalidation.ts:3` | `participants` | exception/identity-keyed | modules/resource-catalog/application/runtimeProfileTestInvalidation.ts:21 `participants.add(participant)` |
| 22 | module-instance | `modules/resource-catalog/composition/resourceAcl.ts:53` | `aclApplications` | exception/identity-keyed | modules/resource-catalog/composition/resourceAcl.ts:59 `aclApplications.set(db, created)` |
| 23 | exported-mutable-instance | `modules/resource-catalog/composition/resourceOperationCoordinators.ts:7` | `mcpOperationCoordinator` | pending/resource-operations | bootstrap/daemonHttpComposition.ts:111 `mcpOperationCoordinator`; bootstrap/daemonModules/observation.ts:13 `mcpOperationCoordinator` |
| 24 | exported-mutable-instance | `modules/resource-catalog/composition/resourceOperationCoordinators.ts:8` | `pluginOperationCoordinator` | pending/resource-operations | bootstrap/daemonModules/resourceCatalog.ts:51 `pluginOperationCoordinator` |
| 25 | module-instance | `modules/resource-catalog/infrastructure/resourcePackageAtomicApply.ts:623` | `applyLock` | pending/resource-operations | modules/resource-catalog/infrastructure/resourcePackageAtomicApply.ts:807 `applyLock.run(`${input.actor.user.id}:${input.previewToken}`, () => applyUnlocked(input))`; modules/resource-catalog/infrastructure/resourcePackageAtomicApply.ts:807 `applyLock.run` |
| 26 | module-instance | `modules/run-observability/application/statistics/kinds.ts:125` | `catalogBases` | exception/identity-keyed | modules/run-observability/application/statistics/kinds.ts:153 `catalogBases.set(input, found)` |
| 27 | module-instance | `modules/runtime-management/application/runtimeSelection.ts:12` | `participants` | exception/identity-keyed | modules/runtime-management/application/runtimeSelection.ts:50 `participants.add(participant)` |
| 28 | module-instance | `modules/runtime-management/application/runtimeSelection.ts:11` | `selectionScopes` | exception/identity-keyed | modules/runtime-management/application/runtimeSelection.ts:18 `selectionScopes.set(capability, assertTaskScope)` |
| 29 | module-instance | `modules/runtime-management/infrastructure/drivers/opencode/models.ts:43` | `cache` | exception/host-probe | modules/runtime-management/infrastructure/drivers/opencode/models.ts:47 `cache.clear()`; modules/runtime-management/infrastructure/drivers/opencode/models.ts:52 `cache.delete(binary)` |
| 30 | module-instance | `modules/runtime-management/infrastructure/drivers/opencode/versionRegistry.ts:31` | `versions` | exception/host-probe | modules/runtime-management/infrastructure/drivers/opencode/versionRegistry.ts:34 `versions.set(binary, version)`; modules/runtime-management/infrastructure/drivers/opencode/versionRegistry.ts:44 `versions.clear()` |
| 31 | module-instance | `modules/runtime-management/infrastructure/runtimeProbeFence.ts:4` | `runtimeProbeConfigFenceQueue` | exception/host-resource-lock | modules/runtime-management/infrastructure/runtimeProbeFence.ts:10 `runtimeProbeConfigFenceQueue.run(configPath, task)`; modules/runtime-management/infrastructure/runtimeProbeFence.ts:10 `runtimeProbeConfigFenceQueue.run` |
| 32 | module-instance | `modules/source-control/application/repositoryScopeAuthorization.ts:39` | `trustedRepositoryScopeAuthorizations` | exception/identity-keyed | modules/source-control/application/repositoryScopeAuthorization.ts:65 `trustedRepositoryScopeAuthorizations.add(participant)` |
| 33 | module-instance | `modules/source-control/composition.ts:149` | `repositoryTransportModules` | exception/identity-keyed | modules/source-control/composition.ts:162 `repositoryTransportModules.set(repository, bySecretBox)`; modules/source-control/composition.ts:173 `bySecretBox.set(secretBox, module)` |
| 34 | module-instance | `modules/source-control/infrastructure/local/gitRepository.ts:632` | `commonGitDirCache` | exception/external-cache | modules/source-control/infrastructure/local/gitRepository.ts:650 `commonGitDirCache.set(anyWorktreePath, key)` |
| 35 | module-instance | `modules/source-control/infrastructure/local/gitRepository.ts:631` | `worktreeRegistryLocks` | exception/host-resource-lock | modules/source-control/infrastructure/local/gitRepository.ts:661 `worktreeRegistryLocks.set(key, entry)`; modules/source-control/infrastructure/local/gitRepository.ts:664 `entry.chain = run.then( () => undefined, () => undefined, )` |
| 36 | module-instance | `modules/source-control/infrastructure/local/repositoryMirrorCache.ts:107` | `identityQueue` | exception/host-resource-lock | modules/source-control/infrastructure/local/repositoryMirrorCache.ts:109 `identityQueue.run(urlHash, fn)`; modules/source-control/infrastructure/local/repositoryMirrorCache.ts:109 `identityQueue.run` |
| 37 | module-instance | `modules/source-control/infrastructure/local/repositoryMirrorCache.ts:88` | `urlQueue` | exception/host-resource-lock | modules/source-control/infrastructure/local/repositoryMirrorCache.ts:91 `urlQueue.run(urlHash, fn)`; modules/source-control/infrastructure/local/repositoryMirrorCache.ts:91 `urlQueue.run` |
| 38 | module-instance | `modules/source-control/infrastructure/repositoryUrlSealing.ts:29` | `volatileRepoUrls` | exception/identity-keyed | modules/source-control/infrastructure/repositoryUrlSealing.ts:52 `volatileRepoUrls.set(identity, byId)`; modules/source-control/infrastructure/repositoryUrlSealing.ts:54 `byId.set(id, url)` |
| 39 | module-instance | `modules/task-execution/application/sourceTerminationCapability.ts:9` | `claims` | exception/identity-keyed | modules/task-execution/application/sourceTerminationCapability.ts:15 `claims.set(capability, Object.freeze({ ...claim }))` |
| 40 | module-instance | `modules/task-execution/application/taskExecutionContext.ts:13` | `trustedContexts` | exception/identity-keyed | modules/task-execution/application/taskExecutionContext.ts:45 `trustedContexts.add(context)` |
| 41 | module-instance | `modules/task-execution/composition/executionWorkspaceBinding.ts:9` | `sessions` | exception/identity-keyed | modules/task-execution/composition/executionWorkspaceBinding.ts:17 `sessions.set(state, session)` |
| 42 | module-instance | `modules/task-execution/composition/nodeExecution.ts:40` | `gateways` | exception/identity-keyed | modules/task-execution/composition/nodeExecution.ts:98 `gateways.set(state, created)` |
| 43 | module-instance | `modules/task-execution/domain/ownership.ts:166` | `claimAttachPermits` | exception/identity-keyed | modules/task-execution/domain/ownership.ts:298 `frozenCapability({ ...input, [claimAttachPermitBrand]: true as const }, claimAttachPermits` |
| 44 | module-instance | `modules/task-execution/domain/ownership.ts:165` | `daemonLockProofs` | exception/identity-keyed | modules/task-execution/domain/ownership.ts:284 `frozenCapability({ ...input, [daemonLockProofBrand]: true as const }, daemonLockProofs)` |
| 45 | module-instance | `modules/task-execution/domain/ownership.ts:170` | `maintenanceClaims` | exception/identity-keyed | modules/task-execution/domain/ownership.ts:363 `maintenanceClaims.add(claim)` |
| 46 | module-instance | `modules/task-execution/domain/ownership.ts:169` | `outcomeClosures` | exception/identity-keyed | modules/task-execution/domain/ownership.ts:342 `frozenCapability( { ...input, unresolvedEffectIds: Object.freeze([...input.unresolvedEffec` |
| 47 | module-instance | `modules/task-execution/domain/ownership.ts:164` | `ownedTaskTransactions` | exception/identity-keyed | modules/task-execution/domain/ownership.ts:268 `ownedTaskTransactions.add(ownedTx)` |
| 48 | module-instance | `modules/task-execution/domain/ownership.ts:163` | `ownershipTokens` | exception/identity-keyed | modules/task-execution/domain/ownership.ts:218 `ownershipTokens.add(token)` |
| 49 | module-instance | `modules/task-execution/domain/ownership.ts:168` | `stopProofs` | exception/identity-keyed | modules/task-execution/domain/ownership.ts:324 `frozenCapability({ ...input, [stopProofBrand]: true as const }, stopProofs)` |
| 50 | module-instance | `modules/task-execution/domain/ownership.ts:167` | `takeoverProofs` | exception/identity-keyed | modules/task-execution/domain/ownership.ts:311 `frozenCapability({ ...input, [takeoverProofBrand]: true as const }, takeoverProofs)` |
| 51 | module-instance | `modules/task-execution/domain/ownership.ts:162` | `workerIdentities` | exception/identity-keyed | modules/task-execution/domain/ownership.ts:190 `workerIdentities.add(identity)` |
| 52 | module-instance | `modules/task-execution/infrastructure/humanGateTaskParticipants.ts:30` | `mintParticipants` | exception/identity-keyed | modules/task-execution/infrastructure/humanGateTaskParticipants.ts:72 `mintParticipants.set(participant, mint)` |
| 53 | module-instance | `modules/task-execution/infrastructure/humanGateTaskParticipants.ts:29` | `transactions` | exception/identity-keyed | modules/task-execution/infrastructure/humanGateTaskParticipants.ts:39 `transactions.set(participant, tx)`; modules/task-execution/infrastructure/humanGateTaskParticipants.ts:52 `transactions.set(participant, tx)` |
| 54 | module-instance | `modules/task-execution/infrastructure/isolationWorkspaceView.ts:20` | `conflicts` | exception/identity-keyed | modules/task-execution/infrastructure/isolationWorkspaceView.ts:115 `conflicts.set(result, { scope, value })` |
| 55 | module-instance | `modules/task-execution/infrastructure/isolationWorkspaceView.ts:19` | `workspaces` | exception/identity-keyed | modules/task-execution/infrastructure/isolationWorkspaceView.ts:73 `workspaces.set(handle, { scope, workspace })` |
| 56 | module-instance | `modules/task-execution/infrastructure/local/scriptDepsEnv.ts:72` | `inFlight` | pending/task-execution-runtime | modules/task-execution/infrastructure/local/scriptDepsEnv.ts:219 `inFlight.set(hash, build)`; modules/task-execution/infrastructure/local/scriptDepsEnv.ts:223 `inFlight.delete(hash)` |
| 57 | module-instance | `modules/task-execution/infrastructure/migration/oracle/rows.ts:41` | `labelIndexes` | exception/identity-keyed | modules/task-execution/infrastructure/migration/oracle/rows.ts:55 `labelIndexes.set(rows, index)` |
| 58 | module-instance | `modules/task-execution/infrastructure/migration/oracle/rows.ts:110` | `refSources` | exception/identity-keyed | modules/task-execution/infrastructure/migration/oracle/rows.ts:189 `refSources.set(ref, { row, rows, slot })` |
| 59 | module-instance | `modules/task-execution/infrastructure/migration/oracle/supersession.ts:14` | `indexes` | exception/identity-keyed | modules/task-execution/infrastructure/migration/oracle/supersession.ts:46 `indexes.set(rows, result)` |
| 60 | module-instance | `modules/task-execution/infrastructure/reviewMutationQueue.ts:23` | `inflightScopeLookups` | pending/task-execution-runtime | modules/task-execution/infrastructure/reviewMutationQueue.ts:122 `inflightScopeLookups.add(tracked)`; modules/task-execution/infrastructure/reviewMutationQueue.ts:123 `inflightScopeLookups.delete(tracked)` |
| 61 | module-instance | `modules/task-execution/infrastructure/reviewMutationQueue.ts:21` | `taskTails` | pending/task-execution-runtime | modules/task-execution/infrastructure/reviewMutationQueue.ts:89 `taskTails.set(taskId, tail)`; modules/task-execution/infrastructure/reviewMutationQueue.ts:96 `taskTails.delete(taskId)` |
| 62 | module-instance | `modules/task-execution/infrastructure/taskDriverLifecycle.ts:27` | `ownerHeartbeatTimers` | pending/task-execution-runtime | modules/task-execution/infrastructure/taskDriverLifecycle.ts:131 `existing?.stop()`; modules/task-execution/infrastructure/taskDriverLifecycle.ts:153 `ownerHeartbeatTimers.set(key, timer)` |
| 63 | module-instance | `modules/task-execution/infrastructure/taskRouteOperations.ts:710` | `taskListFlights` | exception/identity-keyed | modules/task-execution/infrastructure/taskRouteOperations.ts:717 `taskListFlights.set(owner, created)` |
| 64 | module-instance | `modules/task-execution/infrastructure/workgroupCommitQueue.ts:6` | `queues` | exception/identity-keyed | modules/task-execution/infrastructure/workgroupCommitQueue.ts:21 `queues.set(db, queue)` |
| 65 | module-instance | `modules/workspace-insight/application/callGraph/callTargets.ts:25` | `_indexCache` | pending/workspace-insight-index | modules/workspace-insight/application/callGraph/callTargets.ts:36 `_indexCache.set(root, built)`; modules/workspace-insight/application/callGraph/callTargets.ts:38 `_indexCache.delete(root)` |
| 66 | module-instance | `modules/workspace-insight/engine/lang/parser.ts:12` | `_languages` | exception/runtime-initialisation | modules/workspace-insight/engine/lang/parser.ts:27 `_languages.set(grammarFile, lang)` |
| 67 | module-instance | `platform/configuration/fileConfiguration.ts:50` | `readConfigCache` | exception/external-cache | platform/configuration/fileConfiguration.ts:54 `readConfigCache.delete(path)`; platform/configuration/fileConfiguration.ts:89 `readConfigCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, config })` |
| 68 | module-instance | `platform/content/inventory/databaseTrees.ts:63` | `indexes` | exception/identity-keyed | platform/content/inventory/databaseTrees.ts:73 `indexes.set(source, cached)`; platform/content/inventory/databaseTrees.ts:78 `cached.set(key, result)` |
| 69 | module-instance | `platform/execution/local/process.ts:151` | `ownedTrees` | exception/process-registry | platform/execution/local/process.ts:129 `owned.terminate()`; platform/execution/local/process.ts:166 `ownedTrees.set(pid, owned)` |
| 70 | module-instance | `platform/health/recoveryCounters.ts:13` | `counters` | exception/process-gauge | platform/health/recoveryCounters.ts:16 `counters.set(key, (counters.get(key) ?? 0) + by)`; platform/health/recoveryCounters.ts:25 `counters.clear()` |
| 71 | module-instance | `platform/http/deleteSnapshot.ts:16` | `pendingSnapshots` | exception/identity-keyed | platform/http/deleteSnapshot.ts:21 `pendingSnapshots.set(c, row)`; platform/http/deleteSnapshot.ts:27 `pendingSnapshots.delete(c)` |
| 72 | module-instance | `platform/logging/logger.ts:37` | `state` | exception/process-output | platform/logging/logger.ts:62 `state.level = opts.level`; platform/logging/logger.ts:63 `state.logFile = opts.logFile` |
| 73 | module-instance | `platform/operations/boundOperationInvoker.ts:29` | `BY_APP` | exception/identity-keyed | platform/operations/boundOperationInvoker.ts:81 `BY_APP.set(input.app, handlers)`; platform/operations/boundOperationInvoker.ts:97 `handlers.set(input.operationId, next)` |
| 74 | module-instance | `platform/operations/boundOperationInvoker.ts:30` | `MIDDLEWARE_BY_APP` | exception/identity-keyed | platform/operations/boundOperationInvoker.ts:50 `MIDDLEWARE_BY_APP.set(input.app, middleware)`; platform/operations/boundOperationInvoker.ts:52 `middleware.push( Object.freeze({ path: input.path, handler: input.handler as Handler<Blank` |
| 75 | module-instance | `platform/persistence/databaseTransaction.ts:403` | `sessions` | exception/identity-keyed | platform/persistence/databaseTransaction.ts:437 `sessions.set(client, session)` |
| 76 | module-instance | `platform/persistence/logicalDatabaseArtifact.ts:393` | `chunksVerifiedByConstruction` | exception/identity-keyed | platform/persistence/logicalDatabaseArtifact.ts:374 `chunksVerifiedByConstruction.add(chunk)` |
| 77 | module-instance | `platform/persistence/migration/artifactDirectoryCache.ts:70` | `digests` | exception/external-cache | platform/persistence/migration/artifactDirectoryCache.ts:84 `digests.delete(path)`; platform/persistence/migration/artifactDirectoryCache.ts:88 `digests.set(path, { signature, digest })` |
| 78 | module-instance | `platform/persistence/migration/artifactDirectoryCache.ts:92` | `verified` | exception/external-cache | platform/persistence/migration/artifactDirectoryCache.ts:118 `verified.delete(key)`; platform/persistence/migration/artifactDirectoryCache.ts:122 `verified.set(key, { signature, source })` |
| 79 | module-instance | `platform/persistence/migration/conversion/receipts.ts:39` | `collected` | exception/identity-keyed | platform/persistence/migration/conversion/receipts.ts:680 `collected.add(unitOutput)` |
| 80 | module-instance | `platform/persistence/migration/epoch1/bundle.ts:74` | `histories` | exception/immutable-memo | platform/persistence/migration/epoch1/bundle.ts:99 `histories.delete(chainDigest)`; platform/persistence/migration/epoch1/bundle.ts:102 `histories.set(chainDigest, pending)` |
| 81 | module-instance | `platform/persistence/migration/freeze/sourceAccess.ts:122` | `activeRoots` | exception/host-resource-lock | platform/persistence/migration/freeze/sourceAccess.ts:260 `activeRoots.add(workRoot)`; platform/persistence/migration/freeze/sourceAccess.ts:276 `activeRoots.delete(workRoot)` |
| 82 | module-instance | `platform/persistence/migration/freeze/sourceAccess.ts:121` | `details` | exception/identity-keyed | platform/persistence/migration/freeze/sourceAccess.ts:472 `details.set(provisional, sourceDetails)`; platform/persistence/migration/freeze/sourceAccess.ts:577 `details.set(handle, sourceDetails)` |
| 83 | module-instance | `platform/persistence/migration/freeze/sourceManifest.ts:30` | `referenceCatalogMemoryCache` | exception/immutable-memo | platform/persistence/migration/freeze/sourceManifest.ts:376 `memoryCache?.set(memoryKey, payload)` |
| 84 | module-instance | `platform/persistence/migration/freeze/sourceManifest.ts:31` | `referenceCatalogSerializedCache` | exception/identity-keyed | platform/persistence/migration/freeze/sourceManifest.ts:135 `referenceCatalogSerializedCache.set(payload, Buffer.from(buf))`; platform/persistence/migration/freeze/sourceManifest.ts:149 `referenceCatalogSerializedCache.set(payload, serialized)` |
| 85 | module-instance | `platform/persistence/migration/legacy/logicalDatabaseArtifact.ts:443` | `chunksVerifiedByConstruction` | exception/identity-keyed | platform/persistence/migration/legacy/logicalDatabaseArtifact.ts:424 `chunksVerifiedByConstruction.add(chunk)` |
| 86 | module-instance | `platform/persistence/migration/supportedSources.ts:122` | `sqliteCatalogs` | exception/immutable-memo | platform/persistence/migration/supportedSources.ts:372 `sqliteCatalogs.clear()`; platform/persistence/migration/supportedSources.ts:373 `sqliteCatalogs.set(history.chainDigest, sources)` |
| 87 | module-instance | `platform/persistence/postgresqlDatabaseClient.ts:54` | `markedGenerations` | exception/identity-keyed | platform/persistence/postgresqlDatabaseClient.ts:57 `markedGenerations.delete(runtime)`; platform/persistence/postgresqlDatabaseClient.ts:155 `markedGenerations.add(runtime)` |
| 88 | module-instance | `platform/persistence/schema/canonical.ts:44` | `plainKeyOrders` | exception/immutable-memo | platform/persistence/schema/canonical.ts:53 `plainKeyOrders.clear()`; platform/persistence/schema/canonical.ts:54 `plainKeyOrders.set(signature, order)` |
| 89 | module-instance | `platform/persistence/schema/drizzle.ts:181` | `cache` | exception/identity-keyed | platform/persistence/schema/drizzle.ts:374 `selectedCache.set(definition, result)` |
| 90 | module-instance | `platform/persistence/schema/drizzle.ts:182` | `targetCache` | exception/identity-keyed | platform/persistence/schema/drizzle.ts:374 `selectedCache.set(definition, result)` |
| 91 | module-instance | `platform/persistence/schema/dsl.ts:170` | `implicitIndexNulls` | exception/identity-keyed | platform/persistence/schema/dsl.ts:191 `implicitIndexNulls.add(result)` |
| 92 | module-instance | `platform/persistence/schema/history/admission.ts:121` | `sqliteCatalogs` | exception/immutable-memo | platform/persistence/schema/history/admission.ts:171 `sqliteCatalogs.set(key, expected)` |
| 93 | module-instance | `platform/persistence/schema/history/dispositionArchive.ts:60` | `runtimeArchives` | exception/identity-keyed | platform/persistence/schema/history/dispositionArchive.ts:83 `runtimeArchives.set(runtime, tables)`; platform/persistence/schema/history/dispositionArchive.ts:85 `cacheDispositionArchives(tables, sourceTable, loadDispositionArchives(db, sourceTable))` |
| 94 | module-instance | `platform/persistence/sessionTables.ts:28` | `contexts` | exception/identity-keyed | platform/persistence/sessionTables.ts:46 `contexts.set(handle, context)`; platform/persistence/sessionTables.ts:52 `contexts.set(client, context)` |
| 95 | module-instance | `platform/persistence/sqlite/baseline.ts:29` | `snapshots` | exception/identity-keyed | platform/persistence/sqlite/baseline.ts:150 `snapshots.set(definition.head, diskBytes)`; platform/persistence/sqlite/baseline.ts:165 `snapshots.set(definition.head, snapshot)` |
| 96 | module-instance | `platform/persistence/sqliteGenerationFence.ts:4` | `guarded` | exception/identity-keyed | platform/persistence/sqliteGenerationFence.ts:31 `guarded.set(database, reset)` |
| 97 | module-instance | `platform/persistence/writerLease.ts:18` | `activeCounts` | exception/identity-keyed | platform/persistence/writerLease.ts:55 `activeCounts.set(client, active + 1)`; platform/persistence/writerLease.ts:71 `activeCounts.delete(client)` |
| 98 | module-instance | `platform/persistence/writerLease.ts:16` | `chains` | exception/identity-keyed | platform/persistence/writerLease.ts:64 `chains.set(client, tail)`; platform/persistence/writerLease.ts:72 `chains.delete(client)` |
| 99 | exported-mutable-instance | `platform/workspace/materializingSpaces.ts:6` | `materializingSpaces` | pending/workspace-materialization | modules/source-control/infrastructure/workspaceMaterializer.ts:494 `materializingSpaces.delete(space.taskId)`; modules/source-control/infrastructure/workspaceMaterializer.ts:503 `materializingSpaces.delete(space.taskId)` |
| 100 | exported-state-mutator | `db/transactionScope.ts:62` | `runInExplicitTransactionScope` | exception/identity-keyed | writes `openDepth` |
| 101 | exported-state-mutator | `modules/collaboration/application/commandContext.ts:65` | `createCollaborationCommandContextFromPersistence` | exception/identity-keyed | writes `dependencies` |
| 102 | exported-state-mutator | `modules/collaboration/infrastructure/clarifyFollowupActivity.ts:11` | `clarifyFollowupActivity` | pending/collaboration-followup | writes `active` |
| 103 | exported-state-mutator | `modules/development-automation/infrastructure/uploadPlacement.ts:150` | `placeUploadSeed` | exception/host-resource-lock | writes `seedPublications` |
| 104 | exported-state-mutator | `modules/digital-employee/application/adapters/integration-trigger-resource-adapter.ts:84` | `createDigitalEmployeeIntegrationTriggerParticipant` | exception/identity-keyed | writes `trustedIntegrationTriggerParticipants` |
| 105 | exported-state-mutator | `modules/identity-access/infrastructure/oidc/endpoints.ts:79` | `clearEndpointCaches` | exception/external-cache | writes `jwksInstances`, `negativeCache`, `positiveCache` |
| 106 | exported-state-mutator | `modules/identity-access/infrastructure/oidc/endpoints.ts:90` | `getJwksInstance` | exception/external-cache | writes `jwksInstances` |
| 107 | exported-state-mutator | `modules/identity-access/infrastructure/oidc/endpoints.ts:179` | `resolveEndpoints` | exception/external-cache | writes `negativeCache`, `positiveCache` |
| 108 | exported-state-mutator | `modules/identity-access/infrastructure/oidc/flow.ts:23` | `clearPendingFlows` | pending/identity-login-flows | writes `pending` |
| 109 | exported-state-mutator | `modules/identity-access/infrastructure/oidc/flow.ts:74` | `consumeFlow` | pending/identity-login-flows | writes `pending` |
| 110 | exported-state-mutator | `modules/identity-access/infrastructure/oidc/flow.ts:46` | `startFlow` | pending/identity-login-flows | writes `pending` |
| 111 | exported-state-mutator | `modules/identity-access/infrastructure/oidc/flow.ts:83` | `sweepExpiredFlows` | pending/identity-login-flows | writes `pending` |
| 112 | exported-state-mutator | `modules/intent/application/turnEngine.ts:174` | `abortIntentTurn` | pending/intent-turns | writes `liveTurnAborts` |
| 113 | exported-state-mutator | `modules/intent/application/turnEngine.ts:224` | `runIntentTurn` | pending/intent-turns | writes `intentSem`, `liveTurnAborts` |
| 114 | exported-state-mutator | `modules/intent/application/turnEngine.ts:202` | `settleReservedIntentTurnStartFailure` | pending/intent-turns | writes `liveTurnAborts` |
| 115 | exported-state-mutator | `modules/intent/infrastructure/intentApplyEngine.ts:112` | `__withSessionApplyLockForTests` | pending/intent-turns | writes `applyLock` |
| 116 | exported-state-mutator | `modules/intent/infrastructure/intentApplyEngine.ts:119` | `createIntentApplyEngine` | pending/intent-turns | writes `applyLock` |
| 117 | exported-state-mutator | `modules/memory/application/memoryMembership.ts:48` | `createMemoryMembershipParticipantInTx` | exception/identity-keyed | writes `trustedMemoryMembershipParticipants` |
| 118 | exported-state-mutator | `modules/resource-catalog/application/agents/agentLaunchReservation.ts:25` | `acquireAgentLaunch` | pending/resource-operations | writes `launchingAgentIds` |
| 119 | exported-state-mutator | `modules/resource-catalog/application/agents/agentLaunchReservation.ts:30` | `releaseAgentLaunch` | pending/resource-operations | writes `launchingAgentIds` |
| 120 | exported-state-mutator | `modules/resource-catalog/application/participants/mcpAclIdentity.ts:21` | `createMcpAclIdentityParticipant` | exception/identity-keyed | writes `trustedMcpAclIdentityParticipants` |
| 121 | exported-state-mutator | `modules/resource-catalog/application/participants/taskExecutionResourceSnapshot.ts:40` | `createTaskExecutionResourceSnapshotInTx` | exception/identity-keyed | writes `trustedTaskExecutionSnapshots` |
| 122 | exported-state-mutator | `modules/resource-catalog/application/runtimeProfileTestInvalidation.ts:6` | `createRuntimeProfileTestInvalidationInTx` | exception/identity-keyed | writes `participants` |
| 123 | exported-state-mutator | `modules/resource-catalog/infrastructure/local/filePluginInstallation.ts:152` | `probeNpmBinary` | exception/host-probe | writes `npmProbeCache` |
| 124 | exported-state-mutator | `modules/resource-catalog/infrastructure/resourcePackageAtomicApply.ts:625` | `createResourcePackageAtomicApplyOperations` | pending/resource-operations | writes `applyLock` |
| 125 | exported-state-mutator | `modules/runtime-management/application/runtimeSelection.ts:14` | `createNodeRunRuntimeSelectionCapabilityInTx` | exception/identity-keyed | writes `selectionScopes` |
| 126 | exported-state-mutator | `modules/runtime-management/application/runtimeSelection.ts:22` | `createRuntimeSelectionParticipantInTx` | exception/identity-keyed | writes `participants` |
| 127 | exported-state-mutator | `modules/runtime-management/infrastructure/drivers/opencode/models.ts:46` | `clearOpencodeModelsCache` | exception/host-probe | writes `cache` |
| 128 | exported-state-mutator | `modules/runtime-management/infrastructure/drivers/opencode/models.ts:51` | `evictOpencodeModelsCache` | exception/host-probe | writes `cache` |
| 129 | exported-state-mutator | `modules/runtime-management/infrastructure/drivers/opencode/models.ts:62` | `listOpencodeModels` | exception/host-probe | writes `cache` |
| 130 | exported-state-mutator | `modules/runtime-management/infrastructure/drivers/opencode/versionRegistry.ts:33` | `recordOpencodeBinaryVersion` | exception/host-probe | writes `versions` |
| 131 | exported-state-mutator | `modules/runtime-management/infrastructure/runtimeProbeFence.ts:6` | `withRuntimeProbeConfigFence` | exception/host-resource-lock | writes `runtimeProbeConfigFenceQueue` |
| 132 | exported-state-mutator | `modules/source-control/application/repositoryScopeAuthorization.ts:50` | `createRepositoryScopeAuthorizationInTx` | exception/identity-keyed | writes `trustedRepositoryScopeAuthorizations` |
| 133 | exported-state-mutator | `modules/source-control/composition.ts:155` | `composeRepositoryTransportCredentials` | exception/identity-keyed | writes `repositoryTransportModules` |
| 134 | exported-state-mutator | `modules/source-control/infrastructure/local/gitRepository.ts:2746` | `buildSalvageTree` | exception/unique-counter | writes `isoTmpIndexCounter` |
| 135 | exported-state-mutator | `modules/source-control/infrastructure/local/gitRepository.ts:2489` | `snapshotFullState` | exception/unique-counter | writes `isoTmpIndexCounter` |
| 136 | exported-state-mutator | `modules/source-control/infrastructure/local/gitRepository.ts:655` | `withWorktreeRegistryLock` | exception/host-resource-lock | writes `worktreeRegistryLocks` |
| 137 | exported-state-mutator | `modules/source-control/infrastructure/local/gitSubmodule.ts:441` | `rewriteGitlinkInCommit` | exception/unique-counter | writes `gitlinkIdxCounter` |
| 138 | exported-state-mutator | `modules/source-control/infrastructure/repositoryUrlSealing.ts:57` | `forgetVolatileRepoUrl` | exception/identity-keyed | writes `volatileRepoUrls` |
| 139 | exported-state-mutator | `modules/source-control/infrastructure/repositoryUrlSealing.ts:43` | `rememberVolatileRepoUrl` | exception/identity-keyed | writes `volatileRepoUrls` |
| 140 | exported-state-mutator | `modules/task-execution/application/sourceTerminationCapability.ts:11` | `mintSourceTerminationEffectCapability` | exception/identity-keyed | writes `claims` |
| 141 | exported-state-mutator | `modules/task-execution/application/taskExecutionContext.ts:25` | `createTaskExecutionContext` | exception/identity-keyed | writes `trustedContexts` |
| 142 | exported-state-mutator | `modules/task-execution/composition/executionWorkspaceBinding.ts:11` | `workspaceSessionFor` | exception/identity-keyed | writes `sessions` |
| 143 | exported-state-mutator | `modules/task-execution/domain/ownership.ts:291` | `createClaimAttachPermit` | exception/identity-keyed | writes `claimAttachPermits` |
| 144 | exported-state-mutator | `modules/task-execution/domain/ownership.ts:276` | `createExclusiveDaemonLockProof` | exception/identity-keyed | writes `daemonLockProofs` |
| 145 | exported-state-mutator | `modules/task-execution/domain/ownership.ts:258` | `createOwnedTaskTx` | exception/identity-keyed | writes `ownedTaskTransactions` |
| 146 | exported-state-mutator | `modules/task-execution/domain/ownership.ts:199` | `createOwnershipToken` | exception/identity-keyed | writes `ownershipTokens` |
| 147 | exported-state-mutator | `modules/task-execution/domain/ownership.ts:356` | `createTerminalMaintenanceClaim` | exception/identity-keyed | writes `maintenanceClaims` |
| 148 | exported-state-mutator | `modules/task-execution/domain/ownership.ts:331` | `createVerifiedOutcomeUnknownClosure` | exception/identity-keyed | writes `outcomeClosures` |
| 149 | exported-state-mutator | `modules/task-execution/domain/ownership.ts:318` | `createVerifiedStopProof` | exception/identity-keyed | writes `stopProofs` |
| 150 | exported-state-mutator | `modules/task-execution/domain/ownership.ts:305` | `createVerifiedTakeoverProof` | exception/identity-keyed | writes `takeoverProofs` |
| 151 | exported-state-mutator | `modules/task-execution/domain/ownership.ts:179` | `createWorkerIdentity` | exception/identity-keyed | writes `workerIdentities` |
| 152 | exported-state-mutator | `modules/task-execution/infrastructure/humanGateTaskParticipants.ts:65` | `createHumanGateNodeRunMintParticipantInTx` | exception/identity-keyed | writes `mintParticipants` |
| 153 | exported-state-mutator | `modules/task-execution/infrastructure/humanGateTaskParticipants.ts:43` | `createHumanGateNodeRunStateParticipantInTx` | exception/identity-keyed | writes `transactions` |
| 154 | exported-state-mutator | `modules/task-execution/infrastructure/humanGateTaskParticipants.ts:76` | `createHumanGateTaskTransitionParticipantInTx` | exception/identity-keyed | writes `transactions` |
| 155 | exported-state-mutator | `modules/task-execution/infrastructure/humanGateTaskParticipants.ts:56` | `createTaskDecisionParticipantInTx` | exception/identity-keyed | writes `transactions` |
| 156 | exported-state-mutator | `modules/task-execution/infrastructure/humanGateTaskParticipants.ts:32` | `createTaskNodeStatusEventsParticipantInTx` | exception/identity-keyed | writes `transactions` |
| 157 | exported-state-mutator | `modules/task-execution/infrastructure/isolationWorkspaceView.ts:49` | `workspaceView` | exception/identity-keyed | writes `workspaces` |
| 158 | exported-state-mutator | `modules/task-execution/infrastructure/local/scriptDepsEnv.ts:93` | `ensureScriptDepsEnv` | pending/task-execution-runtime | writes `inFlight` |
| 159 | exported-state-mutator | `modules/task-execution/infrastructure/migration/oracle/rows.ts:183` | `oracleRunRef` | exception/identity-keyed | writes `refSources` |
| 160 | exported-state-mutator | `modules/task-execution/infrastructure/migration/oracle/supersession.ts:17` | `supersededRunIds` | exception/identity-keyed | writes `indexes` |
| 161 | exported-state-mutator | `modules/task-execution/infrastructure/reviewMutationQueue.ts:113` | `serializeAfterTaskLookup` | pending/task-execution-runtime | writes `inflightScopeLookups` |
| 162 | exported-state-mutator | `modules/task-execution/infrastructure/taskDriverLifecycle.ts:177` | `clearTaskDriverLifecycleForTesting` | pending/task-execution-runtime | writes `ownerHeartbeatTimers` |
| 163 | exported-state-mutator | `modules/task-execution/infrastructure/workgroupCommitQueue.ts:9` | `runWorkgroupCommit` | exception/identity-keyed | writes `queues` |
| 164 | exported-state-mutator | `modules/workspace-insight/application/callGraph/callTargets.ts:44` | `invalidateCallGraphIndex` | pending/workspace-insight-index | writes `_indexCache` |
| 165 | exported-state-mutator | `modules/workspace-insight/engine/lang/grammars.ts:28` | `grammarsDir` | exception/runtime-initialisation | writes `_grammarsDir` |
| 166 | exported-state-mutator | `modules/workspace-insight/engine/lang/grammars.ts:37` | `runtimeWasmPath` | exception/runtime-initialisation | writes `_runtimeWasm` |
| 167 | exported-state-mutator | `modules/workspace-insight/engine/lang/parser.ts:22` | `loadLanguage` | exception/runtime-initialisation | writes `_languages` |
| 168 | exported-state-mutator | `platform/configuration/fileConfiguration.ts:53` | `invalidateReadConfigCache` | exception/external-cache | writes `readConfigCache` |
| 169 | exported-state-mutator | `platform/configuration/fileConfiguration.ts:57` | `readConfig` | exception/external-cache | writes `readConfigCache` |
| 170 | exported-state-mutator | `platform/content/inventory/databaseTrees.ts:64` | `readInventorySource` | exception/identity-keyed | writes `indexes` |
| 171 | exported-state-mutator | `platform/execution/local/process.ts:159` | `adoptSpawnedProcessTree` | exception/process-registry | writes `ownedTrees` |
| 172 | exported-state-mutator | `platform/execution/local/process.ts:201` | `releaseProcessTreeOwnership` | exception/process-registry | writes `ownedTrees` |
| 173 | exported-state-mutator | `platform/execution/local/win32Acl.ts:156` | `__resetUserSidCacheForTests` | exception/host-probe | writes `cachedUserSid` |
| 174 | exported-state-mutator | `platform/execution/local/win32Acl.ts:195` | `getCurrentUserSid` | exception/host-probe | writes `cachedUserSid` |
| 175 | exported-state-mutator | `platform/execution/local/win32Acl.ts:260` | `getCurrentUserSidSync` | exception/host-probe | writes `cachedUserSid` |
| 176 | exported-state-mutator | `platform/health/recoveryCounters.ts:24` | `__resetRecoveryCountersForTest` | exception/process-gauge | writes `counters` |
| 177 | exported-state-mutator | `platform/health/recoveryCounters.ts:15` | `bumpRecoveryCounter` | exception/process-gauge | writes `counters` |
| 178 | exported-state-mutator | `platform/http/deleteSnapshot.ts:19` | `captureDeleteSnapshot` | exception/identity-keyed | writes `pendingSnapshots` |
| 179 | exported-state-mutator | `platform/http/deleteSnapshot.ts:25` | `takeDeleteSnapshot` | exception/identity-keyed | writes `pendingSnapshots` |
| 180 | exported-state-mutator | `platform/persistence/archive.ts:58` | `tarAvailable` | exception/host-probe | writes `tarProbe` |
| 181 | exported-state-mutator | `platform/persistence/capabilities.ts:550` | `createPostgresqlCapabilities` | exception/immutable-memo | writes `postgresqlCapabilities` |
| 182 | exported-state-mutator | `platform/persistence/capabilities.ts:401` | `createSqliteCapabilities` | exception/immutable-memo | writes `sqliteCapabilities` |
| 183 | exported-state-mutator | `platform/persistence/databaseTransaction.ts:426` | `databaseSessionFor` | exception/identity-keyed | writes `sessions` |
| 184 | exported-state-mutator | `platform/persistence/logicalDatabaseArtifact.ts:352` | `createLogicalTableChunk` | exception/identity-keyed | writes `chunksVerifiedByConstruction` |
| 185 | exported-state-mutator | `platform/persistence/migration/artifactDirectoryCache.ts:76` | `cachedSourceFilesDigest` | exception/external-cache | writes `digests` |
| 186 | exported-state-mutator | `platform/persistence/migration/artifactDirectoryCache.ts:102` | `cachedVerifiedArtifactSource` | exception/external-cache | writes `verified` |
| 187 | exported-state-mutator | `platform/persistence/migration/conversion/receipts.ts:92` | `createUnitCollector` | exception/identity-keyed | writes `collected` |
| 188 | exported-state-mutator | `platform/persistence/migration/epoch1/bundle.ts:75` | `loadFrozenEpoch1History` | exception/immutable-memo | writes `histories` |
| 189 | exported-state-mutator | `platform/persistence/migration/freeze/sourceManifest.ts:307` | `loadOperationSourceManifest` | exception/immutable-memo | writes `referenceCatalogMemoryCache` |
| 190 | exported-state-mutator | `platform/persistence/migration/freeze/sourceManifest.ts:98` | `parseAndVerifyReferenceCatalogs` | exception/identity-keyed | writes `referenceCatalogSerializedCache` |
| 191 | exported-state-mutator | `platform/persistence/migration/freeze/sourceManifest.ts:143` | `serializeReferenceCatalogs` | exception/identity-keyed | writes `referenceCatalogSerializedCache` |
| 192 | exported-state-mutator | `platform/persistence/migration/legacy/logicalDatabaseArtifact.ts:396` | `createLogicalTableChunk` | exception/identity-keyed | writes `chunksVerifiedByConstruction` |
| 193 | exported-state-mutator | `platform/persistence/migration/legacy/postgresqlMigrationHistory.ts:677` | `loadPostgresqlMigrationHistory` | exception/immutable-memo | writes `runtimeHeadContract`, `runtimeHistory` |
| 194 | exported-state-mutator | `platform/persistence/postgresqlDatabaseClient.ts:119` | `createPostgresqlDatabaseClient` | exception/identity-keyed | writes `markedGenerations` |
| 195 | exported-state-mutator | `platform/persistence/schema/canonical.ts:76` | `canonicalSchemaJson` | exception/dynamic-scope-cache | writes `activeFragments` |
| 196 | exported-state-mutator | `platform/persistence/schema/canonical.ts:26` | `withCanonicalFragmentCache` | exception/dynamic-scope-cache | writes `activeFragments` |
| 197 | exported-state-mutator | `platform/persistence/schema/drizzle.ts:183` | `materializeDrizzle` | exception/identity-keyed | writes `cache`, `targetCache` |
| 198 | exported-state-mutator | `platform/persistence/schema/dsl.ts:173` | `index` | exception/identity-keyed | writes `implicitIndexNulls` |
| 199 | exported-state-mutator | `platform/persistence/schema/history/admission.ts:122` | `admitSqliteHistorySync` | exception/immutable-memo | writes `sqliteCatalogs` |
| 200 | exported-state-mutator | `platform/persistence/schema/history/dispositionArchive.ts:75` | `initializeDispositionArchives` | exception/identity-keyed | writes `runtimeArchives` |
| 201 | exported-state-mutator | `platform/persistence/schema/history/dispositionArchive.ts:89` | `readDispositionArchives` | exception/identity-keyed | writes `runtimeArchives` |
| 202 | exported-state-mutator | `platform/persistence/sessionTables.ts:112` | `inheritDatabaseHandle` | exception/identity-keyed | writes `contexts` |
| 203 | exported-state-mutator | `platform/persistence/sqlite/baseline.ts:142` | `serializeSqliteBaseline` | exception/identity-keyed | writes `snapshots` |
| 204 | exported-state-mutator | `platform/persistence/sqliteGenerationFence.ts:8` | `guardSqliteGenerationWrites` | exception/identity-keyed | writes `guarded` |
| 205 | exported-state-mutator | `platform/persistence/writerLease.ts:49` | `acquireWriterLeaseWithStatus` | exception/identity-keyed | writes `activeCounts`, `chains` |
| 206 | exported-state-mutator | `platform/workspace/local/gitVersion.ts:53` | `__setCachedGitCapabilitiesForTesting` | exception/host-probe | writes `cached` |
| 207 | exported-state-mutator | `platform/workspace/local/gitVersion.ts:27` | `detectGitCapabilities` | exception/host-probe | writes `cached` |

## 5. 设计门记录（2026-12-09）

派生只读 subagent（只审功能）在 `07d980e1` 的临时副本里按本设计完整改写（只动测试、账本与 guard-manifest，14 个文件），跑了 tsgo、eslint、prettier、depcheck、
`architecture:report --gates`（与基线逐字相同，只差 SHA 行）；`tests/architecture/` 150 个文件 1,530 例、读普查或账本的其余 21 个文件 172 例、改动与相关守卫、
rfc631 / 634 / 635 的池纯度与 `test-suite-policy` 全过。结论：草案有 4 处阻断，按其替换文本定稿后通过：

- **阻断 1**：待迁条目没有可指的开放后继——新立 RFC-294 S20（模块级服务状态归实例），`rfc546` 加封闭的 `OPEN_SUCCESSORS`。
- **阻断 2**：与 S14 已关闭的退出门（“`pending` 为空”）冲突，`rfc652` 对整份账本断言 `pending` 为空——S14 补注、`rfc652` 收窄到本文件与本族。
- **阻断 3**：草案的写判据认不出 F29 自己的例子（循环变量上的 `.reset()`），放宽为“任何方法调用”又多报——改用 D1 的判据。
- **阻断 4**：由放宽后的账本派生 `rfc629` 清单会让 3 个池纯度用例红——D4 的 `POOL_SAFE_SINGLETON_FILES`，有效集合与 HEAD 相同（CI 分批不变）。
- **应修 / 小项**：普查在 `tests/architecture/architectureReport.ts`（`scripts/architecture-report.ts` 只是命令行壳）；实测数代替启发式；§1 与计划列全随改的锁；AC 补
  “`--gates` 输出不变、`rfc629` 有效集合不变”；§3 记维护成本；重排后的账本按文件排序。

- M1 new module-level Map written by an exported function of any name：1 个用例红（判据在真实语料上的结果就是两份清单之和）
- M2 ledgered platform reset hook renamed \_\_reset… -> clear…ForTests：2 个用例红（判据在真实语料上的结果就是两份清单之和；每个钩子都在登记的注册表里或是账本里的例外；mcp / websocket 没有钩子；不写状态的接缝逐个列名）
- M3 only write is a method call on a for-of loop variable (.close())：1 个用例红（判据在真实语料上的结果就是两份清单之和）
- M4 exported instance mutated from another file：1 个用例红（判据在真实语料上的结果就是两份清单之和）
- M5 new platform reset hook (clear…) on ledgered state：2 个用例红（判据在真实语料上的结果就是两份清单之和；每个钩子都在登记的注册表里或是账本里的例外；mcp / websocket 没有钩子；不写状态的接缝逐个列名）
- M6 new platform …ForTests hook with no module state (unnamed seam)：1 个用例红（每个钩子都在登记的注册表里或是账本里的例外；mcp / websocket 没有钩子；不写状态的接缝逐个列名）
- M7 ledger: a platform reset hook moved from exceptions to pending：2 个用例红（每条有种类、类别或一族与理由，待迁点名开放后继；两份只减不增；每个钩子都在登记的注册表里或是账本里的例外；mcp / websocket 没有钩子；不写状态的接缝逐个列名）
- M8 census: lifecycle verbs (.reset/.close/...) no longer count as writes：3 个用例红（判据在真实语料上的结果就是两份清单之和；有状态的实例：后端类与工厂的改写成员算写，只读成员与外部的无状态类不算；经循环变量、迭代回调、别名、取出的元素、条件别名与参数的写（RFC-668 之前 resetBroadcastersForTests 的形状））
- M9 census: rebinding a local alias counts as a write：1 个用例红（顶层 let 的写只认它自己：同名的局部与参数被重绑不算，按名字写它的导出函数才算）
- M10 census: cross-file writes dropped：2 个用例红（判据在真实语料上的结果就是两份清单之和；被别的文件写或按值取用的导出实例（含 bootstrap 的写）记为导出可变实例）
- M11 census: name filter on exported mutators restored：9 个用例红（判据在真实语料上的结果就是两份清单之和；RFC-673：待迁的 removeWhen 必须以恰好一个开放后继开头，开放后继都被点名；判据认出伪造源码里的三条（RFC-673：导出函数不论名字）；清单外的新单例、过期的条目、重复与缺字段都报出来；导出函数不论名字；const 容器经方法、赋值、delete、自增与 Object.assign 的写；有状态的实例：后端类与工厂的改写成员算写，只读成员与外部的无状态类不算；经循环变量、迭代回调、别名、取出的元素、条件别名与参数的写（RFC-668 之前 resetBroadcastersForTests 的形状）；顶层 let 的写只认它自己：同名的局部与参数被重绑不算，按名字写它的导出函数才算；清单外、记为待迁、在 websocket 里、没列名的接缝与过期的列名都报出来；注册表与例外不报）
- M12 census: read-only .get counted as a write：3 个用例红（判据在真实语料上的结果就是两份清单之和；只读访问、局部状态、同名遮蔽、重绑局部别名、模块求值期的初始化、环境声明与全局别名都不算写；被别的文件写或按值取用的导出实例（含 bootstrap 的写）记为导出可变实例）
- M13 platform/websocket exports a reset hook：1 个用例红（每个钩子都在登记的注册表里或是账本里的例外；mcp / websocket 没有钩子；不写状态的接缝逐个列名）
- M14 registry carve-out list grows：2 个用例红（判据在真实语料上的结果就是两份清单之和；登记的注册表只有路由与操作目录两份（旧路径留给旧修订的报告））
- M15 census: writes through a helper parameter dropped：2 个用例红（判据在真实语料上的结果就是两份清单之和；经循环变量、迭代回调、别名、取出的元素、条件别名与参数的写（RFC-668 之前 resetBroadcastersForTests 的形状））
- M16 census: scope resolution off (a shadowing local counts as module state)：5 个用例红（判据在真实语料上的结果就是两份清单之和；只读访问、局部状态、同名遮蔽、重绑局部别名、模块求值期的初始化、环境声明与全局别名都不算写；有状态的实例：后端类与工厂的改写成员算写，只读成员与外部的无状态类不算；经循环变量、迭代回调、别名、取出的元素、条件别名与参数的写（RFC-668 之前 resetBroadcastersForTests 的形状）；顶层 let 的写只认它自己：同名的局部与参数被重绑不算，按名字写它的导出函数才算）
- M17 rfc629: a pool-safe file dropped from the exclusion list：3 个用例红（RFC-673 pool-safe files are ledgered with mutable state and carry a reason；every file in SQLITE_INMEMORY_BATCH_POOL_FILES exists, belongs to core, is pairwise disjoint from other batch pools, and is transitively pure；SQLITE_APP_BATCH_POOL_FILES exists, belongs to core, is pairwise disjoint across all 4 batch pools, and is transitively pure）

## 6. 集中验证（2026-12-09）

- 候选 = 设计门的模拟补丁原样套用在 `61e11ed7`（代码与 `07d980e1` 相同），另刷新 guard-manifest 行数，并按实现门补四处（§7）。
- 静态：tsgo 0 错；改动文件 eslint `--max-warnings 0`、prettier 通过；`bun run depcheck` 4,957 个模块、0 条违规；`architecture:report --gates` 通过。
- 后端全量（SQLite，`--isolate`，四块加两个重文件，每块独立 home 与临时目录——不再往真实 `~/.agent-workflow` 写）：3,330 个用例文件、28,067 例通过、0 失败。
- 实现门四处修正之后复跑 `tests/architecture/` 全部与其余读普查或账本的用例：166 个文件 1,653 例通过、0 失败。

## 7. 实现门（2026-12-09）

派生只读 subagent（只审功能），结论：通过，无阻断；应修 1 条、小项 4 条，均已处理。

- **应修 1**：普查按文件名后缀跳过进程入口（`/(?:main|server|embed)\.ts$/`），`platform/mcp/server.ts` 与 `platform/websocket/server.ts`——正是 S18 退出门的目录——
  也被跳过（变异：往 `platform/websocket/server.ts` 放一个被导出函数写的模块级 Map，`rfc546` 与 `rfc673` 都绿）。已改：只认 `src/main.ts`、`src/server.ts`、
  `src/embed.ts`；实测条目数不变（235），该变异现在报 `unlisted singleton`。
- **小项**：D1 的盲区“工厂返回的不是对象字面量，实测为 0”不对——两个 Worker 入口文件的处理器工厂返回 `Object.freeze({ … })`，已订正为“实测 2 处，每 Worker 状态，不计”，
  并补列三种实测为 0 的盲区；接缝检查只看直接写（经同文件私有函数写模块状态的钩子列作接缝时全绿），已加规则“列名的接缝所在文件不得有任何模块状态”并加负对照；
  `rfc629` 的池安全清单没有钉住（加一个文件，有效集合静默从 24 降到 23），已把有效集合按 24 个文件逐字钉死；`rfc546` 只在待迁非空时才检查“开放后继都被点名”，
  已改为无条件（S20 迁完后残留的后继名会红）。
- 其余结论：抽查附录 A 的 81 行并把 217 处运行期 / 跨文件写点逐个导出核对，无误报；以类型检查器另写的召回预言找到普查认出的 93 / 99 个实例与 111 / 117 个改写函数，
  其余为只有普查覆盖的形状；只读用法不计；203 个例外与 32 个待迁的分类、上限与 `OPEN_SUCCESSORS` 无误；`rfc629` 的有效集合两棵树都是 24 个文件，
  池纯度用例与共享应用池抽样全过；`--gates` 输出只差 SHA 行；普查首调 1.0～1.6 s。
