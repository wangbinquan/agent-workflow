# RFC-699 设计：intent 的轮次状态与应用锁归应用实例

落点：intent 的 `application/turnEngine.ts`（工厂与端口类型）、`application/dispatcher.ts` 与 `inbound/intentSessionRoutes.ts`（必填依赖）、`composition/dispatch.ts`（一行转出）、
`infrastructure/intentApplyEngine.ts`（锁进引擎）、`composition/apply.ts`（去掉测试钩子的转出），bootstrap 的 `daemonModules/intent.ts`（每个应用造一次）。RFC-294 S20 第三族（intent）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **工厂留在原文件**：`createIntentTurnActivity(): IntentTurnActivity` 把 `intentSem`（`new Semaphore(2)`）与 `liveTurnAborts` 收进闭包，返回普通对象字面量（不 `Object.freeze`：模块级的冻结
   持有者普查看不见，RFC-697 / 698 的教训）；方法对应今天的用法——取名额（返回放回函数）、登记、中止（找到即中止并返回 true）、删除（可带控制器：只在仍是同一个时删，对应 `finally` 那一处）；
   方法体里的删除照旧写成 `liveTurnAborts.delete(`（rfc691 的文本检查认这个名字）。类型与工厂同文件、不进 `application/ports/`：没有适配器实现它，是应用自己的协调状态。`abortIntentTurn` 删除；
   `cancelIntentTurn(turnActivity, persistence, actor, sessionId)` 与 `settleReservedIntentTurnStartFailure(turnActivity, persistence, input)` 第一个参数收实例；`RunIntentTurnDeps.turnActivity`
   必填。
2. **谁造实例——按应用**：`composeDaemonIntentModules` 里 `const turnActivity = createIntentTurnActivity()` 一次，派发依赖（`IntentDispatchDeps`）与路由依赖（`IntentSessionRouteDependencies` 的顶层，
   不进 HTTP 家族的运行选择 `intentTurnRuntime`）用同一个绑定名 `turnActivity`；包不新增键（rfc384 的键清单不变）。bootstrap 经 intent 的 `composition/dispatch.ts` 一行普通转出取工厂（RFC-697
   实现门 S1 的教训：守卫钉住这一行是普通转出）。
   - 否决“守护进程级”（RFC-698 的形状）：RFC-698 归宿主是因为登录在源上开始、在候选上完成；这里没有任何在途的东西跨应用完成（源上的轮次写源库、候选的恢复作业结算复制过去的行；应用在请求里跑完）。
     宿主级反而留下三个问题：候选的新轮次排在注定作废的源轮次后面（每个最长 600 秒）；跨应用取消答 `{aborted:true}` 而候选那一行仍在跑；同一个会话 id 在两个应用里的无条件删除会删掉对方的控制器。
     还要多一条从 `daemonStart` 穿过会话、应用与 intent 输入的必填字段，动 7 个直接组合应用的夹具。
   - 否决“名额归宿主、中止表与锁归应用”的拆分：理由同上，且 task-execution 的运行时并发池本就按应用（`createExecutionPermitRegistry()` 每个包一个）。
3. **应用锁归引擎**：`const applyLock = createAtomicApplyLock()` 挪进 `createIntentApplyEngine` 的函数体；引擎每个应用一个（`composeIntentApplyOperations` 每个包调一次，rfc384 钉着——设计门核对没有
   第二个引擎）。`__intentApplyLockCountForTests`、`__withSessionApplyLockForTests` 与它们在 `composition/apply.ts` 的转出删除；rfc343 的锁用例直接驱动 `createAtomicApplyLock()`。
4. **不变量**：一个应用内每条语句、错误、应答与时序不变（不加 await，删除语义相同）；名额字面量 2；跨模块 import 只多 bootstrap 取工厂一条（`crossContextImports` +1）；不加 facade。
   清单变化预期：`ambientWiring` −8、`crossContextImports` +1、`moduleSymbolOwners` −4、`mutationEntrypoints` 不变（去掉 `applyLock`、加 `createIntentTurnActivity`）。

## 1. 盘点（调研于 HEAD `aca5b5b7d`）

- 信号量：只有 `runIntentTurn` 在 `:447` 取、`:492` 的 `finally` 放，包住 `systemAgents.run`（`:452-488`）；上下文组装在取名额之前，解析与结算在放之后。没有配置键、没有 `resize`。今天没有测试钉名额 2。
- 中止表：登记 `:257`（`beginTurn` 之后、组装上下文之前）；中止只经 `cancelIntentTurn`（工作集打断 `intentSessionRoutes.ts:559`、`/cancel-turn` `:717`），找不到时退回
  `persistence.cancelReservedTurn`（`intentSqlPersistence.ts:1047-1097`）；删除 `:325`（结算，无条件）、`:772-774`（`finally`，仍是同一个控制器时）、`:220`（起轮失败，无条件）。测试：
  `rfc234-turn-engine` `:839`（运行中中止）、`:283`（取消预约）、`:246`（起轮失败结算），`rfc293`、`rfc349`、`rfc384` 里的预约取消。
- 应用锁：`intentApplyEngine.ts:395-396` 按 `request.command.sessionId` 排队；同一会话第二次应用等第一次、由持久认领决定结果（同一个 `clientMutationId` 重放或 409，不同的在已提交的草稿上 409
  `intent-baseline-stale`）；只有 rfc343 经两个测试钩子测锁。
