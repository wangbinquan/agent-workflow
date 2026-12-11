# RFC-687 设计：评审派发的用例归位 application

落点：collaboration 的 `application/review/`（用例）、`application/ports/`（会话、运行器、读端口与依赖）、`infrastructure/review/`（会话、运行器、读端口与存储的实现、入口）。
RFC-294 S15 第六批之三。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按整批模拟定稿，§5）

1. **范围**：`review.ts` 在 RFC-685、RFC-686 之后余下的派发一族（`dispatchReviewNode` 与 `pickFreshestReviewRun`、`loadUpstreamPortKind`、`loadPriorRound`、文档版本创建、
   `docVersionRelativePath` 等助手），1,425 行；`review.ts` 删除、不留转出。测试改取 RFC-685 的 `tests/helpers/reviewUseCases.ts`（HEAD 签名的 `dispatchReviewNode(args)`），本批补派发的
   包装；取纯函数 `pickFreshestReviewRun` 的测试直接从 application 取（经助手取会把 `review-rereview-contract-baseline` 从内存池推到应用池，设计门细项 N5）。
   - **不立 domain 文件**（设计门细项 N3）：派发没有可抽的纯规则；`docVersionRelativePath` 调 `platform/content/locations/review#reviewBodyPath`，application 与 domain 都不能取，
     它随文档文件的写入进存储（`ReviewDocumentFiles.write`）。
   - **候选叠在 RFC-689 之上**：RFC-686 已提交（`893a01b4`），RFC-689 验证完毕、实现门进行中，按 686 → 689 → 687 的次序提交；本批的候选建在 RFC-689 的候选上，共有计数按叠加实测。
