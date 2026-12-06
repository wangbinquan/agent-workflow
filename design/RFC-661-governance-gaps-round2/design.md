# RFC-661 技术设计：治理补洞第二轮

源码路径如无特别说明均相对 `packages/backend/`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **持久化面规则**（`tests/architecture/rfc294Gates.ts:659-691` 的分层门、`tests/architecture/architectureReport.ts:2951-2955` 的报告、`.dependency-cruiser.cjs` 的 depcheck）：
   - **“表面”只指表对象**：`@/platform/persistence/sessionTables`（`tablesOf` 等按会话给表的入口）与 `platform/persistence/schema/` 里导出 Drizzle 表对象的模块（以扫描
     `sqliteTable(` / `pgTable(` 的导出为准，设计门列全）。持久化**机制**——迁移与 epoch 编排、provider、方言、`canonical` 这类纯工具、`PersistenceDb` / `PersistenceTx` 句柄类型——
     不算：system-operations 的 domain / application 合法地使用迁移词汇（HEAD 上约 30 个文件），应用层端口按设计以句柄类型声明 tx-bound 参与者（29 处类型导入）。
   - **规则**：domain、engine 不取表面（类型与值都不许）；application 只许精确登记的类型取用（今天一处：`task-execution/application/ports/taskSplit.ts` 以类型取插入行形状）；
     inbound 与传输目录（`platform/http`、`platform/websocket`、`platform/mcp`、`server.ts`）不取表面，也不取 `@/db/client` 的库句柄值（HEAD 上均为 0）。
   - 旧规则（`schema-table-import` 的 `src/db/schema`、`inbound-db-import` 与 `domain-adapter-import` 的 `src/db`、报告 `route-to-db` 的 `routes/`）改键到上述表面；已无源目录的
     注明为墓碑，计数不变。
2. **开账快照**：`INITIAL_DEBT`、`INITIAL_HORIZONTAL_DEBT` 改为当前账本的哈希集合，并加一条自检：快照与账本逐条相等（清偿时两边同批删）；`CONTENT_DEBT_SUCCESSORS` 保持语义。
3. **`removeWhen`**：按 RFC-654 附录 A 与 review-2026-12-06 F31 反推的分批（第 8～12 批、W4-E8、S15、收门）逐条改指；门对 `removeWhen` 的格式要求不变。
4. **RFC-552**：`Kind` 去掉 `debt`，或断言 `debt` 为空——设计门裁定。
5. 与 RFC-660 冲突的文件（账本、rfc317 门）在 RFC-660 推送之后再改。

## 1. 改动

由设计门按模拟列全（只改 `tests/`、`architecture/`、`.dependency-cruiser.cjs` 与文档）。

## 2. 测试策略

每项一条负对照：合成的 domain / inbound / 传输文件取持久化面 → 门报出；把已清偿的键连同账本条目加回 → 门报出（快照已收紧）；`removeWhen` 指向已完结的后继 → 门报出；
`public/operations` 清单加一条 `debt` → 锁报出。

## 3. 偏离与余项

- **无偏离**。
- **余项**：S17 各批此后在清偿时同批删快照哈希（写进 S17 的做法）。

## 4. RFC-294 演进

- **本步承担**：S19 全部。
