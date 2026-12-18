# RFC-717 技术设计：归档成员归各 owner 参与方（W9-E 第三批）

路径相对 `packages/backend/src`，另注明的除外。调研：只读 subagent，origin/main `8bb0cc3fd`，报告、探针与输出存于会话的 scratch（`w9e3/research.md`、`w9e3/probes.patch`、`w9e3/probe/out/`）；本文只取结论与依据。

## 0. 本次裁定（按用户 2026-12-04 授权；能力影响清单经用户 2026-12-18 确认，proposal §4）

1. **成员与 owner**（调研 §1.1）：`manifest.json` 与库是 system-operations 与 provider 的；`config.json` 是 system-operations 自己的（不立端口，复制从 platform 挪进 system-operations 的 infrastructure 助手）；
   `workflows/<id>.yaml` 与 `skills/` 归 resource-catalog；`worktrees/<taskId>.{json,tar.gz}` 归 task-execution（git 机制是 source-control 的镜像上的 `runGit`，恢复持守护进程锁，照旧调用）。
2. **端口**（system-operations `application/ports/backupArchiveMembers.ts`，消费方拥有、窄、按成员命名）：
   - `WorkflowArchiveExport { exportWorkflows(destination, db): Promise<number> }`；
   - `SkillsArchiveMember { contribute(root, appHome): Promise<{ files }>; validate(extracted, incoming: { tableRows | null; rawDatabase | null }, options: { skipIntegrityCheck }): Promise<void>;`
     `stage(extracted, staged): Promise<{ restored }>; swap(staged, previous, appHome): Promise<void>; rollback(previous, appHome): Promise<void> }`；
   - `WorktreeArchiveMember { capture(root, db): Promise<{ captured; skipped[] }>; reconstruct(db, extracted, work): Promise<{ reconstructed[]; skipped[] }>; rollback(work, appHome): Promise<{ parked[] }> }`；
   - `BackupArchiveMembers { workflows; skills; worktrees }` 是 bootstrap 装配的一捆。每次调用把库客户端传进去（SQLite CLI 懒开库；验证打开的是恢复出的代次）。
3. **owner 实现**：resource-catalog（`infrastructure/local/…` + `composition/…`）结构性地满足前两个端口（RFC-562 守卫只许 task-execution 的适配器 import system-operations 的 `required-ports`，所以不 import 端口类型）；
   task-execution 实现工作区成员。bootstrap 新增 `bootstrap/backupArchiveMembers.ts` 组一捆，装配到：两个 provider 的守护进程（它们跑 `POST /api/restore` 的门，**必须**绑技能校验，调研 §6.4）、
   `composeLocalSystemOperations` 的 CLI 备份与恢复、`LocalRestoreDrivers`（启动步骤与两个 CLI 命令）、托管构建者（只绑 `workflows`）、测试助手。
4. **顺序与日志不变**（调研 §2.2）：备份 `assemble` 仍是库快照 → 配置 → 技能 → 工作流 → 工作区 → 清单；恢复的门、暂存、替换（步骤名 `config-swapped` / `skills-swapped` / `pointer-*` 不变）、
   验证（计数 → 归一 → 工作区重建 → 恢复事件 → 清首写标记）、清理与退回顺序不变；回执（`members`）与恢复日志的 schema 不变——进行中的操作与较早的二进制照常。
5. **D2**（续做重做半成品）：工作区成员在操作的工作目录里记它建过的工作区（`work/worktrees/<taskId>.started` / `.done`，落盘）；续做时 `.started` 无 `.done` 的那棵删去、`git worktree prune`、重建；
   恢复之前就存在的（没有 `.started`）照旧“已存在、不覆盖”。跳过的工作区与原因进结果（`worktreesSkipped`，回执与日志的现有字段之外的结果字段是可选的，旧日志照读）。纯判定放 `domain/restoreOperation.ts`。
6. **D3**（退回停放）：SQLite 退回时，工作区成员把带 `.done` 标记的（本次恢复建的）工作区移到 `restore-operations/<op>/work/rolled-back-worktrees/<taskId>/`，`git worktree prune` 摘掉登记；结果记停放清单。PostgreSQL 无退回（RFC-715）。
7. **技能门两个引擎一致**：`validate` 拿中立的事实（逻辑清单里的每表行数，或原样 SQLite 文件）判“有技能行、无技能目录”就拒绝；`--skip-integrity-check` 时跳过（对 SQLite 是新增的越过，proposal §4 第 1 条的更正）。
   PostgreSQL 的门从此调用它（调研实测今天没有）。
