# RFC-675 技术设计：S15 第二批（任务修复）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `88720c75`（与 `61e11ed7`、`f71495a1a` 对这两个文件相同）。

## 0. 本次裁定（按用户 2026-12-04 授权，设计门按模拟定稿，可推翻）

1. **落位**（bounded context：task-execution；RFC-294 design §2「infrastructure 的含义」、§3 常驻规则 10）：
   - `application/taskRepair.ts`：`createTaskRepairOperations`、`TaskRepairDependencies`、`TaskRepairOperations`、`AutomaticTaskRepairOptions`；私有的
     `context` / `repairOptions` / `applyRepair`（工厂内）、`loadAlert` / `loadTask`、`latestCandidate`、`reviewCandidate` / `clarifyCandidate`、`deriveScopeRoot`、
     `taskStatusPreflight`、`preflight`、`setTask`、`applyAction`、`writeAudit`。15 处带码拒绝全部在此（`loadAlert` 的三处与 `loadTask` 的一处由存储返回
     `undefined` 后在用例里抛，次序与文本不变）。
   - `domain/repairOptions.ts`（纯）：`OPTION_DEFINITIONS`（与私有的 `option()`）、`OptionDefinition`、`TERMINAL_NON_DONE` / `TERMINAL_NON_DONE_SET`、
     `NON_TERMINAL_TASKS`、`ACTIVITY_GATED_OPTIONS`（导出后标 `ReadonlySet`）、`RepairAction`、`Preflight`、`available` / `unavailable`、`recordValue`、
     `detailString(s)`、`repairHintNodeRunId`、`parseDefinition`、`isReviewNode` / `isClarifyNode`、`optionForPreflight`，以及从原 `loadAlert` 逐字抽出的
     `parseAlertDetail`。
   - `application/ports/taskRepairStore.ts`：`TaskRepairStore` 与行类型 `RepairAlertRow`、`RepairTask`、`RepairNodeRun`、`RepairNodeRunState`、`RepairAuditRecord`。
   - `infrastructure/taskRepairStore.ts`：`createTaskRepairStore(db)`，九处语句逐字搬迁（见第 2 条）。
   - `application/recovery/autoRepair.ts`：增 `TaskLifecycleAutoRepairBinding` 与 `createTaskLifecycleAutoRepairCommand`（原
     `infrastructure/taskLifecycleAutoRepairCommand.ts` 逐字，文件删除）。理由：用例的 `automaticRepair` 返回这个绑定类型，application 不能取 infrastructure；
     命令工厂本身是被 composition 绑定的用例（常驻规则 10）。`composition/taskLifecycleRepair.ts` 改从 application 转出（`rfc359-w8` 的取用路径不变）。
2. **端口**（九个方法，无事务——HEAD 也没有）：
   - `findAlert(alertId)`、`findTask(taskId)`：返回行或 `undefined`；detail 解析（`parseAlertDetail`）、severity 归一与四处拒绝在用例。
   - `findNodeRun`、`listNodeRuns`、`listNodeRunStates(taskId, ids)`（U1 的内联读，`inArray(nodeRuns.id, [...ids])` 原样）、`latestRunWorkspace(taskId, nodeId)`
     （S1 wrapper 谱系的 `listFields`；`workspaceReads` 的判定留在用例，`rfc193` 的文本锁随之）。
   - `writeAudit(record)`：用例铸 `id`（`dependencies.id?.() ?? ulid()`）与 `appliedAt`（`dependencies.now?.() ?? Date.now()`），存储逐字保留自动 S4 的历史持久化
     格式（`automaticKick` / `staleAutomaticTask` 的快照改写属于持久化格式）。**时钟必须由用例取**：自动修复按调用覆盖 `now`（`applyRepair` 的 `engine`），
     存储在工厂里拿不到它；HEAD 的 `appliedAt` 与 `resolvedAt` 都取这只时钟。
   - `openAlerts(taskId)`、`resolveAlert({ taskId, alertId, resolvedAt })`：update 与 `taskFactsChangedAfterCommit(db, [taskId])` 同在存储、先 update 后信号；
     `input.onResolved` 留在用例、紧随其后（RFC-671 帧次序不变）。
   - 状态写仍经 `TaskExecutionPersistence`，依赖收窄为 `Pick<…, 'runtimeLifecycle' | 'nodeRuns' | 'recoveryAdministration'>`；评审 / 澄清修复端口、评审分派、
     `resumeTaskAs`、`activity`、`workspaceReads`、`appHome`、告警通知原样交入。
