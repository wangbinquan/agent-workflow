# RFC-736 设计：里面三层只往里取

基线：RFC-735 发布后的 main。领域层与公共入口的数目由 `outwardLayerImports`（`packages/backend/tests/architecture/rfc294Gates.ts`）给出，逐条清单在 `rfc376-structural-guards.test.ts` 的 `outward-layer-imports`。
应用层的 8 处由同一条规则加上 §2.4 的判据量出。本文的数字与“哪些守卫会红”都在两份试做的副本上核对过（§7）。

## 0. 裁定

| 编号 | 裁定                                                                                                                                                                                                                                                                                                                                                                             | 理由                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1   | 一个类型声明在使用它的最里面那一层。领域文件用到的，声明在 `domain/`；端口文件不再留第二个名字。公共入口**只**转出别的模块真的在取的那几个。                                                                                                                                                                                                                                     | 领域层不能指向外层。端口里留转出，或者公共入口转出没人取的名字，等于一个东西两个出处（RFC-735 刚把这种名字清零，计数的上限是 0）。                                                                                                                                                                                                                                                                                                                                                 |
| D2   | `domain/` **可以引用别的模块公共入口里的类型，不取值**。RFC-294 design §3 原文把“其他模块任何文件”列为禁止，随本 RFC 改这一格。                                                                                                                                                                                                                                                  | 今天有七处：对方发布的不透明引用（`WorkspaceRef`、`RepositoryRef`、`PreparedHumanGateRef`）、冻结快照与绘图意图的形状（`FrozenWorkgroupGroup` 等），和一个参与者的入参（`MemoryMembershipUnfuseSelector`）。领域对象要存、要带这些值，就得说出它们的类型；在本域另写一份会变成两个出处。类型在编译后不存在，不会载入对方的文件；方向仍受 §3.1 的依赖图约束。                                                                                                                       |
| D3   | `public/` 交出的**值**只能声明在本模块的 `domain/` 或 `application/`，或者是写在入口里、随合同的常量（2026-12-24 改正，RFC-739：当时已有四个，三份事件目录与一个事件引用；函数与类不在入口里声明，由守卫看着）。需要数据库句柄、驱动或文件的能力写成接口，实例由 bootstrap 从对方的 `composition` 取来交入。带句柄的函数类型不进 `public/`，由收下它的模块写在自己的绑定接口里。 | 与现有的跨模块参与者（`TaskExecutionParticipantBindings` 的二十几个成员）同一种做法，实现只在一处选定。公共入口里出现句柄或函数类型，会被 `public-surface-deviations`（上限 0）判为偏离。                                                                                                                                                                                                                                                                                          |
| D4   | 不碰句柄的纯函数归 `application/` 或 `domain/`，照旧经 `public/` 交出。                                                                                                                                                                                                                                                                                                          | 纯函数没有可选的实现，不值得绕一道装配。                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D5   | “有哪些运行时”是领域事实，声明一次（`RUNTIME_KINDS`），联合类型由它导出；驱动表以它为键，缺一个或多一个都编译不过；先后照旧（opencode 在前，预置运行时的次序由它而来）。各运行时**能做什么**仍由各自的驱动声明，经接口交出。                                                                                                                                                     | 今天联合类型写了两遍（公共类型、`drivers/types.ts:52`），键列了两遍（驱动表、`crewstation/runtimeManagementEffects.ts:99`），`runtimeProfileRows.ts` 与 task-execution 的三处又各自把两个名字拼出来，“是不是已知的运行时”要载入两套驱动才能回答；这几处都改取这一份。不依赖 runtime-management 的模块（intent、resource-catalog）、`platform/crewstation` 与存进库或走线的格式（枚举、解析）保留自己的写法。能力声明描述的是适配器怎么观测（例如“退出后读清单文件”），属于适配器。 |
| D6   | `platform/logging/redact.ts` 移到 `platform/contracts/redact.ts`。                                                                                                                                                                                                                                                                                                               | 它是纯文本函数，不写日志；领域可以依赖 `platform/contracts`，不可以依赖 `platform/logging`。                                                                                                                                                                                                                                                                                                                                                                                       |
| D7   | 领域与应用两层从平台取的**值**，必须来自“自己不碰文件、进程、网络、数据库客户端，载入的文件也不碰”的平台文件。两样点名除外：应用层的日志（`platform/logging/logger`），system-operations 的数据库升级编排取的冻结升级源码（`platform/persistence/migration/`）。                                                                                                                 | 应用文件自己不许碰这些，早有规则（`application-direct-effect-files`，上限 0）；从平台转一手就看不见。日志是每一层都要写的机制。冻结的升级源码重放旧版本的行为，不随重构改（RFC-735 design §0 第 1 条），所以不去拆它；取它的只有升级旧库的那几个文件。                                                                                                                                                                                                                             |
| D8   | 平台里的纯函数、常量与读写文件的代码放在同一个文件里的，拆成两个文件；只有一个使用者的，搬到使用者身边。                                                                                                                                                                                                                                                                         | 取前者的人不该带进后者。拆开之后规则不需要例外清单。                                                                                                                                                                                                                                                                                                                                                                                                                               |

