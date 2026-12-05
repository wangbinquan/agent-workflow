# RFC-643 技术设计：令牌读面脱敏按归属拆出 legacy `auth/tokenRedaction.ts`

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `159f65f44`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **不整体搬进 identity-access**：
   - 三个出口在 resource-catalog 的入站绑定里，而 resource-catalog 不许以值取 identity-access（DAG 只给四个 context 开值边，
     RFC-640 设计门 B1）；
   - 规则里写着 MCP 记录、插件 spec、工作流定义、任务快照、节点事件的形状，这些是 resource-catalog 与 task-execution 的数据，
     放进 identity-access 等于让它知道别人的记录形状。
2. **不放 platform**：platform 只放领域中性机制（RFC-294 design §3.4），而这些函数按业务记录的形状遮蔽。
3. **两个以上 context 共用的规则进 `@agent-workflow/shared` 的新文件 `tokenReadRedaction.ts`**：
   - 内容：
     - 遮蔽标记 `REDACTED = '***'`；
     - MCP 记录遮蔽 `redactMcpRecord`：identity-access 的令牌调用审计与 resource-catalog 的 MCP 出口都用它；
     - 通道轴 `shouldRedactFor(source)`；
     - 工作流定义读镜头 `WorkflowReadLens` / `workflowReadLensFor(principal)`；
     - 原文件私有的 `redactDefinitionShaped`，改名 `redactWorkflowDefinitionFor` 转出：resource-catalog 与 task-execution 都用它；
   - 来源类型在 shared 里写成 `ReadChannelSource = 'session' | 'pat' | 'daemon'`，镜头构造按结构收 `{ source, permissions }`，
     不取任何 actor 类型；
   - 理由：
     - shared 早有同族的 `privilegedNodeLensFor`、`redactPrivilegedNodes`、`maskWorkflowScriptEnv`、`redactGitUrl`；
     - PAT 的授权矩阵与用途规则（`resolveTokenPermissions`、`READ_POINTS`）也在 shared；
     - MCP 的记录 schema 在 shared。
4. **出口序列化归数据的 owner，放各自 domain**：
   - resource-catalog `domain/tokenReadRedaction.ts`：`serializeMcpFor`、`serializePluginFor`、`serializeWorkflowFor`、
     `serializeWorkflowReceiptFor`；
   - task-execution `domain/tokenReadRedaction.ts`：`serializeTaskFor`、`redactEventPayload`、`redactStdout`；
   - 都是纯函数，只取 shared 与 platform 的 `redactSensitiveString`；
   - 绑定以相对路径取本模块 domain，“绑定只取本模块”的锁照常成立。不放 inbound：那批锁不认 inbound 内的相对 import（RFC-642 同理）。
5. **一份数据一处规则**：节点事件同时走 REST（任务路由）与 WebSocket 重放（bootstrap 交给 WS 层）。两边取 task-execution 的
   同一个 `redactEventPayload`：bootstrap 经 task-execution 模块根转出取，与 RFC-641 转出挂载函数同形。
6. **`mcp/server.ts`**：`redactErrorText` 就是 `redactSensitiveString`，改为直接调用 platform 的函数（legacy 取 platform，不算 R1）。
7. **identity-access 收回临时 public**：
   - `public/types.ts` 撤回 RFC-639 为本文件转出的 `REDACTED`、`redactMcpRecord`、`redactRepoUrl`（RFC-639 design §5 已约定随本文件迁走收回）；
   - `domain/tokenSnapshotRedaction.ts` 只留 `redactRepoUrl`（只有审计用）；
   - `application/tokenCallAudit.ts` 从 shared 取 `redactMcpRecord`。
8. **名字不改**：除 `redactDefinitionShaped` 转出时改名外，函数与类型名照旧，读者只改 import 路径。
   `redactErrorText`、`redactStdout` 两个包装：前者删除（读者改调 `redactSensitiveString`），后者随 task-execution 保留（stdout 路由的语义名）。

## 1. 去向

| 旧内容                                                                                         | 新位置                                                                          |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `REDACTED`、`redactMcpRecord`                                                                  | shared `tokenReadRedaction.ts`（identity-access domain 里的这两个删除）         |
| `shouldRedactFor`、`WorkflowReadLens`、`workflowReadLensFor`、`redactDefinitionShaped`         | shared `tokenReadRedaction.ts`（后者改名 `redactWorkflowDefinitionFor` 并转出） |
| `serializeMcpFor`、`serializePluginFor`、`serializeWorkflowFor`、`serializeWorkflowReceiptFor` | resource-catalog `domain/tokenReadRedaction.ts`                                 |
| `serializeTaskFor`、`redactEventPayload`、`redactStdout`                                       | task-execution `domain/tokenReadRedaction.ts`；模块根转出 `redactEventPayload`  |
| `redactErrorText`                                                                              | 删除，`mcp/server.ts` 直接调 `redactSensitiveString`                            |
| `redactRepoUrl` 的转出                                                                         | 撤回（identity-access domain 原样保留）                                         |

