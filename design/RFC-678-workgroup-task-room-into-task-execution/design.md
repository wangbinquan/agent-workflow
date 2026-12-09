# RFC-678 技术设计：S17 第 12 批之二（G：工作组任务房并入 task-execution）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `d661055b`（模拟后的行号标“模拟”）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **一次迁完，不拆核心与传输**（设计门实测支持）：生产源码 28 个文件 +436 / −342（10 个文件是改名，函数体逐字；新增 3 个：端口 162 行、活跃用户适配 18 行、
   代理可见性 95 行），测试 / 账本 / 夹具 / guard-manifest 45 个文件（+5,656 / −495，其中黄金夹具 3,152 行、黄金助手 1,134 行、新守卫 1,085 行）。两个引擎上 83 次调用与 HEAD
   黄金逐项相同，路由元数据与 MCP 线上输出相同；拆两步只会多一个“resource-catalog 留房间合同副本或扩 public”的中间态。
2. **落位（task-execution）**：
   - `infrastructure/`：`workgroupTaskRoom.ts`（去掉 `visibleAgentRows` 与两个 resource-catalog 域规则 import，加 `agentVisibility` 依赖）、`workgroupTaskRoomCommands.ts`
     （`updateConfig` 里原来的 `visibleAgentRows(...)` + `assertNoMissingResourceRefs(...)` 两步改为 `dependencies.agentVisibility(transaction).resolveAddedAgents(authority,
addedAgentIds)` 一步，位置不变）、`workgroupTaskRoomQueries.ts`、`workgroupTaskSubmission.ts` 逐字迁入；事务原语 `runResourceCatalogTransaction` → `withTaskExecutionSerializable`
     （同为 `databaseSessionFor(db).serializable`；两个引擎上事务框架语句逐字相同，实测）。
   - `application/workgroup/`：`taskRoom.ts`（驱动，原 `application/workgroups/workgroupTaskRoom.ts`，逐字）、`taskRoomContracts.ts`（合同，逐字，鉴权类型改取本模块
     `application/ports/workgroupTaskRoom.ts`）、`taskRoomActiveUsers.ts`（活跃用户适配，原 `taskRoomCollaborators.ts` 的 `createWorkgroupTaskRoomActiveUsers`，逐字）。
   - `domain/workgroup/roomProjection.ts`：房间投影（原 `application/workgroups/workgroupRoomProjection.ts`，逐字；只取 `@agent-workflow/shared`，满足 domain 规则）。
   - `application/ports/workgroupTaskRoom.ts`（新）：从 `public/commands` 撤回的六个类型（`WorkgroupTaskRoomTaskSnapshot`、`…HostRunSnapshot`、`…EventIdentity`、`…HolderClose`、
     `…AutonomyDismissalResult`、`…TaskParticipantInTx`）与房间的四个协作端口（`WorkgroupTaskRoomActiveUserDirectory`、`WorkgroupTaskRoomDynamicWorkflowOperations`、
     `WorkgroupTaskRoomAgentVisibility` 与事务内工厂类型 `WorkgroupTaskRoomAgentVisibilityInTx = (tx: PersistenceTx) => …`）。房间的依赖类型、继续驱动端口与事件类型
     仍在 `infrastructure/workgroupTaskRoom.ts`（逐字，可后续收进端口文件）。
   - 鉴权类型 `WorkgroupOperationContext = DirectAuthenticatedAuthority` 声明在房间的端口文件 `application/ports/workgroupTaskRoom.ts`（取 identity-access 的 public
     鉴权类型，每个 context 都可持有的鉴权类型边）：房间的五个文件经它取（名字随房间迁来，代码逐字）。**不放 `application/ports/actor.ts`**——RFC-642 把每个 context 的
     `ports/actor.ts` 钉成只有 `Actor` 一个别名的固定形状（设计门的模拟放在那里，本机后端全量红在 `rfc642-legacy-actor-retirement-boundary` 的 ②）；rfc305 的 identity-access
     审核名单因此加一行（该端口文件，同 RFC-561 把类型与其鉴权导入挪进模块端口的先例）。
   - `composition/workgroupTaskRoom.ts`：`composeWorkgroupTaskRoom` 迁入并转出 `createWorkgroupTaskRoomActiveUsers`；`composition.ts` 转出 `mountWorkgroupTaskRoutes`；
     `composition/mcp.ts` 转出 `WORKGROUP_ROOM_MCP_TOOLS`（原名 `RESOURCE_CATALOG_MCP_TOOLS`，随 owner 改名）与 `WORKGROUP_TASK_OPERATION_REFS`（9 个
     `composition/mcp.ts` 的个数不变，rfc672 的转出规则满足）。
   - `inbound/http/workgroupTaskRoutes.ts` 迁入；8 个操作引用并入本模块 `inbound/http/operationRefs.ts`（id 不变）；`inbound/mcp/workgroupRoomTools.ts` 迁入（逐字）。
   - 既有的 `infrastructure/workgroupTaskRoomTaskParticipant.ts` 与 `composition/workgroupTaskRoomTask.ts` 函数体不动，只把房间参与者类型的 import 从
     `../public/commands` 改到 `../application/ports/workgroupTaskRoom`（反问半边仍取 public）；`rfc359-w26` 的整文件哈希因此重录（只差 import 与头注释）。
   - `public/commands` 撤回上述六个类型，保留 collaboration 实现的 `WorkgroupTaskRoomClarifyParticipantInTx`、`WorkgroupTaskRoomClarifyProjection`、
     `WorkgroupTaskRoomOpenSelfClarifyPark`；未消费 public 符号保持 0（`architecture:report --gates` 与基线逐行相同）。
