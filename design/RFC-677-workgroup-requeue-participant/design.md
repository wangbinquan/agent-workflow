# RFC-677 技术设计：S17 第 12 批之一（F：工作组重排队）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `dfcc4d73`。

## 0. 本次裁定（按用户 2026-12-04 授权；设计门按模拟定稿）

1. **参与者**：工厂 `createWorkgroupAssignmentRequeueParticipantInTx(tx)` 放在 task-execution 的 `infrastructure/humanGateTaskParticipants.ts`（collaboration 人工门在
   task-execution 一侧的事务内参与者都在这里；它是反问这一人工门被撤销时 task-execution 侧的动作），**闭包持有调用方的 `tx`、不写模块级登记表**：
   - 接口 `WorkgroupAssignmentRequeueParticipantInTx` 声明在 task-execution `public/participants.ts`，带私有品牌（`declare const …Brand: unique symbol`）与唯一方法
     `requeueAwaitingHuman(input): Promise<readonly string[]>`（返回被改的指派 id，语句 `RETURNING` 的顺序）；请求类型 `WorkgroupAssignmentRequeueRequest`
     `{ taskId, assignmentIds: readonly string[], to: WorkgroupAssignmentStatus, clearAssignee: boolean, updatedAt: number }` 与同族请求一起放
     `application/ports/humanGateTaskParticipants.ts`，由 `public/participants.ts` 以类型转出。不放 `public/commands.ts`（房间参与者 `WorkgroupTaskRoomTaskParticipantInTx`
     在那里，但那里的 `…InTx` 不是能力 owner，工厂会被预检的能力判据记成 “factory is outside capability owner” 与 “casts/rewraps … outside owner factory” 两条新债）。
   - 方法体逐字持有 `collaborationWorkgroupClarify.ts:173-188` 的 UPDATE，只把输入换名：`status: input.to`、`...(input.clearAssignee ? { assigneeMemberId: null } : {})`、
     `updatedAt: input.updatedAt`、`inArray(workgroupAssignments.id, [...input.assignmentIds])`（请求是只读数组，drizzle 要可变数组；两个引擎上发出的 SQL 文本与绑定值
     逐字相同，见 §2）。模式判定、`to` 的取值与 `canRequeueAssignment` 留在 collaboration，task-execution 不从模式推导“清领取人”。
   - **形状由两道既有门共同决定**：预检的能力判据（`rfc294-architecture-preflight` 的 `capabilityForgeViolations`）要求 `public/participants` 里带品牌的 `…InTx` 的唯一
     工厂函数体有 `Object.freeze`、所在文件有 `new WeakMap|WeakSet`；RFC-673 普查（`rfc546` 与账本逐项相等，`MAX_EXCEPTIONS = 203` 已到上限）把写模块级 WeakMap 的
     导出工厂记为 `exported-state-mutator`。设计门实测：同文件照同族写法 `transactions.set(participant, tx)` → rfc546 红（多一条 `exported-state-mutator`，且超上限）；
     新文件 + 闭包 → 预检红（`no private runtime registry`）；新文件 + 自带 WeakMap → rfc546 红（多 `exported-state-mutator` 与 `module-instance` 两条）；接口放
     `public/commands` → 预检红（两条新债）。只有“同文件 + 闭包”两道门都不变，也不往任何清单加条目。
2. **接线**：task-execution `composition.ts` 在既有 `humanGateTaskParticipants` 转出块里加这个名字（public 的五个入口都不导出它）；collaboration 的
   `TaskExecutionParticipantBindings` 加成员 `createWorkgroupAssignmentRequeueParticipantInTx: (tx: PersistenceTx) => WorkgroupAssignmentRequeueParticipantInTx`（只以类型
   取 `public/participants`，collaboration → task-execution 是既有 offered 边，不新增 import 边）；`bootstrap/crossContextClosure.ts` 的
   `composeTaskExecutionParticipantBindings` 以简写交入（守护进程的 `daemonSession.ts`、`daemonHttpComposition.ts` 与维护 worker 都经这个函数，不另改；漏交时 tsgo 报
   4 处 TS2741：`crossContextClosure.ts:65`、`daemonHttpComposition.ts:306` / `:392`、`daemonModules/taskExecution.ts:255`）；用例辅助
   `tests/helpers/taskExecutionParticipantBindings.ts` 同样交入；手写整套绑定的
   `tests/rfc359-w55-clarify-execution-context.test.ts` 补一个 `unusedParticipant` 成员（不补 tsgo 报 TS2741）。
