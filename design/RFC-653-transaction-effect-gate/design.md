# RFC-653 技术设计：事务内外发事件的精确门

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `eb31f6689`。调研原型与实测数据：会话临时目录 `s16-research/`（本 RFC 落地时把判据移进仓库）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **落位**：
   - 判据：`tests/architecture/transactionEffects.ts`（给定类型程序与检查器，返回事务回调范围与发现），**例外清单 `TRANSACTION_EFFECT_EXCEPTIONS` 也定义
     在这里**——比对要在 rfc629 里做（发现在那里算出），而 import 一个 `.test.ts` 会把它的用例也注册进 rfc629 的进程（设计门应修 3）；
   - 全仓扫描：`tests/architecture/rfc629-shared-program-guards.test.ts` 加一例，复用 `requireBackendLoaded()`，CI 不再多建一个程序；
   - 专用用例：`tests/architecture/rfc653-transaction-effects.test.ts`，把清单钉为 `[]`（只减不增）并以伪造项证明双向核对成立，放内存夹具（同
     `rfc359-w5-t18-bare-transaction.test.ts:52-75` 的写法）与正负对照；登记 `architecture/guard-manifest.json`，更新 rfc629 一条的 `lines`。
2. **事务入口**：
   - 原语登记表：`DatabaseSession` 的 `transaction` / `serializable` / `snapshotRead`（`src/platform/persistence/databaseTransaction.ts:107-135`）、
     `nativeTransactionSync`、`withNativeTransaction` 与其 `savepoint`、`atomicScratch`、手写 BEGIN / SAVEPOINT 的几个函数、驱动层的 `transaction`；
   - 转交包装的不动点：形参在回调位置、并把它交给某个事务入口的函数（含模块的本地闭包与端口成员——端口的实现转交时，端口成员本身也算入口），
     按回调形参的下标迭代到不动点（调研实测 67 个包装、155 个入口声明）；
   - 回调范围：入口回调位置上的实参——函数字面量，或经声明跟到的具名函数；嵌套的函数字面量也在范围内；`queueAfterCommit(handle, run)` 的 `run`
     不在范围内（它在最外层提交之后才跑，回滚即丢）。
3. **副作用目标**（按声明所在模块与符号，不按名字）：
   - WebSocket 广播：`src/platform/websocket/broadcaster.ts` 的 `TypedBroadcaster.broadcast`、Bun 的 `ServerWebSocket.send`；
   - 已提交事件发布：`src/platform/events/committed/runtime.ts` 的 `publishCommittedEventsAfterCommit`、事件泵的 `publishNow` / `nudge`；
   - 事实信号：`src/platform/contracts/processFactChanges.ts` 的 `ProcessFactChangeSink.changed`（总是注入的接收器，按接口声明认）；
   - 进程：`Bun.spawn` / `spawnSync`、`node:child_process`；
   - 网络：全局 `fetch`（不含 `Hono.fetch`）；
   - 写文件：`node:fs` / `node:fs/promises` 的改写类 API、`Bun.write`；
   - git：`src/platform/execution/local/gitProcess.ts` 的 `runGit`；
   - 另有今天没有现存调用点的匹配行（`node:http`、`Bun.connect`、`new WebSocket`、`BunFile.write`、Bun 的 `$`），保留匹配但不设下限。
     读文件不在内（非目标）；事务内追加已提交事件（`appendCommittedEvent` 一族，写进事务的发件箱）不是目标。目标键取最终副作用声明的位置，去掉
     `node_modules` 前缀并统一路径分隔符，类型声明包升级与 Windows 上都稳定。
