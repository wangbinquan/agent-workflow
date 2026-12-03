# RFC-633 交付计划

- 状态：Done（2026-12-02），第 4 版。用户 2026-11-29 批准，与 [proposal](./proposal.md)、[design](./design.md) 一同。
- 2026-12-02 接手复核：记录在 §4.4。§4.3 是第一版的记录，其中关于速度达标的说法以 §4.4「对 §4.3 的更正」为准。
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

> 本节是第一版实现者的记录。接手复核（§4.4）更正了其中几处，读本节的结论前先看 §4.4「对 §4.3 的更正」。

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

### 4.4 接手复核（2026-12-02）

第一版实现（§4.3）上库后换人接手。用户 2026-12-02 的要求是「接手 RFC-633 并推进到完结，可以回顾下之前的实现是否有问题」。本节记录复核的方法、查出的问题、处置与验证，并更正 §4.3 里与事实不符的说法。

#### 方法

1. **分块读码检视**：九路只读 subagent 各读一块（投影、汇总与样本、环节 / 人工门 / 类型、列表、信号与删除归档、统计任务 / 缓存 / 推送、前端、公共组件、用例与验收），只审功能。它们报出的每一条都由接手者对照源码核实后才采纳，不成立的弃置。
2. **独立口径对照**：把实现前的提交 `221eeba5b` 导出运行（旧的内存算法），与 HEAD 各起一个 daemon，指向同一份演示库（790 个任务）的两个副本，经 HTTP 对同一批请求逐项比 JSON。仓内的新旧对照用例不能替代这一步：第一版改过作为基准的旧算法（见下「口径」）。
3. **真实数据**：本机开发库（备份后）由 schema 14 升到 20 并回填：12 个任务得到 7 个单元、5 个非单元任务行、3 个交办，`/health` 的统计项与各接口正常。§2 第 5 步在第一版没有做。
4. **性能取证**：SQLite 52 万个单元的满量夹具上，在进程内逐个量冷算；演示库（真实形态：每个单元约 6 次执行、9 次调用、57 行事实）上量回填。

#### 口径对照的结果

| 批次                                                                      | 请求数 | 除合同新增字段外的差异       |
| ------------------------------------------------------------------------- | ------ | ---------------------------- |
| 汇总：全部 / 各类型 / 各能力 × 6 个时间段 × 对比上一期 × 5 个时区         | 123    | 无                           |
| 汇总：各种“只看” × 对比上一期 / 按版本对比                                | 813    | 两类，见下                   |
| 列表：范围、当前、实际消耗、明细（全部排序 × 过滤 × 翻页 × 搜索）、调用表 | 1,813  | 无（只有“此刻”相关的毫秒差） |
| 4 个只能看部分任务的账号，同上                                            | 2,724  | 同上两类                     |

两类差异：

- **“只看 = 某个模型”时“按系统类别看”**：旧算法是空表，新算法有行。成因是第一版改了旧算法 `domain/process/breakdown.ts` 的 `partKeysOf('system')` 去贴合新 SQL，仓内对照因此看不出。新结果与同一视图“按执行原因看”的“系统工作”一行自洽，保留，登记进 proposal §5、§8，**待用户确认**。
- **提示点名“最差环节”时的并列取舍**：两个环节一样差时，两套算法点的不是同一个（取决于各自的遍历顺序）。已改为按环节键的字典序取第一个，两边一致；登记进 proposal §5、§8。

修复全部完成后在当前代码上重跑了同样四批，结果见本节「集中验证」。

#### 查出并修复的功能缺陷

编号沿用复核台账（A 投影、B 汇总与环节、C 列表、D 信号与归档、E 任务 / 缓存 / 推送、F 前端、G 用例）。每一项都带回归用例，用例文件顶部写明锁的是哪一条。

