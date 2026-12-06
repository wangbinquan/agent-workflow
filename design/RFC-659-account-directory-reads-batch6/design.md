# RFC-659 技术设计：其他模块读账户表改经 identity-access

源码路径如无特别说明均相对 `packages/backend/src/`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；按设计门修订）

1. **逐条去向**（12 个键、17 条语句；行号取 HEAD `73772d421`）：
   - `collaboration/infrastructure/reviewNodeReviewerStore.ts`：评审人行联用户表（`:76-84`，唯一的真联表）与按 id 的活跃校验（`:86-94`）；
   - `integration/infrastructure/scheduledTaskPersistence.ts`：owner 身份按 200 一批在根句柄上读（`:120-137`）、ACL 快照读整行用户（`:189-205`）、ACL 写事务里读 (id, status)（`:244-247`）；
   - `memory/infrastructure/memoryCatalogOperations.ts`：记忆移动事务里读账户（`.limit(1)`）再读权限，调用两次（`:826`、`:897`）；
   - `resource-catalog/infrastructure/mcpRuntimeTestTransitions.ts`：ACL 事务里逐个会话读 owner 的角色 / 状态与权限；
   - `resource-catalog/infrastructure/aclReadRepository.ts`：一个可串行化目录事务里三条语句（资源行、授权行、用户），只有第三条要搬；
   - `resource-catalog/infrastructure/resourceAclRepository.ts`：ACL 写事务里读被引用用户的活跃 id；
   - `resource-catalog/infrastructure/workgroupMutationParticipant.ts`：事务里读 (id, status)；
   - `resource-catalog/infrastructure/aggregateAdapters/postgresqlResourcePackageMutationParticipants.ts`：`findActiveUsersByIds`（另一个 `findActiveUsers` 没有生产调用方，删除）；
   - `resource-catalog/infrastructure/packageResourceRows.ts`：事务里读成员用户名、根句柄上 `findActiveUsersByUsername`；
   - `resource-catalog/infrastructure/agentImportQueries.ts`：按 id 取 owner 用户名（另一个没有调用方的 `createImportReferenceReadPortInTransaction` 删除）。
     语句层面只有两处声明的差异：评审人配置由一条联表变两条（任务没有评审人时仍是一条）；定时任务的 ACL 快照只取五个公开列而不是整行。
2. **联表拆开，不登记读模型**：评审人联表拆成“先读本模块的评审人行、再按去重后的 id 取公开用户”。没有用例数它的语句；每个节点的评审人按显示名、再按唯一的用户名排序，结果次序不变；
   外键 `review_node_reviewers_reviewer_user_id_users_id_fk` 是 `restrict`，内联接从来没丢过行，拆开后仍跳过没有账户的行。12 个键全部关闭，末批的读模型登记不需要它。
3. **形状**：
   - **identity-access**：`infrastructure/accountDirectoryReads.ts` 的 `createAccountDirectoryReads(db)`——`activeUserIds`（委托 RFC-658 的读）、`statuses`、`publicUsers`、
     `identities`、`usernames`、`byUsernames`、`account`、`roleAndStatus`、`permissionGrants`；语句逐字搬，空输入不发语句；与 RFC-658 的文件并列（不合并，RFC-658 的守卫不动）；
     `composition/accountDirectoryReads.ts` 只给 bootstrap 再导出。不复用 `OwnerIdentityQueries`（它把系统用户从 `IN` 列表里去掉）与 `userDirectory.lookup`（排除系统用户）。
   - **消费方端口**：collaboration `ReviewerAccountReads`（根句柄上的绑定实例）；integration `ScheduledTaskAccountReadsFactory`；memory `MemoryActorAccountReadsFactory`；
     resource-catalog `ResourceCatalogAccountReadsFactory`（沿途必填）。`ReviewNodeReviewerStore` 去掉 `activeUserIds`、`listForTask` 改返回 id；按 db 的
     `getResourceAcl` / `updateResourceAcl(db, accounts, …)` 多一个参数（按 db 缓存的只有授权，ACL 应用无状态、按调用构造）。
   - **事务回调里不要直接调工厂**：在事务回调里直接调账户读工厂，会让外层构造函数被 RFC-653 的门记成“转交回调的包装”，七个 `input.accounts` 变成无法解析的回调
     （25 → 32，超过 rfc629 的上限 25）。所以 `aclReadRepository`、`resourceAclRepository` 与 `scheduledTaskPersistence` 经一个接收（句柄、工厂）的辅助函数调用
     （同 RFC-658 的 `activeTaskMembers(tx, activeUsers, …)`）；改后扫描与 HEAD 相同：25 个无法解析 / 601 个范围 / 162 个入口 / 67 个转交 / 0 条发现。
   - **装配**：`rfc380-daemon-module-bundles` 只许 `providerCore` 导入 identity-access，所以 `DaemonProviderCore.accountReads = createAccountDirectoryReads`；`daemonApplication`
     把 `core.accountReads` 交给 resource-catalog、memory、定时任务与 intent 的模块包；task-execution 模块包调 `composeTaskReviewersPort(collaboration, core.accountReads(db))`；
     `daemonHttpComposition` 交 `input.modules.core.accountReads`；`commandBootstraps` 自己导入工厂。维护 worker 不建任何消费方（必填参数加 typecheck 证明）。不新增装配文件。
