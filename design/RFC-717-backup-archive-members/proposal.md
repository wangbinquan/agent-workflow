# RFC-717 物理恢复第三批：归档成员归各 owner 参与方（RFC-294 W9-E）

- **状态**：Done（2026-12-18；实现 `70348108`）。Draft 时的记载：Draft（2026-12-18）。调研完成（只读 subagent，origin/main `8bb0cc3fd`；两个引擎上的真实运行与探针，读码与实测分开标注）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：
  按授权记为已批准，取舍由本会话裁定（design §0），可推翻；§4 的能力影响清单已于 2026-12-18 呈用户逐项确认。设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §4.6 W9-E、§7.1 AC-17。前两批 [RFC-715](../RFC-715-restore-operation-protocol/proposal.md)（恢复）、[RFC-716](../RFC-716-backup-publication-protocol/proposal.md)（备份）已 Done；
  托管（RFC-370）的对齐项另立 RFC-718（用户 2026-12-18 已批准其一组变化）。

## 1. 背景（调研于 `8bb0cc3fd` 的代码与实测）

- **成员由不是它主人的代码组装与读回**：工作流 YAML（resource-catalog 的 `workflows` 表）与工作区的任务行（task-execution 的三张表）由 `platform/persistence/portableApplicationAssets.ts` 读；
  恢复门对技能载荷的检查由 `platform/persistence/sqlite/systemProviderRestore.ts` 读 resource-catalog 的 `skills` 表；`skills/` 目录由 platform 与 system-operations 的代码复制、暂存、互换与停放。
  RFC-317 的表归属守卫正好为此留着两条例外。
- **恢复里的成员步骤有两处缺陷**（实测，两个引擎）：
  - D2：工作区重建在覆盖到一半时被打断，续做把这棵半成品当“已存在”跳过——报 `verified`、重建 0 个，磁盘上 40 个文件只有 19 个；
  - D3：SQLite 退回恢复之后，恢复重建的工作区还留在磁盘上、仍在 git 里登记。
  - （同一调研的 D1——归一提交之后被打断的恢复续做不了、PostgreSQL 上卡死——属 RFC-715，已由 `f33cb0279` 修。）
- **两个引擎对技能载荷的门不一致**：库里有技能行、归档里却没有 `skills/` 的备份，SQLite 拒绝，PostgreSQL 接受并恢复出一个空目录（技能行指向不存在的目录）。
- **技能里的相对符号链接被改成绝对路径**：所有技能复制都用 Bun 的 `cpSync`，它把相对链接改写成指向源家目录的绝对路径；恢复到另一个家目录时链接指错地方。

## 2. 目标

1. 归档成员归各自 owner：工作流导出与技能成员归 resource-catalog，工作区的捕获与重建归 task-execution，配置仍是 system-operations 自己的；system-operations 只编排，经 application 端口调用，bootstrap 唯一装配；
   两个 provider 的备份与恢复（门、暂存、替换、验证、退回）与托管构建者的工作流导出都走参与方。
2. 字节不变：工作流 YAML、工作区元数据与捕获内容、回执的成员、恢复日志的步骤，迁移前后逐字节相同（两个引擎、托管与独立部署一致），用手写的预言钉住；唯一的有意变化是下面第 5 条的符号链接。
3. 修 D2：续做的恢复重做本次留下的半成品工作区（删去、清理登记、重新建）；跳过的工作区连同原因记进结果。
4. 修 D3：退回恢复时，把本次恢复重建的工作区停放到操作目录、从 git 登记里摘掉；恢复之前就存在的工作区从不碰。
5. 技能复制保留相对符号链接（备份、原样拷贝、恢复前的配置与技能拷贝、暂存、互换都一样）。
6. PostgreSQL 恢复门与 SQLite 一致地拒绝“有技能行、没有技能目录”的归档；两个引擎上 CLI 的 `--skip-integrity-check` 都可越过。
7. 守卫：RFC-317 为此留的两条例外清零，`platform/persistence/portableApplicationAssets.ts` 删去，不新增跨 context 的边。

## 3. 非目标