| 编号               | 问题（用户会遇到什么）                                                                                             | 处置                                                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| A-F1               | “未结束单元已全部投影”要求某一刻没有任何实时标记；有负载时可能长期不成立，升级后“当前”一直 409                     | 只看启动标记写完那一刻已在等的标记（`jobs.ts`、`projectionStore.hasPendingLiveMarks`）                                               |
| A-F2               | 装配之后的错误（展开、写入）让整片作废：不计失败、不释放认领，120 秒后原样重来，永不结束；回填标记的单元会卡住回填 | 单元级的错误只算该单元失败；整批写失败时逐个单元重写；共用的读取失败时逐个单元重新投影（`projector.ts`、`jobs.ts` 的 `projectEach`） |
| A-F3               | 租约过期后被再次认领，迟到的写入盖掉新结果，并可能留下无原因的脏行（再也认领不到）                                 | 写入时看这个单元在本次认领之后有没有被投影过，有就不写（`projectionStore.write`；实现门后由“认领是否仍是我的”改为此规则）            |
| A-F4               | 60 秒兜底只读前 5,000 个运行中任务                                                                                 | 分页读完（事实端口 `runningTaskIds` / `activeCaseIds` 加游标）                                                                       |
| A-F5               | 5 次失败可在 1 秒内用完；“每日重试”实际一到两天；从未成功的失败占位行永不清理并永久计入“统计没能算出”              | 失败退避 5 秒 × 次数；每小时检查、满一天重试；保留期清理占位行；已归档的不计数                                                       |
| A-F6               | 回填进度按 366 天算：一个月历史的安装到 8% 就完成                                                                  | 按需要覆盖的历史跨度算（事实端口 `oldestStartedAt` / `oldestCaseCreatedAt`）                                                         |
| A-F7               | 归档事务（可串行化）里读写版本热行，与投影互相重放                                                                 | 版本改为提交后另起事务推进                                                                                                           |
| B1-F2              | 只有运行中调用到达的环节没有环节行，环节行之和小于合计                                                             | 环节引用计入 `call-place`                                                                                                            |
| B2-F2              | 环节很多的工作流（内联表超过 500 项）在 SQLite 上每个汇总都报错                                                    | 内联表改为一个 `VALUES` 列表（`sqlParts.valuesTable`）                                                                               |
| B2-F3              | 任务已全部归档的能力，选到没有它的单元的时间段时“找不到”                                                           | 汇总与三个列表都先问投影里它曾有过的单元                                                                                             |
| B2-F4              | 没有调用节点的被调起任务，占位环节被标成“已移除”并排到前面                                                         | 占位环节不算“执行过的节点”                                                                                                           |
| B2-F6              | 最新定义读不到时，能力详情与汇总对同一个脑图给出两个分类覆盖率                                                     | 两处都按“未知”处理                                                                                                                   |
| C-F1 / E-F1        | 从未投影成功的任务让实际消耗永久 409，包含它的自定义周期任务全部失败；刚开始的任务也会让整张卡片短暂 409           | 已放弃的任务的调用计入“不属于任何单元”；回填完成后不再拒绝；统计任务的实际消耗一步等待重试                                           |
| C-F3               | 上述读取给缺失任务置实时标记，回填期间抬高“统计延迟”                                                               | 回填期间置后台标记（`marks.createReadMarks`）                                                                                        |
| C-F4 / F-F6        | 调用表里已归档单元仍是链接，点开是“找不到”                                                                         | 响应带 `archived`，页面不给链接并标“已归档”                                                                                          |
| C-F5               | 明细的“运行中 / 等人处理 / 已中断”在升级后只列出已投影的那几个                                                     | 与“当前”一样先等未结束单元投影完（409，原因 `unfinished`）                                                                           |
| C-F6               | 页码大到溢出时 500                                                                                                 | 偏移钳到安全整数，返回空页                                                                                                           |
| C-F7               | 时间段未覆盖时页面把所有账号当作能看全部                                                                           | 用账号最近一次已解析的权限兜底                                                                                                       |
| D-F1               | 对节点执行的人工操作（打开评审、评论、追问）把节点执行 id 当任务 id 上报：真正的任务没被标记，另留下垃圾墓碑行     | 经事实端口 `tasksOfNodeRuns` 映射到任务                                                                                              |
| D-F2               | 宿主任务先于交办投影时被当作普通任务判为可归档，交办永久丢这部分调用                                               | 宿主行记下所属交办，就绪检查等交办                                                                                                   |
| E-F4               | 只是窗口滑动的刷新永远排在版本变化的刷新后面，安静的视图不动                                                       | 等满 30 秒的排到最前                                                                                                                 |
| E-F5               | `observation.changed` 没有每秒一帧的限制，执行实例每个版本发两次                                                   | 按范围版本去重、每秒最多一帧                                                                                                         |
| E-F6 / F-F3        | 已完成但“有新变化”的自定义结果，10 秒后再打开（或同事打开）从 0% 重算                                              | 页面请求直接返回已有结果并标注，只有“重新统计”重算                                                                                   |
| E-F7               | 停止统计任务执行器要等任务算完（切换数据库时可达分钟级）                                                           | 交还为待执行，最多等 2 秒                                                                                                            |
| E-F8               | 记失败的写库本身失败时成为未处理的拒绝                                                                             | 捕获并上报                                                                                                                           |
| E-F9               | 别的能力删了任务，这个能力的结果被标“有新变化”                                                                     | 墓碑按能力过滤                                                                                                                       |
| E-F10              | 同一个键的并发请求建出两个任务                                                                                     | 检查与插入在同一事务里串行化                                                                                                         |
| F-F1               | 只能看部分的账号在量大时，固定周期每次重取都新建一个任务，任务越堆越多                                             | 固定周期按跨度共用一个键，结果仍成立就复用                                                                                           |
| F-F2               | 已解决告警翻页重算整份汇总（约 150 条 SQL；自定义周期下在请求里全量重算）                                          | 后续页只读这一页                                                                                                                     |
| F-F4               | 平台调用的页面不跟着变化刷新                                                                                       | 随“全部”的变化失效                                                                                                                   |
| F-F5 / F2-1        | 列表缩短或换时间段后停在越界的页：空表、没有页码、回不去                                                           | 越界时仍显示页码并说明“第 N 页没有内容”，“上一页”回到最后一页；页数算法归到公共组件                                                  |
| F-F7               | “统计没能算出”的个数是全库的，句子读起来像本范围的                                                                 | 文案写明是整个系统的                                                                                                                 |
| F-F8               | “当前”被拒时说“这段时间更早”                                                                                       | 单独的原因与文案                                                                                                                     |
| F2-2 / F2-3 / F2-4 | 两处计数没有千分位；重新统计的进度条名字是一句说明；空状态里的进度条只有标签那么宽                                 | 分别修正                                                                                                                             |
| M3 / B1-F5         | 很久没人看的视图再打开时先给很久以前的数字与时间范围；提示同理                                                     | 上一次的结果超过 2 分钟（提示 5 分钟）不再代替新结果                                                                                 |
| M5                 | 空闲的安装每秒写一次排空时刻                                                                                       | 每 15 秒                                                                                                                             |
| G-F4               | AC-8（价格规则不变）没有任何用例                                                                                   | 补用例：改价与补录过去的价格后重投影，已统计的成本不变，之后的调用按新价格                                                           |

