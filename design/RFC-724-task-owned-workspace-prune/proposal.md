# RFC-724 任务工作区的回收协议归 task-execution（RFC-294 W5 第一步）

- **状态**：Done（2026-12-18，`8c08586e1`，CI run 50454972370 全绿；同日 Draft、设计门之后 In Progress）。依据：只读 subagent 的 W5 / W4-E5 调研（HEAD `e2c1d3b08`），本会话读码复核（source-control 的 `application/workspaceMaintenance.ts`、
  `application/ports/workspaceMaintenance.ts`、`application/maintenanceJobs.ts`、`infrastructure/workspaceMaintenanceStore.ts`、`composition/workspaceMaintenance.ts`、
  `composition/required-ports.ts`，task-execution 的 `application/maintenanceJobs.ts`，`tests/architecture/rfc294-review-offered-edge-dag.test.ts` 的债务账本）。
  用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；
  本 RFC 不关闭或收缩任何既有能力（§4）。设计门与实现门由本会话派生的只读 subagent 执行，只审功能；设计门 2026-12-18 通过（无 blocking，应改已折入 design §0～§2，记录见 design §5）；实现门同日通过（无 blocking，处置与复验见 design §7），集中验证见 design §6。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/plan.md) plan §4.3 的 W5（含 2026-12-13 R38 的就地补明）。

## 1. 背景

RFC-294 对 W5 的要求之一：任务工作区的回收由 task 拥有候选、认领与终戳，source-control 只执行物理删除并返回幂等回执；source-control 的维护端口取 task-execution 的终态维护认领类型，
是目标依赖图之外的一条边（plan §4.3 的 2026-12-04 对账与 R38）。今天：

- **协议在 source-control 的 application**（`application/workspaceMaintenance.ts`）：工作树与 iso 容器两段的选候选、两层认领（任务行的租约与维护认领）、物理删除的次序、终戳、
  崩溃恢复、webhook 终态认领的接管、遗留行补戳，以及任务释放之后的收尾命令 `finalizeClaimedWorkspace`；它经 `ports/workspaceMaintenance.ts` 用 task-execution 的公开类型驱动
  task-execution 的维护认领——`rfc294-review-offered-edge-dag` 账本里 source-control → task-execution 的那一条。
- **数据在 task-execution**：任务行、挂载、维护认领与成员表的 SQL（`infrastructure/taskWorkspaceMaintenanceStore.ts`、`terminalMaintenancePersistence.ts`），source-control 经
  `composition/required-ports.ts` 的两个端口调用。
- **物理删除在 source-control**：本地与托管（CrewStation）两个文件系统适配器。
- 任务删除已经是目标形状（task-execution 拥有认领与清理计划，source-control 只删）。

W5 的其余部分——工作区引用不透明（`WorkspaceRef`）与参与方签名里的绝对路径、开发自动化的工作区按引用——与 W4-E5 的快照合同另立，本 RFC 是 W5 的第一步。

## 2. 目标

1. 回收协议归 task-execution 的 application：工作树与 iso 两段的候选、认领、终戳、恢复与收尾命令，以及维护作业 `worktreeGc` / `workspaceRecovery` 的处理器（作业键、五段游标、段序与计数不变）。
2. source-control 只做物理的事：经公开参与方交出删除工作区与 iso 容器、存在性与合并判断（本地与托管各一份，即今天的适配器），回执语义不变；保留与任务状态无关的三段
   （scratch、孤儿工作树、partial clone），它们要知道的“哪些任务还锚着这些目录”经一个窄端口问 task-execution。
3. source-control 不再引用 task-execution 的公开面（唯一的边是目标图允许的那个 required-SPI 适配器）：账本里那条越图的边删去，守卫防止回流；task-execution 撤下没有读者了的认领类型。

## 3. 非目标

- 工作区引用不透明与参与方签名里的绝对路径（W5 第二步）、开发自动化的工作区按引用（W5 第三步）、W4-E5 的快照合同与叙述作业。
- 回收行为的任何变化：选候选、年龄与“只删已合并”、两层认领的次序与租约、webhook 终态认领、恢复、遗留行补戳、回执与计数、日志、托管的辅助命令与参数。
- schema 变化；作业键、游标格式与认领清理计划 JSON（`{v:1, kind, taskId}`）的变化。
- 安全相关的任何内容。

## 4. 能力影响清单

没有关闭或收缩任何既有能力。对外——设置（`worktreeAutoGc`、`webhookTaskWorkspaceAutoCleanup`）、HTTP / MCP / WebSocket、任务的 `workspaceState`、恢复与重试的 409 / 410——不变；
升级时在途的回收认领（任一状态）由新代码照常续完。

## 5. 用户故事

- 作为维护者：任务工作区何时可删、谁认领、何时落终戳由 task-execution 一处决定；source-control 只负责把目录删掉、把结果如实报回。
- 作为运维：升级前后，自动回收、webhook 终态清理与启动恢复的行为、计数与日志一样；升级时停在半路的回收被新版本接着做完。

## 6. 验收标准

- **AC-1**：回收协议（工作树与 iso 两段、恢复、收尾命令）与两个维护作业的处理器在 task-execution 的 application；source-control 的 application 只剩 scratch / 孤儿 / partial clone 三段，没有认领与恢复。
- **AC-2**：source-control 不引用 task-execution 的公开面，唯一的边是指定的 required-SPI 适配器（账本那条越图边删去，重现即红）；source-control 里没有维护认领与终戳的词汇（守卫，带负对照）。
- **AC-3**：行为对拍：两个引擎上，改动前后在 design §2 列出的场景里，文件系统效果的调用序列、数据库的行差异与回执逐项相同（改动前在 HEAD 上录）。
- **AC-4**：作业键、五段游标与段序、计数、认领清理计划 JSON 不变；以改动前的代码写下的各状态认领由新代码续完（两个引擎）。
- **AC-5**：托管的维护效果（辅助命令名与参数）不变。