## 1. 三十一处各去哪里

### 1.1 领域层（15 处，12 个文件）

| 领域文件                                                                                       | 今天从哪里取                                                                        | 之后                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resource-catalog/domain/tokenReadRedaction.ts`、`task-execution/domain/tokenReadRedaction.ts` | `@/platform/logging/redact`                                                         | `@/platform/contracts/redact`（D6；另有 10 个生产文件、6 个测试文件与 `tests/perf/run.ts:33` 改路径。最后这个没有类型检查看着，由性能一档的 CI 运行）                                                            |
| `resource-catalog/domain/workflowValidator.ts`                                                 | `../public/types` 的三个校验覆盖层类型                                              | 新文件 `domain/workflowValidationOverlays.ts`；`public/types` 转出。校验器太大，端口与 intent 不该为取一个类型去引用它，所以单独成文件                                                                           |
| `runtime-management/domain/runtimeProfile.ts`                                                  | `../public/types` 的六个类型                                                        | 就声明在这个文件里（连同 `EMPTY_RUNTIME_PROFILE`）；`public/types` 转出其中别的模块在取的，`RuntimeProfileInput` 不转                                                                                            |
| `source-control/domain/repositoryLaunchRef.ts`                                                 | `../public/types` 的七个不透明引用                                                  | 就声明在这个文件里；`public/types` 转出四个，`RepositoryPreparation{ReceiptRef,StopReceipt,DiagnosticsRef}` 模块外没有生产代码取，不转                                                                           |
| `source-control/domain/repositoryPreparationFacts.ts`                                          | `../ports/repositoryWorkspaceStore` 的整行类型，只用三个字段                        | 参数写成这三个字段的结构；端口的行天然满足                                                                                                                                                                       |
| `task-execution/domain/ownership.ts`                                                           | `../public/participants` 的 `OwnershipToken`                                        | 就声明在这个文件里，不再对外转出（RFC-294 §3.4 本来就说 task-execution 不交出它）                                                                                                                                |
| `task-execution/domain/portArtifacts.ts`                                                       | `../application/ports/portArtifactContent` 的 `PortArchive`、`PortArchiveItem`      | 这两个类型在 `platform/content/locations/portArchive.ts` 已有一份逐字段相同的，用那一份，端口里的删掉，字段的说明搬过去                                                                                          |
| `task-execution/domain/taskCreation.ts`（2 处）、`taskCreationRows.ts`（2 处）                 | `../application/ports/{taskCreation,taskExecutionGenerations}`                      | `TaskCreationInput`、`TaskCreationReceipt` 进 `domain/taskCreation.ts`；代次的类型、常量与 `initialTaskExecutionGeneration` 进新文件 `domain/taskExecutionGeneration.ts`。端口文件只留参与者接口与“开一代”的入参 |
| `task-execution/domain/taskEngine.ts`（2 处）                                                  | `../application/drive/taskDriveTypes`、`../application/ports/taskExecutionTopology` | `TaskEngineContext`、`TaskEngine` 是引擎的合同，不是领域概念：移进已有的 `application/ports/taskEngine.ts`。领域文件只留结果的类型与换算                                                                         |
| `task-execution/domain/workflowSyncPreview.ts`                                                 | `../application/ports/nodeRunQueries` 的整行类型，只用五个字段                      | 参数写成这五个字段的结构（`SyncedNodeRun`）                                                                                                                                                                      |

### 1.2 公共入口（8 处，5 个文件）

| 入口今天转交的                                                                    | 谁在用                            | 之后                                                                                                                                                                                   |
| --------------------------------------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `collaboration`：`createWorkgroupClarifyAskGate`                                  | 只有 bootstrap                    | `collaboration/composition.ts`。`collaboration/public/participants.ts` 从此只剩注释，删去；公共入口从 55 个文件变成 54 个                                                              |
| `runtime-management`：`isRuntimeMcpTestEligible`                                  | 模块外只有 bootstrap              | `runtime-management/composition/runtimeDrivers.ts`；它的入参类型随之离开 `public/types`，写在实现文件里                                                                                |
| `runtime-management`：`isKnownRuntimeKind`                                        | task-execution 三处               | `domain/runtimeProfile.ts`（D5），照旧经 `public/queries` 交出                                                                                                                         |
| `runtime-management`：`runtimeDriverCapabilities`、`detectRuntimeSessionNotFound` | task-execution 四处               | §2.1 的两个接口                                                                                                                                                                        |
| `task-execution`：`prepareConsumedInputs`                                         | 本模块与 collaboration 的评审派发 | 纯函数，移到 `application/consumedInputs.ts`，照旧经 `public/participants` 交出（D4）                                                                                                  |
| `task-execution`：`selectPortArtifactReader`                                      | collaboration 与本模块的一个路由  | 纯函数，移到 `application/portArtifacts.ts`，同上                                                                                                                                      |
| `task-execution`：`fenceTaskWrite`、`withTaskExecutionWrite`                      | collaboration 的两个存储文件      | 前者进 `TaskExecutionParticipantBindings`（§2.2）；后者就是 `databaseSessionFor(db).transaction(body)`，collaboration 直接用平台的这一句，与它旁边那一处相同，装配文件里的转出一并删去 |
| `task-execution`：`parkPreparedHumanGate`                                         | collaboration 的一个存储文件      | 进 `TaskExecutionParticipantBindings`（§2.2）                                                                                                                                          |
| `task-execution`：类型 `TaskArchiveContentBinding`（声明在 `composition/`）       | bootstrap 与装配                  | 声明移到 `application/ports/taskArchiveContent.ts`                                                                                                                                     |

`isRuntimeMcpTestEligible` 与 §2.1 的能力实例放在 `composition/runtimeDrivers.ts`，**不放** `runtime-management/composition.ts`：任务镜像里的程序（`bootstrap/workspaceTaskImage.ts:23`）引用后者，放在那里它会多载入两套驱动与 `bun:sqlite`
（试做时多 25 个文件）；放在前者，它从 545 个文件降到 524 个。

`public/commands.ts:64` 与 `public/participants.ts:154` 各有一句“旧编排文件搬走之前暂时从这里交出”（RFC-333、RFC-294 W2）。旧文件早已搬完，这一刀把它们说的收尾做掉。

### 1.3 应用层（8 处，6 个文件）

| 应用文件                                                      | 取的是什么                                                                                                   | 之后                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source-control/application/repositoryCommit.ts`              | 平台的 git 进程 `runGit`，当六个函数的缺省值                                                                 | 六个函数的 `runGit` 改为必填；函数的类型 `RepositoryGit` 今天是 `typeof runGit`，改为写在 `application/ports/repositoryGit.ts` 的声明。生产里只有两个调用方：发布路径一直带着工作区的 git；任务镜像里的提交操作一直靠缺省值，改为自己写出来（它是适配器，本来就在镜像里起进程）。参与者 `bindRepositoryCommitParticipant` 今天可以不给工作区、另给 `runGit` 与预览索引；生产一直给工作区，它另给的 `runGit` 被忽略。改为工作区必填，git 与预览索引都从它来，另外两个入参与只为它们存在的 `requireRepositoryPreviewIndex` 删去 |
| `system-operations/application/databaseMigrationRunner.ts`    | 直接写“数据库代次指针”文件的三个函数                                                                         | 端口 `DatabaseGenerationPointer`（§2.3），由协调器带着路径交入                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 同上                                                          | 逻辑备份的四个纯函数，与写块、写清单的代码同在 `platform/persistence/logicalDatabaseArtifact.ts`             | 平台文件拆开：编码、校验、构造留在原文件，读写文件的移到 `logicalArtifactFiles.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `system-operations/application/epochSwitch/runner.ts`（2 处） | 解析代次指针的纯函数；一处直接取，一处经 `generationValidation.ts`                                           | 平台文件拆开：指针文档的格式与解析进 `generationPointerDocument.ts`，读写文件的留在 `generationPointerV2.ts`                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `system-operations/application/epochSwitch/planner.ts`        | 内容清单的摘要，与遍历目录的代码同在 `platform/content/inventory/manifest.ts`                                | 平台文件拆开：清单的格式、校验、摘要与规范文本进 `manifestDocument.ts`，遍历与写盘留在原文件                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `task-execution/application/runtimeSmoke.ts`                  | 把一段输出压成一行的 `outputTail`，与查文件是否存在的代码同在 `platform/execution/local/spawnDiagnostics.ts` | 生产里只有它一个使用者：移到 `task-execution/domain/outputTail.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `task-execution/application/taskAgentRun.ts`                  | “强制结束之后还等多久”的常量，与起进程的代码同在 `platform/execution/local/managedProcess.ts`                | 端口不再收任何数。宽限时间本来就在执行请求里，改为必填（三个生产调用方都给）；等多久由本机执行方在宽限上加自己的余量。超时没有收尸时要说的那句话与那条日志，也由知道期限的执行方给出（`unreapedMessage()`、`reportUnreaped(…)`）。托管执行方本来就不看这个数                                                                                                                                                                                                                                                                  |

