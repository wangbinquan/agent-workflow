# RFC-658 技术设计：启动时的成员种子与活跃用户校验改经 owner

源码路径如无特别说明均相对 `packages/backend/src/`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；按设计门修订）

1. **逐条去向**：

   | 表                  | 文件（位置）                                                                                                    | 做什么                                                                  | 去向                                             |
   | ------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------ |
   | `users`             | `task-execution/infrastructure/rootTaskAdmission.ts`（`:136-140`，在 `withSerializableTaskExecution` 的事务里） | 请求的成员里哪些是活跃用户                                              | identity-access 的活跃用户读，传 `tx`            |
   | `users`             | `childExecutionLaunchOperations.ts`（`:292-296`，启动事务里）                                                   | 同上                                                                    | 同上，传 `tx`                                    |
   | `users`             | `fusionEngineTaskOperations.ts`（`:44-48`，事务之前）                                                           | 同上                                                                    | 同上，传 `dependencies.db`（与原来一样在事务前） |
   | `users`             | `taskRecoveryOperations.ts`（`:390-396`）                                                                       | 成员里有没有活跃用户（存在性探查）                                      | 同上的 `hasActiveUser`，传恢复自己的 `db`        |
   | `taskCollaborators` | `rootTaskAdmission.ts`（`:278`）                                                                                | 启动时种成员行                                                          | collaboration 的事务内参与者 `seed`              |
   | `taskCollaborators` | `childExecutionLaunchOperations.ts`（`:563`）                                                                   | 同上                                                                    | 同上                                             |
   | `taskCollaborators` | `fusionEngineTaskOperations.ts`（`:146`）                                                                       | 同上                                                                    | 同上                                             |
   | `taskCollaborators` | `workgroupTaskRoomTaskParticipant.ts`（`:233-246`）                                                             | 工作组任务房给运行中的任务加人类成员（`onConflictDoNothing`）——不是启动 | 同一参与者的 `addCollaborators`                  |
   | `taskCollaborators` | `taskRecoveryOperations.ts`（`:377-381`）                                                                       | 读任务的成员行                                                          | RFC-654 的 `TaskMembershipFactsPort.taskMembers` |

2. **形状**：
   - **task-execution 的端口**（`application/ports/taskMemberAdmission.ts`）：`TaskActiveUserReads { activeUserIds(ids); hasActiveUser(ids) }` 与工厂
     `TaskActiveUserReadsFactory = (db) => TaskActiveUserReads`——各处把自己手里的句柄交进去（`PersistenceTx = PersistenceDb`，不必另造事务内形状；同 RFC-568 的
     `WorkflowExecutionQueriesFactory`）；`TaskMembershipSeed { seed(rows); addCollaborators(rows) }` 与 `TaskMembershipSeedInTx = (tx) => TaskMembershipSeed`；
     两者成记录 `TaskMemberAdmissionPorts { activeUsers, seedMembers }`。准入策略（查谁、错误码、角色）留在 task-execution。
   - **“活跃”的定义**：`status = 'active'`，系统用户 `__system__` 算在内（它在种子里就是活跃的；daemon 凭证、数字员工宿主启动与以 daemon 凭证发起的融合都以它为
     owner）。所以不复用 `userDirectory.lookup`（它排除系统用户、读五列）与 RFC-504 的 `createWorkgroupTaskRoomActiveUsers`。恢复判定本来就排除系统 owner，不变。
   - **identity-access**：`infrastructure/activeUserReads.ts` 的 `createActiveUserReads(db)`，两条语句逐字搬（`hasActiveUser` 保持 `first(…limit(1))` 的存在性探查），
     空输入不发语句；`composition/activeUserReads.ts` 只给 bootstrap 再导出，不进 public。
   - **collaboration**：`infrastructure/taskMembershipSeedParticipant.ts` 的 `createTaskMembershipSeedParticipantInTx(tx)`——`seed` 是原来三个启动路径的普通插入，
     `addCollaborators` 是任务房的插入并跳过已有行（主键 (task_id, user_id, role)，成员被移除后再加回时旧行还在）；经 `composition.ts` 与 RFC-476 的删除参与者并排导出。
   - **装配**：两个生产根——daemon（`composeDaemonTaskExecutionModules`）与维护 worker——共用 `bootstrap/crossContextClosure.ts`（已在 `BOOTSTRAP_FILES`）：closure 加
     `memberAdmission: { activeUsers: createActiveUserReads, seedMembers: createTaskMembershipSeedParticipantInTx }`；daemon 模块把 `activeUsers` 交给持久化、
     `memberAdmission` 交给 provider runtime；维护 worker 把 `activeUsers` 交给它的持久化（它跑卡住任务检测）。没有 CLI 路径。
   - **task-execution 内部**（新依赖一律必填）：provider runtime 的 `memberAdmission` → 根任务启动端口 / 内核端口 → `createRootTaskAdmission({ db, memberAdmission })`；
     运行时参与者的 `memberAdmission` → 子任务启动；融合的 `memberAdmission`；任务房 `composeWorkgroupTaskRoomTaskParticipantFactory({ collaboration, seedMembers })`
     → 参与者的 `membership`；恢复：`TaskExecutionPersistenceDependencies.activeUsers` 必填，恢复收 `{ recovery, members, activeUsers }`，先
     `reads.members.taskMembers(taskId)` 再 `reads.activeUsers(db).hasActiveUser(memberIds)`。命名统一：整份记录叫 `memberAdmission`，只要种子参与者的地方叫
     `seedMembers`——不再用 `members` 指它们（`members` 留给 RFC-654 的成员事实）。