2. **形状**（设计门按整批模拟定稿）：
   - **原语**（设计门在叠加的 HEAD 上逐笔核对）：快照读是 `databaseSessionFor(db).snapshotRead`；T2、T3、T4 都是 `withTaskExecutionWrite`（即 `databaseSessionFor(db).transaction`；
     SQLite 写争用时重放回调，PostgreSQL 读已提交、不重放）；围栏只在 T2 带 `now: decidedAt`，T3 / T4 不带。运行器 `ReviewDispatchTransactions` 两个成员 `snapshotRead`、`write`，各内联
     转交一次。
   - **读端口** `ReviewDispatchReads`（根句柄，11 个成员，一成员一条 HEAD 语句或一次参与者调用，交回查询本身）：任务上下文、运行、来源端口、评审运行、已消费、运行的端口文档、上一轮的运行 id、
     上一轮的文档、文档、待审文档、最新版本号（唯一有序的读，`ORDER BY … DESC LIMIT 1`）。读成员不在 `.then` 里映射（RFC-688 实现门 N1；变异 M36）。
   - **存储** `ReviewDispatchStore`（根句柄的两条写）：`mintNodeRun`（遗留路径在根句柄上的铸行，HEAD `:887-913`，今天走不到——最新运行缺失或终态都走 RFC-333 分支，逐字随迁，设计门细项 N2；唯一的出入：成员在请求〔含 `nodeRunMintIdentityForSlot` 的 `randomBytes(8)` 随机数〕求值之后才造铸行操作，HEAD 先造——路径走不到、随机数不可观测，实现门细项 2）、
     `insertDocumentVersion`（插入后在根句柄上发一次 RFC-633 提示，同 HEAD `:1249`）。快照会话 `ReviewSourceSnapshotSession`：`current`、`run`。
   - **写事务的会话** `ReviewDispatchSession`（11 个成员）：围栏、四个参与者的取用器（`humanGate()`、`nodeRunState()`、`nodeRunMint()`、`taskTransition()`）、运行、待审文档 id、文档评论、
     释放评论、`supersedePendingDocuments`、`recordConsumed`。
     - **参与者先造、后算实参**（设计门细项 N1）：HEAD 是 `P.createX(tx).method(args)`——先造参与者再求实参；会话成员若自己造参与者，实参会先求值，只在 T3 的
       `startedAt: reuse.startedAt ?? Date.now()`（`:871`）上看得见（黄金看得见，生产看不见）。所以参与者经取用器交回，用例照 HEAD 的写法先取、再调；`recordConsumed` 仍是成员（参与者以 `tx`
       为实参）。
     - **空源刷新的两条写合成一个成员**（设计门 S3）：HEAD 在一个块里先删评论、再把待审文档置为被取代（`:632-643`），之后发一次 RFC-633 提示（`:646`）。RFC-633 账本要求每个登记的写者自己的
       函数体发提示，拆成两个成员要么一个无法登记（守卫红），要么两个都发（提交后多一次 `changed`；变异 M16）。成员 `supersedePendingDocuments(taskId, ids, decidedAt)` 依次删、改、发提示。
   - **锁**：任务键 FIFO 取 RFC-674 的 `createTaskReviewMutationLock()`，在用例入口同步请求（与 HEAD `:227` 同一轮次）。
   - **停门**取 RFC-684 的 `HumanGateParkPort`，**不带时钟**（设计门 S1）：RFC-684 的端口把 `now: number` 定为必填、唯一实现照传 `now: request.now`，而 HEAD 的评审停门（`:799-808`）不传时钟、
     由 task-execution 的 `parkTaskAtHumanGate` 自己取 `Date.now()`（`application/parkTaskAtHumanGate.ts:23`）。端口的 `now` 改为可选，实现只在给了时转交
     （`...(request.now === undefined ? {} : { now: request.now })`）；澄清开轮照旧传 `now`，RFC-684 的守卫锚点 `PARK_CALL`（`rfc684-…-boundary.test.ts:491`）随改。若由派发自己取时钟传入
     （变异 M23），时钟的取用就从 task-execution 挪到了 collaboration，守卫与黄金都抓。实现暂留在 `clarify/roundStore.ts`，评审的存储从那里取（中立文件以后再说，设计门细项 N6）。
   - **命令上下文**照 HEAD 的两处造（设计门 S2，原稿“每次派发造两次”不对）：`:766`（准备之前，准备与收尾共用这一个）与 `loadPriorRound` 里 `:1348`（只在行检查之后：多文档且有上一代）。
     一次派发因此造 0、1 或 2 次（黄金每个引擎 40 次调用里共 20 次）。按原稿写会改变工厂调用（准备与收尾各造一个 M14、在行未知时先造 M44、合成一个 M45），守卫与黄金都抓。
   - **依赖** `{ lock, reads, store, transactions, park, readArtifacts, files, upstreamAgents, reviewArtifactsSelected, commandContext() }`：`readArtifacts` 在读的那一刻按 HEAD 选读者；
     `reviewArtifactsSelected` 是 HEAD `:501` 的 `args.reviewArtifacts !== undefined`（行为看得见，变异 M24；设计门细项 N4）。
   - **入口**（设计门 S5）：运行期机制适配（`collaborationRuntimeMechanics.ts:68`）只延迟一个 import——`infrastructure/review/reviewDispatchEntry.ts#dispatchReviewNodeCommand(input, args)`，
     同步地 `dispatchReviewNode(createReviewDispatchDependencies(input), args)`（RFC-685 实现门 N1）。`taskRepair.ts` 与评审节点执行器不取 `review.ts`，只经 task-execution 的
     `CollaborationRuntimeMechanics.dispatchReviewNode`（`taskRepair.ts:1039`；`humanGateNodeExecution.ts:40-46` → `reviewNodeExecutor.ts:10`），不改。
   - **延迟 import 守载入时机**：`review.ts` 只经延迟 import 载入；入口与四个新模块不进启动的静态闭包（设计门实测：78 个装配文件的闭包 2,997 / 3,015 不变）。进程里第一次派发载入四个新模块，
     而不是 HEAD 的一个 `review.ts`（与 RFC-686 N8 同类，只在时序上可见；设计门细项 N9）。
3. **不变量（实现与守卫都按这个写）**：
   - 每条语句逐字（SQL、绑定值、次序、句柄），不加 `ORDER BY`；
   - 文档版本的创建先写文件、再取 id 与时钟（`:1202`、`:1204-1205`）；
   - 两处自动批准的分支逐字随迁，不合并；遗留路径的根句柄铸行与 `selectionStale ?? false` 的死默认值逐字随迁（N2；后者的变异 M30 是等价变异）；
   - 错误构造点：T2 回调里的 `ConflictError('review-refresh-stale')`（`:621`）与读之后的一个裸 `Error`；11 个派发结果码、16 个返回点原样（RFC-662 按码计）；
   - RFC-633：照 HEAD 的位置与次数发提示——`insertDocumentVersion` 插入之后在根句柄上一次、`supersedePendingDocuments` 在空源刷新的事务里一次；账本键
     `review/reviewDispatchStore.ts#createReviewDispatchStore>insertDocumentVersion: hint` 与 `#createReviewDispatchSession>supersedePendingDocuments: hint`；不给别的写加提示
     （RFC-685 设计门 S1）；
   - application 不取 `PersistenceTables`、实时类型、文件系统与事务原语；不加模块级状态（只有 `'review'` logger；RFC-673）。
