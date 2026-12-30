# RFC-733 设计：W9-D 第一步——终态与顶层目录归位

路径相对 `packages/backend/src/`，用例相对 `packages/backend/tests/`。数字量自 `5810e190e`（调研的基线；§1 的量自八步做完之后的树），重放时以当时的源码为准。调研全文、重放脚本与补丁在本会话的 scratch 里，结论与依据摘入本文。设计门的记录见 §8，实现门见 §9。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **先写终态，再动代码**：六个问题的裁定与判据在 §1，写进 RFC-294 的 design §2、§13.6 与 plan §4.6；本 RFC 只执行其中已经不需要再裁定的部分，其余由 RFC-734 与 RFC-735 照做（§6）。
2. **`src/db/` 归 `platform/persistence/sqlite/`，活 schema 由装配传入**：客户端要 schema 对象才能开库，而它今天自己向上 import `bootstrap/persistenceSchema`。原样搬过去会让平台依赖装配根（RFC-545 明写平台不得这样做；调研先试了原样搬，两条结构门红）。
   所以 `openDb` 与 `bindSqliteClient` 的第一个参数是活 schema，由 bootstrap 交。不把整个客户端放进 `bootstrap/`：16 个模块文件与 8 个平台文件要用它。
3. **epoch-1 的准入协议离开生产**：`schemaAdmission.ts` 与 `platform/persistence/sqliteMigrator.ts` 自 RFC-395 起没有生产调用者，生产只借用其中三个小东西（一个类型、一个走不到的分支里的错误类、一个读迁移链的函数）。两个文件进 `tests/helpers/epoch1Protocol/`，三个小东西各归使用者。
4. **统计 Worker 的入口归 `bootstrap/`**：它要绑定活 schema，而绑定只能由装配做。构建脚本与二进制入口清单随之改名。
5. **任务状态的通用写者只留一个**：删掉的不只是没有调用者的两个函数与一个分支，而是 `infrastructure/taskLifecycle.ts` 的整个任务一半——测试改走生产路径之后，它最后一个生产调用者（仓库准备失败时的 `failed`）也能用生产的端口。
   取消、恢复、准备重试、节点重试、工作流替换、关停、人工门与工作组房间在各自事务里的直写（七个文件十处）不动，仍由 `scheduler-audit-s14-tasks-status-blind-write-inventory` 逐处登记。
6. **测试跟着生产路径走**：13 个测试文件逐个说明保护什么、今天由哪个生产函数承担，改为驱动那个函数，并各用一处生产变异证明抓得到（§2.4）。
7. **引用的品牌只借不造**：collaboration 的两个成员取 task-execution 合同里的品牌类型（它与 source-control 之间没有边）；development-automation 直接收 source-control 的位置参与方；resource-catalog 没有那条边，声明自己需要的一个方法，由参与方满足。
   例外：development-automation 自己的端口把引用存成字符串，因此多三处解码（`infrastructure/crewstation/` 的 `crewstationEvidence.ts`、`crewstationVerification.ts`、`crewstationWorkspace.ts`），逐处登记在品牌守卫里。
8. **顶层名单进守卫**：`src/` 顶层恰好是八个名字，RFC-734 缩到五个；`bootstrap/` 之外只有 `main.ts` 可以 import 它。以后“旧目录不得回来”只靠这一条，不再逐个目录写守卫。
9. **八步各一个提交，一次验证、一起推送**（plan §1）。文档、两道门落下的改动与顺带的两处小修（§5 第 5、6 条）各自再成提交。

## 1. 终态（六条裁定，RFC-734、RFC-735 执行其余）

