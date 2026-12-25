# RFC-737 设计：常驻作业都登记，装配只装配，守卫说到做到

基线：main 的 `f7e93d591`（RFC-736 发布后）。发现的编号指[收口之前的独立对账](../RFC-294-backend-layered-target-architecture/review-2026-12-23.md)。
本文已按设计门的发现改写，改了什么、为什么见 §10。

## 0. 裁定（按用户 2026-12-04 授权，可推翻）

| 编号 | 裁定                                                                                                                                                                                                                                                                                    | 理由                                                                                                                                                                                                    |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1   | 判据不收窄，改代码。对账给的另一条路是把 §14 与登记表的文字改到守卫认得的范围                                                                                                                                                                                                           | 这些判据本来就写对了：没登记的循环已经自己长出来过一次。收窄文字等于把它合法化                                                                                                                          |
| D2   | 六个循环改用已有的轮询作业（`createPollingDaemonRuntimeHandleFactory`），给它加一个选项，给作业句柄加一个可选的 `quiesce`；不新造一种作业                                                                                                                                               | 平台已经有四种作业外形，六个循环的形状就是“隔一段时间做一轮”                                                                                                                                            |
| D3   | “这一轮要不要做”（开关、是否到期）留在各自模块的 application；bootstrap 只声明名字、周期与停止时限                                                                                                                                                                                      | 开关是业务规则；周期与停止次序是程序的事                                                                                                                                                                |
| D4   | 装配文件＝`modules/*/composition.ts`、`modules/*/composition/**`、`bootstrap/daemonModules/**`。`bootstrap/` 其余文件是程序本身（启动次序、停止、失败处理、切换数据库），不算。**后半句由 RFC-739 改正（2026-12-24）**：`bootstrap/` 里只有登记的十一个程序文件不算，其余全部是装配文件 | 前三样做同一件事：造零件、交出去。程序本身必须有判断，它的结构由 RFC-379 / 621 的作业表看着。改正的理由：不算进来的六十几个文件里已经长出业务判断、数据库语句和整段切换数据库的程序，没有一条守卫看得见 |
| D5   | 交出去的函数里没有判断，也没有先做一步再做一步的流程；装配函数自己只可以问两件事：某个零件给了没有、选了哪一种                                                                                                                                                                          | 前者在每次调用时执行，是产品行为，应当在有单元测试的层里；后者只在启动时执行一次，决定用哪个零件，正是装配                                                                                              |
| D6   | 替身＝**没有给时仍能装配成功，而行为少一块**。装配里的替身全部改必填，用例自己带；生产真的在用的缺省改由 bootstrap 点名交入                                                                                                                                                             | 漏接一条线要在编译时发现。RFC-735 清点时找到过一条漏接了四个月的线，读它的地方正是“没给就当没有”的写法                                                                                                  |
| D7   | 层次矩阵写成一张数据表，取值与取类型分开写，守卫用它判代码，另一条用例用它核对总纲 §3 的文字                                                                                                                                                                                            | 今天矩阵是文字、守卫是一串分支，两边各说各的，漏掉的方向看不出来                                                                                                                                        |
| D8   | 入站适配器可以取**本模块** application 与 domain 的值；别的模块仍只许 `public/`                                                                                                                                                                                                         | 今天有 44 处这样写。绕道自己的 `public/` 只会多出没有外人取的名字，正是 RFC-735 清掉的东西                                                                                                              |
| D9   | 一个模块里 application 与 engine 之间只有一个方向，由守卫逐模块判：task-execution 是引擎在上，development-automation 与 workspace-insight 是算法库在下                                                                                                                                  | 今天就是这样，没有一个模块两个方向都有；总纲没有写清 engine 有两种用法                                                                                                                                  |
| D10  | 路由自己写的 4xx / 5xx 应答保留原样，登记成精确清单并写明理由                                                                                                                                                                                                                           | 它们是发布过的字节：登录回调页、webhook 发送方与健康探针读的就是这些。改成统一格式会改接口                                                                                                              |
| D11  | “到时间或者被叫停就返回”的等待合成平台里的一个函数；要能被中途叫醒的、叫停时要抛错或答原因的不并                                                                                                                                                                                        | 前一种写了八遍；后几种各有各的语义，合并会改行为                                                                                                                                                        |
| D12  | 任务页给一个节点挑一次运行来显示时：正在跑的优先；没有在跑的，取有开始时间的里面序号最大的；都没有开始时间，取序号最大的                                                                                                                                                                | 一个节点可能同时有多片在跑、在排队，“最新”要先看有没有在跑的。行在铸出时就带开始时间，只有人要求的重跑（退回评审、答完追问）在开跑前没有，所以“有没有开始时间”正好分开这两种                            |
| D13  | 对照评测（`review-experiments`）声明的停止时限改成今天生效的 10 秒，不把写下的 30 秒变成真的                                                                                                                                                                                            | `agent-workflow stop` 一共只等 30 秒（`cli/stop.ts:31`），各作业的停止又是逐个相加的；放长之后，今天报“已停止”的情形会变成超时                                                                          |

## 1. 怎么量的

三把尺子都直接变成守卫，量的和锁的是同一段代码：

- **装配规则**（`tests/architecture/wiringFiles.ts` 的 `wiringFindings`）：全部 380 个装配文件里 167 处，在 41 个文件里：流程 6（`try` 2、`throw` 4）、判断 59、两步以上的调用 21、形状翻译 23、JSON 编解码与校验 58。§4.2 把一个装配文件移进 `composition/` 之后再多一处。
- **缺省与可选调用**（`rfc521` 扩展后）：没给就换成别的、没给就跳过的写法，不算取 `null` 与字面量，共 102 处。其中的替身见 §3.3；其余是时间、编号、目录与环境、日志器、选项与备忘，按类别逐条登记。
- **一个模块里各层之间取值的方向**：越过总纲矩阵的有 infrastructure → composition 12 处（另有 2 处取类型）、inbound → application 25、inbound → domain 19、engine → application 20（只有 task-execution）、
  application → engine 18（development-automation 9、workspace-insight 9）、application → 本模块 `public/` 4、infrastructure → 本模块 `public/` 2。
  取类型的还有 application 与 infrastructure → 本模块 `public/`（合计三百多处）和 → `composition/required-ports.ts`（63 处，本来就由守卫放行）。矩阵的文字两样都没有写。

## 2. 常驻作业

### 2.1 六个作业

