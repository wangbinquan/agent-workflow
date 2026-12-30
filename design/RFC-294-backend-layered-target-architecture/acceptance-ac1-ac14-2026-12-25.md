# AC-1～AC-14 的证据（2026-12-25）

[proposal](./proposal.md) §10 的前十四条，逐条写明由什么证明、量出来是多少、什么时候跑。AC-12 只管 2026-10-16 那一次刷新的文档，不在内。
AC-15 见各后继的 design，AC-16 与 AC-17 见 [acceptance-ac16-ac17-2026-12-22.md](./acceptance-ac16-ac17-2026-12-22.md)，AC-18 见本文 §13。

## 0. 结论

- AC-1～AC-11、AC-13、AC-14 全部成立；AC-18 逐项核对过（§13）。
- design §14 的 24 行全部成立，每行有门、有实测、有会红的反例（§8）。
- 证据弱的地方列在 §14，不当作已覆盖。

## 1. 读法

- 用例写成 `文件:行`，省略 `packages/backend/tests/` 与 `.test.ts`；行号取自 `a8372f66f`，核对用 `git show a8372f66f:packages/backend/tests/<文件>.test.ts`。
- 与发布版的对照、升级演练和完整的端到端取自 `bea8fd8be`（RFC-739 与随行几笔都在内）。其后到 `a8372f66f` 多了六笔小改动（五笔动到产品代码，一笔只动夜跑），接口、命令、归档与库结构都没有动，见 §9 末尾；另有几笔只改文档，与别的会话的两笔：修发布升级夜跑的检出深度（`c0443c3c0`），修一份间歇红的用例（`632f4f292`）。
- “计数”指 `bun scripts/architecture-report.ts --gates` 量的 41 项，上限在 `architecture/counts.json`；多一处就红，少一处会在 CI 的作业页面上提示把上限收下来。
- 结构守卫与单元测试每次推送都跑（SQLite），带“两个引擎”的用例另在 PostgreSQL 上跑；其余写明。

## 2. AC-1：依赖规范、层次矩阵与 context DAG，和代码里的常量一致

| 要证明的 | 用例或计数 |
| --- | --- |
| design 的三张表等于独立写下的目标常量 | `architecture/rfc294-design-parity:196`、`architecture/rfc294-design-parity:199` |
| 表里多一条、少一条、改了名字都认得出 | `architecture/rfc294-design-parity:205`、`architecture/rfc294-design-parity:242` |
| 表写坏了不会得到一个空的绿 | `architecture/rfc294-design-parity:302` |
| 代码守着这三张表 | 计数 `module-layer-violations`、`outward-layer-imports`、`context-value-pairs-off-dag`、`context-value-sccs`、`off-dag-offered-file-context-pairs` 都是 0 |

## 3. AC-2：每个现存能力有唯一的 owner

- design §15 的 27 行逐行对过模块目录：18 个模块都在，每行的能力都在写着的 owner 里；`services/`、`routes/` 已不存在。
- 顶层目录恰是登记的那几个，横向的目录回来就红：`architecture/rfc317-module-boundary:138`。
- 每个源文件都有 owner，owner 表里的文件都在：`architecture/rfc376-report:177`。
- 每张表有 owner，跨模块引用别人的表为空：`architecture/rfc317-table-ownership:164`、`architecture/rfc317-table-ownership:148`。
- 每个 HTTP 操作由 owner 的路由声明：`rfc670-route-declared-operation-ids-boundary:593`；每个 MCP 工具由 owner 定义：`rfc672-mcp-tools-owner-contributions-boundary:412`（线上共 54 个：这 50 个，加目录自带的 4 个通用工具——读、写、描述资源，描述能力）。

## 4. AC-3：四层各自拥有决策，composition 不承载实现

