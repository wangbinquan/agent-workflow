# RFC-747 技术设计

产品内容见 [proposal](./proposal.md)，任务见 [plan](./plan.md)。行号以提交 `2b8782964` 为准，没有写目录的路径相对 `packages/backend/src/`。

## 1. 今天：成功与失败从哪里经过

声明的后台作业有 37 个，都在 `bootstrap/daemonLifecycleProgram.ts`：运行期 9 个（`:67-94`）、后台 25 个（`:96-195`，其中 4 个只在托管部署）、每个服务实例都有的 3 个（`:206-224`）。`maintenance` 这一个又在 Worker 里跑 18 个维护作业（`platform/background/maintenanceCatalog.ts:16-85`；另有一个 `humanGateRecovery` 只为读旧记录留着）。

**没有一处能看到每个作业的成败。** 有十一处：

| #   | 位置                                                                                                                                                                                                                                 | 作业                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| 1   | 轮询适配器 `bootstrap/daemonProviderRuntimeHandles.ts:136-143`                                                                                                                                                                       | 16 个                                                                   |
| 2   | `runRounds`，`platform/events/committed/workerDefinitions.ts:55-71`                                                                                                                                                                  | `committed-event-dispatcher`、`human-gate-continuation`                 |
| 3   | `intervalJob`，`modules/run-observability/application/projection/jobs.ts:228-250`                                                                                                                                                    | `observation-backfill`、`-retention`、`-hint-merger`、`-version-poller` |
| 4   | 投影的收取循环，同文件 `:535-623`；它之前还有一段反复重试的起步 `:627-642`                                                                                                                                                           | `observation-projection`                                                |
| 5   | 统计作业，`modules/run-observability/application/statistics/statisticJobs.ts:669-700`                                                                                                                                                | `observation-statistic-jobs`                                            |
| 6   | 托管的三个循环：`modules/task-execution/infrastructure/crewstation/executionSettler.ts:162-173`、同目录 `workspaceCommandReconciliation.ts:16-25`、`modules/source-control/infrastructure/crewstation/workspaceLifecycle.ts:228-243` | 3 个                                                                    |
| 7   | `platform/background/providerBackupScheduler.ts:43-68`                                                                                                                                                                               | `scheduled-backup`                                                      |
| 8   | `modules/source-control/infrastructure/local/repositoryMirrorAutoRefresh.ts:192-209`                                                                                                                                                 | `submodule-refresh`                                                     |
| 9   | `modules/integration/application/mrTerminalControlWorker.ts:65-82`                                                                                                                                                                   | `webhook-terminal-control`                                              |
| 10  | `modules/resource-catalog/application/mcps/runtimeDiagnostics.ts:214-222`                                                                                                                                                            | `mcp-runtime-tests`                                                     |
| 11  | 维护 Worker 的事件 `platform/background/maintenanceService.ts:572-590`；每次运行另有一行 `maintenance_runs`                                                                                                                          | 18 个                                                                   |

成功从来不记；没有一处数“连续几次”。

## 2. 以前的决定

- RFC-379 [design](../RFC-379-daemon-lifecycle-program/design.md) §5 让轮询适配器记 `{lastRunAt, lastSuccessAt, lastError, consecutiveFailures}`，写在句柄里，只管第 1、2 处。
- RFC-735 design §4 第 5 条删掉它：“那份数从来没有人读”。
- RFC-294 design §10.3：“要让人看见后台作业反复失败，是一项产品功能，另立”。本 RFC 就是它。
- RFC-338 D9 在设置页加了“后台维护”卡片，目的同样是“不要求管理员阅读 daemon 日志”。

与它们没有冲突。和 RFC-379 不同的是：计数不放在句柄里（换库时句柄会重建），成功与失败两边都报上来，而且有页面读它。

## 3. 计数

### 3.1 数的是“一件事”

一件事，要么是**整个作业的一轮**，要么是**作业手上的一件**：一个仓库、一个任务、一个合并请求。

只数整轮不够。仓库自动刷新每小时醒一次，每个仓库在自己上一次之后约七小时才到期；两个仓库错开三小时，只有好仓库到期的那一轮就是一轮成功，会把坏仓库的次数清掉。设计门用真的代码模拟了 14 天：坏仓库最多连续 1 次，永远不会被列出来。

`platform/background/jobOutcomes.ts`（平台层，不认识任何业务模块；作业名是类型参数）：

```ts
export interface BackgroundJobOutcomes<Job extends string> {
  /**
   * A round ended, or the job is switched off. The job's own count is dropped, and so is the count of every piece that
   * did not fail since the previous call, except the pieces in `open`: still there, but not tried this time.
   */
  ended(job: Job, open?: readonly string[]): void
  /** The round failed as a whole. The pieces keep their counts. */
  failed(job: Job, error: unknown): void
  /** One piece failed; the round goes on. `piece` is what the administrator reads: an address, a task id. */
  pieceFailed(job: Job, piece: string, error: unknown): void
  /** What a job's own records say about its failures before this start (§3.6, §3.7). It replaces what was counted. */
  seed(job: Job, counted: SeededFailures): void
  /** Every job or piece that failed last time, the longest failing first. */
  failing(): readonly FailingJob<Job>[]
}
```

