# RFC-640 HTTP 操作机制归 platform/http（RFC-294 S14 第三步）

- **状态**：Done（2026-12-04，`5ba25cdec`）。exact SHA 的主 CI run 47484846569 全绿（30 成功、3 跳过）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14；接
  [RFC-639](../RFC-639-identity-access-authentication-family/proposal.md)（S14 第二步）。

## 1. 背景

legacy `routes/` 还剩 4 个文件。其中三个是所有模块的入站绑定共用的 HTTP 操作机制：

- `routes/registry.ts`（590 行）：路由与元数据的登记表、按元数据派生的入口闸门（PAT 禁入、仅限 MCP 的令牌、权限点）、操作记录、覆盖自检；
- `routes/operationRoute.ts`（100 行）：把操作描述符挂成 HTTP 路由；
- `routes/operationAuthority.ts`（39 行）：用 identity-access 的直接授权绑定，把请求上的 actor 换成操作上下文要的授权。

[review-2026-12-04](../RFC-294-backend-layered-target-architecture/review-2026-12-04.md) R14 与 RFC-294 plan S14 第 2 项把三者都归
`platform/http`，并写明认证判定经 identity-access 的 public 合同注入。本 RFC 照此搬前两者；第三个只是对 identity-access 合同的调用，
platform 不得取模块，改为 identity-access 绑定上的方法（design §0 第 4 条、§5）。
第四个文件 `routes/resourceAcl.ts` 不在本步（§3）。

`platform/` 里另有三个文件取 legacy `auth/actor` 的类型：`operations/boundOperationInvoker.ts`、`http/deleteSnapshot.ts`、
`http/deleteConfirm.ts`。登记表搬进 `platform/http` 后也要读请求主体。下一步 `Actor` 要归 identity-access，而 platform 不得取模块，
所以 platform 读的那几项先要有一份中立的合同。

## 2. 目标

- **G1**：新增 `platform/http/requestPrincipal.ts`，声明 platform 的 HTTP 与操作机制要读的请求主体事实（用户 id、来源、权限点集合、
  PAT 用途）、上下文键与取用函数。platform 取请求主体只经它；`platform/` 不再取 `@/auth/`。
- **G2**：`routes/registry.ts`、`routes/operationRoute.ts` 迁入 `platform/http`，旧位置不留转出；闸门、记录与覆盖自检的行为逐字不变。
- **G3**：`routes/operationAuthority.ts` 删除：
  - 只要请求授权的读者直接调用已注入绑定的 `authorityForLegacyProjection`；
  - 要操作授权的读者改调 identity-access 的 `DirectAuthorityBinding` 新增的方法，组合与旧函数相同；
  - 读者仍只以类型取 identity-access。
- **G4**：行为逐字不变：
  - REST 路径、权限、错误码与响应不变；
  - PAT 禁入与仅限 MCP 的令牌两道闸门、路由操作记录与覆盖自检不变；
  - MCP 经同一张处理表调用不变。

## 3. 非目标

- `routes/resourceAcl.ts`、`auth/actor.ts`、`auth/tokenRedaction.ts`：S14 下一步。`resourceAcl` 的回调按 `Actor` 定型，
  code-capability 的入站绑定也在用它，要与 `Actor` 的去向一起设计。
- `ws/`、`mcp/`：S14 后续步骤。
- 闸门的判定改由 identity-access 注入：本步把闸门留在 platform。它只按路由自己的声明比对请求主体的事实，权限点集合仍由 identity-access 的认证中间件算出。
- 任何认证语义、权限判定或安全加固的改动（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`routes/` 下只剩 `resourceAcl.ts`。`src` / `tests` / `scripts` 里没有说明符再解析到三个旧路径（登记进 RFC-624 的共用扫描）。
- **AC-2**：
  - `platform/` 不取 `@/auth/`，也不取任何模块；
  - 登记表只经 `platform/http/requestPrincipal.ts` 认识请求主体；上下文键的字面量只有一处；
  - 不新增 context 之间的值边：授权经绑定上的方法取。
- **AC-3**：架构计数：
  - `legacy-horizontal-files` 17 → 14；
  - 未消费 public 符号、public 类型偏差、不可达生产文件、跨 context 内部文件对、越 DAG 的值边与 offered 边、模块分层与可变单例各门不升，
    没有 R1、R2 边；
  - `architecture/counts.json` 上限收紧到实测。
- **AC-4**：既有路由、闸门、MCP 绑定与登记表的用例全部照常通过（只改 import 路径）；读源码、钉旧路径的锁改指新位置，保留原意；
  新增 RFC-640 边界用例并登记。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因、如实记录。
