# RFC-649 技术设计：WebSocket 连接登记与重新校验改为组合根实例

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `0a178e7d6`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **连接实例**（`ws/connections.ts`）：

   ```ts
   export interface WebSocketConnections extends WsConnectionLifecycle {
     track(ws: ServerWebSocket<WsConnectionData>): void
     untrack(ws: ServerWebSocket<WsConnectionData>): void
     close(ws: ServerWebSocket<WsConnectionData>, code: number, reason: string): void
     live(): ServerWebSocket<WsConnectionData>[]
     count(): number
     epoch(): number
     revalidateAll(
       reason: RevocationReason,
       now?: number,
       target?: RevalidationTarget,
     ): Promise<RevalidateStats>
     readonly revalidation: WebSocketRevalidation
   }
   export function createWebSocketConnections(input?: {
     readonly log?: Logger
   }): WebSocketConnections
   ```

   - 连接集与撤销代数进闭包；`track` / `untrack`（仍释放 presence）/ `close`（关闭顺序逐字不变）/ `revalidateAll`（`:148-249` 的重扫逐字搬入）；
   - `revalidation` 的三个方法就是原来 `:292-328` 登记的那段（先加代数、同步冻结目标连接、跑重扫、失败时关掉仍冻结的连接再抛出）。三者的错误
     出口与原三个触发函数相同：`revoked` 吞掉，`revokedAndWait` 抛给等待方，`authorityChanged` 交给 `onFailure`；
   - `expireCredential(ws)` 即原来加载时登记的过期处理：`close(ws, 4401, 'auth-expired')`；
   - 撤除 `currentRevalidationEpoch`、`trackConnection`、`untrackConnection`、`liveConnections`、`liveConnectionCount`、`resetConnectionsForTest`、
     `closeConnection`、`revalidateAllConnections` 与两处加载时登记；关闭码常量与 `RevalidateStats` 保留。

2. **撤销端口**（`ws/revalidationHook.ts`）：保留 `RevocationReason`、`RevalidationTarget`，新增

   ```ts
   export interface WebSocketRevalidation {
     revoked(reason: RevocationReason): void
     revokedAndWait(reason: RevocationReason): Promise<void>
     authorityChanged(userId: string, revision: number, onFailure?: (error: unknown) => void): void
   }
   ```

   撤除 `impl`、`registerRevalidationTrigger` 与三个触发函数。文件名不改（RFC-650 整体迁移时一并定名）。

3. **registry 的生命周期槽**（`ws/registry.ts`）：撤除 `onExpiredCredential` 与 setter（`:1088-1100`）；声明

   ```ts
   export interface WsConnectionLifecycle {
     expireCredential(ws: ServerWebSocket<WsConnectionData>): void
   }
   ```

   `WsConnectionData` 增加 `readonly lifecycle: WsConnectionLifecycle`；帧路径（`:1126-1130`）与授权围栏（`:1237`、`:1241`）改调
   `ws.data.lifecycle.expireCredential(ws)`。registry 仍不 import connections（单二进制构建对模块环敏感）。

4. **server.ts**：`WebSocketAdapterDeps` 增加 `readonly connections: WebSocketConnections`；`:130`、`:159`、`:395`、`:404` 改 `deps.connections.close`，
   `:163` 改 `track`，`:424` 改 `untrack`，`:261`、`:390` 改 `deps.connections.epoch()`，`:217-225` 改 `deps.connections.revalidation.authorityChanged`；
   组装 `WsConnectionData` 时填 `lifecycle: deps.connections`。适配器对象转出 `connections`（只读），供整机用例观察。