3. **调用与顺序**：collaboration 在原事务回调里、原位置调用
   `taskExecutionParticipants.createWorkgroupAssignmentRequeueParticipantInTx(tx).requeueAwaitingHuman({ taskId: input.taskId, assignmentIds, to, clearAssignee:
resolvedMode === 'free_collab', updatedAt: Date.now() })`，再 `for (const id of requeued) requeuedAssignments.push({ id, to })`。每轮仍是节点运行取消 → 轮次取消 →
   重排队，同一个 `tx`；`Date.now()` 仍在该轮重排队那一刻取（原来在 `.set({…})` 的对象字面量里取，与实参对象同一同步段，其间无 `await`）；抛错文案不变；collaboration
   删 `tablesOf(tx)` 的 `workgroupAssignments` 解构与 `inArray` 导入；提交后的帧不变（RFC-669 `GOLDEN_DISMISSAL`）。
4. **账本与锁**：模块 JSON 删 F 条（16 → 15）、`INITIAL_DEBT` 删 `195f8a41dbf3375db9a71406fb9db3ef18b3f746b45c4ed416047dd980da0433`
   （`workgroupAssignments|collaboration/infrastructure/collaborationWorkgroupClarify.ts` 的 sha256），注释加一行 RFC-677；`OPEN_SUCCESSORS` 与第 12 批探针不变（G 的 9 条
   仍指 “RFC-294 S17 第 12 批”）；rfc217 T6 写者清单把 collaboration 的文件换成 `task-execution/infrastructure/humanGateTaskParticipants.ts`（字典序在
   `workgroupTurnsPersistence.ts` 之前，仍 4 个文件；顺手改该用例头注释里“Collaboration 两侧的澄清机制”一句）；rfc400 的 `OWNER_FACTORIES` 把新工厂加进
   `humanGateTaskParticipants.ts` 一组（从 public 泄漏即被构造器泄漏检查认出）。预检能力清单、RFC-673 普查账本、`architecture/counts.json`、`architecture:report --gates`、
   depcheck、lint:promises、RFC-653 扫描均**不变**（实测，见 §2）。
5. **守卫**：新增 `tests/rfc677-workgroup-assignment-requeue-participant-boundary.test.ts`（文件名含 `boundary`，`GUARD_FILE_NAME_PATTERN` 认得），登记
   `architecture/guard-manifest.json`：`mechanism: ast`、`corpusScanner: false`、`minCorpusFiles: null`、`assertsAbsence: true`、`negativeFixture: true`、`lines` 取实际行数
   （不登记则 `rfc317-guard-negative-fixture` 报“不在账本里”）。内容见 §2。

## 1. 改动

