# RFC-730 设计：workspace-insight 的快照参与方与叙述运行端口

路径相对 `packages/backend/src/`；WI = `modules/workspace-insight/`，TE = `modules/task-execution/`，SC = `modules/source-control/`，RM = `modules/runtime-management/`。调研全文（只读 subagent，HEAD `9fb911a36`）
在本会话的 scratch 里，结论与依据摘入本文。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **W4-E5 拆两步**：本 RFC 只做参与方与运行端口（无 schema、无 API 变化）；持久的叙述作业（表、幂等启动、取消、中断恢复、失败可见性）是 RFC-731，涉及用户可见的产品选择，等用户回答后再立。
2. **任务快照**：TE 在 `public/types` 交出 `TaskInsightSnapshotQuery.find(taskId)` → `TaskInsightSnapshot`（任务、代际〔终态时的 `finishedAt`〕、状态、空间种类、名称、节点意图、仓库〔`repoKey`、挂载路径、
   `WorkspaceRef | null`、基线提交〕、节点运行〔节点 / 包装作用域需要的 id、序号、检查点、包装进度基线〕），替代 WI 今天的四种读取（`TaskCodeWorkspaceQueries` 的三个方法、`TaskWorktreeLocator`、
   `TaskCallGraphWorkspaceReadModel`、叙述读整份 `Task` 的路由操作）；叙述里对存储写法的解码随之消失。
3. **系统运行时快照**：RM 在 `public/participants` 交出 `SystemRuntimeSnapshotParticipant.freeze({ purpose: 'change-narrative', runtimeName, defaultRuntime })` → 不含秘密的冻结值
   （协议、模型、沙箱标记、配置目录、观测身份），WI 在受理时冻结、交给运行端口；bootstrap 的 `resolveRuntimeByName(...).then(bindRuntime)` 闭包退场，二进制与材料在 TE 的运行器里重新绑定。
   这用上了 RFC-294 定下而未用的 WI → RM 边；现有的节点运行冻结（`RuntimeSelectionParticipantInTx`）按节点运行定界，不复用。
4. **内容快照标识与索引能力**：SC 的内容视图给出品牌化的 `WorkspaceContentSnapshotRef`（取自今天的 `snapshotDigest()`），WI 的缓存（含调用图索引）按它作键——运行中任务的内容变了，索引随之重建
   （调研 F5，本 RFC 唯一有意的行为变化）；`capabilities.indexRoot: string`（WI 应用层唯一的宿主路径）换成不透明的索引能力。已声明而无生产绑定的 `AuthorizedWorkspaceSnapshotRef` /
   `WorkspaceContentParticipant` 不在本 RFC 启用。
5. **叙述运行端口**：WI 的 `application/ports` 定义 `ChangeNarrativeRunner.run({ taskId, attempt, prompt, runtime, signal })`，TE 实现（照 RFC-616 的 `processInsightGeneration.ts`），bootstrap 绑定；
   WI 不再 import `SystemAgentRunFamily`。尝试的身份照旧（RFC-370 F8 的修正不动）。
6. **结构 diff 与代码智能对运行中的任务仍是活查询**（消费任务快照值与内容快照标识，不拿宿主路径），终态的照旧先读存储产物；“每次读取都钉住快照”在大仓库上代价大、托管还要新增任务镜像操作，不做，记为偏离。
7. **守卫**：WI 不 import `SystemAgentRunFamily`、WI 的 application / domain 不出现宿主路径型能力、WI → RM 只经参与方；带负对照。
8. **行为不变**：叙述（受理、轮询、失败的 60 秒记忆、存储）、结构 diff、代码智能、文件内容与调用目标的对外输出逐字节相同，两个引擎、两种部署；只多调用图索引随内容快照刷新。

## 1. 盘点（调研）

- WI：49 个文件 / 6,645 行，7 个 HTTP 端点、0 个 MCP；公开面 2 个类型导出。从 WI 出去的 import：TE 12、SC 10、identity-access 1、RM 0。
- 叙述：只由 `POST /api/tasks/:id/change-narrative` 触发（变更页的按钮），状态在每个组合应用的三个内存 Map 里，失败记 60 秒，经 RFC-713 的工作准入从请求里启动；没有取消，只在提供方切换冻结或守护进程关闭时中止；
  只存最终的叙述（本地每任务一个 JSON 文件，托管一条不可变对象链）。
- 规模估计：WI 约 10 个文件、TE 约 5、SC 4～6、RM 2～3、bootstrap 约 3；用例 25～35 个（`change-narrative`、`module-contract-workspace-insight`、rfc453、rfc547、rfc370-v16、结构 diff 一族、文件内容、调用图、rfc709、rfc725 / 726 守卫）。

## 2. 测试策略

- **守卫**：§0 第 7 条，带负对照。
- **行为**：叙述端到端（本地 / 托管）、结构 diff 与代码智能（运行中 / 终态）、文件内容与调用目标的现有用例不动且全过；新用例：任务快照与四种旧读取逐字段一致、系统运行时快照与旧闭包解析结果一致、
  调用图索引在内容快照变化后重建（F5）。
- **两个引擎**：按引擎参数化的部分在集中验证里另跑 PostgreSQL 半边。

## 3. RFC-294 演进

W4-E5 第一步：workspace-insight 只消费为它这个用途给出的参与方（任务快照、系统运行时快照、带快照标识的内容视图），不再持有路径与进程 / 模型句柄；WI → RM 的边用上。第二步（RFC-731）在这些参与方上建持久的叙述作业。

## 4. 偏离与余项

- **偏离**：结构 diff 与代码智能对运行中的任务仍是活查询（第 6 条）。
- **余项（RFC-731，等用户回答）**：持久、幂等、可取消的叙述作业；调研的功能缺口——工作树回收后生成叙述报误导的“没有改动”（F1）、失败 60 秒后消失且有旧叙述时不显示（F2）、在途的生成在重启 / 提供方切换 /
  托管交接时无声消失（F3）、“过期”状态下 POST 的错误不显示（F4）、托管叙述序号的竞争（F6）、托管 POST 总要枚举任务卷（F7）。