拆开的三个平台文件里，函数体只有一处改动：写一块备份的 `persistLogicalTableChunk` 对刚造好的块不再核对一遍，“刚造好”的名单只有编码那一侧知道，这一句因此写成那一侧的 `checkedLogicalTableChunk`；表名的格式跟着导出（`LogicalTableIdSchema`）。`logicalChunkPath` 是纯函数，但只有读写文件的代码用它，留在那一侧。旧文件名都还在，搬走的名字不在旧处留转出，使用者改路径。

## 2. 合同

### 2.1 运行时的静态事实

`runtime-management/public/queries.ts` 声明，`runtime-management/composition/runtimeDrivers.ts` 给出唯一的实例：

```ts
/** What a registered runtime declares about itself. Static: nothing is probed. */
export interface RuntimeCapabilityFacts {
  /** An unknown kind throws, as the driver lookup does. */
  capabilitiesOf(kind: RuntimeKind): RuntimeDriverCapabilities
}
```

bootstrap 把它交给三处：评审执行方的装配（`composeReviewRuns`，判断能不能做免工具评审）、任务诊断的装配（`composeTaskDiagnostics`，启动清单的说明）、托管部署的执行入参（四类执行共用的那一份，一处交入）。

“这段错误输出是不是说会话已经不在了”只在执行一个代理节点时用，那里手上已经有 runtime-management 实现的 `runtimeBindings`：给它加一个成员 `sessionNotFound(kind, stderrTail)`，不经 bootstrap。