设计原文与实现不符之处统一更正在 design §17.1；确认存在、影响小、本 RFC 不改的记在 design §17.2。

#### 对 §4.3 的更正

- **“固定周期 2 秒内打开”**：§4.3 的 1～6 毫秒是结果缓存命中的耗时。冷算（第一次打开、换范围、换“只看”、页面关闭几分钟后再开）见下表，目标规模下超过 2 秒。
- **“变化 10 秒内可见”**：PostgreSQL 的 9.52 秒只量了“全部 · 近 7 天”一个视图。近 30 天、90 天的视图重算一次要 10.7 秒与 27 秒，开着这两个视图时做不到 10 秒。
- **“写入延迟不超过 1.2 倍”**：断言是 `基线 × 1.2 + 5 ms（p99 为 + 10 ms）`。SQLite 的基线约 10 毫秒，§4.3 的实测 p99 为 1.45 倍，回填中 p95 / p99 为 1.59 / 1.87 倍，靠绝对余量通过；接手后重跑的 6 遍里（见「集中验证」）并发时 p95 为 1.02～1.40 倍，回填中 1.41～1.64 倍。绝对值很稳（并发时 p95 10～13 毫秒，回填中 13～15 毫秒），比值的起伏主要来自基线自己的波动（8.8～10.2 毫秒）。PostgreSQL 的比值在 1 以下。
- **回填外推**：用的夹具每个任务 1 次执行、0 次调用，且不经过回填作业（§4.3 记 53.6 个单元 / 秒、2.69 小时；接手后在同一台机器上新旧代码各跑，都是 41～45 个 / 秒、3.2～3.5 小时）。真实形态下 SQLite 实测 14.5 个单元 / 秒，52 万个约 10 小时（预算 12 小时内，余量不大）；PostgreSQL 的真实形态没有测，按同样的比例外推约 15 小时，超过 6 小时的预算。
- **“46/46、44/44 pass”**：规模用例每种数据库是一个用例；这两个数字是严格模式下那一个用例里 `expect()` 的次数（SQLite 46 次，PostgreSQL 的分支少两条断言，44 次），不是用例数。接手后在 SQLite 上重跑得到的同样是 1 个用例、46 次断言（见「集中验证」）。本条在接手复核的第一稿里写成了“对不上，无法复核”，那是接手者看错了，已更正。
- **“未结束单元已全部投影”的判定**：§4.3 写的判定已按 A-F1 改掉。

