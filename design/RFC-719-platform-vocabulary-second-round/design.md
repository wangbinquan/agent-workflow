# RFC-719 技术设计：platform 去业务词汇第二轮（第一步）

路径相对 `packages/backend/src`，另注明的除外；行号读于 `70348108`。调研：只读 subagent 的报告与探针（会话 scratch `w9s21/`：词汇普查、操作引用、身份预言、退出门原型），本文只取结论与依据。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门 2026-12-18 的结论已折入，§6）

1. **apiDocs 的矩阵行由数据推出，不开新的贡献接缝**：行 = 各 owner 贡献的 MCP 资源种类里属于共享授权矩阵（`packages/shared/src/schemas/permission.ts` 的 `MATRIX_RESOURCES`）的那些（按种类顺序），再接矩阵里没有 MCP 种类的资源（按矩阵顺序）。
   今天后一部分恰好是 `[tasks]`（实测），输出逐字节不变；`tasks` 分支与注释消失，规则本身就是原注释的道理（“令牌能持有的权限，列表就要列出”）。
   不取“task-execution 贡献一行”的新接缝：那一行已经在共享矩阵里，再开接缝是重复的事实来源。矩阵的主人是共享的权限合同，MCP 种类的主人是各 owner——platform 只做机制。
2. **REST 示例的路径由 task-execution 交入**：task-execution 的 composition 交出 `TASK_OPERATION_REFS.taskList.path`（今天 `/api/tasks`，`modules/task-execution/inbound/http/operationRefs.ts:16-20`），
   bootstrap 放进 `documentation` 依赖（`bootstrap/daemonHttpComposition.ts:559`），字段加在共享的 `DocumentationRouteDependencies` 上（`server.ts` 按 `Parameters<typeof mountWellKnownRoutes>[1]` 取类型，所以不动它）；
   `clientSnippets(baseUrl, restExamplePath, tokenPlaceholder?)`（缺省参数放最后）。task-execution 的 `composition/mcp.ts` 转出 `TASK_OPERATION_REFS`（RFC-672 ③ 允许这类转出），bootstrap 取 `.taskList.path`；
   随改：`tests/rfc370-route-configuration-query.test.ts`、`tests/helpers/productionPerformanceApplication.ts` 构造 `documentation` 的地方。
3. **WebSocket 撤销只留机制**：`platform/websocket/revalidation.ts` 定义 `RevalidationTrigger`（`reason`：日志标签；可选 `notice`：存活连接收到的控制帧，以及送达失败时关闭还是忽略）；
   `revoked` / `revokedAndWait` 收触发而不是原因字符串，方法名不变（23 个用 `tests/helpers/webSocketRevalidation.ts` 的用例照常编译）。
   resource-catalog 的 composition 交出资源 ACL 的触发（帧 `resource-acl.changed`、送达失败忽略；目录与定时任务的 ACL 写都用它），collaboration 交出任务成员的触发（无帧），bootstrap 交入；
   identity-access 不改（它的 4 个标签已归它，`application/ports/authPersistence.ts:140-149`，bootstrap 包成触发）；删去 3 个没有产生者的原因与 `connections.ts:40` 的转出。
   **`authority-changed` 留在 platform**：它是传输自己的账号围栏（`platform/websocket/ports.ts`、`registry.ts:418-434`），帧 `authority.changed` 属传输词汇（RFC-671 已允许 `authority`）；移到 identity-access 要改它的 composition，
   会接下 RFC-698 未结的运行时断言（RFC-294 plan S20 2026-12-16 段），不取。owner 只能经 composition 交出结构性的值（resource-catalog、collaboration 不得引用 `platform/websocket/revalidation`，RFC-649 ②）：
   resource-catalog 的触发在 `composition/resourceAcl.ts`，collaboration 的在 `composition.ts`；`connections.ts` 导出传输自己的触发 `AUTHORITY_REVALIDATION`（公开的 `revalidateAll` 由用例驱动权限一遍，要能拿到它）。
   端口签名变了的用例不止用死原因的那几个：`rfc212-revalidation-behavior`（含 T6 写面棘轮——它钉的是 bootstrap 里带原因字面量的调用文本，改为钉触发名）、`rfc212-revalidation-infrastructure`、`rfc312-impl-gate-fixes`、
   `rfc349-websocket-provider`、`rfc370-websocket-authentication-adapter`、`rfc649`；用到死原因的改走生产路径（`user-patched` → 定向的权限一遍、`user-disabled` → `sessions-revoked-bulk`，其余 → `pat-revoked` / `session-revoked`）。
