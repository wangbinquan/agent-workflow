# RFC-739 设计：装配根只装配

基线：main 的 `6e711b7f9`。“发现 n”指 [2026-12-24 对账](../RFC-294-backend-layered-target-architecture/review-2026-12-24.md)的新发现 n。路径省去 `packages/backend/src/`。

## 0. 裁定（按用户 2026-12-04 授权，可推翻）

| 编号 | 裁定                                                                                                                                                                            | 理由                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1   | 改代码，不改总纲的判据。RFC-737 的 D4（“`bootstrap/` 其余文件是程序本身，不算”）作废：那里只有 11 个文件真是程序，其余都是装配                                                  | 总纲 design §3 的 bootstrap 一行本来就禁止业务判断、查库与状态迁移；§10.1 说入口根“不写业务判断、不查 DB”。D4 是没有看见，不是有意留下              |
| D2   | 分界：**谁先启动、谁先停、停多久、换库时怎样交接、失败怎样退回**是程序，留在 `bootstrap/`，逐个登记；**给不给做、算不算、选哪一个、没有时怎样、做完记什么日志**归知道答案的模块 | 前者说的是进程，离开进程就没有意义；后者换一个入口照样成立，应当在有单元测试的层里                                                                  |
| D3   | “做完记什么日志”归做事的函数：它收一个 `log`，做了事才记。装配根交的是同一个记录器，日志的文字与组件名不变                                                                      | 今天二十几处“有结果才记一行”写在装配根里，每一处都要认得结果的形状。文字由同一个模块写，形状就不必外露                                              |
| D4   | 设计稿、观察项与案例的仓库归 development-automation（对账建议 digital-employee）                                                                                                | 设计稿的查询与文档命令就在它的 `application/graph-development/`；案例授权是 digital-employee 的公开合同，由装配交入，与设计稿自己的路由用的是同一份 |
| D5   | 换数据库格式的程序整套归 system-operations，`bootstrap/` 只交“这一版的转换材料”：当前 schema 与历史、schema 头与目录、各模块的转换贡献与只读探针                                | 步骤机、日志、规划、回滚早已在那里。外面这一圈留在装配根，只因为材料要跨模块收集；收集材料是装配，用材料不是                                        |
| D6   | 单机与托管共用的取数、草稿库、目录、归档与转换步骤合成一份，各自只写自己的那一点差别                                                                                            | 今天两份抄写，差别混在里面，看不出哪些是有意的                                                                                                      |
| D7   | 案例授权、外接部署的核对、任务成员的 403、本机错误的文字，凡是同一句话写了几遍的，留一份                                                                                        | 搬家时顺手并掉，否则搬完是第六份                                                                                                                    |
| D8   | 演示内容由 system-operations 决定“每个安装给一次”，内容由各自的模块给。RFC-544 D1 把它裁给 `bootstrap/`，本 RFC 改正                                                            | “给一次、失败不影响启动、记下给过了”是安装的规则；代理与工作流的样例归 resource-catalog，模板归 development-automation                              |
| D9   | 程序文件也不许有：SQL、编解码、领域错误、权限点；按设置分支只许登记的几个进程级设置                                                                                             | 程序文件不受装配规则管，若不另立一条，今天搬走的东西明天可以换个文件回来                                                                            |
| D10  | 端口从可选改成必填，测试自己带替身；只有测试才走的 `unstarted` 阶段里的启动块移进测试助手，生产的工厂图不留测试的步骤                                                           | 与 RFC-737 D6 同一条：漏接要在编译时发现                                                                                                            |
| D11  | 实测低于上限不让 CI 变红（RFC-484 的裁定不变），改为在 CI 的运行页上给一条提示，并写进收口对账的固定步骤                                                                        | 多个会话并行收紧同一项时，变红会让后到的一方无故失败；看不见才是问题                                                                                |
| D12  | `runNode`、205 个没有人传的选项等不在这里做，但每一样都要有归处                                                                                                                 | 总纲标 Done 之后不会再有人回来翻后继的 design                                                                                                       |

## 1. 怎么量的

- **装配规则**：把 `tests/architecture/assemblyRules.ts` 的 `assemblyFindings` 套到 `bootstrap/` 除 `daemonModules/` 之外的 71 个文件，共 814 处。

  | 哪些文件           | 文件 | 处数 | 主要是什么                                                     |
  | ------------------ | ---- | ---- | -------------------------------------------------------------- |
  | 生命周期程序       | 12   | 274  | 判断 159、抛错 34、多步 30、`try` 28、循环 16                  |
  | 换数据库格式的程序 | 7    | 307  | 判断 171、抛错 47、`try` 32、多步 24、编解码 12、文件与进程 10 |
  | 其余（应当是装配） | 22   | 233  | 判断 125、抛错 40、多步 23、编解码 15、`try` 14、循环 7        |
  | 本来就是 0         | 30   | 0    |                                                                |

  其余 22 个里最多的是 `daemonSession.ts` 53、`daemonApplication.ts` 38、`workspaceTaskImage.ts` 21、`commandBootstraps.ts` 18、`deployment.ts` 17、`migrate.ts` 15、`developmentPurposeRoot.ts` 12。

