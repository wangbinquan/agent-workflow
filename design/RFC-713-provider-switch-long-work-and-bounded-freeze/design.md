# RFC-713 设计：提供方切换的冻结覆盖应答之后仍写库的工作（第二批：长工作与有界、可观察的冻结）

路径相对 `packages/backend/src`，除非以 `tests/`、`design/` 或 `packages/` 开头。调研于 `4e4d2f026`（只读 subagent；“实测”为其在副本里两个引擎运行或从源码起的真实守护进程，“读码”为读源码）。

## 0. 本次裁定（按用户 2026-12-04 授权）

1. **P1 切换丢写分三批**：RFC-712（Done：工作准入、MCP、webhook、通知、任务执行的排空）；本 RFC（请求发起的长工作，有界、可观察的冻结）；RFC-714（冻结之后：使命驱动与执行终态观察的中止与持久重新唤醒、切换之后的即时回滚——按 RFC-349
   §11.6 / I9 修正回滚时间窗并保留冻结的源会话作待命、SQLite `query_only` 防线）。三批都关闭之前 AC-15 不整体核销（RFC-294 D24）。
2. **准入合同加 `launch`**：`ApplicationWork.launch(kind, work, options)` 同步返回 `{ admitted: false }` 或 `{ admitted: true, settled }`（计数到 `settled` 结算为止）——分离的发起要在请求里就知道是否被拒，好在同一个请求里结算它已提交的预留；
   `run` 保留（基于 `launch`）。`abortOnClose` 的语义写明为“关闭时中止，排空等它结算”。关闭带原因（设计门 S3）：`close(reason)`，`reason` 为 `provider-switch` 或 `daemon-shutdown`——守护进程关机也关这个准入，
   被拒的回答与中止信号都带原因（`applicationWorkAbortCause(signal)`）：intent 在关机时以 `intent-run-daemon-restart` 结算（与 HEAD 的启动恢复同码），延迟续跑在关机时不续，模型运行类的句柄只在提供方切换的停止时中止。
3. **逐项语义**（调研 Q2；无既有能力收缩，见 proposal §4）：
   - **中止并等结算**：intent 轮次（I-4）、澄清追问（I-5）、变更叙述（I-6，补 `abortSignal`）、设计辅助（I-7，被准入中止时动作记 `interrupted` 而不是 `canceled`）、仓库批量导入（I-9，把信号穿进 `resolveCachedRepo`，中止码改为中性的
     `repository-import-interrupted`）、运行时测试的轮次（I-16，提供方切换的暂停不再用自身 30 秒上限截断，并等在途的 reconcile）。
   - **排空**：工作组延迟续跑（I-10：2.5 秒的等待与续跑作一份准入的工作，关闭时截断等待、立即续跑；发起时被拒就跳过这道保险）、运行观察删除 / 归档之后的版本号与标记与 `resolveCachedRepo` 超时竞赛（I-11：准入的分离工作；超时竞赛改为中止并等待）。
   - **挡住**：统计任务停止宽限之后的 `markForProjection`（I-17：停止标志加在途计数，`stop` 等它）。
4. **intent**：每个轮次（`fireTurn` 与 `dispatcher` 的链式派发）以 `abortOnClose` 的 `launch` 进准入；被准入中止的运行以新的错误码 `intent-run-provider-switch` 结算（界面上是可 Retry 的错误）；发起被拒时在同一个请求里以同一个码结算预留；
   链式的工作集变更留在 `queued`（设计门 S1）：后继的激活本身放进准入的工作里（激活把变更 `queued → applied` 并在同一事务里预留后继轮次，放在准入之外则被拒时变更已是 `applied`）；被拒的后继交给在跑的排队续跑句柄，
   句柄每秒重试被推迟的会话直到准入，停止时保留、只在重启时重新列出并去重合并（`resume` 里准入在句柄启动之后才重开、排空失败时只重开准入而不重启句柄，这两条路径都靠它）。自动在目标上重派不做——今天的持久队列只覆盖工作集变更，消息 / 回答 / 迭代 / 重试轮次需要新的持久化。
