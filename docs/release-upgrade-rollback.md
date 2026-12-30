# 发布 / 升级 / 回滚 runbook

> RFC-310 T111① 收口（2026-08-24）。此前仓内只有 `design/RFC-310-*/design.md` 的一段
> **cutover** runbook（数据迁移步骤），没有面向运维的发布回滚文档。
>
> **本文只写仓内真实存在的机制**，每条命令都能在 `packages/backend/src/cli/` 找到实现。
> 读到与源码不符的地方，以源码为准并回来改这份文档——一份过期的 runbook 比没有更危险。

本篇以**单二进制自托管 daemon** 为主。**本版本支持从 v0.20.0 起的安装直接升级**：停掉旧 daemon，留好备份，
换二进制后启动。更早的安装与备份先经过 v0.20.1，步骤见 [§2a](#2a-从-v0200-之前的版本升级先经过-v0201) 与
[§2b](#2b-v0200-之前做的备份)。CrewStation 的迁移 Job、平台切换与独立校验见
[托管部署运行手册](./crewstation-deployment.md#epoch-2-发布的数据库切换)。

---

## 0. 先记住三件事

1. **数据在 `AGENT_WORKFLOW_HOME`（默认 `~/.agent-workflow`）**。epoch 2 的 SQLite 库由
   `database-generation.json` 的 v2 pointer 选择，通常是 `databases/<generationId>/db.sqlite`；
   不要把根目录遗留的 `db.sqlite` 当作当前业务库。PostgreSQL pointer 记录目标 profile。
2. **从 v0.20.0 起的安装，换二进制后直接启动**，结构升级由原生 schema history 执行。更早的安装本版本不升级
   （RFC-749）：它拒绝启动、说清下一步，数据库与内容一个字节都不动。先用 v0.20.1 启动一次（§2a）：把旧格式
   （epoch 1）转换成新格式的是它，默认自动执行备份、转换与校验，**不因旧数据而拒绝**（RFC-626），
   转换不了的数据按固定规则处置并逐条列入报告（§2d）。
3. **转换的回退窗口截止于目标首次业务写入**；主动 `complete` 开始保留源库时也会关闭窗口。要撤回转换，
   在装本版本之前用 v0.20.1 做。之后走前滚修复或目标备份恢复。旧二进制不接受 epoch-2 文件或 v2 pointer；
   仅换回旧 binary 不会把目标库变回 epoch 1。切换源、备份、回执与历史证据不会因 `complete` 自动删除。

---

## 1. 发布（维护者）

推一个 `v*` tag 即触发 `.github/workflows/release.yml`：

1. `create-release` 仅在不存在时建 draft；重跑已公开版本不会把它改回草稿。
2. `build` 为 macOS arm64 / Linux x86_64 / Linux arm64 / Windows x86_64 构建，先上传为本次
   workflow artifact。此时不修改任何 release 资产。
3. `upgrade-gate` 使用这些候选产物和 registry 的 `gate` 集合，一共三个版本（RFC-749）：底线 v0.20.0、最近登记的那一个，
   外加旧格式的最后一个 v0.19.2。前两个要升得上来、内容相同：Linux 运行全部 SQLite、PG 与
   逐级链变体，macOS / Windows 运行 SQLite 两种变体；SQLite 用例在候选升级之后还走一遍降级回滚：
   源版本的旧二进制 `restore <候选写下的迁移前拷贝> --yes --no-migrate`、启动，API 投影须与升级之前相同（RFC-716）。
   ［只有候选写了这份拷贝的用例才走；旧版本的库结构已经与候选相同时没有这份拷贝，记 `downgrade-restore-not-applicable`。］
   v0.19.2 在三个系统上各走两例：候选必须拒绝它、数据库与内容没有改动；经过 v0.20.1 之后候选升得上来。先执行 `registry.ts --check`，并从 GitHub
   **所有分页的已公开 release**（含 prerelease）里按语义版本顺序选择低于本 tag 的最高版本，检查登记与种子覆盖。
4. `macos-e2e-evidence` 不等任何作业，在 `build` 之前就开始（`build` 要先等 `create-release`），查 tag 指向的提交有没有 macOS 端到端通过的证据（RFC-742），几分钟内有结果。
   没有证据（退出码 1）或查不了（退出码 2）都不通过。两种的处置不同，见下面“macOS 端到端的证据”。
5. `publish` 依赖全部 build、upgrade-gate 与 macos-e2e-evidence 成功，才以 `--clobber` 上传四个正式资产并取消草稿。
   任一门失败，新 release 保持 draft；已公开版本重跑失败时其旧资产保持原样。

**三格都用真的旧二进制验 SQLite 直接换回（RFC-745）。** 来源不低于 v0.20.0 的 `sqlite` 用例多一步，在 `doctor` 之后、恢复迁移前拷贝之前：候选再建一个代理后停下，
**不恢复拷贝**，源版本的旧二进制打开同一个目录（先核对它就是登记的那个发布版），读得到候选跑完的任务与那个代理、API 投影里不少东西、能跑完一个新任务；
再换回候选，旧二进制跑的任务还在。每处核对都在汇总的 `assertions` 里留名（`direct-open*`），少一个这个用例就不通过。
门里这样的来源有两个：底线 v0.20.0 与最近登记的那一个，记 `direct-open:<旧版本>-><新版本>`；来源与候选的库结构相同时记 `direct-open:same-schema`，表示这一例没有验到结构升级。
这一步失败时报错以 `direct open:` 开头，同一个用例的恢复拷贝一步不再执行，修好重跑才有结果。夜跑走同一段代码：Linux 覆盖 v0.20.0 起的每个登记版本，
macOS／Windows 与门相同，是那两个。部署方怎样直接换回、有哪些限制，见[灾难恢复手册 §1.3](./disaster-recovery.md#13-pre-migration-自动备份)。

**Linux 一格还用真的旧二进制验 PostgreSQL 直接换回（RFC-744）。** 来源不低于 v0.20.0 的 `postgresql` 用例多几步：先让候选的升级停在中间某一版，
源版本的旧二进制打开这个库，API 投影须与升级之前相同，并跑完一个任务；候选接着升完，那个任务还在；候选跑完 `doctor` 之后停下，旧二进制再打开升完的库，
读得到候选跑完的任务、API 投影里不少东西、能跑完一个新任务；最后换回候选，旧二进制跑的任务还在。门里这样的来源有两个：底线 v0.20.0 与最近登记的那一个。
自最近登记的那一个以来没有改过库、或只加过一版时，它没有中间可停，记 `postgresql-halfway:not-applicable`；v0.20.0 之后已经加过不止一版，停在中间的证据每次发版都由它给出。Linux 夜跑还跑两者之间登记过的版本。

**候选含有不是“只增加”的版本时**（加唯一索引、改已有列、改检查约束、加外键、退役表、改安装数据、做数据变换），旧二进制拒绝打开升级过的库，SQLite 上报 `binary-contract-mismatch`，PostgreSQL 上报 `non-expand-successor`：
推送后的 CI 有用例变红（`packages/backend/tests/` 下的 `rfc744-history-with-major.test.ts` 与 `rfc745-direct-open-successors.test.ts`），上面两段变红、发布停在草稿，夜跑也会一直红到改掉为止。
没有例外名单，也不要删掉步骤了事。先在引入它的那份 RFC 的能力影响清单里写明“从哪个版本起不能直接换回”，经用户确认，再把用例、`scripts/release-upgrade/verify.ts` 与手册
（§3f、灾难恢复手册 §1.3）一起改。

**抬高内置数字人类型的版本号**（例如 `graph-development` 从 3 到 4）不改库，上面的用例与门都不会红；但升级过的库直接换回旧程序之后，那一种数字人接不了新任务（灾难恢复手册 §1.3 限制的第 8 条）。
抬版本的那份 RFC 同样先在能力影响清单里写明，再改手册的那一条。

`upgrade-gate` 的三格并行。门的集合还是 8 个版本时的实测：v0.20.0 的 Linux 一格 22～29 分钟（三次实跑 22.0、25.6、28.7），Windows 约 23～27 分钟，
macOS 8～13 分钟；v0.20.1 的一次：Linux 29.2、Windows 24.7、macOS 13.7 分钟。现在只有三个版本，还没有在发版时量过。作业时限 60 分钟。
哪些版本要跑由底线算出来（`scripts/release-upgrade/lib/model.ts`），登记时写进 `releases.json`，不用手改；新版本登记后替换上一个最新版。
那几次都还没有恢复迁移前拷贝的一步。有这一步的底数取自夜跑 51803102893：macOS 跑那 8 个版本用 7.2 分钟；v0.20.1 的 `sqlite` 一个用例 Linux 33 秒、macOS 47 秒、Windows 59 秒。
直接换回的一步（RFC-745）再多一次旧程序启动、一次候选启动和一个任务，在一台 macOS 上量过两次，多约 10 秒与约 22 秒；夜跑 52724475460 里，v0.20.1 的 `sqlite` 比不做这一步的 `sqlite-no-sidecar` 在 Linux 上多 7.0 秒，在 Windows 上多 5.3 秒。发布门还没有带着这一步发过版，下次发布后看一次。
与操作系统无关的两步（策略用例、风格检查）只在 Linux 一格跑。
偶发失败按 `CLAUDE.md` 文首第 4 条的值守规则登记（7 天内第二次出现就要修），发版可以先重跑失败的作业（`gh run rerun <run> --failed`），候选产物仍是本次运行的 artifact，通过后 `publish` 接着执行；
需要改工作流或代码才能过的失败，要把 tag 移到修好的提交上重新推——草稿 release 与已经写进去的说明会原样保留。

**macOS 端到端的证据。** 它由单独的工作流 `e2e-macos` 跑，不在主 CI 里，主 CI 全绿不代替它。推 tag 之前先查要打 tag 的提交：

```bash
git fetch origin main
bun scripts/ci/macos-e2e.ts evidence <提交>   # 退出码 0 有证据，1 没有，2 查不了；只有 0 才推 tag
```

- 通过的可以是这个提交，也可以是包含它的后继；它之前有过一次通过、其后只改了不影响端到端的文件时，沿用那次通过。
- **退出码 2 是没查成，不是没有证据，不要因此去触发 macOS。** GitHub 没有回答的，等它恢复再查一次；输出里写了该先运行哪条命令的，照着办再查。发版那道检查因此失败时，等 GitHub 恢复、这次运行也结束之后 `gh run rerun <发版运行> --failed`。
  这条命令要能读 GitHub：先用环境变量 `GH_TOKEN`，没有就用 `GITHUB_TOKEN`；两个都没有时调用 `gh api`，所以本机要装好 `gh` 并已登录（`gh auth status`）。
  都没有，或 GitHub 没有回答时，它写“查不了：提交 …。不能当作有证据”和“接口不可用：取不到 e2e-macos.yml 第 1 页的运行”。
  提交不在本地、克隆是浅的，也是 2，输出里写着该先运行哪条 `git fetch`。
- 退出码 1 是缺证据。输出说“有运行还没有结束：等它跑完再查一次”就先等；否则手动触发 `gh workflow run e2e-macos.yml --ref main`，等它通过再查一次。
  **上一次通过之后有人推过前端改动，就要先这样触发一次**：只改前端的推送不会自动跑 macOS。发版跨很多次推送，这是常态。
- 提交与 tag 一起推上去时，macOS 还没有跑完，发版的这道检查几分钟内就会不通过。等 `e2e-macos` 通过、发版这次运行也结束之后，
  再 `gh run rerun <发版运行> --failed`。已构建的程序不用重做，tag 也不用移动。

不公开的草稿 release `upgrade-fixture-binaries`（标题 “Upgrade fixture binaries (not a release)”，里面是已撤回的 v0.19.3 的三个二进制）
从 RFC-749 起没有工具再用：v0.19.3 仍在登记簿里，但没有产物，只在迁移测试里按它的建表历史建库。**不要发布它**；删不删由用户决定。

```bash
git fetch origin main && bun scripts/ci/macos-e2e.ts evidence <提交>   # 退出码是 0 才往下做
git tag v1.2.3 <提交> && git push origin v1.2.3
```

⚠️ 自定义中文 release note **要等 workflow 完全跑完再** edit 进去，否则
`generate_release_notes` 会覆盖（`CLAUDE.md` §工作准则）。

v0.20.0 发版时的实测（2026-12-03）：现行工作流只在 release 不存在时由 `create-release` 用 `--generate-notes` 建草稿，其后的 `build`、`upgrade-gate`、`publish`
都不改标题与说明，tag 移到新提交后重新触发也原样保留。那一次的说明是在草稿阶段写入的（`gh release edit <tag> --draft --title … --notes-file …`，
`--draft` 明确保持草稿），所以公开的那一刻、订阅者收到的通知里就是最终内容；工作流结束后复核过，没有被覆盖。无论哪种做法，工作流结束后都要再看一眼说明。

**每次公开后立即登记该发布版**（完整本地 tags、`gh` 读取权限、Bun 1.4.3）：

```bash
bun scripts/release-upgrade/registry.ts --write
bun scripts/release-upgrade/registry.ts --check
# 按真实二进制录制数据，补齐种子与独立映射预言后更新覆盖账本。
bun scripts/release-upgrade/seed-ledger.ts check --write-coverage
```

将 `releases.json`、实际发布 SQL 字节、对应种子、mapping-oracle 和覆盖账本一起审阅入库。
新增迁移／epoch-2 history 版本必须同步提交种子文件与映射预言；不能以空库能启动代替数据验收。
覆盖账本必须没有失败／缺表，豁免须为对应 build 的已批准项。登记检查、种子准备、L1 转换、
L2 二进制验收各自保留证据，不能互相代签。

`release-upgrade-nightly.yml` 默认构建固定到同一 main SHA 的候选。Linux 跑 registry 的
`nightlyShards`：底线以上的每一个版本，外加 v0.19.2。v0.19.2 比门里多走三例：PostgreSQL 上的拒绝、
PostgreSQL 上经过 v0.20.1，以及它自己的一份 SQLite 备份解到空目录之后经过 v0.20.1（§2b）。
macOS／Windows 使用 gate 集合。手动输入 `candidate_ref`，或已有候选的
`candidate_artifact_run_id` 与 artifact prefix（二选一）；产物名为 `<prefix>-<runner>`，
其中 runner 为 `ubuntu-latest`、`macos-latest`、`windows-latest`。每片上传机器可读 summary。
手动选的候选与验证程序的检出（总是 `main`）不是同一个提交时，不知道候选带到哪一版，PostgreSQL 停在中间的一步不做，
记 `postgresql-halfway:not-applicable:candidate-source-differs`；升完再换回旧二进制的几步照做（RFC-744）。

门与夜间只用已公开的旧二进制（`--no-tag-build`）。在本机手工核对没有产物的版本时，才按 tag 的源码构建
（摘要记为 `tag-build`，证据等级 4），用法见 `scripts/release-upgrade/README.md`。

手动勾选 `negative_control` 证明这些用例真的会失败：把 v0.19.2 当作受支持的来源，跑普通的升级用例，它必须以拒绝的那句话失败
（`This installation has the database format of a version before v0.20.0 …`）。只有造数成功、候选实际启动且非零退出、
输出里有这句话才算反证成功；下载失败、超时、被杀或错误发生在旧版阶段都失败。

运行记录应区分 `passed`、`expected-failure`、`skipped`、`failed`。

---

## 2. 升级（部署方）

**本版本支持从 v0.20.0 起的安装直接升级。更早的安装先升到 v0.20.1：装上它启动一次，再换成本版本。**

| 现在的安装 | 怎么升 |
| --- | --- |
| v0.20.0 起的发布版 | 停掉旧 daemon，留好备份，换二进制，用原来的 `AGENT_WORKFLOW_HOME` 与连接环境变量启动（下面的命令；细节见 §2g） |
| v0.1.0～v0.19.3，以及 2026-11-29 以前从 main 构建的 | 先经过 v0.20.1，见 §2a |
| 托管部署 | 见[托管部署运行手册](./crewstation-deployment.md#epoch-2-发布的数据库切换)；更早的同样先经过由 v0.20.1 构建的版本 |

```bash
agent-workflow stop
# 留好备份，换二进制
agent-workflow start
agent-workflow doctor
```

不确定现在是哪一种，直接启动本版本也没有关系：不支持的安装它拒绝启动、说清下一步，数据库与内容一个字节都不动。
`migrate`、`db migration auto`、`doctor`、`user`、`auth`、`package`、`backup`、`db compact` 等会用到数据库的命令同样如此，说同一句话，退出码不为 0。

### 2a. 从 v0.20.0 之前的版本升级：先经过 v0.20.1

本版本遇到更早的安装会说 `This installation has the database format of a version before v0.20.0 …`。照下面做：

1. **停掉旧 daemon，留一份完整的备份**：把整个家目录拷一份；数据库在 PostgreSQL 上的，再用 `pg_dump` 存一份库。
   不要只靠旧版本自己的 `backup`：在 v0.18.18～v0.19.2 上，建过普通用户的安装做不了备份，也不能一键迁移到 PostgreSQL（那几个版本读不了自己给普通用户写下的一条权限）。
2. **装 v0.20.1，用原来的家目录与环境变量运行 `agent-workflow start`，等它开始服务。** 备份、转换与校验都由它自动做，要留多少时间、内存与磁盘见 §2d。
   它没有开始服务的话，照它打印的做，再启动一次。关掉了自动升级的安装（`config.json` 里 `"autoEpochMigration": false`），它先要人出计划（§2f）；去掉这一项，它就自动做完。
3. 看一眼数据都在，停掉 v0.20.1。
4. **换成本版本，运行 `agent-workflow start`。**

几种特别的情形：

- **本版本说 `Another version began to upgrade this installation and did not finish`**：v0.20.x 的转换没有做完，本版本不能接着做。启动 v0.20.1，它会做完，或说还需要什么；之后再换成本版本。
- **本版本先说 `A restore is still waiting here`**：更早的版本收下了一份恢复，还没有做。用原来的版本再启动一次，它会做完。直接启动 v0.20.1 的话，它升级旧数据，把那份恢复移到一边不做。
- **想撤回转换**：在装本版本之前，用 v0.20.1 撤回（§3b）。本版本启动过之后不能再撤回；v0.20.1 已经校验过的转换（自动做完的都是），`db migration status`、`trace`、`verify`、`receipt`、`complete` 照常回答。装了本版本、还没有启动过时，只有不带编号的 `db migration status` 与 `db migration receipt` 答得出来。
- **用 `db migration run` 手工转换的**（§2f）：装本版本之前，用 v0.20.1 做完 `db migration verify <op>` 与 `db migration complete <op>`。没有校验就换成本版本的，它说上面那句 `Another version began to upgrade …`，回 v0.20.1 做完就好。
  关着自动升级的（`"autoEpochMigration": false`）它不拦，直接启动，把库升到自己的版本。从那以后，那次转换再也不能校验或完成，也不用再做什么：安装照常使用，`db migration status <op>` 会说明这一点。
- **v0.20.1 停在 `rfc349-target-fingerprint-mismatch`**（只在 PostgreSQL 上）：它把库名、服务器地址、端口与服务器版本，跟这个安装当初搬到 PostgreSQL 时记下的比，有一样不同就拒绝，没有改动任何东西。
  所以换过地址或端口、升过 PostgreSQL（只升小版本也算）的安装，自动升级都会停在这里。做法：照 §2b 的六步，先处理没有结束的旧任务，再用旧版本做一份备份，恢复它。
  建过普通用户的 v0.18.18～v0.19.2 做不了这份备份（见第 1 步）：把库放回原来的地址与服务器版本，再启动 v0.20.1。
  换过地址的，两种做法 2026-12-30 都走过；升过 PostgreSQL 的没有走过。

### 2b. v0.20.0 之前做的备份

本版本只恢复 v0.20.0 起做的备份。更早的，`restore`（包括 `--stage`）、`db migration restore-backup` 与设置页上传都拒绝，说清走哪条路，没有恢复任何东西。
做法都是用 v0.20.1 在**一个空目录**里恢复、启动一次，再换成本版本。
这个空目录就是以后一直用的家目录，一开始就建在服务要用的位置。之后不要搬它，也不要删里面的 `database-migrations/`：从旧版本带来的技能按绝对路径找自己的文件，搬走以后就找不到了，搬回原处才好。
备份里没有 `secret.key` 与 `runs/`，要从原来的目录拷来：没有前者，仓库地址读不出来；没有后者，运行内容算作丢失。（v0.5.0 之前的安装还没有 `secret.key`，不用拷。）

| 备份是谁做的 | 做法 |
| --- | --- |
| v0.19.2 及更早，SQLite；v0.20.x 转换时自动留的那份拷贝（`database-migrations/<op>/backup/…/payload`）也算 | 里面就是一个家目录：解（拷）到空目录，拷来 `secret.key` 与 `runs/`，在那里启动一次 v0.20.1 |
| v0.18.18～v0.19.2，PostgreSQL | v0.20.1 的转换器与两个空库，见下面的六步 |
| v0.19.3，以及 2026-11-29 以前从 main 构建的 | 在空目录里用 v0.20.1 `restore <备份> --yes`（PostgreSQL 的，先在那里的 `config.json` 里指向一个空库），拷来 `secret.key` 与 `runs/`，再启动一次 v0.20.1 |

SQLite 的那一种，写成命令是：

```bash
mkdir <空目录> && tar -xzf <备份> -C <空目录>
cp <原来的目录>/secret.key <空目录>/
cp -R <原来的目录>/runs <空目录>/
export AGENT_WORKFLOW_HOME=<空目录>
agent-workflow start   # v0.20.1：开始服务之后停掉
agent-workflow start   # 本版本
```

原来的 `runs/` 已经没有了也走得通：正在等评审的任务由升级结束（§2d），别的照旧。

**PostgreSQL 旧备份的六步。** 自动升级会自己结束接不下去的旧任务（§2d），这条路不会：备份里有一个，第 2 步就拒绝。所以做备份之前，先在旧版本的库上查一遍（只读，旧服务运行中也可以查）：

```sh
psql "<旧库的连接串>" -c "
  SELECT t.id, t.status, t.name FROM agent_workflow.tasks t
  WHERE t.status NOT IN ('done', 'failed', 'canceled')
    AND EXISTS (SELECT 1 FROM agent_workflow.node_runs r
                WHERE r.task_id = t.id AND r.envelope_nonce IS NULL);"
```

查出来的，在旧版本的界面里做完、取消或删除（已经中断的取消不了，只能继续跑完，或删除），然后才用旧版本做备份。没有查出来的不用动：在等评审、等回答的，恢复之后照样在等。

再建两个空库，用两个环境变量指向它们：`AW_TARGET` 放升级之后的数据，`AW_SCRATCH` 在转换时放旧格式的数据（变量名可以自己取）。
把 `AGENT_WORKFLOW_HOME` 指向空目录，下面全部用 v0.20.1：

1. `agent-workflow db migration restore-backup <备份> --target postgresql --target-url-env AW_TARGET --scratch-url-env AW_SCRATCH --restore-config --content-root <原来的目录> --json`。
   备份里没有 `runs/`，转换到 `--content-root` 那里去读，不改那里的东西；有任务在等评审的，少了它不行。
   记下输出里的 `operationId` 与 `plan.approvalDigest`，看一遍计划里的 `blocks` 与 `restrictions`。`blocks` 不是空的，第 2 步会拒绝（`v3-plan-blocked`），怎么办见下面。
2. `agent-workflow db migration run <operationId> --approve <approvalDigest> --json`
3. `agent-workflow db migration verify <operationId> --json`
4. `agent-workflow db migration complete <operationId> --json`。不做这一步，`start` 会停在 `Continue the manual operation: …`。
5. 从原来的目录拷来 `secret.key` 与 `runs/`。
6. `agent-workflow start`，开始服务之后停掉，再换成本版本启动。

- **`AW_TARGET` 以后每次启动都要设着**，换成本版本之后也一样：程序按 `database-generation.json` 找库，那里记的是这个变量名。恢复出来的 `config.json` 里仍是旧安装用的名字，不用改。
- 第二个库里是旧格式的数据，程序不会删它；验收之后可以自己删，删了之后 `db migration trace … --replay` 查不了这次转换。
- **`blocks` 不是空的**，看它的代码：`v2-content-required-missing` 是没有读到还要用的内容，多半漏了 `--content-root`；写着 `Task … is still …` 的是上面说的旧任务，回旧版本处理掉，重新做一份备份。
  再来一次之前，用 `agent-workflow db migration discard <operationId> --confirm` 丢掉这一次，把 `AW_SCRATCH` 换成一个新的空库（用过的会报 `postgresql-scratch-not-empty`），从第 1 步开始。
- **没有人走通过的**：备份里有这样的旧任务，或者有任务在等评审而原来的 `runs/` 已经没有了，并且旧安装也不在了、重新做不了备份。所以要靠一份 PostgreSQL 旧备份的，趁旧安装还在，先照这六步恢复一遍。
- 这六步 2026-12-28 与 12-30 用真的 v0.19.2 的备份与 v0.20.1 走过（macOS，PostgreSQL 17.12），旧密码登录得了，内容与原来一样，再换成本版本也一样。别的走法都不通：v0.19.2 自己不肯把这份备份恢复到空目录；
  绕过去之后，v0.20.1 又不认恢复出来的库（`rfc349-target-fingerprint-mismatch` 或 `PostgreSQL target generation marker is missing`）。

**带着工作树的备份**（SQLite，做的时候加了 `--include-worktrees`）：只有做它的那个版本能把工作树恢复出来。还需要它们的，先用那个版本恢复到一个空目录，再照 §2a 升级。

### 2c. 安装丢了 `database-generation.json`

单机安装用哪个库，只写在家目录的 `database-generation.json` 里。换机器时只拷了一部分文件，就会丢掉它。这时每个命令都说下面的一句，没有改动任何东西：

- PostgreSQL：`This installation uses PostgreSQL, but …/database-generation.json, which names its database, is missing.`
- SQLite：`This installation uses SQLite, but …/database-generation.json, which names its database file, is missing.`

数据还在，只是没有东西写明它在哪里：

- PostgreSQL：由 v0.20.x 转换过的，正在用的是 `<名字>_epoch2`，`config.json` 里写的仍是旧的那个库。
- SQLite：在家目录的 `databases/<编号>/db.sqlite`。由 v0.20.x 转换过的，根目录里还有一个 `db.sqlite`，那是转换之前的旧库，之后写的内容不在里面，不要拿它再转换一次。

做法：

- 从原来的目录把 `database-generation.json` 与 `database-migrations/` 一起拷过来，再启动。家目录也要在原来的路径上，原因见 §2b。
- 找不到的话，就在这个目录里恢复一份备份：`agent-workflow restore <备份> --yes`，再启动（旧格式的备份见 §2b）。
  - PostgreSQL：先把 `config.json` 指向一个**空库**。**不要清空原来的库**：它可能就是正在用的那个。
  - SQLite：不用改配置。原来的库文件留在原处，恢复出来的在 `databases/` 下另一个目录里。

### 2d. v0.20.1 的自动升级

从这里到 §2f 说的是 v0.20.0 与 v0.20.1 怎样把旧格式（epoch 1）转换成新格式；本版本自己不再转换。文中的“新版本”“候选”指的是它们。

```bash
agent-workflow start
# 服务启动后检查实际数据库、数据与人工门，再登记保留期。
agent-workflow doctor
agent-workflow db migration status <op> --json
agent-workflow db migration complete <op> --json
```

`start` 自动运行备份、转换和校验，通过后才启动 HTTP 服务；无须先运行迁移命令。
`migrate` 也调用同一自动编排。大库请安排维护窗口，转换期间没有 HTTP 监听，日志持续报告进度。
中断后再 `start` 会续做同一自动会话；若父进程消失而子进程尚在迁移，新启动会等待它完成。

升级期间日志里能看到三种行（标准错误与 daemon 日志里都有）：

- 开始时一行 `[db migration] automatic database upgrade started: …`；
- 进度行 `[db migration] <阶段>: <细节> [<已处理>/<总数> <单位>] (<秒>s elapsed)`：阶段边界立即打印，
  循环内同一阶段至多每 3 秒一行。阶段依次是 `freeze`（冻结并快照源库）、`offline-upgrade`（把快照补到
  旧结构的最后一个版本）、`content-capture`（清点运行文件）、`backup`、`conversion` 与 `load`（逐表转换并写入新库，
  两者交替出现）、`validation`、`activation`。**每个阶段只走一遍**（RFC-626；此前计划与执行各走一遍，前四个阶段会出现两轮）；`freeze` 在 `offline-upgrade` 前后各打印一行，是同一遍的开始与结束；
- 存活行 `[db migration] still working (last reported: …): no new output for …, … since the upgrade started`：
  快照拷贝、完整性检查都是单条语句，执行期间无法从内部报告。`start` 进程在升级子进程连续 15 秒没有输出时打印这一行，
  之后每 30 秒一行，直到有新的进度。看到它说明升级还在进行，不是卡死。

直接运行 `agent-workflow migrate` 或 `db migration auto` 时只有前两种行：它们在同一个进程里执行转换，
单条语句执行期间打印不了东西。

#### 升级不因数据而拒绝；它自己做了哪些处置，都在报告里（RFC-626）

自动升级遇到转换不了的旧数据不再停下来等人处理，而是按固定规则处置、继续完成，并把每一条处置列出来：

| 旧数据的情形 | 升级的处置 | 报告里的行 |
| --- | --- | --- |
| **仍未结束的任务**（中断、等待评审、等待人工、运行中、排队），名下有早期版本留下的、新版本无法接着执行的记录（2026 年 7 月中旬之前创建的任务普遍如此） | 结束这个任务：状态改为已取消，原因写明是升级结束的（界面上显示「升级时结束」）；它正在等评审、等人工的节点与未答的澄清一并收尾，相关告警标为已解决。子任务随父任务一起结束 | `task ended by the upgrade: <任务 id> "<任务名>", was <原状态> (<原因代码>)` |
| 已结束的任务有同样的旧记录 | 不受影响，旧运行按只读历史保留 | — |
| 行里登记的内容文件在磁盘上不存在（家目录没有随库一起搬过来、文件被清理过） | 登记为缺失，行保留；之后打开这份内容时界面提示不存在 | `content recorded as missing: <表>(<键>) <列> -> <路径> (<状态>), task <任务 id>`（不属于任务的内容不带任务） |
| 技能目录不在磁盘上 | 技能行保留并标为隔离；把目录放回原处后重启，启动时的复核会让它恢复可用 | `row kept with a marker: skills(<id>): …` |
| 个别行本身不合法（类型不对、必填为空、指向不存在的行且该引用不可省略） | 把这一行原样封存进新库的归档，不进入业务表 | `row set aside: <表>(<键>): <代码>`（转换时封存）或 `reference <处置>: <表>(<键>) <外键> -> <被引用表>`（收尾时处置悬空引用：清空、改指，或把引用方移进归档） |
| 可以保留但带着疑点的行（例如缓存仓库的地址读不出来、引用了已删除对象的名字） | 行保留并打标记；地址读不出来的缓存仓库在新版本里显示地址不可用、不能刷新 | `row kept with a marker: <表>(<键>): <代码>` |
| 旧版本已退役功能留下的行（人工流程里需要逐项确认的那几类） | 自动确认并按确认后的方式转换 | `acknowledged for the upgrade: <代码> x <条数>` |

升级结束时打印一行汇总，之后逐条列出：被结束的任务全部列出，其余每类最多 50 条（转换时封存的行与收尾时处置的引用各算一类）；
没列全时最后一行会指出全部条目所在的迁移记录表：

```text
Decisions made by the upgrade: 37 unfinished task(s) ended; 5 content reference(s) recorded as missing; 0 row(s) set aside by the conversion; 0 dangling reference(s) resolved while finalizing (cleared, re-pointed, or with the referring row moved to the archive); 0 retired item(s) acknowledged; 0 row(s) kept with a marker.
```

完成回执的 `resolutions` 里有同样的清单（每类最多 1000 条）；`agent-workflow db migration status <op> --json` 的 `resolutions` 给出各类合计与按代码的计数。

**不想让升级替你结束任务**：升级前在旧版本的界面里把仍未结束的任务做完或取消（已经中断的取消不了，只能继续跑完，或删除），再停服务、换二进制。哪些任务会被结束，
可以在旧版本的库上先查（只读，旧服务运行中也可以查；PostgreSQL 上的写法见 §2b）：

```sh
sqlite3 "file:$HOME/.agent-workflow/db.sqlite?mode=ro" "
  SELECT t.id, t.status, t.name FROM tasks t
  WHERE t.status NOT IN ('done', 'failed', 'canceled')
    AND EXISTS (SELECT 1 FROM node_runs r WHERE r.task_id = t.id AND r.envelope_nonce IS NULL);"
```

在一份真实的 v0.19.2 库上，这条查询列出的 37 个任务正是升级结束的那 37 个；其余未结束的任务升级后状态不变。

#### 只有环境问题会让升级拒绝开始，而且在动任何东西之前

下面几类与数据量无关的问题，在登记这次升级**之前**检查，几秒内给出结果（`start` 非零退出，`db migration auto` 退出码 3）。
此时旧库没有被改动，家目录里没有新增的会话记录、操作目录或分配文件，PostgreSQL 服务器上也没有新建的库；照提示修正后再 `start` 即可：

- **磁盘空间不足**：按库里的**有效数据量**估算（不是文件大小），提示所需与可用的字节数、还差多少、在哪个目录。
  磁盘已经完全写满、连旧库都打不开时，同样按空间不足报告并给出可用字节数；
- **SQLite 旧库的结构不是任何已发布版本写出的样子**（多出或缺少表、列等对象）：列出具体对象；用旧版本恢复或移除它们；
- **`config.json` 读不出来**（不是合法的 UTF-8 / JSON、顶层不是对象、路径项不是文本）：指出文件路径与解析器的原话；
- **PostgreSQL 角色不能建库，也没有提供空库**：见 §2e。

这些检查只在一次升级即将开始时做；已经升级完的安装、续做中的会话不再重复检查（配置文件仍须能加载）。

**PostgreSQL 旧库的结构是例外**：比较结构需要一个 scratch 库，而前置检查不建库，所以 PostgreSQL 上多出或缺少对象的情形
要到冻结旧库时才报告——此时会话已经登记、目标库与 scratch 库已经建好，退出码 1，文案同样列出具体对象。
用旧版本恢复结构后再 `start`，会话带着已有的库继续，不需要清理。

转换完成后的自检若不通过，升级会撤回到旧库并停下，不会自动再试；修正后执行重试命令，见 §3a。

#### 耗时与资源参考（2026-11-27 实测，v0.19.2 → 当前 main）

| 源库 | 有效数据 | 行数 | 运行文件 | 全程 | 最大常驻内存 | 新增磁盘占用：峰值 / 完成后留存 |
| --- | --- | --- | --- | --- | --- | --- |
| v0.19.2 新装的空库（SQLite） | 4.6 MB | — | 0 | 8 秒 | — | — / 60 MB |
| 一份用了五个月的真实实例（SQLite） | 1.07 GB（文件 23 GB，其余是空闲页） | 60.9 万 | 82.8 万 | **4 分 40 秒** | **3.8 GB** | 7.4 GB / 4.3 GB |
| 同一份数据，37 个未结束的旧任务原样保留（SQLite） | 同上 | 同上 | 同上 | 5 分 23 秒 | 3.6 GB | 与上一行相同 |
| 同一份数据（PostgreSQL，带全部运行文件） | 同上 | 同上 | 同上 | **11 分钟** | 3.6 GB | 5.4 GB / 约 2.7 GB |

测试机是 10 核 macOS，测量时机器上另有负载（1 分钟平均负载 11～20）。改进之前（RFC-626 之前）同一份数据：SQLite 70 分 50 秒、
峰值内存 10.7 GB、磁盘峰值约 16 GB；PostgreSQL 76 分钟、7.4 GB。

2026-12-02 用 main `837024735` 构建的二进制（v0.20.0 发版前的候选，比上表多了运行统计的六张新表）在同一份数据上复测，负载 8～15：
SQLite 4 分 04 秒、最大常驻内存 3.6 GB；37 个旧任务原样保留 4 分 09 秒、4.0 GB；PostgreSQL 9 分 04 秒、4.3 GB。磁盘：SQLite 峰值 7.2 GB、
留存 4.2 GB，PostgreSQL 峰值 5.6 GB、留存 2.5 GB。升级做出的处置与上表各行相同。SQLite 两次的结果与 11-27 的结果逐表逐行一致（只差升级时刻写入的时间与升级自己的记账表）；
PostgreSQL 的结果与同日 SQLite 的结果各表行数一致（源里本就不同的两张表除外），库的大小与 11-28 那次相同。
六张新表升级后是空的，服务启动后在后台回填历史统计，期间页面显示“历史统计建立中 x%”，其余功能照常可用。

第二行的 4 分 40 秒按阶段拆开：冻结旧库并把快照补到旧结构的最后一个版本 45 秒、清点运行文件 35 秒、备份 4 秒（冻结的快照本身就是备份）、
转换与写入新库 3 分钟、收尾与校验 10 秒、激活几秒。PostgreSQL 多出的时间主要在把旧库拷进 scratch 库并补齐结构（约 3 分钟）
与写入新库的 PostgreSQL 库。每个阶段只做一次。

据此估算维护窗口：耗时大致随有效数据量和 `runs/` 下的文件数线性增长，每 1 GB 有效数据加 80 万个运行文件，SQLite 约 5 分钟、
PostgreSQL 约 11 分钟；内存按 5 GB 预留（两轮实测的最大常驻内存在 3.6～4.3 GB 之间）；磁盘以升级开始前的检查为准——它按有效数据量估算（参考实例给出 8.9 GB，实际峰值 7.4 GB），
不够时在动任何东西之前就拒绝。有效数据量用
`sqlite3 db.sqlite "select (page_count - freelist_count) * page_size from pragma_page_count, pragma_freelist_count, pragma_page_size"`
查，不要看文件大小。升级结束后回执 `receipt.json` 的 `phaseTimings` 记有这一次各阶段的实际耗时。

自动模式接受并记录 `restrictions`，每项以 WARN 输出；受限制的历史仍可查看，但相关重试／恢复
可能不可用。人工流程里的 `blocks` 与可确认项在自动模式下按上表处置，不再需要人工处理；人工模式
（§2f）不变，仍逐项阻塞并等待确认。
完成回执位于 `database-migrations/auto-upgrade/sessions/<operationId>/receipt.json`，记录源
fingerprint、目标、RFC-349 收尾、保留库、限制、升级做出的处置（`resolutions`）、阶段耗时、备份位置
与回退方法。`status` 显示 `mode: auto`；自动会话的 `completed` 表示已校验，操作的
`db migration complete` 仍是验收后的独立保留登记步骤。daemon 启动即可产生首次业务写入，自动模式
通常没有可供人操作的首写前窗口。

### 2e. PostgreSQL 派生数据库、权限与历史桥接（v0.20.1）

同 provider 自动升级默认保留原连接环境变量，在同一 PG 服务器创建 `<源库名>_epoch2` 和
`<源库名>_epoch2_scratch`。后续 run／retry 使用带分配序号的新名字，不复用退役目标；长名字
会截断并带摘要。建库复制源库的 UTF8、locale provider 及相应 locale 属性（PG 15–18），
不能用服务器默认 locale 替代。实际名称以回执为准。

`database-generation.json` 里的 `env:<源变量>/<编码库名>` 指向新库；配置文件及原环境变量
不用改。`databaseName` 由 pointer 推导，不是手工配置项。`doctor`、`status`、启动日志和
`/health` 的 `database.databaseName` 显示实际库名；health 不输出 URL／用户名／密码。
外部备份、监控和数据库管理任务若按库名定位，须改为新目标。

AW 角色无建库权限时，`start` 非零退出，打印**两条完整可执行的 `CREATE DATABASE`**，分别用于
目标与 scratch，包含 `OWNER` 和源库 locale。将原样输出交给 DBA，以 superuser 逐条执行
（`CREATE DATABASE` 不能放在事务中）；保持 AW 原受限角色，再次 `start` 即继续。
不要提升 AW 角色来跳过这一步，也不要手工猜测目标库名。已有库须为空，或确属本会话的目标／
scratch；其他非空库会被拒绝。派生库被占时，可腾空／改名后再次 `start`，也可设置
`AGENT_WORKFLOW_EPOCH_TARGET_URL`／`AGENT_WORKFLOW_EPOCH_SCRATCH_URL` 指向新的空库后再次 `start`：
只要被拒的分配尚未完成准备，显式变量即接管（被拒库名仍留在分配账本中、不再复用）；已完成准备的
位置不会被换走。显式变量切换后必须持续提供，新 run／retry 必须换为新的空库。
`db migration status <op> --json` 的 `retainedDatabases` 列出本会话保留库的库名、大小、用途与 run。

源库、scratch、退役目标均保留。scratch 用于 `db migration trace … --replay`，不能在自动
升级后立即删掉；验收和保留期结束后，运维可按回执精确库名手工 `DROP DATABASE`，删除后相关
PG 源的追溯重放不再可用。

旧版一键迁移停在 `accepting-writes` 时会自动 finalize，包括已经在 PG 上写入但 manifest
尚未刷新的情况。其他未结束阶段拒绝，并要求用旧 binary 的 `db migration status|resume|cancel`
处理。自动 finalize 关闭原 RFC-349 回 SQLite 的窗口。

v0.18.18／v0.18.19 的 PostgreSQL 原始基线与后来的冻结基线不同。候选按**各自发布合同**把
PG 活跃数据及保留归档重建为 SQLite@0223 离线副本，逐表比较行数和逻辑摘要，再走冻结补迁移与
epoch 转换，最终仍写入 PG。原 PG 数据不原地修改；若不满足该 SQLite 合同的约束或摘要不等则
阻塞并报告，不删除或修饰源行。保留 RFC-349 归档以供桥接验真。

### 2f. 人工模式：计划、批准与离线切换（v0.20.1）

需要先审阅每个计划或演练首写前回退时，在 `config.json` 设置 `"autoEpochMigration": false`。
在此模式下 `start` 遇到 epoch-1 安装拒绝并给出指引，下面的人工入口和批准语义保持有效。

先保留当前 binary 的版本、完整构建 SHA / 摘要、原配置与 key，以及可用的切换前备份。
每个实例用 [RFC-395 演练模板](../design/RFC-395-database-target-schema-rebuild/rehearsal-template.md)
记录批准和结果。下面 `<op>`、`<approvalDigest>` 都从本次 CLI 输出复制。

```bash
agent-workflow version
agent-workflow status
# 以下使用 epoch-2 binary；plan 读取源并写操作证据，不切换业务库。
agent-workflow db migration plan --rehearse --json
agent-workflow db migration status <op> --json
agent-workflow db migration receipt <op> plan --json
```

`plan` 返回 `operationId`、`plan.payload`、`plan.digest`、`plan.approvalDigest`、
`jsonPath`、`markdownPath`、`acknowledgeable`、`requiresApproval` 和 `guidance`。
逐项审阅 source fingerprint/watermark、目标合同与 build、备份/内容清单、容量估计、
`blocks`、`restrictions`、`bootUpgradeEffects` 与未完任务。当前 `--rehearse` 记录的是转换 dry-run
耗时，并填入维护时间估计；它不创建并校验一个原生目标库，也不是切换批准。T19 的完整演练须
在独立实例副本实际执行 run / verify / rollback。计划有 block 时按指引处理后重做计划，不能靠
`--approve` 绕过。

需要操作者明确接受的未完旧代码工作，按计划的 item id 确认归档，保留理由和操作者：

```bash
agent-workflow db migration acknowledge <op> --item <item-id> --reason '<reason>' --by '<operator>' --json
# 每个确认项各写一个 --item（可重复）。按用户裁决须逐项确认，不提供全选。
# 命令中断后用相同的 --item / --reason / --by 重跑即可继续；撤销确认同样按原参数重跑。
agent-workflow db migration plan <op> --json
# 需要撤销确认时：
agent-workflow db migration withdraw-acknowledgement <op> --decision <decision-digest> --json
```

`acknowledge` 只解决对应的可确认项，不批准执行。`run --approve` 需要的是**材料批准摘要**
`plan.approvalDigest`，不是完整文档 `plan.digest`。限制、确认或实际转换效果发生实质变化会
要求重新批准；单纯计数或时间变化不应被当成新的材料批准。

在已批准的维护窗口执行：

```bash
agent-workflow db migration run <op> --approve <approvalDigest> --json
agent-workflow db migration status <op> --json
agent-workflow db migration receipt <op> run --json
agent-workflow db migration receipt <op> activation --json
# 只读校验不启动 daemon；先完成首写前的回退演练。
agent-workflow db migration verify <op> --json
```

`run` 负责备份、停止新准入并收敛 writer、冻结、转换、验证、准备并替换 pointer；它不启动
新 daemon。不能另起旧 writer。若在冻结后等待重新批准，继续保持停机。重启同一命令复用原
operation/run/target；源已变化时按 `status.guidance` 处理，`run <op> --new-run` 会保留旧
证据并分配新 run，须审阅新的批准材料。PostgreSQL 新 run 需要独立空目标。

SQLite → PostgreSQL 或 PostgreSQL → PostgreSQL 的计划显式指定目标环境变量名：

```bash
agent-workflow db migration plan --target postgresql --target-url-env AW_EPOCH2_TARGET_URL --json
# 旧 PostgreSQL 源若需离线升级，再提供 --scratch-url-env AW_EPOCH1_SCRATCH_URL。
```

环境变量应已指向专用空目标 / scratch，不能指回源。PostgreSQL → SQLite 不支持。

回退演练和只读验证通过、决定继续上线后，再换用本候选 binary 启动。**启动本身可能触发首写**，
不必等用户创建任务才关闭窗口。按实例验收历史、人工门、执行恢复与队列，然后收尾：

```bash
agent-workflow start
agent-workflow db migration status <op> --json
agent-workflow db migration verify <op> --json
agent-workflow db migration complete <op> --json
agent-workflow db migration receipt <op> switch --json
```

`activated` 只说明已到激活阶段；`verified` 才有校验回执，`completed` 才完成保留登记。
`receipt` 返回 `{path, json}`，其中 `json` 是回执原文；保存外层输出和内层原文。`receipt switch`
在完成前返回 verification receipt，完成后返回 completion receipt。

### 2g. 同一格式内的升级

**同 epoch 后续升级**：`agent-workflow migration-report` 读取当前 pointer 所选库；`agent-workflow migrate` / daemon prepare
在锁内应用原生 history，SQLite 按 `backupOnMigration` 先尝试 pre-migration 备份。它不重放
`db/migrations` 的 epoch-1 链。先停止 daemon，保留备份，再换 binary、检查并启动。
PostgreSQL 没有自动的升级前拷贝，要留备份就在升级之前自己做；两种库升级之后能不能直接换回旧程序，见 §3f。

---

## 3. 回滚

§3a～§3c 说的是 v0.20.x 做的那次转换，重试与撤回用 v0.20.1 做：本版本不再转换，启动过之后也不能再撤回它（§2a）。

### 3a. 自动校验失败与 retry

首次负向验收结果落盘后即形成撤回承诺。daemon 尚未启动，自动流程执行首写前 rollback，保留
失败详情并拒绝启动；即使在记录和撤回之间断电，下次启动也先完成同一撤回，不因第二次探测碰巧
成功而继续。撤回完成后旧源仍可由旧 binary 使用；之后的普通 `start` 不会无限重试转换。

修复输出中明确指出的原因，检查备份与源仍可用，再显式重新开始：

```bash
agent-workflow db migration auto --retry --json
agent-workflow start
```

retry 新建自动会话并分配新 PG 库名，之前的证据和库保留。普通中断或源变化按状态续做，不能
把所有操作错误都当成负向验收。退出码：自动 CLI 0 为完成／无需工作，3 为拒绝／校验失败，
1 为操作错误；外层 `start` 对失败以非零码退出。参见[自动升级入口说明](./auto-epoch-migration.md)。

### 3b. 首次业务写入前撤回 epoch 切换

先检查 `status` 的 `firstLiveWriteAt` 与 `rollback.allowed/reason`，保持新 daemon 未启动：

```bash
agent-workflow db migration status <op> --json
agent-workflow db migration rollback <op> --json
agent-workflow db migration receipt <op> rollback --json
# 确认 rolled-back 后，使用记录的源 build/config 启动源实例。
```

rollback 会关闭目标写入权，再按 activation receipt 恢复原 pointer **字节**；源原来没有 pointer
则恢复为没有。它保留目标和转换元数据。中断后继续同一 rollback；不能手工复制 pointer
绕过 generation 围栏。旧备份转换的 rollback 还恢复被替换的 skills / 可选 config。

### 3c. 首写后前滚，或从目标备份恢复

`firstLiveWriteAt` 非空、`completion-started.json` 已存在或操作已 `completed` 时，直接撤回被拒绝
（`reverse-migration-required`）。保留现状与错误证据，修复后前滚；需要恢复时使用 epoch-2
一致性备份和匹配的 binary，步骤见 [灾难恢复](./disaster-recovery.md)。

切回 epoch-1 只能在停写后使用切换前备份和对应旧 build，并明确接受备份之后事实的处置；本
发布没有反向转换器。不能把旧备份恢复称为无损 rollback。普通 epoch-2 restore 仍拒绝比 binary
更新的合同；v0.20.0 之前做的备份见 §2b，`--no-migrate` 与 `--skip-integrity-check` 都不能让本版本恢复它。

实际返回旧版本时：停止候选及其 writer；另外保留升级后 home、目标库与回执；按切换前备份
恢复**完整旧 home、旧 pointer（原来没有则不加入 v2 pointer）、内容文件与原 key/config**，
PostgreSQL 同时恢复／选回切换前源库及相应连接变量；使用记录的旧 binary 启动并检查业务数据。
使用旧版本自己的恢复机制，不能将 epoch-2 的 generation 目录当作旧库，也不能只把旧 binary
覆盖回去。恢复切换前备份会丢失切换后的业务写入，须明确接受这个数据水位。
PostgreSQL 返回旧版本时**选回保留下来的原源库**，不要从自动升级自己导出的那份备份恢复：它按搬运
口径导出，旧库里不合法的 JSON 文本、非有限实数原样带出，旧版本自己的恢复机制按严格口径读不进
这类值（RFC-626）。

未激活的失败目标可以在确认放弃后执行：

```bash
agent-workflow db migration discard <op> --confirm --json
```

discard 结束该操作并处理其目标残留，源不变；它不是清理源库、备份或迁移证据的命令。

### 3d. RFC-295 降级预检已退役（U-6）

`rfc295-downgrade-audit` 已随 epoch-2 激活删除，不再使用 `downgrade-audit rfc-295`。
返回 epoch 1 使用本节的首写前 switch rollback，或切换前备份与旧 build。不要把旧命令的
OK / BLOCKED 当成 epoch-2 的回退许可。

### 3e. 恢复操作日志与降级（RFC-715 / RFC-723）

恢复操作日志 `restore-operations/<operationId>/operation.json` 是严格结构：读到不认识的字段就当作损坏——
`restore status` 报 `restore operation journal is corrupt`、daemon 拒绝启动、再暂存恢复也被拒；启动时逐份读所有操作日志，
**已结束的操作（取消、退回、完成）同样如此**。RFC-723 起，经 HTTP 或 CLI 接受的恢复日志多一个 `request`（接受它的请求：HTTP 带请求 id，
或 CLI；采纳 RFC-715 之前的暂存标记得到的日志没有它），`restore status` 多一行 `request:`。请求 id 只记在恢复操作日志里，
不出现在 `POST /api/restore` 的回答与 daemon 日志中。

- **降级到发布版（v0.20.1 及更早）**：这些版本没有恢复操作日志，不读 `restore-operations/`，`request` 不影响降级
  （实测：本版暂存一次恢复后，按 §1 的降级回滚 `restore <迁移前拷贝> --yes --no-migrate` 再启动，旧版本正常服务）。
  开着的恢复会被旧版本无视，见[灾难恢复 §2.2「失败、取证与降级」](./disaster-recovery.md)：降级前先把恢复续完或退回。
- **降级到 RFC-715 与 RFC-723 之间从 main 构建的二进制（没有发布版）**：它拒绝本版写下的**每一份**恢复日志，开着的与已结束的都一样，
  “先结束或取消进行中的恢复”也没有用。前滚回本版；必须换回那种构建时，先用本版把开着的恢复续完或取消，再把已结束的操作目录
  移出 `restore-operations/`（它们只是记录）。
- RFC-715～RFC-723 须进同一个发布版（其间不发版）：否则从含 RFC-723 的版本降级到那个中间版本，就是上一条的情形。
  以后给恢复日志加字段同样会让上一个发布版拒绝新日志，加字段的 RFC 要写明降级处理。

### 3f. 同一格式内直接换回旧程序

本节只讲 epoch 2 之内的升级：库的格式没有换，只是多应用了几个版本。换回 epoch 1 看 §3b、§3c。

**SQLite（RFC-745）**：停掉新程序，换上旧程序，照常启动；不用恢复升级前拷贝，升级之后写的数据还在。
前提与限制有十条（升级之前就由 v0.20.0 或更新的发布版用过、旧程序期间做不了备份、图驱动研发数字人接不了新任务等），写在[灾难恢复手册 §1.3](./disaster-recovery.md#13-pre-migration-自动备份)。
拿不准就按那一节恢复升级前拷贝；从 v0.19.2 或更早的版本直接升上来的库没有这份拷贝，看 §3b、§3c。

**PostgreSQL（RFC-744）**：停掉新程序，换上旧程序，照常启动；不用恢复备份，升级之后写的数据还在。升级停在中间某一版时也可以这样做，
之后换回新程序，它会接着升完。单机与托管走同一段代码，只有第 4 条的恢复与第 5 条的 `doctor` 只说单机。
换回之前先看有没有开着的恢复：旧版本会无视它，先续完或退回（§3e）。前提与限制：

1. 换回的程序不早于 v0.20.0。
2. 换回的程序不早于建这个库的那一个：谁新装的、谁转换的、谁把备份恢复成新库的，就是谁。更早的程序报 `non-expand-successor`、拒绝启动。
   这个库以后再升级，仍可以换回建它的那个程序。
3. 最近一次改库是由带有 RFC-744 的程序做的。跑下面的语句：`major` 等于服务器的大版本就可以；是空的，要等下一次改库，此前旧程序报
   `catalog-artifact-missing`、拒绝启动。（从来没有升级过的库也是空的，建它的那个程序本来就打得开。）
4. 升级之后没有换过 PostgreSQL 大版本。换过之后，新程序照常能用，旧程序报 `catalog-postgresql-major`、拒绝启动；等下一次改库。
   等不及时，单机上可以用旧程序恢复**它自己在升级之前做的备份**，那份备份之后写的数据全部没有。要恢复到一个空库，并且另建一个家目录：
   停掉程序；建一个空的数据库；建一个空目录，只拷进原来家目录的 `config.json` 与 `secret.key`，不要拷 `database-generation.json`；把 `AGENT_WORKFLOW_HOME` 指向新目录，
   把 `config.json` 里 `database.urlEnv` 写的那个环境变量指向空库；用旧程序执行 `agent-workflow restore <那份备份的路径> --yes`，再照常启动。
   - 在原来的家目录里恢复不行：报 `restore failed: generation not prepared`，恢复进去的那个空库从此也打不开（每次启动都报 `epoch2-active-generation-mismatch`），要换一个空库照上面重来。
   - 也不能让新程序来恢复：恢复出来的库停在最新一版，旧程序按第 2 条拒绝。
   - 备份里的 `config.json` 要是完整的。手写、只有 `database` 一项的，v0.20.1 恢复时报 `Invalid option: expected one of …` 而失败；做备份之前先让程序存过一次配置（例如 `agent-workflow config set`）。
5. 旧程序期间做不了备份，手动与定时的都一样：接口只答内部错误（HTTP 500），命令行与日志写 `PostgreSQL logical source table roster does not match the active contract`
   （升级加过表）或 `PostgreSQL logical source migration history does not match the contract`（没有加表）。单机上 `agent-workflow doctor` 有一项失败（`PostgreSQL schema, migration history, or generation fence differs`）；
   它查的是家目录的配置文件里写的那个库，不查托管部署的库。
   这是预料之中的，库没有坏，换回新程序就好。要备份就在升级之前先备好，或先换回新程序。
6. 新版本才有的功能，旧程序多半看不到，或当普通内容处理。没跑完的评测与检查试用会被当成普通任务，先跑完或取消再换。
7. 在用图驱动研发数字人（类型 `graph-development`）的，直接换回后它们接不了新任务，在新程序上走过一段的旧任务也有三种接不下去，细节与办法见[灾难恢复手册 §1.3](./disaster-recovery.md#13-pre-migration-自动备份) 限制的第 8 条。那里是在 SQLite 上跑的；
   升版本与拒绝的代码不分引擎，PostgreSQL 上没有跑。PostgreSQL 没有升级前拷贝，要接着用就在旧程序上新建一个。
8. 在新程序上把 `scriptEnvTtlDays` 改成过 0 的，先改回大于 0 的数再换，见同一处限制的第 9 条：旧程序读配置文件时就拒绝，与用哪种库无关。托管部署没有试过。

第 3 条的语句：

```sql
SELECT version, artifact_json::json -> 'postgresqlCatalog' ->> 'postgresqlMajor' AS major
FROM agent_workflow_meta.schema_history ORDER BY version DESC LIMIT 1;
```

以上 PostgreSQL 的内容除末尾列出的以外，在 2026-12-27 用发布的 v0.20.1 与 RFC-744 的成品在真的 PostgreSQL 上单机跑过（macOS，除非另写），结果记在 `design/RFC-744-postgresql-older-binary-reopen/design.md` §7：

- 升完换回、再换来：16、17、18；其中 16 上在 Linux 容器里也跑过。停在中间换回：16 停在 24（升级途中强行杀掉）与 25，17 停在 21 与 25，18 停在 29。
- 第 2～5 条的报错与第 3 条的语句。旧程序的定时备份只在 16 上升完的库上跑过。
- 第 4 条：把库从 16 与 17 换到 18；换过之后再应用一个新版本，旧程序又能打开——那个版本是为试验编出来的（31），只跑过一次；恢复升级前备份的做法，在 17 与 18 的空库上各跑过一次。
- v0.20.0 只在 16 上跑过一次升级、停在 25、换回与再换来，另在升完的库上跑过 `doctor` 与备份。（2026-12-30 补：发布升级夜跑在 Linux、PostgreSQL 16 上也用 v0.20.0 与 v0.20.1 跑升级、停在 25、换回与再换来，12-28 与 12-29 两次都通过。）

没有这样跑过的：托管部署；PostgreSQL 15；Windows，以及 Linux 上除升级与换回之外的各条；第 6 条的任务一例（写自源码）；第 7、8 条（只在 SQLite 上跑过，PostgreSQL 上是读代码得出的）。

---

## 4. 备份

- **切换保留**：源库、最终一致性备份、内容 manifest、journal、确认、批准与 receipt 都保留；
  `completed` 不自动删除它们。SQLite 源在收尾时移入 `database-migrations/<op>/source/`，
  WAL / SHM 如存在也逐项保留；PostgreSQL 源保留原 profile。
- **日常备份**：`agent-workflow backup`，落 `<home>/backups/`；epoch-2 逻辑备份包含
  `epoch2-metadata.json`，携带 history restrictions、archive bytes 和 generation lineage。
- **日常轮转**：`scheduled-*` / `auto-*` 按数量、天数与总大小轮转；手动与每个 `pre-*` 家族各保留最新
  `backupProtectedKeepCount` 份（默认 10，`0` = 不自动删除）；验证失败的包既不计入也不自动删（RFC-716）。
  它与 switch 的“保留全部操作证据”是两个范围，详见灾难恢复 §1.2。
- **内容与 key**：仍被 live / history / backup 持有的内容不能提前释放；普通备份不包含
  `secret.key`，必须另行保留原 key。v0.20.1 转换旧备份时用哪个 key，见灾难恢复 §4。

记录版本、完整 build SHA、合同摘要、generation、备份水位和保留位置；“备份完成”之后还要
实际恢复并核对非空数据，不能只核对 tar 文件存在。

---

## 5. 不在本文范围

- **运维 dashboards / alerts**：本仓**没有**任何监控栈接线（零 Prometheus / Grafana / alert
  规则）。这类产物的形态完全取决于部署方自己的监控系统，凭空写一份等于交付一份没人会用的
  文档——RFC-310 T111② 据此登记为**不做**，需要时按实际监控栈另立 RFC。
- **集群 / 滚动发布 / 蓝绿**：单机形态是单进程自托管 daemon，不存在这些形态；CrewStation 托管形态（RFC-370）的发布、切流、回退与恢复见 [crewstation-deployment.md](./crewstation-deployment.md)。