- **SQL**：十条，全部在换库的三个文件里。
- **交给模块的函数里有判断、抛错、多步的**：37 处，与上面重合，用来挑出“业务判断”。
- **缺省**（`rfc521` 的认法）：22 个装配文件里另有 50 处，要么随文件改掉，要么进登记。
- **常驻循环**（`rfc737-recurring-loops` 的认法）：`bootstrap/` 里 3 处，两处随换库程序搬走，一处是句柄的轮询循环本身。
- **执行链**：`modules/task-execution/engine/` 66 个文件，跨环的取用今天只有三种：node → kernel 9、wrapper → kernel 1、task → scope 1。

## 2. 业务判断归位

下表逐行：今天在哪里、是什么、归到哪里、装配根还剩什么。每一行都在接收它的那一层有单元测试（§12.1）。

### 2.1 评审检查与评审运行

| 今天（`bootstrap/daemonApplication.ts`）   | 是什么                                                                       | 之后                                                                                                                                                                                                        | 装配根剩下           |
| ------------------------------------------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `:696-700` `caseRepository`                | 案例 → 设计稿 → 文档里的仓库                                                 | development-automation `application/graph-development/reviewHandoffs.ts`：`createDesignReviewHandoffs({ queries, documents, caseAccess })`，交出 `caseRepository`、`designTargets`、`watchDestination` 三个 | 传这个对象的三个成员 |
| `:726-739` `designTargets`                 | 两个权限点；逐个案例问看不看得见                                             | 同上                                                                                                                                                                                                        | 同上                 |
| `:740-762` `watchDestination`              | 权限点；案例授权；按编号与标记找观察项；核对仓库；拼成目的地                 | 同上                                                                                                                                                                                                        | 同上                 |
| `:706-713` `delegated`                     | 给委托来的身份补上资源，没有身份时答 `null`                                  | task-execution `application/reviewRunLaunch.ts`：依赖里多一项 `resources`，补上由它做                                                                                                                       | 交身份查询与资源     |
| `:763-767` `commentOrigin`                 | 一条评语来自哪条需求：候选里第一个带案例的                                   | task-execution `application/reviewRuns.ts` 多交出一个 `commentOrigin(actor, taskId, repoId)`                                                                                                                | 传成员               |
| `:786-799` `target` / `method` / `prepare` | 从评审运行的回答里取一层；拼一次试跑的计划（编号、用途、预算、取目标与方法） | memory `application/reviewChecks.ts`：依赖改收 `runs: Pick<评审运行, 'target' \| 'method' \| 'plan' \| 'reconcile' \| 'visible' \| 'commentOrigin'>`，这五行由它自己做；`snapshot` 即 `runs.target`         | `runs: reviewRuns`   |
| `:805-806` `activeReviewer`                | 这个人是不是在用的账号                                                       | task-execution `application/workflowEvaluations.ts`：收 `activeUserIds`                                                                                                                                     | 传查询               |

- 五个可选端口改必填：`modules/memory/application/ports/reviewChecks.ts` 的 `designTargets`、`watchDestination`、`snapshot`，`reviewCheckSources.ts` 的 `commentOrigin`，`modules/task-execution/application/ports/reviewRuns.ts` 的 `caseRepository`。
  读它们的 `?.(…) ?? []` 一类写法随之去掉。`reviewCase?` 是同一族的第六个（`facts.reviewCase?.(…)`），一并必填。
- `caseAccess` 就是设计稿路由今天用的 `employeeCaseRouteAccess(runtime)`；检查的次序照旧：先读设计稿，再看权限点，再授权，授权失败的错误原样抛出。

### 2.2 记忆、洞察、协作

| 今天                                        | 是什么                                                   | 之后                                                                                                                                                                                                                         | 装配根剩下             |
| ------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `daemonApplication.ts:587-594`              | 读不到配置时用缺省的提炼策略                             | memory `application/distill/schedule.ts`：`createDistillPolicySource(configuration)`                                                                                                                                         | 交配置的读口           |
| `daemonSession.ts:597-611`                  | 提炼这一轮要不要做；用哪个 runtime、模型、来源上下文多大 | memory `application/distill/distillRound.ts`：`createMemoryDistillRound({ configuration, worker })` → `(signal) => Promise<void>`，写法同 integration 的 `createScheduledTaskRound`                                          | 作业的名字、周期、时限 |
| `daemonHttpComposition.ts:384-401`          | 谁能让它生成改动说明；不能时答哪个码                     | collaboration `application/queryEntries.ts`：`requireCollaborationTaskMember(context, { actor, taskId })`，由 `public/queries.ts` 转出。“不是成员”的 403 今天在四个路由文件里各写了一遍，一起取同一个 `requireTaskActorRole` | 传函数                 |
| `daemonHttpComposition.ts:612-620`          | 运行分析用哪个 runtime；没有设排程时是手动               | 前者：task-execution `infrastructure/processInsightGeneration.ts` 收配置的读口；后者：run-observability `application/process/insightAnalyses.ts` 自己读排程                                                                  | 交配置的读口           |
| `daemonHttpComposition.ts:622-627`          | 后台失败记到日志里的样子                                 | platform 的 `logsFailure`（§6）                                                                                                                                                                                              | 交记录器               |
| `daemonSession.ts:306-311`                  | 告警变化涉及哪些任务，空就不发                           | run-observability：`factChanges.alertsChanged(delta)` 自己取任务编号，空就不标                                                                                                                                               | 传函数                 |
| `daemonSession.ts:1049`、`:1061` 的两个转发 | 告警逐条发到任务列表；观测帧发给哪些人                   | 前者：task-execution 的告警帧（`relayLifecycleAlertDelta`）；后者：run-observability 决定对象                                                                                                                                | 传主题                 |