#### 冷算实测（SQLite，52 万个单元，进程内，本机负载约 7）

除注明外，下表是不带 `breakdowns` 参数的请求，即一次要回全部“按…看”的维度。页面打开时只要它显示的那一个维度（“全部”范围是“按类型看”），耗时约为一半；T19 量的就是页面的这个形状，数字见「集中验证」。

| 视图                                       | 耗时               | SQL 条数    |
| ------------------------------------------ | ------------------ | ----------- |
| 全部 · 近 24 小时                          | 0.19 秒            | 约 150      |
| 全部 · 近 7 天（对比上一期）               | 0.64 秒（0.70 秒） | 约 150～180 |
| 全部 · 近 30 天                            | 2.5 秒             |             |
| 全部 · 近 90 天（全部维度 / 页面默认维度） | 7.4 秒 / 3.7 秒    |             |
| 工作流类型 · 近 90 天                      | 7.3 秒             |             |
| 一个工作流 · 近 90 天                      | 1.4 秒             | 89          |

每次汇总发 150～183 条 SQL，全部串行；耗时与窗口内的单元数成正比：页面默认的形状约 25～30 微秒每单元每次（近 90 天 3.7 秒 / 12.8 万个；PostgreSQL 自报 27 秒 / 129 万个，同一量级），全部维度一起要约 58 微秒。按页面默认的形状，2 秒冷开的上限约为窗口内 7～8 万个单元。

design §16 的第一步退路（加覆盖索引、精简读取列）补不上这个差距：在“全部 · 近 90 天（页面默认维度）”上取最慢的 14 条语句看执行计划，对基表的访问全部已经是索引范围查找（`observation_units_type_idx`、`observation_unit_facts_kind_started_idx`），没有全表扫描；这 14 条合计占 59%，最大的一条约占 8%，其余 139 条平均约 10 毫秒。耗时来自“同一个窗口被一百多条语句各扫一遍”，不来自某一条语句的访问路径。PostgreSQL 上另有一个与设计的偏离直接相关：汇总的 SQL 全局一次只跑一条（design §17.2），不是 §8.1 写的页面 4 个连接；`summary.ts` 里的注释给出的理由是给并发写入留出 CPU 与缓冲余量（即 AC-11 的写入延迟）。放开它能缩短冷开，代价落在写入延迟上，两者在同一台数据库上此消彼长；放开后各是多少没有测过。

#### 用户的决定（2026-12-02）

用户看过下面两项后答复：「你审视看是不是所有类型CI都通过了，通过了就done，接受当前的性能规格」。即第 1 项选 (a)：proposal §6 与 AC-3 / AC-4 / AC-11 已按下表的实测改写，预聚合不在本 RFC 内做。第 2 项用户没有单独表态，两处口径差异随收口按现状保留。各类 CI 的结果见本节末「各类 CI」。

1. **速度目标在目标规模下没有全部达到。** 按 proposal §6 批准时的字面逐项：

   | 部署                                                    | 没有达到                                                                                                                                                                                                                                                                                    | 达到                                                                                                                                                                                                     |
   | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | SQLite，52 万个单元（接手后重测，6 遍）                 | 近 90 天的冷开 3.8 秒（目标 2 秒）；写入延迟的比值超过 1.2 倍（并发时 p95 1.02～1.40 倍，回填中 1.41～1.64 倍；基线 9～10 毫秒，绝对值多 0～6 毫秒，靠断言里的绝对余量通过）；回填中事件循环最大卡顿 6 遍里 2 遍超过 100 毫秒（325、428 毫秒，一条不耗 CPU 的语句在等待；其余 30～55 毫秒） | 近 24 小时 / 7 天 / 30 天的冷开 0.2 / 0.35 / 1.3 秒；变化到页面可见 p95 1.3 秒；自定义一整年 34 秒；实时负载下事件循环最大卡顿 14～27 毫秒；回填在预算内（薄夹具外推 3.2～3.5 小时，真实形态约 10 小时） |
   | PostgreSQL，520 万个单元（§4.3 的记录，接手后没有重测） | 冷开：近 7 天 2.8 秒、近 30 天 10.7 秒、近 90 天 27 秒；“变化 10 秒内可见”只在近 7 天的视图上量过（9.5 秒），近 30 天、90 天的视图重算一次就超过 10 秒；回填按真实形态外推约 15 小时（预算 6 小时，没有实测）                                                                               | 缓存命中的打开 1～2 毫秒；自定义一整年 3.7 分钟；写入延迟的比值在 1 以下；事件循环                                                                                                                       |

   “冷开”指第一次打开、换范围、换“只看”、页面关了几分钟再开；页面一直开着时由后台刷新保持，打开过的视图是毫秒级。数据量小时冷开也快：页面默认的请求在窗口内约 7～8 万个单元以下都在 2 秒内。

   design §16 写明：加索引、精简读取列之后仍不够时做可合并的预聚合，这是新设计，须回设计门并由用户确认；第一版没有走这一步。索引一步已经在（见「冷算实测」）。可选：
   - (a) 接受现状，把 proposal §6、AC-3、AC-4、AC-11 的承诺改成上表的实际情况，RFC 收口；
   - (b) 另立 RFC 做可合并的预聚合，达到原承诺；分位数要求精确，预聚合后的分位数怎么算是那份设计要回答的问题；
   - (c) 在 (a) 的基础上加预热（后台保持默认视图常新），代价是数据库上的持续负载，目标规模的 PostgreSQL 上近 90 天的视图刷新一次要 27 秒，与写入延迟的目标相抵。

   另有一个不需要新设计的旋钮：PostgreSQL 上汇总的 SQL 现在全局一次只跑一条，设计写的是页面 4 个连接。放开能缩短冷开，会不会让写入延迟超标要在 520 万的夹具上重测。

