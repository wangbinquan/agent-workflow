# RFC-659 技术设计：其他模块读账户表改经 identity-access

源码路径如无特别说明均相对 `packages/backend/src/`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **逐条去向**（表 | 文件 → 读什么）：
   - `users` | `collaboration/infrastructure/reviewNodeReviewerStore.ts`：评审人行联用户表取完整用户（`listForTask`）、按 id 的活跃校验（`activeUserIds`）；
   - `users` | `integration/infrastructure/scheduledTaskPersistence.ts`：按 id 取公开用户；
   - `users`、`userPermissionGrants` | `memory/infrastructure/memoryCatalogOperations.ts`：事务里读操作者的角色、状态与权限；
   - `users` | `resource-catalog/infrastructure/aclReadRepository.ts`：授权行联用户表取被授权人；
   - `users` | `resource-catalog/infrastructure/agentImportQueries.ts`：按 id 取 owner 的用户名；
   - `users` | `resource-catalog/infrastructure/aggregateAdapters/postgresqlResourcePackageMutationParticipants.ts`：按用户名取 id 与状态；
   - `users`、`userPermissionGrants` | `resource-catalog/infrastructure/mcpRuntimeTestTransitions.ts`：读 owner 的角色、状态与权限；
   - `users` | `resource-catalog/infrastructure/packageResourceRows.ts`：按 id 取用户名；
   - `users` | `resource-catalog/infrastructure/resourceAclRepository.ts`：ACL 写事务里校验被引用的用户是否活跃；
   - `users` | `resource-catalog/infrastructure/workgroupMutationParticipant.ts`：事务里按 id 取状态。
2. **形状**：identity-access 提供一个按句柄的账户读工厂（`(db) => AccountDirectoryReads`，与 RFC-658 的 `createActiveUserReads` 同一做法，可以合并或并列），覆盖：按 id 取公开用户 /
   用户名 / 状态、按用户名取 id 与状态、读角色与权限；语句逐字搬。各消费方在自己的 application 端口声明窄接口，bootstrap 交入。联表处由设计门按语句数锁与语义选择：拆成两条
   （先本模块行、后按 id 取用户）或登记为读模型（推迟到末批）。具体名字、文件与各模块的装配路径由设计门按模拟确定；原则同前几批。
3. **账本**：JSON 账本删这 12 条（71 → 59）。

## 1. 改动

由设计门按模拟列全。

## 2. 行为对拍

每条与原语句逐项同结果、同语句数（联表拆开时为声明的差异）、同排序、同事务；系统用户与停用 / 待邀请用户的处理不变。

## 3. 测试策略

新增 `tests/rfc659-account-directory-reads-boundary.test.ts`（登记 guard-manifest）：键不在门的集合与账本里（语料下限、一次扫描的负对照）；每个新读与内联的原语句双引擎对拍
（播种被过滤掉的行：停用、待邀请、不存在的用户、别的用户的权限）；接线的源码锁与“交替身即变红”的突变检查。

## 4. 偏离与余项

- **无偏离**。
- **余项**：S17 其余批次（RFC-654 design 附录 A）。

## 5. RFC-294 演进

- **本步承担**：S17 第六批，模块 JSON 账本 71 → 59。
- **留下**：见 §4。
