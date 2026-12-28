# RFC-656 技术设计：四张表的归属订正

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `0050d8bf0`。本设计按设计门（§8）整体改写过。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **owner 订正**（以 RFC-294 design 为准，订正 RFC-395 `table-mapping.md` 的四行推定）：
   - `resource_grants`：identity-access → resource-catalog（RFC-294 design §4 模块表 resource-catalog/core 行、§7.1）；
   - `user_repository_transport_credentials`：identity-access → source-control（§4 source-control 行）；
   - `lifecycle_alerts`、`lifecycle_repair_audit`：system-operations → task-execution（§4 system-operations 行“不持有任何业务事实表”）。
2. **表定义搬家**：四张表的定义从旧 owner 的 `infrastructure/persistence/schema.ts` 移到新 owner 的同名文件，`owner` 随之改；各模块 `composition/schema.ts`
   的导出随改（system-operations 的 `schema.ts` 去掉不再用的 `foreignKey` 导入）。`bootstrap/persistenceSchema.ts` 按名字收表，不用改。表 id、列、索引、约束、
   `migrationPolicy`、`version` 一律不动。
3. **schema history：四个版本，一表一个**。`deriveSchemaEdge` 每个版本只认一张变化的表（`schema/history/edgeDiff.ts:153`），而且已发布的 v0.20.x 在接纳升级后的库时
   会逐个重新推导新版本的边（`expandOnlySuccessorOf`），多表的边会让回退到 v0.20.x 失败。所以：
   - 版本 `0021_rfc656_resource_grants_owner`、`0022_rfc656_user_repository_transport_credentials_owner`、`0023_rfc656_lifecycle_alerts_owner`、
     `0024_rfc656_lifecycle_repair_audit_owner`，每个只有一条 `owner-metadata` 边、两个引擎的语句都为空；逐表搬定义后用
     `bun run scripts/schema-history.ts --append owner-metadata <slug>` 生成，再对 PostgreSQL 15 / 16 / 17 / 18 各跑一次 `--catalog --postgresql-url-env`，
     `*.contract.json` 过 prettier。
   - **编译器放宽**（`schema/history/compiler.ts`）：注册表按模块贡献顺序列表（`schema/registry.ts:27`），定义搬到新 owner 会让这张表的语句在 head 里换位置。
     owner 元数据边的判据由“head 逐条相同”改为“这张表自己的语句不变，其余语句次序不变”。
   - **RFC-398 种子**：`tests/fixtures/release-upgrade/seeds/epoch2/0021～0024.json`——`rows: []`、`content: []`，`historyExpectations` 为该表在 0000 种子里的行
     （否则原生升级矩阵报“missing edge expectations”）；种子 README 里“0000 之后的边都只建表”一句随改。映射预言不用改：它按表、与 owner 无关，四张表都已在。
4. **PostgreSQL 逻辑恢复的行桥**（`postgresqlMigrationSequence.ts` 的 `foldEpoch2RowEdge`）：原先只折 add-index 与 add-table 边，遇到 owner 边就断桥——升级后
   0020 及更早的 PostgreSQL 逻辑备份都会被拒（`logicalDatabaseRestore.ts:168`），`fileDatabaseInstallation.resolveRecoverySource` 同样失败。改为把 owner 元数据边
   当作不动行的边折过去：表保留行、编解码、键与处置，取下一版本的 owner（`ownerContext`、`retention.owner`）与它在表序中的位置；owner 没变、别的表 owner 变了、
   或任何行有变，照旧断桥。RFC-401 的桥用例随改（期望的边序列、“断桥”清单去掉 owner 元数据，加一正三负）。
5. **旧 owner 剩下的访问**（system-operations 读 `lifecycle_alerts` 有两处）：
   - **运行观测的 `ProcessAlertFacts`**：task-execution 新 `infrastructure/processAlertFacts.ts` 的 `createProcessLifecycleAlertFacts`（`alerts`、`openAlerts`，
     SQL 逐字搬），经既有 `composition/processFacts.ts` 导出；system-operations 只留恢复事件，改名 `processRecoveryEventFacts.ts`；新
     `bootstrap/processAlertFacts.ts` 的 `composeProcessAlertFacts` 把两半拼起来（登记 `BOOTSTRAP_FILES`），`daemonHttpComposition.ts` 与
     `tests/helpers/observationSeed.ts` 都用它。
   - **Doctor 的生命周期检查**（`system-operations/infrastructure/local/doctorDiagnostics.ts:64` PostgreSQL、`:380` SQLite 的原始 SQL）：task-execution 已经实现
     `DoctorTaskLifecyclePort`（RFC-294 design `:170`）——给 `countLifecycleStates` 与 `TaskLifecycleCounts` 加 `openAlerts`，两条语句原样搬进
     `task-execution/infrastructure/taskStatusCounts.ts`（先任务计数、后告警，次序不变）；Doctor 用返回的计数，“（unavailable…）”回退不变。
   - identity-access 对前两张表只有声明、没有读写，无需改。
