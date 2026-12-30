# RFC-734 设计：W9-D 第二步——入口层归位、操作目录定名、任务规则归主、整份转出解散

路径相对 `packages/backend/src/`，用例相对 `packages/backend/tests/`。终态与判据由 [RFC-733 §1](../RFC-733-end-state-and-top-level-folders/design.md) 裁定，本文只写怎样落、落在哪里、怎样证明没有差别。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **`server.ts` 拆成两个文件，不是一个**：路由的绑定与挂载次序（`bootstrap/httpRoutes.ts`）几乎每个功能都会动；每个请求经过的步骤（`bootstrap/httpApplication.ts`）几乎不动，而它的次序本身就是行为。放在一起，后者淹没在前者里。
2. **“bootstrap 不看请求”按类型判，而且写成允许的用法**：请求（或带着它的 Hono 上下文）在 `bootstrap/` 只有一种用法——作为一次调用的参数往下交，接它的是模块、平台、应用自己的 `fetch`，或 `bootstrap/` 里按请求接收它的函数。
   其余用法都报，只描述请求一部分的参数（`{ method: string }`、`Pick<Request, 'url'>`）也报。第一版列的是禁止的写法，设计门用 `Pick` 一步就绕了过去（§8）。守卫借用已有的共享 TypeScript 程序，不另起一份。
3. **第五个平台文件一并搬走**：调研在 RFC-733 点名的四个之外又找到 `platform/persistence/nodeRunLifecycleCore.ts`——来源关闭或合并之后节点还能不能动，以及抢写节点状态落空时的错误。它同样是任务规则，只是多一个读者：collaboration 的评审决定在回滚工作树之前先问一次。
   规则归 task-execution 的 `domain/`，collaboration 经公开合同取，这条边本来就有（`collaboration → task-execution`）。不留在平台的理由与另外四个相同：RFC-294 design §3 不许平台持有任务策略，“有两个读者”不是例外，公开合同就是给第二个读者用的。
4. **别名连机制一起删**：四个别名没有使用者，留着空机制等于留着第三种声明形态。
5. **转出的文件不换成“更好的索引”**：引用者直接写声明所在的文件。转出时改过名字的，引用者改用原名——一个东西只有一个名字。
6. **节点状态的旧副本整份删除**：仓库准备由装配交入生产的写者，与 RFC-733 对任务状态的做法相同；`ConcurrentTaskTransition`（抢写任务状态落空的错误）归 `domain/`。
7. **路由只有一个位置：`inbound/http/`**：runtime-management 的两个路由文件不在 `inbound/` 下，knowledge-evolution 与 intent 的三个（和前者的操作引用）直接放在 `inbound/` 下，都没有记录过理由；其余 67 个登记路由的文件都在 `inbound/http/`。五个都搬，守卫由“只管一个模块”改成管全部，规则写成一句：路由与操作引用在 `inbound/http/` 声明，MCP 工具在 `inbound/mcp/`。
8. **每步一个提交，一次集中验证、一起推送**（plan §1）。

## 1. 逐步

### 1.1 打进二进制的文件（T1）

| 现在                 | 去向                                           |
| -------------------- | ---------------------------------------------- |
| `embed.ts`           | `platform/embedded/embeddedFiles.ts`           |
| `embed.generated.ts` | `platform/embedded/embeddedFiles.generated.ts` |

读它们的是 12 个生产文件：平台、`bootstrap/` 与四个模块。入库的 `embeddedFiles.generated.ts` 是空壳，构建时由 `scripts/build-binary.ts` 在内存里换成真的那份；脚本里的相对路径改为相对这个文件所在的目录。
CI 分档（`scripts/ci/classify-ci-changes.ts`）与 `windows-platform.yml` 的路径随改。历史提交的失败样本（`.github/scripts/release-upgrade.test.ts`）里的旧路径不动。

### 1.2 入口层（T2、T2b、T3）

