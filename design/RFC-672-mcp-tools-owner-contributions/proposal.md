# RFC-672 MCP 工具与资源 kind 改由 owner 贡献、platform/mcp 只留机制（RFC-294 S18 第三步之二）

- **状态**：Done（2026-12-09，`07d980e1`）。exact SHA 的主 CI run 48275328145 全绿（第 1 次尝试，21 个作业通过、4 个按范围跳过）。Done 之后：工具表改在组合时登记，
  使 `tests/rfc247-api-docs.test.ts` 两例依赖随机顺序，RFC-677 的后继 run 48361725096（种子 61522）暴露、`cfcbdeb6` 修复（design §8；RFC-294 review-2026-12-09 F42）。
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S18；前一步 [RFC-670](../RFC-670-route-declared-operation-ids/proposal.md)。

## 1. 背景（HEAD `71c91498`，只读调研）

- `platform/mcp/tools.ts`（1,923 行）写着 54 个工具：50 个具名业务工具（task-execution 15、collaboration 21、resource-catalog 7、knowledge-evolution 5、
  source-control 1、development-automation 1，按路由 owner 计）与 4 个通用工具（`resource_read`、`resource_write`、`describe_resource`、`describe_capabilities`），
  以及 11 个资源 kind 的数据（resource-catalog 6、integration 1、source-control 2、code-capability 1、memory 1：操作、展示、权限域）；加载时做闭包检查并登记
  工具投影。`operationBindings.ts` 的三张静态表写着 107 个操作 id（105 个 HTTP id、2 个 `mcp.*` 本地 id）与 105 条 `/api/` 路径；`resourceSchemas.ts`
  取 19 个 shared schema（9 个 kind 的 body、memory 的 query）；`watch.ts` 写着任务的终态集合。
- RFC-670 之后，75 个兼容 id 已由 owner 在路由处声明（`operationRefs.ts`）；30 个描述符 id 由 resource-catalog 在注册时声明，但还没有 owner 写的引用
  （kind 数据需要它们的方法与路径）；绑定表的声明只剩重复。
- 工具清单顺序（SDK 注册顺序）与 kind 枚举顺序在 owner 之间交错，组合工具跨 owner（`launch_task` 取 resource-catalog 的工作流读；`list_pending_gates` 取
  collaboration、resource-catalog、knowledge-evolution 的四条待办）。

## 2. 目标

- **owner 贡献工具**：50 个具名工具移到 owner 的 `inbound/mcp/`（按路由 owner；组合工具归主 owner；development-automation 随其 HTTP 适配器放
  `infrastructure/mcp/`，见 design §3 偏离 2），描述、标题、输入 schema、审计函数与处理函数逐字迁移，处理函数调用本工具具名的 owner 操作引用；
  经 owner 的 `composition/mcp.ts` 导出，由新文件 `bootstrap/mcpToolContributions.ts` 按 HEAD 顺序汇总（跨 owner 的引用由 bootstrap 交入）。
- **owner 贡献资源 kind**：11 个 kind 的数据（操作引用、schema、展示、权限域）归 5 个 owner；resource-catalog 的 30 个描述符引用写进它路由旁的
  `operationRefs.ts`。通用资源工具在汇总后的 kind 数据上运行；`describe_resource` 的方法 / 路径取自引用，权限按域 + 动词；路由挂载后登记时对照
  操作目录校验（引用的方法 / 路径与声明一致；kind 写操作的路由要求 `<域>:<动词>`，读操作的路由只要求 `<域>:read`）。
- **platform/mcp 只留机制**：六个文件名保留，内容收成传输、工具契约（`defineMcpTool`）、调用通道与错误信封、汇总（`assembleMcpToolSurface`）与登记
  （`registerMcpToolSurface`）、通用资源工具、`describe_capabilities`、绑定构造、schema 转 JSON、通用轮询；不再含业务工具名、操作 id（两个 `mcp.*` 本地
  id 除外）、`/api/` 路径（传输自己的 `/api/mcp` 除外）、kind 字面量（含描述文字里的 kind 词）、业务 shared 导入、加载期登记与 reset 钩子；守卫钉住
  （S18 退出门的 MCP 部分）。通用工具描述里点名 kind 的文字由 bootstrap 交入（design §0 第 6 条）。
- **不变**：MCP `tools/list`（顺序、名字、描述、schema）、`describe_capabilities`、11 个 kind 的 `describe_resource`、工具调用结果与分派、经绑定调用器的
  `operationTransport='mcp'` 与 RFC-662 的扁平错误信封、`/api/docs` 的工具与资源 kind。

## 3. 非目标

- 由操作目录生成工具描述（描述是面向模型的文字，与路由摘要不同，生成会破坏逐字节一致）；改操作 id 的名字；单例普查扩展（S18 第四步）；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：50 个具名工具与 11 个 kind 的定义都在 owner 模块，bootstrap 按 HEAD 顺序汇总；`platform/mcp` 满足上述退出门判据，守卫钉住，负对照会红。
- **AC-2**：MCP `tools/list`（多组 PAT 权限）、`describe_capabilities`、11 个 kind 的 `describe_resource`、`/api/docs` 的工具与 kind、资源投影、
  全部工具的分派矩阵与调用结果，与 HEAD 逐字节相同（在 HEAD 录制 golden）。工具投影除两个参数化绑定的 case 次序外逐字节相同：HEAD 的 case 按旧
  `RESOURCE_OPERATIONS` 的键序（capability-templates 在 repo-groups 前），kind 枚举按 `RESOURCE_KINDS`（repo-groups 在前）；汇总后两者同用 kind 顺序。
  case 次序不上任何线（`tools/list`、`/api/docs`、调用结果都不含绑定），闭包检查与 `bindingAllows` 与次序无关，故按集合比较。`watch_task` 结果里的
  `waitedMs` 是墙钟（对即时应答为 0 或 1 ms），对拍时归零。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
