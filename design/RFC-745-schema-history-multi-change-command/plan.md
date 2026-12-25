# RFC-745 实施计划

路径约定同 [design](./design.md)：`P` = `packages/backend/src/platform/persistence`，`H` = `P/schema/history`，`BT` = `packages/backend/tests`，`RU` = `scripts/release-upgrade`。

## 1. 前置

- 设计门已过，意见已折入三份文档（[design §9](./design.md)）。
- 用户确认 [proposal](./proposal.md) §4 里“已告知用户”为“否”的十条与 §5 的两条收缩。其中第 3 条的 `--dry-run`、第 5 条、第 13 条可以单独不要，去掉时删对应的用例与 AC-4、AC-7、AC-10 里的那一句。**确认之前不改代码。**
- 不必等 RFC-744。两份 RFC 可能都改 `RU/verify.ts`、`docs/disaster-recovery.md` 与 `docs/release-upgrade-rollback.md`，后落地的一方对着先落地的调和，不覆盖。

一个 RFC，全部实现与用例写完之后集中验证一次。

## 2. 任务

| 编号 | 内容 | 依赖 | 做完的样子 |
| --- | --- | --- | --- |
| **RFC-745-T1** | 三件套；登记 `design/plan.md` 索引与 `STATE.md`；设计门；用户确认 | — | §1 的前两条满足 |
| **RFC-745-T2** | 写盘函数（design §3.6）：新文件 `H/artifactFiles.ts`；`writeHistoryArtifacts` 改用它；用例 | T1 | `--append` 与 `--baseline` 写出的内容不变，出错不留残件 |
| **RFC-745-T3** | 拆分（design §3.1～§3.5）：新文件 `scripts/lib/schemaHistoryBatch.ts`，推出改动、排次序、算中间版本、两组拒绝、旧备份的折叠检查；用例第 1、3 组 | T1 | 真实历史与合成的一批都拆得准 |
| **RFC-745-T4** | 命令入口（design §2）：`scripts/schema-history.ts` 的 `--append-batch`、`--dry-run`、结尾的提示；用法文字提成 `H/artifacts.ts` 的常量；用例第 2 组 | T2、T3 | 一条命令写出多个版本 |
| **RFC-745-T5** | 两种引擎真的执行的用例（第 4 组） | T3 | 用例写完 |
| **RFC-745-T6** | 发布门的一步（design §4）：`RU/verify.ts`、`RU/lib/client.ts`；用例第 5 组 | T1 | `sqlite` 变体多出“直接打开” |
| **RFC-745-T7** | 账本与文档（§4.2、§4.3），两条积压 | T2～T6 | 文档与代码一致 |
| **RFC-745-T8** | 集中验证（§5），种错的试验；结果写进 design §7 | T7 | 全绿或逐条归因 |
| **RFC-745-T9** | 实现门（独立只读检视，只审功能），修发现并复验 | T8 | 结论写进 design §9 |
| **RFC-745-T10** | 发布，按确切提交跟踪 CI；看下一次发布升级夜跑里三个系统的新步骤；索引与 `STATE.md` 标 Done | T9 | CI 与夜跑都有结论 |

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

其余旧用例不改。特别是这几份一字不改仍要通过：`BT/rfc395-r2-artifacts.test.ts`、`BT/rfc395-a3-embedded-history.test.ts`、`BT/rfc401-epoch2-history-bridge.test.ts`、`BT/rfc656-table-owner-corrections-boundary.test.ts`、`BT/rfc629-backend-cold-start-and-cache.test.ts`、`BT/rfc705-ci-wave5-consolidation.test.ts`。

### 4.2 账本

| 文件 | 改什么 |
| --- | --- |
| `scripts/ci/backend-shared-pool.ts` | 用 `bun run sync:backend-pool` 写出，不手改。工作树里有别人没入库的用例时，加 `--tracked-only --include <三个新文件>`，写完看差异只有自己的行 |
| `scripts/ci/backend-shards.ts` | 迁移档名单加一条 `rfc745-` 的规则 |
| `scripts/ci/classify-ci-changes.ts:122` | 旁边加 `scripts/lib/schemaHistoryBatch.ts`，单改它也跑完整一档 |
| `BT/helpers/backendBatchPurityAnalyzer.ts:106-112` 与四处匹配 | 认得新的写盘函数（design §8）。先改它，再重算共享池 |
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
| `docs/disaster-recovery.md:131-136` | 加“直接换回”的做法与限制（下面）。`:135` 说换回旧程序后 `backup` “照样写出一份完整备份”，补明只对“恢复拷贝之后换回”成立 |
| `docs/disaster-recovery.md:353-355` | “只新增整表或索引”已过期，补上加列与改 owner |
| `docs/release-upgrade-rollback.md:39-47` | 发布门多了一步；引入非只扩展版本时该做什么；用时补一行夜跑的数（design §4.5） |
| `RU/README.md` | 新写一小节，列出 `verify.ts` 对 SQLite 用例依次做什么 |
| `BT/fixtures/release-upgrade/seeds/README.md:26-29` | “0021～0024 之外每版都是加一张表”漏了 0025 与 0029 两条加列 |

