# RFC-666 技术设计：S17 第十批

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `3ca99af9`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；按设计门模拟定稿）

1. **`mcpRuntimeTestSessions` × identity-access**（写，在账户写事务里）：
   - owner：resource-catalog `infrastructure/mcpRuntimeTestTransitions.ts` 加 `endDisabledOwnerRuntimeTests(transaction, { userId, now })`（语句原样），
     `composition/mcpRuntimeTestPersistence.ts` 加 `composeDisabledOwnerRuntimeTests()`（`{ end }`，供 bootstrap）；
   - 消费方：`application/ports/disabledOwnerRuntimeTests.ts` 声明 `DisabledOwnerRuntimeTests`（方法 `end(transaction, input)`）；
     `persistUserAccessOperations(tx, operations, runtimeTests)` 在回放顺序里的同一位置调 `runtimeTests.end(tx, …)`，其余操作经内部的
     `persistAccountOperation` 原样回放；必填：`createUserAccessTransactionRunner` 第 3 参、`CreateIdentityAccessRuntimeInput.runtimeTests`、
     `composeIdentityAccess(db, runtimeTests)`；
   - OIDC 登录（`oidcIdentityCrossContext.ts` 两处）与首次识别建号（`externalIdentityProvisioning.ts`）不会暂存停用转换（OIDC 作用域在暂存时就抛错，
     建号只暂存初始账户），改调新的 `persistAccountOperations(tx, operations)`：只回放账户操作，遇到停用转换抛错（整笔回滚）而不是静默跳过。
     不把参与者接到这两处，以免为不可能的分支多一条接线；
   - 装配：provider core（daemon 两种部署共用）与 CLI 的两个根（用户、资源包命令）交 `composeDisabledOwnerRuntimeTests()`。
2. **`memories` × runtime-management**（读，根句柄）：memory `infrastructure/memoryScopeRows.ts` 的 `createMemoryScopeRows(db).scope(id)`（语句原样），
   经 `composition/memoryScopeRows.ts` 薄导出；runtime-management 在 `application/ports/realtimeStore.ts` 声明 `RealtimeMemoryScopeRowsFactory`，
   `DrizzleRealtimeStore` 第 4 参、`composeRealtimeRuntimeFor({ memoryScopes })` 必填，按自己的句柄绑定；provider core 交 `createMemoryScopeRows`。
   memory 实现不 import runtime-management 的端口类型（结构类型满足，不加 required-implementation 边）。
3. **`plugins` × intent**（读，根句柄）：resource-catalog 在 `infrastructure/pluginCachedPathQuery.ts` 加 `createPluginCachedPathReads(db).cachedPath(id)`，
   复用既有的 `pluginCachedPathQuery`（`first` 自动加 `LIMIT 1`，双引擎录到的 SQL 与原语句逐字节相同），经 `composition/intentApply.ts` 导出；intent 声明
   `application/ports/intentPluginCachedPaths.ts`（`null` 恰好对应“行不在”；`cached_path` 非空约束保证 `''` 仍要检查），生命周期与
   `composeIntentApplyArtifactLifecycle` 的 `pluginCachedPaths` 必填；daemon 的 intent 模块包与维护 Worker 图各在自己的句柄上交入。
4. **`runtimes` × intent**（读，根句柄）：runtime-management `infrastructure/runtimeProfileRows.ts` 的 `createRuntimeProfileRows(db)`（`byName`、`listByName`，
   两条裸 SQL 连同列别名与解码原样迁入），经 `composition/runtimeProfileRows.ts` 导出；intent 在 `application/ports/intentRuntimeRows.ts` 声明
   `IntentRuntimeRow`（从 `intentSqlPersistence.ts` 迁出）与 `IntentRuntimeRowsFactory`；`IntentSqlPersistence` 第 3 参、`createIntentPersistence` 第 3 参、
   `createAuthorizedIntentPersistence` / `composeIntentPersistence` / `composeIntentMaintenanceSnapshotQueriesFor` /
   `composeIntentMaintenanceCommandsForDatabase` 的 `createRuntimeRows` 必填（与 RFC-568 的 agent 读工厂并列：持久化只有一份实现，每次构造都要）；
   内置回退、配置目录缺省与投影留在 intent。
