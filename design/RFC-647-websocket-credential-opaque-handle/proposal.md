# RFC-647 WebSocket 凭据改为不透明句柄（RFC-294 S14 第十步）

- **状态**：In Progress（2026-12-05：实现与用例已写完，设计门与实现门已过，待 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14 第 6 项；接
  [RFC-646](../RFC-646-public-surface-deviations-closed/proposal.md)（S14 第九步，它的设计门把本条拆了出来）。

## 1. 背景

identity-access 的 `WebSocketCredential` 是 `object`，public 面偏差余下三条之一。它是“签发方发出、使用方只携带并交还”的句柄：

- WebSocket 认证参与者的 `resolveUpgrade` 签发；
- WebSocket 层按连接保存；
- 交还给同一个参与者的 `reresolve`、`revalidationKey`、`expiresAt`。

两个签发方（local、crewstation）把自己的数据直接写在这个对象里，交还时再按形状强转读回。RFC-605 为这种句柄定了 platform 的指定合同类型
`OpaqueIdentity<Tag>`：签发方铸一个句柄、以句柄的身份键自己的状态，使用方只携带。

## 2. 目标

- **G1**：`WebSocketCredential = OpaqueIdentity<'websocket-credential'>`，public 面偏差 3 → 2。
- **G2**：两个签发方在各自的工厂闭包里持 `WeakMap<WebSocketCredential, 本适配的凭据数据>`，签发时铸句柄、挂数据；交还时按句柄查，
  不再强转。
- **G3**：行为逐字不变：升级、重新解析与合并、重新校验的键、到期、daemon 凭据、被拒凭据的结局都不变；查不到句柄时的结局与原来
  对“形状不认识的对象”的结局相同（design §0）。

## 3. 非目标

- 余下两条事务句柄（RFC-648）；
- 凭据判定的任何改动；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`public-surface-deviations` 为 2；preflight 的 `PUBLIC_SURFACE_DEBT` 去掉这一条；RFC-646 用例的余项清单随之更新。
- **AC-2**：WebSocket 层不读凭据字段（只携带、只交还给签发方）；不新增 context 之间的值边；各 public 不新增名字。
- **AC-3**：既有 WebSocket 与认证用例照常通过（按形状造凭据的改为经签发方取，或用用例助手铸）；新增 RFC-647 边界用例并登记。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因、如实记录。
