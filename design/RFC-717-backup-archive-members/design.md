# RFC-717 技术设计：归档成员归各 owner 参与方（W9-E 第三批）

路径相对 `packages/backend/src`，另注明的除外。调研：只读 subagent，origin/main `8bb0cc3fd`，报告、探针与输出存于会话的 scratch（`w9e3/research.md`、`w9e3/probes.patch`、`w9e3/probe/out/`）；本文只取结论与依据。
设计门（§6）在 scratch 副本里实现了全部设计并量过；本文按它的发现改定（B1、S1～S5、N1～N5），实现以它的模拟补丁为起点。

## 0. 本次裁定（按用户 2026-12-04 授权；能力影响清单经用户 2026-12-18 确认，proposal §4）

1. **成员与 owner**（调研 §1.1）：`manifest.json` 与库是 system-operations 与 provider 的；`config.json` 是 system-operations 自己的（不立端口，复制从 platform 挪进 system-operations 的 infrastructure）；
   `workflows/<id>.yaml` 与 `skills/` 归 resource-catalog；`worktrees/<taskId>.{json,tar.gz}` 归 task-execution（git 机制是 source-control 的镜像上的 `runGit`，恢复持守护进程锁，照旧调用）。
2. **端口**（system-operations `application/ports/backupArchiveMembers.ts`，消费方拥有、窄、按成员命名，`composition/required-ports.ts` 再导出给 bootstrap 用类型）：
   - `WorkflowArchiveExport.exportWorkflows(destination, db): Promise<number>`；
   - `SkillsArchiveMember`：`contribute(root, appHome) → { files }`、`validate(extracted, { tableRows, rawDatabase }, { skipIntegrityCheck, refusal })`、`stage(extracted, staged) → { restored }`、`swap(staged, previous, appHome)`、`rollback(previous, appHome)`；
   - `WorktreeArchiveMember`：`capture(root, db) → { captured, skipped[] }`、`reconstruct(db, extracted, work, { checkpoint }) → { reconstructed[], skipped[] }`、`rollback(work, parkedRoot) → { parked[] }`（停放目录的布局归 system-operations，所以传 `parkedRoot`）；
   - `BackupArchiveMembers { workflows; skills; worktrees }` 是 bootstrap 装配的一捆；托管构建者只绑 `workflows`（`skills: null, worktrees: null`）。每次调用把库客户端传进去（SQLite CLI 懒开库；验证打开的是恢复出的代次）。
3. **owner 实现与装配**：resource-catalog（`infrastructure/local/archiveMembers.ts`，经 `composition/archiveMembers.ts` 交出）与 task-execution（`infrastructure/local/worktreeArchive.ts`，经 `composition.ts` 交出）**结构性**满足端口，
   不 import system-operations（RFC-562 守卫只许 task-execution 的适配器 import `required-ports`；有类型 import 即红，设计门 M39 实测）；类型在唯一的绑定点 `bootstrap/backupArchiveMembers.ts` 由编译器核对。
   `members` 是每个装配的必填输入：两个 provider 的守护进程（`bootstrap/daemonSessionAdapters.ts` → 备份快照与 `POST /api/restore` 的门）、`bootstrap/restoreDrivers.ts`（CLI 备份与恢复、经 `composeLocalDaemonDatabaseInstallation` 的启动步骤）、
   托管构建者（`bootstrap/crewstation.ts`、`bootstrap/crewstationMaintenance.ts`，只 `workflows`）、测试助手。漏绑是编译错误；两个守护进程的门另有经 `POST /api/restore` 的行为用例。