| 层 | 用例 |
| --- | --- |
| 任务控制面 | `architecture/rfc408-task-control-plane:158` |
| scope 解释器与 wrapper | 同上；执行链只向内取：`architecture/rfc402-task-execution-kernel:127` |
| 节点执行器 | `architecture/rfc403-small-leaf-executors:220`、`architecture/rfc405-agent-single-executor:214`、`architecture/rfc407-fanout-assembly-lines:156`、`architecture/rfc386-drive-factory:124`、`architecture/rfc334-node-executor-boundary:27` |
| 执行机制库 | `architecture/rfc402-task-execution-kernel:118` |
| 全部模块的 composition 与 `bootstrap/` 只装配 | `architecture/rfc515-composition-assembly-only:36`；规则认得的写法由 `architecture/rfc515-composition-assembly-only:50` 与旁边三例看着 |
| `bootstrap/` 里的十一个生命周期程序 | `architecture/rfc739-bootstrap-programs`（12 例）：逐个登记是哪一段，按设置与环境变量分支的地方逐个登记 |

## 5. AC-4：五份合同各只有一份实现

| 合同 | 用例或计数 |
| --- | --- |
| command / query | 任务命令都带操作上下文：`rfc663-task-command-operation-context-boundary:150`、`rfc663-task-command-operation-context-boundary:179`；每个挂上的端点都有合同：`architecture/rfc317-route-contract-oracle:75` |
| 事务 / outbox | 事务里不做外部动作：`architecture/rfc653-transaction-effects:876`；事件与业务写同提交、投递一次、可重放：`rfc359-w7-committed-events-conformance`（两个引擎，每个引擎 27 例） |
| 错误 | `architecture/rfc721-single-error-family-boundary`：一族错误、一张码到状态的表；`rfc662-transport-neutral-error-categories-boundary`：类别到 HTTP 状态只有一张表，每个码的状态等于冻结的预言；`rfc145-error-message-machine-read-guard`：不拿文案当判据 |
| 后台生命周期 | `architecture/rfc379-daemon-lifecycle-guard:150`；常驻的循环逐个登记作业与停止：`architecture/rfc737-recurring-loops`；维护线程只有一张作业图：`architecture/rfc389-maintenance-worker-root` |
| 装配根 | `architecture/rfc391-neutral-daemon-graph:133`、`architecture/rfc390-neutral-http-binding:142`、`architecture/rfc380-daemon-module-bundles`、`architecture/rfc427-entry-root:113` |

## 6. AC-5：先后只看 `seq`，来源覆盖每一种产生方式

- 先后：不变量 `node-run-order-is-seq` 在后端、共享包与前端上都没有例外之外的写法（例外逐条登记，今天 12 个文件、15 处；另有两处按时间排的，守卫认不出，写在不变量的正文里：前端的会话下拉，与 workspace-insight 找下一次写入）；没有序号的行被拒：`rfc395-run-mint-identities:549`；四个进程同时铸造不重号：`rfc395-q3-multiprocess-mint:59`。
- 身份（两个引擎）：`rfc395-run-mint-identities:87`、`rfc395-a3-identity-mint:81`。

| 产生方式 | 用例 |
| --- | --- |
| 重试与续跑 | `rfc395-run-mint-identities:135`、`rfc130-crash-replay:132`、`rfc098-rerun-cause-gates:85` |
| wrapper | `rfc098-wrapper-stale-redispatch:183`、`rfc098-wrapper-stale-redispatch:252` |
| 扇出 | `rfc098-fanout-consumed-gate:279`、`rfc098-fanout-consumed-gate:369`、`dispatch-frontier-fanout-fresh:86` |
| 调用 | `rfc404-child-call-support:65`、`rfc404-child-call-support:168` |
| 评审 | `provenance-incident-replay:60`、`provenance-incident-replay:71`、`review-rereview-contract-baseline:69` |
| 反问 | `rfc395-d4-handler-lineage:112`、`rfc131-target-consumed:44`、`rfc354-clarify-idle-skip:401` |
| 消费者到产出者 | `rfc395-a3-consumed-inputs:15` |

## 7. AC-6、AC-7：历史 RFC 的状态，计划没有开着的波次

- `design/plan.md` 的 RFC-287（Done）、RFC-288 与 RFC-289（关闭，由后来的编号接手）三行；次序没有歧义。
- [plan](./plan.md) §8：没有开着的必选项；§1.2 每个后继一行，写明提交、锁与覆盖、余项。

## 8. AC-8：终局判据

design §14 的 24 行在 `a8372f66f` 上全部成立。逐行的门、实测与会红的反例：