5. **有界的暂停**：暂停用自己的预算（冻结的剩余期限，下限 10 秒），超时抛可重试的 `database-admission-pause-timeout` 并列出仍在停或在排空的句柄；控制器在暂停之前记下暂停的归属（今天只在暂停成功后记，失败后的恢复因此以
   `operation-conflict` 失败，实测）；恢复在失败记账之后于后台进行，等还没排空的句柄结算（期间准入处于 `recovering`：业务请求 503、新的冻结以可重试的 `database-admission-recovering` 拒绝、`reopenSqlite` 不动作），
   不弃之不顾（弃之会让记忆蒸馏的 `recoverRunning()` 重排一个仍在跑的任务）；排空一直拒绝的句柄记为已结算（设计门 S2：否则每次恢复都在同一个拒绝上失败）；暂停超时与恢复中的拒绝都归入可重试的 `drain-timeout` 类、各有细节码
   （设计门 S4：类别是严格清单里的封闭枚举，加新值会让回滚到的旧版本拒绝清单）；模型运行类的句柄（记忆蒸馏、进程洞察、运行时测试）在提供方切换的停止时
   中止在途的模型运行，排空因此以秒计。
6. **可观察且可回滚版本**：排空或暂停超时的细节（在途的业务请求数、按类的应用工作、仍在停的句柄）随失败存下、设置页显示。迁移清单的失败模式是 `.strict()` 的，旧版本二进制回滚之后会拒绝带新字段的清单，所以细节不进清单本身，
   存成操作目录里清单旁边的 `failure-detail.json`（同目录已有 `rollback-receipt.json` 等，存储的 `list` / `read` 只开 `manifest.json`，旧版本不读它；设计门核对 v0.20.1 以来域模式与文件存储未变）；读模型只在失败的时间与细节码
   都对上时并入。恢复中重试被拒（`database-admission-recovering`）时继续显示先前那份暂停超时的细节，说明恢复还在等哪个句柄（设计门 S6）。
7. **落位**：每个模块的组合以必填依赖收到应用的 `ApplicationWork`（`composeDaemonApplication` 造的那一个）；不加模块状态；冻结、暂停预算、失败细节归 system-operations 与 bootstrap 的控制器 / 会话。

## 1. 盘点（调研 Q1，读码除注明外）

- **I-4 intent 轮次**：`intentSessionRoutes.ts:202, 334, 368, 402, 439, 572, 575, 631, 693, 736` 的 `void fireTurn`（`:145-162`），`dispatcher.ts:191`（工作集后继）、`:207`（图修复）、`:252`（排队续跑）的 `void dispatchIntentTurn`；
  写轮次、草稿、会话、工作集激活与后继预留、观察调用；默认 600 秒（`turnEngine.ts:842`），两个 FIFO 运行槽（`:113`，等槽不可中止，`:478`）；按会话的控制器（`:101-131`），中止的运行以 `error/intent-run-aborted` 结算（`:562-570`）；
  候选库的 `maintenance-boot-snapshot` 把复制过去的在途轮次记成 `intent-run-daemon-restart`（`application/maintenanceCommands.ts:52-66`）。实测：冻结 0～1 毫秒完成、之后 5 条写（两个引擎）；原型以 `abortOnClose` 运行后关闭时 1～11 毫秒结算、之后 0 写。
- **I-5 澄清追问**：`clarifyFollowup.ts:233-270`；按请求的控制器（`:225`）传给生成（`:153`，最长 600 秒）；中止时 `clarify-followup-canceled`、不追加问题；状态在应用内存里（RFC-697）。
- **I-6 变更叙述**：`workspace-insight/application/changeNarrative.ts:398-426` 不传中止信号（要补）；写观察调用与叙述文件；默认 600 秒。
- **I-7 设计辅助**：`viewPlanning.ts:126-217`，遵守信号（`designAssistGeneration.ts:56-57`）；中止时动作记 `canceled`（`:204`）；候选库的 `employee-authoring-ready` 把复制过去的在跑动作记 `interrupted`（`designStore.ts:226-240`）。
- **I-9 仓库批量导入**：`repositoryBatchImport.ts:258-262`（重试 `:345-351`），`runRow` 不传信号（`:515-523`）；`resolveCachedRepo` 已支持 `deps.signal`（`repositoryMirrorCache.ts:565-571` 等），中止码是 webhook 专用的（`:569-571`）；
  被中止的冷克隆删临时目录、不写行（`:820-935`）；批次状态在应用内存里。
- **I-10 工作组延迟续跑**：`taskRoomCommands.ts:818-834`（体 `:77-92`）。
- **I-11 零散分离写**：删除任务后 `void store.mark` / `void store.bumpVersions`（`run-observability/application/projection/projection.ts:251-277`）、归档后 `queueAfterCommit` 的版本号事务（`infrastructure/projection/projectionStore.ts:1212-1222`）；
  `resolveCachedRepo` 的 `withTimeout` 竞赛丢下仍在跑的工作（`repositoryMirrorCache.ts:111-131`、`:1015`）。
