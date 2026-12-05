# RFC-652 技术设计：技能启动复核改为挂在会话数据库句柄上的实例

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `e943a08c9`（RFC-650 之后 bootstrap 行号随之移动，设计门已按内容重定位）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **实例**（`modules/resource-catalog/infrastructure/legacy/skillBootVerify.ts`，路径不改——五个守卫钉着它）：

   ```ts
   export interface SkillBootAvailability {
     activate(): void // 原 activateBootReverify：先清空再启用
     isActive(): boolean
     markVerified(skillId: string): void
     unmarkVerified(skillId: string): void
     isVerified(skillId: string): boolean
     isAvailable(row: SkillAvailabilityRow): boolean // 原 isSkillAvailableThisBoot
     isInjectable(skill: {
       readonly id: string
       readonly sourceKind: 'managed' | 'project'
     }): boolean
   }
   export function createSkillBootAvailability(): SkillBootAvailability
   ```

   `verifyManagedSnapshot` / `runBootSnapshotReverify` 按句柄取实例（`rfc345-skill-catalog-boot-participant.test.ts:80` 钉的
   `runBootSnapshotReverify(input.db, selected)` 原文不变）。**两种启用**（设计门阻断项）：闸门一步的 `activate()` 先清空再启用；后台复核只
   启用、不清空——今天 `runBootSnapshotReverify` 只置标记（`:328`），闸门一步之后、复核之前 HTTP 已在接写，HTTP 写入与排队的意图续跑都会打
   标记，清空会让这些技能消失到扫描到它们为止（换代 8 次的技能返回 `superseded`，要等下次启动）。不清空的启用是模块私有的 symbol 方法，只有
   同文件里的复核调得到，外部只见 `activate()`。

2. **交付经会话数据库句柄**：
   - `attachSkillBootAvailability(db, availability)` 返回卸下函数，`skillBootAvailabilityOf(handle)` 按句柄取——RFC-548 的按库状态
     （`platform/persistence/sessionTables.ts:100-111`），事务继承句柄的上下文（`databaseTransaction.ts:355-387`、`db/txSync.ts:67`）；先例是
     RFC-633：bootstrap 在 `daemonModules/taskExecution.ts:209-210` 挂事实接收器，模块侧见 `collaboration/infrastructure/collaborationFactChanges.ts:28-45`；
   - 没挂的句柄得到“不设闸”的缺省：未启用、标记忽略、`activate()` 报错；
   - 构造与挂载在 `bootstrap/daemonApplication.ts` 会话建好之后（`:323`）、组装任何模块之前（`input.skillContent(session)` 在 `:335`），经
     resource-catalog 的 `composition/skillBootAvailability.ts` 转出（bootstrap 不取模块的 infrastructure）；
   - **每次调用时按句柄取，不在构造时捕获**（设计门应修 2）：托管部署的 owner 在应用挂上实例之前就构造好了（`crewstation.ts:233` →
     `crewstationArtifacts.ts:27`），句柄是同一个对象（`crewstationDeployment.ts:146` 的 `openClient: () => db`），按调用时取就能取到挂上的实例；
     构造时捕获会绑到不设闸的缺省，经托管意图或包发布的技能会一直藏到下次启动。新守卫锁“先构造、后挂、再发布”的标记落进挂上的实例。
   - **为什么不用显式端口**：从九个判定函数反查可达的生产文件约 79 个（resource-catalog infrastructure 38、composition 17、bootstrap 17、intent 5），
     测试约 60～90 个；而全部 17 处调用点手里本来就有数据库或事务句柄。这条偏离（与 RFC-649 的显式端口不同）记入 §5。
