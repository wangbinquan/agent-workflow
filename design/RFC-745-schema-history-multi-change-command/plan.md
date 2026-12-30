# RFC-745 实施计划

路径约定同 [design](./design.md)：`P` = `packages/backend/src/platform/persistence`，`H` = `P/schema/history`，`BT` = `packages/backend/tests`，`RU` = `scripts/release-upgrade`。

## 1. 前置

- 设计门已过，意见已折入三份文档（[design §9](./design.md)）。
- 用户确认 [proposal](./proposal.md) §4 里“已告知用户”为“否”的十条与 §5 的两条收缩。其中第 3 条的 `--dry-run`、第 5 条、第 13 条可以单独不要，去掉时删对应的用例与 AC-4、AC-7、AC-10 里的那一句。**确认之前不改代码。**
- 不必等 RFC-744。两份 RFC 可能都改 `RU/verify.ts`、`docs/disaster-recovery.md` 与 `docs/release-upgrade-rollback.md`，后落地的一方对着先落地的调和，不覆盖。实际是 RFC-744 在前（`759fc4a26`），发布门里两份重合的一段已并成一个函数（design §4.2），这一步照它落地后的结构写。

一个 RFC，全部实现与用例写完之后集中验证一次。

## 2. 任务

| 编号 | 内容 | 依赖 | 做完的样子 |
| --- | --- | --- | --- |
| **RFC-745-T1** | 三件套；登记 `design/plan.md` 索引与 `STATE.md`；设计门；用户确认 | — | §1 的前两条满足 |
| **RFC-745-T2** | 写盘函数（design §3.6）：新文件 `H/artifactFiles.ts`；`writeHistoryArtifacts` 改用它；用例 | T1 | `--append` 与 `--baseline` 写出的内容不变，出错不留残件 |
| **RFC-745-T3** | 拆分（design §3.1～§3.5）：新文件 `scripts/lib/schemaHistoryBatch.ts`，推出改动、排次序、算中间版本、两组拒绝、旧备份的折叠检查（`H/logicalHistory.ts` 提出 `logicalMigrationVersion` 供它用）；用例第 1、3 组 | T1 | 真实历史与合成的一批都拆得准 |
| **RFC-745-T4** | 命令入口（design §2）：`scripts/schema-history.ts` 的 `--append-batch`、`--dry-run`、结尾的提示；用法文字提成 `H/artifacts.ts` 的常量；用例第 2 组 | T2、T3 | 一条命令写出多个版本 |
| **RFC-745-T5** | 两种引擎真的执行的用例（第 4 组） | T3 | 用例写完 |
| **RFC-745-T6** | 发布门的一步（design §4）：`RU/verify.ts`，与 RFC-744 共用 `reopenWithOlderBinary`、`assertOlderProgram`、`recordCheck` 与 `assertRecorded`；用例第 5 组 | T1 | `sqlite` 变体多出“直接打开”，少做一步就不通过 |
| **RFC-745-T7** | 账本与文档（§4.2、§4.3），用例第 6 组，两条积压 | T2～T6 | 文档与代码一致 |
| **RFC-745-T8** | 集中验证（§5），种错的试验；结果写进 design §7 | T7 | 全绿或逐条归因 |
| **RFC-745-T9** | 实现门（独立只读检视，只审功能），修发现并复验 | T8 | 结论写进 design §10 |
| **RFC-745-T10** | 发布，按确切提交跟踪 CI；看下一次发布升级夜跑里三个系统的新步骤；索引与 `STATE.md` 标 Done（2026-12-30：做完。这次推送的主 CI run 52720100487 红在一处早就有的产品缺陷上，修好之后的 run 52742946716 绿；发布升级夜跑 run 52724475460 里，新的一步在 Linux 与 Windows 上都通过，macOS 没有分到机器、没有结果，见 [design](./design.md) §7 末尾） | T9 | CI 与夜跑都有结论 |

## 3. 依赖与提交拆分

- T2、T3、T6 互不依赖。T4 要等 T2 与 T3。
- 可以分两笔提交：命令（T2～T5）一笔，发布门（T6）一笔；文档随各自那笔。每笔自己能过类型检查。
- 新用例文件与 `scripts/ci/backend-shared-pool.ts` 同一笔提交。
- 直接在 `main` 上提交，一起推送一次，没有 PR 拆分。

## 4. 要跟着改的清单

### 4.1 旧用例

