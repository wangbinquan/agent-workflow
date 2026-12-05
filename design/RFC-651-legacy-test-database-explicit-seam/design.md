# RFC-651 技术设计：旧测试库的 daemon 令牌放行改为显式测试入参

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `ff60561d3`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **生产代码**：
   - `db/client.ts`：删除 `legacyDaemonTestDbs`、`allowsLegacyDaemonTestAccess`、`registerLegacyDaemonTestFixture`（`:446-461`）与
     `createInMemoryDb` 里的登记（`:477`）；`CreateInMemoryDbOptions.bootstrap` 的说明改为只描述夹具的首管理员状态。
   - 删除 `modules/identity-access/infrastructure/legacyDaemonTestAccess.ts`。
   - `modules/identity-access/composition.ts`：`CreateAuthRuntimeInput`（`:281`）增加
     `readonly legacyDaemonTestAccess?: boolean`（说明：只给测试夹具用，缺省为假），`:298` 改为 `input.legacyDaemonTestAccess === true`；
     删去 `:17` 的 import。
   - `bootstrap/daemonModules/providerCore.ts`：`DaemonProviderCoreCommonInput`（`:75`）增加同名可选字段，`:170` 转交。
   - `bootstrap/daemonApplication.ts`：`DaemonApplicationTestSeams`（`:212-237`）增加同名可选字段，组装 provider core 时（`:399` 起）转交。
   - CLI（`bootstrap/commandBootstraps.ts:58`）不改：不传即为假，与原来相同（它的库从不登记）。
2. **为什么是显式入参**：开关只在测试里为真；放在测试接缝上，生产路径一眼可见“不传即为假”，不再有按句柄身份查的模块级登记表。
   另一条路——把登记表挪进测试助手——仍要生产代码去查它；按库里的数据推导开关则让生产行为取决于库内容，都不取。
3. **测试**：
   - 夹具：`tests/helpers/eachProvider.ts`（`:25`、`:2317`、`:2333`）与 `tests/helpers/testDatabase.ts`（`:15`、`:182`、`:248`）不再登记；
     `ProviderApplicationBinding`（`eachProvider.ts:209`）带一个按 `options.bootstrap` 推出的开关；`tests/migration-freeze.ts`（`:45`、`:263`）同样；
   - 助手：`helpers/providerHttpApplication.ts` 取“入参 ?? 绑定 ?? 真”；`helpers/auth/authRuntime.ts` 缺省为真；`helpers/realtimeRuntime.ts`
     在 `:150`、`:162` 取“绑定 ?? 真”（'required' 的夹具因此仍为假），`:88` 只有 `createInMemoryDb()` 的调用方，传真；
     `helpers/daemonEmployeeAutomationBundle.ts` 转交绑定的值（否则 rfc383 / rfc384 / rfc396 / rfc628 的 31 处构造由真变假）；
   - 自己组装认证运行时、并在 'ready' 夹具上出示 daemon 令牌的用例传入（设计门按“旧登记表作影子、逐次构造对比”的探针补全）：
     `rfc647-websocket-credential-opaque-handle-boundary.test.ts:54` 传真，`rfc380-daemon-module-bundles.test.ts:61` 传绑定的值；
   - `tests/architecture/rfc392-unified-test-entry.test.ts:24-37` 钉着 `DaemonApplicationTestSeams` 的成员，加上新接缝；
   - 钉住旧登记表的用例改钉新入参：`rfc359-w31-provider-fixture-registration`（整个文件）、`rfc395-target-test-database`（`:14`、`:129`、`:134`）、
     `rfc639-identity-access-authentication-family-boundary`（`:466-480`、`:696`）；
   - RFC-629 的 `db-client-fixture-mutator` 规则不改钉、直接删除（四个分支、负对照与被禁符号）：新入参没有可钉的模块状态，符号撤掉后规则只剩
     对 `db/client` 的命名空间 / 副作用导入的禁令，已无意义；`db/client.ts` 自动离开单例文件表，两个 SQLite 池的分类不变；安全单例表里的
     `db/client.ts` 一条随之删去。
