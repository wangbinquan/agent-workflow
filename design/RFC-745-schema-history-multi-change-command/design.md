# RFC-745 设计

**路径约定**：`P` = `packages/backend/src/platform/persistence`，`S` = `P/schema`，`H` = `P/schema/history`，`E2` = `packages/backend/db/schema-history/epoch2`，`BT` = `packages/backend/tests`，`RU` = `scripts/release-upgrade`；其余从仓库根写起。
行号以提交 `5db8247e9` 为准。

**证据怎样标**：不标的都是读源码得到的。“算过”是用临时脚本调用仓库的纯函数算出来的，没有起数据库服务。“跑过”是真的程序启动过。“推断”是由源码推出、没有跑。TypeScript 都是草案，没有编译过。

## 0. 与 RFC-294 对齐

### 0.1 落在哪里

| 改动 | 归属 | 层 | 位置 |
| --- | --- | --- | --- |
| 写版本文件，全成或全不成 | platform（持久化） | 平台的文件读写 | 新文件 `H/artifactFiles.ts`，由 `H/artifacts.ts` 使用 |
| 推出改动、排次序、算中间版本 | 仓库工具 | 不进产品程序 | 新文件 `scripts/lib/schemaHistoryBatch.ts` |
| 命令的参数与输出 | 仓库工具 | 不进产品程序 | `scripts/schema-history.ts` |
| 发布门的一步 | 发布工具 | 不进产品程序 | `RU/verify.ts`、`RU/lib/client.ts` |

依据：迁移编号与启动时的结构准入由 `platform/persistence` 统一（`design/RFC-294-backend-layered-target-architecture/design.md:796`）。本 RFC 不涉及任何业务模块、公开合同、跨模块引用与装配。

拆分的代码不放进 `H`：产品程序用不到它，而守卫 `unreachable-production-files` 只从程序入口顺着引用找，不看 `scripts/`（`BT/architecture/rfc294Gates.ts:1105-1124`、`:1201-1205`；语料见 `BT/architecture/rfc376-structural-guards.test.ts:57-73`），上限是 0（`architecture/counts.json:165`）。放进 `packages/backend/src` 会直接变红。`H/artifactFiles.ts` 经 `H/artifacts.ts` 到得了，可以留在 `H`。

### 0.2 承担的演进与留下的债

**承担**：RFC-294 plan §9.3 的一行，“改库要不要立一个版本多处改动”。答案是不放宽规则，只把手工拆分变成命令。

**留下**：

- 版本数带来的成本都还在：每版约 7 MB 仓库文件、库里每版一行、每版一份种子、升级时反复核对旧行。
- 今天的 `--append` 会收几种让旧 PostgreSQL 备份恢复不进来的改动（§3.5 末尾）。本 RFC 不改它，另记积压。
- 库里旧版本行的删减，没有立项。

### 0.3 偏离

没有偏离。规则“一个版本一处改动”（RFC-294 `proposal.md:458`）没有放宽。

## 1. 今天的代码

### 1.1 一个版本怎样产生

1. 作者改模块的表声明，声明由 `packages/backend/src/bootstrap/persistenceSchema.ts` 汇成一份登记表。
2. 运行 `bun run scripts/schema-history.ts --append <种类> <名字>`。入口在 `scripts/schema-history.ts:18-58`，转给 `runSchemaHistoryCommand`（`H/artifacts.ts:306-331`）。
3. `appendSchemaHistory`（`H/artifacts.ts:286-305`）读出整条历史，用 `deriveSchemaEdge` 比较最后一版与当前声明。不恰好是一处就报 `ambiguous-diff`（`H/edgeDiff.ts:18-20`、`:108-226`）。
4. `createHistoryVersion`（`H/compiler.ts:169-235`）生成合同，并为两种引擎各生成一份计划：`head` 是从空库建到这一版的语句，`statements` 是从上一版升上来的语句。
5. `writeHistoryArtifacts`（`H/artifacts.ts:249-276`）校验整条链，然后逐个写三个文件（`:273-274`）。第二个文件写失败时，第一个会留下。
6. 作者用四个 PostgreSQL 大版本（15～18）各跑一次 `--catalog`，补齐每个版本的目录文件（`:358-391`）。
7. 合同文件过 prettier；写一份升级种子；跑 `--check`（`:315-321`）。CI 也跑它（`.github/workflows/ci-work.yml:1250`）。

每个版本 7 个文件。0030 的 7 个合计 7,043,081 字节；31 个版本共 217 个文件、208,754,992 字节。

### 1.2 为什么一次只能一处

- 一条改动只认一张变化的表（`H/edgeDiff.ts:149-153`），加列与加索引还要求恰好多一项（`:35-42`、`:160`、`:187`）。
- 旧程序打开更新的 SQLite 库时，从库里读出每个版本的行，用自己的代码把改动重推一遍，还要求每条都是只扩展的（`H/admission.ts:22-54`、`:132-157`）。它读的是库里的行，不读仓库文件。
- 判断用的 `edgeDiff.ts`、`admission.ts`、`types.ts` 在 v0.19.3、v0.20.0、v0.20.1 与本基线之间没有差别。比物理结构用到的 `catalog.ts` 相对这三个发布版只删了没人用的导出，`meta.ts`、`catalogModel.ts` 没有差别。

### 1.3 跑过的一次：真的 v0.20.1 打开升级后的库

2026-12-25，macOS arm64。旧程序是公开的 v0.20.1；新程序是夜跑 51803102893 的候选，构建自 `bea8fd8be`，与本基线只差一个纯文档提交。那次夜跑的总结论是失败，失败的是 `Verify windows-latest` 一格；候选的构建是成功的。