- 托管（RFC-370）的对齐（RFC-718）；`contents.skills` 在独立部署是文件数、在托管是行数的口径不一（只记）。
- 旧纪元的 `restore-backup`（冻结的转换路径，有自己的日志）继续自己搬配置与技能。
- 原样拷贝与恢复前的配置 / 技能拷贝仍按字节复制技能目录（RFC-223 PR-5：技能随库字节走；RFC-716 钉住了这种格式），只是不再改写符号链接。

## 4. 能力影响清单（用户 2026-12-18 逐项确认，CLAUDE.md RFC 工作流第 7 条）

1. **PostgreSQL 恢复拒绝“库里有技能行、归档里没有技能目录”的备份**（与 SQLite 一致）；CLI 的 `--skip-integrity-check` 越过。**用户确认：两个引擎都拒绝。**
   更正：提问时说“CLI 照样可越过”，而今天 SQLite 的这道检查其实不看这个 flag（`platform/persistence/sqlite/systemProviderRestore.ts` 的 `assertBackupSkillsPayload` 无条件执行）；
   本 RFC 按提问时的描述实现——两个引擎都拒绝、`--skip-integrity-check` 都可越过（对 SQLite 是新增的越过，不收缩任何能力）。
2. **退回恢复时停放本次恢复重建的工作区**（移进操作目录、摘掉 git 登记），不删除；恢复之前就存在的工作区不碰。**用户确认：停放。**
   设计门补正：停放处是 `restore-operations/<op>/rolled-back-worktrees/<taskId>/`（在会被退回清空的 `work/` 之外），失败于工作区步骤的恢复留下的半成品也停放（design §0 第 6 条）。
3. **技能里的相对符号链接保持相对**：新写的归档与恢复出的技能目录里，相对链接不再被改成指向源家目录的绝对路径（内容变化）。**用户确认：修。**
   技能库自己的版本快照里不会有链接（技能库拒绝含符号链接的技能树，design §0 第 8 条），不涉及；已有归档里已被改写的链接不回写。
4. 只列、不收缩：续做的恢复重做本次留下的半成品工作区（D2，原来是错误地跳过）；之前就存在的工作区仍从不覆盖。

## 5. 用户可见变化

- 跨家目录恢复的技能里，相对符号链接指向正确的位置。
- PostgreSQL 上恢复缺技能目录的备份时给出与 SQLite 相同的拒绝；CLI 可用 `--skip-integrity-check` 越过（两个引擎）。
- 被打断后续做的恢复把工作区完整重建；`restore rollback` 之后，恢复重建的工作区在 `restore-operations/<op>/rolled-back-worktrees/` 下可找回（命令输出列出路径），不再残留在原位与 git 登记里。
- `restore status`、`restore resume` 与 `restore rollback` 的输出多一行 `worktrees: N not rebuilt: …`，列出验证没有重建的工作区与原因（同机恢复时还在盘上的每一棵都在其中；实现门 N5 补记）。

## 6. 验收标准

- **AC-1**：两个引擎上，备份的工作流 YAML、工作区元数据与捕获内容、回执的 `members`、恢复日志的步骤与结果，与调研记录的现状逐字节相同（手写预言；托管构建者的 YAML 与独立部署相同）；只有带相对符号链接的技能按第 5 条变化。
- **AC-2**：RFC-317 的两条成员例外清零，`portableApplicationAssets.ts` 不再存在，守卫与账本都过，没有新增跨 context 的边。
- **AC-3**：恢复在重建工作区的中途被杀（真实进程，两个引擎），续做后工作区完整（与未被打断的一样），结果记下重建与跳过的工作区。
- **AC-4**：SQLite 恢复之后 `restore rollback`：本次恢复重建的工作区（含失败于工作区步骤的半成品）被停放到 `restore-operations/<op>/rolled-back-worktrees/`、不在原位、不在 `git worktree list`，命令输出列出它们；之前就存在的工作区原样。
- **AC-5**：技能里的相对符号链接在备份、恢复（两个引擎）与原样拷贝里都保持相对。
- **AC-6**：PostgreSQL 与 SQLite 都拒绝有技能行、无技能目录的归档；CLI 的 `--skip-integrity-check` 在两个引擎上都越过它。
