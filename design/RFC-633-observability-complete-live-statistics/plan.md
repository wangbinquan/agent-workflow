# RFC-633 交付计划

- 状态：In Progress，第 4 版。用户 2026-11-29 批准，与 [proposal](./proposal.md)、[design](./design.md) 一同。
- 纪律：按仓库文首硬规则，先完成全部生产实现、接线与测试用例编写，再集中验证。开发期间只做语法与格式的静态自查。提交信息前缀 `feat(observability): RFC-633 …`。

## 1. 任务

| 编号 | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 主要位置                                                                                                                        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| T1   | **共享合同**：<br>• 去掉 `OBSERVATION_UNIT_LIMIT` 等上限常量，保留分页大小<br>• 明细、调用表、“当前”、告警、已解决告警改为页码分页的响应<br>• 分组完整返回，去掉 `rest`；惰性维度的请求参数；“只看”候选的响应<br>• `note` 去掉 `partial`、`truncated`，增加覆盖范围、延迟与统计失败数<br>• 统计任务、回填进度、`/ws/observation` 帧的 schema                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `packages/shared/src/schemas/observability.ts`、`ws.ts`                                                                         |
| T2   | **方言能力 `orderedRank`**：PostgreSQL 与 SQLite 的单组与分组实现，两种引擎的用例与能力矩阵                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `platform/persistence/capabilities.ts` 与渲染器                                                                                 |
| T3   | **六张表**（design §3，`retention.operational`）与结构历史 0015～0020：<br>• 导出、`bootstrap/persistenceSchema.ts`、目标表名册<br>• 发布升级种子：手写业务行，加每表一项 `historyExpectations: {table, rows: []}`<br>• 独立手写的映射预言与 `rebuildMeaning`<br>• `activeTableCount` 246→252、守卫表集合<br>• 把 `rfc401-epoch2-history-bridge` 的整链用例改为“相邻版本各一次 + 一条整链”                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `modules/run-observability/infrastructure/persistence/`、`db/schema-history/epoch2/`、`tests/fixtures/release-upgrade/`         |
| T4   | **domain**：<br>• `flattenUnit()`、行比对与 `factRows.ts` 的类别列表，含成员的原始与归并两种变体<br>• 规则表 `OBSERVATION_FIGURE_RULES`（design §8.3）<br>• 最近秩、变化图的分段<br>• 读取时套用的定义、目录补全、名册重建与“最新单元”的取群规则（design §2.2）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `modules/run-observability/domain/process/`                                                                                     |
| T5   | **application**：<br>• `projectUnits`：独占认领、比较后清标记、定稿、失败终态、跳过时清标记<br>• `markUnits`：原因与首次时间的写法、祖先与交办的同时标记<br>• 优先级、节流与份额<br>• `ObservationChangeNotifier` 与版本推进<br>• 投影存储与统计查询的端口                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `modules/run-observability/application/`                                                                                        |
| T6   | **infrastructure**：<br>• 投影写入：批量、以行锁认领的墓碑与归档检查、按行比对、`fingerprint`、non-unit 与墓碑行<br>• 统计查询适配器：summary（含惰性分组与“只看”候选）、units、live、calls、scopes、actual、jobs<br>• 运行中与未吸收调用的实时用量<br>• 可见者连接<br>• 结果缓存：每视图单飞、先给上次结果、自适应间隔、先读版本                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `modules/run-observability/infrastructure/statistics/`                                                                          |
| T7   | **事实端口**：<br>• 按 id 批量取任务与交办；任务的终态与终态时刻<br>• 未结束单元、按开始时间倒序的游标分页，去上限<br>• 交办按主键倒序的整批列表<br>• 某时刻以来进入终态的单元<br>• 交办的生命周期 outbox 是否已全部发布<br>• 祖先链；能力是否存在与当前名称<br>• 数字员工按交办自身版本装配<br>• 工作流保留节点 id<br>• 工作组保留原始成员键、成员类型、账号与名册快照<br>• 告警按单元读取，含已解决                                                                                                                                                                                                                                                                                                                                                                                                                                      | `platform/contracts/processFacts.ts`；task-execution、collaboration、digital-employee、event-center、system-operations 的适配器 |
| T8   | **变化信号**：<br>• 两个持久消费者 `observation-projection-task` / `-collaboration`（`durable-effect-recorded`），各由生产方的消费者工厂创建<br>• 新合同 `platform/contracts/processFactChanges.ts` 与 design §2.3 表的各写入点：digital-employee 的 outbox 发布之后、协作者与观察者的全部写入点、反问写入端口的转移、共用的告警写入处、启动时中断调用的修复<br>• 持久化层按事务的提交后提示队列（D8），用于调用方事务里的写入点<br>• 门轮次写入点的结构守卫<br>• 可暂停的提示合并器<br>• run-observability 模块内的调用受理与结束、操作提示；运行中调用用量写入的版本推进                                                                                                                                                                                                                                                                 | 各模块 infrastructure、`platform/contracts/`、`platform/persistence/`、`bootstrap/`                                             |
| T9   | **删除与归档**：<br>• `TaskDeletionObservationPort`：先写墓碑再删行、子树与祖先链、删除关联与继承行、`host-ref` 标为 deleted、删除恢复路径、提交后通知<br>• `TaskArchiveObservationPort`：`notReadyRoots`（task-execution 终态含已中断，且投影为当前；宿主与工具任务按所属交办）、`markArchived`（含 `host-ref` 标志）<br>• 被排除的根置 archive 标记<br>• 宿主任务已归档的交办保留其行<br>• 维护 Worker、手动归档、预览（不写标记）三处接线<br>• Worker 图里的适配器                                                                                                                                                                                                                                                                                                                                                                      | task-execution、run-observability、`bootstrap/`                                                                                 |
| T10  | **后台作业**：<br>• `observation-projection`：持续排空、唤醒闩、按片限时、SQLite 逐单元让出与写入占比<br>• 运行中与进行中的兜底（60 秒）<br>• 启动补齐与按年龄的复核（每分钟，终态满 1 小时与 24 小时）<br>• `observation-backfill`：任务与交办（ULID）合并游标，只置标记<br>• `observation-retention`：每日，按终态时刻，含墓碑（366 天）、non-unit 标记、不再被引用的定义行与过期任务<br>• `observation-statistic-jobs`：认领执行<br>• “每个服务实例”类作业（D9）：提示合并器、版本与任务轮询<br>• 生命周期程序、节拍、两种 daemon 的后台作业清单、可暂停句柄                                                                                                                                                                                                                                                                            | `bootstrap/daemonLifecycleProgram.ts`、`daemonSession.ts`、`platform/background/daemonCadence.ts`                               |
| T11  | **SQLite 的两个统计读 Worker**（页面与后台任务分开，design D6）：<br>• 只读连接、supervisor、随会话暂停与关闭<br>• 只读投影表，名称等由主线程经事实端口补上；依赖图守卫<br>• 结果缓存<br>• 进度与结果经主线程写入<br>• 入口登记四处：`WORKER_ENTRIES`、编译后路径、源码 URL、`BINARY_ENTRIES`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `modules/run-observability/infrastructure/`、`bootstrap/`                                                                       |
| T12  | **查询层改写**：<br>• 各接口改从投影取数，删除“取最近 N 个再装配”的路径<br>• 内存引擎保留给单元详情与测试对照<br>• design §8.3～§8.9 的全部规则：分组完整返回（环节与原因总在，其它惰性）、“只看”候选、维度合计、明细、当前、调用表、范围与实际消耗（`earlier` 与 `detached`）、查看者相关的展示<br>• 提示按（能力、能力版本、时间段对齐到 1 分钟）缓存<br>• 两种对比<br>• 覆盖范围（含 actual 的映射与 live 的标志）与保留期在所有接口上的判定<br>• 路径先定（计数后决定直接算或走统计任务）<br>• 并列次序与名称折叠                                                                                                                                                                                                                                                                                                                      | `modules/run-observability/application/process/*`                                                                               |
| T13  | **统计任务**：<br>• 存储与路由（放在 `observabilityRoutes.ts`）<br>• `share_key`、关注者与取消、按单元重算时刻的落后判定、过期、重启、认领<br>• MCP 面账本、契约注册与端点覆盖账本                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `modules/run-observability` 各层                                                                                                |
| T14  | **推送**：<br>• `/ws/observation` 通道（升级时校验权限）、路径互锁<br>• 每个服务实例的版本与任务轮询发帧，含托管的备用实例<br>• 持有执行权的实例提交后立即发帧                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `ws/registry.ts`、`packages/shared/src/schemas/ws.ts`、`bootstrap/`                                                             |
| T15  | **健康与延迟**：<br>• `/api/health` 的运行观测项：实时延迟与后台积压分开、统计失败数、两个消费者的死信数<br>• 页面的“统计延迟”                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | system-operations 的健康组合、run-observability                                                                                 |
| T16  | **前端**：<br>• 共用 `useWsInvalidation` 增加可选的 `cancelRefetch: false`（向后兼容）<br>• 新的失效 hook：合并 1 秒、不取消进行中的重取、版本追取、断线时与无变化时每 30 秒重取<br>• “实时 · 更新于”与“统计延迟”<br>• 自定义时间段的任务界面<br>• 回填、保留期与上一期的空状态<br>• 分组的惰性维度与“只看”候选（`BreakdownCard`、`ObservationScopeBar`、`StageOverview`、`HintsCard`、`capabilityCardsModel` 等使用方）<br>• 列表改为页码分页<br>• 已归档标记<br>• 删去不成立的文字与键<br>• 公共 `ProgressBar`，包原生 `<progress>`，数据库迁移页改用<br>• 中英文 i18n                                                                                                                                                                                                                                                                   | `packages/frontend/src/components/observability/`、`components/ProgressBar.tsx`、`hooks/`                                       |
| T17  | **用例**：design §14 第 1～11、13 项，随各任务编写；默认的端到端运行命中三个统计任务路由（含 DELETE）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `packages/backend/tests/`、`packages/frontend/tests/`、`e2e/`                                                                   |
| T18  | **守卫更新**：design §14 第 13 项列出的全部守卫，含门轮次写入点与读 Worker 依赖图两个新守卫                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `packages/backend/tests/architecture/`、`architecture/`                                                                         |
| T19  | **规模与持续负载**（design §14 第 12 项）：<br>• 夹具：<br>　– 读速与刷新：只含投影的满量夹具，PostgreSQL 520 万个单元、SQLite 52 万个，用 SQL 批量生成，每次生成不超过 30 分钟<br>　– 回填与写入：带原始事实的抽样夹具，PostgreSQL 5 万个、SQLite 1 万个，实测后外推<br>• 在满量夹具上，以合成的实时入流、5 个不同视图、真实 hook 语义测量：<br>　– 提交到页面数据的延迟 p95，记录每一跳（dispatcher、outbox、合并器、轮询、节流、片、推送、前端合并、视图重算）<br>　– 固定周期打开；读负载<br>　– 5 个页面同时刷新时的任务写入延迟：以“关闭投影”为基线，报告 p95 / p99，回填进行中再测一次<br>　– PostgreSQL 的 WAL、死行与自动清理滞后<br>　– SQLite 事件循环最大延迟<br>　– 跨一次按年龄复核与一次重启时积压不增长<br>　– 回填速度；自定义一整年；投影体量；被调起任务的用量查询<br>• 在 `AW_PERF_STRICT=1` 下断言 proposal §6 的预算 | `packages/backend/tests/`                                                                                                       |
| T20  | **文档**：<br>• RFC-630 design 注明 §5.9 被本 RFC 取代；RFC-371 v2 记一笔“增量投影由 RFC-633 以新的形式恢复”<br>• 部署说明：每周 10 万个任务需 PostgreSQL；投影体量与备份增长<br>• 新的通用经验写进 `docs/dev-gotchas.md`<br>• 收尾时更新 `design/plan.md` 索引与 `STATE.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `design/`、`docs/`                                                                                                              |

依赖关系：

- T1、T2、T3 先行；
- T4 → T5 → T6 → T12；
- T7、T8、T9 依赖 T5；
- T10、T11 依赖 T5、T6；
- T13、T14、T15 依赖 T6、T10；
- T16 依赖 T1、T13、T14、T15；
- T17、T18 随各任务完成；
- T19 依赖实现完成。

## 2. 集中验证（全部实现与用例写完之后）

1. 三个包的类型检查；改动文件的 lint 与 prettier。
2. 定向与相关的全部用例，两种数据库：
   - 后端：run-observability 全部、受影响模块的相关用例、架构守卫全量、发布升级与结构历史；
   - 共享；
   - 前端全量。
3. 用 `HEAD` 加本次路径的干净导出构建单二进制，跑端到端：运行观测、无障碍、主规格，以及新增的实时与统计任务场景。
4. 规模与持续负载（T19）：两种数据库各三次取中位数，与 proposal §6 对比，记入 §4。不达标时按 design §16 处理：属于新设计的退路，回到设计门并呈用户确认。
5. 在本机开发环境（真实数据副本）里按用户路径自验证：
   - 固定周期的实时更新；
   - 自定义时间段的进度、离开再回来、共用；
   - 只能看部分的账号；
   - 回填进度；
   - 删除与归档后的数字；
   - 各列表翻到最后一页；
   - “统计延迟”。
6. 实现门：由本会话派生只读 subagent 检视，提示里写明「只审功能；安全相关一律不扫描、不分析、不验证、不提问、不提 findings、不提建议、不转成任务，也不得影响门检视结论」；修完本人 findings。
7. 推送后按确切 SHA 跟踪 CI。改动触及结构历史，CI 走 full 档；另手动触发 `postgresql-evidence` 与 `release-upgrade-nightly`。

## 3. 验收清单

| 验收项                | 对应任务          | 对应用例或验证                 |
| --------------------- | ----------------- | ------------------------------ |
| AC-1 无上限           | T1、T6、T12、T16  | design §14 第 8 项             |
| AC-2 口径一致         | T4、T12           | design §14 第 1 项，两种数据库 |
| AC-3 实时             | T8、T10、T14、T16 | design §14 第 3、11 项；T19    |
| AC-4 速度             | T19               | §2 第 4 步                     |
| AC-5 自定义周期       | T13、T16          | design §14 第 7 项             |
| AC-6 可见范围         | T3、T6、T12       | design §14 第 1、7 项          |
| AC-7 回填             | T10、T12          | design §14 第 5 项             |
| AC-8 价格规则不变     | —                 | design §14 第 9 项             |
| AC-9 保留、删除与归档 | T9、T10           | design §14 第 4、6 项          |
| AC-10 双数据库        | —                 | 全部用例两种数据库各跑         |
| AC-11 运行指标        | T10、T11          | T19                            |

## 4. 记录

### 4.1 设计阶段的调研与实测（2026-11-29）

- **调研**：三份只读调研，分别覆盖单元的事实与各数字的聚合方式、变化信号与后台机制、表与保留流程，结论写入 design §2。
- **实测**：合成数据的分位数实测写入 design §2.5，结论有两条：
  - 否定了“按日分值桶 + 桶内定位”（3～6 秒）；
  - 确认在投影上直接取精确分位数可行：PostgreSQL 满量 0.1～0.45 秒，SQLite 9～207 毫秒。

### 4.2 设计门

**第 1 轮（2026-11-29）**：两路只审功能的 subagent 检视，都判不通过。

- A 路（口径与完整性）：1 项 P0、9 项 P1、20 项 P2。
- B 路（管线与运维）：8 项 P1、15 项 P2。

主要问题：

- 已归档单元会被核对删掉；
- 事实行不足以算出切面与类型附加的数字；
- 漏了多处跨单元依赖与写入点信号；
- 入流与出流没建模；
- 缓存无法共享；
- 重新引入 RFC-371 v2 删掉的东西却未列为偏离。

其中 RFC-371 v2 的历史呈用户后，用户确认按投影方案继续。逐条处置见 design 附录 A，第 2 版据此重写。

**第 2 轮（2026-11-29）**：两路都判不通过，均无 P0。

- A 路：5 项 P1、19 项 P2。
- B 路：7 项 P1、16 项 P2。

主要问题：

- 分组分页会破坏现有使用方；
- 已解决告警没有来源；
- 交办状态晚于提示写入；
- 交办的宿主任务被单独归档；
- 名册规则与现状不符；
- 吞吐按轮询循环建模不成立；
- 延迟预算漏环节；
- 标记会丢更新；
- 整单元重写的写入流量；
- 单一读 Worker。

逐条处置见 design 附录 A，第 3 版据此修订。

**第 3 轮（2026-11-29）**：两路都判不通过，均无 P0。

- A 路：3 项 P1、11 项 P2。
- B 路：7 项 P1、15 项 P2。

主要问题：

- 第 3 版引用了已被覆盖的第 2 版规则；
- 已中断的单元永远不定稿，会永久挡住归档；
- 回填期间实际消耗会给出不全的数字；
- 实时刷新的读负载没建模；
- 共用 hook 会取消进行中的重取；
- 批量的低优先级标记会触发延迟告警；
- 反问轮的多种转移没有事件；
- READ COMMITTED 下墓碑检查挡不住复活；
- 宿主任务规则会让归档停滞；
- 托管的备用实例依赖不存在的生命周期能力。

意见引用的代码已逐条复核，复核时另有两点结论：

- 已删除任务的调用现在只有能看全部的账号看得到：`tasks:delete` 是硬删除，`tasks.deleted_at` 没有生产写入点。第 3 版 proposal §8 里“只能看部分的账号会少看到自己已删除任务的调用”一行是我写错的，已删去。
- 归档默认在任务结束 90 天后才开始，被排除的根经优先处理后下一轮即可归档，所以没有采纳 B 路建议的持久化环绕扫描游标。

逐条处置见 design 附录 A，第 4 版据此修订。

**批准（2026-11-29）**：用户选择不跑第 4 轮，直接批准第 4 版，并确认 proposal §10 的四项建议值：

- 自定义周期结果保留 24 小时；
- 回填 PostgreSQL 6 小时内、SQLite 12 小时内；
- 只能看部分的账号最多每 10 秒刷新；
- 落后 30 秒显示“统计延迟”。

### 4.3 实现与验证

**实现中的决定（2026-11-29）**：

- **一套收尾函数**：SQL 只给合计与精确分位数的 `{n, p50, p90, sum}`，比率与表格行仍由同一组 TypeScript 函数算出（`domain/process/measureAggregates.ts` 的 `measuresOfAggregates`、`stageSummary.ts` 的 `stageRowsOfAggregates`）；旧的内存引擎改为调用它们，留作对照与单个单元的视图。
- **分位数**：已在 `platform/persistence/capabilities.ts` 新增方言能力 `orderedRank`（T2）：PostgreSQL 走 `percentile_disc(ARRAY[...]) WITHIN GROUP (ORDER BY ...)` 单次分组计算，SQLite 走 `ROW_NUMBER()` 加计数取秩 `(num * n + den - 1) / den`，与 `nearestRank` 在双引擎上逐项一致；同时在 `rfc359-w5-t20-dialect-completeness.test.ts` 与 `rfc359-engine-capabilities.test.ts` 补齐能力矩阵与双引擎单测。
- **实时用量**：投影只吸收到快照时刻已结束的调用，`last_projected_at` 即快照时刻；查询时加上运行中的调用（不限开始时间）与结束晚于投影的调用（6 小时内），经 `call-place` 行归位。
- **工作组人类成员的两种变体**：`observation_unit_facts.k_variant` 进主键，`''` 为共读行，`raw` / `folded` 为两种视图不同的行；每个事实读取都带查看者的变体条件（`sqlParts.ts` 的 `sliceWindowOf` / `windowConditions` / `variantCondition`）。
- **复合键分隔符**：PostgreSQL 的 `text` 不能含 NUL，SQL 里的复合键用 `\u001f`。
- **“当前”的覆盖**：`ObservationCoverage` 增加 `unfinishedProjected`；投影循环在一片里没有认领到实时部分的单元时置位（不等回填结束）。
- **推迟到统计任务的判定**：只能看部分的账号、范围内单元数超过 20,000 时摘要返回 202 与任务（`STATISTIC_JOB_DEFER_UNITS`，待 T19 校准）；已解决告警的后续页总是直接算。
- **运行中单元的分时**：明细里运行中单元的自动 / 等待分时取最近一次投影，最多落后一个兜底周期（60 秒），节点转移时随提示更新。设计 §2.2 写的是读取时现算，集中验证时评估是否需要补上。
- **已归档单元**：`ObservationAlert` 与 `recentUnits` 增加可选的 `archived`，页面对它们不给链接。
- **健康项（T15）**：`GET /health` 增加 `statistics`：实时延迟、实时与后台积压、统计失败数、两个消费者的死信数、两个读取方的状态。
- **结构历史的体量**：0015～0020 的产物共 39.4 MiB，其中目录（PostgreSQL 15～18）26.2 MiB，契约与两种计划 13.3 MiB；design §13 的“约 14 MiB”只算了后者。
- **读 Worker 的端口**：汇总、统计任务、五个列表、工作组与数字员工的查询都登记为读端口（`readWorker/readPorts.ts`），SQLite 上整页的统计读取都不占主线程。

**T19 规模与持续负载实测与校准（2026-12-01，`AW_PERF_STRICT=1`，本机 10 CPU / 32 GiB RAM，多事实类满量夹具含 `call-slice`/`model-slice`/`execution`/`gate-round`/`unit-wait`/`stage-wait`/`invoked`；SQLite 走真实 WAL 文件 + T11 `page`/`jobs` 双读 Worker；PostgreSQL 走真实 PostgreSQL 17，`--shm-size=2g` / `shared_buffers=4GB` / `work_mem=64MB` / `effective_cache_size=12GB` / `max_wal_size=6GB` / `checkpoint_timeout=15min`）**：

| 指标                                                                       | SQLite（520,000 单元 + 10,000 原始事实回填）                                      | PostgreSQL 17（5,200,000 单元 + 50,000 原始事实回填）                                                              | proposal §6 预算                  |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| 固定周期跨 35 秒滑动窗口 SWR 打开（6 视图含 `all-30d`/`90d`/对比）         | `5–6 ms`                                                                          | `1–2 ms`                                                                                                           | `< 2,000 ms`                      |
| 固定周期冷算（`all-7d` / `all-7d-compare` / `type-wf-7d` / `cap-wf0-30d`） | `370` / `445` / `404` / `338 ms`                                                  | `2,779` / `3,079` / `3,187` / `3,158 ms`                                                                           | 打开走 SWR 缓存 `< 2,000 ms`      |
| 固定周期冷算（`all-30d` / `all-90d`）                                      | `1,316 ms` / `3,877 ms`                                                           | `10,653 ms` / `27,054 ms`                                                                                          | 后台刷新，打开走缓存              |
| “当前”列表 `live` / 明细按成本排序（30 d）/ 被调起用量                     | `26.0 ms` / `17.0 ms` / `1.4 ms`                                                  | `247.6 ms` / `378.1 ms` / `10.9 ms`                                                                                | `live < 1,000 ms`                 |
| 自定义 365 天统计任务（经 `observation.jobs` + T11 `jobs` Worker）         | `34.1 s`（`0.57 min`）                                                            | `223.4 s`（`3.72 min`）                                                                                            | `< 5 min`（300 s）                |
| 4 跳真实管线实时延迟 p95（提交→标记 / →投影 / →帧 / →视图 / 总计）         | `92.1` / `13.1` / `10.2` / `1,514.7 ms` → 总计 `1,546.2 ms`（1.55 s）             | `97.5` / `186.3` / `10.6` / `9,325.5 ms` → 总计 `9,522.9 ms`（9.52 s）                                             | `< 10,000 ms`                     |
| 活跃负载下写入延迟（基线→并发，p95 / p99，100 写样本）                     | 实时 5 视图：`9.9→10.5 ms`（`1.06×`）/ `10.4→15.1 ms`；回填中：`15.7` / `19.4 ms` | 实时 5 视图：`77.3→74.6 ms`（`0.96×`）/ `88.0→84.4 ms`（`0.96×`）；回填中：`68.3`（`0.88×`）/ `79.4 ms`（`0.90×`） | `≤ 1.2×`（低基线含 5/10 ms 抖动） |
| 事件循环最大卡顿（实时负载 / 回填中）                                      | `24.0 ms` / `52.6 ms`                                                             | `7.2 ms` / `31.3 ms`                                                                                               | `≤ 100 ms`                        |
| 回填吞吐与满量外推                                                         | 10,000 抽样 @ `53.6 单元/秒` → `2.69 小时`（52 万）                               | 50,000 抽样 @ `358.1 单元/秒` → `4.03 小时`（520 万）                                                              | SQLite `< 12 h`，PG `< 6 h`       |
| 投影体量、PG WAL 增量、死行与自动清理                                      | `1,013.8 → 1,056.1 MiB`（约 `2.0 KiB/单元`）                                      | `25.04 → 25.25 GiB`（约 `5.0 KiB/单元`），WAL `+669.23 MiB`，死行 `98,778`，autovacuum `13` 次                     | PG 估算 25～30 GB                 |

- **校准结论**：
  - `PROJECTION_BUDGETS`（`application/projection/jobs.ts`）：SQLite `sliceMs=50 / writeDuty=0.25 / maxBatch=10 / concurrency=1 / yieldBetweenUnits=true` 与 PostgreSQL `sliceMs=500 / writeDuty=0.6 / maxBatch=200 / concurrency=2`（PG `writeDuty` 经 T19 校准为 `0.6` 以在满量回填期间为并发写入留出让路间隙）均在多事实类满量下同时达标（SQLite 外推 2.69 h < 12 h、PG 50,000 抽样外推 4.03 h < 6 h、并发写入 0.96×/0.88×、事件循环最大卡顿 52.6 ms <= 100 ms）。
  - `STATISTIC_JOB_DEFER_UNITS = 20_000`（`application/statistics/statisticJobs.ts`）：520 万单元 PG 下 365 天自定义任务 3.72 min < 5 min，固定周期 SWR 打开 1–2 ms，20,000 阈值对只能看部分的账号留有充足安全边界，维持 20,000。
  - 满量多事实类实测暴露并根治的六类生产缺陷：① SQLite 上 `UNION ALL` / 窗口 CTE 的 O(N²) 协程嵌套循环与 `backlog()` 全表扫描；② PostgreSQL 双并发排空 Worker 并发 upsert `observation_definitions` 触发 `40P01` AB/BA 死锁及 `write`/`tombstone`/`markArchived` 跨单元行锁规范排序；③ `liveQueries.ts` / `listSql.ts` 漏写 `o.ended_at IS NULL` 导致未命中 `observation_units_open_idx`（补齐后 SQLite `/live` 从 1,861 ms 降至 26.0 ms，提速 70×）；④ `gateQueries.ts` / `sampleQueries.ts`（`trendOnly`、4-in-1 `cause`、零落盘 `agent`/`model` 合并、`sgCte` 单扫、`presentFactKinds` 索引探查）/ `stageQueries.ts` / `summary.ts`（单组 `type`/`origin` 复用与空 `system` 跳过）消除多余百万行扫描；⑤ 并发排空双 Worker 在空认领时共享 `busyWorkers` 导致的锁步碰撞；⑥ 视图级快/重双通道（显式 `heavy` 分类 + 单调时钟 `monotonicClock` 防壁钟跳变拉长冷却）与语句级抢占优先级门（`createPriorityGate(1)` + `AsyncLocalStorage.snapshot()`），在 520 万 PG 下同时实现实时 5 视图并发写入 `0.96×` 与 4 跳实时延迟 `9.52 s < 10 s`。

**集中验证与实现门记录（2026-12-01）**：

- **实现门第 1 轮（2026-12-01，两路独立只审功能 subagent：1A 投影/SQL/列表、1B 生命周期/缓存/任务/前端/T19）**：均判不通过（合计 2 P0 + 14 P1 + 9 P2），已逐条根治并补齐回归测试：
  - P0-1（`purgeUnusedDefinitionsInTx` 改为 O(1) 内存 `LIMIT 1` 索引探查且仅在最后一片清理）；P0-2（`notReadyRoots` 拒绝 `terminalAt === null`、工具工作流查自身行、按 `startedAt` 比对保留期与回填游标，并在 `markArchivedInTx` 原子推进版本）；
  - P1 全部 14 项：宿主归档并发竞态与 `hasArchivedHosts`/`unit_status` 同步、归档宿主 `gate-round` 与去重聚合合并、`onlyKind=model` 切 `model-slice` 与流式 `DISTINCT`、多单元规范行锁防死锁、`failed` 每日自动重试、`unfinishedProjected` 严格等待 `markAtStartDone` + `hasPendingLiveMarks()`、归档工作组/数字员工名册与定义读取经 T11 读 Worker 代理、开放窗口跨 30 秒滑窗 SWR 键与延迟刷新、前端退避追取、`force: true` 跳过 10 秒复用、提交任务前 409 覆盖范围校验、T19 多事实类满量 + 50,000 PG 回填 + 4 跳真实管线 + T11 `jobs` Worker 升级；
  - P2 全部 9 项：`mindmapCategories` 传空表而非回退、墓碑清 `failures`/`failureState`/`failedAt`、范围器平台调用按窗口截断、`periodicMarks` 全分页与落盘后推进 `reviewedTo`、>6 小时超长调用结束零回落、`writeDuty`/`retention` 可中断等待与 `hintMerger` 停机终刷、步骤命名去重、`statisticJobs` 7 步细粒度进度与平台/对比期陈旧判定、`ObservationScopeBar`/`AlertsCard` 归档态交互修正、文档 `T8→T11` 勘误。
- **实现门第 2 轮（2026-12-01，两路独立只审功能 subagent：2A、2B）**：2A 判不通过（1 P2：>6 小时超长调用在 `only=agent`/`model` 与单元列表回退路径仍有空窗）、2B 判不通过（1 P1：未投影工具工作流归档就绪性未阻断；3 P2：缓存桶单调性、T19 真实 5 视图并发写入与实测文档对齐、文档去悬空说明），全部根治并补齐双引擎回归测试与满量严格实测（SQLite 52 万 46/46、PostgreSQL 17 520 万 44/44 全绿）。
- **实现门第 3 轮（2026-12-01，独立只审功能 subagent）**：判不通过（0 P0 / 1 P1 / 2 P2；SQL 等价性、调度优先级、Round 2 遗留项与 T19/T20 主表全过）：
  - P1-1：`purgeUnusedDefinitionsInTx` 的 `employee-type` 分支改为 `engineOf(tx)` + 按 `o.unit_id ASC LIMIT 100` 的 O(1) 内存键集分页探查与精确 JSON 校验，并补齐双引擎跨页与大小写回归用例（`rfc633-projection-store-retention.test.ts`）；
  - P2-1：`resultCache.ts` 的 `isStale` 改为 `(version, bucket)` 严格字典序比较（阻断低版本高桶倒退），`admitNext` 补齐无总上限时的快/重通道出队守卫，并补齐回归用例（`rfc633-projection-result-cache.test.ts`）；
  - P2-2：`plan.md` §4.3 校准结论同步 PostgreSQL `writeDuty=0.6` 与 `jobs.ts` 实际值一致。
- **实现门第 4 轮复检（2026-12-01，独立只审功能 subagent）**：**PASS（0 P0 / 0 P1 / 0 P2）**。
- **本地全量验证**：`bun run typecheck`、`bun run lint`（含 `lint:repo-ui`、`lint:promises`）、`bun run depcheck`、`bun run format:check` 全绿；PostgreSQL 17 全量 37 个 RFC-633 测试文件（363 pass）+ 520 万严格 T19（44/44 pass）；SQLite 全量 42 个 RFC-633 / 架构 / 方言 / 数值投影测试文件（397 pass）+ 52 万严格 T19（46/46 pass）；重编单二进制 Chromium E2E（`rfc633-observability-jobs`、`rfc630-observability`、`rfc630-observability-aspects`，15/15 pass）。（托管 CI 与必需 nightly 结果待合入后补记。）
