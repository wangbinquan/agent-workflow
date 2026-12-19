# RFC-724 设计：任务工作区的回收协议归 task-execution

落点：task-execution 的 `application/`（回收协议与两个维护作业的处理器）、`application/ports/`（它自己的读写与认领端口）、`domain/`（租约常量与清理计划；认领类型）、`infrastructure/`
（任务行记录的适配）、`public/commands.ts`（收尾命令）；source-control 的 `public/participants.ts` / `public/types.ts`（回收参与方）、`application/`（只剩与任务状态无关的三段）、`composition/`；
bootstrap 改绑。不新增 context 边（task-execution → source-control 是目标图上的边），删掉 source-control → task-execution 那一条越图边。不改 schema、不改作业键与游标。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；设计门 2026-12-18 的结论已折入，§5）

1. **协议整体搬进 task-execution**：新文件 `modules/task-execution/application/taskWorkspacePrune.ts` 的 `createTaskWorkspacePruneCommand`——今天 source-control
   `application/workspaceMaintenance.ts` 的 `ensureClaim`、`resumeClaim`、`finishClaimedWorkspace`、工作树段（`runWorktree`）、iso 段（`runIso`）、`recover`（三件：认领续完、
   webhook 终态认领的接管、遗留行补戳）与 `finalizeClaimedWorkspace` **正文原样搬**，只换端口；`inFlight` 仍是每个命令实例一份（同今天：每个 daemon 应用一份、每个维护 worker 图一份）；
   日志器名 `workspace-maintenance` 两边都保留（日志文本不变）。租约常量 `WORKSPACE_PRUNING_LEASE_MS` 与清理计划 `{v:1, kind:'workspace-prune'|'iso-container', taskId}` 的类型与解析归
   task-execution 的 `domain/taskWorkspacePrunePlan.ts`（`WORKSPACE_ORPHAN_MIN_AGE_MS` 只有 scratch / 孤儿两段读，留在 source-control）。它的端口：
   - 任务行与认领的读写 `WorkspaceMaintenanceStore`（今天的 13 个方法去掉 `anchoredTaskIds`），由搬过来的记录适配实现——source-control 的 `infrastructure/workspaceMaintenanceStore.ts`
     **搬到** task-execution 的 `infrastructure/taskWorkspacePruneStore.ts`（叠在既有的 `TaskWorkspaceMaintenanceStore` 上，字段映射与次序、租约截止 `now - WORKSPACE_PRUNING_LEASE_MS` 原样）；
   - 维护认领 `WorkspaceTerminalMaintenance`（task-execution 的 `TerminalMaintenanceStore` 的子集，由 `DrizzleTerminalMaintenancePersistence` 实现）；
   - source-control 的回收参与方（下条）。
2. **source-control 的公开回收参与方** `TaskWorkspaceReclamationParticipant`（`public/participants.ts`，记录类型在 `public/types.ts`）：五个方法——`exists(path)`、
   `removeWorkspace(workspace, repositories) → boolean`、`removeIsoContainer(workspace | null, taskId) → boolean`、`isMerged(worktreePath, baseBranch, branch) → boolean`、
   `listIsoTaskIds()`（iso 段的候选；托管适配器在列举时记下每个 iso 容器的宿主，`removeIsoContainer(null, id)` 靠它找宿主，所以两者必须是**同一个适配器实例**）。
   本地与托管两个适配器各在一个实例上同时实现三段的文件系统端口与这个参与方（类型 `WorkspaceMaintenanceEffectsFilesystem`），`WorkspaceMaintenanceEffects.filesystem()` 交出两半。
   参与方的记录类型只声明删除读的字段（工作区 `TaskWorkspaceReclamationTarget` `{ id, spaceKind, repoPath, worktreePath }`、挂载 `TaskWorkspaceReclamationMount`
   `{ mountPath, repoPath, worktreePath }`），source-control 的合同里不出现任务状态的词汇；协议交给它的是**完整的**任务记录（13 个字段）与完整的挂载记录——托管适配器把收到的记录
   整个展开进辅助命令的参数（`infrastructure/crewstation/workspaceMaintenance.ts` 的 `native`），传完整记录才保持辅助命令的参数不变（AC-5，由对拍的托管场景与
   `rfc370-workspace-maintenance-effects` 钉住）。回执语义不变（删除前不存在返回 `false`，重复调用收敛；失败抛错、由协议保留认领）。路径照旧穿过这个参与方——W5 第二步把它们与其余引用
   一起改成不透明引用。