4. **development-automation 的入站文件进 `inbound/`**：先在 `application/ports/graphDesignRoutes.ts` 定义图设计路由用到的句柄接口（6 个 application 工厂上的 `Pick`，29 个成员路径），`GraphDevelopment` 结构性满足；
   `infrastructure/http/{graphDesignRoutes,operationRefs}.ts` → `inbound/http/`，`infrastructure/mcp/graphLimitationTools.ts` → `inbound/mcp/`；composition 照旧挂载（composition → 自己的 inbound 是允许的边），原位置不留文件。
   **另锁“inbound 不取任何 composition”**（类型与值都不行；今天 0 处）：这是本条的前提，没有它把 `GraphDevelopment` 类型引回 inbound 没有守卫发现（RFC-310 只禁 inbound 取 infrastructure 与 db）。
5. **操作 id 前缀各归一个模块**：前缀登记表 19 项（`tests/architecture/operationIdPrefixes.ts`）：各模块名，`<kind>-catalog` ×6 → resource-catalog，`scheduled-task` → integration，`capability-catalog` → code-capability，`legacy-http` → platform/operations（路由派生），`mcp` → platform/mcp；
   RFC-346 的别名（system-operations 声明的 `legacy-http.*`，保留退役的派生 id）是写明的例外。规则分两半——**静态**：id 的字面量、模板头与同文件 `const` 拼出的模板头写在哪个模块，前缀就得登记给那个模块（今天有 30 个 development-automation 描述符由 `` const prefix = `development-automation` `` 拼出，
   19 个 resource-catalog 描述符写在 `getId:` / `updateId:` 字段或数组里）；**运行期**：组合好的操作目录里每个 id 的前缀都已登记，登记表里没有用不到的项（在身份预言里跑，需要组合的应用）。
   13 个跨 owner 的 `collaboration.*` 兼容 id 改名：工作组房间的 8 个 → `task-execution.*`，融合的 5 个 → `knowledge-evolution.*`（名字其余部分不变）；
   `scheduled-task` 登记给 integration、`capability-catalog` 登记给 code-capability（与 resource-catalog 的 `<kind>-catalog` 描述符前缀同类）。这些 id 只在进程内可见（调研 §2.4 逐面实测），改名不是能力变化；描述符 id 可能出现在 422 的错误消息里，不改。
   随改的预言：RFC-670 冻结的行、RFC-672 夹具里这 13 个工具的分派摘要与 `projection.tools`（工具投影内嵌绑定的 id）、RFC-678 的 `HEAD_MCP_ROWS`（7 个分派摘要）与 `HEAD_REFS` / `HEAD_ROUTES` 里的 id——都只因这 13 个 id 变。