| 文件                                                                                                          | 改动                                                                                                         |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `src/modules/task-execution/application/ports/humanGateTaskParticipants.ts`                                   | 加 `WorkgroupAssignmentRequeueRequest`（取 shared 的 `WorkgroupAssignmentStatus`）                           |
| `src/modules/task-execution/public/participants.ts`                                                           | 加品牌与 `WorkgroupAssignmentRequeueParticipantInTx`；以类型转出请求类型                                     |
| `src/modules/task-execution/infrastructure/humanGateTaskParticipants.ts`                                      | 加 `requeueAwaitingHumanAssignments`（语句逐字）与闭包工厂 `createWorkgroupAssignmentRequeueParticipantInTx` |
| `src/modules/task-execution/composition.ts`                                                                   | 既有转出块加工厂名                                                                                           |
| `src/modules/collaboration/infrastructure/taskExecutionParticipantBindings.ts`                                | 绑定加成员（类型取 `public/participants`）                                                                   |
| `src/modules/collaboration/infrastructure/collaborationWorkgroupClarify.ts`                                   | 原位置改调参与者；删指派表解构与 `inArray` 导入                                                              |
| `src/bootstrap/crossContextClosure.ts`                                                                        | 从 task-execution composition 取并交入                                                                       |
| `tests/helpers/taskExecutionParticipantBindings.ts`                                                           | 同上                                                                                                         |
| `tests/rfc359-w55-clarify-execution-context.test.ts`                                                          | 手写绑定补成员                                                                                               |
| `tests/fixtures/rfc395-module-table-ownership-debt.json`、`tests/architecture/rfc317-table-ownership.test.ts` | 删 F 条与哈希                                                                                                |
| `tests/rfc217-architecture-locks.test.ts`                                                                     | T6 写者清单换文件                                                                                            |
| `tests/architecture/rfc400-collaboration-task-participants.test.ts`                                           | `OWNER_FACTORIES` 加新工厂                                                                                   |
| `tests/rfc677-workgroup-assignment-requeue-participant-boundary.test.ts`、`architecture/guard-manifest.json`  | 新守卫与登记                                                                                                 |

生产源码 7 个文件，测试、账本与 guard-manifest 8 个文件；不改表、不改迁移、不改前端与 shared。

## 2. 测试策略

- **新守卫**（五组，每条源码判据都有改写文本上的负对照）：
  ① 跨越关闭：F 键不在账本、账本里没有 collaboration 引用三张指派表的条目（rfc317 门保证全仓无此跨越）；两个改动的 collaboration 文件不引用指派表、无跨越；owner 文件
  引用本表、无跨越；负对照只在改动文件上跑（放回 `tablesOf(tx).workgroupAssignments`、SQL 文本、把 owner 文件原样拷进 collaboration 都报出）。
  ② 语句：owner 文件里恰有一处 `update(workgroupAssignments)`，在参与者里、与冻结的 `dfcc4d73` 语句（只换输入名）逐字相等；两个 collaboration 文件为零；工厂不在
  RFC-673 普查里（文件仍是原来的七条）；负对照：谓词换序、去掉状态谓词、写登记表各自被认出。
  ③ 接线：编译期 `satisfies` 三处（工厂即绑定成员、bootstrap 的组合函数返回完整绑定、成员签名）；接口只在 `public/participants` 声明一次、带品牌与唯一方法；请求类型
  五个字段；composition 转出、public 五个入口不导出、collaboration 只以类型取；bootstrap 与用例辅助在锚定处交入；负对照（组合函数漏交、public 转出、collaboration 以值取）。
  ④ 顺序：`dismissOpenClarifyParksForAutonomous` 的事务回调参数是 `tx`，每轮 `node-run-cancel:tx → round-cancel:tx → requeue:tx`，时钟是 `Date.now()`，回调里没有
  `publish`、回调之后两处；负对照（重排队提前、根句柄、陈旧时钟、回调里发帧）。
  ⑤ 两个引擎：参与者对冻结语句（`databaseCount: 2`，同一份种子）——发出的 SQL 与绑定值、`RETURNING`、整表行（全部列）逐项相等，覆盖 lw 单卡、fc 混合 id（运行中、
  他任务、不存在）与空 id；撤销端到端——lw 保留领取人、`updated_at` 落在调用窗口内、未动的卡保持原值、帧与 RFC-669 黄金相同、事务内 UPDATE 顺序为
  `node_runs → clarify_rounds → workgroup_assignments`；fc（从任务配置取模式）批分片整组回 open、清领取人、同一条语句同一时钟，`msg:` 与空分片不碰卡；
  **外层事务回滚时指派也回滚**——既有 rfc359-w7 的嵌套回滚用例 `askingShardKey: null`，不经过重排队：设计门把参与者换成根句柄（突变 m4），rfc359-w7 照绿，
  只有带指派的这条在 PostgreSQL 上红（SQLite 单连接分不出句柄，靠 ④ 的源码判据）。
