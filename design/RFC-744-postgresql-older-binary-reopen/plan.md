# RFC-744 实施计划

路径约定同 [design](./design.md)：`P` = `packages/backend/src/platform/persistence`，`H` = `P/schema/history`，`BT` = `packages/backend/tests`，`RU` = `scripts/release-upgrade`。

## 1. 前置

- 设计门通过，意见折入三份文档（已做，[design §9](./design.md)）。
- 用户确认 [proposal](./proposal.md) §4 里“已告知用户”为“否”的各条与 §5 的三条收缩。**确认之前不改代码。**
- **最好赶在下一个发布版之前合入**：版本 21～30 还没有发出去，赶上了，v0.20.x 的 PostgreSQL 用户第一次升级就换得回来；赶不上，要等再下一次改库。
- 不必等 RFC-745。两份 RFC 都改 `RU/verify.ts`、`RU/lib/client.ts` 与几份手册，后落地的一方对着先落地的调和，不覆盖。

一个 RFC，全部实现与用例写完之后集中验证一次。

## 2. 任务

| 编号 | 内容 | 依赖 | 做完的样子 |
| --- | --- | --- | --- |
| **RFC-744-T1** | 三件套；登记 `design/plan.md` 索引与 `STATE.md`；设计门；用户确认 | — | §1 的前两条满足 |
| **RFC-744-T2** | 升级写的每一行带目录（design §2.1）：`H/runtime.ts`、`packages/backend/src/bootstrap/persistenceSchema.ts`、`P/databaseProviderRuntime.ts`；`H/types.ts:81` 的注释写明只在 PostgreSQL 升级时存 | T1 | 从生产入口升级，新行都带服务器大版本的目录 |
| **RFC-744-T3** | 同版时用自带的目录（design §2.2）：`H/admission.ts` | T1 | 服务器换大版本，新程序照常启动 |
| **RFC-744-T4** | 启动时只查版本号（design §2.3）：`H/apply.ts`、`P/databaseProviderRuntime.ts` | T1 | 启动不读版本行的内容来取版本号 |
| **RFC-744-T5** | 用例第 1、2 组（design §5），第 2 组第 5 条除外；公用的“旧程序” `BT/helpers/olderBinary.ts`；共享池、迁移档与三份账本的登记（§4.2） | T2～T4 | 用例写完 |
| **RFC-744-T6** | 发布门的一段（design §3）：`RU/verify.ts`、`RU/lib/postgresql.ts`、`RU/lib/client.ts`；用例第 3 组与第 2 组第 5 条 | T1 | `postgresql` 用例多出停在中间、升完、再换回新程序几步 |
| **RFC-744-T7** | 文档与积压（§4.3） | T2～T6 | 手册与代码一致 |
| **RFC-744-T8** | 集中验证（§5），结果写进 design §7 | T7 | 全绿或逐条归因 |
| **RFC-744-T9** | 实现门（独立只读检视，只审功能），修发现并复验 | T8 | 结论写进 design §9 |
| **RFC-744-T10** | 发布，按确切提交跟踪 CI；看下一次发布升级夜跑里 v0.20.0、v0.20.1 的新步骤；索引与 `STATE.md` 标 Done（2026-12-30：都做了。主 CI run 52257233667 绿；发布升级夜跑 run 52352761146、52557096904 里两个来源的新步骤都通过，见 [design](./design.md) §7 末尾） | T9 | CI 与夜跑都有结论 |

## 3. 依赖与提交拆分

- **T2 与 T3 必须同一笔提交。** 只有 T2 时，换过大版本的部署会让新程序打不开自己的库。
- T4 改的是 T2 同一段代码，也放在同一笔里。
- T6 可以单独一笔，但要与 T2 一起推送：只有 T6 时夜跑会红。
- 新用例文件与 `scripts/ci/backend-shared-pool.ts`、`scripts/ci/backend-shards.ts`、§4.2 的三份账本同一笔。
- 第 2 组第 5 条读 `RU/verify.ts` 的源码，与 T6 同一笔。
- 直接在 `main` 上提交，一起推送一次，没有 PR 拆分。