3. **resource-catalog 留下的**：新文件 `infrastructure/workgroupRoomAgentVisibility.ts`：`visibleAgentRows` 原样迁入（私有），工厂 `createWorkgroupRoomAgentVisibility(transaction)`
   返回 `{ resolveAddedAgents(authority, ids) }`——先 `visibleAgentRows`（看不到的报 `acl-missing-refs`），再对不存在的调 `assertNoMissingResourceRefs`（同码），
   与 HEAD 两步同序；结构类型（本模块 `WorkgroupRoomAgentVisibility`），不 import task-execution。动态工作流实现留在 `application/workgroups/taskRoomCollaborators.ts`
   （只剩它；rfc231 的内容锚点不变），其返回类型仍是本模块 `application/workgroups/ports.ts` 的同形接口（与 task-execution 端口同名同形，rfc504 记为同名类型）。
   `composition.ts` 转出这两个工厂，撤回 `mountWorkgroupTaskRoutes`；`composition/mcp.ts` 只剩资源 kind 与 `WORKFLOW_OPERATION_REFS`；`inbound/http/operationRefs.ts`
   删掉房间的 8 个引用。
4. **装配**：`bootstrap/daemonHttpComposition.ts` 照旧一处 `composeWorkgroupTaskRoom({…})`（模拟 :406），多交 `agentVisibility: createWorkgroupRoomAgentVisibility`；
   两个 resource-catalog 工厂从其 `composition` 取，`composeWorkgroupTaskRoom` / `createWorkgroupTaskRoomActiveUsers` 从 task-execution 的 `composition/workgroupTaskRoom` 取。
   端口的类型检查在调用处完成（`composeWorkgroupTaskRoom` 的参数类型即 task-execution 的端口；bootstrap 不深引 `application/ports`），新守卫另以 `satisfies`
   在编译期锁三处绑定。路由依赖 `workgroupTasks` 从 `ProviderResourceCatalogRouteComposition` 移到 `ProviderTaskExecutionRouteComposition`（bootstrap 的
   `taskExecutionRoutes`），`server.ts` 在原槽位（`routes.workgroupTasks(app)`，挂载次序不变）以 `input.taskExecution.workgroupTasks` 挂载、导入改自 task-execution composition。
   `bootstrap/mcpToolContributions.ts` 从 task-execution 的 `composition/mcp` 取 `rooms` 与 `pendingWorkgroups` 引用，装配次序不变。测试辅助
   `tests/helpers/workgroupTaskRoom.ts` 照 bootstrap 交真实的可见性工厂。
5. **账本与锁**（清单按 tsgo 与运行结果列全，见 §1）：模块 JSON 删 G 的 9 条、`INITIAL_DEBT` 删 9 个哈希；`OPEN_SUCCESSORS` 删“RFC-294 S17 第 12 批”、该批探针翻成
   `['probe']`、“unused”探针改用 W4-E8；required SPI 绑定在 `tests/architecture/rfc294Gates.ts` 与 `rfc294-review-offered-edge-dag.test.ts` 里连同整套豁免机制删除
   （类型、名单、键函数、判定函数），两处正向夹具改为“现在报成 DAG 外的边”，`rfc376` 的对应断言翻转；`rfc624` 迁移引用登记 RFC-678 规则（10 个旧路径，38 → 39 条）。
6. **守卫**：新增 `tests/rfc678-workgroup-task-room-into-task-execution-boundary.test.ts` 与 `tests/helpers/workgroupTaskRoomGoldens.ts`、
   `tests/fixtures/rfc678-workgroup-task-room-goldens.json`（HEAD 黄金），登记 `architecture/guard-manifest.json`（`mechanism: ast`、`corpusScanner: true`、
   `minCorpusFiles: 301`、`assertsAbsence: true`、`negativeFixture: true`、`lines` 取实际行数）。内容见 §2。

## 1. 改动