6. **退出门是一个新守卫**（`tests/architecture/rfc719-platform-business-vocabulary-boundary.test.ts`，进 `architecture/guard-manifest.json`：`mechanism: 'ast'`、`assertsAbsence: true`、`negativeFixture: true`，扫全仓定位置时 `corpusScanner: true`）：
   - 范围：`platform/operations/**`、`platform/websocket/**`、`platform/mcp/**`，各带精确的文件清单见证；
   - 位置：字符串字面量（含模板片段）、字面量类型与对象键、声明名（变量、函数、类型、成员、参数、对象标识符键、绑定名、导入导出说明符、类型参数、枚举成员）；**不扫注释**（S18 与 RFC-317 的先例），另对 `apiDocs.ts` 单独断言原 `tasks` 注释已删；
   - 词表（手写，按 `-_.:/` 与驼峰切词匹配）：资源种类与单数（agents/agent、skills/skill、mcps、plugins/plugin、workflows/workflow、workgroups/workgroup、capability-templates、tasks/task、scheduled-tasks、repos/repo、repo-groups、repository、memory/memories）、
     业务名词（employee(s)、employee-case、digital-employee、fusion(s)、node-run(s)、review(s)、clarify、question(s)、mission(s)、intent(s)、webhook(s)）、归 owner 的撤销原因、`/api/<段>` 路径（`/api/mcp` 除外）；
     允许并写明理由：`agent-workflow`（产品与服务名）、`mcp`（传输）、`authority-changed` / `authority.changed`（传输的账号围栏，第 3 条）、`in-memory`（机制词）；词表须覆盖 `MATRIX_RESOURCES` 与 RFC-672 夹具的种类（守卫自查）；
   - 负对照：`'tasks'`、`` `tasks:${verb}` ``、`` `curl ${base}/api/tasks` ``、`reason === 'resource-acl-changed'`、`type R = 'task-members-changed'`、`const taskVerbs`、`{ 'repo-groups': 1 }` 必须被抓；`'agent-workflow'`、`'/api/mcp'`、只在注释里的提及、`{ type: 'authority.changed' }` 必须不报；
   - “迁出、原位置不留转出”：`connections.ts` 不转出原因类型、`revalidation.ts` 不声明原因联合、owner 的触发只定义在其 composition 并由 bootstrap 交入、`apiDocs.ts` 没有 `tasks`、
     `modules/development-automation/infrastructure/{http,mcp}` 没有路由 / 引用 / 工具、`modules/*/inbound/**` 不取 composition、每个操作 id 满足前缀登记表（静态一半；运行期一半见第 5 条）。
   - 今天（`70348108` / `c8fdfeed2`）守卫在三个目录里报 17 处（apiDocs 6、websocket 11）与 3 处允许的 `authority-changed`，正是 S21 的各项；改完 0 处。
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

- **apiDocs**（platform/operations）：`buildApiDocs` 的行由 `allOperationResources()` 的种类（按顺序，筛 `MATRIX_RESOURCES`）接 `MATRIX_RESOURCES` 里未覆盖的资源（按矩阵顺序）组成；`documentation` 依赖多一个 `restExamplePath`，`clientSnippets(baseUrl, restExamplePath, tokenPlaceholder?)`。
  task-execution 的 composition 交出示例路径（新导出，今天 `composition/mcp.ts:7` 只转出工作组的引用）。
- **WebSocket**（platform/websocket）：`RevalidationTrigger` / `RevalidationNotice` 两个机制类型；`connections.ts` 由触发的 `notice` 决定帧与送达失败的处理，`authority-changed` 的帧与关闭仍是传输自己的；
  resource-catalog、collaboration 各在 composition 定义一个无状态的触发常量（单例普查要求冻结、无可变状态），bootstrap（`daemonApplication.ts:553,619`、`daemonModules/scheduledTasks.ts:39`）交入；identity-access 的 `notify` 不改（`docs-implementation-parity` 读 `notify('session-revoked')` 原文）。
- **development-automation**：`application/ports/graphDesignRoutes.ts`（名暂定）定义路由用到的接口；三个文件按第 0 条第 4 项移动；RFC-672 守卫对 `ownerMcpDir` 的特例删去。
- **兼容 id**：两份 `operationRefs.ts` 改 13 个字符串；前缀登记表在守卫里。
- **守卫与账本**：新守卫（第 0 条第 6 项）与前缀登记表助手；`guard-manifest.json`；共享池重新同步（`bun run sync:backend-pool`：守卫进只读池与语料簇、身份预言进应用池）；RFC-668 / 669 / 671 的“platform/websocket 6 个文件”见证不变（不新增文件）；RFC-649 的引用规则与端口调用形状；RFC-639；RFC-670 冻结行与 ② 引用文件规则；RFC-672 夹具与 `ownerMcpDir`；
  RFC-344 操作目录（`:764-779`、`:793-800`）；`route-error-code-coverage`（`:87-89`）；RFC-441 对 apiDocs 位置的锁；单例普查（新常量）；RFC-317 运行时派生能力守卫的 `inbound/` 枚举（工具文件移进 `inbound/`，95 → 96，下限 31）。