2. **两处未登记的口径差异**（proposal §5 末）是否保留。

#### 实现门（2026-12-02）

修复与用例全部写完、集中验证通过后，由本会话派生三路只读 subagent 检视未提交的改动（投影写入侧、统计读取侧、前端），提示里写明只审功能。三路都判通过（无 P0、P1），共 11 条 P2，逐条核实后的处置：

| 来源 | 发现                                                                                                                           | 处置                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| 投影 | 本次新加的认领围栏按“认领是否还是我的”判断：投影一次超过租约（120 秒）的单元会被 PostgreSQL 的两个并发片来回认领，永远写不进去 | 改为“这个单元在我认领之后有没有被投影过”（design §17.1 §4 第 1 步）             |
| 投影 | 帧的去重在入队时就记“已发”：转发器摘下期间的变化丢失，之后轮询补发的同一版本又被当作发过                                       | 送达才算发过；没人监听时留着，接回后补发                                        |
| 投影 | 整片失败后立即原样放回：被一个单元弄坏的片每秒失败一次，SQLite 上排在后面的全部等着                                            | 逐个单元重新投影，弄坏它的单元单独失败并计数                                    |
| 投影 | 单个单元的写入瞬时失败、随后“记失败”成功，就算作它自己的失败                                                                   | 写入试两次才记失败                                                              |
| 投影 | 归档后的版本推进在维护 Worker 里失败时没有上报，且可能被 Worker 结束打断                                                       | 影响限于页面晚一个滑窗周期（30 秒）看到归档标记；注释与 design §17.1 写明，不改 |
| 读取 | 自动刷新复用已完成的任务时，漏掉“在它算的窗口结束之后开始、在它完成之前就已投影”的单元                                         | 复用前另查这段时间有没有新开始的单元                                            |
| 读取 | “任务全部归档的能力”只修了汇总，明细、调用表、实际消耗仍是 404，同一页上一半是零、一半是“找不到”                               | 三个列表同样先问投影里它曾有过的单元                                            |
| 读取 | 只滑窗的刷新等满 30 秒后只是并入“版本有变化”的一类，慢的视图仍可能再等一两分钟                                                 | 等满 30 秒的排到最前                                                            |
| 读取 | 太旧的结果让读取方去等后台优先级的刷新（提示的刷新排在全部语句之后），页面忙时可能一直等                                       | 不等后台计算：照旧先给上一次的结果；有人等的计算按等待者的优先级跑              |
| 读取 | 从未投影成功且已放弃的任务，负责人自己的实际消耗里不含它的调用                                                                 | 与“从未成功的不计入”一致，记入 design §17.2，不改                               |
| 前端 | 越界页的空状态仍写“这个筛选下没有…”，与下面的页码矛盾                                                                          | 改为“第 N 页没有内容：共 M 个，往前翻”                                          |

另按检视意见补了一处：统计任务失败而“记为失败”没写进去时，由之后的轮次补写（原先停在“运行中”直到重启）。

#### 集中验证（2026-12-02）

全部修复与用例写完后集中进行；实现门的修复之后把受影响的部分又跑了一遍，下表是最后一次的结果。

