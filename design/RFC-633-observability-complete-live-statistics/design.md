# RFC-633 技术设计：每个单元的统计投影 + 数据库内的全量聚合

- 状态：In Progress，第 4 版。用户 2026-11-29 批准，与 [proposal](./proposal.md) 一同。
- 设计门：前三轮都判不通过，逐条处置见附录 A；第 4 版处置第 3 轮全部意见，第 3 轮意见引用的代码已逐条复核。第 4 版未经设计门检视：用户选择不跑第 4 轮、直接批准。
- 依据：
  - 设计阶段三份只读调研：单元的事实与各数字的聚合方式、变化信号与后台机制、表与保留流程；
  - 一次合成数据的性能实测（§2.5）；
  - 三轮共六路只审功能的设计门检视。
- 下文的 `路径:行` 都指 HEAD `7a1342196`；后端路径省略 `packages/backend/src/`。

## 0. 结论

1. **每个单元算一次、存下来**：
   - 沿用 RFC-616 的过程引擎，对单个单元装配事实、算出它的数字，把每一类事实集合原样展开成 run-observability 自有的投影行。
   - 写入时按行比对，只写变了的行。
   - 运行中与刚结束、尚未投影的调用，其用量在查询时从 `observation_calls` 实时取。
2. **页面的数字都由 SQL 在投影上全量现算**：
   - 不设单元上限；分位数用数据库排序取精确值（最近秩，`domain/statistics.ts:6-10`）。
   - §8 逐项给出每个数字与每个接口的规则，对应现有的 TypeScript 函数。旧的内存引擎留作对照，逐项校验相等。
3. **增量维护**：
   - 待重算标记带序号、首次时间与原因，按比较后写入清除。
   - 持久事件的消费者（每个生产方一个）、新中性合同 `ProcessFactChangeSink` 的提示、按事务排队的提交后提示，都写这个标记。
   - 投影作业是独占认领的持续排空循环。
   - 每个提供服务的实例都运行提示合并器与版本轮询，托管的备用实例也一样。
4. **实时**：
   - 页面经 `/ws/observation` 得知变化。
   - 每个视图同一时刻只算一次，先给上一次的结果，算完再替换；重算间隔随计算耗时自适应。
   - 前端不取消进行中的重取。
   - 读负载、全环节延迟与积压都有模型（§5.5、§5.6、§8.10），并在满量夹具上实测。
5. **自定义周期**：汇总与实际消耗走后台统计任务（进度、取消、结果保留 24 小时、同可见范围共用），一次算出全部关注面。
6. **回填**：从最近的单元往前；各接口只在覆盖范围内给数字。
7. **与 RFC-371 v2 的关系**：v2 删除了 v1 的增量投影等，并定下“按需聚合、不建派生表”。用户 2026-11-29 了解原因后确认按投影方案继续，逐条回应见 §15 D1。

## 1. 目标架构对齐（RFC-294）

**层**：全部新代码在 `modules/run-observability`。

| 层 | 内容 |
| --- | --- |
| `domain/process/` | 纯函数：展开、行比对、规则表、最近秩、读取时套用的定义与归并 |
| `application/process/` | 投影与查询编排，只经端口（`rfc616-process-metrics-boundaries.test.ts:126-143`） |
| `infrastructure/persistence/`、`infrastructure/statistics/` | 表与 SQL |
| `inbound/http/observabilityRoutes.ts` | 新路由；`inbound/http/` 保持恰好三个文件，见 `rfc616-process-metrics-boundaries.test.ts:243-247` |

**依赖方向**：run-observability 只依赖 runtime-management（`design/RFC-294…/design.md:144-157`），不 import 其它 context（`tests/architecture/rfc371-v2-observation-boundaries.test.ts:80-113`）。

**中性合同**：
- 事实：经 `platform/contracts/processFacts.ts`。
- 提示：经新合同 `platform/contracts/processFactChanges.ts`；文件名不含 “observ”，见 `rfc371-v2-observation-boundaries.test.ts:44-58`。
- 删除与归档端口：task-execution 自有端口里的结构类型，由 bootstrap 绑定（先例 `bootstrap/daemonModules/taskExecution.ts:442`）。

**装配**：全部在 bootstrap。
- 持久消费者、生命周期作业、提示合并器与版本轮询：后两者是“每个服务实例”类作业，D9。
- WS 通道、两个 SQLite 读 Worker、维护 Worker 里的适配器。
- `modules/run-observability/composition/` 仍只有 `runObservation.ts` 与 `schema.ts`；`modules/run-observability/composition.ts` 有 sha256 锁，不改（`tests/fixtures/rfc395-nonruntime-source-roles.json:30-33`）。

**本 RFC 承担的演进**：
- run-observability 改为“投影 + 查询”两层，查询只读自有表。
- 各域没有事件的写入点有了统一的“事实已变”出口。
- 持久化层多了按事务的提交后钩子。

不新增 facade，不往 `routes/`、`services/` 加东西。偏离见 §15。

## 2. 现状、约束与实测

### 2.1 单元与事实

**四种单元**：工作流任务、单代理任务、工作组任务、数字员工交办。装配器在 `application/process/kinds/*.ts`。

| 来源 | 端口或表 |
| --- | --- |
| task-execution | `ProcessTaskFacts`、`ProcessWorkgroupFacts` |
| collaboration | `ProcessGateFacts` |
| digital-employee | `ProcessEmployeeFacts` |
| event-center | `ProcessSubjectEvents`：交办的状态历史，`kinds/employee.ts:236,246,455` |
| system-operations | 告警与恢复事件 |
| run-observability 自有 | `observation_calls`、`observation_call_models`、`observation_operations` |

**装配结果**：
- `ProcessUnitFacts`（`domain/process/model.ts:384-418`）：标量与集合，包括执行、节点执行、失败码、门的轮次与参与人、调用切片、模型切片、被调起的后代、调用归属、操作记录、包装器调用；
- `ProcessUnitNumbers`（`unitSummary.ts:37-135`）；
- 类型附加：工作组 `workgroup.ts:97-112`，数字员工 `employee.ts:77-90`。

### 2.2 依赖“本次统计”、查看者或全局状态的地方

**“最新单元”取自哪一群**（各项不同，以下都在查看者可见、所选范围与时间段内）：
- 属性过滤与版本拆分之前的全部单元：环节目录、清单、名册（`employee.ts:264-274`；`workflow.ts:125-162`；`workgroup.ts:289-357`；`observationSummary.ts:445-450`）；
- 之后的单元：能力行的名称与工作组模式（`breakdown.ts:166-178`；`workgroup.ts:757`）。

| # | 依赖 | 现在 | 本设计 |
| --- | --- | --- | --- |
| 1 | 数字员工的一次通过、返工、边界点 | 最新交办的清单 | 按每次交办自己的版本判定（用户确认） |
| 2 | 数字员工汇总的单值（类型与版本、区域、工作项目录） | 最新清单（`employee.ts:264-274,597-626,720-726`） | 读取时取最新交办的版本。工作项按 id 合并，旧版本有、最新没有的记为已移除 |
| 2a | 一次通过是否适用 | 最新清单（`employee.ts:520-525,725`） | 任一交办按自身版本声明返工时视为适用 |
| 2b | 返工声明与反馈的投影函数 | 程序代码（`processEmployeeFacts.ts:333-335,575-583`） | 在投影时按当时的代码算定；代码升级后，单元在下次重算时按新代码 |
| 2c | 员工名称与 `employeeTypeRef` | 当前值 | 读取时经事实端口取当前值 |
| 3 | 工作流的环节名称、嵌套、循环上限、脑图分类、完整冻结定义 | 最新单元的定义快照（`workflow.ts:134-162,357`；`StageOverview.tsx:196-203`） | 读取时取最新单元；快照存进 `observation_definitions`，归档后仍可用 |
| 4 | 环节目录 | 共享目录 = 最新定义 + 当前时间段的执行节点（`workflow.ts:136-160`；`scopeLoader.ts:450-466`）；对比期只在能力详情的环节行里追加（`workflow.ts:317-321`） | 同 |
| 5 | 工作组模式 | 最新且有模式的单元（`workgroup.ts:757,830,886-889`） | 每单元的 `workgroup_mode` 列，读取时同规则 |
| 6 | 工作组名册 | 时间段内各单元名册的并集、新的优先；成员名称与角色取列出它的最新单元，领队名取最新的非空名；各单元引用的环节交错排序（`workgroup.ts:289-357,437-445`） | 每单元的 `wg-roster` 行，含成员类型与账号；读取时按同一算法重建 |
| 7 | 工作组人类成员的归并 | 没有 `tasks:read:all` 时并成 `member-human`（`workgroup.ts:324-335`） | 投影时对按成员取键的事实同时写原始与归并两种变体，读取时按查看者取一种。不在读取时相加：区间并集与“涉及数”不能相加（`stageSummary.ts:133-163`） |
| 8 | 脑图分类的跨能力合并 | 以最新单元所属的能力为准（`observationSummary.ts:146-155`） | 读取时按各能力最新单元的开始时间排序合并 |
| 9 | 提示的并列次序 | 按各能力最新单元（`hints.ts:386`） | 同 |
| 10 | 能力行的名称与“已删除”标志 | 该组最新单元（`breakdown.ts:166-178`） | 读取时取；能力是否存在与当前名称经事实端口实时取（`scopeLoader.ts:209-211,689-727`），不受保留期影响 |
| 11 | 单代理能力的环节名称 | 最新单元的冻结名称（`workflow.ts:149-153`） | `subject_name_frozen` |
| 12 | 汇总层的“被调起的任务” | 排除本身是范围内单元的，同一任务取先出现的环节（`unitView.ts:219-229`） | `invoked` 行带装配次序 `seq`，读取时同规则 |
| 12a | 环节行的“被调起的任务” | 不排除范围内单元（`breakdown.ts:366-386`） | 同 |
| 13 | Agent 与模型行的名称 | 先出现的切片（`breakdown.ts:266-283`） | 同 #12 的次序 |
| 14 | 继承的门轮次与被调起的后代 | 单元的事实含各层后代（`sources.ts:225`；`taskUnits.ts:412-431`）；交办还含工具工作流任务及其后代（`employee.ts:378-389`） | 置标记时就把各层祖先与映射到的交办一起标记（§5.1） |
| 15 | 被调起任务的用量 | 实时调用合计 | 读取时按后代任务 id 聚合 `observation_calls`；后代的调用记账推进全部祖先所在范围的版本 |
| 16 | 是否有用量记录 | `calls > 0 ∨ started_at ≥ usageSince`（`model.ts:323-329`） | 读取时同规则 |
| 17 | 重开 | retry / resume（`lifecycle.ts:285-286`） | 生命周期事件；清除定稿 |
| 18 | 负责人、协作者、观察者、交办成员 | 当时的值 | `observation_unit_viewers`，变化经提示重算 |
| 19 | 来源计数 | 在属性过滤与版本拆分之前统计（`observationSummary.ts:217-218`） | 同 |
| 20 | 排序的并列 | `localeCompare`（`breakdown.ts:419-422` 等） | SQL 取出后在 TypeScript 里用同一比较器排序 |
| 21 | 名称搜索 | `toLocaleLowerCase` 子串（`unitList.ts:159-170`） | 投影时存 `name_folded`（同一函数折叠） |