3. **账本**：JSON 账本删这 9 条（80 → 71）；rfc317 门的 `CONTENT_DEBT_SUCCESSORS` 里指向根任务准入的两条后继一并删除。

## 1. 改动

源码 20 个文件（16 个修改、4 个新增：上节所列各处与端口、两个 owner 实现、closure 与两个根）；用例 130 个左右：

- `TaskExecutionPersistenceDependencies.activeUsers` 必填：约 105 个用例文件在 `collaborationReads: o2Ports(x).collaborationReads,` 之后加一行（脚本化），外加
  `sqliteTaskExecutionContext.ts` 的入参类型；
- 构造启动、融合与任务房的用例与辅助文件交 `memberAdmission` / `seedMembers`（新辅助 `tests/helpers/memberAdmission.ts`）；
- 守卫与源码锁随改：rfc317 门删两条后继；`rfc359-w26-workgroup-empty-scan` 对任务房参与者整文件的哈希重定基线（附注释）；`rfc305-architecture-lock` 与
  `rfc347-identity-access-runtime` 的 identity-access 消费者名单加 `bootstrap/crossContextClosure.ts`；`rfc486-task-route-launch-application-boundary` 与
  `rfc370-workspace-upload-bindings` 的源码锁；RFC-654 守卫构造持久化处加 `activeUsers`；
- 账本 JSON、`architecture/guard-manifest.json`；新守卫。

## 2. 行为对拍

哪些用户算活跃（含系统用户）、各路径种下的成员行（owner 与角色、`addedBy`、`addedAt`）、语句次序与事务边界都不变；根任务与子任务的活跃判定仍在启动事务里读、融合仍在事务前读；
任务房仍跳过已有行；恢复判定的语句（存在性探查）不变。

## 3. 测试策略

新增 `tests/rfc658-launch-members-active-users-boundary.test.ts`（登记 guard-manifest）：

1. **扫描**：语料下限；9 个键既不是在用跨越也不在账本里；消费方文件不再引用两张表；后继表不再点名根任务准入；正对照（owner 文件只引用自己的表）；负对照（一次扫描里把
   9 处引用全部加回、并把 owner 读逐字搬进 task-execution，10 个键全部报出，搬来的键不在账本里——一次扫描约 0.3 s）。
2. **接线**：11 条条件类型断言（新依赖必填）；锚定的源码锁（closure、daemon 模块、worker、provider runtime 的四处交接、参与者 → 子任务启动、内核端口 → 准入、任务房工厂、
   持久化 → 恢复）；各消费方：根与子任务在 `tx` 上先校验再 `seed`（在意图插入之前），融合在事务前用 `dependencies.db` 校验、事务里 `seed`，任务房用 `addCollaborators`。
3. **双引擎**：`activeUserIds` / `hasActiveUser` 与内联的原语句逐项相等（值、SQL、语句数），覆盖两个活跃用户与 `__system__`，排除停用、待邀请与不存在的用户（用户从不硬删），
   事务内的更新对读可见，空输入不发语句；`seed` / `addCollaborators` 随调用方事务回滚、SQL 与原插入相同、重复行 `seed` 拒绝而 `addCollaborators` 跳过；卡住任务判定 8 种情形
   （观察者、owner 行、系统 owner、owner 为空）经 `createTaskExecutionPersistence` 与 closure 的端口；融合端到端（系统 owner 通过、待邀请 / 停用 / 不存在的用户在任何行写入前
   以原错误码与消息被拒、成员行随任务落库）。
4. **突变**：设计门 31 种中 30 种变红，唯一绿的去掉 `.limit(1)` 与原语句等价（`first()` 已经加 LIMIT 1）；实现门另找出三种绿（根 / 子任务校验后不抛错、恢复把 owner 行算进来），按其补丁补用例后都变红（§8）。既有用例单独漏掉的：任务房跳过已有行、根 / 子 / 融合跳过活跃校验、
   融合不种成员、把观察者算进来。