| 行 | 不变量 | 今天的值 | 门 | 会红的反例 |
| --- | --- | --- | --- | --- |
| 1 | 后端 / 全仓值级 SCC | 0 / 0 | 计数 `backend-value-scc`、`repo-value-scc` | `architecture/rfc376-structural-guards:321` |
| 2 | `KNOWN_VIOLATIONS` | 0 | 计数 `depcheck-known-violations` | `architecture/rfc376-structural-guards:264` |
| 3 | 入站 / 传输 → 持久化面 | 0 / 0 | 计数 `route-to-db`、`transport-to-db` | `architecture/rfc376-structural-guards:496` |
| 4 | context 级值依赖 | 19 对，无环，都在图内；虚线 26 对，与代码两向相等 | 计数 `context-value-sccs`、`context-value-pairs-off-dag`、`off-dag-offered-file-context-pairs`；`architecture/rfc294-review-offered-edge-dag` | `architecture/rfc294-review-offered-edge-dag:381`、`architecture/rfc294-review-offered-edge-dag:279` |
| 5 | 跨 context 内部 import | 0 | 计数 `cross-context-internal-file-pairs`；`rfc294-architecture-preflight` | `rfc294-architecture-preflight:207` |
| 6 | `platform/` → `modules/` | 0 | 计数 `platform-to-modules-file-pairs` | `architecture/rfc376-structural-guards:459` |
| 7 | composition 内实现（除装配） | 0，看的是全部模块的 composition 与整个 `bootstrap/`；11 个生命周期程序逐个登记 | `architecture/rfc515-composition-assembly-only`、`architecture/rfc739-bootstrap-programs`；计数 `composition-forbidden-import-files` | `architecture/rfc515-composition-assembly-only:98` |
| 8 | 业务层部署模式分支 | 0 | 计数 `deployment-mode-branch-sites`；`architecture/rfc425-execution-authority-deployment` | `architecture/rfc376-structural-guards:710` |
| 9 | 装配 | `composeDaemonApplication` 一处调用（`bootstrap/daemonSession.ts:217`）；同组件按实例与共享键唯一 | `architecture/rfc391-neutral-daemon-graph`、`architecture/rfc380-daemon-module-bundles`、`architecture/rfc390-neutral-http-binding` | `architecture/rfc391-neutral-daemon-graph:149` |
| 10 | 后台作业 | 55 条登记、56 处循环都有主：作业 22、一次调用之内 30、另有人持有 3；直接的 `setInterval` 7 处，都在 `platform/background/` | 计数 `direct-setinterval-sites`；`architecture/rfc737-recurring-loops`、`architecture/rfc379-daemon-lifecycle-guard` | `architecture/rfc737-recurring-loops:393` |
| 11 | 模块级可变单例 | 0；登记的进程级例外 193 | `architecture/rfc546-module-singleton-exceptions`、`rfc673-singleton-census-boundary` | `architecture/rfc546-module-singleton-exceptions:188` |
| 12 | NodeRun 先后判据 | 只用 `seq`；例外 12 个文件、15 处，都不回答“哪一次最新” | `architecture/rfc374-node-run-order-guard`、`architecture/rfc395-d4-mint-order-boundary` | `architecture/rfc374-node-run-order-guard:44` |
| 13 | `node_runs INSERT` 站点 | 1，按类型认表 | 计数 `node-runs-insert-sites`；`architecture/rfc629-shared-program-guards`（每处查询问类型检查器“这是哪张表”，换名、下标、经函数参数都一样）、`rfc098-node-run-mint-grep-guard` | `architecture/rfc739-direct-writes:185`、`rfc098-node-run-mint-grep-guard:119` |
| 14 | AtomicApply lifecycle / 资源写入栈 | 1 / 1；另写一套周期由对账看（2026-12-25 按类型扫过全仓） | `architecture/rfc395-a6-atomic-apply`、`architecture/rfc401-resource-write-participants`；资源目录的 26 张表里十五张的写点逐处登记，其余十一张写明为什么不在：`architecture/rfc629-shared-program-guards` | `architecture/rfc395-a6-atomic-apply:73`、`architecture/rfc401-resource-write-participants:278`、`architecture/rfc739-direct-writes:460` |
| 15 | task ownership authority | 1（持久 epoch / lease）；归属表的写点按类型逐处登记 | `architecture/rfc395-port-role-classification`、`rfc328-architecture-guards`、`architecture/rfc629-shared-program-guards` | `architecture/rfc395-port-role-classification:43` |
| 16 | 事务内外发事件 | 0，例外清单为空 | `architecture/rfc653-transaction-effects` | `architecture/rfc653-transaction-effects:762` |
| 17 | 跨 context 表访问 | 0，两份账本皆空；按类型问过全部查询与写成文字的语句（3,387 处） | `architecture/rfc317-table-ownership`、`architecture/rfc629-shared-program-guards` | `architecture/rfc317-table-ownership:239`、`architecture/rfc739-direct-writes:379` |
| 18 | `services/` 下的业务实现 | 目录不存在；`src` 下五个名字 | `architecture/rfc317-module-boundary` | `architecture/rfc317-module-boundary:138` |
| 19 | public 类型污染 | 0 | 计数 `public-surface-deviations` | `architecture/rfc479-governance-gap-fill:56` |
| 20 | `public/operations` 的导出 | 四个入口，逐名相等，只有操作描述与它的合同 | `rfc552-public-operations-exemption-lock` | `rfc552-public-operations-exemption-lock:214` |
| 21 | 未消费 public 符号 | 0（17 个模块各一项） | 计数 `unconsumed-public-symbols-*`；`rfc480-te-collaboration-public-lock` | `rfc480-te-collaboration-public-lock:70` |
| 22 | 没有生产读者的名字、没人取的第二个名字、没有生产调用的操作 | 0 / 0 / 0 | 计数 `exported-names-nobody-reads`、`second-names-nobody-takes`、`operations-nobody-calls` | `architecture/rfc735-export-readers:107`、`architecture/rfc735-operation-callers:62` |
| 23 | 模块 composition 的适配器回退 | 0 | `architecture/rfc521-composition-adapter-fallbacks`、`architecture/rfc431-standalone-selections` | `architecture/rfc521-composition-adapter-fallbacks:255` |
| 24 | 减速带上限 | 41 项都等于实测；不为 0 的是 7、105、1 | `architecture/rfc376-structural-guards`；实测低于上限时 CI 的作业页面上有提示 | `architecture/rfc376-structural-guards:1045` |