| 文件                                                                                                                                                                                                                                                                              | 改动                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `src/modules/task-execution/infrastructure/workgroupTaskRoom.ts`（← resource-catalog）                                                                                                                                                                                            | 逐字迁入；import 改指本模块；删 `visibleAgentRows`；加 `agentVisibility` 依赖；事务原语换 `withTaskExecutionSerializable`              |
| `…/infrastructure/workgroupTaskRoomCommands.ts`（←）                                                                                                                                                                                                                              | 逐字；`updateConfig` 的两步校验改调 `agentVisibility(transaction).resolveAddedAgents`                                                  |
| `…/infrastructure/workgroupTaskRoomQueries.ts`、`workgroupTaskSubmission.ts`（←）                                                                                                                                                                                                 | 逐字；import 改指                                                                                                                      |
| `…/application/workgroup/taskRoom.ts`、`taskRoomContracts.ts`（←）                                                                                                                                                                                                                | 逐字；合同的鉴权类型取 `../ports/workgroupTaskRoom`                                                                                    |
| `…/application/workgroup/taskRoomActiveUsers.ts`（新）                                                                                                                                                                                                                            | `createWorkgroupTaskRoomActiveUsers`（逐字）                                                                                           |
| `…/application/ports/workgroupTaskRoom.ts`（新）                                                                                                                                                                                                                                  | 六个撤回的类型与四个协作端口                                                                                                           |
| `…/application/ports/actor.ts`                                                                                                                                                                                                                                                    | 不改（RFC-642 形状）；`WorkgroupOperationContext` 在 `ports/workgroupTaskRoom.ts`                                                      |
| `…/domain/workgroup/roomProjection.ts`（←）                                                                                                                                                                                                                                       | 逐字                                                                                                                                   |
| `…/composition/workgroupTaskRoom.ts`（←）、`composition.ts`、`composition/mcp.ts`                                                                                                                                                                                                 | 装配迁入；转出挂载函数、MCP 工具、操作引用                                                                                             |
| `…/composition/workgroupTaskRoomTask.ts`、`infrastructure/workgroupTaskRoomTaskParticipant.ts`                                                                                                                                                                                    | 只改类型 import 与头注释                                                                                                               |
| `…/inbound/http/workgroupTaskRoutes.ts`（←）、`inbound/http/operationRefs.ts`                                                                                                                                                                                                     | 路由迁入；8 个引用并入（id 不变）                                                                                                      |
| `…/inbound/mcp/workgroupRoomTools.ts`（←）                                                                                                                                                                                                                                        | 逐字；常量改名 `WORKGROUP_ROOM_MCP_TOOLS`                                                                                              |
| `…/public/commands.ts`                                                                                                                                                                                                                                                            | 撤回六个类型；反问半边与注释随改                                                                                                       |
| `src/modules/resource-catalog/infrastructure/workgroupRoomAgentVisibility.ts`（新）                                                                                                                                                                                               | 代理可见性校验（`visibleAgentRows` 逐字 + 缺失校验）                                                                                   |
| `…/application/workgroups/taskRoomCollaborators.ts`、`ports.ts`                                                                                                                                                                                                                   | 只留动态工作流实现与其形状                                                                                                             |
| `…/composition.ts`、`composition/mcp.ts`、`inbound/http/operationRefs.ts`                                                                                                                                                                                                         | 交出两个工厂；撤回房间的挂载、工具与引用                                                                                               |
| `src/bootstrap/daemonHttpComposition.ts`、`mcpToolContributions.ts`、`src/server.ts`                                                                                                                                                                                              | 见 §0 第 4 条                                                                                                                          |
| `tests/fixtures/rfc395-module-table-ownership-debt.json`、`tests/architecture/rfc317-table-ownership.test.ts`                                                                                                                                                                     | 删 G 的 9 条与哈希；关第 12 批                                                                                                         |
| `tests/architecture/rfc294Gates.ts`、`rfc294-review-offered-edge-dag.test.ts`、`rfc376-structural-guards.test.ts`                                                                                                                                                                 | SPI 绑定与豁免机制退役；夹具翻转                                                                                                       |
| `tests/helpers/rfc624MigrationReferenceRules.ts`、`tests/architecture/rfc624-migration-reference-guard.test.ts`                                                                                                                                                                   | `RFC580_MOVED` 的房间行改指 task-execution；登记 `RFC678_RULE`                                                                         |
| `tests/helpers/rfc629SharedProgramRules.ts`                                                                                                                                                                                                                                       | NodeRun 次序例外改指 `domain/workgroup/roomProjection.ts`                                                                              |
| `tests/fixtures/rfc672-mcp-surface.json`                                                                                                                                                                                                                                          | 7 行 owner 改 task-execution（哈希不变）                                                                                               |
| `tests/rfc217-architecture-locks.test.ts`                                                                                                                                                                                                                                         | G5 棘轮路径（投影进 domain、房间进 task-execution）；T6 写者名单 4 个文件全在 task-execution                                           |
| `tests/rfc345-workgroup-task-room-provider.test.ts`                                                                                                                                                                                                                               | 全文路径改指；事务原语与端口文件断言随改                                                                                               |
| `tests/rfc504-…-boundary.test.ts`                                                                                                                                                                                                                                                 | 房间的活跃用户目录、端口、装配与 bootstrap 取用改指新位置；同名类型登记                                                                |
| `tests/rfc570-…`、`rfc580-…`、`rfc605-…`、`rfc616-route-operations`、`rfc633-…`、`rfc656-…`、`rfc670-…`、`route-error-code-coverage`                                                                                                                                              | 路径改指；rfc656 的 CLOSED 键改指新可见性文件；rfc670 的 owner 等式改为“resource-catalog 引用文件只剩描述符”；错误码语料加新可见性文件 |
| `tests/architecture/rfc395-task-definition-boundary.test.ts`、`rfc411-…`                                                                                                                                                                                                          | 路径改指；rfc411 的房间投影纳入 domain 依赖规则                                                                                        |
| `tests/rfc181-…`、`rfc187-message-kickresume`、`rfc187-rounds-accounting`、`rfc164-workgroup-engine`、`rfc209-round-ledger`（后三个按路径段拼路径、在 describe 顶层读文件：漏改只报 “Unhandled error between tests”、用例不跑也不计失败）、`rfc339-…`、`rfc359-w26-…`（哈希重录） | 路径改指                                                                                                                               |
| `tests/helpers/workgroupTaskRoom.ts`、`productionPerformanceApplication.ts`、`legacyWorkgroupState.ts`、`workgroupSelection.ts` 与 8 个用例的 import                                                                                                                              | 改指 task-execution；房间装配交可见性工厂                                                                                              |
| 新：守卫、黄金助手、黄金夹具、guard-manifest 一行                                                                                                                                                                                                                                 | 见 §2                                                                                                                                  |