## 3. 测试策略

- **身份预言（手写，改动之前在 HEAD 上跑绿）**：`/api/docs/api` 三种角色的矩阵行与动词、客户端片段与 `mcp` 一段；WebSocket 行为矩阵（每个标签 × 凭据存活 / 失效 × 送达成功 / 丢弃 / 失败 → 帧、关闭码与原因、日志标签）与三个端口方法；改名的 13 个 id 的路由与工具；前缀登记表的运行期一半。MCP `tools/list` 与 `describe_*` 由 RFC-672 的夹具钉住（摘要不变）。文档的端点、工具与资源种类清单和描述符目录没有用例逐字钉（本 RFC 不碰它们，实现门的探针在两个引擎上逐字节相同；实现门 nit 4 更正此前“完整字节与 sha256、整个目录”的写法）。
- **改名对拍**：改名的 13 个 id 的路由、MCP 工具（`list_pending_gates`、7 个房间工具、5 个融合工具）的分派与权限照旧；RFC-670 / 678 / 672 只因这 13 个 id 变（第 0 条第 5 项的清单）。
- **只在静态上锁住的两处**（设计门 N6）：定时任务 ACL 写发出的帧补行为用例（`rfc380-owned-resource-acl` 里组合应用、改定时任务的授权、看存活连接收到 `resource-acl.changed`）；identity-access 标签的包装由守卫的精确调用文本钉住（RFC-212 的 T6 不含这一处，实现门 nit 5 更正），另补行为用例：注销会话之后存活的连接被重新解析、不收控制帧（`rfc380-owned-resource-acl`，以“这一遍解冻了这条连接”为因果屏障）。
- **守卫**：负对照与中性对照（第 0 条第 6 项）；词表覆盖自查；位置检查各配一个“放回原处就红”的对照。
- **用例迁移**：用到 3 个死原因的用例（`rfc212-revalidation-*`、`rfc312-impl-gate-fixes`、`rfc649-*`）改用存活的原因或触发，断言意图不变。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`tests/architecture/` 全目录、守卫清单的全部守卫；WebSocket 与操作目录的共享进程检查（不加 `--isolate`）。

## 4. RFC-294 演进

落在 platform（operations / websocket / mcp 只剩机制）与各 owner 的 composition / inbound；本 RFC 是 S21 的第一步，收 S18 的 RFC-670 / 671 / 672 在 platform 一侧的余项与 RFC-436 记下的 development-automation 入站位置。
留下：S21 第二步（员工案例成员，RFC-720）；`platform/http`、`platform/errors` 的业务字面量（W9-C2 及之后的 owner）；描述符 id 的改名仍随各自的描述符切换。

## 5. 偏离与余项

- 退出门只覆盖三个目录与列出的形态（RFC-294 design §12 已如此写），不是“platform 全目录无业务词”；全目录的普查结果（135 个文件、约八成为冻结的历史与合同）记在调研里，不作门。
- 守卫不扫注释；`apiDocs.ts` 的原注释单独断言已删。
- 前缀规则的两半有边界（实现门 nit 7）：静态一半只解析字面量、模板头与同文件 `const` 头；运行期一半只查前缀已登记，不查是谁声明的——一个模块经导入的常量拼出别的 owner 已登记的前缀能同时过两半（今天没有）。
- 去掉 kind 行对矩阵的过滤今天是等价变异（没有可授权的 `repo-groups:*`）；`import()` 式的类型引用与动态导入由守卫按全部引用形式查（实现门 nit 2 之后），ESLint 的 `consistent-type-imports` 另挡类型位置的 `import()`。

## 6. 设计门（2026-12-18，本会话派生的只读 subagent，只审功能）

在 `c8fdfeed2` 的 scratch 副本里实现了全部设计（41 个文件，+1,748 / −243），补丁在 `c8fdfeed2` 上干净地应用；结论**通过（有应改，无 blocking）**，应改都是设计文字，均已按上文改定：