3. **装配**：`infrastructure/taskRouteOperations.ts` 改为 `createTaskRepairOperations({ workspaceReads, store: createTaskRepairStore(dependencies.db), persistence, … })`
   ——存储在原 `db` 所在处构造；`composition/providerRuntime.ts` 只改 `AutomaticTaskRepairOptions` 的来源，`taskRoutes.automaticRepair({ resume, notices:
lifecycleAlerts, ... })` 不变（RFC-671 的「provider runtime → automatic repair」锚点不动）。`taskRouteOperations.ts` 本身是 S15 任务路由批次的对象，
   它对 application 的取用早已存在，本批不扩大（见 §3 余项）。
4. **锁与账本**（只换位置、不放宽判据）：
   - `architecture/rfc317-allow-terminal-ledger`：11 处整条改指 `application/taskRepair.ts`（domain 与存储里 0 处）；
   - `architecture/rfc317-transition-table-oracle`：3 条偏离改为 `modules/task-execution/application/taskRepair.ts:{interrupted,awaiting_review,failed}`；
   - `fixtures/rfc395-selection-semantics-ledger.json`：5 处（`#latestCandidate:1/2`、`#preflight:1/2/3`）只改路径，符号与 `source` 文本不变；
   - `architecture/rfc317-registry-reverse-completeness`：`OPTION_DEFINITIONS` 的声明文件改为 domain，消费形态由 `{ via: 'repairOptions' }` 改为 `'direct'`
     （访问器不再与表同文件；不改会同时红「活链」与「过期豁免」两条）；
   - `scripts/ci/rfc359-p0-mutations-core.ts` 的 `sourceFiles`：删两条旧路径，增四个新文件（`autoRepair.ts` 已在列）；没有 P0 变异改这些文件，
     `p0-4-revoked-reconcile` 仍让 `rfc359-w8` 的 S4 自动修复用例按原诊断变红；
   - `architecture/commons-manifest.json` 的 `lifecycle-alert-rules-repair-options-taxonomy` 文件改为 `domain/repairOptions.ts`；
   - RFC-673 普查：本批不新增模块级状态（三个模块级常量随规则原样搬到 domain，未被改写；用例与存储只有工厂）；RFC-653：见 §2。
5. **守卫**：新增 `tests/rfc675-task-repair-use-cases-application-boundary.test.ts`（登记 `architecture/guard-manifest.json`，`corpusScanner: true`、
   `minCorpusFiles: 3000`、`assertsAbsence: true`、`negativeFixture: true`），只扫生产文件（测试若再取旧文件 tsgo 即红）：
   ① 搬迁的 50 个名字在全部生产文件里只在新文件声明一次（同名无关声明逐个钉住：`loadTask` ← `taskRouteOperations.ts`，`unavailable` ←
   `bootstrap/deployment.ts`、`source-control/.../crewstation/taskWorkspace.ts`，`parseDefinition` ← `collaboration/.../taskQuestionDispatch.ts`），两个旧名字无处声明，
   两个旧文件不存在；② 生产文件不从旧位置取任何东西（import / type-only / export-from / 动态 import），搬迁名字的转出只有 composition 垫片一处；
   ③ application 三个文件不取 infrastructure / inbound / composition、drizzle、`@/db/schema`、会话表与发布运行时（正对照：确实取了存储端口、规则、持久化端口、
   协作修复端口、评审分派端口、自动修复绑定与平台错误），`TaskRepairDependencies` 没有 `db`，规则文件纯；④ 次序：`applyRepair` 依次 context → 四道规则拒绝 →
   preflight（不可用即写 stale 审计）→ applyAction（失败写审计）→ 成功审计 → resume → openAlerts → resolveAlert → onResolved → 不变量 → 卡住检测 → openAlerts；
   `review-complete` 先评审事实后节点行，`node-and-task-resume` 先节点行后任务 CAS；存储的 `resolveAlert` 先 update 后事实信号、整个存储无事务；
   ⑤ 存储只引用 `lifecycleAlerts`、`lifecycleRepairAudit`、`nodeRuns`、`tasks`，其余新文件不引用表，探针放进协作表即报跨越。每条带负对照（改文本的反例）。