- 每件事只存五样：次数、第一次与最近一次的时间、最近一次的 `code` 与 `message`。
- 原因由 `recordedFailure(error, 'job-failed')` 给出（`platform/persistence/queryErrorCause.ts:31`）。不用 `errorText`：PostgreSQL 上那是语句的原文，不是出错的原因。超过 2,000 个字符截断。
- 门槛不在这里，在共享包的一个纯函数里（§5.1），页面用它筛。接口给出的是“最近一次失败了的”全部：验收脚本与以后别的读者能看到第一次失败。
- 对象由 `bootstrap/daemonStart.ts` 建一次，交给两次会话装配，做法与登录流程表 `oidcLoginFlows` 相同（`daemonStart.ts:221`、`:297`，`daemonSessionInput.ts:36`）。所以换库重建句柄时计数还在。
- 会话拿到的是这个对象的一层壳，像一道门。门跟着“运行”走，不跟着会话走：每次 `resume` 在起作业之前打开，`pause` 一开始（停机或换库）就关上，关着时报上来的一律不收。被打断的一轮因此不算失败，十一处都不用各自判断。换库没成、原来的会话接着用时（`bootstrap/daemonProviderSession.ts:290-310`、`:334-343`），门重新打开，每个作业重新开始，照样数。
- 门打开时，每个作业从新的一轮记起，次数接着原来的。被打断的那一轮没有报过结束，它记着的“这一轮没做成的件”要是留下来，恢复之后的第一轮就被当成它的后半段：又失败的件少数一次，已经做成的件多列一轮（仓库自动刷新的一轮是一个小时）。
- 范围是“宿主：守护进程启动”（RFC-294 design §10.4），不落库。落库要加表、出新的库版本，而且数据库坏了的时候恰好写不进去。

### 3.2 一轮的结局

| 结局         | 报什么                                                 |
| ------------ | ------------------------------------------------------ |
| 正常结束     | `ended()`；有没轮到的件时带上它们                      |
| 这项功能关着 | `ended()`：计数全部去掉                                |
| 没到时候     | 什么都不报                                             |
| 整轮抛错     | `failed(error)`                                        |
| 某一件没做成 | `pieceFailed(件, error)`，其余照做，最后照旧 `ended()` |

“没到时候”与“关着”必须分开，今天两处把它们混成一个返回值。改后“没到时候”只剩第一处：

- `task-orphan-reconcile` 每分钟醒一次，十分钟干一次活；`isPeriodicReconcileDue` 对“关着”与“没到时候”都答 `false`（`modules/task-execution/application/periodicRounds.ts:39-46`）。它每分钟都读一次配置（`:82-89`）：配置坏了三分钟就会列出来，修好之后的几轮答的是“没到时候”，所以最多十分钟之后才消失；
- `submodule-refresh` 对两者都答 `{refreshed: 0, failed: 0}`（`repositoryMirrorAutoRefresh.ts:93`、`:99`），而且关掉时定时器停了，不会再有下一轮（`:212`）——在 `apply()` 里关掉的那一刻报一次 `ended()`。开着时，每小时这一轮都报 `ended(还在范围内、没到期的仓库)`，没有仓库到期时也报，否则唯一的那个坏仓库删掉之后，要等到重启才消失。

`process-insight` 每两秒一轮，轮内另有一个每小时检查一次的周计划（`modules/run-observability/application/process/insightAnalyses.ts:351-357`）：检查失败是一轮坏、后面全是好的，不会进卡片，照旧写日志（proposal §3）。

### 3.3 十一处各怎么报

- **第 1 处**：适配器本来就有作业的 `id`，直接给它计数对象，别处绑不错名字。`run` 的返回类型改成 `Promise<void | 'not-due' | { open: readonly string[] }>`，另收一个只能报“某一件没做成”的口子；正常返回时适配器报 `ended`，抛错时先报 `failed` 再照旧调用 `onError`。
- **第 2 处**：`runRounds` 加必填的 `onRound: { ended(): void; failed(error: unknown): void }`，原来的 `onError` 照旧。
- **第 3 处**：`intervalJob` 一轮好好结束时报 `ended`，在 `report(error)` 旁报 `failed`。`observation-hint-merger` 今天自己接住每一次失败、照常返回（`modules/run-observability/application/projection/marks.ts:166-222`），循环看不见；改为做完之后把第一个失败交出来。
- **第 4 处**：起步那一段（`jobs.ts:627-642`）失败报 `failed`；收取循环由领头的那一个报 `ended`（它本来就管周期性的标记），任何一个失败都报 `failed`。
- **第 5 处**：只报“取作业”这一步，单个统计作业的失败有自己的状态与页面。
- **第 6 处**：见 §3.4。`executionSettler` 与命令对账的一趟不等上一趟做完，所以一趟的结局只看“读出要做哪些”这一步，每一件在自己做完时各报各的——慢的旧一趟不会清掉新的失败。
- **第 7～10 处**：在现有的 `.catch` 旁报 `failed`，`.then` 报 `ended`。第 9 处的件见 §3.4。
- **第 11 处**：见 §3.6。

各模块拿到的是自己端口声明的小接口（`ended`、`failed`、`pieceFailed` 里用得到的那几个），由装配处绑好作业名。模块里没有“作业名”这个概念，也不依赖 `platform/background`。装配文件只传接口，不加分支（`rfc515-composition-assembly-only` 管着）。

### 3.4 一件件地做的 12 个作业

今天某一件失败只写日志，或什么都不写，这一轮仍算正常。改后那一件单独报，其余各件照做。