4. **文件布局**（设计门定稿）：

   | 文件                                                          | 内容                                                                                            |
   | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
   | `application/review/reviewDispatch.ts`（新）                  | 派发、最新评审运行的挑选、上游端口种类、上一轮、文档版本创建的编排                              |
   | `application/ports/reviewDispatch.ts`（新）                   | 读端口、存储、快照会话、写事务会话、运行器、文档文件、依赖                                      |
   | `infrastructure/review/reviewDispatchStore.ts`（新）          | 读端口、存储、会话、运行器与文档文件的实现（语句逐字，`docVersionRelativePath` 在此）、依赖工厂 |
   | `infrastructure/review/reviewDispatchEntry.ts`（新）          | 运行期机制唯一延迟载入的入口                                                                    |
   | `infrastructure/review.ts`                                    | 删除                                                                                            |
   | `collaborationRuntimeMechanics.ts`                            | 派发改取入口（只延迟它一个）                                                                    |
   | `application/ports/humanGatePark.ts`、`clarify/roundStore.ts` | 停门端口的 `now` 改为可选，实现只在给了时转交（S1）                                             |
   | `.github/workflows/windows-platform.yml`                      | 两处列着 `review.ts` 的路径（`:401`、`:856`）改指新文件（否则 `ci-workflow-path-filters` 红）   |
   | `tests/helpers/reviewUseCases.ts`                             | 补 HEAD 签名的派发包装                                                                          |

## 1. 盘点（调研于 HEAD `d2deb49c`；行号按叠加的 HEAD——RFC-686 与 RFC-689 的候选 `2dbd602`——复核，`review.ts` 1,425 行）

- 入口 `dispatchReviewNode` `:223-228`（体 `:230-1122`，任务锁 `:227`）；调用方 `collaborationRuntimeMechanics.ts:68`（延迟 import）→ task-execution `CollaborationRuntimeMechanics.dispatchReviewNode`
  ← `humanGateNodeExecution.ts:40-46` → `reviewNodeExecutor.ts:10`，与 `taskRepair.ts:1039`；bootstrap 装配不直接取。助手 `pickFreshestReviewRun` `:141-152`、`loadUpstreamPortKind` `:1383-1425`、
  `loadPriorRound` `:1294-1376`、`createDocVersion` `:1172-1274`（文件写 `:1202`、id 与时钟 `:1204-1205`、提示 `:1249`）。
- 事务：快照读 `:333-350`；T2 `:590-742`（409 `:621`、提示 `:646`）；开门（准备 → 停门 → 收尾）`:766-822`；T3 `:859-880`；T4 `:1043-1085`。
- 错误：一个编码的构造点与一个裸 `Error`，11 个派发结果码。RFC-673 无条目。表全属 collaboration。
- RFC-653：叠加的 HEAD 613 / 198 / 79 / 25 / 0，本批之后 615 / 204 / 81 / 25 / 0（设计门实测）。
- 测试：取迁走名字的 22 个测试文件与 `tests/helpers/reviewDecisionGoldens.ts:53`（原稿说 13 个）；锁见 §2。

## 2. 测试策略

- **新守卫** `tests/rfc687-review-dispatch-application-boundary.test.ts`（12 个用例，语料下限 3,000）：落位（`review.ts` 不在、无转出，迁走的名字各只声明一次）；适配与入口（唯一延迟 import、
  入口同步绑定）；静态闭包；分层；读端口 / 存储 / 会话 / 运行器的形状（读成员非 `async`、不 `.then`）；依赖；事务形状（围栏带不带 `now` 的位置、回调内联、409 在回调里）；锁在第一个 await 之前；
  参与者先取后调；准备 → 停门 → 收尾的次序与停门不带时钟；命令上下文的两处；文档版本先写文件后取号；时钟与 id 的个数与位置；错误构造点与结果码；RFC-633 的两个写者键；负对照；guard-manifest 一行。