4. **顺序与日志**（调研 §2.2）：备份组装仍是库快照 → 配置 → 技能 → 工作流 → 工作区 → 清单；恢复的门、暂存、替换（步骤名 `config-swapped` / `skills-swapped` / `pointer-*` 不变）、验证（计数 → 归一 → 工作区重建 → 恢复事件 → 清首写标记）、清理顺序不变；回执（`members`）不变。
   恢复日志的结果新增两个**可选**字段 `worktreesSkipped`、`worktreesParked`，有界（同回执 200 / 500），**只在非空时写**，所以常见情况下与 RFC-715 的字节相同（字节预言钉住）。
   日志 schema 处处 `.strict()`（`domain/restoreOperation.ts`），只认 RFC-715 的二进制读到带这两个字段的日志会拒绝（设计门 S3 实测 `restore-operation-corrupt`）：RFC-715 尚未发布（最新的 v0.20.1 是 2026-12-04，早于 RFC-715），
   所以 RFC-715 与 RFC-717 一同进入下一个发布；不会有只含 RFC-715 的发布版去读这种日志（§5）。
5. **D2（续做重做半成品）**：工作区成员在操作的工作目录里记它建的工作区：`work/worktrees/<taskId>.started` / `.done`，内容 `{worktreePath, repoPath}`，落盘（临时文件、fsync、改名、目录 fsync）。
   `.started` 只在路径缺失时、在 `git worktree add` **之前**写；重建之前删去陈旧的 `.done`。判定表（纯判定在 task-execution 的 `domain/worktreeArchive.ts`——成员与标记归 task-execution，放 system-operations 的 domain 会撞 RFC-562，设计门 S2 / M45）：

   | 记录                  | 路径 | 动作                                                       |
   | --------------------- | ---- | ---------------------------------------------------------- |
   | 任意                  | 缺失 | 建                                                         |
   | 无 `.started`         | 存在 | 从不碰（“已存在、不覆盖”）                                 |
   | `.started` + `.done`  | 存在 | 算作已重建，不重做                                         |
   | `.started` 无 `.done` | 存在 | 重做：删去、`git worktree prune`、`git worktree add`、覆盖 |

   `result.worktreesReconstructed` 跨尝试累计；跳过的进 `worktreesSkipped`。新的 RFC-398 杀点 `restore-worktree-added`（`git worktree add` 之后、覆盖之前），以选项传给成员。
   重做删去记录路径上的一切：在失败的尝试与 `restore resume` 之间对这棵半成品做的修改随之丢失（用户确认的语义；`docs/disaster-recovery.md` 写明）。

6. **D3（退回停放）**：SQLite 退回时**先**停放，再按 RFC-715 的指针 → 配置 → 技能 → 代次：工作区成员把**每一棵有记录且还在磁盘上的**工作区（`.started`，有无 `.done` 都算——都是本次操作建的；只停 `.done` 会留下失败于工作区步骤的恢复的半成品，设计门 S1）
   移到 `restore-operations/<op>/rolled-back-worktrees/<taskId>[-n]/`——**在 `work/` 之外**：退回之后用例立刻 `removeWorkFiles(id, [])` 清空整个 `work/`（`application/restoreOperations.ts`、`infrastructure/local/fileRestoreOperationJournal.ts`），停在里面的会被删掉（设计门 B1 实测）。
   跨设备（EXDEV）时退为保留链接的复制再删除；然后对每个镜像 `git worktree prune` 摘掉登记。日志记 `worktreesParked`；`restore rollback` 的输出列出停放的路径（N4）。没有记录的（恢复之前就存在的）从不碰；PostgreSQL 无退回（RFC-715）。
   先停放：停放失败时指针、配置与技能都还没动，退回可以重试。
7. **技能门两个引擎一致**：`validate` 拿中立的事实判“有技能行、无技能目录”就拒绝；`--skip-integrity-check` 时跳过（两个引擎，对 SQLite 是新增的越过，proposal §4 第 1 条的更正）；HTTP 一律不跳过。
   SQLite：`validateBackupForStage` 收必填的 `checkPayload`，适配器以 `rawDatabase` 绑定成员，由 resource-catalog 读自己的行。PostgreSQL：`inspectPortableDatabaseBackup` 加 `inspectExtracted` 钩子（解包删除之前），以逻辑清单的 `tables[].rowCount` 调 `validate`。
   两个引擎的暂存都再核一次（PostgreSQL 的再核只在接管来的旧格式暂存操作上可达——它们的门没有这道检查）。
