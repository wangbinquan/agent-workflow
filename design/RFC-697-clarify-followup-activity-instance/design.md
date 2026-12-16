# RFC-697 设计：澄清追问在途表归应用实例

落点：collaboration 的 `infrastructure/clarifyFollowupActivity.ts`（工厂与空闲检查）、`composition`（导出工厂、组合时取实例）、`bootstrap/daemonModules/taskExecution.ts`（每个应用造一次）。
RFC-294 S20 第一族（collaboration）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **工厂留在原文件**：`createClarifyFollowupActivity(): ClarifyFollowupActivity` 把 `active` 收进闭包；`current`、`begin` 与它们的 409 文案逐字；`assertClarifyFollowupIdle(activity, nodeRunId)`
   留在同一文件、读 `activity.current`。文件路径不变（S15 ↔ S20 的冲突矩阵按路径记它）。同形先例：`createTaskTerminalWatch`（`task-execution/infrastructure/executionWatch.ts:69`），普查不计。
   - 拒绝留在在途表文件、不进 `sealRound.ts`：RFC-683 的守卫禁止 `sealStore.ts` 里 `throw` 与 `new ConflictError`，`sealRound.ts` 的 SHA 锁与封存次序锚点不动；端口
     `ClarifySealStore.assertFollowupIdle`（`application/ports/clarifySeal.ts:158-159`）不变——RFC-683 当时就写了“S20 以后可换注册表实例”。
2. **谁造实例**：每个应用在 `bootstrap/daemonModules/taskExecution.ts` 里造一次，紧挨着 `createTaskTerminalWatch()`（`:253`）与命令上下文——这个包已经是唯一造快捷决定命令（`:280`）与续跑支持
   （`:349`）的地方；实例挂在包的返回值上，`daemonHttpComposition.ts` 把它交给 `composeCollaborationRouteOperations`。先例：RFC-535 的终态观察、RFC-533 的预算（各带“生产只造一次”的守卫）。
   不取“应用根造”（RFC-548 / 668 / 669 的形状）：要给应用加两个必填输入、动大量夹具，而这个包本来就随应用一次。
3. **注入**：必填依赖，绑定名 `clarifyFollowups` 一以贯之——连同封存存储的字段（设计门 S2：`createClarifyAutoDispatchDependencies` 把整份输入交给 `createClarifySealStore(input)`〔`autoDispatchStore.ts:289`〕，
   `clarifySealEntry` 的输入类型取 `Parameters<typeof createClarifySealStore>[0]`、那一调用被 rfc683 `:736` 与 rfc689 `:908` 文本锁住——两个名字就得多一跳改名与重锁；守卫据此禁旧标识符）。collaboration 内：
   `composeCollaborationRouteOperations` 收实例、交给 `createClarifyFollowupOperations` 与 `createCollaborationRouteOperations`（后者放进封存的字面量）；`createClarifySealStore({ db, taskExecutionParticipants,
clarifyFollowups })`，字段类型取 `Parameters<typeof assertClarifyFollowupIdle>[0]`——`sealStore.ts` 不取 application 的端口类型（取了会让 `rfc372-review-followups` 的 O3 import 锁红，设计门 S3）；`createClarifyAutoDispatchDependencies`、
   `createClarifyContinuationConvergence`、`createClarifyDecisionCommand` 与旧的测试桥 `createClarifyDecisionCommandContext` 的输入类型各加一项（必填；旧桥保留——它与 rfc395-wave2、rfc359-w12 一起
   测的三个桥要删就一起删，设计门 N7）；`clarifyDecisionCommand.ts` 只取在途表的**类型**（`rfc395-wave2-followup-composition` 转译这个文件、注入固定的依赖表，新加值 import 会让它红，设计门 S1、M14）。
   测试助手 `tests/helpers/clarifyUseCases.ts` 只在封存与派发的参数类型上可选、缺省每次新造，只有 rfc372-light-clarify 的 submit 用例要传共享的实例。
