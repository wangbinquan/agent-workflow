# RFC-732 code-capability 兼容岛并入 development-automation（RFC-294 W4-E8 收口）

- **状态**：Done（2026-12-22 立项，同日设计门通过；2026-12-23 实现门通过、落地。实现 `0c6f5235f`（搬迁）、`379b46b64`（清理）、`526444634`（折入实现门的发现）；门的记录见 design §7、§8，验证与 CI 见 §9）。依据：只读 subagent 的调研（Q1～Q9，`file:line` 逐条，整批搬迁在 scratch 副本里实做并两个引擎跑过用例）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：
  本 RFC 只动架构（目录、owner 约定、守卫与内部重复），按授权记为已批准，取舍由本会话裁定（design §0），可推翻；不关闭或收缩任何既有能力（§4）。设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/plan.md) plan 的 W4-E8（“capability template 写入与历史查询并入 development-automation 后删除该兼容岛”，2026-12-09 对账 F39 / R27：E8 只剩物理并入）；承接
  [RFC-609](../RFC-609-capability-template-owner-designated-adapter/proposal.md) design §5 记下的两条路。

## 1. 背景

RFC-304 的“代码能力”早已由数字员工取代（RFC-308～310），留下的两样东西仍在用：代码能力模板（HTTP、MCP、资源包与 ACL）和归档的代码历史查询（矩阵、工作项、交付、轮次、指标与重建索引的 CLI）。
它们住在 `modules/code-capability/`（64 个文件、7,281 行）——RFC-294 的 19 个物理模块里唯一不是目标上下文的一个。架构报告、表归属账本与操作 id 前缀早已把它算作 development-automation，余下的只是物理目录，
以及一条测试约定：表的持久化 owner 的首段必须等于模块目录名。

## 2. 目标

1. `modules/code-capability/` 消失：文件按 development-automation 的分层落到两个族目录（`capability-templates/`、`code-history/`），重复的入口合并；操作 id、HTTP、MCP、CLI、错误码、存储格式与表都不变。
2. 一个模块可以承载多个持久化 owner：`code-capability` 与 `code-capability/history` 两个标签原样保留、对新表关闭，契约摘要不变，不需要 schema 历史版本。
3. 守卫不丢牙齿：靠目录名找到兼容岛的守卫改为找两个族；新增一条防止目录回来、防止往旧标签下加表的守卫。
4. 收掉并入之后同一模块里的重复与没有生产读者的导出，对外不可见。

## 3. 非目标

- 调研列出的五件产品事项都不动，保持今天的样子，等用户回答：七个没有前端调用方的 `/api/code/*` 读端点、四个没有页面挂载的前端文件、六个修复链接里四个指向不存在的页面、`repo_capability_config` 没有写者、
  仓库地址属于哪个代码平台有两份判断（结论会不同）。
- 改持久化 owner 的字符串；前端改动；API、schema 与存储格式的变化。
- 安全相关的任何内容。

## 4. 能力影响清单

没有关闭或收缩任何既有能力，也没有用户可见的变化。

## 5. 用户故事

- 作为维护者：数字员工与它的能力模板、代码历史在同一个模块里，找代码不再要知道“兼容岛”这段历史。
- 作为用户：模板、矩阵、工作项、交付、指标、资源包与 CLI 的结果逐字节相同；升级与降级不受影响。

## 6. 验收标准

- **AC-1**：`modules/code-capability/` 不存在，生产 import 不再解析到它；模块数 18，全部是目标上下文（守卫，带负对照）。
- **AC-2**：两个持久化标签恰好是今天的 2 + 12 张表并归 development-automation；契约摘要与改动前相同，`schema-history.ts --check` 通过，不新增历史版本、种子或映射预言。
- **AC-3**：对外的标识（操作 id、路径、MCP 种类、权限、错误码、CLI、存储格式）逐字相同；两个引擎的行为用例只改 import 路径与随清理改名、迁走的符号，只测已删代码的用例删除，其余断言不变。
- **AC-4**：兼容岛原有的隔离（与 integration、source-control 互不 import，别的模块不读它的表）在两个族上继续被守卫抓到（植入违规的前后对照）；例外只有 design §0 第 5 条列出的两类，都是并入之后才成立的允许边。