3. **消费方**（15 个文件）改为 `skillBootAvailabilityOf(db)`；真正启用与复核的位置是 `skillCatalogBootAdapter.ts:86`、`:88`（设计门补）；
   下列装配里 `composition/skillCatalogBoot.ts:34`、`composition/taskExecution.ts:27-39` 与 `bootstrap/standalone.ts:183` 无需改动：读者 `agentResourceInventory.ts:126-137`（模块级对象改为按句柄的工厂）、
   `agentMutationParticipant.ts:244-247`、`taskExecutionResourceSnapshots.ts:324`、`legacy/skill.ts:113`、`:124`、`legacy/skill-zip.ts:129`、
   `skillContentAvailability.ts:19`；写者 `crewstation/skillArtifacts.ts:155`、`legacy/skillVersion.ts:304`、`local/fileResourcePackageArtifacts.ts:197`、
   `:371`、`postgresqlResourcePackageMaintenance.ts:194`、`resourcePackageOperationRecovery.ts:172`、`:287`、`skillApplyRecovery.ts:109`、
   `skillAtomicApply.ts:352`、`:355`、`:433`、`:501`；装配 `composition/skillCatalogBoot.ts:34`、`intentApply.ts:84-95`、`:110-117`、
   `agentResourceIntegrity.ts:66`、`workflowOperations.ts:176-181`（经 `classicCatalogs.ts:65` 交句柄）、`taskExecution.ts:27-39`。
4. **启动顺序**（保持现状）：prepare 阶段“技能操作恢复 → 技能可用性闸门（失败即失败）→ 技能活文件”（`daemonLifecycleProgram.ts:35-37`），就绪后
   后台复核（`:61`，等执行权）。恢复前滚时打的标记（`skillApplyRecovery.ts:109`）被紧接的闸门清空抹掉——`skillCatalogBootAdapter.ts:63-64`
   的注释说它们立即可见，实际不是；本 RFC 只改注释说清现状，不改行为。
5. **换 provider**（设计门已核实）：会话在 `initialize()` 完成之前不对外服务——首个会话在 `initialize` 之后才绑监听（`daemonStart.ts:410`、`:418`），
   候选会话的请求排在交接屏障之后（`:219-259`）。今天候选会话的 prepare 跑在源会话仍是当前会话时（`daemonProviderSession.ts:239` 对 `:253`），
   候选的闸门一步会清空源会话正在用的共享集合；候选在闸门之后失败或回滚时，源会话带着已启用的闸门与空集合继续服务，全部托管技能藏到重启
   （源会话的 post-ready 不会再跑）。改后各会话有自己的实例，这个缺陷随之消失——这是 G3“行为逐字不变”的唯一例外，属改进，在此写明。
6. **用例**（设计门按 tsgo 与运行结果补全）：
   - 只做重置的文件去掉重置；其中 `rfc395-skill-target-recovery`（6 例）与 `rfc401-skill-error-matrix`（1 例）其实在未挂实例的句柄上驱动闸门，
     改为挂、启用、卸下自己的实例；验行为的文件同样各自挂卸（双引擎夹具上卸载放进 `afterEach`）；
   - 不需要库的用例不给它造 `createInMemoryDb`（会让 rfc359-w5-t19f 的只 SQLite 计数红），改用双引擎夹具；
   - 设计未列的调用方：`helpers/atomicApplyMaintenance.ts`、`helpers/intentApply.ts`、`helpers/legacyTaskExecutionInjectionResolver.ts`（与
     `skill-boot-verify.test.ts:354` 的钉）、`rfc359-w36`、`rfc359-w7-catalog-composition-roots`、`rfc359-w4-d15-adapters`、`rfc370-intent-artifact-content`、
     `rfc370-skill-content-availability`；
   - 钉原文的：rfc467、rfc523、rfc528（连同其负对照）、rfc595、rfc525、rfc546、P0 突变核心与 w14 的裁决样本；
   - 测试应用的挂载寿命（设计门应修 4）：打开应用会用应用的（未启用）实例替换用例先挂的实例，`dispose()` 之后应用的实例仍挂在句柄上，而
     PostgreSQL 夹具每个文件复用一个客户端。测试助手 `providerHttpApplication` 在释放时给句柄换上一个新的未启用实例；用例要自己的实例时，在
     打开应用之后再挂。
