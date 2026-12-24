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
| D13  | 读部署方式归 system-operations 的 `infrastructure/`，`selectDeployment` 仍是唯一的调用者；自动升级的一轮只收一个算好的 `standalone`                                                                                             | 部署分支的守卫（§14 第 8 行，上限 0）不许 platform 与各模块的 domain、application、inbound、public 出现部署方式的判断，读环境变量本来就是 infrastructure 的事                                    |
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
`requireCollaborationTaskMember` 与 RFC-731 要改的是同一处：那份 RFC 落地时直接用它。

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

随之改成必填的有三样：`dbPath`、`digitalEmployeeTypePackageDriftPolicy` 与上面的 `recoveryProof`。两样照旧可选，都有理由：`testSeams` 是总纲 design §10.2 写明的测试入口，`rfc392-unified-test-entry` 不许会话给它；`maintenanceStatus` 不给时由路由自己答“没有在维护”，那是产品的行为。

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
  application/epochSwitch/
    hostedJob.ts            # 托管作业：读环境变量 → 九种动作之一 → 一行 PLAN 或 RECEIPT
    automaticSession.ts     # 自动升级的一轮：占锁 → 判配置 → 开库 → 升级 → 收尾
    （已有：application、autoUpgrade、planner、runner、session、completion、rollback、restore、status、trace）
  infrastructure/epochSwitch/
    switchDatabases.ts      # 按名字开一个 PostgreSQL 库，并知道用完由谁关：单机一种、托管一种
    targetCatalogs.ts       # 目录按服务器大版本取，算一次
    sourceAccess.ts         # 取数：来源、草稿库、受支持来源的清单
    postgresqlTargets.ts    # 开目标库与开前检查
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
bootstrap/
  conversionRules.ts        # 收集这一版的转换材料（已有，多交出一个 composeEpochSwitchMaterial）
  epochSwitchProgram.ts     # 把材料交给上面的装配，换回做好的命令，给 main.ts 与 deployment.ts 动态取
