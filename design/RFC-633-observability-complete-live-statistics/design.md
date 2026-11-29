# RFC-633 技术设计：每个单元的统计投影 + 数据库内的全量聚合

- 状态：Draft，第 2 版（2026-11-29）。第 1 版的设计门两路检视都判不通过（附录 A 逐条处置）；与 [proposal](./proposal.md) 一同待批。
- 依据：
  - 设计阶段三份只读调研（单元的事实与各数字的聚合方式、变化信号与后台机制、表与保留流程）；
  - 一次合成数据的性能实测（§2.5）；
  - 两路设计门检视。
- 下文的 `路径:行` 都指 HEAD `b1bc80f74`；后端路径省略 `packages/backend/src/`。

## 0. 结论

1. **每个单元算一次、存下来**：沿用 RFC-616 的过程引擎，对单个单元装配事实、算出它的全部数字。把它的每一类事实集合原样展开成 run-observability 自有的投影行：执行、节点执行、调用切片、模型切片、包装器调用、人工门轮次与参与人、被调起的后代、调用归属、操作记录、工作组的轮次与成员、数字员工的轮次与工作项等。
2. **页面的数字都由 SQL 在投影上全量现算**：不设单元上限；分位数用数据库排序取精确值，规则同最近秩 `domain/statistics.ts:6-10`。§8 逐项给出每个数字的样本、过滤与聚合，对应现有的 TypeScript 函数；旧的内存引擎留作对照实现，逐项校验相等。
3. **增量维护**：
   - 持久事件的消费者在投影表上置“待重算”标记，持久、幂等；
   - 没有事件的写入点经新的中性合同 `ProcessFactChangeSink` 在提交后发“有变化”提示；
   - 每 60 秒对运行中的单元做一次兜底重算；
   - 启动时补齐全部未定稿与待重算的单元。
   - 按入流与出流建模（§5.5）：每个单元在运行中最多每 5 秒重算一次，积压有上限并在页面显示。
4. **实时**：
   - `/ws/observation` 推送“哪些范围变了”；
   - 服务端把固定周期的终点对齐到投影版本时刻，结果可在查看者之间共享；
   - 每个视图最多每 5 秒重算一次；
   - SQLite 的统计读在独立的只读连接上、在 Worker 里执行，不阻塞 daemon。
5. **自定义周期**：走后台统计任务（进度、取消、结果保留 24 小时、同可见范围共用），只用于汇总；列表与调用表直接分页查询。
6. **回填**：升级后从最近的单元往前回填，进度可见，可续做；完全落在已回填范围内的时间段才给数字。
7. **与 RFC-371 v2 的关系**：v2 删除了 v1 的增量投影、计算缓存与 WS 版本推送，并定下“按需聚合、不建派生表”。用户 2026-11-29 在了解原因后确认按投影方案继续。本设计逐条回应 v1 的失败模式（§15 D1）：
   - 派生体量；
   - 积压；
   - 写入互等；
   - 多套派生数据；
   - 绕开模块边界。

## 1. 目标架构对齐（RFC-294）

**层**：全部新代码在 `modules/run-observability`。

| 层 | 内容 |
| --- | --- |
| `domain/process/` | 纯函数：展开 `flattenUnit()`、样本与过滤规则表、最近秩、读取时套用的定义与归并 |
| `application/process/` | 投影与查询的编排，只经端口，不碰表（`rfc616-process-metrics-boundaries.test.ts:126-143`） |
| `infrastructure/persistence/` | 表 |
| `infrastructure/statistics/` | SQL；方言差异只经能力层 |
| `inbound/http/observabilityRoutes.ts` | 新的任务路由放在已有文件里，`inbound/http/` 保持恰好三个文件（`rfc616-process-metrics-boundaries.test.ts:243-247`） |

**依赖方向不变**：run-observability 只依赖 runtime-management（`design/RFC-294…/design.md:144-157`），不 import 任何其它 context（`tests/architecture/rfc371-v2-observation-boundaries.test.ts:80-113`）。
- 其它 context 的事实继续经 `platform/contracts/processFacts.ts`。
- 新增的变化提示经新的中性合同 `platform/contracts/processFactChanges.ts`；文件名不含 “observ”，见 `rfc371-v2-observation-boundaries.test.ts:44-58`。
- 生产方只依赖这个合同，bootstrap 把它绑到 run-observability 的命令。
- task-execution 的删除与归档端口是 task-execution 自有端口里的结构类型，bootstrap 绑定（先例 `bootstrap/daemonModules/taskExecution.ts:442`），run-observability 不 import task-execution。

**装配**：持久消费者、生命周期作业、WS 通道、维护 Worker 里的只读与归档适配器，全部在 bootstrap 绑定。
- `modules/run-observability/composition/` 仍只有 `runObservation.ts` 与 `schema.ts`（`rfc616-process-metrics-boundaries.test.ts:232-247`）；
- `modules/run-observability/composition.ts` 有 sha256 锁，不改（`tests/fixtures/rfc395-nonruntime-source-roles.json:30-33`）。

**本 RFC 承担的演进**：run-observability 由“按请求现算”改为“投影 + 查询”两层，查询只读自有表。新增的写入点提示让各域的“事实已变”有了统一出口。不新增 facade，不往 `routes/`、`services/` 加东西。偏离见 §15。

## 2. 现状、约束与实测

### 2.1 单元与事实（调研 A）

**四种单元**：工作流任务、单代理任务、工作组任务、数字员工交办。装配器在 `application/process/kinds/*.ts`，事实来源：

| 来源 | 端口或表 |
| --- | --- |
| task-execution | `ProcessTaskFacts`、`ProcessWorkgroupFacts` |
| collaboration | `ProcessGateFacts` |
| digital-employee | `ProcessEmployeeFacts` |
| run-observability 自有 | `observation_calls`、`observation_operations` |

**装配结果**：`ProcessUnitFacts`（`domain/process/model.ts:384-418`）与 `ProcessUnitNumbers`（`domain/process/unitSummary.ts:37-135`）。

- **标量**：身份与属性、起止、自动时长、用量合计、人工介入、重试等。
- **集合**：

| 集合 | 内容 |
| --- | --- |
| 执行 | 按环节、原因、系统类别、工作组轮次 |
| 节点执行 | 每次一行 |
| 失败码 | 按环节 |
| 门的轮次 | 含参与人 |
| 调用切片 | 按执行，精确 |
| 模型切片 | 一次调用用了两个模型时两边都算（`model.ts:216`） |
| 被调起的后代 | |
| 调用到环节的归属 | |
| 操作记录 | |
| 包装器调用 | 轮数、分片、跨度 |

- **类型附加**：
  - 工作组：模式、轮次、派单来源、成员、协议重试、领队 token 等（`kinds/workgroup.ts:97-112`）；
  - 数字员工：结果、阻塞段、边界点、反馈、每轮时长、返工（`kinds/employee.ts:77-90`）。

### 2.2 今天的数字依赖“本次统计”“查看者”或全局状态的地方，以及本设计的处理

