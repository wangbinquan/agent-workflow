# RFC-650 技术设计：WebSocket 协议机制迁入 platform，频道表归 runtime-management

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `292bd3740`（RFC-649 之后）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **落点**：`platform/websocket/`，不叫 `platform/ws`——`tests/architecture/architectureReport.ts:2362` 的 `/(?:routes|mcp|ws)\//` 不锚定，会把
   `platform/ws/` 当成旧目录。文件：
   - `broadcaster.ts`：原样迁入（类型化广播器、13 个实例、频道键、受众上下文的数据类型）；
   - `revalidation.ts`：由 `ws/revalidationHook.ts` 改名迁入（RFC-649 后它只剩原因 / 目标类型与 `WebSocketRevalidation` 端口，“Hook”已名不副实）；
   - `connections.ts`、`server.ts`：按主体与权柄泛型化（下条）；
   - `registry.ts`：只留频道词汇（`ws/registry.ts:38-52`、`:108-155`）与通用机器（`:157-161`、`:176-246`、`:253-367`、`:376-395`、`:578-580`、`:1023`、
     `:1031-1248`），绑定到一张交入的频道表；
   - `ports.ts`（新）：platform 自有合同。
2. **platform 合同**（`ports.ts`）：
   - `WebSocketPrincipal extends RequestPrincipal`（`platform/http/requestPrincipal.ts:20-27`）加可选的 `authorityRevision`；机器只读
     `user.id`、`source`、`purpose`、`permissions`、`authorityRevision`。整套机器对 `P extends WebSocketPrincipal` 与不透明的权柄 `A` 泛型，同
     RFC-644 的 `McpPrincipal`（`platform/mcp/tools.ts:66`）；
   - 凭据：`WebSocketCredential = OpaqueIdentity<'websocket-credential'>`（与 identity-access 的 `WebSocketCredential` 同一类型，RFC-647）；
   - `WebSocketCredentials<P, A>`：`resolveUpgrade` / `reresolve` / `revalidationKey` / `expiresAt`，与 identity-access
     `public/participants.ts:149-166` 的参与者同形（原参与者结构上满足）；
   - `WebSocketAccountFence<P>`：`verdict(principal) → 'current' | 'closed' | { readonly stale: number }`，同步；判定本身迁入 identity-access；
   - `WebSocketLease`：`{ release(): void }`，连接数据上的通用租约槽，替代写死的 presence 字段（commons-manifest TP-14 所说的泄漏）；
   - 生命周期槽增加 `requestAuthorityRevalidation(userId, revision)`，替代 `IdentityAccessWsBinding`（其 `directAuthority` 从未被读）。
3. **频道声明的两个新字段**：
   - `tokenAccess`：该频道是否接受 PAT 令牌打开，替代 `ws/server.ts:503-518` 的 `TOKEN_ALLOWED_WS_CHANNELS`（RFC-640 的先例：令牌闸门留在
     platform，由路由元数据驱动，`platform/http/routeRegistry.ts:279-297`）；
   - `shortCircuitPermission?: Permission`：持有该权限即跳过逐帧门，替代 `:442-444`、`:1130` 的 `resource-acl:bypass` 字面量。
4. **频道表归 runtime-management 的 infrastructure**：`modules/runtime-management/infrastructure/realtimeWebSocketChannels.ts` 收 `ws/registry.ts`
   的策略部分（`:406-572` 的辅助判定、`:582-1007` 的 `WS_CHANNELS`、`:1013-1020` 的 `observationFrameVisible`）与各频道的 `tokenAccess`，写成
   以适配器唯一的频道访问对象为参数的工厂；`composition.ts` 转出工厂（不进 public）。presence 的端口在 `application/ports/realtimePresence.ts`
   （以类型取 identity-access 的 `PresenceConnectionTracker`、`PresenceQuery`）。
   - **为什么不放 application**：`'@/platform/websocket/'` 加入 R2 前缀后（同 RFC-644 对 `platform/mcp/` 的处理，`tests/architecture/census.ts:157-164`），
     application 取广播器即 R2 违例；RFC-294 design.md 第 112 行也不许 application 取 WS 广播器。infrastructure 可取 platform 机制（第 114 行）。
   - **为什么不放 platform 或 bootstrap**：platform 不许带业务策略（第 118 行），bootstrap 不许业务分支（第 119 行）；bootstrap 只负责把表交给适配器。
   - 新增的跨 context 依赖只有 identity-access 的 public 参与者类型（权柄类型边，`rfc294Target.ts:157`、`:183-189`），该对已存在。
5. **授权围栏的判定迁入 identity-access**：`application` 新增判定函数（账户状态与权限修订 → 三种结果），经 `IdentityAccessRuntime`
   （`composition.ts:81-102`）交 bootstrap，bootstrap 包成 `WebSocketAccountFence` 交适配器。原来读失败（抛错）按“关闭”处理，结局不变
   （4401 `auth-expired`）。identity-access 的 public 撤回 `UserAccessFenceReader`、`AuthorityFenceRecord`（`public/participants.ts:278-281`），
   runtime-management 的 public 撤回 `RealtimeIdentityAccess`（`:62-68`）——架构报告实测只有 `ws/` 读它们。