## 1. 改动（设计门模拟实测，HEAD `88720c75`）

1. **新增**（生产）：`modules/task-execution/application/taskRepair.ts`（1,327 行）、`application/ports/taskRepairStore.ts`（95）、`domain/repairOptions.ts`（317）、
   `infrastructure/taskRepairStore.ts`（168）。
2. **删除**：`modules/task-execution/infrastructure/taskRouteRepairOperations.ts`（1,765 行）、`infrastructure/taskLifecycleAutoRepairCommand.ts`（23 行）。
3. **修改**（生产）：`application/recovery/autoRepair.ts`（增绑定类型与命令工厂）、`composition/taskLifecycleRepair.ts`（转出来源）、
   `composition/providerRuntime.ts`（类型来源）、`infrastructure/taskRouteOperations.ts`（取用与构造）；注释改指：`collaboration/infrastructure/clarifyRepairParticipant.ts:12`、
   `reviewRepairParticipant.ts:23`。
4. **错误码**：15 个构造点只搬家（`repair-preflight-stale` 6、`alert-not-found`、`alert-not-on-task`、`unknown-lifecycle-alert-rule`、`task-not-found`、
   `alert-already-resolved`、`unknown-repair-option`、`repair-option-rule-mismatch`、`repair-option-not-implemented`、`workgroup-repair-unsupported`），
   RFC-662 预言不动。
5. **架构报告**：`--gates` 的 60 份门清单与基线逐字相同；变化只在非门的明细——生产文件 3,632 → 3,634（全仓 4,559 → 4,561）、`moduleSymbolOwners`
   36,091 → 36,096、`mutationEntrypoints` 2,587 条中 5 条改挂新文件（3 → `application/taskRepair.ts`，1 → `infrastructure/taskRepairStore.ts`，
   1 → `application/recovery/autoRepair.ts`）、`crossContextImports` 8,222 条中 10 条改挂、两个 public surface 的消费边 id、`taskRouteOperations.ts` 一条
   authority 记录的行号。`architecture/counts.json` 不动。depcheck 4,957 → 4,959 个模块、0 条违规；`lint:promises` 通过。

## 2. 测试策略

- **新守卫**（§0 第 5 条）：13 例；18 种运行期变异全部变红（见 §5）。
- **随改的用例与锁**（tsgo 报出的）：`helpers/repairEngine.ts`（唯一装配点：`store: createTaskRepairStore(db)`）、`lifecycle-repair-grep-guard`（扫三个新文件、
  `OPTION_DEFINITIONS` 改取 domain）、`rfc108-auto-apply-classifier`、`rfc165-agent-launch`（preflight 的切片改读 application）、
  `rfc359-w8-auto-repair-conformance`、`architecture/rfc317-registry-reverse-completeness`（§0 第 4 条）。