| 步骤 | 结果 |
| --- | --- |
| 旧程序新装，建一个代理 | 库里一行：0020 |
| 换新程序启动，再建一个代理 | 库里 11 行：0020～0030 |
| **换回旧程序直接启动** | 正常；升级后建的代理也在；能再建一个 |
| 旧程序做备份（接口与命令行各一次） | 都失败，命令行报 `SQLite source table roster does not match the RFC-349 schema contract` |
| 再换回新程序 | 正常；代理都在；备份正常 |
| 对照：新程序全新安装的库，旧程序打开 | 拒绝：`schema-history binary-contract-mismatch: 30` |

备份失败的原因在 `P/sqliteLogicalSource.ts:153-163`：表名要与自己的合同逐个相同，升级里加了表就不同。

没有跑过的：Linux、Windows、v0.20.0、带任务与评审的库、停在中间版本的库。前四项由 §4 的发布门与夜跑补上，最后一项由 §7 的用例补上。

## 2. 命令

```
bun run scripts/schema-history.ts --append-batch <名字前缀> [--dry-run] [--postgresql-url-env <变量>]
```

- 改动由命令推出来：比较最后一版的合同与当前声明。作者不用另写一份。
- `--dry-run` 只把清单打印成 JSON，不写文件，不连 PostgreSQL，也不理会 `--postgresql-url-env`。它走完写盘之前的全部步骤，包括 §3.5 的两组检查。所以清单打得出来，就说明正式跑在这些检查上不会被拒绝。
- 次序与名字由命令定，没有改清单再交回去的参数。用户要的是最小版；要自己定名字或次序的那一处，用 `--append`。
- `--registry`、`--export`、`--directory` 照样可用；与 `--edge` 合用报 `usage`。
- 原来的 `--append` 保留：不属于四种的改动仍要用它。
- 用法文字今天写在 `H/artifacts.ts:330`。把它提成常量 `SCHEMA_HISTORY_USAGE`，加上新命令，`scripts/schema-history.ts` 分派新命令时参数不对也用这一份。

清单的形状如下，次序就是版本的次序，`edge` 与 `H/types.ts:22-29` 相同：

```json
[
  { "slug": "rfc900_parents", "edge": { "kind": "add-table", "tableId": "parents" } },
  { "slug": "rfc900_tasks_note", "edge": { "kind": "add-column", "tableId": "tasks", "column": "note" } }
]
```

名字：

| 改动 | 名字 |
| --- | --- |
| 加表 | `<前缀>_<表>` |
| 加列 | `<前缀>_<表>_<列>` |
| 加索引 | `<前缀>_<索引名>` |
| 改 owner | `<前缀>_<表>_owner` |

名字的写法规则沿用 `H/compiler.ts:177`。两个版本重名不拒绝：今天也不拒绝，文件名前面有版本号，不会撞。

写完之后，命令打印写出的文件，再列出剩下要做的事：四个 PostgreSQL 大版本各跑一次 `--catalog`、合同过 prettier、每版一份种子、新表的映射预言与计数。这些它都不代做：种子的期望值必须由人写（`CLAUDE.md:218`）。

环境里有 PostgreSQL 地址时，写完接着生成那一个大版本的目录，与今天的 `--append` 相同（`scripts/schema-history.ts:33-36`、`:61-79`）。目录生成失败时三种文件已经写好，重跑 `--catalog` 即可。

`--dry-run` 在读 PostgreSQL 地址（`:33-38`）之前就分出去，也不走末尾那句 `registry head and artifacts match`（`:94-96`），否则输出不是纯 JSON。

## 3. 怎样拆

### 3.1 接口

```ts
// scripts/lib/schemaHistoryBatch.ts —— 只有 scripts/schema-history.ts 与用例引用
export interface BatchChange { readonly slug: string; readonly edge: SchemaEdge }

/** 推出改动并排好次序；有不能拆的，一次抛出全部。 */
export function deriveSchemaBatch(
  registry: SchemaRegistry, previous: HistoryVersion, slugPrefix: string,
): readonly BatchChange[]

/** 逐版生成，返回 K 个版本。最后一版直接用当前声明。 */
export function splitSchemaBatch(
  registry: SchemaRegistry, previous: HistoryVersion, changes: readonly BatchChange[],
): readonly HistoryVersion[]

/** 上面两步，加整链校验与旧备份的折叠检查；不写盘。--dry-run 到这里为止。 */
export function planSchemaHistoryBatch(input: {
  readonly directory: string; readonly registry: SchemaRegistry; readonly slugPrefix: string
}): { readonly changes: readonly BatchChange[]; readonly versions: readonly HistoryVersion[] }

/** 上面一步，加写盘。返回写出的文件。 */
export function appendSchemaHistoryBatch(input: { /* 同上 */ }): readonly string[]
```

`packages/backend/src` 里没有代码引用这个文件，所以批量命令不会进产品程序。分派写在 `scripts/schema-history.ts`。

数据流：当前声明与最后一版 → 推出改动并排次序 → 逐版生成 → 校验整条链 → 检查旧备份能不能折过去 → 一次写盘。写盘之前的每一步都在内存里。

### 3.2 次序

1. **新表**。被外键指向的新表在前。指向自己或指向已有的表不影响次序。没有先后关系时，按声明里的表序。
2. **新列**。按表序；同一张表内按列的次序。列只能接在末尾，所以同一张表的列不能换次序（`H/edgeDiff.ts:169-182`）。
3. **非唯一索引**。放在列后面，因为索引可能用到新列。
4. **改 owner**。

依据：每个中间状态里，外键指向的表要在（`S/registry.ts:184-190`），索引用到的列要在（`:153-155`）。

真实历史按交付分成 7 组让命令自己排：RFC-401（0001～0002）、602（0003～0012）、616（0013～0014）、633（0015～0020）、656（0021～0024）、702 与 703 合为一组（0025～0029）、731（0030）。5 组与当时手工的次序相同；602 与“702 与 703”两组次序不同，结尾的合同相同（算过）。旧版本不会被重写。

### 3.3 中间版本怎样算

