# RFC-749 技术设计

产品内容见 [proposal](./proposal.md)，任务见 [plan](./plan.md)。行号以提交 `2b8782964` 为准。

路径缩写：`S` = `packages/backend/src`，`RC` = `S/modules/resource-catalog`，`SO` = `S/modules/system-operations`，`PF` = `S/platform`，`BT` = `packages/backend/tests`。

## 1. 今天

### 1.1 三段旧代码

| #   | 在哪里                                                            | 做什么                                                                                    | 谁调用                                                                                                                                                      |
| --- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `RC/infrastructure/skills/skillOperationRecovery.ts`（171 行）    | 每次启动：`skill_operations` 里还活动的行，逐行做完、撤销或挡住那个技能；再清没有主人的锁 | 只有启动步骤 `skill-operation-recovery`（`RC/infrastructure/skills/skillCatalogBootAdapter.ts:35-51`）。步骤本身留下，它还了结今天的记录（`:43-49`）        |
| 2   | `RC/composition/intentApply.ts:76-97`                             | 把旧版本留下的、已提交的意图改动做完                                                      | `S/bootstrap/daemonModules/intent.ts:134`、`S/bootstrap/maintenanceWorkerGraph.ts:381`                                                                      |
| 3   | `RC/infrastructure/resourcePackageOperationRecovery.ts`（331 行） | 资源包导入的同一件事                                                                      | `RC/composition/resourcePackageMaintenance.ts:36-62`。托管没有这一段，遇到就抛错（`RC/infrastructure/crewstation/crewstationArtifacts.ts:32-35`、`:45-47`） |

`skill_operations` 的行只有 v0.19.3 与更早的写。第 2、3 段处理的是带 `recovery` 字样的记录，它们只由转换器写出，每一条碰过技能的旧记录都有，不管当时做完没有，而且转换器不标“已完成”。所以转换之后的第一轮要把它们全看一遍。

跑过（SQLite，真的代码，三轮）：操作停在 `done` 的，第一轮完成；转换器中途结束的（停在 `db-committed`），**今天就永远完不成**，每小时一行警告；没有第 2 段时，两种都完不成。

### 1.2 库在哪里被升上去

| 入口                                           | 走的是                                                                                                                           |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `start`                                        | `S/bootstrap/standalone.ts:226` → `SO/application/epochBootAdmission.ts:41-83`：先把到期的恢复做完，再判断，要转换就起一个子进程 |
| `migrate`                                      | `S/bootstrap/migrate.ts:11` → `SO/application/databaseMigrateCommand.ts:45-68`                                                   |
| `db migration …`                               | `S/main.ts:203-216`                                                                                                              |
| `restore <旧备份>`                             | `S/main.ts:350-368`                                                                                                              |
| 托管的数据库作业                               | `S/bootstrap/deployment.ts:57`                                                                                                   |
| 新格式、库版本落后（每一条会打开数据库的命令） | `PF/persistence/databaseProviderRuntime.ts:601-645`（SQLite）、`:776-798`（PostgreSQL）                                          |
| 新格式的旧备份，恢复时顺带升                   | `SO/infrastructure/local/sqliteRestoreGeneration.ts:273-279`、`SO/infrastructure/portableDatabaseRestore.ts:97-116`              |

## 2. 拒绝

**一条底线：新格式的库版本 20。** 它同时盖住旧格式、v0.19.3、2026-11-29 以前的开发版，以及托管上那些与公开版本号不同的构建。

**一个文件、一个判断**：`SO/domain/epochSwitch/upgradeFloor.ts` 里是底线（公开的名字 `v0.20.0`、库版本 20、要经过的版本 `v0.20.1`）、§2.4 的几段话与一个纯函数：给它安装的事实，它答接受或拒绝。`start`、`migrate`、`db migration`、`doctor` 与托管作业都问它，不各写各的。以后提高底线，改这一处、文档与门的清单，守卫比对三者。

安装的事实已经有一份（`SO/domain/epochSwitch/classification.ts:8-18`），加两项，都只读：库版本（单机看指针选中的那个库的 `schema_history`，托管看配置的那个库），有没有做到一半的恢复。库版本读不出来（库坏了、连不上）时不判断，照今天的路走：坏库的说明在那里（`S/bootstrap/daemonStart.ts:201`、`:258-268`）。