- **I-16 运行时测试**：`pause(budgetMs = 30_000)` 拿轮次与预算竞赛（`resource-catalog/application/mcps/runtimeDiagnostics.ts:181-189`、`:224-252`）；空闲与周期的 `reconcile()` 定时器是分离的（`:200-211`、`:1163-1190`），暂停不等它们。
- **I-17 统计**：`stop()` 宽限 2 秒（`run-observability/application/statistics/statisticJobs.ts:661-684`）；`markForProjection` 只在 `backfilling` 时直接写（`application/projection/marks.ts:99-115`）。
- **暂停**（实测）：句柄排空抛错 → 掩成 `daemon-provider-session-operation-conflict`（`internal`、不可重试），准入 `open` 而会话冻着、HTTP 闸关着，业务一律 503 直到重启；排空挂起 → 冻结停在 `draining` 无限期。
  控制器只在暂停成功后记归属（`bootstrap/daemonProviderSession.ts:220-229`）；`resume` 会再等未排空的句柄（`bootstrap/daemonProviderRuntimeSession.ts:484-490`）；提供方切换的停止没有上限（`:294-331`，只 `daemon-shutdown` 有）；
  记忆蒸馏一轮的模型运行默认最长 1 小时（`modules/memory/application/distill/memoryDistiller.ts:124`），暂停要等它。
- **失败细节**：在途的类只在 `DatabaseMigrationDaemonAdmissionError` 的 `details` 里（`databaseMigrationDaemonAdmission.ts`）；运行器只存类别、细节码与可重试（`databaseMigrationRunner.ts:683-693`）；失败模式 `.strict()`
  （`modules/system-operations/domain/databaseMigration.ts:91-118`、`packages/shared/src/schemas/databaseMigration.ts:282-293`）；设置页显示原始的类别与细节码（`packages/frontend/src/components/settings/DatabaseMigrationSection.tsx:568-571`）。

**归 RFC-714**：I-8 使命驱动、I-12 执行终态观察与使命的持久重新唤醒；切换之后的即时回滚（候选库启动时 `transport-projections` 的无条件 `DELETE` 已置 `first_live_write_at`，回滚因此总不合格，与 RFC-349 §11.6 / I9 不符；不合格时答 500；
进程内重建以 `provider-session-source-retired` 失败）；SQLite `query_only` 防线（`BEGIN IMMEDIATE` 在 `query_only` 下被拒，读事务也要改成延迟开始；关闭参与方里有写）。

## 2. 设计

- **准入**（platform）：`launch` 如 §0 第 2 条；`run` 改为基于它；单元用例覆盖同步回答、关闭时中止并等结算、按类计数与排空。
- **各项**按 §0 第 3、4 条：每个模块经组合收到 `work`（必填）；intent 的十处发起与三处链式派发改走 `launch`；变更叙述补 `abortSignal`；设计辅助按中止原因记 `interrupted`；批量导入把信号穿到每个 `git` 子进程；延迟续跑作一份准入的工作；
  版本号与标记作准入的分离工作；运行时测试的暂停在提供方切换时不设自身上限并等 reconcile；统计任务的标记有停止标志与在途计数。
- **冻结**（system-operations、bootstrap）：暂停预算与超时错误、暂停归属先记、恢复等未排空的句柄、模型运行类句柄的中止，如 §0 第 5 条；准入的状态在暂停失败后如实（不再“准入 `open`、会话冻着”）。
- **失败细节**：错误的 `details`（业务请求数、按类的应用工作、仍在停的句柄）由运行器分类时按结构拷出，存成操作旁边的一份记录；读模型合并它、共享视图加可选字段、设置页本地化显示各类；旧版本二进制不读这份记录。

## 3. 测试策略

- **单元**：`launch`（同步回答、关闭原因）；暂停超时（句柄挂起 → 可重试失败、列出句柄、源重开）与暂停失败（句柄抛错 → 记账、恢复、业务不再 503；排空一直拒绝的句柄只结算一次）；暂停归属先记；恢复中的拒绝；失败细节的存取、恢复中仍显示先前的细节
  与设置页显示；旧版本读清单（兼容用例：旧的键集与严格校验）；`resolveCachedRepo` 排在同一 URL 锁后面时遵守信号（设计门 S5）；排空失败只重开准入时被推迟的后继仍会运行（设计门 S1）。
- **两个引擎的行为用例**（模板 `tests/rfc712-provider-switch-after-reply-work.test.ts`，语句记录器断言 `frozen` 之后 0 写）：intent（在跑的被中止并以新码结算、重开后 Retry；发起被拒在请求里结算；排队的工作集变更在重开与另一个应用上恢复；图修复的预留被拒并结算）；
  澄清追问、变更叙述、设计辅助（被准入中止记 `interrupted`）；批量导入（遵守信号的解析器，冻结之后不写 `cached_repos`）；延迟续跑在 `frozen` 之前落地；删除之后的观察版本号；运行时测试的轮次超过旧的 30 秒；统计任务停止之后的标记。