规则：**第 i 版的声明 = 当前声明，去掉还没轮到的改动**。最后一版直接用当前声明，所以它一定等于当前声明。

| 还没轮到的改动 | 怎样去掉 |
| --- | --- |
| 加表 | 这张表不出现 |
| 加列、加索引 | 从那张表里去掉这一列、这一条索引 |
| 改 owner | owner、保留策略、迁移策略、外键的 `lifecycle` 取上一版的；表回到旧 owner 名下原来的位置 |

合同里除了表，还有一份模块清单（`S/contract.ts:13-21`）。它要跟着中间状态走：

- **新模块**随它的第一张表出现；声明里已经没有的模块，留到它最后一张表搬走为止。后一半没有真实样本（0001～0030 的模块清单只增不减，0001 与 0030 各加一个），由 §7 第 1 组的合成用例看住。如果每个中间版本都用最终的清单，真实历史里只有 0030 对得上，因为 0030 带进了一个新模块。
- **唯一性的空值规则**（`indexUniqueNulls`、`columnUniqueNulls`）只留所指的表已经在这个模块名下的；还没搬走的表，规则取上一版的，先后也取上一版的。否则登记表报错（`S/registry.ts:42-71`）。
- **安装数据**（`seeds`）同样跟着表走。表还没搬、安装数据已经在新模块里，会报 `RFC-395 invalid seed table`（`S/seeds.ts:29-33`，算过）。今天有安装数据的表有三张：`users`、`auth_login_policy` 与 `committed_event_family_cutovers`（4 行，`packages/backend/src/platform/committed-events/infrastructure/persistence/schema.ts:223-226`）。

模块与表自己的 `version` 数字如果变了，随第一版带入。改动的比较不看它（`H/edgeDiff.ts:21-24`），今天的 `--append` 也是这样；旧备份能折过去（算过）。

在**声明**这一层算，不在合同这一层算。这样每个中间版本都走原来的 `createHistoryVersion`。从合同还原声明的 `registryFromContract` 会清空 `columnUniqueNulls`（`S/contract.ts:49-53`），拿它再编译，合同的摘要会变，不能用。

### 3.4 拆得准不准

都是算过的。临时脚本没有入库，设计门也没有复算；入库的证明是 §7 第 1、2 组用例。

| 输入 | 比较 | 结果 |
| --- | --- | --- |
| 0000、当前声明、0001～0030 的改动与名字 | 两份计划与仓库文件逐字节；合同排版后逐字节 | 30/30 |
| 在 0030 上造的 8 处：三张新表（一张指向自己、一张的声明在它引用的表之前、一张属于新模块）、两列、两条索引（一条带条件，都用到新列）、一次改 owner | 与手写的 8 份声明逐版 `--append` 的三种文件逐字节 | 8/8 |
| 上面 8 处 | 整链校验；旧备份从 0030 折到最后一版；内存 SQLite 逐版升级后新旧程序都接纳 | 都通过 |

四份 PostgreSQL 目录没有生成过。它们只由计划的 `head`、元数据表的声明与服务器决定（`H/catalog.ts:69-102`），计划逐字节相同，目录就相同——这是推断。AC-8 的用例比的是物理结构，不比目录文件；目录由 plan §5“命令走一遍”在一个大版本上比：批量写出的与逐处追加的各生成一次，逐字节相同。另外三个大版本仍靠这条推断。

### 3.5 拒绝

沿用 `SchemaHistoryError(code, message)`（`H/types.ts:92-100`），打印成 `schema-history <code>: <message>`。

推导阶段一次报出全部问题。报错只有一个代号，所以“不能拆”的全部用 `batch-unsupported`；`batch-empty` 只在一处问题都没有时出现，两者不会同时出现。文字的第一行是问题的条数，之后一处一行，按声明里的表序排，少掉的表在最后。每行写明是哪张表、哪一处，再写怎么办。

只要有一行的办法是单独用 `--append`，末尾就加一行，因为 `--append` 一次只认一处（`H/edgeDiff.ts:149-153`），别的改动还在时它会报 `ambiguous-diff`：

`--append takes one change at a time: remove every other change from the declarations, run it, then put them back and rerun --append-batch`

**第一组：推导时就看得出来**

| 代号 | 情形 | 哪一处 | 怎么办 |
| --- | --- | --- | --- |
| `batch-empty` | 没有差异 | `the declared schema equals version 00NN`（最后一版的编号） | `nothing to append` |
| `batch-empty` | 只有版本号或模块清单变了，表没有变 | `only version numbers or the contribution list changed` | `no change kind records that alone; append it together with a table change` |
| `batch-unsupported` | 库结构的纪元或合同格式的版本不同（`H/edgeDiff.ts:121-122`） | `schema epoch or contract version changed` | `no change kind records that; restore it` |
| 同上 | 少了一张表 | `table <t> was removed` | `append retire-table on its own` |
| 同上 | 已有的列变了或少了 | `column <t>.<c> changed (<字段>)` / `was removed` | `append rebuild-table on its own` |
| 同上 | 新列不在末尾 | `column <t>.<c> is not last` | `declare it after the existing columns` |
| 同上 | 新列是主键或唯一 | `column <t>.<c> is a key or unique` | `append rebuild-table on its own` |
| 同上 | 新列必填，没有默认值，或默认值就是空（`H/edgeDiff.ts:165-166`） | `column <t>.<c> is required and has no default` | `make it nullable or give it a literal default` |
| 同上 | 已有的表多了、少了或变了外键 | `foreign key <t>.<n> was added / removed / changed` | 多了：`append add-fk on its own`；少了或变了：`append rebuild-table on its own` |
| 同上 | 已有的表多了、少了或变了 CHECK | `check <t>.<n> was added / removed / changed` | 名字没变：`append replace-check on its own`；其余：`append rebuild-table on its own` |
| 同上 | 新的唯一索引 | `unique index <t>.<n> is not extend-only` | `append add-index on its own` |
| 同上 | 已有的索引变了或少了 | `index <t>.<n> changed / was removed` | `append rebuild-table on its own` |
| 同上 | 已有的表、索引、外键或 CHECK 只是换了次序 | `<表 / 索引 / …> changed order: <名字>` | `keep the recorded order` |
| 同上 | 已有的表的安装数据变了 | `install seeds of <t> changed` | `append seed-delta on its own` |
| 同上 | 新表自带安装数据 | `new table <t> declares install seeds` | `append the table without them first, then seed-delta` |
| 同上 | 已有的表其余的字段变了（主键、迁移键、表级唯一、行规则、声明里的符号名），owner 变没变都算 | `table <t> changed in <字段>` | `append rebuild-table on its own` |
| 同上 | 只改了保留策略、迁移策略或外键的 `lifecycle`，owner 没变 | `table <t> changed in <字段> without an owner change` | `append owner-metadata on its own; older PostgreSQL backups then stop restoring` |
| 同上 | 新表互相引用 | `new tables reference each other: <a>, <b>` | `leave one foreign key out, then append add-fk on its own` |

