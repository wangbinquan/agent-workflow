# RFC-660 技术设计：引用检查、定时任务载荷与授权读改经 owner

源码路径如无特别说明均相对 `packages/backend/src/`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；按设计门修订）

1. **逐条去向**（键是（表、文件），一个文件里对该表的每条语句都要搬；行号取 HEAD `dd89719b2`）：
   - `scheduledTasks` × `resource-catalog/infrastructure/agentPersistenceSemantics.ts`、`workflowPersistenceSemantics.ts`、`workgroupRepository.ts`：目录事务里查引用该代理 / 工作流 / 工作组的
     定时任务（删除拒绝的依据）→ integration 的事务内读 `launchTargets`；
   - `scheduledTasks` × `source-control/infrastructure/repositoryWorkspaceSqlStore.ts`：读启动载荷、按仓库查引用它的定时任务 → `launchPayloads`、`schedules`、
     `enabledSchedulesContaining(needle)`（SQL 文本逐字节相同，`rfc359-w20-repository-reference-counts` 比对录到的 SQL）；
   - `scheduledTasks` × `repositoryWorkspaceStore.ts`：两处**写**——封存时改写启动载荷（`:86-92`）、删除仓库组时停用定时任务并写 `lastError`（`:271-280`）→ 同一参与者的
     `rewriteLaunchPayload`、`disable(ids, lastError)`，在 source-control 的事务里执行；
   - `memories` × `repositoryWorkspaceSqlStore.ts`：按仓库组作用域计数 → memory 的 `scopeCounts(ids | 'all')`；
   - `memories` × `repositoryWorkspaceStore.ts`（`:233-253`）：删除仓库组时**归档**该作用域的记忆（UPDATE status）并把 `archivedMemories` 返回给 API → `archiveGroupScope(groupId)`
     （返回条数），在 source-control 的事务里执行；
   - `codeHostConnections` × `source-control/infrastructure/repositoryTransportCredentialRepository.ts`（`:327-389`）：五条语句——列表、按 id 取、记录最近一次测试（UPDATE），
     以及事务里的 UPSERT 与 DELETE（先校验 fence、再写行、再写投影；DELETE 的影响行数决定 `removed` / `missing`）→ integration 的 `configuredCodeHostConnectionRows`
     （`list`、`find`、`upsert`、`remove` 返回布尔、`recordTest`）。RFC-655 的 `createCodeHostFactQueries` 只读三列、不写，不复用。
   - `resourceGrants` × `integration/infrastructure/developmentToolConnectionStore.ts`：某适配器的被授权人 → resource-catalog 的 `granteeUserIds`；
   - `resourceGrants` × `integration/infrastructure/scheduledTaskPersistence.ts`：六条语句——总览计数 `countVisible`（`:70-95`，内嵌授权子查询）、`loadGrantLevel`（`:97-114`）、
     `listGrantedResourceIds`（`:115-124`，列表先取授权 id、再在内存里过滤，`application/scheduledTasks.ts:314-320`）、`loadAcl`（`:187-200`）、`replaceAclAtomically` 事务里的
     DELETE + INSERT（`:256-275`）→ resource-catalog 的 `grantLevel`、`grantedResourceIds`、`grants`、事务内 `replace`（每个都带资源类型）。
