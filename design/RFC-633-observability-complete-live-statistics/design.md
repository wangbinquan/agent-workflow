# RFC-633 技术设计：每个单元的统计投影 + 数据库内的全量聚合

- 状态：Draft，第 3 版（2026-11-29）。前两版的设计门均判不通过，处置见附录 A；与 [proposal](./proposal.md) 一同待批。
- 依据：
  - 设计阶段三份只读调研：单元的事实与各数字的聚合方式、变化信号与后台机制、表与保留流程；
  - 一次合成数据的性能实测（§2.5）；
  - 两轮共四路只审功能的设计门检视。
- 下文的 `路径:行` 都指 HEAD `cef351e5a`；后端路径省略 `packages/backend/src/`。

## 0. 结论

1. **每个单元算一次、存下来**：沿用 RFC-616 的过程引擎，对单个单元装配事实、算出它的数字，把每一类事实集合原样展开成 run-observability 自有的投影行。写入时按行比对，只写变了的行。运行中调用的用量不进投影，查询时从 `observation_calls` 实时取，避免每 3 秒重写一次。
2. **页面的数字都由 SQL 在投影上全量现算**：不设单元上限；分位数用数据库排序取精确值，规则同最近秩 `domain/statistics.ts:6-10`。§8 给出每个数字的样本、过滤与聚合，对应现有的 TypeScript 函数；旧的内存引擎留作对照，逐项校验相等。
3. **增量维护**：
   - 待重算标记带序号与首次时间，持久，按比较后写入清除，不丢更新；
   - 持久事件的消费者（每个生产方一个）与新中性合同 `ProcessFactChangeSink` 的提示置标记；
   - 投影作业是带唤醒闩的持续排空循环，按片限时，回填有固定份额；
   - 入流与出流按实际循环建模（§5.5）。
4. **实时**：
   - `/ws/observation` 推送变化；
   - 固定周期的终点按墙钟对齐到 1 秒；
   - 结果按范围版本缓存并合并相同请求；
   - 延迟预算按全部环节相加，最坏不超过 8 秒（§5.6）。
   - SQLite 的统计读在两个 Worker 里、各用一个只读连接（页面与后台任务分开），不阻塞 daemon。
5. **自定义周期**：汇总走后台统计任务，进度、取消、结果保留 24 小时、同可见范围共用；一次算出全部关注面。列表与调用表直接分页查询。
6. **回填**：从最近的单元往前，进度可见，可续做；任何接口只在已回填覆盖的时间段给数字。
7. **与 RFC-371 v2 的关系**：v2 删除了 v1 的增量投影等，并定下“按需聚合、不建派生表”。用户 2026-11-29 了解原因后确认按投影方案继续，逐条回应见 §15 D1。

## 1. 目标架构对齐（RFC-294）

**层**：全部新代码在 `modules/run-observability`。

| 层 | 内容 |
| --- | --- |
| `domain/process/` | 纯函数：展开 `flattenUnit()`、行比对、规则表、最近秩、读取时套用的定义与归并 |
| `application/process/` | 投影与查询的编排，只经端口，不碰表（`rfc616-process-metrics-boundaries.test.ts:126-143`） |
| `infrastructure/persistence/` | 表 |
| `infrastructure/statistics/` | SQL；方言差异只经能力层 |
| `inbound/http/observabilityRoutes.ts` | 新路由放在已有文件里，`inbound/http/` 保持恰好三个文件（`rfc616-process-metrics-boundaries.test.ts:243-247`） |

**依赖方向不变**：run-observability 只依赖 runtime-management（`design/RFC-294…/design.md:144-157`），不 import 其它 context（`tests/architecture/rfc371-v2-observation-boundaries.test.ts:80-113`）。
- **事实**：继续经 `platform/contracts/processFacts.ts`。
- **变化提示**：经新合同 `platform/contracts/processFactChanges.ts`，文件名不含 “observ”，见 `rfc371-v2-observation-boundaries.test.ts:44-58`。生产方只依赖这个合同，bootstrap 绑到 run-observability 的命令。
- **删除与归档端口**：是 task-execution 自有端口里的结构类型，由 bootstrap 绑定（先例 `bootstrap/daemonModules/taskExecution.ts:442`）。

**装配**：全部在 bootstrap 绑定。
- 绑定的对象：
  - 每个生产方各一个持久消费者；
  - 生命周期作业；
  - 可暂停的提示合并器；
  - WS 通道；
  - 两个 SQLite 读 Worker；
  - 维护 Worker 里的只读与归档标记适配器。
- `modules/run-observability/composition/` 仍只有 `runObservation.ts` 与 `schema.ts`（`rfc616-process-metrics-boundaries.test.ts:232-247`）。
- `modules/run-observability/composition.ts` 有 sha256 锁，不改（`tests/fixtures/rfc395-nonruntime-source-roles.json:30-33`）。

**本 RFC 承担的演进**：run-observability 改为“投影 + 查询”两层，查询只读自有表；各域没有事件的写入点有了统一的“事实已变”出口。不新增 facade，不往 `routes/`、`services/` 加东西。偏离见 §15。

## 2. 现状、约束与实测

### 2.1 单元与事实（调研 A）

**四种单元**：工作流任务、单代理任务、工作组任务、数字员工交办。装配器在 `application/process/kinds/*.ts`，事实来源：

| 来源 | 端口或表 |
| --- | --- |
| task-execution | `ProcessTaskFacts`、`ProcessWorkgroupFacts` |
| collaboration | `ProcessGateFacts` |
| digital-employee | `ProcessEmployeeFacts` |
| event-center | `ProcessSubjectEvents`：交办的状态历史，阻塞与等待区间由它而来（`kinds/employee.ts:236,246,455`；`modules/event-center/infrastructure/processSubjectEvents.ts:14-38`） |
| system-operations | 告警与恢复事件 |
| run-observability 自有 | `observation_calls`、`observation_call_models`、`observation_operations` |

**装配结果**：`ProcessUnitFacts`（`domain/process/model.ts:384-418`）与 `ProcessUnitNumbers`（`domain/process/unitSummary.ts:37-135`）。

- **标量**：身份与属性、起止、自动时长、用量合计、人工介入、重试等。
- **集合**：

| 集合 | 内容 |
| --- | --- |
| 执行 | 按环节、原因、系统类别、工作组轮次 |
| 节点执行 | |
| 失败码 | 按环节 |
| 门的轮次 | 含参与人 |
| 调用切片 | 按执行，精确 |
| 模型切片 | 重叠，`model.ts:216` |
| 被调起的后代 | |
| 调用归属 | |
| 操作记录 | |
| 包装器调用 | |

- **类型附加**：
  - 工作组：`kinds/workgroup.ts:97-112`；
  - 数字员工：`kinds/employee.ts:77-90`。

### 2.2 依赖“本次统计”、查看者或全局状态的地方，以及本设计的处理