4. **账本**：JSON 账本删这 12 条（71 → 59）；rfc317 门的 `CONTENT_DEBT_SUCCESSORS` 里把工作组参与者映射到 `workgroupRepository.ts` 的那条后继一并删除。

## 1. 改动

设计门模拟实测 161 个文件，实现时再加 `memory/application/actorFromAccount.ts` 的注释：源码 43 个（6 个新增）、用例侧 118 个（含账本与新守卫）、`architecture/guard-manifest.json`。typecheck 在 108 个用例文件报 197 处（全是机械改动：
新参数、新端口、`ReviewNodeReviewerStore` 形状、约 40 处按 db 的 ACL 调用）。随改的锁：rfc345 resource-catalog 合同（3 处锚点）、rfc349 PostgreSQL 包装配、rfc349
PostgreSQL 适配器（2 处）、rfc349 daemon provider core（封闭键集）、rfc359-w4-d16（生命周期调用）、rfc523（调用参数）、rfc525（provider 选项）、rfc305（加两行导入）、
rfc359-w4-b3a（存储形状）、rfc520（`accounts: unused`）、rfc359-w16；删 `findActiveUsers` 连带 rfc349 成员名单与 rfc370 的替身各一行。

## 2. 行为对拍

每处的值、`.limit(1)` / `IN` / 状态过滤、事务内语句次序、错误码与消息、系统用户与结果次序都不变；只有 §0 第 1 条末尾声明的两处语句层面差异。

## 3. 测试策略

新增 `tests/rfc659-account-directory-reads-boundary.test.ts`（登记 guard-manifest，15 例）。既有用例漏掉五种替身（memory 读到空权限、去掉“账户已非活跃”的拒绝；MCP 把 owner
状态替成活跃、读到空权限；定时任务 ACL 写的状态校验替成全部活跃），守卫逐一覆盖：

1. **扫描**：语料下限；12 个键既不是在用跨越也不在账本里；消费方文件不再引用两张表；后继表不再点名工作组参与者；owner 文件正对照；负对照一次扫描（10 个文件加回两张表、
   把 owner 文件拷进 resource-catalog）。
2. **接线**：17 条条件类型断言（新依赖必填）与锚定的源码锁（每处 bootstrap / composition 交接与每处句柄绑定）。
3. **双引擎**：每个读与内联的原语句值、SQL 文本与语句数相等（播种停用、待邀请、不存在与系统用户以及别人的权限）；绑定事务的读看得见事务内的写；评审人拆开与内联的联表相等；
   定时任务 owner 身份、ACL 快照与写；对 ACL 快照 / 写、记忆移动（存储的权限计数、拒绝非活跃账户）与 MCP 转换（停用的 owner 被撤销、存储的绕过保留）用替身工厂断言。
   句柄与替身工厂的断言只在 PostgreSQL 上区分得开（SQLite 的事务就是根句柄本身，`databaseTransaction.ts:281`）；两个引擎上都由源码锁兜底。
4. **突变**：17 种替身全部变红。

## 4. 偏离与余项

- **无偏离**。
- **余项**：S17 其余批次（RFC-654 design 附录 A）。

