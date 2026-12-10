# RFC-680 设计：开发适配器定义的存储归 development-automation

落点：development-automation 的 `infrastructure/`（两张表的语句，owner 实现）与 `composition/`（只转出）；integration 的 `application/ports/`（工厂端口）、`composition/`
（必填入参）与 `infrastructure/developmentToolConnectionStore.ts`（改为经端口的适配）；`bootstrap/daemonModules/*`（生产装配点）。RFC-294 S17 第十三批。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **形状：owner 结构化实现消费方的既有端口**（RFC-678 代理可见性、RFC-664 的先例）。
   - development-automation 新增 `infrastructure/developmentAdapterDefinitionRows.ts`：`createDevelopmentAdapterDefinitionRows(db: PersistenceDb)` 返回的对象结构化满足 integration 的
     `DevelopmentAdapterStore`（`integration/application/developmentAdapterCommands.ts:65`）。方法体与 HEAD `integration/infrastructure/developmentAdapterStore.ts` 逐字：
     约束名常量、`toIdentityRow`、撞库分类、ACL identity 四个方法、`create` 里的 `ulid()` 与两个 `ConflictError`、`publish` 的事务、各读。类型在文件内结构化声明（同
     `infrastructure/configAclIdentity.ts` 的做法），不 import 任何 `@/modules/`。
   - development-automation 新增 `composition/developmentAdapterDefinitionRows.ts`，只转出工厂（无控制流）；不经模块根 `composition.ts` 转出（`rfc310-architecture-lock` 钉着它的
     消费方清单）。
   - integration 新增 `application/ports/developmentAdapterDefinitions.ts`：`DevelopmentAdapterDefinitionsFactory = (db: PersistenceDb) => DevelopmentAdapterStore`，文件头写明 owner
     与留在 integration 的部分（同 `ports/scheduledTaskGrantRows.ts`）。
   - integration 的组合函数（三类运行器各有生产与旧版两个、配置操作一个、工具连接目录一个）把 `createDevelopmentAdapterStore(db)` 换成必填入参 `definitions(db)`；位置参数加在
     最后（`Parameters<…>[1]` 一类的取法仍指原参数），配置操作的入参对象加必填字段；不新增声明名、不加控制流。
   - integration 的 `infrastructure/developmentToolConnectionStore.ts` 改为不做 IO 的适配：`identity` / `identities` / `revision` 映射到端口的 `getById` / `list` / `getRevision`
     （HEAD 里两份是同一条语句），授权人查询不变；`infrastructure/developmentAdapterStore.ts` 删除、不留转出。
   - bootstrap 的五个生产装配点（`daemonModules/resourceCatalog.ts`、`developmentAutomation.ts`、`repositoryCredentials.ts`、`integration.ts` 两处）交入
     `createDevelopmentAdapterDefinitionRows`；不新增装配文件，不新增 context 边（实现是结构化的）。
   - 理由：这份存储里没有 integration 的判定，整份搬走能让每条语句、错误分类、两个构造点、事务与 id 铸造位置逐字不变；只有一个接口、没有转手；integration 在这些事务里没有
     自己的写，所以发布事务由 owner 自己开（RFC-664 先例），ACL identity 仍绑在调用方交来的事务上。
2. **不取的形状**：
   - owner 返回带类型的结果、integration 保留铸 id 与抛 409 的适配（RFC-664 的另一种形状）：多一个几乎同形的接口，撞库的 try / catch 被拆到两个模块，搬迁不再逐字；
   - 两张表的 owner 订正给 integration（RFC-656 式）：要 owner 元数据的 schema history 版本与 RFC-398 种子，还会给 development-automation 的 `publishLookup.getAdapter` 新生一条
     跨越；plan S17“能靠搬代码解决的不靠改 owner”；
   - 把配置用例整体迁进 development-automation：范围大得多，且与 proposal G2 的能力划分相左（见第 3 条）；
   - 名义上的 required SPI（integration `composition/required-ports.ts` + development-automation 适配器）：要新增 `REQUIRED_CONTEXT_EDGES`，属需用户批准的边；
   - 经 development-automation 的 `public/*` 交出行级读写：design §3 常驻规则 11 禁止按行的查询工厂与写原子，也会计入未消费 public 符号。
3. **归属的说明（不是偏离）**：RFC-294 proposal G2 把“外部 adapter definition / connection”列在 integration 名下，而表的登记（`bootstrap/persistenceSchema.ts`、RFC-395
   `table-mapping.md:55-56`）把两张表归 development-automation，12-09 对账 R27 也按后者定了本批。本批之后：integration 拥有能力（内容合同、命令与配置用例、ACL 类型、运行器、
   目录投影），development-automation 拥有两张表的存储。若日后按 G2 把两张表连同配置用例整体归 integration，那是一次 owner 订正，另立（§3 余项）。
4. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL 文本、绑定值、次序）；`create` 仍是根句柄上的 `db.insert(…).values(…).returning()`（不改用 `insertOne`：根句柄上它会并入 RFC-542 的代次围栏、
     丢掉 RETURNING）；`list` 仍无 ORDER BY；读仍 `select()` 全列（rfc349 的 PostgreSQL 假池按列位返回 11 列）；
   - `publish` 仍是 `databaseSessionFor(db).transaction`（不是 `serializable`、没有 `lockAggregateRoot`），先插修订行、再推进已发布修订号，插入经 `insertOne(tx, …)`；
   - ACL identity：`getRevision` 在根句柄上（缺行为 0），`loadForMutation`、撞名探查与 CAS 在调用方的事务上（PostgreSQL 可串行化重放时可重入）；
   - 错误：`development-adapter-name-taken` 仍是两个 409 构造点、两条消息各自不变（`input.name` 与 `input.name ?? ''`）；`Error('insert visibility failure')` 不变；撞库分类按引擎
     不变（SQLite 无约束名、任何唯一冲突都归名字冲突；PostgreSQL 只认 `development_adapter_definitions_owner_name_unique`）；resource-catalog 的 `aclRegistry.ts` 约束清单不改；
   - 不与 development-automation 的 `DevelopmentResourceIdentityPersistence` 对齐（不修剪名字、归档不抛 404、列表不过滤不排序、不校验 visibility）；
   - RFC-653：搬过去的事务回调里不新增工厂调用（未解析回调的上限 25 已贴满）。
5. **文件布局**：

   | 文件                                                                                                                                                | 内容                                                                |
   | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
   | `development-automation/infrastructure/developmentAdapterDefinitionRows.ts`（新）                                                                   | 两张表的全部语句（HEAD integration 存储逐字），结构化类型；导出工厂 |
   | `development-automation/composition/developmentAdapterDefinitionRows.ts`（新）                                                                      | 只转出工厂                                                          |
   | `integration/application/ports/developmentAdapterDefinitions.ts`（新）                                                                              | 工厂端口类型                                                        |
   | `integration/composition/{requirementSource,pipelineEvidence,approvalGateway,developmentAdapterConfigOperations,digitalEmployeeToolConnections}.ts` | 必填入参取工厂                                                      |
   | `integration/infrastructure/developmentToolConnectionStore.ts`                                                                                      | 经端口的适配（不读表）                                              |
   | `integration/infrastructure/developmentAdapterStore.ts`                                                                                             | 删除，不留转出                                                      |
   | `bootstrap/daemonModules/{resourceCatalog,developmentAutomation,repositoryCredentials,integration}.ts`                                              | 五处交入 owner 工厂                                                 |

## 1. 盘点（HEAD `5b0d2f58`，调研复核）

### 1.1 语句

| 方法                                            | 语句                                                                                                          | 句柄       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------- |
| ACL `getRevision(id)`                           | `SELECT acl_revision … WHERE id=? LIMIT 1`（缺行 0）                                                          | 根句柄     |
| ACL `loadForMutation(tx, id)`                   | `SELECT id, name, owner_user_id, visibility, acl_revision … LIMIT 1`                                          | 调用方事务 |
| ACL `hasOwnerNameCollision(next)`               | `SELECT id WHERE owner_user_id=? AND name=? AND id<>? LIMIT 1`                                                | 调用方事务 |
| ACL `update`（CAS）                             | `UPDATE … SET owner_user_id, visibility, acl_revision, updated_at WHERE id=? AND acl_revision=? RETURNING id` | 调用方事务 |
| `create`                                        | `ulid()` → `INSERT … RETURNING *`（visibility `private`、acl_revision 0）；撞名 → 409                         | 根句柄     |
| `getById` / `list` / `getRevision`              | `SELECT * … LIMIT 1` / `SELECT *`（无排序）/ `SELECT content_json, content_digest … LIMIT 1`                  | 根句柄     |
| `updateDraft`                                   | `UPDATE SET name?, draft_json, updated_at WHERE id=?`；撞名 → 409                                             | 根句柄     |
| `publish`                                       | 事务：`INSERT` 修订行 → `UPDATE SET published_revision, updated_at`                                           | 自开事务   |
| `archive`                                       | `UPDATE SET archived_at, updated_at WHERE id=?`                                                               | 根句柄     |
| 工具连接 `identity` / `identities` / `revision` | 与 `getById` / `list` / `getRevision` 同一语句                                                                | 根句柄     |

### 1.2 调用方与事务

- 配置 HTTP（`/api/integrations/development-adapters`，development-automation 挂载，用例在 integration 的 `application/developmentAdapterConfigOperations.ts`）：除 `publish` 外都在根句柄上、
  无事务；`publish` 由存储自开事务。
- 资源 ACL 外部路径（resource-catalog `aclReadRepository.ts`、`resourceAclRepository.ts`）：快照的修订号读在根句柄；写在 resource-catalog 的可串行化事务里（读 identity → 授权 →
  在岗用户 → 撞名探查 → CAS → 授权行重写），事务句柄交给 identity 参与者。
- 意图的平台清单（`list`）、三类运行器的绑定解析（`getRevision`）、数字员工的工具连接目录（`identity` / `identities` / `revision` 与授权人）：均无事务。
- integration 自己的表从不与这两张表在同一笔事务里写。

