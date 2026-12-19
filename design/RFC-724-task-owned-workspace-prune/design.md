# RFC-724 设计：任务工作区的回收协议归 task-execution

落点：task-execution 的 `application/`（回收协议与两个维护作业的处理器）、`application/ports/`（它自己的读写与认领端口）、`domain/`（租约常量与清理计划）、`public/commands.ts`
（收尾命令）；source-control 的 `public/participants.ts` / `public/types.ts`（回收参与方）、`application/`（只剩与任务状态无关的三段）、`composition/`；bootstrap 改绑。
不新增 context 边（task-execution → source-control 是目标图上的边），删掉 source-control → task-execution 那一条。不改 schema、不改作业键与游标。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **协议整体搬进 task-execution**：新文件 `modules/task-execution/application/taskWorkspacePrune.ts` 的 `createTaskWorkspacePruneCommand`——今天 source-control
   `application/workspaceMaintenance.ts` 的 `ensureClaim`、`resumeClaim`、`finishClaimedWorkspace`、工作树段（`runWorktree`）、iso 段（`runIso`）、`recover`（三件：认领续完、
   webhook 终态认领的接管、遗留行补戳）与 `finalizeClaimedWorkspace` **正文原样搬**，只换端口；`inFlight` 仍是每个命令实例一份（同今天）。租约常量 `WORKSPACE_PRUNING_LEASE_MS`
   与清理计划 `{v:1, kind:'workspace-prune'|'iso-container', taskId}` 的解析归 task-execution 的 domain。它的端口：task-execution 自己的任务行 / 挂载 / 认领读写（今天 source-control
   经 `composition/required-ports.ts` 拿的 `WorkspaceGcTaskPort` 与 `TaskWorkspacePruneParticipant`，现在是 task-execution application 的端口，由它既有的 infrastructure 实现）、它自己的
   维护认领（今天经 source-control 端口转手的 `WorkspaceTerminalMaintenance`）、source-control 的回收参与方（下条）。
2. **source-control 的公开回收参与方** `TaskWorkspaceReclamationParticipant`（`public/participants.ts`，记录类型在 `public/types.ts`）：`exists(path)`、
   `removeWorkspace(workspace, repositories) → boolean`、`removeIsoContainer(workspace | null, taskId) → boolean`、`isMerged(worktreePath, baseBranch, branch) → boolean`——就是今天文件系统端口里
   这四个方法，本地与托管两个适配器原样。记录由 source-control 定义，只含删除读的字段：工作区 `{ id, spaceKind, repoPath, worktreePath }`、仓库 `{ mountPath, repoPath, worktreePath }`。
   回执语义不变（删除前不存在返回 `false`，重复调用收敛；失败抛错、由协议保留认领）。路径照旧穿过这个参与方——W5 第二步把它们与其余引用一起改成不透明引用。
3. **source-control 只留三段**：`createWorkspaceMaintenanceCommand` 只剩 scratch / 孤儿工作树 / partial clone（`runGcPhase` 只收这三段），没有认领、恢复与收尾；它要知道的“哪些任务还锚着
   这些目录”经窄端口 `WorkspaceAnchorQueries.anchoredTaskIds(ids)`（source-control 声明、task-execution 实现、bootstrap 绑定），`isMaterializingTask` 仍在它自己的文件系统端口。
   `ports/workspaceMaintenance.ts` 不再 import task-execution；`required-ports.ts` 的两个端口删去（锚点查询除外）；`WorkspaceClaimFinalizationCommand` 从 source-control 的公开命令删去。
4. **两个维护作业归 task-execution**：`worktreeGc` 与 `workspaceRecovery` 的处理器进 `createTaskExecutionMaintenanceJobHandlers`——五段游标 `{version:1, phase}`、段序
   （worktree、iso、scratch、orphan、partial）、计数与续跑间隔原样；`worktree` / `iso` 两段走本 RFC 的命令，其余三段调 source-control 的公开命令（task-execution → source-control）。
   `createSourceControlMaintenanceJobHandlers` 删去，`bootstrap/maintenanceJobBindings.ts` 的 `MaintenanceOwnerCommands` 随改。收尾命令的四个触发点（驱动释放、生命周期消费者
   `task-workspace-prune-nudge`、MR 终态控制、启动恢复）改绑 task-execution 的命令（公开命令类型 `TaskWorkspaceFinalizationCommand`）。
5. **行为不变**（逐项）：候选与跳过的判据、年龄与“只删已合并”、两层认领的次序与租约、webhook 终态认领（启动接管全部、周期只接过期）、遗留行补戳、回执与计数、日志文本、托管辅助命令；
   认领清理计划 JSON 与在途认领的各状态（`claimed` / `io-complete` / `db-finalized` / `cleanup-pending` / `recovery-required`）被新代码原样续完。