| # | 依赖 | 现在 | 本设计 |
| --- | --- | --- | --- |
| 1 | 数字员工的一次通过、返工、边界点 | 本次统计里该员工最新交办的清单（`kinds/employee.ts:264-274,458-475`） | 按每次交办自己的员工类型版本判定（用户确认） |
| 2 | 数字员工汇总的单值：类型与版本、区域、工作项目录（名称、顺序、已移除、返工标志） | 同上（`employee.ts:264-274,597-626,720-726`；`scopeLoader.ts:411-433`） | 读取时取查看者可见、所选范围与时间段里最新开始的交办所用的版本。工作项按 id 合并，旧版本有、最新没有的记为已移除，与现在相同。返工声明取运行中的程序版本，同现在（`processEmployeeFacts.ts:576-583`） |
| 2a | 一次通过“是否适用” | 最新清单（`employee.ts:725`） | 样本只含按自身版本适用的交办；样本非空时视为适用 |
| 2b | 员工名称与 `employeeTypeRef` | 当前值（`processEmployeeFacts.ts:105-140`；`employee.ts:483-486,722`） | 读取时取当前值 |
| 3 | 工作流环节名称、包装器嵌套、循环上限、脑图分类，以及完整的冻结定义（画布用） | 本次统计里最新单元的定义快照（`kinds/workflow.ts:134-162,357`；`StageOverview.tsx:196-203`） | 读取时取最新单元的定义。快照（含完整定义）投影进 `observation_definitions`，归档后仍可用 |
| 4 | 环节目录：当前时间段里任何单元跑过的节点 id 都进目录 | `workflow.ts:136-160`。对比期只在能力详情的环节行里追加（`workflow.ts:317-321`），共享目录只取当前时间段（`scopeLoader.ts:450-466`；`observationSummary.ts:470`） | 同样的规则：共享目录 = 最新定义 + 当前时间段的执行节点；能力详情的环节行另加对比期引用到的键 |
| 5 | 工作组模式 | 最新且有模式的单元（`workgroup.ts:757,830,886-889`） | 每个单元投影自己的模式（`workgroup_mode` 列）；读取时同规则 |
| 6 | 工作组名册 | 时间段内所有单元名册的并集，新的优先；成员名称与角色说明取列出它的最新单元，领队名取最新的非空名；各单元引用的环节交错排序（`workgroup.ts:289-357,437-445`） | 每个单元投影自己的名册快照（`wg-roster` 行，名册按任务、可在任务中途变化，`processFacts.ts:286`）；读取时按同一并集与排序算法重建 |
| 7 | 工作组人类成员的归并 | 没有 `tasks:read:all` 时并成 `member-human`（`workgroup.ts:330-335`） | 投影存原始成员键；读取时按查看者归并 |
| 8 | 脑图分类跨能力合并 | 同一环节键以最新单元所属的能力为准（`observationSummary.ts:146-155`） | 读取时按各能力最新单元的开始时间排序合并 |
| 9 | 提示的并列次序 | 按各能力最新单元的次序（`hints.ts:386`） | 同 |
| 10 | 能力行的名称与“已删除”标志 | 取该组最新的单元（`breakdown.ts:166-178`） | 读取时取 |
| 11 | 单代理能力的环节名称 | 取最新单元的冻结名称（`workflow.ts:149-153`） | 读取时取（`subject_name_frozen`） |
| 12 | 被调起的任务 | 排除本身是范围内单元的，同一任务以先出现的环节为准（`unitView.ts:220-228`；`observationSummary.ts:566-569`） | 关联行带装配次序 `seq`，读取时去重；单元次序按开始时间倒序，同现在 |
| 13 | Agent 与模型行的名称 | 取先出现的切片（`breakdown.ts:266-283`） | 同 #12 的次序 |
| 14 | 继承的门轮次：单元的事实含各层后代的门轮次 | `sources.ts:225`；`taskUnits.ts:428` | 后代的门事件给各层祖先置标记（§5.1）；删除后代时祖先重算（§7.2） |
| 15 | 被调起任务的用量 | 实时调用合计（`taskUnits.ts:412-431`） | 读取时按后代任务 id 聚合 `observation_calls`。后代的调用记账只推进祖先所在范围的版本，不置标记 |
| 16 | 是否有用量记录 | `calls > 0 ∨ started_at ≥ usageSince`（`model.ts:323-329`） | 读取时同规则求值 |
| 17 | “已结束”不是终局 | retry / resume 会重开（`packages/shared/src/lifecycle.ts:285-286`） | 生命周期事件触发重算并清除定稿 |
| 18 | 只能看部分的查看者的“最新单元” | 装配按查看者过滤（`scopeLoader.ts:473-506`） | #2～#6、#10、#11 的“最新”一律在查看者可见的单元里取 |
| 19 | 负责人、协作者、观察者、交办成员 | 现在读当时的值 | 投影进 `observation_unit_viewers`，变化经提示重算（§2.3） |
| 20 | 来源计数 | 在属性过滤与版本拆分之前统计（`observationSummary.ts:217-218`） | 同样的次序 |
| 21 | 排序的并列 | 按 `localeCompare`（`breakdown.ts:419-422`；`observationQueries.ts:149-152`；`unitSummary.ts:305,331`；`gatePeople.ts:67-71`） | SQL 按数值键取出，并列在 TypeScript 里用同一比较器排序 |
| 22 | 名称搜索 | `toLocaleLowerCase` 子串（`unitList.ts:159-170`） | 投影时存 `name_folded`（同一函数折叠），在它上面做 `LIKE` |

调研确认，汇总数字从不使用“此刻”推算的值（`调研 A §4`）。用到“此刻”的只有：
- 单元行；
- 按历时排序；
- 单元详情；
- “最久等了多久”。

对运行中的单元，这些值在读取时用同一个时间线函数（`domain/process/timeline.ts:69-106`），由它的节点执行行与门轮次行现算。运行中的单元受并发约束，数量少。

### 2.3 变化信号

| 变化 | 现有信号 | 本设计 |
| --- | --- | --- |
| 任务创建、状态转移、节点批量转移 | 持久事件（`modules/task-execution/domain/taskLifecycleCommittedEvent.ts:196-237`） | 持久消费者 `observation-projection-task`，由 task-execution 的消费者工厂创建，结算方式 `durable-effect-recorded`（`platform/events/committed/types.ts:157`） |
| 评审、反问、提问各步，含终态时作废未关闭的反问（`modules/collaboration/infrastructure/humanGateTerminalSweep.ts:29-80`） | 持久的协作事件（`collaborationCommittedEvents.ts:196-224`） | 持久消费者 `observation-projection-collaboration`，由 collaboration 的工厂创建 |
| 调用受理与结束 | run-observability 自己的记账（`application/recordCalls.ts:94-128`） | 模块内提示：调用受理写 `call-place` 行；调用结束更新切片。运行中的用量写入（每 3 秒，`callUsageWriter.ts:13`）不触发重算，查询时实时取（§8.3） |
| 节点执行的插入与一般状态 CAS | 无（`nodeRunMintParticipant.ts:115`；`taskLifecycle.ts:113-195`） | `ProcessFactChangeSink` 提示 |
| 工作组房间的消息、派单、确认 | 只有进程内帧（`modules/resource-catalog/infrastructure/workgroupTaskRoomCommands.ts:147-353`） | 提示 |
| 交办的状态转移 | 交办事务只写 outbox，事件中心的记录由 1 秒一次的作业稍后写入（`runtimeStore.ts:59-88`；`runtimeService.ts:2568-2604`） | 在 outbox 发布成功之后（`runOneOutbox`）发提示，此时事件中心已有记录 |
| 交办的轮次、计量回执、审批、成员、负责人转移 | 无（`runtimeStore.ts:600-606,1461`） | 提示 |
| 任务负责人转移、协作者与观察者增删 | 无（`humanGatePersistenceParticipant.ts:90-97`；`collaboration/infrastructure/taskCollab.ts:407-455`；`workgroupTaskRoomTaskParticipant.ts:234`） | 提示 |
| 人工操作记录 | run-observability 自己的写入（`taskRoutes.ts:394-678`） | 模块内提示 |
| 草稿与追问的更新 | 只有进程内帧 | 提示 |
| 告警的开启与解决 | 维护 Worker 的增量经 bootstrap 转发到 WS（`bootstrap/daemonApplication.ts:531-546`） | bootstrap 在同一处转发给提示 |
| 任务删除 | 只有进程内 `task.deleted`（`taskDelete.ts:299-309`） | 删除事务内的端口（§7.2） |
| 归档 | 无（`taskArchiveContentCoordinator.ts:546-553`） | 归档事务内的端口（§7.3） |
| 改价 | 只作用于之后的调用 | 无需处理 |

**持久消费者**：
- 两个生产方的消费者在 dispatcher 里同列，不能同名（`dispatcherWorker.ts:62-68`），且须由各自生产方的工厂创建（`tests/committed-event-consumer-delivery-parity.test.ts:50-55,95-123`），所以各用一个 id。
- 处理只是在自有表上置标记。忙或串行化冲突会重试，次数为 `1 + defaultNodeRetries + sessionRestartBudget`（`daemonSession.ts:466-469`）。重试耗尽进入死信后，会挡住该任务之后对这个消费者的投递（`deliveryPersistence.ts:112-158`）。
- 死信的修复有三条：
  - 每小时的滚动复核（§5.4）照样会重算受影响的单元；
  - 事件中心的手动重试路由（`eventCenterRoutes.ts:120-141`）；
  - `/api/health` 报告该消费者的死信数。