## 2. 测试策略

### 2.1 新守卫 `tests/rfc680-development-adapter-definition-rows-boundary.test.ts`

源码判据都在改写文本上带负对照：

1. **账本**：4 个键不在模块账本、也不在门的实测集合；`OPEN_SUCCESSORS` 不含 `RFC-294 W4-E8`。
2. **落位与跨越**：改动的 integration 文件一张都不引用这两张表；owner 文件恰好引用这两张表、不 import 任何 `@/modules/`；负对照——owner 文件放回 integration 的旧路径重开两个键、
   工具连接读取里加回表引用、端口文件 import owner 都被报出（`tests/helpers/closedTableCrossings.ts`）。
3. **必填与接线**：组合函数的工厂入参是必填（编译期断言，无缺省）；bootstrap 五个生产装配点交的是 owner 工厂（锚定的文本锁）；development-automation 的 composition 文件只转出。
4. **行为对拍（两个引擎）**：把 HEAD 的语句内联为预言，经 harness 记录语句，逐方法比对 SQL、绑定值（掩码 ULID）、返回值与行：`create` 成功与撞名（类、码、消息）、
   `getById` 命中与缺失、`list`（含已归档行）、`updateDraft` 带名 / 不带名 / 撞名、`publish`（BEGIN、插修订、推进、COMMIT；重复修订号回滚、identity 行不变）、`archive`、
   `getRevision` 命中与缺失；ACL identity 的根句柄修订号（缺行 0）、`loadForMutation`、撞名探查命中与否、CAS 当前与过期、缺行；工具连接的三个读。

### 2.2 随改的锁（调研盘点，设计门复核）

- `tests/fixtures/rfc395-module-table-ownership-debt.json`：删 4 条（6 → 2）；`tests/architecture/rfc317-table-ownership.test.ts`：`INITIAL_DEBT` 删 4 个哈希、注释加 RFC-680 一行、
  `OPEN_SUCCESSORS` = `['RFC-294 S15']`、W4-E8 探针改写；
- `tests/rfc660-reference-checks-boundary.test.ts`（bootstrap 调用的正则、工具连接存储的签名）；`tests/rfc502-integration-development-use-cases-out-of-composition-boundary.test.ts`
  （按名字与站点计数的锁）；`tests/rfc323-adapter-boundary.test.ts` 的注释；
- RFC-624 迁移规则加 `RFC-680`（被删的一个路径），规则数 40 → 41；`architecture/guard-manifest.json`（新守卫一行、改动守卫的行数）；
- 测试侧取旧存储或调组合函数的用例与助手：`rfc310-pr1b-adapter-definition`、`rfc310-pr1b-employee-journey`、`rfc310-pr6-pipeline-adapter`、`rfc310-pr2-admission`、
  `rfc310-digital-employee-system-mock-e2e`、`rfc370-purpose-published-bindings`、`rfc359-w4-d6a-adapters`、`rfc349-development-integration-composition`、`helpers/rfc310Pr3Fixture.ts`、
  `rfc370-purpose-root-content`、`rfc310-pr3-journey`、`rfc359-w7-integration-composition-roots`、`rfc359-w7-module-composition-roots`；
- 文档：RFC-654 design 附录 A 的 W4-E8 一行注明由本 RFC 清偿；RFC-294 plan（§1.2 一行、S17 进度、§4.1 E8、§5、§6、§8 的计数）。

### 2.3 行为套件（沿用，两个引擎）

`rfc310-pr1b-adapter-definition`、`rfc359-w4-d6a-adapters`（存储、配置操作、外部 ACL 含 CAS 与撞名、404、`getRevision`）、经生产装配走 HTTP 的 `rfc099-acl-endpoints-matrix`、
`rfc317-config-resource-write-gate`、`rfc310-pr1b-config-routes-errors`、`rfc370-development-invalid-body`、`rfc310-pr3-journey`，运行器的 `rfc370-purpose-published-bindings`、
`rfc370-purpose-root-content`、`rfc359-w7-integration-composition-roots`、`rfc310-pr6-pipeline-adapter`、`rfc310-pr2-admission`、`rfc310-pr1b-employee-journey`，目录的
`rfc660-reference-checks-boundary` 与 `rfc349-development-integration-composition`。

## 3. 偏离与余项

- 无偏离。
- 余项（不在本批）：proposal G2 与表登记在这两张表上的分歧（§0 第 3 条）；工具连接读取变成不做 IO 的适配后可随 S13 / S15 式的整理移到 application；`DevelopmentAdapterStore`
  接口在 `application/developmentAdapterCommands.ts` 而不在 `ports/`；`development_adapter` 仍走资源 ACL 的外部路径，与 RFC-667 的贡献路径不同（RFC-667 §3 已记）。

## 4. RFC-294 演进

S17 第十三批：账本 6 → 2，开放后继词表只剩 `RFC-294 S15`；W4-E8 只剩 code-capability 兼容岛的物理并入。S17 的退出门此后只等 S15 的两条。

## 5. 设计门（待做）
