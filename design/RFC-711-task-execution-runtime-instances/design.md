# RFC-711 设计：task-execution 的评审改写队列、驱动心跳与脚本依赖构建归实例

落点：task-execution 的 `infrastructure/reviewMutationQueue.ts`、`infrastructure/taskDriverLifecycle.ts`、`infrastructure/local/scriptDepsEnv.ts`（工厂）与它们的消费点（驱动接入、取消、引擎终态、运行时参与者、
子任务生命周期、源终止）；collaboration 的 `infrastructure/reviewMutationLock.ts`（收实例）；bootstrap 的任务执行包、维护 worker 图、`standalone.ts`（脚本构建）、`daemonSession.ts`、`daemonHttpComposition.ts`、
`daemonApplication.ts` 与集成包（交下去）。RFC-294 S20 第七族（S20 收尾）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **评审改写队列——按应用**：`createTaskReviewMutationQueue()`（同文件，闭包状态，函数体逐字；普通对象：`serialize`、`serializeAfterLookup`、`reserve`、`run`、`hasTask`），任务执行包里
   `const reviewMutationQueue = createTaskReviewMutationQueue()` 紧挨 `createExecutionPermitRegistry()`（同为按应用、按任务的写锁），并在包上返回；维护 worker 图自己一份（另一个 realm）。一个绑定名
   `reviewMutationQueue` 交到：驱动生命周期端口的接入、运行时参与者的取消与引擎终态、子任务生命周期的取消依赖（`slots.reserve`）、会话与 HTTP 组合的参与者绑定（`TaskExecutionParticipantBindings` 像
   `executionPermits` 一样带一个按应用的实例；接口与 `composeTaskExecutionParticipantBindings` 两处“只放工厂引用”的注释都改写，`reviewMutationQueue.ts` 首行的“Process-local”也改——设计门 N1）、集成包的源终止；
   collaboration 的 `withTaskReviewMutationLock(queue, taskId, fn)`。`public/participants.ts` 只转出类型；`hasTask` 只给测试观察，守卫禁
   生产代码调用；`withReviewNodeMutationLock` 的解析器分支没有调用方，删除（面向代码最合理）。
   - 理由：提供方切换只有 SQLite → PostgreSQL 一种同 epoch 的搬迁，源与候选写两个库；冻结排不空的工作（RFC-706：MCP 工具、webhook 派生的源终止）在源的库与源的队列上跑完，新的在候选上——design §10.4
     “不同目标即使业务 id 相同也不得串用状态”；共享一张队列只让候选排在源上注定作废的工作后面（同 RFC-699）。否决宿主级；否决账本例外。
2. **驱动心跳——驱动生命周期端口**：计时器表在 `createTaskDriverLifecyclePort` 里（每个应用一个端口，表里按属主令牌一个条目，即按执行代次），交给 `attachTaskDriver`、`startOwnerHeartbeat` 与释放依赖；端口的
   `stop()` 停掉表里所有计时器。**谁停它（设计门 S1）**：应用本身没有停止（`composeDaemonApplication` 不返回停止），真正的停止是任务执行后台的终态 `stop()` / `close()`——会话的关闭参与者
   `task-execution-final-close` 走到它（`daemonSession.ts:179`，顺序见 `daemonLifecycleProgram.ts` 的 `DAEMON_CLOSE_PARTICIPANTS`）。所以造端口的 `composeTaskExecutionProviderRuntime`（`providerRuntime.ts:301`）把它交给
   `composeTaskExecutionProviderBackground`（`:471`），后台在 `await control.stop()` / `await control.close(reason)` 排空驱动**之后**调 `driverLifecycle.stop()`（创建者登记停止动作，design §10.4）；
   `SelectedTaskExecutionProviderRuntime.driverLifecycle` 的类型放宽为 `TaskDriverLifecycle`。生产里恰好这两处调用 `driverLifecycle.stop()`。生产里的 `clearTaskDriverLifecycleForTesting` 删除。
   - **测试夹具（设计门 S2）**：测试应用从不停后台，若测试助手只清登记表、`sharedPoolReset` 也不再复位心跳，应用池里（不隔离、`AW_TEST_SHARED_APP_POOL=1`）测试结束时活着的心跳从 HEAD 的 13 个涨到 1,144 个，
     之后的无关测试里出 103 条“durable task owner heartbeat was fenced”（`Cannot use a closed database`）。所以：provider HTTP 应用的 dispose 调 `driverLifecycle.stop()`；旧助手造的端口记在新的
     `tests/helpers/driverHeartbeatPorts.ts`（只 import 类型），助手的隔离钩子与共享池的复位调 `stopTestDriverHeartbeats()`——复位后活着的心跳为 0，与 HEAD 相同。提供方切换：源暂停时中止它的驱动、释放即停计时器，候选有自己的端口与表；接管由更高的 epoch fence 旧心跳、中止驱动（不变）。
   - 备选（设计门判）：放在 `TaskExecutionModule` 上，或随运行时登记表的条目（“驱动、心跳与本地句柄在一起”的理想形状，改动更大）。否决宿主级（没有跨应用的东西）；否决新的持久认领（属主行就是）。
