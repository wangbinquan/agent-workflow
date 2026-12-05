# RFC-642 退役 legacy `auth/actor.ts`（RFC-294 S14 第五步）

- **状态**：Done（2026-12-05，`9e1891434`）。exact SHA 的主 CI run 47500277353 全绿（30 成功、3 跳过）。用户 2026-12-04「你继续长稳推进RFC294，
  中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读
  subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14；接
  [RFC-641](../RFC-641-resource-acl-endpoints-into-resource-catalog/proposal.md)（S14 第四步）。

## 1. 背景

`auth/actor.ts`（103 行）是仓里被取用最多的 legacy 文件：生产侧 181 个文件、用例 329 个。它有三样东西：

- **类型** `Actor` / `ActorUser` / `ActorSource`：
  - 153 个生产文件以类型取它，按层是 application 72、inbound 51、infrastructure 31、composition 11、bootstrap 6、domain 2、
    `ws/` 2、`mcp/` 2，以及 `cli/` 1；
  - 形状与 identity-access public 的 `AuthenticatedAuthoritySnapshot` 逐字段相同，只差 `readonly`。
- **取用函数** `actorOf` / `tryActorOf`：从 Hono 上下文取认证中间件放进去的主体。56 个文件、373 处调用，绝大多数是各模块的入站绑定。
- **铸造函数** `buildActor`（按角色与 PAT 授权矩阵算出权限点）与 `restoreActorSnapshot`：
  - 生产侧只有 memory 的 `infrastructure/memoryCatalogOperations.ts` 用 `buildActor`，它自己读 identity-access 的表再铸一个 actor，
    属于 S17 的跨 context 表访问旧债；
  - 用例大量用 `buildActor` 造夹具；`restoreActorSnapshot` 全仓零调用。

RFC-294 对它的去向说得很清楚：

- identity-access 的“明确不跨界”里有 **full Actor**；
- `platform/contracts` 不放 Actor；
- RFC-400 已把模块 public 合同里的 legacy `Actor` / `ActorSource` 换成 identity-access 的 `AuthenticatedAuthoritySnapshot`。

DAG 上：

- 所有 context 都可以**以类型**取 identity-access 的 public 类型 / 参与者；
- 以**值**取它只有四个 context 可以（RFC-640 设计门 B1）。

## 2. 目标

- **G1 类型**：退役 legacy 的 `Actor` / `ActorUser` / `ActorSource` 声明。
  - 每个使用方 context 在自己的 `application/ports/actor.ts` 声明一次 `Actor = AuthenticatedAuthoritySnapshot`（identity-access
    public，以类型取），本 context 其余文件从这里取；
  - identity-access 用原名；bootstrap 与 legacy 目录直接以类型取 public（四个 bundle 经 providerCore）。
- **G2 取用**：`actorOf` / `tryActorOf` 退役。
  - `platform/http/requestPrincipal.ts` 的取用函数改为泛型：`requestPrincipalOf<P>(c)`（不在则 401）、`tryRequestPrincipalOf<P>(c)`；
  - 入站绑定写成 `requestPrincipalOf<Actor>(c)`；读法与旧函数相同：同一个键、同样的强转。
- **G3 铸造**：
  - `buildActor` / `restoreActorSnapshot` 不再在生产代码里共享；
  - memory 那一处的组合抽成本模块 application 的纯函数，infrastructure 只做重读；表访问旧债留给 S17；
  - 用例改用用例助手造夹具；`restoreActorSnapshot` 删除。
- **G4**：`auth/actor.ts` 删除；行为逐字不变：权限点集合、PAT 用途、401 / 403 的结局都不变。

## 3. 非目标

- `auth/tokenRedaction.ts`：S14 下一步（它的去向牵涉 identity-access 的三个脱敏值，单独设计）。
- memory 的表访问旧债（S17）与入站绑定改走 `CommandContext` / `QueryContext`（W9-C）。
- 任何权限判定或安全加固的改动（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`auth/actor.ts` 不在；`src` / `tests` / `scripts` 里没有说明符再解析到它（登记进 RFC-624 的共用扫描）。
- **AC-2**：
  - 不新增 context 之间的值边；
  - `platform/` 不取任何模块；
  - identity-access 的 public 不新增类型名；
  - 绑定只取本模块、bundle 只经 providerCore 取 identity-access 的既有锁，判据不放宽。
- **AC-3**：
  - `legacy-horizontal-files` 13 → 12；
  - 其余各门不升，没有 R1、R2 边；
  - `counts.json` 收紧。
- **AC-4**：既有用例全部照常通过（只改 import、类型名与取用函数的写法）；新增 RFC-642 边界用例并登记。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因、如实记录。