4. **生命周期**：不在应用停止时中止在途生成；实例随应用丢弃，与今天“随进程结束”同义。
5. **不变量**：事务内次序（空闲检查在封存回调里的位置：快捷通道的任务锁、轮次锁、轮次读、终态检查与 `taskStatuses` 之后，`sealAnswersServerSide` 之前）、3 个错误构造点与文案、延迟 import 个数、
   每条语句；不加新的跨模块 import 或 facade；application 不取 infrastructure。

## 1. 盘点（调研于 HEAD `950a11bcc`）

- 在途表 `:9`（Map）、`:11-24`（`current` / `begin`）、`:27-34`（空闲检查）；端口类型 `application/ports/clarifyFollowup.ts:104-124`。
- 错误构造点（RFC-662 预言 `{409: 3}`，`tests/fixtures/rfc662-error-code-status-oracle.json:335-337`）：`begin` 占键（生产走不到——`launch()` 读 `current()` 与调 `begin()` 之间无 await，
  `application/clarifyFollowup.ts:205-232`；只有测试走到）、空闲检查、`launch()` 遇到不同的在途请求（`:207-211`）。
- 消费链：路由的追问生成 / 取消与详情（`composition/collaborationRouteOperations.ts:7`、`:97-104`、`:111-117`）；控制通道封存（`infrastructure/collaborationRouteOperations.ts:198-214` →
  `clarify/clarifySealEntry.ts:15-20` → `sealStore.ts:176-178`）；快捷通道（`application/commandEntries.ts:159-164` → `clarify/clarifyDecisionEntry.ts:14-19` → `autoDispatchStore.ts:278`、
  `:289` → `application/clarify/autoDispatch.ts:328`）——今天没有测试在追问在途时走快捷通道；续跑收敛（`clarifyContinuationConvergence.ts:33`，造封存存储、从不封存，`autoDispatch.ts:760`）；
  MCP `answer_clarify` 经 HTTP 操作到前两者之一。WebSocket、启动与关停不碰在途表。

## 2. 测试策略

- **新守卫** `tests/rfc697-clarify-followup-activity-instance-boundary.test.ts`（设计门 S4：比 RFC-535 的守卫要紧——单例普查跳过 bootstrap 文件〔`architectureReport.ts:2605`、`:3059`〕，在包文件的
  模块作用域写 `const clarifyFollowups = createClarifyFollowupActivity()` 就是每个进程一张表、却能过普查与“只调一次”的计数〔变异 M16〕；经工厂造的模块级持有者 `rfc546` 也看不见〔M01〕）：
  在途表文件无模块级状态（普查同判据外加自己的 let / 集合 / 值检查）、只导出工厂与空闲检查；`src` 里无旧标识符 `clarifyFollowupActivity`；工厂只在 `composeDaemonTaskExecutionModules` 的函数体里以
  `const clarifyFollowups` 造一次、从 collaboration 的 `composition` 取；通向封存存储的每个工厂（封存存储、派发依赖）的调用方只限所列；包恰好交出三次；16 个锚点证明同一个绑定到达每个消费方；
  负对照（伪造语料上一份，以便 RFC-317 T14 认出，另以真实源码的变体一份）。
- **运行期断言**（必做，设计门 S5）：`rfc382-daemon-task-execution-bundle` 里断言组合好的应用中包上的实例就是交给快捷决定命令与 HTTP 路由操作的那一个——两个应用的测试自己组合应用、看不见包的接线，
  这是唯一的行为证据（8 行，两个引擎通过，抓 M03、M04、M22）。
- **两个应用不串**（两个引擎）：单元——两个实例，A 上 `begin` 只让 A 忙，释放与过期释放各自独立；组合——两套路由操作与快捷决定命令各用自己的实例、同一个库：A 上挂一个受控的生成，A 的封存
  与 A 的快捷决定都 409，B 对同一轮次的封存不受挡、A 迟到的追加随后 `clarify-followup-closed`；再反过来（顺带补上快捷通道在追问在途时的覆盖）；独立成文件
  `tests/rfc697-clarify-followup-two-applications.test.ts`（名字里没有守卫关键字、不登记 manifest；PostgreSQL 半边只在夜间，与黄金的先例一致）；可选再断言 `launch()` 对不同请求的忙碌 409 文案
  （今天只有 RFC-662 的点数守着它，设计门 N6）。