办法里的 `rebuild-table`、`add-fk`、`seed-delta`、`retire-table`、`replace-check` 与唯一索引都不是只扩展的，出了这样的版本，旧程序就不能直接打开升级后的库（§4.4）。命令在这些行后面加 `(not extend-only)`。

**第二组：生成与检查时才看得出来**

每条都带版本号与那一版的改动，指得出是哪张表、哪一列。`batch-invalid-step` 遇到第一处就停，因为后面的版本接在它后面算；`batch-bridge` 每一版各自与下一版比，所以把折不过的全部列出来。

| 代号 | 情形 | 文字 |
| --- | --- | --- |
| `batch-invalid-step` | 某个中间版本不是合法的声明 | `version 00NN (<名字>, <种类> <表.列>) would not be a valid schema: <原错误>; declare what it depends on first, or append this change on its own` |
| `batch-bridge` | 旧的 PostgreSQL 备份折不过某一版 | `version 00NN (<名字>) would stop older PostgreSQL backups from being restored: <原因与办法>` |
| `append-in-progress` | 临时目录已在（§3.6） | `<目录> exists: another run is active, or one was killed; see <文档>` |
| `baseline-missing`（已有） | 历史目录是空的 | `run --baseline first` |
| `slug`（已有） | 名字写法不合规 | `<名字>`；换前缀，表名或列名本身不合规时那一处改用 `--append` |
| `usage`（已有） | 参数不对 | 用法行加上新命令 |
| `immutable-artifact`（已有） | 目标文件已在 | `<文件名前半段>` |

`batch-bridge` 的原错误是一句固定的 `historical row, codec, key or disposition changed`（`P/postgresqlMigrationSequence.ts:256-262`、`:289-296`、`:305`），看不出是哪里，所以由命令按那一版的改动写原因与办法：

| 改动 | 文字 |
| --- | --- |
| 加列，默认值是表达式 | `column <t>.<c> has an expression default; use a literal default, or make it nullable without one` |
| 改 owner，同时改了别的 | `table <t> also changed <字段>; change only the owner` |
| 加表，处置不是“保留” | `new table <t> declares migrationPolicy <值>; declare KEEP` |
| 其他 | 那一版的改动加原错误 |

几点说明：

- **换次序为什么拒绝，两种理由**。
  - **表**：`--append` 出加表、加列、加索引时，会把别的表换了次序一起默默收下（只换表序、没有别的改动时，每一种都不收）；而旧备份恢复时逐表按次序比（`P/postgresqlMigrationSequence.ts:148-165`、`:299-305`），收下之后就恢复不进来。表序的比较要先去掉新表与改 owner 的表。
  - **索引、外键、CHECK**：换次序会让某个中间版本多出一处推不出来的差别（与新列同批时算过，报 `ambiguous-diff`）。今天只换它们的次序，`add-index`、`add-fk`、`replace-check` 都不收，只有 `rebuild-table` 收（`H/edgeDiff.ts:185-210`）；加一条索引时顺带换旧索引的次序会收下（`:35-42`），但不影响旧备份，恢复时不比索引（`P/postgresqlMigrationSequence.ts:52-55`）。
- **`batch-bridge` 不逐种判断**。直接拿恢复备份用的 `resolvePostgresqlAdditiveRowBridge`（`P/postgresqlMigrationSequence.ts:194-234`）把每一版折一遍，折不过就拒绝；上面那张表只用来写文字。今天会落到这里的有：新列的默认值是表达式，必填或可空都算（`:114-123`）；改 owner 时顺带改了保留策略、迁移策略或外键的 `lifecycle`（`:251-283`）；新表的处置不是“保留”（`:176`）。
  最后一种今天没有：256 张表都是 `KEEP`。但写得出来，`table()` 接受 `migrationPolicy`，写了就盖过缺省值（`S/dsl.ts:120-124`、`:148-155`），类型也允许另外两种（`S/contractTypes.ts:233`）。
  要折的只有上一版到新的最后一版这一段，不必带上整条历史。
- **`batch-invalid-step` 的一个例子**：一次加“内容引用”列和它配套的字节列，引用列写在前面。第一个中间版本里字节列还没有，登记表不收（`S/registry.ts:90-98`）。把字节列写在前面即可。
- **`immutable-artifact` 从命令走不到**。命令先读目录：只有计划而没有合同，先报 `artifact-set`；只有合同，先报 `artifact-missing`（`H/artifacts.ts:136-155`、`:195`）。保留它作写盘函数自己的检查，用例直接测那个函数。
- 今天的 `--append` 会收上面的换表序、表达式默认值、不是“保留”的新表、改 owner 时顺带改保留策略，以及只改保留策略。本 RFC 不动 `--append`，另记积压。

### 3.6 写盘：全成或全不成