- **只在运行时报出的**：`terminal-status-single-source`（application 与 domain 两个锚点）、`rfc193-wrapper-review`（S1 锚点）、
  `rfc349-task-execution-provider-runtime`（读三个新文件；`createTaskRepairOperations({` 与 `store: createTaskRepairStore(dependencies.db),`）、
  `rfc370-port-artifact-bindings`、`rfc395-a3-site-regressions`（`preflight` 的注入改为 `deps.store` 的三个读）、`rfc527-…-boundary`（路径与接口名）、
  `rfc569-…-boundary`、`rfc633-fact-change-write-sites`（改指存储）、`rfc656-…-boundary`（`lifecycleAlerts` / `lifecycleRepairAudit` 两个关闭键改指存储——其负对照
  要它们在旧 owner 下重开）、`scheduler-audit-s13-…`（`REPAIR_SRC` 读用例与存储）、`rfc359-w14-p0-mutation-verdict`（经 `sourceFiles`）、
  `architecture/rfc317-allow-terminal-ledger`、`architecture/rfc317-transition-table-oracle`、`architecture/rfc395-task-definition-boundary`
  （`ctx.task.workgroupConfig?.launch.mode` 的锚点）、`architecture/rfc395-selection-semantics-ledger`（fixture）、`architecture/rfc317-architecture-ledgers`
  （commons-manifest）；`architecture/guard-manifest.json`（新条目；改到的守卫刷新 `lines`）。
- **不需改**：`architecture/transactionEffects.ts` 与 `rfc629` 的实扫下限（实扫与 HEAD 相同：事务回调 601、入口 162、转交 67、未解析 25、发现 0）；RFC-671 帧 golden；
  RFC-662 预言；`module-singleton-exceptions.json`；`rfc328TaskExecutionLedger.ts:569` 的正则（修复不写任务执行的持久表，旧名字那一支变成死分支，可顺手删）；
  四个 `rfc359-w5-*` 架构用例里提到旧文件的历史注释（无断言）。
- **对拍**：① 经 `helpers/repairEngine.ts` 的每一次 `repairOptions` / `applyRepair`（12 个 `lifecycle-repair-*` 与 `rfc097`、`rfc165`、
  `rfc370-task-workspace-read-queries`，共 216 次调用：112 次修复、104 次取选项）在两个引擎上逐调用记录端口次序、各时刻的审计 / 告警行、通知、结果与调用后的
  行，与 HEAD 相同（唯一差异是 `rfc097` 真调度器里输入节点行出现的时机，HEAD 自身两次运行之间也不同）；② 修复 / 诊断 / 自动修复 / 告警 / 改到的文件相关 64 个
  文件两引擎全过（含 `api-tasks-repair`、`rfc359-w8`、`rfc359-w7-*-repair-conformance`、`rfc671`、`rfc108-auto-repair`、`rfc244`、`rfc662`、`rfc673`）；
  ③ RFC-359 P0 变异（SQLite 半）通过，`p0-4-revoked-reconcile` 仍按原诊断把 S4 自动修复用例变红。

## 3. 偏离与余项

- **偏离**：无。改名（`createTaskRepairOperations` / `TaskRepairDependencies`）与自动修复命令一并迁出是裁定，不是偏离。
- **余项**：
  - `infrastructure/taskRouteOperations.ts` 仍在自己的工厂里构造修复用例与存储（infrastructure → application 的取用在本批之前就有）；S15 任务路由批次把
    `createTaskRouteOperations` 移到 application 时，存储改由 composition 交入（`dependencies.repair` 是现成的载体）。
  - `recoveryAdministration.listOpenLifecycleAlerts` 与 `TaskRepairStore.openAlerts` 都读开着的告警（投影与次序不同），合并不在本批。
  - `rfc328TaskExecutionLedger.ts:569` 的死分支（见 §2）。
- **并行改动**：RFC-674（`7a78ecec5` 已落地）也改了 `architecture/guard-manifest.json` 与 `tests/rfc633-fact-change-write-sites.test.ts`（不同的列表行）。
  设计门把本批补丁套到 `f71495a1a` 上：两个共改文件无冲突、35 个文件干净套用，tsgo 通过，新守卫与 RFC-674 守卫、guard-manifest 的三个消费守卫、各账本与修复抽样
  共 20 个文件 268 例通过，`--gates` 60 份门清单与该基线相同；同名无关声明与 `88720c75` 相同（RFC-674 未引入新的同名声明）。