- **随改的测试**（设计门 S1 补全：第一次类型检查 23 个测试文件与助手里 43 个错误）：RFC-683 / 686 / 688 / 689 / 693 的黄金助手（夹具都逐字不变）、`legacyTaskDrive.ts`、`taskDriveCoordinatorFactory.ts`、
  rfc128-p5-d-autodispatch（2 处）、rfc386、rfc359-w4-b1-batch2d（`composeGateContinuationSupport` 的输入类型取自收敛的输入，所有调用方都要这个字段）、rfc654、rfc359-w7、rfc370-m2、rfc359-t2b（4 处）、
  rfc359-w12-composition、rfc359-w12-context-contracts、rfc395-wave2-followup-composition；rfc490、rfc372-light-clarify（同一个测试里追问与封存共用一个实例；`tests/helpers/clarifyUseCases.ts:113` 加可选的实例、缺省新造）、rfc372-review-followups（O1、O3 改用实例，
  源码文本锁随改）、rfc372-async-followup、RFC-683 与 RFC-693 的黄金助手（夹具逐字不变；S01 的生成与路由封存共用一个实例；订正“模块级”注释）、路由操作 / 组合 / 决定命令 / 续跑支持的直接调用方
  （各加一个输入）、`productionPerformanceApplication.ts`（与它的决定命令共用一个实例）。
- **账本与锁**：`module-singleton-exceptions.json` 两条 `pending` 删除；`rfc546` 的 `MAX_PENDING` 32 → 30、`FAMILIES` 去掉 `collaboration-followup`（`OPEN_SUCCESSORS` 留到 S20 收口）；
  `backendBatchPurityAnalyzer.ts` 的 `MUTABLE_SINGLETON_HAND_FILES`（`:181`）与 `SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS`（`:1915`）去掉这个文件；`rfc629-ci-optimization-invariants` 的清单
  （`:1125-1151`）随之少一项（与另一会话 RFC-696 的同一处改动逐文件避让，后落地的一方重数——它先落地则 23 → 22、分析器两项按它的新行号删、池的计数按它的数重算；注释“24 files, as before RFC-673”随之改，设计门 N3）；`rfc395-serialized-insert-source-locks.json` 里 `sealStore.ts` 的 sha256 与说明；rfc683 / rfc689 守卫里
  决定命令与路由封存的字面量锚点；guard-manifest 一行；池文件重生成（设计门实测：守卫进只读池 817 → 818 与其语料簇 162 → 163，两个应用的测试进 SQLite 应用池 1342 → 1343，其余五个池不变；设计门 N1）；端口类型上
  “Process-local registry” 的文档注释随改（N4）；架构报告 60 个门不变，清单类有三处预期的变化——`crossContextImports` +1（bootstrap 从 collaboration 的 `composition` 取工厂，同 RFC-535 的观察）、
  `mutationEntrypoints` +1（工厂按名字归类）、`ambientWiring` 235 → 233（N2）。

## 3. 偏离与余项

- 无偏离。
- 两个应用之间今天共享的不只封存（设计门 N5）：HEAD 上应用 B 的轮次详情显示 A 在途的生成、B 的取消会中止 A 的生成；本批之后都按应用分开。两个应用也都能在同一个轮次上起生成——追加在事务里的
  复查（`clarify-followup-closed` / `stale`）照旧守住轮次。
- 余项：其余 S20 族（建议次序：identity-access → workspace-insight → intent → resource-catalog → platform/workspace → task-execution，后两族排在 RFC-694 / 695 之后）；提供方切换窗口里源上在途的
  生成不再挡住候选应用的封存——这正是本批要的（源上的追加本来也写不到目标库），设计门明确确认。

## 4. RFC-294 演进

S20 第一族：collaboration 的模块级服务状态清零；`pending` 32 → 30。