| 项                                                                                                                                                                                                          | 结果                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 类型检查（shared / backend / frontend）、eslint（三包，零警告）、`lint:promises`、prettier                                                                                                                  | 通过                                                                                                                                                                                                                                                                  |
| 后端 RFC-633 的 40 个用例文件，SQLite 与 PostgreSQL 17 各单独一遍                                                                                                                                           | 各 430 个用例，全部通过                                                                                                                                                                                                                                               |
| 后端 234 个文件（RFC-633 全部、RFC-616 / 630 / 371 相关、架构守卫全量），两种数据库同进程、默认超时（CI 的跑法）                                                                                            | 2,885 通过，5 跳过（原有），0 失败                                                                                                                                                                                                                                    |
| 后端全量（SQLite，4 分片）                                                                                                                                                                                  | 27,520 通过，143 跳过（原有），2 失败。两个失败都是超时（四个分片并行，本机负载 25）：`rfc396-mr-bridge` 的一个用例（默认 5 秒超时，用了 5.08 秒）与 `rfc213-restore` 的一个用例（90 秒超时），都在本次没有改动的模块里；两个文件随后单独运行，54 个用例全部通过      |
| shared                                                                                                                                                                                                      | 2,451 通过                                                                                                                                                                                                                                                            |
| 前端全量                                                                                                                                                                                                    | 913 个文件、8,282 个用例，全部通过                                                                                                                                                                                                                                    |
| 端到端（重建单二进制，Chromium）：`rfc633-observability-jobs`、`rfc630-observability`、`rfc630-observability-aspects`、`a11y-observability-light`、`a11y-observability-dark`                                | 17 个用例，全部通过                                                                                                                                                                                                                                                   |
| 独立口径对照在最终代码上重跑（同上四批，约 5,500 个请求）                                                                                                                                                   | 5,473 个请求。差异的类别与个数和修复前逐项相同：合同新增的字段（已解决告警的分页形状、`archived`、“只看”候选里的账号）、与“此刻”有关的毫秒差，以及上面两类口径差异（“只看 = 模型”12 + 16 个请求，提示并列 2 + 13 个请求——旧提交没有改，所以这两类仍在）。没有新增差异 |
| 用户路径（当前代码的实例，经 HTTP）：自定义周期的并发创建只建一个任务、再次打开直接返回结果、“重新统计”新建、只能看部分的账号各算各的且互不可见、取消；已解决告警翻页；超大页码；“当前”；平台调用；实际消耗 | 符合预期                                                                                                                                                                                                                                                              |
| 目视：未覆盖状态的进度条（明 / 暗，含 240 像素宽的窄卡片）                                                                                                                                                  | 宽度 320 像素，窄卡片内不溢出                                                                                                                                                                                                                                         |
| 页面（重建的二进制，演示库副本，无头 Chromium）：概况、明细、明细的越界页、稳定性、人工介入                                                                                                                 | 渲染正常，控制台无报错；越界页显示“第 999 页没有内容：这个筛选下共 506 个任务与交办，往前翻。”与页码，未解决告警 297 条分 6 页                                                                                                                                        |

T19 满量严格模式（`AW_PERF_STRICT=1`）的 SQLite 一侧（52 万个单元）在本机跑了 6 遍：当前代码 4 遍，接手前的提交 `36edfe261`（导出到临时目录）2 遍，新旧交替，本机负载 6～10。通过的每遍是 1 个用例、46 次断言。

| 指标                                      | §4.3 的记录 | 接手前，2 遍              | 接手后，3 遍                           | 接手后，用例加预热后 1 遍 |
| ----------------------------------------- | ----------- | ------------------------- | -------------------------------------- | ------------------------- |
| 冷算 全部 · 近 7 天（ms）                 | 370         | 352、357                  | 347、339、355                          | 347                       |
| 冷算 全部 · 近 30 天（ms）                | 1,316       | 1,258、1,241              | 1,256、1,287、1,281                    | 1,275                     |
| 冷算 全部 · 近 90 天（ms）                | 3,877       | 3,855、3,785              | 3,798、3,824、3,828                    | 3,838                     |
| 自定义一整年的统计任务（秒）              | 没有记      | 33.6、33.6                | 33.8、33.6、33.5                       | 33.6                      |
| 变化到页面可见，p95（秒）                 | 1.55        | 1.44、1.61                | 1.73、1.73、1.73                       | 1.31                      |
| 并发时的写入延迟 p95，基线→并发（ms）     | 9.9→10.5    | 8.8→12.3、10.2→12.0       | 9.0→10.6、8.9→12.0、9.6→9.7            | 9.5→12.8                  |
| 回填中的写入延迟 p95（ms）                | 15.7        | 14.4、14.5                | 13.2、13.5、13.7                       | 13.4                      |
| 事件循环最大卡顿，实时负载 / 回填中（ms） | 24.0 / 52.6 | 15.9 / 325.5、19.7 / 54.5 | 16.4 / 46.0、13.8 / 427.7、26.5 / 34.6 | 17.9 / 29.7               |
| 回填抽样的吞吐（个 / 秒）                 | 53.6        | 42.0、45.2                | 43.4、41.1、43.1                       | 42.0                      |
| 结果                                      | 通过        | 失败、通过                | 通过、失败、通过                       | 通过                      |