## 4. 偏离与余项

- **无偏离**。
- **余项**：S17 其余批次（RFC-654 design 附录 A）。

## 5. RFC-294 演进

- **本步承担**：S17 第五批，模块 JSON 账本 80 → 71。
- **留下**：见 §4。

## 6. 设计门记录

派生只读 subagent（只审功能）整批模拟（151 个文件）：无阻断，5 应修全部采纳——S1 根任务准入的读也在事务里（统一为按句柄的工厂）；S2 “活跃”含系统用户、不复用
`userDirectory.lookup`；S3 任务房不是启动、插入要跳过已有行（两条语句）；S4 恢复要有到 identity-access 的路（持久化依赖 `activeUsers` 必填，两个生产根都交）；
S5 六处既有用例或锁随改。小项：N1 用户从不硬删、用例改测停用 / 待邀请 / 不存在 / 系统用户；N2 命名统一（采纳：整份记录 `memberAdmission`、种子参与者 `seedMembers`、
任务房参数 `membership`，`members` 只留给成员事实）；N3 写明两个生产根、没有 CLI 路径、不新增装配文件；N4 负对照一次扫描。验证：门的集合恰好少这 9 条；架构报告 60 份
门清单只有 `composition-control-flow-task-execution` 一处行号平移（计数仍 9）；tsgo 0 错、改动的 149 个 TS 文件 eslint / prettier / oxlint 无告警；SQLite 641 个文件 5,555 例
（3 败：两份 identity-access 消费者名单——已修——与临时副本缺历史提交的 rfc321，真仓有该提交）；PostgreSQL 17.12 上守卫与 23 个启动 / 准入 / 融合 / 任务房 / 恢复文件
329 例全过。

## 7. 集中验证记录

- 以设计门的模拟补丁为底，加命名统一（`memberAdmission` / `seedMembers` / `membership`，design §0 第 2 条）。tsgo 0 错；改动的 149 个 `.ts` 文件 eslint `--max-warnings 0`
  无告警、prettier 已格式化，oxlint 三条既有告警（`...{ upstreamAgents }` 写法，不在改动行）。
- 架构报告（工作树对 HEAD）：各门集合不变，只有 `composition-control-flow-task-execution` 一处行号平移（计数仍 9）。
- 选出的 482 个用例文件（全部改动用例、`tests/architecture/` 整目录、引用改动源码或改动辅助文件的用例）在 SQLite 上 4,335 例：3 败、全由本次改名引起——
  名字变长后 prettier 把调用折成多行，守卫与 `rfc486-task-route-launch-application-boundary` 的单行文本锁不再匹配，`rfc359-w26-workgroup-empty-scan` 对任务房参与者
  整文件的哈希随参数改名而变。锁改为容许折行（锚定的记号不变），哈希重定基线并加注释；三个文件复验 32 例全过。其余 4,324 过、8 跳过。
- PostgreSQL 取实现门与 CI（设计门已在 17.12 上跑过守卫与 23 个文件 329 例）。

## 8. 实现门记录

另起的派生只读 subagent（只审功能）：无阻断。9 处逐行对 HEAD 读过（句柄、次序、错误码与消息、成员行、任务房跳过已有行、恢复的存在性探查、系统用户算活跃）；两个生产根都交真实的
owner 实现，命名无混用。PostgreSQL 17.12（两个引擎同进程、`--isolate --randomize`）：指定与相关的 35 个文件 690 例、daemon HTTP 与 worker 组合 18 个文件 275 例、补丁后 3 个文件
38 例全过。45 次突变：容许折行的锁仍然咬住；绿的除等价的 `.limit(1)` 外三种——

- **应修（采纳）**：S1 没有用例断言根任务与子任务启动遇到非活跃成员会拒绝（`invalid-collaborator` / “referenced user … is not active”；该缺口早于本 RFC，但本 RFC 声称两路的错误码
  与消息不变）：`rfc349-child-execution-launch-postgresql-adapter` 加“父任务 owner 非活跃时在任何子任务行之前拒绝”，`rfc349-task-route-launch-postgresql-adapter` 加
  “工作组启动的人类成员非活跃时在成员插入之前拒绝”，两个引擎都过；S2 守卫的卡住任务表分不出 owner 行算不算：加“系统 owner、待邀请的 owner 行” → false 与“停用的 owner、
  另一个用户的活跃 owner 行” → true 两例。补丁后三种突变全红。
- **小项（采纳）**：§1 源码文件数订正为 20；STATE 的范围与 `design/plan.md` 索引行里任务房“在启动事务里”与“事务内形状”的旧说法订正；§3 第 4 条突变计数补记；
  `taskRecoveryOperations.ts` 的未装配报错文案改为“collaboration and account reads”。