新文件 `H/artifactFiles.ts` 只管一件事：把一组文件一次写进历史目录。`writeHistoryArtifacts`（单版）与批量命令都用它。

```ts
export interface HistoryFileOperations {
  readonly createDirectory: (path: string) => void   // 已在就抛错
  readonly write: (path: string, text: string) => void
  readonly rename: (from: string, to: string) => void
  readonly remove: (path: string) => void
}
export const diskHistoryFiles: HistoryFileOperations

/** files 的次序就是移进去的次序。返回写出的路径。 */
export function writeHistoryFiles(
  directory: string,
  files: readonly { readonly name: string; readonly text: string }[],
  operations: HistoryFileOperations,
): readonly string[]
```

`operations` 必填：两处调用都传 `diskHistoryFiles`，用例传会在指定的一步抛错的那一份。`writeHistoryArtifacts` 自己的参数不变。

1. 先查全部目标文件，有一个已在就报 `immutable-artifact`。
2. 在历史目录**旁边**新建临时目录：历史目录是 `epoch2` 时，它叫 `.epoch2.append-staging`，在 `packages/backend/db/schema-history/` 下。它已在就报 `append-in-progress`。
3. 全部内容写进临时目录。
4. 逐个改名移进历史目录：按版本从小到大，每版先合同、再两份计划。
5. 删掉临时目录。
6. 第 3、4 步出错：删掉这一次移进去的文件与临时目录，原有文件不碰，把原错误抛出。

临时目录不放在历史目录里面：打包程序会连子目录一起收（`scripts/build-binary.ts:116-131`、`:336`、`:373`），被杀后留下的临时文件会进产品程序，读取时再以 `artifact-set` 拒绝（`H/artifacts.ts:149-154`；这一串是推断）。放在旁边就收不到，又在同一个文件系统上，改名仍然可行。

批量命令不逐版调用 `writeHistoryArtifacts`，因为它每次都重读、重新校验整条历史（`H/artifacts.ts:253-254`）。

**进程在中途被杀**时来不及清理：

| 停在哪里 | 下次看到什么 |
| --- | --- |
| 写临时文件时 | 临时目录还在；再跑报 `append-in-progress`；`--check` 报 `registry-head-mismatch`，因为当前声明还没有版本记录 |
| 某版的合同已移进去、计划还没有 | `--check` 报 `artifact-missing` |
| 前几版完整 | `--check` 报 `registry-head-mismatch` |
| 全部移完、临时目录还没删 | `--check` 通过；再跑任何一条写文件的命令都报 `append-in-progress` |

处置：前三种删掉 `git status` 里这次新出现的版本文件与临时目录，重跑；最后一种只删临时目录。写进 `docs/dev-gotchas.md`。合同先移是为了让第二行只有一种报错；反过来会报 `artifact-set`。

临时目录不进 `.gitignore`：留下来的东西应当在 `git status` 里看得见。

## 4. 发布门：真的旧程序直接打开升级后的库

### 4.1 什么时候做

判断写成纯函数 `directOpenApplies`，放在 `RU/verify.ts`，三条都满足才做：

- 变体是 `sqlite`。`sqlite-no-sidecar` 与 `chain` 用的是同样的旧程序与新库，不重复。
- 来源登记了 epoch 2 的库结构。
- 来源不低于 v0.20.0（用 `compareTags`，`RU/lib/model.ts:136`）。

发布门的来源是七个固定的老版本加最新登记的一个（`RU/registry.ts:377-387`）。七个都是 epoch 1，所以门里恰好是最近的发布版，今天是 v0.20.1。`release.yml` 不用改：它按 `--selection gate` 跑（`.github/workflows/release.yml:192`）。

夜跑也走同一段代码：Linux 的分片覆盖全部登记版本，会一起验 v0.20.0；macOS 与 Windows 只跑 `gate` 集合（`.github/scripts/release-upgrade.ts:100-139`）。所以下一个发布版登记之后，v0.20.1 只在 Linux 夜跑里继续验。

### 4.2 做什么

位置在 `verifyCase` 的 `doctor` 之后（`RU/verify.ts:599-603`）、“恢复升级前拷贝”之前（`:604-637`）。恢复会换掉整个库，次序不能反。它在“有没有升级前拷贝”的判断之外：版本相同时没有拷贝（`:608-609`），这一步照做。

1. 候选还开着：用候选建一个代理，再取一份接口投影与缓存仓库的清单（`/api/cached-repos`，第 4 步的换算要用，现有的一次在 `:573`）。投影是现有的函数，把种子数据在接口上的样子记下来。
2. 停候选，**不恢复拷贝**，用旧程序启动同一个目录。
3. 旧程序读得到候选升级后跑完的任务（`newTaskId`，`:589`）和第 1 步的代理。
4. 用旧程序取投影，它看到的每个字段在候选那份里都有且相等（`assertProjectionEqual` 与 `applyDocumentedConversions`，`:83-111`、`:129-198`）。
5. 旧程序跑一个新任务到完成。
6. 停旧程序，再启动候选，确认第 5 步的任务还在。**候选留着不停**，接着走原来的恢复步骤：那一步自己会停它（`:617`）。

第 3 步不能省：投影只看种子建的资源与任务（`RU/lib/client.ts:636-637`、`:665`），光比投影证明不了“升级后写的内容还在”。

记下的断言：

| 断言 | 什么时候 |
| --- | --- |
| `direct-open:20->30` | 两个版本号不同。前一个是来源登记的 `epoch2.version`；后一个在第 2 步停下候选之后，从库里读 `aw_meta_schema_history` 的最大版本（库的位置用现有的 `recordingSqlitePath`，`RU/record.ts`） |
| `direct-open:same-schema` | 两个版本号相同。不拿“有没有升级前拷贝”来判断。这时证明不了“旧程序接纳新结构”，但仍能证明旧程序读得懂新程序写的数据 |
| `direct-open-new-data-visible`、`direct-open-projections-equal`、`direct-open-task-done`、`direct-open-returned` | 对应第 3～6 步 |

