# RFC-699 设计：intent 的轮次状态与应用锁归应用实例

落点：intent 的 `application/turnEngine.ts`（工厂与端口类型）、`application/dispatcher.ts` 与 `inbound/intentSessionRoutes.ts`（必填依赖）、`composition/dispatch.ts`（一行转出）、
`infrastructure/intentApplyEngine.ts`（锁进引擎）、`composition/apply.ts`（去掉测试钩子的转出），bootstrap 的 `daemonModules/intent.ts`（每个应用造一次）。RFC-294 S20 第三族（intent）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **工厂留在原文件**：`createIntentTurnActivity(): IntentTurnActivity` 把 `intentSem`（`new Semaphore(2)`）与 `liveTurnAborts` 收进闭包，返回普通对象字面量（不 `Object.freeze`：模块级的冻结
   持有者普查看不见，RFC-697 / 698 的教训）；方法对应今天的用法（设计门 N1 定名）——`acquireRunSlot(): Promise<() => void>`（原样返回信号量的承诺、不包 async，守卫钉方法体，否则多出微任务
   谁都抓不到）、`register(sessionId, controller)`、`abort(sessionId): boolean`（找到即中止并返回 true）、`unregister(sessionId, controller?)`（带控制器时只在仍是同一个时删，对应 `finally` 那一处；不叫
   `release`，免得与同一函数里的 `releaseSlot` 混淆）；方法体里的删除照旧写成 `liveTurnAborts.delete(`（rfc691 的文本检查认这个名字）。类型与工厂同文件、不进 `application/ports/`：没有适配器实现它，是应用自己的协调状态。`abortIntentTurn` 删除；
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
4. **不变量**：一个应用内每条语句、错误、应答与时序不变（不加 await，删除语义与位置相同）；名额字面量 2；跨模块 import 只多 bootstrap 取工厂一条（`crossContextImports` +1）；不加 facade。
   清单变化预期：`ambientWiring` −8、`crossContextImports` +1、`moduleSymbolOwners` −4、`mutationEntrypoints` 不变（去掉 `applyLock`、加 `createIntentTurnActivity`）。
5. **C14 状态归属**（RFC-294 2026-12-13 修订 R35；design §10.4 的“应用 / provider 会话”一行）：

   | 对象         | 创建者                                   | 共享键                                              | 并存实例                                                                         | 切换                                                                                         | 停止                                                            |
   | ------------ | ---------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
   | 名额与中止表 | `composeDaemonIntentModules`（每个应用） | 名额：无键（每个应用 2 个）；中止表：intent 会话 id | 同应用的路由（两处取消、`fireTurn`）与派发（含排队续跑作业）共用；两个应用各一个 | 源上在途的轮次在割接后跑到结束（写源库、结果到不了候选）；候选新造，恢复作业结算复制过去的行 | 随应用释放；条目在结算、`finally`（同一控制器时）与起轮失败时删 |
   | 应用锁       | 引擎（每个应用一个引擎）                 | intent 会话 id                                      | 同应用的路由与维护共用一个引擎；跨应用由持久认领决定                             | 应用在计数的请求里跑完、冻结会等它                                                           | 键在结算后删除                                                  |

## 1. 盘点（调研于 HEAD `aca5b5b7d`）

- 信号量：只有 `runIntentTurn` 在 `:447` 取、`:492` 的 `finally` 放，包住 `systemAgents.run`（`:452-488`）；上下文组装在取名额之前，解析与结算在放之后。没有配置键、没有 `resize`。今天没有测试钉名额 2。
- 中止表：登记 `:257`（`beginTurn` 之后、组装上下文之前）；中止只经 `cancelIntentTurn`（工作集打断 `intentSessionRoutes.ts:559`、`/cancel-turn` `:717`），找不到时退回
  `persistence.cancelReservedTurn`（`intentSqlPersistence.ts:1047-1097`）；删除 `:325`（结算，无条件）、`:772-774`（`finally`，仍是同一个控制器时）、`:220`（起轮失败，无条件）。测试：
  `rfc234-turn-engine` `:839`（运行中中止）、`:283`（取消预约）、`:246`（起轮失败结算），`rfc293`、`rfc349`、`rfc384` 里的预约取消。
