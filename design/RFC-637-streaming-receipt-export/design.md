# RFC-637 技术设计

> 状态：Done（设计门 §9、实现记录与实现门 §10、CI 与发布 §10.4；用户 2026-12-03 的目标视为批准，见 proposal §7）。产品口径见 [proposal.md](./proposal.md)，任务分解见 [plan.md](./plan.md)。
> 行号以提交 `39ddbcbd3` 为准，路径相对 `packages/backend/src/`。文中「实测」是本机可复跑的测量（脚本与环境写在该处），其余都是我对着源码读过的。

## 1. 落位（RFC-294 对齐）

- **所属 bounded context**：`system-operations`。改动集中在 `infrastructure/epochSwitch/`（元数据存储、回执导出、校验、目标代际、sink、
  装载拒绝的读取）、`application/epochSwitch/runner.ts`（激活前收集记录、导出的入参）与 `domain/epochSwitch/`（激活证据的收集与比较，纯函数）。
  `bootstrap/epochMigrationHosted.ts` 只改一个装配选项的名字（§3.4）。`platform` 不改。
- **合同**：读端口 `MigrationMetaReadPort` 签名不变，改写它的顺序注释（§2.2）；`TargetGenerationHandle.exportReceipts` 的入参变化见 §5；
  元数据存储接口 `MigrationMetaStore`（infrastructure 内）加 `scan` 与 `restrictionRows`，工厂加可选的分页参数。不新增跨 context 引用，不新增 facade。
- **本 RFC 承担的演进**：读端口上声明为流的四个读法（`units` / `records` / `dispositions` / `artifacts`）兑现为真正的分页流，
  元数据存储里随行数增长的读取不再经过「全表读出、JS 内排序」的 `select`。
- **偏离项**：无。
- **留下的债**：
  - 有界小表仍走 `select`（全表读出后按每行的规范 JSON 排序，`metaStore.ts:150-160`），这些表的行数不随业务数据增长。
  - 随「记录」与「仅历史行处置」增长的单份文档（proposal §3 第 1 条列出的转换汇总、实际结果的计划、校验的历史限制摘要、自动升级会话的记录与回执）
    不在本 RFC 范围，另立 RFC（proposal §3、§7）。

## 2. 分页读取

### 2.1 语句形状

元数据存储新增 `scan(table, where)`：异步迭代，按主键顺序逐页取出、逐行解码后交出。`where` 是若干列的等值条件
（与 `select` 的 `where` 同一种写法、同一套编码，`metaStore.ts:108-149`）。

记主键列为 `k1 … kn`。**等值前缀**是主键里从第一列起、连续出现在 `where` 里的那几列；其余主键列 `k(p+1) … kn` 是**分页列**。

- 第一页：`SELECT * FROM t WHERE <where> ORDER BY k1, …, kn LIMIT <行数>`。
- 之后每页：在 `WHERE` 上加 `(k(p+1), …, kn) > (<上一页最后一行这些列的原始值>)`；只剩一列时写成 `k(p+1) > <值>`。
- 一页不满所取行数即结束。主键全部出现在 `where` 里时最多一行，取一次就结束。

分页条件**只能**写在等值前缀之后的那几列上。把整组主键放进行值比较、另写 `run_id = ?`，SQLite 只用 `run_id=?` 定位，
再逐行过滤分页条件，每一页都从这次运行的第一行扫起，整体是平方级（实测查询计划：`SEARCH d USING INDEX sqlite_autoindex_d_1 (run_id=?)`）。

**每页行数按字节自适应**。一行的大小没有上界：自动模式下行级阻塞改为封存，处置的 `decision.detail` 就是阻塞的明细，
源编解码失败时明细里是整行原文（`platform/persistence/migration/conversion/engine.ts:503-510` → `receipts.ts:414-422` → `:168-197`）。
所以页按行数取、按字节收：第一页取 32 行；一页解码前的文本与字节列合计不到 8 MiB 就把下一页的行数翻倍（上限 1000），
超过 32 MiB 就减半（下限 1）。任一时刻持有的行数据约为 32 MiB 加一行。几个数都可由用例注入。

实测（脚本在会话 scratchpad 的 `r637/plan2.ts`、`r637/pgplan.ts`、`r637/pgfilter.ts`，可按本节描述重建；表结构同 `migration_row_dispositions` 的主键）：

| 库 | 情形 | 查询计划 | 逐页取完 |
| --- | --- | --- | --- |
| SQLite 3.51.0（Bun 1.4.3 自带） | 按运行 | `SEARCH d USING INDEX sqlite_autoindex_d_1 (run_id=? AND (source_table,source_phase,source_key,ordinal)>(?,?,?,?))` | 40 万行 225 ms |
| SQLite | 历史限制按运行（主键以 `task_id` 开头，等值前缀为空） | `SEARCH h USING INDEX sqlite_autoindex_h_1 ((task_id,…)>(…))`，另有 `USE TEMP B-TREE FOR LAST TERM OF ORDER BY` | 设计门复测：40 万行 410 ms，无重复、无遗漏 |
| PostgreSQL 17.12，库排序规则 `en_US.utf8` | 按运行 | `Index Scan using d_pkey`，`Index Cond: ((run_id = …) AND (ROW(source_table, source_phase, source_key, ordinal) > ROW(…)))` | 40 万行 848 ms（Bun.SQL） |
| PostgreSQL | 按运行加非主键过滤（`kind`），100 万行 | 匹配行占 5% / 50%：同上的索引扫描加 `Filter`；占 0.1%：并行顺序扫描加排序 | 5 万行 50 页 1.7 s；49.9 万行 499 页 2.8 s；1000 行 1 页 76 ms |