`requireCollaborationTaskMember` 与 RFC-731 要改的是同一处：那份 RFC 落地时直接用它。`reviewDecision.ts:248` 的 403 文字不同，留着。

### 2.3 后台的一拍

| 今天（`bootstrap/daemonSession.ts`） | 是什么                                                              | 之后                                                                                                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `:497-500`                           | 任务还在跑就不收它的工作区                                          | task-execution `application/taskLifecycleConsumers.ts`：收 `isTaskActive`，自己判                                                                                                                   |
| `:625-633`、`:651-655`               | 一拍跑满 32 步时记一条警告；32 是两个模块自己的缺省，这里又写了一遍 | digital-employee `application/osWorker.ts` 与 event-center `application/eventCenterWorker.ts` 收 `log`，步数用完时自己记。文字不变                                                                  |
| `:645-651`                           | 托管部署先把平台送来的事件取完，再跑事件中心                        | event-center 的一拍收 `sources`（托管一个，单机空表），先取完再跑；integration 的 `crewStationEventIngress` 在装配时就绑好发布者，取的时候不再给参数。event-center 不取 integration：来源由装配交入 |
| `:867-893`                           | 每次起来的第一拍先恢复案例，恢复成功才算做过                        | development-automation `application/missionWakeRounds.ts`：`startPeriod()` 与 `run()`，写法同任务对账的那一个                                                                                       |
| `:416-428`                           | 人机门续跑失败时记哪一条                                            | task-execution 的续跑作业收 `log`                                                                                                                                                                   |

### 2.4 部署的两份画像

| 今天                                                                         | 是什么                                                                  | 之后                                                                                                                                                                                      |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `crewstation.ts:99-122`                                                      | 托管画像的解码与“同一种 runtime 与模型不许配两次”；事件来源两个环境变量 | 画像：runtime-management `infrastructure/crewstation/`；事件来源：integration 的读取函数直接收环境变量的文字                                                                              |
| `:139-152`                                                                   | 能力快照的解码；平台不在时按“未知版本、没有画像”开机                    | runtime-management `infrastructure/crewstation/hostedCapabilities.ts`：`createHostedCapabilities(api)` 交出 `read()` 与 `initial()`                                                       |
| `:163-187`                                                                   | 草稿目录跟着哪个版本走（读到一次就记住）；任务镜像能不能换              | source-control `infrastructure/crewstation/`：工作区的 owner 收 `capabilities`                                                                                                            |
| `:115-116` 与 `crewstationMaintenance.ts` 的同一句                           | 对象存储的两个环境变量必填                                              | system-operations 的 `readCrewStationEnvironment` 里一份，两处文字的差别保留成参数                                                                                                        |
| `standalone.ts:241-287`                                                      | git 太旧就不启动；默认 runtime 是 claude-code 时先探一下，探不到只警告  | 各交一个检查：source-control `infrastructure/local/`（答拒绝启动的文字或 `null`）与 runtime-management `composition/`（只警告）。画像的 `probeHost` 依次跑这份检查表，第一句拒绝就停      |
| `crewstationMaintenance.ts` 的 `Configuration`、`databaseWrites`、失败时关库 | 线程配置的编解码；写库前的两道核对；做到一半失败时关掉连接              | 编解码与两道核对：system-operations `infrastructure/crewstation/`；关库：platform 的 `closeOnFailure`（§6）                                                                               |
| `developmentPurposeRoot.ts` 的 `assertPurposePair`                           | 外接的需求来源、流水线、审批装得齐不齐                                  | 删。integration 的 `assertDevelopmentAdapterBinding` 装配时就在做同一件事；给需求与流水线的绑定也带上 `staging`，三种用途查得一样全。文档写入器齐不齐由 development-automation 查（已有） |

### 2.5 启动

`daemonApplication.ts` 的二十几个启动步骤里，程序只管次序；每一步是一次调用，做了事由做事的函数记日志（D3）：

| 步骤                                                                         | 今天写在装配根里的                           | 之后                                                                                                                  |
| ---------------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `runtime-declarations`                                                       | 有没有建模的处置就记一行                     | runtime-management `verifyRuntimeDeclarations(log)`                                                                   |
| `runtime-registry`                                                           | 读配置、可恢复的失败记警告                   | runtime-management 的启动函数收 `configuration` 与 `log`                                                              |
| `git-credential-lease-cleanup`                                               | 清掉几个就记几个                             | source-control                                                                                                        |
| `task-delete-recovery`、`archive-recovery`、`workspace-maintenance-recovery` | 三种结果各看几个数，非零才记；归档的三个目录 | task-execution 三个恢复函数                                                                                           |
| `fusion-decision-recovery`、`fusion-resource-seed`                           | 动态取模块、非零才记                         | knowledge-evolution 的两个函数随它的装配静态交入                                                                      |
| `demo-seed`                                                                  | 动态取、挑完成标记、给过才记                 | §2.6                                                                                                                  |
| `employee-authoring-ready`                                                   | 先等员工就绪，再开图                         | `daemonModules/digitalEmployee.ts` 交出一个 `ready()`，两步写在 development-automation 的开图函数里（它收“员工就绪”） |
| `task-execution-recovery`                                                    | 没有启动租约就抛错；用租约与代做锁的凭据     | 凭据由程序交一个函数（`executionInitialization.ts` 旁），租约不在时由它抛错                                           |
| `observation-interrupt`、`webhook-delivery-recovery`                         | 非零才记                                     | run-observability、integration                                                                                        |
| `hosted-targeted-resume`                                                     | 有任务才续跑；熔断的两个设置                 | task-execution 的自动续跑：空表就不做，熔断设置从配置取                                                               |
| `resource-reverify`                                                          | 成功记一行，失败记警告再抛                   | resource-catalog 的开机核对                                                                                           |
| `bootstrap-admin-hint`                                                       | 还没有管理员就提示                           | identity-access                                                                                                       |