| 问题                   | 今天（实测）                                                            | 裁定                                                                                    | 判据                                                                                                                                |
| ---------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 1.1 入口层             | `cli/` 14 个文件 2,507 行、`main.ts` 553、`server.ts` 890、`embed*` 303 | 目标树多一层**入口**：顶层恰好是 `bootstrap/ cli/ main.ts modules/ platform/`           | 顶层名单 8 → 5（守卫）；`cli/` 里自己开数据库的文件 2 → 0；`bootstrap/` 里看请求内容的地方 2 → 0（守卫）                            |
| 1.2 操作目录           | 586 个声明：159 个描述符、423 个 `compatibility`、4 个别名              | `compatibility` 是**常驻形态**，改名 `route`；描述符只在值得的地方要求                  | MCP 工具绑定的非描述符操作：冻结名单 75 条，只减不增；“债”的字样与 `legacy-http.` 前缀为 0（四个别名也在内）                        |
| 1.3 转出与闲置导出     | 181 个整份是转出的文件；没有生产读者的导出 6,145 个                     | 转出只许出现在合同与装配的位置；闲置导出只数两类真有代价的                              | 位置之外整份是转出的文件 21 → 0；`counts.json` 三项只减不增：位置之外转出的名字 489、已死的导出 799 → 0、没人用的第二个名字 949 → 0 |
| 1.4 守卫退役           | 513 行登记，没有退役条件                                                | 每行一个结构化的 `keep`：长期的指向登记过的不变量，临时的写保护对象、退役条件与替代证据 | 没有 `keep` 的行 → 0；退役条件已满足而还在的行 = 0；长期的结构守卫都有负对照。由登记表自己的守卫判                                  |
| 1.5 测试边界（D20）    | 3,439 个测试文件里 2,019 个 import 模块内部，569 个伸进两个以上模块     | 测试可以 import 它所测模块的内部；第二个模块经公开合同、装配或 `tests/helpers/` 取      | 报告里的一个数，每次对账核对，**不设上限**                                                                                          |
| 1.6 `*Entry.ts`（R44） | 模块的 `infrastructure/` 里 11 个，全在 collaboration                   | 保留这种形态，形状可查                                                                  | 守卫：只有 import、类型、构造依赖，每个导出的函数转交一次                                                                           |

**1.1 入口层**。`main.ts` 解析参数并分派，`cli/` 的处理函数只取模块的公开合同与平台机制、不 import `bootstrap/`。`server.ts` 其实不是入口：只有 `bootstrap/` import 它，拆成两部分：

- **装配**归 `bootstrap/`：约 55 组路由的绑定与挂载次序 → `httpRoutes.ts`，中间件的次序与两条收尾自检 → `httpApplication.ts`。
- **按请求内容做的决定**各归其主，因为 `bootstrap/` 只装配（RFC-294 design §3）：请求日志、“`/api`、`/ws` 之外交页面，其余回 JSON 404” → `platform/http/`；哪些请求记一条令牌调用 → identity-access 的中间件（这份审计归它）；`/api/whoami` → identity-access 的路由。

**`bootstrap/` 可以把请求往下传，不看它的方法、地址、头与正文，也不造响应。** 今天有两处不合，都属于“换数据库期间谁还能进来”，这件事归 system-operations：

- `bootstrap/daemonProviderRuntimeRouter.ts:119` 的 `servesDuringProviderHandover`：交接时哪些只读请求照常应答，读方法与路径 → 与已有的分类 `isDatabaseMaintenanceControlRequest`（`domain/maintenanceControlRequest.ts`）放在一起。
- `bootstrap/daemonSession.ts:121` 的 `createDaemonProviderHttpAdmission`：会话没开时分类请求并自己写出 503 → 与 `databaseMigrationDaemonAdmission.ts` 里同样的那道门放在一起，`bootstrap/` 只接它的开与关。

RFC-734 移走这两处之后由守卫钉住。

`embed*` 是打进二进制的文件，平台与四个模块都在读 → `platform/embedded/`。入库的 `embed.generated.ts` 是空壳；构建脚本写出的那份会点名各 owner 的文件，其中有 runtime-management 的 OpenCode 插件脚本。
它以 `with { type: 'file' }` 取路径，不取代码，是“平台不点名模块”的一处具名例外——依赖规则只看得见空壳，所以写在这里。两个自己开数据库的处理函数（`cli/dbCompact.ts`、`cli/migrationReport.ts`）改由 bootstrap 交一个做好的函数。
没有选“全部并进 `bootstrap/`”：多动约 110 个文件，还丢掉“处理函数不得 import 装配”这条规则。没有选“原样写进文档”：`server.ts` 会永远是装配根之外的装配。

**1.2 操作目录**。描述符多给的是：输入输出各有带版本的编解码（多余的键拒收，输出先校验再发）、封闭的公开错误表、幂等键、不经 HTTP 的调用入口。MCP 今天对两种声明走同一条处理链，所以 423 个声明并不缺共享实现、准入或错误映射；
全部换成描述符要动 72 个路由文件，每一处都可能开始拒收今天能过的请求，逐个要做兼容裁定，而换来的东西没有使用者。`compatibility` 声明的 id 不出进程，改名对外不可见；**描述符的 id 会出去**——输入不合格式时，422 的报文与 CLI 的报错都写着它（`platform/operations/invoke.ts:98`、`platform/http/operationRoute.ts:27`），所以描述符的 id 不随意改名。
四个别名（`modules/system-operations/public/operations.ts:24-39`）的 id 也带 `legacy-http.` 前缀，没有人按名字用它们，同由 RFC-734 处理。
新操作的规则：只有一个 HTTP 路由 → 普通路由，什么都不必声明；还要给 MCP 工具用 → owner 写描述符（冻结名单查）；带着授权上下文执行的 CLI 命令（今天是 `user` 与 `package`）→ 描述符，它们经 `invokeOperation`，而它只收描述符。
（2026-12-25 起由 RFC-743 取代半句：操作目录里仍什么都不必声明；前端要用的新端点，在 shared 写一份合同。）
离线的维护命令（备份、恢复、迁移、压缩）没有授权上下文，直接调 owner 的公开命令，不在此列。