| 用例 | 改什么 |
| --- | --- |
| `BT/rfc395-r2-target-history.test.ts` | 只加用例，旧的不动 |
| `BT/rfc627-ci-change-classification.test.ts` | 完整一档的路径清单加 `scripts/lib/schemaHistoryBatch.ts` |
| `.github/scripts/release-upgrade.test.ts` | 只加用例，旧的不动 |
| `BT/rfc744-history-with-major.test.ts` | “每处核对记自己的名字”一条改成从两种库共用的那一段读；必须有的名单不变 |
| `BT/release-upgrade-daemon-ports.test.ts` | 手写的那个用例补上 `directOpen: false`，断言不变 |
| `BT/rfc627-backend-shard-planner.test.ts` | 加一条：发布门的那份用例在核心档，其余 RFC-745 用例在迁移档 |
| `BT/architecture/rfc629-ci-optimization-invariants.test.ts` | 只加用例，旧的不动（实现门折入时加的，design §7） |

其余旧用例不改。特别是这几份一字不改仍要通过：`BT/rfc395-r2-artifacts.test.ts`、`BT/rfc395-a3-embedded-history.test.ts`、`BT/rfc401-epoch2-history-bridge.test.ts`、`BT/rfc656-table-owner-corrections-boundary.test.ts`、`BT/rfc629-backend-cold-start-and-cache.test.ts`、`BT/rfc705-ci-wave5-consolidation.test.ts`。

### 4.2 账本

| 文件 | 改什么 |
| --- | --- |
| `scripts/ci/backend-shared-pool.ts` | 用 `bun run sync:backend-pool` 写出，不手改。工作树里有别人没入库的用例时，加 `--tracked-only`，再给五个新文件各写一次 `--include <文件>`（一个 `--include` 只收一个文件，后面多写的不理会），写完看差异只有自己的行 |
| `scripts/ci/backend-shards.ts` | 迁移档名单加一条 `rfc745-` 的规则，`rfc745-release-gate-direct-open` 除外（design §8） |
| `scripts/ci/classify-ci-changes.ts:122` | 旁边加 `scripts/lib/schemaHistoryBatch.ts`，单改它也跑完整一档 |
| `BT/helpers/backendBatchPurityAnalyzer.ts:106-112` 与四处匹配 | 认得新的写盘函数（design §8），用例是 `BT/rfc745-history-writer-analysis.test.ts`。先改它，再重算共享池 |
| `package.json` 的 `lint:repo-ui`、`format:check:repo-ui` | 加新文件 `scripts/lib/schemaHistoryBatch.ts` |

### 4.3 文档

| 位置 | 改什么 |
| --- | --- |
| `STATE.md` | 进行中的 RFC 加一条；完工后改 Done |
| `design/plan.md` | 索引加一行 |
| RFC-294 `plan.md` §9.3 的“改库要不要立一个版本多处改动” | 结果一列写上 RFC-745：规则不放宽，只加拆分的命令；PostgreSQL 的换回归 RFC-744 |
| RFC-294 `proposal.md:458` | 句末指向本 RFC，规则原文不动 |
| `docs/dev-gotchas.md:190-195` | “先临时拿掉再放回”改成用 `--append-batch`；保留“库里仍一版一处”；写明批里混了不能拆的改动时，仍要先把别的拿掉、单独 `--append`；加上被杀之后怎样清理 |
| `docs/dev-gotchas.md:3741`、`:5141`、`:8352`、`:8594` | 只写了 `--append` 的四处，补一句多处改动用批量命令 |
| `docs/dev-gotchas.md:5145-5152` | “一表一个”仍对，补一句由命令拆 |
| `docs/dev-gotchas.md:8596` | “当前支持 17”已过期，改成 15～18 |
| `docs/dev-gotchas.md` 紧跟 `:190-195` 的几条 | 出完版本还要改的登记，与命令打印的清单一致；新表的外键要写明父行删除时怎么办 |
| `docs/disaster-recovery.md:131-136` | 加“直接换回”的做法与限制（下面）。`:135` 说换回旧程序后 `backup` “照样写出一份完整备份”，补明只对“恢复拷贝之后换回”成立 |
| `docs/disaster-recovery.md:353-355` | “只新增整表或索引”已过期，补上加列与改 owner |
| `docs/release-upgrade-rollback.md:39-47` | 发布门多了一步；引入非只扩展版本时该做什么；用时补一行夜跑的数（design §4.5） |
| `docs/release-upgrade-rollback.md` §2 末尾“同 epoch 后续升级”一段与 §3f | “同一格式内直接换回旧程序”两种库都指到这里；§3f 加 SQLite 一段，指向 `docs/disaster-recovery.md` §1.3 |
| `README.md`、`README.zh-CN.md` 说升级与换回的那一段 | 只写了 PostgreSQL 可以直接换回，补上 SQLite（它是缺省的库） |
| `RU/README.md` | 新写一小节，列出 `verify.ts` 对 SQLite 用例依次做什么 |
| `BT/fixtures/release-upgrade/seeds/README.md:26-29` | “0021～0024 之外每版都是加一张表”漏了 0025 与 0029 两条加列［2026-12-30：RFC-746 已在 main 上改正（`727b544a9`），本 RFC 合进去时没有再动］ |