| 作业名                        | 周期                            | 每一轮                         | 这一轮要不要做，由谁说                                                     |
| ----------------------------- | ------------------------------- | ------------------------------ | -------------------------------------------------------------------------- |
| `task-auto-repair`            | 5 分钟                          | 对打开了的规则做一次自动修复   | task-execution：没有一条规则打开就不做                                     |
| `task-heartbeat-kill`         | 5 分钟                          | 停掉没有心跳的子进程           | task-execution：`autoKillStalledChild`                                     |
| `task-orphan-reconcile`       | 1 分钟醒一次                    | 对账没有主人的运行             | task-execution：配置的周期到了没有（`isPeriodicReconcileDue`，热生效不变） |
| `scheduled-tasks`             | `DAEMON_CADENCE.scheduledTasks` | 起到点的定时任务               | integration：`scheduledTasksEnabled`                                       |
| `workgroup-room-continuation` | 1 秒                            | 任务房间里有话要接着说的，接上 | 总是                                                                       |
| `hosted-recovery-requests`    | 5 秒，只在托管部署              | 处理托管平台要求恢复的任务     | 总是                                                                       |

- 前五个放进 `DAEMON_RUNTIME_JOBS`，紧跟在 `task-execution` 后面。停止按表的反序进行，所以它们在它之前、在 `maintenance` 与 `mcp-runtime-tests` 之后停，正是六个循环今天停的位置；
  那张表的时限本来就按声明生效，都写 30 秒，即它们今天所在的那个作业的时限。
- 第六个放在托管一段（`profile: 'crewstation'`）的最后，停止时最先：运行期那张表不分部署，不能放只有托管才有的作业。它的位置因此比今天靠前，读码没有找到受影响的功能。
  它的消费者由 `task-execution` 的装配交出（今天只交给后台控制，`composition/providerRuntime.ts:462-474`），`bootstrap/daemonSession.ts` 用它做成作业，接在 `hostedBackgroundOwners` 做成的三个之后。
- 定时任务是 integration 的事：它的循环今天在 task-execution 里，靠 bootstrap 把“跑一遍”交进去。之后由 integration 的 application 交出“一轮”（读配置、看开关、跑一遍），task-execution 不再知道有定时任务。
- `modules/task-execution/application/providerBackground.ts` 只剩它本来该管的：启动时的自动恢复、暂停 / 继续 / 停止 / 关闭任务驱动。`createRestartableLoop`、周期端口、按路径读配置与定时任务自带配置的两个旧入口（生产没有人给）一起删除。
- 对账周期的基准时刻由 task-execution 的那个 application 对象持有，只取一次，与今天相同：每次换库失败回来都会起新的循环，基准跟着重取的话，对账就一再往后推。
- 某一轮失败时的日志不变：记录器名 `task-execution.provider-background`，`auto-repair` / `heartbeat-kill` / `orphan-reconcile` / `scheduled-task` / `room-continuation` / `hosted-recovery` 加 ` tick failed`。

### 2.2 停止的次序

停止有两种，由停止的原因分：

| 原因                                                                                                                    | 今天                                                                                                                       | 之后怎么做到                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 关停（`daemon-shutdown`）                                                                                               | 先叫停任务驱动，再等在跑的那一轮。那一轮可能正等着某个驱动结束，反过来会互相等                                             | `stop` 立即返回，`drain` 等那一轮；与别的轮询作业相同                                                                                                   |
| 其余：换数据库、迁移，以及**没有写原因**的停止（第一次启动失败时的回退，`daemonProviderRuntimeSession.ts:504`、`:537`） | 六个循环一起不再起新的一轮，等最长的一轮跑完，再让任务驱动停。反过来的话，那一轮正要起的任务会被拒绝，定时任务会记一次失败 | 轮询作业加选项 `finishRoundBeforeStop`：这时它的 `stop` 等那一轮跑完才返回。`stopAndDrainHandles` 逐个等 `stop`，排在后面的 `task-execution` 自然在其后 |

逐个等有一个副作用：等前一个时，后面几个还会起新的一轮，时间就从“最长的一轮”变成相加。所以作业句柄加一个可选的 `quiesce()`（不再起新的一轮，同步、不失败），`stopAndDrainHandles` 在停第一个之前，先对全部句柄各叫一次；
只有带上面那个选项的作业实现它。于是六个作业在同一时刻停止排下一轮，等的时长仍以最长的一轮为界。

没有采用的另一种做法：六个都立即返回、把“停驱动”挪到 `drain`。别的作业的一轮可能正等着某个驱动结束，挪后就会互相等。

`task-execution` 自己的暂停随之简单：换数据库时等启动恢复结束、停驱动；关停时先停驱动。

### 2.3 声明的时限就是生效的

`bootstrap/daemonLifecycleProgram.ts:292` 把后台与托管两段的时限一律改成 10 秒，改为取声明的值。声明与 10 秒不同的只有 `review-experiments` 的 30 秒，按 D13 改成 10 秒，所以这一步没有看得见的变化；以后谁声明了别的值，它就生效。
关停的总时长：各作业的 `stop` 是逐个等的，每个以自己的时限为界，会相加；`drain` 用的是各自剩下的时间。今天就是这样，本 RFC 不改。

### 2.4 一个等待函数

`platform/background/interruptibleWait.ts`：`waitOrAborted(ms, signal)`，到时间或信号中止就返回，定时器与监听都收掉。取代八处手写：`bootstrap/daemonProviderRuntimeHandles.ts`、`platform/crewstation/subtaskStream.ts`，
task-execution 的 `workspaceCommandReconciliation`、`executionSettler`、`execution`、`taskRoomCommands`、`deferredRepositoryPreparation`，source-control 的 `workspaceLifecycle`。
最后一处与别处不同：它跑完一轮之后不看信号是不是已经中止，停止在一轮中间到达时会再等下去，直到 60 秒满或停止时限到；并入之后立即返回，托管实例停得更快。

不并的，各写一句理由：

- 要能被中途叫醒的四处：`run-observability` 的两处、`intent` 的 `queuedResumption`、`platform/events/committed/workerDefinitions.ts`；
- 叫停时抛错的两处：`platform/mcp/watch.ts:47-55`、`platform/persistence/migration/freeze/sourceManifest.ts:227-237`；
- 叫停时要答“是不是因为关停”的一处：`engine/node/shared/child-call/childCallWatch.ts:22-40`；
- 只设一个截止时刻、不是等待的一处：`source-control/infrastructure/crewstation/workspaceCommands.ts:300-305`。

### 2.5 守卫：常驻循环都有主

新守卫（`tests/architecture/recurringLoops.ts` 与它的用例）在 `modules/` 里认三种写法，今天共 47 处，改完 46 处：

1. **把一拍交给平台或时钟**：`startInterval`、`setInterval`（包括注入的）、`startMaintenanceTicker`、`createManagedPeriodicJob`、`defineManagedWorker`、`defineBackgroundJob`；
2. **自己重排的定时器**：`setTimeout` 的回调直接或经同文件的函数又走到设它的那个函数；
3. **没有尽头又在轮与轮之间等时间的循环**：`while`、`do…while`、没有条件的 `for`，循环体里等 `Bun.sleep`、由时钟了结的 Promise、`sleep` / `delay` / `wait…`，或等同文件里这样做的函数。有限次的重试（带条件的 `for`、`for…of`）不算。

认到的每一处都在一份精确清单里，归三类之一：

