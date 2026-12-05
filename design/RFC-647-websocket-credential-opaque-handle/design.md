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
   - 其余只为类型造凭据的用例改用助手。实际改动点：助手 3 处；rfc152-ws-channel-registry、rfc312-presence-channel 两处、rfc312-impl-gate-fixes、
     rfc349-websocket-admission、rfc349-websocket-provider 两处（`:228` 藏在 `as unknown as ServerWebSocket` 的整体强转里，类型检查看不见，
     设计门查出）、rfc370-websocket-authentication-adapter（只比身份，改用 `mintOpaqueIdentity`）；
   - 助手对没签发过的句柄直接抛错，不按空对象处理：否则漏改的用例会静默走 `undefined\0undefined` 的键而照样通过（设计门应修 2）。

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
- 其余读这几处的用例与锁逐条核过、都不用改，列在 §8。

## 3. 行为对拍

新用例对两个签发方逐项对拍（与改动前的强转读法同一结果）：

- local：无令牌、PAT / 会话令牌、daemon 令牌三种升级的键与到期；重新解析的结局；查不到句柄时的键与到期；
- crewstation：放行与被拒两种的键与重新解析；查不到句柄时返回 `null` 与 `crewstation\0`；
- 句柄是冻结的空对象，按身份查（两次签发同样数据得两个不同句柄、各自查得到）。

## 4. 测试策略

新增 `tests/rfc647-websocket-credential-opaque-handle-boundary.test.ts`（适配器用例跑在 `describeEachProvider` 的双引擎夹具上，SQLite 与
PostgreSQL 都跑；用 `createInMemoryDb()` 会让 rfc359-w5-t19f 的只 SQLite 调用计数上升，设计门应修 1）：§3 的对拍；`WebSocketCredential` 的声明是
`OpaqueIdentity<'websocket-credential'>`（语法树）；WebSocket 层（`ws/` 全部文件）不读凭据字段（语法树判定，带负对照）。登记进
`architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**：按 RFC-605 的规则收口。
- **余项**：两处事务句柄（RFC-648）；S14 的 `ws/` 迁移与其余 3 条待迁单例。

## 6. RFC-294 演进

- **本步承担**：public 面偏差 3 → 2。
- **留下**：见 §5。

## 7. 设计门记录

派生只读 subagent（只审功能）在临时副本里按本设计完整改写（含用例、账本与新用例），跑了 tsgo、471 个用例文件（3,829 例）与架构报告，
并在同一进程里对拍新旧两个适配器的全部路径。

- **应修 1**：新用例用 `createInMemoryDb()` 会让 `rfc359-w5-t19f-test-engine-hardcoding` 红。采纳：改用双引擎夹具（§4）。
- **应修 2**：§0 第 5 条的用例清单漏了 `rfc349-websocket-provider.test.ts:228`（藏在整体强转里，类型检查看不见）。采纳：补上，并让助手对
  没签发过的句柄抛错。
- **小项**：
  - RFC-646 用例的余项清单、preflight 与 `counts.json` 的说明改指 RFC-648；
  - guard-manifest 的普查字段；
  - 新用例避开 `no-control-regex`；
  - `ws/server.ts` 与 `ws/registry.ts` 两处过期注释；rfc370 的替代适配夹具改用 `mintOpaqueIdentity`。
- **核实为正确的**：
  - 新旧适配器逐路径结局相同：local 的无令牌、空令牌、会话、PAT、daemon，旧开关与首管理员状态四种组合，键、到期（`undefined` 与 `null`
    区分）、重新解析、吊销后为空；crewstation 的放行、缺失 / 无效、停用；查不到句柄与原来强转空对象同一结局；
  - 生产代码不以凭据为 Map 键、不序列化、不记日志、不做结构比较；重新校验的合并按 `revalidationKey` 字符串；
  - 工厂闭包里的 WeakMap 不算可变单例，与 RFC-605 的先例一致；
  - 架构报告只有 `public-surface-deviations` 3 → 2。

## 8. 实现门与集中验证记录

- **集中验证**：tsgo、eslint、oxlint、prettier 无告警；工作树架构报告只有 `public-surface-deviations` 3 → 2；选出的 582 个后端用例文件
  （WebSocket / 认证 / 实时一族与 `tests/architecture/` 整目录）4,930 例全过；实现门的修改落地后，读这些文件的 207 个用例文件（`tests/architecture/` 整目录、读 `ws/registry.ts` /
  准入文件 / guard-manifest / commons-debt 的用例与改过的守卫）复验 2,515 例全过。`ws/registry.ts` 的注释保持一行，行数与改前相同，
  `architecture/commons-debt.json` 里钉的行号不动。
- **核过、不用改的读者与锁**：`auth-session.test.ts:302-303`、`rfc152-ws-task-channel.test.ts:209-218`、
  `rfc212-revalidation-infrastructure.test.ts:138-150`、`rfc305-architecture-lock.test.ts:307`、`rfc347-identity-access-runtime.test.ts:305-311`、
  `rfc349-websocket-provider.test.ts:55`、`rfc312-t0-upgrade-dedup`（准入函数未改）。
- **实现门**（派生只读 subagent，只审功能）无阻断，2 应修与小项采纳：
  - 新用例 ③ 的判据原来只认裸名字，而类型带品牌后能编译的读法正是强转、非空断言、`in` 与 `JSON.stringify`。判据改为剥掉这些外壳再认，
    补上五种写法的负对照，并钉住 `ws/` 里确实携带凭据（至少 3 处），字段改名不会让扫描落空；
  - 本节补齐 §2 引用的清单；
  - 小项：补一组未完成首管理员设置的块（daemon 令牌 403、键仍是 daemon；查不到句柄走原来的 daemon 分支——实测仍给出 daemon 身份，与
    原来强转空对象相同，不是实现门预期的空）；两次签发各自查得到；四处过期注释。
- **实现门核实为正确的**：各路径与 HEAD 同一结局；生产代码只经签发方读凭据（重新校验、帧路径到期、打开时重新解析）；没有按形状造凭据、
  或把桩句柄交给真实签发方的用例。
