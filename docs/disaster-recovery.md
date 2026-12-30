# 灾难恢复（备份与恢复）

本文面向运维 / 自部署用户，覆盖 agent-workflow 的备份、恢复、启动完整性检查与恢复后处置（RFC-213）。

本篇默认当前 epoch-2。单机数据根是 `~/.agent-workflow/`（可用 `AGENT_WORKFLOW_HOME` 改位置）；
PostgreSQL / CrewStation 使用独立数据库及选定的内容后端。**本版本只恢复 v0.20.0 起做的备份**，更早的见 §2.3：

- **SQLite 库**由 `database-generation.json` 的 v2 pointer 选择，通常是
  `databases/<generationId>/db.sqlite`（WAL 模式）；结构化状态及 native history/meta 都在该库中。
  根目录旧 `db.sqlite` 可能是 v0.20.x 转换之前的旧库，不能拿它覆盖当前库；
- **磁盘工作区** `worktrees/`（每任务一个 git worktree）、`repos/`（源仓镜像）、`runs/`、`logs/`。

本地系统备份位于 `~/.agent-workflow/backups/`；SQLite tar 包含 `manifest.json` 和原生
数据库快照，逻辑备份按 recorded contract / artifact manifest 标识。托管备份存为平台对象。
epoch-2 逻辑备份的 `epoch2-metadata.json` 绑定摘要，保留转换 archive、history restrictions、
确认/批准材料及 generation lineage；不能只复制 business 表。SQLite 快照保留库内同类元数据。

