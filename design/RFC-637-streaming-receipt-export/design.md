# RFC-637 技术设计

> 状态：Draft。产品口径见 [proposal.md](./proposal.md)，任务分解见 [plan.md](./plan.md)。
> 行号以提交 `39ddbcbd3` 为准，路径相对 `packages/backend/src/`。文中「实测」是本机可复跑的测量（脚本与环境写在该处），其余都是我对着源码读过的。

## 1. 落位（RFC-294 对齐）

- **所属 bounded context**：`system-operations`。改动集中在 `infrastructure/epochSwitch/`（元数据存储、回执导出、校验、目标代际、sink、
  装载拒绝的读取）与 `application/epochSwitch/runner.ts`（激活前收集记录、把工件端口与进度回调交给导出）。`platform` 不改。
- **合同**：`application/ports/epochSwitch.ts` 的读端口 `MigrationMetaReadPort` 签名不变，只把迭代顺序写进注释（§2.2）；
  `TargetGenerationHandle.exportReceipts` 的入参加两个可选项（§5）。不新增跨 context 引用，不新增 facade。
- **本 RFC 承担的演进**：读端口上声明为流的四个读法（`units` / `records` / `dispositions` / `artifacts`）兑现为真正的分页流，
  元数据存储里随行数增长的读取不再经过「全表读出、JS 内排序」的 `select`。
- **偏离项**：无。
- **留下的债**：有界小表仍走 `select`（全表读出后按每行的规范 JSON 排序，`metaStore.ts:150-160`），它的排序代价是 O(n log n) 次序列化；
  这些表的行数不随业务数据增长（proposal §3），本 RFC 不动。

## 2. 分页读取

### 2.1 语句形状

元数据存储新增内部方法 `scan(table, where, pageRows)`：异步迭代，按主键顺序逐页取出、逐行解码后交出。`where` 是若干列的等值条件
（与 `select` 的 `where` 同一种写法、同一套编码，`metaStore.ts:108-149`）。

记主键列为 `k1 … kn`。**等值前缀**是主键里从第一列起、连续出现在 `where` 里的那几列；其余主键列 `k(p+1) … kn` 是**分页列**。

- 第一页：`SELECT * FROM t WHERE <where> ORDER BY k1, …, kn LIMIT <pageRows>`。
- 之后每页：在 `WHERE` 上加 `(k(p+1), …, kn) > (<上一页最后一行这些列的值>)`；只剩一列时写成 `k(p+1) > <值>`。
- 一页不满 `pageRows` 行即结束。主键全部出现在 `where` 里时最多一行，取一次就结束。
- `pageRows` 定为 1000；用例可以改小。

分页条件**只能**写在等值前缀之后的那几列上。把整组主键放进行值比较、另写 `run_id = ?`，SQLite 只用 `run_id=?` 定位，
再逐行过滤分页条件，每一页都从这次运行的第一行扫起，整体是平方级（实测查询计划：`SEARCH d USING INDEX sqlite_autoindex_d_1 (run_id=?)`）。

实测（脚本在会话 scratchpad 的 `r637/plan2.ts`、`r637/pgplan.ts`，可按本节描述重建；表结构与 `migration_row_dispositions` 的主键相同）：

| 库 | 查询计划 | 40 万行逐页取完 |
| --- | --- | --- |
| SQLite 3.51.0（Bun 1.4.3 自带） | `SEARCH d USING INDEX sqlite_autoindex_d_1 (run_id=? AND (source_table,source_phase,source_key,ordinal)>(?,?,?,?))` | 225 ms |
| PostgreSQL 17.12，库排序规则 `en_US.utf8` | `Index Scan using d_pkey`，`Index Cond: ((run_id = …) AND (ROW(source_table, source_phase, source_key, ordinal) > ROW(…)))` | 848 ms（Bun.SQL） |

PostgreSQL 一侧逐页取出的 40 万行无重复、无遗漏，顺序与一次 `ORDER BY` 取全表完全相同。整数列的分页值以 JS 数字、`bigint`、字符串传入，
计划与结果都相同，所以不需要显式类型转换。