## 4. 要跟着改的清单

### 4.1 旧用例

没有找到必须改断言的旧用例。三份账本在架构守卫的用例文件里：两份各加一行，一份改两对数，见 §4.2。

| 用例 | 说明 |
| --- | --- |
| `.github/scripts/release-upgrade.test.ts` | 只加用例，旧的不动 |
| `BT/rfc627-backend-shard-planner.test.ts` | 加一条：两个新文件各在迁移档与核心档 |
| `BT/rfc704-ci-wave4-consolidation.test.ts:266` | 不改，靠保留那段文字通过 |
| `BT/rfc656-table-owner-corrections-boundary.test.ts:14-15` | 只改文件头的注释：“PostgreSQL 上旧程序两种库都拒绝”已过期，升级过的那一种由本 RFC 改变 |
| `BT/rfc370-v3-hosted-write-window.integration.test.ts`、`BT/helpers/epoch2HostedSuccessor.ts` | 不改。自己拼行的做法仍用来测核对 |
| 用替换口给 `history` 的七处：`BT/rfc213-restore.test.ts:765`、`BT/rfc213-pre-migration-backup.test.ts:156`、`:181`、`:229`、`BT/rfc716-pre-migration-copy.test.ts:99`、`BT/rfc395-af1-cli-selection.test.ts:160`、`e2e/fixtures/epoch2-upgrade-start.ts:42` | 不改。不收参数的函数仍合类型；都只用于 SQLite |

### 4.2 账本

| 文件 | 改什么 |
| --- | --- |
| `scripts/ci/backend-shared-pool.ts` | 用 `bun run sync:backend-pool` 写出，不手改。工作树里有别人没入库的用例时，加 `--tracked-only --include <两个新文件>`，写完看差异只有自己的行。只有 `rfc744-history-with-major.test.ts` 会被登记；要 PostgreSQL 的那个属于迁移档 |
| `scripts/ci/backend-shards.ts` | 迁移档名单加一条规则，只匹配 `rfc744-postgresql-older-binary-reopen.test.ts`；第二个新文件留在核心档 |
| `BT/architecture/rfc359-w5-t19f-test-engine-hardcoding.test.ts:69` | 第二个新文件直接建 SQLite 库的次数，加一行并写明理由 |
| `BT/architecture/rfc359-w5-postgresql-fake-runtime.test.ts:67` | 第一个新文件手写的连接池与连接替身的个数，加一行并写明理由 |
| `BT/architecture/rfc359-w5-t19d-coverage-parity.test.ts` | 第一个新文件多引用一次备份的预检与 PostgreSQL 的建表计划：`LogicalSource` 的 PostgreSQL 一侧 9/6 → 10/7，`schema/Plan` 的 34/19 → 35/20，观察名单里这两对跟着改 |

### 4.3 文档

