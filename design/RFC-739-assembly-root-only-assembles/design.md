# RFC-739 设计：装配根只装配

基线：main 的 `6e711b7f9`。“发现 n”指 [2026-12-24 对账](../RFC-294-backend-layered-target-architecture/review-2026-12-24.md)的新发现 n，“门 n”指设计门（§13）的第 n 条，“复 n”指复看的第 n 条应改。路径省去 `packages/backend/src/`。

## 0. 裁定（按用户 2026-12-04 授权，可推翻）

| 编号 | 裁定                                                                                                                                                                                                                            | 理由                                                                                                                                                                                             |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1   | 改代码，不改总纲的判据。RFC-737 的 D4（“`bootstrap/` 其余文件是程序本身，不算”）作废：那里只有 11 个文件真是程序，其余都是装配                                                                                                  | 总纲 design §3 的 bootstrap 一行本来就禁止业务判断、查库与状态迁移；§10.1 说入口根“不写业务判断、不查 DB”。D4 是没有看见，不是有意留下                                                           |
| D2   | 分界：**谁先启动、谁先停、停多久、换库时怎样交接、失败怎样退回**是程序，留在 `bootstrap/`，逐个登记；**给不给做、算不算、选哪一个、没有时怎样、做完记什么日志**归知道答案的模块                                                 | 前者说的是进程，离开进程就没有意义；后者换一个入口照样成立，应当在有单元测试的层里                                                                                                               |
| D3   | “做完记什么日志”归做事的函数：它收一个 `log`，做了事才记。装配根交的是同一个记录器，日志的文字、字段与组件名不变                                                                                                                | 今天二十几处“有结果才记一行”写在装配根里，每一处都要认得结果的形状。文字由同一个模块写，形状就不必外露                                                                                           |
| D4   | 设计稿、观察项与案例的仓库归 development-automation（对账建议 digital-employee）                                                                                                                                                | 设计稿的查询与文档命令就在它的 `application/graph-development/`；案例授权是 digital-employee 的公开合同，由装配交入，与设计稿自己的路由用的是同一份                                              |
| D5   | 换数据库格式的程序整套归 system-operations。`bootstrap/` 留两个文件：`conversionRules.ts` 收集这一版的转换材料；`epochSwitchProgram.ts` 把材料交给模块的装配，换回装配好的命令                                                  | 步骤机、日志、规划、回滚早已在那里，外面这一圈留在装配根，只因为材料要跨模块收集。命令也要由 `bootstrap/` 装配好再交给入口：`main.ts` 不许碰模块的 `composition`（总纲 §2，`rfc427-entry-root`） |
| D6   | 单机与托管共用的取数、目标目录、归档、转换步骤与容量合成一份；两边的差别逐格列在 §4.3，一格都不顺手抹平，候选版本的名字尤其不合并                                                                                               | 今天两份抄写，差别混在里面，看不出哪些是有意的。候选版本的名字进审批摘要、作业的绑定与回执：合成一个，做到一半的托管作业换了新镜像就认不出自己                                                   |
| D7   | 案例授权、外接部署的核对、任务成员的 403、本机错误的文字、“往 stderr 写一行，父进程走了就算了”，凡是同一句话写了几遍的，留一份                                                                                                  | 搬家时顺手并掉，否则搬完是第六份                                                                                                                                                                 |
| D8   | 演示内容由 system-operations 决定“每个安装给一次”，内容由各自的模块给。RFC-544 D1 把它裁给 `bootstrap/`，本 RFC 改正                                                                                                            | “给一次、失败不影响启动、记下给过了”是安装的规则；代理与工作流的样例归 resource-catalog，模板归 development-automation                                                                           |
| D9   | 程序文件也不许有：SQL、编解码、领域错误、权限点；按设置与环境变量分支只许登记的那几个；交给模块的函数里不许有判断。启动过程（`runDaemonStartupWithLease` 收的那一个函数）就是启动程序本身，点名豁免，它里面再交出去的函数照样判 | 程序文件不受装配规则管，若不另立一条，今天搬走的东西明天可以换个文件回来                                                                                                                         |
| D10  | 端口从可选改成必填，测试自己带替身（总纲写明的 `testSeams` 除外，§2.5）；只有测试才走的 `unstarted` 阶段里的启动块移进测试助手，生产的工厂图不留测试的步骤                                                                      | 与 RFC-737 D6 同一条：漏接要在编译时发现                                                                                                                                                         |
| D11  | 实测低于上限不让 CI 变红（RFC-484 的裁定不变），改为在 CI 的运行页上给一条提示，并写进收口对账的固定步骤                                                                                                                        | 多个会话并行收紧同一项时，变红会让后到的一方无故失败；看不见才是问题                                                                                                                             |
| D12  | `runNode`、205 个没有人传的选项等不在这里做，但每一样都要有归处                                                                                                                                                                 | 总纲标 Done 之后不会再有人回来翻后继的 design                                                                                                                                                    |
| D13  | 读部署方式归 system-operations 的 `infrastructure/`，`selectDeployment` 仍是唯一的调用者；自动升级的一轮只收一个算好的 `standalone`                                                                                             | 部署分支的守卫（总纲 §14 第 8 行，上限 0）不许 platform 与各模块的 domain、application、inbound、public 出现部署方式的判断，读环境变量本来就是 infrastructure 的事                               |
| D14  | 启动前查主机，是画像里的一张表：画像写明查什么，程序依次跑，第一句拒绝就停                                                                                                                                                      | 查什么随部署不同，归知道答案的模块；依次跑、拒绝就退出是启动的次序                                                                                                                               |

## 1. 怎么量的

- **装配规则**：把 `tests/architecture/assemblyRules.ts` 的 `assemblyFindings` 套到 `bootstrap/` 除 `daemonModules/` 之外的 71 个文件，共 814 处。

  | 哪些文件                                                                  | 文件 | 处数 | 主要是什么                                                     |
  | ------------------------------------------------------------------------- | ---- | ---- | -------------------------------------------------------------- |
  | 生命周期程序                                                              | 11   | 270  | 判断、抛错、多步、`try`、循环                                  |
  | 换数据库格式的程序                                                        | 7    | 307  | 判断 171、抛错 47、`try` 32、多步 24、编解码 12、文件与进程 10 |
  | 其余（应当是装配）                                                        | 22   | 233  | 判断 125、抛错 40、多步 23、编解码 15、`try` 14、循环 7        |
  | `managedProcessOutputProbe.ts`（只有端到端的构建才用的核对，归 platform） | 1    | 4    |                                                                |
  | 本来就是 0                                                                | 30   | 0    |                                                                |

  其余 22 个里最多的是 `daemonSession.ts` 53、`daemonApplication.ts` 38、`workspaceTaskImage.ts` 21、`commandBootstraps.ts` 18、`deployment.ts` 17、`migrate.ts` 15、`developmentPurposeRoot.ts` 12。

- **SQL**：十条，全部在换库的三个文件里。
- **缺省**（`rfc521` 的认法）：22 个装配文件里另有 50 处，要么随文件改掉，要么进登记。
- **常驻循环**（`rfc737-recurring-loops` 的认法）：`bootstrap/` 里 3 处，两处随换库程序搬走，一处是句柄的轮询循环本身。
- **执行链**：`modules/task-execution/engine/` 66 个文件，跨环的取用今天只有三种：node → kernel 9、wrapper → kernel 1、task → scope 1。

设计门用守卫自己的函数把这些数重量了一遍，都对得上。

## 2. 业务判断归位

下表逐行：今天在哪里、是什么、归到哪里、装配根还剩什么。每一行都在接收它的那一层有单元测试（§12.1）。

### 2.1 评审检查与评审运行

| 今天（`bootstrap/daemonApplication.ts`）   | 是什么                                                                           | 之后                                                                                                                                                                                                       | 装配根剩下           |
| ------------------------------------------ | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `:696-700` `caseRepository`                | 案例 → 设计稿 → 文档里的仓库                                                     | development-automation `application/graph-development/reviewHandoffs.ts`：`createDesignReviewHandoffs({ queries, commands, caseAccess })`，交出 `caseRepository`、`designTargets`、`watchDestination` 三个 | 传这个对象的三个成员 |
| `:726-739` `designTargets`                 | 两个权限点；逐个案例问看不看得见                                                 | 同上                                                                                                                                                                                                       | 同上                 |
| `:740-762` `watchDestination`              | 权限点；案例授权；按编号与标记找观察项；核对仓库；拼成目的地                     | 同上                                                                                                                                                                                                       | 同上                 |
| `:706-713` `delegated`                     | 给委托来的身份补上资源，没有身份时答 `null`                                      | task-execution `application/reviewRunLaunch.ts`：依赖里多两项：`delegatedRequests`（按请求查委托来的身份）与 `resources`，补上由它做                                                                       | 交身份查询与资源     |
| `:763-767` `commentOrigin`                 | 一条评语来自哪条需求：候选里第一个带案例的                                       | task-execution `application/reviewRuns.ts` 多交出一个 `commentOrigin(actor, taskId, repoId)`                                                                                                               | `runs: reviewRuns`   |
| `:786-799` `target` / `method` / `prepare` | 从评审运行的回答里取一层；拼一次试跑的计划（编号、用途、预算、先取目标再取方法） | 拼计划归评审运行自己：多交出一个 `planTrial(actor, request, method, example, trialId)`；取一层由 memory 做                                                                                                 | 同上                 |
| `:804-805` `activeReviewer`                | 这个人是不是在用的账号                                                           | task-execution `application/workflowEvaluations.ts`：收一份账号查询（`Pick<TaskActiveUserReads, 'activeUserIds'>`），自己判                                                                                | 传查询               |

- **memory 收一份 `runs`**：端口 `CheckReviewRuns` 声明在 `modules/memory/application/ports/reviewChecks.ts`，六个成员 `visible`、`target`、`method`、`planTrial`、`reconcile`、`commentOrigin`，签名里只有 `packages/shared` 的类型，两个模块都不用为它新开公共类型。原来的 `target`、`method`、`prepare`、`snapshot` 四个成员随之去掉，`snapshot` 就是 `runs.target`。
- **可选改必填**：memory 的 `designTargets`、`watchDestination`；task-execution `application/ports/reviewRuns.ts` 的 `caseRepository` 与 `reviewCase`；两个装配函数的入参类型（`modules/task-execution/composition/reviewRuns.ts:9`、`modules/memory/composition/reviewChecks.ts:11`）跟着改。读它们的 `?.(…) ?? []` 一类写法随之去掉。
- **案例授权的合同**声明在 development-automation 的 `application/ports/`（今天写在 `inbound/http/employeeCaseRoutes.ts:22`，application 取不到），设计稿的路由与上面三个函数用同一份；装配交的还是 `employeeCaseRouteAccess(runtime)`。
- **装配的次序**：评审交接要用数字员工的公开合同，而评审运行、评审检查与方案对照今天都在它之前造。中间没有人用这三样，所以把它们挪到数字员工的模块之后，不用包一层“到时候再取”的函数。
- **两个函数查的次序不一样，照旧**：`watchDestination` 先按编号取设计稿，再看 `digital-employees:read`，再授权，授权的错误原样抛出；`designTargets` 先看两个权限点，再查设计稿，逐个案例问，被拒的就当看不见，不往外抛。

### 2.2 记忆、洞察、协作

| 今天                                        | 是什么                                                   | 之后                                                                                                                                                                                | 装配根剩下             |
| ------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `daemonApplication.ts:587-594`              | 读不到配置时用缺省的提炼策略                             | memory `application/distill/schedule.ts`：`createDistillPolicySource(configuration)`                                                                                                | 交配置的读口           |
| `daemonSession.ts:597-611`                  | 提炼这一轮要不要做；用哪个 runtime、模型、来源上下文多大 | memory `application/distill/distillRound.ts`：`createMemoryDistillRound({ configuration, worker })` → `(signal) => Promise<void>`，写法同 integration 的 `createScheduledTaskRound` | 作业的名字、周期、时限 |
| `daemonHttpComposition.ts:384-401`          | 谁能让它生成改动说明；不能时答哪个码                     | collaboration `application/queryEntries.ts`：`requireCollaborationTaskMember(context, { actor, taskId })`，由 `public/queries.ts` 转出                                              | 传函数                 |
| `daemonHttpComposition.ts:612-620`          | 运行分析用哪个 runtime；没有设排程时是手动               | 前者：task-execution `infrastructure/processInsightGeneration.ts` 收配置的读口；后者：run-observability `application/process/insightAnalyses.ts` 自己读排程                         | 交配置的读口           |
| `daemonHttpComposition.ts:622-628`          | 后台失败记到日志里的样子（带 `stack`）                   | platform 的 `logsFailureWithStack`（§6）                                                                                                                                            | 交记录器               |
| `daemonSession.ts:306-311`                  | 告警变化涉及哪些任务，空就不发                           | run-observability：`factChanges.alertsChanged(delta)` 自己取任务编号，空就不标                                                                                                      | 传函数                 |
| `daemonSession.ts:1049`、`:1061` 的两个转发 | 告警逐条发到任务列表；观测帧发给哪些人                   | 前者：task-execution 的告警帧（`relayLifecycleAlertDelta`）；后者：run-observability 决定对象                                                                                       | 传主题                 |

“不是成员”的 403 今天在四个路由文件里各写了一遍，合成 collaboration 的一个 `requireTaskActorRole`，新函数也用它；四处的 404 文字各不相同，留在原处。`reviewDecision.ts:248` 的 403 文字不同，也留着。
RFC-731 在本 RFC 之前上库，与这里相交的地方按两边的规矩合到一起：它的取消接口也经 `requireCollaborationTaskMember`；它的启动步骤 `change-narrative-interrupt` 由 workspace-insight 自己装配、自己记日志，装配根只写一行。

### 2.3 后台的一拍

