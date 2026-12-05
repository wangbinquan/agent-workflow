# RFC-648 技术设计：public 面余下两处事务句柄由提供方绑定

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `e5249b4d2`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **resource-catalog 的技能工件合同按事务类型泛型**（偏差一）：
   - `modules/resource-catalog/application/intent/artifactOwners.ts`：
     - `IntentSkillPublication<Transaction>`，`commitInTransaction(transaction: Transaction, versionIndex: number)`（`:72-81`）；
     - `IntentSkillArtifactOwner<Transaction>`，`planCreate` / `planUpdate` 返回 `IntentArtifactStage<IntentSkillPublication<Transaction>>`（`:87-100`）；
     - 删去第 3 行的 `PersistenceTx` import；类型参数不给默认值，每个使用处写明绑定的事务类型。
   - `public/participants.ts`：`HostedIntentResourceArtifacts<Transaction>`（`:55`），`skillArtifacts` 取 `HostedIntentSkillArtifactOwner<Transaction>`；
     `IntentSkillArtifactOwner` 照旧转出（`:42-45`，现在是泛型）。
   - 绑定处写 `PersistenceTx`：
     - resource-catalog：`infrastructure/local/fileIntentApplyArtifactOwners.ts`、`infrastructure/crewstation/skillArtifacts.ts`、
       `infrastructure/crewstation/crewstationArtifacts.ts`、`infrastructure/aggregateAdapters/intentApplyResourcePorts.ts`；
     - intent：`composition/apply.ts`（`IntentArtifactSelection`、`LocalIntentResourceArtifacts`）、`composition/crewstationArtifacts.ts`、
       `infrastructure/crewstation/intentArtifactContent.ts`；
     - 用例：`tests/helpers/intentApply.ts`、`tests/rfc370-intent-artifact-content.test.ts`。
   - **为什么用泛型**：
     - `commitInTransaction` 只有 resource-catalog 自己调（`infrastructure/aggregateAdapters/intentApplyResourcePorts.ts:536`、`:561`），intent 只携带 owner；
     - 本仓的 tx-bound 合同已经这样写（source-control `public/participants.ts:69` 的 `RepositoryScopeAuthorizationInTx<Transaction>`、resource-catalog
       `public/participants.ts:312` 的 `RuntimeProfileTestInvalidationInTx<Transaction>`），RFC-294 D15 也写明事务类型由各 provider 绑定；
     - 改成不透明句柄，resource-catalog 就要再加一张登记表把句柄换回 owner：只多一层机器，没有行为收益；
     - 类型参数不是检测器认的“开放类型”（它只认 any / unknown / object / 函数类型等与禁用的 import），上面两条先例都在 public 上、不记债。
2. **source-control 的授权 participant 由自己的 composition 构造，bootstrap 交给 memory**（偏差二）：
   - 新文件 `modules/source-control/composition/repositoryScopeAuthorization.ts`：
     `composeRepositoryScopeAuthorization(): RepositoryScopeAuthorizationInTx<PersistenceTx>`，即
     `createRepositoryScopeAuthorizationInTx(repositoryScopeExistenceReads)`；由 `composition.ts` 转出。写法同 resource-catalog 的
     `composition/resourceScopeAuthorization.ts`（`composeResourceScopeAccessParticipant`）。
   - memory：
     - `composition.ts` 的 `MemoryCatalogBinding`（`:144-148`）增加 `readonly repositoryScopes: RepositoryScopeAuthorizationInTx<PersistenceTx>`；
     - `infrastructure/memoryCatalogOperations.ts` 的 `composeMemoryCatalogOperations`（`:315`）增加同名入参（`MemoryTransaction` 就是 `PersistenceTx`）；
       删去 `:329` 自己铸的那一句和 `:33-36` 的值级 import；四处使用（`:854`、`:862`、`:904`、`:912`）改取入参。
   - bootstrap：`bootstrap/daemonModules/memory.ts:59-62` 的 `catalogBinding` 增加 `repositoryScopes: composeRepositoryScopeAuthorization()`
     （取自已经在用的 `@/modules/source-control/composition`）。
   - source-control 的 `public/participants.ts:34-40` 撤回 `createRepositoryScopeAuthorizationInTx`、`RepositoryScopeExistenceReads`、
     `repositoryScopeExistenceReads`，说明改写为装配的去向：
     - 合同类型 `RepositoryScopeAuthorizationInTx` 及其入参类型留在 public，memory 以类型取；
     - 读取器类型也撤：两个值撤走后它在 public 上没有读者，会成为未消费的 public 名字。
   - 用例：
     - `tests/rfc359-w4-d4-adapters.test.ts:31-32,600`、`tests/helpers/repositoryLaunchContracts.ts:14-15,56` 改为调 `composeRepositoryScopeAuthorization()`；
     - 直接调 `composeMemoryCatalogOperations` 或构造目录绑定的用例补交 `repositoryScopes`：`rfc319-cfg45-default-runtime-hot-read`、
       `memory-summary-output-lang`、`fusion-engine`、`rfc359-w12-composition-binding-contracts`。类型检查会逐处指出。
   - 生命周期：原来每次 `composeMemoryCatalogOperations` 铸一个，现在 bootstrap 装配 memory 模块时铸一个。participant 是无状态的冻结包装，
     工厂和读取器都是同一个，判定与查询逐字不变。