从这 6 遍看出三件事：

- **冷算、统计任务、回填吞吐，接手前后没有差别。** §4.3 记的 53.6 个 / 秒在同一台机器上新旧代码都复现不出，是当时机器状态不同。
- **“变化到页面可见”接手后稳定慢 0.3 秒，只在第一个样本上。** 给结果缓存加临时跟踪后逐个样本对照：12 个样本里第 2～12 个新旧相同（1.0～1.3 秒，由“同一视图最快每秒重算一次”决定），第一个样本旧 1.42 秒、新 1.72 秒，12 个样本的 p95 取到的就是它。原因在用例：第 2 阶段把时钟往前拨了 3.5 分钟（6 次 35 秒的窗口滑动），进入第 4 阶段时五个视图都成了“超过 2 分钟没人读”的视图，按接手后的规则先算再答（design §17.1 对 §8.10 的更正），第一个样本的刷新排在别的视图的重算之后。这量到的是“重新打开页面”，不是用例要量的“开着的页面”。用例已改为进入第 4 阶段前先把五个视图读一遍（`rfc633-scale-and-load.test.ts`）；改后 p95 为 1.31 秒，其中有一个样本的“投影→帧”是 0.34 秒——预热后前两个样本相隔不到 1 秒，第二帧被“每秒最多一帧”推后，属设计内的行为。PostgreSQL 上一次可以算两个视图，这个现象应当更轻，没有实测。
- **“回填中事件循环最大卡顿 ≤ 100 毫秒”这条断言在本机不稳定**：6 遍里 2 遍超限（325、428 毫秒），新旧代码各一遍，与接手的改动无关；其余 4 遍在 30～55 毫秒。慢语句日志指出了卡住的那一条：一遍是往 `observation_unit_viewers` 插一行（325 毫秒，CPU 0 毫秒），一遍是读积压的那条 `SELECT`（412 毫秒，CPU 1 毫秒）。语句本身不耗 CPU，是在等待（磁盘或锁），不是在计算。等的是什么没有查明；当时本机还有别的负载。

按 proposal §6 的字面，SQLite 这一侧没有达到或没有稳定达到的是三项：近 90 天的冷开（3.8 秒；近 24 小时、7 天、30 天在页面默认维度下都在 2 秒内，近 30 天把全部维度一起要时是 2.5 秒）；写入延迟的比值（6 遍里并发时 p95 为 1.02～1.40 倍、回填中 1.41～1.64 倍，基线 9～10 毫秒，绝对值多 0～6 毫秒，靠断言里的绝对余量通过）；回填中的事件循环卡顿（见上）。

没有重跑的：PostgreSQL 一侧的满量严格模式（520 万个单元，本机跑不动）。它的数字仍是 §4.3 的，其含义按上文“对 §4.3 的更正”理解。严格模式没有接进任何工作流（`.github/workflows` 里没有 `AW_PERF_STRICT`），只能手工跑。

托管 CI（`3a44be2aa`，run 46883743793）：类型检查与 lint、静态检查、后端四个分片、真实 PostgreSQL、前端分片 1/2、三个系统的构建与 Playwright 全部通过；视觉回归（run 46883743774）通过。前端分片 2/2 红了 1 个用例（4,050 个里）：`tests/form.test.tsx` 的 `onSelect` 断言。它与本 RFC 的改动无关——失败的文件、被测组件、测试配置都不在提交里；按该次运行的种子在本地复现后，定位到另外三个测试文件留在共享的 react-dom 模块里的 `mouseDown` 状态（`dom-shared` 项目是 `isolate: false`）。没有代改，也没有用重跑换绿；证据与定位方法见 `docs/dev-gotchas.md` 文末一节。后继证据：紧接着的纯文档提交 `0eddd9206`（父提交是 `3a44be2aa`，差异只有三个文档）触发的仍是完整档 CI（run 46886353254），全部通过，含前端两个分片。给规模用例加预热的提交 `1ca842b0a`（run 46896646921）走的是只跑被改用例的一档：该用例在 SQLite 与 PostgreSQL 上各以默认规模跑了一遍，都通过。

