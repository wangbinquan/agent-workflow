# RFC-655 技术设计：code-capability 读代码托管与仓库事实改经 owner 端口

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `afceae804`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **逐条去向**：

   | 表                    | 文件（行号）                                                                | 读什么                                                  | 去向                                                             |
   | --------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------- |
   | `webhookEndpoints`    | `code-capability/infrastructure/repoEndpointRead.ts`（`:11-17`）            | 启用的端点 `{ id, provider }`                           | integration 的代码托管事实读 `listEnabledEndpoints()`            |
   | `codeHostConnections` | 同上（`:27-36`）                                                            | 连接 `{ provider, baseUrl, repositoryUrlPrefixesJson }` | 同上 `listConnections()`                                         |
   | `cachedRepos`         | 同上（`:18-26`）                                                            | 仓库的 `urlRedacted`                                    | source-control 的仓库身份读加 `redactedUrl(repoId)`              |
   | `webhookTriggers`     | `code-capability/infrastructure/capabilityMatrixRead.ts`（`:42`、`:76-90`） | 端点下 `launchKind = 'code-round'` 的触发器             | integration 的代码托管事实读 `listCodeRoundTriggers(endpointId)` |

2. **端口与装配**：
   - **code-capability（消费方）**：保留自己的 `RepoEndpointReadPort`（`resolveRepoEndpoint` 用它）；新增 `CodeRoundTriggerReadPort`；两者成一份记录
     `CodeCapabilityCodeHostPorts { endpoints, triggers }`，由 `composeCodeHistoryQueries` 必填接收、交给能力矩阵读模型（`createCapabilityMatrixRead(db, agents, codeHost)`）。
     删除 `infrastructure/repoEndpointRead.ts`。
   - **integration（owner）**：新的 infrastructure 读 `createCodeHostFactQueries(db)`（三条 SQL 从 code-capability 逐字搬来），经 integration 的组合出口交给 bootstrap。
   - **source-control（owner）**：`createRepositoryIdentityQueries(db)` 加 `redactedUrl(repoId)`（SQL 逐字搬来）——脱敏 URL 本来就是仓库对外可见的身份。
   - **bootstrap**：一个装配函数用这两份 owner 读拼出 code-capability 的端口记录，`daemonHttpComposition` 交入；用例走同一个装配函数。
   - 不新增模块之间的依赖边：三方互不导入，只由 bootstrap 连接（与 RFC-565 交仓库身份读、`CapabilityAgentExistence` 交代理存在性的做法相同）。
3. **账本**：JSON 账本删这 4 条（112 → 108），门的集合同步减 4。

## 1. 改动

| 范围                                                                                                                                                                                                  | 改动             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| code-capability：`application/ports/repoEndpointRead.ts`（加触发器端口与记录）、`infrastructure/capabilityMatrixRead.ts`、`infrastructure/repoEndpointRead.ts`（删）、`composition/historyQueries.ts` | 消费端口必填     |
| integration：新 `infrastructure/codeHostFactQueries.ts`、组合出口                                                                                                                                     | owner 实现       |
| source-control：`infrastructure/repositoryIdentityQueries.ts`                                                                                                                                         | 加 `redactedUrl` |
| `bootstrap/`：装配函数、`daemonHttpComposition.ts`                                                                                                                                                    | 交入             |
| 账本：`tests/fixtures/rfc395-module-table-ownership-debt.json`                                                                                                                                        | 删 4 条          |

## 2. 随改的用例

构造能力矩阵或代码查询的用例（`module-contract-code-capability`、`rfc304-code-metrics`、`rfc304-code-queries`、`rfc309-template-upstream-wiring`、
`rfc349-code-history-composition`、`rfc349-code-matrix-postgresql-adapter`、`rfc359-w4-b5a-adapters` 等，由设计门按模拟列全）改为交入同一个装配函数的结果。

## 3. 行为对拍

每条与原查询逐项同结果、同语句数，两个引擎一致；能力矩阵的格子与 `resolveRepoEndpoint` 的判定不变。

## 4. 测试策略

新增 `tests/rfc655-code-capability-table-access-boundary.test.ts`，登记 `architecture/guard-manifest.json`：

1. **账本与扫描**：4 个（表、文件）对不在门的跨 context 集合里（语料下限），JSON 账本不含它们；code-capability 的源码不再引用这四张表。
2. **接线**：`composeCodeHistoryQueries` 的代码托管端口必填（条件类型断言）；bootstrap 的装配函数用 integration 与 source-control 的读。
3. **双引擎对拍**（播种行）：三条 integration 读与仓库 URL 读和内联的原 SQL 逐项比对——只取启用的端点、触发器按端点与 `code-round` 过滤、缺失的仓库返回 null。
4. **负对照**：4 处任一处重新引用对方的表会被门认出。

## 5. 偏离与余项

- **无偏离**。
- **余项**：S17 其余约 10 批（RFC-654 design 附录 A）。

## 6. RFC-294 演进

- **本步承担**：S17 第二批，模块 JSON 账本 112 → 108；code-capability 不再持有别的 context 的读实现。
- **留下**：见 §5。