- **照旧通过**：`rfc181`、`rfc359-w7`（含嵌套回滚）、`rfc669`（`GOLDEN_DISMISSAL`）、`rfc349`、`rfc406`、`rfc345`、`rfc482`、`rfc483`、`rfc485`、`rfc526`、`rfc567`、
  `rfc568`、`rfc592`、`rfc605`、`rfc654`、`rfc676`、`rfc294-architecture-preflight`（能力清单不变）、`rfc546` / `rfc673`（普查不变）、`rfc629-shared-program-guards`
  （RFC-653 扫描 601 个事务回调、0 条发现，与基线相同）。
- **随改的锁**：`rfc317-table-ownership`（JSON 与哈希）、`rfc217` T6、`rfc359-w55`（手写绑定，tsgo）、`rfc400`（`OWNER_FACTORIES`，建议）、`guard-manifest.json`。
- **不变（实测）**：`architecture:report --gates` 与基线逐行相同（只差 SHA）；depcheck（4964 个模块、0 条违规）、lint:promises 通过；`architecture/counts.json` 无表归属
  计数、不改。

## 3. 偏离与余项

- **偏离**：无。collaboration → task-execution 是既有 offered 边，绑定成员沿用 `TaskExecutionParticipantBindings` 的既有形态（owner 在 `public/participants` 声明、
  composition 交出、bootstrap 绑定），不新增 facade、不新增 import 边、不改事务边界。
- **声明的差异**：无。两个引擎上撤销的语句序列（SQL 文本与绑定值）、落库、返回值与帧与 HEAD 逐项相同（设计门以 HEAD 与模拟各跑 7 个场景对拍）。
- **已知且不改**（HEAD 行为，S17 不改能力）：撤销若跑在外层事务里，帧在内层回调返回后即发出，外层随后回滚时帧不收回（两个引擎、HEAD 与模拟相同）；生产唯一调用方
  `runWorkgroupHost` 不在事务里。
- **余项**：第 12 批之二（房间核心并入 task-execution，−9）、之三（传输层随迁，0）；房间的集合式重排队（`workgroupTaskRoom.ts:374-409`）与本参与者**不合并**
  （一条 UPDATE 对每轮一条、`input.now` 对 `Date.now()`、谓词顺序不同、`dismissedSessions` 计法不同），之二迁入时再议。

## 4. RFC-294 演进

- **本步承担**：S17 第 12 批的 F 行；模块账本 16 → 15。

## 5. 设计门（2026-12-09）

派生只读 subagent（只审功能）在 HEAD `dfcc4d73` 的导出上整批模拟（15 个文件，+1003 / −30），两个引擎（SQLite、PostgreSQL 17.12）实跑。结论：通过，无阻断；应修 5 条、细节 5 条，
全部采纳，已并入上文 §0～§3 与 proposal §1、§6：

- **应修**：①工厂的形状与所在文件须写明——只有“`humanGateTaskParticipants.ts` 同文件 + 闭包持有 `tx`”同时过预检能力判据与 RFC-673 普查（其余三种写法与接口放
  `public/commands` 各自变红，实测见 §0 第 1 条），预检清单与普查账本都不加条目；②手写整套绑定的 `rfc359-w55` 要补成员（否则 TS2741）；③新守卫要登记
  guard-manifest；④既有 rfc359-w7 的嵌套回滚用例不经过重排队，新守卫补带指派的外层回滚（参与者换成根句柄时只有它在 PostgreSQL 上红）；⑤请求形状写死，“清领取人”
  由 collaboration 判定。
- **细节**：proposal §1 写明节点运行只在仍停靠时取消、重排队照做；AC-1 的“不点名”由 rfc317 门保证、新守卫只读改动文件（RFC-661）；rfc217 T6 头注释随改；rfc400 的
  `OWNER_FACTORIES` 加新工厂（public 泄漏的第二道检测）；RFC-294 plan 的进度文本备好。