**提示合并器**：在进程内按单元合并，每 100 ms 批量写一次标记。它是可暂停的会话句柄，数据库迁移冻结期间不写，同提交后事件泵的做法（`tests/rfc349-sqlite-daemon-pausable-writers.test.ts:37-41`）。

### 2.4 数据库与平台约束

- **结构历史**：每个版本只能加一张表（`platform/persistence/schema/history/edgeDiff.ts:149`），约给升级后的库加 2.4 MiB（`design/RFC-616-process-metrics/plan.md:291`）。`rfc401-epoch2-history-bridge` 的整链用例按版本数的平方增长（`tests/rfc401-epoch2-history-bridge.test.ts:76-83`）。所以只建六张表（§3），并改写该用例（§13）。
- **方言能力**：没有分位数与窗口函数能力，需新增（§8.2）。
- **SQLite**：daemon 用单一同步连接（`platform/persistence/databaseTransaction.ts:31-32`）。
- **现成的轮询作业**：在每次运行之后睡 `intervalMs`（`bootstrap/daemonProviderRuntimeHandles.ts:147-165`），不适合持续排空。投影作业改用 dispatcher 的“排空 + 唤醒闩”模式（`platform/events/committed/workerDefinitions.ts:80-85`）。

### 2.5 性能实测（设计阶段，合成数据，本机 10 核 macOS、负载较高、数据常驻内存，偏乐观）

**PostgreSQL 16**：一年 520 万个单元，近 90 天 1,285,715 个、成功的 1,157,175 个。

| 查询 | 耗时 |
| --- | --- |
| 全部合计 | 194～201 ms |
| 历时的精确 P50 + P90 | 217～230 ms |
| 按能力分组的 P50 + P90（50 组） | 76～104 ms |
| 按切面分组的合计 + 精确分位数（约 490 万行，30 组） | 415～424 ms |
| 只看一个切面（16.4 万个单元） | 220～243 ms |
| 91 个日段的计数 + P50 | 122～135 ms |
| 对照：按日分值桶 + 桶内定位 | 3.3～6.4 秒（弃用） |

**SQLite**：一年 52 万个单元，近 90 天成功的 115,701 个。

| 查询 | 耗时 |
| --- | --- |
| P50 | 8.8 ms |
| P90 | 18.2 ms |
| 按能力分组的 P50 + P90（`ROW_NUMBER` 窗口） | 207 ms |

集中验证用真实形态的夹具复测（plan T19）。

## 3. 数据模型

新增六张表，属主均为 run-observability，保留类别均为 `retention.operational`（DSL 只有 archive / business / operational，`platform/persistence/schema/dsl.ts:105-118`；RFC-602 先例）。不建指向其它 context 表的外键。时间一律用毫秒整数。

### 3.1 `observation_units`：每个单元一行

| 列 | 说明 |
| --- | --- |
| `unit_id` PK | 任务 id 或交办 id |
| `row_state` | placeholder / projected / tombstone。只有 projected 参与任何查询 |
| `unit_kind`、`type`、`subject_id`、`subject_revision` | |
| `subject_name_frozen` | 工作组与单代理能力取冻结名称（`application/process/observationQueries.ts:123,141`；`scopeLoader.ts:692,723`）。工作流与数字员工的名称读当前值（`processFacts.ts:449`） |
| `name`、`name_folded` | |
| `origin`、`owner_user_id` | |
| `status`、`outcome`、`started_at`、`ended_at`、`limit_canceled`、`waiting` | 交办的开始为 `created_at`，与窗口归属一致（`processEmployeeFacts.ts:350-351`） |
| `auto_ms`、`lead_ms`、`wait_ms`、`other_ms`、`waits_json` | 已结束单元 |
| 已结束调用的用量合计 | `calls`、`calls_ended`、`calls_failed`、`calls_incomplete`、`calls_unpriced`、四类 token、`cost_nano` |
| 计数 | `runs`、`failed_runs`、`interrupted_runs`、`auto_retries`、`manual_retries`、`failed_wrappers`、`runs_without_cause`、`recoveries`、`operations`、`interventions`、`gate_rounds_json` |
| `first_pass`、`token_sample`、`workgroup_mode`、`type_json` | |
| 待重算 | `dirty_seq`（每次置标记加一）、`dirty_first_at`（仅在为空时写入）、`dirty_reason`（transition / event / hint / sweep / backfill / archive，决定优先级） |
| 投影状态 | `projected_seq`、`last_projected_at`、`fingerprint`、`final_at`、`archived_at`、`has_archived_hosts`、`deleted_at`、`failures`、`failure_state`、`failed_at` |

**索引**：
- `(started_at) WHERE row_state='projected'`；
- `(type, started_at)`、`(type, subject_id, started_at)`、`(type, subject_id, subject_revision)`、`(owner_user_id, started_at)`；
- `(status, started_at) WHERE ended_at IS NULL AND row_state='projected'`；
- `(dirty_reason, dirty_first_at) WHERE dirty_seq > projected_seq`；
- `(final_at) WHERE final_at IS NULL`；
- 各排序列加 `(…, unit_id)`；
- `(name_folded)`。

### 3.2 `observation_unit_facts`：单元的事实行

**主键**：`(unit_id, kind, row_key)`。`row_key` 由类别的自然键组成，如“环节 | 原因 | 系统类别 | 轮次”。写入按行比对（§4），保留期按 `unit_id` 删（§7.1）。

**列**：
- `seq`：装配次序，承载“先出现”规则；
- 冗余的过滤列：`started_at`、`type`、`subject_id`、`unit_status`、`unit_succeeded`、`unit_ended`；
- `k_*` 键列：环节、相关环节、原因、系统类别、Agent、运行时、模型、轮次、成员、工作项、失败码、run、节点执行、引用；
- `k_source_task`：来自交办的哪个宿主任务或工具任务（§7.3）；
- `n_*` 数值、`t_*` 时间、`j_extra`。

**`kind`**：

| `kind` | 内容 |
| --- | --- |
| `execution` | 执行：环节、原因、系统类别、工作组轮次 → 次数与 `active_ms` |
| `run` | 节点执行或交办轮次：环节、原因、系统类别、轮次、起止、状态、失败码 |
| `call-slice` | 已结束调用的切片：环节、原因、系统类别、run、节点执行、Agent、运行时 → 调用的结束、失败、不完整、未计价数、时长、token、成本 |
| `model-slice` | 同上加模型；重叠、计数不相加 |
| `call-place` | 每个调用一行，受理时写入：调用 id → 环节、原因组、系统类别（按归属）、节点 id、第几次执行（`callRows.ts:111-160,373`） |
| `wrapper` | 包装器调用：环节、原因、状态、轮数、分片、跨度、失败分片 |
| `gate-round` | 人工门每轮：环节、相关环节、门类型、实例键、序号、作废、继承（后代任务 id）、开启与关闭、结果、决定人、18 个计数、等待、处理、响应、返工、脑图节点与分类 |
| `gate-person` | 每轮每人：意见数、答复数、响应时长 |
| `stage-wait` | （单元、环节）等待区间的并集（`stageSummary.ts:146-167`） |
| `invoked` | 后代任务 id、环节、深度 |
| `host-ref` | 仅交办：每个宿主任务与工具任务的 id，供归档与信号映射（§5.1、§7.3） |
| `operation` | 动作、对象、操作人、首次与末次时间 |
| `wg-round` | 派单、首次开始、末次完成、token、领队 token（`workgroup.ts:466-515,644-674`） |
| `wg-member` | 在册、派单、反问轮次、协议重试（`workgroup.ts:521-560,676-744`） |
| `wg-roster` | 本单元的名册：成员、名称、角色说明、顺序 |
| `de-round` | 工作项、时长、尝试次数（`employee.ts:373-377,654-655`） |
| `de-block` | 阻塞段 |
| `de-approval` | 审批（`employee.ts:667,730-749`） |
| `mindmap-call` | 脑图追问生成的调用（`gateSummary.ts:306-324`） |
| `alert` | 该单元的告警，未解决与已解决都存，含开启与解决时间 |