3. **source-control 只留三段**：`createWorkspaceMaintenanceCommand` 只剩 scratch / 孤儿工作树 / partial clone（`WorkspaceMaintenanceCommand.runGcPhase` 只收这三段，`recover` 删去），
   没有认领、恢复与收尾；它要知道的“哪些任务还锚着这些目录”经窄端口 `WorkspaceAnchorQueries.anchoredTaskIds(ids)`（source-control 的 `application/ports` 声明、`required-ports` 转出，
   task-execution 的适配器 `composeWorkspaceAnchorQueries` 以 `existingTaskIds` 实现，bootstrap 绑定），`isMaterializingTask` 仍在它自己的文件系统端口。`ports/workspaceMaintenance.ts`
   不再 import task-execution；`required-ports.ts` 的 `WorkspaceGcTask` / `WorkspaceGcMount` 与两个端口删去（`composeSourceControlTaskPorts` 少两个成员）；
   `WorkspaceClaimFinalizationCommand` 从 source-control 的公开命令删去。
4. **task-execution 的认领类型收回**：source-control 不再消费之后，task-execution `public/participants.ts` 的 `RecoverableTerminalMaintenanceClaim`、`TerminalMaintenanceState`、
   `MaintenanceMemberSnapshot`、`TerminalMaintenanceClaim`、`TerminalMaintenanceOperation` 没有模块外的读者（未消费公开符号的计数 `unconsumed-public-symbols-task-execution` 的上限是 0）——
   五个都从公开面撤下；`TerminalMaintenanceClaim`（连同它的品牌）与 `TerminalMaintenanceOperation` 移到 `domain/ownership.ts`（RFC-480 的先例），`tests/architecture/rfc294Gates.ts`
   的能力伪造检查的放行表随之收 `TerminalMaintenanceClaim`。
5. **两个维护作业归 task-execution**：`worktreeGc` 与 `workspaceRecovery` 的处理器原样进 `createTaskExecutionMaintenanceJobHandlers`——五段游标 `{version:1, phase}`、段序
   （worktree、iso、scratch、orphan、partial）、计数与 25 ms 的续跑间隔原样；`worktree` / `iso` 两段走本 RFC 的命令，其余三段调 source-control 的公开命令（task-execution → source-control）；
   source-control 三段的输入仍带 `worktreeAutoGc`（rfc399 的断言不动）。`createSourceControlMaintenanceJobHandlers` 删去，`MaintenanceOwnerCommands` 多一个 `taskWorkspace`（与 `workspace` 并列）。
   收尾命令的三个触发点（驱动释放、生命周期消费者 `task-workspace-prune-nudge`、MR 终态控制）与启动恢复（它调 `recover`，不是收尾）改绑 task-execution 的同一个命令实例
   （公开命令类型 `TaskWorkspaceFinalizationCommand`，方法名仍是 `finalizeClaimedWorkspace`；daemon 里的变量名 `workspaceMaintenance` 保留——`rfc712`、`rfc359-w8` 的源码锁认这两段文本）。
   维护 worker 图：三段命令包在既有的 worker 包装里（包装去掉 `recover`），回收参与方另经一次 `effects.workspaceMaintenance.filesystem(() => false)` 取得（托管适配器的展开共用同一份宿主记录，
   本地适配器无状态，行为等价）。
