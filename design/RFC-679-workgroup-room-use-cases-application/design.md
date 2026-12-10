# RFC-679 设计：工作组任务房的用例归位 application

落点：task-execution 的 `application/workgroup/`（用例）、`application/ports/workgroupTaskRoom.ts`（端口）、`domain/workgroup/`（规则）、`infrastructure/workgroupTaskRoom.ts`
（运行器与会话实现）。RFC-294 目标架构 S15（存量用例归位）第三批；了结 RFC-678 design §3 偏离 1（C10）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **形状：事务内房间会话**。端口文件新增 `WorkgroupTaskRoomSession`（事务内的房间语句）与运行器类型
   `WorkgroupTaskRoomTransactionRunner = <T>(body: (room: WorkgroupTaskRoomSession, participant: WorkgroupTaskRoomTaskParticipantInTx) => Promise<T>) => Promise<T>`
   （从 infrastructure 移来，第一参由事务句柄改为会话）。用例体就是 HEAD 的事务体，每条 drizzle 语句换成一次会话调用。
   - 不取 RFC-674 的“一个事务一个存储方法”：房间的事务里先读后判、外部端口夹在语句之间、分支决定执行哪些语句（逐操作见 §1.1），整段下沉等于编排仍在 infrastructure。
   - 不取 RFC-486 的请求对象（预算 id 与时钟、事务内检查对象按原序回调）：写什么取决于事务内读到的行，预先算不出；把读提到事务外则改变事务边界与 PostgreSQL 的整段重放
     （`infrastructure/ownedTaskExecution.ts:51-63`）。
   - 先例：`application/ports/nodeRunRuntimePersistence.ts:24-47`（`withSelection(id, body(session))`）、identity-access 的 `application/ports/userAccessTransaction.ts:35-40`、
     房间自己的事务内参与者端口；RFC-294 design §4.3（事务内参与者只在回调里出现）。
2. **会话方法逐字**：每个方法体是 HEAD 的一条语句（`tablesOf(transaction)` 与 drizzle 构造原样）；它收到的都是用例或 domain 已经决定好的值，自己不判定写什么。
   - 插入方法把调用点构造的行对象原样交给 `insertOne` / `insert`：缺键渲染为 `default`、显式 `null` 是绑定参数（drizzle `pg-core/dialect.js:376-390`），所以行对象仍由用例按
     HEAD 的字面量构造，会话不补键、不改键。加入游标是唯一由会话组行的写：它按 HEAD 的字面量 `{ taskId, memberId, lastConsumedMessageId, updatedAt }`
     由四个入参组成，语句与 HEAD 相同。
   - 读方法写成**非 async** 函数、直接返回 drizzle 的查询对象（`PromiseLike`）：drizzle 的查询在 `then` 时才执行（`query-promise.js:20-22`），HEAD 的 `room()` 里
     `Promise.all([消息, 指派, 参与者.listHostRuns, 参与者.loadClarifyProjection])` 因此是两个参与者读先开始；会话的读若是 async 函数会在调用时就入队，次序反过来。
     所以读方法返回行数组本身：`findAssignment` 返回至多一行（用例取 `[0]`），`listMessageIds` 返回按 id 升序的 id 行（用例取 `.at(-1)?.id`，即 HEAD 的“最新消息 id”）。
   - 唯一的例外是 `loadState`：它把状态行解析成状态值（`parseState`，持久化映射，留在 infrastructure、不导出），所以是 async；它只在 `loadVisibleTask` 里、
     参与者读完之后单独 await，不与别的读并发，次序不变。
   - 方法清单（17 个，设计门模拟定稿）：
     - 读：`loadState`（R:205）、`findAssignment`（C:182、C:869 同一语句）、`listAssignments`（C:691，无 ORDER BY）、`listAssignmentsOrdered`（Q:109）、`listMessages`（Q:104）、
       `listMessageIds`（C:586）、`listGateStatuses`（Q:28）、`listDispatchedCards`（Q:38）；
     - 写：`insertAssignment`（C:110）、`insertMessage`（五处）、`insertJoinCursor`（C:771，逐个、`ON CONFLICT DO NOTHING`）、`transitionAssignment`（R:278 的 CAS）、
       `cancelOpenAssignment`（C:885）、`requeueAwaitingHuman`（R:331）、`decideGate`（C:289 的闸门 CAS）、`writeDynamicWorkflowState`（C:416 / 447 / 480 同一语句）；
     - `resolveAddedAgents`（C:559，在会话里绑定 `agentVisibility(transaction)`）。

     （C = `infrastructure/workgroupTaskRoomCommands.ts`，Q = `…Queries.ts`，R = `infrastructure/workgroupTaskRoom.ts`，HEAD `0f5f7719` 行号。）

   - 重排队：HEAD 在语句里按 `mode === 'free_collab'` 判了两处（目标状态 `open` / `dispatched`，是否清空指派人）。两处合成 domain 的一条规则 `requeuedAssignment(mode)`
     （返回 `{ status, clearAssignee }`），会话收 `status` 与 `clearAssignee` 照写，SET 子句与 HEAD 相同（自由协作写 `assignee_member_id = null`，其余模式不写这一列）。
     设计门的模拟让会话收 `mode` 自己判断是否清空，与 AC-1“不决定写什么”相抵，按本条定稿（实现门的完整对拍覆盖）。