- **属于哪个作业**：名字必须在生命周期程序的表里；
- **只在一次调用之内**：写明那次调用是什么（一次运行、一次备份、一次等待）；
- **由谁持有、随它关闭**：只有两处——托管执行权的续约（`system-operations/infrastructure/crewstation/crewStationExecutionAuthority.ts:491-524`，后台作业要等它给出执行权才启动，它自己不可能是表里的作业），
  统计结果缓存的延后刷新（`run-observability/application/statistics/resultCache.ts:261-289`，随应用存活）。

多一处、少一处、作业名对不上、没有理由，都红。装配文件里不许有任何定时器。`rfc529` 原有的几条不动。

## 3. 装配只装配

### 3.1 规则

一个装配文件里：

1. 没有循环（`forEach` 也算）、`switch`、`try`、`throw`，不直接碰数据库、文件、进程与网络；
2. 交出去的函数里没有 `if`、三元、`&&`、`||`。装配函数自己可以按“给了没有”（与 `undefined` / `null` 比、`'x' in y`、`!!x`、`x && create…(x)`）和“选了哪一种”（`y.kind === '…'`、`option === '…'`、`isHosted(y)`）选零件；
   把自己没有拿到的东西从交下去的对象里省掉（`...(x === undefined ? {} : { x })`，条件只问“给了没有”）与“按键记住同一个实例”两种写法哪里都可以；
3. 交出去的函数最多等一次：等两次以上就是先做一步再做一步。`(await resolve()).start()` 里等的是那个零件本身，不算；每个 `.then(…)` 也算一步；
4. 交出去的函数不把一条记录逐个成员抄成另一个对象。对象里有一个成员是当场造的（`create…(…)`、`compose…(…)` 一类），那是把零件摆在一起，不算；
5. 没有 JSON 编解码，没有校验规则，不 import zod。

“交出去的函数”有三种：装配函数里面定义的函数，这个文件里只被它们用到的函数，和直接导出、名字又不是 `create` / `compose` / `bind` / `build` / `select` / `defer` / `prepare` / `mount` / `register` 开头的函数（它们每次请求都被调用）。
`??` 不在第 2 条里：它给的是缺省，由 `rfc521` 逐个判（§3.3）。认不出的写法——在实参里逐项抄写、用解构抄、一次等待里先算再调、对一个结果做过滤、一次同时起好几个——写在规则文件的开头与登记文字里，不宣称守住了。

原来的 `rfc515`（循环、`switch`、`try`、`throw` 与禁止的 import）并入这条规则；`composition/` 目录的分支计数随之退役，由它取代。

### 3.2 归处

规则归 domain，按请求做的事归 application，读写与外部形状归 infrastructure。搬动时不改判断本身；每一条判断在新地方有单元测试，没有的补上。

| 装配文件                                                                                                                                                           | 里面的是什么                                                                                                                                                                           | 归处                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `digital-employee/composition.ts`（53 处）                                                                                                                         | 工具与岗位的视图；谁能看见一个员工 / 工具 / 岗位（归档的当作已消失，平台工具当作公开的内置工具）；先存产物再登记上传；做完一步再读出案件文档；类型包与平台工具目录的 JSON 编解码与校验 | `application/` 的普通文件：`authoringViews`、`authoringAccess`、`inputUploads`、`caseDocuments`、`typePackageCodec`、`platformToolCatalog`                         |
| `event-center/composition.ts`                                                                                                                                      | 两份订阅目录合成一份；投递、事件与来源的五处映射；目录的 JSON                                                                                                                          | `application/{routingDirectories,eventCenterViews}.ts`                                                                                                             |
| `development-automation/composition.ts`、`composition/{employeeTypePackage,graphDevelopment}.ts`                                                                   | 按版本读出模板与校验配置并解析；子任务与审批的视图；类型包的 JSON；图式员工的详情投影                                                                                                  | 版本读取由 `infrastructure` 交出解析好的内容；其余进 `application/`                                                                                                |
| `bootstrap/daemonModules/digitalEmployee.ts`                                                                                                                       | 两份平台工具目录合成一份；按计划是不是图式分派工作区与平台工作项；图式员工的默认工具；发布时找不到仓库就报错                                                                           | `development-automation/application/adapters/*-adapter.ts`：它拥有图式计划，知道怎么认；默认工具与仓库地址进它的 `application/`                                    |
| `bootstrap/daemonModules/developmentAutomation.ts`                                                                                                                 | 一次执行结束后推进任务：步数用完或失败时记日志                                                                                                                                         | `development-automation/application/`                                                                                                                              |
| `bootstrap/daemonModules/integration.ts`、`digitalEmployee.ts:404-412`                                                                                             | 同一段“从配置里取两个重试次数”写了两遍                                                                                                                                                 | 直接交出读到的配置，抄写就没有了                                                                                                                                   |
| `bootstrap/daemonModules/` 的 `integration`、`intent`、`providerCore`、`repositoryCredentials`、`resourceCatalog`                                                  | 终态工作区收尾失败、排队的意图会话没能接上时记日志；身份没有准入时报哪个码；代码托管连接的世代；四类数字员工资源的访问控制按类型分派                                                   | 各归被它包着的模块：integration、intent、identity-access、resource-catalog                                                                                         |
| `collaboration/composition/` 的 `collaborationRouteOperations`、`crewstationHumanGateRecovery`                                                                     | 追问状态附到轮次上；要用时才造的追问生成；恢复时旧版本的关卡清掉还是留给主人                                                                                                           | `application/clarify/`、`domain/`；追问生成改在装配时造                                                                                                            |
| `identity-access/composition/{authentication,userOperations}.ts`                                                                                                   | 持久工作的主人是否还在；停用用户先收回会话、再断开连接                                                                                                                                 | `application/`                                                                                                                                                     |
| `integration/composition/scheduledTasks.ts`、`intent/composition/auxiliaryQueries.ts`                                                                              | 没有读权限时不给计数；取运行时、只给名字与协议                                                                                                                                         | 各自的 `application/`                                                                                                                                              |
| `resource-catalog/composition/` 的 `resourceAcl`、`resourcePackageExecution`、`resourcePackagePluginInstaller`、`taskImageMcpProbe`、`catalogOperationDescriptors` | 能看才能读访问控制；资源包的预览与回执；插件装好的结果；任务镜像里 MCP 探测的请求格式；操作的声明与参数格式                                                                            | 前两个进 `application/`；插件安装与探测格式进 `infrastructure/`（它们取的就是那一层的东西）；操作声明进 `application/`，与 development-automation 的三个同一种放法 |
| `bootstrap/daemonModules/observation.ts`                                                                                                                           | MCP 诊断的一轮接着哪个原生会话跑（实现门查出）                                                                                                                                         | `resource-catalog/domain/mcps/runtimeDiagnostics.ts`                                                                                                               |
| `run-observability/composition/runObservation.ts`                                                                                                                  | 统计覆盖到哪里                                                                                                                                                                         | `application/projection/`                                                                                                                                          |
| `system-operations/composition.ts`                                                                                                                                 | 只造一次的备份准备                                                                                                                                                                     | 改写成 `??=`，同文件已有的写法                                                                                                                                     |

