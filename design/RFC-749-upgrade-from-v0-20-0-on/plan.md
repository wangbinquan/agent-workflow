# RFC-749 实施计划

产品内容见 [proposal](./proposal.md)，做法见 [design](./design.md)。路径缩写同 design。

## 1. 前置

- 设计门通过，意见折入三份文档（[design §10](./design.md#10-设计门)）。
- proposal §5 第 2～4 件与 §6 的八项，用户 2026-12-27 已确认（「都按建议」）。第 1 件（生产现在是哪一版）还没有答：不挡实现，发下一个正式版之前要问到。
- 与 RFC-745（换回上一个版本）都改升级的路。谁先落地，另一份按落地后的样子改稿。
- **发布次序**：本 RFC 落地后的第一个正式版起生效。生产若还在 v0.20.0 之前，要先用 v0.20.1 启动一次。

## 2. 任务

| 编号            | 内容                                                                                                       | 依赖   | 做完的样子                          |
| --------------- | ---------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------- |
| **RFC-749-T1**  | 三件套；登记 `design/plan.md` 与 `STATE.md`；设计门；用户确认                                              | —      | §1 满足                             |
| **RFC-749-T2**  | 旧记录的规则，两个主人、两种部署（design §3）                                                              | T1     | 调研的那份用例改成新的期望，全过    |
| **RFC-749-T3**  | 删掉三段与它们专用的部分（design §4）                                                                      | T2     | 没有只为旧记录存在的导出            |
| **RFC-749-T4**  | 底线、判断与几段话；design §2.1、§2.2 的每一行；页面两种语言各一句                                         | T1     | 每一行一个用例                      |
| **RFC-749-T5**  | 库真的被升上去的四处各看一次：启动两种引擎、恢复两种归档（design §2.3）                                    | T4     | 0、19 拒绝，20、30 接受             |
| **RFC-749-T6**  | 在本机的 CrewStation 上从 v0.20.1 构建并部署一次，结果写回 design §2.5                                     | T4     | T4 那段话定稿；走不通就回来告诉用户 |
| **RFC-749-T7**  | 拒绝的用例：真的 v0.19.2 家目录，逐字节比对；测转换器的用例怎样关掉底线（design §9）                       | T4、T5 | proposal AC-1                       |
| **RFC-749-T8**  | 登记簿、发版门、夜跑、`chain` 的中间版本、反面对照；迁移测试删 59 份、改 4 份（design §5）                 | T4     | 夜跑手动跑两次（见 §6），绿         |
| **RFC-749-T9**  | §3 的登记；文档与积压（§5）                                                                                | T2～T8 | 守卫：三处写同一个版本              |
| **RFC-749-T10** | 集中验证；实现门；修复并复验                                                                               | T2～T9 | 结论写进 design                     |
| **RFC-749-T11** | 发布，按提交号看 CI；索引与 `STATE.md` 标 Done；发版说明；问用户草稿发布 `upgrade-fixture-binaries` 删不删 | T10    | —                                   |

一次推送，四个提交：本 RFC（T2～T9）；做的时候看见、比它早的一处缺陷“数据库丢了之后恢复不了备份”，单独一笔；集中验证时撞上的一条偶发停住的用例，改成不读管道；上库时的记录。全部写完之后集中验证一次。

## 3. 登记

- `BT/fixtures/rfc662-error-code-status-oracle.json`；两份技能的行为预言（它们录着旧的恢复）。
- `BT/architecture/`：`rfc317-registry-reverse-completeness`（`:53`、`:129`）、`rfc359-converged-twins`（`:473`）、`rfc359-w5-artifact-format-portability`（`:85`）、`rfc401-resource-write-participants`（`:137-140`）、`rfc515-composition-assembly-only`（`:228-234`）。
- `scripts/ci/` 的 `backend-shared-pool`、`backend-shards`、`classify-ci-changes`；`BT/test-suite-policy.test.ts` 里准许跳过的清单；`.github/backend-migration-test-timings.json`。
- 发版工具自己的用例，它们写死了“每一个登记的都要跑”或今天的清单：`.github/scripts/release-upgrade.test.ts:305-420`（在 `.github/workflows/release.yml:163` 里跑，漏改会让发版门变红）、`BT/release-upgrade-matrix-guards`、`release-upgrade-matrix-negative-*`、`rfc626-release-upgrade-composite-*`、`rfc398-release-registry`、`root-test-entrypoint`、`rfc690-ci-zero-loss-consolidation`、`rfc691-ci-deep-consolidation`、`rfc705-ci-wave5-consolidation`。
- 锁着旧行为的用例——入口：`rfc395-v3-installation-classifier`、`rfc398-auto-upgrade-policy`、`rfc739-migrate-command`、`rfc532-deployment-database-installation-selection-boundary`、`rfc359-t19h-logical-backup-restore`（`:775`：恢复版本 0 的备份）、`rfc395-restore-epoch-routing`（`:150`：旧备份出计划）、`e2e/rfc319-ops-doctor-and-migrate.spec.ts` 的 OPS-015。三段代码：`skill-op-recovery-driver`、`rfc398-skill-delete-recovery`、`rfc359-w36-skill-operation-state-query` 整份删；另约 20 份改一部分。
- 约 45 份用例从同样的入口走进转换器，测的是转换器本身；其中约 20 份起真的程序：`rfc398-start-auto-upgrade*`（5 份）、`rfc398-auto-upgrade-resume-*`（9 份）、`rfc398-postgresql-provisioning`、`rfc398-profile-ref`、`rfc398-rfc349-finalize`、`rfc398-doctor-epoch1`、`migration-trace-grouped-rows`。办法见 design §9。

## 4. 规模

删约 1,650 行，加约 300 行；用例改动与删除约 100 份（59 份是按版本生成的矩阵）；文档 8 份；工作流与发版工具 5 个文件。

## 5. 文档

- `README.md:254-275`、`README.zh-CN.md:220-233`。
- `docs/release-upgrade-rollback.md`：最低版本；经过 v0.20.1 的步骤；旧备份的几种走法（design §2.4、§2.5；带着 `--include-worktrees` 做的归档仍要用做它的版本恢复）；丢了 `database-generation.json` 时怎么办；要撤回转换的须在装新版之前；`:52-66`、`:111` 草稿发布那几段。
- `docs/auto-epoch-migration.md`：写明由 v0.20.x 做。
- `docs/disaster-recovery.md` §2.3 与 `:248-251`、`:277`、`:351-353`；`docs/crewstation-deployment.md:78-136`、`:167-171`；`docs/env-flags.md:162-171`。
- `docs/audit-backlog.md:6358` 关掉，`:6444` 写上它的条件。
- `CLAUDE.md` 与 `AGENTS.md` 的发版规则里提到旧版本种子的一句，改动前另请用户看。

## 6. 验收清单

后端用例只写文件名，省去 `.test.ts`，都在 `BT` 下。“走过”指用真的程序照着做了一遍：v0.19.2、v0.20.0、v0.20.1 是发布出来的二进制，本版本是编译出来的程序（macOS arm64，PostgreSQL 17.12）。“门的用例”是 `scripts/release-upgrade/verify.ts` 里的，发版门与夜跑用的就是它们，已在本机跑过。

跑过的（2026-12-29～30，本 RFC 与 RFC-746、747、748 合到一起、并进当天 `main` 的树）：

- 后端：新写的、改过的、与走同一批入口的用例。SQLite（macOS）316 份 2,556 条；PostgreSQL 17（Linux 容器）244 份 2,456 条，红过四处，都是用例与登记没有跟上，改完重跑都过。`cli.test.ts` 里“doctor”一条要装着 opencode，只在 CI 里跑得成。实现门之后，改动碰到的 112 份又在两种引擎上各跑一遍：SQLite 1,254 条，PostgreSQL 1,310 条，都过。
- 实现门第二位评审之后又改了一轮（2026-12-30），改完再跑：SQLite（macOS）核心档与迁移档各整档一遍，28,192 条与 3,266 条；PostgreSQL 17（Linux 容器）走到这些改动的 167 份，1,698 条；SQLite 在 Linux 容器里 24 份，350 条。发版门在这个系统上的六例、PostgreSQL 上的八例、反面对照，用改完的程序各重跑一遍，都过。浏览器用例 4 份 42 条重跑，一条跟着改了话（OPS-015，只在夜里跑）。没过的只有上面说的“doctor”那一条，和本 RFC 第一轮留下、到这一轮宽跑才翻出来的两处，都改好重跑过：17 份只读的用例离开了合用一个进程的那一组（守卫 `rfc635-memory-heavy-units-on-small-runners`），维护子进程的方法表没有跟上（`rfc739-maintenance-effect-selection`）。往代码里种错 48 处，每一处都有用例变红。
- 最后补的一处，数据库丢了之后恢复备份（2026-12-30，[design §11](./design.md#11-实现门)“服务器丢了之后，恢复不了备份”一条）：走到恢复、搬迁与切换的用例，SQLite（macOS）73 份 919 条，PostgreSQL 17（Linux 容器）56 份 789 条，守卫 425 份，都过。往代码里种错 11 处，10 处有用例变红；剩下一处改了没有区别，切换的回执里放的就是同一份校验报告。
- 复看之后的补充（2026-12-30，[design §11](./design.md#11-实现门) 最后一条）：走到这些改动的用例，SQLite（macOS）43 份 624 条；PostgreSQL 17 五整份，加上 `rfc715-restore-kill-matrix-postgresql` 里停在拷贝中途的三条，共 81 条；守卫 425 份 3,930 条，都过。往代码里种错 15 处，每一处都有用例变红。
- 守卫 425 份；行为录制 21 份在两种引擎上都对得上，其中技能的两份重录过：812 次调用只有“… recover operations”那 20 次与旧的不同。
- 真的程序（macOS）：评审走过的几条路，用编译出来的程序在真的 v0.20.1 家目录上又走了一遍，逐项见 [design §2.5](./design.md#25-真的走过的)；发版门在这个系统上的六例；v0.19.2、v0.20.0 与 v0.20.1 在 PostgreSQL 上的八例；反面对照；`l1-start` 的两份。
- 页面用例 24 份 227 条；浏览器用例 4 份 42 条；设置页拒绝上传的那句话，两种语言、浅色与深色各看过一遍。
- 推送之后跑的（T8）：手动跑了两次夜跑（2026-12-30，提交 `902dc286b`）。平常的一次 run 52810137807，Linux、macOS、Windows 都过；反面对照 run 52811561217，Linux 与 Windows 上每一种都停在拒绝的那一句，macOS 那一格没分到机器。它与发版门用同一个工具、同一批用例；发版工作流本身只能由 `v*` tag 触发，等下一次发版。
- 没有跑过：由平台自己从 v0.20.1 的提交构建并部署（T6：本机已经没有装 CrewStation，作业与服务的先后对着替身走过，见 [design §2.5](./design.md#25-真的走过的)）。

- [x] AC-1：真的 v0.19.2 家目录，每一条命令都说出下一步，数据库与内容逐字节不变。
      用例：门的用例 v0.19.2 `sqlite` 与 `postgresql`（发布的程序造数，编译出来的本版本被拒绝，比对家目录与整个库）；门自己有没有在比，`.github/scripts/release-upgrade.test.ts`“a refusal passes when every command refuses and the home is as it was, and on no other terms”；`rfc749-refused-installations`“with the settings …, every command names the release in between, and nothing changes”“with its move from SQLite open/ended, every command names the release in between, and nothing changes”；旧备份 `rfc749-older-backups`“a backup of v0.19.2 on SQLite/PostgreSQL is refused with the way that is open to it, and nothing changes”；`release-upgrade-matrix-55-*`、`release-upgrade-matrix-56-*`，两种引擎。
- [x] AC-2：库版本 0 与 19 拒绝，20 与最新的一版照常打开（写这一条时最新是 30，现在是 31），它们的备份同样；v0.20.0、v0.20.1 的家目录照常升级。
      用例：`rfc749-refused-installations`“version 0/19 of the schema: every command names the release in between, and nothing changes”“version 20/31 of the schema is taken, with its content”“`migrate` brings version 20 up to date”，托管“version … of the schema: the job brings it up to date, and the instance serves its content”；`rfc749-older-backups`“a backup of version 0/19 of the schema on … is refused …”“version 20/31 of the schema is restored and ends at the schema of this release”“version 20 of the schema is restored at the next start, too”，两种引擎；门的用例 v0.20.0 与 v0.20.1 的 `sqlite`、`sqlite-no-sidecar`、`postgresql`、`postgresql-restricted-role`。
- [x] AC-3：照着拒绝的话做，走得通，内容相同。
      用例：门的用例 v0.19.2 `chain`、`postgresql-chain`（v0.19.2 → v0.20.1 → 本版本）与 `old-backup`（备份解到空目录）。走过（逐项见 [design §2.5](./design.md#25-真的走过的)）：关着自动升级的安装，去掉那一项与手工出计划各一遍；PostgreSQL 的旧备份按手册的六步，有任务在等评审的、都结束了的、没有结束的旧任务先处理掉的各一遍；SQLite 的旧备份，有 `runs/` 与没有各一遍；数据库服务器换了地址的安装，放回去与照六步恢复各一遍；库版本 0 与 19 的备份，SQLite 与 PostgreSQL。走不通的也写进了手册：备份里还有没结束的旧任务，或有任务在等评审而少了 `runs/`，第 2 步会拒绝。
- [x] AC-4：带着旧写入记录的库一轮之内全部了结，没有警告，没有文件变化。
      用例：`rfc749-old-skill-write-records`“committed records are settled in one round, whatever became of the operation they name”“committed records are settled although the skill was changed again or deleted since”“records written in …: an uncommitted creation keeps its files, an uncommitted version gives up only its own staged ones”，意图与资源包、文件在本机与在对象存储里，两种引擎；今天没写完的一次照旧补完，也在这一份里。
- [x] AC-5：由 v0.20.1 转换过的安装，本版本启动过一次之后，照样回答那次转换。
      用例：`rfc749-refused-installations`“once converted and opened by this release, it still answers every question about its switch”。走过：`status`、`trace`、`verify`、`receipt`、`complete` 退出码都是 0；`rollback` 以 1 退出，说 `reverse-migration-required`。没有校验过的（v0.20.1 停在校验之前，或手工转换的）是另一条规则，在 `rfc749-unfinished-switches`，两种引擎：“every command names the release that can end it, and nothing changes”“with the automatic upgrade off it is used as it is, and it stays in use when that is on again”“past the floor: whoever asks about it hears that nothing has to be done”“past the floor: `restore …` puts a backup in its place, and the next start serves that”“past the floor: before the first write it can be undone, also when that is stopped …”。走过。校验过、没有 `complete` 的，恢复一份备份时怎样结束，也在这一份里：“checked and not completed, it has to be completed or undone before a restore, and then the backup takes its place”“with its database gone／empty, `restore --yes`／`--stage` puts a backup in its place, and the next start serves that”；`rfc395-af1-pointer-replacement`“ends when its database is gone: …”五条与“ends when the file of its database is gone, and none is put there”。走过。
- [x] AC-6：单机的安装丢了 `database-generation.json`，PostgreSQL 与 SQLite 都一样：每一条命令都说把它拷回来；没有一句话教人清空正在用的库，或把旧库再转换一次；拷回来与恢复一份备份，两条出路照做之后都照常启动。
      用例：`rfc749-lost-pointer`，两种引擎，安装有 v0.20.x 转换过的、连 `database-migrations/` 也没了的、由新格式装的：“every command names the missing file, and nothing changes”“with the file and the folder copied back it is in use again”“when they are lost, `restore --yes`／`--stage` and a start lead to an installation that serves”“a restore does not take the database that was in use for its target, and does not ask for an empty one”，以及哪些库文件算用过的那一组；`rfc749-installation-judgement`“it is told to copy the file back, whatever else lies there, and never to install or empty anything”。走过。那个文件还在、它写明的 SQLite 库文件却是空的，是另一句话，两条出路同样照做一遍：`rfc749-refused-installations`“a database file with nothing in it”那一组，`rfc749-installation-judgement`“an installation whose database file holds nothing is told so, whatever is recorded beside it”。走过。
- [x] AC-7：手册、两份 README、程序里的话与发版门的清单写的是同一个版本号，有守卫。
      用例：`rfc749-one-supported-version`，四条；手册里人照着做的每一步都在内。其中一条把程序里的版本改掉，守卫要在每一处报出来。

## 7. 发版说明

下一次发版时抄进去。先写要人动手的。

**升级之前**

- 这一版只支持从 v0.20.0 起的安装直接升级。更早的，先装 v0.20.1、用它启动一次，再换成这一版。不确定现在是哪一版，直接启动也没有关系：不支持的安装它拒绝启动，说清下一步，数据库与内容一个字节都不动。步骤见[升级手册 §2a](../../docs/release-upgrade-rollback.md)。
- v0.20.0 之前做的备份，这一版不恢复；`restore`、设置页上传与 `db migration restore-backup` 都会说清走哪条路（手册 §2b）。旧的备份要留着的话，把 v0.20.1 的程序一起留着。**靠 PostgreSQL 旧备份的，趁旧安装还在，先照手册 §2b 恢复一遍**：备份里有没结束的旧任务就恢复不了，要回旧版本处理掉、重新做一份。
- 想撤回 v0.20.x 做的格式转换的，在装这一版之前用 v0.20.1 撤回；这一版启动过之后不能再撤回。
- 用 `db migration run` 手工转换的安装，先用 v0.20.1 做完 `db migration verify` 与 `db migration complete`，再装这一版：没有校验过的转换，这一版补做不了。漏了也不丢数据：开着自动升级的，它会说先回 v0.20.1 做完；关着的，它直接启动，安装照常使用，那次转换不用再做什么（手册 §2a）。
- 托管部署：更早的数据库同样先部署由 v0.20.1 构建的版本，把它的数据库作业做完，服务过一次，再部署这一版。

**改了什么**

- 安装丢了 `database-generation.json`（换机器时只拷了一部分文件就会这样），每条命令都会说把它拷回来，找不到就恢复一份备份；PostgreSQL 与 SQLite 都一样。以前 PostgreSQL 的会当成旧格式去转换，再教人清空那个库；SQLite 的会把转换前的旧库再转换一次，之后写的内容就看不到了，或者停在一个错误代码上（手册 §2c）。
- SQLite 的数据库文件是空的（例如家目录没有拷全），`start`、`doctor`、`backup` 等命令会说是哪个文件：重新拷一份，或恢复一份备份，空文件不用先删。以前只说 `schema-history metadata is absent`，恢复备份也停住（[灾难恢复 §2.0](../../docs/disaster-recovery.md)）。
- PostgreSQL 上，等下次启动做的恢复，在写进目标库之前就被拒绝的，现在可以 `agent-workflow restore cancel`。以前既不能取消也不能续完，每次启动都失败。
- 由 v0.20.x 自动升级过的 PostgreSQL 安装，数据库服务器丢了，在正在用的那个名字（`<名字>_epoch2`）下建一个空库，就可以恢复一份备份（[灾难恢复 §2.4](../../docs/disaster-recovery.md)）。以前停在 `schema-history metadata is absent`，除非在那之前运行过 `db migration complete`。
- 从 v0.19 带过来、每小时在日志里报一次的技能写入旧记录，启动后一轮之内了结。
