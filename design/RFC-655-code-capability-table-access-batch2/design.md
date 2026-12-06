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

2. **端口与装配**（按设计门修订）：
   - **code-capability（消费方）**：保留自己的 `RepoEndpointReadPort`（`resolveRepoEndpoint` 用它）；在同一端口文件里新增 `CodeRoundTriggerFact`、
     `CodeRoundTriggerReadPort` 与记录 `CodeCapabilityCodeHostPorts { endpoints, triggers }`。能力矩阵读模型 `createCapabilityMatrixRead(db, agents, codeHost)`；
     `composeCodeHistoryQueries(db, agents, history, codeHost)`——记录放在**第四个**参数：`rfc523-…-required-selections-boundary` 锁定第三个参数是必填的
     `history`。两处都必填（条件类型断言锁定）。删除 `infrastructure/repoEndpointRead.ts`；`application/resolveRepoEndpoint.ts` 里没有任何调用方的
     `providerForRepo` 与 `resolveCodeHostEndpointId` 一并删除（删除优于留着吃这个端口）。
   - **integration（owner）**：新的 `infrastructure/codeHostFactQueries.ts`，`createCodeHostFactQueries(db)` 提供 `listEnabledEndpoints`、`listConnections` 与
     `listCodeRoundTriggers(endpointId)`，三条 SQL 从 code-capability 逐字搬来，经 `integration/composition.ts` 交给 bootstrap（同 RFC-565 的做法）。
   - **source-control（owner）**：`createRepositoryIdentityQueries(db)` 加 `redactedUrl(repoId)`（SQL 逐字搬来）——脱敏 URL 本来就是仓库对外可见的身份。
   - **bootstrap**：新文件 `bootstrap/codeCapabilityCodeHost.ts` 的 `composeCodeCapabilityCodeHostPorts(db): CodeCapabilityCodeHostPorts`（保留返回类型标注：
     这是 integration 推断出的行类型——如 `provider` 枚举——与 code-capability 端口唯一的对照处），登记进 `tests/architecture/census.ts` 的 `BOOTSTRAP_FILES`
     （否则入站规则把它的三条边记成越界）；唯一的生产构造点 `daemonHttpComposition.ts:274` 交入；用例走同一个函数。
   - 不新增模块之间的依赖边：三方互不导入，只由 bootstrap 连接（与 RFC-565 交仓库身份读、`CapabilityAgentExistence` 交代理存在性的做法相同）。
3. **账本**：JSON 账本删这 4 条（112 → 108），门的集合同步减 4。

## 1. 改动

| 范围                                                                                                                                                                                                                                                                | 改动             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| code-capability：`application/ports/repoEndpointRead.ts`（加触发器端口与记录）、`application/resolveRepoEndpoint.ts`（删两个无调用方的函数）、`infrastructure/capabilityMatrixRead.ts`、`infrastructure/repoEndpointRead.ts`（删）、`composition/historyQueries.ts` | 消费端口必填     |
| integration：新 `infrastructure/codeHostFactQueries.ts`、`composition.ts` 出口                                                                                                                                                                                      | owner 实现       |
| source-control：`infrastructure/repositoryIdentityQueries.ts`                                                                                                                                                                                                       | 加 `redactedUrl` |
| `bootstrap/`：新 `codeCapabilityCodeHost.ts`、`daemonHttpComposition.ts`                                                                                                                                                                                            | 交入             |
| 账本与登记：`tests/fixtures/rfc395-module-table-ownership-debt.json`（删 4 条）、`tests/architecture/census.ts`（`BOOTSTRAP_FILES`）、`architecture/guard-manifest.json`                                                                                            | —                |

## 2. 随改的用例

设计门模拟实测（tsgo 17 错 / 11 个文件，另 1 个运行时才红）：

- **构造能力矩阵或代码查询**（交入 `composeCodeCapabilityCodeHostPorts(db)`）：`module-contract-code-capability`、`rfc304-code-metrics`、`rfc304-code-queries`、
  `rfc309-template-upstream-wiring`、`rfc349-code-history-composition`、`rfc349-code-matrix-postgresql-adapter`、`rfc359-w8-code-capability-read-conformance`、
  `rfc395-history-response-parity`、`rfc602-code-history-query-index`；`rfc359-w4-b5a-adapters` 改用装配函数的 `endpoints`。
- **名册**：`rfc349-code-capability-provider-boundary` 的适配器名册去掉 `repoEndpointRead.ts`，改断言它不存在（该文件在共享批池里，不加导入）。
- **RFC-565 的未绑定句柄用例**：`rfc565-bound-owner-reads-boundary` 加 `redactedUrl`。

## 3. 行为对拍

每条与原查询逐项同结果、同语句数，两个引擎一致；能力矩阵的格子与 `resolveRepoEndpoint` 的判定不变。

## 4. 测试策略

新增 `tests/rfc655-code-capability-table-access-boundary.test.ts`，登记 `architecture/guard-manifest.json`（语料下限 701）。设计门的 15 种突变（去掉端点的启用过滤、
去掉触发器的 `code-round` 或端点过滤、给触发器加启用过滤、daemon 交替身、`historyQueries` 交替身、账本加回键、URL 读接到 `existingIds`、`redactedUrl` 读 `urlEnc`、
装配函数忽略端点、端点未解析时仍读触发器等）在既有用例下大多是绿的，本守卫逐一咬住：

