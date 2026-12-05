# RFC-650 技术设计：WebSocket 协议机制迁入 platform，频道表归 runtime-management

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `292bd3740`（RFC-649 之后）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **落点**：`platform/websocket/`，不叫 `platform/ws`——`tests/architecture/architectureReport.ts:2362` 的 `/(?:routes|mcp|ws)\//` 不锚定，会把
   `platform/ws/` 当成旧目录。文件：
   - `broadcaster.ts`：原样迁入（类型化广播器、13 个实例、频道键、受众上下文的数据类型）；
   - `revalidation.ts`：由 `ws/revalidationHook.ts` 改名迁入（RFC-649 后它只剩原因 / 目标类型与 `WebSocketRevalidation` 端口，“Hook”已名不副实）；
   - `connections.ts`、`server.ts`：按主体与权柄泛型化（下条）；
   - `registry.ts`：只留频道词汇（`ws/registry.ts:38-52`、`:108-155`）与通用机器（`:157-161`、`:176-246`、`:253-367`、`:376-395`、`:578-580`、`:1023`、
     `:1031-1248`），绑定到一张交入的频道表；
   - `ports.ts`（新）：platform 自有合同。
2. **platform 合同**（`ports.ts`）：
   - `WebSocketPrincipal extends RequestPrincipal`（`platform/http/requestPrincipal.ts:20-27`）加可选的 `authorityRevision`；机器只读
     `user.id`、`source`、`purpose`、`permissions`、`authorityRevision`。整套机器对 `P extends WebSocketPrincipal` 与不透明的权柄 `A` 泛型，同
     RFC-644 的 `McpPrincipal`（`platform/mcp/tools.ts:66`）；
   - 凭据：`WebSocketCredential = OpaqueIdentity<'websocket-credential'>`（与 identity-access 的 `WebSocketCredential` 同一类型，RFC-647）；
   - `WebSocketCredentials<P, A>`：`resolveUpgrade` / `reresolve` / `revalidationKey` / `expiresAt`，与 identity-access
     `public/participants.ts:149-166` 的参与者同形（原参与者结构上满足）；
   - `WebSocketAccountFence<P>`：`verdict(principal) → 'current' | 'closed' | { readonly stale: number }`，同步；判定本身迁入 identity-access；
   - `WebSocketLease`：`{ release(): void }`，连接数据上的通用租约槽，替代写死的 presence 字段（commons-manifest TP-14 所说的泄漏）；
   - 生命周期槽增加 `requestAuthorityRevalidation(userId, revision)`，替代 `IdentityAccessWsBinding`（其 `directAuthority` 从未被读）；
   - 连接实例 `WebSocketConnections` 在使用上非泛型（类型参数取缺省的基础主体与未知权柄，bootstrap 与适配器都用缺省；它只读 `user.id`、`authorityRevision`、凭据与频道声明；它在 provider core 之前构造，泛型版本在
     `bootstrap/daemonApplication.ts` 里会类型不合，设计门应修 1）；擦除后的频道声明、生命周期槽与各端口的成员一律写成方法签名（写成函数型
     属性会破坏擦除句柄与 `P` 的推断）。
3. **频道声明的两个新字段**：
   - `tokenAccess`：该频道是否接受 PAT 令牌打开，替代 `ws/server.ts:503-518` 的 `TOKEN_ALLOWED_WS_CHANNELS`（RFC-640 的先例：令牌闸门留在
     platform，由路由元数据驱动，`platform/http/routeRegistry.ts:279-297`）；
   - `shortCircuitPermission?: Permission`：持有该权限即跳过逐帧门，替代 `:442-444`、`:1130` 的 `resource-acl:bypass` 字面量。