**用到“此刻”的值**：单元行、按历时排序、单元详情、“最久等了多久”。
- 汇总数字不用（调研 A §4）。
- 运行中的单元在读取时由其节点执行行与门轮次行，经 `timeline.ts:69-106` 现算。
- 运行中的单元受并发约束；排队、等人处理与已中断的单元可以累积，但这些值只对当前页显示的行现算。

### 2.3 变化信号

| 变化 | 现有信号 | 本设计 |
| --- | --- | --- |
| 任务创建、状态转移、节点批量转移 | 持久事件（`taskLifecycleCommittedEvent.ts:196-237`） | 持久消费者 `observation-projection-task`，由 task-execution 的工厂创建，结算方式 `durable-effect-recorded` |
| 评审、反问、提问的各步 | 持久的协作事件（`collaborationCommittedEvents.ts:196-224`） | 持久消费者 `observation-projection-collaboration` |
| 反问轮的封存、放弃、重开与取消：终态清扫、修复重开、工作组与房间的取消 | 走反问写入端口的转移，不发事件（`humanGateTerminalSweep.ts:44-54`；`clarifyAnswerWrite.ts:286-291`；`clarifyRepairParticipant.ts:70-72`；`collaborationWorkgroupClarify.ts:154-157`；`workgroupTaskRoomClarifyParticipant.ts:89-92`） | 在该端口的转移里加提交后提示；新增结构守卫：每个门轮次状态写入点要么追加协作事件，要么调用提示 |
| 调用受理与结束 | run-observability 自己的记账（`recordCalls.ts:94-128`） | 模块内：受理写 `call-place` 行，结束进切片 |
| 运行中调用的用量写入 | 每 3 秒一次（`callUsageWriter.ts:13`） | 不重算单元；按范围每秒最多推进一次版本，让页面跟着动 |
| 启动时中断运行中的调用（`recordCalls.ts:126-128`；`daemonApplication.ts:893-897`） | 模块内 | 修复时发提示 |
| 节点执行的插入与一般状态 CAS，在调用方的事务里（`nodeRunMintParticipant.ts:115,131-135`；`taskLifecycle.ts:139,198`） | 无 | 按事务的提交后提示队列：提交时发出，回滚时丢弃（D8） |
| 工作组房间的消息、派单、确认 | 只有进程内帧 | 提示 |
| 交办的状态转移 | 交办事务只写 outbox，事件中心的记录由 1 秒一次的作业写入（`runtimeStore.ts:59-88`；`runtimeService.ts:2568-2604`） | outbox 发布成功之后（`runOneOutbox`）发提示 |
| 交办的轮次、计量回执、审批、成员、负责人转移 | 无 | 提示 |
| 任务负责人转移、协作者与观察者增删（`humanGatePersistenceParticipant.ts:90-97`；`taskCollab.ts:407-455`；`workgroupTaskRoomTaskParticipant.ts:234`） | 无 | 提示 |
| 人工操作记录 | run-observability 自己的写入 | 模块内提示 |
| 告警的开启与解决 | 维护 Worker 的增量（`daemonApplication.ts:531-546`）；诊断与修复路由直接广播（`taskRoutes.ts:60-71,537`；`taskRouteRepairOperations.ts:1673,1721-1723`） | 在共用的告警写入处发提示 |
| 任务删除、归档 | 无持久信号 | 事务内端口（§7） |
| 改价 | 只作用于之后的调用 | 无需处理 |

**持久消费者**：
- 两个消费者各有自己的 id、由各自生产方的工厂创建（`dispatcherWorker.ts:62-68`；`tests/committed-event-consumer-delivery-parity.test.ts:50-55,95-123`）。
- 处理只是在自有表上置标记。
- 在 PostgreSQL 上可能要等投影事务对单元行的锁，最多一片（0.5 秒），期间同一 dispatcher 的其它消费者也在等。计入 §5.6。
- 重试次数为 `1 + defaultNodeRetries + sessionRestartBudget`（`daemonSession.ts:466-469`）。死信会挡住该任务之后对这个消费者的投递（`deliveryPersistence.ts:112-158`），由以下三项修复：
  - 按年龄的复核（§5.4）照样重算受影响的单元；
  - 手动重试路由；
  - `/api/health` 报告该消费者的死信数。

**提示合并器**：每个提供服务的实例都运行（D9），在进程内按单元合并，每 100 ms 批量写一次标记。它是可暂停句柄，数据库迁移冻结期间不写（`tests/rfc349-sqlite-daemon-pausable-writers.test.ts:37-41`）。

### 2.4 数据库与平台约束

- 结构历史每个版本只能加一张表（`edgeDiff.ts:149`），约 2.4 MiB；`rfc401-epoch2-history-bridge` 的整链用例按版本数平方增长。所以只建六张表，并改写该用例（§13）。
- 没有分位数与窗口函数能力，需新增（§8.2）。
- SQLite 的 daemon 用单一同步连接（`databaseTransaction.ts:27-36`）：数据库调用的 await 不让出事件循环。
- PostgreSQL 的中立事务用驱动默认的 READ COMMITTED（`databaseTransaction.ts:260-266`）。
- 现成的轮询作业在运行之后睡 `intervalMs`（`daemonProviderRuntimeHandles.ts:147-165`）；投影作业改用 dispatcher 的“排空 + 唤醒闩”（`workerDefinitions.ts:16-45,80-85`）。
- 每个生命周期作业都包在 `startOnExecutionActive` 里，只在持有执行权时运行（`daemonLifecycleProgram.ts:77-133,353-359`）。托管的备用实例仍提供资源路由、接受写入（`executionAvailability.ts:3-8,44-56`；`databaseWriteBarrier.ts:91-94`）。所以提示合并器与版本轮询需要“每个服务实例”类作业（D9）。

### 2.5 性能实测（设计阶段，合成数据，本机 10 核 macOS、负载较高、数据常驻内存，偏乐观）

**PostgreSQL 16**：一年 520 万个单元；近 90 天 1,285,715 个、成功的 1,157,175 个。

| 查询 | 耗时 |
| --- | --- |
| 全部合计 | 194～201 ms |
| 历时的精确 P50 + P90 | 217～230 ms |
| 按能力分组的 P50 + P90（50 组） | 76～104 ms |
| 按切面分组的合计 + 分位数（约 490 万行） | 415～424 ms |
| 只看一个切面 | 220～243 ms |
| 91 个日段的计数 + P50 | 122～135 ms |
| 对照：按日分值桶 + 桶内定位 | 3.3～6.4 秒（弃用） |

**SQLite**：一年 52 万个单元；近 90 天成功的 115,701 个。

| 查询 | 耗时 |
| --- | --- |
| P50 | 8.8 ms |
| P90 | 18.2 ms |
| 按能力分组的 P50 + P90 | 207 ms |

集中验证用真实形态的夹具复测（plan T19）。