8. **符号链接保持相对**：`platform/persistence/treeCopy.ts` 的 `copyTreePreservingLinks`（Bun 1.4.3 `cpSync` 的 `verbatimSymlinks`：设计门在 macOS 实测相对、`../`、绝对与悬空链接都原样，模式与空目录保留；Linux 由 CI 的用例覆盖），`isRealDirectory` 一并挪来。
   用于贡献、原样拷贝、恢复前的配置与技能拷贝、暂存、互换与停放的回退复制；**并用于技能库自己的版本快照复制**（resource-catalog 的生命周期、版本与版本恢复内容存储，设计门 N3 读出 5 处 `cpSync`）——否则 `versions/v<n>/files/` 在备份之前就已带着指向家目录的绝对链接，换家目录恢复后照样指错。
   已有家目录里已经被改写成绝对的链接不回写。
9. **删除与落位**：`platform/persistence/portableApplicationAssets.ts`、`portableBackupArchive.ts`、`worktreeBackup.ts`、`workflowCatalogPredicate.ts` 删去；组装与成员类型到 system-operations 的 `infrastructure/local/portableBackupPayload.ts`，`stampForFilename` 到 `backupPublication.ts`；
   tar 捕获与重建到 task-execution 的 `infrastructure/local/worktreeArchive.ts`；目录谓词到 resource-catalog 的 `infrastructure/workflowCatalogPredicate.ts`（唯一的用户）；`assertBackupSkillsPayload` / `dbHasSkillRows` 从 platform 删去。
   工作流导出复用 resource-catalog 的 `decodeStoredWorkflowDefinition`：定义迁移抛出的非校验错误从原样逃逸变为 422 `workflow-definition-corrupt`（备份照样失败；RFC-662 普查 422×4 → ×2）。重建之前按名排序元数据文件（HEAD 用未排序的 `readdirSync`，Linux 上顺序不定）。
   两个引擎共用一个技能互换实现（PostgreSQL 也停放一个空的 `previous/skills`，用户不可见）。
10. **守卫与账本**：RFC-317 的两条成员例外清零，负向探针的键换成 `authLoginPolicy|platform/persistence/hostedInstallationSeed.ts`；RFC-457 加 `MOVED_ON`（挪到 owner 的两个文件），平台纯度按余下 6 个核；RFC-454 扫整个 platform 树；RFC-223 PR-5 的源码锁改指 `checkSkillsPayload(`、`members.skills.swap(`、成员的 `renameSync(live, parked)` 与归一之后的 `members.worktrees.reconstruct(`；
    RFC-716 守卫 #1 照旧（`(opts?.archive ?? tarGz)(` 形式保留）；新守卫 `tests/architecture/rfc717-archive-member-guards.test.ts` 与清单行。随之更新（设计门逐项实测红）：`bootstrap/backupArchiveMembers.ts` 进 `tests/architecture/census.ts` 的 `BOOTSTRAP_FILES`（RFC-317 T22 R1）、
    W8 能力对账本 `NAME_BLIND_PAIR_COUNT` 1 → 2 并以跨引擎门一致性用例作见证（PostgreSQL 适配器不再 import `platform/persistence/sqlite/`，露出既有的 `RestoreGenerationAdapter` 一对）、W5-T19f 引擎账本 +2、W5-T19d 覆盖 32 → 33、`test-suite-policy` 的 `ALLOWED_SKIP_COUNTS` +2、池同步、`tests/backup.test.ts` 改指。
    带 PostgreSQL 一半的 rfc717 用例登记进 PostgreSQL 通道（`scripts/ci/backend-shards.ts` 的 `TEST_BACKEND_POSTGRESQL_FILES` 20 → 22，RFC-627 不变式），每次推送都跑两个引擎（设计门 S4：只放核心分片则 PostgreSQL 一半只在夜跑）。不新增 `REQUIRED_CONTEXT_EDGES`。