4. **频道表归 runtime-management 的 infrastructure**：`modules/runtime-management/infrastructure/realtimeWebSocketChannels.ts` 收 `ws/registry.ts`
   的策略部分（`:406-572` 的辅助判定、`:582-1007` 的 `WS_CHANNELS`、`:1013-1020` 的 `observationFrameVisible`）与各频道的 `tokenAccess`，写成
   以适配器唯一的频道访问对象为参数的工厂；`composition.ts` 转出工厂（不进 public）。presence 的端口在 `application/ports/realtimePresence.ts`
   （以类型取 identity-access 的 `PresenceConnectionTracker`、`PresenceQuery`）。
   - **为什么不放 application**：`'@/platform/websocket/'` 加入 R2 前缀后（同 RFC-644 对 `platform/mcp/` 的处理，`tests/architecture/census.ts:157-164`），
     application 取广播器即 R2 违例；RFC-294 design.md 第 112 行也不许 application 取 WS 广播器。infrastructure 可取 platform 机制（第 114 行）。
   - **为什么不放 platform 或 bootstrap**：platform 不许带业务策略（第 118 行），bootstrap 不许业务分支（第 119 行）；bootstrap 只负责把表交给适配器。
   - 新增的跨 context 依赖只有 identity-access 的 public 参与者类型（权柄类型边，`rfc294Target.ts:157`、`:183-189`），该对已存在。
5. **授权围栏的判定迁入 identity-access**：`application` 新增判定函数（账户状态与权限修订 → 三种结果），经 `IdentityAccessRuntime`
   （`composition.ts:81-102`）交 bootstrap，bootstrap 包成 `WebSocketAccountFence` 交适配器——`IdentityAccessRuntime.authorityFence` 由
   `accountFence`（判定）取代，`tests/helpers/identityAccessWs.ts`、`rfc317-cross-context-ports.test.ts` 与 rfc359-w5-t19f 的认可清单随之改。原来读失败
   （抛错）按“关闭”处理，结局不变（4401 `auth-expired`）：platform 的发送路径保留对 `verdict()` 的 try/catch——只在 identity-access 里捕获的话，
   广播路径上抛出的错误会被广播器吞掉，连接永远不会以 4401 关闭（设计门应修 3）。identity-access 的 public 撤回 `UserAccessFenceReader`、`AuthorityFenceRecord`（`public/participants.ts:278-281`），
   runtime-management 的 public 撤回 `RealtimeIdentityAccess`（`:62-68`）——架构报告实测只有 `ws/` 读它们。
6. **连接数据带频道声明**：`erasedSpecOf` 今天读模块级的表（`ws/registry.ts:1060-1062`），而连接实例在 provider core 之前构造
   （`bootstrap/daemonApplication.ts:399`）；改为升级时把擦除后的频道声明存进连接数据，重扫与重同步从连接数据取。presence 的释放改为通用租约的释放。
7. **bootstrap**：`daemonApplication.ts` 经 runtime-management 的 composition 建频道表，连同凭据参与者、账户围栏、presence 端口与连接实例交给
   `buildWebSocketAdapter`；交给 bootstrap 其余部分的适配器句柄是非泛型的（`ReturnType<typeof buildWebSocketAdapter>` 在
   `daemonApplication.ts:255`、`daemonSession.ts:46` 会退成约束类型）。其余 bootstrap 文件只改路径。
8. **守卫与账本**（钉旧路径的一律改钉新路径，不许静默失去覆盖）：
   - `tests/architecture/architectureReport.ts`：删 `:343-347` 的 owner 行；`transport-to-db`（`:3021`）加 `platform/websocket`；
   - `tests/architecture/census.ts` 的 R2 前缀加 `@/platform/websocket/`；`tests/architecture/rfc294Gates.ts:662`（domain 不取 WS）改新路径；
   - `.dependency-cruiser.cjs:115` 的 `no-transport-to-db` 与其探针；
   - RFC-624 迁移规则表新增 `RFC650_RULE`（旧前缀 `ws/`，37 → 38 条）；
   - `architecture/counts.json`：`legacy-horizontal-files` 上限 5 → 0；`architecture/commons-manifest.json:617-630` 与 `commons-debt.json` 的锚点；
   - `architecture/commons-debt.json`：TP-09、TP-13 的锚点按内容改指 runtime-management 的频道表（不是 `platform/websocket/registry.ts`）；TP-14 的两处
     泄漏由本 RFC 收口，条目保留（与 findings.md 两向钉死）并记 `resolvedIn: RFC-650 T1`，`rfc317-architecture-ledgers` 的后继 RFC 表加上 RFC-650；
     `commons-manifest.json` 里 `ws-channel-registry` 的审计说明随之改写；
   - `docs/`、`design/RFC-370-crewstation-hosted-deployment/evidence.md:13` 的相对链接（lychee 离线检查）；
   - 新守卫遍历目录，按语料扫描者登记（`corpusScanner`、`minCorpusFiles`），否则 rfc317 的语料下限用例红（设计门应修 5）。