3. **脚本依赖构建——宿主（部署配置）**：`createScriptDepsBuilds()`（`ensureScriptDepsEnv(builds, input)`，语句经参数名逐字保留）；`standaloneSelections` 里造一次、交给 `composeLocalTaskRunSelection`
   （`createLocalTaskScriptRunFamily(scriptDepsBuilds, appHome)`）；任务镜像的 `script-dependencies` 操作每次调用一份（等同今天新进程里的空表）。不进 `hostState`：只有配置自己的运行选择读它，而
   `DeploymentHostState` 的成员在两个配置里都必填、托管从不在本地构建。按应用会让一个守护进程里两个应用同时构建同一哈希——重复安装，若同一毫秒起步还会撞同一个构建目录（同 pid）——今天在一个进程里不会发生；
   既有的文件级保护（唯一构建目录 + 原子 rename + 校验胜者清单）管跨进程，不需要锁文件或持久认领。
4. **C14 状态归属**：

   | 对象           | 创建者                                               | 共享键                              | 并存实例                                       | 切换                                                       | 停止                                                             |
   | -------------- | ---------------------------------------------------- | ----------------------------------- | ---------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------- |
   | 评审改写队列   | 任务执行包（每个应用）；维护 worker 图（每个 realm） | 任务 id                             | 同应用的每个入口共用；两个应用各一张、互不阻塞 | 候选新造；源上排不空的工作留在源的队列与库上；回滚复用源的 | 随应用释放；最后一个等待者结算时删条目                           |
   | 驱动心跳计时器 | 驱动生命周期端口（每个应用）                         | 属主令牌（任务、属主、代次、epoch） | 每个应用一张表                                 | 源暂停 → 释放即停；候选有自己的表                          | 释放时停；被 fence 即中止驱动；后台终态停止 / 关闭排空驱动后全停 |
   | 脚本依赖构建   | 部署配置（每个进程）；任务镜像的命令                 | 配置的应用 home 下的内容哈希        | 源与候选共用；分别组合的配置各一份             | 切换前后同一个实例（与今天相同）                           | 构建结算即删条目                                                 |

5. **不变量**：一个守护进程内每条语句、错误、应答与时序不变（不加 await）；RFC-685 / 686 / 687 / 692 的黄金逐字不变；不加 facade。

## 1. 盘点（调研于 `ea4e0ec4a` 的代码）

- 队列：`reviewMutationQueue.ts:21`、`:23`、`:26-28`、`:50-65`、`:67-73`、`:82-99`、`:113-127`、`:130-137`，`public/participants.ts:241-243`；调用方见 proposal §1（驱动接入 `taskDriverLifecycle.ts:66`、引擎终态
  `taskEngineApplication.ts:104-105`、取消 `taskCancelStore.ts:213` → `application/taskCancel.ts:40`、源终止 `sourceTerminationParticipant.ts:68`、collaboration `reviewMutationLock.ts:5`、`:13-20`、`:26-60`）。
- 心跳：`taskDriverLifecycle.ts:27`、`:102`、`:123-154`、`:166-170`、`:177-180`；令牌 `domain/ownership.ts:422-425`；心跳语句 `taskOwnershipPersistence.ts:414-447`；释放 `taskDriverRelease.ts:62`、`:91`；
  切换 `providerBackground.ts:294-306`、`taskExecutionModule.ts:98-103`。
- 脚本构建：`scriptDepsEnv.ts:72`、`:97-104`、`:113-129`、`:132`、`:191`、`:207-214`、`:219-224`；调用 `taskScriptRunFamily.ts:92` ← `runOneScriptAttempt.ts:51-52`（`:74-84` 的 `script-deps-install-failed`）；
  任务镜像 `crewstation/taskImageExecution.ts:61-71`；`collectScriptDepsEnvs`（`:237`）无调用方。

## 2. 测试策略

