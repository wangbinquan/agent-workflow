# RFC-639 identity-access 的认证一族归位（RFC-294 S14 第二步）

- **状态**：Draft（2026-12-04）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14（认证 / 凭据 / 能力一族归位）；
  接 [RFC-638](../RFC-638-source-control-credential-family/proposal.md)（S14 第一步）。

## 1. 背景

legacy 目录 `auth/` 有 20 个文件（3,450 行），design §2 定的去向是 identity-access。其中 18 个只被以下几处使用：
- 入口根：bootstrap、`cli/`、`server.ts`；
- identity-access 自己；
- 五个认证路由；
- 两个仍留在 legacy 的读者：`mcp/server.ts` 取审计类型，`auth/tokenRedaction.ts` 取快照脱敏。

这五个路由是 `routes/auth.ts`、`routes/users.ts`、`routes/oidc.ts`、`routes/oidc-auth.ts`、`routes/oidcResponse.ts`，合计 1,470 行。

另外两个文件，`auth/actor.ts` 与 `auth/tokenRedaction.ts`，被几乎所有模块的入站绑定按值取用。它们的去向与 HTTP 路由机制
（`routes/registry.ts` 等）一起由 S14 的下一步处理。

## 2. 目标

- **G1**：`auth/` 除 `actor.ts`、`tokenRedaction.ts` 外的 18 个文件按内容分层迁入 identity-access，旧位置不留转出：
  - 纯规则进 domain：PAT 授权矩阵校验、快照脱敏、OIDC 账户开通判定；
  - 用例进 application：认证运行时、令牌调用审计、维护作业、OIDC provider 管理；
  - 端口实现进 infrastructure：持久化、口令哈希、OIDC 协议适配（发现、端点、令牌、身份获取、登录流状态）；
  - 装配进 composition。
- **G2**：五个认证路由迁入 identity-access 的 `inbound/http`。它们读配置不再取 system-operations 的 public 类型，改为路由依赖里声明的窄端口，
  bootstrap 交入 system-operations 的实现（结构上满足）。
- **G3**：OIDC provider 管理服务拆开：
  - 增删改查留在 application；
  - 连通性探测（发现文档与 JWKS 抓取）进 infrastructure，经端口注入。
- **G4**：public 收口：
  - identity-access 的 `public/operations.ts` 撤回 OIDC provider 仓储的类型与实现类（RFC-552 入账的旧债）；
  - 两个留在 legacy 的读者经 public 取用：`mcp/server.ts` 取 `TokenCallAuditParticipant`、`TokenCallRecord`，
    `auth/tokenRedaction.ts` 取 `REDACTED`、`redactMcpRecord`、`redactRepoUrl`。
- **G5**：行为逐字不变：
  - REST 路径、权限、错误码、响应与 Cookie 不变；
  - 会话、PAT 与口令语义不变；
  - OIDC 登录、关联、开通与探测的分支矩阵不变；
  - 审计记录与维护作业不变；
  - 日志服务名不变。

## 3. 非目标

- `auth/actor.ts`、`auth/tokenRedaction.ts`、`routes/registry.ts`、`routes/operationRoute.ts`、`routes/operationAuthority.ts`、
  `routes/resourceAcl.ts`：S14 下一步（Actor 与 HTTP 路由机制）。
- `ws/`、`mcp/`：S14 的后续步骤。
- OIDC 回调编排（换码、取身份、开通、建会话）从入站绑定抽成 application 用例：本步原样迁移，列为余项（design §6）。
- 任何认证语义、权限判定或安全加固的改动（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`auth/` 下只剩 `actor.ts` 与 `tokenRedaction.ts`；五个路由文件不在 `routes/`。`src` / `tests` / `scripts` 里没有说明符再解析到
  23 个旧路径（登记进 RFC-624 的共用扫描）。
- **AC-2**：新位置按层：
  - domain 文件不做 IO；
  - application 文件不取 infrastructure / composition；
  - 入站绑定不取 system-operations。
- **AC-3**：identity-access 的 `public/operations.ts` 只剩操作描述与句柄合同，RFC-552 清单里没有它的旧债。
- **AC-4**：架构计数：
  - `legacy-horizontal-files` 40 → 17；
  - `public-surface-deviations` 9 → 8；
  - RFC-395 横向目录表归属账本 11 → 2；
  - 未消费 public 符号、不可达生产文件、跨 context 内部文件对与越 DAG 边不升；
  - `architecture/counts.json` 上限收紧到实测。
- **AC-5**：既有认证、OIDC、PAT、用户管理与令牌审计的用例全部照常通过（只改 import 路径或依赖形状）；新增 RFC-639 边界用例并登记。
- **AC-6**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因、如实记录。