- 应用锁：`intentApplyEngine.ts:395-396` 按 `request.command.sessionId` 排队；同一会话第二次应用等第一次、由持久认领决定结果（同一个 `clientMutationId` 重放或 409，不同的在已提交的草稿上 409
  `intent-baseline-stale`）；只有 rfc343 经两个测试钩子测锁。
- 起轮点：`intentSessionRoutes.ts` 的 `void fireTurn` 十处（`:199`、`:331`、`:365`、`:399`、`:436`、`:569`、`:572`、`:628`、`:690`、`:728`）→ `dispatchIntentTurn`（`dispatcher.ts:55`）→
  `runIntentTurn`；排队续跑作业 `intent-queued-resumption`（`daemonSession.ts:852`）经 `daemonModules/intent.ts:195-205`、`composition/dispatch.ts:10-15` 到 `dispatcher.ts:218-247`（`:244` 起轮，
  `:183`、`:199` 跟进，`:156` 起轮失败结算）。MCP 豁免（`rfc329McpSurfaceLedger.ts:1156-1245`，新基线上从 `:1329` 起），WebSocket 只发事件。
- 切换窗口：业务排空只数 HTTP 请求（`databaseMigrationDaemonAdmission.ts:137-164`、`:312-322`），监听静默最多 2 秒（`daemonProviderBootstrap.ts:101`），排队续跑的排空只管准入
  （`application/queuedResumption.ts:21`、`:76-77`）；候选恢复后源会话关闭（`daemonProviderSession.ts:263-272` → `:164-174` → `daemonProviderRuntimeSession.ts:331-354`）；候选组合时取启动快照
  （`daemonSession.ts:847`、`:896`；RFC-698 之后的基线上是 `:866`、`:915`，排队续跑作业在 `:870`），维护服务的 `intentRecovery` 作业（`maintenanceCatalog.ts:40-45`，`bootDelayMs: 0`）按快照把在途行结算为 `intent-run-daemon-restart`
  （`application/maintenanceCommands.ts:52-66`）；回滚复用冻结的源组合与它自己的实例（`daemonProviderSession.ts:220-234`）。

## 2. 测试策略

- **新守卫** `tests/rfc699-intent-turn-activity-instance-boundary.test.ts`：两个文件无模块状态（普查同判据外加 let / 集合 / 值检查）；`src` 里无旧标识符（模块级的 `intentSem` / `liveTurnAborts`、
  `abortIntentTurn`、两个测试钩子）；轮次工厂在 `src` 里恰好调一次，以 `const turnActivity` 在 `composeDaemonIntentModules` 的函数体里（普查跳过 bootstrap 文件），经 `composition/dispatch.ts` 一行
  普通转出（不许记忆包装）；`createAtomicApplyLock()` 在 intent 里只出现在引擎的函数体内，生产里只有一个引擎（`composeIntentApplyOperations` 在 `src` 里恰好调一次、`createIntentApplyEngine` 只在
  `composition/apply.ts` 里调）；从构造到消费的锚点（派发依赖、路由依赖、`fireTurn`、两处取消、派发器的运行与起轮失败结算、`runIntentTurn`）连同位置与实参（设计门 S2：只锚调用存在时，下列变异在推送上
  全过）——登记是 `const controller = new AbortController()` 之后的下一条语句、取名额的位置、三处删除：结算里 `unregister(input.sessionId)` 紧跟 `settleTurn`、在 `intent.turn.finished` 事件之前，
  `finally` 的第一条语句 `unregister(input.sessionId, controller)`，起轮失败 `if (settled) unregister(input.sessionId)`；`acquireRunSlot` 的方法体原样返回信号量的承诺；单元用例：带控制器的删除只删同一个、
  名额先进先出；值检查放行两个提示常量与 `INTENT_SCRATCH_DIRNAME` 的转出（名字查找用自有属性，`toString` 不算）；负对照（伪造语料一份、真实源码的变体）。
