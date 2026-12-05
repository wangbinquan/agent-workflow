# RFC-652 技术设计：技能启动复核改为挂在会话数据库句柄上的实例

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `e943a08c9`。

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

   `verifyManagedSnapshot` / `runBootSnapshotReverify` 经 `BootVerifyOptions` 收实例（`rfc345-skill-catalog-boot-participant.test.ts:80` 钉的
   `runBootSnapshotReverify(input.db, selected)` 原文不变）；复核仍先启用再扫全部托管行。

2. **交付经会话数据库句柄**：
   - `attachSkillBootAvailability(db, availability)` 返回卸下函数，`skillBootAvailabilityOf(handle)` 按句柄取——RFC-548 的按库状态
     （`platform/persistence/sessionTables.ts:100-111`），事务继承句柄的上下文（`databaseTransaction.ts:355-387`、`db/txSync.ts:67`）；先例是
     RFC-633：bootstrap 在 `daemonModules/taskExecution.ts:209-210` 挂事实接收器，模块侧见 `collaboration/infrastructure/collaborationFactChanges.ts:28-45`；
   - 没挂的句柄得到“不设闸”的缺省：未启用、标记忽略、`activate()` 报错；
   - 构造与挂载在 `bootstrap/daemonApplication.ts` 会话建好之后（`:321`）、组装任何模块之前（`input.skillContent(session)` 在 `:333`），经
     resource-catalog 的 composition 转出（bootstrap 不取模块的 infrastructure）。
   - **为什么不用显式端口**：从九个判定函数反查可达的生产文件约 79 个（resource-catalog infrastructure 38、composition 17、bootstrap 17、intent 5），
     测试约 60～90 个；而全部 17 处调用点手里本来就有数据库或事务句柄。这条偏离（与 RFC-649 的显式端口不同）记入 §5。
3. **消费方**（15 个文件）改为 `skillBootAvailabilityOf(db)`：读者 `agentResourceInventory.ts:126-137`（模块级对象改为按句柄的工厂）、
   `agentMutationParticipant.ts:244-247`、`taskExecutionResourceSnapshots.ts:324`、`legacy/skill.ts:113`、`:124`、`legacy/skill-zip.ts:129`、
   `skillContentAvailability.ts:19`；写者 `crewstation/skillArtifacts.ts:155`、`legacy/skillVersion.ts:304`、`local/fileResourcePackageArtifacts.ts:197`、
   `:371`、`postgresqlResourcePackageMaintenance.ts:194`、`resourcePackageOperationRecovery.ts:172`、`:287`、`skillApplyRecovery.ts:109`、
   `skillAtomicApply.ts:352`、`:355`、`:433`、`:501`；装配 `composition/skillCatalogBoot.ts:34`、`intentApply.ts:84-95`、`:110-117`、
   `agentResourceIntegrity.ts:66`、`workflowOperations.ts:176-181`（经 `classicCatalogs.ts:65` 交句柄）、`taskExecution.ts:27-39`。
4. **启动顺序**（保持现状）：prepare 阶段“技能操作恢复 → 技能可用性闸门（失败即失败）→ 技能活文件”（`daemonLifecycleProgram.ts:35-37`），就绪后
   后台复核（`:61`，等执行权）。恢复前滚时打的标记（`skillApplyRecovery.ts:109`）被紧接的闸门清空抹掉——`skillCatalogBootAdapter.ts:63-64`
   的注释说它们立即可见，实际不是；本 RFC 只改注释说清现状，不改行为。
5. **换 provider**：今天第二个会话继承第一个会话已启用的闸门与标记，直到自己的闸门一步；改后第二个会话有自己的实例，在自己的 prepare 阶段
   之前不设闸。设计门须确认会话在 `initialize()` 完成之前不对外服务（`daemonStart.ts:358-405`）。
6. **用例**：只做重置的 9 个文件去掉重置；验行为的 9 个文件各自挂、启用、卸下自己的实例（双引擎夹具上卸载放进 `afterEach`）；钉原文的用例与
   `scripts/ci/rfc359-p0-mutations-core.ts`、`tests/fixtures/rfc359-p0-mutations.ts` 按新写法改写（设计门按 tsgo 与运行结果补全清单）。
7. **账本**：`module-singleton-exceptions.json` 的 `pending` 清空；`rfc546` 的 `FAMILIES` 为空、`MAX_PENDING` 0、负对照（`:148` 用的是待迁族名）
   改写；RFC-629 的 `sharedPoolReset.ts:10`、`:32` 与安全单例表；`docs/audit-backlog.md:4352-4366` 的复现通过后销账。

## 1. 改动

| 范围                                                                                                                       | 改动                 |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `skillBootVerify.ts`                                                                                                       | 实例、挂载与按句柄取 |
| resource-catalog 的 15 个消费文件与 6 个装配文件、`composition.ts` 转出                                                    | 经句柄取             |
| intent 的装配调用方（`daemonModules/intent.ts:112`、`maintenanceWorkerGraph.ts:363`、`standaloneMaintenanceWorker.ts:56`） | 交句柄               |
| `bootstrap/daemonApplication.ts`                                                                                           | 构造与挂载           |
| 用例、脚本、账本                                                                                                           | §0 第 6、7 条        |

## 2. 读者与锁

由设计门按模拟结果逐条列出；集中验证与实现门补全。

## 3. 行为对拍

既有用例覆盖：闸门启用前后列表 / 详情 / 闭包的可见性、注入判定、复核的 CAS 与重扫、恢复与包导出（skill-boot-verify、skill-zip-boot-gate、
rfc359-t7d、rfc359-w14、rfc282-b2、rfc370 的几组、skill-version-op）。新守卫补：两个句柄各挂一个实例互不相扰；没挂的句柄不设闸、启用报错；
事务内取到的是外层句柄的实例。

## 4. 测试策略

新增 `tests/rfc652-skill-boot-availability-instance-boundary.test.ts`：① `skillBootVerify.ts` 没有模块级可变状态（直接判定顶层 `let` / 可变
集合与写函数，不只靠普查），`pending` 为空；② 生产代码只经句柄取实例，构造只在 bootstrap 一处；③ 行为（双引擎）：两个句柄互不相扰、未挂缺省、
事务继承；④ 负对照。登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **偏离**：实例经会话数据库句柄交付，而不是 RFC-649 那样的显式端口（理由见 §0 第 2 条；与 RFC-548 / RFC-633 同一机制）。
- **余项**：无（S14 第 8 项完成）；S14 的退出门复核。

## 6. RFC-294 演进

- **本步承担**：待迁单例 2 → 0，S14 第 8 项完成；同一进程里多个会话 / 用例不再共用技能复核标记。
- **留下**：见 §5。