- **入库黄金** `tests/rfc687-review-dispatch-goldens.test.ts`、助手 `tests/helpers/reviewDispatchGoldens.ts`、夹具 `fixtures/rfc687-review-dispatch-goldens.json`：经运行期机制（带与不带评审产物
  选择）、认领了所有者上下文的评审节点执行器与修复路径 S1 驱动，31 个场景、每个引擎 40 次调用，HEAD 录、候选重放：11 个结果码全覆盖，单文档 / 多文档 / 内联的首开、空源、退回决定、刷新、
  带评论的空源刷新、旧刷新 409（一次性钩子）、待审与等待中的复用、原地创建、两处自动批准、收尾失败、4 个 SQLite 写争用重放；设计门为变异 M43 加场景 D31。按 RFC-681～689 的规矩
  （驱动层时钟读不计、Buffer 先解码再遮蔽、PostgreSQL 的语句流按严格次序比〔派发不发并发语句，用不着多重集合窗口；实现门细项 3〕、连接按根 / 预留 / 事务三类记、竞态钩子在指名的参与者调用上触发、日志级别钉死、录完跑 prettier、
  文档文件写在临时的 app home 里并清理）。
- **行为套件**（两个引擎）：所有 `review*`、修复 / 转移 / 包装 / 性质的生命周期套件、派发的测试、RFC-681～689 的黄金。
- **随改的锁**（设计门 S4 补全；原清单照写推送即红）：
  - typecheck：22 个测试文件与 `tests/helpers/reviewDecisionGoldens.ts:53` 改 import；
  - 早先批次读 `review.ts` 的守卫：RFC-685 守卫 `:786-795`；RFC-686 守卫的落位用例（`:1045-1053`，钉着 `review.ts` 里的 `docVersionRelativePath`）、`mechanicsFindings`（`:935-942`，期望派发
    载入 `review.ts`）与其负对照；RFC-684 的 `PARK_CALL`（S1）；
  - 读或点名 `review.ts` 的锁：`rfc526`（`:85` 路径、`:291-292` 必需的读者、`:405-414` 停门调用点 `[REVIEW,'args']`）、`rfc466:114`、`rfc477:310`、`rfc676:509-511`、`rfc319-task27:207`、
    `rfc395-o2-cross-context-closure:25, :53`；原清单的 `rfc633`、选择语义账本、`rfc395-n-oracle-equivalence`、`rfc476`、`rfc333-human-gate-source-locks`、`rfc370`、`rfc193`、
    `rfc395-a3-site-regressions`、`rfc395-content-boundary`、`review-dispatch-cci`、`rfc493`、`clarify-review-enqueue-distill`、`rfc341` 照原样需要；`rfc149` 不需要（原稿过时：RFC-685 起它读
    `application/review/reviewDecision.ts:140-151`）；
  - 后端测试树之外：`.github/workflows/windows-platform.yml:401, :856`（`ci-workflow-path-filters`）、`packages/shared/tests/rfc317-port-codec-single-source.test.ts:83`（把 `review.ts` 记为编解码例外，
    shared 作业）；
  - 计数：RFC-624 规则 49 → 50（计数词、规则清单与 `toBe`）；RFC-653 下限 613 / 198 / 79 → 615 / 204 / 81；池文件只读池 813 → 814；guard-manifest 485 → 486 与 14 行的行数。
- **PostgreSQL 的推送覆盖**：黄金的 PostgreSQL 半在夜间；`rfc395-a3-sites-b`、`rfc395-af2-daemon-wiring`、`rfc395-n-oracle-equivalence` 在迁移档；池文件改动让推送走完整档（设计门细项 N8）。

## 3. 偏离与余项

- 无偏离。停门端口的 `now` 改为可选是 RFC-684 端口的扩展（向后兼容，澄清开轮照旧传）。
- 余项：两处自动批准分支的合并（逐字随迁，另行处理）；评审、提问与澄清的决定日志仍经会话成员取用 infrastructure 的 `*Tx` 接口（三者一并处理）；停门端口的实现留在 `clarify/roundStore.ts`
  （中立文件以后再说）；遗留路径的根句柄铸行与 `selectionStale` 的死默认值逐字随迁（删掉要改产品语义的说明）。