5. **`runtimes` × resource-catalog**（读，在 agent 写事务里）：同一 owner 文件的 `createRuntimeAvailabilityLookup(transaction).get(name)`（语句原样）；
   `agentBranchPorts.ts` 删 `transactionRuntimeLookup`，改声明 `AgentRuntimeLookupFactory = (transaction) => AgentRuntimeProfileLookup`；
   `AgentMutationParticipantDependencies.runtimeLookup` 必填（参与者按自己的事务绑定，`dependencies` 不再有缺省值）；普通 CRUD 交
   `() => runtimeProfiles`（registry 查询，不绑事务，同今天）；三处原先走缺省的入口改为必填依赖：`createDigitalEmployeeAgentTemplateRepository` 第 2 参 /
   `composeDigitalEmployeeAgentTemplateCatalogFor` 第 3 参、`IntentApplyResourcePortFactoryDependencies.runtimeLookup`、资源包
   `PostgresqlResourcePackageProviderDependencies` / 会话工厂 / agent 臂的 `runtimeLookup`；`createAgentRepository.runtimes` 由可选改必填；
   装配：daemon 的资源目录模块包、intent 模块包、HTTP 资源包装配与资源包命令交 `createRuntimeAvailabilityLookup`。
6. **`skills`、`resourceGrants`、`skillVersions` × knowledge-evolution**（只读；knowledge-evolution → resource-catalog 是 offered 边，仍按消费方端口 + bootstrap）：
   resource-catalog `infrastructure/fusionSkillRows.ts` 的 `createFusionSkillRows(db)`（`readySkill`、`grantLevel`——复用 RFC-660 的
   `createForeignResourceGrantRows(db).grantLevel('skill', …)`，双引擎录到的 SQL 与原语句相同——、`fusionVersions`），经 `composition/fusionSkillRows.ts` 导出；
   knowledge-evolution 声明 `application/ports/fusionSkillRows.ts`（`FusionSkillRow` 只列用到的字段，文件里不再引用 `PersistenceTables['skills']`），
   `createFusionPersistence` / `FusionParticipants` 的 `createSkillRows` 必填，daemon 的融合模块包交入；绑定的句柄不变：认领与访问视图在
   knowledge-evolution 开的事务上，apply 的提交前重验在 resource-catalog 技能写入场景交来的事务上（hooks 不动，重验 → 版本行 → 记忆标记 → done 的
   顺序与回滚不变），身份读与启动恢复在根句柄上。
7. **RFC-653**：事务回调里不直接调工厂——融合用 `readySkillOn(handle, factory, id)` 与 `grantInTx(tx, factory, …)`，agent 参与者在构造时绑定，
   账户写的参与者是端口方法调用；扫描与 HEAD 相同：601 / 162 / 67 / 25 / 0，转交与无法解析清单逐条相同（只有行号平移）。
8. **账本与门**：模块账本 33 → 25，`INITIAL_DEBT` 删 8 个哈希，`OPEN_SUCCESSORS` 删“S17 第 10 批”（负对照加“第 10 批”已关闭，后继词表探针改用第 11 批）；
   门的集合恰好少这 8 个键。不改 owner、不加 DAG 边、不加 bootstrap 文件。

## 1. 改动

模拟实测 216 个路径：源码 45 个（新增 10 个：resource-catalog 的 `fusionSkillRows.ts` 与其 composition 薄导出、memory 的 `memoryScopeRows.ts` 与薄导出、
runtime-management 的 `runtimeProfileRows.ts` 与薄导出、四个消费方端口文件；改动 35 个，其中 bootstrap 7 个），`tests/` 下 170 个（新守卫 1 个、
既有用例 144 个、`architecture/` 2 个、辅助 21 个、夹具 2 个——账本 JSON 与 rfc363 崩溃 worker），另 `architecture/guard-manifest.json`（新守卫一条、
改动守卫的行数）。

- typecheck 在 160 个用例文件报 253 处（源码 0 处）：`createIdentityAccessRuntime({…})` 缺 `runtimeTests` 85 处、`composeIdentityAccess(db)` 69 处、
  `createUserAccessTransactionRunner` 4 处（identity-access 合计 158 处）；intent 持久化 / 维护的 `createRuntimeRows` 25 处；agent 模板 / 资源包 /
  Intent apply 的 `runtimeLookup`、`createAgentRepository` 的 `runtimes` 与 `resourceWrites` 辅助的参与者依赖 36 处；融合装配的 `createSkillRows` 10 处；生命周期的 `pluginCachedPaths` 11 处；`DrizzleRealtimeStore` /
  `composeRealtimeRuntimeFor` 的 `memoryScopes` 13 处。