| `server.ts` 里的内容                                      | 去向                                                                                                |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 约 55 组路由的绑定、依赖的类型、挂载次序                  | `bootstrap/httpRoutes.ts`                                                                           |
| 每个请求经过的步骤、MCP 的挂载、两条收尾自检              | `bootstrap/httpApplication.ts`                                                                      |
| 请求日志：记什么、哪些路径不记                            | `platform/http/requestLog.ts`                                                                       |
| 没有路由匹配时：`/api`、`/ws` 之外交页面，其余回 JSON 404 | `platform/http/unmatchedRequest.ts`                                                                 |
| 哪些请求记一条令牌调用                                    | `modules/identity-access/inbound/http/tokenCallRecord.ts`，经它的 `composition/authentication` 交出 |
| `/api/whoami`                                             | `modules/identity-access/inbound/http/whoamiRoute.ts`，经它的 `composition/routes` 交出             |

`bootstrap/` 里另外两处读请求的地方归 system-operations：

- `servesDuringProviderHandover`（交接时哪些只读请求照常应答）→ `domain/maintenanceControlRequest.ts`，与同类的判断放在一起。
- 会话没开时的 503 → `infrastructure/providerSessionHttpAdmission.ts`；它与迁移期间那道门用同一份应答的写法（`infrastructure/databaseMaintenanceResponse.ts`），两处的文字各自照旧。`bootstrap/daemonSession.ts` 只接它的开与关。

公开合同随之变化：`system-operations/public/types` 交出 `servesDuringProviderHandover`，不再交出 `isDatabaseMaintenanceControlRequest`（它只剩模块内的读者）。

两个自己开数据库的命令：

- `db compact`：离线压缩是平台机制（`platform/persistence/offlineCompaction.ts`，返回带类别的结果）；`bootstrap/databaseCompaction.ts` 把本机的路径与 schema 合同绑上。命令只管守护进程的闸门与文字。
- `migration-report`：`bootstrap/commandBootstraps.ts` 的 `readLegacyAssetMigrationReport` 开库、分析、关库，命令只选输出格式。库照旧原样打开：不建、不准备、不迁移。

### 1.3 操作目录（T4a、T4b）

- **T4a**：删去四个别名与别名机制——第三种声明形态、每次查找里的一步解析、校验里的别名规则。
- **T4b**：`compatibility` 改名 `route`，由路由推出的 id 前缀 `legacy-http.` 改为 `http.`，与声明形态重复的标记 `legacyHttpAdapter` 删去。目录的说明写明新操作的规则：只有一个 HTTP 路由的什么都不必声明；还要给另一种入站适配器用的，由 owner 写描述符。
  （2026-12-25 起由 RFC-743 取代半句：操作目录里仍什么都不必声明；前端要用的新端点，在 shared 写一份合同。）

另有一个同形的词不动：event-center、integration 与 digital-employee 的 `catalogVisibility: 'compatibility'` 是存进库的值，与操作目录无关。

### 1.4 平台里的任务规则（T5）

| 平台文件                               | 内容                                       | 去向（`modules/task-execution/`）                                                         |
| -------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `nodeRunAttempt.ts`                    | 哪些行算同一轮的重试                       | `domain/nodeRunAttempt.ts`                                                                |
| `taskCheckpoint.ts`                    | 仓库检查点的编解码                         | `domain/taskCheckpoint.ts`                                                                |
| `taskRepository.ts`                    | 任务的仓库、挂载与来源的投影               | `domain/taskRepository.ts`；其中一段 SQL 表达式并入 `infrastructure/taskRepositorySql.ts` |
| `persistence/taskRepositorySurface.ts` | 存下来的来源怎样读成对外的样子             | `domain/requestedSourceCodec.ts`、`domain/storedTaskRepositorySurface.ts`                 |
| `persistence/nodeRunLifecycleCore.ts`  | 来源终止之后节点还能不能动；抢写落空的错误 | `domain/nodeRunSourceTermination.ts`、`domain/concurrentNodeRunTransition.ts`             |

task-execution 自己的同名文件原来只是转手，现在规则就写在那里。source-control 只有一处读过其中一份：回收残骸时解码来源，只为取两个 id；它改收任务行自己的两列，不需要新的公开合同。