| # | 依赖 | 现在 | 本设计 |
| --- | --- | --- | --- |
| 1 | 数字员工的一次通过、返工、边界点 | 本次统计里该员工最新交办的清单（`kinds/employee.ts:264-274,458-475`） | 按每次交办自己的员工类型版本判定（用户确认），投影时算定 |
| 2 | 数字员工汇总里的单值：类型与版本、区域、工作项目录（名称、顺序、已移除、返工标志）、一次通过是否适用、周期的边界键 | 同上（`employee.ts:264-274,597-626,720-726`；`scopeLoader.ts:411-433`） | 读取时取“所选范围与时间段里、查看者能看到的、最新开始的交办”的版本。工作项按 id 合并；名称与顺序取最新版本，旧版本有、最新版本没有的记为已移除，与现在相同。一次通过的样本只含按自身版本适用的交办 |
| 3 | 工作流环节名称、包装器嵌套、循环上限、脑图分类 | 本次统计里最新单元的定义快照（`kinds/workflow.ts:134-162`） | 读取时取最新单元的定义；定义快照投影进 `observation_definitions`，归档后仍可用（§3.4） |
| 4 | 环节目录的补全：时间段与对比期里任何单元跑过的节点 id 都进目录，决定已移除的环节与顺序 | `workflow.ts:136-160,206-224,319` | 读取时对时间段与对比期的执行行取不同节点 id，与最新定义合并，规则同现在 |
| 5 | 工作组模式 | 最新且有模式的单元（`workgroup.ts:757,830,886-889`） | 每个单元投影自己的模式；读取时按同一规则取 |
| 6 | 工作组成员的名称、角色说明与顺序 | 最新且有名册的单元（`workgroup.ts:290-345`） | 每个单元投影自己的名册快照；读取时取最新的 |
| 7 | 工作组人类成员的归并 | 没有 `tasks:read:all` 时并成 `member-human`（`workgroup.ts:330-335`） | 投影存原始成员键；读取时按查看者归并 |
| 8 | 脑图分类跨能力合并：同一环节键以最新单元所属的能力为准 | `observationSummary.ts:146-155` | 读取时按各能力最新单元的开始时间排序后合并 |
| 9 | 提示的并列次序：按各能力最新单元的次序 | `hints.ts:386` | 读取时用同一次序 |
| 10 | 被调起的任务：排除本身是范围内单元的任务，同一任务以先出现的环节为准 | `domain/process/unitView.ts:220-228`；`observationSummary.ts:566-569` | 读取时对关联行去重。“先出现”按现在的装配次序：单元按开始时间倒序、关联按装配次序，投影保留次序号 |
| 11 | Agent 与模型行的名称取先出现的切片 | `domain/process/breakdown.ts:266-283` | 同 #10 的次序规则 |
| 12 | 继承的门轮次：单元的事实含各层后代的门轮次 | `application/process/sources.ts:225`；`kinds/taskUnits.ts:428` | 后代的门事件同时标记各层祖先待重算（§5.2）；删除后代时祖先重算（§7.2） |
| 13 | 被调起任务的用量取实时调用合计 | `kinds/taskUnits.ts:412-431` | 读取时按后代任务 id 对 `observation_calls` 聚合；后代的调用记账也推进祖先所在范围的版本（§5.2） |
| 14 | 是否有用量记录 | `calls > 0 ∨ started_at ≥ usageSince`（`domain/process/model.ts:323-329`） | 同一规则在读取时求值；`usageSince` 是 `observation_calls` 的最早开始时间 |
| 15 | “已结束”不是终局：retry / resume 会重开 | `packages/shared/src/lifecycle.ts:285-286` | 生命周期事件触发重算并清除定稿 |
| 16 | 只能看部分的查看者看到的“最新单元” | 装配按查看者过滤（`scopeLoader.ts:473-506`） | #2、#3、#5、#6 的“最新”一律在查看者可见的单元里取 |
| 17 | 负责人 | 现在读当时的负责人 | 负责人与协作者、成员投影进 `observation_unit_viewers`，转移时经提示重算（§5.2） |

调研确认，汇总数字从不使用“此刻”推算的值（`调研 A §4`）：进行中的单元不进历时、时间、一次通过、执行时长的样本。用到“此刻”的只有以下几处，读取时由投影存下的开始时间与未关闭区间推算：
- 单元行；
- 按历时排序；
- 单元详情；
- “最久等了多久”。

### 2.3 变化信号（调研 B 与检视）

| 变化 | 现有信号 | 本设计 |
| --- | --- | --- |
| 任务创建、状态转移、节点批量转移 | 持久的 `task.created.v1`、`task.lifecycle-transitioned.v1`、`task.node-statuses-transitioned.v1`（`modules/task-execution/domain/taskLifecycleCommittedEvent.ts:196-237`） | 新增持久消费者 `observation-projection`，结算方式 `durable-effect-recorded`（`platform/events/committed/types.ts:157`） |
| 评审、反问、提问的各步 | 持久的协作事件（`modules/collaboration/infrastructure/collaborationCommittedEvents.ts:196-224`） | 同上 |
| 调用记账（运行中每 3 秒写一次用量，`modules/task-execution/application/callUsageWriter.ts:13`） | run-observability 自己的记账（`application/recordCalls.ts:94-128`） | 模块内提示 |
| 节点执行的插入与一般状态 CAS | 无（`modules/task-execution/infrastructure/nodeRunMintParticipant.ts:115`、`taskLifecycle.ts:113-195`） | `ProcessFactChangeSink` 提示 |
| 工作组房间的消息、派单、确认 | 只有进程内帧（`modules/resource-catalog/infrastructure/workgroupTaskRoomCommands.ts:147-353`） | 提示 |
| 交办的状态、轮次、计量回执、审批、成员、负责人转移 | 只有发往事件中心的 outbox，或没有（`modules/digital-employee/infrastructure/runtimeStore.ts:59-88,600-606,1461`） | 提示 |
| 任务负责人转移、协作者增删 | 无（`modules/task-execution/infrastructure/humanGatePersistenceParticipant.ts:90-97`） | 提示 |
| 人工操作记录 `observe` | run-observability 自己的写入（`modules/task-execution/inbound/http/taskRoutes.ts:394-678`） | 模块内提示 |
| 草稿与追问的更新 | 只有进程内帧 | 提示 |
| 任务删除 | 只有进程内 `task.deleted`（`modules/task-execution/infrastructure/taskDelete.ts:299-309`） | 删除事务内的端口（§7.2） |
| 归档 | 无（删掉整棵任务树，`taskArchiveContentCoordinator.ts:546-553`） | 归档事务内的端口（§7.3） |
| 改价 | 只作用于之后的调用 | 无需处理 |
| 告警的开启与解决 | 维护 Worker 的增量经 bootstrap 转发到 WS（`bootstrap/daemonApplication.ts:531-546`） | bootstrap 在同一处转发给提示 |

**持久消费者的两点约束**：只有追加事件时在生产方清单里的消费者才收得到（`taskLifecycleCommittedEvent.ts:222-228`）；同一聚合按序投递，一条死信会挡住该任务之后的投递（`deliveryPersistence.ts:112-158`）。所以消费者只在自有表上置标记，不查别的表，不会失败（§5.1）。

### 2.4 数据库与平台约束（调研 C）

- 结构历史每个版本只能加一张表（`platform/persistence/schema/history/edgeDiff.ts:149`）。每个版本约给升级后的库加 2.4 MiB（`design/RFC-616-process-metrics/plan.md:291`），并让 `rfc401-epoch2-history-bridge` 的整链用例按版本数的平方增长（`tests/rfc401-epoch2-history-bridge.test.ts:76-83`）。所以本设计只建六张表（§3），并把该用例改成按版本分段（§13）。
- 没有分位数与窗口函数能力（调研 C §2），需要新增方言能力（§8.2）。
- daemon 的 SQLite 是单一同步连接（`platform/persistence/databaseTransaction.ts:31-32`）：
  - 写入与任务执行争用同一连接；
  - 长读会阻塞事件循环。

### 2.5 性能实测（设计阶段，合成数据，本机 10 核 macOS、负载较高、数据常驻内存，偏乐观）

**PostgreSQL 16**：一年 520 万个单元（每周 10 万）、50 个能力；近 90 天 1,285,715 个单元、成功的 1,157,175 个。

| 查询（近 90 天） | 耗时 |
| --- | --- |
| 全部单元的合计 | 194～201 ms |
| 成功单元历时的精确 P50 + P90（`percentile_disc`） | 217～230 ms |
| 按能力分组的精确 P50 + P90（50 组） | 76～104 ms |
| 按切面分组的合计 + 精确分位数（全年 1,978 万行、2.5 GB；近 90 天约 490 万行，30 组） | 415～424 ms |
| 只看一个切面（16.4 万个单元） | 220～243 ms |
| 变化图：91 个日段的计数 + P50 | 122～135 ms |
| 对照：按日分值桶计数 + 桶内定位 | 3.3～6.4 秒（弃用） |

**SQLite**：一年 52 万个单元（每周 1 万）；近 90 天成功的 115,701 个。

| 查询（近 90 天） | 耗时 |
| --- | --- |
| P50（`ORDER BY … LIMIT 1 OFFSET k`） | 8.8 ms |
| P90（同上） | 18.2 ms |
| 按能力分组的 P50 + P90（`ROW_NUMBER` 窗口） | 207 ms |

结论：在投影上直接做精确聚合，单个查询远低于 2 秒。一页需要数十个查询，所以还要：
- 每页的查询预算；
- 并发上限；
- 按视图缓存；
- SQLite 的统计读移出主线程（§8.1）。

真实行更宽、数据不全在内存，集中验证时用真实形态的夹具复测（plan T19），并测持续负载下的延迟与积压。

## 3. 数据模型

新增六张表，属主均为 run-observability，不建指向其它 context 表的外键（删除与归档按 §7 处理）。时间一律用毫秒整数。保留类别：投影类为 `retention.derived`；任务与状态为 `retention.operational`。`retention` 只是元数据，清理由 §7.1 的作业执行（`platform/persistence/schema/dsl.ts:105-118`）。