5. **写点**：
   - **bootstrap**：`daemonApplication.ts` 在 `composeDaemonProviderCore`（`:399`）之前建实例；`onCredentialRevoked`（`:408`）与
     `authorityRevisionChanged`（`:409-413`）改调实例的端口；`:1005` 的 `buildWebSocketAdapter` 交入实例；需要的 daemon 模块从入参拿端口。
     `daemonModules/scheduledTasks.ts:29` 改调入参的端口。
   - **resource-catalog**：在 `application/ports/resourceAclChangeNotice.ts` 声明 `ResourceAclChangeNotice { aclChanged(): void }`；
     `composition/resourceAcl.ts` 的四处（`:218`、`:265`、`:326`、`:343`）改调入参的通知端口——它作为必填字段进
     `ProviderResourceAclOperationCompositionDependencies`、`ResourceAclOperationCompositionDependencies`、`composeForeignResourceAclFor`
     与 `composeOwnedResourceAclEndpoints` 的入参、自由函数 `updateResourceAcl` 的写入选项；六个操作装配（agent / mcp / plugin / workflow /
     workgroup / skill）及其调用方逐层传入。bootstrap 绑定为“撤销原因 `resource-acl-changed`”。
   - **collaboration**：在 `application/ports/taskMembershipRealtime.ts` 声明 `TaskMembershipRealtimeRevalidation { membersChanged(): Promise<void> }`；
     `infrastructure/taskCollab.ts:359` 改为等待入参的端口；`composeTaskMembershipOperations`（`composition.ts:98`）增加该入参。bootstrap
     绑定为“等待撤销原因 `task-members-changed`”。
     - 任务成员操作原来在 `bootstrap/crossContextClosure.ts:61` 构造，而这个闭包也给维护进程用（`maintenanceWorkerGraph.ts:271`），维护进程从不
       改成员。改为由唯一的使用方 `bootstrap/daemonModules/taskExecution.ts`（`:463`）用应用的端口构造，闭包不再带它（设计门应修 3 的较简方案）：
       闭包的参数不变，维护进程不需要一个空端口，用例助手 `o2Closure` 自己构造一份（安静端口）。
   - **为什么各模块声明自己的端口**：resource-catalog 与 collaboration 只是宣告“ACL 变了”“成员变了”，把它接到 WebSocket 重新校验是装配的事；
     按 RFC-294 §3.1 的 consumer 自有 required 端口写法，两个模块因此不再为这件事 import `ws/`。
6. **范围**：每个 daemon 应用一个实例，应用的全部适配器共用。换 provider 时候选应用与源应用并存一段时间（`daemonProviderSession.ts:239-257`，
   源在 `:271` 关闭），但源暂停时先关掉它接入的全部连接（`daemonProviderRuntimeSession.ts:256` → `ws/server.ts:126-134`），迟到的关闭回调路由到
   新会话、`untrack` 查不到、presence 已释放（`daemonProviderRuntimeRouter.ts:180-182`）。所以与原来的进程级集合结局相同；同一进程里的多个应用
   从此互不相扰。
7. **账本**：
   - `architecture/module-singleton-exceptions.json` 的 `pending` 去掉 `websocket-registry` 一族 6 条；`rfc546-module-singleton-exceptions.test.ts`
     的 `MAX_PENDING` 9 → 3、`FAMILIES` 去掉该族；
   - RFC-629 的共享池清单（`tests/architecture/rfc629-ci-optimization-invariants.test.ts:4039-4041` 的三个 `ws/` 条目、`:4088-4089` 的两个被禁符号；
     `:684`、`:4038` 是 `ws/broadcaster.ts`，保留；`ws/` 的待迁条目经 `:681` 的展开自动离开单例文件表）与 `tests/helpers/sharedPoolReset.ts`
     去掉已撤除的函数；
   - `rfc546` 的负对照用的是 `websocket-registry` 族名，族撤除后改用仍在的族。
8. **用例**（设计门按 tsgo 与运行结果补全：改 62 个用例文件，另新增 2 个）：
   - 手造 `WsConnectionData` 的夹具补 `lifecycle`；驱动全局函数的用例改为每例建一个实例（因此不需要重置）；
   - 以 `registerRevalidationTrigger` 装间谍的用例（rfc326、task-collab-launch、rfc345、rfc359-w4-d14-d15）改为向被测装配注入记录端口；
   - 整机用例 `rfc380-owned-resource-acl`：夹具 `providerHttpApplication` 转出应用的 `webSocket`，用例往 `webSocket.connections` 里登记一个假连接，
     断言它收到 `resource-acl.changed` 帧——只有这个原因会发这一帧，单看代数分不出原因（设计门应修 2）；
   - `helpers/providerWebSocketScope.ts` 用应用自己的 `webSocket.connections`，经 HTTP 发起的撤销才到得了它的连接；
   - 调触发函数的用例助手（`helpers/auth/*`、`helpers/userIdentities.ts`、`helpers/integrationTriggerResourceBinding.ts`）去掉调用：受影响的用例都
     显式跑重扫，行为不变；
   - 调 `updateTaskMembers`（32 处）、自由函数 `updateResourceAcl`（22 处）与各目录 / ACL 装配的用例补端口（安静端口或记录端口，
     `tests/helpers/webSocketRevalidation.ts`）；
   - 钉原文的用例：`rfc345-resource-catalog-contracts.test.ts:2160`；`rfc212-revalidation-behavior.test.ts` 的写面清单（`:443-520`）改为认注入端口
     的调用与 bootstrap 的三处绑定；`rfc212-revalidation-infrastructure` 的 `:69-96`、`:326-337` 按新写法改写，保留意图（升级前记下代数、
     打开时比对，跟踪在订阅之前）；
   - `bootstrap/daemonModules/digitalEmployee.ts` 的选项类型由 `Parameters<typeof updateResourceAcl>[5]` 改为只含 `updatedAt` 的形状；
   - `ws/server.ts` 的准入控制器由模块级函数（`:89-93` 声明）按适配器构造（`:211` 调用），该函数改为收实例参数。