- **新守卫** `tests/rfc711-task-execution-runtime-instance-boundary.test.ts`（只读源码、不 import 生产代码）：三个文件无模块状态；`createTaskReviewMutationQueue(` 在 `src` 里恰好两处（任务执行包、维护 worker 图），
  `createScriptDepsBuilds(` 恰好两处（`standaloneSelections`、任务镜像操作）且配置里同一个 const 交给运行选择，生产里恰好一处 `composeLocalTaskRunSelection(`（配置的，设计门 N3）；心跳表只在 `createTaskDriverLifecyclePort`
  里，`driverLifecycle.stop()` 在生产里只由后台的终态停止与关闭调用、且在排空之后（设计门 S1、N3）；一行普通转出；旧名字禁用；每个消费点的锚点；字段必填、无 `?.` / `??`；不冻结；生产里 `.hasTask` 的接收者都以
  `runtimeRegistry` 结尾；用伪造语料的负对照（guard-manifest 的 `negativeFixture` 为真，N3）。单例普查看不见非 bootstrap 模块里顶层的 `const q = createTaskReviewMutationQueue()`（状态在闭包里改，设计门 N5），所以
  构造点的计数是承重的。
- **两个应用的测试** `tests/rfc711-task-execution-runtime-two-applications.test.ts`（应用池，两个库）：按住 A 的队列挡住 A 的取消、接入、评审决定与评论（评论经 HTTP 组合的参与者绑定——只有决定、取消与接入时，
  HTTP 绑定拿到新队列〔M03〕只有守卫抓得到，设计门 N2），不挡 B 同一任务 id 上的；心跳互不相干、fence 以 `task-execution-stale-owner` 中止驱动；B 停止后台时它的心跳全停、A 活着的照旧；一个配置的运行选择交给
  两个应用（同一 home、桩解释器）时同一哈希只装一次；分别组合的配置用**两个 home** 各装各的（构建目录名是 `${rootDir}.build-${pid}-${Date.now()}`，`scriptDepsEnv.ts:132`，同一进程两张表同一毫秒构建同一哈希会撞目录——
  正是 §0 第 3 条说的危险，只有测试造得出来，设计门 N4）；合并与发布竞争的单元用例（今天没有覆盖）。
- **随改的测试**（调研实测 46 个文件，设计门后约 70 个；新增 `tests/helpers/reviewMutationQueue.ts` 供旧的直接夹具共用、`tests/helpers/driverHeartbeatPorts.ts` 记旧助手造的端口）：观察队列的测试改用实例的 `run` / `hasTask`；
  四个黄金助手改为 mock 实例（夹具 JSON 不变）；rfc476、rfc526、rfc687、rfc692、rfc370-port-artifact-bindings、rfc359-w8 的锁；若干测试与包助手加 `reviewMutationQueue` 字段；`sharedPoolReset` 的心跳复位改为
  `stopTestDriverHeartbeats()`（S2）；`rfc370-task-background-configuration` 交一个空操作的 `driverLifecycle`；`review-decision-full-asserts` 去掉死掉的解析器检查；rfc546 的负对照改用夹具里的族与后继（`fixture-family`、
  `RFC-294 S20`；RFC-709 / 710 之后只剩本族）。
- **计数预期**（叠在 RFC-709 / 710 之后，设计门实测）：普查 210 → 203；`pending` 7 → 0、族 1 → 0；`rfc546` `MAX_PENDING` 0、`FAMILIES` 空、`OPEN_SUCCESSORS` 空；rfc629 清单 19 → 18；分析器 池安全 6 → 4、
  手工 13 → 12、可复位 / 安全 14 → 13、可变文件 19 → 18；rfc700 计数 13 / 19 → 12 / 18；guard-manifest 496 → 497；池 只读 829 → 830、语料簇 180 → 181、应用 +1（守卫进只读池与语料簇、两个应用的测试进应用池）；
  `architecture-report --gates` 只有一行位移（`taskEngineApplication.ts:76:branch` → `:75`），环境接线清单 210 → 203。
- **集中验证**：按 RFC-294 plan §0 第 7 条在共享 main 上进行、不建临时副本，确切提交以托管 CI 为准；黄金两个引擎重放。

## 3. 偏离与余项

- 无偏离。说明：`TaskExecutionParticipantBindings` 带按应用的实例（像 `executionPermits`），改写其“只放工厂引用”的注释。
- 余项：脚本构建按 `rootDir` 合并（可选）；`collectScriptDepsEnvs` 无调用方（可删，另行）。S20 收尾后，RFC-294 的下一步按 plan §5 排期。

## 4. RFC-294 演进

S20 第七族、收尾：task-execution 的模块级服务状态清零；账本 `pending` 为空，S20 退出门成立。

## 5. 设计门（2026-12-16；派生只读 subagent，只审功能；叠在 RFC-709、RFC-710 设计门的候选上整批模拟）