生产源码 28 个文件（+436 / −342，其中 10 个改名）；测试、账本、夹具与 guard-manifest 45 个文件（+5,656 / −495）。不改表、不改迁移、不改前端与 shared。
**不变（实测）**：`architecture/counts.json`（未消费 public 0、composition 控制流不变）、RFC-673 普查（`module-singleton-exceptions.json`）、预检能力清单（房间参与者
工厂那条按名字判，仍在）、`rfc658` / `rfc676` 的锚点、`rfc669` 的 “HTTP → workgroup room” 锚点与 `GOLDEN_ROOM`、`rfc305` 审核名单、depcheck（4,967 个模块 0 违规）、
lint:promises、`architecture:report --gates`（与基线逐行相同）。

## 2. 测试策略

### 2.1 新守卫（八组，源码判据都有改写文本上的负对照）

① 跨越关闭：9 个键不在账本，账本里没有 resource-catalog 点名房间表的条目、没有“第 12 批”的条目；resource-catalog 改动的 6 个文件不引用四张表；迁入的三个基础设施
文件引用且只引用四张表、零跨越；可见性文件只引用 `agents` / `resource_grants`、零跨越。负对照：三个文件原样放回 HEAD 路径恰好重开 9 个键；可见性文件加一行房间表读即被报。
② 落位：10 个旧路径不在、新路径在；投影只取 shared；房间只有一个事务原语（`withTaskExecutionSerializable`，import 不带别名），其余房间文件不开事务；resource-catalog
全部文件（≥301）的代码里不声明也不点名 17 个房间符号；resource-catalog `composition.ts` 恰好交出两个工厂；两个实现不 import task-execution；可见性文件保留“先隐藏、后缺失”
的两步。负对照：注释与字符串不算、多交一个导出、加一行 task-execution import、换事务原语或给它起别名。
③ SPI 退役：两份门文件不再含 `workgroup-task-room-provider` / `EXACT_REQUIRED_SPI_BINDINGS`；旧 import 经 `offDagOfferedPairs` 报为 DAG 外的边。
④ public 撤回：五个 public 入口不出现六个撤回名；六个名字在 task-execution / resource-catalog / collaboration 里只在端口文件声明一次；反问半边三个类型仍在
`public/commands`，collaboration 只以类型取它。负对照：public 转出一个撤回名即报。
⑤ 接线：`daemonHttpComposition.ts` 恰一次 `composeWorkgroupTaskRoom`，九个属性逐字（含 `agentVisibility`、活跃用户、动态工作流、继续驱动、任务主题闭包、事实变更）；
路由依赖只在 `taskExecutionRoutes`；`server.ts` 的槽位、挂载次序与 import；MCP 装配的 import、`rooms` 与 `pendingWorkgroups`；测试辅助交同一工厂；编译期 `satisfies` 三处。
负对照：漏交、换成放行实现、第二次组合。
⑥ 8 个操作引用（键、id、方法、路径）与 HEAD 逐项相同；挂载绑定后的 10 条路由元数据与 HEAD（组合后应用的 `allRouteMeta()`）逐项相同。
⑦ rfc672 夹具里房间 7 行只改了 owner（list / dispatch 哈希为 HEAD 值，rfc672 用它们比对线上面）；`WORKGROUP_ROOM_MCP_TOOLS` 的 7 个名字与次序；汇总后的 54 个工具名与夹具
一致、房间 7 个紧跟 `save_clarify_draft`、在 `list_fusions` 之前；工具绑定的 id 都是 8 个引用之一。
⑧ 两个引擎上的 HEAD 黄金：13 个场景、83 次调用（下表），同一世界（8 个用户、6 个代理〔公开 / 授予 / 隐藏 / 本人私有〕、11 个任务覆盖 leader_worker / free_collab /
dynamic_workflow、运行中 / 停靠 / 待审 / 终态 / 非工作组、门与动态工作流状态、卡片、消息、宿主运行与三个停靠），房间按 bootstrap 的形状组合（真实可见性工厂、
测试替身记录活跃用户 / 动态工作流 / 继续驱动 / 帧 / 事实变更）。每次调用比对：应答或错误（类、码、类别、消息、details）、副作用序列（含每个事件之前的房间语句数）、
已提交事件身份、任务状态转移、四张表的落库差异（SHA-256）、房间语句序列（SHA-256，按引擎）。负对照：可见性放行隐藏代理的房间被认出（`updateConfig` 场景不等）。