| 今天（`bootstrap/daemonSession.ts`） | 是什么                                                              | 之后                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------ | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `:498-501`                           | 任务还在跑就不收它的工作区                                          | task-execution `application/taskLifecycleConsumers.ts`：收 `isTaskActive`，自己判                                                                                                                                                                                                                                       |
| `:487-489` `closeTerminalGates`      | 任务结束时关掉还开着的评审与反问，写明原因                          | 同一个文件：收终态清扫这个对象，原因由它拼。今天交的是一个函数，把里面掏空，类型与全部用例都看不出来（AC-11 的后一半）                                                                                                                                                                                                  |
| `:625-633`、`:651-655`               | 一拍跑满 32 步时记一条警告；32 是两个模块自己的缺省，这里又写了一遍 | digital-employee `application/osWorker.ts` 与 event-center `application/eventCenterWorker.ts` 收 `log`，步数用完时自己记。文字不变                                                                                                                                                                                      |
| `:645-651`                           | 托管部署先把平台送来的事件取完，再跑事件中心                        | event-center 的一拍收 `sources`（托管一个，单机空表），先取完再跑，它不取 integration。事件入口每个进程只造一个（`crewstation.ts:324`），发布者却每个应用一套，所以在每个应用的 integration 装配里（`bootstrap/daemonModules/integration.ts`）绑上，交出一个不收参数的来源；画像照旧交带 `runPending(publisher)` 的入口 |
| `:672`                               | 补投有结果才记一行                                                  | integration 的补投收 `log`                                                                                                                                                                                                                                                                                              |
| `:867-893`                           | 每次起来的第一拍先恢复案例，恢复成功才算做过                        | development-automation `application/missionWakeRounds.ts`，在已有的 `missionWakeTick.ts` 之上：`startPeriod()` 每次起来都重新欠一次恢复；`run()` 的一拍没有被准入、或抛了错，都不算做过。任务对账的 `startReconcilePeriod` 整个进程只记一次，不能照抄                                                                   |
| `:416-428`                           | 人机门续跑失败时记哪一条                                            | 续跑的作业是 collaboration 的（`createHumanGateContinuationWorkerDefinition`），它把失败的一次交出来；怎么记仍由会话的装配给，用 `logsFailure`，在回调里带上 `taskId`、`continuationRef` 两个字段                                                                                                                       |

### 2.4 部署的两份画像

| 今天                                                                         | 是什么                                                                  | 之后                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `crewstation.ts:99-122`                                                      | 托管画像的解码与“同一种 runtime 与模型不许配两次”；事件来源两个环境变量 | 画像：runtime-management `infrastructure/crewstation/`；事件来源：integration 的读取函数直接收环境变量的文字。读的次序照旧：对象存储、画像、事件来源、订阅；“配了两次”并进画像的解码，提前到事件来源之前（§10 第 6 条）                                                                                                                                                     |
| `:139-152`                                                                   | 能力快照的解码；平台不在时按“未知版本、没有画像”开机                    | runtime-management `infrastructure/crewstation/hostedCapabilities.ts`：`createHostedCapabilities(api)` 交出 `read()` 与 `initial()`                                                                                                                                                                                                                                         |
| `:163-187`                                                                   | 草稿目录跟着哪个版本走（读到一次就记住）；任务镜像能不能换              | source-control `infrastructure/crewstation/`：工作区的 owner 收一份 `capabilities`，类型由它自己声明；开机快照作起点，版本是 `unavailable` 时当作还不知道。维护线程（`crewstationMaintenance.ts:148-156`）今天两样都不给，请求键不带版本后缀：改成写明 `capabilities: null`，行为照旧，补一条用例                                                                           |
| `:115-116` 与 `crewstationMaintenance.ts` 的同一句                           | 对象存储的两个环境变量必填                                              | system-operations 环境读取旁边的一个函数，在它自己那份“哪里写错了”之后查；它自己仍许空着（控制面不用对象存储）。两处文字的差别是参数                                                                                                                                                                                                                                        |
| `standalone.ts:241-287`                                                      | git 太旧就不启动；默认 runtime 是 claude-code 时先探一下，探不到只警告  | 画像写成一张 `hostChecks` 表（D14）。git：source-control `infrastructure/local/`，答拒绝启动的文字或 `null`，顺带填上子模块参数要读的能力缓存（今天的副作用，照旧）。claude-code：runtime-management `application/`，探测由装配交入；`rfc143-runtime-driver-capability` 的豁免行跟着换路径。托管的表里只有一项：记一行“平台上执行，本机不探”。`daemonStart.ts` 依次跑这张表 |
| `crewstationMaintenance.ts` 的 `Configuration`、`databaseWrites`、失败时关库 | 线程配置的编解码；写库前的两道核对；做到一半失败时关掉连接              | 编解码与两道核对：system-operations `infrastructure/crewstation/`；关库：platform 的 `closeOnFailure`（§6）                                                                                                                                                                                                                                                                 |
| `developmentPurposeRoot.ts` 的 `assertPurposePair`                           | 外接的需求来源、流水线、审批装得齐不齐                                  | 删。integration 的 `assertDevelopmentAdapterBinding` 装配时就在做同一件事；给需求与流水线的绑定也带上 `staging`，三种用途查得一样全。文档写入器齐不齐由 development-automation 查（已有，`application/requirementMaterializer.ts:203-207`，码是 `requirement-document-commands-incomplete`）                                                                                |

### 2.5 启动

`daemonApplication.ts` 的二十几个启动步骤里，程序只管次序；每一步是一次调用，做了事由做事的函数记日志（D3）：

| 步骤                                                                         | 今天写在装配根里的                           | 之后                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `runtime-declarations`                                                       | 有没有建模的处置就记一行                     | runtime-management `checkRuntimeDeclarationsAtBoot(log)`                                                                                                                                                           |
| `runtime-registry`                                                           | 读配置、可恢复的失败记警告                   | runtime-management `initializeRuntimeRegistryBoot({ operations, configuration, log })`；配置读不出仍然挡住启动                                                                                                     |
| `git-credential-lease-cleanup`                                               | 清掉几个就记几个                             | `platform/execution/local/gitCredentialLease.ts` 的 `cleanupOrphanedGitCredentialLeases` 收 `log`                                                                                                                  |
| `task-delete-recovery`、`archive-recovery`、`workspace-maintenance-recovery` | 三种结果各看几个数，非零才记；归档的三个目录 | task-execution：`recoverInterruptedTaskDeletes({ …, log })`、`recoverTaskArchivesAtBoot`、`recoverTaskWorkspacesAtBoot`                                                                                            |
| `fusion-decision-recovery`、`fusion-resource-seed`                           | 非零才记；动态取                             | knowledge-evolution 的 `recoverFusionDecisions(persistence, log)` 与 `seedFusionResources`，随它的装配静态交入                                                                                                     |
| `demo-seed`                                                                  | 动态取、挑完成标记、给过才记                 | §2.6                                                                                                                                                                                                               |
| `employee-authoring-ready`                                                   | 先等员工就绪，再开图                         | `daemonModules/digitalEmployee.ts` 交出一个 `ready`，次序写在 development-automation 的 `createGraphEmployeeStart` 里（它多收一个 `employeesReady`）                                                               |
| `task-execution-recovery`                                                    | 没有启动租约就抛错；用租约与代做锁的凭据     | 凭据是必填的 `recoveryProof()`，由 `daemonSession.ts` 交：会话的 `lock` 本来就是必填，它拿自己手里的租约做，“没有租约”这种情形随之没有了（`daemon-startup-lease-required` 从来没有用例）。测试助手交一个只会抛错的 |
| `observation-interrupt`、`webhook-delivery-recovery`                         | 非零才记                                     | run-observability `interruptEarlierCallsAtBoot(calls, log)`、integration `recoverInterruptedDeliveries(persistence, log)`                                                                                          |
| `hosted-targeted-resume`                                                     | 有任务才续跑；熔断的两个设置                 | task-execution：`resumeRecovered({ taskIds, breaker })`，空表就不做（自动续跑里“没有给表”是“全部”，两样要分清）；熔断设置照旧取开机时那一份配置                                                                    |
| `resource-reverify`                                                          | 成功记一行，失败记警告再抛                   | resource-catalog `reverifySkillSnapshotsAtBoot(participant, log)`                                                                                                                                                  |
| `bootstrap-admin-hint`                                                       | 还没有管理员就提示                           | identity-access `hintFirstAdministratorAtBoot(auth, log)`                                                                                                                                                          |

另外四处：

- `providerBootStep`（按数据库跳过步骤）与“托管部署必须用 PostgreSQL”（`requireDeploymentProvider`，今天在 `daemonApplication.ts:368`、`daemonSession.ts:200` 各写一遍）都写进 `daemonLifecycleProgram.ts` 里面：步骤表本来就在那里。后一样仍在两处各叫一次（有用例分别锁着两处的次序）。
- 反问历史初始化失败的警告进 collaboration 的 `initializeClarifyHistory(db, log)`；只管初始化、会抛错的那一半叫 `primeClarifyHistory`。
- 在线状态的 `[head, ...rest]`（`daemonApplication.ts:482-491`）由 identity-access 只交非空表。
- `daemonStart.ts:131-185` 的“数据库损坏时告诉用户怎么恢复”进 system-operations，与已有的 `schemaDriftGuidance` 并排：一个函数，答恢复指引或 `null`。

`unstarted` 阶段只有测试在用（`tests/rfc391-neutral-daemon-graph.test.ts`、`tests/helpers/providerHttpApplication.ts`）。它在工厂图里跑的一段启动（身份、事件目录、工具目录、等就绪、开图）移进测试助手；助手跑的是同一张图交出的 `lifecycleSteps`，步骤与次序不变，图里只剩 `createMcpRuntimeTests` 一样归测试的主人。

随之改成必填的有三样：`dbPath`、`digitalEmployeeTypePackageDriftPolicy` 与上面的 `recoveryProof`。两样照旧可选，都有理由：`testSeams` 是总纲 design §10.2 写明的测试入口，`rfc392-unified-test-entry` 不许会话给它；`maintenanceStatus` 不给时由路由自己答“没有组装”，生产里总是给，理由见 §15 的表。

### 2.6 演示内容

`demoSeed.ts` 拆成三份：一个样例代理与两个样例工作流归 resource-catalog `application/demoContent.ts`（编号被别的东西占着时跳过那一个，由它记警告）；能力模板归 development-automation（已有参与者）；“看标记、给、记下给过了”归 system-operations `application/demoContent.ts` 的 `offerDemoContent({ completion, offers, log })`，`offers` 是有次序的一组（模板要用样例代理的编号，所以代理在前）。
容错照旧：看标记与记标记失败，错误照样抛出去；给内容时任何一样失败，停在那里，记一次 `demo content seed failed`，不记标记，下次启动整套重来，不影响启动。标记的文件、编号、日志的文字与组件名（`demo-seed`）不变。

### 2.7 本机的命令

| 今天（`commandBootstraps.ts`）                                              | 之后                                                                                                                         |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `:199-227` 按用户名找本机身份：没有、停用、可用三种回答，可用时登记两份凭据 | identity-access `application/operationContext.ts`：`localOperator.forUsername(username, minted)`；登记由它收的函数做         |
| “本机操作者不可用”抛错                                                      | 同一处的 `localOperator.forSystem()`                                                                                         |
| 迁移报告要求已经装好一代数据库（写了两遍）                                  | system-operations `openInstalledDatabase`；报告读旧资产的那一半归 development-automation `application/legacyAssetReading.ts` |
| `:303-315` 重建代码历史索引：读安装、再重建                                 | development-automation 的命令自己先读安装再重建，装配交读安装的函数                                                          |
| 四处“造到一半失败就关库”“用完关库”                                          | platform 的 `closeOnFailure`、`closeAfter`（§6）                                                                             |

### 2.8 其余的小处

| 今天                                                        | 是什么                                                                                  | 之后                                                                                   |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `maintenanceWorkerGraph.ts:353-358`                         | 整理存储与整理内容两件事的结果合成一份                                                  | system-operations 的维护装配分别收 `storage` 与 `content`，合并由它做                  |
| `maintenanceWorkerEntry.ts:17`                              | 按名字挑托管的零件模块                                                                  | platform 的线程入口收一张“名字 → 载入函数”的表，表里没有的按普通模块载入；入口给这张表 |
| `httpRoutes.ts:491-494`                                     | 托管才挂平台事件的入口                                                                  | integration 交出一个挂载函数，单机的那一个什么也不挂                                   |
| `httpApplication.ts:98`                                     | 把路由逐条抄成 `{ method, path }`                                                       | 核对函数直接收 `app.routes`，要哪两样自己取                                            |
| `daemonSession.ts:158-162`                                  | 缺省的“开不起来就抛”                                                                    | 必填，由调用者写明                                                                     |
| `daemonSessionAdapters.ts:23,:124` 与 `daemonSession.ts:73` | 取会话的表；统计读库的“文件路径还是内存”                                                | platform 与 run-observability 的读取者交出                                             |
| `deployment.ts:52-95`                                       | 读部署方式与两种拒绝；`migrate` 与 `verifyDatabaseMigration` 各是“先动态取、再调用”两步 | §5                                                                                     |
| `persistenceSchema.ts:279-294`                              | 逻辑合同只算一次                                                                        | §6：`createLogicalContractSource(schema)`，留在 `persistenceSchema.ts` 里造            |

## 3. 会话与作业

`daemonSession.ts` 剩下的 53 处里，除 §2 已列的，是三种重复的写法：

- **五份抄写的句柄**：`after-commit-event-pump`、`scheduled-backup`、`submodule-refresh`、`batch-import-gc`、`webhook-terminal-control` 各写一遍“停一次、没停就排空要报错、停下来的那个 promise 留着给排空等”。
  合成 `daemonProviderRuntimeHandles.ts` 的 `createStartedDaemonRuntimeHandleFactory({ id, start })`：`start()` 答 `{ stop, awaitIdle? }`。
  - `stop`：停成了不重复停；停失败了，下一次停再试（同“可暂停的服务”那一种句柄）。今天四份先记“停过了”再停，失败之后就当作已经停了；第五份把失败记住，会话从此起不来。五个 `stop` 今天都不会失败，走不到（§10 第 3 条）。
  - `drain`：等停成，再等 `awaitIdle`；没有 `awaitIdle` 的（`batch-import-gc`）停成即可。没停就排空，统一答 `daemon-provider-runtime-handle-drain-before-stop`，写明是哪个作业。
  - `submodule-refresh` 在自己的 `start` 里先起后登记设置的监听，在 `stop` 里先注销后停，次序照旧。
- **十四处“失败时记一行”**（都在 `daemonSession.ts`）：`logsFailure(log, 级别, 文字, 字段?)`（§6）。文字与字段逐条不变：两处另带字段（`operationId`、`taskId` 与 `continuationRef`），任务的几种轮次记在 `task-execution.provider-background` 名下并写明是哪一轮，`fusion-reconcile` 照旧不记。第十五处在 `daemonHttpComposition.ts`，带的是错误自己的 `stack`，有才带：一份事先写好的字段装不下，所以另有一个 `logsFailureWithStack`。
- **四处小流程**：
  - `review-experiments` 的一轮“两件都跑，报第一个失败”用 `settleBoth`（§6）。
  - 运行观测的作业按名字取（`Record`），投影那一个的 `wake` 不再可空。