3. **账本**：
   - preflight 的 `PUBLIC_SURFACE_DEBT` 去掉这两条、留销账说明，清单为空（RFC-645 起，自检对空清单用伪造项，双向仍成立）；
   - `counts.json` 的 `public-surface-deviations` 2 → 0，上限保持 0；
   - RFC-646 用例的余项清单清空，标题改为“为零”。

## 1. 改动

| 文件                                                                                          | 改动                            |
| --------------------------------------------------------------------------------------------- | ------------------------------- |
| `modules/resource-catalog/application/intent/artifactOwners.ts`                               | 两个技能合同按事务类型泛型      |
| `modules/resource-catalog/public/participants.ts`                                             | `HostedIntentResourceArtifacts` |
| resource-catalog 的 4 个 infrastructure 文件、intent 的 3 个文件                              | 绑定 `PersistenceTx`            |
| `modules/source-control/composition/repositoryScopeAuthorization.ts`（新）与 `composition.ts` | 构造 participant                |
| `modules/source-control/public/participants.ts`                                               | 撤回三个名字                    |
| `modules/memory/composition.ts`、`modules/memory/infrastructure/memoryCatalogOperations.ts`   | 目录绑定交入 participant        |
| `bootstrap/daemonModules/memory.ts`                                                           | 交入                            |
| 用例与助手（约 8 个文件）、preflight、`counts.json`、RFC-646 用例                             | 见 §0 第 2、3 条                |

## 2. 读者与锁

- `rfc345-resource-catalog-contracts`（T4d）读 `memoryCatalogOperations.ts` 里 resource-catalog participant 的字样，不涉及 source-control 部分；
- 架构报告：memory → source-control 只剩类型边（目标 DAG 内的 offered 边，`tests/architecture/rfc294Target.ts:51`），值级 context 对少一条，
  不触发越 DAG 计数；
- 其余由集中验证逐条核对，列入实现门记录。

## 3. 行为对拍

- 新用例在双引擎夹具上对拍 `composeRepositoryScopeAuthorization()` 铸出的 participant：仓库与仓库组存在 / 不存在；可管理判据（只有资源 ACL 旁路）；
- 记忆目录的既有用例（scope 移动、创建、删除的 NotFound / Forbidden 结局）经新的装配路径照常通过；类型检查强制每个调用方交入 participant；
- 技能工件与 intent apply 的既有用例（含 crewstation 托管一族）照常通过；类型参数不改变运行期。

## 4. 测试策略

新增 `tests/rfc648-public-transaction-handles-provider-bound-boundary.test.ts`：

- ① 声明（语法树）：
  - 两个技能合同各有一个类型参数 `Transaction`，`commitInTransaction` 的首参就是它；
  - `artifactOwners.ts` 不取 `@/platform/persistence/`；
  - `HostedIntentResourceArtifacts` 有类型参数，`skillArtifacts` 以它绑定。
- ② 装配（语法树）：
  - source-control 的 public 不转出上述三个名字；
  - memory 的全部生产文件对 source-control 只以类型取；
  - owner 工厂在生产代码里只被 source-control 的 composition 调用一次；
  - bootstrap 的 memory 模块把 `composeRepositoryScopeAuthorization()` 交给目录绑定。
- ③ 行为（双引擎）：§3 的 participant 对拍。
- ④ 检测器两边与负对照：
  - 伪造的 public 合同里，事务参数写成类型参数不记债，写成 `PersistenceTx` 记债；
  - ② 的判据认得出伪造的值级 import 与多出来的调用。

登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**：按 RFC-294 §3.2 / §4.3 与 D15 的 tx-bound 写法和既有先例收口。
- **余项**：S14 的 `ws/`（5 个文件、6 条待迁单例）与其余 3 条待迁单例。

## 6. RFC-294 演进

- **本步承担**：
  - public 面偏差 2 → 0：S14 第 6 项完成，D15 的类型污染清单为空；
  - memory 不再自己装配 source-control 的 participant。
- **留下**：见 §5。