### 3.1 `observation_units`：每个单元一行

| 列 | 说明 |
| --- | --- |
| `unit_id` PK | 任务 id 或交办 id |
| `unit_kind` | |
| `type` | |
| `subject_id` | |
| `subject_revision` | |
| `subject_name_frozen` | 工作组与单代理能力取冻结的名称（`application/process/observationQueries.ts:123,141`；`application/process/scopeLoader.ts:692,723`）；工作流与数字员工的名称读取时取当前值（`platform/contracts/processFacts.ts:449`） |
| `name` | 单元自身名称，用于搜索与显示（`application/process/unitList.ts:168-169`）；没有能力 id 的单代理任务按 `~` 加名称分组（`domain/process/model.ts:474-480`） |
| `origin` | |
| `owner_user_id` | |
| `host_task_ids` | 仅交办：各轮各次尝试的宿主任务，用于把任务的信号映射回交办（`application/process/kinds/employee.ts:119-125`） |
| `status`、`outcome`、`started_at`、`ended_at`、`limit_canceled`、`waiting` | |
| `open_wait_since`、`open_wait_kind`、`open_blocked_since` | 进行中单元的未关闭区间，读取时推算 |
| `auto_ms`、`lead_ms`、`wait_ms`、`other_ms`、`waits_json` | 已结束单元的时间分解 |
| 用量合计 | `calls`、`calls_ended`、`calls_failed`、`calls_incomplete`、`calls_unpriced`、四类 token、`cost_nano` |
| 计数 | `runs`、`failed_runs`、`interrupted_runs`、`auto_retries`、`manual_retries`、`failed_wrappers`、`runs_without_cause`、`recoveries`、`operations`、`interventions`、`gate_rounds_json` |
| `first_pass`、`token_sample`、`workgroup_mode` | |
| `type_json` | 类型附加的单元级标量，如工作组预算与派单来源、数字员工的结果桶、边界点、反馈 |
| 投影状态 | `fingerprint`、`computed_at`、`dirty_since`、`final_at`、`archived_at`、`deleted_at`（墓碑）、`failures`、`failure_state` |

**索引**：
- `(started_at)`、`(type, started_at)`、`(type, subject_id, started_at)`：时间段；
- `(status, started_at) WHERE ended_at IS NULL AND deleted_at IS NULL`：活跃；
- `(dirty_since) WHERE dirty_since IS NOT NULL`：待重算；
- `(final_at) WHERE final_at IS NULL`：未定稿；
- `(type, subject_id, subject_revision)`；
- `(owner_user_id, started_at)`；
- 各排序列加 `(…, unit_id)`：明细排序。

### 3.2 `observation_unit_facts`：单元的事实行

一张表、以 `kind` 区分事实类别，用来控制结构版本数（§2.4）。

**列**：
- 定位：`unit_id`、`kind`、`seq`（装配次序，承载“先出现”规则，§2.2 #10 #11）；
- 冗余的过滤列：`started_at`、`type`、`subject_id`、`unit_status`、`unit_succeeded`、`unit_ended`；
- 键：`k_stage`、`k_related_stage`、`k_cause`、`k_system`、`k_agent`、`k_runtime`、`k_model`、`k_round`、`k_member`、`k_item`、`k_code`、`k_run_id`、`k_node_run_id`、`k_ref`；
- 数值 `n_*`：执行、结束、失败、中断次数，调用与其结束、失败、不完整、未计价数，四类 token，成本，`active_ms`，`duration_ms`，轮数，分片数，失败分片，等待、处理、响应时长，计数器等；
- 时间：`t_start`、`t_end`、`t_open`、`t_close`；
- `j_extra`：少用的字段，如门的 18 个计数、脑图分类。

**`kind` 与它用的列**，逐项对应 §2.1 的集合，附录 B 给出完整列表：

| `kind` | 对应 |
| --- | --- |
| `execution` | 执行：环节、原因、系统类别、工作组轮次 → 次数与 `active_ms` |
| `run` | 节点执行或交办的轮次：环节、原因、系统类别、轮次、起止、状态、失败码 |
| `call-slice` | 调用切片：环节、原因、系统类别、run、节点执行、Agent、运行时 → 调用计数、时长、token、成本 |
| `model-slice` | 模型切片：同上加模型；允许重叠，计数不相加（§8.3） |
| `wrapper` | 包装器调用：环节、原因、状态、轮数、分片、跨度、失败分片 |
| `gate-round` | 人工门每轮：环节、相关环节、门类型、实例键、序号、作废、继承（后代任务 id）、开启与关闭、结果、决定人、18 个计数、等待、处理、响应、返工、脑图节点与分类 |
| `gate-person` | 每轮每人：意见数、答复数、响应时长 |
| `stage-wait` | 每个（单元、环节）等待区间的并集，用于 `gateWaitMsPerUnit`（`domain/process/stageSummary.ts:146-167`） |
| `invoked` | 被调起的后代：后代任务 id、环节、深度 |
| `call-place` | 调用归属：调用 id → 环节、原因组、系统类别（按归属）、节点 id、第几次执行（`application/process/callRows.ts:111-160,373`） |
| `operation` | 操作记录：动作、对象、操作人、首次与末次时间 |
| `wg-round` | 工作组每轮：派单数、首次开始、末次完成、token、领队 token（`workgroup.ts:466-515,644-674`） |
| `wg-member` | 工作组每个成员：在册、派单、反问轮次、协议重试（`workgroup.ts:521-560,676-744`） |
| `wg-roster` | 名册快照：成员名称、角色说明、顺序（§2.2 #6） |
| `de-round` | 数字员工每轮：工作项、时长、尝试次数（`employee.ts:373-377,654-655`） |
| `de-block` | 阻塞段 |
| `de-approval` | 审批（`employee.ts:667,730-749`） |
| `mindmap-call` | 脑图追问生成的调用（`domain/process/gateSummary.ts:306-324`） |
| `alert` | 该单元当前未解决的告警（§8.6） |

**索引**，都是部分索引，`where kind = …`：
- `(kind, started_at)`；
- `(kind, k_stage, started_at)`；
- `(kind, k_agent, started_at)`；
- `(kind, k_model, started_at)`；
- `(kind, k_ref)`：`invoked` 与 `call-place` 的反查；
- `(unit_id)`。

### 3.3 `observation_unit_viewers`

`(unit_id, user_id, role)`，role 为 owner / collaborator / member，可见规则同事实端口：

| 单元 | 可见 |
| --- | --- |
| 任务 | 负责人或协作者 |
| 交办 | 负责人或成员 |

来源：`modules/task-execution/infrastructure/taskAuthorization.ts:125-135`；`modules/digital-employee/infrastructure/processEmployeeFacts.ts:159-172`。

有了这张表，只能看部分的查看者的统计也是 SQL 连接，归档后照样可见（§8.9）。索引：`(user_id, unit_id)`。

### 3.4 `observation_definitions`

`(subject_kind, subject_id, revision) → catalog_json`，内容：
- 环节名称、嵌套与顺序、循环与扇出上限、脑图分类；
- 工作组的名册与模式；
- 数字员工的区域、工作项目录与标志。

投影单元时写入它所用版本的目录，已有则跳过。读取时 §2.2 #2～#6 从这里取，任务归档后仍可用。

### 3.5 `observation_statistic_jobs`

| 列 | 说明 |
| --- | --- |
| `job_id` PK | |
| `share_key` | 规范化的请求，§9 |
| `viewer_key` | `all` 或用户 id |
| `request_json` | |
| `state` | pending / running / done / failed / canceled |
| `progress_done`、`progress_total`、`progress_label` | 进度 |
| `result_json` | 结果 |
| `change_mark` | 计算时该时间段的变化标记，§9 |
| `watchers` | |
| `created_by`、`created_at`、`started_at`、`finished_at`、`expires_at`、`error` | |

索引：`(share_key, state)`、`(expires_at)`。

### 3.6 `observation_projection_state`（键值）

- 回填游标与 `covered_from`；
- 回填进度；
- 投影的代次 `generation`：每次启动加一，与递增计数一起组成范围版本，避免重启后版本号重复；
- 最近一次完成的 tick 时间；
- 积压与延迟的最近值；
- 按（范围、日）的最近变化标记：自定义结果“是否落后”只看其时间段内的日。

### 3.7 量级

**PostgreSQL 满量一年**：