**1.3 转出与闲置导出**。允许整文件转出的位置：`public/`、`composition.ts`、`composition/**`（含平台机制的）、`application/{ports,adapters}` 里给外来合同起的本模块名字；三个具名例外：`platform/persistence/persistenceDb.ts`、
冻结的 `platform/persistence/migration/legacy/schemaContract.ts`、RFC-408 锁住的 `application/workgroup/turnIds.ts`（2026-12-23，RFC-734：它如今自己声明东西，不再是转出，具名例外剩前两个）。位置之外整份都是转出的 21 个解散；“整份”指每条语句都是 import、转出，或一行 `export type X = 引入的名字`（只认转出语句是 20 个）。
只数整份会漏：写一句自己的代码就不算了；所以另数位置之外转出的**名字**（489 个，在 145 个文件里，那 21 个也在内），只减不增。

闲置导出只数两类，都按八步做完之后的树：

- **已死的 799 个**：没有生产文件、`scripts/` 或 `e2e/` 读它，本文件自己也不用（只当属性名出现不算用）。其中 235 个是 `schema.ts` 里声明了、谁也不取的表对象（读表一律经 `tablesOf`）；300 个只有测试在读。名字里写明只供测试的 13 个（`…ForTests`）列名保留，其余归零。
  不数 `platform/persistence/migration/epoch1/tables.ts` 的 225 个：那是一条解构，把冻结的整套表按名字交出去，历史迁移的用例各取所需。
- **没人用的第二个名字 949 个**：转出了一次（`export … from`，或先 `import` 再 `export { … }`），没有人从转出的地方取。

只在本文件内使用、多写了 `export` 的 4,172 个不动（1,646 个文件，保护不了什么）。计数按语法树解析 import、跟随转出链，算上解构的 `import()`、类型 import 与模块扩充，`import * as` 只算真正取用的成员；把没有生产读者的 `export` 全部去掉，编译 0 错误（调研与设计门各做一次），证明没有漏数读者。
只剩测试在读的名字逐个问“今天由哪个生产函数做这件事”：§2.4 的第二份写入实现就藏在这一类里。

**1.4 守卫退役**。登记表的 `lines` 与 `classified` 两列没有读者、`classified` 恒为真 → 换成
`keep: { kind: 'lasting', invariant }` 或 `keep: { kind: 'temporary', protects, retireWhen: { pathGone } | { countZero } | { rfcDone }, replacedBy }`。新守卫必须填。登记表的守卫核对：

- **不变量是一份封闭的名单**，写在同一个 JSON 的 `invariants` 里：id、一句话、出处（RFC-294 design §14 的一行、§3 的一条，或产品合同）。两个方向都查：`lasting` 的行指向其中一条，其中每一条至少有一行守卫。
- **`lasting` 要拿得出负对照**（design §13.6）：结构守卫（`ast`、`source-text`、`regex`）必须 `negativeFixture: true`——今天 444 行里有 52 行没有，补上或改成 `temporary`；行为用例靠变异与故障注入证明，不要求这一列。
- **退役条件已满足而该行还在就失败**。只说“旧东西不得回来”的守卫，`pathGone` 从第一天起就成立，不能拿它当退役条件：有更一般的规则盖住它（顶层名单盖住旧顶层目录）就删掉，没有就是 `lasting`。
- 判定写在 `rfc317-architecture-ledgers.test.ts`：它在只改文档的 CI 档里也跑，而 `rfcDone` 正是在只改文档的提交里翻转的；放在别处，红会落到下一个无关的代码提交上。

§13.6 的第二类“风险信号”不是守卫：它不拦提交，是报告里的数（§1.5 就是一例），所以 `keep` 没有这一类。先填点名旧目录或不存在路径的 169 行，再按 owner 填其余。自由文本的一列不选：没有东西核对它，会烂掉。

