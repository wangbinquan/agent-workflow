# RFC-644 技术设计：MCP 面归 platform

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `e0acedd63`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **落点 `platform/mcp/`**：
   - MCP 是与 HTTP 并列的第二个调用通道，协议与服务端机制归 platform（RFC-294 plan S14 第 4 项，`architectureReport.ts` 的归属表已记 platform）；
   - 与 `platform/http/` 并列，不放 `platform/operations/`：后者是两个通道共用的操作目录，MCP 是读它的通道之一。
2. **工具表随迁，不拆进各模块**：
   - 工具按 OperationCatalog 的稳定操作 id 调用已挂载的主路由表（RFC-344），与 `platform/operations/catalog.ts` 一样是“操作面的投影”，
     不含任何模块的实现；
   - 参数 schema 来自 `@agent-workflow/shared`；
   - 按模块拆开会把一张声明式表拆成多处，正是 `tools.ts` 文件头反对的“写两遍的能力清单”。
3. **请求主体：`McpPrincipal`**：
   - 在 `platform/mcp/tools.ts` 声明：`RequestPrincipal` 的 `user` 加上 `role: Role`（shared），工具只读权限点与这个展示字段；
   - `McpToolContext.actor`、`toolsFor`、`describeCapabilities` 收 `McpPrincipal`；
   - 传输 `mountMcpTransport<P extends McpPrincipal>(app, deps: McpTransportDeps<P>)` 按主体类型泛型：`requestPrincipalOf<P>(c)` 取主体，
     审计端口与调用句柄工厂都按 `P` 定型。装配方（legacy `server.ts`）交入 identity-access 的实现，`P` 推断为它的快照；
   - 读法、强转与 401 与原来相同（RFC-642 的泛型取用函数）。
4. **配置：本目录声明读端口**：`McpSurfaceSettings { read(): Promise<Pick<Config, 'mcpSurfaceEnabled'>> }`，正是
   `isMcpSurfaceEnabled` 读的那一项。system-operations 的配置查询结构上满足它，装配方原样交入。
5. **文件名不改**，旧位置不留转出；6 个文件内部的相对引用随迁。

## 1. 去向

| 旧位置                                                                                         | 新位置                                                                                                         |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `mcp/server.ts`                                                                                | `platform/mcp/server.ts`（`McpTransportDeps` 与 `McpTokenCallAudit` 按 `P` 泛型，配置收 `McpSurfaceSettings`） |
| `mcp/tools.ts`                                                                                 | `platform/mcp/tools.ts`（新增 `McpPrincipal`，替代 identity-access 的快照类型）                                |
| `mcp/operationBindings.ts`、`mcp/operationClient.ts`、`mcp/resourceSchemas.ts`、`mcp/watch.ts` | `platform/mcp/` 同名文件                                                                                       |

## 2. 读者与改法

- **生产侧**：legacy `server.ts` 改从 `@/platform/mcp/server` 取 `mountMcpTransport`，交入的依赖不变。
- **用例**：按名字与路径 grep（约 38 个文件提到 `mcp/`），实现时逐条列入 §8，已知的有：
  - 改 import：RFC-247 的 MCP 用例（含 `watch`）、RFC-326 的 MCP 审阅工具、RFC-344 的操作目录用例、RFC-305 的工具表导入；
  - 锁与账本：
    - rfc639 ③ 改为 `platform/mcp/server.ts` 不取任何模块（审计端口仍自声明）；
    - rfc305 的 role 读者清单（`mcp/tools.ts` 改指新路径）与 identity-access 读者清单（少 `mcp/server.ts`、`mcp/tools.ts` 两行）；
    - rfc643 与 rfc247 读 `mcp/server.ts` 的接线断言改指新路径；
    - `architectureReport.ts` 的归属表；
    - `architecture/commons-manifest.json` 的锚点；
    - RFC-624 规则清单（37 条）；
    - `counts.json`。

## 3. 行为对拍

- 6 个文件逐字搬，只改 import 路径与两处类型；运行时对象不变。
- 新用例经真实的 `mountMcpTransport` 挂出 `/api/mcp`，在桩依赖上对拍几个结局：
  - 非 PAT 主体得 401；
  - MCP 面关闭得 403 `mcp-surface-disabled`；
  - PAT 主体的 `tools/list` 按权限点过滤；
  - 审计端口收到带主体的记录。

## 4. 测试策略

新增 `tests/rfc644-mcp-surface-into-platform-boundary.test.ts`：

1. **旧路径**：`mcp/` 不在；RFC-624 共用扫描登记 `RFC644_RULE`（旧前缀 `mcp/`）。
2. **归位**：
   - 6 个文件在 `platform/mcp/`；
   - 它们不取任何模块、不取 legacy 目录（语法树判定）；
   - `McpPrincipal` 与 `McpSurfaceSettings` 各声明一次。
3. **装配**：legacy `server.ts` 从 `@/platform/mcp/server` 取 `mountMcpTransport`。
4. **行为**：见 §3。
5. **负对照**：归位判据认得出伪造的模块 import 与 legacy import。登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**：落点与 RFC-294 plan S14 第 4 项一致。
- **余项**：`ws/`（S14 下一步）。工具与操作目录的进一步收敛（工具描述是否由操作目录生成）不在本步。

## 6. RFC-294 演进

- **本步承担**：MCP 通道归 platform；legacy 横向文件只剩 `ws/`。
- **留下**：`ws/` 的 5 个文件与它的 6 条待迁单例。