- **S1** 前缀规则按原文不可判定：49 个 id 不是写在 id 位置的字面量（模板拼出、字段与数组里），348 个路由派生 id 由 platform 铸造，4 个别名是 system-operations 声明的 `legacy-http.*` → 19 项登记表、别名例外、静态 + 运行期两半（第 0 条第 5 项）；
  变异 M25（把 development-automation 的 `const prefix` 改成别的模块名）在只看静态的检查下存活，补同文件 `const` 头的解析后被抓。
- **S2** 随改的预言清单不全（RFC-672 `projection.tools`、RFC-678 三处）→ 补齐；**S3** 第 0 条第 4 项的前提没有锁（M22 存活）→ 加“inbound 不取 composition”；**S4** 端口签名变化波及的用例、`restExamplePath` 波及的两处、共享池同步 → 补齐。
- **小项**：运行时派生枚举 95 → 96；`clientSnippets` 参数顺序；字段放在 `DocumentationRouteDependencies`；扩展声明名位置、允许 `in-memory`；HEAD 上报 17 处 + 3 处允许的（不是 20）；两处只有静态锁的路径（定时任务 ACL 的帧补行为用例，identity-access 标签的包装保持静态锁）。
- **实测**：`/api/docs/api` 三种角色、MCP `tools/list` / `describe_*`、改名的 13 个工具的真实分派、8 个错误体、`/.well-known/mcp`、操作目录（映射 13 个 id 之后）、WebSocket 单元矩阵与生产接线在 HEAD 与候选上相同（两个引擎）；
  门禁前后都过（`architecture-report --gates` 只有一个锚点行号移动）；守卫清单 503 → 504 行；守卫与用户用例 726 个文件 6,861 过 0 红；共享进程（17 个文件、不加 `--isolate`）273 过；身份预言先写、在 HEAD 上 47 过；
  变异 34 个，3 个存活（M22、M25、M33）补锁与用例后都被抓。

## 7. 实现与集中验证（2026-12-18，共享主树；构建、依赖 `git ls-files` 的检查与测试在逐文件核对一致的 scratch 副本里跑）

实现以设计门的模拟补丁为起点（41 个文件；`scripts/ci/backend-shared-pool.ts` 与 RFC-718 同改，补丁的那一处不套用，改由 `bun run sync:backend-pool` 在 RFC-718 之后的树上重新生成），本会话逐文件读过生产代码后补齐：

- 定时任务 ACL 写发出的帧补行为用例（`rfc380-owned-resource-acl`，用 `tests/helpers/eventually` 等帧到达，不用直线式睡眠——仓库的用例政策禁止共用 HTTP 作用域的用例睡眠等写入）；
- 守卫 ③ “原目录不留文件”改为看语料里的文件而不是目录是否存在（工作树里移动之后可能留下空文件夹，检出从来不会）；
- 移进 `inbound/http` 的 `graphDesignRoutes.ts` 进了 RFC-054 的路由去 `as T` 守卫的扫描范围（它原在 `infrastructure/http`，不在范围内）：去掉那处 `parsed.data as z.infer<T>`（zod 已推出同一类型，tsgo 过），不加白名单；
- 守卫清单里本守卫的行数同步（695 → 700）。

候选 = 50 个路径（门的 41 个 + 三个被移动文件的原路径 + `rfc380` 用例 + 本 RFC 的三件套、`STATE.md`、`design/plan.md`）；scratch 副本 `v719/clone` 与共享主树逐文件一致后提交为 scratch 提交。