```

文件名以实现为准；与已有的 `sourceAdapter.ts`、`targetGeneration.ts`、`installationProbe.ts` 职责相同的，直接并进去，不另开文件。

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
| 查目标空不空                   | 只看库本身；给的必须是 PostgreSQL 目标（`postgresql-target-location-required`）                                                                                                 | 同一个检查；查作业自己的目标时，里面只有自己的日志表、表里只有本次作业的行，也算空；没写位置就是作业自己的目标                                                                | 同“目标”                                                                                                         | `rfc395-v3-postgresql-target-preflight`、`rfc395-v3-hosted-job:361`；新：例外的两面                 |
| 目标的目录                     | 按最近一次开的目标的大版本取，算一次；“开”指目标端口自己的打开与开前检查，读状态不算；一个也没开过时答 `v3-target-profile-missing`；没有这个大版本时答 `v3-catalog-unavailable` | 同左，没开过时用作业自己的目标                                                                                                                                                | 同“目标”                                                                                                         | 新                                                                                                  |
| 目标里这一代的状态             | SQLite 文件或 PostgreSQL                                                                                                                                                        | 只认 PostgreSQL（`v3-hosted-target-provider`）                                                                                                                                | 同“目标”                                                                                                         | 新                                                                                                  |
| 没有草稿库                     | SQLite 来源用打包好的清单，一次组装里只读一次，读坏了下次再读；PostgreSQL 来源拒绝（`v3-scratch-required`）                                                                     | 同左；今天每次取数都重新读一遍，改成与单机一样只读一次（§10 第 8 条）                                                                                                         | —                                                                                                                | `rfc626-source-error-text`、`rfc626-source-precheck`、`rfc395-v3-plan-approval`；新：托管也只读一次 |
| 有草稿库                       | 清单编译一次，存在操作的日志目录                                                                                                                                                | 同左，存在平台的产物接口                                                                                                                                                      | 开它的函数关，两边一样                                                                                           | 已有                                                                                                |
| 旧档案                         | 从日志里的旧指针找；自动升级时没有也可以                                                                                                                                        | 只认“生在 PostgreSQL”                                                                                                                                                         | —                                                                                                                | 新：四种情形                                                                                        |
| 候选版本的名字                 | 给了就用；否则 `AGENT_WORKFLOW_BUILD`；再否则 `rfc395-epoch2-candidate`。自动升级给的是构建号、版本号或程序版本                                                                 | 给了就用；否则恒为 `rfc395-epoch2-hosted-candidate`                                                                                                                           | —                                                                                                                | 新：把这几个名字锁住（D6）                                                                          |
| 旧备份                         | 解在操作目录                                                                                                                                                                    | 先从平台下载，解在其下的 `unpacked/`                                                                                                                                          | —                                                                                                                | 新                                                                                                  |
| 内容清单                       | 自动升级时把计划的清单直接交给执行                                                                                                                                              | 认得平台的对象                                                                                                                                                                | —                                                                                                                | 已有                                                                                                |
| 下一个目标                     | 自动升级交入的草稿库；手工的没有                                                                                                                                                | 读 `CS_DATABASE_MIGRATION_NEXT_TARGET_URL_ENV`。没给：转换开始之后拒绝（`v3-new-run-target-required`），之前沿用当前目标。之后再查一次空不空（`v3-new-run-target-not-empty`） | 同“目标”                                                                                                         | 新                                                                                                  |
| 缺省的内容根                   | 安装目录；不认平台的对象（`objects: 'none'`）；运行目录齐全                                                                                                                     | 作业目录下的 `content`；`objects: 'crewstation'`；运行目录不齐。计划靠 `objects` 记下是哪种部署，也靠它决定旧备份从哪里读                                                     | —                                                                                                                | 新                                                                                                  |
| 备份的产物去哪里找             | 在日志里找是哪次操作做的，找不到就拒绝（`v3-backup-operation-missing`）                                                                                                         | 就是本次作业                                                                                                                                                                  | —                                                                                                                | 新                                                                                                  |
| 来源怎样留着                   | 由 `createEpochSourceRetention` 逐样留下                                                                                                                                        | 只答一个名字：备份的产物，或 `crewstation:source`                                                                                                                             | —                                                                                                                | 新                                                                                                  |
| 安装的事实                     | 读启动记录、指针与日志                                                                                                                                                          | 固定的一份：PostgreSQL，来源存在，没有做到一半的操作                                                                                                                          | —                                                                                                                | 新                                                                                                  |
| 目标文件的根、操作日志         | 安装目录；日志是文件                                                                                                                                                            | 作业目录；日志是目标库里的表                                                                                                                                                  | —                                                                                                                | 已有                                                                                                |

只有单机有的：开始前的只读检查（`precheck`）、空表的证明、换下的文件怎样放回、有没了结的恢复时拒绝、会话锁与记录、保留的库、断点、转换的 `prepare` 与 `references`、一次完成（`direct`）与中途回收内存、来源监视、测试用的清单缓存。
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

| 今天                                                                                                                                                | 之后                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workspaceTaskImage.ts` 的命令循环、参数核对、结果文件原子写入                                                                                      | `platform/crewstation/workspaceHelper.ts`，在已有的 `workspaceProtocol.ts` 旁。它收一张“操作 → 函数”的表、一个开始前要做的事（把 git 凭据写进环境）、一个“表里都没有时交给谁”（工作区操作的执行者）。`bootstrap/workspaceTaskImage.ts` 只剩这三样，每个操作一行，参数的次序各自在行里摆好；19 个测试文件点名的 `executeWorkspaceTaskImageOperation` 仍从这里交出                                                                                                                                                                           |
| `maintenanceWorkerEffects.ts` 按家族挑零件的 `switch`                                                                                               | `platform/background/maintenanceWorkerEffects.ts`（检查方法的函数已经在那里）：`createMaintenanceWorkerEffectsSelector({ families, notTogether })`。`families` 是“家族 → 检查函数”的表，放函数而不是方法名单，因为三个家族查的不止方法：`workspaceMaintenance` 有三个子对象，`taskArchive` 另查三个目录（`effectTexts`）。`resourcePackageRecovery` 与它的 `Content` 不能同时选，写在 `notTogether` 里，照旧在看任何一个家族之前就判。空表、重复、两个同时选，照旧答 `-invalid-selection`；其余的码与文字不变。表与类型仍写在 `bootstrap/` |
| `persistenceHead.ts` 的六处与 `persistenceSchema.ts` 的一处“算一次”                                                                                 | `platform/persistence/schema/schemaHeadSource.ts` 的两个工厂：`createSchemaHeadSource({ files, metaTables })` 与 `createLogicalContractSource(schema)`；历史里最后一个版本与单独取的头仍是同一个对象。两个文件各造自己的一个，不合成一个：`persistenceSchema.ts` 本来就取 `persistenceHead.ts`，逻辑合同又要用 schema 才算得出，放在一起会绕成环。做成模块里的变量会占单例例外的名额，那份名单（193）已经用满                                                                                                                              |
| 三处 `typeof AW_COMPILED_BUILD` 选线程入口的路径（`maintenanceWorkerEntries.ts`、`statisticsReadWorkerPath.ts`、`crewstationMaintenance.ts:69-75`） | `platform/execution/workerEntry.ts`。`new URL('./x.ts', import.meta.url)` 仍写在各自的文件里：打包脚本与 `rfc393-cli-bootstrap-separation` 都按这个样子认入口。platform 里另外两处同样的写法（`sqliteLogicalSourceWorkerSupervisor.ts:41`、`sqlite/systemProviderBackup.ts:18`）一并改用它                                                                                                                                                                                                                                                 |
| `managedProcessOutputProbe.ts`（只有端到端的构建才用的核对）                                                                                        | `platform/execution/local/`，它只用 platform 的受管进程                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `platform/persistence/migration/errorText.ts`（九个源文件与两个用例在用）                                                                           | `platform/errors/errorText.ts`，`platform/content/migration/convert.ts` 的两处（`:55` 私有的一份、`:416` 又写了一遍的）并掉；本 RFC 改到的 `error instanceof Error ? error.message : String(error)` 都用它                                                                                                                                                                                                                                                                                                                                 |
| 两份“往 stderr 写一行，父进程走了就算了”，两份不容错的                                                                                              | `platform/logging/stderrLine.ts` 的两个函数，各用各的                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 新的几个小函数                                                                                                                                      | `platform/logging/logsFailure.ts`：`logsFailure(log, 级别, 文字, 字段?)`，与另带错误 `stack` 的 `logsFailureWithStack(log, 级别, 文字)`；`platform/contracts/closing.ts`：`closeOnFailure(资源, 造)`、`closeAfter(资源, 用)`、`settleBoth(甲, 乙)`                                                                                                                                                                                                                                                                                         |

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