**1.5 测试边界**。不加新层：工厂留在 `tests/helpers/`。数的口径：测试文件自己写的 import 里，出现两个以上模块的 domain / application / engine / infrastructure / inbound；`public/` 与 `composition` 不算，夹具另计（76 个）。
不算它们，是因为搬一次内部文件时，经装配或夹具取用的测试不用改，改一处就够——这正是这条规则要的。三个文件占了五分之一的越界（执行期资源查询、账号目录读取、操作上下文），改由夹具给出即可由 569 降到约 454。
**不设上限**：最近五周每周新增 11～21 个这样的文件，设了上限，每加一个就得在同一个提交里清掉一个，或者去抬 `counts.json`；而坏处只是搬文件时多改几处 import。数进 `architecture-report.ts`，对账时看它往哪走、为什么。
没有选“每个模块一个 `testing/` 工厂、只许走公开合同”（RFC-294 design §12 的原文，由本条改写）：569 个文件与约 15 个工厂，保护的是同一件事。

**1.6 `*Entry.ts`**。迁到 `composition/` 不成立：infrastructure 不得 import composition，而延迟载入它们的正是 infrastructure；要迁就得连载入者一起迁，约 30 个文件，还要重新量一次延迟载入的边界（RFC-685 量得两次载入会把节点锁晚发九个微任务）。
守卫只看 `modules/*/infrastructure/` 下的 `*Entry.ts`：函数体里只有 `const` 与一个返回的调用，每个导出的函数转交一次（`reviewRouteEntry.ts` 有九个）；可选依赖用条件表达式往下传可以，`if`、循环、`try`、`throw`、表与 SQL 不可以。
`bootstrap/` 的三个与 `platform/` 的一个同名后缀文件是 Worker 或子进程的主文件，不在此列。原来还想数“这 11 个之外调用本模块用例的 infrastructure 文件”（59 个），不作判据：语法分不清用例与普通函数，这 59 个里 13 个只取一个错误类，而经普通函数取用的用例又看不见；那是 RFC-294 design §3 第 10 条的事，照旧由对账跟踪。

## 2. 本 RFC 执行的部分

### 2.1 `src/db/`（T1a、T1b）

七个文件、1,334 行；引用者去重后生产 41 个文件、测试 275 个、脚本 5 个。

| 现在                                                                | 去向                                                                                                                                           |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `client.ts`                                                         | `platform/persistence/sqlite/databaseClient.ts`；活 schema 是第一个参数。只有测试在用的 `createInMemoryDb` → `tests/helpers/sqliteDatabase.ts` |
| `txSync.ts`、`transactionScope.ts`、`integrity.ts`                  | `platform/persistence/sqlite/`，同名                                                                                                           |
| `schemaAdmission.ts`（与 `platform/persistence/sqliteMigrator.ts`） | `tests/helpers/epoch1Protocol/`（§0 第 3 条）                                                                                                  |
| `observation.ts`、`graphDevelopment.ts`                             | 删除，没有读者                                                                                                                                 |
| `bootstrap/persistenceBaseline.ts`                                  | `tests/helpers/persistenceBaseline.ts`，改动之后只有测试读它                                                                                   |

运行时按路径取的只有统计 Worker（§0 第 4 条）。`src/db`、`src/config` 里没有别的二进制入口、Worker 入口或迁移文件。

**规则**：`.dependency-cruiser.cjs` 的 `no-routes-to-db`、`no-transport-to-db` 改指新目录；架构门（`architecture/rfc294Gates.ts`）里写死 `db/` 的几处收成一个常量；目标早已不存在的 `schema-table-import` 删除；90 个边界测试里的 168 处写法、CI 分档、一个工作流与文档随改。
目录写法一律带结尾的 `/`：调研里九处漏写，连同目录旁边的 `sqliteLogicalSource.ts` 一起匹配了。

### 2.2 `src/config/`（T2）

一个转出，11 个生产文件与 24 个测试文件改 import 真正的模块。两个守卫随之收紧（§0 第 8 条）。

### 2.3 没有生产读者的转出与不可达文件（T3）

- **转出**：基线的 7 个里 1 个随兼容岛并入（RFC-732）消失、2 个已在 T1 删除；其余 4 个（`modules/{knowledge-evolution,run-observability}/composition.ts` 等）之所以存在，是因为一条测试要求每个 owner 的 `composition.ts` 里都有 `schemaContribution` 这个词，而装配读的是 `composition/schema.ts`。
  删除它们，并去掉另外 14 个 `composition.ts` 里同样没有读者的一行；那条测试改为断言相反的事：谁也不再转出第二次。