- 运行期才红的源码锁（typecheck 看不到，设计门模拟逐个跑红再随改）：
  - `architecture/rfc317-table-ownership`（账本 / 哈希 / 后继词表与负对照，计划内）；
  - `architecture/rfc401-resource-write-participants.test.ts:311`（负对照按原文替换 `createAgentMutationParticipant(transaction, { now })`）；
  - `rfc656-table-owner-corrections-boundary.test.ts:200-205`（“余下读 `resource_grants` 的只有 knowledge-evolution”变为空表）；
  - `fusion-engine.test.ts:775-783`（RFC-170 T6 的源码锁：`assertClaimSkill` 的签名、`grantInTx` 与认领调用的实参）；
  - `rfc523-intent-code-history-memory-required-selections-boundary.test.ts:250-273`（daemon 的工件生命周期 / 资源会话绑定、Worker 的工件生命周期按
    **完整实参文本**比对——新属性旁不要写行内注释，注释写在调用上方，否则注释会进比对文本）；
  - `rfc345-digital-employee-agent-template-catalog.test.ts:153-158`（模板写面的 create / update 正则）；
  - `rfc349-resource-catalog-intent-apply-postgresql.test.ts:56`、`rfc349-resource-catalog-postgresql-adapters.test.ts:177-179`（两条 agent 臂的
    参与者调用文本）；
  - `rfc349-resource-catalog-classic-postgresql-adapters.test.ts:97`（`readonly runtimes?: AgentRuntimeProfileLookup` 改为必填的 `runtimeLookup`）。
- RFC-660 的教训：本地选集同时按“提到改动文件 src 相对路径的用例”和“扫源码树的用例”选，另按改动的辅助文件反查导入方。

## 2. 测试策略

新增 `tests/rfc666-single-crossings-boundary.test.ts`（含 `boundary`，登记 guard-manifest，`closedTableCrossings` 辅助）：

- 静态：8 个键不在账本；6 个消费方文件逐个不引用对应的表，`realtimeStore.ts`、`intentApplyArtifactLifecycle.ts`、`agentBranchPorts.ts` 不再引用任何表；
  5 个端口文件不引用表、不 import 其他模块；4 个 owner 文件只引用自己的表、不越界，`mcpRuntimeTestTransitions.ts` 不越界；
- 一次扫描的负对照（只在改动文件上）：8 处引用加回、owner 文件拷进消费方（7 份拷贝，含授权读）、端口文件 import owner；
- 24 条必填断言（条件类型）与锚定接线锁（provider core 两处；CLI 两个根的身份运行时与资源包命令的资源包运行时；intent 模块包四处；维护 Worker 图两处；
  资源目录模块包；HTTP 资源包；融合模块包），消费方按自己的句柄绑定（文本锁）；
- 双引擎对拍内联的原语句：停用转换（同 SQL 与值、四个会话的结果、事务内可见与回滚）、账户写回放顺序（转换在前后两种位置、交来的是同一事务、owner
  失败整笔回滚、`persistAccountOperations` 遇转换抛错并回滚）、记忆作用域（含全局 `null` 与缺行）、插件路径（含 `''` 与缺行）、intent runtime 行
  （乱序播种、按名排序、解码）、agent runtime 判定（事务内改 `enabled` 可见、回滚后复原）、融合技能行（`ready` 过滤、四种授权、版本降序、事务内可见与回滚）。

## 3. 偏离与余项

- **偏离**：无（`AgentRuntimeLookupFactory` 声明在 resource-catalog 的 infrastructure，与 RFC-568 的 `IntentAgentQueriesFactory` 同一安放）。
- **余项**：OIDC 与首次识别建号仍各有一条只回放账户操作的路径（`persistAccountOperations`）；它们以后若要停用账号，须改走账户写 runner。
  `composeIdentityAccess` 只有用例在用，可随后迁进 `tests/helpers`。

## 4. RFC-294 演进

- **本步承担**：S17 第 10 批，模块账本 33 → 25，“S17 第 10 批”出开放后继词表。

## 5. 设计门记录

