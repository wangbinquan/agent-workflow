# RFC-672 技术设计：S18 第三步之二（MCP 工具与资源 kind 由 owner 贡献）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `71c91498`。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按模拟定稿）

1. **platform/mcp 六个文件名保留**（rfc644 的文件清单锁），内容收成机制：
   - `tools.ts`：`McpPrincipal`、`McpToolContext<R>`（`operations` 为本工具具名引用的句柄）、`McpToolDef`（多 `operations` 与 `binding` 两字段）、
     `McpToolSpec` 与 `defineMcpTool`（`binding: 'direct' | 'composite'`，绑定由 `operations` 推出：direct 恰一个引用，composite 按声明次序去重）、
     `mcpToolsByName`、`unwrap` 与 `McpCallError`、kind 契约 `McpResourceKindDef`、`McpGenericToolWording`、`assembleMcpToolSurface`（追加 4 个通用工具，
     重名 / 空 kind / 绑定名不符即抛）、`registerMcpToolSurface`（对照目录校验后调 `registerMcpOperationProjection`）。不再有模块级工具表、`ALL_TOOLS`、
     `toolsFor` / `describeResource` / `describeCapabilities` 的模块级函数（改为面上的方法）。
   - `operationBindings.ts`：四种绑定构造（入参为 `HttpOperationRef`）与 `bindingAllows`；静态表、`bindingForTool` 删除。
   - `operationClient.ts`：`createBoundMcpOperationHandles({ binding, operations, invoke, observe })`，按工具的具名引用生成句柄，加 `dependency(ref)`。
   - `resourceSchemas.ts`：只做 schema 转 JSON（`bodySchemasFor(schemas)`、`querySchemaFor(schema)`），不取 shared。
   - `watch.ts`：通用轮询 `watchUntilSettled({ read, settled, heartbeat, progress, signal, deps })` 与 240 s / 10 s / 2 s 三个常量；`watchTask` 与终态集合
     `WATCH_SETTLED_TASK_STATUSES` 归 task-execution（`inbound/mcp/watchTask.ts`）。
   - `server.ts`：`McpTransportDeps.tools: McpToolSurface`；`buildMcpServer(surface, actor, invoker, audit)` 按 `surface.toolsFor(actor)` 注册（顺序 = 面的顺序），
     句柄取自 `tool.binding` 与 `tool.operations`；其余（PAT 门、面开关、审计、`toolError`）不变。
2. **owner 工具**（50 个，逐字迁移）：task-execution `inbound/mcp/taskTools.ts`（15，含 `launch_task`、`watch_task`；`watchTask.ts`）、collaboration
   `inbound/mcp/gateTools.ts`（21，含 `list_pending_gates`、`list_review_history`）、resource-catalog `inbound/mcp/workgroupRoomTools.ts`（7）、
   knowledge-evolution `inbound/mcp/fusionTools.ts`（5）、source-control `inbound/mcp/repoTools.ts`（1）、development-automation
   `infrastructure/mcp/graphLimitationTools.ts`（1，偏离 2）。共用的 `taskId` 参数片段在三个 owner 各写一份（描述文字逐字相同）。
3. **跨 owner 引用由 bootstrap 交入**：`createTaskExecutionMcpTools({ workflowGet })`、`createCollaborationMcpTools({ pendingWorkgroups, fusions })`；
   不经对方 `public/` 导出（collaboration → resource-catalog、collaboration → knowledge-evolution 不在 RFC-294 的 DAG 上；task-execution → resource-catalog
   在 DAG 上，但统一走 bootstrap，无新边）。MCP 目录只取本模块、`@/platform/*`、`@agent-workflow/shared`、`zod`。
