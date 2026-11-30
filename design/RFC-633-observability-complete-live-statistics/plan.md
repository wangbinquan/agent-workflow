# RFC-633 交付计划

- 状态：Draft，第 2 版（2026-11-29），与 [proposal](./proposal.md)、[design](./design.md) 一同待批；批准前不改生产代码。
- 纪律：按仓库文首硬规则，先完成全部生产实现、接线与测试用例编写，再集中验证。开发期间只做语法与格式的静态自查。提交信息前缀 `feat(observability): RFC-633 …`。

## 1. 任务

| 编号 | 内容 | 主要位置 |
| --- | --- | --- |
| T1 | **共享合同**：<br>• 去掉 `OBSERVATION_UNIT_LIMIT` 等上限常量，保留分页大小<br>• 分组、告警、已解决告警、“当前”、调用表改为页码分页的响应<br>• `note` 去掉 `partial`，增加覆盖范围、延迟与统计失败数<br>• 统计任务、回填进度、`/ws/observation` 帧的 schema | `packages/shared/src/schemas/observability.ts`、`ws.ts` |
| T2 | **方言能力 `orderedRank`**：PostgreSQL 与 SQLite 的单组与分组实现，两种引擎的用例与能力矩阵 | `platform/persistence/capabilities.ts` 与渲染器 |
| T3 | **六张表**（design §3，`retention.operational`）与结构历史 0015～0020：<br>• 导出、`bootstrap/persistenceSchema.ts`、目标表名册<br>• 发布升级种子：手写业务行，加每表一项 `historyExpectations: {table, rows: []}`<br>• 独立手写的映射预言与 `rebuildMeaning`<br>• `activeTableCount` 246→252、守卫表集合<br>• 把 `rfc401-epoch2-history-bridge` 的整链用例改为“相邻版本各一次 + 一条整链” | `modules/run-observability/infrastructure/persistence/`、`db/schema-history/epoch2/`、`tests/fixtures/release-upgrade/` |
| T4 | **domain**：<br>• `flattenUnit()` 与 `factRows.ts` 的类别列表<br>• 规则表 `OBSERVATION_FIGURE_RULES`（design §8.3）<br>• 最近秩<br>• 读取时套用的定义、目录补全与成员归并（design §2.2） | `modules/run-observability/domain/process/` |
| T5 | **application**：<br>• `projectUnits` / 定稿 / 失败终态<br>• 待重算的取批、优先级、节流与回填配额<br>• `ObservationChangeNotifier`<br>• 投影存储与统计查询的端口 | `modules/run-observability/application/` |
| T6 | **infrastructure**：<br>• 投影写入：批量、墓碑与归档检查、`fingerprint`<br>• 统计查询适配器：summary 含惰性分组、units、live、calls、scopes、actual、jobs<br>• 可见者连接<br>• 结果缓存 | `modules/run-observability/infrastructure/statistics/` |
| T7 | **事实端口**：<br>• 按 id 批量取任务与交办<br>• 未结束单元、按开始时间倒序的游标分页，去上限<br>• 交办的整批列表<br>• 祖先链<br>• 数字员工按交办自身版本装配<br>• 工作流保留节点 id<br>• 工作组保留原始成员键与名册快照<br>• 告警按单元读取 | `platform/contracts/processFacts.ts`；task-execution、collaboration、digital-employee、system-operations 的适配器 |
| T8 | **变化信号**：<br>• 两个持久消费者 `observation-projection-task` / `-collaboration`（`durable-effect-recorded`），各由生产方的消费者工厂创建<br>• 新合同 `platform/contracts/processFactChanges.ts` 与各写入点的提交后提示（design §2.3 表），含 digital-employee 的 outbox 发布之后、协作者与观察者的全部写入点<br>• 可暂停的提示合并器<br>• bootstrap 转发告警增量<br>• run-observability 模块内的调用受理与结束、操作提示 | 各模块 infrastructure、`platform/contracts/`、`bootstrap/` |
| T9 | **删除与归档**：<br>• `TaskDeletionObservationPort`：子树与祖先链、删除关联与继承行、墓碑、删除恢复路径、提交后通知<br>• `TaskArchiveObservationPort`：`unfinalizedUnits` 含待重算与 `host-ref` 映射、`markArchived`<br>• 归档驱动的优先回填<br>• 归档候选的 keyset 续扫与扫描上限<br>• 宿主任务已归档的交办保留其行<br>• 维护 Worker、手动归档、预览三处接线<br>• Worker 图里的适配器 | task-execution、run-observability、`bootstrap/` |
| T10 | **后台作业**：<br>• `observation-projection`：持续排空、唤醒闩、按片限时、优先级、节流、回填份额、比较后写入<br>• 运行中与进行中的兜底（60 秒）<br>• 启动补齐与每小时的滚动复核<br>• `observation-backfill`：任务与交办（ULID）合并游标<br>• `observation-retention`：每日，按结束时间，含墓碑与过期任务<br>• `observation-statistic-jobs`<br>• 生命周期程序、节拍、两种 daemon 的后台作业清单、可暂停句柄 | `bootstrap/daemonLifecycleProgram.ts`、`daemonSession.ts`、`platform/background/daemonCadence.ts` |
| T11 | **SQLite 的两个统计读 Worker**（页面与后台任务分开，design D6）：<br>• 只读连接、supervisor、随会话暂停与关闭<br>• 结果缓存<br>• 进度与结果经主线程写入<br>• 入口登记四处：`WORKER_ENTRIES`、编译后路径、源码 URL、`BINARY_ENTRIES` | `modules/run-observability/infrastructure/`、`bootstrap/` |
| T12 | **查询层改写**：<br>• 各接口改从投影取数，删除“取最近 N 个再装配”的路径<br>• 内存引擎保留给单元详情与测试对照<br>• 分组完整返回：环节与原因总在，其它惰性；“只看”的候选查询；维度合计<br>• 运行中调用的实时用量<br>• 变化图的分段表达式（含周一起始）<br>• 提示按（能力、时间段、版本）缓存<br>• 两种对比<br>• 覆盖范围与保留期在所有接口上的判定<br>• 并列次序与名称折叠 | `modules/run-observability/application/process/*` |
| T13 | **统计任务**：<br>• 存储与路由（放在 `observabilityRoutes.ts`）<br>• `share_key`、关注者与取消、按日的落后判定、过期、重启<br>• MCP 面账本与契约注册 | `modules/run-observability` 各层 |
| T14 | **推送**：`/ws/observation` 通道（升级时校验权限）、路径互锁、bootstrap 绑定通知 | `ws/registry.ts`、`packages/shared/src/schemas/ws.ts`、`bootstrap/` |
| T15 | **健康与延迟**：<br>• `/api/health` 的运行观测项：积压、最老待重算、统计失败数<br>• 页面的“统计延迟” | system-operations 的健康组合、run-observability |
| T16 | **前端**：<br>• 新的失效 hook（合并 1 秒、断线时每 30 秒重取）<br>• “实时 · 更新于”与“统计延迟”<br>• 自定义时间段的任务界面<br>• 回填、保留期与上一期的空状态<br>• 分组的惰性维度与“只看”候选（`BreakdownCard`、`ObservationScopeBar`、`StageOverview`、`HintsCard`、`capabilityCardsModel` 等消费方）<br>• 列表改为页码分页<br>• 已归档标记<br>• 删去不成立的文字与键<br>• 公共 `ProgressBar`，包原生 `<progress>`，数据库迁移页改用<br>• 中英文 i18n | `packages/frontend/src/components/observability/`、`components/ProgressBar.tsx`、`hooks/` |
| T17 | **用例**：design §14 第 1～11、13 项，随各任务编写 | `packages/backend/tests/`、`packages/frontend/tests/`、`e2e/` |
| T18 | **守卫更新**：design §14 第 13 项列出的全部守卫 | `packages/backend/tests/architecture/`、`architecture/` |
| T19 | **规模与持续负载**（design §14 第 12 项）：<br>• 夹具：<br>　– 读速：只含投影的满量夹具，PostgreSQL 520 万个单元、SQLite 52 万个，用 SQL 批量生成，每次生成不超过 30 分钟<br>　– 回填与写入：带原始事实的抽样夹具，PostgreSQL 5 万个、SQLite 1 万个，实测后外推<br>• 场景：<br>　– 固定周期打开<br>　– 自定义一整年<br>　– 持续目标负载下提交到页面数据的延迟 p95：按前端同样合并与重取逻辑的客户端<br>　– 一个端到端负载场景<br>　– 积压<br>　– 5 个页面同时实时刷新时的任务写入延迟<br>　– PostgreSQL 的 WAL、死行与自动清理滞后<br>　– SQLite 事件循环最大延迟<br>　– 回填速度<br>　– 投影体量与原始事实之比<br>• 在 `AW_PERF_STRICT=1` 下断言 proposal §6 的预算 | `packages/backend/tests/` |
| T20 | **文档**：<br>• RFC-630 design 注明 §5.9 被本 RFC 取代；RFC-371 v2 记一笔“增量投影由 RFC-633 以新的形式恢复”<br>• 部署说明：每周 10 万个任务需 PostgreSQL；投影体量与备份增长<br>• 新的通用经验写进 `docs/dev-gotchas.md`<br>• 收尾时更新 `design/plan.md` 索引与 `STATE.md` | `design/`、`docs/` |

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

| 验收项 | 对应任务 | 对应用例或验证 |
| --- | --- | --- |
| AC-1 无上限 | T1、T6、T12、T16 | design §14 第 8 项 |
| AC-2 口径一致 | T4、T12 | design §14 第 1 项，两种数据库 |
| AC-3 实时 | T8、T10、T14、T16 | design §14 第 3、11 项；T19 |
| AC-4 速度 | T19 | §2 第 4 步 |
| AC-5 自定义周期 | T13、T16 | design §14 第 7 项 |
| AC-6 可见范围 | T3、T6、T12 | design §14 第 1、7 项 |
| AC-7 回填 | T10 | design §14 第 5 项 |
| AC-8 价格规则不变 | — | design §14 第 9 项 |
| AC-9 保留、删除与归档 | T9、T10 | design §14 第 4、6 项 |
| AC-10 双数据库 | — | 全部用例两种数据库各跑 |
| AC-11 运行指标 | T11 | T19 |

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

**第 3 轮**：（待执行）

### 4.3 实现与验证

（待批准后填写）