- **不可达**：`aw-inventory-dump.mjs` 其实可达——它由子进程载入，不是 import；门认识“进程载入的资产”，由载入它的代码钉住，带两条负对照。`standbyExecutionAuthority.ts`、`postgresqlTaskLifecycleTransaction.ts` 只有测试在用 → `tests/helpers/`；
  `submitTaskContinuation.ts` 是一行转交 → 删除。上限 4 → 0，名单与维持名单的机关一并删去。

### 2.4 任务状态的旧写入实现（T4）

| 测试文件                                              | 保护的行为                                                                              | 今天承担它的生产代码                                                                             |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `rfc097-task-status-cas`                              | 状态的比较并交换与各道门                                                                | `taskRuntimeLifecyclePersistence.ts` 的 `trySet`                                                 |
| `rfc207-runtime-accounting`                           | 离开 `running` 时把这一段计入运行时长                                                   | 同上                                                                                             |
| `rfc300-terminal-workspace-policy`                    | 回收认领与终态同写                                                                      | 同上，带 `terminalWorkspacePrune`                                                                |
| `rfc165-workspace-gc`                                 | 已回收或已认领的工作区挡住复活                                                          | 同上的复活门（用户遇到的拒绝在恢复与准备重试各自的准入里，`rfc359-w10-resume-admission-parity`） |
| `rfc359-w16-task-lifecycle-write-sequence`            | 次序：门、比较并交换、事件、发布                                                        | `writeTaskRuntimeLifecycleInTx`                                                                  |
| `rfc243-executor-facade`                              | 等待靠发布的事件结束，不靠 60 秒轮询                                                    | `trySet` → 提交后发布                                                                            |
| `rfc287-t13-deferred-prep`                            | 准备失败让任务失败一次                                                                  | `deferredRepositoryPreparation.ts`，经端口                                                       |
| `rfc733-preparation-failure-keeps-status`（新增）     | 准备失败时任务已不是 `pending`：无论变成什么都不动                                      | 同上                                                                                             |
| `rfc202-lifecycle-exits`                              | 终态钩子在 `done` / `canceled` 触发、`failed` 不触发；钩子出错不挡转换                  | `trySet` → 提交后发布                                                                            |
| `rfc300-webhook-workspace-cleanup-e2e`                | `done`、`canceled` 之后清理工作区；`failed` 与关停留下的 `interrupted` 之后留着         | `abortAllActiveTasks`                                                                            |
| `rfc097-cancel-wins`                                  | 限额扫描之后、取消之前任务自己做完：保持 `done`，不写限额文字（它只写在 `canceled` 上） | `enforceLimits`                                                                                  |
| `review-multidoc-inherit`、`lifecycle-wrapper-nested` | 它们需要的状态真的写进去了                                                              | `trySet`                                                                                         |
| `review-cancel-concurrency`                           | 评审决定与取消不会都成立                                                                | `taskCancel.ts`、`trySet`                                                                        |

新增的一个补上设计门找到的缺口：把那处写入放宽到 `canceled` 或任何一个进行中的状态，13 个文件 206 条用例全绿——准备期间的取消会先打断准备，走不到这里。它在真正写入之前把任务改成其余七个状态中的每一个，两个引擎都跑；四处变异各自抓到。

两条原来已经什么都没测：`rfc097-cancel-wins` 的夹具自 RFC-207 起缺 `runningSince`，限额扫描没有可取消的对象，竞争从未发生；`review-cancel-concurrency` 里模拟的调度写入早就被拒绝而没有人断言。都修好。
看着旧实现的守卫（`rfc317-transition-table-oracle` 等五份）改看生产的写者；RFC-662 冻结的错误普查少了旧写者的九处构造，八个码与各自的状态不变。

新旧两份的差别（都到不了用户，因为旧实现只剩“准备失败”一个生产调用者，两份在那里行为相同）：旧的复活自己读磁盘、只看两个回收列，没有上下文时不带 owner 栅栏；生产的问工作区存在性端口，比较并交换还核对修订号、工作区根、删除与来源栅栏，总是带栅栏并锁住聚合根。

### 2.5 过期的放行（T5）

`architecture/census.ts` 不再放行 `task-execution/public/topology`，它改作负对照：植入这个文件与一处从 `server.ts` 的 import，原来失败 2 条，现在 3 条。

### 2.6 W5 的余项（T6a、T6b）