**索引**，都是部分索引：
- `(kind, started_at)`；
- `(kind, k_stage, started_at)`、`(kind, k_agent, started_at)`、`(kind, k_model, started_at)`；
- `(kind, k_ref)`：`invoked`、`call-place`、`host-ref` 的反查；
- `(unit_id)`。

### 3.3 `observation_unit_viewers`

`(unit_id, user_id, role)`，role 为 owner / collaborator / observer / member，规则同事实端口：

| 单元 | 可见 |
| --- | --- |
| 任务 | 负责人、协作者、观察者（`taskAuthorization.ts:125-135`） |
| 交办 | 负责人或成员（`processEmployeeFacts.ts:159-172`） |

索引：`(user_id, unit_id)`。

### 3.4 `observation_definitions`

`(subject_kind, subject_id, revision)` → `catalog_json`，内容：
- 环节名称、嵌套与顺序、循环与扇出上限、脑图分类；
- 完整的冻结定义（画布）；
- 数字员工的区域与工作项目录。

工作组的名册与模式按任务存，不在这里（§2.2 #5 #6）。

### 3.5 `observation_statistic_jobs`

| 列 | 说明 |
| --- | --- |
| `job_id` PK | |
| `share_key`、`viewer_key`、`request_json` | |
| `state` | pending / running / done / failed / canceled |
| `progress_done`、`progress_total`、`progress_label` | |
| `result_json` | 全部关注面与全部分组 |
| `change_mark` | |
| `watchers_json` | |
| `created_by`、`created_at`、`started_at`、`finished_at`、`expires_at`、`error` | |

索引：`(share_key, state)`、`(expires_at)`。任务行由主线程写，读 Worker 只回报进度（§9）。

### 3.6 `observation_projection_state`（键值）

- 回填游标与覆盖范围；
- 投影代次 `generation`：每次启动加一；
- 各范围的版本号：持久化，托管的备用实例从这里读，§10；
- 最近一次完成的排空时间；
- 最近一次滚动复核；
- 保留期作业的最近运行时间；
- 积压与延迟；
- 按（范围、日）的变化标记。

### 3.7 量级与写入流量

**体量（PostgreSQL 满量一年）**：

| 表 | 行数 | 体量 |
| --- | --- | --- |
| units | 520 万 | |
| facts | 约 1.6～2.1 亿行 | 按实测每行约 126 字节含索引，约 20～27 GB |
| viewers | 约 1,500 万 | |

- 合计约 25～30 GB / 年，约为原始事实的 0.3%～1%（参考安装每个任务约 2 MB 有效数据）。
- SQLite 约为其十分之一。

**写入流量**：
- 每次重算只写变了的行。
- 运行中调用的用量不进事实行，所以运行中的单元主要在节点执行状态变化、门的事件、调用受理与结束时才有行变化。
- 估算 PostgreSQL 满量下每秒约 200～500 行写入。
- 集中验证实测 WAL 字节数、死行与自动清理的滞后（plan T19）。

## 4. 投影：每个单元的数字怎么算

1. **取批**：投影作业取一批 `dirty_seq > projected_seq` 的单元，记下各自的 `dirty_seq`。
2. **装配**：
   - 用事实端口批量装配。新增“按 id 批量取任务与交办”的端口：现在只有单个的 `unit` / `case`（`processFacts.ts:215-220,581`）。
   - 复用 `kinds/*.ts` 与 `unitNumbers()`，只做 §2.2 的上下文无关化。
   - 不是单元的任务 id：先用 `ProcessTaskFacts.unit()` 的 `employeeHost` 结果（`processFacts.ts:78-82,220`）映射到所属交办；仍不属于任何单元的，删去其占位行，不计为失败。
3. **展开**：结果交给纯函数 `flattenUnit()` 展开成行，与已有行按 `(kind, row_key)` 比对，得到要插入、更新、删除的行。
4. **写入**：每批不超过 200 个单元合成一个事务。
   - **墓碑与归档**：先查 `deleted_at` 与 `archived_at`，有任一就跳过。防止删除之前装配、删除之后写入的结果复活。
   - **宿主已归档的交办**：保留 `k_source_task` 指向已归档宿主的行，只替换其余的行，并标 `has_archived_hosts`（§7.3）。
   - 写入变了的行。
   - **清标记**：`UPDATE … SET projected_seq = 取批时的 dirty_seq, dirty_first_at = CASE WHEN dirty_seq = 取批时的 dirty_seq THEN NULL ELSE dirty_first_at END …`。取批之后又有新标记的，仍保持待重算（比较后写入）。
5. **提交之后**：推进受影响范围的版本，持久化到 §3.6，再经 `ObservationChangeNotifier` 通知。范围包括全部、该类型、该能力，以及有继承轮次的祖先所在的范围。
6. **定稿**：单元已结束、且清标记时序号相等，才写 `final_at`。
   - 交办另需它的生命周期 outbox 已全部发布：经 digital-employee 的端口查询。
   - 之后的变化照常置标记重算；重开时清 `final_at`。
7. **装配失败**：记 `failures`。连续 5 次失败标 `failure_state='failed'`。
   - 计入健康告警与数据说明；
   - 有过成功投影的，按上次的行计入，并标“统计可能过时”；从未成功的不计入，只在说明里计数；
   - 不阻塞归档（§7.3）。
   - 每日重试一次，任一新信号也会重试。

## 5. 增量维护

### 5.1 置标记

- **持久消费者**（§2.3）与提示都调用同一命令 `markUnits(ids, reason)`：
  - `INSERT … ON CONFLICT DO UPDATE SET dirty_seq = dirty_seq + 1, dirty_first_at = COALESCE(dirty_first_at, now), dirty_reason = 更高的优先级`；
  - 没有行就插入 placeholder 行。
- **消费者**：只按任务 id 置标记，不查其它表。宿主任务到交办的映射在投影作业里做（§4 第 2 步）。
- **祖先**：后代任务的门事件给各层祖先置标记，祖先链在投影作业里经事实端口取。后代的调用记账只推进祖先范围的版本（§2.2 #15）。

### 5.2 投影作业 `observation-projection`

- **循环**：持续排空，模式同 dispatcher（`platform/events/committed/workerDefinitions.ts:80-85`）。
  - 有待重算的就一片接一片地做，每片限时：PostgreSQL 500 ms，SQLite 50 ms。
  - 没有就等唤醒闩，最多 1 秒：置标记时触发唤醒。
  - 在托管部署里只在持有执行权的实例上运行。
- **优先级**：按 `dirty_reason`：transition（状态转移与删除后的祖先）> event / hint > sweep > backfill / archive。
- **节流**：同一单元再次重算的最小间隔为 2 秒，看 `last_projected_at`。transition 不节流。
- **份额**：
  - 回填与归档驱动的重算每片至少占 25% 的时间。积压严重时降到 10%，不为零。
  - 实时部分有空闲时，回填可用满。
- **SQLite**：投影写入占墙钟时间超过 20% 时，延后下一片。

### 5.3 兜底

- 每 60 秒，对运行中的任务（`running`）与进行中的交办（`active`）置 `sweep` 标记，接住丢失的提示。
- 排队、等人处理、阻塞与已中断的单元只经信号变化，不扫。

### 5.4 启动与滚动复核

**启动**：置标记的对象是：
- 所有 `final_at IS NULL` 的 projected 行；
- 所有 `dirty_seq > projected_seq` 的行（本来就是）；
- 自“最近一次完成的排空时间”起结束的单元；
- 事实端口报告的全部未结束单元。

**滚动复核**：每小时对过去 24 小时内结束的单元置低优先级标记，修复丢失的提示与死信。重算结果按行比对，没变的不写。

### 5.5 入流与出流（按实际循环）

**出流**：`单片单元数 / 单片耗时`。目标：
- PostgreSQL：每片 500 ms 内处理 150 个单元，即 ≥ 300 个 / 秒；回填可另开一个并发片，总 ≥ 450 个 / 秒。
- SQLite：每片 50 ms 内处理约 5 个单元，按 20% 的写入占比上限计 ≥ 20 个 / 秒。