| 作业                                      | 今天在哪里被吞掉                                                                                                              | 一件是什么（卡片上写它）                 | 没轮到、但还在的                                                                                                           |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `submodule-refresh`                       | `repositoryMirrorAutoRefresh.ts:135-142`                                                                                      | 仓库的地址（已去掉凭据的 `urlRedacted`） | 还在自动刷新范围内、这一轮没到期、而且上次自动刷新之后没有人手动刷新成功过的仓库。删掉的、30 天没人用的，计数去掉          |
| `webhook-terminal-control`                | 抛错的 `mrTerminalControlWorker.ts:173-185`；任务停不下来的 `:160-167`，不抛错、也没有日志，卡片上写的“它的任务还在跑”就是它  | 合并请求                                 | 还没做成、退避时间没到的。只在手上有计数时才查一次                                                                         |
| `human-gate-continuation`                 | `modules/collaboration/application/humanGateContinuationWorker.ts:53-59`                                                      | 任务                                     | 没有：每一轮都全试                                                                                                         |
| `fusion-reconcile`                        | `modules/knowledge-evolution/application/fusionOrchestration.ts:450-459`                                                      | 融合                                     | 没有                                                                                                                       |
| `resource-limits`                         | 停不下来只写一行调试日志：`modules/task-execution/application/resourceLimitEnforcement.ts:57-63`                              | 任务                                     | 没有                                                                                                                       |
| `task-idle-timeout`                       | 整棵树的失败 `modules/task-execution/application/taskIdleTimeoutReaper.ts:101-108`；停不下来的任务在更里面就被接住 `:163-173` | 任务                                     | 没有                                                                                                                       |
| `task-orphan-reconcile`                   | 判断不了的、子进程还没确认结束的，跳过：`modules/task-execution/infrastructure/local/deadRunReconcile.ts:141`、`:186`         | 任务                                     | 没有                                                                                                                       |
| `workgroup-room-continuation`             | 自己接住全部失败：`modules/task-execution/application/drive/roomContinuation.ts:43-66`                                        | 任务                                     | 还没到重试时间的                                                                                                           |
| `webhook-spool-replay`                    | 连着 5 次收不进来就搁到一边，之后不再提：`modules/integration/application/webhookSpoolReplay.ts:28`、`:72-93`                 | 这一次投递（接入点与时间）               | 排在后面、这一轮没轮到的；**搁到一边的每一轮都算没做成**，直到那个文件被挪回上一层或删掉；卡片上另有一句，不写次数（§5.2） |
| `hosted-execution-settlement`             | `executionSettler.ts:139-143`                                                                                                 | 执行                                     | 正在结算的、这一轮没排上的（一次最多 8 个，`executionSettler.ts:153-159`）                                                 |
| `hosted-workspace-command-reconciliation` | 不写日志：`modules/source-control/infrastructure/crewstation/workspaceCommands.ts:532-544`                                    | 命令                                     | 正在等结果的                                                                                                               |
| `hosted-workspace-lifecycle`              | `workspaceLifecycle.ts:205-211`                                                                                               | 执行归属者                               | 镜像升级被平台拒绝、十分钟内不再试的归属者                                                                                 |

- “停不下来”不用区分“任务刚好自己结束了”与“真的停不下来”：结束了的任务下一轮就不在名单里，计数去掉；真停不下来的才会攒到三次又满一分钟。
- `resource-limits` 今天一个任务的失败会让排在它后面的这一轮都轮不到，顺带改成各做各的。
- **`reconcileRunningFusions` 不能改成抛错。** 它除了作业还有两个调用者：收件箱角标的计数（`fusionOrchestration.ts:446`，经 `fusionViews.ts:32`）与融合列表（`fusionOrchestration.ts:506`）。改为**返回**没做成的清单，那两处不看返回值，行为不变。作业据此报件，并写一行日志。
- `human-gate-continuation` 里另有一件每分钟一次的材料修复（`humanGateContinuationWorker.ts:36-49`），失败时写日志，不算进来：它修的是上一次中断留下的文件，不影响续跑。
- `development-wake` 与 `review-experiments` 今天就是做完各件、再把第一个失败抛出来（`modules/development-automation/application/missionDriver.ts:182-210`、`modules/memory/application/reviewChecks.ts:853-889`），每一轮都全试，不改；只是 `development-wake` 把各个使命的 `error.message` 拼成一句（`:196-207`），在 PostgreSQL 上那是语句，拼之前每条先过 `recordedFailure`。
- `webhook-terminal-control` 在投递的详情里已经写着“需要重试”与最近的错误（`packages/frontend/src/components/webhooks/DeliveriesPanel.tsx:515-597`），但要先知道是哪一次投递；仍算进来，卡片给出链接。
- 有自己页面的不在这张表里：定时任务、记忆提炼、事件中心与投递、数字员工的事项、过程分析、MCP 测试、任务上的自动修复（告警一直开着，熔断后写明“自动恢复已暂停”）、平台恢复请求。

### 3.5 哪些不计数

六个声明的作业不计数，各有理由：

| 作业                             | 理由                                                       |
| -------------------------------- | ---------------------------------------------------------- |
| `task-execution`                 | 任务的驱动，没有“一轮”；任务自己有状态                     |
| `intent-queued-resumption`       | 有事才醒，1 秒后重试，成功之前那次对话的页面上一直显示排队 |
| `after-commit-event-pump`        | 漏掉的由 `committed-event-dispatcher` 补                   |
| `maintenance`                    | 它的 18 个作业各自计数                                     |
| `batch-import-gc`                | 只整理内存里的一张表                                       |
| `observation-statistics-readers` | 自己重启，状态在 `/health`                                 |

这张判断写成 `bootstrap/daemonJobOutcomes.ts` 里的一个 `Record`，键是 `daemonLifecycleProgram.ts` 声明的全部作业名（由那几个常量推出来的类型），值是 `'rounds'`、`'rounds-and-pieces'` 或一句理由。新加的作业不写判断就编译不过。用 `Record` 不用数组：装配里不得另列一份作业清单（RFC-379 的约定）。

### 3.6 维护作业

**数法只有一种。** 维护作业也进 §3.1 的对象：

- 守护进程这边本来就收到 Worker 的每一次 `completed`（`maintenanceService.ts:572-590`，带作业、结局、时间、代码与原因）。`succeeded` 报 `ended`，`failed` 报 `failed`，`deferred` 不报。
- **起步时从记录里读一次**：维护服务启动时，每个作业“最近一次成功之后”的失败次数、起止时间与最近一次的原因，用 `seed` 放进去。写法是先取每个作业最近一次成功的时间，再连上它之后的失败；设计门在一年的行数（约 34 万行）上量过，0.27 秒。只在启动时读这一次。

没有采用的写法：每次刷新都用 `NOT EXISTS` 现算。设计门在同样的表上量过：SQLite 不走设想的索引，一个作业坏了 7 天时一次要 15.6 秒，五分钟一次的作业要 209 秒，而且就在守护进程的主线程上，页面开着每 5 秒一次。