9. **用例**（设计门按 tsgo 与运行结果补全；约 110 个文件只改路径）：
   - 类型检查红的 19 个文件：rfc152 三个、rfc312 两个、rfc649、rfc349 两个、rfc212 两个、rfc317-cross-context-ports、rfc330、rfc225、scheduled-tasks-ws、
     rfc338、ws-auth-multi-token、rfc370-websocket-authentication-adapter、`helpers/identityAccessWs.ts`、`helpers/providerWebSocketScope.ts`；新增
     `tests/helpers/realtimeWebSocketChannels.ts`（按频道访问对象建一张表）；
   - 能编译但运行红的：rfc225 的帧门用例改用建表时的访问对象；rfc380 与 rfc349-websocket-provider 手造的连接数据补频道声明；`FrameGateCtx` 去掉
     `[legacyFixtureField: string]: unknown` 逃生口，九处还传 `db` 的夹具随之删掉这个从不被读的字段；
   - 钉原文的：rfc305（identity-access 导出表、消费者账本、围栏原文）、rfc247、auth-session、rfc203、rfc284-batchc、rfc345、rfc317-stale-assertion-invariants、
     rfc359-w5-t19f、rfc647、rfc349-websocket-provider、rfc212-revalidation-infrastructure；
   - 会静默失去覆盖、改指 `platform/websocket` 的：rfc461、rfc341、rfc345、rfc347、rfc355、rfc441、rfc639、rfc478、rfc493、rfc310、rfc339、rfc420、rfc421、
     rfc349-provider-cutover、rfc629 的两张单例表；
   - import 路径按语法树改写，不用文本替换：rfc639 / rfc640 / rfc644 里故意写 `@/ws/` 的负对照与历史注释保持原样。
10. **runtime-management 撤回两个兼容名**：`RealtimeCredential`、`RealtimeCredentialAccess`（`public/participants.ts:21-24`）迁移后没有生产代码读，
    只剩两个用例文件，改为以同名本地别名取 identity-access 的类型（设计门小项）。

## 1. 改动

| 范围                                                                           | 改动             |
| ------------------------------------------------------------------------------ | ---------------- |
| `ws/` 五个文件 → `platform/websocket/` 五个文件 + `ports.ts`                   | §0 第 1～3、6 条 |
| `modules/runtime-management/`：频道表、presence 端口、composition、public 撤回 | §0 第 4 条       |
| `modules/identity-access/`：围栏判定、`IdentityAccessRuntime`、public 撤回     | §0 第 5 条       |
| `bootstrap/`（6 个文件）、约 20 个发布方模块文件（只改路径）                   | §0 第 7 条       |
| 守卫、账本、用例（约 170 个文件）                                              | §0 第 8 条       |

## 2. 读者与锁

读这些文件或路径的守卫与用例逐条列在 §0 第 8、9 条（改钉、补覆盖与只改路径三类）；集中验证与两道门补全的部分见 §7、§8。

## 3. 行为对拍

- 升级拒绝的顺序与状态码：503 `ws-admission-closed` → 404 → 401（含适配器的 401 / 403）→ 令牌只许 MCP → 令牌不许该频道（`spec.tokenAccess`）→
  频道门的 403 → 503 → 426；
- 日志：按账户重扫失败的告警由 `ws.server` 记录器改为 `ws.revalidate`（只差日志分类，行为不变）；
- 账户围栏的三种结果与读失败：当前 → 发送；关闭 / 读失败 → 4401 `auth-expired`；修订过期 → 冻结并请求按账户重扫；
- 频道的行级旁路、逐帧门、回放、presence 的安装 / 快照 / 重同步、换 provider 的 1012 关闭——既有用例覆盖；令牌准入此前只有放行一侧有用例，
  `rfc349-websocket-admission` 补三例（通用令牌开 presence 得 403 `token-forbidden-channel`、开 tasks 通过令牌检查、MCP 专用令牌得 403
  `token-mcp-only`）；新守卫补 `tokenAccess` 的穷尽性（每个频道都声明）与 platform 不取模块。