6. **账本**：删这 21 条（resource-catalog 14、source-control 1、task-execution 6）；integration 2 条与 knowledge-evolution 1 条读 `resource_grants` 的条目键不变，
   `owner` 改为 resource-catalog，`why` / `removeWhen` 改写（integration→resource-catalog、knowledge-evolution→resource-catalog 是 offered 边，
   `tests/architecture/rfc294Target.ts:56`、`:58`；出路指 S17 第 7、10 批）。
7. **冻结的 epoch-1 产物不动**：`tests/fixtures/rfc395-owner-map.json` 是冻结的 epoch-1 owner 表（`rfc395-schema-equivalence` 拿它对 `frozenEpoch1Registry`），
   `migration/epoch1/*` 与已发布的 epoch-1 产物同样不动。
8. **目标 schema 名册**：`bootstrap/targetSchemaRoster.json` 四行 owner 改值，`definition: "reused"` 保留（改 `target` 会破坏 `rfc395-v1-frozen-source` 的处置检查与
   176 张复用表的计数）；`rfc395-r1-target-contract` 与 `rfc395-r1-target-dormancy` 比对复用定义时忽略 owner，并逐条列出这四项订正。
9. **记录**：RFC-395 `table-mapping.md` 四行的目标 owner 单元格本身改成如 `resource-catalog (RFC-656 订正，原 identity-access)`（用例按 ASCII ` (` 之前的文本解析
   该列）；该文件不过 prettier（`design/` 不在格式门内，prettier 会重排整张表）。

## 1. 改动

46 个文件加 28 个生成物（设计门模拟实测）：

| 范围                                                                                                                                                                                                                                   | 改动                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 四个模块的 `infrastructure/persistence/schema.ts` 与 `composition/schema.ts`                                                                                                                                                           | 定义搬家、owner 改值              |
| `platform/persistence/schema/history/compiler.ts`、`platform/persistence/postgresqlMigrationSequence.ts`                                                                                                                               | owner 边判据放宽、行桥折 owner 边 |
| `db/schema-history/epoch2/0021～0024_*`（每版 contract、两份 plan、四份 catalog）                                                                                                                                                      | 生成                              |
| task-execution：`infrastructure/processAlertFacts.ts`（新）、`composition/processFacts.ts`、`application/ports/taskStatusCounts.ts`、`infrastructure/taskStatusCounts.ts`                                                              | 告警读与计数                      |
| system-operations：`infrastructure/processRecoveryEventFacts.ts`（改名）、`composition/processRecoveryEventFacts.ts`、`composition/processAlertFacts.ts`、`composition/required-ports.ts`、`infrastructure/local/doctorDiagnostics.ts` | 只留恢复事件；Doctor 用计数       |
| `bootstrap/processAlertFacts.ts`（新）、`daemonHttpComposition.ts`、`targetSchemaRoster.json`                                                                                                                                          | 拼装与名册                        |
| 种子 0021～0024 与 README、账本、`architecture/guard-manifest.json`、`tests/architecture/census.ts`（`BOOTSTRAP_FILES`）                                                                                                               | —                                 |
| RFC-395 `table-mapping.md` 四个单元格                                                                                                                                                                                                  | 订正                              |

## 2. 随改的用例

`rfc401-epoch2-history-bridge`（期望边序列、owner 边一正三负）、`rfc395-r1-target-contract` 与 `rfc395-r1-target-dormancy`（复用定义忽略 owner、四项订正）、
`rfc395-o3-owner-facts`（Doctor 计数）、`rfc395-af1-cli-selection` 与 `rfc398-wal-sidecar-open`（计数替身）、`rfc630-process-alert-facts`、`rfc349-null-ordering-parity`
（文件键）、`rfc390-neutral-http-binding`、`rfc616-process-metrics-boundaries`、`rfc359-w5-t19f-test-engine-hardcoding`（守卫开 `new Database` 的账本行）、
`tests/helpers/observationSeed.ts`。

## 3. 升级语义与代价

- **物理上不变**：四个版本两个引擎都是 `statements: []`；PostgreSQL 15～18 的目录在语义上与 0020 相同。
- **升级**：每个版本写一行 `aw_meta_schema_history`、幂等哨兵，活动 generation 的合同与计划摘要随之更新。从 v0.20.0 / v0.20.1（history 0020）升级依次应用
  0021～0024；从 v0.19.3（history 0000）同样可行；epoch-1 转换直接装 0024 的 head。SQLite 在版本待应用时照常先做迁移前备份（`databaseProviderRuntime.ts:638`）。