4. **汇总与接线**：`bootstrap/mcpToolContributions.ts`（登记 `BOOTSTRAP_FILES`）的 `composeMcpToolSurface()` 以显式数组列 50 个工具与 11 个 kind（HEAD 顺序；
   owner 交错），经各 owner 的 `composition/mcp.ts`（只转出）取用。**`src/server.ts` 不取 bootstrap**（`rfc392` “server imports bootstrap”、`rfc393` 分离、
   `rfc376` deployment-mode-branch-sites 三处会红）：面由 `bootstrap/daemonHttpComposition.ts` 的 `composeProviderAppComposition` 每个应用建一次，经
   `ProviderAppCompositionInput.mcpTools` → `ComposedAppDeps.mcpTools` 交给 `createComposedApp`：`mountApiRoutes` → `mountMcpTransport({ tools: deps.mcpTools })`
   → `registerMcpToolSurface(deps.mcpTools)` → `assertRouteMetaCoverage` → `assertOperationCatalogClosed`。不改模块根 `composition.ts` 与
   `composition/routes.ts`（`rfc310` 的消费者账本、`rfc439` / `rfc474` 的转出清单会红）。
5. **资源 kind**：resource-catalog 6（`inbound/mcp/resourceKinds.ts`，引用为新增于 `inbound/http/operationRefs.ts` 的 `AGENT_` / `SKILL_` / `MCP_CATALOG_` /
   `PLUGIN_` / `WORKFLOW_` / `WORKGROUP_OPERATION_REFS`，共 30 个描述符引用，不挂路由元数据、描述符路由不动）、integration 1、source-control 2（`repo-groups`
   的 `permissionDomain: 'repos'`、删除的 `forceQuery`）、code-capability 1、memory 1（query schema、删除的 `confirmQuery`），各在 owner 的
   `inbound/mcp/resourceKinds.ts`。通用工具在汇总的 kind 上运行：`z.enum` 用 kind 顺序；参数化绑定的 case 按 kind × 动词。`describe_resource` 的方法 /
   路径取自引用，权限为 `<域>:<动词>`（读为 null），不在调用时读目录（未挂路由时仍可用）。`registerMcpToolSurface` 在挂载后校验：每个工具与 kind 引用的
   方法 / 路径 = 目录对其 id 的声明；kind 写操作的路由权限含 `<域>:<动词>`，读操作的路由权限全为 `<域>:read`；不符抛 `OperationCatalogError`（启动失败）。
6. **通用工具里点名 kind 的文字**：由 bootstrap 以 `McpGenericToolWording` 交入（`resource_read` 的描述、`method` 与 `query` 参数说明、`resource_write` 的 `force`
   说明、`describe_resource` 与 `describe_capabilities` 的描述，6 段逐字搬自 HEAD）。不由 kind 数据生成：`resource_read` 描述只列 11 个 kind 中的 9 个，
   `describe_resource` 只举 repos / memory 两例，`describe_capabilities` 举 `workflows:create`，生成必改线上文字（§3 非目标）；也不拆成 owner 片段
   （一句话分散到三处，逐字节更难守）。平台模板里不留任何 kind 词。
7. **调用通道不变**：工具一律经 `ctx.operations`（绑定调用器），`operationTransport='mcp'` 与 `mcp_only` 门、RFC-662 的扁平错误信封保持（模拟对拍，
   HEAD 与候选逐字节相同：`mcp_only` PAT 与通用 PAT 的 317 行真实分派结果逐字相同；只有 `tasks:execute` 的 PAT 有 94 行不同——75 行
   `permission denied: missing permission: … Call describe_capabilities …`、18 行未列出的工具、1 行 `describe_capabilities`；864 次物化调用的
   `operationTransport` 全为 `mcp`）。
8. **golden**：先在 HEAD 录制 `tools/list`（6 组权限）、`describe_capabilities`、11 个 kind 的 `describe_resource`、`/api/docs` 的工具与 kind、投影 JSON、
   桩分派矩阵（634 行：工具 × 参数 × 两种应答 → id、方法、路径、输入、审计、结果文本）与真实应用分派矩阵（4 个 PAT × 317 行）；守卫把其中稳定的部分以
   哈希存为 fixture（每工具一行、每 kind 一行、每组权限一行），日后有意改某个工具的文字只改那一行（失败输出会给出新哈希）。

## 1. 改动（设计门模拟：59 个文件，25 个新增、34 个修改）

