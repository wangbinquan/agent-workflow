# RFC-660 技术设计：引用检查、定时任务载荷与授权读改经 owner

源码路径如无特别说明均相对 `packages/backend/src/`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **逐条去向**（表 | 文件 → 做什么）：
   - `scheduledTasks` | `resource-catalog/infrastructure/agentPersistenceSemantics.ts`、`workflowPersistenceSemantics.ts`、`workgroupRepository.ts`：目录事务里查引用该代理 / 工作流 /
     工作组的定时任务 → integration 的事务内定时任务引用参与者；
   - `scheduledTasks` | `source-control/infrastructure/repositoryWorkspaceSqlStore.ts`（读启动载荷、查被引用的仓库）与 `repositoryWorkspaceStore.ts`（仓库 / 仓库组变更事务里改写启动载荷）
     → 同一参与者的读与改写方法；
   - `memories` | `source-control/infrastructure/repositoryWorkspaceSqlStore.ts`（按仓库组作用域计数）与 `repositoryWorkspaceStore.ts`（删除仓库组事务里查引用的记忆）→ memory 的
     记忆作用域引用读（按句柄）；
   - `codeHostConnections` | `source-control/infrastructure/repositoryTransportCredentialRepository.ts`（列出已配置连接）→ integration 的代码托管连接读（可与 RFC-655 的
     `createCodeHostFactQueries` 合并或并列）；
   - `resourceGrants` | `integration/infrastructure/developmentToolConnectionStore.ts`（某适配器的被授权人）与 `scheduledTaskPersistence.ts`（列表里按授权过滤的子查询）→
     resource-catalog 的授权读。
2. **形状**：沿用前几批的做法——消费方在自己的 application 端口声明窄接口，owner 实现（语句逐字搬），bootstrap 交入；事务里调用的给按句柄或按事务的形状，且不在事务回调里直接调工厂
   （RFC-659 记下的 RFC-653 转交上限陷阱）。子查询形式的联合（定时任务列表按授权过滤、按仓库组计数记忆）由设计门按语句数锁与语义裁定：拆成两条或登记读模型。具体名字、文件与装配
   由设计门按模拟确定。
3. **账本**：JSON 账本删这 10 条（59 → 49）。

## 1. 改动

由设计门按模拟列全。

## 2. 行为对拍

每条与原语句逐项同结果、同语句数（拆开处为声明的差异）、同排序、同事务；删除 / 改名的拒绝条件与错误码、改写后的载荷不变。

## 3. 测试策略

新增 `tests/rfc660-reference-checks-boundary.test.ts`（登记 guard-manifest）：键不在门的集合与账本里（语料下限、一次扫描的负对照）；每个新读 / 写与内联的原语句双引擎对拍
（播种被过滤掉的行）；事务内参与者随调用方事务回滚；接线的源码锁与“交替身即变红”的突变检查。

## 4. 偏离与余项

- **无偏离**。
- **余项**：S17 其余批次（RFC-654 design 附录 A）。

## 5. RFC-294 演进

- **本步承担**：S17 第七批，模块 JSON 账本 59 → 49。
- **留下**：见 §4。
