# RFC-643 令牌读面脱敏按归属拆出 legacy `auth/tokenRedaction.ts`（RFC-294 S14 第六步）

- **状态**：In Progress（2026-12-05：实现与用例已写完，设计门与实现门已过，待 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14；接
  [RFC-642](../RFC-642-legacy-actor-retirement/proposal.md)（S14 第五步）。

## 1. 背景

`auth/tokenRedaction.ts`（264 行）是 `auth/` 下最后一个文件，RFC-247 D9 定下“令牌能看见什么”的读面脱敏：

- **规则**：
  - 通道轴 `shouldRedactFor(source)`：PAT 遮，会话与守护进程不遮；
  - 工作流定义的读镜头 `WorkflowReadLens` / `workflowReadLensFor`：通道轴叠加特权节点的创作权轴（RFC-270）；
  - MCP 记录的密钥遮蔽 `redactMcpRecord`、遮蔽标记 `REDACTED`。这两个与 `redactRepoUrl` 自 RFC-639 起住在 identity-access 的 domain，
    经 public 转给本文件；
  - 其余文本类脱敏都走 platform 的 `redactSensitiveString`。
- **出口**（各自的读者）：
  - resource-catalog 的三个入站绑定：MCP、插件、工作流（含保存回执）；
  - task-execution 的任务绑定：任务快照、节点事件、stdout；
  - bootstrap 交给 WebSocket 重放的节点事件脱敏；
  - `mcp/server.ts` 的错误文本。

文件头说明它为什么是一处：REST 与 WebSocket 两个通道都能被令牌触达，同一份数据的规则只能有一处。

## 2. 目标

- **G1**：`auth/tokenRedaction.ts` 删除，`auth/` 目录不复存在。
- **G2 按归属落位**：
  - 两个以上 context 共用的规则进 `@agent-workflow/shared`：遮蔽标记、MCP 记录遮蔽、通道轴、工作流定义读镜头与按镜头遮蔽定义。
    shared 里早有同族的特权节点镜头与遮蔽函数；
  - 各出口的序列化归数据的 owner：
    - resource-catalog 的 domain 负责 MCP、插件、工作流记录与保存回执；
    - task-execution 的 domain 负责任务快照、节点事件与 stdout；
    - WebSocket 重放与任务路由取 task-execution 的同一个事件脱敏函数；
  - `mcp/server.ts` 直接用 platform 的字符串脱敏。
- **G3 收回 identity-access 的临时 public**：RFC-639 为本文件在 `public/types` 转出的三个值撤回；令牌调用审计从 shared 取 MCP 记录遮蔽，
  `redactRepoUrl` 留在 identity-access 的 domain。
- **G4**：行为逐字不变——每个出口对 PAT、会话、守护进程三种来源给出与原来相同的结果。

## 3. 非目标

- 脱敏规则本身的任何增减（字段、通道、权限点都不变）。
- `ws/`、`mcp/` 的迁移（S14 其后几步）。
- 任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`auth/` 不在；`src` / `tests` / `scripts` 里没有说明符再解析到旧文件（登记进 RFC-624 的共用扫描，旧前缀 `auth/`）。
- **AC-2**：
  - 不新增 context 之间的值边；
  - `platform/` 不取任何模块；
  - identity-access 的 public 少三个值，不新增名字；
  - 绑定只取本模块的既有锁判据不放宽；rfc448 对 `mcpRoutes.ts` 的判据与 RFC-581 ② 对同一文件的判据对齐（收本模块 domain）。
- **AC-3**：
  - `legacy-horizontal-files` 12 → 11；
  - 其余各门不升，没有 R1、R2 边；
  - `counts.json` 收紧。
- **AC-4**：既有脱敏用例（RFC-247、RFC-270、RFC-305 等）改 import 照常通过（RFC-247 另把读旧文件的两处改读新家）；新增 RFC-643
  边界用例并登记。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因、如实记录。