- **守卫**（扩 `tests/rfc712-application-work-guard.test.ts`）：每个模块的依赖里 `work` 必填；不再有 `void fireTurn(` / `void dispatchIntentTurn(`；变更叙述传 `abortSignal`；本批各分离写只经准入。
- **夹具与账本**（设计门 N1）：`work` 必填让约 45 个测试与夹具随改；架构账本随改——RFC-359 W5 的假 PostgreSQL 运行时账本与适配器配对覆盖账本、RFC-371 v2 观察边界的允许清单、RFC-395 夹具写账本、RFC-629 未看管的 `void` 账本（派发 −3、路由 −10）、
  RFC-631 的后端前端契约测试清单，rfc164 / rfc678 / rfc679 / rfc699 与 memory-distill-timeout-wiring 的源码锚点；guard-manifest 与共享池。

## 4. RFC-294 演进

- 原语仍在 platform（`launch` 补进合同与机制）；各模块在 application / inbound / infrastructure 里按 §0 收到准入，经组合交入，没有模块状态；冻结与失败细节归 system-operations（准入基础设施、运行器应用层、领域）与 bootstrap 的控制器 / 会话。
- 不新增跨 context 内部 import、不新增 facade；没有需要呈用户确认的偏离。

## 5. 偏离与余项

- 余项见 §1“归 RFC-714”。
- 被中止的 intent 轮次要用户 Retry（不自动重派）；工作组延迟续跑在发起时被拒就不再有这道保险（任务留在停驻，直到有人动它）。
- 句柄永不结算时，源停在 `recovering`（业务 503）直到它结算或重启——今天的结局加上一条记下的失败与设置页上的待等句柄（设计门 S6）；恢复里自己的 `resume` 抛错时，准入报告 `open` 而会话仍冻着，与 HEAD 的 `restoreOpenAfterFailedFreeze` 相同（N7）。
- 暂停的下限 10 秒与代理的 TERM → KILL 升级（`taskAgentRun.ts:127`）一样长：排空已用掉大半期限、又有代理不理 SIGTERM 时，暂停可能超时——源恢复、重试会成功（实现门 N-5）。
- 切换中断的澄清追问显示“追问已取消”（请求 id 仍可用，N2）；切换中断的进程洞察分析由下次启动的 `repairInterrupted()` 记成 `daemon-restarted`、要用户重跑（N3）；恰好在中止前完成克隆的批量行仍报 `repository-import-interrupted`，重导是缓存命中（N4）；
  准入关闭时被拒的删除后版本号跳过（下一次改动追平），被推迟的标记会丢（只 PostgreSQL 的 READ COMMITTED，N5）；新的行为用例在推送 CI 上只跑 SQLite 半边、PostgreSQL 半边在夜间（N8，同 RFC-710 / 711 的先例）；设置页按句柄的原始 id 列出后台写者（N9）。

## 6. 设计门（2026-12-16；派生只读 subagent，只审功能；在 `dc58c1bfd` 上整批模拟）

- **结论**：通过，6 条应改、9 条细项；模拟（119 个文件 +6,401 / −281，`rfc713-gate-sim.patch`，在 `dc58c1bfd` 上干净施加）让设计里的每一类工作在两个引擎上都不再于 `frozen` 之后写源库，各门停在 HEAD 的值；64 个变异全被抓（其中两条补了用例）。
- **应改**（已并入 §0、§3、§5）：S1 排队的工作集变更——激活放进准入的工作、被拒的后继交给在跑的排队续跑句柄（只在句柄启动时重新列出漏掉两条路径：排空失败只重开准入、`resume` 里准入在句柄启动之后才重开；变异 M38 在补用例之前存活）；
  S2 排空一直拒绝的句柄要记为已结算，否则恢复永远在同一个拒绝上失败（变异 M25 复现“准入 `open`、会话 `frozen`”）；S3 准入的关闭要带原因，守护进程关机也关这个准入（否则重启时 intent 显示“数据库切换中断”、延迟续跑在关机时续跑）；
  S4 暂停超时归入可重试的 `drain-timeout`（类别是严格清单里的封闭枚举）；S5 `resolveCachedRepo` 排在同一 URL 锁后面时不看信号（探针：被中止的解析 1,785 毫秒才回答、之后照样跑），否则切换期间每次重试都以 `drain-timeout {repository-import: 1}` 失败；
  S6 永不结算的句柄让源一直 `recovering` 而无处可见、恢复中重试被拒还盖掉先前的细节——§5 写明结局，恢复中被拒时继续显示先前的细节。