### 1.5 整份转出的文件（T6）

21 个里 4 个随 T5 消失，其余 17 个在这里删除：82 个生产文件、83 个用例文件与一个脚本改为从声明的文件 import。两个 CI 工作流的路径清单点名过转出的文件，改点有代码的那个。

### 1.6 第二份实现（T7）

- **T7a**：`infrastructure/taskLifecycle.ts` 删除。仓库准备的四处写入改用装配交入的 `NodeRunLifecyclePersistence.set`：同一个事务、同一道 owner 栅栏与任务根锁、同一份事务内的比较并交换、同样的拒绝。
  生产写者自己也有一份“来源终止”的规则副本，改用共享的那份（同一组状态、同样的码与文字）。原来测旧副本的八个用例文件改测生产的写者或事务内的内核。
- **T7b**：生产的任务状态写者（`TaskRuntimeLifecyclePersistence.trySet`）里还有一支“从终态写回进行中”：查来源栅栏、墓碑与回收认领、看一眼目录还在不在、必要时盖上墓碑，再带四个额外的条件写入。没有生产调用者走到它——带 `allowTerminal` 的调用都写向另一个终态
  （节点重试与子任务取消失败写 `failed`，三个修复动作写 `interrupted` 或 `failed`）；真正让任务重新跑起来的三条路（恢复、准备重试、工作组续跑）各有自己的写入，与续跑意图在同一个事务里。前两条自己做这些判断；工作组续跑只比状态与修订号，从来不问来源与工作区（§7 记为缺口，本 RFC 前后一样）。
  删掉这一支、它的两个入参、它的目录检查，以及为了把目录检查交到这里而穿过八个装配文件的一个参数；从终态写向进行中的一律拒绝，写在端口的说明里。原来测它的用例改测恢复的准入（`tests/helpers/resumeAdmission.ts` 跑的是生产代码）。
- **T7c**：workspace-insight 自己的 `isTerminalTaskStatus` 删除，用 shared 的；任务快照的 `status` 由 `string` 改为 `TaskStatus`，与存的值一致。
- **T7d**：第五个平台文件（§0 第 3 条）。两条规则各成一个 domain 文件，码与文字不变；collaboration 从它已经在用的 `public/queries` 取，评审决定的分层用例里为平台目录开的唯一一处例外随之去掉。

### 1.7 位置与形状（T8、T9）

- **T8**：两种看形状就认得出的文件，一个守卫文件（`architecture/rfc734-file-shapes.test.ts`）。
  ① 整份转出：每条语句都是 import、转出，或给引入的名字换一个名字。位置之外只剩两个具名例外（`platform/persistence/persistenceDb.ts` 与冻结的 `platform/persistence/migration/legacy/schemaContract.ts`），名单两个方向都要对得上；
  RFC-733 点名的第三个（`application/workgroup/turnIds.ts`）如今自己声明了东西，不再是转出，离开名单。
  ② `modules/*/infrastructure/` 下的 `*Entry.ts`：只有 import、类型与函数；函数里只有 `const`，结尾返回一个调用，导出的函数各启动本模块 application 的一个用例。不许判断、循环、等待、抛错、碰表。十一个今天都是这个形状，不需要改。
- **T9**：runtime-management 的 `runtimesRoutes.ts`、`runtimeRoutes.ts`，knowledge-evolution 的 `fusionRoutes.ts`、`skillProvenanceRoutes.ts`、`operationRefs.ts`，intent 的 `intentSessionRoutes.ts` 归各自的 `inbound/http/`。
  守卫扫全部 `src/`：`registerRoute`、`httpOperationRef` 只许出现在 `inbound/http/`，`defineMcpTool`、`mcpToolsByName` 只许出现在 `inbound/mcp/`，定义这些函数的平台文件逐个列名；不经声明挂到应用上的端点（`app.get('/x', …)`）另列，今天是路由登记表自己、MCP 传输与兜底的页面。