| 场景                                                                | 调用      | 覆盖                                                                                                                                                                                    |
| ------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| postMessage                                                         | 11        | 提及解析（重复、未知、显示名）、长首行、聊天、停靠任务续跑（lw / fc，fc 的 round 0）、终态、空体、畸形 JSON、陌生人 404、非工作组 404、管理员                                           |
| deliverAssignment                                                   | 7         | 交付、重复冲突、summary+detail 与续跑、代理卡、缺卡、他任务的卡、非法体                                                                                                                 |
| confirmGate / confirmGateReject                                     | 6 + 1     | 非法、驳回缺评论、门未开、不可恢复整笔回滚、两个持有者关闭（2 帧）、再次确认、带评论驳回                                                                                                |
| confirmDynamicWorkflow / …Approve                                   | 7 + 2     | 非法、非动态、复核过期、不可恢复（批准 / 驳回）、驳回耗尽转失败（不预检）、驳回再生成、批准换快照、再次批准                                                                             |
| saveDynamicWorkflow                                                 | 4         | 另存（带 / 不带描述）、名字非法、非动态                                                                                                                                                 |
| updateConfig                                                        | 18        | 终态、非法、空、先隐藏后缺失、只缺失、访客、领袖不可删、重名、系统用户、停用用户、全部开关 + 四种代理 + 两个人、运行中的卡、删光代理、lw 取消卡、无消息不建游标、管理员越权可见、陌生人 |
| updateConfigDismissalFreeCollab / …LateKick / …DynamicWorkflowHuman | 1 + 1 + 1 | fc 遣散（卡回 open、两个停靠撤销、续跑、立即补跑）、lw 运行中遣散后停靠、2.5 s 迟到补跑续跑、动态工作流删人不遣散不补跑                                                                 |
| cancelAssignment                                                    | 6         | open、dispatched、done / running 不可取消、缺卡、陌生人                                                                                                                                 |
| queries                                                             | 18        | 五种身份的待办计数与列表、7 个房间投影、陌生人                                                                                                                                          |

### 2.2 HEAD 不定的行序（黄金按集合比）

HEAD 自己在两处不定，与迁移无关（设计门在基线上连录两遍、并在两个世界规模下实测）：待办查询的活跃任务（`listActive` 无 ORDER BY）与改名单时逐卡转移的次序
（`select … from workgroup_assignments where task_id = ?` 无 ORDER BY；PostgreSQL 在索引扫描〔按状态〕与顺序扫描〔按插入〕之间切换）。黄金对这些调用不比语句序列、
待办列表按任务排序、连续的 `wg.assignment.updated` / `node.status` 帧按 id 排序（帧段与其他事件的相对次序照比）。

### 2.3 照旧通过（实测）与随改的锁

见 §1；行为套件 `rfc164-*`、`rfc181`、`rfc185`、`rfc187-*`、`rfc223-*`、`rfc229`、`rfc231`、`rfc247-*`、`rfc311-workgroup-badge-acl`、`rfc329`、`rfc339`、`rfc349-*`、
`rfc359-w4-d19a/b`、`rfc359-w26-*`、`rfc369-*`、`rfc395-workgroup-clarify-continuation`、`rfc616-*`、`rfc658`、`rfc669`（含 `GOLDEN_ROOM`）、`rfc670`、`rfc672`（list / dispatch
哈希与 HEAD 相同）、`rfc676`、`rfc677` 照旧通过。

