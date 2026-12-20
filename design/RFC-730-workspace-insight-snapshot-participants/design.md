# RFC-730 设计：workspace-insight 的快照参与方与叙述运行端口

路径相对 `packages/backend/src/`；WI = `modules/workspace-insight/`，TE = `modules/task-execution/`，SC = `modules/source-control/`，RM = `modules/runtime-management/`。调研全文（只读 subagent，HEAD `9fb911a36`）
在本会话的 scratch 里，结论与依据摘入本文。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；设计门 2026-12-20 的结论已折入，§5）

1. **W4-E5 拆两步**：本 RFC 只做参与方与运行端口（无 schema、无 API 变化）；持久的叙述作业（表、幂等启动、取消、中断恢复、失败可见性）是 RFC-731，涉及用户可见的产品选择，等用户回答后再立。
2. **任务快照**：TE 在 `public/types` 交出 `TaskInsightSnapshotQuery.find(taskId, include?)`——taskId、status、spaceKind、generation（终态且有 `finishedAt`；与 status 分开，持久化判定只看 status）、
   worktreePath（存储的写法 `WorkspaceRef | ''`，错误文本照旧印 `''`）、baseCommit、repos（按 ordinal；无挂载行为根仓一条，等价于旧定位器的 `[]` → `['']`）；`include.nodeRuns` 读**本任务**的节点运行
   （id、seq、startedAt、检查点、已解码的包装进度基线），`include.narrative` 读名称与节点意图（经任务详情用的同一投影 `projectWorkflowSnapshotForRead`，promptHead 首行 ≤200）。按需取：设计门在 1,500 个节点运行的任务上实测
   全量读取 SQLite 30 ms / PostgreSQL 134 ms，基本读取 0.18 / 1.4 ms，代码智能、符号、文件内容与调用目标的每次点击不该付全量。替代 WI 的四种读取；退役 TE 不再有消费者的公开符号
   （`TaskCodeWorkspaceQueries` 一族、`TaskCallGraphWorkspace(ReadModel)`、`TaskWorktreeLocator` 等，未消费公开符号仍为 0），`readWrapperGitBaseline` 移到 domain。
3. **系统运行时快照**：RM 在 `public/participants` 交出 `SystemRuntimeSnapshotParticipant.freeze({ purpose: 'change-narrative', runtimeName, defaultRuntime })` → 不含秘密的冻结值；
   **冻结于生成开始**（今天 bootstrap 闭包解析的位置），冻结失败 ＝ 生成失败（POST 照旧 202、GET 答 `failed`；若冻结在受理时，解析失败会变成 POST 的 500——设计门的变异抓到，补了用例）；RFC-731 持久化作业时再挪到受理。
   重绑规则：有观测身份的已登记运行时按冻结名取二进制，否则用协议的默认二进制（不会误取种子行里名为 `opencode` 的运行时，用例钉住）。bootstrap 的解析闭包退场；用上 WI → RM 的边。
4. **内容快照标识与索引能力**：SC 的内容视图给出 `snapshot()`（品牌化的 `WorkspaceContentSnapshotRef`，取自今天的 `snapshotDigest`，托管线上方法名 `snapshot-digest` 不变），`capabilities.indexRoot: string` 换成
   `capabilities.indexTarget: WorkspaceIndexTarget`（类型品牌，只在 `infrastructure/deep` 解释）。调用图缓存每根一条：**终态的任务按（根，generation）作键、不读标识；运行中的任务按标识作键**，内容变了索引重建
   （调研 F5）。成本（设计门实测，负载偏高）：运行中任务每次展开调用目标多一次标识读取——1.4 万文件的仓库约 100～160 ms、10 万文件约 230～360 ms（今天命中缓存约 17 ms，重建 313～766 ms）；托管每次在 5 秒记忆之外多一条
   `snapshot-digest` 命令。这是运行中任务调用图不再过期的代价，终态的任务不付。
5. **叙述运行参与方**：TE 在 `public/participants` 交出 `ChangeNarrativeRunParticipant.run({ taskId, attempt, systemPrompt, prompt, runtime, signal, log? })` → `{ ok: true, text } | { ok: false, status, resultError? }`
   （WI 照旧拼出 `narrative agent run failed: …`）；运行前取运行族的 `forget`、吞掉退役失败与它的诊断失败、不传 `timeoutMs`（现有用例钉住）；attempt 仍由 WI 铸 `<digest>:<ulid>`（RFC-370 F8 不动）。
   不是 WI 自有、TE 实现的端口（设计门 S1）：TE → WI 不是图上的边，那样就是跨上下文内部 import；RFC-616 那样做是因为 TE → run-observability 是图上的边。WI 不再 import `SystemAgentRunFamily`。
6. **结构 diff 与代码智能对运行中的任务仍是活查询**（消费任务快照值，终态的照旧先读存储产物），记为偏离。
7. **守卫**（新 `tests/architecture/rfc730-…-boundary.test.ts`）：WI 不 import 退役的形状（系统代理运行族、四种任务读取、存储写法的解码）、WI 对 TE 的 import 限于白名单、WI 对 RM 只经 `public/participants` 且至少一处、
   后端源码不再出现 `indexRoot`、SC 的能力恰好是 `{ indexing, indexTarget }`、深索引端口带品牌、路由不读任务 DTO；各有负对照，语料下限 3,000 个文件。