`migration_history_restrictions` 的主键以 `task_id` 开头，按运行读取时等值前缀为空、整组主键都是分页列；
SQLite 计划为 `SEARCH h USING COVERING INDEX sqlite_autoindex_h_1 ((task_id,…)>(…))`，同样按索引定位（实测）。

### 2.2 顺序

`ORDER BY` 不写排序规则，顺序就是主键索引的顺序：

- SQLite：文本列默认 `BINARY`，按字节。
- PostgreSQL：元数据表建表时不写排序规则（`platform/persistence/schema/history/meta.ts:83-92`），文本列用库的默认排序规则；
  自动升级建的新库取旧库的 `LC_COLLATE`（`platform/persistence/migration/postgresqlProvisioningPolicy.ts:37-62`）。

分页条件与 `ORDER BY` 用同一种排序规则，所以逐页取出的顺序就是一次 `ORDER BY` 的顺序。同一个库上顺序固定；
不同库（SQLite 与非 `C` 排序规则的 PostgreSQL）之间可以不同。读端口的注释写明「按该表主键、按库的排序」。

为什么 PostgreSQL 不强制按字节（`COLLATE "C"`）：库的排序规则不是 `C` 时，主键索引用不上，每一页都要把这次运行剩下的行排序一遍，
整体成为平方级；改用游标则要在整个遍历期间持有一个事务（§4.1）。

### 2.3 连接与事务

每一页是存储所在连接上的一条语句。

- 存储建在目标连接上（`createMigrationMetaStore({ target })`）时，语句经该连接的串行队列（`platform/persistence/migration/target/connection.ts:21-88`）。
  两页之间可以夹着别的语句；转换结束以后这次运行的逐行回执不再变化，夹进来的语句不影响后面的页。
- 存储建在事务连接上（`withConnection(tx)`）时，各页都在这个事务里执行。调用方必须在事务体返回前迭代完。现有的事务内调用方
  （`metaStore.ts:796` 的收尾、`conversionSink.ts:87-92` 的打开运行、`targetGeneration.ts:375` 的激活）都是在事务体里一次迭代完。
- 中途 `break` 时迭代器直接结束，服务端不留任何东西（不用游标）。

### 2.4 改为分页的读法

| 读法 | 现在 | 改为 |
| --- | --- | --- |
| `units(runId)` | `select('migration_units', { runId })`（`metaStore.ts:398-400`） | `scan`，按 `(run_id, unit_id)` |
| `records(runId)` | `select('migration_records', …)`（`:532-535`） | `scan`，按 `(run_id, unit_id, ordinal)` |
| `dispositions({ runId, source, unitId })` | `select(…)`（`:440-459`） | `scan`；按来源键查时等值前缀到 `source_key`，按单元查时 `unit_id` 只是过滤条件 |
| `artifacts(input)` | `select(…)`（`:461-485`） | `scan` |
| 新增 `restrictionRows(runId)`，只在元数据存储接口上 | — | `scan('migration_history_restrictions', { runId })`，逐行解码成 `PersistedHistoryRestriction`（解码与 `restrictions()` 共用） |
| `readLoadRejections`（`loadRejections.ts:13-25`） | `select(…, { runId, kind: 'archived' })` | `scan`，同一过滤条件 |
| `finalizeDispositions`（`targetGeneration.ts:106-128`） | `select('migration_records', { runId, kind: 'decision' })` | `scan`，同一过滤条件；结果的排序不变 |

`restrictions()`（按运行或按任务、返回数组）不改：按任务查是有界的；按运行查用在校验与追溯（`trace.ts:248`），行数等于有历史限制的行处置数，校验一侧见 §2.5。

### 2.5 调用方