- **结论**：通过，2 条应改与 5 条细项（都已并入上文）：S1 “应用的停止”没有这个钩子——停在任务执行后台的终态停止 / 关闭、排空之后（§0 第 2 条），守卫钉住登记、顺序与恰好两处生产调用（不钉住时 M17“排空前就停心跳”
  只有守卫抓）；S2 测试夹具搬迁后泄漏心跳（§0 第 2 条的数字）。细项：N1 两处注释；N2 两个应用的测试加评论入口；N3 守卫加三处钉子与伪造语料的负对照；N4 分别组合的配置要两个 home；N5 普查看不见闭包里改的模块级队列。
- **对拍**（同一个探针跑 HEAD 与候选）：一个应用、SQLite **0 差异**——A1 同一 tick 里的决定、评论与取消（三种顺序）、A2 按住队列后取消 / 决定 / 评论 / 接入按先进先出完成、A3 心跳（起、unref、tick 修订 +1、被 fence
  的 tick 以 `task-execution-stale-owner` 中止、释放时停、后台停止）、A4 脚本依赖（未命中装一次、命中不装、并发两次合并成一次、无依赖为 `null`、安装被拒经 `runOneScriptAttempt` 成 `script-deps-install-failed`）；
  PostgreSQL 上 A2、A3、A4 相同，A1 在 HEAD 上就不确定（6 次里取消先 5 次、决定先 1 次，候选分布相近，取决于 HTTP 层的 I/O 顺序，与本改动无关；取消 CAS 的重试与饿死由 RFC-692 黄金的 C08、C09 覆盖，两个引擎都相同）。
  两个应用、两个引擎，恰好是预期的差异：B 在 A 的队列被按住时的决定〔HEAD 挡住，候选不挡〕；B 泄漏的心跳在 B 停止时〔HEAD 从不停，候选停〕；两个 home 的两个配置同时构建同一哈希〔HEAD 装一次、一个 home 拿到另一个
  home 的环境——潜在的跨 home 合并；候选各装各的〕。四个黄金（RFC-685 / 686 / 687 / 692）两个引擎过、夹具文件不变。
- **归属**（事实复核）：提供方切换只有 SQLite → PostgreSQL（`daemonStart.ts:378`、`migrationSupport.ts:20-28`），候选开目标库——共享队列只让候选等源上写源库的工作；冻结后排不空的工作在源应用的绑定上、即源的队列；
  心跳的键不会撞（属主 id 每次认领一个新 ULID，`taskExecutionModule.ts:73`、`:155`，且在键里，`ownership.ts:422-425`；源暂停中止并排空它的驱动，`application/providerBackground.ts:294-306`；释放先停计时器再结算，
  `taskDriverRelease.ts:62-66`）；源与候选共用脚本构建目录（两个会话的 `appHome` 都是 `Paths.root`、同一个运行选择，`daemonStart.ts:341-342`、`:399`）；文件级的发布保护已在（`scriptDepsEnv.ts:132`、`:206-215`）——
  它管别的进程，一个进程内防重复安装与构建目录相撞的是宿主级的表。**没有对象需要换归属。**
- **门**（提交后的副本上实测，HEAD → 候选）：见 §2 的计数，全部与预测相符；模块分层、rfc376 结构守卫（`backend-value-scc` 为空）、RFC-653 / 662 / 624、depcheck（5,121 个模块 0 违例）、`lint:promises`、tsgo 都过；
  改动的 81 个文件 eslint 0 错 0 警告、prettier 干净；30 个治理门测试文件在 HEAD 与候选上都过。
- **测试**：SQLite 490 个文件 4,362 / 0（S2 修补之前）；之后 77 个文件 747 过 / 1 败（RFC-321 账本的可达性检查：记录的 SHA 不在副本历史里，HEAD 上同样失败）、改过的驱动助手的 45 个使用方 412 / 0、30 个治理门
  646 / 0；PostgreSQL（两个引擎）24 个文件 622 / 0、两个应用的测试等最终版 75 / 0；泄漏测量四次不隔离的应用池运行各 1,243 个测试全过。没有用重跑掩盖失败。
- **变异**（25 个，M01～M23 加两个探查）：全在推送上被抓（新守卫抓每一个，只有守卫抓的：M04 worker 图的队列提到模块级、M10 生产调 `hasTask`、M11 / M12 兜底、M13 冻结、M17 排空前停心跳、M19 引擎终态拿新队列、M20 展开拷贝〔等价变异〕、
  M21 公开面再转出工厂）；M15 在途的范围查找不登记由两个应用的单元用例与 review-cancel-concurrency 抓；M22 取消槽用模块级队列由守卫、两个应用、rfc359-w11、review-cancel-concurrency 抓（普查抓不到，N5）。
- **补丁**：`rfc711-gate-sim.patch`（84 个文件 +2,873 / −558，对 `3dd64d9c`〔origin/main 的后端加 RFC-709、RFC-710 设计门的候选〕）；实施时叠在 RFC-709 / 710 实际入库的版本上重做冲突处。