## 2. 守卫

| 守卫                                                                 | 保护                                                                                                                  |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 顶层名单（`rfc317-module-boundary`）                                 | 恰好五个名字                                                                                                          |
| `architecture/rfc734-bootstrap-requests`（负对照）与共享程序里的扫描 | 请求在 `bootstrap/` 只能往下交；读它、拆它、存它、按一部分接收它、造响应都报（负对照 34 种，不该报的 11 种）          |
| `architecture/rfc393-cli-bootstrap-separation`                       | `cli/` 从 `platform/persistence/` 只许取六个不连库的文件的值，逐个列名；别的文件、任何驱动与 Bun 自带的客户端都算开库 |
| `rfc734-provider-switch-requests`                                    | 交接期间哪些请求照常应答，逐条列出                                                                                    |
| `rfc670-route-declared-operation-ids-boundary`                       | MCP 绑定的普通操作是一份冻结的名单：行数与 id 的摘要都钉住，走一行要改记录，换一行会报                                |
| `architecture/rfc395-repository-boundary`                            | 每条任务规则（函数与常量）在 `task-execution/domain/` 声明一次                                                        |
| `architecture/rfc719-platform-business-vocabulary-boundary` ③        | 路由、操作引用与 MCP 工具各有一个声明的位置；直接挂到应用上的端点逐个列名（T9）                                       |
| `architecture/rfc392-unified-test-entry`                             | 应用的两个文件除了路由表不取 `bootstrap/` 里的任何东西；import 的各种写法与 Worker 的地址都算                         |
| `architecture/rfc734-file-shapes` ①                                  | 位置之外没有整份转出的文件；两个例外逐个列名、写明理由                                                                |
| `architecture/rfc734-file-shapes` ②                                  | `*Entry.ts` 只构造依赖并启动一个用例                                                                                  |

## 3. 计数

| 项                                          | 前  | 后  | 怎样量                                                                                    |
| ------------------------------------------- | --- | --- | ----------------------------------------------------------------------------------------- |
| `src/` 顶层                                 | 8   | 5   | `rfc317-module-boundary` 的名单                                                           |
| `bootstrap/` 里看请求内容的地方             | 2   | 0   | 共享程序里的扫描（`rfc629-shared-program-guards`）                                        |
| `cli/` 里自己开数据库的文件                 | 2   | 0   | `rfc393-cli-bootstrap-separation`                                                         |
| 操作目录的声明形态                          | 3   | 2   | `platform/operations/catalog.ts` 的声明                                                   |
| 带 `legacy-http.` 前缀的 id                 | 352 | 0   | 组好的应用的目录；前是 348 个由路由推出的加 4 个别名，另外 75 个 owner 命名的从没有过前缀 |
| `platform/` 里写着任务规则的文件            | 5   | 0   | `rfc395-repository-boundary`                                                              |
| 位置之外整份转出的文件                      | 21  | 0   | `rfc734-file-shapes` ①                                                                    |
| 位置之外转出的名字（RFC-735 接着收）        | 489 | 374 | 会话内的脚本；仓库里还没有这个数，RFC-735 让它进 `counts.json`                            |
| 改一个节点的状态、自己开事务的通用写者      | 2   | 1   | `infrastructure/taskLifecycle.ts` 不存在；更大的事务里的几处见 §7                         |
| 不在 `inbound/http/` 里声明 HTTP 路由的文件 | 5   | 0   | `rfc719-platform-business-vocabulary-boundary` ③                                          |
| 没有契约的 HTTP 端点                        | 43  | 42  | `rfc317-route-contract-oracle`                                                            |

## 4. 测试策略