7. **账本**：`module-singleton-exceptions.json` 的 `pending` 清空；`rfc546` 的 `FAMILIES` 为空、`MAX_PENDING` 0、负对照（`:148` 用的是待迁族名）
   改写；RFC-629 的 `sharedPoolReset.ts:10`、`:30` 与安全单例表；`docs/audit-backlog.md:4352-4366` 销账为“不再复现”（设计门实测改动前后都全过，
   不归功于本 RFC）。

## 1. 改动

| 范围                                                                                                                       | 改动                 |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `skillBootVerify.ts`                                                                                                       | 实例、挂载与按句柄取 |
| resource-catalog 的 15 个消费文件与装配文件、`composition/skillBootAvailability.ts` 转出                                   | 经句柄取             |
| intent 的装配调用方（`daemonModules/intent.ts:112`、`maintenanceWorkerGraph.ts:363`、`standaloneMaintenanceWorker.ts:56`） | 交句柄               |
| `bootstrap/daemonApplication.ts`                                                                                           | 构造与挂载           |
| 用例、脚本、账本                                                                                                           | §0 第 6、7 条        |

## 2. 读者与锁

读这些文件或路径的守卫与用例逐条列在 §0 第 6、7 条；两道门补全的部分见 §7、§8。

## 3. 行为对拍

既有用例覆盖：闸门启用前后列表 / 详情 / 闭包的可见性、注入判定、复核的 CAS 与重扫、恢复与包导出（skill-boot-verify、skill-zip-boot-gate、
rfc359-t7d、rfc359-w14、rfc282-b2、rfc370 的几组、skill-version-op）。新守卫补：两个句柄各挂一个实例互不相扰；没挂的句柄不设闸、启用报错；
事务内取到的是外层句柄的实例。

## 4. 测试策略

新增 `tests/rfc652-skill-boot-availability-instance-boundary.test.ts`（设计门应修 5）：

- ① `skillBootVerify.ts` 的语法树：没有顶层 `let` / `var` 与顶层表达式语句；顶层初始化不含 `new Set / Map / WeakMap / WeakSet` 与数组字面量
  （含包在 `Object.freeze` 里的）；没有函数写顶层绑定（赋值、自增减、`.add / .set / .delete / .clear / .push / .splice`）；状态键不导出；单例普查为空，
  `pending` 为空；
- ② 生产代码里只有 `bootstrap/daemonApplication.ts` 调构造与挂载，bootstrap 只取 composition 的转出，挂载在 `input.skillContent(session)` 与
  `composeDaemonResourceCatalogModules({` 之前；
- ③ 行为（双引擎）：两个句柄互不相扰；未挂的句柄取缺省；事务继承实例；卸下是有条件的；组装出的应用带真实实例；先构造后挂仍落进挂上的实例；
- ④ 每条判据的负对照。

登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **偏离**：实例经会话数据库句柄交付，而不是 RFC-649 那样的显式端口（理由见 §0 第 2 条；与 RFC-548 / RFC-633 同一机制）。
- **余项**：无（S14 第 8 项完成）；S14 的退出门复核。

## 6. RFC-294 演进

- **本步承担**：待迁单例 2 → 0，S14 第 8 项完成；同一进程里多个会话 / 用例不再共用技能复核标记。
- **留下**：见 §5。

## 7. 设计门记录

派生只读 subagent（只审功能）在临时副本里按本设计完整改写（61 个文件），跑了 tsgo、eslint、583 个用例文件（SQLite，5,950 例）、22 个改动文件在
临时 PostgreSQL 上两种随机种子各一轮、P0 突变的两个阶段，并对比前后两份架构报告。

