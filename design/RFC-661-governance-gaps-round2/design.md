# RFC-661 技术设计：治理补洞第二轮

源码路径如无特别说明均相对 `packages/backend/`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；按设计门修订）

1. **持久化面（设计门按 `45a816527` 列全，46 个文件）**：
   - 入口：`platform/persistence/sessionTables.ts`（`tablesOf`、`liveSchemaOf`、`PersistenceTables`）、`platform/persistence/schema/tables.ts`（`PersistenceTables`、
     `NativeTableSets`、`RuntimeSchemaBinding`）；
   - 表的物化与表对象：`platform/persistence/schema/drizzle.ts`（唯一的 `sqliteTable(` / `pgSchema().table(` 处；PostgreSQL 不用 `pgTable(`）、
     `platform/persistence/schema/nativeTables.ts`、`platform/persistence/migration/epoch1/tables.ts`（冻结的 epoch-1 表）、`bootstrap/persistenceSchema.ts`（按名导出全部表对象）；
   - 表定义文件 `<context>/infrastructure/persistence/<name>Schema.ts`（21 个：18 个模块 + atomic-apply / committed-events / content）与其出口 `<context>/composition/schema.ts`（19 个）。
   - 完备性由结构扫描证明：导出或按名转出表对象的 47 个文件，42 个在上面的路径里，另 5 个是同时导出装配函数的模块 composition 根（code-capability、intent、
     knowledge-evolution、resource-catalog、run-observability 的 `composition.ts`；`server.ts` 经 resource-catalog 的根取路由挂载函数，所以它们不算持久化面），逐个列名；
     `src/db/observation.ts`、`graphDevelopment.ts` 两个表转出（8 张表）也算持久化面——只留在 `src/db/` 的规则里时，application / engine 以类型取它们没有任何规则看见
     （实现门 (b)）；`src/db/` 其余文件（库句柄等）仍归 `src/db/` 的规则。列名的 composition 根本身不算持久化面，但传输目录不得从它们取表名（`transportRootTableImports`：
     命名导入取到表名、命名空间导入、`export *`、动态 import 或 `require` 都算；实现门 (a)）。`.dependency-cruiser.cjs` 的终点正则与 `PERSISTENCE_SURFACE` 是同一定义的两份，
     用例逐文件比对两者（终点 = 持久化面 ∪ `src/db/`），防止漂移。持久化**机制**（迁移与 epoch 词汇、provider、方言、`schema/canonical`、`PersistenceDb` 句柄类型）
     不算：约 32 个 domain / application 文件合法地用迁移词汇，29 个 application 端口以句柄类型声明 tx-bound 参与者。
2. **规则**（`tests/architecture/rfc294Gates.ts` 新增两条，旧规则不改键、只加）：
   - `persistence-surface-import`：domain / engine / inbound 取持久化面（类型与值）、application 取它的值；
   - `application-persistence-type-import`：application 以类型取持久化面，只许 rfc376 `KNOWN` 精确登记（今天一条：`task-execution/application/ports/taskSplit.ts`，
     后继 S15）。两条分名，是因为门的键是“规则 | 文件 | 说明符”、不含边的种类：同名时 `taskSplit.ts` 再加一个值导入会被登记的类型条目放过。
   - 只看一层导入：`platform/contracts/taskArchive.ts:3,68-74` 以 `PersistenceTables` 造 `TaskArchive*Section` 行类型，经 collaboration / task-execution 的
     `application/ports/taskArchiveSections.ts` 间接到 application——这条路径记为余项，不登记。
   - `domain-adapter-import` 与 `inbound-db-import` 的 `src/db` 仍是活规则（`src/db/` 还有 7 个文件），不改键；`schema-table-import` 的 `src/db/schema`、
     `domain-adapter-import` 的 `ws` / `routes` 两支注明为墓碑。报告 `route-to-db` 的源改为模块 `inbound/`（`routes/` 一支墓碑）、`transport-to-db` 的源加 `platform/http`
     与 `server.ts`，终点都改为“`src/db/` 的值边 + 持久化面的任何边”；depcheck `no-routes-to-db`、`no-transport-to-db` 同步（值边；路径正则里的点写 `[.]`，
     `depcheck-gate.test.ts` 按源码原文构造正则）。`no-services-to-routes`、`no-util-to-upper` 注明墓碑（`no-auth-to-services` 已是）。`.dependency-cruiser.cjs` 在仓库根。
   - 同类射程顺手补齐（本会话裁定，HEAD 上均为 0）：composition 门（`compositionForbiddenFiles`）把以值取 `platform/persistence/sessionTables` 记为违规（composition 合法地
     转出表定义，所以只加这个入口，不加整个持久化面）；`rfc349-provider-cutover` 的 `isBusinessOrTransport` 认模块 `inbound/`、`platform/http` 与 `server.ts`
     （`mcp`、`routes`、`services`、`ws` 留作墓碑）。各带负对照。
   - **计数**：`module-layer-violations` 0 → 1（登记的那一条；按 RFC-294 design §13.3，新增例外同一提交把 max 提到 1，理由以 `max=1: RFC-661` 开头），后继改指 S15；
     其余计数（`route-to-db`、`transport-to-db` 等）不变（0）。