## 3. 数据模型

新增六张表，属主均为 run-observability，保留类别均为 `retention.operational`（`dsl.ts:105-118`）。不建指向其它 context 表的外键；时间用毫秒整数。

### 3.1 `observation_units`

| 列 | 说明 |
| --- | --- |
| `unit_id` PK | 任务或交办的 id；也可以是非单元任务的 id |
| `row_state` | placeholder / projected / non-unit / tombstone。projected 参与统计；non-unit（不属于任何单元的任务，如退役的类型、动作宿主）与 tombstone（已删除，或任务行已不存在）只参与实际消耗的归属判定 |
| `unit_kind`、`type`、`subject_id`、`subject_revision`、`subject_name_frozen` | 单元属性 |
| `name`、`name_folded`、`origin`、`owner_user_id` | |
| `status`、`terminal_at`、`outcome`、`started_at`、`ended_at`、`limit_canceled`、`waiting` | `terminal_at`：任务进入 task-execution 终态的时刻，含已中断（`TERMINAL_TASK_STATUSES`）；交办按其终态。交办的开始为 `created_at`（`processEmployeeFacts.ts:350-351`） |
| `auto_ms`、`lead_ms`、`wait_ms`、`other_ms`、`waits_json` | |
| 已投影调用的用量合计 | `calls`、`calls_ended`、`calls_failed`、`calls_incomplete`、`calls_unpriced`、四类 token、`cost_nano` |
| 计数 | `runs`、`failed_runs`、`interrupted_runs`、`auto_retries`、`manual_retries`、`failed_wrappers`、`runs_without_cause`、`recoveries`、`operations`、`interventions`、`gate_rounds_json` |
| `first_pass`、`token_sample`、`workgroup_mode`、`type_json` | |
| 待重算 | `dirty_seq`、`dirty_first_at`、`dirty_reason`、`claimed_by`、`claimed_until` |
| 投影状态 | `projected_seq`、`last_projected_at`、`fingerprint`、`final_at`、`archived_at`、`has_archived_hosts`、`deleted_at`、`failures`、`failure_state`、`failed_at` |

**索引**：
- `(started_at) WHERE row_state='projected'`；
- `(type, started_at)`、`(type, subject_id, started_at)`、`(type, subject_id, subject_revision)`、`(owner_user_id, started_at)`；
- `(status, started_at) WHERE ended_at IS NULL AND row_state='projected' AND archived_at IS NULL`；
- `(dirty_reason, dirty_first_at) WHERE dirty_seq > projected_seq`；
- `(terminal_at)`；
- 各排序列加 `(…, unit_id)`；
- `(name_folded)`。

### 3.2 `observation_unit_facts`

**主键**：`(unit_id, kind, row_key)`。

**列**：
- `seq`；
- 冗余的过滤列：`started_at`、`type`、`subject_id`、`unit_status`、`unit_succeeded`、`unit_ended`；
- `k_*` 键：环节、相关环节、原因、系统类别、Agent、运行时、模型、轮次、成员、成员类型、账号、工作项、失败码、run、节点执行、引用；
- `k_variant`：raw / folded，§2.2 #7；
- `k_source_task`；
- `n_*`、`t_*`、`j_extra`。

**`kind`**：

| `kind` | 内容 |
| --- | --- |
| `execution` | 执行 |
| `run` | 节点执行或交办轮次 |
| `call-slice` | 已投影调用的切片，含调用的结束、失败、不完整、未计价数、时长、token、成本 |
| `model-slice` | 同上加模型；重叠，计数不相加 |
| `call-place` | 每个调用一行，受理时写：环节、原因组、系统类别（按归属）、节点 id、第几次执行 |
| `wrapper` | 包装器调用 |
| `gate-round` | 人工门每轮 |
| `gate-person` | 每轮每人 |
| `stage-wait` | （单元、环节）等待区间的并集 |
| `invoked` | 后代任务 id、环节、深度 |
| `host-ref` | 仅交办：宿主任务与工具任务（含其后代）的 id；`n_flag` 为 0 / archived / deleted |
| `operation` | |
| `wg-round` | |
| `wg-member` | |
| `wg-roster` | 成员、成员类型、账号、名称、角色说明、顺序 |
| `de-round` | |
| `de-block` | |
| `de-approval` | |
| `mindmap-call` | |
| `alert` | 未解决与已解决的告警，含开启与解决时间 |

**索引**（部分索引）：
- `(kind, started_at)`；
- `(kind, k_stage, started_at)`、`(kind, k_agent, started_at)`、`(kind, k_model, started_at)`；
- `(kind, k_ref)`；
- `(unit_id)`。

### 3.3 `observation_unit_viewers`

`(unit_id, user_id, role)`，role 为 owner / collaborator / observer / member。规则同事实端口（`taskAuthorization.ts:125-135`；`processEmployeeFacts.ts:159-172`）。索引：`(user_id, unit_id)`。

### 3.4 `observation_definitions`

`(subject_kind, subject_id, revision) → catalog_json`，含：
- 环节名称、嵌套与顺序、循环与扇出上限、脑图分类；
- 完整冻结定义；
- 数字员工的区域与工作项目录。

### 3.5 `observation_statistic_jobs`

| 列 | 说明 |
| --- | --- |
| `job_id` PK | |
| `share_key`、`viewer_key`、`request_json` | |
| `state` | pending / running / done / failed / canceled |
| `claimed_by`、`claimed_until` | 执行实例的认领 |
| `progress_done`、`progress_total`、`progress_label` | |
| `result_json` | |
| `watchers_json` | |
| `created_by`、`created_at`、`started_at`、`finished_at`、`expires_at`、`error` | |

### 3.6 `observation_projection_state`（键值）

- 回填游标、覆盖范围、“未结束单元已全部投影”标志；
- 投影代次与各范围的版本号（持久，每个实例从这里读，§8.10）；
- 最近一次完成的排空时间；
- 按年龄复核的进度；
- 保留期作业的最近运行时间；
- 实时部分的延迟与各后台部分的积压。

### 3.7 量级与写入流量

- **体量**：PostgreSQL 满量一年约 25～30 GB，约为原始事实的 0.3%～1%；SQLite 约其十分之一。
- **写入**：只写变了的行；运行中调用的用量不进事实行。PostgreSQL 满量估算每秒约 200～500 行写入，集中验证实测 WAL、死行与自动清理（plan T19）。

## 4. 投影

1. **认领**：投影循环用一条语句独占认领一批待重算的单元，记下各自的 `dirty_seq`：
   - PostgreSQL：`UPDATE … SET claimed_by, claimed_until … WHERE dirty_seq > projected_seq AND (claimed_until IS NULL OR claimed_until < now) … RETURNING`；
   - SQLite：单写者，同一语句。

   同一单元同时只有一个写者，回填只置标记、不自己写（§6）。
2. **装配**：
   - 用事实端口批量装配，新增“按 id 批量取任务与交办”的端口。
   - 非单元任务 id：先用 `ProcessTaskFacts.unit()` 的 `employeeHost`（`processFacts.ts:78-82,220`）映射到交办。
     - 宿主或工具任务的后代经祖先链映射。
     - 仍不属于任何单元的，把行改为 `non-unit`，记下类别并写可见者行，供实际消耗归属用；任务行已不存在的，改为 `tombstone`。都不计为失败。
3. **展开与比对**：`flattenUnit()` 展开成行，按 `(kind, row_key)` 与已有行比对。
4. **写入**：每批不超过 200 个单元一个事务。
   1. 事务开头用 `UPDATE observation_units SET … WHERE unit_id IN (…) AND deleted_at IS NULL AND archived_at IS NULL RETURNING unit_id` 取行锁，只为返回的单元写事实行。删除先写墓碑再删行（§7.2），所以在 READ COMMITTED 下也不会复活。
   2. 宿主已归档的交办：保留 `host-ref` 标为 archived 的宿主所产生的行（`k_source_task`），只替换其余的行。
   3. 写入变了的行。
   4. 清标记：`projected_seq = 认领时的 dirty_seq`。序号仍相等时，清 `dirty_first_at` 与 `dirty_reason`；不等时，把 `dirty_first_at` 改为认领时刻。
   5. 跳过墓碑或已归档的单元、进入失败终态时，同样把 `projected_seq` 设为 `dirty_seq`，免得它们永远待重算。
5. **提交之后**：推进受影响范围的版本，写入 §3.6，再通知。范围包括全部、该类型、该能力，以及全部祖先所在的范围。
6. **定稿**：单元的统计意义上已结束，且清标记时序号相等，写 `final_at`。交办另需它的生命周期 outbox 已全部发布（digital-employee 新端口）。已中断的单元在统计上未结束、没有 `final_at`；归档与保留期另按终态判定（§7）。
7. **失败**：连续 5 次失败标 `failure_state='failed'`。
   - 有过成功投影的按上次的行计入，并标“统计可能过时”；从未成功的不计入，只在数据说明里计数。
   - 计入健康告警。
   - 每日重试一次，任一新信号也会重试。

## 5. 增量维护

### 5.1 置标记

