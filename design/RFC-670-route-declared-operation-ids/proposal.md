# RFC-670 MCP 绑定的操作 id 改由 owner 在路由处声明（RFC-294 S18 第三步之一）

- **状态**：In Progress（2026-12-08：设计门已过、按其定稿；集中验证与实现门已过，等 exact SHA 的 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S18（第三步：MCP 工具表与操作绑定出 platform）。

## 1. 背景（HEAD `f431a338`，只读调研）

- MCP 工具绑定 107 个操作 id：75 个兼容 id（`implementation: 'compatibility'`）、30 个 resource-catalog 描述符 id、2 个本地 id
  （`mcp.describe-resource.v1`、`mcp.describe-capabilities.v1`，不经 HTTP）。75 个兼容 id 只在 `platform/mcp/operationBindings.ts` 加载时由
  `declareHttpOperation` 声明（`:16-30`）；它们指向的 75 条路由由 9 个 owner 模块的 14 个路由文件注册（task-execution、collaboration、
  resource-catalog、knowledge-evolution、source-control、integration、code-capability、memory、development-automation），路由元数据里不带操作 id。
- 路由注册时（`registerRoute` → `registerHttpOperationProjection`）若这条路由尚无声明，就合成一个 `legacy-http.*` id；随后再加载绑定表就会抛
  “already bound to operation legacy-http…”。生产上不出事只因为 `src/server.ts` 先 import MCP 服务端（从而先加载绑定表）再挂路由；用例靠预加载复现这个顺序
  （`tests/helpers/sharedPoolReset.ts:4-6`，经 `tests/setup.ts:24-41` 在共享应用池模式下加载）。
- 其余 30 个绑定 id 是 resource-catalog 的描述符 id，已在注册时经 `registerOperationRoute` 声明，不受此影响。

## 2. 目标

S18 第三步按调研拆三个 RFC：

- **RFC-670（本 RFC）**：路由元数据可带一个操作引用（纯值 `{ id, method, path }`，由 `platform/operations` 里无副作用的
  `httpOperationRef` 生成；kind 不进引用，按方法推出，与绑定表 75 行一致）；`registerRoute` 在投影前以 `compatibility` 声明它
  （与 `registerOperationRoute` 同一做法），方法 / 路径与元数据不符即抛错。75 个兼容 id 由各 owner 在自己的路由处声明，引用文件放在
  使用它的路由文件同目录（9 个 owner 各一个 `operationRefs.ts`），声明不再依赖 import 顺序；删掉用例的预加载。绑定表本步照旧声明同一批 id
  （相同的重复声明是空操作），随第二步离开 platform。
- 第二步（另立）：50 个具名工具移到 owner 的 `inbound/mcp/`，由 bootstrap 按 HEAD 顺序汇总。
- 第三步（另立）：11 个资源 kind 的数据归 5 个 owner，通用资源工具在 owner 贡献的 kind 数据上运行；S18 的 MCP 退出门守卫。

本 RFC 的验收面：

- **G1**：75 个兼容 id 都由注册其路由的 owner 声明；无论绑定表先加载还是路由先注册，操作目录的内容逐项相同。
- **G2**：MCP 的工具清单、调用结果、`describe_*` 输出与 HTTP 行为不变；操作 id 字符串不变。

## 3. 非目标

- 工具定义与资源 kind 出 platform（第二、三步）；改操作 id 的名字；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：75 个兼容 id 各由恰一条 owner 路由元数据声明；两种加载顺序下操作目录逐项相同（守卫钉住，负对照会红）；用例预加载删掉后，
  受影响的锁随改（5 个，见 design §1.4），共享应用池（`AW_TEST_SHARED_APP_POOL=1`）与默认隔离模式都绿。
- **AC-2**：MCP `tools/list`、`describe_capabilities`、11 个 kind 的 `describe_resource` 输出与 HEAD 逐字节相同，工具调用的分派
  （id、方法、路径、kind、implementation）不变；装配后的操作目录快照（声明、投影、工具、资源、别名、描述符）与 HEAD 逐字节相同。
  对拍在 T4 一次性完成（先在 `f431a338` 录制，再在候选上比对，摘要记入 design §2.3）；守卫长期钉住的是 75 行 id / 方法 / 路径 / kind /
  implementation 与工具依赖闭包，不钉 `tools/list` 全文。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