4. **跟进**（设计门应修 1）：
   - 普通函数调用逐层跟进，按防环的不动点求，不设深度上限；
   - 端口成员承载它的绑定实现经普通函数能到达的一切，但不再穿过第二个端口——“绑定实现直接调到目标才算”会漏掉薄适配器（485 个带副作用的端口标签里
     只看得见 150 个）；跟进全部端口层级则全是经内容存储走数据库传输的假链（28 条），所以停在一个端口；
   - 绑定不只认函数字面量，也认引用与简写属性（`{ notify: fn }`、`{ broadcastNodeStatus }`，本仓装配的主要写法）；
   - 不跟进的闭合清单：`src/platform/logging/**`（否则每个记日志的函数都成了写文件链）与 `autoUpgradeTestHooks.ts`（只在测试环境变量下生效的检查点，
     否则 `epochSwitch/validation.ts:37` 经 `ReadOnlyProbe.run` 会多出一条写文件链）；新增条目只能逐条写明理由。
   - 已知不及之处（写在判据的注释里）：工厂产出的回调（如 `mcpRuntimeTestPersistence.ts:97`、`:99` 的 `guarded(body)`）；
     从参数属性取出的回调（7 处）、时钟函数（2 处）与重载函数的数据实参（14 处）——共 25 个无法静态解析的回调实参。
   - **耗时与内存**（设计门应修 2）：转交包装与副作用标签都改为只重访新入口调用点的工作表不动点（旧迭代约 10 秒，改后收集 2～4 秒、工作表 0.3 秒），
     但类型检查器仍要解析几乎每一次调用，开销只是挪到后面：rfc629 文件本地由 9.5～9.6 秒（峰值 3.1～3.2 GB）升到约 22.5～24.5 秒（峰值约 6.1 GB，出现在扫描本身），
     CI 约 3.5 倍于本地；新用例超时 180 秒；该文件早已在 `scripts/ci/run-backend-shard.ts` 的 `MEMORY_HEAVY_BACKEND_TEST_FILES` 里，12 GB 以下的
     runner 上单独跑，清单不改、注释补实测；macOS 夜间 runner 只有 7 GB，约 6 GB 的峰值偏紧——记为风险，夜间若因内存失败再拆分。
5. **例外清单**：`TRANSACTION_EFFECT_EXCEPTIONS`（定义在判据模块，今天为空），条目形如
   `{ site: '<src 路径>#<顶层符号>[#n]', category, target, successor: /RFC-\d+|S\d+/, reason: '…（> 20 字）' }`；用 `exactAllowlist` 双向核对；
   空清单用伪造项证明双向成立（同 `tests/rfc294-architecture-preflight.test.ts:493-508`）。
6. **架构报告**：删去 `transactionExternalEffects`（`tests/architecture/architectureReport.ts:2445-2447`、`:2464-2521`、`:3103`）——报告在没有类型检查器
   的 git 快照上跑，无法用同一判据；`counts.json` 不加项（精确的空清单就是度量）。
7. **文档**：RFC-294 design §14 该行（`:742`）改为“0，RFC-653 的门实测”，§3 常驻规则 6（`:130`）指向本门；RFC-294 plan §3 S16 记进度。

## 1. 改动

| 文件                                                          | 改动                 |
| ------------------------------------------------------------- | -------------------- |
| `tests/architecture/transactionEffects.ts`（新）              | 判据                 |
| `tests/architecture/rfc629-shared-program-guards.test.ts`     | 全仓扫描一例         |
| `tests/architecture/rfc653-transaction-effects.test.ts`（新） | 例外清单、夹具与对照 |
| `tests/architecture/architectureReport.ts`                    | 删启发式             |
| `architecture/guard-manifest.json`、RFC-294 design / plan     | 登记与文档           |

## 2. 读者与锁

由设计门按模拟结果列出（报告用例、rfc629 账本、guard-manifest）；集中验证与实现门补全。

## 3. 行为对拍

不改生产代码。门的判别力由 §4 的正负对照与语料下限证明；全仓实测今天为 0。

## 4. 测试策略

- 语料下限：事务回调 ≥ 550（实测 601）、入口声明 ≥ 50；**每个有现存调用点的匹配行**至少解析到一个目标（同一类里一个匹配器漂移会被另一个掩住，
  所以按行而不是按类，设计门应修 4）：`TypedBroadcaster.broadcast`、`ServerWebSocket.send`、`publishCommittedEventsAfterCommit`、`publishNow`、
  `ProcessFactChangeSink.changed`、`child_process`、`Bun.spawn` / `spawnSync`、`fetch`（全局 `fetch` 合并了 bun-types 与 @types/node 的声明，一行即可认全部调用）、`node:fs`、`fs/promises`、`Bun.write`、`runGit`。
- 正对照：直接广播、别名导入的发布、命名空间导入的 `fs.writeFileSync`、`spawnSync`、一跳本地辅助函数、`fetch`、带类型的 `sink.changed`、绑定到广播实现的
  端口、转交包装、端口事务入口。
- 负对照：等待事务之后的广播、`appendCommittedEvent(tx)`、日志调用、含“publish”的字符串与注释、`queueAfterCommit` 的回调、局部对象的 `.broadcast()`、
  数组的 `push`。
- 耗时：在共享程序上实测（调研约 10～20 秒），写进 CI 分片预算的说明。

## 5. 偏离与余项

- **无偏离**。
- **余项**：端口的多跳实现与注入式回调不在门里（风险见调研）；若日后要把读文件也纳入，另立后继。

## 6. RFC-294 演进

- **本步承担**：S16 完成；design §14“事务内外发事件”一行由启发式改为门的实测值。
- **留下**：S17、S15。