## 5. 设计门（2026-12-11；派生只读 subagent，只审功能；在 origin/main `143232a68` 的代码上按整批模拟）

- **结论**：通过，无阻断项；5 条应改与 9 条细项已并入 §0–§3。模拟补丁 46 个文件（+1,364 / −134），在 `9a509be`（即 `143232a68` 的代码）上干净合入。
  - S1 消费方清单补全（第一次类型检查 23 个文件 43 个错误）、验收的黄金夹具扩到 683 / 686 / 688 / 689 / 693；`clarifyDecisionCommand.ts` 只取类型；S2 一个绑定名 `clarifyFollowups` 一以贯之；
    S3 封存存储的字段不取 application 端口类型；S4 守卫的规格（工厂在函数体里造、所有通向封存的工厂的调用方、16 个锚点）；S5 rfc382 的运行期断言必做。
  - 细项：池的变化（N1）、架构报告清单的三处预期变化（N2）、rfc629 注释的计数（N3）、端口注释（N4）、两个应用之间状态与取消也曾共享（N5）、`launch()` 忙碌 409 的可选断言（N6）、保留旧桥（N7）、
    行号（N8）、两个应用测试的 PostgreSQL 半边只在夜间（N9）。
- **谁造实例**：任务执行包是更好的主人——三个消费方都在包里或在它下游，HTTP 本来就读包（`executionPermits`、`childTaskBudget`、`taskRolePolicy`），包每个应用只组合一次（`daemonApplication.ts:569`）；
  应用根造要加两个必填输入、动包与 HTTP 的夹具，无益。提供方切换：确认是预期的——源上的生成追加到源库，回滚复用冻结的源组合与它自己的表，源的封存照旧被挡到它的生成落定；没有别的读者
  （无 WebSocket、会话、启动关停或其他包的读者；MCP 经 HTTP）。
- **对拍**（每个引擎 34 步，基线与候选；一个应用服务 HTTP 与 MCP 的 `get_clarify_session` / `answer_clarify`，追问在途、取消、落地与空闲）：一个应用内 28 步两个引擎 0 差异（响应、错误类 / 码 / 文案、
  每条语句、在途表的 begin / release / 空闲检查调用；在途时两条通道、两种传输的封存都 409 `clarify-followup-busy`、文案同 HEAD）；两个应用之间每个引擎 6 处预期的差异（B 的详情不再显示 A 在途的生成；
  B 的控制通道封存 HEAD 409、候选封存成功；B 的取消不再中止 A；A 迟到的追加改为 `clarify-followup-closed`〔HEAD 结束于 `clarify-followup-canceled`〕）。两个应用的测试两个方向（A 持有 / B 经控制通道封存；
  B 持有 / A 经快捷通道）加一个应用内的用例，SQLite 3 / 3、PostgreSQL 3 / 3。
- **门的计数（前 → 后）**：单例普查 235 → 233；账本例外 / `pending` 203 / 32 → 203 / 30；`rfc546` `MAX_PENDING` 32 → 30、`FAMILIES` 7 → 6（`OPEN_SUCCESSORS` 不变）；`architecture:report --gates`
  退出 0、60 个门不变；模块分层 / `backend-value-scc` 0；RFC-653 不变；RFC-662 2,472（`clarify-followup-busy` 3）；RFC-624 52；guard-manifest 488 → 489；分析器手工清单 `MUTABLE_SINGLETON_HAND_FILES`
  16 → 15、`SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS` 18 → 17；池：只读 817 → 818、语料 162 → 163、应用 1342 → 1343；rfc629 可变单例清单 24 → 23；SHA 锁 `sealStore.ts` 的哈希随改（附审阅说明）；
  depcheck 5,037 不变；`lint:promises`、tsgo、eslint、prettier 无问题。