`docs/disaster-recovery.md` 要写明的限制：

1. 只限 SQLite。
2. 升级之前，这个库就由 v0.20.0 或更新的发布版打开并使用过。新程序全新安装的库不行；从 v0.19.2 或更早的版本直接升到新版的库也不行，只能恢复升级前拷贝、换回原来的程序。
3. 换回的程序不能早于升级前用的那一个。
4. 升级后写的数据仍在库里，但只有新版才有的功能，旧程序看不到，或当普通内容处理；换回新程序后这些功能是否完整，没有逐个核过。
5. 没跑完的评测任务与检查试跑任务，先跑完或取消再换：旧程序会把它们当普通任务。
6. 旧程序期间做不了备份。要备份就先换回新程序，或在升级前备好。
7. 有没做完的恢复时，先续完或退回再换（同一文件 `:320-322` 已有这条）。
8. 拿不准时，用升级前拷贝的那条路。

**另记 `docs/audit-backlog.md` 两条**（今天没有相关条目；都不在本 RFC 里做）：

1. `--append` 会收下几种让旧 PostgreSQL 备份恢复不进来的改动：已有的表换次序（与加表、加列或加索引一起时）、新列的默认值是表达式、新表的处置不是“保留”、只改保留策略或改 owner 时顺带改它。这几种都没有提示。真实历史里没有出现过。
2. 库里旧的版本行没有清理，每行约 2.5 MB，升级时每应用一版都要重新核对全部旧行。要做的话先定往回支持几个发布版，并改升级矩阵“每一版都有收据”的核对。

`docs/audit-backlog.md`、`STATE.md` 与 RFC-294 `plan.md` 起草时有别人未提交的修改：原样保留，提交前逐段核对差异。

## 5. 验证

写完全部代码与用例之后集中做一次，结果写进 design §7：

- **静态**：后端类型检查；`lint`（`--max-warnings 0`）；格式检查；`scripts/schema-history.ts --check`。
- **后端**：新的三个用例文件与 §4.1 列出的全部旧用例；第 4 组与 `rfc395-r2-target-history` 在 SQLite 与 PostgreSQL 上各一次。
- **守卫**：`BT/architecture/` 整个目录，加三份语料守卫名单。
- **发布工具**：`bun test ./.github/scripts/release-upgrade.test.ts`；`release.yml` 里的两条风格检查命令。
- **真的跑**：用公开的 v0.20.1 与本次构建的候选跑 `RU/verify.ts` 的 `sqlite` 变体一次，看断言齐全、用时多少；种一个加唯一索引的版本再跑一次，看它变红。都在仓库外的副本里做。
- **种回缺陷**：中间版本一律用最终的模块清单；安装数据不跟着表走；次序不看外键；写盘出错不清理；`verifyCase` 不调用“直接打开”。每种都要有用例变红。
- **命令走一遍**：在一个副本里加两张表、一列，跑 `--dry-run`、`--append-batch`、对一个 PostgreSQL 大版本跑 `--catalog`，再跑 `--check`。另一个副本里把同样三处逐处 `--append`，对同一个大版本跑 `--catalog`；两边全部文件（含目录文件）逐字节相同。其余三个大版本不跑，理由见 design §3.4。

## 6. 验收清单

- [ ] AC-1：真实历史 0001 起每一版拆得准。
- [ ] AC-2：批量写出的三种文件与逐处追加的相同，只有一处时也相同。
- [ ] AC-3：次序排得对。
- [ ] AC-4：`--dry-run` 不写文件、不连 PostgreSQL，正式跑会拒绝的它同样拒绝。
- [ ] AC-5：每种拒绝有用例，写明怎么办，目录前后相同，两处问题一次报全。
- [ ] AC-6：接受的每一批，旧 PostgreSQL 备份折得过去。
- [ ] AC-7：写盘全成或全不成，三条命令用同一个写盘函数。
- [ ] AC-8：两种引擎真的执行，物理结构相同，停在中间能继续。
- [ ] AC-9：批前的程序接纳整批与中间状态的 SQLite 库。
- [ ] AC-10：0021 起都是只扩展的，新表的外键跟着删或置空，有用例锁住，两个负对照会红。
- [ ] AC-11：真的 v0.20.1 与候选跑过，新的一步与恢复拷贝的一步都通过；有常设用例看住这一步被调用。
- [ ] AC-12：种一个唯一索引的版本，新的一步变红。
- [ ] AC-13：`--check` 与既有行为不变，旧用例不改。
- [ ] AC-14：文档与代码一致。