- **对外一致**（AC-3）：在两个引擎上各组一次完整的应用，逐条记下路由的次序、操作的元数据、MCP 工具，以及 706 个请求的应答、日志行与令牌调用记录，改动前后逐字节比。28 个地址（页面、健康检查、公开路由、API、不存在的地址与各种结尾斜杠）各用五种方法、五种身份（没有凭据、错的凭据、守护进程、会话、个人令牌）请求一次，再加删除与 MCP 的六个。
- **离线命令**：新旧代码在同样的一组数据目录（没有库、只有库、已安装、已切到 PostgreSQL、指针损坏……）上各跑一遍，比标准输出、标准错误、退出码与目录内容。
- **生产变异**：每一步都有一组，抓不到的补用例。T2 的一处漏网（请求日志的级别）就补了断言。
- **守卫的负对照**：§2 每一行都有。`bootstrap/` 那条的负对照是设计门试过的全部写法：直接读、按名字读、换名、解构、断言、可选、类型参数、展开、放进对象、按一部分接收、派生的类型、库函数代读、逐个成员地走、按路径应答的 `routes`、Hono 上下文，以及造响应的各种写法；另列出不该报的（往下传、交给模块、读别人应答的状态、把流当文本读等）。
- **语句**：十四份黄金在两个引擎上跑；T7b 重录的四份，重录前把摘要换成原文，旧代码与新代码各录一次、逐调用比。
- **读源码文本的用例**：点名旧路径的 82 个文件随搬迁改；改完把全部读源码文本的用例跑一遍，`test-suite-policy` 每次搬迁都跑。
- **二进制**：打进二进制的文件换了目录，构建一次并启动，页面、迁移、助手程序与语法文件都从新位置取到；同一个数据目录旧 → 新 → 旧各启动一次。

## 5. 行为差异（全部）

没有用户、API 客户端、命令行、存下来的行或日志看得见的差异。下面是全部内部的：

1. T1：构建时换成真内容的那份叫 `embeddedFiles.generated.ts`，里面的 import 路径相对它自己的目录。
2. T2：`publicRoutes.crewStationEvents` 总是一个函数，有入口时才挂；原来是可有可无的成员。
3. T2b：`system-operations/public/types` 交出 `servesDuringProviderHandover`，不再交出 `isDatabaseMaintenanceControlRequest`。
4. T3：报告与压缩的文字在关库之后才拼，原来是开着库拼。
5. T4a：目录不认四个别名；登记表的存档点没有别名那一部分。
6. T4b：由路由推出的操作 id 前缀由 `legacy-http.` 变成 `http.`，只会出现在启动自检失败的报错里。投影里没有 `legacyHttpAdapter`，随它去掉的还有启动时拿两份相同事实互比的一条自检；把描述符当普通操作绑定时，报错换了说法。
7. T5：回收准备残骸时不再解码存下来的来源——解码器只是把两个 id 原样交出。取缓存仓库的 SQL 表达式成为 `taskRepositorySql.ts` 内部的。
8. T6：运行时没有差别，只是少加载几个文件。
9. T7a：准备的四处写入走会话的 `NodeRunLifecyclePersistence.set`：同样一处一个事务、同一道 owner 栅栏、同一把任务行锁、同样的比较并交换。节点所属的任务在这个事务里读，不再由前面单独一条语句读。`transition` 列出来源终止之后不许写的四个状态，原来由 `mark-canceled` 一行推出同样的四个。
10. T7b：带 `allowTerminal` 从终态写向进行中的一律拒绝（`illegal-task-transition`，`trySet` 答 false）；原来会写成，或以 410 `workspace-pruned`、来源终止的错误拒绝。没有生产调用者这样写。写者的读少三列（`workspace_root_ref`、`source_termination_fence`、`lifecycle_event_revision`），不看目录，也不盖墓碑。
11. T7c、T7d、T8、T9：没有。

## 6. RFC-294 演进

- 承担的一步：plan §4.6 表里归 RFC-734 的四行（1.1、1.2、1.3 的整份转出、1.6），RFC-733 design §7 里的平台任务规则与第二份实现，R-733 之后发现的两处（第五个平台文件、不在 `inbound/http/` 里的路由）。
- design §2 的目录图与“入口层”“整文件转出”两条由“今天还有……”改成现状；§3 的 `*Entry.ts` 补注写上守卫；§4.2 的 `route` 去掉“今天的名字是 `compatibility`”。
- 留给 RFC-735 的不变：闲置导出、`keep`、夹具、报告的 owner 表。