- 起轮点：`intentSessionRoutes.ts` 的 `void fireTurn` 十处（`:199`、`:331`、`:365`、`:399`、`:436`、`:569`、`:572`、`:628`、`:690`、`:728`）→ `dispatchIntentTurn`（`dispatcher.ts:55`）→
  `runIntentTurn`；排队续跑作业 `intent-queued-resumption`（`daemonSession.ts:852`）经 `daemonModules/intent.ts:195-205`、`composition/dispatch.ts:10-15` 到 `dispatcher.ts:218-247`（`:244` 起轮，
  `:183`、`:199` 跟进，`:156` 起轮失败结算）。MCP 豁免（`rfc329McpSurfaceLedger.ts:1156-1245`），WebSocket 只发事件。
- 切换窗口：业务排空只数 HTTP 请求（`databaseMigrationDaemonAdmission.ts:137-164`、`:312-322`），监听静默最多 2 秒（`daemonProviderBootstrap.ts:101`），排队续跑的排空只管准入
  （`application/queuedResumption.ts:21`、`:76-77`）；候选恢复后源会话关闭（`daemonProviderSession.ts:263-272` → `:164-174` → `daemonProviderRuntimeSession.ts:331-354`）；候选组合时取启动快照
  （`daemonSession.ts:847`、`:896`），维护服务的 `intentRecovery` 作业（`maintenanceCatalog.ts:40-45`，`bootDelayMs: 0`）按快照把在途行结算为 `intent-run-daemon-restart`
  （`application/maintenanceCommands.ts:52-66`）；回滚复用冻结的源组合与它自己的实例（`daemonProviderSession.ts:220-234`）。

## 2. 测试策略

- **新守卫** `tests/rfc699-intent-turn-activity-instance-boundary.test.ts`：两个文件无模块状态（普查同判据外加 let / 集合 / 值检查）；`src` 里无旧标识符（模块级的 `intentSem` / `liveTurnAborts`、
  `abortIntentTurn`、两个测试钩子）；轮次工厂在 `src` 里恰好调一次，以 `const turnActivity` 在 `composeDaemonIntentModules` 的函数体里（普查跳过 bootstrap 文件），经 `composition/dispatch.ts` 一行
  普通转出（不许记忆包装）；`createAtomicApplyLock()` 在 intent 里只出现在引擎的函数体内；从构造到消费的锚点（派发依赖、路由依赖、`fireTurn`、两处取消、派发器的运行与起轮失败结算、`runIntentTurn`
  的取名额与登记）；负对照（伪造语料一份、真实源码的变体）。
- **两个应用的测试** `tests/rfc699-intent-turns-two-applications.test.ts`（两个引擎，不登记 manifest）：单元——两个实例互不相干、名额各 2；组合——同一个库上组合两个 intent 包、经 HTTP 驱动：
  A 占满两个名额时 B 的轮次照常开始、A 的第三个等待；经 B 取消 A 的会话不中止 A 的运行；同一会话经 A、B 两个引擎的应用不互相排队；一个应用内名额 2 生效。运行期锚点：包里路由与派发拿到同一个实例、
  第二份组合拿到另一个。调研的探针（`r699/probe/zz-r699-probe.test.ts`）可作底稿。
- **随改的测试**：`helpers/intentResourceCatalogBinding.ts`（三个助手可选地收实例、默认每次新造）、`rfc234-turn-engine`（运行中中止的用例共用一个实例）、`rfc293`（4 处）、`rfc349`（1 处）、`rfc384`
  （经 `bundle.routes.turnActivity` 取消，加运行期断言）、三个 `rfc370` 文件（多一个字段）、`rfc343`（锁用例直接驱动 `createAtomicApplyLock()`）、`rfc546` 的负对照改用 `resource-operations` 族。
- **账本与锁**：`module-singleton-exceptions.json` 8 条 `pending` 删除；`rfc546` 的 `MAX_PENDING` 与 `FAMILIES`；分析器 `MUTABLE_SINGLETON_HAND_FILES`、`SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS`
  去掉 `turnEngine.ts`，`POOL_SAFE_SINGLETON_FILES` 去掉 `intentApplyEngine.ts`（rfc629 要求池安全的文件在账本里）；rfc629 的可变单例清单少一项；guard-manifest 一行；池文件重生成。
- **计数预期**（叠在 RFC-698 之后）：普查 228 → 220；`pending` 25 → 17；族 5 → 4；rfc629 清单 21 → 20；三张手工清单 15 → 14、16 → 15、11 → 10；守卫进只读池与语料簇、两个应用的测试进应用池。
  与 RFC-698 在账本、`rfc546`、rfc629 的清单与注释计数四处相邻，后落地的一方重数。

## 3. 偏离与余项

- 无偏离（按应用，合 S20 的目标）。
- 余项：提供方会话退役时中止它在途的轮次（今天与本 RFC 之后，源上的孤儿轮次都在割接后跑到结束）；名额可配置；其余 S20 族（resource-catalog、workspace-insight、platform/workspace、task-execution）。

## 4. RFC-294 演进

S20 第三族：intent 的模块级服务状态清零（按应用的实例；应用锁归引擎）。

## 5. 设计门（待做）