`task-execution/composition/` 有 15 个文件，逐个写：

| 文件                                              | 里面的是什么                                     | 归处                                                                             |
| ------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------- |
| `launchConfiguration.ts`                          | 六处都在问同一个 `input.kind === 'local-sync'`   | 装配时问一次，从两个对象里选一个；读出来的字段由查询直接给                       |
| `agentNodeExecution.ts`                           | 一次运行的任务级字段；编排代理的注入             | `engine/` 里拼请求的地方；编排代理的一条并进合成代理的注入规则（`application/`） |
| `mergeConflictResolution.ts`、`nodeRunRuntime.ts` | 合并代理的配置字段；冻结的运行时改写成物理运行时 | `application/`                                                                   |
| `executionWorkspaceBinding.ts`                    | 仓库记录改写成工作区引用                         | `application/`                                                                   |
| `nodeExecution.ts`                                | 分支没有激活                                     | 由判断分支的函数直接答这个形状                                                   |
| `wrapperMechanics.ts`                             | 端口输出怎么读                                   | 由持久化的读取直接答这个形状                                                     |
| `taskEngineApplication.ts`                        | 准入                                             | `application/`                                                                   |
| `taskRunSelection.ts`                             | 两族运行可能同步也可能异步地造好                 | `application/`，与判断“是不是还没好”的函数放在一起                               |
| `reviewRuns.ts`                                   | 对照评测看运行时支不支持                         | `application/`                                                                   |
| `providerRuntime.ts`                              | 恢复任务前先取运行时                             | `application/`                                                                   |
| `humanGate.ts`                                    | 有执行上下文时先核对，再停在人工关卡             | `infrastructure/`：它按数据库句柄造一份持久化                                    |
| `taskExecutionDbContext.ts`                       | 当前执行上下文的数据库句柄                       | `infrastructure/`（§4.2）                                                        |
| `crewstationExecution.ts`                         | 恢复凭据里对租约的 JSON 摘要                     | `infrastructure/crewstation/`                                                    |
| `crewstationSystemAgentRunFamily.ts`              | 托管的系统代理遇到用例替身时走本机一族           | 一个 `application/` 的选择函数，两族作为函数交入                                 |

### 3.3 替身

下面这些没给时都装配得成，而行为少一块（D6）。全部改必填。

| 哪里                                                                                                                               | 没有给时                                                                             | 生产给不给             | 之后                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------- |
| `system-operations/composition.ts:360`                                                                                             | 本地 PostgreSQL 备份协调器                                                           | 命令行一路不给         | 命令行一路点名交入                                                                                |
| `task-execution/composition/taskIdleTimeout.ts:35`                                                                                 | 按进程号停掉进程树                                                                   | 不给                   | 由守护进程点名交入                                                                                |
| `event-center/composition.ts:223`                                                                                                  | 起任务 / 起员工各要哪个权限点，用内置的一份                                          | 不给，也没有别人给     | 由 bootstrap 用各模块自己声明的权限点拼成                                                         |
| `identity-access/composition.ts:148`、`:179`，`composition/userOperations.ts:37`                                                   | 在线状态、权限变化、停用用户都没有人收到                                             | 守护进程给，命令行不给 | 命令行写明“没有在线的连接”（`bootstrap/commandBootstraps.ts` 三处）                               |
| `system-operations/composition.ts:354`                                                                                             | 恢复之后不做归一                                                                     | 给                     | 必填                                                                                              |
| `task-execution/composition/actionExecutionEnvironment.ts:81`                                                                      | 本机的工作区文件列举                                                                 | 给                     | 必填                                                                                              |
| `digital-employee/composition.ts:360`、`:422`、`:452`、`:467`                                                                      | 空的工具目录、答 `null` 的连接目录、答“没有登记处理程序”的平台工作项、没有扩展的详情 | 给                     | 必填                                                                                              |
| `digital-employee/composition.ts:381`，`bootstrap/daemonModules/digitalEmployee.ts:239-240`                                        | 不查兼容版本                                                                         | 给                     | 参与者的这个方法必填                                                                              |
| `event-center/composition.ts:234`、`:272`、`:274`                                                                                  | 空的订阅目录、没有投递的消费者、固定的重试次数                                       | 给                     | 必填                                                                                              |
| `integration/composition/webhookIngress.ts:89-160`                                                                                 | 不建 webhook 入口、不唤醒终态控制（四个输入）                                        | 四个都给               | 必填；只剩托管部署没有直接入口这一种选择。生产走不到的 409 `webhook-ingress-unavailable` 随之删除 |
| `task-execution/composition/codeHostNodeExecution.ts:149`                                                                          | 一调就报“没有配置”的代码托管请求                                                     | 给                     | 必填                                                                                              |
| `task-execution/composition/agentNodeExecution.ts:294`                                                                             | 什么也不做的“运行结束”观察者                                                         | 给                     | 必填；观察者由装配总是造好                                                                        |
| `run-observability/composition/runObservation.ts:243`                                                                              | 不出声的错误上报                                                                     | 给                     | 必填                                                                                              |
| `resource-catalog/composition/executionContractResource.ts:6`                                                                      | 没有隐含声明                                                                         | 给                     | 必填                                                                                              |
| `resource-catalog/composition/resourceAcl.ts:180`                                                                                  | 提交之后不做别的                                                                     | 没有任何人给           | 死选项，删除                                                                                      |
| `resource-catalog/composition/mcpProbeOperations.ts:30`，`bootstrap/daemonModules/integration.ts:122`、`:145`，`observation.ts:78` | 用例的接缝：没有替身就用真的                                                         | 不给                   | 必填，由调用方写明                                                                                |

`rfc521` 随之改三处：范围加上 `bootstrap/daemonModules`；多认取自别处的名字与成员、带方法的对象、函数、空的 `[]` / `{}`、参数的缺省、可选调用（`x?.(…)`、`x?.y(…)`）；每一处按类别登记，“替身”一类是 0。

**范围**：只管装配文件。application 与 infrastructure 里“没给就当没有”的可选依赖不在内；那条漏接了四个月的线正是在 application 里读的，这条规则拦不住同样的事，只能让装配这一侧不再出现。

## 4. 层次

### 4.1 一张表

`tests/architecture/rfc294Target.ts` 加 `MODULE_LAYERS`：每层可以取本模块的哪些层，值与类型分开写。`moduleLayerViolations` 的本模块方向由它判；已有的、问别的事的规则（副作用、持久化面、别的模块）不动。
`rfc294-design-parity` 加一条：总纲 §3 矩阵里各模块层的“可以依赖”与这张表说的是同一组名字。矩阵的文字按这张表改四行（application、engine、infrastructure、inbound），理由写在行里。