## 7. 设计门记录

派生只读 subagent（只审功能）在临时副本里按本设计完整改写（判据模块 955 行、专用用例 470 行含 12 条正对照与 8 条负对照、rfc629 一例、manifest、删启发式、
RFC-294 design 两行），实测全仓 601 个事务回调、162 个入口声明、67 个转交包装、**0 条发现**；七类副作用都解析到（广播 48、发布 26、事实信号 18、
进程 22、网络 9、写文件 792、git 236）；8 种突变各让至少一条对照变红。无阻断。

- **应修 1**：端口规则太窄（薄适配器与引用绑定看不见）。采纳：§0 第 4 条。
- **应修 2**：CI 耗时与内存没有预算。采纳：§0 第 4a 条。
- **应修 3**：例外清单放错文件。采纳：§0 第 1 条。
- **应修 4**：每类至少一个目标太弱。采纳：§4 按匹配行。
- **小项**：§0 第 3 条的路径（已改）；Bun 的 `$` 是带标签模板，改为把带标签模板也当调用来认（补正对照）；`new X()` 解析到构造函数（补正对照）；
  工厂产出的回调与无法解析的回调写成已知不及之处；
  深度上限改为防环不动点；目标键去掉 `node_modules` 前缀并统一分隔符；RFC-294 plan S16 的“按 import 来源”改为“按声明解析”。可选项（把参数标了
  `PersistenceTx` 的函数也当范围，多 330 个范围、仍为 0）不采纳：入口登记表已覆盖这些函数被调用的事务。
- **设计门复做**（同一 subagent 在临时副本里按上述应修改写，提交 `99fe62a8`）：实测仍为 0 发现（601 个范围、162 个入口声明、67 个转交包装、25 个无法解析
  的回调实参）；去掉测试钩子豁免恰好多出 `validation.ts:37` 一条写文件链；正对照 17 条、负对照 10 条，13 种对判据的突变各让至少一条对照变红；
  按匹配行的下限（广播 44 / 4、发布 25 / 1、事实信号 18、`child_process` 3 / `Bun.spawn` 19、`fetch` 9、`node:fs` 731 / `fs/promises` 56 / `Bun.write` 5、
  `runGit` 236）；`{ x: other.member }` 与别名不跟（解析它们多 2 GB，而它们本身就是端口）。

## 8. 实现门与集中验证记录

- **集中验证**：tsgo、eslint、prettier 无告警；`tests/architecture/` 整目录与 rfc635、test-suite-policy 等 161 个用例文件 1,638 例全过；全仓实测 0 条发现。
- **实现门**（另起的派生只读 subagent，只审功能）无阻断，重现了 601 / 162 / 67 / 25 / 0 与按行计数。3 应修全部采纳（由原实现 subagent 在临时副本里改写，
  提交 `6e043cbd`）：
  - 变量解构（`const { notify } = deps`）取类型的位置不对，解构出的端口调用认不出：改为取绑定模式的类型，补正对照（外层与回调内各一）；
  - 有几种突变对照不红：补“自己发 BEGIN 的包装”“辅助函数里回调字面量内的副作用”“`const run = notifyChanged`”三条正对照与一条精确标签断言；rfc629 的下限
    抬到实测（范围 ≥ 601、入口 ≥ 162、转交包装 ≥ 67、无法解析的回调 ≤ 25）；19 种突变各让至少一条对照变红；
  - 次序与内存：新例移到 rfc629 的 describe 末尾，`afterAll` 释放已加载的程序（CI 以随机种子跑，次序只在不随机时成立，释放两种情况都生效）；峰值约 6.1 GB
    出现在扫描本身，未因此下降。
- **小项**（采纳）：作为实参传出的函数引用（`ids.forEach(notifyChanged)`、`p.then(fn)`）也算到达，补正对照；其余不及之处写进判据头注释；rfc629 的
  `readCompilerOptions` 补传配置路径（与工作目录无关）；文档里 `fetch` 一行、没有现存调用点的匹配行与 STATE 的计数。对照共 22 条正、10 条负。
- **实现门核实为正确的**：各类内存探针（解构参数、`implements` 端口、`this.method`、导入的具名回调、闭包转交、两级转交、`satisfies` 端口等）与负探针
  （辅助函数里的 `queueAfterCommit`、`Hono.fetch`、局部 `WebSocket` 类）都按设计；Windows 风格路径、`.bun` 安装布局与根顺序不影响输出；报告启发式删得
  干净；manifest 与 RFC-294 文档一致。