## 4. RFC-294 演进

- **本步承担**：S15 第二批；task-execution 的 S15 清单只剩 `infrastructure/taskRouteOperations.ts`。

## 5. 设计门记录（2026-12-09）

派生只读 subagent（只审功能）在 `88720c75` 的临时副本里按本设计完整改写（生产 12 个文件：新增 4、删除 2、修改 6；用例与账本 23 个文件，另新增守卫），跑了 tsgo、eslint
`--max-warnings 0`、prettier、depcheck、lint:promises、`architecture:report --gates`（60 份门清单与基线相同）；`tests/architecture/` 150 个文件 1,530 例（4 例跳过，与基线
相同）、修复相关 64 个文件两引擎 832 例、改到的文件相关另 92 个文件两引擎全过；修复引擎 216 次调用的两引擎逐调用对拍与 HEAD 相同；RFC-653 实扫数字不变；RFC-359 P0
变异 SQLite 半通过。结论：通过，应修若干、无阻断（见门报告）。

## 6. 集中验证（2026-12-09）

- 候选 = 设计门的模拟补丁原样套用在 `f71495a1`（RFC-674 之后，无冲突），另刷新 guard-manifest 行数。
- 静态：tsgo 0 错；改动文件 eslint `--max-warnings 0`、prettier 通过；`bun run lint:promises` 通过；`bun run depcheck` 4,963 个模块、0 条违规。
- 后端全量（SQLite，`--isolate`，四块加两个重文件，每块独立 home 与临时目录）：3,332 个用例文件、28,094 例通过、0 失败；真实 home 无残留。
- 双引擎（SQLite + PostgreSQL 17.12，一次性容器，已删）：修复 / 诊断 / 自动修复与改动相关的 32 个双引擎用例文件，511 例通过。

## 7. 实现门（2026-12-09）

派生只读 subagent（只审功能），结论：通过，无功能缺陷、无阻断；应修 2 条（都是新守卫的缺口，低）、小项 1 条，均已处理。

- **应修 1**：“规则纯”只认 `process` / `Bun` / `Date` / `Math` 的属性访问，`new Date().getTime()`、`Date()`、`performance.now()`、`crypto.*`、`globalThis.Date.now()` 都漏
  （时钟归用例，自动修复按次覆盖；规则里读时钟会绕过它）。已改：另认 `new Date` / `Date()` 与 `performance` / `crypto` / `globalThis`，加负对照。
- **应修 2**：“存储不开事务”只数 `.transaction(` 与 `withSerializableTaskExecution`，会话的 `.serializable(` / `.snapshotRead(` 漏（变异：审计插入包进 `serializable`，守卫照样绿）。
  已改：三种事务方法都数，加负对照。
- **小项**：`rfc317-registry-reverse-completeness` 的注释仍把 `OPTION_DEFINITIONS → repairOptions` 当 `{ via }` 形态的现例，已改为“曾有”并注明现为 `'direct'`。
- 其余结论：16 组用例经 `repairEngine` 埋点在两个引擎上的追踪（113 次顶层调用，覆盖 29 个选项里的 27 个）、25 个场景的差分（含全部可达错误码与三种审计格式）、14 条规则 × 8 种任务状态的
  选项列表（230 条）都与 HEAD 相同；按次时钟与依赖时钟的盖章、审计 id 来源与 HEAD 相同；RFC-653 扫描、RFC-546 / RFC-673 与 RFC-359 P0（两个引擎 16 / 16 阶段）全过；
  守卫 25 种变异中 23 种变红（余下即上两条，已补）；四个有实质改动的用例是翻译而非放宽。