- **细项**：N1 测试与账本的波及面（§3）；N2～N7、N9 记入 §5；N8（新行为用例的 PostgreSQL 半边只在夜间）按 RFC-710 / 711 的先例记入 §5。
- **落位与门**（模拟实测）：tsgo（后端、前端、共享）、ESLint 118 个文件、prettier、`lint:promises`、depcheck（5,128 个模块）都过；`architecture-report --gates` 与 HEAD 一致（value-SCC 0、跨 context 内部配对 0、直接效应文件 0）；
  池（只读 829、内存 410、应用 1,446、纯单元 639）；guard-manifest 498 → 499（`rfc713` 守卫），各行与 `wc -l` 相符；`tests/architecture` 156 个文件 1,635 / 0；RFC-627 分层与 `test-suite-policy` 通过；前端 7 个文件 52 / 0。
- **行为**（两个引擎，语句记录器）：在跑的 intent 轮次在 `frozen` 之前以 `intent-run-provider-switch` 结算（SQLite 1 毫秒、PostgreSQL 10 毫秒），之后 0 写，重开后 Retry 61～136 毫秒得 `changeset`；排队的变更留 `queued`、0 写，重开后 1.02～1.07 秒恢复、
  另一个应用上恰好一次；澄清追问、变更叙述、设计辅助（`interrupted`）、批量导入、延迟续跑、删除后的版本号、解析超时、运行时测试、统计标记都在 `frozen` 之前收场、之后 0 写；暂停挂起 → 下限之后可重试的 `pause-timeout` 点名句柄、`recovering` 直到句柄结算、
  然后 `open` 并服务；暂停失败 → 真实错误记账、会话 `running`；在途的蒸馏立即排空、下次启动回 `pending`。切换之外两个引擎的既有套件全过，预期的差异：关机时长工作被中止（同 HEAD 启动恢复的码）、解析超时等被中止的任务结算。
- **测试**：SQLite 509 个文件 4,970 / 0；PostgreSQL 两块 293 个文件 5,063 / 0；RFC-713 新测试与 RFC-712 守卫两个引擎 124 / 0；真实的两库切换 2 / 0；前端 52 / 0。
- **模拟相对设计的偏离**（采纳）：S1～S5 如上，恢复在后台进行、`recovering` 拒绝新冻结、`reopenSqlite` 不动作；暂停超时只点名正在等的那一步（句柄逐个停）；不带原因的停止也中止模型运行，只有 `daemon-shutdown` 让它们跑完；统计的围栏是组合造的对象、
  作为必填的 `marks` 依赖交入；另立 `tests/rfc713-application-work-guard.test.ts`；行为用例按模块的夹具分文件。未做：N8、N9。

## 7. 集中验证（2026-12-16；按 RFC-294 plan §0 第 7 条在共享 main 的工作树上，不建临时副本）

- **实施**：设计门的整批补丁（119 个文件）落在共享工作树上（`70ab3e831` 之上，与其他会话的在制改动不相交）；补设计门 S6（恢复中重试被拒时读模型继续显示先前那份暂停超时的细节，`failureInFlightOf`；用例一条）。
- **静态**：tsgo（后端、共享、前端）、改动的 TS 文件 ESLint `--max-warnings 0`、prettier、`lint:promises`、depcheck（5,129 个模块 0 违例）、池同步、guard-manifest 499 行与 `wc -l` 相符；前端相关 22 个文件 212 / 0（设置页迁移区、
  intent 失败诊断、全部 i18n 键用例）；共享包 215 个文件 2,455 / 0。
- **后端全量**（SQLite，`--isolate --randomize`，三块加两个内存重的架构文件，清单取自文件系统）：3,379 个文件 29,250 过 / 144 跳 / **5 败**（4 个用例加 1 个负对照），都是本 RFC 的缺陷（设计门只跑了相关文件）：
  ① `rfc181` 锁定延迟续跑的定时器 `unref`——新的等待没有 `unref`（与 HEAD 不同：不 `unref` 的计时器会把不关准入就退出的进程多留至多 2.5 秒）→ 补 `unref`，锁改为认准入的工作与 `timer.unref?.()`（CI 推翻了这一处：RFC-254 禁止给解决 promise 的定时器 `unref`，`52a9fb4c` 去掉，见 §9）；
  ② RFC-662 AC-3 的错误码普查（按码、按状态、按处数冻结）：`resolveCachedRepo` 的信号与超时修复多了三处同码同状态的构造（`repo-cache-locked` 504：1 → 2；`webhook-mr-launch-terminal` 409：8 → 10）→ 按惯例更新预言的处数，状态不变；
  ③ RFC-575 锁定迁过去的 `domainErrors.ts` 的导出名不变——门加的 `databaseMaintenanceError` 移进自己的文件 `platform/errors/databaseMaintenance.ts`（同 RFC-662 另立文件的先例），RFC-662 AC-1 对 `platform/errors` 的文件数 3 → 4 随改；
  ④ RFC-287 锁定 warm 复用路径把调用方的信号传进子模块同步——现在经合成的 `workSignal`（调用方信号加超时中止）→ 锁改为认 `workSignal`，并锁住它由 `deps.signal` 合成。修复后复跑这些文件与 `tests/architecture/`、RFC-712 / 713、
  澄清 / 叙述 / 工作组 / 镜像缓存的套件共 254 个文件，其间暴露 ③ 的文件数一处，随即修好、四个锁文件复跑 97 / 0；真实 home 无残留。没有用重跑掩盖失败。