### 2.2 写围栏与停靠

`TaskExecutionParticipantBindings`（collaboration 收到的那一份，`collaboration/infrastructure/taskExecutionParticipantBindings.ts`）加两个成员、去掉一个。两个函数类型就写在这个接口里，与它现有的带句柄的成员同一种写法，不进 `task-execution/public`（D3）：

```ts
/** The owner fence of one task write: explicit context > ambient context > nobody owns it. */
readonly fenceTaskWrite: (
  tx: PersistenceTx,
  input: Readonly<{ taskId: string; context?: TaskExecutionContextRef; now?: number }>,
) => Promise<void>
/** Park a prepared human gate; the terminal workspace prune policy is bound by the assembly. */
readonly parkPreparedHumanGate: (input: Readonly<{ … }>) => Promise<unknown>
```

评审派发的端口 `collaboration/application/ports/reviewDispatch.ts` 自己写出围栏的入参，与 `clarifyRounds.ts` 现有的写法相同。原来的 `terminalWorkspacePrune` 只为转交给停靠函数而存在，绑定之后 collaboration 不再经手它。

调用的次序、参数与返回不变：每个调用点仍把手上的句柄（事务还是事务）交进去，`fenceTaskWrite` 仍在事务里先于第一次读写执行，停靠仍自己开事务。