## 7. 余项

- **RFC-735**：闲置的导出与没人用的第二个名字、位置之外零散转出的名字、守卫登记表、测试夹具。`domain/ownership.ts` 里没有读者的一段与 `composition/portArtifacts.ts` 只剩测试在用的两个导出在它的计数之内；
  `TaskExecutionIntentPersistence.submitContinuation` 是端口的一个成员，只有测试调用，计数看不见，在那里单列一项。
- **MCP 工具绑在普通操作上的 75 个**：冻结的名单，只能少，没有清零的期限（RFC-733 §1.2）。
- **`catalogVisibility: 'compatibility'`**：存进库的值，与操作目录同词不同义，不动。
- **RFC-733 design §7 的其余几条**（12 个被夹具藏住的文件、什么也查不到的断言、报告的 owner 表、端到端用例注释里的旧位置）：RFC-735。`CLAUDE.md` 说任务状态由 `setTaskStatus` / `trySetTaskStatus` 写、实现在 `infrastructure/taskLifecycle.ts`，
  两处都已不存在：收口时呈用户改。
- **节点状态的其余写者**：AC-7 说的是逐行改一个节点、自己开事务的通用写者。随别的事实一起、在更大的事务里写节点状态的几处照旧，都走同一个事务内的内核或同样的比较并交换：取消任务（`taskCancelStore.ts`）、来源关闭（`sourceTerminationTarget.ts`）、恢复备份后的归位（`restoreNormalization.ts`）、
  托管启动的认领（`crewstation/bootRecovery.ts`）、代码托管操作的落账（`effectQuiescence.ts` 的 `resolveQuiescedCodeHostMutations`）、准备完成时的交接（`deferredRepositoryPreparation.ts`）、人工门与工作组房间的决定。
  `NodeRunLifecyclePersistence.transition` 与 `set` 是同一个写者的两个方法，前者还有自己的一段（竞争落空时是另一句文字）；合成一段会改一句报错文字与一条语句的次序，留给下一次动节点写入的 task-execution RFC。
- **默认分支名**：`agent-workflow/<任务 id>` 这个拼法除了 `domain/taskRepository.ts` 还写在 `application/launch/childTaskLaunch.ts`、`infrastructure/rootTaskAdmission.ts`、`engine/node/shared/child-call/launchChildCall.ts` 与 source-control 的五个文件里。本 RFC 收的是同名文件之间的重复，这一条不在其中；RFC-735 统计时一并处理。
- **更早就有的产品缺陷**（不在本 RFC 里改：改了就不再是“没有差别”）：落地后各成一个带用例的小修。前三个是设计门看到的，实现门看到的两个写在 §9。
  1. 技能版本的来源看不到：`GET /api/skills/:id/provenance` 绑定了却从未挂上（`bootstrap/httpRoutes.ts` 的挂载表里唯一没人调用的一项，自 `7fdada126` 起），页面照样去要，得到 404。
  2. 会话暂停时打断的仓库准备被记成“已取消”：`deferredRepositoryPreparation.ts` 的成功分支只认守护进程停机一种打断，失败分支认全部三种；记成已取消的准备不能重试。
  3. 工作组房间里发消息、交付任务卡、改配置会把 `interrupted` 的任务带回 `pending`（`application/workgroup/taskRoomCommands.ts` 里不走 `assertResumable` 的四处），却不像确认那样先看工作区还在不在，也不像续跑那样看来源是不是已经关了。
     来源已关时没有引擎来接，几秒后任务又回到 `interrupted`，原来的报错换成“改动已保存但没有开始执行”（`infrastructure/roomWake.ts`）。

## 8. 设计门

