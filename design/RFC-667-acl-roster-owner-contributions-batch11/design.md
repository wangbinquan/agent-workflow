# RFC-667 技术设计：S17 第十一批

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `1b90d456`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；按设计门定稿）

1. **名册与取用方**（见 proposal §1）：会触达他域表的只有 ACL 快照、ACL 写与包读（另有 apply 读者的两处直接引用）；intent 上下文授权、agent 导入、
   概览与 `getOwner` 的类型只到本域六类。
2. **形状：owner 交读写参与者，不交表描述。** 表描述（owner 把 drizzle 表交给 resource-catalog）在静态上能让门变绿，但名册的动态取用照样
   触达他域的表、门照样看不见——正是 F31 / R22 要消掉的形态，且包读的行类型仍要点名他域的表；违反 G2。参与者把语句原样迁进 owner：
   - resource-catalog 新增 `application/ports/resourceAclContributions.ts`：`ContributedAclResourceType`（五类）、`ResourceAclContribution<T>`
     （`readSnapshotRow(transaction, id)`；`loadForMutation(transaction, id)`，返回既有的 `ResourceAclIdentityMutation`，`ownerNameIsUnique` 由 owner 答
     `true`）、`ResourceAclContributions`（五类各一，键即类型）；经 `composition/required-ports.ts` 交出类型；
   - `providerResourceCatalogPersistence.ts` 加 `ResourceCatalogTableAclType = Exclude<ResourceCatalogOwnedAclType, ContributedAclResourceType>`；
     `ACL_TABLES` 只剩六张表（`satisfies Record<ResourceCatalogTableAclType, object>`）；`OWNER_NAME_UNIQUE_TYPES` 只剩本域五类；
     `OWNER_NAME_UNIQUE_CONSTRAINTS` 不动（见 §3 余项）；
   - `createResourceAclReadPort(db, accounts, contributions, identity?)`、`createResourceAclMutationPort(db, accounts, contributions, lifecycle?, identity?)`：
     第三参必填，`ResourceAclContributions | null`；贡献类型经 `aclContributionFor` 取 owner，在**同一个**快照 / 写事务里调用（快照：identity 行先于
     grants、users；写：identity → grants → 活跃用户 → 撞名 → 决策 → CAS → grants 替换 → after-write 钩子，次序不变）；`null` 只用于不服务贡献类型
     的两处：foreign 路径（`composeForeignResourceAclFor`）与按次构造的 `getResourceAcl` / `updateResourceAcl` / `composeResourceAclOperationApplication`
     ——后三者的类型参数收窄到 `ResourceCatalogTableAclType`（生产只用 `skill`），贡献类型在编译期被拒；
   - `composeResourceCatalogFor({ db, accounts, aclContributions, lifecycle? })`：`aclContributions` 必填（唯一生产构造点：daemon 的资源目录模块包，
     daemon / standalone / CrewStation 共用）；
   - owner：code-capability `infrastructure/capabilityTemplateCatalogRows.ts` 的 `createCapabilityTemplateAclIdentity()`（经
     `composition/capabilityTemplateOperations.ts` 导出）；development-automation `infrastructure/configAclIdentity.ts` 的
     `createDevelopmentConfigAclIdentities()`（四类，owner 自己的四表小名册；经新的 `composition/configAclIdentity.ts` 导出）；两者都不 import
     resource-catalog（结构类型，同 integration 的开发适配器），bootstrap 的 `composeResourceAclContributions()` 是唯一对照处。
3. **包读与 apply 读者**：`CapabilityTemplatePackageMutationOwner` 扩为 `extends CapabilityTemplatePackageRows`（`findOwnedIdsByName(handle, …)`、
   `listByIds / listByNames(transaction, …, orderById)`、`getById(transaction, id)`、`findBuiltinId(transaction, name)`，语句原样）；code-capability 的
   owner 臂 `...createCapabilityTemplatePackageRows()`。`createResourcePackageOwnedResourceLookup(db, rows)`、`createResourcePackageReadPort(db, accounts, rows)`、
   `bindPostgresqlResourcePackageTransactionReader(tx, actor, accounts, rows)`、`composeResourcePackageProvider({ …, capabilityTemplates })` 必填；
   `PackageResourceRow` 的模板行改为端口的 `CapabilityTemplatePackageRow`（导出文档仍是 owner 整行的 JSON）。两个包根（daemon HTTP、CLI `package`）
   原本就交 `createPostgresqlCapabilityTemplatePackageMutationOwner`，生产接线零改动。