## 1. 改动

| 范围                                                                            | 改动               |
| ------------------------------------------------------------------------------- | ------------------ |
| `ws/connections.ts`、`ws/revalidationHook.ts`、`ws/registry.ts`、`ws/server.ts` | §0 第 1～4 条      |
| `bootstrap/daemonApplication.ts` 与相关 daemon 模块                             | 建实例、交端口     |
| resource-catalog 的端口、`composition/resourceAcl.ts`、六个操作装配及其调用方   | ACL 变更通知       |
| collaboration 的端口、`infrastructure/taskCollab.ts`、`composition.ts`          | 成员变更后等待重扫 |
| 账本、用例与助手                                                                | §0 第 7、8 条      |

## 2. 读者与锁

- 架构报告的可变单例清单去掉 `ws/` 的 6 条；`legacy-horizontal-files` 不变（文件仍在 `ws/`，RFC-650 迁移）；
- 其余由集中验证逐条核对，列入实现门记录。

## 3. 行为对拍

既有用例覆盖：`rfc212-revalidation-behavior` 与 `-infrastructure`（撤销后关闭 / 刷新、赛跑检测、帧路径过期、失败时一律关闭）、
`rfc305` 一族（权限修订重扫与围栏）、`rfc312`（presence 重同步）、`rfc324` / `rfc345` / `rfc380`（ACL 变更通知）、`rfc326` 与
`task-collab-launch`（成员变更后等待）、`rfc349`（适配器准入与换 provider）。新守卫补两个实例互不相扰、代数逐次加一、过期经生命周期槽关闭。

## 4. 测试策略

新增 `tests/rfc649-websocket-connections-instance-boundary.test.ts`：

- ① `ws/` 没有顶层 `let` 与写模块状态的导出函数（与架构报告的单例判据同一口径），`pending` 里没有 `ws/` 条目；
- ② `ws/` 以外的生产文件对 `ws/revalidationHook` 只以类型取；`ws/connections` 的值只由唯一组合根 `bootstrap/daemonApplication.ts` 取
  `createWebSocketConnections`，且全仓只构造一次；resource-catalog 与 collaboration 不取 `ws/revalidationHook` / `ws/connections`；
- ① 中“撤除的名字不再出现”只扫 `ws/` 的导出与对 `ws/` 的 import（工厂内部同名的局部名、`platform/background/maintenanceWorkerRuntime.ts`
  自己的 `closeConnection` 不算）；
- ③ 行为：两个实例互不相扰；每次撤销代数加一；过期经生命周期槽以 4401 `auth-expired` 关闭；重扫失败时冻结连接一律关闭；
- ④ 负对照：② 的判据认得出伪造的值级 import。

登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**。
- **余项**：`ws/` 迁入 platform（RFC-650）；广播器的模块级实例（不在单例计数里）；S14 第 8 项的其余 3 条待迁单例。

## 6. RFC-294 演进

- **本步承担**：待迁单例 9 → 3；写点不再经全局钩子，resource-catalog 与 collaboration 以自有端口宣告变更。
- **留下**：见 §5。

## 7. 设计门记录

派生只读 subagent（只审功能）在临时副本里按本设计完整改写（88 个文件），跑了 tsgo 与 457 个选出的用例文件（SQLite），对比前后两份架构报告。
设计可行、行为不变，无阻断。