**原因写数据库报的错。** 今天 Worker 把整条错误链拼成一句存进去（`platform/background/maintenanceWorkerRuntime.ts:128-139`、`:429`），PostgreSQL 上开头是语句，2,000 字符截断之后真正的原因可能已经没有了。改为存 `recordedFailure(error, 'job-failed')`，拼起来的那一句只写日志。

**某一件没做成，这一次就算失败。** 八个处理函数今天把它记成“跳过”、只写日志，或什么都不写：

| 作业                   | 位置                                                                                                                                                         | 一件是什么       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| `taskArchive`          | `modules/task-execution/infrastructure/taskArchiveContentCoordinator.ts:924-937`；续做上次留下的认领 `:778-883`（在 `:972` 调用）                            | 任务             |
| `worktreeGc`           | `modules/task-execution/application/taskWorkspacePrune.ts:221-226`、`:370-392`；`modules/source-control/application/workspaceMaintenance.ts:52-58`、`:84-90` | 任务或目录       |
| `workspaceRecovery`    | `modules/task-execution/application/taskWorkspacePrune.ts:411-417`                                                                                           | 任务             |
| `intentScratchGc`      | `modules/intent/application/maintenanceCommands.ts` 的 `sweep`                                                                                               | 临时目录         |
| `pluginGenerationGc`   | `modules/resource-catalog/infrastructure/local/filePluginInstallation.ts:641-686`，连日志都没有                                                              | 插件的旧版本目录 |
| `backupPrune`          | `modules/system-operations/application/backupOperations.ts:349-398`                                                                                          | 备份文件         |
| `hostedObjectRecovery` | `platform/content/infrastructure/hostedObjectPublications.ts:683-745`                                                                                        | 对象             |
| `intentRecovery`       | `platform/atomic-apply/convergence.ts:54-115`：意图的应用、资源包的导入、技能的写入，三种“写到一半被打断”的收尾；没收成的只写日志，记录留在原状态            | 一条写入记录     |

处理函数的结果多一个可选的 `failure: { piece, code, message }`（第一件没做成的；`code` 与 `message` 由 `recordedFailure` 从错误取出。不交错误对象本身：它要经过模块的公开合同，托管部署里还要从任务容器里以 JSON 传出来）；其余各件照做，计数照旧。Worker 在这一次运行的最后一段据此写 `failed`，原因是“件：原因”。`worktreeGc` 分几段跑，前面某一段的失败由 Worker 记到最后一段；中途重启丢掉它，下一次还会再遇到。
“还不到时间的”“正被别人占着的”仍是跳过，不是失败。除 `hostedObjectRecovery` 之外，每一次都把手上的全过一遍，所以不需要按件分开数。`hostedObjectRecovery` 不是：失败的对象要退避（`platform/content/infrastructure/hostedObjectPublications.ts:525-549`，最长 1 小时；这个作业 10 分钟一次），这一次没轮到它也不能算成功；它以状态是 `pending` 或 `releasing`、而且 `attempts > 0` 的行为准，有就是 `failed`。`ready` 的不算：重试过一次才发布成的对象一直带着次数（`:600`）。一次尝试以 `protected` 结束时把 `attempts` 置回 0（`:649-652`），它在等备份过期，不是做不成。所有者清扫失败（`:680-690`）没有行可记，也算这一次没做成。

`intentRecovery` 是实现时核对出来的第八个：它在守护进程启动时跑一次，之后每小时一次；没收成的记录当场放开租约，下一次再接管，所以一直收不成的会每小时失败一次，与前七个同类。意图那一种以前只答“没做完”，原因散在日志里；改为与另外两种一样，把手上的都试过之后抛出第一个错误，记录上写的说明不变。

两处要先改，“其余各件照做”才成立：

- **删目录的函数不抛错**，只返回 `removed: false`（`platform/workspace/local/fsReclaim.ts:42-72`）。五个调用者里四个不看它，一个把它算成跳过（`modules/source-control/infrastructure/nodeWorkspaceMaintenanceFilesystem.ts:45`、`:63`、`:89`、`:157`、`:175`；检视用真的删不掉的目录跑过：四种目录都还在，结果都写着删掉了）。改为看结果：没删掉就是这一件没做成，原因用 `lastError`；任务的工作区没删掉时不结清认领，下一次再试。
- **`taskArchive` 续做上次留下的认领时没有逐件接住**：归档失败的任务留着认领，下一次一开始就在它身上抛错，后面的都轮不到（跑过：第一次归档了好的、跳过坏的；第二、三次都一开始就抛错，后来到期的任务再也没有归档）。那一段也逐件接住，并记下是哪一件。

**“积压”只列在等的。** `readProjection` 的那一段条件从 `pending / deferred / failed` 改成 `pending / deferred`（`modules/system-operations/infrastructure/maintenanceRunStore.ts:348-353`），共享包里 `state` 的枚举去掉 `failed`。50 条的上限因此不会再被旧失败占满。旧卡片上的“{{count}} 项等待或失败”改成“{{count}} 项在等 / {{count}} waiting”（`packages/frontend/src/i18n/zh-CN.ts:9614`、`en-US.ts:2905`）。

- 关掉的作业不列：`walCheckpoint` 的间隔改成 0 时报一次 `ended`，起步时间隔就是 0 的不 `seed` 它；从来不再跑的旧键（`humanGateRecovery`）起步时不读。
- 回滚窗口开着时维护服务不启动（`maintenanceService.ts:353-375`），它的作业这时不跑；换库之前数到的还在卡片上。窗口关上、服务启动时再从记录里读一次，换掉原来的数。

### 3.7 定时备份

失败的备份本来就有记录：单机在 `backups/.attempts/<id>.json`（时间、代码、原因，`modules/system-operations/domain/backupOperation.ts:168-186`），托管在 `hosted_database_backups` 里 `state='failed'` 的行（没有原因）。启动时由 system-operations 给出“最近一次成功之后”`scheduled` 这一类失败了几次、起止时间、最近一次的原因，用同一个 `seed` 放进去。托管的那份没有原因，写“没有记下原因，见守护进程日志”。

