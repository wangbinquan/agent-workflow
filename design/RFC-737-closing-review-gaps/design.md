# RFC-737 设计：常驻作业都登记，装配只装配，守卫说到做到

基线：main 的 `f7e93d591`（RFC-736 发布后）。发现的编号指[收口之前的独立对账](../RFC-294-backend-layered-target-architecture/review-2026-12-23.md)。

## 0. 裁定（按用户 2026-12-04 授权，可推翻）

| 编号 | 裁定                                                                                                                                                                          | 理由                                                                                                       |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| D1   | 判据不收窄，改代码。对账给的另一条路是把 §14 与登记表的文字改到守卫认得的范围                                                                                                 | 这些判据本来就写对了：没登记的循环已经自己长出来过一次。收窄文字等于把它合法化                             |
| D2   | 六个循环改用已有的轮询作业（`createPollingDaemonRuntimeHandleFactory`），只给它加一个选项；不新造一种作业                                                                     | 平台已经有四种作业外形，六个循环的形状就是“隔一段时间做一轮”                                               |
| D3   | “这一轮要不要做”（开关、是否到期）留在各自模块的 application；bootstrap 只声明名字、周期与停止时限                                                                            | 开关是业务规则；周期与停止次序是程序的事                                                                   |
| D4   | 装配文件＝`modules/*/composition.ts`、`modules/*/composition/**`、`bootstrap/daemonModules/**`。`bootstrap/` 其余文件是程序本身（启动次序、停止、失败处理、切换数据库），不算 | 前三样做同一件事：造零件、交出去。程序本身必须有判断，它的结构由 RFC-379 / 621 的作业表看着                |
| D5   | 交出去的函数里没有判断；装配函数自己只可以问两件事：某个零件给了没有、它是哪一种（`kind`）                                                                                    | 前者在每次调用时执行，是产品行为，应当在有单元测试的层里；后者只在启动时执行一次，决定用哪个零件，正是装配 |
| D6   | 装配里的替身全部改必填，用例自己带替身；生产真的在用的缺省改由 bootstrap 点名交入                                                                                             | 漏接一条线要在编译时发现。RFC-735 清点时找到过一条漏接了四个月的线，读它的地方正是“没给就当没有”的写法     |
| D7   | 层次矩阵写成一张数据表，守卫用它判代码，另一条用例用它核对总纲 §3 的文字                                                                                                      | 今天矩阵是文字、守卫是一串分支，两边各说各的，漏掉的方向看不出来                                           |
| D8   | 入站适配器可以取**本模块** application 与 domain 的值；别的模块仍只许 `public/`                                                                                               | 今天有 44 处这样写。绕道自己的 `public/` 只会多出没有外人取的名字，正是 RFC-735 清掉的东西                 |
| D9   | 一个模块里 application 与 engine 之间只有一个方向，由守卫逐模块判：task-execution 是引擎在上，development-automation 与 workspace-insight 是算法库在下                        | 今天就是这样，没有一个模块两个方向都有；总纲没有写清 engine 有两种用法                                     |
| D10  | 路由自己写的 4xx / 5xx 应答保留原样，登记成精确清单并写明理由                                                                                                                 | 它们是发布过的字节：登录回调页、webhook 发送方与健康探针读的就是这些。改成统一格式会改接口                 |
| D11  | “到时间或者被叫停就返回”的等待合成平台里的一个函数；还要能被中途叫醒的四处不并                                                                                                | 前一种写了八遍，一模一样；后一种各有各的叫醒语义，合并会改行为                                             |

## 1. 怎么量的

三把尺子都直接变成守卫，量的和锁的是同一段代码：

- **装配规则**（`tests/architecture/wiringFiles.ts` 的 `wiringFindings`）：380 个装配文件，148 处，在 38 个文件里——流程 6（`try` 2、`throw` 4）、判断 60、形状翻译 24、JSON 编解码与校验 58。
- **替身**（`rfc521` 扩展后）：缺省一侧是名字、成员、函数或带方法的对象的共 51 处；其中取当前时间 17 处、取新编号 7 处、安装目录 9 处，另有常量、环境变量与一个可选的同步读法共 4 处，都是中性缺省，登记类别即可；真正的替身 14 处（§3.3）。
- **模块内的方向**：infrastructure → composition 14 处；inbound → application 25、inbound → domain 19；engine → application 19（只有 task-execution）；application → engine 18（development-automation 9、workspace-insight 9）；其余越层方向都是 0。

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