2. **两处子查询联合**：
   - **总览计数拆开**：看不到全部定时任务的操作者由一条（内嵌授权子查询）变两条（先取授权 id，再 `owner = ? OR id IN (…)`）；有绕过 / `tasks:read:all` 的仍是一条、不读授权。
     对 owner、被授权人、过期授权、其他类型的授权与无授权，两个引擎上与原子查询相等（`inArray([])` 生成 `false`）；`rfc311` 以管理员跑的 `/api/overview` 仍是 8 条。门还没有读模型登记，
     而验收要求恰好 −10，所以这里只能拆。拆开后授权 id 逐个绑定为参数（无上界：一个非绕过用户持有 65,535 条以上定时任务授权时会超过 PostgreSQL 的参数上限），两条语句之间授权若变化，
     计数可能短暂与授权读不一致；两者都不现实，作为同一处声明的差异记下（实现门 N1）。
   - **仓库组列表的 `'all'` 记忆计数不拆**：`rfc602-repository-group-queries.test.ts:288,295` 把列表锁在 4 条读、记忆那条读回 13 行；拆开会变 5 条并带一个包含所有组 id 的无界 IN；
     把 `scope_id IN (SELECT id FROM repo_groups)` 原样搬进 memory 又会新增一条 memory → source-control 的跨越。改为 memory 统计**所有**仓库组作用域的计数，`listRepoGroups` 按它列出的
     组取计数（`repositoryGroups.ts:295`），所以 DTO 相同。声明的差异：存储里的映射可能含已不存在的组的作用域 id；rfc602 不变。
3. **形状**：
   - **integration（owner）**：`infrastructure/scheduledTaskReferenceFacts.ts` 的 `createScheduledTaskReferenceFacts(db)`（`launchTargets`、`launchPayloads`、`schedules`、
     `enabledSchedulesContaining`、`rewriteLaunchPayload`、`disable`）；`infrastructure/configuredCodeHostConnectionRows.ts`。
   - **memory（owner）**：`infrastructure/repositoryGroupMemoryFacts.ts`（`scopeCounts`、`archiveGroupScope`）。
   - **resource-catalog（owner）**：`infrastructure/foreignResourceGrantRows.ts`（`granteeUserIds`、`grantLevel`、`grantedResourceIds`、`grants`、`replace`，都带资源类型）。
   - 每个 owner 工厂经一个薄的 `composition/<name>.ts` 再导出给 bootstrap，不走模块根的 composition 汇总。
   - **消费方端口**：resource-catalog 在 `composition/required-ports.ts` 声明 `SubjectScheduleReferencePort = (tx) => { launchTargets() }`（与 `taskReferences` 并排，沿途必填）；
     source-control 的 `RepositoryWorkspaceTaskPorts` 加 `schedules` 与 `groupMemories` 两个工厂（存储读用 `this.database`、写用 `tx`），传输凭据仓库以第二个构造参数收
     `ConfiguredCodeHostConnectionRowsFactory`；integration 声明 `ScheduledTaskGrantRowsFactory`（第四个参数，`ScheduledTaskRuntimeInput.grantRows`）与 `DevelopmentToolGrantees`。
   - **RFC-653 陷阱**：ACL 写事务里直接调 `grantRows(tx).replace(…)` 会让无法解析的回调 25 → 26（超过 rfc629 的上限）；改经辅助函数 `replaceScheduleGrants(tx, grantRows, …)`
     （同 `referencedStatuses` 的形状），其余新调用都是属性访问或不在回调里；改后扫描与 HEAD 相同（601 / 162 / 67 / 25 / 0，转交与无法解析的清单逐条相同）。
   - **装配**：source-control 的存储在 10 处、7 个根构造（provider core、task-execution 准备、维护 worker 图、独立维护 worker、CrewStation、CrewStation 维护、备份准备）；新文件
     `bootstrap/repositoryWorkspacePorts.ts`（登记 `BOOTSTRAP_FILES`）给 7 个根同一份端口，内部不必层层穿参。`daemonModules/resourceCatalog.ts`（两处）、`scheduledTasks.ts`、
     `integration.ts`、`providerCore.ts` 交入。rfc380 对 daemon 模块包的导入限制只涉及 identity-access，这些导入不受限。
4. **账本**：JSON 账本删这 10 条（59 → 49）。

## 1. 改动

设计门模拟实测 134 个文件：源码 38 个（10 个新增）、用例 95 个、`architecture/guard-manifest.json`。typecheck 在 92 个用例文件报 173 处（全是新增参数）。随改的锁与用例：
rfc656 守卫（剩下读 `resource_grants` 的只有 knowledge-evolution）、rfc659 守卫（`createScheduledTaskPersistence(…)` 的单行锁改为容许折行，`composeClassicCatalogs({` 的锁里
`scheduleReferences` 放在 `accounts` 之后）、rfc527 的文本锁、`rfc349-integration-provider-adapters`（PostgreSQL 替身多一条授权读的回应）、两个 w20 用例、四处 guard-manifest 行数。