## 9. AC-9：兼容

与最近的发布版 v0.20.1（`d5b21c245`）比，工具与逐条结果见下；改动前后的对照另见 RFC-734～739 各自的 design。

| 面 | 结果 |
| --- | --- |
| REST | 接口 541 → 584 个，没有一个消失，多出来的都来自产品 RFC；同一份 706 个请求、五种来访者，状态码与头全部相同；应答体 SQLite 有 5 处不同（3 处是 `/api/skills/:id/provenance`：问的是一个不存在的技能，两边都答 404，发布版说没有这个接口——它那时没有挂上——今天说没有这个技能；2 处是 `/api/database` 里的结构摘要），PostgreSQL 有 12 处（同样的 5 处，另有 `/health` 5 处、`/api/maintenance/status` 2 处，不同的是本次运行的库名与连接等待的统计）；78 条审计记录相同 |
| MCP | 54 个工具，名字、说明与入参相同；11 个资源 kind 相同。54 个再逐个对着两个版本调用，两种引擎各 342 次，被拒绝的情形也算在内：回答相同（PostgreSQL 是一份录完的；SQLite 由几份录音拼成，唯一一份从头录到尾的有 13 处只因先后不同而不同），只有合并技能的差异文本里 git 对象编号不同（正文里有本次运行的记忆编号，编号跟着内容走） |
| WebSocket | 在两种引擎上对着两个版本各录一遍（日常操作、批量导入、MCP 测试台、意图会话、工作组房间、问答、评审、记忆与技能合并、成员与权限的变化、重连补发）：服务会发的 68 种帧，四份录制里各录到同样的 60 种；除 `observation` 外逐频道内容相同，次序只在互不相干或同时发出的帧上不同（恢复任务时的 running 与 pending、两个蒸馏作业，发布版自己录两次也会这样）；`observation` 只在“几次变化合成一帧”与延迟毫秒数上不同，同一版本录两次也这样不同 |
| 命令行 | 106 条命令，两种引擎上退出码逐条相同：55 条问状态与被拒绝的情形；另 51 条是用户的建、停、启与重设密码，资源包的导出与导入，备份与恢复，其中 SQLite 上 15 条、PostgreSQL 上 18 条是被拒绝的情形（PostgreSQL 的三条恢复都因目标库不是空的被拒）。PostgreSQL 上恢复成功的那条路另录了一次（21 步）：v0.20.1 恢复自己做的备份必定失败（`generation not prepared`，RFC-715 §1 查明的旧毛病），这一版恢复成功，用户、资源、技能正文与导出的资源包都读得出；v0.20.1 做的备份由这一版恢复，放进新的目录、放进 v0.20.1 恢复失败的那个目录都成功。输出不同的地方都有来历：编号、时间与大小；表的数目、结构版本与多出来的一个内建工作流；后来的 RFC 加的行（`backup list`、`backup verify`、备份的摘要与读回、`restore` 的子命令，恢复记成一次有编号的操作） |
| 归档、备份、资源包 | 一棵填满的任务树归档出来 53 个文件，两种引擎上与 RFC-735 之前逐字节相同，收据与审计也相同；托管的归档与备份由 `rfc370-m3-backup-http`、`rfc716-backup-readers`、`rfc718-*` 看着 |
| 存量数据库 | 发布版的可执行文件种出数据，再换成 `bea8fd8be` 自己的可执行文件：启动、升级、读回、续跑、回滚。八组都过：v0.19.2 的 SQLite、SQLite 不带旁文件、PostgreSQL、PostgreSQL 受限角色、经 v0.20.1 逐级升再退回，v0.20.1 的 SQLite 与 PostgreSQL，与从 v0.19.2 自动升级过再搬家的一组（用例，两个引擎）。全部已登记的 82 个版本由发布升级夜跑 51803102893（`bea8fd8be`）跑过，其中 68 个是两个可执行文件之间的真升级，14 个（v0.17.0～v0.18.1）只做数据转换（用户 2026-10-31 同意）：Linux 上 219 组通过、没有失败，191 组按登记跳过（那个版本还没有 PostgreSQL、登记为不支持，或没有中间版本可走）；macOS 上抽的 8 个版本、16 组全部通过（SQLite，带与不带旁文件）；Windows 上同样的 16 组，那一夜有 6 组没能开始（检出的历史太浅，取不到旧标签，`c0443c3c0` 修掉），之后手动派的 51837220055（`ed137ac90`）上 Windows 的 16 组全部通过。51837220055 的 Linux 上有一组红（`v0.16.3 sqlite-no-sidecar`）：验证脚本没等旧程序把取消的任务停干净就记下了旧状态，与升级无关，`a8372f66f` 改掉；其后的 51859868993（`a8372f66f`）上 Linux 219 组、Windows 16 组全部通过，macOS 没有分到机器 |
| 在途的任务与续跑 | 升级夹具里带着停在各处的任务（发布版种的），升级后续跑；`rfc370-restart-continues-open-work` 与 `rfc370-restart-continues-workgroups`（两个引擎、两种部署）：杀掉、停止、换库之后接着做 |
| 完整端到端 | 主 CI run 51802040942（`bea8fd8be`）：核心集在 Linux 上 499 条一次通过、1 条重试后通过，Windows 83 条、macOS 84 条通过；重试的那条原因在用例（[审计待办](../../docs/audit-backlog.md)“三条端到端用例在 CI 上先红后绿”）。全量：夜跑 51804232460（`5db8247e9`，源码与 `bea8fd8be` 相同）1,198 条里 1,132 条一次通过，1 条重试后通过（2026-12-18 就登记过的焦点断言），65 条按设计不在这里跑（外观对照占 59 条）；RFC-319 的覆盖账本对账通过。Windows 与 macOS 的全量在 51833122562（`ed137ac90`）上：Windows 493 条一次通过、1 条第二次才通过、65 条按设计不跑，macOS 500 条一次通过、65 条不跑。WebKit 的全量在 51833116559（`ed137ac90`）上：Linux 与 macOS 各 1,198 条，5 条与 4 条第二次才通过；macOS 有一格第一次红过（MEM-X8 两次都失败，用例读得太早，`a8372f66f` 改掉），在同一个提交上重跑后通过，见 §14 |
| 测试接缝 | 只给测试用的导出共 15 个，逐个登记：`architecture/rfc735-export-readers` |
| 多人并发开发 | 每个后继一笔或几笔推到 main，每一笔自己过类型检查；没有长期分支 |