4. **账本**：`module-singleton-exceptions.json` 的 `pending` 去掉 `legacy-test-database` 一族；`rfc546` 的 `MAX_PENDING` 3 → 2、`FAMILIES` 去掉它。

## 1. 改动

| 范围                                                                        | 改动                 |
| --------------------------------------------------------------------------- | -------------------- |
| `db/client.ts`、identity-access 的转接文件与 `composition.ts`               | 撤登记表，改显式入参 |
| `bootstrap/daemonModules/providerCore.ts`、`bootstrap/daemonApplication.ts` | 测试接缝转交         |
| 测试夹具、助手与用例                                                        | §0 第 3 条           |
| 账本                                                                        | §0 第 4 条           |

## 2. 读者与锁

- 架构报告的可变单例去掉 `db/client.ts` 一条；其余由集中验证逐条核对，列入实现门记录。

## 3. 行为对拍

既有用例覆盖：'ready' 夹具上 daemon 令牌得 daemon 身份（HTTP 与 WebSocket），'required' 夹具上按首管理员规则拒绝（`rfc221-auth-policy`、
`auth-routes` 的 bootstrap 用例、`rfc349` 的 WebSocket 准入）。新守卫补：生产代码里没有模块级登记表；开关缺省为假；只经测试接缝置真。

## 4. 测试策略

新增 `tests/rfc651-legacy-test-database-explicit-seam-boundary.test.ts`：

- ① `packages/backend/src` 全部源文件（至少 3,000 个，含 `db/client.ts`；测试里冻结的 epoch-1 拷贝不在扫描内）不再出现登记表与三个函数名（只认标识符，注释与字符串不算），单例判据在 `db/client.ts`
  上为空，`pending` 没有该族；
- ② 在 `describeEachProvider` 的双引擎夹具上（缺省 'ready' 与 `{ bootstrap: 'required' }` 各一组；用 `createInMemoryDb()` 会让 rfc359-w5-t19f 的
  只 SQLite 计数上升）：'ready' 上不传或传假 → daemon 令牌解析为空，传真 → daemon 身份；'required' 上不传 → daemon 身份（按首管理员规则）；
- ③ 生产代码里写这两个开关的恰是四处（组合根的 `=== true`、运行时的 `?? false`、provider core 与测试接缝的转交），没有简写、没有展开进
  `createAuthRuntimeFor` / `composeDaemonProviderCore` 的实参，CLI 不传；
- ④ 负对照：伪造的登记表（标识符认得出、注释与字符串不算、写入函数认得出）、provider core 里写死的真、别处的简写、两种展开。

登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**。
- **余项**：技能启动复核的两条单例（S14 第 8 项的最后一条后继）。

## 6. RFC-294 演进

- **本步承担**：待迁单例 3 → 2。
- **留下**：见 §5。

## 7. 设计门记录

派生只读 subagent（只审功能）在临时副本里按本设计完整改写，用“旧登记表作影子、在每次 `createAuthRuntimeFor` 处对比新旧开关”的探针跑了
按导入图选出的 489 个用例文件（1,603 次构造），再跑 `tests/architecture/` 整目录与钉原文的用例，共 691 个文件、5,966 例。方法可行，无阻断。