- **platform/mcp（6 改）**：`tools.ts`（1,923 → 623 行）、`operationBindings.ts`（478 → 60）、`operationClient.ts`（57 → 60）、`resourceSchemas.ts`（114 → 69）、
  `server.ts`（`tools` 依赖）、`watch.ts`（通用轮询）。
- **owner（新增 12 + 9）**：上文第 2、5 条的 12 个 MCP 文件；9 个 `composition/mcp.ts`（task-execution、collaboration、resource-catalog、knowledge-evolution、
  source-control、development-automation、integration、code-capability、memory）。`resource-catalog/inbound/http/operationRefs.ts` 加 30 个描述符引用。
- **组合根**：新增 `bootstrap/mcpToolContributions.ts`；`bootstrap/daemonHttpComposition.ts` 加 `mcpTools: composeMcpToolSurface()`；`src/server.ts` 的
  `ProviderAppCompositionInput` / `ComposedAppDeps` 加 `mcpTools`，`composeProviderAppDeps` / `freezeComposedAppDeps` 透传，`createComposedApp` 用它挂载与登记。
- **用例助手**：新增 `tests/helpers/mcpToolSurface.ts`（`composeMcpToolSurface()` 一次，按旧名提供 `ALL_TOOLS`、`MCP_RESOURCE_KINDS`、`toolsFor`、
  `describeResource`、`describeCapabilities`、`KINDS_WITH_BODY_SCHEMAS`、按 kind 的 `bodySchemasFor` / `querySchemaFor`、`toolNamed`、`operationRefById`）；
  `tests/helpers/mcpOperationRecording.ts` 的句柄取自面上的工具，记录调用的方法 / 路径取自面上的引用（纯工具用例不挂路由，目录里没有声明）。
- **随改的锁与用例（23 个用例文件 + `census.ts` + guard-manifest；第 23 个是集中验证时补的 `routes-no-cast`，见 §6）**——只换取用处、不放宽判据：
  - 换 import：`architecture/rfc326-review-tool-route-guard`、`architecture/rfc329-mcp-surface-guard`、`rfc247-mcp-server`、`rfc305-architecture-lock`、
    `rfc326-mcp-review-tools`、`rfc327-memory-filter-and-facets`、`rfc329-mcp-gate-tools`、`rfc382-http-task-execution-injection`、`rfc396-limitation-review-mcp`、
    `rfc490-mindmap-followup-targets`、`rfc663-task-command-operation-context-boundary`、`zod4-contracts`；
  - `rfc329-mcp-dead-paths`、`rfc602-task-children-contract`：`MCP_OPERATIONS.x.id` → owner 的 `*_OPERATION_REFS.x.id`；
  - `rfc374-node-run-pickers`：句柄由 `toolNamed('list_node_runs')` 的 `binding` / `operations` 构造；
  - `rfc247-mcp-watch`：`watchTask` 取自 task-execution，常量仍取自 platform；
  - `rfc370-m0-crewstation-identity`、`rfc644-mcp-surface-into-platform-boundary`：`mountMcpTransport` 多传 `tools`；
  - `rfc333-human-gate-source-locks`：`toolBlock` 读 collaboration 的 `gateTools.ts`；
  - `rfc344-operation-catalog`：54 个绑定取自面；“处理函数不选方法 / URL”扫 `tools.ts` 与全部 owner MCP 文件；
  - `rfc345-resource-catalog-contracts`：7 处读绑定表文本改读 resource-catalog 的 `operationRefs.ts`（`implementation: 'descriptor'` 一句改为六个
    `<资源>-catalog.` 引用在场）；
  - `rfc670-route-declared-operation-ids-boundary`：② 引用定义 75 → 105（30 个描述符引用用 0 次）、“只从同目录取引用”只管路由文件（`*Routes.ts`）；
    ③⑤ 的绑定表换成冻结 75 行与汇总后的面（“先挂路由 = 先声明”改为“挂路由即得 75 个声明，再按冻结行声明是空操作”；缺引用的负对照改由冻结行触发）；
  - `architecture/census.ts`（`BOOTSTRAP_FILES` 加 `bootstrap/mcpToolContributions.ts`）、`architecture/guard-manifest.json`（新守卫一行；rfc670 的行数）。