## 2. 行为对拍

每条语句与原语句逐项同结果、SQL 文本逐字节相同（w20 比对录到的 SQL）、同事务（写都在调用方的事务里，随之回滚）；删除拒绝的条件与错误码、改写后的载荷、停用与 `lastError`、
归档条数、`removed` / `missing` 判定都不变。语句层面只有 §0 第 2 条声明的两处差异。

## 3. 测试策略

新增 `tests/rfc660-reference-checks-boundary.test.ts`（登记 guard-manifest）：语料下限；10 个键既不是在用跨越也不在账本里；消费方文件不再引用对方的表；owner 文件只引用自己的表；
一次扫描的负对照（10 处引用加回、把 memory 的 owner 文件拷进 source-control、把组子查询放进 memory）；11 条必填断言与锚定的接线锁（含辅助函数与事务绑定）；双引擎上每个 owner 与
内联的原语句比对（行、SQL 与值），播种被过滤掉的行（停用 / 大写 / `_` 通配 / 坏载荷，已归档 / 全局 / 孤儿记忆，其他类型 / 过期授权）；两处声明的差异钉住；每个 owner 写都随调用方
事务回滚；经端口的工作流删除拒绝、仓库组删除、传输仓库的 `stale` / `removed` / `missing`；存储层的被授权人检查（设计门最后一个突变靠它变红）。设计门的 18 种突变全部变红。

## 4. 偏离与余项

- **无偏离**。
- **余项**：S17 其余批次（RFC-654 design 附录 A）；`RepositoryWorkspaceTaskPorts` 现在也带非任务的端口，改名留给后续批次；integration 的连接服务仍经 source-control 的管理参与者
  走事务，把事务移到 integration 不在本 RFC 范围。

## 5. RFC-294 演进

- **本步承担**：S17 第七批，模块 JSON 账本 59 → 49。
- **留下**：见 §4。

## 6. 设计门记录

派生只读 subagent（只审功能）整批模拟：方案无阻断；文档有一处阻断——原 §0 第 1 条、G1 与提案 §1 少写了 4 个键里的大部分语句（好几条是事务里的写，不是读），按模拟逐条改写为上表。
应修全部采纳：S1 两处子查询联合一拆一不拆（§0 第 2 条）；S2 RFC-653 陷阱只在 ACL 写的授权替换一处，用辅助函数；S3 source-control 的装配形状；S4 SQL 文本逐字节相同；
S5 随改的锁与用例。小项：N1 “定时任务列表的子查询”实为总览计数（采纳）；N2 不并入 `createCodeHostFactQueries`（采纳）；N3、N4 记为余项（采纳）。验证：门 19 / 19，账本 59 → 49
恰好这 10 条；架构报告 60 道门逐字节相同；tsgo 0 错、改动的 130 个 TS 文件 eslint / prettier / oxlint 无告警；SQLite 651 个选出文件加 18 个 HTTP / 行为文件全过（6 败都由本次引起，
模拟里已修）；PostgreSQL 17.12 上守卫 16 / 16、39 个相关文件 365 例全过，rfc311 的性能守卫两个引擎与基线相同。

## 7. 集中验证（2026-12-06）

- **候选**：工作树对 HEAD `b5a9113ee` 的差异与设计门模拟补丁逐行相同（5,707 行，去掉 index 行后比对），设计门在同一内容上的 PostgreSQL 证据（39 个文件 365 例）可直接引用。
- **静态**：tsgo 0 错；改动的 TS 文件 eslint `--max-warnings 0` 与 prettier 无告警；oxlint 的 3 条告警都在未改动的行上（`rfc602-repository-group-queries.test.ts:286`、
  `rfc287-t13-deferred-prep.test.ts:207,213`）。架构报告各门集合与 HEAD 相同。