## 4. 测试策略

新增 `tests/rfc650-websocket-into-platform-boundary.test.ts`：① `src/ws/` 不存在、`platform/websocket/` 不取 `@/modules/*`、没有权限字面量与按
频道名的分支；② 频道表在 runtime-management 的 infrastructure，每个频道都声明 `tokenAccess`；③ 账户围栏三种结果与读失败的关闭（经真实
identity-access 判定）；④ 负对照。登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **偏离一**：platform 仍列着全部业务频道的词汇——三张按 kind 的映射（13 个频道）、13 个广播器实例与它们的键、`broadcaster.ts:110-177` 的业务受众
  类型；新增频道仍要改 platform（设计门应修 6）。随“频道策略按 owner 细分”的后继一并处理。
- **偏离二**：广播器原样迁入，`resetBroadcastersForTests` 仍是 platform 里的模块级重置钩子（RFC-294 design.md 第 128 行不许组合根以外的重置钩子；
  单例普查看不见它，因 `.reset()` 调在循环变量上）。改为组合根构造的广播器要改 24 个发布方、109 个调重置的用例与 51 个直接用实例的用例，
  另立后继。
- **余项**：频道策略分到各 owner 模块；广播器改为组合根实例；S14 第 8 项的最后一条（技能启动复核）。

## 6. RFC-294 演进

- **本步承担**：`legacy-horizontal-files` 5 → 0；WebSocket 协议机制进 platform，频道策略回到频道授权的 owner，围栏判定回到 identity-access。
- **留下**：见 §5。

## 7. 设计门记录

派生只读 subagent（只审功能）在临时副本里按本设计完整改写（221 个文件：41 个源文件、174 个用例、4 个账本、`.dependency-cruiser.cjs` 与 RFC-370 的
`evidence.md`），跑了 tsgo、eslint、429 个用例文件（4,133 例，SQLite）、前后两份架构报告与单二进制构建（编译出的 daemon 对 `/ws/bogus`、无令牌、
daemon 令牌分别回 404 / 401 / 403，与今天相同）。无阻断。

- **应修 1**：泛型的连接实例在 bootstrap 类型不合。采纳：连接实例非泛型，声明成员写成方法签名（§0 第 2 条）。
- **应修 2**：§0 第 8 条与 §2 低估了用例改动面。采纳：清单见 §0 第 9 条；import 按语法树改写，保留负对照。
- **应修 3**：写明取代 `IdentityAccessRuntime.authorityFence` 的东西，platform 保留对 `verdict()` 的 try/catch。采纳（§0 第 5 条）。
- **应修 4**：commons 账本的锚点按内容改指、TP-14 记为本 RFC 收口。采纳（§0 第 8 条）。
- **应修 5**：新守卫按语料扫描者登记。采纳。
- **应修 6**：§5 漏了“platform 仍列着全部业务频道词汇”的偏离。采纳。
- **小项**：
  - 采纳：撤回 runtime-management 的两个兼容名（§0 第 10 条）；§3 补全拒绝顺序与日志分类；两处过期注释
    （`identity-access/domain/userPresence.ts:35`、`localCredentialAdmission.ts:62`）。
  - 不采纳：`tokenAccess` 改用 HTTP 路由的 `'allow' | 'never'` 词汇——频道声明里的布尔值已清楚，改名要动 25 个用例文件，只换命名；
    `WebSocketAccountFence` 去掉 `P` 参数——保留它让判定直接收主体形状，不改。