`markUnits(ids, reason)` 的写法：

```
dirty_seq = dirty_seq + 1
dirty_first_at = COALESCE(dirty_first_at, now)
dirty_reason = CASE WHEN dirty_seq = projected_seq THEN 新原因 ELSE 两者中优先级更高的 END
```

没有行就插入 placeholder。

**原因与优先级**：transition > live（事件、提示）> sweep > review > backfill / archive。

**同时标记**：置标记时，在自有表里查出并一同标记：
- 各层祖先：`invoked` 行反查；
- 映射到的交办：`host-ref` 行反查。

原因同为 transition，所以两跳的变化（后代 → 祖先、宿主 → 交办）一次到位。新建的后代任务由 `task.created.v1` 事件标记它的祖先链。

**消费者**：只按任务 id 置标记，不读其它模块的表。

### 5.2 投影循环 `observation-projection`

- **形态**：持续排空，模式同 dispatcher。有待重算的就一片接一片地做，每片限时：PostgreSQL 500 ms，SQLite 50 ms。
  - SQLite 上每个单元之间 `await` 一次宏任务，让出事件循环；单个单元的装配超过 20 ms 时拆成两步。
  - 没有待重算的就等唤醒闩，最多 1 秒。
  - 只在持有执行权的实例上运行。备用实例与维护 Worker 写的标记，由最多 1 秒的轮询接住。
- **节流**：同一单元两次重算之间最少 2 秒，transition 不受限。
- **份额**：唯一的模型是“实时优先，回填与归档最少占比”：
  - 实时部分（transition、live、sweep、review）有积压时，回填与归档每片最少占 25%（PostgreSQL）或 10%（SQLite）的时间；
  - 没有积压时，回填与归档可用满。
- **SQLite 写入占比**：上限按 AC-11 定，即任务执行的写入延迟不超过基线的 1.2 倍，默认 25%；T19 实测后调整。
- **PostgreSQL 并发**：最多两个并发片，各自独占认领。

### 5.3 兜底

每 60 秒对运行中的任务（`running`）与进行中的交办（`active`）置 sweep 标记。

### 5.4 启动与按年龄的复核

**启动时置标记**：

| 对象 | 原因 |
| --- | --- |
| 自最近一次完成的排空以来进入终态的单元，含重启时被中断的 | transition |
| 尚未进入 task-execution 终态的单元（运行中、排队、等人处理）与进行中的交办 | transition |
| 其余未结束的单元（较早被中断的等），接住崩溃时丢失的提示 | review |
| 已有的待重算标记 | 保持原因 |

- 前两类的个数受并发与排队约束。较早被中断的单元可能累积，所以用 review，不影响“统计延迟”。
- 升级后第一次启动时，全部未结束单元（不论多旧）都以 review 置标记，排在回填之前；全部有了投影后置“未结束单元已全部投影”标志（§6），之后不再清除。

**按年龄的复核**：投影循环每分钟对终态时刻刚满 1 小时与 24 小时的单元置 review 标记，修复丢失的提示与死信。复核分散在每分钟，不会一次堆积。

### 5.5 模型

**出流**：`单片单元数 / 单片耗时`。

| 部署 | 目标 | 说明 |
| --- | --- | --- |
| PostgreSQL | ≥ 300 个 / 秒，两个并发片 ≥ 500 | 每片 500 ms 内 150 个 |
| SQLite | ≥ 40 个 / 秒 | 每片 50 ms 内约 10 个，按 25% 写入占比计；T19 实测，不达时按 §16 处理 |

**入流（每周 10 万个任务，PostgreSQL）**：

| 项 | 估算 |
| --- | --- |
| 状态与门的事件 | 约 3 个 / 秒 |
| 节点执行提示 | 约 2 个 / 秒 |
| 调用受理与结束 | 约 2 个 / 秒 |
| 兜底 | 约 5 个 / 秒 |
| 按年龄的复核 | 约 0.3 个 / 秒（每分钟约 20 个） |
| 合计 | 约 12 个 / 秒，突发按 10 倍计 |

- SQLite（每周 1 万个）按十分之一：约 1.2 个 / 秒，突发 12 个 / 秒；SQLite 的实时出流在回填时至少 36 个 / 秒（90%），余量 3 倍。
- **回填**（暂定）：PostgreSQL 520 万个约 4 小时；SQLite 52 万个约 4～8 小时，视写入占比而定。proposal §10 第 2 项按此确认。

**读负载**（§8.10）：
- **每次刷新的代价**：一个宽视图（全部范围、近 90 天）一次完整刷新约 30 个查询。PostgreSQL 满量下单连接耗时合计约 3～6 秒，分到页面份额的 4 个连接上约 1～1.5 秒。
- **约束**：
  - 每个视图同一时刻只算一次，先给上一次的结果；
  - 重算间隔为 `max(1 秒, 2 × 上次耗时)`；
  - 不同视图在页面份额上轮转。
- **能支撑的量**：5 个不同的宽视图同时打开时，每个约每 4～8 秒刷新一次；同一个视图由多人打开只算一次，小范围的视图便宜得多。超过这个量时刷新变慢，页面如实显示“更新于”的时刻。T19 在满量夹具上用 5 个不同视图实测；p95 超过 10 秒时按 §16 处理。

**延迟与积压的计量**：
- “统计延迟”只按实时部分（transition、live）的最老 `dirty_first_at` 计算。
- sweep、review、回填与归档的积压分开报告，不触发“统计延迟”。

### 5.6 延迟预算（p95 目标 10 秒）

| 环节 | 典型 | 最坏 |
| --- | --- | --- |
| 到达标记：dispatcher（含行锁等待）或 outbox 一跳或提示合并 | 0.3 | 2.0 |
| 轮询或唤醒 | 0.1 | 1.0 |
| 等待当前片 | 0.2 | 0.5 |
| 本单元的节流 | 0 | 2.0 |
| 重算一片 | 0.3 | 0.5 |
| 推送：每秒最多一帧 | 0.5 | 1.0 |
| 前端合并：前沿立即、后沿 1 秒，不取消进行中的重取 | 0.2 | 1.0 |
| 视图重算：间隔与耗时 | 1.0 | 3.0 |
| 合计（秒） | 约 2.6 | 约 11 |

- 两跳的变化已在置标记时合为一跳（§5.1）。
- 表中“视图重算”按单个宽视图计；5 个不同的宽视图同时打开时，这一项最坏约 8 秒（§5.5）。
- 验收按 p95 ≤ 10 秒（proposal AC-3），最坏情况可以超过；T19 记录每一跳的实测分布。

## 6. 回填

- **作业**：`observation-backfill` 只置 backfill 标记，由投影循环处理（§5.2）。
- **游标**：
  - 任务：按（开始时间、id）倒序分页；
  - 交办：按主键倒序分页，交办 id 是 ULID，与 `created_at` 同序，不需新索引。
  - 两个游标合并。
- **覆盖范围** `covered_from`：两个游标中较晚的时刻，交办扣 1 秒时钟偏差。各接口只在覆盖范围内给数字：
  - summary、units、calls、scopes：时间段完全在 `[covered_from, 现在]` 内；对比的上一期同样判定。
  - actual：另需时间段内的每个调用都能映射到 projected 单元或 non-unit 标记。映射不到的调用所属的任务，置 backfill 标记并优先处理。
  - live：需要“未结束单元已全部投影”标志（§5.4）。
- **范围**：开始时间在 366 天内的单元，加上未结束的与已中断未归档的单元（不论多旧）。升级前已经归档的任务不在数据库里。
- **进度与续做**：已回填数 / 总数；断点续做。

## 7. 保留、删除与归档

### 7.1 保留期

每日作业 `observation-retention`，上次时间存在 §3.6，按 `unit_id` 分块删除。

| 删 | 不删 |
| --- | --- |
| 终态时刻（`terminal_at`）早于 `now − 366 天` 的单元及其事实行与可见者行 | 未进入终态的单元 |
| 删除时刻早于 `now − 366 天` 的墓碑 | 已中断且未归档的单元（它们仍列在“当前”里，可以恢复） |
| 终态时刻早于 `now − 366 天` 的 non-unit 标记 | |
| 不再被引用的定义行 | |
| 过期的统计任务 | |

### 7.2 删除

- **端口**：task-execution 的结构类型 `TaskDeletionObservationPort`，在删除事务内调用，传入被删子树的任务 id 与祖先链。依次：
  1. 先把这些任务的行改为 tombstone 并写 `deleted_at`（没有行时插入墓碑行），取得行锁。墓碑不留可见者行：与现在一样，已删除任务的调用只有能看全部的账号看得到（`domain/process/actualSpend.ts:109-110`）；
  2. 再删去它们的事实行与可见者行；
  3. 删去其它单元里 `k_ref` 指向被删任务的 `invoked`、继承轮次与 `call-place` 行；把 `host-ref` 标为 deleted 并删去该宿主产生的行；
  4. 给祖先链与映射到的交办置 transition 标记。
- **提交之后**（`taskDelete.ts:296-309`）：推进版本、通知。
- **删除恢复路径**（`taskDeleteRecovery.ts:249`）同样调用。
- **交办**：HEAD 没有硬删除交办的路径。