| 位置 | 现在 | 改为 | 等价性 |
| --- | --- | --- | --- |
| 转换收尾去重（`metaStore.ts:796-808`） | 读出全部记录，算每条的摘要成集合 | 先算 `summary.records` 各条的摘要，逐页读记录，只记下其中出现过的 | 一条汇总记录被跳过，当且仅当本运行里已有与它相等的记录；插入的顺序与序号不变 |
| 打开运行（`conversionSink.ts:87-92`） | 读出全部单元取 id | 逐页读单元，只留 id | 相同集合 |
| 校验：单元（`validation.ts:88`） | 读出全部单元 | 不改 | 单元数随行数增长但量级小（参考数据 60 万行 220 个单元） |
| 校验：历史限制（`validation.ts:199-213`） | 读出全部行处置再取有历史的；逐条在历史限制里线性查找 | 逐页读行处置只留有历史的；历史限制按 `(表, 阶段, 键, 历史摘要)` 建集合，逐条查集合 | 判定式不变：先比条数，再要求每条行处置在历史限制里找得到（现有写法是「存在即可」，集合查找也是） |
| 校验：内容（`validation.ts:191`）与激活前的内容核对（`runner.ts:627`、`:1216`、`:1350`） | `verifyUnchanged` 本来就逐条消费，源头先读全表 | 源头分页 | 结果相同 |
| 激活回执的生成（`runner.ts:767-793`） | 读出全部记录再按种类过滤 | 逐页读，只留三种：旧写入方排空、事件族切换、来源记录 | 内容相同，顺序为主键顺序 |
| 激活前核对（`targetGeneration.ts:375-395`） | 读出全部记录，三组按顺序比摘要 | 逐页读只留三种；每组把两边各自的规范 JSON 文本按字节排序后比较 | 由「序列相等」放宽为「多重集合相等」（proposal §5 第 6 条）：v0.20.0 写下的激活回执是旧顺序，新代码读出的是主键顺序 |
| 追溯（`application/epochSwitch/trace.ts`） | 已是逐条消费 | 不改 | 列举顺序变为主键顺序（proposal §5 第 4 条） |

## 3. 导出 v2

### 3.1 文件

本机部署写在操作根下 `runs/<runId>/receipt-export/`：

| 文件 | 内容 | 顺序 |
| --- | --- | --- |
| `receipt.json` | `canonicalSchemaJson({ version: 2, run: { ...run, receiptExportDigest: null }, tableReceipts, identityHighWater })` | — |
| `units.ndjson` | `MigrationUnit` | §2.2 |
| `records.ndjson` | `MigrationRecord` | 同上 |
| `restrictions.ndjson` | `PersistedHistoryRestriction` | 同上 |
| `dispositions.ndjson` | `RowDisposition` | 同上 |
| `artifacts.ndjson` | `ArtifactReceipt` | 同上 |
| `receipt.digest` | 导出摘要加换行 | — |

- 每行的写法与 v1 相同：`JSON.stringify(JSON.parse(canonicalSchemaJson(row)))`（键排序、无空白），每行后一个 `\n`；没有行时是空文件。
- `receipt.json` 里各部分都是有界的：运行（含转换计划与校验报告）本来就是 `migration_runs` 的一行，表回执每张源表一条，identity 高水位每个序列一条。
- 每页的行先拼成一个缓冲再写；一页 1000 行，按参考数据的行宽约 1～2 MB。

### 3.2 清单与导出摘要

```json
{
  "files": {
    "artifacts.ndjson":    { "bytes": 0,       "digest": "sha256:…", "rows": 0 },
    "dispositions.ndjson": { "bytes": 0,       "digest": "sha256:…", "rows": 0 },
    "receipt.json":        { "bytes": 1332000, "digest": "sha256:…", "rows": null },
    "records.ndjson":      { "bytes": 477000,  "digest": "sha256:…", "rows": 536 },
    "restrictions.ndjson": { "bytes": 0,       "digest": "sha256:…", "rows": 0 },
    "units.ndjson":        { "bytes": 270000,  "digest": "sha256:…", "rows": 220 }
  },
  "format": "migration-receipt-export@2",
  "runId": "emr_…"
}
```

