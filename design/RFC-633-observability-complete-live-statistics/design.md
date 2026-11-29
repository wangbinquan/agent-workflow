# RFC-633 技术设计：每个单元的统计投影 + 数据库内的全量聚合

- 状态：Draft（与 [proposal](./proposal.md) 一同待批）。
- 依据：本设计阶段的三份只读调研（单元的事实与各数字的聚合方式、变化信号与后台机制、表与保留流程，均以 HEAD `e3fcc938a` 为准），以及一次合成数据的性能实测（§2.3）。下文的 `路径:行` 都指该 HEAD。

## 0. 结论

1. **每个单元的数字算一次、存下来**：沿用 RFC-616 的过程引擎，对单个单元装配事实、算出它的数字，展开成 run-observability 自有的几张“统计投影”表（每个单元一行，加上按环节 / Agent / 模型等切面、按评审与反问轮次、按调用的明细行）。
2. **统计在数据库里做**：页面的每个数字都由 SQL 在投影表上按范围、时间段、“只看”现算，不设单元上限；分位数用数据库排序取精确值（最近秩，与 `domain/statistics.ts:6-10` 相同）。实测在 PostgreSQL 满量（近 90 天 129 万个单元、按切面约 490 万行）下，单个分组查询 0.1～0.45 秒（§2.3）。**不做预聚合、不做分桶近似**：实测表明不需要，且分位数无法由分段结果合并（调研 C §2）。
3. **投影随变化增量更新**：已有的持久事件（任务生命周期、协作）在启动时绑定为投影的持久消费者；没有事件的变化（节点执行、工作组房间、交办的轮次）只会发生在未结束的单元上，由每 5 秒一次的“活跃单元巡检”重算；删除由任务删除事务内的端口同步清理。端到端 10 秒内。
4. **页面实时**：新增 `/ws/observation` 推送“哪些范围变了”，页面开着时自动重新取数；结果按“范围版本”缓存，多人同看只算一次。
5. **自定义周期与按需计算**：统一走“后台统计任务”（表 + 进度 + 取消 + 结果保留 24 小时 + 同可见范围共用）。
6. **升级后回填**：后台从最近的单元往前回填，进度可见，可断点续做；完全落在已回填范围内的时间段才给数字。

## 1. 目标架构对齐（RFC-294）

- **所在 context 与层**：全部新代码在 `modules/run-observability`。
  - 投影的计算与查询编排在 `application/process/`（经端口，不碰表；`rfc616-process-metrics-boundaries.test.ts:126-143`）。
  - 纯计算（展开、行规则、分位数选择）在 `domain/process/`。
  - 表与 SQL 在 `infrastructure/persistence/` 与新的 `infrastructure/statistics/`。
  - HTTP 在 `inbound/http/`。
- **依赖方向不变**：run-observability 仍只依赖 runtime-management（`design/RFC-294…/design.md:144-157`）。
  - 其它 context 的事实继续经 `platform/contracts/processFacts.ts` 的中性合同进来。
  - 变化信号也走同样的路：由 bootstrap 把生产方的持久消费者回调槽绑定到 run-observability 的命令（memory 的先例，`bootstrap/daemonSession.ts:444-461`）。
  - task-execution → run-observability 的边已存在（`tests/architecture/rfc294Target.ts:45,47`），所以任务删除与归档调用 run-observability 的 public 端口是合法的。
- **新增 public 入口**：`public/commands`（投影的“单元已删除”、供 bootstrap 绑定的“单元有变化”），`public/queries`（归档前的“投影是否已定稿”）。只增不改。
- **装配**：生命周期作业、持久消费者、WS 通道全部在 bootstrap 绑定；`modules/run-observability/composition/` 仍只有 `runObservation.ts` 与 `schema.ts`（`rfc616-process-metrics-boundaries.test.ts:232-247`），composition 不写控制流（`rfc515-composition-assembly-only`）。
- **与 RFC-616 的偏离**：RFC-616 选择“按需聚合、不建派生表”（`design/RFC-616-process-metrics/design.md:8`）。本 RFC 新增可重建的派生表（RFC-294 鼓励的可重建读模型，`design.md:41-56`），理由是量级目标；列为偏离 D1（§15）。
- **本 RFC 承担的演进**：把 run-observability 的“按请求现算”改为“投影 + 查询”两层，查询层只读自有表。不留新的 facade，不往 `routes/`、`services/` 加东西。

## 2. 现状、约束与实测

### 2.1 现在一个单元的数字怎么来（调研 A）

- 四种单元：工作流任务、单代理任务、工作组任务、数字员工交办，各自的装配器在 `application/process/kinds/*.ts`。事实来自：
  - task-execution 的 `ProcessTaskFacts`、`ProcessWorkgroupFacts`；
  - collaboration 的 `ProcessGateFacts`；
  - digital-employee 的 `ProcessEmployeeFacts`；
  - run-observability 自己的 `observation_calls`、`observation_operations`。