### 2.4 黄金的录制程序（实现基线变了就重录）

在实现基线的导出上放一个一次性用例（不入库），以 HEAD 的 resource-catalog 组合调 `recordRoomGolden`，两个引擎各跑一遍，再按 `procedure` 合并成夹具：

    const compose: RoomComposer = (deps) =>
      composeWorkgroupTaskRoom({            // '@/modules/resource-catalog/composition/workgroupTaskRoom'（HEAD）
        ...deps,
        dynamicWorkflow: deps.dynamicWorkflow as never,
        broadcast: deps.broadcast as never,
        taskParticipantFactory: composeWorkgroupTaskRoomTaskParticipantFactory({
          memberTaskIds: taskMembershipSubquery,
          seedMembers: TEST_MEMBER_ADMISSION.seedMembers,
          collaboration: composeWorkgroupTaskRoomClarifyParticipantFactory(taskExecutionParticipants),
        }),
      }) as never

合并规则：两个引擎的应答、事件（去掉 `at`）、身份、任务状态、落库哈希必须相同（不同即是行序不定的新地方，先按 §2.2 处理）；每个引擎各存语句哈希与事件戳。

## 3. 偏离与余项

- **偏离 1（C10）**：RFC-294 C10 要求“迁入模块的用例编排与业务规则判定落 application / domain”。本 RFC 把房间的命令 / 查询（`workgroupTaskRoomCommands.ts` 936 行：
  七个用例的校验、状态判定、多表读写与提交后动作）**逐字**迁进 task-execution 的 `infrastructure/`，没有拆。理由：本步是表归属的搬迁，逐字才能让两个引擎上
  83 次调用的黄金逐项可比；把编排拆进 application（`application/workgroup/` 用例 + 事务内房间存储端口、语句逐字留在 infrastructure，同 RFC-674 / 675 的形状）
  是另一类改动，下一步用同一份黄金（助手只吃组合函数）单独验。去处：S15 新增一批“工作组任务房用例进 application”（RFC-294 plan §3 S15 范围加一行）。
- **偏离 2**：无其他。resource-catalog 的两个端口实现按结构满足 task-execution 声明的端口、不 import task-execution，不新增 DAG 边；bootstrap 不深引端口文件，
  类型检查落在 `composeWorkgroupTaskRoom` 的参数上，新守卫另以 `satisfies` 锁。
- **已知且不改**（HEAD 行为）：§2.2 的两处行序不定；`updateConfig` 遣散停靠时不发 `node.status{canceled}`；房间与 RFC-677 的两处重排队写法不同（一条 UPDATE 对每轮
  一条、谓词顺序、`dismissedSessions` 计法）。
- **余项**：S17 余 W4-E8 4 条与 S15 2 条；S15 加房间用例归位（偏离 1）。

## 4. RFC-294 演进

- **本步承担**：S17 第 12 批的 G 行与第 12 批关闭；resource-catalog 去执行职责（工作组运行时归 task-execution）；最后一条 required SPI 绑定退役（门里的豁免机制删除）；
  task-execution public 撤回六个只为房间存在的类型。
- **留下的债**：偏离 1（C10，交 S15）。

## 5. 设计门（2026-12-09）

派生只读 subagent（只审功能）在 HEAD `d661055b`（带 `8b9c9bd8` 的测试修复）的导出上整批模拟（73 个文件，+6,092 / −837），两个引擎（SQLite、PostgreSQL 17.12）实跑。
结论：通过，无阻断；应修 5 条（按采纳情况改写下列各条）：

- **应修**：①C10：房间用例逐字进 task-execution 的 infrastructure，须写成偏离并给去处（§3 偏离 1，S15）或当场拆；②锁清单补全（原 §0 漏约 25 个文件，含三个按路径段拼路径、
  漏改只报 “Unhandled error between tests” 的源码锁：`rfc164-workgroup-engine`、`rfc187-rounds-accounting`、`rfc209-round-ledger`；`rfc670` 的 owner 等式要改写、`rfc504`
  的房间判据要搬家、SPI 豁免机制删除而不是留空名单、`rfc624` 登记 RFC-678 规则、参与者两文件改 import 后 `rfc359-w26` 哈希重录）；③AC-2 写明 HEAD 的两处行序不定、
  黄金对它们按集合比；④接线写实：路由依赖移到 task-execution 的路由组合、鉴权类型经本模块端口（实现时改放 `ports/workgroupTaskRoom.ts`，见 §0、§7）、bootstrap 不深引端口（类型检查在
  调用处，`satisfies` 放守卫）；⑤黄金在实现基线上重录（§2.4）。
- **细节**：MCP 常量随 owner 改名；resource-catalog 保留的同名动态工作流形状（rfc504 记为同名类型）；房间的依赖 / 继续驱动 / 事件类型留在基础设施文件；proposal 的
  “两个查询”应为三个（待办计数、待办列表、房间）。
