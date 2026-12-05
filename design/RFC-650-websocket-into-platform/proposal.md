# RFC-650 WebSocket 协议机制迁入 platform，频道表归 runtime-management（RFC-294 S14 第十四步）

- **状态**：In Progress（2026-12-05：实现与用例已写完，设计门与实现门已过，待 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14 第 3 项的后一半（前一半是
  [RFC-649](../RFC-649-websocket-connections-instance/proposal.md)）。

## 1. 背景

legacy 横向目录只剩 `ws/` 的 5 个文件（`legacy-horizontal-files` 为 5）。它们混着两类东西：

- 协议机制：类型化广播器、连接登记与重新校验、频道登记的通用机器（解析、升级门、带门订阅、打开、带重同步的发送、擦除分派）、升级适配器；
- 频道策略：`ws/registry.ts` 的 `WS_CHANNELS`（13 个频道的可见性判定、权限字面量、任务事件回放、presence 的安装 / 快照 / 重同步、与
  resource-catalog 重复的受众规则），以及嵌在“通用”代码里的几处策略：`resource-acl:bypass` 字面量、授权围栏的判定、
  `TOKEN_ALLOWED_WS_CHANNELS`。

S14 第 3 项要求“连接、登记与广播的协议机制归 platform，凭据过期与重新校验的判定经 identity-access 的端口”。platform 不得取 `@/modules/*`，
RFC-294 design.md 第 118 行也不许 platform 带资源 / 任务 / 协作策略。频道授权的 owner 是 runtime-management（RFC-349：`RealtimeChannelAccess`）。

## 2. 目标

- **G1**：协议机制迁入 `platform/websocket/`，以 platform 自有合同定型（主体 `P extends WebSocketPrincipal`、不透明的权柄 `A`、凭据
  `OpaqueIdentity<'websocket-credential'>`、凭据 / 账户围栏 / 租约端口），不取任何模块；`ws/` 目录删除，`legacy-horizontal-files` 5 → 0。
- **G2**：频道表迁入 runtime-management 的 infrastructure（`realtimeWebSocketChannels.ts`），经它的 composition 由 bootstrap 交给适配器；
  频道的令牌准入（`tokenAccess`）与行级旁路权限（`shortCircuitPermission`）成为频道声明的字段，不再是 platform 里的字面量与集合。
- **G3**：授权围栏的判定（账户是否仍有效、权限修订是否当前）迁入 identity-access，platform 只收判定结果；identity-access 与
  runtime-management 撤回因此失去消费者的 public 名字。
- **G4**：行为逐字不变：升级拒绝的顺序与状态码、频道可见性、presence、回放、重新校验、过期与围栏失败的关闭、换 provider 的关闭。

## 3. 非目标

- 频道策略分到各 owner 模块（任务、资源、记忆、意图……）；广播器改为组合根实例（`resetBroadcastersForTests` 仍在，偏离见 design §5）。
- 任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。WebSocket 的路径、帧、关闭码与拒绝体不变。

## 6. 验收标准

- **AC-1**：`src/ws/` 不存在；`legacy-horizontal-files` 为 0；`platform/websocket/` 不取 `@/modules/*`（`platform-to-modules-file-pairs` 仍为 0）。
- **AC-2**：频道表在 runtime-management 的 infrastructure；platform 里没有权限字面量与按频道名的分支；各 public 不新增名字，失去消费者的名字撤回，
  未消费的 public 名字各 context 仍为 0。
- **AC-3**：既有 WebSocket、实时、presence、重新校验与认证用例照常通过；钉旧路径的守卫改钉新路径且不失去覆盖；新增 RFC-650 边界用例并登记；
  RFC-624 迁移规则表新增 `ws/` 前缀一条。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
