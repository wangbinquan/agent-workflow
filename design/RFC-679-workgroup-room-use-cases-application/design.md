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
2. **会话方法逐字**：每个方法体是 HEAD 的一条语句（`tablesOf(transaction)` 与 drizzle 构造原样）。
   - 插入方法把调用点构造的行对象原样交给 `insertOne` / `insert`：缺键渲染为 `default`、显式 `null` 是绑定参数（drizzle `pg-core/dialect.js:376-390`），所以行对象仍由用例按
     HEAD 的字面量构造，会话不补键、不改键。
   - 读方法写成**非 async** 函数、直接返回 drizzle 的查询对象（`PromiseLike`）：drizzle 的查询在 `then` 时才执行（`query-promise.js:20-22`），HEAD 的 `room()` 里
     `Promise.all([消息, 指派, 参与者.listHostRuns, 参与者.loadClarifyProjection])` 因此是两个参与者读先开始；会话的读若是 async 函数会在调用时就入队，次序反过来。
   - 方法清单（约 17 个，以设计门的模拟为准）：`loadState`（R:205）、`findAssignment`（C:182、C:869 同一语句）、`insertAssignment`（C:110）、`insertMessage`（五处）、
     `transitionAssignment`（R:278 的 CAS）、`decideGate`（C:289 的闸门 CAS）、`writeDynamicWorkflowState`（C:416 / 447 / 480 同一语句）、`latestMessageId`（C:586）、
     `listAssignments`（C:691，无 ORDER BY）、`insertJoinCursor`（C:771，逐个、`ON CONFLICT DO NOTHING`）、`requeueAwaitingHuman`（R:331）、`cancelOpenAssignment`（C:885）、
     `resolveAddedAgents`（C:559，在会话里绑定 `agentVisibility(transaction)`）、`listGateStatuses`（Q:28）、`listDispatchedCards`（Q:38）、`listMessages`（Q:104）、
     `listAssignmentsOrdered`（Q:109）。（C = `infrastructure/workgroupTaskRoomCommands.ts`，Q = `…Queries.ts`，R = `infrastructure/workgroupTaskRoom.ts`，HEAD `0f5f7719` 行号。）
3. **依赖拆分**：`WorkgroupTaskRoomDependencies`（组合的入参，bootstrap 与用例辅助都用）字段不变、留在 infrastructure（它含 `db` 与带 infrastructure 事务类型的参与者工厂）。
   application 的命令工厂只取用例用到的子集（`continuation`、`activeUsers`、`dynamicWorkflow`、`systemUserId`、`broadcast`、`processFactChanges`、`now`、`id`），子集类型在端口文件；
   运行器取 `db`、`taskParticipantFactory`、`agentVisibility`。`composeWorkgroupTaskRoom` 的签名与函数体不变（无控制流），只改 import 路径。
   `WorkgroupTaskRoomContinuationDriver` 与房间事件类型（`RoomEvent` → `WorkgroupTaskRoomEvent`）移入端口文件。
4. **不变量（实现与守卫都按这个写）**：
   - 每个操作仍是一次 `withTransaction(async (room, participant) => …)` 内联回调；`continueIfStillParked` 仍是第二、第三笔事务；运行器仍是唯一转发者
     （RFC-653 门的作用域 ≥ 601、入口声明 ≥ 162、转发者 ≥ 67 在 HEAD 恰好贴着下限，房间占 11 个作用域与 1 个转发者，任何一个变成具名回调或少一层都红）；
   - `now()` 与 `nextId()` 逐操作的次数与位置不变（黄金的时钟是 `T + ++tick`，次数与位置都被钉住）：confirmDynamicWorkflow 在分支前读时钟、confirmGate 在
     `assertResumable` 之后读、deliverAssignment 先取消息 id 再读时钟、updateConfig 在校验之间逐成员取 id、`identity()` 在 `occurredAt` 之后取 id；
   - 每个 `new XxxError(...)` 构造点原样留在用例里，不合并成助手（RFC-662 的错误码普查按构造点计数）；`loadVisibleTask` 的 404 随加载进 application；
     各操作的校验次序照旧（postMessage 先解析后终态、updateConfig 先终态后解析；`assertResumable` 与 `validateGenerated` 的先后；名单冲突在 `replaceConfig` 之后）；
   - `messageRound` 在 confirmGate 里仍在 `continueTask` 之后读、在 updateConfig 里仍在遣散 / 重排队之后读；重排队与待办查询在空列表时仍不发语句；
   - 写库的 JSON（下一配置、动态工作流状态）的键序不变；帧、事实变更与驱动仍在事务外、按 HEAD 次序。