### 7.3 归档

- **规则**：归档后照常计入（用户决定），投影行是仅有的记录（§15）。
- **可以归档**：一棵树可以归档，当且仅当它的每个任务都满足：
  - task-execution 下已进入终态（`TERMINAL_TASK_STATUSES`，含已中断，`lifecycle.ts:205-210`）；
  - 投影是当前的：`dirty_seq = projected_seq`，且 `last_projected_at ≥ terminal_at`。

  另两种情况：
  - 失败终态的视为当前。
  - 没有投影行的：开始在 366 天内且未回填的视为不当前，开始更早的可以归档（不计入）。
- **交办的宿主与工具任务**：经 `host-ref` 找到所属交办，交办的投影是当前的（不论交办是否结束）即可归档。归档时把 `host-ref` 标为 archived，之后交办重算保留其行（§4 第 4 步）。
- **端口**：task-execution 的结构类型 `TaskArchiveObservationPort`：

| 方法 | 用途 |
| --- | --- |
| `notReadyRoots(ids)` | 挑选候选时排除不满足的树，由 run-observability 置 archive 标记优先处理 |
| `markArchived(ids)` | 在归档事务内写 `archived_at` 与 `host-ref` 标志 |

- **挑选**：扫描方式与上限不变：按结束时间从最老取 `4 × limit` 个根（`taskArchiveContentCoordinator.ts:132-179`）。
  - 被排除的根置 archive 标记后，通常在一片之内变为当前，下一轮扫描即可归档，不会长期卡住。
  - 归档在任务结束满 `retentionDays` 天后才开始，默认 90 天（`packages/shared/src/schemas/config.ts:356`），平时投影早已是当前的；排除主要发生在回填期间。
- **接线**：维护 Worker、手动归档、预览三处都接。预览是演练，不写标记。维护 Worker 里的适配器读写 `observation_units` 与 `host-ref` 行，不需要事实端口（D5）。
- **页面**：已归档单元不可点开“全过程”，不出现在“当前”。

## 8. 查询层

### 8.1 原则与并发

- **聚合**：每个响应由一组 SQL 在 projected 行上算出，没有单元上限。合计在 SQL 里求，比率在 TypeScript 里由合计得出（`observationMetricValue`，`observability.ts:799-930`）。
- **实时用量**：查询时加上两类调用的用量，经 `call-place` 行与 `observation_call_models` 取：
  - 运行中的调用；
  - 已结束、但其单元的投影还没吸收的调用：结束时间晚于单元的 `last_projected_at`。

  这类调用数量少，不会出现“刚结束时合计下跌”。
- **并发**：
  - PostgreSQL：页面查询最多 4 个连接，统计任务另 2 个，投影 2 个。池默认 16，`packages/shared/src/schemas/config.ts:62`。
  - SQLite：页面读与统计任务各在一个读 Worker 里，各用一个只读连接（D6）。读 Worker 只读投影表，返回键与数字；其它模块的名称、类型引用、删除标志由主线程经事实端口补上。Worker 的依赖图有守卫，同 `rfc389` 的 `FACTORIES`。
- **路径先定**：一个可能超过 2 秒的请求，先用计数判断是直接算还是走统计任务，不在执行中途放弃同步语句。

### 8.2 方言能力 `orderedRank`

PostgreSQL 用 `percentile_disc(ARRAY[…]) WITHIN GROUP (ORDER BY v)`；SQLite 用 `ROW_NUMBER() OVER (…)` 加计数，单组时用 `ORDER BY v LIMIT 1 OFFSET k-1`。都取秩 ⌈p·n⌉。两种引擎各有用例，登记进能力矩阵。

### 8.3 数字的规则表

规则表 `OBSERVATION_FIGURE_RULES` 在 domain 里集中，每条给出样本、过滤、聚合、切面规则与对照的现有实现。

**单元样本**（`measures.ts:205-402`）

| 样本 | 过滤 |
| --- | --- |
| 单元数 | 整次运行粒度：全部单元；切面粒度：在该切面内有任何事实的单元（`measures.ts:227-237`） |
| 状态计数 | 全部单元 |
| 历时 P50 / P90 / 均值 | 成功的单元 |
| 时间分解与各类等待 | 成功且有自动时长的 |
| 每单元用量 | 已结束且有用量记录的 |
| 一次通过 | 成功且有判定的；数字员工按自身版本适用 |
| 人工介入 | 已结束的 |
| 原因、系统类别、稳定性 | 全部单元 |

切面粒度下，状态、每单元用量、历时、时间、一次通过、人工介入、稳定性为空（`parts.ts:219-244`）。

**用量与执行次数**：
- 用量：全部单元自己的调用，运行中的按实时用量计，加上平台调用。
- 执行次数：按执行计；Agent / 模型 / 系统类别切面按调用计；包装器环节按自己的调用计（`measures.ts:255-331`）。

**切面规则**（`parts.ts:90-226`）

| 切面 | 规则 |
| --- | --- |
| 环节 | 该环节及包装器子树（按 §2.2 #3 #4 的目录）；执行与节点执行按环节；调用按 `call-place` |
| Agent / 模型 / 系统类别 | 经调用切片与模型切片；结束、失败与执行时长用调用的结束、失败与时长；模型行重叠，计数不相加（`countsAdditive=false`） |
| 原因 | 经执行与节点执行 |
| 失败码 | 环节含子树；Agent / 模型按调用切片所指的节点执行；原因按节点执行（`parts.ts:119-191`）。每个范围取前 10（`measures.ts:556`）；环节行另给头号失败码与占比（`stageSummary.ts:112-117,237-251`） |
| 包装器环节 | 自己的调用与跨度，不数内部（`stageSummary.ts:96-111`） |
| 执行时长 P50 / P90 | 成功且在切面内有执行的单元，切面内按单元求和 |

**两切面叠加**（`breakdown.ts:350-450`）：每个单元先限制到“只看”的切面，再按分组切面求交集；行集合按多重集合并，一个单元在多行里各计一次。

**门**

| 项 | 规则 |
| --- | --- |
| 样本 | 本单元自己的、已关闭、未作废的轮次，单元状态不限 |
| 等待 | 关闭减开启，不截到单元的起止 |
| 切面 | 整次运行、环节（含子树）、Agent（相关的评审与反问轮）；原因、模型、系统类别不给 |
| 首轮通过 | 序号 1 的评审轮 |
| 反问 | 提问过的单元 |
| 决定结果 | 集合同 `measures.ts:205-217` |
| 门的细项、按门、按处理人 | 跟随“只看”过滤（`observationSummary.ts:518-520`） |
| 轮次统计 | 持续、响应（首次重叠的查看会话）、处理、返工按轮次；每单元轮数、触发率、每节点脑图数按去重单元；每人意见数按每轮比值的均值；脑图深度取最大；处理人按人合计，响应取每人中位数（`gateSummary.ts`、`gatePeople.ts`） |

**提示与能力详情**：不跟随“只看”（`observationSummary.ts:537-564`）。全部或类型范围对单元数 ≥ 5 的每个能力取其完整数字后挑选：每条规则最多一条，共最多 4 条（`hints.ts:40,381-414`）。

**变化图**（`buckets.ts:42-68`）
- 单元按开始时间分段，与查看者时区对齐，同 `observationBucketStart`（`observability.ts:320-355`）。`tzOffset` 以分钟给出，先换成毫秒：
  - `1h`、`3h`、`day`：`floor((t + tz) / L) × L − tz`；
  - `week`：从周一开始，`floor((t + tz − 4 天) / 7 天) × 7 天 + 4 天 − tz`。
- 每点 16 项。
- 能力详情另有按周的 RFC-616 变化图（`unitSummary.ts:354-381`）。

**类型附加**：

| 类型 | 规则 |
| --- | --- |
| 循环 | 最大轮数、触顶率（对最新定义的上限）、平均轮数，按 `wrapper` 行（`stageSummary.ts:181-202`） |
| 扇出 | 分片失败率（`stageSummary.ts:262-272`） |
| 环节等待 | 每单元等待按 `stage-wait` 行（`stageSummary.ts:146-167`） |
| 工作组 | 按 `wg-round` / `wg-member` / `wg-roster` 与 `type_json`（`workgroup.ts:466-560,644-744,831-875`） |
| 数字员工 | 按 `de-round` / `de-block` / `de-approval` 与 `type_json`（`employee.ts:373-377,464-470,560-586,654-667,730-749`） |
| 脑图追问生成 | 均值按 `mindmap-call` 行（`gateSummary.ts:306-324`） |

**被调起的任务**：
- 汇总层：排除本身是范围内单元的，同一任务取 `seq` 最小的环节，各任务的用量只计一次（`unitView.ts:219-229`）。
- 环节行：不排除（`breakdown.ts:366-386`）。

**数据说明**：`runsWithoutCause`、统计失败数、覆盖范围与延迟。

每条规则都有对照用例（§14 第 1 项）。

### 8.4 汇总与分组

