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
   - **为什么各模块声明自己的端口**：resource-catalog 与 collaboration 只是宣告“ACL 变了”“成员变了”，把它接到 WebSocket 重新校验是装配的事；
     按 RFC-294 §3.1 的 consumer 自有 required 端口写法，两个模块因此不再为这件事 import `ws/`。
6. **范围**：每个 daemon 应用一个实例，应用的全部适配器共用。生产进程同一时刻只有一个应用在接连接（换 provider 时先关掉全部已接入的连接，
   `ws/server.ts:126-134`），与原来的进程级集合同一范围；同一进程里的多个应用（只在用例里出现）从此互不相扰。
7. **账本**：
   - `architecture/module-singleton-exceptions.json` 的 `pending` 去掉 `websocket-registry` 一族 6 条；`rfc546-module-singleton-exceptions.test.ts`
     的 `MAX_PENDING` 9 → 3、`FAMILIES` 去掉该族；
   - RFC-629 的共享池清单（`tests/architecture/rfc629-ci-optimization-invariants.test.ts:684`、`:4038-4041`、`:4088-4089`）与
     `tests/helpers/sharedPoolReset.ts` 去掉已撤除的函数。
8. **用例**：
   - 手造 `WsConnectionData` 的夹具补 `lifecycle`（用一个 `createWebSocketConnections()` 实例，或记录调用的桩）；
   - 驱动全局函数的用例改为每例建一个实例（因此不需要重置）；
   - 以 `registerRevalidationTrigger` 装间谍的用例改为向被测装配注入间谍端口；走整机的用例（`rfc380-owned-resource-acl`）经
     `runtime.webSocket.connections.epoch()` 观察撤销次数；
   - 调触发函数的用例助手（`helpers/auth/*`、`helpers/userIdentities.ts`、`helpers/integrationTriggerResourceBinding.ts`）改为收端口参数，
     或在不起 WebSocket 的场景去掉调用（原来没有登记实现时本就不触发）；
   - 钉原文的用例（`rfc212-revalidation-infrastructure` 的 `:69-96`、`:143`、`:293`、`:326-337`，`rfc305-architecture-lock`）按新写法改写，
     保留意图：升级前记下代数、打开时比对，跟踪在订阅之前。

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
- ② `ws/` 以外的生产文件对 `ws/revalidationHook`、`ws/connections` 只以类型取；resource-catalog 与 collaboration 不取 `ws/revalidationHook`；
- ③ 行为：两个实例互不相扰；每次撤销代数加一；过期经生命周期槽以 4401 `auth-expired` 关闭；重扫失败时冻结连接一律关闭；
- ④ 负对照：② 的判据认得出伪造的值级 import。

登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**。
- **余项**：`ws/` 迁入 platform（RFC-650）；广播器的模块级实例（不在单例计数里）；S14 第 8 项的其余 3 条待迁单例。

## 6. RFC-294 演进

- **本步承担**：待迁单例 9 → 3；写点不再经全局钩子，resource-catalog 与 collaboration 以自有端口宣告变更。
- **留下**：见 §5。
