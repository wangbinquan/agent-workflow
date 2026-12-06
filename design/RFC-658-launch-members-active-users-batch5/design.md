# RFC-658 技术设计：启动时的成员种子与活跃用户校验改经 owner

源码路径如无特别说明均相对 `packages/backend/src/`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **逐条去向**：

   | 表                  | 文件（位置）                                                       | 做什么                     | 去向                                             |
   | ------------------- | ------------------------------------------------------------------ | -------------------------- | ------------------------------------------------ |
   | `users`             | `task-execution/infrastructure/rootTaskAdmission.ts`（`:136-140`） | 请求的成员里哪些是活跃用户 | identity-access 的活跃用户查询                   |
   | `users`             | `childExecutionLaunchOperations.ts`（`:292-296`，事务内）          | 同上                       | identity-access 的事务内活跃用户读               |
   | `users`             | `fusionEngineTaskOperations.ts`（`:44-48`）                        | 同上                       | 同第一行                                         |
   | `users`             | `taskRecoveryOperations.ts`（`:393` 一带）                         | 成员里有没有活跃的人类用户 | 同第一行                                         |
   | `taskCollaborators` | `rootTaskAdmission.ts`（`:201`、`:278`，事务内）                   | 种成员行                   | collaboration 的事务内成员种子参与者             |
   | `taskCollaborators` | `childExecutionLaunchOperations.ts`（`:353`、`:563`）              | 同上                       | 同上                                             |
   | `taskCollaborators` | `fusionEngineTaskOperations.ts`（`:89`、`:146`）                   | 同上                       | 同上                                             |
   | `taskCollaborators` | `workgroupTaskRoomTaskParticipant.ts`（`:224-235`）                | 同上                       | 同上                                             |
   | `taskCollaborators` | `taskRecoveryOperations.ts`（`:377-381`）                          | 读任务的成员行             | RFC-654 的 `TaskMembershipFactsPort.taskMembers` |

2. **形状**：
   - **活跃用户**：task-execution 声明消费端口（如 `TaskActiveUserDirectory.activeUserIds(ids)`），identity-access 实现（SQL 逐字搬）；在启动事务里调用的那处用事务内形状
     （参照 RFC-648 的事务内账户读），以保持与原来同一事务内读到的结果一致。
   - **成员种子**：collaboration 提供事务内参与者（如 `TaskMembershipSeedParticipantInTx.seedMembers(rows)`，插入语句逐字搬），task-execution 经消费端口拿到“按事务造参与者”的
     工厂，与 RFC-476 的 `TaskDeletionCollaborationInTx` 同一做法。
   - **恢复读成员**：`createTaskRecoveryOperations` 收 RFC-654 的成员端口（`collaborationReads.members`）。
   - 具体名字、文件、各启动路径的装配与 bootstrap 接线由设计门按模拟确定；原则同前几批：消费方声明端口、owner 实现、bootstrap 唯一装配，不新增模块间依赖边，
     事务边界不变。
3. **账本**：JSON 账本删这 9 条（80 → 71）。

## 1. 改动

由设计门按模拟列全。

## 2. 行为对拍

每条与原语句逐项同结果、同语句数；成员行与任务行仍在同一事务里提交，启动失败时一起回滚；活跃判定读到的是同一事务内的用户状态。

## 3. 测试策略

新增 `tests/rfc658-launch-members-active-users-boundary.test.ts`（登记 guard-manifest）：9 个键不在门的集合与账本里（语料下限、负对照）；活跃用户读与成员种子与内联的原语句
双引擎对拍（停用 / 删除的用户、重复成员、空列表）；成员种子写在调用方事务里（之后抛错则行不在）；接线的源码锁与“交替身即变红”的突变检查。

## 4. 偏离与余项

- **无偏离**。
- **余项**：S17 其余批次（RFC-654 design 附录 A）。

## 5. RFC-294 演进

- **本步承担**：S17 第五批，模块 JSON 账本 80 → 71。
- **留下**：见 §4。