## 4. RFC-294 演进

S15 第六批之三：评审派发进 application，`review.ts` 删除；collaboration 的评审在 infrastructure 只剩端口实现与入口。S15 的评审一族收口。

## 5. 设计门（2026-12-11；派生只读 subagent，只审功能；在叠加的候选 `2dbd602`〔RFC-686 cand0 + RFC-689 cand0〕上按整批模拟）

- **结论**：通过，无阻断项；5 条应改与 9 条细项已并入 §0–§3（模拟补丁 63 个路径，+7,629 / −588；生产与工作流 8 个文件 +895 / −467）。
  - S1 停门的时钟与 RFC-684 端口冲突：端口的 `now` 改为可选，评审不传（§0.2）；
  - S2 命令上下文“每次派发造两次”不对：照 HEAD 的两处（§0.2）；
  - S3 空源刷新的提示归属不明：两条写合成一个发提示的成员（§0.2、§0.3）；
  - S4 锁清单不全，照写推送即红：typecheck、早先批次的守卫、`rfc526` 等、工作流路径、shared 测试、计数（§2）；
  - S5 布局表缺入口，修复与节点执行器不需要改（§0.2、§0.4）；
  - 细项：参与者先取后调（N1）、两处死代码逐字随迁（N2）、不立 domain 文件（N3）、`reviewArtifactsSelected`（N4）、纯函数测试的取法与池（N5）、停门实现的位置（N6）、行号（N7，§1）、推送档位与
    迁移档（N8）、第一次派发的载入（N9）。
- **对拍**（经公开入口：运行期机制、评审节点执行器、修复路径）：31 个场景、每个引擎 40 次调用，HEAD 录、候选重放 63 / 63，深比较两个引擎 0 差异。SQLite 2,209 条语句、BEGIN / COMMIT / ROLLBACK
  242 / 237 / 5、行 +357 / −43、RFC-633 提示 / 汇 8 / 7（一次被丢弃的重放尝试）、时钟 / id 189 / 39、报错 1、日志 7 行；PostgreSQL 17.12 2,817 条（根 287、事务 2,530）、239 / 238 / 1、
  行 +358 / −43、提示 / 汇 7 / 7、时钟 / id 188 / 39、报错 1、日志 3 行。两个引擎相同：锁请求 / 进入 / 退出 40 / 40 / 40，准备、停门、收尾各 12 次，命令上下文 20 次，文件写 5 次，已提交正文读
  16 次。稳定性：SQLite 10 / 10；两个引擎、`autovacuum_naptime=1s` 下 4 / 4。
- **行为套件**（两个引擎，120 个文件）：候选 1,885 个用例 0 失败；HEAD 119 个文件 1,872 个用例 0 失败（差的是新守卫 12 个与 RFC-687 规则 1 个）。
- **门的计数（叠加的 HEAD → 候选）**：RFC-653 613 / 198 / 79 / 25 / 0 → 615 / 204 / 81 / 25 / 0；RFC-673 235 不变；RFC-662 2,472 不漂移；`architecture-report --gates` 一致（模块分层、
  三个 value-scc、application 直接副作用、`export *`、legacy 0，不可达 4）；RFC-624 规则 49 → 50；guard-manifest 485 → 486；depcheck 5,021 → 5,024 个模块 0 违例；`lint:promises`、tsgo、
  eslint `--max-warnings 0`（57 个 TS 文件）、prettier（62 个文件）无问题；启动静态闭包不变。
- **后端全量**（SQLite、`--isolate --randomize`，提交后的副本）：3,334 个文件、28,732 个用例，28,593 过 / 138 跳 / 1 败——`rfc321`（副本没有 git 历史）；没有重跑。
- **变异**（M01～M45，去掉 M27，44 个）：43 个在推送上被抓，0 个只在夜间被抓，1 个漏（M30，死默认值上的等价变异）。只有守卫抓的：M01、M02（夜间 PostgreSQL 黄金也抓）、M20、M21、M22、
  M35、M36；只有黄金抓的：M28、M29、M34、M42、M43（靠加的 D31）。
- **模拟相对设计的偏离**（已并入上文）：停门的时钟可选；参与者经取用器、空源刷新的两条写合成一个发提示的成员；依赖加 `reviewArtifactsSelected` 与 `readArtifacts`；`docVersionRelativePath` 进存储、
  不立 domain 文件；加入口，修复与节点执行器不改；命令上下文照 HEAD 的两处；纯函数的测试从 application 取；黄金加 D31。