- **后端全量**（SQLite）：3,341 个文件都至少跑过一次（设计门的运行器有一次空文件清单的错，三个进程各以随机次序起了整个套件，跑完 2,941 个不同文件后停下，余下 400 个分三路补跑 3,563 过 / 0 败）；
  唯一的败是 `rfc321`（副本的合成历史里没有账本记的提交，基线副本同样失败）；没有以重跑掩盖。PostgreSQL 17.12：84 个双引擎的澄清、追问、思维导图与黄金文件加改动与新增的测试 847 过 / 0 败——
  黄金 RFC-683 13 / 13、RFC-693 25 / 25、RFC-689 32 / 32、RFC-686 15 / 15、RFC-688 17 / 17，夹具都没有变。
- **变异**（23 个，加一个设计备选 V1）：全部在推送上被抓（SQLite 核心层或类型检查），0 个只在夜间、0 个漏。只有守卫抓的：M15（续跑收敛拿到新造的表——它从不封存，行为看不出）、M16（构造提到包的模块作用域）；
  M01（经工厂造的模块级持有者）守卫与两个应用的测试抓、`rfc546` 不抓；M19（`launch()` 对不同请求改为加入）只有 RFC-662 抓（N6）；V1（封存存储取端口类型）让 rfc372-review 的 O3 红，证实 S3。
- **模拟相对设计的偏离**（已并入上文）：一个绑定名（S2）；封存存储字段的类型（S3）；两个应用的测试独立成文件；rfc382 断言（S5）；旧桥保留、字段必填；端口注释随改。

## 6. 集中验证（2026-12-11；提交后的副本：叠在 RFC-694 的候选之上〔其下是已发布的 RFC-695〕，RFC-697 一个提交，46 个路径）

- **候选**：设计门补丁（基于 `143232a68` 的代码）3-way 合到 RFC-694 的候选上，只有 guard-manifest 与池文件冲突（加本批一行、同步改过的守卫行数——rfc629 优化不变量那一行原记 4826 行、实为 3336，
  本批改了那个文件而随之订正；491 行；池文件重生成：只读 820、语料 163、应用 1344）。tsgo 无问题。
- **静态**：tsgo、eslint `--max-warnings 0`（42 个后端 TS 文件）、prettier、`lint:promises` 无问题；depcheck 5,043 个模块 0 违例；`architecture:report --gates` 退出 0（模块分层、`backend-value-scc`、
  application 直接副作用、`unconsumed-public-symbols-collaboration` 0；不可达 4）。
- **关键检查一次跑**（SQLite）：`rfc546`、rfc629 优化不变量、新守卫、两个应用的测试、rfc382（包的实例到达决定命令与 HTTP 的运行期断言）、rfc683 / rfc689 守卫、RFC-683 / 686 / 688 / 689 / 693 的黄金，
  12 个文件 187 / 187。
- **后端全量**（SQLite、`--isolate --randomize`、三路并行）：3,338 个文件、28,912 个用例，28,772 过 / 138 跳 / 2 败——`rfc321`（副本没有 git 历史）；`rfc632` 的 Track B1（CI 计时的零产物核验）撞了它自己的
  15 秒上限（15.0 秒；那一段负载约 20）——单独跑 9.2 秒通过，RFC-686 的全量里同一条也这样超时过，与本批无关（本批不碰 CI 计时）；那个测试文件另一会话正改着、未提交，不动它。真实 home 下无遗留。
- **PostgreSQL**（`r681-pg`，17.12，两个引擎）：设计门的澄清 / 追问 / 思维导图选集加 RFC-683～693 的黄金、新守卫、两个应用的测试与 rfc382，86 个文件 1,606 个用例，1,605 过 / 1 败——
  `scheduler-clarify-inline` 的 “inline multi-round prompts carry only the new Q&A delta …” [postgresql] 撞了 15 秒上限（15.8 秒，随后它在后台继续的查询报了一条“用例之间的未处理错误”）；同一个文件单独跑
  在候选与基线上都 10 / 10，那条用例 PostgreSQL 4.24 秒对 4.33 秒、SQLite 1.80 秒对 1.93 秒——没有回归，是那一段机器负载下的超时（同一时段另一会话也在本机跑测试），判为环境性的；CI 上这个文件在
  推送的 SQLite 核心层跑。
- **两个应用的测试重复**：SQLite 10 / 10（每次 3 个用例）；两个引擎 4 / 4（每次 6 个用例）。