- **两个裸引用成员**：`BoundGate(input).scopeRoot` 与 `PortArtifactReadRequest.fallbackWorkspaceRef` 带上品牌（存的空串 `''` 仍是合法值，行为不变），`rfc726-workspace-ref-brand-boundary` 的推迟清单 13 → 11，余下的都不是引用。任务里代理的一次运行只归档、不读，它的 `read` 包装没有读者，删去。
- **托管的位置闭包**：十个 `locate` / `reference` 闭包与一处直接调用，七个接收方。development-automation 的四个直接收 `WorkspaceLocations`；resource-catalog 的三个里，插件代次声明一个 `reference(owner, path)`，MCP 诊断根本不需要位置——它问的是一次会话，与运行器给那次会话的引用比较。
  只留一个闭包：`execution.hostedAgents.reference`，RFC-725 的守卫钉着它。`cs-workspace:` 这种写法只留在 source-control，新守卫钉住。没有行为用例的 `composeCrewStationDevelopmentEvidence` 补上（`rfc733-hosted-development-locations`，两个引擎，六处变异全抓到）。

## 3. 计数

| 项                                     | 前  | 后  |
| -------------------------------------- | --- | --- |
| `src/` 顶层                            | 10  | 8   |
| `unreachable-production-files`（上限） | 4   | 0   |
| 没有生产读者的转出文件（RFC-732 之后） | 6   | 0   |
| 引用品牌的推迟清单                     | 13  | 11  |
| 转移表守卫看到的写入点                 | 49  | 54  |

§1 表里“今天”的数是八步做完之后的（2026-12-23）；守卫登记表点名旧目录或不存在路径的行随搬迁从 147 变成 169。

## 4. 测试策略

- **规则等价**：11 处植入（路由开客户端、路由只取类型、`platform/http|mcp|websocket`、`server.ts`、domain、composition、application、engine、公开合同）在改动前后报出同样的错误；203 个改过的路径写法与 3,838 个 import 写法逐个比对，说得更多的 71 个只多出本来就在 `platform/persistence/sqlite/` 的 17 个文件，其余对不上的 27 个逐个看过。
- **生产变异**：§2.4 每行至少一处；六处托管位置的变异。
- **托管对拍**：七个接收方 × 19 种引用 × 每个操作，改动前后 592 行。
- **读源码文本的用例**：守卫登记表不全，705 个读源码文本的用例文件全跑一遍；`test-suite-policy` 每次搬迁都跑。
- **二进制**：构建一次、用自己的数据目录启动，统计与维护两种 Worker 都在其中运行。

## 5. 行为差异（全部）

1. 替换了 schema 历史的空库（只有测试这么做）拿到后继的版本头，不再报 `database-older-than-binary`。
2. 托管运行时诊断：会话行里若记着**另一次会话**的引用，过去当作“工作区还在”，清理时会放掉那次会话的工作区；现在当作不在，该行隔离。生产从不写这样的行（唯一的写者写的是自己那次会话的引用）。
3. 仓库准备失败而状态写入落空时，日志里 `error` 字段的文字改由生产的写者给出；存进库的行不变。
4. 没有活 schema 的装配（守护进程）若去**校验** SQLite 恢复，现在报 `restore-verification-unavailable`，与 PostgreSQL 一侧早已如此相同。守护进程的恢复路由只暂存、列出与取消，走不到校验。

下面两条来自随同推送的两处小修，用户看得见：

5. 能力模板列表（`GET /api/capability-templates` 与对应的 MCP 列表）按名字、再按 id 排序。过去没有写次序：SQLite 按插入先后，PostgreSQL 上改过的一行会挪到最后。仓库的能力矩阵也写明按能力名，次序与今天相同。
6. 限额扫描要取消的任务已经自己结束，或取消没有成功时，不再记成“因限额取消”：不计数、不打日志、不留恢复记录。

## 6. RFC-294 演进

终态写进 design §2（目标树的入口层）、§3（`*Entry.ts`）、§12（测试边界，改写原文的 `testing/` 工厂）与 §13.6（`keep` 的形状），判据写进 plan §4.6；design §2 关于 `db/`、`config/` 的补注改为已归位；plan §4.3 的推迟清单与托管闭包两条销账。
W9-D 余下的再分两个 RFC（plan §4.6）：**RFC-734** 做结构的一半——1.1、1.2、1.6、整份转出的文件、平台里的任务规则与余下的第二份实现；**RFC-735** 做清理的一半——闲置导出、`keep`、什么也查不到的断言、测试夹具。最后是 AC-18 核对、code map 与文档。

## 7. 余项（交 RFC-734 / 735，除非另注）

