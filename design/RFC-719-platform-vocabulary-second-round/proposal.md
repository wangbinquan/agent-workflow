# RFC-719 platform 去业务词汇第二轮（第一步）：platform 侧与可判定的退出门（RFC-294 S21）

- **状态**：Done（2026-12-18；实现 `85558fb97`，CI 修复 `ce945273f`）。Draft 时的记载：Draft（2026-12-18）。调研完成（只读 subagent，origin/main `70348108`；读码与实测分开标注，SQLite）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：
  按授权记为已批准，取舍由本会话裁定（design §0），可推翻；本 RFC 不关闭或收缩任何既有能力（§4）。设计门与实现门由本会话派生的只读 subagent 执行，只审功能；设计门 2026-12-18 通过（无 blocking，应改已折入 design §0，记录见 design §6）。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S21（[review-2026-12-09](../RFC-294-backend-layered-target-architecture/review-2026-12-09.md) F41 / R28）。
  来源是 S18 各步 design §3 的余项：[RFC-670](../RFC-670-route-declared-operation-ids/proposal.md)（兼容 id、development-automation 的操作引用）、[RFC-671](../RFC-671-tasks-list-topic-websocket-exit/proposal.md)（撤销原因、员工案例受众）、
  [RFC-672](../RFC-672-mcp-tools-owner-contributions/proposal.md)（apiDocs 的 `tasks`、development-automation 的 MCP 工具）。S21 的第二步（员工案例成员归 digital-employee）另立 RFC-720。

## 1. 背景（调研于 `70348108` 的代码与实测）

- **apiDocs 自己拼 `tasks` 行**：`platform/operations/apiDocs.ts` 按 MCP 资源种类列授权矩阵，再写死补一行 `tasks`（带解释注释），REST 示例写死 `/api/tasks`。
- **WebSocket 的撤销原因词表在 platform**：`platform/websocket/revalidation.ts` 列着 10 个原因——identity-access 的 4 个、资源 ACL 变化（resource-catalog）、任务成员变化（collaboration）、传输自己的账号围栏 `authority-changed`，
  另有 3 个在生产代码里没有任何产生者；`connections.ts` 按原因字符串决定给存活的连接发哪种控制帧。前端只看帧的 `type` 与关闭码，从不读原因字符串（实测）。
- **development-automation 的入站代码放在 `infrastructure/`**：图设计路由、它的操作引用与 MCP 工具在 `infrastructure/http`、`infrastructure/mcp`，别的模块都在 `inbound/`；移动的前提是先把路由依赖的句柄类型从 composition 移到 `application/ports`（RFC-436 已记）。
- **23 个兼容操作 id 的前缀不是它的路由 owner**：13 个 `collaboration.*` 分属 task-execution（8 个工作组房间）与 knowledge-evolution（5 个融合）；5 个 `scheduled-task.*`（integration）与 5 个 `capability-catalog.*`（code-capability）前缀与模块名不同。
  这些 id 只在进程内的操作目录里出现——不在 MCP 输出、API 文档、审计行、错误响应、持久化数据或前端里（实测）。
- **S21 写下的退出门不可判定**：“platform 不出现资源种类与业务原因的字面量”——platform 全目录有 135 个文件含业务词，约八成是冻结的迁移历史与 schema 合同（实测）；RFC-294 design §12 已写明 S21 的字面量检查只覆盖列出的泄漏形态。
  在 S21 点名的三个目录（`platform/operations`、`platform/websocket`、`platform/mcp`）里，原型守卫恰好找到 17 处（另有 3 处传输自己的 `authority-changed`，允许），正是上面几项，零误报（实测）。

## 2. 目标

1. apiDocs 不再有 `tasks` 分支与注释：矩阵行由各 owner 贡献的 MCP 资源种类与共享的授权矩阵推出；REST 示例的路径由 task-execution 经装配交入。`GET /api/docs/api` 的输出逐字节不变。
2. WebSocket 撤销：platform 只留机制类型（一次撤销 = 日志标签 + 可选的控制帧与送达失败时的处理）；资源 ACL 与任务成员的撤销由各自 owner 定义、bootstrap 交入；identity-access 不改；删去 3 个没有产生者的原因。帧、关闭码、关闭原因与日志标签逐个不变。
3. development-automation 的三个入站文件移到 `inbound/`（路由依赖的类型先移到 `application/ports`），原位置不留转出；线上不变。
4. 操作 id 的前缀各归一个模块：13 个跨 owner 的 `collaboration.*` 兼容 id 改为其 owner 的前缀；`scheduled-task`、`capability-catalog` 登记为 integration 与 code-capability 的前缀；前缀登记表进守卫。
5. 可判定的退出门：新守卫扫描三个目录的代码字面量与声明名（不扫注释），对照手写词表，带负对照，并检查上面各项“迁出、原位置不留转出”；RFC-294 plan §3 S21 的退出门按 plan §0 第 12 条改写，
   `platform/http`、`platform/errors` 里同类的业务字面量按 §0 第 13 条逐条记 owner（这些文件归 W9-C2 等后继）。

## 3. 非目标

- 员工案例的受众计算与成员规则归 digital-employee：S21 第二步（RFC-720）。
- `platform/http`、`platform/errors` 的业务字面量（W9-C2 要改的文件，避让）；platform 其余目录里的迁移历史与 schema 合同。
- 任何对外可见的变化：HTTP、MCP、WebSocket 的请求、响应与帧，错误码，日志标签。

## 4. 能力影响清单（CLAUDE.md RFC 工作流第 7 条）

无。逐项核对（实测，调研 §2–§3）：`/api/docs/api` 三种角色的输出字节、MCP 的 `tools/list` / `describe_*` / 调用、每个撤销原因下的帧与关闭码和原因、错误码都不变；
改名的 13 个兼容 id 只在进程内的操作目录里可见；日志标签保持原字符串。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`GET /api/docs/api`（user / manager / admin）、MCP `tools/list` 与 `describe_*` 的输出与改动前逐字节相同（手写预言，改动之前在 HEAD 上跑绿）。
- **AC-2**：每个撤销原因下，存活连接收到的控制帧、凭据失效时的关闭码与原因、送达失败时的关闭、日志标签与改动前相同（行为矩阵）。
- **AC-3**：三个目录里没有词表里的字面量与声明名（守卫，带负对照）；development-automation 的路由、操作引用与工具在 `inbound/`，`infrastructure/{http,mcp}` 里不再有；`revalidation.ts` 没有原因联合类型，`connections.ts` 不再转出它；`apiDocs.ts` 没有 `tasks`。
- **AC-4**：每个操作 id 的前缀只属于一个声明模块（守卫）；改名的 13 个 id 的路由、MCP 工具与权限行为照旧（对拍）。
- **AC-5**：RFC-294 plan §3 S21 的退出门是可判定规则；`platform/http`、`platform/errors` 的遗留各有 owner 记录。