- **两个应用的测试** `tests/rfc699-intent-turns-two-applications.test.ts`（两个引擎，不登记 manifest）：单元——两个实例互不相干、名额各 2；组合——同一个库上组合两个 intent 包、经 HTTP 驱动：
  A 占满两个名额时 B 的轮次照常开始、A 的第三个等待；经 B 取消 A 的会话不中止 A 的运行；同一会话经 A、B 两个引擎的应用不互相排队；一个应用内名额 2 生效；一个应用内工作集打断中止在途的运行
  （设计门 N6：今天没有行为测试）。运行期锚点：包里路由与派发拿到同一个实例、第二份组合拿到另一个；A 的排队续跑作业起的轮次能被 A 的路由取消、B 的不能。按 RFC-294 plan §7.1 AC-15 第一行：同一应用
  两个入口共享、同宿主两个应用隔离（分别组合的应用同时充当“独立宿主、同一业务 id”）。
- **随改的测试**：`helpers/intentResourceCatalogBinding.ts`（三个助手可选地收实例、默认每次新造）、`rfc234-turn-engine`（运行中中止的用例共用一个实例）、`rfc293`（4 处）、`rfc349`（1 处）、`rfc384`
  （经 `bundle.routes.turnActivity` 取消，加运行期断言）、三个 `rfc370` 文件（多一个字段）、`rfc343`（锁用例直接驱动 `createAtomicApplyLock()`）、`rfc546` 的负对照改用 `task-execution-runtime` 族
  （最后迁的一族；不用 `resource-operations`，RFC-706 会把它清零）、另一会话 `rfc700-ci-wave3-consolidation` 钉的两个单例清单计数（设计门 S1：不改则推送的 SQLite 核心层红）。
- **账本与锁**：`module-singleton-exceptions.json` 8 条 `pending` 删除；`rfc546` 的 `MAX_PENDING` 与 `FAMILIES`；分析器 `MUTABLE_SINGLETON_HAND_FILES`、`SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS`
  去掉 `turnEngine.ts`，`POOL_SAFE_SINGLETON_FILES` 去掉 `intentApplyEngine.ts`（rfc629 要求池安全的文件在账本里）；rfc629 的可变单例清单少一项；guard-manifest 新守卫一行、rfc546 与 rfc629 两行的
  `lines` 随之重数（设计门 N4）；池文件重生成。
- **计数预期**（叠在 RFC-698 之后，设计门实测）：普查 228 → 220；`pending` 25 → 17；族 5 → 4；rfc629 清单 21 → 20；三张手工清单 15 → 14、16 → 15、11 → 10；rfc700 的两个计数 15 / 21 → 14 / 20；
  守卫进只读池与语料簇、两个应用的测试进应用池（只读 825 → 826、语料簇 176 → 177、应用 1,433 → 1,434，别的池不动）；guard-manifest 492 → 493。与 RFC-706 在账本、`rfc546`、分析器、rfc629、
  rfc700 各处相邻，后落地的一方重数。
- **集中验证**：按 RFC-294 plan §0 第 7 条（2026-12-13 修订）在共享 main 上进行、不建临时副本；按 `git ls-files` 取语料的用例看不到未提交的新文件，记明实际覆盖范围，确切提交以推送后的托管 CI 为准。

## 3. 偏离与余项

- 无偏离（按应用，合 S20 的目标）。
- 余项：提供方会话退役时中止它在途的轮次（今天与本 RFC 之后，源上的孤儿轮次都在割接后跑到结束）；名额可配置；其余 S20 族（resource-catalog、workspace-insight、platform/workspace、task-execution）。

## 4. RFC-294 演进

S20 第三族：intent 的模块级服务状态清零（按应用的实例；应用锁归引擎）。