### 2.3 数据库迁移写的代次指针

`system-operations/application/ports/databaseGenerationPointer.ts`：

```ts
/** The file that names the database generation the next start opens. One installation, one pointer. */
export interface DatabaseGenerationPointer {
  /** Keep today's pointer beside it under the operation; keeping it twice changes nothing. */
  retain(operationId: string): void
  /** Point at a new generation. Durable before it returns. */
  write(payload: GenerationPointerV2Payload): void
  /** Put back the pointer kept under the operation. */
  restoreRetained(operationId: string): void
}
```

协调器（`infrastructure/databaseMigrationCoordinator.ts`）手上就有路径，由它把平台的三个函数包成这一个接口交给 runner，代替今天的 `generationPointerPath`。调用的先后不变。

### 2.4 规则

`outwardLayerImports` 管三层。领域与公共入口照旧；新增一问：领域或应用文件的每个值导入，若指向 `platform/`，那个平台文件**连同它再载入的值**不得碰文件、进程、网络或数据库客户端。“碰没碰”用 `application-direct-effect-files` 现有的判法
（取这些包，或调用 `Bun.spawn`、`Bun.file`、`fetch`、`process.kill` 一类），把它从“只看应用文件自己”抽成两处共用的一个判断，不另写一套；包名的清单补上 `bun`、`bun:ffi` 与 drizzle 的两个 bun 驱动，`options.fetch ?? fetch` 这种先选客户端、换个名字再调用的写法也算。
`drizzle-orm` 不在其中：它只拼语句，没有句柄什么也做不了，而且应用层直接取它早有规则管。

点名除外的只有 D7 的两样，写成常量并写明原因。冻结升级源码那一条同时限定取用方是 system-operations，别的模块取它照样报。

另有三个平台文件反过来点名**算作**碰了：安装目录的各个路径（`configuration/installationPaths`）、数据库句柄上的事务（`persistence/databaseTransaction`）、提交之后的事件通知（`events/committed/runtime`）。它们自己什么也不碰，代表的却正是这份安装；应用层要用就声明端口。
其中两条原来各由一个模块的搬迁守卫写着（RFC-486、RFC-505），RFC-735 让那些守卫退役之后没有规则说它们，今天全仓都是 0。

公共入口多问一句：**值**不得取自平台或别的模块（D3），类型可以。`application-direct-effect-files` 从只看应用文件改成领域、应用、公共入口三层都看，今天都是 0。

## 3. 影响面

