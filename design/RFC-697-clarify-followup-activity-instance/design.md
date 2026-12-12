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
3. **注入**：必填依赖，绑定名 `clarifyFollowups`（守卫据此禁旧标识符）。collaboration 内：`composeCollaborationRouteOperations` 收实例、交给 `createClarifyFollowupOperations` 与
   `createCollaborationRouteOperations`（后者放进封存的字面量）；`createClarifySealStore({ db, taskExecutionParticipants, followupActivity })`；`createClarifyAutoDispatchDependencies`、
   `createClarifyContinuationConvergence`、`createClarifyDecisionCommand` 与旧的测试桥 `createClarifyDecisionCommandContext` 的输入类型各加一项（设计门定是否保留旧桥）。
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

- **新守卫** `tests/rfc697-clarify-followup-activity-instance-boundary.test.ts`：在途表文件无模块级状态（普查同判据）、`src` 里无旧标识符 `clarifyFollowupActivity`、生产里工厂只造一次；
  RFC-669 式锚点证明同一个绑定到达快捷决定命令、续跑支持、HTTP 路由操作，再到追问操作与封存字面量；负对照（第二次构造、某个消费方拿到新造的实例、模块级的持有者）。
- **两个应用不串**（两个引擎）：单元——两个实例，A 上 `begin` 只让 A 忙，释放与过期释放各自独立；组合——两套路由操作与快捷决定命令各用自己的实例、同一个库：A 上挂一个受控的生成，A 的封存
  与 A 的快捷决定都 409，B 对同一轮次的封存不受挡、A 迟到的追加随后 `clarify-followup-closed`；再反过来（顺带补上快捷通道在追问在途时的覆盖）。可选：应用级断言包上的实例就是交给快捷决定命令的
  那一个（`rfc382:48` 旁）。
- **随改的测试**：rfc490、rfc372-light-clarify（同一个测试里追问与封存共用一个实例；`tests/helpers/clarifyUseCases.ts:113` 加可选的实例、缺省新造）、rfc372-review-followups（O1、O3 改用实例，
  源码文本锁随改）、rfc372-async-followup、RFC-683 与 RFC-693 的黄金助手（夹具逐字不变；S01 的生成与路由封存共用一个实例；订正“模块级”注释）、路由操作 / 组合 / 决定命令 / 续跑支持的直接调用方
  （各加一个输入）、`productionPerformanceApplication.ts`（与它的决定命令共用一个实例）。
- **账本与锁**：`module-singleton-exceptions.json` 两条 `pending` 删除；`rfc546` 的 `MAX_PENDING` 32 → 30、`FAMILIES` 去掉 `collaboration-followup`（`OPEN_SUCCESSORS` 留到 S20 收口）；
  `backendBatchPurityAnalyzer.ts` 的 `MUTABLE_SINGLETON_HAND_FILES`（`:181`）与 `SQLITE_APP_RESETTABLE_OR_SAFE_SINGLETONS`（`:1915`）去掉这个文件；`rfc629-ci-optimization-invariants` 的清单
  （`:1125-1151`）随之少一项（与另一会话 RFC-696 的同一处改动逐文件避让，后落地的一方重数）；`rfc395-serialized-insert-source-locks.json` 里 `sealStore.ts` 的 sha256 与说明；rfc683 / rfc689 守卫里
  决定命令与路由封存的字面量锚点；guard-manifest 一行；池文件重生成（调研用分析器模拟：去掉这个文件后八个池都不变，只有新守卫要落池）。

## 3. 偏离与余项

- 无偏离。
- 余项：其余 S20 族（建议次序：identity-access → workspace-insight → intent → resource-catalog → platform/workspace → task-execution，后两族排在 RFC-694 / 695 之后）；提供方切换窗口里源上在途的
  生成不再挡住候选应用的封存——这正是本批要的（源上的追加本来也写不到目标库），设计门明确确认。

## 4. RFC-294 演进

S20 第一族：collaboration 的模块级服务状态清零；`pending` 32 → 30。

## 5. 设计门（待做）