其余的作业重启后重新数。多数几分钟内会再出现；`task-orphan-reconcile` 约半小时，`observation-retention` 两三小时，`submodule-refresh` 一天左右（proposal §4 第 6 条）。

## 4. 接口

`GET /api/maintenance/status`（`modules/system-operations/inbound/http/maintenanceRoutes.ts:13-42`）地址与权限不变。`settings:read` 只在管理员的预设里，接口令牌拿不到这一项，所以令牌读不了，与今天相同。回答多一个可选字段，在路由里拼上，做法与 `database` 相同（`:38-39`）：

```json
"failingJobs": [
  { "job": "submodule-refresh", "piece": "https://git.example.com/a/b.git", "failures": 4,
    "firstFailedAt": 1798250000000, "lastFailedAt": 1798325600000,
    "reason": { "code": "job-failed", "message": "authentication failed" } }
]
```

- 一条就是一件事；整轮失败的没有 `piece`。次序：第一次失败最早的在前。最多给 200 条。
- 不带门槛：只失败过一次的也在里面，页面按 §5.1 的函数筛。
- 可选，是为了不带这一项的嵌入方；页面把“没有这个字段”当作“没有”。
- 读的是内存，换库、配置文件读不了时照样答（设计门实测：配置文件写坏时 `GET /api/config` 是 500，这个地址是 200）。
- 数据库读不了或写不进去时答不了，整个设置页都是这样：每个请求都要在数据库里核对登录，并盖上“最近使用”的时间（`modules/identity-access/infrastructure/authPersistence.ts:350-383`；跑过：那张表读不了时是 500，只是盖时间失败、报“磁盘已满”时也是 500）。不在本 RFC 里解决，记进积压（§9）。

## 5. 共享包与页面

### 5.1 共享包

`packages/shared/src/schemas/maintenance.ts`：

- `COUNTED_DAEMON_JOB_KEYS`：§3.5 里计数的作业名（31 个）。它与 `bootstrap` 的那张 `Record` 由类型对齐，多一个少一个都编译不过。
- `FailingJobSchema`、`FAILING_JOB_THRESHOLD = { failures: 3, spanMs: 60_000 }`、`isFailingLongEnough({ failures, firstFailedAt, lastFailedAt })`。
- `MaintenanceStatusSchema` 加 `failingJobs: z.array(FailingJobSchema).optional()`；`backlog[].state` 去掉 `failed`。

### 5.2 页面

新组件 `components/settings/FailingJobsCard.tsx`，放在设置页的壳里：标题与页签之间，不依赖配置查询（`packages/frontend/src/routes/settings.tsx:517` 的 `PageHeader` 之后）。与“后台维护”卡片用同一个查询键，每 5 秒刷新。

- 没有达到门槛的事时不渲染。查询还没回来或出错时也不渲染：出错有各页签自己的提示。
- 一张 `SettingsCard`，里面是紧凑的行，不是一条一个横幅。`NoticeBanner` 自带播报（`components/NoticeBanner.tsx:88-104`），次数每 5 秒一变就会念一遍；行里不放播报区域，只有卡片标题那句“有 N 项一直失败”在 N 变化时播报一次。
- **原因相同的并在一起**：代码托管的地址连不上时，几十个仓库一起失败。代码与原因都相同的两件以上并成一行：“定时任务、事件中心等 12 项”，原因写一次；各自的次数、什么因此停着，在展开之后看。
- 先列 5 行，其余在“展开其余 N 行”后面。
- 原因用 `ClampedText`，时间写绝对时间，用浏览器的时区；设置页已有的那一处（`settings.tsx:1019-1027`）用的是维护排期的时区，不能照抄。
- 搁到一边的 webhook 有自己的一句：平台不再试它，写次数没有意义（每秒加一）。能走到门槛的 webhook 都是搁到一边的（5 次、每秒一次，之后就搁下），所以这个作业的件都用这一句，接口不用多一个字段。

| 键                 | 中文                                                                                                    | English                                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 标题               | 一直失败的后台作业                                                                                      | Background jobs that keep failing                                                                                                                                      |
| 说明               | 只列连续失败 {{count}} 次以上的。作业会按自己的节奏再试，成功一次就从这里消失。完整记录在守护进程日志。 | Only what failed at least {{count}} times in a row. A job tries again at its own pace and leaves this list with its first success. The daemon log has the full record. |
| 一行的标题         | {{job}} · 自 {{since}} 起连续失败 {{count}} 次                                                          | {{job}} · failed {{count}} times in a row since {{since}}                                                                                                              |
| 有件时             | {{job}}（{{piece}}） · 自 {{since}} 起连续失败 {{count}} 次                                             | {{job}} ({{piece}}) · failed {{count}} times in a row since {{since}}                                                                                                  |
| 并在一起           | {{first}}、{{second}} 等 {{count}} 项；正好两项时：{{first}}、{{second}}                                | {{first}}, {{second}} and others, {{count}} in all; exactly two: {{first}} and {{second}}                                                                              |
| 原因               | 最近一次（{{last}}）的原因：{{message}}（{{code}}）                                                     | Last reason ({{last}}): {{message}} ({{code}})                                                                                                                         |
| 展开               | 展开其余 {{count}} 行                                                                                   | Show {{count}} more                                                                                                                                                    |
| 展开合并的一行     | 各自的次数 / 收起                                                                                       | Each one / Hide                                                                                                                                                        |
| 没有原因           | 没有记下原因，见守护进程日志                                                                            | No reason was recorded; see the daemon log                                                                                                                             |
| 播报               | 有 {{count}} 项后台作业一直失败                                                                         | {{count}} background jobs keep failing; one: {{count}} background job keeps failing                                                                                    |
| 搁到一边的 webhook | {{job}}（{{piece}}） · 自 {{since}} 起收不进来，已搁到一边                                              | {{job}} ({{piece}}) · not received since {{since}}, set aside                                                                                                          |
| 同上，说明         | 平台不再自动试它。文件在 webhook-spool/failed/：挪回上一层会重新收，删掉就不再列                        | It is not tried again. The file is in webhook-spool/failed/: move it one level up to have it received again, or delete it to clear this line                           |