- **静态**：tsgo、prettier、eslint `--max-warnings 0`（候选的全部 TS）、`lint:promises`、depcheck（5,154 个模块，0 / 0）、`architecture:report --gates`、共享池 `--check` 都过。
- **核心层（SQLite，CI 的分片执行器，四片逐片）**：第一轮（种子 7381～7384）三条红，都是本 RFC 的、都已修——上面的守卫 ③ 空目录、`test-suite-policy` 的“共用 HTTP 作用域不睡眠等写入”（新 `rfc380` 用例）、RFC-054 的路由去 `as T`；
  修后同种子重跑分片 2、3 全绿，四片合计 26,433 过 0 红。设计门的 726 个文件里没有 `routes-no-cast` 与 `test-suite-policy`（不在 `tests/architecture/`、不进守卫清单），所以门没看到后两条。
  第二轮（种子 7391～7394）分片 1、2、4 全绿；分片 3 一条超时：`rfc396-registration` 的“boot checks both edited review prompts without rewriting installed agents” 在 4 个 worker 的隔离单元里超过 15 秒——
  同一条用例单独跑在 RFC-718（基线）与本候选上各两次，用时 6.7 / 6.7 秒与 6.6 / 5.7 秒，没有变慢；归为本机负载下的超时，不归本 RFC，这一片不算通过、不以重跑作通过依据（CI 上这条一直在分片 3/4 通过）。
- **两个引擎（PostgreSQL 17，逐文件）**：候选里依赖引擎的 7 个用例文件（`rfc212-revalidation-infrastructure`、`rfc247-api-docs`、`rfc349-websocket-provider`、`rfc370-websocket-authentication-adapter`、`rfc380-owned-resource-acl`、`rfc678`、身份预言）全过；`rfc380` 修后重跑 12 / 12。
- **e2e**（候选的 e2e 二进制在 scratch 副本里构建）：碰 API 文档、权限帧、授权与 MCP 工具的八个 spec（概览与文档、身份交接与文档、用户权限、分级授权、数字员工 ACL、MCP 评审工具、PAT 权限矩阵、代码推送凭据）32 过。
- **本机不跑、取 CI**：PostgreSQL 门的 P0 变异阶段、`RUN_GIT_NETWORK` 的用例、迁移层、Windows 与 macOS。

## 8. 实现门（2026-12-18，本会话派生的只读 subagent，只审功能）

审 scratch 副本的候选（`1a840ada5..c8f205a15`）：§0 第 1～7 条与 AC-1～AC-5 都已实现；结论**通过（一条应改，无 blocking）**。两个引擎上组合的应用里对外可见的一切与基线相同：`/api/docs/api`（三种角色 × 会话与 PAT）、
MCP `tools/list` / `describe_*` 与改名 13 个 id 的工具 60 次真实调用、1,102 个请求的路由扫描、9 个真实写点的 WebSocket（帧、关闭码与原因、纪元、日志标签）逐字节相同，差别只有 13 个进程内 id。
守卫在基线上 12 条里 6 条因预期的原因失败；变异 57 个，存活 4 个（M24c、M34 等价、G08、G13），按下面处理：

- **应改 1**：§0 第 6 项写着允许 `in-memory`，守卫却会把它切成 `memory` 报出（`platform/websocket` 将来出现“in-memory”的字面量或名字就误红）→ 守卫在切词之前把 `in-memory` / `inMemory` / `InMemory` / `IN_MEMORY` 中和，加中性对照，并对照 `memory` 本身照报；RFC-294 plan 的退出门文字补上这个允许词。
- **nit 2** “inbound 不取 composition”的锁只读顶层的 import / export 语句：类型位置的 `import('…')` 与动态 `import()` 漏掉（M24c 只有 ESLint 挡住）→ 守卫遍历全部引用形式（语句、类型位置的 `import()`、动态 `import()`、`import = require()`），各加对照；M24c 重放被真实语料抓到。
- **nit 3** 两处检查没有负对照（原目录不留文件、导入导出名）、默认导入与命名空间导入的名字没扫 → 原目录检查抽成纯函数 `oldInboundDirectoryFiles` 加对照；扫默认导入、命名空间导入与别名的原名（扫描器原先只把导入子句的子节点交给遍历，默认导入名挂在子句上，改为先访问子句本身），加对照。
- **nit 4 / 5 / 6** 文字：§3 对身份预言覆盖面的写法收窄为实际钉住的内容；identity-access 标签包装的说法改为“守卫的精确调用文本 + 新行为用例”（RFC-212 的 T6 不含这一处）——另补行为用例：注销会话之后存活的连接被重新解析、不收控制帧（M12 的重放被它抓到）；
  §2 的 `clientSnippets` 签名、`STATE.md` 与 RFC-294 plan 的“20 处”（实为 17 + 3 处允许的）、`rfc678` 一条用例标题随改。**nit 7** 前缀规则两半的边界记入 §5。
