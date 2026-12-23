# RFC-733 设计：W9-D 第一步——终态与顶层目录归位

路径相对 `packages/backend/src/`，用例相对 `packages/backend/tests/`。数字量自 `5810e190e`（调研的基线；§1 的量自八步做完之后的树），重放时以当时的源码为准。调研全文、重放脚本与补丁在本会话的 scratch 里，结论与依据摘入本文。设计门的记录见 §8。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **先写终态，再动代码**：六个问题的裁定与判据在 §1，写进 RFC-294 的 design §2、§13.6 与 plan §4.6；本 RFC 只执行其中已经不需要再裁定的部分，其余由 RFC-734 照做。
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
9. **八个提交、一次验证、一起推送**（plan §1）。

## 1. 终态（六条裁定，RFC-734 执行其余）

| 问题                   | 今天（实测）                                                            | 裁定                                                                            | 判据                                                                                                                           |
| ---------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1.1 入口层             | `cli/` 14 个文件 2,507 行、`main.ts` 553、`server.ts` 892、`embed*` 303 | 目标树多一层**入口**：顶层恰好是 `bootstrap/ cli/ main.ts modules/ platform/`   | 顶层名单 8 → 5（守卫）；`cli/` 里自己开数据库的文件 2 → 0                                                                      |
| 1.2 操作目录           | 586 个声明：159 个描述符、423 个 `compatibility`、4 个别名              | `compatibility` 是**常驻形态**，改名 `route`；描述符只在值得的地方要求          | MCP 工具绑定的非描述符操作：冻结名单 75 条，只减不增；“债”的字样与 `legacy-http.` 前缀为 0                                     |
| 1.3 转出与闲置导出     | 189 个纯转出文件；没有生产读者的导出 6,190 个                           | 转出只许出现在合同与装配的位置；闲置导出只数两类真有代价的                      | `counts.json` 三项只减不增：位置之外的转出文件 21 → 0、生产里已死的导出 513 → 0、没人用的第二个名字 890 → 0                    |
| 1.4 守卫退役           | 513 行登记，没有退役条件                                                | 每行一个结构化的 `keep`：长期的指向不变量，临时的写保护对象、退役条件与替代证据 | 没有 `keep` 的行 → 0；退役条件已满足而还在的行 = 0，由登记表自己的守卫判                                                       |
| 1.5 测试边界（D20）    | 3,429 个测试文件里 2,015 个 import 模块内部，569 个伸进两个以上模块     | 测试可以 import 它所测模块的内部；伸进第二个模块的要计数                        | `tests-reaching-into-two-modules` 从 569 起只减不增                                                                            |
| 1.6 `*Entry.ts`（R44） | 11 个，全在 collaboration 的 `infrastructure/`                          | 保留这种形态，形状可查                                                          | 守卫：只有 import、构造依赖与一次转交；`*Entry.ts` 之外调用本模块用例的 infrastructure 文件不超过今天的数（调研数得 59），只减 |

**1.1 入口层**。`main.ts` 解析参数并分派，`cli/` 的处理函数只取模块的公开合同与平台机制、不 import `bootstrap/`。`server.ts` 其实不是入口：只有 `bootstrap/` import 它，里面是路由装配的类型、约 55 组路由的绑定、挂载次序与请求管线 → `bootstrap/httpRoutes.ts`
与 `bootstrap/httpApplication.ts`，`/api/whoami` 归 identity-access 的路由。`embed*` 是打进二进制的文件，平台与四个模块都在读 → `platform/embedded/`。两个自己开数据库的处理函数（`cli/dbCompact.ts`、`cli/migrationReport.ts`）改由 bootstrap 交一个做好的函数。
没有选“全部并进 `bootstrap/`”：多动约 110 个文件，还丢掉“处理函数不得 import 装配”这条规则。没有选“原样写进文档”：`server.ts` 会永远是装配根之外的装配。