`scheduler-audit-s14-tasks-status-blind-write-inventory` 与 `lifecycle-grep-guard` 改成用类型检查器认 `update(x)` 的 `x` 是哪张表：表的类型里带着表名，换别名、由函数交出、用下标取都认得。今天按类型扫是 10 处与 6 处，与两份清单逐文件相等。前一份进守卫登记表，归 `status-changes-go-through-the-state-machine`。

### 8.6 先后与定时器（发现 4、5）

- **按结束时间排**：`finishedAt` 加进守卫的两张表。只加进“比较大小”的那一张（`RUN_MOMENTS`）认不出 `runScope.ts:205`，那里写的是相减，要连 `START_TIME` 一起加；相减时要求两边是同一列，`finishedAt - startedAt` 是时长，照旧合法。预筛文件的两处正则也要认它，否则只写了 `finishedAt` 的文件根本不看。反例三条：比较、相减、一个只出现 `finishedAt` 的文件；正例一条：算时长。
  `engine/scope/runScope.ts` 的一处进 `NODE_RUN_ORDER_EXCEPTIONS`，理由写：问的是谁最后并回工作区，运行先写完成时间、之后才逐个合并；补提交按差异提交全部内容，记在哪一次名下不影响提交什么。不变量的文字随之改准：守卫认不出的仍是两处，认得而登记了理由的这一处另写。
- **自己重排的定时器**：`recurringLoops.ts` 多认两种写法：交进来的定时器上 `arm(毫秒, 函数)`，且那个函数会再走到自己这里（`trackUserPresence.ts:103` 的一次性批量不算）；同一个文件里把 `setTimeout` 包成另一个名字，一层或两层（`statisticsReadSupervisor.ts:123`、`:147`）。两处定时器（在线状态的宽限、统计读取线程的重启退避）进清单，`heldBy` 各写明由谁持有、随谁关闭；随换库程序搬进模块的两处也要有行。

### 8.7 上限落后看得见（发现 7）

`rfc376-structural-guards` 已经算出哪些计数低于上限，只打在作业日志里。改为在 GitHub 上运行时，按 `::warning` 的格式打一行，运行页的提示区就看得见；不变红。`rfc656-table-owner-corrections-boundary.test.ts:208` 的 87 改成“账本为空”。总纲 plan §0 第 10 条加一句：每次对账先量一遍全部上限。

## 9. 文字与归处

- **守卫的文字**（发现 3）：`module-layers-depend-inward`、总纲 design §3.2 与 RFC-736 D3 改成“公共入口里是合同：自己声明的类型与随合同的少数常量，或转出 domain 与 application 声明的东西”；`assemblyRules.ts` 开头补三种认不出的写法（函数直接返回一个比较、查表代替判断、导出的函数以 `prepare` / `select` 一类开头时里面的步骤不看）；
  `assemblyDefaults.ts` 补 `given || 名字` 与 `[given, 名字].find(Boolean)`；`recurringLoops.ts` 补 `for (; true; )` 与 `loop.arm()` 绕回；`rfc738` 的第 ④ 条补“缺省写成常量”“经另一个文件里名字中性的助手”；RFC-311 的名单补“语句分两处写”“表交给助手去读”。