## 1. 盘点（调研 §1）

- 成员的生产者、消费者与 owner 见调研 §1.1 的表（逐项 `file:line`）；装配点见 §1.2；只因成员而存在的守卫例外见 §1.3（RFC-317 两条 + 位置 / 源码锁；设计门补出 `tests/backup.test.ts` 在模块顶层读被删的文件）。
- 托管归档只有库、`manifest.json`、`workflows/` 与 `hosted-backup.json`（配置与技能在托管库里，实测）。

## 2. 设计

- **domain**：task-execution `domain/worktreeArchive.ts`（D2 判定表、D3“有记录且在盘上就停放”）。system-operations 的 domain 只多两个可选结果字段。
- **application**：端口（§0 第 2 条）；备份用例的组装是“库快照 + 配置 + 成员参与方”；恢复的门、暂存、互换、验证与退回调用参与方。
- **infrastructure**：system-operations 的 `portableBackupPayload.ts` 与配置成员；两个 provider 的恢复适配器（门、暂存再核、互换、验证、SQLite 退回先停放）；resource-catalog 的工作流导出与技能成员；task-execution 的工作区成员（捕获、重建含 D2、停放含 D3）。
- **bootstrap**：`bootstrap/backupArchiveMembers.ts` 与 §0 第 3 条的装配点。
- **platform**：只留中性机制（tar、`treeCopy.ts`、发布步骤、逻辑库机制）。
- **inbound**：`cli/restore.ts` 的 `restore rollback` 输出停放的路径。

## 3. 测试策略

- **字节预言**（手写，不从被测代码生成，RFC-398 规则）：`tests/rfc717-archive-member-oracle.test.ts` + 接缝 `tests/helpers/archiveMemberOracle.ts`（只有接缝随挪动改）；挪动之前在 HEAD 上跑绿、之后在候选上跑绿，两个引擎。
  钉住：工作流 YAML 的字节与 sha256、工作区元数据 JSON 的文本与键序、捕获结果与跳过原因、tar 条目、全新工作目录里的重建与恢复出的树（模式、大小、sha256）与 `git status`、回执 `members`、归档条目、清单、配置字节、技能树、原样拷贝与恢复前拷贝的条目、两个引擎的日志步骤与整个结果、托管 YAML 等于独立部署。
  夹具加一个保留锚点的工作流行（目录谓词排除它），使谓词在推送 CI 上被抓（设计门 M01 只在迁移层被抓）。
- **缺陷回归**：D2（重建中途被打断 → 续做后完整、结果记跳过、已完成的不重做、之前存在的不碰）、D3（退回停放到 `rolled-back-worktrees/`、`git worktree list` 不再有、失败于工作区步骤的半成品也停放、没有记录的不碰）、技能门两个引擎一致与 CLI 越过、相对符号链接（备份、两个引擎的恢复、原样拷贝、恢复前拷贝、退回、技能库版本快照）。
- **顺序钉住**（设计门存活的变异）：`.started` 在 `git worktree add` 之前写（源码锁，M19）；退回先停放——注入停放失败，指针、配置与技能都不动、可重试（M44）；PostgreSQL 暂存再核以接管来的旧格式暂存操作测到，否则删去（M33）。
- **杀点矩阵**（真实进程，两个引擎）：夹具加一个运行中的任务与一棵 `backup --include-worktrees` 捕获的工作区（每个用例先删掉工作区，续做或下一次启动必须完整重建）；新格：冷与暂存的 `restore-worktree-added`、SQLite 的 `restore rollback` 停放、两个引擎的 CLI 技能门与 `--skip-integrity-check`。
- **守卫**：§0 第 10 条。**共享进程**：多个装配应用的用例文件在一个 `bun test` 进程里（不加 `--isolate`）跑一遍，暴露进程级登记表的冲突（RFC-716 的教训）。