- **实测**：HEAD 与模拟的全表对拍（命令 / 查询 93 次调用的应答、副作用序列、全部表的前后差异、全部语句与绑定值；HTTP 18 个请求的状态、应答、帧与 10 条路由元数据）在
  SQLite 上逐字节相同、在 PostgreSQL 上除 HEAD 自己不定的待办行序外逐字节相同（基线连跑两遍也只差这一处）；新守卫 33 例两个引擎全绿；23 种变异全部变红
  （其中事务原语的别名替换在 SQLite 上只有源码锚点认出、在 PostgreSQL 上黄金也认出）；同一批变异对 20 个既有房间 / 架构套件跑一遍，14 种只有新守卫认出
  （可见性先后、门的帧序、事实变更与帧、驱动与帧、`correlationRef`、操作引用串、改配置路由的权限、bootstrap 的可见性接线、迟到补跑的时长、遣散重排队的状态、
  消息轮次、SPI 名单回潮、待办的门条件、动态工作流不遣散）；`tests/architecture/` 与相关文件共 798 个、8,465 例：8,459 过、5 跳过、1 失败（`rfc321` 发布棘轮，导出不带仓库历史，
  基线同样失败），另 3 个文件加载即报错（上面三个按路径段拼路径的源码锁，改后复跑全过）；PostgreSQL 上 27 个房间行为文件 382 例全过；tsgo、eslint、prettier（73 个文件）、depcheck（4,967 个模块 0 违规）、lint:promises 通过；
  `architecture:report --gates` 与基线逐行相同。

## 6. 实现基线与黄金

- 实现基线 `cfcbdeb6`（`d661055b` 之后只有 `8b9c9bd8`、`cfcbdeb6` 两笔，均只改与房间无关的用例与文档）：`git diff d661055b cfcbdeb6 -- packages/backend/src packages/shared`
  为 0 行，生产代码逐字节相同，设计门在 `d661055b` 上录下的 HEAD 黄金即是实现基线的黄金，未重录（§2.4 的程序留给生产代码变了的情形）；模拟补丁对 `cfcbdeb6`
  `git apply --check` 干净、原样应用。

## 7. 集中验证（2026-12-09，工作树 = HEAD `e19176f7` + 本 RFC）

- **静态**：tsgo、eslint `--max-warnings 0`（69 个改动的 TS 文件）、prettier、depcheck（4,967 个模块、0 条违规）、lint:promises 通过；`architecture:report --gates` 通过。
- **后端全量**（SQLite，四块并行加两个大内存文件单跑，每块独立 home 与临时目录）：3,335 个文件，红两处——
  - `rfc642-legacy-actor-retirement-boundary` ②：模拟把 `WorkgroupOperationContext` 加进 `application/ports/actor.ts`，破坏 RFC-642 钉死的端口形状（设计门的选集没含这个文件）。
    改为声明在 `application/ports/workgroupTaskRoom.ts`、`actor.ts` 回到 HEAD，rfc305 的 identity-access 审核名单加一行（见 §0）。
  - `route-error-code-coverage`：用 `git ls-files` 取语料，工作树里旧路径仍是已跟踪、已删除，读文件 ENOENT——只在“迁移未提交”的本机出现（RFC-671 遇过同类）。
  - 其余 3,333 个文件全过；真实 home 无遗留。修正后：`tests/architecture/` 全目录、遍历测试树的用例与 `rfc642` / `rfc305` / `rfc504` / 新守卫共 177 个文件 1,976 例全过；
    另在**已提交本 RFC 的临时副本**里跑 `tests/architecture/` 与所有按 git 取文件清单的用例（`route-error-code-coverage`、`rfc317-*`、`rfc254`、普查等）164 个文件 1,648 例全过。
- **双引擎**（PostgreSQL 17.12 一次性容器）：27 个房间行为文件与新守卫 592 例全过（只跑 SQLite 为 377 例，PostgreSQL 约 215 例）。

## 8. 实现门（2026-12-09，只读 subagent，只审功能）

- **结论**：通过；一条应修（低）、几条小项，无阻断。门在 HEAD `e19176f7` + 本 RFC 的已提交副本上检视，与工作树逐字节相同（只有本文与 plan 在其后改过，门读的是现稿）。
- **行为等价**（门自写的一次性转储与自有世界：8 个用户、7 个代理、13 个任务，不用本 RFC 的黄金；HEAD 副本与候选各跑一遍）：
  - 经完整生产装配（daemon 应用 → `daemonHttpComposition` → `server.ts`）的 132 步：十条路由、带个人令牌的 10 次 MCP JSON-RPC（`tools/list`、七个房间工具、`list_pending_gates`）
    与令牌拒绝路径；逐步记状态、响应体、任务与任务列表帧（次序、几帧先于响应）与各表行差——SQLite 与 PostgreSQL 17.12 均 0 / 132 步不同；
  - 整个应用按注册序的路由元数据与操作目录（路由、MCP 工具、资源、别名）两引擎逐字节相同；
  - 按 bootstrap 方式装配、接记录替身的房间 71 次调用：结果或错误、副作用次序、完整语句流（含 `BEGIN`、`set transaction isolation level serializable`、`COMMIT`）与各表行差——两引擎 0 / 71 不同；
  - 补到黄金没覆盖的场景：只授权给协作者的代理、同一请求里重复与隐藏的代理 id、管理员旁路与本人私有代理、非指派人交付、带评论的门批准、动态工作流校验抛错 / 快照被换 /
    可恢复性失败时的耗尽拒绝、另存为抛错、自由协作驳回后 2.5 s 的迟到驱动、访客权限拒绝等。