## 5. 设计门（2026-12-15；派生只读 subagent，只审功能；三天暂停后在新基线 `f27e46a0`〔RFC-698 换基后的候选〕上从头重建整批模拟，补丁也能原样落在 `00081870` 上）

- **结论**：通过，2 条应改与 7 条细项（都已并入上文）：
  - S1：§2 漏了另一会话 `rfc700-ci-wave3-consolidation:1004-1006` 钉的两个计数（15 / 21 → 14 / 20）；只撤这一处改动，推送的 SQLite 核心层即红（“Expected length: 15, Received length: 14”）。
  - S2：守卫只锚调用存在不够——M11（`finally` 的删除改成无条件）、M12（去掉结算的删除）、M13（去掉起轮失败的删除）、M26（结算的删除挪到 `intent.turn.finished` 事件之后）、M27（登记挪到取名额之前：
    组装上下文期间的取消找不到控制器，持久回退结算了行，运行时却照样起跑并占着名额跑完）都改了行为、推送的行为测试全过，只有补的位置与实参锚点抓得到；M24（带控制器的删除条件取反）只有单元用例抓。
  - 细项：N1 方法定名（`acquireRunSlot` / `register` / `abort` / `unregister`；M25——把取名额包成 async——谁都抓不到，守卫钉方法体）；N2 值检查放行提示常量与转出、名字查找用自有属性；N3 新基线上
    的行号（`daemonSession.ts`、rfc329 账本）；N4 guard-manifest 另有两行的 `lines` 变；N5 proposal §4 的“启动时就结算”不准——恢复作业在恢复时以 0 毫秒计时器排进维护 worker、准入开放前没人等它，
    有一个短窗口里候选把复制过去的行显示为在跑（见 proposal §4 的改写）；N6 工作集打断没有行为测试（M07 只有守卫抓），两个应用的测试补一条；N7（信息）测试助手 `applyIntentChangeset` 每次新造引擎、
    推送还会触发 `windows-platform.yml`（它的路径过滤含 `turnEngine.ts`、`dispatcher.ts`、`intentSessionRoutes.ts`）。
- **接线**（模拟定稿）：`daemonModules/intent.ts` 里以 `const turnActivity = createIntentTurnActivity()` 造一次（经 `composition/dispatch.ts` 一行普通转出取工厂），简写交给派发与路由，排队续跑作业
  展开 `dispatch`；路由的 `fireTurn` 与两处取消、派发器的运行 / 起轮失败结算 / 复用 `deps` 的跟进都用它；`RunIntentTurnDeps`、`IntentDispatchDeps`、`IntentSessionRouteDependencies` 都必填。
  `createIntentApplyEngine` 只被 `composeIntentApplyOperations` 调、后者只被包调、每个应用一次，路由的 `intentApply` 与维护的 `activity` 是同一个引擎——挪进来的锁照旧串行一个应用里同一会话的每次应用。
  CLI 与维护 worker 的根不组合派发、路由与应用引擎（`maintenanceWorkerGraph.ts` 只组合 intent 的维护命令与不取锁的应用恢复场景），都不造。
- **对拍**（一次性记录器，每个引擎 27 步：各种起轮〔创建、消息、回答、迭代、重试、当前动作、工作集排后与打断、取消后的跟进、排队续跑作业〕、名额〔第三个等待、一个结束后先进先出开始〕、取消
  〔运行中中止、只有预约时的持久回退、无在途〕、起轮失败结算、应用〔持有一个；同 `clientMutationId` 重放等待后同一回执；另一次变更等待后 409 `intent-baseline-stale`；409
  `intent-draft-hash-mismatch`；409 `intent-turn-in-flight`〕）：SQLite **0 差异**（27 个应答、2,153 条语句同序同值、110 次轮次状态与锁调用同序、53 个会话事件）；PostgreSQL **0 差异**（应答、2,184 条
  语句的多重集合、调用与事件；两次 HEAD 之间同样出现的并发交错与无序查询的 IN 列表次序作为噪声剔除）。两个应用（两个引擎同样）只有预期的差异：A 占满两个名额时 B 的轮次进入运行时（HEAD 上排在后面）；
  B 取消 A 在跑的轮次——HEAD 中止 A 的运行时而行仍在跑，候选 A 的运行时继续、B 的持久回退把行结算为 `intent-run-aborted`，应答都是 `{aborted:true}`；随之 A 的第一个运行结束时候选让 A 的第三个进入、
  A 的运行落在被取代的行上、结果不装；同一会话经另一个应用的引擎应用不再等待（最终应答不变）。附带证据：HEAD 上一次中断的记录器运行让 SQLite 的轮次卡在运行时里、占着进程级信号量，同一文件里
  PostgreSQL 的用例拿不到名额——正是本 RFC 去掉的共享状态。
