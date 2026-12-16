# RFC-711 设计：task-execution 的评审改写队列、驱动心跳与脚本依赖构建归实例

落点：task-execution 的 `infrastructure/reviewMutationQueue.ts`、`infrastructure/taskDriverLifecycle.ts`、`infrastructure/local/scriptDepsEnv.ts`（工厂）与它们的消费点（驱动接入、取消、引擎终态、运行时参与者、
子任务生命周期、源终止）；collaboration 的 `infrastructure/reviewMutationLock.ts`（收实例）；bootstrap 的任务执行包、维护 worker 图、`standalone.ts`（脚本构建）、`daemonSession.ts`、`daemonHttpComposition.ts`、
`daemonApplication.ts` 与集成包（交下去）。RFC-294 S20 第七族（S20 收尾）。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿）

1. **评审改写队列——按应用**：`createTaskReviewMutationQueue()`（同文件，闭包状态，函数体逐字；普通对象：`serialize`、`serializeAfterLookup`、`reserve`、`run`、`hasTask`），任务执行包里
   `const reviewMutationQueue = createTaskReviewMutationQueue()` 紧挨 `createExecutionPermitRegistry()`（同为按应用、按任务的写锁），并在包上返回；维护 worker 图自己一份（另一个 realm）。一个绑定名
   `reviewMutationQueue` 交到：驱动生命周期端口的接入、运行时参与者的取消与引擎终态、子任务生命周期的取消依赖（`slots.reserve`）、会话与 HTTP 组合的参与者绑定（`TaskExecutionParticipantBindings` 像
   `executionPermits` 一样带一个按应用的实例，注释随之改写）、集成包的源终止；collaboration 的 `withTaskReviewMutationLock(queue, taskId, fn)`。`public/participants.ts` 只转出类型；`hasTask` 只给测试观察，守卫禁
   生产代码调用；`withReviewNodeMutationLock` 的解析器分支没有调用方，删除（面向代码最合理）。
   - 理由：提供方切换只有 SQLite → PostgreSQL 一种同 epoch 的搬迁，源与候选写两个库；冻结排不空的工作（RFC-706：MCP 工具、webhook 派生的源终止）在源的库与源的队列上跑完，新的在候选上——design §10.4
     “不同目标即使业务 id 相同也不得串用状态”；共享一张队列只让候选排在源上注定作废的工作后面（同 RFC-699）。否决宿主级；否决账本例外。
2. **驱动心跳——驱动生命周期端口**：计时器表在 `createTaskDriverLifecyclePort` 里（每个应用一个端口，表里按属主令牌一个条目，即按执行代次），交给 `attachTaskDriver`、`startOwnerHeartbeat` 与释放依赖；端口的
   `stop()` 停掉表里所有计时器，登记在应用的停止上（创建者登记停止动作，design §10.4；也补上测试里只清登记表、不释放驱动时泄漏的计时器——今天由共享池的复位钩子兜，搬迁后由应用的停止兜）。生产里的
   `clearTaskDriverLifecycleForTesting` 删除，测试助手只清登记表。提供方切换：源暂停时中止它的驱动、释放即停计时器，候选有自己的端口与表；接管由更高的 epoch fence 旧心跳、中止驱动（不变）。
   - 备选（设计门判）：放在 `TaskExecutionModule` 上，或随运行时登记表的条目（“驱动、心跳与本地句柄在一起”的理想形状，改动更大）。否决宿主级（没有跨应用的东西）；否决新的持久认领（属主行就是）。
3. **脚本依赖构建——宿主（部署配置）**：`createScriptDepsBuilds()`（`ensureScriptDepsEnv(builds, input)`，语句经参数名逐字保留）；`standaloneSelections` 里造一次、交给 `composeLocalTaskRunSelection`
   （`createLocalTaskScriptRunFamily(scriptDepsBuilds, appHome)`）；任务镜像的 `script-dependencies` 操作每次调用一份（等同今天新进程里的空表）。不进 `hostState`：只有配置自己的运行选择读它，而
   `DeploymentHostState` 的成员在两个配置里都必填、托管从不在本地构建。按应用会让一个守护进程里两个应用同时构建同一哈希——重复安装，若同一毫秒起步还会撞同一个构建目录（同 pid）——今天在一个进程里不会发生；
   既有的文件级保护（唯一构建目录 + 原子 rename + 校验胜者清单）管跨进程，不需要锁文件或持久认领。