| 表 | 行数 | 体量 |
| --- | --- | --- |
| units | 520 万 | |
| facts | 按每单元约 30～40 行估算，约 1.6～2.1 亿行 | 按实测每行约 126 字节（含索引），约 20～27 GB |
| viewers | 约 1,000 万 | |
| definitions | 数千 | |

合计约 25～30 GB / 年。

- **与原始事实相比**：参考安装平均每个任务约 2 MB 有效数据（537 个任务 1.07 GB），投影约为原始事实的 0.3%～1%。RFC-371 v1 的派生数据是原始事实的 194 倍。
- **SQLite**：约为 PostgreSQL 的十分之一。
- **备份**：随之增长。
- 集中验证时实测并记入 plan。

## 4. 投影：每个单元的数字怎么算

1. **入口**：`projectUnits(unitIds)`（application）。
   - 按类型分批，用事实端口装配。需要新增“按 id 批量取任务与交办”的端口（现在只有单个的 `unit` / `case`，`platform/contracts/processFacts.ts:215-220,581`）。
   - 复用 `kinds/*.ts` 的装配器与 `unitNumbers()`，只做 §2.2 列出的上下文无关化：
     - 数字员工按自身版本；
     - 工作流保留节点 id；
     - 工作组保留原始成员键并投影名册；
     - 继承轮次照现在装配。
   - 结果交给纯函数 `flattenUnit()`（domain）展开成 §3.1～3.4 的行，对比 `fingerprint`，没变的不写。
2. **写入**：每批不超过 200 个单元合成一个事务。
   - 每个单元先查墓碑（`deleted_at`）与归档标记，有任一就跳过：防止删除之前装配、删除之后写入的结果复活。
   - 删去旧的事实行与可见者行，批量插入新行（`platform/persistence/batchInsert.ts:43-63`），清 `dirty_since`。
   - 已归档的单元不再投影：事实已不在。
3. **提交之后**：推进受影响范围的版本。范围包括全部、该类型、该能力，以及祖先所在的范围（§2.2 #12 #13）。再经端口 `ObservationChangeNotifier` 通知，bootstrap 绑到 WS（§10）。
4. **定稿**：单元结束、且不再有待处理的变化时，写 `final_at`。
   - 之后的变化（重开、门的决定、负责人转移、迟到的计量回执）照常经信号置“待重算”，重算后保持定稿。
   - 重开时清 `final_at`。
5. **装配失败**：记 `failures`。连续 5 次失败后标 `failure_state = 'failed'`：
   - 不再自动重试，计入健康告警（§12）；
   - 归档时视为已定稿（§7.3），免得卡住归档；
   - 页面在数据说明里列出“有 N 个单元统计失败”。

## 5. 增量维护

### 5.1 待重算标记（持久）

- **持久消费者** `observation-projection`：加入 task-execution 与 collaboration 的消费者清单。
  - 在自有表上把相关单元的 `dirty_since` 置为“此刻”：没有行就插入一行只含 id 的占位行，有则只更新。不读其它表，必然成功。
  - 交办的映射（宿主任务 → 交办）不在消费者里做，由投影作业做：消费者只按任务 id 置标记；投影作业遇到“交办宿主任务”时经 `host_task_ids` 映射到交办。
  - 结算方式 `durable-effect-recorded`。投递接受之前，效果已经落库（`platform/events/committed/dispatcherWorker.ts:190-191` 在 `handle` 返回后接受）。
- **提示**：`ProcessFactChangeSink.changed(refs)` 在生产方提交之后调用，bootstrap 绑到同一个“置标记”命令，所以提示同样落在 `dirty_since` 上。
  - 提示本身不保证送达，例如提交后、调用前进程退出。兜底是 §5.4。
  - 同一单元的提示在进程内合并。
- **祖先**：后代任务的门事件与调用记账，同时给各层祖先置标记。祖先链由事实端口按任务取，投影作业里做，不在消费者里做。

### 5.2 投影作业 `observation-projection`

生命周期轮询作业，按 `bootstrap/daemonProviderRuntimeHandles.ts:130-190` 的模式，节拍 1 秒。在托管部署里只在持有执行权的实例上运行。每个 tick：

1. **取一批**：从 `dirty_since IS NOT NULL` 里按优先级取一批，每批最多 200 个：
   1. 状态转移与删除后的祖先；
   2. 其它事件与提示；
   3. 运行中的周期性重算。
2. **单元节流**：运行中的单元最多每 5 秒重算一次，调用每 3 秒的用量写入在此合并。状态转移，包括结束，不节流。
3. **回填配额**：每个 tick 至少留 20% 的单元给回填（§6），积压时回填不会饿死。
4. **SQLite**：每个写事务限 50 ms（按单元数切分）；投影写入占墙钟时间超过 20% 时延后下一 tick，限制与任务执行争用。

### 5.3 兜底重算

每 60 秒，对状态为运行中的单元（`running`，不含排队、等人处理与已中断）置标记，接住丢失的提示。运行中的单元数受并发约束；等人处理与已中断的单元只会经信号变化。

### 5.4 启动

启动时置标记：
- 所有 `final_at IS NULL` 的行；
- 所有 `dirty_since IS NOT NULL` 的行（本来就是）；
- 自“最近一次完成的 tick 时间”（§3.6）起结束的单元；
- 事实端口报告的全部未结束单元。

所以“结束前 1 秒崩溃、停机 16 分钟”的单元会在启动后定稿。

### 5.5 入流与出流

**每周 10 万个任务（PostgreSQL）**：

| 项 | 估算 |
| --- | --- |
| 结束的单元 | 约 10 个 / 分钟 |
| 同时运行的单元 | 按平均 30 分钟历时约 300 个 |
| 周期性重算（每单元每 5 秒一次） | 至多约 60 个 / 秒 |
| 状态转移与门的事件 | 每单元一生约 20 次，约 3 个 / 秒 |
| 需要的出流 | 约 65 个单元 / 秒 |

**出流目标**：PostgreSQL 单批 200 个单元的装配与写入在 1 秒内完成，即 ≥ 200 个 / 秒，留 3 倍余量。每周 1 万个（SQLite）按十分之一。

**积压告警**：最老的 `dirty_since` 超过 30 秒时：
- 页面显示“统计延迟（约 x 秒）”；
- `/api/health` 的运行观测项报警。

**长期积压**：超过 10 分钟时，暂停回填，并把运行中单元的节流放宽到 30 秒。

上述各项在集中验证中按持续负载实测（plan T19）。

### 5.6 延迟预算（有事件或提示的变化）

| 环节 | 最长 |
| --- | --- |
| 置标记 | 即时 |
| 投影 tick | ≤ 1 秒 |
| 一批重算与写入 | ≤ 1 秒 |
| 运行中单元的节流 | ≤ 5 秒 |
| 推送合并 | ≤ 1 秒 |
| 页面重取 | ≤ 2 秒 |
| 合计 | ≤ 10 秒 |

只靠兜底（提示丢失）的变化在 60 秒内反映。

## 6. 回填

- **作业**：生命周期轮询作业 `observation-backfill`，使用 §5.2 的配额。
- **顺序**：按（开始时间、id）倒序，用任务与交办合并后的同一游标：
  - 任务经事实端口按开始时间分页；
  - 交办数量少，按主键整批列出后在内存里排序合并，因为 `employee_cases` 没有开始时间索引，而加索引会破坏桥接用例的“全部是加表”判据（`tests/rfc401-epoch2-history-bridge.test.ts:65-74`）。
- **游标与覆盖范围**：写入 `observation_projection_state`。`covered_from` 是“这之后开始的单元已全部投影”。
- **可用性**：
  - 时间段完全在 `[covered_from, 现在]` 内：照常给数字；
  - 否则：未覆盖部分显示“历史统计建立中 x%”，不给数字。
  - 对比的上一期同样判定，未覆盖时说明“上一期建立中”。
- **范围**：
  - 开始时间在 366 天内的单元；
  - 未结束的单元不论多旧都回填：“当前”与未结束列表不受时间段限制。
  - 升级前已经归档的任务不在数据库里，不在统计里（§7.3）。
- **进度**：已回填的单元数 / 总数，总数在回填开始时计得；断点续做；`fingerprint` 跳过已投影的。
- **预估**（暂定）：
  - 来源：沿用 RFC-630 实测的装配速度（进程内 SQLite，2,000 个单元约 280 ms 含汇总）加写入与往返；
  - PostgreSQL 520 万个约 2～4 小时；
  - SQLite 52 万个约 30～60 分钟；
  - 集中验证时实测，proposal §10 第 2 项按实测确认。