- **CI 实测**（exact SHA `3df026497` 的主 CI run 47577411920）：RFC-653 一例在 Linux 上 57 秒；含 rfc629 文件的共享单元（259 个文件、310 秒）峰值 RSS
  8,934 MB——16 GB 的 Ubuntu runner 按设计不让内存重型文件独占（`LOW_MEMORY_RUNNER_BYTES` 为 12 GB），其余单元 0.4～2.2 GB，余量足够。记为观察项：若出现
  与内存相关的不稳，再把阈值上调，让 16 GB runner 也先独占跑重型文件。

## 9. 事后补充：重放累加（2026-12-11；RFC-294 计划规则 11）（`3667c39b`）

- **起因**：RFC-693 的设计门（观察 O1）发现终态人工门清扫把计数与取消的运行累加进事务回调外声明的变量；SQLite 写者争用时运行器重放
  整个回调，一次重放后结果翻倍、已提交的节点状态事件把每个澄清运行列两次。回滚的尝试必须什么都不留下——这与 §0 “事务回调里
  不触外部效果”是同一条：回调外的 JS 状态也是回调之外。
- **判据**（`tests/architecture/transactionEffects.ts` 的 `outerAccumulations`，与效果共用作用域与遍历）：作用域里（嵌套函数字面量算在内、
  `queueAfterCommit` 的回调不算）的算术复合赋值、`++` / `--`、`Array` 的 `push` / `unshift` / `splice`，目标是在包含这次修改的每个事务
  作用域之外声明的绑定、或 `this` 的成员。普通与逻辑赋值、按键写不算；嵌套事务复用外层的帧，所以以最外层作用域为重放单位。
  被调用的函数不跟进（盲区）。例外账本 `TRANSACTION_OUTER_ACCUMULATION_EXCEPTIONS` 精确、为空，`rfc653` 钉空。
- **实测**（RFC-693 的候选上；作用域 618 / 入口声明 213 / 转交 84 / 未解析 25 不变）：修复前 10 条——清扫 4（两处 `+=`、两处 `push`）、
  内容回收 2（`released++`、`purged++`）、CrewStation 启动恢复的交接 1、评审决定的元端口 1、技能树写入 1（在 `put` 的提交钩子里 push 行）、
  迁移悬空引用 1（`changed++`；运行器 `withNativeTransaction` 不重放）；修复后 0。
- **修复**：每次尝试的状态在回调里建、返回，运行器返回后再累加（清扫的整份结果、内容回收的 `released`、启动恢复的交接、评审决定的输出
  列表、悬空引用的 `changed`）；技能树改用 `put` 返回的引用建行（`put` 交给提交钩子的就是它返回的那一个）。
- **测试**：`rfc653-transaction-effects` 加 4 个对照文件（外层的 `+=` / `++` / `push`、具名回调累加模块变量、`this` 的成员；负对照：回调内的
  绑定、普通与逻辑赋值、非数组的 `push`、提交后回调、嵌套事务）与账本自检；`rfc629-shared-program-guards` 的全仓扫描断言账本精确；
  `tests/transaction-replay-accumulation.test.ts` 以重放一次、两次的运行器驱动清扫，断言结果与已提交事件只计提交的那次；RFC-693 的守卫
  改钉“计数在回调里”（加 HEAD 形状的负对照），黄金 S05 在修复后重录——SQLite 的结果与 PostgreSQL 一致了（结果哈希相同），语句数
  29 不变，语句值与行差随事件载荷变。
- **验证**（叠在 RFC-693 的候选上、提交后的副本）：tsgo、eslint、prettier、depcheck（5,032 个模块 0 违例）、`lint:promises`、
  `architecture:report --gates` 无问题；改动所及的 41 个套件（内容回收、启动恢复、评审决定与三份评审黄金、技能树、迁移悬空引用、RFC-693 的
  守卫与黄金、本批新测试）两个引擎 981 个用例——一败是本批新对照的账本自检拿扫描次序比 `exactAllowlist` 排过序的键（测试自身的缺陷），
  改为比较排序后的键，复跑该文件 52 / 52；`rfc629-shared-program-guards` 全仓 9 / 9。后端全量随叠在其上的 RFC-692 候选跑。
- **CI**：exact SHA `3667c39b` 的主 CI run 48905499741（完整档，池文件改动）第 1 次尝试全绿：28 个作业通过、3 个按档跳过；同 SHA 的 integration-opencode run 48907754258 通过；后端全量（SQLite 三路，叠在其上的 RFC-692 候选，3,332 个文件）28,679 过 / 138 跳 / 2 败——`rfc321`（副本没有 git 历史）与 `rfc167` 一个负载下的 5 秒轮询
  超时（单独跑 29 / 29），都不归本修复。
