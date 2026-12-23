# RFC-734 设计：W9-D 第二步——入口层归位、操作目录定名、任务规则归主、整份转出解散

路径相对 `packages/backend/src/`，用例相对 `packages/backend/tests/`。终态与判据由 [RFC-733 §1](../RFC-733-end-state-and-top-level-folders/design.md) 裁定，本文只写怎样落、落在哪里、怎样证明没有差别。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **`server.ts` 拆成两个文件，不是一个**：路由的绑定与挂载次序（`bootstrap/httpRoutes.ts`）几乎每个功能都会动；每个请求经过的步骤（`bootstrap/httpApplication.ts`）几乎不动，而它的次序本身就是行为。放在一起，后者淹没在前者里。
2. **“bootstrap 不看请求”按类型判，不按文本判**：改名、解构、断言或展开之后的读取，文本写法都抓不到。守卫借用已有的共享 TypeScript 程序，不另起一份。
3. **第五个平台文件一并搬走**：调研在 RFC-733 点名的四个之外又找到 `platform/persistence/nodeRunLifecycleCore.ts`——来源关闭或合并之后节点还能不能动，以及抢写节点状态落空时的错误。它同样是任务规则，只是多一个读者：collaboration 的评审决定在回滚工作树之前先问一次。
   规则归 task-execution 的 `domain/`，collaboration 经公开合同取，这条边本来就有（`collaboration → task-execution`）。不留在平台的理由与另外四个相同：RFC-294 design §3 不许平台持有任务策略，“有两个读者”不是例外，公开合同就是给第二个读者用的。
4. **别名连机制一起删**：四个别名没有使用者，留着空机制等于留着第三种声明形态。
5. **转出的文件不换成“更好的索引”**：引用者直接写声明所在的文件。转出时改过名字的，引用者改用原名——一个东西只有一个名字。
6. **节点状态的旧副本整份删除**：仓库准备由装配交入生产的写者，与 RFC-733 对任务状态的做法相同；`ConcurrentTaskTransition`（抢写任务状态落空的错误）归 `domain/`。
7. **runtime-management 的两个路由文件归 `inbound/http/`**：它们是全仓仅有的两个不在 `inbound/` 下的路由登记，没有记录过理由；守卫由“只管一个模块”改成管全部。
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

21 个里 4 个随 T5 消失，其余 17 个在这里删除：82 个生产文件、80 个用例文件与一个脚本改为从声明的文件 import。两个 CI 工作流的路径清单点名过转出的文件，改点有代码的那个。

### 1.6 第二份实现（T7）

- **T7a**：`infrastructure/taskLifecycle.ts` 删除。仓库准备的四处写入改用装配交入的 `NodeRunLifecyclePersistence.set`：同一个事务、同一道 owner 栅栏与任务根锁、同一份事务内的比较并交换、同样的拒绝。
  生产写者自己也有一份“来源终止”的规则副本，改用共享的那份（同一组状态、同样的码与文字）。原来测旧副本的八个用例文件改测生产的写者或事务内的内核。
- **T7b**：生产的任务状态写者（`TaskRuntimeLifecyclePersistence.trySet`）里还有一支“从终态写回进行中”：查来源栅栏、墓碑与回收认领、看一眼目录还在不在、必要时盖上墓碑，再带四个额外的条件写入。没有生产调用者走到它——带 `allowTerminal` 的调用都写向另一个终态
  （节点重试与子任务取消失败写 `failed`，三个修复动作写 `interrupted` 或 `failed`）；真正让任务重新跑起来的三条路（恢复、准备重试、工作组续跑）各自做这些判断，与续跑意图、执行代际在同一个事务里写入。
  删掉这一支、它的两个入参、它的目录检查，以及为了把目录检查交到这里而穿过八个装配文件的一个参数；从终态写向进行中的一律拒绝，写在端口的说明里。原来测它的用例改测恢复的准入（`tests/helpers/resumeAdmission.ts` 跑的是生产代码）。
- **T7c**：workspace-insight 自己的 `isTerminalTaskStatus` 删除，用 shared 的；任务快照的 `status` 由 `string` 改为 `TaskStatus`，与存的值一致。
- **T7d**：第五个平台文件（§0 第 3 条）。两条规则各成一个 domain 文件，码与文字不变；collaboration 从它已经在用的 `public/queries` 取，评审决定的分层用例里为平台目录开的唯一一处例外随之去掉。

### 1.7 位置与形状（T8、T9）

- **T8**：两种看形状就认得出的文件，一个守卫文件（`architecture/rfc734-file-shapes.test.ts`）。
  ① 整份转出：每条语句都是 import、转出，或给引入的名字换一个名字。位置之外只剩两个具名例外（`platform/persistence/persistenceDb.ts` 与冻结的 `platform/persistence/migration/legacy/schemaContract.ts`），名单两个方向都要对得上；
  RFC-733 点名的第三个（`application/workgroup/turnIds.ts`）如今自己声明了东西，不再是转出，离开名单。
  ② `modules/*/infrastructure/` 下的 `*Entry.ts`：只有 import、类型与函数；函数里只有 `const`，结尾返回一个调用，导出的函数各启动本模块 application 的一个用例。不许判断、循环、等待、抛错、碰表。十一个今天都是这个形状，不需要改。
- **T9**：runtime-management 的 `runtimesRoutes.ts`、`runtimeRoutes.ts` 归 `inbound/http/`；`registerRoute` 只许出现在 `inbound/`。

## 2. 守卫