- 装配结果是 `ProcessUnitFacts` 与 `ProcessUnitNumbers`（`domain/process/unitSummary.ts:37-135`），含：
  - 单元标量：状态、起止、自动时长、用量合计、人工介入、重试等；
  - 集合：按（环节、原因、系统类别、工作组轮次）的执行；调用与模型切片；评审与反问轮次（每轮一行，含参与人）；包装器调用；被调起的子任务；调用到环节的归属。
- 汇总的数字分三类：计数与合计、合计之比、次序统计。次序统计有：
  - 总历时 P50/P90（成功单元）；
  - 执行时长 P50/P90（成功且有执行的单元，在切面内按单元求和）；
  - 人工门等待 P50/P90（轮次）；评审等待 P50/P90；反问答复 P50；
  - 门的处理与响应、每人响应中位数等（`domain/process/measures.ts:240-402,559-633`）。
- 分组的每一行都是完整的一套数字（含分位数）；“只看”与“按…看”可以叠加成两个切面的交集（`domain/process/breakdown.ts:350-417`）。

### 2.2 今天的数字依赖“本次统计”的地方，以及本设计的处理

| 依赖 | 现在 | 本设计 |
| --- | --- | --- |
| 数字员工的一次通过、返工、边界点、工作项名称 | 按本次统计里该员工最新交办的清单（`kinds/employee.ts:264-274,458-475,520-524`） | 按每次交办自己的员工类型版本（用户 2026-11-29 确认）；投影时就算定 |
| 工作流环节名称、包装器嵌套、循环上限、脑图分类 | 本次统计里最新单元的定义（`kinds/workflow.ts:134-162`） | 投影只存节点 id 与原始事实；读取时取“所选范围与时间段里最新开始的单元”的定义快照套用，口径不变 |
| 工作组的人类成员归并 | 没有 `tasks:read:all` 时并成 `member-human`（`kinds/workgroup.ts:330-335`） | 投影存原始成员键；读取时按查看者归并 |
| 被调起的子任务 | 读子任务的实时调用合计（`kinds/taskUnits.ts:412-431`） | 投影存“单元 → 各层后代任务”的关联；读取时按任务 id 聚合 `observation_calls` |
| 是否有用量记录 | 依赖全局最早一次调用的开始时间 `usageSince`（`domain/process/model.ts:323-329`） | 投影存单元开始时间；读取时与 `usageSince` 比较 |
| “已结束”不是终局 | retry / resume 会重开（`packages/shared/src/lifecycle.ts:285-286`） | 重开经生命周期事件触发重算 |

另：调研确认，汇总数字从不使用“此刻”推算的值（进行中的单元不进历时、时间、一次通过、执行时长的样本，`调研 A §4`）。用到“此刻”的只有单元行、按历时排序、单元详情与“最久等了多久”，读取时用 `now − 开始时间` 与投影存下的未关闭区间计算。因此投影里的已结束部分不随时间漂移。

### 2.3 性能实测（设计阶段，合成数据，记录在本 RFC）

环境：本机 10 核 macOS，负载较高；数据常驻内存，偏乐观。

**PostgreSQL 16**（`shared_buffers` 1 GB，`work_mem` 256 MB），一年 520 万个单元（每周 10 万）、50 个能力，近 90 天 1,285,715 个单元：

| 查询（近 90 天） | 耗时 |
| --- | --- |
| 全部单元的合计 | 194～201 ms |
| 成功单元历时的精确 P50 + P90（`percentile_disc`） | 217～230 ms |
| 按能力分组的精确 P50 + P90（50 组） | 76～104 ms |
| 按切面分组的合计 + 精确 P50 / P90（按单元×切面一行，全年 1,978 万行、2.5 GB；近 90 天约 490 万行，30 组） | 415～424 ms |
| 只看一个切面（16.4 万个单元） | 220～243 ms |
| 变化图：91 个日段的计数 + P50 | 122～135 ms |
| 对照：按日分值桶计数 + 桶内精确定位 | 3.3～6.4 秒（慢，弃用） |

**SQLite**（WAL，NORMAL），一年 52 万个单元（每周 1 万），近 90 天 115,701 个成功单元：

| 查询（近 90 天） | 耗时 |
| --- | --- |
| P50（`ORDER BY … LIMIT 1 OFFSET k`） | 8.8 ms |
| P90（同上） | 18.2 ms |
| 按能力分组的 P50 + P90（`ROW_NUMBER` 窗口） | 207 ms |

结论：在投影表上直接做精确聚合，满量下单个查询远低于 2 秒。一个页面的数十个查询并发执行（PostgreSQL 连接池）并加上结果缓存（§8.12），可以达到 §6 的目标。真实行更宽、数据不全在内存，集中验证时用真实形态的夹具复测（plan T23），不达标时的退路见 §16。

### 2.4 变化信号（调研 B）