**入流（每周 10 万个任务，PostgreSQL）**：

| 项 | 估算 |
| --- | --- |
| 同时运行的单元 | 约 300 个 |
| 状态与门的事件 | 每单元一生约 20 次，约 3 个 / 秒 |
| 节点执行的提示 | 每单元一生约 10 次，约 2 个 / 秒 |
| 调用的受理与结束 | 每单元约 10 次，约 2 个 / 秒 |
| 兜底 | 约 5 个 / 秒 |
| 滚动复核 | 约 4 个 / 秒 |
| 合计 | 约 16 个 / 秒；突发按 10 倍 160 个 / 秒计，仍低于出流 |

每周 1 万个任务（SQLite）按十分之一，约 2 个 / 秒，突发 20 个 / 秒。

**积压**：最老的 `dirty_first_at` 超过 30 秒时，页面显示“统计延迟（约 x 秒）”，`/api/health` 报警。

**回填耗时（暂定）**：

| 部署 | 规模 | 回填份额 | 耗时 |
| --- | --- | --- | --- |
| PostgreSQL | 520 万个单元 | 约 400 个 / 秒（实时部分空闲时） | 约 4 小时 |
| SQLite | 52 万个单元 | 约 15 个 / 秒 | 约 10 小时 |

SQLite 的估算远超 proposal 原先建议的 1 小时，proposal §10 第 2 项按此修改，集中验证实测后再定。

### 5.6 延迟预算（有事件或提示的变化，最坏情况）

| 环节 | 最长 |
| --- | --- |
| 置标记、唤醒 | ≤ 0.1 秒 |
| 等待当前片结束 | ≤ 0.5 秒 |
| 本单元的节流 | ≤ 2 秒 |
| 重算一片 | ≤ 0.5 秒 |
| 推送：每秒最多一帧 | ≤ 1 秒 |
| 前端合并：前沿立即、后沿 1 秒 | ≤ 1 秒 |
| 终点对齐到 1 秒的网格 | ≤ 1 秒 |
| 重取 | ≤ 2 秒 |
| 合计 | ≤ 8.1 秒 |

结果缓存按版本作键，不另设重算间隔（§8.12）。只靠兜底的变化在 60 秒内反映。

## 6. 回填

- **作业**：`observation-backfill`，使用 §5.2 的份额。
- **游标**：任务与交办合并为一个游标，从新到旧。
  - **任务**：经事实端口按（开始时间、id）倒序分页。
  - **交办**：经事实端口按主键倒序分页。交办 id 是 ULID，时间顺序与 `created_at` 一致，不需要新索引：`employee_cases` 没有开始时间索引，加索引会破坏桥接用例的“全部是加表”判据（`tests/rfc401-epoch2-history-bridge.test.ts:65-74`）。
- **覆盖范围** `covered_from`：任务游标与交办游标两者中较晚的时刻，交办按 `created_at` 扣 1 秒的时钟偏差。
  - 适用于所有接口：summary、units、calls、scopes、actual、live 的计数。
  - 时间段完全在 `[covered_from, 现在]` 内才给数字；否则未覆盖部分显示“历史统计建立中 x%”。
  - 对比的上一期同样判定。
  - 调用表与实际消耗不会在回填期间把未回填单元的调用算作“不属于任何单元”：这些时间段不给数字。
- **范围**：开始时间在 366 天内的单元，加上未结束的单元（不论多旧）。升级前已经归档的任务不在数据库里，不在统计里。
- **进度**：已回填数 / 总数，断点续做，`fingerprint` 跳过。
- **归档驱动**：归档挑选时被排除的、未回填的根，由 §7.3 置 `archive` 标记，优先回填。

## 7. 保留、删除与归档

### 7.1 保留期

作业 `observation-retention` 每日运行，上次时间存在 §3.6。

- **删去**：已结束、结束时间早于 `now − 366 天` 的单元；按 `unit_id` 分块删其事实行、可见者行与单元行。
- **不删**：未结束的单元。
- **顺带清理**：超过 7 天的墓碑；过期的统计任务。

### 7.2 删除

- **端口**：task-execution 新增结构类型 `TaskDeletionObservationPort`，在删除事务内调用，参数是被删子树的任务 id 与子树之外的祖先链。
- **同一事务内**：
  1. 删去子树各单元的行，写墓碑；
  2. 删去其它单元里 `k_ref` 指向被删任务的 `invoked`、继承的 `gate-round` 与 `call-place` 行；
  3. 给祖先链及其交办置 transition 标记。
- **提交之后**（`taskDelete.ts:296-309`）：推进版本、通知。
- **其它路径**：删除恢复路径（`taskDeleteRecovery.ts:249`）同样调用。
- **交办**：HEAD 没有硬删除交办的路径（`modules/digital-employee/infrastructure/persistence/schema.ts:204-211,242-249`）。

### 7.3 归档

- **规则**：归档后照常计入（用户决定）。投影行是这些单元仅有的统计记录，之后不再由事实重算（§15）。
- **未定稿**：任务行存在，且满足下列任一条：
  - 投影行 `final_at IS NULL`；
  - `dirty_seq > projected_seq`；
  - 没有投影行、开始在 366 天内、回填未覆盖。

  `failure_state='failed'` 的视为已定稿。没有投影行且开始早于 366 天的不计入，可以归档。
- **交办的宿主任务与工具任务**：它们是独立的根任务（`hostTaskLaunch.ts:121-150`），会被单独挑中归档。
  - `unfinalizedUnits` 经 `host-ref` 行映射到所属交办：交办未定稿时，排除这些树。
  - 交办已定稿后它们可以归档；之后这个交办若有新信号，按 §4 第 4 步保留已归档宿主的行。
- **端口**：task-execution 新增结构类型 `TaskArchiveObservationPort`，有两个方法：
  - `unfinalizedUnits(ids)`：挑选候选时排除未定稿的树。被排除的根由 run-observability 置 `archive` 标记优先处理，扫描越过它们继续往后取（keyset），一次最多越过 `4 × limit` 个（`taskArchiveContentCoordinator.ts:132-179`）。
  - `markArchived(ids)`：在归档事务内写 `archived_at`。
- **接线**：维护 Worker、主进程手动归档与预览三处都接（`taskArchiveRoutes.ts:82,93`；`composition/providerRuntime.ts:412-416`）。维护 Worker 的图里装配一个只读写 `observation_units` 的适配器（D5）。
- **回填期间**：回填从新到旧，最老的归档候选最后才被回填。回填期间归档会因此放慢，靠“归档驱动”的优先回填（§6）推进。
- **页面**：已归档单元的行不可点开“全过程”。

## 8. 查询层

### 8.1 原则与预算

- **聚合**：每个响应由一组 SQL 在 projected 行上算出，没有单元上限。合计在 SQL 里求；比率在 TypeScript 里由合计得出（`observationMetricValue`，`packages/shared/src/schemas/observability.ts:799-930`）。
- **运行中调用的用量**：查询时把 `observation_calls` 里运行中的调用，经 `call-place` 行与 `observation_call_models` 加到合计上。运行中的调用受并发约束，数量少。
- **固定周期的终点**：按墙钟对齐到 1 秒。
- **每页预算**：一页最多 40 个查询。分组按维度惰性加载（§8.4）。
- **并发**：
  - PostgreSQL：页面查询最多占 4 个连接，统计任务另占最多 2 个。连接池默认 16（`packages/shared/src/schemas/config.ts:62`）。
  - SQLite：页面读在一个读 Worker 里，统计任务在另一个读 Worker 里，各用一个只读连接（WAL 下与写入并发）；主线程只等结果（D6）。

### 8.2 方言能力 `orderedRank`

- **PostgreSQL**：`percentile_disc(ARRAY[…]) WITHIN GROUP (ORDER BY v)`。
- **SQLite**：`ROW_NUMBER() OVER (PARTITION BY … ORDER BY v)` 加计数；单组时用 `ORDER BY v LIMIT 1 OFFSET k-1`。
- 两者都取秩 ⌈p·n⌉。两种引擎各有用例，并登记进能力矩阵（`capabilities.ts:11-15`；`rfc359-engine-capabilities`）。