- **SQLite**：选出的 418 个用例文件四路并行，3,679 例过、1 例红——`rfc167-dynamic-workflow-engine` 的 approve 一例在四路并行负载下超过它自设的 5 秒结算期限（收到 `running`），
  与 STATE 记载的既有时序余量同形（对照代码在负载下同样红过）。这一例恢复运行后要走到任务隔离准备，正经过本 RFC 改接的 source-control 存储，所以单跑该文件两次核对：29 / 29 全过，
  恢复运行如期在隔离准备处以 `failed` 结束——接线无误。
- **PostgreSQL 17.12 + SQLite**（一次性 tmpfs 容器，已删）：新守卫、`rfc311-perf-guards`（总览 8 条语句不变）、两份定时任务 ACL 用例、传输凭据、provider 适配器、w20、rfc602、
  rfc656 / rfc659 守卫，10 个文件 158 例全过。

## 8. 实现门记录（2026-12-06）

派生只读 subagent（只审功能，未看本会话结论）结论：**通过**，无阻断、无应修。逐条核对：10 个键的每条语句与 `git show HEAD:` 同语义（列、过滤、顺序、`removed` / `missing`、
`archivedMemories`、停用与 `lastError`、载荷改写、空列表不插入）；事务里的写都拿调用方的事务句柄，建在事务上的存储经工厂按自己的句柄读；两处声明的差异按六类操作者与组列表 /
详情路径核对；全部生产构造点拿到真实的 owner 工厂，无可选、无默认、无 `?.`。证据：tsgo 0 错、改动的 132 个 TS 文件 eslint 无告警；新守卫双引擎 16 / 16；`tests/architecture/`
150 个文件 1,505 例过；59 个相关行为文件双引擎 867 例过；其余 42 个改动的用例文件双引擎 472 例过（`RUN_GIT_NETWORK` 门控的那个文件另以 `RUN_GIT_NETWORK=1` 复跑 12 / 12）；
26 种突变新守卫抓到 25 种，余下一种（封存时跳过定时任务载荷改写）由既有的 `rfc359-w4-b6a-adapters.test.ts:240-252` 抓到。

小项（不需改）：N1 总览计数的无界 IN 列表，已并入 §0 第 2 条的声明差异；N2 事务内写拿哪个句柄只由文本锁判（SQLite 上事务即库），文本锁抓到了全部六种“改用根库”的突变，
足够；N3 见上。

## 9. CI 记录

- **exact SHA `45a816527`（run 47651674605）红两格，均为本 RFC 引起**：
  - shard 1/4：`rfc349-postgresql-numeric-projection` 的 `DECODED_BY_CALLER` 以“src 相对路径 + 第一个别名”登记聚合的解码说明，仓库组记忆计数挪进
    `memory/infrastructure/repositoryGroupMemoryFacts.ts` 后说明仍挂在 source-control 的旧文件下。新文件的解码与原语句相同（`{ count: 'int' }` + `Number()`），
    行为无误，是登记漏改：说明挪到新文件、旧文件的 `scope_id` 键删除。
  - shard 2/4：`rfc502-integration-development-use-cases-out-of-composition-boundary` 两例——端口文件新增的 `DevelopmentToolGrantees` 不在它钉住的精确名单里，
    store 的取用边也多了这个名字。名单与边各加上它，仍是精确比对。该分片的日志被 runner 截断、没有 `(fail)` 行：用 CI 的分片规划函数重建出 267 个文件的
    共享单元，按日志的种子 61152 在本机重跑复现（2 败），三个 CI runner 的截断同批修复（`docs/dev-gotchas.md` 记了找回办法）。
  - 漏因：本地选集按 import 选，选不到 `tests/` 根目录下扫全树、按路径或精确名单登记的守卫；设计门与实现门也只跑了 `tests/architecture/` 与相关文件。
    选集已加两类（提到改动文件 src 相对路径的用例、扫源码树的用例），`docs/dev-gotchas.md` RFC-572 条补了“挪语句 / 加名字”一项。
- **修复提交**的 exact SHA 与 run 见 STATE。