PostgreSQL 一侧逐页取出的 40 万行无重复、无遗漏，顺序与一次 `ORDER BY` 取全表完全相同。整数列的分页值以 JS 数字、`bigint`、字符串传入，
计划与结果都相同，所以不需要显式类型转换。带非主键过滤时，计划器只在匹配行稀疏到大约一页时才改用顺序扫描，页数少，整体仍近似线性。

### 2.2 顺序

`ORDER BY` 不写排序规则，顺序就是主键索引的顺序：

- SQLite：文本列默认 `BINARY`，按字节。
- PostgreSQL：元数据表建表时不写排序规则（`platform/persistence/schema/history/meta.ts:83-92`），文本列用库的默认排序规则；
  自动升级建的新库沿用旧库的排序设置（区域提供方、`LC_COLLATE` / `LC_CTYPE`、ICU 或内置区域，`platform/persistence/migration/postgresqlProvisioningPolicy.ts:37-62`）。

分页条件与 `ORDER BY` 用同一种排序规则，所以逐页取出的顺序就是一次 `ORDER BY` 的顺序。同一个库上顺序固定；
不同库（SQLite 与非 `C` 排序规则的 PostgreSQL）之间可以不同。导出清单记下所用的顺序（§3.2）。

读端口 `application/ports/epochSwitch.ts:363` 的注释现为「Range/group ordering is compared in code with staging key order, never database collation」，
说的是单元来源区间的比较（追溯在代码里按字节比较，`application/epochSwitch/trace.ts:44-49`），本 RFC 不改那部分；注释补一句：
四个逐行读法按该表主键分页，顺序是库对主键的排序。

为什么 PostgreSQL 不强制按字节（`COLLATE "C"`）：库的排序规则不是 `C` 时，主键索引用不上，每一页都要把这次运行剩下的行排序一遍，
整体成为平方级；改用游标则要在整个遍历期间持有一个事务（§4.1）。

### 2.3 连接与事务

每一页是存储所在连接上的一条语句。

- 存储建在目标连接上（`createMigrationMetaStore({ target })`）时，语句经该连接的串行队列（`platform/persistence/migration/target/connection.ts:21-88`）。
  两页之间可以夹着别的语句。目标收尾（`target.finalize`）之后，这次运行的逐行回执不再变化（收尾本身还会写记录，`infrastructure/epochSwitch/targetGeneration.ts:189-251`），
  本 RFC 涉及的读取都在收尾之后，或在转换与收尾自己的事务里。
- 存储建在事务连接上（`withConnection(tx)`）时，各页都在这个事务里执行，调用方必须在事务体返回前迭代完。现有的事务内调用方
  （`metaStore.ts:796` 的转换收尾、`conversionSink.ts:87-92` 的打开运行、`targetGeneration.ts:375` 的激活）都是在事务体里一次迭代完。
- 两条规则写进 `MigrationMetaStore.scan` 的接口注释：不预读（取下一页只发生在调用方要下一行时）；不在 `target.transaction` 的事务体里消费建在目标连接上的流——
  事务体持有串行队列直到返回（`connection.ts:22-27`、`:73-85`），下一页的语句会排在它后面，永远等不到。没有自动守卫；现有调用方逐一核对过都遵守
  （激活前核对、打开运行、转换收尾用的是事务连接上的存储；内容核对的循环体只读文件与旧库）。
- 中途 `break` 时迭代器直接结束，服务端不留任何东西（不用游标）。

### 2.4 改为分页的读法

| 读法 | 现在 | 改为 |
| --- | --- | --- |
| `units(runId)` | `select('migration_units', { runId })`（`metaStore.ts:398-400`） | `scan`，按 `(run_id, unit_id)` |
| `records(runId)` | `select('migration_records', …)`（`:532-535`） | `scan`，按 `(run_id, unit_id, ordinal)` |
| `dispositions({ runId, source, unitId })` | `select(…)`（`:440-459`） | `scan`；按来源键查时等值前缀到 `source_key`，按单元查时 `unit_id` 是过滤条件 |
| `artifacts(input)` | `select(…)`（`:461-485`） | `scan` |
| 新增 `restrictionRows(runId)` | — | `scan('migration_history_restrictions', { runId })`，逐行解码成 `PersistedHistoryRestriction`（解码与 `restrictions()` 共用） |
| `readLoadRejections`（`loadRejections.ts:13-25`） | `select(…, { runId, kind: 'archived' })` | `scan`，同一过滤条件 |
| `finalizeDispositions`（`targetGeneration.ts:106-128`） | `select('migration_records', { runId, kind: 'decision' })` | `scan`，同一过滤条件；结果的排序不变 |

`restrictions()`（按运行或按任务、返回数组）不改。按运行查用在校验与追溯（`trace.ts:248`），它属于随「仅历史行处置」增长的那一组，见 proposal §3。

装载拒绝按单元汇成的列表，顺序由读出顺序决定，改为主键顺序后会变；它们逐条按来源键封存，封存产物按内容寻址，单元输出在求摘要前整体排序
（`receipts.ts:168-169`、`:409-413`、`:484-489`、`:634-672`），所以顺序不影响重放出的单元摘要。

### 2.5 调用方