6. **行为不变**（逐项）：候选与跳过的判据、年龄与“只删已合并”、两层认领的次序与租约、webhook 终态认领（启动接管全部、周期只接过期）、遗留行补戳、回执与计数、日志文本、托管辅助命令名与参数；
   认领清理计划 JSON 与在途认领的各状态（`claimed` / `io-complete` / `db-finalized` / `cleanup-pending` / `recovery-required`）被新代码原样续完。
7. **退出门（可判定，各带会红的变异）**：
   - P1：source-control 不 import task-execution 的公开面；唯一的边是指定的 required-SPI 适配器（`application/adapters/task-execution-adapter.ts` 对 task-execution
     `composition/required-ports` 的类型引用，目标图允许）——账本 `rfc294-review-offered-edge-dag` 里那条删去，越图边重现即红；source-control 里没有维护认领与终戳的词汇（守卫，带负对照）；
   - P2：协议与两个作业处理器在 task-execution 的 application；source-control 的维护命令的输入里没有认领端口、三段端口上没有 iso 列举；启动恢复的 `webhookClaims: 'all'` 由守卫钉住；
   - P3：行为对拍（改动前在 HEAD 上录，两个引擎）：§2 的场景里，文件系统效果的调用序列（含参数）、数据库的行差异、回执与日志逐项相同；
   - P4：升级在途：以 HEAD 的代码把两种认领停在各状态，再由新代码经恢复与经收尾续完（两个引擎）；
   - P5：作业的游标、段序、计数与续跑间隔不变（既有用例换到新的处理器上，断言不动）。

## 1. 盘点（设计门实测）

| 今天                                                                                                                           | 之后                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| source-control `application/workspaceMaintenance.ts` 的认领、续完、收尾、工作树段、iso 段、恢复                                | task-execution `application/taskWorkspacePrune.ts`（正文原样）                                                |
| 同文件的 scratch / 孤儿 / partial 三段                                                                                         | 留在 source-control                                                                                           |
| source-control `application/ports/workspaceMaintenance.ts`（import task-execution 的认领类型）                                 | 三段的文件系统方法与锚点查询；不 import task-execution                                                        |
| source-control `application/maintenanceJobs.ts`（两个作业处理器）                                                              | task-execution `application/maintenanceJobs.ts`                                                               |
| source-control `infrastructure/workspaceMaintenanceStore.ts`（任务行端口的记录适配）                                           | 搬到 task-execution `infrastructure/taskWorkspacePruneStore.ts`                                               |
| source-control `composition/required-ports.ts` 的 `WorkspaceGcTask(Port)`、`WorkspaceGcMount`、`TaskWorkspacePruneParticipant` | 删去；`WorkspaceAnchorQueries` 留作窄端口                                                                     |
| source-control `public/commands.ts` 的 `WorkspaceClaimFinalizationCommand`、`WorkspaceMaintenanceCommand.recover`              | task-execution `public/commands.ts` 的 `TaskWorkspaceFinalizationCommand`；`recover` 归 task-execution 的命令 |
| `WORKSPACE_PRUNING_LEASE_MS`、清理计划的类型与解析                                                                             | task-execution `domain/taskWorkspacePrunePlan.ts`                                                             |
| task-execution `public/participants.ts` 的五个认领类型                                                                         | 撤下；认领与操作两个类型进 `domain/ownership.ts`，`rfc294Gates` 的放行表随改                                  |
| 文件系统适配器（本地、托管）                                                                                                   | 同一实例实现三段端口与五个方法的回收参与方（`WorkspaceMaintenanceEffectsFilesystem`）                         |
| worker 包装 `createWorkerWorkspaceMaintenance`                                                                                 | 去掉 `recover`，只包三段命令                                                                                  |