**`bea8fd8be` 之后的六笔**（前五笔的来由见 [review-2026-12-25](./review-2026-12-25.md) §0）。看得见的变化只有变好的：搬库途中服务不再停住，停用统计读线程不再留下内存，任务少因为同一个仓库里的别的任务而失败，临时仓库里自己设过 `core.excludesFile` 的从前报错、现在沿用。

| 提交 | 改了什么 | 怎么验的 |
| --- | --- | --- |
| `44508e9a4` | 核对 PostgreSQL 的结构时只读用得上的那一份目录 | 编译好的新旧两个程序各真的搬一次（17 万行，机器满载）：主循环最长停 17.7 → 0.26 秒，查进度的请求超时 21 → 0 次；查不到、不止一份、不属于这个版本的，照旧报缺 |
| `0cd8fab6e` | 守卫按类型认表；维护线程的部件列全；没人给的可选成员删掉，处处都给的改成必填 | 3,335 处查询逐处问过；种下的错见 [review-2026-12-25](./review-2026-12-25.md) §0 与该笔的用例 |
| `e8ee446a6` | 停用的统计读 Worker 由主线程收掉 | 起停六轮，内存 249 → 561 MB 变成 246 → 320 MB；真的 Worker 停用后线程结束，有用例 |
| `ed137ac90` | 只改夜跑：一个系统没分到机器时，别的系统照跑 | 用例认出改动前的两处；WebKit 夜跑在这一笔上第一次照新写法跑全（51833116559，见上表）；发布升级夜跑在 `a8372f66f` 上 macOS 没有分到机器，Linux 与 Windows 照跑（51859868993） |
| `e241f3fbb` | 复看前几笔时提的几处：写成文字的语句也查；统计的通知在每一跳都必须交；登记表里一份守卫可以挂几条不变量 | 3,387 处语句逐处问过，21 处种下的改动里 17 处错的都红、4 处合法的不红，另四种写法后来补认；漏交通知的，沿途编译不过，装配处与员工审批那两处由用例红 |
| `a8372f66f` | 准备工作区、复用镜像不再反复改写共用的 git 设置（带子模块的仓库除外）；碰上别的任务正在增删工作树不再失败，`git fetch` 则再取一次；五条用例或脚本自己的先后问题；夜跑留下首次失败的报错 | 新用例在旧代码上或种错之后变红，检视者两次共种 66 处，没人发现的逐条补上或写明不必改；矩阵、记忆、webhook 运行失败矩阵等端到端在新程序上跑过；没有写过它的检视者看过两遍（[review-2026-12-25](./review-2026-12-25.md) §0） |

