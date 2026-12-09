# RFC-667 ACL 名册改由 owner 提供他域的资源表（RFC-294 S17 第十一批）

- **状态**：In Progress（2026-12-08：设计门已过、按其定稿；实现与用例已写完，集中验证中）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17（退出门含“resource-catalog 的 `ACL_TABLES` 名册不再含他域的表，或门能认出名册的取用方”，
  review-2026-12-06 R22）；分批见 [RFC-654](../RFC-654-te-collab-table-access-batch1/design.md) 附录 A 第 11 批。

## 1. 背景（HEAD `1b90d456`，按设计门订正）

resource-catalog 的通用 ACL 机制按资源类型从 `ACL_TABLES(handle)[type]` 取表（`modules/resource-catalog/infrastructure/resourceVisibility.ts:29-56`），
名册里混着他域的五张表：code-capability 的 `capabilityTemplates` 与 development-automation 的 `actionTemplates`、`verificationProfiles`、
`digitalEmployees`、`automationPolicies`。表归属门只在名册的**声明处**认出它们（账本 5 条），另有 `packageResourceRows.ts:54`（行类型）与
`aggregateAdapters/postgresqlResourcePackageMutationParticipants.ts:335-351`（apply 读者按 id 取整行）与 `:362、:389-397`（按名取内置模板）直接引用
`capabilityTemplates`（2 条）。

名册的取用方（设计门逐个核过类型与调用方）：

- **会触达他域表的**：
  - ACL 快照 `aclReadRepository.ts` 的 `createResourceAclReadPort().readSnapshot`（经 `ownedAclTable`，目录快照事务里按 id 读 identity 行，再读 grants、users）；
  - ACL 写 `resourceAclRepository.ts` 的 `ownedIdentityForMutation`（目录写事务里读 identity 行、owner × name 撞名探查、CAS 写回）；
  - 包读 `packageResourceRows.ts:30、:162、:177`（owner + name 查找在根句柄上，预览 / 导出按 id / name 取整行在目录读事务里，导出文档是整行的 JSON）。
  - 生产入口：能力模板的 ACL 路由（`bootstrap/daemonModules/resourceCatalog.ts:194-204`）、开发配置四类的 ACL 路由（同文件 `:232-267` 的兜底分支）、资源包的两个根
    （`bootstrap/daemonHttpComposition.ts:880-890`、`bootstrap/commandBootstraps.ts:152-163`）。
- **类型上只到本域六类的**（`CatalogSelectorKind` / `ImportRefType`，从未能触达他域表）：intent 上下文授权（`intentContextResourceAuthorization.ts:28`）、
  agent 导入（`agentImportQueries.ts:41`）、概览计数（`resourceCatalogOverview.ts:37、:68`）、`getOwner`（intent apply 预检）。
- **只有用例调用的**：`aclReadRepository.ts` 的七个按句柄读与 `sqliteAclReadRepository.ts` 的五个 `*InTx`（经 legacy `resourceRefs.ts`，无生产调用方传他域类型）。
- `visibleRowsCondition` 只收调用方交来的列（目录六张表），不取名册。

## 2. 目标

- **G1**：resource-catalog 的 ACL 名册只含它自己的六张表；他域五类改为“贡献类型”：owner 在目录交来的事务上回答 identity 行
  （快照读一句；写事务里读行、撞名探查、CAS 写回——与 integration / digital-employee 的 `ResourceAclIdentityMutation` 同形），resource-catalog
  声明端口 `ResourceAclContributions`，code-capability 与 development-automation 在各自 infrastructure 结构实现、经 composition 薄导出，bootstrap
  （新文件 `bootstrap/resourceAclContributions.ts`）汇总交给 `composeResourceCatalogFor`（必填）；包读与 apply 读者的能力模板行由 RFC-609 的
  owner 臂交来（`CapabilityTemplatePackageRows`，两个包根已在装它）。不交表描述（见 design §0 第 2 条），不加 DAG 边、不改 owner。
- **G2**：7 条账本清偿（模块账本 25 → 18，`INITIAL_DEBT` 同删 7 个哈希）；名册与它的取用方再也触达不到他域的表——名册里没有、贡献里也没有表，
  S17 收门时门无需再认名册的取用方。
- **G3**：ACL 快照与写入、包的查找 / 预览 / 导出 / apply 读者的结果、排序、SQL 文本与绑定值、事务边界与错误码不变；intent 上下文授权、agent
  导入与概览不经过改动的路径（类型上只到本域六类），以编译期断言锁住；以现有用例与双引擎对拍为准。

## 3. 非目标

- 改变哪些资源类型受 ACL 管理；读模型登记；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的集合恰好少这 7 个键、不多一个；`ACL_TABLES` 恰为本域六张表（键集合与 `ResourceCatalogTableAclType` 相同，值的 owner 均为
  resource-catalog）；“S17 第 11 批”出开放后继词表。
- **AC-2**：五类贡献类型的 identity 读 / 撞名 / CAS 与能力模板的五种包读，在两个引擎上与原语句同 SQL 文本与绑定值、同行与次序；在目录交来的
  事务上可见、随其回滚；端到端的 ACL 读写（404、`resource-name-conflict`、`acl-revision-conflict`、grants 替换与前 owner 保留 read）与原实现相同。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
