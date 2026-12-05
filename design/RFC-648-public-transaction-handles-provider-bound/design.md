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
     - intent：`composition/apply.ts`（`IntentArtifactSelection`、`LocalIntentResourceArtifacts`）、`composition/crewstationArtifacts.ts`；
       `infrastructure/crewstation/intentArtifactContent.ts` 从不读 `skillArtifacts`，它的工厂改为对事务类型泛型，不取持久化类型（设计门小项）；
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
     - 直接调 `composeMemoryCatalogOperations` 或构造目录绑定的用例与助手补交 `repositoryScopes`，共 19 个文件（设计门按 tsgo 实数补全）。
       已经取 `TEST_RESOURCE_SCOPE_AUTHORIZATION` 的 15 个改取同一助手文件里新增的 `TEST_REPOSITORY_SCOPE_AUTHORIZATION`（生产同一份装配，
       取自 composition 子文件，用例的依赖图不经 source-control 的 composition 根）；验装配本身的 4 个（`rfc359-w4-d4-adapters`、
       `rfc359-w7-catalog-composition-roots`、`rfc359-w12-composition-binding-contracts`、`helpers/repositoryLaunchContracts`）直接调装配函数。
     - `tests/rfc475-commit-push-owner-split.test.ts:362` 的正对照要求 source-control 的 public 至少有一条偏差，本 RFC 收掉了最后一条：改为
       断言偏差为空，再往真实的 `source-control/public/types.ts` 追加一个伪造的开放成员，确认语料仍到得了这个根（设计门应修 1）。
   - 生命周期：原来每次 `composeMemoryCatalogOperations` 铸一个，现在 bootstrap 装配 memory 模块时铸一个。participant 是无状态的冻结包装，
     工厂和读取器都是同一个，判定与查询逐字不变。
3. **账本**：
   - preflight 的 `PUBLIC_SURFACE_DEBT` 去掉这两条、留销账说明，清单为空（RFC-645 起，自检对空清单用伪造项，双向仍成立）；
   - `counts.json` 的 `public-surface-deviations` 上限 2 → 0，此后保持 0；
   - RFC-646 用例的余项清单清空，标题改为“为零”。

4. **检测器补盲区**（设计门应修 3）：public 面走查原来只看成员类型，不看类型参数的约束与默认值，`<Transaction = PersistenceTx>` 不记债。
   `tests/architecture/rfc294Gates.ts` 新增 `typeParameterTypeNodes`，public 面走查同时走声明与成员签名上的约束与默认值；
   `declarationTypeNodes` 本身不改（它还供另外两个检测器用）。约束与默认值上的开放类型（`unknown`、`object`、函数类型）也一并记债，
   与写在成员上相同；改后全仓无新增偏差。

## 1. 改动

| 文件                                                                                              | 改动                                   |
| ------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `modules/resource-catalog/application/intent/artifactOwners.ts`                                   | 两个技能合同按事务类型泛型             |
| `modules/resource-catalog/public/participants.ts`                                                 | `HostedIntentResourceArtifacts`        |
| resource-catalog 的 4 个 infrastructure 文件、intent 的 3 个文件                                  | 绑定 `PersistenceTx`；托管内容工厂泛型 |
| `modules/source-control/composition/repositoryScopeAuthorization.ts`（新）与 `composition.ts`     | 构造 participant                       |
| `modules/source-control/public/participants.ts`、`infrastructure/repositoryScopeAuthorization.ts` | 撤回三个名字；注释                     |
| `modules/memory/composition.ts`、`modules/memory/infrastructure/memoryCatalogOperations.ts`       | 目录绑定交入 participant               |
| `bootstrap/daemonModules/memory.ts`                                                               | 交入                                   |
| `tests/architecture/rfc294Gates.ts`                                                               | public 面走查补类型参数的约束与默认值  |
| 用例与助手 21 个文件（含新助手常量、rfc475 正对照）                                               | §0 第 2 条                             |
| 新守卫、`architecture/guard-manifest.json`、preflight、`counts.json`、RFC-646 用例                | §0 第 3 条、§4                         |

## 2. 读者与锁

- `rfc345-resource-catalog-contracts`（T4d）读 `memoryCatalogOperations.ts` 里 resource-catalog participant 的字样，不涉及 source-control 部分；
- 架构报告：memory → source-control 只剩类型边（目标 DAG 内的 offered 边，`tests/architecture/rfc294Target.ts:51`），值级 context 对少一条，
  不触发越 DAG 计数；
- 其余由集中验证逐条核对，列入实现门记录。

## 3. 行为对拍

