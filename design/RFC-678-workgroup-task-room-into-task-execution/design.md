# RFC-678 技术设计：S17 第 12 批之二（G：工作组任务房并入 task-execution）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `8e7ceabf`（RFC-677 落地后由设计门按新 HEAD 重取）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；待设计门按模拟定稿）

1. **一次迁完，不拆核心与传输**：调研曾建议拆成“核心并入”与“路由 / MCP 随迁”两步，但中间态要么让 resource-catalog 留一份房间合同的结构副本、要么临时扩 resource-catalog
   的 public 面，都是下一步就删的新债；迁移本身是逐字搬文件，行为由 HEAD 黄金钉住，一次迁完更干净。
2. **落位（task-execution）**：
   - `infrastructure/`：`workgroupTaskRoom.ts`（去掉 `visibleAgentRows`）、`workgroupTaskRoomCommands.ts`、`workgroupTaskRoomQueries.ts`、`workgroupTaskSubmission.ts`
     逐字迁入；事务原语由 `runResourceCatalogTransaction` 换成 `withTaskExecutionSerializable`（同为 `databaseSessionFor(db).serializable`）。
   - `application/`：`workgroups/workgroupTaskRoom.ts`（驱动）、`taskRoomContracts.ts`（合同）、房间投影 `workgroupRoomProjection.ts` 迁入（位置由设计门按 task-execution
     既有分层定：投影是纯函数，宜进 `domain/` 或 `application/`）；房间的端口（活跃用户目录、动态工作流、代理可见性、继续驱动）进 `application/ports/workgroupTaskRoom.ts`。
   - `composition/workgroupTaskRoom.ts`：`composeWorkgroupTaskRoom` 迁入；`composition.ts` 转出；bootstrap（`daemonHttpComposition.ts`）照旧一处调用。
   - `inbound/http/workgroupTaskRoutes.ts` 与 8 个操作引用（并入 task-execution 的 `inbound/http/operationRefs.ts`，id 不变）；`inbound/mcp/workgroupRoomTools.ts`
     经 `composition/mcp.ts` 转出；`mcpToolContributions.ts` 的 `rooms` 槽位与 `list_pending_gates` 的 `pendingWorkgroups` 引用改从 task-execution 取，装配次序不变；
     `server.ts` 在原槽位挂载（导入改自 task-execution composition）。
   - 既有的 `infrastructure/workgroupTaskRoomTaskParticipant.ts` 与 `composition/workgroupTaskRoomTask.ts` **原样保留**（多处锁锚定它们）；其接口类型从 `public/commands`
     撤回到 task-execution 内部（`application/ports/workgroupTaskRoom.ts`），public 只留 collaboration 仍消费的房间反问参与者类型。
3. **resource-catalog 留下的**：`visibleAgentRows` + `assertNoMissingResourceRefs` 移到新文件（如 `infrastructure/workgroupRoomAgentVisibility.ts`），以事务内工厂经
   composition 交出（结构类型、不 import task-execution，resource-catalog → task-execution 无 offered 边）；bootstrap 以 `satisfies` 对 task-execution 声明的端口交入，
   房间在自己的事务里绑定（RFC-658 / 665 先例）；错误优先级不变（先隐藏、后缺失，均 `acl-missing-refs` + `{missing}`）。动态工作流（`createWorkgroupTaskRoomDynamicWorkflow`）
   留在 resource-catalog，端口类型改由 task-execution 声明。活跃用户适配器（identity-access 的 `userDirectory`）随房间迁入 task-execution（task-execution → identity-access 是
   offered 边）。
4. **账本与锁**：模块 JSON 删 G 的 9 条、`INITIAL_DEBT` 删 9 个哈希；`OPEN_SUCCESSORS` 删“RFC-294 S17 第 12 批”、该批探针翻成 `['probe']`（同第 8～11 批）；
   required SPI 绑定 `workgroup-task-room-provider` 在 `tests/architecture/rfc294Gates.ts`、`rfc294-review-offered-edge-dag.test.ts`、`rfc376-structural-guards.test.ts` 三处退役；
   `rfc656` 的 `resourceGrants` CLOSED 键改指新文件；`rfc672` 夹具 7 行 owner 改 task-execution、owner 目录规则与 `composition/mcp.ts` 名单随改；`rfc670` 的房间路由路径与
   `REF_FILES`；`rfc580` 的 `RFC580_MOVED` 行；`rfc345`、`rfc217`（G5、T6）、`rfc669` 锚点、`rfc359-w26` 哈希、`rfc605`、预检等随路径改——清单由设计门按 tsgo 与运行结果列全。
5. **守卫**：新增 `tests/rfc678-…-boundary.test.ts`：resource-catalog 不点名四张房间表（`closedTableCrossings`）、房间文件只在 task-execution、resource-catalog 只交出两个端口
   实现、required SPI 绑定不在、public 撤回、装配锚定；**HEAD 黄金**——设计门在基线上对七个命令与两个查询录下两个引擎的应答、落库、帧（含顺序）、事实变更与驱动调用、
   `correlationRef`，守卫对迁移后的代码逐项比对；操作 id 与路由元数据、MCP 线上输出与装配次序钉住；负对照。

## 1. 改动

由设计门按模拟列全。

## 2. 测试策略

新守卫（上节第 5 条）；房间行为套件（`rfc164`、`rfc187`、`rfc247`、`rfc339`、`rfc359-w4-d19a/b`、`rfc616` 房间归属等）与 RFC-669 帧黄金照旧通过；随改的锁由设计门列全。

## 3. 偏离与余项

- **偏离**：待设计门确认。
- **余项**：S17 余 W4-E8 4 条与 S15 2 条；房间与 RFC-677 的两处重排队写法不同，本 RFC 不合并（不改能力）。

## 4. RFC-294 演进

- **本步承担**：S17 第 12 批的 G 行与第 12 批关闭；resource-catalog 去执行职责（工作组运行时归 task-execution）；一条 required SPI 绑定退役。