bootstrap 的装配点（`daemonApplication.ts`、`daemonSession.ts`、`daemonModules/integration.ts`、`maintenanceJobBindings.ts`、`maintenanceWorkerGraph.ts`、`deploymentProfile.ts`、
托管 `crewstation.ts` / `crewstationMaintenance.ts` 与 standalone 的两个装配）改绑。RFC-294 的账：`tests/architecture/rfc294-review-offered-edge-dag.test.ts` 的债务账本清空；
`rfc294Target.ts` 与 RFC-294 design §3.1 的 Mermaid 里 source-control 的两条 required 边改为一条（`implements WorkspaceAnchorQueries`），`rfc294-design-parity` 的边数 111 → 110；
`architecture/counts.json` 的越图计数上限 1 → 0（写明理由）；`rfc376-structural-guards` 的基线一条、commons-manifest 的 `workspace-gc-prune-eligibility-kernel`（owner 与文件）随改。

## 2. 测试策略

- **先写、先在 HEAD 上跑绿**（T1）：行为对拍 `rfc724-workspace-prune-parity`——两个引擎上把下列场景跑一遍，录下文件系统效果的调用序列（含参数）、`tasks` 与维护认领 / 成员表的行差异、
  回执与日志行，提交成录制文件；改动后同一用例对着它比。场景：工作树段（单根、多仓、scratch 种类、只删已合并的合并 / 未合并、年龄未到、活跃跳过、目录已不在时补戳、未绑定、新旧租约、关闭）；
  删除失败 → 认领保留 → 恢复续完；iso 段（终态、未终态、`interrupted`、有活的子任务、已落终戳、没有任务行、别人的认领、持租、活跃、失败、认领被拒时放回 iso 租约）；收尾矩阵、并发收尾、
  在途收尾与恢复相遇（`inFlight` 的忙）；恢复（启动与周期的 webhook 接管、活跃跳过、遗留行补戳、无效或孤立的计划）；五段作业链与恢复作业；scratch / 孤儿 / partial 三段；托管适配器
  （辅助命令名与参数）。录制用例直接写库，T1 同时在 `tests/fixtures/rfc395-direct-write-ledger.json` 记一行。
- **升级在途**（P4）：用 HEAD 的写法把两种认领停在 `claimed` / `io-complete` / `db-finalized` / `cleanup-pending` / `recovery-required`，再由新代码经恢复与经收尾续完（两个引擎）。
- **守卫** `architecture/rfc724-workspace-prune-boundary`：P1 / P2（带负对照）、启动恢复的 `webhookClaims: 'all'`、维护 worker 图把回收参与方接进 task-execution 的命令（接线用例）。
- 既有的行为用例与助手换到新命令上，断言不动：`rfc165`、`rfc300`、`rfc349`、`rfc359-w3` / `w4` / `w7`、`rfc370`（三个文件）、`rfc381`、`rfc387`、`rfc395-o1`、`rfc710`、`single-nonroot`、
  `terminal-maintenance-watermark-coverage`、`rfc389-maintenance-worker-graph` 与四个助手（测试用的五段路由助手 `composeWorkspaceMaintenanceForTest`）；钉着形状或文本的
  `rfc294-review-offered-edge-dag`、`rfc317-workspace-phase`、`rfc389-maintenance-worker-root`、`rfc395-o1-cross-context-closure`、`rfc527`、`rfc551`、`terminal-status-single-source`、
  `rfc287-t13`、`rfc423`、`rfc363`、`rfc399`、`rfc338-maintenance-slices` 随改。
