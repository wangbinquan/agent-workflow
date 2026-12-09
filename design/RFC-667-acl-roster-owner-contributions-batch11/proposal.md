# RFC-667 ACL 名册改由 owner 提供他域的资源表（RFC-294 S17 第十一批）

- **状态**：Draft（2026-12-08）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17（退出门含“resource-catalog 的 `ACL_TABLES` 名册不再含他域的表，或门能认出名册的取用方”，
  review-2026-12-06 R22）；分批见 [RFC-654](../RFC-654-te-collab-table-access-batch1/design.md) 附录 A 第 11 批。

## 1. 背景（HEAD `1b90d456`）

resource-catalog 的通用 ACL 机制（可见性、授权、包导入导出、概览、intent 上下文授权、agent 导入）按资源类型从 `ACL_TABLES(handle)[type]` 取表，名册里混着他域的表：
development-automation 的 `actionTemplates`、`automationPolicies`、`digitalEmployees`、`verificationProfiles`，code-capability 的 `capabilityTemplates`。表归属门只在名册的**声明处**
（`resourceVisibility.ts`）认出这些引用（账本 5 条），另有 `packageResourceRows.ts` 与 `postgresqlResourcePackageMutationParticipants.ts` 直接引用 `capabilityTemplates`（2 条）；经名册的
**动态取用**（`ACL_TABLES(db)[type]` 的 6 处以上）门看不到。

## 2. 目标

- **G1**：resource-catalog 的 ACL 名册只含它自己的表；他域可受 ACL 管理的资源类型由 owner 模块以 resource-catalog 声明的贡献端口提供（表的读写由 owner 实现，或 owner 交出满足端口的
  表描述），bootstrap 汇总后交给 ACL 机制；不加 DAG 边。
- **G2**：7 条账本清偿（33 → … → 25 → 18）；名册的动态取用不再能触达他域的表，门由此在 S17 收门时无需再认名册的取用方。
- **G3**：可见性、授权、包导入导出、概览、intent 上下文授权与 agent 导入的结果、排序、事务边界与错误码不变；以现有用例与双引擎对拍为准。

## 3. 非目标

- 改变哪些资源类型受 ACL 管理；读模型登记；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的集合恰好少这 7 条、不多一条；`ACL_TABLES` 只剩 resource-catalog 自有的表（或被拆成本域名册 + 贡献）；“S17 第 11 批”出开放后继词表。
- **AC-2**：每类受影响操作在两个引擎上与原实现同结果（行、顺序、事务内可见性与回滚、错误码）。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