- 其中只在运行时才红、tsgo 发现不了的：`rfc333`（按文本找工具块）、`rfc345`（读绑定表文本）、`rfc670` ②（引用定义与取用的计数）；按 design 写法若把面
  放进 `server.ts` 或模块根 composition、把 development-automation 的工具放 `inbound/mcp`，还会有 `rfc392` / `rfc393` / `rfc376`、`rfc310` / `rfc439` /
  `rfc474` 的运行时红（本模拟已避开）。`rfc305` 的账户角色读者清单不变（`describe_capabilities` 仍在 `platform/mcp/tools.ts` 读 `actor.user.role`）。
- **不需要改**（模拟中全绿）：`rfc247-api-docs`、`rfc247-mcp-transport`、`rfc247-token-audit`、`rfc247-token-redaction`、`rfc339`、`rfc441`、`rfc639`、`rfc643`、
  `helpers/rfc629SharedProgramRules`（`platform/mcp/server.ts: 1` 不变）、`architecture/rfc317-*`、`rfc376-*`（门基线除 SHA 行外不变）、commons-manifest。
- **架构报表**：`architecture:report --gates` 的门基线除 SHA 行外不变；指标 `backendProductionFiles` 3,608 → 3,630（+22）、`crossContextImports` 8,183 → 8,229
  （+46：bootstrap → 9 个 `composition/mcp` 14 条、owner MCP 文件 → platform 32 条，均不计门）、`mutationEntrypoints` 2,581 → 2,583。`depcheck`：4,955 个模块、0 违规。

## 2. 测试策略

新增 `tests/rfc672-mcp-tools-owner-contributions-boundary.test.ts`（登记 guard-manifest：`ast`、`corpusScanner`、`minCorpusFiles: 3000`、`assertsAbsence`、
`negativeFixture`）与 `tests/fixtures/rfc672-mcp-surface.json`（由 HEAD golden 计算的哈希）：

1. **退出门**（AST，`platform/mcp` 6 个文件）：字符串字面量（含模板片段与描述文字）不含业务工具名（50 个，整词）、操作 id 形状（`mcp.describe-*` 两个除外）、
   `/api/`（`/api/mcp` 除外）、kind 词（11 个，整词），也没有等于任务状态值（shared `TASK_STATUS`）的字面量（终态集合归 task-execution）；`@agent-workflow/shared` 只类型导入 Permission / Role / Config；不取模块；无顶层表达式语句、函数体外的
   `register*` / `declare*` 调用、顶层 let / var；不导出 reset 钩子。
2. **owner 定义**（AST，`packages/backend/src` 全部源文件）：`defineMcpTool` 的 50 个名字与冻结名单上的 owner 一一对应、各恰一次，只在 owner 的 MCP 目录；
   kind 定义（`kind` + `*_OPERATION_REFS`）只在 owner 的 `inbound/mcp/resourceKinds.ts`；MCP 目录只取本模块、platform、shared、zod，不构造引用、不写方法 /
   `/api/` 路径 / 操作 id 字面量。
3. **汇总与接线**：`assembleMcpToolSurface` 只在 `bootstrap/mcpToolContributions.ts`（在 `BOOTSTRAP_FILES`）、`composeMcpToolSurface` 只在
   `bootstrap/daemonHttpComposition.ts`、`registerMcpToolSurface` 只在 `src/server.ts` 调用；`server.ts` 不取 `@/bootstrap/*`；`createComposedApp` 里四步的
   次序与 `tools: deps.mcpTools` / `registerMcpToolSurface(deps.mcpTools)`（AST）；面的工具与 kind 顺序 = 冻结名单，4 个通用工具在末尾，每次汇总得到新的面。
4. **与 HEAD 逐字节对拍**（经真实 `mountMcpTransport`、桩依赖、无数据库）：6 组权限的 `tools/list` 名单与 `describe_capabilities`、全权限下每个工具的条目、
   11 个 kind 的 `describe_resource`、每个工具的桩分派矩阵（两种应答；`waitedMs` 归零）的哈希；目录检查点上声明全部引用、登记后的工具投影（case 按集合）
   与资源投影的哈希。