- 定时任务是 integration 的事：它的循环今天在 task-execution 里，靠 bootstrap 把“跑一遍”交进去。之后由 integration 的 application 交出“一轮”，task-execution 不再知道有定时任务。
- `modules/task-execution/application/providerBackground.ts` 只剩它本来该管的：启动时的自动恢复、暂停 / 继续 / 停止 / 关闭任务驱动。`createRestartableLoop` 删除。
- 六个作业排在后台作业表的最前面。停止按表的反序进行，所以它们仍在其他后台作业之后、任务驱动之前停，和今天的位置相同；托管的一个按既有规则排在托管作业一段。
- 停止时限都写 30 秒：今天它们算在 `task-execution` 的 30 秒里。

### 2.2 停止的次序

今天的次序有两种，都要保持：

| 时机               | 今天                                                                                               | 之后怎么做到                                                                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 换数据库（或迁移） | 先等在跑的那一轮结束，再让任务驱动停。反过来的话，那一轮正要起的任务会被拒绝，定时任务会记一次失败 | 轮询作业加选项 `finishTickBeforeDrivers`：这时它的 `stop` 等那一轮结束才返回；`stopAndDrainHandles` 逐个等 `stop`，所以排在后面的 `task-execution` 自然在其后 |
| 关停               | 先叫停任务驱动，再等那一轮。那一轮可能正等着某个驱动结束，反过来会互相等                           | `stop` 立即返回，`drain` 等那一轮；与别的轮询作业相同                                                                                                         |

`task-execution` 自己的暂停随之简单：换数据库时等启动恢复结束、停驱动；关停时先停驱动。

### 2.3 声明的时限就是生效的

`bootstrap/daemonLifecycleProgram.ts:292` 把后台作业的时限一律改成 10 秒，改为取声明的值。受影响的只有 `review-experiments`（声明 30 秒）与新的六个；其余声明本来就是 10 秒。
时限只在关停时有用，从各自的 `stop` 开始算、彼此重叠，所以关停的总时长仍以最长的一个为界，即今天就有的 30 秒。

### 2.4 一个等待函数

`platform/background/interruptibleWait.ts`：`waitOrAborted(ms, signal)`，到时间或信号中止就返回，定时器与监听都收掉。取代八处手写：`bootstrap/daemonProviderRuntimeHandles.ts`、`platform/crewstation/subtaskStream.ts`、
task-execution 的 `workspaceCommandReconciliation`、`executionSettler`、`execution`、`taskRoomCommands`、`deferredRepositoryPreparation`，source-control 的 `workspaceLifecycle`。逐处核对返回时机；有一处不完全相同就留着并写明。
不并的四处要能被中途叫醒：`run-observability` 的两处、`intent` 的 `queuedResumption`、`platform/events/committed/workerDefinitions.ts`。

### 2.5 守卫

`rfc529`（周期定时器）加一条“常驻循环都有主”。它在 `modules/` 里认两种写法：

1. 自己重排的定时器：`setTimeout` 的回调（含它 `then` / `finally` 里的）又调到设它的那个函数；
2. 带等待的循环：循环体里等 `Bun.sleep`、`setTimeout` 的 Promise、`sleep`、`waitOrAborted`。

认到的每一处都在一份精确清单里，写明它属于哪个作业（名字必须在生命周期程序的表里），或“只在一次调用之内”（写明那次调用是什么）。多一处、少一处、作业名对不上，都红。装配文件里不许有任何定时器。

## 3. 装配只装配

### 3.1 规则

一个装配文件里：

1. 没有循环、`switch`、`try`、`throw`；
2. 交出去的函数里没有 `if`、三元、`&&`、`||`。装配函数自己可以按“给了没有”（与 `undefined` / `null` 比、`'x' in y`）和“哪一种”（`y.kind === '…'`）选零件；`...(x === undefined ? {} : { x })` 与“按键记住同一个实例”两种写法哪里都可以；
3. 交出去的函数不把一条记录逐个成员抄成另一个对象；
4. 没有 JSON 编解码，没有校验规则，不 import zod。