- **装配**：`composeWorkgroupTaskRoom` 的生产调用点只有 `daemonHttpComposition.ts` 一处，带 `agentVisibility`；`workgroupTasks` 路由依赖别无他处构造；MCP 工具次序、`list_pending_gates`
  通道、权限、`tokenAccess`、`executionGroup`、观测动作与操作 id 不变；`architecture:report --gates` 与 HEAD 逐行相同（只差提交 SHA 行）。
- **账本与锁**：模块账本 15 → 6、`INITIAL_DEBT` 15 → 6、`OPEN_SUCCESSORS` 去掉第 12 批且探针翻转；SPI 豁免机制从两个门文件撤掉、`rfc376` 断言翻转；`rfc672` 夹具 7 行只改 owner；
  33 个改动的测试文件用例数 HEAD 667 / 候选 667（`rfc294-review-offered-edge-dag` 少的一例是退役的 SPI 豁免那例，其夹具改作违规样本；`rfc624` 多一例）。
- **变异**：22 个变异在 39 个文件的集合上跑（基线 548 例全过）。新守卫抓住 15 个，其余由别的用例抓住或无害（挂载挪到 `tasks` 之后——没有别的路由共用前缀）；
  **只有 M04（`invited` 用户也算在岗）处处全绿**，即下面的应修。
- **应修（本人，已修）**：房间的在岗判据（`createWorkgroupTaskRoomActiveUsers`，只认 `status === 'active'`）没有任何用例经过真实的身份目录——新守卫的黄金用替身，
  `rfc164-workgroup-room` 只测未知 id，`rfc658` 走的是启动路径的另一个适配器。缺口 HEAD 就有，但本 RFC 把适配器挪进新文件并声称等价，却没有用例走它。
  `rfc164-workgroup-room` 加两例：邀请中、已停用的账户经 `PUT /api/workgroup-tasks/:taskId/config` 的 `addMembers` 加入 → 422 `workgroup-config-invalid`（`human member '…' is not an active user`），
  roster 与 `task_collaborators` 都不变；两个引擎跑。
- **小项（已修）**：
  - 守卫 ⑤ 只查 `server.ts` 里有 `routes.workgroupTasks(app)` 这段文本（注释也算），声称的“挂载位置”其实没钉：改为从语法树读 `routes.<name>(app)` 的挂载次序，要求房间只挂一次、
    夹在 `resourcePackages` 与 `taskArchive` 之间（HEAD 的位置），加三条负对照（注释掉、挪到 `tasks` 之后、挂两次）。
  - 过时注释：`taskRoomContracts.ts` 头注释里鉴权类型的位置、collaboration `inbound/mcp/gateTools.ts` 两处“Resource Catalog 的待办工作组房间”、`rfc317-table-ownership`
    仍把第 12 批列为未结的半句、本文 §1 表里合同取鉴权类型的那行。
  - `architecture/guard-manifest.json`：新守卫与本 RFC 改动的 13 个守卫文件的 `lines` 按现文件同步（只作记录，没有测试读它；HEAD 上另有 215 条早已不准，不归本 RFC）。
- **修后复验**（已提交副本，SQLite）：`tests/architecture/` 全目录、遍历测试树与按 git 取文件清单的用例、本 RFC 改动的锁与新守卫、`rfc164-workgroup-room`、`rfc333`、
  `routes-no-cast` 共 194 个文件 2,133 例过、4 例跳过；21 例红全是其中 13 个文件里双引擎用例的 PostgreSQL 半边缺库（缺库即红，设计如此），这 13 个文件在一次性
  PostgreSQL 17.12 上两个引擎重跑 262 例全过（房间两个文件 96 例、其余 11 个文件 166 例，两个引擎各 16 个套件、无跳过）。变异（SQLite）：邀请中算在岗、已停用算在岗、
  查到的 id 一律在岗各使新增用例变红（后者连原有的未知 id 一例）；挂载注释掉、挪到 `tasks` 之后、挂两次各使守卫 ⑤ 变红；未变异基线全过。tsgo、eslint、prettier 通过。