## 7. 实现门（2026-12-12；派生只读 subagent，只审功能；候选 `ed5b18b`〔叠在 RFC-694 的终版 `924c45b` 上〕，行为的 HEAD 是 `924c45b`）

- **结论**：通过，1 条应改（只动测试）与 4 条细项（候选 `e842c10` 修了应改与 N1）：
  - 应改 S1：守卫钉了包从 collaboration 的 `composition` 取工厂，却没钉 `composition.ts:29` 保持一行普通的转出——换成带记忆的包装（变异 N14：`export const createClarifyFollowupActivity =
(() => { let shared; return () => (shared ??= build()) })()`）会让一个进程里的所有应用又共用一张表（SQLite 的测试池、RFC-349 的源与候选应用），正是本 RFC 要消掉的缺陷；而 tsgo、eslint、
    相关的 377 个文件（3,641 / 0）都绿——普查不看闭包里的 `let`，两个应用的测试直接用基础设施里的工厂，rfc382 只组合一个应用（顶层 `let` 的 N01、持有对象的 N15 只有 `rfc546` 抓）。补了：守卫要求
    `composition.ts` 里恰好一行普通转出、不声明这个名字，连同伪造与真实源码的负对照；manifest 的行数 770 → 828；修补后 N14、N15 都让守卫红，两个引擎对照绿。
  - N1：两个应用的测试没钉两条写在设计里的行为——跨应用的取消隔离（§3 / 设计门 N5）与 `launch()` 的忙碌文案（`application/clarifyFollowup.ts:208-211`：M19 只有 RFC-662 的点数抓、N13 改文案不改码
    谁都不抓，而 proposal §2 说 3 个忙碌点的文案不变）——补了这两条断言，M19 与 N13 在推送的 SQLite 上红。
  - N2：§2、§5 列的三处清单变化之外，`moduleSymbolOwners` 也变（36,536 → 36,535：去掉 `active` 与 `clarifyFollowupActivity`、加 `createClarifyFollowupActivity`），不涉及任何门；§5 的
    “RFC-662 2,472” 是 RFC-694 之前的数，这个叠合栈上 HEAD 与候选都是 2,471（`clarify-followup-busy` 3）——RFC-694 删了一个点，本批不改。
  - N3：重录黄金写的是 `JSON.stringify(…, null, 1)`，原样重录在 HEAD 与候选上都有约 44k 行差异，`prettier --write` 之后夹具逐字相同。
  - N4（信息）：`scripts/ci/backend-shared-pool.ts` 在 `FULL_TRIGGER_EXACT_PATHS` 里，这次推送走完整档、迁移层也跑；两个应用的测试与黄金的 PostgreSQL 半边照设计 N9 只在夜间。
- **对拍**（实现门自己的记录器，每个引擎 92 步：一个应用内 76 步、两个应用之间 16 步——追问的起始与状态、取消本请求与另一个请求 id、在途 / 取消且已释放 / 取消但仍登记〔生成器无视中止〕/ 落地 / 失败 /
  重放 / 第二个忙碌请求、HTTP `defer=true` 与 `false`、MCP `get_clarify_session` 与两条通道的 `answer_clarify`、直接的 `seal` 与 `submitDecision`）：一个应用内 76 / 76 步两个引擎相同（响应、
  错误类 / 码 / 类别 / 文案；SQLite 1,428 条、PostgreSQL 1,865 条语句连同值与连接；41 次 begin / release / 空闲检查调用连同当时的语句数）；两个应用之间每个引擎 16 步里 13 步不同、都出自预期的
  改变（B 不再看见或挡住 A 的生成、B 的取消不再中止它；A 迟到的追加以 `clarify-followup-closed` 收场；B 生成时 A 的快捷决定 200 而不是 409，B 随后自己的快捷决定 `clarify-already-answered`——终态
  检查在空闲检查之前；其余是随之而来的行与语句），别无差异。