`docs/disaster-recovery.md` 要写明的限制：

1. 只限 SQLite。
2. 升级之前，这个库就由 v0.20.0 或更新的发布版打开并使用过。从更早的版本先升到 v0.20.x、用过再升级的，也算，两条路都能走。新程序全新安装的库不行；从 v0.19.2 或更早的版本直接升到新版的库也不行：那次升级换了库的格式，不写 `pre-migration-*` 拷贝，要按 runbook §3b、§3c 用切换前的备份与原来的程序换回，切换之后写的数据会丢。
3. 换回的程序不能早于 v0.20.0，也不能早于建这个库的那一个（新装的，或转换旧格式的）；发布门只验升级前用的那一个。
4. 升级后写的数据仍在库里，但只有新版才有的功能，旧程序多半看不到，或当普通内容处理，已知的一种例外见第 8 条；换回新程序后这些功能是否完整，没有逐个核过。
5. 没跑完的评测与检查试用，先跑完或取消再换：旧程序会把这两种任务当普通任务。
6. 旧程序期间做不了备份，手动与定时的都一样：接口只答内部错误（HTTP 500），原因写在命令行与日志里。要备份就先换回新程序，或在升级前备好。
7. 有没做完的恢复时，先续完或退回再换（同一文件 `:320-322` 已有这条）；只暂存、还没开始的，用 `restore cancel` 取消。
8. 在用图驱动研发数字人（`graph-development`）的，直接换回后它们接不了新任务：新程序第一次启动就把它们升到旧程序不会跑的一版。要接着用，恢复升级前拷贝，或在旧程序上新建一个。
9. 拿不准时，用升级前拷贝的那条路（没有这份拷贝的库见第 2 条）。

［2026-12-29：按实现门查出的问题改过第 2～7 与第 9 条，第 8 条是新加的。起草时第 2 条与末一条让直接从 v0.19.2 升上来的库去恢复一份并不存在的拷贝，第 3 条说得比实际严，第 4 条说“旧程序看不到，或当普通内容处理”，对数字人不成立（design §10）。］
［2026-12-30：合到 `main` 时手册又加了一条，排在第 8 条后面：在新程序上把 `scriptEnvTtlDays` 改成过 0 的，先改回大于 0 的数再换。0 是 RFC-746 才收的，发布的 v0.20.1 读到它就不启动（跑过）。手册里“拿不准时”一条因此成了第 10 条，`docs/release-upgrade-rollback.md` §3f 也补了同样一条。］

**另记 `docs/audit-backlog.md` 两条**（今天没有相关条目；都不在本 RFC 里做）：

1. `--append` 会收下几种让旧 PostgreSQL 备份恢复不进来的改动：已有的表换次序（与加表、加列或加索引一起时）、新列的默认值是表达式、新表的处置不是“保留”、只改保留策略或改 owner 时顺带改它。这几种都没有提示。真实历史里没有出现过。
2. 库里旧的版本行没有清理，每行约 2.5 MB，每次升级的第一步都要把它们核一遍（`89096467b` 之前是每应用一版核一遍）。要做的话先定往回支持几个发布版，并改升级矩阵“每一版都有收据”的核对。

`docs/audit-backlog.md`、`STATE.md` 与 RFC-294 `plan.md` 起草时有别人未提交的修改：原样保留，提交前逐段核对差异。

## 5. 验证

写完全部代码与用例之后集中做一次，结果写进 design §7：

