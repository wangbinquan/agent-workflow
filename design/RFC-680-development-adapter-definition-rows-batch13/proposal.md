# RFC-680 开发适配器定义的存储归 development-automation（RFC-294 S17 第十三批）

- **状态**：Done（2026-12-09，`7569ce15`）。exact SHA `7569ce15` 的主 CI run 48487456676 第 1 次尝试全绿（30 成功、3 跳过）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17 第十三批（[review-2026-12-09](../RFC-294-backend-layered-target-architecture/review-2026-12-09.md)
  F39、R27 新立）。

## 1. 背景（HEAD `5b0d2f58`，只读调研）

- S17 的表归属账本（`tests/fixtures/rfc395-module-table-ownership-debt.json`）余 6 条：2 条在 S15 清单内的文件上，另 4 条记在“RFC-294 W4-E8”名下——integration 的
  `infrastructure/developmentAdapterStore.ts` 与 `developmentToolConnectionStore.ts` 各读写 development-automation 的两张表 `development_adapter_definitions`、
  `development_adapter_definition_revisions`。12-09 对账发现这 4 条不在 W4-E8 的书面范围里、也没有排期，立为 S17 第十三批。
- 两个文件没有任何 integration 自己的判定：它们只是这两张表的持久化（读写语句、owner + name 唯一约束撞库的分类与 409、发布时插修订行并推进已发布修订号的事务、
  供 resource-catalog ACL 写事务用的 identity 读写）。内容合同、作者与目的规则、修订号与摘要、授权、ACL 类型、绑定解析、目录投影与授权人查询都已在 integration 的
  application / domain 或别的文件里。integration 自己的表从不与这两张表同在一笔事务里写。
- 调用方：开发适配器的配置 HTTP（路由由 development-automation 挂载、用例在 integration 的 application）、资源 ACL 的外部路径（resource-catalog 的可串行化写事务把事务句柄交给
  identity 参与者）、意图的平台清单、三类适配器运行器的绑定解析、数字员工的工具连接目录。

## 2. 目标

- 两张表的读写语句原样迁入 owner development-automation 的 infrastructure，结构化地实现 integration 既有的 `DevelopmentAdapterStore` 端口（不 import integration）。
- integration 声明一个工厂端口，组合函数把它当必填入参，bootstrap 在生产装配点交入 development-automation 的实现；integration 的 `developmentAdapterStore.ts` 删除、不留转出，
  工具连接读取改为经同一端口的适配（不再自己读表）。
- 账本 6 → 2，门里的开账快照同批删 4 个哈希，开放后继词表只剩 `RFC-294 S15`；W4-E8 只剩 code-capability 兼容岛的物理并入。
- **不变**：每条语句（SQL、绑定值、次序）、`create` 的 id 铸造位置、两个 409 构造点与消息、约束撞库的分类（两个引擎各自的判据）、发布事务的原语与次序、ACL identity 用的句柄
  （修订号读在根句柄、其余在调用方事务上）、返回值与行；HTTP / ACL / 运行器 / 目录的行为。

## 3. 非目标

- 任何行为修正；与 development-automation 既有的资源 identity 持久化（`DevelopmentResourceIdentityPersistence`）合并或对齐——它们的语义不同（改名修剪、归档 404、列表过滤与排序、
  发布时的草稿 CAS 等），本批不碰。
- 把配置用例、ACL 外部路径或工具连接目录迁到别的模块；两张表的 owner 订正（RFC-656 式）。
- S17 的另外 2 条（S15 承担）；W4-E8 的物理并入；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无（路由、请求 / 应答、错误码与消息、ACL 行为、运行器与目录的结果全不变）。

## 6. 验收标准

- **AC-1 落位**：`integration/infrastructure/developmentAdapterStore.ts` 删除、原位置不留转出；两张表的语句只在 development-automation 的 infrastructure 里；integration 的组合函数
  以必填入参取工厂（无缺省）；bootstrap 的生产装配点交入 owner 实现；integration 的文件不再引用这两张表。
- **AC-2 账本**：4 条清偿，模块账本 6 → 2，`INITIAL_DEBT` 删 4 个哈希，`OPEN_SUCCESSORS` = `['RFC-294 S15']`；表归属门不放宽。
- **AC-3 行为**：两个引擎上，每个存储方法与 ACL identity 方法的语句（SQL、绑定值、次序）、返回值、错误（类、码、消息）与行变化同 HEAD（新守卫对拍内联的 HEAD 语句）；
  既有的双引擎行为套件（配置 HTTP、ACL 矩阵、运行器、目录）全部通过；新守卫进推送 PostgreSQL 门，句柄与撞库分类这些只在 PostgreSQL 上能分辨的判据每次推送都跑。
- **AC-4 门**：RFC-653 事务效应门的计数不变、发现为 0；RFC-662 错误码预言零漂移（`development-adapter-name-taken` 仍是两个 409 构造点）；模块分层门、R2、`rfc502`、
  `architecture:report --gates` 通过；development-automation 的 composition 无控制流。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