### 8.3 数字的规则表

规则表 `OBSERVATION_FIGURE_RULES` 在 domain 里集中，每条给出样本（哪种 `kind`、什么过滤）、聚合、切面规则与对照的现有实现。覆盖：
- `domain/process/measures.ts:205-402,559-633`、`parts.ts:8-244`、`breakdown.ts:147-450`、`stageSummary.ts:96-272`、`gateSummary.ts`、`gatePeople.ts`、`hints.ts`、`unitView.ts:219-271`、`buckets.ts:42-68`；
- 三个 `kinds/*.ts` 的类型汇总；
- `unitList.ts`、`liveState.ts`、`callRows.ts`、`actualSpend.ts`。

要点（v2 已列的单元样本、切面、两切面叠加、门、类型附加等规则沿用，此处只列补充）：

**变化图**：时间段的起点与查看者时区对齐，同 `observationBucketStart`（`observability.ts:320-355`）。`tzOffset` 以分钟给出，先换成毫秒：
- `1h`、`3h`、`day`：`floor((started_at + tz) / L) × L − tz`；
- `week`：从周一开始，即 `floor((started_at + tz − 4 天) / 7 天) × 7 天 + 4 天 − tz`。1970-01-01 是周四。

两种引擎都有与 TypeScript 实现逐项对照的用例。

**明细**：
- 过滤：状态、来源、负责人、版本（`unitList.ts:160`）、名称或 id（在 `name_folded` 上）；
- 排序与并列同现在（`unitList.ts:211-217`）。

**调用表**：
- 样本是时间段内开始的单元的全部调用（不论调用何时发生），加上时间段内的平台调用（`callRows.ts:555-583`）；
- 名称取本页单元的（`callRows.ts:317-326,426-433`）。

**当前**：
- 不属于单元的任务的告警，现在就被排除（`liveState.ts:14-19,214-216`），保持不变；
- 告警只来自单元的 `alert` 行。

**已解决的告警**：来自 `alert` 行，按检出时间倒序、再按 id，分页（现在取最近 50 条，`observationSummary.ts:322-334`；`unitAlerts.ts:27-35`）。

### 8.4 汇总与分组

- **完整与不分页**：分组行完整返回，不分页、不截断、不合并为“其他”。表格照现在在客户端排序与翻页，合计行与占比的基数由服务端给出的整个维度的合计计算（`BreakdownTable.tsx:139-161,289-311`）。
- **惰性加载**：环节与原因的分组总是返回。名称与概览依赖它们（`StageOverview.tsx:416-417`；`HintsCard.tsx:59-62`；`capabilityCardsModel.ts:214-222`），现在它们也从不截断（`breakdown.ts:433-434`）。其它维度按当前关注面返回，其余经 `breakdown` 参数按需取。
- **“只看”的候选**：另由轻量的去重查询给出每个维度的键与名称（`ObservationScopeBar.tsx:255-277`），不依赖分组。
- **提示**：
  - 全部或类型范围：对单元数 ≥ 5 的能力，用按能力分组的查询一次算出所需各项。
  - 按（能力、时间段、能力版本）缓存，一个能力有变化只重算它。
- **对比**：
  - 上一期：起点早于保留期或未覆盖时说明而不给数字。
  - 按版本：空版本归入对照组。

### 8.5 可见范围

- **能看全部**：直接查。
- **只能看部分**：连接 `observation_unit_viewers`（负责人、协作者、观察者、交办成员），归档的单元照样可见。一页超过 2 秒时走后台统计任务（§9）。
- **平台调用**：同现在（`scopeLoader.ts:281-283`）。
- **查看者相关的展示**：读取时套用，规则同现在。

### 8.6 结果缓存

- **形式**：进程内 LRU，256 项；两个 SQLite 读 Worker 各有一份。
- **键**：
  - 规范化的请求；
  - 查看者：`all` 或用户 id；
  - 对齐后的终点；
  - 所涉范围的版本：从 §3.6 读，托管的备用实例同样适用。
- **合并**：相同键的并发请求合并为一次计算。
- **不缓存的**：依赖“此刻”的值（运行中单元的历时、最久等待）每次现算；名称在 5 秒内刷新。

## 9. 后台统计任务

- **用于**：
  - 自定义时间段的汇总：一次算出全部关注面与全部分组，所以切换关注面不会重跑；
  - 只能看部分、且超过 2 秒的汇总。
- **不用于**：明细与调用表直接分页查询；能看全部的查看者的固定周期。
- **恰好等于固定周期的自定义时间段**：按固定周期处理。
- **接口**（在 `observabilityRoutes.ts`）：

| 方法 | 作用 |
| --- | --- |
| `POST /api/observability/jobs` | 创建 |
| `GET /api/observability/jobs/:id` | 状态、进度、结果 |
| `DELETE /api/observability/jobs/:id` | 取消 |

  三者都登记进 MCP 面账本与契约注册。
- **`share_key`**：范围、时间段、`tzOffset`、对比与拆分、“只看”、属性过滤、查看者，不含关注面。
  - 有进行中的就复用，并加入关注者；
  - 有已完成且未过期的就直接返回。
- **取消**：只移除调用者的关注；没有其他关注者时才真正停止。
- **落后**：时间段内某日的变化标记超过 `change_mark` 时，标“统计之后有新变化”，可重新统计。
- **进度**：按步骤给出百分比与步骤名称；只能看部分时，第一步是数可见单元。
- **执行**：作业 `observation-statistic-jobs`，同时最多 2 个。
  - PostgreSQL：用任务的连接份额。
  - SQLite：在任务读 Worker 里执行，进度与结果经消息交回主线程写入。
  - 结果保留 24 小时。
  - 重启时把运行中的标为失败。
- **只能看部分的查看者自动刷新**：最多每 10 秒一次，同一 `share_key` 合并。

## 10. 推送 `/ws/observation`

- **门禁**：升级时校验 `tasks:read`，模式同 `memory-distill-jobs` / `presence`（`ws/registry.ts:829-846,915-929`）。
- **登记**：路径与帧在 `packages/shared/src/schemas/ws.ts`，登记进路径清单与两个互锁用例（`rfc152-ws-paths-interlock.test.ts:17-36`；`rfc152-ws-channel-registry.test.ts:99-121`）。该用例记着 2026-10-14 退役的观测通道（`:34`）；新通道用不同路径，并注明它取代什么。
- **帧**：

| 帧 | 内容 |
| --- | --- |
| `observation.changed` | `{ changed: [{ scope, version }], at }`，只含变了的范围，每秒最多一帧 |
| `observation.job` | `{ id, state, done, total, label }` |
| `observation.backfill` | `{ done, total, coveredFrom }` |
| `observation.lag` | `{ seconds }` |

- **托管的备用实例**：不跑投影，每秒从 §3.6 读版本，变化时向自己的客户端发帧。
- **前端**：新 hook 建在 `useWsInvalidation` 上，`coalesceMs` 1000（前沿立即，`useWsInvalidation.ts:36-42,51-56,110-123`），使对应范围的 summary / units / calls / live / scopes / actual 失效。
- **断线**：断线期间每 30 秒重取一次（refetch interval）；重连时 `reconcileOnOpen`。
- **取代定格**：这取代 RFC-630 §5.9 的“定格同一批”。

## 11. 前端

- **实时与延迟**：“实时 · 更新于 hh:mm:ss”；积压超过 30 秒显示“统计延迟（约 x 秒）”。
- **自定义时间段**：统计任务的进度条（百分比与步骤）、取消、“统计于 hh:mm”、“统计之后有新变化”与“重新统计”；离开再回来按 `share_key` 找回。
- **不给数字的时间段**：回填未覆盖、超出保留期、上一期未覆盖时，用 `<EmptyState>` 与说明。
- **分组**：完整返回，客户端排序与分页；惰性维度按需请求；“只看”的候选来自去重查询。
- **其它列表**：明细、调用表、“当前”列表、告警、已解决告警用页码分页的 `Pagination` 组件（`components/Pagination.tsx:1-4`）。
- **删去的文字**：删去不再成立的说明、对应的 i18n 键与上限常量。文本主题分析的 2,000 个单元输入上限不变（`processTexts.ts:35`；`i18n/observation.ts:940`）。
- **已归档单元**：标记并不可点开；统计失败的单元在数据说明里计数。
- **进度条**：新增公共 `components/ProgressBar.tsx`，包原生 `<progress>` 并带文字与百分比，数据库迁移页改用它（`components/settings/DatabaseMigrationSection.tsx:543`）。