| 层             | 可以取本模块的值                                                  | 另外可以取类型                          |
| -------------- | ----------------------------------------------------------------- | --------------------------------------- |
| domain         | domain                                                            | —                                       |
| application    | domain、application；engine 只在它不反过来取 application 的模块里 | public、`composition/required-ports.ts` |
| engine         | domain、engine；application 只在它不反过来取 engine 的模块里      | —                                       |
| infrastructure | domain、application、infrastructure                               | public、`composition/required-ports.ts` |
| inbound        | domain、application、public、inbound                              | —                                       |
| public         | domain、application、public，都是转出；实现与装配不行（RFC-736）  | —                                       |
| composition    | 都可以                                                            | —                                       |

- `public/` 是本模块对外的合同。里层用到同一个类型时取它，不另写一份；取值就绕远了，今天的 6 处（digital-employee 的 `runtimeService`，task-execution 的 `digitalEmployeeExecution`、`taskAgentRun` 与 `workgroupHostLedgerParticipant`，
  runtime-management 的 `agentInjection`，collaboration 的 `task-execution-adapter`）改从声明它的文件取。
- engine 要的端口声明在 `application/ports/`（矩阵本来就这样写），所以 infrastructure 不取 engine，今天也是 0 处。
- 模块目录里只许有这七样（加 `composition.ts`）。`application/adapters` 仍按它自己的规则。

### 4.2 14 处反向

| 谁取的                                                                                                                                         | 取什么                         | 之后                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ----------------------------------------------------------------- |
| `task-execution/infrastructure/taskExecutionRuntimeParticipants.ts`（4 处）                                                                    | 引擎、包装节点与合并恢复的装配 | 它整个就是装配，移到 `composition/`；里面一处判断随 §3 搬走       |
| `resource-catalog/infrastructure/` 的 `agentLaunchResourceOperations`、`workgroupLaunchResourceOperations`、`legacy/skill`、`legacy/skill-zip` | 按数据库取访问控制的操作       | 这组“每个数据库一份”的构造移到 infrastructure；装配与它们取同一份 |
| `resource-catalog/infrastructure/{databaseSkillContent,local/fileSkillContentBinding}.ts`（类型）                                              | 技能内容绑定的类型             | 类型移到 `application/ports/`                                     |
| `task-execution/infrastructure/executionKernelBinding.ts`                                                                                      | 当前执行上下文                 | `taskExecutionDbContext.ts` 移到 infrastructure                   |
| `task-execution/infrastructure/taskDriverLifecycle.ts`                                                                                         | 模块类                         | 从同层的 `taskExecutionModule` 取                                 |
| `task-execution/infrastructure/taskWorkspaceUploads.ts`                                                                                        | 上传的应用函数                 | 直接取 application                                                |
| `system-operations/infrastructure/local/doctorDiagnostics.ts`                                                                                  | 读配置                         | 直接用本层的函数；只为它存在的装配文件删除                        |

### 4.3 两处目录

- `intent/ports/`（2 个文件）与 `source-control/ports/`（2 个）并入各自的 `application/ports/`，取用处改路径。
- `task-execution/composition/taskDriveLegacy.ts` 改名 `taskDrive.ts`：它转出的两个工厂都在用，名字里的 legacy 说的是早已删掉的服务文件。

## 5. 谁先谁后

- `packages/frontend/src/lib/shown-node-run.ts`：`shownNodeRun(runs)`，规则是 D12。先后由 `packages/shared/src/nodeRunOrder.ts` 已有的 `isNewerNodeRun` 判。只有页面用它，所以放在前端。
- 取代四处：`components/TaskOutputPanel.tsx:72`、`lib/task-detail-tabs.ts:343`、`routes/tasks.detail.tsx:256`、`:1804`。
- 任务页还有两处取运行列表的最后一条，而列表按时间排：准备失败时“重试”打到哪一次（`findRepoPrepRetryTarget`）、提交记录先打开哪一个会话（`CommitRunRow`）。改用 `packages/shared` 已有的 `newestNodeRun`；时钟被拨回时，从前会指向较早的一次。
- 与今天的差别，逐种对过（今天取开始时间最晚的；行在铸出时就带当时的时间，真正开跑时改写成新的时间）：

| 情形                                       | 今天                       | 之后                                                                   |
| ------------------------------------------ | -------------------------- | ---------------------------------------------------------------------- |
| 一个节点有多片，片数多于名额               | 最近开跑的一片             | 正在跑的里面序号最大的一片：颜色都是“运行中”，点开的可能是另一片       |
| 最近开跑的一片先跑完，别的片还在跑         | “已完成”                   | “运行中”                                                               |
| 中断之后原地续跑的分片                     | 它（开始时间被改写）       | 它（正在跑）                                                           |
| 原地续跑的分片已经结束，后面的分片也结束了 | 它（开始时间被改写成最晚） | 序号最大的一片：从前画布可能是红的，之后是绿的，任务自己的状态不受影响 |
| 自动重试已经排上、还没开跑                 | 新的一次                   | 新的一次（它有开始时间，序号更大）                                     |
| 退回评审、答完追问之后的重跑，还没开跑     | 上一次                     | 上一次（新的一次还没有开始时间）                                       |
| 时间相同，或时钟被拨回                     | 看时间与列表次序           | 看序号，与服务端一致                                                   |
| 一次都没有开始，跳到失败的节点             | 列表里第一个               | 序号最大的                                                             |

- `lib/node-prompt.ts:30-32` 的最后先后改看 `seq`：它决定同一个会话里哪一次算最近，不影响下拉的次序（下一条）。
- 会话下拉按开始时间排（`components/node-session/SessionTab.tsx:149-152`、`:282-288`）是有意的：它给人看的是一条时间线，分片开跑的先后不同于铸出的先后。保留，在原处写明；`/node-runs` 应答的次序（`reviewRoundTiming.ts:85-103`）与结构化 diff 找“下一次写入”（`workspace-insight/application/structuralDiff/nodeScope.ts:34`）同理。
- 守卫（`tests/helpers/rfc629SharedProgramRules.ts`）删掉前端的四条例外，多认“两个开始时间相减”与“先取进局部变量再比”。新认到的是运行列表的 `api-timeline` 次序（`runHistory.ts:79`、`runSelection/table/reader.ts`、迁移的旧次序 `oracle/pickers.ts`），登记为时间线；
  同处的 `started-at` 次序只有用例在用，删除。其余 7 个文件 9 处例外原有理由不变。
- 启动诊断的两条文案（`i18n/zh-CN.ts:15427`、`:15431` 与英文对应的两条）改成按序号说。

## 6. 守卫说到做到

### 6.1 六条不变量