- 停止时收尾任务只在关停时做，换库时不做。它是关闭时的参与者，不是句柄：`createShutdownCloseParticipant(id, close)`。
- `mcp-runtime-tests`：第一次起来“先停再续”与“换库时停多久不设限、其余最多 30 秒”归 `modules/resource-catalog/application/mcps/runtimeDiagnostics.ts`。它已经有一个 `start()`（开机恢复、对账、定时），新的两个入口另取名字：`startInSession()` 与 `pauseFor(reason)`。会话第一次起来的那次停照旧受 30 秒限制，只有换库的那次不设限。两处文字锁（`rfc713-provider-switch-detached-work:960-969`、`rfc713-application-work-guard:236-238`）改成看行为。

## 4. 换数据库格式的程序

### 4.1 之后的样子

```
modules/system-operations/
  application/
    databaseMigrateCommand.ts   # `migrate`：先自动升级，再读配置、手工迁移，最后关库（§5）
    hostedDatabaseCommands.ts   # 平台为一个数据库起的命令：换格式的作业、恢复旧备份、普通迁移、核对恢复（§5）
  application/epochSwitch/
    hostedJob.ts            # 托管作业：读环境变量 → 九种动作之一 → 一行 PLAN 或 RECEIPT
    automaticSession.ts     # 自动升级的一轮：占锁 → 判配置 → 开库 → 升级 → 收尾
    （已有：application、autoUpgrade、planner、runner、session、completion、rollback、restore、status、trace）
  infrastructure/epochSwitch/
    switchDatabases.ts      # 按名字开一个 PostgreSQL 库，并知道用完由谁关：单机一种、托管一种
    targetCatalogs.ts       # 目录按服务器大版本取，算一次
    sourceAccess.ts         # 取数：来源、草稿库、受支持来源的清单
    externalTargets.ts      # 开目标库与开前检查（只有平台的目录里才许文件名以 postgresql 开头）
    targetEvidence.ts       # 目标库里这一代的状态（两种数据库）
    sourceArchive.ts        # 旧迁移档案要不要
    conversionSteps.ts      # 计划、试跑、转换；只有一次完成时才用的准备与引用
    conversionTrace.ts      # 逐行追踪的回放
    oldBackups.ts           # 解开旧备份
  infrastructure/local/
    epochSwitchInstallation.ts      # 本机的事实：旧档案从日志里的旧指针找，备份是哪次操作做的
    epochSwitchEmptyTables.ts       # 空表的证明
    autoUpgradeChild.ts             # 守护进程起的那个子进程与它的提示
    restoreArtifactClassification.ts # 恢复件是哪一代
    （另有升级用的草稿库、测试用的故障：并进已有的文件）
  infrastructure/crewstation/
    epochSwitchTargets.ts   # 托管的目标库：只有自己那张日志表时也算空；重开一次时用哪一个目标
    epochSwitchInstallation.ts # 托管的事实：来源、安装的状态与来源怎样留着，都是固定的回答
    epochSwitchControl.ts   # 平台的控制接口：产物、冻结核对、激活、下载备份
  composition/
    localEpochSwitch.ts     # 本机一套依赖（单独成文件：升级矩阵的测试在这里换上固定的输入）
    hostedEpochSwitch.ts    # 托管一套依赖
    epochMigration.ts       # 命令、自动升级、托管作业、恢复件分类：收转换材料，交出做好的函数
    databaseMigrateCommand.ts # 上面两个命令文件的装配
bootstrap/
  conversionRules.ts        # 收集这一版的转换材料（已有，多交出一个 composeEpochSwitchMaterial）
  epochSwitchProgram.ts     # 把材料交给上面的装配，换回做好的命令，给 main.ts 与 deployment.ts 动态取
cli/
  databaseMigrationDispatch.ts # `db migration` 的一行归新旧哪一套（§5）
  restoreLegacy.ts          # `restore` 遇到旧格式备份时的分支（§5）
```

与已有的 `sourceAdapter.ts`、`targetGeneration.ts`、`installationProbe.ts` 职责相同的，直接并进去，不另开文件。受支持来源的清单与它的载入器在 `platform/persistence/migration/freeze/sqliteSourceManifest.ts`，仓库地址钥匙在 source-control `infrastructure/migration/legacyRepositoryUrlKeys.ts`。

**转换材料**是一个对象，成员就是今天从 `persistenceSchema`、`persistenceHead`、`conversionRules` 取的那几样：当前 schema 与逻辑合同、schema 历史、schema 头、各大版本的目录、把冻结的来源拼成转换入参的函数、各模块转换贡献里的引用、只读探针，以及“开机升级环境”。
最后一样由 `conversionRules.ts` 就地做成：它把 source-control 装配交出的仓库地址钥匙（`composition/conversion.ts`）与四份贡献拼起来，交给材料的是一个只收“托管的钥匙从哪里取、安装目录在哪里”的函数，system-operations 不必认识 source-control 的类型。

**`epochSwitchProgram.ts`** 交出的都是装配好的函数，不是材料：`db migration` 的命令与自动升级、旧协议的收尾、恢复件的分类、托管作业与它的核对。`main.ts` 与 `deployment.ts` 照旧只在用到时动态取它。

### 4.2 逐个文件

| 今天（`bootstrap/`）           | 行  | 归处                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------ | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `epochMigration.ts`            | 952 | `composeEpochTrace` → `conversionTrace.ts`；`loadSqliteSourceManifestWithOptionalTestCache` → `platform/persistence/migration/`（受支持来源的清单本来就在那里），两种部署共用一个“只读一次、读坏了下次再读”的载入器；`composeLocalEpochSwitchDependencies` 里的闭包按上图拆成适配器，剩下的装配进 `composition/localEpochSwitch.ts`；`epochSourceArchiveInput` 与“从日志里的旧指针找档案” → `sourceArchive.ts`；`epochConversionInput` → `conversionSteps.ts` |
| `epochMigrationHosted.ts`      | 629 | `parseHostedEpochJob`、`executeHostedJob` 与三个入口 → `application/epochSwitch/hostedJob.ts`；`composeHostedEpochSwitch` 里的取数、目录、归档、转换步骤改用上面那一份，目标库的特例 → `infrastructure/crewstation/epochSwitchTargets.ts`，装配 → `composition/hostedEpochSwitch.ts`                                                                                                                                                                          |
| `epochMigrationHostedEntry.ts` | 98  | `infrastructure/crewstation/epochSwitchControl.ts`                                                                                                                                                                                                                                                                                                                                                                                                            |
| `epochMigrationAuto.ts`        | 223 | 一轮的次序 → `application/epochSwitch/automaticSession.ts`（读配置文件、写 stderr、起定时器都由装配交入，application 不许自己做）；升级用的草稿库（`automaticUpgradeProvisioning`） → `infrastructure/local/`；`AGENT_WORKFLOW_TEST_EPOCH_UPGRADE` 的故障 → 已有的 `infrastructure/local/autoUpgradeTestHooks.ts`                                                                                                                                             |
| `epochMigrationEntry.ts`       | 155 | `classifyRestoreArtifact` → `infrastructure/local/restoreArtifactClassification.ts`（schema 的历史与头由材料来）；`composeEpochMigrationCommand`（恢复备份前先了结没做完的切换） → 次序进 application，装配进 composition；三个转出名字删去                                                                                                                                                                                                                   |
| `epochMigrationKeys.ts`        | 104 | source-control `infrastructure/migration/legacyRepositoryUrlKeys.ts`，在 `repositoryUrlRule.ts` 旁：钥匙的类型本来就是它的，只由 `composition/conversion.ts` 交出                                                                                                                                                                                                                                                                                             |
| `autoUpgradeChild.ts`          | 143 | `infrastructure/local/autoUpgradeChild.ts`；主程序的路径由 `bootstrap/` 交入                                                                                                                                                                                                                                                                                                                                                                                  |

### 4.3 合用一份时，哪些差别保留

合并的办法：两种部署各给一个 `open(名字)`，答 `{ runtime, fingerprint(), close() }`，没有这个库时答 `null`。`runtime` 是连接**池**：单机的每次新开一个，`close` 真关；托管的来源与目标答的是作业共用的那一个，`close` 不关池，作业结束时才关。从池里取出的连接不在此列：每次开目标都另取一条，用完照旧归还（池子最多四条，日志自己长期占一条；不还，几次之后作业就停住）。
取数、目标、目录、状态、容量都经它取连接，用完一律 `close()`，谁也不必知道手里的是不是共用的。平台上现成的 `createExternalTargetPreflight` 用完必关，所以只能给它真正归它关的连接，不能把共用的那条交给它。

| 哪一样                         | 单机                                                                                                                                                                            | 托管                                                                                                                                                                          | 连接由谁关                                                                                                       | 看着它的用例                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 运行参数                       | 用户配置里的数据库设置；代次 `dbg_epoch2_offline`                                                                                                                               | 缺省设置加作业给的地址；代次是作业的来源代次；`crewstation:source`、`crewstation:target` 是作业两个地址的别名                                                                 | —                                                                                                                | 新                                                                                                  |
| 来源（取数、试算容量、查空表） | 每次各开一个池                                                                                                                                                                  | 整个作业共用一个；作业没给来源地址就没有                                                                                                                                      | 单机：取数的随句柄一起关，开到一半失败也关；试算容量、查空表与查目标之前那次读指纹，用完当场关。托管：作业结束时 | `rfc395-v3-source-access`；新：托管的来源用完没有关                                                 |
| 来源的指纹                     | 每次取数读一次；来源是 PostgreSQL 时，查目标之前再读一次                                                                                                                        | 作业开始时读一次，之后都用它                                                                                                                                                  | 同上                                                                                                             | 新                                                                                                  |
| 目标                           | 每次打开各开一个池                                                                                                                                                              | 作业自己的目标共用一个池，每次打开从中另取一条连接；换新目标时另开一个池                                                                                                      | 单机：关句柄就关。托管：共用的池不关，取出的连接归还；另开的池关                                                 | `rfc395-v3-hosted-job`；新：查完、用完之后，共用的那个还能用                                        |
| 查目标空不空                   | 只看库本身；给的必须是 PostgreSQL 目标（`postgresql-target-location-required`）                                                                                                 | 同一个检查；查作业自己的目标时，里面只有自己的日志表、表里只有本次作业的行，也算空；位置总是写明的（从前没写就退回作业自己的目标，走不到，去掉了）                            | 同“目标”                                                                                                         | `rfc395-v3-postgresql-target-preflight`、`rfc395-v3-hosted-job:361`；新：例外的两面                 |
| 目标的目录                     | 按最近一次开的目标的大版本取，算一次；“开”指目标端口自己的打开与开前检查，读状态不算；一个也没开过时答 `v3-target-profile-missing`；没有这个大版本时答 `v3-catalog-unavailable` | 同左                                                                                                                                                                          | 同“目标”                                                                                                         | 新                                                                                                  |
| 目标里这一代的状态             | SQLite 文件或 PostgreSQL                                                                                                                                                        | 只认 PostgreSQL（`v3-hosted-target-provider`）                                                                                                                                | 同“目标”                                                                                                         | 新                                                                                                  |
| 没有草稿库                     | SQLite 来源用打包好的清单，一次组装里只读一次，读坏了下次再读；PostgreSQL 来源拒绝（`v3-scratch-required`）                                                                     | 同左；今天每次取数都重新读一遍，改成与单机一样只读一次（§10 第 8 条）                                                                                                         | —                                                                                                                | `rfc626-source-error-text`、`rfc626-source-precheck`、`rfc395-v3-plan-approval`；新：托管也只读一次 |
| 有草稿库                       | 清单编译一次，存在操作的日志目录                                                                                                                                                | 同左，存在平台的产物接口                                                                                                                                                      | 开它的函数关，两边一样                                                                                           | 已有                                                                                                |
| 旧档案                         | 从日志里的旧指针找；没有时，自动升级去问来源自己，操作员要自己说明（`AGENT_WORKFLOW_SOURCE_BORN_ON_POSTGRESQL=1`）                                                              | 只认“生在 PostgreSQL”                                                                                                                                                         | —                                                                                                                | 新：四种情形                                                                                        |
| 候选版本的名字                 | 给了就用；否则 `AGENT_WORKFLOW_BUILD`；再否则 `rfc395-epoch2-candidate`。自动升级给的是构建号、版本号或程序版本                                                                 | 给了就用；否则恒为 `rfc395-epoch2-hosted-candidate`                                                                                                                           | —                                                                                                                | 新：把这几个名字锁住（D6）                                                                          |
| 旧备份                         | 解在操作目录                                                                                                                                                                    | 先从平台下载，解在其下的 `unpacked/`                                                                                                                                          | —                                                                                                                | 新                                                                                                  |
| 内容清单                       | 自动升级时把计划的清单直接交给执行                                                                                                                                              | 认得平台的对象                                                                                                                                                                | —                                                                                                                | 已有                                                                                                |
| 下一个目标                     | 自动升级交入的草稿库；手工的没有                                                                                                                                                | 读 `CS_DATABASE_MIGRATION_NEXT_TARGET_URL_ENV`。没给：转换开始之后拒绝（`v3-new-run-target-required`），之前沿用当前目标。之后再查一次空不空（`v3-new-run-target-not-empty`） | 同“目标”                                                                                                         | 新                                                                                                  |
| 缺省的内容根                   | 安装目录；不认平台的对象（`objects: 'none'`）；运行目录齐全                                                                                                                     | 作业目录下的 `content`；`objects: 'crewstation'`；运行目录不齐。计划靠 `objects` 记下是哪种部署，也靠它决定旧备份从哪里读                                                     | —                                                                                                                | 新                                                                                                  |
| 备份的产物去哪里找             | 在日志里找是哪次操作做的，找不到就拒绝（`v3-backup-operation-missing`）                                                                                                         | 就是本次作业                                                                                                                                                                  | —                                                                                                                | 新                                                                                                  |
| 来源怎样留着                   | 由 `createEpochSourceRetention` 逐样留下                                                                                                                                        | 只答一个名字：备份的产物，或 `crewstation:source`                                                                                                                             | —                                                                                                                | 新                                                                                                  |
| 安装的事实                     | 读启动记录、指针与日志                                                                                                                                                          | 固定的一份：PostgreSQL，来源存在，没有做到一半的操作                                                                                                                          | —                                                                                                                | 新                                                                                                  |
| 目标文件的根、操作日志         | 安装目录；日志是文件                                                                                                                                                            | 作业目录；日志是目标库里的表                                                                                                                                                  | —                                                                                                                | 已有                                                                                                |