3. **依赖拆分**：`WorkgroupTaskRoomDependencies`（组合的入参，bootstrap 与用例辅助都用）字段集合不变、留在 infrastructure（它含 `db` 与带 infrastructure 事务类型的参与者工厂）：
   它扩展端口文件里的命令依赖子集 `WorkgroupTaskRoomCommandDependencies`（`continuation`、`activeUsers`、`dynamicWorkflow`、`systemUserId`、`broadcast`、`processFactChanges?`、
   `now?`、`id?`），只再加 `db`、`taskParticipantFactory`、`agentVisibility`，运行器取这三项。`composeWorkgroupTaskRoom` 的签名与函数体不变（无控制流），只改 import 路径。
   `WorkgroupTaskRoomContinuationDriver` 与房间事件类型（`RoomEvent` → `WorkgroupTaskRoomEvent`）移入端口文件。
4. **不变量（实现与守卫都按这个写）**：
   - 每个操作仍是一次 `withTransaction(async (room, participant) => …)` 内联回调（查询共两笔：`pendingCount` 与 `pending` 共用 `pendingRows`，另一笔是 `room`）；
     `continueIfStillParked` 仍是第二、第三笔事务；运行器仍是唯一转发者。RFC-653 门的作用域 ≥ 601、入口声明 ≥ 162、转发者 ≥ 67、未解析回调 ≤ 25 在 HEAD 恰好贴着限值，
     房间占 11 个作用域与 1 个转发者，少一层就红；但回调改成具名函数**不改变**这几个计数（扫描把它记成 `callback: 'named'` 的作用域，`tests/architecture/transactionEffects.ts:1040-1048`，
     设计门突变 M06 实测），具名回调只由新守卫 ④ 的内联规则拦住；
   - `now()` 与 `nextId()` 逐操作的次数与位置不变：confirmDynamicWorkflow 在分支前读时钟、confirmGate 在 `assertResumable` 之后读、deliverAssignment 先取消息 id
     再读时钟、updateConfig 在校验之间逐成员取 id、`identity()` 在 `occurredAt` 之后取 id；
   - 每个 `new XxxError(...)` 构造点原样留在用例里，不合并成助手（RFC-662 的错误码普查按构造点计数）；`loadVisibleTask` 的 404 随加载进 application；
     各操作的校验次序照旧（postMessage 先解析后终态、updateConfig 先终态后解析；`assertResumable` 与 `validateGenerated` 的先后；名单冲突在 `replaceConfig` 之后）；
   - `messageRound` 在 confirmGate 里仍在 `continueTask` 之后读、在 updateConfig 里仍在遣散 / 重排队之后读；重排队与待办查询在空列表时仍不发语句（判定在 application）；
   - 写库的 JSON（下一配置、动态工作流状态）的键序不变；帧、事实变更与驱动仍在事务外、按 HEAD 次序；
   - **谁钉住这些**（设计门实测）：RFC-678 的 HEAD 黄金（守卫 ⑧）只哈希房间表的语句（`tests/helpers/workgroupTaskRoomGoldens.ts:16`），`at` 戳只数房间语句（:1012），
     待办场景不留语句哈希（:1123），黄金世界里没有批分片的 park（:534-536）。会话读改成 async、投影的房间读先于参与者读、confirmGate 的轮次提前到 `continueTask` 之前、
     补跑先取 id 后读时钟、postMessage 先查终态后解析、空列表也发重排队、无任务也发待办读、updateConfig 多一次参与者轮次读、遣散不展开批分片——这九种突变在两个引擎上都过了 ⑧，
     只有完整语句流对拍看得出。所以这些不变量在 CI 里由新守卫 ④ 在源码上钉（逐操作的次序锚点含错误优先级与空列表判定、时钟 / id / 身份的个数与相邻、逐操作的参与者与外部端口调用数、
     投影 `Promise.all` 的原文与会话读不接 `.then`、提交后的步骤不进事务回调），纯规则另有单元测试（`tests/rfc679-workgroup-room-rules.test.ts`）。