| 不变量                                     | 靠什么变成真的                                                                                             |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `composition-only-assembles`               | §3.1 的规则，全部装配文件；认不出的写法写进登记文字                                                        |
| `required-ports-are-stated`                | §3.3，`rfc521` 认得的写法扩到全部，范围写明是装配文件                                                      |
| `background-work-in-one-lifecycle-program` | §2.5                                                                                                       |
| `node-run-order-is-seq`                    | §5；按时间的几处逐条写明                                                                                   |
| `one-error-family`                         | §6.2；文字补一句“路由自己写的应答逐条登记”                                                                 |
| `use-cases-live-in-application`            | 文字改成守卫今天真的在判的：点名的用例入口不回到 infrastructure。`legacy/` 一段随 RFC-738 变成“目录不存在” |

### 6.2 路由自己写的应答

守卫数 `c.json / text / html / body(…, 4xx|5xx)`、`c.notFound()` 与 `new Response(…, { status: 4xx|5xx })`，今天 35 处，在 11 个文件里：登录回调 17、webhook 入口 6、恢复 3，其余九处是健康探针、数据库维护中、请求体超限、本机控制口、没有匹配的路由、试跑运行时与一个旧接口；
再数 WebSocket 升级被拒的应答（`platform/websocket/server.ts:237-241` 的 `wsError(code, message, status)`，9 个调用处，状态由参数传入）。
每条登记“文件、状态、为什么不能用统一格式”。其中两处请求体超限（`reviewRoutes.ts:45-55`、`resourcePackageRoutes.ts:114-123`）写的就是统一格式的字段、码与状态，改成抛 `DomainError`，字节不变。

### 6.3 以参数传入的错误码

冻结清单（`rfc662`）数的是 `new …Error('码', …)`。码不是字面量的写法有 40 种，今天只登记写法，看不见是哪些码。其中 7 种是把所在函数的参数直接传进去，`structural-diff-refs-failed` 就是这样被误记成已经没有了。
清单对这 7 种加一步：到同一文件和 import 它的文件里找调用处的字面量，逐个记进清单。其余（模板串、常量、`x.code`）仍只登记写法，并把这一点写进清单的说明。状态不变，条目变多。

### 6.4 其余种下去没红的

| 种的是什么                                                                            | 处置                                                               |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| application 取 `hono/http-exception`；engine 取 `node:fs`                             | 补：副作用与传输的规则覆盖 engine，包名按前缀认                    |
| 原始 SQL 插入 `node_runs`；原始 SQL 按 `started_at` 取运行                            | 补：对 SQL 文本认一次                                              |
| `['crewstation'].includes(mode)`                                                      | 补：部署模式的字面量出现在业务层的比较或集合里就算                 |
| 自带 HTTP 状态的错误类                                                                | 补：错误类里不许有数字状态的成员；外部平台应答的状态除外，逐个点名 |
| 第二套资源应用的生命周期；platform 里判断任务状态；同模块第二个写所有权或资源行的地方 | 不补：今天没有，靠名字或形状认会误伤；文字里不宣称守住了，由对账看 |
| infrastructure 里的缺省                                                               | 不在本 RFC（proposal §3）                                          |
| `counts.json` 的上限抬高 1                                                            | 有意不拦：抬高时必须写理由                                         |

## 7. 行为差异（全部）

看得见的：

1. 任务页挑哪一次运行（§5 的表）：画布的颜色、点节点打开哪一次、输出页取哪一次、跳到失败的节点。
2. 日志里的作业名：停止时六个作业各写一行 `lifecycle job stopped`（今天只有 `task-execution` 一行）；启动没有单独的一行，与别的作业相同。某一轮失败的那一行不变。
3. 换数据库等到超时的时候，错误文字、落库的明细与设置页说的是在等哪个作业：从前是 `task-execution`，之后是具体的作业名（`databaseMigrationDaemonAdmission.ts:261-271`，前端原样显示）。
4. 启动诊断的两条文案。
5. 托管实例停止时，工作区生命周期的作业不再多等一段（§2.4；今天最多等到它的 10 秒时限）。

看不见的：六个循环从启动的哪一刻开始计时有毫秒级的差别；托管的恢复作业停得比今天早（§2.1）；生产走不到的 409 `webhook-ingress-unavailable` 删除，前端没有它的文案。

除此以外：接口、WebSocket、命令行输出、归档、数据库里的字节与 SQL 语句都不变。

## 8. 失败模式

- **换数据库时某一轮一直不结束**：今天会等到暂停预算用完，这次切换失败，可以重试；之后相同，等的仍是最长的一轮（§2.2）。
- **第一次启动失败**：回退不带原因，按“其余”处理，在跑的一轮先跑完，驱动才停。`task-execution` 自己读配置失败时，今天六个循环已经开始计时、却不在句柄表里，要到最后关闭才停；之后没有这个窗口。
- **装配漏给一个零件**：装配这一侧要的，编译不过。模块自己的 application 声明为可以不给的，漏掉时编译照过：bootstrap 交下去的有 22 个是这样（实现门逐个试过），今天一个都没有漏。运行时不再有“没有登记”“没有配置”之类的回答来自替身；真的没有登记时，回答仍由原来的 application 代码给出。
- **判断搬错地方**：每条被搬的判断先在新地方有用例，再删旧处；HTTP、WebSocket、命令行、归档的对照覆盖接线。
- **作业名对不上**：程序启动时就报错（`daemon lifecycle missing or mismatched implementation`），已有用例。

## 9. 测试策略

新写的：

- 作业：三种停止各一条——一轮正在跑时换数据库，驱动在它之后收到停止；第一次启动失败，同样；关停时驱动先收到。`quiesce` 之后不再起新的一轮；多个作业各有一轮在跑时，等的是最长的一轮。六个作业的“这一轮要不要做”；热生效；换库失败回来，对账的基准不重取；
  “声明的时限等于生效的时限”对实例、运行期、后台、托管四段都断言；定时任务的一轮在 integration 有自己的用例。
- 常驻循环的守卫：三种写法各有正反例；没有登记的 `startInterval`、藏在同文件函数里的等待、自己重排的定时器各种一次；清单里作业名写错、多一条、少一条。
- 装配：规则自己的正反例（每种允许的写法一条，每种不允许的一条）；全量为 0；搬出去的每条判断一条用例。
- 替身：用例自己带的放 `tests/helpers/`；`rfc521` 的正反例加上新认的写法。
- 层次：`MODULE_LAYERS` 的正反例，值与类型各一；与总纲文字一致；一个模块两个方向都有时变红。
- 先后：`shownNodeRun` 的表格用例，§5 的表每行一条，加空列表；四处各一条“时间与序号不一致时按序号”。
- 守卫：§6.4 里写“补”的，每条种一次；六条不变量每条至少有一个种下去会变红的反例。