| 变化 | 现有信号 | 本设计 |
| --- | --- | --- |
| 任务创建、状态转移（含节点批量转移） | 持久的 `task.created.v1`、`task.lifecycle-transitioned.v1`、`task.node-statuses-transitioned.v1`（`task-execution/domain/taskLifecycleCommittedEvent.ts:196-237`） | 新增持久消费者 `observation-projection`，bootstrap 绑定 |
| 评审、反问、提问的各步 | 持久的协作事件（`collaboration/infrastructure/collaborationCommittedEvents.ts:196-224`） | 同上 |
| 调用记账 | run-observability 自己的记账（`application/recordCalls.ts:94-128`） | 模块内钩子 |
| 节点执行的插入与一般状态 CAS、工作组房间、交办的状态与轮次 | 只有进程内 WS 帧，或没有 | 只发生在未结束的单元上：活跃单元巡检（§5.3） |
| 任务删除 | 只有进程内 `task.deleted` 帧（`task-execution/infrastructure/taskDelete.ts:299-309`） | 删除事务内调用 run-observability 的 public 命令（§7.2） |
| 归档 | 无事件；删掉整棵任务树（`taskArchiveContentCoordinator.ts:546-553`） | 归档前查询“投影已定稿”（§7.3） |
| 改价 | 只作用于之后的调用 | 无需处理（价格规则不变） |

持久消费者有两点注意：只有追加事件时在生产方清单里的消费者才收得到（`taskLifecycleCommittedEvent.ts:222-228`）；同一聚合对同一消费者按序投递，一个卡住的会挡住该任务后续的投递（`deliveryPersistence.ts:112-158`）。所以消费者只做“标记待重算”，失败几乎不可能。

## 3. 数据模型

新增九张表，属主均为 run-observability（`defineContribution('run-observability')`），都不建指向其它 context 表的外键（跨 context 外键本就不允许；删除与归档按 §7 处理）。时间一律用毫秒整数。

### 3.1 `observation_units`：每个单元一行

| 列 | 说明 |
| --- | --- |
| `unit_id` PK | 任务 id 或交办 id（与现在单元 id 相同） |
| `unit_kind`、`type`、`subject_id`、`subject_revision`、`owner_user_id`、`origin`、`task_id` | 单元属性。`task_id` 对交办是其宿主任务 |
| `status`、`outcome`、`started_at`、`ended_at`、`limit_canceled` | 状态与时间 |
| `auto_ms`、`lead_ms`、`wait_ms`、`other_ms`、`waits_json` | 已结束单元的时间分解；进行中的为空 |
| `open_wait_since`、`open_wait_kind` | 进行中单元的未关闭等待，读取时推算 |
| 用量合计 | `calls`、`tokens` 与四个类别、`cost_nano`、`incomplete_calls`、`unpriced_calls` |
| 计数 | `runs`、`failed_runs`、`interrupted_runs`、`auto_retries`、`manual_retries`、`recoveries`、`operations`、`interventions`、`gate_rounds_json` |
| `first_pass`、`token_sample` | 判定与样本标志 |
| `extras_json` | 类型特有的附加数字（工作组：轮数、派单、确认；数字员工：返工、阻塞段等），只用于该类型的能力详情 |
| 投影状态 | `fingerprint`、`computed_at`、`final_at` |

索引：
- `(started_at)`、`(type, started_at)`、`(type, subject_id, started_at)`：时间段扫描；
- `(status) WHERE ended_at IS NULL`：活跃单元；
- `(type, subject_id, subject_revision)`：按版本对比；
- `(owner_user_id, started_at)`：按负责人。

### 3.2 `observation_unit_parts`：单元 × 切面一行

键为 `(unit_id, part_kind, part_key)`，`part_kind` ∈ stage / cause / system / agent / model / runtime / member / work-item / failure。

列：
- 冗余的过滤列：`started_at`、`type`、`subject_id`、`status`；
- 该切面内的合计：执行、结束、失败、中断次数，`active_ms`，调用数，四类 token，成本；
- `run_ms_total`：执行时长分位数的样本，即切面内按单元求和；
- 包装器调用、轮次、分片计数；
- 失败码计数，仅 `failure` 切面。

索引：`(part_kind, part_key, started_at)`、`(started_at)`。包装器子树、模型重叠等口径在读取时套用（§8.11）。

### 3.3 `observation_unit_slices`：执行与调用的最细切片

一行一个（单元、环节、原因、系统类别、Agent、运行时、模型、工作组轮次）组合，数字同 §3.2。只用于两个切面叠加（“只看”加“按…看”）时求交集：按单元分组后取分位数。

索引：`(unit_id)`、`(started_at)`。

### 3.4 `observation_unit_rounds` 与 3.5 `observation_round_people`

**`observation_unit_rounds`**：人工门每轮一行。
- 列：所属单元、环节与相关环节、门的类型、实例键、序号、是否作废、是否继承（子任务 id）、开启与关闭时间、结果、决定人；
- 18 个计数（`processFacts.ts:351-369`）；
- 派生的等待、处理、响应、返工值；
- 脑图节点与分类。

**`observation_round_people`**：每轮每人一行，含意见数、答复数、该人的响应时长，用于“按处理人看”。

索引：`(started_at)`、`(kind, closed_at)`、`(closed_at) WHERE closed_at IS NULL`（未关闭轮次，“当前”用）。

### 3.6 `observation_unit_links`

`(unit_id, descendant_task_id, stage_key)`：被调起的各层后代，用于“被调起的任务”的去重与合计。

### 3.7 `observation_call_places`