作业的名字、什么因此停着、链接：

| 作业                                    | 名字                                                            | 什么因此停着                                                                                                                                                                                                                                                                                                                                                                                                      | 链接                      |
| --------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| task-auto-repair                        | 任务自动修复 / Automatic task repair                            | 已开启的自动修复没有执行 / Repairs you switched on are not applied                                                                                                                                                                                                                                                                                                                                                | 恢复页签                  |
| task-heartbeat-kill                     | 卡死进程的终止 / Ending hung programs                           | 卡死的节点不会被自动结束 / Hung nodes are not ended                                                                                                                                                                                                                                                                                                                                                               | 恢复页签                  |
| task-orphan-reconcile                   | 失联任务的收尾 / Lost task clean-up                             | 进程已经不在的任务仍显示运行中 / Tasks whose program is gone still show as running                                                                                                                                                                                                                                                                                                                                | —                         |
| scheduled-tasks                         | 定时任务 / Scheduled tasks                                      | 到点的定时任务没有启动 / Schedules that are due do not start                                                                                                                                                                                                                                                                                                                                                      | `/scheduled`              |
| workgroup-room-continuation             | 工作组接话 / Workgroup replies                                  | 工作组房间里的新消息没有人接 / New messages in workgroup rooms are not picked up                                                                                                                                                                                                                                                                                                                                  | —                         |
| mcp-runtime-tests                       | MCP 测试的收尾 / MCP test clean-up                              | 结束的 MCP 测试没有收尾 / Finished MCP tests are not tidied up                                                                                                                                                                                                                                                                                                                                                    | `/mcps`                   |
| webhook-terminal-control                | MR 关闭后的停止 / Stopping work of closed MRs                   | MR 已关闭或合并，它的任务还在跑 / Tasks of closed or merged MRs keep running                                                                                                                                                                                                                                                                                                                                      | `/events`（投递页签）     |
| human-gate-continuation                 | 反问与评审之后的续跑 / Continuing after answers and reviews     | 答完的反问、评完的评审没有让任务继续 / Answered questions and finished reviews do not continue their task                                                                                                                                                                                                                                                                                                         | —                         |
| committed-event-dispatcher              | 任务事件的投递 / Task event delivery                            | 任务结束后的通知、清理与统计没有进行 / Notices, clean-up and statistics after a task are not done                                                                                                                                                                                                                                                                                                                 | `/events`                 |
| memory-distill                          | 记忆提炼 / Memory distillation                                  | 新的提炼任务一直等待 / New distillation jobs keep waiting                                                                                                                                                                                                                                                                                                                                                         | 记忆 › 提炼任务           |
| digital-employee-os                     | 数字员工调度 / Digital employee scheduling                      | 所有数字员工停着 / All digital employees stand still                                                                                                                                                                                                                                                                                                                                                              | —                         |
| event-center                            | 事件中心 / Event centre                                         | 事件没有收取，也没有派发 / Events are neither collected nor delivered                                                                                                                                                                                                                                                                                                                                             | `/events`                 |
| webhook-spool-replay                    | Webhook 暂存重放 / Webhook spool replay                         | 切库期间收到的 webhook 还没有处理 / Webhooks received during a database move are not processed                                                                                                                                                                                                                                                                                                                    | —                         |
| fusion-reconcile                        | 记忆融合的收尾 / Finishing memory merges                        | 融合一直显示进行中 / Merges stay in progress                                                                                                                                                                                                                                                                                                                                                                      | 记忆 › 融合               |
| resource-limits                         | 时长与 token 上限 / Time and token limits                       | 超过上限的任务不会被停下 / Tasks over their limit are not stopped                                                                                                                                                                                                                                                                                                                                                 | 限额页签                  |
| task-idle-timeout                       | 不活跃任务的结束 / Ending idle tasks                            | 没人管的任务不会被取消 / Abandoned tasks are not cancelled                                                                                                                                                                                                                                                                                                                                                        | —                         |
| scheduled-backup                        | 定时备份 / Scheduled backup                                     | 没有新的备份 / No new backups are made                                                                                                                                                                                                                                                                                                                                                                            | GC 页签（备份卡片在那里） |
| submodule-refresh                       | 仓库自动刷新 / Repository refresh                               | 本地仓库副本不是最新的；仓库页上“自动刷新”写的是最近一次尝试的时间，失败的也算 / The local copy is out of date. The refresh time on the repositories page is that of the last attempt, failed ones included                                                                                                                                                                                                       | `/repos`                  |
| review-experiments                      | 评审试跑的收取 / Collecting trial reviews                       | 试跑与对比的结果没有更新 / Trial and comparison results are not updated                                                                                                                                                                                                                                                                                                                                           | —                         |
| process-insight                         | 过程度量分析 / Process analysis                                 | 分析一直排队 / Analyses stay queued                                                                                                                                                                                                                                                                                                                                                                               | 观测页                    |
| development-wake                        | 使命唤醒扫描 / Mission wake sweep                               | 等待中的使命没有继续 / Waiting missions do not continue                                                                                                                                                                                                                                                                                                                                                           | —                         |
| observation-projection                  | 运行观测：汇总 / Run statistics: roll-up                        | 观测页的数字不是最新的 / Figures on the observation page are out of date                                                                                                                                                                                                                                                                                                                                          | 观测页                    |
| observation-backfill                    | 运行观测：历史补算 / Run statistics: history                    | 历史数字还没有补齐 / Figures for earlier runs are incomplete                                                                                                                                                                                                                                                                                                                                                      | 观测页                    |
| observation-retention                   | 运行观测：过期清理 / Run statistics: clean-up                   | 过期的统计数据没有删 / Expired statistics are not removed                                                                                                                                                                                                                                                                                                                                                         | 观测页                    |
| observation-statistic-jobs              | 运行观测：大范围统计 / Run statistics: wide queries             | 大范围的统计一直在算 / Wide statistics never finish                                                                                                                                                                                                                                                                                                                                                               | 观测页                    |
| observation-hint-merger                 | 运行观测：变化提示 / Run statistics: change notices             | 观测页要手动刷新 / The observation page has to be reloaded by hand                                                                                                                                                                                                                                                                                                                                                | 观测页                    |
| observation-version-poller              | 运行观测：页面自动更新 / Run statistics: live updates           | 观测页要手动刷新 / The observation page has to be reloaded by hand                                                                                                                                                                                                                                                                                                                                                | 观测页                    |
| hosted-execution-settlement             | 平台执行的结算 / Settling platform runs                         | 交接前的执行没有收尾 / Runs from before the hand-over are not settled                                                                                                                                                                                                                                                                                                                                             | —                         |
| hosted-workspace-command-reconciliation | 工作卷命令的对账 / Reconciling volume commands                  | 交接前的命令没有收尾 / Commands from before the hand-over are not settled                                                                                                                                                                                                                                                                                                                                         | —                         |
| hosted-workspace-lifecycle              | 空闲容器的暂停 / Pausing idle containers                        | 空闲的任务容器还占着额度 / Idle task containers still use quota                                                                                                                                                                                                                                                                                                                                                   | —                         |
| hosted-recovery-requests                | 平台恢复请求 / Platform recovery requests                       | 平台上点的恢复没有执行 / Recoveries asked for on the platform are not done                                                                                                                                                                                                                                                                                                                                        | —                         |
| 18 个维护作业                           | 用已有的名字（`packages/frontend/src/i18n/zh-CN.ts:9630-9650`） | 清理类：过期的数据或文件没有清掉，占用会继续增长 / Expired data or files are not removed and keep taking space。`workspaceRecovery`、`intentRecovery`、`hostedObjectRecovery`：中断的工作没有收尾 / Interrupted work is not finished。`lifecycleInvariants`、`stuckTaskDetector`：任务上的告警没有更新 / Alerts on tasks are not updated。WAL：数据库的日志文件会继续变大 / The database's log file keeps growing | —                         |

