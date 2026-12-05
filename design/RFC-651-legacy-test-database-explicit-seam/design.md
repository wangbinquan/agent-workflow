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
   - 助手：`helpers/providerHttpApplication.ts` 取“入参 ?? 绑定 ?? 真”；`helpers/auth/authRuntime.ts` 缺省为真；`helpers/realtimeRuntime.ts` 传真；
   - 直接组装认证运行时、并在 'ready' 夹具上用 daemon 令牌的用例传真（设计门按 tsgo 与运行结果补全清单）；
   - 钉住旧登记表的用例改钉新入参：`rfc359-w31-provider-fixture-registration`（整个文件）、`rfc395-target-test-database`（`:14`、`:129`、`:134`）、
     `rfc639-identity-access-authentication-family-boundary`（`:466-480`、`:696`）、RFC-629 的 `db-client-fixture-mutator` 规则、负对照与被禁符号。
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

新增 `tests/rfc651-legacy-test-database-explicit-seam-boundary.test.ts`：① `db/client.ts` 与全仓生产代码不再出现登记表与两个函数名，`pending`
没有该族；② `createAuthRuntimeFor` 不传开关时为假、传真时为真（在 'ready' 与 'required' 两种夹具上各验一次 daemon 令牌的结局）；③ 生产代码里
给开关赋真的只有测试接缝的转交（语法树判定）；④ 负对照。登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**。
- **余项**：技能启动复核的两条单例（S14 第 8 项的最后一条后继）。

## 6. RFC-294 演进

- **本步承担**：待迁单例 3 → 2。
- **留下**：见 §5。