## 6. 集中验证（2026-12-11；提交后的副本：`7b19076eb` 的导出加 RFC-686、RFC-689 的终版再加本批）

- **候选**：设计门补丁 3-way 合到 RFC-689 的 cand1（`acc94db`）上，冲突只在 guard-manifest 的 RFC-686 守卫一行（RFC-686 实现门改过它的行数），取补丁的结构、行数按合并后的文件
  实测（1,567）；池文件同步（只读池 814，不变）；得 `a36b2f9`。RFC-689 实现门补了黄金 Q02h 之后，本批的差异原样重放到 RFC-689 的 cand2（`4e40be3`，即发布的 `85bdff3c`）上，得
  `fccd590`，差异逐行相同（`index` 行除外），tsgo 无问题、manifest 486 行一致。
- **静态**（`a36b2f9`）：tsgo、eslint `--max-warnings 0`（57 个后端 TS 文件，另 shared 的一个测试文件）、prettier（63 个文件）、`lint:promises` 无问题；depcheck 5,024 个模块 0 违例；
  `architecture:report --gates` 退出 0（模块分层、`backend-value-scc`、`context-value-sccs`、application 直接副作用、`export *`、legacy 都是 0，不可达生产文件 4）；shared 的
  `rfc317-port-codec-single-source` 6 / 0。
- **后端全量**（`a36b2f9`；SQLite、`--isolate --randomize`、三路并行，各自的 home 与临时目录）：3,327 个文件、28,733 个用例，28,594 过 / 138 跳 / 1 败——`rfc321` 是副本没有 git 历史；
  真实 home 下无遗留。`fccd590` 与它只差 RFC-689 的黄金场景、守卫标题与助手注释（测试文件，本批不碰），结果沿用。
- **PostgreSQL**（`fccd590`；`r681-pg`，17.12，两个引擎）：本批设计门与 RFC-689 的行为选集之并（232 个文件：评审、派发、提问与澄清的套件，生命周期，HTTP 与 MCP，RFC-681～689 与本批的
  黄金与守卫），3,597 个用例全过（1,298 秒）。
- **黄金重复**（`fccd590`）：SQLite 20 / 20（每次 32 个用例）；两个引擎、`autovacuum_naptime=1s` 下 8 / 8（每次 63 个用例）。

## 7. 实现门（2026-12-11；派生只读 subagent，只审功能；候选 `fccd590`，行为 HEAD `4e40be3`〔即发布的 RFC-689 `85bdff3c`〕）

- **结论**：通过；无阻断、无应改，3 条细项：
  - 1 `windows-platform.yml` 的两处路径清单列了用例与存储，没列入口 `reviewDispatchEntry.ts`——只改入口的提交不会触发 Windows 那一路（它跑 `rfc370-review-explicit-execution-context` 与
    `rfc333-human-gate-source-locks`）。已补（两行，`ci-workflow-path-filters` 只查清单里的文件存在）；
  - 2 遗留铸行“逐字随迁”不完全逐字（§0.2 已注明：成员在请求求值之后造铸行操作；路径走不到）；
  - 3 黄金的 PostgreSQL 语句流按严格次序比，不是多重集合窗口（§2 已改：派发不发并发语句）。
  - 本批之外的观察：RFC-682 黄金的 N01 在夜间共享 PostgreSQL 应用批里少一条语句（17 对 18）——在 HEAD `4e40be3` 上同一单元、同一种子同样失败、单独跑通过，不归本批；
    真实的夜间 run 48836339237（`d3ec50985`）就是这条红。归因与修复另记（RFC-682 的黄金，本会话的产出）。