`(call_id) PK → unit_id, stage_key, attempt`：调用表按环节过滤与显示“第几次执行”。

### 3.8 `observation_statistic_jobs`：后台统计任务

| 列 | 说明 |
| --- | --- |
| `job_id` PK | |
| `share_key` | 范围 + 时间段 + 过滤 + 可见范围类别，即“全部可见”或用户 id |
| `request_json`、`state` | 状态：pending / running / done / failed / canceled |
| `progress_done`、`progress_total` | 进度 |
| `result_json`、`versions_json` | 结果，以及计算时各相关范围的版本 |
| `created_by`、`created_at`、`started_at`、`finished_at`、`expires_at`、`error` | |

索引：`(share_key, state)`、`(expires_at)`。

### 3.9 `observation_projection_state`：键值

回填游标、已覆盖的最早开始时间 `covered_from`、回填进度、各范围的版本号快照（重启后恢复）、最近一次巡检时间。

### 3.10 量级估算

**PostgreSQL 满量一年**：

| 表 | 行数 |
| --- | --- |
| units | 520 万 |
| parts | 约 2,000 万（实测 2.5 GB） |
| slices | 约 3,000 万 |
| rounds | 约 1,000 万 |
| round people | 约 1,500 万 |
| links、call places | 各数百万至 2,000 万 |

合计约 10～15 GB。SQLite 为其十分之一。

## 4. 每个单元的数字怎么算（投影）

1. 入口为 `projectUnits(unitIds)`（application）。
   - 按单元类型把 id 分组，用现有的事实端口分批装配，每批不超过 `PROCESS_FACT_ID_BATCH = 500`。复用 `kinds/*.ts` 的装配器与 `unitNumbers()`，只改上下文依赖：
     - 数字员工按交办自己的类型版本取清单；
     - 工作流不再在装配时套用“最新定义”，保留节点 id；
     - 工作组保留原始成员键。
   - 装配结果交给纯函数 `flattenUnit()`（domain），展开成 §3 各表的行。
   - 对比 `fingerprint`，未变的单元不写。
2. 写入：每个变了的单元，在一个事务里删去它在 §3.1～3.7 的旧行，再批量插入新行（`insertInBatches`，`platform/persistence/batchInsert.ts:43-63`）。一批多个单元合成一个事务，每批不超过 200 个单元。
   - 提交后，推进受影响范围的版本号：全部、该类型、该能力。
   - 之后经端口 `ObservationChangeNotifier` 通知，bootstrap 把它绑到 WS。
3. 定稿：单元离开活跃集合后，再算一次并写 `final_at`。
   - 之后 15 分钟内仍在巡检里，用来接住迟到的计量回执与调用收尾。
   - 15 分钟后不再巡检，只由事件触发重算（重开、门的决定等）。
4. 被删除的单元：装配端口查不到该 id 时，删去它的投影行。

## 5. 增量维护

### 5.1 待重算集合

进程内一个待重算集合，元素是单元 id 与触发原因。来源：

| 来源 | 内容 |
| --- | --- |
| 持久消费者 `observation-projection` | 生命周期事件里的任务 id，协作事件门引用里的任务 id。交办的宿主任务映射回交办，经事实端口按宿主任务查交办 |
| 调用记账钩子 | 调用所属任务，在模块内 |
| 活跃单元巡检 | 每 5 秒一次 |
| 启动时 | 全部活跃单元，以及最近 15 分钟内结束的单元 |

持久消费者的回调只把 id 放进集合就返回成功，保证不阻塞投递。daemon 重启时集合丢失没有关系：启动巡检会补上活跃单元；已结束单元的最后一次变化，其事件投递是持久的，未被接收的会重投。

### 5.2 投影作业 `observation-projection`

- 一个生命周期轮询作业，按 `daemonProviderRuntimeHandles.ts:130-190` 的模式：顺序 tick，可中止。
- 每 1 秒取出待重算集合里的单元，每批最多 200 个，执行 §4。
- 在托管部署（RFC-370）里只在持有执行权的实例上运行，同其它后台作业。
- SQLite 为同步连接：每个 tick 的写事务限制在约 50 ms 内（按单元数切分），tick 之间让出事件循环。

### 5.3 活跃单元巡检

每 5 秒，经事实端口分页取出全部未结束的任务与交办，即现有的 `activeRows` / `activeCases`，去掉其 500 个的上限、改为游标分页。全部放进待重算集合。

活跃单元数受并发数约束：每周 10 万个任务约数百个，每周 1 万个约数十个。重算一个活跃单元约十几次读，分批装配后每次巡检的成本有界。上一轮的活跃集合里本轮不在的单元，放进集合做定稿。

### 5.4 延迟预算

| 环节 | 最长 |
| --- | --- |
| 巡检间隔 | 5 秒 |
| 投影 tick | 1 秒 |
| 一批重算与写入 | ≤ 2 秒 |
| WS 推送与合并 | 1 秒 |
| 页面重取 | ≤ 1 秒 |
| 合计 | ≤ 10 秒 |

有事件的变化不等巡检，约 2～4 秒。投影作业落后超过 30 秒时，页面显示“统计延迟”（§12）。

