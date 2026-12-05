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
   - 绑定以相对路径取本模块 domain，“绑定只取本模块”的锁照常成立。不放 inbound：那批锁不认 inbound 内的相对 import（RFC-642 同理）；
   - 例外一处：rfc448 对 `mcpRoutes.ts` 只认本模块的 public 与 application，比 RFC-581 ② 对同一文件的判据（application / domain /
     public）窄。按 RFC-581 对齐，收本模块 domain（设计门 B1）；
   - domain 取 `@/platform/logging/redact` 是 domain → platform/logging 的第一条边。RFC-294 design §3 的矩阵只列 shared 与本模块 domain，
     但门禁只禁 fs / 进程 / hono / drizzle / db / ws / routes / server（`rfc294Gates.ts:659-664`），domain → platform 的 import 已有约 100 条（约 72 个 domain 文件）。
     这里取的是纯字符串函数，不涉 IO（设计门 N2）。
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
  - 改 import：`rfc247-token-redaction`、`rfc270-privileged-node-read-lens`、`rfc270-privileged-node-rehydrate`、`rfc305-script-grant-http`、
    `helpers/realtimeRuntime.ts`。`rfc270-privileged-node-read-lens` 在 CI 的共享批池里、`rfc270-privileged-node-rehydrate` 在 SQLite 应用批池里
    （`scripts/ci/backend-shared-pool.ts`）；改写后的用例只取 shared、两个 domain 文件、platform 的字符串脱敏与 identity-access 的 domain，
    不取模块根（设计门 S3）；
  - rfc247 另改三处：
    - 读旧文件的 MCP 出口断言改读 resource-catalog 的 domain；
    - “没有零调用的脱敏函数”改为对三个新家逐个核（2 / 4 / 3 个）；
    - 错误文本用例改测 `redactSensitiveString`，并新增 `mcp/server.ts` 错误文本经它离开的接线断言（设计门 S2）；
  - 锁与账本（设计门 S1）：
    - rfc639 ①（`auth/` 不在）与 ③（三个值撤回）及文件头；
    - rfc305 的 identity-access `public/types` 导出清单（少三个）与读者清单（少两行）；
    - rfc440 两条（位置与读视图的依赖面）；
    - rfc443 的 `walk` 容忍 `auth/` 不在；
    - rfc551 正对照改用 `ResolvedAuthoritySubject`；
    - rfc448 对齐 RFC-581 ②；
    - `architectureReport.ts` 的归属表；
    - RFC-624 规则清单（36 条）；
    - `counts.json`；
  - `docs/audit-backlog.md` 里提到旧 `services/tokenRedaction.ts` 的是历史记录，不改。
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
3. **接线**（设计门 N1：按来源边判定，不比函数对象——ESM 转出必然同一）：
   - 三个 resource-catalog 绑定与任务绑定从本模块 domain 取出口函数；
   - task-execution 模块根转出 domain 的 `redactEventPayload`，bootstrap 从模块根取并交给 WebSocket 重放（`redactTaskEventPayload:
redactEventPayload`）；
   - `mcp/server.ts` 的错误文本经 `redactSensitiveString` 离开（设计门 S2）。
4. **行为对拍**：每个出口对三种来源、四种权限组合的结果，与用例内保存的旧实现逐一相等；未遮的输入原样返回同一引用（短路不变）。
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

## 7. 设计门记录

派生只读 subagent（只审功能）在两份临时副本（原样 / 按本设计逐字改写）上跑了 tsgo（backend、shared、frontend）、架构报告、
约 290 个用例文件与 2,451 个 shared 用例，并对旧实现与拆分后的实现做了 253 组对拍。

- **B1（阻断）**：rfc448 对 `mcpRoutes.ts` 只认 public 与 application，与“domain 放出口”冲突。采纳：对齐 RFC-581 ②（§0 第 4 条）。
- **S1**：锁清单不全（rfc247 不止改 import、rfc305 的导出清单、rfc443 的 `walk`、rfc551 的正对照、rfc440 两条）。采纳，列入 §2。
- **S2**：`mcp/server.ts` 的错误文本出口失去唯一的接线锁。采纳：rfc247 与新用例各加一条接线断言。
- **S3**：rfc247、rfc270 在 CI 共享批池里，改写后的 import 不能取模块根。采纳（§2）；新用例按来源边判定接线，也不取模块根。
- **N1～N3**：
  - 接线按来源边判定；
  - 写明 domain → platform/logging 的边；
  - 若干过期文字（`.dependency-cruiser.cjs` 的规则说明、rfc326、rfc639 文件头、rfc624 标题）。
- **核实为正确的**：
  - 层与 DAG 可行，模块根转出不违反组合规则，shared 没有导出清单类的锁；
  - tsgo 三个包 0 错；
  - 架构报告只有 legacy 横向文件 12 → 11；
  - 253 组对拍逐一相同（含同一引用短路）；
  - 镜头常量的身份不影响结果；
  - `redactErrorText` 原本只是转调。

## 8. 实现门与集中验证记录

- **集中验证**：
  - tsgo（backend、shared、frontend）、eslint、oxlint、prettier 无告警；工作树架构报告只有 `legacy-horizontal-files` 12 → 11；
  - 按路径与符号选出的 752 个后端用例文件（含 `tests/architecture/` 整目录）四路并行：7,341 例只有 rfc167-dynamic-workflow-engine 一例
    负载超时，单独跑 29 例全过；shared 全部 2,455 例通过。
- **实现门**（派生只读 subagent，只审功能）无阻断，1 应修与若干小项，全部采纳：
  - resource-catalog 出口文件里一句注释仍名 `redactDefinitionShaped`，改指 `redactWorkflowDefinitionFor`；
  - shared 新文件里随镜头搬来的一段注释仍说“下面的序列化函数”，改指两个 domain 文件；
  - `.dependency-cruiser.cjs` 的规则说明末句改指 identity-access；
  - 新用例文件头的覆盖说明（顶层声明、七个具名文件）；
  - 本设计的权限组合数、批池归属与 domain → platform 的边数。
  - 实现门另以 HEAD 的旧文件对拍工作树 1,132 组，逐一相同。