“交出去的函数”指装配函数里面定义的函数，和这个文件里只被它们用到的函数。`??` 不在第 2 条里：它给的是缺省值，由 `rfc521` 逐个判（§3.3）。
原来的 `rfc515`（循环、`switch`、`try`、`throw` 与禁止的 import）并入这条规则，`composition/` 目录的分支计数随之退役，由它取代。

### 3.2 归处

规则归 domain，按请求做的事归 application，读写与外部形状归 infrastructure。搬动时不改判断本身；每一条判断在新地方有单元测试，没有的补上。

| 装配文件                                                                                         | 里面的是什么                                                                                                                                                       | 归处                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `digital-employee/composition.ts`（46 处）                                                       | 工具与岗位的视图；谁能看见一个员工 / 工具 / 岗位（归档的当作已消失，平台工具当作公开的内置工具）；类型包与平台工具目录的 JSON 编解码与校验；重试次数从哪里来       | `application/authoringViews.ts`、`application/authoringAccess.ts`、`application/adapters/{typePackageCodec,platformToolCatalog}.ts`；重试并入运行时服务 |
| `event-center/composition.ts`                                                                    | 两份订阅目录合成一份；投递、事件与来源的五处映射；目录的 JSON                                                                                                      | `application/{routingDirectories,eventCenterViews}.ts`                                                                                                  |
| `development-automation/composition.ts`、`composition/{employeeTypePackage,graphDevelopment}.ts` | 按版本读出模板与校验配置并解析；子任务与审批的视图；类型包的 JSON；图式员工的详情投影                                                                              | `infrastructure` 的版本读取交出解析好的内容；其余进 `application/`                                                                                      |
| `bootstrap/daemonModules/digitalEmployee.ts`                                                     | 两份平台工具目录合成一份；按计划是不是图式分派工作区与平台工作项；图式员工的默认工具                                                                               | `development-automation/application/adapters/`：它拥有图式计划，知道怎么认                                                                              |
| `bootstrap/daemonModules/developmentAutomation.ts`                                               | 一次执行结束后推进任务：步数用完或失败时记日志                                                                                                                     | `development-automation/application/`                                                                                                                   |
| `bootstrap/daemonModules/` 其余 6 个                                                             | 终态工作区收尾失败时记日志；身份没有准入时报哪个码；代码托管连接的世代；四类数字员工资源的访问控制按类型分派；归档任务的抄写                                       | 各归被它包着的模块：integration、identity-access、resource-catalog、task-execution                                                                      |
| `collaboration/composition/`                                                                     | 追问状态附到轮次上；恢复时旧版本的关卡清掉还是留给主人                                                                                                             | `application/clarify/`、`domain/`                                                                                                                       |
| `identity-access`、`integration`、`intent` 的 `composition/`                                     | 持久工作的主人是否还在；没有读权限时不给计数；webhook 入口能不能用；运行时只给名字与协议                                                                           | 各自的 application；intent 的一处由查询直接答                                                                                                           |
| `resource-catalog/composition/`                                                                  | 资源包的预览与回执；插件装好的结果；任务镜像 MCP 探测的请求格式；命令参数的格式                                                                                    | `application/`；探测的请求格式随它的 helper 进 infrastructure                                                                                           |
| `run-observability/composition/runObservation.ts`                                                | 统计覆盖到哪里；页面同时算几个                                                                                                                                     | `application/projection/`、`application/statistics/`                                                                                                    |
| `source-control/composition.ts`                                                                  | 员工工作区：整件事在卷里做，还是在本机做                                                                                                                           | `application/`                                                                                                                                          |
| `system-operations/composition.ts`                                                               | 只造一次的备份准备                                                                                                                                                 | 改写成 `??=`，同文件已有的写法                                                                                                                          |
| `task-execution/composition/`（12 个文件）                                                       | 启动配置的两种来源；两族运行可能同步也可能异步地造好；编排代理的注入；分支没有激活；准入；输出怎么读；对照评测看运行时支不支持；托管的系统代理遇到用例替身时走本机 | 引擎与 application 各归各处；读输出归 infrastructure                                                                                                    |

### 3.3 替身