| 位置 | 现在 | 改为 | 等价性 |
| --- | --- | --- | --- |
| 转换收尾去重（`metaStore.ts:796-808`） | 读出全部记录，算每条的摘要成集合 | 先算 `summary.records` 各条的摘要，逐页读记录，只记下其中出现过的 | 一条汇总记录被跳过，当且仅当本运行里已有与它相等的记录；插入的顺序与序号不变 |
| 打开运行（`conversionSink.ts:87-92`） | 读出全部单元取 id | 逐页读单元，只留 id | 相同集合 |
| 校验：单元（`validation.ts:88`） | 读出全部单元 | 不改 | 单元数随行数增长但量级小（参考数据 60 万行 220 个单元） |
| 校验：历史行处置（`validation.ts:200-202`） | 读出全部行处置再取有历史的 | 逐页读行处置，只留有历史的 | 同一组行；之后与历史限制的比对（`:203-214`）不改 |
| 校验：内容（`validation.ts:191`）与激活前的内容核对（`runner.ts:627`、`:1216`、`:1350`） | `verifyUnchanged` 本来就逐条消费，源头先读全表 | 源头分页 | 结果相同 |
| 激活回执的生成（`runner.ts:767-793`） | 读出全部记录再按种类过滤 | 逐页读，只留三种：旧写入方排空、事件族切换、来源记录（`domain/epochSwitch` 的一个收集函数，生成与核对共用） | 内容相同，顺序为主键顺序 |
| 激活前核对（`targetGeneration.ts:375-395`） | 读出全部记录，三组按顺序比摘要 | 用同一个收集函数；每组按多重集合比较（两边各算每个元素的摘要、排序后逐个相等） | 由「序列相等」放宽为「多重集合相等」（proposal §5 第 6 条）：v0.20.0 写下的激活回执是旧顺序，新代码读出的是主键顺序 |
| 追溯（`application/epochSwitch/trace.ts`） | 已是逐条消费 | 不改 | 列举顺序变为主键顺序；一个来源行有多条行处置时，取作「第一条」的那条随之变化（proposal §5 第 4 条） |

## 3. 导出 v2

### 3.1 文件