4. **RFC-653**：事务回调里只调对象方法（`contribution.readSnapshotRow(transaction, …)`、`contribution.loadForMutation(transaction, …)`，与既有
   `identityPersistence.loadForMutation` 同形），不调工厂；扫描与 HEAD 相同：601 / 162 / 67 / 25 / 0（见 §5）。
5. **账本与门**：模块账本 25 → 18，`INITIAL_DEBT` 删 7 个哈希，`OPEN_SUCCESSORS` 删“S17 第 11 批”（负对照加“第 11 批”已关闭，后继词表探针改用第 12 批）；
   门的集合恰好少这 7 个键。`BOOTSTRAP_FILES` 加 `bootstrap/resourceAclContributions.ts`；`rfc317-acl-column-enrolment-guard` 的 owner 注入表加五张
   （类型 `ForeignResourceAclType | ContributedAclResourceType`）。不改 owner、不加 DAG 边。

## 1. 改动

模拟实测 87 个路径：源码 20 个（新增 5 个：resource-catalog 的 `application/ports/resourceAclContributions.ts`，code-capability 的
`infrastructure/capabilityTemplateCatalogRows.ts`，development-automation 的 `infrastructure/configAclIdentity.ts` 与 `composition/configAclIdentity.ts`，
`bootstrap/resourceAclContributions.ts`；改动 15 个，其中 bootstrap 1 个），`tests/` 下 66 个（新守卫 1 个、`architecture/` 3 个——census、rfc317 门、ACL 列入网
守卫——、既有用例 51 个、辅助 10 个、账本 JSON 1 个），另 `architecture/guard-manifest.json`。

- typecheck 在 56 个用例文件报 80 处（源码 0 处）：`composeResourceCatalogFor` 缺 `aclContributions` 59 处（48 个文件）、`composeResourcePackageProvider` 缺
  `capabilityTemplates` 4 处、端口构造参数个数 10 处（包读 / 查找 7、ACL 读写 2、apply 读者 1）、按次 ACL 助手收窄 4 处（`rfc223-owner-transfer`、
  `rfc304-template-upstream`、`rfc309-template-upstream-wiring` 用它读写能力模板，改走 `composeResourceCatalogFor(...).acl` / `composeOwnedResourceAclEndpoints`）、
  连带 3 处。
- 运行期才红的源码锁（typecheck 看不到，设计门逐个跑红再随改；8 个文件）：
  - `architecture/rfc317-table-ownership`（账本 / 哈希 / 后继词表与负对照，计划内）；
  - `architecture/rfc317-acl-column-enrolment-guard`（五张表离开名册后须登记为 owner 注入，否则“带 ACL 列却未入网”）；
  - `rfc345-resource-catalog-contracts.test.ts:404-409`（**源码里**提到 `ACL_TABLES` 的文件必须在 resource-catalog infrastructure——注释也算，
    application 端口文件的注释不要写这个标识符）、`:474-475`（按次助手的两个端口调用文本，现为 `(db, accounts, null)`）与 `:1902`
    （`reads: createResourcePackageReadPort(...)` 的调用文本）；
  - `rfc345-resource-acl-facade-retirement.test.ts:666`（`resources: createResourcePackageOwnedResourceLookup(...)` 的调用文本）；
  - `rfc349-postgresql-resource-package-bootstrap.test.ts:136`、`rfc349-resource-catalog-postgresql-adapters.test.ts:122-123`（包读 / 查找的调用文本）；
  - `rfc525-resource-catalog-required-selections-boundary.test.ts:189`（`composeResourcePackageProvider` 入参成员表逐项比对，加 `['capabilityTemplates', false]`）；
  - `rfc659-account-directory-reads-boundary.test.ts:274、:280`（ACL 写端口与包读端口的调用文本）；同文件 `:255-257` 的
    `composeResourceCatalogFor({ db, accounts, lifecycle` 正则与 `:323` 的 apply 读者正则——新属性 / 新实参写在后面即不受影响。

## 2. 测试策略

新增 `tests/rfc667-acl-roster-owner-contributions-boundary.test.ts`（含 `boundary`，登记 guard-manifest，`closedTableCrossings` 辅助，不扫全仓）：

- 静态：7 个键不在账本；名册与它的 10 个取用文件逐个不引用五张表、不越界；端口文件无表、无他模块 import；两个 owner 文件只引用自己的表、不越界、
  没有 `@/modules/` import（code-capability 的包行只经它自己的 RFC-609 adapter 取合同类型）；`bootstrap/resourceAclContributions.ts` 在 `BOOTSTRAP_FILES`；活的名册恰为六张、owner 均为 resource-catalog；贡献记录恰为五类、
  `type` 与键一致；
