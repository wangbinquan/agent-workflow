# RFC-699 intent 的轮次状态与应用锁归应用实例（RFC-294 S20 第三族：intent）

- **状态**：In Progress（2026-12-15：设计门通过〔整批模拟；一个应用内两个引擎 0 差异、两个应用之间只有预期的差异、“无”的归类成立；2 条应改与 7 条细项已并入，design §5〕；待在共享 main 上实施与集中验证）。Draft 时的记载：2026-12-12：调研完成〔只读 subagent，HEAD `aca5b5b7d`〕，待设计门。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为
  已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能）。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S20（模块级服务状态归实例）。第一族 RFC-697（collaboration，按应用）、第二族 RFC-698
  （identity-access，按守护进程）；本 RFC 是第三族（intent）。

## 1. 背景（调研于 HEAD `aca5b5b7d`，关键事实本会话复核过源码）

- **三个模块级对象**（账本 `architecture/module-singleton-exceptions.json` 族 `intent-turns` 的 8 条 `pending`）：
  - 轮次并发信号量 `intentSem`（`modules/intent/application/turnEngine.ts:127`，`new Semaphore(2)`，容量是字面量、不可配置）：只有 `runIntentTurn` 在运行时调用前后取放一个名额；
  - 中止表 `liveTurnAborts`（`:128`，会话 id → `AbortController`）：起轮之后登记，`cancelIntentTurn`（`:185-196`）经 `abortIntentTurn`（`:174-179`）中止，找不到时退回取消预约；结算、`finally`
    与起轮失败三处删除；
  - 应用锁 `applyLock`（`infrastructure/intentApplyEngine.ts:106`，按会话 id 的键锁）：同一会话的两次应用排队（不拒绝，持久认领决定结果）；一个进程里的所有引擎共用；另有两个只给 rfc343 用的
    测试钩子。
- **消费方**：HTTP（`intentSessionRoutes.ts` 十处起轮、两处取消、一处应用）与排队续跑的后台作业（经派发器起轮）；MCP、WebSocket 没有这条面；都不在高频路径上。
- **一个进程里的两个应用**：测试（应用池同一批的所有文件共用一个信号量；rfc384 的两份组合三者都共用）与 RFC-349 的提供方切换。切换时轮次是即发即忘、不被排空：源上在途的轮次在割接后继续
  跑、仍占着名额与中止表的条目，但它写的是源库、结果到不了候选——候选启动时的 intent 恢复作业（`intentRecovery`，`bootDelayMs: 0`）把复制过去的在途行结算为 `intent-run-daemon-restart`；
  应用在 HTTP 请求里跑完，冻结会等它。

## 2. 目标

- **轮次状态归实例**：同一文件里的工厂 `createIntentTurnActivity()` 把信号量（容量 2）与中止表收进闭包；每个应用在 `composeDaemonIntentModules` 里造一次，以一个绑定名必填地交到派发与路由
  （两处取消、起轮、派发器的运行与结算、`runIntentTurn`）；`abortIntentTurn` 删除，`cancelIntentTurn` 与 `settleReservedIntentTurnStartFailure` 收实例。
- **应用锁归引擎**：`createAtomicApplyLock()` 挪进 `createIntentApplyEngine` 的函数体（引擎本就每个应用一个）；两个测试钩子删除，rfc343 直接驱动 `createAtomicApplyLock()`。
- **账本收口**：8 条 `pending` 删除；`rfc546` 的上限与族、批纯度分析器的三张手工清单、rfc629 的可变单例清单随之收紧。
- **不变**：一个应用内的每条语句、错误、应答与时序；名额 2；中止与应用排队的语义。

## 3. 非目标

- 其余 S20 族；提供方会话退役时中止它在途的轮次（行为变化，记为余项）；名额可配置；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。一个应用内语义不变；两个应用之间（测试，与 RFC-349 切换窗口里的源和候选）三者不再耦合，逐项：

- 名额按应用计：候选的新轮次不再被源上注定作废的孤儿轮次挡住（每个最长 `intentBuilderTurnTimeoutMs`，默认 600 秒）——放宽，不是收缩。
- 经候选取消不再中止源上的孤儿运行：孤儿的产出两种情况下都被丢弃（它写的是退役的源库；候选恢复时以 0 毫秒计时器排起的恢复作业把复制过去的在途行结算为 `intent-run-daemon-restart`——准入开放前没人等它，有一个短窗口里这些行显示为在跑），没有任何用户可见的结果依赖它；取消改为结算候选自己那一行（用户看到的那个轮次）——窗口里这比 HEAD 更好：可见的行立刻结算为 `intent-run-aborted`，而 HEAD 上它一直显示在跑、直到恢复作业来标。差别只是孤儿不会被提前停下，属于后台的开销，记为余项（“提供方会话退役时中止在途轮次”）。与 RFC-697 同一归类：跨应用的耦合是 S20 要消除的缺陷，不是既有能力；
  与 RFC-698 不同——那里浏览器的登录确实跨切换完成，按应用造会让它作废，所以那一族归守护进程。
- 应用锁：应用不跨应用（在请求里跑完、冻结会等它），无可观察的变化。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 无模块状态**：两个文件不再有模块级状态与旧的导出；生产里轮次工厂只在 `composeDaemonIntentModules` 造一次，同一个实例到达派发与路由的每个消费点；应用锁只在引擎的函数体里造。
- **AC-2 两个应用不串**（两个引擎）：名额按应用计、中止按应用隔离、应用锁按引擎；一个应用内名额 2 生效（今天没有测试覆盖，本 RFC 补上）。
- **AC-3 行为**：既有 intent 套件两个引擎全过；一个应用内对 HEAD 0 差异。
- **AC-4 账本与门**：`pending` 少 8、族与上限收紧；单例普查、`architecture:report --gates` 通过；新守卫登记 guard-manifest。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿（他人引入的红按归因单列）。