这一步写成 `RU/verify.ts` 里的函数 `verifyDirectOpen`，由 `verifyCase` 调用；断言名由纯函数 `directOpenLabel(来源版本, 库里版本)` 给出。旧程序与换回的候选各用自己的日志名，失败时在报错前加 `direct open:`，分得清是哪一步。

这一步失败时，同一个用例不再往下走，“恢复升级前拷贝”那一步这次就没有结果；修好之后重跑才看得到。

**不验备份**：已知会失败（§1.3）。

### 4.3 要跟着改的两个函数

- `captureProjections`（`RU/lib/client.ts:611-724`）：待评审、待回答的数量不够时会抛错（`:692-696`、`:712-716`），而走到这一步它们已经处理完了（`RU/verify.ts:585-588`）。加一个可选项关掉这两条，缺省仍抛。
- `runNewTask`（`:792-809`）：任务名写死为 `candidate-new-task`。加一个名字参数，旧程序建的任务另起名字，日志里分得清。

重启候选不会多写一份升级前拷贝：库已经在最新版本时直接返回（`backupOperations.ts:177-182`），所以后面取拷贝的一步不受影响。

### 4.4 候选里有非只扩展的版本

旧程序会以 `binary-contract-mismatch` 拒绝启动（`H/admission.ts:151-157`；启动时调用它的是 `P/sqlite/databaseClient.ts:426`），这一步变红，发布停在草稿。

这里不预先做“例外名单”。真要收缩时，由引入的那份 RFC 经用户确认后改这一步，写明从哪个来源起不保证，并改成断言旧程序以这个错误拒绝。

发版那天才知道太晚，所以另加一条用例：0021 起的每个版本都是只扩展的（§7 第 3 组）。

### 4.5 用时

新增一次旧程序启动、一次候选启动、两次投影、一个任务。§1.3 那次的库很小，旧程序打开用了 3.7 与 5.2 秒，候选再启动 4.0 秒。推断每个系统多 10～25 秒，没有量过。

发布门上限 60 分钟（`.github/workflows/release.yml:117`）。底数有两份：

| 哪一次 | 有没有“恢复升级前拷贝”一步 | Linux | macOS | Windows |
| --- | --- | --- | --- | --- |
| v0.20.1 发布，运行 47306795610 | 没有 | 29.2 分钟 | 13.7 分钟 | 24.7 分钟 |
| 夜跑 51803102893 | 有 | 分成 16 片，不能比 | 7.2 分钟 | 6.1 分钟，但 16 格里有 6 格一开始就失败，不能当底数 |

同一次夜跑里 v0.20.1 的 `sqlite` 一格用时是 Linux 33 秒、macOS 47 秒、Windows 59 秒，都含恢复拷贝。推断余量仍够，下次发布后看一次。

## 5. 改前改后对照

| 情形 | 今天 | 改后 |
| --- | --- | --- |
| 声明里多了两张表，跑 `--append add-table` | 拒绝，`ambiguous-diff` | 不变 |
| 同上，跑 `--append-batch` | 没有这条命令，报 `usage` | 写出两个版本，6 个文件 |
| 声明里多一张表、改一列 | — | 批量命令整批拒绝，不写文件 |
| 只有一处改动 | 用 `--append` | 两条命令都行，写出的文件相同 |
| `--append` 写第二个文件时磁盘满 | 留下第一个文件，之后每次读历史都报错 | 不留文件 |
| 升级 8 个版本，第 5 个失败（SQLite） | 停在第 4 个，下次接着做 | 不变 |
| 旧程序打开用批量命令出的版本升级过的库 | — | 与逐处追加的版本一样能打开，因为写进库的行相同（`H/apply.ts:136-146`） |
| 候选含非只扩展版本，发布 | 门通过 | 门不过 |

## 6. 失败模式，以及忘了改某处会怎样

| 失败 | 结果 |
| --- | --- |
| 两个人同时跑命令 | 后一个报 `append-in-progress`；若前一个刚写完，后一个的历史已经变了，按新的最后一版重新推 |
| 批量写完，忘了生成某个大版本的目录 | `BT/rfc395-a3-embedded-history.test.ts:48-57` 红，与今天相同 |
| 忘了写某一版的种子或映射预言 | 升级种子的覆盖检查红，与今天相同 |
| 加了表，忘了改两处表数、名册与映射 | `BT/backup.test.ts:176`、`BT/rfc349-postgresql-provider-backup.test.ts:254`、`packages/backend/src/bootstrap/targetSchemaRoster.json`、`BT/fixtures/release-upgrade/mapping-oracle.json` 各有用例会红，与今天相同；命令结尾的提示会列出它们 |
| 加了列或改了 owner，忘了登记 | `BT/rfc401-epoch2-history-bridge.test.ts:65-85` 红，与今天相同 |
| 以后多了一种只扩展的改动，忘了教批量命令 | 批量命令把它当作不支持而拒绝，不会拆错；`--append` 仍可用 |
| 以后表的声明多了一个字段，拆分没有处理 | 已有的表上变了这个字段：报 `table <t> changed in <字段>`。改 owner 时要取旧值的字段漏了：中间版本推不出那条改动，报 `batch-invalid-step` |
| 以后合同的模块清单多了一项，拆分没有处理 | “真实历史拆分准确”的用例在用到它的第一个版本红；用到之前看不出来 |
| 新表的外键指向旧表，父行删除时的处理没有写 | 缺省是 `no action`（`S/dsl.ts:201`），旧程序打开库后外键检查是开着的（`P/sqlite/databaseClient.ts:427`）。新程序写过子行之后，旧程序删那条父行会失败（推断）。启动检查不看外键（`H/edgeDiff.ts:229-231`），发布门只建、只跑、不删，也看不见。所以由 §7 第 3 组的用例看住 |
| 一批里给同一张表加两列 | SQLite 重建这张表两次，与手工出两版相同；大表要多久没有量过 |