**1.2 操作目录**。描述符多给的是：输入输出各有带版本的编解码（多余的键拒收，输出先校验再发）、封闭的公开错误表、幂等键、不经 HTTP 的调用入口。MCP 今天对两种声明走同一条处理链，所以 423 个声明并不缺共享实现、准入或错误映射；
全部换成描述符要动 72 个路由文件，每一处都可能开始拒收今天能过的请求，逐个要做兼容裁定，而换来的东西没有使用者。操作 id 不出进程（HTTP、MCP 与页面都不带），改名对外不可见。
新操作的规则：只有一个 HTTP 路由 → 普通路由，什么都不必声明；多一个入站适配器（MCP 工具、CLI）→ owner 写描述符。

**1.3 转出与闲置导出**。允许整文件转出的位置：`public/`、`composition.ts`、`composition/**`（含平台机制的）、`application/{ports,adapters}` 里给外来合同起的本模块名字；三个具名例外：`platform/persistence/persistenceDb.ts`、
冻结的 `platform/persistence/migration/legacy/schemaContract.ts`、RFC-408 锁住的 `application/workgroup/turnIds.ts`。其余 21 个解散。闲置导出只数两类：生产里已死的（没有任何生产使用，513 个）与第二个名字没人用的（890 个）；
只在本文件内使用、多写了 `export` 的 4,787 个不动（1,690 个文件，保护不了什么）。计数按语法树解析 import、跟随转出链，算上解构的 `import()`、类型 import、模块扩充与 `scripts/`、`e2e/` 的读者；调研把 6,190 个 `export` 全部去掉，编译 0 错误，证明没有漏数读者。
只剩测试在读的名字逐个问“今天由哪个生产函数做这件事”：§2.4 的第二份写入实现就藏在这一类里。

**1.4 守卫退役**。登记表的 `lines` 与 `classified` 两列没有读者、`classified` 恒为真 → 换成
`keep: { kind: 'lasting', invariant }` 或 `keep: { kind: 'temporary', protects, retireWhen: { pathGone } | { countZero } | { rfcDone }, replacedBy }`。登记表的守卫核对不变量存在，并在退役条件已满足而该行还在时失败；新守卫必须填。
先填点名旧目录或不存在路径的 147 行，再按 owner 填其余。自由文本的一列不选：没有东西核对它，会烂掉。

**1.5 测试边界**。不加新层：工厂留在 `tests/helpers/`。三个文件占了五分之一的越界（执行期资源查询、账号目录读取、操作上下文），改由夹具给出即可由 569 降到 454。没有选“每个模块一个 `testing/` 工厂、只许走公开合同”：569 个文件与约 15 个工厂，保护的是同一件事。

**1.6 `*Entry.ts`**。迁到 `composition/` 不成立：infrastructure 不得 import composition，而延迟载入它们的正是 infrastructure；要迁就得连载入者一起迁，约 30 个文件，还要重新量一次延迟载入的边界（RFC-685 量得两次载入会把节点锁晚发九个微任务）。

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

| 测试文件                                              | 保护的行为                                             | 今天承担它的生产代码                             |
| ----------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------ |
| `rfc097-task-status-cas`                              | 状态的比较并交换与各道门                               | `taskRuntimeLifecyclePersistence.ts` 的 `trySet` |
| `rfc207-runtime-accounting`                           | 离开 `running` 时把这一段计入运行时长                  | 同上                                             |
| `rfc300-terminal-workspace-policy`                    | 回收认领与终态同写                                     | 同上，带 `terminalWorkspacePrune`                |
| `rfc165-workspace-gc`                                 | 已回收或已认领的工作区挡住复活                         | 同上的复活门                                     |
| `rfc359-w16-task-lifecycle-write-sequence`            | 次序：门、比较并交换、事件、发布                       | `writeTaskRuntimeLifecycleInTx`                  |
| `rfc243-executor-facade`                              | 等待靠发布的事件结束，不靠 60 秒轮询                   | `trySet` → 提交后发布                            |
| `rfc287-t13-deferred-prep`                            | 准备失败让任务失败一次，已结束的不动                   | `deferredRepositoryPreparation.ts`，经端口       |
| `rfc202-lifecycle-exits`                              | 守护进程停止 → `interrupted`；限额文字只在 `failed` 上 | `abortAllActiveTasks`、`enforceLimits`           |
| `rfc300-webhook-workspace-cleanup-e2e`                | 清理在 `interrupted` 之后运行                          | `abortAllActiveTasks`                            |
| `rfc097-cancel-wins`                                  | 先到的取消胜过限额扫描                                 | `enforceLimits`                                  |
| `review-multidoc-inherit`、`lifecycle-wrapper-nested` | 它们需要的状态真的写进去了                             | `trySet`                                         |
| `review-cancel-concurrency`                           | 评审决定与取消不会都成立                               | `taskCancel.ts`、`trySet`                        |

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