- **切换的归类**（源码，取消机制另由上面的运行印证）：轮次不被排空；源的结果到不了候选（源会话连同 provider 在候选恢复时、准入开放前关闭，之后的写在 `dispatcher.ts:202-208` 被接住）；恢复作业在恢复时以
  0 毫秒计时器排进维护 worker，准入开放后有一个短窗口；应用在冻结里跑完；回滚只在准入开放前可能、复用冻结的源组合与它自己的实例。没有任何用户可见的结果依赖经候选的取消碰到源上的轮次；变化只在
  候选一侧且是改进——窗口里的取消立刻把可见的行结算为 `intent-run-aborted`（HEAD 上行一直显示在跑、直到恢复作业标 `intent-run-daemon-restart`）。“无”的归类成立。
- **门**（`f27e46a0` → 候选）：普查 228 → 220；账本 203 / 25 / 5 → 203 / 17 / 4；`rfc546` 25 / 5 → 17 / 4；`architecture-report --gates` 60 个门除 SHA 行外相同；`crossContextImports` 8,487 → 8,488、
  `moduleSymbolOwners` 37,227 → 37,223、`mutationEntrypoints` 2,701 不变；模块分层 / `backend-value-scc` / 不可达 0 / 0 / 4；RFC-653（650 个作用域 0 发现）、RFC-662（2,597）、RFC-624（54）不变；
  depcheck 5,119 个模块 0 违例；其余见上文的计数预期。
- **全量**（SQLite，提交后的副本、三条线）：3,363 个文件、29,141 条用例，28,998 过 / 142 跳 / 1 败（`rfc321` 的可达历史用例，副本历史所致，基线副本同样败）；没有超时、没有重跑掩盖。PostgreSQL 两个
  引擎 intent 相关 113 个文件 1,780 / 0；两个应用的测试 SQLite 8 遍、两个引擎 3 遍都过，intent 应用池 10 个文件不隔离的共享批 83 / 0。
- **变异**（28 个，抓手都在推送上）：除 M25（已由钉方法体补上）外都被抓；只有守卫抓的 M07、M11、M12、M13、M19、M26、M27，只有单元用例抓的 M24；其余由守卫、rfc384、rfc546、rfc234、两个应用的测试与
  类型检查抓。补丁：`rfc699-gate-sim.patch`（对 `f27e46a0`，25 个文件 +1,838 / −167）。

## 6. 集中验证（2026-12-15～16；按 RFC-294 plan §0 第 7 条〔2026-12-13 修订〕在共享 main 的工作树上，不建临时副本）

- **实施**：设计门的整批补丁原样落在共享工作树上（后端代码与 origin/main `33ada77fd` 相同），另改三处——`rfc546` 的负对照改用 `task-execution-runtime` 族（RFC-706 会清零 `resource-operations`）；
  守卫钉 `acquireRunSlot` 的方法体（原样返回信号量的承诺，连同 async 包装的负对照，补设计门的 M25）；两个应用的测试加工作集打断一条（设计门 N6）；guard-manifest 三行的 `lines` 重数。冻结的候选补丁
  `r699/rfc699-cand.patch`（25 个文件）供实现门按路径审。