| 位置 | 改什么 |
| --- | --- |
| `STATE.md` | 进行中的 RFC 加一条；完工后改 Done |
| `design/plan.md` | 索引加一行 |
| RFC-294 `plan.md` §9.3 的“改库要不要立一个版本多处改动” | 结果一列补上：PostgreSQL 的换回归 RFC-744。与 RFC-745 改同一格，后落地的一方补 |
| [RFC-395](../RFC-395-database-target-schema-rebuild/design.md) design `:451` | 句末注明 PostgreSQL 上由 RFC-744 兑现，原文不动 |
| [RFC-656](../RFC-656-table-owner-corrections/design.md) design `:77-80` | “PostgreSQL：旧二进制两种库都拒绝”注明升级过的那一种已由 RFC-744 改变 |
| `docs/crewstation-deployment.md:158` | 原句改后成立；补三条：旧版本不早于建库的那一个、PostgreSQL 大版本没有换过、旧版本期间不能做备份（`doctor` 一句只对单机成立，不写进这一份） |
| `docs/release-upgrade-rollback.md:39-47` | 发布门多了 PostgreSQL 的一段；有不是“只增加”的版本时该做什么 |
| `docs/release-upgrade-rollback.md:94-98` | 手动夜跑选了别的候选时，PostgreSQL 停在中间的一步记“不适用” |
| `docs/release-upgrade-rollback.md:368-370`、§3（`:374` 起） | 加一小节“同一格式内直接换回旧程序”的 PostgreSQL 部分（下面） |
| `docs/disaster-recovery.md:131-133` | 今天只说 SQLite；补一句 PostgreSQL 没有升级前拷贝，可以直接换回，指向上一条 |
| `docs/dev-gotchas.md:8596` | “当前支持 17”早已过期，改成 15～18。RFC-745 也列了这一处 |
| `docs/dev-gotchas.md:190` 起与 `:8592` 起 | 加一句：不是“只增加”的版本会让旧程序打不开升级过的库，推送后的 CI 会红；先经用户确认，再把用例、发布门和手册一起改。与 RFC-745 合写一处 |
| `RU/README.md` | 列出 `verify.ts` 对 PostgreSQL 用例多做的几步（design §3.2 第 1、2、4、5 步） |
| `docs/audit-backlog.md` | 见下 |

手册里“PostgreSQL 直接换回旧程序”要写明的前提与限制：

1. 换回的程序不早于 v0.20.0。
2. 换回的程序不早于建这个库的那一个：谁新装的、谁转换的、谁把备份恢复成新库的，就是谁。以后再升级，仍可以换回它。
3. 最近一次改库是由带有本 RFC 的程序做的。怎样看：跑下面的语句，`major` 等于服务器的大版本就可以；是空的，要等下一次改库。
4. 升级之后没有换过 PostgreSQL 大版本。换过就等下一次改库；等不及，用旧程序把升级之前的备份恢复到一个空库，要另建家目录（手册 §3f 第 4 条）。
5. 旧程序期间做不了备份，`agent-workflow doctor` 有一项失败（`PostgreSQL schema, migration history, or generation fence differs`）。这是预料之中的，库没有坏，换回新程序就好。要备份就在升级前先备好，或先换回新程序。
6. 新版本才有的功能，旧程序看不到，或当普通内容处理；没跑完的评测任务与检查试跑任务，先跑完或取消再换。［2026-12-29 补：图驱动研发数字人是例外，换回后接不了新任务，手册另加了第 7 条。］

第 3 条的语句（草案，实现时在真的库上跑过再写进手册）：

```sql
SELECT version, artifact_json::json -> 'postgresqlCatalog' ->> 'postgresqlMajor' AS major
FROM agent_workflow_meta.schema_history ORDER BY version DESC LIMIT 1;
```

`docs/audit-backlog.md` 今天没有关于这个缺口的条目，不用改旧的。新记两条，都不在本 RFC 里做：

1. SQLite 启动时为了取一个版本号，读回并解析全部版本行（`P/databaseProviderRuntime.ts:616-617`）；PostgreSQL 的同一处已由本 RFC 改掉。
2. 库里旧的版本行不清理。RFC-745 也要记这一条；PostgreSQL 上带目录的行现在约 3.6～4.1 MB。谁后落地谁补数字，只留一条。

`STATE.md`、`design/plan.md`、RFC-294 `plan.md` 与 `docs/audit-backlog.md` 常有别人未提交的修改：原样保留，提交前逐段核对差异。

## 5. 验证

写完全部代码与用例之后集中做一次，结果写进 design §7：

