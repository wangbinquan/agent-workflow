# RFC-647 技术设计：WebSocket 凭据改为不透明句柄

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `c3e099c05`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **类型**：`modules/identity-access/public/participants.ts` 的 `export type WebSocketCredential = object` 改为
   `OpaqueIdentity<'websocket-credential'>`（`platform/contracts/opaqueIdentity.ts`，RFC-605 的指定合同类型）。runtime-management 的
   `RealtimeCredential` 是它的别名，随之变化。
2. **local 签发方**（`modules/identity-access/infrastructure/local/webSocketAuthentication.ts`）：
   - 工厂闭包里持 `WeakMap<WebSocketCredential, WsCredentialWithExpiry>`；`resolveUpgrade` 的三个出口都改为铸句柄、挂上原来那份数据
     （无令牌时 `{ kind: 'daemon' }`，其余是 `resolveActorWithWsCredential` 给的那份）；
   - `reresolve` / `revalidationKey` / `expiresAt` 按句柄查数据；查不到时按空对象处理，与原来强转一个没有这些字段的对象完全相同
     （键 `undefined\0undefined`、到期 `undefined`、重新解析走原来的分支）；
   - `localCredentialAdmission.ts` 不改：`rfc312-t0-upgrade-dedup` 读它返回的凭据字段，rfc639 的锁也钉着它的入参（RFC-646 设计门）。
3. **crewstation 签发方**（`modules/identity-access/infrastructure/crewstation/crewStationAuthentication.ts`）：同样持一张 WeakMap，
   放行与被拒两种都铸句柄；查不到时与原来强转一个空对象相同：`reresolve` 返回 `null`，键 `crewstation\0`。
4. **WebSocket 层**（`ws/server.ts:267`）：`let credential: RealtimeCredential = {}` 只是占位（解析抛错时 `actor` 为空、请求以 401 结束），
   改为 `RealtimeCredential | null = null`，空判断并入既有的 `actor === null || authority === null` 一句；不加 `.kind ===`
   （`rfc152-ws-task-channel` 的棘轮），`deps.realtime.credentials.resolveUpgrade({` 原文不变（`auth-session.test.ts:302`）。
5. **用例**：
   - `tests/helpers/realtimeRuntime.ts` 的桩改为自己持 WeakMap，转出 `stubRealtimeCredential(data)` 供用例铸桩凭据；
   - 把按形状造的凭据交给真实 local 签发方的用例（`rfc212-revalidation-behavior.test.ts:139-141`、
     `rfc312-impl-gate-fixes.test.ts:269-271`）改为经签发方的 `resolveUpgrade` 取凭据；
   - 其余只为类型造凭据的用例改用助手（RFC-646 设计门列出的 8 个文件、17 处）。

## 1. 改动

| 文件                                                                              | 改动               |
| --------------------------------------------------------------------------------- | ------------------ |
| `modules/identity-access/public/participants.ts`                                  | 句柄类型           |
| `modules/identity-access/infrastructure/local/webSocketAuthentication.ts`         | WeakMap 签发与查找 |
| `modules/identity-access/infrastructure/crewstation/crewStationAuthentication.ts` | 同上               |
| `ws/server.ts`                                                                    | 占位改为可空       |
| 用例与助手（约 9 个文件）                                                         | 见 §0 第 5 条      |

## 2. 读者与锁

- preflight 的 `PUBLIC_SURFACE_DEBT` 去掉 `WebSocketCredential` 一条，留销账说明；`counts.json`：`public-surface-deviations` 3 → 2；
- `rfc646-public-surface-deviations-closed-boundary.test.ts` 的余项清单改为两条；
- 其余按名字与路径 grep，实现时逐条列入 §8。

## 3. 行为对拍

新用例对两个签发方逐项对拍（与改动前的强转读法同一结果）：

- local：无令牌、PAT / 会话令牌、daemon 令牌三种升级的键与到期；重新解析的结局；查不到句柄时的键与到期；
- crewstation：放行与被拒两种的键与重新解析；查不到句柄时返回 `null` 与 `crewstation\0`；
- 句柄是冻结的空对象，按身份查（两次签发同样数据得两个不同句柄、各自查得到）。

## 4. 测试策略

新增 `tests/rfc647-websocket-credential-opaque-handle-boundary.test.ts`：§3 的对拍；`WebSocketCredential` 的声明是
`OpaqueIdentity<'websocket-credential'>`（语法树）；WebSocket 层（`ws/` 全部文件）不读凭据字段（语法树判定，带负对照）。登记进
`architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**：按 RFC-605 的规则收口。
- **余项**：两处事务句柄（RFC-648）；S14 的 `ws/` 迁移与其余 3 条待迁单例。

## 6. RFC-294 演进

- **本步承担**：public 面偏差 3 → 2。
- **留下**：见 §5。
