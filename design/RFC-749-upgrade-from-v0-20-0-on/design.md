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

安装的事实已经有一份（`SO/domain/epochSwitch/classification.ts:8-18`），加四项，都只读：库版本（单机看指针选中的那个库的 `schema_history`，托管看配置的那个库）；没有指针时，家目录里有没有一个用过的库（§2.1）；有没有做到一半的恢复；有没有旧版本留下、还没有做的恢复。库版本读不出来（库坏了、连不上）时不判断，照今天的路走：坏库的说明在那里（`S/bootstrap/daemonStart.ts:201`、`:258-268`）。

### 2.1 判断

按这个次序，第一条对上的算数。§2.1、§2.2 与 §2.4 写的是实现门第二位评审与复看之后的样子，改了什么见 §11：

| 安装的状态                                                                                                                                    | 以前的 `start`                                                                                                 | 改后                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 有做到一半的恢复                                                                                                                              | 先做完它                                                                                                       | 不变。别的命令本来要说下面哪一句的，改为说有它、怎样做完                                                                                                                                                                                           |
| 单机、没有 `database-generation.json`，而它一定有过：PostgreSQL 上，库里已经有安装的一律如此（不管哪种格式）；SQLite 看家目录里的文件（见下） | PostgreSQL：当成旧格式去转换；库已经转换过的，停在“请准备空库”。SQLite：把旧库再转换一次，或停在一个错误代码上 | T5                                                                                                                                                                                                                                                 |
| 指针选中的 SQLite 库文件在，里面什么都没有（0 字节，或一张表都没有）                                                                          | 停在一个错误代码上（`schema-history metadata is absent`）                                                      | T6，不管安装是怎样来的、旁边记着什么                                                                                                                                                                                                               |
| 指针选中的库，库版本在 20 以上                                                                                                                | 接着做没做完的升级；校验通不过，就把切换撤回去，写过东西的停在 `reverse-migration-required`                    | 接受：安装在用，别的版本留下的升级、切换与手工操作都是历史，不接着做、不校验、不撤。例外只有一个：本版本撤回切换、做到一半停了的，说再运行一次 `rollback`。旧的库已经重新选中、只差最后一笔记录的也算，不说 T3：v0.20.1 打不开升上去的库，做不完它 |
| 有没做完的升级：自动的停在半路、自动的校验没过、手工开始的、切换记录对不上的                                                                  | 接着做，或拒绝并指向 `db migration …`                                                                          | T3，带操作编号，每一个命令都说。关着自动升级、指针已经选中版本 20 的库时，只用库的命令与 `start` 照常用它（v0.20.1 也是这样服务它的，不接受就永远走不出去）；要接着做、校验或撤回那次转换的命令仍是 T3                                             |
| 只计划过把一份旧备份恢复到这里（v0.20.x 的 `db migration restore-backup`），安装自己没有问题                                                  | 同上一行                                                                                                       | 说安装本身没有问题、那份备份怎样恢复、怎样结束这个操作（§2.4）。一步就走得出去：`discard` 之后照常启动                                                                                                                                             |
| 旧格式，也没有开始过升级（含：关着自动升级的；`rollback` 过的；有没做完的旧搬迁的）                                                           | 转换；或提示去出计划；或“用旧程序”                                                                             | T1                                                                                                                                                                                                                                                 |
| 新格式，库版本 0～19                                                                                                                          | 升级                                                                                                           | T1                                                                                                                                                                                                                                                 |
| 其余                                                                                                                                          | 接受                                                                                                           | 不变                                                                                                                                                                                                                                               |

**为什么每一个命令都说 T3，而 20 以上又一律算在用。** v0.20.1 停在切换之后、校验之前时，库版本是 20，只有它能做那次校验：校验要求库里恰好是它自己那一版。只要有一条命令顺手把库升到最新（从前 `backup`、`user list` 都会），v0.20.1 就再也打不开这个库，本版本接着做那次校验也一定通不过。所以前面堵住：能说 T3 的时候，每一个命令都说。后面放开：库已经升上去的（关着自动升级用过的，或本 RFC 落地之前别的构建升的），没有人还能校验它，撤回去会丢掉之后写的内容，安装本身好好的，就按在用处理。`autoEpochMigration` 只决定前一半，不再决定一个在用的安装能不能启动。

**属于别的库的记录是历史**：恢复或搬迁换过库之后，还开着的操作与会话若不是关于指针选中的这个库，就不算没做完（`SO/domain/epochSwitch/switchStanding.ts`）。

T1、T3 都把人送到 v0.20.1。它遇到自己也不能自动做的（关着自动升级、手工开始的操作、旧的搬迁），会说下一条命令是什么，所以话里写“没有的话，照它说的做”，不为每一种再写一段。

**没有 `database-generation.json` 的单机 PostgreSQL** 一定是丢了它，不管库是哪种格式：写明用哪个库的只有这个文件，旧格式的程序没有它时当成 SQLite 拒绝（`v0.19.2:PF/persistence/generationValidation.ts:89-98`）。由 v0.20.x 转换过的，配置里仍写着旧的库，正在用的 `<名字>_epoch2` 只记在这个文件里（`docs/release-upgrade-rollback.md:254-260`）；今天的程序与 v0.20.1 会去转换旧的库，停在 `postgresql-target-not-empty`，并教人准备空库（`SO/application/epochSwitch/autoUpgrade.ts:319`、`:430`），照做的人会清空正在用的库。所以这一行排在 T1 前面。切换已经做成的操作（校验过、没有 `complete` 的，自动升级过的都是）不再挡住话里的后一条出路，也就是恢复一份备份：丢了的那个文件本来就由它写，换上另一个库，它就成了历史。恢复时配置还指着从前的库，也说这一句，不叫人把它清空；收下之后等下次启动做的，做的时候再看一次，结果相同，可以 `restore cancel`。托管的作业不算：它的事实是固定的，本来就没有指针（`SO/infrastructure/crewstation/epochSwitchInstallation.ts:15-28`）。

**没有这个文件的 SQLite 安装**要看家目录里有什么（`PF/persistence/unpublishedInstallation.ts`，`SO/infrastructure/epochSwitch/bootAdmission.ts` 的 `unnamedDatabase`）。旧格式的库就是根目录的 `db.sqlite`，不用谁写明；新格式的在 `databases/<编号>/db.sqlite`，用哪一个也只写在这个文件里。