- **分组完整返回**：不截断、不合并为“其他”；表格照现在显示全部行、不翻页（`BreakdownTable.tsx:289-311`），在客户端排序。
  - 合计行与占比的基数用服务端给出的整个维度的合计。
  - “按任务与交办看”照现在只列前 50 个（`OBSERVATION_UNIT_TOP`，`BreakdownCard.tsx:79,299-302`），完整列表在明细里。
- **惰性加载**：环节与原因的分组总是返回（`StageOverview.tsx:416-417`；`HintsCard.tsx:59-62`；`capabilityCardsModel.ts:214-222`；`breakdown.ts:433-434`）。其它维度按当前关注面返回，其余经 `breakdown` 参数按需取。惰性返回的维度同样带身份信息（`observationSummary.ts:582-587`；`BreakdownCard.tsx:407-413`）。
- **“只看”的候选**：由去重查询给出，限制在当前的“只看”切面内（`breakdown.ts:350-357`），带名称与身份（`ObservationScopeBar.tsx:255-277`）。
- **已解决的告警**：来自 `alert` 行，按检出时间倒序、再按 id，分页。
- **对比**：
  - 上一期：起点早于保留期时说明“上一期超出统计保留期”、不给对比；未覆盖时说明“上一期建立中”。
  - 按版本：空版本归入对照组，只对工作流与数字员工的能力给出。

### 8.5 明细 `/api/observability/units`

- **过滤**：状态、来源、负责人、版本、名称或 id（`name_folded`）。运行中、等人处理、已中断三个状态不受时间段限制（`unitList.ts:4-8,136-146`），且排除已归档的。
- **排序**：开始、历时（进行中为 `now − started_at`）、成本、人工介入，并列规则同现在（`unitList.ts:211-217`）。
- **分页**：页码分页（`Pagination`），给总数。已归档单元标出、不可点开。

### 8.6 当前 `/api/observability/live`

- **活跃单元**：计数与分页列表，排除已归档。
- **等人处理的轮次**：来自 `gate-round` 行，按开启时间分页；现在最多列最久的 50 轮（`OBSERVATION_LIVE_ROWS`，`packages/shared/src/schemas/observability.ts:147`）。
  - 环节名称取本页单元的目录（`liveState.ts:321-342`）。
  - 处理人：工作组的派单经 `wg-roster` 行的成员找到账号（`liveState.ts:230-262,346-350`）。
- **告警**：只来自单元的 `alert` 行，非单元任务的告警照现在排除（`liveState.ts:14-19,214-216`），分页。
- **最久等了多久**：按人工门现算。

### 8.7 调用表

- **样本**：时间段内开始的单元的全部调用（不论调用何时发生），加上时间段内的平台调用（`callRows.ts:555-583`）。
- **过滤**：范围、“只看”的环节 / 原因 / 系统类别（按 `call-place`）。
- **名称**：取本页单元的（`callRows.ts:317-326,426-433`）。
- **分页与合计**：页码分页；合计由同一组过滤求和，含运行中与未吸收的调用。

### 8.8 范围与实际消耗

**`/scopes`**：在 units 表上求，不设上限：
- 类型与能力的计数（属性过滤之前）；
- 最近的 50 个单元（同现在，`observationQueries.ts:195`）；
- 各版本计数。

能力是否存在与名称经事实端口实时取（§2.2 #10）。

**`/actual`**：去掉只能看部分时的 20,000 个任务上限（`actualSpend.ts:78,345-357`），按调用开始时间求和，经 `call-place` 归到范围与属性。

| 归属 | 规则 |
| --- | --- |
| `earlier` | 在时间段内发生、属于更早开始的单元的调用：计单元数与 token、成本（`domain/process/actualSpend.ts:305-321`） |
| `detached` | 属于 non-unit 标记或墓碑的任务：退役的类型、动作宿主、已删除或已不存在的任务（`domain/process/actualSpend.ts:104-157,323-338`） |
| 只能看部分的账号 | non-unit 标记按它的可见者行计入；墓碑只计入能看全部的账号。两者都同现在（`actualSpend.ts:109-111,137-138,156`） |

覆盖规则见 §6。

### 8.9 可见范围与查看者相关的展示

- **能看全部**：直接查。
- **只能看部分**：连接 `observation_unit_viewers`，含观察者；归档的照样可见。先按计数判断路径，超过 2 秒的走统计任务。
- **平台调用**：同现在。
- **展示**：负责人、决定人、处理人、操作人的置空，身份信息，负责人过滤只对 `tasks:read:all`，人类成员归并（§2.2 #7），都在读取时套用。

### 8.10 结果缓存与刷新

- **键**：规范化的请求、查看者（`all` 或用户 id）、所涉范围的版本、对齐到 30 秒的窗口起点。
  - 固定周期的终点是开放的（到此刻为止），新单元由版本变化带入；窗口起点随时间前移，每 30 秒换一个键。
  - 先读版本、再读数据（同一快照或先后），避免把旧数据存到新版本下。
  - 依赖“此刻”的值（运行中单元的历时、最久等了多久）不缓存，每次对当前页现算。
- **计算**：
  - 每个键同一时刻只算一次，先给上一次完成的结果（带“更新于”）；
  - 重算间隔 `max(1 秒, 2 × 上次耗时)`；
  - 不同视图在页面份额上轮转（§5.5）。
- **提示**：按（能力、能力版本、时间段对齐到 1 分钟）缓存，提示每分钟最多刷新一次（proposal §4.1）。
- **版本的推进**：
  - 投影提交；
  - 运行中调用的用量写入与平台调用的写入：每个范围每秒最多一次；
  - 删除与归档。
- **周期性重取**：没有任何变化时，固定周期每 30 秒仍重取一次，让窗口随时间前移（同现在的 `OBSERVATION_POLL_MS = 30_000`，前端 `components/observability/observationQueries.ts:66`）。

## 9. 后台统计任务

- **用于**：
  - 自定义时间段的汇总：一次算出全部关注面与全部分组，含实际消耗；
  - 只能看部分、且按计数预计超过 2 秒的汇总。
- **不用于**：明细、调用表、`/scopes`、已解决告警直接查询；调用表的合计在任务完成后取任务结果里的汇总合计。
- **恰好等于固定周期的**：按固定周期处理。
- **接口**（在 `observabilityRoutes.ts`）：

| 方法 | 作用 |
| --- | --- |
| `POST /api/observability/jobs` | 创建 |
| `GET /api/observability/jobs/:id` | 状态、进度、结果 |
| `DELETE /api/observability/jobs/:id` | 取消 |

  三者都登记进 MCP 面账本、契约注册与端点覆盖账本：默认的端到端运行必须命中三者，含 DELETE（`architecture/e2e-endpoint-coverage.json`）。
- **`share_key`**：范围、时间段、`tzOffset`、对比与拆分、“只看”、属性过滤、查看者。有进行中的就复用并加入关注者，有已完成且未过期的就直接返回。
- **取消**：只移除调用者；没有其他关注者时才停止。
- **落后**：判定为 `EXISTS (单元在时间段内且 last_projected_at > 任务完成时刻)`，或时间段内有新的墓碑。时间段之外的新单元不会让它落后。
- **执行**：作业 `observation-statistic-jobs` 只在持有执行权的实例上运行，同时最多 2 个，按 `claimed_by` / `claimed_until` 认领任务行。
  - 任何实例创建的任务都会被执行。
  - PostgreSQL：用任务的连接份额。
  - SQLite：在任务读 Worker 里执行，进度与结果经消息交回主线程写入。
  - 结果保留 24 小时；重启时把运行中的标为失败。
- **进度**：按步骤给出百分比与步骤名称；每个实例的版本与任务轮询（§10）从任务行读出并推送。
- **只能看部分的查看者自动刷新**：最多每 10 秒一次，同一 `share_key` 合并。

## 10. 推送 `/ws/observation`

- **门禁与登记**：升级时校验 `tasks:read`（`ws/registry.ts:829-846,915-929`）。路径与帧在 `packages/shared/src/schemas/ws.ts`，登记进路径清单与两个互锁用例，并注明它取代 2026-10-14 退役的观测通道（`rfc152-ws-paths-interlock.test.ts:17-36`）。
- **帧的来源**：每个提供服务的实例都运行“版本与任务轮询”（D9）：每秒从 §3.6 与任务行读出变化，向自己的客户端发帧。持有执行权的实例在自己提交后还会立即发一帧。

| 帧 | 内容 |
| --- | --- |
| `observation.changed` | `{ changed: [{ scope, version }], at }`，每秒最多一帧 |
| `observation.job` | 任务状态与进度 |
| `observation.backfill` | 回填进度与覆盖范围 |
| `observation.lag` | 延迟秒数 |

- **前端**：新 hook 建在 `useWsInvalidation` 上，`coalesceMs` 为 1000。
  - 失效时不取消进行中的重取：给共用 hook 增加可选的 `cancelRefetch: false`，向后兼容。TanStack Query 5.100.10 的默认是取消（`queryClient.js:165-169`；`query.js:183-190`）。
  - 一次重取返回的版本仍低于已知的最新版本时，紧接着再取一次。
  - 失效范围：summary / units / calls / live / scopes / actual。