- **静态**：后端类型检查、`lint`（`--max-warnings 0`）、格式检查；`RU` 的文件另按发版工作流的命令过一遍 prettier 与 eslint。
- **用例**：design §5 的三组；`rfc395-`、`rfc370-`、`rfc349-`、`rfc213-`、`rfc716-` 里用到历史表的用例，SQLite 与 PostgreSQL 各一次。它们有的在迁移档，有的在核心档，按文件挑，不按档挑。
- **守卫全集**：`BT/architecture/` 整个目录，加三份语料守卫名单。
- **黄金语句**：全部录制用例，两种引擎；不应有任何重录。
- **版本文件**：`bun run scripts/schema-history.ts --check` 通过，`packages/backend/db/` 没有差异。
- **真的旧程序**（AC-8）：用真的 v0.20.1 与候选跑 `RU/verify.ts` 的 `postgresql` 用例；再跑一次 v0.20.0。第 4 步会第一次让旧程序碰到新程序跑出来的任务数据，若红在与目录无关的地方，先查清再定，不能删步骤了事。
  对照：用没有 T2 的候选跑同一段，应红，报 `catalog-artifact-missing`。
- **旧程序的 `doctor` 与备份**：用真的 v0.20.1 在升完的库与停在 25 的库上各跑一次，报错与 design §1.4 对照，不同就改手册与 proposal §4 第 5、15 条。
- **真的换大版本**（AC-10）：把升级过的库从 16 或 17 导出、导入 18，新程序启动并备份一次，v0.20.1 启动一次。门里只有一个大版本，这一项只能手工做，日常由用例第 1 组第 4 条守住。
- **补齐数字**：整张历史表的占用、多读一份历史的时间、升级那次启动的内存峰值，改前改后各量一次并留下日志；带 18 的目录的那一行的占用（起草时量到 569,714 字节）；发布门那一段的用时。起草时量过的几项日志没有留下，内存与用时没有量过。时间要在机器空闲时量。
- **种错的试验**：去掉 T3 的改动、接线不传大版本、加一个唯一索引的版本、从 `verifyCase` 删掉旧程序的一段，各证明有用例变红；种的错不入库。

## 6. 验收清单

2026-12-30 逐条核对。用例只写它在哪一组与名字：第 1 组是 `BT/rfc744-postgresql-older-binary-reopen.test.ts`（PostgreSQL），第 2 组是 `BT/rfc744-history-with-major.test.ts`（不需要 PostgreSQL），第 3 组是 `.github/scripts/release-upgrade.test.ts` 里名字带 RFC-744 的 14 条。
第 1、2 组（11 条与 15 条）在落地那次推送的主 CI run 52257233667 与之后的两次后端全量夜跑（run 52262893445、52486445011）里都跑过并通过。第 3 组主 CI 不跑，在两次发布升级夜跑（run 52352761146、52557096904）里跑过并通过。
收口时在 `d73839e8f` 的代码上又各跑一次，都通过：第 1 组在 Linux 容器里、PostgreSQL 17.12；第 2 组与第 3 组在 macOS 上。

- [x] AC-1：升级写的每一行都带服务器大版本的目录，单机与托管都是；用旧历史重跑迁移作业也成功。
  用例：第 1 组“a standalone upgrade stores the catalog of the server major with every new row”“a hosted migration Job does the same; the older slot serves, and its Job run again applies nothing”。代码：`P/databaseProviderRuntime.ts:786-793`、`packages/backend/src/bootstrap/persistenceSchema.ts:240`。
- [x] AC-2：停在每一个中间版本，旧程序都能打开；新装后再升级的库，建库的程序能打开。
  用例：第 1 组“the older program opens the database wherever the upgrade stopped, and the newer one finishes it”（21～29 逐版停下）“a database installed by a later program goes back to that program, not to one older still”（由版本 25 新装）。
- [x] AC-3：去掉行里的目录，旧程序报 `catalog-artifact-missing`。
  用例：第 1 组“negative control: without the catalog in the last row the older program refuses”。
- [x] AC-4：目录是别的大版本时，同版程序照常启动、备份的预检通过；旧程序报 `catalog-postgresql-major`，再改一次库后又能打开。
  用例：第 1 组“a server moved to another major: the same program opens and may back up, the older one is refused”“the next version applied after such a move lets the older program in again”。代码：`H/admission.ts:78-91`。