另外四处：`providerBootStep`（按数据库跳过步骤）进 `daemonLifecycleProgram.ts`，步骤表本来就在那里；反问历史初始化失败的警告进 collaboration 的 `initializeClarifyHistory(db, log)`；在线状态的 `[head, ...rest]`（`:482-491`）由 identity-access 只交非空表；
“托管部署必须用 PostgreSQL”今天在两处各写一遍（`daemonApplication.ts:368`、`daemonSession.ts:200`），合成 `deploymentProfile.ts` 旁的一个程序函数，两处照旧各叫一次（有用例分别锁着两处的次序）。

`daemonStart.ts:127-197` 的“数据库损坏时告诉用户怎么恢复”进 system-operations，与已有的 `schemaDriftGuidance` 并排：一个函数，答恢复指引或 `null`。

`unstarted` 阶段只有测试在用（`tests/rfc391-neutral-daemon-graph.test.ts`、`tests/helpers/providerHttpApplication.ts`）。它在工厂图里跑的一段启动（身份、事件目录、工具目录、等就绪、开图）移进测试助手；助手拿到的是同一张图的 `lifecycleSteps` 与模块，步骤与次序不变。

### 2.6 演示内容

`demoSeed.ts` 拆成三份：两个样例代理与两个样例工作流归 resource-catalog `application/`；能力模板归 development-automation（已有参与者）；“看标记、给、记下给过了、任何失败都不影响启动”归 system-operations `application/`，收一组 `offers`。标记的文件、编号、日志的文字不变。

### 2.7 本机的命令

| 今天（`commandBootstraps.ts`）                                              | 之后                                                                                                    |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `:199-227` 按用户名找本机身份：没有、停用、可用三种回答，可用时登记两份凭据 | identity-access `application/operationContext.ts`：`resolveLocalIdentity(username)`；登记由它收的函数做 |
| “本机操作者不可用”抛错                                                      | identity-access                                                                                         |
| 迁移报告要求已经装好一代数据库（写了两遍）                                  | system-operations 的报告读取函数                                                                        |
| 四处“造到一半失败就关库”“用完关库”                                          | platform 的 `closeOnFailure`、`closeAfter`（§6）                                                        |

## 3. 会话与作业

`daemonSession.ts` 剩下的 53 处里，除 §2 已列的，是三种重复的写法：

- **五份抄写的句柄**：`after-commit-event-pump`、`scheduled-backup`、`submodule-refresh`、`batch-import-gc`、`webhook-terminal-control` 各写一遍“记住起过没有、停一次、没停就排空要报错、停下来的那个 promise 留着给排空等”。
  合成 `daemonProviderRuntimeHandles.ts` 的 `createStartedDaemonRuntimeHandleFactory({ id, start, attach? })`：`start()` 答 `{ stop, awaitIdle? }`。停与排空仍是两段，次序与时限不变；没停就排空的错误码统一（proposal §4）。
- **十四处“失败时记一行”**：`logsFailure(log, 级别, 文字)`（§6）。文字逐条不变，由 §12.3 的日志对照看着。
- **四处小流程**：`review-experiments` 的一轮“两件都跑，报第一个失败”用 `settleBoth`；运行观测的作业按名字取（`Record`，投影那一个的 `wake` 不再可空）；停止时收尾任务只在关停时做，写成句柄的一个选项；`mcp-runtime-tests` 的启动与暂停改由 `mcps/runtimeDiagnostics.ts` 给 `start()` 与 `pause(reason)`，30 秒的上限只用于关停，归它自己定。

`fileSnapshotTrackerOf`、统计读库的“文件路径还是内存”改由 platform 与 run-observability 的读取者交出，装配根不再取会话的表。

## 4. 换数据库格式的程序

### 4.1 之后的样子

```
modules/system-operations/
  application/epochSwitch/
    hostedJob.ts            # 托管作业：读环境变量 → 九种动作之一 → 一行 PLAN 或 RECEIPT
    automaticSession.ts     # 自动升级的一轮：占锁 → 判配置 → 开库 → 升级 → 收尾
    （已有：application、autoUpgrade、planner、runner、session、completion、rollback、restore、status、trace）
  infrastructure/epochSwitch/
    targetCatalogs.ts       # 目录按服务器大版本取，算一次
    sourceAccess.ts         # 取数：来源、草稿库、受支持来源的清单；用完关掉开过的库
    postgresqlTargets.ts    # 开目标库与开前检查
    targetEvidence.ts       # 目标库里这一代的状态（两种数据库）
    sourceArchive.ts        # 旧迁移档案要不要、在哪里
    conversionSteps.ts      # 计划、试跑、转换、准备、引用
    emptyTables.ts          # 空表的证明
    conversionTrace.ts      # 逐行追踪的回放
    oldBackups.ts           # 解开旧备份
  infrastructure/local/     # 子进程、升级很久没有消息时的提示、恢复件是哪一代、升级用的草稿库、测试用的故障
  infrastructure/crewstation/
    epochSwitchTargets.ts   # 托管的目标库：只有自己那张日志表时也算空
    epochSwitchControl.ts   # 平台的控制接口：产物、冻结核对、激活、下载备份
  composition/epochMigration.ts   # 装配：本机一套、托管一套、命令一套
bootstrap/epochSwitchProgram.ts   # 只交这一版的转换材料，给 main.ts 与 deployment.ts 动态取
```