- **落位**：5 个模块的 `domain/`、`application/`、`public/`、`composition`，加 system-operations 的迁移编排、bootstrap 的装配、`platform/contracts/redact.ts` 与三个拆开的平台文件。没有新的模块间方向；§3.1 的依赖图不变。
- **载入**：四个入口文件不再带进实现（proposal §1 的表），最大的一个载入 23 个文件。评估次序因此变化的只有模块级常量，没有一个文件在载入时有副作用（数据库、定时器、文件），由“模块级可变单例”的守卫与 Worker 的载入守卫看着。维护 Worker 从 1,611 个文件降到 1,575 个，不再带进 33 个运行时驱动的文件；统计 Worker 不变（144）；
  守护进程与命令行的 `main.ts`、两个迁移入口各多 4 个，就是拆开的平台文件，没有新的外部包。
- **黄金数据**：反问开轮（rfc684）与评审派发（rfc687）两组的旁观点今天挂在两个公共入口的函数上，那两个名字没有了，改挂到绑定的成员上；`withTaskExecutionWrite` 不再是一个可以旁观的名字。因此两组在两个引擎上重录，**只有 `steps` 与 `stepDetails` 两栏会变**
  （试做时 54 次调用里 18 次、40 次里 24 次），语句、语句条数、结果、表行与日志逐字相同，用一次对照证明。RFC-734 第七步做过同样的事。其余 12 组数据不动。
- **测试**：87 个测试文件与 21 个夹具、数据、账本文件改路径或断言。其中点名要改的：

  | 哪里                                                                                             | 改什么                                                                                           |
  | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
  | `rfc294Gates.ts` 里 `domain/ownership` 拥有的类型                                                | 加上 `OwnershipToken`，否则它的工厂被报出来                                                      |
  | `rfc317-module-boundary` 的开放 `Record` 清单、`architecture/commons-manifest.json` 三行         | 随声明换文件                                                                                     |
  | `rfc359-w7-task-insert-lineage-completeness`、`rfc478-task-service-retirement`                   | 前者点名行号，后者列出领域文件的导出                                                             |
  | `rfc463`、`rfc606` 的声明位置，`rfc213` 比对的 import 文本，`rfc676` 数的公共入口文件            | 前三个随声明换文件；公共入口从 55 个变成 54 个                                                   |
  | `rfc359-t7-owner-fences`、`rfc684`／`rfc687`／`rfc693` 的应用层边界用例、`rfc711` 的实例边界用例 | 围栏、停靠、反问许可与绑定对象的源文本                                                           |
  | `rfc491-te-runtime-family-decoupling-boundary`                                                   | 取的两个函数没有了；第一条用例在 D5 之后变成拿函数和它自己比，重写成对能力实例的判断             |
  | `rfc452` 的装配入参清单、四组托管执行的夹具                                                      | 多一个必填的能力实例                                                                             |
  | `scheduler-audit-s15`                                                                            | “等多久”的写法随端口改                                                                           |
  | `rfc527` 的必填选择                                                                              | 提交参与者的工作区与 `runGit` 加进编译期的锁；“没有作用域时要求给出索引”那条用例随它问的分支删去 |

- **数目**：`names-forwarded-elsewhere` 从 115 降到 112（RFC-735 收在 118，随后的小修已减 3 个；2026-12-23 按对账实测订正），上限同步收紧；`second-names-nobody-takes`、`unreachable-production-files`、各模块“公共符号没有消费者”都保持 0。
- **承担的演进**：RFC-294 design §3 的 `domain`、`application` 两行与 §3.2 做完。没有偏离项，不留临时转出。

## 4. 失败模式

