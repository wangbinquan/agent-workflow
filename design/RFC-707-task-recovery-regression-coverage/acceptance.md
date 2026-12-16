# RFC-707 任务执行与恢复验收记录

[提案](./proposal.md) · [设计与故障定义](./design.md) · [计划](./plan.md) · [在线唤醒问题](./first-wake.md) · [实施后复查与双库故障对照](./follow-up.md)

**后续交付**　[`f3b2fc4e3`](https://github.com/wangbinquan/agent-workflow/commit/f3b2fc4e31fa463f65d31e62e0e3a201f66226fb) 补充 [T8、T9、T11 的双库证据](./follow-up.md#5-补测与独立查漏)。T10 见 [RFC-708 验收](../RFC-708-room-continuation-wake/acceptance.md)。下文保留首次交付时的版本、观察与故障记录。

**候选与环境**　实现提交 `f88417f692122ba99a18b3a5a7a16009930788ef`，CI 接线与测试隔离修正 `b9c2de8bbc3c0445452b88322d80a46b6d187b11`。本地在共享主树的 macOS arm64、Bun 1.4.3、SQLite、独立 PostgreSQL 17.12 测试库执行。进程用例由 Chromium 项目启动 E2E 二进制、真实任务调度及本地替身，未调用外部收件系统。托管结果单列，分片编号不沿用本地重现编号。

## AC-01　能力与实际执行

**复核结论**　[能力账本](../../architecture/e2e-capability-ledger.json) 的 843 项分为 842 项具名证据、0 项未归一、1 项缺口。唯一缺口 `HUMAN-02` 保留原标题、P2 和 PR 档，标记 `gapSince: RFC-707`，由任务执行模块跟进。旧基线按源码匹配可通过，[旧用例](../../e2e/clarify.spec.ts) 的父组已跳过。本次指定标题收集 1、跳过 1、通过 0。

**当前调度复现**　取 [wrapper-fanout 示例](../../examples/workflows/e2e/wrapper-fanout-aggregate.yaml) 的三片输入 `a/a.md`、`b/x.md`、`c/c.md`，保留内层 `agent-single` 和聚合器。增加外层 clarify 节点，将 worker 的 `__clarify__` 输出接到 questions，将 answers 接回 `__clarify_response__`。为匹配 [clarify 替身](../../packages/system-mocks/src/runtime/mode-clarify.ts)，两代理均输出 design，聚合器将它映射到 final_report。任务重试为零。

- 仅以 `Audit b/x.md` 匹配替身时，实际提示在 Audit 和路径之间含输入边界标签，三片都直接交付，未触发提问。这一轮只作夹具检查。
- 用启动包装器按 worker 提示中的实际路径匹配目标，单独为命中进程设置 `MOCK_OPENCODE_SHARD_KEY=b/x.md` 并清除提问白名单，其他进程保持白名单。捕获到三份不同分片提示，均无澄清邀请。任务 `01M9YD5FMX065S8CADYG0F96YA` 的两片成功，目标片发出澄清后得到 `inner-shard-failed:b/x.md:clarify-no-channel`，父任务失败，待答列表为空。与 [分片执行入口](../../packages/backend/src/modules/task-execution/engine/node/agent-single/runFanoutShard.ts) 的通道设置一致。只有原父任务回答后聚合、兄弟不重做的活动用例通过才能销项。

**判据与负例**　[原账本守卫](../../packages/backend/tests/architecture/rfc319-capability-ledger.test.ts) 核对精确集合与派生数组。[分片测试](../../packages/backend/tests/ci-e2e-shards.test.ts) 中的 `RFC-707 Chromium coverage and required recovery outcomes` 验证注释残留、静态跳过、预期失败、重名、漏分支、错档、漏文件、重复或缺失分配、其他分片、重试和动态跳过。原生收集错误仍直接失败。运行期跳过可产生干净耗时，但 reporter 的 onEnd 必须判失败。失败后重试通过保留两次结果。

本地 PR 发现 144 文件、559 项，展开后匹配 413 个浏览器引用，另列 28 个 Bun 引用。夜间完整发现 233 文件、1,190 项，匹配 678 个夜间引用。引用数包含复用。独立[必跑清单](../../scripts/ci/e2e-capability-evidence.ts) 按能力和场景列出精确标题。用 Linux 计划参数在 macOS 本地按文件拆成 144 片，定向执行第 1、2、7、52 片核对真实 reporter，24 项通过，其中 21 个必跑键均有唯一归属和首次通过记录，另 3 项只作在线诊断。此项本地实验不代替托管四分片。

## AC-02　同库交接与进程重启

[同库用例](../../packages/backend/tests/rfc333-human-gate-continuation-recovery.test.ts) 的 `a committed review, a room, a graph and a plain orphan survive one shared boot` 在双库分别提交评审、房间和图确认。SQLite 独立只读连接、PostgreSQL 独立连接池观察到三个原请求。真实启动回收保留评审，结算另两个旧请求并标明 daemon-restart。限定扫描只派发房间、图及普通孤儿各一次，人工门工作程序只接手原评审一次。批准结果、图快照、原节点身份保留。此处驱动端口记调用，最终业务结果由进程实验核对。

[重启矩阵](../../e2e/rfc707-room-restart.spec.ts) 的 `RFC-707 restart` 六格在首次驱动前以独立读取确认原请求已提交，SIGKILL 后用同一数据目录启动，核对相同任务和恢复历史。两档分别要求 0、1 条自动恢复事件。

| 模式 | manual 关闭自动恢复 | automatic 开启自动恢复 | 完成证据 |
|---|---|---|---|
| freeCollab | 通用恢复 403，发送一条有内容且不指定成员的消息后完成 | 无需新消息即完成 | 原批准、三项分工和已完成运行 ID 保留，无新增代理执行 |
| leaderWorker | 同样验证 403 与合法消息入口 | 自动完成 | 原回答和确认后进入同一任务的完成状态，成员不重跑 |
| dynamicWorkflow | 通用恢复 200，原任务完成 | 自动完成 | G1 零执行，批准的 G2 两个节点各执行一次，报告和两个工作区文件内容匹配 |

[等待中的澄清和评审](../../e2e/rfc294-human-gate-restart.spec.ts) 与[提交后的澄清、评审、问题分发](../../e2e/rfc294-human-gate-restart-review.spec.ts) 三项均通过。房间消息用于验证已有入口。另做服务存活时首次驱动抛错的三项观察，四个已完成周期内均未接手，已[独立登记](./first-wake.md)。诊断通过只表示观察有效。

## AC-03 至 AC-05　恢复范围、额度和历史

[自动恢复用例](../../packages/backend/tests/rfc108-auto-resume.test.ts) 按下面的标题前缀定位。双库使用真实持久化和事务。SQLite 另走已装配的 HTTP 应用。原来的 14 文件回归集未能区分前四类注入，详见后表。

| 用例 | 前提和结果 |
|---|---|
| AC-03 scope | A、B 均可恢复，C 仍在等人。省略范围派发 A、B，空数组不派发，仅选 A 和重复 A 混入未知 ID 均只派发 A 一次。只给被选中任务计次和写事件，逐项比对未选任务。 |
| AC-03 first dispatch failure | 首次派发抛错，尝试计 1，无成功记录。另一任务仍成功。 |
| AC-04 999 / 1000 / 1001 ms | 同一额度 1、窗口 1,000 毫秒，三份独立样本第二次分别暂停计 2、新窗计 1、新窗计 1。时钟从端口注入。 |
| AC-04 N=2 | 第 2 次可派发，第 3 次暂停。越过窗口再经真实入口，派发、次数与暂停事件均不增加。清除 A 不改 B，也不立即派发，下次扫描才重启计数。 |
| AC-05 event uses selected task status | 原写法统一记录 interrupted。现在普通中断和准备重试记录 interrupted，已回答澄清记录 awaiting_human。回调已推进到 pending，仍使用选中时的任务状态。双条继续节点去重，实际等待和无关中断不变，旧 JSON 原样可读。 |
| AC-05 missing preparation entry | 缺准备入口不计次，准备抛错计一次且无成功事件。 |
| AC-05 SQLite HTTP | GET /api/tasks/:id/recovery-events 返回 200。两类任务各一条新增记录，前值与独立读取一致，目标 pending。保留早期错误前值记录。 |

[协调器准入对照](../../packages/backend/tests/rfc386-task-drive-coordinator-factory.test.ts) 的 `RFC-707 selected task changed to pending` 实测状态变化后准入拒绝，无成功事件。重复驱动返回空且实际只执行一次。新事件表达入选快照与派发目标，无法证明提交瞬间的状态或业务完成。没有迁移和历史回填。

RFC-694 T04 原先固定了两路候选 SELECT 的 SQL 摘要。双库完整语句记录各只新增两处任务 status 列。单独去掉这两处投影后的 SHA-256 前 24 位逐库等于旧摘要，其他断言未变。只更新[两项摘要](../../packages/backend/tests/fixtures/rfc694-task-resume-retry-goldens.json)后双库 T04 通过。

## AC-06　执行、版本与收件的对照

[执行对照](../../e2e/rfc707-execution.spec.ts) 的脚本每次向工作区之外的节点专用文件写任务 ID、运行 ID 和值。对照运行历史、输出和收据。以下旧结果来自[设计 §6](./design.md)记录的 v0.19.2、v0.20.1。每个未决问题均保留可复现用例及接手模块，未更改生产策略。

| 标题 | 本次结果与旧行为比较 | 阻断条件与待裁定事项 |
|---|---|---|
| G1 retry A / B × independent / connected | A→B→D，C 独立或依赖 A。按 A、B、C、D 排列，重试 A 分别为 2/2/1/2 和 2/2/2/2，重试 B 均为 1/2/1/2。缺省、true 和 false 本次计数相同，重现旧现象。 | 必须执行目标，独立分支不得多跑。缺省和显式 true 校验完整下游计数与产物。false 只记录依赖分支的实际次数，由任务执行模块与产品负责人明确是否应抑制后续调度。 |
| G2 sync done / failed | 每种初态分别只改内容、只改 ID、追加下游、换报告。失败由独立的任务级一次性标记制造。已完成且只改内容时保留原运行和 A，失败后只改内容重新执行得 B。过期版本、再次同步分别返回 409 与对应错误码，显式重试后核对新增收据和输出。 | [RFC-109](../RFC-109-task-sync-latest-workflow/proposal.md) 的新鲜结果复用、过期拒绝和显式重试均有约束。改 ID 的实验保持内容不变，和同时更换内容的旧实验分开。 |
| G2 change producer then report | 生产节点改身份且从 A 改 B，两个生产节点各实写一次，原报告仍为 A。再改报告身份得到 B。重现旧差异。 | 校验旧结果可追溯及新报告正确。原报告是否应立即刷新交工作流同步维护者与产品负责人决定。 |
| G3 retry a frozen call after restart | 只把子定义从 v1 ONE 改为 v2 TWO 后重启。独立任务两次实写 ONE，直接重试结算子任务命中 409 call-row-finalized。旧父重试产生独立子任务 v1 ONE，新父取得 v2 TWO，和旧观察一致。 | 原调用关联、旧结果、子身份互异、版本与输出一致、新父读新版本均有校验。旧父重试的版本选择留给调用语义维护者和产品负责人。 |
| G4 before / after × append / keyed | 本地收件，第一次在追加前或后停住，再中断服务并恢复原任务。每格两次脚本执行，工作区最终一份。普通收件分别 1、2 份，按业务键去重分别 1、1 份，重现旧差异。 | 验证切点、收据、输出与工作区。追加后重放的重复份数只作观察。由集成负责人明确接收端幂等要求，当前没有外部只投一次的保证。 |

## AC-07　集中验收

[设计 §7](./design.md) 列出 14 个原有文件。合入新用例前同一组文件 175 项通过，最终将新增断言放入原有自动恢复和人工门文件，同组 186 项通过。另跑三个文件的双库组，93 项通过，包含协调器竞争用例与 SQLite HTTP。组间有重复，不合计。架构、CI、级联、同步和路由相关的 13 文件 226 项通过，调整用例位置后另验 8 文件 69 项通过，包含分池清单与 SQLite 直接读取约束。

### 故障和等价改写

每次启动独立 Bun 进程，用临时 preload 的 Bun.plugin onLoad 仅替换指定模块内的判断。核对匹配处数、实际加载模块、命中表达式时的执行标记、收集数量和失败断言。F5 期望命中两处源码，其余各一处。未写回源码，常规 CI 只跑健康用例。先用原 14 文件与新增用例共同验证，再用最终归并后的 `rfc108-auto-resume`、`rfc333-human-gate-continuation-recovery` 精确复验。表中每行均收集并执行 18 项，无跳过。

| 替换位置与差异 | 通过 / 失败 | 实际失败原因或等价结果 |
|---|---|---|
| F1 启动保留所有 pending | 17 / 1 | 同库交接中任务 task-gate 的旧请求仍 pending，未以 daemon-restart 结算。保留评审的原有对照通过。 |
| F1 反向清除所有 pending | 15 / 3 | 同库原评审未保留，RFC-333 的 pending 任务和后继请求保护各失败一次。 |
| F2 移除范围筛选 | 13 / 5 | 空集、只选 A、混入重复与未知 ID 三种多派发。独立窗口和同库限定扫描也出现范围外恢复。 |
| F3 只有非空列表才筛选 | 17 / 1 | AC-03 scope empty 实际派发 A 和 B。 |
| F4 新窗条件从大于等于改成大于 | 17 / 1 | AC-04 的 1,000 毫秒样本被暂停。 |
| F5 两路前值固定为 interrupted | 16 / 2 | AC-05 的事件读取和 HTTP 分别在已答澄清处失败，普通中断仍正确。 |
| Q1 筛选映射改为一次 flatMap | 18 / 0 | 接手身份和业务结果不变。 |
| Q2 范围条件改为可选 includes 严格等于 false | 18 / 0 | 省略、空集、指定范围均不变。 |

两种等价改写在原组加新增用例的完整 186 项上也通过。本地首轮暴露的测试计划字段顺序、动态跳过选错用例、HTTP 应用销毁顺序、分池清单和 SQL 摘要问题均已修正并复验。这些失败不计入故障检出。

### 重现入口

在仓根执行。双库需要指向可创建测试库的独立 PostgreSQL 实例，设置 `AW_TEST_POSTGRESQL_URL`。完整标题以[必跑清单](../../scripts/ci/e2e-capability-evidence.ts)和对应测试文件为准。

```sh
AW_TEST_PROVIDERS=sqlite,postgresql bun test --isolate --preload ./packages/backend/tests/setup.ts \
  ./packages/backend/tests/{rfc108-auto-resume,rfc333-human-gate-continuation-recovery,rfc386-task-drive-coordinator-factory}.test.ts
AW_TEST_PROVIDERS=sqlite bun test --isolate --preload ./packages/backend/tests/setup.ts \
  ./packages/backend/tests/{architecture/rfc319-capability-ledger,ci-e2e-shards}.test.ts
bun run scripts/build-binary.ts --e2e-only
bun run e2e -- --project=chromium --workers=1 --retries=0 --reporter=list \
  e2e/clarify.spec.ts -g 'only the b/x[.]md shard parks'
bun run e2e -- --project=chromium --workers=3 --retries=0 --reporter=list \
  e2e/rfc294-human-gate-restart*.spec.ts e2e/rfc707-*.spec.ts
```

### 独立实现检视

派生只读功能检视复核通过。修正动态跳过目标、已完成节点复用判据、失败改图实验的独立变量、旧调用与版本证据、在线诊断的瞬时状态假设、SQLite 观察连接与 SQL 夹具边界、二进制缓存键。之后按测试分池要求归并后端用例，复验双库、反例和分池检查。

### 托管验证与修正

[首轮 CI 49708817532](https://github.com/wangbinquan/agent-workflow/actions/runs/49708817532) 对应 `f88417f69`，整体失败。静态检查将八个场景编号误报，后端第 4 片的 RFC-634 脚本清单缺新增检查器。原 PostgreSQL 作业通过，但清单未收录三份恢复文件，不能用该轮声称 PostgreSQL 已覆盖。Linux Chromium 四片覆盖全部必跑键，2/4 的 AC02.leader.manual 首次失败、重试成功。日志显示后台记忆提炼共用替身，成员次数对照额外读到一次 aw-memory-distiller。

`b9c2de8bb` 明确场景编号字段名，PR 和夜间计划与修正前逐字节一致。分类器增加证据脚本，另测脚本、账本、读取器单独变更均触发 Chromium。三份恢复文件同时保留在 SQLite 核心分片、加入日常 PostgreSQL 作业。分类与分片相关两组分别 80、65 项通过，本地以实际 PostgreSQL 作业运行器选这三份文件得到 47 项通过，其中有 11 个具名 RFC-707 PostgreSQL 结果。只在工作组测试实例的两次启动关闭无关的记忆提炼，保留完整调用次数断言。零重试复验 9 项通过，原波动场景额外三次首轮通过。

场景编号改名后，增量扫描仍会检查已发布的旧提交。仅为 `f88417f69` 的 `scripts/ci/e2e-capability-evidence.ts` 第 37、55、57、60、63 至 66 行登记八条 `generic-api-key` 误报指纹。新提交仍受该规则检查。

[修正后 CI 49711238197](https://github.com/wangbinquan/agent-workflow/actions/runs/49711238197) 对应 `b9c2de8bb`，结论为通过。28 个作业成功，文档快速检查和前后端两个定向测试作业按条件跳过。以下记录按作业日志中的真实标题、引擎和结果对照。

| 后端作业 | 具名通过证据 |
|---|---|
| [核心 1/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49711238197/job/153132080128) | SQLite 同库交接，RFC-319 精确欠项集合 |
| [核心 2/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49711238197/job/153132080210) | SQLite 范围与同批隔离 5 项、窗口 2 项、历史与准备 2 项，另有 SQLite HTTP 1 项 |
| [核心 3/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49711238197/job/153132080113) | SQLite 准入变化与重复驱动 |
| [核心 4/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49711238197/job/153132080148) | 发现和执行判据 6 项通过。模拟数据的 reporter 输出只用于判据自测 |
| [真实 PostgreSQL](https://github.com/wangbinquan/agent-workflow/actions/runs/49711238197/job/153132080073) | PostgreSQL 11 个业务标题逐项匹配 SQLite 三片的 11 个标题，另行执行的 SQLite HTTP 用例未计为 PostgreSQL 证据 |

Linux Chromium 四片的 `Required E2E passed` 记录合计 21 个唯一场景，逐项只有一次结果，均为 `passed` 且 `retry=0`。

| 分片 | 必跑数 | 核对结果 |
|---|---|---|
| [1/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49711238197/job/153132585177) | 0 | 本片未分配必跑场景 |
| [2/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49711238197/job/153132585133) | 8 | 已提交的评审与澄清、问题分发、工作组重启六格，含首轮波动的 `AC02.leader.manual` |
| [3/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49711238197/job/153132585309) | 12 | G1 至 G4 全部对照 |
| [4/4](https://github.com/wangbinquan/agent-workflow/actions/runs/49711238197/job/153132585282) | 1 | 仍在等待的澄清和评审 |

第 3 片另有两项既有用例在重试后通过。`e2e/rfc396-graph-care-repair.spec.ts:411` 首次未等到按钮获取焦点，`e2e/rfc630-observability-aspects.spec.ts:764` 首次读取响应时对象已释放。这两项均在上述 21 个必跑场景之外。