- **断线**：每 30 秒重取一次；重连时 `reconcileOnOpen`。
- **取代定格**：这取代 RFC-630 §5.9 的“定格同一批”。

## 11. 前端

- **状态显示**：“实时 · 更新于 hh:mm:ss”；实时部分的延迟超过 30 秒时显示“统计延迟（约 x 秒）”。
- **自定义时间段**：统计任务的进度条（百分比与步骤）、取消、“统计于 hh:mm”、“统计之后有新变化”与“重新统计”；离开再回来按 `share_key` 找回。
- **时间段的边界**：
  - 回填未覆盖、上一期未覆盖或超出保留期（对比的上一期，或整个时间段都早于保留期）时，用 `<EmptyState>` 与说明。
  - 时间段只有起点早于保留期时，从保留期起点算并注明（proposal §4.2）。
- **分组**：完整显示、客户端排序；惰性维度按需请求；“只看”的候选来自去重查询。改动的使用方：`BreakdownCard`、`ObservationScopeBar`、`StageOverview`、`HintsCard`、`capabilityCardsModel`。
- **列表**：明细、调用表、“当前”列表、告警、已解决告警，用页码分页的 `Pagination`。
- **删去的文字**：删去不再成立的说明、i18n 键与上限常量。文本主题分析的 2,000 个单元输入上限不变。
- **已归档与统计失败**：已归档单元标出并不可点开；统计失败的单元在数据说明里计数。
- **进度条**：新增公共 `components/ProgressBar.tsx`，包原生 `<progress>`，数据库迁移页改用它（`DatabaseMigrationSection.tsx:543`）。

## 12. 失败模式

| 情况 | 处理 |
| --- | --- |
| 实时部分积压 | 最老的实时 `dirty_first_at` 超过 30 秒：“统计延迟”与健康告警；后台部分的积压另报 |
| 更新丢失 | 比较后写入（§4 第 4 步） |
| 提示丢失 | 兜底（60 秒）、按年龄的复核（1 小时与 24 小时）、启动补齐 |
| 消费者死信 | 复核兜底、手动重试、健康项计数 |
| 删除与写入交错 | 先写墓碑再删行，写入以行锁认领（§4 第 4 步、§7.2） |
| 数据库迁移冻结 | 合并器、投影循环与轮询都是可暂停句柄 |
| 装配连续失败 | 失败终态（§4 第 7 步） |
| 宿主已归档 | 保留宿主的行 |
| 读 Worker 退出 | supervisor 重启，期间返回“统计暂不可用” |
| 统计任务失败或重启 | 标失败、可重试 |
| 托管的备用实例 | 合并器与轮询照常；投影与任务由持有执行权的实例执行 |
| WS 断线 | 每 30 秒重取 |
| 读负载过高 | 刷新间隔随耗时拉长，页面如实显示“更新于” |

## 13. 迁移与发布

- **结构版本**：六张新表各一个 epoch-2 结构历史版本（0015～0020），每个版本含契约、两种计划、PostgreSQL 15～18 的目录，用 `scripts/schema-history.ts` 生成。
- **同步改动**：
  - 导出与解构；
  - 目标表名册；
  - 发布升级种子：手写业务行，`historyExpectations` 每表一项 `{table, rows: []}`；
  - 独立手写的映射预言与 `rebuildMeaning`；
  - `activeTableCount` 由 246 改为 252；
  - 守卫的表集合。
- **桥接用例**：改为“相邻版本各桥接一次 + 一条根到头的整链”。
- **两个读 Worker 的入口**：登记进 `WORKER_ENTRIES`、编译后路径、源码 URL、`BINARY_ENTRIES` 四处（`docs/dev-gotchas.md:1063-1068`）。
- **平台改动**：
  - 持久化层增加按事务的提交后钩子（D8）；
  - 生命周期程序增加“每个服务实例”类作业（D9）。
- **升级**：新表在升级后为空，由回填填充；六个版本约 14 MiB。CI 走 full 档。

## 14. 测试策略

1. **口径对照（AC-2）**：在不超过 2,000 个单元的夹具上，对规则表每一行，按以下维度随机抽取组合，新查询层与旧内存引擎逐项相等：
   - 范围；
   - 关注面；
   - 时间段与时区，含按周；
   - “只看”与“按…看”的叠加；
   - 两种对比；
   - 两种可见范围。

   覆盖的接口与内容：
   - summary 的全部内容；
   - `/units`、`/calls`、`/live`、`/scopes`、`/actual`；
   - 名称与标签；
   - 能力详情。

   数字员工按自身版本的几项，对照独立实现。两种数据库都跑。
2. **展开与比对**：四种单元、每种 `kind`、原始与归并两种变体。
3. **增量维护**：
   - §2.3 每一行在预算内反映；
   - 比较后写入，用调用 `finish()` 与终态清扫两个真实时序复现；
   - 标记的原因与首次时间按 §5.1 的写法；
   - 反问轮在封存、放弃、重开、取消之后；
   - 交办从阻塞回到进行中；
   - 两跳的变化一次到位；
   - 新建的深层后代让根单元更新；
   - 停机重启后的定稿；
   - 重开；
   - 负责人、协作者、观察者；
   - 告警从诊断与修复路由开启与解决；
   - 启动时中断调用后的修复；
   - 按事务的提交后提示：回滚时不发；
   - 两个消费者的工厂一致性；
   - 迁移冻结期间不写。
4. **删除与归档**：
   - PostgreSQL 上删除与投影写入交错的用例：墓碑先写，写入以行锁认领；
   - 父任务定稿后删子任务；
   - 删除宿主任务后交办更新；
   - 删除恢复路径；
   - 可以归档的判定，含已中断与失败终态；
   - 被排除的根经 archive 标记后下一轮可归档，不会长期卡住；
   - 宿主与工具任务在交办投影为当前时可以归档，之后重算保留其行；
   - 三处接线与预览不写标记；
   - 归档后的单元经复核与重算触发后仍在。
5. **回填**：
   - 合并游标；
   - 覆盖范围在 summary、units、calls、scopes 上的判定；
   - actual 的映射判定与优先回填；
   - live 的标志；
   - 重启续做与范围；
   - 回填期间页面与任务执行照常。
6. **保留**：
   - 按终态时刻清理；
   - 已中断未归档的不清；
   - 不再被引用的定义行与过期标记的清理；
   - 时间段起点早于保留期时的截取与说明。
7. **统计任务**：
   - `share_key`；
   - 一次算出全部关注面与实际消耗；
   - 关注者与取消；
   - 按单元重算时刻的落后判定；
   - 过期、重启；
   - 恰等于固定周期；
   - 路径先定；
   - 任意实例创建、持有执行权的实例执行；
   - SQLite 上主线程写入。
8. **无上限**：分组完整、各列表翻到最后一页、告警与已解决告警、实际消耗全部覆盖。
9. **价格规则不变（AC-8）**。
10. **方言能力与分段表达式**：两种引擎与 TypeScript 逐项相等。
11. **接口、推送与前端**：
    - WS 门禁与登记；
    - 每个实例的轮询发帧、备用实例；
    - 不取消进行中的重取与版本追取；
    - 断线时每 30 秒重取；
    - 周期性重取；
    - 分组完整、合计行、“按任务与交办看”前 50；
    - “只看”的候选；
    - 进度条；
    - 删去的文字；
    - 三个任务路由在默认端到端运行里被命中。
12. **规模与持续负载**（plan T19）：
    - **夹具**：
      - 读速与刷新：只含投影的满量夹具，用 SQL 批量生成，不超过 30 分钟；
      - 回填与写入：带原始事实的抽样夹具，外推。
    - **在满量夹具上，以合成的实时入流、5 个不同视图、真实 hook 语义测量**：
      - 提交到页面数据的延迟 p95，并记录每一跳；
      - 固定周期打开；
      - 读负载；
      - 5 个页面同时刷新时任务写入延迟，以“关闭投影”为基线，报告 p95 / p99，并在回填进行中再测一次；
      - PostgreSQL 的 WAL、死行与自动清理；
      - SQLite 事件循环最大延迟；
      - 跨一次按年龄复核与一次重启时积压不增长；
      - 回填速度；
      - 自定义一整年；
      - 投影体量；
      - 被调起任务的用量查询。
    - 在 `AW_PERF_STRICT=1` 下断言，结果记入 plan。
13. **守卫更新**：

| 守卫 | 改动 |
| --- | --- |
| `rfc371-v2-observation-boundaries` | 导入白名单与表集合 |
| `rfc616-process-metrics-boundaries` | 表集合；路由仍三个 |
| `rfc349-sqlite-daemon-pausable-writers` | 投影循环、合并器、轮询、回填、保留期、统计任务 |
| `rfc284-daemon-cadence` | |
| `rfc322-maintenance-cadence` | 若用到每小时节拍 |
| `tests/rfc379-daemon-lifecycle.test.ts` | |
| `rfc389-maintenance-worker-root` | `FACTORIES` |
| `rfc359-engine-capabilities` | |
| `rfc152` | 两个 WS 用例 |
| `committed-event-consumer-delivery-parity` | |
| `rfc294Gates.ts` | `BINARY_ENTRIES` |
| `architecture/rfc329McpSurfaceLedger.ts` | |
| `tests/contracts/registry.ts` | |
| `architecture/e2e-endpoint-coverage.json` | |
| 新的结构守卫 | 门轮次写入点（§2.3） |
| 读 Worker 的依赖图守卫 | |
| `architecture/guard-manifest.json` | |