- **应修 1**：`rfc392-unified-test-entry` 钉着测试接缝的成员表。采纳（§0 第 3 条）。
- **应修 2**：两个用例自己组装认证运行时并出示 daemon 令牌（字段可选，类型检查看不见）。采纳。
- **应修 3**：新守卫的 ② 要用双引擎夹具，否则 rfc359-w5-t19f 的只 SQLite 计数红。采纳（§4）。
- **应修 4**：RFC-629 的规则删除而不改钉。采纳。
- **应修 5**：知道夹具状态的助手转交绑定的值，逐处与旧值一致。采纳。
- **小项与无结局差异的偏差**（都不在已完成首管理员设置的库上出示 daemon 令牌，结局不变，记录在此）：
  - 由真变假：`rfc349-daemon-provider-core.test.ts:159`、`rfc359-w7-catalog-composition-roots.test.ts:301`、`rfc391-neutral-daemon-graph.test.ts:53`
    （经不带测试接缝的 `composeDaemonApplication`）与 `rfc647…:114`（CrewStation 适配器从不读这个开关）；
  - 由假变真：`helpers/productionPerformanceApplication.ts:106` 的助手缺省，及 `scripts/perf-run.ts:365`、`:481` 与 `scripts/perf-bench.ts:125`
    的同一路径。它们的库是 rfc359-w14 / 性能语料未登记的 `openDb` 文件库（语料种子已标首管理员完成，`scripts/perf-seed.ts:124-127`），但出示的是
    个人访问令牌（`scripts/perf-corpus.ts:59`），准入先判 PAT（`localCredentialAdmission.ts:152`）再到 daemon 令牌分支（`:167`），结局相同（实现门订正
    了原先“库仍需首管理员”的理由）；
  - `tests/helpers/epoch1Protocol/sqliteClient.ts:438-452`、`:509` 自带一份没人读的登记表副本：那是冻结的 epoch-1 协议拷贝，不动；
  - rfc546 的头注释与 RFC-629 安全单例表里 `db/client.ts` 一条的过期文字，已改。
- **核实为正确的**：生产恒为假（只有 `providerCore.ts:170` 与 `commandBootstraps.ts:58` 组装认证运行时；`daemonSession.ts:265` 不带测试接缝，
  rfc392 已钉；CLI 不传；维护进程不组装认证运行时；CrewStation 适配器不读）；旧登记表在 `createInMemoryDb('ready')` 之外为真的夹具（SQLite
  内存与文件库、PostgreSQL 测试库、eachProvider 每次 beforeEach 的客户端与模板克隆、冻结的 epoch-1 库）都由绑定的“`bootstrap !== 'required'`”
  逐个复现；派生句柄（事务、代理、拷贝）从未登记，探针也没有发现由它们组装的认证运行时；架构报告各门不变，可变单例 31 → 30。

## 8. 实现门与集中验证记录

- **集中验证**：tsgo、eslint、oxlint、prettier 无告警；工作树架构报告各门计数不变（可变单例 31 → 30）；选出的 768 个后端用例文件（含
  `tests/architecture/` 整目录）6,053 例全过。
- **实现门**（派生只读 subagent，只审功能）无阻断：
  - 应修（文档）：§7 里性能助手一条的理由不对，已按 PAT 先判订正，并补上两个性能脚本；
  - 小项：`rfc359-w31` 改写时丢了两条与登记表无关的钉（PostgreSQL 每例重置后立即清代写缓存、状态绑定本库的应用绑定——后者正是开关到达
    PostgreSQL 用例的途径），已补回并带负对照；助手的“?? 真”缺省加注释写明前提（手造绑定在 `createInMemoryDb()` 上，'required' 的库须传假）；
    `rfc639` 头注释、提案 §4 的“结局”、§4 ① 的扫描范围已改。
- **实现门核实为正确的**：生产只有 provider core 与 CLI 组装认证运行时，开关只从测试接缝来，`daemonSession` 不带测试接缝、换 provider 经它重组；
  harness 的绑定覆盖模板克隆、全新安装、冻结 epoch-1 与各附加库，与原先每例登记逐一相同；22 个手造绑定都在 'ready' 库上；由真变假的四处都不
  出示 daemon 令牌；没有只在 PostgreSQL 上的缺口；新守卫在两个引擎上都有判别力，manifest 字段与账本用例一致。