5. **登记的负对照**：引用与声明的方法 / 路径不符、未声明，kind 写操作的路由不要求 `<域>:<动词>`、读操作的路由要求读以外的点 → `registerMcpToolSurface` 抛；
   `defineMcpTool` direct 两个引用、composite 零个引用抛；`assembleMcpToolSurface` 重名工具 / 重复 kind / 空 kind 抛。
6. **判据负对照**：1～3 的判据认得出伪造的工具名、操作 id、`/api/`、kind（含模板）、shared 值导入与非白名单类型、模块导入、加载期调用、可变态、reset 导出、
   平台内定义、重复定义、错 owner、跨模块取用、构造引用、方法 / 路径 / id 字面量、错位的 kind、调错次序、漏给 `tools`、登记别的面。
7. **一次性对拍（T4，不进守卫）**：真实应用（SQLite，必要时 PostgreSQL）上 5 个 PAT（全权限通用、全权限 `mcp_only`、只读、只有 `tasks:execute` 的 `mcp_only`、
   普通用户全权限）的 `tools/list`、`describe_capabilities`、`describe_resource`、`/api/docs/api`（PAT 与会话）与 4 个 PAT × 317 行真实分派（经绑定调用器、
   记录物化的方法 / URL / 请求体 / `operationTransport`）与 HEAD 逐字节相同。

## 3. 偏离与余项

- **偏离**（呈用户确认）：
  1. 工具投影里两个参数化绑定的 case 次序由旧绑定表键序改为 kind 顺序（不上线；守卫按集合比较）。
  2. development-automation 的工具放 `infrastructure/mcp/`（它的图设计 HTTP 适配器与引用在 `infrastructure/http/`，RFC-360 / RFC-670 偏离 2；入站不得取本模块
     基础设施，`rfc310`）。随该路由迁入 `inbound/http` 时一并迁到 `inbound/mcp`。
  3. 通用工具点名 kind 的 6 段文字在 bootstrap（第 0 节第 6 条）。
  4. `taskId` 参数片段在三个 owner 各一份。
- **新增的启动检查**：`registerMcpToolSurface` 的引用与 kind 权限校验在应用装配时失败即抛（HEAD 由绑定表的加载期声明与闭包检查覆盖其中一部分）。
- **余项**：单例普查扩展（S18 第四步）；兼容 id 改名随描述符切换；`platform/operations/apiDocs.ts` 仍写着 `tasks` 资源与一段提到 `MCP_RESOURCE_KINDS`
  的注释（不在 S18 的 MCP 退出门范围内，留给 platform 去业务词汇的后续步）。

## 4. RFC-294 演进

- **本步承担**：S18 第三步之二——MCP 工具与资源 kind 的事实从 platform 移到 9 个 owner 的入站层（development-automation 为 `infrastructure/mcp`），platform/mcp
  只留机制；组合根按 HEAD 顺序汇总一次（每个应用），路由挂载后登记投影；S18 退出门的 MCP 部分达成并由守卫钉住。
- **落位**：`platform/mcp`（机制）、9 个 owner 的 `inbound/mcp/`（与 `composition/mcp.ts`）、`bootstrap/mcpToolContributions.ts`、`bootstrap/daemonHttpComposition.ts`、
  `src/server.ts`。
- **留下的债**：§3。

## 5. 设计门记录（2026-12-09）

派生只读 subagent（只审功能）在 `71c91498` 的临时副本里按本设计完整改写（59 个文件：25 个新增、34 个修改；补丁原样可套用于新导出的 `71c91498`），
先在 HEAD 录制 golden、再在模拟上对拍。结论：通过，应修若干、无阻断。