3. **开账快照**：`INITIAL_DEBT`、`INITIAL_HORIZONTAL_DEBT` 改为两份账本的哈希集合（49 / 2），纯函数 `snapshotDelta` 钉住“快照 = 账本”。快照 = 账本后，“已清偿的键不在任何处活着”
   由 rfc317 门（实测集合 = 账本 = 快照）推出，S17 余下各批的专属锁不再取全仓语料：只断言批次键不在账本、改动文件逐个不引用那几张表、owner 文件不越界，负对照只在
   改动文件上跑（新辅助 `tests/helpers/closedTableCrossings.ts`，扫描器逐文件判定，结果与全仓扫描相同）；RFC-660 的锁按此改写（本机 3.19 s → 0.75 s），
   `architecture/guard-manifest.json` 里它的 `corpusScanner` / `minCorpusFiles` 同批改为 `false` / `null`。RFC-654～659 的锁保留（已是一次扫描，回改只省几秒），只改注释里
   “INITIAL_DEBT 仍持有其哈希”。增长规则：增加哈希（例如 owner 订正新生跨越）要在该批 RFC 里写明理由（RFC-294 design §13.3）；刻意的三处同改（代码 + 账本条目 + 哈希）
   按设计能过 rfc317 门，只由有专属锁的键挡住。
4. **`removeWhen`**：门改为开放后继词表 `OPEN_SUCCESSORS`（S17 第 8～12 批、S17 收门、W4-E8、S15）：每条 `removeWhen` 以且仅以其中一个开头（其后为结尾、空格、括号或冒号），
   每个词至少被一条引用——清偿某后继的最后一条时同批删掉这个词，已完结的后继（RFC-395 T11、S17 第 1～7 批）不能再写入。横向账本原有的 `/^RFC-395 /` 检查由此替换。
   51 条的去向：第 8 批 11、第 9 批 5 + 横向 2、第 10 批 8、第 11 批 7、第 12 批 10、W4-E8 4、S15 3、收门 1。
5. **RFC-552**：`Kind` 去掉 `debt` 与 `successor`，改为三类的 `KINDS`（保留 `descriptor factory`，design §3.2 的类别，今天未用）；类型检查拒绝 `debt` 键，运行时 `unknownKinds`
   也拒绝（防强转），带负对照。

## 1. 改动

设计门模拟 20 个文件：`.dependency-cruiser.cjs`；`architecture/counts.json`（`module-layer-violations` max 1，route / transport 的说明）；`architecture/guard-manifest.json`；
`packages/backend/tests/architecture/{rfc294Gates.ts, architectureReport.ts, rfc294-review-module-layer-rules.test.ts, rfc376-structural-guards.test.ts, rfc317-table-ownership.test.ts,
tableOwnership.ts}`；`packages/backend/tests/{depcheck-gate.test.ts, rfc552-public-operations-exemption-lock.test.ts}`；两份账本 JSON；`rfc654～rfc660-*-boundary.test.ts`（注释；RFC-660 改写）；
新增 `tests/helpers/closedTableCrossings.ts`。本会话另加：`tests/architecture/rfc349-provider-cutover.test.ts`（传输目录与负对照）与 composition 门的 `sessionTables` 一项
（`rfc294Gates.ts`、`rfc376-structural-guards.test.ts` 的负对照）。

## 2. 测试策略

- 每条新规则的负对照：合成的 domain 类型导入、engine 值导入、application 值导入与新的类型取用、inbound 值导入（同时抬高 `route-to-db`）、`platform/http` 类型导入与
  `server.ts` 取 `@/db/client` 的值（抬高 `transport-to-db`）、删掉登记的 `taskSplit` 导入（过期的 `KNOWN` 条目）、放在持久化面路径之外的表文件（完备性）、列名的 composition 根
  不再转出表；depcheck 的路径用例（inbound、`platform/http`、`server.ts`、持久化面终点；机制文件与非传输目录不被吞）与 `bun run depcheck` 实跑保持 0；
- 快照：已清偿的键连同账本条目加回 → 红；清偿后留下哈希 → 红；正常清偿（代码 + 条目 + 哈希同删）→ 绿；
- `removeWhen` 写已完结的后继 → 红；词表里没人引用的词 → 红；基线门对改指后的账本 → 红（证明词表替换了旧格式检查）；
- RFC-552：`debt` 类在运行时与类型检查两处都红；
- composition 门以值取 `sessionTables` → 红、以类型取 → 不报；provider-cutover 的三个新传输位置 → 报、`infrastructure/` → 不报。

## 3. 偏离与余项

