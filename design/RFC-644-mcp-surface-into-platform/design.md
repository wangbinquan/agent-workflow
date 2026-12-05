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
     调用句柄工厂收 `P`，审计端口收 `McpTokenCallRecord<P>`；
     - 审计记录写成一个泛型接口 `McpTokenCallRecord<P> extends McpToolCallAuditRecord { actor: P; channel: 'mcp' }`。写成交叉类型时
       TypeScript 推断不出 `P`、退回约束，装配处的调用对不上（设计门 B2，已用最小复现确认）；
     - 装配方（legacy `server.ts`）交入 identity-access 的实现，`P` 推断为它的快照，调用处不用写类型实参；
     - 不在 `platform/mcp/` 留 `type Actor = McpPrincipal` 一类别名：RFC-642 的守卫只许各 context 的端口声明 `Actor`（设计门 N1）；
   - 读法、强转与 401 与原来相同（RFC-642 的泛型取用函数）。
4. **配置：本目录声明读端口**：`McpSurfaceSettings { read(): Pick<Config, 'mcpSurfaceEnabled'> | Promise<…> }`，正是
   `isMcpSurfaceEnabled` 读的那一项，值与 promise 都收：system-operations 的配置查询返回 `Config | Promise<Config>`，用例桩返回值
   （设计门 B1）。装配方原样交入。
5. **文件名不改**，旧位置不留转出；6 个文件内部的相对引用随迁。

## 1. 去向

| 旧位置                                                                                         | 新位置                                                                                                         |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `mcp/server.ts`                                                                                | `platform/mcp/server.ts`（`McpTransportDeps` 与 `McpTokenCallAudit` 按 `P` 泛型，配置收 `McpSurfaceSettings`） |
| `mcp/tools.ts`                                                                                 | `platform/mcp/tools.ts`（新增 `McpPrincipal`，替代 identity-access 的快照类型）                                |
| `mcp/operationBindings.ts`、`mcp/operationClient.ts`、`mcp/resourceSchemas.ts`、`mcp/watch.ts` | `platform/mcp/` 同名文件                                                                                       |

## 2. 读者与改法

- **生产侧**：
  - legacy `server.ts` 改从 `@/platform/mcp/server` 取 `mountMcpTransport`，交入的依赖不变；
  - 注释改指新路径：`platform/http/routeRegistry.ts`、code-capability 的 `domain/stageContract.ts`。
- **用例**（设计门 S1 的清单，实现时逐条核过）：
  - 改 import（19 个用例与助手，含 CI 共享批池依赖的 `helpers/sharedPoolReset.ts`）；
  - 读源码路径改指新位置：
    - rfc344 两处（另一处断言改认新写法）；
    - rfc345 七处；
    - rfc333、rfc339、rfc305 一处，rfc247-token-redaction、rfc643 的接线断言；
  - 锁与账本：
    - rfc639 ③ 改为 MCP 传输不取任何模块（审计端口仍自声明一次）；
    - rfc305：identity-access 读者清单少两行，role 读者清单改指 `platform/mcp/tools.ts`；
    - rfc441 的扫描改扫 `platform/mcp/`（原目录空了，文件数下限会落空）；
    - rfc629 的未接住 promise 账本条目改指新路径；
    - `commons-manifest.json` 的 `mcp-tool-surface` 文件锚点；
    - `architectureReport.ts` 的归属表去掉 6 行；
    - RFC-624 规则清单（37 条）；
    - `counts.json`；
  - 传输守卫的射程（设计门 S2）：三条“传输不取数据库”的规则（`.dependency-cruiser.cjs` 的 `no-transport-to-db`、架构报告的
    `transport-to-db`、rfc349-provider-cutover）与 rfc420 / rfc421 的禁止目标都按路径认 `mcp/`，迁走后会静默不再覆盖 MCP。
    改为同时认 `platform/mcp/`；
  - e2e 两处说明里的路径。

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