| 哪里                                                          | 缺省是什么                                                           | 生产给不给         | 之后                                            |
| ------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------ | ----------------------------------------------- |
| `system-operations/composition.ts:360`                        | 本地 PostgreSQL 备份协调器                                           | 命令行一路不给     | 必填，命令行一路点名交入                        |
| `task-execution/composition/taskIdleTimeout.ts:35`            | 按进程号停掉进程树                                                   | 不给               | 必填，由守护进程点名交入                        |
| `event-center/composition.ts:223`                             | 起任务 / 起员工各要哪个权限点                                        | 不给，也没有别人给 | 必填，由 bootstrap 用各模块自己声明的权限点拼成 |
| `task-execution/composition/actionExecutionEnvironment.ts:81` | 本机的工作区文件列举                                                 | 给                 | 必填                                            |
| `digital-employee/composition.ts:360`、`:422`、`:452`         | 空的工具目录、答 `null` 的连接目录、答“没有登记处理程序”的平台工作项 | 给                 | 必填                                            |
| `event-center/composition.ts:234`、`:274`                     | 空的订阅目录、固定的重试次数                                         | 给                 | 必填                                            |
| `task-execution/composition/codeHostNodeExecution.ts:149`     | 一调就报“没有配置”的代码托管请求                                     | 给                 | 必填                                            |
| `task-execution/composition/agentNodeExecution.ts:294`        | 什么也不做的“运行结束”观察者                                         | 给                 | 必填；观察者由装配总是造好                      |
| `run-observability/composition/runObservation.ts:243`         | 不出声的错误上报                                                     | 给                 | 必填                                            |
| `resource-catalog/composition/executionContractResource.ts:6` | 没有隐含声明                                                         | 给                 | 必填                                            |

第 14 处是 `resource-catalog/composition/mcpProbeOperations.ts:30` 的缺省参数，它是用例的接缝，生产的调用处写着 `input.testSeams?.…`：改成必填，由调用方写 `() => undefined`。
`rfc521` 随之多认三种写法（取自别处的名字或成员、带方法的对象、函数），时间、编号、路径与常量按类别登记，“适配器”一类仍是 0，这一次是真的。

## 4. 层次

### 4.1 一张表

`tests/architecture/rfc294Target.ts` 加 `MODULE_LAYERS`：每层可以取本模块的哪些层，值与类型分开写。`moduleLayerViolations` 的本模块方向由它判；已有的、问别的事的规则（副作用、持久化面、别的模块）不动。
`rfc294-design-parity` 加一条：总纲 §3 矩阵里各模块层的“可以依赖”与这张表说的是同一组名字。矩阵的文字改两行（inbound、engine，D8 与 D9），理由写在行里。

| 层             | 可以取本模块的                                                    |
| -------------- | ----------------------------------------------------------------- |
| domain         | domain                                                            |
| application    | domain、application；engine 只在它不反过来取 application 的模块里 |
| engine         | domain、engine；application 只在它不反过来取 engine 的模块里      |
| infrastructure | domain、application、engine 声明的端口类型、infrastructure        |
| inbound        | domain、application、public、inbound                              |
| public         | domain、application、public，都是转出；实现与装配不行（RFC-736）  |
| composition    | 都可以                                                            |

模块目录里只许有这七样（加 `composition.ts`）。`application/adapters` 仍按它自己的规则。

### 4.2 14 处反向

| 谁取的                                                                                                                                         | 取什么                         | 之后                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ----------------------------------------------------------------- |
| `task-execution/infrastructure/taskExecutionRuntimeParticipants.ts`（4 处）                                                                    | 引擎、包装节点与合并恢复的装配 | 它整个就是装配，移到 `composition/`                               |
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

- `packages/shared/src/nodeRunOrder.ts` 加 `latestStartedNodeRun(runs)`：已开始的里面 `seq` 最大的；一个都没开始时，全部里面 `seq` 最大的。先开始才算，是原来就有的用意：重跑还在排队时，页面继续显示上一次。
- 取代四处：`components/TaskOutputPanel.tsx:72`、`lib/task-detail-tabs.ts:343`、`routes/tasks.detail.tsx:256`、`:1804`。每处原来在没有运行、都没开始时答什么，逐处对过再换。
- `lib/node-prompt.ts:30-32` 的最后先后改看 `seq`。
- `tests/helpers/rfc629SharedProgramRules.ts:627-639` 的四条例外删空；守卫多认“两个 `startedAt` 相减”和“先取进局部变量再比”。
- 启动诊断的两条文案（`i18n/zh-CN.ts:15427`、`:15431` 与英文对应的两条）改成按序号说。