只有单机有的：开始前的只读检查（`precheck`）、空表的证明、换下的文件怎样放回、有没了结的恢复时拒绝、会话锁与记录、保留的库、断点、转换的 `prepare` 与 `references`、一次完成（`direct`）与中途回收内存、来源监视、测试用的清单缓存、一行数据的来历（`db migration trace`；作业的九种动作没有一种问它，从前托管那一侧也装着一份，走不到，去掉了；它自己另写的一份“当时记下的路径如今在哪里”也去掉了，改用各步骤共用的那几个函数，从旧归档恢复过的安装，目录改过名照样找得到那份归档）。
只有托管有的：回执存在产物接口、日志表第一次由作业建、操作锁是目标库的咨询锁（`v3-operation-locked`）、编号由作业给、激活与冻结经平台的控制接口。两组都原样搬，不互相补齐。

两处统一：PostgreSQL 来源没有草稿库时，两边都先读指纹，再拒绝，不再先去读 SQLite 的清单（§10 第 5 条）；目录跟着“最近一次开的目标”走，今天托管读状态时也会改它，单机不改，取单机的。后一处走不到差别：目标端口每次用目录之前，都刚刚自己打开或检查过同一个目标。

草稿里写过“每一格的行为都由已有的用例看着”，不对：十几个拒绝码从来没有用例点过名（`v3-target-profile-missing`、`v3-catalog-unavailable`、`v3-hosted-target-provider`、`v3-hosted-target-not-empty-or-incompatible`、`v3-operation-locked`、`v3-new-run-target-required`、`v3-new-run-target-not-empty`、`v3-backup-operation-missing`、`v3-postgresql-archive-required`、
`v3-empty-table-not-empty`、`v3-backup-empty-table-decisions-require-source-catalog`、`postgresql-source-required`），下载备份与两个缺省的候选名字也没有。它们都在 §12.1 里补。

### 4.4 不许守护进程载入转换器

今天三条休眠守卫（`rfc395-v1-frozen-source`、`rfc395-v2-dormancy`、`rfc395-v3-dormancy`）看着：守护进程从入口静态到得了的文件里没有转换器。搬家后仍然成立：`main.ts` 与 `deployment.ts` 只动态取 `bootstrap/epochSwitchProgram.ts`；
`standalone.ts` 静态取的只有子进程那一个文件，从 `composition/daemonDatabaseInstallation.ts`（它本来就在守护进程的载入图里）交出，不经过 `composition/epochMigration.ts`。`composition/epochMigration.ts` 开头那句“离线装配面，运行时开机用 `epochBootAdmission`”照旧。

三条守卫的名单改成新路径：`infrastructure/local/` 与 `infrastructure/crewstation/` 里属于换库的文件要逐个点名（按目录认会把别的也算进去）；`main.ts` 与 `deployment.ts` 也当作入口，今天它们不在入口的单子里。

## 5. 命令与部署的入口

- **`main.ts`** 只解析参数与分派。`db migration` 的旧协议判断（操作编号以 `dbm_` 开头而不是 `dbm_e2_`）、`run` / `status` / `rollback` 等归哪一套命令，进 `cli/databaseMigrationDispatch.ts`；旧协议的命令答“不是我的”时照旧往下走，新协议的命令用到时才造。`restore` 遇到旧格式备份时的分支（拒绝 `--stage`、打印计划与下一步的命令）进 `cli/restoreLegacy.ts`，核对档案的那一个仍由两边共用（档案只读一遍）。
  两个函数都收做好的操作，不 import `bootstrap/`（总纲 design §2 的入口层规则）；`main.ts` 照旧动态取。`managedProcessOutputProbe` 归 platform 之后，`rfc427-entry-root` 的入口名单多一行。
- **`migrate.ts`**：先自动升级，成功后才读配置（升级会改它），再手工迁移，失败时给指引，最后不论成败都关库。这个次序进 system-operations `application/databaseMigrateCommand.ts`；`bootstrap/` 交材料与两个动作。退出码与文字不变。
- **`deployment.ts`**：`readDeploymentMode`、“这个部署没有这个操作”的拒绝与两个错误类进 system-operations `infrastructure/deploymentMode.ts`（D13），同一个文件里另有一个函数算“自动升级适不适用”，表达式原样（写错的取值今天答“手动模式”，照旧）。`selectDeployment` 留在 `bootstrap/deployment.ts`，是唯一挑部署的地方，也是唯一读部署方式的调用者：读一次，按名字选。`migrate` 与 `verifyDatabaseMigration` 先动态取、再调用的两处，写成 `import(…).then(…)`。
  `migrateCrewStation` 按环境变量选“换格式的作业 / 恢复 / 普通迁移”、`verifyCrewStationRestore` 核对恢复，进 system-operations `application/`，数据库与平台的接口由 composition 交入。

## 6. 归 platform 的机制

| 今天                                                                                                                                                | 之后                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaceTaskImage.ts` 的命令循环、参数核对、结果文件原子写入                                                                                      | `platform/crewstation/workspaceHelper.ts`，在已有的 `workspaceProtocol.ts` 旁。它收一张“操作 → 函数”的表、一个开始前要做的事（把 git 凭据写进环境）、一个“表里都没有时交给谁”（工作区操作的执行者）。`bootstrap/workspaceTaskImage.ts` 只剩这三样，每个操作一行，参数的次序各自在行里摆好；19 个测试文件点名的 `executeWorkspaceTaskImageOperation` 仍从这里交出                                                                                                                                                                                                                                                                                                                                                           |
| `maintenanceWorkerEffects.ts` 按家族挑零件的 `switch`                                                                                               | `platform/background/maintenanceWorkerEffects.ts`（检查方法的函数已经在那里）：`createMaintenanceWorkerEffectsSelector({ families, notTogether })`。`families` 是“家族 → 检查函数”的表，放函数而不是方法名单，因为三个家族查的不止方法：`workspaceMaintenance` 有三个子对象，`taskArchive` 另查三个目录（`effectTexts`）。`resourcePackageRecovery` 与它的 `Content` 不能同时选，写在 `notTogether` 里，照旧在看任何一个家族之前就判。空表、重复、两个同时选，照旧答 `-invalid-selection`；其余的码与文字不变。表与类型仍写在 `bootstrap/`。托管给的零件缺一族时，今天会不出声地换成本机的那一族：`HostedMaintenanceWorkerEffects` 写明托管必须给哪几族，`crewstationMaintenance.ts` 用 `satisfies` 对着它，缺一族编译不过 |
| `persistenceHead.ts` 的六处与 `persistenceSchema.ts` 的一处“算一次”                                                                                 | `platform/persistence/schema/schemaHeadSource.ts` 的两个工厂：`createSchemaHeadSource({ files, metaTables })` 与 `createLogicalContractSource(schema)`；历史里最后一个版本与单独取的头仍是同一个对象。两个文件各造自己的一个，不合成一个：`persistenceSchema.ts` 本来就取 `persistenceHead.ts`，逻辑合同又要用 schema 才算得出，放在一起会绕成环。做成模块里的变量会占单例例外的名额，那份名单（193）已经用满                                                                                                                                                                                                                                                                                                              |
| 三处 `typeof AW_COMPILED_BUILD` 选线程入口的路径（`maintenanceWorkerEntries.ts`、`statisticsReadWorkerPath.ts`、`crewstationMaintenance.ts:69-75`） | `platform/execution/workerEntry.ts`。`new URL('./x.ts', import.meta.url)` 仍写在各自的文件里：打包脚本与 `rfc393-cli-bootstrap-separation` 都按这个样子认入口。platform 里另外两处同样的写法（`sqliteLogicalSourceWorkerSupervisor.ts:41`、`sqlite/systemProviderBackup.ts:18`）一并改用它                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `managedProcessOutputProbe.ts`（只有端到端的构建才用的核对）                                                                                        | `platform/execution/local/`，它只用 platform 的受管进程                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `platform/persistence/migration/errorText.ts`（九个源文件与两个用例在用）                                                                           | `platform/errors/errorText.ts`，`platform/content/migration/convert.ts` 的两处（`:55` 私有的一份、`:416` 又写了一遍的）并掉；本 RFC 改到的 `error instanceof Error ? error.message : String(error)` 都用它                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 两份“往 stderr 写一行，父进程走了就算了”，两份不容错的                                                                                              | `platform/logging/stderrLine.ts` 的两个函数，各用各的                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 新的几个小函数                                                                                                                                      | `platform/logging/logsFailure.ts`：`logsFailure(log, 级别, 文字, 字段?)`，与另带错误 `stack` 的 `logsFailureWithStack(log, 级别, 文字)`；`platform/contracts/closing.ts`：`closeOnFailure(资源, 造)`、`closeAfter(资源, 用)`、`settleBoth(甲, 乙)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

`errorText` 与今天的三元式只在一种情形不同：抛出来的不是 `Error` 却带着 `message` 时，它取那段文字，而不是 `[object Object]`。

## 7. `bootstrap/` 之后的样子

**生命周期程序，11 个**，登记在 `tests/architecture/wiringFiles.ts`，每一个写明是哪一段：

| 文件                                  | 是哪一段                                               |
| ------------------------------------- | ------------------------------------------------------ |
| `daemonStart.ts`                      | 一次启动从头到尾的次序：占锁、查主机、装库、监听、信号 |
| `daemonLifecycleProgram.ts`           | 作业表、启动步骤表、按阶段起停；部署要不要求某种数据库 |
| `daemonProviderBootstrap.ts`          | 会话与监听的接线次序                                   |
| `daemonProviderMigrationAdmission.ts` | 开机时有没有没做完的换库                               |
| `daemonProviderRuntimeHandles.ts`     | 作业句柄的几种外形：起、停、排空、换库时先收住         |
| `daemonProviderRuntimeRouter.ts`      | 换库时请求与长连接往哪个会话走                         |
| `daemonProviderRuntimeSession.ts`     | 一个会话内的起停、准入与时限                           |
| `daemonProviderSession.ts`            | 会话之间的切换与退回                                   |
| `executionActivation.ts`              | 托管实例拿到执行权之后才起的那一段                     |
| `executionInitialization.ts`          | 拿到执行权时做一次的恢复                               |
| `developmentReload.ts`                | 开发时代码变了重启                                     |

其余文件都是装配：工厂图（`daemonApplication`、`daemonHttpComposition`、`daemonModules/*`）、会话的接线（`daemonSession`、`daemonSessionAdapters`、`daemonSessionInput`）、两份部署画像、维护线程、命令行的装配、schema 与转换贡献的收集、HTTP 的挂载。

## 8. 守卫

### 8.1 装配规则套到整个 `bootstrap/`

- `isWiringFile`：`bootstrap/` 下除登记的 11 个程序文件之外，全部是装配文件。`rfc515`（装配规则 0 处）、`rfc521`（缺省逐条登记）、`rfc737-recurring-loops`（常驻循环的主人，今天只看 `modules/`）因此都覆盖到。
- 程序的登记与目录相互核对：登记了而文件不在、文件不再需要登记（装配规则已是 0 处）、没有写理由，都红。
- 反例：在 `bootstrap/` 新开一个文件写判断；在 `daemonApplication.ts` 里原样种回今天的 `designTargets`；把程序文件的登记删掉一行；三种都红。

### 8.2 程序文件的规则

程序文件里可以有判断、循环、`try` 与错误类，不许有：

1. 装配规则里禁的 import 与调用，`zod` 与 JSON 的编解码。
2. **交给模块的函数里有判断。** `runDaemonStartupWithLease` 收的那个函数就是启动程序本身（占锁之后的全部次序，十来处判断），点名豁免这一处；它里面再写出来交给模块的函数照样判。认法：被调用的名字取自 `@/modules/` 才算“交给模块”，交给本文件与 `bootstrap/` 别处的不算，那是程序自己的步骤。
3. **没有登记的开关。** 程序文件读的环境变量，与登记的四个逐一相等：`LOG_LEVEL`、`AGENT_WORKFLOW_DEV_TYPE_PACKAGE_OVERLAY`、`AGENT_WORKFLOW_DEV_LOCK_HANDOFF_MS`、`AGENT_WORKFLOW_SKIP_INTEGRITY_CHECK`；写在判断或缺省里的设置，与登记的三个逐一相等：`logLevel`、`bindHost`、`bindPort`。只是往下传的不算。多一个、少一个都红。

反例各一条。

### 8.3 整个目录

`bootstrap/**` 不许有：SQL 的文字或 `providerPool` / `.unsafe(` / `.query(` 一类直接取库的调用；从 `platform/errors/domainErrors` 取值；读 `permissions`（按读属性认，说明文字里有这个词不算）。今天是 SQL 十条、领域错误一个文件、权限点三处，之后都是 0。
总纲 design §3 的 bootstrap 一行进 `rfc294-design-parity` 的核对：文字与守卫禁的东西是同一份。

### 8.4 执行链的方向（发现 3）

`tests/architecture/rfc402-task-execution-kernel.test.ts` 加一条：engine 的四环排位 task 3、scope 与 wrapper 2、node 1、kernel 0，取用（含只取类型）只许往更低的一环，或在本环之内。scope 与 wrapper 同级，彼此不取：两者的互相调用经端口。今天 0 处，不用改代码；三种反过来的取用各有反例。

### 8.5 直写清单按类型认表（发现 3）

`scheduler-audit-s14-tasks-status-blind-write-inventory` 与 `lifecycle-grep-guard` 只认 `.update(tasks)`、`.update(nodeRuns)` 的字面。改成用类型检查器认 `update(x)` 的 `x` 是哪张表：表的类型里带着表名，换别名、由函数交出、用下标取都认得。