旧程序运行期间写的内容，在只有新版本才有的表里不会有对应的记录。发布门只验任务与代理还在；新程序换回来之后怎样对待这些记录，本 RFC 没有逐个功能核过。

已知的一例：`tasks.execution_purpose` 是 0025 才加的，v0.20.x 不认识它。新程序跑评测与检查试跑任务时用冻结的评审（`packages/backend/src/modules/task-execution/engine/task/runTask.ts:60-66`），查子任务时也只取正式任务（`packages/backend/src/modules/task-execution/infrastructure/processTaskFacts.ts:391`）。这两种任务没跑完就换回，旧程序会把它们当普通任务，这是推断。手册写明先跑完或取消（plan §4.3）。

## 7. 测试

代码与用例全部写完之后集中跑一次（plan §5）。

**第 1 组：拆分**，新文件 `BT/rfc745-schema-history-split.test.ts`

- 真实历史：0001 起每一版重算，两份计划与仓库文件逐字节相同，合同排版后相同。**一开始就分组写成多个用例**：整段在本机要 2.8～3.5 秒，单例上限 5 秒，CI 上更慢（`docs/dev-gotchas.md:194-195` 记过同类用例）。
  连续的只扩展版本每 5 个一组，遇到别的种类就断开、那一版不进任何一组；分组由历史推出，以后加的版本自动纳入。
  每组的最终声明从该组最后一版记录的合同还原，不用当前声明：否则以后有一份 RFC 改了旧列，较早的组就全对不上。还原是用例里的辅助函数，要保留空值规则（`registryFromContract` 会清空它，§3.3），并先断言还原后的合同摘要等于记录的。最后一组另用当前声明再算一次。这个还原没有算过，实现时先证明它。
- 合成的一批：§3.4 的 8 处，外加四种没有算过的——搬走的表自带空值规则；搬走的表自带安装数据；同一张表既加列又改 owner；一个模块的最后一张表搬走，模块随之消失。期望值用手写的逐版声明得出，不用拆分函数。
- 次序：子表声明在前、三层依赖、指向自己、没有关系时按声明次序、索引用到新列。

**第 2 组：命令与写盘**，新文件 `BT/rfc745-schema-history-batch-command.test.ts`

- 批量写出的三种文件与逐处 `--append` 的相同；一批只有一处时也相同。
- §3.5 两张表的每一行各一例（`batch-bridge` 六例：表达式默认值必填与可空，改 owner 时改保留策略、迁移策略、外键的 `lifecycle`，新表的处置不是“保留”；换次序四例：表、索引、外键、CHECK），断言代号、文字里的名字与办法、目录前后逐字节相同。`immutable-artifact` 直接测写盘函数。
- 两处问题写在同一条报错里，其中一处是新表互相引用；有一行的办法是 `--append` 时，末尾有“先拿掉别的改动”那一行。
- `--dry-run`：输出能直接解析成 JSON；不写文件；环境变量指向一个连不上的 PostgreSQL 地址时也成功；第二组的 `batch-invalid-step` 与 `batch-bridge` 各一例，`--dry-run` 同样拒绝。
- 写盘中途出错：给 `writeHistoryFiles` 传会抛错的 `operations`，写临时文件与改名两处各一次，检查清理干净。`--append` 与 `--baseline` 各一例：临时目录已在时报 `append-in-progress`，目录不变，证明它们走的是同一个函数。
- 被杀后的四种残留：各造一个目录，断言 §3.6 表里的报错。

**第 3 组：旧程序的判断**，新文件 `BT/rfc745-direct-open-successors.test.ts`

- 0021 起的每个版本都是只扩展的。文件开头写明：这是 v0.20.0 起“直接换回”的前提，变红时要先请用户确认。负对照：加一个唯一索引的版本，判断函数认得出来。
- 0021 起每张新表的每个外键，父行删除时是 `cascade`，或是 `set null` 且那几列都可空。今天只有 0030 有外键（指向 `tasks`，`cascade`）。负对照：缺省外键的新表。
- 停在 0030 的程序接纳应用了整批、以及只应用了前几版的 SQLite 库。

**第 4 组：两种引擎真的执行**，加在 `BT/rfc395-r2-target-history.test.ts`

- 一批含四种改动，逐版应用后的物理结构等于从头安装的；停在第 2 版再继续也相同。它比物理结构，不生成目录文件（§3.4）。

**第 5 组：发布门**，加在 `.github/scripts/release-upgrade.test.ts`

- `directOpenApplies`：低于 v0.20.0、PostgreSQL 变体、`sqlite-no-sidecar`、`chain` 都不做；v0.20.0 与 v0.20.1 的 `sqlite` 做。
- `directOpenLabel`：版本不同写出两个版本号，相同写 `same-schema`。
- `verifyCase` 真的调用了这一步：读 `RU/verify.ts` 的源码，断言 `verifyCase` 里由 `directOpenApplies` 决定、对 `verifyDirectOpen` 的调用在 `doctor-passed` 之后、取升级前拷贝之前。没有这一条，谁把调用删掉，发布门与夜跑照样全绿。
- 投影的可选项：缺省仍抛错，打开后不抛。

**真的跑一次**（AC-11、AC-12）：用真的 v0.20.1 与候选跑 `RU/verify.ts`；再种一个加唯一索引的版本，证明新的一步会红。结果记进本节，种的错不入库。

## 8. 守卫与账本