## 6. 守卫说到做到

### 6.1 六条不变量

| 不变量                                     | 靠什么变成真的                                                                                             |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `composition-only-assembles`               | §3.1 的规则，全部装配文件                                                                                  |
| `required-ports-are-stated`                | §3.3，`rfc521` 认得的写法扩到全部                                                                          |
| `background-work-in-one-lifecycle-program` | §2.5                                                                                                       |
| `node-run-order-is-seq`                    | §5                                                                                                         |
| `one-error-family`                         | §6.2；文字补一句“路由自己写的应答逐条登记”                                                                 |
| `use-cases-live-in-application`            | 文字改成守卫今天真的在判的：点名的用例入口不回到 infrastructure。`legacy/` 一段随 RFC-738 变成“目录不存在” |

### 6.2 路由自己写的应答

守卫数 `c.json / text / html / body(…, 4xx|5xx)`、`c.notFound()` 与 `new Response(…, { status: 4xx|5xx })`。今天 35 处，在 11 个文件里：登录回调 17、webhook 入口 6、恢复 3，其余九处是健康探针、数据库维护中、请求体超限、本机控制口、没有匹配的路由、试跑运行时与一个旧接口。
每条登记“文件、状态、为什么不能用统一格式”。其中两处请求体超限（`reviewRoutes`、`resourcePackageRoutes`）写的就是统一格式：对照字节，相同就改成抛 `DomainError`，不同就登记。

### 6.3 以参数传入的错误码

冻结清单（`rfc662`）数的是 `new …Error('码', …)`。码由参数传入的有 40 种写法，今天只登记写法，看不见是哪些码，于是 `structural-diff-refs-failed` 被误记成已经没有了。
清单加一步：错误类的第一个参数是所在函数的参数时，到同一文件和 import 它的文件里找调用处的字面量，逐个记进清单。状态不变，条目变多。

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

proposal §4 的四处。除此以外：接口、WebSocket、命令行输出、归档、数据库里的字节与 SQL 语句都不变。

## 8. 失败模式

- **换数据库时某一轮一直不结束**：今天就会等，新作业照样等；没有变长也没有变短。
- **装配漏给一个零件**：编译不过。运行时不再有“没有登记”“没有配置”之类的回答来自替身；真的没有登记时，回答仍由原来的 application 代码给出。
- **判断搬错地方**：每条被搬的判断先在新地方有用例，再删旧处；HTTP、WebSocket、命令行、归档的对照覆盖接线。
- **作业名对不上**：程序启动时就报错（`daemon lifecycle missing or mismatched implementation`），已有用例。

## 9. 测试策略

- 作业：两种停止次序各一条（一轮正在跑时换数据库，驱动在它之后收到停止；关停时驱动先收到）；六个作业的“这一轮要不要做”；热生效的用例照旧；“声明的时限等于生效的时限”对全部作业；定时任务的一轮在 integration 有自己的用例。
- 装配：规则自己的正反例（每种允许的写法一条，每种不允许的一条）；全量为 0；搬出去的每条判断一条用例。
- 替身：用例自己带的放 `tests/helpers/`；`rfc521` 的正反例加三种写法。
- 层次：`MODULE_LAYERS` 的正反例；与总纲文字一致；一个模块两个方向都有时变红。
- 先后：`latestStartedNodeRun` 的表格用例（时间相同、时钟拨回、都没开始、空）；四处各一条“时间与序号不一致时按序号”。
- 守卫：§6.4 里写“补”的，每条种一次。
- 集中验证：类型检查四个包；后端全量 SQLite、PostgreSQL 与 14 组预言用例两个引擎；共享与前端全量；守卫；文档门；构建与冒烟；HTTP（706 个请求）、WebSocket（11 个频道）、命令行（55 条）、归档（53 个文件）与改动前对照；端到端按 CI 的一组。

## 10. 设计门

（待填）

## 11. 实现门

（待填）

## 12. 上库

（待填）

## 13. RFC-294 演进与余项

- 本 RFC 之后 §14 的 24 行都有守卫证明；矩阵与登记表成为代码可核对的数据。
- 余项与 owner：技能用例迁出 `legacy/`，连同技能存储的 18 处缺省（RFC-738）；其余 14 处 infrastructure 缺省、没有人传的选项（RFC-735 §7，各随文件下一次改动）。