- 扫描与三份清单（任务状态 10 处、任务的其他列 12 处、节点状态 6 处）放在 `tests/helpers/directWrites.ts`。现场核对放进 `rfc629-shared-program-guards`，它反正已经把全部源码的类型载入；扫描的正反例单独一个文件 `architecture/rfc739-direct-writes.test.ts`，归 `status-changes-go-through-the-state-machine`。两个旧文件由它们接替，删除。
- `rfc144-merge-state-blind-write-inventory` 是第三份同样写法的扫描，一并换过来：`merge_state` 的更新与插入各 1 处，都在同一个协议文件里。那个文件留下只有内核文字才说得出的三条。
- 节点状态的直写原来只要求一部分文件带标记，现在每一处都要带；补了两处（`effectQuiescence.ts`、`workgroupTaskRoomTaskParticipant.ts`）。
- 认不出的：藏在类型参数后面的表（平台的 `insertOne` 就是），与写成文字的语句。前者今天只有插入。后者当时以为由 RFC-395 的守卫禁在平台之外，其实那条只禁别的模块的表；收口之前补上了，见 §15 末尾。

### 8.6 先后与定时器（发现 4、5）

- **按结束时间排**：`finishedAt` 加进守卫的两张表。只加进“比较大小”的那一张（`RUN_MOMENTS`）认不出 `runScope.ts:205`，那里写的是相减，要连相减的那一张一起加；两边要是同一列才算，`finishedAt - startedAt` 是时长，照旧合法。条件表达式里取的时刻也认（同一文件 `:211`）。预筛文件的两处正则也要认它，否则只写了 `finishedAt` 的文件根本不看。反例三条：比较、相减、一个只出现 `finishedAt` 的文件；正例一条：算时长。
  `engine/scope/runScope.ts` 的两处（`:205` 排序、`:211` 与上次提交比）进 `NODE_RUN_ORDER_EXCEPTIONS`，理由写：问的是谁最后并回工作区，运行先写完成时间、之后才逐个合并；补提交按差异提交全部内容，记在哪一次名下不影响提交什么。不变量的文字随之改准：守卫认不出的仍是两处，认得而登记了理由的这一种另写。
- **自己重排的定时器**：`recurringLoops.ts` 多认两种写法：交进来的定时器上 `arm(毫秒, 函数)`，且那个函数会再走到自己这里（`trackUserPresence.ts:103` 的一次性批量不算）；同一个文件里把 `setTimeout` 包成另一个名字，一层或两层（`statisticsReadSupervisor.ts:123`、`:147`）。两处定时器进清单：在线状态的宽限写 `heldBy`（没有人在等的时候不排，不占住进程）；统计读取线程的重启退避归作业 `observation-statistics-readers`，那个作业停下时它一起停。随换库程序搬进模块的两处也要有行，`bootstrap/` 里作业共用的轮询一行列出用它的十五个作业。

### 8.7 上限落后看得见（发现 7）

`rfc376-structural-guards` 已经算出哪些计数低于上限，只打在作业日志里。改为在 GitHub 上运行时，按 `::warning` 的格式打一行，运行页的提示区就看得见；不变红。`rfc656-table-owner-corrections-boundary.test.ts:208` 的 87 改成“账本为空”。总纲 plan §0 第 10 条加一句：每次对账先量一遍全部上限。

## 9. 文字与归处

- **守卫的文字**（发现 3）：`module-layers-depend-inward`、总纲 design §3.2 与 RFC-736 D3 改成“公共入口里是合同：在这里声明的只有类型与随合同的少数常量，函数与类由 domain 与 application 声明、从这里转出”，并由分层守卫的新规则 `public-behaviour` 看着（今天唯一一个写在入口里的函数 `readCommittedReviewArtifactBody` 搬进 collaboration 的 application）；`assemblyRules.ts` 开头补三种认不出的写法（函数直接返回一个比较、查表代替判断、导出的函数以 `prepare` / `select` 一类开头时里面的步骤不看）；
  `assemblyDefaults.ts` 补 `given || 名字` 与 `[given, 名字].find(Boolean)`；`recurringLoops.ts` 补 `for (; true; )` 与 `loop.arm()` 绕回；`rfc738` 的第 ④ 条补“缺省写成常量”“经另一个文件里名字中性的助手”；RFC-311 的名单补“语句分两处写”“表交给助手去读”。
- **`composition-only-assembles`** 的范围改成“各模块的 `composition`，以及 `bootstrap/` 除登记的生命周期程序之外的全部文件”；RFC-737 design 的 D4 与 `:440` 一行就地写明被本 RFC 改正；RFC-544 D1 同样。
- **余项的归处**（发现 2）：

  | 余项                                                                                                                                                              | 归处                                                                                                                                                                                                                                                                                                                |
  | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | RFC-732 的五个产品问题                                                                                                                                            | 总纲 plan §5 的“等用户”行与 `STATE.md` 的待用户                                                                                                                                                                                                                                                                     |
  | RFC-735 §7 的产品行为：插件升级总是重装、记忆审批的“对比”不出现、`webhook` 起法没有人构造、每次扇出多查一次的两个字段                                             | `docs/audit-backlog.md`，各写现象、位置与要谁定                                                                                                                                                                                                                                                                     |
  | RFC-735 §7 的结构余项：205 个没有人传的可选成员、infrastructure 里不出声的 14 处缺省、`packages/shared` 没有读者的 173 个导出、登记表之外 134 个做守卫事的测试    | `docs/audit-backlog.md` 一条，写明随文件下一次改动，不另立 RFC：没有一样影响行为，普查的做法已经写在 RFC-735 里                                                                                                                                                                                                     |
  | 只由文字锁守着的接线：多仓库任务里跑代理（`source-text-rfc066-pr-b-guards`）、任务结束时关掉评审与反问（`rfc202-source-locks`）、任务房间的滚动与抽屉、编辑器只读 | 前两样在后端，本 RFC 补上走生产装配的用例（AC-11，T9），两份文字锁退役。后两样核对之后其实有端到端用例看着（`rfc229-workgroup-message-quotes`、`rfc319-workgroup-room-and-delivery`、`rfc324-graded-grants`），RFC-735 当时只看了单元测试，那一句已就地更正；真正没有行为用例的只剩“保存时被改成只读”的文案，进积压 |

- **账面**（发现 6）：总纲 proposal 的“最近一次”改成 2026-12-24；plan §1.2 表头写明点名的守卫可能已按计划退役；design §5.1、§5.6 的标题写明是哪一天的现状；两个仍叫 legacy 而在用的文件改名：`task-execution/infrastructure/legacyNodeRunMint.ts` → `singleNodeRunMint.ts`，
  `runtime-management/infrastructure/local/legacyAgentMaterialBinding.ts` → `nativeAgentMaterialBinding.ts`；其余带 legacy 的文件处理的确实是旧数据或旧协议，留着；三处注释改掉已经不在的 `legacy/…` 路径。

## 10. 行为差异（全部）

1. 部署把外接用途装得不完整时，启动报的码从 `development-purpose-*` 变成 `development-adapter-*`；只缺文档写入器的，从 `development-purpose-document-commands-incomplete` 变成 `requirement-document-commands-incomplete`。发布的两份部署都装得完整，走不到。
2. 五个作业“没停就排空”的内部错误码合成一个。
3. 作业停止失败之后，再停一次会真的再停（从前四份当作已经停了，第五份一直记着失败）。五个停止今天都不会失败。
4. 抛出来的不是 `Error` 却带 `message` 时，日志里写那段文字，不再是 `[object Object]`；转换把读不出的内容记进决定时写的说明也一样。
5. 单机用 PostgreSQL 作来源、又没有草稿库时，直接拒绝，不再先读一遍 SQLite 的清单；码与文字不变。
6. 托管画像里两样以上的环境变量同时写错时，“同一种 runtime 与模型配了两次”提前到事件来源之前报。
7. 演示内容的模块从动态取改成静态取：载入早几毫秒，第一次执行时不再载入。
8. 托管换库时，打包好的来源清单一次作业只读一遍，从前每次取数都重读。
9. 本机操作者不可用时，`user` 命令也把已经打开的库关上，从前直接退出。
10. 没有启动租约的错误码 `daemon-startup-lease-required` 没有了：租约是必填，这种情形写不出来。
11. 换库时途中失败，少漏几处没关的：托管作业关日志的连接出错时，仍接着关目标与来源；单机问目标的证据时关连接出错，也仍关上那个池；单机查空表时，PostgreSQL 取不到连接也把刚开的池关上，SQLite 的快照打不开也把快照放掉。从前都停在出错的地方，剩下的等进程退出。报出来的仍是原来的那个错误。
12. PostgreSQL 上统计的排空有两条循环。停它时一条在等、另一条正在查，从前另一条查完还要把那一秒的空闲等满才停；现在立刻停。这是集中验证时发现的旧毛病，与搬动无关，一行修好（`run-observability/application/projection/jobs.ts`）。
13. 只有装配写错才会出现的内部错误，有六个换了说法：取文件快照而句柄没有绑定，`file-snapshot-handle-unbound` 变成 `has no session table set`（它如今与别的随库状态用同一个取法）；按名字找统计作业找不到的 `observation-projection-job-missing` 没有了，作业按成员取，写不出这种情形；两家认领镜像助手的同一个命令时，新报 `workspace-helper-operation-has-two-owners`；目标端口没有装上 PostgreSQL 那一侧时报的 `v3-postgresql-target-adapter-required` 没有了，那一侧如今必填；托管恢复没有交归一化参与者时报的 `hosted-restore-normalization-unwired` 也没有了，同样改成必填；再开草稿库而没有给再开的办法时报的 `postgresql-scratch-reopen-required` 没有了，打开草稿库如今只有一种办法，没有给时照旧报 `postgresql-scratch-required`。
14. 托管换库的装配不再带“某行从哪里来”的部件（`hostedEpochSwitch.ts` 写明 `trace: undefined`）：托管作业的动作没有一个问它，从前造出来也没有人用。

没有别的（第 14 条是第三次独立对账补上的）。改动前后源码里的全部文字（错误码、文案、每条日志的级别与字段名）逐条比过，除上面各条之外没有多、没有少。下列各项专门核对过不变：启动步骤与作业的次序、周期与时限；停止时谁等谁；换库的步骤、回执与错误码；候选版本的名字；自动升级子进程的退出码与每行输出；托管作业读的环境变量与输出的两种行；维护线程里工作区请求键的写法。

## 11. 失败模式

- **搬动时漏掉一个判断**：每一处判断搬去之后有单元测试，装配根的这一侧由类型看着；HTTP、WebSocket、命令行、归档与日志的对照（§12.3）是第二道。
- **必填改完，测试助手给了一个错的替身**：`designTargets` 与 `watchDestination` 的用例走生产的工厂图，不经替身。
- **守护进程多载入了转换器**：休眠守卫会红；单二进制的启动时间与内存在 §12.4 里比一次。
- **换库合并取数时关掉了作业共用的连接，或混掉了一格差别**：§4.3 的每一格各有用例；真实升级与托管换库照跑。
- **搬走文件之后，读旧文件说“这里没有 X”的断言永远是绿的**：这样的断言有 121 处、在 50 个文件里（按变量追踪数的），改路径时与正面的断言一起改（plan §3），再各种一次违反看它红。
- **半途失败**：搬动不改变任何写入的次序；没有迁移，没有存储变化，回到上一版不需要任何步骤。

## 12. 测试策略

全部实现与用例写完之后集中验证。

### 12.1 单元测试（每样写在接收它的层）

- 评审交接三个函数：没有权限、看不见的案例、设计稿不在、标记对不上、仓库不符、找到；`watchDestination` 的授权错误原样抛出，`designTargets` 被拒的案例只是不在表里；两边各自的次序。
- 试跑计划、评语来源、在用的账号、委托身份；记忆提炼的策略与一轮（关着、开着、配置读不出）；案例恢复的第一拍（没被准入、抛错都要重来；停下再起重新欠一次）；事件中心先取完来源；两个步数用完的警告；不收在跑的任务；告警变化为空。
- 本机身份的三种回答；任务成员的 404 与 403；托管能力快照的两种读法；画像重复；主机检查的三项与它们的次序；数据库损坏的指引；演示内容给一次、失败停在哪里、不影响启动。
- 工作区 owner：给了能力快照（版本已知、未知、后来才知道）与明确没有给（维护线程的请求键不带版本后缀）。
- 每个启动步骤的函数：有结果记一行、没有不记、文字与字段；`resumeRecovered` 的空表不做事。
- 换库：§4.3 表里写“新”的每一格与那十几个拒绝码；托管作业的环境变量与九种动作的输出；自动升级一轮的次序（占锁失败、磁盘满、配置坏、升级失败时关掉监视并还锁）；下载备份与核对产物。
- 命令：旧协议的判断（旧命令答“不是我的”时往下走）、恢复旧备份的分支与它的输出；`migrate` 的次序、退出码与关库；读部署方式的三种取值。
- 句柄：起、停两次、停失败再停、没停就排空、`awaitIdle` 有与没有；`submodule-refresh` 先注销后停。
- platform 的几个函数：挑零件的每种错误码、线程入口的两种路径、schema 头只算一次且历史末尾与头是同一个对象、关库的两种次序、`logsFailure` 的字段。

### 12.2 走生产装配的用例

- `designTargets` 与 `watchDestination`：经 HTTP 建一个案例与带观察项的设计稿，再问“这条检查能关联哪些设计稿”与“关联到已保存的观察项”，两个引擎各一次；没有权限的人得到空表与“不可用”。
- 两个仓库的任务里跑代理：代理在两个仓库里各改一个文件，都合并回去；它收到的提示词写着两个仓库；扇出的一份、汇总的一次与外层包着 wrapper 的一次同样。
  退役的那把文字锁另外守着四处 `canonRepos: state.repos`，以为隔离的工作树是按它建的。种错误时才看清：建哪几个仓库由任务的工作区会话定，那四处只是把同一份名单再传一遍，供副作用账本记下“占住了哪些工作区”。
  现在作用域自己说它管哪几个仓库，账本取它的，四处参数删去：只剩一个来源，切短它，工作树就少了，用例会红；账本占住每一个仓库，由 `rfc370-isolation-workspace-bindings` 看着。被调用的工作组，目标里写着的仓库也有了用例（`rfc243-call-workgroup`）。
- 任务停在评审与反问上时被取消：守护进程的事件泵走完之后，评审与反问都已关上，原因写明任务取消。
- 已有的文字锁中，只为了锁住接线而写的，改成断言行为；仍需要锁文字的改路径。

### 12.3 对照