| 家目录里有                                                                       | 结论                                                   |
| -------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 一次切换的记录：做成了，没有撤回，也还没有 `complete`（自动升级过的都是）        | 丢了：T5，不管库的文件还在不在                         |
| 一个用过的新格式的库（有一代在用，而且不是刚装好、没有人写过的）；或两个刚装好的 | 丢了：T5，根目录还有旧格式的 `db.sqlite` 也一样        |
| 只有一个刚装好、还没有人写过的                                                   | 第一次启动在写下指针之前被打断：照旧，下一次启动接过来 |
| 从没做成的切换正在造的那个库                                                     | 不算：没有人用过它                                     |
| 只剩退下来的或读不了的，旁边没有别的库，也没有开着的操作                         | 丢了：T5                                               |
| 只剩退下来的或读不了的，旁边有旧格式的库                                         | 旧格式的那个在用：T1                                   |
| 一次已经 `complete` 的切换，换到的是服务器上的库；配置里写的还是从前的文件       | 丢了：T5 的 PostgreSQL 那一句                          |

**库文件是空的**（复看之后加的）不是旧格式的安装：没有拷全的就是这个样子，v0.20.1 也帮不上忙，所以不说 T1。0 字节的只看大小，不打开：SQLite 一打开这样的文件，就把旁边的 `-wal` 删掉，只读的也一样。有表、没有库版本历史的，没有哪个版本会留下，照旧在打开时说 `schema-history metadata is absent`；托管的例外，那里旧格式的库就是这样认出来的，仍是 T4。看或结束某一次切换的 `db migration status|trace|verify|complete|rollback|discard <操作>` 不说 T6：它们照旧直接打开那次切换的库，停在 `no such table: aw_meta_generations`，v0.20.1 的 `status` 与 `trace` 也这样。PostgreSQL 上清空了的库、SQLite 上整个不见了的库文件没有 T6：打开库的命令照旧在原处装好一个空的安装，v0.20.1 也这样，登记在 `docs/audit-backlog.md`。

### 2.2 各个入口