- **全新安装**：执行 0024 的 head（0020 的语句，搬家的表换了位置），只记第 24 行。
- **回退到旧二进制（v0.20.x）**：
  - **SQLite**：升级过的库被 `expandOnlySuccessorOf` 接纳（四条 expand-only 边）；在 0024 上全新安装或转换来的库只有第 24 行，旧二进制拒绝（`binary-contract-mismatch`）——
    与任何新版本相同。
  - **PostgreSQL**：旧二进制两种库都拒绝——升级过的库链本身可接纳（`admission.ts:79-85`），但接纳还要 0024 计划的 PostgreSQL 目录（`:97-102`），history 行不带目录、
    旧二进制内嵌的目录里也没有它，报 `catalog-artifact-missing`；全新安装的库报 `non-expand-successor`。0019 → 0020 之后的旧二进制同样被拒（实现门对照实测），
    这是既有行为，不是本 RFC 引入的。（升级过的那一种已由 [RFC-744](../RFC-744-postgresql-older-binary-reopen/design.md) 改变：升级写的行带上目录，旧二进制能开。）
- **代码回滚只能向前**：推送之后不能 `git revert`——注册表的 head 会与 0024 不符（`--check` 失败），下一个 RFC 若重用 0021 起的编号且内容不同，应用过本 RFC 的库会报
  `immutable-version` / `binary-contract-mismatch`。要撤销就再出四个 owner 元数据版本（0025～0028）把 owner 改回去，并反向搬定义。
- **代价**：28 个生成物约 27 MB（PostgreSQL 目录与 0020 等大但不逐字节相同）；二进制内嵌的 history 由 133 MB 增至 160 MB；读 history 多约 50～80 ms。
- **发布时的工作**：下一个 tag 登记、`metadata-0024.json`、新构建的元数据豁免审批（按 CLAUDE.md §发版 与发布升级手册）。

## 4. 测试策略

新增 `tests/rfc656-table-owner-corrections-boundary.test.ts`（登记 guard-manifest）：

1. **登记**：四张表的 owner、定义所在文件与导出；名册；冻结的 epoch-1 owner 不变。
2. **门**：21 个键既不是在用的跨越也不在账本里；账本 87 条；3 条订正的 owner。负对照：在 `processRecoveryEventFacts`、Doctor 或 identity-access 里加回读取会被认出；
   把 owner 改回去 21 个键全部重现。
3. **history**：四条边、没有语句；每个 head 与 0020 的语句多重集相同、只有边表换位；各大版本目录与 0020 等价；种子 `rows: []` 且 `historyExpectations` 为原生行；
   编译器接受搬家的表、拒绝别的表换序、拒绝 DDL 变化；接纳：旧二进制接纳升级过的库、拒绝全新安装的库、链有缺口被拒，新二进制接纳升级过的库；0020～0023 的
   恢复源仍可解析。
4. **接线**：daemon（锚定）、`observationSeed`、bootstrap 绑定与 Doctor 的源码锁。
5. **双引擎对拍**：告警读与内联的原 SQL 预言逐项比对（开放告警的排序并列、计数 / 上限 / 总数）。

## 5. 偏离与余项

- **偏离**：订正 RFC-395 `table-mapping.md` 的四行 owner 推定（以 RFC-294 design 为准）；首次使用 owner 元数据边，为此放宽编译器判据、给 PostgreSQL 行桥加折叠规则。
- **余项**：`recovery_events` 仍归 system-operations（task-execution 读它的 3 条在第 9 批）；S17 其余批次；发布时的登记工作（§3）。

## 6. RFC-294 演进

- **本步承担**：S17 第三批，模块 JSON 账本 108 → 87；表登记的 owner 与目标架构对齐；owner 元数据边成为可用的 history 机制。
- **留下**：见 §5。

## 7. 回滚

见 §3“代码回滚只能向前”。

## 8. 设计门记录

派生只读 subagent（只审功能）按修正后的方案整批模拟（46 个文件加 28 个生成物）：3 阻断、8 应修，全部采纳，本文按其改写。

- **阻断**：B1 一个版本放不下四条 owner 边、且定义搬家会让语句在 head 里换位 → 四个版本、编译器判据放宽（§0 第 3 条）；B2 PostgreSQL 逻辑恢复与迁移恢复遇 owner 边断桥 →
  行桥折 owner 边（第 4 条）；B3 Doctor 还有一处读告警 → 经 `DoctorTaskLifecyclePort` 的计数（第 5 条）。