## 4. 测试策略

- **规则等价**：11 处植入（路由开客户端、路由只取类型、`platform/http|mcp|websocket`、`server.ts`、domain、composition、application、engine、公开合同）在改动前后报出同样的错误；205 个改过的路径写法与 3,844 个 import 写法逐个比对，说得更多的 70 个只多出本来就在 `platform/persistence/sqlite/` 的 17 个文件。
- **生产变异**：§2.4 每行至少一处；六处托管位置的变异。
- **托管对拍**：七个接收方 × 19 种引用 × 每个操作，改动前后 592 行。
- **读源码文本的用例**：守卫登记表不全，705 个读源码文本的用例文件全跑一遍；`test-suite-policy` 每次搬迁都跑。
- **二进制**：构建一次、用自己的数据目录启动，统计与维护两种 Worker 都在其中运行。

## 5. 行为差异（全部）

1. 替换了 schema 历史的空库（只有测试这么做）拿到后继的版本头，不再报 `database-older-than-binary`。
2. 托管运行时诊断：会话行里若记着**另一次会话**的引用，过去当作“工作区还在”，清理时会放掉那次会话的工作区；现在当作不在，该行隔离。生产从不写这样的行（唯一的写者写的是自己那次会话的引用）。
3. 仓库准备失败而状态写入落空时，日志里 `error` 字段的文字改由生产的写者给出；存进库的行不变。

## 6. RFC-294 演进

终态写进 design §2（目标树的入口层）与 §13.6（`keep` 的形状），判据写进 plan §4.6；design §2 关于 `db/`、`config/` 的补注改为已归位；plan §4.3 的推迟清单与托管闭包两条销账。W9-D 收口（RFC-734）剩下：§1 其余部分、code map 与文档、AC-18 核对。

## 7. 余项（交 RFC-734，除非另注）

- 生产写者自己的复活分支也没有生产调用者（恢复、重试与准备重试各有自己的准入）；`taskLifecycle.ts` 的节点一半是同样的第二份（177 行，9 个测试文件）。
- `platform/` 里只有 task-execution 在读的任务规则：`nodeRunAttempt.ts`、`taskCheckpoint.ts`、`taskRepository.ts`、`persistence/taskRepositorySurface.ts`——design §3 禁止平台持有任务策略。
- `domain/ownership.ts` 里 T4 之后没有读者的一段；`TaskExecutionIntentPersistence.submitContinuation` 与 `composition/portArtifacts.ts` 的两个导出只剩测试在用；第二份 `isTerminalTaskStatus`（workspace-insight）。
- 被角色夹具 `rfc395-nonruntime-source-roles.json` 藏住的 12 个不可达文件（测试预言与转换的旁支）。
- 自 `src/db/schema.ts` 删除（2026-10-26）起就什么也查不到的断言：6 处整条、6 处一条规则里的一支；三条来源目录已不存在的依赖规则。它们是 §1.4 退役条件的第一批使用者。
- `architectureReport.ts` 的 owner 表里一百多个已删除的路径。
- 一处小缺陷，本 RFC 落地后直接修、不立 RFC：限额扫描的取消输给了任务自己的结束时，仍记一次“因限额取消”（`application/resourceLimitEnforcement.ts:59-81`；它的竞争用例在 T4 才真的发生竞争）。
- `CLAUDE.md` 说任务状态经 `public/operations` 的 `setTaskStatus` / `trySetTaskStatus` 写——RFC-480 起已不成立。规则文件由用户决定，收口时一起呈。

## 8. 设计门

（待补）