## 5. RFC-294 演进

- **本步承担**：S17 第六批，模块 JSON 账本 71 → 59。
- **留下**：见 §4。

## 6. 设计门记录

派生只读 subagent（只审功能）整批模拟：无阻断，6 应修全部采纳——S1 §0 把站点描述错了（只有评审人是真联表；12 个键 17 条语句，逐条列出并声明两处差异；联表拆开）；
S2 删一条后继；S3 事务回调里直接调工厂触发 RFC-653 的转交上限（用辅助函数的形状）；S4 装配要经 provider core；S5 既有用例漏掉五种替身（守卫覆盖）；S6 列出影响面。
小项：N1 删两个没有调用方的函数（采纳，连带 rfc349 名单与 rfc370 替身各一行）；N2 不复用排除系统用户的读（采纳）；N3 `memory/application/actorFromAccount.ts` 的“S17 债”
注释过期（采纳，改写）；N4 `identities()` 可委托既有的 `listByIds`（不采纳：那份读把系统用户从 `IN` 里去掉，委托会改结果）。验证：门的集合恰好少这 12 条；架构报告只有
`resourceAcl.ts` 一处行号平移；tsgo 0 错、改动文件 eslint / prettier / oxlint 无告警；SQLite `tests/architecture/` 1,505 过与另外约 920 个文件在锁修好后全过（一个分块在
负载 77 时被系统杀掉，重跑通过）；PostgreSQL 17 上 23 个文件 200 过（1 败为 rfc349 锁，已修），复跑守卫加 4 个文件 37 过。

## 7. 集中验证记录

- 以设计门的模拟补丁为底，加删两个没有调用方的函数（连带 rfc349 成员名单与 rfc370 替身各一行）与 memory 注释改写。tsgo 0 错；改动的 162 个文件 eslint `--max-warnings 0`
  无告警、prettier 已格式化，oxlint 三条既有告警（不在改动行）。
- 架构报告（工作树对 HEAD）：各门集合不变，只有 `composition-control-flow-resource-catalog` 一处行号平移（计数仍 1）。
- 选出的 583 个用例文件在 SQLite 上 5,070 例：2 败——RFC-659 守卫仍锁着已删函数的方法体（由本次删除引起：改为断言它不再存在，复验 15 例全过）；rfc167 既有时序余量
  （单跑 29 例全过）。其余全过。
- PostgreSQL 取实现门与 CI（设计门已在 17 上跑过 23 个文件）。

## 8. 实现门记录

另起的派生只读 subagent（只审功能）：无阻断。17 条语句逐条对 HEAD 读过（列、过滤、`.limit(1)`、IN、200 一批、句柄、事务内次序、错误码与消息、系统用户），评审人拆开的行与次序、
声明的两处差异、按调用构造 ACL 应用均无问题；生产装配各处交真实工厂，维护 worker 不建消费方；RFC-653 扫描在 HEAD 与工作树上都是 601 / 162 / 67 / 25 / 0。PostgreSQL 17.12：
161 个文件 2,423 例（两个引擎同进程、三个隔离分块、负载 13～20）2,418 过，5 败都是 PostgreSQL 应用生命周期用例的 5 s / 10 s 超时，分布在 4 个文件，单跑全过；新守卫 22 / 22。
突变：大多被咬住（M1～M5 只被新守卫咬住，印证既有用例漏掉它们），两种绿：

- **应修（采纳）**：评审人排序没有锁——种子让按 id、按用户名、按显示名三种排序结果相同：改为显示名与 id 次序相反、两人同显示名而用户名与 id 次序相反，并断言具体次序
  （按 id 排序的突变变红）；STATE 的范围仍写“两处联表 / 由设计门裁定”，订正。
- **小项（采纳）**：包读按用户名只取活跃账户的过滤没有用例（早于本 RFC 的缺口）：守卫加一例（过滤改成恒真的突变变红）；§3 句柄断言只在 PostgreSQL 上区分得开的措辞；
  17 条“必填”断言只在 typecheck 下生效，守卫加注释；提案 §1 两处读只返回 (id, 用户名)；§1 的源码文件数与随改锁清单（加 rfc520、rfc359-w16）。