2026-12-23，本会话派生的只读 subagent，只审功能；对着在 `5ed344fd0` 上逐步重放的完整实现审。结论：**有条件通过**，没有找到用户、API 客户端、命令行或存下来的行看得见的差别。
它自己另做了一遍对照：两个引擎各 9,160 个请求与 51 帧 MCP、40 种数据目录上的 141 次命令行、构建好的二进制上 1,628 个请求、两个引擎上 60 种准备被打断的情形、673 个后端用例文件（SQLite）、31 处生产变异。

要改的都改了：

- **守卫看不全自己说的东西**（四条）：`bootstrap/` 的守卫按类型名认请求，`Pick<Request, …>`、按结构接收的函数、库函数代读、`HTTPException`、派生的类都漏过；`cli/` 的守卫列的是禁止的文件，另三种开库的写法漏过；冻结名单只管上限，换一行看不出来；应用两个文件的守卫不认 `export … from` 与 `import()`。
  前两条改成写允许的用法，第三条钉住行数与 id 的摘要，第四条改用 import 图；它种下的每种写法都成了负对照。
- **路由的位置说了两种、守的是第三种**：规则改成一句并搬齐剩下的四个文件（§0 第 7 条，T9）。
- **说工作组续跑会问工作区与来源，它不问**：五处文字改正，缺口写进 §7。
- **写错的数与说法**：`legacy-http.` 前缀是 352 不是 427；AC-7 的“唯一写者”要说明是逐行的通用写者；AC-9 四份黄金各自重录的原因；§5 只列了三条内部差异，应为全部；§3 的数没有写怎样量，其中一项仓库里没有。
- **两条工作流的路径清单**：点名过 `server.ts`、`daemonSession.ts` 的地方补上从它们拆出去的六个文件。
- 形状守卫的下限不是数字字面量、任务规则的守卫看不见常量：调研在门的报告之前已各自改好。

它还指出三处更早就有的产品缺陷与默认分支名的重复，都写在 §7。

## 9. 实现门

2026-12-23，另一个只读 subagent（只审功能），被审 `cf398df72..e8b0890e6`（十八个提交、673 个文件，提交号是推送前的）。结论：**通过，没有找到 §5 之外的差别，没有必须改的**；要改的只在文档、用例与守卫，逐条按源码核对后处理。

| 意见                                                                                                                                                                                    | 处理                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 四处状态行互相不一致；`docs/code-map.md` 把 Worker 入口算进 `platform/embedded`                                                                                                         | 改正                                                                                                                                                                              |
| 54 处自己的变异里有五处用例看不到：请求日志的耗时、`db compact` 读配置、`migration-report` 之后关库、任务空间的文件夹次序、仓库准备开始时允许的状态；后四处在旧代码上配旧用例同样看不到 | 各补一例，逐处改坏再跑都变红；“报告不升级库”原来只由一条核对源码文字的用例看着，改由真的落后一个版本的安装来测。内嵌页面挂到 API 前面只有编译后的程序看得到，端到端用例跑的就是它 |
| 植入后仍然绿的写法：应用没有写类型时直接挂端点（运行时有自检，`all('/x')` 除外）；平台里以对象成员出现的任务规则；整份转出的三种写法；第二份终态名单；旧的 id 前缀                      | 四个守卫补上，各带负对照；终态名单的守卫把逐个比较也当作手抄，三处手写的名单因此改用 shared 的常量与谓词                                                                          |
| 在平台里读任务行的文件没有守卫看见                                                                                                                                                      | 它没有跑 `rfc317-table-ownership`，那一个会报（植入核对过）                                                                                                                       |

它自己实跑过：节点状态写者 168 种情形 × 两个引擎，新旧逐份相同；任务状态写者每棵树 5,632 次转移，差别只有 §5 第 10 条；23 个整套任务的情形（克隆、取消、停机、强杀、重试、子任务、评审）在两个引擎上用新旧两个二进制各跑一遍，回答相同，剩下的差别是时钟、进程号、随机 id 与一处竞争；
每个二进制 1,134 步的请求、MCP、WebSocket 与一次带流量的 SQLite → PostgreSQL 切换，没有差别；端到端用例跑了 52 个文件（被审代码的二进制，Chromium，不重试），264 条通过、0 失败、4 条按文件自己的条件跳过；四份重录的黄金不取摘要再录一遍，差别只有 §5 写明的几处。