## 15. 偏离与能力影响

| 编号 | 偏离 | 理由 |
| --- | --- | --- |
| D1 | 重新引入派生的统计投影，偏离 RFC-371 v2（`redesign-v2-20261014.md:10,14,145`）与 RFC-616 的“只按需聚合” | 用户 2026-11-29 了解原因后确认；回应见下表 |
| D2 | 取代 RFC-630 §5.9 的“定格同一批” | 用户要求实时 |
| D3 | 数字员工按交办自身版本判定 | 用户确认 |
| D4 | 新增方言能力 `orderedRank` | 精确分位数在数据库里做 |
| D5 | 维护 Worker 图里的 run-observability 适配器 | 归档在 Worker 里挑选与执行 |
| D6 | SQLite 的统计读在两个 Worker 里、各用只读连接 | 单一同步连接上的长读会阻塞 daemon；页面与任务分开 |
| D7 | 中性合同 `ProcessFactChangeSink`，在多个模块的写入点调用 | 这些写入点没有事件 |
| D8 | 持久化层的按事务提交后钩子 | 在调用方事务里的写入点，提示要在提交后才发出 |
| D9 | 生命周期程序的“每个服务实例”类作业 | 托管的备用实例也接受写入、也服务页面 |

**D1 对 v1 失败模式的回应**：

| v1 的问题 | 本设计 |
| --- | --- |
| 派生数据 194 倍于原始事实 | 一套投影，约为原始事实的 0.3%～1% |
| 积压 32.7 小时 | 持续排空、独占认领、比较后写入、优先级、节流、份额、分散的复核、实时与后台积压分开报告；持续负载实测 |
| 触发器让节点执行的写入互等 | 不建触发器；只在删除与归档的事务里做按 id 的标记与删除；按行比对只写变化；运行中调用的用量不进投影；SQLite 读移出主线程、写入限占比并逐单元让出；实测写入延迟、WAL 与死行 |
| 四套派生数据 | 只有投影，加缓存与任务结果 |
| 平台层读他域私有表 | 事实与提示都经中性合同 |

已归档单元的投影行不能由事实重建；以后改投影格式时对这些行就地迁移。

## 16. 风险与退路

| 风险 | 退路 |
| --- | --- |
| 真实形态下页面超过 2 秒，或读负载撑不住 5 个视图 | 先加覆盖索引、精简读取列；仍不够时做可合并的合计预聚合。这是新设计，回到设计门并呈用户确认 |
| 出流不够，或 SQLite 回填过慢 | 加大单片与并发；仍不够时同上；SQLite 的回填耗时已列为待确认 |
| 口径细节 | 对照用例逐项锁定 |
| 存储与 WAL | 部署说明；保留期清理；实测预算 |

## 附录 A：设计门处置

### 第 1 轮（2026-11-29）：A 口径与完整性，B 管线与运维

A1（P0）与 A2～A10、B1～B8（P1）已在第 2 版处置，第 3、4 版沿用或改进：

| 问题 | 处置位置 |
| --- | --- |
| 已归档单元被核对删掉 | `archived_at` |
| 事实行与规则不足 | §3.2、§8.3 |
| 类型附加与提示 | §3.2、§8.3 |
| 名称 | §3.1 |
| 调用归属 | §3.2 |
| 负责人转移 | §2.3、§3.3 |
| 保留期 | §7.1 |
| 汇总单值 | §2.2 #2 |
| 统计任务与表格 | §9 |
| 依赖清单 | §2.2 |
| 重启丢标记 | §5.1、§5.4 |
| 规模 | §5.5 |
| 刷新与读 | §8.10 |
| RFC-371 v2 偏离 | D1 |
| 归档卡住或丢失 | §7.3 |
| 删除残留 | §7.2 |
| 归档后的定义与可见 | §3.3、§3.4 |
| 计划测不出 | §14 第 12 项 |

### 第 2 轮（2026-11-29）

A 路 5 项 P1，B 路 7 项 P1，已在第 3 版处置：

| 问题 | 处置位置 |
| --- | --- |
| 分组分页 | §8.4 |
| 已解决告警 | §3.2 `alert` |
| 交办状态晚于提示 | §2.3、§4 第 6 步 |
| 宿主任务被单独归档 | §3.2 `host-ref`、§7.3 |
| 名册规则 | §2.2 #6 |
| 吞吐模型 | §5.2、§5.5 |
| 延迟预算 | §5.6 |
| 标记丢更新 | §4 第 4 步、§5.1 |
| 写入流量 | §3.7、§8.1 |
| 读 Worker | §8.1、D6 |

### 第 3 轮（2026-11-29）

两路都判不通过，均无 P0。A 路 3 项 P1、11 项 P2；B 路 7 项 P1、15 项 P2。

| 来源 | 级别 | 问题 | 处置 |
| --- | --- | --- | --- |
| A1 | P1 | 第 3 版引用了已被覆盖的第 2 版规则，多处接口规则缺失 | §8.3～§8.10 全部写全，不再引用旧版 |
| A2 | P1 | 已中断的单元永远不定稿，归档被永久阻塞 | 归档与保留按 task-execution 的终态，含已中断（§4 第 6 步、§5.4、§7.1、§7.3） |
| A3 | P1 | 回填期间实际消耗会给出不全的数字 | 持久的 non-unit 标记；actual 的覆盖另需调用全部可映射；live 的标志（§3.1、§4 第 2 步、§6） |
| B1 | P1 | 实时刷新的读负载没建模 | 每视图单飞、先给上次结果、自适应间隔、轮转；满量 5 视图实测（§5.5、§8.10、§14 第 12 项） |
| B2 | P1 | 共用 hook 会取消进行中的重取 | `cancelRefetch: false` 与版本追取（§10） |
| B3 | P1 | 批量的低优先级标记触发延迟告警；部分行永远待重算 | 延迟只按实时原因计；复核按分钟分散；跳过与失败时清标记（§4 第 4 步、§5.4、§5.5） |
| B4 | P1 | 反问轮的多种转移没有事件 | 端口转移内的提示与结构守卫（§2.3） |
| B5 | P1 | READ COMMITTED 下墓碑检查挡不住复活 | 先写墓碑、以行锁认领（§4 第 4 步、§7.2） |
| B6 | P1 | 宿主任务规则加扫描上限会让归档停滞 | 交办投影为当前即可归档；被排除的根优先处理，下一轮即可归档（§7.3） |
| B7 | P1 | 托管备用实例依赖不存在的生命周期能力 | “每个服务实例”类作业；帧来自持久化的版本；任务按认领执行（§2.4、§9、§10、D9） |

**复核时另有两点结论**：
- `tasks:delete` 是硬删除，`tasks.deleted_at` 没有生产写入点，所以已删除任务的调用现在只有能看全部的账号看得到（`domain/process/actualSpend.ts:109-110`）。墓碑照此不留可见者行；第 3 版 proposal §8 里与此相反的一行已删去。
- 归档默认在任务结束 90 天后才开始（`config.ts:356`），没有采纳持久化的环绕扫描游标（§7.3）。

**P2 逐条并入正文**：

| 来源 | 并入位置 |
| --- | --- |
| A 路 1 | §8.10 版本推进与周期重取 |
| A 路 2 | §2.2 #7、§8.6 |
| A 路 3 | §8.4 |
| A 路 4 | §8.8 |
| A 路 5 | §2.2 #2a |
| A 路 6 | §2.2 的“最新单元”说明 |
| A 路 7 | §2.2 #10 |
| A 路 8 | §5.1、§2.3 的启动修复 |
| A 路 9 | §9 |
| A 路 10 | §11 |
| A 路 11 | proposal 与 plan |
| B 路 1 | §2.3 告警 |
| B 路 2 | §5.1 |
| B 路 3 | §5.6 |
| B 路 4 | §8.1、§8.10 |
| B 路 5 | D8 |
| B 路 6 | §5.2、§14 第 12 项 |
| B 路 7 | §8.1 |
| B 路 8 | §4 第 1 步、§6 |
| B 路 9 | §3.2 `host-ref`、§7.2、§7.3 |
| B 路 10 | §5.4、§6 |
| B 路 11 | §8.10 |
| B 路 12 | §5.2、§5.5 |
| B 路 13 | §9、§14 第 13 项、plan |
| B 路 14 | §7.1 |
| B 路 15 | §14 第 12 项 |

## 附录 B：`observation_unit_facts` 各类别的列

由 `domain/process/factRows.ts` 的一张类型表定义每种 `kind` 的列与 `row_key`；对应关系以 §2.1 与 §8.3 为准，集中验证前由对照用例锁定。