- **偏离**（设计门 S3）：RFC-294 plan S14 第 4 项写“工具绑定随 OperationCatalog 由 bootstrap 装配”。本步工具表与操作绑定仍是
  platform 内加载即登记的静态表：
  - `operationBindings.ts` 声明约 150 个操作 id 与路径；
  - `tools.ts` 加载时调 `registerMcpOperationProjection`；
  - `watch.ts` 写着任务状态。
    它们只是搬家，不在本步改成由 bootstrap 装配：那要动工具表的形状与 OperationCatalog 的登记方式，是一步独立的功能性重构。
- **余项**：
  - `ws/`（S14 下一步）；
  - 工具表与绑定改由 bootstrap 随 OperationCatalog 装配（上面的偏离），并讨论工具描述是否由操作目录生成。

## 6. RFC-294 演进

- **本步承担**：MCP 通道归 platform；legacy 横向文件只剩 `ws/`。
- **留下**：`ws/` 的 5 个文件与它的 6 条待迁单例。

## 7. 设计门记录

派生只读 subagent（只审功能）在临时副本里按本设计逐字迁移，跑了 tsgo、架构报告、MCP 运行用例与 `tests/architecture/` 整目录。

- **B1、B2（阻断）**：本设计原写的两个类型合同编译不过。
  - 读端口只收 promise，而配置查询返回值或 promise；
  - 审计记录写成交叉类型时推断不出 `P`。
    两处都按它给的、已验证的写法改（§0 第 3、4 条），装配处不用改。
- **S1**：用例清单不全，已补全（§2）。
- **S2**：三条传输守卫与两处禁止目标会静默不再覆盖 MCP，已改为同时认 `platform/mcp/`（§2）。
- **S3**：“无偏离”不准确，已列为偏离并写明余项（§5）。
- **N1～N3**：
  - 不留 `Actor` 别名；
  - 新用例用记录型审计桩，并覆盖“面关闭先于 PAT 检查”；
  - 若干过期注释与锚点。
- **核实为正确的**：
  - 迁入的文件不取任何模块或 legacy 目录；
  - platform 对第三方包与子目录没有限制；
  - 快照能赋给 `McpPrincipal`；
  - 架构报告只有 legacy 横向文件 11 → 5；
  - 运行期只是类型变化，MCP 运行用例全过；
  - 发布注册表不受影响。

## 8. 实现门与集中验证记录

- **集中验证**：
  - tsgo、eslint、oxlint、prettier 无告警；工作树架构报告只有 `legacy-horizontal-files` 11 → 5；
  - 按路径与符号选出的 207 个后端用例文件（含 `tests/architecture/` 整目录与 MCP 运行用例）四路并行，2,226 例：
    - 查出两处按路径段拼的读取：rfc305 的 `resolve(BACKEND_SRC, 'mcp', 'tools.ts')`；
    - rfc441 的文件数下限因原目录清空而落空；
    - 都改指 `platform/mcp/`，复跑全过。
- **实现门**（派生只读 subagent，只审功能）无阻断，2 应修与若干小项，全部采纳：
  - R2（`census.ts` 的 `LEGACY_TARGET_PREFIXES`，模块业务层不得取的传输与 legacy 前缀）仍只认 `@/mcp/`。加 `@/platform/mcp/`，正向夹具补一条；
    rfc478、rfc639 两条较窄的判据同样补上；
  - rfc344 对 apiDocs 的断言改为认任何写法（它与 `platform/mcp/` 同在 platform 下，`../mcp/tools` 也能取到）；
  - 小项：
    - `platform/mcp/server.ts` 里 RFC-639 的端口说明挪回 `McpTokenCallAudit`；
    - depcheck 的 `no-transport-to-db` 补 `platform/mcp/` 的夹具；
    - e2e 说明的行号；
    - 三处注释与本设计 §2 的 rfc441 措辞；
    - guard-manifest 的行数；
    - STATE.md 的空行。
- **实现门核实为正确的**：
  - 6 个文件与 HEAD 逐字一致（只差 import 路径与计划内的类型）；
  - 运行期顺序（主体 401 → 面开关 403 → 只收 PAT 401）与审计记录形状不变；
  - 装配处 `P` 推断为 identity-access 的快照；
  - 新用例不依赖目录顺序，能抓住检查次序与过滤的回退。