## 6. 回填

- **作业**：`observation-backfill`，生命周期轮询作业。在投影作业空闲时运行，同一时刻只回填一批。
- **顺序**：按开始时间从新到旧，经事实端口的“按开始时间倒序、游标分页”的单元列表取 id。现有的 `windowRows` 改为可分页、不设上限。每批 200 个单元，执行 §4。
- **游标与覆盖范围**：写入 `observation_projection_state`。`covered_from` 是“这个时刻之后开始的单元已全部投影”。
- **时间段的可用性**：
  - 时间段完全在 `[covered_from, 现在]` 内：照常给数字。
  - 否则：时间段在 `covered_from` 之前的部分显示“历史统计建立中 x%”，不给数字。
- **进度**：已投影数 / 待投影总数。总数在回填开始时经端口计数得到，之后新开始的单元由增量维护覆盖。
- **断点续做**：重启后从游标继续。已投影的单元由 `fingerprint` 跳过。
- **范围**：回填到 366 天前为止。升级前已经归档的任务不在数据库里，不在统计里，与现在相同（调研 C §4）。
- **预估**：沿用 RFC-630 实测的装配速度（2,000 个单元约 280 ms，含汇总），加上写入。
  - PostgreSQL 520 万个单元约 1～2 小时。
  - SQLite 52 万个约 20～40 分钟（主线程节流）。
  - 集中验证时实测（plan T23），proposal §10 第 2 项的目标按实测确认。

## 7. 保留、删除与归档

### 7.1 保留期

每日作业 `observation-retention`：分批删去开始时间早于 `now − 366 天` 的单元及其所有行。每批按 `deleteByCandidates` 上限 5,000 行（`capabilities.ts:55-68`）。

### 7.2 删除

- **端口**：task-execution 在 `application/ports` 新增 `TaskDeletionObservationPort`，同 `TaskDeletionCollaborationPort` 的模式（`application/ports/taskDeletionCollaboration.ts:1-17`）。
  - 在删除事务里，对整棵被删子树的任务 id 调用。
  - bootstrap 把它绑到 run-observability 的 public 命令 `forgetUnits`，同事务删去这些单元的投影行。
- **启动时的删除恢复路径**（`taskDeleteRecovery.ts:249`）同样调用。
- **交办**：未发现硬删除交办的路径（调研 C 未确认项）。若存在，按同样方式接入。
- **兜底**：每日作业对 366 天内的单元 id，分批经端口核对是否仍存在，删去已不存在的。

### 7.3 归档

- 归档会删掉任务的事实（调研 C §4），投影行不在被删之列，归档后照常计入（用户决定）。
- 为保证归档前投影已定稿：task-execution 的归档在挑选候选时，经 run-observability 的 public 查询 `unfinalizedUnits(ids)` 排除投影还没定稿的任务，留到下一轮归档。
- 归档在维护 Worker 里运行：在 Worker 图里装配一个只读该查询的 run-observability 持久化适配器。它只读 `observation_units.final_at`，不需要事实端口。

## 8. 查询层

### 8.1 原则

- 每个响应由一组 SQL 在投影表上算出，按范围、时间段、“只看”、可见范围过滤，没有单元数上限。
- 合计在 SQL 里求；比率在 TypeScript 里由合计得出，沿用 `observationMetricValue`（`packages/shared/src/schemas/observability.ts:799-930`）。
- 分位数用新的方言能力取精确值。
- 一页的查询经连接池并发执行（PostgreSQL），SQLite 顺序执行。

### 8.2 新的方言能力 `orderedRank`

加在 `platform/persistence/capabilities.ts`，两种引擎各有实现与用例（`capabilities.ts:11-15` 的规定）：
- **PostgreSQL**：`percentile_disc(ARRAY[…]) WITHIN GROUP (ORDER BY v)`。它取累计分布 ≥ p 的最小值，即秩 ⌈p·n⌉，与现在的最近秩相同。
- **SQLite**：`ROW_NUMBER() OVER (PARTITION BY … ORDER BY v)` 加计数，取秩 ⌈p·n⌉。单组时用 `ORDER BY v LIMIT 1 OFFSET k-1`。
- **分组**：两者都支持按分组列求每组的分位数。
- **守卫**：`rfc359-w5-t20-dialect-completeness` 的禁用清单不受影响，方言结构只在渲染器里。

### 8.3 样本的过滤规则

把 `domain/process/measures.ts:240-402` 的每个样本集合写成 SQL 过滤，逐项对照，在 domain 里集中为一张表：

| 样本 | 过滤 |
| --- | --- |
| 历时 | 成功的单元 |
| 时间分解 | 成功且有自动时长的 |
| 每单元用量 | 已结束且有用量记录的（`started_at ≥ usageSince`） |
| 人工介入 | 已结束的 |
| 执行时长 P50/P90 | 成功且在该切面内有执行的单元，切面内求和 |
| 人工门等待 | 本单元自己的、已关闭、未作废的轮次，单元状态不限 |
| 评审首轮 | 序号 1 的评审轮 |

每条规则都有用例对照旧算法（§14）。