- **线上对拍**（SQLite 与 PostgreSQL 17.12 各一遍，HEAD 与候选逐字节相同）：桩传输 6 组权限的 `tools/list` 与 `describe_capabilities`（`stub-wire` sha256
  `8725fa8f…`）、11 个 kind 的 `describe_resource`（`e99aa6ab…`）、634 行桩分派矩阵（`3b1471c0…`，覆盖全部 105 个 HTTP id）；真实应用 5 个 PAT 的
  `tools/list` / `describe_capabilities`（`d6ba04cb…`）、`/api/docs/api`（`c9656fae…`）、`buildApiDocs` 三种角色（`795551f2…`）、4 个 PAT × 317 行真实分派
  （`01eb17a9…`，864 次物化调用的 `operationTransport` 全为 `mcp`）。工具投影只有两个参数化绑定的 case 次序不同（HEAD `2d54b246…` / 候选 `f180b847…`，
  按集合相同）。`watch_task` 的 `waitedMs` 在一次候选录制里是 1（其余三次 0），墙钟所致，已在守卫中归零。
- **静态**：tsgo 0 错；改动的 57 个 TS 文件 eslint `--max-warnings 0`、全部改动文件 prettier 通过；`bun run depcheck` 4,955 个模块、0 违规；`lint:promises`
  通过；`architecture:report --gates` 门基线除 SHA 行外不变（指标见 §1）。
- **用例**：`tests/architecture/` 与 MCP / 操作目录 / 路由注册 / 文档 / 组合根 / 被迁工具所在模块的用例共 976 个文件（`--isolate`，SQLite）：8,209 过、30 跳过、
  1 失败（`rfc321` 需要真实仓库历史，未改动的 HEAD 导出同样红，环境所致）；双引擎 18 个 MCP 相关文件 368 过；新守卫 16 过；共享应用池
  （`AW_TEST_SHARED_APP_POOL=1`、不隔离、35 个文件一块）`SQLITE_APP_BATCH_POOL_FILES` 全部 994 个文件 29 块：8,595 过、16 跳过、0 失败（与 RFC-670
  门检视时的总数相同）——投影改在应用装配时登记，共享进程里多次装配不串。
- **守卫变异**：26 种，25 种变红；存活的是“参数化 case 换次序”（按集合比较，设计如此）。“watch_task 不再把 awaiting_human 当终态”只被
  `rfc247-mcp-watch` 抓到（守卫的桩应答状态是 `done`），守卫本身不管终态语义。另两条账本变异：`census.ts` 不登记汇总文件（`rfc317` R1 与新守卫 ③ 红）、
  guard-manifest 删掉新守卫（`rfc317` 五条红）。
- **应修（全部已体现在 §0～§4）**：`server.ts` 不得取 bootstrap（面经 HTTP 组合输入交入）；owner 导出走 `composition/mcp.ts`；development-automation 的工具放
  `infrastructure/mcp/`；AC-2 的投影 case 按集合；30 个描述符引用的落点与 RFC-670 守卫 ② 的改法；通用工具文字由 bootstrap 交入；登记校验的确切规则；
  守卫以哈希存 fixture、`waitedMs` 归零；随改用例的完整清单；退出门判据的例外（`mcp.*` 本地 id、`/api/mcp`、通用工具名）与任务状态值规则。

## 6. 集中验证（2026-12-09）

- 候选 = 设计门的模拟补丁原样套用在 `124b9307`（RFC-671 之后，无冲突），另刷新 guard-manifest 行数。
- 静态：tsgo 0 错；改动文件 eslint `--max-warnings 0`、prettier 通过；`bun run lint:promises` 通过；`bun run depcheck` 4,957 个模块、0 条违规。
- 后端全量（SQLite，`--isolate`，四块加两个重文件）：3,329 个用例文件、28,051 例通过、1 例失败——`routes-no-cast`（RFC-054 W1-7）：它扫描各模块
  `inbound/**`，工具移进 `collaboration/inbound/mcp/gateTools.ts` 后，`get_clarify_session` 处理函数里从 `platform/mcp/tools.ts` 原样带来的两处转型
  （`detail as object`、`detail as ClarifyRound`）落进了扫描范围（设计门的选集没含这个用例）。两处转型收窄的是路由已校验的响应而非客户端输入：
  展开原始响应、按存储原样哈希问题（`ClarifyRoundSchema` 会丢掉未声明的键，改用解析结果会改变 `questionSetKey` 与线上输出），没有不改行为的去转型写法；
  按该用例给出的做法登记进 `FILE_LINE_ALLOWLIST`，理由写在源码转型旁与登记处。复跑该用例与新守卫 22 例全过。
