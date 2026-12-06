# RFC-660 引用检查、定时任务载荷与授权读改经 owner（RFC-294 S17 第七批）

- **状态**：Done（2026-12-06，`7e61b562f`）。exact SHA 的主 CI run 47653613147 第 2 次尝试全绿：第 1 次的迁移分片 8/8 在 20 分钟作业时限处被取消（日志无法下载），该分片与父提交 `45a816527` 跑的用例与生产代码相同、在那里 7.6 分钟通过，本提交只改了 core 层用例、CI runner 的退出路径与文档，归为环境性并只重跑该作业；实现提交 `45a816527` 的 run 47651674605 红两格均为本 RFC 引起，已在本提交修复（design §9）。
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17；分批见
  [RFC-654 design 附录 A](../RFC-654-te-collab-table-access-batch1/design.md)（第 7 批）。

## 1. 背景

S17 前六批之后，表归属门的跨 context 集合还有 59 条。第七批是 10 条：

- **定时任务引用**（integration 的 `scheduledTasks`，5 条）：resource-catalog 在删除 / 改名代理、工作流、工作组的事务里查哪些定时任务引用了它们；source-control 读定时任务的启动载荷、
  查被引用的仓库，并在仓库 / 仓库组变更的事务里改写定时任务的启动载荷。
- **记忆作用域引用**（memory 的 `memories`，2 条）：source-control 数每个仓库组作用域下的记忆，并在删除仓库组的事务里查引用它的记忆。
- **代码托管连接**（integration 的 `codeHostConnections`，1 条）：source-control 的仓库传输凭据对连接行的列表、读取、记录测试，以及事务里的写入与删除。
- **资源授权**（resource-catalog 的 `resourceGrants`，2 条）：integration 的开发工具连接取某个适配器的被授权人；定时任务的持久化读授权（总览计数、授权级别、授权 id、ACL）并在
  ACL 写事务里替换授权。

## 2. 目标

- **G1**：10 条改经 owner 的读写参与者：integration 提供定时任务引用、载荷改写与停用、代码托管连接行的读写；memory 提供仓库组作用域记忆的计数与归档；resource-catalog 提供
  授权的读与事务内替换。事务里的写都在调用方的事务里执行。由 bootstrap 交入。模块 JSON 账本 59 → 49。
- **G2**：行为逐字不变：删除 / 改名被拒的条件与错误码、改写后的载荷、计数、列表可见性与次序、事务边界不变，两个引擎相同。

## 3. 非目标

- S17 其余批次；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的跨 context 集合少这 10 条、不多一条；账本只删不加。
- **AC-2**：不新增越 DAG 边、跨 context 内部文件对、未消费的 public 名字与 public 面偏差；RFC-653 的事务外发扫描不变。
- **AC-3**：既有的代理 / 工作流 / 工作组删除与改名、仓库与仓库组变更、记忆、定时任务与开发工具连接用例照常通过（只因接线随改的列在 design）；新增 RFC-660 边界用例并登记。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
