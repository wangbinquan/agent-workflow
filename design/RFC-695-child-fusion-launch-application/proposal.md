# RFC-695 子任务与融合启动的用例归位 application（RFC-294 S15 第十批）

- **状态**：Done（2026-12-11；`337264d1`，叠在 RFC-692 `6886219f` 之上；设计门、集中验证与实现门见 design §5–§7）。CI：exact SHA `337264d1` 的主 CI run 48927859383（完整档，池文件改动）第 1 次尝试全绿——28 个作业通过、3 个按档跳过，含后端 SQLite 四分片、真实 PostgreSQL、迁移八分片、前端两分片、两平台构建烟测与 Playwright e2e（macOS 1 片、Ubuntu 4 片、Windows 2 片）；同 SHA 的 windows-platform run 48927859387 通过。
  Draft 时的记载：2026-12-11：调研完成〔只读 subagent，HEAD `3376c3d8c`〕，待设计门；与 RFC-692 / 694 不共源文件，共 `taskExecutionRuntimeParticipants.ts` 的不同段、rfc386 与
  live-capture 两个清单、`windows-platform.yml` 的两处清单与共有计数——设计门可与 RFC-694 并行，实现叠在先提交的一方上、重测共有计数）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以
  最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）。2026-12-11 的收口盘点就地补入 S15 清单的 task-execution 余项之三：子任务与
  融合的启动。

## 1. 背景（调研于 HEAD `3376c3d8c`）

- **子任务启动**（`infrastructure/childExecutionLaunchOperations.ts`，680 行）：调用工作流 / 调用工作组节点经 `ChildExecutionLaunchOperations` 端口到这里——两种主体的准备（冻结快照、触发器与输入
  预检；工作组的身份、就绪与完整性）、物化空间检查、取 id 与时钟，一笔可串行化事务（祖先链最多 64 次读、排序后的聚合根锁、父任务与父运行、领域准入、工作流锚点与活跃成员、转移工作区的准入、
  建任务、播种成员、启动意图、工作组门、逐个祖先推进 `branch_started_at`、创建事件），提交后标记清理状态、发布、交给协调器。14 个带码的错误构造点与 2 个裸 `Error`；启动的错误类决定调用行的
  失败码。
- **融合启动**（`fusionEngineTaskOperations.ts` 与 `fusionWorkspaceLaunch.ts`）：根启动内核之外的第二条完整启动——准备工作区、两条根句柄读、时钟与 id、一笔可串行化事务（5 次调用）、发布、
  提交、未挂接则 409；失败时探任务行是否存在、不存在则以 `abandon` 释放工作区。同一个对象还实现 `load` / `collect` / `release` / `cancel`。
- 判定与编排在 infrastructure，按 RFC-294 C10 应在 application。只读写 task-execution 自己的表，成员与活跃用户经既有参与者。

## 2. 目标

- **用例进 application**：子任务启动与融合的五个成员进 task-execution 的 `application/launch/`，纯构造进 domain；三个 infrastructure 文件删除、不留转出；参与者工厂与提供方运行时改调用例。
- **形状**（同 RFC-681 / 685 / 689 / 692 / 694）：两条启动共用一个可串行化运行器与一个事务内会话（13 个成员，各为 HEAD 的一次调用；融合用其中 5 个），融合另有 3 个成员的根句柄读端口；
  写入协议与参与者（建任务、播种成员、转移工作区准入、创建事件、聚合根锁）留在 infrastructure。
- **不变**：每条语句（SQL、绑定值、次序、句柄）、事务的原语与回调内次序（祖先链在回调里、重放时重算）、锁、时钟与 id 的位置（子任务的 `id` / `now` 注入口保留）、错误构造点、错误类与码、
  已提交事件与发布、清理状态的标记位置、协调器的配置与提交、失败时的 `abandon` 释放。

## 3. 非目标

- 根启动的准入事务 `rootTaskAdmission.ts`（RFC-486 裁定留在 infrastructure，且不在 S15 清单里）；创建事件的命令身份（W9-C2）；协调器与生命周期端口（S20）；任何行为修正；任何安全加固
  （CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 落位**：两条启动的编排与判定在 application、纯构造在 domain；语句只在 infrastructure 的读端口、会话与写入协议里；三个文件删除、不留转出。
- **AC-2 分层**：application / domain 不取 infrastructure、drizzle、持久化类型（`module-layer-violations` 保持 0）；`backend-value-scc` 0；`application-direct-effect-files` 0。
- **AC-3 行为**：两个引擎上对 HEAD 完整对拍（设计门与实现门各一次）0 差异；新增入库的双引擎黄金（HEAD 录、候选重放）覆盖两条启动的每个拒绝、祖先链的边界（环、悬空、64 层上限）、
  事务重放与融合的释放路径；既有调用节点与融合套件全过。
- **AC-4 门的计数**：RFC-653 不降、发现为 0（按实测收紧下限）；RFC-662 预言零漂移；RFC-673 单例普查不增；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