### 2.1 判断

按这个次序，第一条对上的算数：

| 安装的状态                                                                          | 今天的 `start`                                     | 改后                                                         |
| ----------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------ |
| 有做到一半的恢复                                                                    | 先做完它                                           | 不变。`migrate`、`doctor` 说有它，不说 T1                    |
| 单机、PostgreSQL、没有 `database-generation.json`（不管库是哪种格式）               | 当成旧格式去转换；库已经转换过的，停在“请准备空库” | T5                                                           |
| 旧格式，也没有开始过升级（含：关着自动升级的；`rollback` 过的；有没做完的旧搬迁的） | 转换；或提示去出计划；或“用旧程序”                 | T1                                                           |
| 有没做完的升级，但关着自动升级，而指针已经选中库版本 20 以上的库                    | 接受                                               | 接受，不变（v0.20.1 也是这样服务它的，不接受就永远走不出去） |
| 其他没做完的升级：自动的停在半路、自动的校验没过、手工开始的、切换记录对不上的      | 接着做，或拒绝并指向 `db migration …`              | T3，带操作编号                                               |
| 新格式，库版本 0～19                                                                | 升级                                               | T1                                                           |
| 其余                                                                                | 接受                                               | 不变                                                         |

T1、T3 都把人送到 v0.20.1。它遇到自己也不能自动做的（关着自动升级、手工开始的操作、旧的搬迁），会说下一条命令是什么，所以话里写“没有的话，照它说的做”，不为每一种再写一段。

**没有 `database-generation.json` 的单机 PostgreSQL** 一定是丢了它，不管库是哪种格式：写明用哪个库的只有这个文件，旧格式的程序没有它时当成 SQLite 拒绝（`v0.19.2:PF/persistence/generationValidation.ts:89-98`）。由 v0.20.x 转换过的，配置里仍写着旧的库，正在用的 `<名字>_epoch2` 只记在这个文件里（`docs/release-upgrade-rollback.md:254-260`）；今天的程序与 v0.20.1 会去转换旧的库，停在 `postgresql-target-not-empty`，并教人准备空库（`SO/application/epochSwitch/autoUpgrade.ts:319`、`:430`），照做的人会清空正在用的库。所以这一行排在 T1 前面。托管的作业不算：它的事实是固定的，本来就没有指针（`SO/infrastructure/crewstation/epochSwitchInstallation.ts:15-28`）。

### 2.2 各个入口