- 双引擎（SQLite + PostgreSQL 17.12，一次性容器，已删）：改动与 MCP / 操作目录 / 文档相关的 28 个双引擎用例文件，635 例通过。

## 7. 实现门（2026-12-09）

派生只读 subagent（只审功能），结论：通过，无阻断；应修 1 条（集中验证时已改）、小项 3 条，均已处理。

- **应修 1**：`routes-no-cast` 在实现门取的快照上红（`get_clarify_session` 的两处转型移进了它扫描的 `inbound/mcp/`）；工作树里已按 §6 登记并在源码旁写明理由，
  实现门把两处改动拷进副本复跑，该用例与 rfc672 / rfc333 / rfc329 / rfc490 全过。
- **小项**：§1 的用例文件数 22 → 23（已改）；`rfc344` 改写后的“处理函数不得写方法 / 路径”只扫 `inbound/mcp/`，漏了 development-automation 的
  `infrastructure/mcp/graphLimitationTools.ts`（新守卫 ② 仍覆盖），已扩到两种目录并断言该文件在列；各 owner 的 `composition/mcp.ts` 没有锁成“只转出”
  （变异：task-execution 的 `composition/mcp.ts` 取 resource-catalog 的工作流引用自己绑定，各守卫与架构报表都绿），已在新守卫 ③ 加一条：这 9 个文件只许
  从本模块的 MCP 目录与操作引用文件转出，并加负对照，该变异现在红。
- 其余结论：在 HEAD 与候选的新导出上，SQLite 与 PostgreSQL 17.12 各跑一遍设计门的 golden 探针，七份记录（桩传输 6 组权限、11 个 kind 的 `describe_resource`、
  634 行桩分派、真实应用 5 个 PAT、`/api/docs/api`、`buildApiDocs`、4 个 PAT × 317 行真实分派）逐字节相同，守卫 fixture 可由 HEAD 录制原样重算；工具投影只有
  `resource_read` / `resource_write` 的 case 次序不同（集合相同，不上线）；54 个工具对象字面量按 AST 比较只多 `binding` / `operations`；864 次调用都带
  `operationTransport='mcp'`；`watch_task` 的终态与上限行为与 HEAD 相同；工具面每个应用汇总一次、登记在挂路由之后，新的启动检查不会拒绝合法配置；
  共享应用池 994 个文件 0 失败；25 种变异 23 种被新守卫抓到（另一种按设计由 `rfc247-mcp-watch` 抓到，余下即上面的 `composition/mcp.ts`，已补）。

## 8. Done 之后：RFC-247 文档用例的顺序依赖（2026-12-09 发现、同日修复）

- **现象**：RFC-677 修复提交 `8b9c9bd8` 的 run 48361725096 后端分片 2/4 红在 `tests/rfc247-api-docs.test.ts` 的“the tool list comes from the MCP registry”——
  `buildApiDocs('admin').tools` 为空。用 CI 的种子 `--randomize --seed=61522` 在本机每次复现。
- **成因（属本 RFC）**：本 RFC 之前 `platform/mcp/tools.ts` 在模块导入时登记工具投影（`registerMcpOperationProjection`，07d980e17 之前的 `:1900`）；本 RFC 把登记移进组合根的
  `registerMcpToolSurface`，只在组合应用时发生。该文件第一组里读工具表的两例（工具表、评审门工具的权限档）自己不组合应用，靠排在前面的用例组合过——随机顺序把它们排到最前
  就读到空表。生产不受影响（文档端点由组合好的应用提供）。
- **修复**：两例先 `await realApp(scope)` 再读（同该文件第二组的 `beforeEach`），用例头注释写明缘由；种子 61522 与另外 8 个种子下全过。
