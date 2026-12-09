# RFC-667 技术设计：S17 第十一批

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `1b90d456`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；待设计门按模拟定稿）

1. 列全名册的所有取用方（`ACL_TABLES(…)[…]` 与其包装，含 `visibleRowsCondition`、包导入导出、概览、intent 上下文授权、agent 导入）与每处对他域表做的事（读可见行、读身份行、写 owner /
   visibility、插入 / 更新包资源行……）。
2. 选形状：resource-catalog 声明“可受 ACL 管理的资源表贡献”端口（每个类型给出表描述或读写参与者），development-automation 与 code-capability 在各自 infrastructure 实现并经 composition
   薄导出，bootstrap 汇总交给 ACL 机制；名册拆成本域的静态部分与贡献部分。与“owner 直接给读写参与者”相比，按最少改动面且不让 resource-catalog 认识他域表定义的形状定稿。
3. 包导入导出里对 `capabilityTemplates` 的直接引用（2 个文件）同样改经贡献。
4. 账本与门：删 7 条与对应快照哈希；`OPEN_SUCCESSORS` 删“S17 第 11 批”；专属锁走 `tests/helpers/closedTableCrossings.ts`，并加一条：名册与其取用方不再引用他域的表。

## 1. 改动

由设计门按模拟列全。

## 2. 测试策略

新增 `tests/rfc667-…-boundary.test.ts`（文件名匹配守卫命名规则，登记 guard-manifest）：批次键不在账本、名册只含本域表、取用方经贡献取他域类型（负对照只在改动文件上跑）；必填依赖断言与
锚定接线锁；双引擎对拍原实现（可见性、授权、包导入导出、概览、intent 上下文授权、agent 导入）。

## 3. 偏离与余项

- **偏离**：待设计门确认。
- **余项**：待设计门确认。

## 4. RFC-294 演进

- **本步承担**：S17 第 11 批；S17 退出门的名册一项。