#### 各类 CI（2026-12-02）

用户的条件是「所有类型 CI 都通过」。下表每一行都是含本 RFC 接手检视提交（`3a44be2aa`）的代码上的托管运行；本 RFC 的代码在 `1ca842b0a` 之后没有再变，其后的提交是「只看」下拉框的弹层修复（`746b6d580`）与 RFC-635 托管验收中的用例和 CI 修复。各运行的耗时与失败样本见 RFC-635 的 [acceptance.md](../RFC-635-ci-e2e-lpt-backend-pool-pg-smart-reset-toolchain-and-tiering/acceptance.md)。

| 工作流 / 档位                                                                                                            | 提交                      | 运行                                                                      | 结果                                                                           |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 主 CI `full`（手动触发，最终代码）                                                                                       | `6d440b5dd`               | `47003816072`                                                             | 30/30 通过                                                                     |
| 主 CI `full`（push）                                                                                                     | `cbb791d4c`               | `46969454311`                                                             | 30/30 通过                                                                     |
| 主 CI `standard`（push）                                                                                                 | `6d440b5dd`               | `47003774265`                                                             | 21/21 通过                                                                     |
| 主 CI 只改 `e2e/`（push，最后一次改代码的提交）                                                                          | `11ff21019`               | `47005099871`                                                             | 17/17 通过                                                                     |
| 主 CI 纯前端（手动 `mode=auto`）                                                                                         | `217470fc7`               | `46913172325`                                                             | 12/12 通过                                                                     |
| 主 CI 定向后端单测 / 定向前端单测（push）                                                                                | `1ca842b0a` / `a0d0aeafd` | `46896646921` / `46975221735`                                             | 6/6 通过                                                                       |
| 主 CI 计时基线（push）                                                                                                   | `7c556d64b`               | `46989084803`（第 2 次）                                                  | 17/17 通过；第 1 次有一个作业 15 分钟超时且没有日志、一个 macOS 作业没分到机器 |
| 主 CI `docs-only`（push）                                                                                                | `c64f8d4cf`               | `46897413208`                                                             | 3/3 通过                                                                       |
| `backend-full-nightly`                                                                                                   | `a0d0aeafd`               | `46975377475`                                                             | 21/21 通过                                                                     |
| `backend-macos-nightly`                                                                                                  | `cbb791d4c`               | `46969743725`                                                             | 6/6 通过（分三次：没通过的都是没分到机器）                                     |
| `e2e-full-nightly`                                                                                                       | `7c556d64b`               | `46989190005`                                                             | 6/6 通过                                                                       |
| `e2e-cross-os-nightly`                                                                                                   | `dcf5ac8ca`               | `47001613404`（此前两次 `46978226995`、`46995582033` 同样 13/13）         | 13/13 通过（有两条用例重试才过，其中观测页规格的一条已在 `11ff21019` 修）      |
| `e2e-webkit-nightly`                                                                                                     | `7c556d64b`               | `46997051168`                                                             | 10/10 通过                                                                     |
| `visual-regression-nightly`                                                                                              | `746b6d580`               | `46901530336`                                                             | 59/59 通过                                                                     |
| `windows-platform`                                                                                                       | `a0d0aeafd`               | `46975597902`                                                             | 2/2 通过                                                                       |
| `postgresql-evidence`                                                                                                    | `c64f8d4cf`               | `46898873339`                                                             | 5/5 通过                                                                       |
| `release-upgrade-nightly`                                                                                                | `c64f8d4cf`               | `46898881440`（第 3 次）                                                  | 87/87 通过（前两次 86/87，macOS 验证没分到机器）                               |
| `maintenance-soak-nightly`、`evidence-soak-nightly`、`git-protocols-e2e`、`integration-opencode`、`design-links-nightly` | `c64f8d4cf`               | `46898888732`、`46898896183`、`46898905521`、`46898913844`、`46898935741` | 通过                                                                           |

验收期间出现过、与本 RFC 有关的三处：`73daf97ac`（接手前的代码）上 macOS 夜间里「stop waits for the slice in progress; no other starts」失败，是停止之后还会多认领一次的真实缺陷，第一版实现者随后在 `ab42d097f` 里修掉；观测页端到端助手的 `/api/config` route 在页面关闭时没有兜底，Windows 上使一条用例重试才过（`dcf5ac8ca` 已修）；两份观测页规格的启动钩子预算（90 秒）小于助手自己的等待上限，macOS 上超时一次、重试通过（`11ff21019` 已修）。