- **PostgreSQL**（两个引擎）：220 个文件 3,472 / 0（其中 PostgreSQL 用例 1,484 个，0 跳过）：改动的测试里带提供方矩阵的、全部 RFC-712 / 713 测试（含真实的两库切换）、改过的助手的提供方矩阵使用方、intent / 澄清 / 叙述 / 设计辅助 / 批量导入 / 工作组 / 观察 / 运行时测试 / 蒸馏 / 洞察 / rfc349 的提供方矩阵套件、RFC-685～694 的黄金与 RFC-697～711 的两个应用的测试。

## 8. 实现门（2026-12-16；派生只读 subagent，只审功能；按路径审冻结的候选补丁，基线为 `70ab3e831`）

- **结论**：通过，2 条应改（一条功能、一条测试缺口）与 6 条细项；主树与冻结的候选补丁逐字相同。
  - **S-1 被暂停中止的蒸馏批次在 `frozen` 之后被改写进冻结的源库**：提供方切换的停止让蒸馏的 tick 中止并把批次留在 `running`（设计门时说下次启动收拾），而会话既有的关闭参与方 `memory-distill-recover-running`
    （`bootstrap/daemonSession.ts:838-843`）在每次会话关闭时执行 `recoverRunning()`——成功切换后控制器以 `provider-switch` 关闭退役的源、或切换冻结期间守护进程关机，都会在冻结（或退役）的源库里改写 1 行
    （两个引擎、两种关闭原因实测：冻结时 `running`、关闭时恢复 1 行、之后 `pending`）。HEAD 上暂停等运行完成（`done`），同一条语句不命中任何行，所以这是新的。不丢数据（候选库自己启动时会恢复），但违反 proposal §2 / AC-2 与
    design §6，也让保留的源与冻结快照不同（RFC-714 的回滚在乎这一点）。**修补**：tick 的停止分支在排空之内先把被停的批次放回 `pending`（`await options.store.recoverRunning()`）；蒸馏用例随改，加会话级回归用例（暂停后以两种原因关闭：恢复 0 行、行不变）。
  - **S-2 没有测试锁住会话关闭把原因交给工作准入**：变异 MP2（`closeAdmissions(reason)` → `closeAdmissions()`）通过全部 RFC-712 / 713 与 rfc349 的会话、关机套件——它让守护进程关机以 `provider-switch` 关闭准入，
    在跑的 intent 轮次记成 `intent-run-provider-switch`、延迟续跑在关机时续跑（违反 AC-3 / 设计门 S3）；既有的 intent 关机用例直接关准入、不经会话。**修补**：`rfc713-bounded-pause` 加会话级用例，核对它在 MP2 上失败。
  - **细项**：N-1 S6 的读模型规则对任何更早的记录都显示——暂停以拒绝失败时不记录、但也会短暂恢复，其间被拒的重试会显示更早的一份排空超时记录 → 只显示暂停超时的记录（加用例）；N-2 图修复的发起被拒时没把排在它后面的变更交给续跑句柄
    （后继的路径交了）→ 在被拒分支里交（加断言）；N-3 i18n 键 `settings.database.failureInFlight.title` 两种语言都没用上 → 删去；N-4 启动时句柄启动期间交给续跑的变更约 1 秒后才续（proposal §5 补记）；N-5 暂停下限与代理的 TERM → KILL 一样长（§5 补记）；
    N-6 读细节记录时核对操作 id 的分支没有测试（变异 MF4 存活）→ 加用例、核对能抓 MF4。