- **对拍**：在 HEAD 上用候选的黄金助手两个引擎重录，与入库夹具逐字节相同（31 个场景、每个引擎 40 次调用）；完整记录的深比较 HEAD 对候选两个引擎 0 / 31 差异，计数与设计门相同（SQLite
  2,209 条语句、PostgreSQL 2,817 条〔根 287、事务 2,530〕；行 +357 / −43 与 +358 / −43；RFC-633 提示 / 汇 8 / 7 与 7 / 7；时钟 / id 189 / 39 与 188 / 39；报错 1；工厂 / 参与者调用 259 / 280 与
  251 / 271；围栏 16 与 12——差在 SQLite 的四次重放）。两个引擎相同：任务锁请求 / 进入 / 退出 40 / 40 / 40，准备 / 停门 / 收尾各 12，命令上下文 20，`withTaskExecutionWrite` 12，文件写 5、
  已提交正文读 16、产物选择与读 32、上游代理读 31、环境上下文查找 38、发布 12。另加 5 个场景（可复活的失败与中断任务经运行期机制与执行器、同一任务的两个并发派发被锁串行、带评论的多文档刷新经开门
  与产物选择、已取消任务上的执行器）：36 个场景、每个引擎 46 次调用，0 差异。澄清开轮的停门不变（RFC-684 的黄金记着停门的有序键与 `now`，两个引擎原样重放）。
- **门的计数**：RFC-653 613 / 198 / 79 / 25 / 0 → 615 / 204 / 81 / 25 / 0（等于下限）；RFC-662 2,472（1,140 个码）；RFC-673 235；RFC-624 49 → 50；guard-manifest 485 → 486（改过的 14 行与新行的
  行数都等于 `wc -l`）；depcheck 5,021 → 5,024；`architecture-report --gates` 除 SHA 外一致；tsgo（后端与 shared）、eslint、prettier、`lint:promises` 无问题。
- **时序**：启动静态闭包（78 个装配文件）两边相同（严格 2,997、保守 3,015），四个新模块不在其中；动态边只有 `review.ts` → `review/reviewDispatchEntry.ts` 一处变化。热调用两边都在第 9 个微任务轮次请求
  任务锁、中间没有事件循环轮转；冷调用时锁请求都先于并行探针的下一跳（HEAD 3 / 3、候选 3 / 3），即入口载入后没有多出的 await；冷调用到锁的总时长受 I/O 支配（HEAD 2～39 个轮转、候选 7～30），即设计门
  N9 说的只在时序上可见的差别。RFC-633 提示的调用点两边都是 8 个，`review.ts` 的两个照原位进了存储，没有新增。
- **变异**（64 个：设计门的 44 个全部仍适用，另 20 个）：61 个在推送上被抓，0 个只在夜间被抓；余 3 个——M30（死默认值上的等价变异）、N10（走不到的遗留铸行丢了上下文）、N03（“已提交”的收尾结果
  在锁着的派发里实际走不到，HEAD 同样没有测试）。三者在 157 个文件的完整行为清单与 PostgreSQL 黄金上也都活着。
- **黄金的确定性**：ULID 单调、按程序次序编号；墙钟遮蔽；驱动层与日志器的时钟读排除；`[db-slow]` 行丢弃、日志级别钉在 info；SQLite 事务重放的退避固定 100 ms；没有事件泵、RFC-633 汇经 `queueAfterCommit`
  同步触发；PostgreSQL 每表关 autovacuum、堆序与索引序一致，D31 锁住唯一交出次序的地方；钩子、忙标志、序列计数与事实汇在 `finally` 里重置。余险低：时钟与 id 的分类靠栈帧下标 3（在 `--coverage` 下仍成立）；
  `Date.now`、日志写手与 `mock.module` 全局打补丁不恢复——只因文件独立进程跑才安全（池判定器确把用 `mock.module` 的文件排除在池外）；临时路径只遮 POSIX 分隔符（黄金不在 Windows 上跑）。负载 8～9、
  `autovacuum_naptime=1s` 下两个引擎 4 / 4。
- **CI 基础设施**：池文件与判定器同步（只读 814）；守卫在只读池、黄金独立、`review-rereview-contract-baseline` 留在内存池；照运行器自己的函数：核心模式 1 个工作者 5 个单元 1,841 / 0、3 个工作者 10 个单元
  1,841 / 0；夜间模式（全档、PostgreSQL、`--coverage`、12 个单元含 6 个共享 PostgreSQL 应用批）2,571 / 1（即上面 RFC-682 的那一条）；PostgreSQL 推送门 17 个文件 224 / 0。
- **收尾复验**（候选 `1ac7db6` = `fccd590` 加细项 1）：工作流路径相关的 15 个测试文件 193 / 0，prettier 无问题；其余结果沿用（只改了工作流的路径清单）。