文件名以实现为准；与已有的 `sourceAdapter.ts`、`targetGeneration.ts`、`installationProbe.ts` 职责相同的，直接并进去，不另开文件。

转换材料是一个对象，成员就是今天从 `persistenceSchema`、`persistenceHead`、`conversionRules` 取的那几样：当前 schema 与逻辑合同、schema 历史、schema 头、各大版本的目录、各模块的转换贡献、只读探针，以及给一把仓库地址的钥匙就造出“开机升级环境”的函数。`conversionRules.ts` 收集各模块的贡献，是装配，留在 `bootstrap/`。

### 4.2 逐个文件

| 今天（`bootstrap/`）           | 行  | 归处                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------ | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `epochMigration.ts`            | 952 | `composeEpochTrace` → `conversionTrace.ts`；`loadSqliteSourceManifestWithOptionalTestCache` → `platform/persistence/migration/`（受支持来源的清单本来就在那里）；`composeLocalEpochSwitchDependencies` 里的闭包按上图拆成适配器，剩下的装配进 `composition/epochMigration.ts`；`epochSourceArchiveInput` 与“从日志里的旧指针找档案” → `sourceArchive.ts`；`epochConversionInput` → `conversionSteps.ts` |
| `epochMigrationHosted.ts`      | 629 | `parseHostedEpochJob`、`executeHostedJob` 与三个入口 → `application/epochSwitch/hostedJob.ts`；`composeHostedEpochSwitch` 里的取数、目录、归档、转换步骤改用上面那一份，目标库的特例 → `infrastructure/crewstation/epochSwitchTargets.ts`，装配 → `composition/epochMigration.ts`                                                                                                                       |
| `epochMigrationHostedEntry.ts` | 98  | `infrastructure/crewstation/epochSwitchControl.ts`                                                                                                                                                                                                                                                                                                                                                      |
| `epochMigrationAuto.ts`        | 223 | 一轮的次序 → `application/epochSwitch/automaticSession.ts`；升级用的草稿库（`automaticUpgradeProvisioning`）与进度的一行 → `infrastructure/local/`；`AGENT_WORKFLOW_TEST_EPOCH_UPGRADE` 的故障 → `infrastructure/local/autoUpgradeTestHooks.ts` 已有的那个文件                                                                                                                                          |
| `epochMigrationEntry.ts`       | 155 | `classifyRestoreArtifact` → `infrastructure/local/restoreArtifactClassification.ts`；`composeEpochMigrationCommand`（恢复备份前先了结没做完的切换） → 次序进 application，装配进 composition；三个转出名字删去                                                                                                                                                                                          |
| `epochMigrationKeys.ts`        | 104 | source-control `infrastructure/migration/legacyRepositoryUrlKeys.ts`：钥匙的类型本来就是它的                                                                                                                                                                                                                                                                                                            |
| `autoUpgradeChild.ts`          | 143 | `infrastructure/local/autoUpgradeChild.ts`；主程序的路径由 `bootstrap/` 交入                                                                                                                                                                                                                                                                                                                            |

### 4.3 两种部署合用一份时，哪些差别保留

| 哪一样               | 单机                                                                                   | 托管                                           |
| -------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------- |
| 来源                 | 每次取数各开各的库，句柄关掉时关                                                       | 整个作业共用一条来源连接，作业结束时关         |
| 草稿库的清单存哪里   | 日志目录                                                                               | 平台的产物接口                                 |
| 没有草稿库时         | SQLite 来源用打包好的清单（同一次组装里只读一次，读坏了下次再读）；PostgreSQL 来源拒绝 | 同左，不记忆                                   |
| 目标的目录按哪个库取 | 最近一次开的目标                                                                       | 同左，没开过时用作业自己的目标                 |
| 目标不空             | 拒绝                                                                                   | 只有自己的日志表、并且只有本次作业一行时，算空 |
| 旧档案               | 从日志里的旧指针找；自动升级时没有档案也可以                                           | 只认“生在 PostgreSQL”                          |
| 转换的额外能力       | `prepare`、`references`、一次完成（`direct`）、中途回收内存                            | 没有，照旧不给                                 |

合并前后，每一格的行为都由已有的用例看着（单机：`rfc395-v3-source-access`、`rfc626-*`；托管：`rfc395-v3-hosted-job`、`rfc395Q3SwitchHarness`），并补上表里没有用例的格（§12.1）。

### 4.4 不许守护进程载入转换器

今天三条休眠守卫（`rfc395-v1-frozen-source`、`rfc395-v2-dormancy`、`rfc395-v3-dormancy`）看着：守护进程从入口静态到得了的文件里没有转换器。搬家后仍然成立：`main.ts` 与 `deployment.ts` 只动态取 `bootstrap/epochSwitchProgram.ts`；
`standalone.ts` 静态取的只有子进程那一个文件，从 `composition/daemonDatabaseInstallation.ts`（它本来就在守护进程的载入图里）交出，不经过 `composition/epochMigration.ts`。`composition/epochMigration.ts` 开头那句“离线装配面，运行时开机用 `epochBootAdmission`”照旧，三条守卫的名单改成新路径。

## 5. 命令与部署的入口