| 会怎样坏                                     | 怎样看见                                                                                                                                                                      |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 绑定漏了一个成员                             | 两个成员必填，装配与测试夹具都编译不过                                                                                                                                        |
| 围栏绑到另一个句柄上                         | **只有 PostgreSQL 的黄金用例看得见**：SQLite 上事务句柄就是根句柄，绑错了照样全绿（试过，77 条用例没有一条红）；PostgreSQL 的录像里每条语句带着它所在的连接。所以那一半不能省 |
| 运行时的键与驱动表不一致                     | `Record<RuntimeKind, RuntimeDriver>` 编译不过，多一个少一个都试过                                                                                                             |
| 托管部署漏交能力说明                         | 入参必填；托管执行的四组用例                                                                                                                                                  |
| 任务镜像的程序悄悄变大                       | 今天没有东西看着。加一条用例：它经值导入到达的文件里没有运行时驱动，也没有数据库客户端                                                                                        |
| 迁移的指针操作接错（写成别的路径、顺序颠倒） | 迁移 runner 的单元用例与两个真实引擎的切换、回退、崩溃恢复用例，它们读的是磁盘上的指针文件                                                                                    |
| 提交时用错了 git                             | 任务镜像的提交用例与发布路径的用例，都在真实仓库上                                                                                                                            |
| 新代码又从外层取                             | 规则为零，新增即红；每种写法有负对照                                                                                                                                          |

## 5. 测试策略

先写完全部实现与用例，再集中验证。

1. 规则：清单清空、上限 0。领域与公共入口的负对照与正例在 `rfc294-review-module-layer-rules` 里已有（RFC-735），新增应用层的：直接取会碰文件的平台文件、隔一个平台文件再碰、取它的类型（不报）、取日志（不报）、system-operations 取冻结源码（不报）、别的模块取冻结源码（报），以及领域的同两种；公共入口转交平台的值、转交别的模块的值；三个代表这份安装的文件，直接取与隔一个文件取。每个公共入口经值导入到达的文件里没有装配与实现。
2. 搬动的声明：引用它们的现有用例改路径，断言不变。
3. 运行时：`RUNTIME_KINDS` 与驱动表的键逐个相同；未知的种类 `isKnownRuntimeKind` 为假、`capabilitiesOf` 抛出与今天同一句话；`sessionNotFound` 是与否各一例（两个驱动都只答是或否）。
4. 绑定：反问短路、评审派发与反问开轮三条路径上，围栏在自己的事务里先于其他语句（现有黄金用例已比对）。停靠从不把任务写到终态，那份清理策略在这条路上问不到；装配把会话的那一份交给绑定，由 `rfc711` 比对接线的文本。
5. 迁移 runner：指针端口的三个动作各在什么时候发生，用现有的假端口用例断言；真实文件由切换与回退的用例覆盖。
6. 端口不收数：子进程活过强制结束时，请求里的宽限原样交给进程，本机执行方报出的毫秒数等于它加余量，与今天同一句话（`rfc370-agent-invocation-binding`）。进程按同一个数放弃，由 `rfc253-script-execution` 用真的子进程看着。
7. 集中验证：四个包的类型检查与 `tests/perf`、`scripts` 的载入；全部守卫；改到的用例在两个引擎上；14 组黄金用例在两个引擎上，重录的两组另做对照；公共入口、任务镜像程序与两个 Worker 的载入量再量一次；单二进制冒烟。

## 6. 余项

没有新的。冻结的升级源码自己把纯函数与读文件的代码混在一起；它不随重构改，规则里点名（D7）。

## 7. 设计门（2026-12-23）

本会话派生的只读 subagent 检视，只审功能。它按初稿做了一份完整的副本，又按自己的建议改了一份，在 SQLite 上跑了规则、守卫、黄金用例与 197 个相关的测试文件。结论：方向成立，按初稿写出来生产代码能编译、录下的行为相同；**有两处要先在文字里定下来**，都已折入：