| 守卫                                                                 | 保护                                                        |
| -------------------------------------------------------------------- | ----------------------------------------------------------- |
| 顶层名单（`rfc317-module-boundary`）                                 | 恰好五个名字                                                |
| `architecture/rfc734-bootstrap-requests`（负对照）与共享程序里的扫描 | `bootstrap/` 不读请求、不造响应；十九种写法会报，六种不该报 |
| `architecture/rfc393-cli-bootstrap-separation`                       | `cli/` 不开数据库                                           |
| `rfc734-provider-switch-requests`                                    | 交接期间哪些请求照常应答，逐条列出                          |
| `rfc670-route-declared-operation-ids-boundary`                       | MCP 绑定的普通操作是一份只减不增的名单                      |
| `architecture/rfc395-repository-boundary`                            | 每条任务规则在 `task-execution/domain/` 声明一次            |
| `architecture/rfc734-file-shapes` ①                                  | 位置之外没有整份转出的文件；两个例外逐个列名、写明理由      |
| `architecture/rfc734-file-shapes` ②                                  | `*Entry.ts` 只构造依赖并启动一个用例                        |

## 3. 计数

| 项                                                     | 前  | 后  |
| ------------------------------------------------------ | --- | --- |
| `src/` 顶层                                            | 8   | 5   |
| `bootstrap/` 里看请求内容的地方                        | 2   | 0   |
| `cli/` 里自己开数据库的文件                            | 2   | 0   |
| 操作目录的声明形态                                     | 3   | 2   |
| 带 `legacy-http.` 前缀的 id                            | 427 | 0   |
| `platform/` 里写着任务规则的文件                       | 5   | 0   |
| 位置之外整份转出的文件                                 | 21  | 0   |
| 位置之外转出的名字（RFC-735 接着收）                   | 489 | 374 |
| `node_runs.status` 自己开事务的写者                    | 2   | 1   |
| 不在 `inbound/` 下登记 HTTP 路由的文件                 | 2   | 0   |
| 没有契约的 HTTP 端点（`rfc317-route-contract-oracle`） | 43  | 42  |

## 4. 测试策略

- **对外一致**（AC-3）：在两个引擎上各组一次完整的应用，逐条记下路由的次序、操作的元数据、MCP 工具，以及 706 个请求的应答、日志行与令牌调用记录，改动前后逐字节比。28 个地址（页面、健康检查、公开路由、API、不存在的地址与各种结尾斜杠）各用五种方法、五种身份（没有凭据、错的凭据、守护进程、会话、个人令牌）请求一次，再加删除与 MCP 的六个。
- **离线命令**：新旧代码在同样的一组数据目录（没有库、只有库、已安装、已切到 PostgreSQL、指针损坏……）上各跑一遍，比标准输出、标准错误、退出码与目录内容。
- **生产变异**：每一步都有一组，抓不到的补用例。T2 的一处漏网（请求日志的级别）就补了断言。
- **守卫的负对照**：§2 每一行都有；`bootstrap/` 那条覆盖直接读、按名字读、换名、解构、断言、可选、类型参数、展开与 Hono 上下文的每种写法，并列出不该报的六种（往下传、读别人应答的状态、把流当文本读等）。
- **语句**：十四份黄金在两个引擎上跑；T7b 重录的四份，重录前把摘要换成原文，旧代码与新代码各录一次、逐调用比。
- **读源码文本的用例**：点名旧路径的 82 个文件随搬迁改；改完把全部读源码文本的用例跑一遍，`test-suite-policy` 每次搬迁都跑。
- **二进制**：打进二进制的文件换了目录，构建一次并启动，页面、迁移、助手程序与语法文件都从新位置取到；同一个数据目录旧 → 新 → 旧各启动一次。

## 5. 行为差异（全部）

没有用户可见的差异。下面几条是内部的：

1. 由路由推出的操作 id 前缀由 `legacy-http.` 变成 `http.`。它只会出现在启动自检失败的报错里；日志、应答、工具清单与令牌调用记录里都没有。
2. 任务状态的写者拒绝从终态写向进行中，过去带 `allowTerminal` 时允许。没有生产调用者这样写（§1.6 T7b）；它的读少取三列。
3. `system-operations/public/types` 与 `task-execution/public/queries` 的名字各有增减（§1.2、§1.6），都只有本仓的读者。

## 6. RFC-294 演进

- 承担的一步：plan §4.6 表里归 RFC-734 的四行（1.1、1.2、1.3 的整份转出、1.6），RFC-733 design §7 里的平台任务规则与第二份实现，R-733 之后发现的两处（第五个平台文件、runtime-management 的路由位置）。
- design §2 的目录图与“入口层”“整文件转出”两条由“今天还有……”改成现状；§3 的 `*Entry.ts` 补注写上守卫；§4.2 的 `route` 去掉“今天的名字是 `compatibility`”。
- 留给 RFC-735 的不变：闲置导出、`keep`、夹具、报告的 owner 表。

## 7. 余项

- **RFC-735**：闲置的导出与没人用的第二个名字、位置之外零散转出的名字、守卫登记表、测试夹具。`domain/ownership.ts` 里没有读者的一段与 `composition/portArtifacts.ts` 只剩测试在用的两个导出在它的计数之内；
  `TaskExecutionIntentPersistence.submitContinuation` 是端口的一个成员，只有测试调用，计数看不见，在那里单列一项。
- **MCP 工具绑在普通操作上的 75 个**：冻结名单，只减不增，没有清零的期限（RFC-733 §1.2）。
- **`catalogVisibility: 'compatibility'`**：存进库的值，与操作目录同词不同义，不动。
- **RFC-733 design §7 的其余几条**（12 个被夹具藏住的文件、什么也查不到的断言、报告的 owner 表、端到端用例注释里的旧位置）：RFC-735。`CLAUDE.md` 的一句：收口时呈用户。

## 8. 设计门

待做。

## 9. 实现门

待做。