**备份永远不含 `secret.key` 与 `token`**。`secret.key` 是仓库凭据的加密钥匙——请与备份一起
**单独**保管（见 [异机恢复](#4-异机恢复与凭据)）。

---

## 1. 备份

### 1.1 手动备份：`agent-workflow backup`

```bash
agent-workflow backup [--include-worktrees]
```

产出 `backups/agent-workflow-<时间戳>.tar.gz`，内容：

| 内容            | 说明                                                         |
| --------------- | ------------------------------------------------------------ |
| `db.sqlite`     | `VACUUM INTO` 一致性快照                                     |
| `config.json`   | daemon 配置                                                  |
| `skills/`       | 本地技能树；数据库内容按 ContentRef / content bytes 一并保留 |
| `workflows/`    | 每个工作流一份 YAML（可移植形式；DB 里同样有）               |
| `manifest.json` | 种类 / 二进制版本 / 迁移身份（恢复版本闸的依据）             |
| `worktrees/`    | 仅 `--include-worktrees` 时（见下）                          |

不包含：`secret.key`、`token`、`repos/`、`runs/`、`logs/`，默认也不含 `worktrees/`。

该命令选择当前 pointer 指向的数据库，daemon 在不在跑都能执行。v0.20.0 之前的安装它不备份、只说下一步，
那种安装怎么留备份、怎么升级见[发布 / 升级 / 回滚 §2a](./release-upgrade-rollback.md)。PostgreSQL 使用逻辑导出与 metadata sidecar。
Settings 页的「导出备份」按钮（`POST /api/backup`）等价，但**不带** worktrees。

**原子发布、回读验证与回执**（RFC-716）。每一种备份（手动、定时、pre-migration、pre-restore；两个 provider）
都在隐藏的暂存目录 `backups/.staging-<backupId>-<pid>/` 里写好，打包后**回读一遍**（gzip 校验、sha-256、
tar 条目与暂存清单逐条比对、`manifest.json` 字节一致）才以最终文件名**不覆盖地**发布，旁边写回执
`<文件名>.receipt.json`（备份 id `bkp_<ulid>`、种类、provider、大小、归档摘要——与据它做的恢复操作的
`artifactDigest` 同值——、成员、跳过的 worktree 及原因、各时间、写者）。被杀或失败的备份不会在最终文件名上
留下截断的包：失败的尝试与被打断的尝试记在 `backups/.attempts/`（保留最近 50 条），过期的暂存与临时项在
daemon 启动、每次备份之前与每小时的保留任务里被清扫（写者进程已不在，或 24 小时没有任何变化）；回执已写好、
归档已出现在最终文件名上的那一份向前补完。文件名、族前缀与归档格式不变，较早的二进制照读（忽略回执与隐藏目录）。

```bash
agent-workflow backup list [--json]            # 已验证 / 无回执 / 损坏，最近失败或被打断的尝试，过期临时项
agent-workflow backup verify <file|--all> [--deep]  # 整读一遍并与回执比对；--deep 再解包检查库
```

独立部署的 `GET /api/backup/local` 返回同一份目录（托管部署的 `GET /api/backup` 是托管目录，形状不同）。

#### `--include-worktrees` 及其限制

把**非终态**任务（`running` / `pending` / `awaiting_review` / `awaiting_human` /
`interrupted`）的 worktree 一并捕获，供恢复后重建。注意三条硬限制：

- **整树捕获**：打包的是 worktree 的完整工作树（只排除 `.git`），**包含 `.gitignore`
  忽略物**（`node_modules/`、构建产物等）。
- **单任务 64 MiB 上限**：超限的任务被**跳过**（不捕获、不失败），记在 daemon 日志与备份回执
  （`members.worktrees.skipped`，逐任务带原因）里。大仓 + 依赖装满的 worktree 很容易超限。
- **tar 失败逐任务跳过**：某个 worktree 打包失败（如 agent 正在其中写文件）只跳过该任务，
  不会让整次备份失败。

### 1.2 自动定时备份与轮转

`config.json`（或 `agent-workflow config set <key> <value>`）里的 RFC-213 键，全部默认保守
（不改变既有安装的行为）：

| 键                        | 默认       | 含义                                                                 |
| ------------------------- | ---------- | -------------------------------------------------------------------- |
| `backupIntervalMs`        | `0`（关）  | >0 时 daemon 每隔该毫秒数自动 `createBackup`（scheduled 种类）并轮转 |
| `backupRetentionCount`    | `7`        | 轮转规则里的「最近 N 份」                                            |
| `backupRetentionDays`     | `30`       | 轮转规则里的「新于 D 天」                                            |
| `backupMaxTotalBytes`     | `0`（关）  | 可轮转集合的总字节上限；超出时从最旧开始删到装下                     |
| `backupOnMigration`       | `true`     | 启动检测到 pending 迁移时先做 pre-migration 原始拷贝备份             |
| `sqliteSynchronous`       | `'NORMAL'` | `PRAGMA synchronous`；掉电耐久性要求高的部署可切 `'FULL'`            |
| `walCheckpointIntervalMs` | `0`（关）  | >0 时周期执行 `wal_checkpoint(TRUNCATE)` 约束 `-wal` 膨胀            |

另有 `backupProtectedKeepCount`（默认 `10`）：手动与每个 `pre-*` 家族各保留最新 N 份（`0` = 不自动清理）。

**轮转规则**（保留任务：daemon 启动后约 30 秒与之后每小时各跑一次，**无论 `backupIntervalMs` 是多少**；
每次定时备份结束后也会唤醒它）：

- 文件名为 `scheduled-*` / `auto-*` 的包是**可轮转集**：**KEEP 当且仅当在最近 N 份内，或新于 D 天**；两条都不满足才删除。
- `backupMaxTotalBytes > 0` 时，对上一步存活下来的可轮转集再做总量收敛：超出上限就从最旧
  开始删，直到装下（至少留 1 份）。上限**只管可轮转集**，manual / pre-\* 不计入也不受其约束。
- **手动备份（`agent-workflow-*`）与每个 `pre-*` 家族（`pre-restore`、`pre-restore-fs`、`pre-migration` 分开算）
  各保留最新的 `backupProtectedKeepCount` 份（默认 10）**，更旧的自动删除；设为 `0` 则这些家族永不自动删除。
- 顺序按回执里的备份时间（没有回执的旧包按修改时间）。**验证失败的包**（回执与文件不符，或旧包的 gzip 校验失败）
  **不计入保留数、也不自动删除**——它们不再挤掉好备份，由 `doctor` / `backup list` 报出来，确认后手工删除。
- 升级之前留下的、没有回执的旧包，由保留任务各做**一次** gzip 校验（每份读一遍，结果写在
  `<文件名>.check.json`；每次运行有读取量上限，余下的留到下一次）；截断的因此被识别为损坏。还没校验到的照旧计入。
- **永不删到 0**：`backups/` 里至少留下最新的 1 个未损坏的包。
- 定时备份有重入保护：上一次备份还没做完时到点的 tick 直接跳过。
- 单机 PostgreSQL 在 RFC-426 之前的版本里，定时备份误按手动备份落盘（`agent-workflow-*`，且带 worktrees），
  不参与上面的轮转；升级后新的定时备份为 `scheduled-*`。此前留下的那些包仍按手动家族处理。

`backupIntervalMs=0`（默认）时不起定时备份的 ticker，但**轮转照跑**（上面的保留任务与它无关）。

### 1.3 pre-migration 自动备份

`backupOnMigration=true`（默认）时，daemon 启动发现数据库的迁移进度落后于当前二进制
（当前 epoch-2 native history 有待应用后继），会在持有 daemon lock 时、迁移**之前**
尝试一次**原始字节拷贝**备份。此机制不替代 epoch switch 的最终一致性备份：

- 产物：`backups/pre-migration-<旧迁移轴>-<新迁移轴>-<时间戳>.tar.gz`（与其它备份一样原子发布、带回执，
  回执里记 `fromVersion` / `toVersion`）；
- 原始字节拷贝（直接拷 `db.sqlite` + `-wal`/`-shm` 字节），不解析内容——旧 schema 的库
  新二进制根本 SELECT 不动，也可能已经损坏，字节拷贝对两者都免疫；归档格式（manifest v1）不变，
  所以**较旧的二进制仍能 `--no-migrate` 恢复它**（下面的降级回滚）；
- **拷贝失败时拒绝启动**（fail closed：有待应用的迁移而没有回滚拷贝不升级），报错说明原因与两条出路：
  修好原因（磁盘空间、`backups/` 可写）再启动，或显式设 `backupOnMigration=false` 不带回滚拷贝升级；
- manifest 里绑定了产生它的二进制版本（见 [版本闸](#211-版本闸语义)）。

库损坏时（启动完整性检查失败，§2.0），同一机制先写一份**取证拷贝**（`pre-migration-unknown-<新迁移轴>-…`，
回执记 `sourceIntegrity: failed`）再拒绝启动：它保存损坏的字节供排查，**不可恢复、不会被推荐**；同一个损坏的库
（大小、修改时间与摘要相同）反复启动失败只保留一份；拷贝本身失败也照样打印损坏指引。

一次升级把库写坏时，用它回滚：先换回旧二进制，再
`agent-workflow restore backups/pre-migration-....tar.gz --yes --no-migrate`。发布升级门对每个 SQLite 用例都用真的旧二进制
走一遍这条路（恢复候选写下的迁移前拷贝、启动、API 投影与升级前相同，RFC-716）。［2026-12-29：其实只有候选写了这份拷贝的用例才走，即最近发布版的用例与逐级链的用例；
从 v0.19.2 或更早的版本直接升到候选的用例没有这份拷贝，原因见下面第 2 条。］这样回滚，升级之后写的数据会丢。

**不恢复拷贝，直接换回旧程序（RFC-745）**：升级成功、只是新版本不合用时，停掉新程序，换上旧程序，照常启动；不要跑 `restore`。
升级之后写的数据还在，以后再换回新程序也可以。限制：

1. 只限 SQLite。（PostgreSQL 见下面一段。）
2. 升级之前，这个库就由 v0.20.0 或更新的发布版打开并使用过。从更早的版本先升到 v0.20.x、用过再升级的，也算，两条路都能走。新程序全新安装的库不行；
   从 v0.19.2 或更早的版本直接升到新版的库也不行：那次升级换了库的格式，不写 `pre-migration-*` 拷贝，要按 [runbook §3b](./release-upgrade-rollback.md#3b-首次业务写入前撤回-epoch-切换)、[§3c](./release-upgrade-rollback.md#3c-首写后前滚或从目标备份恢复)
   用切换前的备份与原来的程序换回，切换之后写的数据会丢。不满足时旧程序拒绝启动，报 `schema-history binary-contract-mismatch: <版本号>`，库不会被改动；
   旧程序的 `doctor` 看不出这个问题，仍说都通过。
3. 换回的程序不能早于 v0.20.0，也不能早于建这个库的那一个（新装的，或转换旧格式的）；发布升级门只验升级前用的那一个。
4. 升级后写的数据仍在库里，但只有新版才有的功能，旧程序多半看不到，或当普通内容处理，已知的一种例外见第 8 条；换回新程序后这些功能是否完整，没有逐个核过。
5. 没跑完的评测与检查试用，先跑完或取消再换：旧程序会把这两种任务当普通任务。
6. 旧程序期间做不了备份，手动与定时的都一样：接口只答内部错误（HTTP 500），命令行与日志写
   `SQLite source table roster does not match the RFC-349 schema contract`。要备份就先换回新程序，或在升级前备好。
7. 有没做完的恢复时，先续完或退回再换（§2.2「降级」）；只暂存、还没开始的，用 `agent-workflow restore cancel` 取消。留着不管，新程序下一次启动会接着恢复，旧程序期间写的数据就被换掉了。
8. 在用图驱动研发数字人（类型 `graph-development`）的，直接换回后它们接不了新任务：新程序第一次启动就把已有的这种数字人从第 3 版升到第 4 版，而 v0.20.0 与 v0.20.1 只会跑到第 3 版。
   - 给它们创建任务，最后一步报 `digital employee graph-development@4 cannot start new work`；从类型列表进去新建一个，也会被拒。
   - 在新程序上交给它们的任务打不开，页面报内部错误，日志每秒多一条警告。
   - 响应规则派给它们的事件作废，日志里没有记录；换回新程序之后也不会补派，要手工派。
   - 升级之前就开始的任务照常做完，下面三种除外；换回新程序之后，创建任务与接收新事件都恢复。另一种内置数字人（`development`）不受影响。
   - 在新程序上走过一段的这种任务，有三种在旧程序里接不下去（RFC-748；读 v0.20.1 的代码得出，没有跑过）。都只是报错，不改数据，换回新程序就接着走：
     最近一次校验没有形成候选的，打不开证据页；有过一次没有形成候选的校验的，交付不了；换回的那一刻，正好有一轮带着被合并请求的消息顶掉的一步、还没有做完的，那一轮接不下去。

   要在旧程序上接着用它们，恢复升级前拷贝；或者打开 `/digital-employees/graph-development@3` 这个地址，新建一个来用。
9. 在新程序上把脚本依赖环境的保留天数（设置 `scriptEnvTtlDays`）改成过 0 的，换之前先改回大于 0 的数，例如 `agent-workflow config set scriptEnvTtlDays 3650`。0 是新程序才收的（RFC-746）：
   旧程序读到它就不启动，报 `config: validation failed`，后面写着这一项的名字；这时它自己的 `config set` 也用不了，要手工改安装目录里的 `config.json`。
10. 拿不准时，用上面恢复升级前拷贝的那条路（没有这份拷贝的库见第 2 条）。

发布升级门对最近的发布版走一遍直接换回（SQLite，三个系统），Linux 夜跑对 v0.20.0 起的每个登记版本都走一遍；它们用的数据里没有数字人，第 8 条它们验不到。2026-12-29 在一台 macOS 上
用 RFC-745 的成品与发布的旧程序跑过：第 2、3 条用 v0.19.2、v0.20.0 与 v0.20.1，第 5～8 条只用 v0.20.1；第 9 条在 2026-12-30 跑过，也只用 v0.20.1。

以上只对 SQLite。PostgreSQL 没有升级前拷贝：升级之后可以直接换回旧程序，不用恢复（RFC-744），前提与限制见
[发布 / 升级 / 回滚 runbook §3f](./release-upgrade-rollback.md#3f-同一格式内直接换回旧程序)；要留备份，在升级之前自己跑一次 `agent-workflow backup`。

换回 RFC-716 之前的二进制之后：它不认识 `backup list` / `backup verify`，会把它们当成 `backup`、照样写出一份完整备份
（只在恢复升级前拷贝之后换回时成立；直接换回时旧程序的备份会失败：SQLite 的库在升级里加过表就会，见上面第 6 条，
PostgreSQL 的库见 [runbook §3f 第 5 条](./release-upgrade-rollback.md#3f-同一格式内直接换回旧程序)）；
它写的新备份没有回执，新二进制把它们列为“无回执”并由保留任务各校验一次。

### 1.4 WAL checkpoint 纪律

`walCheckpointIntervalMs > 0` 时 daemon 周期执行 `PRAGMA wal_checkpoint(TRUNCATE)`，
把 WAL 帧折进主库文件并截断 `-wal`，避免长期运行下 `-wal` 无界膨胀。默认关（0）。

### 1.5 托管部署（CrewStation）的备份

托管备份是一个 CrewStation 对象（单机 PostgreSQL 逻辑备份格式加侧车 `hosted-backup.json`，不含工作区），
目录在 `GET /api/backup`（设置页的「托管备份与恢复」卡片），操作见 [CrewStation 备份与恢复](./crewstation-deployment.md#备份与恢复)。
RFC-718 起与 §1.1 的单机备份对齐：

- **读回之后才可用**：归档在一次性目录里按 RFC-716 写好、读回，上传之后再从对象存储**完整下载一遍**
  （对象客户端按上传回执核对大小与 SHA-256；摘要相同即与读回过的本地归档逐字节相同，下载的字节不落盘），然后才在同一个事务里
  把对象发布与目录行标为 `ready`。读回失败的备份以 `failed` 结束（`backup-read-back-failed`），对象随失败路径释放；每次备份多一次下载。
- **校验下载整个归档**：「校验」下载并读回整个归档，再比较归档里的 `manifest.json` / `hosted-backup.json` 与目录行
  （备份 id、种类、schema 摘要、源代次、内容计数）。对象不存在报 `backup-archive-unavailable`，内容与记录不符、
  归档损坏或与目录行不一致报 `backup-archive-damaged`（都是 409）；对象存储暂时不可用或网络出错照原样报错（不是对归档的结论）；成功结果的形状不变。
  校验要下载并读完整个归档，很大的归档可能碰到既有的请求时限（守护进程 255 秒空闲、前端 300 秒）。
- **卡住的构建会失败**：构建者在构建、上传与读回期间每 30 秒给自己的目录行续心跳（`updatedAt`）；心跳超过 10 分钟的
  `building` 行（构建者已不在，同一执行纪元也一样）在下一次备份请求或修剪时被判 `failed`，目录也把它显示为失败，
  「创建」随即可用。构建失败后的清理写在进程内最多试三次（间隔 1 秒、2 秒），仍失败就留给心跳超时。
  目录的“失败”是按心跳推断的：构建者其实还活着、只是写不了库超过 10 分钟时，若这期间没有请求或修剪把它判失败，写库恢复后它会续上心跳照常完成（显示回到创建中、可用）。
- **删除**：有备份权限（`backup:run`，与创建相同）的用户可以在卡片上删除已完成、且不是当前恢复来源的备份
  （`DELETE /api/backup/:backupId`，确认后执行）：恢复来源报 `backup-restore-source-protected`，未完成的报
  `backup-not-ready`，不存在的报 `backup-not-found`（404）。删除与修剪一样只释放目录引用，对象在备份释放水位之后由维护任务解除固定；删除的备份在列表里显示为已释放，30 天后从历史里清除。
  单机部署没有这条路由。

---

## 2. 恢复

### 2.0 什么时候需要恢复：启动完整性检查（fail-closed）

daemon 每次启动都会对 pointer 选中的 SQLite 文件跑 `PRAGMA quick_check`（打不开 / 首个 PRAGMA 就抛错的
文件同样按损坏处理）。**检测到损坏时拒绝启动**（退出码非 0），并在 stderr 打印：

- 损坏详情（quick_check 前几行）；
- `backups/` 下的备份清单（RFC-716）：**已验证且可恢复的**（最新在前，带备份 id）、**无回执的**旧包，以及另列的
  **不可恢复的**（取证拷贝、只有配置与技能的 `pre-restore-fs-*`、验证失败的包）；
- 精确的恢复命令：`agent-workflow restore <最新的已验证可恢复备份>`（没有已验证的时取最新的无回执旧包；
  从不推荐取证拷贝、`pre-restore-fs-*` 或损坏的包）；
- 最后一招（不安全）：`AGENT_WORKFLOW_SKIP_INTEGRITY_CHECK=1 agent-workflow start`
  ——跳过完整性门强行启动。只用于「quick_check 误报但库其实还能读」的抢救场景，
  正常情况请走 restore。

**别的进程正占着库文件，不算损坏。** 有两种时候，整个库文件有一小会儿不让别人读：最后一个用库的进程关库时；上一个进程被杀、
WAL 还没写回，下一个进程打开它、先整理 WAL 时。量到的都不到 1 秒（WAL 大到 2.5 GB 时是 0.3～0.7 秒）。`start`、`backup`、`user`
等命令和 `doctor` 恰好这时开库，最多等 5 秒；等不到就报 `another process holds the database <文件>; try again when it has finished`，
不写取证拷贝，也不建议恢复。

- 再跑一次就行。一再这样，在 macOS 与 Linux 上用 `lsof <文件>` 看是谁占着。
- 只报一句 `database is locked`，也是这个意思。`db compact` 一刻也不等就这样报；还没升级的旧库（`db.sqlite` 直接放在主目录里）
  等约 10 秒之后这样报。
- v0.20.1 及更早的版本把它说成损坏：`start`、`backup`、`user` 的损坏详情里写着 `database is locked`，`doctor` 有时只写
  `SQLite database is unavailable or unreadable`。看到这两句先别恢复，再跑一次。当时写下的
  `backups/pre-migration-unknown-*.tar.gz` 不是备份，别拿它恢复。

**库文件是空的**（0 字节，或里面一张表都没有，例如家目录没有拷全）不算损坏，`quick_check` 照样通过。`start`、
`doctor`、`backup` 等命令会直接说是哪个文件：`The database file of this installation, …, is empty.` 安装是从别处拷来的，
就重新拷一份；不是的话照 §2.1 恢复一份备份，空文件不用先删。

库文件整个不见了时没有这句话：`start` 与别的命令会在原处装好一个空的安装。所以先恢复，再运行别的命令；已经装出来的，
先把那个新的库文件连同旁边的 `-wal`、`-shm` 删掉，再恢复。

`agent-workflow doctor` 里的 `database provider` 项跑的是同一检查（只读，不动库文件）。

### 2.1 冷恢复：`agent-workflow restore`

```text
usage: agent-workflow restore <tarball> [--yes] [--stage] [--dry-run]
                              [--no-safety-backup] [--no-migrate] [--skip-integrity-check]
       agent-workflow restore status | resume <operationId> | rollback <operationId> | cancel
```

**冷恢复要求 daemon 已停**（`agent-workflow stop`）。恢复期间进程会持有 daemon 的
单实例锁，杜绝「恢复到一半 daemon 被拉起」的竞态；崩溃后残留的过期锁（进程已死）不会
挡住恢复，但**活着的 daemon 会**——那种情况用 `--stage`（见 2.2）。

行为分层：

- 不带 `--yes` / `--stage`：**只打印恢复计划**（包种类、方向、双方迁移身份）就停下，
  不改任何东西；
- `--dry-run`：同上，且显式声明 dry-run。这两种只读形态在 daemon 运行中也允许执行；
- `--yes`：真正执行（**破坏性**，替换当前数据）。

**一次恢复是一份持久的恢复操作**（RFC-715）：`~/.agent-workflow/restore-operations/<operationId>/` 记着它的阶段
（接受 → 暂存就绪 → 替换 → 验证）、新旧代次与失败细节。操作 id（`dbm_restore_…`）由备份文件的摘要与恢复时的
数据库代次决定：中途被杀或失败之后**再跑同一条命令就从断点续上**（或 `agent-workflow restore resume <operationId>`）；
对刚恢复完、还没启动过的安装重复同一份备份，直接打印已有的结果。一次 `--yes` 按以下顺序执行（任何一步拒绝都发生在动到现有数据**之前**）：

1. 解包 + 读 manifest，**版本闸**判定（见 2.1.1）；`downgrade` 直接拒绝。
2. 合并包内 DB 的 WAL 帧，对包内 DB 跑 `quick_check`——**损坏的备份不会被换入**
   （除非 `--skip-integrity-check`）。库里有技能行、包里却没有 `skills/` 目录的备份同样在门口被拒绝
   （`backup contains skill rows but no matching skills filesystem payload`；RFC-717 起 SQLite 与 PostgreSQL 一致，
   此前 PostgreSQL 会接受并恢复出一棵空的技能树）；CLI 的 `--skip-integrity-check` 在两个引擎上都越过这道检查。
3. **恢复前安全备份（fail-closed）**：`backups/pre-restore-<时间戳>.tar.gz`（当前库的原始字节拷贝）与
   `backups/pre-restore-fs-<时间戳>.tar.gz`（当前 `config.json` + `skills/`）；安全备份失败即中止，当前数据一字节不动。
4. **暂存到一个新代次**：SQLite 在 `databases/<新代次>/` 建好新库并前滚迁移（`--no-migrate` 时跳过）；PostgreSQL 恢复进
   配置的**空**目标库、激活一个新的代次 id（目标必须为空或只有本操作自己的半成品）。当前代次的库在这一步不被触碰。
5. **替换**：`config.json` 与 `skills/` 逐步换入（原件停在操作目录里），最后**只切一次**代次指针
   （`database-generation.json`：新代次、`operationId`、`previous` 指向原代次；原指针字节另存）。
6. **验证之后才算完成**：按代次围栏打开新库、各表行数与备份相符；然后把恢复回来的非终态任务挂起、执行中断
   （见 [第 3 节](#3-恢复后的状态)，SQLite 与 PostgreSQL 相同）、若备份含 worktrees 则重建缺失的活跃任务 worktree，
   并写入一条 `restore` 种类的 recovery_event 审计。

成功后打印操作 id、新旧代次、方向、是否前滚、安全备份路径与各组件复原情况。

**中断与失败**：替换之前失败，当前代次照常服务（SQLite）；替换之后、验证完成之前失败或被杀，**daemon 拒绝启动**，
并打印操作 id、失败原因与下一步命令（`restore resume` 续完，SQLite 还可 `restore rollback` 退回）——绝不会服务一个
恢复了一半的库。PostgreSQL 一旦开始往目标库暂存，失败后也拒绝启动（目标是被清空的库，没有可服务的内容），续完即可。

**退回（仅 SQLite）**：`agent-workflow restore rollback <operationId>` 恢复原指针字节、移回原 `config.json` 与 `skills/`、
删去新代次目录。本次恢复重建的 worktree（见 3.2）被**停放**到 `restore-operations/<operationId>/rolled-back-worktrees/<taskId>/`
并从源仓镜像的 `git worktree list` 里摘掉（RFC-717；此前留在原位、仍在登记里），恢复之后在其中做的改动随之保留在停放处；
恢复之前就存在的 worktree 一概不碰。操作日志的 `worktreesParked` 记下停放处的文件夹（`<taskId>`，撞名时加 `-<n>`），`restore rollback` 与 `restore status` 的输出列出它们与所在目录；停放在退回的其余步骤之前，停放失败时指针、配置与技能都没动，再跑一次 `restore rollback` 即可，重跑时已停放的照样列出。停放处是普通文件夹，不再是 git 工作树（镜像里的登记已摘掉，在其中跑 `git status` 报 not a git repository）；任务分支仍在源仓镜像里，要接着用就从分支另建 worktree、把需要的文件拷过去。停放处不会自动清理，确认不再需要后手工删去 `rolled-back-worktrees/`（操作目录里的 `operation.json` 是这次恢复的记录，留着）。可退的时机：恢复还开着时，或验证完成之后、守护进程**还没在新代次上启动过**之前（启动会写库）。
原代次目录保留到下一次恢复完成，之后删去（磁盘上至多多一份库）。PostgreSQL 的恢复不能退回（目标通常就是被清空的原库），
续完或恢复另一份备份。

**同一时刻只有一个物理恢复类操作**：恢复开着时（含暂存的），提供方迁移、纪元切换与再一次恢复被拒绝（409，提示
`restore resume|cancel|rollback`）；提供方迁移开着时（直到 `db migration finalize` 或 `rollback`），恢复被拒绝。

#### 2.1.1 版本闸语义

epoch-2 版本闸读取备份的 **native schema-history 版本、合同和实际 catalog**，与当前 binary
所带 history 比较。CLI 保留 `backup migration` / `this binary` 字段名，它们不表示继续使用
epoch-1 `_journal.json` 的行数或时间戳判版。

- 备份**更新**于二进制（`downgrade`）→ **拒绝**，现有数据不动。备份是新版本二进制做的，
  旧二进制没有对应 schema 的代码——先升级二进制，或挑更旧的备份。
- 备份**更旧**（`forward`）→ 接受，恢复后自动前滚迁移到当前二进制。
- 相同（`same`）→ 接受，无需前滚。
- 缺外层 manifest 时仍须从数据库内的 recorded history 识别；未知、损坏或不支持的合同
  不因“缺 manifest”而自动获准。
- v0.20.0 **之前**做的备份（旧格式，或新格式里版本低于 20 的）→ **拒绝**，没有恢复任何东西，见 §2.3。

`pre-migration` 种类的包额外**绑定产生它的二进制版本**：拿着它在**不同版本**的二进制上
做「恢复 + 前滚」会被拒绝——前滚只会把当初炸库的那次迁移重放一遍。正确姿势是先换回旧
二进制再 `--no-migrate` 恢复。这里比较的版本就是 `agent-workflow version` 的输出
（release 二进制 = 构建时的 git tag；开发环境 = `0.0.0-dev`；可用环境变量
`AGENT_WORKFLOW_VERSION` 覆盖）——拿不准某个备份配哪个二进制时，对着两边的 `version`
输出与 manifest 里的 `appVersion` 核对。

#### 2.1.2 逃生舱 flag：什么时候用、代价是什么

| flag                     | 适用场景                                                          | 风险                                                                         |
| ------------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `--no-migrate`           | pre-migration 回滚（先换回旧二进制）；或想保持备份原样再观察      | 库停在旧 schema：**当前（新）二进制起不动它**，必须配套旧二进制使用          |
| `--no-safety-backup`     | 磁盘空间不足以再放一份安全备份，且你**确定**当前数据可弃          | 下一次恢复删去原代次目录之后，当前 DB / config / skills 的最后状态再也找不回 |
| `--skip-integrity-check` | 唯一的备份 quick_check 不过、但内容大体可读，两害相权取其轻的抢救 | 把明知损坏的库换入线上；该 flag 会贯通到恢复后的首次开库（那道门同样跳过）   |

### 2.2 热暂存恢复（daemon 运行中）：`--stage` / Settings 上传

daemon 在跑时不能冷换库，改为「**暂存，下次启动时应用**」：

- **CLI**：`agent-workflow restore <tarball> --stage`（daemon 运行中执行是安全的）；
- **API**：`POST /api/restore`（admin-only，multipart 字段 `file` 上传 tar.gz）；
- **UI**：Settings 页「从备份恢复…」按钮（走同一 API），成功后显示
  「已暂存，重启 daemon 生效」；有恢复操作开着、失败或刚完成时，Settings 页显示它的操作 id、阶段与下一步命令。

v0.20.0 之前做的备份同样在门口被拒绝（§2.3）。PostgreSQL 安装只能暂存到**空的**配置库
（例如 daemon 停着时用 CLI 把配置指向一个空库再 `--stage`）；在运行中的 PostgreSQL daemon 上经 HTTP 暂存会被拒绝
（活动库非空）。三条入口都会先做**完整的入口校验**（与启动时真正应用的校验同深度）：包里必须有可用的库、WAL 可合并、
`quick_check` 通过（CLI 可用 `--skip-integrity-check` 越过，该选择会随暂存一起生效）、且不是 downgrade。**坏包在门口就被拒绝**。

校验通过后，暂存成为一份**接受状态的恢复操作**（`restore-operations/<operationId>/`，含备份包的副本），绑定暂存时的数据库代次。
**daemon 不会自动重启**——重启它才会生效：

```bash
agent-workflow stop && agent-workflow start
# 或交给 supervisor（见第 5 节）
```

下次启动在**读取安装状态与准备数据库之前**应用它（两个 provider 同一个位置；流程同冷恢复 4～6 步），恢复回来的
`config.json` 在同一次启动即生效。应用之前代次已被别的操作换过（例如较早的二进制做过迁移），这份暂存按「绑定过期」结束、
不应用，daemon 照常启动。中途崩溃后再启动从断点续上，**已完成的恢复不会再应用一次**。

**查看 / 取消暂存**：

```bash
agent-workflow restore status        # 在途或最近一次恢复操作：id、阶段、新旧代次、失败细节、可否退回、发起它的请求（HTTP 请求 id 或 CLI）
agent-workflow restore cancel        # 取消还没开始应用的暂存（daemon 须已停；运行中用下面的 API）
curl -H "Authorization: Bearer <admin token>" http://127.0.0.1:8720/api/restore/pending
curl -X DELETE -H "Authorization: Bearer <admin token>" http://127.0.0.1:8720/api/restore/pending
```

PostgreSQL 的暂存一旦开始往目标库写，就不能再取消（取消会留下一个下次启动用不了的非空目标），只能续完。
在那之前被拒绝的（例如备份比 v0.20.0 早、目标库不是空的）可以取消。

`restore status` 的 `request:` 行（RFC-723）说明这次恢复是经 HTTP（带请求 id）还是 CLI 接受的；对已开着的同一备份再次暂存不改写它，
显示的仍是第一次接受的请求。请求 id 只记在恢复操作日志里，不出现在 `POST /api/restore` 的回答与 daemon 日志中——它回答“经哪条路、
是哪一次接受”，不用来对请求日志。PostgreSQL 的 daemon 只在目标库为空时接受 HTTP 暂存（非空即拒，与以前相同），所以 PostgreSQL
安装上通常看到的是 `request: cli`。

#### 失败、取证与降级

启动时应用暂存的恢复失败，**每次启动重试一次**；仍失败时：SQLite 在替换之前失败——用原库正常启动，操作带着失败留着
（`restore status` 可见，`restore resume` 重试或 `restore cancel` 放弃）；替换之后失败、或 PostgreSQL 已开始暂存——**拒绝启动**，
stderr 给出操作 id、失败原因与 `restore resume|rollback` 命令。

RFC-715 之前的二进制留下的暂存（`.restore-pending/`、`.restore-pending-postgresql/`）在升级后的第一次启动被接管：
暂存之后代次没变的照常应用；之后做过迁移或恢复的，改名隔离为 `.restore-pending.failed-<时间戳>/`
（内含 `error.txt`）并在启动日志里说明，不应用。隔离目录不会自动清理，取证后手工删除。
暂存在 v0.20.0 之前的安装上的，本版本一点都不碰，只说用原来的版本再启动一次，由它做完
（[发布 / 升级 / 回滚 §2a](./release-upgrade-rollback.md)）。

**降级**：恢复操作开着时换回 RFC-715 之前的二进制，它看不见 `restore-operations/`，会按指针服务——可能是一个还没验证的新代次，
且它写入之后新二进制的验证会失败、只能退回。降级前先把恢复续完或退回。RFC-723 起操作日志记下发起它的请求（`request`），
介于 RFC-715 与 RFC-723 之间的构建读不了这样的日志，见[发布 / 升级 / 回滚 §3e](./release-upgrade-rollback.md)。

### 2.3 v0.20.0 之前做的备份

本版本不恢复它们（RFC-749）。`restore`（包括 `--stage`、`--dry-run`）、`db migration restore-backup`、设置页上传与托管的
restore Job 都拒绝，说清走哪条路，没有恢复任何东西；上传得到 400，代码 `source-version-unsupported`。

恢复它们的是 v0.20.1：在**一个空目录**（以后一直用的家目录，之后不要搬）里恢复、启动一次，再换成本版本。每一种备份的步骤（SQLite、PostgreSQL、v0.19.3、
带工作树的）见[发布 / 升级 / 回滚 §2b](./release-upgrade-rollback.md)，托管部署见
[CrewStation 备份与恢复](./crewstation-deployment.md#备份与恢复)。下面是 v0.20.1 的转换入口，说明它的每个选项：

```bash
agent-workflow db migration restore-backup <artifact> --json
# 备份里没有 runs/。--content-root 指向原来的家目录（里面有 runs/、logs/），skills 仍来自备份。
agent-workflow db migration restore-backup <artifact> --content-root <原来的家目录> --restore-config --json
# 从返回值复制本次 op、approvalDigest，并审阅全部 blocks / restrictions / restoreFiles。
agent-workflow db migration run <op> --approve <approvalDigest> --json
agent-workflow db migration verify <op> --json
agent-workflow db migration status <op> --json
```

两条 `restore-backup` 示例是不同选择，不要在同一个 operation 内改变输入。`--restore-config`
是显式选择；缺省只替换备份技能树，保留当前配置。备份缺 skills 的情况与“应有内容丢失”
分别处理；活跃恢复必需内容缺失会 block，不能补造空正文。目标 `role=restored`，原安装
pointer 是 rollback 的 predecessor，源备份保持不变。空 home 可以建立新目标，成功后才发布 pointer。

需要 PostgreSQL 目标时加 `--target postgresql --target-url-env <变量名>`；旧 PG 源需要离线
升级时加 `--scratch-url-env <变量名>`。支持 SQLite → SQLite、SQLite → PostgreSQL 和
PostgreSQL → PostgreSQL；反向路径不支持。

### 2.4 epoch-2 PostgreSQL / 托管恢复与切换中的恢复

epoch-2 PostgreSQL 备份走同 epoch logical restore：目标先安装 native head，再导入业务行与
摘要绑定的 metadata，保留 archive bytes、历史限制及祖先 lineage。v0.20.0 起的较旧版本做的备份
（例如升级前的备份）同样直接恢复进当前 head：其后的 history 版本只有加表、加列（可空，或默认值是字面量）、加索引、改表的归属时，旧行原样导入、
新增表为空、新增列取默认值（没有默认值的为空）；含其他变更的版本需用备份对应的 binary 恢复后再升级（RFC-401 §10.4）。generation / first-write
由目标恢复协议建立，不能把源的活动 writer 状态当成新安装继续使用。托管动作及两个 Job
见 [CrewStation 备份与恢复](./crewstation-deployment.md#备份与恢复)。

托管恢复 Job 在日志里打印一行结果（RFC-718）：`hosted restore: restored`（本次恢复）或 `hosted restore: already finalized`
（同一恢复已完成，重复的尝试），带操作、代次、备份、`restored=`、续做时的 `resumedFrom=` 与各 owner 归一的计数。
恢复定稿时把跑过的 owner 归一记进 `hosted-restore` 回执；独立校验 Job 要求部署装配的每个 owner 归一都在其中，
缺失时以 `hosted-restore-normalization-missing` 失败（不打印回执、非零退出、原因写进日志），CrewStation 记一次可重试的失败；
满足时回执与此前逐字节相同。

若当前安装还有 open epoch switch，首写前的 restore / provider move 会被拒绝，并提示先
`complete` 或 `rollback`。已首写时，替换 pointer 前先持久化该 switch 的完成与保留记录；
这不会授权回到旧快照。那次切换换到的库已经清空或丢了的，没有什么可以 `complete` 或 `rollback`：恢复照常进行，
把那次切换记成结束，记录里写明库已经不在、没有校验。PostgreSQL 服务器丢了时，先在原来的名字下建一个空库，再恢复，
中间不要启动：启动会在空库里装出一个空的安装，恢复之前又要清空一次。由 v0.20.x 转换过的，正在用的是 `<名字>_epoch2`，
不是 `config.json` 里的那个，`agent-workflow doctor` 会写出它的名字。
v0.20.x 切换了却没有校验过的（RFC-749）：数据库还是它那一版时，恢复被拒绝，先用
v0.20.1 做完；数据库已经升到更新的版本时，恢复照常进行，并把那次切换记成结束，它已经不能 `complete` 或
`rollback` 了。恢复后核对非空 Task / 人工门 / 内容、restrictions 和 generation lineage，
再决定是否恢复执行。旧源、转换目标、备份与操作回执不会因完成自动删除。

---

## 3. 恢复后的状态

### 3.1 非终态任务被挂起（mismatch-protect）

恢复回来的任务行是**备份时刻**的，而磁盘上的 worktree 是**当前**的——两者可能已经不符。
为防止自动恢复循环把一棵**更新的** worktree 静默回滚到**过时的**快照，restore（SQLite 与 PostgreSQL 相同，
由任务执行模块的恢复归一完成）会把仍占着工作树的非终态任务标记为 `auto_recovery_suspended`，并把恢复时刻还在
运行的节点与任务标记为中断（需要手工 resume）：

- 自动 resume / 自动修复对这些任务**不再生效**；
- **手工 resume 是知情选择**：resume 会照常把重跑节点回滚到它的 pre-run 快照
  （包括 `git clean -fd` 清掉未跟踪文件）——动手前先确认 worktree 里没有你要留的东西；
- `agent-workflow doctor` 的 `lifecycle` 行会显示被挂起（quarantined）的任务数；任务详情
  页也会露出恢复审计横幅。

### 3.2 worktree 重建（同机、仅备份含 worktrees 时）

仅当备份带 `--include-worktrees` 捕获过 worktrees 时，restore 会对满足**全部**条件的任务
重建工作树：任务仍在（恢复后的）DB 里、状态非终态、其 `worktreePath` 在磁盘上**缺失**、
且源仓镜像（`repos/` 下）仍在本机。重建方式：从镜像 `git worktree add` 检出任务分支，再把
捕获的工作树内容覆盖上去。

- **已存在的 worktree 绝不覆盖**（现场的活可能比备份新）；
- 重建出来的树定位是**供查看 / 手工抢救**（把没提交的活捡回来）；resume 依旧走正常回滚
  语义，不会因为这棵树是重建的而有任何特殊化；
- 源仓镜像不在（典型：异机恢复）时跳过并记录原因；
- **被打断的重建会重做**（RFC-717）：恢复在操作目录（`restore-operations/<operationId>/work/worktrees/`）里记下它开始与
  完成重建的每棵 worktree；在重建中途被杀或失败、续做时（`restore resume` 或再跑同一条命令），本次恢复留下的半成品被删去、
  清理登记后重新建（此前会被当成“已存在”跳过，覆盖内容缺一截却报验证通过）——在失败与续做之间对这棵半成品做的改动随之删去；已完整重建的不再重做；
- 没有重建的 worktree 连同原因记进恢复结果（`worktreesSkipped`，只在有跳过时出现）：`restore status`、`restore resume` 与
  `restore rollback` 的输出用一行 `worktrees: N not rebuilt: <taskId> (<原因>), …` 列出（超过十棵只列前十）；同机恢复时还在磁盘上的
  worktree 每一棵都在其中（原因 `worktree already present (not overwritten)`）。恢复完成时打印的摘要不列，用 `restore status` 看；
- `restore rollback` 停放本次恢复重建的 worktree（见 2.1 的「退回」）。

---

## 4. 异机恢复与凭据

备份**不含 `secret.key`**（有意为之——备份文件外泄不应连带凭据泄漏）。仓库 URL 凭据
（`cached_repos.url_enc`）、管理员代码平台 connection token 与每个用户的个人 Git push token
都用本机 `secret.key` 加密封存，因此把备份恢复到**另一台机器**后这些凭据**解不开**：

- `agent-workflow doctor` 的 `repo credentials` 项会**响亮报错**（`secret.key` 缺失，或
  N 条凭据解密失败），不会让你在克隆神秘失败时抓瞎；
- **处置二选一**：
  1. 把旧机的 `~/.agent-workflow/secret.key` 一并迁移到新机同路径（权限保持 0600），或
  2. 在新机上对相关仓库重新发起接入，并由管理员重录代码平台公共 token、各用户在
     “我的账号 → 代码提交与推送”重录个人 token。个人密文损坏不会静默回退公共身份。

v0.20.1 转换旧备份时（§2.3），key 选择是：备份输入根自带的原 key 优先；没有时才尝试恢复安装的现有
`secret.key`（托管对应源 key），并验证它能解开源中的 sealed URL。错误 key 会使计划失败，
不会生成或轮换新 key 来掩盖缺失。普通备份不含 key，异机时先恢复原 key，再做 converter
计划；`--content-root` 只补 runs 内容，不是 key 参数。托管 Job 的
`CS_DATABASE_MIGRATION_SOURCE_KEY` 为源 key 的 base64，必须与该备份的源一致。

worktree 重建同样默认**同机**（依赖 `repos/` 镜像与既有快照）；异机恢复后活跃任务的
工作树无法重建，只能靠重新克隆 + 手工处理。

**建议**：把 `secret.key` 当作与备份包同级的资产，异地保管（但不要和备份包放在同一个
存储桶 / 同一份归档里）。

---

## 5. supervisor 建议（systemd 示例）

热暂存恢复「重启后生效」的最后一步可以交给 supervisor 完成。systemd 单元示例：

```ini
[Unit]
Description=agent-workflow daemon
After=network.target

[Service]
ExecStart=/usr/local/bin/agent-workflow start
Restart=on-failure
RestartSec=2
# 交给 daemon 自己的 30s 优雅停机
TimeoutStopSec=45
User=youruser
Environment=AGENT_WORKFLOW_HOME=/home/youruser/.agent-workflow

[Install]
WantedBy=multi-user.target
```

说明：

- **暂存恢复在启动早期应用**（拿锁之后、开库之前），supervisor 只要把进程拉起来，恢复就
  自动完成；`systemctl restart agent-workflow` 即「使暂存生效」。
- **失败自愈不会造成重启死循环**：暂存包应用失败会被隔离进 `.restore-pending.failed-*`，
  下一次启动用原库正常起——同一个坏包不会被反复重试。
- 但**数据库损坏的 fail-closed 是确定性的非 0 退出**：`Restart=on-failure` 下 systemd 会
  重试到 start-limit（默认 10 秒 5 次）后停住并标记 failed。这是预期行为——此时需要人工
  `journalctl -u agent-workflow` 查看指引并执行 restore，而不是让 supervisor 无限重启。
- `agent-workflow stop` / SIGTERM 触发 30 秒优雅停机；`TimeoutStopSec` 给足余量。

**备份异地存放**：`backups/` 在数据同一块盘上——盘挂了备份陪葬。用 cron / systemd timer 把
`~/.agent-workflow/backups/` 定期 rsync / rclone 到异地（对象存储、NAS、另一台机器），并把
`secret.key` 按第 4 节单独保管。恢复时把 tar.gz 拉回本地任意路径即可
（`restore` 接受任意路径的 tarball）。

---

## 6. 已知限制

- **worktree 捕获是整树快照**：包含 `.gitignore` 忽略物（`node_modules/`、构建缓存等），
  大仓 worktree 很容易超过单任务 64 MiB 上限而被跳过（仅落日志）；且**未提交的删除**在
  重建时会被复活——重建 = 分支检出（被删文件回来）+ 捕获内容覆盖（覆盖不了「不存在」）。
- **manual / pre-restore / pre-migration 备份按家族各保留最新 `backupProtectedKeepCount` 份**（默认 10，
  `0` = 永不自动删除）；`backupMaxTotalBytes` 不管它们。验证失败的包不被自动删除，需要手工清理。
- **恢复拒绝损坏的归档**（gzip 校验失败，或字节与回执不符，`restore-artifact-damaged`）：CLI 可用
  `--skip-integrity-check` 越过（同时跳过备份库的 `quick_check` 与“有技能行、无技能目录”的检查，不安全）；Settings
  上传的暂存恢复不提供越过。
- **技能里的符号链接原样保留**（RFC-717）：备份、原样拷贝（迁移前 / 恢复前）、恢复前的配置与技能拷贝、恢复的暂存与换入，
  都按链接原样复制——相对链接保持相对，恢复到另一个家目录后仍指向技能自己的文件（此前被改写成指向源家目录的绝对路径）。
  此前写出的归档里已经是绝对路径的链接不会被改回。技能库自身的版本快照（`versions/v<n>/`）里没有链接：技能库拒绝含符号链接的技能树（`skill-identity-tree-invalid`）。
- **并发备份允许**（CLI 与 daemon 的定时 / 手动备份可同时跑）：各自有独立的 id 与暂存，发布不覆盖；
  同一毫秒撞名时后发布的加 `-<n>` 序号。
- **定时备份不含 worktrees**：`--include-worktrees` 只在手动 CLI 备份上可用；Settings
  「导出备份」与定时备份都不带。
- **restore / pre-migration 的 recovery_event 暂无独立 UI 告警面**：实例级恢复审计目前
  只落数据库（任务详情页的恢复横幅只覆盖任务级事件）；恢复后的体检以
  `agent-workflow doctor` 为准。
- **热暂存的查看 / 取消**：Settings 备份卡片会显示已暂存恢复的状态条（时间 /
  大小 / 取消按钮）与最近一次失败残留；等价的 API 为
  `GET` / `DELETE /api/restore/pending`（admin）。

---

## 7. 日常体检速查

```bash
agent-workflow doctor
```

与灾难恢复相关的检查项：

| 项                  | 语义                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| `database provider` | pointer 所选的数据库；SQLite 库只读 `quick_check`，损坏则 doctor 失败并给出 restore 指引               |
| `backups`           | 信息项：已验证 / 无回执 / 损坏的数量、总占用、最新的已验证备份、最近一次失败或被打断的尝试、过期临时项 |
| `repo credentials`  | 封存凭据是否可用本机 `secret.key` 解开；异机恢复 / 丢 key 会在这里响亮报错                             |
| `lifecycle`         | 信息项：interrupted / awaiting-\* / 被挂起（quarantined）任务数与未关告警数                            |

建议在每次恢复完成后、以及例行巡检时各跑一次。