1. **owner 读与原 SQL 对拍**（双引擎，原 SQL 内联为预言）：播种一个停用的端点、两个 provider 的连接、四个触发器（端点 A 的 `code-round`、A 上停用的 `code-round`、
   A 的 workflow 类、端点 B 的 `code-round`）；仓库 URL 有值、URL 列为 null、仓库不存在三种；每个方法一条 SELECT。
2. **经装配函数端到端的矩阵格子**：GitHub / GitLab 并列由仓库 URL 判给 GitHub，外加第二个停用的 GitHub 端点——`ci-fix`（停用的 `code-round` 触发器也算）配置了
   代码托管、有触发器、有唤醒源；`mr-review`（只有 workflow 触发器）无触发器；`mr-comment-fix`（触发器在另一端点）无触发器；共 5 条 SELECT。没有仓库行时：未配置、
   4 条 SELECT、不读触发器。
3. **源码锁**：daemon 把 `composeCodeCapabilityCodeHostPorts(input.db)` 作第四个参数交入；`historyQueries` 把 `codeHost` 交给矩阵读；矩阵只在 `endpoint.ok` 时读触发器；
   装配函数每个方法绑到对应的 owner 方法；两处参数必填（条件类型断言）。
4. **扫描**：4 个键既不是在用的跨越、也不在账本里；code-capability 没有文件引用这四张表；`repoEndpointRead.ts` 已不存在；正对照（owner 文件引用自己的表、不产生跨越）；
   负对照（四张表任一张加回 `capabilityMatrixRead.ts`、逐字搬到同模块别的文件）。
5. 三个 context 互不导入。

## 5. 偏离与余项

- **无偏离**。
- **余项**：S17 其余约 10 批（RFC-654 design 附录 A）。删掉的两个函数（`providerForRepo`、`resolveCodeHostEndpointId`）在 HEAD 上没有调用方。

## 6. RFC-294 演进

- **本步承担**：S17 第二批，模块 JSON 账本 112 → 108；code-capability 不再持有别的 context 的读实现。
- **留下**：见 §5。

## 7. 设计门记录

派生只读 subagent（只审功能）在临时副本里整批模拟（24 个文件）：无阻断。SQLite 605 个用例文件 5,101 例（5,090 过、11 跳过、0 败），PostgreSQL 17.12 上 10 个文件
121 例全过；架构报告 `--gates` 前后逐字节相同，门的集合 112 → 108（恰好这 4 条）。处置：

- **应修（全部采纳）**：S1 随改用例清单不全（补 3 个编译错的文件与适配器名册，§1 补 census 与 guard-manifest）；S2 记录放第四个参数（RFC-523 锁定第三个）；
  S3 装配函数的文件名与 `BOOTSTRAP_FILES` 登记；S4 守卫要播种被过滤掉的行并经装配函数端到端（§4）。
- **小项（全部采纳）**：N1 删两个无调用方的函数；N2 §4 写明 URL 列为 null 与停用触发器仍算；N3 RFC-565 未绑定句柄用例加 `redactedUrl`；N4 装配函数保留返回类型标注。

## 8. 集中验证记录

- 以设计门的模拟补丁为底，加删两个无调用方的函数与 RFC-565 用例的 `redactedUrl`。tsgo 0 错；改动的 25 个文件 eslint `--max-warnings 0`、oxlint、prettier 无告警。
- 架构报告（工作树对 HEAD）：各门集合不变。
- 选出的 189 个用例文件（全部改动用例、`tests/architecture/` 整目录、引用改动源码或改动辅助文件的用例）在 SQLite 上 1,767 例：1,763 过、4 跳过、0 败。
- PostgreSQL：实现门在 tmpfs `postgres:17.12` 上跑了全部 13 个改动或新增用例文件（两个引擎 234 例）与 6 个相邻文件（82 例），全过。

## 9. 实现门记录

另起的派生只读 subagent（只审功能）：无阻断、无应修。逐条对 HEAD 读过（三条 integration 语句与 URL 读逐字相同，`resolveRepoEndpoint.ts` 除删去的两个函数外逐字节相同，
矩阵的读取次序与“端点解析成功才读触发器”不变）；另把 HEAD 的两个原文件拷进临时树作参照，在两个引擎上跑 11 种场景（停用端点与各触发器过滤、GitHub 并列由 URL 判定、
GitLab 前缀与坏前缀、URL 为 null、仓库行缺失、两个连接命中同一主机、没有连接、两个启用的 GitLab 端点等）共 22 例：行、就绪 / 问题 / 修复动作与带绑定值的 SQL
逐条相同。唯一生产构造点是 `daemonHttpComposition.ts`，托管部署走同一条；CLI 不建矩阵。PostgreSQL 见 §8；架构目录 SQLite 1,505 过、4 跳过。23 种突变 22 种被咬住
（多数由本守卫，`BOOTSTRAP_FILES` 由 `rfc317-module-boundary`，`codeHost` 改为可选或给缺省值由 typecheck）。小项（采纳）：

- N1 daemon 接线的源码锁只匹配调用文本，人为改写成“真调用 && 替身调用”能绕过：锁改为锚定整条初始化语句（含其后的 `const codeReads`）；
- N2 §0 一行内联代码跨行、缩进丢失：改写；
- N3 §8 补 PostgreSQL 结果。