- `composeRepositoryScopeAuthorization()` 铸出的 participant 由既有的 `rfc359-w4-d4-adapters.test.ts:588-625` 在双引擎夹具上对拍：仓库与仓库组
  存在 / 不存在四种、可管理判据两种（只有资源 ACL 旁路）；新守卫只验它冻结且经 owner 工厂登记；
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
- ③ 检测器两边：伪造的 public 合同里，事务参数写成裸类型参数不记债；`PersistenceTx` 写在成员、约束、默认值、方法类型参数上都记债。
- ④ 负对照：① 的判据认得出默认值、约束、改名与缺参；② 的判据认得出值级 import、混合 import、re-export、动态 import、副作用 import，
  以及别名与命名空间调用，只以类型取的、注释与字符串不算。
- 行为对拍不另写（设计门小项）：participant 的存在与可管理判定由 `rfc359-w4-d4-adapters.test.ts:590-625` 在双引擎夹具上经同一个装配
  函数覆盖，记忆目录的结局由既有目录用例覆盖。

登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**：按 RFC-294 §3.2 / §4.3 与 D15 的 tx-bound 写法和既有先例收口。
- **余项**：S14 的 `ws/`（5 个文件、6 条待迁单例）与其余 3 条待迁单例。

## 6. RFC-294 演进

- **本步承担**：
  - public 面偏差 2 → 0：S14 第 6 项完成，D15 的类型污染清单为空；
  - memory 不再自己装配 source-control 的 participant。
- **留下**：见 §5。

## 7. 设计门记录

派生只读 subagent（只审功能）在临时副本里按本设计完整改写，跑了 tsgo、`tests/architecture/` 整目录与按符号选出的用例（共 532 个文件），
并对比前后两份架构报告。生产设计无阻断。

- **应修 1**：`rfc475-commit-push-owner-split.test.ts:362` 的正对照会红（见 §0 第 2 条）。采纳。
- **应修 2**：用例清单不全，tsgo 指出 21 处。采纳：19 个文件，大多改用新的用例助手（§0 第 2 条）。
- **应修 3**：检测器不看类型参数的约束与默认值。采纳：守卫 ① 钉死“裸参数”，检测器也补上（§0 第 4 条）。
- **小项**：
  - 行为对拍与既有的双引擎用例重复，不另写；
  - `counts.json` 写成“上限 2 → 0”；
  - 账本与注释随之改写（guard-manifest 行数、RFC-646 用例的头注释与断言、preflight 的销账说明、目录绑定与读取器的注释）；
  - intent 的托管内容工厂改为泛型。
- **核实为正确的**：
  - 生产路径只有一条：`daemonApplication.ts:517` → `composeDaemonMemoryModules` → `composeMemoryOperationsFor` → `composeMemoryCatalogOperations`；
    CLI、维护进程、crewstation、脚本与 e2e 都不调它。participant 冻结、无状态，每次装配铸一个，与原来相同；
  - 架构报告只有 `public-surface-deviations` 2 → 0；未消费的 public 名字各 context 仍为 0；memory → source-control 从两条值边加两条类型边
    变为三条类型边，越 DAG 计数不变；
  - `PersistenceTx` 是 `PersistenceDb` 的别名，泛型化没有运行期变化；`commitInTransaction` 只在 resource-catalog 内调用。

## 8. 实现门与集中验证记录

- **集中验证**：
  - tsgo、eslint、oxlint、prettier 无告警；
  - 工作树架构报告只有 `public-surface-deviations` 2 → 0（检测器补盲区后仍无新增）；
  - 选出的 514 个后端用例文件（含 `tests/architecture/` 整目录、按符号与改动助手选出的用例、经 bootstrap 起 daemon 的用例）4,589 例全过。
- **实现门**（派生只读 subagent，只审功能）无阻断：
  - 应修：守卫 ③ 只喂了接口与类型别名，检测器新分支里的类、函数、调用签名、构造签名与类方法没有夹具，删掉这些分支用例照样全绿。采纳：
    每个分支一条伪造源码，函数形式按小写名记债；
  - 小项：§1 表与 §3 首条改写；§0 第 4 条与 `counts.json` 补一句“约束与默认值上的开放类型同样记债”（守卫 ③ 加两条）；调用计数之外再钉
    “除工厂文件外没有文件转出工厂”，经转出的调用因此不可能存在；两个新文件必须进提交清单。
- **实现门核实为正确的**：
  - 生产路径与行为同设计门所述；其余 `composeMemoryOperationsFor` 调用方用不带目录的重载，不受影响；没有强转遮住缺失的 `repositoryScopes`；
  - 检测器两份节点表不重叠、结果按集合去重；`declarationTypeNodes` 的另外两个调用方不变；判据只看语法，与数据库和操作系统无关；
  - guard-manifest 字段与 rfc317 账本用例的计算一致（`minCorpusFiles` 3001 取两处下限中较大的）。
