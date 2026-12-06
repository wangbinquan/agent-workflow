# RFC-658 启动时的成员种子与活跃用户校验改经 owner（RFC-294 S17 第五批）

- **状态**：Done（2026-12-05，`a3bb78bde`）。exact SHA 的主 CI run 47627824175 全绿（29 成功、3 跳过；实现提交 021e40369，跟进 fac01b60d 补格式、a3bb78bde 让守卫的全仓扫描各只做一次）。
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17；分批见
  [RFC-654 design 附录 A](../RFC-654-te-collab-table-access-batch1/design.md)（第 5 批）。

## 1. 背景

S17 前四批之后，表归属门的跨 context 集合还有 80 条。第五批是 task-execution 启动与恢复路径上的 9 条：

- **活跃用户校验**（identity-access 的 `users`，4 条）：根任务准入（`rootTaskAdmission.ts`）、子任务启动（`childExecutionLaunchOperations.ts`，在启动事务里）、
  融合引擎任务（`fusionEngineTaskOperations.ts`）与恢复的“没有活跃的人类成员”判定（`taskRecoveryOperations.ts`）直接按 `status = 'active'` 查用户表。
- **成员行**（collaboration 的 `taskCollaborators`，4 条）：上面三个启动路径在启动事务里直接插成员行；工作组任务房的任务参与者（`workgroupTaskRoomTaskParticipant.ts`）给运行中的
  任务加人类成员，插入时跳过已有行。
- **恢复读成员**（`taskCollaborators`，1 条）：`taskRecoveryOperations.ts` 的同一判定读任务的成员行。

## 2. 目标

- **G1**：9 条改经 owner：identity-access 提供按句柄的活跃用户读（事务里调用就交事务句柄；系统用户算活跃）；collaboration 提供事务内的成员参与者（启动种成员、任务房加成员，
  与 RFC-476 的删除参与者同一做法）；
  恢复读成员用 RFC-654 的 `TaskMembershipFactsPort.taskMembers`。由 bootstrap 交入。模块 JSON 账本 80 → 71。
- **G2**：行为逐字不变：哪些用户被当作活跃、种下哪些成员行、成员行与任务行同事务提交或一起回滚、恢复判定的结果，两个引擎相同。

## 3. 非目标

- S17 其余批次；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的跨 context 集合少这 9 条、不多一条；账本只删不加。
- **AC-2**：不新增越 DAG 边、跨 context 内部文件对、未消费的 public 名字与 public 面偏差。
- **AC-3**：既有的根任务 / 子任务 / 融合 / 工作组任务房启动与恢复用例照常通过（只因接线随改的列在 design）；新增 RFC-658 边界用例并登记。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