- **阻断**：接口表达不了复核“只启用、不清空”。采纳：见 §0 第 1 条（模块私有的不清空启用）。
- **应修 1**：用例与账本清单补全。采纳（§0 第 6、7 条）。
- **应修 2**：写明“每次调用时按句柄取”并补用例。采纳（§0 第 2 条，新守卫锁“先构造后挂”）。
- **应修 3**：换 provider 的对照只写了一边。采纳（§0 第 5 条：改后消除了候选清空源会话集合的缺陷）。
- **应修 4**：测试应用的挂载寿命。采纳（§0 第 6 条）。
- **应修 5**：新守卫的断言。采纳（§4）。
- **小项**：行号随 RFC-650 移动（已改）；§0 第 3 条的清单（已改）；过期注释（`skillHash.ts`、`skillVersion.ts`、`fileResourcePackageArtifacts.ts`、
  `resourcePackageOperationRecovery.ts`、`packageSkillTree.ts`、`taskExecutionResourceDependencies.ts`、`skillBootVerify.ts` 头注释、rfc359-w4-d23a、rfc546）；
  audit-backlog 一条改为“不再复现”销账。
- **核实为正确的**：每个消费方都在会话句柄或由它派生的事务上（事务共享按库状态，`sessionTables.ts:112-118`）；维护进程、CLI 与托管维护前后都
  不设闸；启动顺序与“恢复标记被清空”的现状保留；架构报告各门计数不变（可变单例 30 → 28），单例普查在新实例代码里查不到东西，`pending` 清空。

## 8. 实现门与集中验证记录

- **集中验证**：tsgo、eslint、oxlint、prettier 无告警；工作树架构报告各门计数不变（可变单例 30 → 28）；选出的 1,026 个后端用例文件 9,289 例过、
  1 例为 rfc167 既有时序余量（单跑三次皆过）。
- **实现门**（派生只读 subagent，只审功能）无阻断，3 应修都是用例与守卫的缺口，全部采纳：
  - 新守卫缺两把设计承诺的锁：“先构造、后挂、再发布”与“组装出的应用带真实实例”。前者补在 `rfc370-m2-skill-artifacts`（托管 owner 先构造，挂上并
    启用后发布，断言标记落进挂上的实例）；后者由在应用句柄上启用闸门的既有用例覆盖（rfc370-m0、skill-content-root-bindings：没挂实例会报错），在
    守卫里写明；
  - 设计门阻断项（复核只启用不清空）没有回归用例：守卫补一例（闸门一步之后打的标记在复核后仍在），突变验证——把不清空的启用换回
    `activate()`，该例即红；另补没挂实例的句柄上复核以 `skill-boot-availability-unattached` 拒绝；
  - 守卫 ① 弱于 §4：改为深入 `Object.freeze` 的参数、按属性链的根标识符认写入（含自增减），补“状态键不导出”与“挂载先于组装”两条，各带负对照。
- **小项（采纳）**：`skillCatalogBootAdapter.ts` 那段“立即可见”的注释改为说清现状；过期名字（`bootVerifiedSet`、`isSkillAvailableThisBoot`、
  `isSkillInjectableThisBoot`）在注释与用例标题里改为实例的方法；RFC-629 安全单例表去掉 `skillBootVerify.ts`；测试应用释放时还原为不设闸的缺省
  （把当前实例挂上再立即卸下），而不是换一个未启用的新实例——否则忘了挂实例的用例只在 PostgreSQL 上按顺序通过；一处卸载放进 `finally`；§1、§2 的
  文字。
- **实现门核实为正确的**：每个消费方都在会话句柄或其派生事务上、调用时取实例、判定结果不变；启动顺序不变；维护 Worker 在独立 realm、前后都不设闸；
  换 provider 只有写明的改进；托管 `openClient` 返回同一个句柄；账本与 CI 脚本一致（`pending` 为空，P0 突变的正则与 w14 样本、P0-11 的钩子）；
  26 个改过的、CI 在共享池里不隔离跑的文件同进程合跑 195 例全过。
