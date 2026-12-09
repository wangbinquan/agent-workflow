# RFC-672 技术设计：S18 第三步之二（MCP 工具与资源 kind 由 owner 贡献）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `71c91498`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；待设计门按模拟定稿）

1. **platform/mcp 六个文件名保留**（rfc644 的文件清单锁），内容收成机制：`server.ts`（传输、`toolError`，依赖多一个汇总后的工具面）、`tools.ts`（`McpToolDef` /
   `McpToolContext` / `McpPrincipal`、`McpCallError` / `unwrap`、汇总与闭包检查、通用资源工具、`describe_capabilities`）、`operationBindings.ts`（绑定构造与
   `bindingAllows`）、`operationClient.ts`（按工具的命名引用构造通用句柄）、`resourceSchemas.ts`（schema 转 JSON）、`watch.ts`（通用轮询，终态判断由 task-execution 给）。
2. **owner 工具**：放 `modules/<owner>/inbound/mcp/`，按路由 owner 归属（task-execution 含 `launch_task`、`watch_task`；collaboration 含 `list_pending_gates`、
   `list_review_history`；resource-catalog 含工作组房间 7 个；knowledge-evolution 融合 5 个；source-control `list_repo_refs`；development-automation
   `review_graph_limitations`），绑定 RFC-670 的 owner 操作引用与 resource-catalog 的描述符；描述、标题、zod 对象字面量、审计函数逐字迁移。
3. **跨 owner 引用**：`launch_task` 的工作流读、`list_pending_gates` 的工作组 / 融合两条待办——由 bootstrap 把对方 owner 的引用交入（或对方 `public/` 导出裸 id），设计门按
   分层规则（入站只取本模块与他模块 `public/`）裁定。
4. **汇总**：新文件 `bootstrap/mcpToolContributions.ts`（登记 `BOOTSTRAP_FILES`）以显式有序数组列出 50 个工具与 11 个 kind（HEAD 顺序），platform 末尾追加 4 个通用工具；
   投影在路由挂载之后、`assertOperationCatalogClosed`（`src/server.ts:847`）之前登记；`mountMcpTransport` 收汇总结果。删绑定表的静态表与加载期登记。
5. **资源 kind**：5 个 owner 各贡献自己的 kind 数据（操作引用、schema、展示、权限域）；通用资源工具与 `describe_resource` 在汇总数据上运行，方法 / 路径取自引用，
   权限为域 + 动词并在汇总时对照操作目录校验（不在调用时读路由投影，`describe_resource` 在未挂路由时仍可用）。通用工具描述里点名 kind 的文字的来源由设计门裁定。
6. **调用通道不变**：工具一律经 `ctx.operations`（绑定调用器），`operationTransport='mcp'` 与 `mcp_only` 门、RFC-662 的扁平错误信封保持。
7. **golden**：先在 HEAD 录制 `tools/list`（多组 PAT 权限）、`describe_capabilities`、11 个 kind 的 `describe_resource`、`/api/docs` 的工具与 kind、投影 JSON、
   分派矩阵（工具 × 参数 → id、方法、路径、查询、请求体与结果文本），守卫与之逐字节对拍。

## 1. 改动

由设计门按模拟列全。

## 2. 测试策略

新增 `tests/rfc672-…-boundary.test.ts`（文件名匹配守卫命名规则，登记 guard-manifest）：① platform/mcp 退出门判据（无业务工具名、操作 id、`/api/` 路径、kind 字面量、
业务 shared 导入、加载期登记、reset 钩子；负对照）；② 工具与 kind 只在 owner 定义、bootstrap 汇总一次且顺序锚定；③ 与 HEAD golden 逐字节对拍；④ 负对照。

## 3. 偏离与余项

- **偏离**：待设计门确认。
- **余项**：单例普查扩展（S18 第四步）。

## 4. RFC-294 演进

- **本步承担**：S18 第三步之二，S18 退出门的 MCP 部分达成。