- **静态**：tsgo、改动的 22 个文件 eslint `--max-warnings 0`、prettier、`lint:promises`、depcheck（5,119 个模块 0 违例）、池 `--check`（只读 826、语料簇 177、应用 1,434）都过。
  `architecture:report --gates` 读已提交的源码，在共享树上只会复查 HEAD，本地不跑——设计门在提交后的整批模拟上跑过（60 个门除 SHA 行外相同），推送后的确切提交以托管 CI 为准。
- **后端全量**（SQLite，`--isolate --randomize`，三条线加两个内存重的架构文件；清单取自文件系统，两个新测试在内）：3,356 个文件，29,001 过 / 142 跳 / 0 败；真实 home 无残留。覆盖范围说明：按
  `git ls-files` 取语料的用例看不到两个未提交的新测试文件；运行期间工作树里另有另一会话 RFC-707 的在制改动（task-execution 的恢复文件），与本 RFC 的路径不相交。
- **PostgreSQL**（两个引擎，65 个文件 1,002 / 0）：intent 相关套件、两个新测试、`rfc234`、`rfc293`、`rfc343`、`rfc384`、`rfc546`、`rfc700`。

## 7. 实现门（2026-12-16；派生只读 subagent，只审功能；按路径审冻结的候选补丁 `r699/rfc699-cand.patch`，施加在 `00081870`〔origin/main 的后端代码〕上，行为的 HEAD 是 `00081870`）

- **结论**：通过，生产代码无问题，2 条应改都在新测试里（补丁已施加），3 条细项：
  - S1：两个应用的测试里工作集打断一例在 PostgreSQL 上偶发失败（7 次双引擎里 1 次，压力循环里也撞到；单跑这一例 40 / 40）——A 的孤儿运行与 B 的接替轮次等同一道闸、一起放行，两次 `settleTurn` 重叠，
    PostgreSQL READ COMMITTED 下被取代的结算晚提交时把 B 的轮次写回在途（既有的读后写，见 `docs/audit-backlog.md` 2026-12-16 一条，不归本 RFC）。推送只跑 SQLite 半边、夜间的 PostgreSQL 半边会偶发红。修：每次运行各有
    一道闸（`${marker}#n`），等 B 的接替开始、放 A 的孤儿并等它落成 `intent-context-superseded`、再放其余；压力 90 / 90（含两个失败种子），修后的文件照旧抓 M06、M07、M08、M15、M16、M20、M21、M22、M31。
  - S2：守卫的位置锚点比 §2 的意图松，五个真实的失误推送全过——M32 / M41（取消的短路）、M35（登记连同控制器挪到 `beginTurn` 之前：`beginTurn` 失败时留下陈旧的控制器，之后对只有预约的轮次取消答
    `{aborted:true}` 却不做持久取消）、M45 / M47（`finally` 的条件删除挪进 `catch` 或运行时调用内层的 `finally`：M47 在运行时返回之后、结算之前到达的取消会丢掉有效的结果）、M50（`releaseSlot()` 之后多一次删除，只因
    负对照的替换碰巧落在新的第一处而被抓）。修：删除必须在 `runIntentTurn` 顶层 `try` 的 `finally` 里；登记在 `beginTurn` 之后；`if (turnActivity.abort(sessionId)) return true` 是取消的第一条语句；
    `runIntentTurn` 里 `deps.turnActivity.*` 的调用计数（登记 1、取名额 1、删除 2）；五个新负对照；guard-manifest 的 `lines` 1146 → 1291。修后的守卫抓 M11、M12、M13、M24、M26、M27、M32、M35、M41、M45、M47、M50。
  - 细项：`composition/apply.ts` 的注释“两个 bootstrap 根都调它”早已不实（生产只有 intent 包一处），本 RFC 顺手改；两个应用的应用锁一例用两个独立引擎证明锁归引擎、对两个包只断言引擎不同（守卫补足）；
    即发即忘的轮次可能活过一个用例、对已重置的库记一条被派发器吞掉的日志，无害。