| 它指出的                                                                              | 折入                                                                                                  |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 两个函数类型放进 `task-execution/public` 会让 `public-surface-deviations` 从 0 变成 8 | D3、§2.2：写在收下它们的绑定接口里                                                                    |
| “不改任何一份黄金数据”做不到：两组的旁观点正挂在搬走的名字上                          | proposal AC-4、§3：只重录两组、只有两栏会变、用对照证明                                               |
| 把搬动的类型一律转出，会多出六个没人取的名字                                          | D1、§1.1                                                                                              |
| `collaboration/public/participants.ts` 会只剩注释；一个入参类型会失去最后一个读者     | §1.2                                                                                                  |
| 两个值放在 `runtime-management/composition.ts` 会让任务镜像的程序多载入两套驱动       | §1.2、§4 加一条用例                                                                                   |
| `tests/perf/run.ts` 引用旧路径，没有类型检查看着                                      | §1.1、§5.7                                                                                            |
| 十来处守卫、清单与源文本锁会红                                                        | §3 的表                                                                                               |
| 两行其实还不全真：领域层经冻结源码到达 `node:fs`，应用层从平台取 git 进程             | D7、D8、§1.3、§2.4。检视意见是记为余项或把说法收窄；量出来应用层一共 8 处，都能改，所以改掉而不是记账 |
| 数目与出处的几处笔误（17 个文件、负对照已有、“说不上来”不存在、联合类型写了两遍）     | 各处已改                                                                                              |

## 8. 实现门（2026-12-23）

本会话派生的只读 subagent 检视，只审功能，在自己的副本里重放、重录、种错。结论：两个引擎上都没有行为变化，没有必须改的；应当改的都已折入：

| 它指出的                                                                                                                      | 折入                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 规则看不见平台自己的网络与数据库客户端：把 PostgreSQL 客户端按值取进领域层、把 CrewStation 的 HTTP 客户端取进应用层，都不会红 | §2.4：选客户端再调用的写法、`bun:ffi` 与 drizzle 的 bun 驱动都算；三个代表这份安装的文件点名 |
| 公共入口转交平台的值、领域文件自己发起网络请求，没有规则点名                                                                  | §2.4：入口的值只能出自本模块；“自己碰没碰”三层都看                                           |
| 归档条目四个字段的说明没有跟着声明搬过去                                                                                      | `platform/content/locations/portArchive.ts`                                                  |
| 停靠绑定到哪一份清理策略，接线文本的比对停在装配的调用处，换成另一份策略没有用例红                                            | `rfc711` 多比一处                                                                            |
| AC-2 说入口到达不了 `engine/`，没有一条规则管它                                                                               | 一条用例逐个看入口文件                                                                       |
| 几处注释还叫着搬走的名字                                                                                                      | 已改                                                                                         |

折入时另外发现一条用例漏在相关文件的名单外：`rfc417-port-bindings` 把绑定对象强制转型后交进去，少了新的必填成员编译照过、运行才红。已补；最后一轮验证因此跑完整的后端用例，不只跑改到的。

## 9. 上库

2026-12-23 推送：代码 `bc5388036`，文档 `f7e93d591`（设计与两道门的记录先随 RFC-735 上库，`557f3182a`）。

推送前在最终代码上跑过整个后端套件（SQLite）、107 个文件的 PostgreSQL 用例（1,569 例通过，含全部十四组黄金用例）、shared 2,462 例、前端 8,463 例与 macOS 的端到端集（95 例）。与 v0.20.1 比：两个引擎上 706 个请求的状态码与响应头相同，没有少一条路由或一个 MCP 工具；55 条命令行的退出码相同；WebSocket 帧相同（观测频道的合帧除外，同一版本两次录制也这样不同）；同一任务的归档逐字节相同。

整套里只有一条因本 RFC 红过：`rfc405-port-bindings` 的夹具手写了一个绑定对象，少了 `sessionNotFound` 这个新成员；生产没有错，夹具补上并改成断言“问的是当前那一族”。

CI：`f7e93d591`（run 51473391853）26 格通过、3 格按设计跳过；macOS 端到端那一格没有分到机器（0 步即被取消），`CI required` 因此是红的，不是代码的问题；同一份代码在本机 macOS 上跑过端到端核心集，95 例全部通过。2026-12-24 macOS 端到端由后继 `fc2c535fc` 的 run 51584911554 补上，通过。落地之后第一次完整夜跑与 macOS 夜跑记在总纲 plan §1.2。