- **核实为正确的**：§0 第 1 条的行号；R2、`transport-to-db`、dependency-cruiser 与 RFC-624 规则的改指（depcheck 探针通过）；`counts.json` 5 → 0；
  `platform/websocket` 只取 platform、shared 与 bun；频道表在 runtime-management infrastructure 通过 R2、模块分层、组装规则与 context DAG（无新增
  context 对）；撤回之后各 context 未消费的 public 名字为 0；`ReturnType<typeof buildWebSocketAdapter>` 非泛型；拒绝顺序、行级旁路（恰为 workflows、
  workgroups、memories 三个频道）、帧门、回放、presence（两处 `closing` 检查与只释放一次）、重扫从连接数据取声明、围栏三种结果与抛错、换 provider
  的 1012 关闭均与今天相同。

## 8. 实现门与集中验证记录

- **集中验证**：
  - tsgo、eslint、oxlint、prettier 无告警；
  - 选出的 498 个后端用例文件（引用 WebSocket / 实时 / presence / 重新校验 / 凭据的用例、正则里写着 `ws` 的守卫与 `tests/architecture/` 整目录）
    5,437 例，3 例红：
    - `rfc305-architecture-lock` 的消费者清单：撤回兼容名后 runtime-management 的 public 只剩一条（权柄类型）导入，清单里重复的一行删去；
    - `rfc294-architecture-preflight` 的能力伪造判定：频道表工厂名为 `create*` 且返回类型里带身份类型，被当成能力 owner 工厂；它不铸任何能力，
      改名 `buildRealtimeWebSocketChannels`（与 platform 的 `buildWebSocketAdapter` 同一叫法）并写明理由——设计门的模拟没选到这个用例；
    - `rfc167-dynamic-workflow-engine` 的 approve 一例：四路并行负载下超过它自设的 5 秒结算期限，与 RFC-649 时归因的同一既有时序余量（新旧
      代码一致），未改；
  - 修复后复验：上述两个守卫与新守卫 37 例、经频道表工厂的 27 个用例文件 242 例全过。
- **实现门**（派生只读 subagent，只审功能）无阻断：
  - 应修 1：`rfc438-scheduled-tasks-into-integration` 的 WebSocket 一条仍只认 `@/ws/`，从此空转。采纳：同时认 `@/platform/websocket/`；
  - 应修 2：`rfc647` ③ 的扫描丢了频道表（同样处理连接数据）。采纳：把频道表文件加进语料，头注释随之改；
  - 应修 3：令牌准入改写后只有放行一侧有端到端用例。采纳：见 §3；
  - 小项（采纳）：§0 第 2 条“非泛型”的措辞、§2 补全、§3；`rfc225`、`scheduled-tasks-ws` 两处死字段（`db`、`channels`）删去；TP-09 锚点改指令牌准入的
    注释块；新守卫的权限字面量判定跳过类型位置与模块说明符（与注释、用例标题一致，并补两行探针）；过期注释（server.ts 三处、revalidation.ts、频道表
    两处、rfc305、rfc624 的规则数、dependency-cruiser）；`rfc355` 与 `intent/ports/intentSessionEvents.ts` 的历史句恢复原貌并加注新位置；
    guard-manifest 新条目的键序；
  - 小项（不采纳）：`rfc312-impl-gate-fixes` 的关闭竞态用例改走频道表的 `onOpenExtra`——本地助手调的是同一个 `installLease` 与同一个 presence
    打开函数，改走 `onOpenExtra` 还会经假连接发 presence 快照、改变该用例的可观测面；声明的接线由 `rfc312-presence-channel` 覆盖。
- **实现门核实为正确的**：`broadcaster.ts`、`revalidation.ts` 与 HEAD 逐字节相同（注释除外）；13 个频道声明与旧 `WS_CHANNELS` 逐项相同（只差闭包、
  `tokenAccess`、`shortCircuitPermission`），`tokenAccess` 与旧集合、`shortCircuitPermission` 与旧旁路标记一一对应；拒绝顺序与码、打开时的代数复核、
  关闭顺序、心跳与 1012 不变；围栏判定与旧内联判定相同；presence 两处 `closing` 检查与只释放一次；bootstrap 交出的对象与以前相同；守卫与账本
  改指完整，`legacy-horizontal-files` 为 0；新守卫有判别力；`bun build src/main.ts` 打包通过。
- **实现门修改后复验**：改动涉及的 12 个用例与守卫文件 200 例、令牌准入三例所在文件等 21 例、读改动文件的 28 个用例文件 274 例全过。