8. **行为**：叙述（受理、轮询、失败的 60 秒记忆、存储、模型运行请求）、结构 diff、代码智能、文件内容与调用目标的对外输出逐字节相同，两个引擎、两种部署；**两处有意的行为变化**：运行中任务的调用图索引随内容快照刷新
   （托管受 5 秒记忆约束）；拿别的任务的节点运行 id 查包装作用域（及节点作用域跳到包装）由 200 变 404（设计门 S4：旧的按 id 全局查，快照里的节点运行属于本任务）。
9. **随之删除**：bootstrap 不再组 `codeReads`，code-capability 的 `composition/legacyCodeReads.ts` 与 `capabilityParamRead`（端口与实现）不可达，一并删除（连同 `rfc304-cell-params` 与三个适配器用例里的参数部分），
   不可达文件计数保持 4（设计门 S5）。

## 1. 盘点（调研与设计门实测）

- WI：49 个文件 / 6,645 行，7 个 HTTP 端点、0 个 MCP；从 WI 出去的 import：TE 12、SC 10、identity-access 1、RM 0。
- 规模（设计门的整批模拟，`08a01300a` 上 85 个文件：12 新增、6 删除、67 修改，+2,619 / −1,132）：WI 12、TE 15（6 新）、SC 6、RM 4、bootstrap 1、code-capability 删 3；用例 2 个新、约 37 个改，
  另有 RFC-395 的三份账本夹具、guard-manifest 一行与共享池文件。
- 钉着今天形状的用例与守卫约 30 个（WI 的组合与路由、TE 的读取形状与账本、品牌守卫与源码锁、行为用例），名单见设计门记录。

## 2. 测试策略

- **守卫**：§0 第 7 条，带负对照。
- **行为**：叙述端到端（本地 / 托管）、结构 diff 与代码智能（运行中 / 终态）、文件内容与调用目标的现有用例不动且全过；新用例：任务快照与四种旧读取逐字段一致、系统运行时快照与旧闭包解析结果一致、
  调用图索引在内容快照变化后重建（F5）。
- **两个引擎**：按引擎参数化的部分在集中验证里另跑 PostgreSQL 半边。

## 3. RFC-294 演进

W4-E5 第一步：workspace-insight 只消费为它这个用途给出的参与方（任务快照、系统运行时快照、带快照标识的内容视图），不再持有路径与进程 / 模型句柄；WI → RM 的边用上。第二步（RFC-731）在这些参与方上建持久的叙述作业。

## 4. 偏离与余项

- **偏离**：结构 diff 与代码智能对运行中的任务仍是活查询（第 6 条）；运行中任务的调用图每次展开多付一次内容标识的读取（第 4 条）。
- **余项（RFC-731，等用户回答）**：持久、幂等、可取消的叙述作业；调研的功能缺口——工作树回收后生成叙述报误导的“没有改动”（F1）、失败 60 秒后消失且有旧叙述时不显示（F2）、在途的生成在重启 / 提供方切换 /
  托管交接时无声消失（F3）、“过期”状态下 POST 的错误不显示（F4）、托管叙述序号的竞争（F6）、托管 POST 总要枚举任务卷（F7）。

## 5. 设计门（2026-12-20，本会话派生的只读 subagent，只审功能）

- **对象**：`08a01300a` 上的三件套。门在 scratch 副本里整批模拟实现（85 个文件，补丁干净应用）。
- **结论**：通过、无 blocking；应改七条，均已折入上文：S1 运行端口的归属与图冲突 → TE 的公开参与方（第 5 条）；S2 快照的形状（按需取、存储的写法、去掉 `repoKey`、status 与 generation 分开、基线已解码、
  意图走任务详情的投影，第 2 条）；S3 标识作缓存键每次点击都有成本 → 终态按 generation 作键、写明运行中任务的成本（第 4 条）；S4 第二处行为变化（别的任务的节点运行 id 由 200 变 404，第 8 条）；
  S5 盘点缺口——code-capability 三个文件不可达要删、TE 退役没有消费者的公开符号（第 2、9 条）；S6 冻结于生成开始、写明重绑规则（第 3 条）；S7 补五个变异暴露的用例（§2）。
- **实测**：聚焦 SQLite 76 个文件 1,225 过 → 78 个文件 1,243 过；按引擎参数化的 23 → 24 个文件两个引擎 387 → 407 过；任务路由金样两个引擎 233 条前后相同；经组合的守护进程对七个端点、运行中与终态、
  两种部署、两个引擎的 REST 探针逐字节相同（只差两处有意的变化）。静态门禁全过、架构计数不变（WI → RM 的边出现，未消费公开符号 0，不可达文件 4）。变异 28 个抓 27 个。
- **实现**以门的模拟补丁为起点，在其上加“终态按（根，generation）作键”。