## 7. 保留、删除与归档

### 7.1 保留期

作业 `observation-retention` 每日运行，上次运行时间存在 §3.6，重启不会重置。它分批删去：
- **对象**：已结束且结束时间早于 `now − 366 天` 的单元及其所有行；
- **不删**：未结束的单元；
- **批量**：每批按 `deleteByCandidates` 上限（`platform/persistence/capabilities.ts:55-68`）；
- **顺带**：过期的统计任务与墓碑。

### 7.2 删除

- **端口**：task-execution 在 `application/ports` 新增结构类型 `TaskDeletionObservationPort`，同 `TaskDeletionCollaborationPort`（`modules/task-execution/application/ports/taskDeletionCollaboration.ts:1-17`）。删除事务内传入被删子树的任务 id，以及该子树之外的祖先链。
  - bootstrap 绑到 run-observability 的命令，同一事务内：
    1. 删去子树各单元的投影行并写墓碑（`deleted_at`）；
    2. 删去其它单元里指向被删任务的 `invoked`、继承轮次与调用归属事实行；
    3. 给祖先链及其交办置“待重算”。
  - 现在的引擎在任务消失后不再计入它（`modules/task-execution/infrastructure/processTaskFacts.ts:341`），这样保持一致。
- **提交之后**：在删除的提交后位置（`taskDelete.ts:296-309`）推进范围版本、发通知。
- **删除恢复路径**：启动时的删除恢复（`taskDeleteRecovery.ts:249`）同样调用。
- **交办**：HEAD 没有硬删除交办的路径（检视确认，只有子表级联，`modules/digital-employee/infrastructure/persistence/schema.ts:204-211,242-249`）。删除交办的宿主任务时按上面第 2 步处理。
- **墓碑**：保留 7 天后清理。
- **兜底**：每日对近 366 天内、未归档的单元 id，分批经端口核对是否存在，删去已不存在的。归档的单元不受影响，因为有 `archived_at`。

### 7.3 归档

- **规则**：归档后照常计入（用户决定）。归档删掉任务的事实（`taskArchiveContentCoordinator.ts:536-552`），所以投影行是这些单元仅有的统计记录；它们之后不再重算（§15 D1）。
- **未定稿**：任务行存在、投影行 `final_at IS NULL` 且 `failure_state` 不是 failed；或者没有投影行、开始时间在 366 天内、且回填还没覆盖到。
  - 没有投影行、且开始早于 366 天的，视为不计入，可以归档。
- **端口**：task-execution 新增结构类型 `TaskArchiveObservationPort`，有两个方法：
  - `unfinalizedUnits(ids)`：挑选候选时排除未定稿的树。扫描越过被排除的根继续往后取（keyset），不再在 `limit * 4` 的窗口里卡住（`taskArchiveContentCoordinator.ts:132-179`）。
  - `markArchived(ids)`：在归档事务内写 `archived_at`。
- **接线**：维护 Worker、主进程手动归档与预览三处都接（`modules/task-execution/inbound/http/taskArchiveRoutes.ts:82,93`；`composition/providerRuntime.ts:412-416`）。维护 Worker 的图里装配一个只读写 `observation_units` 的适配器，不需要事实端口（D5）。
- **页面**：已归档单元的行不可点开“全过程”，提示“已归档，只保留统计”。

## 8. 查询层

### 8.1 原则与预算

- **数据来源**：每个响应由一组 SQL 在投影上算出，按范围、时间段、“只看”、可见范围过滤，没有单元上限。
- **合计与比率**：合计在 SQL 里求；比率在 TypeScript 里由合计得出，沿用 `observationMetricValue`（`packages/shared/src/schemas/observability.ts:799-930`）。
- **固定周期的终点**：由服务端解析，对齐到最近一次投影版本的时刻，再取不超过 5 秒的网格。结果可以在查看者之间共享（§8.12）。
- **每页预算**：一页最多 40 个查询。分组按维度惰性加载：只算当前关注面需要的维度，其余在展开或切换时取。每个视图最多每 5 秒重算一次。
- **并发**：
  - PostgreSQL：运行观测的查询在共享连接池上最多占 4 个连接（池默认 16，`cli/database.ts:113`），给任务执行留余量。
  - SQLite：统计读在 Worker 里的只读连接上执行（WAL 允许并发读），主线程只等结果，不被长读阻塞（D6）。

### 8.2 新的方言能力 `orderedRank`

加在 `platform/persistence/capabilities.ts`，两种引擎各有实现与用例（`capabilities.ts:11-15`；`rfc359-engine-capabilities`）：
- **PostgreSQL**：`percentile_disc(ARRAY[…]) WITHIN GROUP (ORDER BY v)`，取累计分布 ≥ p 的最小值，即秩 ⌈p·n⌉。
- **SQLite**：`ROW_NUMBER() OVER (PARTITION BY … ORDER BY v)` 加分组计数，取秩 ⌈p·n⌉。单组时用 `ORDER BY v LIMIT 1 OFFSET k-1`。
- 方言结构只在渲染器里（`rfc359-w5-t20-dialect-completeness`）。

### 8.3 数字的规则表

在 domain 里集中为一张表 `OBSERVATION_FIGURE_RULES`，每条给出：
- 样本：哪种 `kind`、过滤条件；
- 聚合：求和、计数、去重计数、最大、最近秩；
- 切面规则；
- 所对应的现有 TypeScript 实现，即 AC-2 的对照。

规则表覆盖 `domain/process/measures.ts:205-402,559-633`、`parts.ts:8-244`、`breakdown.ts:147-450`、`stageSummary.ts:96-272`、`gateSummary.ts`、`gatePeople.ts`、`hints.ts`、`unitView.ts:219-271`、`buckets.ts:42-68`，以及 `kinds/workgroup.ts`、`kinds/employee.ts`、`kinds/workflow.ts` 的类型汇总。要点：

**单元样本**

| 样本 | 过滤 |
| --- | --- |
| 单元数 | 整次运行粒度：全部单元；切面粒度：在该切面内有任何事实的单元 |
| 历时 P50 / P90 / 均值 | 成功的单元 |
| 时间分解 | 成功且有自动时长的 |
| 每单元用量 | 已结束且有用量记录的（§2.2 #14） |
| 一次通过 | 成功且有判定的；数字员工按自身版本适用 |
| 人工介入 | 已结束的 |
| 稳定性 | 全部单元 |

**切面规则**（`parts.ts:90-226`）：

| 切面 | 规则 |
| --- | --- |
| 环节 | 该环节及包装器子树（按 §2.2 #3 #4 的目录），执行与节点执行按环节，调用按调用归属 |
| Agent / 模型 / 系统类别 | 经调用切片与模型切片，次数按调用计（`parts.ts:237-242`）；结束、失败与 `runMs` 用调用的结束、失败与时长（`measures.ts:255-331`）；模型行重叠、不相加 |
| 原因 | 经执行与节点执行 |
| 失败码 | 环节含子树；Agent / 模型按调用切片所指的节点执行；原因按节点执行（`parts.ts:119-191`）；环节行的头号失败码与占比（`stageSummary.ts:112-117,237-251`） |
| 包装器环节 | 数自己的调用与跨度，不数内部（`measures.ts:319-326`；`stageSummary.ts:96-111`） |

**两切面叠加**（“只看”加“按…看”，`breakdown.ts:350-417`）：先把每个单元限制到“只看”的切面，再按分组切面求交集。行集合按多重集合并：一个单元在多行里各计一次（`breakdown.ts:433-450`）。

**门**（`parts.ts:219-244`）：

| 项 | 规则 |
| --- | --- |
| 样本 | 本单元自己的、已关闭、未作废的轮次，单元状态不限 |
| 切面 | 整次运行、环节（含子树）、Agent（相关的评审与反问轮）；原因、模型、系统类别不给 |
| 首轮通过 | 序号 1 的评审轮 |
| 反问 | 提问过的单元 |
| 决定结果 | 集合同 `measures.ts:205-217` |
| 门的细项、按门、按处理人 | 跟随“只看”过滤（`observationSummary.ts:519`）；每人响应中位数按 `gate-person` |

**其它规则**

