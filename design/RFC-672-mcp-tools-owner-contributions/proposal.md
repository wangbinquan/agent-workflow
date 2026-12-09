# RFC-672 MCP 工具与资源 kind 改由 owner 贡献、platform/mcp 只留机制（RFC-294 S18 第三步之二）

- **状态**：Draft（2026-12-08）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S18；前一步 [RFC-670](../RFC-670-route-declared-operation-ids/proposal.md)。

## 1. 背景（HEAD `71c91498`，只读调研）

- `platform/mcp/tools.ts`（1,923 行）写着 54 个工具：50 个具名业务工具（task-execution 15、collaboration 21、resource-catalog 7、knowledge-evolution 5、
  source-control 1、development-automation 1，按路由 owner 计）与 4 个通用工具（`resource_read`、`resource_write`、`describe_resource`、`describe_capabilities`），
  以及 11 个资源 kind 的数据（resource-catalog 6、integration 1、source-control 2、code-capability 1、memory 1）、权限域映射、业务 shared schema；加载时做闭包检查并登记
  工具投影。`operationBindings.ts` 的三张静态表写着 107 个操作 id 与 105 条 `/api/` 路径；`resourceSchemas.ts` 取 19 个 shared schema；`watch.ts` 写着任务的终态集合。
- RFC-670 之后，75 个兼容 id 已由 owner 在路由处声明（`operationRefs.ts`），30 个描述符 id 由 resource-catalog 在注册时声明；绑定表的声明只剩重复。
- 工具清单顺序（SDK 注册顺序）与 kind 枚举顺序在 owner 之间交错，组合工具跨 owner（`launch_task` 取 resource-catalog 的工作流读；`list_pending_gates` 取
  collaboration、resource-catalog、knowledge-evolution 的四条待办）。

## 2. 目标

- **owner 贡献工具**：50 个具名工具移到 owner 的 `inbound/mcp/`（按路由 owner；组合工具归主 owner），描述、标题、输入 schema、审计函数原样迁移，绑定 owner 的操作引用；
  经 owner 的 `composition` 导出，由新文件 `bootstrap/mcpToolContributions.ts` 按 HEAD 顺序汇总（跨 owner 的引用由 bootstrap 交入）。
- **owner 贡献资源 kind**：11 个 kind 的数据（操作引用、schema、展示）归 5 个 owner，通用资源工具在汇总后的 kind 数据上运行；`describe_resource` 的方法 / 路径取自引用，
  权限按域 + 动词并在汇总时对照操作目录校验。
- **platform/mcp 只留机制**：六个文件名保留，内容收成传输、工具契约、调用通道与错误信封、汇总与闭包检查、通用资源工具、`describe_capabilities`、绑定构造、
  schema 转 JSON、通用轮询；不再含业务工具名、操作 id、`/api/` 路径、kind 字面量、业务 shared 导入、加载期登记与 reset 钩子；守卫钉住（S18 退出门的 MCP 部分）。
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
- **AC-2**：MCP `tools/list`（多组 PAT 权限）、`describe_capabilities`、11 个 kind 的 `describe_resource`、`/api/docs` 的工具与 kind、工具与资源投影、
  全部工具的分派矩阵与调用结果，与 HEAD 逐字节相同（在 HEAD 录制 golden）。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