## 12. 失败模式

| 情况 | 处理 |
| --- | --- |
| 积压 | 最老的 `dirty_first_at` 超过 30 秒：“统计延迟”与健康告警 |
| 更新丢失 | 比较后写入（§4 第 4 步） |
| 提示丢失 | 兜底（运行中与进行中，60 秒）、滚动复核（24 小时内结束的，每小时）、启动补齐 |
| 持久消费者死信 | 滚动复核兜底、手动重试路由、健康项计数 |
| 数据库迁移冻结 | 提示合并器与投影作业都是可暂停句柄（§2.3） |
| 单元装配连续失败 | 失败终态、健康告警与数据说明；不阻塞归档；每日重试 |
| 删除与写入交错 | 写入前查墓碑 |
| 宿主任务已归档的交办 | 保留宿主的行（§4 第 4 步） |
| 读 Worker 退出 | supervisor 重启；期间读请求返回“统计暂不可用” |
| 统计任务失败或重启 | 标失败、可重试 |
| WS 断线 | 每 30 秒重取 |
| 查询超时 | 改走统计任务 |

## 13. 迁移与发布

- **结构版本**：六张新表各一个 epoch-2 结构历史版本（`db/schema-history/epoch2/0015`～`0020`）。每个版本含契约、SQLite 与 PostgreSQL 计划、PostgreSQL 15～18 的四份目录，用 `scripts/schema-history.ts --append add-table`、`--catalog`、`--check` 生成。
- **同步改动**：
  - `infrastructure/persistence/schema.ts`、`composition/schema.ts`、`bootstrap/persistenceSchema.ts` 的导出与解构；
  - `bootstrap/targetSchemaRoster.json`；
  - 发布升级种子：手写的业务行，`historyExpectations` 每表一项 `{table, rows: []}`（`seeds/epoch2/0014.json:83-88`）；
  - 独立手写的映射预言与 `rebuildMeaning`；
  - `activeTableCount` 由 246 改为 252；
  - 守卫的表集合。
- **桥接用例**：改为“每对相邻版本各桥接一次”加“根到头一条整链”，用时随版本数线性增长，判据不变。
- **新 Worker 入口**：两个读 Worker 的入口登记进四处：
  - `scripts/build-binary.ts:74-85` 的 `WORKER_ENTRIES`；
  - 编译后路径；
  - 源码 URL；
  - `tests/architecture/rfc294Gates.ts:27-35` 的 `BINARY_ENTRIES`。

  漏一处只会在发布的二进制里失败（`docs/dev-gotchas.md:1063-1068`）。
- **升级**：新表在升级后为空，由回填填充，不延长升级窗口。六个版本约给升级后的库加 14 MiB。CI 走 full 档。

## 14. 测试策略

1. **口径对照（AC-2）**：在不超过 2,000 个单元的夹具上，对规则表每一行，按以下维度随机抽取组合，新查询层与旧内存引擎逐项相等：
   - 范围；
   - 关注面；
   - 时间段与时区，含按周；
   - “只看”与“按…看”的叠加；
   - 两种对比；
   - 两种可见范围。

   覆盖的接口与内容：
   - summary：数字、分位数、分组行与次序、变化图、门的细项、按处理人、提示、被调起的任务；
   - `/units`、`/calls`、`/live`、`/scopes`、`/actual`；
   - 名称与标签；
   - 能力详情：环节行、成员、工作项、来源、版本。

   数字员工按自身版本的几项，对照按自身版本装配的独立实现。两种数据库都跑。
2. **展开与比对**：`flattenUnit()` 与行比对的用例，覆盖四种单元、每种 `kind`。
3. **增量维护**：
   - §2.3 每一行的变化在预算内反映；
   - 比较后写入：在装配与写入之间提交的变化不丢，单元不会在它之前定稿，可用调用的 `finish()` 与终态时作废反问两个真实时序复现；
   - 交办从阻塞回到进行中，在预算内可见；
   - 事件已接受、片结束前停机、16 分钟后重启，单元定稿；
   - 重开后清除定稿；
   - 负责人、协作者、观察者的变化；
   - 后代的门事件让祖先重算；
   - 优先级、节流与份额；
   - 积压告警；
   - 两个持久消费者各由生产方工厂创建：`committed-event-consumer-delivery-parity`；
   - 迁移冻结期间不写：`rfc349-sqlite-daemon-pausable-writers`。
4. **删除与归档**：
   - 同事务清理与墓碑，墓碑阻止复活；
   - 父任务定稿后删子任务；
   - 删除恢复路径；
   - 归档前未定稿（含待重算）的排除、keyset 续扫与扫描上限；
   - 归档驱动的优先回填；
   - 维护 Worker、手动归档、预览三处；
   - 归档后的单元经每日核对与重算触发后仍在；
   - 交办的宿主任务：交办未定稿时排除，已定稿后归档，再有信号时保留宿主的行；
   - 统计失败的单元不阻塞归档。
5. **回填**：
   - 合并游标（交办按 ULID）、覆盖范围在所有接口上的判定、上一期；
   - 重启续做、范围；
   - 回填期间页面与任务执行照常（AC-7）。
6. **保留**：按结束时间清理，未结束的不清，超出保留期的说明。
7. **统计任务**：
   - `share_key`（含 `tzOffset`，不含关注面）、一次算出全部关注面；
   - 关注者与取消、按日落后判定、过期、重启；
   - 恰等于固定周期；
   - 只能看部分的阈值与合并；
   - SQLite 上主线程写进度与结果。
8. **无上限**：超过旧上限的夹具上，分组完整、各列表翻到最后一页、告警与已解决告警全部可见。
9. **价格规则不变（AC-8）**。
10. **方言能力**：`orderedRank` 与变化图的分段表达式，两种引擎与 TypeScript 逐项相等。
11. **接口、推送与前端**：
    - WS 门禁与登记；
    - 备用实例读版本发帧；
    - 断线时每 30 秒重取；
    - 分组完整与客户端排序、合计行；
    - “只看”的候选；
    - 进度条与公共 `ProgressBar`；
    - 删去的文字不再出现；
    - MCP 面账本与契约注册。
12. **规模与持续负载**（plan T19）：
    - **夹具**：
      - 读速：只含投影的满量夹具，PostgreSQL 520 万个单元、SQLite 52 万个，用 SQL 批量生成，每次生成不超过 30 分钟；
      - 回填与写入：带原始事实的抽样夹具，PostgreSQL 5 万个、SQLite 1 万个，按分布放大，实测后外推。
    - **断言**（`AW_PERF_STRICT=1`）：
      - 固定周期 2 秒内打开；
      - 自定义一整年 5 分钟内；
      - 持续目标负载下，提交到页面数据的延迟 p95 ≤ 10 秒：由一个按前端同样的合并与重取逻辑运行的客户端测量，另有一个端到端负载场景；
      - 积压不增长；
      - 5 个页面同时实时刷新时任务写入延迟 ≤ 基线的 1.2 倍；
      - PostgreSQL 的 WAL 字节数、死行与自动清理滞后在预算内；
      - SQLite 事件循环最大延迟 ≤ 100 ms；
      - 回填速度；
      - 投影体量与原始事实之比。
    - 结果记入 plan。
13. **守卫更新**：

