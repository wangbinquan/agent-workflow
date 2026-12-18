# RFC-719 技术设计：platform 去业务词汇第二轮（第一步）

路径相对 `packages/backend/src`，另注明的除外；行号读于 `70348108`。调研：只读 subagent 的报告与探针（会话 scratch `w9s21/`：词汇普查、操作引用、身份预言、退出门原型），本文只取结论与依据。

## 0. 本次裁定（按用户 2026-12-04 授权）

1. **apiDocs 的矩阵行由数据推出，不开新的贡献接缝**：行 = 各 owner 贡献的 MCP 资源种类里属于共享授权矩阵（`packages/shared/src/schemas/permission.ts` 的 `MATRIX_RESOURCES`）的那些（按种类顺序），再接矩阵里没有 MCP 种类的资源（按矩阵顺序）。
   今天后一部分恰好是 `[tasks]`（实测），输出逐字节不变；`tasks` 分支与注释消失，规则本身就是原注释的道理（“令牌能持有的权限，列表就要列出”）。
   不取“task-execution 贡献一行”的新接缝：那一行已经在共享矩阵里，再开接缝是重复的事实来源。矩阵的主人是共享的权限合同，MCP 种类的主人是各 owner——platform 只做机制。
2. **REST 示例的路径由 task-execution 交入**：task-execution 的 composition 交出 `TASK_OPERATION_REFS.taskList.path`（今天 `/api/tasks`，`modules/task-execution/inbound/http/operationRefs.ts:16-20`），
   bootstrap 放进 `documentation` 依赖（`bootstrap/daemonHttpComposition.ts:559`），`clientSnippets` 收参数。不动 `server.ts`（它按 `Parameters<typeof mountWellKnownRoutes>[1]` 取类型）。
3. **WebSocket 撤销只留机制**：`platform/websocket/revalidation.ts` 定义 `RevalidationTrigger`（`reason`：日志标签；可选 `notice`：存活连接收到的控制帧，以及送达失败时关闭还是忽略）；
   `revoked` / `revokedAndWait` 收触发而不是原因字符串，方法名不变（23 个用 `tests/helpers/webSocketRevalidation.ts` 的用例照常编译）。
   resource-catalog 的 composition 交出资源 ACL 的触发（帧 `resource-acl.changed`、送达失败忽略；目录与定时任务的 ACL 写都用它），collaboration 交出任务成员的触发（无帧），bootstrap 交入；
   identity-access 不改（它的 4 个标签已归它，`application/ports/authPersistence.ts:140-149`，bootstrap 包成触发）；删去 3 个没有产生者的原因与 `connections.ts:40` 的转出。
   **`authority-changed` 留在 platform**：它是传输自己的账号围栏（`platform/websocket/ports.ts`、`registry.ts:418-434`），帧 `authority.changed` 属传输词汇（RFC-671 已允许 `authority`）；移到 identity-access 要改它的 composition，
   会接下 RFC-698 未结的运行时断言（RFC-294 plan S20 2026-12-16 段），不取。owner 只能经 composition 交出结构性的值（resource-catalog、collaboration 不得引用 `platform/websocket/revalidation`，RFC-649 ②）。
4. **development-automation 的入站文件进 `inbound/`**：先在 `application/ports` 定义图设计路由用到的句柄接口（路由调用的 `graph.…` 成员，约 28 个路径），`GraphDevelopment` 结构性满足；
   `infrastructure/http/{graphDesignRoutes,operationRefs}.ts` → `inbound/http/`，`infrastructure/mcp/graphLimitationTools.ts` → `inbound/mcp/`；composition 照旧挂载（composition → 自己的 inbound 是允许的边），原位置不留文件。
5. **操作 id 前缀各归一个模块**：守卫带一张前缀登记表（前缀 → 声明它的模块），每个 id 的前缀必须登记且属于声明它的模块。13 个跨 owner 的 `collaboration.*` 兼容 id 改名：工作组房间的 8 个 → `task-execution.*`，融合的 5 个 → `knowledge-evolution.*`（名字其余部分不变）；
   `scheduled-task` 登记给 integration、`capability-catalog` 登记给 code-capability（与 resource-catalog 的 `<kind>-catalog` 描述符前缀同类）。这些 id 只在进程内可见（调研 §2.4 逐面实测），改名不是能力变化；描述符 id 可能出现在 422 的错误消息里，不改。
   随改的预言只动这 13 行：RFC-670 冻结的行、RFC-678 的用例、RFC-672 夹具里这 13 个工具的分派摘要。