6. **退出门（可判定，各带会红的变异）**：
   - P1：source-control 的源码不 import task-execution——账本 `rfc294-review-offered-edge-dag` 里那条删去，边重现即红；source-control 里没有维护认领与终戳的词汇（守卫，带负对照）；
   - P2：协议与两个作业处理器在 task-execution 的 application；source-control 的维护命令的输入里没有认领端口；
   - P3：行为对拍（改动前在 HEAD 上录，两个引擎）：§2 的场景里，文件系统效果的调用序列、数据库的行差异与回执逐项相同；
   - P4：升级在途：以 HEAD 的代码把认领停在各状态，再由新代码的恢复与收尾续完（两个引擎）；
   - P5：作业的游标、段序与计数不变（既有用例换到新的处理器上，断言不动）。

## 1. 盘点

| 今天（source-control）                                                                    | 之后                                                                      |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `application/workspaceMaintenance.ts` 的认领、续完、收尾、工作树段、iso 段、恢复          | task-execution `application/taskWorkspacePrune.ts`（正文原样）            |
| 同文件的 scratch / 孤儿 / partial 三段                                                    | 留在 source-control                                                       |
| `application/ports/workspaceMaintenance.ts`（import task-execution 的认领类型）           | 只剩三段要的文件系统方法与锚点查询；不 import task-execution              |
| `application/maintenanceJobs.ts`（两个作业处理器）                                        | task-execution `application/maintenanceJobs.ts`                           |
| `infrastructure/workspaceMaintenanceStore.ts`（任务行端口的适配）                         | 删去（task-execution 直接用自己的读写）                                   |
| `composition/required-ports.ts` 的 `WorkspaceGcTaskPort`、`TaskWorkspacePruneParticipant` | 删去；锚点查询留作 source-control 的窄端口                                |
| `public/commands.ts` 的 `WorkspaceClaimFinalizationCommand`                               | task-execution `public/commands.ts` 的 `TaskWorkspaceFinalizationCommand` |
| `WORKSPACE_PRUNING_LEASE_MS`、清理计划解析                                                | task-execution `domain/`                                                  |
| 文件系统适配器（本地、托管）                                                              | 不变；四个方法经 `TaskWorkspaceReclamationParticipant` 交出               |

bootstrap 的装配点（`daemonApplication.ts`、`daemonSession.ts`、`daemonModules/integration.ts`、`maintenanceJobBindings.ts`、`maintenanceWorkerGraph.ts`、`deploymentProfile.ts` 与
各部署形态的装配）改绑；`tests/architecture/rfc294-review-offered-edge-dag.test.ts` 的账本删一条；钉着装配形状的守卫随改（设计门逐项列出）。

## 2. 测试策略

- **先写、先在 HEAD 上跑绿**：行为对拍——两个引擎上把下列场景跑一遍，录下文件系统效果的调用序列（含参数）、各表的行差异与回执，提交成录制文件；改动后同一用例对着它比：
  工作树段（单根、多仓、scratch 种类、只删已合并的合并 / 未合并、年龄未到、活跃跳过、目录已不在时补戳、已认领但目录不在时收尾）；iso 段（终态、未终态、`interrupted`、有活的子任务、
  已落终戳、没有任务行）；收尾命令（已认领 → 删除、再收一次、未认领、冲突）；恢复（各状态的认领续完、启动接管全部 webhook 认领、周期只接过期的、遗留行补戳）；删除失败 → 认领保留 → 恢复续完。
- **升级在途**（P4）：用 HEAD 的写法把认领停在各状态，再用新代码的恢复与收尾续完（两个引擎）。
- 既有的行为用例（`rfc300-workspace-prune`、`rfc165-workspace-gc`、`rfc349-workspace-maintenance-provider`、`rfc370-workspace-maintenance-effects` 等）换到新命令上，断言不动；
  钉着装配形状的用例与助手随改。
- 守卫：P1 / P2（带负对照）；账本删一条。门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`tests/architecture/` 全目录、守卫清单、共享池。

## 3. RFC-294 演进

W5 第一步：回收的协议、认领与终戳归 task-execution，source-control 只做物理删除并如实回执（plan §4.3 R38）；source-control → task-execution 的越图边清掉。

## 4. 偏离与余项

- **偏离**：无。
- **余项**：W5 第二步（工作区引用不透明，参与方签名里的路径改为引用）、第三步（开发自动化的工作区按引用），W4-E5（快照合同与叙述作业）另立。