- **落位与接线**：在途表文件无模块状态（普查 235 → 233、账本 `pending` 32 → 30、例外 203、`MAX_PENDING` 30、`FAMILIES` 6）；只在 `taskExecution.ts:257` 以 `const clarifyFollowups` 在
  `composeDaemonTaskExecutionModules` 里造一次；同一个绑定的交接 `taskExecution.ts:291`、`:360`、`:570` → `daemonHttpComposition.ts:405` → 路由操作的组合 `:98`、`:110` → 基础设施的路由操作
  `:208` → `sealStore.ts:181`；`clarifyDecisionCommand.ts:48`、`:116` → `autoDispatchStore.ts:294`；`clarifyContinuationConvergence.ts:43`；通向封存存储的每个工厂的调用方恰如守卫所列；决定命令
  只取端口的类型（`clarifyDecisionCommand.ts:25`）；封存存储只取既有的 `ports/clarifySeal` 类型、字段类型 `Parameters<typeof assertClarifyFollowupIdle>[0]`（`:163`）；`architecture:report --gates`
  60 个门逐字节相同；模块分层、`backend-value-scc` 0；不可达 4；RFC-653 账本不变；RFC-662 预言逐字节相同；depcheck 5,043 个模块 0 违例；池同步；guard-manifest 490 → 491；SHA 锁相符、`sealRound.ts` 不变。
- **空闲检查**：`sealRound.ts` 不变，两条通道都经 `sealRoundQuestions`（快捷通道先取任务锁）；位置在 RFC-683 次序锁（`SEAL_ORDER`）定的地方——`task-terminal` 之后、`sealAnswersServerSide` 之前，次序锁与
  黄金都过；记录器里位置相同（路由封存第 7 / 8 条、快捷通道第 14 / 16 条、直接操作第 4 / 5 与 11 / 13 条，SQLite / PostgreSQL）；3 个忙碌点的文案逐字不变（`clarifyFollowup.ts:208`、
  `clarifyFollowupActivity.ts:18`、`:37`）。
- **变异**（38 个：设计门的 M01～M23 与 V1，加 N01～N15）：所有抓手都在推送 CI 里（类型检查与 SQLite 核心层），没有只在夜间的；只有守卫抓的 M15、M16、N02、N06、N07；只有 `rfc546` 抓的 N01（与补丁前的
  N15）；只有 RFC-683 黄金 S01 抓的 N11、N12；补丁前漏掉的 N13、N14（补丁后分别由两个应用的测试与守卫抓）。设计门的说法都成立：M15、M16 只有守卫抓，M01 `rfc546` 抓不到，M19 只有 RFC-662 抓，
  V1 撞 O3 锁。
- **确定性与夹具**：两个应用的测试按构造就是确定的（`accepted` 在 `generator.generate()` 同步调用之前就解决；生成器无视中止、每个都在测试结束前解决；释放先于结果拒绝；没有计时器；每个用例新造应用与
  任务）；种子 69701～69706 两个引擎 36 / 36，隔离与 CI 真实单元、夜间形态的共享 PostgreSQL 批里都过（最慢一条 PostgreSQL 0.45 秒、负载 11～29）。共享批里黄金有 68 个用例失败——HEAD 上同样那 68 个
  （同一个种子 697），出自黄金的模块 mock 跑在一个进程里，CI 的规划器本就把黄金隔离。RFC-683 / 686 / 688 / 689 / 693 的黄金在 HEAD 与候选上两个引擎各重录一遍 209 / 0，prettier 之后五份夹具都与入库的
  逐字相同。
- **CI 的池**：守卫在推送 2 / 4 `shared-readonly`（314 个文件）、夜间 9 / 16 `shared-readonly`（51 个）；两个应用的测试在推送 4 / 4 `shared-sqlite-app-8`（35 个）、夜间 13 / 16 `shared-pg-app-3`（14 个）；
  黄金隔离——都与分析器的池相符（以运行器自己的规划、标志与环境跑，推送 2,900 / 0 与 282 / 0，夜间 417 / 0 与 209 / 0）。