本机部署写在操作根下 `runs/<runId>/receipt-export-v2/`（目录名带格式版本，以后再换格式不会再撞上旧目录，见 §3.3）：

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
- 行按约 1 MiB 字符一块交给文件（或工件端口）；读库的页大小按 §2.1 自适应。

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
  "order": { "provider": "postgresql", "collation": "libc:en_US.utf8" },
  "runId": "emr_…"
}
```

- `order`：SQLite 为 `{ "provider": "sqlite", "collation": "binary" }`；PostgreSQL 取当前库的区域提供方与排序规则
  （`pg_database` 的 `datlocprovider` 与 `datcollate`，ICU / 内置区域时取 `datlocale`）。只是说明，不参与任何判断。
- 清单的字节是 `canonicalSchemaJson(清单)`，导出摘要是这串字节的 `bytesDigest`（与 v1 同一个函数）。各文件的摘要在写出时边写边算。
  清单只随文件数变化，与行数无关（约 1 KB）。

### 3.3 写出（本机部署）

导出开始时删除导出目录里遗留的 `*.tmp`（上一次中断留下的，可能有 GB 级；这时持有操作锁，没有别的写入者）。

每个文件：

1. 以独占方式新建临时文件 `<文件>.<uuid>.tmp`，逐页写入，边写边累计摘要、字节数、行数；写完 `fsync`、关闭。
2. 已有 v2 清单时（§3.5），先拿这个文件的摘要与字节数比清单：不同即 `v3-receipt-export-conflict`，临时文件删除，正式文件不动。
3. `link(临时, 正式)`：成功即完成。正式文件已存在时：
   - 大小相同且摘要相同（流式读一遍算摘要）：相同，不动它；
   - 正式文件更短，且它的全部字节等于临时文件的开头（两个文件流式比较）：是写到一半的残留，用临时文件替换（`rename`）；
   - 其他：`v3-receipt-export-conflict: <路径>`，正式文件不动。
4. 删除临时文件（若还在），同步目录。

六个文件写完再写 `receipt.digest`，规则相同。最后在一个事务里 `saveExport`：已有导出行时必须字节相同（现有逻辑，`metaStore.ts:870-883`），
否则写入（路径、导出摘要、清单字节）并在 `migration_runs` 记下导出摘要。

v2 不写 v1 的 `runs/<runId>/receipts/`：v1 的导出若写出了文件、却没能把那个 GB 级的值存进库（PostgreSQL 单个字段上限 1 GB），
旧目录里会留下与 v2 内容不同的同名文件，写一次的规则会让 v2 永远冲突。旧目录原样留着，不读不写。

内存：一页行、这一页拼成的缓冲、几个摘要状态。与行数无关。

### 3.4 托管部署

托管部署没有持久的操作根：`bootstrap/epochMigrationHosted.ts:369` 装配 `receiptStorage: 'meta-only'`，`targetGeneration.ts:316-322` 因此把操作根传成 `null`。v2：

- 选项改名：`receiptStorage: 'operation-root' | 'artifact-port'`（原 `'files-and-meta'` / `'meta-only'`），托管部署用后者。
- 编排把这次操作的工件端口交给导出：`deps.journal.artifacts?.(operationId)`，托管时是 `createHostedEpochArtifactPort`（`metaJournal.ts:122-127`、`:146-198`）。
  必须用这个未登记的端口，不能经 `session.artifacts()` 登记（`application/epochSwitch/session.ts:481-509`）：登记过的工件每次打开会话都会被
  `materializeEpochArtifacts` 全部取回（`session.ts:387-398`），导出文件不需要这样。
- 每个文件以 `artifacts.put('runs/<runId>/receipt-export-v2/<文件>', <逐页产生字节的异步迭代>)` 交给端口。端口先把字节写进本次作业的临时目录并算摘要，
  再取回到工作路径、重算一遍摘要，然后按 4 MiB 分块上传并登记分块清单（`metaJournal.ts:153-172`、`infrastructure/epochSwitch/fileJournal.ts:335-372`）。
  所以每个文件在作业临时盘上占两倍大小，多读两遍。返回的摘要必须等于导出自己算的摘要，否则 `v3-receipt-export-conflict`。
- 重做时端口照样逐块上传；同名同摘要的去重由平台一侧决定，这里不假设。
- 目标库与操作日志存清单，同本机部署。导出行的 `path` 为 `null`。托管部署只存六个数据文件；`receipt.digest` 是本机目录里方便查看的副本，
  导出摘要本身在库里的导出行与操作日志的清单旁边。
- 没有工件端口时（只有用例这样装配）只算摘要、不存文件。

**备选（proposal §5 第 5 条）**：托管部署不上传文件，只存清单；内容仍在新库的元数据表里，需要时可以按同样的顺序重新生成并用清单核对。
少一处改动、少一份上传与两倍的临时盘，但与 v1 相比操作的工件库里不再有回执内容。推荐上传。

### 3.5 已有导出

导出开始时先读导出行的摘要、路径与字节长度（`receiptExportHead`，不读字节）；只有不超过 64 KiB 的才读出字节、按 v2 清单的结构解析，解析成功的是 v2，其余都是 v1。
v1 文档最大可达 1 GB，不为了判定格式或丢弃它而把它读进内存（实现门 P2-2）。

| 已有导出行 | 运行状态 | 做法 |
| --- | --- | --- |
| 无 | — | 按 §3.3 / §3.4 写出并存入 |
| v2 清单 | `validated` | 重新生成；逐文件先比清单（§3.3 第 2 步），再按 §3.3 修补缺失或残缺的文件；新清单必须与已存的字节相同 |
| v2 清单 | `activated` / `retired` | 直接返回已存的摘要与路径，不读不写文件 |
| v1 文档，且操作日志里已有这次运行的 `receipt-export.json` | 任意 | 直接返回已存的摘要与路径，不重新生成、不写文件 |
| v1 文档，操作日志里还没有 `receipt-export.json` | `validated` | 在一个事务里删除导出行、把 `migration_runs.receipt_export_digest` 置空，再按 v2 导出 |

- 「操作日志里已有」由编排判断并作为入参传入（§5）：编排把导出字节写进操作日志（`runner.ts:653-657`、`:1240-1244`）之后，
  才把导出摘要存进日志里的运行（`:659-669`、`:1246-1256`）、才生成激活回执。日志里没有这份工件，新库之外就没有任何东西绑定 v1 的摘要，换成 v2 是安全的。
- 第四行让同一版本续做、已经把 v1 写进日志的运行照旧走完：激活回执、日志里的工件都绑定 v1 的摘要；编排随后照旧把库里的字节写进日志，
  日志里已有相同字节，是空操作。
- 第五行是设计门指出的情形（§9 第 1 条）：托管部署的构建标识是常量（`bootstrap/epochMigrationHosted.ts:497`），人工流程默认也是
  （`bootstrap/epochMigration.ts:745`），换上修复版后同一次运行会续做到导出；v0.20.0 若已把 24 MiB～1 GB 的 v1 文档存进库，
  却因托管回调每次最多 32 MiB（`metaJournal.ts:200-205`）没能写进日志，留着它就会每次重做都失败。
- v1 在 `activated` / `retired` 状态下仍会按存着的文档写出并核对文件（`receiptExport.ts:64-66`、`:105-118`）；v2 在这两种状态下不再碰文件。

### 3.6 编排与进度

- `runner.ts:644`、`:1231` 调用 `exportReceipts` 时多传：工件端口（`deps.journal.artifacts?.(operationId)`）、进度回调、
  日志里是否已有这次运行的 `receipt-export.json`（`deps.journal.readArtifact(...) !== null`）。
- `targetGeneration.ts` 的 `exportReceipts` 按 `receiptStorage` 选择写操作根还是工件端口。
- 进度：每个文件开始与结束各一行，期间按进度回调的既有节流（3 秒）报行数，
  格式 `[db migration] validation: receipt export units.ndjson 120000 rows (…s elapsed)`。v1 在这一步没有任何输出，大库上看起来像卡住。
- `db migration receipt <op> run`（`application/epochSwitch/application.ts:86-104`）不改：它打印操作日志里那份工件，v2 是清单，v1 运行仍是全文。

## 4. 取舍

1. **按键分页而不是游标**。PostgreSQL 的普通游标要在一个事务里声明和取数；建在目标连接上的流，调用方在两页之间会在同一个串行连接上执行别的语句
   （例如激活前的内容核对边读内容回执边做文件检查，读端口的调用方并不知道自己在消费哪种流），事务要么挡住它们、要么被它们插进来；
   `WITH HOLD` 游标在提交时把整个结果在服务端物化一遍。按键分页每页一条独立语句，两种库写法相同。
2. **PostgreSQL 按库的排序规则**，理由见 §2.2。代价是两种库导出的字节可以不同；导出摘要只在同一个新库上比较（重复导出、激活回执），这一点不受影响。
3. **库里只存清单**。v1 在库里存的全文与同一个库里的元数据行重复；单个值又受 PostgreSQL 1 GB 字段上限约束。
4. **换目录**，理由见 §3.3。
5. **激活核对放宽为集合比较**。这三组记录在回执里的先后没有含义（它们只是读出时的顺序）；不放宽的话，v0.20.0 写下激活回执后中断、
   再由修复版续做的运行会以 `v3-activation-evidence-mismatch` 停住。

## 5. 契约变化一览

| 位置 | 变化 |
| --- | --- |
| `TargetGenerationHandle.exportReceipts`（`application/ports/epochSwitch.ts:308-311`） | 入参加 `artifacts?: EpochSwitchArtifactPort`、`progress?: MigrationProgressCallback`、`exportPublished: boolean`（日志里是否已有这次运行的 `receipt-export.json`） |
| `MigrationMetaReadPort`（同文件 `:363-410`） | 签名不变；顺序注释按 §2.2 改写 |
| `MigrationMetaStore`（`metaStore.ts:65-96`）与 `createMigrationMetaStore` | 接口加 `scan(table, where)`、`restrictionRows(runId)`、`discardExport(runId)`（§3.5 第五行，只在 `validated` 时可用）、`receiptExportHead(runId)`（导出行的摘要、路径与字节长度，不读字节）；工厂加可选 `paging?: { firstRows, maxRows, lowBytes, highBytes }`（默认 32 / 1000 / 8 MiB / 32 MiB），`withConnection` 沿用 |
| 持久化方言表（`platform/persistence/nativeDialect.ts`） | 加 `keyOrder`（§10.1 第 1 条） |
| `MigrationReceiptBundle`（`platform/persistence/migration/run/types.ts:471-479`） | 改为 v2 的 `receipt.json` 形状（`version: 2`，去掉 `records` / `restrictions` / `units`） |
| `MigrationReceiptFiles`（`receiptExport.ts:13-18`） | 由 v2 清单类型取代 |
| `createTargetGenerationPort` 的 `receiptStorage` | 取值改名为 `'operation-root' \| 'artifact-port'` |
| 持久内容 | `migration_receipt_exports.bytes` 与操作日志 `runs/<runId>/receipt-export.json` 存清单；导出目录改为 `runs/<runId>/receipt-export-v2/`；表结构不变 |

## 6. 失败模式

| 情形 | 结果 |
| --- | --- |
| 写文件中途进程退出 | 临时文件留下，正式文件不存在或是残缺的开头；重做时先删遗留的临时文件，再重新写，残缺的开头按 §3.3 替换 |
| 文件写完、导出行未入库时退出 | 重做时文件相同、不动，入库 |
| 已提交的文件被改成别的内容（不是残缺的开头） | `v3-receipt-export-conflict: <路径>`，不覆盖（与 v1 相同） |
| 磁盘满 | 写文件出错，这一步失败；腾出空间后重做 |
| 托管上传失败 | 这一步失败；重做时重新上传 |
| v0.20.0 留下未进日志的 v1 导出行 | 换成 v2（§3.5 第五行） |
| 两次导出之间库的排序规则变了（例如在 `validated` 状态下升级了操作系统的区域库） | 文件顺序不同，`v3-receipt-export-conflict`；新建运行即可。只有理论上的可能 |

## 7. 测试策略

均在 `packages/backend/tests/`，涉及库的用例两种库都跑（`describeV3Providers`）。

1. **分页读取**（新文件 `rfc637-meta-store-scan.test.ts`）：分页参数注入为很小的值，写入跨多页的行处置、内容回执、记录、历史限制、单元：
   - 逐页读出的行与一次 `ORDER BY` 主键取全表完全相同（无重复、无遗漏、顺序一致）；
   - 按来源键（等值前缀到 `source_key`）、按单元（非主键过滤）、按运行读历史限制（等值前缀为空）三种条件都正确；两次运行的历史限制按 `task_id` 交错跨页时只取到本运行的行；
   - 包一层连接记录每条语句：读这五张表的语句返回的行数不超过当时的页行数；页的字节超过上限后下一页行数减半、低于下限时翻倍；一行超过上限时页行数降到 1 仍能取完；
   - 在事务连接上读同样正确；
   - PostgreSQL：主键里含大小写、标点、非 ASCII 字符，使库的排序与字节序不同，逐页读出的顺序与一次 `ORDER BY` 相同、无遗漏。
2. **导出 v2**（改写 `rfc395-v3-receipt-export.test.ts`）：
   - 各文件内容等于对应读法逐行写出的结果；清单里的摘要、字节数、行数、`order` 与文件和库相符；导出摘要等于清单字节的摘要；库里与操作日志里存的是清单；
   - 重复导出是空操作，字节相同；
   - 已提交的文件被改成不同内容：冲突、文件不动；库里存了不同字节：冲突；已有清单而重新生成的某个文件与清单不同：冲突，正式文件不动；
   - 空文件、被截断的文件不妨碍重做，重做后文件完整；遗留的 `*.tmp` 在导出开始时被删除；
   - 库里已有 v1 文档（按 v1 的写法造一份）且 `exportPublished` 为真：直接返回它，不建 `receipt-export-v2/`；为假：导出行换成 v2 清单，`migration_runs` 的导出摘要随之更新；
   - `activated` 状态下已有 v2 清单：直接返回，文件被删也不重写；
   - 行数 10 与 1000 时清单长度只差数字位数；导出期间读五张表的语句返回的行数不超过页行数（只统计这五张表；小表经 `select` 读，不在此列）。
3. **托管**（同上文件加用例，另在 `rfc395-v3-hosted-job.test.ts` 补托管装配的一条）：假工件端口记录 `put`，各文件以约定的名字上传，
   内容与本机写出的文件逐字节相同，摘要一致；端口返回不同摘要时冲突；没有端口时只算摘要；导出文件不出现在日志的 `payload.artifacts` 里。
4. **收尾去重**（`rfc395-v3-meta-store.test.ts` 加用例）：汇总记录里与某个单元记录相等的被跳过，其余按原顺序、原序号写入；重做收尾不重复写入。
5. **激活核对**：激活回执里三组记录换个顺序仍通过；内容不同（少一条、改一个字段）以 `v3-activation-evidence-mismatch` 失败；收集函数只留三种记录。
6. **追溯**：一个来源行有两条行处置时，追溯结果取主键顺序的第一条（锁定新的行为）。
7. **收尾处置与装载拒绝**：改为分页后结果与改动前相同（现有用例覆盖；跨页情形加一条，按单元的拒绝列表比集合与重放后的单元摘要，不比列表顺序）。
8. **`db migration receipt <op> run`**：v2 运行打印清单。
9. **编排**：两处调用点把 `exportPublished`、工件端口、进度回调传给导出；日志里已有 v1 工件时为真（用例用 `rfc395V3SwitchFixture` 的替身目标检查入参）。
10. **源码层守卫**（新文件 `rfc637-receipt-export-guards.test.ts`）：`receiptExport.ts` 不出现 `collectMigrationRows`；
    `metaStore.ts` 里四个读法与 `restrictionRows` 的实现不调用 `select(`；`validation.ts`、`targetGeneration.ts`、`runner.ts` 不再对 `records(` / `dispositions(` 调用 `collectMigrationRows`。
11. **既有用例**：`rfc395-v3-validation.test.ts` 里断言导出字节的两处、`rfc395-v3-meta-store.test.ts`、`rfc395-v3-target-load.test.ts`、
    `rfc626-sink-load-rejection.test.ts` 里依赖读出顺序的断言，按主键顺序改写；只断言条数的不动。
12. **规模验收**（不进 CI，plan T7 记录命令与数字）：proposal §6 第 1、2、5 条。

## 8. 文档

`docs/dev-gotchas.md` 加一条：随行数增长的元数据表按「等值前缀 + 其余主键列的行值比较」分页读（反例与查询计划见 §2.1），页按字节收；
不要构造与行数成正比的单个值——Bun 单个字符串最长 2^31−1 个字符，超过即 `RangeError: Out of memory`；PostgreSQL 单个字段最大 1 GB。

## 9. 设计门处置

### 9.1 第一轮（2026-12-03，独立只读 subagent，只审功能；结论：需修改）

逐条对照源码复核后全部采纳。

| # | 级别 | 意见 | 处置 |
| --- | --- | --- | --- |
| 1 | P1 | 托管（与人工流程）的构建标识是常量，换上修复版会续做同一次运行；v0.20.0 若把 24 MiB～1 GB 的 v1 文档存进了库、却因托管回调 32 MiB 上限没能写进日志，§3.5 原样沿用 v1 会让每次重做都失败 | §3.5 加第五行：日志里还没有导出工件时，删除 v1 导出行与运行上的摘要，按 v2 重做；入参 `exportPublished`（§5）；用例 §7 第 2、9 条 |
| 2 | P2 | 导出之后仍有随行数增长的单份文档：转换汇总带全部记录与全部仅历史行处置、实际结果的计划带全部历史限制（及其摘要、排序、Markdown）、自动升级会话把历史限制抄进评估记录、回执、完成记录与日志；原文「导出修好以后，激活前的两处就是下一个」不对；验收的合成数据不经过转换汇总，测不到 | 原句改正；这一组列入 proposal §1.2 与 §3 第 1 条，说明为什么不挡失败的那台安装、怎样用数据确认；范围由用户决定（proposal §7） |
| 3 | P2 | 校验按运行读全部历史限制、把它们整体求摘要，与「全部分页」的目标矛盾 | 归入上一条的同一组（随仅历史行处置增长），在 proposal §3 写明；§2.4、§2.5 写清 `restrictions()` 与比对不改 |
| 4 | P3 | 一个来源行有多条行处置时，追溯取「第一条」，顺序变化会改变显示 | proposal §5 第 4 条改写；用例 §7 第 6 条 |
| 5 | P3 | `scan` 被其他文件调用，应进合同 | §1、§5 |
| 6 | P3 | SQLite 历史限制表的计划不是覆盖索引；PostgreSQL 带非主键过滤的计划未测 | §2.1 表格改正并补测 PostgreSQL（`r637/pgfilter.ts`） |
| 7 | P3 | 「转换结束以后不再变化」不准确（收尾还写记录）；应写明不预读、不在事务体里消费建在目标连接上的流；§4.1 对追溯的说法没有依据 | §2.3、§4.1 改写；守卫 §7 第 10 条 |
| 8 | P3 | 托管上传在临时盘上占两倍、重做会重新上传、必须用未登记的端口；选项名会误导 | §3.4 改写；选项改名（§5） |
| 9 | P3 | 截断修补与「不覆盖」的说法不一致；v1 在已激活状态下仍写文件；建议目录名带版本、记下排序、清理临时文件 | §3.3、§3.5、§6 改写；目录 `receipt-export-v2/`；清单加 `order`；导出开始时清理 `*.tmp` |
| 10 | P3 | 页只按行数限，一条处置可能带整行原文 | §2.1 页按字节自适应 |
| 11 | P3 | 进度行是用户可见变化；排序设置不止 `LC_COLLATE`；读端口注释要改 | proposal §5 第 7 条；§2.2 |
| 12 | P3 | 用例缺项 | §7 第 1～3、5～9 条补齐 |

## 10. 实现记录（2026-12-04）

### 10.1 与设计的出入

1. **排序说明进了方言表**（§1 原写「`platform` 不改」）：清单里的 `order.collation` 要按库取，直接写 `provider === …` 会被 RFC-359 的品牌分叉守卫（`tests/architecture/rfc359-w5-t19-provider-branch.test.ts`）挡下。
   改为在 `platform/persistence/nativeDialect.ts` 的方言表里加 `keyOrder`：SQLite 固定 `binary`，PostgreSQL 一条查询（区域列名随大版本不同，按行取 JSON：15～18 上 libc、ICU、`C`、内置四种区域实测）。导出只读这一项，不分叉。
2. **丢弃旧格式导出是元数据存储的一个方法**：`discardExport(runId)`，只在运行仍是 `validated` 时可用，否则 `v3-receipt-export-frozen`（§3.5 第五行）。
3. **新用例的分层**：`rfc637-meta-store-scan.test.ts` 用 V3 夹具、两种库都跑，列进 `scripts/ci/backend-shards.ts` 的迁移层（与 `rfc395-*` 同层，全量档在真 PostgreSQL 上跑）；其余三个新文件留在核心层。
4. 进度行用既有阶段 `validation`，明细 `receipt export <文件>`。

### 10.2 本机验证（集中验证，干净导出：`HEAD` 加本次改动的文件）

| 项 | 结果 |
| --- | --- |
| 静态检查 | 后端 `typecheck`、改动文件 eslint（`--max-warnings 0`）、prettier 通过 |
| 本 RFC 的新旧用例，SQLite | 8 个文件 52 条通过；RFC-637 的 25 条全部实际执行（无跳过） |
| 同上，PostgreSQL 17.12（tmpfs 容器，库排序规则 `en_US.utf8`） | 5 个文件 44 条通过，全部在 `[postgresql]` 下执行 |
| 变异检查（逐个撤掉修复，跑对应用例） | 7 处全部被抓到：激活证据改回按序比较、分页改回一次取完、旧格式导出一律沿用、取消对已存清单的预比、不清理临时文件、编排总说「未发布」、收尾不去重——各自让预期的用例变红 |
| 升级链回归（`rfc395-*`、`rfc398-*`、`rfc626-*`、`rfc637-*`，SQLite） | 385 个文件，3,608 条通过、75 条跳过、0 失败 |
| 规模：v0.20.0 的复现数据（38 万条约 6 KB 的行处置） | 导出 50.2 秒完成；`dispositions.ndjson` 2,479,768,890 字节（超过 2^31）；清单 1,121 字节；进程最大常驻 1.23 GB（v0.20.0 在同一数据上 25.6 秒失败、15.1 GB） |
| 规模：同一数据的十分之一（3.8 万条） | 导出 7.4 秒，最大常驻 1.30 GB——十倍数据不增加内存 |
| 独立核对 2.48 GB 的导出（Python 直接读 SQLite） | 各文件摘要、字节数、行数与清单一致；导出摘要等于清单字节的摘要；38 万行逐行等于库里同一主键顺序位置的那一行；行为紧凑 JSON |
| 整条升级：现网副本，SQLite | 退出码 0，249 秒，最大常驻 3.38 GB（12-02 的 v0.20.0 候选：244 秒、3.6 GB）；导出 2,486 个单元、2,122 条记录、920 条历史限制、4,315 条行处置、3,611 条内容回执，操作日志里的清单 1,179 字节 |
| 同上，37 个未结束任务原样保留 | 退出码 0，246 秒，3.81 GB（12-02：249 秒、4.0 GB）；37 个任务按设计结束 |
| 同上，PostgreSQL（v0.19.2 一键迁移、未 finalize） | 退出码 0，597 秒，最大常驻 3.93 GB（12-02：544 秒、4.32 GB）；墙钟多出的部分来自同时在跑的 PostgreSQL 矩阵用例，CPU 时间 209.9 + 68.5 秒对 206.3 + 67.3 秒；清单记 `libc:en_US.utf8` |
| 格式对照（同一个升级后的库） | 用 v0.20.0 的代码从同一个库重新生成 v1 导出，与 v2 的各文件按行比较：单元、记录、历史限制、行处置、内容回执、表回执、identity 高水位的行集合全部相同 |

### 10.3 实现门处置（2026-12-04，独立只读 subagent，只审功能；结论：需修改）

逐条对照源码复核后全部处置；没有发现读写结果错误的缺陷。

| # | 级别 | 意见 | 处置 |
| --- | --- | --- | --- |
| 1 | P2 | 托管与人工流程走的是 `runner.ts` 的分段调用点（只有自动升级设 `direct`），它的三个入参没有用例；托管上传的接线也没有 | `rfc637-runner-export-wiring` 加人工流程两例（三个入参；`after-receipt-export` 中断后为「已发布」）；开关旅程（真实目标、`artifact-port`）在激活后核对：`db migration receipt <op> run` 给出 v2 清单，六个文件都能按清单摘要从操作工件库取回，且不在会话的登记工件里 |
| 2 | P2 | 替换未发布的 v1 导出前，先 `SELECT *` 把最大可达 1 GB 的字节读出来（PostgreSQL 若以文本格式回传 `bytea`，超过约 512 MiB 根本读不出，运行会永远卡住） | 新增 `receiptExportHead`：先读摘要、路径与 `length(bytes)`，只有不超过 64 KiB 才读字节（§3.5）；用例：20 万字节的 v1 文档被替换，期间没有一条语句读该表的整行 |
| 3 | P3 | `receipt.json` 没有开始 / 结束进度行 | 补上；用例核对每个文件的开始行与带行数的结束行 |
| 4 | P3 | 托管不存 `receipt.digest`，与 §3.1、§3.4 不符 | §3.4 改写（导出摘要在库与清单里，托管不另存） |
| 5 | P3 | 行按约 1 MiB 字符一块写，不是一页一个缓冲 | §3.1 改写 |
| 6 | P3 | §2.3 说两条规则「由守卫锁定」，实际没有守卫 | §2.3 改写为接口注释加逐一核对 |
| 7 | P3 | §5 缺 `discardExport` | §5 补 `discardExport`、`receiptExportHead` 与方言表的 `keyOrder` |
| 8 | P3 | 校验失败时报告里内容漂移的列举顺序也随之改为主键顺序 | proposal §5 第 4 条补上 |
| 9 | P3 | 守卫的正则匹配不到经 `target.trace()` 收集记录的旧写法 | 守卫改为要求两处都经 `collectActivationEvidence`，并以 `HEAD` 的旧代码确认新正则能匹配旧写法 |
| 10 | P3 | 缺用例：同长不同字节与更长文件的冲突、导出自己的清单不符、托管带已提交清单时行变了、有文件无导出行的续做、无清单时截断文件的补全、装载拒绝跨页 | 逐条补上（`rfc395-v3-receipt-export`、`rfc637-meta-store-scan`）；「10 行与 1000 行清单长度」由 §10.2 的规模实测（3.8 万与 38 万行：1,119 与 1,121 字节）代替 |

### 10.4 CI 与发布（2026-12-04）

| 项 | 结果 |
| --- | --- |
| 主 CI 47302160250（`62451e485`，含 `fb565de42`） | 红两格，都由本 RFC 的提交引起：后端第 2/4 片，RFC-317 守卫账本没有登记新守卫文件 `rfc637-receipt-export-guards.test.ts`（`release-upgrade-matrix-guards.test.ts` 的行数也随 `62451e485` 变了）；迁移第 4/8 片，`rfc395-v3-receipt-export` 的第一条 PostgreSQL 用例报 `RFC-395 fixture connection is closed`。CI 设了 `AW_TEST_FIXTURE_CACHE_DIR`，进程里第一条用例安装目标库时从集群模板克隆新库、关掉旧连接并替换 `h.target`；改写后的测试辅助函数在安装之前就把 `h.target` 存成了默认参数。本机不设缓存目录时同一种子也复现不了，设上之后旧文件的第一条 PostgreSQL 用例同样失败 |
| 修复 `d5b21c245` | 守卫清单登记新文件（不扫语料、断言不存在、没有负 fixture）并更新矩阵守卫的行数；两个辅助函数在安装之后再取 `h.target`。本机：设缓存目录，CI 的种子 60474 下冷、热缓存各 26 条全过，种子 11、4242、90001 下 PostgreSQL 各 13 条全过；读守卫清单的 23 个文件 242 条通过 |
| 主 CI 47304928146（`d5b21c245`，全量档） | 30 个作业全部通过（另 3 个是不适用的定向档与纯文档档，跳过） |
| 发版 | 发版工作流 47306795610（tag `v0.20.1` → `d5b21c245`，09:28～10:00 UTC）全部通过：四个平台构建各 1～2 分钟；升级门的集合 8 个版本（v0.1.0、v0.10.0、v0.16.3、v0.18.10、v0.18.18、v0.18.19、v0.19.2、v0.20.0），前七个由候选自动从 epoch 1 转换、经本 RFC 的回执导出——Linux 31 项通过（SQLite、无旁车 SQLite、逐级链，v0.18.18 起另有 PostgreSQL 与受限角色 PostgreSQL；29.2 分钟），macOS 16 项（13.7 分钟）、Windows 16 项（24.7 分钟）通过；发布作业上传四个资产并公开（10:00:51 UTC）。工作流结束后写入标题与中文说明；下载的 macOS 资产 SHA-256 与 GitHub 给出的摘要一致，`version` 输出 `agent-workflow v0.20.1` |
| 发布后登记 | `registry.ts --write`：82 个发布版、58 个 L1 构建；v0.20.0 之后没有结构变化，v0.20.1 与 v0.20.0 同一构建（`sha256:dbdbde6f…`），门的集合里最新登记的版本由 v0.20.0 换成 v0.20.1，夜间加分片 `linux-v0.20.1`；`registry.ts --check` 通过。`seed-ledger.ts check --write-coverage`：58 个构建 / 82 个发布版，0 个失败构建，36 项已批准豁免；该构建的条目只多一个 tag，种子与豁免不变（18 项豁免是用户 12-04 为这个构建批准的）。矩阵用例 `57-v0_20_0-*` 的 tag 加上 v0.20.1。本机：登记、覆盖与矩阵守卫等 12 个文件 106 条通过（4 条跳过是 RFC-319 全量跑后才执行的对账），发版脚本用例 24 条通过 |
