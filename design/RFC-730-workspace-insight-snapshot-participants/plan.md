# RFC-730 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。设计门由本会话派生的只读 subagent 执行（只审功能），在 scratch 副本里整批模拟实现并实测；
实现以它的模拟补丁为起点。集中验证在与共享主树逐文件一致的 scratch 副本里进行。排在 RFC-729 之后；RFC-731 在它之后、等用户回答产品问题。设计门已跑（2026-12-20，design §5）：实现以门的模拟补丁（85 个文件）为起点，在其上加“终态的任务按（根，generation）作键、不读标识”。实现门已跑（2026-12-22，design §7），实现 `0d3d1c834`，CI 见 design §8，Done。

## 1. 任务

- **RFC-730-T1 任务快照**：TE 的 `TaskInsightSnapshotQuery`（端口、实现、`public/types`），WI 的读取改用它。
- **RFC-730-T2 系统运行时快照**：RM 的 `SystemRuntimeSnapshotParticipant`，WI 在生成开始时冻结，bootstrap 的闭包退场。
- **RFC-730-T3 内容快照标识与索引能力**：SC 的 `WorkspaceContentSnapshotRef` 与不透明的索引能力（本地 / 托管两个适配器），WI 的缓存键改用快照标识。
- **RFC-730-T4 叙述运行参与方**：TE `public/participants` 的 `ChangeNarrativeRunParticipant`、WI 消费、bootstrap 绑定；code-capability 不可达的旧读取三件删除。
- **RFC-730-T5 守卫与用例**：design §0 第 7 条与 §2 的用例。

依赖：T1～T4 可并行，T5 收尾。

## 2. 验证（全部写完之后集中进行）

1. 静态：`tsgo`（全部包）、eslint、prettier、`lint:promises`、depcheck、`sync:backend-pool --check`、`architecture-report --gates`（WI → RM 边、未消费公开符号 0）。
2. 核心层：CI 同形的 SQLite 四分片（含扫用例语料的守卫）。
3. PostgreSQL：受影响的、按引擎参数化的文件两个引擎各跑一遍。

## 3. 验收清单

- [x] AC-1：WI 不持有系统代理运行族与宿主路径，用到 RM 的参与方。
- [x] AC-2：任务读取只经洞察快照查询，运行时经系统运行时快照冻结。
- [x] AC-3：对外输出逐字节相同，只有两处有意的变化（运行中任务的调用图索引随内容快照刷新、别的任务的节点运行 id 答 404）。