| 入口                                                                                                  | 拒绝时                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`                                                                                               | 话写到标准错误，退出码 1。判断在起子进程之前：没有备份、没有会话目录、没有新库                                                                                                                                                                                                                 |
| `migrate`                                                                                             | 话，退出码 1。今天它把结论包成一行 JSON 抛出来（`SO/application/databaseMigrateCommand.ts:46`），改为直接是那句话                                                                                                                                                                              |
| `db migration auto [--retry]`                                                                         | 结论 `refused`，代码 `source-version-unsupported`，退出码 3（已有的形状，`SO/application/epochSwitch/autoUpgrade.ts:226-229`）                                                                                                                                                                 |
| `db migration plan／acknowledge／withdraw-acknowledgement／run／restore-backup`，对旧格式             | 话，退出码 1                                                                                                                                                                                                                                                                                   |
| 同上，对从 v0.20.0 起的安装与备份                                                                     | 没有可转换的：`plan` 与 `restore-backup` 各有一句（§2.4），退出码 1，什么都不记下。以前 `plan` 留下一个只有 `discard` 去得掉的操作，之后每一个命令都说 T3                                                                                                                                      |
| `db migration finalize <dbm_…>`、`status <dbm_…>`（旧的搬迁）                                         | 话，退出码 1。今天 `finalize` 不看安装就写（`S/cli/epochMigrationLegacy.ts:16-53`），`status` 也可能补写一笔（`SO/infrastructure/epochSwitch/legacyMigrationFinalize.ts:128-137`）                                                                                                             |
| `db migration status／trace／verify／receipt／rollback／complete／discard`，对转换过、校验过的安装    | 不变。今天就有的两点写进手册：本版本第一次启动之前，只有不带编号的 `status` 与 `receipt` 答得出来；启动之后不能再 `rollback`，要撤回转换的，装新版之前用 v0.20.1 做                                                                                                                            |
| 同上，转换没有校验过，库版本还是 20                                                                   | `trace`、`verify`、`complete`、`rollback`、`discard`：T3；`status` 照记录答，下一步写 T3，`rollback.allowed` 是 `false`；`receipt` 不变                                                                                                                                                        |
| 同上，库版本在 20 以上                                                                                | `verify` 与 `complete`：没有事要做，那次校验不可能再通过。第一次写入之前仍可以 `rollback`、`discard`，之后也说没有事要做。`status` 照记录答，下一步写同一句                                                                                                                                    |
| 同上，恢复或搬迁之后，记录是关于从前那个库的，`complete` 过的也算                                     | 同样没有事要做；`status` 照记录答，`rollback.allowed` 是 `false`，不去开那个库：PostgreSQL 上它可能已经清空，里面是恢复出来的另一代。`trace` 要开它：SQLite 上那个文件还在，照常答；PostgreSQL 上已经不是那一代的，说同一句                                                                    |
| `user`、`auth`、`package`、`backup`、`db rebuild-code-history-index` 等会打开数据库的命令             | 库版本 0～19：话，退出码 1（§2.3）；旧格式：把今天那句“run db migration plan”换成 T1；没做完的升级、丢了指针：同 `start`（§2.1）                                                                                                                                                               |
| `db compact`                                                                                          | 旧格式上今天只说 `ENOENT … database-generation.json`，换成 T1                                                                                                                                                                                                                                  |
| `doctor`                                                                                              | “数据库”一行红色，写同一句话。库版本 0～19 今天也是绿的：它在新格式上直接返回（`SO/infrastructure/local/doctorEpochUpgrade.ts:21-22`）                                                                                                                                                         |
| `restore <备份>`、`--stage`、`POST /api/restore`                                                      | T2，按备份的样子选后半句。旧格式的备份、库版本 0～19 的新格式备份（SQLite 归档与可移植归档两处核对，都在留恢复前的拷贝之前）。接口照旧 400，加 `code: "source-version-unsupported"`，页面两种语言各一句。别的版本接受过、留给下次启动做的，做的时候再核对一次；被拒绝之后可以 `restore cancel` |
| 恢复 v0.20.0 起的备份，装进一个切换没有校验过的安装                                                   | 库版本还是 20：T3，那个库要留给 v0.20.1 校验；PostgreSQL 上也先说这一句，不先叫人把它清空。20 以上：照常恢复，那次切换随之记成结束，不再要人先 `complete` 或 `rollback`（它们做不到了）。撤到一半、库已经停用的：先说再运行一次 `rollback`，以前是一个错误代码                                 |
| 同上，切换校验过、没有 `complete`（v0.20.1 自动升级过的都是）                                         | 库还在：不变，第一次写入之前要先 `complete` 或 `rollback`；PostgreSQL 的命令行先要一个空库。库清空了，或 SQLite 的库文件没了、空了：照常恢复，那次切换随之记成结束，记录写明库已经不在、没有校验。以前到不了这一步：先停在要去看的那个库上（§11）                                              |
| 恢复一份备份，装进库文件是空的安装（T6）                                                              | 照常恢复，`--yes` 与 `--stage` 都是。0 字节的文件没有内容可以先留一份，那份拷贝不做；以前恢复就停在它的核对上                                                                                                                                                                                  |
| `restore status`、`restore cancel`                                                                    | 不变，除了一处：旧格式的 SQLite 安装上还有一份旧版本留下的恢复时，说同一句话（以前说没有恢复操作；PostgreSQL 上本来就说）                                                                                                                                                                      |
| 旧程序留下的待恢复标记（`pending-restore`），在旧格式的安装上                                         | 不碰，T1 前面多一句（§2.4）。今天会把它移到一边，并教人用一条以后会拒绝的命令（`SO/infrastructure/local/fileRestoreOperationJournal.ts:328-336`）                                                                                                                                              |
| 托管：daemon 遇到旧库；数据库作业 `plan／acknowledge／run／new-run`；发布作业遇到旧格式或库版本 0～19 | T4，退出码 1。空库仍拒绝，话里改为指向数据库作业（以前写的是单机的命令）；作业 `verify／rollback／discard／complete` 不变                                                                                                                                                                      |
| 托管：数据库作业 `restore` 遇到旧格式的备份                                                           | T2 的托管那一句，退出码 1。新格式的不用加：它今天就只收本版本自己做的（`SO/infrastructure/crewstation/databaseRestoreArtifact.ts:146-150`）                                                                                                                                                    |
| `--help`                                                                                              | `db migration` 一组只剩还能用的说法（`S/main.ts:448-460`）                                                                                                                                                                                                                                     |

### 2.3 库版本 0～19 的那道判断

除了 §2.1，库真的被升上去的地方也各看一次，这样没有一条命令绕得过去：

- 启动两处：读出已装版本之后，拿升级锁、做迁移前拷贝、写第一笔之前。PostgreSQL 上要提到托管写身份记录（`databaseProviderRuntime.ts:776`）之前。
- 恢复两处：§2.2。
- 平台层只拿到一个数字，由装配随库版本历史传进来；它抛一个带代码的错误，话由系统运维的那个文件写。单机与托管各得到自己那句。

### 2.4 几段话

命令行今天只有英文；中文进手册、`README.zh-CN.md` 与发版说明。

|                                 | English                                                                                                                                                                                                                                                                                                                                                                      | 中文                                                                                                                                                                                                          |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1                              | This installation has the database format of a version before v0.20.0, and this version upgrades installations from v0.20.0 on. The database and its content were not changed. Install v0.20.1 and run `agent-workflow start` once until it serves requests (if it does not, do what it says), stop it, then start this version again. See docs/release-upgrade-rollback.md. | 这个安装的数据库是 v0.20.0 之前的格式，本版本只支持从 v0.20.0 起的安装升级。数据库与内容没有改动。请先装 v0.20.1，运行一次 `agent-workflow start`，等它开始服务（没有的话，照它说的做）后停掉，再启动本版本。 |
| T2，前两句                      | This backup has the database format of a version before v0.20.0, and this version restores backups made by v0.20.0 or later. Nothing was restored.                                                                                                                                                                                                                           | 这份备份是 v0.20.0 之前的格式，本版本只恢复 v0.20.0 起做的备份。没有恢复任何东西。                                                                                                                            |
| T2，旧格式，SQLite              | Unpack it into an empty folder, copy secret.key and runs/ there from the folder it was made in, start v0.20.1 once on that folder, then start this version. See docs/release-upgrade-rollback.md.                                                                                                                                                                            | 请把它解到一个空目录，从原来的目录拷来 secret.key 与 runs/，在那里用 v0.20.1 启动一次，再启动本版本。                                                                                                         |
| T2，旧格式，PostgreSQL          | Restore it with v0.20.1 into an empty folder, using `agent-workflow db migration restore-backup` and two empty databases. The steps are in docs/release-upgrade-rollback.md.                                                                                                                                                                                                 | 请用 v0.20.1 的 `agent-workflow db migration restore-backup` 把它恢复到一个空目录，要两个空库；步骤见 docs/release-upgrade-rollback.md。                                                                      |
| T2，新格式，库版本 0～19        | Restore it with v0.20.1 into an empty folder, copy secret.key and runs/ there from the folder it was made in, start v0.20.1 once there, then start this version. See docs/release-upgrade-rollback.md.                                                                                                                                                                       | 请用 v0.20.1 把它恢复到一个空目录，从原来的目录拷来 secret.key 与 runs/，在那里启动一次，再启动本版本。                                                                                                       |
| T2，托管                        | Restore it with the release built from v0.20.1, complete its database job and let it serve once, then deploy this release.                                                                                                                                                                                                                                                   | 请用由 v0.20.1 构建的版本恢复它，完成它的数据库作业并让它服务一次，再部署本版本。                                                                                                                             |
| T3                              | Another version began to upgrade this installation and did not finish (operation {id}). This version cannot finish it. The database and its content were not changed. Start v0.20.1: it finishes the upgrade or says what it needs. Then start this version.                                                                                                                 | 另一个版本开始升级这个安装，但没有做完（操作 {id}），本版本不能接着做。数据库与内容没有改动。请启动 v0.20.1，它会做完，或说还需要什么；之后再启动本版本。                                                     |
| T4                              | This database has the format of a release before v0.20.0. It was not changed. Deploy the release built from v0.20.1, complete its database job and let it serve once, then deploy this release.                                                                                                                                                                              | 这个数据库是 v0.20.0 之前的格式，没有改动。请先部署由 v0.20.1 构建的版本，完成它的数据库作业并让它服务一次，再部署本版本。                                                                                    |
| T5，PostgreSQL                  | This installation uses PostgreSQL, but {home}/database-generation.json, which names its database, is missing. Nothing was changed. Copy that file and the folder database-migrations/ from the folder this installation used before. If they are lost, point the settings at an empty database and restore a backup.                                                         | 这个安装用 PostgreSQL，但写明用哪个库的 {home}/database-generation.json 不见了。没有改动任何东西。请从原来的目录把它和 database-migrations/ 一起拷过来；找不到的话，把配置指向一个空库，再恢复一份备份。      |
| T5，SQLite（实现门之后加的）    | This installation uses SQLite, but {home}/database-generation.json, which names its database file, is missing. Nothing was changed. Copy that file and the folder database-migrations/ from the folder this installation used before. If they are lost, restore a backup.                                                                                                    | 这个安装用 SQLite，但写明用哪个数据库文件的 {home}/database-generation.json 不见了。没有改动任何东西。请从原来的目录把它和 database-migrations/ 一起拷过来；找不到的话，恢复一份备份。                        |
| T6，只有 SQLite（复看之后加的） | The database file of this installation, {file}, is empty. Nothing was changed. If the installation was copied here from another folder, copy it again. Otherwise restore a backup: agent-workflow restore \<backup> --yes                                                                                                                                                    | 这个安装的数据库文件 {file} 是空的。没有改动任何东西。安装是从别的目录拷来的，就重新拷一份；不是的话，恢复一份备份：agent-workflow restore \<备份> --yes                                                      |

T2 的四种后半句按备份自己的样子选：旧格式的 SQLite 归档里就是一个家目录，所以能直接解开；PostgreSQL 的归档里只有数据，要由 v0.20.1 的转换器读进一个新库，另一个空库给它放旧格式的数据。两种归档里都没有 `secret.key` 与 `runs/`（`docs/disaster-recovery.md:42`）：不拷来，仓库地址读不出来，运行内容算作丢失。

**PostgreSQL 那一行与批准时的文字不同**（2026-12-28 改）：批准的是“用做它的版本恢复到一个空目录与一个空库，再用 v0.20.1 启动一次”，用真的程序走不通（§2.5）；proposal §3、L2 与 AC-3 里同样的说法以这里为准。

**不是拒绝，是没有事要做、或者只差一步的几句**（实现门之后加的，错误代码 `v3-nothing-to-do`；有操作要结束的是 `source-version-unsupported`）：

| 什么时候                                                                               | English                                                                                                                                                                                                                                     | 中文                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 只计划过恢复一份旧备份                                                                 | Another version began to restore a backup here and did not finish (operation {id}). The installation itself is fine. Then T2 with the half for that backup, then: To end operation {id}: agent-workflow db migration discard {id} --confirm | 另一个版本开始在这里恢复一份备份，但没有做完（操作 {id}）。安装本身没有问题。再加 T2 按那份备份选的后半句，最后：要结束操作 {id}：agent-workflow db migration discard {id} --confirm |
| `db migration plan`，没有旧的库                                                        | Nothing was planned: there is no database of a version before v0.20.0 here, so there is nothing to convert.                                                                                                                                 | 没有出计划：这里没有 v0.20.0 之前的数据库，没有要转换的。                                                                                                                            |
| `db migration restore-backup`，v0.20.0 起的备份                                        | This backup was made by v0.20.0 or later, so there is nothing to convert. Nothing was restored. Use: agent-workflow restore \<backup>                                                                                                       | 这份备份是 v0.20.0 起做的，没有要转换的。没有恢复任何东西。请用：agent-workflow restore \<备份>                                                                                      |
| 没有校验过的切换，库已经在 20 以上（第一次写入之前，后半句只说 verified or completed） | Nothing has to be done: this installation is in use, and operation {id} can no longer be verified, completed, rolled back or discarded.                                                                                                     | 没有事要做：这个安装在用，操作 {id} 已经不能再校验、完成、撤回或丢弃。                                                                                                               |
| 切换是关于从前那个库的                                                                 | Nothing has to be done: this installation uses another database by now, and operation {id} can no longer be verified, completed, rolled back or discarded.                                                                                  | 没有事要做：这个安装现在用的是另一个库，操作 {id} 已经不能再校验、完成、撤回或丢弃。                                                                                                 |
| 回退做到一半                                                                           | The rollback of operation {id} did not finish, and this installation cannot be used before it has. Run it again: agent-workflow db migration rollback {id}                                                                                  | 操作 {id} 的回退没有做完，做完之前这个安装不能用。请再运行一次：agent-workflow db migration rollback {id}                                                                            |

安装上有一份还没有做的恢复（`pending-restore`）时，T1 前面多一句：“A restore is still waiting here. Start the version you used before once more; it applies the restore.”（这里还有一份恢复没有做。请先用原来的版本再启动一次，它会做完。）v0.20.1 会升级旧数据、把那份恢复移到一边不做（跑过）。

### 2.5 真的走过的

macOS，SQLite，真的已发布程序 v0.16.3 与 v0.20.1，“今天的主干”是 `bb2579329` 的源码：

| 走法                                                                        | 结果                                                                                                                                                                                                   |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| v0.16.3 的安装 → v0.20.1 `start` 一次 → 今天的主干                          | 库版本 20，再到 30，内容在                                                                                                                                                                             |
| v0.16.3 做的备份 → v0.16.3 恢复到空目录 → v0.20.1 `start` 一次 → 今天的主干 | 同上，代理、技能、工作流都在                                                                                                                                                                           |
| 同一份备份解到空目录 → v0.20.1 `start` 一次 → 今天的主干 `migrate`          | 库版本 30，代理、技能、工作流都在；去掉 `manifest.json` 的、转换时自动留的那份拷贝，结果一样                                                                                                           |
| v0.20.1 恢复一份库版本 0 的新格式备份                                       | 肯，直接升到 20                                                                                                                                                                                        |
| 旧格式的安装上有一份还没有做的恢复 → v0.20.1 `start`                        | 升级旧数据，把那份恢复移到一边不做                                                                                                                                                                     |
| 同一份备份，直接用 v0.20.1 恢复                                             | 走得通，但要 `restore`、`db migration run`（空目录里要两次，第二次换一个批准摘要）、`verify`、`complete`、`start`。话里不教，手册也不写（§11）：解到空目录的走法步子更少，还会自己结束接不下去的旧任务 |
| 关着自动升级的安装 → v0.20.1 `start`                                        | 退出码 1，它要人先出计划；去掉 `autoEpochMigration` 那一项就自动做完                                                                                                                                   |
| v0.20.1 在一个库版本 30 用过的目录里恢复旧备份                              | 肯                                                                                                                                                                                                     |

PostgreSQL（2026-12-28，macOS arm64，PostgreSQL 17.12）：旧的安装是真的 v0.19.2，用它自己的 `db migrate --to postgresql … --auto` 搬过去的，做了一份备份：

| 走法                                                                                                                                  | 结果                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v0.19.2 把备份恢复到空目录                                                                                                            | 拒绝：`backup contains no db.sqlite`；配置写着 PostgreSQL 时：`database provider config is postgresql but the verified live generation is sqlite`                                                     |
| 同上，再拷来旧目录的 `database-generation.json` 与 `database-migrations/`，配置指向一个空库                                           | 恢复得了；之后 v0.20.1 `start` 停在 `rfc349-target-fingerprint-mismatch`，先在旧目录 `db migration finalize` 过也一样                                                                                 |
| 新建一个 v0.19.2 的安装、搬到一个库，删掉这个库再建一个同名的，把备份恢复进去                                                         | 恢复得了；之后 v0.20.1 `start` 停在 `PostgreSQL target generation marker is missing`                                                                                                                  |
| v0.20.1 在空目录里 `restore` 这份备份                                                                                                 | 拒绝：`v3-postgresql-to-sqlite-unsupported`                                                                                                                                                           |
| v0.20.1 的转换器，两个空库：`db migration restore-backup`、`run`、`verify`、`complete`，拷来 `secret.key` 与 `runs/`，再 `start` 一次 | **走得通**：旧密码登录得了，代理在。两个空库的环境变量与旧配置里的名字不同也行：恢复出来的 `config.json` 里还是旧的名字，程序按 `database-generation.json` 里记的那个找库，所以那个环境变量要一直设着 |
| 数据库服务器换了地址的 v0.19.2 安装（数据与版本都没变）→ v0.20.1 `start`                                                              | 拒绝：`rfc349-target-fingerprint-mismatch`，没有改动任何东西                                                                                                                                          |

最后一条是 v0.20.1 自动升级的限制：它把库名、服务器地址、端口与服务器版本号，跟当初搬到 PostgreSQL 时记下的比（`v0.20.1:PF/persistence/postgresqlRuntime.ts:232`），所以只升了 PostgreSQL 小版本的也会这样（读过，没有走）。走法：用旧版本做一份备份，再照上面走得通的那条做。这一条与上面走得通的几步都写进手册。

**写完之后走的**（2026-12-29～30，macOS arm64，PostgreSQL 17.12）。v0.19.2 与 v0.20.1 是发布出来的程序，本版本是编译出来的程序，数据由旧版本自己造（不是的另外写明）；“内容相同”是把旧版本接口答的与后来的逐项比对：

| 走法                                                                                                                                                                         | 结果                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v0.19.2 的安装，SQLite 与 PostgreSQL → v0.20.1 `start` 一次 → 本版本                                                                                                         | 内容相同，新任务跑得完。发版门的 `chain` 与 `postgresql-chain`                                                                                                                                                                                                                                                                                                                        |
| 关着自动升级的 v0.19.2                                                                                                                                                       | 去掉 `autoEpochMigration` 之后自动做完；手工出计划、批准也走得通                                                                                                                                                                                                                                                                                                                      |
| v0.19.2 的 PostgreSQL 备份，六步，带 `--content-root`                                                                                                                        | 内容相同，等评审、等回答的任务照样在等                                                                                                                                                                                                                                                                                                                                                |
| 同上，不带 `--content-root`                                                                                                                                                  | 备份里有任务在等评审时，计划里有 `v2-content-required-missing`，`run` 拒绝（`v3-plan-blocked`）；都结束了的备份不带也走得通                                                                                                                                                                                                                                                           |
| 同上，备份里有没结束的旧任务，它的运行没有信封编号（nonce；在库里清掉，做成 v0.15.0 之前留下的样子）                                                                         | 计划里有 `v2-run-null-nonce` 与 `v2-run-selected-unprovable`，`run` 拒绝。自动升级会自己结束这样的任务，这条路不会。在旧安装里取消（已经中断的只能删除），重新做备份再走，内容相同                                                                                                                                                                                                    |
| 同上，拒绝之后再来一次                                                                                                                                                       | 先 `db migration discard`，第二个空库换一个新的，不换会停在 `postgresql-scratch-not-empty`                                                                                                                                                                                                                                                                                            |
| 数据库服务器换了地址的 v0.19.2                                                                                                                                               | v0.20.1 拒绝，库没有改动；放回原来的地址就升得上来，本版本在哪个地址都能启动；不放回，照六步恢复它自己的一份备份，也走得通                                                                                                                                                                                                                                                            |
| v0.19.2 的 SQLite 备份解到空目录 → v0.20.1 `start` 一次 → 本版本                                                                                                             | 内容相同；没有 `runs/` 也走得通，那时等评审的任务由升级结束                                                                                                                                                                                                                                                                                                                           |
| 新格式、库版本 0 与 19 的备份，两种引擎 → v0.20.1 恢复、`start` 一次 → 本版本                                                                                                | 走得通，备份里的那一行数据在。没有公开的程序做过这样的备份，归档由用例的工具按记录下来的那一版造                                                                                                                                                                                                                                                                                      |
| 单机 PostgreSQL 丢了 `database-generation.json`                                                                                                                              | 每条命令都是 T5，没有改动任何文件；拷回来照常启动。由 v0.20.1 转换过的也一样，连 `database-migrations/` 也丢了的也是 T5；配置还指着旧的库时，恢复一份备份也说 T5，不叫人清空它。另一条出路，配置指向一个空库、恢复一份备份再启动，`--yes` 与 `--stage` 都走得通                                                                                                                       |
| SQLite 丢了 `database-generation.json`：转换过、`database-migrations/` 还在；转换过、两样都没了；由 v0.20.1 装的                                                             | 三种都是 T5 的 SQLite 那一句，没有改动任何文件；拷回来，或就在这个目录里恢复一份备份（`--yes` 与 `--stage`），都照常启动。恢复出来的库在 `databases/` 下另一个目录，原来的库文件留着                                                                                                                                                                                                  |
| v0.20.1 切换之后、校验之前被杀掉的安装，两种引擎                                                                                                                             | 每条命令都是 T3，恢复一份备份也是，库与内容没有改动；v0.20.1 `start` 做完，本版本接着服务，内容都在                                                                                                                                                                                                                                                                                   |
| 同上，但先被本 RFC 更早的一个构建用过，库已经升到最新：写过东西的，两种引擎；没有写过的，SQLite                                                                              | `start` 直接服务，自动升级开着、关着都一样；`db migration status` 说没有事要做，不再教做不成的命令；恢复一份备份再启动，服务的是备份里的内容（PostgreSQL 上照恢复说的先清空那个库）                                                                                                                                                                                                   |
| 同上，没有写过的，照 `db migration status` 教的 `rollback` 撤回去，SQLite                                                                                                    | 撤得回去；之后是 T3，v0.20.1 的 `start` 教 `db migration auto --retry`，照做重新转换一次，v0.20.1 与本版本先后都服务，内容都在。撤到最后一笔记录之前被杀掉的：每条命令都说再运行一次 `rollback`，照做就做完，之后同上                                                                                                                                                                 |
| 用 v0.20.1 手工转换、没有 `verify` 的，SQLite                                                                                                                                | 开着自动升级：T3，回 v0.20.1 `verify`、`complete`，再装本版本，走得通。关着：直接启动，此后 `verify` 与 `complete` 说没有事要做，把自动升级打开也照常启动                                                                                                                                                                                                                             |
| 用 v0.20.1 计划过恢复一份旧备份、没有转换的，SQLite                                                                                                                          | 说那份备份怎样恢复、怎样结束这个操作；照它 `discard` 一步，之后照常启动                                                                                                                                                                                                                                                                                                               |
| 由 v0.20.1 转换过、本版本启动过的安装                                                                                                                                        | `status`、`trace`、`verify`、`receipt`、`complete` 照常回答；`rollback` 以 1 退出，说 `reverse-migration-required`                                                                                                                                                                                                                                                                    |
| 服务器丢了：v0.19.2 的 PostgreSQL 安装，由 v0.20.1 自动转换、用它做一份备份，再把库清空（`DROP SCHEMA`），或整个删掉、在同一个名字下新建一个空的 → 本版本 `restore`、`start` | `--yes` 与 `--stage` 各走一遍，都服务，备份里的代理在；`db migration status` 说没有事要做，`receipt` 写明库已经不在、没有校验。先 `complete` 过的也一样，它写下的校验留着。同一个空库，v0.20.1 的 `restore` 停在 `schema-history metadata is absent`。SQLite 上把库文件、或连同它的目录删掉，同样两种恢复，之后都服务                                                                 |
| SQLite 的库文件是空的（0 字节，旁边放一个 `-wal`）：由 v0.20.1 装的；v0.19.2 的、由它自动转换过的                                                                            | 九条命令都是 T6，家目录逐字节不变；照话里那条命令恢复一份备份、`--stage` 再启动、整个家目录重新拷一份，三种走法之后都服务，备份里的代理在。v0.20.1 的 `start` 与 `backup` 说 `schema-history metadata is absent`；它的 `restore --yes` 也停住：装起来的停在恢复之前的那份拷贝上（`raw db copy verification failed`，教人加 `--no-safety-backup`），转换过的说要先 `db migration plan` |
| 由 v0.20.1 转换过的家目录搬到别处                                                                                                                                            | 从旧版本带来的技能找不到了，搬回去就好。比本 RFC 早（库里存的是绝对路径），记在 `docs/audit-backlog.md`；手册写明空目录一开始就建在以后要用的位置                                                                                                                                                                                                                                     |
| 托管：v0.19.2 的库 → 本版本的迁移 Job、服务与五种数据库作业 → v0.20.1 的 `plan`、`run`、`verify`、`complete` → 本版本                                                        | 本版本先都拒绝（T4、托管的 T2），库没有改动；v0.20.1 做完、服务过之后，本版本把库从 20 升到 31，v0.20.1 那时还在服务。库里放了一个用户与一个代理，之后都在                                                                                                                                                                                                                            |

托管那一条，平台由一个照 CrewStation 源码（`bb5387ad`）答话的小程序代替：本机已经没有装 CrewStation。所以**还没有走过**的是：由平台自己从 v0.20.1 的提交构建并部署（T4 与托管的 T2 靠它；发布脚本从仓库的任一提交构建，道理上可以）。另有两件：

- 托管的旧备份，v0.20.1 的作业停在 `database_migration_restore_unsupported`：平台到那个提交为止不交出旧格式的备份。托管的 T2 说的路要等平台支持，部署手册写了这一句。
- PostgreSQL 升过小版本的安装，把库放回原来的服务器版本再用 v0.20.1，没有走；放回地址的走过，两者是同一个比对。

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

| 情形                                                 | 结果                                                                                                     |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 拒绝得太宽，挡住了 v0.20.x 的安装                    | 用两个真的程序各做一个家目录来测；库版本 20 与 30 各一例；关着自动升级、被中断在切换之后的那一种也有一例 |
| 漏了一个入口                                         | §1.2 的每一行各有用例；守卫：凡是把库升上去的地方都要拿到底线                                            |
| 别的版本没做完的升级，被一条无害的命令顺手升过了底线 | 从此没有人能校验它。前面，每一个命令都先说 T3；已经升上去的按在用处理（§2.1）                            |
| 旧记录的规则盖住了今天的一次没写完                   | 它只看 `recovery`，今天的写入没有它                                                                      |
| 用户照着话做了，v0.20.1 也升不上来                   | 那是 v0.20.1 自己的缺陷，今天同样会遇到；夜跑每天走这条路                                                |

## 9. 测试策略

| 用例                                                                                                                                                                                                                                               | 要抓住的错误                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| §2.1 每一种状态、§2.2 每一个入口，SQLite 与 PostgreSQL，v0.19.2 的家目录：话、退出码、**数据库与内容逐字节不变**，没有会话目录                                                                                                                     | 拒绝之前已经写了备份、会话或新库                                                                                |
| 库版本 0、19 拒绝；20、30 接受：启动、恢复 SQLite 归档、恢复可移植归档、`doctor`、`user list`；托管的发布作业                                                                                                                                      | 差一；从恢复绕过去；`doctor` 说一切正常                                                                         |
| 由 v0.20.1 转换过的家目录照常启动，几条命令照常回答；停在切换之后的（自动的与手工的）：每一条命令 T3，什么都没变；关着自动升级用过再打开、写过与没写过、恢复一份备份再启动：都在用                                                                 | 拒绝得太宽；一条无害的命令之后谁也做不完那次升级，`start` 把切换撤回去或永远停住                                |
| 没做完的会话、校验没过的、手工操作、旧的搬迁（`finalize`、`status`）                                                                                                                                                                               | 还是被接着做了；教的命令自己也拒绝                                                                              |
| 单机没有指针 → T5：PostgreSQL 的旧格式、转换过的、装起来的；SQLite 的转换过的（转换的记录在与不在）、装起来的。每一种照它说的走两遍：拷回来；真的恢复一份备份再启动。恢复做到一半 → 先说它                                                         | 教人清空正在用的库；对一个版本 30 的库说“请装 v0.20.1”，或让 v0.20.1 把旧库再转换一次；话里的后一条出路绕回原地 |
| SQLite 的库文件是空的（0 字节，旁边还有 `-wal`；一张表都没有）→ T6：会转换的与用到安装的每一个命令，家目录逐字节不变；重新拷一份、照话里那条命令恢复、`--stage` 再启动，都照常服务。有表没有版本历史的，两种引擎：照旧是原来的错误                 | 把人送到帮不上忙的 v0.20.1；看一眼就删掉了 `-wal`；恢复停在空文件的拷贝上                                       |
| 旧备份的四种（SQLite、PostgreSQL、库版本 0～19、托管）：`restore`、`--stage`、接口（页面显示那句话）；转换时自动留的那份；有还没做的恢复的安装；v0.20.1 的备份照常恢复；别的版本已经接受的那份；更新的版本做的不叫旧备份；出计划与看一眼什么都不写 | 旧的话；话里写着不存在的版本；那份恢复悄悄不做了；新备份也被拒绝                                                |
| 带 `recovery` 的记录：已提交（操作做完、中途结束、找不到；技能更新过、删除了）一轮完成，没有警告，没有文件变化；没有提交的作废；两种引擎、意图与资源包、托管的内容存储                                                                             | 每小时一行的警告；旧版本的文件盖住现在的                                                                        |
| 守卫：程序、门的清单、两份 README 写同一个版本                                                                                                                                                                                                     | 文档与程序走散                                                                                                  |
| 门：v0.19.2 被拒绝且未变；经 v0.20.1 到候选，内容相同；旧备份解到空目录，经 v0.20.1 到候选                                                                                                                                                         | 话里教的路走不通                                                                                                |

**测转换器本身的用例**（约 45 份）要继续从旧格式转换。直接调用的，装配时不给底线；另有约 20 份起真的程序作子进程，用已有的测试开关目录（`AGENT_WORKFLOW_TEST_EPOCH_UPGRADE`，`SO/infrastructure/local/autoUpgradeTestFailure.ts`）里的一个文件关掉底线，平时没有这个目录就不读。问它的这个函数单独成一份，只读不写：库结构的登记也要问它，和会写文件的开关放在一起时，17 份只读的用例不再能合在一个进程里跑，其中一份占内存的守卫也就不会再被单独安排。它们等转换器删除时一起走。

## 10. 设计门

2026-12-25～26，一位只读评审，只审功能，没有看过作者的结论；用真的 v0.16.3、v0.20.1 与今天的主干在 SQLite 上跑过，PostgreSQL 与托管只读了代码。第一稿的判断是“修完下面的再给用户看”：必须改 2、应该改 8、小项 9。逐条对过源码，全部折入，下面几条的改法与评审建议的不同：

- **旧备份**：评审建议 T2 写出 v0.20.1 的五步，或指向手册。改教更短的路：解到空目录（PostgreSQL 的先由做它的版本恢复），再用 v0.20.1 启动一次；后一半正是夜跑每天走的。五步放进手册（实现门时又拿掉，§11）。
- **“没有改动任何东西”不全对**（读配置时会去掉三个旧开关）：评审建议先判断再读配置，或只承诺数据库与内容。取后者：那次改写今天每一条命令都会做，原件留在旁边，v0.20.1 也一样做。
- **T1 与 T3 的几种例外**（关着自动升级、手工操作、旧的搬迁）：评审建议各加一句。改为一句“没有的话，照它说的做”：v0.20.1 在每一种上都会说下一条命令（评审跑过；旧的搬迁只读过代码）。

**第二次复看**（2026-12-26，同一位评审看改过的文字，又用真的程序在 SQLite 上跑了几条路）：判断与问它的几处都站得住，改下面几处就能给用户看；逐条对过源码，全部折入：

- T2 对许多旧备份走不通：v0.15.1 及更早的没有 `restore`，也没有 `manifest.json`；自动留的那份写的不是版本号；没有一份带着 `secret.key` 与 `runs/`。改成解到空目录，并按备份的样子分四种（§2.4）。
- 单机 PostgreSQL 丢了 `database-generation.json`：不管库是哪种格式都是 T5，排在 T1 前面；T5 也说清要拷两样东西（§2.1）。
- 判断表里两行的次序反了：关着自动升级、已经切过去的那一种会永远得到 T3（§2.1）。
- 托管：判断里的那一行写明“单机”；发布作业遇到旧格式也说 T4；恢复旧备份的作业有自己的一句（§2.2）。
- 单句：夜跑的作业数、第三处规则、v0.19.3 的两份、旧搬迁的 `status` 会写、库版本读不出来时照今天的路走、还没做的恢复，都改了。

## 11. 实现门

**拿走了什么、文档、发版工具**（2026-12-29～30，一位只读评审，只审功能，没有看过作者的结论；用真的 v0.19.2、v0.20.1 在两种引擎上跑过）：判断是“改后通过”，必须改 1、应该改 4、小处 3。逐条核对过，都成立，全部改了：

- **手册教的手动恢复会停在普通的旧数据上**：备份里有没结束的旧任务，计划就拒绝，而程序给的建议（取消）对已经中断的任务行不通。PostgreSQL 的六步前面加上“先处理旧任务，再做备份”，附一条查询；少了 `--content-root` 会怎样、再来一次要换第二个空库、哪几种情形没有人走通过，都写明。SQLite 的那种手动走法删掉。改完照手册的文字走了一遍（§2.5），查询也是从手册里读出来跑的。
- **合到一起的树上有七份用例是红的**：五份是期望、登记与录制没有跟上；另外两份指同一处：一个函数写在了只该装配的文件里，挪到了端口旁边。
- **转换过的家目录搬走之后，从旧版本带来的技能找不到**：比本 RFC 早，登记在 `docs/audit-backlog.md`；手册写明空目录一开始就建在以后要用的位置。
- **发版门不再比对“没有改动”时，没有用例变红；AC-7 的守卫不看人照着做的那几步**：各补上用例，把评审种过的错种回去，都变红。守卫现在看七份文档里说到底线与要经过的版本的每一处。
- 小处：手册一句、夹具的两句注释改了；“有一例失败，工具就以 1 退出，工作流照样收下”补了用例。

**程序拒绝什么、不拒绝什么**（2026-12-30，另一位只读评审，只审功能，没有看过作者的结论；用真的 v0.19.2、v0.20.0、v0.20.1 的家目录在两种引擎上跑过，往程序里种了 40 处错）：判断是“改后通过”，必须改 2、应该改 3、小处 9。逐条核对过，都成立：

- **v0.20.1 停在校验之前的安装，先跑一条 `backup` 就再也走不出去**：只用库的命令不问升级做完没有，顺手把库升到最新；之后 v0.20.1 打不开它，本版本的 `start` 接着做那次校验又通不过，把切换撤回去，写过东西的停在 `reverse-migration-required`。改成 §2.1 的两半：能说 T3 的时候每一个命令都说；库已经在 20 以上的，别的版本留下的一律算历史。手工转换没有校验过的走同一条规则，`db migration status` 不再教做不成的命令。第一次写入之前仍教得到的那条 `rollback`，补走时又发现一处：它停在最后一笔记录之前的话，说的是 T3，而 v0.20.1 做不完它，两边互相指；改成说再运行一次。
- **T5 的第二条出路，在 v0.20.1 转换过的家目录里绕回原地**：没有指针时，做成了、没有 `complete` 的切换挡住恢复，说先 `complete`，而 `complete` 又要指针。自动升级过的安装都是这个样子，正是最需要这句话的。改：这样的切换不挡恢复，恢复完成就成为历史。两条出路都用转换过的家目录补上用例，各带一次真的恢复。改的时候还发现：PostgreSQL 上恢复之前先要清空库，记着“没有校验过”的那次切换没有库可记，改为不要那个库也能记成结束；恢复之后问 `db migration status`，不再去开那个库；还没有校验过的，先说 T3，不先叫人清空它。
- **SQLite 安装丢了 `database-generation.json`**（按必须改处理）：转换过的说 T3 或 T1，照 T1 做，会把旧库再转换一次，之后写的内容看不到了；用这种格式装的，停在 `epoch2-unpublished-installation-not-adoptable`。加 T5 的 SQLite 一句，与“怎样算用过的库”那张表（§2.1）；那个代码不再给人看。
- **手工转换、没有校验就换成本版本的**，手册原来说 `verify` 与 `complete` 照常回答：改正，写明先用 v0.20.1 做完（手册 §2a）。
- **拿掉五条规则，没有用例变红**：T5 对新格式的那一半、旧版本接受过的恢复在做的时候再核对一次、比本版本新的备份不叫作旧备份、旧格式的安装上先说还有恢复没做、看一眼恢复不写 `secret.key`。各补上用例。补第二条时发现 PostgreSQL 上这样的恢复进退不得：做到一半被拒绝，既不能续完也不能取消，之后每次启动都失败。原因是认领就算“开始往目标库写”；改成真的开始写才算，与恢复手册一直写的一样，所以可以 `restore cancel`。
- 小处：`plan` 与 `restore-backup` 没有可转换的就直说，什么都不记下；还没有做的旧恢复，`restore status`、`restore cancel` 在 SQLite 上也说；托管的 daemon 遇到空库，话里改说数据库作业；只计划过恢复一份旧备份的，说怎样结束，不说 T3。另外四处比本 RFC 早，或只是多绕一步，不在这里改，登记的在 `docs/audit-backlog.md`。
- **服务器丢了之后，恢复不了备份**（走 T5 的第二条出路时看见的，比本 RFC 早，v0.20.1 也这样）：v0.20.1 自动转换过的 PostgreSQL 安装，切换都是校验过、没有 `complete` 的。恢复要一个同名的空库；换掉指针之前，又要到那个库里去看第一次写入，库空了就停在 `schema-history metadata is absent`，除非清空之前先 `complete` 过。改成：库已经不在，就没有什么可以 `complete` 或 `rollback`，那次切换记成结束，记录写明库已经不在、没有校验；从前的那次校验留在它自己的回执里。库还在的照旧，第一次写入之前仍要先结束那次切换。SQLite 的库文件没了是同一件事，一样改。
- **复看**（2026-12-30，同一位评审看改过的代码，用真的程序在两种引擎上又走了一遍，种了 39 处错）：判断是“通过”，必须改 0、应该改 1、小处 8。应该改的是少一条用例，已补：PostgreSQL 的恢复开始写之后不能再取消，拿掉那一处从前没有用例变红，现在 `rfc715-restore-kill-matrix-postgresql` 会。小处改了四条：`status` 不再说做得成一次其实会被拒绝的 `rollback`；`trace` 对换掉的库说同一句；只计划过恢复旧备份的，先说安装本身没有问题；拷到一半的文件夹不算用过的库，补了用例。另外四条登记在 `docs/audit-backlog.md`，其中一条先把 §2.1 的表与注释改成代码真的在问的“开着的操作”。同一轮加了 T6：空的库文件原来得到 T1，照做没有用。