改动前后各跑一遍、逐字节比：HTTP 与 WebSocket 的回答、命令行、归档（沿用 RFC-734～738 的工具），另加一份新的：从空目录启动、跑任务、中途杀掉、再启动恢复、停止，日志行去掉时间与编号之后的集合与次序。它走不到失败的分支，失败日志的文字与字段由 §12.1 看着。

### 12.4 集中验证

类型检查与静态检查；守卫全部；核心分片（SQLite）；迁移分片；PostgreSQL 的相关文件与两个引擎的预言用例；换库的全部用例与一次从 v0.20.1 的真实升级（两种数据库）；单二进制冒烟与载入的模块数；端到端核心集；Linux 容器里跑与平台有关的用例；自己种一轮违反，凡是没有红的补用例。

### 12.5 结果

推送前跑过的：

| 跑了什么                                                                                             | 结果                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 改到的与新增的用例，225 个文件，SQLite 第一遍                                                        | 2,435 过，17 红：一条是本机没有真实运行时的误报；十五条是我的用例或登记没有跟着改；一条是换库的一个文件放错了层，挪到 infrastructure                                                                                                                                                                                                                   |
| 后端核心层，SQLite，四个分片，第一遍                                                                 | 26,637 过，7 红：两条是真的差错（见下）；三条是主线上本来就有的次序依赖（见下）；一条误报；一条在满载时到了 15 秒上限                                                                                                                                                                                                                                  |
| 核心层，照 CI 的命令，Linux 容器，四个分片，并入 RFC-731 之后                                        | 26,749 过，75 红，逐条查过：一条误报（没有真实运行时可探）；其余是容器的缘故（用户是 root、没有 node、npm 与收僵尸的 init、我的一次误操作让容器停了八分钟）与满载超时，由普通用户在补齐的容器里按文件重跑，都过                                                                                                                                        |
| 迁移层，SQLite，382 个文件，macOS                                                                    | 3,193 过                                                                                                                                                                                                                                                                                                                                               |
| 迁移层，两个引擎，Linux 容器：前两个分片照 CI 的命令，其余要 PostgreSQL 的 132 个文件只跑 PostgreSQL | 前两个分片在两个引擎上 1,252 过，其余在 PostgreSQL 上 1,207 过；13 红在八个文件里，都是同时跑得太多、到了时限，八个文件逐个单独重跑都过                                                                                                                                                                                                                |
| 核心层里 PostgreSQL 上有意思的 276 个文件，Linux 容器，并入 RFC-731 之后                             | 2,934 过；1 红是要两个引擎一起跑的性能对照，一起跑 17 例都过                                                                                                                                                                                                                                                                                           |
| 并入 RFC-731 之后，改到的 286 个文件与 152 个架构守卫，SQLite                                        | 4,937 过，3 红：新用例没有登记进迁移层（已补）；一条误报；一条在满载时到了 30 秒上限                                                                                                                                                                                                                                                                   |
| 启动恢复的探测改成必填之后，用到它的 11 个文件，两个引擎                                             | 各 99 过                                                                                                                                                                                                                                                                                                                                               |
| 改到的与新增的用例，PostgreSQL，115 个文件                                                           | 1,377 过，2 红都是误报（一条同上，一条要两个引擎一起跑才算数）                                                                                                                                                                                                                                                                                         |
| 守卫与读源码的用例，最后那棵树（同一次推送的六笔都在内），234 个文件，Linux 容器                     | 2,641 过，0 红                                                                                                                                                                                                                                                                                                                                         |
| 换库一族 137 个文件，与录制、重启、投影作业的 21 个文件，同一棵树，Linux 容器                        | SQLite 1,874 过，0 红；PostgreSQL 上有意思的 69 个文件 1,040 过，1 红是满载时到了 20 秒时限，单独重跑 1.8 秒，过                                                                                                                                                                                                                                       |
| 十六组预言用例，两个引擎                                                                             | 都过：SQLite 在核心层里，PostgreSQL 在上面那 276 个文件里                                                                                                                                                                                                                                                                                              |
| 端到端，本机 macOS，核心集                                                                           | 95 条全过，跑的是单二进制，没有启动过真实的模型程序                                                                                                                                                                                                                                                                                                    |
| 与改动前对照                                                                                         | HTTP 706 个请求在两个引擎上相同；归档 53 个文件逐字节相同；命令行 55 条只差编号、时间与大小；WebSocket 11 个频道里 10 个相同，观测频道只是合帧不同                                                                                                                                                                                                     |
| 一次启动、跑任务、杀掉、恢复、停止的日志，两个引擎                                                   | 21 步的回答逐步相同，日志的种类相同；SQLite 上有一行定时巡检只在守护进程活过几秒时才出现，两边都会有、也都会没有                                                                                                                                                                                                                                       |
| 重启场景的五个文件，两个引擎                                                                         | 各 108 例都过；并入主线的 `2d11e99f6` 之后，它改到的那一份（43 例）两个引擎再跑一遍，都过                                                                                                                                                                                                                                                              |
| 真的升级                                                                                             | 单二进制，已发布版本的夹具：v0.19.2 在 SQLite（库旁没有伴随文件的也试了）、PostgreSQL 与受限角色的 PostgreSQL 上；v0.20.1 在 SQLite 与 PostgreSQL 上；v0.19.2 → v0.20.1 → 这一版连着升再退回。都过                                                                                                                                                     |
| 启动                                                                                                 | 守护进程载入 2,720 → 2,747 个文件（行数多千分之一点五），维护线程 1,461 → 1,459 个；转换器仍不在启动时载入；单二进制 175,135,730 → 175,102,706 字节；第二次启动到就绪的中位数 2.46 → 2.62 秒，首次 2.87 → 3.13 秒（各 8 次，单次在 1.6～4.9 秒之间，差别在摆动之内）；处理器时间 4.0 秒不变；稳定后的常驻内存 381 → 385 MB，运行时回收日志里的堆一样大 |
| 全仓的静态检查                                                                                       | 类型、lint、格式、依赖、分片名单、schema 历史、发布登记：都过                                                                                                                                                                                                                                                                                          |

集中验证里查出本人两处差错：平台事件入口的挂载对一个已经选定的零件又问了一次“有没有”（`rfc431` 不许，改成装配时定）；一个被整份锁住的文件里我改了一行注释，没有登记（核对过，去掉那一行就回到原来的摘要）。

另有两处旧毛病，与搬动无关，这次一并修好：

- **PostgreSQL 上停统计的排空最多多等一秒**（§10 第 12 条）。发现它的是一条新用例：它把空闲的停顿设成不会结束，在 PostgreSQL 上就停不下来了。
- **两个测试文件的次序依赖**：`rfc370-m3-backup-http` 挂了托管专用的路由不还，同一个进程里排在它后面的 `rfc329-mcp-surface-guard` 就多看见几条。前者改用会还的助手。

用例有没有牙齿：

- 对着守卫种了 15 种真实的违反（循环、判断、查库、没登记的开关与定时器、反向取用、多排一次先后、转换器提前载入、线程入口写错……），全部变红。
- 对着两条后端接线手工种了 13 处，6 处没有变红：四处是因为那份名单什么也不决定（§12.2，已删）；一处真的没有用例，补上；一处由我没有列进去的文件看着。改完之后重新种，全部变红。
- 用工具在改到的 6,011 行（233 个文件）里种了 2,193 处：1,480 处有用例变红，566 处编译器拒绝，22 处与原来是同一个值。第一遍的 1,306 处里当场变红的是 1,077 处，没有变红的逐条看过，缺用例的都补上了；启动恢复的 `codeHostProbe` 漏交时编译得过也没有用例看得见，改成必填（§15）。
  最后剩 125 处：46 处在只有测试才走到的代码里（原来就有的磁盘缓存与故障注入），13 处只是给错误码加了尾巴、断言找的是其中一段，11 处是日志或报错里的说明，8 处是落盘与关描述符，4 处缺省就是同一份环境变量，3 处只有打包好的程序才走到，1 处由端到端用例看着，39 处去掉以后结果一样（两道判断说的是同一件事，或今天没有哪种输入走得到）。

### 12.6 既有的用例改了什么

改到 258 个既有的测试与共用的辅助文件，其中 166 个没有去掉或改动任何一行断言与标题，改的是 import、装配方式或夹具。删掉的四个文件，每一条都有接手的：

| 删掉的                                                                                   | 接手的                                                                                                          |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `lifecycle-grep-guard`、`scheduler-audit-s14-tasks-status-blind-write-inventory`         | `architecture/rfc739-direct-writes`：同样逐文件相等、同样要标记，表按类型认，换个变量名、从模式里取出来都认得   |
| `rfc202-source-locks`（锁“任务结束时关掉评审与反问”的接线文字）                          | `rfc739-ended-task-closes-its-gates`：真的取消一个停在评审与反问上的任务，看它们关上                            |
| `source-text-rfc066-pr-b-guards`（锁“每个隔离的工作树与提示词都知道全部仓库”的接线文字） | `rfc739-agents-in-several-repositories` 四例，与 `rfc243-call-workflow`、`rfc243-call-workgroup` 的两个仓库一档 |

断言的意思跟着设计变了的：

| 测试                                                                                                                                                              | 从                                                        | 到                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `architecture/rfc391-neutral-daemon-graph`                                                                                                                        | 应用里查步骤表的原句                                      | 由 `rfc739-provider-steps` 看行为                                                                                                 |
| `architecture/rfc389-maintenance-worker-root`、`rfc311-backup-worker-fallback`、`rfc338-maintenance-architecture`、`rfc457-services-platform-mechanisms`          | 线程入口那个三元式的原句                                  | `workerEntry({ compiled, source })` 的两个路径；`architecture/rfc739-worker-entries` 逐个核对两边的文件都在、单二进制打的就是这些 |
| `architecture/rfc395-r2-history`                                                                                                                                  | schema 头的来源读冻结清单、不造新版本                     | 同一条，对着头与它的来源两个文件                                                                                                  |
| `architecture/rfc724-workspace-prune-boundary`                                                                                                                    | 启动恢复与会话里那次清理的整段语句                        | 两处都经 task-execution 的命令；做什么由 `rfc739-boot-recoveries` 与 `rfc739-task-lifecycle-consumers` 看                         |
| `architecture/rfc393-cli-bootstrap-separation`、`architecture/rfc719-platform-business-vocabulary-boundary`、`rfc662-transport-neutral-error-categories-boundary` | 文件数 14、40、5                                          | 16、41、6                                                                                                                         |
| `architecture/rfc515-composition-assembly-only`                                                                                                                   | 只看 `daemonModules/`                                     | 看整个 `bootstrap/`                                                                                                               |
| `architecture/rfc629-ci-optimization-invariants`                                                                                                                  | `persistenceHead.ts` 没有写文件的 import 与导出           | 删掉：这个文件只剩一行装配，来源由 `rfc739-schema-head-source` 看                                                                 |
| `cli`、`cli-embedded-migrations`、`rfc346-system-operations-cli`                                                                                                  | `migrate` 的开库、关库、输出写在一个文件里的次序          | 库由 `openInstalledDatabase` 开、由 `closeAfter` 关；次序、退出码与输出由 `rfc739-migrate-command` 看；另加三条走真实命令行的报错 |
| `managed-worker-loops`、`rfc294-delivery-across-restart`                                                                                                          | 关闭的原因写 `done`、`canceled`                           | 走生产的消费者，写 `task-done`、`task-canceled`                                                                                   |
| `memory-distill-timeout-wiring`                                                                                                                                   | 装配里两处各自重读设置的原句                              | 改一次设置跑一轮，看这一轮用的是新值，逐项                                                                                        |
| `rfc122-clarify-directive-route`                                                                                                                                  | 路由文件里有 `requireTaskMember` 这个词（只在一句注释里） | 看得见任务却不参与的人：开关读得到，写被拒（403 `not-task-member`，什么也没写），成员写得进                                       |
| `rfc130-git-version-gate`、`rfc394-deployment-profile`、`rfc394-start-sequence`                                                                                   | 画像里探 git 的原句与次序                                 | 画像的主机检查第一项就是它；逐项跑，看先报哪一条                                                                                  |
| `rfc213-dev-startup-root-inverse`                                                                                                                                 | 与原启动根的出入有两处                                    | 只剩一处：声明的检查两边用同一个函数                                                                                              |
| `rfc244-alert-resolved-boot-wiring`                                                                                                                               | 会话里转发告警的原句                                      | 同一句，在它的新家                                                                                                                |
| `rfc349-runtime-registry-boot`                                                                                                                                    | 播种一次、失败报一次                                      | 另看用的是这次启动的配置；配置读不出时启动停下                                                                                    |
| `rfc349-sqlite-daemon-pausable-writers`                                                                                                                           | 任务的六个周期作业逐字对                                  | 会话其余的周期作业、自己起停的五个作业、托管专有的那一段也逐字对                                                                  |
| `rfc359-t7c-task-delete-recovery`、`module-contract-integration`、`rfc205-git-credential`、`rfc395-q1-clarify-history`                                            | 只看结果                                                  | 另看日志那一行，与“没有结果就不记”                                                                                                |
| `rfc238-mcp-runtime-test-service`                                                                                                                                 | 开机时收拾排队中的一次试跑                                | 守护进程的会话起它用的是另一个入口，两个入口各跑一遍，并看之后收得进新的试跑                                                      |
| `rfc310-digital-employee-os-worker`                                                                                                                               | 步数有上限                                                | 另看用完时说的那一句，与“来源先取完”的次序                                                                                        |
| `rfc345-demo-resource-catalog-seed`、`rfc370-installation-seed-completion`、`rfc395-demo-template-only`、`rfc474-entry-adapter-bootstrap-assembly`                | 演示内容的编排在装配根、参与方类型在 public               | 编排在 system-operations，类型不再出模块；次序与容错由 `rfc739-demo-content` 看                                                   |
| `rfc370-boot-execution-recovery-family`                                                                                                                           | 没给代码平台的探测时，收尾的入参里没有这一项              | 探测必填，没有这种情形（§15）；同一条改看四步的次序与最后一步的答案                                                               |
| `rfc370-manual-migration-bindings`                                                                                                                                | 标题说经真实命令行                                        | 标题只说它跑的那两件；真实命令行由 `rfc739-migrate-command` 与 `cli-embedded-migrations` 看                                       |
| `rfc370-purpose-root-selection`                                                                                                                                   | 装配根自己核对外接部署是否完整                            | 由模块自己的核对拒绝，码见 §10 第 1 条                                                                                            |
| `rfc370-root-background-bindings`、`rfc713-application-work-guard`、`rfc713-provider-switch-detached-work`                                                        | 五份句柄各自的原句                                        | 都交给共用的句柄；起停与错误由 `rfc739-started-job-handles` 看                                                                    |
| `rfc370-startup-lease-root-wiring`                                                                                                                                | 启动凭据在应用里造                                        | 由会话造、经 `recoveryProof` 交入                                                                                                 |
| `rfc395-production-source-manifest`、`rfc398-postgresql-provisioning`、`rfc395-restore-epoch-routing`、`rfc398-wal-sidecar-open`、`upgrade-rolling`               | 经装配根里的入口换库                                      | 同样的断言，对着 system-operations 的装配；恢复旧归档的一条另看收据存在哪里                                                       |
| `rfc474-entry-adapter-bootstrap-assembly`                                                                                                                         | 迁移报告先读行、后取时间，看原句                          | 跑一次看次序                                                                                                                      |
| `rfc616-process-insights`                                                                                                                                         | 设成手动时从不排队                                        | 没有设过的也一样，页面上说的是手动：缺省值由分析自己说，不由装配的人说                                                            |
| `rfc633-projection-jobs`                                                                                                                                          | 作业是两个数组                                            | 作业按成员取；另加“停下时一个循环在等、另一个还在找”一例（§10 第 12 条）                                                          |
| `rfc633-statistics-bootstrap-bindings`                                                                                                                            | 按名字找作业，找不到就抛                                  | 作业按成员取，没有“找不到”（§10 第 13 条）                                                                                        |
| `rfc633-statistics-consumers`                                                                                                                                     | 没有标记端口时收下不做事，两例                            | 删掉：端口必填，没有这种情形（§15）                                                                                               |
| `rfc656-table-owner-corrections-boundary`                                                                                                                         | 欠账不多于 87 条                                          | 一条都没有                                                                                                                        |
| `rfc668-realtime-topics-owner-instances-boundary`                                                                                                                 | 一个人上线到得了在线登记                                  | 两个人同一刻上线，合成一帧、按次序                                                                                                |
| `rfc712-application-work-guard`、`rfc714-provider-switch-after-freeze-guard`                                                                                      | 会话里那几行的原句                                        | 看它们交给谁；规则本身由 `rfc739-background-rounds` 看                                                                            |
| `rfc716-backup-readers`                                                                                                                                           | 归档的两种读法                                            | 另加数据库损坏时那段指引的全文                                                                                                    |
| `rfc737-development-automation-rules`、`rfc737-review-launch`                                                                                                     | 先接上中断的规划                                          | 数字员工先就绪，再接上；另一条只是记录的形状                                                                                      |
| `rfc737-recurring-loops`                                                                                                                                          | 两处带缘由的登记                                          | 三处；另加四组认法的反例                                                                                                          |