清单的字节是 `canonicalSchemaJson(清单)`，导出摘要是这串字节的 `bytesDigest`（与 v1 同一个函数）。各文件的摘要在写出时边写边算。
清单只随文件数变化，与行数无关（六个文件，约 1 KB）。

### 3.3 写出（本机部署）

每个文件：

1. 以独占方式新建临时文件 `<文件>.<uuid>.tmp`，逐页写入，边写边累计摘要、字节数、行数；写完 `fsync`、关闭。
2. `link(临时, 正式)`：成功即完成。正式文件已存在时：
   - 大小相同且摘要相同（流式读一遍算摘要）：相同，不动它；
   - 正式文件更短，且它的全部字节等于临时文件的开头（两个文件流式比较）：是写到一半的残留，用临时文件替换（`rename`）；
   - 其他：`v3-receipt-export-conflict: <路径>`，正式文件不动。
3. 删除临时文件（若还在），同步目录。

六个文件写完再写 `receipt.digest`，规则相同。最后在一个事务里 `saveExport`：已有导出行时必须字节相同（现有逻辑，`metaStore.ts:870-883`），
否则写入（路径、导出摘要、清单字节）并在 `migration_runs` 记下导出摘要。

v1 写在 `runs/<runId>/receipts/`，v2 换目录：v1 的导出若写出了文件、却没能把那个 GB 级的值存进库，旧目录里会留下与 v2 内容不同的同名文件，
写一次的规则会让 v2 永远冲突。换目录以后旧目录原样留着，不读不写。

内存：一页行、这一页拼成的缓冲、几个摘要状态。与行数无关。

### 3.4 托管部署

托管部署没有持久的操作根（`receiptStorage: 'meta-only'`，`bootstrap/epochMigrationHosted.ts:369`；
`targetGeneration.ts:316-322` 因此把操作根传成 `null`）。v2 的做法：

- 编排把这次操作的工件端口交给导出（`deps.journal.artifacts?.(operationId)`，托管时是 `createHostedEpochArtifactPort`，`metaJournal.ts:122-127`、`:146-198`）。
- 每个文件以 `artifacts.put('runs/<runId>/receipt-export/<文件>', <逐页产生字节的异步迭代>)` 交给端口：端口先写进本次作业的临时目录，
  再按 4 MiB 分块上传，并登记分块清单。返回的摘要必须等于导出自己算的摘要，否则 `v3-receipt-export-conflict`。
- 目标库与操作日志存清单，同本机部署。导出行的 `path` 仍为 `null`。
- 没有工件端口时（只有用例这样装配）只算摘要、不存文件。

**备选（proposal §5 第 5 条）**：托管部署不上传文件，只存清单；内容仍在新库的元数据表里，需要时可以按同样的顺序重新生成并用清单核对。
少一处改动和一份上传，但与 v1 相比，操作的工件库里不再有回执内容。推荐上传。

### 3.5 已有导出

导出开始时先读导出行（`meta.receiptExport(runId)`）：

| 已有导出行 | 运行状态 | 做法 |
| --- | --- | --- |
| 无 | — | 按 §3.3 / §3.4 写出并存入 |
| v2 清单（字节不超过 64 KiB 且解析出 `format` 为 `@2`） | `validated` | 重新生成、逐文件按 §3.3 核对或修补，清单必须与已存的字节相同，否则 `v3-receipt-export-conflict` |
| v2 清单 | `activated` / `retired` | 直接返回已存的摘要与路径，不读不写文件（与 v1 在这两种状态下不重算一致） |
| 其他（v1 文档） | 任意 | 直接返回已存的摘要与路径，不重新生成、不写文件 |

最后一行让同一版本续做的运行沿用它已有的 v1 导出：激活回执、操作日志里的 `receipt-export.json` 都已绑定 v1 的摘要。
编排随后照旧把库里的字节读出来写进操作日志（`runner.ts:648-657`），这与 v0.20.0 对这次运行做过的一样（那一份当时就写成了）。