- **静态**：后端类型检查；`lint`（`--max-warnings 0`）；格式检查；`scripts/schema-history.ts --check`。
- **后端**：新的五个用例文件与 §4.1 列出的全部旧用例；第 4 组与 `rfc395-r2-target-history` 在 SQLite 与 PostgreSQL 上各一次。
- **守卫**：`BT/architecture/` 整个目录，加三份语料守卫名单。
- **发布工具**：`bun test ./.github/scripts/release-upgrade.test.ts`；`release.yml` 里的两条风格检查命令。
- **真的跑**：用公开的 v0.20.1 与本次构建的候选跑 `RU/verify.ts` 的 `sqlite` 变体一次，看 design §4.2 的八个断言齐全、用时多少；`postgresql` 变体也跑一次，共用的那一段动过，断言名要与 RFC-744 的相同；种一个加唯一索引的版本再跑一次，看它变红。都在仓库外的副本里做。
- **种回缺陷**：中间版本一律用最终的模块清单；安装数据不跟着表走；次序不看外键；写盘出错不清理；`verifyCase` 不调用“直接打开”；`directOpenApplies` 的判断反过来；旧程序换成候选；某处核对的名字在核对之前就记。每种都要有用例变红。
- **命令走一遍**：在一个副本里加两张表、一列，跑 `--dry-run`、`--append-batch`、对一个 PostgreSQL 大版本跑 `--catalog`，再跑 `--check`。另一个副本里把同样三处逐处 `--append`，对同一个大版本跑 `--catalog`；两边全部文件（含目录文件）逐字节相同。其余三个大版本不跑，理由见 design §3.4。

## 6. 验收清单

2026-12-30 逐条核对。用例只写它在哪一组与名字，分组同 design §7：第 1 组是 `BT/rfc745-schema-history-split.test.ts`（21 条），第 2 组是 `BT/rfc745-schema-history-batch-command.test.ts`（110 条），第 3 组是 `BT/rfc745-direct-open-successors.test.ts`（5 条，其中一条两种引擎各跑一遍），
第 4 组是 `BT/rfc395-r2-target-history.test.ts` 里“RFC-745 a batch of the four extend-only kinds”下面的 2 条（两种引擎各跑一遍），第 5 组是 `BT/rfc745-release-gate-direct-open.test.ts`（7 条）与 `.github/scripts/release-upgrade.test.ts` 里名字带 RFC-745 的 3 条。
它们在主 CI run 52742946716 里都跑过并通过；`.github/` 下的 3 条主 CI 不跑，在发布升级夜跑 run 52724475460 里跑过并通过。那次主 CI 跑在后继提交 `e750a0166` 上，原因见 design §7 末尾。收口时在 `41064d484` 的代码上又各跑一次（macOS，只开 SQLite），都通过。

- [x] AC-1：真实历史 0001 起每一版拆得准。
  用例：第 1 组“the runs cover every extend-only version after the baseline”，“versions 1 to 5 come back from the last declaration, byte for byte”起每 5 版一条、到“versions 31 to 31 come back …”共七条，“the last run comes back from the live declaration as well”。
- [x] AC-2：批量写出的三种文件与逐处追加的相同，只有一处时也相同。
  用例：第 2 组“four changes of the four kinds: the same twelve files, and --check accepts them”“one change alone: the same three files”。真的把命令走过一遍：design §7“命令走一遍”。
- [x] AC-3：次序排得对。
  用例：第 1 组“a referenced new table comes before the one declared in front of it”“three layers declared from the leaf up come out from the root down”“a reference to itself or to an existing table changes nothing, and unrelated tables keep the declared order”“tables, then columns in their own order, then the index that uses one, then the owner”。
- [x] AC-4：`--dry-run` 不写文件、不连 PostgreSQL，正式跑会拒绝的它同样拒绝。
  用例：第 2 组“--dry-run prints the list as JSON and nothing else, writes no file and never asks for PostgreSQL”（环境变量指向一个连不上的地址），“--dry-run refuses what the real run refuses: …”三条（`batch-invalid-step`、`batch-bridge`、`batch-unsupported`），“--dry-run refuses while a staging directory is present, like the real run”。
- [x] AC-5：每种拒绝有用例，写明怎么办，目录前后相同，两处问题一次报全。
  用例：第 2 组“RFC-745 --append-batch refuses the whole batch and writes nothing”下面的 61 条，其中 54 条逐条造一种拒绝，断言代号、文字里的名字、目录前后相同，50 条还断言报错里写的做法（其余四条：一条是没有改动可追加，三条的做法由同类的用例断言）；“every problem is in one message, one line each, in the declared order”放了三处，一条报错写全。
  design §3.5 第二组的 `history-changed`、`usage` 与 `immutable-artifact` 另有“--append-batch writes nothing when another run finishes while it derives”“wrong arguments answer with the one usage line, which names the new command”“a file that is already there is never replaced”。