- **实测**：7 个场景 × 2 个引擎对拍 HEAD 与模拟——结果、帧、整表行（`updated_at` 落在调用窗口内）与事务内的语句序列（SQL 文本与绑定值）逐项相同，UPDATE 文本两个引擎
  逐字相同；`tests/architecture/`（150 个文件）与相关 369 个文件共 519 个文件 7,387 例 0 失败（4 例 RFC-319 全量专属跳过）；新守卫 24 例两个引擎全绿；17 种突变全部变红
  （其中 m3 重排队提前、m5 陈旧时钟、m6 去状态谓词、m7 谓词换序只有新守卫认出）；`architecture:report --gates` 与基线逐行相同，RFC-653 扫描 601 个事务回调 0 条发现，
  depcheck、lint:promises、tsgo、eslint、prettier 通过。

## 6. 集中验证（2026-12-09，工作树 = HEAD `5b58ce67` + 本 RFC）

- **静态**：tsgo、eslint `--max-warnings 0`、prettier（改动的 15 个文件）、depcheck（4,964 个模块、0 条违规）、lint:promises 通过；`architecture:report --gates` 通过。
- **后端全量**（SQLite，四块并行加两个大内存文件单跑，每块独立 home 与临时目录）：3,334 个文件 28,134 例全过、0 失败；真实 home 无遗留。
- **双引擎**（PostgreSQL 17.12 一次性容器）：12 个核心文件（新守卫、`rfc181`、`rfc359-w7`、`rfc669`、`rfc164-workgroup-core`、`rfc185`、`rfc345`、`rfc349`、`rfc359-w55`、
  `rfc400`、`rfc406`、`module-contract-collaboration`）250 例全过（只跑 SQLite 为 185 例，PostgreSQL 65 例）。

## 7. 实现门（2026-12-09）

派生只读 subagent（只审功能），结论：通过，无阻断；应修 1 条（只涉及用例）已处理，细节 4 条处理 3 条。

- **应修**：没有用例覆盖“轮次还开着、停靠的节点运行已离开 `awaiting_human`”——节点运行只在仍停靠时取消，轮次取消与重排队照做；把这种情况改成跳过重排队（卡留在
  `awaiting_human`、不发帧），实现门跑过的 22 个文件在两个引擎上全绿。已补：新守卫 ⑤ 加一例（运行已取消：轮次取消、卡回 `dispatched`、只发一帧
  `wg.assignment.updated`），且该例经 bootstrap 组合的绑定（`o2Ports` → `composeTaskExecutionParticipantBindings`）运行；该变异现在红，bootstrap 绑一个空实现的变异
  （此前只有文本检查认出）现在也在运行期红。
- **细节**：rfc217 T6 头注释改写；“文件保持七条”的用例标题改成与断言一致；④ 的源码锚点按行匹配、重排版即红——保留（锚点用例的既定写法，⑤ 的运行期语句顺序另有兜底）。
- **实测**：11 个场景（13 次撤销）在两个引擎上 HEAD 与候选逐字节相同（返回值、按任务的帧序、事务内全部语句与绑定值、所有表前后差异、时钟读取序列）；非法转移的报错、回滚
  与零帧相同；22 种突变 21 种变红（唯一漏网即上面的应修，已补）；生产四处装配都经 `composeTaskExecutionParticipantBindings`；各改动用例文件的用例数与 HEAD 相同。

## 8. CI（2026-12-09）

- **exact SHA `d661055b` 的 run 48355779199 红，属本 RFC**：后端分片 4/4 的 `tests/architecture/rfc395-fixture-direct-writes.test.ts`（RFC-395 II-a A1 夹具写边界）报新守卫是账本外的
  夹具写者——实现门之后补的那一例用 `db.update(nodeRuns)` 把停靠运行改成 `canceled`；本地全量跑在补例之前，补例后只复跑了守卫与行为用例。
- **修复**：该例改由夹具适配器直接铸造 `running` 的停靠运行（已离开 `awaiting_human`、实现门的对拍场景之一；`mintNodeRun` 的类型不收 `canceled`），不再直写；两个引擎全过，
  实现门的那种变异在两个引擎上仍红；`tests/architecture/` 全目录与遍历测试树的 23 个用例文件共 175 个文件 1,944 例复跑全过。通用教训记入 `docs/dev-gotchas.md`。