### 3.6 编排与进度

- `runner.ts:644`、`:1231` 调用 `exportReceipts` 时多传 `artifacts`（`deps.journal.artifacts?.(operationId)`）与 `progress`。
  `targetGeneration.ts` 的 `exportReceipts` 在 `receiptStorage === 'meta-only'` 时使用 `artifacts`，否则写操作根。
- 进度：每个文件开始与结束各一行，期间按进度回调的既有节流（3 秒）报行数，格式 `[db migration] validation: receipt export units.ndjson 120000 rows (…s elapsed)`。
  v1 在这一步没有任何输出，大库上看起来像卡住。
- `db migration receipt <op> run`（`application/epochSwitch/application.ts:86-104`）不改：它打印操作日志里那份工件，v2 是清单，v1 运行仍是全文。

## 4. 取舍

1. **按键分页而不是游标**。PostgreSQL 的普通游标要在一个事务里声明和取数，而读端口的调用方在两次取数之间会在同一个串行连接上执行别的语句
   （追溯就是这样），事务要么挡住它们、要么被它们插进来；`WITH HOLD` 游标在提交时把整个结果在服务端物化一遍。按键分页每页一条独立语句，两种库写法相同。
2. **PostgreSQL 按库的排序规则**，理由见 §2.2。代价是两种库导出的字节可以不同；导出摘要只在同一个新库上比较（重复导出、激活回执），这一点不受影响。
3. **库里只存清单**。v1 在库里存的全文与同一个库里的元数据行重复；单个值又受 PostgreSQL 1 GB 字段上限约束。
4. **换目录**，理由见 §3.3。
5. **激活核对放宽为集合比较**。这三组记录在回执里的先后没有含义（它们只是读出时的顺序）；不放宽的话，v0.20.0 写下激活回执后中断、
   再由修复版续做的运行会以 `v3-activation-evidence-mismatch` 停住。

## 5. 契约变化一览

| 位置 | 变化 |
| --- | --- |
| `TargetGenerationHandle.exportReceipts`（`application/ports/epochSwitch.ts:308-311`） | 入参加 `artifacts?: EpochSwitchArtifactPort`、`progress?: MigrationProgressCallback` |
| `MigrationMetaReadPort`（同文件 `:364-410`） | 签名不变；`units` / `records` / `dispositions` / `artifacts` 的注释写明按主键、按库的排序分页 |
| `MigrationMetaStore`（`metaStore.ts:65-96`） | 加 `restrictionRows(runId)` |
| `MigrationReceiptBundle`（`platform/persistence/migration/run/types.ts:471-479`） | 改为 v2 的 `receipt.json` 形状（`version: 2`，去掉 `records` / `restrictions` / `units`） |
| `MigrationReceiptFiles`（`receiptExport.ts:13-18`） | 由 v2 清单类型取代 |
| 持久内容 | `migration_receipt_exports.bytes` 与操作日志 `runs/<runId>/receipt-export.json` 存清单；导出目录改为 `runs/<runId>/receipt-export/`；表结构不变 |

## 6. 失败模式

| 情形 | 结果 |
| --- | --- |
| 写文件中途进程退出 | 临时文件留下（`*.tmp`），正式文件不存在或是残缺的开头；重做时重新写，残缺的开头按 §3.3 替换。临时文件不清理（与 v1 相同，用例锁定） |
| 文件写完、导出行未入库时退出 | 重做时文件相同、不动，入库 |
| 已提交的文件被改过 | `v3-receipt-export-conflict: <路径>`，不覆盖（与 v1 相同） |
| 磁盘满 | 写文件出错，这一步失败；腾出空间后重做 |
| 托管上传失败 | 这一步失败；重做时端口对同名同摘要的内容不重复上传 |
| 两次导出之间库的排序规则变了（例如在 `validated` 状态下升级了操作系统的区域库） | 文件顺序不同，`v3-receipt-export-conflict`；新建运行即可。只有理论上的可能 |

## 7. 测试策略