- 编译期：名册键 = `ResourceCatalogTableAclType`，本域类型与贡献类型恰好划分 `ResourceCatalogOwnedAclType`；`CatalogSelectorKind`、`ImportRefType` 在本域
  类型内，`BundleResourceType` 只多出能力模板；按次助手的类型参数 = 本域类型；8 条必填断言；
- 一次扫描的负对照（只在改动文件上）：7 处引用加回、名册经持久化面长回一张他域表、两个 owner 文件拷进 resource-catalog、端口 import owner；
- 锚定接线锁：daemon 资源目录模块包交 `composeResourceAclContributions()`；五类各取自 owner；两个包根交 owner 臂、owner 臂带 rows；
  `resourcePackageProvider`、`providerResourceCatalog`、按次助手与 foreign 路径的 `null`；消费方在自己持有的句柄上调用（快照 / 写事务、根句柄、apply 事务）；
- 双引擎对拍内联的原语句（HEAD `1b90d456` 的通用语句，`catalogResourcePredicate` 原样）：五类的快照行、写事务的读行 / 撞名命中与未命中 / CAS
  当前与过期、缺行——SQL 与绑定值、值、写后行逐一相同，事务内可见、回滚即消失；端到端（bootstrap 的贡献）：快照语句次序 identity → grants → users、
  404、`resource-name-conflict`、`acl-revision-conflict`、真实写入后行与 grants（前 owner 保留 read）；after-write 钩子抛错时 owner 的 CAS 随目录写事务回滚；
  不带贡献的端口拒绝贡献类型（原 foreign 语义）；能力模板的五种包读（含排序开关、内置 / 非内置、缺行）SQL / 值 / 行 / 文档字节相同，经包读端口、
  查找与 apply 读者（围栏与内置查找）端到端，事务内可见、回滚即消失。

## 3. 偏离与余项

- **偏离**：无（不加 DAG 边、不改 owner；新增一个 bootstrap 文件并登记 `BOOTSTRAP_FILES`）。
- **余项**：
  - `aclRegistry.ts` 的 `OWNER_NAME_UNIQUE_CONSTRAINTS` 仍列着五张贡献表的 owner × name 约束名（字符串，用于把 owner 的 CAS 写在 PostgreSQL 上撞唯一键时
    归为 409；不是表访问，门不计）；以后可随贡献一起交来。
  - `aclReadRepository.ts` 的七个按句柄读与 `sqliteAclReadRepository.ts` 的五个 `*InTx` 现在拒绝贡献类型（与 foreign 类型同一个报错）；它们没有生产调用方传贡献类型
    （生产只有 `getOwner(CatalogSelectorKind)`；legacy `resourceRefs.ts` 的四个检查无生产调用方）。
  - foreign 路径（开发适配器、employee\_\*）的快照仍用路由交来的 fallback identity + 根句柄上的 `getRevision`，与目录路径不同（既有差异，本批不统一）。
  - 五类的 identity 语句在两个 owner 里各写一份（与 integration、digital-employee 的 identity persistence 同样做法）。

## 4. RFC-294 演进

- **本步承担**：S17 第 11 批；S17 退出门的名册一项。

## 5. 设计门记录

派生只读 subagent（只审功能）在临时副本（`1b90d456`；其后 `a3c45292` 只改文档，补丁原样适用）整批模拟 87 个路径：门的集合 25 → 18，恰好少这 7 个键、
不多一个（模块账本与 `INITIAL_DEBT` 同删 7 条 / 7 个哈希，“S17 第 11 批”出开放后继词表）；不加 DAG 边、不改 owner；RFC-653 扫描与 HEAD 相同
（601 / 162 / 67 / 25 / 0，无法解析清单逐条相同，转交清单只有 `resourceAclRepository.ts:127 → :147` 的行号平移）；架构报告 60 道门逐项相同（只有
resource-catalog 组合控制流那一项 `resourceAcl.ts:54 → :57` 平移），计数只变生产文件 3,586 → 3,591（+5）与相应的 import / 符号 / 突变入口清单行
（新增的 13 条 import 全是 bootstrap → 模块 composition / required-ports、模块 → 平台或外部包，没有模块 → 模块）。tsgo 0 错（随改前 56 个用例文件 80 处、
源码 0 处）；改动文件 eslint `--max-warnings 0` 与 prettier 无告警；oxlint 0；depcheck 通过（4,916 个模块，0 条违规）。SQLite：`tests/architecture/`
150 个文件 1,521 例全过；相关的 667 个文件（按改动文件 / 符号选出 449 个，另加全部根目录守卫）5,385 例中 5,372 过、5 跳、8 红——7 例（6 个文件）是运行期
源码锁（§1 列出，随改后这 9 个文件重跑全过），1 例是 `rfc321`（临时副本的 git 历史只有一个提交，环境性）；新守卫 SQLite + PostgreSQL 17.12 共 14 例全过；PostgreSQL 17.12 上 64 个直接相关的双引擎
文件 676 例全过（一次性 tmpfs 容器，已删）；24 种突变见报告。