| 项 | 规则 |
| --- | --- |
| 提示与能力详情 | 不跟随“只看”（`observationSummary.ts:537-564`） |
| 对比的上一期 | 用当前时间段的目录约束 |
| 类型附加 | 循环的最大轮数、触顶率、平均轮数，扇出的分片失败率，按 `wrapper` 行（`stageSummary.ts:181-202,262-272`）；工作组按 `wg-round` / `wg-member` / `wg-roster` 与单元的 `type_json`；数字员工按 `de-round` / `de-block` / `de-approval`；脑图追问生成均值按 `mindmap-call` |
| 失败码 | 每个范围取前 10（`measures.ts:556`） |
| 数据说明 | `runsWithoutCause` 等计数照现在给出 |
| 被调起的任务 | 按 `invoked` 去重：排除本身是范围内单元的，同一任务取 `seq` 最小的环节；各任务的用量按任务 id 聚合 `observation_calls`，每个任务只计一次 |

规则表的每一行都有对照用例（§14 第 1 项）。

### 8.4 汇总 `/api/observability/summary`

- **响应形状**：只做这些改动：
  - `note` 去掉 `partial`；
  - 增加覆盖范围与延迟；
  - 分组改为分页的形状；
  - 只返回当前关注面需要的分组，其余由 `breakdown` 参数按需取。
- **变化图**：按查看者时区对齐的时间段（`observability.ts:320-355`），`(started_at + tzOffset) / 段长` 分组。
- **提示**：
  - 能力范围：由该能力的数字给出。
  - 全部或类型范围：对单元数 ≥ 5 的每个能力需要它的完整数字（`observationSummary.ts:278-314`），改为按能力分组的查询，一次算出提示所需的各项。
  - 各能力的结果按能力版本缓存：一个能力有变化只重算它。
- **已解决的告警**：改为分页。
- **对比**：
  - “上一期”是同一组查询换时间段，起点早于保留期或未覆盖时说明而不给数字；
  - “按版本”按 `subject_revision` 拆分，空版本归入对照组，与现在相同。

### 8.5 明细 `/api/observability/units`

- **过滤**：状态、来源、负责人、名称或 id 的子串（`caseInsensitiveLike`）。
- **排序**：开始、历时、成本、人工介入。进行中单元的历时为 `now − started_at`。
- **分页**：页码分页（offset），沿用现在的次序与并列规则（`unitList.ts:211-217`）与公共 `Pagination` 组件（`packages/frontend/src/components/Pagination.tsx:1-4`），给出总数。
- **不受时间段限制的状态**：运行中、等人处理、已中断，同样分页，不设 500 个上限。
- **已归档单元**：标记出来，不可点开。

### 8.6 当前 `/api/observability/live`

- **计数与列表**：活跃单元来自 units 表，分页。
- **最久等待与未关闭轮次**：来自 `gate-round` 行，按开启时间分页；环节名称与处理人规则同现在（`liveState.ts:319-350`）。
- **告警**：
  - 投影时把单元当前未解决的告警写成 `alert` 事实行，告警的开启与解决经提示重算（§2.3）。
  - 范围、可见与分页都由 SQL 在投影上完成，去掉“只看全系统最近 500 条、列出 50 条”。
  - 不属于任何单元的告警照现在经 system-operations 读取、分页。

### 8.7 调用表

- **数据**：`/api/observability/calls`、`/units/:type/:unitId/calls` 用 `observation_calls` 联 `call-place` 事实行，按范围、“只看”的环节 / 原因 / 系统类别、时间段过滤（`callRows.ts:111-160`）。
- **分页与合计**：页码分页；合计用同一组过滤求和。去掉 5,000 / 2,000 条上限。
- **尚未投影**：调用所属单元还没投影时，按“未归属”显示，投影后归位。

### 8.8 范围与实际消耗

- **`/scopes`**：类型与能力的计数、最近的单元、各版本的计数，都在 units 表上求，不设上限。
- **`/actual`**：去掉 `ACTUAL_TASK_BUDGET = 20,000`（`application/process/actualSpend.ts:78`）。
  - 按调用的开始时间对 `observation_calls` 求和；
  - 经 `call-place` → units 归到范围与属性；
  - `earlier`：属于更早开始的单元的调用；
  - `detached`：属于已删除任务或非单元任务的调用（`actualSpend.ts:300-372`），以及尚未投影的单元的调用；归档任务的调用照常归属（proposal §8）。

### 8.9 可见范围

- **能看全部**（`tasks:read:all`）：直接查投影。
- **只能看部分**：连接 `observation_unit_viewers`，按 user id 与时间段筛出单元，再做同一组聚合。
  - 归档的单元照样可见，因为可见者已投影。
  - 一页超过 2 秒时，改为后台统计任务并显示进度（§9），任务按用户 id 共享。
- **平台调用**：与现在相同（`scopeLoader.ts:281-283`）。

### 8.10 查看者相关的展示

在读取时套用：
- 负责人、决定人、处理人、操作人的置空；
- 身份信息；
- 负责人过滤只对 `tasks:read:all` 开放；
- 人类成员归并。

规则同现在（`调研 A §5`）。

### 8.11 读取时套用的定义

§2.2 #2～#6 的“最新单元”在查看者可见、所选范围与时间段内取，它的目录来自 `observation_definitions`。环节目录与时间段及对比期里出现过的节点 id 合并（§2.2 #4），用于：
- 名称；
- 子树过滤；
- 循环触顶率；
- 脑图分类。

### 8.12 结果缓存

- **形式**：进程内 LRU，256 项；SQLite 的读 Worker 里另有一份。
- **键**：规范化的请求参数、查看者（`all` 或用户 id）、对齐后的终点（§8.1）、所涉范围的版本。
- **效果**：同一个视图在 5 秒内、版本不变时只算一次，多人同看共享。

## 9. 后台统计任务

- **用于**：
  - 自定义时间段的汇总，始终用，小的几乎瞬时完成；
  - 只能看部分的查看者超过 2 秒的汇总。
- **不用于**：
  - 明细与调用表：直接分页查询，每页都在预算内；
  - 能看全部的查看者的固定周期。
- **自定义时间段恰好等于某个固定周期时**：按固定周期处理，实时显示，有用例。
- **接口**（在 `inbound/http/observabilityRoutes.ts`）：

| 方法 | 作用 |
| --- | --- |
| `POST /api/observability/jobs` | 参数同 summary |
| `GET /api/observability/jobs/:id` | 状态、进度、结果 |
| `DELETE /api/observability/jobs/:id` | 取消 |

  三者都登记进 MCP 面与端点账本（§14 第 11 项）。
- **`share_key`**：范围、时间段、`tzOffset`、对比与拆分、“只看”、属性过滤、关注面、查看者。
  - 有进行中的就复用，并把调用者加入 `watchers`。
  - 有已完成且未过期的就直接返回。
- **取消**：只移除调用者的关注；没有其他关注者时才真正取消。
- **落后**：结果算完之后，时间段内有任何单元变化，即 §3.6 的按日变化标记超过 `change_mark`，就标“统计之后有新变化”，可一键重新统计。时间段之外的新单元不会让它落后。
- **进度**：
  - 汇总拆成若干步：各数字组、各分组、变化图、提示；
  - 只能看部分时，第一步是数可见单元；
  - 进度按步骤给出百分比与当前步骤名称（proposal §4.2）。
- **执行**：生命周期轮询作业 `observation-statistic-jobs`，同时最多 2 个任务，每步之间检查是否已取消。SQLite 上在读 Worker 里执行。
- **结果**：存 `result_json`，保留 24 小时（proposal §10 第 1 项），过期的由 §7.1 清理。
- **重启**：运行中的标为失败，页面可重试；同 `application/process/insightAnalyses.ts` 的做法。
- **只能看部分的查看者自动刷新**：页面开着时最多每 10 秒一次，同一 `share_key` 合并，不会排队连跑。

## 10. 推送 `/ws/observation`

- **通道**：新增 WS 通道，按升级时校验权限的模式（`memory-distill-jobs` / `presence`，`ws/registry.ts:829-846,915-929`），要求 `tasks:read`（与 `observabilityRoutes.ts:74` 相同）。
- **登记**：路径与帧的 schema 在 `packages/shared/src/schemas/ws.ts`，登记进路径清单与互锁用例（`tests/rfc152-ws-paths-interlock.test.ts:17-36`、`rfc152-ws-channel-registry.test.ts:99-121`）。
  - 2026-10-14 退役的观测通道记录在该互锁用例里（`:34`）。新通道用不同路径，并在用例里说明它取代的是什么。
- **帧**：只带范围与版本，不带单元数据；可见范围在取数时判定。

| 帧 | 内容 |
| --- | --- |
| `observation.changed` | `{ changed: [{ scope, version }], at }`，只含变了的范围，每 2 秒最多一帧 |
| `observation.job` | `{ id, state, done, total, label }` |
| `observation.backfill` | `{ done, total, coveredFrom }` |
| `observation.lag` | `{ seconds }` |