- **`main.ts`** 只解析参数与分派。`db migration` 的旧协议判断（操作编号以 `dbm_` 开头而不是 `dbm_e2_`）、`run`/`status`/`rollback` 等归哪一套命令，进 `cli/databaseMigrationDispatch.ts`；`restore` 遇到旧格式备份时的分支（拒绝 `--stage`、打印计划与下一步的命令）进 `cli/restoreLegacy.ts`。
  两个函数都收做好的操作，不 import `bootstrap/`（总纲 design §2 的入口层规则）；`main.ts` 照旧动态取。
- **`migrate.ts`**：先自动升级、再手工迁移、失败时给指引、最后关库的次序进 system-operations `application/databaseMigrateCommand.ts`；`bootstrap/` 交材料与两个动作。退出码与文字不变。
- **`deployment.ts`**：读部署方式与两个错误类进 `platform/configuration/deploymentMode.ts`；`migrateCrewStation` 按环境变量选“换格式的作业 / 恢复 / 普通迁移”、`verifyCrewStationRestore` 核对恢复，进 system-operations `application/`，数据库与平台的接口由 composition 交入。`selectDeployment` 是唯一挑部署的地方，留着。

## 6. 归 platform 的机制

| 今天                                                                      | 之后                                                                                                                                                                                                     |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaceTaskImage.ts` 的命令循环、参数核对、结果文件原子写入            | `platform/crewstation/workspaceHelper.ts`，在已有的 `workspaceProtocol.ts` 旁；它收一张“操作 → 函数”的表。`bootstrap/` 只剩这张表：每个操作一行，指向它的模块                                            |
| `maintenanceWorkerEffects.ts` 按家族挑零件的 `switch`                     | `platform/background/maintenanceWorkerEffects.ts`：收一张“家族 → 必须有的方法”的表。错误码与文字不变（`-invalid-selection`、`-incomplete:<家族>`、`-unknown-selection:<家族>`）；类型仍写在 `bootstrap/` |
| `persistenceHead.ts` 与 `persistenceSchema.ts` 里自己写的五处“算一次”     | `platform/persistence/schema/schemaHeadSource.ts`：`createSchemaHeadSource({ files, metaTables })`；`bootstrap/` 造一个                                                                                  |
| 三处 `typeof AW_COMPILED_BUILD` 选线程入口的路径                          | `platform/execution/workerEntry.ts`：`workerEntryUrl(名字, import.meta.url)`                                                                                                                             |
| `managedProcessOutputProbe.ts`（只有端到端的构建才用的核对）              | `platform/execution/local/`，它只用 platform 的受管进程                                                                                                                                                  |
| `platform/persistence/migration/errorText.ts`（九个源文件与两个用例在用） | `platform/errors/errorText.ts`；二十几处 `error instanceof Error ? error.message : String(error)` 里，本 RFC 改到的都用它                                                                                |
| 新的四个小函数                                                            | `platform/logging/logsFailure.ts`；`platform/contracts/closing.ts`：`closeOnFailure(资源, 造)`、`closeAfter(资源, 用)`；`settleBoth` 放在同一处                                                          |

`errorText` 与今天的三元式只在一种情形不同：抛出来的不是 `Error` 却带着 `message` 时，它取那段文字，而不是 `[object Object]`。

## 7. `bootstrap/` 之后的样子

**生命周期程序，11 个**，登记在 `tests/architecture/wiringFiles.ts`，每一个写明是哪一段：

| 文件                                  | 是哪一段                                       |
| ------------------------------------- | ---------------------------------------------- |
| `daemonStart.ts`                      | 一次启动从头到尾的次序：占锁、装库、监听、信号 |
| `daemonLifecycleProgram.ts`           | 作业表、启动步骤表、按阶段起停                 |
| `daemonProviderBootstrap.ts`          | 会话与监听的接线次序                           |
| `daemonProviderMigrationAdmission.ts` | 开机时有没有没做完的换库                       |
| `daemonProviderRuntimeHandles.ts`     | 作业句柄的几种外形：起、停、排空、换库时先收住 |
| `daemonProviderRuntimeRouter.ts`      | 换库时请求与长连接往哪个会话走                 |
| `daemonProviderRuntimeSession.ts`     | 一个会话内的起停、准入与时限                   |
| `daemonProviderSession.ts`            | 会话之间的切换与退回                           |
| `executionActivation.ts`              | 托管实例拿到执行权之后才起的那一段             |
| `executionInitialization.ts`          | 拿到执行权时做一次的恢复，与启动恢复的凭据     |
| `developmentReload.ts`                | 开发时代码变了重启                             |

其余文件都是装配：工厂图（`daemonApplication`、`daemonHttpComposition`、`daemonModules/*`）、会话的接线（`daemonSession`、`daemonSessionAdapters`、`daemonSessionInput`）、两份部署画像、维护线程、命令行的装配、schema 与转换贡献的收集、HTTP 的挂载。

## 8. 守卫

### 8.1 装配规则套到整个 `bootstrap/`

- `isWiringFile`：`bootstrap/` 下除登记的 11 个程序文件之外，全部是装配文件。`rfc515`（装配规则 0 处）、`rfc521`（缺省逐条登记）、`rfc737-recurring-loops`（常驻循环的主人）因此都覆盖到。
- 程序的登记与目录相互核对：登记了而文件不在、文件不再需要登记（装配规则已是 0 处）、没有写理由，都红。
- 反例：在 `bootstrap/` 新开一个文件写判断；在 `daemonApplication.ts` 里原样种回今天的 `designTargets`；把程序文件的登记删掉一行；三种都红。

### 8.2 程序文件的规则

程序文件里可以有判断、循环、`try` 与错误类，不许有：装配规则里禁的 import 与调用、`zod` 与 JSON 的编解码、交给模块的函数里有判断（按这条认法，今天 11 个文件里只有 `daemonStart.ts` 一处，就是下面三个设置）；按设置分支只许登记的进程级设置：`logLevel`、`bindHost`、`bindPort`。反例各一条。

### 8.3 整个目录

`bootstrap/**` 不许有：SQL 的文字或 `providerPool` / `.unsafe(` / `.query(` 一类直接取库的调用；从 `platform/errors/domainErrors` 取值；读 `permissions`。今天是 SQL 十条、领域错误一个文件、权限点三处，之后都是 0。
总纲 design §3 的 bootstrap 一行进 `rfc294-design-parity` 的核对：文字与守卫禁的东西是同一份。

### 8.4 执行链的方向（发现 3）

`tests/architecture/rfc402-task-execution-kernel.test.ts` 加一条：engine 的四环排位 task 3、scope 与 wrapper 2、node 1、kernel 0，取用（含只取类型）只许往更低的一环，或在本环之内。scope 与 wrapper 同级，彼此不取：两者的互相调用经端口。今天 0 处，不用改代码；三种反过来的取用各有反例。

### 8.5 直写清单按类型认表（发现 3）

`scheduler-audit-s14-tasks-status-blind-write-inventory` 与 `lifecycle-grep-guard` 改成用类型检查器认 `update(x)` 的 `x` 是哪张表：表的类型里带着表名，换别名、由函数交出、用下标取都认得。今天按类型扫是 10 处与 6 处，与两份清单逐文件相等。前一份进守卫登记表，归 `status-changes-go-through-the-state-machine`。

### 8.6 先后与定时器（发现 4、5）

- `RUN_MOMENTS` 加 `finishedAt`；`engine/scope/runScope.ts` 的一处进 `NODE_RUN_ORDER_EXCEPTIONS`，理由写：问的是谁最后并回工作区，运行先写完成时间、之后才逐个合并；补提交按差异提交全部内容，记在哪一次名下不影响提交什么。不变量文字“还有两处”改成“还有三处”的说法随之改准：这一处守卫已经认得，写进登记。
- `recurringLoops.ts` 多认两种写法：在交进来的定时器上 `arm(毫秒, 函数)`；同一个文件里把 `setTimeout` 包成另一个名字。两处定时器（在线状态的宽限、统计读取线程的重启退避）进清单，`heldBy` 各写明由谁持有、随谁关闭。

### 8.7 上限落后看得见（发现 7）

`rfc376-structural-guards` 已经算出哪些计数低于上限，只打在作业日志里。改为在 GitHub 上运行时，按 `::warning` 的格式打一行，运行页的提示区就看得见；不变红。`rfc656-table-owner-corrections-boundary.test.ts:208` 的 87 改成“账本为空”。总纲 plan §0 第 10 条加一句：每次对账先量一遍全部上限。

## 9. 文字与归处

- **守卫的文字**（发现 3）：`module-layers-depend-inward`、总纲 design §3.2 与 RFC-736 D3 改成“公共入口里是合同：自己声明的类型与随合同的少数常量，或转出 domain 与 application 声明的东西”；`assemblyRules.ts` 开头补三种认不出的写法（函数直接返回一个比较、查表代替判断、导出的函数以 `prepare` / `select` 一类开头时里面的步骤不看）；
  `assemblyDefaults.ts` 补 `given || 名字` 与 `[given, 名字].find(Boolean)`；`recurringLoops.ts` 补 `for (; true; )` 与 `loop.arm()` 绕回；`rfc738` 的第 ④ 条补“缺省写成常量”“经另一个文件里名字中性的助手”；RFC-311 的名单补“语句分两处写”“表交给助手去读”。
- **`composition-only-assembles`** 的范围改成“各模块的 `composition`，以及 `bootstrap/` 除登记的生命周期程序之外的全部文件”；RFC-737 design 的 D4 与 `:440` 一行就地写明被本 RFC 改正；RFC-544 D1 同样。
- **余项的归处**（发现 2）：

  | 余项                                                                                                                                                           | 归处                                                                                                            |
  | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
  | RFC-732 的五个产品问题                                                                                                                                         | 总纲 plan §5 的“等用户”行与 `STATE.md` 的待用户                                                                 |
  | RFC-735 §7 的产品行为：插件升级总是重装、记忆审批的“对比”不出现、`webhook` 起法没有人构造、每次扇出多查一次的两个字段                                          | `docs/audit-backlog.md`，各写现象、位置与要谁定                                                                 |
  | RFC-735 §7 的结构余项：205 个没有人传的可选成员、infrastructure 里不出声的 14 处缺省、`packages/shared` 没有读者的 173 个导出、登记表之外 134 个做守卫事的测试 | `docs/audit-backlog.md` 一条，写明随文件下一次改动，不另立 RFC：没有一样影响行为，普查的做法已经写在 RFC-735 里 |
  | 只由文字锁守着的接线：多仓库任务里跑代理、终态收尾的绑定、任务房间的滚动与抽屉、编辑器只读                                                                     | 前两样在后端，本 RFC 补上走生产装配的用例；后两样是界面，进 `docs/audit-backlog.md`，写明缺的是一条端到端用例   |

- **账面**（发现 6）：总纲 proposal 的“最近一次”改成 2026-12-24；plan §1.2 表头写明点名的守卫可能已按计划退役；design §5.1、§5.6 的标题写明是哪一天的现状；两个仍叫 legacy 而在用的文件改名：`task-execution/infrastructure/legacyNodeRunMint.ts` → `singleNodeRunMint.ts`，
  `runtime-management/infrastructure/local/legacyAgentMaterialBinding.ts` → `nativeAgentMaterialBinding.ts`；其余带 legacy 的文件处理的确实是旧数据或旧协议，留着；三处注释改掉已经不在的 `legacy/…` 路径。

## 10. 行为差异（全部）

1. 部署把外接用途装得不完整时，启动报的码从 `development-purpose-*` 变成 `development-adapter-*`（proposal §4）。发布的两份部署都装得完整，走不到。
2. 五个作业“没停就排空”的内部错误码合成一个（proposal §4）。
3. 抛出来的不是 `Error` 却带 `message` 时，日志里写那段文字，不再是 `[object Object]`。
4. 两个动态取的模块（融合恢复、演示内容）改成静态取：载入早几毫秒，第一次执行时不再载入。

没有别的。下列各项专门核对过不变：启动步骤与作业的次序、周期与时限；停止时谁等谁；换库的步骤、回执与错误码；自动升级子进程的退出码与每行输出；托管作业读的环境变量与输出的两种行。

## 11. 失败模式

- **搬动时漏掉一个判断**：每一处判断搬去之后有单元测试，装配根的这一侧由类型看着；HTTP、WebSocket、命令行、归档与日志的对照（§12.3）是第二道。
- **必填改完，测试助手给了一个错的替身**：`designTargets` 与 `watchDestination` 的用例走生产的工厂图，不经替身。
- **守护进程多载入了转换器**：休眠守卫会红；单二进制的启动时间与内存在 §12.4 里比一次。
- **换库合并取数时混掉了单机与托管的差别**：§4.3 的每一格各有用例；真实升级与托管换库照跑。
- **半途失败**：搬动不改变任何写入的次序；没有迁移，没有存储变化，回到上一版不需要任何步骤。

## 12. 测试策略

全部实现与用例写完之后集中验证。

### 12.1 单元测试（每样写在接收它的层）

- 评审交接三个函数：没有权限、看不见的案例、设计稿不在、标记对不上、仓库不符、找到；授权的错误原样抛出；次序。
- 试跑计划、评语来源、在用的账号、委托身份；记忆提炼的策略与一轮（关着、开着、配置读不出）；案例恢复的第一拍（失败要重来）；事件中心先取完来源；两个步数用完的警告；不收在跑的任务；告警变化为空。
- 本机身份的三种回答；任务成员的 404 与 403；托管能力快照的两种读法；画像重复；两项主机检查；数据库损坏的指引；演示内容给一次、失败不影响启动。
- 每个启动步骤的函数：有结果记一行、没有不记、文字。
- 换库：托管作业的环境变量与九种动作的输出；自动升级一轮的次序（占锁失败、磁盘满、配置坏、升级失败时关掉监视并还锁）；取数的六格差别；目录按大版本取不到；两种数据库的目标证据；空表不空；旧档案的四种情形。
- 命令：旧协议的判断、恢复旧备份的分支与它的输出；`migrate` 的退出码。
- 句柄：起、停两次、没停就排空、停止失败、`awaitIdle`。
- platform 的几个函数：挑零件的每种错误码、线程入口的两种路径、schema 头只算一次、关库的两种次序。

### 12.2 走生产装配的用例

- `designTargets` 与 `watchDestination`：经 HTTP 建一个案例与带观察项的设计稿，再问“这条检查能关联哪些设计稿”与“关联到已保存的观察项”，两个引擎各一次；没有权限的人得到空表与“不可用”。
- 多仓库任务里跑代理、终态收尾的绑定（发现 2 的后两样）。
- 已有的文字锁中，只为了锁住接线而写的，改成断言行为；仍需要锁文字的改路径。

### 12.3 对照

改动前后各跑一遍、逐字节比：HTTP 与 WebSocket 的回答、命令行、归档（沿用 RFC-734～738 的工具），另加一份新的：一次启动、跑一个任务、停止，日志行去掉时间与编号之后的集合与次序。

### 12.4 集中验证

类型检查与静态检查；守卫全部；核心分片（SQLite）；迁移分片；PostgreSQL 的相关文件与两个引擎的预言用例；换库的全部用例与一次从 v0.20.1 的真实升级（两种数据库）；单二进制冒烟与载入的模块数；端到端核心集；Linux 容器里跑与平台有关的用例；自己种一轮违反，凡是没有红的补用例。

## 13. 设计门

（待执行）

## 14. RFC-294 演进与余项

- 本 RFC 承担 2026-12-24 对账的全部七条；完成后总纲 design §3 的每一行、§14 的 24 行都有守卫或写明的报告。
- 总纲同步改：design §2（入口层、composition 的含义）、§3 的 bootstrap 一行与它的核对、§10.1；plan §0 第 10 条、§1.2 加一行、§4.6、§5 的次序表与“等用户”行、§8；proposal 的最近一次对账。
- 落位：新代码全部在 `domain / application / infrastructure / composition`，没有新的横向目录；`bootstrap/` 从 84 个文件减到约 76 个。
- 余项：§9 的表。RFC-731 与它之后的收口不在本 RFC。