- [x] AC-5：没有目录的大版本，升级在写第一行之前失败，历史表与业务表不变。
  用例：第 1 组“a server major without catalogs is refused before the first write”（报 `catalog-postgresql-major: 19`，前后两次取的结构与逐表内容相同；只有问大版本的那一句由替身回答，其余照样发到真的库），第 2 组“a major without catalogs is refused by name”。
- [x] AC-6：SQLite、新装、转换写下的行都没有目录。
  用例：第 2 组“the rows an upgrade writes have no catalog, and the older program still opens the database”（SQLite），第 1 组“a fresh install and both conversions write a head without a catalog”（PostgreSQL）。
- [x] AC-7：没有版本要应用时，启动只查版本号。
  用例：第 1 组“a start with nothing to apply asks for the version number, reads its own row once and no lineage with catalogs”，第 2 组“rows, an empty table and no table”。代码：`H/apply.ts:52-59`。
- [x] AC-8：真的 v0.20.1 在真的 PostgreSQL 上，停在中间与升完都能用、没有丢东西，再换回新程序也正常；没有本 RFC 时变红。
  真实运行：两次发布升级夜跑（run 52352761146、52557096904）里，来源 v0.20.1 与 v0.20.0 的 `postgresql` 用例（Linux，PostgreSQL 16.16）每次都通过，design §3.2 的十三个断言名一个不少。没有本 RFC 时变红：design §7“真的旧程序”表的“对照”一行，报 `catalog-artifact-missing`。
- [x] AC-9：发布门与夜跑都有这一段，删掉后推送的 CI 有用例变红。
  夜跑见上一条。发布门跑同一份 `RU/verify.ts`（`.github/workflows/release.yml:198-199`，`--selection gate`；PostgreSQL 16 在同一文件的 `:133`），照它自己的选择函数算，门里有这一段的是来源 v0.20.1 的 `postgresql` 一例。落地之后还没有发过版，所以还没有一次真的发布走过它。
  没有中间版本可停时记 `postgresql-halfway:not-applicable`，不会记成停过：第 3 组“RFC-744: the recorded assertions name both schema versions, or that there was only one”“RFC-744: a passed case must have recorded every check of the steps that apply to it”。
  删掉就变红：第 2 组“half-way before the candidate first starts, fully upgraded after doctor”。收口时把 `verifyCase` 里的两处调用各删一次试过（没有入库），第 2 组每次都只有这一条变红。
- [x] AC-10：真的换过一次大版本，结果入档。
  结果在 design §7：“真的旧程序”表的“换大版本：升完的库从 16 导出、导入 18.7”一行，与“实现门补跑的”表的“手工：升完的库从 17 导出、导入 18.7”一行。新程序照常启动，v0.20.1 报 `catalog-postgresql-major`。
- [x] AC-11：黄金语句、版本文件、种子、映射预言都没有改动。
  `759fc4a26` 没有动 `packages/backend/db/`（版本文件）与 `BT/fixtures/`（黄金语句的录制、发布升级的种子与映射预言）。`schema-history.ts --check` 在主 CI run 52257233667 的“Static checks”作业里通过，收口时又跑过一次，也通过。黄金语句的 16 个用例文件在后端全量夜跑 run 52262893445 里两种引擎都通过。
- [x] AC-12：手册写明做法、前提与限制，含备份与 `doctor`。
  `docs/release-upgrade-rollback.md` §3f 的 PostgreSQL 一段（六条前提与限制、怎样查目录、哪些实跑过），`docs/crewstation-deployment.md` 的“回退”，`docs/disaster-recovery.md` §1.3 的末尾。收口时把 §3f 引的九种报错同实跑的日志逐个对过，都有；结果在 design §7。
- [x] AC-13：0021 起的版本都是“只增加”的，推送后的 CI 有用例锁住。
  用例：第 2 组“the older program can open a database upgraded to any of them”“negative control: a unique index is reported with what to do, a plain one is not”。第 2 组在核心档，主 CI run 52257233667 里在分片 3/4。