- **应修 1**：守卫 ② 与 §0 第 5 条矛盾（组合根必须以值取 `createWebSocketConnections`）。采纳：只放行这一处，并钉死全仓只构造一次（§4）。
- **应修 2**：rfc380 的方案不成立（`runtime.webSocket` 不存在），且只看代数分不出原因。采纳：夹具转出 `webSocket`，用假连接断言
  `resource-acl.changed` 帧（§0 第 8 条）。把绑定改成别的原因，rfc380 五例与 rfc212 写面清单全红。
- **应修 3**：collaboration 经闭包的路径未写明。采纳较简方案：由唯一使用方构造，闭包不再带它（§0 第 5 条）。
- **应修 4、5**：漏掉的站点与实际改动面。采纳，逐条列入 §0 第 7、8 条。
- **小项**：§0 第 6 条“多应用只在用例里”不准确（已改写）；RFC-629 行号；钉原文用例的清单收窄；① 的撤除名字扫描限定范围；
  `aclChanged()` 不得抛出写进端口注释。
- **核实为正确的**：顺序“代数加一 → 同步冻结 → 重扫 → 失败时关冻结连接”不变；三个端口方法的错误出口与原触发函数相同；帧路径过期与围栏失败
  经生命周期槽以 4401 `auth-expired` 关闭；presence 释放、换 provider 的 1012 关闭、RFC-244 顺序、升级赛跑代数均有用例覆盖；维护进程本来就
  没加载 `ws/connections`、CLI 本来就传空回调；架构报告各门计数不变，可变单例 37 → 31，两条取 `ws/revalidationHook` 的值边消失。

## 8. 实现门与集中验证记录

- **集中验证**：
  - tsgo、eslint、oxlint、prettier 无告警；工作树架构报告各门计数不变（可变单例 37 → 31，待迁 9 → 3）；
  - 选出的 813 个后端用例文件 7,521 例过、1 例红：`rfc167-dynamic-workflow-engine` 的 approve 一例在四路并行负载下超过它自设的 5 秒结算期限
    （节点重试拉起不存在的运行时 8 次，无负载时约 2.5 秒）。新旧代码各单跑三次结局与耗时一致，本改动不碰这条路径，判为该用例既有的时序余量，
    未改（STATE.md 记给 owner）。
- **实现门**（派生只读 subagent，只审功能）无阻断：
  - 应修：成员变更到达应用连接的中间一跳没人测——把 `daemonModules/taskExecution.ts` 交入的端口换成空端口，全部用例照样绿；资源目录模块交给
    各装配的 ACL 通知同样没人观察。采纳：守卫 ② 加一例，钉死资源目录模块只绑定一次输入的通知、此后只交这一个（实测 9 处，下限 9），任务成员
    操作的第四个实参是输入的端口；④ 加对应负对照（另造的通知、换掉的成员端口）。
  - 小项：守卫 ③ 补授权围栏读不到账户 / 账户不再有效时经生命周期槽以 4401 `auth-expired` 关闭的用例；守卫 ① 补 `ws/` 文件在语料里的见证；
    `rfc212-revalidation-behavior` 的头注释与“用户写点必须触发”扫描的标记改为端口方法（两个被扫目录早已不在，注释写明由 identity-access 的
    身份事件与 RFC-305 的用例承担）；e2e `rfc319-workgroup-launch-and-config.spec.ts` 的一段注释；删去未用的 `recordingRevalidation`；
    §0 第 8 条的文件数与准入控制器的表述。
  - guard-manifest 里 rfc629 一条的 `lines` 由 551 改为 4764：刷新行数的脚本顺带校正了这条早已漂移的值（该字段不受校验），与本 RFC 的改动无关。
- **实现门核实为正确的**：连接工厂的关闭顺序与重扫逐字不变，撤销端口的三种错误出口与原触发函数相同；server.ts 的代数记取与比对、跟踪与撤出、
  换 provider 的 1012 关闭、按账户的权限修订重扫；全部写点的原因不变且都到同一个实例；只有 daemonApplication 构造实例，维护进程没有写点，
  CLI 仍传空回调；换 provider 时一应用一实例与原进程级集合结局相同；任务成员操作移出闭包完整；改写的用例保留原意（rfc380 按原因的断言把通知
  绑成别的原因即全红）；守卫在真实语料上不空转。