- **前端**：新 hook 建在 `hooks/useWsInvalidation.ts` 上，自带 `coalesceMs`（3 秒，`useWsInvalidation.ts:36-42,56`）。
  - `observation.changed` 使对应范围的 summary / units / calls / live / scopes / actual 查询失效；
  - 时间段终点由服务端对齐（§8.1）。
- **断线**：统计任务退回每 2 秒轮询；变化通知退回 30 秒刷新（`reconcileOnOpen`）。
- **取代定格**：这取代 RFC-630 §5.9 的“定格同一批”（`components/observability/observationQueries.ts:4-9`）。

## 11. 前端

- **实时状态**：时间行旁显示“实时 · 更新于 hh:mm:ss”；积压超过 30 秒显示“统计延迟（约 x 秒）”。
- **自定义时间段**：
  - 应用后创建统计任务，显示进度条（百分比与步骤名称）与“取消”；
  - 完成后注明“统计于 hh:mm”；
  - 落后时提示“统计之后有新变化”与“重新统计”；
  - 离开再回来按 `share_key` 找回。
- **回填**：
  - 页面顶部显示“历史统计建立中 x%”；
  - 不在覆盖范围、超出保留期、上一期未覆盖时，用 `<EmptyState>` 与说明，不给数字。
- **分页**：明细、调用表、“当前”列表、分组表、告警、已解决告警，统一用页码分页的 `Pagination` 组件。
- **删去的说明**：
  - 删去不再成立的文字：“搜索与排序覆盖的是统计到的最近 N 个”“超出上限，只列出最近的 N 个”“选择范围时列出的个数只统计了最近的 N 个……”“这段时间里有调用的任务太多，只统计了其中一部分”等，以及对应的 i18n 键与上限常量（保留分页大小）。
  - 文本主题分析的 2,000 个单元输入上限与它的提示不变（`application/process/processTexts.ts:35`；`i18n/observation.ts:940`）：那是送给模型的输入量，不属于统计。
- **已归档单元**：行内标“已归档”，不可点开。统计失败的单元在数据说明里列出个数。
- **进度条**：没有公共组件，数据库迁移页用的是原生 `<progress>`（`components/settings/DatabaseMigrationSection.tsx:543`）。新增公共 `components/ProgressBar.tsx`，包一层原生 `<progress>` 加文字与百分比，带 i18n 与 `.progress-bar` 样式及单测，数据库迁移页改用它。

## 12. 失败模式

| 情况 | 处理 |
| --- | --- |
| 投影积压 | 最老的 `dirty_since` 超过 30 秒：页面“统计延迟”、`/api/health` 报警；超过 10 分钟：暂停回填、放宽节流（§5.5） |
| 提示丢失 | 运行中单元 60 秒兜底；启动时补齐（§5.4） |
| 持久消费者 | 只写自有表，不会进入死信 |
| 单元装配连续失败 | 标为失败，计入健康告警与数据说明（§4 第 5 项），归档不受阻 |
| 删除与写入交错 | 写入前查墓碑（§4 第 2 项） |
| 回填中断 | 游标续做 |
| 统计任务失败或重启 | 标失败、可重试 |
| WS 断线 | 轮询与 30 秒刷新 |
| 查询超时 | 沿用语句超时；超时的请求改走统计任务并显示进度 |
| SQLite 读 Worker 退出 | 由 supervisor 重启，期间读请求返回“统计暂不可用”，页面可重试 |

## 13. 迁移与发布

**六张新表**：各一个 epoch-2 结构历史版本，即 `db/schema-history/epoch2/0015`～`0020`。每个版本含：
- 契约；
- SQLite 计划与 PostgreSQL 计划；
- PostgreSQL 15～18 的四份目录。

由 `scripts/schema-history.ts --append add-table`、`--catalog`、`--check` 生成，契约 JSON 过 prettier。

**同步改动**：
- `modules/run-observability/infrastructure/persistence/schema.ts` 与 `composition/schema.ts` 的导出；
- `bootstrap/persistenceSchema.ts` 的解构清单；
- `bootstrap/targetSchemaRoster.json`；
- 发布升级种子 `tests/fixtures/release-upgrade/seeds/epoch2/0015.json`～`0020.json`：手写业务行，`historyExpectations` 每表一项 `{table, rows: []}`（`seeds/epoch2/0014.json:83-88`）；
- 独立手写的 `mapping-oracle.json` 条目，注明 `rebuildMeaning`（RFC-602 先例）；
- `activeTableCount` 由 246 改为 252（`tests/backup.test.ts:173`、`tests/rfc349-postgresql-provider-backup.test.ts:232`）；
- `rfc371-v2-observation-boundaries.test.ts:116-123` 与 `rfc616-process-metrics-boundaries.test.ts:28-34` 的自有表集合。

**桥接用例**：`rfc401-epoch2-history-bridge` 的整链用例按版本数的平方增长，本 RFC 实施时就把它改为按版本分段断言，判据不放宽。不加加索引类的版本，见 §6。

**升级**：新表在升级后为空，启动后由回填填充，不在升级流程里计算，不延长升级窗口。每个结构版本约给升级后的库加 2.4 MiB，六个约 14 MiB，记入 plan。

**CI**：改动触及这些路径，CI 走 full 档（`scripts/ci/classify-ci-changes.ts:62-82`）。

## 14. 测试策略

1. **口径对照（AC-2）**：
   - 在不超过 2,000 个单元的夹具上，对 §8.3 规则表的每一行，按以下维度随机抽取组合，新查询层与旧的内存引擎逐项相等：
     - 范围：全部、类型、能力；
     - 关注面；
     - 时间段与时区；
     - “只看”与“按…看”，含两切面叠加；
     - 对比：上一期与按版本；
     - 可见范围：能看全部与只能看部分。
   - 覆盖的内容：数字、分位数、分组行与其次序、变化图点、门的细项、按处理人、提示、被调起的任务、类型附加。
   - 数字员工按自身版本的几项，对照按自身版本装配的独立实现。
   - 两种数据库都跑。
2. **展开**：`flattenUnit()` 对四种单元与每种 `kind` 的用例；`fingerprint` 稳定性。
3. **增量维护**：
   - 每类变化（§2.3 表中每一行）之后，投影与打开着的页面在预算内更新；
   - 持久消费者重复投递是幂等的；
   - 事件已接受、tick 之前停机、16 分钟后重启，单元定稿；
   - 重开后清除定稿并重算；
   - 负责人转移后按负责人分组变化；
   - 后代的门事件让祖先重算；
   - 节流与优先级；
   - 积压告警与“统计延迟”。
4. **删除与归档**：
   - 同事务清理与墓碑，删除前装配、删除后写入的结果不复活；
   - 父任务定稿后删除子任务，父任务的数字随之变化；
   - 删除恢复路径；
   - 归档前未定稿的排除与 keyset 续扫；
   - 维护 Worker、手动归档与预览三处；
   - 归档后的单元在每日核对与重算触发后仍在；
   - 统计失败的单元不阻塞归档。
5. **回填**：从新到旧、任务与交办的合并游标、覆盖范围判定、上一期的覆盖判定、重启续做、366 天截止与未结束单元不论新旧、进度，以及回填期间页面其余功能照常可用（AC-7）。
6. **保留**：结束 366 天后清理，未结束的不清理，超出保留期的说明。
7. **统计任务**：`share_key` 复用（含 `tzOffset`）、进度、关注者与取消、过期、按日的落后判定、重启标失败、恰等于固定周期时走实时、只能看部分的阈值与合并。
8. **无上限**：超过旧上限的夹具上，分组行数、明细与调用表翻到最后一页、“当前”与告警与已解决告警全部可见。
9. **价格规则不变（AC-8）**：改价与补录过去时段的价格后，已统计的成本不变，之后开始的调用按新价格计入。
10. **方言能力**：`orderedRank` 在两种引擎上与内存最近秩逐项相等，覆盖空集、单值、重复值、分组。
11. **接口、推送与前端**：
    - WS 帧 schema、升级时的权限校验、路径互锁；
    - 失效规则；
    - 页面的实时更新、进度条、恢复、空状态、分页；
    - 删去的文字不再出现（源码文本断言）；
    - 公共 `ProgressBar` 的单测与两处复用；
    - 统计任务路由登记进 MCP 面账本（`architecture/rfc329McpSurfaceLedger.ts:1-12`）与 `tests/contracts/registry.ts`。