审查中另看到两处更早就有的缺陷，都不来自本 RFC，落地后各成一个带用例的小修：带 `%00` 的令牌请求留下一条搬不进 PostgreSQL 的调用记录；守护进程在放行脚本后的一瞬间被强杀时，启动器先退出，脚本没人管。

集中验证（推送前的提交上）：SQLite 核心层完整跑过一次，26,952 条通过，红的五条里两条是机器负载下的时限、三条是本 RFC 漏改的用例（任务列表语句的指纹、一处写死的源码路径、状态直写的点数），改好后重跑通过；PostgreSQL 279 个文件 2,820 条通过，十四个黄金文件两个引擎各 355 条通过；
新旧二进制各 24 条命令、每个引擎 706 个请求，除去掉的四个别名外逐份相同；实现门的改动之后，全部 473 个守卫重跑，4,428 条通过、0 失败。

## 10. 上库

2026-12-23，十九个提交一次推送：`cdbcc0192`（T1）、`0e5f7e46b`（T2）、`911f3f9d5`（T2b）、`d09c100bd`（T3）、`a8552bf5e`（T4a）、`af4205bdc`（T4b）、`7a53c4d68`（T5）、`a4b5f5c9e`（T6）、`0a152d3e6`（T7a）、`4c89b3550`（T7b）、`b7a1e2aad`（T7c）、`ccae106e2`（T7d）、`88e628bc4`（T8）、
`04cde9fd0`（T9，第 9a 步）、`d80fb22ed`（T10，第 9b 步）、`5d0c92829`（T9，第 9c 步）、`b9753f7be`（文档契约测试不把空目录当目录）、实现门 `93518312f`、文档 `e88da7c1d`；同一次推送还带上未决项账本的 `3b2a6af84`。

CI：

- `3b2a6af84`（run 51371635328）：25 个作业通过、3 个按档跳过。迁移分片 5/8 红，原因在本 RFC：实现门补的“`migration-report` 不改动安装目录”比的是目录里的文件名，而 SQLite 的 `-wal`／`-shm` 在 macOS 上关库之后一直留着、在 Linux 上随最后一个连接走，这条用例在 macOS 上只会绿。
  命令本身没有错。`042083c96` 改比别的文件与数据库的内容，在 Linux 容器里核对过新旧两种写法；经验写进 `docs/dev-gotchas.md`。macOS 端到端没有分到机器。
- 同一提交的 windows-platform、git-protocols-e2e、evidence-soak、integration-opencode、maintenance-soak 通过；visual-regression 红在设置页，原因是 RFC-733 之后的列表次序小修 `7b4a0518c`，它把预置的两个运行时倒了过来，`aa1fab7b9` 改正。
- `042083c96`（run 51378708554）：26 个 job 通过、3 个按档位跳过；macOS 的端到端两次都没有分到机器（GitHub 报“not acquired by Runner of type hosted”，macOS arm64 容量不足，一步也没有跑），`CI required` 因此记为失败。同一批端到端用例在 Linux 上通过；macOS 的结果由后继提交的同名 job 补：`557f3182a`（run 51465170355）跑到并通过。同一提交的 visual-regression（run 51378782854）、windows-platform、git-protocols-e2e、maintenance-soak 通过。

紧跟着上库的八个提交，都不改本 RFC 的结论。§7、§9 列出的更早就有的缺陷各成一个：技能版本的来源接口真的挂上（`b15ebc92d`）、被打断的仓库准备可以重试（`69d2373fe`）、工作组房间的改动只叫醒能续跑的任务（`4f0e881d1`）、令牌调用记录里的 NUL（`1a9d9e1fc`）、守护进程刚放行就被杀时启动器不先走（`cb7528165`）；
调研顺带看到的隔离快照引用随工作区清掉（`6f6d970ca`）；上面说的两处 CI 红（`aa1fab7b9`、`042083c96`）。