- **其他运行**：SQLite 相关 377 个文件 3,641 / 0；两个引擎 198 个文件 3,500 / 0；静态检查（工作区 tsgo、整个后端 eslint、改动的 42 个文件、`lint:repo-ui`、`lint:promises`、全仓 `format:check`、
  depcheck、架构门、池 `--check`）都过。
- **补丁复验**（本会话，`e842c10`）：tsgo、eslint、prettier 无问题；两个引擎上守卫、两个应用的测试、rfc382 与 rfc546 39 / 0；池与 guard-manifest 无漂移。

## 8. CI（2026-12-12）

- **`db1fdafb`**：主 CI run 48951987412（完整档：池文件在 `FULL_TRIGGER_EXACT_PATHS` 里）26 个作业通过、3 个按档跳过；红的是后端 4 / 4 分片（与汇总的 `CI required`）：本会话 RFC-694 守卫
  （`rfc694-task-resume-retry-application-boundary`）的两条读全语料用例超时——片段用例 34.7 秒、预检用例 15.1 秒，超过 Bun 的 15 秒默认（`bb0db168` 的绿 run 上 10.1 秒与 4.7 秒；这个分片
  整体慢 2～3 倍，同分片别的用例同样变慢）。归因：守卫不读追问在途表，也不在本 RFC 改动的导入闭包里；根因是守卫自身的开销（读全语料的几条用例各自把约 3,300 个生产文件解析并打印好几遍）
  而这两条没带 CORPUS_TIMEOUT，负载一高就越线——本会话的缺陷，不是本 RFC 的代码。本 RFC 的 14 条用例（守卫 11 条在 2 / 4、两个应用的测试 3 条在 4 / 4）、迁移八分片、真实 PostgreSQL 都过。
- **修复 `aca5b5b7`**：守卫每个文件只解析打印一次（以文件对象为键的 WeakMap 记忆；负对照改过的文件是新对象，照旧重新打印），读全语料的五条用例都带 CORPUS_TIMEOUT，另加一条自检（解析守卫自身：
  读 `PRODUCTION` 或 `walk(…)` 的用例必须带 CORPUS_TIMEOUT，带伪造负对照）；本机交替各三遍（`--timeout=15000`）守卫合计 16.9 秒 → 5.5 秒、片段用例 7 秒 → 0.03 秒；两个变异（去掉超时、
  记忆改按路径）分别被自检与片段用例的负对照抓到。其余 S15 / S20 守卫里 CI 上 ≥ 1.5 秒又走默认超时的用例只有这两条。`aca5b5b7` 的 CI run 48953856766：后端四个 SQLite 分片与真实 PostgreSQL 都过（修过的守卫最慢一条 5.5 秒、片段用例 43 毫秒），红的只有迁移层四个分片——另一会话 RFC-696 新加的夹具模板代码报 `SQLITE_LOCKED`（同 `8797e337`），它在 `30ab33f5` 自修；后继 `30ab33f5`（祖先含 `db1fdafb` 与 `aca5b5b7`，其上只改了 `releaseUpgrade/build.ts`）的 run 48954106937 后端四分片、迁移八分片与真实 PostgreSQL 全过，只剩前端 1 / 2 分片一条 `workgroup-studio-panel` 用例红（RFC-696 改过并归入 dom-shared 池的文件，`8797e337` 与 `aca5b5b7` 的 run 上都过，归 RFC-696）。
- **后继证据**（2026-12-16 对账补记，review-2026-12-16 §9）：第一个全绿的后继是 `8687ecb0f`（另一会话 RFC-696 的自修，祖先含 `db1fdafb` 与 `aca5b5b7`）——主 CI run 48956060402 第 1 次尝试全绿。
- **另一会话**：RFC-696（`8797e337`，落在本 RFC 之上）的 CI run 48952818757 红在迁移层四个分片——`releaseUpgrade/build.ts:1229` 的 `PRAGMA wal_checkpoint(TRUNCATE)` 报 `SQLITE_LOCKED`，
  出自 RFC-696 新加的夹具模板代码（`db1fdafb` 上迁移八分片都过）；归它自己修，本会话未动。
