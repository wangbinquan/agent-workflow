# RFC-294 技术设计：后台最终层次架构

> **2026-12-13 运行时合同**。变更业务规则先看 §3、§4.2，涉及事务或外部动作看 [§4.3](#43-事务)，
> 持有状态看 [§10](#10-装配根与生命周期)，验收看 §13～14 与 [plan §7](./plan.md#7-验证栈)。
> 按日期标注的偏差描述当日快照。历史进展见 plan §1.2，当前开放范围见 plan §8。

> **2026-10-16 刷新版。** 本文只保留目标合同：原则、物理结构、层次规则、context 依赖、各 context 的边界要点、
> 执行结构、身份模型、部署与存储维度、装配与生命周期、治理模型和终局不变量。精确接口以代码
> （各模块 `public/*.ts`、`application/ports/*.ts`）与后继 RFC 的 design 为准（proposal D13）。
> 刷新理由与源码证据见 [2026-10-16 全面审视](./review-2026-10-16.md)；刷新前全文（含旧 §3.5 的 exact 接口草图、
> 旧 §5～§14 的领域细则与历次 SHA 证据）见 `archive-20261016-design.md`。当前指标见最近一次 dated review 或按需报告；[status.md](./status.md) 为生成说明。
>
> **2026-11-09 第二次校正**（证据见 [2026-11-09 独立对账](./review-2026-11-09.md)）：§2 写明 infrastructure 的含义，§3 增常驻规则
> 10～12，§3.1 的现状偏差段补记余债的 owner，§3.2 写明不属于合同的构件与 `public/operations` 的范围，§4.2 按 2026-08-26 硬规则
> 对齐，增 §5.6，§9.3、§10.2 记现状偏差，§13.2、§13.3 各补一句并增 13.4 / 13.5，§14 改两行、增五行，§15 增六行。§3.1 的 DAG、
> IA 矩阵行与 §3.4 表首列未改动。
>
> **2026-12-24 扩展性评估后的刷新**（证据见 [2026-12-24 评估](./review-2026-12-24-extensibility.md)）：§3.1、§9.5、§12 各记一段现状偏差，§5.6 补注，§13.5 增一步，§14 补一句，
> 新增 §17（扩展点与触发式演进）。§3.1 的 DAG、IA 矩阵行、§3 的层次矩阵与 §3.4 的表都没有改动。
>
> 机器解析约定：`tests/architecture/rfc294-design-parity.test.ts` 读取本文 §3.1 的第一个
> `flowchart LR` mermaid（context DAG）、以 `| IA \`public/types\` type-only`开头的矩阵行，以及 §3.4 表的首列，
> 与 `rfc294Target.ts` 的 `TARGET_CONTEXT_EDGES` / `TARGET_PUBLIC_CONTEXTS` 对拍。三处内容的增删必须与目标常量同批修改；
> 本次刷新未改动目标边集与 context 集。

## 1. 设计原则

### 1.1 Feature-first，模块内分层

若继续把所有 transport 放 `routes/`、所有业务放 `services/`、所有持久化放 `db/`，一个功能变化必然横穿多个全局目录，
模块 owner 无法从路径判断。目标态先按 bounded context 聚合，再在模块内部区分 domain、application、engine、ports、
infrastructure 与装配入口。分层约束有相应职责的代码。简单查询可直接由 application 定义投影端口并由 adapter 实现，
不要求建立空目录、占位接口或没有业务决定的中转层。

### 1.2 统一机制，不抹平领域差异

- 要统一：可信 authority / command envelope、OCC、事务、outbox、apply 恢复、进程监管、执行装配、资源可见性查询形态、
  后台生命周期、装配图。
- 不强行统一：六类资源各自的不变量、call 与 wrapper、review 与 clarify 的内容模型、workgroup assignment 与 NodeRun 生命周期。

抽象只有同时满足以下条件才进入共享内核：至少两个真实生产 consumer、语义与失败 / 恢复合同相同、旧实现可被删除、
存在阻止第二实现再长出的结构门。否则留在领域模块。

### 1.3 依赖倒置以源码 import 为准

运行时会从 application 调到 engine / infrastructure，但源码依赖方向相反：application 定义 port，外层实现 port，bootstrap 注入。
不能靠动态 import、模块级 setter、`bind*` 侧表或从 public 文件 re-export 内部实现来假装消环。

### 1.4 单写源、可重建读模型

- 每个聚合只有一个 command writer，同一非法输入在任何入口得到同一错误；
- query projection 可独立优化或重建；
- 不以“双写旧表和新表、以后再删”为常态迁移方式；
- schema 迁移需要 expand / backfill 时，新旧读取互为 oracle，并明确删回退判据的时点。

### 1.5 提交与外部效果分相

事务内写业务事实、audit、持久事件与必要意图。提交后按消费者的投递合同处理。

- `critical`：必须最终发生，持久 outbox + 幂等 consumer；
- `rebuildable`：可从事实表重建，reconcile + 可选即时消费；
- `ephemeral`：WS invalidate / telemetry，提交后 best-effort。

事件类别必须由事件注册表穷尽声明。同一事件可有不同等级的消费者。§4.3 的动作处理方式与投递等级分别选择。

### 1.6 文档定方向，代码定接口

总纲描述边界、方向、职责与不变量；它给出的类型名只是说明用的草图。某个跨域接口的确切形状，由实现它的后继 RFC
在其 design 中确定，并以代码中的 `public/*.ts` / `application/ports/*.ts` 为唯一事实源。总纲与代码不一致时，先判断是代码
违反了方向（修代码），还是草图过时（修总纲），不得以“对齐总纲草图”为由引入未被需要的字段或方法。

### 1.7 差异只在边缘：部署与存储

单机与托管、SQLite 与 PostgreSQL 的差异只允许出现在三处：infrastructure 的适配器、`platform/` 的机制与厂商客户端、
bootstrap 的选择。业务算法、状态机与校验规则只写一份。

## 2. 目标物理结构

```text
packages/backend/src/           # 顶层恰好五个名字，由守卫钉住（RFC-733 裁定，RFC-734 落地）
├── main.ts                     # 进程入口：解析参数、分派；bootstrap/ 之外只有这个文件可以 import bootstrap/
├── cli/                        # 命令行入站适配器：只取模块的公开合同与平台机制，不 import bootstrap
├── modules/<context>/
│   ├── domain/                 # 纯值对象、规则、状态机；无 IO
│   ├── application/            # 用例（commands / queries）、本域 ports（application/ports/*）
│   │   └── adapters/           # 本域实现他域 consumer-owned required SPI 的领域适配器
│   ├── engine/                 # 仅 task-execution 等有执行引擎的 context：引擎、执行器、机制库
│   ├── infrastructure/
│   │   ├── local/              # 单机 profile 适配器
│   │   ├── crewstation/        # 托管 profile 适配器
│   │   └── *.ts                # 与 profile 无关的持久化 / 跨域 adapter
│   ├── inbound/{http,mcp}/     # 可选：本域专属的绑定（只 decode → call → map）；路由与操作引用只在 http/ 声明，MCP 工具只在 mcp/（守卫：RFC-719 ③）
│   ├── public/{commands,queries,participants,events,types,operations}.ts
│   ├── composition/required-ports.ts   # consumer-owned required SPI（仅 bootstrap 与指定 provider adapter 可见）
│   └── composition.ts          # 唯一装配入口：create<Context>Module(deps) → { commands, queries, offered, jobs }
├── platform/                   # 领域中性机制：contracts、persistence、events、background、errors、
│                               # configuration、http、workspace/process 机制、打进二进制的文件、<vendor>/ 厂商协议客户端
└── bootstrap/                  # 唯一模块工厂图、provider 与部署 profile 选择、生命周期程序、各薄入口根
```

- **composition 的含义**：`composition.ts`、`composition/required-ports.ts` 与 `composition/` 下其余文件都是供 bootstrap 取用的装配面，
  只允许构造与注入（§3.2 第 8 条），由“composition 内实现 = 0”的门计数；实现按内容落在 engine / application / domain / infrastructure（proposal C1）。
  （2026-12-22 就地修订，review-2026-12-22 F66、R56：原文“其余文件一律视为待归位的实现，……新代码不得再放进去” → 本句。理由：S10 之后那里已没有实现，余下的是装配，原句与 §3.2 第 8 条冲突。）
  `public/*` 不得 re-export composition 内部实现；infrastructure 不得 import 本模块或他模块的 composition。
- **infrastructure 的含义**（2026-11-09 增补）：infrastructure 文件实现 application / engine 声明的端口——持久化仓储与查询
  projection、持久化写入协议（CAS、转移表、同事务事件，例如 §12 所说的任务生命周期写入序列）、部署 profile 适配器、外部 effect。
  “能不能做这件事”的准入判定与用例编排不在这一层：一个文件若导出的是“校验输入 → 判定状态 → 读写多张表 → 触发后续动作”的完整
  用例，它属于 application（其中的规则属于 domain），与它 import 了什么无关。`infrastructure/legacy/` 一类目录是迁移途中的
  停放处；最后一个（技能，21 个文件）已由 RFC-738 删除，`rfc738-skill-use-cases-application-boundary` 不让它回来。
- **legacy 目录的去向**：`services/` 按 owner 迁入模块后删除，只允许一跳无状态 facade；`routes/` 逐步成为各模块
  `inbound/` 或 `adapters/inbound` 的薄绑定；`util/` 中的通用原语归 `platform/`，`util/git` 归 source-control 的 infrastructure
  并恢复为叶子；`auth/` 归 identity-access；`server.ts`、`cli/start.ts`、`cli/postgresqlDaemonApplication.ts` 中的装配收进
  `bootstrap/` 的工厂图，入口文件只剩参数解析与 profile 选择；`db/schema.ts` 目标上按 context 拆分 schema contribution，
  迁移编号与 schema admission 仍由 `platform/persistence` 统一。（2026-12-22 补注：`services/`、`routes/`、`util/`、`auth/`、`ws/`、`mcp/` 与点名的两个 `cli/` 装配文件、`db/schema.ts` 都已删除；
  2026-12-23 RFC-733：`db/` 归 `platform/persistence/sqlite/`，活 schema 由装配传入，平台不向上 import；`config/` 归 `platform/configuration`；RFC-734：`server.ts` 与 `embed*` 也已迁走。
  顶层名单由 `rfc317-module-boundary` 钉住，旧目录不得回来只靠这一条，不再逐个目录写守卫。）
- **入口层**（2026-12-23，RFC-733 §1.1）：`main.ts` 解析参数并分派；`cli/` 的处理函数是命令行一侧的入站适配器，只取模块的公开合同与平台机制，不 import `bootstrap/`，也不自己开数据库
  （由 bootstrap 交一个做好的函数）。HTTP 应用由 `bootstrap/` 组装：`httpRoutes.ts` 写各模块路由的绑定与挂载次序，`httpApplication.ts` 写每个请求经过的步骤。
  按请求内容做的决定各归其主：请求日志与没有路由匹配时的页面 / 404 在 `platform/http/`，哪些请求记一条令牌调用、`/api/whoami` 在 identity-access，换数据库期间哪些请求照常应答、会话没开时的 503 在 system-operations。
  `bootstrap/` 可以把请求往下传，不看它的内容，也不造响应，由按类型判的守卫钉住（RFC-734）。
  2026-12-24（RFC-739）：`main.ts` 只剩选项与分派，`db` 的几种动作与旧归档的恢复各是 `cli/` 里的一个文件；部署方式怎么读、`migrate` 怎么走在 system-operations。
  打进二进制的文件在 `platform/embedded/`；构建时生成的那份会点名模块的文件（取路径，不取代码），是“platform 不点名模块”的具名例外。
- **整文件转出**（2026-12-23，RFC-733 §1.3）只许出现在合同与装配的位置：`public/`、`composition.ts`、`composition/**`、`application/{ports,adapters}` 里给外来合同起的本模块名字，以及两个具名例外
  （`platform/persistence/persistenceDb.ts`、冻结的 `platform/persistence/migration/legacy/schemaContract.ts`）。位置之外的 21 个已由 RFC-734 解散，由 `rfc734-file-shapes` 钉住；
  原先点名的第三个例外（`application/workgroup/turnIds.ts`）如今自己声明东西，不再是转出。位置之外零散转出的名字另计，只减不增（RFC-735 收到 118 个，RFC-736 之后 112 个）。
- **每个名字都有读者**（2026-12-23，RFC-735）：后台交出的名字有生产读者，第二个名字有人取，端口、服务与仓储声明的操作有生产调用；三个数都是 0，由 `rfc735-export-readers` 与 `rfc735-operation-callers` 判。
  只有测试需要的东西放 `tests/helpers/`；搬不走的接缝名字里写明 `ForTests`，在守卫里逐个列名。冻结的升级路径源码（`platform/persistence/migration/`、`modules/task-execution/infrastructure/migration/`）不计。
- **不建垃圾桶**：不建 `common/`、`misc/`、`helpers/`；共享物必须有 owner 与 consumer。
- 兼容岛 `modules/code-capability/` 已由 RFC-732 并入 development-automation（§8）。

## 3. 层次与禁止依赖矩阵

| 层                            | 可以依赖                                                                                                                                                        | 禁止依赖                                                                                                                                                                                              |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| module `domain`               | 本模块 `domain`；shared 中性值对象；其他模块 `public/` 里的类型（不取值）；平台 `{contracts,content,errors,events,persistence}/` 里载入时不带来外部动作的值与规则 | Hono、Drizzle / schema、DB client、FS / Git / Runtime / WS、路径与配置、部署平台、其他模块的值与内部文件、本模块的外层（含 application 与 public）                                                    |
| module `application`          | 本模块 `domain`、`application`、`engine`（它不反过来取 application 的模块里），类型另可取 `public`、`composition/required-ports`；平台里载入时不带来外部动作的值与规则（含 `platform/contracts`）；日志器；其他模块受控 public 精确入口 | Hono、route / server、具体 DB table、直接 FS / 进程 / 网络 effect、WS broadcaster、platform 实现（连同它再载入的文件碰文件、进程、网络或数据库客户端的）、infrastructure 与 composition（除 required-ports 的类型） |
| module `engine`               | 本模块 `domain`、`engine`、`application`（它不反过来取 engine 的模块里；端口声明在 `application/ports`） | route / server / Hono、具体 DB、WS、ambient config、其他模块 internal                                                                                                                                 |
| module `infrastructure`       | 本模块 `domain`、`application`、`infrastructure`，类型另可取 `public`、`composition/required-ports`；platform 机制与 vendor 库（含 `platform/<vendor>/` 的厂商协议客户端） | route、业务 command 调度、他模块 schema / internal、composition（除 required-ports 的类型）、engine、inbound |
| module `application/adapters` | 本模块 domain / internal ports + 一个指定的 consumer required SPI                                                                                               | 其他 SPI、外域 command / query、DB / schema                                                                                                                                                           |
| module `composition`（`composition.ts` 与 `composition/`） | 本模块 `domain`、`application`、`engine`、`infrastructure`、`inbound`、`public`、`composition`；他模块 public 与 required-ports | DB 查询、业务 if / switch、DTO 翻译、实现代码                                                                                                                                                         |
| module `inbound` | 本模块 `domain`、`application`、`public`、`inbound`；transport codec | DB / schema、本模块的 infrastructure、engine 与装配、他模块 internal、领域算法、手写授权 / OCC / saga |
| module `public` | 本模块 `domain`、`application`、`public`，都是转出；其他模块 `public/` 与平台里的类型 | 本模块的实现与装配（infrastructure、engine、inbound、composition）、别人的值 |
| platform                      | 中性 contract、vendor 库                                                                                                                                        | **任何 `modules/`**、任何资源 / 任务 / 协作策略                                                                                                                                                       |
| bootstrap                     | 所有 public 合同与模块 `composition.ts`、platform 实现                                                                                                          | 模块 infrastructure 深引用、业务 if / switch、DB 查询、状态迁移、编解码、领域错误、权限点                                                                                                             |

（2026-12-16 补注，review-2026-12-16 F53、R44：infrastructure 一行另允许一种具名形态——为保持一次延迟载入而静态绑定本模块用例与其依赖的入口模块（`*Entry.ts`），只有 import、
构造依赖与转交，不含语句与判定；今天 collaboration 有 11 个，是 S15 把用例迁进 application 时留下的，RFC-685 实现门测得两次延迟载入会把节点锁晚发九个微任务。数目进 dated review
的跟踪表。2026-12-23（RFC-733 §1.6）裁定保留这种形态：迁到 composition 不成立——infrastructure 不得 import composition，而延迟载入它们的正是 infrastructure；形状由 `rfc734-file-shapes` 核对，只看 `modules/*/infrastructure/`；`bootstrap/` 与 `platform/` 里同样后缀的四个是 Worker 或子进程的主文件。）

（2026-12-24 就地修订，RFC-739。bootstrap 一行原文“模块 infrastructure 深引用、业务 if / switch、DB 查询、状态迁移”，补上编解码、领域错误与权限点。`bootstrap/` 里除
`tests/architecture/wiringFiles.ts` 登记的十一个程序文件之外，全部按 composition 一行判；程序文件写的是守护进程怎么起、怎么换库、怎么停，可以有次序与失败处理的判断、循环与 `try`，但不把有判断的函数交给模块，
也不许有没登记的开关（`programRules.ts`、`rfc739-bootstrap-programs`）。这一行“禁止依赖”里的每一样各有一段两类文件都会被拒掉的样例，由 `rfc294-design-parity` 逐条核对。）

（2026-12-24 就地修订，RFC-737 T3。各模块层的“可以依赖”以“本模块”开头的那几个名字，与 `tests/architecture/rfc294Target.ts` 的 `MODULE_LAYERS` 是同一组，由 `rfc294-design-parity` 核对；本模块之内谁取谁一律按它判，
违例计入 `module-layer-violations`，上限 0。模块目录里只许有这七层，加 `composition.ts`。改了意思的四行：

- application：原文“本模块 domain / ports”。现在写明它可以取本模块的 engine，条件是那个模块的 engine 不反过来取它——development-automation 与 workspace-insight 的 engine 是不碰外部的计算，由用例调用；task-execution 正好相反。
  类型可以取本模块的 `public/` 与 `composition/required-ports`：两处都是合同，声明一次，里层用同一个类型时不另写一份；取值就绕远了，从声明它的文件取。
- engine：原文“本模块 domain、application ports、本模块机制库”。task-execution 的引擎除端口外也取 application 的规则与纯函数（提示词、输出校验），写成“application”；方向仍只有一个。
- infrastructure：原文“本模块 ports、platform 机制与 vendor 库”。适配器落库、对外调用时用领域规则与应用层的合同，这是朝里取；原文漏写。它不取 engine（引擎要的端口声明在 `application/ports`）与装配：反过来的 14 处已在本 RFC 清零。
- inbound：原文“模块 public command / query / operations、transport codec”，禁“模块 internal（含本模块的 infrastructure 与装配）”。`public/` 是给别的模块的合同（§3.2，proposal C7：没有模块外读者的符号不留在那里），本模块的绑定直接取本模块的应用层操作与领域类型。

另加 `public` 一行，把 §3.2 与 RFC-736 已经在判的写进表里。）

常驻规则：

1. `domain/**` 禁 `hono|drizzle|@/platform/persistence/sqlite|node:fs|node:child_process|@/ws|@/routes|@/server`、持久化面（表对象与表行类型的来源文件，RFC-661）与路径 / 配置 / 部署平台；
   从别的模块只取 `public/` 里的类型：要存、要带对方发布的值，就得说出它的类型，另写一份会变成两个出处；类型编译后不存在，不载入对方的文件；
2. `application/**` 禁上述具体 adapter、禁 `infrastructure/**` 与 `composition/**`（`required-ports` 的类型除外），并禁直接执行 FS / 进程 / 网络 effect；
   两层从平台取值时，那个文件连同它再载入的文件都不碰文件、进程、网络与数据库客户端；纯规则与带动作的代码因此分在不同的文件里，动作经端口进来。
   点名除外两样：日志器（只对 application），和旧版本升级的冻结来源 `platform/persistence/migration/`（只对 system-operations，照发布时的样子保存，不随重构拆分）。
   反过来有三个文件自己不碰却算作碰了，因为它们代表的正是这份安装：安装目录的路径、数据库句柄上的事务、提交之后的事件通知（`platform/configuration/installationPaths`、`platform/persistence/databaseTransaction`、`platform/events/committed/runtime`）；
   本条与上一条的数目是计数 `outward-layer-imports`，上限 0（2026-12-23，RFC-735 建立、RFC-736 清零；`rfc376-structural-guards`）；
3. inbound adapter 禁 SQLite 客户端（`@/platform/persistence/sqlite`，RFC-733 前为 `@/db`）、持久化面（RFC-661）与模块 internal；本模块的适配器与装配也不自己取，
   由装配交入；反过来，本模块的 `inbound/` 只有装配与它自己可以取（2026-12-23，RFC-735；2026-12-24 起由上面那张表判，RFC-737）；
4. 跨业务模块只 import provider 的 `public/{commands,queries,participants,events,types,operations}` 精确入口；
   consumer-owned required SPI 只能由 bootstrap 与指定 adapter import `composition/required-ports`；
5. bootstrap 之外不得有生产态的模块级可变单例 setter（`set*` / `register*Provider` / `bind*` 侧表 / reset hook）；
   路由与操作描述的注册不属于此类；platform 里允许的 reset 钩子只有登记的注册表与已入账例外上的测试接缝
   （`architecture/module-singleton-exceptions.json`，RFC-673；2026-12-09 对账 R29 补句，与 plan S18 的退出门对齐）；
6. 事务回调内不广播 WebSocket、不发布已提交事件、不发事实信号、不起进程、不访问网络、不写文件、不跑 git（门：RFC-653 的
   `tests/architecture/transactionEffects.ts`，全仓扫描在 `rfc629-shared-program-guards`，例外清单为空）。回调不得向外层累加未提交结果
   （RFC-653 §9 的 `outerAccumulations` 覆盖已识别的累加形态，重放行为另验，见 §4.3）；
7. `platform/**` 禁 import `modules/**`；`bootstrap/` 之外只有 `main.ts` 可以 import `bootstrap/`（2026-12-23，RFC-733；门 `rfc393-cli-bootstrap-separation`）；
8. `composition/**`（除 `composition.ts` 与 `required-ports.ts`）只允许构造与注入；
9. 入站 / 传输 → SQLite 客户端目录（`platform/persistence/sqlite/`，RFC-733 前为 `src/db/`）与持久化面：`no-routes-to-db`（起点为模块 `inbound/`）、`no-transport-to-db`（`platform/{http,mcp,websocket}` 与 `bootstrap/http{Application,Routes}.ts`）
   与报告的 `route-to-db` / `transport-to-db`（RFC-661）；`no-services-to-routes`、`no-util-to-upper`、`no-auth-to-services` 的源目录早已删除，三条规则随 RFC-735 删去；
   `no-circular` 保留，只能递减；
10. `infrastructure/**` 不承载用例入口：被 composition 绑定为入站操作或 public command 的编排函数位于 application；
    infrastructure 导出的是端口实现及其工厂，读侧的查询 projection 与持久化写入协议属于此列（2026-11-09 增补；新代码与搬迁
    适用 proposal C10，存量按 D14 归位，本条不设全仓门）；
11. `public/*` 不导出 SQL 片段 / 条件构造器、行形状的通用查询工厂与状态写原子；`public/operations.ts` 只含 OperationCatalog 的
    操作描述及其句柄合同（定义见 §3.2；2026-11-09 增补，proposal C11 / D15）；
12. 没有模块外生产消费方的符号不留在 `public/*`（proposal C7 / D15）。

`domain` 与 port 是兄弟边界：port 由需要外部能力的 application / engine 拥有，domain 保持纯净。

### 3.1 Bounded-context 允许方向

同步依赖必须服从以下 DAG（实线：左侧消费右侧 offered `public/*`；虚线：左侧的 provider adapter 实现右侧 consumer-owned
required SPI，不是反向同步依赖）：

```mermaid
flowchart LR
  TE["task-execution"] --> IA["identity-access"]
  TE --> RC["resource-catalog"]
  TE --> SC["source-control"]
  TE --> RM["runtime-management"]
  RO["run-observability"] --> RM
  TE --> RO
  RM --> RC
  TC["task-catalog"] --> IA
  COL["collaboration"] --> TE
  MEM["memory"] --> RC
  MEM --> SC
  MEM --> COL
  MEM --> TE
  INTENT["intent"] --> RC
  INTEG["integration"] --> TE
  INTEG --> RC
  INTEG -. "implements RepositoryProviderEndpointDiscoveryPort" .-> SC
  INTEG -. "implements GlobalRepositoryTransportProjectionPort" .-> SC
  TE -. "implements DoctorTaskLifecyclePort" .-> SO["system-operations"]
  TE -. "implements RestoreNormalizationParticipant" .-> SO
  TE -. "implements WorkspaceAnchorQueries" .-> SC
  TE -. "implements CachedRepositoryTaskUsagePort" .-> SC
  TE -. "implements TaskRepositorySourceSealingPort" .-> SC
  KE["knowledge-evolution"] --> MEM
  KE --> RC
  KE --> TE
  WI["workspace-insight"] --> SC
  WI --> TE
  WI --> RM
  DA["development-automation"] --> IA
  DA --> RC
  DA --> SC
  DA --> DE["digital-employee"]
  DA --> XC["execution-contract"]
  DE --> EC["event-center"]
  DE --> XC
  RC --> DE
  TE --> EC
  EC --> IA
  TE --> XC
  INTEG --> EC
  INTEG --> DA
  COL -. "implements HumanGatePreparationPort/HumanGateOpenParticipantInTx" .-> TE
  TE -. "implements RealtimeTaskFactsPort" .-> RM
  RC -. "implements RealtimeResourceAclPort" .-> RM
  TE -. "implements SubjectTaskReferencePort" .-> RC
  RC -. "implements ReviewUpstreamAgentPort" .-> COL
  TE -. "implements HumanGateTaskLockPort" .-> COL
  COL -. "implements TaskArchiveCollaborationSectionsPort" .-> TE
  COL -. "implements TaskRecoveryHumanGateFactsPort" .-> TE
  COL -. "implements TaskNodeRunClarifyNavPort" .-> TE
  MEM -. "implements TaskMemoryInjectionPort" .-> TE
  INTEG -. "implements CodeHostExecutionPort" .-> TE
  TE -. "implements AgentActionExecutionPort" .-> DA
  TE -. "implements ReactionExecutionPortV1" .-> DE
  TE -. "implements ReactionExecutionAdmissionParticipantV1" .-> DE
  INTEG -. "implements development-effect-spi" .-> DA
  TE -. "implements TaskCatalogSource" .-> TC
  DE -. "implements TaskCatalogSource" .-> TC
  TE -. "implements TaskAutomationWorkStartPort" .-> EC
  DE -. "implements EmployeeAutomationWorkStartPort" .-> EC
  IA -. "implements EventAutomationDelegatedContextFactory" .-> EC
  INTEG -. "implements event-source-routing-spi" .-> EC
  RC -. "implements contract-resource-projection-spi" .-> XC
  TE -. "implements contract-fixture-spi" .-> XC
  RC -. "implements CollaborationTaskRolePolicy" .-> COL
  COL -. "implements TaskMembershipOperationsPort" .-> TE
  RC -. "implements IntegrationTriggerSnapshotFactory" .-> INTEG
  TE -. "implements McpDiagnosticExecution" .-> RC
  TE -. "implements McpDiagnosticExecutionFactory" .-> RC
  TE -. "implements LocalMcpDiagnosticExecution" .-> RC
  TE -. "implements RuntimeManagementSmoke" .-> RM
  RM -. "implements NativeRunFamilyProviders" .-> TE
  RM -. "implements TaskRuntimeInventoryContent" .-> TE
  RC -. "implements NativeTaskAgentMaterialReferences" .-> TE
  SC -. "implements NativeTaskAgentWorkspaceContents/NativeGitControlObservation" .-> TE
  COL -. "implements GateWorkspaceRollbackExecutor" .-> TE
  COL -. "implements TaskClarifyContinuationPort" .-> TE
  COL -. "implements CollaborationRepairPorts" .-> TE
  COL -. "implements TaskClarifyRepairPort" .-> TE
  COL -. "implements TaskReviewRepairPort" .-> TE
  COL -. "implements TaskClarifyDirectiveRouteOperations" .-> TE
  COL -. "implements TaskReviewersPort" .-> TE
  COL -. "implements HumanGateOpenParticipantFactory" .-> TE
  COL -. "implements HumanGateOpenParticipantScope" .-> TE
  COL -. "implements HumanGateOpenParticipantInTx" .-> TE
  MEM -. "implements TaskMemorySnapshotPort" .-> TE
  SC -. "implements RepositoryPreparationLookup" .-> TE
  DA -. "implements CodeHostEventContinuationPort" .-> INTEG
  TE -. "implements WebhookTaskExecutionParticipant" .-> INTEG
  RC -. "implements RuntimeProfileUsageReader" .-> RM
  RC -. "implements WorkgroupRouteLaunchResources" .-> TE
  TE -. "implements FusionEngineTaskOperations" .-> KE
  DA -. "implements CapabilityTemplatePackageMutationOwner" .-> RC
```

虚线上的端口名是当时设计的称呼；代码中的实际类型名以实现它的后继 RFC 为准（例如 RFC-368 对 Reaction 两个端口的命名）。

同一对 context 若同时存在 offered 消费与 required-SPI 实现，两条边分别登记，不得折叠成一个万能接口。`platform` 不在业务
DAG 中。所有含 command / query 的 context 还对 `identity-access/public/types` 有一条 type-only authority 边：

| edge class                           | exact consumer contexts                                                                                                                                                                                                                                                                                                    | 约束                                                                                                     |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| IA `public/types` type-only          | `task-execution`、`task-catalog`、`collaboration`、`memory`、`intent`、`integration`、`knowledge-evolution`、`workspace-insight`、`development-automation`、`digital-employee`、`event-center`、`execution-contract`、`resource-catalog`、`source-control`、`runtime-management`、`run-observability`、`system-operations` | 只取 `AuthorizationSubjectRef` 与 opaque request/tx authority types；不得取得 role/permission policy     |
| value/offered consumption            | 上图全部实线 edge                                                                                                                                                                                                                                                                                                          | consumer 只能 import provider exact `public/*` symbol                                                    |
| required-SPI provider implementation | 上图全部虚线 edge                                                                                                                                                                                                                                                                                                          | provider adapter 只能 import consumer-owned required SPI 与本域 internal ports；bootstrap 只实例化和注入 |

方向要点：

- `identity-access`、`resource-catalog`、`source-control`、`runtime-management` 不反向依赖上层业务 context。
- task-execution 需要人工门、memory 注入或 code-host 执行时，只依赖**自己定义**的 required 端口；collaboration、memory、
  integration 各自实现。task-execution 不 import 这些模块。
- 必须跨 context 原子完成的用例归发起方 application 所有，经 tx-bound participant 在同一 `DatabaseSession` 事务内调用；
  不把业务顺序塞进 bootstrap。
- DAG 外出现双向同步需要时，默认改为 port / event；确属遗漏的共同聚合须新 RFC 证明。

**现状偏差（2026-10-31）**：RFC-399 已消除原有的两个 context 值级环
（{collaboration, memory, resource-catalog, task-execution} 与 {development-automation, integration}）及越 DAG 的值级依赖对。
RFC-400 进一步把 collaboration → task-execution 的 17 个内部文件对改为 TE 自有参与者，删除人工门装配桥，
并将 public 合同中的 legacy Actor / ActorSource 改为 Identity Access 的 AuthenticatedAuthoritySnapshot。
其余 type-only 越 DAG offered 边与跨 context 内部文件对仍作为 S5/S6 待清偿债；本表与生成器常量是唯一的目标边集。
2026-11-09：S5 / S6 已关闭，余下 43 个内部文件对与 55 对 type-only 越 DAG 边重新指定 owner——task-execution → runtime-management
的 18 对随运行时驱动一族（plan §4.7），指向 source-control 的 5 对随 W5，其余与全部越 DAG 边归 plan S9。
2026-12-13 补注：W5 仍须处理 `source-control/application/ports/workspaceMaintenance.ts` 对 task-execution 终态维护类型的依赖。（2026-12-18 由 RFC-724 了结，越 DAG 边归零。）
值依赖无环与类型合同归位分别核验。

**现状偏差（2026-12-24）**：上图的虚线边只与 `tests/architecture/rfc294Target.ts` 的常量对拍，不与代码对拍（[2026-12-24 评估](./review-2026-12-24-extensibility.md) 发现 4，proposal R62）。
基线上，代码里经 `application/adapters` 引用别的模块 `composition/required-ports` 的模块对有 26 个，其中 development-automation 对 digital-employee、对 task-execution 两对不在图里；
图里另有 6 对在代码中找不到这种引用——有的经 bootstrap 按结构绑定，有的可能已经失效，没有逐条核。图仍是手写的规范，不改成由代码生成；
下面的表规定 required-SPI 的实现就是图上的全部虚线边，所以这是违反既定合同的发现：收口之前对齐它，并补一条从代码到常量的单向核对（plan §8 的登记、§9.1 第 1 项）。图与常量须同批修改，本次刷新没有动它们。
当日另量了一个数：实线与虚线合起来才是运行时谁调用谁，按图算有 12 个模块互相可达。

评估一次改动的影响面时，实线与虚线都要看；只看实线会低估。

### 3.2 受控 public entrypoints

每个模块对外只有 `public/commands.ts`、`public/queries.ts`、`public/participants.ts`、`public/events.ts`、`public/types.ts`
与 `public/operations.ts`（OperationCatalog 的操作描述，只供入站绑定使用）。值级 facade 与 type-only surface 分开；
只允许导出 application facade、跨域 DTO / value、tx-bound participant、版本化领域事件与操作描述。禁止导出 Drizzle
table / row、repository 实现、内部 aggregate、Hono 类型、模块单例与 composition 内部实现；禁止 `export *`。
入口里是合同：在这里声明的只有类型与随合同的少数常量，函数与类由本模块的 `domain/` 与 `application/` 声明、从这里转出；不转交平台或别的模块的值：实现文件里的函数不从这里交出，取用方在自己的绑定接口里说出它要的函数，
由装配绑上实现（2026-12-23，RFC-736 D3；同计数。2026-12-24 就地修订，RFC-739：原文只写了“转交”，而入口里自己声明的接口、类型与常量
一直有三百多处，它们就是合同本身。）

2026-11-09 增补（proposal D15，证据见 [review-2026-11-09](./review-2026-11-09.md) F12）：

- 经 provider 的 public 读取对方数据的形式只有两种：owner 提供的、完成一个业务目的的查询（一个 projection 一个 DTO），或
  owner 在调用方事务内构造的 tx-bound participant。consumer 自有的 required 端口（§3.1 的虚线）不在此列，它本身就是按业务目的
  定义的窄合同。
- 下列三类构件不属于合同，它们让两个模块在表结构上耦合：
  - **SQL 片段 / 条件构造器**：返回 drizzle `SQL` / 列条件、供调用方拼进自己查询的函数；
  - **行形状的通用查询工厂**：收 db / tx 句柄、返回一组按表行形状取数的方法、由调用方自行组合的工厂；
  - **状态写原子**：让调用方逐步推进 owner 状态机的单行写函数。

  前两类的机器判据是类型污染检测器对持久化句柄与 drizzle 类型的命中。
- `public/operations.ts` 只含操作描述及其句柄合同：**操作描述**指 OperationCatalog 的 descriptor 及其工厂，**句柄合同**指
  入站绑定取用的操作接口类型（含 descriptor 工厂的入参接口）与输入输出 schema。类型检查对这个入口的豁免只为操作描述工厂而设（RFC-344）；仓储实现、
  生命周期函数、写原子与策略注册不得借它导出。
- public 面有三项质量不变量：类型污染清单（`rfc294-architecture-preflight` 的 `PUBLIC_SURFACE_DEBT`）为空、`public/operations`
  只含操作描述及其句柄合同、未消费符号为 0（§14）。清单里确属合同的形态，先改检测规则并经用户确认，不以例外清单长期保留。

### 3.3 边界接口最小化规则

模块边界以**已知 consumer 完成一个业务目的所需的最小信息**为准，而不是“这个模块目前有哪些函数”。没有生产 consumer 的
symbol / field 不公开；“无 commands / events”是合法且更好的 public surface。

| 出口类型 | 最小合同                                                                                         | 禁止                                                                           |
| -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| command  | context 与业务 input 分离；只收目标 id、实际决策、必要 expected revision / 幂等键                | DB client、body 里的 Actor、deps / callback、为未来预留的 optional 袋          |
| result   | 完成当前交互所需的 actor-filtered view 或 opaque receipt                                         | events、continuation、worker / lease id、DB row、stack / cause                 |
| query    | 一个 projection 一个 DTO；filter / page / sort 显式且下推                                        | `Record<string, unknown>`、全表后 JS 过滤、万能 view、以 JSON 字符串作为返回值 |
| port     | required SPI 由 consumer 拥有；offered participant 由不变量 owner 拥有；跨事务能力显式 `...InTx` | generic repository / UoW / service locator、让调用者自己拼授权或状态迁移       |
| event    | id / version / revision / 最小事实；正文用 ref 再经 actor-filtered query 读取                    | 完整 before / after row、private error、把事件当 DTO 总线                      |
| type     | branded id、版本化 tagged union、JSON-safe value                                                 | Drizzle / Hono / vendor 类型、`any`、字符串哨兵代替 tagged union               |

评审经验值（不是账本门）：跨 context port 超过 5 个方法、DTO 顶层超过 12 个字段、多个 consumer 只用到互不相交的方法子集时，
默认应拆分；确有同一状态机 / 协议理由的，在后继 design 中说明。

### 3.4 各模块最小 public surface

下表是目标**上限**与边界要点，不是要求一次实现的占位 API；只有真实 consumer 出现时才落 symbol。精确签名见各模块代码。

| 模块 | 对外提供（要点） | 跨域合同（要点） | 明确不跨界 |
| --- | --- | --- | --- |
| `identity-access` | 认证 / 会话 / token / profile 管理命令；当前身份与 Git commit identity 查询 | direct / delegated operation context 工厂、delegated authority resolver、事务内 current authority；实现 Event Center 的委托上下文 SPI | token / session 行、full Actor / 权限快照、presence 进 prompt、任意 SystemActor 构造 |
| `task-execution` | Launch / Resume / Retry / RetryNode / Cancel / SyncWorkflow；任务 / 执行视图与任务工作区读取 | 来源专属的 launch intent participant、任务决定 participant；required：工作区准备 / 人工门 / memory 注入 / code-host / 工作区读取端口 | scheduler 状态、frontier、ownership token、AbortController、node row、worktree 绝对路径 |
| `task-catalog` | 无 mutation；`ListTaskSources` / `ListTaskCatalogPage` 的 typed 查询 | required `TaskCatalogSource`，由 task-execution 与 digital-employee 各实现一个 | full Actor、JSON 字符串响应、Task / EmployeeCase 行、万能 StartAnything |
| `digital-employee` | 类型 / 工具 / 岗位 / 员工发布；Case launch / resume / terminate | 消费 execution-contract participant 与 Event Center participant；本域 required Reaction 执行与准入端口由 task-execution 实现 | 代码员工 schema、Git / code-host 凭据、Task / NodeRun 行、按类型分支 |
| `event-center` | 幂等 ObserveEvent；来源中性 automation rule 的 typed 命令 | 拆分的 subscription / delivery / observer-control participant；target 专属的 work-start 端口由 task-execution / digital-employee 各自实现 | Webhook endpoint / secret / trigger 行、EmployeeCase、跨 target 启动 union、Task / DE 重试状态 |
| `execution-contract` | Agent 契约托管端口的规整命令 | `ExecutionContractParticipant`（get / list / validate*）；required 资源投影与 Program fixture 端口 | EmployeeCase 路由、开发 schema 字面量、Agent / Workflow 写模型、Script runtime |
| `development-automation` | Mission 生命周期与四类配置的 typed 命令；admission preview 与各投影 | 按用例拆分的 non-optional required SPI（由当前 26 成员可选袋 `ReconcilerPorts` 拆出），provider adapter 各实现一小面 | Task / NodeRun 行、Git / code-host 凭据、绝对路径 / URL、raw prompt / log、provider SDK |
| `resource-catalog/core` | 无 universal CRUD；横向 `ResourceCatalogQuery` 只返 summary | 用途专属的资源快照 participant 与 `ResourceAccessQuery`；统一判据 `none/read/write/own` | ACL 表、owner / grant 行、generic repository、六类 detail union、执行逻辑 |
| `resource 子模块` | 各类资源自己的 Create / Update / Rename / Delete / UpdateAcl | 只有真实跨域需要时才出 participant（如 skill version） | 其他资源的不变量、`switch(resourceType)` CRUD |
| `resource-catalog/package` | 资源包 inspect / admit / apply 命令；预览与回执查询 | 作为 AtomicApply provider 消费各类资源的 typed mutation participant | resource 行、generic repository、apply journal / claim |
| `collaboration` | 提交 clarify 答案 / review 决定 / question 答案 | 实现 task-execution 的人工门准备 / 开门端口；消费 task 的决定 participant | 文档行、continuation intent、worker id |
| `knowledge-evolution` | 发起 / 批准 / 拒绝 / 重试融合、恢复 skill 版本；融合与 provenance 查询 | 消费 task launch 与 skill / memory 的 tx participant | memory / skill 行、task internal、raw artifact / journal |
| `memory` | Create / PatchContent / Move / Promote / Archive / Delete / distill 重试与取消 | 实现 task-execution 的 memory 注入端口；提供 KE 专用的成员关系 participant | prompt consumer 列表、author / ACL 行、fusion 引擎 |
| `intent` | 会话 / turn / working set / ApplyDraft / Archive | 资源提交只经 AtomicApply 端口 | changeset journal / artifact、resource repository、runner 句柄 |
| `integration` | webhook endpoint / trigger / schedule / provider connection 的 typed 命令与查询 | 消费 task launch intent；实现 code-host 执行端口、Event Center source / observer 适配与 source-control 的两个 transport 端口 | 来源中性 EventResponseRule、webhook secret / raw token、Task deps、Hono handler |
| `source-control` | repo / group 与 transport credential 命令；仓库摘要 / 树 / 文件查询 | source seal、launch snapshot、仓库准备、publication、工作区物化与内容 participant；工作区 GC 策略 | raw URL、带凭据 URL、绝对路径、raw token / provider client、可变 worktree 对象、ownership token |
| `run-observability` | 价格版本命令；调用、用量与成本的按需聚合查询 | 只读任务事实与运行时目录（经 owner 的 public 查询） | 执行控制、运行时凭据、以最新价格改写历史成本 |
| `runtime-management` | runtime profile / admin 命令；inventory / status / probe / diagnostic 视图 | 事务内的 runtime 选择 participant | provider secret、进程句柄、vendor SDK 对象 |
| `workspace-insight` | 幂等的叙述生成与取消；结构 diff / symbols 查询 | 消费 task / source-control / runtime 的不可变快照 participant | repo 路径、DB client、live worktree 写、无界文件正文、进程 / 模型句柄 |
| `system-operations` | 备份 / 暂存恢复 / 激活恢复的编排命令；恢复状态与诊断查询 | 执行权端口（standby / active / frozen，语义状态，不含厂商字面量） | 公共 liveness、跨业务统计、任何业务事实表、task limit / GC 策略 |
| `platform/contracts` | 无业务 command | 事务 / 时钟 / id / 事件 / 审计 / 配置 / 作业 / AtomicApply 中性机制 | Actor / 资源 / 任务策略、业务 DTO、任何模块实现 |

### 3.5 接口事实源

旧版本节用约 1,560 行 TypeScript 写出跨模块 exact V1 接口；其中绝大多数类型名从未在代码中出现（review R1），已归档。
现在的规则：

- 跨域接口的事实源是 provider（offered）或 consumer（required）模块的 `public/*.ts` 与 `composition/required-ports.ts`；
  模块内端口的事实源是 `application/ports/*.ts`。
- 新增或修改跨域接口的后继 RFC，在自己的 design 中写清字段的 consumer 与用途、事务归属、幂等与错误语义，并以代码落地；
  总纲不再复制。
- 需要追溯旧草图时，以 `archive-20261016-design.md` 为历史参考，不作为合同。

## 4. 公共应用合同

### 4.1 Operation context 与 authority

- direct / delegated 业务命令都有可信 request authority，由 identity-access 的工厂基于认证结果构造
  （`modules/identity-access/application/operationContext.ts`）；adapter 不从 request body 接受 actor / now / correlation。
- schedule、webhook、call 新启动重读 owner 的当前有效权限；Event Center 自动化启动使用绑定 rule owner、origin 与目标端口的
  event-only 委托上下文；人工 resume / retry / cancel 使用当前请求者；已运行任务的内部续跑使用 ownership epoch +
  窄 capability；outbox consumer 与 apply converger 使用各自 family 的窄 capability。这些语义是现有行为基线，改变它们属于
  独立能力 RFC。
- `operationId` 标识一次 application 调用，`correlationId / causationId` 贯穿 request → task → node → event。约定（RFC-663）：一条由命令引起的已提交事件 `correlationRef` = 上下文的
  correlationId、`causationRef` = 命令的 operationId，`operationRef` 是生产方的分组 / 幂等键；命令自己的记录行（如 `memory_scope_move_events`）以 operationId 为 id、以上下文的
  causationId 为 causation。collaboration 的 `human-gate-node-run:<id>` 与工作组任务房的 `correlationRef = eventGroupId` 是这条约定之前的业务关联键，留作后继收敛。

### 4.2 Command / Query / Operation

- 每个 operation 只有一个 `execute`；HTTP 与 MCP 表达同一用例时调用同一 handler（RFC-344 OperationCatalog 已落）。
  目录里有两种声明（2026-12-23，RFC-733 §1.2）：**描述符**带版本化的输入输出编解码、封闭的公开错误表、幂等键与不经 HTTP 的调用入口；**`route`** 是一条普通 HTTP 路由在目录里的样子，
  是常驻形态，不是待迁移的债。只有一个 HTTP 路由的操作什么都不必声明；还要给 MCP 工具用、或由带授权上下文的 CLI 命令执行的，owner 写描述符。已经由 MCP 工具绑在 `route` 上的 75 个操作是冻结名单，只能少、不能换。
  描述符的 id 会出现在 422 的报文与 CLI 的报错里，不随意改名；`route` 的 id 不出进程。
- RouteMeta 做 transport 粗粒度 admission；OCC、状态机、事务与 audit / event 在 command 内完成。访问控制按 CLAUDE.md
  2026-08-26 硬规则处理（路由层单门、复用既有 ACL kernel，不在命令内叠加二次重验；2026-11-09 修订，review R12）。
- query 返回 actor-filtered projection，分页、过滤与排序下推到查询端口。

**复杂用例按决策划分**。以 `collaboration/application/review/reviewDecision.ts` 的评审决定为例，application 读快照、协调幂等重放与提交，
domain 根据输入和事实推导允许的迁移、重跑与选择策略。事务内读取或按版本复核影响决定的事实，由各 owner 的参与者完成写入与事件记录。
版本冲突时按原用例拒绝或重新计算，不能提交旧计划。只有提交结果能驱动后续动作。纯规则可单独用输入输出对拍，事务仍保持原子。

**边界按业务目的划分**。例如 W5 中 task-execution 决定任务能否回收，拥有认领和最终戳。source-control 根据不透明工作区引用执行物理清理，
返回可重复核对的回执。consumer 只表达所需能力，不能要求对方理解本域的整套终态协议。物理路径和 Git 参数在执行方解析。
不通过复制同形 DTO、改成 type-only 或把业务枚举移进 platform 来消除依赖。共享值须满足 §1.2。

### 4.3 事务

#### 4.3.1 一次命令可以有多次事务尝试

统一入口为 [DatabaseSession](../../packages/backend/src/platform/persistence/databaseTransaction.ts)。下表描述最外层调用在
`9fb52188b` 的行为。重试策略由 provider 运行器负责。业务代码遵守共同的可重放规则，不判断数据库种类。

| 入口 | SQLite | PostgreSQL |
| --- | --- | --- |
| `transaction` | 写者租约与 `BEGIN IMMEDIATE`，特定写者争用可整笔重试 | 普通事务，会话层无自动重放循环 |
| `serializable` | 复用上述实现 | 可串行化事务，序列化失败或死锁（`40001` / `40P01`）可整笔重试 |
| `snapshotRead` | 同一实现，调用方保持只读 | 只读、可重复读，会话层无自动重放循环 |

1. **命令级**。请求身份、operationId、业务幂等键和具有业务含义的命令时间跨尝试稳定。不能因事务重试创建第二个业务请求。
2. **尝试级**。每次重建临时集合、计数、待发布引用和回调队列，使用本次事务提供的句柄，重读版本并重新判断当前状态。
   与过期、租约有关的当前时间按协议重新采样。内部生成的行 id 只有随成功尝试提交后才能对外引用。
3. **原子边界**。DB 操作必须 await。跨 aggregate 用例只通过同一真实事务内构造的用途专属参与者读写，禁止导入对方表或串联独立提交。
   同一异步上下文、同一客户端身份下重入 `DatabaseSession` 复用外层帧，既不独立提交也不升级隔离级别。所需隔离级别由最外层选择。
   句柄和参与者不得逃逸，内层返回值在外层提交前均为暂定结果。
4. **提交边界**。回滚或被重放的尝试不贡献计数、列表、通知或回执。只消费最终成功尝试的返回值。重试耗尽须返回失败。
   提交结果不明时先按幂等键核对持久结果，禁止假定回滚并盲目重做。

例如，[终态人工门清扫的回放用例](../../packages/backend/tests/transaction-replay-accumulation.test.ts) 模拟一至三次尝试，
每次都经过事件追加。最终结果始终只有四个取消运行，提交后只发布最后一次尝试的事件。

#### 4.3.2 按丢失后果选择提交后机制

| 需要保证的行为 | 持久依据和触发方式 | 失败时由谁收尾 |
| --- | --- | --- |
| 本地提示允许丢失，例如缓存失效、唤醒扫描 | `queueAfterCommit` 或临时投影。后续读取或定期扫描能自行恢复 | 实例 owner 负责重读或重建。提示失败不改变已提交结果 |
| 业务投递不能静默丢失，例如推进意图的通知 | 业务事务内写事件和持久投递依据。按事件与消费者身份去重，按 §1.5 的持久等级消费 | dispatcher 按下述条件认领。消费者按约定确认接受或已记录持久效果，重复投递不能重复改变业务结果 |
| 外部世界变更，例如 Git、工作区、安装与进程操作 | 先持久记录目标、动作键、预期代次与意图，再在事务外执行，记录结果和结算 | 动作 owner 依据 journal、外部事实与有效所有权恢复。资源应用复用 §7，任务执行复用 §5.3 |

`queueAfterCommit` 在匹配的外层事务成功提交后同步运行，SQLite 还须先释放写者租约。没有匹配事务帧时立即运行。
该机制没有持久投递保证，回调异常只记日志。需要可靠性的工作可以借它加速唤醒，但重启后必须能仅凭持久事实发现未完成工作。
同一链路可先投递再执行外部动作。接受投递、持久记录意图、完成外部动作是三个不同的事实。

按 [投递存储协议](../../packages/backend/src/platform/events/committed/deliveryPersistence.ts)，只有当前代次可派发、已到期的
`pending` 或已过租的 `claimed` 才可进入自动认领。失败耗尽进入 `dead-letter`，保留错误与次数，重启不自动解锁。
同一生产方、事件族、代次、聚合与消费者的后续投递须等前序接受。显式重试以观察到的租约代次和更新时间做 CAS，
只有一个请求可把该条投递重新置为 `pending`，原业务去重依据仍然有效。

#### 4.3.3 外部动作的恢复分支

| 中断点 | 重新取得执行权后的处理 |
| --- | --- |
| 意图未提交 | 不发起动作，不产生成功回执 |
| 意图已提交，确认未执行 | 按稳定动作键核查目标、版本和实际结果，前置条件仍有效才发起 |
| 动作已生效，结果尚未写回 | 核对匹配事实后补记结果并结算 |
| 无法确认是否已生效 | 只允许在协议保证幂等且前置条件仍成立时按原动作键重试，否则保留待核查状态并报告，交由既定恢复流程处理 |
| 结果已写回，后续通知或结算中断 | 从持久结果继续未完成阶段，不能重复执行已确认的物理动作 |
| 执行权转移 | 旧代不得提交新结果，新 owner 核对在途动作。补偿也遵循相同的记录和去重规则 |

各领域定义可核查事实、重试上限、补偿条件和人工处理出口。不能承诺对任意外部系统恰好执行一次。

### 4.4 错误

- domain / application 错误不携带 HTTP status；错误只有 `DomainError` 一族（`platform/errors/domainErrors.ts`），各 owner 的错误类型继承它、
  外来错误由 owner 在相接处转译（RFC-721：identity-access 的账号错误入族，task-execution 转译共享状态机的非法迁移）。public 映射只有
  “类别 → 状态”一张表（`platform/http/errorStatus.ts`），REST 与 MCP 两个入站适配器经 `platform/http/errorResponse.ts` 按它换算；
  操作描述符声明的公开码（`platform/errors/publicError.ts` 的 `PublicErrorCode`）由 `platform/operations/invoke.ts` 按类别核对。
  （2026-12-18 就地改写，plan §0 第 12 条：原文“唯一的 public 映射是 `platform/errors/publicError.ts` 的 `toPublicError` /
  `PublicErrorDTO`，由 HTTP / MCP / WS 映射转换 transport status” → 新文如上；理由：`toPublicError` 没有生产调用方，WS 不按类别换算状态；
  RFC：[RFC-721](../RFC-721-single-error-family/design.md) §0 第 8 条。）
- 错误带传输无关的类别（`platform/errors/errorCategory.ts`，RFC-662）；“类别 → HTTP 状态”只有 `platform/http/errorStatus.ts` 一张表，
  入站适配器与跨进程格式经它换算（2026-12-09 对账 R29 补句）。
- 现有错误码保持兼容；迁移不是重命名错误码的授权。两套实现对同一输入给出不同错误码属于缺陷（review F7）。

## 5. Task Execution 模块

### 5.1 2026-10-16 时的结构（迁移之前，供对照；今天的见 §5.2）

```text
TaskDriveCoordinator（application/drive；目前在 5 处构造）
 → 任务引擎编排（composition/taskEngineApplication.ts，一个 731 行函数）
   → runScope ⇄ deriveFrontier（composition + services/dispatchFrontier、services/freshness）
     → NodeExecutionGateway（engine/node：分支判定 + 注册表）
        ├ wrapper → Loop / Git / Fanout 策略（engine/wrapper，唯一真实拥有策略的层）
        │            → scopeDriver ↺ runScope；fanout 分片直接调 runAssembly
        └ leaf → 一行委托壳 → legacyArgs → composition/nodeMechanics.ts 的 run*Node → runAssembly / 人工门 / 子任务
 机制散落：services/schedulerAssembly.ts（runAssembly）、infrastructure/isolatedAgentRun.ts 与 platform/workspace/local/isolation.ts
（隔离 / 合并）、services/{taskWriteLocks,processNodeConcurrency,taskFanoutPools}.ts（许可）、services/nodeRunMint.ts（铸造）
 执行上下文：services/execution/taskMechanicsState.ts 的 22 字段 TaskMechanicsState
```

workgroup 轮次引擎的主体在 `modules/resource-catalog/composition/workgroupTurns.ts`，动态工作流在
`services/dynamicWorkflowRunner.ts`。

### 5.2 目标结构

| 层           | 职责                                                                                                                                           | 目标位置                                   | 不得拥有                                              |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------- |
| 任务控制面   | 协调器（唯一构造点在 bootstrap）、三类任务引擎（DAG、workgroup 轮次、动态工作流）：任务级推进、暂停 / 恢复 / 取消、终态                        | `application/drive/`、`engine/task/`       | 节点执行细节、WS 发布                                 |
| scope 解释器 | DAG scope、frontier、loop / git / fanout 策略；wrapper 回到 scope 的递归是正式语义                                                             | `engine/scope/`、`engine/wrapper/`         | 进程与工作区机制                                      |
| 节点执行器   | 每种 kind 的执行主体：agent、script、call-workflow / call-workgroup、code-host、review / clarify 的 task 侧请求与 park 结果、workgroup host    | `engine/node/<kind>/`                      | 人工门策略（归 collaboration）、资源授权、fanout 拓扑 |
| 执行机制库   | assembly 顺序（许可获取 → 隔离创建 / 持久 → run-row 解析 → spawn → merge → settle → 清理）、隔离与合并、许可与限流、NodeRun 铸造、进程监管接口 | `engine/kernel/`（机制库，供上面三层调用） | task 状态、WS payload、资源授权、人工门、领域判断     |

规则：

- 每层拥有自己的决策；不允许“engine 里一行委托、composition 里写主体”的形状，也不允许 `legacyArgs` 一类的整体参数桥。
- 执行上下文显式化：`TaskMechanicsState` 拆成按层注入的窄端口（许可、ledger、工作区、进程、事件）；信号量与回调不通过
  一个可变大对象在签名间传递。
- 引擎与执行器只依赖本模块 domain / ports 与机制库；engine 不 import `@/services`（现状已满足，迁移中保持）。
- `NODE_KIND_BEHAVIORS` 仍是 kind 行为单表；执行器注册表从它派生或以穷尽检查锁住。call-workflow 不进入 wrapper；
  workgroup 的轮次 / assignment 状态机独立于 NodeRun 状态机，只在执行单个 host member 时复用节点执行器与机制库。
- workgroup 引擎迁出 resource-catalog，动态工作流引擎迁出 `services/`，二者都归 task-execution。
- 历史 `code-round` 只保留版本化读取与 fail-closed 结算，绝不重建执行器。

### 5.3 Ownership 与生命周期（已落，保持）

RFC-328 已落持久 owner / intent / effect / fence / maintenance / lineage 与 exact-token registry；RFC-341 已落已提交事件与逐
consumer delivery。目标不变：execution-plane 写入在同一事务内验 epoch；FS / Git / 进程 effect 走 record-before-act 与工作区
fence；无法证明旧句柄已停时进入 recovery-required；`abortAll(reason)` 的 reason 非可选并保留 daemon 关停 → interrupted 语义；
人工 cancel / resume / retry 只写 desired-control 或 continuation intent，由 worker 重新 claim。后续 RFC 不得再造第二个
ownership port、registry 或 outbox。

托管部署下，执行权（system-operations 的执行权端口）决定哪一个实例可以执行；任务 ownership 仍以持久 epoch 为准，二者叠加，
不互相替代。

### 5.4 Assembly 边界

assembly 只拥有装配顺序与双模式窗口（每次尝试 / 跨尝试）、默认 merge disposition 与 L1 覆写、clarify park 作为正式结果；
不拥有任务状态、WS payload、资源授权、人工门或 fanout 拓扑。ownership token 从任务引擎一直线程化到 assembly、run ledger、
工作区 fence、spawn 回执与终态提交，assembly 不从全局 Map 猜当前 owner。RFC-287 的 G4～G7 行为（配额设置、公开 `file://`
收缩、仓库准备重试窗口、`__repo_prep__` 可见性）不进入 assembly。

### 5.5 迁移顺序（plan S6）

1. 把 `services/schedulerAssembly.ts`（仅一个类型 import）与隔离、合并、许可一起迁为 `engine/kernel` 机制库，改指现有五个
   调用方，删除回指 task-execution 自身的三个 facade；
2. 以 script 节点试点，把 kind 主体从 `nodeMechanics.ts` 迁入 `engine/node/script/`，显式列出它需要的端口；
3. 依次迁 code-host、input / output、call-workflow / call-workgroup、agent、workgroup host；
4. 迁 `wrapperMechanics.ts` 中的 fanout 分片与聚合装配线、`taskEngineApplication.ts` 的引擎编排；
5. 退出：`nodeMechanics.ts` 删除、`legacyArgs` 消失、`TaskMechanicsState` 只出现在装配、协调器只在 bootstrap 构造。

`services/task.ts` 的旧启动路径只剩一个生产调用方（fusion），在其改走根启动内核后退役；它不在热路径上，排在上述步骤之后。

### 5.6 2026-11-09 时的状况与余项（当时的迁移清单，不是今天的）

> 以下为当时的迁移清单。路由用例、公开操作、装配分别按 plan S15、S9、S12 的后续记录核对。RFC-530 已将执行模块改为按会话构造。

S6 关闭后，§5.2 的四层在 `engine/` 内成立，`composition/` 只装配并有收口锁（[review-2026-11-09](./review-2026-11-09.md) §4）。
与本节目标仍有距离的地方：

- `infrastructure/` 的三个“路由操作”文件（`taskRouteOperations.ts`、`taskRouteRepairOperations.ts`、`taskRouteLaunchOperations.ts`，
  合计约 5.9k 行）把准入规则与查询写在一起。它们是用例，按 §3 常驻规则 10 属于 application：`taskRouteLaunchOperations.ts` 随
  W4-E1（2026-11-12 [RFC-486](../RFC-486-task-route-launch-application/proposal.md) Done，`b69dfabe8`：启动用例拆入 `application/launch/`，
  准入事务留在 infrastructure 适配器），其余按 proposal D14 随功能 RFC 触及时归位，不设单独的退出门。`taskLifecycle.ts` 是 §12 所定的生命周期写入序列，留在
  infrastructure（RFC-734 删除这份旧实现，写入序列在 `taskRuntimeLifecyclePersistence.ts` 与 `nodeRunLifecyclePersistence.ts`）；它构造带 HTTP 状态的错误这一点归 W9-C。
- `application/taskAgentRun.ts` 的 `runNode` 是单个约 2.2k 行的函数，是 agent 运行的主体。按 §5.2 的口径，其中的装配顺序应归
  机制库、kind 专属判定应归执行器；后继触及时拆分，不单设波次。
- `TaskMechanicsState` 只出现在 `composition/`（S6 退出门成立），但仍是 22 个字段的对象，运行选项袋 61 个成员。§5.2 “拆成按层
  注入的窄端口”按 RFC-420 的裁决不整体实施，随剩余机制迁移逐字段删除。
- `public/operations.ts` 是遗留的生命周期兼容出口，导出状态写原子；按 §3 常驻规则 11 随 plan S9 与 W4-E1 退役。
- `composition.ts` 在 import 期构造 `taskExecutionModule`，被 infrastructure 与 `services/task.ts` 当作全局取用；按 §10.2 改为由
  工厂图构造（plan S12）。

2026-12-24 补注（[评估](./review-2026-12-24-extensibility.md) 发现 7、8）：`runNode` 仍是一个约 2.1k 行的函数，上面“后继触及时拆分，不单设波次”的裁定不变。功能要改它时只拆碰到的那一段：
先抽进程启动之前的提示词与注入，再抽信封解析与端口校验；租约、事件流与终态判定共用可变状态、次序本身就是合同，最后动（plan §9.2）。
任务引擎的注册表按引擎种类穷尽，但在用的选择规则有两份——运行时一份、创建任务时一份——缺省还不同；合成一个穷尽的函数，列在 plan §9.1。冻结的旧库转换代码里另有一份同样的推导，不并入。

## 6. NodeRun 身份与 provenance

### 6.1 第一刀：每任务单调序号（W7-A）

- `node_runs` 增加每任务单调的 `seq`，在唯一铸造程序的同一事务中分配，`UNIQUE(taskId, seq)`；
- `isFresherNodeRun`、supersession（domain 与 SQL 两份）、各处 `orderBy(nodeRuns.id)` 与手写 id 比较改为比较 `seq`；
  存量行无 `seq` 时以 id 作兼容回退，并有回填后删除回退的明确时点；
- 不得再新增按 id 判断先后的代码（proposal C5）。

理由：铸造使用普通 `ulid()`，同毫秒内约一半逆序（代码中已有一处因此改用 `retryIndex`），托管部署下铸造进程会跨主机迁移，
id 顺序还依赖主机时钟。显式序号与时钟和随机数都无关。

### 6.2 完整目标模型

在 `seq` 之上，NodeRun 最终显式建模：`RunRole`（node-attempt / container / synthetic，以及 synthetic 的 owner 轴）、
`scopePath` / `containerRunId`、逻辑执行代 `generationSeq`（与重试 `attemptIndex` 分离）、`shardKey`、历史 parent 与当前
selected run 的分离、consumer→producer 的逐边 provenance（消费了哪一个 producer run 的哪一个输出端口）。freshness、resume、
retry、fanout replay 与 aggregator 都消费同一 selected-run / provenance 合同，不再各自拼 SQL + JSON + id 回退。
`__repo_prep__` 是 task 级 synthetic，不得伪造 host；多仓用 `node_run_repos` 一类子表表达。

### 6.3 迁移方式

expand → 写入切换（铸造程序同事务写新列）→ 幂等回填与追平 → shadow 读取对拍（mismatch 必须为 0）→ 读者切换 →
删除回退判据。不能证明的历史行标为 legacy-derived，经版本化 codec 读取，不伪造 scope。迁移编号与并发 RFC 的在制迁移串行。

### 6.4 Fanout 内链（W8，可选）

只有 W7 完成后、另立新号 RFC 并获批，才可解除 `fanout-inner-chain-unsupported`：通过 generation 的 selected-run map 找同
shard 上游、在下游行持久记录实际消费的上游 run、复用同时比较 shard identity 与 consumed fingerprint、validator 只表达真实
可达的不变量。

## 7. Resource Catalog 与 AtomicApply

### 7.1 Resource Catalog

`resource-catalog` 共享的是 ACL / ref / revision / catalog 小内核，不是 `switch(resourceType)` 万能 CRUD。agent / skill / MCP /
plugin / workflow / workgroup 六个聚合各自保留命令与不变量；其他种类的 ACL 资源（capability template、开发配置、数字员工
资源、定时任务等）复用 ACL 与 grant 机制但由各自业务 owner 写。resource-catalog 不拥有执行：workgroup 轮次引擎迁回
task-execution（§5.2）。跨模块授权经 public 授权查询，不暴露 ACL 表。

### 7.2 AtomicApply

- `platform/atomic-apply` 唯一拥有状态机：幂等重放 → claim（持久，写 prepared）→ 预置（artifact journal）→ CAS
  prepared→applying → 领域提交 → CAS committed → 前滚或补偿 → 终态或可重试；
- 场景（ResourcePackage、Intent、fusion approve、skill restore）只提供 provider：前置条件、幂等键、journal 适配、基线重验、
  versioned artifact codec；
- **只保留一套资源写入栈**：资源包、Intent 与普通 CRUD 对同一资源使用同一组 typed mutation participant，同一非法输入同一
  错误码；
- 收敛保护使用持久 claim / lease（epoch CAS），不依赖进程内活跃集合与年龄判定；三处收敛循环合为一个注册在生命周期程序里的
  作业；
- 回滚只把**新 admission** 切回旧路径；已归属新引擎的行由新引擎收敛；journal 永久向前兼容。

RFC-310 的 development effect journal 是领域恢复，不计作 AtomicApply 场景。

## 8. 其他 context 要点

- **collaboration**：拥有三类人工门的开门 / 决定 / 续跑（RFC-333 / 341 已落）。task-execution 的 review / clarify 执行器只做
  task 侧请求与 park 结果。collaboration 不 import task-execution 的 infrastructure / application；需要的 node / task 迁移经
  task 拥有的 tx-bound 决定 participant。`services/humanGateComposition.ts` 一类为避环而绕道的组合收进 collaboration 自己的
  装配入口。
- **knowledge-evolution**：融合聚合、决定与 provenance；skill version 与 memory 成员关系在同一 typed 事务维护（RFC-353 已落）；
  目标上以 AtomicApply provider 接入。
- **memory**：内容 / move / query 分离、双 scope 同事务授权（RFC-342 / 352 已落）；只经 task 的注入端口进入 prompt。
- **intent**：会话 / draft / working set（RFC-355 已落）；资源提交只经 AtomicApply。
- **integration**：webhook / schedule / code-host / adapter connection；WebhookTrigger 与 Event Center 的 EventResponseRule 只共享
  授权词汇，不合并 aggregate。`services/developmentDeliveryDeps.ts` 一类跨域翻译迁为 integration 的 provider adapter。
- **source-control**：repo / cache / group / worktree / submodule / publication / credential 与工作区 GC 策略；`util/git` 迁为本域
  infrastructure 叶子；对外只给 opaque `WorkspaceRef` 一类引用，不暴露绝对路径。（2026-12-22 补注，review-2026-12-22 F61、R51，同样适用于 §3.4 该行的“绝对路径”：以品牌类型达成——引用只由
  source-control 与守卫点名的文件铸造，运行时的值不变，消费方仍可把它当字符串读；仍为裸字符串的成员与余项见 plan §4.3。）
- **runtime-management**：profile / probe / diagnostic 与 runtime 选择（RFC-360 已落）。
- **run-observability**：按 RFC-371 v2 形态保持：一次调用一行、按需聚合；它消费的任务事实端口作为 required 端口登记。
- **workspace-insight**：从 `services/structuralDiff/`、`services/codeIntel/`、`services/changeNarrative.ts` 抽成模块，并接管
  `code-capability` 的 `codeWorkspaceRead` 端口。（2026-11-05 [RFC-453](../RFC-453-workspace-insight-module/proposal.md) 完成模块抽取，
  code-capability 的 code-review 产物存储一并迁入；`codeWorkspaceRead` 已不存在，任务代码工作区查询由 task-execution 的
  `TaskCodeWorkspaceQueries`（`public/types`）提供，本模块经它读。）
- **system-operations**：备份 / 恢复编排与执行权端口；物理恢复 generation 协议（W9-E）按 provider 能力分别实现。换数据库格式的程序也在这里：两种部署共用一份步骤，
  各自给来源、目标与取证的端口（RFC-739）。
- **digital-employee / event-center / execution-contract / development-automation**：保持 RFC-310 的四域分工；development-automation
  的真实 SPI 由可选袋拆为按用例、非可选的 required 端口；无实现无调用的声明删除。
- **task-catalog**：public 查询改为 typed query / page，不接 full Actor、不返回 JSON 字符串（W4-E10）。
- **code-capability**（兼容岛，RFC-732 并入 development-automation 后删除）：历史查询在 development-automation 的 `code-history` 子目录，
  capability template 在 `capability-templates` 子目录；不恢复 code-round。两个持久化 owner 名（`code-capability`、`code-capability/history`）
  是写进 schema 契约的标签，不随目录改名。

## 9. 部署 profile

### 9.1 概念

- **profile**：`standalone`（单机）与 `crewstation`（托管）。profile 决定每个端口选用哪个适配器，不决定业务路径。
- **进程角色**：单机下一个 daemon（可带 Worker 线程）；托管下有服务槽（蓝绿两槽）、迁移作业、任务镜像内的 `workspace`
  助手。每个角色是一个薄入口根，共用同一张模块工厂图（§10）。

### 9.2 端口与适配器落位

- 端口按语义定义在拥有方 context 的 `application/ports/`，不按进程或平台定义；端口类型中不出现厂商字面量
  （例如执行权端口只暴露 standby / active / frozen 与 fence，不暴露 `'standalone' | 'crewstation'`）。
- 适配器放 `modules/<context>/infrastructure/<profile>/`；厂商协议客户端（HTTP / SSE / 对象存储等）放 `platform/<vendor>/`。
- 文件路径、PID、厂商 DTO 只出现在适配器内。
- 部署能力差异（某 profile 暂不支持某能力）由 profile 提供的能力描述表达，入口统一返回同一错误；不在业务层判断 profile。

### 9.3 选择点

- 选择只在 bootstrap 发生一次：每个模块从 profile 得到一份类型化的适配器集合，装配图据此构造；
- 取代当前“`cli/deployment.ts` 读环境变量 → `bootstrap/crewstation.ts` 返回 `StartOptions` 覆盖 → 各模块 `select*` 助手
  `selected ?? createLocal…()`”的形状；`cli/` 与 `bootstrap/` 不得互相依赖；
- SPA 部署标记等展示信息来自 profile 描述，不读端口上的模式字面量。

**现状偏差（2026-11-09 记，2026-12-23 更新）**：选择只在 bootstrap 发生一次已成立（plan S2）。当时记的两项由 plan S12 清偿：模块 composition 里的 50 处 `x ?? create… / compose…(…)` 与 15 处等价写法
（第 1 项，RFC-521～528、531、532），以本地工厂签名定型的选择槽位（第 6 项，RFC-531）。余下的是守卫当时不认得的写法——缺省一侧写成名字、函数或带方法的对象——共 14 处，2026-12-24 由 RFC-737 收掉（装配里每一处缺省登记了为什么不是替身，替身没有类别可登）。

### 9.4 进程内不变量

flock 单实例锁、进程内活跃集合、进程内锁、内存缓存等，在设计中必须标明适用 profile：只在单机成立的，声明为
standalone-only 并在托管装配中不可用或替换；需要跨实例成立的，改为持久 claim / lease。

### 9.5 跨进程协议

控制面与任务镜像之间的调用使用类型化的操作合同（每个操作有确定的输入 / 输出类型与错误码），不以 `operation: string` +
`input: unknown` 的通用信道传递；协议载荷类型归协议本身，不从本地适配器借用。

**现状偏差（2026-12-24 记，proposal R64）**：没有兑现。控制面到任务镜像的调用仍是操作名字符串加未知载荷（`platform/crewstation/workspaceProtocol.ts` 的 `WorkspaceHelper.call`），镜像侧逐个比较操作名来分派；
RFC-739 把后者改成操作表，不改类型。plan S10 的范围写过这一条，退出门没有，收口时没有登记余项（[2026-12-24 评估](./review-2026-12-24-extensibility.md) 发现 6）。
处置：proposal C3 对新增的操作照常生效。存量落在 AC-11 的范围里（D10）；用户 2026-12-24 裁定把这一句移出本轮必选范围、归触发式演进（plan §8 的登记、§9.2）。
做的时候，形状上由各 owner 声明自己操作的输入、输出与错误码，platform 只留通用的信道——否则平台就得认识业务操作，与 §12 相左。

### 9.6 与 RFC-370 的关系

RFC-370 v2 的原则（同一业务路径、端口按语义、崩溃即退出的执行权、托管装配集中到 bootstrap）与本节一致。HEAD 上的偏离
（review F10：端口厂商字面量、composition 中带逻辑的执行适配器与 RPC 分派、未类型化协议、入口根按部署分支、
语义执行端口未落、选择点位置）由 RFC-370 在收口前对账；确需保留的偏离在其 design 中列明并呈用户确认。

## 10. 装配根与生命周期

### 10.1 薄入口根

允许多个入口根：daemon（服务槽）、Worker 线程、CLI 命令、任务镜像助手、迁移作业。入口根只做参数解析、profile 选择、
调用 bootstrap 的工厂图并启动对应生命周期；不写业务判断、不查 DB、不单独构造模块。

`bootstrap/` 自己也只装配（2026-12-24，RFC-739）。目录里每个文件要么是装配文件，与各模块的 `composition` 用同一把尺子：没有循环、`try`、抛错、类、编解码、查库、进程与文件，
只许看一样东西有没有给；要么在 `tests/architecture/wiringFiles.ts` 里登记为生命周期程序，写明它编排什么、许有哪几处开关。登记与目录相互核对，新文件默认按装配文件判。
此前“`bootstrap/` 是装配根，不在装配规则的范围里”（RFC-737 D4、RFC-544 D1）是错的：那句话让业务判断、查库与换库程序在里面留到了第二次收口对账。

### 10.2 唯一模块工厂图

- bootstrap 持有一份工厂图。对同一个组件、生命周期实例和共享键只构造一次，同范围的 HTTP、MCP、CLI 与 worker 消费同一份依赖。
  独立命令、不同宿主或不同代应用可以用同一工厂图构造各自的实例。跨进程通过持久事实与协议协作；
- SQLite / PostgreSQL 与 standalone / crewstation 都是图内的适配器选择；不存在“SQLite 根”“PostgreSQL 根”“HTTP 根”三份装配；
- 现有 `server.ts` 的 provider 无关挂载表（RFC-734 后是 `bootstrap/httpRoutes.ts`）是可复用的起点，`composeSqliteApplicationDeps` 一类 provider 专属装配与
  `deps.x ?? composeX(...)` 形态的测试回退构造退役；
- 测试通过工厂图注入实例 port，不在生产装配里保留测试回退。

2026-12-13 修订（R35）：将“每模块每进程构造一次”改为“按生命周期实例和共享键唯一构造”。S2 的会话图与 S12 退役导入期构造的结论保留。
`bootstrap/daemonApplication.ts` 的 `testSeams` 是经工厂图注入实例 port 的方式。

### 10.3 唯一生命周期程序

- 启动恢复步骤、runtime 工厂、后台作业工厂与 close participant 由**一份** provider-neutral 程序给出，两种 provider 与两种
  profile 共同消费；两种 provider 产生的有序作业 id 清单必须相同（测试锁定）；
- 建在已接线的 provider runtime session 上（`bootstrap/daemonProviderRuntimeSession.ts` 的有序启动、逆序停止与排空），补齐阶段
  （boot-recovery / pre-listen / pre-ready / post-ready）、依赖、就绪与停止回执（2026-12-23 订正：原文另有“健康”。收集过的健康信息没有任何读者，RFC-735 删去；要让人看见后台作业反复失败，是一项产品功能，另立）；
- 周期作业只声明 cadence / overlap / run，常驻 worker 只声明 start / stop，不得在内部私设 timer；
- 执行局部的 timer（如节点运行中的心跳）归其 aggregate 生命周期，不进入 daemon 注册表，但必须有 owner 与 stop；
- 托管 profile 下，后台作业集在实例首次成为 active 时启动，失去执行权即退出进程（RFC-370 的崩溃即退出语义）。

### 10.4 状态归属与切换

先确定状态需要跨哪些边界存活、哪些调用必须相互排斥，再选能满足要求的最小共享范围。业务事实归所属模块，生命周期 owner 负责创建和释放相应句柄。
（2026-12-16 就地修订，review-2026-12-16 F51、R42：原“宿主 / daemon”一行 → “宿主：部署配置”“宿主：守护进程启动”两行。两者在生产里都是每进程一次，但创建者与测试里的生存期不同——
同一个配置再启动一次，配置造的状态保留、启动造的换新——所以分开命名，不合并承载。）

| 范围 | 唯一性与例子 | 结束或切换时 |
| --- | --- | --- |
| 进程 | 只保留 §14 清单认可的进程资源，例如 OS 句柄登记 | 应用关闭不能误清其他实例仍在用的资源 |
| 宿主：部署配置（每进程一次） | 部署配置造、经部署选择交下去。两种部署都必填的成员收在 `hostState`（RFC-709 调用图索引缓存、RFC-710 物化租约）；只有一种部署有的留在该配置自己的选择里（RFC-711 的脚本依赖构建由 `standaloneSelections` 交给它的运行选择） | 同宿主的源与候选复用同一份选择；分别组合的配置各一份。随进程释放 |
| 宿主：守护进程启动（每次启动） | `startCommand` 造、经会话输入交给源与候选两个会话（RFC-698 的 OIDC 待完成登录，同一宿主切库期间连续） | 同一次启动的源与候选复用。回调取用即消费，后续授权码交换失败也不恢复条目。过期失效，启动结束释放 |
| 应用 / provider 会话 | 按装配代次隔离。RFC-697 澄清追问在途表、RFC-699 设计的 intent 并发额度、中止表和应用锁 | 同应用各入口共享。旧应用退役时按约定排空、取消或交接，不得误清新应用的同名键 |
| 任务执行 | task 身份和当前执行代次，绑定驱动、心跳和本地句柄 | 失权停止推进，写入仍受持久 epoch / fence 约束 |
| 节点运行 | 具体 NodeRun 与尝试，持有进程、隔离区与取消信号 | 结算、取消、失败时释放或移交恢复，不能清理新一轮资源 |
| 事务尝试 | 当前事务帧内的结果和通知队列，命令、作业、任务均可发起 | 重放时重建，嵌套复用和提交见 §4.3 |

**共享资源另判**。工作区物化租约、脚本依赖目录或资源包写锁按实际资源身份与并发访问者确定互斥范围。
两个应用若指向同一物理目标，独立的内存锁无法保证互斥。共享范围涉及多进程或接管时，按 §9.4 使用持久认领并校验代次。
不同目标即使业务 id 相同也不得串用状态。共享键要能区分资源所在的命名空间。

**生命周期交接**。非共享资源由创建者登记停止动作，借用方只释放自己的引用。启动中断时逆序清理已成功建立的部分。
按 [会话交接协议](../../packages/backend/src/bootstrap/daemonProviderSession.ts)，切换前冻结源实例，保留会话不赋予它恢复写入的权利。
SQLite → PostgreSQL 的回源决定归 [迁移运行器](../../packages/backend/src/modules/system-operations/application/databaseMigrationRunner.ts)。
切换前失败可尝试恢复源。进入 `switched`、`health-checked` 或 `accepting-writes` 后失败，只有原子确认目标代次无实际写入并将其退役后才可回源。
若目标已有实际写入，即使就绪检查未通过也保留目标，回源须反向迁移（`reverse-migration-required`）。无法确认时保留失败记录，等待恢复流程核对。
目标成功接管后，旧代即使关闭失败也保持冻结，留待关停时重试，不能因此恢复旧写者。停止可重复调用，超时和未移交工作必须可观察。
进程崩溃时以持久状态恢复，不能依赖停止钩子一定执行。具体处理以各后继的能力影响与验收为准。

## 11. 存储 provider

- 事务语义只有一份（§4.3）；业务算法、状态机与校验规则只写一份，不得在两个 provider 的装配或适配器里各实现一遍；
- 方言差异只在 infrastructure 的持久化适配器、迁移与 logical copy 中；
- 已被两个 provider 共用、但文件名仍带 `postgresql*` 的中立实现，随所在后继改名到中立名称；
- 两条迁移链（SQLite 与 PostgreSQL）由 schema contract 对拍；新迁移编号与并发 RFC 的在制迁移串行分配。

## 12. Platform 合同

- **配置**：bootstrap 解析全量配置后按 consumer 注入窄投影（boot 快照 / 操作快照 / 热读三种模式）；模块不取得全局配置或任意
  key reader；迁移保持原热生效时机。
- **后台**：见 §10.3。
- **观测与审计**：`operationId / correlationId / causationId / taskId / nodeRunId` 关联结构化日志与审计，指标按低基数维度聚合。HTTP requestId 只在
  入站适配器映射；机器恢复不读日志文案。已提交事件的三个引用按 §4.1 的约定填（RFC-663 起任务入站命令遵守）。
- **测试边界**（2026-12-23 改写，RFC-733 §1.5，答 proposal D20）：测试可以 import 它所测模块的内部；第二个模块经它的公开合同、`composition` 或 `tests/helpers/` 的工厂与夹具取。后者不从 public 导出、不进入生产装配。
  直接伸进两个以上模块内部的测试文件（写下本条时 569 个，RFC-735 之后 450 个）是风险信号（§13.6）：进报告、对账时核对，不设上限——每周有十几个正常的新用例属于这一类，挡住它们换不来什么。
  （原文“模块可有 `testing/` 工厂与 fake……跨模块集成测试只走双方 public 合同或工厂图的测试装配” → 本条。理由：每个模块一个工厂要改 569 个文件、造约 15 个工厂，保护的是同一件事。）
- **持久化 schema**：每个模块的 infrastructure 拥有自己的 table / mapper；跨 context 不 import 对方 table 做 join。需要联合投影时，消费方读模型拥有这条语句，
  owner 经 composition 交出无状态的同语句片段（SQL 表达式或子查询，类型由消费方声明）、由 bootstrap 作为入参交入，读模型文件不点名他域的表（不设登记，RFC-676）；
  迁移编号、schema admission 与连接 / 事务由 `platform/persistence` 统一。
- **单向**：platform 不依赖任何模块。业务状态迁移的合法性归领域 owner 决定，持久化写入协议（例如任务生命周期写入序列）归该模块的 infrastructure。
  新增资源种类时由 owner 贡献策略、受众与原因，platform 只执行通用协议、CAS、投递、计时等机制。
  若新增业务类型必须修改平台分支，先检查决策归属。S21 的字面量检查只覆盖已列出的泄漏形态。
- **因果追踪**。按 §4.1 从请求或作业找到命令、任务、NodeRun、动作、事件及消费者投递。跨异步边界保留直接原因和根关联，
  区分业务重试、事务尝试、执行代次与投递次数。故障证据能关联实际宿主或应用代次、provider、业务版本、失败阶段与恢复结果。
  仅记录适用的标识，使用结构化日志或持久关联查询，避免把高基数 id 当作指标标签。日志缺失时仍能依据持久记录判断未完成工作。

**现状偏差（2026-12-24 记，proposal R63）**：下面三处是平台在承载业务合同或业务闭集，都不在 S21 检查的形态里（[2026-12-24 评估](./review-2026-12-24-extensibility.md) 发现 5）。
不立必选后继，各有触发条件（plan §9.2）；在那之前不得再增同类。

- **过程事实的合同**（`platform/contracts/processFacts.ts`）。过程度量读各 owner 事实用的类型。来由是 RFC-616 design §3.2 的有意选择：目标图里只有 task-execution 可以引用 run-observability，别的 owner 无处说出这些类型。
  合规的做法是 run-observability 自有的 required 端口，各 owner 经 §3.1 的虚线边实现。触发：新增可观测的单元类型，或这份合同再次扩展。
- **已提交事件的生产者、家族与聚合种类**（`platform/events/committed/`，并写进了表的枚举列）。这是 RFC-341 design §4.1 的原样：它把事件的 schema 归 producer（D2、I2），同时把这三份名单写进了平台的通用 envelope。
  触发：第三个模块要发已提交事件。届时名单从 envelope 里移出、归各 producer 声明、由装配汇总，并写明取代 RFC-341 design §4.1 的这一部分；数据库约束保留（RFC-395 的枚举口径）。
- **维护作业的载荷**（`platform/background/maintenanceService.ts` 按业务作业键取设置）。触发：新增维护作业。届时载荷从哪些设置来由 owner 给出，平台只调度；整点相位的全局错峰仍由平台管。plan §9.1 第 6 项只是这之前的穷尽化（漏键编译不过），不改归属。

## 13. 架构治理模型

### 13.1 硬结构门

每条门都必须有能证明会红的变异测试，不设增长许可；确需例外时在规则旁登记具体条目与清偿后继，例外只能减少。

- 值级环：depcheck `no-circular` 与 `KNOWN_VIOLATIONS`（双向：新增违规红、过期条目红）；
- 入站 / 传输 → 持久化面（RFC-661；含 SQLite 客户端目录的值边）；依赖规则点名的目录必须存在（RFC-735，`depcheck-gate`）；
- 模块内分层（§3 常驻规则 1～3、8），其中 application 的直接 FS / 进程 / 网络 effect 也在门内；
- 跨 context 只经 public 精确入口：一条依赖规则 + 一份只能减少的文件对 allowlist（初值由 RFC-376 阶段 B 从当时已提交 HEAD 重算；
  其他可行动债分别由 depcheck 与分层门承载）；context 级值依赖无环；
  observed offered 边 ⊆ §3.1 DAG；
- `platform/**` 不 import `modules/**`（存量以只能减少的 allowlist 过渡）；
- `node_runs` 唯一 INSERT 站点；
- 业务层（domain / application / engine / inbound / platform / 入口根）零部署模式分支；
- 两种 provider 的生命周期程序产生相同的有序作业清单。

另保留一份很小的已提交计数文件（`architecture/counts.json`：`KNOWN_VIOLATIONS` 数、值级 SCC、入站 / 传输 → 持久化面、跨 context 的内部边与 DAG 外的边、
没有读者的名字等；legacy 文件数与 facade 数随旧目录删除而退役）：下降由检查自动接受，上升必须在同一提交里显式改数并写明原因，供评审一眼看到；不设过期、
不做 provenance pin。它是“减速带”，不是门。

### 13.2 按需报告

模块形状、跨 context 边分布、public symbol 与 consumer、后台作业、模块级可变单例、facade 等库存由生成器从任意已提交源码
**按需**生成，用于排期与审视；默认不提交，不要求 provenance pin，不作为任何波次的退出条件。计数口径必须测其名所指：
模块级可变单例不含路由 / 操作注册；后台作业不含常量与 schema。

2026-11-09 增补：上面说的是逐条库存不作退出条件，这一点不变。两个**计数**例外地进入退出门——未消费 public 符号数
（proposal D15，plan S9 / S11）与 §14 的模块级可变单例数（plan S12）；它们按计数进减速带或由后继按 §14 的口径核对，
不恢复逐 symbol 的账本。

### 13.3 过渡

RFC-376 阶段 B 将治理切换为硬结构门、文件内双向精确例外与 `architecture/counts.json` 减速带。
普通生产改动不再需要 census、provenance pin、增长许可或投影伴随提交。报告命令为
`bun run architecture:report --source-ref HEAD`，默认输出到忽略的 `.architecture-report/`；加 `--gates` 可重算清单与计数。
`architecture:write` 暂留为非零退出墓碑；旧库存与生成器已删除，保留的主题清单仅在主题变化时手维护。
生命周期清单一致门 G12 由 S2a 落实，C7 零 consumer public 符号按 proposal D15 进入减速带并清零（plan S11 / S9）。
新增例外须在后继 RFC 中列明、经用户确认，
同一提交提高对应 max 并写含 `max=<N>` 的 reason；下降自动通过，无历史比较。

### 13.4 覆盖范围与减速带（2026-11-09 增补）

- 每条结构锁都有明确的覆盖范围（全仓或指定模块）。后继用锁证明退出门时写明范围；§14 的全仓判据只能由覆盖全仓的门或减速带
  证明（proposal C12、D16）。`composition/` 只装配的收口锁从 task-execution（RFC-414 / RFC-423）推广到全部模块，见 plan S10。
- 减速带的 `max` 等于实测值：后继收口时收紧所触及的计数，dated review 统一核对（proposal C13）。没有精确清单兜底的计数
  （如各模块未消费的 public 符号）尤其如此。减速带仍按“实测不高于上限即过”
  执行，不改成逐次相等——并发 session 各自下降同一计数时，相等判据会互相打红。（沿革：RFC-479 曾把 `checkCounts` 改成相等判据，
  低于上限也红；2026-11-11 由 RFC-484 改回本条，低于上限只在减速带用例里打印。）
- 新进入减速带的计数（plan S11）：未消费 public 符号、public 类型污染条数；各模块 `composition/` 的控制流计数在 S10 的收口锁
  落地前临时纳入。


2026-12-06 补充（[review-2026-12-06](./review-2026-12-06.md) F30）：门内的开账快照也是减速带——收口时同批收紧，否则已清偿的键能连同账本条目一起回来（S19 处理表归属门的两个快照）。

### 13.5 独立对账（2026-11-09 增补）

距上一次 dated review 满 14 天或其后已关闭 20 个后继（以先到者为准），由没有实施被抽查后继的会话做一次 dated review
（proposal D17）：

- 按源码抽查已关闭后继的退出门，而不是复述其验收记录；
- 核对每条“Done”所依据的锁的覆盖范围；
- 重新生成架构报告，把 §14 的当前值与减速带上限对一遍；
- 证据分级：实测、直读、记录（后继自己的验收记录，未按源码复核；2026-12-04 增）、抽样；抽样结论不作为基线或退出门。

对账只改文档；发现的生产问题由后继 RFC 承接。

2026-12-04 修订（proposal D17）：
- 到期时由没有实施被抽查后继的会话自行执行，不等用户指派。
- 实施者本人不能执行时，可以派生只读 subagent：给它源码与问题，不给作者的结论；主会话逐条复核其结论后落档。
- 后继收口时在 plan §1.2 追加一行，写明锁与覆盖范围（plan §0 第 11 条）。

2026-12-24 增一步（proposal D26；落实 §13.6“在独立对账中选真实变更分析成本”，此前没有做过）：每次 dated review 选一个上次对账之后完成的功能，量它的改动宽度——
触及几个模块、几层，是否动了装配根；有没有给某个闭集加取值，加了的话，表外漏改没有提醒的位置有几处（§17）。只报告，不设门、不设上限。
量出来明显偏宽的，记进 plan §9.2 的触发表或 `docs/audit-backlog.md`。

### 13.6 守卫的保留与退役

| 类型 | 判断依据 | 后继收口时的处理 |
| --- | --- | --- |
| 长期不变量 | 违反会破坏模块边界、业务一致性或恢复语义 | 保留结构门及其负对照。运行时语义用行为、故障注入与重启测试证明 |
| 风险信号 | 修改一条规则牵动的模块、一个用例协调的状态机与外部阶段、公开合同宽度、守卫耗时 | 在独立对账中选真实变更分析成本。规模只用于排查，不按行数或目录数阻断 |
| 临时迁移约束 | 保护旧入口、兼容桥、切换顺序或特定源文件形态 | 在后继写明责任方、保护对象、退出条件和永久替代证据。旧消费者归零、兼容承诺兑现且长期约束有证据后，按原审批流程退役 |

例如，改一项评审规则应能单独验证决定与回执，无需修改 SQL 方言或 Git 机制。新增节点应主要触及执行器及注册合同。
若真实改动跨越多层，记录必须共同变化的业务原因。对重复守卫先比对覆盖范围与负对照，不能仅凭运行慢或迁移结束删除回归保护。

登记的形状（2026-12-23，RFC-733 §1.4；RFC-735 已逐行填好）：`architecture/guard-manifest.json` 每行一个 `keep`。长期的写 `{ kind: 'lasting', invariant }`，指向同一文件里一份封闭名单中的不变量，结构守卫还要有负对照；
临时的写 `{ kind: 'temporary', protects, retireWhen, replacedBy }`，`retireWhen` 是 `{ pathGone }`、`{ countZero }`、`{ rfcDone }` 三者之一。登记表自己的守卫核对名单与各行两向相符，并在退役条件已满足而该行还在时失败；新守卫必须填。只说“旧东西不得回来”的守卫不能拿 `pathGone` 当退役条件（它从第一天起就成立）：有更一般的规则盖住就删，没有就是长期的。
风险信号不是守卫，不拦提交，没有 `keep`。
没有读者的 `lines` 与恒为真的 `classified` 两列已删去。填好时没有一行是临时的：迁移类守卫禁止的东西，要么已有一般规则认得出来（守卫删去），要么本来就是长期规则。

## 14. 架构不变量与终局判据

当前值见最近一次 dated review（最近为 [2026-12-24](./review-2026-12-24.md) §3.3：24 行都成立，第 24 行自 `80204d51b` 起；前一次 [2026-12-23](./review-2026-12-23.md) §3 是 20 行成立，其余第 7、10、12、23 行由 RFC-737 收）或按需报告（命令见 [status.md](./status.md)）；本表只保留“不变量 → 终局”。

| 不变量                                                               | 终局                                            |
| -------------------------------------------------------------------- | ----------------------------------------------- |
| 后端 / 全仓值级 SCC                                                  | 0 / 0                                           |
| `KNOWN_VIOLATIONS`                                                   | 0                                               |
| 入站 / 传输 → 持久化面（含 SQLite 客户端目录的值，RFC-661）           | 0                                               |
| context 级值依赖                                                     | 无环，且 ⊆ §3.1 DAG                             |
| 跨 context 内部 import（infrastructure / application / composition） | 0                                               |
| `platform/` → `modules/`                                             | 0                                               |
| composition 内实现（除装配）                                         | 0（全部模块，由覆盖全部模块的锁证明）           |
| 业务层部署模式分支                                                   | 0                                               |
| 装配                                                                 | 唯一模块工厂图，同组件按生命周期实例与共享键唯一构造（§10.2、§10.4） |
| 后台作业                                                             | 全部经唯一生命周期程序，均有 stop；直接定时器只出现在平台定时原语与有 owner / stop 的执行局部计时 |
| 模块级可变单例（生产态，bootstrap 外，不计登记的进程级例外：`architecture/module-singleton-exceptions.json`，2026-11-26 RFC-546；2026-12-09 RFC-673 起含 const 持有、在运行期被写的实例与被别的文件写的导出实例） | 0 |
| NodeRun 先后判据                                                     | 只用 `seq`；生产路径无 id 顺序比较              |
| `node_runs INSERT` 站点                                              | 1                                               |
| AtomicApply lifecycle / 资源写入栈                                   | 1 / 1                                           |
| task ownership authority                                             | 1（持久 epoch / lease）                         |
| 事务内外发事件                                                       | 0（RFC-653 的门实测 0，例外清单为空）           |
| 跨 context 表访问（2026-12-04 增，§12；门为 RFC-317 / 395 的表归属账本，清偿见 plan S17） | 0（2026-12-10 RFC-683 起实测 0：模块与横向两份账本皆空；联合投影由消费方读模型在装配期组合 owner 交出的同语句片段，不另登记） |
| services/ 下的业务实现                                               | 0（只允许到期删除的一跳 facade）                |
| public 类型污染清单（2026-11-09 增）                                 | 空                                              |
| `public/operations` 的导出（2026-11-09 增）                          | 只含操作描述及其句柄合同                        |
| 未消费 public 符号（2026-11-09 增）                                  | 0                                               |
| 没有生产读者的名字、没人取的第二个名字、没有生产调用的操作（2026-12-23 增，RFC-735；冻结的升级路径源码不计） | 0 / 0 / 0 |
| 模块 composition 的适配器回退（2026-11-09 增）                       | 0（单机默认值只在 standalone profile）          |
| 减速带上限（2026-11-09 增）                                          | 每项等于实测值                                  |

2026-12-13（R35～R38）保留上表当时的 23 行，修订装配行的唯一性范围；2026-12-23 RFC-735 增一行。历史对账按当时口径保留。新口径须同时核对工厂图和实际实例行为。
表外按 [plan §7](./plan.md#7-验证栈) 分别验 AC-15～AC-17，AC-18 按 plan §8 核销。报告中的零违规不能证明重试、切换与恢复正确。
它也不度量给一个闭集新增取值要改多少处；那一项按 §17 与 §13.5 的改动宽度跟踪（proposal D26）。

“用例入口与规则判定在 application / domain”（§3 常驻规则 10）是目标而不是本表的清零判据：存量按 proposal D14 分路归位，
dated review 用“规则拒绝所在层”的分布跟踪，不设全仓门。

## 15. 现有能力到目标 owner 的映射

| 现有能力 / 散点                                                     | 目标唯一 owner                                                      | 后继                                                 |
| ------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------- |
| frontier / scope / drive、任务引擎编排                              | task-execution 任务控制面与 scope 解释器                            | S6                                                   |
| `nodeMechanics.ts` / `wrapperMechanics.ts` 中各 kind 与 fanout 主体 | task-execution 节点执行器与 wrapper 策略                            | S6                                                   |
| `runAssembly`、隔离 / 合并、许可、铸造                              | task-execution 执行机制库                                           | S6                                                   |
| workgroup 轮次引擎（现在 resource-catalog composition）             | task-execution 任务控制面                                           | S6                                                   |
| 动态工作流（现在 services）                                         | task-execution 任务控制面                                           | S6                                                   |
| NodeRun 新旧判据（ULID）                                            | task-execution run identity（`seq`）                                | S1                                                   |
| 装配根、provider 专属装配、`StartOptions` 覆盖                      | bootstrap 工厂图与 profile                                          | S2                                                   |
| 后台作业的六套机制                                                  | bootstrap 生命周期程序 + platform 机制                              | S2                                                   |
| 任务生命周期写入序列（现在 platform/persistence/sqlite）            | task-execution infrastructure                                       | S2 / S5                                              |
| 工作区 GC 策略（现在 platform）                                     | source-control / task-execution                                     | S5                                                   |
| human gate 组合（现在 services）                                    | collaboration 装配                                                  | S5                                                   |
| Intent 与 ResourcePackage 两套 apply、两套资源写入栈                | platform/atomic-apply + 各资源 participant                          | S7                                                   |
| `util/git` 及 git cache / submodule / version                       | source-control infrastructure                                       | S8（RFC-377）叶子化；物理迁入归 W5 余项（plan §4.3） |
| structuralDiff / codeIntel / changeNarrative                        | workspace-insight                                                   | W4 余项                                              |
| capability template 写入与历史查询（原 code-capability）            | development-automation                                              | W4-E8（RFC-732）                                     |
| `ReconcilerPorts` 可选袋、`developmentDeliveryDeps`                 | development-automation required 端口 + integration provider adapter | W4-E8                                                |
| Task Catalog 的 full Actor / JSON 字符串接口                        | task-catalog typed query                                            | W4-E10                                               |
| 死代码与投机合同（review F8）                                       | 删除                                                                | S3                                                   |
| 全量账本与 provenance 协议                                          | 硬结构门 + 按需报告                                                 | S4                                                   |
| HTTP 耦合错误、散点 log / audit                                     | platform/errors、platform 观测                                      | W9-C                                                 |
| 物理恢复 generation                                                 | platform/persistence + system-operations 编排                       | W9-E                                                 |
| public 里的 SQL 片段、通用查询工厂与状态写原子；未消费的 public 符号 | owner 模块的业务查询 / tx-bound participant；其余撤回模块内部       | S9                                                   |
| 各模块 `composition/` 里的用例、schema / codec 与 effect 实现       | 各模块 domain / application / infrastructure                        | S10                                                  |
| 减速带上限、结构锁的覆盖范围记录                                    | 架构门与 dated review                                               | S11                                                  |
| 模块 composition 的本地适配器回退、入口根并行手写的工厂、导入期单例与模块级可变单例、业务模块内的定时器、以本地工厂定型的选择槽位 | bootstrap 工厂图与 profile、platform 定时原语 | S12 |
| 跨 context 内部文件对与 type-only 越 DAG 边（S5 / S6 关闭后的余债）  | 各 owner 的 public 合同或经确认并入目标 DAG                          | 运行时驱动一族、W5、S9                               |
| infrastructure 中不做 IO 的规则 / 校验 / 策略                       | 各模块 domain / application                                         | S13                                                  |

新增能力如果无法落到某一行的 owner，必须先补设计；不得暂存到 `services/`、`composition/`，也不得把用例整体停放在
`infrastructure/`（2026-11-09 增补）。

## 16. 兼容与回滚模型

- **API / MCP / WS**：切换前后保持 endpoint、wire schema、错误码、404 同形、WS payload 与顺序；旧 handler 可调用新 command，
  新 command 不回调旧 route。
- **DB / 在途任务**：schema 只 additive；回填有数量 / 校验 / mismatch oracle；在途 task / resume 先读旧形态，直到新写入与双读
  对拍稳定；cutover 以持久的格式版本判定；迁移后异常只能向前修复。
- **Facade**：只许 re-export 或参数形状适配，禁止 DB 查询、授权、状态、重试、广播或回退；生产与测试 consumer 归零后删除。
- **单批回滚**：纯代码切换保留一个未被写入的旧实现提交边界，失败时 revert 当批，不在运行时加开关双跑；schema 批次停用新读者、
  保留已写字段并向前修；能力变化按其独立 RFC 的回滚合同。
- **不可倒退的已发布数据**：`0207` 移除入口自报 Git identity、`0208` 的 transport credential 与“个人凭据认证失败不回退全局”、
  `0209` 的分级 grant、RFC-323 的不可变 `development@9/@10` 与冻结 adapter binding、RFC-326 的批量全量预校验与 review 持久事务；
  细节见 `archive-20261016-design.md` §19.5。

## 17. 扩展点与触发式演进

2026-12-24 新增（proposal D25、D26，C17、C18；证据与当日的数字见 [2026-12-24 评估](./review-2026-12-24-extensibility.md) §4、§5）。
本节回答 §14 回答不了的问题：给一个闭集新增取值时，哪些地方由编译器逼着改，哪些地方要靠人记得。它不是账本——只写规则、已知的薄弱处与第一步，不抄数量；精确位置以代码为准（§1.6）。

### 17.1 规则

- **按闭集分支就穷尽**（proposal C17）。穷尽表放在闭集的 owner 处：两端都用的放 shared（节点种类的行为表、端口表即是），只有一个模块用的放那个模块。
  表的每一维都要有真实的消费者（RFC-146 的准入规则），不为将来预留。
- **种类的共性进表，种类的算法留在各自的实现里。** 表回答“这一种有没有返回边、输入是不是按边命名、停驻在哪个状态”这类问题；loop、git、fanout 各自怎样推进，仍写在各自的策略里。
- **平台不持有业务闭集。** 业务取值的名单归 owner，平台按登记或入参工作（§12）。
- **数据库里的取值约束跟着同一份声明。** 给枚举列加取值是一次结构变更，要走只增不减的结构边，并带上旧备份的行桥；第一个需要它的功能把这条边一起做出来（plan §9.2）。
- **新增的依赖默认必填**（proposal C18，两样例外见该条）。漏接应当编译不过，而不是页面安静地少一块。

### 17.2 各类闭集今天的状况

| 闭集 | 由编译器把守的 | 表外已知的薄弱处 |
| --- | --- | --- |
| 节点种类 | shared 的行为表与端口表、执行器映射、画布与检查器的注册表、意图教学表 | 工作流校验器按种类的分支、前端连线语义的几份手写名单、模板字段清单 |
| wrapper 种类 | 策略注册表、边界提升表 | 停驻后复活的取轮规则、耗尽时的错误码、画布上按种类的判断 |
| 任务引擎 | 引擎注册表 | 选择规则有两份且缺省不同；能否恢复、结果从哪里取，按模式比较 |
| 人工门种类 | 没有（只有节点种类一侧有） | 闭集手写多份；task-execution 的端口与恢复规则按具体的门种命名；数据库枚举 |
| 运行时种类 | 驱动注册表 | 材料构建器是另一张表；会话树解析；前端按名字二分；数据库枚举 |
| 代码平台 | 出站动作的绑定表 | 平台名的相等比较散在多个模块，包括 task-execution 的 domain；数据库约束 |
| 资源类型 | 意图教学表；授权机制的种类登记（漏了编译不过或守卫变红） | 资源包的引用位置在几个函数里各写一遍；前端的跳转与刷新名单 |
| 部署形态 | 部署选择清单（成员全部必填） | 选择点与生命周期表按“只有两种”写；维护 Worker 的效果清单全是可选成员 |
| 存储引擎 | 按引擎穷尽的表与穷尽检查 | 手写的引擎名数组，不从唯一的声明派生 |
| 已提交事件的生产者与家族 | 没有 | 闭集在平台里，并进了表的枚举列（§12） |

加第三种运行时、第八种可打包资源或第六类工作区之前，另看 RFC-317 的 `review-2026-12-23.md` §2.2 逐条登记的位置。

### 17.3 触发与第一步

只在对应的功能立项时做，不单独立项。现行的表在 plan §9.2，每一项写着第一步与既有裁决。原则有三条：

- 以第一个真实的消费者定合同，不预付抽象（§1.2）。
- 只动这次功能碰到的那一段，其余留给下一次。
- 要取代既有裁决时，在该功能的 design 里写明取代哪一条、为什么。

### 17.4 不做的方向

评估考虑过、判为不做的方向与理由记在 plan §9.4：把模块拆成独立的包、已提交事件的持久层登记制、统一的模块大描述符、按行数立项拆文件、按 import 图选测试、全部路由改成描述符、万能的人工门服务。
重开须带新证据，并写明取代哪一条裁决（proposal D25）。

## 附录 A. 旧版章节去向

| 旧版位置                                                      | 去向                                               |
| ------------------------------------------------------------- | -------------------------------------------------- |
| §2 的 current module 表、历次 SHA / digest                    | 历史证据，见归档；当前值见 dated review 或按需报告 |
| §3.3 public-surface 账本 schema、§3.5 exact 接口              | 归档；接口事实源见本文 §3.5                        |
| §4 的类型桩（OperationContext、Command / Query / Tx / Error） | 原则保留于本文 §4，类型以代码为准                  |
| §5.1～§5.5 四级执行结构与 ownership 伪代码                    | 本文 §5（如实重写）；伪代码归档                    |
| §6 NodeRun 身份                                               | 本文 §6（新增 W7-A）                               |
| §7～§14 各领域细则                                            | 本文 §7、§8 要点；细则归档                         |
| §15 Platform 合同                                             | 本文 §10、§12                                      |
| §16 RFC-287/288/289 承接                                      | proposal §11                                       |
| §17 不变量表、§18 owner 映射                                  | 本文 §14、§15                                      |
| §19 兼容与回滚                                                | 本文 §16                                           |