要一起改的旧用例由设计门按文件列出（作业 13 个、装配与搬动约 60 个、替身约 20 个、层次 4 个、先后 7 个、应答与错误码 6 个），动工时照它逐个改，改不改断言的理由写在提交里。最容易漏的几类：
逐字引用装配源码的（`rfc359-w8-runtime-participants-conformance`、`rfc476-task-delete-and-review-queue-owners`、`rfc713-application-work-guard` 等）、钉作业名单的（`rfc349-terminal-control-provider-fence:151`、`rfc379-daemon-lifecycle:51-123`）、
夹具里 `seq` 全是 0 或没有 `seq` 的（前端 `prompt-history-sort`、`task-output-panel`）。

集中验证：类型检查四个包；后端全量 SQLite、PostgreSQL 与 14 组预言用例两个引擎；共享与前端全量；守卫；文档门；构建与冒烟；HTTP（706 个请求）、WebSocket（11 个频道）、命令行（55 条）、归档（53 个文件）与改动前对照；端到端按 CI 的一组。

## 10. 设计门

2026-12-23，独立只读 subagent，只审功能；读码为主，在自己的副本里做了三类实验（种一个没有登记的循环、真实调度跑一次多分片任务、单独运行两种等待），没有跑 PostgreSQL 与托管部署。结论：方向对，照原文不能动工，11 处要先改文字。六种停止情形都推过，没有查到互相等。全部折入：

| 发现 | 原文的问题                                                                                                                                              | 改在哪里        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 1    | “已开始的运行里序号最大的”没有说怎么算已开始：行在排队时就带开始时间，多分片的节点在跑，画布却会显示“等待中”（真实调度量过，177 次里 131 次与今天不同） | D12、§5         |
| 2    | 六个作业放在后台表最前面不是今天的位置                                                                                                                  | §2.1            |
| 3    | 换数据库时逐个等会相加；关停也不是 30 秒封顶；对照评测放到 30 秒会让 `agent-workflow stop` 超时                                                         | D13、§2.2、§2.3 |
| 4    | 没有原因的停止、对账周期的基准都没有写                                                                                                                  | §2.1、§2.2      |
| 5    | 常驻循环的守卫认不出平台的几个入口与藏在函数里的等待，两类清单也装不下两处现有的循环                                                                    | §2.5            |
| 6    | 层次表漏了 `public/` 与 `required-ports`，照表做会当场变红                                                                                              | §4.1            |
| 7    | 替身不止 14 处，守卫认不出 `?.(…)` 与 `?? []`，“漏接就编译不过”说得过大                                                                                 | D6、§3.3        |
| 8    | 装配规则误伤正当的装配，又认不出几步连着等的函数                                                                                                        | §3.1            |
| 9    | 归处有一处写错、几处没写，task-execution 的一行不具体，两处放错层                                                                                       | §3.2            |
| 10   | “例外清单为空”达不到                                                                                                                                    | §5              |
| 11   | 行为差异不全                                                                                                                                            | §7              |

另有八条可以改的（等待有一处不同、四处相近的等待、WebSocket 的拒绝应答、40 种写法的口径、托管恢复作业从哪里交出、两个没有人用的选项、请求体超限可以直接改、过时的注释）也都折入。拿不准的三条：
操作声明能不能进 application——能，development-automation 的三个已经这样放；对照评测的一轮会不会超过 10 秒——D13 之后不再相关；托管取得执行权时各作业同时启动——第一轮最早在 1 秒之后，且都要先读配置，保留为实现门要实跑的一条。

## 11. 实现与实现门

### 11.1 与前几节的出入

动工时量出来不同、或有更直接的做法的，按节列在这里；没有列出的照原文。

作业（§2）

- `hosted-recovery-requests` 声明的停止时限是 10 秒，与托管一段的别的作业相同；§2.1 只写了前五个。
- 登记的循环是 48 处，不是 46 处：多出的两处是重启修复里新写的等待（托管部署等平台恢复应答、等前一个执行结束），都在一次调用之内。

装配（§3.2）

- 编排代理的注入由引擎自己选（它知道自己在派谁），不并进合成代理的注入规则；`launchConfiguration.ts` 里只剩“起哪一种”一处选择。
- `humanGate.ts` 留在 composition，只有“先核对再停下”搬进 `application/parkTaskAtHumanGate.ts`：造持久化本来就是装配。
- 托管的系统代理遇到用例替身走本机一族的那条分支删掉，没有搬：用例自己给替身。运行族的 `bind` 一律异步，同步的那一种只有用例在用；`runTaskAgentWithFamily` 进 application，两个只转手的文件删除。
- 事件中心改成一次装配好，为它写的延后门面删除。起任务 / 起员工要的权限点由登记任务来源的那一份给出，不另拼。
- 图式员工发布时查仓库：装配处把查仓库的端口整个交进去，“查不到就报错”由发布的用例自己判。跑校验时不再把已经解析过的校验配置再解析一遍。
- 持久工作的主人与守护进程自己的操作者放在 `identity-access/infrastructure/local/`，紧挨着登录凭据的准入：三样取的是同一份存储。
- 追问状态在 `collaboration/application/clarifyFollowup.ts`，恢复时旧关卡怎么办在 `application/recoverHumanGateOperations.ts`，紧挨着用它们的函数，没有另立目录。
- 终态工作区的收尾里“保留认领”的那一步归 task-execution。按进程号停进程树在 `task-execution/infrastructure/idleRunProcessTree.ts`。
- 一次执行结束后推进任务失败，由观察者记日志，不再往外抛；从前是装配处记了日志再抛，观察者接住就丢。

层次（§4）

- 矩阵除了改四行，还补了 `module public` 一行：它本来就在代码里，矩阵漏写。
- “每个数据库一份”的访问控制构造没有搬，删掉了：它只是备忘，造一份没有代价。登记的单例因此少一处（194 → 193）。

替身（§3.3）

- webhook 入口与重放的 `webhookDispatcher` 只被用来问“给了没有”，删掉，不改必填。两个 webhook 的用例接缝改成工厂，由应用点名；用例没有给接缝时用真的那一份，全仓只有 `bootstrap/daemonApplication.ts` 一处这样选。
- “恢复靠什么驱动”改成一个写明的零件（`restore`）：命令行交真的；守护进程只收下、列出、取消恢复，由下一次启动去做，写作 `STAGED_RESTORES_ONLY`。
- 数字员工的重试次数改必填之后，`getExecutionPolicy` 没有人调用了，删除；同样删掉的还有两个没有人取的凭据转出与 `composition/graphDeliveryJob.ts`。
- `limiters` 保留登记过的进程内缺省：生产真的在用。

守卫（§3.1、§6）