文件头 RFC-247 D9 的说明（为什么一处、REST 与 WebSocket、什么不遮）随规则进 shared 的新文件；各 owner 文件头说明“规则在 shared，
本文件只把它套到本模块的记录形状上”。每个函数的长注释随函数走。

## 2. 读者与改法

- **生产侧**：
  - resource-catalog 的 `workflowRoutes`、`pluginRoutes`、`mcpRoutes`；
  - task-execution 的 `taskRoutes`；
  - bootstrap 的 `daemonApplication.ts`；
  - `mcp/server.ts`；
  - identity-access 的 `tokenCallAudit.ts`、`public/types.ts`、`domain/tokenSnapshotRedaction.ts`。
- **用例**：
  - 只改 import：`rfc247-token-redaction`、`rfc270-privileged-node-read-lens`、`rfc270-privileged-node-rehydrate`、
    `rfc305-script-grant-http`、`helpers/realtimeRuntime.ts`；
  - 锁：
    - rfc639 ①（`auth/` 不在）与 ③（三个值撤回）；
    - rfc305 的 identity-access 读者清单少两行；
    - rfc440 读本文件的那条；
    - `architectureReport.ts` 的归属表；
    - RFC-624 规则清单（36 条）；
  - 实现时再按名字与路径 grep 补全，逐条列入 §8。
- **注释**：shared 的 `privilegedNodeRedaction.ts`、`intentSecretSlots.ts`，前台 `ScriptEdit.tsx`、`CodeHostCallEdit.tsx`，
  platform 的 `deleteConfirm.ts`，e2e 的 `rfc319` 说明，改指新位置。

## 3. 行为对拍

- 函数体逐字搬，只改取用的来源；`redactDefinitionShaped` 的改名只是名字。
- `redactErrorText(text)` 原本就是 `return redactSensitiveString(text)`，调用处换成同一函数。
- 新用例对每个出口，用 PAT、会话、守护进程三种来源与“有 / 无创作权”两种权限，对拍原实现（用例里保留一份逐字的旧实现作对照）。

## 4. 测试策略

新增 `tests/rfc643-token-read-redaction-boundary.test.ts`：

1. **旧路径**：`auth/` 不在；RFC-624 共用扫描登记 `RFC643_RULE`（旧路径 `auth/tokenRedaction`，旧前缀 `auth/`）。
2. **落位**：
   - 每个出口函数恰好在 §1 写的文件里声明一次；
   - shared 的新文件经包入口转出；
   - identity-access 的 `public/types` 不再转出三个值，生产代码里没有第二处声明 `REDACTED` 或 `redactMcpRecord`。
3. **单一规则**：
   - 任务路由与 bootstrap 交给 WebSocket 的事件脱敏是同一个函数对象（经 task-execution 模块根）；
   - 生产代码里只有 task-execution 的 domain 声明 `redactEventPayload`。
4. **行为对拍**：每个出口对三种来源、两种权限的结果，与用例内保存的旧实现逐一相等；未遮的输入原样返回同一引用（短路不变）。
5. **负对照**：落位与单一规则的判据认得出伪造的第二处声明。登记进 `architecture/guard-manifest.json`，带语料下限。

既有用例与账本见 §2；`counts.json` 收紧。

## 5. 偏离与余项

- **偏离**：RFC-294 plan S14 第 1 项写 `auth/` 归 identity-access。本步把令牌读面脱敏按数据归属拆开：
  - 共用规则进 shared；
  - 出口序列化进 resource-catalog 与 task-execution 的 domain；
  - identity-access 只留审计用的 `redactRepoUrl`。
    理由见 §0 第 1、2 条。
- **余项**：
  - `ws/`、`mcp/` 迁移时，`mcp/server.ts` 的错误文本脱敏随之归位；
  - 入站绑定改走 `CommandContext` / `QueryContext`（W9-C）后，镜头改由操作上下文给出。

## 6. RFC-294 演进

- **本步承担**：
  - `auth/` 清空；
  - 令牌读面的每条规则有唯一的 owner；
  - identity-access 的 public 收回三个临时值。
- **留下**：`ws/`（5 个文件）、`mcp/`（6 个文件）。