8. **符号链接保持相对**：所有技能复制（贡献、原样拷贝、恢复前配置与技能拷贝、暂存、互换）改用一个保留链接原样的复制助手（platform 中立机制；`cpSync` 的 `verbatimSymlinks` 或逐项复制，设计门核 Bun 是否支持）；用例覆盖相对链接。
9. **删除与落位**：`platform/persistence/portableApplicationAssets.ts` 整个删去；`assemblePortableBackupPayload` 与成员类型从 `platform/persistence/portableBackupArchive.ts` 挪进 system-operations（`stampForFilename` 留或挪，`backupPublication.ts` 在用）；
   `assertBackupSkillsPayload` / `dbHasSkillRows` 从 platform 删去（`validateBackupForStage` 收技能参与方）；`workflowCatalogPredicate` 随工作流导出归 resource-catalog（若无别的用户）。工作区的 tar 机制（`platform/persistence/worktreeBackup.ts`）随捕获与重建归 task-execution。
10. **守卫**：RFC-317 的两条成员例外（`tests/architecture/rfc317-table-ownership.test.ts:518-525`）清零，负向探针的键（`:635-660`）换成仍存在的例外；RFC-457、RFC-454 的位置锁与 RFC-223 PR-5 的源码锁改指参与方；
    RFC-716 守卫 #1（最终名只经不覆盖发布）照旧；不新增 `REQUIRED_CONTEXT_EDGES`（结构性绑定）。

## 1. 盘点（调研 §1）

- 成员的生产者、消费者与 owner 见调研 §1.1 的表（逐项 `file:line`）；装配点见 §1.2；只因成员而存在的守卫例外见 §1.3（RFC-317 两条 + 四处位置 / 源码锁）。
- 托管归档只有库、`manifest.json`、`workflows/` 与 `hosted-backup.json`（配置与技能在托管库里，实测）。

## 2. 设计

- **domain**（`domain/restoreOperation.ts`）：D2 的重做判定（`.started` 无 `.done` → 重做；没有 `.started` → 已存在、不覆盖）、D3 的停放判定（只停 `.done` 的）。
- **application**：端口（§0 第 2 条）；备份用例的组装改为“库快照 + 配置 + 成员参与方”；恢复的门、暂存、互换、验证与退回调用参与方。
- **infrastructure**：system-operations 的组装与配置助手（自 `portableBackupArchive.ts` 挪来）；两个 provider 的恢复适配器改调参与方；resource-catalog 的工作流导出与技能成员；task-execution 的工作区成员（含 D2 / D3）。
- **bootstrap**：`bootstrap/backupArchiveMembers.ts` 与 §0 第 3 条的装配点。
- **platform**：只留中性机制（tar、保留链接的复制、发布步骤）；删去成员代码。

## 3. 测试策略

- **字节预言**（手写，不从被测代码生成，RFC-398 规则）：调研 §2.4 的工作流 YAML（逐字与 sha256）、工作区元数据 JSON 的键序、捕获的 tar 条目、重建结果与 `git status`、回执 `members`、恢复日志的步骤与结果；
  两个引擎相等；托管构建者的 YAML 与独立部署相同；可选：`8bb0cc3fd` 生产者的冻结副本作为随机夹具的独立预言。
- **缺陷回归**：D2（重建中途被打断 → 续做后工作区完整、结果记跳过）、D3（退回停放、`git worktree list` 不再有）、技能门两个引擎一致与 CLI 越过、相对符号链接（备份、恢复、原样拷贝）。
- **杀点矩阵**（真实进程，两个引擎，迁移层）：夹具加一个运行中的任务与一棵捕获的工作区，新增一个在工作区步骤里的杀点。
- **守卫**：RFC-317 例外清零、位置与源码锁改指、RFC-562 结构性绑定、守护进程装配必须绑技能校验（源码锁或行为用例）。
- **随改**：`rfc213-worktree-capture`、`rfc359-w9-system-operations-application-assets-conformance`、`rfc395-a2-task-subject`、`epoch1-permission-text-backup`、`rfc349-postgresql-provider-backup`、
  `rfc223-pr5-boot-restore-wiring`、`rfc349-postgresql-restore-assets`、`backup.test.ts`、`rfc716-*`、`tests/helpers/backups.ts`、`tests/helpers/restoreOperations.ts`。

## 4. RFC-294 演进

- 成员数据的读写回到 owner：resource-catalog（工作流、技能）、task-execution（工作区）；system-operations 只编排，经自己拥有的端口；bootstrap 唯一装配；platform 只剩中性机制。
- RFC-317 的两条 platform 例外清零；不新增 facade、不新增跨 context 的内部 import 与边。

## 5. 偏离与余项

- 原样拷贝（迁移前、恢复前）与 `pre-restore-fs` 的技能目录仍按字节复制（不经技能参与方），因 RFC-716 钉住了这种格式（降级路径）；只换成保留链接的复制。
- 旧纪元 `restore-backup`（`infrastructure/epochSwitch/restoreFiles.ts`）自己搬配置与技能：冻结的转换路径，作为明列的例外。
- `contents.skills` 在独立部署是文件数、在托管是行数：只记，不改合同。
- 托管（RFC-370）的对齐：RFC-718。