- 生产写者自己的复活分支也没有生产调用者（恢复、重试与准备重试各有自己的准入）；`taskLifecycle.ts` 的节点一半是同样的第二份（177 行，9 个测试文件）。
- `platform/` 里只有 task-execution 在读的任务规则：`nodeRunAttempt.ts`、`taskCheckpoint.ts`、`taskRepository.ts`、`persistence/taskRepositorySurface.ts`——design §3 禁止平台持有任务策略。
- `domain/ownership.ts` 里 T4 之后没有读者的一段；`TaskExecutionIntentPersistence.submitContinuation` 与 `composition/portArtifacts.ts` 的两个导出只剩测试在用；第二份 `isTerminalTaskStatus`（workspace-insight）。
- 被角色夹具 `rfc395-nonruntime-source-roles.json` 藏住的 12 个不可达文件（测试预言与转换的旁支）。
- 自 `src/db/schema.ts` 删除（2026-10-26）起就什么也查不到的断言：6 处整条、6 处一条规则里的一支；三条来源目录已不存在的依赖规则。它们是 §1.4 退役条件的第一批使用者。
  （RFC-735 用脚本逐个字面路径核对，实际是断言约 70 处、规则的分支 25 处、对着空字符串的断言 11 处、只说“文件不在”的 26 处，都已删去。）
- `architectureReport.ts` 的 owner 表里一百多个已删除的路径。
- §5 第 6 条的缺陷是 T4 让竞争用例真的发生竞争之后才看见的（`application/resourceLimitEnforcement.ts`）；修复单独成一个提交，随本 RFC 推送。
- 端到端用例的注释里还有大量旧目录的 `file:line`（`src/routes/`、`src/services/`、`src/db/schema.ts`），随 code map 与文档一起处理。
- `CLAUDE.md` 说任务状态经 `public/operations` 的 `setTaskStatus` / `trySetTaskStatus` 写——RFC-480 起已不成立。规则文件由用户决定，收口时一起呈。

## 8. 设计门

2026-12-23，只读 subagent（只审功能），被审 `2c26bbf4d`；八步由它在自己的副本里重放。结论：**通过，没有阻塞项**；八条应改、九条小项，逐条按源码核对后全部处理。

| 意见                                                                                              | 处理                                                                                                   |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| AC-4 有一行只保护了一半：准备失败时若任务已被取消，没有用例发现它被改写成 `failed`                | 新增 `rfc733-preparation-failure-keeps-status`：其余七个状态各一条，两个引擎，四处变异各自抓到（§2.4） |
| 1.3 的 513 不是那句话定义的数，漏说了排除 `migration/` 与 `schema.ts` 的 509 个；只数整份转出会漏 | 口径写清、按最终的树重量；表对象计入；另数位置之外转出的名字                                           |
| 1.4 可以什么都不退役也达标；判定放错测试会让红落到别人的提交                                      | 封闭的不变量名单、`lasting` 要有负对照、判定进只改文档的那一档                                         |
| 1.5 与 RFC-294 design §12 原文矛盾，设上限会挡住每周十几个正常的新用例                            | 不设上限，进报告；§12 的改写列入 §6                                                                    |
| 1.6 的第二条判据语法上查不了；形状说得太窄，也没说范围                                            | 去掉第二条；形状与范围写实                                                                             |
| §2.4 三行写错了保护的行为                                                                         | 改正，保护本身没有少                                                                                   |
| 1.2 说操作 id 不出进程，描述符的会出去；CLI 一半没有判据                                          | 理由改正；CLI 按有没有授权上下文分                                                                     |
| 1.1 会把按请求做的决定一起搬进只许装配的 `bootstrap/`；打进二进制的那份文件会点名模块             | 三处决定各归其主，加守卫；后者写成具名例外                                                             |

小项：新守卫 G6 放过换了名字的闭包与正则写法（成员改成精确名单，正则也查）；`rfc726` 一条标题的数字；大库响应工作流没有盯住它的脚本新 import 的夹具；§5 漏列第 4 条；几处旧数字与旧路径。`perf:sweep` 的缺陷已由 `480c359b7` 修好。

它另外实跑过：两个版本各自首次启动得到相同的 1,002 个 schema 对象；同一个数据目录旧→新→旧→新→新（二进制与源码各一遍）没有警告；39 条离线命令的退出码与文字相同；两个引擎跨版本恢复归档；SQLite 六个、PostgreSQL 两个旧版本升级到改动后的树；
34 种引用经七个托管接收方的每个操作共 1,731 个结果，只有 §5 第 2 条的 10 个不同；19 个守卫与依赖规则在改动前后的植入对照。

## 9. 实现门