12. **规模与持续负载**（plan T19）：
    - 夹具：两种数据库各一套真实形态的夹具，PostgreSQL 一年 520 万个单元，SQLite 一年 52 万个，每个单元的执行、调用、轮次按参考安装的分布放大。
    - 在 `AW_PERF_STRICT=1` 下断言：
      - 固定周期 2 秒内打开；
      - 自定义一整年 5 分钟内；
      - 持续目标负载下变化 10 秒内可见（p95）；
      - 积压不增长；
      - 5 个打开着的页面同时刷新时任务执行不受影响（写入延迟不超过基线的 1.2 倍）；
      - SQLite 事件循环最大延迟不超过 100 ms；
      - 回填速度。
    - 结果记入 plan。
13. **守卫更新**：

| 守卫 | 改动 |
| --- | --- |
| `rfc371-v2-observation-boundaries` | 导入白名单加 `batchInsert`、`sqlChunk`、新能力与 `processFactChanges` 合同；不加 committed events、WS 与 background |
| `rfc371-v2-observation-boundaries`、`rfc616-process-metrics-boundaries` | 自有表集合 |
| `rfc616-process-metrics-boundaries` | 路由文件仍为三个 |
| `rfc349-sqlite-daemon-pausable-writers` | 新的周期写入作业登记进两种 daemon 的后台作业 |
| `rfc284-daemon-cadence` | 节拍 |
| `tests/rfc379-daemon-lifecycle.test.ts` | 作业清单 |
| `rfc389-maintenance-worker-root` | `FACTORIES`：Worker 图里的新适配器 |
| `rfc359-engine-capabilities` | 能力矩阵 |
| `rfc152` | 两个 WS 用例 |
| `architecture/guard-manifest.json` | 新守卫登记 |

## 15. 偏离与能力影响

| 编号 | 偏离 | 理由与回应 |
| --- | --- | --- |
| D1 | 重新引入派生的统计投影，偏离 RFC-371 v2 删除增量投影、计算缓存与 WS 版本推送并定下“按需聚合、不建派生表”的决定（`design/RFC-371-run-observability/redesign-v2-20261014.md:10,14,145`），也偏离 RFC-616 的“只按需聚合” | 用户 2026-11-29 在了解原因后确认；逐条回应见下表 |
| D2 | 取代 RFC-630 §5.9 的“定格同一批” | 用户要求页面实时 |
| D3 | 数字员工改按交办自身版本判定 | 用户确认；汇总的单值取最新版本（§2.2 #2） |
| D4 | 新增方言能力 `orderedRank` | 精确分位数在数据库里做；两种引擎各测 |
| D5 | 维护 Worker 图里装配 run-observability 的只读与归档标记适配器 | 归档在 Worker 里挑选与执行（§7.3） |
| D6 | SQLite 的统计读在 Worker 里的只读连接上执行 | 单一同步连接上的长读会阻塞 daemon（§2.4） |
| D7 | 新增中性合同 `ProcessFactChangeSink`，在 task-execution、collaboration、digital-employee、resource-catalog 的写入点提交之后调用 | 这些写入点没有事件，实时需要它们；合同在 platform，生产方只依赖它 |

**D1 对 v1 失败模式的回应**：

| v1 的问题 | 本设计 |
| --- | --- |
| 派生数据是原始事实的 194 倍（23 GB） | 一套投影，每个单元一行加约 30～40 行事实；估算为原始事实的 0.3%～1%（§3.7）；集中验证实测 |
| 投影积压 32.7 小时，页面停在 4 小时前 | 入流与出流建模、单元节流、优先级、回填配额、积压告警与页面上的“统计延迟”（§5.5）；持续负载下实测 |
| 他域表上 330 / 220 个触发器，节点执行的写入互等 | 不建触发器；不在他域的写事务里写投影，删除与归档除外，只做按 id 的删除与标记；投影写入在自有事务里、限时限占比；SQLite 的读移出主线程 |
| 四套派生数据并存 | 只有投影，加进程内缓存与统计任务的结果 |
| 平台层按 SQL 读他域私有表 | 事实与提示都经中性合同，查询只读自有表 |
| 历史回填 | 本设计需要回填，有进度、可续做、限 366 天 |

已归档单元的投影行是它们仅有的统计记录，不能由事实重建。以后改投影格式时，对这些行就地迁移，不靠重算。

能力影响见 proposal §8；没有以安全、隔离为由收缩的能力。

## 16. 风险与退路

| 风险 | 退路 |
| --- | --- |
| 真实形态下页面超过 2 秒 | 先加覆盖索引、精简读取列与惰性分组。仍不够时，为固定周期的“全部 / 类型 / 能力”三层做可合并的合计预聚合，分位数仍走排序。触发条件是 T19 的实测超过预算；它是新的设计，回到设计门检视并呈用户确认后再做 |
| 投影出流不够 | 加大批量与并发装配、放宽节流。仍不够时，同样回到设计门 |
| 口径细节不一致 | §14 第 1 项的对照逐项锁定；差异先修对照再修实现 |
| 存储增长 | 写入部署说明；366 天保留期清理 |
| SQLite 读 Worker 的连接与锁 | WAL 下只读连接不阻塞写；集中验证测事件循环延迟与写入延迟 |

## 附录 A：第 1 版设计门的处置（2026-11-29）

两路只审功能的检视：A 路看口径与完整性，B 路看管线与运维。下表列出全部 P0 / P1 与处置位置；P2 逐条并入正文相应小节。

| 来源 | 级别 | 问题 | 处置 |
| --- | --- | --- | --- |
| A1 | P0 | 每日核对与“端口查不到即删”会删掉已归档单元 | 归档写 `archived_at`，核对与重算跳过（§4、§7.2、§7.3） |
| A2 | P1 | 切面数字缺失败码、调用计数器、包装器时长，切片混了三类事实 | 事实行按类别分开并补全列（§3.2），切面规则逐项写明（§8.3） |
| A3 | P1 | 类型附加的数字与全部 / 类型层的提示没有行 | `wrapper` / `wg-*` / `de-*` / `mindmap-call` / `stage-wait` 行（§3.2）；提示按能力分组（§8.4） |
| A4 | P1 | 缺单元名称与冻结的能力名称 | `name`、`subject_name_frozen`，并说明哪些名称读当前值（§3.1） |
| A5 | P1 | 调用归属缺原因与系统类别、节点 id | `call-place` 的列（§3.2） |
| A6 | P1 | 已结束单元的负责人转移不触发重算 | 提示与可见者表（§2.3、§3.3） |
| A7 | P1 | 保留期删掉未结束的单元 | 按结束时间、未结束的不删，回填含未结束的（§6、§7.1） |
| A8 | P1 | 按自身版本后汇总单值无定义 | §2.2 #2 |
| A9 | P1 | 统计任务与分页表格的关系、`share_key` 不全 | 任务只用于汇总，表格直接分页；`share_key` 补全（§9） |
| A10 | P1 | §2.2 漏了多处依赖 | §2.2 #4～#13 #16 |
| B1 | P1 | 消费者接受后重启会丢、定稿依赖内存 | 持久的待重算标记与启动补齐（§5.1、§5.4） |
| B2 | P1 | 巡检规模与出流没建模 | 只兜底运行中的单元、提示、节流、优先级、配额与积压告警（§5.2～§5.5） |
| B3 | P1 | 每秒重算、缓存无法共享、SQLite 读阻塞 | 服务端对齐终点、每视图 5 秒、并发上限、读 Worker（§8.1、§8.12） |
| B4 | P1 | 重新引入 RFC-371 v2 删掉的东西却未列为偏离 | D1 并逐条回应，用户已确认（§15） |
| B5 | P1 | 排除未定稿会卡住或丢掉归档 | 未定稿的定义、keyset 续扫、失败终态、三处接线（§7.3） |
| B6 | P1 | 删除只清本身，祖先与交办残留 | 删关联与继承行、祖先重算、墓碑（§7.2） |
| B7 | P1 | 归档后读取时的定义与部分可见失效 | `observation_definitions` 与 `observation_unit_viewers`（§3.3、§3.4） |
| B8 | P1 | 计划测不出实时与运维目标的未达标 | §14 第 12 项与 plan T19 |

## 附录 B：`observation_unit_facts` 各类别的列

实现时由 `domain/process/factRows.ts` 的一张类型表定义，各类别只用自己的列。对应关系以 §2.1 的集合与 §8.3 的规则为准；集中验证前由对照用例锁定。