5. **规则进 domain 的范围**：只移已经是独立纯函数的规则——五个 zod 模式、`parseConfig`、`isResumable`、`firstLine`、`mentions`、`mentionIds`，以及遣散重排队的纯前半：
   分片键 → 指派 id（`dismissedAssignmentIds`：指派分片取其 id、批分片展开成各指派、消息分片跳过，按首见次序去重）与去向（`requeuedAssignment`，见第 2 条）。
   空列表不发语句的判定留在用例里；用例里与语句、抛错交织的内联决策块留在 application（proposal §3）。状态行解析（`parseState`）属持久化映射，留在 infrastructure 的会话实现里。
6. **文件布局**：

   | 文件                                                                                       | 内容                                                                                                                                                      |
   | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `application/workgroup/taskRoomCommands.ts`（新）                                          | `createWorkgroupTaskRoomCommands(dependencies, withTransaction)`：七个命令与提交后的编排、补跑                                                            |
   | `application/workgroup/taskRoomQueries.ts`（新）                                           | `createWorkgroupTaskRoomQueries(withTransaction)`：三个查询（两笔事务）                                                                                   |
   | `application/workgroup/taskRoomLoad.ts`（新）                                              | `loadVisibleTask`、`messageRound`、`identity`、`document`、提交体解析（原 `workgroupTaskSubmission.ts`，注释随迁）                                        |
   | `domain/workgroup/roomRules.ts`（新）                                                      | §0 第 5 条的纯规则                                                                                                                                        |
   | `application/ports/workgroupTaskRoom.ts`                                                   | 加会话、运行器、继续驱动、房间事件、命令依赖子集与会话的行 / 写入类型（结构化类型：shared 的枚举与 domain 的闸门状态，不用 `PersistenceTables`）          |
   | `infrastructure/workgroupTaskRoom.ts`                                                      | 运行器（`withTaskExecutionSerializable` 原样一处）、会话实现、私有的 `parseState`；导出运行器、会话工厂、`WorkgroupTaskRoomDependencies` 与参与者工厂类型 |
   | `infrastructure/workgroupTaskRoomCommands.ts`、`…Queries.ts`、`workgroupTaskSubmission.ts` | 删除，不留转出                                                                                                                                            |
   | `composition/workgroupTaskRoom.ts`                                                         | 只改 import 路径                                                                                                                                          |

## 1. 用例与事务（HEAD 盘点，调研复核）

### 1.1 每个操作的事务