2026-12-23，另一个只读 subagent（只审功能），被审 `4bfc692a7..7c3a5bbf4`（十二个提交、679 个文件，提交号是推送前的）。结论：**通过，没有必须先改的**；三条应改、五条小项，逐条按源码核对后处理。

| 意见                                                                                                                                               | 处理                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 1.1 写着“`bootstrap/` 里没有一处读请求”，其实有两处，RFC-734 的守卫一加上就会红                                                                    | §1.1 写明两处、去向与规则，判据改成 2 → 0；RFC-294 design §2 与 plan §4.6 随改                                          |
| §5 第 5 条的缺陷在定时任务、Webhook 端点、运行时、登录方式、开发适配器与几个不分页的资源列表上也有（PostgreSQL，经真实 HTTP 应用量得）；早于本 RFC | 小修 `7b4a0518c` 已把次序写进语句                                                                                       |
| 文本漏了随同推送的两处小修：proposal 说用户看不到差别，§5 标题写着“全部”，提交数写成八个                                                           | 改正                                                                                                                    |
| 两条守卫各有一个缺口：顶层名单只看 `.ts` 文件；先取文件地址、另一处才启动的 Worker 不算 import `bootstrap/`                                        | 名单改读目录；`new URL('…', import.meta.url)` 一律算数。各带负对照，并在真实的树上各植入一次确认变红                    |
| §2.4 有一行把保护的行为写反了；几处旧路径、旧注释与中间版本的数字                                                                                  | 改正。`docs/audit-backlog.md` 是带日期的记录，只改还会被照着走的一条（EVENT-24）                                        |
| §1.3 的口径不够细：只按这段话另写一份计数，三个数对不上                                                                                            | 逐个名字比对，差在三处口径（属性名算不算用、先 import 再 export、`import * as`），写细后采用更严的一份：799 / 949 / 489 |

它自己实跑过：任务状态写者与准备失败路径上的变异，只有与原行为等价的几处没被抓到，三处在 PostgreSQL 上重复；自己植入的违规除上表两个缺口外都抓到；36 条离线命令用新旧两个二进制各跑一遍，文字与退出码相同；`db migrate --to postgresql` 两个二进制各一遍，
之后的体检、备份、校验相同；两个守护进程在 PostgreSQL 上对 14 个读取路由回答相同，没有警告；32 种引用经七个托管接收方共 1,449 个结果，只有 §5 第 2 条不同。

集中验证（推送前的提交上）：SQLite 核心层 26,814 条通过、0 失败、62 跳过；PostgreSQL 209 个文件 1,931 条通过，要两个引擎一起跑的与要真实库的另跑，全绿；新旧二进制在同一个数据目录上旧 → 新 → 旧各启动一次，统计与维护两种 Worker 都运行过，没有警告；
植入 11 处违规，前后都是同样的五个守卫变红。

## 10. 上库

2026-12-23，十六个提交一次推送：`dab0084df`（T1a）、`80a1e9678`（T1b）、`bf00bb2da`（T2）、`cf824d42b`（T3）、`95fb95312`（T4）、`999da5c8d`（T5）、`fc89dbf64`（T6a）、`3d6da3b6e`（T6b）、`dbc8ff41a`（T7），两处小修 `da8dbf3b4`、`0f7aaeacb`，设计门 `cb4746c55`、`db compact` 的用例 `5ce7ae1d7`、两份文档 `421daabb1` 与 `de8791691`、实现门 `e50e98a5a`。

CI：

- `e50e98a5a`（run 51310292502）：25 个作业通过、3 个按档跳过。后端核心分片 4/4 红，原因在本 RFC：文档契约测试多了一个文件，写死个数的两处只改了一处，`6be7fb6d2` 改正；macOS 端到端没有分到机器。
  同一提交的 windows-platform、git-protocols-e2e、maintenance-soak-nightly、visual-regression-nightly 通过。
- `6be7fb6d2`（run 51313716166）：25 个作业通过；红的两处早先就登记在 `docs/audit-backlog.md`，都是间歇出现、与本 RFC 无关——前端草稿保存漏出的一个请求（4,077 条里 1 条），macOS 上 MCP 探测那条端到端（`8fc4dda5f` 让它报出第一次失败的真因）。
- 列表次序的小修 `7b4a0518c`（run 51322056528）：三个后端分片红，三份录制语句的黄金没有跟上新的次序，`1bea1a7f4` 改正。
- `1bea1a7f4`（run 51326738309）：28 个作业全部通过、3 个按档跳过，含 macOS 端到端；本 RFC 的十六个提交都在其中。