| 守卫或名单 | 不改会怎样，要做什么 |
| --- | --- |
| `scripts/ci/backend-shared-pool.ts`（由 `BT/architecture/rfc629-ci-optimization-invariants.test.ts` 重算） | 三个新用例文件用 `bun run sync:backend-pool` 登记 |
| `BT/helpers/backendBatchPurityAnalyzer.ts:106-112` 的写历史文件的函数名单 | 不改不会红，但它只认 `H/artifacts.ts` 里的函数（`:2710-2717`、`:2946-2953`），看不出用例经新文件写盘。名单与匹配的路径加上 `H/artifactFiles.ts` 的 `writeHistoryFiles`、`scripts/lib/schemaHistoryBatch.ts` 的 `appendSchemaHistoryBatch`，再重算共享池 |
| `scripts/ci/classify-ci-changes.ts:122` 的名单 | 不改不会红，但只改 `scripts/lib/schemaHistoryBatch.ts` 时不会跑完整一档。加在 `scripts/schema-history.ts` 旁边，`BT/rfc627-ci-change-classification.test.ts` 的路径清单加同一条 |
| `package.json` 的 `lint:repo-ui` 与 `format:check:repo-ui` | `scripts/lib/` 下的文件是逐个列名的，加上新文件；类型检查由引用它的后端用例带到 |
| `unreachable-production-files` | 拆分的代码在 `scripts/lib/`，不受影响（§0.1） |
| `scripts/ci/backend-shards.ts:228-282` 的迁移档名单 | 不登记不会红，但会落进核心档。加一条匹配 `rfc745-` 的规则，与 `rfc395-`、`rfc401-` 的历史用例同档。改 `P/` 与 `packages/backend/db/` 本来就跑完整一档（`scripts/ci/classify-ci-changes.ts:270-275`），所以每次加版本都会跑到 |
| `architecture/guard-manifest.json` | 新文件名不含 `architecture`、`boundary`、`guard`、`lock` 等字样，不用登记 |
| 黄金语句 | 不改任何产品的 SQL，不应有重录 |

新增版本要改的账本（种子、映射预言、表数、名册）本 RFC 都不动，因为它不新增版本。

## 9. 设计门

2026-12-25，三个独立的只读评审，只审功能，各看一面：事实与行号；行为与用例；与总纲、守卫的契合和可行性。都只读源码与文档，没有执行用例。三位的结论都是“改后通过”。

| 评审 | 必须改 | 应该改 | 小项 |
| --- | --- | --- | --- |
| 事实与行号 | 1 | 3 | 4 |
| 行为与用例 | 2 | 9 | 5 |
| 契合与可行性 | 1 | 5 | 4 |
| 合计 | 4 | 17 | 13 |

三十四条里有两条说的是同一件事（从 v0.19.2 或更早直接升上来的库）。逐条回到源码核过，全部成立。折入时改过的文字没有再送评审。

| 最要紧的发现 | 改了什么 |
| --- | --- |
| 拆分的代码放在 `packages/backend/src` 里，守卫会直接变红：它不认 `scripts/` 的引用 | 移到 `scripts/lib/schemaHistoryBatch.ts`（§0.1、§3.1、§8）；原来那条“产品文件不引用它”的架构用例去掉 |
| 手册的限制漏了一种库：从 v0.19.2 或更早直接升到新版的，照写的限制看可以换，实际会被拒绝 | 限制改成“升级之前这个库就由 v0.20.0 或更新的程序打开用过”（plan §4.3），proposal §5 加一行 |
| “直接换回，数据不丢”说过头：旧程序不认识新功能，没跑完的评测与检查试跑任务会被当普通任务 | proposal §4 第 12 条、§6 末段、plan §4.3 的限制 |
| “只扩展”不等于“旧程序照旧读写不出错”：新表用缺省外键指向旧表，旧程序删不掉父行，启动检查与发布门都看不见 | proposal 的词义、§4 第 13 条与 AC-10；§6；§7 第 3 组加用例。这是新加的约束，请用户确认 |
| 报错让人“单独 `--append`”，可别的改动还在时它也会拒绝；有几条报错没有写怎么办 | §3.5 的表重写：一列写哪一处，一列写怎么办，末尾加一行说明先拿掉别的改动 |
| 临时目录放在历史目录里，被杀后会被打包进产品程序 | 放到历史目录旁边（§3.6） |
| 没有常设用例看住发布门真的做了“直接打开” | §7 第 5 组加一条，AC-11 写明 |
| 清单文件（`--changes`）、单条命令的写盘改动是用户没有听过的附加项 | `--changes` 整个去掉；其余三项在 proposal §4 后面写明可以单独不要，以及不要的后果 |

其余的：`--dry-run` 走完全部检查（§2）；几处问题一次报全时代号只用一个（§3.5）；拒绝表补上四种漏掉的情形（改 owner 时又改了主键一类的字段、历史目录是空的、纪元或合同格式的版本不同、必填列的默认值就是空）；换次序的拒绝理由分成表与索引两种；写盘函数的签名与注入点（§3.6）；被杀的第四种残留；三张有安装数据的表；不是“保留”的新表写得出来；目录相同是推断，写明在哪里补证；模块消失的合成用例；发布门用时换成带“恢复拷贝”的底数（§4.5）；断言名改由版本号判断（§4.2）；用法文字放在一处（§2）；共享池的分析名单（§8）。小处的文字一并改了。

**没有照建议做的，四处**：

- 评审指出 `--changes` 的非法次序没有拒绝条目，也没写它与名字前缀的关系。没有补，因为整个参数去掉了：用户要的是最小版，次序由命令排、名字由前缀定已经够用。它的“文件不存在或不是 JSON”那一条也随之不适用。
- 评审建议附加项要么标成可选、要么去掉。`--dry-run` 与两条旧命令的写盘改动留着，标成可选。前者让人在写文件之前先看清单，每个版本的三种文件合计两兆多；后者若不做，写盘的代码要留两份。
- 在 `--append` 与 `--baseline` 里注入写盘错误，没有做成给两条命令加注入参数，而是直接测共用的写盘函数，再证明两条命令用的是它。
- “直接打开”失败会让同一格的“恢复拷贝”不再执行。评审只是指出，没有改行为，写明在 §4.2：两步共用一个安装目录，前一步停在半路时再往下跑，结果说明不了问题。