主 CI：前四笔 51833076894、后两笔 51859602787 都全绿。每周的 PostgreSQL 证据在 `ed137ac90` 上重派一次：搬 1,768,501 行时主循环最长停 0.11 秒、查进度最长 0.12 秒，没有错误；真库整搬的那条用例第一次在 CI 上跑，通过；macOS 那格第一次没分到机器，重新排队后通过。

## 10. AC-10：每个硬门都有会红的反例

- 每个受管的守卫至少有一条反例，没有就红：`architecture/rfc317-guard-negative-fixture:92`；反例被删也红：`architecture/rfc317-guard-negative-fixture:149`。登记今天有 401 行，60 条不变量。
- 语料不会悄悄变空：`architecture/rfc317-guard-negative-fixture:87`，每行写着最少扫多少文件。
- 报告从任意已提交的源码生成，不看工作树：`architecture/rfc376-report:342`、`rfc370-committed-architecture-source:12`。

## 11. AC-11：部署差别只经 profile

- 结构：`architecture/rfc394-deployment-profile:252`、`architecture/rfc394-deployment-profile:454`、`architecture/rfc425-execution-authority-deployment:109`；计数 `deployment-mode-branch-sites` 为 0。
- 行为：`rfc370-v2-execution-authority`（两种部署的执行资格）、`rfc370-restart-continues-*`（重启后接着做，两种部署各一遍）、`rfc725-source-control-operations-parity`（回滚、差异与没有改动的提示，两种引用）。

