# RFC-656 四张表的归属订正（RFC-294 S17 第三批）

- **状态**：In Progress（2026-12-05：设计门已过、按其改写；实现与用例已写完，集中验证与实现门已过，待 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17；分批见
  [RFC-654 design 附录 A](../RFC-654-te-collab-table-access-batch1/design.md)（第 3 批）。

## 1. 背景

表归属门的跨 context 集合里有 21 条，不是“读了别人的表”，而是表登记的 owner 与 RFC-294 的目标架构不一致——真正持有这些数据的 context 每读写一次都被记成越界：

- `resource_grants`（资源授权）登记在 identity-access，resource-catalog 的 14 个文件读写它。RFC-294 design §7.1 与 §4 的模块表：ACL 与 grant 行是
  resource-catalog 小内核的一部分，跨模块授权经 public 授权查询、不暴露 ACL 表。
- `user_repository_transport_credentials`（用户的仓库传输凭据）登记在 identity-access，只有 source-control 用它。RFC-294 design §4：source-control 拥有
  transport credential 命令。
- `lifecycle_alerts`、`lifecycle_repair_audit`（任务生命周期告警与修复审计）登记在 system-operations，task-execution 的 5 个文件写读它们（6 条）。RFC-294
  design §4：system-operations 不持有任何业务事实表。

这些登记来自 RFC-395 的 `table-mapping.md`（当时按旧目录推定）。identity-access 只声明了前两张表、自己从不读写；system-operations 只有一处读告警（给运行观测的
`ProcessAlertFacts`）。

## 2. 目标

- **G1**：四张表的 owner 改为实际持有者：`resource_grants` → resource-catalog，`user_repository_transport_credentials` → source-control，`lifecycle_alerts` 与
  `lifecycle_repair_audit` → task-execution。表结构与数据不变（同一个 PostgreSQL schema，owner 只是元数据）。
- **G2**：owner 变化按 epoch-2 schema history 的规矩落成四个新版本 0021～0024（一表一个，只含 owner 元数据边），附 RFC-398 要求的种子；升级与恢复路径照常。
- **G3**：旧 owner 剩下的两处访问（system-operations 给运行观测的告警读、Doctor 的告警计数）改由新 owner 实现；不新增跨 context 访问。
- **G4**：模块 JSON 账本 108 → 87（这 21 条消失）；读 `resource_grants` 的其他 3 条（integration 2、knowledge-evolution 1）owner 字段随之改为 resource-catalog。

## 3. 非目标

- 表结构、数据、API 的任何变化；S17 其余批次；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩：数据与行为不变，只是归属元数据与读取的实现位置变化。

## 5. 用户可见变化

无功能变化。升级时多应用四个只改元数据的 schema history 版本；二进制内嵌的 history 增大约 27 MB（design §3）；本 RFC 推送后的撤销只能向前（再出 owner 元数据版本改回）。

## 6. 验收标准

- **AC-1**：门的跨 context 集合少这 21 条、不多一条；账本只删不加（3 条 owner 字段订正不改键）。
- **AC-2**：四个 history 版本由生成器产出并通过既有的 history / 升级 / RFC-398 守卫；从上一个已发布版本升级、全新安装、PostgreSQL 逻辑恢复都照常。
- **AC-3**：运行观测的告警与恢复事件读取结果不变；既有用例照常通过（只因接线随改的列在 design）。
- **AC-4**：不新增越 DAG 边、跨 context 内部文件对、未消费的 public 名字与 public 面偏差。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