| 操作                   | 事务内（按次序）                                                                                                                                                                                                                                                                                                                                                                           | 提交后                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| postMessage            | 加载 → 解析（`workgroup-message-invalid`）→ 终态（`workgroup-task-terminal`）→ `now()` → `messageRound`（参与者 `listHostRuns`）→ 提及 → 每个被提及成员：取 id、插指派 → 取 id、插消息 → 可恢复则参与者 `continueTask`                                                                                                                                                                     | 事实变更 → 指派帧 ×n → 消息帧 → 驱动                                                                                       |
| deliverAssignment      | 加载 → 解析 → 读指派 → 404 → 指派人须是人 → 取消息 id → `now()` → CAS dispatched → delivered → 冲突 → 正文规则 → 插消息 → 可恢复则 `continueTask`                                                                                                                                                                                                                                          | 事实变更 → 指派帧 → 消息帧 → 驱动                                                                                          |
| confirmGate            | 加载 → 解析 → 闸门与状态（409）→ `assertResumable` → `now()` → 闸门 CAS（落空 409）→ `continueTask(closeHolder)`（为 null 409）→ 取 id → 插消息（`messageRound` 在 `continueTask` 之后）                                                                                                                                                                                                   | 事实变更 → `node.status` ×关闭的 holder → 消息帧 → 闸门帧 → 驱动                                                           |
| confirmDynamicWorkflow | 加载 → 解析 → 闸门（409）→ `now()`；批准：解析定义（409 `dw-generated-def-invalid`）→ `validateGenerated` → `assertResumable` → 写状态 → `continueTask`（为 null 409）；打回满 10 次：写状态 → `failTask`（为 null 409）；其余打回：`assertResumable` → 写状态 → `continueTask`（为 null 409）                                                                                             | 事实变更 → 驱动（无帧）                                                                                                    |
| saveDynamicWorkflow    | 只读：加载 → 解析 → 定义与模式                                                                                                                                                                                                                                                                                                                                                             | 事务外 `dynamicWorkflow.create`；无事实变更、无帧                                                                          |
| updateConfig           | 加载 → 终态（先于解析）→ 解析 → 代理可见性 → 移除规则 → 读最新消息 id → 新增循环（重名、系统用户、逐成员取 id、加入游标）→ 在岗用户 → 变更说明 → 空补丁 → 下一配置 → `now()` → 参与者 `replaceConfig` → 移除成员时：读指派、逐行按状态 × 模式 CAS 或中途抛错 → 插游标 → 最后一个人类离开且非动态工作流：参与者遣散反问、重排队 → 取 id → 插消息（`messageRound`）→ 可恢复则 `continueTask` | 事实变更 → 指派帧 ×n → 消息帧 → 驱动 → 遣散过人类时：立即补跑（第二笔事务），2.5 s 后再补一次（第三笔，`.catch`、`unref`） |
| cancelAssignment       | 加载 → 读指派 → 404 → `now()` → CAS（open / dispatched → canceled）→ 冲突 → 取 id → 插系统消息                                                                                                                                                                                                                                                                                             | 事实变更 → 指派帧 → 消息帧（不驱动）                                                                                       |
| pendingCount、pending  | 同一个 `pendingRows`（一笔事务）：参与者 `listVisibleActive` → 闸门状态（无任务不发）→ 已派的卡（无任务不发）→ 回调内逐任务投影                                                                                                                                                                                                                                                            | —                                                                                                                          |
| room                   | 加载 → `Promise.all([消息, 指派, listHostRuns, loadClarifyProjection])` → 回调内纯投影                                                                                                                                                                                                                                                                                                     | —                                                                                                                          |

### 1.2 层规则（结果要过的门）

- RFC-294 design §3 规则 2（application 不 import infrastructure / composition、不直接做 FS / 进程 / 网络 effect）、矩阵行（不碰具体表、不碰广播器实例）、规则 10 与 C10。
- 模块分层门（`tests/architecture/rfc294Gates.ts:640-711`）：`infrastructure-import` 对类型 import 也生效，application 不能点名 `TaskExecutionTransaction`；
  `rfc376-structural-guards` 的已知违规名单只有 `taskSplit.ts` 一项，application 侧多一个 `PersistenceTables[...]` 行类型就红；`application-direct-effect-files` 须为空。
- R2（application / domain / engine / public 不 import `drizzle-orm`、`hono`，账本为空）。
- RFC-653 事务效应门（§0 第 4 条的计数）；RFC-673 单例普查（新文件不加模块级状态；模块级 `createLogger` 不计）；RFC-662 错误码普查（构造点按码计数）。
- `rfc504` 对组合文件的约束：无控制流，`TAKES` 只有 `createWorkgroupTaskRoomActiveUsers` 的转出（组合文件不 import 端口文件）。

## 2. 测试策略

### 2.1 新守卫 `tests/rfc679-workgroup-room-use-cases-application-boundary.test.ts`

只扫生产文件：遍历 `packages/backend/tests` 就成了元守卫，须登记 `BACKEND_TEST_META_GUARD_FILES`（`scripts/ci/classify-ci-changes.ts:203`），否则
`architecture/rfc629-ci-optimization-invariants` 红（设计门初稿实撞）；测试侧对旧路径的引用由 RFC-624 迁移规则 `RFC-679` 管。判据在去掉注释的代码上，每条源码判据都在改写文本上带负对照：