- 新规则的守卫沿用文件名 `rfc515-composition-assembly-only`。第 4 条只看交出去的函数答出来的东西；写在实参里的逐项抄写允许，登记文字里写明它看不见。
- 缺省共 88 处（连“为真才用”的写法一起数），分 14 类。没有“替身”这一类，而不是有这一类、数目为 0：出现一处替身就没有类别可归，直接红。
- 路由自己写的应答是 44 处，仍在 11 个文件里：认的写法比 §6.2 列的多，并跟进到导出的小函数。两处请求体超限改成抛 `DomainError` 时，`platform/http/verifiedBodyLimit.ts` 的参数由“怎么应答”改成“什么算太大”。
- 以名字传入的错误码比 §6.3 走得远：`case` 的分支、本地常量、换名与转出也跟；共 46 个码，单列一节，不与冻结的清单混在一起。
- 错误类里不许有数字状态的一条放进 `rfc721`，点名的例外三处。部署模式的一条还认“以两种模式为键的表”，点名的例外一处（迁移计划按记录下的部署给出能力）。
- 由几段拼起来的 SQL 文本认不出，写进登记文字。
- 共用守卫挑前端候选文件的条件放宽了，否则新写法落在它不看的文件里。

### 11.2 实现门

2026-12-24，独立只读 subagent，只审功能，在自己的副本里做。结论写的是 FAIL，只因为两条机械的：格式检查有五个文件没过、有一处没用到的 import；检视还在进行时已经修好。除此以外的结论是“可以发布，有几条该修”，没有查到影响使用者或已存数据的问题。

它实际跑过的：两棵树各起真的守护进程（换数据库时有一轮在跑、换库失败再重试、SIGTERM、托管的待命 → 主 → 丢租约 → 第二个进程接手），差别只有 §7 写明的；任务页的规则推了 28 种情形、枚举了 30,940 份运行列表；种下 45 处反向 import，全部被点名；56 个超大请求体的应答逐字节相同；49 处改坏，37 处有用例变红。

| 发现 | 说的是什么                                       | 处理                                                                                                         |
| ---- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| 1、2 | 格式、没用到的 import                            | 修好；发布前从仓库根跑整仓的 `lint` 与 `format:check`，不只看改过的文件                                      |
| 3    | 六个作业各跑哪一轮、多久一轮，接反了没有用例会红 | `rfc349-sqlite-daemon-pausable-writers` 逐字对每个作业的周期、日志里的名字、跑的那一轮、第一次启动之前做什么 |
| 4    | 判断写成展开就能通过装配规则                     | 省掉成员只认“给了没有”；现存的一处移进 resource-catalog 的 domain                                            |
| 5    | §8“漏给一个零件编译不过”说得过大                 | 图式员工的 `publication`、`changed` 改必填；文字写明哪些不在内                                               |
| 6    | 任务页另有两处按时间挑                           | 改用 `newestNodeRun`，各有用例（§5）                                                                         |
| 7    | 守卫认不出、开头也没有写的写法                   | 便宜的补上，其余写在各条规则的开头；两种误报（`Date.parse` 当成编解码、启动别人的作业当成循环）一起改掉      |
| 8    | §5 的表少一种情形                                | 补上                                                                                                         |
| 9    | 一处引文、一处计数、一条登记文字                 | 更正                                                                                                         |
| 10   | 十处改坏没有用例变红                             | 九处各补一条用例，把同样的改坏重新种下去，全部变红；余下一处是两份工具目录装载的先后，没有差别               |

第 7 条补认的：常驻循环的 `Bun.cron`、写在循环条件里的等待、改了名的 `timers/promises`；原始 SQL 的 `REPLACE INTO`、`MERGE INTO`、带库名前缀的表名、取最大最小的时间；装配里一串 `.then`、`forEach`、`Bun.file` / `Bun.write` / `Bun.$` 与 `fetch`；
没写类型的状态成员；部署模式的 `startsWith` / `includes`、存进常量的名字、只有一个键的表；里层的 `node:sqlite`、`Bun.sql`、`EventSource`、换名的 `fetch` 与从 `Bun` 里拆出来的方法。“等一会儿再调自己”试过又放弃：它会把取消子任务的递归当成循环，写在开头。

## 12. 上库

2026-12-24 七个提交一次推送。本 RFC 四个：`92d6ff978`（T2，循环成为登记的作业）、`b45171101`（T3，层次）、`21410605f`（T4，装配与替身）、`a3c1c1461`（T5、T6，任务页与守卫的文字）。另三个是做这件事时找到的旧缺陷，各成一个提交：`0f39bc7c8`（托管部署能删掉技能文件了）、`43920b427`（读不到技能的旧内容时，保存不再把没带的部分写空）、`fc2c535fc`（旧备份恢复的用例改成每个版本一条，macOS 夜跑不再超时）。每个提交自己过类型检查，主线上的每棵树与测过的相同。

CI：`fc2c535fc` 的主 CI run 51584911554，28 格通过、3 格按设计跳过，含 macOS 端到端；同一提交触发的真实运行时、git 协议、windows-platform、视觉与维护五条也全部通过。

推送前跑过的：

| 跑了什么                                 | 结果                                                                                                                                                                                                                                                      |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 后端核心层，SQLite，第一轮               | 25,957 过，9 红：三条守卫（一条指出一处真的放错：内核用的函数放在了内核目录外，已挪；其余是名单没有跟着改）、一条路径过滤、两条断言的是删掉的缺省、一条替身少了新函数、一条证据清单点名的用例改了名、一条是本机没有真实运行时的误报；其余八条改后重跑都过 |
| 后端核心层，SQLite，最终的树             | 25,992 过，2 红：同一条误报，与 `rfc632` 的一条在满载时到了 15 秒上限（单独跑 11 条全过）                                                                                                                                                                 |
| 迁移层，SQLite                           | 3,191 过                                                                                                                                                                                                                                                  |
| 改到的用例；十四组黄金用例等，PostgreSQL | 2,505 过；1,603 过                                                                                                                                                                                                                                        |
| 守卫与读源码的用例，实现门修完之后       | 12,040 过，3 红：同一条误报，与两条要求重新生成池名单的，照做后都过                                                                                                                                                                                       |
| 前端；shared；system-mocks               | 8,475；2,462；69                                                                                                                                                                                                                                          |
| 端到端核心集，本机 macOS                 | 95 过                                                                                                                                                                                                                                                     |
| 与改动前对照                             | HTTP 706 个请求在两个引擎上相同；命令行 55 条只差编号、时间与大小；归档 53 个文件逐字节相同；WebSocket 11 个频道里 10 个相同，观测频道只是合帧不同                                                                                                        |

## 13. RFC-294 演进与余项

- 本 RFC 之后 §14 的 24 行都有守卫证明；矩阵与登记表成为代码可核对的数据。
  （2026-12-24 改正，见 RFC-739：第 24 行“上限随实测收紧”当时不成立，有几个上限留在实测值之上，由提交 `80204d51b` 收紧；第 9 行的守卫只看了各模块的装配，`bootstrap/` 的部分由 RFC-739 补上。）
- 余项与 owner：技能用例迁出 `legacy/`，连同技能存储的缺省（RFC-738）；其余 14 处 infrastructure 缺省、没有人传的选项（RFC-735 §7，各随文件下一次改动）；application 里的可选依赖没有守卫，写在 `required-ports-are-stated` 的文字里。
