# RFC-659 其他模块读账户表改经 identity-access（RFC-294 S17 第六批）

- **状态**：Done（2026-12-06，`483867979`）。exact SHA 的主 CI run 47640565982 第 1 次一格红、与本次改动无关（迁移分片 5/8 的 rfc395-v2-integration-research [postgresql] 超时 27.2 s，上限 25 s，此前三次 11.6～17.7 s；本机 PostgreSQL 17 上新旧代码交替整文件 24.2 / 26.8 s 对 26.1 / 24.8 s，无差别），只重跑失败作业的第 2 次全绿。
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17；分批见
  [RFC-654 design 附录 A](../RFC-654-te-collab-table-access-batch1/design.md)（第 6 批）。

## 1. 背景

S17 前五批之后，表归属门的跨 context 集合还有 71 条。第六批是 identity-access 的账户表被其他模块直接读的 12 条（10 个文件）：

- **按 id 取用户**：integration 的定时任务持久化（id、用户名、显示名）、resource-catalog 的代理导入查询与包资源行（id、用户名）；
- **联表**：collaboration 的评审人存储把评审人行与用户表联在一起（resource-catalog 的 ACL 读是同一事务里的三条语句，只有取用户那条要搬）；
- **按 id / 用户名查状态**（多在事务里）：resource-catalog 的工作组变更参与者、ACL 写、资源包变更参与者，collaboration 的评审人活跃校验；
- **角色与权限**：memory 的目录操作与 resource-catalog 的 MCP 运行时测试转换读用户的角色、状态与 `userPermissionGrants`。

RFC-658 已经给 task-execution 加了按句柄的活跃用户读（`createActiveUserReads`）；这一批把其余读者也收到 identity-access。

## 2. 目标

- **G1**：12 条改经 identity-access 提供的账户读（按句柄：事务里调用就交事务句柄），各消费方声明自己的窄端口，由 bootstrap 交入；评审人联表拆成“先取本模块的行、再按 id 取用户”。模块 JSON 账本 71 → 59。
- **G2**：行为逐字不变：返回的用户字段、活跃 / 状态判定、权限判定、排序与错误码不变，两个引擎相同。

## 3. 非目标

- S17 其余批次；用户目录的管理面；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的跨 context 集合少这 12 条、不多一条；账本只删不加。
- **AC-2**：不新增越 DAG 边、跨 context 内部文件对、未消费的 public 名字与 public 面偏差。
- **AC-3**：既有的资源目录、ACL、评审人、定时任务、记忆目录与 MCP 运行时测试用例照常通过（只因接线随改的列在 design）；新增 RFC-659 边界用例并登记。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