### 8.4 汇总 `/api/observability/summary`

响应形状不变（`observability.ts:1149-1168`）。

- **数字与状态计数**：units 表一次扫描求合计；分位数每个样本一次 `orderedRank`。
- **变化图**：按查看者时区对齐的时间段（`observability.ts:320-355`），用 `(started_at + tzOffset) / 段长` 分组求合计与 P50。
- **分组**：
  - 单元属性（类型、能力、来源、负责人、版本）在 units 表上分组；
  - 切面在 parts 表上按 `part_key` 分组；
  - 两个切面叠加时用 slices 表，先按单元汇总再分组。
  - 分组行全部返回，不再截成 200 行与“其他”。
  - 页面分页显示（§11）。
- **门的细项、按门、按处理人**：在 rounds 与 people 表上算。
- **提升点**：
  - 能力范围：由该能力的汇总给出。
  - 全部或类型范围：对单元数 ≥ 5 的能力，用按能力分组的查询一次算出所需的数字，再沿用 `hints.ts` 的挑选。
- **对比**：
  - “上一期”是同一组查询换时间段；
  - “按版本”是按 `subject_revision` 拆分。

### 8.5 明细 `/api/observability/units`

- 在 units 表上过滤：状态、来源、负责人、名称或 id 的子串（`caseInsensitiveLike`）。
- 排序：开始、历时、成本、人工介入。进行中单元的历时为 `now − started_at`，作为排序表达式。
- 分页：游标，行值比较 `(sort, unit_id) < (?, ?)`（`taskListPage/query.ts:398-407` 的教训）；同时给出总数。
- 运行中、等人处理、已中断三个状态不受时间段限制，同样分页，不设 500 个上限。

### 8.6 当前 `/api/observability/live`

- 活跃单元的计数与分页列表来自 units 表。
- 最久等待与未关闭轮次来自 rounds 表，按开启时间分页。
- 告警：system-operations 的告警端口去掉 500 / 50 的上限，改为计数加游标分页。告警仍由 system-operations 持有，经现有事实合同读取。

### 8.7 调用表 `/api/observability/calls`、`/units/:type/:unitId/calls`

`observation_calls` 联 `observation_call_places`，按范围、“只看”的环节、时间段过滤，游标分页；合计用同一组过滤的 SQL 求和。去掉 5,000 / 2,000 条上限。

### 8.8 范围、实际消耗

- `/scopes`：类型与能力的计数、最近的单元、各版本的计数，都在 units 表上用 SQL 求，不设上限。
- `/actual`：去掉 `ACTUAL_TASK_BUDGET = 20,000`（`application/process/actualSpend.ts:78`），直接对 `observation_calls` 求和。

### 8.9 可见范围

- **能看全部**（`tasks:read:all`）：直接查投影表。
- **只能看部分**：
  1. 先经事实端口取得“该查看者在此时间段里能看到的单元 id”，规则不变：任务看负责人或协作者，交办看负责人或成员（`task-execution/infrastructure/taskAuthorization.ts:125-135`，`digital-employee/infrastructure/processEmployeeFacts.ts:159-172`）。
  2. 再按 id 分块过滤投影表求合计。
  3. 分位数取这些单元的样本值，在内存里按最近秩选取。
- **耗时**：可见单元数超过阈值（PostgreSQL 20 万、SQLite 2 万，集中验证时校准）时，走后台统计任务并显示进度（§9）。阈值以内直接返回。
- **平台调用**：与现在相同（`scopeLoader.ts:281-283`）。

### 8.10 查看者相关的展示

沿用现有逻辑，在读取时套用：负责人、决定人、处理人、操作人的置空，身份信息，负责人过滤只对 `tasks:read:all` 开放，人类成员归并（`调研 A §5`）。

### 8.11 读取时套用的定义

工作流的环节名称、包装器嵌套（子树的环节键集合）、循环上限、脑图分类，取所选范围与时间段里最新开始的单元。它的定义快照经现有的 `ProcessTaskFacts` 读取，现在就是这样做的。读取时按它生成环节目录，用于名称、子树过滤与循环触顶率。

### 8.12 结果缓存

进程内 LRU，256 项。键是请求的规范化参数、查看者类别，以及所涉范围的版本号。版本一变，旧项自然失效。多个查看者同看一个视图时，一次变化只重算一次。

## 9. 后台统计任务（自定义周期与按需计算）

**接口**：
- `POST /api/observability/jobs`：参数同 summary / units / calls 的查询参数。
  - 先按 `share_key` 查找。有进行中的就复用。有已完成且未过期的就直接返回；若它的范围版本已落后，标“统计之后有新变化”。都没有时才新建。
- `GET /api/observability/jobs/:id`：状态、进度、结果。
- `DELETE /api/observability/jobs/:id`：取消。

**执行**：
- 生命周期轮询作业 `observation-statistic-jobs`，同时最多运行 2 个任务。
- 一个任务把要做的查询列成步骤（汇总的各组、各分组；只能看部分时先分块取可见 id），逐步执行并更新 `progress_done / progress_total`。
- 每一步之间检查是否已取消。