5. **规则进 domain 的范围**：只移已经是独立纯函数的规则——五个 zod 模式、`parseConfig`、`isResumable`、`firstLine`、`mentions`、`mentionIds`、遣散重排队的
   分片键 → 指派 id 推导（`requeueDismissedAssignments` 的纯前半，状态取值随之）。用例里与语句、抛错交织的内联决策块留在 application（proposal §3）。
   状态行解析（`parseState`，行 → 状态值）属持久化映射，留在 infrastructure 的会话实现里。
6. **文件布局**：

   | 文件                                                                                       | 内容                                                                                                                             |
   | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
   | `application/workgroup/taskRoomCommands.ts`（新）                                          | `createWorkgroupTaskRoomCommands(dependencies, withTransaction)`：七个命令与提交后的编排、补跑                                   |
   | `application/workgroup/taskRoomQueries.ts`（新）                                           | `createWorkgroupTaskRoomQueries(withTransaction)`：三个查询                                                                      |
   | `application/workgroup/taskRoomLoad.ts`（新）                                              | `loadVisibleTask`、`messageRound`、`identity`、`document`、提交体解析（原 `workgroupTaskSubmission.ts`，注释随迁）               |
   | `domain/workgroup/roomRules.ts`（新）                                                      | §0 第 5 条的纯规则                                                                                                               |
   | `application/ports/workgroupTaskRoom.ts`                                                   | 加会话、运行器、继续驱动、房间事件、命令依赖子集与会话的行 / 写入类型（状态类型取 shared 或 domain，不用 `PersistenceTables`）   |
   | `infrastructure/workgroupTaskRoom.ts`                                                      | 只剩运行器（`withTaskExecutionSerializable` 原样一处）、会话实现、`parseState`、`WorkgroupTaskRoomDependencies` 与参与者工厂类型 |
   | `infrastructure/workgroupTaskRoomCommands.ts`、`…Queries.ts`、`workgroupTaskSubmission.ts` | 删除，不留转出                                                                                                                   |
   | `composition/workgroupTaskRoom.ts`                                                         | 只改 import 路径                                                                                                                 |

## 1. 用例与事务（HEAD 盘点，调研复核）

### 1.1 每个操作的事务

| 操作                   | 事务内（按次序）                                                                                                                                                                                                                                                                                                                                                                           | 提交后                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| postMessage            | 加载 → 解析（`workgroup-message-invalid`）→ 终态（`workgroup-task-terminal`）→ `now()` → `messageRound`（参与者 `listHostRuns`）→ 提及 → 每个被提及成员：取 id、插指派 → 取 id、插消息 → 可恢复则参与者 `continueTask`                                                                                                                                                                     | 事实变更 → 指派帧 ×n → 消息帧 → 驱动                                                                                       |
| deliverAssignment      | 加载 → 解析 → 读指派 → 404 → 指派人须是人 → 取消息 id → `now()` → CAS dispatched → delivered → 冲突 → 正文规则 → 插消息 → 可恢复则 `continueTask`                                                                                                                                                                                                                                          | 事实变更 → 指派帧 → 消息帧 → 驱动                                                                                          |
| confirmGate            | 加载 → 解析 → 闸门与状态 → `assertResumable` → `now()` → 闸门 CAS → `continueTask(closeHolder)` → 取 id → 插消息（`messageRound` 在 `continueTask` 之后）                                                                                                                                                                                                                                  | 事实变更 → `node.status` ×关闭的 holder → 消息帧 → 闸门帧 → 驱动                                                           |
| confirmDynamicWorkflow | 加载 → 解析 → 闸门 → `now()`；批准：解析定义 → `validateGenerated` → `assertResumable` → 写状态 → `continueTask`；打回满 10 次：写状态 → `failTask`；其余打回：`assertResumable` → 写状态 → `continueTask`                                                                                                                                                                                 | 事实变更 → 驱动（无帧）                                                                                                    |
| saveDynamicWorkflow    | 只读：加载 → 解析 → 定义与模式                                                                                                                                                                                                                                                                                                                                                             | 事务外 `dynamicWorkflow.create`；无事实变更、无帧                                                                          |
| updateConfig           | 加载 → 终态（先于解析）→ 解析 → 代理可见性 → 移除规则 → 读最新消息 id → 新增循环（重名、系统用户、逐成员取 id、加入游标）→ 在岗用户 → 变更说明 → 空补丁 → 下一配置 → `now()` → 参与者 `replaceConfig` → 移除成员时：读指派、逐行按状态 × 模式 CAS 或中途抛错 → 插游标 → 最后一个人类离开且非动态工作流：参与者遣散反问、重排队 → 取 id → 插消息（`messageRound`）→ 可恢复则 `continueTask` | 事实变更 → 指派帧 ×n → 消息帧 → 驱动 → 遣散过人类时：立即补跑（第二笔事务），2.5 s 后再补一次（第三笔，`.catch`、`unref`） |
| cancelAssignment       | 加载 → 读指派 → 404 → `now()` → CAS（open / dispatched → canceled）→ 冲突 → 取 id → 插系统消息                                                                                                                                                                                                                                                                                             | 事实变更 → 指派帧 → 消息帧（不驱动）                                                                                       |
| pendingCount、pending  | 参与者 `listVisibleActive` → 闸门状态（无任务不发）→ 已派的卡（无任务不发）→ 回调内逐任务投影                                                                                                                                                                                                                                                                                              | —                                                                                                                          |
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