6. **连接数据带频道声明**：`erasedSpecOf` 今天读模块级的表（`ws/registry.ts:1060-1062`），而连接实例在 provider core 之前构造
   （`bootstrap/daemonApplication.ts:399`）；改为升级时把擦除后的频道声明存进连接数据，重扫与重同步从连接数据取。presence 的释放改为通用租约的释放。
7. **bootstrap**：`daemonApplication.ts` 经 runtime-management 的 composition 建频道表，连同凭据参与者、账户围栏、presence 端口与连接实例交给
   `buildWebSocketAdapter`；交给 bootstrap 其余部分的适配器句柄是非泛型的（`ReturnType<typeof buildWebSocketAdapter>` 在
   `daemonApplication.ts:255`、`daemonSession.ts:46` 会退成约束类型）。其余 bootstrap 文件只改路径。
8. **守卫与账本**（钉旧路径的一律改钉新路径，不许静默失去覆盖）：
   - `tests/architecture/architectureReport.ts`：删 `:343-347` 的 owner 行；`transport-to-db`（`:3021`）加 `platform/websocket`；
   - `tests/architecture/census.ts` 的 R2 前缀加 `@/platform/websocket/`；`tests/architecture/rfc294Gates.ts:662`（domain 不取 WS）改新路径；
   - `.dependency-cruiser.cjs:115` 的 `no-transport-to-db` 与其探针；
   - RFC-624 迁移规则表新增 `RFC650_RULE`（旧前缀 `ws/`，37 → 38 条）；
   - `architecture/counts.json`：`legacy-horizontal-files` 上限 5 → 0；`architecture/commons-manifest.json:617-630` 与 `commons-debt.json` 的锚点；
   - 用例：rfc649 的 ① ②、rfc461（否则只会空转通过）、rfc152 的棘轮、`rfc305-architecture-lock:490-492`、rfc212 的原文钉、rfc647 的 `ws/` 扫描、
     各处只改路径的 import；`design/RFC-370-crewstation-hosted-deployment/evidence.md:13` 的相对链接（lychee 离线检查）。

## 1. 改动

| 范围                                                                           | 改动             |
| ------------------------------------------------------------------------------ | ---------------- |
| `ws/` 五个文件 → `platform/websocket/` 五个文件 + `ports.ts`                   | §0 第 1～3、6 条 |
| `modules/runtime-management/`：频道表、presence 端口、composition、public 撤回 | §0 第 4 条       |
| `modules/identity-access/`：围栏判定、`IdentityAccessRuntime`、public 撤回     | §0 第 5 条       |
| `bootstrap/`（6 个文件）、约 20 个发布方模块文件（只改路径）                   | §0 第 7 条       |
| 守卫、账本、用例（约 170 个文件）                                              | §0 第 8 条       |

## 2. 读者与锁

由设计门按模拟结果逐条列出；集中验证与实现门补全，列入实现门记录。

## 3. 行为对拍

- 升级拒绝的顺序与状态码：404 → 401 → 令牌只许 MCP → 令牌不许该频道 → 频道门；
- 账户围栏的三种结果与读失败：当前 → 发送；关闭 / 读失败 → 4401 `auth-expired`；修订过期 → 冻结并请求按账户重扫；
- 频道的令牌准入、行级旁路、逐帧门、回放、presence 的安装 / 快照 / 重同步、换 provider 的 1012 关闭——既有用例覆盖；新守卫补 `tokenAccess`
  的穷尽性（每个频道都声明）与 platform 不取模块。

## 4. 测试策略

新增 `tests/rfc650-websocket-into-platform-boundary.test.ts`：① `src/ws/` 不存在、`platform/websocket/` 不取 `@/modules/*`、没有权限字面量与按
频道名的分支；② 频道表在 runtime-management 的 infrastructure，每个频道都声明 `tokenAccess`；③ 账户围栏三种结果与读失败的关闭（经真实
identity-access 判定）；④ 负对照。登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **偏离**：广播器原样迁入，`resetBroadcastersForTests` 仍是 platform 里的模块级重置钩子（RFC-294 design.md 第 128 行不许组合根以外的重置钩子；
  单例普查看不见它，因 `.reset()` 调在循环变量上）。改为组合根构造的广播器要改 24 个发布方、109 个调重置的用例与 51 个直接用实例的用例，
  另立后继。
- **余项**：频道策略分到各 owner 模块；广播器改为组合根实例；S14 第 8 项的最后一条（技能启动复核）。

## 6. RFC-294 演进

- **本步承担**：`legacy-horizontal-files` 5 → 0；WebSocket 协议机制进 platform，频道策略回到频道授权的 owner，围栏判定回到 identity-access。
- **留下**：见 §5。