- **`composition-only-assembles`** 的范围改成“各模块的 `composition`，以及 `bootstrap/` 除登记的生命周期程序之外的全部文件”；RFC-737 design 的 D4 与 `:440` 一行就地写明被本 RFC 改正；RFC-544 D1 同样。
- **余项的归处**（发现 2）：

  | 余项                                                                                                                                                              | 归处                                                                                                                       |
  | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
  | RFC-732 的五个产品问题                                                                                                                                            | 总纲 plan §5 的“等用户”行与 `STATE.md` 的待用户                                                                            |
  | RFC-735 §7 的产品行为：插件升级总是重装、记忆审批的“对比”不出现、`webhook` 起法没有人构造、每次扇出多查一次的两个字段                                             | `docs/audit-backlog.md`，各写现象、位置与要谁定                                                                            |
  | RFC-735 §7 的结构余项：205 个没有人传的可选成员、infrastructure 里不出声的 14 处缺省、`packages/shared` 没有读者的 173 个导出、登记表之外 134 个做守卫事的测试    | `docs/audit-backlog.md` 一条，写明随文件下一次改动，不另立 RFC：没有一样影响行为，普查的做法已经写在 RFC-735 里            |
  | 只由文字锁守着的接线：多仓库任务里跑代理（`source-text-rfc066-pr-b-guards`）、任务结束时关掉评审与反问（`rfc202-source-locks`）、任务房间的滚动与抽屉、编辑器只读 | 前两样在后端，本 RFC 补上走生产装配的用例（AC-11，T9）；后两样是界面，进 `docs/audit-backlog.md`，写明缺的是一条端到端用例 |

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

没有别的。下列各项专门核对过不变：启动步骤与作业的次序、周期与时限；停止时谁等谁；换库的步骤、回执与错误码；候选版本的名字；自动升级子进程的退出码与每行输出；托管作业读的环境变量与输出的两种行；维护线程里工作区请求键的写法。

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
- 任务停在评审与反问上时被取消：守护进程的事件泵走完之后，评审与反问都已关上，原因写明任务取消。
- 已有的文字锁中，只为了锁住接线而写的，改成断言行为；仍需要锁文字的改路径。

### 12.3 对照

改动前后各跑一遍、逐字节比：HTTP 与 WebSocket 的回答、命令行、归档（沿用 RFC-734～738 的工具），另加一份新的：从空目录启动、跑任务、中途杀掉、再启动恢复、停止，日志行去掉时间与编号之后的集合与次序。它走不到失败的分支，失败日志的文字与字段由 §12.1 看着。

### 12.4 集中验证

类型检查与静态检查；守卫全部；核心分片（SQLite）；迁移分片；PostgreSQL 的相关文件与两个引擎的预言用例；换库的全部用例与一次从 v0.20.1 的真实升级（两种数据库）；单二进制冒烟与载入的模块数；端到端核心集；Linux 容器里跑与平台有关的用例；自己种一轮违反，凡是没有红的补用例。

## 13. 设计门

2026-12-24，由本会话派生的只读 subagent 执行，只审功能；对着 `268a05a71` 审草稿。**结论：不通过，只需改文档，方案不用换。** 必须改 5 条、应改 11 条、可改 6 条。逐条对着源码复核过，全部属实，全部折入：

| 条             | 说的是什么                                                                                                              | 怎么处理                                                                                                   |
| -------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 门 1（必须改） | 读部署方式放进 platform 或 application，会撞上 §14 第 8 行自己的守卫                                                    | D13、§5：归 system-operations 的 `infrastructure/`；自动升级只收算好的一个布尔值                           |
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

## 14. 架构演进与留下的债

- **本 RFC 承担的一步**：总纲 design §3 的 bootstrap 一行第一次有守卫；§10 的“一个工厂图、入口不写判断”从 `modules/*/composition` 推到整个装配根；换库的程序回到它的 owner。
- **没有新增 facade、跨模块依赖的方向不变**：评审交接落在 development-automation，它已经取 digital-employee 的公开合同；memory 取评审运行仍经它自己声明的端口，签名里只有共享类型；system-operations 不取任何别的模块，材料由装配交入。
- **留下的**：`runNode` 的篇幅（总纲 §5.6）；§9 表里写明归处的各项；RFC-731。