| 入口                                                                                                  | 拒绝时                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`                                                                                               | 话写到标准错误，退出码 1。判断在起子进程之前：没有备份、没有会话目录、没有新库                                                                                                                          |
| `migrate`                                                                                             | 话，退出码 1。今天它把结论包成一行 JSON 抛出来（`SO/application/databaseMigrateCommand.ts:46`），改为直接是那句话                                                                                       |
| `db migration auto [--retry]`                                                                         | 结论 `refused`，代码 `source-version-unsupported`，退出码 3（已有的形状，`SO/application/epochSwitch/autoUpgrade.ts:226-229`）                                                                          |
| `db migration plan／acknowledge／withdraw-acknowledgement／run／restore-backup`，对旧格式             | 话，退出码 1                                                                                                                                                                                            |
| `db migration finalize <dbm_…>`、`status <dbm_…>`（旧的搬迁）                                         | 话，退出码 1。今天 `finalize` 不看安装就写（`S/cli/epochMigrationLegacy.ts:16-53`），`status` 也可能补写一笔（`SO/infrastructure/epochSwitch/legacyMigrationFinalize.ts:128-137`）                      |
| `db migration status／trace／verify／receipt／rollback／complete／discard`，对转换过的安装            | 不变。今天就有的两点写进手册：本版本第一次启动之前，只有不带编号的 `status` 与 `receipt` 答得出来；启动之后不能再 `rollback`，要撤回转换的，装新版之前用 v0.20.1 做                                     |
| `user`、`auth`、`package`、`backup`、`db rebuild-code-history-index` 等会打开数据库的命令             | 库版本 0～19：话，退出码 1（§2.3）；旧格式：把今天那句“run db migration plan”换成 T1                                                                                                                    |
| `db compact`                                                                                          | 旧格式上今天只说 `ENOENT … database-generation.json`，换成 T1                                                                                                                                           |
| `doctor`                                                                                              | “数据库”一行红色，写同一句话。库版本 0～19 今天也是绿的：它在新格式上直接返回（`SO/infrastructure/local/doctorEpochUpgrade.ts:21-22`）                                                                  |
| `restore <备份>`、`--stage`、`POST /api/restore`                                                      | T2，按备份的样子选后半句。旧格式的备份、库版本 0～19 的新格式备份（SQLite 归档与可移植归档两处核对，都在留恢复前的拷贝之前）。接口照旧 400，加 `code: "source-version-unsupported"`，页面两种语言各一句 |
| 旧程序留下的待恢复标记（`pending-restore`），在旧格式的安装上                                         | 不碰，T1 前面多一句（§2.4）。今天会把它移到一边，并教人用一条以后会拒绝的命令（`SO/infrastructure/local/fileRestoreOperationJournal.ts:328-336`）                                                       |
| 托管：daemon 遇到旧库；数据库作业 `plan／acknowledge／run／new-run`；发布作业遇到旧格式或库版本 0～19 | T4，退出码 1。空库仍是今天那句；作业 `verify／rollback／discard／complete` 不变                                                                                                                         |
| 托管：数据库作业 `restore` 遇到旧格式的备份                                                           | T2 的托管那一句，退出码 1。新格式的不用加：它今天就只收本版本自己做的（`SO/infrastructure/crewstation/databaseRestoreArtifact.ts:146-150`）                                                             |
| `--help`                                                                                              | `db migration` 一组只剩还能用的说法（`S/main.ts:448-460`）                                                                                                                                              |

### 2.3 库版本 0～19 的那道判断

除了 §2.1，库真的被升上去的地方也各看一次，这样没有一条命令绕得过去：

- 启动两处：读出已装版本之后，拿升级锁、做迁移前拷贝、写第一笔之前。PostgreSQL 上要提到托管写身份记录（`databaseProviderRuntime.ts:776`）之前。
- 恢复两处：§2.2。
- 平台层只拿到一个数字，由装配随库版本历史传进来；它抛一个带代码的错误，话由系统运维的那个文件写。单机与托管各得到自己那句。

### 2.4 几段话

命令行今天只有英文；中文进手册、`README.zh-CN.md` 与发版说明。

|                          | English                                                                                                                                                                                                                                                                                                                                                                      | 中文                                                                                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1                       | This installation has the database format of a version before v0.20.0, and this version upgrades installations from v0.20.0 on. The database and its content were not changed. Install v0.20.1 and run `agent-workflow start` once until it serves requests (if it does not, do what it says), stop it, then start this version again. See docs/release-upgrade-rollback.md. | 这个安装的数据库是 v0.20.0 之前的格式，本版本只支持从 v0.20.0 起的安装升级。数据库与内容没有改动。请先装 v0.20.1，运行一次 `agent-workflow start`，等它开始服务（没有的话，照它说的做）后停掉，再启动本版本。 |
| T2，前两句               | This backup has the database format of a version before v0.20.0, and this version restores backups made by v0.20.0 or later. Nothing was restored.                                                                                                                                                                                                                           | 这份备份是 v0.20.0 之前的格式，本版本只恢复 v0.20.0 起做的备份。没有恢复任何东西。                                                                                                                            |
| T2，旧格式，SQLite       | Unpack it into an empty folder, copy secret.key and runs/ there from the folder it was made in, start v0.20.1 once on that folder, then start this version. See docs/release-upgrade-rollback.md.                                                                                                                                                                            | 请把它解到一个空目录，从原来的目录拷来 secret.key 与 runs/，在那里用 v0.20.1 启动一次，再启动本版本。                                                                                                         |
| T2，旧格式，PostgreSQL   | Restore it with the version that made it ({version}) into an empty folder and an empty database, copy secret.key and runs/ there from the folder it was made in, start v0.20.1 once there, then start this version. See docs/release-upgrade-rollback.md.                                                                                                                    | 请用做它的版本（{version}）把它恢复到一个空目录与一个空库，从原来的目录拷来 secret.key 与 runs/，在那里用 v0.20.1 启动一次，再启动本版本。                                                                    |
| T2，新格式，库版本 0～19 | Restore it with v0.20.1 into an empty folder, copy secret.key and runs/ there from the folder it was made in, start v0.20.1 once there, then start this version. See docs/release-upgrade-rollback.md.                                                                                                                                                                       | 请用 v0.20.1 把它恢复到一个空目录，从原来的目录拷来 secret.key 与 runs/，在那里启动一次，再启动本版本。                                                                                                       |
| T2，托管                 | Restore it with the release built from v0.20.1, complete its database job and let it serve once, then deploy this release.                                                                                                                                                                                                                                                   | 请用由 v0.20.1 构建的版本恢复它，完成它的数据库作业并让它服务一次，再部署本版本。                                                                                                                             |
| T3                       | Another version began to upgrade this installation and did not finish (operation {id}). This version cannot finish it. The database and its content were not changed. Start v0.20.1: it finishes the upgrade or says what it needs. Then start this version.                                                                                                                 | 另一个版本开始升级这个安装，但没有做完（操作 {id}），本版本不能接着做。数据库与内容没有改动。请启动 v0.20.1，它会做完，或说还需要什么；之后再启动本版本。                                                     |
| T4                       | This database has the format of a release before v0.20.0. It was not changed. Deploy the release built from v0.20.1, complete its database job and let it serve once, then deploy this release.                                                                                                                                                                              | 这个数据库是 v0.20.0 之前的格式，没有改动。请先部署由 v0.20.1 构建的版本，完成它的数据库作业并让它服务一次，再部署本版本。                                                                                    |
| T5                       | This installation uses PostgreSQL, but {home}/database-generation.json, which names its database, is missing. Nothing was changed. Copy that file and the folder database-migrations/ from the folder this installation used before. If they are lost, point the settings at an empty database and restore a backup.                                                         | 这个安装用 PostgreSQL，但写明用哪个库的 {home}/database-generation.json 不见了。没有改动任何东西。请从原来的目录把它和 database-migrations/ 一起拷过来；找不到的话，把配置指向一个空库，再恢复一份备份。      |

T2 的四种后半句按备份自己的样子选：旧格式的 SQLite 归档里就是一个家目录，所以能直接解开；PostgreSQL 的要由程序恢复。`{version}` 取自备份的 `manifest.json`；没有这个文件的（v0.1.0 到 v0.15.1，它们也没有 `restore` 命令），或写的不是版本号的（每次转换自动留的那份写着 `rfc395-epoch-switch`，`PF/persistence/migration/freeze/backup.ts:188`），括号不写。两种归档里都没有 `secret.key` 与 `runs/`（`docs/disaster-recovery.md:42`）：不拷来，仓库地址读不出来，运行内容算作丢失。

安装上有一份还没有做的恢复（`pending-restore`）时，T1 前面多一句：“A restore is still waiting here. Start the version you used before once more; it applies the restore.”（这里还有一份恢复没有做。请先用原来的版本再启动一次，它会做完。）v0.20.1 会升级旧数据、把那份恢复移到一边不做（跑过）。

### 2.5 真的走过的

macOS，SQLite，真的已发布程序 v0.16.3 与 v0.20.1，“今天的主干”是 `bb2579329` 的源码：

| 走法                                                                        | 结果                                                                                                                                        |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| v0.16.3 的安装 → v0.20.1 `start` 一次 → 今天的主干                          | 库版本 20，再到 30，内容在                                                                                                                  |
| v0.16.3 做的备份 → v0.16.3 恢复到空目录 → v0.20.1 `start` 一次 → 今天的主干 | 同上，代理、技能、工作流都在                                                                                                                |
| 同一份备份解到空目录 → v0.20.1 `start` 一次 → 今天的主干 `migrate`          | 库版本 30，代理、技能、工作流都在；去掉 `manifest.json` 的、转换时自动留的那份拷贝，结果一样                                                |
| v0.20.1 恢复一份库版本 0 的新格式备份                                       | 肯，直接升到 20                                                                                                                             |
| 旧格式的安装上有一份还没有做的恢复 → v0.20.1 `start`                        | 升级旧数据，把那份恢复移到一边不做                                                                                                          |
| 同一份备份，直接用 v0.20.1 恢复                                             | 走得通，但要 `restore`、`db migration run`（空目录里要两次，第二次换一个批准摘要）、`verify`、`complete`、`start`；手册写上这几步，话里不教 |
| 关着自动升级的安装 → v0.20.1 `start`                                        | 退出码 1，它要人先出计划；去掉 `autoEpochMigration` 那一项就自动做完                                                                        |
| v0.20.1 在一个库版本 30 用过的目录里恢复旧备份                              | 肯                                                                                                                                          |

还没有走过，只读过代码：PostgreSQL 上的几条路（实现时在本机走，plan T7）；平台那一侧从 v0.20.1 构建并部署（T4 与托管的 T2 靠它；发布脚本从仓库的任一提交构建，道理上可以）。实现时在本机的 CrewStation 上走一遍（plan T6），走不通就改 T4，并回来告诉用户。

## 3. 旧记录的规则

意图与资源包的收敛器各加一条，在核对回执**之前**（`RC/infrastructure/resourcePackageArtifactRecovery.ts:22-34` 等）：

| 记录                                | 做什么                                                                                                                       |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **已提交**，技能的工件带 `recovery` | 没有事要做：不碰文件，标成完成，清掉旧的错误说明                                                                             |
| **没有提交**，新建                  | 不删任何东西，作废                                                                                                           |
| **没有提交**，新版本                | 按发布编号丢掉暂存的目录（意图今天就这样做，`S/modules/intent/infrastructure/intentApplyArtifactLifecycle.ts:97-117`），作废 |
| 插件的工件                          | 照旧                                                                                                                         |
| 托管                                | 同一条规则，替掉两处抛错                                                                                                     |

不会丢东西：转换之后，已有技能没有还活动的操作（转换器结束了它；手动模式下计划根本不会放行）。少数记录没有写操作编号，旧代码会再发布一遍文件；经过 v0.20.1 的，它第一次启动时已经发布过。而且每次启动都会拿每个技能的版本与现有文件跟登记的摘要比，对不上就挡住，不管记录里写了什么。

今天的写入从来不写 `recovery`，所以这条规则碰不到它们。

## 4. 删什么、留什么

**删**（约 1,650 行）：§1.1 的三段；`RC/infrastructure/skills/` 的 `skillOperationHandlers.ts`、`skillOperationLog.ts`、`skillOperationStateQuery.ts`、`legacyIntentSkillPublication.ts`、`skillLocks.ts:51-87`、`skillCatalogBootAdapter.ts:60-104`；身份检查器（`RC/application/skills/identityInspector.ts`、`RC/infrastructure/local/fileSkillIdentityInspector.ts` 与 `databaseSkillContent.ts` 里它的那一半）；`resourcePackageArtifactRecovery.ts` 里只为旧记录的部分；意图模块的 `LegacyIntentSkillArtifactCompat`；内容存储里只有它们用的 `matchesVersionReference`、`legacyName` 与版本发布那一侧的 `rollback`。

**必须留**：

- 两个解码器里的 `recovery` 字段。字段清单是严格的，去掉它，每一条旧记录都会以 `intent-apply-artifact-fields-invalid` 失败（`S/modules/intent/infrastructure/intentApplyArtifactCodec.ts:15-46`）。
- `RC/domain/skills/skillOperationRecovery.ts:12-45` 的类型与 `recoveryDirection`：转换器还在用（`RC/infrastructure/migration/skillBootRules.ts:29-33`）。
- 删除那一侧的 `SkillDeletionContentStore.rollback`：今天的删除在用（`RC/infrastructure/skills/skillAtomicApply.ts:149`）。
- 两张表都不删。`skill_operation_locks` 今天在用；`skill_operations` 之后没有人读，但 v0.20.x 启动时要读它，RFC-745 承诺升级后的 SQLite 库还能换回 v0.20.x。
- 变更导读的旧位置（proposal §2）。

消失的错误码：`skill-operation-inactive`（两种语言的文字一起删）、`skill-operation-identity-mismatch`、`skill-operation-payload-invalid`、`skill-migration-operation-authority-invalid`，以及五个只在内部出现的。

## 5. 发版门与夜跑

- **登记簿**仍列着全部 82 个版本。哪些要跑由底线算出来：底线以上的每一个，外加 v0.19.2 与 v0.19.3（拒绝与 `chain` 的材料）。今天有三处规则对着全部版本，改成对着这个集合：两处要求“每一个登记的都恰好跑一次”（`.github/scripts/release-upgrade.ts:140-175`、`BT/release-upgrade-matrix-guards.test.ts:36-75`），一处要求每一个库版本都有一例真的装上或升过去（`BT/release-upgrade-matrix-guards.test.ts:91-112`），改成只要求底线以上的。
- **门的清单**（`scripts/release-upgrade/registry.ts:377-387`）：v0.20.0 与最新的公开版本，全部走法；v0.19.2 一例“拒绝，数据库与内容未变”，一例 `chain`。按走法数，Linux 约 12 例，另外两个系统各约 6 例（今天 31 与 16）。
- **`chain` 的中间版本**今天是“最新的公开版本”（`scripts/release-upgrade/verify.ts:744-754`）。下一个正式版发出去之后，那一步自己就会拒绝。改为：来源在底线以下的钉在 v0.20.1，以上的照旧。
- **夜跑**：Linux 作业今天共 20 个。候选那一组 16 个，减到一两个；从 `start` 走的那一组（`l1-start`）4 个，只剩底线以上的，合成一个；另加一例旧备份的走法（§2.5：解到空目录）。
- **反面对照**今天拿 v0.19.3 的程序当候选。改为：把 v0.19.2 当作受支持的来源跑一次普通的升级用例，它必须以 T1 那句失败（工具本来就按句子比对，`verify.ts:31-42`）。草稿发布 `upgrade-fixture-binaries` 从此没有用处，登记校验不再核对它。
- **迁移测试**：按版本切的 65 份里，v0.20.0 的两份留下；v0.19.2 与 v0.19.3 的四份改成拒绝的用例；其余 59 份删除（占那一档时间的 27 %）。

## 6. 与既有决定的关系

- **与 RFC-398 相反，用户逐项确认过，要请用户收回**（proposal §5 第 4 件）：G1／C1（遇到旧格式自动转换）、G4（对每一个已发布版本都有用例）、C11、C12 的后半。那时要回答的是 v0.19.3 那次事故；现在同一个目的由“拒绝并说清下一步”达到。
- RFC-626 说自动升级“不因旧数据而拒绝”：对 v0.20.1 仍然成立。本 RFC 拒绝的是版本，不是数据。
- RFC-745（换回上一个版本）变简单：不再有“直接从 v0.19.2 上来的库”这个例外。
- RFC-746 给记忆表加一列，转换器要跟着改一行；谁先落地都不冲突（转换器在它自己的 RFC 之前一直留着）。

## 7. RFC-294 演进

底线、判断与几段话在系统运维的 `domain`；平台层只拿到一个数字，不认识版本名。旧记录的规则在两个主人自己的 `infrastructure`，不放进共用的收敛框架。技能写入只剩今天的一条路，删掉一个只为旧数据存在的跨模块口子（意图模块要资源目录交出的 `composeLegacyIntentSkillArtifactCompat`）。没有偏离项。留下的债：转换器本身，由下一份 RFC 删。

## 8. 失败模式

| 情形                               | 结果                                                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 拒绝得太宽，挡住了 v0.20.x 的安装  | 用两个真的程序各做一个家目录来测；库版本 20 与 30 各一例；关着自动升级、被中断在切换之后的那一种也有一例 |
| 漏了一个入口                       | §1.2 的每一行各有用例；守卫：凡是把库升上去的地方都要拿到底线                                            |
| 旧记录的规则盖住了今天的一次没写完 | 它只看 `recovery`，今天的写入没有它                                                                      |
| 用户照着话做了，v0.20.1 也升不上来 | 那是 v0.20.1 自己的缺陷，今天同样会遇到；夜跑每天走这条路                                                |

## 9. 测试策略

| 用例                                                                                                                                                                   | 要抓住的错误                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| §2.1 每一种状态、§2.2 每一个入口，SQLite 与 PostgreSQL，v0.19.2 的家目录：话、退出码、**数据库与内容逐字节不变**，没有会话目录                                         | 拒绝之前已经写了备份、会话或新库                                 |
| 库版本 0、19 拒绝；20、30 接受：启动、恢复 SQLite 归档、恢复可移植归档、`doctor`、`user list`；托管的发布作业                                                          | 差一；从恢复绕过去；`doctor` 说一切正常                          |
| 由 v0.20.1 转换过的家目录照常启动，几条命令照常回答；停在切换之后、关着自动升级的                                                                                      | 拒绝得太宽                                                       |
| 没做完的会话、校验没过的、手工操作、旧的搬迁（`finalize`、`status`）                                                                                                   | 还是被接着做了；教的命令自己也拒绝                               |
| 单机 PostgreSQL 没有指针，旧格式与新格式各一例 → T5；照它说的拷回来之后照常启动；恢复做到一半 → 先说它                                                                 | 教人清空正在用的库；对一个版本 30 的库说“请装 v0.20.1”           |
| 旧备份的四种（SQLite、PostgreSQL、库版本 0～19、托管）：`restore`、`--stage`、接口（页面显示那句话）；转换时自动留的那份；有还没做的恢复的安装；v0.20.1 的备份照常恢复 | 旧的话；话里写着不存在的版本；那份恢复悄悄不做了；新备份也被拒绝 |
| 带 `recovery` 的记录：已提交（操作做完、中途结束、找不到；技能更新过、删除了）一轮完成，没有警告，没有文件变化；没有提交的作废；两种引擎、意图与资源包、托管的内容存储 | 每小时一行的警告；旧版本的文件盖住现在的                         |
| 守卫：程序、门的清单、两份 README 写同一个版本                                                                                                                         | 文档与程序走散                                                   |
| 门：v0.19.2 被拒绝且未变；经 v0.20.1 到候选，内容相同；旧备份解到空目录，经 v0.20.1 到候选                                                                             | 话里教的路走不通                                                 |

**测转换器本身的用例**（约 45 份）要继续从旧格式转换。直接调用的，装配时不给底线；另有约 20 份起真的程序作子进程，用已有的测试开关目录（`AGENT_WORKFLOW_TEST_EPOCH_UPGRADE`，`SO/infrastructure/local/autoUpgradeTestHooks.ts:25-28`）里的一个文件关掉底线，平时没有这个目录就不读。它们等转换器删除时一起走。

## 10. 设计门

2026-12-25～26，一位只读评审，只审功能，没有看过作者的结论；用真的 v0.16.3、v0.20.1 与今天的主干在 SQLite 上跑过，PostgreSQL 与托管只读了代码。第一稿的判断是“修完下面的再给用户看”：必须改 2、应该改 8、小项 9。逐条对过源码，全部折入，下面几条的改法与评审建议的不同：

- **旧备份**：评审建议 T2 写出 v0.20.1 的五步，或指向手册。改教更短的路：解到空目录（PostgreSQL 的先由做它的版本恢复），再用 v0.20.1 启动一次；后一半正是夜跑每天走的。五步放进手册。
- **“没有改动任何东西”不全对**（读配置时会去掉三个旧开关）：评审建议先判断再读配置，或只承诺数据库与内容。取后者：那次改写今天每一条命令都会做，原件留在旁边，v0.20.1 也一样做。
- **T1 与 T3 的几种例外**（关着自动升级、手工操作、旧的搬迁）：评审建议各加一句。改为一句“没有的话，照它说的做”：v0.20.1 在每一种上都会说下一条命令（评审跑过；旧的搬迁只读过代码）。

**第二次复看**（2026-12-26，同一位评审看改过的文字，又用真的程序在 SQLite 上跑了几条路）：判断与问它的几处都站得住，改下面几处就能给用户看；逐条对过源码，全部折入：

- T2 对许多旧备份走不通：v0.15.1 及更早的没有 `restore`，也没有 `manifest.json`；自动留的那份写的不是版本号；没有一份带着 `secret.key` 与 `runs/`。改成解到空目录，并按备份的样子分四种（§2.4）。
- 单机 PostgreSQL 丢了 `database-generation.json`：不管库是哪种格式都是 T5，排在 T1 前面；T5 也说清要拷两样东西（§2.1）。
- 判断表里两行的次序反了：关着自动升级、已经切过去的那一种会永远得到 T3（§2.1）。
- 托管：判断里的那一行写明“单机”；发布作业遇到旧格式也说 T4；恢复旧备份的作业有自己的一句（§2.2）。
- 单句：夜跑的作业数、第三处规则、v0.19.3 的两份、旧搬迁的 `status` 会写、库版本读不出来时照今天的路走、还没做的恢复，都改了。