页面上的名字表是 `Record<FailingJobKey, …>`，两种语言漏一个都编译不过。`hosted-*` 只有托管部署会出现。

## 6. 落位与目标架构

| 内容                           | 位置                                                          |
| ------------------------------ | ------------------------------------------------------------- |
| 计数对象                       | `platform/background/jobOutcomes.ts`                          |
| 作业名与“计不计数”             | `bootstrap/daemonJobOutcomes.ts`（装配知识）                  |
| 起步时读维护记录、定时备份记录 | `modules/system-operations`（记录是它的）                     |
| 路由                           | `modules/system-operations/inbound/http/maintenanceRoutes.ts` |
| 各模块的报告口                 | 各模块自己的端口                                              |

没有新的跨模块依赖，没有偏离 RFC-294 的地方，没有留下过渡写法。

## 7. 失败模式

| 情形                                                 | 结果                                                                                                |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 某一处只报失败、不报成功                             | 作业好了还一直列着。每个作业都有“先坏后好”的用例                                                    |
| 某一处把没到时候的一轮当成成功                       | 一直失败的作业不出现。§3.2 的两个作业各有用例                                                       |
| 一件事不归作业管了（仓库删了、任务结束了、功能关了） | 下一次 `ended` 时去掉                                                                               |
| 同时失败的件很多                                     | 对象里每个作业最多留 200 件（失败最早的），接口最多 200 条                                          |
| 数据库读不了或写不进去                               | 计数在内存里照样数；整个设置页都打不开，这张卡片也看不到（§4）                                      |
| 换库没成，原来的会话恢复                             | 换一层新壳，接着数                                                                                  |
| 起步时读记录失败                                     | 从零开始数，写一行日志，不挡启动                                                                    |
| 正在换库                                             | 被打断的一轮不计；接口照答（`modules/system-operations/domain/maintenanceControlRequest.ts:15-21`） |
| 维护 Worker 起不来                                   | “后台维护”卡片照旧写“维护 Worker 已降级”；它的作业没有跑，这里不列                                  |
| 两个托管实例                                         | 各数各的，页面由正在提供服务的那个回答；后台作业只有拿着执行权的实例在跑                            |
| 原因很长，或带换行                                   | 截断到 2,000 字符，页面上折起来                                                                     |

## 8. 测试策略