1. **落位**：三个旧文件不存在、没有生产文件经任何写法（静态 / 动态 import、`import()` 类型）取它们；在 task-execution 内每个迁移的名字只在新文件里声明一次
   （同名的无关声明逐个点名；`identity`、`document` 这类通用名在别的模块里出现与本守卫无关，实现门建议收窄）；
   退役名（`RoomEvent`、`AssignmentStatus`、`inputBody`、`requeueDismissedAssignments`）在 task-execution 里不再声明；十个用例是两个 application 工厂的成员；组合文件的 import 清单；
   `infrastructure/workgroupTaskRoom.ts` 只导出运行器、会话工厂与两个类型，不 import 错误模块、不 `throw`、不构造错误。
2. **分层**：三个 application 文件的 import 不含任何模块的 infrastructure / inbound / composition、identity-access、`drizzle-orm`、`hono`、`bun:sqlite`、`sessionTables`、`singleInsert`、
   `persistenceDb`、schema；端口文件只留 HEAD 的两条边（identity-access 的鉴权类型、代理可见性绑定的中立事务句柄）；`domain/workgroup/roomRules.ts` 无 IO / 持久化 / 进程 import、
   无 `async` / `await`、不读时钟与进程全局。
3. **语句只在会话里**：application、domain 与端口文件里没有 `tablesOf(`、`insertOne(`、`.select(`、`.update(`、`.insert(`、`.delete(`、`.execute(`、`` sql` ``；会话恰有 17 个成员、
   各一条语句；读成员非 async、返回 `transaction.select(…)` 本身、不接 `.then` / `.catch` / `.finally` / `await`；用例里各会话成员的调用数等于 HEAD 的语句位置数
   （如 `room.insertMessage(` ×5、`room.transitionAssignment(` ×5、`room.writeDynamicWorkflowState(` ×3、`room.findAssignment(` ×2）。
4. **事务形状与 HEAD 的次序**：七个命令（含另存：先解析请求体、再判存量定义，400 先于 409，实现门补）与补跑各一个内联 `withTransaction(async (room, participant) =>`（命令文件共 8 处），查询文件 2 处、都内联；逐操作的 `now()` / `nextId()` /
   `identity(` 个数等于 HEAD；逐操作的参与者、外部端口与提交后调用数等于 HEAD；逐操作的次序锚点（读、校验与错误优先级、时钟与 id、写、`occurredAt` 紧接 `identity(`、空列表判定、
   提交后的事实变更 → 帧 → 驱动 → 补跑）；`room()` 的 `Promise.all` 原文；待办读的“无任务不发”；提交后的步骤（事实变更、帧、驱动、补跑、`setTimeout`、另存）不出现在任何
   `withTransaction` 回调里。次序锚点不写 `route-error-code-coverage` 基线上未覆盖的错误码（`workgroup-assignment-not-found`、`workgroup-save-as-invalid`）：测试里出现这两个码的字面量
   就算“已覆盖”，那份棘轮的“基线只减不增”会红（`route-error-code-coverage.test.ts:222`，设计门初稿实撞），404 改用其构造器 `throw new NotFoundError(` 作锚。
5. **不跨表**：只有会话文件引用四张房间表、且不跨越；用例、规则与端口文件一张都不引用。
6. **行为**：沿用 RFC-678 守卫 ⑧ 的 HEAD 黄金（不重录，两个引擎）；纯规则的单元测试 `tests/rfc679-workgroup-room-rules.test.ts`（批分片展开与首见次序、重排队去向、提及、标题、
   可恢复状态、打回须带评语）；用例交给会话与参与者的值 `tests/rfc679-workgroup-room-session-handover.test.ts`（不连库，假会话与假参与者后面跑真的命令工厂：
   遣散重排队交给会话的卡、去向与只为实际移动的卡发帧、无卡不发语句；闸门决定交给会话的评语；发言与遣散后补跑续跑时交给参与者的状态与操作者——黄金只哈希房间自己的语句，
   这些值它看不见，实现门实测）；设计门与实现门另做一次性的完整对拍（AC-3），不入库。

### 2.2 随改的锁（设计门复核后定稿）

- `rfc678` 守卫：① 的房间文件清单（`ROOM_FILES` = 会话与两个用例文件）；“放回 resource-catalog”的负对照改写为——三个房间文件放回 HEAD 路径后，跨越只来自会话（四张表各一条，
  记在 resource-catalog 的 `infrastructure/workgroupTaskRoom.ts`），HEAD 的九条键仍各指一张房间表与一个 resource-catalog 文件；② 的 `MOVED`（命令、查询与提交体编解码的新位置）；
  `ROOM_SYMBOLS` 加会话工厂、会话与运行器类型。
- `rfc345-workgroup-task-room-provider`：三个旧路径不复存在；第二例的 `readonly broadcast:`、`WorkgroupTaskRoomContinuationDriver`、`assertResumable`、`driveAfterCommit` 与
  `activeUsers` / `dynamicWorkflow` 两个依赖的锚点移到端口文件，适配器的锚点改为 `createWorkgroupTaskRoomSession(transaction` 与 `extends WorkgroupTaskRoomCommandDependencies`；四张表只在会话里点名。
- `rfc217-architecture-locks`：G5 的扫描清单加三个 application 文件与 `roomRules.ts`，快照为 {application 命令 1、domain 规则 1}（重排队的两处模式分支合成一条规则，3 → 2，会话 0）；
  T6 的 `update(workgroupAssignments)` 写者清单去掉命令文件。
- `rfc209-round-ledger`：消息插入改数 `room.insertMessage(` 的五处并检查各自 `round` 的来源，另锁会话的 `insertMessage` 只把行交给插入。
- `rfc164-workgroup-engine`、`rfc187-message-kickresume`：describe 级（模块作用域）读的路径改到新文件；不改则整个文件加载失败，`test-suite-policy`
  （“every source path a test reads at module scope still exists”，`test-suite-policy.test.ts:462`）也红。
- `rfc181-autonomous-hardening`、`rfc633-fact-change-write-sites`：命令文件路径。
- `architecture/rfc395-task-definition-boundary`：两例都改——`parseConfig` 与 `revision` 的读点改到 application 文件；第二例（两个工作组上下文共用解码器）改读 `roomRules.ts`
  的 `TaskWorkgroupRuntimeConfig` 类型 import。
- `route-error-code-coverage`：语料加两个用例文件**与 `taskRoomLoad.ts`**（缺它 `workgroup-assignment-not-found`、`workgroup-save-as-invalid` 成过期基线项，`:229` 红）；
  语料按 `git ls-files` 取，新文件提交后才算数。
- `rfc395-a2-task-definition` 与 `helpers/workgroupTaskRoom.ts` 的 import。
- RFC-624 迁移规则加 `RFC-679`（三个旧路径，扫五个根、含测试树），规则数 39 → 40。
- `architecture/guard-manifest.json`：新守卫一行，改动守卫的行数。

## 3. 偏离与余项

- 无偏离。会话读方法返回行数组、`loadState` 是 async、重排队的签名都按设计门模拟定稿（§0 第 2 条），不是偏离。
- 内联决策块留在 application 的用例里不违反 C10（C10 约束的是编排不得在 infrastructure）；把它们抽成 domain 是可选的后续整理，不立项。
- `WorkgroupTaskRoomDependencies` 留在 infrastructure：它是组合的入参，含 `db` 与带 infrastructure 事务类型的参与者工厂，application 只见子集。

## 4. RFC-294 演进

S15 第三批：工作组任务房的用例进 application，RFC-678 的偏离 1 了结；S15 余评审、提问、澄清（含 `clarify/autoDispatch.ts`，S17 账本一条）与任务路由操作
（`taskRouteOperations.ts`，S17 账本一条）。本 RFC 不动两份表归属账本（S17 余 6 条）。

## 5. 设计门（2026-12-09，通过；本 session 派生的只读 subagent，只审功能）

在 HEAD `ffd15712` 的临时导出上把整批改动做完（23 个文件），逐项量了门，在两个引擎上与 HEAD 对拍，跑了全量与 22 种突变。结论：事务内会话的形状成立，无阻断项；
应修四条与六个小项全部折入本文：

- **S1**（§0 第 4 条）：回调改成具名函数不改变 RFC-653 的计数（M06 实测 601 / 162 / 67 / 25 不动），原句改正，具名回调由守卫 ④ 的内联规则拦住。
- **S2**（§0 第 4 条、§2.1）：HEAD 黄金钉住的比原文说的少（只哈希房间语句、待办场景不留哈希、没有批分片 park），九种突变过了 ⑧；守卫加次序锚点、时钟 / id 的个数与相邻、
  逐操作调用数、投影原文、提交后不进事务，另加纯规则单元测试。
- **S3**（§2.2）：锁清单补 `test-suite-policy`、rfc395 边界的第二例、rfc217 G5 的扫描清单、rfc345 第二例的锚点、错误码语料加 `taskRoomLoad.ts` 且锚点避开基线上未覆盖的码、
  守卫只扫生产文件。
- **S4**（§0 第 2 条、AC-1）：`loadState` 是唯一 async 的读；`findAssignment` / `listMessageIds` 返回行、用例取 `[0]` / `.at(-1)?.id`；重排队的去向由 domain 决定、会话照写
  （模拟里会话收 `mode` 自己判断，本 session 改为收 `status` 与 `clearAssignee`）。
- **小项**：查询是两笔事务、不是三笔；`parseState` 不导出；AC-1 写明 infrastructure 留下的两个类型；RFC-624 迁移规则登记三个旧路径；§1.1 补闸门 CAS 与 `continueTask` /
  `failTask` 之后的 409；rfc678 ① 负对照的改写写进 §2.2。

模拟量得（HEAD → 候选）：

- **对拍**：在 RFC-678 黄金世界上加了自由协作改名单（不遣散；遣散含指派、批、消息分片）、主从模式遣散把卡退回 `dispatched`、带人类成员的动态工作流、生成定义不可读的动态工作流、
  `interrupted` 任务。十个操作共 139 次调用（错误路径 62 次）；每次记全部语句（含 `BEGIN`、隔离级别、`COMMIT` / `ROLLBACK`、task-execution 与代理可见性的语句）、
  240 个侧效事件（帧、事实变更、驱动、可恢复预检、协作端口调用与 105 次时钟 / id，各带此前的语句数）、回执或错误、各表行差。SQLite 与 PostgreSQL 17.12 上候选对 HEAD 都是
  0/139 差异；HEAD 自比也是 0/139，无需按集合比；只归一化 ULID、墙钟与造数时的随机 `envelopeNonce`。
- **门**：RFC-653 作用域 601、入口声明 162、转发者 67、未解析回调 25、发现 0，全部不变；单例普查 235 不变；rfc376 各计数不变（module-layer-violations 1、
  application-direct-effect-files 0）；RFC-662 普查 1,140 个码，房间相关 40 个码的逐类构造点数不变；`architecture:report --gates` 只差 SHA 与输出路径；rfc504、模块分层、R2 / rfc317 通过；
  tsgo、eslint、prettier、depcheck、lint:promises 干净。
- **全量**（SQLite）：只放生产改动时 15 例红、2 个文件加载失败，全是 §2.2 列的锁；候选 28,326 例中 2 例红——rfc321 发布账本（导出没有仓库历史，HEAD 的导出同样红）与守卫初稿
  遍历测试树触发的 rfc629（改为只扫生产文件后复跑绿）。两个引擎上房间相关 58 个文件 1,166 例，3 例在机器负载约 20 时撞 5 s 默认超时，放宽到 60 s 后候选与 HEAD 各 20/20 过。
- **突变**（22 种）：定稿守卫与规则单测拦下 18 种；其余 4 种（合并错误助手、去掉 `ON CONFLICT`、去掉 `LIMIT 1`、重排队保留指派人）分别由 RFC-662 普查与 ⑧ 黄金拦下，
  每种至少被一个 CI 里跑的用例抓住。

模拟补丁落到主树后，本 session 另改：会话的重排队收 `status` / `clearAssignee`（domain 的 `requeuedAssignment`）、去掉组合入参里重复声明的两个字段、两个测试常量改名
（`ROOM_FILES`、`SESSION_OTHERS`）、RFC-624 迁移规则；这些都在集中验证与实现门的对拍范围里。

## 6. 集中验证（2026-12-09）

全部实现与用例写完后集中跑（候选 = HEAD `0048e13a` + 工作树改动）：

- **静态**：tsgo 0 错；eslint `--max-warnings 0`（改动的 23 个 TS 文件）、prettier、depcheck（4,968 个模块，0 违规）、`lint:promises` 干净；
  `architecture:report --gates` 退出 0（rfc376 实测：module-layer-violations 1、application-direct-effect-files 0、越 DAG offered 边 1，与设计门在 HEAD 上量的相同）；
  guard-manifest 的行数按改动后的守卫同步。
- **后端全量**（SQLite；四块并行、两个重文件单跑，每块独立的 home 与临时目录）：3,337 个文件 28,335 例，28,190 过、144 跳过、1 红——`route-error-code-coverage`
  的“基线没有过期项”：它按 `git ls-files` 取语料，主树里新文件尚未跟踪，`workgroup-assignment-not-found`、`workgroup-save-as-invalid` 看起来像消失了（与 RFC-678 同一现象）。
  在“HEAD + 候选”提交后的副本里，按 `git ls-files` 取语料的 16 个文件 156 例全过。真实的 `~/.agent-workflow` 没有残留。
- **两个引擎**（临时 PostgreSQL 17.12，tmpfs）：房间相关 59 个文件（设计门的 58 个加规则单测，在提交后的副本里跑）1,177 例全过，其中 268 例是 PostgreSQL 半边。
- **完整对拍**（AC-3）与突变：由实现门在最终候选上重做（§7）。

## 7. 实现门（2026-12-09，通过；本 session 派生的只读 subagent，只审功能）

在最终候选（HEAD `0048e13a` + 工作树）上重做：

- **对拍**（AC-3）：在设计门的世界上再加只含消息分片的遣散、批分片里含已完成的卡与不存在的 id、用触发器逼出的四种名单 CAS 落空、参与者返回 null（`continueTask`、`failTask`）
  与 `replaceConfig` 为假、PostgreSQL 40001 串行化重放、立即补跑抛错与迟到补跑抛错被接住、全字段补丁与同一补丁加减成员。十个操作 179 次调用（错误路径 SQLite 82 次、
  PostgreSQL 73 次），每次记全部语句与绑定值（含 BEGIN / COMMIT / ROLLBACK 与 task-execution、代理可见性的语句）、带语句位置的侧效事件（帧、事实变更、驱动、可恢复预检、
  在岗用户、复核 / 另存、带参数的参与者调用、代理可见性的绑定与解析、时钟 / id）、回执或错误、各表行差。顺序执行、关掉 autovacuum 的各轮两个引擎都是 0 差异（最后一轮 0/179、
  0/179）；PostgreSQL 并发跑或开着 autovacuum 时有几条记录只差 `listAssignments`（无 ORDER BY，与 HEAD 相同）的行序与 `IN (…)` 里的值序，HEAD 自比同样出现。
  设计门之后的两处改动（重排队收 `status` / `clearAssignee`；组合入参改为继承）在对拍里与 HEAD 相同。
- **门**：RFC-653 601 / 162 / 67 / 25 / 0，房间 11 个作用域与 1 个转发者；单例普查 235，逐条相同；rfc376 各计数相同；RFC-662 1,140 个码、2,400 个构造点，逐码逐类相同；
  架构报表门只差 SHA；tsgo、eslint、prettier、depcheck、`lint:promises` 通过。
- **突变**（57 种）：49 种被 CI 里跑的用例抓住；逃过的 8 种里，4 种在本 RFC 改形后的接缝上——另存的校验次序（A07）、交给重排队的卡（A04）、只为实际移动的卡发帧（N07）、
  批准时的评语（A11）；另 4 种自 HEAD 起就没有用例钉住——发言续跑写死 `awaiting_human`（A09）、补跑写死状态（A05）、以系统用户续跑（A08）、缺状态行读成 `declared`（S05）。
- **处理**（全部采纳）：
  - 守卫 ④ 补另存的次序锚点与负对照（A07）；
  - 新增 `tests/rfc679-workgroup-room-session-handover.test.ts`：A04、N07、A11 及 M08、N05、M17、M18、N02～N04、N06、N08、N09 在它上面变红；本 session 把 A09、A08、A05
    钉进同一文件；
  - S05 不可达：工作组任务的运行配置存在状态行里（`infrastructure/taskRepositorySql.ts:105`），没有状态行时 `loadVisibleTask` 先 404，`loadState` 遇不到缺行，不钉；
  - 小项：重排队处的注释改正（主从模式是退回指派人）；守卫 ① 的同名检查收窄到 task-execution；§0 第 2 条补加入游标的例外；RFC-294 plan 的 S15 范围行收口时改写。
- **修后复验**（本 session，在“HEAD + 候选”提交后的副本里）：受影响的 18 个文件（新守卫、两个新用例文件、rfc678、rfc345、rfc217、rfc164-workgroup-engine、rfc187、rfc181、rfc633、
  rfc624、`test-suite-policy`、`route-error-code-coverage`、rfc317 三个守卫元检查、rfc629 两个）306 例全过；七种突变（A04、N07、A11、A09、A08、A05 对新用例，A07 对守卫）
  逐一变红、还原后干净。
