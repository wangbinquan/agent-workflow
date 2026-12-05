# RFC-644 MCP 面归 platform（RFC-294 S14 第七步）

- **状态**：In Progress（2026-12-05：实现与用例已写完，设计门与实现门已过，待 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14 第 4 项；接
  [RFC-643](../RFC-643-token-read-redaction-by-owner/proposal.md)（S14 第六步）。

## 1. 背景

legacy `mcp/` 有 6 个文件、2,924 行，是平台的第二个调用通道：令牌经 `/api/mcp` 以 MCP 协议调用工具，工具按 OperationCatalog 的稳定操作 id
落到已挂载的主路由表（RFC-247 §4.2、RFC-344）。

- `server.ts`：传输挂载、只收 PAT、MCP 面开关、每次调用的审计；
- `tools.ts`：声明式工具表、按权限点过滤、`describe_capabilities`；
- `operationBindings.ts` / `operationClient.ts`：工具到操作 id 的绑定与调用句柄；
- `resourceSchemas.ts`：资源类工具的参数 schema；
- `watch.ts`：`watch_task` 的轮询与进度。

它几乎只依赖 platform 与 shared。对模块的依赖只有两处类型：

- identity-access 的请求主体快照：工具只读权限点与账户角色（`describe_capabilities` 的展示字段）；
- system-operations 的配置查询：只读 MCP 面开关。

唯一的生产读者是 legacy `server.ts` 的 `mountMcpTransport`。架构报告早已把这 6 个文件的目标 owner 记为 platform
（`architectureReport.ts` 的归属表），RFC-294 plan S14 第 4 项也这样写：MCP 协议与服务端机制归 platform，工具绑定随 OperationCatalog 由
bootstrap 装配。

## 2. 目标

- **G1**：6 个文件迁入 `platform/mcp/`，文件名与行为不变；`mcp/` 不复存在。
- **G2 不取模块**：
  - 请求主体换成 platform 自己的 `McpPrincipal`，即 `RequestPrincipal` 加上账户角色。传输按主体类型泛型，由装配方给出具体类型；
  - 配置查询换成本目录声明的读端口；
  - 按路径认 `mcp/` 的传输守卫同时认 `platform/mcp/`，覆盖不因搬家而丢。
- **G3**：装配方式不变：legacy `server.ts` 从新位置取 `mountMcpTransport`，交入的依赖不变。

## 3. 非目标

- 工具表、绑定、权限点、错误文本、审计记录的任何改动；
- `ws/` 的迁移（S14 下一步）；
- 任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`mcp/` 不在；`src` / `tests` / `scripts` 里没有说明符再解析到旧位置（登记进 RFC-624 的共用扫描，旧前缀 `mcp/`）。
- **AC-2**：
  - `platform/` 不取任何模块（platform → modules 仍为 0）；
  - 不新增 context 之间的值边；
  - identity-access 的 public 读者少两行。
- **AC-3**：
  - `legacy-horizontal-files` 11 → 5（只剩 `ws/`）；
  - 其余各门不升，没有 R1、R2 边；
  - `counts.json` 收紧。
- **AC-4**：既有 MCP 用例（RFC-247、RFC-326、RFC-344 等）改 import 照常通过；新增 RFC-644 边界用例并登记。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因、如实记录。