## 12. AC-13、AC-14：public 合同与门本身

- `public/operations` 的入口与导出逐名相等：`rfc552-public-operations-exemption-lock:123`、`rfc552-public-operations-exemption-lock:130`；没有旧欠账的种类：`rfc552-public-operations-exemption-lock:139`。
- 类型污染 `public-surface-deviations` 为 0；十七个模块各一项的 `unconsumed-public-symbols-*` 都是 0：`rfc480-te-collaboration-public-lock:17`。
- 实测与基线逐条相等：`architecture/rfc376-structural-guards:258`；登记多一条、少一条都报：`architecture/rfc376-structural-guards:264`。
- 每项上限等于实测值：在 `a8372f66f` 上量过，41 项都相等；不为 0 的三项是 `direct-setinterval-sites` 7（都在平台的定时原语里，各有停止）、`node-runs-insert-sites` 1、`names-forwarded-elsewhere` 105（只降不升，归处见 RFC-735 §7）。

## 13. AC-18：逐项核对

**后继**。[plan](./plan.md) §1.2 点名的 270 个后继，逐个对过两件事：RFC 索引里的状态，与 main 上的提交。全部 Done，都有代码提交（有两份的提交标题把编号写作 `RFC334`、`rfc364`）。每个后继在 §1.2 有一行，写着范围、提交、锁与余项。

**必选项**。plan §8 逐项：

| 项 | 由谁完成 | 依据 |
| --- | --- | --- |
| P0 的后继、W2、W3、RFC-287～289 | §1.2 的 P0-A～P0-D、W2-A～W2-D、W3 各行 | 本文 §7 |
| S1～S21 | §1.2 各行，关闭日期在 plan §8 | 它们的退出门就是本文 §2～§6、§8、§12 里的门 |
| W4、W5、W6、W7 余项、W9-C、W9-C2、W9-E | §1.2 各行；最后关闭的是 W4-E8（RFC-732）与 W4-E5（RFC-730、RFC-731） | 各自的 design 与验收 |
| W9-D | RFC-733～RFC-739 | 本文 §8 |
| 虚线边与代码对齐（plan §9.1 第 1 项） | `cb79a727d` | 本文 §2、§8 第 4 行 |
| AC-15 | 各后继的 design | plan §7.1 的场景表 |
| AC-16、AC-17 | `09288b54a`、`ff36f6e19` | [acceptance-ac16-ac17-2026-12-22.md](./acceptance-ac16-ac17-2026-12-22.md)；仍弱的地方在它的 §9 |
| 在途任务、历史行、接口兼容、完整端到端 | — | 本文 §9 |
| 文档与源码一致 | 收口的文档提交 | `docs-code-map:54`、`docs-code-map:73` |

**临时约束**。守卫登记的 401 行全部是长期的：每行指向 60 条不变量里的一条，每条不变量写明出处（`architecture/rfc317-architecture-ledgers:298`）。
临时的一类今天没有行，它的规则还在：写明保护什么、唯一的退役条件、由什么接手；条件满足了还留着就红（`architecture/rfc317-architecture-ledgers:309`）。
本 RFC 自己的迁移例外都已清空：值级循环、跨模块内部引用、对外类型偏差、事务里的外部动作、跨模块的表引用、待迁的单例，六份清单今天都是空的。
别的 RFC 留下的只减不增账本（例如测试里写死引擎的、端到端覆盖的）不在此列，由各自的守卫看着。

**没有关闭、也不在必选范围里的**，各有归处：