**结果**：存 `result_json`，保留 24 小时（proposal §10 第 1 项），每日清理过期的。

**何时用**：
- 自定义时间段：始终用。小的几乎瞬时完成，页面直接显示结果。
- 只能看部分的查看者：超过 §8.9 的阈值时用。
- 固定周期的“能看全部”查看者不用，直接查（§8）。

**推送**：任务状态与进度经 `/ws/observation` 推送（§10），断线时退回每 2 秒轮询。

## 10. 推送 `/ws/observation`

- **通道**：新增一个 WS 通道。路径与帧的 schema 在 `packages/shared/src/schemas/ws.ts`（`:553-578` 的路径清单与互锁测试）。门禁与 `tasks-list` 相同，要求能查看运行观测（`ws/registry.ts:617-667` 的模式）。
- **帧**：

| 帧 | 内容 |
| --- | --- |
| `observation.changed` | `{ versions: { all, types: {…}, capabilities: {…} }, at }`，每秒最多一帧，合并期间的变化 |
| `observation.job` | `{ id, state, done, total }` |
| `observation.backfill` | `{ done, total, coveredFrom }` |

  帧里只有范围与版本，不带单元数据；可见范围在取数时判定。
- **前端**：在 `hooks/useWsInvalidation.ts` 的规则表里加一条规则：`observation.changed` 使对应范围的 summary / units / calls / live 查询失效，沿用 1 秒合并与 `reconcileOnOpen`。重取时时间段的终点移到此刻。
- **取代定格**：这取代 RFC-630 §5.9 的“定格同一批”（`components/observability/observationQueries.ts:4-9`）。下钻时用进入那一刻的最新数据。

## 11. 前端

- 时间行旁显示“实时 · 更新于 hh:mm:ss”。投影落后超过 30 秒时显示“统计延迟”。
- **自定义时间段**：应用后创建统计任务，显示进度条、取消按钮。完成后显示结果并注明“统计于 hh:mm”；结果落后时提示“统计之后有新变化”，带“重新统计”按钮。离开再回来时按 `share_key` 找回。
- **回填**：页面顶部显示“历史统计建立中 x%”。不在覆盖范围内的时间段显示空状态与说明（`<EmptyState>`）。
- **分页**：明细、调用表、“当前”列表、分组表、告警都用现有的 `Pagination` 组件与 `usePagedList`（`hooks/usePagedList.ts:24`）。
- **删去的说明**：“搜索与排序覆盖的是统计到的最近 N 个”“超出上限，只列出最近的 N 个”“选择范围时列出的个数只统计了最近的 N 个……”“这段时间里有调用的任务太多，只统计了其中一部分”等不再成立的文字，以及 `observation.records.units.considered`、`.truncated`、`partial` 等键与 `OBSERVATION_*_LIMIT` 常量（保留分页大小）。
- **进度条**：没有公共组件。把 `components/settings/DatabaseMigrationSection.tsx` 里 `role="progressbar"` 的实现抽成公共的 `components/ProgressBar.tsx`（i18n 键、`.progress-bar` 命名空间样式、单测），两处共用。

## 12. 失败模式

| 情况 | 处理 |
| --- | --- |
| 投影作业落后或卡住 | `observation_projection_state` 记最近一次完成 tick 的时间；落后 30 秒以上时页面显示“统计延迟”，`/api/health` 的运行观测项给出告警 |
| 持久消费者投递死信 | 消费者只做标记，几乎不会失败；兜底是活跃巡检与每日核对 |
| 回填中断 | 游标续做；`fingerprint` 去重 |
| 装配某个单元抛错 | 记错误、跳过该单元，下一轮重试；连续失败计入告警，不阻塞其它单元 |
| 统计任务失败或 daemon 重启 | 状态记为失败，页面可重试；重启时把运行中的标为失败（同 `insightAnalyses` 的做法） |
| WS 断线 | 统计任务退回轮询；变化通知退回 30 秒刷新 |
| 查询超时 | 沿用数据库的语句超时；超时的固定周期请求改走统计任务并显示进度 |

## 13. 迁移与发布

- **结构版本**：九张新表各一个 epoch-2 结构历史版本，即 `db/schema-history/epoch2/0015`～`0023`；每版本只能加一张表（`platform/persistence/schema/history/edgeDiff.ts:149`）。每个版本含：
  - 契约、SQLite 计划、PostgreSQL 计划；
  - PostgreSQL 15～18 的四份目录，由 `scripts/schema-history.ts --append add-table`、`--catalog`、`--check` 生成。
- **同步提交**：
  - `bootstrap/targetSchemaRoster.json`；
  - 发布升级的种子 `tests/fixtures/release-upgrade/seeds/epoch2/00NN.json`（手写的业务行，`historyExpectations: []`）；
  - 独立手写的 `mapping-oracle.json` 条目，可重建表注明 `rebuildMeaning`（RFC-602 先例）；
  - `activeTableCount`：`tests/backup.test.ts:173` 与 `tests/rfc349-postgresql-provider-backup.test.ts:232` 由 246 改为 255；
  - `rfc371-v2-observation-boundaries.test.ts:116-123`、`rfc616-process-metrics-boundaries.test.ts:28-34` 的自有表集合。