6. **退出门是一个新守卫**（`tests/architecture/rfc719-platform-business-vocabulary-boundary.test.ts`，进 `architecture/guard-manifest.json`：`mechanism: 'ast'`、`assertsAbsence: true`、`negativeFixture: true`，扫全仓定位置时 `corpusScanner: true`）：
   - 范围：`platform/operations/**`、`platform/websocket/**`、`platform/mcp/**`，各带精确的文件清单见证；
   - 位置：字符串字面量（含模板片段）、字面量类型与对象键、声明名（变量、函数、类型、成员、参数）；**不扫注释**（S18 与 RFC-317 的先例），另对 `apiDocs.ts` 单独断言原 `tasks` 注释已删；
   - 词表（手写，按 `-_.:/` 与驼峰切词匹配）：资源种类与单数（agents/agent、skills/skill、mcps、plugins/plugin、workflows/workflow、workgroups/workgroup、capability-templates、tasks/task、scheduled-tasks、repos/repo、repo-groups、repository、memory/memories）、
     业务名词（employee(s)、employee-case、digital-employee、fusion(s)、node-run(s)、review(s)、clarify、question(s)、mission(s)、intent(s)、webhook(s)）、归 owner 的撤销原因、`/api/<段>` 路径（`/api/mcp` 除外）；
     允许并写明理由：`agent-workflow`（产品与服务名）、`mcp`（传输）、`authority-changed` / `authority.changed`（传输的账号围栏，第 3 条）；词表须覆盖 `MATRIX_RESOURCES` 与 RFC-672 夹具的种类（守卫自查）；
   - 负对照：`'tasks'`、`` `tasks:${verb}` ``、`` `curl ${base}/api/tasks` ``、`reason === 'resource-acl-changed'`、`type R = 'task-members-changed'`、`const taskVerbs`、`{ 'repo-groups': 1 }` 必须被抓；`'agent-workflow'`、`'/api/mcp'`、只在注释里的提及、`{ type: 'authority.changed' }` 必须不报；
   - “迁出、原位置不留转出”：`connections.ts` 不转出原因类型、`revalidation.ts` 不声明原因联合、owner 的触发只定义在其 composition 并由 bootstrap 交入、`apiDocs.ts` 没有 `tasks`、
     `modules/development-automation/infrastructure/{http,mcp}` 没有路由 / 引用 / 工具、每个操作 id 满足前缀登记表。
7. **RFC-294 plan §3 S21 的退出门改写**（plan §0 第 12 条）：由“platform 不出现……”改为第 6 条的三个目录与词表；`platform/http`（`EXEMPT_MOUNTS` 里的 `/api/tasks/:id`、`task-multipart-*` 错误码）与
   `platform/errors`（`illegal-node-run-transition`〔TP-10〕、`staleConflictError` 的资源联合、`SkillQuarantinedError`）里的同类字面量按 §0 第 13 条逐条记 owner：W9-C2（它要改这些文件），之后 task-execution / resource-catalog。

## 1. 盘点（调研 §1–§2，实测）

| 项                     | 今天                                                                                                                   | 消费者                                                               | 去向                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------- |
| apiDocs 矩阵           | `apiDocs.ts:122-142`（种类循环 + 写死 `tasks`，注释 `:127-129`）                                                       | 只有 `system-operations/inbound/http/docsRoutes.ts`                  | 第 0 条第 1 项             |
| REST 示例              | `apiDocs.ts:231` `${base}/api/tasks`                                                                                   | 同上                                                                 | 第 0 条第 2 项             |
| 撤销原因               | `revalidation.ts:8-18`（10 个）；`connections.ts:124-154` 按原因选帧                                                   | 日志字段、两种控制帧                                                 | 第 0 条第 3 项             |
| 没有产生者的原因       | `identity-deleted`、`user-patched`、`user-disabled`                                                                    | 只有用例                                                             | 删除（用例改用存活的原因） |
| development-automation | `infrastructure/http/graphDesignRoutes.ts`（641 行）、`operationRefs.ts`、`infrastructure/mcp/graphLimitationTools.ts` | `composition/graphDevelopment.ts:44,234-240`、`composition/mcp.ts:3` | 第 0 条第 4 项             |
| 兼容 id                | task-execution 8、knowledge-evolution 5（`collaboration.*`）；integration 5、code-capability 5                         | 进程内操作目录、RFC-670/678/672 的预言                               | 第 0 条第 5 项             |