| 事项 | 归处 |
| --- | --- |
| 六处收口小修 | [RFC-740](../RFC-740-closed-set-exhaustiveness-and-editor-fixes/proposal.md)（已完成，2026-12-25，`56b7d7de8`；在这份记录写成之后收口） |
| RFC-732 §3 的五件产品事项 | 用户 2026-12-25 按建议定了：要改的归 [RFC-741](../RFC-741-code-matrix-retired-answer/proposal.md)（Draft），其余维持现状（2026-12-28：RFC-741 已完成，`1b910dff5`） |
| 旧 Mission 链的排干与退役 | 顺序已定，第一步之前等用户的生产库数字（plan §9.3） |
| macOS 端到端移出主 CI 的判定、CI 红格的值守 | [RFC-742](../RFC-742-macos-e2e-own-workflow/proposal.md)（写这份记录时是 Draft；2026-12-27 已完成，`c8b5683e0`、`bb9f5e31e`） |
| 前端的落位与接口合同 | [RFC-743](../RFC-743-frontend-layout-and-api-contract/proposal.md)（Draft）（2026-12-30：已完成，`6c9f8961b`） |
| PostgreSQL 上升级过的库旧程序重启后打不开；“一个版本多处改动” | [RFC-744](../RFC-744-postgresql-older-binary-reopen/proposal.md)、[RFC-745](../RFC-745-schema-history-multi-change-command/proposal.md)（Draft）（2026-12-30：RFC-744 已完成，`759fc4a26`；RFC-745 随 `c04fc40f2` 进了 main）（同日：RFC-745 也已完成） |
| 从别的文件转出的名字还有 105 个 | 只减不增，随各文件下一次改动收（RFC-735 design §7） |
| 扇出内链（W8）、扇出的部分失败、循环的跨轮反馈 | 另行批准的可选能力（plan §4.4、§9.3） |
| 触发式的演进 | plan §9.2，随左列的功能立项 |
| `STATE.md` 过长（两万多行），旧条目的归档 | plan §9.1 第 8 项，没有做；不影响产品 |
| 偶发的红与夜跑没分到机器的格子 | [审计待办](../../docs/audit-backlog.md)逐条记着，写明是谁的 |

## 14. 证据弱的地方

不当作已覆盖的，写在这里：

- WebSocket 有 8 种帧没有录到，两个版本没有对照：`clarify.followup.updated`、`distill.done`、`employee-case.changed`、`employee-case.members.changed`、`lifecycle.alert`、`lifecycle.alert.resolved`、`observation.job`、`review.selection_changed`。各由自己的用例看着，`distill.done` 的一例是这一次补上的。
- MCP 有 6 个工具只对照了被拒绝的情形：`confirm_workgroup_dynamic_workflow`、`save_workgroup_dynamic_workflow`、`list_repair_options`、`repair_alert`、`review_graph_limitations`、`set_review_document_selection`。
- 三条用例没有任何作业会自动跑：`rfc395-q1-dto-parity` 的 T18 要一份旧的可执行文件，`rfc716-downgrade-restore.integration` 的两条要一份旧代码，都按设计手动开。后一份的第一条（退回旧版，恢复升级前的那份拷贝）由发布升级夜跑看着，每个 SQLite 组都做一遍；第二条（盘上有本版没收完的恢复操作时，旧版照样能恢复、能启动）没有夜跑看着。
- 托管部署的证据来自镜像、用例与替身；收口的代码没有在真实的 CrewStation 上复查过。
- macOS 的托管机器常常分不到。WebKit 与跨系统端到端在 macOS 上的结果，是同一次运行里重新排队之后才齐的：WebKit 是 51833116559（其中一格第一次分到了机器，却红在 MEM-X8，用例已由 `a8372f66f` 改掉），跨系统端到端是 51833122562，提交都是 `ed137ac90`，不含最后两笔。
- 两份夜跑里有十来条用例第二次才通过。逐条查过首次失败的原文：产品自己的问题已在最后一笔改掉，或等用户定（收口说明 §5.2 第 10 条）；其余登记在[审计待办](../../docs/audit-backlog.md)“`e2e-webkit-nightly` 长期间歇红”，还没有全部修掉。
- 最后一笔提交上的发布升级夜跑 51859868993：Linux 219 组、Windows 16 组全部通过；macOS 没有分到机器，那 16 组以前一次（51837220055，`ed137ac90`）为准。那一类红（“应当是 running，读到 interrupted”）本来就隔几天才出现一次，一次全绿证明不了已经修好；依据是两份互不相干的复现：本机对着真的 v0.16.3 让替身听不见停止信号，旧脚本红成同一句话，新脚本通过；另一个会话在 Linux 容器里不加干预就复现了同一句话，并查到了机制（见 `docs/audit-backlog.md` 的“发布升级夜间”）。