| 守卫 | 改动 |
| --- | --- |
| `rfc371-v2-observation-boundaries` | 导入白名单与表集合 |
| `rfc616-process-metrics-boundaries` | 表集合；路由仍三个 |
| `rfc349-sqlite-daemon-pausable-writers` | 投影作业、提示合并器、回填、保留期作业 |
| `rfc284-daemon-cadence` | 节拍 |
| `tests/rfc379-daemon-lifecycle.test.ts` | 作业清单 |
| `rfc389-maintenance-worker-root` | `FACTORIES` |
| `rfc359-engine-capabilities` | 能力矩阵 |
| `rfc152` | 两个 WS 用例 |
| `committed-event-consumer-delivery-parity` | 两个新消费者 |
| `rfc294Gates.ts` | `BINARY_ENTRIES` |
| `architecture/rfc329McpSurfaceLedger.ts` | 三个任务路由 |
| `tests/contracts/registry.ts` | 契约注册 |
| `architecture/guard-manifest.json` | 新守卫 |

若增加了会话的 bundle 键，也同步 `rfc381` / `rfc383` 的 bundle 用例（RFC-616 先例）。

## 15. 偏离与能力影响

| 编号 | 偏离 | 理由 |
| --- | --- | --- |
| D1 | 重新引入派生的统计投影，偏离 RFC-371 v2（`design/RFC-371-run-observability/redesign-v2-20261014.md:10,14,145`）与 RFC-616 的“只按需聚合” | 用户 2026-11-29 了解原因后确认；回应见下表 |
| D2 | 取代 RFC-630 §5.9 的“定格同一批” | 用户要求实时 |
| D3 | 数字员工按交办自身版本判定 | 用户确认（§2.2 #1 #2 #2a） |
| D4 | 新增方言能力 `orderedRank` | 精确分位数在数据库里做 |
| D5 | 维护 Worker 图里装配 run-observability 的只读与归档标记适配器 | 归档在 Worker 里挑选与执行 |
| D6 | SQLite 的统计读在两个 Worker 里、各用只读连接 | 单一同步连接上的长读会阻塞 daemon；页面与后台任务分开，互不排队 |
| D7 | 新增中性合同 `ProcessFactChangeSink`，在多个模块的写入点提交后调用 | 这些写入点没有事件 |

**D1 对 v1 失败模式的回应**：

| v1 的问题 | 本设计 |
| --- | --- |
| 派生数据 194 倍于原始事实 | 一套投影，约为原始事实的 0.3%～1%（§3.7），实测 |
| 积压 32.7 小时 | 持续排空、比较后写入、优先级、节流、回填份额、积压告警与页面提示（§5），持续负载实测 |
| 触发器让节点执行的写入互等 | 不建触发器；不在他域写事务里写投影，删除与归档只做按 id 的删除与标记；按行比对只写变化；运行中调用的用量不进投影；SQLite 的读移出主线程、写入限占比；实测写入延迟、WAL 与死行 |
| 四套派生数据 | 只有投影，加缓存与统计任务的结果 |
| 平台层读他域私有表 | 事实与提示都经中性合同 |

已归档单元的投影行不能由事实重建；以后改投影格式时对这些行就地迁移。

## 16. 风险与退路

| 风险 | 退路 |
| --- | --- |
| 真实形态下页面超过 2 秒 | 先加覆盖索引、精简读取列；仍不够时做可合并的合计预聚合。这是新设计，回到设计门并呈用户确认 |
| 出流不够 | 加大单片、增加并发片；仍不够时同上 |
| SQLite 回填耗时长 | 已在 proposal §10 写为待确认；实测后再定 |
| 口径细节 | 对照用例逐项锁定 |
| 存储与 WAL | 部署说明；366 天清理；实测预算 |

## 附录 A：设计门处置

### 第 1 轮（2026-11-29）

两路检视：A 口径与完整性，B 管线与运维。

| 来源 | 级别 | 问题 | 处置 |
| --- | --- | --- | --- |
| A1 | P0 | 核对与“端口查不到即删”会删掉已归档单元 | `archived_at`，核对与重算跳过 |
| A2 | P1 | 切面数字的列与事实类别不足 | 事实行按类别分开（§3.2），规则表（§8.3） |
| A3 | P1 | 类型附加与提示没有行 | `wrapper` / `wg-*` / `de-*` / `mindmap-call` / `stage-wait`；提示按能力分组 |
| A4 | P1 | 缺名称 | `name`、`subject_name_frozen` |
| A5 | P1 | 调用归属缺列 | `call-place` |
| A6 | P1 | 负责人转移不触发重算 | 提示与可见者表 |
| A7 | P1 | 保留期删掉未结束的单元 | 按结束时间 |
| A8 | P1 | 按自身版本后的汇总单值 | §2.2 #2 |
| A9 | P1 | 统计任务与分页表格 | §9 |
| A10 | P1 | §2.2 漏依赖 | §2.2 |
| B1 | P1 | 消费者接受后重启会丢 | 持久标记与启动补齐 |
| B2 | P1 | 巡检规模与出流没建模 | §5 |
| B3 | P1 | 刷新、缓存与 SQLite 读 | §8 |
| B4 | P1 | 未列 RFC-371 v2 偏离 | D1，用户确认 |
| B5 | P1 | 未定稿排除会卡住或丢掉归档 | §7.3 |
| B6 | P1 | 删除只清本身 | §7.2 |
| B7 | P1 | 归档后定义与部分可见失效 | 定义表与可见者表 |
| B8 | P1 | 计划测不出运维目标 | §14 第 12 项 |

### 第 2 轮（2026-11-29）

两路检视：A 有 5 项 P1、19 项 P2；B 有 7 项 P1、16 项 P2。

| 来源 | 级别 | 问题 | 处置 |
| --- | --- | --- | --- |
| A1 | P1 | 分组分页破坏选择器、名称、客户端排序与合计 | 分组完整返回，环节与原因总在，候选另查，服务端给维度合计（§8.4） |
| A2 | P1 | 已解决告警没有来源 | `alert` 行含已解决（§3.2、§8.3） |
| A3、B4 | P1 | 交办状态来自事件中心，晚于提示写入 | outbox 发布后提示；未发布不定稿；交办纳入兜底（§2.3、§4 第 6 步、§5.3） |
| A4、B5 | P1 | 交办的宿主任务被单独归档 | `host-ref` 映射；交办未定稿时排除；保留已归档宿主的行（§3.2、§4、§7.3） |
| A5 | P1 | 名册规则与现状不符 | 并集算法，名册按单元存（§2.2 #6、§3.2） |
| B1 | P1 | 吞吐模型与轮询循环不符 | 持续排空与唤醒闩、按片限时、回填份额与估算重算（§5.2、§5.5） |
| B2 | P1 | 延迟预算漏环节，测不到页面侧 | 全环节预算 ≤ 8.1 秒（§5.6）；按前端逻辑的客户端与端到端负载场景（§14 第 12 项） |
| B3 | P1 | 标记会丢更新、遮蔽延迟 | `dirty_seq` / `dirty_first_at`，比较后写入（§3.1、§4、§5.1） |
| B6 | P1 | 整单元重写的写入流量 | 按行比对、运行中调用的用量不进投影、实测 WAL 与死行（§3.7、§4、§8.1） |
| B7 | P1 | 一个读 Worker 同时服务页面与任务 | 两个读 Worker、主线程写任务、入口登记四处（§8.1、§9、§13） |

P2 逐条并入正文：
- **A 路**：分别落在 §2.2 #4 #10 #11 #20～#22、§8.3（变化图、过滤、调用表样本、告警）、§8.6、§9、§6 的覆盖范围、§3.1 的 `row_state`、§4 第 7 步、§2.2 的此刻相关值、proposal §8 与 §2.1、§14 第 1 项、§6 的交办游标。
- **B 路**：分别落在 §2.3（消费者 id 与死信、可暂停合并器、写入点与观察者）、§3（保留类别、主键）、plan T3、§7.3、§4 第 2 步、§3.1 的优先级列、§5.1、§10（断线、备用实例）、§6、§13 的桥接用例、§8.1 的连接份额、§14 第 12 项的夹具。

## 附录 B：`observation_unit_facts` 各类别的列

实现时由 `domain/process/factRows.ts` 的一张类型表定义每种 `kind` 用到的列与 `row_key` 的组成。对应关系以 §2.1 的集合与 §8.3 的规则为准，集中验证前由对照用例锁定。