- **偏离**：无。
- **余项**：`taskArchive` 行类型的间接取用（§0 第 2 条）；表导出识别器认不出的几种写法（`import {t} …; export {t}`、`export const y = t`、`export * as ns`、改名的
  `nativeTableSets` 绑定、epoch-1 冻结表的按名转出——HEAD 上都没有，实现门小项 1）；`sessionTables.ts` 按整个文件算持久化面，业务层若用它的句柄辅助函数也会被报
  （今天没有，实现门小项 4）；`rfc395-session-table-imports` 的模式漏了 `historyQuerySchema.ts` 与 `projectionSchema.ts`（设计门 N5）；
  `taskSplit.ts` 的类型取用由 S15 清偿；RFC-654～659 的锁随各自模块下一次改动改用新辅助。

## 4. RFC-294 演进

- **本步承担**：S19 全部。

## 5. 设计门记录

派生只读 subagent（只审功能）在临时副本（HEAD `45a816527`）整批模拟：四个目标都能只改测试做到，模拟全绿（tsgo、eslint、prettier、`tests/architecture/` 1,516 例、
改动的用例与批次锁、`bun run depcheck`、架构报告），每条新规则都有会红的负对照。

- **阻断（文档，已改）**：原 §0 第 3 条“门对 `removeWhen` 的格式要求不变”与 G3 矛盾——横向账本的 `/^RFC-395 /` 检查会拒绝改指后的两条，“写已完结后继 → 红”也没有机制。
  采纳开放后继词表（§0 第 4 条）。
- **应修（全部采纳）**：S1 持久化面的定义写错（`schema/` 下没有导出表对象的文件、PostgreSQL 不用 `pgTable(`）→ §0 第 1 条按 46 个文件改写；S2 旧规则只加不换键、
  `module-layer-violations` 0 → 1 并改后继为 S15；S3 application 分值 / 类型两条规则；S4 `route-to-db` 的源改为模块 `inbound/`、传输加 `platform/http` 与 `server.ts`；
  S5 快照收紧的细节、批次锁的形状与增长规则；S6 AC-2 与 T5 / T6 的覆盖面；S7 数字按 `45a816527`；S8 `taskArchive` 的间接取用记为余项。
- **小项**：N1～N3 采纳；N4 两处同类射程本会话一并补上（§0 第 2 条末项）；N5 记为余项。

## 6. 集中验证（2026-12-06）

- **候选**：设计门模拟补丁原样应用到 HEAD `7e61b562f`（RFC-660 及其 CI 修复之后，干净应用），再加本会话的两处同类规则与负对照（§0 第 2 条末项）。
- **静态**：prettier、改动的 TS 文件 eslint `--max-warnings 0`、tsgo 0 错；`bun run depcheck` 通过（4,883 个模块，0 条违规）。模拟留下 5 个守卫文件的
  `guard-manifest.json` 行数未更新（读它的用例在 `tests/` 根目录），已按实际行数刷新。
- **用例（SQLite）**：选出 508 个文件——改动的用例、`tests/architecture/` 整目录、提到改动文件名的用例（含 `guard-manifest.json`、`counts.json`、两份账本）、全部扫源码树的
  用例——4,731 例过、1 例红：`rfc167-dynamic-workflow-engine` 的 approve 一例在四路并行负载下超过自设的 5 秒期限，既有时序余量；本 RFC 不改生产代码，这条用例只测生产行为。
- **架构报告**（`bun run architecture:report --gates`）：`module-layer-violations` 1、`route-to-db` 0、`transport-to-db` 0；其余计数由 `tests/architecture/` 对 `counts.json`
  的检查覆盖（全过）。

## 7. 实现门记录（2026-12-06）

另起的派生只读 subagent（只审功能）：**通过，带两条应修**，无阻断。逐条核对了七个问题：持久化面 46 个文件与 47 个表导出者对得上，机制不被误报；两条新规则按层、按种类报对，
`taskSplit.ts` 再加值导入会报出、删掉类型导入则 `KNOWN` 条目过期；计数只有 `module-layer-violations` 0 → 1（理由以 `max=1: RFC-661` 开头、后继 S15）；快照 = 账本（49 / 2），
“已清偿的键连同条目加回”与“清偿后留下哈希”都红、正常清偿绿；51 条 `removeWhen` 都恰好指一个开放后继、每个后继都有人用，与 RFC-654 附录 A 一致；RFC-552 的 `debt` 在类型与运行时
两处都拒绝；改过的断言都相等或更严。

- **应修（采纳）**：(a) 传输目录从列名的 composition 根取表名没有规则看见（根本身不算持久化面）→ 新增 `transportRootTableImports` 与负对照；(b) `src/db/observation.ts`、
  `graphDevelopment.ts` 的 8 张表被 application / engine 以类型取用时没有规则看见 → 两个文件并入 `PERSISTENCE_SURFACE`，带负对照（engine 以类型取 `@/db/client` 仍不报）。
- **小项**：1 识别器的漏网写法记为余项；2 两份正则加逐文件比对用例（采纳）；3 横向账本 `maintenanceRuns` 条目的措辞（“维护水位” → “维护运行记录”，采纳）；4 记为余项。
- **复验**：`tests/architecture/` 与 depcheck-gate 1,577 例过；改动的守卫与读 guard-manifest 的用例 59 例过；tsgo、eslint、prettier 无告警。
