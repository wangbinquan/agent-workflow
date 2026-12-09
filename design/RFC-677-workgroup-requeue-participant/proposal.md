# RFC-677 工作组撤销反问的重排队改经 task-execution 的事务内参与者（RFC-294 S17 第 12 批之一）

- **状态**：Done（2026-12-09，`d661055b`；修复提交 `8b9c9bd8`）。exact SHA `d661055b` 的主 CI run 48355779199 红在本 RFC 的缺陷（守卫补例直写夹具表，修复提交 `8b9c9bd8`）；`8b9c9bd8` 的 run 48361725096 红在 RFC-672 遗留的 `rfc247-api-docs` 顺序依赖（修复提交 `cfcbdeb6`）；后继提交 `cfcbdeb6`（祖先含两者，此后生产代码未变）的 run 48366106937 第 3 次尝试全绿（21 成功、4 跳过；前两次 macOS 构建没分到 runner、0 步，只重跑未执行的作业），作后继证据。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17 第 12 批（工作组任务房，RFC-654 附录 A 的 F 行）。

## 1. 背景（HEAD `dfcc4d73`，只读调研）

- S17 模块账本余 16 条，第 12 批 10 条：F（`workgroupAssignments` | `collaboration/infrastructure/collaborationWorkgroupClarify.ts`）与 G（resource-catalog 的
  三个房间文件 9 条）。调研把第 12 批拆三步：本 RFC（F）、房间核心并入 task-execution（G，−9）、房间的路由 / 操作引用 / MCP 工具随迁（0）。
- F：collaboration 的 `dismissOpenClarifyParksForAutonomous`（经 `CollaborationRuntimeMechanics` 被 `runWorkgroupHost` 调用，生产上不在任何外层事务里）在自己的
  事务里，对每个开着的自身反问依次：节点运行仍停在 `awaiting_human` 时经 task-execution 参与者取消它、取消反问轮次、**直接 `update(workgroupAssignments)`**
  （task-execution 的表）把该轮分片指向的指派重排队（`msg:` 与空分片不碰指派；节点运行已不在停靠态时照样重排队）；提交后先发全部 node.status{canceled}，再发全部
  wg.assignment.updated。

## 2. 目标

- **重排队归 owner**：task-execution 提供事务内参与者（例如 `createWorkgroupAssignmentRequeueParticipantInTx(tx).requeueAwaitingHuman({...})`），逐字持有那条 UPDATE、返回被改的
  指派；经 task-execution 的 composition 交出、bootstrap 绑进 collaboration 的 `TaskExecutionParticipantBindings`；collaboration 在原事务、原顺序里调它，不再点名该表。
- **不变**：每轮的顺序（节点运行取消 → 轮次取消 → 重排队）、collaboration 自己的事务与回滚语义、模式判定与 `canRequeueAssignment`、提交后的帧（RFC-669 的
  `GOLDEN_DISMISSAL`）；与房间的集合式重排队**不合并**、不改帧的不对称（S17 不改能力）。
- **账本**：模块 JSON 删 F 条与快照哈希（16 → 15）；第 12 批仍有 G 9 条，`OPEN_SUCCESSORS` 不变。

## 3. 非目标

- 房间核心与传输层的迁移（第 12 批之二、之三）；S15；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：账本里不再有 collaboration 引用指派表的条目（模块账本 16 → 15，`INITIAL_DEBT` 同删一条哈希；rfc317 门“实时跨越 = 账本”保证 collaboration 的任何文件都
  不再点名 `workgroup_assignments`）；重排队语句只在 task-execution 的参与者里（rfc217 T6 的写者清单由 collaboration 的文件换成 `humanGateTaskParticipants.ts`，
  仍 4 个文件）；新守卫只读改动文件、按 RFC-661 不扫全仓，负对照会红，并登记 `architecture/guard-manifest.json`。
- **AC-2**：自治模式下撤销开着的反问：节点运行、反问轮次、指派（含 `assignee_member_id`、`node_run_id`、`updated_at`）的落库结果、返回值、提交后的帧（含顺序）与
  事务内发出的语句序列（SQL 文本与绑定值）在两个引擎上与 HEAD 相同；外层事务回滚时重排队随之回滚（参与者用的是调用方的事务句柄）。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