托管作业的收据写进平台的制品存储，`rfc395-v3-hosted-job` 原来没有问，补上。

`db migration trace` 的修复（§15 末尾）有自己的用例：两个新文件 `migration-trace-frozen-source`（重开旧库时要的是什么）、`migration-trace-grouped-rows`（两个引擎上真的升级过以后逐类问一遍）；`rfc395-v3-trace` 断言每条规则只问一次旧库；`rfc395-production-source-manifest` 在操作员升级以后追溯一次，不再说来历；`rfc395-restore-epoch-routing` 从旧归档恢复以后追溯，其中一个任务带五百零一个目录，要翻页才找得到；把安装目录改名以后再问一遍，答案逐字相同（§14 第三次检视）。

其余只是换了路径或名字：`architecture/rfc349-provider-cutover`、`architecture/rfc385-execution-generation-guard`、`architecture/rfc716-backup-publication-guards`、`rfc143-runtime-driver-capability`、`rfc144-merge-state-blind-write-inventory`（直写一半并入上面的守卫，标记与铸造一半留着）、`rfc223-pr5-boot-restore-wiring`、`rfc271-cli`、`rfc317-work-start-bind`、`rfc347-identity-access-runtime`、`rfc349-digital-employee-platform-tools-wiring`、`rfc349-postgresql-daemon-system-identity`、`rfc359-t7d-postgresql-skill-catalog-boot`、`rfc359-w3-t15-boot-step-parity`、`rfc370-archive-content-root-bindings`、`rfc370-task-deletion-root-bindings`、`rfc370-v4-durable-image-upgrade`、`rfc370-v9-maintenance-worker-entry`、`rfc382-daemon-task-execution-bundle`、`rfc395-epoch2-activation-wiring`、`rfc395-epoch2-boot-step-contract`、`rfc395-t19-migration-prep`、`rfc398-legacy-url-key`、`rfc468-node-run-mint-split`、`rfc472-auth-session-facade-retirement`、`rfc492-runtime-driver-family-in-runtime-management-boundary`、`rfc539-database-file-snapshots-boundary`、`rfc626-direct-single-pass`、`rfc704-ci-wave4-consolidation`、`skill-boot-verify`。

## 13. 设计门

2026-12-24，由本会话派生的只读 subagent 执行，只审功能；对着 `268a05a71` 审草稿。**结论：不通过，只需改文档，方案不用换。** 必须改 5 条、应改 11 条、可改 6 条。逐条对着源码复核过，全部属实，全部折入：

| 条             | 说的是什么                                                                                                              | 怎么处理                                                                                                   |
| -------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 门 1（必须改） | 读部署方式放进 platform 或 application，会撞上 总纲 §14 第 8 行自己的守卫                                               | D13、§5：归 system-operations 的 `infrastructure/`；自动升级只收算好的一个布尔值                           |
| 门 2（必须改） | §4.3 的差别表不全。按单机的写法合并，会关掉托管作业共用的连接；合并候选版本的名字，做到一半的托管作业换了镜像就接不下去 | §4.3 整节重写：逐格写明两边怎样、连接由谁关、哪条用例看着；统一成 `open(名字)` 一个口子；D6 写明名字不合并 |
| 门 3（必须改） | 做完之后 AC-1 仍不成立：四处归处自己就违反规则，另有约十处没有归处                                                      | D14 的 `hostChecks`；程序要用的三个函数写进已登记的文件里；新增 §2.8                                       |
| 门 4（必须改） | `finishedAt` 只加进“比较大小”的那张表，认不出它要认的那一处                                                             | §8.6：两张表与两处预筛都加，相减要求同一列，反例三条、正例一条                                             |
| 门 5（必须改） | 程序文件的规则照草稿写，启动程序本身就过不去                                                                            | D9、§8.2：点名豁免那一个函数；允许的开关逐个登记，实测只有三个设置与四个变量                               |
| 门 6           | 五份句柄合成一个，停止失败时的行为会变                                                                                  | §3：停失败了能再停；写进 §10                                                                               |
| 门 7           | `main.ts` 拿不到模块的装配，草稿说“只剩一个文件”做不到                                                                  | D5、§4.1：两个文件                                                                                         |
| 门 8           | 行为差异漏记：另一个错误码、日志的字段与组件名                                                                          | §10、§3、§12.1                                                                                             |
| 门 9           | 三份文档之间不一致；两条后端接线没有任务也没有验收标准                                                                  | 统一；AC-11 与 T9                                                                                          |
| 门 10          | “第一拍先恢复”照抄任务对账的写法，会漏掉停下再起的那一次                                                                | §2.3                                                                                                       |
| 门 11          | 平台事件的入口每个进程一个，发布者每个应用一套，不能在画像里绑定                                                        | §2.3                                                                                                       |
| 门 12          | 工作区的 owner 另有维护线程一个调用者，它不给能力快照                                                                   | §2.4                                                                                                       |
| 门 13          | MCP 诊断已经有一个 `start()`；30 秒的限制管第一次起来，也管关停                                                         | §3                                                                                                         |
| 门 14          | 两张表（维护零件、镜像助手）照草稿的形状写不出今天的检查                                                                | §6                                                                                                         |
| 门 15          | 搬过去的函数，类型没有落脚处                                                                                            | §2.1：只用共享类型的 `runs`；案例授权的合同进 `application/ports/`                                         |
| 门 16          | 几份点名文件的单子会安静地漏掉搬走的文件                                                                                | plan §3                                                                                                    |
| 门 17～22      | 数字与行号；两个函数查的次序；画像读取的次序；演示内容的容错；schema 头的缓存；定时器的认法                             | §1、§2.1、§2.4、§2.6、§6、§8.6                                                                             |

设计门还给了一份会因搬家变红、或会安静变成永远绿的测试名单，收在 plan §3。

**复看**（同日，对着 `ead25bda6`，同一位检视）：**通过，应改 6 条、可改 8 条，只改文档，方案不变**。22 条都折进去了，方向都对。逐条对着源码核过，全部属实：

| 条   | 说的是什么                                                                                                    | 怎么处理                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 复 1 | 逻辑合同与 schema 头放进同一个实例，两个文件会互相取用，`no-circular` 红                                      | §6：两个工厂，各在自己的文件里造                                                        |
| 复 2 | §4.3 漏了五样两边不同的：下一个目标、缺省的内容根、备份的产物去哪里找、来源怎样留着、安装的事实；另有两样较小 | §4.3 加六行；§4.1 写明它们落在 `infrastructure/local/` 与 `infrastructure/crewstation/` |
| 复 3 | `logsFailure` 的字段装不下错误自己的 `stack`；十四处的数与续跑作业的归属写得不准                              | §2.2、§2.3、§3、§6：另有一个带 `stack` 的函数                                           |
| 复 4 | plan §3 的名单还漏一批，其中九个用例要求的正是设计要拿掉的写法                                                | plan §3 分成“规则随设计改”“改路径或期望”“看最后怎么写”三组                              |
| 复 5 | “连接由谁关”：托管共用的是连接池，取出的连接照旧归还；单机有三处用完当场关                                    | §4.3                                                                                    |
| 复 6 | `deployment.ts` 还有两处“先取再调用”没有归处                                                                  | §2.8、§5                                                                                |

可改的 8 条也都折入：程序规则的认法（§8.2）、计划里相遇的文件（plan §2）、共用的是五样（proposal §2）、两处漏写的差异（§10 第 4、8 条）、“最近一次开的目标”取哪一种（§4.3）、维护零件的两样检查写在哪里（§6）、收尾任务是关闭时的参与者（§3）、几处数字与文字（§2.1、§6、§8.3）。

## 14. 实现门

由一名没有参与实现的只读 subagent 检视（`00a0aeb19` 对实现的当时版本），结论是“通过，有应修”，没有必须改的。它没有重跑我的用例了事，自己另做了一套对照，固定时钟与编号，让新旧两个程序并排跑：

- **换库**：SQLite、PostgreSQL 搬到 PostgreSQL、SQLite 搬到 PostgreSQL，手工、自动、回滚、错的入参；SQLite 上在 13 个点、带 PostgreSQL 时在 3 个点杀掉再接着跑；旧程序开头、新程序接着跑。行、文件、收据、打印的字全部对上。
- **托管作业**：对着假平台把九种动作走一遍，另有 17 种错的入参、杀掉再接、从平台下载旧备份恢复：每个请求连同正文的摘要、每个文件、四个数据库，逐字节相同。
- **命令行**：31 条命令各在八种家目录上当第一条跑，五条命令链，35 步只带命令行的二进制。
- **起停与交接**：连同经 HTTP 换引擎。
- 1,269 条没有改过的用例在 PostgreSQL 上（含全部预言用例）；对着守卫另种约 110 种违反；文档里的数字重数过；两个程序的全部文字、数字与日志调用逐条对过。

没有看的：浏览器用例、Linux 容器、整套 PostgreSQL、带前端的二进制、托管镜像。这几样在集中验证里跑（§12.5），托管镜像除外。

| 发现                                                                                                                                    | 处置                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 应修：在空目录上跑 `migration-report`，会建出目录、写一份缺省的 `config.json`、说一句“没有配置，写入缺省值”，再给同样的拒绝；从前只拒绝 | 配置改成要用时才读，先看有没有装过的库。没有装过、配置坏了、装过这三种情形与从前逐字相同，有用例 |
| 应修：它种下的 223 处故障，72 处没有用例变红，多是接线（谁拿到哪个零件）                                                                | 补用例，或去掉不起作用的判断；归到 §12.5 一起数                                                  |
| 小处：两份文档各一句、一处注释不准                                                                                                      | 改了                                                                                             |
| 守卫漏认的几种写法                                                                                                                      | 补上，各有反例；仍看不见的写在规则里（§8.1）                                                     |

实现门之后又改了两样：与总纲 C17、C18 的对账（§15），以及 `db migration trace` 的修复。同一位检视者只看这两样，又看了一次，结论仍是“通过，有应修”。改成必填的成员没有带来行为变化，托管作业的九种动作没有一种会走到追溯。它指出的与处置：

| 发现                                                             | 处置                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 新用例没有登记进“写死引擎的用例”账本，守卫红                     | 已登记                                                                                                                                                                                                                                                          |
| 操作员自己升级、旧库生在 PostgreSQL 的，追溯时仍要把来历再说一遍 | 不再问；用例走真实的升级                                                                                                                                                                                                                                        |
| 四处文字不准，一处代码还按“是文件，否则就是 PostgreSQL”取引擎    | 文字改了，代码改成查表                                                                                                                                                                                                                                          |
| 五个仍可以不给的成员没有说明理由                                 | 收据存在哪里、旧的归档、拒绝时报的名字、暂停的原因改成要写明；起停作业的 `attach` 与镜像助手的中止信号列进 §15 的表                                                                                                                                             |
| 先前剩下的 38 处故障，27 处已经有用例或已不存在，11 处仍没有     | 首次打开草稿库的函数从来没有人调用，删掉；再开的那个与结果文件的临时名字有用例了；统计标记的第二次唤醒只在 PostgreSQL 上起作用，那边有用例；另外七处：一处要终端断开才出现（`EIO`），一处是日志文字（与改动前逐条比过），两处漏写已经编译不过，三处没有实际差别 |

处置时又带出两件事：托管作业的收据存在哪里从来没有用例看着，补上；追溯按任务数反复打开旧库（§15 末尾），修掉。

合并主线的 RFC-731 之后又看了第三次，范围是上一次之后的全部改动：合并、追溯的两处修正、草稿库的打开、日期目录的辅助函数。结论仍是“通过，有应修”，两条都小：