## 4. RFC-294 演进

- 成员数据的读写回到 owner：resource-catalog（工作流、技能）、task-execution（工作区）；system-operations 只编排，经自己拥有的端口；bootstrap 唯一装配；platform 只剩中性机制。
- RFC-317 的两条 platform 例外清零；不新增 facade、不新增跨 context 的内部 import 与边。

## 5. 偏离与余项

- 原样拷贝（迁移前、恢复前）与 `pre-restore-fs` 的技能目录仍按字节复制（不经技能参与方），因 RFC-716 钉住了这种格式（降级路径）；只换成保留链接的复制。
- 旧纪元 `restore-backup`（`infrastructure/epochSwitch/restoreFiles.ts`）自己搬配置与技能：冻结的转换路径，作为明列的例外。
- `contents.skills` 在独立部署是文件数、在托管是行数：只记，不改合同。托管（RFC-370）的对齐：RFC-718。
- **发布约束**：RFC-715 与 RFC-717 须在同一个发布里（§0 第 4 条）；只回退 RFC-717 而保留 RFC-715 的构建读不了带非空 `worktreesSkipped` / `worktreesParked` 的日志——这样的构建不发布即无影响。
- 已有家目录里被旧复制改写成绝对路径的技能链接不回写（只有之后的复制保留相对）。

## 6. 设计门（2026-12-18，本会话派生的只读 subagent，只审功能）

在 `eddbbf431` 的 scratch 副本里实现了全部设计（81 个文件），补丁在 `eddbbf431` 与 `3bbfa4588` 上都干净地应用；结论 blocking（B1），另有 S1～S5 与 N1～N5，全部按上文改定：

- **B1** 停放到 `work/` 之下会被退回随后的 `removeWorkFiles` 清掉（实测停放之后 `work/` 为空、原路径也没了）→ 停到 `rolled-back-worktrees/`（§0 第 6 条）。
- **S1** 只停 `.done` 会留下失败于工作区步骤的恢复的半成品 → 停所有有记录且在盘上的；**S2** 判定放 system-operations 的 domain 撞 RFC-562 → task-execution 的 domain；**S3** 日志 strict → 可选、非空才写、与 RFC-715 同发布；
  **S4** PostgreSQL 一半要进 PostgreSQL 通道（写成的预言在 HEAD 上就红 RFC-627 不变式）；**S5** 新 bootstrap 文件要进 `BOOTSTRAP_FILES`。
- **N1** 账本的机械更新（§0 第 10 条）；**N2** 存活的变异（M19、M33、M44、M01，§3 的“顺序钉住”与预言夹具）；**N3** 技能库版本快照的 `cpSync`（§0 第 8 条扩到它们）；**N4** `restore rollback` 输出停放路径；**N5** D2 重做的语义写进文档。
- **实测**：字节预言在 HEAD 与候选上都绿（两个引擎），调研的金样逐字节复现（两处更正：调研的 `git status` 丢了 ` M` 的前导空格；PostgreSQL 恢复按配置 schema 重写 `config.json`，预言只钉稳定字段）；
  探针 D2 从“验证、重建 0、40 个文件剩 19 个”翻为“重建 1、40 个齐”，D3 从“留在原位与登记里”翻为“停放、不在原位与列表”，技能门 PostgreSQL 从“接受”翻为“拒绝”；杀点矩阵 SQLite 37 → 41 格、PostgreSQL 33 → 36 格全过；
  成员之外的行为（RFC-715 / 716、提供方切换、纪元切换、自动升级、启动、诊断、CLI、托管）不变；门禁（tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、架构用例 1586 过）全过；共享进程（16 个装配应用的文件、不加 `--isolate`）118 过；
  变异 50 个、抓到 47 个（存活的三个见 N2）。