| 用例                                                                                                                                                                | 要抓住的错误                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 计数对象：失败 2 次、成功、失败 2 次 → 2；原因取最近一次；PostgreSQL 的错误取数据库报的话；门槛函数的边界                                                           | “连续”理解错；写成语句原文                                         |
| 计数对象的件：甲坏乙好；甲这一轮没轮到 → 次数不变；甲不在了 → 去掉；整轮失败 → 件的次数不变                                                                         | 错开到期的仓库永远不出现；删掉的仓库一直挂着                       |
| 轮询适配器（假时钟）：抛错、返回、`'not-due'`、带 `open`；停下时壳先关                                                                                              | 没到时候的一轮把失败盖掉；换库算成失败                             |
| 换库重建会话之后计数还在；换库没成、原来的会话恢复之后，失败照数、成功照清                                                                                          | 计数放回句柄里；壳关上之后没有人再打开                             |
| **逐个作业**（31 个）一次“坏的依赖，然后好的”                                                                                                                       | 只报一边，或两边都不报；自己接住失败、谁也看不见（设计门查出三个） |
| §3.4 的 12 个作业：三件里第二件坏 → 第一、三件都做了，那一件的次数加一，别的没有；角标与融合列表在收尾失败时照样打开                                                | 一件失败拖累其余；`reconcileRunningFusions` 抛错弄坏列表           |
| `submodule-refresh`：两个仓库错开三小时，一坏一好，模拟两天 → 坏的列出；删掉它、关掉刷新、手动刷新成功 → 各自去掉。唯一的一个仓库坏了又删掉 → 也去掉                | 设计门的第二条                                                     |
| 八个维护处理函数：一件没做成 → 其余照做，这一次 `failed`，原因里有那一件；用真的删不掉的目录，不用抛错的替身。`worktreeGc` 第一段失败、后面几段成功 → 仍是 `failed` | 只算“跳过”；删不掉也写成删掉了                                     |
| `taskArchive` 连跑两次：第一次有一件归档不了，第二次之前又有一件到期 → 第二次照样归档它                                                                             | 上次留下的认领挡住后面所有的                                       |
| `hostedObjectRecovery`：重试过才发布成的、在等备份过期的不算；退避时间没到的算；所有者清扫失败算                                                                    | 好好的对象永远挂着；失败看不见                                     |
| `webhook-terminal-control`：任务停不下来（不抛错的那条路）也数；webhook 搁到一边 → 一直列着，重启后也在；文件挪回或删掉 → 去掉                                      | 卡片上写的那种情形反而数不到                                       |
| 起步读记录（两种引擎）：失败后成功 → 没有；成功后失败 3 次 → 3 次、起止时间、原因；另一个作业成功 → 不影响；一年的行数 1 秒以内                                     | 作业之间串了；启动卡住                                             |
| “积压”：60 次旧失败之后新的等待仍显示                                                                                                                               | §1 的缺陷                                                          |
| 维护作业的原因（真实 PostgreSQL）：60 个参数的语句失败 → 存的是数据库的话                                                                                           | 截断之后只剩语句                                                   |
| 定时备份：两次失败、重启、再失败 → 3 次                                                                                                                             | 每天一次的作业永远攒不够                                           |
| 类型：声明的作业、计数的作业、共享清单、页面名字表四者一致                                                                                                          | 新作业没有名字                                                     |
| 接口：管理员有这个字段，别的角色 403，换库时、配置文件写坏时照答                                                                                                    | 多了一道数据库读                                                   |
| 页面：没有 → 卡片不在；一条、多条、同因合并、超过 5 行、原因很长、没有这个字段；配置读不出来时仍在；次数变化不播报；两种语言                                        | 旧后端配新页面时报错；读屏每 5 秒念一遍                            |
| 编译好的程序：运行中把配置文件写坏 → 两分钟内“定时任务”出现在设置页最上面，原因是配置读不了；改好 → 消失                                                            | 整条链没有接上                                                     |

**要改的旧用例**（设计门查出，第一稿写的“都不用改”不对）：

- 写着“等待或失败”的 `packages/frontend/tests/rfc338-maintenance-settings.test.tsx:183`。
- 逐字锁着轮询作业成员的 `rfc349-sqlite-daemon-pausable-writers.test.ts:252-265`；锁着观测那句日志的 `rfc633-statistics-bootstrap-bindings.test.ts:265-267`；锁着整份投影与“积压”三种状态的 `rfc359-w8-maintenance-run-store-conformance.test.ts:622`、`:747-806`；锁着失败那一轮整个返回值的 `rfc350-idle-timeout-reaper.test.ts:236`。
- 三处带类型断言的假投影，编译器不会提醒：`rfc359-ac10-maintenance-service-seam.test.ts:111`、`helpers/maintenanceCheckpointBeat.ts:31`、`rfc714-rollback-standby.test.ts:249`。
- 从“积压”里认失败的两处验收装置，改读 `failingJobs`：`scripts/rfc338-maintenance-soak.ts:603-610`、`helpers/rfc349PostgresqlHostedEvidence.ts:1230`。
- 约 30 份用例调用的构造函数多了必填参数。

## 9. 登记与文档

- 新的后端用例进批池清单（`bun run sync:backend-pool`）；新的守卫进 `architecture/guard-manifest.json`。
- `docs/troubleshooting.md` 加一段：作业反复失败在哪里看。
- `docs/audit-backlog.md:6016` 那一条关掉，另记五件不在本 RFC 里的：结束的 `maintenance_runs` 从不删除；仓库刷新失败仍盖“最近刷新”的时间；失败的备份尝试只有命令行列出；搁到一边的 webhook 没有页面可以重新收；数据库写不进去时（例如磁盘满），盖“最近使用”的时间失败会让每个请求都答 500，整个页面打不开。
- 没有新路由、新命令、新的 MCP 工具；没有库版本，升级不用做任何事。

## 10. 设计门

2026-12-25～26，一位只读评审，只审功能，没有看过作者的结论。第一稿的判断是“还不能给用户看”：必须改 2、应该改 9、小项 8。逐条对过源码，全部成立，都已折入：

- 必须改：维护作业的查询会卡住守护进程（§3.6）；取不到的仓库通常永远不会列出（§3.1 改为按件计数）。
- 应该改：漏掉的作业（§3.4 从 5 个变 12 个，§3.6 另加几个维护作业）；三个作业自己接住失败（§3.3、§3.4）；PostgreSQL 上的原因（§3.6）；卡片的位置（§5.2）；“积压”（§3.6）；“关着”与“没到时候”（§3.2）；重启之后（§3.7、proposal §4 第 6 条）；令牌读不了（§4）；要改的旧用例（§8）。
- 没有查到的：PostgreSQL 上没有实跑，页面没有渲染，托管部署只读了源码。实现门要补上。

改完之后，2026-12-26 又请人看了一遍改过的文字（只读；几处用小脚本在 SQLite 上跑过）：应该改 7、小项 7，逐条对过源码，都已折入。改动了做法的：删不掉的目录要看结果（§3.6）；归档续做也逐件接住（§3.6）；壳跟着“运行”走（§3.1）；对象清理按状态认失败（§3.6）；搁到一边的 webhook 单独一句（§5.2）；MR 关闭后任务停不下来的那条路也数（§3.4）；多算一个维护作业（清理插件的旧版本）。改正了一条做不到的承诺：数据库不可用时，卡片看不到（§4、proposal AC-7）。