- **阻断（文档）**：§0 第 2 条把形状留成“表描述或读写参与者”二选一——表描述违反 G2（名册的动态取用照样触达他域的表、门照样看不见；包读的行类型仍要点名
  `capabilityTemplates`），按模拟定为参与者；§1～§3 是占位，按模拟定稿为本节 §0～§3；提案 G1 / AC-1 里“或交表描述 / 或拆成本域名册 + 贡献”的备选随之删去。
- **应修**：提案 §1 把 intent 上下文授权、agent 导入、概览列为“取他域表”的取用方——它们的类型只到本域六类，不受影响，改为编译期锁；包这一侧实际是三件事
  （owner + name 查找、预览 / 导出整行、PostgreSQL apply 读者的按 id 取行与内置查找），载体定为 RFC-609 的 owner 臂；按次构造的 ACL 助手须收窄（三个用例
  用它读写能力模板）；不得改走 foreign 路径（`ResourceAclIdentityPersistence` 的快照用路由的 fallback 行 + 根句柄 `getRevision`，结果不同）；
  `ownerNameIsUnique` 与约束名的归处；AC-2 补“SQL 文本与绑定值”；随改清单补 ACL 列入网守卫与其余 6 个运行期源码锁文件。

## 6. 集中验证（2026-12-08）

- **候选**：设计门模拟补丁原样应用到 HEAD `a3c45292`（与模拟基线代码相同，干净应用）。
- **静态**：tsgo 0 错；改动的现存 TS 文件 eslint `--max-warnings 0`、prettier 无告警；`bun run depcheck` 通过（4,916 个模块，0 条违规）。
- **后端全量（SQLite）**：3,324 个用例文件 27,984 例全过。
- **PostgreSQL**：设计门在两个引擎上跑过 64 个直接相关的双引擎文件（676 例，含经生产装配走 HTTP 的 `rfc099-acl-endpoints-matrix`）与守卫；以 exact SHA 的 CI 为准。

## 7. 实现门记录（2026-12-08）

另起的派生只读 subagent（只审功能）：**通过，带一条低级别应修（只在用例）**，生产代码无可改。搬走的语句逐条对 `git show HEAD:` 手工核过（快照读、身份读、撞名探查、CAS、包的查找 / 按 id 与名读 /
`getById` / 内置查找），`catalogResourcePredicate` 对非工作流类型原样返回，所以 owner 的 `eq` / `and` 生成同样的 SQL；每条都在原来的句柄上；顺序“身份 → 授权 → 用户 → 撞名 → 判定 → CAS →
授权 → hook”不变；`ownerNameIsUnique` 对五个类型仍为真、旧 owner 保留读、缺行 404；端到端两个引擎全过，预览 / 导出文档字节相同。唯一的生产装配点与两个包根接对；`null` 贡献只在外来路径与
收窄到本域六种类型的逐次辅助里。账本恰好少 7 个键，名册恰好六张表，架构报告只有 `resourceAcl.ts:54 → :57` 行号平移、生产文件 +5。改动的 54 个用例文件两个引擎各 509 例、57 个相关未改文件
两个引擎 976 例、`tests/architecture/` 1,521 例过。

- **应修（采纳）**：守卫“在交来的句柄上”那段只断言了按名读与内置查找；把 owner 臂的 `listByIds` / `getById` 改到根句柄的突变在 PostgreSQL 上漏过 → 补两条：未提交的改名对按 id 的两种读可见。
  本会话在 PostgreSQL 17.12 上复跑守卫 16 例过。
- **小项（采纳）**：1 守护进程的 ACL 路由分派没有锁——把某个贡献类型改走外来路径能过 → 守卫加锁：分派里不点名五个贡献类型、不出现外来路径，读写都落到 `ownedAcl`；2 PostgreSQL 上并发撞名
  转 `resource-name-conflict` 依赖 `aclRegistry.ts` 仍列着五张贡献表的约束名、此前无锁 → 守卫加锁。