- **门的实测**：守卫 12 / 12、身份预言 48 / 48、改动与受影响的既有用例 218 过、相关守卫 / MCP / WebSocket 32 个文件 359 过、`tests/architecture/` 154 个文件 1,587 过（4 个既有跳过）、两个引擎 7 个文件 189 过；不加 `--isolate` 的共享进程 26 个文件四种顺序各 393 过；静态门全过。
- **修后复验**：守卫 12 / 12（含新对照）；`tests/architecture/` 全目录 1,587 过 0 红（4 个既有跳过）；两个引擎上 `rfc380`（含定时任务 ACL 与注销两条新用例）14 / 14、`rfc678` 48 / 48、`test-suite-policy` 12 / 12；门存活的 G08、G13、M24c 与应改 1 的变异（去掉 `in-memory` 中和）、M12（身份撤销带上 ACL 帧）在修后的候选上逐个重放，都在预期的那一项上被抓到。

## 9. CI（2026-12-18）

- `85558fb97`（本 RFC 的实现，与 RFC-718 Done 的文档提交 `ab2d80281` 一起推送）的主 CI run 50310433926（完整档）：26 个作业通过、3 个按档跳过；**静态检查红在设计链接检查**——
  `design/RFC-701-delivery-acceptance-review/design.md` 第 40 行的链接指向本 RFC 移走的 `development-automation/infrastructure/http/graphDesignRoutes.ts`（Lychee：File not found）。
  归因：本 RFC 的缺陷（移动文件时只改了代码与用例里的引用，没查文档里的 Markdown 链接）；修法：把那条链接改到 `inbound/http/graphDesignRoutes.ts`（设计文档里只有这一条链接指向被移动的三个文件）。
  后端核心四片、PostgreSQL 通道、迁移层八片、前端与 e2e 都绿。
- `ce945273`（链接修复，与 RFC-720 Draft 一起推送）的主 CI run 50313002781：设计链接检查通过（修复生效）；另有三格红，代码都与 `85558fb9`（三格在其 run 里都过）相同：后端分片 2/4 的 runner 关机（R31 容量边）、前端 dom-shared 的澄清草稿请求泄漏（受害用例 `memory-actor-query-continuity`）、macOS e2e 的 `system-mocks.spec.ts` MCP 探测 SSE 404（新登记）——都不归本 RFC，证据记入 `docs/audit-backlog.md`，不算通过、未重跑。
- `80bb6d4a`（归因的文档提交）的主 CI run 50317013880：一格红——迁移层分片 4/8 的 `rfc395-q3-phase-activation`（“Q-3 native phase boundary restart [postgresql]”）连 CI 的 PostgreSQL 服务时 `Connection timeout after 10s`（分片第一个单元、夹具缓存冷建期间），代码与前两次迁移层全过的 run 相同，环境类，记入 backlog，不算通过、未重跑。
- `86d1fd3b`（RFC-720 设计门的文档提交，含本 RFC 的 Done 记录）的主 CI run 50322742921：代码与测试的各格全过（后端核心四片、PostgreSQL 通道、迁移层八片、前端、Ubuntu 与 Windows 的 e2e、构建、静态检查与设计链接）；唯一没跑的是 macOS e2e——托管 runner 始终未接单（“not acquired by Runner of type hosted even after multiple attempts”，同时有 macOS arm64 容量告示），该格取消，汇总门 `CI required` 因而红。基础设施事件，不归任何提交，不算通过、未重跑。
- **结论**：本 RFC 的用例在 `85558fb97` 的 run 里全过（后端核心四片、PostgreSQL 通道、迁移层、前端、三个系统的 e2e）；唯一归本 RFC 的红（设计链接）已在 `ce945273` 修好并在其 run 里转绿；其余各格红都在相同代码上、各有归因。