- **行为**：切换之外与 HEAD 一致（预期的差异与 N-4 之外）：用户取消仍记 `canceled`（设计辅助）与 `intent-run-aborted`（intent），解析超时中止任务并等它，关机的码同 HEAD 的启动恢复。切换中（两个引擎、语句记录器）：design §1 的每一项都在
  `frozen` 之后 0 写（S-1 之外）；被拒的发起在请求里结算；排队的变更经排空失败（不重启句柄）与接管都恰好一次；暂停挂起 → 可重试的超时点名句柄、`recovering`、然后服务；排空一直拒绝的句柄结算一次；蒸馏与洞察被中止；关机与切换分得开；
  经真实运行器、准入与协调器的端到端探针核对恢复中被拒的重试仍显示暂停超时的细节。
- **旧版本二进制**：候选在真实的排空超时、暂停超时与恢复中被拒的重试之后写下的操作，v0.20.1 的源码（`git show v0.20.1`：模式、存储、控制面、协调器、严格的共享视图）都读得了——严格解析与 `verifyDatabaseMigrationManifest` 通过，
  list / read / get / `coordinator.list` 正常、没有 `inFlight` 字段，v0.20.1 的续跑在未动的 `failure-detail.json` 旁写清单；33 / 33 项核对通过。
- **落位与门**：无模块级可变状态；`work` 处处必填；冻结、暂停预算、归属与恢复同 §0 第 5 条；前端复用 `NoticeBanner` 与既有的 `.database-migration-facts`，两种语言都有键（一处未用，N-3）。`architecture-report --gates` 与 `70ab3e831` 相同；
  depcheck 5,129 个模块 0 违例；池同步；guard-manifest 499 行与 `wc -l` 相符；tsgo、ESLint、prettier、`lint:promises` 都过；`tests/architecture` 148 个文件 1,518 / 0，内存重的两个 36 / 0。
- **变异**：75 个（主 66、换写法 9），72 个被抓、3 个存活（MI2 近等价；MP2、MF4 由补丁的用例抓到）；抓到的套件都在推送 CI 上（SQLite 核心分片或前端测试）。
- **确定性**：RFC-713 的 7 个文件在负载下（3 个并发的两个引擎运行加 5 个占满 CPU 的进程）重复 3 轮 1,062 / 0；排空 0～36 毫秒、重试结算 58～159 毫秒、排队变更重开后 1.0～1.12 秒恢复。
- **修补与复验**（本会话，共享 main）：施加实现门的补丁（S-1、S-2、N-1、N-2、N-3、N-6；11 个文件）；N-4、N-5 记入 proposal §5 与 design §5。按 RFC-294 plan §0 第 7 条复跑 `tests/architecture/` 全部、扫测试树的守卫、RFC-712 / 713 的全部测试、intent、蒸馏与 rfc349 的会话 / 迁移套件、集中验证时失败过的四个锁文件，共 300 个文件（SQLite，`--isolate --randomize`）3,087 过 / 7 跳 / 0 败，真实 home 无残留；PostgreSQL（两个引擎）62 个文件 958 / 0（其中 PostgreSQL 用例 399 个，0 跳过）；前端 22 个文件 212 / 0；tsgo（后端、前端）、ESLint、prettier、`lint:promises` 都过，guard-manifest 行数相符。

## 9. CI 与 AC-15 的证据（2026-12-16）

- **CI**：exact SHA `6a8901e2` 的主 CI run 49926195087（完整档）第 1 次尝试**红**——24 个作业通过、3 个按档跳过、4 个失败：
  ① 后端分片 3/4 的 `rfc254-no-unref-deadline-guard`（“no src file pairs setTimeout(...resolve...) with .unref”）——**本 RFC 的缺陷**：集中验证 ① 为 rfc181 的锁给工作组延迟续跑的等待补了 `unref`，而 RFC-254 禁止给解决 promise 的定时器 `unref`；
  修复之后的复跑（集中验证与门后）只取了相关文件，没带上这个扫全部源码的守卫。`52a9fb4c` 去掉 `unref`（注释引 RFC-254），rfc181 的锁改为只认准入的工作（`WORKGROUP_LATE_KICK_WORK_KIND` 与 `{ abortOnClose: true }`），并复跑 guard-manifest 列出的全部 458 个守卫文件。
  ② 静态检查的依赖审计门报 vite 6.4.4 的新公告 GHSA-p4f5-76q4-ffq7——与本提交无关；按用户选择升级，`b69c73c8` 单独提交 vite 6.4.6。③ 后端分片 2/4 的 runner 收到关机信号（exit 143，开跑 3 分 24 秒），见下。④ 汇总作业 `CI required` 随之红。
  `52a9fb4c` 的 run 49928990056（完整档）：26 个作业通过、3 个按档跳过——后端四分片（含 RFC-254 的守卫）、迁移、真实 PostgreSQL、前端与 e2e 全过，只有静态检查（同一公告）与汇总作业红。`b69c73c8` 的 run 49933792571（完整档）：26 个通过、3 个跳过，
  静态检查转绿；后端分片 2/4 又收到 runner 关机信号（开跑 2 分 40 秒），汇总作业随之红。同 SHA `6a8901e2` 的 windows-platform、git-protocols-e2e、visual-regression-nightly 与 maintenance-soak-nightly 通过。未重跑、不以重跑转绿为据。