| 发现                                                                                                           | 处置                                                                                       |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 从旧归档恢复过的安装，把安装目录改名之后再追溯，会答“找不到文件”：我以为找路径的那几段只为托管作业而写，删掉了 | 改用换库各步骤找“当时记下的路径”的同一套函数；恢复的用例里加上“改名之后再问，答案逐字相同” |
| 只有装配写错才会出现的内部错误，少写了一个（`postgresql-scratch-reopen-required`）                             | §10 第 13 条补上                                                                           |
| 它种的 32 处故障，4 处没有用例变红（其中两处在今天的数据上没有差别，两处不在这次的改动里）                     | 四处都补了用例                                                                             |

它确认了合并没有丢掉主线的东西：导读的接口 30 个回答与主线相同，真的进程里没跑完的导读在下次启动时了结。追溯在 SQLite 上三种来历各问 594 个问题，PostgreSQL 上问 20 个，再加两份旧归档，与修正之前相同，只有从前被拒的三个如今有了回答。

第四次看上表的处置，与启动恢复、托管恢复的两处必填。结论：**通过**，没有要改的。它在改了名的安装上又问了 594 个问题，没有一个被拒。两条可选的意见都收了：

- §4.3 说“改过名照样找得到”，只对从旧归档恢复过的安装成立，那句话改准。原地升级过的安装改名之后，要重读内容文件的那种行仍按旧路径去找，与改动之前一样；查下去才知道恢复备份也受影响，单独一笔修好，由第五次检视看过。
- “没有分组的单元要跳过”那条用例，存储把这种单元排在最后，提前停下也看不出；反过来再问一遍，就看得出了。

第五次只看那一笔：换库的日志记的是当时的绝对路径，安装搬家或复制之后，凡是取用这些路径的地方都换算到今天的安装目录。它在真的升级过的安装上试了改名与复制，外加末尾带斜杠、软链、相对路径、搬进自己的子目录等十一种写法；改名的与复制的各问 638 个问题，没有一个被拒，答案与没有搬过的相同，原安装的文件不动。结论“通过，有应修”：

| 发现                                                                                                                                                           | 处置                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 恢复旧备份要换掉技能目录与配置，记下的三条路径没有换算：在副本里回滚，换回去的是原安装的技能；改了名的安装回滚报成功，自己的技能却没有换回来。从前的程序也这样 | 同一笔修好；搬走与复制、替换与还原各有用例                             |
| 自动升级停在计划之后、备份之前，安装改了名就接不上（`switch-backup-content-missing`），只能弃掉重来；在副本里抄的是原安装的技能                                | 留着的内容清单第一项就是当时列它的目录，交给备份之前换成今天的；有用例 |
| 它种的 21 处故障，4 处没有用例变红：冻结旧库时取哪条路径、规则的两个边角、托管作业的那一支                                                                     | 前三处补了用例；最后一处没有差别，两条规则在托管作业上算出同一个目录   |

它从第一版看起，接着看完第二版。第一版让守护进程启动时收尾的那一步去取换库程序里的函数，整套换库程序因此进了守护进程的载入图，四条休眠守卫当场变红；规则随后拆成平台与领域层的两个小文件。

第六次看上表的处置，结论**通过**。它把那两条发现的试验重做：搬走、复制、旧位置上另有一个安装，三种情形下恢复、回滚、接着升级都对，别的安装一个文件没有动；没有搬过的安装与从前一样。另种 13 处故障，12 处变红，剩下的一处（还原时不倒序）没有差别。留下的一条提示也收了：恢复旧备份时可以用 `--content-root` 指向安装自己，那条路径原来不跟着走；现在由备份摊开的位置算出当时的安装目录，有用例。

之后的复验又抓到一处：没有搬过的安装，清单也另做了一个对象，而 RFC-626 要求计划步列出的那一个原样交给备份（参考库的清单有 170 MB）。现在没有搬过就原样交出去。

第七次只读，看第六次之后添的这几行，与同一次推送里两份录制套件的改法。结论**通过**：三种情形得到的目录都对；清单原样交出去，对搬过的安装没有影响；录制没有少录什么，成批抄的行与逐个写的没有一列不同。它指出两句文字不准（本节说第六次“全部重做”了试验，其实是那两条发现的；录制助手里的一句注释），都改了。

## 15. 与总纲 C17、C18 的对账

这两条规则在本 RFC 动工之后才写进总纲（`b79b6f4d0`），适用范围里写着：进行中的 RFC 收口之前对一遍。对完的结果：

**C17（按闭集取值分支）**：换库程序里按来源种类、目标种类分支的地方写成穷尽的 `switch`，旧库放在哪里、目标的位置归哪个引擎、收据存在哪里，各查一张列全的表（`epochSwitchInstallation.ts`、`targetGeneration.ts`）；往闭集里加一个取值，没有写到的地方编译不过。剩下的只问“是不是某一种”：主机检查只管 Claude，目录只跟着 PostgreSQL 目标走，没有草稿库只拦 PostgreSQL 来源；
读部署方式时，没设就是单机，两个认得的值之外一律拒绝。自动升级那一处例外：写错的值当作手动，只是不自动升级，不拒绝（`system-operations/infrastructure/deploymentMode.ts` 的 `offersAutomaticUpgrade`，RFC-398 起就是这样）。

**C18（新增的成员默认必填）**：本 RFC 新增或改过形状的装配入参与端口成员都改成必填，没有的写 `null`：换库装配的自动升级、目标的裁判、来源的监视与清单、旧备份的下载、平台的对象、收据存在哪里、密钥与安装目录、领到的库往哪里登记、停下之后等谁，任务一侧的统计标记、删除时的统计、是不是生产任务。
启动恢复的 `codeHostProbe`（被打断的代码平台调用到底生效没有，向平台问一次）声明在本 RFC 原本没有动的文件里，也改成必填：交出它的是装配根，而种错时漏交它既编译得过，也没有用例看得见。没有配置平台的用例交一个“答不上来”的回答，与从前不给它是同一个结果。托管恢复的 `normalization` 也一样：从前漏交它，要到平台真的跑恢复作业时才报错。
`EpochSwitchDependencies`、`AutoUpgradeDependencies` 与转换端口是 RFC-395、398、626 留下的宽接口，成员仍是可选，好让用例只搭它要的那几样；但三处生产装配（单机、托管、自动升级的一轮）的返回类型是 `Stated<…>`：每个成员都要写到，不给的写 `undefined`，漏一个编译不过。测试才用的入口收进 `testSeams`。两个没有人用的可选参数删掉：`composeSystemOperations` 的 `dbPath`，以及首次打开草稿库的那个函数——再开用的那个一直先被取用，两个并成 `openScratchPostgresql`。

仍然可选的，与理由：

| 哪些                                                                                                                                                | 为什么                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 周期作业的 `beforeStart`、`runImmediately`、`finishRoundBeforeStop`，起停作业的 `attach`（RFC-349、737）                                            | 不写就是没有这一步，不是能力缺席；多数作业都没有                                                                                                       |
| `createDaemonProviderRuntimeSession` 的入参，安装探测的 `sourceExists` 与 `targetState`，数据库迁移的 `onBackgroundFailure`，人工门续跑的 `onError` | 声明在本 RFC 没有动的文件里，按总纲 plan §9.2“改到带可选依赖的端口或运行选项的文件”一行，随各自下一次改动改                                            |
| 设置里本来可以没有的值（`defaultRuntime` 一类）、数据字段、操作员的 `retry`、带缺省的参数、镜像助手的中止信号、`testSeams`                          | 没有就是一个明确的意思，或规则点名不管                                                                                                                 |
| `artifactVerifier`                                                                                                                                  | 核对备份归档的那一件。`restore` 命令给，辨认备份的格式与恢复共用一个，归档只读一遍；服务启动与 `backup` 命令不给，恢复那一侧自己造一个，核对的内容相同 |
| `commandEnvironment`                                                                                                                                | 托管的维护线程不给：它不跑要凭据的 git 命令                                                                                                            |
| `maintenanceStatus`                                                                                                                                 | 生产里总是给，只有测试造的应用不给，那时状态页答“没有组装”。动工之前就有的旧成员，按总纲 plan §9.2 的同一行，随下一次改到它的文件时改成必填            |

**总纲的第三次独立对账又找到的**（2026-12-25，[review-2026-12-25.md](../RFC-294-backend-layered-target-architecture/review-2026-12-25.md) 发现 2、6），收口之前改掉：

- 托管维护线程从本机的装配模块取哪几族部件，是手抄的 11 个名字；少写一个，那一族就改用单机的做法或者没有，谁也不会说。现在是一张按工厂返回类型列全的表，漏一个编译不过。
- 五个谁也不给的可选成员删掉：事件中心一拍的 `runOnePublication`，本机操作的 `repositoryBackupPreparation`，会话核心的 `identityId` 与 `now`，托管事件入口的 `now`。
- 生产里处处都给、却仍写成可选的四个旧成员改成必填：源头终止的 `finalizeWithoutDriver`（漏交它，回执一字不差，工作区却要等后台下一轮才收尾），运行观测的 `writable`，事实变化的 `processFactChanges`（四处），员工工作区的 `publicationTransport`。

**对这几笔的复看再找到的**（同一天，同一份记录 §0），也在收口之前改掉：

- `processFactChanges` 只改到了应用那一层，再往里交的几跳仍可选：漏交时没有报错，页面上的统计悄悄不动。种下三处漏交，相关的 590、526、526 条用例一条都不红。任务与反问、员工、群组房间、超限取消、调用记录、操作记录沿途共十二处改成必填；只读的一处与不看统计的用例写明 `NO_PROCESS_FACT_CHANGES`。
  编译管不到的几处有断言：任务与反问在装配处接上的两行，任务的删除与归档交给统计的两半（`rfc633-statistics-bootstrap-bindings`），员工审批那一跳（`rfc664-employee-workspace-repository-location-boundary`）。
- 查表的扫描（`tests/helpers/tableStatements.ts`）多认三种写法：写成文字的语句（逐行拼接、带引号、插入时顺带改写的都算），平台的插入函数换个名字留着，资源目录里漏登记的两张表。头一种找出六处从前哪份清单都没有的改写（清理工作区时给任务记的两个时刻，不碰状态）。仍看不见的写在扫描的开头；`UPDATE OR IGNORE 表 SET …` 也看不见，今天的源码里没有这种写法。
- 它的三种误报改掉：两个模块起了同一个别名，别名写在常量里，`Set.delete(表)`。
- 仍旧可选的还有候选交付的 `publicationTransport`：远端工作卷自己带着发布的凭据，用不上它；本机的两处装配少交它，`rfc321-repository-publication-ratchet` 与 `rfc383-daemon-employee-automation-bundles` 会红。

对账时顺手查清 `db migration trace` 的一个旧毛病，不算本 RFC 的差异，单独一笔修好。有的行要重新读旧库才答得出：随任务成组转换的行要到旧库里找，收据说不出去向的行要照样再转换一次。

- 重读时没有带上那次运行自己用过的归档与启动事实。自动升级之后，PostgreSQL 来源的这两种行都答 `v3-postgresql-archive-required`，SQLite 来源要再转换一次的行都答缺启动事实（`v2-boot-skill-fact-missing` 一类）。这种行每个旧安装里至少有一行（`employee_os_writer_state`）；旧库里只要有一处引用指向已经删掉的行，升级收尾时清过它，转换过的行就几乎都是这种。
- 操作员自己跑的换库，旧库生在 PostgreSQL 的，追溯时要把 `AGENT_WORKFLOW_SOURCE_BORN_ON_POSTGRESQL=1` 再说一遍；现在不问第二遍。
- 找一行随哪个任务转换，从前把旧库按任务数重新打开那么多次：50 个任务要 7 秒，200 个要 31 秒，501 个 75 秒还没有答完；现在一条规则只打开一次，501 个任务是 0.3 秒。

修好之后，拿一份有 57 张表、381 行的 v0.19.2 家目录真的升级一次，再逐行问过去，全部答得出；检视者另用一份 198 张表都有行的，每张表问一行，也都答得出。

## 16. 架构演进与留下的债

- **本 RFC 承担的一步**：总纲 design §3 的 bootstrap 一行第一次有守卫；§10 的“一个工厂图、入口不写判断”从 `modules/*/composition` 推到整个装配根；换库的程序回到它的 owner。
- **没有新增 facade、跨模块依赖的方向不变**：评审交接落在 development-automation，它已经取 digital-employee 的公开合同；memory 取评审运行仍经它自己声明的端口，签名里只有共享类型；system-operations 不取任何别的模块，材料由装配交入。
- **留下的**：`runNode` 的篇幅（总纲 §5.6）；§9 表里写明归处的各项。

## 17. 上库

2026-12-25，六个提交一次推送。每个提交自己过类型检查；最后一棵树与测过的逐字节相同。

| 提交        | 内容                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------- |
| `ff7a565b8` | 本 RFC                                                                                   |
| `0aed21178` | `db migration trace` 的修复（§15 末尾）                                                  |
| `6e482a39f` | 重启场景的测试助手：失去执行权的旧服务不再写库，与托管部署一致                           |
| `cb79a727d` | 总纲 design §3.1 的虚线边与代码对齐（总纲 plan §9.1 第 1 项）                            |
| `715bf91e6` | 自动升级过的安装搬家或复制之后，换库的记录到今天的目录里找文件（§14 第四次检视带出来的） |
| `bea8fd8be` | RFC-738 与 RFC-694 的录制用例不受机器快慢影响，只动用例                                  |

CI：`bea8fd8be`（六个提交里最后一个）的主 CI run 51802040942，27 格通过、3 格按设计跳过；端到端在 Linux、Windows、macOS 上都跑到。同一提交触发的 Windows 平台 51802040924、git 协议 51802040986、OpenCode 集成 51802040905、维护浸泡 51802040926 都通过。推送前跑过的见 §12.5。

落地后的第一轮夜跑（同样记在总纲 plan §1.2 与 §5）：后端全量 51803435651，18 个作业过 17 个，唯一的红是 `rfc602-code-history-index-upgrade` 的一例升级到了它自己的 60 秒上限，与本 RFC 无关（`docs/audit-backlog.md`）；端到端全量 51804232460 通过；发布升级 51803102893 在 Linux 与 macOS 上通过，Windows 照旧因浅克隆红（原因已由 `c0443c3c0` 修掉，之后的 51837220055 上 16 组全过）；macOS 后端 51805554006（`5db8247e9`）六个分片全部通过。
