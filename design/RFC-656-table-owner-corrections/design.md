# RFC-656 技术设计：四张表的归属订正

源码路径如无特别说明均相对 `packages/backend/src/`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **owner 订正**（以 RFC-294 design 为准，订正 RFC-395 `table-mapping.md` 的四行推定）：
   - `resource_grants`：identity-access → resource-catalog（RFC-294 design §4 模块表 resource-catalog/core 行、§7.1）；
   - `user_repository_transport_credentials`：identity-access → source-control（§4 source-control 行）；
   - `lifecycle_alerts`、`lifecycle_repair_audit`：system-operations → task-execution（§4 system-operations 行“不持有任何业务事实表”）。
2. **表定义搬家**：四张表的定义从旧 owner 的 `infrastructure/persistence/schema.ts` 移到新 owner 的同名文件，`owner` 字段随之改；各模块 `composition/schema.ts`
   的导出与 bootstrap 的 schema 汇总随之调整。表 id、列、索引、约束、`migrationPolicy`、`version` 一律不动。
3. **schema history**：用生成器（`bun run db:schema-history`，`scripts/schema-history.ts`）产出新版本 `0021_rfc656_table_owner_corrections`——四条
   `owner-metadata` 边（`schema/history/edgeDiff.ts` 已支持、首次使用），物理形状不变；附 RFC-398 要求的种子（`tests/fixtures/release-upgrade/seeds/epoch2/`
   下本版本的种子；owner 变化不带数据，种子可无新行）与独立的映射预言条目；`targetSchemaRoster.json` 与 `tests/fixtures/rfc395-owner-map.json` 的 owner 同步。
   具体需要哪些文件、生成器的参数与守卫，由设计门按模拟确定。
4. **旧 owner 剩下的访问**：system-operations 的 `infrastructure/processAlertFacts.ts`（RFC-630 给运行观测的 `ProcessAlertFacts`）里，`alerts` 与 `openAlerts` 读
   `lifecycle_alerts`，`recoveryEvents` 读 system-operations 自己的 `recovery_events`。改为：task-execution 实现告警两条读（SQL 逐字搬），system-operations 只留
   恢复事件；bootstrap（`daemonHttpComposition.ts`）把两半拼成 `ProcessAlertFacts` 交给运行观测。identity-access 对前两张表只有声明、没有读写，无需改。
5. **账本**：删这 21 条（resource-catalog 14、source-control 1、task-execution 6）；integration 2 条与 knowledge-evolution 1 条读 `resource_grants` 的条目键不变、
   `owner` 字段改为 resource-catalog（门要求条目 owner 与登记一致，`INITIAL_DEBT` 只哈希键）。
6. **记录**：RFC-395 `table-mapping.md` 的四行各加一句“RFC-656 订正 owner 为 …”，不改其余历史内容。

## 1. 改动

由设计门按模拟列全；预计：四个模块的 `infrastructure/persistence/schema.ts` 与 `composition/schema.ts`、bootstrap 的 schema 汇总、`targetSchemaRoster.json`、
`db/schema-history/epoch2/0021_*` 生成物、RFC-398 种子与映射预言、`rfc395-owner-map.json`、system-operations 与 task-execution 的告警读与 bootstrap 接线、账本。

## 2. 行为对拍

- 告警读：两条查询从 system-operations 逐字搬到 task-execution，结果与次序不变；`ProcessAlertFacts` 的三个方法结果不变（两个引擎）。
- schema：生成的版本只有 owner 元数据边；全新安装与从上一版本升级得到相同的物理 schema。

## 3. 测试策略

新增 `tests/rfc656-table-owner-corrections-boundary.test.ts`（登记 guard-manifest）：

1. **登记**：四张表的 owner 是新值；定义所在文件属于新 owner；`targetSchemaRoster.json`、`rfc395-owner-map.json` 与登记一致。
2. **账本与扫描**：21 个键不在门的跨 context 集合与账本里；3 条订正条目的 owner 为 resource-catalog；负对照：旧 owner 的文件重新引用这些表会被认出。
3. **history**：最新版本是 0021 且只含四条 owner 元数据边；种子与映射预言条目存在。
4. **告警读**：task-execution 的实现与内联的原 SQL 双引擎对拍（未解决 / 已解决、多任务排序、`openAlerts` 的上限与总数）；bootstrap 交给运行观测的 `alerts` /
   `openAlerts` 来自 task-execution、`recoveryEvents` 来自 system-operations（源码锁 + 端到端一例）。

## 4. 偏离与余项

- **偏离**：订正 RFC-395 `table-mapping.md` 的四行 owner 推定（以 RFC-294 design 为准，见 §0 第 1 条）。
- **余项**：`recovery_events` 仍归 system-operations（task-execution 读它的 3 条在第 9 批）；S17 其余批次。

## 5. RFC-294 演进

- **本步承担**：S17 第三批，模块 JSON 账本 108 → 87；表登记的 owner 与目标架构对齐；首次使用 owner 元数据的 history 边。
- **留下**：见 §4。