- **分片 2/4 的两次 runner 关机不归本 RFC**：该分片有两个 90 个文件的共享单元（架构 / 边界的语料守卫，`isHighMemoryExecutionUnit` 判为内存重），开跑即并发、各跑 147～247 秒；两次关机都落在它们都还在跑的窗口里（先完成的只有普通共享单元，峰值 ≤ 1.4 GB）。
  这两个单元的文件清单在 `4e4d2f02` 与 `b69c73c8` 上逐个相同（180 个），本 RFC 只给这一分片加了一个普通隔离单元里的文件（`rfc713-migration-failure-detail`）；峰值也不比之前高——CI 上 `4e4d2f02` 的 run 49864298926 为 8,564 / 7,257 MB、`dc58c1bf` 的 run 49876083186 为
  7,111 / 7,222 MB、`52a9fb4c` 的 run 49928990056 为 7,238 / 5,793 MB；本机按 CI 的分法单跑这两个单元（同一种子，本 RFC 前后交替各 3 次）：第一个 8,863～8,988 MB 对 8,838～8,944 MB，第二个两棵树都在约 7.1 GB 与 10.6～11.5 GB 两档之间跳（之后 7,169 / 7,143 / 11,406，之前 10,593 / 10,561 / 11,481）。两次失败与此前两个通过的 run 用同一 runner 映像（ubuntu-26.04 20261129.15.1；`52a9fb4c` 那次通过的分片在更新的 20261214.36.1 上）。两个之和贴着 16 GB runner 的容量（RFC-700 的并发上限 2 按每个约 5.3 GiB 定，`scripts/ci/run-backend-shard.ts:606-612`），
  属 RFC-294 review R31 的调度性红格，owner 由用户指定，已在 `docs/audit-backlog.md` 另立一条。本机为此跑该分片时（种子 62892）`rfc363-task-preparation-admission` 的一条 SQLite 用例挂满 60 秒——是 backlog 里早于本 RFC 的同文件偶发挂起，
  同一单元（4 个文件、同一种子）在本 RFC 前后两棵树上负载下各 6 次全过，已补记该条。
- **后继证据**（不是实现提交的 CI，按 CLAUDE.md 标明）：记账提交 `5c24d585`（代码与 `b69c73c8` 逐字相同，只改 6 个文档）的主 CI run 49942185566 分到完整档，第 1 次尝试 28 个作业通过、3 个按档跳过、全绿——后端四分片、迁移八分片、真实 PostgreSQL 全过；分片 2/4 落在与两次关机相同的旧映像（20261129.15.1）上，两个语料单元的峰值 7,144 / 7,261 MB。
- **AC-15**（RFC-294 plan §7.1）：
  - 交接与停止（本批）：请求发起的长工作——intent 轮次（十处发起与链式后继）、澄清追问、变更叙述、设计辅助、仓库批量导入、运行时测试的轮次——冻结时中止并在 `frozen` 之前结算，工作组延迟续跑、观察的版本号与标记被排空，统计标记被挡住，
    之后源库 0 写（两个引擎，语句记录器：`rfc713-provider-switch-intent`、`rfc713-provider-switch-request-work`、`rfc713-provider-switch-detached-work`）；发起被拒在请求里结算；暂停有界——挂起以可重试的 `drain-timeout` 类失败点名句柄，`recovering` 直到它结算
    （`rfc713-bounded-pause`，含会话级的关闭原因）；排空与暂停超时的细节存在清单旁、设置页显示（`rfc713-migration-failure-detail`、前端 `rfc713-provider-switch-failures`），v0.20.1 照读（§8）。
  - 切库后失败：不在本批——RFC-714（切换之后的即时回滚：修回滚时间窗、保留待命的源会话）。
  - **缺口**：使命驱动与执行终态观察的中止与持久重新唤醒（I-8、I-12）、切换之后的即时回滚、SQLite `query_only` 防线——RFC-714；本批的行为用例在推送 CI 上只跑 SQLite 半边，PostgreSQL 半边在夜间（§5 N8）。在它们关闭之前 AC-15 不整体核销（RFC-294 D24）。