- [x] AC-6：接受的每一批，旧 PostgreSQL 备份折得过去。
  代码：`scripts/lib/schemaHistoryBatch.ts:666` 的 `assertOlderBackupsRestore` 用恢复旧备份时的同一个函数（`resolvePostgresqlAdditiveRowBridge`）把每一版折一遍，折不过去就拒绝；`:713` 在写文件之前调用它。
  用例：第 2 组里代号是 `batch-bridge` 的九条拒绝，“every version that older backups cannot reach is listed”“with the owner change first, an older backup crosses every version; on a table that is not kept it does not”。
- [x] AC-7：写盘全成或全不成，三条命令用同一个写盘函数。
  用例：第 2 组“an error in write number 2 leaves only what was there before”“an error in rename number 3 leaves only what was there before”“--append and --baseline write through it: a failed rename leaves nothing of either”。
  代码：`H/artifactFiles.ts:69` 的 `writeHistoryFiles`，由 `H/artifacts.ts:308`（`--append` 与 `--baseline`）和 `scripts/lib/schemaHistoryBatch.ts:719`（批量命令）调用。
- [x] AC-8：两种引擎真的执行，物理结构相同，停在中间能继续。
  用例：第 4 组“applied one after another they give the physical schema of a fresh install and keep the rows”“stopped after the second version and continued later, the result is the same”，SQLite 与 PostgreSQL 各一遍。
- [x] AC-9：批前的程序接纳整批与中间状态的 SQLite 库。
  用例：第 3 组“admits a database after part of a batch, and after all of it”，SQLite 与 PostgreSQL 各一遍。
- [x] AC-10：0021 起都是只扩展的，新表的外键跟着删或置空，有用例锁住，两个负对照会红。
  用例：第 3 组“the versions after 0020 are all extend-only”“a foreign key of a table added after 0020 cascades or sets nullable columns to null”；负对照“negative control: a version with a unique index is named, one with a plain index is not”“negative control: a foreign key with the default action is named, and so is a null set on a required column”。
- [x] AC-11：真的 v0.20.1 与候选跑过，新的一步与恢复拷贝的一步都通过；有常设用例看住这一步被调用。
  真实运行：design §7 里 2026-12-28 的 `sqlite` 一次（macOS，公开的 v0.20.1）；发布升级夜跑 run 52724475460 里另有三例，Linux 上 v0.20.0 与 v0.20.1，Windows 上 v0.20.1。每次八个断言齐全，之后的恢复拷贝也通过。
  常设用例：第 5 组“verifyCase takes the step after doctor and before the restore, and judges the case by it”。收口时在副本里拿掉 `RU/verify.ts:1200` 的那次调用试过（没有入库），这份文件的 7 条里只有这一条变红。
- [x] AC-12：种一个唯一索引的版本，新的一步变红。
  真实运行：design §7 里 2026-12-28 种错的一次（macOS）。报错以 `direct open: Daemon exited before readiness` 开头，带旧程序那份日志的路径，日志里是 `schema-history binary-contract-mismatch: 31`。夜跑没有种过错。
- [x] AC-13：`--check` 与既有行为不变，旧用例不改（§4.1 列出的几条除外）。
  `bun run scripts/schema-history.ts --check` 在主 CI run 52742946716 的“Static checks”作业里通过，收口时又跑过一次，也通过。`c04fc40f2` 改过的旧用例文件恰好是 §4.1 列出的七份；§4.1 说一字不改的六份都没有动，在同一次主 CI 里通过，收口时又各跑一次，也通过。
  `--append` 与 `--baseline` 写出的内容不变：第 2 组“--baseline and --append still write each artifact as its canonical text, under the same names”。
- [x] AC-14：文档与代码一致。
  2026-12-30 把 §4.3 的每一行对着文档与代码核过，都做了：做法与限制在 `docs/disaster-recovery.md` §1.3，发布与换回在 `docs/release-upgrade-rollback.md` §1 与 §3f，怎样出版本在 `docs/dev-gotchas.md` 的“库里仍是一个版本只记一处改动”一条与它后面几条；手册的限制里引的报错在代码里都找得到。
  命令打印的待办由第 2 组“the real run prints the written files and what is left to do by hand”逐条看着。实现门里逐句核对过两次，见 design §10。