派生只读 subagent（只审功能）在临时副本（`3ca99af9`）整批模拟 216 个路径：门的集合恰好少这 8 个键（模块账本 33 → 25，`INITIAL_DEBT` 同删 8 个哈希，
“S17 第 10 批”出开放后继词表）；不加 DAG 边、不改 owner、不加 bootstrap 文件；RFC-653 扫描与 HEAD 相同（601 / 162 / 67 / 25 / 0，清单只有行号平移）；
架构报告 60 道门与全部计数逐项相同，只有生产文件 3,576 → 3,586（+10）与相应的 import / 突变入口 / 符号清单行（新增的 import 全是 bootstrap → 模块 composition、模块 → 平台或外部包，没有模块 → 模块）。tsgo 0 错（随改前 160 个用例文件 253 处、源码 0 处）、改动文件
eslint `--max-warnings 0` 与 prettier 无告警、oxlint 0、depcheck 通过（4,911 个模块）；SQLite：`tests/architecture/` 150 个文件全过、相关的 709 个文件
5,858 例中 8 例红（全是运行期源码锁，§1 列出，随改后全过）、其余 173 个根目录守卫只有 `rfc321` 一例因临时副本的 git 历史只有一个提交而红；新守卫
SQLite + PostgreSQL 17.12 共 19 例全过，23 种突变全部变红；SQLite + PostgreSQL 17.12 上 125 个直接相关的双引擎文件 1,963 例全过（一次性 tmpfs 容器，已删）。

- **阻断（文档）**：原 §0 第 2 条与提案 §1 把融合仓库写成“同事务写”——实测只有读（三种语句、五处文本：`:73`、`:112`、`:236`、`:258`、`:400-405`），apply 重验的事务由 resource-catalog 的技能写入场景开；
  §1～§3 是占位。按模拟定稿为本节 §0～§3。
- **应修**：插件那条的描述（根句柄读，不是事务清理、不含技能版本）；agent 写入参与者的缺省 runtime 判定有三处生产入口依赖，须改必填并接四个根；
  identity-access 的三处回放只有账户写 runner 会暂存停用转换（拆出只回放账户操作的 `persistAccountOperations`）；必填依赖的随改量（158 处在 identity-access）；
  运行期源码锁 9 个文件；intent 的两个维护装配也要交 runtime 行工厂；AC-2 补“SQL 文本与绑定值、回放顺序与回滚”；G1 的 R22 一句改为“语句迁入 owner”。

```


```

## 6. 集中验证（2026-12-08）

- **候选**：设计门模拟补丁原样应用到 HEAD `ca558a171`（其间只多了另一会话的一笔前端修复，干净应用）。
- **静态**：tsgo 0 错；改动的现存 TS 文件 eslint `--max-warnings 0`、prettier 无告警；`bun run depcheck` 通过（4,911 个模块，0 条违规）。
- **后端全量（SQLite）**：3,323 个用例文件 27,974 例全过（负载约 6，无时序红格）。
- **PostgreSQL**：设计门在两个引擎上跑过 125 个调用改动 API 的双引擎文件（1,963 例）与守卫；以 exact SHA 的 CI 为准。

## 7. 实现门记录（2026-12-08）

另起的派生只读 subagent（只审功能）：**通过**，无阻断、无应修。九条搬走的语句与 HEAD 规范化后逐字相同（只差参数名），两条运行时原生 SQL 与编解码逐字节相同；句柄逐个按代码追过（停用过渡在
账户写的可串行化事务里、原循环位置；记忆、插件、运行时档案读在根句柄；可用性查询绑在参与者的事务；融合的认领、复核、访问视图各在自己的事务）。经生产的更新命令跑了临时用例：改角色不动会话、
停用结束该 owner 两条活动会话（`ending` / `access-revoked`、版本 +1、空闲期限清空），已结束的与别人的不动，已停用的再停用不暂存——两个引擎上基线与候选行逐字相同；新抛出的分支在生产上
到不了。生产装配点都交真实 owner、无默认；账本恰好少 8 个键；架构报告除 SHA 行外相同。SQLite 约 879 个文件全过，PostgreSQL 17.12 上守卫 19 例与 65 个双引擎文件 635 例过；26 种突变抓到 24 种。

- **小项（采纳）**：余下两种突变——访问视图的授权读改到根句柄（`grantInTx(db, …)` 能编译）、模板根把可用性查询包成闭包绑到根句柄——守卫各加一条锁：钉住 `grantInTx(tx, skillRows, actor,
skill.id)` 与模板根交裸工厂 `createRuntimeAvailabilityLookup,`。

另记：提交 `a05c108a2` 的说明沿用了草案“融合仓库同事务写”的错误前提，以本文为准。