今天的输出（实测，身份预言的输入）：`/api/docs/api` 各角色的行序（user：agents, skills, mcps, plugins, workflows, workgroups, scheduled-tasks, capability-templates, memory, tasks；manager / admin 在 scheduled-tasks 之后多 repos）、
`tasks` 的动词（user / manager `[update, execute]`，admin `[update, delete, execute]`）、端点数 416 / 429 / 436、工具 54、资源种类 11、`alwaysGranted` 22、四段客户端片段（curl 行以 `http://host:7777/api/tasks` 结尾）；
WebSocket 行为矩阵：存活连接只在 `resource-acl-changed`（`{"type":"resource-acl.changed"}`）与 `authority-changed`（`{"type":"authority.changed","revision":…}`）时收到帧，凭据失效一律 `4401 auth-revoked`，权限帧送达失败 `4401 authority-notification-dropped` / `-failed`；
日志 `ws-revalidate reason=<标签> scanned=… closedAuth=…`。

## 2. 设计

- **apiDocs**（platform/operations）：`buildApiDocs` 的行由 `allOperationResources()` 的种类（按顺序，筛 `MATRIX_RESOURCES`）接 `MATRIX_RESOURCES` 里未覆盖的资源（按矩阵顺序）组成；`documentation` 依赖多一个 `restExamplePath`，`clientSnippets(baseUrl, placeholder, restExamplePath)`。
  task-execution 的 composition 交出示例路径（新导出，今天 `composition/mcp.ts:7` 只转出工作组的引用）。
- **WebSocket**（platform/websocket）：`RevalidationTrigger` / `RevalidationNotice` 两个机制类型；`connections.ts` 由触发的 `notice` 决定帧与送达失败的处理，`authority-changed` 的帧与关闭仍是传输自己的；
  resource-catalog、collaboration 各在 composition 定义一个无状态的触发常量（单例普查要求冻结、无可变状态），bootstrap（`daemonApplication.ts:553,619`、`daemonModules/scheduledTasks.ts:39`）交入；identity-access 的 `notify` 不改（`docs-implementation-parity` 读 `notify('session-revoked')` 原文）。
- **development-automation**：`application/ports/graphDesignRoutes.ts`（名暂定）定义路由用到的接口；三个文件按第 0 条第 4 项移动；RFC-672 守卫对 `ownerMcpDir` 的特例删去。
- **兼容 id**：两份 `operationRefs.ts` 改 13 个字符串；前缀登记表在守卫里。
- **守卫与账本**：新守卫（第 0 条第 6 项）；`guard-manifest.json`；RFC-668 / 669 / 671 的“platform/websocket 6 个文件”见证不变（不新增文件）；RFC-649 的引用规则与端口调用形状；RFC-639；RFC-670 冻结行与 ② 引用文件规则；RFC-672 夹具与 `ownerMcpDir`；
  RFC-344 操作目录（`:764-779`、`:793-800`）；`route-error-code-coverage`（`:87-89`）；RFC-441 对 apiDocs 位置的锁；单例普查（新常量）；RFC-317 运行时派生能力守卫的 `inbound/` 枚举（数目不变）。

## 3. 测试策略

- **身份预言（手写，改动之前在 HEAD 上跑绿）**：`/api/docs/api` 三种角色的完整字节与 sha256、MCP `tools/list` 与 `describe_*` 的输出、WebSocket 行为矩阵（每个原因 × 凭据存活 / 失效 × 送达成功 / 丢弃 / 失败 → 帧、关闭码与原因、日志标签）、操作目录里 23 个兼容 id 以外的条目不变。
- **改名对拍**：改名的 13 个 id 的路由、MCP 工具（`list_pending_gates`、7 个房间工具、5 个融合工具）的分派与权限照旧；RFC-670 / 678 / 672 只改这 13 行。
- **守卫**：负对照与中性对照（第 0 条第 6 项）；词表覆盖自查；位置检查各配一个“放回原处就红”的对照。
- **用例迁移**：用到 3 个死原因的用例（`rfc212-revalidation-*`、`rfc312-impl-gate-fixes`、`rfc649-*`）改用存活的原因或触发，断言意图不变。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`tests/architecture/` 全目录、守卫清单的全部守卫；WebSocket 与操作目录的共享进程检查（不加 `--isolate`）。

## 4. RFC-294 演进

落在 platform（operations / websocket / mcp 只剩机制）与各 owner 的 composition / inbound；本 RFC 是 S21 的第一步，收 S18 的 RFC-670 / 671 / 672 在 platform 一侧的余项与 RFC-436 记下的 development-automation 入站位置。
留下：S21 第二步（员工案例成员，RFC-720）；`platform/http`、`platform/errors` 的业务字面量（W9-C2 及之后的 owner）；描述符 id 的改名仍随各自的描述符切换。

## 5. 偏离与余项

- 退出门只覆盖三个目录与列出的形态（RFC-294 design §12 已如此写），不是“platform 全目录无业务词”；全目录的普查结果（135 个文件、约八成为冻结的历史与合同）记在调研里，不作门。
- 守卫不扫注释；`apiDocs.ts` 的原注释单独断言已删。