- **对拍**（复用设计门的记录器，每个引擎 27 步、两轮）：SQLite 27 个应答、2,153 条语句同序、110 次轮次状态与锁调用同序、53 个事件，**0 差异**（HEAD 对 HEAD 也 0）；PostgreSQL 27 个应答、2,184 条语句按集合比较、
  110 次调用与 53 个事件同序，**0 差异**。候选里 43 次轮次状态调用都落在一个实例、15 次锁调用都落在一把锁。两个应用（7 步，两个引擎两轮）只有预期的差异。
- **落位与门**：两个文件无模块状态（普查 228 → 220，intent 的 8 条清零）；账本 25 → 17、族 5 → 4、`rfc546` 17 / 4；构造恰好一处（`daemonModules/intent.ts:157`）、一行普通转出；同一个实例到达每个消费点（运行期由
  记录器、rfc384 与两个应用的测试确认）；应用引擎每个应用一个；CLI 与维护 worker 的根都不造；`architecture-report --gates` 216 行输出除 SHA 行外相同（模块分层 0、`backend-value-scc` 0、不可达 4；
  `ambientWiring` −8、`crossContextImports` +1、`moduleSymbolOwners` −4、`mutationEntrypoints` 2,701）；RFC-653 / 662 / 624 不变；depcheck 0 违例；池同步；分析器清单、rfc629、rfc700 的数同设计；静态检查都过。
  评审期间 origin/main 前进到 `b544dce8d`（另一会话的 RFC-707），候选与之路径不相交，在其代码上池同步、类型检查干净、12 个相关文件 154 / 0。
- **变异**（47 个，每个对 128 个 intent 相关文件跑 SQLite 并做类型检查）：42 个被抓、5 个漏网（S2，修后都抓）；没有只在夜间的；PostgreSQL 半边对抽样的行为抓手（M06、M07、M08、M15、M22、M31、M44）都再抓到一遍；
  M25（取名额包成 async）已被抓。
- **确定性与池**：两个应用的测试在 SQLite 上确定，PostgreSQL 上的那一例由 S1 修；`intentResourceCatalogBinding.ts` 的 20 个使用方 SQLite 1,595 / 0、两个引擎 2,082 / 0；推送规划里守卫在 2 号分片的
  `shared-readonly-2`、两个应用的测试在 4 号分片的 `shared-sqlite-app-4`，按 CI 的方式整单元跑 1,017 / 0 与 362 / 0。
- **修补复验**（本会话，共享 main）：tsgo、eslint、prettier 无问题，池同步；按 RFC-294 plan §0 第 7 条复跑 `tests/architecture/` 全部、扫测试树的 39 个守卫与两个新测试，183 个文件 1,930 过 / 4 跳 / 0 败；
  两个应用的测试两个引擎连跑 5 遍各 8 / 8。

## 8. CI 与 AC-15 的证据（2026-12-16）

- **CI**：CI：exact SHA `2ee1e774` 的主 CI run 49716959527（完整档）第 1 次尝试全绿——28 个作业通过、3 个按档跳过；同 SHA 的 windows-platform run 49716959489 与 CI timing refresh run 49717997619 通过。
- **AC-15**（RFC-294 plan §7.1 第一、二行）：同一应用两个入口共享——路由（两处取消、`fireTurn`）与派发（含排队续跑作业）用同一个实例，`rfc384` 的运行期断言与两个应用的测试（A 的排队续跑作业起的轮次能被 A 的
  路由取消、B 的不能）；同宿主两个应用隔离——名额、取消（含工作集打断）与应用锁按应用，`rfc699-intent-turns-two-applications`（两个引擎，推送跑 SQLite 半边、夜间跑 PostgreSQL 半边）；独立宿主同一业务 id——
  分别组合的两个应用即是。C14 的状态归属表见 §0 第 5 条。**缺口**：提供方切换中源上的孤儿轮次跑到结束（不主动中止）是 HEAD 与本 RFC 共同的行为，记为余项（§3）；交接与停止（§7.1 第二行）对这两个纯内存对象
  没有可释放的外部资源，未单列测试。