- 对拍文件进推送档的 PostgreSQL 通道（`TEST_BACKEND_POSTGRESQL_FILES`，规划器用例 27 → 28；实现门 S1）。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`（越图计数 1 → 0；计数的强制在 `rfc376-structural-guards`）、`tests/architecture/` 全目录、守卫清单（新守卫一行）、共享池。

## 3. RFC-294 演进

W5 第一步：回收的协议、认领与终戳归 task-execution，source-control 只做物理删除并如实回执（plan §4.3 R38）；source-control → task-execution 的越图边清掉（越图计数归零）。

## 4. 偏离与余项

- **偏离**：无。
- **余项**：W5 第二步（工作区引用不透明，参与方签名里的路径改为引用）、第三步（开发自动化的工作区按引用），W4-E5（快照合同与叙述作业）另立。

## 5. 设计门（2026-12-18，本会话派生的只读 subagent，只审功能）

在 `2ce6277fa` 的 scratch 副本里整批模拟实现（74 个文件），先在 HEAD 上录对拍再搬：39 个场景两个引擎（78/78）前后逐项相同；结论**通过（有应改，无 blocking）**，§0 的裁定没有被推翻。
应改已按上文改定：

- **S1** 参与方少一个方法：iso 段的候选来自 `listIsoTaskIds`，托管适配器在列举时记下宿主、删除没有任务行的容器时靠它 → 五个方法、同一实例（§0 第 2 条）；
- **S2** 撤下认领类型会让“未消费公开符号”计数红（0 → 2 → 1，上限 0）→ 五个都撤，两个类型进 `domain/ownership.ts`、放行表随改（§0 第 4 条）；
- **S3** P1 字面上做不到（指定的 required-SPI 适配器引用 task-execution 的 `composition/required-ports`，目标图允许）→ P1 改写（§0 第 7 条，proposal AC-2 同改）；
- **S4** 托管辅助命令的参数依赖完整记录 → 协议传完整的任务与挂载记录（§0 第 2 条）；
- **S5** 记录适配要搬、不能删（原样正文读记录形状）→ §0 第 1 条、§1；
- **S6** RFC-294 的 required 边、Mermaid、边数、越图计数、结构基线与 commons-manifest 的账 → §1；
- **S7** 四个变异只有门补的用例才抓（收尾的 `inFlight` 忙、认领被拒时放回 iso 租约、启动恢复的 `'all'`、worker 图的接线）→ §2；
- **小项**：录制用例要在直接写库账本记一行；启动恢复调的是 `recover` 不是收尾；`workspaceMaintenance` 变量名与 `finalizeClaimedWorkspace` 方法名保留（源码锁）。
- **实测**：门禁前后都过（越图计数 1 → 0，其余 KNOWN 列表不变）；架构与全部后端守卫 467 个文件 4,238 过；回收 / GC / 删除与改动的用例 102 个文件 SQLite 1,329 过、PostgreSQL（62 个引擎相关文件）
  691 过；其余 581 个使用方 4,162 过；共享进程两组都过。变异 33 个抓 32 个（1 个等价：JSON 键序不可观察），全在推送档。补丁 `rfc724-gate-sim.patch` 在 `2ce6277fa` 上干净应用；叠在 RFC-723 之上
  只有两个账本冲突（guard-manifest 的插行顺序、共享池重生成）。

## 6. 集中验证（2026-12-18，scratch 副本，与主树逐文件一致）

- **候选**：`2a9399157` 之上 77 个路径（设计门的模拟补丁叠在 RFC-723 之上：guard-manifest 的新行排到 RFC-723 那一行之后、共享池由同步脚本重生成；另把直接访问清单里一条过期的 `via` 改到新端口，
  design §0 第 2 条的记录类型按模拟的窄类型订正）；在副本里提交成 scratch 提交 `554378033`（有的守卫从 `git ls-files` 取语料）。录制文件 318 KB 按 HEAD 录下的原样保留（39 个场景里 36 个两个引擎相同，
  不为省体积改格式、动 HEAD 的录制）。
- **静态**：tsgo、eslint（`--max-warnings 0`，75 个现存的改动文件）、prettier（本 RFC 的文件；RFC-294 的 design.md 在 HEAD 上就不合 prettier、不在 `format:check` 里）、`lint:promises`、
  depcheck（5,163 个模块，0 / 0）、`architecture-report --gates`（两个越图计数都为 0）、`sync:backend-pool --check`（ro=838）全过。
- **核心层**（SQLite，种子 7240，CI 的分片执行器）：四片 26,580 过、0 失败、62 跳过。
- **两个引擎**（PostgreSQL 17）：受影响的 117 个用例文件里与引擎相关的 62 个，两个引擎全过（1,346 条；对拍 `rfc724-workspace-prune-parity` 78/78）。受影响的用例都不在迁移层。

## 7. 实现门（2026-12-18，本会话派生的只读 subagent，只审功能）

- **对象**：候选 `554378033`（`2a9399157` 之上）。门在改动前的代码 `2a9399157` 上用设计门的驱动重录对拍，78 份转写与 20 份在途行集（认领 id 之外）与提交的录制逐项相同（含设计门后补的两个场景）；
  另写一份改动前后对拍的探针，经真实的 daemon 应用与维护 worker 图、真实的 git 仓库、本地与托管两种适配器、两个引擎跑五组场景（收尾矩阵、删除失败再恢复、启动接管 webhook 认领、遗留行补戳、
  删除与收尾相遇、五段作业链、五种状态两类认领的恢复、托管的辅助命令）——转写全同。变异 45 个抓 41 个（1 个等价：字段次序），全在推送的核心层。结论：通过、无 blocking；应改一条、细节五条，处置如下。
- **S1（P3 / P4 的 PostgreSQL 一半推送时不跑）**：对拍文件不在 `TEST_BACKEND_POSTGRESQL_FILES` 里，核心层只跑 SQLite，两个引擎的承诺只在夜间档兑现 → 加进推送档的 PostgreSQL 通道
  （`scripts/ci/backend-shards.ts`，规划器用例 27 → 28），同 RFC-717～722。
- **N1**：生命周期消费者 `task-workspace-prune-nudge` 的绑定改成空操作没有用例红（改动前就如此，§0 第 5 条把它列为改绑的触发点）→ 守卫逐条钉住 daemon 会话里这条绑定的两句
  （活跃就返回，否则经 task-execution 的命令收尾；逐条比，防止合成一句“活跃才收尾”的反转），带负对照；变异复验抓到。
- **N2**：对拍依赖 `listGcCandidates` 的行序（没有 ORDER BY，三个场景两个引擎的调用次序本来就不同）→ 不改：今天稳定，加排序会改变调用次序、让对拍失去“与改动前相同”的意义；行序变化时再议。
- **N3**：commons-manifest 的 `workspace-gc-prune-eligibility-kernel` 一条写 owner 为 task-execution、文件里却留着 source-control 的 scratch 孤儿收割 → 该条只留 task-execution 的协议文件（孤儿收割不读任务状态，
  不再算本条），一条一个 owner。
- **N4**：守卫的 P1 只看静态 import / export，看不见 `import()` / `require` → 不改：结构守卫的普查看得见动态边，覆盖在那里。
- **N5**：`architecture-report --gates` 在计数超过上限时仍退出 0 → 记明：计数的强制在 `rfc376-structural-guards`（越图计数重现即红，门的变异 M30 实测），§2 的“门禁”一条按此理解。
- **复验**（同一 scratch 副本，提交成 scratch 提交）：tsgo、eslint、`sync:backend-pool --check`、`architecture-report --gates` 全过；`tests/architecture/` 全目录与规划器用例 1,625 过
  （补齐 N1 的期望之前，新钉的一条按实际代码不带分号红过一次，已按逐条比较改正）；新守卫、账本与规划器 35 过；N1 的变异（绑定改空操作）由新守卫抓到。

## 8. CI

- `8c08586e1`（实现，77 个代码、用例与账本路径 + 文档；连同此前本地提交的 RFC-723 Done 记账、RFC-724 设计门文档与 RFC-725 Draft 一起推送）的主 CI run 50454972370：**全绿**，28 格通过——
  后端核心四片、PostgreSQL 通道（含本 RFC 的对拍）、迁移层八片、前端两片、Ubuntu / Windows / macOS 的 e2e、两个系统的构建、lint 与类型检查、静态检查与设计链接；汇总门 `CI required` 通过；
  另 3 格按分档跳过。windows-platform run 50454972301 与 maintenance-soak-nightly run 50454972363 都成功。没有需要归因的红。