4. **C14 状态归属**：

   | 对象           | 创建者                                               | 共享键                              | 并存实例                                       | 切换                                                       | 停止                                          |
   | -------------- | ---------------------------------------------------- | ----------------------------------- | ---------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------- |
   | 评审改写队列   | 任务执行包（每个应用）；维护 worker 图（每个 realm） | 任务 id                             | 同应用的每个入口共用；两个应用各一张、互不阻塞 | 候选新造；源上排不空的工作留在源的队列与库上；回滚复用源的 | 随应用释放；最后一个等待者结算时删条目        |
   | 驱动心跳计时器 | 驱动生命周期端口（每个应用）                         | 属主令牌（任务、属主、代次、epoch） | 每个应用一张表                                 | 源暂停 → 释放即停；候选有自己的表                          | 释放时停；被 fence 即中止驱动；应用停止时全停 |
   | 脚本依赖构建   | 部署配置（每个进程）；任务镜像的命令                 | 配置的应用 home 下的内容哈希        | 源与候选共用；分别组合的配置各一份             | 切换前后同一个实例（与今天相同）                           | 构建结算即删条目                              |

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
  `createScriptDepsBuilds(` 恰好两处（`standaloneSelections`、任务镜像操作）且配置里同一个 const 交给运行选择，心跳表只在 `createTaskDriverLifecyclePort` 里、其 `stop()` 登记在应用的停止上；一行普通转出；旧名字禁用；
  每个消费点的锚点；字段必填、无 `?.` / `??`；不冻结；`hasTask` 无生产调用方；负对照。
- **两个应用的测试** `tests/rfc711-task-execution-runtime-two-applications.test.ts`（应用池，两个库）：按住 A 的队列挡住 A 的取消、接入与评审决定，不挡 B 同一任务 id 上的；心跳互不相干、fence 以
  `task-execution-stale-owner` 中止驱动；应用停止时它的心跳全停；一个配置的运行选择交给两个应用（同一 home、桩解释器）时同一哈希只装一次，分别组合的配置各装各的；合并与发布竞争的单元用例（今天没有覆盖）。
- **随改的测试**（调研实测 46 个文件，新增 `tests/helpers/reviewMutationQueue.ts` 供旧的直接夹具共用）：观察队列的测试改用实例的 `run` / `hasTask`；四个黄金助手改为 mock 实例（夹具 JSON 不变）；rfc476、rfc526、
  rfc687、rfc692、rfc370-port-artifact-bindings、rfc359-w8 的锁；若干测试与包助手加 `reviewMutationQueue` 字段；`sharedPoolReset` 去掉心跳复位；rfc546 的负对照改用夹具里的族与后继（RFC-709 / 710 之后只剩本族）。
- **计数预期**（叠在 RFC-709 / 710 之后）：普查 210 → 203；`pending` 7 → 0、族 1 → 0；`rfc546` `MAX_PENDING` 0、`FAMILIES` 空、`OPEN_SUCCESSORS` 去掉 S20；rfc629 清单 19 → 18；分析器 池安全 6 → 4、
  手工 13 → 12、可复位 / 安全 14 → 13；rfc700 计数 13 / 19 → 12 / 18；守卫进只读池与语料簇、两个应用的测试进应用池。
- **集中验证**：按 RFC-294 plan §0 第 7 条在共享 main 上进行、不建临时副本，确切提交以托管 CI 为准；黄金两个引擎重放。

## 3. 偏离与余项

- 无偏离。说明：`TaskExecutionParticipantBindings` 带按应用的实例（像 `executionPermits`），改写其“只放工厂引用”的注释。
- 余项：脚本构建按 `rootDir` 合并（可选）；`collectScriptDepsEnvs` 无调用方（可删，另行）。S20 收尾后，RFC-294 的下一步按 plan §5 排期。

## 4. RFC-294 演进

S20 第七族、收尾：task-execution 的模块级服务状态清零；账本 `pending` 为空，S20 退出门成立。

## 5. 设计门（待做）