- **应修**：S1 `rfc395-owner-map.json` 是冻结的 epoch-1 owner 表、不改；S2 名册保留 `reused`、比对忽略 owner；S3 `table-mapping.md` 改单元格本身、不过 prettier；
  S4 种子要 `historyExpectations` 与 `content: []`、映射预言不用改；S5 告警读的拼装与随改用例；S6 原计划的回滚说法不对（§3）；S7 3 条订正条目的 `why` 过期；
  S8 system-operations `schema.ts` 去掉未用导入、`persistenceSchema.ts` 不用改。
- **验证**：tsgo 0 错、改动的 35 个文件 eslint 无告警、`schema-history --check` 通过；SQLite 816 个用例文件加 4 个升级矩阵分片 8,104 过；PostgreSQL 17 上 history /
  迁移 / 升级 / 转换一族与改动用例 187 个文件 1,594 过；架构报告 `--gates` 前后逐字节相同，账本 108 → 87 与在用跨越逐条相等（按旧 owner 扫最终代码是
  110 = 87 + 21 + 两处搬走的读，没有新键）。（设计门记录里“15 / 16 / 18 上全过”一句经实现门复核不确：PostgreSQL 15 上升级矩阵分片与 o3-owner-facts 的 4 例因
  既有的 `pg_input_is_valid`（PostgreSQL 16 起才有）失败，HEAD 上同样失败，见 §10。）

## 9. 集中验证记录

- 以设计门的模拟补丁为底（46 个文件加 28 个生成物）。tsgo 0 错；`schema-history --check`：注册表 head 与生成物一致；改动的 36 个 `.ts` 文件 eslint
  `--max-warnings 0` 无告警，oxlint 只有一条既有告警（`rfc390-neutral-http-binding.test.ts:102`，不在改动行）；prettier 在格式门范围内无告警（`docs/*.md` 与
  `design/` 不在门内）。
- 架构报告（工作树对 HEAD）：各门集合不变。
- 选出的 729 个用例文件（按导入选出的 199 个，加 history / 迁移 / 升级 / 恢复 / 转换一族与 v0.19.2、v0.19.3、v0.20.0 的升级矩阵分片）在 SQLite 上 5,747 例：
  5,661 过、86 跳过（多为 PostgreSQL 专属）、0 败。
- PostgreSQL 取实现门（多个大版本）与 CI。

## 10. 实现门记录

另起的派生只读 subagent（只审功能）：无阻断。在临时副本里用一次性 tmpfs PostgreSQL 容器复核：

- **PostgreSQL 17.12**：108 个文件 788 例，没有本次引起的失败（history / 行桥 / 接纳 / 恢复 / 迁移序列一族、守卫、`rfc630-*`、o3-owner-facts、升级矩阵 56 与 57 分片；
  SQLite → PostgreSQL 逻辑迁移、迁移协调器、托管写窗口；`rfc395-target-test-database`：全新安装只有一行 history、摘要是 0024 的 head）。两例瞬时失败重跑通过。
- **PostgreSQL 18.7**：14 个文件 127 例全过，矩阵 57 分片过。**PostgreSQL 15.20**：127 例 123 过，4 例与两个矩阵分片因既有的 `pg_input_is_valid` 失败（预检接受 15，
  应用查询要 16 起；不在本 RFC 范围，记为观察项）。
- `schema-history --check --postgresql-url-env` 在 15 / 16 / 17 / 18 上都过：它在新库上执行每个版本的 head（含换序后的 0021～0024）并比对目录，新的语句次序不破坏全新安装。
- 0020 与 0024 的合同只差这四张表的 `owner`；搬走的读与 HEAD 逐字相同，Doctor 的 PostgreSQL 输出在五种场景下与 HEAD 相同；v0.20.0 / v0.20.1 的 history 代码与 HEAD 相同。
- 突变：16 种被咬住，2 种绿——放宽判据里“本表语句不变”的一半（M8，今天的编译链里不会单独触发，保留该检查）、告警计数吞掉错误（M10）。

处置：

- **应修（采纳）**：§3 对 PostgreSQL 回退的说法不对（见 §3）；守卫头注释与用例名改为只断言 SQLite。
- **小项（采纳）**：§8 验证记录订正；`docs/dev-gotchas.md` 与 `rfc401-epoch2-history-bridge.test.ts` 头注释里关于行桥只折两种边的旧说法订正；M10 补用例——
  守卫新增“告警计数失败不被吞掉、仍走到 Doctor 的不可用回退”（两个引擎；本机 SQLite 与 PostgreSQL 17 实测通过，计数实现吞错时变红）。