- **桥接用例的时间**：每个结构版本约给 `rfc401-epoch2-history-bridge` 的整链用例加 0.4 秒（`design/RFC-616-process-metrics/plan.md:283`），加九个版本会超过 5 秒上限。
  - 先在集中验证里实测当前耗时（RFC-615 已去掉一部分重复计算）。
  - 仍超时，就把该用例按版本分段断言，判据不放宽。
- **CI**：改动触及这些路径，CI 走 full 档（`scripts/ci/classify-ci-changes.ts:62-82`）。
- **升级**：新表在升级后为空，启动后由回填填充（§6），不在升级流程里计算，不延长升级窗口。

## 14. 测试策略

1. **口径对照（AC-2）**：在不超过 2,000 个单元的夹具上，随机抽取以下组合，新查询层的结果必须与旧的内存算法逐项相等（数字、分位数、分组行、变化图点）：
   - 范围：全部、类型、能力；
   - 关注面；
   - 时间段；
   - “只看”与“按…看”的组合；
   - 可见范围：能看全部与只能看部分。

   旧算法保留为测试里的对照实现。数字员工按交办自身版本判定的几项，对照一个按自身版本装配的独立实现。两种数据库都跑。
2. **展开**：`flattenUnit()` 的纯函数用例，覆盖四种单元、全部切面、未关闭区间与类型附加数字。
3. **增量维护**：
   - 每类变化（生命周期事件、协作事件、调用记账、活跃巡检发现的节点执行、工作组派单、交办轮次）之后，投影与页面在预算内更新；
   - 定稿与 15 分钟宽限；
   - 重开后重算；
   - 删除同事务清理；
   - 归档前未定稿的排除；
   - 持久消费者的重复投递是幂等的。
4. **回填**：从新到旧、覆盖范围的可用性判定、重启续做、366 天截止、进度。
5. **保留**：超过 366 天的清理，以及选到更早时间段时的说明。
6. **统计任务**：创建与复用（`share_key`）、进度、取消、结果过期、版本落后提示、重启后的失败标记、只能看部分的阈值切换。
7. **无上限**：超过旧上限的夹具上，分组行数、明细与调用表能翻到最后一页、“当前”与告警全部可见。
8. **方言能力**：`orderedRank` 在两种引擎上与内存最近秩逐项相等，包括空集、单值、重复值、分组。
9. **推送与前端**：WS 帧 schema 与门禁；规则表的失效映射；页面的实时更新、进度条、恢复、空状态、分页，以及删去的文字不再出现（源码文本断言）；公共 `ProgressBar` 的单测与两处复用。
10. **规模**：两种数据库各一套真实形态的夹具。PostgreSQL 一年 520 万个单元；SQLite 一年 52 万个。每个单元的执行、调用、轮次按参考安装的分布放大。在 `AW_PERF_STRICT=1` 下断言 §6 的预算，结果记入 plan。
11. **守卫更新**：
    - `rfc371-v2-observation-boundaries` 的导入白名单：加 `batchInsert`、`sqlChunk`、新能力，不加 committed events、WS 与 background；
    - 表集合；
    - 生命周期作业清单（`tests/rfc379-daemon-lifecycle.test.ts:56-74`）；
    - 新守卫登记进 `architecture/guard-manifest.json`。

## 15. 偏离与能力影响

| 编号 | 偏离 | 理由 |
| --- | --- | --- |
| D1 | 新增派生表，偏离 RFC-616 的“只按需聚合” | 量级目标；派生表可由事实完整重建（回填即重建） |
| D2 | 取代 RFC-630 §5.9 的“定格同一批” | 用户要求页面实时（proposal §8） |
| D3 | 数字员工改按交办自身版本判定 | 用户确认（proposal §5） |
| D4 | 新增方言能力 `orderedRank` | 精确分位数要在数据库里做；按 `capabilities.ts:11-15` 两种引擎各测 |
| D5 | 维护 Worker 图里装配一个只读的 run-observability 查询适配器 | 归档在 Worker 里挑选候选，要排除投影未定稿的任务（§7.3） |

能力影响见 proposal §8；没有以安全、隔离为由收缩的能力。

## 16. 风险与退路

| 风险 | 退路 |
| --- | --- |
| 真实形态下 PostgreSQL 满量的页面超过 2 秒 | 先加覆盖索引与只读必要列；仍不够时，对固定周期的四个时间段，为“全部 / 类型 / 能力”三层做可合并的合计预聚合（分位数仍走排序），作为本 RFC 内的实现调整记入 plan |
| SQLite 主线程在巡检与回填时阻塞 | tick 内按 50 ms 切分写事务；回填节流；必要时把回填移到维护 Worker（需在 Worker 图装配事实端口，作为 D6 再呈批） |
| 投影与旧算法的口径细节不一致 | §14 第 1 项的对照用例逐项锁定；任何差异先修对照再修实现 |
| 存储增长（PostgreSQL 一年约 10～15 GB） | 写入 proposal 的部署说明；366 天保留期清理 |
| 桥接用例超时 | §13 |
