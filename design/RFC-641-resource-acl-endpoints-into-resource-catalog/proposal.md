# RFC-641 资源 ACL 端点挂载归 resource-catalog（RFC-294 S14 第四步）

- **状态**：Done（2026-12-04，`23ab4852c`）。exact SHA 的主 CI run 47490737553 全绿（30 成功、3 跳过）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14；接
  [RFC-640](../RFC-640-http-operation-machinery-into-platform/proposal.md)（S14 第三步）。

## 1. 背景

legacy `routes/` 只剩 `resourceAcl.ts`（215 行）。它的 `mountAclEndpoints` 按模板为任一 ACL 资源类型挂出 `GET/PUT {base}/:id/acl`：

- 资源自己的策略经回调交入：加载、可见性判定、读取、更新；
- 粗粒度权限点按类型映射；
- 不可见与不存在给同一个 404；
- 内置资源只读。

review-2026-12-04 R14 裁定它归 resource-catalog。调用方有三处：

- bootstrap 的 `daemonModules/resourceCatalog.ts`，用来组装开发配置的 ACL 绑定；
- bootstrap 的 `daemonModules/digitalEmployee.ts`；
- code-capability 的入站绑定 `capabilityTemplateRoutes.ts`。它直接调用挂载函数；搬进 resource-catalog 后，这一处就成了取别的模块内部的入站
  依赖。

## 2. 目标

- **G1**：`routes/resourceAcl.ts` 迁入 resource-catalog 的 `inbound/http/resourceAclRoutes.ts`，函数体逐字不变，旧位置不留转出；
  模块根 `composition.ts` 照本模块已有的做法转出 `mountAclEndpoints`。
- **G2**：code-capability 不再取 legacy 目录里的挂载函数，改为注入：
  - 路由依赖收一个按调用形状声明的挂载函数端口，bootstrap 交入 resource-catalog 的 `mountAclEndpoints`；
  - 路由里那一处调用逐字不变，四个回调仍经原来的依赖交入，登记顺序不变。
- **G3**：`routes/` 清空。仍按目录读路由文件的用例、守卫与助手要在没有这个目录时照常工作（git 不跟踪空目录），而且不能放宽判据。
- **G4**：行为逐字不变：ACL 端点的路径、权限点、PAT 禁入、404 码、校验错误、内置只读、协调器与更新后钩子都不变。

## 3. 非目标

- `auth/actor.ts`、`auth/tokenRedaction.ts`：S14 下一步。本步迁过去的文件仍从 `@/auth/actor` 取 `Actor` 与 `actorOf`。
- `ws/`、`mcp/`：其后。
- ACL 判定或安全加固的任何改动（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`routes/` 下没有源文件；`src` / `tests` / `scripts` 里没有说明符再解析到 `routes/resourceAcl`（登记进 RFC-624 的共用扫描）。
- **AC-2**：
  - code-capability 不取 resource-catalog 的内部，也不取 legacy 目录里的 ACL 挂载；
  - 能力模版的 ACL 端点仍由同一份挂载函数生成，回调与改动前同一组。
- **AC-3**：架构计数：
  - `legacy-horizontal-files` 14 → 13；
  - 其余各门不升，没有 R1、R2 边；
  - `architecture/counts.json` 收紧到实测。
- **AC-4**：
  - 既有 ACL、内置只读、能力模版与开发配置 ACL 的用例全部照常通过：它们只改 import 路径、依赖形状或读源码的路径；
    按调用原文认 ACL 挂载的两道守卫判据不变；
  - 按目录读 `routes/` 的用例在目录不存在时照常判定，语料下限不降；
  - 新增 RFC-641 边界用例并登记。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因、如实记录。