源码判据都在改写文本上带负对照：

1. **落位**：三个旧文件不存在、原位置无转出；十个用例入口在 `application/workgroup/taskRoomCommands.ts` / `taskRoomQueries.ts`；`infrastructure/workgroupTaskRoom.ts`
   只导出运行器、会话工厂、`parseState` 所需与依赖类型，不 import `@/platform/errors/domainErrors`（不抛业务错误）。
2. **分层**：新 application 文件的 import 不含 infrastructure / composition / inbound、`drizzle-orm`、`hono`、`sessionTables`、schema、`PersistenceTables`、`singleInsert`；
   `domain/workgroup/roomRules.ts` 不含 `@/platform`、`async`、`Date.now`、`await`。
3. **语句只在会话里**：application 文件里没有 `tablesOf(`、`insertOne(`、`.select(`、`.update(`、`.insert(`；会话实现里每个方法恰一条语句；用例里各会话调用的个数等于
   HEAD 的语句位置数（如 `room.insertMessage(` ×5、`room.transitionAssignment(` ×5、`room.writeDynamicWorkflowState(` ×3）。
4. **事务形状与计数**：七个命令与三个查询各一个内联 `withTransaction(async (room, participant) =>`，`continueIfStillParked` 一个；逐操作的 `now()` / `nextId()` 次数等于 HEAD；
   `room()` 的 `Promise.all` 次序与会话读方法非 async 的写法。
5. **行为**：沿用 RFC-678 守卫 ⑧ 的 HEAD 黄金（不重录，两个引擎）；本守卫不重复录制。设计门与实现门另做一次性的完整对拍（AC-3），不入库。

### 2.2 随改的锁（调研盘点，设计门复核）

`rfc678` 守卫（① ② 的文件清单与“放回 resource-catalog 重开九条”的负对照、`ROOM_SYMBOLS`）、`rfc345-workgroup-task-room-provider`（R / C / Q 的文本锚点）、
`rfc217-architecture-locks`（`mode === '` 逐文件计数、`update(workgroupAssignments)` 写者清单）、`rfc209-round-ledger`（消息插入 ×5 与 `round` 来源）、
`rfc164-workgroup-engine`（迟到补跑块；describe 级读 C，路径不改会整文件加载失败）、`rfc187-message-kickresume`（同上，读 R 与 C）、`rfc181-autonomous-hardening`、
`rfc633-fact-change-write-sites`（六个命令 `withTransaction(` 先于 `factsChanged(`）、`architecture/rfc395-task-definition-boundary`（`parseConfig` 与两个错误码锚点）、
`route-error-code-coverage`（按 `git ls-files` 取语料，新文件提交后才算数）、`rfc395-a2-task-definition` 与 `helpers/workgroupTaskRoom.ts` 的 import、
`architecture/guard-manifest.json`（新守卫一行，`rfc678` 等改动守卫的行数）。

## 3. 偏离与余项

- 无偏离。内联决策块留在 application 的用例里不违反 C10（C10 约束的是编排不得在 infrastructure）；把它们抽成 domain 是可选的后续整理，不立项。
- `WorkgroupTaskRoomDependencies` 留在 infrastructure：它是组合的入参，含 `db` 与带 infrastructure 事务类型的参与者工厂，application 只见子集。

## 4. RFC-294 演进

S15 第三批：工作组任务房的用例进 application，RFC-678 的偏离 1 了结；S15 余评审、提问、澄清（含 `clarify/autoDispatch.ts`，S17 账本一条）与任务路由操作
（`taskRouteOperations.ts`，S17 账本一条）。本 RFC 不动两份表归属账本（S17 余 6 条）。

## 5. 设计门（待做）