均在 `packages/backend/tests/`，涉及库的用例两种库都跑（`describeV3Providers`）。

1. **分页读取**（新文件 `rfc637-meta-store-scan.test.ts`）：页大小设为 3，写入跨多页的行处置、内容回执、记录、历史限制、单元：
   - 逐页读出的行与一次 `ORDER BY` 主键取全表完全相同（无重复、无遗漏、顺序一致）；
   - 按来源键（等值前缀到 `source_key`）、按单元（非主键过滤）、按运行读历史限制（等值前缀为空）三种条件都正确；
   - 包一层连接记录每条语句返回的行数，没有一条超过页大小；
   - 在事务连接上读同样正确。
2. **导出 v2**（改写 `rfc395-v3-receipt-export.test.ts`）：
   - 各文件内容等于对应读法逐行写出的结果；清单里的摘要、字节数、行数与文件相符；导出摘要等于清单字节的摘要；库里与操作日志里存的是清单；
   - 重复导出是空操作，字节相同；
   - 已提交的文件被改成不同内容：冲突、文件不动；库里存了不同字节：冲突；
   - 空文件、被截断的文件、遗留的临时文件不妨碍重做，重做后文件完整、临时文件原样留着；
   - 库里已有 v1 文档（用 v1 的写法造一份）：直接返回它，不建 `receipt-export/` 目录；
   - `activated` 状态下已有 v2 清单：直接返回，文件被删也不重写；
   - 行数 10 与 1000 时清单长度只差数字位数；页大小设为 3 时导出期间没有一条语句返回超过 3 行。
3. **托管**（同上文件加用例，另在 `rfc395-v3-hosted-job.test.ts` 补托管装配的一条）：假工件端口记录 `put`，各文件以约定的名字上传，
   内容与本机写出的文件逐字节相同，摘要一致；端口返回不同摘要时冲突；没有端口时只算摘要。
4. **收尾去重**（`rfc395-v3-meta-store.test.ts` 加用例）：汇总记录里与某个单元记录相等的被跳过，其余按原顺序、原序号写入；重做收尾不重复写入。
5. **校验的历史限制比对**（`rfc395-v3-validation.test.ts` 加用例）：相符、缺一条、多一条、两条行处置对应同一条历史限制，四种情形的判定与改动前的写法相同
   （用例里保留一份改动前的判定式作为对照）。
6. **激活核对**（`rfc395-v3-validation.test.ts` 或激活相关用例）：激活回执里三组记录换个顺序仍通过；内容不同（少一条、改一个字段）以 `v3-activation-evidence-mismatch` 失败。
7. **收尾处置与装载拒绝**：改为分页后结果与改动前相同（现有用例覆盖，跨页情形加一条）。
8. **源码层守卫**（新文件 `rfc637-receipt-export-guards.test.ts`）：`receiptExport.ts` 不出现 `collectMigrationRows`；
   `metaStore.ts` 里四个读法与 `restrictionRows` 的实现不调用 `select(`；`validation.ts`、`targetGeneration.ts`、`runner.ts` 不再对 `records(` / `dispositions(` 调用 `collectMigrationRows`。
9. **既有用例**：`rfc395-v3-validation.test.ts` 里断言导出字节的两处、`rfc395-v3-meta-store.test.ts` 与 `rfc395-v3-target-load.test.ts`、
   `rfc626-sink-load-rejection.test.ts` 里依赖读出顺序的断言，按主键顺序改写；只断言条数的不动。
10. **规模验收**（不进 CI，plan T7 记录命令与数字）：proposal §6 第 1、2、5 条。

## 8. 文档

`docs/dev-gotchas.md` 加一条：随行数增长的元数据表按「等值前缀 + 其余主键列的行值比较」分页读（反例与查询计划见 §2.1）；
不要构造与行数成正比的单个值——Bun 单个字符串最长 2^31−1 个字符，超过即 `RangeError: Out of memory`；PostgreSQL 单个字段最大 1 GB。

## 9. 设计门处置

（待填）
