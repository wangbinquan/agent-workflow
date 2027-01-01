# 开发踩坑与经验（多人协作）

> 跨 RFC 反复踩到的**通用**陷阱与规律，从历次交付中沉淀。RFC-**专属**的实现细节看各 `design/RFC-XXX/design.md`；本文件只收对**任何**贡献者都有用的可复用经验。CLAUDE.md 是强制规则，本文件是「见到 X 多半是 Y」的实战 tips。

> ## 现行硬规则（用户 2026-10-12 明令）
>
> 以 `AGENTS.md` / `CLAUDE.md` 的「RFC 开发与多 session 协作硬规则」为准：先完成 RFC 全部实现、接线及测试用例编写，再集中进行功能验证和实现门；禁止开发一小部分就反复验证。禁止向其他 session 发消息（包括协调、催办与代理转发）。允许完整保留并共同提交其他 session 的关联修改，仍须明确路径清单、核对共享 index、完整描述提交内容及实际贡献者；禁止回退、删除、覆盖或先撤后补他人代码。CI 失败先按日志、提交差异及依赖归因，自己的自己修，他人的等待其自行修复；偶发失败与两条 macOS 夜跑里用例失败的红例外，同一条失败 7 天内第二次出现由撞上它的 session 修（夜跑没分到机器的只登记）。不是自己引入的与查不清归属的，都登记到 `docs/audit-backlog.md`，查不清的另在当前会话说明依据不足。细则见那一节第 4 条的值守规则。
>
> 本文件下方与以上规则冲突的旧处方一律作废，事故事实保留；尤其不得再照做“先改一部分就跑门”“推送者包修所有红”“SendMessage 协调”或“回退含他人产出的提交”。失败路径只作定位线索，不能单凭路径或 RFC 前缀判定责任。候选内容未变时复用有效验证，不追着 HEAD 重跑全量门禁。

- **任务执行运行时只装配一次（RFC-388）**：两个数据库共用 `composeTaskExecutionProviderRuntime`；部署差异只经 `taskExecutionBinding.ts` 的进程级 / 会话级执行绑定与适配器的 `processConcurrencyScope` 输入。并发作用域必须保持配置热应用使用的同一个对象，进程绑定的 `legacyConnection` 保留隔离清理回执；不要再创建 provider 命名运行时、重复 DAG 协作 / 工作区参与者或测试活动表。

> ## ⚠️ 作废通知（2026-08-23，用户明令）：本文件多条 tips 的**处方**已失效
>
> `CLAUDE.md` §工作准则新增硬规则：**只在 `main` 上开发——不建分支、不用
> `git worktree`（开发用途）、不用 `git stash`，且本地 `main` 必须时刻与
> `origin/main` 同步、不得落后**。
>
> 本文件里凡是把「`git worktree add` 开一棵只含自己改动的干净树」「`git stash` /
> `git stash -u` / `stash push -- <path>`」写成**定式 / 首选做法**的段落（§测试 / CI
> 的隔离门禁、§git 多人协作的对照实验与「在别的 base 上做提交」、impl-gate 的
> `commit-tree` + 分离 worktree 跑法等），其**处方部分一律作废**，不得再照做。
>
> 这些条目**保留**的价值在于它们记录的**危害本身**——共享树上的红有三种来源
> （自己的改动 / 他人未提交的改动 / 正在被编辑的中间态）、门禁结果无法归因、
> 并发 diff 吞掉 review——这些依然真实。**替代处置**（在主树上做）：
>
> - **要判「这条红是不是我的」**：不要造隔离树。先按 exact SHA 查 `origin/main` 上
>   该守卫的既有 CI 结果确认它本来是绿的，再在主树上**单跑那几个守卫测试**拿到确切
>   失败断言与其点名的路径；失败集合里指向他人路径 / 他人 RFC 命名空间的，不是你的。
> - **要在干净基线上验证**：把改动提交上去，让 **CI** 在干净 checkout 上跑——CI 绿是
>   最省事也最权威的证据（本仓 CI 只在 `push to main` 触发，而我们本来就直推 main）。
> - **要限定门检视的范围**：按路径告诉执行检视的 subagent 只看自己改过的文件，读 findings 时剔除
>   指向他人路径的条目。
> - **要避免误提交别人的东西**：按路径精确 `git add <file>`，提交前
>   `git diff HEAD -- <file>` 逐 hunk 认领；**绝不**用 stash 去「隔离」别人的改动
>   （历史上已实测吞掉过对方 261 行）。
>
> 判据很简单：**读到本文件任何一条让你 `git worktree add` 或 `git stash` 的建议，
> 一律不执行**。产品自身的 worktree 能力（任务隔离 `~/.agent-workflow/worktrees/`、
> git wrapper 快照）不在此列——那是被开发的功能，与开发流程无关。

> ## ⚠️ 作废通知（2026-08-24，用户明令）：`gate:local` 不再是提交前置条件
>
> `CLAUDE.md` §Test-with-every-change 的「运行门槛」已改为：**本地不跑门禁，直接提交，让 GitHub
> Actions 跑**。原因是本仓多 session 并发共用一棵工作树，本地全量门禁 8–10 分钟、吃满 CPU、还带
> 跨 worktree 单实例锁，互相挤占把提交吞吐压到极低。
>
> 因此本文件下面凡是把「push 前跑一遍 `gate:local` / 跑到全绿再推 / 先 `git add -N` 再跑门禁 /
> 推之前补跑 `RUN_GIT_NETWORK=1 …`」写成**定式**的段落，其**处方部分作废**——不必为了推代码去跑它们。
> `git add -N` 还另有害处：它把 intent-to-add 条目写进**共享 index**（2026-11-13 RFC-492 为看搬迁后的 rename diff 用了一次，
> 38 个空条目进了别人也在用的 index，随即在共享发布锁下 `git reset -q -- <目录>` 撤回）。要看搬迁前后的差异，用
> `git show HEAD:<旧路径>` 与工作树文件对比，或在导出仓库里看。
>
> 这些条目**保留**的价值在于它们记录的**失败模式**依然真实，只是暴露点从「本地门禁」挪到了 CI：
> `git ls-files` 型守卫看不见 untracked 文件、e2e / gitleaks / system-mock / `RUN_GIT_NETWORK`
> 用例本来就不在本地覆盖面内、贴着 5s 超时的用例在负载下假红、`| tail` 吞掉退出码……**读它们的正确
> 姿势是「CI 红成这样时，多半是这个原因」**，而不是「所以我推之前要先在本地跑一遍」。
>
> **push 后按确切 SHA 跟踪并归因**：本 session 引入的问题自己修；其他 session 引入的问题保留证据并等待其自行修复，不代改、不发消息、不回退对方代码。偶发失败与两条 macOS 夜跑里用例失败的红例外：登记之后，同一条失败 7 天内第二次出现由撞上它的 session 修；夜跑没分到机器的只登记（`CLAUDE.md` 文首第 4 条的值守规则）。共同提交不会把他人的缺陷自动变成本 session 的修复任务。`bun run gate:local` / `bun run test:backend:serial` 仍是集中验证阶段复现本人 CI 问题、排查顺序依赖的诊断入口，不得借此提前或反复验证半成品。

## 会话装配的运行对象与实时配置（RFC-381）

MR 源终止必须使用该 provider 会话的 `taskExecutionProvider.executionModule.runtimeRegistry`，否则 PostgreSQL 的私有驱动无法立即收到停机请求。工作区收尾用同一会话的 `finalizeClaimedWorkspace`，交给 MR worker 的包装只记 warn、不抛出；失败保留认领，由维护恢复重试，不能让已经终止的 MR 无限重试并挡住同流后续事件。融合栈共享后也不能共享启动配置快照：SQLite 的 `startDeps.launchConfiguration` 与融合路由用 `taskLaunchConfiguration.continuationQueries`，PostgreSQL 每次启动用 `taskLaunchConfiguration.start()` 投影完整 `runConfiguration`，包括子 Agent 实时捕获、合并 Agent 与并发池设置。事件中心初始化与 MR 启停仍由生命周期步骤负责，bundle 构造不得执行 SQL 或启动定时器。

## 会话任务协调器与续跑配置（RFC-382）

会话级任务协调器与实时 `runConfiguration()` 只在 `bootstrap/daemonModules/taskExecution.ts` 构造；HTTP、MCP、集成触发、宿主任务与根续跑复用该会话产物。续跑必须经 `runtimeConfigOpts` 投影（直接展开启动配置会丢提交推送与合并 Agent 设置），并携带记忆提炼入队器。会话引擎异常必须交给失败上报，置任务为 failed 并终结对应意图，不能只记日志。每次调用的旧协调器及房间续跑仍由后继 RFC-385 处理。

## 跨 context 依赖走 consumer 自有端口；别拿 `services/` 消门（RFC-399）

context 值级 DAG 与 `platform` 不 import `modules` 已由结构门锁死（`rfc376-structural-guards`）。
需要另一个 context 不在 RFC-294 design §3.1 DAG 上的能力时，形状固定：

- 合同放 consumer 的 `application/ports/`，由 consumer 的 `composition/required-ports.ts` `export type` 转出；provider 在
  `application/adapters/<consumer>-adapter.ts` 只 `import type` 这个合同并实现；bootstrap（`crossContextClosure.ts`、
  `daemonModules/*`）构造后注入，测试构造入口同样显式注入，不留「没传就静态 import provider」的默认分支。这一对模块第一次出现时，同批登记进
  RFC-294 design §3.1 的虚线与 `rfc294Target.ts` 的 `REQUIRED_CONTEXT_EDGES`（只到模块对，不写端口名；图、常量、代码三者相等，
  `rfc294-design-parity` 与 `rfc294-review-offered-edge-dag` 核对）。
- 常量、纯函数放错 owner 就迁到真正的 owner；两个 context 都要用、谁也不能依赖谁时进 `@agent-workflow/shared` 或 `platform/`。
- **经 required-ports 交出的合同用中立的名字**（RFC-609 集中验证查出）：指定 adapter 在 application 层，`rfc349-provider-cutover` 不许
  application / domain / engine / public 按名字取带 `Sqlite` / `Postgresql` 的符号。把 infrastructure 里的 `PostgresqlXxx` 合同挪进端口、
  交给别的 context 实现时，参数是中立类型（如 `PersistenceTx`）就去掉引擎前缀；实现工厂留在 infrastructure 的引擎命名文件里，名字可以带
  前缀。`tsc`、eslint 与跨 context 文件对的门都看不出这一条。
- 要按模块分派的 platform 机制（例如维护作业）：处理器放回 owner 模块，bootstrap 只装「键 → 处理器」表，platform 只按键调用。
- 不算修好的做法：改走 `@/services/*` 的 `export *` facade（门不数 `services/`，依赖还在——RFC-399 实测经 `services/` 绕行的
  越界 context 对仍有 18 对）、写一份同形的本地类型、在原位置留转导出、把 import 改成 `import type` 却仍在用对方的值。
- 模块文件搬家或改依赖时，`architecture/guard-manifest.json`、`architecture/commons-manifest.json`、RFC-395 横向表引用债务
  （`tests/fixtures/rfc395-horizontal-table-ownership-debt.json`）与 `rfc294-review-offered-edge-dag` 的例外清单都按文件路径钉死，要同批
  改。RFC-317 的 R1 / R2（模块之外取模块内部、模块内层取旧的横向层）已经清零且没有账本可加：原来藏在 platform / composition 里的依赖
  搬进模块 `application/` 后会在 R2 里现形，改成由 bootstrap 注入。
- **不要给“以后再清”的发现建带 `文件:行号` 锚点的账本**（2026-12-23 退役 `commons-debt.json` 时量到）：RFC-317 把 79 条小问题这样
  登记了四个月，没有任何用例校验锚点与内容，结果 431 个锚点里 152 个指向已不存在的文件、9 条早已消失还写着没修、3 条从来就不成立。
  要么当时修掉，要么写成一段带日期的复核（位置写 `文件#符号`），用到时重新核对。
- 账本按 ratchet 清零时，先查钉「剩余债务落在哪」的用例：形如 `expect(layers).toEqual(['application'])` 的断言把「债务非空」也一并钉了，
  销掉最后一条当场就红（2026-11-07 RFC-465 把 `R2` 清零时 `rfc317-module-boundary` 实撞，集中验证才查出）。这类不变量写成「指定范围
  之外为空」（例如 `filter((layer) => layer !== 'application')` 等于 `[]`）：债务还在时约束不变，清零后照样成立。
- **复制品换成 owner 的能力时，先比对返回形状**（RFC-487 实现门自审查出）：memory 删掉自己复制的蒸馏运行时解析器，改由 bootstrap
  绑定 runtime-management 的 `resolveInternalAgentRuntime`。后者返回全量运行时档案（`variant`、`temperature`、`steps`、`extraArgs`
  等），memory 下游的 `bindRuntime` 又按固定字段表转发；直接接上，蒸馏运行就会带上已登记运行时的参数。`tsc` 看不出（超集可以赋给
  子集类型），既有用例也不碰这些字段。在 consumer 自己的边界把结果投影回端口声明的字段，再用一条超集输入的用例钉住投影。
- **把装配的选择挪到上层时，别绕过原调用点经手的工厂**（RFC-488 实现门自审查出）：CrewStation 的 MCP 诊断装配原来在内部按测试夹具
  退回本机装配。第一版把这个选择挪到观测模块、直接调本机装配；但 unstarted 阶段观测模块拿到的是 scope 的 `createMcpRuntimeTests`，它
  组装本机装配之外还把实例登记给 scope，应用释放时一并释放。直接调就漏了登记，`tsc` 与既有用例都看不出（两者签名相同）。选择放在
  按阶段选装配的地方（`daemonApplication.ts`），只在守护进程阶段生效；挪之前先看原调用点在各阶段实际拿到的是谁。
- **在 `bootstrap/` 下新建装配文件，同批登记进 census 的 `BOOTSTRAP_FILES`**（RFC-489 首批实撞）：`tests/architecture/census.ts`
  的 `BOOTSTRAP_FILES` 是允许 import 模块 composition 的 bootstrap 文件清单，不在清单里的文件取各模块 composition 的边全记进 `R1`
  「legacy → module composition」。新建的 `bootstrap/runFamilyProviders.ts` 没登记，`rfc317-module-boundary` 多出 17 条边；`tsc`、
  eslint 与本 RFC 自己的用例都看不出。

## 被 import 的模块不要写 top-level await：Bun 1.4.3 打包器会漏输出 `__promiseAll`（2026-10-31 RFC-400 实撞）

- 一个模块里只要有 top-level await，它和所有静态值 import 它的模块就都会变成异步 ES 模块。即使这个 await 写在
  `if (import.meta.main) { process.exit(await main()) }` 里、打包时被折叠成 `if (false) {}`，也一样。
- Bun 1.4.3 打包时，如果入口块顶层的某个模块要同时等两个异步模块初始化，会生成 `await __promiseAll([...])`。在部分构建形态下
  （例如两入口的 `--compile` 测试构建）不会输出这个 helper，产物一加载就报 `ReferenceError: __promiseAll is not defined`。
  源码模式的 `bun test` 不经过打包，看不出问题，只有跑编译产物的用例会红。
- RFC-400 删除旧桥 `services/humanGateComposition.ts` 后，维护 worker 的依赖图换了形状，`rfc370-maintenance-worker-real-effects`
  的编译版用例从此超时：worker 线程加载失败，supervisor 一个事件都不报。异步链的唯一源头是 managed-process launcher 的
  `process.exit(await …)` 入口块。
- 规矩：入口块的 top-level await 要原样保留，把它挪进一个没有任何模块 import 的纯入口文件（本次是
  `platform/execution/local/managedProcessLauncherEntry.ts`），库文件里不留入口块。**不要**改成不 await 的 promise 链：
  launcher 在 Windows 上靠这个 await 保持存活，第一版修法这么改了，launcher 在等激活帧时以 0 提前退出，Windows 的 launcher 用例与
  e2e 全红（macOS 本机全绿，看不出来）。守卫 `rfc400-top-level-await-guard` 锁定「带 top-level await 的模块只能被二进制入口 import」。
- 排查：编译产物里的 worker 或子进程「静默不动」时，在探针里给 `new Worker(...)` 挂 `error` 监听，拿到真实异常；用
  `Bun.build({ outdir })` 打出产物后 grep `__esm(async`，能看出哪些模块变成了异步。

## 改共享 schema 前，先查它有没有被印进**不可变内置资源**的文本（RFC-490 实撞，2026-11-12）

- 图研发的内置代理把输出 schema 原样印在提示词里：`graphOutputInstructions` 取 `toInputJsonSchema(graphToolResultSchema(item))`
  拼进 `bodyMd`（`development-automation/application/graph-development/builtinResources.ts`）。内置代理一经发布不可变，启动时
  `builtinCatalog` 把已安装副本的 `bodyMd` 与当前生成的文本逐字节比对，不一致就抛 `graph-builtin-agent-content-conflict` 并中止启动。
- 所以给 shared 里某个 schema 加一个枚举取值、加一个字段，只要它在 `GraphDesignDocumentSchema` 的闭包里，就会改写已发布的提示词：
  代码没人碰过内置代理，tsc / lint / 单测全绿，但装过上一版的实例升级后起不来。RFC-490 给 `ClarifyDecisionSchema.status` 加了两个取值，
  设计门与作者都判成「图研发只透传，无影响」，是写实现的子代理读到 `builtinCatalog` 才发现的。
- 判法：改 shared schema 前 grep 它的名字在 `packages/shared/src/schemas/graphDesign.ts` 与 `toInputJsonSchema(` 调用点的闭包里出不出现。
  `packages/backend/tests/rfc490-published-graph-prompts.test.ts` 锁了四个内置代理提示词的 sha256（取自 v0.19.3 的干净导出）；它红了
  **不要改摘要**，那正是「已安装实例会起不来」的信号。
- 修法二选一：让印进提示词的文本保持已发布的样子、校验照常放宽（RFC-490 的做法，两者只差那处枚举，用例断言了这一点）；或者发布新的
  不可变版本并保留旧版本可解析（实现代理 v2 的做法，`3f487ddda`）。按请求现拼的提示词（`viewPlanning.ts` 的辅助提示词）不在此列。

## 渲染函数返回的元素带 `key` 时，别让它和另一个同样以该值为 `key` 的元素做兄弟（RFC-490 实撞，2026-11-12）

- 脑图面板里 `props.renderQuestion(question, index)` 返回的是路由给的 `<div key={q.id}>`，紧挨着又放了一个
  `<DecisionDetails key={question.id}>`（为了切题时重置它的本地状态）。两个兄弟 `key` 相同，React 只在控制台告警，行为未定义：
  实际表现是**切到下一题后，上一题的表单留在页面上**，两个表单同时可见、可操作。
- tsc、eslint 都不报；是集中验证里 `getByLabelText` 报 `Found multiple elements` 才暴露的（三个用例文件同时红）。
- 规矩：渲染函数 / 插槽的产物放进自己的父元素里（一个无 `key` 的包裹元素即可），不要和本组件里带 `key` 的元素共用一个子列表。
  回归用例断言「切换题目后面板里只有一个 `.clarify-question`」（`rfc490-question-pane.test.tsx`）。

## 共享工作树里有别人的在制改动时，把「HEAD + 本次路径」导出到临时目录再做集中验证（2026-11-12，RFC-490）

- 本仓禁用开发用 worktree / stash，而多个会话共用一棵树：集中验证那一刻树里可能躺着别人上百个文件的在制改动，测试红了无法归因。
- 做法（不动任何 ref、分支、stash，也不碰共享 index）：用私有 index（`GIT_INDEX_FILE` 指向临时文件）`read-tree HEAD`，把本次路径逐个
  `hash-object -w` + `update-index --cacheinfo` 写进去，`write-tree` → `commit-tree` 得到一个不挂在任何 ref 上的提交，再
  `git archive <commit> | tar -x -C <临时目录>`、`bun install --frozen-lockfile`。得到的就是「只提交这些路径会长什么样」，
  e2e 二进制也从这里构建（与「e2e 用共享工作树的构建验绿，等于没验」同一道理）。
- 导出目录里**没有 `.git`**：依赖 git 的用例在那里必红，与改动无关，要回仓库里单独跑——`rfc064-source-grep-guards`（`git grep`）、
  `rfc321` 的发布账本（要可达历史）。别把这两类红算到候选头上，也别因此改用例。
- 回仓库里跑这些守卫时，候选里**新增的未追踪文件**对 `git ls-files` 型守卫仍不可见。给测试进程带上同一个私有 index 即可
  （`GIT_INDEX_FILE=<临时 index> bun test --isolate <守卫文件…>`）：守卫列出的就是「HEAD + 本次路径」，共享 index 一个字节不动
  （2026-12-03，RFC-636：新增的 e2e 规格与前端用例文件就是这样过的分片与分区守卫）。只对扫描仓库树的守卫这样跑——会自己
  `git init` 临时仓库的用例带着这个变量会写坏那份私有 index。
- 提交前逐个 `cmp` 工作树与导出里的本次路径，确认验过的就是要提交的；`STATE.md`、`docs/*.md` 这类别人也有未提交改动的共享文件，
  用「HEAD 的内容 + 自己的改动行」另备一份提交（同样经私有 index），工作树里那份照常就地改，别人的行不进提交也不丢。
  **源码文件同理**（RFC-617 实撞，2026-11-26）：验证之后，并行 RFC 往本次路径里的 `employeeTypePackage.ts` 加了引用它尚未提交文件的导出；
  照工作树提交就会把半截改动带上 main。比对发现不同时，按「`origin/main` 上的该文件 + 本次改动行」提交（在发布锁里现取，避免基于旧头覆盖别人刚提交的内容）。
- **守卫登记表没有行数这一列了**（RFC-735）：`lines` 与 `classified` 没有读者，已删。每行只剩普查算得出的四格（`corpusScanner` / `minCorpusFiles` /
  `assertsAbsence` / `negativeFixture`）、`mechanism`、`runner` 与 `keep`。工作树的清单里有别人的条目时，仍按「`origin/main` 上的清单 + 本次的条目」
  经私有 index 提交，别人的条目原样不动；`counts.json` 等共享账本同理。
- **导出目录与自写脚本放在 `/tmp`（含 `/private/tmp` 下的会话 scratchpad）里，3 天没改就会被系统删掉**（2026-11-14、11-15 两次实撞，RFC-496）：
  `/usr/libexec/tmp_cleaner`（launchd `com.apple.tmp_cleaner`，`StartCalendarInterval` 每天 0 点）对 `/tmp` 执行
  `find … -type f -atime +3 -mtime +3 -ctime +3 -delete`，再删 3 天未改的空目录；本机读文件不更新 atime，实际只看修改与状态变更时间。
  `git archive` 解出的文件 mtime 是**提交时间**、不是解包时间：复用了四天的导出目录在同一分钟里丢了自建 git 的 `.git/HEAD`、`config` 与所有
  没再同步过的文件（`proposal/` 成了空目录），`git` 报 `not a git repository`；次日又删掉了连用了四天、创建后没再改过的跑测脚本与发布脚本。跨天再用
  之前先 `git status` / 比对一遍，坏了就重新导出；解包时加 `tar -m` 让文件取当前时间；长期要用的脚本隔两天 `touch` 一次。删除之前跑出的
  结果仍然有效（看导出里最后一次同步的时间），之后的不能用。
- **复用旧导出时，`git archive | tar -x` 不会删掉上游已删的文件**（2026-11-23 实撞，RFC-551）：对照导出从 RFC-550 之前的基准刷新到
  RFC-550 的提交后，RFC-550 删掉的三个 public 文件还留在导出里，对照的架构报告把它们的符号重新算成未消费（17 → 25）、不可达文件 15 → 18，
  候选与对照的差就失真了。刷新时先删掉导出里已跟踪、而 HEAD 树里没有的文件（`git ls-files` 对 `git ls-tree -r HEAD --name-only`），或者
  每次都导出到新目录；比对计数前看一眼对照里有没有本应不在的文件。
- **读“已提交源码”的用例在主树里验不到本次改动**（2026-11-23 实撞，RFC-551）：`rfc376-report` 用 `git show HEAD:…` 生成报告，主树里跑
  时 HEAD 还是改动之前的提交，于是 RFC-551 把未消费符号清到 0 之后，它的“未消费段非空”校验只在推送后的 CI 上红（实现提交的后端 1/44
  分片）。这类用例要在候选导出里跑——导出用本地提交固化了候选内容，HEAD 就是候选；或者推送前先按“候选提交”的状态推演它读到的值。

## 新增持久化表与新增页面时会碰到的守卫，以及它们各自的真实判据（RFC-616，2026-11-26）

一次交付里连撞的十几处，都不是功能缺陷，是“守卫看的东西和你以为的不一样”。按动手的先后列：

- **库里仍是一个版本只记一处改动，多处改动交给命令去拆（RFC-745）。** 同一个 RFC 要加几张表、几列，就在声明里一次写完，跑
  `bun run scripts/schema-history.ts --append-batch <名字前缀>`：它推出改动、排好次序、起好名字，每处写成一个版本，内容与逐处 `--append` 写出的相同。
  先加 `--dry-run` 可以只看清单，不写文件。它只收四种“只增加”的改动：加表、加列、加非唯一索引、改表的归属。
  - 批里混了不能拆的改动（改已有列、唯一索引、加外键……），整批拒绝，不写文件，报错逐处写明怎么办。要单独 `--append` 的那几处，先从声明里拿掉（连同依赖它们的），
    用 `--append-batch` 把其余的出完，再一处一处放回来，各跑一次 `--append`。不要反过来先出它们：被拒绝的那一处可能用到同一批里的新表或新列；
    而且 `--append` 一次只认一处，别的改动还在时报 `ambiguous-diff`。
  - **写到一半被杀，怎样清理。** 再跑会报 `append-in-progress`：历史目录旁边的 `packages/backend/db/schema-history/.epoch2.append-staging` 还在，要么另一次运行没完，要么上一次被杀了；
    `--append` 与 `--baseline` 也会这样拒绝。先确认没有别的运行，再跑 `--check`：通过，说明版本文件都已写好，只删这个临时目录；
    不通过（`registry-head-mismatch` 或 `artifact-missing`），删掉 `git status` 里这次新出现的版本文件和临时目录，再重跑。
  - **报 `history-changed`：这一次推导的时候，另一次运行写完了。** 它一个文件都没写，也没有残留，重跑就好。
- **追加之后还要补的东西，命令不代做**（批量命令写完会列出来，带完整路径）。四个 PostgreSQL 大版本的目录用
  `--catalog --postgresql-url-env <变量名>` 逐个生成（已存在的会被复核）；生成出的 `*.contract.json` 要过 prettier（格式门覆盖
  `packages/**/*.json`，摘要不受影响）。同一笔还要带下面这些。没有写全路径的都在 `packages/backend/tests/` 下；名册指 `packages/backend/src/bootstrap/targetSchemaRoster.json`：
  - 每一版：`fixtures/release-upgrade/seeds/epoch2/NNNN.json`。
  - 加表：名册里一条，`fixtures/release-upgrade/mapping-oracle.json` 里一条（漏了它没有用例会红），`backup.test.ts` 与 `rfc349-postgresql-provider-backup.test.ts` 里的 `activeTableCount`。
  - 加列、加索引、改归属：在 `rfc401-epoch2-history-bridge.test.ts` 的第一条用例里登记那处改动。
  - 给名册里 `sources` 不空的表（epoch 1 就有数据的）加列：在转换旧行的那条规则里写上新列的值；不写会怎样、写在哪里，见“RFC-374：NodeRun 的 seq、种子夹具与 V8 加列”一节里“加列的表如果也由……”那一段。
    同一个值再写进映射预言：`fixtures/release-upgrade/mapping-oracle.json` 里这张表的一条 projection，加上 `helpers/releaseUpgrade/projections.ts` 里对它的核对，例子是 `memories`（漏了这两样没有用例会红）。
    表在 `fixtures/rfc395-column-destinations.json` 的 `targetColumns` 里的，那里也要写上。
  - 给名册标成 `"definition": "reused"` 的表加列或加索引：改标 `target`，把这张表原来的每一列写进 `packages/backend/src/bootstrap/targetColumnDestinations.json`，
    改 `rfc395-v2-generic-copy.test.ts` 里 `reused` 的表数，再在 `architecture/rfc395-v1-frozen-source.test.ts` 里定下它的处置（那里只认 `reused` 的表是 `preserved`）。
  - 改归属：名册里这张表的 `owner`，`design/RFC-395-database-target-schema-rebuild/table-mapping.md` 里有这张表的也改；名册标成 `reused` 的，还有 `rfc395-r1-target-contract.test.ts` 的 `ownerCorrections`。

  每多一个 epoch-2 版本，`rfc401-epoch2-history-bridge` 的整链用例在 CI 上多约 0.4 秒（13 个版本 2.8 秒，15 个版本 3.5 秒，上限 5 秒）。
- **不是“只增加”的版本，会让旧程序打不开升级过的库。** “只增加”指加表、加列、加非唯一索引、改表的归属；加唯一索引、改已有列、改检查约束、加外键、退役表、
  改安装数据、做数据变换都不是。引入这样的版本，推送后的 CI 会红（`rfc744-history-with-major.test.ts` 与 `rfc745-direct-open-successors.test.ts`），发布门与夜跑也会红，
  SQLite 与 PostgreSQL 都是。先在那份 RFC 的能力影响清单里写明“从哪个版本起不能直接换回”，经用户确认，再把用例、发布门（`scripts/release-upgrade/verify.ts`）和手册
  （`docs/release-upgrade-rollback.md` §3f、`docs/disaster-recovery.md` §1.3）一起改（RFC-744、RFC-745）。
- **新表的外键要写明父行删除时怎么办：`onDelete: 'cascade'`，或 `'set null'` 且那几列都可空。** 缺省是 `no action`：换回去的旧程序不认识新表，新表里有子行时它删不掉那条父行，
  启动检查与发布门都看不出来，只有 `rfc745-direct-open-successors.test.ts` 会红（RFC-745）。
- **枚举列别再手写一份 CHECK。** `c.enum(...)` 已经生成取值约束；旁边再写同义的 `checks: [...]`，表上就有两条一样的约束。同模块旧表上的
  显式 CHECK 是历史转换留下的，不是范式。
- **模块根的 `composition.ts` 不转出表结构**（RFC-733；`rfc395-explicit-schema-contributions` 拒绝）：新表从 `composition/schema.ts` 导出，由
  `bootstrap/persistenceSchema.ts` 登记。
- **读 `node_runs` 不能在 SQL 里按排位列排序**（`rfc395-run-selection-boundary`，账本只减不增）：取 `seq` 出来在内存里按（任务、`seq`）排。
  工作组配置只能经 `task-execution/infrastructure/taskWorkgroupConfig.ts` 的读取器取（`rfc395-task-definition-boundary`）。
- **task-execution 源码里不能出现文本 `.nodeIds`**（`rfc339-wrapper-runtime-cutover` 是文本判据）：过滤条件里要用它时解构成别的名字。
- **PostgreSQL 执行面上，可空列的排序要写明 NULL 的位置**（`rfc349-null-ordering-parity`）：用 `engineOf(db).ascNullsFirst(...)` /
  `descNullsLast(...)`；确实不可能为 NULL 的，在该用例的 `PROVABLY_NULL_FREE` 里写出理由。
- **`route-error-code-coverage` 的语料是 git 已跟踪的测试文件。** 新错误码由一个还没提交的新用例文件点名时，本地这条守卫是红的，
  提交之后才绿——红的原因是“文件未跟踪”，不是没写用例。别为了让它本地变绿去改别的用例。
- **`rfc305-architecture-lock` 列的是 identity-access 的全部消费方。** 装配根多读一个它的 composition 入口，就要在清单里加一行并写明用途。
- **前端三条棘轮**：运行时设置的 CSS 变量要带回退值（`var(--x, 0)`，`theme-css-ratchet`）；每个静态 `className` 都要有对应的 CSS 规则
  （`rfc317-dead-class-invariants`）；每个 `<TabBar>` 的调用点都要在 `tab-callsite-contract` 里归类。
- **按类名在 `styles.css` 里截取一段来断言的用例，会被改名悄悄放空。** `css.indexOf('.某类名')` 返回 -1 时 `slice(0, -1)` 取到的是整份文件的余下部分，
  断言对象就变了。这类用例先断言锚点存在。
- **兄弟组件互相 import 会成值环**（`repo-value-scc`）：两个组件都要用的纯函数放进叶子模块（本次是把 `viewOfHintTarget` 挪进 `processSearch.ts`）。
- **i18next 把 `:` 当命名空间分隔符。** 由标识拼出的键里有冒号（`system:repo-prep`）时要先换掉，否则整段被当成另一个命名空间、静默回落到键名。
- **图表配色验证只看填充色，不看印在填充色上的字。** “调色板通过了色觉校验”不等于白字在橙、绿、蓝上够对比度（实测 2.5:1 到 4.1:1）。
  每个 `--viz-*` 与它的 `-ink` 逐对算对比度，写成用例（`rfc616-chart-primitives`）。暗色主题的色阶是“越亮越高”，文案别写“颜色越深数值越高”。
- **应用在 `.content` 里滚动，不在文档上滚动。** e2e 里量 `document.documentElement.scrollWidth - innerWidth` 永远是 0，量不出横向溢出；
  要量 `.content` 的 `scrollWidth - clientWidth`（`e2e/intent-builder.spec.ts` 的做法），并且在取不到元素时让探针失败而不是返回 0。
- **“内容区没有横向溢出”不等于窄屏可用，这一类只有看截图才看得出来。** 本次三处都通过了溢出断言：固定最小宽度的图放在自己的横向滚动容器里，
  页面不溢出，但最新的数据点和它的标签在可见区域之外；十来列的自动布局表格把中文名称列挤成一字一行（数字列都不折行，中文在任意两字之间
  都能断行，所以不溢出、只变成竖排）——给名称列最小宽度，让表在 `TableViewport` 里横向滚动，短标签列用 `.data-table__nowrap`；
  `PageHeader` 的 `back` 槽位在一个纵向 flex 容器里，直接传 `<button className="btn …">` 会被拉满整行、文字居中——传链接，
  或包一层 `.page__heading-back`。
- **时间范围按整分钟取整时，“刷新”只挪锚点等于什么都没读。** 查询键里是取整后的起止时间，同一分钟内再点刷新键不变，React Query 不会重取。
  手动刷新的页面要显式 `invalidateQueries`；键里不含时间范围的详情查询更是从不会被挪锚点带动。
- **e2e 的运行时替身只应答带输出信封的提示词。** 自由文本的系统 Agent（没有信封 nonce）在每种替身模式下都以 3 退出，所以“让模型归纳文本”这类功能
  在 e2e 里只能走“没有可分析的文本”分支；`URL.pathname` 不解码 `%40`，按路径匹配路由时要用编码后的写法。
- **本机 `tsc --noEmit` 要给 8 GB 堆**（`NODE_OPTIONS=--max-old-space-size=8192`，与夜间那条一样；2026-12-28 量到后端包要 6.9 GB，从前写的 6 GB 已经不够），否则在后端包上内存溢出，溢出的输出看起来像一堆类型错误之前的崩溃栈。

## 把两套读模型并成一套、按工作包并行实现时碰到的事（RFC-630，2026-11-28）

一次交付里的经验，按“动手的先后”列。前半是做法，后半是集中验证与实现门才照出来的问题。

- **并行的工作包先冻结合同，接缝由主会话自己写。** 共享定义（请求的 zod、响应的类型、指标的定义函数）与后端用例的接口文件先定稿，
  各工作包只照着它写、不许改；两个工作包都要碰的那一层薄接缝（谁调谁、参数叫什么）由主会话先写好。十个工作包合起来，三个包的
  类型检查一共只出了个位数的错。反过来，合同里漏一个字段，会在好几个工作包里各自长出一份临时的绕法。
- **新旧两套读模型的对账：导出旧提交，各自直接构造用例对象，读同一份库的副本。** `git archive <改动前的提交> | tar -x -C <临时目录>` 加
  `bun install --frozen-lockfile`（这不是 worktree）；新旧各写一个脚本，用各自的装配函数构造用例，读同一个 SQLite 副本，“现在”用同一个
  固定时刻，把结果存成 JSON 再逐项比。差异要么对得上方案里“数字会变的地方”，要么是缺陷；本次还比出一处方案没列的变化，补进了方案。
  对账脚本只比“两边都有的行”时，新一侧多出来的行不会报——比的时候把两边的行集合也比一下。
- **性能用例断言伸缩比，不断言墙钟。** 2,000 个单元的夹具上，“四分之一的时间窗”与“整个时间窗”各量几次取最小值，断言后者不超过前者的 8 倍
  （线性是 4 倍，平方是 16 倍）；验收的墙钟预算只在 `AW_PERF_STRICT=1` 时断言，实测数字写进交付计划。共享 runner 上的墙钟断言测的是
  “机器此刻忙不忙”。
- **TanStack Router 的搜索参数类型用 `type` 别名，不用 `interface`。** `validateSearch` 的返回值要能赋给 `Record<string, unknown>`，
  接口没有隐式的索引签名，报错落在离定义很远的 `createRoute` 上。
- **文件名里带 `guard` / `lock` / `ratchet` 等词的新用例，同一笔里要带三样东西**：语料规模的断言（`expect(文件数组.length).toBeGreaterThanOrEqual(N)`）、
  把伪造的源码喂给“扫描用的同一份判据”的自证用例（判据要提到模块顶层，内联在 `test` 里喂不进去）、`architecture/guard-manifest.json` 里的
  一条（`corpusScanner` / `minCorpusFiles` / `assertsAbsence` / `negativeFixture` 四格要等于 `tests/architecture/census.ts` 从源码里检测出的值；
  拿不准就写十几行脚本，对全部守卫调 `isCorpusScanner` / `corpusFloor` / `assertsAbsence` / `negativeFixtureAssertions` 与台账逐条比）。
  这几条守卫在后端的用例里，前端自己的用例全绿也发现不了。
- **读扫描清单的守卫只认字面写法。** `rfc319-ui-sweep-coverage` 从 `page.goto(\`${daemon.baseUrl}/路径…\`)` 里读“无障碍规格扫了哪些页”；
  把路径放进变量（`/observability${scope.query}`）之后页面照样在扫，守卫却读不出来，报“这一页没人扫”。路径写在模板字面里，变量只放查询串。
- **任务状态的集合不能手抄。** `['pending', 'running', 'awaiting_review', 'awaiting_human']` 这样的字面数组会被 `rfc317-lifecycle-status-sets`
  认出来（它等于“可取消”的集合），要改用 `CANCELABLE_TASK_STATUSES`。
- **`bun run lint:promises` 在本机默认的 4 GB 堆上内存溢出**（退出码 134，SIGABRT，输出是一段 V8 的栈，不是 lint 报告）。CI 给的是
  `NODE_OPTIONS=--max-old-space-size=6144`，本机照这个数跑。它需要的堆在 4.6 GB 到 5.4 GB 之间，离 CI 的上限还有余量但不大，
  后端源码再涨时先看这一条。
- **本机全量后端在四个分片满载时，正文要跑 3 秒多的用例会超过默认的 5 秒。** 归因的办法是单独跑那个文件：通过、且 CI 记录的时长与改动前相同，
  就不是本次改动的问题，不要去改别人的用例。
- **看页面要看截图，而且要把视口拉到内容的高度。** 应用在内部容器里滚动，Playwright 的 `fullPage` 只截到一屏；先量出滚动容器的 `scrollHeight`，
  把视口设成那个高度再截。这一步照出来的都不是用例会报的问题：六位小数的金额在窄卡片里折成两行、一天一根的柱图在卡片里横向滚动且默认停在
  最早一天、十一列的表把能力名每两个字折一行、`.stack--sm` 的间距被后面同权重的 `margin: 0` 抵消（用 `:where()` 把重置的权重降到 0）。
- **“刷新只挪锚点”的第二种形态。** 上一条经验说的是时间范围取整后键不变；这次是自定义范围已经结束时，窗口 `[from, min(to, 锚点))` 根本不随锚点变，
  键也就不变。凡是“键由时间窗决定”的查询，刷新都要显式失效；页头的“数据截至”显示响应里的时刻，不显示锚点。
- **关于“写入方怎么记”的判断要去读写入点。** 实现时认定“提交推送与合并冲突解决的调用不带系统类别”，据此少提供了一张卡，还把这个说法写进了
  方案、计划和三处注释；实现门去读了 `taskAgentRun.ts` 的写入点，前提不成立。读模型里凡是“这类数据没有某个字段，所以要绕一下”的分支，
  落笔之前先看写入的那一行。
- **调用表与汇总要按同一条规则认“这次调用在哪个环节”。** 汇总把没有节点执行的系统调用放到“其它系统工作”上，调用表却只按节点执行去找，
  于是点进那一行，上面的数字是 N 次、下面的表是空的。“表的总数等于汇总的次数”这条断言要对每一种“只看”都写，包括平台自己的环节。
- **e2e 里用 `page.route` 替换的回答，要按请求的参数回填时间窗。** 页面只认“为它所问的时间窗算出来的回答”（不然换时间范围时，旧范围的数字会留在新范围的说明下面）；用例里预先算好 `from`/`to` 的假回答从此永远不被采用，页面停在“正在计算…”，断言报的却是某个控件找不到。回填 `new URL(route.request().url()).searchParams` 里的 `from`/`to`，与真实服务一致。
- **e2e 里新建、并且要以它的身份起任务的账号，创建时就要给邮箱。** 任务的 git 提交身份取自创建者账号，缺邮箱时 `/api/tasks` 回 422 `git-identity-email-missing`（`identity-access/application/queries/getUserGitCommitIdentity.ts`）。
- **句子里的链接要有下划线。** 公共的 `.link` 只在悬停时加下划线；放在 `.muted` 的句子里，链接色与周围文字的对比只有 1.08:1，axe 的 `link-in-text-block` 判为 serious。观测页给这类句子里的 `.link` 加了常驻下划线；别的页面在句子里放链接时同样处理。

后面两条是推送后 CI 才照出来的（`792d8d791` → `854cff3b2` → `8faa4149d`）。

- **改界面上的叫法，要在全部 e2e 规格里搜旧文案。** 本 RFC 把执行次序的 “Initial” 改成 “First execution”；`e2e/main.spec.ts` 里一条旧的节点抽屉用例用 `/initial/i` 断言这个标签，而本地只跑了本 RFC 的规格和无障碍扫描，于是 Ubuntu、macOS、Windows 的 CI 各红一条。e2e 常把文案写成不区分大小写的正则，按 i18n 的 key 搜不到：改英文文案之前，用旧词在 `e2e/` 下不区分大小写地搜一遍。
- **视觉回归的一个场景里有几张截图时，第一张不同就停，后面的图这一轮没有比。** `toHaveScreenshot` 不是软断言。RFC-199 的动态工作流场景先比画布、再比整页：第一轮失败工件里只有画布的图，按 `e2e/visual-regression.README.md` 方式 A 换掉画布的 Linux 基线后，第二轮才报整页那张。动到这类场景覆盖的页面时，先在本机跑 `bun run test:visual -- --update-snapshots`：`git status` 里变了的 macOS 图，就是 Linux 上也会变的图；托管运行的工件里缺哪几张，就要再等一轮托管运行。

## 统计投影上的读写（RFC-633，2026-11-29）

- **PostgreSQL 的 `text` 不能含 NUL。** 在 SQL 里把两列拼成一个键（`runtime || '\u0000' || model`）时，SQLite 照常，PostgreSQL 直接报
  `invalid byte sequence for encoding "UTF8": 0x00`。SQL 里的复合键用单元分隔符 `\u001f`（`infrastructure/statistics/sqlParts.ts` 的
  `KEY_SEPARATOR`），只在 JS 内存里当 Map 键的才可以用 `\u0000`。RFC-746 之后，语句的参数里带 NUL 不再报错，两种引擎都先换成 `�`：
  键写得进去，读回来却对不上，所以分隔符照旧不能用它。
- **统计的每个读接口在回填状态写入前都答 409 `observation-not-covered`。** 新库也一样：投影的状态行要由后台作业第一轮写下。不跑后台作业
  就组装应用或 `composeRunObservation` 的用例（契约清单、HTTP 用例），先调 `tests/helpers/statisticsCoverage.ts` 的
  `seedCompleteStatisticsCoverage(db)`；要断言数字的，还要先把单元投影进去。e2e 的观测夹具在播种后等统计吃进全部单元
  （`statisticsSettled`）再开始断言。
- **工作组按成员取键的事实行有两种变体，读 `observation_unit_facts` 必须带查看者的变体条件。** `k_variant` 是主键的一部分：`''` 是所有人
  共读的行，`raw` / `folded` 是只能看部分任务的账号把人类成员并成 `member-human` 前后不同的行。漏了条件，成员相关的调用、门轮次、执行
  会被数两遍。用 `sliceWindowOf(scope)` 配 `windowConditions(alias, window)`（事实行默认带上变体），或单独的 `variantCondition`。
- **PostgreSQL 禁止在 `GROUP BY` 里放字符串字面量（`non-integer constant in GROUP BY`）。** SQLite 接受 `GROUP BY '', w.k_gate_kind`，PostgreSQL 会直接报语法错 42601。省略分组 CTE 直接查表时，无分组查询不要写 `GROUP BY ''`，改为 `HAVING COUNT(*) > 0`（单行聚合）或直接 `GROUP BY w.k_gate_kind`。
- **PostgreSQL 并发投影 Worker 对共享表做批量 upsert 必须去重并按主键规范排序，否则必撞 `40P01` AB/BA 死锁。** `PROJECTION_BUDGETS['read-committed']` 开两个并发 drain Worker，按任务顺序每单元 upsert `observation_definitions` 时两个事务交叉锁同一批 `(subject_kind, subject_id, revision)` 直接死锁。凡是批量事务内会触碰共享行（`observation_definitions`、`observation_units` 标记/行锁/墓碑/归档），一律批内去重、按规范码点升序加锁，并跳过内容未变的冗余写入。
- **统计端口内部必须把 SQL 并发扇出压在 `≤ 2`（`runLimited(..., 2)`），且禁止把百万行 `ORDER BY` 传回 JS 去重。** `readLimiter` 按「端口调用数」（页面 4 + 任务 2，加投影写入 2）限流而非按连接数限流；单次端口调用内部若 `Promise.all` 发出 8～15 条语句，会把 PostgreSQL 默认 `poolMax=16` 打满并触发 `bun:sql` 连接等待挂死（`ERR_POSTGRES_IDLE_TIMEOUT`）。同时，对 520 万行表取每组最新一行时不要写 `ORDER BY started_at DESC` 全量回传或整表 `ROW_NUMBER()` 排序，改用流式 `GROUP BY ... MAX(started_at)` 加索引点查，且当事实表冗余列已满足 scope 时省略冗余的 `JOIN observation_units`。

## 接手别人做完的 RFC：怎样查出“用例全绿但行为不对”（RFC-633 接手复核，2026-12-02）

RFC-633 第一版交付时本地与 CI 全绿、四轮实现门通过，接手复核仍查出约 40 处功能缺陷（`design/RFC-633-*/plan.md` §4.4）。它们为什么没被原有用例拦住，以及怎样查：

- **新旧算法的对照用例，基准必须是改动之前的代码，不能是同一个提交里的“旧算法”。** 第一版为了让对照用例通过，改了作为基准的旧算法
  （`domain/process/breakdown.ts`）去贴合新的 SQL，新旧“一致”，但两者都和上一个 RFC 的行为不同（“只看 = 模型”时“按系统类别看”从空表变成
  有数字）。查法：把实现前的提交导出到临时目录（`git archive <base> | tar -x`，`bun install`），和 HEAD 各起一个 daemon 指向同一份数据的两个
  副本，对同一批请求逐项比 JSON。本次比了约 5,500 个请求，除合同新增字段外只剩两类差异，都能定位到具体改动。**对照用例里凡是基准文件
  在本次改动中被修改过，就不能当作口径没变的证据。**
- **验收标准写“x 秒内打开”，用例测的是缓存命中。** 规模用例断言的是 stale-while-revalidate 命中的 1～6 毫秒，冷算的断言放宽到 4 秒且只测
  最小的时间段。第一次打开、换范围、换“只看”都是冷算。复核时先问“这条断言对应用户的哪一次点击”，再看夹具：本次的规模夹具每个任务只有 1 次
  执行、0 次调用，真实形态（约 6 次执行、9 次调用、57 行事实）下回填慢 3.7 倍。**规模结论要注明夹具形态与走的是哪条路径。**
- **断言带绝对余量（`× 1.2 + 5 ms`）时，结论按不带余量的比值写。** 基线只有 10 毫秒时，5 毫秒的余量就是 50%：p99 实测 1.45 倍照样通过。
- **依赖“某一刻没有任何待处理项”的就绪标志，在有负载的安装上可能永远不成立。** “未结束单元已全部投影”原来要求某一瞬间一个实时标记都没有，
  用例里只有一个单元所以能过。改为只看启动标记写完那一刻已经在等的标记。写这类标志时先想“持续有新工作进来时它还会成立吗”。
- **`void run().finally(...)` 没有 `.catch`，`run` 里的 `catch` 块自己再抛就是未处理的拒绝。** 失败分支里的写库（记失败）同样会失败。
- **只做精确 `SELECT ... WHERE ...` 再 `INSERT` 的“有则加入、无则新建”，并发时会建出两个。** 没有唯一索引可用时，在一个固定的哨兵行上取行锁
  把检查与插入包进同一个事务（`statisticJobStore.ts` 的 `insertUnlessActive`）。
- **键里带了每次请求都不同的值（固定周期的起止时刻随“现在”移动），“相同请求共用”就从不生效**，后果是任务越堆越多。看每个缓存键、去重键、
  共用键时，逐个成员问“同一个用户连续两次操作，这个值相同吗”。
- **`await` 之后才访问的 `const`，在工厂函数被提前调用时是暂时性死区（`Cannot access 'x' before initialization`）。** 把一个闭包
  `(ids) => projection.changed(ids)` 抽成 `createX({ changes: projection.factChanges })` 就把“调用时才读”变成了“装配时就读”。类型检查与
  lint 都不报，只有真的装配一次（规模用例、bootstrap 用例、起 daemon）才暴露。抽这种助手时保留惰性：`{ changed: (c) => projection.factChanges.changed(c) }`。
- **`run-observability` 的 infrastructure 不能 import `@/platform/logging/logger`**（`tests/architecture/rfc371-v2-observation-boundaries.test.ts`
  的允许清单）。提交后的收尾失败要上报时，从 composition 注入 `report`，默认空操作。
- **在 PostgreSQL 适配器里写 `sql\`MIN(col)\`` 会被 `rfc349-postgresql-numeric-projection` 拦下**（聚合以字符串返回）。只要“范围里的第一行”时
  用 `ORDER BY ... LIMIT 1` 取列本身，列自带解码。
- **带租约的认领，写入时的围栏别写成“认领还是不是我的”。** 那样一个处理时间超过租约的单元会被两个并发片来回认领，每一片写入时都发现认领
  已换人、都放弃，永远写不进去（本次的第一版修法，被当天的实现门指出）。要挡住的只是“更早读到的数据盖掉更晚读到的”：比较“这一行在我认领之后
  有没有被写过”，没有就照常写。
- **先列出、再逐条认领的后台作业，认领成功之后必须在同一事务里重读那一行，再决定做什么**（2026-12-26，`34dbae6b5`，见 `docs/audit-backlog.md` 的
  “e2e `fusion-access.spec.ts:200` 先红后绿”）。租约过期不等于持有者死了：正常做完的写入也是靠让租约过期来释放的。恢复作业拿着列表里的旧状态去补偿，
  把刚建好的技能文件删了，自己什么也不记。这个空档从 2026-11-02（`9498cca64`）就有；查过 2026-12-12 起 `ci.yml`、`e2e-full-nightly.yml`、`e2e-cross-os-nightly.yml` 的 1116 份端到端作业日志，
  只见到两次，都是重试就过。更早的、70 个被取消的作业与 webkit 夜跑没有查，次数只会更多，不会更少。次序是先认领、后重读；反过来在 PostgreSQL 上仍有空档。
  写这类用例时让作业拿一份较早读到的列表来跑，不要靠碰时序；断言看文件、认领行与实际动作，返回的计数在新旧代码上可能一样。
- **“已发送”的去重表要在真的送达时才记。** 在入队时就记，监听者暂时摘下期间的那一帧丢了，之后另一条路补发的同一版本又被当成“发过了”丢掉。
- **把“失败的整批”立刻原样放回队列，等于让它每秒失败一次并堵住后面的。** 整批失败后要么隔离（逐个重试，让弄坏这一批的那个单独失败并计数），
  要么保留原来的冷却；不要只是“马上重试”。
- **共用的开发库会被带 `--hot` 的 `bun run dev` 实时重载到写了一半的代码上。** 集中验证之前别让它开着：本次它在一次抽函数的中途重载、
  启动失败退出（库本身没事，它只在启动时迁移）。要长期开着看效果，就指向数据副本，不带 `--hot`。
- **性能数字前后对不上时，先在同一台机器上把新旧代码交替各跑几遍，再谈是不是回归。** 本次满量用例的回填吞吐比第一版的记录低 19%，
  交替跑 5 遍后新旧都是 41～45 个 / 秒——差的是机器状态，不是代码。同一组数据也显示：基线只有 9～10 毫秒的“写入延迟比值”在 1.02～1.40 倍
  之间随意摆动，不能凭一遍下结论。
- **样本只有十来个的 p95 就是最大的那一个，先看逐个样本再解释。** “变化到页面可见”的 p95 接手后稳定慢 0.3 秒，逐个样本对照后发现 12 个里
  只有第一个不同：用例在前一个阶段把时钟拨快了 3.5 分钟，后一个阶段开始时所有视图都成了“很久没人读”的状态，量到的是重新打开页面而不是
  开着的页面。**用例里拨过时钟之后，后面每个阶段量的是什么都要重新想一遍**；要量稳态就先把状态读热。
- **“最大值不超过 x”的断言（事件循环最大卡顿）在共用的开发机上会偶发失败。** 失败时翻同一份输出里的 `[db-slow]` 行：括号里有 CPU 时间，
  `325ms (cpu 0ms)` 这样的语句是在等（磁盘、锁），不是在算；据此可以分清是代码占住了主线程还是环境。
- **真跑任务的用例里，人的那一步要走页面走的那条命令，不能直接调它下面的一层。** 2026-12-27：`dispatchTaskQuestions` 只写问题与运行，任务的状态由外面的命令改，也由它拒绝；
  用例绕过它，证明了“确认打开着的时候问题照样能派”，页面上那一步其实是 409。检视者起真的 daemon 走一遍才看出来，而文档与积压已经照用例写了。
- **真跑任务的用例里，并排的谁先开始没有定数。** 2026-12-31：扇出有六份，最多四个代理同时执行，用例当作头三份先开始；SQLite 上次次如此，PostgreSQL 上先开始的是第五份，用例红。
  要几个同时在做，就让每一个都停在“等这个文件出现”上，数开始了几个，不要认是哪几个；比较时用不管先后的 `ran`，不用 `turns`（`tests/helpers/wrapperScenes.ts`）。
- **把“比编号大小”换成“先在名单里找到那一行、再看它之后的”，“找不到”就成了一种新的情形，要逐个调用方问它会不会发生。** `isTargetNodeConsumed` 原来是 `r.id >= sinceRunId`，
  RFC-374（`291a5c3f3`，2026-10-19）改为在传进来的运行里找到 `sinceRunId` 那一行再比，找不到就排在最前面，于是“都算”。调用它的地方只传这一轮的运行，而问题可能绑在循环的另一轮上：
  更早做完的一轮被当成已经处理，问题没有人听到，两个月里没有用例红（有一条用例还钉住了“找不到就都算”，它只喂函数，看不出后果）。修法是在调用的地方把那一行一起读出来。
- **夹具照产品真正存下来的样子写，不要照自己以为的写。** 2026-12-27：工作组的快照里，组长与成员两个节点写的都是第一个成员的代理名（`buildWorkgroupHostSnapshot`），夹具却给了两个不同的名字，用例全绿。
  在浏览器里走一遍真的任务才看到：“处理人”下拉里是两个同名的选项，成员问的问题显示成组长问的。夹具从接口真的回答里抄；上库之前，把改过的页面在真的 daemon 上看一眼。
  后端用例也一样：同一天，真跑任务的用例把工作流照第 3 版格式存进任务，而产品发起任务时存的是最新格式。循环的输出在新格式里多一条连线，“谁在谁后面”就算得不一样：用例全绿，内层套着循环的那一种其实没有验到。
  助手现在一律先换成最新格式再存（`migrateWorkflowDefinitionToLatest`）；要验旧任务的，另写一条照旧格式存的。
- **先收下、后执行的东西，拒绝加在收下那一步；要加在后一步，先写出被拒之后还有什么出路。** 2026-12-27：问题交给一个不会再执行的节点，改派、添加、派发三处都加了拒绝；
  而收下之后循环可能就此结束，那张卡于是派不出去、改派不了、也收不回来，任务永远停着。从前照收照派，只是没有人听到，反而能做完。规则的用例与植错都是绿的，把“收下之后情形又变了”真的走一遍才看到。

## 测试 / CI

- **改了共享 union / schema / 导出类型之后，本地自查必须覆盖「爆炸半径」而不是「我改的那几个文件」**（2026-09-21 实撞两次，RFC-366 + RFC-367 各中一次，方向相反）：两次都是「绿」的口径比改动的影响面窄，于是人declare done 之后才由对方查出来。
  - RFC-366 扩了 `MemorySourceKindSchema` / `DEFAULT_SOURCE_CONTEXT_BUDGET`，本地跑了 backend 与 frontend 两个分片全绿——**没跑 `packages/shared`**。而钉着旧值域的两条锁（`memory-schema.test.ts` 的 `source_kind enum is exactly 4 members`、`config-rfc044.test.ts` 的整体相等）只活在那个分片里。两个分片绿读起来和全绿一模一样。
  - RFC-367 扩了 `EnvelopeFollowupReason`，`bun run typecheck` 的输出**按自己的文件名过滤**看了一遍——漏掉第三个穷尽 switch（`workgroupTurnPrompts.ts` 的 `wgFollowupNotice`）。它不在改动清单里，正因为它不在，才没人替它把关。
  - 定式：动了跨包的 union / zod schema / 导出类型，自查是 **`bun run typecheck`（四个包，读全量输出、不按文件名筛）+ 四个包各自的 `bun test`**（`packages/backend` / `packages/shared` / `packages/frontend` / `packages/system-mocks`），不是「我改的那几个文件的测试」。值域扩容尤其要想一遍：谁在**数**它（基数锁）、谁在 switch 它（穷尽性）、谁把它**整体相等**地钉住（快照锁）——这三类都不会出现在你的改动清单里。
  - 顺带一条：**基数锁（`options.length === N`）是最差的那种锁**。它说得出「数目变了」，说不出变成了什么，红了之后唯一诱导的动作就是把数字改大。能写成成员列表就写成员列表，能写成派生关系（`A.options === [...B, 'x']`）就写派生关系——后者在下次扩容时根本不会红，因为它锁的是关系不是快照。

- **事务测试的故障注入用 SQLite 触发器，不用模块 mock**（2026-08-25 实测，RFC-326 PR-A）：本仓测试零 `mock.module`（bun 的模块 mock 是**全进程**生效，会污染同进程后跑的其它文件），而「事务中途失败 ⇒ 六表整体回滚」这种断言又必须在**事务内的某个指定写点**引爆。做法：`db.$client.exec("CREATE TRIGGER inject BEFORE UPDATE OF status ON node_runs FOR EACH ROW WHEN NEW.status = 'done' BEGIN SELECT RAISE(ABORT, 'injected'); END")`——触发器只对那张表那个写点生效，抛在同一个 `dbTxSync` 里，正好落在「归档之后、提交之前」；`DROP TRIGGER` 后重放同一请求，还能顺手证明「失败可修复」。同一手法能把**提交后的 best-effort 写入**（蒸馏入队 `memory_distill_jobs`）打断而一行生产代码不碰。数「到底开了几个事务」用 `tests/helpers/statementRecorder.ts`：drizzle bun-sqlite 的事务走 `exec`，录到的就是裸 `BEGIN DEFERRED` / `COMMIT` / `ROLLBACK`，按位置还能断言「某条 insert 在 COMMIT 之后」。
  - 判据：想验证的是「哪个写点之后失败」就在**那个写点的下一条语句**上挂触发器；触发器挂在读语句上无效（`SELECT` 不触发）。
- **`rfc247-route-registry` 与 `rfc317-route-contract-oracle` 不能放进同一个 `bun test` 进程**（2026-08-25 实撞）：registry 用例向全局 route-meta registry 挂了一条 `GET /api/__registry_fixture_public__`，它每个 case 前清空登记，但**最后一个 case 留下的挂载活到进程结束**；oracle 扫的是同一个全局 registry，于是多出一条「无契约端点」假红（`+ "GET /api/__registry_fixture_public__"`）。CI 分片碰巧把两者分开，本地按关键词批量跑（`bun test rfc247 rfc317`）就会撞。判定同族假红的定式同上一条「单跑绿 + 改动面无关」：oracle 单独跑即绿。
- **计划里打了勾却没有一条测试 / e2e 引用它的能力，就当它不存在**（RFC-326 实测，2026-08-25）：RFC-247 plan T18「人工门工具完整面（… `submit_review` 逐文档评论+通过打回）」自 2026-08 起一直是 `[x]`，而 `mcp/tools.ts` 里只有三个门工具、`submit_review` 只送决策，三个门工具在 tests / e2e 里零引用——评论那一半从未落地，还带着一个把 `iterate` 当决策值的枚举（REST 只认 `iterated`，iterate 经 MCP 根本打不通）。这不是某个人的疏忽，是「勾」这个动作本身没有机器判据。定式：**声明「某个面完整」的地方必须有一条从代码两边各自派生、两向相等的守卫**（本仓例：`tests/architecture/rfc326-review-tool-route-guard.test.ts` 用 `mountReviewRoutes` 填的注册表 ⟷ 每个工具真实分发到的路径），豁免名单显式入账；打勾的 plan 条目要么指向那条守卫，要么指向一条会红的测试。
- **单条语句的 CAS 不要为「统一形状」套一层事务**（RFC-326 PR-A 推红实撞，2026-08-25）：把 `transitionNodeRunStatus` 改成 `dbTxSync(...)` 包装同步版，看起来只是形状统一，实际给每次状态转移多了一对 BEGIN/COMMIT；`runner.test.ts` 用「下一个事务失败一次」的代理模拟 SQLITE_BUSY 时，先咬到的是这层多余事务而不是租约事务——本地限定套件全绿、CI 分片红。判据：一条 `UPDATE … WHERE … RETURNING` 本身原子，包装层只该复用同一段代码（把连接当作同步面传进去），不该开事务；测试里凡是「计数 / 拦截事务」的桩都在提醒你这层语义。
- **stub 的 `<port>` 内容会被信封解析器去掉尾部换行**（RFC-326 e2e 实测）：e2e 把 stub 常量与 `get_review` 的 `currentBody` 逐字比较时红了一行——只差最后一个 `\n`。比较正文用 `trimEnd()`；偏移断言不受影响（只有尾部被裁）。顺带：`review-doc` stub 模式（`packages/system-mocks/src/runtime/mode-review-doc.ts`）会把提示词协议块里**声明的每个端口**都填成同一份文档，新 e2e 要评审一份「有标题 / 行内代码 / 重复词 / 代码块 / HTML 注释」的真文档时直接用它，别再造夹具。
- **react-markdown 的 hast `position` 不是处处都有**（RFC-326 D5 实测，2026-08-25）：段落 / 标题 / 行内代码（区间**含反引号**、值不含）/ 转义 / 实体 / 表格 / 列表项文本都带源文偏移；**围栏代码的文字、KaTeX 输出、GitHub alert 的首段、硬换行、脚注引用**没有。按源偏移高亮时这些节点各走各的回退（代码块交给 shiki `decorations`，公式一律不高亮，alert 首段在相邻两个带位置片段之间做窗口文本匹配），而且 shiki 4 对**交叉**的 decorations 直接抛 `intersect`——先切成互不交叉的原子段再喂。

- **门禁在跑的时候别在同一台机器上另跑 `bun test`——有 5s 硬超时的用例会成批假红**（2026-08-20 实撞三次）：同一轮里先后收到 `rfc098-process-governance`、`scheduler-clarify-dispatch`、`rfc193-port-artifacts`（archive-at-emit）的红，**三条单跑全绿**，且失败耗时都是 ~5.2s——正好压在那些用例的 5s 超时上。成因是 backend 四分片本来就吃满 CPU，我又在共享树里并行跑单文件测试。
  - 判据：失败耗时高度一致且贴着某个硬超时 + 改动面与该用例无关 + 单跑绿 ⇒ 资源竞争，不是回归。**但别就此放行**：先单跑确认，再看这一轮门禁里有没有同族的真红被淹没（RFC-304 PR-2 那条「并发红与自己的红同时出现」是同一个坑的另一半）。
  - 定式：门禁跑起来之后就等它，要验证别的用例就等门禁结束，或者把它放进另一台机器/另一棵树并接受它同样会互相抢。

- **CI 上的 5s 假红不是「别人抢 CPU」，是这条用例本来就该有自己的预算**（2026-09-02 一轮里咬到三条）：上一条讲的是「门禁在跑时别在同一台机器上另跑测试」——那是**本地**能躲开的竞争。CI 躲不开：backend 四分片就是设计成并行的，e2e 另有多腿同跑。于是**任何做真实 I/O 的用例只要贴着 bun 默认的 5s 上限，就会周期性假红**。一轮里咬到的三条，失败耗时全部是 5.0～5.1s，而且本机单跑都在 1.4～2.5s：
  - `rfc213-restore`（tar+gzip 打包 → 解包 → swap → 迁移，整份文件每条都在做）；
  - `rfc210-subrepo-snapshot-rollback` 的 `.gitmodules` 短路那条（要真的 `git init/add/commit` 造一个仓）；
  - `rfc310-employee-case-runtime` 的 WorkStart 那条（一条用例近 1900 行，建库 + 写 FS + 多播 + 投影回读）。
  - **处置**：给它一个**说得出理由的显式预算**（整份文件都是这个形状就 `setDefaultTimeout(30_000)`，只有一条就 `test(name, fn, 30_000)`），并在注释里写清「这是预算不是性能门」+ 那次红的 run id。本仓早就有这个惯例（同文件里嵌套回滚那条写着 90_000），只是新用例容易漏。
  - **不要**把它当成「重跑就过了」：判据仍是先单跑确认、再看同轮有没有真红被淹。真正的性能门要另立判据（例：RFC-210「零 submodule argv」是靠**源码锁**断言 `existsSync` 先于 `runGit`，不是靠墙钟），这样加预算就不会把门一起放松。

- **本仓有三个包，`bun test` 跑的是「当前目录那一个」——改了 `packages/shared` 就必须单独跑它**（2026-08-25 实撞，RFC-324）：改动同时动了 shared 的 schema（资源 ACL 与任务成员的 wire）与 backend / frontend 的消费方。我跑了 backend 的相关子集（全绿）和 frontend 全量 6807（全绿）就推了，**CI 上 8 个 backend shard 全红 + Lint 腿红**——Lint 腿里跑的是 `@agent-workflow/shared` 的 2245 条，其中 4 条断言的正是我改掉的那两个 schema。
  - 为什么容易漏：`bun test <路径>` 在仓根跑会按路径过滤，看起来「跑过了」；而 shared 的测试在 `packages/shared/tests/` 下、由 CI 的 **Lint + Typecheck + Format + Shared + system mock** 那条腿执行，跟 backend 四分片不是同一个 job，名字里也没有 "test"，扫 job 名的时候最容易划过去。
  - 定式：**改了 `packages/shared/src/schemas/` 下的任何文件就同时跑 `cd packages/shared && bun test`**。更一般地——推之前问一句「这次改动跨了几个包？我是不是每个包都跑了？」三个包各有各的 runner（backend/shared 是 `bun test`，frontend 是 `vitest`）。
  - 同一批还暴露了第二种漏法：**改了公共判据的名字或错误码，要 grep 的不只是生产代码**。`requireResourceOwner → requireResourceGovern` 在生产代码里零残留了，但**测试**里还有三类引用活着——按旧名断言的架构守卫（`requireOwnedEmployee`）、按旧错误码断言的行为测试（`code: 'forbidden'` 被分流成 `resource-read-only` / `resource-govern-owner-only`）、以及**账本类守卫**（新增的 allowlist 要入 `ledger-baselines.json`、新增的源码锁要入 `guard-manifest.json`、新增的端点要进 `tests/contracts/registry.ts`）。这三类都不会被 `tsc` 抓到，只会在 CI 上红。
- **常规 CI 的 e2e 腿跑的是「PR 档」，`@nightly` 那批只在 `e2e-full-nightly` 里跑——`CI` 全绿 ≠ e2e 全绿**（2026-08-25 实撞，RFC-324）：`.github/workflows/e2e-full-nightly.yml` 头注释白纸黑字——PR / push 的 `e2e` job 带 `--grep-invert '@nightly'`，P2/P3 用例只在那条腿跑。我盯着 `CI` 那个 run 逐格修到只剩一格别人的红，以为收工了；`e2e-full-nightly` 里躺着 4 条红，其中 3 条是我的真回归（一个只读被授权者点不开的 ACL 弹窗，两份用旧 wire PUT 成员的 spec）。
  - **两个坑叠在一起**：①它只有 `schedule`（06:00 UTC）+ `workflow_dispatch`，**没有 push 触发**，所以一条回归最长能潜伏近 24 小时；②潜伏完暴露时，run 的 `headSha` 是「06:00 那一刻 main 恰好在哪」，**多半挂在别人的 commit 上**（归因规矩见本文件 §归属那条：`event=schedule` 的 nightly 不可按 commit 归因）。
  - 定式：**改动碰了任何 e2e 覆盖的用户面，收工前手动 `workflow_dispatch` 跑一次 `e2e-full-nightly`**，别等第二天；看它的红时**按失败用例碰的是谁改的面来归因**，不看 headSha——我这次 4 条里 3 条是我的、1 条是并发 session 的，靠的全是读失败内容。
  - **2026-12-17 再撞（RFC-715）**：改了 `restore --stage` 的措辞与落盘布局（`.restore-pending/` → `restore-operations/<op>/`）、冷恢复改写进新的库代次，push 档全绿、实现门也没扫 nightly spec，OPS-019 的两条在 nightly 跑到之前由下一个 RFC 的设计门在本地发现。收工前除了 `workflow_dispatch`，先用 `/usr/bin/grep -rn` 把被改掉的旧字样与旧路径在 `e2e/` 里扫一遍——会受影响的 `@nightly` 用例当场就能找到。
- **起真进程做验收时,失败信息必须同时打印 stderr——只读 stdout 会让崩溃「无因可查」**（2026-08-19 实撞）：`tests/cli.test.ts` 的 `waitForReady` 只读 daemon 的 stdout，于是 CI 上一次「daemon exited before ready」的报错里，只有到「pre-migration backup written」为止的正常日志，**真正的错误一个字都没有**（它写在 stderr）；本地又复现不出来，等于线索归零。判据：**任何 `Bun.spawn` + 等待就绪的测试助手，失败路径都要把 stderr 一并附上**——正常路径不需要它，恰恰是失败路径唯一需要它。修法见该文件 `waitForReady` 的第三个参数（后台异步读 stderr、失败时拼进 message）。
- **本地门禁对「本批新增的文件」可能整批假绿——用 `git ls-files` 枚举源码的守卫看不见 untracked 文件**（2026-08-19 实测，RFC-311 T19）：`tests/route-error-code-coverage.test.ts` 这类守卫先 `git ls-files -- 'src/routes/*.ts'` 再扫描，而**未跟踪的新文件不在输出里**。我连跑三轮 `gate:local` 全绿，`git commit` 之后 CI 立刻红在「新错误码没有测试点名」——同一台机器、同一份代码，差别只是文件从 untracked 变成 tracked。同类枚举式守卫（端点↔契约注册表、卡片计数、AST ratchet…）都吃这一口。
  - 定式：**新增文件的批次，跑门禁前先 `git add -N <新文件>`**（intent-to-add，只登记路径不入暂存内容），让所有 `git ls-files` 类扫描立刻看见它们；批次全绿再正常 `git add` 提交。
  - 判据：本地绿、推上去红，且红的那条守卫「按文件枚举」——先查它怎么列文件，而不是先怀疑环境差异。
  - **同族的另外两种空洞绿**（2026-08-19 同日各自实测，一并记在这里免得分散）：①**平铺枚举**——`readdirSync(dir)` 不递归，今天目录恰好没有子目录时最危险：第一个建子目录的人不会收到任何信号，守卫当场变瞎（e2e↔端点注册表守卫实测，反事实 fixture 放子目录后修改前直接放行）；②**不失败关闭**——目录挪走 / 后缀改名 / 匹配写法变化后循环空转，而测试是绿的，必须补「扫到的东西不少于 N」这类下界，最强的形式是**与权威清单做集合相等**（`settings-scope-coverage.test.ts` 断言扫到的 scope 集合 === `SETTINGS_CONFIG_SCOPE_IDS` 的键集合，某个 tab 挪去别的文件立刻红）。
  - 通则：**任何靠「自己去列一遍」建立结论的守卫，都要先证明它列全了**——枚举面本身必须有断言，否则「没找到违规」和「没找到东西」在结果上同形。本仓早有先例把这句写进注释（S-14 棘轮的「防止扫描器失效导致全文件 0 命中的空洞绿」），但新写的守卫仍反复漏。
  - 定式：写完任何静态清单 / 扫描型守卫，问三句——**枚举得到 untracked 吗？递归吗？扫到 0 个会红吗？** 三句过完再按老规矩把真实事故的形态注回去做变异检验；**变异用的 fixture 放 scratchpad，别往共享树里塞故意的红**（见 §git/多人协作）。
- **分离 worktree 里用 `ln -s` 借 node_modules，会让「跨包解析」类的用例假红（2026-08-17 实测）**：
  为了绕开他人在共享树上的在途改动，我 `git worktree add` 了一份只含自己改动的树，node_modules
  用软链指回主树。3/4 分片绿，第 4 片红在 `rfc199-…-ratchet`：它用 TS compiler program 找语义
  来源，期望里的两个文件都在 `packages/shared`——因为 `@agent-workflow/shared` 顺着软链解析回
  **主树路径**，`relative(REPO_ROOT, …)` 算出来的相对路径对不上，于是被过滤掉了。
  定式：分离 worktree 要么**老老实实 `bun install`**，要么只信「不跨 workspace 包」的用例。
  判据：假红集中在「用 compiler program / import.meta / 相对路径反查文件清单」的那类棘轮，
  且缺的正好是别的 workspace 包里的文件 ⇒ 先怀疑 node_modules 的解析路径，别改棘轮清单。
  另注：`gate:local` 有**跨 worktree 的单实例锁**，同机另一个 worktree 在跑就直接拒绝——
  多人（多 agent）并发时这是特性不是故障，等它跑完即可。

- **本地跑过 Playwright 之后再跑 `gate:local`，backend 会红在四条毫不相干的用例上（2026-08-17 实测）**：
  症状是 `error: Test leaked 1 entry into its working directory (…): - test-results`，
  然后随机四条 backend 用例 `(fail)`——它们只是恰好是「第一个发现工作目录多了个条目」的那几条。
  真因：Playwright 失败时会在**仓库根**写 `test-results/`（gitignore 了，但目录还在），
  而 `packages/backend/tests/setup.ts` 的工作目录泄漏守卫会把它算成本次测试泄漏出来的。
  定式：**跑完 e2e、跑 gate 之前先 `rm -rf test-results`**（本仓的典型顺序正好是
  build:binary:e2e → playwright → gate:local，天然踩得到）。判据：backend 红的那几条彼此
  毫无关系、且报错里出现 `Test leaked` 与一个你没写过的目录名 ⇒ 先看仓库根有没有工具残留，
  别去读那几条用例。

- **`bun run gate:local | tail -40` 的退出码是 `tail` 的，永远是 0——门禁红了你也看到「exit 0」（2026-08-17 实测，红代码直接进了主干）**：
  管道的退出码取**最后一个**命令。把门禁/typecheck/lint 接到 `tail` / `head` / `grep` 后面看输出，
  等于把它们的成败**丢掉**：后台跑一条 `bun run gate:local 2>&1 | tail -40`，通知里回报 `exit code 0`，
  实际 backend typecheck 是红的，那条改动照样 commit + push 上了 main。
  定式：**要退出码就别接管道**——`bun run gate:local > gate.log 2>&1`，事后再 `tail` 看日志；
  非要接管道就 `set -o pipefail` 或显式读 `${PIPESTATUS[0]}`。
  判据：一条本该跑好几分钟的门禁「秒回 exit 0」、或输出文件是 0 字节而退出码是 0 ⇒ 就是这个坑。
  **更隐蔽的第二形态：门禁根本没跑，也是 exit 0**（2026-08-20 又踩一次，同一个坑）——`gate:local` 有
  跨 worktree 的单实例锁，同机另一棵树在跑时它**立刻返回 2**（`scripts/local-gate.ts` 的
  `runLocalGate` 捕获 `LocalGateAlreadyRunningError` 后 `return 2`），那个 2 同样被 `tail` 吞成 0。
  与「门禁红了」相比它更难发现：唯一线索是日志里一行 `[gate] LocalGateAlreadyRunningError: …`，
  夹在 `bun install` 的输出后面像条噪声，而**没有任何测试结果**——正因为一条都没跑。
  所以上面那条判据要连着用：**既看退出码，也看日志里到底有没有跑出测试计数**。

- **在「状态写库」与「读者能看到」之间插一次网络调用，就是给所有等这个状态的人开了一个窗口（2026-08-17 实测，本地 328 全绿、CI 三个分片红）**：
  给轮次终局加了一步「更新 MR 上的回执」，顺手放在了工作项状态转移**之前**。本地
  `--workers=1` 全绿，CI 一分片 4 worker 就红：用例等「轮次 endedAt 非空」然后断言
  「工作项是 awaiting」——两次写之间多了一个 code-host 往返，于是「轮次结束了、工作项
  还没动」这个中间态被读到了。
  定式：**先把人看得到的状态写完，再去做对外 IO**（发评论 / 发通知 / 调 API）。判据：
  你要插入的调用会跨进程/跨网络，而它后面还有一次本地状态写 ⇒ 换个位置。
  配套：那条用例本身也犯了本节开头那条「等的条件比断言的条件弱」——已改成等它真正
  断言的那个状态。两件事都要修：改顺序是对的，但只改顺序等于让下一次抖动重新赢。

- **「并发化」修不了「总量就是超预算」——超时的两种成因要分清（2026-08-16/17 连红两次，都是我）**：
  一条用例要跑 12 次 `git check-ref-format`（每次一个进程）。串行 5002ms / 默认 5000ms ⇒ 红。
  我以为是「串行浪费」，改成 `Promise.all` 并发；**下一次 macOS 分片仍红，5000.74ms**。
  真因不是顺序而是**总量**：四个 backend 分片抢一台 runner 时，12 次进程创建本身就要五秒开外。
  判据：先分清超时是①**竞态**（结果随时机变）还是②**工作量**（结果恒定，只是慢）。
  ①才不许抬 timeout（抬了只是把红推到更忙的机器上）；②抬 timeout 是**正解**——断言一个字没弱，
  该跑的还是全跑。看断言里有没有时间语义即可区分：`check-ref-format` 接受与否与快慢无关 ⇒ ②。

- **接线之前先确认「下一层做得到吗」——两次实测，都只有 e2e 抓得住（2026-08-17）**：
  ①「总览零调用方」⇒ 接上 ⇒ e2e 红：mr-review 早就在用另一个标记维护总览，我加的是第二条。
  ②「回执零调用方」⇒ 接上、14 条单测全绿 ⇒ e2e 里回执**从未到达**：shared 的 action 目录
  `comment.create` 只支持 MR（GitLab binding 是 `merge_requests/{mr}/notes`），**没有 issue
  版本**，在 issue 上发评论这件事平台根本做不到；GitHub 恰好能（issue/PR 同端点），这种
  provider 不对称最容易让半残功能看起来像完成了。
  两次的共同形状：**符号级判断对、产品级判断错**，而单测永远抓不到——它测的是模块，模块
  一直是对的。定式：接一条「对外输出」之前，先用真事件跑一条端到端，或者至少把它依赖的
  下层能力（action / 端点 / 权限）逐个确认一遍。判据：你要接的东西最终会变成一次
  HTTP 调用 ⇒ 先确认那个调用**存在且支持这个对象类型**（MR？issue？pipeline？）。
  收尾纪律：确认做不到时，**把接线撤掉**，别留一条只会记 warning 然后返回的调用——
  那比没接更糟，它看起来像做完了。

- **任务表里的 ✅ 也会说谎——收尾前按「零生产引用」重扫一遍自己的账（RFC-304 关闭时实测，两行 ✅ 是假的）**：
  RFC-304 的任务表里 T63（框架发布 revision/canary/回退）与 T64（模板上游四态）都标着
  ✅，实际 `domain/frameworkRelease.ts` / `domain/templateUpstream.ts` **零生产导入**——
  域层写完了、单测绿了、没有路由没有界面，从没有任何生产代码调用过。当初记 ✅ 的判据是
  「模块和用例都在」，而那不等于「这一项做完了」。
  定式：**RFC 收尾/关闭前，对该 RFC 新增的 domain 模块做一次「除定义文件外零生产引用」
  普查**，对不上的行要么补接线、要么改状态并写明归宿——别让一个 ✅ 把「还没接上」封存进
  历史。判据：一个模块只被自己的单测导入 ⇒ 它承诺的那件事在产品里没发生。

- **「这个函数零调用方」≠「这个产品承诺没兑现」（2026-08-17 实测，差点把噪音当修复推上去）**：
  查出 `mrVoice.updateSummary` 全仓零调用方，据此判定「MR 上从未出现过 bot 总览评论」并接线；
  接完 e2e 立刻红——`POST /notes` 从 1 变 3。真相是 **mr-review 早就在维护一条总览**，走的是
  另一个标记（`<!-- aw-review-overview -->`）和另一条路径（`publishReview.renderOverview`），
  承诺**早已兑现**；我加的是第二条互相竞争的总览，等于亲手制造那条规则要防的噪音。
  定式：符号级的「零调用方」只是**线索**，下结论前必须回答「这件事在产品面上到底发生没有」
  ——换个词再 grep 一遍（marker / 正文关键字 / 路由），或直接跑一条端到端场景看真实产物。
  判据：你要接的东西**是产品对外可见的一次输出**（评论 / 通知 / 邮件 / 文件）⇒ 接线前先确认
  现在到底有没有这条输出，别只看有没有人调你手上这个函数。

- **`mock.module` 是**进程级**的，而 backend 分片一个进程跑几百个文件——在 A 文件里 mock 一个模块，B 文件跟着中招（2026-08-17 实测，十四条无关用例集体转红）**：
  给新写的用例换掉 `codeHostAdapter`，本文件 7 条全绿，跑全量时 `rfc304-code-host-wire-*`
  的十四条 wire-format 用例（另外两个文件）全红——它们拿到的是我的假 adapter。
  bun 的 module registry 没有按文件隔离，`bun test` 的分片又是**一个进程跑一批文件**。
  定式：**依赖注入优先**——给生产函数加一个可选端口参数（`codeHost?: CodeHostPort`），
  用例按参数传假的；`mock.module` 只在「被 mock 的模块全仓只有这一个文件用」时才安全。
  判据：新用例本文件绿、`bun test packages/backend/tests/` 全量红，且红的是你没碰过的文件
  ⇒ 先查自己有没有 `mock.module`。

- **`gate:local` 不跑 Playwright —— 新增 e2e spec 时「本地门禁全绿」不构成任何证据（2026-08-16 实测被 CI 打脸）**：
  门禁只跑 backend / shared / frontend 三条单测 + typecheck/lint/format，**e2e spec 只在 CI 跑**。
  于是「新写一条 e2e + gate:local 全绿 + push」的流程里，那条新用例**一次都没被执行过**就上了主干。
  实测后果：一条自己写出来的 race 在本地从没跑过、CI 上连 retry 一起红。
  定式：**新增/改动 e2e spec 必须本地显式 `bunx playwright test <spec> --project=chromium --workers=1` 跑过**
  （改了后端源码还要先 `bun run build:binary:e2e`），并且**连跑三遍**再 push。
  判据：commit 里有 `e2e/*.spec.ts` 而你只看了 gate:local 的绿 ⇒ 你还没测过它。

- **等的条件比断言的条件弱 = 一条迟早会红的 race（同一次实测）**：
  写法长这样——`waitFor(stages.length > 0)` 然后 `expect(stages.find('classify').status).toBe('done')`。
  第一个阶段一开始跑等待就满足了，而断言的是**后面**那个阶段的终态。它会**一直碰巧赢**，
  直到某次时序变化（本例：给同一个 spec 加了第五条能力）或换台更忙的机器才输。
  定式：**等待条件必须与断言条件同一个**——要断言 `classify` 终态，就等 `classify` 终态，
  别等「有任何阶段」。判据：`waitFor` 里的谓词与 `expect` 的主语不是同一个对象 ⇒ 就是这个坑。
  （修法不是加 timeout、更不是重跑到绿——见本节开头「flaky 不能掩盖红 case」的仓规。）

- **Playwright e2e 跑的是 `dist/` 里的二进制，不是你刚改的源码（2026-08-16 实测，浪费一整轮）**：
  `e2e/harness.ts` 的 `startDaemon()` 启的是 `dist/agent-workflow-e2e-<platform>`。改完
  `packages/backend/src/**` 直接跑 `bunx playwright test`，**跑的还是上一次 build 的行为**——
  症状是「我明明修了，e2e 结果一个字没变」。改一次源码就 `bun run build:binary:e2e` 一次，
  再跑 spec。判据：e2e 的失败输出与改动前**逐字节相同**（连时间戳外的措辞都没变）⇒ 先怀疑
  二进制陈旧，别去怀疑自己的改动没生效。反过来也成立：e2e 绿但你没重新 build，那条绿不作数。

- **单测把「出错的那个东西」当参数递进去，于是永远发现不了它错了（RFC-304 2ter 实测，一次挖出三处）**：
  典型形状是 `f(db, { repoId: task.repoPath })`——`repo_capability_config.repo_id` 存 ULID，
  `task.repoPath` 是文件路径，两者都是 `string`，**类型检查、lint、单测全绿，运行时永远匹配不上**。
  这类缺陷单测天然看不见：单测自己构造那个参数，构造的当然是对的那个。同族还有「起任务时给的是
  scratch 空目录，而阶段要求一个带 `origin` 的 clone」「有 `openRound` 没有 `closeRound`」。
  判据：**一个值跨模块传递、两端各自都有测试、而两端对这个值的"含义"没有类型区分** ⇒ 只有
  端到端（真 daemon + 真 DB + 真调度）才照得出来。能便宜兜的是**源码层断言**（「`repoId: task.repoPath`
  这个写法不许出现」）——弱，但对「类型正确、语义错误」是唯一抓得住的自动化手段。

- **产品明令禁 `file://` 之后，凡「经真实启动路径」的后端单测都要用真 smart-HTTP 远端**：
  现成的是 `packages/backend/tests/helpers/gitHttpRemote.ts`（`startGitHttpRemote()` +
  `remoteUrlFor(dir)`）。reuse-by-id 启动会**逐层**校验：行在不在 → URL 能不能解封（seal 的 key
  必须与该测试里调度器用的同一把）→ scheme 合不合法 → 镜像有没有 `origin`（要剥凭据）→
  `last_fetched_at` 够不够新（旧的按 stale cache 拒）。每一层都是**对的行为、错的夹具**，
  别改生产代码去迁就夹具——那等于把刚立的规则自己拆了。

- **串行 spawn 的用例天生贴着超时线（2026-08-16 实测）**：一条断言确定性的用例
  （`rfc210-submodule-topology` 的 `check-ref-format`）在本地与多数 CI 上稳过，却在一次
  macOS runner 上以 **5002ms / 5000ms** 超时红了——它顺序 spawn 了 12 个子进程，而 backend
  是 4 shard 并行跑，单次 spawn 在负载下涨到几百毫秒就够了。
  判据：**耗时正好压着 timeout** 且断言本身没有时序含义 ⇒ 不是逻辑 bug，但也**不能靠重跑**。
  正解是**去掉边缘性**而不是抬 timeout：互不依赖的子进程用 `Promise.all` 并发，检查一条不少、
  墙钟从 12 轮延迟变成 1 轮。抬 timeout 只是把同一个 race 推给下一台更忙的机器。

- **`git ls-files` 型源码守卫对**未追踪的新文件**是盲的 —— 新增文件的 RFC「本地全绿」不等于 CI 绿**（RFC-269 实例）：`route-error-code-coverage.test.ts`（还有别的同类守卫）用 `git ls-files` 枚举 `src/routes/*.ts` 再扫错误码。新写的 `routes/codeHosts.ts` 在 commit 前是 untracked，`git ls-files` 根本不列它 ⇒ **连跑六次 `gate:local` 全绿**，push 之后 CI 第一次扫到它，两个未被测试点名的错误码当场红。gitleaks 同理（本地门禁压根不跑密钥扫描）。定式：**新增文件的改动，先 `git add -N <新文件>`（intent-to-add，只登记路径不暂存内容）再跑门禁**，让这类守卫看得见；或者提交后立刻补跑一次。判据：本地绿而 CI 红、且红在一个**本次新增**的文件上 ⇒ 先怀疑守卫的枚举源是 git 而不是文件系统。
- **别给「共享工作树里存在、但还没进版本库」的生产代码写测试**（RFC-319 实撞，2026-08-24）：多人并发树上，别人的新文件可能长时间停在 `??` 未追踪状态。你的 e2e 二进制是从**工作树**构建的（含它），CI 是从 **`main`** 构建的（不含它）——于是本机全绿、CI 报 `route-not-found` / `Cannot find module`，而你会先去怀疑平台差异或自己的判据。这是上一条「`git ls-files` 型守卫看不见未追踪文件」的**镜像**。**定式**：给一条端点 / 一个导出写测试之前，先 `git ls-files <实现文件>` 确认它在库里；为空就别写——那是别人的在制品，代提他们的文件违反并发纪律。已经写了就撤回，并把对应账本条目退回缺口状态。
- **测试夹具别长得像真凭据**（同一实例）：`glpat-` / `ghp_` 前缀的假 token 会命中 gitleaks 的 `gitlab-pat` / `generic-api-key` 规则，让 CI 的 Static scans 红。假凭据用中性前缀（`aw-fixture-…`），需要断言尾号时把有意义的尾巴留在后面即可。补充（2026-08-18，RFC-310 实锤三连）：①`idempotencyKey: '...'` / `deliveryKey: '...'` 这类**字段名带 Key 的普通字面量**同样命中 `generic-api-key`——豁免定式是**双保险**：当前行加行内 `// gitleaks:allow`（管未来编辑）+ `.gitleaksignore` 按 fingerprint 钉已推送的历史 commit（`detect` 扫全历史，改当前文件消不掉）；②`.gitleaksignore` 自己的**注释**也别写 `xxxKey: '值'` 完整形态——它进了历史后同样在 diff 扫描里命中规则，得再豁免自己（真实发生，连环两次修复 commit）；③**在仓库根新建通用名文件（`.gitleaksignore` 之类）前先 `git ls-files <名字>` 查存在**——Write 类工具对已存在文件会静默整文件覆盖，本次把仓库既有的 33 行历史豁免全部覆盖删除、CI 反而多红一轮才发现。
  补充（2026-08-24，RFC-319 第四次踩同一坑）：知道这条规则**不等于不会犯**——本地 `gate:local` 不跑密钥扫描，所以写用例时没有任何反馈，要等 push 之后 CI 才红。凡是本次改动里出现了「长得像凭据」的字面量（假 token、密钥、带 `Key`/`Secret`/`Token` 的字段值），提交前自己扫一次，10 秒的事：

  ```sh
  tmp=$(mktemp -d) && curl -fsSL \
    https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_$(uname -s | tr 'A-Z' 'a-z')_arm64.tar.gz \
    | tar -xz -C "$tmp" gitleaks && "$tmp/gitleaks" detect --source . --no-banner --redact
  ```

  注意它扫的是**全部历史**：一旦推上去，改当前文件消不掉，只能按 fingerprint 钉进 `.gitleaksignore`（上面那套定式）。

- **`bun test --randomize` 会打乱同一 describe 内的 test 顺序——journey 式测试的先后步骤必须收在同一个 `test()` 里**（2026-08-18 RFC-310 实锤）：`describe` 里第一个 test launch mission、第二个 test 拿共享 `missionId` 断言下一步，本地裸跑绿、gate 的 shard（强制 `--isolate --randomize`）里第二个先跑 ⇒ `missionId` 是空串、稳定红。定式：跨步骤共享可变状态的用例合并成单个 test；describe 级共享只放**只读**fixture（beforeAll 建好、任何 test 不再推进它）。 **2026-09-16 又撞一次，形状变了所以没认出来**（RFC-359 §5gk）：不是 journey 测试，是**架构守卫**——两条 `describeEachProvider` lane 各把自己量到的路由面写进模块级 map，比对写成**尾部另一个 `describe`**。「注册在后面」在默认顺序下确实后跑，本地怎么跑都绿；`--randomize` 下比对先执行、读到空 map，CI 当场红。同一条规矩，只是共享状态的生产者变成了 harness 的两条 lane、消费者变成了另一个 describe。改法也还是那条：把比对并进 lane 用例自己——记完就地判断「两条都到齐了吗」，**谁后跑谁负责比对**。
- **后台跑门禁时别接 `| tail`（或任何管道）—— 管道的退出码会把门禁的红吞成绿**
  （2026-08-11 实测踩坑）：`bun run gate:local 2>&1 | tail -40` 放后台，收到的完成
  通知是 `exit code 0`，因为 shell 取的是**管道最后一个命令**（`tail`）的退出码，而
  `gate:local` 实际 `exited with code 1`。当时据此以为门禁绿了，差点带着红提交。
  定式：**要么不接管道**（`bun run gate:local > <log> 2>&1`，再单独 `echo "EXIT=$?"`
  写进日志尾），**要么显式 `set -o pipefail`**。判据：后台门禁报绿但你没亲眼看到
  「全绿」摘要行时，一律回日志里 grep `exited with code` / `lane(s) failed` 复核。
- **启动任务的后端测试若不显式给 `appHome`，会往用户真实的 `~/.agent-workflow` 里写**（RFC-287 三轮门实测，真实 home 里已攒下 13 个残留目录才被发现）。`deps.appHome` 缺省回落到 `Paths.root`，而它只认 `AGENT_WORKFLOW_HOME` —— **只有 `scripts/test-backend-sharded.ts` 设这个变量**。于是 `bun run gate:local` 是干净的，而 `bun test <file>` 和 `bun run test:backend:serial`（CLAUDE.md 明写的诊断入口）会真的去克隆、留下 `repos/<hash>-<name>.partial-<ulid>/` 与 `scratch/<ulid>/`，**且无人清理**。`tests/setup.ts` 的泄漏守卫盯的是 cwd，看不到 home。**定式**：凡是会走 `startTask` / `materializeSpace` / `resolveCachedRepo` 的用例，在文件顶层建一个 `mkdtempSync` 的 `TEST_HOME` 并显式传 `appHome`，`afterAll` 删掉。**判据**：写完新的启动类用例后，跑一次 `ls ~/.agent-workflow/repos | wc -l`，前后数字应当不变。
- **`expect(err.message).not.toMatch(/some-error-code/)` 是空断言 —— 错误码在 `.code`，`message` 里一个字都没有**（RFC-287 三轮门实测，两条这样的断言被证明**恒绿**）。本仓的 `DomainError` / `ValidationError` / `ConflictError` 都是 `(code, message, …)` 形态。把实现改成**无条件抛出该错误码**——正是那条测试标题声称要防的回归——用例照样全绿。同源的坑还有正面版：`toMatch(/code|某句英文散文/)` 实际只靠第二个分支命中，于是它锁的不是契约而是**文案**，改个措辞就误红。**定式**：`catch (err) { code = (err as { code?: string }).code ?? (err as Error).message }`，然后 `expect(code).toBe('…')`。
- **反向断言（`not.*`）在「前提不成立」时会静默退化成 no-op，比漏测更危险**（RFC-287 三轮门实测）。例：一条锁「身份登记不得堵在克隆锁后面」的用例，全部预言力都建立在「那个不可路由地址会一直挂到 3s 超时、锁还握着」上。换成一个**快速失败**的远端（ICMP 立刻拒绝 / 走代理 / 被沙箱掐断），克隆在 200ms 就结束——**即便缺陷还在**，耗时断言也只有 1~3ms，照样绿。CI 的网络环境恰恰最容易触发这一支。**定式**：给这类用例加一句**前提复核**断言（`expect(cloneSettled, '前提不成立：锁没被握住，本用例此刻零预言力').toBe(false)`），让前提破裂时红在前提上，而不是伪装成通过。
- **本机 shell 带 `http_proxy` 时，「必然失败的克隆」会变慢并改变错误码**（RFC-370 v4 集中验证实撞，2026-10-19）：git 把 `http://127.0.0.1:1/…` 也送进代理，代理约 1 秒后回 503，而不是立刻「连接被拒」。`rfc370-selected-task-root-configuration` 的重试只给 500ms 克隆预算，于是在本机稳定得到 504 `repo-cache-locked`（期望 400 `repo-clone-failed`），CI 上无代理则全绿。判据：`git clone http://127.0.0.1:1/x` 单独计时，报错是 `returned error: 503` 而不是 `Connection refused`。定式：本地跑涉及网络 Git 的用例时 `env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY bun test …`。
- **源码锁的正则窗口 `{0,N}` 量到「刚好够用」等于埋定时炸弹**（RFC-287 三轮门实测两条，其一距离正好 400/400）。实测：在被跨越的那段注释里**加一个空格**就红；另一条 547/600，补一行中文注释（≈45 字）即红。而这类锁要防的是「失败码被改名」「钩子没接上」，与两处相距多远毫无关系。**定式**：窗口给 2~3 倍余量，或改用更贴近语义的锚（`summary: 'x'[\s\S]{0,80}message:`）。**判据**：写完 `{0,N}` 后量一下真实距离，比值 >0.8 就放宽。

- **`bun test` 把模块加载期 ENOENT 计「error」不计「fail」**：本地全量出现「N errors」必须**逐个查**——常见根因是源码锁（source-lock 测试）读了已删/搬走的文件。别当噪音略过，CI 会红。
- **`vi.mock('@/components/...')` 路径跟组件搬家**：移动/重命名组件后必 grep 全仓 `vi.mock('@/components/<旧路径>`，否则测试静默失配。
- **cwd 敏感测试**：用相对路径 `readFileSync` 的 source-lock 在 `cwd=packages/backend` 跑会恒红、在仓根 cwd 恒绿（CI 在仓根）。写 source-lock 用 `import.meta`/绝对根，别用相对 cwd。
- **前端测试跑 `vitest` 不是 `bun test`**：根 `bun test` 只跑 backend（bunfig `root=packages/backend/tests`）。改前端/clarify 必须 `bun run --filter @agent-workflow/frontend test` + 相关 Playwright e2e——否则漏检（RFC-132 两层回归漏检事故）。
- **CI path filter 完备性 = 依赖闭包问题**，不是加几个 glob。且**触发 ≠ 真测**：若 live 套件自拼 argv 直接 spawn、绕过生产链（如 `buildBusinessSpawn`），即便触发也测不到 drift、全绿无意义。改 path filter 要沿依赖闭包核算，并确保有一条走生产链的 case。
- **`windows-platform.yml` 的套件清单和 push 路径过滤是两张表，要一起登记**（RFC-371 v2 实撞，2026-10-14）：把新测试加进「RFC-254 platform suites」那条 `bun test` 命令，只说明它**会**在 Windows 上跑；push 触发靠前面 `paths:` 的逐条清单（`push` 与 `pull_request` 各一份）。只登记前者，改这批测试或它测的源码时 Windows 作业根本不触发，Windows 专属的红要等夜间定时或手动 `gh workflow run windows-platform.yml --ref main` 才看得见。
- **Actions 的 `needs` 是关键路径依赖，不是日志排序工具；matrix job 还是一个整体依赖**：一个 job 若只读 checkout、不消费上游 artifact，就不该为了“界面从上往下好看”去 `needs` 全测试矩阵。2026-08-07 连续 6 次成功主 CI 实测：单测矩阵在 342–417s 已结束，`build-binary` 再串 153–196s、Playwright 再串 231–265s，总墙钟被拉到 746–880s；把独立构建放回 workflow root、只保留真实的 `e2e -> build-binary` artifact 边，按同批耗时关键路径降为约 397–458s，门禁集合逐字不减。但真实 artifact 边也要按消费粒度拆：三 OS 的 `build-binary` 放在同一个 matrix job 时，GitHub 只向下游暴露整个 job 的完成态，Ubuntu/Windows E2E 仍会等最慢或排队最久的 macOS build。run `32807941954` 实测 Windows build 在 04:13:38 已结束，macOS build 到 04:24:27 才结束，七条 E2E 全部到 04:24:29 才启动，而最终关键腿正是 Windows。定式是三个 OS 各一个 build job、各自只接同 OS E2E；公共 steps 用 YAML anchor 保持逐字同源，最后另设一个 `always()` + 逐结果 `success` 判定的稳定汇总 job，既消掉跨 OS barrier，又让分支保护只依赖一个不会随 matrix 展开/改名漂移的终态 context。拓扑要加源码守卫，防后续“为了排序”把瀑布接回来，或新增 job 时漏进汇总门。
- **E2E 分片数是按托管墙钟校准的容量 ratchet，不是永久常量**：分片少会把新增用例全堆回单腿，分片多又会让 macOS/Windows runner 排成波次；只看 YAML 里的 job 数猜不出来。2026-08-25 的两个连续终态 run `32813031397` / `32814714841` 已把 PR 档量到 **621–627 条**：Ubuntu 两片各 310–314 条，最慢 8.0m；Windows 三片各 192–221 条，最慢 8.6m。于是从 2/2/3 只加一档到 Ubuntu/macOS/Windows **3/3/4**（10 job，仍低于旧 4/4/4 的同步 12-job 波次），平台、用例、重试、trace 与失败语义一项不删。这里的安全判据不是“总数看起来差不多”，而是每个 OS 的 matrix 必须完整枚举 `1..M`、命令分母必须同为 `M`，并由源码守卫同时钉死；性能判据则只能看包含该拓扑的 GitHub 终态 run 的 DAG 墙钟，不能拿单腿 CPU 时间冒充整条 CI 变快。2026-10-30 macOS 由 3 加到 4（3/4/4，11 个 job）：八次绿 run 里 macOS 最慢的一片用了 20 分钟预算里的 14～19 分钟；run `40976668372` 的 runner 整体慢 1.5 倍（151 条共同用例的耗时中位比 1.50），shard 2/3 在 20 分钟处被取消。照「加 runner、不动预算」加一片。
- **SQLite 事务（含 SAVEPOINT）里先读后写，不会等锁**：WAL 库上，事务里第一条语句若只读主库（例如 `INSERT INTO temp SELECT … FROM main`），连接就持有读快照；之后的写要把读升级成写，SQLite 对这次升级**不调 busy handler**：别人正持写锁时立刻 `SQLITE_BUSY`，别人刚提交完则是 `SQLITE_BUSY_SNAPSHOT`，`busy_timeout` 设多大都没用。没开事务的单条写语句不受影响（它在拿锁前不持快照，会按 busy handler 重试）。2026-10-30 实撞：e2e 夹具 `patchAggregate` 往运行中的 daemon 库里打补丁，偶发 `database is locked`（diagnose-repair）。修法：让事务的第一条语句写主库（`DELETE FROM t WHERE 0` 不动任何行，但会先按 busy handler 拿写锁），或在不嵌套的地方用 `BEGIN IMMEDIATE`；回归见 `packages/backend/tests/e2e-sqlite-fixture-lock-contention.test.ts`。
- **`BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`**：跑「验证子进程零写入」的只读测试要关 Bun 自身转译缓存，否则误报写入。
- **`bun audit` 的 flag 是显示层过滤器，不是门禁**（bun 1.3.13）：`--audit-level` / `--ignore` 按 `--help` 原文只影响**打印**；退出码只反映「bun 有没有成功解析出公告」。更糟的是 registry 回 gzip 时 **bun 自己解不开**——把压缩响应体原样倒进 stdout（日志里那堆乱码就是它）、stderr 写 `audit request failed to parse json`、exit 1，而且那段 gzip **尾部截断**（严格 `gunzipSync` 报 `unexpected end of file`，得用 `Z_SYNC_FLUSH` 兜）。后果：CI 的 audit gate 时红时绿取决于 CDN 给不给 gzip，加多少 `--ignore` 都修不好，绿的时候也没在把关。修法是自己解压 + 自己判定（`scripts/audit-gate.ts`），**别再往那条命令上加 flag**。
- **静态分析工具拿错 tsconfig 会「静默失明」而不是报错——绿灯不等于干净**：dependency-cruiser 的 `options.tsConfig.fileName` 原本指向 `tsconfig.base.json`，而 base 里 `paths` 出现 **0 次**（`@/*` 只定义在各 package 自己的 tsconfig）。于是每条 `@/...` import 都 `couldNotResolve` 被**从图里丢掉**，`bun run depcheck` 两年报 0 违规——实测后端 **3365 / 5384 = 62.5%** 的依赖边门禁根本没看见，换对 tsconfig 后立刻暴露 19 条真实违规（18 个 runtime 环 + 1 条 services→routes）。最毒的是绕环最常用的写法 `await import('@/services/…')` 100% 落在这个盲区里，于是「工具 + 约定双保险」实际退化成纯人肉约定。**通用判据：任何吃 tsconfig 的分析器（depcruise / madge / knip / ts-morph 脚本），上线时必须断言"未解析的第一方边 = 0"，并把这条断言做成棘轮**——只统计违规数不统计「我看见了多少」，等于让工具用沉默替你签字。顺带三个实测坑：①`enhancedResolveOptions.alias` 不被 depcruise 的 schema 接受（`must NOT have additional properties`），②它解析 tsconfig 的 `extends` 基准目录不对（传 `packages/backend/tsconfig.json` 会去找 `packages/backend/tsconfig.base.json` 报 TS5083），③临时 tsconfig 放到包目录外必须写**绝对** `include`，否则 tsc 报 TS18003。正解见 `scripts/depcheck.ts`（每 package 各跑一次 + 生成扁平化绝对 baseUrl 的 tsconfig + 配置侧 fail-closed）。2026-08-03 架构审视 A1 / WP-0。
- **排除一条失败前先问「它后面那条会不会顶上来」**：同一个 spec 文件里的用例是**串行**跑的，首条失败之后其余往往报「did not run」——于是一个文件里三条同源的失败，看起来只有一条。把第一条排掉，第二条立刻变成新的失败，**那不是修，是把问题往后挪一格**（RFC-254 T31 实测：排掉 `rfc250-workflow-camera:823` 后 `:831` 当场变红，而且在 POSIX 上同样如此，所以它压根不是平台问题）。判据：排除前先带着排除在**本机**跑一遍那个文件，看剩下的是不是真的绿。顺带，同一批排除里不同条目**可以是不同形状**——一条坏六条好的按标题排、三条同源的按文件排——但每条都要说明为什么，并让棘轮核对它**实际移除了几条**。
- **Playwright 的 `--grep` / `--grep-invert` 同时匹配文件路径和标题**：所以一个看着像文件名的片段会排掉整个文件。实测差别很大——按文件名排那两个 spec 会移除 10 条而不是 2 条，其中 8 条本来是过的。想排一条就写标题，想排整文件就写文件名，别靠猜。

- **允许列表按「文件」排除 vs 按「违规」排除**：上面那条顺带修掉的老写法是 `from.pathNot: ['^…/services/(agent|agentDeps)\\.ts$']`——排除的是**文件**，等于连带放过未来经过该文件的**每一个新环**，而新环恰恰最爱从 `scheduler.ts` / `task.ts` 这种枢纽长出来。换成按 `(规则, 起点, 终点)` 三元组精确匹配后，允许列表还能加一条真棘轮：**条目不再触发就让门禁红**（环拆掉了却留着条目 = 重新开口子）。同一形态适用于任何「已知问题清单」型门禁（`scripts/audit-gate.ts` 的 `IGNORED_ADVISORIES` 已有 `staleIgnores`，可对照）。
- **外链检查红了先分清「链接坏了」还是「网络断了」**：lychee 的 `--accept 200,206,403,429` 只能吸收**有 HTTP 状态码**的噪音；`Network error: Connection reset by peer (os error 104)` 压根没有状态码，任何 `--accept` 都盖不住它。判据是本地 `curl -s -o /dev/null -w '%{http_code}'` 连打三次——全 200 就是 CI 侧瞬时网络，属环境。**处置不是重跑**（CLAUDE.md 禁止「重跑就过」当依据），而是给检查器加 `--max-retries` / `--retry-wait-time` / `--timeout`。2026-08-02 `w3c.github.io` 就这样弄红过一个只改了两个 i18n 文件的 main run。
- **用错 runner 的表现是「挂死」不是报错**：`cd packages/frontend && bun test`（上一条说的那个错法）不会干脆失败，而是刷 `ReferenceError: document is not defined` 后长时间不退——正确的 `bun run --filter @agent-workflow/frontend test` 全量只要 ~60s。**跑套件卡住先怀疑 runner 用错，别当 flaky**（RFC-230 session 因此空等 2h37m）。
- **`长任务 | tail -N` 会让你全程失明**：tail 要等 EOF 才吐字节，后台跑的全量测试在结束前输出文件恒为 0 字节，「没输出」看起来和「还在跑」一模一样。长任务全量落盘再取尾（`> log 2>&1` 后 `tail`）。判断进程死活看 **`ps -o etime=`**，不看输出有没有内容。
- **给「遍历全部源码」型守卫显式的墙钟预算**：这类测试（AST 全树扫描、依赖图、指纹多重集）的成本随仓库增长，而 bun 的默认 5s 是个与它无关的数字。空闲机器 1.6s 看着很安全，四分片并行的共享 runner 上就会超时——报出来是 `timed out after 5000ms`，**不带任何断言信息**，读起来像挂了而不是像慢了。写显式预算并注明「这是墙钟允许量，不是对扫描器变慢的容忍」。
- **复杂度守卫别拿墙钟毫秒当判据，比「倍率」**（2026-09-17 收，同一条用例假红两次）：上一条讲的是「扫描型守卫要有预算」；这条讲的是**另一类**——判据本身就是时间的那种。`rfc349-target-coverage-linear-grouping` 原断言「1 万个分片 < 150ms」，防 `finalizeSchema` 的收据分组回到 O(k²)。它在 `0e2343757`（2026-09-06，macOS 分片 1/4）与 `b4b1b4cfc`（2026-09-17，macOS 分片 1/6）各红一次，**两次量到的都是 182ms**，而本机连跑五轮是 **1.5ms**。150ms 名义上有 100 倍余量，实际却架在一个 **1.5ms 宽的窗口**上——一次 GC 停顿就够越线（两次落在同一量级，正合「同等堆规模的一次 full GC」的形状）。**墙钟阈值把「复杂度」和「这台机器此刻有多忙」混成一个数**，注定间歇假红；而假红会把人训练成「重跑就好」，真的复杂度回潮反而被淹掉。**正形态是量同一形状的两个规模、断言耗时倍率，再拿大规模与一份线性参照相比**：k 与 8k，线性约 8 倍、二次方约 64 倍，判据取几何中点 **21**；两个规模**交替**测（某段时间的整体变慢两边同吃，被比值约掉），每个规模取**多轮最小值**（停顿只抬高某一轮、压不低任何一轮，最小值对它免疫）。**只看倍率不够**：被测函数有一截与规模无关的开销，机器忙时小规模的二次方耗时又大半花在分配与回收上，倍率会塌——2026-12-25 把分组改回 `set(id, [...current, receipt])`，安静时量到 52.3 倍，负载下只有 7～20 倍，21 的判据放它过去。所以还要量**同一台机器上的线性参照**：把同一批输入解析、按表计数，重复 10 遍，大规模耗时不得超过它的 12 倍（线性实现 1～4 倍；二次方里展开写法 `[...current, receipt]` 60 倍以上，`concat` 写法只有约 25 倍，12 仍拦得住）。**参照要与被比的那一段一样长**：起初只跑一遍（约 5 毫秒，判据 100 倍），处理器被间歇拿走时它整段落在没被打断的一片里，几十毫秒的大规模却每轮都被打断，取最小值也救不回来——容器限 0.2 核，线性实现九次里有五次被判成二次方（114～144 倍）；重复 10 遍之后，同样条件下八次都不红（1～4 倍）。遍数改回 1 在不忙的机器上看不出来，所以遍数与倍数另有一条用例一起钉住。**不要另配绝对毫秒的「失控闸」**：这条用例配过一道 4000ms 的，说好不参与判定快慢，macOS 夜跑上线性实现单轮 4105ms 照样把它撞红。轮数用时间预算收住，至少两轮（一轮没有最小值可取）。判据自己也要有用例：每轮耗时给定、时钟是假的，里面放**真的量到过**的数，不要只放理想的 8 与 64。**变异实证要在忙的机器上也做一遍**，安静时会红不等于夜跑上会红。
- **断言只打印「违规的名字」= 失败时什么都没说，而且会把人引向错误的子系统**。`expect(blocking.map((v) => v.id)).toEqual([])` 读起来很干净，红的时候只给你 `+ Array [ "color-contrast" ]`：哪个元素、什么前景/背景色、实测多少、要求多少，一个都没有。RFC-254 里这条造成的代价是：**四次 CI 红 + 两版 backlog 记录 + 一个「Windows 渲染差异」的假设**，而真相是一条谁都能复现的 WCAG AA 违规（白字压 `#16a34a` = 3.29:1，要 4.5:1）——把节点与颜色打出来之后**本机第一次跑就红了**。判据：**任何「断言某个集合为空」的守卫，失败消息必须带够定位信息**（元素 / 数值 / 来源），否则它只能告诉你「有问题」，不能告诉你「是什么问题」，而人会拿观察到的巧合（只在某条腿红、时红时绿）去补那个空白，补出来的多半是错的。本仓的 axe 侧已收进 `e2e/axe-blocking.ts` 的 `describeBlocking()`。
- **Windows 的 Bun 上，事件循环空了之后 unref 掉的定时器永远不触发**——两张脸都会咬人：①`Promise.race` 里 unref 的 deadline（`new Promise(r => { t = setTimeout(() => r(false), ms); t.unref() })`）在被 race 的 promise 永不 settle 时，整个 await 冻死，`bun test` 表现为**整个 runner 卡住不换文件**（RFC-254 期间「后端全量卡死在 181/1033」悬案即此，15 行探针可复现，macOS 同用例 22ms 过）；②`AbortSignal.timeout` 内部同为 unref 语义且不给句柄，只 await 它的 abort 一样冻死。**规则：await 依赖的 deadline / sleep 不许 unref，settle 路径上 clear**；fetch 超时用 `platform/contracts/timeoutSignal.ts`（ref + 显式 cancel），不用 `AbortSignal.timeout`。守卫 `rfc254-no-unref-deadline-guard.test.ts` 双禁两种形态。注意区分：**周期性 GC/interval 的 unref 是对的**（不该把 daemon 钉着不退）、`child.unref` 是另一类（不让僵尸钉住进程）——判据是「有没有 await 依赖它触发」。
- **bun 报表里的每条耗时**含* beforeEach/afterEach*，**而默认 5s 超时只管 test body**——所以别拿报表数字给「哪些测试贴着上限」排序。直接探针实测：3s `beforeEach` + 3s body，报表打印 **6.02s，测试照样 pass**。真实后果两个方向都有：把重活放 `beforeEach` 的文件报表数字很大而风险低（`git-repo-cache` / `clarify-inline-isolated-parity` 在 CPU 打满的 Windows 上报表 5.5–6.0s，两轮都没红）；反过来在 body 里做真 I/O 的文件报表值≈body 值，4947ms 那条就是真的会红（`rfc130-node-isolation`，同负载 3 条超时）。**判据是「body 里做了多少真 I/O」，报表数字只配当粗筛。**
- **上一条的严重版：超时的测试如果「持有一块工作区」，它会把还在跑的东西一起带走，而报错点名的是错的子系统**。bun 判超时后会**回收该测试的子进程**，于是 RFC-254 T32 里出现这条链：在飞的 `git rev-list` 收 SIGTERM（`exited 143`）→ `seedWorktree` 认为基线解析失败并抛错 → `createFusion` 的 `finally` 删掉它仍持有的 fusion work dir → 而**该测试此前已经启动的任务还在被调度**，于是 iso 从一个已被删除的目录上建，报出 `git worktree add (iso): fatal: cannot change to '…'` / `workspace-missing: canonical worktree does not exist` / `TypeError: … 'task.worktreePath'`。**这四行点名的全是 git，真正的主语却是「这个测试文件没声明预算」**——它一度被立成一条「Windows 上 git worktree 坏了」的 P1。**判据**：看到 git 报「路径不存在 / 对象解析不了」，先查同一批日志里有没有 `exited 143` 或 `this test timed out`；有就先修预算再谈缺陷。**预防**：凡是「真的起任务 / 真的建仓 / 真的拉子进程」的用例，文件顶上写 `setDefaultTimeout(60_000)`（先例：`task-start-pre-worktree` / `clarify-review-combination-scenarios` / `fusion-engine`），别让它贴着默认 5s 跑——安静机器上 1.5–3.4s 看着安全，那已经是预算的 30–70%。**又一例（2026-08-25）**：`rfc321-cached-repo-refresh-credential`（Codex 提交时没写预算）body 里 init / commit / bare clone / 经 smart-HTTP 冷 clone / 再 fetch，**绿的时候** Ubuntu 3.4s、macOS 4.0–4.6s，macOS 分片 3 以 5019ms 翻红，随后 `killed 1 dangling process` + afterEach 删夹具 + 被判超时的 body 跑到 `expect` 抛成「Unhandled error between tests」——三行都点名 git。接手 Codex 提交的「真跑 git」测试文件时先看顶上有没有预算。
- **`architecture/guard-manifest.json` 里有一批「手工维护格」，重跑 census 不会带上它们**（2026-09-18 实撞，推红一次）：`corpusScanner` / `minCorpusFiles` / `assertsAbsence` 这几格是**种子**，`scripts/architecture-census.ts` 读它、原样写回，**不重算**。于是「改完代码跑一次 census」这条定式在它们上面**不成立**：本地跑的那几个账本守卫全绿（它们读的是别的账本），推上去 CI 才在`rfc317-guard-corpus-floor` / `rfc317-guard-negative-fixture` 上翻红。触发条件很平常——守卫的扫描形状变了（本次：从「扫一个目录」变成「读一个文件」⇒ `corpusScanner` 该翻 false），或者给守卫补了一条空集断言（⇒ `assertsAbsence` 该翻 true）。**定式**：动了任何 `GUARD_FILE_NAME_PATTERN` 命中的测试文件（名字里带 architecture / boundary / ratchet / lock / guard / invariants / preflight / callsite / extinction；`block`、`clock`、`deadlock` 里的 lock 不算）之后，**把 `tests/architecture/` 整目录跑一遍**（69 个文件、分片 8 个一批约两分钟），别只跑你以为相关的那几个；真值可以用 census 导出的 `isCorpusScanner` / `assertsAbsence` / `corpusFloor` 三个纯函数直接算出来对账。
- **退役一份实现时，守卫的「语料」会静默缩小——抽取器只认一种写法的那些尤其危险**（2026-09-18 RFC-359 第 8 刀实撞）：`rfc317-transition-table-oracle` 靠 AST 抽 `trySet({ to, allowedFrom })`（当时写作 `setTaskStatus`，RFC-733 删除了那份旧写点）这种**调用参数对象**来数「CAS 站点」。合并两份修复实现、退役其中一份之后，语料从 **35 掉到 15**——而掉走的那 20 个正是这条预言头注释里逐条点名的**反例来源**。留下的那份把同样的 `(from, to)` 放在 `kind: 'task-transition' 的动作描述符里，一样静态可知，抽取器却看不见。**症状是「守卫还绿着，射程却少了一半」**，比红更难发现：只有「语料非空」那条下限断言偶然挡了一下（`>= 35`变成量到 15）。**定式**：①这类守卫必须有「语料下限」断言，且下限要够高、能在射程塌一半时报出来（只写`> 0` 等于没有）；②被测实现换写法（哪怕只是把参数对象挪进一个描述符）时，要回头问一句「原来那个抽取器还认得它吗」；③给抽取器补第二种形态时，把两种形态各写一条自证 fixture，别让「只认一种」再次静默发生。本次补上第二种形态后语料回到 28，三条越界边按新锚点重新入账。
- **源码锁的锚点文件被删掉时，要跟着实现走、不是删条目**（同一刀，8 处）：`lifecycle-repair-grep-guard`（不许裸写 node_run 状态 / 不许 delete）、`rfc165 A7c`（会复活执行的修复选项必须盖章）、`rfc193 case 8d`（S1 的 scopeRoot 要按 wrapper 血缘推导）、`s13 G5`（fork 排序不得回来）这些锁**锁的是行为约束，不是那个文件**。实现搬家 / 合并时把锚点换到留下的那一份，约束就继续生效；顺手删掉条目则等于把约束一起退役——而这次重挂锚点**当场照出一处真缺陷**：留下的那份 S1 直接传 `task.worktreePath`，正是 case 8d 明令禁止的写法（wrapper 内的评审修复会落在任务根而不是 iso 工作树上）。
- **搬迁把调用从标识符改成经 binding / 端口的属性调用时，AST 抽取器同样会漏站点，转发层还会被记成新站点**（2026-10-31 RFC-402 集中验证实撞）：上两条讲退役实现时语料缩小，搬迁还会改变调用形状。`runAssembly` 迁入 `engine/kernel/` 后，kernel 经 `args.binding.createLocalEffectAttemptObserver(...)` 调用观察者，RFC-328 effect 账本只认标识符调用，原站点「消失」，infrastructure 里那层一行转发反倒成了未分类的新站点；按文件路径取语料的源码锁（RFC-188 / 292 / 345）在主体搬到新文件后直接扫不到；RFC-317 的 `casSites` 按 `file:line` 字符串排序，新用例按数字行号写期望也会红。**定式**：①搬迁前对 tests / `.github/workflows` / scripts 全量 grep 被搬文件的路径与被调函数名，列出要改指的守卫；②AST 账本把新的属性调用形状显式识别为原站点，转发层只接受「原样转发」并补负例（改写参数、删观察者调用、附加字段），不靠放宽匹配；③CI `paths:` 过滤与 JSON 账本按原格式改，不要整文件重排。
- **负例在整份 live corpus 上反复跑同一个全量 AST 扫描，本机几秒、Windows runner 就超 bun 默认 5 s**（2026-10-31 RFC-403 实撞）：新结构锁的 owner 检查每次调用都按 6 个 helper 各遍历一遍 task-execution 全部文件，两个负例共调用约 50 次；本机 3.0 s / 2.5 s 能过，windows-platform `41279488331` 上 6.1 s 超时（`d18850d35` 修）。**定式**：负例只替换或新增少数文件时，把逐文件扫描结果按 `SourceUnit` 对象缓存（`WeakMap`），每个文件一次遍历收集全部目标名；计数保留原语义。本机用例超过 1 s 就要按 Windows 约 2 倍的余量重新估算，不靠调大超时。按名字逐个做全量声明扫描也一样（RFC-487：④ 对 4 个名字各解析一遍全部约 3,200 个生产文件，负载下 8.7 s 超默认 5 s；本地前几轮都给了 60 秒单条时限，直到按 CI 跑法跑文档批才现形）：先按文本筛出含该名字的文件再解析，文件文本只读一次。
- **主体搬出一个文件后，按显式文件清单做「不得出现」扫描的守卫会静默失去对它的覆盖**（2026-11-01 RFC-405 漏、RFC-406 补）：RFC-395 checkpoint 边界、RFC-285 B3、RFC-321、RFC-359 W5-T19b 都把 `nodeMechanics.ts` 列进清单做缺席断言；agent 主体迁出后清单里只剩 workgroup host，断言照绿，agent 主体却不再被扫。「锚点有没有从原文件消失」这类检查抓不到它——缺席断言本来就该在原文件里找不到。**定式**：搬主体前 grep 所有提到原文件路径的测试，逐个判断它是在找「存在」（改指新 owner）还是在扫「缺席」（把新 owner 加进清单）；后一类漏改永远不会变红。
- **端口类型用 `typeof` 引用 `services/` 的实现、或从别的 context 的合同 `Pick`，会给 application 层新增 R2 边或 off-DAG 文件边**（2026-11-01 RFC-405 实撞）：两本账都是只减不增，集中验证当场判红（8 条 R2、off-DAG 文件边 54 → 55 超 counts 上限）。**定式**：端口声明 consumer 自有的结构类型，只写主体实际用到的字段与签名；真实实现在 composition 绑定里交进去，由编译器检查它满足端口——联合类型这类需要两边一致的定义在 TE 侧留一份，绑定的赋值会在对方扩出新成员时报错。
- **负 fixture 判据认不出「import 进来的语料常量」**（2026-11-01 RFC-405 实撞）：`rfc317-guard-negative-fixture` 按「断言主体是不是经 `readFileSync` 一类调用读出来的」区分真实语料与伪造源码。把锁改读 helper 导出的组合常量后，`occurrences(常量, '源码片段')` 这种主体里带源码片段的断言被判成负 fixture，账本 `negativeFixture` 对不上。**定式**：断言主体里要拼源码片段时，在测试文件内用 `readFileSync`（或本文件的 `read` 包装）读 owner；`expect(常量).toContain(…)` 这种主体只是标识符的不受影响。
- **把 helper 挪进「新文件」也会新增文件边：精确账本按文件对记账**（2026-11-01 RFC-407 集中验证前拦下）：`sourcePortKindOf` 先放进新开的 `composition/fanoutSourcePortKind.ts`，它 import 的两个 `services/` 模块在模块层面早有依赖，可 R2 / off-DAG 这类账本按「文件对」记，新文件就是两条新边，只减不增的账当场会红。**定式**：搬出的 helper 优先放进已经 import 同样模块的现有文件（先确认不成环），或把依赖改成端口参数；只为整洁新开文件前，先数它带来的新文件边。
- **语料常量彼此重叠时，同一个计数里不要并用**（2026-11-01 RFC-407）：`LEAF_NODE_SOURCES` 收了 fanout 两条线，`WRAPPER_MECHANICS_SOURCE`（`wrapperMechanics.ts` + 两条线）也收了；把两者拼进同一次计数，两条线各算两次，计数锁会莫名其妙地翻倍。**定式**：往共享语料常量加文件时，grep 把它与别的常量拼接的消费者；只需要原文件本身时直接读原文件，不用复合常量。
- **N 个调用点收进同一个绑定委托后，按站点计数的锁会下降：改成逐线钉住，不放宽阈值**（2026-11-01 RFC-405 / 406 / 407）：live capture 直传点 4 → 3 → 1、`canonRepos: state.repos` 4 → 2，不是覆盖变少，而是几条派发线都经绑定的同一处补字段。**定式**：把计数换成两组断言——每条线只经端口发起（`ports.runtime.runAgent(`、`workspace.createIsoUnderLock(` 各一次）且自己不再带该字段；绑定那一处确实带上它。意图不变，射程不缩。
- **计划任务（nightly / evidence）红在你的 SHA 上，先在 exact SHA 本机复现再二分**（2026-11-01 定时 postgresql-evidence 实撞）：两次运行之间常隔着几个会话的几十个提交，「红在谁的 SHA 上」不等于「谁引入的」。共享工作树不建 worktree，可以 `git archive <sha> | tar -x -C <scratchpad 目录>` 导出，`bun install --frozen-lockfile` 后编二进制跑同一个 harness（小规模档即可），几个二分点并行；加 `--keep-home` 留下 daemon 日志，往往直接看到根因。这次是维护 Worker 的 init 帧 schema 为 strict，共享配置 schema 新增的可选键 `databaseName` 被带进帧里就整帧被拒（zod 的 strict 只看键在不在，值为 `undefined` 也算），二分到并发 RFC-398 的 `cc81d09c4`。
- **改了接收者名，按紧邻形态计数的源码锁会数少**（2026-11-01 RFC-408 集中验证前拦下）：`opts.persistence.…` 换成更长的 `ports.persistence.…` 后，prettier 把其中一处调用折成 `trySetWhenNoManualQuestionParks(\n  {`，按 `\(\{` 计数的锁从 4 掉到 3。**定式**：搬迁时把计数正则写成容忍空白的 `\(\s*\{`，并在格式化之后再核一次计数，不能拿格式化前的数字当预期。
- **结构守卫必做变异实证**：加 grep/AST 守卫后，改坏源码断言必须看它变红；否则守卫是空的。表级锁（一次锁一类）优于文件级——注释里的字面量也会踩表级锁（RFC-072 事故）。
- **变异实证的还原步骤要用绝对路径，并且**逐字 diff 核对**——`cd ..` 很容易落错目录**（RFC-287 三轮门实撞，三条变异的还原全部静默失败）。写成 `cd packages/backend && bun test … ; cd .. && cp /tmp/x.bak packages/backend/src/…` 时，`cd ..` 从 `packages/backend` 回到的是 **`packages/`** 而不是仓根，于是 `cp` 报 `No such file or directory` ——而这行 `cp` 的失败混在一大段输出里毫不显眼，**变异就留在了生产代码里**。更糟的是下一条变异接着施加，等于叠加。**定式**：备份与还原一律写绝对路径（`R=$(git rev-parse --show-toplevel)` 开头取一次）；还原后不要只 `grep -c` 关键字（改动可能不止一处），直接 `diff <(cat /tmp/x.bak) <file>` 求逐字一致再继续。判据：还原那步的输出里必须有一句明确的「一致」，没有就当没还原。
- **变异实证跑在编译产物上时，还原源码之后必须重新构建**（RFC-319 实撞，2026-08-24）：e2e 的 daemon 是 `bun run build:binary:e2e` 出来的**二进制**，Playwright 不看源码。施加变异 → 构建 → 跑红 → `cp` 还原源码 → **直接再跑**，跑的仍是含变异的那个二进制。症状极具迷惑性：`git diff` 干净、`grep MUTATION` 为 0，用例却红在一条你刚写对的断言上，很容易反过来怀疑判据、甚至去「修」一段本来正确的生产代码。本次是给 `localStorage.removeItem` 打桩抓调用栈，看到清 token 发生在 WS close 处理器里，才认出那是上一轮的变异还在二进制里。**定式**：还原与重新构建写成同一条命令（`cp /tmp/x.bak <file> && bun run build:binary:e2e && bunx playwright test …`），别让「还原」和「重跑」之间存在一个可以忘掉构建的缝。前端改动同理——它也被打包进同一个二进制。
- **做变异实证时别用 `git checkout` 还原「未跟踪文件」**：新写的文件还没进版本库，`git checkout <file>` 报 `did not match any file`——配上顺手加的 `|| true` 就**静默什么也没做**，于是下一轮「restored」跑出来的其实是**带着变异**的结果，你会照着它报一个假的通过。还原用 `cp` 备份（变异前先 `cp x /tmp/x.bak`），并让最后那次「restored」跑出的数字与基线**逐个数字核对**——对不上就是没还原干净。
- **变异实证之前，先不带变异把那几条用例跑绿。** 2026-12-27：两条新写的用例落库就错，不带变异也是红的，三处变异于是都“抓到了”。植错脚本开头先空跑一遍，不是全绿就停；报“抓到”时看一眼红的是哪一句断言。
- **「写了规则 + 单测绿」≠「接上了」**：脱敏/校验这类横切规则，单测测的是**函数**，接线是另一件事。RFC-247 里 `redactMcpRecord` 与 `redactStdout` **各自**都是「定义了、单测了、零调用方」——`GET /api/mcps/:id` 一直原样吐 `config.env`/`oauth.clientSecret`。单测不会红，因为它没在测出口。**收尾必须从 AC/需求反查「谁调它」**（`grep -rn '<fn>' src | grep -v '<定义文件>'`，命中为空即未接线），或把出口写成唯一入口（`serializeXForActor(record, source)`）让调用方无从绕过。
  **成规模地查它**（RFC-304 实测，一次扫出 61 处生产不可达、6 个整文件零导入）：对目标目录每个
  `export function` 走三步——①除定义文件外全仓零引用 ⇒ 候选；②**本文件内**也无人调用（被同文件
  入口调用的只是「为测试而 export」，行为仍可达）；③两条都为零 ⇒ 生产不可达。只做第 ① 步会把
  大批纯函数误报成缺陷，第 ② 步是必须的。判据反过来也成立：写新模块时**接线与实现同一个
  commit**，或至少有一条用例从**入口**（路由 / 调度器 / 启动流程）打进去。
- **上一条的镜像：迁移「只删调用方、不删实现」，残骸会被它自己的测试续命**。RFC-247 T4 把权限门迁到 `registerRoute` 后删的是 `server.ts` 里的**挂载**，`auth/permissions.ts` 那 202 行实现原封留下；此后全仓零生产引用，唯一 import 是 `rfc247-verb-for-route.test.ts` 那条逐行测试——覆盖率报表上它一直是绿的、看起来还像一条权限不变量锁。代价是它**在教育后来人**：文件头断言「server.ts 的手挂网关 still runs alongside 迁移后的路由」（同一时刻 server.ts 明写 GONE），而 `verbForRoute` 悄悄成了「路由 → 权限点」的第二份、无人执行、无人比对的事实源（与真实声明分歧 7 条）。**判据**：迁移收尾时对被替换的模块跑 `rg -n "<导出名>" packages e2e scripts | grep -v "<自身文件>"`，若命中**只剩测试文件**，那不是「还有人用」，是死码 + 假合格证，删。删完补一条「不复辟」ratchet（`tests/route-gate-single-source.test.ts` 是范本）并做变异实证。2026-08-03 架构审视 G0。
- **改符号前先 grep 测试源码锁**：改函数/常量名前全量盘「锁住旧接线的测试」，定向重跑集 = grep 命中集；否则本地绿、CI 红（他人 source-lock 锁了旧名，2026-07-08 三连事故）。
- **`e2e/` 在 workspace typecheck 之外**：删/改 wire 字段能过所有本地门却红 Playwright CI；推前 grep `e2e/` 找该字段（inline response 类型 + 断言都要改）。
- **CI 根 `bun test` 只跑 backend**（bunfig `root=packages/backend/tests`）；shared 测试单独跑且含一个**已知陈旧** `memory-schema` 红（RFC-101 `fused`，在 CI 之外）——忽略它，别「修」他人代码。
- **本机 `protocol.file.allow=always` 掩盖 submodule CI 红**：`file://` submodule 测试本机恒绿、CI 恒红；测试须自注入 `GIT_CONFIG_GLOBAL`，复现用 `GIT_CONFIG_GLOBAL=/dev/null bun test <单文件>`。
- **`sqlite3` CLI 默认 `busy_timeout=0`，直写运行中 daemon 的 DB 必炸**：e2e 用 `sqlite3` 往活着的 daemon 的 `db.sqlite` 里种状态（`e2e/command.ts:runSqlite`，diagnose-repair / lifecycle-diagnose / rfc229 / business-workgroup 都在用）。daemon 侧有 `PRAGMA busy_timeout = 5000`（`platform/persistence/sqlite/databaseClient.ts`）会等写锁，**CLI 侧不等**——只要 daemon 那一刻在写，fixture 立刻 `Error: stepping, database is locked (5)`，表现为「随机某个 shard 红、重试还红」（nightly e2e-webkit run 30440683412：`diagnose-repair` 的 `afterEach` 清理撞上刚点下去的 repair 写）。**测试进程直连生产 DB 文件一律显式设 busy_timeout**，且要小于命令自身的超时，否则 wedge 时拿到的是 SIGTERM 而不是 SQLite 诊断。注意 WAL 不救这一类：WAL 只解耦读写，写-写仍然互斥。
- **`bun run e2e` 把 spec 跑在 NODE 上，不是 Bun**：Playwright 用它自己的 Node runner 加载 spec **及其全部 import**，所以 `e2e/*.ts` 里出现 `import … from 'bun:sqlite'`（或任何 `Bun.` 全局）不是「某条断言红」，是**加载期整套死**——`Error: Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. Received protocol 'bun:'`，随后 Playwright 打印 **`No tests found`**，读起来像过滤器写错了而不是坏了。RFC-254 T29 就这样让四个 e2e shard 连红四个提交，因为 `bun run test` 到 `git push` 之间没有任何一环会看 e2e 还能不能加载。**要用 Bun 独有能力就放进子进程**（`e2e/fixtures/sqlite-exec.ts` ← `e2e/command.ts` 拉起，SQL 走 stdin），并加一条源码守卫（`rfc254-e2e-node-runtime-guard.test.ts`）。**通用判据**：改了 `e2e/` 下任何被 spec import 的文件，推之前至少跑一条 spec，别只跑 `bun run test`。
- **`writefile()` 不是 SQLite 的函数，是 `sqlite3` CLI 的 fileio 扩展**：把 fixture 的 SQL 从 CLI 换成任何**库**（bun:sqlite / better-sqlite3 / node:sqlite）都会丢掉它，报 `no such function: writefile`。这类「把查询结果写进文件再读回来」的绕行，本身是因为老 helper 只能执行不能查询；换引擎时正解是**补上查询能力**（参数绑定，别拼字符串），把绕行整段删掉，而不是找替代的 writefile。
- **删掉一份「参照实现」之前，先把它的行为录成 golden**：差分测试（新旧同时跑、逐字节比对）只在旧实现还在时才成立，删了旧实现就等于把证明一起删了。做法是先把旧实现在全部用例上的**可观测行为**（stdout / stderr / exit / 状态文件 / 日志 / 副作用）录进仓库，再删旧实现，测试改为回放录音。三条配套断言缺一不可：重录必须跑**旧实现**（所以只在还有旧实现的 checkout 里能重录，不是给回归开绿灯的口子）、缺 golden 直接报错、以及「每个实现都有 golden、每个 golden 都有实现」的双向核对。副作用往往是意外之喜：录音在旧实现跑不起来的平台上照样回放（RFC-254 里 shell stub 在 Windows 上不能执行，但它的录音能）。
- **源码里裸 `0x00` 让 grep/rg 静默跳过整文件**（却过 tsc/prettier/eslint/build/tests）；`file` / `tr -cd '\000'` 检测，改回 `\x00`；守卫 `no-nul-bytes-in-source`（注释里的字面量也会踩）。
  **最常见的引入方式是「拿 NUL 当分隔符」**：`return `${a}\0${b}``拼 Map key 看着很合理（NUL 不会出现在业务字符串里），但它把裸 0x00 写进了源码。正解是`JSON.stringify([a, b])` —— 既没有分隔符问题，也不碰 NUL。**另注意检测姿势**：`grep -q $'\000' file`在 zsh 下退化成空模式、对每个文件都返回真，别拿它当判据；用`tr -cd '\000' < file | wc -c`。
**它为什么总能活到门禁那一步**（2026-08-15 RFC-304 再犯一次，写进本条之后仍然踩）：NUL 当分隔符**功能上完全正确**——键唯一、去重照常、单测全绿；typecheck / lint / prettier 也都不管。把文件 Read 回来同样看不见（渲染成空）。于是从写下到 `no-nul-bytes-in-source`报红之间，**没有任何一个信号是红的**。推论是别指望「自查时会发现」，而是**根本不要写分隔符**：拼键一律`JSON.stringify([...])`。顺带一提这也是唯一能防住「标题里正好含分隔符」的写法——`file="a", title="b"`与`file="a<sep>b", title=""` 在 join 下同键，一条真 finding 会被当成另一条的重复丢掉。

- **「只被 `import type` 引用」的模块在 `bun test` 面前是隐形的**：类型导入在运行期被整段抹掉，所以这类模块**丢了 / 拷漏了 / 改名了，测试照样全绿**——300 个文件、上万条断言，一条都不会红。只有 typecheck 与 depcheck 看得见（后者报「第一方 import 解析不了」）。2026-08-15 实际发生：往隔离工作树拷文件时 `cp -R src/ports/ dest/` 把**目录内容**摊进了上层（macOS 上 `cp -R foo/ bar/` 拷的是 foo 的内容），`ports/` 成了空目录，四个 shard 依然 `0 fail`，是 typecheck 22 条 TS2307 + depcheck 才把它揪出来。两条推论：①**别拿 `bun test` 绿当「文件都到位了」的判据**，隔离树跑门禁必须跑完整门禁（typecheck/depcheck 那两步正是为这种失明存在的）；②往隔离树拷贝时**逐文件拷、不要拷目录**（`git status --porcelain` 列出的目录项要先展开成文件），否则一个静默的路径偏移能让整轮门禁结论失真。

- **「有实现、有测试、没有调用方」是分层架构下最容易累积、且任何测试都照不到的债**（2026-08-15 RFC-304 一次扫出 8 处）：先把 domain/infrastructure 写完测完、再在后续 PR 接线，是很自然的节奏；一旦接线那步漏了，**两半各自都对、测试全绿、功能不存在**。它和「写错了」完全不同——错的代码会红，缺席的接线不会红。RFC-304 里连栽三次（`wantsCapability`、唤醒服务，以及扫描发现的工作项存储 / 钩子执行 / AI 尝试记录 / MR lease / 发布意图 / 批量发布 / 台账对账 / readiness 失效共 8 个模块，全部 src 消费者为 0、测试俱全）。**定式**：每个 PR 收尾扫一次零消费者，别留给下一个 PR 撞见——

  ```bash
  cd packages/backend/src/modules/<ctx>
  for f in */*.ts; do n=$(basename "$f" .ts)
    echo "$(rg -l "from '@/modules/<ctx>/$(dirname $f)/$n'" ../../ | wc -l) $f"
  done | sort -n | head
  ```

  结果为 `0` 的，要么**本 PR 就该接而漏了**，要么必须在 plan 里写明**由哪个 PR 接**；两者都强过让下一个人发现。反过来这也是 code review 的好问题：新加的 domain 模块，谁调用它？

- **committed event 的消费者还有第三种漏法：定义、接线、测试都有，只是没登记进「投递名单」**（2026-09-21 RFC-366 实撞，把 main 的 nightly 推红）：
  新增了 `task-terminal-distill-enqueue` 消费者——定义在 `taskLifecycleConsumers.ts`、daemon 里也注册了、单测 `rfc366-task-terminal-consumer` 全绿；但漏了把它加进
  `TASK_LIFECYCLE_DURABLE_CONSUMER_MANIFEST`。**提交 `task.lifecycle-transitioned.v1` 时写进事件行的那份投递名单，正是这张 manifest 的过滤结果**
  （`taskLifecycleCommittedEvents.ts` 的 `consumers: taskLifecycleDurableConsumers(eventType)`），dispatcher 只按名单投递——于是事件照常提交、dispatcher 照常跑、任务照常 done，
  **队列里就是什么都不多，而且一行日志都不报**。
  三条可复用的判据：
  1. **它是「声明表」型的漏接，不是 import / 调用点型的**：grep 消费者 id 能在定义与装配里命中，只有「这张表里有没有它」这一问会露出。新增 durable consumer 时，除了定义 + 注册，
     **必改该事件家族的 manifest**（`TASK_LIFECYCLE_DURABLE_CONSUMER_MANIFEST` / `COLLABORATION_DURABLE_CONSUMER_MANIFEST`）。
  2. **同一批里 review 侧登记了、task 侧没登记**——又一次「同类只修一侧」。两处对账判据现在写成结构律：`committed-event-consumer-delivery-parity` 按 (id, eventTypes, deliveryClass)
     两向对账「实际建出来的定义」与「名单条目」，漏登记 / 少 eventType / deliveryClass 不符 / 幽灵条目四种都红。
  3. **只有 nightly 抓得到**：这类「链路接上了但没有效果」的断言天然带 `@nightly`（push 档看不见），而 push 档里同一批的 `agent-run` 那半走的是**调用点**接线、一直绿着——
     于是「一半绿」掩盖了另一半。看到「某功能在 nightly 红、push 档全绿」时，先怀疑**这类双通道里只接通了一条**。

- **`git stash push -- <paths>` 在「没东西可存」时也返回 0，于是 `&& STASHED=1` 会骗你去 pop 别人的 stash**（2026-08-15 真实事故）：共享 checkout 上推送前常写成「先把他人未提改动 stash 起来 → pull --rebase → push → stash pop 还回去」。坑在于 `git stash push -u -m msg -- <paths>` 当所列路径全都干净时只打印 `No local changes to save` 并 **exit 0**——`git stash push ... && STASHED=1` 因此把标志置上了，后面的 `git stash pop` 就去弹了栈顶那个**本来就存在的、别人的** stash。那个 stash 基于很旧的 commit，套到今天的 HEAD 上直接炸出 12 个 `UU` 冲突文件。**判据**：绝不用退出码推断「我建了 stash」，要么 pop 前后比对 `git stash list` 的**条数**，要么用 `REF=$(git stash create)` 拿到确切的 stash ref 再 `git stash apply "$REF"`（`create` 不进栈，天然不会误伤别人的）。**恢复姿势**（本次实测无损）：先把冲突文件与 `git stash show -p stash@{0}` 快照到 scratchpad，再 `git checkout HEAD -- <每个冲突文件>`——冲突文件在 pop 之前必定是干净的（git 遇到脏文件是**拒绝** pop 而不是产生冲突），所以回 HEAD 不会丢别人任何未提交改动；别人的 stash 因为 pop 失败而**原样保留**在栈上。

- **仓内有一批测试「静息就贴着 5000ms」，分片并行下必然间歇翻红**（2026-08-15 实测三例）：bun 默认单测超时 5000ms，而下列测试**在空载机器上单跑**就已逼近它——`rfc131-review-reject-aging-prior-output` 2.6–3.1s、`rfc305-architecture-lock` 的 roles 那条 3.97s、`listWorktreeDir > truncates beyond WORKTREE_DIR_MAX_ENTRIES` ~5.7s（I/O 重）；2026-08-16 又添一例 `scheduler-audit-gap4-loop-exit-out-of-scope-port` 的 snapshot 那条——**空载 1.53s、四分片下 5232ms**（3.4× 竞争膨胀），说明「静息离 5s 还很远」也不安全，判据得看**负载下**的倍率而非空载绝对值；已按本条给它写死 15s。`gate:local` 跑 4 个并行分片，于是它们在**任何**有别的活儿的机器上都会随机超时。**判据**：看到 `(fail)` 先去日志里找 `^ this test timed out after 5000ms`——有这行就是超时不是断言，跟着单跑一次确认；**别**把它当成自己改动的回归去查。**根治**属各自 owner：给这些测试显式 timeout（`test(name, fn, 15_000)`）而不是靠机器够快。

- **别在自己的门禁跑着的时候继续跑重活——你会把自己的门禁跑挂**（2026-08-15 实测两次）：隔离门禁开 4 个并行分片、单片上限 900s，本来就吃满机器；此时再在主树上跑 `bun test` 全量 / `bun run typecheck` / 全仓 `eslint`，分片直接撞 900s 墙被杀，日志里**一条 `(fail)` 都没有**、只有 `1/4 shard(s) failed after 902.0s`，看起来像神秘失败。判据同前：先看有没有 `timed out after` / `FAIL timeout`，再看 `(fail)` 计数是否为 0——两者同时成立就是被饿死的，不是代码问题。**定式**：门禁一旦启动，等待期间只做**不吃 CPU** 的事（读代码、写文件、改文档），把跑测试/typecheck/lint 攒到门禁结束之后。想边等边验证就再开一棵隔离树，别在同一台机器上抢。

- **隔离工作树的「基线」本身可能是红的，先量它再读自己的门禁**：共享 main 上跑隔离门禁的标准姿势是 `git worktree` pin 到某个 commit + 拷自己的文件，好处是红了能归因到自己。但 pin 的那个 commit **是别人刚推的**，它自己可能就带着红——2026-08-15 实测：pin 到 `c6cc4854` 时该 commit 已有两条 RFC-294 public-surface ratchet 红（`modules/identity-access/...`，另一个 session 的），于是我的门禁必然也报这两条，而它们和我的改动毫无关系。**判据**：读自己门禁结果前，先确定 pin 的基线红有哪些——最省的办法不是再跑一遍空白门禁（8 分钟），而是**在主树上单跑那几个守卫测试**拿到确切的失败断言与断言里指名的路径，然后看自己门禁的失败集合是否**恰好等于**它。多出来的才是自己的。反过来，如果图省事直接把「门禁红了」当成自己的问题去改，就会去动别人正在改的文件。

- **并发红噪音要按「路径」过滤，不能按「关键词」过滤**：共享 main 上别人的门禁红是常态，于是很自然会写成 `bun run typecheck | grep -viE "i18n|rfc257|webhook"` 把它们滤掉再看自己的。这个过滤器是按**别人的关键词**写的，不是按**「不是我改的文件」**写的——只要自己新写的文件名恰好不含那些词，自己的错误就一起被滤没了（2026-08-04 实际发生：我因此把一条 TS2769 推上了 main）。正确姿势是先 `git diff --name-only`（含未提交与本轮已提交的路径）拿到自己的路径集，再按路径判归属；宁可多看几行别人的红，也不要用关键词把自己的红一起吞掉。

- **后台跑门禁：task「completed (exit code 0)」≠ 门禁绿**（2026-08-12 实撞）：`bun run gate:local > log 2>&1; echo "exit: $?"` 的尾随 echo 让后台命令**恒以 0 收尾**，完成通知因此永远是 exit 0——判绿唯一依据是日志里的 `[gate] all local gates passed` 行（或逐车道 summary + `(fail)` 计数为 0）。且 **push 必须是读完门禁结果之后的独立命令**：把 `git push` 预链在 `fetch && merge-base && push` 里与门禁 grep 并排发出，grep 打不出预期行时 push 照样执行（实测一个批次就这样在未完成核对时上了 main，幸系满载假红、CI 洁净房复核绿）。定式：后台门禁命令**不接尾随 echo**（让真实 exit 传导给 task 状态），push 单独一条、在人工读过日志 summary 之后。
- **门禁窗口内，本 session 自己也不要在主树跑重测试**（2026-08-12 实撞）：pinned worktree 门禁跑到一半，本 session 在主树并发跑了 69 文件的家族扫——backend 两个分片 900s 撞墙 SIGKILL、14 文件 5000ms 家族假红。既有条目讲的是「别的 session 写文件污染门禁」，这条的教训是**满载饥饿不分敌我**：门禁在跑时本 session 只做轻 I/O（读码/写文档/起草），重测试排队等门禁收尾；多 session 的重门禁按既有锁与运行状态等待空闲窗口，不得用跨 session 消息约时间片；历史 SendMessage 协调方式已于 2026-10-12 作废。
  **「轻 I/O」不包括只读子代理**（2026-08-13 复撞）：两个只读评审 agent（全仓 rg + 大量 Read，不跑任何测试）与门禁并行，就把 backend shard-3 的 `scheduler-default-retries` 顶穿 5000ms——报头是 `timed out after 5000ms`，紧随一条 `ENOENT: argv.log` 的**级联假红**（mock runtime 还没来得及写文件），看起来像真 bug。判据仍是隔离复跑（该文件单跑 6.3s 全绿）+ 失败形态是超时而非断言。定式：**门禁窗口内子代理数 = 0**，评审/测绘代理与门禁二选一排队。
  **⚠️ 归因订正（同日晚，实测推翻上面这条的完整性）**：同一批用例在**完全干净**的
  窗口里仍然红。追下去真因是**用例自身的墙钟就是擦边的**——`scheduler-default-retries`
  每条 scenario 要**串行 spawn N 个真实子进程**（N = 1 + retries），bun 默认 5s 对
  N≥4 本就不够；`scheduler-clarify-dispatch` 的 clarify-no-channel 例同理（实测
  5335ms）。**并发只是把它推过线，不是根因。** 更阴的是**级联**：同一个 describe
  共享 harness 与 argv 日志，第一条超时后的残留写入会把后一条的断言带偏（期望
  failed 收到 done），于是一个根因表现成两三条看似无关的红。
  ⇒ **「隔离复跑绿」不等于「环境噪音」**：还要看失败形态是不是超时、以及同文件里
  有没有更早的超时把状态搅了。正解是按上面「显式墙钟预算」那条给这类**要真跑子
  进程**的用例写预算，而不是指望等窗口干净。

- **`bun test` 全绿 ≠ 类型对**（2026-08-16 实撞）。给共享测试 harness 的构造函数加了个字段却忘了加进它的 `interface`，33 条用例全绿、`tsc` 红。bun 跑测试时不做类型检查，所以**测试绿只证明运行时行为，证明不了类型面**——这正是门禁把 typecheck 单列一条车道而不是让它跟着测试走的原因。改完 harness / fixture 的**形状**（不只是值）时，跑一次 `bunx tsc --noEmit` 再说。
  **2026-09-13 又撞一次，代价是把 main 推红**（RFC-359）：一批 27 个测试从单引擎迁到双引擎 harness，本地「改过的文件跑 eslint + prettier + 那几个测试」全绿、两个引擎都过，CI 红在 `Lint + Typecheck + Format`——11 个文件把更宽的 db 类型传给了形参写死窄类型的函数，**运行时正好都只用到两个类型共有的 API**，所以只有编译期看得见。⇒ **凡是动到类型面的改动**（换参数类型、换 import、放宽/收窄签名、加泛型），提交前必跑 `bun run typecheck`；eslint 不做类型推断，替代不了它。
  **反过来也要跑**（2026-09-13 同日第三次推红）：放宽一个形参会让原来的窄类型 import 变成死的，`tsc` 不管这个、`eslint --max-warnings 0` 会当场红。所以「改完类型跑 typecheck」和「改完任何文件跑 eslint」是**两件事**，缺哪件都能把 main 推红——**提交前对着 `git status` 的\*\***完整改动列表\*\*各跑一遍，别只跑「我觉得动过的那几个」。

- **给共享 harness 加东西，别让不需要它的用例陪着付钱**（同日，自伤后自修）。我给一张 8 类资源的 ACL 矩阵加了第五个用户，只有其中 1 类用得上，但它建在 `beforeEach` 里——`createUser` 会**故意慢速**哈希密码，于是另外 7 类 × 33 条用例全在为一条用例付这笔钱。高负载下随即出现一次与本改动无关的用例超时红。**没拿「重跑九次都绿」当通过依据**（含三次 `--isolate --randomize`）：能消掉的时序面就消掉。**定式**：往共享 fixture 里加**慢**操作（密码哈希、子进程、文件系统、网络桩）时按需构造，别无条件建。
- **`test.each` 标题里的 `%s` 只换字符串**（Bun 1.4.3，2026-12-30 实测）：那一格是数、布尔或 null 时，标题里原样留着 `%s`；用例照跑、照绿，红的时候却认不出是哪一行。这几种写 `%j`。
  查一遍日志就知道：`grep -aE '^\((pass|fail)\).*%[sdj]' <日志>`。

## `bun test` 固定按 UTC 运行：时区相关的缺陷单测复现不出来（2026-10-23 实撞）

`bun test` 里 `new Date(1980, 0, 1).getTimezoneOffset()` 为 0（即使没有设置 `TZ`），而普通 `bun` 进程（daemon、e2e 二进制）按机器时区计算。`util/zip.ts` 曾把 zip mtime 钉成 `new Date(Date.UTC(1980, 0, 1))`，fflate 却按**本地时间**的年月日时分秒写 DOS 时间字段：在 UTC 以西的机器上它换算成 1979-12-31，fflate 抛 `date not in range 1980-2099`，所有资源包导出都返回 500；在 UTC 以东则 DOS 时间随时区偏移，导出字节因机器而异。CI 跑在 UTC、单测又固定 UTC，全绿了很久，直到在 UTC-7 的开发机上跑 e2e 才暴露。

- 写「固定时间点」时先想清楚下游按本地还是 UTC 解释它。交给按本地字段编码的库（zip 的 DOS 时间等）用本地构造 `new Date(1980, 0, 1)`。
- 时区相关的回归测试要在子进程里显式设 `TZ` 跑，进程内断言看不见：见 `packages/backend/tests/zip-fixed-mtime-timezone.test.ts`。

## 本地 `bun run test:backend` 的总日志只含每个失败分片输出的最后 300 行：漏看失败就会带红上库（2026-10-24 实撞）

`scripts/test-backend-sharded.ts` 对失败分片只把输出的末尾（`outputTail`，默认 300 行）打进总日志，完整输出留在 `diagnostics kept at <runRoot>` 下的 `shard-N.log`。RFC-395 II-b 的 O 前置交付按总日志列出了 26 个失败文件，修完就提交了；实际上分片 2～4 的完整日志里还有 19 个文件失败，CI 上 7 个后端分片随即变红。

- 判断本地全量结果时，从每个 `shard-N.log` 汇总 `(fail)` 行，不要只看总日志。
- 修复后的复验要覆盖完整失败清单，而不是总日志里看得到的那一部分。
- 某个分片撞到分片时限（`AW_LOCAL_BACKEND_SHARD_TIMEOUT_MS`）被杀时，它的日志里没有汇总行；`--randomize` 打乱了文件顺序，**没跑到的是
  哪些文件无从得知**，不能当成「跑完了、只有这些失败」。按 bun 的分片规则（路径排序后第 i 个文件进第 `i mod N + 1` 片，见下文「增删
  测试文件会让排在后面的所有文件换分片」）重建该片的文件清单，先用各片日志里失败文件的归属核对规则，再把整片复跑（RFC-467 实撞：负载
  67～79 下第 3 片撞 2 小时上限，已报约 6000 条结果，729 个文件整片复跑）。

## CI 后端分片的日志可能截掉失败单元的 `(fail)` 行：runner 打印完单元输出就 `process.exit`（2026-12-06 实撞，同批已修）

**现象**：RFC-660 的 run 47651674605 里 `Backend tests (shard 2/4)` 红了，日志里却没有任何 `(fail)` 行：267 个文件的共享单元标着 `exit=1`，输出停在半行。

**原因**：`scripts/ci/run-backend-shard.ts`（以及 `run-backend-file-list.ts`、`run-backend-frontend-contract-tests.ts`）在单元结束后才把它的整份输出写到
stdout / stderr，失败时紧接着 `process.exit(code)`。Bun 在 `process.exit` 时丢掉管道里还没写出去的部分：本机实测 5 MB 的一次写，读端只收到 131,072 字节。
三个 runner 已改为设 `process.exitCode`、等输出写完自然结束（成功路径本来就这样结束），`tests/ci-runner-exit-keeps-unit-output.test.ts` 锁住。

**2026-12-25 起分片执行器边跑边写**：`run-backend-shard.ts` 在单元开始时打印编号与文件清单（`… unit 3/12 started`），输出边来边写，几个单元交错时每段前有
`--- … unit 3/12, output ---`；结束行 `worker unit (…)` 现在在输出**之后**。单元有自己的时限（`backend-unit-process.ts` 的 `unitTimeLimitMs`），到时打印 `STOPPED`、文件清单与进程树，
单元记 124、整片失败；整片的退出码取计划顺序里第一个失败的单元，另有单元失败时可能是 1 而不是 124。Linux 作业共 15 分钟、单元时限最短 12 分钟，开跑三分钟以后才开始的单元停住时，
作业时限先到，看不到 `STOPPED`：凡是有 `started` 而没有 `worker unit` 结束行的单元，当时都还在跑，停住的是其中之一（几个 worker 并行，最后一条 `started` 不一定就是它）。
测试进程已退出、它留下的程序还占着输出时，`STOPPED` 会写明那个程序没有找到、也没有停掉。另两个 runner 仍在单元结束后才打印。

**更早的 run 上找回被截掉的失败**：用 `scripts/ci/backend-shards.ts` 的 `discoverBackendTests` / `filterBackendTestsByTier` / `loadBackendTimingWeights` /
`planBackendShards` 与 `run-backend-shard.ts` 的 `buildShardExecutionUnits`，按日志里的 tier、分片与 `--workers` 重建单元清单（只算清单、不跑用例），
再在仓库根用日志里的种子跑那个单元：`bun test --randomize --seed=<seed> <清单>`（单元不带 `--isolate` 就别加）。

**再撞（2026-12-25，RFC-731 的 run 51749750125）**：同一件事出在被测的假模型程序上。`packages/backend/tests/fixtures/mock-opencode.ts` 逐行 `process.stderr.write` 之后
`process.exit`；RFC-731 起有用例读一段长错误输出的结尾（`packages/backend/tests/rfc234-system-agent-run.test.ts`），Ubuntu 上写出的 400 行只到了 313 行。macOS 上不丢：
本机每次都过，上库后分片 3/4 才红。在 `oven/bun:1.4.3-slim` 容器里，原写法 8 遍红 1 遍，改成同步写（`writeSync(2, …)`）后 36 遍全绿。
**定式**：以 `process.exit` 结束的测试桩，结束前要让读端读到的输出用同步写，或者设 `process.exitCode` 让它自然结束。把整段并成一次写不行：超过套接字缓冲的部分照丢
（容器里 3000 行只到 1735 行）。用例依赖子进程输出的结尾时，上库前在 Linux 容器里跑几遍。真的运行时若自己这样退出，结尾同样到不了守护进程，平台补不回来。

## 本机全量用 `--isolate` 跑绿不等于 CI 的共享单元绿：进程级登记只在多个文件同进程时才撞（2026-12-18，RFC-716 的 run 50218286145）

**现象**：本机全量（每个文件一个进程）全绿，CI 后端分片 4/4 同一瞬间红了 33 条“应用生命周期”用例（托管备份、webhook、触发规则、worktree 文件……），
第一条的报错是 `GET /api/backup: already bound to operation …`。**原因**：CI 把可共享的文件编进同一个进程跑（共享单元不带 `--isolate`），
而 `platform/operations/catalog.ts` 的 `declareHttpOperation` 在整个进程里让一条路由只绑一个操作；RFC-716 让 `GET /api/backup` 按部署绑两个不同的操作
（独立部署的本地目录、托管目录），两种部署的应用在同一进程里先后组装就撞上，之后组装的每个应用都失败。
**定式**：新增或改动 HTTP 路由 / 操作的注册时，一条路由只能对应一个操作 id（按部署不同的操作就给不同的路由）；本机复核按 CI 的跑法把组装应用的几个文件放进一个进程跑一遍
（`bun test <几个文件>`，不加 `--isolate`），再交 CI。
**再撞（2026-12-18，RFC-717 的集中验证）**：另一种形态——**读**进程级登记的守卫。RFC-329 AC-11 的路由守卫组装一个独立部署再读 `allRouteMeta()`，读到的是整个进程攒下的路由；
RFC-717 的池同步让共享单元重新分组，`rfc370-m3-event-inbox` 先在同一进程里挂上托管的 `POST /integrations/crewstation/events`，守卫就报它“未覆盖”（两个文件同进程即复现）。
改池、加文件都会让共享单元重新分组，原本碰不到一起的文件就会同进程。**定式**：读进程级登记（路由表、操作目录）来量“某个应用的面”的用例，在 `tests/helpers/scopedRouteRegistry.ts` 的
`useScopedRouteRegistry({ reset: true })` 作用域里组装并读取、`finally` 里还原；改了 `scripts/ci/backend-shared-pool.ts` 或加了进共享池的文件，本机按 CI 的分片执行器（`run-backend-shard.ts`）换两组种子跑一遍核心层。

## 超时类红格的归因：先求导入闭包与提交改动的交集，再看同分片的耗时比（2026-12-10，RFC-682 的 run 48562226060）

从失败用例的入口文件起，按静态与动态 import 求传递闭包（`@/` 映射到 `src/`，相对路径照解析），与提交改动的源文件求交；交集为空，本提交的代码就不会在该用例里执行。
再取同一分片在上一次同档 run 里的日志，对两边都有、耗时 ≥1 s 的用例逐个求耗时比：中位明显大于 1（这次 193 个用例中位 1.5，同一用例的〔sqlite〕半边 3.5 倍）就是 runner 整体变慢，
不是代码变慢。两条都成立才归环境；只重跑失败作业的绿只作补充，不作归因依据（CLAUDE.md「flaky 不能掩盖红 case」）。

## runner 收到关机信号（exit 143）的归因：先看分片里内存重的单元是否在并发（2026-12-16，RFC-713 的 run 49926195087 / 49933792571）

**现象**：后端核心分片 2/4 跑到 2～3.5 分钟时报 “The runner has received a shutdown signal”，日志就此中断，没有失败用例；同一分片在相邻的 run 里通过。

**做法**：按日志里的 tier、分片、`--workers` 与 `AW_TEST_PROVIDERS`（`baseEnv` 影响分法）用 `buildShardExecutionUnits` + `splitMemoryHeavyUnits` 重建单元清单（只算清单），
看哪些单元 `isHighMemoryExecutionUnit`、关机时它们是否还在跑——日志按完成顺序打印每个单元的 `peak rss`，没打印的就是还在跑的。再对比提交前后这些单元的文件清单，取前后通过的 run 里它们的峰值。
要在本机量峰值，就在仓库根按 CI 的跑法单跑每个单元（共享单元不加 `--isolate`，同一种子），用 `/usr/bin/time -l` 读最大驻留集，前后两棵树交替各跑几次：同一单元的峰值会在两档之间跳
（这次第二个语料单元在约 7.1 GB 与 10.6～11.5 GB 之间，与树无关），单次对比会误判。runner 映像也要核对（`Set up job` 里的 Image 与 Version）：同一天的 run 可能落在不同映像上。

## 改的是被广泛读取的运行时形状时，本地集中验证跑后端全量，别信选集（RFC-662 实撞，2026-12-06）

**现象**：RFC-662 把 `DomainError` 的 `status` 换成 `category`。设计门、实现门与本地选集（改动的用例、import 改动模块的用例、提到改动路径的用例、扫源码树的用例，共 992 个文件）
全绿，推上去 `tests/rfc370-task-resume-presence.test.ts` 红 7 例：它对恢复路径抛出的错误以多行条件表达式期望 `status: present ? 409 : 410`——typecheck 看不到（`toMatchObject`
的期望是任意对象），按字面量、简写、变量写的文本检索都漏，它只经辅助函数触达改动的代码，按 import / 路径选不到。

**做法**：改的是被大量代码以结构方式读取的运行时形状（错误对象的字段、命令或事件的字段、被广泛调用的签名）时，推送前在本机跑一遍后端全量（四路并行约 40 分钟），
不要以选集代替；按 CI 的跑法分块（`run-backend-shard.ts` 的规划函数能重建分片清单）。选集只适合改动面可由 import 与路径界定的批次。

## 全量跑完之后又改了测试文件（例如实现门的补例），要复跑扫描测试树的守卫（RFC-677 实撞，2026-12-09）

**现象**：RFC-677 本地后端全量全绿之后，按实现门补了一条用例，只复跑了该守卫与相关行为用例就推送；CI 后端分片红在
`tests/architecture/rfc395-fixture-direct-writes.test.ts`——补的用例用 `db.update(nodeRuns)` 改夹具，成了 RFC-395 II-a A1 夹具写边界
（`tests/fixtures/rfc395-direct-write-ledger.json`）之外的写者。这类守卫扫的是**测试文件本身**，改测试也会触发。

**做法**：全量之后再动测试文件，推送前至少复跑 `tests/architecture/` 全目录与遍历测试树的用例（`readdirSync` 从测试根目录起扫的那些），约 5 分钟。夹具一律经
`tests/helpers/model/` 的适配器（`mintNodeRun` 等）铸造所需状态，别在用例里直写夹具表；确需直写的，按该账本的理由类别登记。

**改源码也一样**（RFC-713 实撞，2026-12-16）：集中验证里为一处源码锁给 `taskRoomCommands.ts` 的等待补了 `timer.unref?.()`，之后只复跑了相关的 254 个文件与
`tests/architecture/`；推上去后端分片 3/4 红在测试根目录的 `tests/rfc254-no-unref-deadline-guard.test.ts`（扫全部源码，禁止给解决 promise 的定时器 `unref`）。
扫源码的守卫不都在 `tests/architecture/` 里：全量之后又改了源码，推送前复跑 `architecture/guard-manifest.json` 列出的全部守卫文件（2026-12-16 时 458 个）。

**实现门给的补丁也算改动**（RFC-714 实撞，2026-12-17）：门只在它自己选的文件上验证过补丁。RFC-714 的门把 `holdUntilServing()` 放在 `composeDaemonSession` 的 `adapter.open` 之前、自报 459 个守卫全过；
集中复验按导入面取了 821 个受影响文件，`tests/rfc370-v9-sqlite-root-selections.test.ts` 红——它用只带 `provider` 的假运行时断言“打开数据库是部署检查之后的第一个效果”，不在门的清单里。
并入门的补丁之后，按改动文件的导入面（`grep -l` 出 import 了它们的用例）复跑，再加全部守卫，不要只跑门报告里列的文件。

## `await expect(promise).rejects` 会睡到下一个定时器到期：被等的代码用 `setImmediate` 让出时别这么写（2026-12-23 实撞）

- **症状**：一条只读写几次内存库的用例，单跑也要 5～7 秒，压着默认 5 秒的时限时红时绿；兄弟用例不到 0.1 秒，被测代码本身 25 毫秒。
- **原因**：Bun 1.4.3 的 `expect(promise).rejects` / `.resolves` 在嵌套的事件循环里等。被等的代码用 `setImmediate` 让出过（每笔 SQLite 事务都会），这个循环就要睡到下一个活着的定时器到期才醒，常常正好是用例自己的时限。
  最小复现：一个 0.7 秒的 `setInterval` 加一两次 `setImmediate`，等了 0.7 秒；进程里别无活着的东西时不发作。
- **没有定时器时也会发作**：进程里有别的活着的东西（监听着的服务、没结束的 Worker 线程），又没有定时器，叫醒它的就是 Bun 自己的垃圾回收定时器：先是每秒一次，约三十秒后变成三十秒一次。前三十秒只是慢，之后就撞时限。
  这个活着的东西不必是本文件的：不带 `--isolate` 的共享进程里，前面的文件留下一个就够（CI run 51821479557）。撞了时限的用例体还会接着跑，再报一句像是数据库出错的话：`BEGIN IMMEDIATE` 或 `ROLLBACK` 失败，不要顺着它去查锁。
- **稳定复现**：设 `BUN_GC_TIMER_INTERVAL=40000`（毫秒，要比用例的时限长），再留一个空闲的 `Bun.serve`；有这个毛病的断言几乎每次都等到用例的时限（头一两次除外）。
  （2026-12-25 补）活着的不只是定时器：没有结束的 Worker 也让循环一直算“有事”，这时睡到的是 Bun 自己每秒一次的垃圾回收，于是**每一处**等着的 `.rejects` 都是整一秒，而且同一个进程里后面的文件全都这样。
  看到一串用例各慢一秒、单独跑又不慢，先找同一个进程里前面是谁留下了活物，不要改断言，也不要加时限。
- **做法**：先等出结果再断言：`expect(await rejectionOf(work)).toMatchObject(…)`（`packages/backend/tests/helpers/rejectionOf.ts`）。耗时刚好 5 秒左右的用例先怀疑这一条，不要加时限。
- **后端用例已有兜底（2026-12-27，`79cf9e1e3`）**：预加载 `packages/backend/tests/setup.ts` 里有一个 10 毫秒的定时器，每睡一次至多约 10 毫秒，不再一睡就到时限。新写的断言仍按上面的做法；已有的不必为此去改。
  等待按被等的代码让出的次数累加，让出几百次的仍会超时：服务活着、时限 5 秒时实测，让出 1 次 12 毫秒，50 次 633 毫秒，600 次 7.3 秒（超时）；同样的活先等出结果再断言，是 0 毫秒。
  读这一条时要跟着改的两处：上面的“稳定复现”在后端用例里不再复现，要先在自己的副本里删掉那一行；“一串用例各慢一秒”也不再出现，所以没关的服务、没结束的线程不会再这样露出来，要专门去查。
- **兜底管不到的**：只有从仓库根或 `packages/backend` 启动的 `bun test` 才加载这份预加载（这两处的 `bunfig.toml` 写着；从仓库根跑的 `.github/scripts`、`scripts` 里的用例也算在内）。不加载的，仍会睡过头或另有自己的等法：
  - `packages/shared` 与 `packages/system-mocks` 的用例：在各自的目录里跑 `bun test`，那里没有 `bunfig.toml`；后者起真的服务，尤其要按上面的做法写。
  - `packages/frontend`（Vitest）与 `e2e/`（Playwright）：不用 Bun 的 `expect`，没有这个毛病。
  - 用例自己起的 Worker 线程，以及不是从那两处启动的 `bun test` 的子进程：预加载不进去。
- 同一种等法还有第二个后果，这个定时器管不到，见下一节。

## 在匹配器里等，旁边的子进程会从此没有声音：它早就做完退出了，用例还在等它的输出或 `exited`（2026-12-31 查清）

- **症状**：起子进程的用例时有时无地挂满时限（30、90、180 秒都见过），子进程却早已做完：`ps` 里是僵尸进程，或者该写的都写好了、锁也放开了。用例这一头等不到它的输出，或者等不到 `proc.exited`。加大上限，它就挂满更大的上限。
- **原因**：`bun:test` 的 `expect(promise).rejects` / `.resolves` 在匹配器里再转一圈事件循环（上一节）。外面那一圈已经从系统取回一批事件、还没有派发完，里面这一圈就把同一个数组盖掉，没派发的从此丢了。
  会重复通知的不要紧；子进程的管道（Linux 上 `EPOLLONESHOT`，macOS 上 `EV_DISPATCH`）与 macOS 上子进程的退出只通知一次，丢了就再也等不到。`expect(fn).toThrow()` 里 `fn` 返回 promise、`expect.extend` 里返回 promise 的匹配器也是这样等的。
  这是 Bun 的公开缺陷 50427（oven-sh/bun），1.5.0（2026-12-18）修好；本仓锁在 1.4.3。只有用例会碰上：产品代码不用 `bun:test`，也没有用另一处会再转一圈的 `HTMLRewriter`。
- **量到的**（Bun 1.4.3，几条用例同时起子进程，旁边有一条在 `.rejects` 里等，与“先等出结果再断言”对照）：Linux 上 4,500 个子进程丢了 15 份输出；macOS 上 900 个丢了 23 份输出和 23 次退出；先等出结果的两边都是 0。
  拿 2026-12-02 那份每次都卡的 `rfc213-restore` 试：五个种子里四个挂满；只把五处 `.rejects` 换掉，同样的五个种子全过。
- **怎样认**：Linux 上看测试进程的 `/proc/<pid>/fdinfo/<epoll 的 fd>`，那根管道的 `events` 是 `40000000`：已经通知过，没有重新登记。macOS 上看子进程：`ps -Ao pid,ppid,stat,command`，状态 `Z`。
- **做法**：等的时候旁边可能还有子进程在跑，就先等出结果再断言：`expect(await rejectionOf(work)).toMatchObject(…)`（`packages/backend/tests/helpers/rejectionOf.ts`）、`expect(await work)…`。
  几条用例同时跑（`test.concurrent`）的文件由 `test-suite-policy.test.ts` 的“cases that run side by side do not wait inside a matcher”拦着。
- **规则拦不到的**：一条用例自己一边让子进程跑、一边在匹配器里等，也会丢，只是少见。遇到“子进程早已结束、用例还在等”，先看同一时刻有没有谁在 `.rejects` / `.resolves` 里等，再去查管道与锁。

## 被墙钟上限或手动中断杀掉的 `bun test` 会留下孤儿子进程：负载异常时先查 PPID 为 1 的测试进程（2026-12-09 实撞）

**现象**：本机集中验证时负载异常偏高，查出两个孤儿：`tests/fixtures/mock-mcp-stdio.ts hang`（PPID 1，已运行 6 天，一直占满一个核）与
`src/main.ts start --host 127.0.0.1 --port 0`（`AGENT_WORKFLOW_HOME` 指向临时目录 `aw-release-matrix-*`，已运行约 8 天）。两者都是被墙钟上限
（`perl -e 'alarm …'`）或手动中断杀掉的测试运行遗留：信号只结束 `bun test` 本身，它派生的夹具与守护进程被 PID 1 收养后继续运行。

**做法**：中断或超时过的本地测试跑完后，用 `ps -Ao pid,ppid,%cpu,etime,command | grep -E 'tests/fixtures|aw-release-matrix|src/main.ts start'`
查 PPID 为 1 的遗留，先看它的 `AGENT_WORKFLOW_HOME`（`ps eww -p <pid>`）确认是临时 home 而不是真实实例，再结束它。负载偏高引起的超时，先排除这类遗留再归因。

## 本机 PostgreSQL 用例报 `FailedToOpenSocket`：先数 TIME_WAIT，可能是出站端口用尽（2026-12-22 实撞）

**现象**：恢复杀点矩阵的一例在本机红，守护进程报 `FailedToOpenSocket failed to connect to postgresql`；PostgreSQL 的日志里没有拒绝或错误，单独复跑就过。

**原因**：同一台机器上另一轮测试刚对一个本地服务开了约 1.4 万条短连接。macOS 的出站端口范围是 49152～65535（16,384 个），断开的连接在 TIME_WAIT 里再占约 30 秒，当时恰好占满——这段时间里任何进程新开连接都失败，与被测代码无关。

**做法**：`netstat -an -p tcp | grep -c TIME_WAIT` 接近 16,000 就是它；按本地端口（第 4 列）与远端端口（第 5 列）各数一遍，能看出是谁开的。等约 30 秒再单独复跑失败的那一例，并把这个数字和复跑结果一起记下来，不能只写“重跑过了”。

## 双引擎入库黄金（HEAD 录、候选重放）怎样写才稳（RFC-681～684，2026-12-10 汇总）

S15 各批把用例从 infrastructure 搬进 application 时，用“在 HEAD 上录、在候选上重放”的双引擎黄金证明逐语句不变（助手如
`tests/helpers/clarifyRoundOpenGoldens.ts`）。踩过的坑，写新黄金时逐条照做：

- **行与次序**：行差在 id 编号之后再排序（RFC-681）；PostgreSQL 每个场景前关掉本库各表的 autovacuum（RFC-681）；同时完成的读按多重集合比（RFC-682）。
  无 `ORDER BY` 的读决定输出次序时，**一个场景只放一个世界**：同场景前面调用的 UPDATE 会让 PostgreSQL 把后一个世界的行排到插入次序之外，关了
  autovacuum 也会（RFC-684 设计门实测，HEAD 与候选同样漂）。场景里的调用都不写也不行，摆世界本身就在写（RFC-689 的 Q01，2026-12-27 在 PostgreSQL 上红了一次）。
  拿不准一段录制是不是靠运气，不用反复跑：录的时候让另一条连接在同一个库里开着一个旧快照（`begin isolation level repeatable read`，再随便读一次），PostgreSQL 就回收不了
  旧行版本占的地方，靠它的次序当场就变（2026-12-31，RFC-683 的 D04、D07：平常录 180 多次都一样，这样录第一次就不同；拆成一个场景一个世界之后，开不开旧快照都一样）。
- **夹具**：`ORDER BY … LIMIT 1` 的读别造并列（生产按 max+1 推轮次，夹具给两个轮次同一个 iteration 会让两个引擎各取一个，RFC-683）；每次读都改写
  `updated_at` 的路径用严格递增的假时钟或遮掉墙钟列（RFC-688 调研）。生产调用方不传的参数要用**非缺省值**走一遍：只配缺省值的场景分不出“取自配置”与
  “走了缺省”（RFC-684 实现门补 S18）。
- **记录什么**：每条语句记它跑在哪条连接上（池 / 保留连接 / 事务连接）——SQLite 的事务句柄就是根对象，换句柄只有 PostgreSQL 看得出（RFC-683）。标签放在
  WeakMap 旁表（`statementRecorder.ts` 的 `tagDispatchedConnection`），别给记录项加字段：`rfc397-owner-fenced-writes-read-committed` 断言整条
  `{ sql, values, failedWith }`（RFC-684 设计门，第一版加字段红了 6 例）。
- **遮蔽**：只遮工具链写的文案（zod 的报错），不遮代码写的（RFC-682）。墙钟遮蔽要覆盖未来：数值 1.7e12–4.1e12、ISO 2025–2099，按**词边界**匹配——按数字
  边界会遮进摘要里的数字串（RFC-678 的房间黄金就是数字边界，上限 2033，放宽前要先改词边界并重录）。原来的上限 1.9e12 / 2029 会让黄金在 2030 年起全红
  （RFC-684 实现门）。
- **环境**：日志进记录的助手钉 `configureLogger({ level: 'info' })`，否则环境里的 `LOG_LEVEL=warn` 会让 INFO 行消失、黄金变红（RFC-684 实现门，CI 不设、
  开发者的 shell 会设）。
- **覆盖**：用变异找黄金没走到的分支再补场景；只经公开入口看不到的输出（无生产读者的返回字段）要直调入口录，或在设计里明写接受（RFC-684 的 M31）。
  提交点的重判也要有场景：把会话读到的来源终止围栏换成 null 的变异谁都没抓住——后面的助手以同码拒绝，只多一串回滚掉的语句（RFC-685 实现门补 C09 / C10）。
- **驱动与内容**（RFC-685 设计门）：PostgreSQL 运行时为连接记账会读时钟（`platform/persistence/postgresqlRuntime.ts:280`），落在并发读的窗口里会挪动窗口边界——
  记录时钟时去掉调用方在 `platform/persistence/` 下的读取；内联内容以 Buffer 绑定，`Buffer#toJSON` 先于 JSON replacer 执行，先解码字节再遮蔽；PostgreSQL 上
  多重集合里的 id 与摘要先遮蔽再排序，窗口按事件位置而不是语句个数划；录完对夹具跑 prettier，否则格式门红。
- **重放与只在文案里看得见的分支**（RFC-688 设计门与实现门）：要证明重放（同门冲突、重放的裸 `Error`）就固定 id（模拟 `ulid`）并预置同一请求的日志；要证明
  PostgreSQL 40001 重放时回调里重取 id，就在取号之后注入一次 40001——单连接的黄金碰不到自然的串行化失败。墙钟遮蔽用 `\b` 边界：只看数字的环视把十六进制摘要里的
  13 位数字遮掉，黄金因此抖动；PostgreSQL 的并发投影窗口按带 schema 的 SQL 匹配。只在错误文案里看得见的分支要从能看见它的入口走：轮次已不在时确认的 409 报
  'staged' / 'pending'，黄金只经改派走到（改派只看 `done`），把已暂存说成 'pending' 的变异过了全部测试，补确认场景 C02。
- **改了语句就跑全部黄金**：黄金按摘要锁语句文本，只补一个 `ORDER BY` 也会红，而按改动文件名或直接 import 去找“相关用例”找不到它们（它们从装配入口驱动）。
  collaboration / task-execution 的语句一动，先跑 `tests/*-goldens.test.ts` 与 `rfc678-…-boundary`，两个引擎各一遍（约 3 分钟）。2026-12-23 实撞：
  反问看板的两条读写明次序、条目的 id 改由递增取号器给，568 个相关文件都绿，推上去 RFC-683 / 688 / 693 三份黄金红了 main 的三个分片。
- **有意改语句时怎样重录**：先把助手里的 `sha` 临时换成原样返回，旧代码、新代码各录一次，逐调用比到底——只许差那几条语句的文本，绑定值、行差、应答、事件与日志都要相等；
  比过再带摘要重录，并在助手头注写明哪天、为哪条语句重录。只看摘要变了就重录，等于给回归放行。
  只是多了一条读取的，另有一个省事的证法：把新加的那次读取打桩去掉，旧录音应当在两种数据库上逐条吻合，然后再重录（2026-12-27，RFC-688 的录音）。
  录音里的编号是照出现的先后换的，新加的读取若带出新的编号，后面会全部错位；先把读取收窄到只取要用的几列。
  重录哪几份，由录音套件整份跑一遍来定，不凭印象挑：看板问题的派发不只在 RFC-689 里，RFC-684 的三个场景也从它那里走，2026-12-27 先只想到三份，漏了这一份（后来那次读取收窄到有包装器时才发，它又不用重录了）。
- **装载时就建好的取号器**：源码在模块顶层写 `monotonicFactory()`，助手在正文里模拟 `ulid` 就晚了，这些取号从记录里悄悄消失。把 `tests/helpers/observedIds.ts` 放在助手的
  第一个 import，两种取号都看得见。

## 延迟 import 的个数就是时序：每个 HEAD 的延迟处只留一个（RFC-685 实现门，2026-12-10）

HEAD 的评审决定适配 `await import('./review')` 一次就调用例，用例在同一轮请求节点锁。RFC-685 起初照 RFC-683 §0.4 的形状把用例与依赖工厂拆成两个顺序的
延迟 import，节点锁的请求晚了九个微任务轮次：`submit` 之后第 9～17 个微任务里发出的同任务评论，HEAD 是决定先占锁、评论被拒，候选是评论先落、随后被决定归档。
两种次序都是并发请求的合法线性化，应答契约不变，但与 HEAD 的时序不同；经用例入口录的黄金看不出。

- 做法：infrastructure 立一个入口模块，静态取用例与工厂、在同一调用里造依赖并进用例；适配只延迟 import 这个入口（`review/reviewDecisionEntry.ts`）。
- 守卫锁三件事：适配只有这一个延迟 import；入口的静态绑定（不再延迟、不等待）；`submit` 的开头（import 之后紧接调用入口，中间与之前都不再等待）——实现门实测，
  只在 import 与调用之间插一次 `await Promise.resolve()`，守卫、组合测试与黄金都不报，而竞态结果与 HEAD 不同。
- 目标早在启动闭包里的延迟（RFC-684 §0.5）也一样：等待次数照 HEAD。RFC-683 的两处（`clarifyDecisionCommand.ts`、`taskDagCollaborationOperations.ts`）
  仍是两个，归 RFC-689 收口；RFC-686～689 的设计已按一个写。
- 入口模块本身没有静态取用者，第一次调用要等它载入（RFC-688 实现门实测约 1 毫秒、四百多个微任务轮次），此后与 HEAD 一样是对已载入模块的一次延迟 import；
  目标早在启动闭包里时，设计照实写“入口第一次调用时载入”，不写“延迟不改变载入时机”（RFC-688 设计门细项 2）。
- 端口成员交回查询本身，不在成员里 `.then` 映射结果：`.then` 在调用时就发出语句，比 HEAD 的 `await db.update(...)` 早一个微任务轮次（RFC-688 实现门 N1：
  移入待下发在锁 B 里，无功能差异，记录在案）。
- **两批候选叠起来时，共有计数会被 3-way 合并“吞掉”一次**（RFC-686 + RFC-689）：两批各自把 RFC-624 守卫的 `forty-seven` / `toBe(47)` 改成 `forty-eight` / `toBe(48)`，
  同一行的相同改动无冲突合并，结果仍是 48，实际已有 49 条规则；RFC-653 下限因两批的注释不同才冲突、被看见。叠加之后对每个共有计数（RFC-624 规则数、RFC-653 下限、
  池文件）按叠加结果重新实测，不信合并结果。
- 守卫的“已迁名字”清单要与入口的导出逐个对照（RFC-686 实现门细项 1）：入口 9 个函数漏列 `addComment`，“只声明一次 / 旧文件不提供”的判据对它整个失效，
  在旧文件末尾补一个同名导出原守卫照绿。
- **自称锁平局裁决的用例，先核对两条记录真的同时刻**（RFC-689 实现门）：`rfc128-p5-bc` 说“自身先派（优先级 0）”，但两个条目的 `createdAt` 各取一次 `Date.now()`、中间还播了一轮，
  先后由年龄决出，把 `CAUSE_PRIORITY` 对调全部 CI 照绿；黄金补“同一时刻暂存”的场景 Q02h 才锁住。黄金助手的一次性竞态钩子要在每次录制开始时清——Bun 不取消超时的用例体，
  只在调用末尾清会让残留的钩子把下一个场景连带弄红。
- **黄金要照守护进程启动时那样预热按进程缓存的东西**（RFC-682 的黄金，2026-12-11 夜间红）：澄清历史索引按数据库句柄缓存在进程里、守护进程服务前预热一次（`initializeClarifyHistory`），
  黄金不预热时，单独进程里首个读澄清导航的调用多发一条血统读、RFC-690 的共享 PostgreSQL 批里先跑过别的文件就不发——夹具录的是“新进程”，批跑一换次序就红。凡生产在启动时预热的缓存，
  黄金在每个场景录制前不计入地预热一次；排查这类“少一条语句、结果相同”的红，先在同一进程里把同一调用跑两次、比两次的语句差。

## 别的会话可能把你未提交的候选连同它的改动一起提交推送（RFC-685，2026-12-10 实撞）

规则允许合并提交他人的改动。RFC-685 集中验证期间，RFC-690 的会话把本会话工作树里的候选（73 个路径）连同自己的 CI 整合一起提交推送（`5e8851931`），
随后的提交只改它自己的文件。处置：

- **按内容核对**：用私有 index（`GIT_INDEX_FILE` 指向新临时目录里的文件，`read-tree HEAD` 后 `add` 本会话的路径）造出本会话的候选树，与推送提交里
  这些路径逐字节比对（RFC-685 只差对方在一个文件里的一行）。内容相同，已做的集中验证照用，不因 HEAD 前进重跑。
- **CI 按内容归因**：两次红都落在对方的改动范围里（它的新测试、它改的 `eachProvider.ts`），同一 run 里本批的守卫通过；用包含本候选的后继 CI 作证据时，
  核对祖先关系与本批路径在其间未变，并写明它是后继证据。
- **之后的收尾提交**：共享文件里有别人未提交的行时，只提交本会话的行（私有 index 上 `git apply --cached` 一份“HEAD 加我的行”的补丁，`commit-tree` 后
  CAS 更新 `refs/heads/main`，再把共享 index 里这些路径 reset 到新 HEAD），别人的行原样留在工作树，不回退、不代提。

## 用脚本改共享文件：先读完再写，写前核对长度（2026-12-16 实撞，RFC-712 记账时）

- 现象：`open(path, "w").write(edit(open(path).read()))` 这种一行写法先求值 `open(path, "w")`——文件当场被截空——再求参数，于是读到空串，编辑函数里的断言随即失败，留下一个 0 字节的文件。共享工作树里的 `docs/audit-backlog.md` 就这样被清空过一次，连同另一会话未提交的 8 处改动；事后靠先前记下的 hunk 位置与行数、外加其中两处可见的原文，确认那些改动正是 prettier 对该文件的输出，按 prettier 重建复原（其余 6 处只核对了位置与行数）。
- 做法：先把所有输入读进内存、算好所有输出，再逐个打开写；写之前断言工作树版本的长度不小于 HEAD 版本的大部分（按字符比；中文多的文件字节数约为字符数的三倍，别拿字节阈值比字符数）；改之前把工作树版本复制到临时目录；改完用“反向施加自己的补丁应当得回改前的副本”核对别人的改动原样未动。
- 共享文件里有别人的未提交改动时，自己的那部分照旧经补丁进私有索引提交（不整文件提交），工作树上同样施加一遍。

## 本机集中验证必须按 CI 的跑法：两种 provider 同进程、默认 5 秒超时（2026-10-26 实撞，RFC-395 激活上库后 25 个后端 job 红）

RFC-395 II-b 的 T18 在本机把后端跑全了：SQLite 全量 22,510 / 0，PostgreSQL 全量 9,917 / 0，然后上库。CI 随即红了 15 个后端分片、
另有 10 个分片被 15 分钟的 job 预算取消，本机两种跑法都没暴露这些问题：

- **分开跑两种 provider，跨 provider 的对拍断言根本不执行**。`describeEachProvider` 的 afterAll 只有在同一进程里两条泳道都跑过时才
  比较两边落库的行（RFC-359 AC-1），只开一种 provider 时直接跳过。CI 的分片设置了 `AW_TEST_POSTGRESQL_URL`、不设
  `AW_TEST_PROVIDERS`，两条泳道在同一进程里都跑。
- **本机加了 `--timeout 30000` / `120000`**（为了躲本机负载），把「单条十几秒」的新用例全放过了。CI 用 bun 默认的 5 秒；而且 bun
  按文件分片，一个文件 870 秒（`rfc395-q3-phase-boundaries`）就能独自撑爆一个 15 分钟的分片，加分片也救不了。

处置：

- 集中验证的命令与 CI 对齐：设 `AW_TEST_POSTGRESQL_URL`、不设 `AW_TEST_PROVIDERS`、不加 `--timeout`、`--randomize`；量时间时加
  `--coverage`（CI 开着覆盖率）。本机负载高时宁可少开分片，也不要靠放宽超时躲。
- 新增的重型用例先压掉浪费（每条用例重装整个 schema、重编 catalog 等），再按实测用 `setDefaultTimeout` 写明理由；单个文件要能放进
  一个分片的预算，超过约 150 秒就拆文件。
- 上库前按文件统计一次耗时（CI 日志里每条 `(pass)` / `(fail)` 后的时长求和），和分片预算对账，见下一条。
- 读全部生产文件的 AST 守卫（RFC-492 实撞，2026-11-13）：语料 3,000 多个文件，第一次读盘加解析在本机负载下要 4.1 秒，离默认 5 秒
  太近。解析结果在用例之间共用（按路径缓存说明符），`--randomize` 下哪条先跑由它付冷读，所以读全量的几条都给显式时限、写明实测。
  RFC-522 再撞（2026-11-20）：新用例逐个解析全部生产文件找两个名字，既没先按名字文本筛、也没给时限，CI 分片上 6.3 秒撞默认 5 秒；补上文本预
  筛（只解析含该名字的文件）、读盘缓存与 30 秒时限后，本机 1 分钟负载 64 下 1.3 秒。

## PostgreSQL 夹具的每例开销算在每条用例的 5 秒里（2026-10-26 实测，RFC-395 激活后 PG 用例整体慢约一半）

bun 报出的用例时长包含 `beforeEach` / `afterEach`（实测：700ms 的 beforeEach 加 300ms 的 afterEach，空用例报 1001ms），但单条超时只约束
测试体，每个 hook 各有各的预算（实测：3 秒 beforeEach + 3 秒测试体 + 1.5 秒 afterEach 报 7.5 秒，在默认 5 秒下照样通过）；`setDefaultTimeout`
同时改测试体和 hook 的缺省预算。所以按报出的时长看余量是偏严的估计。`describeEachProvider` 的 PostgreSQL 泳道每例都要整库 `TRUNCATE` 再回种快照行，这部分成本落在每一条 PG 用例上。

- RFC-395 激活后，epoch-2 的 `agent_workflow_meta.schema_history` 带一行约 4.2MB 的目录工件，回种它要 ~100ms，单次复位从 91ms 涨到
  209ms；应用装配的语句也从 380 条涨到 737 条（约 +150ms）。CI 上同名 PG 用例的中位耗时因此变为 1.5 倍（合计 1964 → 2986 秒），
  一批原本 2 秒上下的用例逼近 5 秒。
- 处置：复位时大种子表先比行身份（`ctid:xmin`），没变就不截不种，复位回到 ~108ms，见
  `packages/backend/tests/rfc395-harness-stable-seed-reset.test.ts`。往夹具快照里加大行、往每例装配里加语句之前，先算一下乘以
  八九千条 PG 用例是多少。
- 经 HTTP 启动真任务的用例结束后，测试组合的 dispose 不会中止已发起的任务驱动；它会继续读写，直到约 3.4 秒后被自己的写围栏终止。
  这期间下一条用例的整库 `TRUNCATE` 与它锁序相反，每次要等 `deadlock_timeout`（1 秒）才判 40P01，原来 4 次重试在约 3.2 秒内用尽。
  夹具的重试次数已放宽到 10 次（最坏约 11 秒，在 30 秒复位预算之内），上下界由 `rfc359-w8-harness-truncate-retry` 锁住；新写这类
  用例时，最好在用例末尾取消或等完它启动的任务。

## 大提交要同步核对「随语料增长」的测试预算，并看次日的 macOS 夜间（2026-10-26 实撞）

- `rfc370-committed-architecture-source`、`rfc376-report` 从 git 对象构建架构报告，耗时随语料超线性增长。RFC-395 II-b 让后端源文件
  多了约 12%，报告构建本机慢 28%，CI 开覆盖率时约慢 70%；macOS 夜间从 47.7 / 75 秒涨到 83 / 165.5 秒，越过了 60 / 120 秒预算。
- `backend-macos-nightly`（12 片、只跑 SQLite、15 分钟预算）不在主 CI 的门里，红了要到次日才看得到。macOS 并不普遍更慢（同一提交
  上 SQLite 用例的耗时中位是 Ubuntu 的 0.9 倍），但同一文件里第一条跑到的用例要付一次性夹具成本（RFC-395 V3 各文件 14–28 秒），
  随机顺序下由哪一条付并不固定：只看某条用例在 Ubuntu 上的常见耗时定预算，换个顺序就超时。按文件里最慢的那一次定预算。
- 大提交上库后，去看次日的 macOS 夜间和其它 nightly，按失败归因处理。
- 只在后端全量夜跑里跑的 PostgreSQL 半边（用例不在 `TEST_BACKEND_POSTGRESQL_FILES` 里）同样如此：推送 CI 没有跑过它，落地后的第一次夜跑才是它的第一份证据。RFC-714 的一条从落地起连红五夜、
  没有人登记，到 RFC-294 2026-12-22 对账才发现；夜跑长期红，新的红就看不出来。收口时把两种夜跑的结论写进记录。

## 增删测试文件会让排在后面的所有文件换分片：bun 的 `--shard` 按排序序号轮转（2026-10-27 实撞）

- bun 把测试文件按路径排序，第 i 个（从 0 数）进第 `i mod N + 1` 片。中间多出 k 个文件，排在它们后面的所有文件都换片，重的文件可能
  挤进同一片。`0b569f2bf` 新增四个 `rfc395-t19-*` 文件后，第 10 片挤进 `rfc395-production-source-manifest`（175 秒）、
  `rfc395-v3-validation`（113 秒）、`skill-identity-migration`（104 秒）等重的 PostgreSQL 用例：按上一轮实测估算约 752 秒，实际
  在两次 run 里都超过 15 分钟被取消（同一片里的重 PG 用例互相拖慢，比分散在各片时慢约 45%）。
- 新增或删除测试文件前后，用上一次绿 run 的单文件耗时模拟分片：从 36 个分片 job 的日志里按 `##[group]<文件>` 的时间戳切出每个文件的
  耗时，再按排序序号轮转求各片之和。最重一片超过约 600 秒（预算的约 67%）就要处理：同一任务的新用例合进一个文件，或者由用户裁决
  加片 / 改为按耗时分片。
- 本次处置：四个文件合并为 `rfc395-t19-migration-prep.test.ts`，估算最重一片约 573 秒。

## PostgreSQL 的大批量写路径别逐行发语句：吞吐随往返延迟线性变化，慢 runner 会把它放大成超时（2026-10-29 实撞，RFC-395）

- RFC-395 激活时新写的 epoch 2 逻辑复制目标端（`platform/persistence/postgresqlLogicalTarget.ts`）每个 chunk 逐行 INSERT、再逐行回读校验，
  250 行一块要约 500 次往返。周取证的大迁移从 epoch 1 的 255～359 秒变成 708 秒，下一轮分到慢 runner，过了 30 分钟期限还在拷。按
  `createPostgresqlCapabilities().batchInsertMax(每行绑定的列数)` 分批（每批一条多行 INSERT、一条按键回读）后，同样慢的 runner 上是 544 秒。
- 排查：每 100 毫秒采样一次目标库 `pg_stat_activity` 的活动语句。逐行语句排在前面、`wait_event` 多为 `ClientRead`，就是在等客户端往返。
- 这类路径的回归用例要数语句条数。记录器包着真连接池，会进 `rfc359-w5-postgresql-fake-runtime` 的账本（属守卫所说的正当一类，提交说明里
  写明）；用例里提到 `buildPostgresqlSchemaPlan` 这类符号，还会改动 `rfc359-w5-t19d` 的引用数。两本账都在 `tests/architecture/` 下，推之前
  本地把这个目录跑一遍。

## system-mock 适配器的退出码要按平台的失败分类写：「provider 暂时还没有结果」是 stale-input（6），不是 business failure（4）（2026-10-29 实撞，RFC-396 graph-care e2e）

- 平台的适配器运行器把退出码 2 / 5 / 6 / 其它映射为 configuration / transient（同输入重试，次数受执行策略限制，默认一两次）/ stale-input
  （先刷新）/ business failure（不重试）。`collect-pipeline` 遇到 business failure 判 blocked，case 永久停住；遇到 stale-input 回到观察。
- system-mock 流水线工具曾对「这个 head 还没有流水线」退出 4。平台在 MR 发布约 5 秒后就采集，用例要过几秒才注入流水线，慢机器上常抢在前面，
  于是 e2e 偶发卡死：Chromium 和 WebKit 都出现过，一度被误判为 WebKit 浏览器负载（`f69130169`，已撤回）。
- 区分「慢」和「卡住」：看同一条用例在多次运行里的耗时，若只有两种结局（这里是 1.5 分钟跑完，或整个等待窗耗尽），就是卡住，放宽等待窗没用。
  复现时故意让注入晚一些；诊断时可只读打开 e2e daemon 的 SQLite，看 `employee_reaction_rounds` 的轮次输出。

## e2e 的「崩溃屏障」要冻结整个进程，不能只挂住请求：同进程的后台 worker 会继续推进（2026-10-29 实撞，RFC-333 重启用例）

- `humanGateDecisionE2eBarrier.ts` 原先写完标记就让请求等一个永不兑现的 promise，以为「之后 harness 会 SIGKILL」。可事件循环还在转，
  daemon 自己的续跑 worker（1 秒一拍）会认领刚提交的续跑、起下一个节点；SIGKILL 晚到一点，测的就成了「节点运行中崩溃」，任务被正确地
  标为 `interrupted`，用例却按「提交后、唤醒前崩溃」等评审门，于是偶发失败，Windows 上杀进程慢，最常见。
- 定式：模拟「进程死在这一刻」就让它真的什么都不再执行：写完标记后 `for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)`。
  Bun 主线程上可用，定时器同时停住；进程照样能被 SIGKILL。
- 验证屏障是否真的冻结：起子进程（`bun run --define AW_E2E_BUILD:true …`），屏障之后看一个 5 毫秒定时器是否还在写文件。
- 复现「恰好落在窗口里」的偶发：把杀进程故意推迟到后台工作开始之后（这里是 1.8 秒），偶发就变成必现。

## e2e 里等「运行时已经起来」的屏障，预算要和等任务状态的一样：Windows 上这一步可以超过 15 秒（2026-10-30 实撞，runtime-scenario-matrix）

- 取消用例先等桩进程写出第一条 trace（证明运行时真的在跑）再发取消。这道屏障原来只给 15 秒，同文件等任务状态给的是 45 秒。Windows 上
  这一步要拉仓库、建 worktree、起编译过的启动器、再起编译过的桩进程：安静的 runner 上 6.5 秒，同分片里 `task lifecycle: interrupted`
  （两次 daemon 冷启动）和 RFC-396 旅程同时在跑时超过 15 秒；Linux 约 1 秒。10-30 主 CI 连续三次两轮都红（41012381194、
  41014515558、41020561352），其中两次落在纯文档提交上。
- 定式：屏障等的是「有进展」，不是在测速度，预算和同文件其它等进展的地方对齐；没等到就把现场一次导全：任务与节点行、桩进程走到哪一步、
  该任务的 daemon.log 行、daemon 名下还活着的进程。托管 run 不保留 daemon 的 home，失败后再去找已经晚了。
- 已排除：Windows 上 TERM 与 KILL 走的都是 Job Object terminate，超时用例每轮 8.5 秒左右收尾，不存在「TERM 被忽略、等满 10 秒宽限」；
  超时用例每次两条 trace 都在，说明运行时能在 8 秒节点期限内起来。慢在哪一段看 `[runtime-scenario-timing]` 行：`traceMs` 拆成
  `repoPrepMs` / `launchToSpawnMs` / `spawnToTraceMs`。
- 归因时按 exact SHA 把同一条用例的历次耗时排出来，比只看红绿快：这条在变红之前已经从 2~5 秒涨到 11 秒，首轮红的几次都和
  `interrupted` 重叠。
- 导出现场要起子进程（`ps` / PowerShell）时走 `e2e/command.ts` 的 `runCommandResult`：spec 源码里出现 `child_process`
  会被 `root-test-entrypoint.test.ts` 拦下（`af27212f5` 实撞）。它的输出缓冲是默认的 1MB，Windows 上只列映像名，别取命令行。

## 桩进程别拿 PID 当持久键的唯一部分：Windows 几秒内就复用 PID（2026-10-31 归因，workgroup-matrix claude-code）

- 现象：Windows 主 CI 的 `workgroup-matrix.spec.ts`「leader-worker」claude-code 变体偶发两次尝试都红在「leader 运行 6 次、期望 5 次」
  （2026-09-20 run 35512158270、2026-10-31 run 41153577424，后者出在 RFC-397 提交上，起初像回归）。9 月补的诊断显示多出来的那次是
  `runtime-session-lease/claim: runtime-session-conflict` 之后的一次 `wg-protocol-retry`。
- 根因：桩把 Claude 会话 ID 拼成 `stub-workgroup-<agent>-<pid>`；release 后的会话租约行为了续接会保留到任务结束，Windows 又几秒内复用
  PID，于是同一任务里后一轮的同名 agent 撞上租约主键 `(protocol, session_id)`。opencode 分支不发会话 ID，所以只有 claude-code 变体红；
  macOS / Linux 的 PID 单调递增，本机复现不出来。修法：会话 ID 加 `randomUUID()`（system-mocks 的回归用例锁住格式）。
- 定式：任何会落进唯一键的桩标识（会话、租约、锁文件名）都要带每进程的随机部分，PID 只当可读的关联信息。归因这类「只有 Windows
  红、同一 runner 原跑与重试一起红」的用例，先按用例标题翻同分片的历史日志，找有没有同签名的旧失败，再判断是不是本次提交引入的。

## PostgreSQL：被同任务写手不断改写的行 + SERIALIZABLE = 40001 风暴；只加锁也救不了旧快照（2026-10-30 实撞，RFC-397）

- 现象：扇出写分片偶发 `iso-setup-failed`，日志只有 Drizzle 的 `Failed query: update "task_execution_owners" …`。每笔数据写入都以 owner 行
  条件 UPDATE（`revision + 1`）开场；以同一围栏开场的 SERIALIZABLE 事务（effect、会话租约）在快照之后遇到被改写并提交的 owner 行就报
  40001，10 次重试耗尽后原样抛出。本机 8 路压测 4/64 失败、服务端 2316 次 40001、0 次死锁。
- 三条 PostgreSQL 事实（独立探针在 PostgreSQL 17 上实测）：
  - REPEATABLE READ / SERIALIZABLE 下，别的事务**改写**（不只是加锁）并在本事务快照之后提交的行，本事务再 UPDATE 或加锁都报 40001；
    对方只 `FOR SHARE` / `FOR UPDATE` 加锁不会触发。
  - 等行锁**不刷新** SERIALIZABLE 快照：等到锁之后读到的仍是等锁前的数据。所以「把围栏改成只加锁」会让 SERIALIZABLE 事务按旧快照判定——
    同键插入得 `23505`（不在 40001 / 40P01 重放之列），已结束的运行仍读作 `running` 并提交。旧围栏是靠改写行强制 40001、重放到新数据
    才「碰巧正确」的。
  - SSI 只在 SERIALIZABLE 事务之间判冲突，READ COMMITTED 写手对它不可见。
- 定式：单任务写入用 READ COMMITTED + 围栏 / 根锁 + 整笔重放（`withTaskExecutionAggregateWrite`）——等锁后按最新版本重判，之后每条
  语句都读到最新提交；SERIALIZABLE 只留给锁和约束都覆盖不到的跨行判据；跨任务共享的行用固定顺序的显式 advisory 锁。
- 归因 40001 风暴：给一次性 PostgreSQL 开 `log_statement = 'mod'`、`log_line_prefix = '%m [%p] v=%v x=%x '`，按（pid, 虚拟事务号）分组，
  看每个改写热点行的事务还写了哪些表；40001 全落在事务第一条语句上，就是「快照先于锁」。别凭直觉认定是最热的那条写路径——这次事件
  追加只占改写的约 3%。
- 测试里的三个坑：只记成功语句的 SQL 记录器看不见首次以 40001 失败的语句，要在派发时记录（含 SQLSTATE 与 `BEGIN`）；一次性故障注入的
  计数要用事务外建的 sequence（`nextval` 不随回滚复原，普通表标记会随回滚复原、导致每次重放都再报错）；「UPDATE 命中 0 行」的触发器
  PostgreSQL 写 `BEFORE UPDATE … RETURN NULL`，SQLite 写 `BEFORE UPDATE … BEGIN SELECT RAISE(IGNORE); END`。

## PostgreSQL：对方事务「已过提交检查、还没提交完」时，40001 的重放必败；单行 CAS 别放进 SERIALIZABLE（2026-11-13 实撞，终态维护认领）

- 现象：并发删同一个父任务下的两个子任务，其中一笔删除在推进维护认领（`transition`）时以裸 40001 失败（CI run 43391298633，
  `rfc359-w8-t28-lost-update` L6；同一签名 2026-11-02 已出现过一次）。`transition` 当时走 `DatabaseSession.serializable`，有 10 次重放。
- 先分清「重放用尽」还是「没重放」：后端分片的 job 日志末尾带着 PostgreSQL 容器日志（`ci-postgresql-service.sh stop` 打出来的）。按失败
  用例的时间窗数同一条语句的 `ERROR`：这次是 1 条 `COMMIT`（`Canceled on identification as a pivot, during commit attempt`）加 9 条同一
  UPDATE（`… during write`），79 ms 内落在 10 个不同后端上——正好是 `postgresqlSerializationRetry.ts` 的预算，是重放用尽。
- 为什么 10 次都败：SSI 在 `COMMIT` 开头做完提交前检查就把事务标成 prepared，提交完成之前它在别人的快照里仍是「进行中」。这段
  时间里别的事务读到它写的行就记一条对它的读写依赖，再写到它读过的索引页就被判成环上的枢纽、当场 40001
  （`Canceled on identification as a pivot, during write`）——重放多少次都一样，直到它提交完。重放退避上限 16 ms、10 次最坏累计约
  126 ms。按这条判定规则，那次 CI 里对方（另一笔删除的 `claim` 及其后的 `transition`）停在这个状态的时间合计盖住了全部 10 次尝试
  （约 79 ms）；CI 的库是缺省配置、开着 fsync。这一条是由报文与判定规则推出来的，CI 上没有直接量到对方那次提交的耗时；本机用
  下面的 `PREPARE TRANSACTION` 把同一状态摆出来，10 / 10 次失败、放行后一次成功。
- 两笔认领本来互不相干，被绑到一起有两个原因：
  - predicate lock 是索引页粒度（本文件「SERIALIZABLE 的 predicate lock 是索引页粒度，不是行」那一条）。成员行的外键检查
    （`SELECT 1 FROM ONLY … FOR KEY SHARE`）在 SERIALIZABLE 下同样给父表主键索引的叶子页上 SIREAD 锁（`pg_locks` 实测：
    `SIReadLock | page | …_pkey | 1`）；主键是 ULID，同一时段新建的行相邻、落在同一个叶子页，表大了也一样。
  - 规划器不一定走主键。`update … where id = $5 and revision = $6 and state = $7` 在没有统计信息的新库上被排成
    `Index Scan using idx_…_state_updated … Index Cond: (state = $7)`，`id` 只是 Filter——它扫过所有同状态的行，包括别人刚插入、
    未提交的那一行。要看真实计划，给一次性库加 `-c shared_preload_libraries=auto_explain -c auto_explain.log_min_duration=0`。
- 处置：只动一行的读—改—写（状态机推进、版本自增）用 `session.transaction` + `lockAggregateRoot` + 那一行上的 CAS，不要因为
  「先查后写」就放进 `serializable`；SERIALIZABLE 留给真正的跨行判据（这里的 `claim` / `snapshotTree`）。改完后同一场景 0 次 40001。
- 怎么把这个窗口确定性摆出来：`PREPARE TRANSACTION` 之后的事务正处在「已过提交检查、未提交」（需要
  `-c max_prepared_transactions=…`）。在同一个 `session.serializable(...)` 体里调被测的写入（会话重入会复用外层事务），最后
  `prepare transaction '<gid>'`，再从体外调另一笔操作，结束后 `commit prepared '<gid>'`。CI 的库没开两阶段提交，这个办法只用于本机
  定位；回归用例要锁成因（见 `tests/terminal-maintenance-transition-isolation.test.ts`：用行锁把一笔事务停在半路，让另一笔在这期间
  提交，断言没有任何语句以 40001 失败、也没有事务体被重放）。
- 等「另一笔操作停到某处」的测试屏障：等可观测的事件本身，并把那笔没 await 的操作接住——它先失败时由等待方抛出它的真实原因。
  按 tick 数留预算仍是在赌时间（这条用例的 500 tick 在本机高负载下 80 次里红了 24 次）；操作没人接时，失败会变成未处理的拒绝把
  用例判死，而等待循环还在空转，到点再在两条用例之间补一条误导人的「等不到」。
- 顺带：`test('…', async () => { … }, 60_000)` 的第三个实参写成**数字字面量**，prettier 才保持紧凑排版；换成具名常量，整个用例体会被
  重新缩进一层，diff 里全是无关行。

## Worker 的 strict init 帧另抄了一份配置 schema：给配置加键，帧要同步接住（2026-11-28 实撞，postgresql-evidence 自 11-01 每周红）

- 经过：RFC-398（cc81d09c4）给 `PostgresqlDatabaseConfigSchema` 加了可选的 `databaseName`（由 generation pointer 的 profileRef
  派生）。daemon 把整份 database config 交给维护 Worker，而 `platform/background/maintenanceProtocol.ts` 的 init 帧是另写的一份
  `.strict()` schema，没有这个键：Worker 每次启动都以 `unrecognized_keys: databaseName` 失败、退避重启，**PostgreSQL 上的维护作业
  （事件归档、保留期清扫、任务归档、worktree GC、webhook 投递 GC 等）从此一个都不跑**。单测里的帧全是手写的，四周里只有每周一次的
  postgresql-evidence 在报红，而它的报告只写「PostgreSQL maintenance stalled for 300s」、全部 pending，看不到原因。
- 值为 `undefined` 的键仍是键：`pointerConfiguration` 对不带库名的 env ref 也写下 `databaseName: undefined`，zod 解析后保留、
  `postMessage` 的 structured clone 也保留，strict schema 照样拒——所以不只是「指定了库名」的安装受影响。
- 处置：帧 schema 接住配置 schema 的全部键；回归用例走 daemon 自己的路径（pointer → `pointerConfiguration` →
  `DAEMON_SESSION_ADAPTERS` → supervisor 发出的帧 → `structuredClone` → Worker schema），不再手写帧（见
  `tests/rfc349-system-maintenance-provider.test.ts`）。
- 本机复现这个 workflow（不带崩溃矩阵；绿的时候约 3 分钟，停滞时另等 300 秒判定）：先 `bun run build:binary:e2e`、起一个一次性
  PostgreSQL，再

  ```sh
  RFC349_DATABASE_URL=postgresql://… bun run packages/backend/tests/helpers/rfc349PostgresqlHostedEvidence.ts \
    --mode large-soak --scale small --clients 10 --duration-seconds 20 \
    --binary dist/agent-workflow-e2e-<平台> --keep-home --report <文件>
  ```

  `--keep-home` 留下的 `home/logs/daemon.log` 里有 Worker 的真实报错。

## 装 Playwright 浏览器的 job 别跑在 `ubuntu-latest` 上：镜像一升级就装不上，浏览器缓存还会把它藏起来（2026-11-03 实撞）

- GitHub 2026-11-03 起把 `ubuntu-latest` 换成 ubuntu-26.04；`bun.lock` 里的 Playwright 1.60.0 不支持这个系统（26.04 从 1.61.0 起才支持），
  `playwright install --with-deps` 直接退出 1：`Playwright does not support chromium on ubuntu26.04-x64`。e2e-full-nightly、git-protocols-e2e、
  e2e-webkit-nightly 从当晚起每晚红在安装那一步。
- 主 CI 的 Linux e2e 却一直绿：浏览器缓存的 key 只有 `runner.os` 与 `bun.lock` 的哈希，换了镜像照样命中；命中时只跑
  `playwright install-deps`，它打印同样的拒绝却以 0 退出，测试用的是旧镜像上下载的浏览器。下一次改 `bun.lock` 或缓存过期，这条腿就会和夜间一样红。
- **定式**：凡是安装 Playwright 浏览器的 Linux job 都钉在明确版本的镜像上（现为 `ubuntu-24.04`，与视觉回归夜间同理），由
  `packages/backend/tests/ci-playwright-runner-image.test.ts` 锁住「不用 `ubuntu-latest`、且镜像在已安装 Playwright 的支持表里」。
  要换镜像就和 Playwright 一起换；升级 Playwright 会换浏览器构建，视觉回归的 Linux 基线要按 `e2e/visual-regression.README.md` 刷新并复核。

## 挪 / 删文件要同步 workflow 的 `paths:` 触发清单：漏改不报红，那套 workflow 只是从此不再随提交触发（RFC-451 实查，2026-11-05）

- `on.push.paths` / `on.pull_request.paths` 只在改动命中某一条时才触发；条目指向的文件被挪走或删除后，那一条永远不会命中——不报错、
  不变红，套件只剩 cron 在跑。RFC-451 把 `services/gitRepoCache.ts`、`services/repoBatchImport.ts` 迁进 source-control 时，
  `git-protocols-e2e.yml` 的两份清单仍写着旧路径；按路径段扫源码引用、改 import 与源码文本锁都扫不到 workflow。
- **定式**：挪 / 删文件时把 `.github/workflows/*.yml` 一起 grep 旧路径；`packages/backend/tests/ci-workflow-path-filters.test.ts`
  锁住「每条 `paths` / `paths-ignore` 的字面条目存在、每条 glob 的目录前缀存在」。原文件里有逻辑被拆到别处（如 RFC-451 的子模块
  参数解析归平台）时，拆出去的新文件也要登记，否则那段逻辑的改动同样不再触发。
- **文件没挪、依赖改成注入也一样**（RFC-487）：doctor 原来直接调一族的 `getRuntimeDriver`（`services/runtime/index.ts` 已登记），改成调
  注入的探测端口后，真正执行的代码落在 runtime-management 的两个新文件里，由 bootstrap 的 doctor 工厂绑定；三个文件都不在清单上，
  doctor 的文件本身却还在，按旧路径 grep 什么也扫不出来。改依赖时按「被测用例实际走到的文件」核对清单：实现方与绑定方都登记，
  `push` 与 `pull_request` 两份各一条。

## 挪文件前的检索：文本检索扫不到的四处，以及“没搜到”可能是命令没跑（RFC-572 实撞，2026-11-24）

把 `util/` 的六个文件挪进 platform 时，按旧路径（`util/process` 一类）在 `src` / `tests` / 脚本 / workflow 里搜过一遍、逐处改了，集中验证里仍然红了
四个用例。漏的都不是 import，而是：

- **已提交的 JSON 账本**：`architecture/commons-manifest.json` 把公共内核按文件路径登记；
  `rfc317-architecture-ledgers` 与 `rfc473` 会查“清单里的文件都在”。
- **分段拼出来的路径**：`readSource('util', 'process.ts')`、`resolve(SRC, 'util', 'lock.ts')` 这类写法里没有 `util/process` 这个子串。按
  `'util',\s*'<文件名>` 再搜一遍。
- **别的边界锁的放行名单**：被挪走的文件若是某个“叶子”文件的依赖（`rfc377` 的 `util/git` 只许取 `@/util/` 与同目录），那把锁要同步——先想清楚它
  锁的是什么，再按精确说明符放行，不要整目录放行。
- **用例里的夹具字符串**：按正则改写 import 说明符的脚本，会把反例源码字符串里的 `from '…'` 一并改掉，对应的期望值要跟着改。改写后看一眼 diff 里
  “不是真 import 的改动行”。RFC-617 又撞了一次，而且那条伪造源码不该改：`rfc593` 的 `'@/util/gitHardening'` 是 `util/git` 前缀的近似对照，
  改成新路径后对照失效、期望值对不上。改写只认语法树上的模块说明符（import / re-export / `import()` / `require` / `mock.module` 的实参），
  伪造源码保持原文；改完按语法树逐文件比一遍字符串字面量的增删，剩下的每一处都要说得出为什么改。
- **仓库根的 `tests/`**：`tests/perf/run.ts` 按相对路径直接取 backend 源码，CI 的 perf 任务直接跑它；只扫 backend 与根 `scripts/` 会漏
  （RFC-617 实撞，集中验证时补改）。
- **把读者文件当样本的对照断言**：`rfc456` 的一条负对照拿 `cli/stop.ts` 当真实文件，把它取 platform 的 import 列表整份钉住；挪文件让这个读者多了
  一条 import，对照就红了（这一条是推上去之后 CI 报的）。本地没查出来，是因为选用例时把“只改了一行 import 的读者文件”按“谁直接 import 它”
  选，没有按“谁按路径读它的源码”选——按文件名做文本匹配会把选集撑到全量的四分之三，收窄时把这一类一起收掉了。读者文件多的搬迁，要么老实
  按读者的**完整相对路径**（不是文件名）再选一遍，要么认下“本地选集有这个盲区、以 CI 的全量为准”并在记录里写明。

- **用正则写的路径**（RFC-574 查出，2026-11-25）：`/@\/(?:db|services|util\/(?:lock|paths|migrationsFolder))/` 这类“不许取”判据里没有
  `util/lock` 这个子串（斜杠转义、名字放在分组里），按路径的文本检索找不到。文件挪走后它**不会红**，只是从此匹配不到新位置、悄悄失去作用——
  RFC-572 与 RFC-573 各留下一处，到 RFC-574 才查出来。按 `util\/`、`util/(?:` 再搜一遍，逐条看分组里有没有被挪的名字；改认新位置时顺手补一条
  “伪造的越界 import 必须被认出”的自证。还有一种不提任何文件名的：**泛化放行**（`/^@\/(?:…|util\/[A-Za-z]+)$/` 放行整个 `util/`），文件挪出
  目录后放行就失效、判据变红（RFC-574 推红一次）。按 `util\/\[`、`util\/\w`、`startsWith('@/util` 搜，不要只按名字筛。
- **按文件自身位置算出的路径**（RFC-574 查出）：`resolve(import.meta.dirname, '..', '..', 'db', 'migrations')` 这类写法，文件换了深度结果就变，
  而且编译期、类型检查都看不出来。挪之前对被挪文件搜 `import.meta`、`__dirname`、`process.cwd()`，有就改层数并用用例直接断言解析结果。

- **挪的是一条语句或一个名字，不是整个文件**（RFC-660 推红，2026-12-06）：两把从 `tests/` 根目录扫全树的守卫按路径或精确名单登记，按 import 选用例
  选不到它们。`rfc349-postgresql-numeric-projection` 的 `DECODED_BY_CALLER` 以“src 相对路径 + 投影的第一个别名”登记聚合的解码说明——把仓库组记忆
  计数从 source-control 原样挪进 memory 的新文件后，说明还挂在旧文件下，新文件的投影就成了未登记（旧键随之过期）；`rfc502` 的 `NEW_FILES` 钉住端口文件
  恰好声明的名字，在那里加一个端口类型就红。挪语句或加名字之前，按语句搬出 / 搬入文件的 src 相对路径与端口文件名在 `tests/` 里各搜一遍，命中的登记逐条跟着改。

- **`e2e/` 与其余包**（RFC-574 查出）：只在 `packages/backend` 里搜，会漏掉 `e2e/*.spec.ts` 注释里“实现在 `util/process.ts:39-52`”一类的指针；
  它们不红，只是从此指向不存在的文件。检索范围至少包括 `e2e/`、`scripts/`、`.github/` 与 `docs/`。

- **`design/` 里的 Markdown 链接**（RFC-574 推红，2026-11-25）：`design/**` 的正文是历史记录、不随改，但其中写成 `[…](../../packages/…/x.ts#L12)`
  的**链接**会被 CI 的 `Markdown link check (design/)`（lychee）逐条解析，目标文件挪走就红。挪文件前用
  `grep -rnoE "\]\([^)]*<旧路径>[^)]*\)" design docs` 查链接，有就只改链接目标（行号对一下新文件），不动正文。删文件同理（RFC-584 再犯）：
  没有新位置可指时，把链接改成反引号里的纯文本并注明删除，历史陈述本身不改。
  **再撞（2026-12-18，RFC-719）**：设计门与实现门的模拟都只跑代码、用例与守卫，不跑这条链接检查；移动入站文件时只改了代码与用例里的引用，`RFC-701` 设计文档里指向旧路径的一条链接让推送的 CI 红了一格。移动或删除文件的 RFC，把上面这条 grep 写进实现的清单，与改引用同一步做。

- **源码摘要锁**（RFC-575 查出）：`tests/fixtures/*.json` 里有按 SHA-256 钉住的已审读源码（例如 `rfc395-serialized-insert-source-locks.json`），
  被挪文件的读者哪怕只改了 import 一行，摘要也失效，判据会把那几处当成新债。挪之前扫一遍 fixtures 里 `path` + `sha256` 的条目，对改动文件重算；
  只改了 import 的就更新摘要并在提交说明里写清楚。
- **按目录名判的规则**（RFC-575 查出）：`rfc371` 不许 platform 下路径匹配 `/observ/`。给新目录起名前，搜一下 `tests/architecture/` 里作用在路径上的
  正则。
- **`grep -E` 的 `\s`**：macOS 的 `/usr/bin/grep -E` 不认 `\s`，`'util',\s*'errors'` 一类的模式什么也搜不到却不报错（RFC-575 漏过一处分段路径）。
  用 `[[:space:]]`。
- **检索结果别截断，按名字拼的路径单独搜**（RFC-579 推红，2026-11-25）：按文件名列表拼路径的写法（`for (const f of ['clarify', 'reviews'])
SRC(`routes/${f}.ts`)`）里既没有 `routes/clarify` 也没有 `'clarify.ts'`，只剩一个裸名字；它出现在对名字列表的检索里，但那次检索的输出被
  `head -20` 截掉了。挪文件前把全部检索结果写进文件再逐条看，另搜 `routes/\${`、`` `routes/ `` 一类模板写法；对分成多行的段式路径
  （`'routes',` 换行 `'developmentConfig.ts'`）用跨行匹配（Python 的 `re.S`）搜。
- **前端与 shared 的用例也读后端文件**（RFC-579 推红）：`packages/frontend/tests/code-config-api-base.test.ts` 按段拼路径读后端的路由文件，
  核对前端调用的端点确实挂着。检索范围要包括 `packages/frontend/tests`、`packages/shared/tests`，不能只在 `packages/frontend/src` 里排除前端。
- **名字列表里要挪的名字不一定在表头**（RFC-583 查出，2026-11-25）：`['auth', 'docs', 'plantuml'].map((name) => join(SRC, 'routes', `${name}.ts`))`
  里要挪的是后两个，只认表头位置的正则会漏。按“表里任意位置有这个名字、前后几百字以内出现目录名”搜。
- **workflow 的路径过滤也逐条列文件**（RFC-584 查出）：`windows-platform.yml` 的 `push` / `pull_request` 两份 `paths:` 都列具体文件，`rfc473`、
  `rfc474` 与 `test-suite-policy` 校验它们都在；挪或删文件时检索范围要含 `.github/`。
- **别处对“这个目录有多少文件”的非空下限**（RFC-589 / RFC-590 推红，2026-11-25）：搬空一个目录时，钉的不只是路径——`rfc439` 要求
  `routes/` 下的文件数 `> 10`，`rfc317-runtime-spawn-capability-guard` 要求“`routes/` 的文件加一个显式列入的应用文件”合计 `> 10`。这类断言只是在证明
  枚举没断，却写成了数字，目录按设计缩到下限以下就红；它们既不提被挪的路径也不提被挪的符号，按名字选用例选不到它们。挪文件前搜一遍
  `toBeGreaterThan(` / `toBeGreaterThanOrEqual(` 与目录名（`routes`、`ROUTES_DIR` 一类）出现在同一用例里的地方；改的时候把“这个目录的枚举非空”单独断言，
  别再跟别的文件合计。

另一半教训是**检索本身没跑**：zsh 里一条命令只要有一个通配没有匹配（`grep -rn pat architecture/ tests/architecture/*.json`，后一个目录下没有
JSON），整条命令在执行前就中止，只打印一行 `no matches found`，看上去和“没搜到”一样。查空结果时先确认输出里没有这一行；需要通配时用
`for f in dir/*.json; do grep … "$f"; done`，或者直接给目录。

## 文件挪进模块后，模块内部别再经**本模块的 public 入口**取值：public 反向 import composition barrel，barrel 一导出它就成了求值环（RFC-452 实撞，2026-11-05）

- 现象：集中验证里 70 多个用例文件在一两秒内全红，报的都是 `ReferenceError: Cannot access 'taskExecutionModuleInternal' before
initialization`（`modules/task-execution/public/participants.ts`）。tsc / eslint 全过——这是模块**求值顺序**的问题，类型层看不见。
- 成因：迁入 task-execution 的会话树读端原样保留了旧取法——经 `public/participants` 取 `selectNodeRunPromptOperations`。它在 legacy 时只被
  路由晚加载；迁入后被新的诊断装配用，而诊断装配从 composition barrel 导出。`public/participants` 自己又从 barrel 取 `taskExecutionModule`：
  barrel 求值到一半 → 诊断装配 → 会话树读端 → `public/participants` → 读 barrel 里还没初始化的 const。
- **定式**：模块内部的**值** import 一律直取声明处，不经本模块的 `public/*`（public 是给模块外的，它常常反向取 composition）；类型 import
  会被擦除，不受影响。挪文件进模块时，把迁入文件里对本模块 `public/*` 的值 import 列出来逐个改指声明处；`backend-value-scc` /
  `repo-value-scc` 计数（架构 counts）也会因为这个环从 0 变 1。

## 把纯函数 / 纯数据挪进模块的 `domain/`：连带的 `node:path` 也算越界（RFC-453 实撞，2026-11-05）

- 现象：集中验证里 `tests/architecture/rfc317-module-boundary.test.ts` 的 `R2` 两条红——账本多出
  `modules/workspace-insight/domain/lang/languages.ts -> node:path`，「`R2` 债务全部落在 application 层」也随之失败。tsc / eslint 全过。
- 成因：`domain` 层除了不许反向 import legacy，还不许取宿主模块：`tests/architecture/census.ts` 的 `DOMAIN_FORBIDDEN_PACKAGES`
  （`bun:sqlite`、`node:child_process`、`node:fs`、`node:path`、`node:process`）对 domain 文件逐条记进 `R2`。扩展名表本身是纯数据，
  但原文件的 `resolveLang` 用 `extname` 取扩展名，整段挪进 domain 就带进了 `node:path`。
- **定式**：往 `domain/` 挪文件前先 grep 这五个包；纯字符串能做的（取扩展名、拼相对路径）在 domain 里用纯字符串实现，并加一条与原
  `node:path` 取法逐例比对的用例（目录名带点、点文件、尾随斜杠、`..`）——这也让 domain 的结果不随 Windows / POSIX 的 `path` 语义变化；
  真要碰宿主的逻辑留在 `engine` / `infrastructure`。

## 把代码挪出组合层：新文件的名字、依赖与新用例的字面清单都别带方言（RFC-517 实撞，2026-11-19）

RFC-517 把 system-operations 模块根里一句 schema 计划核对挪进 `application/postgresqlSchemaPlanAdmission.ts`（取 platform 的
`PostgresqlSchemaPlan` 类型），本地首批里三条看似无关的架构账本同时红：

- `rfc359-w5-t17-provider-file-location`：`platform/persistence/` 之外多了一个带 `postgresql` 的文件名；
- `rfc349-provider-cutover`：application 文件多了一条对方言模块（`platform/persistence/postgresqlSchema`）的依赖——同一条 import 在组合层里早
  已登记，挪进 application 就是新增；
- `rfc359-w5-t19d-coverage-parity`：新用例的字面 import 清单写出了方言侧的模块名与符号，成对适配器 postgresql 一侧的测试引用数 +1。

**做法**：迁出的代码若只用到方言类型的一两个字段，参数按结构写（例如 `{ readonly contractDigest: string }`），文件名与函数名不带方言；新用例
也别把方言模块名、方言符号写进字面清单。确实是方言实现的，落 `platform/persistence/`，或照 T17 的报错说明把新增写进账本并说明为什么。

RFC-518 把 23 个文件整个挪出组合层时，又有三类按文件名搜不到的锁跟着变：门自带的语料下限（RFC-515 门对组合层文件数的下限）、假定名单非空的变
异用例（`rfc376-structural-guards` 的 allowlist mutation，名单清零后要换伪造项）、按“谁 import 模块根”记的消费方账本
（`rfc310-architecture-lock` 的 `COMPOSITION_CONSUMERS`——bootstrap 从深引用改经模块根，就会多出消费方）。集中验证的批次里要带上全部
`tests/architecture/` 与记模块根消费方的用例。

## 删除一跳转出（facade）：守卫看见的是转出背后的真相（RFC-454 实撞，2026-11-05）

RFC-454 删 30 个 `services/` 一跳转出，tsc / eslint 全过，集中验证里 8 个文件红，没有一个是行为问题，全是转出遮住的东西露了出来：

- **读转出内容的文本锁**：`cross-clarify-designer-rerun-no-rollback` 用 `resolve(…, 'services', 'clarify', 'service.ts')` 读源码再断言
  「不含回滚助手」——转出里只有再导出行，这条断言一直落空，转出一删就 ENOENT。整串搜 `services/clarify/service` 搜不到路径片段
  写法（同上文 RFC-393 那条）。
- **被再导出链挂住的文件**：只剩用例在用的 oracle / 旧入口，因为转出的再导出链被 RFC-376 G14 算作可达；转出一删，不可达精确清单
  多出 3 个（`rfc376-structural-guards`）。
- **进入新模块的目录守卫**：函数挪进 task-execution 后落进只扫该模块的守卫（`rfc339-wrapper-runtime-cutover` 禁 task-execution 里
  裸读 `.nodeIds`），在 collaboration 时不受约束。
- **开放类型进 public**：带 `unknown` 字段的类型从 infrastructure 改经 owner 的 `public/*` 导出，W0-R public surface 偏差随之 +2
  （`rfc294-architecture-preflight`；偏差记在第一条走到该声明的导出链上，看上去像是别的符号的问题）。
  反过来也一样（RFC-461 实撞）：把 public 声明里借道 `services/` 的类型改取定义处，偏差 −1，同一个用例的精确清单随即报 **stale**，
  要同时删去那条登记；上一个 RFC 的用例若钉了「还剩下的」（RFC-460 钉 memory 蒸馏只剩 `services/runtime/types`），后继 RFC 收掉它时
  一起改——两条都只有跑全量守卫才看得到，tsc / eslint 不报。
- **sha256 源码锁连依赖一起钉**：`tests/fixtures/rfc395-serialized-insert-source-locks.json` 的条目把调用方文件的摘要也钉住，只改
  三行 import 也失配（`rfc359-w8-t29`）。RFC-537 再撞：只给 `clarify/seal.ts` 的一处提交后投递补了实参，摘要失配、三处已复核的插入点落回账本；
  选用例的脚本跳过了 `tests/fixtures/`，按路径筛不到这份锁。改到写方文件前先在 `tests/fixtures/` 里搜它的路径，摘要随改并在 `why` 里记下复核。
- **带 authority 入参的纯判定进 `public/types`**（RFC-466 实撞）：入参类型名以 `Authority` / `Capability` / `Actor` / `Claim` /
  `Token` / `Tx` 结尾（例如 `ResourceAclAudienceAuthority`）的函数一经 `public/types` / `public/events` 转出，就命中 W0-R 的 capability
  名称规则（`rfc294-architecture-preflight` 的 capability 归属用例红出 `… leaks through public/types`，SQLite 上那条用例很慢、高负载时
  先撞时限，PostgreSQL lane 里才看到这句）。这类纯判定放 owner 的 `public/queries`（与其它纯判定同处），不要为过门改类型名。
- **转出是某个 public 符号唯一的消费方**（RFC-466 实撞）：转出一删、或唯一的读者迁进用例树，架构报告的 `unconsumedPublicSymbols`
  就涨（intent 的 `canAuditIntentSessions` 只有 facade 转出，`callEdgeKey` 只有迁走的预言在取）——按 RFC-294 design §3.3 当场收回。
  只把值挪走、留下一个只剩 `export type` 的 public 文件，它没有值 import，会变成**新增的不可达生产文件**（type-only import 不算可达边）；
  没有 importer 就整个删掉。删前后各采一次架构报告，比对 `unconsumedPublicSymbols` 与 `unreachable-production-files` 两张清单。
  RFC-491 再撞（迁走的是读者，不是转出）：只供契约用例的本机任务运行与 `services/systemAgentRun.ts` 移出生产后，source-control 的
  `resolveBoundaryMounts`、task-execution 的 `SystemAgentObservationRun` 各成未消费、越过上限，到首批的 `rfc376-structural-guards` 才红。
  迁出前对被迁文件 import 的每个 `public/` 符号全仓查一遍其余生产读者；没有就同批撤下出口，读者改取声明处。
  RFC-492 第三种（读者迁进本模块）：运行时驱动一族从 `services/` 整族迁入 runtime-management，它取本模块 public 的 14 个出口失去模块外
  读者。迁移前用架构报告 `publicSurfaces[].productionConsumers` 找出消费方全在被迁文件里的符号，同批撤下，读者改取声明处。
  RFC-524 再撞（2026-11-20）：删没有使用方的旧版流水线证据桥时，它是 integration public `PipelineEvidenceExecution` 唯一的读者（未消费 8 →
  9）；把组合层的打开前恢复入口移进测试助手时，application 的同名用例只被它 import，成了不可达生产文件（15 → 16），都到首批的
  `rfc376-structural-guards` 才红。删或移一个文件之前，对它 import 的 public 符号与本模块文件各查一遍其余生产读者；没有读者的随同处理。
  RFC-576 / RFC-577 再撞（2026-11-25，路由迁入 owner 模块）：撤回只被路由用的符号之后，它们在类型里引用的 public 符号也跟着落单——报告把
  “被另一个 public 符号的类型引用”也算消费（`publicTypeConsumerIds`），不管那个符号自己有没有人用，所以撤回要一层层算到不动点（两个 RFC 都是第一次
  出报告才发现第二层）。迁移前按报告的 `productionConsumers`、`consumerEdgeIds`、`publicTypeConsumerIds` 三项模拟撤回（做法见 RFC-578 design §3）。
  RFC-638 又一例（2026-12-04，legacy 路由 `routes/accountRepositoryTransportCredentials.ts` 迁入 source-control）：报告把 legacy 目录里的文件算作
  public 的消费方，路由一进模块，它取的 source-control `OwnRepositoryCredentialSubject` / `RepositoryTransportCredentialError` 与 integration 的
  `CodeHostConnectionProbe` 同时落单，integration 的 `public/types.ts` 还会成为不可达文件。设计门在动手前就查了出来：把 HEAD 的
  `readReportSource(root, 'HEAD').units` 换上“迁移后的文本”（或直接换上工作树里改过的文件）再跑 `buildArchitectureReport`，比对两次的 `gates`，
  不用提交、不用导出就能看到每项计数的变化。
  算到最后模块可能整个没有 public 面（RFC-577 的 task-catalog），那会撞 `rfc317-module-boundary` R3 的“没有 public 合同的模块”账本与几处“有
  public 面的 context 至少 N 个”的下限，是结构决定，先停下另议。同类连带：W9-D 把 legacy 文件迁进模块，只数非模块文件的下限
  （`rfc317-table-ownership` 的非模块语料）随之下降；RFC-310 的 OS 架构清单（`design/RFC-310-…/os-architecture-manifest.json`）记着
  execution-contract / digital-employee / event-center 的顶层目录与模块外依赖，给它们加 `inbound/` 或改 `bootstrap/httpRoutes.ts` 的取法都要同步。
  另一处按路径认路由的是发布注册表（RFC-578 补正）：`scripts/release-upgrade/registry.ts` 按 `routes/<name>.ts` 是否存在判断一个版本有没有
  mcps / schedules / workgroups / memories 等能力，路由迁走后下一次登记会静默记成“没有”，发布门随之少验。现在旧路径不在时读 HTTP 面注册的
  端点（`lib/model.ts` 的 `httpSurfaceRegisters`）；新增一项按路由判的能力也走这个读法，改完本地跑 `registry.ts --check` 确认已登记版本无漂移。
- **整族迁入模块后，只数模块文件的门跟着变**（RFC-492 实撞）：`services/` 文件迁入 `modules/<ctx>/` 后，`export-star-barrels`（只数模块内
  的星号转出）、R1 的装配根清单（`census.ts` 的 `BOOTSTRAP_FILES`，新加的 bootstrap 装配文件要登记）、`rfc349-provider-cutover` 的业务层
  provider 债（`services/` 算业务层、`infrastructure/` 不算）都会变。迁移后先跑一次架构报告与 `rfc317-module-boundary`、
  `rfc349-provider-cutover`、`rfc376-structural-guards`，按报告收紧或销账。
- **正则批量改 import 说明符会连带改到测试夹具字符串**（RFC-492 实撞）：按 `from '…'` 匹配的替换也改了负对照与逆变换夹具里写成字符串的
  import 语句（RFC-328、RFC-462、RFC-213 三处），断言随之失去原意。批量改写后，把改动行里不是 import 语句的那些逐条列出来复核（或只改 AST
  里的 import 声明）。
- **钉调用行原文的源码兜底**（RFC-466 实撞）：把直调改成端口注入之前，按被改那一行的**原文**全仓搜用例——`rfc359-w58` 钉着
  `canViewResource(dependencies.db, actor, 'workflow', workflow)`，改成 `dependencies.canViewWorkflow(...)` 后 1 ms 内红；兜底改成同时锁
  注入的调用与实现处的那一条，等价于原来那一行。
  RFC-514 再撞（2026-11-19）：驱动入口的 `runTask(createTaskRunPorts(opts, topology, runtimeComponents))` 一行被
  `rfc408-task-control-plane` 与 `rfc332-task-engine-contracts` 经 `source()` 一类辅助函数读原文钉着，按文件路径扫 `readFileSync` 找不
  到；迁移前把被迁的每一行原文（不只是文件名）全仓搜一遍。同一次迁移又漏了 `rfc098-write-lock-registry`：它用正则钉原文，括号与点都转义
  （`gcTaskWriteSem\(opts\.taskId\)`），按字面原文搜不到，`6be6ac4e3` 的 CI 因此红、`efdff656e` 补正——搜原文时连同转义写法一起搜。
  RFC-520 再撞（2026-11-20）：设计时按被删的四个工厂名全仓搜锁，结果经 `| head -24` 截断——18 个命中文件只看到 6 个，漏了
  `rfc271-cli`（`toContain('composePostgresqlResourcePackageCatalog({')`）与 `rfc370-storage-and-worker-root-bindings`（按裸名
  `oneRoot(source, 'composePostgresqlResourcePackageProvider')` 找到那次调用、再核对实参），首批才红。搜锁时先 `grep -l` 列出全部命中文件，
  逐个看它读不读被改的文件，再判它是锁还是夹具；别让 `head` 截断命中清单。
  RFC-524 再撞（2026-11-20）：按被删的名字全仓搜过锁，仍漏了两条钉回落原文的：`rfc370-evidence-artifact-root-bindings` 钉
  `deps.evidenceArtifacts ?? new EvidenceStore(…)`，`rfc349-development-admission-postgresql-adapter` 钉
  `deps.admissionLookup ?? createAdmissionLookup(deps.db)`。回落里构造的是仍在的名字，按删去的名字搜不到，首批才红；改回落前把每处回落那一行
  的原文片段（`?? new X(`、`deps.x ??` 一类）也全仓搜一遍。
  RFC-525 再撞（2026-11-20）：名字与回落原文片段都搜过，仍漏了两条不写原文的锁：`rfc370-plugin-installer-roots` 按 AST 数
  `createLocalPluginInstaller` 的调用（要求恰 1 次、父节点是 `??`、左侧是 `input.installer`），`rfc349-postgresql-resource-package-bootstrap`
  把两个本机工件属主列进“组合层源码必须含 `X(`”的清单，首批才红。按名字筛完，再按被改文件的路径（`'…/pluginOperations'` 一类字面量与
  `readDaemonGraphSource`）筛出读取其源码的全部用例一起跑；这一步筛出的用例数常是按名字筛的数倍。
  RFC-537 再撞：经 `readDaemonGraphSource()` 一类助手读源码的用例，文本里既没有路径也没有名字，按路径与名字都筛不到。先找出读被改文件源码的
  测试助手（`tests/helpers/daemonGraphSource.ts`、`deploymentSelectionSource.ts`、`tests/architecture/census.ts`、`architectureReport.ts`、
  `tests/fixtures/rfc359-p0-mutations.ts` 等），再按 import 闭包选到经它们读源码的用例；这一步补出 113 个，其中 57 个 RFC-533 的口径也没选到。
- **把组合层的回落挪进共享测试助手时，别盖掉用例自己给的值**（RFC-524 实撞，2026-11-20）：`providerHttpApplication` 先 `...selections` 展开
  用例给的选择，RFC-524 在后面显式写 `daemonRuntime: createFileDaemonRuntimeQueries(…)`，把 `rfc370-daemon-runtime-query-bindings` 经
  `scope.open({ daemonRuntime })` 给的查询盖掉，CI 分片 21/44 才红（`fa52dfdfc`）。此前组合层做的是“给了用给的，没给才造”，助手里要写成同样
  的 `selections.x ?? 造本机的`。改共享助手前，先全仓搜经它传入被改那一项的用例并逐个跑；抽样用到助手的用例照不到这种覆盖。
- **定式**：删转出前按文件名本身全仓搜（含路径片段），读转出内容的锁改读实现文件（断言因此落到实处）；被转出挂住的 oracle 在同一个
  RFC 里决定去留并登记；经 public 导出的类型给闭合类型；往模块里挪函数前 grep 该模块的目录扫描守卫（`.nodeIds`、
  `DOMAIN_FORBIDDEN_PACKAGES` 等）——以模块根目录为根走文件的扫描（`walk(join(…, '../src/modules/<模块>'))`）既不写被迁文件的路径也不写它的名字，
  按改动路径 / 名字选用例永远选不到：RFC-593 把 `util/git.ts` 迁进 source-control，`rfc310-pr7-no-merge-capability-scan`（以 source-control 等三个
  模块为根、逐行找 `push` 与 force 形态）把 `worktree remove` 的 `args.push('--force')` 认成强推，主 CI 一个分片才红（`f48df41c2`）。迁入前按目标模块
  的根目录写法 grep 用例；改到被 sha 钉住的文件就重钉并把复核写进该条 `why`。
- **删光一个目录时，本地导出仓库会骗人**：在导出仓库里按路径逐个删文件，目录本身留成空目录；`rfc217` 的 G5 / G7 用 `readdirSync`
  扫 resource-catalog 的 `legacy/workgroup/`，导出里扫到空目录照样绿，CI 的干净 checkout 里没有这个目录，直接 ENOENT 红
  （主 CI 一个后端分片）。导出仓库删文件后要连带删掉变空的目录；删光目录前 grep 用例里按目录扫描的写法（`readdirSync` / `walk(` 加该目录名）。
- **从留下的文件里拆走一段，按路径搜不全（RFC-455 实撞，2026-11-06）**：`decodeZip` 从 `legacy/skill-zip.ts` 拆进 resource-catalog
  `domain/zipArchive.ts`，skill-zip 本身还在，于是读它的文本锁不报 ENOENT，只是 `toContain('export function decodeZip')` 落空
  （`rfc345-provider-neutral-classic-facades`）。拆段前除了按文件名搜，还要按被拆走的声明文本搜（`export function X`、`export const X`）。
  同一轮的另一个坑：违规样本被**生产侧**先拒了——`util/zip` 的 `encodeZip` 自己就拒绝 `../` 路径，用它造穿越样本，抛错的是编码器，
  被测的 `decodeZip` 根本没跑到。负样本要绕开同侧校验（这里用 fflate `zipSync` 直接打包），并断言被测方的错误码，不断言消息片段。
  RFC-493 再撞（2026-11-13）：工作流校验本体从 `legacy/workflow.validator.ts` 拆进 domain，原文件还在，读它找规则码的三条锁
  （`cross-clarify-validator-rules`、`multiplicity-prepass-singleton` 与**前端**的 `rfc203-validation-copy`）不报 ENOENT，只是找不到内容。
  它们都用分段拼路径（`'legacy', 'workflow.validator.ts'`），按整段路径搜漏掉；拆段后按文件名本身扫一遍全仓（含 `packages/frontend`）。
  全量又撞到两类：生产代码里的登记数据把文件路径当读点（intent 教学登记的 `VALIDATOR`），以及迁移后**静默变空**的否定锁（“这个文件不含
  X”——内容搬走后照样绿）。最稳的扫法是 AST 取代码里的字符串字面量（排除注释），对全部包、`e2e`、`scripts` 各扫一遍，逐条看它断言的是
  留下的内容还是搬走的内容。
- **把 composition 里的内容迁出时，bootstrap 取的名字仍要经 composition**（RFC-494 实撞，2026-11-13）：按名字批量改 import 会把
  bootstrap 也改成直取 `modules/<ctx>/application/…`（或 `domain/…`），那是 R1 的越界边（bootstrap 只经模块的 composition 进入模块）。迁移后
  grep `src/bootstrap` 里指向 `domain/`、`application/`、`infrastructure/` 的 import；bootstrap 要的名字由 composition 转出（与 RFC-492 的
  `composition/runtimeDrivers.ts` 同形），模块内代码与用例改取新位置。
- **落 domain 还是 application，按被迁文件的依赖面定，不按 plan 里的名目**（RFC-494 实撞，2026-11-13）：RFC-294 design §3 的矩阵里 domain
  只能取 shared 中性值对象与本模块 domain，**其他模块的任何文件（含 `public/types`）都不行**；development-automation 另有更严的
  `rfc310-architecture-lock`（domain 只许 `zod`、`@/util/hash`、shared 与本模块 domain，且按正则认边，模板字符串里的
  `import … from 'node:fs'` 也算）。总纲 plan 里“合同 schema 与 codec 归 domain”一类的话只是范围指引：内容若按其他模块的合同定型（实现对方的
  codec 接口、登记成对方的 registration 类型），就落 application。写 design 前先列出被迁文件的全部 import，逐条对矩阵与该模块自己的锁。
- **新守卫用例放在 `tests/` 根下时，文件名要带守卫普查认的词**（RFC-494 实撞，2026-11-13）：`tests/architecture/` 以外，
  `architecture/census.ts` 只按 `GUARD_FILE_NAME_PATTERN`（architecture / boundary / ratchet / lock / guard / invariants / preflight / callsite /
  extinction；`block`、`clock`、`deadlock` 里的 lock 不算）认守卫。名字里没有这些词、却在 `guard-manifest.json` 登了，RFC-317 的三本守卫账本（`rfc317-architecture-ledgers`、
  `rfc317-guard-corpus-floor`、`rfc317-guard-negative-fixture`）一起报“账本比磁盘多一条”。RFC 改名时连带改用例文件名最容易丢掉后缀；
  按 RFC-488～493 的写法以 `-boundary.test.ts` 结尾。
- **迁移文件后，清单里的 `路径:起-止` 锚点要按内容逐行重定位，不能只改路径**（RFC-494 实撞，2026-11-13，当时是已退役的
  `commons-debt.json`）：没有用例校验行号与内容，改错、漏改都不会红。迁移时把被迁文件的路径（含 `路径:` 形式）在 `architecture/*.json` 与各 RFC 的清单里全部 grep 出来，用脚本把原文件
  的锚点行段与新文件逐行比对，取逐字对应的新行号——新文件头的 import 块变了、加了 `export` 都会让正文整体平移；同一个文件有几个锚点
  就核几个。
- **给 `services/` 文件挑落点前先量两本账（RFC-456 实撞，2026-11-06）**：`R1`（census `inboundBoundaryEdges`）数的是**一切非模块文件**
  取模块内部的边，`cli/` 也算——`stop` CLI 用的停机控制通道若进 system-operations 的 `infrastructure/`，`R1` 就多一条；装配根取模块的
  composition 只对 `BOOTSTRAP_FILES` 豁免，取 `infrastructure/` 一律记账（装配根至今零条，进程级钩子经模块的 `composition.ts` 给）。
  `R2` 只数 application / domain / engine / public 取 `@/services/` 的边，消费方在 infrastructure / composition 时迁不迁都不变。另一类：
  RFC-345 的 facade 登记表把某些实现文件的消费方记成「兼容债」并写明继任合同（如 `services/agentDeps.ts` → resource-catalog 的
  `AgentDependencyQueries`），把这种文件挪进消费方模块只是把债挪走，不是还掉，登记表的本意要求按继任合同改。动手前 `dump-edges`
  量一遍、`grep` 一遍登记表。同一次还漏跑了下文「移动/重命名源文件后至少扫这三种形态」的第 ② 种（`'services', '<名>'`
  分段拼接）：`clarify-inline-fallback` 一处读旧路径漏网，全量里由 `test-suite-policy` 的「模块作用域读的源码路径都在」兜住。
- **迁移二进制额外入口（Worker）要四处同改（RFC-457，2026-11-06）**：`new Worker(...)` 不被 bundler 追踪，所以 Worker 文件挪位置时
  ① `scripts/build-binary.ts` 的 `WORKER_ENTRIES`、② 起 Worker 处的编译态路径（`$bunfs` 里相对入口共同根 `src/` 的路径，如
  `'./platform/persistence/sqlite/backupVacuumWorker.ts'`）、③ 源码态 `new URL('./x.ts', import.meta.url)`（相对起它的文件）、④ 架构门
  `tests/architecture/rfc294Gates.ts` 的 `BINARY_ENTRIES`（可达性与顶层 await 守卫的根）必须一起改；漏 ① 或 ② 时 tsc 与源码态用例都绿，
  只有发布二进制 ModuleNotFound、备份悄悄退回主线程（RFC-311 实现门 P0-1）。RFC-457 用例把四处锁成同一个存在的文件。另：legacy 文件迁入
  `platform/` 后，`rfc349-provider-cutover` 等只扫业务 / 传输面（模块 application/domain/engine/public 与 `services/` `routes/` 等）的
  exact 债清单会少一条——那是还债，同步删掉条目，别当成守卫坏了。
- **锁「零引用」别用 census `importEdges`（RFC-469 实撞，2026-11-07）**：它按**绑定**逐条出边（每个 named / default / namespace
  绑定一条），`import {} from 'x'` 一条边都没有——生产里正有过这种空导入（`services/task.ts` 对 `services/taskAuthorization` 的那一行），
  是 RFC-469 用例的负对照把它抓出来的。锁「某文件已无人引用」改用 `ts.preProcessFile(text, true, true).importedFiles`：空 `import {}`、
  副作用 import、`export … from`、`import type`、`typeof import()`、嵌套的动态 `import()` 与 `require()` 都在，注释和字符串里的不算。
  反过来，架构报告的可达性认这种空导入：删掉它，只经它可达的 `legacySqliteTaskAuthorization.ts` 就成了不可达生产文件（18 → 19），删前先查
  被导入文件还有没有别的生产入口。同一轮另一处：把一行函数并回唯一调用方后，读调用方源码的 `not.toContain('freezeCallClosure(')` 锁
  （`rfc345-resource-catalog-contracts` T4a）正好撞上被并入的函数体——并入前先搜读调用方源码的否定锁，按原意改成「除那一份函数体外」。
- **带 effect observer 的 act site 别放进 task-execution 的 `application/`（RFC-475，2026-11-09）**：RFC-328 的 task-owned effect 清单
  （`tests/architecture/rfc328TaskExecutionLedger.ts` 的 `buildTaskOwnedEffectEntries`）把 task-execution `application/` 当协调器内部整个跳过
  （只留 `taskAgentRun.ts`），在那里调 `createLocalEffectAttemptObserver` 括住外部副作用的 act site 会**静默掉出** effect 清单——`rfc328`
  只要求条目数 > 8，少一条照样绿。拆 `services/commitPushRunner.ts` 时提交记账半边是 engine 端口 `effects.runCommitPush` 的实现，放
  `infrastructure/`（与 `nodeRollbackPersistence`、`local/agentInvocation` 同层）；挪 act site 前后比对架构报告的 `taskOwnedEffects.entries`
  （应只换路径），并同步 `rfc328-architecture-guards` 的 `TASK_EFFECT_BOUNDARIES`（act 名随之变成新的调用名）。
- **把 legacy 消费方迁进模块后，查一遍它曾经取的那些 public 符号（RFC-476，2026-11-09）**：模块的 `public/` 上常有只为某个 legacy
  文件开的口子（注释里写着「legacy 层不得 import 模块内部，所以从这里出去」）。消费方迁进模块、改取定义处之后，这些符号就成了零消费者的
  public 符号（计数复核的「未被消费的 public 符号」会升），按 RFC-294 design §3.3 当场撤出；被撤符号的返回类型 / 参数类型若只被它们引用，
  一并撤出。撤出后 `rfc294-architecture-preflight` 的 `PUBLIC_SURFACE_DEBT` 是**精确**白名单，原来挂在这些根上的偏差条目会变成 stale、必须
  同一提交删掉（偏差只降）。另：迁进来的文件对本模块自己的符号取定义处，不要绕道自己的 `public/`——`public` 本就 import 内部文件，绕一圈
  容易成值环（`backend-value-scc` 上限 0）。
- **另一个 context 要用一项需要数据库句柄的能力时，不要在 provider 的 `public/` 上导出收 `db` 的工厂（RFC-477，2026-11-09）**：签名里的
  `PersistenceDb` / `PersistenceTx` / `Logger` 都会进 `rfc294-architecture-preflight` 的 public surface 偏差（只降不增）。做法是 consumer 在自己
  的 `application/ports/` 按业务目的声明端口（按需给出作用域对象，句柄与 effect 记账留在 provider），provider 在 `composition.ts` 转出工厂，
  bootstrap 经已有的装配束交进去（collaboration 用的是 `TaskExecutionParticipantBindings`，同束的 `createHumanGateNodeRunMintOperations(db)`
  即先例）；把工厂登记进 `architecture/rfc400-collaboration-task-participants` 的 `OWNER_FACTORIES`，让它同样不能经 public 漏出。日志参数按
  实际用到的方法收窄（`Pick<Logger, 'warn'>`），端口里就能按结构声明、不必取 `Logger`。
- **退役一个被大量源码守卫按路径读的大文件：逐条按判据方向改指，别删断言（RFC-478，2026-11-10）**：`services/task.ts` 退役时有 43 个文件以
  路径读它、63 个 import 它。「不得包含 X」类负向锁改读继任文件的并集（`tests/helpers/taskServiceSuccessors.ts`），判据不变；「X 在场」类正向锁改指
  X 真正落到的那个文件（effect 现场、运行时选项漏斗、闭包冻结各在一处），锚点里带着旧的转出命名空间（`taskDriveComposition.foo(`）的同步改成
  定义处的名字；只把它当 fixture 路径的匹配器自测换成合成路径（`@/services/legacyProbe`），确属读历史语料或匹配器规则本身绑定在旧路径上的，在新
  用例里显式登记豁免。**找读它的用例时别只搜 `services/task.ts` 这个字面量**：九个老守卫按段拼路径
  （`resolve(dir, '..', 'src', 'services', 'task.ts')`），字面量扫描与「零路径字面量」锁都看不见，直到全量里 `ENOENT` 才现形——
  `test-suite-policy` 的「读的源码路径都在」兜不住用例体里经别名读的那些，要靠退役用例自己按「相邻的 `'services', 'task.ts'` 实参」扫。同理，workflow 的路径过滤（`ci-workflow-path-filters`
  与 `test-suite-policy` 会报）、按 import 拼法认机械理由的账本（RFC-359 W5-T19f 的 `sqlite-execution-engine` 认 `from 'services/task'`：失去它
  的用例要么真迁双引擎、要么进 open 名单）、`familyHistory` 站点账本与各用例里拿被撤符号作正对照的断言都要一起改。用 `rfc395SourceFunction` 按
  函数名抽函数体求值的站点测试，拆函数时要跟着拆（分别抽出、在测试里组装），绑定表里的自由标识符同步改名。迁出后模块外零消费的 public 符号
  （含 `public/operations` 的写原子）当场撤出，模块内部的同名取用改指定义处（`tsc` 会逐个报出）。

## 减少了某项计数：`architecture/counts.json` 低于上限只报不红，后继收口时收紧到实测（RFC-484，2026-11-11）

- 减速带（`architecture/counts.json`，由 `rfc376-structural-guards` 的 counts 用例按全仓语料实测）按 RFC-294 design §13.4 执行：实测不高于
  上限即过；低于上限的项在用例日志里打印 `[RFC-376 counts below max] <id>: <实测> < <max> (tighten to max=<实测> …)`，不红。RFC-479
  （2026-11-10）曾把低于上限也判红，与 §13.4 明文冲突——并发会话各自减少同一项会互相打红，普通功能改动也得同改 JSON——RFC-484 撤回。
- 上限 = 实测仍是纪律（RFC-294 C13）：RFC-294 的后继收口时，把所触及计数的 `max` 改成实测，`reason` 里写同一个 `max=N`（判据按
  `\bmax=N` 校验）并写明这次减少的来由；dated review 统一核对余下的余量。普通提交顺手收紧也可以。别为了过门把计数「补回去」；抬高
  `max` 仍须在同一提交里改数并写明原因。
- 会随日常改动变化的几项：`unconsumed-public-symbols-<context>`（RFC-480 起按 context 分项）/ `public-surface-deviations`（撤出或新增 public
  符号、改 public 签名）。新增一个带 `public/` 的模块会报 `missing count`，删掉会报 `unknown count`，都要登记。装配文件里的判断从 RFC-737 起
  不再计数：`rfc515-composition-assembly-only` 要求一处也没有，规则与认不出的写法在 `architecture/assemblyRules.ts` 开头。
- **逐条清单另有一份**：计数背后的条目还逐条登记在 `rfc376-structural-guards.test.ts` 的 `// BEGIN COMMITTED BASELINES` 块（`KNOWN`，
  按 gate id：`cross-context-internal-file-pairs`、`off-dag-offered-file-context-pairs`、`module-layer-violations`、
  `unreachable-production-files` 等 12 项），判据双向（stale 条目也红）。所以减少这些项时，`KNOWN` 里对应的行与专项账本（如越 DAG 边的
  `OFF_DAG_OFFERED_EDGE_DEBT`）必须同改，`counts.json` 按上一条收紧（`BASELINE_SOURCE` 不必动）。RFC-481 实撞：销了 8 条越 DAG 边，只改了
  `counts.json` 与专项账本，`KNOWN` 留下 8 条 stale，全量里那条用例 6 毫秒就红。`cross-context-internal-file-pairs` 另有两份逐条清
  单：`rfc294-architecture-preflight.test.ts` 的 in-file 文件对清单（“cross-context internals match the in-file file-pair allowlist
  exactly”）与 `rfc328-architecture-guards.test.ts` 的 provider 桥清单（`crossContextProviderBridges`，“has no legacy/raw authority
  bypass”），减少这一项时四处同改（RFC-526 实撞：只改了 `counts.json` 与 `KNOWN`，preflight 与 rfc328 两条到集中验证才红）。改前按被销那
  一对的两端路径全仓搜一遍。

## 撤 public 符号：迭代到零、先修判据的盲区，留意豁免入口藏起来的旧债（RFC-480，2026-11-10）

- **带持久化句柄的工厂撤出 public 时，交工厂引用、不交实例**（RFC-482）：`PersistenceTx` 就是 `PersistenceDb`
  （`platform/persistence/querySurface.ts`），收 `db` 的调用点常常拿的是调用方的事务句柄。在装配期用根 db 预先造好查询 / 参与者实例
  交给消费方，会把事务里的读写换到事务外的连接上（PostgreSQL 上读不到本事务未提交的写）。照 RFC-400 的做法：消费方在自己的
  infrastructure 里声明装配输入（工厂引用，可以带句柄），bootstrap 从拥有方的 composition 取工厂交进来，拥有方的 public 只留接口。
  装配点只在根 db 上读写、自己开事务的（例如指令存储的 `set`），才可以在装配期造好实例交入。
  补充（RFC-485）：决定交实例前，逐个核对消费方的调用点——句柄都是装配时的根 db、都不在事务体内（memory 的节点运行与产出读取即如此，
  它们改收装配期建好的只读端口；collaboration 的同一批工厂仍交引用）。还要看拥有方的工厂在构造时有没有急切求值：`createNodeOutputQueries`
  构造时就调 `tablesOf(db)`。原来每次调用时才构造，改成装配期造一次后，用假 db 装配整个模块的用例在装配处就抛错（RFC-485 的 `rfc461`
  实撞），这类用例改交占位读取。另一种做法：只需要工厂里一两个成员的装配点（数字员工只用 node-output 读取、memory 的澄清答案只用 node-run
  与 task-gate 两个），参数收成绑定的 `Pick` 切片，不必为了凑齐整份绑定提前造出它依赖的运行时状态。
- **撤出会连锁**：只被同一 public 文件里另一个导出的签名引用的符号，在那个导出撤掉后变成未消费。按「撤出 → 复采 → 再撤」迭代，直到
  `unconsumed-public-symbols-<context>` 为 0；别凭一次采数的清单一次删完。
- **判据的盲区会让你删掉还在用的类型**：架构报告的类型形状遍历（`architectureReport.ts` 的 `collectTypeShape`）原先不进
  `readonly X[]`、元组与泛型实参（`Omit<X, 'k'>[]`），被这些形式引用的 public 类型被误报为未消费；照单挪走后 `tsc` 报保留下来的 public
  签名里 `Cannot find name`。遇到「报告说未消费、删掉却编译不过」先查判据，修完重采（RFC-480 修正后其他 context 少了一批误报）。
- **豁免入口里的债挪出来才可见**：`publicSurfaceViolations` 按 RFC-344 整体豁免 `public/operations`（操作描述入口）。把一个函数类型
  从那里换到 `public/types`，偏差会多一条——同一合同、旧债可见。登记进 `PUBLIC_SURFACE_DEBT` 并写明出处，不要为了偏差数不涨把它塞回豁免
  入口。
- **`tsc` 只看 import，断言源码文本的用例要跑到才红**：别的 RFC 用例里对 public 文件的文本断言（`toContain('export interface X')`、拿某个
  转出当正对照）、孪生体的消费方白名单、provider 债清单、开放 Record 账本、按文件记的依赖清单（RFC-310 的 `os-architecture-manifest.json`
  在 `design/` 下）这类精确账本，撤出或挪声明后都会失效，`tsc` 与 eslint 都看不出来。RFC-480 的全量里这样红了 7 条，都在 1 秒内失败、与
  负载无关；按撤出名单在 `tests/` 的字符串里粗搜，命中的多是用例标题与注释，筛不出来。集中验证时先挑出读源码文本的用例
  （`tests/architecture/` 全部，加上 `tests/` 里读 `src/` 文件的用例）跑一遍，它们快、不怕负载，再上全量。按路径或栈帧断言源码的门不止在
  `tests/`：`scripts/rfc359-p0-mutations.ts` 的 p0-8 证据要求栈帧落在命令入口所在的文件，只在 real-PostgreSQL 那个 job 里跑，挪文件时把
  `scripts/` 一起搜。
  补充（RFC-482）：改调用形状（加参数、改走绑定、换读取入口）时同样如此——全量里 9 个文件红在旧调用文本上（`setNodeClarifyDirectiveTx(`、
  `createReviewRepairParticipant(db)` 之类）；还有一种 `tsc` 看不到的：`tests/helpers/rfc395SourceFunction.ts` 从生产源码抠出函数体、给自由
  变量绑值后执行，函数体改成经 `args.taskExecutionParticipants` 取工厂后多出自由变量 `args`，运行时 `ReferenceError`。一次找全的做法：用语法树
  取出 `tests/`、`scripts/` 与账本 JSON 里的字符串、模板片段和正则字面量，对每个改动的生产文件比 HEAD 与候选，HEAD 命中、候选不命中的就是要改
  的断言（反向的看是不是 `not.toContain`）；只比该用例实际读的文件（路径或 basename 出现在用例或它 import 的 helper 里），命中从上万条降到
  几十条。
  补充（RFC-550）：这次仍漏了 4 条（OS 架构清单的 public 文件清单与外部边、两条读被挪声明原位置的文本断言、一条“至少两个 import
  目标”的下限），都在首轮集中验证里 1 秒内红出。撤空整个 public 文件时还有两类按文件记的清单：`architecture/commons-manifest.json`
  的内核 `files`（`rfc317-architecture-ledgers` 要求文件存在；沿用 RFC-375 / RFC-468 改指新位置、id 不变）与 OS 架构清单的
  `publicEntries`。某个开放类型如果只经被撤的转出才算 public 可达，`public-surface-deviations` 会降一条，`PUBLIC_SURFACE_DEBT` 随之多出
  一条陈旧项。按语法树删掉整条 import 声明时，把它替换成空串会在 import 块里留下空行，prettier 不会合并；删完按 diff 里新增的空行清一遍。
- **按整行文本批量改 import，会把用例里作负对照的同一行字符串一起改掉**（RFC-481 实撞）：`rfc476` 的负对照把一行
  `import { … } from '@/modules/collaboration/public/participants'` 当输入、期望判据报出这个来源；改指脚本把这行字符串也换成了新路径，期望
  值没变，用例转红。改 import 时按语法树只动 import 声明，或者替换后逐处核对 diff，确认每一处都是真的 import。
- **语法树 codemod 在某个实参前插参数，会把它头上的指令注释让给新参数**（RFC-485 实撞）：插入点取 `args[i].getStart()`，落在该实参的前导
  注释之后，于是 `// @ts-expect-error`（以及 `@ts-ignore`、`eslint-disable-next-line`）管到了新插的那一行。`rfc395-gate-open-v2` 的负对照
  故意传可能为 `undefined` 的 `historyRestrictions`，期望它那一行类型不符；插入 `createNodeRunQueries(tx)` 后注释跑到新参数头上，`tsc` 报
  这条指令未被使用（TS2578），原来被期望的类型错误也漏了出来。插完逐处看前导注释里有没有这类指令，把它们留在原目标行之上（或者插在
  `getFullStart()`，让新参数排在注释前面）。
- **按“行首是 `import `”找新 import 的插入点，会插进模板字面量里生成的脚本**（RFC-526 实撞）：`rfc310` 的 e2e 用例在模板字面量里拼一段
  子进程脚本，脚本里有行首 `import` 的行，按文本找“最后一行 import”把新 import 插进了那段脚本。插入点取语法树里最后一个
  `ImportDeclaration` 的末尾；改完再按语法树逐文件核对 import 声明（同名重复、落在模板里的都报出来）。
- **codemod 的规则表按被调用名查时只认自有键**（RFC-527 实撞）：规则写成普通对象 `RULES[name]`，`x.toString()` 一类调用的名字命中
  `Object.prototype` 上的同名成员，取到的“规则”是函数，于是往 21 个用例的 `toString()` 里插了 `undefined()`、往 import 里加了空名。规则表用
  `Map` 或 `Object.hasOwn(RULES, name)`；跑完按插入的文本（`undefined()`、`, ,`）全目录扫一遍再格式化。
- **给每个调用补上新必填成员的 codemod，会撞上“二选一、都给就拒”的输入**（RFC-527 实撞）：工作区上传的内容工厂改为必填后，脚本给
  整体写入替身的两处调用（用例与 RFC-363 的进程中断预言）也补上了工厂，而这两项自 RFC-370 起同时给就抛错——替身从此无从使用，`tsc` 0 错。
  补成员前先查目标函数里有没有与它互斥的选项；有就把输入改成联合类型（每支各自必填），用 `@ts-expect-error` 钉住类型拒绝两者。
- **按 import 选受影响用例会漏掉子进程夹具与两跳的测试助手**（RFC-527 实撞）：首批按“直接 import 被改模块或被改测试助手”选了 475 个
  文件，没选到 spawn 被改夹具的 `rfc363-task-workspace-process-recovery`（夹具按文件路径传给 `Bun.spawn`），也没选到经未改的助手
  （`providerHttpApplicationScope.ts` → `providerHttpApplication.ts` → `bootstrap/standalone.ts`）到达被改文件的 231 个用例。选用例时在
  `tests/` 里按 import 求传递闭包（不穿过 `src/`），并把用例里以字符串引用的 `.ts` 文件当作依赖。
- **只按 `tests/` 侧闭包选用例，还会漏掉经未改的生产模块调到契约收紧的函数、输入是伪造的用例**（RFC-527 实撞）：
  `rfc412-port-bindings` 经没改的 `commitPushBinding.ts` 调到改为必填的 `selectRepositoryGitWorkspaceFactory`，状态用
  `raw as unknown as TaskMechanicsState` 伪造、没给仓库 git 工作区，`tsc` 0 错，推送后 Windows 平台与后端分片 41 各红 2 条。把可选改为必填
  或删去缺省时，再按被改函数在 `src/` 里的调用方选一遍直接导入这些调用方的用例，并全仓搜对被改类型的 `as unknown as` 伪造。
- **按正则给几十个用例补 import，会插进模板字符串里**（RFC-530 实撞）：脚本按“最后一行 `^import …`”定位插入点，`rfc310-digital-employee-human-
review-system-mock-e2e` 里有一段写进磁盘的 mock 脚本源码（模板字符串，里面也有 `import` 行），新 import 插进了模板、顶层反而缺，`tsc` 报找不到
  名字，若名字碰巧已在作用域里还会静默改坏生成的脚本。插入点按 TypeScript 语法树取最后一个顶层 `ImportDeclaration`；批量改完再扫一遍模板字面量
  里有没有新插的 import。
- **按被改文件的路径找“读其源码的用例”，要按去掉扩展名的路径与被删调用点的函数名都搜一遍**（RFC-530 实撞，补正提交修）：集中验证按
  `composition/digitalEmployeeExecution\.ts` 这样带扩展名的路径筛读源码的用例，漏掉了把文件写成 `modules/…/digitalEmployeeExecution`（不带 `.ts`）
  的 `rfc514`；它按名字钉 `cancelAndReadTask` 在生产里只被那个文件调用一次，删去那处调用后 CI 红。筛读源码的用例时按文件的路径主干（不带
  扩展名）匹配；删去或挪走一处生产调用时，再全仓搜被调函数的名字，找“钉生产调用方”的锁。路径还常被拆成几段拼出
  （`at('bootstrap', 'daemonSession.ts')`）或写成模块内的相对路径（`'composition/childCallNodeExecution.ts'`），按带目录的主干也筛不到，再按
  不带目录的文件名搜一遍（RFC-533 实撞：`rfc524`、`rfc527`、`scheduler-wrapper-fanout-routing` 与 `rfc473` 因此没被选中，靠事后补搜才跑到）。
- **改了用例文件，也要跑扫用例语料的守卫**（RFC-533 实撞，补正提交修）：集中验证按被改的生产文件、读其源码的用例与 import 闭包选用例，选不到
  逐个扫 `tests/` 的守卫——`test-suite-policy`（共用 HTTP 作用域的用例里不许直线式睡眠、skip 要登记、读的源码路径都在）就是这样漏的：`rfc266`
  新加的回归用例用 `setTimeout` 睡 30ms 证明“第三个请求还在排队”，推送后 CI 的后端分片 44 红。负向断言照本文件“固定 `setTimeout`”那条改用因果
  屏障（预算的 `acquire` 同步判定，一次微任务即可），并做变异验证（忽略保存的上限时该用例转红）。改动含用例文件时，把 `test-suite-policy` 与其余
  遍历 `listTestFiles()` 的守卫加进复跑范围。
- **给装配调用加实参或字段，要全仓搜按源码文本钉实参清单与字段顺序的用例**（RFC-534 实撞）：`composeCrossContextClosure` 与
  `composeTaskExecutionParticipantBindings` 多收一份会话的回收策略、`composeDaemonTaskExecutionModules({ … })` 在 `db` 之后插了一个字段，`tsc`
  0 错，集中验证里两处红：`rfc526` 按语法树取 `callArguments(…, 'composeCrossContextClosure')` 并对整份实参清单 `toEqual`，`rfc395-w0` 以正则
  `db: input\.db,\s*content,\s*historyRestrictions…` 钉字段相邻。改调用形状前全仓搜被改函数名的字符串形态（`'name'` 与 `name\(`），逐处
  读以源码文本钉实参或字段的断言：实参清单随改；新字段放在被钉的那一段之后，不打乱既有的相邻顺序。
- **新用例文件不要直接建 SQLite 库**（RFC-534 实撞）：`rfc359-w5-t19f` 按文件记 `createInMemoryDb(` 与 `new Database(` 的调用点数（高水位，
  只降不升），账本里没有的新文件一出现即红。需要库的断言放进 `describeEachProvider`，取 `harness.db`，两个 provider 各跑一遍。
- **两边都撞时限的长扫描用例，要跑到底再归因**（RFC-535 实撞，补正提交修）：`rfc294-architecture-preflight` 的能力伪造门在本机高负载下
  候选与对照都撞 180 秒时限，A/B 记成环境性；推送后 CI 的后端分片 15 红在这条用例上——候选独有的一条违例（`workspaceRead.ts` 删去能力的
  模块级 WeakSet 后，`createWorkspaceReadCapability: no private runtime registry`）被时限盖住了。被改文件落在其扫描范围里的长扫描用例
  （`rfc294-architecture-preflight`、`rfc376-report` 一类）两边都超时时，在导出仓库里临时放大它自己写死的时限、跑到底再比，不能凭两边同名
  超时就归为环境性。
- **能力的工厂要有私有的运行期登记表**（RFC-294 能力伪造门，RFC-535 实撞）：返回敏感能力类型（`WorkspaceReadCapability`、`OwnedTaskTx`
  一类）的 `create*` / `mint*` 工厂所在文件必须有 `new WeakMap` / `new WeakSet`（门按文本判）。拆模块级登记表时把它挪进实例（每个作用域
  一张），不要当成多余删掉。
- **往测试助手的分组清单里加成员，要逐个读遍历这份清单的用例循环，不能只改计数**（RFC-531 实撞）：给 `deploymentSelectionPartition.ts` 的
  `SESSION_FACTORY_SELECTIONS` 加了镜像与镜像刷新两个键，改了 `rfc394` / `rfc431` 的键数，却没读 `rfc394` 里遍历这份清单的循环——它按 RFC-432
  要求托管的会话工厂每次交出同一个对象（`factory(undefined)` 两次相同），而托管的镜像要按调用它的会话的仓库存储构造、刷新闭包每次新建
  Promise，两条都不满足。首批里这个用例先红在前面的键数断言上，同一个 test 后面的这条从没执行过（bun 的 `expect` 首个失败即中止该 test，与
  截图断言的短路同理）；修了键数复跑才露出来。加成员前全仓搜清单的常量名，读每个 `for (const key of …)` 断言的是什么；修了先红的断言，该
  用例必须复跑。
- **把 bootstrap 里的判断搬进模块时，判断进 application、effect 交入，组合层只装配**（RFC-532 实撞）：把 daemon 启动程序里的本机 epoch
  路径原样搬进 system-operations 的 `composition/` 文件，`tsc` / eslint 全过，集中验证里 `composition-control-flow-system-operations` 2 → 11、
  `rfc515-composition-assembly-only`（组合层不许 `throw`）与 `rfc521`（组合层回落位置的 `??`）三处一起红。改成 application 的用例
  （读事实、子进程、重读配置等都作 effect 交入），组合文件只建闭包。另一个坑：daemon 够得到的代码不能放进 `application/epochSwitch/`——
  那是只给 CLI 的 V3 迁移面，`rfc395-v3-dormancy` 按路径判，放进去即红；同名的启动期判定放在 `application/epochBootAdmission.ts`。
- **把容忍缺省的 `select*(x?)` 换成会抛错的 `require*(x)` 时，入参类型要同步改成必填**（RFC-526 实撞）：`taskNodeRunsProjection` 的回落
  删了、改调 `requireNodeRunPromptOperations`，入参里的 `nodeRunPrompts?` 却还是可选，`tsc` 0 错；9 个用例文件里 19 处调用
  没给它（17 处是 `taskNodeRunsProjection(withO2Closure({ db }), id)`），运行时才抛 `Node-run prompts require complete operations`。这些用例只是 import
  被改的模块，按名字、回落原文与“读源码的路径”三种筛法都筛不到，首批也没跑到，第二批里碰巧跑了两个才红。删回落后逐处核对 `require*` 的实参
  在类型上是否必填；受影响用例再按“直接 import 被改模块”补筛一轮。
- **依赖接口新增必填成员时，`tsc` 看不到被 `as never` / `as unknown as` 断言过的装配点**（RFC-486 实撞）：启动依赖改收端口后 `tsc` 0 错，
  但 `rfc359-w7-task-route-conformance` 用 `{ db, configPath } as never` 造路由启动操作，运行时才在 `dependencies.fileUploadLimits()` 上抛
  `TypeError`；`eachProviderTaskExecution` 的 `launchViaKernel` 也是 `{ db, … } as unknown as Parameters<…>[0]`，跑到就会同样炸。改依赖形状后
  按语法树扫一遍工厂调用点（实参里带 `as never`、`as unknown as`、`as any` 的）与 `as <依赖类型>` 的变量，逐处补上新成员。同一轮另一个漏网：
  按「点名旧路径的文本断言」清单改用例时排除了 import 该模块的文件，而 `rfc243-executor-facade` 恰好既 import 它、又按路径读它的源码——
  清单要按「出现旧路径字面量」取，不按「是否 import」分。**而且要扫全仓，不只 backend 的 `src/` 与 `tests/`**：删掉或搬走源码文件后，
  RFC-486 的实现提交在 CI 上红了两格——前端用例按相对路径读后端源码（`packages/frontend/tests/task-wizard-builders.test.ts` 读启动文件
  锁 errorSummary 前缀，两个 OS 的 frontend shard 2/3 都 ENOENT），`design/**` 里一条 Markdown 链接指向被删的文件（Markdown link check
  逐条校验相对路径）。本地的全量 backend 跑不到这两类。按 `git ls-files` 扫全部跟踪文件里的旧路径：代码里的按路径读取改指新文件，
  文档里的 Markdown 链接改指新位置；反引号里的纯文本与钉了 `sourceSha` 的历史基线 JSON 是当时的事实，不改。
- **成对复跑里两边都超时，等于这条用例没跑**：「候选与对照失败形态相同」只说明两边负载相同，不说明候选在这条用例上是绿的。RFC-480 的
  preflight capability 账本（预算 180 秒）在本地全量与成对复跑里两边都超时，被归给负载；CI 上它 96 秒跑完，候选真红（账本多 4 条）。两边都
  超时的用例要换能跑完的条件拿到候选的真结果：单独跑并给够时间，或者在同一份语料上直接调同一个判据函数（本例几十秒）。
- **「给够时间」不能只靠 `bun test --timeout`**：它只改默认值；用例的第三个参数、文件里的 `setDefaultTimeout` 和用例内部的等待（检查点、
  收敛轮询、流程时限、子进程的 SIGKILL 定时器）都不受它影响。负载下要拿真结果，就在导出仓库另存一份只放宽这些常量的副本跑完，跑完删掉。
  要把同一条路径上的定时器一起放宽：RFC-481 只放宽了 30 秒的检查点等待，worker 仍在 45 秒被 `launch` 里的 SIGKILL 定时器杀掉（退出码 137）。
- **只靠 `fs.watch` 等检查点的用例，放宽时限也拿不到真结果**（RFC-482 实撞）：两个 `rfc363-*-process-recovery` 用例的父进程只凭目录事件
  发现 worker 写下的 `ready.json`，没有轮询兜底。本机 fseventsd 忙时事件丢失或晚到，worker 早已到点阻塞，父进程却等到时限——检查点等待
  放宽到 300 秒仍有两条撞线，每轮撞线的条目都不同。副本里给等待加一个 250 毫秒的 `existsSync` 轮询后 8 / 8 通过、每条 4～10 秒。拿这类
  用例的真结果时，加轮询兜底比继续放宽时限有效。RFC-483 又撞到同形的一处：`rfc370-execution-effect` 的 `waitForFile` 也只在目录事件里读
  标记文件（子进程用 `Bun.write` 写，回调可能先读到还没写完的文件），后面的事件丢了就不会再读，放宽到 120 秒仍撞线；加同样的轮询后在并发
  负载下连跑 3 轮都是 13 / 13，那一条 0.3 秒。2026-11-16 起这三处的用例本身都带 200 毫秒轮询兜底（RFC-499 之后的用例修正），放宽副本不必再
  另加。修正前 RFC-499 的插桩副本在 A/B 两边实测：目录事件比 100 毫秒的轮询晚 0.2～9.7 秒；只放宽时限的副本里有一例等了 445 秒才等到事件。

## 主 CI 的墙钟受**并发配额**约束，不受单个 job 时长约束：加分片可能让它更慢（2026-10-14 实测）

本仓是公开仓 + 个人免费账号：整个账号**同时最多 20 个 job，其中 macOS 最多 5 个**；同时触发的 nightly 也占这 20 个槽。2026-10-14 的主 CI 有 72 个 job、合计约 383 runner-分钟，单 job 只有 5–10 分钟，整次 run 却要 28–48 分钟，因为大部分时间在**排队**：19 个 macOS job 挤 5 个槽，macOS e2e 排了 22–38 分钟才开始。

- 判断要不要加分片前，先按 run 拉 `startedAt - run.createdAt` 看排队时间。如果排队时间远大于 job 自身时长，加分片只会多付每片约 1.5 分钟的固定开销（checkout、装依赖、起 PG），墙钟反而更长。分片只用来让单片留在 15 分钟预算内，目标是预算的约 67%。
- 固定开销要按 job 数乘起来算：后端 checkout 用 `fetch-depth: 0` 时每片要约 60 秒，现在加了 `filter: blob:none`（历史提交与树照常全量拉取，blob 按需取，provenance 守卫的 `git show <sha>:<path>` 不受影响）。Windows 恢复 bun cache 要 78–90 秒，所以 Windows 腿一律跳过这个 cache。
- 处置（2026-10-14 用户裁决）：Ubuntu 后端分片 32→24；macOS 后端 12 片移到 `backend-macos-nightly.yml`（命令、片数、预算都不变）；去掉 macOS 前端 vitest。拓扑由 `root-test-entrypoint` / `rfc349-postgresql-hosted-evidence` / `rfc359-w8-ci-dual-engine-wiring` 三个测试钉住。
- 手动触发多条 nightly 时，**不要和推 main 撞在同一时间**，它们会和主 CI 抢同一组 20 个槽。
- **2026-10-26 补充**：RFC-395 激活让后端测试量约翻倍（重型用例提速、拆文件之后全套仍约 243 runner-分钟），24 片的最长片估计
  14.6~17.2 分钟，超过预算。用户裁决 Ubuntu 后端 24 → 36 片（最长片约 10 分钟，预算的 ~68%），job 预算与单条用例超时不变；
  上面三个拓扑测试同步改为 36。

## 单引擎测试迁双引擎：先搜 `.run()`，它是唯一编译器帮不上忙的那一种（2026-09-14 连撞三批）

把一份钉死在 bun:sqlite 上的测试改成 `describeEachProvider` 时，真正的工作量不是换 harness，
是把 bun:sqlite 的**同步执行面**全部换成 `await`。三个 API 的危险程度差得很远：

| API      | 中立客户端上的行为            | `tsc` 拦得住吗                                    |
| -------- | ----------------------------- | ------------------------------------------------- |
| `.all()` | 返回 `Result<…>` 而不是数组   | **拦得住**，`.length` 一取就编译错                |
| `.get()` | 返回 `Promise`                | **多半拦得住**，下游取字段会报 possibly undefined |
| `.run()` | 返回**没人 await 的 Promise** | **完全拦不住**                                    |

`.run()` 是唯一一种「类型完全合法、`tsc` 一声不吭、运行时那句写根本没发生」的写法。
它在 SQLite 上是同步执行所以一切正常，换到 PostgreSQL 上立刻变成「写了个寂寞」——
症状通常离现场很远（本仓实例：草稿行没落库，apply 读到的是上一版，整批用例报
`intent-draft-superseded`）。

**定式**：迁移第一步是 `grep -n '\.run()' <file>` 并把它们逐个改成 `await`；改完再让 `tsc`
去扫 `.all()` / `.get()`。反过来做的话，`tsc` 绿了你会以为迁完了。

同一条也适用于**生产代码**：drizzle 的查询构建器是惰性 `QueryPromise`，两个引擎上都只有
`.run()` 或 `await` 才真的执行；**既不 `.run()` 也不 `await`** 的写在两个引擎上都不会发生。

### 还有第三种假绿：套在 `db` 上的故障注入 `Proxy`，在 PG 上进不了事务（2026-09-14 实撞）

比 `.run()` 更阴的一种。测试为了"在导出中途插一笔写"这类判据，会用 `Proxy` 包 `db` 并拦
`select` / `from`。**在 SQLite 上它白拿了一份便宜**：`createSqliteDatabaseSession` 的事务实现是
`const tx = db`，句柄就是原对象，Proxy 顺理成章地跟进了事务。PostgreSQL 侧
`db.transaction(async (tx) => …)` 交回的是**另一个对象**，钩子被整个绕开——

而生产读写口几乎都跑在 `databaseSessionFor(db).serializable(...)` 里面，**于是钩子一次都不触发**。

后果不是报错，是**静静变绿**：那些"注入一笔冲突写、断言操作仍应成功"的用例，在 PG 上因为
根本没注入而必然成功。`rfc271-export-closure-authz` 的六处注入就是这样，四条"必须成功"
的判据在 PG 上零预言力（同文件头注释记着它此前已经以别的形态发生过一次）。

**定式两条**：

1. 包 `db` 的 Proxy **必须同时拦 `transaction`** 并把交回的 tx 句柄重新包一层。
2. 更重要的是给 seam 加一个 `fired()` 计数器，**在每条用它的用例里断言它真的触发过**。
   没有这个计数器，"seam 坏了"和"功能正常"在绿色里长得一模一样——而 seam 坏掉的方向
   恰好是让判据变绿的方向。

顺带：注入写要发在**被拦那次读所在的句柄**上，不然 PG 上两条连接互相看不见（还会撞
SERIALIZABLE 冲突）。

### 第四种（与引擎无关，但同一次排查里捞出来的）：`expect(promise).rejects` 忘了 `await`

```ts
expect(createRuntime(persistence, { configDirName: '../evil' })).rejects.toThrow()  // 永不执行
await expect(...).rejects.toThrow()                                                // 正确
```

不 `await` 的 `.rejects` / `.resolves` 返回一个没人等的 promise，**断言根本不会跑**，
`bun test` 连 `expect()` 计数都不会加一。症状是：用例名字写着「拒绝非法值」，实际一个字都没验。
`rfc154-runtime-config-dir` 的 `create/update reject invalid values` 三条全是这样——
补上 `await` 之后三条都过，说明生产行为一直是对的，**只是从来没被测到**。

机械查法（跨多行的写法用逐行 grep 抓不到，要回溯到语句头）：

```
python3 - <<'EOF'
import os, re
for root,_,files in os.walk('tests'):
    for fn in (f for f in files if f.endswith('.ts')):
        p=os.path.join(root,fn); lines=open(p).read().split('\n')
        for i,l in enumerate(lines):
            if '.rejects' not in l and '.resolves' not in l: continue
            j=i
            while j>=0 and i-j<=12:
                if re.match(r'^\s*(await\s+)?expect\(', lines[j]): break
                j-=1
            if j>=0 and lines[j].strip().startswith('expect('):
                print(f'{p}:{j+1}')
EOF
```

回溯是必须的：真正的写法常常是 `expect(` 单独一行、`).rejects.toThrow()` 在好几行之后，
两者不在同一行上，单行 grep 一条都抓不到。

### 变异验证要挑**读点**，别挑写点（2026-09-14 实测，否则会得到假阴性）

修完上面任何一种假绿，标准做法是**变异验证**：把修的那一处改回错的写法，确认判据真的变红。
但**变异点选写入侧会得到假阴性**——

去掉某个 `INSERT` 的 `await`，PG 道**照样绿**：那个没人等的 promise 在后续若干个
`await` 掉的 git / 文件系统操作期间自己 settle 完了，等读到它时数据已经在库里。
这不代表「不 await 也没事」——换一段没有中间 await 的代码路径它就会漏，
只是这一条判据碰巧遮不住它。

**挑读点**：把断言前那次读的 `await` 去掉，PG 道立刻拿 `Promise {}` 去比而失败，
SQLite 道不受影响。这才是「PG 道确实在执行判据」的可靠探针。

### 负对照也可能靠运气成立：放行点要取“被保护的那一步已经做完”，并断言它真的走到了（2026-12-22 实撞）

`rfc712-real-provider-switch` 的负对照要证明“没有准入时，在途工具会写坏冻结的源”。它在看到源冻结时就放行工具，而切换是在冻结**之后**才取源快照：
机器忙时写赶在快照之前落库、照常被复制，切换成功，对照什么也没证明（本机 9 次里 4 次）。只改放行点还不够：4 次里有 3 次，工具还没放行切换就已失败——写坏源的是同时到来的 webhook，不是要证明的工具。

**做法**：放行条件取操作自己的进度（这里是阶段已经越过取快照的那一步），不取一个相近的信号；让被测的那一个写者成为唯一的写者；再断言它的写确实发生在窗口里（这里录下冻结之后的语句，要求看到那条 `insert`）。
同样的道理适用于按时间窗口录语句的“什么也没写”：同一个库上别的工作也在写时，要按发起者归属（`tests/helpers/ownStatements.ts`），既不能把别人的写算进来，也不能为了过关把整类表排除在外。

## PG 道特有：fire-and-forget 的后台活会在连接池关掉后回来，报 `Connection closed`（RFC-359 §5gj 实测，2026-09-16）

把一份 HTTP 面测试迁到双引擎后，PG 那遍冒出 SQLite 那遍**零次**的告警：

```
WARN [development-missions] mission drive after route mutation failed
err="Failed query: select … from "agent_workflow"."development_feedback_ledger" where …"
```

**别按表名去查 schema**：这个告警**每次跑报的表还不一样**（这次 feedback_ledger、
下次 development_effects）——一看就该想到是生命周期竞态，不是哪张表的定义问题。
真因要沿 `error.cause` 链才看得见（drizzle 把它包成 `Failed query: …`）：
**`PostgresError: Connection closed`**。

成因是一个**两个引擎都有、但只有 PG 会显形**的形状：路由里 fire-and-forget 地起后台活
（`void doSomething().then().catch()`，路由不 await 它）。
bun:sqlite 是**同步**驱动，这条链不让出事件循环就跑完了；
PG 要真走 I/O，于是可能在应用关闭、连接池随之关掉之后才回来。

两条用得上的结论：

1. **这类告警本身多半是测试噪声**，不是产品缺陷——生产里连接池不会在路由刚返回就关。
   先确认它落在 `catch` 里、用例全绿，再判。
2. **但不要在 PG 道写依赖「后台活已经跑完」的断言**。SQLite 道因为驱动同步会**稳定通过**，
   PG 道则取决于连接池什么时候关。这是「同一份判据、两个引擎结论不同」的隐蔽来源，
   而且它的失败长得像 flaky，很容易被「重跑就过了」糊过去（那是被明令禁止的通过依据）。

## 用例装置开的应用，关掉时会中止并等完它的任务：用例不要留着任务在跑就结束（2026-12-29，起因是夜跑 52192403478）

- **症状**：用例的断言都过了，却红在收尾。`Test ended while work it started still runs: drive of task <任务号>.`（也可能是 `1 intent-turn`、`1 mission-drive` 之类）：这条用例发起了任务或后台工作，结束时还在跑，多半是应用没有关掉。
  `task work did not end within 10000 ms of the disposal: …`：关应用时，点名的那件工作停不下来。
- **为什么要管**：发起任务的请求先返回，任务在后台接着跑。共享的 PostgreSQL 单元里，下一个文件接手同一个库和同一个带录制的连接池，没跑完的任务就把语句录进它的核对里，红的是别人。
- **默认就会等**：`packages/backend/tests/helpers/providerHttpApplication.ts` 开的应用，关掉时先中止并等完自己的任务与后台工作；`packages/backend/tests/setup.ts` 每条用例之后再查一次。用例不用写什么，只要把应用关掉（`describeEachProviderHttpApplication` 的 `scope.open()` 会替你关）。
- **确实要让它在用例之后接着跑**：开应用时写 `taskWorkGoesOnBecause: '<理由>'`，并在库交给下一个文件之前自己等完：任务停下之后还有一段工作区收尾，要再等 `applicationWork.drain(…)` 说做完了。写了理由的应用既不等也不查；空的理由会被拒。
- **管不到的，要用例自己停、自己等**：
  - 用例自己另装的任务运行时（例如直接调 `composeDaemonTaskExecutionModules`，或用例共用的 `testTaskExecutionModule`）。用它的运行登记表的 `requestStop` 与 `awaitStopped`；`awaitReleasedSettled` 在任务还在跑时当场返回，等不到东西。例子：`rfc165-scheduled-kinds.test.ts`。
  - 用例自己开的工作登记（`openApplicationWork()`、`createApplicationWork()`），以及 `createProviderHttpCompositionFixture().compose()` 另建的那张图。留住它的控制端，每条用例之后 `close('daemon-shutdown')`，再 `drain(…)`。例子：`rfc310-pr3-journey.test.ts`。
- **单独跑一份文件时带上 `--timeout=15000`**（CI 多进程跑时就是这个数）：Bun 缺省只给收尾 5 秒，短于装置的 10 秒，停不下来时先报收尾超时，点名的那一句落到下一条用例上。

## 先发出、后 await 的落败断言：`expect(p).rejects.…` 会把主线程空转掉（Bun 1.3.13 实撞，2026-09-18）

并发用例里常见的形状是「先把两件事都发出去，再逐个收」：

```ts
const cancel = cancelTask(db, taskId)
const repair = engine.applyRepairOption({ … })   // 预期它落败
releaseHolder()
await holder
await cancel
await expect(repair).rejects.toMatchObject({ code: 'repair-preflight-stale' })  // ← 太晚
```

**两个坑叠在一起，而且它们的症状互相掩盖**：

1. **落败 handler 挂晚了**：`repair` 会在 `await cancel` 还没返回时就 reject。此刻它身上还
   没有任何 handler，于是被记成 **unhandled rejection**，Bun 把它算在当前 cell 头上并直接判红——
   红的堆栈就是那条**预期之内**的错误，看起来像「断言没写对」，其实是「断言写晚了」。
   更隐蔽的是 cell 的 body 会被就地放弃，于是**它后面那些 await 一次都没跑过**。
2. **提前到前面写 `expect(...).rejects.…`、把 `await` 留到后面，会当场空转**：实测主线程
   99% CPU、连 `--timeout` 都进不来（它靠事件循环，而事件循环已经饿死），表现为整个文件挂住、
   一行结果都不打印（Bun 的结果行是**按文件收尾才 flush** 的，所以「零输出」不等于「卡在第一个用例」）。

两条都避开的写法是**纯 promise 收错误、最后再对值断言**：

```ts
const repairOutcome = repair.then(
  () => null,
  (error: unknown) => error,
)
releaseHolder()
await holder
await cancel
expect(await repairOutcome).toMatchObject({ code: 'repair-preflight-stale' })
```

判据一字不差，且 handler 在 promise 创建的下一行就挂上了。

**排查姿势**：怀疑挂死时先看 `ps -o %cpu` ——99% 是同步空转（`--timeout` 不会救你），
~0% 才是真的在等 I/O。要定位空转点，先把「本次改动」二分掉：`git checkout HEAD -- <那几个文件>`
跑一遍、再 `cp` 回来，比盯着堆栈猜快得多。

## 每次 daemon 启动都回放 PostgreSQL 迁移历史：新增 PG 迁移会抬高启动 CPU（2026-10-14 实测）

即使跑的是 SQLite，启动在「extracted embedded migrations」与「config loaded」两行日志之间也会
`loadPostgresqlMigrationHistory()`：读入全部 upgrade 步骤、逐版本重算合同 / plan 摘要并与日志里记录的
摘要对账。成本随 PG 迁移条数增长（RFC-371 v1/v2、RFC-372 等陆续追加后本机约 1.9 秒）；托管 macOS
e2e 分片 4 个 worker 各起 daemon 又各开浏览器，3 核机器严重超订，同一步被拉长到 **22.75 秒**，
于是一批与改动无关的用例以 `timed out after 30s waiting for daemon ready line` 或恢复类用例的等待超时
翻红（`6c576f8c8` macOS e2e 分片 2）。同一回放在迁移割接时还会再跑，曾把 postgresql-evidence 的事件循环
停顿推到 2.2 秒。

- 现状：运行时历史按进程缓存一次、回放在版本间让出事件循环，回放内按「对象 + 缩进」复用规范化片段
  （本机首调约 1 秒）；`rfc349-postgresql-migration-history-load` 与 `rfc349-canonical-fragment-cache` 锁定。
- 判据：看到 e2e「daemon ready」超时，先看日志里「extracted embedded migrations」到「config loaded」
  的间隔，而不是先怀疑自己的用例；本机用 `bun --cpu-prof --cpu-prof-md` 跑一次
  `loadPostgresqlMigrationHistory()` 即可看到热点。
- 处置（2026-10-20）：`e2e/harness.ts` 的 daemon 就绪预算在 macOS 上改为 90 秒（同 Windows，Linux
  维持 30 秒）。此前 2026-10-19～20 主干 macOS 分片多次红在这里；`45aa84adf` 的主 CI `39507770918`
  三个 macOS 分片 0 次就绪超时、0 flaky。治本是让启动只在需要时（代际指针停在旧 schema、迁移操作
  中断）才校验这份历史，这会改变启动发现历史漂移的时机，属于产品改动，需另立 RFC。
- 改规范化 JSON（`canonicalSchemaJson`）的任何实现都必须与原路径**逐字节**一致——摘要已写进迁移日志与
  清单。两处容易漏：JS 对象总是先按数值升序枚举数组下标形式的键（`"2"`、`"10"`），排序后的键数组不等于
  `Object.fromEntries` 重建对象后的枚举序；用 `keys.join(分隔符)` 当键集签名会让「单个空串键」与「空对象」
  撞在一起。真实历史 + 随机数据比对是唯一靠得住的验证。

## `toMatchObject` 里嵌套 `expect.objectContaining` 会**清空**被比对的子对象（Bun 1.3.13 实撞，2026-10-14）

`expect(value).toMatchObject({ usage: expect.objectContaining({ calls: 2 }) })` 断言能过，但执行完以后
`value.usage` 变成了 `{}`——Bun 把匹配过的子对象就地改掉了（最小复现：比对前后各 `JSON.stringify` 一次）。
后续再读同一个对象的断言就会拿到 `undefined`，看起来像实现丢了字段（RFC-371 v2 的 Agent 排序用例因此误报）。

- 需要比对嵌套对象时，**先把后面要用的值取出来**，或拆成两条：`toMatchObject({ … 顶层 … })` +
  `expect(value.usage).toMatchObject({ calls: 2 })`；
- 只在比对后不再读取该对象时才用嵌套的非对称匹配器。
- （2026-12-28 补，Bun 1.4.3 实测，RFC-747）**别的匹配器也一样，也不限于嵌套。** `toMatchObject` 里写 `expect.any(String)`、`expect.stringContaining(…)`，比过以后，被比的对象里那一格就换成了匹配器本身：
  在顶层、在列表里、连冻结了的对象都是这样。之后再读，它已经不是文字，报的是“两边都得是字符串”，看不出是谁换掉的（`rfc747-every-job` 的 31 条用例因此一起红）。`toEqual` 不改被比的对象。
  做法还是第一条：先 `const { message } = …` 取出来，再一句句比。
- 同一次撞到的另一处：`expect.stringMatching('^a (b|c)$')` 给的是**文字**时按原文去找，不当正则（Jest 会转成正则）。要正则就写 `new RegExp(…)`。红的时候左右两边看起来都对，容易误去查被测代码。

## 改测试**标题**会踩到按名字钉死的账本（RFC-359 §5go 实撞，2026-09-16）

仓里有按**测试名**做外键的账本，典型是 `tests/helpers/rfc349FunctionalEvidence.ts`：
每条验收组挂一个 `{ testFile, testName }`，守卫拿 `testName` 去目标文件里
`toContain("test('<名字>'")`。于是**只改标题、一行断言都没动**也会红，
而且红的是**另一个文件**（`rfc349-functional-evidence.test.ts`），
报错里看不出「是你刚才那次重命名干的」。

这跟「按文件名钉死的 digest 守卫」是同一个家族：**跨文件、按字符串做外键、编译器管不着**。
`tsc` 不知道测试名，`eslint` 不知道，改名时 IDE 也不会跟着改。

**定式**：改了 `describe` / `test` 的标题（或挪动、合并了某个用例），
除了跑被改的文件，还要跑一遍**提到这个文件名的所有测试**：

```
grep -rln "<被改文件的 basename 去掉 .test.ts>" packages/backend/tests --include='*.ts'
```

把扫出来的文件一起跑。本次就是这么捞到的——改完 `rfc349-maintenance-disk-provider`
的 PG 用例标题，radius 里的 `rfc349-functional-evidence` 当场红。

## `prettier --write` 只对 `packages/**` 是安全的：对 `STATE.md` 跑会整份重排、吞掉所有人的段落（2026-09-22 实撞）

format 门禁的范围是 `package.json` 里写死的 `packages/**/*.{ts,tsx,json,md}`（外加
`format:check:repo-ui`）。**仓库根下的 `STATE.md`、`README.md`、`CLAUDE.md`，以及 `design/` 下的
RFC 三件套，全都不在这个范围内**——它们从来没被 prettier 碰过，于是整份文件相对 prettier 的
规范形态是「脏」的。

实撞：给 `STATE.md` 顶部插了一段 24 行的新纪要，顺手跑了 `bunx prettier --write STATE.md`
想"保险"，结果 `git diff --stat` 是 **265 insertions / 265 deletions**——它把全文的换行位置重排了
一遍，把其他 session 写的每一段历史纪要都算成我的改动。在本仓「绝不改动别人的修改」的硬规则下
这是**一次违规提交**，只是还没 commit 就发现了（`git checkout -- STATE.md` 还原）。

更阴的是它**不会自我暴露**：`prettier --write` 之后再 `--check` 仍然 warn（这些文件本来就不在
缓存/配置覆盖里），所以"写完还报错"很容易被读成"再写一次就好"，于是越写越偏。

**定式**：

- 改根目录或 `design/` 下的 markdown，**只手写，不跑 prettier**。要对齐风格就照着邻近段落抄。
- 只对**自己新增的、位于 `packages/**`下的**文件跑`bunx prettier --check <files>`。
- 任何时候插完段落先看一眼 `git diff --stat`：**纯新增的段落必须是 0 deletions**。出现删除行就
  说明你动了别人的东西，停下来还原，别 commit。这一步和 §「推之前 `git diff --cached --stat`
  看一眼暂存区」是同一类兜底，只是更靠前。

## 本地自查要跑**仓库自己的脚本**，别手搓文件清单（2026-09-14 连撞两次）

**2026-09-16 第三次，这次的代价是把 main 推红**（RFC-359 §5gu）：改了 `src/server.ts` 之后，
我没跑 `scripts/tests-referencing.sh`，而是手写了一个「找 `readFileSync` 且提到该文件名的测试」的
过滤器拿到 50 个文件，**又把它窄成只跑 `tests/architecture/` 一个目录**——理由是「架构守卫都在那儿」。
那条咬住我的 SHA-256 摘要守卫（`rfc359-w29-unstarted-application-composition`）在 `tests/` 下，
不在那个目录里。**判据放在哪个目录是历史，不是分类。**

实测对照：`scripts/tests-referencing.sh server.ts oidc-auth.ts` 交出 **68** 个文件、
包含那条摘要守卫，跑完 728 例全绿。仓库的工具一次就罩住了，手搓的两次都没有。

**定式**：改了 `src/` 下任何文件，提交前跑
`bun test $(scripts/tests-referencing.sh <改过的文件名…> | sed 's|^packages/backend/||')`
（`$( )` 是必须的，zsh 不对裸 `$VAR` 分词——见本文件那条）。

**但这条定式有一个已知盲区：按「文件路径字符串」记账的守卫（2026-09-16 实撞，又推红一次）。**
`tests-referencing.sh` 按**符号 / import 引用**派生影响面。仓里还有另一类守卫，账本键是
**源文件的相对路径字符串**（`rfc301-task-launch-origin-architecture` 的受审 `startTask` 调用点清单、
`rfc331` 的 legacy deep-import 清单、`rfc317` 的若干 exact 账本都是这个形状）——它们既不 import
你改的文件、也不提它的符号，脚本因此**一个都交不出来**。

实撞：合掉动作执行那三对以后 `actionExecutionEnvironment.ts` 里不再有 `startTask` 调用，
rfc301 的账本还记着它 1 次，radius 68 个文件全绿，CI 的 ubuntu shard 4/12 红。

**补一步**：跑完脚本给的半径，再按**改动文件的 basename**grep 一遍测试树——
**不要只 grep 连续路径**。这类守卫有两种写法，连续路径的 grep 只抓得到第一种：

```
# ① 连续路径字面量（rfc301 的启动点账本就是这种）
'modules/task-execution/composition/actionExecutionEnvironment.ts': 1,

# ② 用 join/resolve 按**路径段**拼出来（rfc310-digital-employee-authoring 是这种）
resolve(import.meta.dir, '..', 'src', 'modules', 'task-execution',
        'composition', 'digitalEmployeeExecution.ts')
```

②里根本不存在 `composition/digitalEmployeeExecution.ts` 这个连续子串，
所以按路径 grep **一条都抓不到**。2026-09-16 同一天里两种都撞了一遍，第二种又推红一次。
**用 basename**：

```
grep -rln "digitalEmployeeExecution\.ts\|actionExecutionEnvironment\.ts" packages/backend/tests/
```

这一网同时罩住两种写法，代价是命中面偏大（本次 67 个文件，跑一遍两分钟）——值。
实测这一网当场又捞出第三种：`edge('services/agent.ts', 'modules/.../digitalEmployeeExecution.ts', …)`
这种把两端路径当**账本键的两个字段**写的。basename 扫法一并罩住。

**扫的是「本次改过的每一个文件」，不是「这一刀的主角」（2026-09-16 第三次红）**：
我按 basename 扫了 `taskDriverLifecycle.ts` / `postgresqlTaskDriverLifecycle.ts` / `task.ts`
——那是我心里「这一刀是关于什么的」，但同一笔提交还改了 `postgresqlDaemonApplication.ts`，
它没进扫描名单，于是那条按它取 SHA-256 摘要的守卫（`rfc359-w29`）在 CI 上红。
**名单要从 `git diff` 来，不要凭印象列**：

```
git diff --name-only HEAD | grep '^packages/backend/src/' | xargs -n1 basename
```

`task.ts` 这种通用 basename 会把命中面撑到 100+ 文件（本次 127 个，跑一遍三分钟）。
仍然照跑——它比再红一次便宜。

**扫语料的守卫比较文件清单时要先排序（RFC-715 实撞，2026-12-17）**：语料遍历（`readdirSync` 递归）的次序跟着文件系统走——macOS（APFS）与 CI 的 Linux 给出的目录次序不同。
RFC-715 的守卫把“调用恢复步骤的文件”按遍历次序 `toEqual` 两个文件名，本机过、CI 后端分片红（`composition.ts` 与 `composition/daemonDatabaseInstallation.ts` 顺序反了）。
多于一个元素的文件清单一律 `.sort()` 之后再比（或比集合）；只比空数组或单个元素的不受影响。

**第四种盲区：账本由「扫 `src/` 的整棵树」自己算出来的守卫（2026-09-17 实撞，又推红一次）。**
前三种盲区的共同前提是「守卫文件里写着你改的那个文件的名字」——所以 basename 扫法能捞到。
还有一类守卫**一个文件名都不写**：它自己 `readdirSync` 整个 `src/`，把符合某形状的边算出来，
再和一份 exact 账本比。`rfc328-architecture-guards` 的 `crossContextProviderBridges` 就是这种
（`const corpus = backendUnits(REPO_ROOT)` → 正则扫所有 `@/modules/<ctx>/<layer>/...` import）。
**你新加一条跨 context 的 import，它就红——而你改的文件名在它源码里一次也没出现过。**

实撞：`sqliteTaskRouteLaunchOperations.ts` 新 import 了一行
`@/modules/resource-catalog/infrastructure/legacy/workgroup/launch`，133 个文件的 basename
半径全绿，CI 的 backend 两个 shard 同时红。

**补一步（便宜，一定要做）**：架构守卫不止 `tests/architecture/` 一个目录，
`tests/` 根下还有九个 `*architecture*.test.ts`（`rfc217` / `rfc294-preflight` / `rfc301` /
`rfc303` / `rfc305` / `rfc310` / `rfc310-digital-employee-os` / `rfc328` / `rfc338`）。
**改了 `src/` 就把两处一起跑**：

```
bun test tests/architecture/ tests/*architecture*.test.ts
```

约一分钟、无需数据库以外的任何准备，罩住的正是「写不出文件名、只能靠跑」的那一类。

**第五种盲区：按「文件名**+行号**」记账的守卫（2026-09-17 实撞）。**
第一种盲区（路径字符串键）的变体，但危险得多：账本里写的是
`modules/task-execution/infrastructure/postgresqlTaskRouteLaunchOperations.ts:826 ...`，
**行号是键的一部分**。于是**在被记账的那一行之前加任何一行**——一条 import、一行注释——
都会让它漂一格转红，而你可能根本没动被记账的那段代码。
（实撞：`rfc359-w7-task-insert-lineage-completeness` 的 `TASK_INSERT_SITES`，
我只在文件顶部多加了一行 import，`:826` → `:827`。）

basename 扫法**能**捞到这一类（文件名确实写在守卫里），所以它不是新的检索方式，
是新的**读法**：grep 到命中之后别只看「这条守卫和我的改动有没有关系」，
还要看**它记的键里有没有行号**——有就直接跑，别推理。

## 已知的**跨文件干扰**：`rfc305-architecture-lock` 会让 `review-state-machine` 的五条红（2026-09-17 定位）

同一个 bun 进程里先跑 `tests/rfc305-architecture-lock.test.ts`、再跑
`tests/review-state-machine.test.ts`，后者的五条 REST 用例全部红在

```
system-operations.get-database-runtime.v1: declared operation has no mounted binding
```

单独跑 `review-state-machine` 15/15 绿。**已用 A/B 证明与 RFC-359 §5hn 的改动无关**：
把工作树里那四个改过的 `src/` 文件换回 `HEAD` 版本，这一对照样 5 红。

**看到这五条红先按这条排除**，别去猜自己改的启动路——它们跟启动没有关系。
CI 按文件发现顺序分片，这一对未必落进同一个分片，所以 CI 绿不代表这条不存在。

根因未查（route registry 里某个「已声明操作」的挂载状态是进程级的，被前一个文件的
源码形状锁装配污染）。修它要么让那个注册表按 app 实例隔离，要么让形状锁不去建真 app。
属于测试基础设施债，不在 RFC-359 的功能面上，登记在这里等一次专门的清理。

## **全可选的依赖面会把配置吞掉**：只交三格的 `deps` 是个静默降级（2026-09-17 推红 e2e）

`createTaskDriveCoordinator({ deps, … })` 内部是 `runtimeConfigOpts(input.deps)`——它从 `deps`
上读**十七个**运行期旋钮（`defaultNodeRetries` / `defaultPerNodeTimeoutMs` / `commitPush` /
`mergeAgent` / `maxConcurrentNodes` / `sessionRestartBudget` / 各类并发与超时上限…）。
那十七格**全是可选的**，于是只交 `{ db, schedulerDriver, configPath }` 时：

- 类型完全合法，tsc 一声不吭；
- 运行时它们全是 `undefined`，驱动退回**编译期缺省**——管理员在配置里调过的每一格都没生效。

实撞：把 webhook 启动挪到那台只交三格的协调器上之后，`webhook-mr-runtime-races` 里那个故意
崩溃的 runtime 节点被重试到 **8 次**（判据要 1 次，`defaultNodeRetries` 丢了），
Playwright e2e 六个分片同时红。此前没暴露，只是因为走那台协调器的入口恰好没有用例验重试。

**这一类的共同形状**：一个「配置漏斗」（这里是 `resolveLaunchRuntimeConfig(configPath)`）
被某条路径**隐式**带过来（`buildStartTaskDeps` 一句 spread 全喂满），改成显式装配时漏掉，
而类型因为「都可选」而不报。RFC-284 T30 那批字段被静默丢弃是同一形状；本轮还撞到第二例
（`cloneTimeoutMs` / `gitBaselineSyncWindowMs` 没喂给延后仓库准备，G6 退避窗口退回默认 60s）。

**处置定式**：

1. 任何自己拼 `deps` 的调用点，都要 `...resolveLaunchRuntimeConfig(configPath)`
   ——和 `buildStartTaskDeps` 取自同一处；
2. 写一条**扫全部调用点**的判据，不要逐个回忆。本仓那条是
   `rfc359-w5hn-drive-coordinator-runtime-config`：扫 `bootstrap/daemonApplication.ts` 里的每一处
   `createTaskDriveCoordinator({ deps: … })`，字面量 deps 必须 spread 配置漏斗，
   整体交一个已构造好的 `StartTaskDeps`（裸标识符）天然合格。
   **它当场找出了第三台手改时漏掉的协调器**——写判据比逐个回忆可靠。
3. 同一条也适用于类型注解：`const x: T = Object.freeze({…})` 的注解不是装饰。
   本轮实撞——去掉注解之后，一个**放错位置的键**（把协调器的入参写成了依赖束的兄弟键）
   从编译错误降级成了运行时行为差异（那一格于是仍是缺省值）。

（RFC-387 起全仓只有一台协调器，配置漏斗叫 `taskLaunchConfiguration.start()`，由 `bootstrap/daemonModules/taskExecution.ts`
整份展开；上面第 2 条的判据守的就是这一处。旧名 `resolveLaunchRuntimeConfig`、`createTaskDriveCoordinator` 已不存在，教训不变。）

## `rfc359-w5-t19d` 的引用数**连注释里的提及也算**（2026-09-16 实测）

那条「成对适配器覆盖对等」账本里的 `refs`，数的是「提到该实现任一**导出符号**（或其 basename）
的测试文件数」，判据跑在整份文件文本上——**注释里写了一次也算一次引用**。

实撞：一条用例的注释里写了「靠读时投影补（`postgresqlTaskRouteOperations.ts:413`）」，
账本因此 11 → 12；等那处差异修好、那句话删掉，又退回 11。**两次移动都与覆盖无关**。

**看到这条账本的数字变化时先分清是哪一种**：真的多/少了一个测试文件在驱动它，
还是只有某段散文改了。前者要解释覆盖，后者照实改数字并写明是注释所致就行。

## `allowGrowth` 是**一次性**的：改动再小，动了被清点的东西就要重跑 census（2026-09-16 又撞）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`architecture/ledger-baselines.json` 里的 `allowGrowth` 只对**声明它的那个 commit**有效——
下一个「没让该账本继续涨」的 commit 会判它过期并红在
`RFC-317 T17 > allowGrowth 无过期条目`。

这次的形状值得记，因为它看起来完全无害：一笔**只改了一个测试文件**（删掉一行已还清的
兼容账本）的修红提交，我没重跑 `scripts/architecture-census.ts` 就推了。结果两件事一起红：
①那一行本身让 `rfc345-resource-acl-facade-compatibility` 的条目数 40 → 39，基线没跟着改小；
②上一笔留下的 `allowGrowth` 因为这一笔没涨而过期。

**定式**：只要改动触及「会被账本清点的东西」——源码导出、跨上下文 import、守卫文件、
账本数组本身——提交前都要 `bun run scripts/architecture-census.ts --write --snapshot-sha HEAD`
再跑一遍 `tests/architecture/`。**「只改了一个测试文件」不是豁免理由**，
账本清点的恰恰就是测试文件里的那些数组。

**更狠的一条：声明了 `allowGrowth` 之后，下一笔提交必须把它删掉——哪怕那笔是纯文档。**
（2026-09-17 实撞，同一族第三次，这次是**一笔只改 `design/**/plan.md` 的提交把 main 推红\*\*。）

判据是「**这个 commit 没涨就必须删掉它**」，而**没涨**包含「什么都没动」。
于是节奏是强制的两步：

```
提交 A：账本涨了 → 声明 allowGrowth（带 why）
提交 B（下一笔，任意内容，含纯文档）→ 必须先删掉 A 留下的 allowGrowth
```

**最反直觉的地方**：纯文档提交在本仓其余所有门禁下都是安全的（不跑测试、不碰源码），
唯独这一条会因为它「没让账本继续涨」而红。**推纯文档之前也要看一眼
`architecture/ledger-baselines.json` 里还有没有上一笔留下的 `allowGrowth`。**

**第四次（2026-09-18）撞在「紧急修红」上，值得单记一条**：上一笔声明了 allowGrowth 并推红了
`rfc331` 拓扑判据，于是赶着推了一笔**只加 4 行判据登记**的 hotfix——没重跑 census、没清上一笔的
allowGrowth，结果 hotfix 自己又推红两条（`T16` 的登记数 vs 基线、`T17` 的过期 allowGrowth），
红从一个 shard 挪到另一个 shard。**越是急着把 main 修绿，越要先走这两步**：
清掉上一笔的 allowGrowth + 重跑 census。它们加起来不到一分钟，比多转一轮 CI（当天排队 20 分钟起）便宜得多。
第五次（2026-09-23，RFC-369）同形：刀 2 声明了五条 allowGrowth，紧接着为修刀 1 推红的广播快照推了一笔
**只改一个测试基线**的 hotfix（`2b2a92835`）——那笔没涨，五条许可随之过期，hotfix 自己又红了 `T17`。

删文件 / 改文件名时同理（见本文件「删文件要连着账本一起删」那条）。
**注意方向**：这类账本红的时候往往是**好事**——「少一个未受审调用点」「少一条 deep import」
正是棘轮要的方向，处置是**删行销账**，不是放宽判据。

### `allowGrowth` 的退役时机是「下一笔**不涨**的提交」，不是「下一笔提交」（2026-09-19 一天撞两次）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

上面那条说的是 `allowGrowth` 一次性、必须退役。**踩的点不在「要退役」，在「哪一笔退役」**：
守卫（`rfc317-ledger-highwater` 的「allowGrowth 无过期条目」）判的是**本次提交有没有涨**——
声明的那一笔涨了所以绿，之后任何一笔**没涨**的提交都会因为条目还挂着而红。

本轮两次都栽在同一个形状：**声明的那一笔和我打算退役的那一笔之间，插进了一笔不涨的提交。**

- 第一次：`6d7dbed53` 声明 → 打算在下一笔功能提交里退役 → 中间 `b4cf1f9e5` 不涨 → 红。
- 第二次：`9bef03c4b` 声明三条 → `a520adee6` 只改了一个 e2e spec、一格没涨 → 两个 shard 红。

**定式**：声明了 `allowGrowth` 之后，**下一笔提交（无论它是什么）先跑一次**
`bun test packages/backend/tests/architecture/rfc317-ledger-highwater.test.ts`——
它一秒出结果，且是唯一能告诉你「这一笔该不该带上退役」的东西。别按「这一笔是不是功能提交」推理：
一个只动 e2e spec / 只动文档的提交同样会让它过期。

### `prettier --write` 也是一次「最后的编辑」——它跑在 census 之后就把产物作废了（2026-09-18 实撞，推红一次）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

census 的 `sourceDigest` 是**整棵源码树的内容摘要**（backend + shared + frontend 每个文件的
文本摘要，外加 `.dependency-cruiser.cjs` / `scripts/depcheck.ts`）。`RFC-294 N1b` 拿它做逐字对账：
committed 的产物 vs CI 当场重算的产物。

于是这条顺序是错的，且**本地一定看不出来**：

```
census --write        # 摘要 = 此刻的树
prettier --check      # 报告有几个文件要重排
prettier --write      # ← 这一步改了文件内容 ⇒ 上面那份摘要当场作废
commit && push        # 提交了一份**过期**的摘要
```

本地全绿，是因为本地跑守卫时用的也是那棵**已经被 prettier 改过**的树，
重算结果与工作树一致——只有 CI 拿着 committed 产物、在 committed 的树上重算，才对得出差。
症状是 `RFC-294 N1b > the seven canonical manifests…` 与 `> RFC-317 subset ledgers…` 一起红，
diff 里只有 `sourceDigest` 一行不一样。

**定式**：`census --write` 必须是**真正的最后一步**。顺序固定成
「改代码 → prettier --write → eslint → typecheck → 跑判据 → **census** → commit」，
lint / format 一律排在 census 前面。已经跑完 census 又忍不住动了任何 `.ts`（哪怕只是重排空行），
就重跑一次 census，代价只有几十秒。

### census 的产物是**一组**，不是「你改过的那几个文件」（2026-09-17 实撞，推红一次）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`bun run scripts/architecture-census.ts --write` 一次写出 **8 份 `architecture/*.json`
加上 `design/RFC-294-backend-layered-target-architecture/status.md`**，它们互相之间有
`sourceDigest` / `contentDigest` 交叉引用。**按文件名手点着 `git add` 必漏**——实撞那次
漏了两份只含 `sourceDigest` 变化的 json 与那份 `status.md`，本地全绿、CI 在
`RFC-294 N1a/N1b` 上红，而红的内容（一个 digest 对不上）与本次改动毫无关系。

**定式**：`git add architecture/ design/RFC-294-backend-layered-target-architecture/status.md`
——**整目录加那一个文件，永远一起**。commit 时的 pathspec 同样写这两项。

### 查 CI 结论**必须按 workflow 名过滤**——同一个 sha 上有不止一个 workflow（2026-09-18 实撞，连报三次错结论）

`gh run list --branch main --json headSha,conclusion` 在同一个 commit 上会返回**多条**记录：
本仓至少有 `CI` 与 `git-protocols-e2e` 两个 workflow，各自一条 run，**顺序不固定**。
取 `[0]` 就是掷硬币——实撞那次连着三个 commit 读到的都是 `git-protocols-e2e`（1 个 job、
几乎总是绿），于是「CI 绿」被连报了三次，而真正的 `CI`（含 backend 12 分片）那三次分别是
failure / cancelled / cancelled。**主干红了三轮没人发现**，因为守候程序自己在报绿。

**定式**：任何自动查 CI 的脚本都要带 `.name == "CI"`：

```bash
gh run list --branch main --limit 80 --json databaseId,headSha,name,conclusion \
  --jq "[.[] | select(.headSha==\"$SHA\" and .name==\"CI\")] | .[0] | \"\(.databaseId) \(.conclusion)\""
```

**并且**：`cancelled` **不是绿**。共享 `main` 上并发 push 会取消前一个 run，那时要看的是
**含你这笔 commit 的后继 commit** 的 `CI` 结论，不能把 `cancelled` 当通过。

这条与本文件既有的「zsh 不做词分割导致守候空转」是同一族：**守候程序自己坏了，
看起来却像在正常工作**。差别是那一次是静默无输出，这一次更糟——它**主动报了绿**。

### 本地「架构守卫全绿」**不等于**守卫全绿：一多半守卫不在 `tests/architecture/` 下（2026-09-18 实撞）

我的自查惯例是「跑一遍 `tests/architecture/`（69 个文件）」。实际上**扫源码的守卫有一大半在
`tests/` 根目录**——按 `backendUnits(` / `packageSrcUnits(` / `srcInventory(` / `readSrc(` /
`readFileSync(...src` 数，`tests/architecture/` 之外还有 **110 个**。
实撞的那条（`rfc331-task-execution-topology`）就在根目录：它钉「legacy 层不得 deep-import 模块内部」
的**另一份**名单（与 `commons-debt` 的 R1 账本是两份，都要改），我登记了 R1 却没登记它，
于是本地「架构全绿」而 CI 红。

**定式**：动了 `src/` 的 import 图 / 导出面之后，除了 `tests/architecture/`，还要跑：

```bash
grep -rlE "backendUnits\(|packageSrcUnits\(|srcInventory\(|readSrc\(|readFileSync\(.*src" tests/ \
  | grep -v "^tests/architecture/"
```

删除或改写一个模块时同样照这条全跑，别改用「按被删文件的完整路径字面量 grep 测试」来缩小范围：有的源码锁用 basename
动态拼路径（`legacyResourceSrc('workflow.ts')` → `` `…/legacy/${rel}` ``），字面量搜不到它。2026-11-02 RFC-401 T6 收尾就这样漏了
`rfc285-b6-import-visibility-locks`，推红 backend 一片（run 41585625878）。

### `describeEachProvider` 只保证「库换了」，**不保证「被测的实现换了」**（2026-09-18 实撞，照出一处真分叉）

一份对拍写成 `describeEachProvider(...)`，两条 lane 都跑，看起来是双引擎判据。但如果用例体里
**直接 import 某一侧的实现函数**（而不是从生产装配取），那么 PostgreSQL lane 验的是
「**SQLite 那份实现跑在 PG 库上**」——另一侧部署里真正会执行的那份，一次都没被验过。

实撞的那条：`review-cancel-concurrency` 锁「取消与评审写入共用任务级 FIFO」，文件头明确写了
「这条契约必须在 PostgreSQL 上也跑」，而两条 lane 调的都是 SQLite 那份 `cancelTask`。
PG 部署上真正跑的那份**整个没有取号**——一边提交评审决定、一边点取消，两者的落库会交错。
补一格从**生产装配**（`provider.cancellation.cancel`）发起同一个操作，PG lane 当场红。

**定式**：双引擎对拍的被测物必须取自**生产装配**（`provider.*` / 组合根交出来的那份），
不要 `import { someImpl } from '.../sqliteXxx'` 再喂两个库。
自查一句话：**「把这一侧的实现整个删掉，这条用例的另一条 lane 还能跑吗？」**
——能跑，说明它验的根本不是那一侧。

### 源码文本判据**必须先去注释**——否则会绿在「解释这条证据为什么已经不在了的那段话」上（2026-09-18 实撞）

一条守卫要证「这段代码里有 X」，写成纯文本 `toContain('X')`。后来 X 被改掉了，
而改动**在原地留下一段解释「原来这里是 X，为什么换掉」的注释**——注释里当然带着 X 这几个字。
于是判据继续绿，绿在注释上，而它要证的事实早已反转。

实撞的那条：某守卫用「准入预检是 bun:sqlite 的同步读（`.all()[0]`）」当作「两个引擎的实现
不能互换」的机械证据；那句同步读早被改成 `await db.select(...)`，原地留下的注释里写着
`` `.all()[0]` ``。加一层去注释之后判据当场红——也就是说**在那之前它一直是假绿**。

这是「零与合规同形」的近亲，而且更隐蔽：那一类至少还能靠语料下限兜底（扫空即红），
这一类连语料都是满的，只是内容变成了历史说明。

**定式**：任何对**源码文本**做 `toContain` / `not.toContain` / 正则的判据，
断言之前先过一层去注释：

```ts
const codeOnly = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
```

（`[^:]` 是为了别把 `https://` 当行注释切掉。）**负向断言尤其危险**：
`not.toContain(X)` 在注释里出现 X 时会**误红**，正向断言则会**假绿**——两个方向都要过这一层。

### 同一条顺序律的第三种形态：**源码派生的数字 / 摘要，连「只改了个注释」也要重跑**

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

除了 census 的产物，仓里还有两类判据是**直接从源码文本算出来的**：

- **文本计数型棘轮**（例：成对适配器覆盖对等账本的 `ref` 数）——它数的是「提到这个模块名或
  导出符号的文件数」，**注释也算、文档也算**。一次改锚就可能让某一格 +1。
- **函数体摘要型锁**（例：组合根某个函数的 sha256 摘要）——它摘的是函数体全文，
  **改一行注释摘要就变**。

两者都在 2026-09-18 同一天各撞一次，形状一模一样：中途跑绿 → 又去改了几处注释 / 改了个锚 →
推上去才红，而红的内容与本次功能改动毫无关系。

**定式（与上面 census 那条合并成一句）**：**最后一次编辑之后**，重跑
`bun run scripts/architecture-census.ts --write --snapshot-sha HEAD` **以及整个
`tests/architecture/`**，再加上你改过的那几个源码锁所在的用例文件。
「只改了个注释」「只补了文档」都不是豁免——它们恰恰是这两类判据最常见的红因。

### 顺序是硬的：**手改 `architecture/**` 一律在 census 之前\*\*（2026-09-18 实撞）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`ledger-baselines.json` 的 `canonicalProjection.contentDigest` 覆盖它自己。于是
「跑完 census 再手动加一条 `allowGrowth` / 改一个 baseline」会让 `RFC-294 N1a` 当场红
（`contentDigest` 与文件内容对不上），而红的文案只说 digest 不符，不会告诉你是顺序错了。

**定式**：所有手改（`allowGrowth` 增删、手工维护的 baseline 数字、`guard-manifest` 的种子格）
先做完，**census 跑在最后一个编辑之后**；census 会原样保留这些手工格并重算 digest。

### `bun run architecture:write` **不重钉 provenance**——要传 `--snapshot-sha`（2026-09-22 实撞两次）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

上一条的定式（手改在 census 之前）照做了还是会红 `RFC-294 N1a`，因为漏了一件事：
`scripts/architecture-census.ts` 里**重钉 provenance 的那整段挂在 `if (requestedSnapshot !== undefined)` 下**
（`:161`）。而 `package.json` 的 `architecture:write` 不带这个参数，于是：

- 产物照写（`sourceDigest` 等会随源码更新），
- `provenance.contentDigest` **原封不动**——它还是上一次带 `--snapshot-sha` 跑时那份 payload 的摘要。

只要这一轮改动动了任一 `PROVENANCE_ARTIFACTS`（`guard-manifest.json` / `ledger-baselines.json` /
`commons-manifest.json` / `commons-debt.json` …）的内容，N1a 立刻红在 digest 不符上，而 `git diff`
看着完全正常、census 反复跑也不会自愈。

**定式**：所有手改（`allowGrowth` 增删、手工维护的 baseline 数字、`guard-manifest` 的种子格）做完之后，
最后一步跑**带 pin 的那条**：

```
bun run scripts/architecture-census.ts --write --snapshot-sha HEAD
```

`bun run architecture:write` 只适合「源码改了、但没动任何 provenance 产物内容」的场合；拿不准就一律用带
`--snapshot-sha` 的长写法，它是前者的超集。

> 2026-09-22 第一次撞的时候我把机制误判成「census 在算出来跟磁盘一样时不写文件」，并据此写过一条
> gotcha。那是错的：真实机制就是上面这条 `requestedSnapshot` 门控。误判的由来是当时做的验证实验
> 恰好把 payload 改回了已钉住的那一版，于是看起来「census 修好了」。留下这段是因为这个坑的**表象**
> （反复跑 census 不自愈）确实一样，别再顺着「是不是没写文件」去查。

### 指向**测试文件**的 baseline，census 不重算（2026-09-18 实撞）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`ledger-baselines.json` 的条目分两类，看 `file` 字段：

- `file` 指向 `architecture/*.json`（census 自己的产物）⇒ **census 重算** `baseline`；
- `file` 指向 `packages/backend/tests/**`（例如 `TEST_ENGINE_HARDCODING_DEBT`、
  `ACCEPTED_DUAL_ENGINE_DIVERGENCES`）⇒ **census 原样写回，要手改**。

所以「删了账本数组里的四行 → 跑 census → 应该就对了」是错的：census 不动它，
`RFC-317 T16 > 条目数与源码逐字相等` 会红在「源码 322 vs 基线 326」。
处置是手把 `baseline` 改小并在 `why` 末尾追一句为什么销的账。

两次主干红，同一个根因：自查命令**看上去绿，实际什么都没查**。

1. **lint**：`git status --porcelain | awk '{print $NF}' | xargs eslint` 只覆盖**当前未提交**的
   文件。上一笔已经提交的文件从此永远不在清单里——退役后忘删的 import 就是这么活到 CI 的。
2. **format**：同一个清单，但命令是在 `packages/backend` 下跑的，于是
   `packages/backend/tests/x.ts` 被解析成 `packages/backend/packages/backend/tests/x.ts`。
   prettier 对不存在的路径报一行 `[error] No files matching the pattern`，**然后照样打印
   `All matched files use Prettier code style!`**——那句话说的是「匹配到的零个文件都合格」。

**改法**：一律跑仓库自己的脚本，它们和 CI 用的是同一份清单与同一个 cwd 语义：

```
bun run format:check                       # 全仓 prettier
bunx eslint src/ tests/ --max-warnings 0   # 在 packages/backend 下，整棵树
bunx tsc --noEmit -p tsconfig.json
```

**判据**：任何自查命令输出「全绿」之前，先确认它**真的读到了文件**——prettier 会告诉你匹配了
多少个，eslint 静默通过时可以故意改坏一个文件验一次。零文件的绿是最危险的绿。

## 慢查询日志会把「进程被冻住」栽赃给一条无辜 SQL（RFC-322 实测，2026-08-24）

生产报「每隔一段时间全站冻结约 30 秒、随后自行恢复」，现场证据是：

```
[db-slow] 32648ms: select "id", "workspace_pruning_at" from "tasks" where (…)
```

**别顺着「慢查询」查下去先。** 那条 SQL 同库实测 **10ms**、走索引 `idx_tasks_status_workgroup`、
`tasks` 表只有 346 行 / 3MB；外部进程以 1Hz 打同一条 SQL 连测 14 分钟，零次超过 300ms。

原因是 daemon 只有一条 bun:sqlite **同步**连接，`instrumentSlowStatements` 量的是**语句墙钟**。
进程被饿死 / 阻塞在 IO 时，整段停顿会被算到当时正好在执行的那条语句头上——它只是恰好在
计时窗口里，不是它慢。

**判别办法**（RFC-322 起 `[db-slow]` 自带）：看 cpu 字段。

- `[db-slow] 120ms (cpu 118ms)` ⇒ 语句真的在算，去查计划 / 索引 / 数据量；
- `[db-slow] 32648ms (cpu 12ms)` ⇒ 进程在等，**与这条 SQL 无关**，去查谁占住了事件循环。

排查顺序（本次实际用到的，从便宜到贵）：

1. 拿那条 SQL 直接打真库量一次 + `explain query plan`；再 `select count(*)` 看表规模。
   十行以内就能证伪「查询慢」这个前提。
2. 起一个外部进程按同频打同一条 SQL。外部快、daemon 慢 ⇒ 是进程级停顿，不是 DB/磁盘。
3. 再去找谁占住了事件循环：同刻引爆的维护任务（见 `platform/background/daemonCadence.ts` 的
   `MAINTENANCE_PHASE`）、同步 `Bun.spawnSync` fork 风暴（`util/process.ts`）、
   主线程上的 `VACUUM` / `wal_checkpoint(TRUNCATE)`。

顺带一条**架构规律**：周期性循环只登记「多久跑一次」而不登记「什么时候跑」，等价于把它们
全约在同一秒。本仓曾有 14 个 hourly 维护循环在 boot 的同一秒内装配、零抖动，一小时后首尾
相接地执行。新增周期循环时一并想清相位，别只填周期。

**推论（同一 RFC 实测踩到，2026-08-25）：墙钟类断言要按 CI 的噪声下限设计，本机安静时的
余量不是余量。** 上面那个 cpu 判据本身要写测试，做法是用 `Atomics.wait` 造一段「睡而不烧
CPU」的停顿，断言 `cpuMs < ms/4`。本机实测 60ms 停顿只记到 **0.03ms** CPU，看着稳如老狗；
推上去 CI（ubuntu runner）直接红：**`cpuMs=22` vs 阈值 15**。

原因是 `process.cpuUsage()` 统计的是**整个进程所有线程**的 CPU——bun 自带二十来个线程，
JIT / GC / 首次 `getrusage` 的固定成本全会落进那 60ms 的测量窗口。本机安静、CI 繁忙，同一
段代码的噪声能差三个数量级。

处置的方向是**把信噪比做够，而不是把判据调松到没意义**：①先做一次不记账的预热调用，把
固定成本挪出测量窗口；②窗口从 60ms 放到 300ms，让残余噪声摊薄；③判据放到 `ms/2` 并**补
一条绝对差**（`ms - cpuMs > 100`）——比值再好看也不能只差几毫秒。定阈值时按两种噪声模型
各算一遍（固定成本 / 按比例占空比），两种都留足余量再推。

### 比例门也会退化成抖动检测器：样本池**不同质**时它测的是「窗口落在哪」（2026-09-19 实撞，连红两次）

上一条说的是「单样本尾部门测 runner 抖动」，处置是换成比例门。**但比例门有第二个坑**：
样本池里混着两种量级的工作时，它测的是「这次跑到底跑到了第几个样本」。

实例是 `maintenance-soak-nightly` 的 SQLite **事务**判据（`95% <=50ms` + `单条 < 250ms`）。
事务样本池就是维护 slice 池（一个 slice = 一个显式事务），而 `webhookDeliveryGc` 的 slice
**分两相**：先 ~101 轮 body 相（`UPDATE body_json=NULL`，10ms 级），越过相位边界才进 row 相
（带两个 `notExists` 相关子查询的 1000 行批删，50~150ms 级；见
`modules/integration/infrastructure/webhookDeliveryPersistence.ts` 的 `gcSlice`）。push 档的
时间窗正好落在边界附近：

| 跑                                      | slice 数 | 删了几行 | 事务 max | 结论                          |
| --------------------------------------- | -------: | -------: | -------: | ----------------------------- |
| `04a6535a4` / `85dabac62` / `fcbbd0962` |    91~93 |        0 |  17~19ms | 绿（全在 body 相）            |
| `934c31af9`                             |      125 |    25000 |  149.7ms | **红**（跨界，9/126 越 50ms） |
| `f2e062092`（夜跑档）                   |      202 |   100000 |   96.2ms | 绿（必然跨界，样本摊薄）      |

也就是说这条门**runner 越快越红**——它量的是「这次快到没快到跨过第 ~101 个 slice」。
另一次红 `a889b978c` 则是纯 runner 冻结：同样 91 个 body 相 slice、删 0 行，max 却 565.8ms。

两条可推广的规律：

1. **定比例门前先问「这池样本同质吗」**。不同质就先分桶（按 job / 按相位）再各自定门，或者
   把门放到「真冻结」那一档（本次的处置：一片越 250ms + 单条越 1s，见
   `scripts/rfc338-maintenance-soak.ts` 的 `sqliteTimingFailures`）。百来个样本的池子里，
   比例门还要配**绝对条数下限**，否则 `1/92 = 1.1%` 又退化成单样本门。
2. **改造判据要把同形的判据一次改完**。上一条那次改造只动了「语句」那一半，把「事务」那一半
   原样留着——于是同一类抖动继续在事务这一格红，而且**同一次冻结**（`a889b978c`：语句
   over250=3/8005=0.04%、max 560.6ms）被改造过的语句判据照常放绿、只被没改造的事务判据判红。
   改完后顺手用**真实跑的 artifact 原数**（`rfc338-maintenance-soak.json` 的 `sqlite` 段）
   写一条行为级测试把两侧一起钉住：`packages/backend/tests/rfc338-soak-timing-gates.test.ts`。

取原数的姿势（比翻 log 可靠，log 里只有摘要）：

```
gh api repos/<owner>/<repo>/actions/runs/<runId>/artifacts --jq '.artifacts[] | [.id,.name] | @tsv'
gh api repos/<owner>/<repo>/actions/artifacts/<id>/zip > a.zip && unzip -q a.zip
```

顺带：**门脚本里的纯判据要独立导出**，入口用 `if (import.meta.main)` 守住（`scripts/perf-compare.ts`
是既有范例）。不然判据只能靠源码文本断言间接钉——本次那半条漏改就是因为源码断言只覆盖了
语句那几行字面量。

### 同一类红「只修了一侧」：双引擎 harness 的钩子预算连栽两次（2026-09-19 定位）

`describeEachProvider` 的两条泳道都在 `beforeEach` 里干真活——PG 侧对一台真 PostgreSQL 做整库
快照恢复，SQLite 侧新建内存库并重放全部迁移。bun 的**钩子默认预算只有 5s**，两侧都会在 runner
一忙时偶尔越线，随机某条用例以 `a beforeEach/afterEach hook timed out for this test` 收场，
**与被测代码无关**。这一类红栽了两次，两次都只修了当时那一侧：

- 2026-09-11：real-PostgreSQL 泳道红（`rfc359-w14-legacy-mission-execution`）→ 给 PG 侧的
  `beforeAll` / `beforeEach` / `afterAll` 补了显式预算；
- 2026-09-18：`Backend tests (macos-latest shard 4/6)` 红（`rfc258-file-symbols` 的第一条用例，
  5254.97ms）→ SQLite 侧的 `beforeEach` **一直吃默认值**，同一类红换个泳道又来一次。

**两条可推广的规律：**

1. **别被「SQLite 建库很快」骗了：贵的是进程内第一次。** 同进程连续六次
   `createInMemoryDb(MIGRATIONS)`（73 个迁移）本机实测 **354.0 / 3.0 / 2.7 / 2.8 / 2.9 / 2.7 ms**
   ——首次比之后贵两个数量级（JIT / 语句准备 / 模块初始化都摊在它头上）。而
   `bun test --isolate` 每个文件一个新进程，于是**每个测试文件的第一条用例**都要付这一次。
   任何「本机几毫秒，怎么会超 5s」的直觉，先量一次首调。
2. **修抖动类红时先问「同形的地方还有几处」。** 判据不要写成「这一侧记得加」，要写成**结构律**
   并落成守卫。本次落的是 `packages/backend/tests/rfc359-harness-hook-budgets.test.ts`：按 AST
   找出 harness 里所有钩子注册点，**钩子体里出现建库 / 恢复库 / 拆库符号的**必须带第二个实参
   （预算），并且预算常量不许小于 10s。将来新增泳道忘了给预算会当场红，不必等某晚某分片随机红。
   注意守卫要**照着已有的判断划界**：纯同步清理的 `afterEach` 是
   `rfc359-w39-provider-harness-lifecycle-diagnostics` 里写明「不做 IO，给预算无意义」的，
   一刀切成「所有钩子都要预算」会把那条既有判断推红——我第一版就是这么写的，被它当场咬了一口。

## zsh 里 `path=` 会当场毁掉 `PATH`（2026-08-25 实撞，正好撞在上面那套 commit-tree 姿势里）

zsh 把 `path` 绑定成 `PATH` 的**数组视图**（`cdpath` / `fpath` / `manpath` 同理）。于是一句再普通不过的循环变量赋值：

```
for pair in "a:b" "c:d"; do
  path="${pair%%:*}"      # ← 这一行把 $PATH 换成了 "a"
  ...
done
```

**当场把 PATH 打成一个不存在的目录**，同一次调用里后续的 `git` / `python3` / `tail` 全部
`command not found`。它没有任何报错前兆——赋值成功，只是环境没了。实撞形态：一个用
`git hash-object` + `git update-index` 精确提交多个文件的循环，第一轮就把 PATH 毁掉，
后面每条 git 命令静默失败，脚本却照常 `echo "committed"`，看上去像是提交成功了
（实际 `git update-ref` 根本没跑）。

定式：

1. **循环 / 临时变量别叫 `path`**（也别叫 `cdpath`/`fpath`/`manpath`/`status`——
   `status` 是 zsh 只读的 `$?` 别名，赋值会直接报 `read-only variable`，那次至少还报了错）。
   用 `target` / `dst` / `p_` 之类。
2. 需要局部变量时写在函数里并 `local`：`local target="$1"` 与全局特殊变量无关。
3. 脚本里做了一串命令后，**别只看最后一句的 echo**——它可能是 shell 内建、在 PATH 毁掉之后
   照样打印。判据取实际结果（这里是 `git log --oneline -1` 有没有变），不是脚本自己的口播。

## `bunx eslint <你改的文件>` 漏掉 `lint:promises`——把同步函数改成 async 时正好会踩（2026-09-18 实撞）

本仓的 `bun run lint` **不止一遍 eslint**。除了各包那遍，还有一条独立配置：

```
eslint --no-config-lookup -c eslint.promises.config.js "packages/backend/src/**/*.ts" --max-warnings=0
```

它专门开 `@typescript-eslint/no-floating-promises`（需要类型信息，所以单独一遍）。
`CLAUDE.md` 推荐的秒级自查 `bunx eslint <files> --max-warnings 0` 走的是默认配置，**咬不到它**。

**什么时候一定会踩**：把一个同步函数改成 `async`（本仓合一 provider 时的常规动作）。
调用点原来写 `f(x)` 一点问题没有，改完之后它就是一个没人接的 promise——
typecheck 绿、默认 eslint 绿、本地相关用例也绿（多数路径下那个 promise 会 resolve），
只有 `lint:promises` 咬得住。2026-09-18 实撞：`checkCachedId` 由同步转 async，
漏了一个 `await`，CI 的 Lint job 单独红一格。

**处置**：**凡是本轮把任何函数改成了 async，推之前补跑一句**（约 60s）：

```sh
bunx eslint --no-config-lookup -c eslint.promises.config.js "packages/backend/src/**/*.ts" --max-warnings=0
```

**为什么它值得单独一条**：漏掉的 await 不只是 lint 洁癖——未 await 的拒绝会变成
unhandled rejection，而本仓已经为此红过一次 CI（§5dk 的 `void <promise>` 没接 rejection）。

**2026-10-25 补充**：RFC-395 之后这一遍的类型程序超过 V8 默认堆，本地直接跑（包括经
`bun run lint` 跑到它）会以 134（SIGABRT，heap out of memory）中止——那不是 lint 结论。
本地照 CI 的 Lint step 加 `NODE_OPTIONS=--max-old-space-size=6144` 再跑；同日它因此才报出
`epochSwitch/pointerReplacement.ts` 里一个漏掉的 `await lock.release()`。

## 改名时 `git commit -- <pathspec>` 会把「旧文件的删除」整个漏掉（2026-09-18 实撞，14 个 shard 全红）

本仓强制「按路径精确提交」（`git commit -F msg -- <你的路径…>`，见 `CLAUDE.md`）。把路径清单
用下面这句凑出来，**改名就会出事**：

```sh
MINE=("${(@f)$(git status --porcelain | awk '{print $NF}')}")   # ← 陷阱在这里
git add -- "${MINE[@]}"
git commit -F msg -- "${MINE[@]}"
```

`git status --porcelain` 对改名打印的是 **`R  <旧路径> -> <新路径>`**，`awk '{print $NF}'`
只取到**新**路径。于是：

- `git mv` 早就把「删旧 + 加新」一起放进了 index —— `git diff --cached --name-status` 当时
  显示的确实是 `R098 old -> new`，看起来一切正常；
- 但 `git commit -- <pathspec>` **按 pathspec 重新解析**要提交什么，旧路径不在清单里，
  于是那几条删除**整个不在提交范围内**。

**症状极具迷惑性**：本地工作树里旧文件已经没了，所以 typecheck、全部架构守卫、全部行为用例
**统统绿**；而 CI 的干净 checkout 上**新旧两份同时存在**，于是「provider 命名文件账本」
之类按文件树清点的判据当场红，14 个 shard 全红，红的还是一条你刚刚在本地看着它变绿的判据。

**回执里就有证据**：改名提交的回执只有 `create mode …`，**一条 `delete mode` 都没有**。

三条处置，按可靠性排序：

1. **路径清单必须用 `git diff --cached --name-only --no-renames`**。
   ⚠️ **`--no-renames` 不能省**：`git diff --cached --name-only` 默认开着改名检测（`-M`），
   对一次改名**只打印新路径**——与 `$NF` 一模一样的漏法。2026-09-18 当天第二次撞就是这么撞的：
   以为换成 index 视角就安全了，回执里照样只有 `create mode`。
   加上 `--no-renames` 之后改名被还原成「删旧 + 加新」两条，清单才是完整的；
2. **改名提交别加 pathspec**：先把别人的东西从 index 里择干净，然后 `git commit`（裸提交
   整个暂存区）。但共享工作树上这条很危险，见 `CLAUDE.md` 的「提交时也必须带 pathspec」；
3. **推之前看回执**：改名提交必须同时出现 `create mode` 与 `delete mode`，只有一半就是漏了。

**第三次（2026-09-18，同一天）撞在「扫改名半径只扫了自己那个包」上**：把
`postgresqlTaskRouteOperations.ts` 改成 `taskRouteOperations.ts` 之后，后端 700+ 条守卫、
278 条源码判据全绿，**CI 上三个 OS 的 Frontend 分片全红**——
`packages/frontend/tests/diff.test.ts` 用 `path.resolve(here, '../../backend/src/...')`
跨包读后端源码。这条课 `docs/dev-gotchas.md` 早就记过（「扫半径的 grep 范围要覆盖整个
`packages/` + `e2e/` + `scripts/`」），而我那一轮的路径替换脚本只遍历了 `packages/backend/tests`。
**改名之后收尾的那一次全仓 grep 不能省**：
`grep -rn '<旧名>' packages e2e scripts --include='*.ts' --include='*.tsx'`，
剩下的每一条都要能说清「它为什么应该还指着旧名」。

配套自查（一秒，**改名提交必做**）：
`git ls-tree -r --name-only HEAD <目录> | grep <旧名>` —— 有输出就是没删干净。
已经提交但**还没推**的，`git commit --amend -- <完整清单>` 就地补上（回执会从
`create mode` 变成 `rename … (98%)`）。

**第四次（2026-11-08，RFC-470）撞在「删文件」上，形状一样**：删掉 `services/workflow.validator.ts`（RFC-345 起只剩一行
`export *`）时，用例 import 的改指脚本又只遍历了 `packages/backend/tests`；`packages/shared/tests/wrapper-kind-single-source.test.ts`
按路径读它（一条早已空转的锚），CI 的 Lint 腿（shared 用例）与 Windows 的 shared 套件双红——集中验证只跑 backend 的两个引擎，看不见。
删除 / 搬移文件与改名同理：收尾按**路径**全仓 grep（`git grep -n '<旧路径>' -- packages e2e scripts .github`），并把
`packages/shared` / `packages/system-mocks` 的 `bun test` 与 `packages/frontend` 的 `vitest` 算进集中验证——只要它们读后端源码，
就在爆炸半径里。

## zsh 不对未加引号的 `$FILES` 做分词：`git add $FILES` 整串当一个路径（2026-09-04 一天撞两次；**2026-09-07 第四次**）

bash 里 `FILES="a b c"; git add $FILES` 是三个路径，zsh 里是**一个**叫 `a b c` 的路径：
`fatal: pathspec 'a b c' did not match any files`。危险不在报错本身，而在**后面的链**：

```bash
git add $FILES && git commit -- $FILES <<'MSG' … MSG
git fetch origin main; git merge --ff-only origin/main; git push origin main   # ← 照样跑
```

`add` 失败让 `&&` 短路掉了 commit，但 `;` 隔开的 push 照跑——推上去的是**上一笔**。RFC-354 T17
实撞：代码笔 `458801486` 单独上了 main，配套的架构账本笔没提上，主干在一分钟窗口里是架构守卫红。
另一次是 `bunx prettier --check $FILES` 静默成「检查了一个不存在的文件」。

定式：①路径清单写进文件，用 `$(cat list.txt)` 展开（命令替换会分词），或 `xargs`；②add → commit →
push 全程 `&&`，push 前 `git log --oneline -1` 看到自己的 commit 才推；③别指望 `set -o shwordsplit`——
每个 Bash 调用都是新 shell。

### 第六次复发：与第一次一模一样（2026-10-15）

`FILES="…13 个架构产物…"; git add -- $FILES && git commit … -- $FILES`，紧跟
`git fetch …; git merge --ff-only …; git push origin main`——add 失败短路了 commit，`;` 后的 push 照跑，
修复源码笔 `3bbac78ee` 单独上了 main，它的主 CI 只红在规范清单对拍（未投影），一分钟后补推配套 `e4b5adcc5`。
上面的定式本来就够：路径清单写进文件用 `$(cat list.txt)`，或直接把路径写在命令里；push 只接在 `&&` 链的末尾。

### 第五次复发：`set -- $R` 把整串塞进 `$1`，于是**所有 CI 守候都是空转**（2026-09-18）

这次不在 `git add` 上，而在一个后台轮询脚本里——同一个分词坑，换了个壳：

```bash
R=$(gh run list … -q '"\(.databaseId) \(.status) \(.conclusion)"' | head -1)
set -- $R                      # ← zsh：$1 = "35286009346 completed success"，$2 为空
if [ "$2" = "completed" ]; then … break; fi
sleep 45
```

`$2` 恒空 ⇒ 条件永不成立 ⇒ 循环一直轮到 150 次（约 112 分钟）跑满才吐一句 `WATCH_END`。
**危害不是慢，是它看起来在工作**：守候「还在跑」与「CI 还没完」长得一模一样，
而我每次其实都是自己另跑一条 `gh run list` 拿到的结论——**bug 被我的人工查询长期盖住**，
一连起了七八个这样的守候都没发现。用户问「CI 都结束了你的 shell 怎么还卡着」才暴露。

判据：守候进程还在（`ps` 看得到 `sleep 45`），但 `gh run list` 直查已是 `completed`。

定式（任选其一，别再用 `set -- $unquoted`）：

- **根本上别拆串**：只查你要的那一个字段，直接比较——
  `S=$(gh run list … -q '.[] | select(.headSha=="'"$SHA"'") | .status' | head -1); [ "$S" = completed ] && …`
- 真要拆：zsh 的显式分词 `set -- ${=R}`，或 `read -r id status conclusion <<< "$R"`。
- **「加心跳」这条缓解办法按直觉写是无效的**（同日实测，本条自我更正）：后台命令的 stdout
  不是 tty，stdio 走**块缓冲**，几行短心跳根本不会 flush——文件照样 0 字节，
  与「守候卡住」长得一模一样。真要心跳得逐行 flush（`stdbuf -oL` / `print -u1 -r --` 后
  显式 `exec 1>&1` 之类都不可靠），代价高于收益。
- **本仓的结论：这类「轮询到某状态再报」的后台守候，不值得写**。CI 状态本来就是一条
  `gh run list` 直查就有的东西；起一个守候换来的是「多一个会骗人的信号源」——
  它「还在跑」既可能是 CI 没完，也可能是脚本坏了，而两者外观相同。
  需要知道的时候直接查；真要等，用 `Monitor` 那种每行即事件的机制，别自己搓轮询循环。

### 第四次复发的记录，与它说明的事（2026-09-07）

`FILES=$(ls tests/rfc359-w8-*.test.ts | tr '\n' ' '); bun test --isolate $FILES` —— 19 个路径被当成
**一个**过滤串，bun 报「did not match any test files」并把那一串原样打出来。**这条已经在本文件里
记了三次，我照样又撞了**。

值得记的不是这次撞，而是它说明的事：**一份很长的踩坑文档，只有在动手前真的去查才有用**。
同一天我还三次撞进本文件的「架构账本的联动点：动一次代码要同步 8 处」那张表（第 1/2/4 行各一次），
每次都是撞了才回来查表——而表就在那儿。

### 第五次，这次是 `set -- $VAR`，而且它**没有任何报错**（2026-09-16，RFC-359）

前四次都至少炸出一条 `did not match`。这次的形状不报错、**静默失效**：

```bash
RUN=$(gh api ".../actions/runs?head_sha=$SHA" --jq '"\(.id) \(.status) \(.conclusion)"')
set -- $RUN                        # zsh：$1 = "1234 completed success" 整串，$2 是**空的**
if [ "$2" = "completed" ]; then …  # ← 永远不成立
```

我拿这个循环当「推完盯 CI」的后台 watcher，一连起了 5 个。它们**一个都没工作过**：
`$2` 恒为空，条件永不成立，只能靠跑满 200 轮超时退出。而后台任务「没有输出」的样子，
和「还在跑」**长得一模一样**——于是我一直以为在盯着，实际一次通知都不会来。
（真正的 CI 结论是我在前台直接 `gh api` 查出来的，那条路径没有这个 bug，所以结论本身没错。）

危害等级比前四次高：前四次是**吵闹地**失败，这次是**安静地**不工作，
而它守的恰恰是「推红了要立刻知道」这件事。

**定式**：zsh 下别用 `set -- $VAR` 拆字段。要么 `set -- ${=VAR}`（显式分词），要么每个字段单独取：

```bash
ST=$(echo "$LINE" | awk '{print $1}')
CO=$(echo "$LINE" | awk '{print $2}')
```

更普适的一条：**写完一个「条件满足才动作」的循环，先喂它一个已知满足条件的输入验一遍**。
这 5 个 watcher 里任何一个，只要拿一个早已 completed 的 SHA 试跑一次，就会当场暴露。

**可操作的结论**：涉及「多个路径 / 多个文件」的命令，别用变量传，**直接用 glob 让 shell 展开**
（`bun test tests/foo-*.test.ts`、`git add path/a path/b`）。要用变量就写数组
（`files=(...)` + `"${files[@]}"`）或显式 `${=FILES}`。

### 按 exact SHA 查 CI 时**必须同时过滤 workflow**，否则会把计划任务的红当成推送门的红

**2026-09-13 实撞（RFC-359）**：`gh run list --branch main --json headSha,... | select(.headSha==$SHA)`
取第一条，报回 `completed/failure`——查下去那条是 **`postgresql-evidence` 的 `schedule` 运行**
（`on: schedule: cron '30 3 * * 0'`，周日跑；它 checkout 的就是默认分支 HEAD，所以 headSha 与刚推的
提交一模一样）。而同一个 SHA 上的**推送门**（`name: CI`、`event: push`）是另一条记录。

同一个 SHA 上可以有多条 run，来自不同 workflow、不同 event。判据要写全：

```
gh run list --branch main --json headSha,event,name,status,conclusion \
  --jq ".[] | select(.headSha==\"$SHA\" and .event==\"push\" and .name==\"CI\")"
```

**两个后果**：①把别人（或计划任务）的红算到自己头上，白排查；②反过来，如果计划任务恰好绿，
可能把它当成推送门绿而漏看真红。顺带：计划任务的红仍然是**真信号**，只是 owner 不是刚推的那个人——
按它自己的失败用例归属，别静默忽略。

### 第二种形态：`set -- $VAR` 拆不出位置参数，后台轮询会**静默空转到超时**（2026-09-07 实撞，一次挂 4 个）

同一个坑换个身位，危害更隐蔽——不报错，只是判据恒假。写 CI 轮询器时用了这个惯用法：

```bash
RUN=$(gh api "…/runs?head_sha=$SHA" --jq '"\(.id) \(.status) \(.conclusion)"' | head -1)
set -- $RUN; ID=$1; ST=$2; CC=$3      # ← zsh 里 $1 是整串，$2 / $3 是空
if [ "$ST" = "completed" ]; then … exit 0; fi
sleep 60
```

zsh 实测：`set -- $RUN` ⇒ `$1='34078437900 completed success'`、`$2=''`、`$3=''`。于是
`[ "$ST" = "completed" ]` **永远为假**，退出分支一次都不会走，循环跑满 160 轮（≈160 分钟）才吐一句
「TIMED OUT」。四个这样的 watcher 同时挂着，每分钟各打一次 GitHub API，**而它们要等的 run 早就绿了**——
是用户看见「4 个后台 shell」才问出来的。

**为什么比第一种更该防**：第一种会 `fatal: pathspec …` 当场报错；这一种**零输出**，"没有通知" 和
"还在跑" 长得一模一样，正好落在本文件 §Monitor 那条「silence is not success」上。

定式：①zsh 里要分词就写 `${=VAR}`（`set -- ${=RUN}` 实测正确拆成三个）；②更稳的是根本不分词——
让 `--jq` 分三次输出，或直接 `ID=$(… --jq '.id')` 逐个取；③**任何轮询器写完先跑一轮「已知终态」的
干跑**，确认它真的会退出，别等它自己超时；④只等一个结论就别用 `for i in $(seq …)` 手搓，用
Bash `run_in_background` + `until` 条件循环，条件成立进程自然退出。

## ANSI 色码会让「自己拼的 grep 检查」恒不匹配（2026-08-24 一天内踩两次）

工具带色输出时，`[warn]` 实际是 `[\e[33mwarn\e[39m]`、`fixture failed` 实际是 `\e[0m\e[31mfixture failed\e[0m`。于是两类东西会静默失效：

1. **自拼的门禁检查**。`bunx prettier --check "packages/**/*.ts" | grep "^\[warn\]" || echo "format clean"` —— `grep` 恒不匹配，`||` 兜底触发，打印一句「format clean」。**匹配不到 ≠ 没问题**：它和「真的没问题」打印同一句话。定式：**跑仓库自己的脚本并判退出码**（`bun run format:check` / `bun run lint`），不要自己拼管道；非要过滤就先 `sed 's/\x1b\[[0-9;]*m//g'` 剥色。实撞：`b67fb839c` 带着两个未格式化文件上了 main，本地那条自拼检查报「clean」（修复 `35814bd40`）。

   **2026-09-06 又中一次，形态是「文件清单被静默过滤成空」**：用
   `git status --porcelain | sed …` 收集改动路径（仓库相对，如 `packages/backend/src/…`），再用
   `while read f; do [ -f "$f" ] && echo "$f"; done` 过滤掉已删除的文件——但当时 cwd 在
   `packages/backend/`，那些路径**一个都不存在**，清单落成 0 行。后面
   `xargs -0 bunx prettier --write` / `eslint` 收到零个文件、正常退出、什么都不打印，看起来完全干净；
   CI 的 `format:check` 与 `lint --max-warnings 0` 各逮到一处，连推两笔补。
   定式：**收集路径与消费路径必须在同一个 cwd**（一律用仓库根），且清单生成后先
   `wc -l` 断言非空再往下走——`xargs` 对空输入不报错，是这类失误唯一的沉默点。

2. **断言子进程输出的测试**。`console.error('x')` 在 `FORCE_COLOR` 生效时会被裹上 ANSI，子串断言当场碎。Claude Code 会设 `FORCE_COLOR=3` 并传给子进程，于是「本地红、裸终端绿」——典型的「重跑就过了」形状。写测试固件时用 `process.stderr.write(...)` 这类**不上色**的写法。实撞：`test-command-helper.test.ts`（修复 `8d9a24013`）。

顺带：`ps aux | grep -c "[b]un"` 这类自拼判断同理——它数的是恰好匹配的行，进程名一变就静默失真。能用退出码就别数行。

## 画布用例：`boundingBox()` 稳定 ≠ 这个点能被命中（xyflow v12，2026-08-25 实测）

xyflow v12 在节点被 ResizeObserver 测量出来之前，把它渲染成 `visibility: hidden`；而
**`fitView` 会把已经渲染好的节点重新打回未测量态**。本仓的相机控件（`workflow-camera-overview`
等）走的正是 fitView，所以「点一下概览再去量坐标」这条极常见的写法自带一扇窗口。

窗口里两件事同时成立，且方向相反：

- `locator.boundingBox()` **照样返回坐标**——`visibility: hidden` 的元素仍占布局；
- `document.elementFromPoint(x, y)` **会跳过**隐藏元素，Playwright 的可操作性判定同理。

于是「轮询到几何不再变化」的稳定器会 settle 在一个**永远命中不到**的点上，随后的
`mouse.down()` 从空点起手，报出来的却是下游那句「`data-connect-preview` 没变成 `new`」/
「边没连出来」——离病因十万八千里。机器越忙窗口越长，所以它表现为**只在 CI 上间歇红**，
本地怎么跑都绿（实撞：CI run 32756812144 的 macOS 分片，首跑与 retry 各红一次；trace 里
命中那一帧两个节点都是 `visibility: hidden`，此前 60 多帧一直是 `visible`）。

定式两条：

1. **稳定器要同时等「可见」与「几何不动」**，可见性不满足就把稳定计数清零重数——等的是
   「测量完成」，不是「坐标不动了」。`await locator.isVisible()` 已经把 `visibility: hidden`
   与空盒子都算进去了（`visibility` 会继承，祖先隐藏时后代的计算样式也是 hidden，所以查把手
   本身就够，不用去查它的节点祖先）。
2. **命中断言必须报出拦截者**。`expect(hitOk).toBe(true)` 失败时只打印一个 `false`，
   「浮层挡住」与「节点被打回未测量态」在这条信息上完全同形，只能去翻 trace 才分得开。
   照 `e2e/canvas-controls.ts` 的 `clickCanvasControl` 那样，把实际命中的元素描述进断言消息。

范例落在 `e2e/rfc253-script-node.spec.ts` 的 `stableCenter` 与它下面那条命中探针。

**同一族的第二种形状：坐标能命中，但命中的是浮在卡片上面的别人**（RFC-354 T19 / 390px 用例，
2026-09-04，CI run 33795489844 三平台同形）。指针点击先做命中测试，而画布上有两类东西会常态化地压在
卡片中心：①窄视口下右上角的布局面板（`workflow-canvas__layout-panel` 的「Layout selection」按钮）
在 fitView 之后正好盖住第一张卡片；②刚被接线 / 选中的节点保留着浮动工具条（`workflow-canvas__node-actions`，
「Connect next step」等），而 wrapper 体内成员的工具条正压在 wrapper 头部上。症状都是
`locator.click: Timeout` + call log 里 `<button …> from <div class="react-flow__node-toolbar …"> subtree
intercepts pointer events`，本地因视口 / 相机不同往往复现不了。

定式：用例锁的是「连了什么边、检查器列了什么」，不是「这个像素能不能点到」——把选择 / 打开菜单当作
**事件**投递（`locator.dispatchEvent('click')` / `'contextmenu'`），或者走不依赖画布几何的入口
（紧凑 Inspector 的 `inspector-connect-next` → Connection Dialog）。`force: true` 只用来**诊断**是不是遮挡，
不留在最终版。范例：`e2e/workflow-editor.spec.ts` 390px 用例、`e2e/canvas-wrapper-membership.spec.ts`
的 `selectNode`。

## 「写了两行库、回执长得对」≠ 这件事在跑（RFC-309 实测，2026-08-17）

新增一个**发起入口**（把某件已有的工作从新的门开始）时，本仓的实测规律是：照着既有入口
抄「开单」那几行**永远不够**，而缺的部分**不会报错**——回执正确、列表里也看得见，就是不动。
RFC-309 的 `POST /api/code/rounds` 一次踩满三层：

1. **开单 ≠ 起任务**。`openRound` 只写 `code_work_rounds`；原入口在同一口气里还做了
   `noteWorkItemEvent(scheduler-take)` + `startCodeRoundTask` + `attachRoundTask`。
   **判据**：照抄前先 `grep -n "<开单函数>" src` 把**每一个**既有调用点从头读到尾，数清楚
   它后面还跟了几件事；只抄第一件是本仓最高频的「两半正确、中间没接线」。
2. **状态机没有你这个事件**。`scheduler-take` 只接受 `queued`，而新开的工作项是 `idle`——
   原入口靠 `external-signal` 先推一格。借用它就是在说谎（没有任何外部信号），正解是给
   状态机**加一个如实命名的事件**，顺便把「运行中再发一次」定义成拒绝而不是排队。
   加事件的额外好处：穷尽 switch 会逼所有消费者显式处理。
3. **下游要的是「冻结的上游上下文」，你这条路没有**。调度器那支的判据是
   `state.triggerContext !== null`，于是新入口的轮次整支不进、每个阶段拒绝；更隐蔽的是
   两个**写死**的字段（`input: null` / `origin: {kind:'issue', 两个 false}`），让它对着
   一份就躺在轮次里的正文回答「这是引用、我取不到」，并用「请改从平台提交」拒绝一个
   正是从平台提交的请求。**定式**：把 webhook 形状的字段袋抽成中性类型（本仓是
   `CodeContextFields`，`event_type` 可选），两个入口共用；**绝不**为了过类型而伪造一个
   从未发生的托管事件——那个假事件会被下游每一个消费者当真。

配套：**新入口的回执要带「可打开的东西」**（本仓是 `taskId`）。只回 roundId 的回执，在
接线断掉时和接线正常时**长得一模一样**——这正是它值得写进用例的原因（用一个克隆不了的
仓库断言「确实尝试了启动」：拿到仓库类错误 = 接线在，拿到 201 = 断了）。

## 三方合并记「新基线」：记成合并后的本地行，第二次才暴露（RFC-309 实测）

给「从上游更新」写基线时最自然的写法是把合并后的**本地**行整个记为新基线。第一次看起来
完全正确；**第二次**读时，被有意保留的字段基线 = 我方值、上游仍是他方值 ⇒ 判成「上游改了、
我方没改」⇒ 反过来劝你撤销刚保护住的改动。基线是**共同祖先**，只能往上游走；**唯独仍在
冲突的字段保留旧基线**，否则一次合并就把没人裁决过的分歧按上游意见静默了结。版本号同理：
只有冲突清零才推进。另：应用了零个字段的合并要写成**彻底 no-op**（连 `updatedAt` 都不动），
否则下游会因为一次什么都没做的操作集体显示「有更新」。**判据**：任何三方合并都要写一条
「合并 → 再读一次」的用例；只断言合并结果的用例对这个 bug 完全免疫。

## 闭合集合（closed set）扩宽：编译器点出的每一处都要问「这真是同一个问题吗」

RFC-304 往 `ACL_RESOURCE_TYPES` 加两型（能力模板的部门层 / 小组层）时的实测，2026-08-16。

- **先查那个枚举在 SQL 里到底有没有 CHECK**。`resource_grants.resource_type` 在 Drizzle 里标了 `enum`，但迁移里就是裸 `text NOT NULL`——**闭合集合只活在类型系统里，扩它零迁移**。反例是 `tasks` 的 `CHECK`：SQLite 改 CHECK 只能整表重建，同一个 RFC 里为此绕过一次（见 `design/RFC-304-…/plan.md` PR-6 遗留项）。**判据**：`grep -h "CREATE TABLE.*<表名>" -A 20 packages/backend/db/migrations/*.sql`。

- **扩宽后编译器报的每一处，都要先问「这三个问题是不是同一个问题」**。这次报了 12 处，全部是**三个不同问题此前被同一个类型回答**（因为答案恰好相同）：哪些类型有行级 ACL / 哪些能进配置包 / 哪些能被 Intent 会话创建。第一个把它们区分开的类型一到，「恰好相同」就结束了。正解是把它们**命名成三个类型**（`AclResourceType` / `BundleResourceType` / `IntentResourceType`），而不是给新类型补上它根本不支持的机制。

- **其中会藏真缺陷，而且恰恰藏在「更宽」和 `as` 里**。两个实例：
  - `resourcePackage/parse.ts` 用**更宽**的 schema 校验包 manifest 的 root，于是一个声明了不可打包类型为根的包**能解析通过**，到下游才带着更差的报错失败；
  - `cli/package.ts` 写的是 `flags.get('type') as AclResourceType`，随后那次 `includes` 检查早已被断言废掉——**对用户输入做断言，等于把随后的校验变成装饰**。改成在类型化清单上 `find`，真正收窄。
    两者在两个集合还相等时**都不可见**，与「union 少一支」同形：不是错，是**够不着**。

- **权限点与路由必须同批落地——这是结构性的，不是约定**。RFC-247 的启动自检会遍历 `ROUTE_BACKED_POINTS`，任何没有 `RouteMeta` 引用的点位让 daemon **拒绝启动**。这次先加了 8 个点、路由还没写，于是**全仓 20 条测试失败全是这一条拒绝**（凡是 `createApp` 的用例都挂）——症状离原因很远，但只要想到「刚加过点位」就一步到位。反向同理：删路由不删点位一样起不来。

- **`bun test $(cat files.txt)` 在文件清单为空时不是「什么都不跑」，而是跑整个 backend 套件——且不带
  `--isolate`**（RFC-354 PR-1 实撞，2026-09-03）：`ls` 的 glob 有一个不匹配就整条命令退出、清单文件是空的，
  `bun test` 拿到零个参数等于「全部」，700 多个文件在**同一进程**里跑：HTTP 路由类用例成片红（`declared operation
has no mounted binding` 之类其实是并发 session 的在制品），跑了 20 分钟还在吃 CPU。定式：先 `wc -l` 看一眼清单
  再跑；聚焦跑就把文件名直接写进命令，别经过 `$(cat …)`。

## 为某个写入次序加的条件，次序改掉之后要一起拿掉：留着会变成误伤（2026-12-31，RFC-092 §1.2b）

- RFC-092（2026-06）给调度加过一个条件：节点还有没答完的反问，给它写好的那次执行先不开始。它防的是旧写法“先写执行、后写答案”中间的一瞬间，当时写明了答案一落库、下一趟就放行。
- 后来两件事都变了：答案改成先存好、再写执行；一轮可以先答一部分、先下发（RFC-128）。“没答完”从一瞬间变成没有期限，条件却还在，任务就误报失败（“scheduler stalled”）。半年里没有用例看得出来：照着这个条件写的用例一直是绿的，它们证明的是条件在，不是条件还有用。
- **怎样避免**：改写入次序的那一笔里，搜一遍旧次序的名字（函数名、RFC 的小节号），把防着它的条件连同用例逐条定去留；写这种条件时，把防的是谁的哪一步写进注释，别人才搜得到。

## 本机 bun 低于 `package.json` 的 `engines.bun` 会伪造出「产品 bug」（RFC-349 实测，2026-09-02）

`package.json` 写着 `"bun": ">=1.4.0"`，CI 四条 workflow 也都 `bun-version: '1.4.0'`；本机
若停在 1.3.13，跑出来的红**可能根本不存在于 CI**。实撞：RFC-349 的外置 PostgreSQL 取证跑
在本机稳定出 44 次 `SET TRANSACTION ISOLATION LEVEL must be called before any query`，
按 daemon 日志一路查到「连接被 `reserve()` 交出来时还没干净」，最后用一段**不依赖本仓的
20 行 Bun.SQL 复现**定死：同一段代码在 1.3.13 上 144 次失败 / 42k 次迭代，在 1.4.0 上
**0 次**。是 Bun 的连接池 bug，1.4.0 已修。

- 排查任何「只在本机复现」的运行时怪象前，先 `bun --version` 对一眼 `engines.bun`。
- 不确定时把可疑行为剥成**不 import 本仓任何东西**的最小脚本，再拿两个 bun 版本各跑一遍；
  下载一个临时 bun 到 scratchpad 就行（`https://github.com/oven-sh/bun/releases/download/
bun-v<ver>/bun-darwin-aarch64.zip`），不必动本机工具链。
- 编译产物同理：`bun run build:binary:e2e` 用的是**当前** bun，本机版本不对 = 你测的不是
  CI 会跑的那个二进制。

**第二次（2026-10-29）：`bun dev` 直接起不来。** `engines.bun` 已是 `>=1.4.3`，本机默认 bun
仍是 1.3.13。开发后端停在启动步骤 `transport-projections`，报 `SQLiteError: cannot rollback -
no transaction is active`，前面是约 4000 条嵌套的 `[db-slow] SELECT first_live_write_at …`。
根因是 Bun 1.3.x 的 `Database.query()` 内部调用实例上的 `this.prepare`（1.4.3 不会，两版各跑一段
不 import 本仓的探针即可确认）：RFC-395 的写入栅栏（`sqliteGenerationFence.ts`）读标记的那条查询
经它自己的读包装器回到 `observeCommit()`，递归到栈溢出；溢出发生在 COMMIT 之后，catch 里的
`ROLLBACK` 再把真错误换成「没有事务」。10-26 栅栏落地前，1.3.13 只是碰巧还能跑。

- 现在 `scripts/dev.ts` 启动前对照 `engines.bun`，不满足就拒绝并写明版本；它拉起的包脚本把启动器
  所在目录放在 PATH 最前，脚本里的 `bun` 与启动器是同一个。栅栏改为先清标记再读、提交后的观察不进
  回滚路径、事务已经结束时不再 ROLLBACK。
- **只换二进制不够**：`/path/to/bun-1.4.3 run <脚本>` 时，`package.json` 脚本里的 `bun` 仍按 PATH
  解析（实测落回 1.3.13）。绕开 `scripts/dev.ts`、直接在 `packages/*` 下 `bun run dev` 时，要让正确
  版本排在 PATH 最前。
- 在 `Database` 的 `prepare` / `query` 上叠包装器时，别假设二者互不调用：包装器的行为要在 1.3 与
  1.4 两种形态下都成立（回归用例 `sqlite-generation-fence-reentry.test.ts` 把 1.3 的形态模拟出来）。

## 临时探针在工作树里时不要跑 census（RFC-349 实测，2026-09-02）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`scripts/architecture-census.ts` 扫的是**工作树**，不是 HEAD。带着临时 `console.log` 探针
跑一次 census，写出的 `sourceDigest` 就绑在探针版源码上；把探针删掉再提交，committed 的
`architecture/*.json` 与 committed 源码对不上，RFC-294 N1b「seven canonical manifests are
exact generated projections」在 CI 上红，而本地（探针还在时）是绿的。顺序固定为：
**先把所有临时改动去干净 → 再跑 census → 再提交**。

同一段还有一条：**census 的生成物不要进 `prettier --write` 批处理**。它们必须与生成器逐字
相等，被 prettier 重排一次就红（实撞的是 `design/RFC-294-…/status.md`，A2 投影守卫）。

再一条（2026-09-06 实撞）：**重采账本必须是这一推的最后一笔**。`architecture:write --snapshot-sha HEAD`
会把 provenance 钉在当时的 HEAD，并按当时的源码算摘要；此后**再落任何一笔源码提交**（哪怕只是
prettier 换行或删一个未用 import），N1b 的「生成投影逐字相等」就会在 CI 上红。顺序固定为：
源码提交 → 重采 → 账本提交 → 推；中途若被 CI 逼着补一笔源码修复，**补完要再重采一次**。

## `git checkout -- architecture/` 会静默吃掉别人手写的账本条目（2026-09-03 实撞）

> 历史（RFC-376 起不再适用）：仅本节涉及 ledger-baselines、census 或 provenance 的部分；其余主题守卫与协作规则继续适用。

`architecture/ledger-baselines.json` 里**手写条目与生成产物混在同一份 JSON**：`rfc294-*` 那批由
`architecture:write` 投影出来，但新账本入网的条目（`id` / `file` / `symbol` / `baseline` / `why`）
是人手加的，生成器不会替你重建。于是「我只是想把自己上一轮的产物回退掉」这个动作——

```
git checkout -- architecture/          # ← 连同别人刚手写的条目一起没了
```

——会把并发 session 刚加进去的条目一并抹掉，而且**当场看不出来**：`architecture:write` 照常成功，
只有 RFC-317 T72（「tests / scripts 下的账本形状常量，要么入基线、要么在具名豁免表里」）在下一次
跑全量守卫时才报出来，报的还是**对方那个文件**的名字，很容易被误判成对方的问题。

做法：

1. **共享账本目录不要整目录 `git checkout --`**。要丢弃自己的产物，直接重跑 `bun run architecture:write`
   覆盖即可——生成部分本来就是可复算的，手写部分会被保留。
2. 真要回退，先 `git diff -- architecture/ledger-baselines.json` 看一眼有没有不是自己加的 `id`。
3. 新账本条目的**位置有语义**：`projectGovernanceArtifacts` 是「先按原序输出非 N1 条目、再把全部
   `rfc294-*` 追加到末尾」，所以新条目必须插在第一个 `rfc294-*` **之前**；append 到文件末尾会让
   N1b 的「RFC-317 subset ledgers project into canonical truth」红，而报错信息不会告诉你是顺序问题。

## 移动源文件后，**拼接出来的路径断言** grep 不到（RFC-352 T6 实撞，2026-09-03）

移完文件当然要全树 grep 旧路径。但守卫里的路径不一定是字面量：

```ts
// rfc254-no-unref-deadline-guard.test.ts —— 哨兵，证明 walk 真走到了源码树
expect(files.some((f) => f.endsWith(join('services', 'memoryDistiller.ts')))).toBe(true)
```

`grep -rn "services/memoryDistiller"` **搜不到这一行**，因为源码里根本没有那个字符串——它是
`join()` 在运行时拼出来的。于是本地全绿、CI 上 backend shard 红在一条与改动看似无关的守卫上
（「the scan reaches the source tree」），而且报错只说 `Expected: true / Received: false`，
不提哪个文件。

移动/重命名源文件后至少扫这三种形态：

```bash
old=memoryDistiller
grep -rn "services/$old" packages e2e scripts tests .github architecture   # ① 字面量路径 / import（含 architecture/ 账本）
grep -rn "'services', '$old" packages e2e scripts tests     # ② join('services', 'x.ts') 拼接
grep -rn "\b$old\b" packages/backend/tests                   # ③ 只提文件名、不带目录的断言
```

仓库根的 `tests/`（`tests/perf/run.ts`，主 CI「Perf microbenchmark gate」）按相对路径直取后端源码，也要在搜索范围里——RFC-458 第一次推送
漏了它，perf 门报 `Cannot find module …/services/envelope`（2026-11-06）。

`architecture/` 也要在搜索范围里（RFC-463，2026-11-07）：`commons-manifest.json` 的公共内核 `files` 有存在性断言
（`rfc317-architecture-ledgers`，会红）。清点消费方的 grep 也不要接 `| head`：RFC-463 清点 `EMPTY_RUNTIME_PROFILE` 时 `head` 截掉了
opencode 集成用例（`packages/backend/tests/integration-opencode/`，只在 integration-opencode workflow 里跑，本地全量与主 CI 的后端分片都
不跑它），靠 backend `tsc` 才报出。

搬目录时还要扫**按后缀认文件**的写法（RFC-492，2026-11-13）：`scripts/release-upgrade/registry.ts` 在每个 tag 的全部文件里按
`endsWith('/runtime/opencode/util.ts')` 找 OpenCode 探测，找不到就拒绝登记。路径里只剩 `runtime/opencode/util.ts` 一段，①～③ 都扫不到；
一族迁到 `drivers/opencode/` 后，下一次发布后的 `--write` 会停在「inspect the new runtime probe layout」。目录整体搬家后按旧目录的**尾段**
再搜一遍（`grep -rn "runtime/opencode" scripts .github`），连带看 `endsWith(` / `includes(` 的判定；这类布局表要追加新布局，不要改掉旧的
（已登记的旧 tag 仍按旧布局认）。

`design/` 也不能当历史记录整个排除（RFC-492，2026-11-13）：已完工 RFC 文档里指向源码的 **markdown 链接**（`[…](../../packages/…)`）由主 CI
的「Markdown link check (design/)」逐条检查，文件搬走就红。RFC-492 扫旧路径时排除了 `design/`，`RFC-370 evidence.md` 一条指向
`services/runtime/types.ts` 的链接漏网，实现提交的这一格随之红。搬文件后按链接语法扫一遍
（`grep -rnE "\]\([^)]*<旧路径>" design docs`），改指新位置；正文与代码块里的旧路径属于历史记录，照旧不改。

②③ 正是本次漏掉的两类。同类高危文件：任何「语料非空 / 扫描确实覆盖到源码」的哨兵断言——
它们**故意**点名一个具体文件来证明扫描没扫空，因此每次文件搬家都会踩。

**grep 之外再加一道自动兜底（RFC-412 实撞，2026-11-01）**：移动 / 删除源文件的 RFC，集中验证集里必须有
`packages/backend/tests/test-suite-policy.test.ts`。它静态解析每个测试按路径读取的源文件、以及 workflow 与
`scripts/` 里的字面仓库路径，「every source path a test reads at module scope still exists」与「every literal
repository path in workflows and scripts still exists」两条会直接点名残留的旧路径。RFC-412 删除
`services/execution/taskMechanicsState.ts` 时漏掉了 `rfc187-zero-delta-done` 的
`resolve(…, 'services', 'execution', 'taskMechanicsState.ts')`（文件名不含 scheduler，也不在按主题挑的验证集里），
CI 上一格 ENOENT、一格正是这条策略用例；RFC-413 落地前本地跑这条就当场点出了还没改的 rfc287-t9 与 Windows workflow 路径。

**搬目录时，按路径段拼出的读取与按路径认的规则都要另搜（RFC-644，2026-12-05）**：
- 文本搜 `mcp/tools` 搜不到 `resolve(SRC, 'mcp', 'tools.ts')` 这类按段拼的路径（rfc305 漏过一处）。还要按段再搜一遍 `'mcp', '`。
- 按路径认传输层的规则（`.dependency-cruiser.cjs` 的 `no-transport-to-db`、架构报告的 `transport-to-db`、rfc349 的 `isBusinessOrTransport`、rfc420 / rfc421 的禁止目标）在目录搬走后不会红，只会静默不再覆盖它。要把新路径加进这些规则的射程。
- 原目录清空后，按目录 walk 再断言文件数下限的用例会落到下限以下。让它改扫新目录，不要只给 walk 加容错。

**改写 CI 共享批池里用例的 import 时，要保持传递纯（RFC-643 设计门查出，2026-12-05）**：`scripts/ci/backend-shared-pool.ts` 的 `SHARED_BATCH_POOL_FILES` 里的用例在同一进程批跑，`rfc629-ci-optimization-invariants` 的 RFC-631 纯度检查要求它们的 import 传递闭包不碰 `platform/persistence/sqlite/databaseClient`（`bun:sqlite`、`chmodSync`）。迁移时让这类用例从纯的叶子文件取函数（shared、模块的 domain），不要取模块根（composition 会把装配连同数据库一起拉进来）。动手前先查要改的用例在不在池里。

**用例里调进程级的改写函数也会让文件出批池（RFC-714 实撞，2026-12-17）**：给 `rfc714-rollback-standby.test.ts` 补了一条用 `setLoggerStdoutWriterForTest` 截日志的用例，
`rfc629-ci-optimization-invariants` 的池同步检查随即红（`banned-call:setLoggerStdoutWriterForTest`）——这类调用改的是整个进程的状态，同进程批跑的文件会互相串。
改完用例跑 `bun run sync:backend-pool`，让分析器把文件挪出批池（差异只该是这一个文件），并把同步后的 `scripts/ci/backend-shared-pool.ts` 一起提交。

**退役一个被广泛 import 的类型或函数时，几类锁按名字或原文认它（RFC-642，2026-12-05）**：
- 名字型启发式按名字认：`rfc294Gates.ts` 的 `SENSITIVE_TYPE` 认 `…Actor`，换成 `…Snapshot` 会让能力伪造检查静默失效。RFC-642 因此让各 context 的端口别名保留 `Actor` 这个名字。
- 先查同名的私有声明：development-automation 早有四个 `type Actor = DirectAuthenticatedAuthority`（意思不同），“只有某处声明这个名字”的新判据要把它们逐个钉死。
- 子串扫描（如 rfc347 的 `callPaths`）也会扫到定义文件，清单要连定义文件一起列。
- codemod 改写的调用经 prettier 可能断行，按一行原文认调用的文本锁要先折叠空白，或改在语法树上判定。
- 改名前先用全量用例在内存或临时副本里模拟一遍（设计门这样做，查出了约 20 条“绑定只取本模块”的锁）。

**搬路由文件后，发布注册表的能力探测按模板路径读旧文件（RFC-641 查出 RFC-639 的遗漏，2026-12-04）**：`scripts/release-upgrade/registry.ts` 用
`packages/backend/src/routes/${name}.ts` 这种模板路径读路由文件判断版本能力，按旧路径字面量 grep 搜不到；它按每个 tag 的源码读，旧 tag 里旧路径都在，
`test-suite-policy` 的字面路径检查也看不出。RFC-639 把认证路由迁走后，`auth` / `profile` 两项会把下一个版本记成 token、无 profile。搬路由时按
端点（`'/api/auth/login'` 这类）再搜一遍 `scripts/release-upgrade/`，给探测加上经 HTTP 面的兜底（`registers(...)`），并在
`rfc578-release-registry-http-surface` 的清单里补端点。

**用脚本批量改写 import 时，字符串里的 import 也会被改（RFC-639，2026-12-04）**：按正则改说明符会连带改掉测试里**放在字符串或模板字面量里**的
import 语句。这些语句有的是喂给判据的伪造源码（`rfc506` 的负对照），有的是源码锁期望的原文（`auth-session` 的 Bearer 读点锁）。前者被改后
负对照的期望不再成立，后者被拆成两行后连语法都坏了。改写后先查 diff 里带引号的 import（`git diff -U0 tests | grep -E "^[-+].*['\"\`]import .* from "`），
逐条判断该改还是该还原；更好的做法是在语法树上取说明符改写（`ts.preProcessFile` 或 AST），字面量内容天然不碰。另：仓根 `docs/*.md` 不在
`format:check` 的范围里，现存内容也不全是 prettier 形态，别对它们跑 `prettier --write`，会顺手改掉别人的行（本次改到 `dev-gotchas.md` 一处转义反引号）。

## 把文件搬进 `modules/` 会让它第一次进架构守卫的扫描面（RFC-355 T7 实撞，2026-09-04）

搬家的另一半风险与上一条相反：不是断言找不到文件，而是**文件第一次被某个扫描器看见**。
本仓多条守卫的语料就是 `packages/backend/src/modules/**`——`services/` 里的同一段代码它们
一眼都不看。于是一次纯平移（`git mv`，内容一字未改）会让存量写法当场变成「新增违规」：

- 实撞：`services/intent/dispatcher.ts` 里一句既有的 `admitted.actor as unknown as Actor`，
  迁进 `modules/intent/application/` 后被能力伪造守卫判为
  `casts/rewraps Actor outside owner factory`，CI 的 backend shard 2/4 双 OS 红。

**跑守卫时别只跑 `tests/architecture/`**——本仓的架构守卫有一半在 `tests/` 根下，靠文件名
识别（与 `census.ts` 的 `GUARD_FILE_NAME_PATTERN` 同一套词）。搬动 `modules/` 下的文件后至少跑：

```bash
cd packages/backend
bun test $(ls tests/*.test.ts | grep -E "architecture|boundary|ratchet|lock|guard|invariants|preflight|callsite|extinction|interlock") tests/architecture/
```

（`tests/rfc294-architecture-preflight.test.ts` 就在根下，**不在** `tests/architecture/`。）

处置上优先「把违规的形状改对」而不是入账：上面那处的正解是让收窄回到 `Actor` 的 owner 侧
（`auth/session.ts` 出一个 `actorOfDirectAuthority`），顺带把 `resolveActor` 里同形状的
第二份 cast 也收成一份——债本来就该消失，而不是换个账本继续记。

## 对 CI 不检查的共享 md 跑 `prettier --write`，会把别人的行全变成 diff（2026-09-03 实撞）

CI 的 `format:check` 只覆盖 `packages/**/*.{ts,tsx,json,md}` 加 `format:check:repo-ui` 那张**点名清单**
（`package.json:17-18`）——`design/**`、`STATE.md`、`docs/**`、`scripts/depcheck.ts` **都不在覆盖面内**，
所以仓里本来就存在没被 prettier 格式化过的共享 md（实测 `design/RFC-294-…/review-2026-08-30.md` 在 HEAD
上就不是 prettier 干净的）。在这类文件上顺手跑 `prettier --write`，它会把**整张 markdown 表按新的最大列宽
重排**：只加了一行，`design/RFC-294-…/plan.md` 的 §3.2 表就多出 19 行「别人那些行被重新 padding」的删改，
在多人共享工作树上这既违反「只提交自己改过的行」，也让 reviewer 无法一眼看出真实改动。

判据与做法：

1. **动共享 md 前先问「CI 查不查它」**：不查就**不要**跑 `prettier --write`，手工对齐既有风格即可。
2. 真要保持 prettier 干净（比如该文件在 HEAD 上本来就是干净的），**让自己新增的表格行不超过现有最宽的那一格**
   ——列宽不变，prettier 就只碰你自己那行。实测把新增行压短之后，diff 从「42 增 19 删」变成「26 增 0 删」。
3. 提交前 `git diff --stat` 看一眼：**纯新增的文档批不该出现删除行**，出现了基本就是格式重排。
4. markdown 表格单元格里出现 `|`（例如把三个路径缩写成 `a|b|c`），prettier 会把它当列分隔符、把那一行撑成
   多列并顺手改坏整张表的分隔行。表格里写路径就分开写，别用 `|` 缩写。
5. **比重排更糟的是它会改坏正文**（2026-09-06 在 `STATE.md` 实撞）：这类文件里大量出现「反引号外的下划线 /
   星号」——`node_runs`、`legacy/skill*`、`employee_*`、正则里的 `%` / `_`。prettier 按 markdown 强调语法
   解释它们，于是 `node_runs 铸造` 被写成 `node*runs 铸造`、`legacy/skill*` 被写成 `legacy/skill\*`；
   引用块（`>` 开头）里跨行的长句还会**丢掉行首的 `>`**，把一段引用劈成引用 + 正文两截。一次
   `prettier --write STATE.md` 产出 18 行改动，其中只有 3 行是我自己的，其余全是这类损坏。
   **CI 不查 ⇒ 这些损坏没有任何守卫会报**，只能靠不跑。已经跑了就 `git checkout -- <file>` 整份还原、
   再用脚本重放自己那几处编辑（不要试图手工挑拣 diff）。

## 数据库驱动错误的分类器必须沿 `cause` 链、按结构化字段判——Bun.SQL 的 SQLSTATE 在 `errno`（2026-09-04 两次实撞）

同一根因在一天里咬了两次，形态不同：

- **PostgreSQL（Bun.SQL）**：错误对象是 `PostgresError{ code:'ERR_POSTGRES_SERVER_ERROR', errno:'23505',
constraint:'…', detail, table, … }`——**SQLSTATE 在 `errno`，`code` 恒为那个 ERR\_ 常量**（真库实测
  逐字如此，经 drizzle 的 `db.run` 不再多包一层）。本仓在 `db/postgresqlSerializationRetry.ts` 早已按
  errno 修好 40001，而当时的 `resource-catalog/infrastructure/postgresql/repositorySupport.ts`（已删）的
  `isPostgresqlUniqueViolation` 仍只看 `code === '23505'` ⇒ **在真 PostgreSQL 上恒 false**，11 个 PG
  资源目录适配器经它判 409 的路径全部退化成 500 `internal-error`（对账 F-I-13，`b11723e42` 修）。
  **同一类陷阱修过一次仍漏一处**——因为判据散在两个文件里，没有收成一份。
- **SQLite（bun:sqlite 经 drizzle）**：外层是 `DrizzleError{ message:'Failed to run the query …' }`，
  真正的 `SQLiteError{ code:'SQLITE_CONSTRAINT_UNIQUE', errno:2067, message:'UNIQUE constraint failed: t.name' }`
  在 **`cause`** 里。一个只读第一层 message 的正则分类器（`/UNIQUE constraint failed/`）**永远看不到
  它**——RFC-359 能力矩阵第一版就是这么写的，变异验证时才暴露。

**判据**：

1. 错误分类器**沿 `cause` 链逐层看**（drizzle / 调用方各会包一层），不要只读顶层；
2. **按结构化字段判**（PG 看 `errno` 的 SQLSTATE，SQLite 看 `code` 的 `SQLITE_*`），message 正则只作兜底；
3. 同一判据**只写一份**——现在收在 `platform/persistence/capabilities.ts` 的 `classifyError` /
   `postgresqlUniqueViolationConstraint`，新代码不要再各自 `error.code === …`；
4. 写或审任何错误分类器，先在**真引擎**上把错误 `console.log` 出形状再写判据——这条和上面 Bun `fetch`
   那条是同一课（脚本化 runtime 给不出真实错误对象，它只会返回你预设的行）。
5. **把失败写进行、文件或日志时也一样**（2026-12-22 实测）：直接取 `error.code` / `error.message`，PostgreSQL 上留下的是 `Error` 和那条语句，
   SQLite 上却是数据库自己的代码与原因（只有裸 SQL 的 `db.run(sql…)` 也被包）——同一处故障，两个引擎一个能查、一个不能。记录用 `recordedFailure(error, 兜底代码)`
   （`platform/persistence/queryErrorCause.ts`），只要代码时用 `errorCodeOf`（`platform/errors/errorCode.ts`，应用层可用）。

## SQLite 会自己回滚整笔事务：发 `ROLLBACK` 之前先看事务还在不在（2026-12-22 实撞）

库写满（`SQLITE_FULL`）、`RAISE(ROLLBACK)` 这类失败，SQLite 当场就回滚了整笔事务。再发 `ROLLBACK` 会报 `cannot rollback - no transaction is active`，
真正的原因被它盖掉：调用方、日志与死信都看不到“磁盘满”，升级时重建一张大表写满了盘，报的也是这句。
反过来，没提交成的 `COMMIT`（BUSY、延迟外键）**不会**结束事务，不收掉它，之后每一次 `BEGIN` 都失败，直到进程重启。

- **做法**：`COMMIT` 也放进 `try`；失败时先看 `database.inTransaction` 再回滚。原生连接上用 `rollbackOpenTransaction`（`platform/persistence/nativeTransaction.ts`），业务代码一律走会话。
- **写用例时要挑对语句**（实测，Bun 1.4.3）：又写多行、又可能自己失败的语句（目标列有 `NOT NULL` / `UNIQUE`、带函数、`create index`）写满时只撤自己，事务还开着；其余的——单行的写、
  `insert into 新表 select 列 from 旧表`——整笔回滚。用前一种写的“库写满”用例，在有缺陷的代码上照样通过。
  封顶用 `vacuum; pragma max_page_count = 1`：模板库里有几百个空闲页，不先收掉就写得下。

## Bun `rmSync` 在只读目录上给的 errno 因平台而异，按码白名单分流必漏（2026-09-02 实测）

`rmSync(dir, { recursive: true, force: true })` 删不动一棵含 `0o500`（`dr-x------`）目录的树
——unlink 一个文件要的是**父目录**的写位，不是文件自己的。它报出来的错有两点误导人：

- **路径永远是你传进去的顶层**（`rm '.../opencode-stores'`），不是真正卡住的那一层，日志里
  看不出是哪个子目录挡的；
- **errno 因平台 / 版本而异**：本机 macOS（Bun 1.3.13）报 `EACCES`（unlink 当场被父目录拒），
  CI 的 macos-latest runner 报 `ENOTEMPTY`（unlink 被拒 → 文件还在 → 随后的 rmdir 落空）。
  实撞：`cleanupRetiredStores` 按 `EACCES` / `EPERM` 分流去补写位重试，本机全绿、CI backend
  shard 1（macOS）当场红。

**判据用事实、不要用 errno**：先做补救动作（这里是给树里的目录补 owner 写位），按「补到了
几个」决定是重试还是把原错误原样抛出去。凡是「同一件事在不同平台给不同码」的场合（rmdir 的
`ENOTEMPTY` / `EEXIST` 是 POSIX 明文允许二选一的），错误码白名单都是错的形状。

## `allowGrowth` 是**一次性**的：加它的下一个 commit 必须删掉它（RFC-359 实撞，2026-09-16）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`architecture/ledger-baselines.json` 的条目可以带 `allowGrowth: { why }`，授权**这一次**上涨。
它的失效条件不是「过一段时间」，而是：**下一个没让这份账本继续上涨的 commit**，
`rfc317-ledger-highwater` 就判它过期并红——原话「留着等于给这份账本发了长期上涨许可」。

于是有一个很容易踩的节奏问题：

```
commit A：某处真的涨了 → 加 allowGrowth → 绿
commit B：随便做点别的（哪怕只是修个超时、改个文档）→ A 的 allowGrowth 过期 → **红**
```

**B 不需要和账本有任何关系**，只要它没让那份账本继续涨就会红。本轮实撞两次：
一次是 §5gz 挂的两条在 §5hb 到期（那次我预料到了，顺手清掉），
一次是 §5hb 挂的那条在下一个「修超时」的 commit 上到期（那次没想起来，**把 main 推红了**）。

**定式**：加过 `allowGrowth` 之后，把「下一个 commit 要删它」当成待办挂住；
更省事的做法是**在同一个 commit 里就把涨的那件事做完**，别让 `allowGrowth` 跨 commit 存活。
push 之前想一句：「上一个 commit 有没有留 allowGrowth？」——有就先删。

## 架构账本的联动点：动一次代码要同步 8 处（RFC-329 实测，2026-08-26 连推红六轮）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

一次 PR 里加了**一个守卫文件 + 一条账本条目**，主干连红四轮，每轮暴露一个此前不知道的
联动点。四轮全部是同一类失败：**改了 X 就必须同步 Y，而 Y 只有 CI 会告诉你**。

按撞到的顺序列全（新增守卫 / 账本 / 路由、**以及任何改了行数的编辑**，逐条过一遍，别等 CI）：

| #   | 改了什么                                                                                 | 必须同步                                                                          | 不同步的表现                                                                                                                                                                                                                                                                                                                                                                                      |
| --- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 新 RFC 同时有 AC 列表和证据表                                                            | `tests/rfc-index-status-drift.test.ts` 的 `AC_EVIDENCE_GAP`                       | 「AC 证据索引的缺口逐字相等」红。**缺口为 0 也必须登记**——它按「measured 与台账逐字相等」判定，漏登记 = 台账少一个键                                                                                                                                                                                                                                                                              |
| 2   | 新增守卫测试文件                                                                         | `architecture/guard-manifest.json` 的 `guards[]`                                  | 「清单与磁盘逐条相等」红。字段值不是随便填：`assertsAbsence` / `negativeFixture` / `corpusScanner` 都由 `census.ts` 从源码**检测**出来，账本要与检测结果相等；`keep` 由写守卫的人填（RFC-735）                                                                                                                                                                                                                                      |
| 3   | 新增/修改任何 `.ts` 源码                                                                 | 全部 12 份 `architecture/*.json` 的 `sourceDigest`                                | RFC-294 N1b「seven canonical manifests are exact generated projections」红。这是**全局**digest（`allUnits` 路径+内容），12 处共用一个值                                                                                                                                                                                                                                                           |
| 4   | 改了 `architecture/{commons-manifest,commons-debt,guard-manifest,ledger-baselines}.json` | 这四份的 `provenance`                                                             | RFC-294 N1a「carries content-addressed provenance reachable from HEAD」红。**一笔提交即可**（2026-08-30 review §A3 起）：`contentDigest` 必须等于当前 payload 的 digest，`currentSnapshotSha` 必须是 HEAD 历史上可达的 40 位 SHA（语义是「生成器对照的已提交祖先」，直接用 `--snapshot-sha HEAD`）；此前「`git show <sha>:<path>` 与当前文件 byte-equal、内容先落一笔再回填 sha」的两笔协议已作废 |
| 5   | 往 `ledger-baselines.json` 加条目                                                        | 条目**位置**                                                                      | N1b 红。`projectGovernanceArtifacts` 投影成「非-N1-spec（原序）+ `n1LedgerSpecs`（末尾）」，而 `toEqual` 对数组顺序敏感。append 到最末尾会落在四条 `rfc294-*` spec 之后                                                                                                                                                                                                                           |
| 6   | 改了任何生产 `.ts` 文件                                                                  | `architecture/module-symbol-owners.json` 里**该文件每个符号**的 `signatureDigest` | N1b 红。改一个函数体就会让 `$file` 与它所在的那几个 top-level 符号的签名全变                                                                                                                                                                                                                                                                                                                      |
| 7   | **新增一条路由**（`registerRoute`）                                                      | `packages/backend/tests/contracts/registry.ts` 的 `ENDPOINTS`                     | RFC-317 T52「运行期预言」红。RFC-329 PR-B 实撞：加了 `GET /api/workgroup-tasks/pending` 忘了登记，backend shard 2/4 双 OS 红                                                                                                                                                                                                                                          |
| 8   | **任何让文件行数变化的改动**（含**纯加注释**）                                           | `architecture/background-jobs.json` 的 `ambientWiringEntries`                     | N1b 红。ambient wiring 把每个 `registerRoute` 记成 `...#registerRoute:<line>`，行号进 id。RFC-329 PR-B 实撞：给一条路由加 7 行注释，后面每条的行号全挪                                                                                                                                                                                                                                            |

### `bun run architecture:write` 在多人共享工作树上**不能跑**

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

它读**磁盘**，不是 HEAD。本仓常态是工作树里躺着别人未提交的生产代码，于是跑一次它就会：

- 把别人的在制品写进共享清单——RFC-329 实测一次生成里 89 条内容有变的条目**83 条属于并发
  session**，另有 223 条是他们的新增文件；
- 把别人引起的 baseline **上涨**写进 `ledger-baselines.json`（实测 842→870、859→928、
  17083→…）。账本只许降，涨要写 `allowGrowth` 并点名 RFC——替别人涨等于帮他们绕过高水位。
- **退许可笔要先手删 `allowGrowth` 再重采**（2026-09-04 实撞）：`architecture:write` 会把账本里已有的
  `allowGrowth` 键**原样保留**，在上涨笔的导出树里直接重采得到的产物仍带着许可，提交上去就是一条
  「本 commit 未涨、allowGrowth 应删除」的红。正确顺序：导出树里先删掉三处 `allowGrowth`、
  `prettier --write`，再 `architecture:write --snapshot-sha <上涨笔 sha>`，拷回提交。
- **「只有 provenance 行变了」也必须提交重采产物**（2026-09-04 实撞，RFC-354 意图教学两句改动）：判断
  「要不要提交重采」时若把 `sourceDigest` / `currentSnapshotSha` / `contentDigest` 从 diff 里排除掉再看
  「有没有变化」，会把**任何** src 改动误判成「无需重采」——`sourceDigest` 本身就是 N1b「精确生成投影」
  比对的内容，CI 在干净 checkout 上重采一定和你提交的不同。判据只有一条：`bun run architecture:write
--snapshot-sha <tip>` 之后 `git status architecture/` 非空就提交，别自己挑行。
- **任何新增顶层符号都算涨**（2026-09-04 实测）：`rfc294-module-symbol-owners` 数的是文件里的全部
  顶层声明，**未 `export` 的本地 `interface` / `type` 也计**——给收红补一个 5 字段的本地 report 类型
  就让账本 +1、被迫走两笔 allowGrowth。一次性的小类型优先内联到参数位，另一处用
  `Parameters<typeof fn>[0]` 派生，不新开符号。

**先把污染面收窄**（2026-09-02 源码对账）：真正会被工作树脏文件影响的只有
`packages/{backend,shared,frontend}/src/**/*.{c,m}ts{,x}`（`census.ts` 的 `walkTsFiles` /
`packageSrcUnits`）、`sourceDigest` 额外吃的 `.dependency-cruiser.cjs` 与 `scripts/depcheck.ts`，
外加 `packages/backend/tests/architecture/rfc294-canonical-manifests.test.ts`——只有它被
`upsertCanonicalGuard` 从磁盘现采。四份 governance
artifact 的其余部分是**已提交种子 + 投影**（`readSeedJson`）。也就是说别人的在制品若全落在
`tests/`（除上面那一个）/ `docs/` / `design/` / `e2e/` / 未追踪的新测试里，**直接在真实仓库跑
生成器是安全的**，不必绕。判据一行：

```bash
git status --porcelain -- packages/backend/src packages/shared/src packages/frontend/src \
  .dependency-cruiser.cjs scripts/depcheck.ts \
  packages/backend/tests/architecture/rfc294-canonical-manifests.test.ts
# 空 → 直接 `bun run architecture:write --snapshot-sha HEAD`；非空 → 走下面的导出树
```

**替代做法（RFC-329 实测可行）**：

1. `sourceDigest`（第 3 条）：**可以本地算准，不必等 CI**（2026-08-26 修正——原先以为只能从
   CI 反读）。它的输入面只有 `packages/{backend,shared,frontend}/src/**/*.{c,m}ts{,x}`
   （`census.ts` 的 `walkTsFiles` / `packageSrcUnits`）加 `.dependency-cruiser.cjs` 与
   `scripts/depcheck.ts` 两个 extraPaths——**`tests/` 不在其中**。所以用 `git ls-tree` +
   `git show HEAD:` 取内容（而不是读磁盘）就得到干净树的 units：别人未追踪的在制品不在
   ls-tree 里，别人对已追踪文件的未提交改动被 HEAD 版本盖掉。算法就是
   ``digest(sorted(`${path}\0${digest(text)}`).join('\n'))``，`digest` = `sha256:` + hex。

   ```bash
   # 干净树的 sourceDigest（在脏工作树上也算得准）
   bun -e '
   import { createHash } from "node:crypto"; import { execFileSync } from "node:child_process"
   const d = (t) => `sha256:${createHash("sha256").update(t).digest("hex")}`
   const show = (p) => execFileSync("git", ["show", `HEAD:${p}`], { encoding: "utf8", maxBuffer: 6e7 })
   const files = execFileSync("git", ["ls-files", "packages/backend/src", "packages/shared/src", "packages/frontend/src"],
     { encoding: "utf8" }).split("\n").filter((p) => /\.[cm]?tsx?$/.test(p))
   const parts = files.sort().map((p) => `${p}\0${d(show(p))}`)
   for (const e of [".dependency-cruiser.cjs", "scripts/depcheck.ts"]) { try { parts.push(`${e}\0${d(show(e))}`) } catch {} }
   console.log(d(parts.sort().join("\n")))'
   ```

   **务必先自验一次**：拿一个已知答案的历史 commit（某次 N1b 红时 CI 给过 Expected 的那个）
   用 `git ls-tree -r --name-only <ref>` + `git show <ref>:` 复算，对上了再用。RFC-329 就是
   这么验的（在 `7131812a4` 上复算 = CI 的 `5d55ae91…`，逐字节相等）。第二个交叉信号：
   units 数应当等于 `module-symbol-owners.json` 的 `denominator.productionFiles`。

2. `signatureDigest`（第 6 条）：**可以本地算**——它只依赖单文件内容，不受别人的在制品影响。
   跑生成器 → 按 `id` 精确挑出**只属于自己改过的文件**的条目 → 逐字段应用到 HEAD 版本 →
   其余全部 `git checkout --` 回退。RFC-329 用这法子把 89+223 条里的 6 条摘了出来，
   最终 diff 6 增 6 减。
3. 跑生成器前先 `cp` 一份 HEAD 版本到 scratchpad，跑完对着它做「只取自己那几条」的合并；
   **不要**直接 `git add architecture/`。
4. **整套账本都要重生成时：把 HEAD 导出成一棵干净树、让生成器读它**（2026-09-02 实测；比
   第 1、2 条的手工挑条目省事，且零污染）。`git archive <ref> | tar -x -C <scratchpad>/tree`
   产出的是**导出**不是 worktree（没有 `.git`、提交不了，不违反「不建 worktree」）。再把
   `scripts/architecture-census.ts` 复制到 scratchpad 改两处：`REPO_ROOT` 取 `process.argv[2]`、
   三个相对 `import` 改成**真实仓库的绝对路径**（否则直接在导出树里跑会
   `Cannot find module '@agent-workflow/shared'` —— 工作区包靠真实仓库的解析上下文）。
   然后 `bun run <scratchpad>/census-driver.ts <scratchpad>/tree --write`，产物落在导出树里，
   跟工作树里别人的在制品完全不相干。
   - **自验**：生成物的 `sourceDigest` 必须等于第 1 条用 git 算出来的值——两条独立路径对上
     才算数（本次两边都是 `4ceb50e1…`）。
   - **一处残留耦合**：`rfc294Canonical.ts` 静态 import 了
     `src/modules/task-execution/domain/codeHostRecovery.ts`，这一份读的是**真实工作树**；
     该文件被别人改脏时这条路子不干净，用之前先确认它等于 HEAD。
   - **provenance 要另外补**：导出树不是 git 仓库，driver 跑不了 `--snapshot-sha`
     （`fullSha()` 走的是 `git rev-parse`，cwd 落在导出树里必然失败），而上表第 4 条那四份
     governance artifact 的 `provenance.contentDigest` 是**去掉 provenance 后的 payload 摘要**
     （`withArtifactProvenance` / `artifactContentDigest`）。产物拷回真实仓库后，要在真实仓库
     里把 provenance 重钉一次，否则 N1a「content-addressed provenance」红。
   - **省掉那道手工重钉：把真仓库的 `.git` 软链进导出树**（2026-09-02 实测）。链好之后
     `fullSha()` 的 `git rev-parse` 就能用，可以直接在导出树里跑
     `bun run architecture:write --snapshot-sha HEAD`，census 与四份 provenance 一次做完。
     **代价**：那棵树从此共享真实仓库的 HEAD / index，只能在里面跑生成器与只读 git 命令；
     任何 `checkout` / `add` / `commit` / `reset` 都会作用在**真实仓库**上。
   - **导出的必须是「你要推的那个 commit 本身」**（`git archive <commit>`），不要「archive HEAD
     - 逐个从工作树拷自己改过的文件」。2026-09-02 实撞（`d335ea0fa`）：拷贝发生在把
       `cli/start.ts` 重放成干净版**之前**，于是账本采的是含并发 session 未提改动的磁盘版
       （3456 行）、提交的却是重放版（3460 行）——账本里三处
       `ambient:…start.ts#registerAfterCommitEventPump` 全部差 4 行（记 2540、需要 2544），
       `sourceDigest` 也对不上，推上去当场 N1b 红。**采样源与提交内容是两个东西**，只有从提交
       本身导出才恒等；推之前再自验一遍（导出目标 commit 整体重跑、与 committed 逐字节比）就
       能在推之前拦住。
   - 同一套姿势还能用来**判定账本到底同步了没有**：把 tip 导出来整体重跑一次，与 committed
     的 `architecture/*.json` + `status.md` 逐字节比。2026-09-02 就是这么确认「并发 session
     的重生成已经把我的改动一起收进去了、我不必再提一笔」的——他们的生成器读的是含我已提交
     源码的磁盘，产物天然覆盖我那部分。

### 改 artifact 的 `entries` 别忘了同文件的 `denominator`

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`module-symbol-owners.json` 与 `background-jobs.json` 各自带一个 `denominator` 块，里面的
`symbolsIncludingFileRoots` / `ambientWiring` 必须等于对应数组的长度。只改数组不改它，N1b 会
红在一个**看起来与你的改动无关的地方**（diff 里只显示 denominator 那一行差 1）。

`ledger-baselines.json` 里还有各自的 baseline 条目，**那是第三处**。所以加一个 top-level 符号
要同时改：entries 数组、该文件的 denominator、ledger baseline（若上涨还要写 `allowGrowth`）。

### `sourceDigest` 的算-提-推竞态：必须在 `merge --ff-only` **之后**算

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

这是本仓直推 main 工作流下的结构性竞态，和算法对不对无关：

```
算 sourceDigest        ← 基于此刻的 HEAD
git commit
git fetch && git merge --ff-only   ← 把别人刚推的源码改动拉了进来
git push                            ← 推上去的 commit 已含它们，你的 digest 当场作废
```

RFC-329 实撞：算完之后 merge 进了并发 session 的四个前端文件（Select.tsx / MultiSelect.tsx /
UserPicker.tsx / usePopoverPosition.ts），N1b 因此红，而本地怎么看都是对的。

**正确顺序**：`git fetch && git merge --ff-only origin/main` → **算 digest** → 改 artifact →
commit → repin provenance → **立刻 push**。推之前再 `git fetch` 确认 `HEAD~n == origin/main`，
不等就说明又有人推了，digest 要重算。中间不要插入任何耗时操作（跑测试、写文档），
窗口越短越好。

### 拷回生成产物：`git status` 回答的不是你要问的那个问题（2026-09-04 两人各踩一面）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

导出树跑完 census 之后要把 `architecture/*.json` 拷回真实仓库。这一步同一天被两个 session
各踩了一种失败模式，**症状完全一样**——`git status` 显示一堆文件 modified、看上去很正常：

- **少拷了一个文件**（RFC-356 owner）：为了避开别人的账本，把 `cp architecture/*.json` 改成
  逐个列文件，漏了 `background-jobs.json`。而它记的是 `util/process.ts` 里几个 `setTimeout`
  的**行号**——任何改动行数的提交都会动它。committed 账本停在旧行号，
  `the seven canonical manifests are exact generated projections` 当场红。
- **拷了但没覆盖成功**（RFC-355 owner）：同一段 `cp $TREE/architecture/*.json architecture/`
  跑了两次都没落地。第一次靠 N1a 的 `contentDigest` 对不上才发现，第二次是顺手加了 `cmp`
  当场抓到。

两种情况下 `git status` 都照常显示 11–12 个文件 modified，因为它回答的是**「相对 HEAD 变了吗」**
——那些文件确实变了（上一轮的产物还在），只是**没变成你这一轮要的那份**。`git diff --stat`
同理。你要问的是第二个问题，而这两个命令都答不了。

**判据两条，一起用才闭合**：

1. **拷全部、再排除**，不要逐个列举要拷的。逐个列举把「全量覆盖」换成了「我记得住哪些是我的」，
   而 `architecture/` 下有 16 个 json、其中若干不归你。反向做法是先 `cp` 全部、再对不属于自己的
   那几个 `git checkout --` 回去——**漏的是排除项而不是产物**，而排除项漏了只会让 diff 变大、
   当场看得见，不会静默留一份过期账本。
2. **拷完逐文件 `cmp`**，别信 `git status`。RFC-356 owner 在下一轮按这个序列实操了一遍
   （拷全部 → `git checkout --` 还原不属于自己的四份 → 逐文件 `cmp`），反馈是 `cmp` 那一步
   当场就有价值——它把「我以为拷了」变成「我验过拷了」：

   ```bash
   ok=1
   for f in "$TREE"/architecture/*.json; do
     cmp -s "$f" "architecture/$(basename "$f")" || { echo "⚠ 未生效: $(basename "$f")"; ok=0; }
   done
   [ $ok -eq 1 ] && echo "逐字节一致"
   ```

**第三种失败模式：拷回会覆盖别人**​**未提交的手写账本条目**（2026-09-07 实撞）。
上面两条讲的都是「自己的产物没落地」，这一条反过来——**落地过头了**。导出树是从 HEAD 采的，
不含任何人的在制品；而 `architecture/ledger-baselines.json` 里的 `why` / 新增条目是**手写**的，
并发 session 可能刚往里加了十几条还没提交。一次 `cp` 就把它们整段抹掉，而且**悄无声息**：
文件仍然 modified、`cmp` 也说逐字节一致（一致于导出树那份），两条既有判据都发现不了。
实撞：某 session 加的 14 条被这样抹掉，靠它自己复查条目数（121 → 107）才发现，用幂等 upsert 补回。

**判据**：拷回**之后**、提交**之前**，把工作树的条目 id 集合与 HEAD 的做一次差集，
`少:` 一栏必须为空——为空才说明你只是叠加了产物，没有削掉别人的手写条目：

```bash
python3 -c "
import json,subprocess
head=json.loads(subprocess.check_output(['git','show','HEAD:architecture/ledger-baselines.json']).decode())
wt=json.load(open('architecture/ledger-baselines.json'))
h={e['id'] for e in head['ledgers']}; w={e['id'] for e in wt['ledgers']}
print('多:',sorted(w-h)); print('少:',sorted(h-w))
"
```

注意 `多:` 非空是**正常**的（别人在制品带来的新账本），不要去删；`少:` 非空才是事故。
反过来，**自己提交的那一份**只包含 HEAD 的条目是对的——HEAD 的源码里就没有那些新账本，
两者各自自洽；等别人的改动落了 commit，下一次重采自然会把它们算进去。

**顺带一条相关的**：共用同一个 `.git` 时，别人的 commit 一落，你的 `HEAD` 就跟着动了。
如果你正拿着**从旧 sha 导出的树**往回拷，就会把对方刚提交的账本整段回退（`why` 文本连同基线）。
2026-09-04 实撞：差点把并发 session 的一整笔重采覆盖掉，靠 `git diff` 里出现了自己没写过的
文案才发现。**拷回之前先 `git rev-parse HEAD`，确认它仍等于导出树的那个 sha。**

### 别人改了代码没同步 artifact 时，能不能代做

判据是**这部分账本会不会被并发在制品污染**，不是"是不是我的改动"。

RFC-329 实测：并发 session 改了前端代码却没更新 `module-symbol-owners.json`（缺 1 条符号 +
19 条过期 signatureDigest），而工作树里另一个 session 的 RFC-328 在制品**全在 backend**——
所以生成器输出的**前端部分不受污染**，可以整组机械同步。反过来，backend 的符号账本在那种
工作树上就不能代做，只能同步自己改过的文件。

同步前先逐文件核对一次（`current=4939 / generator=4940`，差异全落在前端），并在 commit
message 里写明「这一段是替谁补的、为什么能安全代做」。

### `docs/` 不在 format 门里，别对它跑 prettier

`format:check` 的范围是 `packages/**/*.{ts,tsx,json,md}` 加上几个具名文件（见 package.json），
**`docs/` 不在其中**——仓里的 `docs/*.md` 因此本来就不是 prettier-clean 的。

对它跑一次 `prettier --write` 会把别人写的斜体（`*x*` → `_x_`）、列表标记（`+ ` → `- `）和
表格列宽大面积改写：RFC-329 实测在 `audit-backlog.md` 上是 **50 删 53 增，而真实内容改动只有 3 条**。
那种 diff 里没人看得出你到底改了什么，也违反「完全不动别人的产物」。

**改 `docs/` 只改内容，不跑 prettier。** 提交前用 `git diff -w` 自查：忽略空白后的增删行数
应当和你的实际改动条数对得上；对不上就说明你顺手改了别人的东西。

### `git commit -- <目录>` 与裸 commit 在共享树上等价

CLAUDE.md 警告过裸 `git commit` 会提交整个暂存区。**加了 pathspec 也挡不住，只要 pathspec
是目录**：`git commit -- architecture/` 提交的是该目录下的全部改动。RFC-329 就这样把并发
session 未提交的两个 e2e 覆盖账本推上了主干，当场引发 T16 红
（`rfc319-e2e-endpoint-coverage: 源码 66 vs 基线 96`——artifact 提了一半，配套基线还在对方手里）。

**pathspec 的粒度是文件，不是 hunk**（2026-09-04 实撞，另一 session 用精确到文件的
`git add` + `git commit -- packages/shared/src/index.ts …` 仍把我工作树里**未提交**的一行删除一起带上了
main，`@agent-workflow/shared` 少了 4 个导出、backend 全体 import 断裂）：共享树上只要你要提的文件
**别人也改过**，就必须 `git diff --cached -- <file>` 逐 hunk 认领；`--name-only` 只回答「哪些文件」，
不回答「文件里有谁的东西」。

**pathspec 必须精确到文件**：`git commit -- a.json b.json`。撤回误提时，把对方的在制品内容
先 `cp` 到 scratchpad，`git checkout <误提前的commit> -- <files>` 恢复并提交，再把备份原样
写回工作树——这样对方的磁盘内容一个字节没变，只是重新显示为 M。

**还有一个时间窗口，比 pathspec 本身更隐蔽**（2026-09-03，另一 session 实撞）：你 `git add`
之后、`git commit` 之前，别的 session 可能提交一次。他们那笔如果**带了精确 pathspec**，你暂存
的东西安然无恙；如果是裸 `git commit`，你还没提交的暂存内容就被他们发布出去了——而你这边毫无
察觉，直到 CI 上出现「你没写过的改动署了你的名」或者对方的半截活被你的 commit 带走。

推论有两条，都指向同一件事：

1. **别人守规矩你才安全，所以自己更要守**：这条规则的收益是互惠的，只要有一个 session 裸提交，
   共享 index 上所有人的在制品都在风险里。
2. **`git add` 与 `git commit` 之间的窗口要尽量短**。需要长时间验证（跑门禁、等 typecheck）时，
   先验证、最后一步再 `git add` + `git commit`，不要 add 完就去跑十分钟的测试。

同日另一次实撞补一条**反例**：我用目录 pathspec（`git commit -- architecture/ packages/backend/tests`）
提交，事后核对没有顺走任何人的文件——但那纯粹是因为当时别人的唯一脏文件恰好不在这几个目录下。
`git show --name-only` 事后自查能发现问题，却已经推上去了；**事前用文件级 pathspec 才是防线**。

**最隐蔽的一种：pathspec 是从 `git status` 生成的**（2026-09-03 实撞）。写法长这样——

```bash
# ⚠️ 这不是 pathspec，这是伪装成 pathspec 的 `git add -A`
git status --porcelain | awk '{print $NF}' | grep -v <一两个例外> > paths.txt
git commit -F msg.txt --pathspec-from-file=paths.txt
```

它**每一条规则都满足**：用了 `--pathspec-from-file`、没写 `git add .`、还额外排除了已知的
他人文件。但语料是「工作树里此刻的全部脏文件」，所以别人在你生成清单**之后**才动的文件、
或者你没意识到属于别人的文件，会原封不动进你的提交。我连着这样提了好几笔都没事，直到某笔
把并发 session 一个 489 行的 `git mv` 新文件一起发布了——而且只带走了新增、没带走对应的
删除，主干上于是同时存在新旧两份调度器（不是功能故障，但多了一份死代码，账本也跟着虚高）。

判据很简单：**pathspec 的来源必须是「我这次改了哪些文件」，不能是「工作树里现在有哪些脏
文件」**。前者是你写下来的意图，后者是所有人的现状。正确姿势是把自己动过的路径逐条写进
清单（或直接列在命令行上），提交前 `git diff --cached --stat` 再核一眼。

## 把用例迁到 `describeEachProvider` 时，typecheck 干净 ≠ 迁移成功（RFC-359 AC-6 实测，2026-09-11）

一批 19 个行为套件机械迁到双引擎，`bun run typecheck` **全绿**，实跑仍红三条，而且三条各属不同类：

1. **漏 `await` 的播种**。`db.insert(...).values(...).run()` 没 await：同步 SQLite 上语句已经落库，
   PostgreSQL 上那是**没人等的 Promise**，紧接着插子表就撞外键。用例一直在依赖同步驱动的副作用顺序，
   async 只是让它现形。迁移时把播种助手连同它的调用链一起改 async 是**默认动作**，不是可选项。
2. **注入点扎进了某一侧适配器的内部形状**。猴补 `db.update(...).set(...)` 认「载荷只有某一列」的写法，
   在另一侧 provider 上一次也拦不到（它的持久化实现根本不走那条 builder），断言于是恒 false 而**不报错**。
   注入要上移到**端口边界**（包一层 `TaskExecutionPersistence` 这类端口对象）。
3. **根本不该迁**。逐字重放 `*.sql` 迁移脚本的用例锁的就是「发出去的那份 SQLite 脚本」，
   反引号标识符在 PG 上直接语法错。这类要**回退并把账本那一行留着**——「没迁」和「迁不了」分开记。

**判据只有一条：两个引擎实跑。** 顺带两个包端口对象的坑（都当场 TypeError / 静默丢方法）：
用 `Object.freeze` 冻过的对象**不能**用 Proxy 改写属性（非可配置属性上 `get` 返回别的值直接 TypeError，
顶层得用对象展开）；而**类实例**（方法在原型上、自有字段寥寥）**不能**用对象展开（原型方法整批抄丢，
表现为运行时 `xxx is not a function`，得用 Proxy）。两者常常一层套一层，各用各的。

## 机械改名会把**判据里的正则字面量**一起改掉，判据当场反转（RFC-359 AC-6 实撞，2026-09-11）

AC-6 的迁移脚本做 `DbClient` → `ProviderNeutralDatabase` 的全文件替换。
`rfc349-intent-context-authorization-binding.test.ts` 里有一条源码锁：

```ts
expect(runnerCode).not.toMatch(/as unknown|DbClient|PostgresqlDatabaseClient|dbTxSync/)
```

替换把**正则里的** `DbClient` 也改成了 `ProviderNeutralDatabase`，判据于是从「运行器不许还留着
SQLite 专属类型」反转成「运行器不许出现中立类型」——而那个文件恰恰通篇是中立类型，两个引擎一起红。

**规律**：跨文件机械改名必须区分**类型位置**与**字符串 / 正则字面量**。纯正则替换做不到这件事，
所以：①改完先看 `git diff` 里有没有落在 `/…/` 或引号内的命中；②架构守卫、源码锁这类
「按名字扫源码」的文件要么排除在批量改名之外，要么逐条人工确认。命中点旁边补一行注释说明
「这里是判据里的字面量，不是标注」，下一个人就不会再踩。

## 同一文件里共享解析缓存的守卫，开销落在**恰好先跑**的那条上（RFC-305 实撞，2026-09-11）

`rfc305-architecture-lock.test.ts` 里十几条锁都要扫整棵 `src` 树，文件顶部因此按路径缓存
TypeScript 解析结果。缓存是**共享**的，于是全树解析那笔开销落在**第一条真正跑起来的锁**头上，
而 bun 的用例顺序在不同 run 之间并不稳定：

- 上一次绿的 run：先跑「roles 只是展示数据」（自带 `20_000` 超时），花 10.1s；
  「AST 字面量消费者」随后只花 **473ms**。
- 红的那次：顺序反过来，「AST 字面量消费者」先跑，**5.4s** 撞死在 bun 默认的 **5s** 超时上。

同一条锁的耗时差 10 倍，而代码一个字没改。**处置：凡是要扫整棵树的守卫都显式写超时**
（本仓这一族统一 `20_000`），不要依赖「谁先跑」的运气；只给其中几条写、其余吃默认值，
等于把红留给顺序抽签。识别信号：报错是 `^ this test timed out after 5000ms.` 而不是断言 diff。

## 「包 db 代理拦 `db.transaction`」的并发注入器，在统一事务原语下**静默失效**（RFC-359 实测，2026-09-11）

本仓有一类并发回归用例，靠包一层 db 代理来模拟外部竞争写者：

```ts
new Proxy(db, { get: (t, p) => (p === 'transaction' ? (...a) => { sabotage(); return … } : …) })
```

在 `dbTxSync` 时代这成立——它确实走 drizzle 的 `db.transaction(cb)`。统一事务原语
（`databaseSessionFor(db).transaction`）**不走它**：自己发 `db.run(sql.raw('BEGIN IMMEDIATE'))`。
于是同一个注入器**一次都不触发**，竞争写者不发生、CAS 照常成功——**用例照样绿，但一个并发场景
都没验**。这是最难发现的一类失效：没有报错、没有红、判据只是不再验任何东西。

三条一起塌，写清楚免得下次重摸：

1. **边界信号变了**：拦 `transaction` 要改成「拦 `run`、参数里含 BEGIN」。
   （`JSON.stringify(sql.raw('BEGIN IMMEDIATE'))` 里就有 `"BEGIN IMMEDIATE"`，可直接判。）
2. **SQLite 上事务句柄就是 db 对象本身**（`createSqliteDatabaseSession`：
   `const tx = db as unknown as DatabaseTransaction`），所以「把回调里的 tx 再包一层」无处可包；
   反过来说，直接包 `db.update` 就能拦到事务内的语句。
3. **新原语串行化写者**：事务开着时用别的句柄写，会被 `guardForeignStatements` 判成跨上下文写入
   并抛 `CrossContextTransactionError`（守卫是对的：那笔写会加入别人的事务并随它回滚）。
   把搅动挪进事务里能绕开守卫，但它**跟着 CAS 一起回滚**——固定轮换的目标状态于是会与 CAS 的
   期望值对上号，几轮之后 CAS 反而赢了。要搅就「读当前值再翻到另一个」，别用固定轮换。
   还有一条更硬的：**代理与裸 db 是两个不同的 client 对象**，而 `databaseSessionFor` / `reuseFrame`
   按对象身份缓存与复用，混用会在同一条 SQLite 连接上开出第二笔事务
   （`Failed to run the query 'BEGIN IMMEDIATE'`）。

**结论**：跨越统一事务原语的并发注入只有两条路——注入点做在**被测代码内部**（钩子 / 端口），
或者用**两个真连接**（PostgreSQL 上可行，SQLite 内存库上不行）。继续在客户端外面套代理，
只会在下一处再塌一次。全仓 `prop === 'transaction'` 的注入器共 3 处
（`rfc097-task-status-cas` / `rfc300-terminal-workspace-policy` / `retry-cascade-kind-matrix`），
生命周期写事务哪天真切过去，这三处要一起看。

## 「run 成功」不等于「CI 绿」——先看它**跑了几个 job**（2026-09-11 实撞，把红当成了绿）

共享 main 上并发 push 会取消在途的 run，这条仓里早有记载。2026-09-11 又以另一种形态撞了一次，
而且更隐蔽：我推 `14eb1fb99`，随即（约一分钟内）推了 `d432ba40e`。前者的 run 被取消在**排队阶段**，
于是它只留下**一个 job**，而那一个 job 的结论是 `success`；run 级 `conclusion` 也是 `success`。
监控脚本按「非成功 job 数 == 0」判绿，于是把一次**根本没跑**的 run 报成了全绿。
真相是 `d432ba40e` 的 run 才是那笔改动的第一次真验证——当场 5 条红。

**判绿至少要两个量**：`conclusion == "success"` **且** job 数与正常值相当（本仓满配 **42**）。
只看结论、或只看「非成功 job 数」，一个被取消在排队阶段的 run 会稳定伪装成绿。

```
R=$(gh api "repos/<owner>/<repo>/actions/runs?head_sha=$SHA&per_page=10" --jq '.workflow_runs[0].id')
gh api "repos/<owner>/<repo>/actions/runs/$R/jobs?per_page=100" \
  --jq '"jobs=\([.jobs[]]|length) nonsuccess=\([.jobs[]|select(.conclusion!="success")]|length)"'
```

**推论**：**别在上一笔的 CI 出结果之前推下一笔**。等一轮的成本是几分钟；不等的成本是「一笔未经验证
的改动进了主干、而你以为它绿过」——本次那笔正好还误收紧了一处生产语义（见下一条）。

## 换事务原语只搬形态，**不要顺手改写检查**（RFC-359 实撞，2026-09-11）

同一个写序列往往有**宽 / 严两种写检查**并存，而且是**故意**的。本仓的例子：
`terminalizeTaskExecutionIntentsTx`（同步孪生）用 `'unchecked'`，中立的 `…InTx` 用
`'require-returned-rows'`。boot-orphan 终结与取消级联历来走宽判据——被别的写者/触发器挡掉一行时
照样收尾，而不是抛 `task-continuation-stale`。

把这两处的事务换成中立原语时顺手用了严格版，语义当场收紧，
`rfc359-w17-boot-orphan-terminalization` 的 skip-intent / skip-record 两条（它们锁的正是
「SQLite 侧宽、PostgreSQL 侧严」这条既有差异）直接红。

**规律**：搬事务形态时，**孪生的每一个行为旋钮都要逐项对照**（写检查、CAS 判据、错误类型），
缺哪个就补哪个中立对等物，不要拿手边最近的那个替。差异本身该不该收敛是**另一件事**——
要收就两个引擎一起收，并同时改那些锁着差异的判据的意图。

## 钩子的预算必须**大于它体内 await 的那个 deadline**（2026-09-11 一天内两条 CI 红都是这个）

bun 的 `test` / `beforeAll` / `beforeEach` 默认超时都是 **5s**，而 fixture 里常常 await 一个
自带更长预算的东西。两者不一致时，**外层先死**，报出来的是
`(unnamed)` + 耗时 ≈5000ms（钩子超时不带名字），完全看不出是哪一步慢：

- `daemon-start.test.ts` 的 `beforeAll` 里 `waitForReady(child.stdout, 10_000)` 自带 10s，
  而钩子吃默认 5s——同一文件里其余 `waitForReady(…, 10_000)` 的调用方都在带 15s–30s 显式
  超时的 `test` 里，只有这个钩子一直是默认值。macOS runner 一慢就红（W41 一次、
  2026-09-11 CI macOS shard 6 又一次）。**内层 10s 的预算从来没有机会被用上。**
- 同一天另一格红是它的兄弟形态：`rfc305-architecture-lock.test.ts` 里共享解析缓存的守卫，
  开销落在恰好先跑的那条锁上（见下面那条）。

**规律**：写 fixture 时把「体内最大的内部 deadline」和「钩子 / 用例超时」当成一对，后者必须更大；
只给其中几处写、其余吃默认值，等于把红留给运行顺序和 runner 负载抽签。
**识别信号**：`(unnamed)`、耗时 ≈5000ms、没有断言 diff；上一次为定位加的 stage 打点会停在
最后一个完成的步骤上（本次停在 `operation-04-enter`，那正是 waitForReady）。

排查思路：扫 `beforeAll|afterAll|beforeEach|afterEach(async () => {…}` 的块，
体内起子进程（`spawn*`）或出现 ≥5000 的时间字面量、而块尾没有 `}, N)` 的，就是同一类隐患。

## 量「同步事务面还剩多少」时，别把 `db/txSync.ts` 自己算进去（RFC-359 实撞，2026-09-11）

想知道 `DbClient` 标注里有多少是真耦合，最直接的办法是整棵 `src/` 替换成中立类型再看 typecheck。
第一次做时把定义同步事务原语的 `src/db/txSync.ts`（RFC-733 起为 `src/platform/persistence/sqlite/txSync.ts`）也一起替换了，残留错 **234 条**、其中 175 条是
`TS2339 Property … does not exist on type 'never'`，看上去像「同步事务面污染了几十个文件」。

其实是自伤：`DbTxSync = Parameters<Parameters<DbClient['transaction']>[0]>[0]`，`DbClient` 一换成
`'sync' | 'async'` 的联合类型库，两个重载的形参**交出来就是 `never`**，凡是用 `DbTxSync` 当类型的
地方全部塌掉。把 `db/txSync.ts` 排除后同一实验只剩 **92 条 / ~12 个文件**，且全部落在
`SYNC_TRANSACTION_DEBT` 账本那几个文件及其调用闭包上——与账本读数一致。

**规律**：做「全量替换看残留」这类度量时，**定义被替换类型的文件、以及从它派生类型的原语文件，
必须排除在替换面之外**；否则量到的是自己制造的噪声，还会把结论引到完全相反的方向
（当时差点据此把「76 个文件用 `dbTxSync`」写进交接，实际是 4 个文件 7 个调用点）。

## 按 SHA 查 CI 必须用**完整 40 位**，短 sha 查出来是空列表（2026-09-11 实撞）

`gh api "repos/{owner}/{repo}/actions/runs?head_sha=<sha>"` 的 `head_sha` **不做前缀匹配**。
传短 sha（`3652cd50b`）返回的是**空的 `workflow_runs`**，不是错误——于是盯 CI 的循环会一直打印
「还没有 run」，看起来像 CI 没被触发，实际 run 早就在跑。先 `git rev-parse <短 sha>` 再查。

同一处还有两个已记录的坑一起犯才安全：①要 `select(.name=="CI")`，否则 `.workflow_runs[0]`
可能是别的 workflow（`git-protocols-e2e` 只有 1 个 job，它的绿会被误当成 CI 的绿）；
②要看 **job 数**（满配 42）——被 supersede 取消的 run 也会报 `success`，但 job 数不对。

## 删 / 搬源文件时，`scripts/` 与 `.github/` 里硬写的路径没人替你改（RFC-359 一天内两处，2026-09-11）

编译器管不到纯字符串。删一个源文件之后，下面两类引用会**各自以不同的方式**咬人：

1. **CI 独有的 step 读硬写清单** → 推上去才红。`scripts/rfc359-p0-mutations.ts` 的 `sourceFiles`
   指纹清单里写着刚被删的 `platform/persistence/sqliteCommittedEventStore.ts`，脚本开跑第一件事
   `sourceHashes()` 直接 ENOENT 退 1。本地 typecheck、全量 `bun test` 全绿——那条 lane（真
   PostgreSQL）本地根本不跑。
2. **workflow 的 `paths:` 触发器指着旧路径** → **永远不红**，只是覆盖面凭空消失。
   `maintenance-soak-nightly.yml` 还指着合一前的 `platform/persistence/sqlite/maintenanceRunStore.ts`，
   而文件早合成了 `platform/persistence/maintenanceRunStore.ts`；于是改真正那份文件时夜跑静默
   不触发。这一类比红危险得多，因为没有任何信号。

**已落守卫**（`packages/backend/tests/test-suite-policy.test.ts`）：`.github/workflows/*.yml` 与
`scripts/*.ts` 里所有**带引号的字面仓内路径**必须真实存在。只认引号内的字面量——注释散文里
出现的同形路径不算（`scripts/depcheck.ts` 的注释就写着一个「会去找但并不存在」的 tsconfig 路径，
第一版正则被它绊过一次）。另有 `rfc359-w14-p0-mutation-verdict` 专盯那份指纹清单。

**仍要自己做的**：带 `*` 的通配段守卫看不了。移动目录时顺手 `grep -rn '<旧目录>' .github scripts`。

**守卫存在不等于你跑了它**（2026-09-11 同一天里第二次推红，就是这么来的）：这两条守卫都不在
`tests/architecture/` 下，也不会被按主题挑的波及面捞到。**任何一笔删 / 搬源文件的提交，推之前把
这两条单独跑一遍**——两秒钟的事：

```
bun test tests/rfc359-w14-p0-mutation-verdict.test.ts tests/test-suite-policy.test.ts
```

（第二次实撞：删 `sqliteTerminalizeExecutionIntent.ts`，两条守卫本机都能红，但我只跑了
`tests/architecture/` 与主题波及面，于是四个 CI job 替我发现。）

**第三次实撞给的是另一条**：删 `sqliteNodeRunMintParticipant.ts` 后，
`tests/rfc359-w47-node-run-mint-program.test.ts` 在**模块顶层** `readFileSync` 它——这既不是
import（typecheck 看不见）、也不在那两条守卫的扫描面里（它们只看 `.github/` 与 `scripts/`）。
本机那轮 428 文件的大扫已经报了这条 ENOENT，**是我 triage 时漏读的**：bun 把它印成
`# Unhandled error between tests`，既不带 `(fail)` 也不带 `error:` 前缀，于是
`grep -E "^\(fail\)|^error:"` 一条都捞不到，只在汇总行里多出一个孤零零的 `1 error`。
**triage 大扫的固定姿势**：`fail` 与 `error` 两个计数都要对上，并且显式
`grep -nE "Unhandled error|ENOENT|Cannot find module"` 扫一遍——汇总行里的 `error` 计数不为 0
就一定要找到它是谁。

## 给 eslint 的文件清单里混进**已删除的路径**，它一条都不 lint 还退 0（RFC-359 实撞，2026-09-11）

删文件的那种提交最容易撞：习惯性用 `git status --porcelain | awk '{print $2}'` 拼出「本次改动的
文件」喂给 `bunx eslint`，清单里于是混进了 `D` 开头的、磁盘上已经不存在的路径。eslint 解析不到
这个文件就**整轮 bail**——不报错、不 lint 任何一个文件、退出码 0。自查脚本再 `grep -c "warning "`
自然是 0，看起来一片干净。

推上去 CI 在干净 checkout 上照实跑，`--max-warnings 0` 当场红出 8 条 `no-unused-vars`——全是
删函数以后悬空的 import。一次白跑的 CI + 一次红主干。

**做法**：拼清单时先把删除项滤掉，再滤掉不归自己的包：

```
git status --porcelain | grep -vE '^ ?D' | awk '{print $NF}' | grep -E '\.(ts|tsx)$'
```

`$NF` 而不是 `$2`：重命名项是 `R  old -> new` 三段，`$2` 会取到 `old`（同样不存在）。
**验证自查真的跑了**：eslint 正常跑完会打印 `✖ N problems` 或什么都不打印但**进程有输出行数**；
最稳的是故意留一个 unused 变量试一次，确认它能红——「脚本退 0」本身不是证据。

## 重跑普查前先 `prettier --write`，顺序反了当场红（RFC-359 实撞，2026-09-11）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`architecture-census.ts` 把 `packages/*/src/**` 的内容摘成 `sourceDigest`。先跑普查、再格式化源文件，
digest 就停在**格式化前**的内容上，`rfc294-canonical-manifests` 的「七份清单是精确投影」当场红，
而报错只显示一对 sha256，看不出是格式化造成的。**固定顺序：改代码 → `prettier --write` → 跑普查 →
（如需手改账本）→ 再跑一次普查。** 手改 `ledger-baselines.json` 之后同样要重跑，否则 provenance 的
`contentDigest` 对不上（`RFC-294 N1a` 那条）。

## 「SQL 长得一样」证明不了「两个 provider 行为一样」（RFC-349 实测，2026-09-03）

双 provider 的对照测试如果比的是**渲染出来的 SQL 文本**（假 runtime 记录语句、再断言两侧一致），
它能证明适配器走了哪条事务 / fence 路径，**证明不了那条 SQL 在真 PostgreSQL 上跑不跑得动、
跑出来一不一样**。RFC-349 靠这一层过了全部门禁，接上真库之后连着暴出六个**只在 PostgreSQL 上
成立**的缺陷，每一个都是「SQL 合法、语义不同」：

1. **省略的 identity 列被渲染成字面量 `null`**。Drizzle 的 SQLite dialect 对「values 里没给、
   列也没有 default」的列一律填 `null`；SQLite 把 `INSERT INTO t(id) VALUES (NULL)` 里的
   `INTEGER PRIMARY KEY` 读成「分配下一个 rowid」，PostgreSQL 的
   `GENERATED BY DEFAULT AS IDENTITY NOT NULL` 直接拒绝。命中的是 `node_run_events`——
   **选 PostgreSQL 时一条 agent 输出都写不进去**。
2. **`LIKE` 的大小写语义相反**。SQLite 对 ASCII 大小写不敏感，PostgreSQL 敏感 ⇒ 用户搜索静默
   少召回。用 `ilike` 复刻；按存量 id / 常量前缀匹配的 `like` 要**保留**（那里敏感才对）。
3. **NULL 排序正好相反**。SQLite ASC 把 NULL 排最前、DESC 排最后；PostgreSQL 反过来。认领 /
   扫描类查询往往**故意**把 NULL 收进候选集（NULL = 还没被认领 / 还没扫过），切库后它们掉到
   队尾，存量填满 LIMIT 就**永远轮不到**——是饿死，不是排序不好看。
4. **`count(*)` / `sum(bigint)` 返回字符串**。前者是 int8、后者是 numeric，都超出 IEEE754 安全
   整数范围，驱动按规范交回字符串。裸 ``sql<number>`count(*)` `` 没有 mapper ⇒ 算术变拼接、
   JSON 里数字变字符串。用 Drizzle 自带的 `count()`（自带 `mapWith(Number)`）或显式
   `.mapWith(Number)`。
   **普通列只在走 drizzle 列投影时才不受影响**——`bigint({ mode: 'number' })` 的 mapper 只在
   那条路上参与；**裸 SQL 行不过 mapper，普通 int8 列照样交回字符串**（`db.all()` 直接吃
   `sql` 模板、拿回原始行对象的那条路）。2026-09-04 RFC-357 实撞：分页游标直接取裸行的
   `branch_started_at`（声明是 `integer('branch_started_at')`，普通列不是聚合），于是编码出
   `{"branchStartedAt":"1788278410000"}`，而 `TaskPageCursorSchema` 要 `z.number().int()`
   ⇒ **翻第二页时解不开自己刚发出去的游标**（422 `task-page-cursor-invalid`）。
   **判据别按「是不是聚合函数」，按「这一行是不是裸 SQL 取回来的」**：是就每个数值列都要显式
   归一（`taskListPage/projection.ts` 的 `numeric` / `nullableNumeric` / `numericOrZero`）。
   同一处的静态守卫也因此升级为「从行类型声明取出全部数值列」而不是逐字列举字段名——
   逐字列举正是它漏掉游标那处的原因。
5. **布尔列被赋整数**。SQLite 没有布尔类型，`0`/`1` 就是 false/true；PostgreSQL 的 `boolean`
   拒绝整数混入（`CASE types boolean and integer cannot be matched`，42804）。`false` / `true`
   两个 dialect 都认（SQLite 3.23+），两侧可以共用同一份写法。
6. **SERIALIZABLE 的 predicate lock 是索引页粒度，不是行**。小表（每任务一行的那种）上两个改
   **不同**聚合的事务会互判读写依赖：8 并发满速冲突率 81.2%、重试预算耗尽逃逸 234 次。单聚合的
   读—改—写换成 `READ COMMITTED + 聚合根 FOR UPDATE` 后 0%。

**怎么防**：给真库加一条**写矩阵**——对 schema contract 里每一张表渲染并执行一次真 INSERT
（插完即回滚），判据按 **SQLSTATE** 分类而不是错误文本：`23503` 外键 / `23514` check /
`22003` 越界 / `22P02` 文本转换属于「合成值不满足业务约束」，其余（`23502` not-null、
`42703` 未知列、`42804` 类型不匹配、`42883` 未打 shim 的函数）一律算缺陷。再加一次读回，
按逻辑 codec 逐列比对 JS 运行时类型。写矩阵覆盖不到的读 / 表达式面（LIKE、ORDER BY、聚合、
布尔表达式）用静态守卫补，并且在 `bun:sqlite` 里**可执行地钉住前提**（"SQLite 的 LIKE 确实
不敏感"），前提哪天变了先红在前提上。本仓的实现见
`packages/backend/tests/rfc349-postgresql-write-matrix.integration.test.ts` 与四条
`rfc349-*-parity` / `rfc349-postgresql-numeric-projection`。

## 重采 `architecture/` 别在共享工作树上跑——在 HEAD 的只读导出上跑（RFC-357 实践，2026-09-04）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`census.ts` 走 `readdirSync` 读**工作树**，这是刻意的（`git ls-files` 看不见未跟踪的新文件，
会让新模块整个逃出账本）。但本仓多个 session 共用一棵树，于是这条设计有个直接后果：

> **谁重采，谁就把别人当时的在制品一并记进账本。**

那样的产物在干净 checkout 上必然对不上——CI 重算一遍得到的是另一份，N1b 判红，而红看起来还
像是重采者造成的。2026-09-04 一天之内主干上出现了四笔互相收红的 `chore(architecture)`，
根因都是这一条；我自己也误带过两次（一次 4 个符号、一次 1 条边）。

**正确姿势**：把 HEAD 导出成一份只读副本，在副本上跑生成器与守卫。

```
git archive HEAD | tar -x -C <scratch>/headtree
ln -sfn "$PWD/node_modules" <scratch>/headtree/node_modules          # workspace 解析要它
for p in backend frontend shared system-mocks; do
  ln -sfn "$PWD/packages/$p/node_modules" <scratch>/headtree/packages/$p/node_modules
done
cd <scratch>/headtree
GIT_DIR=$PWD/../../.git bun run scripts/architecture-census.ts --write --snapshot-sha HEAD
GIT_DIR=… bun test packages/backend/tests/architecture/ …             # 在副本上验证
cp <scratch>/headtree/architecture/*.json  <repo>/architecture/       # 只把产物拷回来
```

三个要点：

- **这不是 worktree**，`git archive` 出来的是一堆普通文件——没有 `.git`、不建分支、不动索引，
  与本仓「不建分支 / 不用 worktree / 不用 stash」的硬规则不冲突。它做的事等价于「CI 拿到的
  那份代码」，只是本地算一遍。
- **`GIT_DIR` 指回真仓库**：`--snapshot-sha` 与 provenance 要跑 `git rev-parse`，副本里没有
  `.git`，靠环境变量借用真仓库的即可。

  ☠️ **只给普查脚本与 `tests/architecture/`，绝不要给整轮 `bun test`。** 那两者是纯文件读；
  而行为用例里有会 `git init` + `git commit` 的夹具，`GIT_DIR` 的优先级**高于 `-C`**，
  于是它们的提交会打进**你的真仓库**。2026-09-10 实撞的代价见下一条。

- **守卫也要在副本上跑**：它们同样读文件系统，在共享树上跑会看见别人的在制品，结论不可归因。
  跑完 446 个架构用例全绿，才是「CI 会绿」的有效证据。

**顺带**：这样重采还会**清掉上一次误带进去的别人符号**，所以它是自愈的——下一个人按这个姿势
再采一次，前一次的污染就没了。

## PostgreSQL 的 SQLite 函数 shim：同名同参，**返回词汇表可以完全不同**（RFC-357 实测，2026-09-04）

RFC-349 给 PostgreSQL 装了一组同名 shim（`json_valid` / `json_type` / `json_extract` /
`instr` / `hex` / `max` / `unixepoch`，见 `platform/persistence/schema/postgresqlPlan.ts` 的
bootstrap 段），运行时的 `search_path=agent_workflow,public` 让裸函数名就能解析。于是很容易
默认「同名 = 同语义」——**不成立**。

`json_type` 的 shim 直接转发 `jsonb_typeof`，而两套返回词汇表几乎不重叠：

|        | SQLite `json_type`          | `jsonb_typeof` |
| ------ | --------------------------- | -------------- |
| 字符串 | `text`                      | `string`       |
| 数字   | `integer` / `real`          | `number`       |
| 布尔   | `true` / `false`            | `boolean`      |
| 其余   | `null` / `array` / `object` | 同名           |

于是 `WHERE json_type(x, '$.k') = 'text'` 这种判据在 PostgreSQL 上**恒假**，症状是那一列静默
恒为 NULL——没有报错、没有告警，只是界面上少了一个名字。RFC-357 的真库 lane 第一次跑就抓到
（任务列表的工作组名），而它在假 pool 那一层（只断言渲染出的 SQL 文本）是看不见的。

**怎么防**：用到 shim 函数时不要只看名字，去 `platform/persistence/schema/postgresqlPlan.ts` 读一眼它转发的是什么；
判据尽量写成对两种返回都成立的形式，并在守卫里把「shim 现在转发的是什么」一并钉住——
哪天 shim 被改成 SQLite 词汇，先红在那条前提上（`rfc357-provider-portability.test.ts` 是范例）。

**为什么不直接修 shim**：bootstrap 语句进 schema plan digest，`assertSnapshot` 一旦发现
digest 变了就抛 `postgresql-schema-drift`（`postgresqlMigrator.ts:97`），**存量 PostgreSQL 部署
会起不来**。改 shim 要连带一套「baseline 之后如何演进」的迁移故事，RFC-349 目前只有 baseline。

## 授权句柄按**对象引用**取：手捏 actor 编译得过、注册表不认（同一形状实撞两次，2026-09-04）

`AuthorityClaimRegistry` 把「授权句柄 ↔ actor 投影」记在 **WeakMap** 里，只有 `mintDirectAuthority`
会往里写（`modules/identity-access/application/operationContext.ts`）。于是
`authorityForLegacyProjection(actor)`（`routes/operationAuthority.ts` 的 `directOperationAuthority`，RFC-640 起是 identity-access 绑定上的 `authenticatedAuthorityForLegacyProjection` /
`directRequestAuthority` 都走它）认的不是 actor 的**内容**，而是**那一个对象**：`buildActor({…})` 拼出
来的投影哪怕字段与真身逐一相等、账号也确实活着，照样抛 `foreign-legacy-actor-projection`。daemon
自用身份要 `admitDaemonIdentity`，替属主跑存量工作要 `admitDurableWorkOwner`，两个都在
`auth/session.ts`。

**当时这类缺陷藏得住，是因为两个 provider 各有一份手写组合根**。RFC-391 已将两棵装配树收为
`bootstrap/daemonApplication.ts` 与 `bootstrap/daemonSession.ts`，差异只在 `bootstrap/daemonSessionAdapters.ts`。历史上一条只存在于其中一棵的
接线**没有任何测试会碰**——没有测试组装得起任何一棵（要真库 / 要全量子系统）。于是 typecheck 绿、
全量 CI 绿、code review 也看不出，而选了 PostgreSQL 的部署上四条路径必炸：动态工作流校验上下文、
工作组启动的 `loadExistingAgentIds`、数字员工执行的 `agents.get` / `workflows.get` 与
`resourceAuthorityFor`。第一次是 RFC-349 的启动恢复（`fe3fd3fef`，手捏投影喂 Resource Catalog），
第二次就是这个 daemon 组合根。

**怎么防**：① `rfc347-identity-access-runtime.test.ts` 里 `callPaths('buildActor(')` 的账本就是清单
——每留一条都要能回答「这个 actor 会不会流到 `authorityForLegacyProjection`」，会就必须改成 admit；
② 组合根在测试里装不起来时退到**源码层断言**（本仓既有做法），把「这里必须来自被 admit 的身份」
钉住，别指望运行时用例兜底；③ 只在一个 provider 的组合根上出现的接线，写完先去另一棵树的对应
位置看一眼——两边不对称本身就是要解释的事。

## 改一个实现名，会连累**按名字钉死**的多层守卫（RFC-356 实撞，2026-09-04 一次改动连红三层）

本仓有大量守卫是**按符号名**匹配的，改实现时它们不会「自动跟上」，而是各自红一次。
RFC-356 把 `discardNodeIso` 里的 `removeWorktree` 换成 `reclaimWorktreePath`、把
`killTree(child, sig)` 包成 `killTreeForRun(sig)`、把 `await rm(leaf)` 换成
`removeDirectoryWithRetry(leaf)`，一共踩响了三层：

| 守卫                                             | 判据形状                                   | 表现                     |
| ------------------------------------------------ | ------------------------------------------ | ------------------------ |
| `rfc328-architecture-guards` 的 `actCallees`     | 按名字要求某函数体内出现某个副作用原语     | 「missing act boundary」 |
| `rfc287-t13-deferred-prep` 的 F4 / partial-clone | 正则匹配 `await rm(leaf` / `await rm(path` | 「必须异步」红           |
| `scheduler-audit-s15` 的升级链                   | 正则匹配 `killTree\(child, 'SIGTERM'\)`    | 「升级链不见了」         |

**判据不变、只是拼写变了**——这三条锁的都还是同一件事（副作用要被 effect observer 括起来 /
删除必须异步 / 先 TERM 后 KILL）。所以处置是**跟随更新守卫并在注释里写清「判据不变」**，
不是删守卫、也不是登记豁免。

**与「把文件搬进 `modules/` 会让它第一次进架构守卫的扫描面」（本文件上方，RFC-355 实撞）是同一
根的两面**：守卫的语料/匹配面与实现的**位置**或**拼写**耦合——搬位置会让存量写法第一次被扫到，
改拼写会让既有断言认不出来。两条一起看更完整。

**动手前的自查**（比事后被 CI 逐层打红便宜）：改一个会被守卫点名的实现前，先
`grep -rn "<旧符号名>" packages/backend/tests/ | grep -v "\.test\.ts:.*import"`，
把命中的守卫一并读一遍。**光跑 `tests/architecture/**`不够**——RFC-328 那条在`tests/rfc328-architecture-guards.test.ts`，不在那个目录下；RFC-356 就是因此漏了它、
在修完前两条之后又红了一轮。

## 「按 exact SHA 查 CI」很容易查到**另一个 workflow 的绿**（RFC-356 实撞，2026-09-04）

`gh run list --commit <sha> --limit 1` 拿到的**不一定是 CI**。本仓同一个 SHA 上常挂三个
workflow——`CI` / `windows-platform` / `integration-opencode`——而后两者的 paths 门控让它们
**跑得快、经常先完成、而且是绿的**。于是「我按仓规查了 exact SHA 的 CI」会稳定地取到一条
无关工作流的成功记录。

**为什么这条特别毒**：它不报错、不返回空、还是绿的，和真取证长得一模一样；而同一个 SHA 上
真正的 `CI` 那条，恰恰可能是并发 push 导致的 `cancelled`——**最需要被看见的那一条，正好是被
顶掉的那一条**。2026-09-04 实撞：`bff1e395a` 上 `33836685512`(windows-platform)=success、
`33836685515`(CI)=cancelled，只差 3 位数字；据此对外报了「CI 绿」，并差点写进 RFC 验收清单，
是并发 session 复核时拦下的。

**正确姿势**——按 workflow 名选，并且断言它：

```bash
gh run list --commit "$SHA" --json databaseId,name,status,conclusion \
  -q '.[] | select(.name=="CI") | "\(.databaseId) \(.status) \(.conclusion)"'
# 或
gh api "repos/<owner>/<repo>/actions/runs?head_sha=$SHA" \
  --jq '.workflow_runs[] | select(.name=="CI") | "\(.id) \(.status) \(.conclusion)"'
```

**写进 RFC / 验收清单时，workflow 名和 run id 一起记**（`CI run 33837911132`），只记 id 的话
下一个人无从判断它是不是 CI——同一 SHA 上三个 id 只差几位。

**副作用也别浪费**：windows-platform 那条腿如果覆盖了你本次的改动面（看它 paths 清单），
它的绿是**独立且有分量的证据**（真 Windows 内核跑过），只是不能冒充 CI 门。按「windows-platform
run」单独记即可。

## PG 的表 / 索引 / 约束来自 drizzle 声明，不是 SQLite 迁移 SQL：迁移里手写的索引 PG 没有（2026-09-05 实撞）

RFC-395 activation 后，`bootstrap/persistenceSchema.ts` 汇集唯一 live schema contribution，运行库的逻辑合同从该 registry 派生；两 provider 的 DDL 来自 `schema/{sqlitePlan,postgresqlPlan}.ts`，`db/schema.ts` 兼容出口已删除。以下事故描述的是 epoch 1。
迁移 SQL 里手写、没同步进 drizzle 声明的东西——部分唯一索引、CHECK、触发器——PG 上一律不存在：`webhook_deliveries` 的
`idx_webhook_deliveries_dedupe` / `idx_webhook_deliveries_mr_fact` 只在迁移 0157 里，PG 上同 uuid 重投不撞唯一键，去重分支
永远走不到（RFC-359 W4-D2 双引擎用例抓到）。规矩：**迁移里加索引 / 约束，必须同时更新 owner 的 `infrastructure/persistence/schema.ts` contribution**。用 `defineContribution(owner).table(...)` 声明表，索引用 `index(name, [columnName], { unique: true, where: expression })`，外键用 `foreignKey(...)`，CHECK 放入 `checks`；epoch-1 表达式用 `raw(sqliteText, postgresqlText)` 保留既有拼写，目标贡献采用类型化表达式 AST，epoch-2 变更完成后，在仓库根运行 `bun run scripts/schema-history.ts --append <edgeKind> <slug> --postgresql-url-env <变量名>`，生成两侧 history 与对应 PostgreSQL major 的 catalog；一次有多处“只增加”的改动时用 `--append-batch <名字前缀>`，由它拆成多个版本（RFC-745）。`--check` 将最后一份 artifact 与唯一 live registry 比较；epoch-1 历史材料保持冻结。

## prettier 只认仓库根的配置：在 `packages/backend` 下跑出来的排版会被 CI 的 format 门打回（2026-09-05 实撞）

CI 的 `format:check` 是在仓库根跑 `prettier --check "packages/**/*.{ts,tsx,json,md}"`。同一个文件在
`packages/backend` 目录下 `bunx prettier --write` 与在根目录下跑，链式调用的折行结果不一样（`7c014397b` 因此红了
Lint 一格：`rfc359-w4-b5b-adapters.test.ts` 在子目录下排过版，根配置认为它没排）。规矩：**格式化一律从仓库根跑**
（`cd <repo> && bunx prettier --write packages/backend/...`），推之前顺手 `bun run format:check` 一遍——它带缓存，
几秒钟，比推红后再补一提便宜得多。

## 被 supersede 取消的 CI run 不是绿：main 可以红一整天而 watcher 一直「在跟」（2026-09-05 实撞）

连续推送时 GitHub 会取消被后一笔 supersede 的 run。RFC-359 2026-09-04 一天推了二十多笔，每笔的 watcher 都
「跟到下一笔」——**从 13:24 的 `902a5def5` 之后没有一个 CI run 真正跑完过**，直到深夜 `6efee254f` 才跑完并红了
7 条（4 条是 T7b 起就红的驱动释放竞速、1 条账本、2 条 e2e），而中间每一笔都以为自己是绿的。

判据：**`gh run list --workflow CI` 里 `conclusion=success` 的那个 sha 才是最近的绿**；`cancelled` 一律当作
「没验证过」。改法：

- 连推之间留够一次完整 CI 的时间（~25 分钟），或者推完一笔就等它跑完再推下一笔；
- watcher 报告 superseded 时不要只跟，要把「上一次真正的绿是哪个 sha」一起打印出来；
- 本地守卫清单要含 `tests/architecture/rfc317-module-boundary.test.ts`（R1/R2 边逐条相等）——这条只在 CI 跑，
  两笔 T7c / T15-B 的新边就是这么漏到 CI 才红的。

## SQLite 统一事务的「旁观者」：被你自己唤醒的续体会插进你的事务体（RFC-359 W2-T11d 实撞，2026-09-05）

`platform/persistence/databaseTransaction.ts` 在 SQLite 上用显式 `BEGIN IMMEDIATE` + async 体。事务体的每个
`await` 都让渡到微任务队列；Bun 在每个宏任务回调后排空微任务队列，所以**跨宏任务的上下文插不进来**，但
**同一条微任务队列里的别的续体能**——典型形态：`registry.release()` resolve 了取消路径 / webhook 终态控制正在
等的 promise，紧接着开事务，两边续体交错，旁观者的 `dbTxSync` 撞上开着的事务（`CrossContextTransactionError`：
RFC-268 取消 500、RFC-303 终态控制落成 retryable），或者 successor 认领撞上还没释放的 owner 行
（RFC-092 `already has owner state 'claimed'`）。

修法与判据：

- 原语拿到租约后先 `await new Promise(setImmediate)` 再 BEGIN：被本轮唤醒的同步写者先跑完，事务在干净的任务里开始；
- 事务体**只 await 数据库操作**——await fs / spawn / fetch / timer 就跨出了本任务，隔离失效。现在旁观者的任何语句
  都会被 `guardForeignStatements` 拦成 `CrossContextTransactionError`（在 `DrizzleError.cause` 上），事务自身在
  COMMIT 时记一条带调用栈的 `[db-tx]` error 日志——看到这条日志就是事务体违规，去掉那个 await 或把它挪到事务外；
- 「先 resolve 别人的 promise，再做自己的库事务」这种顺序本身就是风险：等待者要的往往是**库里的状态已转移**，
  不是「运行时停了」。runtime registry 因此改成两阶段（`release` 记结果、库里 owner 行转移完才 `settle` 唤醒等待者）。
- 写命令拿到的是调用方的事务（带 `tx`）时，不得在里面唤醒本进程的后台循环：那时还没提交，循环一醒就在这笔事务中间发语句，
  SQLite 上被拦下报错，PostgreSQL 上看不到还没提交的数据、白跑一轮。由调用方在提交之后唤醒。
  出处：运行观测的 `application/projection/marks.ts`，带 `tx` 置标记也唤醒投影循环，日志里多出一条误导人的 ERROR（2026-12-25）。
  那一处有源码规则守着（`packages/backend/tests/rfc633-statistics-bootstrap-bindings.test.ts`，只管 `markTasksInTx` 的调用方）；别的带 `tx` 的写口没有通用的守卫，靠评审。

## 模块加载期捕获的列对象曾固定在 SQLite 投影：PG 上解码绕开 `bigint → number`（RFC-359 W4-D10 实撞，2026-09-05）

RFC-349 的 schema 是「一份 SQLite 声明 + 进程级 provider 围栏」：`schema.ts` 里每张表都是 Proxy facade，**访问属性时**
才解析到当前 provider 的具体表（SQLite 表或 pgTable 投影）。业务模块很常见的写法是在模块加载期就把列捕获进常量
（`const SUMMARY_COLUMNS = { createdAt: table.createdAt, … }`），而模块加载发生在 `selectDatabaseSchemaProvider('postgresql')`
之前（daemon 装配顺序如此，测试里也一样），于是捕获到的是 **SQLite 列对象**：在 PG 上用它 `select({...})`，drizzle 解码走的是
SQLite 列的恒等映射，`bigint` 原样回成字符串——mission 列表页游标 `createdAt: "1700000000003"`，API 合同写的是 number。
全仓这种模块级列常量有 12 处，都是同一类「PG 更差」的隐患。

修法在根上：`db/providerSchema.ts` 把**列**也做成访问时解析的 facade（按属性名缓存、身份稳定；`get` / 原型 / `ownKeys` 都转到
当前 provider 的具体列），无论何时捕获，drizzle 取到的 `mapFromDriverValue` / `mapToDriverValue` / 所属表都是当前 provider 的。
锁：`rfc359-provider-schema-column-facade.test.ts` 故意在模块加载期捕获列，两引擎各验解码 / 编码 / 行值比较 / 原型。
仍要注意的例外：`db.all(sql\`…\`)`这类裸 SQL 读**不经列 mapper**，数值列在 PG 上照样是字符串——投影层用能力矩阵的`numericFromRawRow` 归一（`taskListPage/projection.ts` 的既有做法）。

**RFC-395 I-b 更正（2026-10-22）**：进程级投影、列 facade 与 `numericFromRawRow` 均已删除。两个 provider 各有一套原生表，
表与列一律从会话句柄取（`tablesOf(db)`），模块顶层没有句柄可捕获；裸 SQL 行改用 `rawRows` / `rawFirst`
（`platform/persistence/queryHelpers.ts`）并按合同 codec 解码。

## 全树源码扫描类守卫要缓存解析结果（rfc305 CI 超时，2026-09-05）

`rfc305-architecture-lock` 的每条锁各自 `readdirSync` + `ts.createSourceFile` 整棵 backend src，一条锁里六七次全树扫描；
本地 13s 看着没事，CI shard 负载一高单条就撞 20s 超时，红得与提交内容无关。规矩：按路径缓存 `ts.SourceFile`
（源码在一次运行里不会变），新写的源码扫描守卫从第一版起就带缓存，不靠调高 timeout 兜。

2026-12-12 又撞一次（RFC-697 的 run 48951987412，后端 4/4）：RFC-694 守卫里读全语料的两条用例没带显式超时，片段用例连同两个负对照把约 3,300 个文件解析打印三遍，绿 run 上 10 秒、负载高的分片上 34.7 秒（CI 的默认是 15 秒）。修法同上，另有两点可复用：缓存以**文件对象**为键（`WeakMap`），负对照改过的文件是新对象、自然重新解析，不必为负对照另开旁路；守卫末尾加一条自检——解析守卫自身，凡读全语料（`PRODUCTION` / `walk(…)`）的用例都必须带显式超时，漏写即红（`aca5b5b7`）。

## 同步存储改成异步后，构造期 fire-and-forget 的「读—插」不再原子：启动直接撞主键（RFC-359 W4-D6c 实撞，2026-09-05）

`DigitalEmployeeAuthoringService` 在构造函数里 `this.#ready = this.#initialize()` 起手就注册类型包，启动期路由层与 worker
各构造一份、共用一个库。SQLite 存储还是同步的时候，`ensureTypePackage` 的 select + insert 在同一个同步调用里跑完，两份
装配天然串行；D6c 把它改成真异步后，读与插之间多了一个让出点，两份装配在同一拍各自读到「没有」、各自 insert，第二个撞
`(type_id, revision)` 主键——daemon 在 CI 上直接起不来（后端全部分片 + e2e 全红，8f89a3ee4 / d03fc3694），本地测试却全绿：
单元用例只构造一份 service，e2e 的启动路径本地不跑。

规矩：

- **同步存储改异步，逐个检查 ensure- / upsert- 类的「先读后写」**：只要调用方可能并发（启动期多份装配、PG 多进程 daemon），
  写必须 DB 级幂等——`insert … onConflictDoNothing({ target })` 后**回读**再比对（漂移仍按原规则报错）；单例行的「首次创建」
  行锁锁不到，加 `engine.advisoryLock`（PG `pg_advisory_xact_lock`，SQLite 独占事务下 no-op）；
- 构造期 fire-and-forget 的初始化必须暴露 `ready()` 给启动装配 await，并给后台 promise 挂一个空 `catch` 标记「已有人接手」——
  否则测试关库 / 进程退出时它会变成 unhandled rejection，把毫不相干的用例（RFC-326 那几条）打红；
- 改动碰到启动路径时本地冒烟一次：`AGENT_WORKFLOW_HOME=<空目录> bun packages/backend/src/main.ts start --host 127.0.0.1 --port <p>`，
  看到 `agent-workflow ready` 才算；老代码用同一命令会当场复现 `UNIQUE constraint failed`。

## 被 `needs:` 挡着从没跑过的 CI lane，等于**没被验证过能跑完**（RFC-349 实测，2026-09-03）

`postgresql-evidence` 的 `functional-regression` lane 写着 `needs: [crash-large-and-soak,
compiled-external-postgresql]`。取证 job 一直红，于是这条 lane **自建起每一个 run 都是 skip**
（近 8 个 run 逐个查，该 job 的 conclusion 一律缺席）。等取证终于绿了、它第一次真跑，两次都被
`The runner has received a shutdown signal / The operation was canceled` 掐断——**零失败断言**、
两次断在不同文件、~20m 与 ~23m（job 自己声明 `timeout-minutes: 90`，不是超时）。

**归因姿势**（别一看红就当产品回归，也别"重跑就过了"）：

1. `grep -c "(fail)" ` 数失败断言。**注意假阳性**：测试名里带 "(fail)" 字样的 `(pass)` 行会被
   数进去，要按 `^…Z \(fail\)` 这种行首形态数。
2. 拿 `started_at` / `completed_at` 和 job 的 `timeout-minutes` 对一下，先把"超时"排除掉。
3. **去找同一 SHA 上跑同一批文件的另一条已知绿的 lane**。这次是 Main CI：同一批后端文件、同一套
   env（`RUN_GIT_NETWORK` + `RUN_CHAOS`），四个 ~7m 的 ubuntu 分片 + 四个 macOS 分片全绿。
   同集合同环境在别处绿、在这里两次断在不同位置 ⇒ 是 lane 的资源形态，不是代码。
4. 查这条 lane 的**历史 conclusion**。从没成功过 ≠ 一直是坏的，很可能是**从没运行过**。

**根因**：Main CI 早就在注释里写明后端套件（~740 文件、`--isolate` 串行）必须分 4 片跑，这条
lane 却把四片的量塞进一台 VM（~29m 串行 + 4 倍临时产物）。修法就是让它和 Main CI 同构分片；
Bun 按路径确定性分配，每个文件仍恰好跑一次，覆盖面不变。

**顺带**：给这类"拓扑必须和参照 lane 一致"的约束加守卫时，要断言**分片无缺口**（1..4 逐个在场），
因为少一片会**静默少跑四分之一套件却仍报绿**——比整条 lane 红危险得多。

## 「扫全源码树」的守卫用例要显式给超时，否则迟早在 macOS 上假红（2026-09-03 一天撞两次）

本仓有一类守卫:`readdirSync` / `walk` 递归整棵 `packages/*/src`(约 2700 个文件、17 MiB),
再逐文件做文本匹配。它们的**工作量确定且有界**,但成本随源码树增长,而 bun 的默认单测超时是
**5000ms**。本机跑整个文件通常 1 秒上下,hosted macOS runner 满载时同一条能到 5–7 秒——于是
以「超时」形态假红,而报错和你这次改了什么**看不出关系**。

同一天撞到的两条(都不是断言失败):

| 用例                                                                                           | runner 实测 | 本机整文件 |
| ---------------------------------------------------------------------------------------------- | ----------- | ---------- |
| `rfc322` 棘轮「src 下不得再出现以 hourly 周期直接调用的裸 setInterval」                        | 5058.92ms   | 850ms      |
| `rfc345` 「all live classic compatibility consumers have source-derived exact successor debt」 | 7013.75ms   | 1.1–1.3s   |

加上 `docs/audit-backlog.md` 里更早的 RFC-227 Seatbelt(5015ms / 本机 380ms),这已经是**第三次**。

**处置**(与 RFC-227 那条的既定做法一致):给这类用例一个**宽裕但有限**的显式上限
(`}, 30_000)`),并在原地写明「本机多少、runner 多少、为什么」。**不是**把上限抬到永不触发——
真挂住仍然要失败。

**别搞混的一条**:这跟本文件里「继续加超时是错解」那条(UI 竞态、轮询式等待跨 turn 的稳定态)
**不是一回事**。那类是**竞态**,调大只是把概率降低,正解是换事件驱动锚点;这类是**确定性计算**
在慢机器上越线,给足预算就是正解。判据:失败的是不是「同一份输入、同一段纯计算」——是,就给
预算;不是(涉及子进程、网络、UI 渲染、跨 turn 状态),就别加超时。

**写新守卫时顺手做的事**:如果它要读整棵源码树,就**按需读**而不是在模块作用域一次性 slurp。
2026-09-03 新写的 `rfc349-provider-completeness.test.ts` 初版就是模块作用域读进 1911 个文件 /
16.9 MiB,而六条用例里四条只需要两三个具名文件——改成惰性 + 具名直读之后成本回到与需求成比例。

## SQLite 的读→写升级失败**不等** `busy_timeout`（RFC-351 实测，2026-09-02）

`PRAGMA busy_timeout = 5000` 只覆盖「拿不到锁就等」这一类。**deferred 事务先读后写**是另一
条路径：读语句已经钉住了一个快照，此时别的连接提交了任何东西，写语句的升级会立刻返回
`SQLITE_BUSY_SNAPSHOT`——**0ms，一次都不重试**。因为等下去也没用：那个快照已经过时了，只能
整笔重来。bun:sqlite 把它抛成 `SQLiteError: database is locked`，字面上和「超时了」一模一样，
极易误诊成「锁竞争，加大 timeout 就行」。

所以本仓的写事务一律走 `databaseSessionFor(db).transaction`（`packages/backend/src/platform/persistence/databaseTransaction.ts`），
它在 SQLite 上发 `BEGIN IMMEDIATE`，**在取读快照之前**就预占 writer——拿不到就
老老实实等 `busy_timeout`，永远不会走到升级失败那条路。裸 `db.transaction(fn)` 是 deferred，
**哪怕回调体完全同步**也照样有这个洞。

代价是这类失败在 HTTP 边界毫无线索：裸 `SQLiteError` 不是 `DomainError`，`util/errors.ts`
兜成 500 `internal-error`，读起来就是一条「玄学 flake」。2026-09-02 主干 run `33638907352`
的 `rfc319-digital-employee-p1` DE-07 两次发布 500 就是这样——绿的 `78dcc5999` 与红的
`f663be47c` 之间生产代码 diff 只有一段注释，所以第一反应全是「重跑就好」。复现姿势：一个
连接 `BEGIN IMMEDIATE` + 写 + 睡 100ms 再 COMMIT，另一个连接在这个窗口里跑「先 select 后
insert」的事务，必现。

## 事务回调会被整个重放：别往回调外的变量里累加（2026-12-11，RFC-693 设计门实撞）

SQLite 的 `transaction` / `serializable` / `snapshotRead` 在写者争用（`SQLITE_BUSY*` / `SQLITE_LOCKED*`）时把**整个回调**重跑，至多 3 次
（`retrySqliteWrite`，`platform/persistence/databaseTransaction.ts`）；PostgreSQL 的 `serializable` 在 40001 / 40P01 时重跑，至多 10 次；
PostgreSQL 的 `transaction` 不重跑。回滚的那一次写进数据库的东西会消失，**写进回调外 JS 变量的东西不会**。

实撞：终态人工门清扫把轮次计数与取消的运行累加进回调外声明的 `result`——SQLite 上一次重放后返回 `sealedSelfRounds` 4 而不是 2，
已提交的 `task.node-statuses-transitioned.v1` 把每个澄清运行列两次（RFC-693 的黄金 S05 记下了它；PostgreSQL 上数对）。同一形状另有
5 处：内容回收的 `released` / `purged` 计数、CrewStation 启动恢复的交接列表、评审决定的元端口（每次尝试 push 一遍）、技能树写入
（在 `put` 的提交钩子里 push 行）、迁移悬空引用的 `changed++`（它的运行器 `withNativeTransaction` 不重放，照样改掉）。

**规则**：每次尝试的状态在回调**里面**建、从回调**返回**，运行器返回之后再加到外面的累计上。普通赋值（最后一次尝试的值留下，正是
提交的那次）与按键写（`Map.set`、`Set.add`）不算。RFC-653 的事务门现在带 `outerAccumulations`：任何事务回调里对回调外绑定（或
`this` 的成员）的算术复合赋值、`++` / `--`、数组的 `push` / `unshift` / `splice`，都让 `rfc629-shared-program-guards` 红（例外账本精确、
为空）；`rfc653-transaction-effects` 的 `r0*` 对照写明什么算、什么不算。**盲区**：经回调调用的函数去改外面的状态不跟进。

**复现**：行为上用一个把回调跑两遍的运行器假件（`tests/transaction-replay-accumulation.test.ts`），或像黄金那样让一次参与者调用抛一次
`{ code: 'SQLITE_BUSY' }`。

## 站点账本的「安全理由」只回答了一半危害时，它比没有更危险（RFC-351 实测，2026-09-02）

上面那 37 处裸 `db.transaction` **早就在账本里**（`RAW_TRANSACTION_SITES`，RFC-317 T37/CC-04），
守卫也逐条对得上、天天绿。问题出在理由：那句话写的是「回调体是同步的 ⇒ 安全」——它只关闭了
**S-10 的 async 半提交**那一类，完全没回答 RFC-338 AC-2 的 `BEGIN IMMEDIATE`。于是账本读起来
像「这些站点已经评估过了」，实际上第二类危害一处都没覆盖，而且**越是有账本、越没人回去重看**。

规律：**新立一类危害时，要回头重扫所有 rationale 早于它的既有台账**——「已登记」不等于「已就
该危害登记」。把理由做成机器可验的多字段（本例把值从 `number` 升成 `{ count, why }`，守卫断言
每条 `why` 同时命中两组关键词），比写一段自然语言注释可靠得多：漏答一类当场红。

## `FOR UPDATE` 拿到锁**不刷新快照**：SERIALIZABLE 下的「读最大值 +1」照撞唯一键（RFC-359 W8 实测，2026-09-07）

`runResourceCatalogTransaction` 在 PostgreSQL 上是 SERIALIZABLE。事务的快照在**第一条语句**就
冻住了，此后整段事务看到的都是那一刻的世界。于是这类形状：

```
seq = select max(event_seq) from … where session_id = ?   -- 读
insert … values (session_id, seq + 1)                     -- 改写
```

**加 `lockAggregateRoot`（行级 `FOR UPDATE`）救不了它**。实测：给 session 行加锁后
`mcp_runtime_test_events` 仍然稳定 `23505 duplicate key`。原因是 `FOR UPDATE` 只让输家**排队等
锁**，等到了并不会重取快照——它醒来读到的还是**旧的** `max(event_seq)`，于是算出同一个 seq、
再撞一次。行锁之所以能救 `acceptMessage`，是因为那里聚合根行**本身**被并发 UPDATE 了，SSI 因此
抛 40001，而 40001 会触发**整段事务重放**——重放才是关键，锁不是。

**能用的形状**：让冲突走一次**新事务**（新快照）。本仓的
`runCatalogTransactionRetryingUniqueViolations` = 资源目录事务 + 命中
`engineOf(db).classifyError(e) === 'unique-violation'` 时有界重放（5 次）。新事务的新快照能看到
已提交的那一行，于是「已存在」的前置检查这次会命中，收敛到 SQLite 的同一个结果。

**判据别写成「有没有加锁」**：单聚合的读—改—写，问的是「输家会不会重新读一遍」。
`FOR UPDATE` 回答不了这个问题；只有重放（40001 自动重放，或显式的唯一键重试）才回答。
相关：本文件 §「SERIALIZABLE 的 predicate lock 是索引页粒度」讲的是同一层的另一半——
那条说的是**冲突率**，这条说的是**加了锁也仍然错**。

**补一条更锋利的判据（W8 实测，20/20 反证）**：SERIALIZABLE **能不能**兜住「先查存在、再插唯一键」，
取决于**两笔事务有没有读过它们要插的那张表**——那次读留下的 **SIREAD 谓词锁**才让插入成为 SSI
可检测的读写冲突。把前置读换成读**另一张**表，同一段代码在 PG 上 20/20 全红。

于是这一类要分两档看，处置不同：

| 档  | 形状                            | SERIALIZABLE 下                     | 处置                                                         |
| --- | ------------------------------- | ----------------------------------- | ------------------------------------------------------------ |
| A   | 读**同一张**表 → 插同一张表     | **安全**（SSI 抛 40001 → 整笔重放） | 不用管；opener 是 `.transaction()`（READ COMMITTED）时才危险 |
| B   | 读 **A 表**算序号 → 插 **B 表** | **不安全**，SSI 看不见              | 必须显式：读前 advisory lock，或唯一键有界重试               |

**最反直觉的一点**：按「同作用域先读同表」去筛，筛出来的**恰好是安全的那一支**。
真正危险的 B 档（`mcpRuntimeTestPersistence.appendEvent` 就是）**不满足**这条判据。
所以这类守卫的判据里要带上 **opener 是什么**、**读之前有没有序列化**，否则预言力会落在错的一档。

**归纳判据时的一般教训**：从个例反推规则，要先问「这个例子属于哪一档」，再问「这一档的边界在哪」。
少了后一问，判据会稳稳地筛出安全的那一支——本条就是这么错了一次的。

**顺带一条测试学**：这类缺陷**按构造逃避手测**。PG 的 SSI 有时把它转成 40001（被重放层吃掉、
看着是好的），有时让 23505 先冒出来。同一份代码，`appendEvent` 是每轮必现、`create()` 却是
3 轮全过 / 40 轮 3/3 现——所以这种用例要**跑够轮数**，并把轮数的理由写在注释里。

## 墙钟「跑到一半打断」的用例会**悄悄改跑另一条路**，红出来的还不是它锁的那个缺陷（2026-09-07 实撞）

`scheduler-boundary-canceled-fanout-status.test.ts` 锁的是「取消 fanout 时 wrapper 行被写成
`failed`，应为 `canceled`」。它的打断是 `setTimeout(() => controller.abort(), 200)`，注释还写着
「1000ms 的分片睡眠 >> 200ms，余量充足」。**那句话只护住了一头**——护的是「分片别提前跑完」，
没护住另一头：**启动本身超过 200ms**。

CI 上（macOS shard 4/4）真的超了。abort 在 `fan` 这行 node_run 插入**之前**就到，于是查出来
0 行，断言读到 `Received: undefined`。而**`undefined` 是完全正确的产品行为**——节点还没开始就被
取消，本来就不该留下 run 行。任务照样 `canceled`，上一条断言还是绿的。

**危害不在这次红，在于它平时是绿的**：一旦启动慢过预算，这条用例就跑到了「节点从未启动」那条
路上——那条路**永远观察不到**它要锁的缺陷（缺陷长成 `'failed'`）。也就是说它可能一边显示绿、
一边根本没在守。

**怎么认**：看失败值是不是「压根没有」而不是「值不对」。`Received: undefined` / 空数组，多半是
**用例跑偏了**，不是产品坏了；`Received: "failed"` 才是它真要抓的。

**怎么修**：打断点改成**条件触发**，不要墙钟——轮询到「前置条件确已成立」（这里是 wrapper 行已
存在 **且** 至少一个分片处于 `running`）再 abort。本机空载实测从启动到该条件成立要 **84ms**，
对 200ms 预算只有 2.4× 余量，而那一步要建 3 个 worktree + spawn 3 个进程；macOS runner 上翻倍
毫不稀奇。条件触发之后与机器快慢无关。

## 账本的 `removeWhen` 是**假设**，不是事实：动手前先验它（2026-09-07 实撞，9 条一起错）

本仓的债务账本（`scripts/depcheck.ts` 的 `KNOWN_VIOLATIONS`、各 `*_DEBT`、predicate 缺口表…）
每条都要求写 `why` + `removeWhen`。这条纪律是对的，但它有个副作用：**`removeWhen` 读起来像结论，
其实只是当时那个人的诊断**。诊断可以错，而错了之后**没有任何机制会发现**——账本的守卫只校验
「条目数对不对」「格式全不全」，从不校验「这条药方治得好这个病吗」。

实撞：`depcheck` 的 9 条循环依赖，`removeWhen` 全都指向同一个根治方案（把两个中立异步孪生下沉），
并把某条边称作「闭合点」。三条独立证据证明**那条边根本不在任何环上**：①复刻 dependency-cruiser
语义（排除 type-only 边）的图论模拟，删掉该边后 9 条环原封不动；②把那行 import 真改掉再跑
`bun run depcheck`，仍是 `已接受 17 / 17`，一条没退；③探针直接判定该边无环。真正的闭合点是
另一族——W7 新建的合一文件被 barrel re-export 之后，barrel 的成员经 `services/` 绕回 barrel。

**最值得记的一点：写这份账本的提交自己就带着反证。** 那笔 commit message 里白纸黑字写着
「让 X 绕开那个 barrel、直接从定义处取那三个符号（**环照旧**）」——观察到「环照旧」，
下一段却把「下沉这两个符号」写成了 removeWhen。**同一封 message 里，实验结论与药方互相矛盾。**
按那张药方照做的结果是：改完删掉 9 条，`depcheck` 当场红 9 条未列违规。

**规矩**：拿到一条 `removeWhen` 就去执行之前，先花几分钟**验证这张药方**——

- 能模拟就模拟（图论类的债写个探针复现基线，再看「按药方改」之后基线动没动）；
- 不能模拟就**做最小真改**再跑真门（改一行 import 跑一次 `depcheck`，比读三小时代码可靠）；
- **验完不成立就停手报告，不要将就着做一半**——半截的结构改动加上被删的账本条目，
  比原样不动更糟。

反过来，写 `removeWhen` 的人也要自觉：**你写的是一个待验证的假设**。如果你在那次改动里已经
试过某条路径并且失败了，把「试过、没用」写进 `why`，别把同一条路径又写成 removeWhen。

## 扫语料的守卫里，局部 helper **不要叫 `scan`**——`census.ts` 解析被调用者时不分作用域（2026-09-07 实撞）

`tests/architecture/census.ts` 的 `negativeFixtureAssertions` **按名字**解析被调用者，且解析到
**文件顶层**的声明表——它**不区分作用域**。于是判据函数里一个局部的 `const scan = …`，
与文件顶层那个读磁盘的 `scan()` 撞名之后，那个**纯函数**被判定成「碰了语料」，
结果**整份文件的负 fixture 一条都认不出来**（`fixtures []`）。

坏在诊断上：T14 只会报「你没有负 fixture」，**不会告诉你为什么**——于是人会去补 fixture，
而不是去看名字撞了。实撞时把局部名从 `scan` 改成 `visitExtras`，12 条 fixture 全部被认出。

**规矩**：扫全源码树的守卫里，局部 helper 避开 `scan` / `walk` / `read` 这类与文件顶层
语料读取函数同名的名字。看到 T14 报「没有负 fixture」而你明明写了，先查同名遮蔽，别急着补 fixture。

## `bunx tsc --noEmit` 在**仓库根**什么都不检查——它**退出 1**，但输出里一条报错都没有（2026-09-07 实撞）

仓库根**没有 tsconfig**。在根目录跑 `bunx tsc --noEmit`，tsc 找不到工程、把它当成「没给输入文件」，
**打印版本号和用法**：

```
$ bunx tsc --noEmit > out.txt 2>&1; echo $?
1
$ head -2 out.txt
Version 5.9.3
tsc: The TypeScript Compiler - Version 5.9.3
```

**退出码是 1**，所以 `&&` 链、`set -e`、CI step 都会当场拦住它——这一半是安全的。
**危险的是输出**：里面**一条 `error TS…` 都没有**。于是所有「跑完看有没有报错行」的判断
（人眼扫一眼、`grep -c error`、agent 汇报「零错误」）**全部判成通过**。
实撞：一个 session 中途几次在根目录跑它、每次都当成绿，改到 `packages/backend` 下重跑，
当场照出 **7 个真错**。

**正确写法**（二选一）：

```
cd packages/backend && bunx tsc --noEmit     # 或
bunx tsc --noEmit -p packages/backend
```

要求跑 tsc 的流程（含派给 subagent 的指令）必须把**工作目录或 `-p`** 写进指令里，
不能只写命令名；收到「tsc 零错误」的汇报时先问一句**在哪跑的**。

### 附带一条更通用的：`cmd | head; echo $?` 报的是 `head` 的退出码

本条最初被我写成「退出 0、静默假绿」，**那是错的**，而错因值得单独记：我当时测的是

```
bunx tsc --noEmit 2>&1 | head -3; echo "exit=$?"      # ← 报的是 head 的退出码，恒 0
```

管道的退出状态取**最后一个命令**。凡是「跑个命令、管道给 head/grep/tail 截一下、再看 `$?`」
的写法，**测到的都不是那个命令的退出码**。要真值就别用管道：

```
cmd > out.txt 2>&1; echo $?          # 或
set -o pipefail                       # 让管道取第一个非零
```

**这条错还提醒了另一件事**：一条**写错了的**踩坑比没有更危险——它会被后来人当依据。
本文件 §「站点账本的『安全理由』只回答了一半危害时，它比没有更危险」讲的是同一个道理。
落这类条目时，判据本身也要实测一次，别凭一次顺手的观察就写死。

## 变异脚本用空串做锚点会把代码**贴到文件开头**，而且后续变异全部假绿（2026-09-07 实撞）

一个常见的变异 harness 写法：`s.replace(old, "")` 删掉一段、验证红、再 `s.replace("", old)` 还原。
**第二步是错的**——`String.replace("")` 匹配的是**位置 0** 的空串，于是那段代码被贴回**文件开头**。

后果有两层，第二层才是真正危险的：

1. 文件当场变成语法错误；
2. **此后的每一次变异都「通过」**——测试根本跑不起来，`fails=0`，而 harness 把 `fails=0`
   读成「变异被抓住了？没有 → 存活」或「全绿 → 还原成功」，取决于它怎么判。实撞：接下来
   **3 个变异全部假绿**，直到人工 `git diff` 才发现文件头多了两段代码。

**规矩**：

- 变异 harness **禁止空串锚点**——删除要用「把整行替换成一行注释」或替换成一个独一无二的哨兵，
  别用 `""`；
- 还原**用读到的原文整体写回**（先把原始内容存到变量/临时文件，还原时整体覆盖），
  不要靠「反向 replace」；
- 每次变异后**先确认测试真的跑起来了**（用例总数与基线一致），再看红绿。
  `fails=0` 与「测试没跑」在很多输出格式里长得一样——这正是本条的杀伤点。

顺带：共享工作树上还有一条相关纪律——变异**不要整文件备份-还原**，那个窗口会覆盖别人刚写入的内容；
用定点替换 + 原文整体写回。

## 落盘前只跑 `tests/architecture/` 不够：源码锁守卫**散在 `tests/` 根下**（2026-09-07 实撞）

落一个 178 文件的大波次时，我按「跑架构守卫」做了验证：`tests/architecture/` **610 pass / 0 fail**，
干净导出上验的，很干净。推上去 CI **6 个分片红**。

三条红全部是**读源码的静态守卫**，而它们**不住在 `tests/architecture/`**：

| 守卫                               | 位置        | 红因                                                      |
| ---------------------------------- | ----------- | --------------------------------------------------------- |
| `rfc326-tx-primitives-equivalence` | `tests/` 根 | 委托目标改名（同步孪生 → 中立异步孪生），字面文本判据过期 |
| `retry-cascade-kind-matrix`        | `tests/` 根 | 一笔事务挪上统一原语，代理看不见了，附带计数 12 → 11      |
| `rfc349-provider-completeness`     | `tests/` 根 | 两处 provider 分叉已收敛，账本条目失效                    |

**成因**：`tests/architecture/` 装的是「架构级」守卫（模块边界、账本高水位、清单投影），
而**按符号名 / 字面文本钉住某个函数形状**的源码锁是随各 RFC 落在 `tests/` 根下的，
数量多、分布散、没有共同前缀。「跑架构守卫」这个说法会让人以为覆盖了全部守卫，其实只覆盖了一类。

**判据**：凡是改动**函数名 / 委托关系 / 事务边界 / provider 分派**的波次，落盘前要跑的不只是
`tests/architecture/`。可行的定位方式是找**读源码文本**的用例（`readFileSync` + `src/` 路径），
但注意本仓这个特征太宽（672 个文件命中，等于全量），所以更实际的做法是：
**接受 CI 作为全量门，但把「源码锁会红」写进预期**——推完立刻按 exact SHA 查，别以为架构守卫绿就完了。

**第二次复发（2026-09-07 当天）**：我把这条记下来之后，下一次落盘**又只在导出副本上跑了
`tests/architecture/`**，推上去红在 `rfc345-classic-facade-provider-neutralization`——
它住在 `tests/` 根下，读的文件被本波删了。**光知道这条不够，要有可执行的动作。**

**导出副本上的验证命令**（把两处一起跑，别只跑架构目录）：

```bash
cd <headtree>/packages/backend
GIT_DIR=<repo>/.git AW_TEST_PROVIDERS=sqlite bun test --isolate \
  tests/architecture/ \
  $(grep -rl "readFileSync" tests/*.test.ts | xargs grep -l "src/" | tr '\n' ' ')
```

第二段是「读 `src/` 源码文本的用例」——源码锁就藏在这里面，没有共同前缀。
**`--isolate` 不能省**：不加会因模块全局态互相污染产出幻影失败（本仓实撞多次）。

**另一半教训**：这三条红**没有一条是产品回归**，全是判据跟着实现走。所以它们该修的是**判据**，
不是代码；修的时候要同时问「这条判据的**意图**还成立吗」——本次三条的意图都还成立，
只是钉法过期了。顺手把「意图 vs 钉法」写进注释，下一个人就不用重新判断一次。

## 从 `drizzle-orm/sqlite-core` 取的表工具在 PostgreSQL 投影上会**抛**（RFC-359 T25 实撞，2026-09-07）

表声明（当时在 `db/schema.ts`，今天在各模块的 `infrastructure/persistence/`）在 PostgreSQL 侧是**投影出来的 PgTable**（当时由 `db/providerSchema.ts` 把同一份声明
机械投影成 pgTable）。于是任何从 `drizzle-orm/sqlite-core` 取来、又去碰表对象的工具，
在 PG 上都会炸——实撞的是 `getTableConfig`：PgTable 上 `SQLiteTable.Symbol.InlineForeignKeys`
是 `undefined`，当场 `TypeError`。

**它按构造逃避 SQLite 单跑**：SQLite 侧 9 pass / 0 fail 全绿，PG 侧 5 pass / 4 fail。

**规矩**：拿表对象做元编程（列清单、列数、外键、索引）时，只用**方言无关**的入口
（`import { getTableColumns } from 'drizzle-orm'`），不要用 `drizzle-orm/sqlite-core` 的同名工具。
这与本文件的「`'$provider' in db` 恒为 false」是同一族：**凡是从 `sqlite-core` 里拿的东西，
在 provider 中立的代码里都是 provider-盲的**。

## 一条 `ON CONFLICT DO UPDATE` 里出现**重复冲突目标**：PG 抛错，SQLite 静默接受（同上）

把 n 行合并进一条 upsert 时，如果这 n 行里有两行落在同一个冲突键上：

- **PostgreSQL**：直接抛（同一条语句不能对同一行 update 两次）；
- **SQLite**：**静默接受**，结果取其中一行。

逐行 upsert 时这个差异**完全隐形**（每行一条语句，谁也不会撞谁），一旦改成批量就会在 PG 上暴。
处置是在进 SQL 之前按冲突键去重、保留最后一条（本仓的 `lastPerKey`），语义与逐行「后写覆盖」一致。

**归纳**：把「逐行」改成「批量」不只是性能改动，它会把**同一批内部的行间关系**第一次暴露给数据库——
重复键、顺序依赖、部分失败的回滚范围，三样都要重新想一遍，而且要在**两个引擎**上各想一遍。

## 两条我传播过的粗判据，实测都要收窄（2026-09-07 两把刀分别纠正）

### 「漏 `await` 只有 PostgreSQL 才炸」——**有三档**，只有两档是 PG 独有

三把刀分别撞到不同的一档，合起来才是全貌。写变异 / 读汇报时要先问「这是哪一档」：

| 档               | 写法                         | SQLite                     | PostgreSQL               | 谁会红                   |
| ---------------- | ---------------------------- | -------------------------- | ------------------------ | ------------------------ |
| ① 裸惰性 builder | 既不 `.run()` 也不 `await`   | 语句**不发生**             | 语句**不发生**           | **两个引擎都红**         |
| ② 读漏 await     | `.all()` / `.get()` 不 await | 同步驱动当场执行并交回数据 | 拿到 Promise             | **只有 PG 红**           |
| ③ 写漏 await     | `.run()` 不 await            | `changes` 是真值           | `changes` 恒 `undefined` | **只有 PG 红，而且静默** |

- ① 之所以两边都红：drizzle 的查询构建器是**惰性 `QueryPromise`**——`.run()` 与 `await` 都会触发执行，
  两者都没有就一条语句都不发出去。把这一档记成「PG 独有」会让人以为双引擎对拍在这里没有增量，错。
- ③ 最阴险：语句**发出去了**、数据也写了，只是**结果没等到**。于是所有基于受影响行数的 CAS
  判据（`changes === 1` / `affectedRows`）在 PG 上静默失真，而 SQLite 侧全绿——
  实测就是这样把一处 CAS 变成了永假。

结论没变、但要说准：**双引擎对拍是抓 ②③ 的唯一手段**（`lint:promises` 与 SQLite 单跑都放行）；
①靠任一引擎都能抓，别把它算进「只有双引擎能抓」的功劳里。

**③ 还有一个前提**：它只在**下游真的有基于受影响行数的判据**时才可观测。实撞一次：某条 delete
之后没有任何 `changes` / `affectedRows` 判据，把 `await` 摘掉**两个引擎都零红**——语句照样按序
落在同一条保留连接上。所以变异 ③ 打不出红时，先问「这条路径有没有人看受影响行数」，
再下「双引擎抓不住」的结论。

## 「从 `sqlite-core` 取的东西都是 provider-盲」——太宽了，要看它读不读 SQLite 专属符号

本文件先前记过「凡是从 `drizzle-orm/sqlite-core` 里拿的东西，在 provider 中立代码里都是 provider-盲的」。
**那条说过头了。** PG 客户端就是 drizzle 的 **sqlite-proxy**（`platform/persistence/postgresqlDatabaseClient.ts`），
**表对象两侧是同一套**，所以 `alias` 这类只做包装的工具在 PG 上正常工作。
（RFC-395 I-b 更正：PG 客户端已改为原生 `drizzle-orm/bun-sql`，两侧表对象不再是同一套；别名用
`platform/persistence/tableAlias.ts`，业务代码不再 import `drizzle-orm/sqlite-core`，守卫 `rfc395-neutral-query-boundary`。）

真正会炸的是**读 SQLite 专属符号**的那些——实撞的是 `getTableConfig`：它取
`SQLiteTable.Symbol.InlineForeignKeys`，而投影出来的 PgTable 上那个符号是 `undefined`，当场 `TypeError`。

**判据**：拿表对象做元编程（列清单、外键、索引）时用方言无关的 `getTableColumns`（从 `drizzle-orm` 取）；
只做包装 / 构造的（`alias` 等）照用不误。别按 import 路径一刀切。

### 「SQLite 上表达不出并发交错」——只对**事务内**成立

SQLite 会话是进程内单写者租约 + `BEGIN IMMEDIATE`，它串的是**事务**。
凡是「读在事务**外**、写在事务**内**」的形状（本仓任务状态写点 `TaskRuntimeLifecyclePersistence.trySet` 先读、再开事务写就是），
**读—写窗口是真实存在的**，SQLite 上同样能被别人插进来——源终止那段 race-winner 复原分支
正是为这个窗口存在的。

推论有两条，方向相反、都要注意：

- 判定某处「SQLite 表达不出、只能 PG 测」之前，先看**读是不是在事务外**；是的话这个判断错了，
  两个引擎都要测。
- `holdAggregateRoot` 这类「占住聚合根撑开窗口」的手法在这条路径上**用不了**：SQLite 上事务外的
  任何一条语句一旦撞见别人的显式事务开着就直接抛 `CrossContextTransactionError`
  （`src/platform/persistence/sqlite/databaseClient.ts` 的 `guardForeignStatements`）——占住中立事务不是把参与者挡住排队，是**把它打死**。
  这类路径要找两个引擎都成立的确定性交错点（例如注册的策略回调，两侧都恰好 await 它一次）。

## 守卫的 `absent` 锚点只写强侧的字面量，会把「换个名字做同一件事」误判成「没做」（2026-09-07 实撞）

一条 dual-engine 缺口账本记着「SQLite 缺代际四分支**与路径 / 版本哈希校验**」。前半段属实，
**后半段两项都不成立**：

- 路径校验 SQLite **有**，字面量是 `resource-package-skill-version-artifact-path-mismatch`；
  账本的 `absent` 锚写的是 PG 命名的 `resource-package-skill-artifact-path-mismatch`，**扫不到**。
- 哈希校验 SQLite 也**有**，只是校验 live 树（`…-live-hash-mismatch`）而 PG 校验 version 目录——
  位置不同、覆盖等价。

**成因**：写缺口的人是从强侧读出实现、把强侧的错误码抄进 `absent` 锚，再去弱侧 grep。
弱侧只要用了自己的命名，grep 就落空，于是「做了但名字不同」被记成「没做」。

**规矩**：

- `absent` 锚点要按**行为**取，不要按**强侧的字面量**取——能落到「哪个函数在哪个位置做了这件事」
  最好；退而求其次，把两侧的候选字面量都列上。
- 读到「一侧缺 X」的账本条目，**动手前先在弱侧按行为搜一遍**（搜错误类型、搜调用点、搜测试名），
  别只搜那个字面量。
- 同一条教训的反面在本文件 §「账本的 `removeWhen` 是假设，不是事实」——**账本里所有由人写下的
  判断（`why` / `removeWhen` / `missingSide` / `absent` 锚）都是当时那个人的诊断，不是事实**。
  已经实撞过四种：removeWhen 指向不在环上的边、missingSide 记反、consequence 描述的行为不成立、
  absent 锚只认强侧命名。

## 抽公共 helper 会让「按字面量钉住某一侧」的守卫**静默失效**（同上）

把两侧各写一遍的判定抽成一份中立 helper，是本 RFC 要的方向；但**判定字面量随之离开了被点名的文件**，
于是「弱侧文件里不得出现 X」这类 `absent` 判据**恒真**、守卫绿着失效——它此后再也拦不住任何东西。

**处置（本仓已实践）**：抽完 helper **先跑一次守卫确认它红了**，再去销账。红出来的应当同时有两类：
「缺口已补」（弱侧文件现在含有那些字面量）与「有判据一侧锚点漂移」（强侧原函数名已不存在）。
**两类都没红 = 判据已经失效**，这时候删条目等于把守卫连同债一起丢掉。

## `allowGrowth` 是**一次性**的，而「落产物 → CI 报红 → 跟进修复」这个节奏**必然**让它过期（2026-09-07 连撞四次）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

棘轮的设计是：许可授权**这一个 commit** 的上涨，**下一个 commit 没涨就必须删掉它**。设计是对的。
但它与一个很常见的工作节奏正面冲突：

> 落一笔带许可的账本产物 → 推 → CI 报出别的红 → 补一笔跟进修复 → **那笔跟进提交没涨，许可当场过期**。

只要还需要跟进修复（大波次几乎必然需要），这条就会红。一天之内我撞了**四次**，每次都要多花一个 CI 循环。

**2026-09-10 第五次**，形状略有不同、更容易漏：跟进提交是一笔**只改一个测试文件**的热修
（修一处守卫锚点），主观上跟账本毫无关系，于是根本没想到上一提留着许可。红出来的位置也毫无
提示性——`Backend tests (ubuntu-latest shard 6/8)`，与那个测试文件八竿子打不着。
**结论：判据要对每一次 push 都跑，不分「这提跟账本有没有关系」。**

**处置（按可靠性排序）**：

1. **把「删许可」当成跟进提交的固定动作**——凡是上一提开过 `allowGrowth`，下一提**无论改什么**
   都顺手把它删掉、把上涨理由折进该条目的 `why`（理由要长期保留，不能随许可一起消失）。
2. **删完不是「重算 `contentDigest`」就够了——必须重跑一次普查。**（2026-09-07 实撞，
   这是同一个形状的**第五次**）我删掉三条许可后只重算了 `ledger-baselines.json` 自己的
   `contentDigest`，推上去 **N1b「RFC-317 subset ledgers project into canonical owner/import/facade
   truth」当场红**：这份治理产物的内容还要**投影进其他 canonical manifest**，改了它就等于改了投影源。
   正确动作是在 HEAD 的只读导出上跑 `bun run scripts/architecture-census.ts --write --snapshot-sha HEAD`
   再把产物整批拷回——`architecture:write` 会把 digest 与投影一起重算，手改两样都不会。
3. 如果确实还会继续涨（后面还有波次要落），**不要反复开关许可**——把那几笔攒到一起落一次，
   或者干脆等波次收尾再采一次普查。反复开许可 = 反复过期。

**判据**：`git show HEAD:architecture/ledger-baselines.json | grep -c '"allowGrowth"'` ——
**每一次** push 之前看一眼（不是「账本笔才看」，见上面第五次），非零就问自己「这一提涨了吗」。

⚠️ **别写成 `grep -c allowGrowth`**（2026-09-10 实撞）：这份文件的 `note` 字段本身就在正文里
解释 `allowGrowth`，裸词恒能命中一次，于是判据**永远返回 1**、永远像「上一笔留了债」。
必须带引号匹配 **JSON 键**（`"allowGrowth"`）才数得到真条目。

## 本地跑多个测试文件**必须带 `--isolate`**——CI 就是这么跑的，不带会看见一片假红（2026-09-10 实撞）

`.github/workflows/ci.yml` 的 backend 分片跑的是：

```
bun test --isolate --randomize --seed="$BUN_TEST_SEED" --shard=N/M …
```

**`--isolate` 让每个测试文件在自己的上下文里跑**。不带它，bun 把多个文件放进**同一个进程并发**
执行，于是本仓所有**进程级全局态**都会互相踩：

- `routes/registry.ts`（RFC-640 起 `platform/http/routeRegistry.ts`）的路由元注册表——`rfc305-architecture-lock` 在 `beforeEach`/`afterEach`
  里清空它，会把并发跑着的 `rfc190-overview-route` 刚 `createApp` 建好的
  注册表清空，后者当场 `declared operation has no mounted binding`；
- `db/providerSchema.ts` 的 `activeProvider`——`createPostgresqlDatabaseClient()`
  （**生产代码**，`postgresqlDatabaseClient.ts:307`）会把它翻成 `postgresql`，并发跑的 SQLite
  用例随后就去查 `agent_workflow.users`，报 `no such table`。（RFC-395 I-b 起这条全局态已删除。）

**这不是仓库缺陷**：生产 daemon 一个进程只跑一个 provider、只装一次路由；CI 带 `--isolate`
也从不暴露。是**本地命令写错**。

**实撞代价**：我用 `bun test <33 个文件>` 做失败归因，看到 18~19 条红，还在 HEAD 上跑同一份
清单做了对照（base 也红 19 条），于是判成「既有的跨文件干扰」并写进了提交信息
（`b3162f6c8`，那句根因描述**不准确**——真正的原因是漏了 flag，且两种机制我只认出一种）。
加上 `--isolate` 之后**同样 33 个文件 396 pass / 0 fail**。

**规矩**：

- 本地一次跑多于一个文件，命令一律是 `bun test --isolate <files…>`；
- 单文件跑可以不带（没有并发对象），但带上也无害，建议养成习惯；
- 看到「合跑红、单跑绿」先加 `--isolate` 重跑**再**下任何结论——那不是 flaky，也不是别人留的债，
  多半就是这条。这和「绝不允许『重跑就过了』作为通过依据」不冲突：这里换的是**命令**，
  不是碰运气再来一遍。

**不带它还可能无限挂起**（2026-10-20 RFC-381 实撞）：本地 PostgreSQL 补跑 288 个文件时漏了
`--isolate`，前面文件没释放的守护进程心跳计时器、全局 WS 重校验钩子留在进程里，先让
`rfc212-revalidation-behavior` 的一条用例超时（单跑 15 pass），随后某个文件的 Promise 再也没有
resolve：进程 0% CPU 挂了 2.5 小时，日志只剩心跳 WARN。加上 `--isolate` 后同一份清单正常跑完。
长时间的本地命令给一个墙钟上限，挂起时能自己退出（macOS 没有 `timeout`，可用
`perl -e 'alarm 3000; exec @ARGV' bun test --isolate …`）。

**本地只开 PostgreSQL lane（`AW_TEST_PROVIDERS=postgresql`）补跑时的两种已知假红**（2026-10-21 RFC-389 实撞）：

- `rfc311-perf-guards` 的收尾检查要求 SQLite 与 PostgreSQL **两条 lane 同跑**做跨引擎对比，只开 PostgreSQL 必报
  `AC-11 只完成了 0 / 8 条路径的跨引擎对比`（未命名失败）。这个文件要用 `AW_TEST_PROVIDERS=sqlite,postgresql` 单独跑。
  同理，`rfc359-w5-composition-root-route-surface` 只有两条 lane 都到齐才逐字比对路由面，单 lane 会「绿」但没比。
- `rfc359-w6-t26-postgresql-plan-audit` 的「热计数走 index-only scan」在多组 `bun test` 并发压同一个 PostgreSQL 时，可能退回
  `Bitmap Heap Scan`（用例自己执行 `vacuum analyze`，并发负载下可见性映射没跟上）。单独重跑即过；归因时先单跑这个文件，别据此怀疑改动。

## `GIT_DIR` 会**盖过 `git -C`**：一轮带它的 `bun test` 把测试夹具的提交打进了真仓库（2026-09-10 实撞）

**损失**：main 上凭空多出一笔提交，作者 `Execution Chain Fixture <execution-chain@example.test>`，
message 是 `fixture`，内容是把 `README.md` 从 330 行删到 1 行；同时留下一个 0 字节的
`.git/index.lock`，让此后所有 `git add` / `git commit` / `git reset` 全部 `fatal: Unable to
create index.lock`。所幸没推出去。

**机制**（三件事叠加，缺一不成立）：

1. 我为了给一批失败做归因，按上文普查配方把 `GIT_DIR=<真仓库>/.git` 导出给了**一整轮
   `bun test`**——配方本意只覆盖普查脚本与架构守卫（纯文件读，无害），我把作用域放大了。
2. `rfc359-w5-t21b-execution-chain` 这个夹具在临时目录里 `git init`，然后
   `git add README.md && git commit -m fixture`。
3. **`GIT_DIR` 的优先级高于 `-C`**：`-C` 只改工作目录，仓库位置仍以 `GIT_DIR` 为准。
   于是 `init` 建的是临时仓库，而 `add` / `commit` 打进了真仓库。

**不只是测试卫生问题**：daemon 给每个任务 spawn 的正是 `git -C <任务工作树> …`。只要 daemon
进程的环境里带着 `GIT_DIR`（从 git hook 起的进程、或有人在 shell 里 export 过），**所有任务的
git 操作都会写错仓库**——不报错、不告警，只是悄悄打到别处。

**已修**：`util/git.ts` 的 `nonInteractiveGitEnv()` 现在把 `GIT_DIR` / `GIT_WORK_TREE` /
`GIT_INDEX_FILE` / `GIT_OBJECT_DIRECTORY` / `GIT_ALTERNATE_OBJECT_DIRECTORIES` /
`GIT_COMMON_DIR` / `GIT_NAMESPACE` 从**继承的环境**里清掉（值置 `undefined` = 这次 spawn 不带）。
调用方经 `opts.env` **显式**注入的同名变量不受影响——`snapshotFullState` 的临时索引
（RFC-130 D25 的 `GIT_INDEX_FILE`）继续照常工作，判据在
`rfc359-w57-git-env-repo-isolation.test.ts` 里正反两面各钉一条。

**清理姿势**（同样实撞过一遍）：

- 那笔提交**未推**、且工作树里的 `README.md` 还是原文（只有 HEAD 与 index 被改坏），所以
  `git reset --soft <上一笔>` + `git reset -- README.md` 就复原了——`--soft` 不动工作树与
  暂存区，共享工作树上其他 session 的在制品毫发无伤。**不要用 `reset --hard`**。
- `index.lock` 判死锁看三件事：**0 字节**、mtime 与事故时刻吻合、`ps` 里没有任何 git 进程。
  三条齐了才手动删；缺一条就等，别去抢别人正在跑的 git。

**规矩**：`GIT_DIR` / `GIT_WORK_TREE` 这类变量只能**贴着单条命令**写
（`GIT_DIR=… git rev-parse …`），永远不要 `export` 给一段会跑测试的 shell。

## 普查产物钉的是**源码摘要**：删掉一行 import 也会让 N1b 红（2026-09-10 实撞）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

上一条讲的是「账本涨了要重采」，这一条讲的是更常被漏掉的那半：**任何触及
`packages/\*/src/**` 的提交都要在同一提里重采普查\*\*，与改动大小无关。

实撞：我为了修 CI 推了一笔纯修复——`review.ts` 换成 drizzle 的 `count()`、
`taskAuthorization.ts` 删掉一行变成未使用的 `or` import。行为测试、lint、format、
`tsc --noEmit` 全绿，于是我推了。CI 上 **N1b「the seven canonical manifests and report are
exact generated projections」当场红**，而且是 ubuntu 与 macOS **两个分片同时红**（同一条用例，
分片号不同只是因为两个 OS 的分片总数不同——8 vs 4）：

```
"sourceDigest": "sha256:ac1e14…"   ← 产物里存的（上一次重采时算的）
"sourceDigest": "sha256:4a08e7…"   ← CI 现算的
```

**根因**：`module-symbol-owners.json` 的 `canonicalProjection.sourceDigest` 是对**源码文件内容**
取的摘要，不是对「符号表」取的。删一行 import 就换了摘要，哪怕导出的符号一个没变、
owner 一个没动。同理：改注释、调整 import 顺序、prettier 重排，都会让它前移。

**规矩**：把重采并入「改了 `src/` 就要做」的固定收尾，判据不是「这次算不算重构」，而是
`git diff --cached --name-only | grep -q '^packages/.*/src/'`。真值只有一个来源——在 HEAD
只读导出上跑 `bun run scripts/architecture-census.ts --write --snapshot-sha HEAD`（配方见上文
「谁重采，谁就把别人当时的在制品一并记进账本」），把 8 份产物 + `status.md` 整批拷回来。

**代价不对称**：漏采 = 全员主干红一轮 + 一笔补提；多采 = 几个 digest 前移、零风险。
拿不准就采。

## `PostgresqlDatabaseClient` **不是** PostgreSQL 客户端类型——「吃这个类型」不是分叉的证据（2026-09-08 实测）

它是 drizzle 的 **sqlite-proxy**：`SqliteRemoteDatabase<typeof schema> & { $provider, $generationId }`，
**结构上是 `ProviderNeutralDatabase` 的子类型**。也就是说：
（RFC-395 I-b 更正：它现在是原生 `BunSQLDatabase`；provider 中立的代码一律写 `PersistenceDb`，下面的判断方法仍适用。）

- 一个函数的签名写着 `db: PostgresqlDatabaseClient`，**只说明它被这么标注了**，不说明它做了任何
  PostgreSQL 专属的事；它的函数体很可能一行方言都没有，换成 `ProviderNeutralDatabase` 直接就能用。
- 反过来，`PostgresqlResourceCatalogTransaction` 这类由它派生的事务类型
  （`Parameters<Parameters<PostgresqlDatabaseClient['transaction']>[0]>[0]`）也一样——
  名字里有 `Postgresql` 不等于语义上绑定 PostgreSQL。

**实测影响**：一把刀按「吃 `PostgresqlDatabaseClient` = 真分叉」筛过一遍 13 个文件，
用这条事实复核后**有 4 个被重新归类成误名**（一份中立实现顶着 provider 的名字与类型标注）。

**判据**：判一处是不是真分叉，看**函数体里有没有方言 / 有没有第二份实现**，
不要看**类型名**、也不要看**文件名**。本文件另有两条同族教训——
§「`sqlite-core` 的 import 不是一律有毒」与 §「T17 的 provider 命名文件数不等于实现分叉数」。

## 文件头写着「这里是唯一的一份」**不是证据**（同上）

`resourceVisibility.ts` 的头注释自称「这里是唯一的一份」。实测：它的四个主题里**有三个**在
`sqliteResourceGrantRepository.ts` 里存在**逐字节的副本**，而且**两份在同一个进程里都活着**
（中立那份喂授权应用，副本被三个 legacy 调用点直接调用）。

两本账本都看不见它：T17 只看**文件名**；成对账本要求**同目录同词干**，而另一侧叫 `resourceVisibility`。

**规矩**：把「某某已经合一了 / 只有一份了」当结论之前，**自己 grep 一遍函数名**。
写下那句话的人当时可能是对的，也可能只合了一半——注释不会随代码演进自动作废。
发现不符时，**把原句留着、在后面追加更正**，别直接删——删掉会连同「这里曾经骗过人」这个信息一起丢掉。

## `dbTxSync` 在 PostgreSQL 上是**静默 no-op**：写既不落库也不报错（2026-09-08 实测）

> **2026-12-23 更正（RFC-735）**：`dbTxSync` 没有生产读者，已删除；业务写事务一律走
> `databaseSessionFor(db).transaction`，两个引擎同一条路。下面记的是它还在时的事，教训对任何同步写法仍成立。

`dbTxSync` 是 bun:sqlite 的同步事务面。把它跑在 PostgreSQL 客户端上时——PG 客户端是
drizzle 的 **sqlite-proxy**，它的 `transaction` 是**异步**的——`dbTxSync` 拿到一个
**未 await 的 Promise** 就返回了：**事务体里的写既不落库，也不抛错。**

**后果比「降级」严重**：账本里所有标着「钉死、暂时保留」的 `dbTxSync` 站点，在 PostgreSQL 上
**不是「能用但不理想」，而是整条路径死掉**。读到「这处钉死了，PG 上走另一条路」这种说法时，
要去确认**真的有另一条路**，而不是这一条在 PG 上静默失效。

**连带**：给这类路径写测试时，夹具**不能**用生产入口播种（`createAgent` / `createWorkflow` 之类，
它们内部就走 `dbTxSync`）——在 PG 上什么都不会写进去。要用直接 `insert` 播种。

## 账本的扫描正则漏掉泛型调用：`dbTxSync<T>(…)` 隐形（同上）

同步事务面账本用 `\bdbTxSync\(` 扫站点，**匹配不到带泛型参数的调用** `dbTxSync<T>(…)`。
实测全仓有 **5 处**这样的隐形站点，其中一个文件（`sqliteResourcePackageMaintenance.ts`）
**从来没在账本里出现过**。

> 谁想加一个 SQLite-only 事务而不惊动账本，只需要打一对尖括号。

已改成 `\bdbTxSync[<(]`。**一般规律**：用文本正则扫调用点的守卫，判据里必须把
**泛型实参**（`f<T>(`）、**可选链**（`a?.f(`）、**跨行调用**（`f(\n`）都想一遍——
少想一种就等于给出一个零成本的绕过方式，而绕过它的人**不需要有恶意**，写顺手了就绕过去了。

**顺带一提**：这条与本文件 §「守卫的 absent 锚点只写强侧的字面量」是同一族——
**按文本匹配的判据，漏的永远是「同一件事的另一种写法」**。

## 组合根的「装配未完成」占位：先分**可选参数**还是**模块局部槽**（2026-09-08 实测）

组合根里 `X is not composed` / `X-not-bound` 这类占位有**两种完全不同的形状**，处置手法不通用：

- **可选参数**（`foo?: T` + 进门 `if (!foo) throw`）：处置是**改必填**。
  验证方法是 grep 全仓有没有第二个传值点；类型层证据是 TS2345 / TS2739。
- **模块局部槽**（`let x: T | null = null` + 后面某处 `x = …` + 闭包里 `if (x === null) throw`）：
  **没有调用点可 grep**，上面那套方法完全不适用。这类的成因是**同一作用域内的循环依赖**
  （A 的构造要用 B，B 的构造要用 A），先用 `null` 占位、之后回填。

**模块局部槽的正解是词法作用域，不是「改必填」**：判别式是「**环的另一端在不在同一个函数作用域里**」。
在，就让闭包直接引用**后面那个 `const`**——JS 的闭包本来就允许引用声明在后面的绑定，
只要**执行时**已初始化即可。槽位、回填那一步、以及那句 throw **三样一起消失**。

**而且这个证明更强**：可空槽位你把回填那行删掉，代码**照样编译得过**（只是运行时炸）；
换成词法引用之后**根本没有"回填"可删**，删掉声明就是 **TS2304 `Cannot find name`**。
17 处占位里 16 处是这一类，实测证据就是 TS2304 而不是 TS2345。

**代价**：词法引用把「A 必须在 B 之后求值」变成了运行时约束。要用一条测试钉住求值顺序
（把引用改成**急切**求值，应当抛 `ReferenceError: Cannot access 'x' before initialization`）。

**探针写法的坑**：拿 `void x` 当 TDZ 探针**没用**——Bun 的 transpiler 会把它当死代码消掉，
TDZ 根本不触发。必须是一次**真实读取**（传参、取属性、放进对象字面量）。

## zsh **不对无引号参数展开分词**——`bun test $FILES` 会把整份清单当成一个参数，**静默只跑一部分**（2026-09-08 实撞，本仓累计第 6 次同族）

```zsh
FILES=$(grep -rl ... )                       # 444 个路径
bun test --isolate tests/architecture/ $FILES   # ← zsh 里 $FILES 是**一个**参数
```

bash 会分词，**zsh 默认不会**。于是那 444 个路径被当成一个不存在的过滤器，
bun **不报错**，只跑了 `tests/architecture/`——输出看起来完全正常（`Ran 623 tests across 62 files`），
而你以为自己跑了 500 多个文件。

**这次的代价**：我据此判定「全量验证通过」并推上主干，CI 随后在
`rfc345-resource-acl-facade-retirement`（一条只存在于 `tests/` 根、不在 `tests/architecture/` 下的
守卫）上转红。**验证的静默降级比红本身危险得多**。

**正确姿势**（任选，别再用无引号变量）：

```zsh
grep -rl ... > /tmp/files.txt
xargs bun test --isolate < /tmp/files.txt          # 最稳、且跨平台
# 或 zsh 显式分词：
bun test --isolate ${=FILES}
# 或用数组：
FILES=( ${(f)"$(grep -rl ...)"} ); bun test --isolate $FILES
```

⚠️ **别写 `xargs -a <file>`**：`-a` 是 **GNU 扩展**，macOS 自带的 BSD xargs 不认，直接报
`xargs: invalid option -- a` 并打印 usage——而它的**退出码看起来像正常失败**，
套在 `until grep -q "Ran .* tests"` 这类等待里就会静默空转。用 `< file` 重定向，两边都行。

**自查**：跑完看**文件数对不对**。`Ran N tests across M files` 里的 M 必须和你给的清单长度相符——
这一条比看 pass/fail 更早暴露问题。

**同族**（都是 zsh 与 bash 的差异，都会静默降级）：

- `grep --include=*.ts` 无引号 ⇒ zsh 当 glob 展开，`no matches found` 直接中止命令；
- `cmd | head -N` 之后拿 `$?` 或计数下全称结论（见本文件另一条）。

## 源码里混进裸 NUL 字节 ⇒ **grep 把整个文件当二进制，所有文本守卫对它集体失明**（2026-09-08，本日第二次）

写复合键分隔符时直接落了字面 `\0`（不是 `\u0000` 转义）。后果链条：

- `tsc` 通过、两个引擎都接受、**所有测试全绿**；
- 但 `grep` 判定该文件为 binary，**在里面什么都找不到**；
- 于是**每一条扫这个文件的源码文本守卫都变成零预言力**——不是红，是**静默失明**。

这是「改名会静默缩小守卫语料」那一族的**内容版**：不是有人改了名字，是**文件内容让它退出了语料**。
本仓今年已撞两次（另一次是测试文件里 3 个 NUL 让 git 把它当二进制）。

**规矩**：分隔符 / 控制字符一律写**转义**（`\u0000`），不要落字面字节。
批量改完后扫一遍：

```bash
grep -rlIP '\x00' packages/backend/src packages/backend/tests || echo "clean"
# 或：file packages/backend/src/**/*.ts | grep -v 'text'
```

## 先红后绿的第二个用处：**发现自己对"现状"的假设是错的**（同上）

一把刀按「重复项应当落成 2 行」写了用例，**打在未修改的代码上就红了**——现状根本不是那样：
同一批里重复的 id 在**批量化之前**就已经会撞唯一约束抛错。

如果没有这一步红，它会照着错误的假设去「修」，把一个**显式抛错**悄悄改成
**「投递莫名少一条」**——从响亮的失败变成沉默的数据缺失，是更坏的结局。

**规矩**：先红后绿不只是「证明我的修改有效」，更是「**证明我对现状的理解正确**」。
用例第一次跑出**意料之外的颜色**时，先去查现状，别急着改代码让它变绿。

## 切并发刀的路径域之前，先查**消费者集合**（同上，我自己踩的）

我给一把刀列了 5 个目标文件，同时在**同一条消息里**禁掉了 `cli/start.ts`。结果其中 2 个文件
是**跨阶段的延迟绑定原语，各有一个消费者就在 `start.ts` 里**——结构上根本动不了，
而且只改一边会让两个 daemon 的装配形状不一致，比现状更糟。

**规矩**：切路径域时，对每个目标文件先 `grep -rn '<模块名>' packages/backend/src` 看消费者落在哪。
消费者跨进禁区的，要么把禁区一起划进来，要么这一刀就别列它——**列了等于让刀白跑一趟**。

## 守卫的正则按**错误消息措辞**认账，改个说法就逃逸（同上）

`server.ts:2525` 有一处 fail-closed 与被账本记着的那处**结构完全相同**，但账本不数它——
因为它的消息写的是 `'task catalog requires the digital employee runtime'`，
既不匹配 `marker` 正则（`not-bound|not-composed`）也不匹配 `prose` 正则（`is not composed` 等）。

守卫头注释里担心的「改个名就逃逸」**在树里已经是现实**了。而 `holder` 那条通道也盖不住它，
因为那个值是**属性**不是 `let`。

**一般规律**：凡是按**自然语言措辞**取语料的守卫，都有这个洞。设计时要么改成按**结构**认
（AST 上「一个 fail-closed 分支 + 抛出」的形状），要么接受漏检并把它写进头注释——
**别让读的人以为那个数字是全集**。

## 判据守卫的 `identifier` 锚点用**整文件作用域**，会把 `import` 也算成命中（2026-09-08 实撞）

「某处必须有 X 这道门」类的守卫，锚点若只写「文件里出现标识符 `X`」，那么**删掉那句门调用、
只留下一条没用的 `import { X }`，守卫照旧是绿的**——`import` specifier 在 AST 里也是一个
`ts.Identifier`。

实撞：给「SQLite 侧补上的门」写自证用例，第一版**删掉门调用后没红**，就是被残留的 import 骗了。
把锚点收窄到「`createSqliteResourcePackageApplyArtifactRecovery` 的 `rollForward` 函数体之内」
再跑，自证当场红。

这是本仓已知的「把逻辑抽成辅助函数让守卫看不见」那条陷阱的**反向变体**：
那条是**真有门但守卫找不到**（假红），这条是**门没了但守卫还找得到**（假绿）。假绿危险得多。

**规矩**：`identifier` / 字面量锚点必须落到**那道门该在的那个函数体**上，不能是整文件作用域。
写完用「删掉门调用」这一个变异自证一次——**这条自证是锚点作用域的唯一检验**。

## 又一例「测试在给死代码续命」：还带着一条不过新门的旧臂（同上）

`convergeResourceBundleApplies`（`platform/persistence/sqlite/legacyResourcePackageBundleApply.ts:630`）
**零生产调用方**，只有测试引用。危险点在于它**自带一条 committed roll-forward 臂，且不过新加的那道门**
——哪天有人「复活」它，仓里就凭空多出第三份实现，而且是没有门的那份。

**规矩**：清点死代码时，除了「有没有生产调用方」，还要看它**内部有没有绕过现有守卫的分支**。
零调用方 + 有绕过分支 = 优先删，不要留着。

## 变异不红，可能是**断言被它自己要变异的东西把门**（2026-09-08 实撞）

给一条「SQLite 侧要发 `INDEXED BY` 索引提示」的用例做变异：把 `indexHint()` 改成返回空串。
**第一次跑 0 fail。** 查下去是用例自己的两个缺陷：

1. **自我把门**：断言写成「**如果**渲染里有 `indexHint`，那就检查它对不对」——变异把
   `indexHint` 变没了，于是那条断言**自己把自己关掉了**。变异体越彻底，检查越不执行。
2. **预言错了对象**：原本用 `EXPLAIN QUERY PLAN` 判断有没有走索引。而在**空的内存库**上，
   planner 本来就会选那条覆盖索引——加不加提示计划都一样，**这个预言根本不区分**。

改法：判据换成「**实际执行的语句文本**里必须出现 `INDEXED BY`」，并按 `engine.isolation` 分支
（只在需要它的引擎上断言）。改完变异当场红。

**规矩**：

- **断言里不要出现被变异的那个符号做条件**。`if (用了X) expect(X 对)` 是空断言；
  要写成 `expect(渲染结果).toContain(X 的效果)`。
- **变异不红先怀疑用例，别急着下「此处不可达」的结论**——本仓另有先例是真不可达，
  但那要在排除「预言力为零」之后才成立。
- **`EXPLAIN` 类预言在空库 / 小库上常常不区分**：planner 在任何一种写法下都选同一个计划。
  要判「有没有发出某个提示」，判**语句文本**比判执行计划可靠。

## 能力矩阵的条目也可能**跨引擎不等价**（同上，`greatest` 实撞）

`EngineCapabilities` 的存在意义是「引擎差异只在这里表达一次」。但矩阵里的一项**本身**也可能
在两个引擎上语义不同：`greatest(a, b)` 渲染成 SQLite 的多参 `max` 与 PG 的 `GREATEST`，
而**两者对 NULL 的处理相反**——SQLite 传播 NULL，PG 忽略 NULL。矩阵不替调用方兜这件事
（该 `COALESCE` 还得自己 `COALESCE`）。

更糟的是它此前**在两个引擎上都没有一条真实执行断言**，而矩阵自己写明的纪律是
「每一项在两个引擎上各有一次执行断言」。**纪律写在注释里不等于被执行。**

**规矩**：往矩阵加算子时，除了「两边都能跑」，还要显式钉住**边界语义**——NULL、空集、
类型提升、排序中的 NULL 位置。这些正是两个引擎最常分家的地方，而且不写用例就永远不会有人发现。

## 双引擎对拍：**别预设哪个引擎会红**——两个方向都实证出现过（2026-09-08）

写双引擎对拍时很容易先入为主地假设「PostgreSQL 那半会红」（因为 PG 是后接的、隔离更弱）。
本仓两个方向都真实发生过，取决于缺陷属于哪一类：

- **PG 红 / SQLite 绿**：缺陷是**弱隔离**。SQLite 的中立会话是「进程内单写者租约 +
  `BEGIN IMMEDIATE`」，两笔写事务之间根本没有交错窗口，连**表达**这类时序都不行；
  同一段代码搬到 PG 的 READ COMMITTED 上就是丢更新。W8 的「读—改—写中间不锁」6/6 全是这个形状。
- **SQLite 红 / PG 绿**：缺陷是**同步包装器**。裸 `db.transaction(async …)` 在 bun:sqlite 上，
  async 回调在第一个 await 处被当作已返回并 COMMIT ⇒ 抛错也不回滚；而 PG 客户端本来就是 async，
  驱动自带事务**从一开始就是原子的**。W11 把裸事务改中立原语时，基线红的全是 SQLite 那半。

**规矩**：写对拍时**两个引擎的那一遍都不是冗余**——各自钉的是不同类的缺陷。
看到「只有一个引擎红」不要当成用例写坏了，先判它属于上面哪一类；两类都说得通才叫查清楚。

## lint / 格式要在**最终形态**上跑，不是在中途跑（2026-09-10 实撞，把主干推红）

一次改动做了四轮搬移（判据从模块里抽出 → 放公共面 → 被守卫拒 → 落到共享词汇层 → 并进既有模块）。
我在**第二轮**跑过 `eslint --max-warnings 0` 并且是干净的，之后就没再跑；而 `or` 这个 import
是在**最后一轮搬移**中才变成未使用的。CI 上一条 warning 即红（`--max-warnings 0`），主干因此被我推红。

**规矩（2026-09-10 同日第三次踩后收紧）**：收尾**直接跑 CI 的那四条命令本身**——

```bash
bun run format:check && bun run lint && bun run typecheck && bun run depcheck
```

不要再对「本次改动的文件清单」跑逐文件 `prettier --check` / `eslint`。同一天我因此连踩三次：

1. 第一次 —— 中途跑过 eslint 就没再跑，最后一轮搬移让 `or` 变成未使用；
2. 第二次 —— `bunx eslint <files> --max-warnings 0 | tail` 的退出码被**管道吞掉**了
   （管道的退出码是 `tail` 的），`&& echo OK` 照样打印，我据此判绿；
3. 第三次 —— 先跑 prettier、再按 eslint 的提示修剪 import、**只重跑了 eslint**，
   单元素 import 留成多行形态，CI 的 `format:check` 判红。

三次的共同点都是「**清单/顺序**出了问题」，而四条整仓命令没有清单、也不吃顺序：改完再跑一遍
就是最终态。代价是几十秒，挡住的是一次全员红 + 一笔补提。
（本仓 RFC-140 事故同源：一个 unused import 就双 OS 红。）

## `count(*)` 在 PostgreSQL 上回来是**字符串**——裸 `sql<number>` 没有 mapper（同上）

`count(*)` 在 PG 里是 **int8**、`sum(bigint)` 是 **numeric**，两者都超出 IEEE754 安全整数范围，
驱动按规范原样交回**字符串**。而 ``sql<number>`count(*)` `` 只是 TypeScript 的断言，**运行时没有
任何转换**：SQLite 上一直是 number，PG 上是字符串，于是 `total + 1` 变成字符串拼接、
JSON 响应里 `3000` 变成 `"3000"`、分页与配额判断被静默改写。

**修法**：走 drizzle 的 `count()`（等价于 ``sql`count(*)`.mapWith(Number)``），
自定义聚合显式 `.mapWith(Number)`。本仓有守卫钉这条
（`rfc349-postgresql-numeric-projection`），例外要在 `DECODED_BY_CALLER` 里写明谁负责解码。

**注意一个自我麻痹**：我当时在外面裹了 `Number(...)`，结果是对的，所以行为测试全绿——
但守卫仍然（正确地）拒了这个模式，因为**下一个人把那层去掉就静默出错**。
守卫钉的是形状，不是这一次的结果；绿了不代表该这么写。

## 把既有用例接上 `describeEachProvider` 时，**先算「派生开销 vs 断言余量」**（2026-09-10 实撞）

W55 首次给两条调度器回归锁加上双引擎，两条当场在 PostgreSQL 上红。**只有一条是真缺陷**：

- **真缺陷**：`ORDER BY` 缺失。用例读回 `node_runs` 后直接按数组序断言 `[[0,'failed'],[1,'failed']]`，
  SQLite 上扫描序碰巧等于插入序，PG 上不是。补 `.orderBy(asc(nodeRuns.retryIndex))` 即绿。
  **这类是本 RFC 的正靶心**——同一段代码换引擎就出错结果。
- **不是缺陷，是余量没了**：另一条断言「两个写者的子进程生命期重叠」，靠的是
  「相邻节点派生间隔 < 写者时长」。实测同机同用例：SQLite 泳道派生间隔 **~170ms**、
  PostgreSQL 泳道 **~700ms–1s**（PG 测试拓扑走完整 HTTP 应用 + 真库往返）。写者时长 300ms
  于是在 PG 上恒不重叠。两侧隔离都生效、锁序未变——**变的只是一次派生要多久**。

**规矩**：把一条**依赖时序**的既有用例接上双引擎前，先量两件事：

1. 该断言的余量是什么（「A 必须在 B 结束前开始」⇒ 余量 = B 的时长 − A 的启动延迟）；
2. 两个泳道的**同一段开销**各是多少。PG 泳道往往贵一个量级——不是因为 PG 慢，
   是因为它的测试拓扑更重（完整应用装配 + 网络往返 vs 进程内直连）。

余量不够时**优先把余量做成结构性的**（拉大被测时长直到 ≥ 2× 最坏开销），并把**实测数字**
写进常量声明处。**不要**按引擎分叉常量——那等于承认两个引擎语义不同，而事实并非如此。
也不要一路往上抬数字：下次再红先查开销为什么涨（同 `rfc321-cached-repo-refresh-credential` 的教训）。

## 分辨「runner 慢了」与「这一条挂住了」：看**同分片邻居的耗时**（2026-09-08 实撞）

CI 上一条用例撞满超时时，最容易的解释是「CI 机器慢」，处置就是抬超时。本仓的
`rfc321-cached-repo-refresh-credential` 被这么抬过两次（5s → 60s → 120s），两次的理由都写着
「整台 runner 慢了 2–4×」。**第三次撞上时一查，那个诊断是错的。**

**决定性判据是同分片其它用例的耗时**：

- 真·runner 慢：**所有**用例按比例变慢，包括同文件的邻居。
- 单点挂起：邻居**正常速度**，只有它一条爆表。

实测数据长这样（后者）：同一文件第一条 4100.73ms 绿（基线 2.7–4.6s）、第二条 120089.25ms 挂死，
同分片其余用例除一条 11.6s 的架构守卫外**全部 ≤4.1s**。同机同文件相邻两条，一条基线速度一条挂死
——runner 没有慢。

**取证姿势**（日志已下载到本地时）：

```bash
# 同文件所有用例的结果与耗时
grep -aoE "\((pass|fail)\) <describe 名> > [^[]*\[[0-9.]+ms\]" job.log
# 分片里最慢的十几条，用来定「正常水位」
grep -aoE "\(pass\) .*\[[0-9]{4,}\.[0-9]+ms\]" job.log | sed -E 's/.*\[([0-9]+)\.[0-9]+ms\]/\1 &/' | sort -rn | head -12
```

再用**时间戳空窗**定位挂点：把日志按行首时间戳解析出来，找 ≥20s 的间隔，看空窗**前后各是哪一行**。
上面那次的空窗夹在「冷克隆成功」与 bun 的 `killed 1 dangling process` 之间，一句话锁死了挂在哪一步、
而且 `killed 1 dangling process` 说明**有个子进程还悬着**。

**一般规律**：**抬超时前先证明「邻居也慢」。** 证不出来就不是墙钟不够，是某处没有上界——
抬多少都会再撞。本仓这一例的根因是 **git 对 `credential.helper` 子进程没有任何超时**，
会无限期等它退出（`GIT_TERMINAL_PROMPT=0` 只挡 tty 提示，挡不住助手自己卡住）。

## `| head -N` 之后不能下**全称结论**（2026-09-08 又撞，本日第二次）

实撞两次，都是同一个形状：

- `cmd | head -3; echo $?` —— 报的是 **head 的**退出码，不是 cmd 的。据此说「`tsc` 退出 0」是错的，
  真实退出码是 1（输出里没有 `error TS` 行才是那次的真相）。
- `grep -rn "batchInsertMax" src tests | head -8` —— 只看到 `capabilities.ts` 自己，
  据此说「全仓零消费者、这个能力没人用」。**是 `head -8` 截断了**：设施
  `platform/persistence/batchInsert.ts` 与 5 个消费点、一整份双引擎测试都在后面。
  由此把一件**已完成**的任务判成「只落了一半」，还据此排了工。

**规矩**：`head` / `tail` 只用于**看一眼样子**。凡是要下「有几个 / 有没有 / 全都是」这类
**全称或计数**结论，命令里就不能有 `head`——用 `wc -l`、`sort -u`、或者干脆全量输出。
判「零消费者」尤其危险：那类结论会直接导向「删掉它」或「重做它」。

## 漏 `await` 的第四档：**行为测试在两个引擎上都抓不到，只有源码守卫能抓**（2026-09-08 实测，推翻此前记载）

此前本文件记「`.run()` 不 await ⇒ PG 上静默出错、SQLite 上没事」。**「PG 红」那一半不成立。**
实测两个变异（中立事务体内摘掉围栏写的 `await`、摘掉任务铸造事务里 `taskCollaborators` 插入的
`await`），**两个引擎的行为测试全绿**——drizzle 的 sqlite-proxy `.run()` 是**急切发射**的，
它的 microtask 会被事务体后面任何一个 `await` 冲掉，于是照样赶在 COMMIT 之前落库。
（RFC-395 I-b 更正：PG 已换原生 bun-sql。直接 `await` 的 builder 是惰性的，漏了 `await` 在两个引擎上都**根本不执行**，
行为测试能抓到，`lint:promises` 也会报；经 `queryWrite(…)` 的写仍是急切发射。）

**真正的暴露面只有两条**：① **返回值**——`changes` / `rows` 变成 undefined，CAS 判定当场误读；
② **顺序**——同一事务内多条写之间的相对次序不再保证。

**推论（重要）**：这一类缺陷**写行为测试是抓不住的**，写了也只是给自己一个假的安全感。
唯一能抓的是**源码守卫**：AST 扫「中立事务体内每个 `.run()/.get()/.all()` 是否都在 `await` 下」。
本仓已有一条这样的守卫，新迁的事务体要记得纳入它的语料。
`bun run lint:promises`（`no-floating-promises`）抓的是**丢弃整个 Promise**，与这一档**不是**同一件事
——这里 Promise 没被丢，是**没被等**，值照样拿不到。

## 改名会**静默缩小**守卫的语料（同上）

W8 把 `setNodeRunStatusTx` 改名成 `setNodeRunStatusInTransaction`，而
`rfc317-transition-table-oracle` 的 `NODE_WRITERS` 里写的是旧名——**那批调用点从此不在语料里**，
守卫继续绿，预言力已经没了。

这是「零与合规同形」的一个变种，但触发方式更隐蔽：不是有人把语料扫空，是**有人改了个名字**。
本仓的守卫大量按**符号名 / 文件名**取语料，改名就是在动它们的分母。

**规矩**：改任何被守卫点名的符号名 / 文件名时，`grep -rn '<旧名>' packages/backend/tests/architecture/`
一遍，把命中的语料清单一起改。评审改名类 diff 时也照此查一遍——
**守卫没红不是证据**，它可能只是不再看那些代码了。

**同一族的另一种触发：把调用包进新端口 / 参与者**（2026-10-31 RFC-400 实撞）。collaboration 原来直接调
`setNodeRunStatusTx({ to, allowedFrom })`，改走 task-execution 的 tx 参与者后写成 `participant.set({ to, allowedFrom })`：
没有任何符号改名，被调名却从内核名变成了通用的 `set`，`rfc317-transition-table-oracle` 的 4 个站点（含 3 条表外边）随之掉出语料，
靠「语料下限」和偏离账本逐条相等两条断言报红才发现。新端口的成员名要么沿用守卫认得的内核名（本次改为
`setNodeRunStatus` / `transitionNodeRunStatus`），要么同步扩展守卫；不要为了 `set`、`run` 这类通用名去放宽扫描器。

## 用 `db.transaction` 下毒的测试，会在生产路径迁到中立原语时**停止下毒**（同上）

`rfc165-scratch-space` S8 靠 hook `db.transaction` 强制回滚来验错误路径。中立 SQLite 会话
**根本不调 `db.transaction`**（它自己发 `BEGIN IMMEDIATE` / `COMMIT`，把 client 直接交给事务体），
于是这条毒一滴都没下到。

这次它**红了**（`Received promise that resolved`），所以被发现；但那是运气——毒失效之后测试
**照样可能是绿的**，只是不再验任何东西。改法是把毒改打在真正会被调用的面上（这里改成 `db.insert`）。

**规矩**：迁移事务面时，`grep -rn "db.transaction\|\.transaction =" packages/backend/tests/` 找出所有
拿 `db.transaction` 做注入点的测试，逐个确认它们的目标路径迁走之后毒还在不在。

## 普查账本会造成「滚动红」：每笔红都被下一笔顺手修掉，同时开出新的红（2026-09-08 实撞，main 连红四提交）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`6075eb93e` / `6d098349f` / `26af7203f` / `1b5e74339` 连续四笔 CI 红，**三个不同成因**：
T17 `allowGrowth` 过期 → N1b 投影不一致 → RFC-345 门面守卫 → T17 `allowGrowth` 过期。

危险之处在于**每一个单独看都像已经处理过了**：普查是「读旧产物 + 重算 + 写回」，
下一笔提交跑普查时会顺手把上一笔的红修掉，同时因为本笔的债务变化又开出一个新的
一次性 `allowGrowth`——它在**再下一笔**上过期转红。于是账面上每笔都有人动过，
实际主干**一次都没绿过**。

更隐蔽的一层：**分片号每次都不一样**（2/4 → 4/4 → 3/4 → 2/4）。因为每笔都新增了测试
文件，守卫文件在分片间漂移。看「又是 shard 2/4 红」会以为是同一个问题复发，看「这次
是 4/4」又会以为是新问题——**分片号不携带任何信息，别拿它做归因**。

**规矩**：

- **推完必须盯到绿再推下一笔**，尤其是带普查重采的提交。连着推等于把「上一笔红没红」
  这个信息永久丢掉——后面每一笔的 CI 结果都混着前面的账。
- 归因只看**失败用例名**：`gh run view --job "$JID" --log | grep -oE "\(fail\) .*" | sort -u`。
  取 job id 要用管道给 jq，`gh run view` 本身**不支持 `--jq --arg`**（会报
  `accepts at most 1 arg(s), received 4`）。
- 判「这一刀能不能补绿」不要只跑自己改的那个守卫：普查产物被多个守卫消费，
  要在 HEAD 只读导出上跑**全量 `tests/architecture/`**，看到 0 fail 才算数。

## `allowGrowth` 一次性授权：这是第五次踩（同上，累计）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`allowGrowth` 授权的那次上涨一落地，它**当场就该删**——下一个不涨的 commit 上即判过期转红。
本仓已因此红过五次。**开豁免和删豁免必须是同一次提交的两半**，不存在「先留着，回头清」。

删它**不能只改 JSON**：`ledger-baselines.json` 会被 N1b 投影进其他清单，必须在 HEAD 只读
导出上**重跑全量普查**（`bun run scripts/architecture-census.ts --write --snapshot-sha HEAD`），
让 contentDigest 与另外几份产物的 currentSnapshotSha 一起前移。普查会
`readSeedJson` 读回旧账本并**保留人写的 `allowGrowth`**（`rfc294Canonical.ts:4067`），
所以必须先手工删掉再跑，指望普查自己清是清不掉的。

**开工自查**（30 秒，能挡住第六次）：

```bash
git show HEAD:architecture/ledger-baselines.json | grep -c '"allowGrowth"'   # 期望 0（必须带引号：裸词会命中 note 正文）
```

不是 0 就说明上一笔留了债，**先把它清干净再干自己的活**。

## 覆盖度守卫按「提到模块名」计数：**在注释里写一句文件名就算一次覆盖**（2026-09-08 实撞）

`rfc359-w5-t19d-coverage-parity` 的 `ref` 口径是「测试文件里提到该侧的**模块名或其导出符号**」。
实撞：一把刀在新对拍的**头注释**里写了一句 `postgresqlTaskRouteOperations.ts` 作为背景说明，
当场把那一对顶成 `9/2 → 10/2`、守卫转红——**而它没有给那一对加任何判据**。

守卫头注释里本来就警告过「覆盖数会虚高」，但没想到**虚高会来自文档**。

**规矩**：

- 在测试文件里写背景注释时，**不要写另一侧的模块文件名 / 导出符号**——写「PostgreSQL 侧的任务路由适配器」
  这类描述性说法，或者干脆写清「本文件不覆盖那一对」。
- 反过来，**读覆盖数时要知道它可能虚高**：一个对子的 ref 数上去了，不代表真的多了判据，
  可能只是有人在注释里提了一句。

**一般规律**：凡是「按文本出现次数」计的守卫，**注释与字符串字面量都会计入**。设计这类守卫时
要么剥掉注释再扫（本仓有几个守卫这么做），要么把口径写清并接受虚高。

## 「测试在给死代码续命」：零生产调用方，但被一条守卫养着（同上）

`postgresqlTaskLifecycleTransaction.ts` 的两个导出**零生产调用方**，唯一引用来自
`rfc359-w5-t18-…test.ts`。于是「零生产消费者」类守卫扫不出它——**测试自己就是那个消费者**。
（那两个导出随 RFC-359 W11 删除；同文件的第三个随 RFC-733 迁入 `tests/helpers/`。）

同族的更狠一例：效应观察者有两份实现，`application/*` 是生产路径、`infrastructure/sqlite*` 是死的
第二份；而 RFC-328 那条 1495 行的正确性矩阵里，**唯一锁住某条不变量的用例 import 的是死的那份**。
也就是「**被跑的那份没人用，在用的那份没人跑**」——两边都绿，两边都没意义。

**判据**：判「零生产消费者」时，**要把测试排除在消费者之外**（本仓 `rfc359-w5-adapter-production-consumer`
正是这么定义的，别退回去）。反过来，看到一份实现「有测试覆盖」时，**先确认那些测试驱动的是不是
生产路径上的那一份**——同名/同形的两份实现里，测试很容易钉错一份。

## git / 多人协作（共享工作树）

- **`git commit -- <路径>` 提交的是「工作树」内容，不是 index —— 你精心 `git add` 的那一版会被静默忽略**（2026-08-25 实撞，同一个坑连着把 main 弄红两次）。
  本仓强制「提交时带 pathspec」（`git commit -m … -- <你的路径>`），理由是共享 index 里躺着别人 `git add` 过的在制品，裸 `git commit` 会把它们一起发布。这条规则是对的，但它有一个**反方向**的后果，文档此前没写：
  带 pathspec 的提交会**重新从工作树读取**这些路径，`git add` / `git update-index` 的结果对它们不起作用。实证（30 秒可复跑）：

  ```
  git init -q . && printf 'base\n' > f.txt && git add f.txt && git commit -qm base
  printf 'WORKTREE-VERSION\n' > f.txt
  SHA=$(printf 'INDEX-VERSION\n' | git hash-object -w --stdin)
  git update-index --cacheinfo 100644,$SHA,f.txt
  git show :f.txt            # => INDEX-VERSION
  git commit -qm x -- f.txt
  git show HEAD:f.txt        # => WORKTREE-VERSION   ← index 那版没了
  ```

  **后果**：对一个**双方同改的文件**，`git commit -- <file>` 必然把对方**未提交的工作树改动**一起发布——这正是「不要替别人发布半批」想避免的事，而 pathspec 纪律本身挡不住它。
  实撞两次、症状相同：一份基线文件里躺着并发 session 尚未落地的降幅，我两次都以为自己只提了自己那一处（第二次甚至先用 `hash-object` + `update-index` 造好了只含自己 hunk 的 blob，并 `git show :<path>` 验过），提交后 main 两次红在同一条棘轮上——因为**那两步对带 pathspec 的提交毫无作用**。

  **可用的定式**（本仓禁 `stash`、禁分支、禁开发用 worktree，所以选项有限）：
  1. **能不碰就不碰**：把自己的改动挪到别的文件 / 别的行，让混文件根本不进 pathspec。
  2. **首选：临时索引 + `commit-tree`，全程不碰工作树**（由并发 session 提供，2026-08-25）。共享 index 与共享工作树是两个独立的污染源，这个姿势同时绕开两者：

     ```
     export GIT_INDEX_FILE=$(mktemp -u)          # 自己的私有索引，不动共享 index
     git read-tree HEAD                           # 以 HEAD 为底
     SHA=$(git hash-object -w /path/to/my-version.json)
     git update-index --add --cacheinfo 100644,$SHA,<path>   # 只塞自己那几个 blob
     TREE=$(git write-tree)
     COMMIT=$(git commit-tree $TREE -p HEAD -F msg.txt)
     git update-ref HEAD $COMMIT
     unset GIT_INDEX_FILE
     ```

     零副作用：对方的工作树改动一个字节没动过，也没有任何时间窗口。

     **但它有一个必须补的收尾动作**（2026-08-25 实撞，被并发 session 当面点出来）：
     `update-ref` 只挪了 HEAD，**共享 index 还停在旧 HEAD 的那份快照上**。于是从此刻起，
     别人在这棵共享树上跑 `git status` 会看到你刚提交的每一个新文件被标成
     **`D`（已暂存的删除）**，两份账本 / STATE.md 之类被你改过的文件也显示成「暂存了一版旧内容」。
     这不只是看着吓人：本仓的裸 `git commit` 提交的是**整个暂存区**，任何人手滑一次
     就会把你刚上库的文件**从 main 上删掉**——正是 CLAUDE.md 里那条「提交必须带 pathspec」
     反过来的那一面。连提 5 笔之后，我的 9 个新 spec 文件在别人眼里全是待删状态。

     收尾一句就够，**只动自己提交的那几个路径**（别用不带 pathspec 的 `git reset`，
     那会把别人真正暂存着的东西一起冲掉——实撞当时 `design/plan.md` 上就正躺着并发
     session 暂存的 RFC-323 行）：

     ```
     git reset -q HEAD -- <这次提交的每一个路径…>   # 把共享 index 里这几项刷成新 HEAD
     git diff --cached --name-status                # 复验：只应剩别人自己暂存的东西
     ```

     判据同上一条：**`git diff --cached` 是这套姿势唯一验得出 index 漂移的地方**，
     提交后顺手看一眼，别等别人来提醒。

  3. **兜底：写入 → 提交 → 写回**。把「只含自己 hunk」的版本写进工作树，`git commit -- <file>`，然后**立刻把对方那版原样写回**，并 `cmp` 验证字节相等。缺点是有一个毫秒级窗口——期间对方写同一文件就会被覆盖，所以能用第 2 条就别用它。**提交前后各留一份对方版本的副本**，写回失败就人工比对。
  4. **提交后必须复验**：`git show HEAD:<file>` 看落下去的到底是哪一版。`git diff --cached --stat` **验不出这件事**——它看的是 index，而 index 恰恰是被忽略的那一半。这一步是上面两次事故都缺的那一步。

- **在共享工作树上「顺带提交别人半批改动」：本地绿证明不了 main 绿，因为你本地一直有他们尚未提交的另一半**（2026-08-23 实撞，我把 main 弄红了）。场景是并发开发的常态：我改了一个跨模块契约（RFC-317 T31），编译器要求另一个 context 的公共类型跟着改——而那个文件工作树里已经混着并行 session 在制的 `allowedEffectKinds` 一批改动。不带上它，main 上类型不通；带上它，就等于替对方发布了半批。我选了带上，并在 commit message 里写清「附带保留」，然后**只跑了自己改动所在的那几个面 + 全仓 typecheck**——全绿。推上去 CI 立刻红在 `Lint + Typecheck + Format` 那一格：`rfc310-digital-employee-authoring.test.ts` 调用那个被改签名的函数时少了一个新增实参。那个文件对方**也**改好了，就在我工作树里躺着，只是我没提。于是本地 typecheck 从头到尾都是绿的，而 main 从来没绿过。
  **为什么本地绿骗过了所有常规检查**：`bun run typecheck` 跑的是**工作树**，工作树 = 我的改动 + 对方已提交的 + 对方**未提交**的。CI 跑的是 checkout = 我的改动 + 对方已提交的。两者的差集正是「对方未提交的那部分」，而它恰好补全了我这次携带的半批。**这个差集在本地任何命令下都不可见**——`git status` 只告诉你有文件在改，不会告诉你「你刚提交的那个签名有 7 个调用点，其中 1 个的修复还在未提交区」。
  **可执行的判据**（比「小心一点」有用）：改了任何**被跨文件引用的签名 / 类型 / 导出**之后，提交前跑一次
  `git grep -l '<被改的符号>' -- packages | xargs -I{} sh -c 'git diff --quiet HEAD -- {} || echo "未提交: {}"'`
  ——凡是引用了该符号**且**处于未提交状态的文件，要么一并提交，要么就说明你这次改动在 main 上不完整。**只跑 typecheck 是发现不了的**，因为它看的是工作树。
  **第二条**：commit message 里写「附带保留了别人的 X」时，要连带回答「X 的全部引用点是不是都在这次提交里」。携带半批比不携带更危险——不携带只是编译不过（立刻可见），携带一半是**你本地永远绿、别人的 CI 永远红**。
- **混合文件可以一起提，但要先确认它引用的符号是否也在别人未提交的改动里**（2026-08-19 实撞，与上一条同源）：我按仓规把一个双方同改的路由文件整份提交，里面带着对方新加的路由——而它 `import` 的函数定义在**另一个尚未提交的文件**里。于是主干只拿到了「引用」没拿到「定义」，`bun build --compile` 在 CI 两个 job 上直接失败（`No matching export … for import`）。**本地全程绿**：工作树里有对方未提交的那一半，构建看不出缺口，只有干净 checkout 才暴露。
  - 判据：提交混合文件前，对其中**不属于自己**的新增引用（import / 新符号）扫一眼——`rg -n "export.*<符号>" ` 看定义在哪个文件，那个文件在不在本次提交里。
  - 「同一文件混改一起提」这条规则的前提是**那份改动自洽**；跨文件的定义-引用对被拆开时，规则本身不保护你。
  - **人眼扫一遍不够——同一批提交里它漏了第二处**（同日续撞）：第一处 `previewMissionAdmission` 修好推上去，CI 下一格又红在同一形态的另一处（路由里对方新写的 `automation.drive(...)`，定义在未提交的 `composition.ts` + **未追踪**的 `missionDriver.ts`）。一次一处地被 CI 教，等于每处付一轮 20 分钟。
  - **机械判据（首选，采纳自并发 session 的建议）**：把**即将推的那棵树**做成一个临时 commit，开分离 worktree pin 上去，在里面跑 typecheck / build——干净 checkout 天然只有你提的那部分，缺定义当场全部报出来，一轮问完。这与本仓已有的「共享树上过门禁要用 pin 到自己 commit 的分离 worktree」是同一条定式的延伸；本地绿只说明**你的工作树**里那半份未提交的改动补上了缺口。
    ```sh
    export GIT_INDEX_FILE=/tmp/idx; git read-tree HEAD; git add -- <本次要提的路径…>
    T=$(git write-tree); unset GIT_INDEX_FILE; C=$(git commit-tree "$T" -p HEAD -m tmp)
    git worktree add --detach /tmp/wt "$C"
    cd /tmp/wt && bun install --frozen-lockfile   # 1546 包约 1 秒，别图省事软链（见下）
    # 再跑 typecheck / lint / format / depcheck / bun build / 目标测试
    ```
  - **别用「软链主树 node_modules」省掉那 1 秒**：workspace 包（`node_modules/@agent-workflow/shared` 等）会被链回**主树**路径，于是任何按「仓库根的相对路径」判定的检查全部误报——实测 `depcheck` 报出一条根本不存在的 `no-circular`（路径长成 `../../../../../../../Users/…`，匹配不上 `KNOWN_VIOLATIONS`），`rfc199-workflow-validation-context-ratchet` 报「少了两个 shared 源文件」。两条都是假红，且**看起来非常像真回归**，排查代价远超那 1 秒。**软链且连 `bun install` 一起省掉时，症状会伪装成「仓库被破坏」**（2026-08-19 又撞一次）：本仓依赖实际装在 `packages/*/node_modules`（顶层只有 24 项；`zod` 是 `packages/shared/node_modules/zod` → `node_modules/.bun/zod@3.25.76` 的软链），只软链顶层等于各包一个都没有，于是 typecheck 一片 `TS2307: Cannot find module 'zod' / 'jose' / 'protobufjs'`、frontend 直接 `exit code 127`。我当场误判成「谁把 node_modules 清了」，还差点在共享主仓上做多余的修复动作。**判别式（一条命令，先跑它再谈别的）**：`ls -d packages/*/node_modules | wc -l`——是 `0` 就是**你自己这棵树没装**，不是仓库坏了；主仓那边同一条命令应当是 `4`。
  - **但真正的正解是第三条路：别把那个文件带上去**（事后由 RFC-310 session 指出，我当时只想到"补完"和"让主干红着"两条）。「补齐缺失定义」是止血，代价是**你替一份没人验过的代码盖了章**——这次补完的 300 多行，事后追作者才发现在线的那位并不是它的作者，全仓 `git log -S` 显示那些符号的**首次出现就是我的 commit**，于是没有任何人能说清它跑没跑过门禁。遇到这种情形，宁可自己那部分晚提一轮：先把该文件从本次提交里摘掉、找到作者、由他连同定义一起提。
  - **补齐缺失定义 > 从主干删掉对方的引用**（当第三条路走不通、主干已经红着时的次优解）：后者要求提交一个与工作树不同的 blob（对方的行还在树上），操作面危险且等于替对方决定；前者只是把定义-引用对重新合拢，语义零改动。提完必须通报，并在 commit message 里写明「这些行非本人所写、未经其作者门禁」。
- **共享树上永远用 `git commit -- <paths>`；裸 `git commit -m` 提交的是整个索引，会静默带走别人 `git add` 过的文件**（2026-08-19 实撞，一手教训）：我用 `git add <我的三个文件> && git commit -m …` 提一批 prettier 修复，结果 commit stat 里出现 **9 个文件**——多出来的 6 个是并发 session 已 `git add`、尚未 commit 的在制改动（五个弹窗 + 一个测试文件），连同他们**还没跑完全量门禁**的状态一起上了主干。
  - 机理：`git add` 只是往索引里放东西，`git commit` 提的是**索引全部内容**，不是「我刚 add 的那些」。共享树上索引是共用的，所以别人 add 过什么，你就替他提什么。**全程没有任何提示**。
  - 症状与判据：提交后 `git show --stat HEAD` 里出现自己没碰过的文件——所以**每次 commit 后都要看一眼 stat 的文件数**是否等于自己的预期（本仓已有的「共享树全树操作」条讲的是 `git add -A` 之害，这条是它的孪生形态：即使精确 `git add`，commit 仍是全索引）。
  - 定式：**`git commit -- <path1> <path2> …`**（pathspec 形式）只提指定路径、不动索引里其余部分；提交信息照旧只描述自己的改动。
  - 事后处置：**不要为署名去 revert**。内容如果逐字正确，revert + 重提只是在共享主干上多一轮冲突面和多一轮 CI，功能零收益；正确做法是立刻通报对方（他们可能正等着自己的门禁结果决定推不推），由代码作者决定向前修还是补文档说明。
- **建 pin worktree 时用 `-p HEAD` / `HEAD~` 这类相对引用，可能把别人尚未推送的中间态一起
  钉进来（2026-08-20 并发 session 实撞）**。共享树上 `HEAD` 未必等于 `origin/main`——另一个
  session 刚提了两个还没推的 commit 时，`-p HEAD` 建出来的"基线"里就混进了他的在制品，
  于是 pin 树里报出的红（那次是 `nodeRuns` 插入缺 `createdAt` 的 typecheck 错）既不属于你、
  也不属于主干。**判据**：建 pin 之前先
  `git rev-list --left-right --count HEAD...origin/main`，两侧都为 0 才说明 HEAD 就是主干。
  **更稳的做法是根本不用相对引用**：`git worktree add --detach <显式 SHA>`——你要验哪个
  commit 就写哪个，它不随任何人的 HEAD 漂移（本仓 RFC-313 那几轮门禁与 A/B 归属都用这种
  写法，没撞上这个坑）。
  - **`origin/main` 这个引用本身也可能是过去式——pin 之前必须先 `git fetch`**（同日，我在同一堵墙上撞了**两次**）。两次症状一模一样：隔离门禁报出一条红，而那条红**早就被主干修好了**，只是我 pin 到了它之前。第一次是 i18n 的字面 markdown（`bb88bf9d` 已修），第二次更深——被我 pin 掉的正是并发 session 刚落的**同族测试修复**（`43d48949`），于是我"发现"的回归其实是自己把时钟拨回去造出来的。完整写法是先 fetch、再把 SHA 落成变量：
    ```sh
    git fetch origin main -q
    BASE=$(git rev-parse origin/main)          # fetch 之后再落，别用 HEAD
    git read-tree "$BASE"; git commit-tree "$T" -p "$BASE" -m tmp
    ```
  - **这类红最贵的地方是它伪装成正经工作**：它看起来像新破损，第一反应是"顺手修掉"——真去修就等于把已修好的东西又改一遍，还可能覆盖掉别人的正解。**动手前先问一句"它是不是已经被修过"**，一行命令可判：
    ```sh
    git log --oneline <你pin的SHA>..origin/main -- <报红的文件>
    ```
    有输出就说明主干上有人动过它，先读那几笔再决定，别先动手。（判据由并发 session 提出，我两次实撞都能被它拦住。）
- **共享树上的 typecheck / 测试结果不是任何 SHA 的属性，是别人键盘的瞬时快照**（2026-08-14 双向实撞，两个 session 各栽一次）。同事在共享树上跑 typecheck 想判「main 红不红」，撞到的那条错误 40 秒后自己消失了——因为我当时正在实时改那一行。共享树上的红有**三种**来源：你的改动、他人的未提交改动、以及**正在被编辑的中间态**；第三种会自愈，最能骗人。**判据**：要判某条 SHA 红不红，只能在 pin 到它的**干净 checkout**（分离 worktree 或 CI）上跑；CI 绿本身就是最省事的权威证据。
- **在共享树上做「这条红是不是我的」对照实验，必须把**全部**未提交改动一起隔离，不能只 stash 你认得的那几个文件**（同一天，我犯的那半）。我用 `git stash push -- <我改过的文件>` 跑了一次 typecheck，红还在，据此判定「与我无关」并给同事发了归属信——错的：树上还留着**他**未提交的另一个文件，那才是真来源，所以两次跑的其实是**同一个污染态**，根本不是对照。用一个没控住变量的对照下归属结论比不做更糟，因为它给你虚假的确信。**定式**：要么 `git stash -u` 全隔离后再跑，要么直接开 pin 到目标 SHA 的干净 worktree（首选，零风险）。
- **对共享索引类文档（`docs/audit-backlog.md` / `STATE.md` / `design/plan.md`）做 `git add <整个文件>`，会把他人**正在编辑中**的半成品推上 main**（2026-08-14 实撞，后果比「带走别人已完成的改动」重一档）。我只想往 backlog 追加一段，`git add docs/audit-backlog.md` 就把第三个 session 的五条 RFC-247 收口记录一并带走了。**真正的危害不是内容混在一起**（仓规允许混提），而是那几条写的是「**已修**」而对应代码**还在对方工作树里没提交**——于是 main 上的文档声称三件事已修，实现却不在 main 上，任何人读文档都会被误导。**定式**：动共享索引前先 `git status --porcelain <该文件>`，若它已被改动，要么先确认那些改动是你自己的，要么改用 `git add -p` 只挑自己的 hunk（这类文件通常是纯追加，挑 hunk 很干净），要么等对方提交后再追加。**判据**：`git diff --cached <该文件> | grep -c "^-"`——纯追加应当是 0；非 0 就说明你动了别人的行。**但这条判据只对「纯追加」型文件成立**（2026-08-19 补）：`design/plan.md` 是**就地改行**的表格，自己改一行必然产生删除，于是该计数恒非 0、给不出信号。就地改行型换成 `git diff --cached --numstat <该文件>`，**删除数应当等于你自己编辑过的行数**，多出来的就是别人的。（别用 `grep -c "^-[^-]"` 这类手写模式：本仓文档大量以 `- ` 起头的条目，diff 里长成 `-- xxx`，会被该模式连同 `---` 文件头一起漏掉——实测恒为 0。`--numstat` 不受行首字符影响。）本次我改 RFC-312 一行、numstat 删除数为 2，多出来那条正是并发 session 尚未提交的 RFC-313 行——而它是 `Draft → Done（实现落主干）` 的状态翻转，主干于是声称了一件 `origin/main` 上根本没有的实现（无 `decideRetryShape`、无对应测试）。**状态翻转比一般失真更该拦**：接手 session 读索引会据此跳过工作。
- **共享索引文件要按「错了会怎样」分档，不能一律套「混改一起提」**（2026-08-19，由并发 session 提出、双方各自实测确认）。同一个机制（`git add` 整份共享文件必然裹进他人在制内容）在不同文件上后果差一个数量级：
  - **文档类**（`STATE.md` / `design/plan.md` / `docs/audit-backlog.md`）：错了是**信息失真**，可事后追一笔改回。仓规「同一文件混改一起提」在这里成立。
  - **`packages/backend/db/migrations/meta/_journal.json`：不适用那条规则**。它更像 lock 文件——journal 里多一条条目而对应 `NNNN_*.sql` 还在别人工作树里**未追踪**，主干上的 daemon **直接起不来**，而且是在别人的机器与 CI 上炸。它只能与**自己那份 .sql 原子地同一笔提**，绝不能因为「顺手混提」把他人的条目带上去。
  - **判据（动迁移前必查）**：`jq '.entries | length' packages/backend/db/migrations/meta/_journal.json` 与 `git show HEAD:packages/backend/db/migrations/meta/_journal.json | jq '.entries | length'` 是否相等；不等就说明树上有未落地的 journal 条目，此时**编号取「届时主干末条 +1」**而不是照抄本地末条，且提交时只带自己的两个文件。
  - **机理（读过源码，不是推测）**：`drizzle-orm/migrator.cjs` 的 `readMigrationFiles` 逐条 `readFileSync(<tag>.sql)`，缺文件直接 `throw new Error("No file … found")`。它跑在**每一次 `openDb`** 上，所以后果不是「某个功能坏了」而是 daemon 与几千条 DB 测试同时红。
  - **迁移文件在共享树里是「已上线」状态，不是草稿**：`bun run dev`（`packages/backend/package.json`）**不设 `AGENT_WORKFLOW_HOME`**，直接打真实 `~/.agent-workflow`。只要用户在你迭代迁移期间起过一次 dev，你那版草稿就已经写进他的真实库了。**定式**：自己跑一切带迁移的东西都显式 `AGENT_WORKFLOW_HOME=~/aw-<slug>`；迁移一旦落到共享树就当它已发布，改内容要按「再补一条」而不是「改回去」。
  - **改了已应用的迁移：drizzle 自己不会重跑，但本仓的 admission preflight 会当场拒绝启动**。两层要分清，别只读上游源码就下结论——我犯过这个错，见下。上游 `drizzle-orm/sqlite-core/dialect.cjs:672-687` 判定是否执行只比 `Number(lastDbMigration.created_at) < migration.folderMillis`，**`hash` 只写不比**，所以改内容不会触发重跑；但本仓在其之上另有一道 `stage: 'migration-history-preflight'`（epoch-1 的 `schemaAdmission.ts`；RFC-395 起生产的准入是 `platform/persistence/schema/history/admission.ts`，epoch-1 那份自 RFC-733 起只在 `tests/helpers/epoch1Protocol/`，下文几处同），**逐条比对已应用迁移的 hash**，不符即 `refusing to start`（报文出处 `schemaAdmission.ts:584`，`cli/start.ts:203`）。所以真实后果是**下次启动直接起不来——响亮、可见、可修**，不是静默分叉。处置规程见下文 RFC-309 0174 那条（备份 → 比物理差异 → 照规范文件原样重放 → 最后才改那一行记账 hash）。
  - **`LEGACY_MIGRATION_HASHES`（`schemaAdmission.ts:51`）是 RFC-278 给生产库历史字节的封闭白名单，恰好 8 条，绝不是"hash 不参与判定"的证据**——我实测本机 186 条里 8 条哈希不符而系统照常运行，据此推出「hash 只写不比」，**是错的**：那 8 个 tag（0052/0069/0084/0085/0095/0107/0125/0139）与白名单**逐个对上**，它们跑得好是因为被**显式豁免**（豁免判定在 `:221`）。**教训有两条**：①观测到「异常存在且无后果」时，先找有没有一条**显式豁免**在兜着，再去推翻机制；②只读上游依赖源码不够，本仓常在其上加自己的门。**并且千万别把本机草稿 hash 塞进那个白名单让它闭嘴**——那会把一次可修的启动失败变成永久的、被制度化的库-代码分叉。
- **别对 `STATE.md` / `docs/**`/`design/**` 跑 prettier——它们不在 format 门里，"顺手格式化"等于替别人改内容**（2026-08-19 实撞，并发 session 独立复核确认；与上一条同族）。我习惯性 `prettier --write STATE.md`，它把 RFC-310 段落里一行以 `+` 开头的正文当成列表项归一成 `-` 并缩进后续行——**一次重排 22 行我根本没打算碰的第三方段落**，混在我的 diff 里提上去就是「谁也没要求、谁也看不懂」的噪音。
  - **判据要看扩展名白名单，不是目录前缀**（这条是被并发 session 当场纠错纠出来的——我先是把判据说成「看目录」，于是自己推出「`packages/frontend/src/styles.css` 在门里」的**错误**结论）。`package.json` 里 `format` / `format:check` 覆盖的是 `packages/**/*.{ts,tsx,json,md}`——白名单里**没有 `css`**；`format:check:repo-ui` 那串也只有 `package.json` / `playwright.config.ts` / `e2e/**/*.{ts,md}` / `.github/workflows/*` / 两个 scripts。
    所以 **`.css` 与 `STATE.md` / `docs/**`/`design/**` 是同一档**：CI 的 format 门根本不看它们。这个方向的错比反过来更该纠——「以为门禁要求」会让下一个人放心地对 `styles.css` 跑 `--write`，而那正是本条记录的坑。
  - **`gate:local` 跑在工作树上，因此会看见未追踪文件；CI 看不见——两者不一致本身就是个坑**。我留在树上的临时探针 `packages/backend/probe-mission-plan.ts` 会让门禁在 format 上红而 CI 一路全绿（症状离原因很远，容易误判成自己刚改的东西）。
    **处置不是「记得 rm」，是换跑法**：过门禁一律在上文那个 `commit-tree` 物化出的分离 worktree 里跑。那棵树是从 **git 对象**建出来的，**结构上只含被追踪内容**——别人的未追踪文件与你自己没打算提的东西都不在里面，因此这个坑天然不可达。并发 session 实测佐证：它按此跑法过了六轮门禁，`probe-mission-plan.ts` **一次都没出现过**，而同期我的工作树门禁被它红着。
    附带收益有两条：①门禁看到的就是 **CI 将要看到的那份 checkout**；②共享树上他人的半成品不会污染你的结果——**红了就一定是你的**。
    **但它有代价，而且这个代价一旦普及就没人兜着了**：物化树门禁回答的是「我要推的这份内容，CI 会不会绿」，它**不再回答「这棵共享树健康吗」**——这是两个问题。本次那个探针之所以被发现，纯粹是因为**还有人在工作树上跑门禁**；等所有人都换成物化树，这条发现渠道就关闭了。（我自己正是在物化树里过的门禁，全绿，因此**看不见**自己留下的垃圾，只在别人的工作树门禁里现形。）
    **配套判据（成本极低，别省）**：提交前额外看一眼 `git status --porcelain | grep '^??'`——**只确认没有你自己的临时产物遗留**（`rm` 因 cwd 漂移变成空操作是实际发生过的形态；同族的还有忘了 `git worktree remove` 的门禁树），不去清理别人的东西，因此与仓规「他人未追踪文件不要主动 add」不冲突。
  - 已经跑了怎么办：别手改回去（容易改出第三种形态）。把 `git diff <file>` 存成 patch，只截出**不属于本次工作**的那个 hunk，`git apply -R` 反向撤掉即可，其余改动原样保留。
  - **把 format / lint 的红「归给某个 commit」时，判据必须查 HEAD 的 blob，不能查工作树**（2026-08-20 实撞，并发 session 当场纠错）。我看见 `bun run format:check` 点名一个**已 tracked** 的文件，就按 `git log -1 -- <path>` 把红归给了那个 commit 并通报「主干 format 门红了」。实际上主干那份一直合格，不合格的是**别人当时正在写、尚未提交**的工作树版本（该文件彼时 `git status` 是 ` M`、37 增 9 删）。
    ```sh
    git show <sha>:<path> | npx prettier --check --stdin-filepath <path>   # 用 --stdin-filepath 让配置解析与门禁一致
    ```
    工作树版只回答「我现在能不能过门禁」，**回答不了「主干是不是坏的」**——这正是上一条「`gate:local` 看工作树、CI 看 HEAD」的归因侧推论。
    **为什么这条错比一般误判重**：它给出的修法（`prettier --write <path>` 然后 `git add <path>` 提上去）会把别人**在制的半成品**一起推上主干，而对已 tracked 且 ` M` 的文件，`git add <path>` 看起来无比正常——与上文「共享索引文档整份 add」是同一族，只是换到了代码文件上。**我这次的漏判还有第二层**：我确实跑了 `git status --porcelain <path>`，但它当时返回空，我据此写下「工作树干净」；对方开始编辑是在这之后。**单次 `git status` 是一个瞬时快照，不是一段时间内的事实**——共享树上要拿它当判据，就得在做出结论的那一刻重取一次。
  - **归属未追踪文件时按内容判，不要按时间/位置相邻判**（同日第二次实撞）。工作树上出现一个未追踪探针 `packages/backend/zz-probe.ts`（让 format 门红），我看到「刚有并发 session 说自己跑过探针 + 时间戳相近」就把它归给了对方。对方用**内容**反驳：那文件导入 `buildOverview` / `recordStatements`，是另一条 RFC 的形态；他们的探针是 `.test.ts`、导入完全不同的符号、且建在分离 worktree 里从未落主树。**共享树上「谁最近做过类似的事」不是判据**——同一时段常有三四个 session 在做类似的事。判据是打开文件看它 import 什么、路径前缀从哪出发。
    这条与上面两条同源，合起来是一件事的三个面：**归因必须落在可复跑的证据上（HEAD 的 blob / 文件内容 / 当场重取的状态），不能落在情境上（时间相近、位置相邻、谁刚说过什么）**。
- **实现别在工作树里停留太久——长事务本身就是可被误伤的暴露面**（2026-08-14，与上一条配对的另一半，由被误伤的那个 session 提出）。这次事故里「我 `git add` 整个共享文档」是**直接**原因，但「对方的实现 + 它的 backlog 销账在工作树里放了很久」是让那个窗口存在的原因。两条纪律性质不同、缺一不可：只有前者，遇到下一个不看 `git status` 的写入方照样中招；只有后者，长事务照样留窗口。**定式**：把「实现 + 它的文档销账」攒成同一个 commit 再离开编辑态，别让文档先落、代码后落。
- **接到跨 session 关于远端状态的断言，先自己 `git fetch` 核一遍再据此决策**（同一天，双向各救了一次）。我把「已 push」当成既成事实通报出去，实际那次 push **根本没执行**（动作排在门禁之后，我却按已完成叙述）；对方两次 fetch 才发现不对。反过来他们的转述也被独立复核纠正过一次。**判据**：凡涉及「远端有什么」的话，说之前先 `git rev-parse origin/main`，听之后先 `git fetch && git merge-base --is-ancestor <sha> origin/main`。这条与「推理出错」不同——它是把没做的事报告成做了，对协作方的伤害是让他们基于一个不存在的状态决策。
- **别用「我没写过所以是别人的」做归属排除法——「别人」可能不止一个**（同一天，我连续两次判错）。先 `ListAgents` 看清本机到底有几个 session：这次是三个（我 / 4f / 88），我却按两个在推理，于是把 88 的东西两次判给了 4f。共享工作树 + 共用 git identity 的组合下，排除法失效，只能靠改动内容与时间线正面认领。
- **归属只能靠内容，不能靠情境——`git log --format='%an'` 在本仓零区分度**（2026-08-19/20，一天之内同一形态**四次**，方向各异）。本仓所有 session 共用 `WangBinquan` 这一个 author 身份，所以"作者是谁"根本不是判据；`--format='%an'` 看起来像证据，其实是常量。今天四例，每一例都是拿情境当证据：
  - 我按 **commit 相邻性**把 webkit e2e 的红归给刚落的虚拟化改动（真因是滚动哨兵与 tail 按钮抢同一份状态，与相邻无关）;
  - 并发 session 按 **commit 相邻性**把 nightly 的红归错（`event=schedule` 的 nightly 本就不可按 commit 归因，本文件另有一条）;
  - 我按 **grep 到编号**判定某 RFC 的索引行已上主干——命中的其实是**我自己**写在别处正文里的那句「未提交 RFC-3xx WIP 不计 landed」（互相引用编号的索引文件里，`grep <编号>` 天然假阳性，必须用**唯一的路径 slug** 或 `git show HEAD:file | diff - localfile`）;
  - 我按 **commit message 的第一人称**（「我自己把它钉失效了」）+「对方跟我讲过这个话题」两下一凑，把一笔 commit 判给了并发 session——它其实是第三个 session 的。
  - **可用的只有两样**：commit 的**内容**（改了哪些文件、符号首次出现在哪——`git log -S <符号> --reverse` 很硬），或者**直接问当事人**。`ListAgents` 先看清本机有几个 session；"我没写过所以是他"在三方以上必然失效。
  - **代价不对称**：归属判错不只是记错账——它会让被误指的人去查一段根本不存在的因果，而真作者不知道自己该修。所以宁可说"我还没定位到归属"，也不要给一个似然归属。
- **不要对 `docs/` 跑 `prettier --write`**：门禁的 format 面只覆盖 `packages/**/*.{ts,tsx,json,md}`，`docs/` 不在其中。对它跑格式化会把**他人未提交段落**整体重新折行，制造一大片与内容无关的 diff，还会掩盖真正的改动。
- **中文排版一致性（全半角标点、中英文间距）没有任何自动化保障——`prettier` 覆盖与否都一样**，它不把半角逗号改成全角，中英文标点混用不在它职责内。所以**别指望把 `docs/**` 加进 format glob 来解决**（2026-08-15 并发 session 复核纠正：原先的写法会让下一个人去改 prettier 配置然后发现没用）。这类问题**门禁全绿、行为零影响、复制粘贴也不报错**，是最容易被作者与复核方双方默契跳过的一类——只能靠人复核。实撞：本轮两笔文档新增 13 行里，代码块外紧跟中文的半角标点 **39 处\*\*（逗号 34 + 冒号 5），全角 0 处，作者整轮无自觉。
  - **要批量修就按反引号切段、只改代码块外**，且只改紧跟中文字符之后的半角标点。全文件 `sed` 会把 `STUB_INTENT_DELAY_MS: '900'` / `gh api "…"` 里的半角一起转掉，**从观感问题升级成「照着抄必然报错」的真 bug，而全角冒号肉眼几乎看不出来**。改完专门校验几处代码块原样保留。

- **别 stash 别人的目录——要在远端头上做一笔干净提交，就开分离 worktree**（2026-08-14 实撞，同一天同一棵树的第三次同族事故）。我为了把一笔修复做在 `origin/main` 头上，`git stash push -- <他人的 RFC 目录>` 再 pop，结果**吞掉了对方正在改的 261 行**（一整轮设计门的修复），而我判成「与已提交内容重合」。判错的两步都值得记：
  ① `git stash show --stat` 显示 261 行时我仍判成「重合」——**看了规模还判错**，所以「先看 `--stat`」这条不够；
  ② `git stash pop` 打印了 **`The stash entry is kept in case you need it again`** ——那句就是「没干净应用」的信号，我当噪音略过了。此时工作树里的「无差异」**不代表内容在**，而代表**内容还在 stash 里没出来**。
  **定式**：需要在别的 base 上做提交时，`git worktree add --detach <tmp> <base>`，在那儿改、提交、推，主树一根手指都不碰。真要 stash，只 stash **你自己**的路径；pop 后必须确认没有 "entry is kept"，并抽查对方文件的关键词还在。
- **三次事故的共同点：「我只动了自己的东西」这个直觉在共享树上不成立**——无论**读**（判归属：只 stash 自己认得的文件去做对照，结论是错的）、**写**（`git add <path>` 带走同一文件里他人的 hunk）、还是**挪**（stash 他人目录吞掉在改的工作）。三条防线各自都有漏，只有「自己的工作要么立刻整体进暂存区、要么根本别落到共享树」能同时堵住。
- **本仓多个 session 常共用同一个 git identity**，`git log --author` / commit trailer **无法**区分归属；只能靠改动内容与时间线。判别人的锅之前先 `git show <sha> --stat` 看它到底动了哪些文件。

- **共享树里 `git add <自己路径>` 之后不能裸 `git commit`**——不带 pathspec 的 commit 提交的是**整个 index**,他人已暂存（`git status` 里 `D `/`M ` 首列有字母）的改动会连坐进你的 commit。2026-08-06 真实发生：sibling 暂存的 **12 个 RFC-255 文件删除**（-2901 行）被卷进一个探测修复 commit，靠秒级 `git reset --soft HEAD~1` 挽回。定式：多人树上**一律 `git commit -m … -- <路径列表>`**（pathspec commit 只取列出的路径，他人暂存原样留在 index）；已经卷入且 HEAD 还没被别人接上时，`reset --soft` + pathspec 重提；commit 后**必看 `git show --stat HEAD` 的文件数**是否等于自己的路径数。
  **但 pathspec 只解决"别的文件"，解决不了"同一文件里别人的行"**——pathspec commit 提交的是列出路径的**工作树内容**：你编辑过的文件若同时躺着他人未提交的编辑（跨文件重构的半截，如删掉 types.ts 里的字段而消费方还没一起提交），会原样进你的 commit 并把 main 推红（同日第二口坑：`ListModelsOpts` 两个 RFC-255 字段被卷走，5 处 TS 错、已推送才发现）。定式：提交共享热点文件前 `git diff HEAD -- <file>` **逐 hunk 认领**，认不出来源的 hunk 一律先问；隔离 worktree 的 typecheck 若红在**别人姓名空间**（RFC-NNN 字段/文件），第一怀疑对象就是自己 commit 捕获了半截并行重构，而不是"别人本来就红"。
  **这条同样适用于 `design/plan.md` / `STATE.md` 这类共享索引**，且症状更隐蔽——2026-08-07 一次 RFC-263 提交同时卷走三处并发 RFC-264 半截：①`TriggersPanel.tsx` 里的 `buildResourceOptionLabels` 调用（定义文件没跟着走 ⇒ TS2724 连锁打红 frontend/backend/e2e 全部 job）；②同文件里 `targetLabels.get(id) ?? name` 一行（rfc223 身份守卫多出一条未登记 finding）；③`design/plan.md` 的 RFC-264 索引条目（其 `design/RFC-264-*/` 目录仍未提交 ⇒ **Markdown link check (design/) 死链红**）。**索引文件天然是所有并发 RFC 的交汇点，一个人写条目、一个人写目录，落档与提交之间必有窗口**。定式：提交 `design/plan.md` / `STATE.md` 前一律 `git diff HEAD -- <file>` 看清每一条条目是不是自己的；已经卷入且 HEAD 被别人接上、无法 `reset --soft` 时，按 `4931ea6d` 先例做**只在 index 里的回退**（`git hash-object -w` + `git update-index --cacheinfo` + **不带 pathspec 的** `git commit`），工作树里他们的副本一个字符都别动。
  **但 index-only 定式本身在并发 session 下不安全（2026-08-08 实撞）**：`.git/index` 是**仓库级共享状态**，不是你这个 session 的私有暂存。`git update-index` 与随后那条 `git commit` 之间的窗口里，另一个 session 只要跑了自己的 `git add` + `git commit`，**提交下去的是你放进 index 的 blob**——实测结果是对方的 commit（`ef756e9e`）带走了我构造的 STATE.md 版本，把**他们自己**刚写的 RFC-271「进行中」条目挤掉了，而我的 `git commit` 只看到 "no changes added to commit"。两边都以为自己提交成功，实际各丢一半（对方随后靠 `aa035f9c` 手工补回）。所以：**把 hash-object/update-index 与 commit 视为必须原子的一对**，中间不要插入任何耗时命令（尤其别在中间跑测试或网络调用）；做完立刻 `git log -1` + `git show HEAD:<file> | grep` **双向**验证（自己的行进去了没、别人的行有没有被自己挤掉），别只看 `git status` 干净就当成功。共享索引文件宁可用「先 `git pull --rebase`、再直接编辑、再普通 `git add`」的短窗口路径，index-only 只留给真正无法 `reset --soft` 的补救场景。
  **反向同样成立：你写到一半的代码会被别人的 commit 带走，且后果是「main 上出现一个自己不自洽的 commit」**（2026-08-12 实撞，RFC-291 批② × RFC-284 批 B/T7）。当时 RFC-291 的面 C 刚改完 `dumpBuilder.ts` + `turnEngine.ts`、参数定义所在的 `intentDoc.ts` 还没写完，并发 session 的 `git add` 精确列了自己的路径**却仍然命中这两个文件**（它那批 hash 收口正好也改它们），于是 `turnEngine.ts` 里的 `unavailableMountNote:` 传参进了对方 commit，而定义它的 `IntentDocInput` 字段留在工作树——该 commit 单独 checkout 必 typecheck 红。**这类红不会在提交者的门禁里出现**（他在自己的 worktree 里 cp 的是「当时的工作树」，半成品是自洽的那一份），只有别人 checkout 那个 sha 才会炸。定式：①**编辑共享热点文件时把「能编译的最小单元」尽快落一个 commit**，别让「定义在 A、消费在 B」的中间态在工作树里过夜；②发现自己的半成品被带走时，第一动作是看**对方推了没**——没推就立刻 SendMessage 请对方持住、自己补齐使 HEAD 自洽后再推（CI 只跑 HEAD，不单独跑中间 commit，这样就不会红）；推了也不必 revert，紧随一个补齐 commit 即可；③**不要去 rebase 或改写别人的 commit** 来「摘回」自己的代码。

- **「只 `git add` 自己确实改过的文件」不构成防线——他人的 hunk 可能就住在**同一个文件**里**（2026-08-14 实撞，与上一条同族但防线不同）。上一条讲的是「对方 add 自己的路径却正好也改了那两个文件」；这次的形态更隐蔽：我按纪律**只列了自己碰过的三个路径**，其中 `cli/start.ts` 是我为了加一行计时日志而合法编辑的，而队友未提交的 `retryRepoPrep` 调用**恰好也在这个文件里** ⇒ `git add packages/backend/src/cli/start.ts` 把它一并暂存推走。它配套的 `autoResume.ts`（字段定义那一半）不在我的路径列表里，于是 **main 上出现「调用方用了 `retryRepoPrep`、类型里没有这个字段」的 TS2353**，quality 车道全红、挡住所有人。
  **两个额外的坑**：①`git log -S <符号>` 会把它**归属给携带者**（这里指向我的 commit），而那两行不是我写的——排查归属时别停在这一步；②`git diff <file>`（工作区 vs index）在 add 之后是**空的**，看不出你刚刚暂存了什么，必须看 `git diff --staged`。
  **定式**：共享树上 `git add` 之后、`commit` 之前，**一律 `git diff --staged` 逐 hunk 扫一遍**，确认每个 hunk 都是自己的；文件里混了他人改动时用 `git add -p` 只挑自己的 hunk。判据比「看文件列表」硬：`git diff --cached --stat` 的**行数**应当与你自己的改动量对得上，对不上就说明带了别人的。
  **善后姿势（实测有效）**：发现自己带走了他人半截时，**别手工 revert 那几行**——那会把 main 推进「字段在、消费者不在」这种可构建但语义更误导的中间态。正确动作是立刻 SendMessage 告知对方「main 因此红了、缺的那一半在你手上」，由**对方把完整的另一半推上来**补齐（本次即如此收场：对方门禁绿后推 `3030d36e`，main 自动恢复）。

- **跨文件的改动别让它在共享工作树里裸奔——要么一起进暂存区，要么先别落到工作树**（2026-08-14 实撞，与上一条是同一次事故的两半）。上一条讲**写**的一侧：`git add <path>` 会带走该文件里所有人的改动。这一条讲**留**的一侧：我把一个跨 `cli/start.ts`（调用方）与 `services/autoResume.ts`（新字段）的改动在工作树里放了十几分钟才提交，于是同事那次 `git add cli/start.ts` 只带走了半截——main 上出现「调用方用了 `retryRepoPrep`，而选项类型里没有这个字段」，**typecheck 红、所有人被挡**。两条纪律缺一不可：只有写侧那条，遇到下一个不复核暂存区的人仍会中招；只有留侧那条，长事务照样存在窗口。**定式**：改动一旦跨文件，改完立刻 `git add` 全部相关文件（哪怕还不提交），或者干脆在分离 worktree 里改完再整体搬过来。
  **善后姿势**：被带走半截时**不要**手工 revert 对方 commit 里属于你的那几行——那会造出「字段在、消费者不在」或反过来的更误导状态。正解是你把完整的那一笔推上去，缺口自然闭合。
- **`gh api` 的 `head_sha` 只认全 SHA，短 SHA 返回空集而不是报错**（同日两次实撞；`gh run list --commit <短 SHA>` 同样返回空列表，
  RFC-478 2026-11-10 又撞一次）：`?head_sha=3030d36e` 的 jq 取值是字面 `null`，于是轮询脚本里 `[ -z "$S" ]` 那种兜底判断**永不触发**，看上去在正常轮询、实际一直在查一个不存在的 commit。**定式**：一律 `$(git rev-parse <ref>)` 取全 SHA；轮询的成功判据写成 `case "$S" in completed*)`，别用「非空」。
- **`gate:local` 跑在被并发 session 实时写入的工作树上 ⇒ 红得像 flaky，且不可归属**（2026-08-09 实测）。现场：本轮改动只有**一个前端测试 + 一份 md**，`gate:local` 却报 backend 3/4 分片红 + quality 两条红，其中包括 `RFC-223 T15 指纹棘轮` 与提交者本人刚写的 AC-12 fence 用例；十分钟后**单跑这些文件全绿**，因为并发 session 那时已经把那批文件写完了。原因很直白：门禁跑满 10 分钟，而另一个 session 在这 10 分钟里持续保存 `services/bundle/*.ts`、`resourcePackage/*.ts`——**门禁读到的是一个跨文件重构写到一半的快照**（`refs.ts` 已引新符号、`bundle.ts` 还没导出，诸如此类）。
  **危害在归属**：这种红与真 flaky **观测完全一样**（重跑就过），于是极易被当噪音略过，而仓规明令「绝不允许『重跑就过了』作为通过依据」——一旦养成重跑习惯，真回归也会被同一个动作放过。
  **定式**：共享树上做完改动要过门禁时，别在主工作树跑，改用 **pin 到自己 commit 的分离 worktree**（与 Codex review 那条同一个理由、同一个姿势）：`git worktree add --detach <wt> <yoursha>` → 把自己**尚未提交**的文件 `cp` 进去 → `bun install --frozen-lockfile` → 在 wt 里跑 `gate:local`。这样门禁看到的是「干净 HEAD + 只有你的改动」，红了就一定是你的。
  **判别（来不及重跑时）**：先 `git status --porcelain` 看有没有你没动过的 ` M` 文件，再 `ls -lT` 看它们的 mtime 是不是落在门禁运行窗口内——是，就基本可以判定为并发写入窗口，**但仍要在干净 worktree 复跑确认**，不能就此放行。
  **边界补充（2026-08-15，RFC-304 T19）**：定式说「把自己**尚未提交**的文件 `cp` 进去」，但没说**这些文件可能已经不纯**——若某个文件同时被并发 session 改过，你 cp 的是**混合体**。现场：把 `i18n/{zh-CN,en-US}.ts` cp 进隔离树时一并带进了对方的改动，它 import 一个我没 cp 的未追踪新文件，于是隔离树 `Cannot find module`，所有引用 i18n 的前端测试整片崩——**看起来像自己的改动炸了前端**。补依赖闭包也不行：拉进对方的 `shared/*.ts` 后 backend 四个消费方立刻红，**跨包重构无法部分拉取**。结论：**同一文件被并发改过时，自己那部分改动在对方提交前无法独立验证**——把它剥离出去（存 patch）、只提交能独立验证的部分，别为了「一起提交」而放弃可归属的门禁。

  **实证补强（2026-08-15，RFC-304 PR-2）**：上面那句「仍要复跑确认」不是形式主义——**并发红与自己的红会同时出现在同一次门禁里**。现场：主树 typecheck 报五条，前四条在 `auth/actor.ts`/`patStore.ts`/`cli/user.ts`/`apiDocs.ts`（并发 session 正在重构权限类型），mtime 也全落在门禁窗口内，两个判据都指向「并发噪音」；**而第五条是自己的**，被前四条淹没在按文件排序的输出里。在分离 worktree 复跑立刻暴露。另一半教训：那条错是**测试文件的类型错误**（`toContain(code)` 的 `code` 声明成 `string`，与字面量联合重载不匹配），而 `bun test` 对该文件 **17 pass 全绿**——它不做类型检查。**测试跑绿 ≠ 类型正确，测试文件同样要过 typecheck**。

- **并发 session 跑 Playwright ⇒ 仓根多出 `test-results/` ⇒ backend 的「工作目录泄漏」守卫把红扣到随机一条无辜测试头上**（2026-08-09 实测）。`packages/backend/tests/setup.ts:97-102` 在每条测试前后对比 **cwd（= 共享仓根）** 的目录条目，多出来就抛
  `Test leaked N entries into its working directory`。而 `test-results/` 是 Playwright 的输出目录、**被 `.gitignore` 覆盖**，所以 `git status --porcelain` 完全看不见它——上一条的「查没动过的 ` M` 文件」判别法在这里失效。实测一次 `gate:local` 里两条毫不相干的红（`worktree-files-service > listWorktreeDir 截断` 与 `rfc187-merge-salvage > mergeBackNodeIso 冲突 repo`）根因同一个：另一个 session 在那十几分钟里跑了 e2e。**识别特征**：①报错正文是 leak 守卫而不是业务断言；②泄漏条目名与被点名的测试毫无关系（`test-results` / `playwright-report` / `.last-run.json`）；③单跑该文件全绿。**定式**：先看报错里的**泄漏条目名**再谈归属——名字不属于你改的子系统就别去改那条测试；同期做 e2e 的 session 会持续复现，pin worktree 跑门禁可彻底规避（worktree 有自己的 cwd）。

- **全部工作直接在 `main`**，不开分支/PR；push main 即触发 CI。
- **提交只用一步 `git commit -- <精确路径>`**，别 `git add` 后再 commit——并发 session 的 commit 会把你 staged 的卷进它（2026-06-24 事故；2026-08-06 复犯：webhook 模板变量 chips 的 10 文件 add 后隔了几轮工具调用才 commit，被 RFC-254 session 的 `6a771fdb` 整体卷走，message 未及该功能——add 与 commit 之间任何 await 都是暴露窗口，untracked 先 add 后**立刻**同一条命令串里 commit）。untracked 新文件须先 `git add <精确路径>`，用**显式正向清单**（污染大时别 `git add packages/`）。
- **绝不 `git commit --amend`**：HEAD 可能已是并发 session 的 commit，amend 会重写他们的（defd9958 覆 94436c9f）。后续=新 pathspec commit；恢复=reflog + `reset --soft`（非 `--hard`）。
- **绝不删他人的行/文件/未追踪文件**即便在破 CI；停下先问。`git checkout --` 回滚只对 tracked 有效，且会连带丢本 session 对该 tracked 文件的未提交改动。
- **pathspec commit 后自验**：`git show HEAD:<file> | grep <新符号>`——共享树竞态会让 i18n 值块/新键在提交时丢失，形成「本地绿 CI 红裸 key」。
- **共享树迁移号冲突**：并发 session 各加 `migrations/`，号会撞。`_journal.json` 必须接在**已提交**的最后一条之后连续。他人的迁移未提交时，你排不了下一号——等他提交，或另立时把自己的暂存进 `design/RFC-XXX/deferred-*/`（RFC-223 与 RFC-225 撞 0114 的处理）。
- **共享树 RFC 编号也会撞**（与迁移号同族）：并发 session 各自 `design/RFC-NNN-*/` 落档，号会重。2026-08-07 实例：RFC-263 落档时另一 session 同日占走 264，而 263 的 proposal 已把拆出去的后续工作写成「另立 RFC-264」——写的时候 `design/plan.md` 索引里还没有 264 那行（对方先建目录后写索引）。定式：分配号前 `ls -d design/RFC-2*/` 看**磁盘**，不能只信 `plan.md` 索引；**引用尚未落档的未来 RFC 时不写具体号**（写「另立独立 RFC」），非写不可就落档前再 `ls` 一次并在文里注明跳号原因。
- **双引号 `git commit -m` / `gh --body` 里的 backtick / `$()` / `&&` 会命令替换**并静默改坏消息；用单引号 heredoc + `-F`。
- **协作者 commit gate 会 `git stash -u`**：未提交工作中途「消失」时 `git stash apply`（含 untracked）恢复。
- **混合文件提交前查交叉依赖**：`git commit -- <混了他人 hunk 的文件>` 前，确认并发 hunk 不引用**其他未提交文件**的符号、且无 HEAD 测试锁了旧接线；写完测试后重跑 `typecheck`（`bun test` 跳 tsc，RFC-161 事故）。
- **子代理完成通知非终态**：子代理可能继续推翻出 v2；`git add` 它的文件前必查 untracked import，否则提交半截（`87ac52d3` 事故）。
- **`design/` 与 `STATE.md` 在 prettier 作用域外**：在那跑 `prettier --write` 会 reflow 他人表格行、坏 markdown 转义（`next_run_at`→`next*run_at`）、剥掉 blockquote 续行的 `> `；**只手改**。实测代价：一次顺手格式化把 `design/plan.md` 整张 RFC 索引表重排成 ~500 行 diff（全是别人 RFC 的行）（RFC-247 复犯）。改完 `git diff --stat` 对一眼行数是否与改动量相称。

- **zsh 不对未加引号的变量做分词**：`P="a.ts b.ts"; git commit -- $P` 会把整串当**一个** pathspec，报 `did not match any files`（bash 下反而"能用"，于是这类脚本在两个 shell 间行为不一致）。本仓强制按路径精确提交，路径一多就用 `git add --pathspec-from-file=<file>` / `git commit --pathspec-from-file=<file>`，一行一条，彻底绕开分词。**另注意**：`git add --pathspec-from-file` 对**已删除**的路径会失败（磁盘上没有该文件）——删除由 `git rm` 暂存即可，`git commit --pathspec-from-file` 认得它。

- **`git pull --rebase` 会重放别人「已 commit 但未 push」的本地提交，把它们的 sha 换掉**（2026-08-12 实测）：共享 checkout 上 `main` 是**所有人共用的一条本地分支**，别人 commit 完还没来得及 push 的那几分钟里，你一个 pull --rebase 就把它的 commit 重放到新 base 上——内容逐字节不变，但 **sha 变了**。后果有两层：①对方按旧 sha 挂的 exact-SHA CI 看护、pin worktree、`git show <sha>` 全部指向一个不再位于 main 上的对象；②你若紧接着 `git worktree add --detach <新HEAD>` 跑门禁，**pin 的 base 是一个远端还不存在的 sha**，门禁结论在别人看来无法复现（实测：一次批次的 pin base 有几分钟处于未发布态，直到原作者补推才闭合）。定式：pull --rebase 之后先 `git log --oneline @{u}..HEAD` 看清「本地领先的这些 commit 里有几条不是我的」，有别人的就**立刻知会对方 sha 已变**，并让对方决定由谁推；自己起 pin 门禁前确认 base 已在远端（`git branch -r --contains <sha>` 非空）。
- **pin 门禁的「Export not found」/ 别人姓名空间的 TS 红 = 夹带检测器，第一动作是对账、不是修 import**（2026-08-12 二撞，RFC-284 批 D/E × RFC-292）：收口/横切批次天然横穿并发热点（daemonCadence 一行改动散布 10 文件，`fusion.ts`/`orphanReconcile.ts` 正被并发 RFC 改写），pathspec add 前没逐 hunk 认领，把对方引用尚未提交符号的半截卷进 commit——钉住 worktree 门禁 daemon 模块加载即「Export not found」红，**在推送前**抓住（对比第一撞是上了 main 才由 CI 抓）。pin 门禁的第二用途就是反向抓「我卷走了别人的半截」。**修复定式（限 HEAD 是自己未推送的 commit，先 `git log -1` 验明）**：以父版本为底手术重建该文件（`git show <sha>^:<file>` + 只重放自己的行）→ `git commit --amend`（此场景不违反「绝不 amend」——那条禁令针对『HEAD 可能是别人的』，且注意上一条：amend 期间别人一个 pull --rebase 仍可能先把你的旧 sha 重放走）→ 对方 hunks 原样放回工作树不提交。动作化：凡收口/横切批次，开工第一步 `git status --porcelain` 列热点面；add 前对每个已列文件 `git diff HEAD -- <file>` 逐 hunk 认领——「我只改了一行」的文件恰恰最可能藏别人的 hunks。

- **同一物理 checkout 跑两个并发 session 时，`git add <整个文件>` 会把对方在该文件里的「半截改动」连同你的提交推上 main——而且本地一切全绿、只有 CI 炸**（2026-08-18 RFC-311 PR-1 实撞）：我提交 `cli/start.ts`（只想带自己的 openDb 参数）时，文件里还有并发 RFC-310 session 加的 `import { buildDevelopmentMrFactsDeps }`，其**导出**还在对方工作树没提交。本地 typecheck / gate 全绿（工作树里导出存在），CI 的单二进制 build 直接 `No matching export` 红。同日对方也以同样方式让 `user-permissions` 前端测试红（权限目录改了一半）。**判据**：本地绿 + CI 在你没改过的链路上红 ⇒ 第一嫌疑是「共享树半截依赖」，`git show HEAD:<file> | grep <符号>` 对比工作树即可实锤。**定式**：提交前对每个要 add 的**代码**文件跑 `git diff HEAD -- <file>` 逐 hunk 认领（共享索引文件的既有定式同样适用于代码文件）；发现对方 hunk 时优先等对方提交或只挑自己的 hunk（`git add -p`）。
- **`bun run gate:local` 的 format/lint 车道存在缓存性漏报，收口不能只信它**（2026-08-18 两连撞）：PR-1 的 gate 全绿，CI 的 `prettier --check` 却红了 5 个文件；补完格式后下一轮 CI 又红出 gate 没报的 `no-unused-vars`。两次都是「gate 期间文件处于被本地格式化钩子/缓存遮蔽的状态」。**定式**：push 前对**本次改动的文件清单**显式跑一遍 `bunx prettier --check <files>` 和 `bunx eslint <files> --max-warnings 0`，几秒钟，能挡住这两类「本地绿 CI 红」。

## 新增配置键（RFC-313 实测，2026-08-20）

- **`ConfigSchema` 是全必填**。新增一个 required-with-default 的键时，**存量
  `~/.agent-workflow/config.json` 里没有它**——之所以升级后 daemon 仍能启动，靠的是
  `platform/configuration/fileConfiguration.ts` 的 `mergeDefaults(raw)` 在 `safeParse` **之前**回填 `DEFAULT_CONFIG`。
  这条顺序是所有升级用户的启动前提，改动它等于让全体升级者的 daemon 拒启动。加键时
  一并补两样：①`packages/shared/tests/fixtures/config-versions/*.json` 两个 fixture
  （否则 `compat-config-versions` 立刻红）；②一条**直接构造缺该键的存量文件**、断言
  回填生效的用例（fixture 补齐后就不再覆盖这条性质了，别让它裸奔）。
- 别忘了 `packages/frontend/src/lib/settings-drafts.ts` 的**最小写入白名单**：漏登记的键
  在保存时被静默丢掉——表单看着改了、点了保存、零报错，值没落盘。
- **两个相乘的旋钮要各自算总账**。RFC-313 的 attempt 上限是
  `(1+defaultNodeRetries)×(1+sessionRestartBudget)`：两项边界（50 / 10）单看都不离谱，
  乘起来 561，会撞上 `schedulerAssembly.ts` 的 `ASSEMBLY_MAX_ATTEMPTS=100` 保险丝——
  而那条保险丝的报错写的是「spec bug」，用它去接住一个**配置选择**只会把运维引到
  错误方向排查。正解是让导出上限的函数**自钳**到一个显著低于保险丝的天花板，使保险丝
  在任何配置组合下不可达，并用一条测试锁住两个常量的大小关系。

## RFC-374：NodeRun 的 seq、种子夹具与 V8 加列

`seq` 是同事务铸造分配的顺序。RFC-395 D4（2026-10-29）之后，epoch-2 的每一行都有 seq，共享的 `compareNodeRunMintOrder` 只比 seq：seq 相等就算相等，不再按 id 回退，也没有 NULL 在前的规则（旧规则只留在 `migration/oracle/legacyOrder.ts`，供转换器复刻 epoch-1）。所以夹具要给每行不同的 seq，不能全写 `seq: 0` 再靠 ULID 区分新旧；前端用例可用 `packages/frontend/tests/node-run-seq.helpers.ts` 的 `seqFromId` 按 id 的字典序生成。测试需要代表较新一代时，应经 mint 工厂铸造；直接 `insert(nodeRuns)` 的夹具用 `tests/helpers/rfc374Fixtures.ts` 的 `allocateNodeRunSeq` 从 identity 表取号（与 mint 同源；手写的 `seq` 数值可能高于分配表，启动追平会以 `node-run-seq-allocator-behind` 拒绝启动），不要依靠更大的 ULID。SQL 升序写 `engineOf(db).ascNullsFirst(nodeRuns.seq), asc(nodeRuns.id)`；降序写 `engineOf(db).descNullsLast(nodeRuns.seq), desc(nodeRuns.id)`。已有的 `retryIndex` / `startedAt` 主排序键保留，seq 替换原 id 平局位置。

epoch-2 给已有表加列时，在 owner contribution 中追加可空列或字面量默认值，在转换 epoch-1 旧行的规则里写上它的值（要补的全部东西见“新增持久化表与新增页面时会碰到的守卫”那一节），再用 `bun run scripts/schema-history.ts --append add-column <slug> --postgresql-url-env <变量名>` 生成不可变 history；一次加几列、或同时还加表加索引时，改用 `--append-batch <名字前缀>`，每处仍是一个版本（RFC-745）。追加之后，还要对预检承认的每个 PostgreSQL 大版本（`SUPPORTED_POSTGRESQL_MAJORS`，目前 15～18）各跑一次 `bun run scripts/schema-history.ts --catalog --postgresql-url-env <变量名>`，生成该版本的 catalog（每个版本起一个 tmpfs 的 `postgres:<major>` 容器即可；`postgres:18` 镜像的数据目录改成了 `/var/lib/postgresql`，tmpfs 要挂在这一层而不是 `/var/lib/postgresql/data`，否则容器启动即退出、生成器只报 `ERR_POSTGRES_CONNECTION_REFUSED`，2026-11-02 实撞）。漏掉任何一个版本，`packages/backend/tests/rfc395-a3-embedded-history.test.ts` 会变红；否则那个版本的目标库会在数据搬完后才被拒（2026-10-29 实撞：只生成了 17，Ubuntu 24.04 自带的 16 在最后一步失败）。边编译器拒绝歧义变更、PostgreSQL 列重排及不满足严格 expand-only 条件的旧 binary 准入。冻结 epoch-1 迁移测试使用 frozen 表集；历史迁移不可改写。

加列的表如果也由 v0.19.2 及更早的库整库转换来填，转换规则里同样要写出这一列；没有来源就写 `null`，写法见 `packages/backend/src/platform/persistence/migration/conversion/alignment/memories.ts` 与 `modules/task-execution/infrastructure/migration/task/alignment.ts`。转换要求目标表的每一列都有值，少一列的行会被逐条搁到一边：升级报告成功，那张表却是空的（RFC-746 设计时跑过：三条已批准的记忆，升级后 0 条）。加列时一并给那张表的每一种行补转换用例，写法见 `packages/backend/tests/rfc746-memory-reference-upgrade.test.ts`。RFC-749 起没有安装再走到这个转换，但它从程序里删掉之前，规则与用例照旧要补。

新 history 版本的 edge 也决定**跨版本行桥**：较旧的 epoch-2 PostgreSQL 备份恢复进 head、升级后读 provider move 状态 / 解析恢复源，都经平台行桥（`platform/persistence/postgresqlMigrationSequence.ts` 的 `foldEpoch2RowEdge`）从旧版本折叠到 head。它目前折叠 `add-table`（新增表恢复为空）、`add-index`、`owner-metadata`（RFC-656：行不变，只取下一版本的 owner 与表序）与 `add-column`（RFC-702 起；2026-12-24 订正，此前这里写着加列会失败）；`rebuild-table`、`replace-check` 等其余 edge 会让这些路径以 `historical row, codec, key or disposition changed` 失败。引入新 edge 种类的 RFC 要在同一提交里扩展折叠（恢复循环按源列重编码、目标列须追加在末尾），并改 `packages/backend/tests/rfc401-epoch2-history-bridge.test.ts` 里期望的边序列与“终止桥”的边种类清单——它们就是为此而红（RFC-401 §10.4，2026-11-02：0001 / 0002 是头两个增量版本，此前 root 即 head，这些路径从未跨过版本）。

## 改表的 owner 也要出 epoch-2 schema history 版本，而且一表一个（RFC-656，2026-12-05）

- epoch-2 的 history 合同记录每张表的 owner，改 owner 就是一个新版本（`owner-metadata` 边，物理语句为空），按 RFC-398 配种子（`rows: []`、`content: []`、
  `historyExpectations` 取该表在 0000 种子里的行），映射预言按表、与 owner 无关，不用改；名册与映射文档里的 owner、`rfc401` 用例里的登记要改，清单见“新增持久化表与新增页面时会碰到的守卫”那一节。几张表一起改 owner 时，声明一次改完，用 `--append-batch <名字前缀>` 拆成一表一个（RFC-745）。
- `deriveSchemaEdge` 每个版本只认一张变化的表；已发布的二进制接纳升级库时会逐个重新推导新版本的边，所以多表 owner 变化必须拆成多个版本，不能合成一条边。
- 注册表按模块贡献顺序列表：把定义搬到新 owner 的模块，这张表的语句会在 head 里换位置。编译器对 owner 边只要求“这张表自己的语句不变、其余语句次序不变”。
- PostgreSQL 逻辑恢复的行桥（`foldEpoch2RowEdge`）要能折过 owner 边，否则升级后旧备份全被拒；新增别的边种类时同理，要自带行桥规则（RFC-401 桥用例锁着）。
- 每个版本约 6.7 MB 生成物（四个 PostgreSQL 大版本的目录各一份），全部内嵌进二进制；推送后撤销只能向前（再出版本改回去），不能 `git revert`。

## 迁移（Drizzle + bun:sqlite）

- **SQLite 的 partial index「蕴含判断」不认 `col = 'x'` ⊂ `col IN ('x','y')`**（2026-08-18 RFC-311 实测）：给 `node_runs` 建 `WHERE status IN ('pending','running')` 的 partial 索引后，`WHERE status = 'running'` 的查询**不会**用它（EXPLAIN 仍 SCAN）——SQLite 只认查询谓词与索引 WHERE **字面等价**或非常有限的蕴含形式。partial 索引想被命中，查询侧谓词要与索引 WHERE 写成同一字面（`= 'pending'` 对 `WHERE decision='pending'` ✓）；谓词形态多样的列（等值/IN 混用）老实建普通复合索引。每个新索引配一条 `EXPLAIN QUERY PLAN` 断言（`rfc311-perf-foundation.test.ts` 模式，先例 `migration-0128-…`），别靠肉眼确信。

- **性能改动的验收必须在有量级的库上跑「整轮墙钟」——单测能证明没改坏语义，证明不了没改坏代价**（2026-08-19 RFC-311 G3 实测）：给归档器的增量扫描按 id 分窗，本意是把一条 1190ms 的 `GROUP BY`（10M 事件库、单连接同步 daemon ⇒ 整站冻结这么久）拆成短语句。单条确实降到 76ms、6 条单测全绿——**但整轮从 6 秒劣化到 260 秒（43×）**。根因是同一个 `node_run` 会横跨多个窗口，而循环里对每个候选都发一条「问总量」的 count，分窗把这件事重复了几十倍；小库上重复几十次仍是毫秒，**单测永远照不出来**。
  - 判据：凡是**改变语句条数或循环结构**的性能改动（分窗 / 分批 / 拆语句 / 加缓存层），代价函数可能从 O(1) 变成 O(窗口数)。看的是**整轮墙钟**，不是单条语句时长——「单条变短」这个直觉在这里是错的。
  - 正解形状（本例）：每窗只取**候选集**（`SELECT DISTINCT`），总量用分块的**一条**分组语句问完，再加一条「一轮最多考察多少候选」的预算。改完整轮 6.1 秒、全轮只剩 1 条超阈值语句。
  - 复跑入口在 `design/RFC-311-*/bench-results.md` §复跑清单（`perf-seed.ts` 93 秒建库 + `perf-bench.ts --only`）。**基准数字进文档时必须标注「在多大规模的库上、什么时候测的」**——否则半年后有人拿它当现状会误判。
- **keyset 分页的断点必须写成行值比较 `(a, id) < (?, ?)`,不能写展开式 `a < ? OR (a = ? AND id < ?)`**（2026-08-18 RFC-311 十万任务基准库实测）：展开式在**绑定参数**下让 SQLite 选 `MULTI-INDEX OR` 并回落 `USE TEMP B-TREE FOR ORDER BY`——把全部候选行物化排序一遍（实测 `/api/tasks/page` 首页 30ms、翻页 **197ms**；改行值后 41ms）。**最阴的地方:用字面量跑 `EXPLAIN QUERY PLAN` 复现不出来**——字面量下 SQLite 反而选对索引走有序 seek,只有把常量换成 `?` 占位符才看得到 MULTI-INDEX OR + TEMP B-TREE。定式:①断点一律行值形式;②plan 断言**必须用 `?` 占位符**写(先例 `rfc311-task-page-fastpath.test.ts` 的「no TEMP B-TREE」条),另配一条源码层守卫防止有人改回展开式;③排序键与索引列序、DESC/ASC 要对齐,否则同样落临时 B 树。
- **`when` 接合成轴**（上条 +86400000），别用真实 `Date.now()`——否则 drizzle 对既有安装静默跳过，之后每查 `no such column`，从零建库看不见。
- **手写多语句要 `--> statement-breakpoint`**（精确这个字面量，仓库迁移器只认它），否则只应用第一条。
- **加迁移必 bump `upgrade-rolling.test.ts` 的 journal-count 锁**（N→N+1）；1 个本地 bun-test 红别当 flaky，先定位 `(fail)`。
- **已应用的迁移被追改，drizzle 永不重放** → daemon 健康但起任务 500 `no-such-column`；要补 ALTER 用**新迁移**别追改旧的、别删记账行。RFC-275 admission 上线后症状前移：`bun dev` 直接 `migration-history-preflight … hash differs (<库里> != <文件>)` 拒启，vite 永远停在 `waiting for daemon to publish .daemon.info`。
  - **追改如果确实是「等价改写」，正解是补回执别名，不是回滚**（2026-09-02 实撞：0111 把 `json_group_array(x ORDER BY y)` 换成有序子查询，好让语句在 SQLite < 3.44 上也能解析）：字节一改，**所有既有库**（本机 dev + 生产）当场 `migration-history-preflight` 拒启，而 **CI 全绿**——CI 每次都从空库建链、永远拿不到旧回执，这类事故天生是 CI 盲区，只能靠人在 `bun dev` 上撞出来。补法四件套：①旧字节的 sha256 加进 `schemaAdmission.ts` 的 `LEGACY_MIGRATION_HASHES`；②`rfc278-legacy-schema-reconciliation.test.ts` 的 `LEDGER_SIZE` N→N+1（账本大小是显式锁，不改就红）；③旧字节原样存进 `tests/fixtures/shipped-migrations/<tag>.sql`，让「别名 == 旧字节的 sha256」可复核；④补一条「新旧两版落下同样的行」的等价断言——**这条才是允许别名存在的判据**，不等价就说明它不是改写，该老老实实走一条新的前向迁移。反过来，改迁移的人自己要记住：动已发布的 `.sql` 字节 = 必须同时交付这四件，否则你推的是一颗只在别人机器上炸的雷。
- **「追改」也包括开发期改自己那条还没提交的迁移——本机 dev DB 已经吃过草稿版**（2026-08-17，RFC-309 0174 实证）：草稿 0174 在真实 `~/.agent-workflow` 上跑过一次，随后作者修掉了「rebuild `code_findings` 时漏抄 0165 加的 4 列」再提交，于是本机既有**对不上的记账 hash**、又有**任何迁移链都产不出的物理表**（缺 `resolved_at`/`code_changed_at`/`resolved_round_id`/`code_changed_round_id`，且 cid 顺序偏移连带 `idx_code_findings_seen` 不一致）。**别急着重建库**（这类 dev home 往往攒着上百个 task / workflow）：①用 `schemaAdmission.ts` 的 `readExpectedMigrationChain` + `collectPhysicalSchemaManifest` + `diffPhysicalSchema`，把「migrations 目录裁到库里已应用的最后一条」replay 进 `:memory:` 再和真库对，先分清「只是 hash 错」还是「物理 schema 真的不同」；②物理有差就照**规范文件里那几条语句原样重放**（含 `__new_*` 建表 + RENAME，别自己手写 `ALTER ADD COLUMN`——admission 连 cid 顺序和 CREATE 文本都比）；③最后才把该条记账 hash 改成规范文件的 sha256（`LEGACY_MIGRATION_HASHES` 是给生产库历史字节的白名单，**不要**往里塞本机草稿 hash）；④动手前 `cp db.sqlite db.sqlite.bak-pre-<slug>-<ts>`。根因侧：带迁移的未定稿代码一律先 `AGENT_WORKFLOW_HOME=~/aw-<slug>` 跑（见下文 dev-env 条）。
  - **索引的创建顺序也在物理比对范围内**（2026-08-28，RFC-338 0216 实证）：`schemaAdmission.ts` 的 `collectPhysicalSchemaManifest` 把 `PRAGMA index_list` 的 `seq` 一并纳入 manifest，而 `seq` 反映的是建索引的先后。所以按上面②「原样重放缺失语句」补了两个索引、hash 也改对之后，`bun dev` 仍会在 `physical-schema` 阶段报**该表所有位置错位的索引** `differs`（文本一模一样的老索引也报，只有位置没变的那条不报）。处置：把该表除已在正确位置之外的索引全部 `DROP`，再**严格按规范文件里的语句顺序**重建。
- **加任何 `tasks` 列会破「冻结旧迁移」的测试**（drizzle INSERT emit 所有 HEAD 列 → `no column named …`）；fixture 用显式列 raw SQL 修。
- **推 `migrations/`/`_journal.json` 前跑完整 backend `bun test`**（不只迁移子集）——journal↔files 失配（含并发 orphan 条目）级联数千 DB 测试红而子集绿。
- **脚本改 `_journal.json`（python `json.dump` 等）产物不带末尾换行，CI Format 必红**（2026-08-18 RFC-311 0181 实撞）：prettier 的 push-前检查覆盖 `packages/**/*.json`。定式合并成一句：**加一条迁移 = 四件套**——`NNNN_*.sql` + journal 条目 + `upgrade-rolling.test.ts` 计数锁 N→N+1 + **对 journal 跑一次 prettier**；四件里漏任何一件都各有一个必红的门（journal↔files 失配 / bun-test 红 / Format 红）。
- **表达式唯一索引**（如 `COALESCE(owner,'')`,name）用 `PRAGMA index_list`/`index_xinfo`/`sqlite_master` 验证，**不能**用 `table_info`。
- **`drizzle-kit generate` 按 journal 的 idx 给新迁移编号，会覆盖已有的 `NNNN_snapshot.json`**（2026-10-14 RFC-370 v2 0257 实撞）：本仓迁移标签从 `0001` 起，idx 比标签小 1（idx 255 = `0256_*`）。生成器把下一条记成 idx 256 却命名 `0256_<name>.sql`，并把新快照写进**已存在的** `meta/0256_snapshot.json`。处置：①把被覆盖的内容挪成 `meta/0257_snapshot.json`，`git checkout HEAD -- meta/0256_snapshot.json` 还原旧快照；②SQL 改名为 `0257_<name>.sql`，journal 里该条 `tag` 同步改；③核对新快照 `prevId` 等于 0256 快照的 `id`；④对新快照与 journal 跑 prettier（生成器输出 tab 缩进）。PostgreSQL 侧用 `bun run db:rfc349-postgresql-schema --append 00NN_<name>` 追加（退表走 `createPostgresqlRetirementUpgrade`），不手写。
- **`file:…?immutable=1` 在 Linux 抛**（macOS 可）；checkpoint+close 后 `-wal/-shm` 仍在，plain `{readonly:true}` 足够。
- **跨平台的沙箱缺陷可以在本平台被确定性证伪/证实——只要 policy 是纯函数**（RFC-251 实证）：`services/sandbox/policy.ts` 的 `computeSandboxPolicy` / `renderBwrapArgs` 明确是 pure（no fs access），所以「Linux 上会生成什么 bwrap argv」在 macOS 上就能算出来。把 argv 按顺序还原成挂载表（`--tmpfs DEST` / `--bind SRC DEST` / `--ro-bind SRC DEST`，**最深的挂载点决定可见性**），就能对任意路径回答「在命名空间里看不看得见」。定式：**永远同时断言一个「应该可见」的对照路径**（如 `appHome/repos`），否则「全都不可见」的建模 bug 会伪装成真实缺陷。别因为「手上没有 Linux」就把这类问题降级成推断。
- **从闭集枚举里删一个值 ≠ 可以删——存量行还在，而严格 schema 会炸整页**（RFC-251 Codex 实现门 P1）：像 `failure_code` 这种「无迁移的普通 TEXT + 应用层 `z.enum`」列，删掉一个码之后，升级前写入该码的**任一**历史行都会让读取端 `.parse()` 失败；如果读取端是**整页/整列表**一次 parse（本仓 `useTaskOperationsPage.ts` 就是），后果是**整页打不开**，而不是那一行降级显示。定式：把**发射域**与**读取域**拆开——可产生的闭集里删掉，另立一个 `LEGACY_*` 只读常量并入解析用的 union，配套保留 i18n 文案（改成「历史失败」语气），并加一条「退役码不可产生但仍可解析」的回归锁。凡是「删枚举值」的改动都要先问：这个值有没有可能已经躺在用户的 DB 里？

## opencode / runtime

- **opencode 行为以本地源码为准、不靠记忆**：进程启动/CLI 参数/`OPENCODE_*`/退出码/agent·skill 加载顺序/输出 XML——遇到就 grep/read 本地 opencode（路径在贡献者本地）。
- **RFC / design 里对 opencode 行为的既有断言，接手时必须对当前源码复核一遍**（RFC-251 事故）：RFC-224 用三条 opencode 行为论断关掉了两个已完工功能（RFC-022 `dependsOn`、RFC-031 plugins）。半个月后按 v1.18.4 源码逐条核，**两条与源码不符、一条系误读**——①V2 插件路径遵守 `OPENCODE_PURE`（`plugin/index.ts:177`），②未知 subagent 直接 fail 而非静默回退默认 agent（`tool/task.ts:131-134`），③`bypassAgentCheck` 跳过的是**权限询问**而非身份校验（`:119-129`）。教训有三层：**(a)** 写进 design 的 opencode 断言会被后续 session 当既成事实继承，必须带 `file:line`，且接手时重新验证（上游会变，你的理解也可能一开始就错）；**(b)** 因外部行为而**关掉产品功能**的决定，判据必须是可复跑的源码引用，不能是"读下来觉得不安全"；**(c)** 那两条拒绝在后端**从来没有测试覆盖**（只有 shared 码表枚举），删掉它们时全套 backend 测试依然全绿——**禁用型分支和正向功能一样需要测试**，否则它是活是死都没人知道。**(d)** 以安全为由**关能力**时，能力影响清单必须作为 breaking change **呈用户逐项确认**，不能只在 design 里自我论证——RFC-224 静默切断了自定义 baseURL provider（生产部署全部 `execution-identity-auth-invalid`），11 天后用户生产炸机才被发现（→ RFC-255 受控恢复）；「哪些部署今天在用什么」不是评审员能替用户回答的问题（此条已升格为 `CLAUDE.md` RFC workflow 第 7 条硬规则）。
- **密封模型枚举 ≠ opencode 目录全集（RFC-255 实测，1.18.8）**：枚举跑在零凭据环境里（`OPENCODE_AUTH_CONTENT='{}'`），而目录 provider 必须经 env/auth 触发 `mergeProvider` 才会进 `providers`（`provider/provider.ts:1517-1541`）⇒ **输出只有免费档 `opencode/*` 七行**，anthropic / openai / azure 等一个都不出现。任何「拿枚举结果当 provider 全集」的判断（典型：校验用户自定义 id 是否与内置冲突）都因此**必然放行**内置 id。而 config 段与目录 id 同名不是新建 provider，是**把目录整体改指你的端点**（`:1583-1590` 合并 + `:1428/:1450` 继承 ⇒ 实测 18 个 anthropic 模型全挂到网关 url）。正解是**静态保留 id 快照 + canary 探针**（注入 `{provider:{<id>:{models:{__canary__:{}}}}}`，输出多于一个模型即说明存在目录继承）。
- **枚举/受控 config 的 `PATH` 只有 `/usr/bin:/bin`——测试桩别写 `node`**（RFC-255 实测）：`models.ts` 的密封 env 硬编码该 PATH，用 node 写的 stub 会以 `exit 127: node: command not found` 失败，且这**正是**真实 fork 二进制会遇到的约束。桩脚本用 `/bin/sh` + grep/sed 即可。
- **`OPENCODE_PURE=1` 会静默清空用户选中的插件**：`plugin/index.ts:177` 是 `flags.pure ? [] : (cfg.plugin_origins ?? [])`——发了 `config.plugin` 却仍带 PURE，结果是**没有报错、没有日志**，opencode 就是不加载。它与 `OPENCODE_DISABLE_DEFAULT_PLUGINS`（`:166`，只关内置 `internalPlugins`）是两个独立轴，别混。定式：这类"两个开关必须一致否则静默失效"的地方，让其中一个**从另一个派生**而不是分别传参（`buildHermeticServerEnv` 从受控 config 的 `plugin` 键推 PURE），再补一条显式断言。
- **拼 permission 记录时，平台强制规则必须「追加在末尾」，不能「就地覆盖」**（RFC-251 Codex 实现门 P1）：OpenCode 把 permission 对象按**键序**生成规则、再用 `findLast` 取最后匹配项（`permission/index.ts:28-34`）。而 JS 里**给已存在的键重新赋值不会移动它**——所以 `{...userPermission}` 之后再 `permission.task = 'deny'`，那条 deny 仍留在用户原来的位置；用户只要在后面写一个 `"*": "allow"`，`findLast` 就选中通配符，平台的 deny **形同虚设**。定式：先**丢弃**用户对平台管控键的覆盖（一张显式 key 集合），再把平台值 append 到末尾；用户其它键原样保留在前。判据测试要断言「受控键的下标 > 用户 `*` 的下标」，光比对最终值看不出这个 bug。
- **opencode 的 `external_directory` 只能按\*\*目录\*\*放行，放行不了单个文件**（RFC-281 业务误伤检视实测）：它的判定 pattern 是 `path.join(dirname(target), '*')`（`tool/external-directory.ts:28-33` @1.18.4），即读 `~/.gitconfig` 时拿去匹配的是 `$HOME/*`。所以往 permission 里写一条精确的 `"/Users/me/.gitconfig": "allow"` **永远匹配不上**（wire 里规则是对的，判定时用的 key 不是它）；要让它生效只能放行 `$HOME/*` —— 那等于把 `.ssh`、`.aws` 一起放行，代价不可接受。**推论**：任何「只放行某几个机器级配置文件」的需求在 opencode 侧做不到，只能整目录放行或不放行；本仓的选择是不放行（agent 读不到 `~/.gitconfig` 这类诊断配置，属已接受的误伤，见 `docs/OPENCODE_CONFIG.md` §6.1）。
- **跨层（顶层 config ↔ agent 条目）的键序不可控，平台规则必须落在「要约束的那个条目自己的 map」里**（RFC-281 T1 实测，1.18.16）：上一条讲的是同一个 map 内的键序，跨层是另一回事。实测两组相反结果——**M1** 顶层 `permission.external_directory:{"*":"deny"}` + agent 条目 `permission:{"*":"allow"}` ⇒ 条目的通配**溶解**顶层 deny（越界放行）；**M2** 顶层同 deny + 条目 `external_directory:{"<dir>/*":"allow"}` ⇒ 条目白名单**没生效**（仍被拒）。两者方向相反 ⇒ 合并后谁在前不可预测。定式：**要约束业务 agent，就把规则写进每个业务 agent 条目自己的 permission 里**（并按上一条追加到作者键之后）；顶层 `config.permission` 只用来覆盖**没有平台条目**的对象（opencode 原生 `general`/`explore` 子代理吃 defaults + 全局，够不着条目级注入）。
- **给工具发 `'allow'` 等于 pattern `*`——要限定目标就得发 pattern 映射**（同门 P1）：`task: 'allow'` 会让模型委派给**任意** `subagent_type`，而 opencode 的**内置** agent（`general`/`explore`/`build`/`plan`…）始终在注册表里、不受我们 config 控制，各自带默认的写/shell 面 ⇒ 一个自身禁了 bash 的 root 能借 `general` 拿回能力。正确形态是 `{ '*': 'deny', <每个允许的目标>: 'allow' }`（`*` 在前，具体名在后，靠 `findLast` 让具体名赢）。同理适用于任何「按名字挑目标」的工具权限。
- **子代理的最终 permission = `merge(agent.permission, session.permission)` 且 `findLast` 后者赢**（`session/llm.ts:149-151`，`Permission.merge` 就是 `flat()`）。`agent/subagent-permissions.ts:21-23` 会把**父 session** 的 deny 规则（外加 `external_directory`）并进子 session。**注意区分两个 permission 面**：平台那条长长的工具 deny 尾巴（read/edit/write/grep/glob/…）在**受控配置的 agent 条目**里，而**不在 session 上**——平台建 session 只传 `ROOT_SESSION_PERMISSION_RULES` 三条（`question`/`plan_enter`/`plan_exit` 全 deny，`directApiSchemas.ts:73-77`）。所以继承下去的只有这三条无害 deny，子代理条目自带的 `bash: allow` 等仍然生效。推论有二：①子代理条目**必须自带完整 permission**（它不从父 agent 条目继承任何东西，什么都不声明就什么都没有）；②**若哪天往 root session permission 里加工具级 deny，会连坐所有子代理**，且表现为「模型干不动活」而非报错——要加只能加在 agent 条目上。
- **OpenCode 的 SSE 工具快照是单行 JSON，line budget 不能小于 event budget**：`message.part.updated` 会在 completed tool state 里重复输出和 metadata，读一个被 shell 截断的大文件就能产生约 76 KiB 的合法单行事件。若 parser 默认 `maxLineBytes=64 KiB`、但 `maxEventBytes=1 MiB`，实际效果是更小的隐藏硬上限：Agent 第一轮工具调用成功、第二轮前稳定报 `execution-identity-stream-failed`，进程重试也无法自愈。默认 line/event/buffer 三个 ceiling 要相容；自定义小预算仍可用于拒绝/单测。
- **verified business plan 的 `PATH` 是能力白名单，不是 daemon `PATH` 的继承品**：只写 `/usr/bin:/bin` 会让 Agent 里的 `bun test` 在已安装 Bun 的机器上仍报 `bun: command not found`。需要 Bun 时，从 daemon 实际解析到的 binary 做 bytes snapshot/freeze，再把 run-scoped seal 目录显式加入 model shell 与 local MCP 的同一份 `PATH` 和只读 bind；不能暴露用户 home 目录，也不能只修 shell 忘了 MCP。
- **run-scoped toolchain 绝对路径不是跨节点断言**：fanout 每个 Agent 都有独立 run id，因此 `/.../<node-run-id>/opencode-identity-seal/toolchain/bun` 只对本次进程有效。跨分片/重跑要比较 version、binary SHA-256、`toolchain/bun` 相对后缀与命令退出码；把另一个分片的绝对路径当当前路径会产生假失败。
- **inline `OPENCODE_CONFIG_CONTENT` 并非最高优先级**（本机 v1.18.4 实证）：其后仍合并 active-org/managed/MDM/`mode`/`OPENCODE_PERMISSION` 覆盖同名 agent；`disable`/`mode:subagent` 还能让 `--agent` 回退默认。CLAUDE.md「Resolved open questions」的旧断言错误，执行身份完整性见 **RFC-224**。
- **opencode 严格 yargs 拒 `-` 开头裸位置参** → prompt 必须放 `--` 之后（`buildCommand`）。
- **1.18 移除 `--dangerously-skip-permissions` 改 `--auto`**：按探测版本选拼写（`resolveAutoApproveFlag`）；失败形态=stderr 纯 usage + exit1；垃圾版本串须 `extractVersion` 归一化。
- **OpenCode 是可选 runtime，不是 daemon boot gate（RFC-226）**：启动不得解析/执行 `opencode --version`，`/health.opencodeVersion` 为 null；版本门后移到 runtime status/Test/models/doctor 与实际使用，不合格 runtime 自身失败，daemon/其它 runtime 继续可用。
- **改 opencode argv 契约要同步两类桩**：TS fixtures **和** 6 个 `e2e/fixtures/*.sh` shell 桩（golden 只覆 TS）。跨 spec `code 3`/<1s/首 agent-node 红 = 桩契约失配。
- **新加系统 Agent 调用方：`observationDemand.originalAttempt` 必须按次区分，后台运行不要自带短预算**（RFC-370 托管验收实撞，2026-10-19）：托管执行按 `(feature, kind, originalId, originalAttempt)` 派生的身份持久，同一身份的再次调用拿到的是已记录的结果（防重复执行）。变更叙述曾用内容摘要当 attempt，失败后重新生成永远拿回上一次的失败；意图轮次、蒸馏作业次数、探测 nonce、反问请求才是正确的按次身份。预算同理：托管 Agent 一轮包括平台受理与容器启动，繁忙集群上约 3 分钟，叙述自带的 120 秒每次都被取消。后台运行用系统 Agent 默认预算，只有回答同步 HTTP 请求的探测才需要按 HTTP 时限压低预算。
- **OpenCode 每次启动都往 Git 公共目录写 `opencode`（项目 ID 缓存），Agent 的 RFC-130 链接工作树共用宿主仓库的 `.git`**（RFC-370 托管验收实撞，2026-10-19）：源码见 opencode `packages/core/src/project.ts:124-126`（写入），调用方 `packages/opencode/src/project/project.ts:306-308`（非 global 项目、git 仓库即写）。于是对宿主 `.git` 做前后字节快照的守卫（开发数字员工 / Mission 的 `git-meta` 受保护根）在第一轮真实 OpenCode 后必报 `added git-meta/opencode`，单机与托管一样，与 Agent 有没有执行 git 命令无关；mock-opencode 与模拟 Agent 写文件的测试都不写它，所以测试从没撞到。这类「运行时自己的记账文件」走 `RUNTIME_OWNED_GIT_METADATA_PREFIXES`，与 TaskEngine 自有的 `PLATFORM_OWNED_GIT_METADATA_PREFIXES` 分开；新增对 `.git` 的快照类守卫时先想清楚运行时进程本身会写什么。
- **系统代理（非任务链）的 spawn 走统一装配**（RFC-282 更新；本条原文教的 `markProductionOpencodeCommand` / `legacyTestPath` / `rfc224-source-reachability.test.ts` 三者已被 RFC-276 删除）：新系统代理不要手搭 spawn——构造 `AgentSpawnContext`（persona-only = `injection: { mcps: [] }`、省略 `taskMounts`）调 `driver.buildAgentSpawn`，mock 二进制经 `binaryOverride`（数组头，presence 即关凭据桥）注入；对拍/示例见 `runtimeSmoke.ts` 与 `rfc282-b1a-unified-spawn-parity.test.ts`
- **macOS 下用 `mkdtemp(tmpdir())` 喂 `AGENT_WORKFLOW_HOME`/store 根会撞 verified 链路的反符号链接防线**：`/var`→`/private/var` 是符号链接，hermetic 布局的 `ensurePrivateDirectory` 逐级 lstat fail-closed（`execution-identity-store-unsafe`）。写真机/live 测试先 `realpath` 规范化（identity-preflight 套件的 `canonicalTmp` 即此意）；生产 `~/.agent-workflow` 无此问题。
- **VM 的 `C:\aw` 是非 git overlay，会陈旧，掩盖「当前代码」的 win32 bug**：真机验收把仓库 scp/同步进 `C:\aw`（非 git），若只同步改动文件，**新增文件（如 RFC-256 的 `machineConfig.ts`）不会自动到位**，于是 VM 上跑的其实是「你手上这份产品代码 + VM 上那份陈旧的其余文件」的混合体。RFC-254 T31 实例：早先「完整 verified plan 真机 5/5 pass」跑的是 VM 上**旧的 `verifiedPlan.ts`**（无 RFC-256 的 line-989），故没碰到 bug#4；是 x64 `windows-platform` CI 腿（**fresh `actions/checkout`**）才暴露 store-unsafe。判据/纪律：①**改到 verified 核心后，把牵连到的当前文件全 scp 到 VM**（连同其 import 的新文件），别信「VM 上那份」；②**`windows-platform` CI 腿（干净 checkout）才是 win32 的权威信号**，VM probe 是快速迭代/交互诊断用，不能替代 CI；③import 报 `Cannot find module './X'` 于 VM = VM 缺了新文件，先补齐再下结论；④**`git archive HEAD | tar -x` 只「增/覆盖」不「删」**——main 上被删除的文件（如 `CustomProviderCard.tsx` 被 RFC-256 revert 删掉）**仍残留在 VM overlay**，源码扫描类测试（AST 指纹 / 结构守卫）会把这个幽灵文件当现存源扫进去而假红；判据是「本地当前源 POSIX 跑绿、VM 红且红在一个本地 HEAD 已不存在的文件」⇒ 从 VM 删掉该幽灵文件（或整树重新 clone）再判。
- **Windows 上 `fs.constants.O_NOFOLLOW === undefined`（Bun 实测），`flags | undefined = flags`，故 O_NOFOLLOW 静默变 no-op**：任何 `openSync(p, O_RDONLY | O_NOFOLLOW)` 的「不跟随最终 symlink」防护在 win32 直接消失，靠它接 `ELOOP` 的 TOCTOU 兜底永不触发（`worktreeFileContent.ts:openContainedFile` 即此，task#12）。判据：凡以 O_NOFOLLOW 防 realpath-后-open 换链的地方，win32 需改用**句柄身份复核**（open 后 `fstat` 的 dev/ino 与 open 前 `lstat` 比对，`fileTrust.assertSameFileIdentityForHost`，RFC-254 T40a 令 win32 dev/ino 权威）补上。realpath containment 主闸不受影响（静态越界与 `..` 仍拦）。
- **Windows 上 `fs.realpathSync`（JS 版）不展开 8.3 短名，`realpathSync.native` 才展开**：`realpathSync('C:\\OPENCO~1\\VERYLO~1\\repo')` 原样返回短名（且 `resolve(p)===p` 为真，即「词法规范」），而 `realpathSync.native` 走 `GetFinalPathNameByHandle` 返回长名 `C:\\OpenCodeTemp\\verylongdirname12345\\repo`。**GitHub windows-latest 的 `os.tmpdir()` 正是 8.3 短名**（`C:\\Users\\RUNNER~1\\...`，用户名 `runneradmin`>8 字符）。后果：测试若 `mkdtemp(tmpdir())` 建仓、`git init` 用短名路径、再 `realpathSync` 拿「规范」路径去和 **git 输出**（`--git-common-dir` / `worktree list` 恒返回长名）比对，短↔长不一致会踩 `netlessProjection` 的 canonicality/containment 判定 → `execution-identity-source-changed`（本机 ARM64 tmpdir 非短名故绿、x64 runner 红——RFC-254 T31 windows-platform 腿实测，真机短名探针复现）。**定式**：凡测试要把 tmpdir 路径喂给「随后又被 git 读回」的逻辑，用 `realpathSync.native(mkdtempSync(...))` 统一到长名（`rfc254-verified-plan-win32.test.ts` 的 `longTemp`）。**生产免疫**：worktree 根出自 `os.homedir()`（长名）；但若未来 admin 把 appHome 配在短名目录下，`netlessProjection` 的 `realpath`（fs/promises 版，同样不展开短名）会和 git 长名输出打架——记 `docs/audit-backlog.md` 的纵深健壮性项。
- **对 opencode 内置资产钉「单一字节 digest」= 给自己埋版本炸弹**：`PINNED_BUILTIN_SKILL` 曾钉死内置 skill 正文 digest，opencode 1.18.8 重写该正文（name/description/location 逐字未变）→ 生产 `verifyPinnedSkillInventory` 对该版本**每次 verified 运行**都 `execution-identity-skill-mismatch`（夜跑 `opencode latest` 腿先于用户拦到）。与 RFC-227 版本中立冲突。正解：身份字段仍逐字精确，正文改为**已审阅发行版 digest 白名单**（未知正文仍 fail-closed，新增条目=人工 diff 过）。判据：`latest` 腿红而钉版腿绿 ⇒ 上游漂移，不是本次改动。
- **有界-spawn 定式**：`killProcessTree`（`process.kill(-pid)` 组杀）+ `detached:true` + 超时 SIGKILL + **finally 无条件组杀**（收 fork-then-exit 孙进程）+ 流式 capped reader（防 stderr 洪泛 OOM）。现 4+ 处（opencode/models/git/sandbox）= dedup 候选。
- **沙箱边界规则一旦有第二份副本，必然漂移成漏洞**：RFC-242 T5 在 claude 侧私抄了一份 opencode 的 git 投影，漏掉三道检查里的全部三道，结果是**可写 allow-back 逃逸**（下一条）。写第二个运行时的同类逻辑时，默认动作是**提取共用模块**、把两边语义差做成显式参数（如 `undescribableRepo: 'fail-closed' | 'skip-projection'`），不是复制后微调。判据：凡「攻击者可影响的路径 → manifest 里的可写子树」这类规则，全仓必须只有一份实现（现为 `services/runtime/netlessProjection.ts`）。
- **`git rev-parse --git-common-dir` 的答案来自工作区内可写的 `.git` 指针，不是可信输入**：`<worktree>/.git` 是普通文件，agent（以及被围栏的 MCP 子进程本身）可写；改成 `gitdir: <任意其它仓>/.git` 后 git **如实报告**那个目录（git 2.50.1 实测，目标只需含 `HEAD`+`objects/`+`refs/`）。把它当可写投影 = 把 daemon 身份的 hook 目录送给模型。防线只有一条：common dir 落在 worktree 之外时，用 `git worktree list --porcelain` 验证**该 worktree 确实注册在那个 common dir 里**（`assertRegisteredGitWorktree`）。附带：git 会自行规范化指针里的 symlink，故「报告路径 realpath ≠ 自身」是纵深防御而非活漏洞。
- **重入型 run 目录里的私有子目录必须 `lstat` 拒链接**：inline-clarify 复用同一 `runRoot`，上一轮的模型可控子进程对 scratch 有写权限，可把 `home`/`tmp` 换成 symlink；`mkdir(...,{recursive:true})` 会**接受**已存在的链接、`realpath` 忠实跟随，于是下一轮把外部目录当 HOME 写进 manifest 并授予可写。定式：逐级非递归 `mkdir` + `lstat` 拒 symlink/非目录 + 全路径 `realpath === self`（`ensurePrivateNetlessDirectory`）。
- **`Bun.which('./x/y')` 按 daemon 的 cwd 解析，不是按你想要的 cwd**：含斜杠的相对 token 交给 `Bun.which` 要么返回 null、要么命中安装目录里的同名无关文件。用户配置里的相对命令必须显式 `resolve(<预期 cwd>, token)`，PATH 查找只留给**裸名字**。
- **围栏子进程的 PATH 还要能找到 shebang 解释器**：`npx` realpath 到 `.../npm/bin/npx-cli.js`（`#!/usr/bin/env node`）而同目录**没有** `node` → 围栏内 `exit 127`。只把命令自身的 dirname 加进 PATH 不够，要解析 `#!` 链把解释器目录也加进去（已在 `/usr/bin:/bin` 里的解释器不必重复投影）。**更要命的是它的失败形态**：claude 报 `mcp_servers:[{status:"failed"}]`、工具表缺失，而节点照常 `is_error:false` 成功——**安全围栏导致的能力丢失必须做成节点级显式失败**，否则没人会发现。
- **一个能力往往有「工具」和「发现源」两个独立开关，只修一个等于没修**（claude skills，2026-08-04 + 2026-08-09 连续两次）：`skill:'allow'` 翻成 `--tools …,Skill` 只给了**工具**；技能实体还要 CLI 去扫 `$CLAUDE_CONFIG_DIR/skills`，而那次扫描被 `--setting-sources` 单独把着（`""` ⇒ `Tg("userSettings")` false ⇒ 整个目录不 readdir）。第一次修掉 `--disable-slash-commands` 后所有人都以为好了，**技能依然一个都进不去**，直到用户在生产报「找不到 skill」。判据与定式：**凡为收窄安全面加的 flag，逐个去二进制/源码里查它到底关掉了什么**（`--disable-slash-commands` 的 help 原文是 "Disable all skills"，`--setting-sources` 的文案只字未提技能发现），别信自己代码里的注释；**修完必须拿真机跑一次「能力真的在」的正向验证**——本次用的是把 API 指向死回环端口、只读 `system/init` 事件的 `skills[]`/`plugins[]` 数组，零 token 就能对照三种 flag 形态。
- **运行日志里的「注入情况」必须是真实注入，不能是「我们选中了什么」**（2026-08-09 实测）：claude 的 spawn 诊断长期打 `pluginCount`/`pluginNames`，而 claude **根本没有插件面** —— 日志说注入了 N 个，进程装载 0 个。运维看这条线做判断，它撒谎比不打更糟。opencode 侧 RFC-256 的 `machineConfigIgnoredPlugins` 是正确姿势（注释原话：「report the count so that limit is visible in the run log instead of looking like a silent no-op」）。定式：**诊断字段与 fail-closed 校验用同一份派生**（本仓现为 `SpawnPlan.declaredCapabilities`），一份数据既进日志又进校验，构造上不可能互相矛盾；被忽略的东西按 `xxxIgnored*` 命名如实报出来，别复用听起来像「已注入」的名字。
- **两个运行时对同一份 agent 定义的语义必须逐条对照，别假设对称**（三次事故同一根因）：`skill:'allow'`→claude 要额外的发现源、`task:'allow'`→opencode 由闭包**自动**开而 claude 要用户手写、纯 deny 声明→opencode 是「除此之外全开」而 claude 是「一个都不开」。新增 / 修改任一运行时的注入面时，把 `agent.*` 的每个字段在两边各走一遍「收集 → 注入 → **运行时真的能用**」，第三段最容易缺，而且缺了永远是静默的。判据：能不能从运行时自己的启动清单（claude 的 `system/init` 给 `tools`/`agents`/`skills`/`mcp_servers`，opencode 走 verified inventory）把它证出来——RFC-280 把这一步做成了框架级常规：`services/execution/startupVerification.ts` 对每次 spawn 的声明注入清单 × runtime 启动清单做差集，业务节点落持久告警、MCP 测试台 fail-closed，见下条。
- **「注入了」和「运行时真的加载了」是两件事，第三段缺失永远静默——必须框架级验证，别靠 agent 口头反馈**（RFC-280，起于两起同症状不同根因的「agent 找不到 MCP」故障：一是 RFC-276 前的 launcher 身份门残留拦掉了 opencode 本体，二是 agent 根本没引用那个 MCP）。教训分三层：①**盘点先于动手**——当时 spawn 层有 5 条平行链路（业务 runner / 系统 agent systemAgentRun / MCP 测试台 / 冒烟探针 / 记忆蒸馏器）、MCP×4·agent 定义×6·skill×3 套平行注入转换、`parseStartupInventory` 是零消费方的死代码；没有全盘点会把局部补丁打在错误的层。②**注入转换收敛为单一实现**（`services/execution/agentInjection.ts`）+ 每次 spawn 产 `DeclaredManifest`（含 disabled 跳过 / dropped 参数 / 无法观测面），run 后与 runtime 启动清单差集 → `node_runs.startup_verification_json`：业务节点持久告警不 fail、测试台 fail-closed（`mcp-test-mcp-unusable` / 观测源缺失即 `mcp-test-verification-unavailable`，绝不 fail-open）。③**进程可靠性收敛为单点**——5 条链路的 spawn/stdin/timeout/TERM→KILL/reap/drain 全归 `managedProcess`（`agentProcess.ts` 适配）。收编 runner 时踩过一个隐性契约坑：runner 的 stdout 回调**会抛**（runtime-lease 声明 / session-id 变更守卫 / DB 错误），旧 `settlePump` 捕获置 `streamPumpFailed` 而不传播——曾把 managedProcess 对应的 `onPumpError`+`allSettled` drain 当投机性回退，结果 rfc026/042/056/210 因 rejection 逃逸成异常全红。判据：**收编「久经考验的自建进程管理」前，先把它捕获但不外抛的每一个 try 找出来**（`grep 'catch' + 'startKill\|streamPumpFailed'`），那些静默容错往往是必需语义而非冗余。fail-closed 首跑还抓到自家 real-e2e mock 的 init 缺 `mcp_servers`——这正是该语义要抓的「号称连上却拿不出启动证据」，是信号不是噪声。
- **放开一个发现源，就要重新审计那条路径上的全部加载语义**：`--setting-sources user` 让技能目录重新被扫，**同时**让 CLI 把带 `.claude-plugin/plugin.json` 的技能目录当**插件**加载（`<name>@skills-dir`，可带 hooks/agents/mcpServers ⇒ 任意命令执行）。此前不炸只是因为 `""` 顺手把两者一起关了——**「碰巧安全」在你修好隔壁的 bug 那一刻就到期了**。定式：安全性来自某个开关的**副作用**时，把它写成显式防线（这里是 `stageSkills` 按 basename 精确剔除 `.claude-plugin`）并单独加测试，别让它继续搭便车。
- **拆掉一个平台注入面时，必须同时改依赖它的\*\*读取面\*\*——带 fallback 的读取面尤其危险，默认部署会替你把 bug 藏住**（2026-08-12 实测，claude 子代理转写捕获）：RFC-111 写捕获时平台把每次运行密封进私有 `CLAUDE_CONFIG_DIR=<runRoot>/.claude`，于是捕获按 `<runRoot>/<leaf>` 找 `projects/`，再挂一条硬编码 `~/.claude` 兜底「以防 claude 以后改行为」。RFC-276 把密封拆了（`claudeCode/spawn.ts` 的 `assembleClaudeEnv` 不再写任何 config-dir env，子进程继承 daemon 的），**没人回头改捕获**：主候选从此指向一个谁都不会写的目录，兜底反而成了唯一生效路径。后果是默认机器（没导出 `CLAUDE_CONFIG_DIR`、home 就是 `~/.claude`）一切正常、**看不出任何问题**，而导出了该变量或换了 fork 配置根的部署，每条子代理转写都被丢弃，唯一信号是一行 `claude-subagent-capture-session-dir-not-found` warn。判据与定式：①**注入面 RFC 的验收清单里要有一条「谁在读这个位置」**（`grep` 该路径/env 的全部消费方，写面和读面同一批改）；②**兜底候选会掩盖主候选失效**——凡「主 + fallback」的定位逻辑，必须有一条测试锁住主候选**单独**能命中，否则主候选烂掉时全套测试仍绿；③读运行时私有目录要按**运行时自己的解析规则**推导，别用宿主的：`os.homedir()` 在 Bun 里只认进程启动时的 `$HOME`（实测 mid-process 改 `process.env.HOME` 不生效），而被拉起的 Node CLI 是**动态**读 `$HOME`/`%USERPROFILE%` 的——两者在改过 HOME 的 daemon 下会指向不同目录（现由 `claudeCode/sessionCapture.ts` 的 `spawnHome`/`claudeUserConfigRoots` 统一，锚 `runtime-claude-capture.test.ts` 底部回归块）。
- **bwrap `--setenv NAME VALUE` 把密钥写进世界可读的 `/proc/<pid>/cmdline`**：bwrap 无 `--clearenv` 时把**自己的** environ 原样交给子进程，所以正确做法是把 env 交给 bwrap **进程**（`Bun.spawn({env})`），argv 里一个字节都不放。同理，任何「把密钥移出 argv」的声明都要顺着链路查到底——remote MCP 的 header 曾在 claude 的 `--mcp-config` inline JSON 里（进 `/proc/<pid>/cmdline`），RFC-280 §7.1 已把业务/系统 agent/测试台三条 claude 路径统一改为写 `0600` 文件传路径，该 audit-backlog 条目关闭。

- **opencode 作为 MCP **客户端**的三条实测行为（RFC-247 设计期读源码确认，写服务端必须知道）**：
  ① `packages/opencode/src/mcp/catalog.ts:53-67` 调工具时传 `{ resetTimeoutOnProgress: true, onprogress: () => {} }`，源码注释明写「SDK 只有这个 hook 存在时才发 progress token，从而启用超时重置」⇒ **每条 progress notification 都会重置客户端超时**，长驻工具只要心跳频率高于客户端超时就能一直挂着；
  ② `mcp/index.ts:38` `DEFAULT_TIMEOUT = 30_000`——**`packages/core/src/v1/config/mcp.ts` 的 schema 注解写「默认 5000」是过期文案**，以代码为准；同一个 `timeout` 既做连接超时（`:286`）又做请求超时（`:662-664`）；
  ③ `core/src/v1/config/mcp.ts:44-60` 的 `Remote.oauth` **不显式设 `false` 就默认开启 OAuth 自动探测**，opencode 会对你的端点发起 discovery。给用户的远程 MCP 配置片段**必须带 `oauth: false`**，否则第一次连接就走错路径。
  另：`catalog.ts:47` 会**强制**给你的 `inputSchema` 加 `additionalProperties: false`（入参 schema 必须闭合）；`:69-75` 在 `isError` 时把 text content 拼起来 throw（错误文本必须自解释且**不得含密钥**）。

## 工作流提示与人工重跑

- **框架已经组合好的 prompt 不是用户模板，不能再跑一次 `{{token}}` 展开**：工作组回合和动态工作流编排器会先把 goal、charter、消息与结果围栏成完整 prompt；若随后仍走普通 Workflow `promptTemplate` 替换器，用户数据里的任意 `{{literal}}` 会被当成不存在的端口并静默删掉。渲染入口必须显式区分 author template 与 framework-composed prompt，后者原样保留；附加工作组协议块前也要强制建立空行段落边界，防止 `</aw-input>## ...` 粘连。
- **“显示完成门”与“持久门状态”必须是同一个 CAS 事实**：Free-collab 的机械收敛没有 Leader `wg_decision(done)` 帮它做 `idle → declared`；若只创建 holder/系统消息再尝试 `declared → awaiting_confirmation`，UI 看似等待批准，数据库仍是 `idle`，confirm API 必然拒绝。任何共享 gate helper 都要先建立调用模式缺失的前置状态，再开门。
- **有界重试结束必须消费触发它的旧输入**：Leader 的 clarify-forbidden 重试耗尽后若不推进 member cursor，wake oracle 会立刻拿同一旧消息再次唤醒，完全绕过 idle-nudge 上限并瞬间烧完 `maxRounds`。`drop-and-continue` 不是空 `return`；先提交 cursor/attempt 等进度事实，才允许调度器决定下一次唤醒。
- **尾部指令只能引用本轮实际可见的上下文**：Clarify Q&A 在成功产出后会按代际淘汰；评审驳回重跑若尾部仍写“use the answers above”，Agent 会因为上方根本没有答案而再次反问，继而触发 clarify-forbidden。提示拼装必须从同一个 `answersVisible` 判据同时决定 Q&A 块与 STOP 尾句；不可见时改为从 Prior Output / resumed session 恢复已定选择并直接完成。
- **乱码先走评审闭环，不做无条件转码**：provider 可能直接返回“äº¤ä»”一类已经双重编码的原文，数据库与前端只是在如实展示。review 应退回并要求 Agent 丢弃乱码 Prior Output、重新读取 UTF-8 source 生成；自动 latin1→UTF-8 会误改本来合法的文本。

## 构建 / 后端 wire

- **单二进制 smoke（`bun run build:binary`）会抓 typecheck/`bun:test` 抓不到的模块初始化循环**；推 shared-export 改动前先跑（RFC-079 事故）。
- **`buildLaunchBody`/`buildLaunchBodyMultiRepo` 白名单 `POST /api/tasks` 字段并丢弃 extras**：加进 `launchCommon` ≠ 上线——必须在 helper 里 stamp（共享 `stampLaunchExtras`）；launch 测试只断言 source-spread（根因），别被绿测试骗过。
- **wrapper 私有 canonical 不是 worktree 锁的例外**：同一任务的 wrapper 与顶层 sibling 会并发启动，但它们的 `git worktree add/remove` 都改同一个仓库的 `.git/worktrees` 注册表；wrapper 新建必须与普通 Agent 共用任务级 `writeSem` 的短窗口。裸创建会在 Linux coverage / 高负载下留下半初始化 `commondir`，表现为随机 `isolated worktree setup failed`，而不是业务节点失败。
- **后台清扫 loop 写 node_run / task 前必须过「活跃驱动门」`isTaskActive`**（先例 `lifecycleRepair/helpers.ts` `schedulerLivenessGate`）。RFC-230 事故：周期孤儿回收器是唯一绕过这道门的后台写者，且判活口径是 `pid === null ⇒ 进程已消失`——而 wrapper（git/loop/fanout）记账行**永不写 pid**（`pid` 全仓唯一写点在 `runner.ts` spawn 之后），于是内层跑超 60s 宽限期的 wrapper 被误判成孤儿翻 `interrupted`，收尾撞终态守卫→整任务 `scheduler error` 失败，还顺带伪造出 S3「任务在跑但节点全终态」卡死现场。**通用规律：新增一类 run / 行时先问「它的活性证据从哪来」**——没有进程 ≠ 已经死了，容器类行的活性委派给内层行，最终才落到真实进程或真实驱动；证据缺席一律判活（误收=打断活任务，漏收=残骸多活到开机清扫，代价不对称）。
- **注入式判据 = 真实判据零覆盖**：`isGone`/`probe` 这类注入 seam 让生产口径永远走不到测试里（`design/test-guard-audit-2026-07-21/01-gaps.md` 的 `B2-lifecycle-1`/`M1-lcov-4` 记过、RFC-230 兑现）。注入的是**探针**（pid 是否活）而非**判据**（这行是否该被判死）——判据必须有直测。
- **settings 里的一个数字要真正生效，得穿过三段漏斗，少一段就是「保存了但没用」的假门**：①`resolveLaunchRuntimeConfig`（config.json → `StartTaskDeps`）、②`runtimeConfigOpts`（deps → `RunTaskOptions`，start/resume/retry 三处 kick 共用）、③RFC-243 的 `buildChildDeps`（父调度器 opts → 子任务 deps）。**同一形状的漏接线已经犯过三次**：RFC-108 的 `defaultPerNodeTimeoutMs`（节点根本没有超时上限）、RFC-103 的 `maxConcurrentNodes`（生产恒走默认 4）、RFC-266 的 `multiProcessSubprocessConcurrency`（扇出并发恒为 4，且**前端有输入框、schema 有字段、调度器有消费点**，三头都在、中间全断，所以从任何单点看都像接好了）。判据：加 config 键时**先写「三段都出现」的源码锚点断言**再写实现（`rfc103-launch-config-passthrough.test.ts` 是现成的落点）；review 别只看「调度器读没读」。
- **同一漏斗的第四次事故，形态变了：漏的不是数字，是「服务对象」**（RFC-269，2026-08-10 实机验收挖出）。`CodeHostConnectionsService` 只在 `mountCodeHostRoutes` 里就地构造，**全仓没有任何生产路径把它注进调度器**：`buildStartTaskDeps` 没有、`StartTaskDeps` 连字段都没声明、`buildChildDeps` 也没有。于是 `code-host-call` 节点在**任何**真实任务里恒定 `code-host-not-configured`，与「管理员根本没配」完全同形——实测连接已配好、设置页「测试连接」返回 ok，节点照样失败。**两个放大因素**：①兄弟参数（`maxConcurrentCodeHostCalls` / `codeHostRequestTimeoutMs`）都老老实实穿过了三段漏斗，从代码上看这一族「显然接好了」；②整套 RFC-269 单测全绿，因为它们都直接调 `executeCodeHostCall` 并**自己注入** connection，没有一条断言走「从磁盘取凭据」那一段。**判据升级**：漏斗断言不能只覆盖标量配置键——凡是节点执行要用的**依赖对象**（凭据服务、探针、外呼客户端）同样要有「不注入时也能拿到」的直测；`opts.x?.foo() ?? null` 这种写法一旦 `x` 恒为 undefined，读起来像「自跳过」，实际是「功能整条没接」。本次修法是收成**一个**懒解析点（`resolveCodeHostConnectionsFromKeyFile`，注入优先、只读密钥文件不创建；后来凭据服务改由 bootstrap 装配一份交给任务运行时，这个函数已随 RFC-735 删除），而不是去补第十五处展开点。
- **daemon 级单例 + resize-on-read 的限流器，漏传参数不是「保持原值」而是「倒灌默认值」**：`getNodePoolSemaphore(db, kind, opts.x ?? 4)` 在每次 `runTask` 都会把共享实例 resize 成传进来的值，于是**任何**没带上该键的 runTask 调用方（RFC-266 差点漏掉的 `buildChildDeps`）都会把管理员配置的上限静默改回默认——影响的是**整个 daemon**，不只是那一个任务。凡是「读的时候顺便 resize 共享对象」的设计，都要把「所有调用方都必须带值」写成测试，而不是靠 `?? 默认值` 兜底。
- **deps 链字段改名必须枚举全部承载类型——spread 透传会把留旧名的键静默丢在边界外**（RFC-282 C1 实测，2026-08-12）：把 `RunTaskOptions.opencodeCmd` 改名 `binaryOverride` 时漏了上游 `StartTaskDeps`/`FusionDeps`/daemon auto-resume deps 三个载体，而 task.ts 的透传写法是 `...(deps.opencodeCmd ? { opencodeCmd: deps.opencodeCmd } : {})`——**spread 进目标类型不触发 excess property check**，tsc 全绿、键在 RunTaskOptions 门口静默蒸发，表现为 mock 二进制失联、测试任务走真 opencode 超时 failed。三段漏斗族的第五形态：前四次是「键没接」，这次是「键改名后旧名残段照跑」。判据：改名 deps 字段时 `grep -rn "旧名"` 必须清零到只剩围栏内合法使用，**顶层载体类型改名后让 tsc 把全部断链显形**（错误驱动清零），且靠真子进程 e2e（mock 头必须真被 spawn）兜底——纯 mock 单测抓不到这层。
- **「改了设置不生效」多半不是没接线，而是只在启动时读**：共享限流器支持热 resize（`util/semaphore.ts` 增容会 drain 排队者、缩容不抢占），但 RFC-266 之前唯一的 resize 调用方是 `runTask` ⇒ 新值要等下一个任务启动才套上，没有新任务就永远不生效。定式：daemon 级可变配置在 `PUT /api/config` 里就地生效（`routes/config.ts` 已有 RFC-233 `setMode` 的线性化点先例，写在 `applyConfigPatch` **之后**，写盘失败不得留下"已按新值放行"的既成事实）；per-task 的实例要热生效则必须先有 daemon 级注册表（`taskFanoutPools.ts`，生命周期照抄 `taskWriteLocks.ts` 的「gc 只许 runTask finally 调 + idle 守卫」，否则删了再建会把一个池裂成两个、任务以双倍并发跑）。

## 门检视（本仓工作流的一部分）

> 强制门时机与坑。
>
> **2026-11-27 起**：设计门与实现门由本 session 派生的 **subagent** 执行，不指定评审工具或模型（规则在 `CLAUDE.md`
> §工作准则「独立检视双门」）。本节与下一节里点名 Codex 的条目，是此前用该工具做门检视时积累的经验：
> 讲评审方法的（限定范围、错开视角、按验收标准逐条对账等）对任何执行者都适用；讲该工具自身行为的
> （job 僵尸、读 stdin、job registry 等）只在仍然用它时参考。

- **两个门**：写完 RFC 请批前（**设计门**）+ 改完代码 declare done 前（**实现门**），每次修 findings。这是 CI 之外的额外门（RFC-101 抓过 7 个真问题）。
- **共享树上从分离 worktree 跑**：并发 session 的 diff 会**吞掉**你的 review（你的代码出 0 findings）；从 pin 到你 commit 的分离 worktree 跑，并 grep job log 证明这不是空洞通过。
- **rescue job 会僵尸**（status=running 但 result=no-job-found、rollout mtime 冻结、0% CPU）；从 `~/.codex/sessions` 的 rollout jsonl 里抢救 pre-stall finding 独立复核；分离 job 无自动通知，须 bg 轮询 status。
- **分离 worktree 里必须真跑 `bun install`，`cp -R node_modules` 是无效捷径**（2026-08-08 实测）：`git worktree add` 不带任何 node_modules，而 cp 过去的那份**丢掉 bun 的 workspace link**（`@agent-workflow/shared` 直接 "Cannot find module"），手工补 symlink 又会卡在下一层（`Cannot find package 'zod'`，嵌套依赖同样没跟着走）。症状是 Codex 想验证结论时 `bun test` exit 1，于是**整轮 review 退化成纯代码阅读**——它照样报 finding，但少了自证环节，而你从 companion 日志里只看得到一行 "Command failed"，很容易漏掉自己的 review 弱了一档。定式：worktree 建好后立刻 `bun install --frozen-lockfile`（约 1.2s，本仓 1542 包），跑一个测试文件确认绿，再启 review。

- **主干开发下 Codex 的 `review` 圈不出「你的」改动**：它按 `--base` 算 diff，而共享 main 上那个区间里必然混着并发 session 的提交——实测它会跑去读别人 RFC 的文件并对着那些代码出 findings。分离 worktree 解决的是「工作树里的未提交改动」，解决不了「区间里的他人提交」。当本轮改动跨了别人的提交，改用**独立子代理**评审并把**确切文件清单**写进 prompt（RFC-240 先例，`docs/dev-gotchas.md` 的 Codex 段已列为备选）；顺带把「忽略 rfc257/webhook 之类他人关键词」也写进 prompt，否则子代理也会去查别人的代码。
  **但先试最省事的一招：把 `--base` 钉到你这条提交的直接父提交**（`git rev-parse <yoursha>^`），区间里就只剩你一个提交，根本不需要子代理。2026-08-08 实测踩过一次反例：图省事拿「上一次审过的点」当 base，区间里混进并发 session 的两笔 RFC-271 提交（design.md 被整份重写），**报回来的 9 条 P1/P2 全部指向 `design/RFC-271-*/design.md`，与本轮改动零交集**——不是没找到问题，是把整轮算力花在别人的文件上，自己的改动一条没审。**识别信号**：findings 的 file 路径**集体**落在你没碰过的目录。所以启动 review 前先 `git diff --name-only <base> HEAD` 扫一眼，确认列出来的就是你自己的文件清单。
- **`afterEach` 报的错常常不是真因，先往上找 `hook timed out`**（RFC-287 T14 实测，差点去追一个不存在的类型 bug）。症状：`afterEach` 抛 `TypeError: path must be a string`（`rmSync(undefined)`）。真因是同一个 test 的 **`beforeEach` 超时**了——bun:test 会在失败行下方单独打一行 `a beforeEach/afterEach hook timed out for this test`，但主错误栈指向的是清理钩子。前置钩子超时 ⇒ 变量从未赋值 ⇒ 清理钩子拿到 undefined 才抛。**判据**：清理钩子里出现「值是 undefined」类错误时，别信那个栈；先搜 `hook timed out`。顺带一条写法建议：夹具清理里对路径变量判空（`if (x !== undefined) rmSync(x)`），这样前置失败时报的才是真因。
- **`gate:local` 全绿 ≠ CI 会绿：有一批测试被环境开关门控，本地门禁一个都不跑**（RFC-287 T14 二轮实测，被这条坑了一次 CI 往返）。`describe.skipIf(!RUN_GIT_NETWORK)` 目前挡着 4 个后端套件（`git-repo-cache-submodule` / `worktree-submodule-init` / 两个 `mcp-probe-*-integration`），CI 会设这个变量、本地不会。症状极具迷惑性：固定快照门禁 backend 10198 全绿，推上去 CI 的 ubuntu 与 macOS **同一分片双双红**（双 OS 同红本身就说明是确定性失败而非环境抖动）。**判据**：改动若触及 git 远端 / 子模块 / MCP 探针这些「需要真网络或真 git 协议」的面，推之前补跑一次 `RUN_GIT_NETWORK=1 bun test <那几个文件>`；用 `grep -rln "skipIf(!RUN_GIT_NETWORK" tests/` 把清单取全，别凭记忆。同理还有 `skipIf(process.platform …)` 的 17 处平台门控——那些只能靠 CI 的双 OS 矩阵兜。
- **多路评审要刻意错开「看什么」，而不是只切范围**（RFC-287 T14 两轮实证）。第一轮我按半场切了两路 Codex——范围不同，但**视角相同：都在看 diff**。结果两路**同时漏掉**一条 P0 安全问题：G7 把空 `worktreePath` 从罕见终态变成每个准备中任务的正常状态，`resolve('')` 返回进程 cwd 于是「任务还没有工作树」被当成「工作树 = daemon 的工作目录」——那段代码**一行没改**，不在 diff 里，看 diff 的评审天然看不见。第二轮我另起两路刻意错开的视角，产出立刻不同：**「不在 diff 里的连带面」**（先列出本轮放宽了取值范围的值，再反查所有消费方）挖出 2 条 P0；**「测试有效性」**（对每条新断言做变异，问「实现变得更正确时它会不会红」）挖出 5 条零预言力断言，其中一条是「重试 X = 重跑 X」把实现换成裸 `return` 仍全绿。**判据**：切多路时先问「这几路会不会因为同一个盲区一起漏」；至少留一路不看 diff、一路专审测试本身。
  - **为什么自查补不上这一课——自查用的还是当初得出结论的那套视角**（2026-08-15 两个并发 session 互相纠错四次后归纳）。四次里**被纠正的一方每次都处在「已经复查过、并且确信自己对」的状态**：一方判定 e2e 失败机制时套用了首次的形态去解释 retry1（两次机制其实不同），另一方写「文档格式没门禁保障」时假设「没被 prettier 覆盖」就是原因（实际覆盖了也没用，prettier 不管全半角）。**问题不在谁不够仔细，在于复查时复用的正是产生那个结论的视角——同一套视角查一百遍也翻不出来，换一双眼睛一眼就看见。** 所以「我再仔细看一遍」不是这类错误的解药，**换视角**才是；这也是上面那条要求刻意错开视角、而不是要求评审更认真的原因。人与人之间的交叉纠错和多路评审是同一个机制在不同尺度上生效。
- **后台跑 `codex exec` 必须 `< /dev/null`，否则永久卡在读 stdin**（2026-08-19 实撞，RFC-312 设计门第二轮白等 50 分钟）。`codex exec [PROMPT]` 除了位置参数还会读 stdin（有管道就把它当 `<stdin>` 块附加到提示词后面）；在「Bash `run_in_background:true` 里跑前台 `--wait`」这个本仓推荐姿势下，stdin 是一条**永不 EOF** 的管道，于是它一直等。**症状与已知的两种僵尸都不同**：进程活着、0% CPU、**日志只有一行 `Reading additional input from stdin...`**（banner / workdir / session id 一个都没打）、`~/.codex/sessions` 下**没有属于它的 rollout**——因为线程压根没起。判据：日志停在那一行且无 rollout ⇒ 是 stdin 卡死，不是模型慢，等再久也不会动。**定式**：后台起 review 一律写成 `codex exec … < /dev/null > out.log 2>&1`；起完立刻 `grep "session id" out.log` 确认 banner 出来了再去等。同一条命令加上 `< /dev/null` 后 secs 级就打出 banner。
- **多路 Codex 门必须串行启动，起完一路要核实 job 真的注册上了**（RFC-287 T14 第二轮实测）。同一 workspace 的 job 列表存在 `~/.claude/plugins/data/codex-openai-codex/state/<ws>/state.json` 的 `jobs` 数组里，是**读-改-写**。并行起两路 rescue agent 时后写的会把先写的那条覆盖掉，随后 jobs 目录被重建成空——两个 job **一个都没跑**。最坑的是它**不报错**：两路 agent 都正常返回「Codex Task started as task-xxx」，你以为在跑，实际等到超时才发现。定式：起一路 → `cat state.json` 确认 `jobs` 里有它 → 再起下一路；轮询脚本里加「job 文件消失」的分支，别只判 `status != running`（文件没了时那个判断恒真，会误报成"完成"）。
- **Codex 的 job registry 按 `workspaceRoot` 分目录——从分离 worktree 起的 job 不在主仓那个目录里**（RFC-287 三轮门实测，差点误判成「重启没注册上」）。路径是 `~/.claude/plugins/data/codex-openai-codex/state/<workspace-slug>/jobs/`，而 slug 由 workspaceRoot 派生：主仓是 `agent-workflow-<hash>`，pin 到 `scratchpad/gate-r3d` 的 worktree 就变成 `gate-r3d-<hash>`。而本仓的强制定式恰恰是**从分离 worktree 跑 review**，所以这是常态不是例外。症状：agent 报「started as task-xxx」，你去主仓那个 jobs 目录一看文件不存在，正要判它是上文那条「并发覆盖导致 job 丢失」。**判据**：先 `find ~/.claude/plugins/data/codex-openai-codex -name "*<jobid>*"` 全局找一遍，确认真不存在再下结论；轮询脚本里的 `$D` 也要按你实际的 workspaceRoot 取，别写死主仓那个。

- **Codex job 的 `status` 会谎报 `running`——进程早就没了**（RFC-287 三轮门实测，白等 92 分钟）。已知的僵尸形态是「进程还在、0% CPU、rollout 冻结」；这次是**进程直接消失**，而 `jobs/<id>.json` 里仍写着 `status: "running"`，轮询脚本按状态判就会一直等下去。**判据（两条同时看）**：①`ps -p <json 里的 pid>` 有没有这个进程；②`ls -l <id>.log` 的 mtime 距今多久。进程没了 + 日志冻结十几分钟以上 = 死了。日志里能看到它死前读到哪一步——本次是死在读代码阶段，**零 findings**，没有可抢救的产出。**处置**：把 job 文件的 status 改成 `failed` 免得后续轮询继续被骗，重启**一次**；再死就如实报「Codex 不可用」并改用自己的独立子代理顶上，别三连重试（本段上文已有此定式）。

- **对抗式评审的 prompt 要求「给出能复现的具体输入」**，否则拿回来的是一堆看着有理、核实起来全是空的猜测。加一句「构造不出具体失败输入的就丢掉」，findings 的信噪比会完全不同——本轮两路 25 条里绝大多数自带变异验证，逐条核实后全部属实。

- **多轮门之后必须专切一路查「用户拍板漂移」，而且要对着当前文档/代码查、不能对 diff**（RFC-304 三轮设计门实测，第三轮专开这一路查出 **7 条**）。现象：一份 RFC 连过三轮门、改掉约 60 条 findings 之后，正文里有若干行为**已经不是用户当初拍板的那个形状**了——例如用户拍板「重复检视先 resolve 掉上轮未解决的线程」，为修一个反馈丢失的 bug 被改成「持续存在的保持未解决」；用户拍板「bot 提的 MR 默认同样受监管」，为压噪音被改成「机器 push 默认不触发」。**为什么前几轮都没查出来**：①**每一笔单看都是正确的技术修复**，diff 上呈现为「修了个 bug」，没有任何一行写着「我改了你的决定」；②改判往往**分散在好几笔里**，看单次 diff 永远看不出累积效果；③**动机是对的**，所以没有任何内部信号提示你越界了——你不是在偷懒或走捷径，是在认真解决问题时顺手把地基挪了一格，靠自律发现不了。**判据**：把「用户已拍板清单」（本仓的形态是 RFC proposal 里的拍板记录表）逐条拿出来，对**当前正文**核对"这条现在还成立吗"，而不是回看任何一次 diff。**处置**：查出来的一律**原样登记待用户重新拍板**（RFC-304 的做法是新开一节 `§6bis-B`，逐条写明"你原来拍板的 / 现在设计成了什么 / 为什么会漂 / 我的建议"），**一条都不自己拿主意**——修复动机再正当也不构成改判授权。**与「CI 判定饿死」的区别值得记**：那类是资源竞争，代价是时间且**一定会暴露**（被顶的人查一次就看见 cancelled）；这类是权限僭越，代价是用户对系统的判断被悄悄换掉，而且**天然不暴露**，等暴露时连追溯哪一条是何时被改的都很难。**共同的根**是同一个假边界：「我只动了自己那部分」——真实边界不是「谁写的」，是**「谁的判断在依赖它」**。
  - **筛子是「用户能感知的行为变了吗」，不是「我加了新机制吗」**（RFC-304 同轮实测：13 个新机制里按此筛只有 7 个构成漂移，Codex 替作者剔掉了 6 个）。`closing` 态、发布临界区、`noop` 这类**只是维护既有可感知语义**的实现细节不算漂移——把它们报上去会让清单失去信号，用户逐条重新拍板的成本白付。报之前先问：**用户点开界面能看出区别吗**——「实现复杂度上去了、用户看到的东西一模一样」的一律不报。**剔假阳性与找真阳性是同一件事的两半，只写一半这条规则就不成立**：没有筛子，执行方式必然退化成「把新机制全列给用户重新拍板」，让用户白付几次成本之后这一路就会被当成形式主义废掉。**一条只报真阳性的规则才活得下来。**
  - **哪类 RFC 更容易中招，决定了这一路该切多重**：**重构型**（如 RFC-287）验收标准本身就是「契约逐字保持」，拍板项多是**做不做**的开关，开关状态一眼可验;**产品行为型**（如 RFC-304）拍板项是**怎么判**的语义，而语义恰恰是修 bug 时最容易顺手调整的东西。RFC-304 那 7 条**全部**落在「怎么判」上（先 resolve 还是保持未解决、默认监管还是默认跳过），一条都不在「做不做」上——不是巧合。产品行为型 RFC 请把这一路当**必切**。
  - **查完是干净的也值得查——「干净」不是默认状态，是查过才知道的结论**。RFC-287 五轮门 90 个修复、9 条用户拍板，照此法逐条对当前代码，9/9 在位（连「未被选中的候选方案」都记在代码注释里）。作者全程自认为每个歧义都问过用户，但那是**信念**不是**证据**,逐条对完才变成证据。不写这一条，规则会退化成「出过事的人才查」，而它真正的价值是把「要不要查」从判断力问题变成流程问题——谁都能照着做。

## impl-gate（实现门）经验规律

历次 impl-gate 沉淀出的「finding 类型 → 风险」规律，接手评审/修复时按此预期：

- **「这条 AC 一条测试都没有」本身就是最高价值的线索——补上第一条用例，它经常当场就红**（RFC-287 三轮门实测两次）。按 AC 逐条对账时，比「测试写得好不好」更该先问的是「**这条 AC 有没有被测过**」。本轮 AC-14（取消/停机/删除在准备窗口内生效）零覆盖，写第一条用例立刻红：git 子进程确实被打断了，但准备段把中止当成普通 git 失败、抢先把任务 CAS 成 `failed`，用户点了取消却得到「失败」。AC-15 只有一处顺带断言，补锁时发现真正危险的那个写点（`lifecycle.ts` 的惰性补墓碑）纯靠一个**巧合级前置条件**避开。**定式**：实现门里单开一路做「AC × 测试」的矩阵对账，格子空着的优先补——补出来的红比在已覆盖面上加断言值钱一个量级。

- **生产逻辑 / 平台 / 基础设施类 finding 几乎都是子系统级**，且**易引入比原 bug 更严重的 regression、常需 revert + defer 到专门 RFC**。典型：
  - **固定字节阈值几乎总错**——page size、平台 ARG_MAX（macOS ~1MiB 非 256KiB、Linux `MAX_ARG_STRLEN=32×页大小`）都是**运行时量**（E2BIG spawn guard 四轮后 revert，defer 到平台感知 RFC）。
  - **任何 spawn 前新增的同步/阻塞探测都可能升级成 daemon 级死锁**（node_run 已占 semaphore、abort 要 spawn 后才注册、并发首 spawn 缺 single-flight）→ 必须 **bounded + cancelable + single-flight**（opencode 版本探测 revert 事故）。
- **测试 / 回归防线 / 重构类 finding 多能一~多轮干净闭环**（RFC-210 G7、e2e 桩契约、单源 dedup）。
- **守卫强化类介于两者**：**实质加固能落地**，但「完整正确」常是子系统——**源码文本守卫的防漂移正则 ratchet 是无底洞**（receiver 语法/空白/注释变体穷不尽），完整闭合 defer 到「守卫 AST 化」RFC，但精确 occurrence 锁 + 表驱动变体锁的实质加固可保留。
- **「测试加固」类 finding 可能实为生产竞态子系统**：给 fire-and-forget 链加 settle seam 时，Codex 常揭示这不是补测试、而是暴露原设计的 [high] 并发 bug（RFC-212 WS 授权握手期不重跑 gate + 无 pass generation → 被移除成员仍收 stdout）；「不能仅延期测试」。

- **进程级注册表 + 测试夹具 = 只在共享进程下才炸的碰撞**：`bun test` 的项目脚本带 `--isolate`，每个文件独立进程；**手敲 `bun test`（不带 flag）则全部文件共享一个进程**。RFC-247 的路由元数据注册表是模块级单例（它描述「本仓有哪些路由」这一静态事实），于是一个测试夹具若拿**生产路径**当例子（当时用了 `/api/whoami`），共享进程下就会和真实声明撞成「同路径不同契约」并抛错——而带 `--isolate` 跑永远绿。**夹具一律用合成路径**（`/api/__x_fixture__`），别借生产路径当例子；另外**本地复现 CI 请用 `bun run test` 而不是 `bun test`**，两者的进程模型不同。
- **但 `bun run test` 是 `backend && shared && frontend` 的 `&&` 串联——前一个包一红，后面的包一次都不跑**，而 CI 的 job 是并行的、会把三个包的红全报出来。于是本地「只有 1 条红」很可能是假象：修完那条再推，CI 照样红在你从没跑到的包上（RFC-266 实测：shared 的 fixture 红短路掉了 frontend，前端那条 i18n 守卫红只能等 CI 才暴露，多推了一次红）。**判据：本地出现任何红并修复后，别只重跑失败的那个文件——至少把被短路掉的下游包各自单跑一遍**（`bun run test:shared` / `bun run test:frontend`），或者拿 `;` 而不是 `&&` 串一遍。
- **i18n 文案里不许出现字面 `**`**（`onboarding-guide.test.tsx` 的 RFC-211 守卫全量遍历 zh/en 两棵树）：这些字符串大多进的是纯文本组件，`**强调**`会原样显示成星号。写 hint / 说明文案时用「」或直接不强调；只有`apiDocs.\*`（`api-docs-markdown.ts`拼成 markdown 过`Prose`）是白名单，且 `title`/`subtitle` 仍被排除在外。

- **改「不变量」时，真正危险的代码往往不在 diff 里**（RFC-287 G7 实测，双路实现门都没抓到）。G7 把「有任务行就有工作树」改成「准备完成后才有」，于是空 `worktreePath` 从罕见终态变成了**每个**准备中任务的正常状态。`util/safePath.checkLexicalThenRealpath` 一行没改，但它的输入分布彻底变了——而 `resolve('')` 返回的是**当前进程的 cwd**，实测 `existsInsideRoot('', 'package.json')` 返回 true、`readInsideRoot` 真能读出来，等于「任务还没有工作树」被当成了「工作树 = daemon 的工作目录」。两路实现门都在看 diff，所以都漏了。**判据**：凡是改动**放宽了某个值的取值范围**（新增空值/新增中间态/延长某状态的存活窗口），就必须去查**所有消费该值的既有代码**，而不是只审自己改的行；这类复核的产出常常不在 diff 里。空值守卫要放在**共用底座**上（`checkLexicalThenRealpath` 同时喂 exists 与 read 两个消费方，只堵一个必漏另一个）。
- **新增路由文件时，`gate:local` 看不见它的错误码——必须先 `git add` 再跑门禁**（2026-08-16
  实撞，CI 红在已推的 commit 上）：`route-error-code-coverage` 的**两侧**（被扫的
  `routes/*.ts` 与命名错误码的测试语料）都只取 **git-tracked** 文件。这是刻意的（见该文件
  头注：本仓工作树常带着别人未提的路由文件，基线随人而变的守卫比没有守卫更糟），代价是
  **全新的路由 + 全新的测试在 `git add` 之前对门禁双双隐形**：本地全绿，一提交 CI 立刻红。
  判据：CI 报 `no NEW error code ships without a test that names it` 而本地同一测试是绿的。
  **定式：新建 `routes/*.ts` 或其测试后，先 `git add`，再跑 `gate:local`。**
  顺带一条：错误码别写成 `` `code-${x}` `` 模板串——扫描器只认字面量，会**默认漏测**；
  而且事后没人 grep 得到 `code-unknown-binding` 是从哪儿抛的。
- **点开抽屉/弹层之后，点它里面的东西之前，必须有同步点**（2026-08-16 CI 实测）：
  `rfc253-script-node` 里「点画布节点 → 点抽屉里的 Events 页签」中间没有任何等待，CI
  shard 满载时抽屉尚未挂载，Playwright 对着**还不存在**的页签重试满 15s。报头是
  `locator.click: Timeout 15000ms exceeded`，读起来像「页签点不动」，实际是「它还没出生」
  ——两者的修法完全不同，前者会让人去查 CSS/pointer-events，白花时间。判据：click 超时
  且紧跟着一条对该容器内元素的 `element(s) not found`。修法是加**真同步点**
  （`await expect(page.locator('.inspector')).toBeVisible()`），不是加 timeout。
  注意 `gate:local` 不跑 e2e，这类只在 CI 现形。
- **CI-only 的 e2e 竞态多半是「重渲染把元素从 DOM 摘下来」**，修法是加真同步点而不是 sleep 或加 timeout（RFC-287 T14 顺手修的 intent-builder；同文件此前已有两次同类修复 `e82d04e3` / `c3146c36`）。症状是 Playwright 的 `element is not stable` → `element was detached from the DOM, retrying` 后超时，且**本地永远复现不了**——本地机器快，重渲染在点击之前就结束了。**判据**：先看那次点击前面有没有「会触发列表/面板重渲染」的动作（关闭下拉、提交表单、切 tab），有就 `await expect(<重渲染后才会出现的东西>).toBeVisible()` 作为同步点。加 `timeout` 只是把偶发变稀，不解决问题。
- **本地跑 e2e 前必须重建二进制，否则你测的是旧代码**（RFC-287 T14 实测，真被误导了一轮）。`e2e/harness.ts` 起的是 `dist/agent-workflow-e2e-<plat>-<arch>`——**构建产物**，不是当前源码。改完生产代码直接 `bunx playwright test` 会拿旧二进制跑，症状极具迷惑性：我据此得到一条「`repo-groups-new` 匹配到 2 个元素」的红，源码里那个 testid 明明只有一处，差点去追一个不存在的 UI 重复；重建后同一批 5/5 全绿。**判据**：跑 e2e 前先 `bun run build && bun run build:binary:e2e`；看到「源码与现象对不上」的 e2e 红，第一件事是查 `ls -la dist/` 的时间戳与你上次改动的先后。
- **测试可能把缺陷「锁成契约」——改行为前先问这条断言锁的是意图还是现状**（RFC-287 T14 实测）。G7 的目标之一是「启动接口不再同步阻塞到工作树就绪」，而当时那条用例测的正是 `await startTask(...)` 的**阻塞时长**；只要它在，任何人把启动改成异步都会看到红，然后很自然地以为是自己写错了。同一批还有一条自相矛盾的锁：断言锁住本地 `.catch(() => {})`，注释却写着「外层再由骨架统一记 warn」——两者不可能同时成立（本地先吞掉，外层的 warn 永不可达），说明写注释时的**意图**没有落进断言。**判据**：一条断言若在「实现变得更正确」时会红，它锁的就是现状而非意图，必须改测法；注释与断言互相矛盾时，必有一方是错的，别默认断言对。
- **「按 RFC 编号选测试」会漏掉不含该编号的锁**（RFC-287 T14 再次实测；与本节前面那条「用 `grep -rl` 按被改文件选」是同一件事的两面）。本轮针对性跑了 20 个「含 startTask/deferRepoPreparation」的文件全绿，完整门禁却抓出 2 条——`tasks.test.ts`（HTTP 路由面）与 `rfc103-launch-config-passthrough.test.ts`（kick 计数锁）都不含 `rfc287` 字样，也不含我选的关键词。**判据**：改动落在热路径（`startTask` / `runTask` / 路由）时，针对性跑连带面只能当**快速反馈**，不能替代完整门禁；`gate:local` 的红才是判据。
- **按计数断言的锁是「强制登记」机制，它红了通常说明你该登记而不是该改锁**（RFC-287 T14）。`rfc103-launch-config-passthrough` 断言 `...runtimeConfigOpts(` 恰好出现 N 次；新增一处调度器点火站点就会把它打红。这不是脆弱——RFC-108 / RFC-103 / RFC-266 三次「管理员配置对某条路径不生效」的静默断线，正是因为新增 kick 时没人想起要透传配置。**判据**：计数锁红了先确认新增站点是否**应该**纳入该不变量，是则连同理由一起把计数加一，别改成正则模糊匹配把强制力弄没。

## 新增 NodeKind（RFC-253 实测）

- **「加一个 NodeKind 要改几处」不要靠人肉清点——让编译器数**。仓内目前有 **8 处**穷尽点，`satisfies Record<NodeKind,…>` / `never` 守卫会逐个把你逼红：`shared/node-kind-behavior.ts`、`shared/nodePorts.ts`、`shared/workflow-node-references.ts`、`backend/services/runLiveness.ts`（`livenessSourceOfKind` 的 `never` 分支）、`frontend/canvas/WorkflowCanvas.tsx`、`NodeInspector.tsx`、`nodePalette.ts`、`shared/workflowNodeGeometry.ts`（`DEFAULT_NODE_SIZE_BY_KIND` 的 `Record<NodeKind,…>`）。RFC-253 的设计门（外部评审）只列出前 7 处，第 8 处是 typecheck 报出来的——**清单会过期，编译器不会**。
  - **这份清单自己就过期过一次，正好证明上一句**（RFC-317 T66）：第 8 处原本写的是 `canvas/wrapperFit.ts`，而 RFC-302 把 wrapper 几何收进 shared 之后，那个文件变成 107 行的 re-export 垫片，`grep -n "NodeKind\|satisfies\|never"` 一条都命不中——穷尽点搬到了 `shared/workflowNodeGeometry.ts:50`。**清单指着一个空文件时，读者不会怀疑清单，只会以为那处不需要改**；这比少列一处更坏。写这类清单时把「怎么自己数一遍」也写上（本条就是 `grep -rn "satisfies Record<NodeKind" packages/`），让读者有办法当场证伪。
- **但仍有不受类型约束的手写表**：`WorkflowNodePicker.tsx` 的 `categoryTabs` 是手写数组（`categoryLabels` / `categoryCounts` 是 `Record<…>` 会红，tabs 数组不会）⇒ 新分区能通过 typecheck 却在 UI 里**没有页签**。只有组件测试抓得到。新增 palette 分区时记得一并加。
- **新增 palette 分区 / 失败码 / 校验码会触发一批"覆盖棘轮"测试**，它们是设计如此、必须显式更新：`palette.test.ts`（分区 key 与 label 列表）、`palette-icon-coverage.test.ts`（glyph 白名单）、`i18n-phase-b.test.ts`、`workflow-node-picker*.test.ts`（分类计数与 `all` 总数）、`permission.test.ts`（`PERMISSIONS.length` 与 manager/admin 快照）、`rfc203-task-failure.test.ts`（每个 `FAILURE_CODE` 必须有本地化文案，否则降级成 `generic`）、`rfc203-validation-copy.test.ts`（每个 validator code 必须有精确词条）、`rfc224-execution-identity-failure-taxonomy.test.ts`（`FAILURE_CODES` 的组合顺序）。
- **`unmanagedReferenceWarnings` 的引用识别是按键名启发式（`/nodeId$/i` 等）**，对**用户可控键名**的字段会误报：一个叫 `FOO_NODEID` 的普通环境变量就会触发 `action:'abort'` 并卡住复制粘贴。正解是给描述符加 `opaqueFields` 显式声明「此子树是用户数据、按构造不含引用」，而不是让启发式去猜用户起的名字。
- **i18n 的 `zh-CN.ts` 里 `interface Resources` 与 `const zhCN` 是两段**，同一个键名在文件里出现两次。用脚本插入键时 `re.search` 会命中**接口**那一份（在前面），结果是把字符串字面量写进了类型声明。改 i18n 一律分别定位两段，改完 `bun run typecheck` 立刻能看出来。

- **第 9 处穷尽点——`services/intent/intentDoc.ts` 的 "Supported node forms"——自 RFC-348 起受编译器保护**（2026-08-30；此前 2026-08-08 实测它不在代码里、只有 `rfc234-intent-doc.test.ts` 的 NODE_KIND 枚举守卫兜底）。INTENT.md 不再手写任何 kind / 资源类型 / 字段字面量，而是由 `modules/intent/domain/teaching/` 的三张注册表渲染：`nodeKinds.ts` 的 `INTENT_NODE_TEACHING satisfies { [K in NodeKind]: NodeTeachingOf<K> }`（新 kind 编译红；8 种 strict kind 的字段表按 zod schema 键控，新增顶层 / 嵌套 / 变体字段也红；5 种 passthrough kind 的字段以 `types.ts` 的字面量 union 键控并带 `fieldSources` 读点，由 `tests/intent-teaching-registry.test.ts` 用 TypeScript AST 正反向核对），`resourceTypes.ts` 的 `INTENT_RESOURCE_TEACHING satisfies { [K in IntentResourceType]: … }`（intent payload schema 新增字段即红；平台侧 create schema 新增字段由 `reconciliation.ts` 的逐层键比较 + 对象覆盖棘轮在 `tests/intent-teaching-reconciliation.test.ts` 报红），`platformMap.ts` 的 `INTENT_PLATFORM_RESOURCE_MAP satisfies Record<AclResourceType, …>`（新 ACL 类型必须表态 intent-creatable / platform-only）。**所以新增 NodeKind 的第 9 处现在是「给 `INTENT_NODE_TEACHING` 加一条条目」**：`availability`（public / privileged{permission, redactedFields…} / synthesized-only）+ `fields`（每个非基础键一条 `{form, required, note?, mistake?, nested?}` 或 `{omit, why}`）+ `notes` / `mistakes`；passthrough kind 另填 `fieldSources`。红屏证据见 `design/RFC-348-…/verification-report.md`。八个常驻 `// @ts-expect-error` 夹具在 `tests/intent-teaching-exhaustive.test.ts`：想验证机制是否还活着，删掉一条指令跑 `tsc`，应看到 TS1360/TS2741，而不是 TS2578。另一条经验：**validator 读 passthrough 字段一律走 `readString / readNumber / readStringArray / readBindings` helper**，裸 `(node as Record<string, unknown>).x` 不在 AST 反向扫描的语法内，会让一个新读点悄悄逃过登记。

- **第 10–12 处穷尽点，同样不受编译器保护**（RFC-304 加 `code-round` 时实测，2026-08-15）：①`docs/workflow-yaml.md`——每个 kind 一个 `### \`x\`` 小节，**且标题里的英文数字计数**（"the thirteen kinds"）也被断言；②`tests/rfc199-workflow-validation-targets.test.ts`的 emission **计数** ratchet——新增一条`issues.push` 就涨 1；③`tests/fixtures/execution-capability-coverage.ts`——每个 kind 要有**指向真实文件 + 真实锚点文本**的证据条目（锚点文本不存在即红）。三处都只有跑 `gate:local` 才现形，typecheck 与 lint 全绿。
- **更一般的规律：本仓有一层「登记面」，是设计如此的护栏，但只有门禁能发现**。除上面三处外，同一轮还撞到：migration journal 计数（`upgrade-rolling.test.ts`）、`rfc199-workflow-writer-inventory` 的 workflow 写入方 allowlist（新增一处 `db.insert(workflows)` 就要登记）、`rfc301-task-launch-origin-architecture` 的 `startTask` 调用方 allowlist、`docs/env-flags.md`（RFC-284 T26：src 里每个 `AGENT_WORKFLOW_*` / `AW_*` token 都要有记载）。**省时做法**：新增「一个 kind / 一张表 / 一个 env 变量 / 一个 `startTask` 调用方 / 一处 `db.insert(workflows)`」之前，先 `grep -rn "<同类的既有值>" packages/backend/tests docs` 看它在哪些清单里出现过，一次补齐；否则就是「改代码 5 分钟、跑 7 分钟门禁发现漏一处」重复 N 轮。**正面样板**：`RunTaskOptions` 的 `satisfies Record<keyof RunTaskOptions, Disposition>`（RFC-284 T20）是同类护栏里做得最好的——**编译期就红**，不必等门禁。新增此类「每项都要表态」的清单时优先照它做。
- **给「永远绿」的负扫描配反向自检**（RFC-304 T11 实测）：负扫描的特征失败是**扫了个寂寞**——正则写错、目录改名、规则匹配零文件，它会永远绿并被当成证据。故每条负扫描都成对：正向扫真实源码、反向喂一段**故意违规的样本**给**同一个扫描器**且必须报。另配三条：目录存在性断言（改名会让扫描空过）、动态 `await import()` 变体（只查静态 import 会漏掉这个绕过形状）、「注释里提到禁用符号不算违规」（否则规则没法在它适用的地方被解释）。同轮还实证一条：**plan / design 里写的扫描目标可能已经不存在**——RFC-304 plan 要求扫 `SAFE_FORWARD_ENV`，而该符号已随 RFC-276 退役、当前代码零命中。**动手前先 grep 确认扫描目标真的存在**，否则写出来的就是一条永远绿的假护栏。

- **另一类只有门禁看得见的东西是「唯一性锁」，而它的正解通常不是把自己加进白名单**：仓内有一批「某个 idiom 在 `src` 下只准出现在这几个文件」的文本锁（`rfc284-microhelpers.test.ts` T7：`createHash('sha1')` 只准在 `util/hash.ts`，`createHash('sha256')` 只准在多步 builder 族 / raw-digest / 镜像桥那几处；`Math.max(Date.now()` 只准在 `util/time.ts`；`Promise.race([p, new Promise` 只准在 `util/process.ts`）。它报红时看着像「白名单漏登记了我」，**多数情况下它其实在说「你手写了一份已有 helper 的第二种拼法」**——单步 hex 摘要就该走 `sha256Hex`。2026-08-15 RFC-304 实测：我在 domain 里直写 `createHash('sha256')` 被 T7 拦下，正解是改调 `sha256Hex`，而不是往合法集合里加一行。**判据**：先问「这条 idiom 有没有现成 helper」，只有当自己确实属于被豁免的形态（多步 update / 非 hex 输出 / shared 侧无 node:crypto 的镜像桥）才登记，并把属于哪一类写进注释。

## 端口读点的「结算口径」（RFC-306 实测，2026-08-16）

- **凡是「读上游端口当前答案」的地方，行过滤必须是 done ∪ skipped，不能只认 done**。
  RFC-306 起 `node_runs.status='skipped'` 有了真实产生者（分支被关闭的节点）。
  `pickUpstreamSourceRun` / `buildFreshestSettledPerNode`（`services/freshness.ts`）如果继续 done-only，
  picker 会**跳过**那条 skipped 行、往前捞到更早的 done 行，于是下游拿到的是「已被后来的分支决策
  推翻的那一代产物」——症状不是报错，是拿着陈旧内容正常跑完。
  同一口径还决定 freshness：skipped 行若不进 freshest map，消费了它的下游永远判 stale ⇒ 每 tick 重派发（活锁）。
  **判据**：新增任何 `status === 'done'` 的行过滤前，先问「skipped 行落在这个语义里算什么」。

- **端口「没输出」与「输出了空」必须在库里可分**。二者在 RFC-306 之前同形（都是一行 content=''），
  于是任何「按端口决定要不要走下去」的设计都没有可判定的信号。RFC-306 用
  `node_run_outputs.active` 分开，且**默认 1**——默认值选错（默认 0 / 用 NULL 表示未知）会让存量行
  全部变成「未激活」，一次迁移就能让所有历史任务的下游读法改变。

- **给容器边界加字段时，「三层都要」**：子任务产物穿过 `call` 节点要经过
  DB select → `ExecutionOutcome` 值对象 → 父行插入三层，漏任何一层，语义都会在边界处**静默复位**
  （RFC-306 设计门 P1#6 实测：只在最终投影处写了继承，前两层没带，跨任务的分支决策全部复活）。

## iso / merge_state 生命周期（RFC-276 回归实测，2026-08-11）

- **凡是新开 iso 隔离（`persistIsoBase` 盖 `'isolating'`）的执行路径，成功收口时必须把
  `merge_state` 推进到 settled（`{NULL, merged}`），否则整个 scope 永久卡死**。
  `deriveFrontier` 的 D15 门规定：done 行只有 `merge_state ∈ {NULL, merged}` 才算完成——
  一条 done+`isolating` 行既不算完成也不可再派发，任务最终以
  「`scheduler stalled — blocked nodes: X(done: stale-done-in-invocation-dedup)` /
  `no ready nodes in scope`」收场。RFC-276（`70deb522`）把 readonly script 从「原地跑、
  merge_state 恒 NULL」改成「一律建 iso、成功后丢弃不合回」，丢弃路径漏掉 settle，
  用户在 webhook→script 现场撞上（webhook 只是入口；任何真 git 工作区 + readonly script
  都中，非 git 工作区因 passthrough 而幸免——这也是 rfc266 池测试没抓到的原因）。
  修复：`discard-readonly` 事件（isolating → merged，不经 pending-merge——经过它会打开
  「entry replay 把只读写入合回 canonical」的崩溃窗口），在 done 落库**之前**触发，
  保证不存在可观测的 done+未 settle 状态。回归锁：
  `rfc276-readonly-script-stall-regression.test.ts` + `rfc144-merge-state-transition-table.test.ts`。
- 排障捷径：任务报「调度停滞 / no ready nodes in scope」时，先看 `error_summary` 里
  blocked 节点的 `status: reason` 对，再查该 node_run 的 `merge_state` 列——
  `stale-done-in-invocation-dedup` + done 行十有八九是 merge_state 未 settle，
  而不是真正的新鲜度问题。

## 复用既有引擎 / 内核（RFC-271 三轮设计门实测）

RFC-271（多资源批量落地）三轮外部设计门共 39 条 findings，**至少五条同一根因**：自造了仓里
已有且已调试过的机制，而每次自造都恰好踩中那个机制当初为之而生的坑。这不是个人失误，是一类
系统性错误——下面四条是它的可操作形态。

- **多资源批量落地之前，先在仓里找有没有既成的 bundle / pre-stage / commit 内核**。
  RFC-271 初稿自造了「FS 暂存 → DB 事务 → FS 原子入位」，**方向与既有内核相反**，凭空造出
  「DB 已提交、FS 未发布」的不可收敛窗口。既有内核（RFC-234 建的）是
  **FS 先落位但 DB 行不可见 → 一个事务里翻可见**：`stageManagedSkill`（`skill.ts:313`）的
  契约白纸黑字写着「reserve（不可见行 + op 锁）→ 产文件 → 归档 v1，技能在
  `commitSkillReadyInTx` 之前一直 INVISIBLE，抛错即已补偿」，而 `commitSkillReadyInTx`
  （`skill.ts:304`）的存在理由就是「让 apply 事务把**许多** pre-staged 技能与 bundle 其余
  部分**原子地**翻可见」，还支持**预铸 bundle id**（`meta.id`）让同 bundle 引用在 insert 前
  就能解析。自造那条路的代价 `skill-zip.ts:415` 的注释早写清楚了：留下
  `versionState='legacy-unbackfilled'`、无快照，**单测能过但活 daemon 上每次 create 都挂**
  （单测环境里 RFC-170 的可用性门是关的）。

- **泛化一个既有引擎前，先把它的承重不变量列成清单——逐行读实现，不要读注释**。
  `applyChangeset.ts` 实际有 **12 条**承重不变量，而凭注释和函数签名能看见的只有六七条。
  漏掉的那几条恰恰最要命：replay 是 **committed / failed / unsettled 三态**（不是「总是返回
  receipt」）；claim 事务里 **duplicate 查询必须排在业务状态校验之前**（否则已 committed 的
  重放会因为 scope 此后关闭而报错）；journal CAS `prepared→applying` **之后**必须再校验一次
  身份（pre-stage 窗口里外部状态会变）；**DB 提交后任何 tail 异常都不得补偿、不得把 journal
  改 failed**（`committedReceipt !== null` 是错误处理的分水岭，而写 catch 块时把补偿逻辑放
  进去太自然了）。RFC-271 把这份核实过的清单落在
  `design/RFC-271-resource-config-package/invariants.md`，含锚点与原文引用，可作模板。

- **给模型看的 dump 投影 ≠ 可导入投影，别拿来复用**。
  `intentSecretSlots.ts` 的 `projectMcpForDump` 输出 `oauth: '‹redacted›'` 是**字符串**，而
  `McpRemoteConfigSchema` 要求对象或 `false`；它还把 argv 改成 `‹redacted›-arg-N`、删掉整个
  URL query 并追加说明文字。那是**展示**投影（给模型看形状、绝不给值），复用到「要能被导入
  回去」的产物上会同时造成密钥面错配、合法配置丢失、schema 解析失败三种后果。正解是复用它的
  **载体知识**（`SECRET_KEY_RE` / `looksHighEntropy` / URL userinfo 判定）另写一个
  schema-valid 的投影，并**逐 carrier 测试 + 断言脱敏后仍过各自严格 schema**——只断言「与某个
  既有脱敏函数一致」是没用的，那只会把同一份不完整集合锁死。

- **写路径的权限门可能只在路由层，新写路径不会继承它**。`commitMcpUpdateInTx`
  （`mcp.ts:180`）只校验 `expectedConfigHash` **不校验 owner**——owner 门在
  `routes/mcps.ts:375` 的 `requireResourceOwner`。任何绕过该路由的新写路径（批量导入、
  CLI、后台任务）都必须自己补一遍，且要放在**真正写入的那个事务里**（检查与写入之间权属可能
  转移）。判别定式：给内核加写路径前，先 grep 该资源现有路由里 `requireResourceOwner` /
  `assertPrincipalCanWrite` 之类的调用，逐个确认新路径是否覆盖到。

## 权限判据不止一套：审计前先把判据面取全（2026-08-09 实测）

问「有没有绕过权限直接读资源的地方」时，**按单一 ACL 去 grep 会得出大量假阳性**。
本仓的判据是**三套并存、各管一层**：

| 判据                                      | 管什么                                                                                               | 典型入口                                                                          |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **资源 ACL**（`services/resourceAcl.ts`） | 六类资源的**行级** owner / visibility / grant                                                        | `isVisibleRow` / `filterVisibleRows` / `canViewResource` / `requireResourceOwner` |
| **任务成员制**                            | 任务及其派生（评审 / 反问 / 澄清）——RFC-099 明确任务走**独立的成员制私有模型**，没有 visibility 开关 | `requireTaskMember`                                                               |
| **类型级权限点**                          | **全局配置**类（运行时注册表 / 设置），它们不是六类 ACL 资源、没有行级 owner                         | 路由声明 `permissions: ['runtime:read']` / `['settings:write']`                   |

实测数据（RFC-271 收尾审计）：六类资源表共 **106** 个直接 `.from()` 读取点，**全部
在 `services/` 下**（`routes/` 与 scheduler 不直接碰表）；ACL 判据函数 115 个调用点
分布 32 个文件；**没有 SQL 层可见性过滤**，判定全在内存。

「读表却不调 ACL 判据」的 15 个文件逐个归类后**无一是绕过**：

- **委托**给另一个统一判据（3 个）。范例：`webhook/triggerValidation.ts` 自己读
  `workflows.definition` 只为做输入映射的 kind-aware 校验，ACL 由它调的
  `assertScheduledTargetUsable` 全权负责——文件头注释写明「ACL/builtin/upload/
  launch-shape 全复用」。
- **不被 `routes/` import**（7 个：scheduler、五个 `skill*` 运维路径、workgroup 引擎）
  ——执行期与内部运维。符合 RFC-099「启动任务只校验工作流本身可用，**引用闭包隐式
  授权**」：闭包成员在启动那一刻已经授权过，执行中再逐个判反而与冻结语义冲突。
- **用户可达但用另一套判据**（reviews / taskQuestions / clarify 走 `requireTaskMember`；
  runtime / settings 走类型级权限点）。

**审计定式**：先列全判据面再做差集，否则「92 个读取点没有权限校验」这种结论会把
正确的分层误报成漏洞。反过来，真要找绕过，看的是**差集里既不委托、又被 `routes/`
import、又没有第二套判据**的那些。

## 序列化 / 往返（RFC-271 实现门实测，2026-08-08）

实现门在 RFC-271 上抓出 6 条 P1，其中**两条同一根因**：序列化器是对着「我以为的
schema」写的，而喂给它的单测 fixture 是**同一个人手写的 fake row**——形状正好也是那个
错的形状。实现与测试共享同一个错误假设，于是互相印证、全绿通过，而真实导出产出的是空壳。

- **凡「读行 → 产出可移植结构」的代码，fixture 必须来自真实建资源路径，且必须有一条跨实例
  往返**。RFC-271 里 `skills` 表根本没有 `bodyMd` / `frontmatterExtra` 列（内容在
  `managedPath` 的文件系统里），`workgroups` 也没有 `switchesJson` / `membersJson`（开关是
  各自独立的 boolean 列、成员在 `workgroup_members` 表）。两处导出恒为空，**零报错**。
  判别定式：给一个资源写序列化/快照前，先在该模块的 `packages/backend/src/modules/<context>/infrastructure/persistence/` 里找到这张表的声明，把真实列读一遍，别信自己对形状的记忆；然后写一条
  `建资源 → 导出 → 导入到另一个 DB+appHome → 断言真实行与文件` 的往返（模板见
  `packages/backend/tests/rfc271-roundtrip.test.ts`）。喂 fake row 的单测**不能**替代它。
- **fixture 断言里出现「非默认值」才有意义**。工作组那条用默认开关会让「根本没导出」与
  「导出了恰好等于默认」无法区分——往返 fixture 一律挑非默认值（`maxRounds: 7`、
  `shareOutputs: false`…）。
- **helper 写好了不等于接上了**。同一轮里 `redactArgv` / `redactUrlKeepingShape` /
  `redactPluginSpec` 三个脱敏函数在 shared 里齐全并有单测，`serialize.ts` 一个都没调；
  `convergeResourceBundleApplies` 也只有定义和测试、没有生产调用点。**加一个 helper 时，
  同一个 PR 里 grep 一次它的调用方**（`rg -n "<name>" packages --type ts`）——只出现在自己的
  定义与单测里就是没接上。

- **复合键的分隔符只能有一个定义**。同一轮还栽在：映射表的键在解析端与消费端各拼了一次，
  一侧的「空格」实际敲成了 `U+0000`（编辑器不显示），于是查表永远落空，human 成员被静默
  当成「用户选了不加入」整条剔除，**全程零报错**。同类手滑此前也发生过一次
  （`workflow.validator.ts` 的 `selKey` 被写进真实 NUL 字节，靠 `rg` 报「binary file
  matches」才发现）。定式：**键的拼接抽成一个导出函数**，两端都调它；分隔符用可见字符
  （`#`），不要用空格或不可见控制字符。提交前扫一遍：
  `rg -n $'[\x00-\x08\x0b\x0c\x0e-\x1f]' packages/*/src --binary`。

- **编辑表单的序列化必须「以行内原值为基底、只覆盖 UI 真正拥有的键」，不能「按 kind 重新
  拼一个」**（RFC-268 实现门 P1 实测，缺陷归属 RFC-257）：webhook 触发器向导只渲染 payload
  的一小部分（workflow=`inputs` / agent=`description` / workgroup=`goal`），而 payload schema
  允许更多合法键（agent 端口 `inputs`、`allowClarify`、`maxDurationMs` / `maxTotalTokens`、
  `workingBranch` / `autoCommitPush`）。`payloadOf` 是「按 kind 重拼」，于是任何人在界面上
  **只改一下名字**保存，PUT 就把那些只能经 API 设置的字段整体覆盖掉——**带端口模板的 agent
  触发器会丢光端口值**，全程零报错、零校验失败（新 payload 本身完全合法）。凡「UI 渲染的
  字段 ⊊ schema 允许的字段」的编辑面都有这个洞，PATCH 语义的后端也救不了（前端发的是整
  对象）。定式：Draft 里存一份行内原值（`payloadBase`），序列化 `{...base}` 后只写 UI 拥有
  的键，互斥字段在切换时**显式 delete**（删键，不要留成 `false`——`z.literal(true).optional()`
  这类 schema 会拒）。判据测试：造一个带 UI 不渲染字段的行 → 在 UI 里只改名字保存 →
  断言请求体逐键保留（模板见 `packages/frontend/tests/rfc257-trigger-payload-preserve.test.tsx`）。

- **一个 assert 函数同时承担两类校验时，调用方的 catch 必须按错误类别分流**（RFC-268 实现门
  P2 实测，缺陷归属 RFC-257）：`assertScheduledTargetUsable` 既查目标可用性（缺失 / 不可见 /
  built-in 不可调度）又查渲染后的 payload·输入合法性，而 webhook dispatcher 把它抛出的**全部**
  异常记成 `skipped-owner-invalid`。后果不止是错误信息难看：`skipped-*` 分支按设计不写
  `lastStatus/lastError`、不推进 `consecutiveFailures`，于是**配错的触发器永远触不了熔断**、
  卡片一直挂着上一次的旧状态，而枚举注释里明明写着 `launch-failed` 才是「owner 有效但启动
  失败（payload-invalid）」——**代码与自己的枚举语义矛盾，没有任何测试能靠读注释发现**。
  定式：catch 里按错误类（`ValidationError` vs `NotFound`/`Forbidden`）分流到不同 outcome，
  每类各写一条断言并配**反向锁**（「目标缺失仍是 skipped-\* 且失败水位不动」），否则下一次
  重构很容易把两条并回一条。

## 新写的 e2e spec 不跑一次就等于没写（RFC-310 T140 实测，2026-08-19）

一条 21 个 `getByTestId` 的浏览器旅程 spec 随批次提交、计划里注明「由 hosted CI 收口」。
提交前真跑一次，**头三个 testid 在前端源码里根本不存在**——写它的人从未执行过它。
判据便宜到没有理由不做：`grep -o "getByTestId('[^']*')" <spec> | sort -u` 逐个回 grep
`packages/frontend/src`，注意**动态拼接**的（`data-testid={\`x-${i}\`}`）要按前缀比对，
否则会把存在的报成缺失。

- **「本机跑不了、CI 会替我跑」通常是错的**：同一棵树上 system mock 套件与编译后 daemon +
  Playwright 都能起 listener。把「跑不了」写进计划的后果不是延后验证，是**没人再去验证**。
- **真跑一次的回报是复利**：这次往后走两步就照出一个生产缺陷——`useRef` 当「已卸载」标志位
  只在 cleanup 置 true、**挂载时不复位**，于是 `<StrictMode>` 的 setup→cleanup→setup（同一实例、
  ref 不重建）之后，那个页面永久认为自己已经关闭。单测想复现必须**在 `<StrictMode>` 里渲染**：
  「render → cleanup → render」是新实例、新 ref，写出来是空洞绿（我第一版就是，变异检验当场打脸）。
- **一条从未绿过的 spec 不该直接进 CI**：默认关（env 开关）+ spec 顶部写清首跑账与解除条件 +
  把 skip 登记进 `packages/backend/tests/test-suite-policy.test.ts` 的 `ALLOWED_SKIP_COUNTS`，
  比让主干红着诚实，也比悄悄删掉它诚实。
- **改动既有 spec 的选择器同样要真跑一次，而且「源码层守卫绿了」不能替代它**（2026-08-20 实撞，
  同一天内我自己踩的第二个形态）。我把视觉套件的 settle 锚点从 `a[href="/code"]` 改成
  `a[href="/memory"]`，并加了一条源码守卫「spec 里的锚点 == `NAV_GROUPS` 末行的 `to`」——**守卫
  当场全绿**，因为两边写的都是 `/memory`。但**渲染出来的 href 是 `/memory?tab=all`**（该路由带
  稳定默认搜索参数），精确匹配的 locator 匹配不到任何元素，于是每个场景都干等满 15s 可见性
  超时：下一轮 CI 从 `2 failed` 变成 **`26 failed`**，跑时从 1.5 分钟涨到 8.3 分钟。
  **教训不是「守卫没用」，是守卫锁错了面**：源码层断言只能证明「两处字符串一致」，它**看不见
  DOM**。凡是改选择器/等待条件的，唯一有效的验证是**用真浏览器跑一次**（本机 `bun run
build:binary:e2e` + `bun run test:visual -- --grep '<单个场景>'` 就够，几分钟）。判据也简单：
  看失败是 `toHaveScreenshot` 还是 `toBeVisible` 超时——前者说明等待条件成立、只是像素不同（正常），
  后者说明**选择器根本没匹配上**。
  修法用前缀匹配 `a[href^="/memory"]`，并把「必须是前缀匹配」也写进守卫——否则下一个人会「顺手」
  改回精确匹配，而那一次同样不会被守卫拦下。

## `gate:local` 不跑 system mock 用例（2026-08-19 实撞）

`scripts/local-gate.ts` 的 quality 车道原本是 typecheck / lint / format / depcheck /
shared / frontend，**没有 `test:system-mocks`**，而 CI 的 lint job 一直在跑它。于是
`packages/system-mocks/tests/*` 里的红用例可以在 `gate:local` 全绿的情况下推上主干，
CI 红一格才知道。已把它补进 quality 车道（约 18s），车道断言在
`packages/backend/tests/local-gate-runner.test.ts`。定式：**本地门禁与 CI 的命令集有差集时，
差集里的东西迟早会以「本地全绿 + CI 红」的形式找上门**——发现一处就补一处，别靠记忆绕过。

**同族但更隐蔽的一种：「隔离门禁跑了」≠「跑全了」**（2026-08-20，并发 session 实撞并自己
点破）。在分离 worktree 里过门禁时手动挑车道跑很常见（backend 车道最慢，容易被跳），但
**跳掉哪条车道，就等于那条车道里的全部守卫在这次收口中失效**。那次的巧合值得记住：跳掉的
正是 backend 车道，而他这批新增的性能守卫（`rfc311-perf-guards`）恰恰是**后端测试**——自己
刚立的守卫照不到自己。补跑 backend 全量后又揪出第二条漏网（两个新错误码没被
`route-error-code-coverage` 点名）。**判据**：隔离门禁只要不是完整的 `bun run gate:local`，
就在收口前明确写下「我跳了哪几条、它们各自保护什么」——写不出来就说明不该跳。

## 删端点 / 删能力时，`e2e/` 不在任何本地门禁的覆盖面内（RFC-271 批次 I 实测）

**2026-08-19 复发 + 现已有可执行守卫（RFC-310 PR-10）**：删掉三条 `/api/code`
写路由后本地全绿、CI 的 Playwright 腿红三条（e2e 仍在打 `PUT
/api/code/matrix/:repoId`）。这条教训在本文件里已经写了一年多，仍然复发——
说明「记住它」不管用，得让它在 `gate:local` 里红。现在
`packages/backend/tests/api-contract-coverage.test.ts` 有一条守卫：扫 e2e 里
`${daemon.baseUrl}/api/...` 形态的调用，**连 method 一起**比对契约注册表。

**method 是这条守卫的关键**：本次删的是 `PUT`，而同路径的 `GET` 还在——
只比 path 的版本会把那三条 e2e 全部放行（我第一版就是这样写的，变异检验
当场打脸）。任何「静态清单类」守卫写完都该做一次变异检验：把真实事故的形态
注入进去，看它红不红。不红的守卫等于没有。

**2026-08-20 又一种形态：改「执行策略默认值」同样绕过整个本地门禁（RFC-313 实测）。**
上面那条守卫盯的是 API 契约，而这次一行 API 都没动——只是给执行策略加了个**默认值非 0**
的新旋钮（`sessionRestartBudget: 1`），于是单节点 attempt 上限从 `1+retries` 变成
`(1+retries)×(1+restarts)`。**任何按 attempt 次数 / mock 调用次数断言的用例都会被翻倍**：
本地 `gate:local` 里撞出 5 个 backend 文件（当场修掉），推上去后 CI 的 Playwright 腿又红
4 条——`workflow-matrix` 的「耗尽重试预算」「超时套用到每次重试」、`runtime-scenario-matrix`
的同族两条。**e2e 不在 `gate:local` 覆盖面内，所以本地全绿照不到它们。**

可执行的做法（比"记住"有效）：

- 改动**执行策略默认值**时，先 `grep -rn "defaultNodeRetries" e2e/ packages/*/tests` 把所有
  显式钉住该策略的地方列出来——它们钉住它，正是因为要断言次数；逐处补上新旋钮的中性值
  （这里是 `sessionRestartBudget: 0`），断言一个字都不用动。
- **判据要从机制正推，不要从症状反向归纳**（RFC-313 实测，两次漏网换来的）。我先后用过
  「钉了预算的用例」「钉了预算 + 带时间预算的用例」两版判据，各漏一个，只能等并发 session
  逐个撞出来报回。正解是从机制推：attempt 上限翻倍 ⇒ **凡是会跑满重试的用例耗时都涨**。
  这类文件**既不断言次数、也不钉预算**，任何基于标识符的 grep 在它们身上零命中，
  **唯一可观测信号是耗时**。可执行做法：候选集用**结构性谓词**（会真起任务 = 调
  `runTask|resumeTask|retryNode` 且用 `MOCK_OPENCODE`），在「改动落地前的 SHA」与「当前」
  两棵 pin worktree 上逐个跑、比每文件耗时。RFC-313 用它一次捞出剩余 4 个（1.84x / 1.55x /
  1.46x / 1.09x），其余 41 个在噪声内。
- **风险不是只看倍率，是「倍率 × 距离硬顶的余量」**：上面那个 1.09x 的
  （`rfc131-review-reject-aging`）按倍率会被判成噪声，但它绝对值 4.82s **贴着 5s 单例硬顶**，
  四分片满载下实测就红。两者任一显著就要处置。
- **受影响的不只是「断言次数」的用例，还有带时间预算的用例**（RFC-313 实现门期实撞）。
  `rfc193-port-artifacts` 的 case 3b 一个次数都没断言，但它让一个「永远失败」的节点跑到底、
  并给了 5s 的用例超时；attempt 从 4 变 8 直接撞爆它。更阴的是它**不是稳定红**：第一轮
  隔离门禁里它侥幸跑绿了，下一轮才红。**归属判据用 A/B 而不是重跑**：在改动落地前的
  commit 上开一棵 pin worktree（记得先 `bun install`，否则报的是 `Cannot find package`
  而不是真实结果），同一条用例各跑 3 次：落地前 3/3 绿、落地后 3/3 红，归属就没有争议了。
- 推之前对这类改动**本地实跑一次相关 e2e**：`bun run build:binary:e2e` 后
  `bunx playwright test <spec> --project=chromium -g "<用例名>"`，两分钟的事，比让 CI 替你发现快得多。
- **节点级 `retries` 是死字段，写了不报错也不生效**（2026-10-15 实撞，macOS e2e 偶发红）。
  RFC-115 删除了节点级覆盖，预算只认全局 `defaultNodeRetries` × `sessionRestartBudget`；
  `task-lifecycle-states` 的「failed (stub exit 1, retries=0)」一直在节点上写 `retries: 0`，
  实际跑满 8 次，普通机器上 8 次也只要几秒，负载高的 macOS 机器上每次约 7 s、总计
  54 s，压线超过 60 s 等待（CI 38697276940）。要钉住次数只能走 `startDaemon` 的
  `configOverrides: { defaultNodeRetries: 0, sessionRestartBudget: 0 }`；上面的 grep
  候选集也要把 workflow 定义里的节点级 `retries:` 列进来，它们全是「以为钉住了」的用例。

`e2e/` **不在任何 package 的 `tsconfig.json` `include` 里**（backend 是
`src|tests|db`，frontend 是 `src|tests|vite/vitest.config`），而 `gate:local`
**不跑 Playwright**。删掉一条路由后，e2e 里对它的调用 **typecheck 看不见、
`gate:local` 全绿**，只有 CI 的 Playwright 腿会红。

⚠️ **lint 是覆盖 e2e 的**（我第一版把它一并写成「看不见」，是错的）：根级脚本
`lint:repo-ui` 跑 `eslint playwright.config.ts "e2e/**/*.ts" scripts/*.ts
--max-warnings=0`。所以**只跑 `bun run --filter <pkg> lint` 会漏掉 e2e**——
改完 e2e 必须跑根级 `bun run lint`（它 = 各 package lint + `lint:repo-ui`）或直接
`bun run lint:repo-ui`。RFC-271 的 e2e 修复第一版就栽在这里：把 YAML 读取移进 helper
后，两个 spec 的 `readFileSync` 成了未使用 import，`--max-warnings 0` 直接红。

RFC-271 批次 I 删了 `POST /api/workflows/import` 与 `GET /api/workflows/:id/export`，
三个 spec 仍在打前者（两个只是拿它当 fixture 装载手段，一个整文件测的就是这个能力），
本地门禁一路绿到 push，CI 才炸。连实现门的「查批次 I 有没有遗留死引用」也只扫了前端
源码，两边都漏了同一处。

**定式**：删任何 HTTP 端点前，扫描面必须包含 `e2e/`：
`grep -rn "<被删路径>" --include="*.ts" --include="*.tsx" . | grep -v node_modules`
（别只 grep `packages/`）。删除对应的守卫测试也应把 e2e 纳入扫描（范例：
`rfc271-capability-removal.test.ts` 的「已下线的端点不得有任何调用方（含 e2e）」）。

顺带两条：

- e2e 只能用**根** `package.json` 的依赖（它在仓库根运行，不属于任何 workspace
  package）。要用 `yaml` 这类库得先加到根 `devDependencies`，否则运行时 resolve 失败
  而本地 typecheck 完全不报（因为根本没检查 e2e）。
- e2e 里装载 fixture 应走**公开 API**，不要 import backend 的服务函数——那会让 e2e
  依赖一条产品上可能已不存在的路径，下次删它时 e2e 又红在与被测行为无关的地方。

## 诊断字符串要穿过好几道截断才到人眼前——补了信息不等于信息到得了（RFC-310 实测，2026-08-20）

现场：windows 那格的 Agent 动作红着，上层能拿到的全部信息是 `opencode exited with code 1`。
补了「非零退出时把 stderr 尾巴拼进 `errorMessage`」之后再跑一轮 CI，拿到手的是——**一截压缩过的
bundle 源码碎片**，真正的 `error: <message>` 一个字都没有。等于白跑一轮。

两道截断各切掉了一半：

1. **尾巴按总字节取尾 ⇒ 单个超长行能把整个窗口占满。** bundle 里的源码行是压缩过的
   **单行几十 KB**；Bun 打印未捕获异常时会把那一行原样吐到 stderr。只按总长度留最后 2KB，留下的
   就全是那一行的尾巴，写在它前面的错因整个被挤出去。**定式**：行式日志的滚动尾巴要**逐行先裁头**
   再拼（`clampTailLine`，保留行首——错因写在前面），一行吃不掉后续行的位置。
2. **下游又按头部截断一次。** `stepFailureDetail` 把 remediation `slice(0, 500)` 才写进
   `blockDetail`；`opencode exited with code 1; stderr tail: ` 这个前缀就占掉 41 字，剩下 459 字正好
   停在源码碎片中间。上游留了 2KB，到人眼前只剩 459 字——**而两处都不知道对方存在**。

**判据**：给失败回执补诊断信息时，从产生点到人看见的那块 UI，把沿途每一处 `slice` / 尾巴 / 列宽
数一遍；只要有两处以上独立截断，就得算一遍「最坏情况下人能看到哪一段」。别只验证「字段里有东西了」。

**顺带一条形状债**：`errorMessage` 的形状是跨层契约。它从 `opencode exited with code N` 变成
`…; stderr tail: …` 之后，`e2e/` 里三处 `toBe('… exited with code N')` 精确等值断言当场全红——
而 `gate:local` 不跑 Playwright，本地是全绿的（主干因此连红四轮，两个并发 session 各排查了一轮
才证明「不是我的」）。改任何会上浮到 UI / 回执的字符串形状前，先
`grep -rn '<旧形状片段>' e2e/ packages/*/tests/`；断言本身也该写成**前缀锁**
（`toMatch(/^… exited with code 23(;|$)/)`）而不是等值，让「后面允许追加诊断」成为契约的一部分。

**判据收一层（三次实撞归纳，2026-08-20）**：「e2e 不在本地门禁覆盖面」已经以三种形态咬过人——
删端点、改执行策略默认值、改错误消息的组成。三者的共同点是**都没动 API、也没动测试**，所以任何
「改了什么就跑什么」的直觉都不会触发去跑 e2e。可操作的判据是：**凡是改动会进入「被断言的字符串
或形状」的，就要跑一次 e2e**。`errorMessage` / `blockDetail` / `failureCode` 这类字段最阴——
实现者眼里是「给人看的日志」，测试眼里是**契约**。

## i18n 的 leaf key 不能带点：页面上看着好好的，门禁里才现形（RFC-310 T121 实测，2026-08-20）

给创建向导的预置步骤名做 i18n 时，我按 capabilityId 起了 key：
`code.employeePlaybook.standardStep['change.implement']`。**页面渲染完全正确**——i18next 的
`ignoreJSONStructure` 会在按 `.` 逐层查找失败之后，再拿整串当扁平 key 试一次，于是取到了值。

红在门禁：`packages/frontend/tests/i18n-batch-extraction.test.ts` 的 bundle 对拍会把两份 bundle
**按点扁平化**，于是它看到的路径是 `…standardStep.change.implement`，在对象里当然找不到那一层，
报「leaf 不是字符串」。

**定式**：i18n 的 leaf key 一律 camelCase、**不含点**；要按带点的标识符（capabilityId、
mediaType、`a.b` 形态的任何 ref）取文案时，在数据侧显式带一个 `nameKey` 字段做映射，别用
标识符本身当 key。**判据**：本地页面对、门禁报「leaf 不是字符串」⇒ 先看那个 key 是不是带点。

## 给模型的 prompt 就是生产代码（RFC-234 intentDoc 实测）

- **prompt 要过实现门，理由和代码一样硬**：2026-08-08 那轮 Codex 实现门报的 7 条里，两条 P1 **都在 doc 里**，不在代码里——INTENT.md 不是文档，是生成模型唯一读到的规格，一句措辞不当等价于一个 API 契约写错。
- **「doc 里有没有这句话」类断言抓不到真正的失败模式**：它锁得住措辞，锁不住**两条各自正确的规则交互后不成立**。实测：修 Codex P1-2 时写下「把 dump 里的 `‹redacted›` 原样回传」，读起来天经地义，实际不可执行——`findNonSentinelSecretCarriers` 无条件拒绝任何含该标记的字符串（`intentSecretSlots.ts:388`），而 dump 正是用它遮蔽，于是照 doc 做的 changeset 在到达权限门**之前**就 `intent-draft-invalid`。正解是**省略整个字段**，走 rehydrate 的「next 缺失 + previous 存在 ⇒ 取库里的值」分支。**只有驱动真实 `applyIntentChangeset` 的行为测试能发现这一类**（`intent-privileged-node-capability.test.ts`）。
- **写给模型的指示要按「可执行」验收，不是按「读着对」**：每加一条 doc 规则，问一遍「模型照这句做，端到端能不能过」。特别小心**嵌套字段**——`env` 是对象、标记在它的**值**上，「省略被遮的 key」有两种读法（丢 `env` 还是丢 `TOKEN`），必须写死是哪一种。
- **doc 里的清单一律从常量派生，别手抄**：动作目录派生自 `CODE_HOST_ACTION_DEFS`（必填字段直接复用校验器读的 `codeHostRequiredFields`，模型照填就撞不上 `code-host-param-missing`），trigger 字段派生自 `WEBHOOK_TEMPLATE_VARS` 并经 `webhookTriggerToken` 生成完整 token，要省略的字段派生自 `SCRIPT_REDACTED_FIELDS` / `CODE_HOST_REDACTED_FIELDS`。手抄的那天注册表一改，doc 就静默过期。
- **doc 承诺的规则要和强制它的代码成对断言**（`intent-doc-validator-contract.test.ts`）：只测 doc 写了什么，validator 一改 doc 就悄悄变错；只测 validator，模型压根不知道规则。两半一起断言，任一边漂移即红。这类缺陷的症状是最难查的那种——**changeset 应用得进去，任务永远起不来**。
- **prompt 只增不减且没有天然背压**，所以给它一条尺寸预算守卫（当前 INTENT.md 全权限约 18 KB，上限设 32 KB）：不是性能要求，是让下一次无节制膨胀出现在 review 里而不是上下文窗口里。
- **给既有的「按名字」引用加「按 handle」的精确形式时，新形式必须是可选叠加——做成必填等于静默废掉 doc 一直教的那条路径**（RFC-291 面 E 实测）：call 节点原本按 `workflowName` 建边（RFC-243 §5.3，dangle-tolerant，launch 时解析、ACL 按名字校验）。面 E 给它加 `workflowRef` 让模型能表达「同名两行里绑的是哪一行」，实现时顺手把 ref 写成必填 ⇒ **RFC-243 那组按名字建边的用例 19 条集体转红**，因为它们在 schema 层就被拒了。而 RFC 自己的 design §7.2 明写着「模型仍可按 name 创建」——是实现没照设计走。**自查**：新字段落地前问一句「doc 里现存的哪几种写法会因此变非法」，答案不是「零种」就得改成可选。
- **doc 里被契约测试锁住的句子不能顺手删，哪怕你写了「更好的那句」**（同上实测）：改 INTENT.md 的名字歧义段时，我用「加 handle 精确绑定」替掉了原来的「Ask the user which one instead of guessing」，`rfc234-intent-doc.test.ts` 立刻红。两条并不互斥——**有 handle 时精确绑定、无 handle 且同名歧义时问用户**，该共存。一般化：doc 段落的每一句都可能是某条测试锁定的契约面，改写前先 `grep` 该句在 tests/ 下的出现；真要替换，得同时给出「原契约在新写法下由谁承担」。

## 子进程与沙箱（RFC-253 实测）

- **`pumpLines` 的行流不能用来还原 stdout**：它 `if (line.length > 0)` 丢空行、也丢尾换行，所以 `a\n\nb\n` 会变成 `a\nb`。对 JSON 事件流无所谓，对「stdout 就是端口值」这类语义是**静默的数据损坏**。需要原文就单独开一条原始字节累加器，与行流分开。
- **`--unshare-net` 不等于无网**：它只隔离 **abstract** unix socket；pathname socket 归 mount namespace 管，而 `--bind / /` 会把 `/run/user/$UID/bus`（D-Bus，可经 systemd 执行命令）和 `/var/run/docker.sock` 一并带进来。真要断网还得 `--tmpfs /run --tmpfs /var/run`，且这仍是 best-effort（根仍是 RW bind）。
- **外层沙箱不是 jail**：Linux `--bind / /` 可写、macOS `(allow default)`，两者只遮 appHome 与几个 crown jewel 文件。任何「进程只能写 X 目录」的断言在写之前先去 `policy.ts` 核一遍。
- **「更严的那个写法」可能把业务全打挂——路径 deny 会连自己的 cwd 一起盖死**（RFC-281 T0 实测，claude 2.1.227 + macOS）：claude sandbox 的 `filesystem.denyWrite` 优先于 cwd 默认可写。cwd 在 `<appHome>/iso/<task>/<run>`、denyWrite 列 `<appHome>`（想挡兄弟任务）⇒ **agent 连 `echo > ./mine.txt` 都 operation not permitted**，等于所有任务写不了自己的工作区；改成只列具体兄弟目录才正常。同源结论：读面用宽 glob deny（`<appHome>/**`）会误伤自己 cwd，且 `permissions.allow` **挖不回**（deny 恒胜）。定式：**给"拒绝面"配路径前，先确认它不是自己 cwd 的祖先**；能靠默认行为达成的（sandbox 默认写=cwd+tmp+allowWrite，本就拒兄弟）就别再叠 deny——加固写法越严，越要有一条"自己还能正常干活"的正向用例。
- **测沙箱写边界别把实验台建在 `/tmp`**（同上实测）：claude sandbox 默认放行系统临时目录，`/private/tmp` 下的"兄弟目录写入"会**成功**，于是「默认写边界挡不住兄弟」的假阳性结论就此诞生。生产 appHome 在 `$HOME` 下 ⇒ **写边界实验必须在 home 下复测**（同一探针换到 `~/.rfc281-lab` 立刻得到相反且正确的结果）。
- **`Bun.spawn` 只在退出后返回，所以 pid 必须在 spawn 瞬间落库**：靠 `await child.exited` 之后再写，daemon 中途被 `kill -9` 就永远拿不到 pid，boot reaper 判 `no-pid`、孤儿进程活到天荒地老。用 `onSpawned` 回执在读取任何输出前写 `pid` + `spawn_binary_path`。
- **`mcpEnvIssues` 显式放行 `PYTHONPATH` / `NODE_OPTIONS`**（对 MCP 子进程合理），复用它去守别的进程时会漏：这两个变量正是「在用户代码第一行之前加载任意模块」的入口。另外「平台键最后覆盖用户键」只对平台**真的会设**的键成立——平台不设时用户值照样存活。要么剔除保留键，要么无条件写入。
- **argv 不过 shell，所以别把 `<` `>` 当 shell 元字符拒掉**：它们是 pip 的合法版本比较符，误拒会给用户一条完全误导的报错。真正该拒的是 flag 前缀、URL/VCS/路径形态与 `;&|\`$()` 这类。
- **Bun 的 `fetch` 错误形态和 Node/undici 完全不同：没有 errno，也没有 `fetch failed`**——实测 Bun 1.3.13/macOS arm64，**连接被拒 / NXDOMAIN / TLS 不匹配三种塌成同一个** `{ name:'Error', code:'ConnectionRefused', message:'Unable to connect. Is the computer able to access the url?' }`（而 `Bun.connect` 又是第三套：`code:'ECONNREFUSED'` + `'Failed to connect'`）。于是任何**照 Node 习惯**写的网络分类器（匹配 `ECONNREFUSED|ENOTFOUND|fetch failed`）在生产里**一条都不命中**，静默掉进 fallback 分支。真实事故（2026-08-07）：`services/mcpProbe.ts:classifyProbeError` 让每个连不上的远程 MCP 报 `internal-error`——而 RFC-030 §6 给这个码的语义是「**框架自己的 bug**」，等于把用户的排查方向整个带偏。同一课其实交过两次学费：RFC-116 的 `runtimeSmoke.ts:NETWORK_SIGNATURES` 早就把 `unable to connect` 收进去了。**判据**：写或审任何错误分类器，先在 Bun 里把真错误 `console.log` 出形状再写正则，别从记忆里写；顺带别猜第三方错误对象的字段名——MCP SDK 的 `SseError`/`StreamableHTTPError`（`client/sse.js:5`）把 HTTP 状态码放在 **`.code`（数字）**、没有 `.status`，message 是 `SSE error: Non-200 status code (401)`（**不含任何 auth 词，且第一个三位数是 200**），一次性废掉「`.status===401`」「message 里同时有 401 和 auth 词」「抓 message 首个三位数当 httpStatus」三种写法。
- **`HTTP_PROXY` 会把「连接被拒」变成代理的 5xx，而 Bun 在进程启动时就缓存了代理 env**：`delete process.env.HTTP_PROXY` 之后再 `fetch` 依旧走代理（实测无效，`{proxy:''}` 也无效），只有 `env -u HTTP_PROXY bun …` 这种**进程启动前**的清理算数。所以「断连应报 connect-failed」这类用例在配了代理的开发机上不可复现——要么 `skipIf` 掉并把理由写进注释（`mcp-probe-http-integration.test.ts` 先例），要么起干净 env 的子进程，别改成宽松断言把它糊过去。
- **Bun 的 HTTP 客户端（fetch 与 node:http 都是）对「快生产者」响应完全不背压——读 128MB 响应、逐 chunk 丢弃，RSS 峰值 680MB/580MB**（2026-08-18 RFC-310 PR-0 实测，本地环回 + node:http mock 流式产出）：消费循环慢一点（写盘/hash/1ms 延迟）也一样，字节先被吞进客户端内部缓冲，峰值≈甚至数倍于响应总量。**大响应（日志/附件/导出）绝不能在 daemon 进程里用 fetch 拉**——正确姿势是子进程下载器直接落盘（`curl -sS --fail -o <file> <url>`，macOS/Linux/Windows 10+ 三平台自带），daemon 只做登记 + `createReadStream` 流式 hash（64KB chunk，内存有界）。判据：任何「fetch 一个可能上百 MB 的 URL」的代码都要先量 RSS 尺度线性度（64MB vs 128MB 两点即可），别只在小 fixture 上看功能对。参考实现：`packages/backend/tests/helpers/rfc310EvidenceSink.ts` 的 `StagedFileRegistrar` + `tests/fixtures/rfc310-stream-probe.ts`。
- **RSS 断言必须在干净子进程里做**（同日同测）：RSS 是进程级指标，分片进程跑了几百个文件后堆基态/GC 时机把「峰值增幅 < N MB」这类断言变成掷骰子——单跑绿、四分片全量红。定式：把被测消费路径放进一个 fixture 脚本（`bun <fixture> ...` 子进程），探针在子进程里自测 peakDelta 并以 JSON 输出，父测试只断言输出。顺带：尺度对比（64MB vs 128MB 的 delta 差）比绝对阈值更能区分「真缓冲」与「分配器噪音」。
- **`Bun.spawn` 的 posix_spawn ENOENT 会冠名 argv[0]，即使真正缺的是 cwd**（2026-08-04 实测：`Bun.spawn({cmd:['/bin/echo'],cwd:'/不存在'})` 报 `ENOENT ... posix_spawn '/bin/echo'`）。沙箱包装下 argv[0] 是 bwrap/sandbox-exec，于是「任务 worktree 目录没了」显示成「bwrap 不存在」，把排查引向完全无辜的对象（真实事故：canonical worktree 指向已清理的 `iso/` 目录）。排查 spawn ENOENT **先查 cwd 再查可执行文件**；平台侧 runner/runtimeSmoke/systemAgentRun 的 spawn catch 已统一过 `util/spawnDiagnostics.ts:explainSpawnEnoent` 翻译，新 spawn 现场照接。另注意 bare 名与绝对路径的报错形态不同（bare 名缺失是 `Executable not found in $PATH`，不带 ENOENT）。

## 跨平台（RFC-254 实测）

- **`mkdirSync(dirname(p), { recursive: true })` 对「裸文件名」是一颗只在 Windows 上炸的雷**（2026-08-20 实撞，RFC-310）：`dirname('a.txt')` 是 `'.'`，而 `mkdirSync('.', { recursive: true })` 在 POSIX 上是 **no-op**、在 Windows 上**抛 `EEXIST: file already exists, mkdir '.'`**。这个写法几乎人人都在用，且在本机、在 CI 的 ubuntu/macos 两格全绿——只有 windows 那格红，症状还只是一个未捕获异常的退出码。**定式**：写之前先判 `dirname` 是不是 `'.'`/`''`，是就别建（本仓的单点是 `packages/system-mocks/src/runtime/mode-development.ts` 的 `parentDirToCreate`）。**回归锁要挑对断言面**：「在临时目录里写个文件不抛异常」这种测试在 POSIX 上用旧代码照样绿——一条在出问题的平台之外永远为真的断言不叫回归防护，要锁的是纯判据（裸文件名 ⇒ 不该有目录要建）。
- **windows runner 慢约 10x ⇒ 前端用例会撞上全局 `asyncUtilTimeout: 5000`，而真因往往是「预算分配」不是「这条慢」**（2026-08-20 实撞，RFC-311）：`tasks-list-children` 的一条用例在 windows 那格红在 `Unable to find [data-testid=…]`、耗时 **8225ms**，ubuntu/macos 同 shard 全绿。看报错像「子行没渲染出来」，但 CI 的 DOM dump 显示根行、展开箭头、`aria-expanded="true"` **全都对**——自动展开确实发生了，只是第二跳的数据没在 5 秒内到。
  - **真因不是它比别人慢，是它把整条链挤进了一份预算**：同文件「手动展开」那条的等待天然分成两段——先 `findByTestId(arrow)` 等根数据（吃一份 5s），click 之后再 `findByTestId(child)` 等子数据（再吃一份 5s）。而「自动展开」这条只有**一次** `findByTestId`，却要用**同一份 5s** 覆盖「根查询 → 识别 context root → 自动展开 → 子查询」整条三跳链。在慢 10x 的机器上只有它撞墙，其余用例（95–272ms）都够用。
  - 判据：**红在「找不到元素」但 DOM dump 里前置状态全对 + 只有 windows 红** ⇒ 先数这条用例用**几次** `findBy*`/`waitFor` 覆盖了**几跳**异步。一次覆盖多跳的就是嫌疑犯。别去改组件。
  - 定式：**确定性锚点与显式预算，两件事缺一不可**。①锚点——先等「请求真的发出去」再等 `client.isFetching() === 0`，既把「等够了吗」从猜变成可判定，又把多跳链拆回多段、与同文件其他用例结构对齐；②预算——锚点本身仍走 `waitFor`，默认吃的就是那 5 秒，不显式抬高则锚点再确定也照样撞同一堵墙。本仓 `testTimeout` 是 30s，多跳用例给 15s 余量即可（`tests/tasks-list-children.test.tsx:SLOW_RUNNER_BUDGET`）。
  - 出处：`packages/frontend/tests/setup.ts` 的 `configure({ asyncUtilTimeout: 5000 })` 管住所有 `findBy*` / `waitFor` 的默认预算，`vitest.config.ts` 的 `testTimeout: 30000` 是外层上限——两个数字要一起看才知道还有多少余量可抬。
- **`node:path` 的默认导出是「宿主口味」，解析别的平台的路径必须显式 `path.win32` / `path.posix`**：在 macOS 上 `dirname('C:\\Program Files\\Git\\cmd\\git.exe')` 返回 `'.'`（它看不见反斜杠分隔符），于是「从 git 推导 bash 路径」「把 git 目录加进受控 PATH」这类逻辑会静默算出垃圾值而不报错。RFC-254 里同一个陷阱在两处独立出现，是**测试**先抓到的（生产代码 typecheck 全绿）。凡是处理「另一个平台的路径字符串」，一律 `win32.dirname` / `win32.join`。
- **Windows 上「存在某个 `bash.exe`」从来不是充分证据**：`System32\bash.exe` 是 **WSL 启动器**，裸 `which('bash')` 找到它会把脚本跑进另一个操作系统、面对另一份文件系统视图；windows-2025 runner 上还额外装着 MSYS2 的第三个 bash。正解是从 `git` 推导（`<root>\cmd\git.exe` → `<root>\bin\bash.exe`，OpenCode 自己就这么做），推不出来就显式失败、不猜路径。
- **POSIX 上「agent 有 git」是白拿的，别的平台不是**：受控 PATH 写 `/usr/bin:/bin` 时 `git` 顺带就在里面，所以从来没人设计过它；Windows 把 git 装在 `C:\Program Files\Git\cmd`，不在任何系统目录下 ⇒ 只用系统目录拼的受控 PATH 会让 agent 的每一次 git 调用都失败。**通用判据**：受控/白名单式 PATH 每加一个平台，都要重新问一遍「这个平台上，我依赖的每个工具分别在哪」，而不是套用另一个平台的目录表。
- **Windows 环境变量名大小写不敏感 ⇒ 精确匹配的黑白名单是安全缺陷而非移植问题**，且方向因表而异：白名单只认 `PATH` 会**丢掉** OS 给的 `Path`（要求全大写的正则还会丢掉 `SystemRoot`，子进程连 winsock 都起不来）；黑名单只认 `NODE_OPTIONS` 会**放行** `Node_Options`。折叠必须收在一个单点上，各表一律走它。**配置校验类**的比较建议无条件折叠（不只 win32）——配置是跨平台流动的数据，在 Linux 上被接受、到 Windows 变成冲突是最难查的形态。

- **`tr -c` 的折叠粒度取决于 locale，不只取决于平台**：同一台 macOS 上 `printf '设计者' | tr -c 'A-Za-z0-9._-' '_'` 在 `LANG=zh_CN.UTF-8` 下折出 **3** 个下划线（按字符），在 `LC_ALL=C` 下折出 **9** 个（按字节）；GNU tr 恒按字节。所以「照抄 shell 的 tr 行为」这个目标本身是不存在的——移植时要**选一个**并写明依据，同时把测试从「逐字节等于 shell」改成断言真正要成立的性质（例如「同一个名字两次必须落到同一个状态文件」）。
- **块注释里出现 `*/` 会提前闭合注释**：把 sed 表达式（`s/.*iteration=\([0-9]*\).*/\1/p`）原样抄进 JSDoc 时，中间的 `.*/` 就是一个 `*/`，报 `SyntaxError: Invalid character` 且指的是注释中间。转义没用（注释里不解析转义），只能改写措辞。

- **框架自己管理的 worktree 不是「开发者的 checkout」——宿主的 git 偏好会改写它写进去的字节**：Git for Windows 默认 `core.autocrlf=true`，checkout 时把 LF 换成 CRLF。对开发者那是便利，对本平台是**数据被改写**：agent 往 worktree 里写字节、框架提交并重新物化、那些字节再作为端口值 / 喂给下一个节点的 diff / 模型读到的文件内容离开。实测形态是一条 e2e 断言看着莫名其妙——写进 `...\n`、读回 `...\r\n`。凡框架代管的仓库操作，`core.autocrlf=false` + `core.eol=lf` 要和 `core.longpaths` / `core.hooksPath` 一样用 `-c` 钉在**唯一那处** leading args 里（第二个注入点就是两份同规则漂移的由来）。**通用判据**：任何「平台写进去、平台再读出来、读出来的东西会流向别处」的存储，都要问一句「中间那层会不会替我改写字节」。
- **注释里讨论某个字面量，会把「数一数它出现几次」的守卫弄假**：本轮撞了两次——`process.kill(pid,'SIGTERM')` 与 `core.autocrlf` 都在注释里被大段解释，于是 `source.match(/…/g).toHaveLength(1)` 数到 2。守卫要先剥注释再计数；而这类计数式断言本身是有价值的（它锁的是「只有一处注入点」），不该因此改成宽松的 `toContain`。
- **`GIT_CONFIG_GLOBAL` 指向宿主 null 设备（win32 `NUL`）会打死 git-for-Windows 的每一条命令**：为隔离全局配置把 `GIT_CONFIG_GLOBAL` 设成「null 设备」是标准手法，但 git-for-Windows 是 MSYS2 构建——它认 POSIX `/dev/null`，**不认 Windows `NUL` 设备当配置路径**（把 `NUL` 当普通文件名去 `access()`，报 `fatal: unable to access 'NUL': Invalid argument`）。于是密封环境里每条 git 都失败，最毒的下游是 opencode 用 git 探测 worktree 失败 → 落 `global` 项目 / worktree=`/` → verified session 的 `path` 不再是 `""` → 身份校验在 `/path` 拒（RFC-254 续三十五，是 Windows verified 路径彻底不可用的元凶，且被上层 `mismatch` 兜底码掩盖）。**判据**：喂给 git 的「空配置路径」一律用 host 无关的 `/dev/null`（POSIX/win32 通吃），**别**复用宿主 null 设备常量（`nullDevice()`＝win32 `NUL`）——后者只适合 `git diff --no-index -- NUL`（git 对 diff 空侧特判 NUL）与真正的 stdout/stderr 重定向。真机对照实证：`GIT_CONFIG_GLOBAL=NUL` 失败、`/dev/null` 与空文件均成功。
- **win32 上「每次运行新拷一个大 `.exe` 再执行」会与 Defender 实时扫描竞争 → 服务端间歇瞬退，且 exec 层修不干净**：RFC-224/227 每次运行把 175MB 的 opencode 二进制新拷进私有密封目录再 exec；Defender（真机默认 ON）在拷贝落盘瞬间开始扫描并持锁，撞进扫描窗口就死——`Bun.spawn` 有 pid、是**进程瞬退**（exit code **5=ACCESS_DENIED**/段错误、零输出），launcher 见服务端 stdout 流关闭无 listen 行 → `bootstrap-failed`（易误判慢启动/超时）；死在 bootstrap 后半段时其半成品 store 还会连累 post-run scrub 报 `store-unsafe`。**关键教训：这不是单纯的「image-map 那一刻」竞争，exec 层挡不住**——真机实证两条 exec 层手段都不够：①`--version` 预热（先 exec 同一文件把扫描喂饱再跑 serve）②「瞬退即有界重生 spawn」——**组合起来 12 次只到 6 done（~50%）**，因为 Defender 也会在 serve **运行期**（bind socket / 落 store / JIT 新代码路径，都是 `--version` 覆盖不到的访问）把进程杀在**已过 image-map、尚未 listen** 的中段。孤立的 fresh-copy exec 重试探针会 12/12 收敛，但那只证明了 image-map 一层、不代表整条 serve 启动。**判据 + 正解**：Windows 上「写完可执行文件立刻 spawn」间歇 exit 5/段错误＝ AV 扫描窗口，但**别在 launcher 里堆 exec 层重试/预热**（治标、加延迟、脏敏感核心、真机只到 ~50%）；可靠解只有一条——**ops：对密封根目录 / 密封二进制加 Windows Defender 排除**（零代码、彻底，AV-vs-构建产物的标准做法）。曾并列的「②架构：密封二进制按内容摘要缓存复用、让 Defender 只扫一次」**已被真机证伪（RFC-254 T41，见下条）**：Defender 是每次进程加载期拦杀，不因「同一文件扫过一次」放行后续 exec。注：上述 ~50% 是**连发 10+ 次紧循环**的压测值（磁盘持续被 10×175MB 拷/删 + 持续 AV 压力），生产任务间隔拉开（模型调用本身数十秒）后实际失败率应低得多。（RFC-254 续三十五/续三十六记为唯一已知 win32 可靠性缺陷，见 `audit-backlog.md`。）
- **RFC-254 T41 真机证伪「内容寻址缓存能免扫」（ARM64 + opencode 1.18.13 + glm-5.2）**：上一条设想的「②架构：按源 digest 内容寻址、跨 run 复用同一份密封 `.exe`（每次 exec 前 + launcher spawn 前均重哈希＝安全等价）」已完整实现并四门全绿（POSIX 逐字零影响、win32-gated），但**对本缺陷无效**——把**同一份已落盘的缓存 `.exe` 反复 exec**，`serve` 仍 ~⅕–⅓ **零输出秒退**（30s 窗口 8 次探针：5 listen / 3 `EXITED-NO-LISTEN lines=0`；**密封目录 vs 未密封目录 4/5 vs 4/5 完全同率** ⇒ DACL/位置/文件名皆非因，先前「reuse 版 bootstrap-failed ×2 / disable 版 done ×1」实为同一 ~⅓ flaky 的抽样噪声）。即 Defender 在**每次进程加载期**拦杀镜像、**不因「扫过一次」放行后续 exec**，「只扫一次」前提不成立。有界 respawn 重试（4 次/launch）实测 10 launch 9 成，但仍有「连杀一簇」漏网（印证上面 exec 层 ~50% 老结论：retry 不是可靠解）。**结论**：内容寻址缓存**已连同其测试一并撤销**（不解本缺陷、且给 RFC-227 信任核心平添复杂度）；win32 verified 冷启动可靠性的**唯一确定解＝部署侧 Defender 排除**，operator 执行（需管理员）：`Add-MpPreference -ExclusionPath '<appHome / 密封根>'`（可加 `-ExclusionProcess 'opencode.exe'` 作补充）。此项应写进 Windows 部署文档作「装机必备」。

- **bun:sqlite 在 Windows 上于 GC 才释放 OS 文件句柄，不在 `close()`——这是 T31 后端红簇里压倒性的单一根因**（RFC-254 实测约 20+ 测试文件 + 2 个生产缺陷都源于它）。POSIX 上 `close()` 立即还句柄、且 unlink/rename/rm 一个开着的文件也照样成功（保留 inode）；Windows 两条都不成立：句柄要等对象被回收终结器跑了才还，且不能删/改/盖开着的文件。**三种打法**：①测试清理（afterEach/afterAll/finally 删含 `.sqlite` 的临时目录）→ 一律走 `tests/fixtures/tempDir.ts` 的 `removeTempDirSync`（先 `Bun.gc(true)` 再删，win32 内部判据）；②`beforeEach` 重建式的**单文件** `rmSync(dbPath)`、或就地 `cpSync` 覆盖活库 → 前置 `if(process.platform==='win32')Bun.gc(true)`；③被引用（describe 级 `let db`）的句柄 gc 收不掉 → close 后**显式置空解引用**再 gc。关键子结论：**JSC 的 `Bun.gc(true)` 能回收「词法在作用域内但已死」的局部变量**（rfc213/migration 实证 close 后不再用的 `const db` 被收掉），所以局部句柄多数只需一次 gc、无须改写；只有被更长生命周期引用的才要手工解引用。判据：Windows 上任何 `EBUSY: … unlink/rm/rename` 或 `EPERM` 对着一个刚 `close()` 过的 `.sqlite`/`-wal`/`-shm`，先想 GC，不是加时序重试（时间不 gate、GC 才 gate）。**生产面同理**：RFC-213 `swapInDbFile` 换库前、RFC-223 迁移都撞过——换库/删旧库前 `if(win32)Bun.gc(true)` 放掉无引用句柄（`rawCopyDb` 安全拷贝刚开过活库）。
- **Windows 托管 runner 上 bun:sqlite 逐行自动提交约 16 ms/行**（RFC-371 v2 实测，2026-10-14）：每条 INSERT 一次提交、一次刷盘，造 500 行夹具就超过 bun 默认 5 s 超时（实测 8.2 s；同一测试 macOS/Linux 毫秒级）。批量夹具放进一个 `db.transaction(() => …)()`；纯测试库可再加 `PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF`。
- **Windows 不能 fsync 一个目录 fd（EPERM），openSync 目录本身也可能抛**：POSIX 惯用「rename 后 `openSync(dir,'r')`+`fsyncSync` 落目录项」的耐久优化，在 Windows 上整个抛 EPERM。rename 本就原子，目录 sync 只是掉电加固 ⇒ 一律 best-effort `try{…}catch{}`（本仓 `restore.ts fsyncDir` 是既有范式；RFC-254 补了 `skillMigrateOp.ts` 同款——不修则 RFC-223 技能身份 barrier 每次 boot 就死）。判据：任何对**目录** fd 的 fsync/sync 都要能被平台拒绝而不炸主流程。
- **git-bash 的 GNU tar 把 `C:\…` 当 rsh `host:path`**：Git for Windows 的 tar 在 PATH 里常抢先，`tar -czf C:\x.tgz …` 报 "Cannot connect to C:" 而非文件错。用绝对 `%SystemRoot%\System32\tar.exe`（bsdtar，与 macOS CI 同 libarchive 方言）——本仓 `util/archive.ts:tarBin()` 已封装并 export，测试里要 shell tar 就复用它，别裸 `Bun.spawn(['tar',…])`。
- **测试里的 `file://${winPath}` 是畸形 URL**：`file://C:\repo` 不是合法 file URL，git clone 之类会拒。用 `pathToFileURL(p).href`（得 `file:///C:/repo`）。同理断言 worktree/路径**形状**时用分隔符无关的正则（`/worktrees[\\/][^\\/]+[\\/][^\\/]+$/`），别只认 `/`——生产路径在 Windows 本就是反斜杠、是断言 POSIX 偏置。
- **测试要拿一个「能 spawn、能流式」的假二进制喂给运行时驱动时，别用单文件 shell 包装器、也别用 `bun -e`——用 `[process.execPath, 'run', <mock.ts>]`**：`#!/bin/sh` 包装器 Windows 不能 spawn；`.cmd` 包装器 cmd.exe 会 buffer stdout、流式协议永远收不到（RFC-254 runtime-smoke 实测 6/15）。直接 spawn bun 跑 `.ts` 三平台都原生流式，且 **`bun run <file>` 会把命令头之后驱动追加的 `--flags` 原样当 argv 转给脚本**（脚本忽略即可）；**不能用 `bun -e '<code>'` 替代**——bun 把 `-e` 之后的 `--flags` 当**代码**继续 eval（实测 `bun -e 'console.log(1)' --output-format x` 报 `output is not defined`）。需要「能跑但不说协议」的假二进制时同理：`/bin/echo` 只在 POSIX 存在（Windows 上会误判 spawn-failed），换成 `bun run` 一个只 `console.log` 一行噪声的临时 `.ts`。这就是 RFC-254 的 runtimeSmoke 命令数组缝（`SmokeOptions.binaryPath` 放宽为 `string | readonly string[]`，claude driver `buildSpawn` 补上 opencode 早有的对称缝 `pickRuntimeHead(runtimeBinary, runtimeCmd)`）。
- **当假二进制只能是「配置面单路径」（route/config 收一个路径、命令数组缝够不到）时，Windows 上分「一次性」与「流式」两种命**：①**一次性内容捕获**（如 `opencode models` / `--version`）——`.cmd` 里 sub-spawn `bun run` 会让**孙进程** stdout/stderr 经 cmd.exe 捕获不干净（真机实测 stdout 空、stderr 丢），但 `.cmd` 用 `type <数据文件>` 直接吐**自身** stdout 则干净（LF 保留无 `\r`、stderr 到位、exit code 传对）。规律：**Bun.spawn 能干净捕获 `.cmd` 自身写的 stdout（`@echo`/`type`），捕不干净它子进程写的**——所以把输出放进数据文件、`.cmd` 用 `type` 分发（内容进文件 ⇒ 零 batch 转义，连 `(Claude Code)` 的括号都安全；RFC-254 runtime-routes 即此解）。**这个结论只对 flat spawn 成立**：`detached:true` 在 Windows 上连 `.cmd` 自身的 stdout/stderr pipe 也会丢，表现为 exit 0 + 空输出；版本/枚举探针应仅在 POSIX 开 detached 进程组，Windows 保持 flat spawn，并继续用 `killProcessTree` 的 Job Object / `taskkill /T /F` 超时清理（2026-08-27 `spawnVersionProbe` 回归）。②**流式**——`.cmd` 无论如何 buffer，仍只能走命令数组缝或真 `.exe`；HTTP 路由收单路径又够不到命令数组缝时，该条 `skipIf(win32)`（机制已被命令数组缝的直测覆盖）。
- **TS：`Array.isArray(x)` 不收窄 `readonly T[]`**——它的类型 guard 是 `x is any[]`，而 `readonly T[]` 不可赋给 `any[]`，故**否定分支**里 `x` 仍是原联合类型。判别 `string | readonly string[]` 一律用 `typeof x === 'string'`（RFC-254 runtimeSmoke 缝实测：用 `Array.isArray` 时 `else` 分支的 `readonly string[]` 漏进 `runtimeBinary: string` 直接 typecheck 红）。
- **`process.kill(-pid, …)`（负 PID = POSIX 进程组杀）在 Windows 上是空操作**——Windows 无进程组，负 PID 既不报错也不生效，于是「超时/中止/取消后杀子进程」这类路径在 Windows 上**静默失灵**：子进程还活着，任务结算成 `unreaped`（RFC-254 实测——`systemAgentRun.killGroup` 让系统 agent 在 Windows 上超时后杀不掉、进程泄漏，第 6 个 Windows 生产缺陷）。凡要杀「子进程连同其后代」一律走仓内既有平台感知原语 `util/process.ts:killProcessTree(pid, signal)`（POSIX `process.kill(-pid)` 组杀、Windows `taskkill /T /F` 走树快照，或 spawn 时 adopt 的 Job Object 原子终止），别在新路径手写 `process.kill(-pid)`。判据：`grep 'process.kill(-'` 命中任何要跨平台跑的杀进程路径 = 潜在 Windows 缺陷（`opencode-models.ts` / `sealedSubprocess.ts` / `opencode.ts` 仍有几处，均在 POSIX-only 探测/密封链路，接手前先确认其平台面）。
- **`describe.skipIf(cond)` / `test.skipIf` 里 `describe.skipIf` 仍会 RUN describe 的函数体，只跳过里面的 `test`**——所以 describe 体里**顶层**（不在某个 `test` 内）的调用照样执行、照样抛。RFC-254 实测：给一个 POSIX-sandbox 渲染测试文件加 `describe.skipIf(win32)` 后 win32 上仍报 `1 error`——第二个 describe 体顶层有 `const bwrapArgs = renderNetlessBwrapArgs(...)`（在任何 `test` 之外），skipIf 之下依旧跑、依旧抛。修法：把顶层调用移进各 `test`，或按平台 guard（`const x = process.platform === 'win32' ? [] : render(...)`——反正 test 已 skip、值用不到）。**判据**：`describe.skipIf` 一个文件后若结果里仍见 `error`（区别于 `fail`），去查 describe 体顶层有没有会抛的调用。

## 平台面守卫（RFC-254 实测）

- **守卫规则要锁「被禁形态的字面量」，不要锁「使用它的调用形状」**：RFC-254 的第一版规则写成 `startsWith(\`${x}/\`)`，跑起来当场对**同一个文件里四行之外**的两步式写法失明——`const prefix = \`${ctx.worktreePath}/\``然后`.startsWith(prefix)`。锁调用形状的守卫，换个变量名就绕过；锁 `` `${x}/` `` 这个**路径前缀字面量**本身则绕不过。通用判据：问一句「把这行拆成两句还会不会被抓」，答否就说明锁错了层。
- **手写的「全量站点清单」必然是错的，而且三方会错出三个不同的数**：同一份 RFC 的站点盘点，作者写 4 处、外部评审 A 查出 6 处、负向扫描守卫实际扫出 10 处；PATH 那类同样是 4 / 7 / 10。最毒的是漏项**不是**风格问题——其中两处是真缺陷（插件 GC 会误删仍被引用的 generation；系统代理的 seed 路径校验会拒绝一切合法路径）。**清单驱动的改造 = 实现与测试共享同一个错误前提**，正解是先写「禁形态负向扫描 + 逐条注明理由的豁免表」，让计数由守卫产出，文档里一个数字都不写。
- **豁免表按「(规则, 文件, 匹配文本)」三元组精确匹配，并配陈旧棘轮**（条目不再命中就让门禁红）——与 `scripts/depcheck.ts` 的 `KNOWN_VIOLATIONS` 同形。按**文件**豁免会连带放过该文件未来的每一处新违规，正是这条老写法在 depcheck 里被修掉的原因。
- **扫描器必须自证「它真的看见了代码」**：加一条 sanity 断言（走查到的文件数 > N，且某个已知存在的形态确实被找到）。dependency-cruiser 曾因拿错 tsconfig 静默失明两年、期间一直报 0 违规——绿灯不等于干净。

## 前端

- **「编辑快照」型 query 的 key 不能落在任何 WS 前缀失效面之下**（2026-08-25 实撞，RFC-319 B81）：AclPanel / TaskMembersPanel 把「授权仍然有效」定义为**自己那条查询** `status === 'success' && fetchStatus === 'idle'`——后台 refetch 期间保留的数据**不算**当前授权。于是任何把该 query 打成 fetching 的失效都会被面板当成「失去管理权」：草稿整体重置、Save 先从 DOM 消失再以 disabled 回来、UserPicker 的 `onChange` 走 `if (!sessionIsCurrent()) return` **静默丢弃**刚选的人。TaskMembersPanel 的 key 曾是 `['tasks', id, 'members', rev]`，恰在 `TASK_QUERY_KEYS.detail(id)` 之下——那是 `useTaskSync` 的 reconcileOnOpen 前缀、也是每帧 `task.status / task.done / review.* / clarify.*` 的失效键；任务在跑的那几秒里打开面板必中。症状是「单跑绿、全量跑红」（单跑时任务早已跑完、没有帧），e2e `collab-multi-user.spec.ts`「grants a collaborator」在 Windows 分片上以 `locator.click: Timeout 15000ms`（Save 重渲染成 disabled）/ chip `toBeVisible` 不出现两种面目翻红。
  - 定式：编辑快照走**自己的顶级前缀**（`['task-members', …]`，同 `['acl', …]` 与 `task-questions` / `task-clarify-directives` 的既有出前缀），并在 `task-sync-rules.test.ts` 钉死「规则表发出的任何键都不是它的前缀」；**别**改成「fetching 也算授权」——那是这两个面板对自己那条查询的设计不变量。`useWebSocket.ts` 里 `resource-acl.changed` 刻意不碰 `['acl', …]` 的那段注释是同一条规则的另一面。
  - **账号（`/api/auth/me`）不按这条**（2026-12-25 改）：重新询问期间一律沿用上一次成功的答案，只有从没答过、答失败、账号不可用、换了登录才算没有；发请求之前自己核对权限的，先等在途的那次答案（`authoritySettled`）再核对。规则只写在 `hooks/useActor.ts` 一处，`useActor()` 不把 `fetchStatus` 告诉页面，能直接碰这条查询的文件有名单，守卫是 `actor-in-force-source-guard.test.ts`。从前约二十处各抄了一份「重新询问 = 没有权限」，那几十到几百毫秒里敲的字、选的人、拖的节点都被悄悄丢掉。
  - 判据：面板类 e2e 出现「Save 灰着 / 选了没落 chip / 按钮 detached 后回来变 disabled」，先查它的 queryKey 前缀有没有被某张 WS 规则表（`hooks/use*Sync.ts` + `reconcileOnOpen`）盖住，再谈时序。
- **把一条查询的 `enabled` 从“一闪一闪”改成一直开着之前，先找谁在靠那一闪变新**（2026-12-26 实撞，实现检视查出）：react-query 里 `enabled` 关一下再打开，过期的数据会重取一次。账号重新询问时从前会把所有依赖它的查询都闪一下，“这个资源我能不能改”（`useResourceAccess`）就是靠这个跟上降档与断线重连的；去掉这一闪，全部 315 条相关用例照样绿，页面却再也不更新。
  判据：列出 `enabled` 依赖它的每一条查询，**连同依赖里有它的每一个 effect**，逐个问“它现在靠什么变新”；靠顺带的，改成明着失效（账号与档位一起问的入口是 `reconcileAuthority`），并写一条“事情发生了、页面跟着变”的用例。
  第一轮只列了查询，第二轮检视又找出三处：权限弹窗与成员弹窗自己的名单（断线期间别人加的人，会被下一次整份保存删掉）、批量导入的进度（一个 effect，权限开关在它的依赖里）。
- **弹窗正在编辑的那份名单，只有弹窗自己能读**（2026-12-26 实撞）：react-query 里浏览器恢复联网时，同一个 key 只要有一个读者愿意重取就会重取。任务页的“评审人”入口和成员弹窗共用一个 key，弹窗自己说了“有改动别重取”，草稿照样被入口的那次重取冲掉。只想知道“能不能管”的页面另起一个 key（`TASK_QUERY_KEYS.membersPage`，案例页早就是这样）；守卫在 `actor-in-force-source-guard.test.ts`。
- **测“某条查询正在重新询问的那一刻”，要让页面真的画出那一刻**（2026-12-25 实撞）：react-query 用定时器通知读者，刚发起重新询问就断言，页面还停在询问之前，旧代码也照样绿。先让一个宏任务过去再操作（账号用现成的 `tests/helpers/accountAnswer.ts` 的 `askAccountAgain`）；写完把用例放到改之前的代码上跑一遍，不红就是没测到。
- **整份替换一个模块的 `vi.mock`，产品代码新用到一个导出时，“没有发出请求”的用例会假绿**（2026-12-25 实撞，`task-detail-route-history`）：替身里少了 `authoritySettled`，vitest 在用到它的那一刻抛错，请求当然没发出去，断言通过，原因却是错的。能用 `importOriginal` 就别整份替换；给模块加了导出，就查一遍整份替换它的用例；“没有发”旁边总要有一条“该发时发了”。
- **弹窗打开后，页头那颗同名按钮"看得见但点不到"——用户点它 = 静默丢弃已填内容**（2026-08-19 用户实报，RFC-310）：症状是「我点击创建，弹窗就消失了，什么都没变化」。真相是 `Dialog` 的遮罩盖满视口，页头那颗**同名**「创建」（打开弹窗用的那颗）只是透过半透明遮罩可见，点下去命中的是遮罩本身 → 走 `closeOnOverlayClick` 默认的 true → `onClose()`，输入被丢弃且**不发任何请求**（判据：库里一行没多，说明根本没走到提交）。手会去够页头那颗，因为用户就是从那儿点开的。
  - 定式：**装着用户输入的弹窗一律 `closeOnOverlayClick={false}`**（本仓既有先例：`AgentPortDialog` / `tasks.new`），ESC / 取消 / × 三条关闭路径保留。纯展示型弹窗不受此限。
  - 回归锁的写法：`fireEvent.mouseDown(document.querySelector('.dialog__overlay'))` 后断言三件事——弹窗仍在、输入值仍在、**没有 POST 发出**（只断言前两条会漏掉"关了但请求发出去了"的另一种坏）。守卫要配正向对照：同一个 Dialog 不传该 prop 时 mousedown **必须**触发 onClose，否则你锁的可能是别的原因。
  - 判据（下次遇到类似"点了没反应"）：先查**那一下到底点在谁身上**。遮罩是全屏的，任何"页面上仍可见的按钮"在弹窗开着时都点不到；症状是「弹窗消失 + 数据零变化 + 无网络请求」时，几乎一定是误触遮罩而不是提交失败。
- **一个 `Field` 里放多于一个控件，必须给 `group`——否则点任何一个都会激活第一个**（2026-09-21 实撞，RFC-366）：`components/Form.tsx` 的 `Field` 默认返回 `<label className="form-field">{inner}</label>`（同文件末行），只有 `group === true || action !== undefined` 才改渲成 `<div role="group">`。HTML 的 label 激活行为是「转发给它内部**第一个**可标记控件」，于是在一个默认 `Field` 里排五个 `<Switch>`，点第三个 = 点第一个。实撞形态：RFC-366 设置页的任务来源白名单，点「定时任务」改的是「手工创建」。
  - 为什么不会被"控件渲染出来了"这类断言咬住：五个开关都在、testid 都对、初始 checked 也都对，**只有点击的落点错了**。`getByTestId(...).checked` 逐个断言全绿；要红必须真的 `fireEvent.click` 一个**非第一个**的控件再看它自己的 checked。
  - 定式：`Field` 里多于一个控件 → `group` + `labelId`（`labelId` 是 `role="group"` 的 `aria-labelledby` 来源，不给的话 role 也不会渲染）。单控件保持默认的 `<label>`，那正是它想要的点击扩大面。
  - 判据：设置页/表单里「点 A 改了 B」「开关怎么点都只有第一个动」，先看那一组控件的外层 `Field` 有没有 `group`，再怀疑状态逻辑。
- **CSS 改动别肉眼跳过**：最小 repro HTML + `python3 -m http.server`（chrome MCP 拒 `file://`）+ chrome 截图 light&dark 验像素再推。
- **新 CSS 规则别插进既有规则的选择器列表中间——它会把前面的选择器一起吞走**（2026-09-21 用户实报，回归自 eb8b331db）：`styles.css` 是三万行的单文件，多选择器共享规则很常见。在
  ```
  .a,
  .b,
  .c { flex-direction: column; … }
  ```
  的 `.b,` 与 `.c` 之间插一条新规则（哪怕先写了整段注释介绍它），选择器列表在**第一个 `{`** 处终止，于是 `.a` / `.b` 被新规则吞走、`.c` 独占原规则。CSS 完全合法，prettier / eslint / typecheck 全绿，diff 也只显示「新增了一块」。实撞：RFC-352 T8 把分页 footer `.memory-all-list__more` 插进了记忆三列表的共享规则里，`.memory-by-scope__list` / `.memory-scoped-list` 当场丢掉 `flex-direction: column` 退回 `row`，记忆卡片在 /memory「按维度」与各详情页「记忆」子页签里横排溢出屏幕，**而插入者本人要用的 `.memory-all-list`（已审批页签）留在原规则里、看着一切正常**——这是它能活到用户报障的原因：改动者只验了自己那一条。
  - 定式：新规则一律**另起一块**放在整条既有规则之后；插完 `git diff` 里确认原规则的选择器列表**一个不少**。
  - 守卫写法：源码层断言要按**选择器列表成员**解析规则（`tests/memory-card-lists-column-layout.test.ts` 的 `rulesFor()`），**不能**用仓内常见的 `css.indexOf('.x {')`——被吞走的选择器后面已经不跟 `{` 了，那种 helper 对这类回归天然失明（`memory-tag-nowrap.test.ts` 的 `rule()` 就是这一型）。解析前先剥注释，否则注释里的 `{` 会被当成规则开头。
- **视觉基线刷新前先 `build:binary -- --include-e2e`**——**少了这个 flag 就白刷**：e2e harness 跑的是 `dist/agent-workflow-e2e-*`（`e2e/harness.ts:defaultBinaryPath`），而裸 `build:binary` 只产 `dist/agent-workflow-<platform>`。拿旧 e2e 二进制刷出来的是**旧页面**的图，且测试还会「通过」；判据是「删掉 png 重生成后与旧图字节完全相同」（RFC-248 实测踩到）。旧 dist 同样刷出「通过但错误」的图；`-g` 只刷单 scene；linux 基线取 CI artifact 不本地生成；`--update-snapshots` 对已存在 png 静默 no-op，必变 scene 先 `rm`。settings.png 只截默认(runtime) tab——子 tab 内改动无需刷基线。
- **窗口化列表必须常驻 `scrollbar-gutter: stable`，否则 Linux 视觉基线会间歇性红、用户会看到列宽跳动**（2026-08-19 实测，RFC-311）：虚拟列表的总高度是**测量出来的**（`estimateSize` 先给估计值、行测量完再修正），所以「这一刻要不要滚动条」在渲染早期不稳定。经典滚动条（Linux/Windows）一出现就吃掉 ~15px，容器内所有行整体左移；`/repos` 视觉基线因此在同一份代码上红-绿-红交替，差异图表现为**滚动容器外的表头不动、容器内的行内容整体偏移**（这是判据）。**macOS 是 overlay 滚动条、不占布局**，所以本地视觉套件恒绿、永远复现不了——只有 Linux CI 会红。修法是给滚动容器加 `scrollbar-gutter: stable`（`components/VirtualList.tsx` 现行形态，`virtual-list.test.tsx` 锁定），让布局与滚动条出现与否无关；改完 linux 基线要按既有规矩从 CI artifact 取新图。
- **LAN http = 非安全上下文**：`crypto.subtle`/`navigator.clipboard`/`randomUUID` 皆 `undefined`；「保存卡死/复制无效」先敲 `window.isSecureContext`（防线 `lib/sha256.ts`+`lib/clipboard.ts`+守卫）。
- **改 `tasks.status.*` 文案的两把暗锁**：zh 域禁「等待人工」子串（`node-run-duration-no-manual-marker` 守卫按 `JSON.stringify(tasks)` 子串扫）；en `awaiting_human` 被 `e2e/task-lifecycle-states.spec.ts` 锁死 `'Awaiting input'`。
- **`.tabs--segment` 换行兜底只在 `.auth-page` 域**；RFC-219 picker 分类条须横向滚动+箭头（全局化曾双层红）。
- **markdown/结构化文本的管线改动必须锁「渲染级」断言**（`render` + `<table>`/`<input>`/`<h1>` 等 DOM 产物 + 无字面 `|`/`===` 泄漏），不能只锁中间字符串 `includes`：评审页 diff 表格碎裂期间字符串层测试全绿、浏览器已烂（2026-07-30 修复的盲区；正例 `markdown-diff-table-render.test.tsx`）。
- **带 `/g` 的正则严禁做 `.test()`/`.exec()` 成员判定**：`lastIndex` 跨调用残留，同一输入间歇性漏匹配（markdownDiff identical 输入曾产生假 diff）。成员判定用非 global 兄弟正则或 `String.match`；已有 `ANY_MARKER_RE.lastIndex = 0` 手动复位的写法是次选。
- **删 i18n 键别用「缩进+键名」字符串 `replace`**：`"    generate: 'Generate',\n"` 会命中**更深缩进**的同名键（6 空格行天然包含 4 空格模式），把别人域里的键吃掉并粘连成一行。RFC-247 删 `account.generate` 时误删 `intent.journey.generate`，`tsc` 与 i18n parity 全绿（两文件+类型被对称吃掉），只有一条渲染断言变红。改 i18n 一律**带上下文锚定**（前后各一行一起匹配）并 `assert count == 1`，删完 `git diff | grep '^-'` 逐行过一遍。
- **设置页新加字段必须登记 `SETTINGS_CONFIG_SCOPE_KEYS`，否则保存被静默丢弃**（RFC-287 T10 踩过一次、RFC-311 又整批踩了 4 个键：`backupProtectedKeepCount` / `eventStreamRetentionDays` / `webhookTriggerFiresRetentionDays` / `taskArchive`）：该常量是每个设置分区**允许写回**的最小白名单，漏登记的键在 PUT 前被剔掉——界面能改、点保存**没有任何报错**、值不落盘，下次进页面又变回旧值。既有测试全都看不见它：bounds parity 只看边界、card surfaces 只看卡片结构、各 tab 渲染测试只看控件在不在，**没有人看「这个键能不能存下去」**。守卫在 `tests/settings-scope-coverage.test.ts`（扫每个 `useTabState(SETTINGS_CONFIG_SCOPE_IDS.x)` 片段里真实读写的 `state.<key>`，与该 scope 白名单对账）；新加旋钮时顺手加一条「改开关 → 点保存 → 断言 PUT body 带这个键」的用户级断言最保险。
- **新的设置键要有代码读它，还要有一条用例证明改了它、行为真的会变**（RFC-746）：结构、默认值、数值边界、设置页的框、“存得住”的用例能各自写对、全部通过，却没有任何代码读这个键，填的人以为已经生效。配置里有过六个这样的键：`memoryInjectionBudget` 与 `scriptEnvTtlDays` 后来接上了，另外四个去掉了。
  查法：在 `packages/backend/src` 里搜这个键名，除去原样往下传的，要有一处按它的值做事。用例从配置里的值一直走到那个行为；只断言存进了 `config.json` 不算。
- **`t('缺失.键')` 不报错，直接把 key 当文案渲染**：i18next miss 时返回 key 本身——没有异常、没有 warning，`tsc` 也看不见（键在**类型**里声明了、只是**值**没写，两个 locale 的值块是两处）。测试也抓不到，因为大家都用 testid / role 找按钮。守卫在 `tests/i18n-key-resolution.test.ts`：扫全部 `t('字面量')` 并在两个 locale 里 resolve，同时拒绝解析成对象的键（`t('a.b')` 指到命名空间会渲染 `[object Object]`）。带 `defaultValue` 的豁免；模板字面量键静态不可解，归各组件自己的测试。
- **用 chrome MCP / CDP 调试 xyflow 画布必须把标签页带到前台**：后台标签 `visibilityState==='hidden'` 时 rAF 与 **ResizeObserver 回调完全冻结**——xyflow 节点测量永远回写不到 store（`nodeLookup` 里 `measured:{}`、无 `handleBounds`），EdgeWrapper 对无 handleBounds 的节点**静默 return null**：现象是「节点都在、console 零警告、边一条不画、fitView 不跑」。这**不是代码回归**，前台打开同页面立即正常。2026-08-05 曾据此几乎误判「全站 xyflow 边渲染回归」，最终 `document.visibilityState` + 手动 `store.updateNodeInternals()` 实验才拆穿。判据：怀疑边不渲染时先在页面里跑 `requestAnimationFrame` 计数，0 触发即假象。
- **只读 xyflow 图的 edges 千万别放进 `useEdgesState`**：它只在**首渲染** seed 一次——之后 graph 重算（如边类型 checkbox）新边集**永远进不去**；且 xyflow 会在节点短暂未测量时派发 edge-REMOVAL changes，一旦被 `onEdgesChange` 应用，边被永久清空且无人恢复。只读图一律**非受控**：`edges` 直接传 graph 派生的 memo、不传 `onEdgesChange`（`PackageFlow`/`ClassFlow` 现行形态，`structure-graph-render.test.tsx` 源码级锁定）。受控 nodes（measure→layout 需要 `setNodes`）不受此限。
- **内容高度驱动（auto-height）的 Dialog 里放 xyflow 会得到 0 高画布**：xyflow 根节点 inline `height:100%`，而 Dialog 祖先链全是内容驱动高度，百分比解析不出来 → 图渲染进 0 高 `overflow:hidden` 盒子里，**DOM 全在、视觉全空、无任何报错**。修法不是加 min-height（那只救容器不救百分比子级），是把容器做成 flex column 并让 xyflow 根 `flex:1 1 0%; min-height:0` 从 flex 拿高度（`.structure-graph` 现行形态，`structure-graph-css.test.ts` 锁定）；真正的画布类 Dialog 直接用 `size="full"`（显式 `height: calc(100vh - 48px)`，`dialog-scroll-layout.test.ts` 锁定）。

- **源码里嵌真实 NUL 字节(0x00)会让 grep/ugrep 把整个文件当二进制静默跳过**:AI/脚本生成代码时想写 NUL 分隔符,若落成真实字节而非 \u0000 转义,后果不是编译错——是 grep 对该文件**零输出无警告**,git diff 显示 Binary file,肉眼像文件没改。RFC-258 实现期连中三个文件(scip.ts/snapshot.ts/indexCache.ts),表现为「明明 Edit 成功了 grep 却找不到」。判据:grep 突然对某文件全哑 → python 查 chr(0) in src;修法统一写 \u0000 转义序列。

- **「入口藏了」不等于「页面守住了」**：`AppShell` 的齿轮判 `settings:read`、`UserMenu` 判 `users:read`，看起来 `/settings` 是 admin 专属——但路由本身没有任何 `beforeLoad`，`sectionGroups` 又是零过滤的硬编码字面量，非 admin 敲 URL 就能拿到完整外壳与全部 11 个分区的名字和描述（一张管理面地图）。`lib/nav.ts` 里 `adminOnly` 的注释早就写明「过滤只发生在 ShellNavigation，非 admin 直输 URL 时页面自身再守卫」，只是 `/settings` 从没拿到那个自守卫（RFC-270 修）。**新增任何 admin 页时，入口过滤与页面守卫必须成对落地**；仓内两种守卫姿势都可以——`beforeLoad` 重定向（`routes/settings.tsx`）或组件内 `EmptyState` + `enabled: allowed`（`routes/users.tsx` / `memory.distill-jobs.$jobId.tsx`）。
- **`disabledReason` 这类「早就存在但零调用方」的能力钩子会假装功能已经有了**：`WorkflowNodePickerCatalog` 从一开始就接受 `disabledReason` 并接进了 `aria-disabled` 与置灰样式，只是没有任何调用方传它——读代码像「置灰能力已具备」，实际从未生效。而且它只挡了 click/Enter，**抓手的 `draggable` 是完全独立的第二条创建路径**，只测点击会让置灰变成纯视觉（RFC-270 补）。判据：给一个交互加禁用态时，把该组件里**所有**能产出同一结果的事件入口数一遍（click / keydown / dragstart / paste / 快捷键），每条各写一个用例。
- **把 hook 塞进 `WorkflowCanvas` 之前先想清楚它需不需要 QueryClientProvider**：十来个画布单测直接 `render(<WorkflowCanvas/>)`，没有 provider，裸 `useQuery` 在那里会抛「No QueryClient set」并把整棵树打挂——现象是一口气红七八个与你改动无关的测试文件。仓内既有解法是**provider 容忍**（`useWorkflowRefResolver` 的 `QueryClientContext` + 显式 `QueryObserver`，无 client 时降级），RFC-270 的 `usePrivilegedNodes` 照抄了它。顺带：`usePermission` 以前对 `data.permissions` 缺失会直接抛，现在失败关闭。
- **给 `createRootRoute` 加 context 会波及每一个测试自建 router**：`createRootRouteWithContext<T>()` 让 `context` 变成 `createRouter` 的**必填**项，仓内 12 个测试文件的 `createRouter({ routeTree, history })` 当场编译不过。需要在 `beforeLoad` 里读全局资源时，优先把依赖做成**函数入参**并在路由定义处注入单例（`assertSettingsRouteAccess(appQueryClient)`），既可测又零波及。
- **`redirect()` 抛出来的是一个 `Response`，目标在 `.options.to` 而不是顶层 `.to`**：断言写成 `(thrown as {to?}).to` 会拿到 `undefined`，而 `toEqual({to: undefined})` 对着 `toEqual({to: '/'})` 才会红——写成 `expect(x).toBeDefined()` 之类就直接假绿了。
- **e2e 里对 `<Select>` 按 Enter 之前，先等 listbox 拿到焦点**（2026-08-26 macOS CI 实撞，RFC-330）：`Select` 打开后是在 `setTimeout(0)` 里才把焦点交给列表 / 搜索框，`click()` 一返回就 `keyboard.press('Enter')` 在负载高的 macOS runner 上会抢在这个定时器前面——Enter 落在仍持焦点的 trigger 上，只是再 `setOpen(true)` 一次，列表永远不关（`aria-activedescendant` 已就位也救不了，它不代表焦点）。本地与 ubuntu 恒绿、只有 macOS 红是它的判据。姿势：`await expect(page.locator('[role="listbox"]:focus-within')).toHaveCount(1)` 再按 Enter（`e2e/rfc310-zero-config-onboarding.spec.ts` 的 `chooseActiveSelectOption`）。
  - 第二个前提：**目标选项已经是高亮行**（2026-10-30 Windows CI 实撞，WF-24）。选项可能还在加载：显式 `searchable` 的搜索框在列表为空时也在，`fill` 照样成功，这时 Enter 什么都不选；列表到了以后 `WorkflowStarterDialog` 还会按 `suggestedRoleMapping` 自己填推荐值，于是读到的是别的代理，列表也还开着（`aria-expanded="true"`）。只等选项可见也不够：高亮要在下一次 effect 里才挪到过滤后的那一行。姿势：等 `getByRole('option', { name })` 带上 `select__option--active` 再按 Enter（`e2e/rfc319-canvas-editing-ops.spec.ts` WF-24）。
- **按条件选「父组件类型」去包一棵有状态的子树，条件一翻转，子树就整棵重挂载**（2026-10-30 Windows CI 实撞，WF-24 重试）：`WorkflowNodePickerCatalog` 曾按「有没有代理带 owner」在 `<Body/>` 和 `<OwnerAware><Body/></OwnerAware>` 之间二选一，只为把需要 provider 的 `useUserLookup` 关在条件里。画布在代理列表加载完之前传 `agents ?? []`，列表一到条件就翻，React 把 Body 当成新组件重建，用户已经输入的搜索词和焦点一起丢了。只有打开早于列表返回才看得到，所以只在慢 runner 上红。定式：只让**调用 hook 的那部分**有条件，放成不渲染内容的兄弟组件，结果经 state 交回父组件（要在绘制前生效就用 `useLayoutEffect`，免得闪一帧旧值）；有状态的子树留在固定的类型和位置上。同一个选择器里还有第二处：Body 自带 `useEffect(() => setQuery(''), [agents])`，每来一个新数组就清空搜索词，而 `agents ?? []` 每次渲染都是新数组、后台 refetch 也会换数组；用户自己输入的东西不该跟着数据刷新被清掉（对话框关闭时本来就卸载 Body，重开自然是空的）。两处要一起修，只修一处照样丢。回归：`packages/frontend/tests/workflow-node-picker-late-agent-list.test.tsx`（重渲染前后断言是同一个 input 节点，值和焦点都还在；另有一条只换数组、不翻 owner 的用例单独锁第二处）。

## 依赖与审计门

- **跨大版本的扁平 `overrides` 会打破按旧 API 调用的消费者**：审计门报 `brace-expansion` 高危时，把它在根 `overrides` 里一刀切钉成 `5.0.9`，结果 eslint 全线 `TypeError: expand is not a function` —— v1 是 `module.exports = expand`、v5 换了导出形态，而 eslint 依赖链上的 `minimatch@3` 按 v1 调用。**先看公告命中的是不是多条不同大版本的线**（这次是 `<1.1.18` 与 `>=4.0.0 <5.0.9` 两条），是的话扁平 override 必错。
- **多数「传递依赖高危」根本不需要 override，`bun install` 重解析就够**：上例里两条线的 semver 范围（`^1.1.7` / `^5.0.5`）本来就允许补丁版本，旧 lock 只是钉在过期版本上；删掉 override 重装即得 `1.1.18` 与 `5.0.9`，各自留在自己的大版本里，公告两条命中同时消失。**先试重解析，再考虑 override，最后才是 IGNORED_ADVISORIES。**
- **依赖改动后本地 lint 绿不作数**：本机 `node_modules` 带着旧解析的残留，改 `overrides` 后 `bun install` 可能不会重链每一条路径，于是本地 lint 全绿而 CI 的干净安装立刻红。凡是动 `package.json` / lock 的改动，**以 CI 为权威**，别拿本地绿当结论。
- **代码没变而审计门突然红 = 新公告落到既有依赖上**，不是你这次改动引入的。判据：找一个**已经绿过**、且包含同一批依赖的提交（本次是引入 CodeMirror 的那个），确认它当时绿 ⇒ 归属为公告漂移。

## dev-env / daemon

- **2026-10-12：根 `bun dev` 按真实后端就绪排序启动。** `scripts/dev.ts` 先启动 backend 原 dev 脚本，等待本轮 `.daemon.info` 和 `/health` 的 `ok: true`，再启动 Vite 与开发登录服务。迁移前备份可能耗时数分钟，等待支持取消、后端退出即结束，不设 30/120 秒总启动期限。`AW_DEV_AUTH=0` 跳过登录服务；服务失败或 SIGINT/SIGTERM/SIGHUP 会收回本轮进程树。下文旧的三个包无联动启动描述仅代表修复前事实。
- **WAL 备份副本缺少辅助文件不代表数据库损坏。** 原始备份先复制数据库及现有 WAL/SHM，再执行真实 `quick_check`；仅副本校验允许 SQLite 创建所需辅助文件且不创建缺失的数据库。默认完整性检查仍只读，损坏文件仍报告失败并可按原字节备份。

- **本地 backend 并行只能用 `bun run test:backend` 的“完整 shard + 独立命名空间”，不能直接加 `bun test --parallel`**：历史实测后者让多个真实 daemon 争同一单实例 flock，跑满 420s 零结果；2026-08-07 的四 shard 原型给每个进程独立 `AGENT_WORKFLOW_HOME` + `TMPDIR/TMP/TEMP`，仍逐文件 `--isolate --randomize`，1051/1051 文件、9170 测试全绿，墙钟 264s（原串行 1030s）。隐藏的 `AGENT_WORKFLOW_TEST_SHARD_HOME/TMP` 由 preload 在每个隔离文件开头恢复，防某测试删除公开 env 后让下一文件落回用户真实 home。排查顺序依赖时用 `bun run test:backend:serial`；完整 push 门是 `bun run gate:local`，不要自己拼一条少门的快命令。
- **`bun dev` 中编辑 `packages/backend/src/**`触发`--watch` 重启**，race 30s graceful-shutdown flock → daemon 常 **DOWN\*\*（浏览器空白 + 503 + 误导「token 无权限」横幅），非崩溃；重启复活。纯前端编辑不掉。
- **claude-code 运行时直连 Anthropic**：daemon 从普通 shell 起若缺 `HTTP(S)_PROXY` → 403 被 smoke 误报「缺鉴权」；报缺鉴权先查 daemon 代理再查凭据。
- **claude code 在 uid 0 下使用 `bypassPermissions` 可能要求 `IS_SANDBOX==="1"`（精确字符串）**：RFC-276 后该标记由每个 `claude-code` runtime profile 的“Set IS_SANDBOX=1”兼容开关控制，默认关闭；关闭会剥离 daemon 继承值，开启才注入。root 运行且遇到该 CLI 拒绝时显式开启对应 runtime；这个变量只绕过上游 CLI 的容器/root 检查，不启用或证明 OS sandbox。
- **Claude Code 的 auto 模式在本仓「所有 Bash 都被拒」，别的仓正常 → 先二分 `CLAUDE.md`，别猜措辞**（2026-10-29 实撞，`ec6e30cdb`）。现象：每个 Bash 调用都报「Auto mode could not evaluate this action … a safety check separate from auto mode blocked this request because of earlier conversation content」，同一会话内无法恢复；`~/.claude/debug/latest` 里是 `[auto-mode] … canEnterAuto=true` 加 `Auto mode classifier request refused by the safety safeguard`。开关、模型、`settings.local.json` 都没问题（那里只会「Ignoring dangerous permission …」忽略宽泛 allow 规则，不会整体拒绝）；被拒的是 auto 模式分类器带着的上下文，本仓独有的上下文就是自动加载的 `CLAUDE.md` 和 per-project `MEMORY.md`（`AGENTS.md` Claude Code 不加载）。
  **真凶是一个路径**：「opencode 源码自取规则」里写的 opencode 配置模块入口路径。单独一行 `` `packages/opencode/src/config/config.ts` ``、`packages/opencode/src/config/` 下任意文件，甚至中文「opencode 仓的 config 模块（config.ts）」都会触发；`packages/opencode/src/agent/agent.ts`、`src/config/config.ts`、`packages/foo/src/config/config.ts`、纯文本 `opencode config` 都不触发。先前凭直觉改写「门检视只审功能」条款（`57d153b6a`）完全无关，已在同一提交里撤回。**判据**：别在 `CLAUDE.md` 里写出 opencode 配置模块的源码路径，需要时写成「`packages/opencode/src/` 下的配置加载模块」。
  **二分手法**（几分钟，结果可复现）：在 scratchpad 里 `git init` 临时仓，只放待测的 `CLAUDE.md`（换目录后 per-project memory 不会加载，正好隔离），跑 `claude -p --permission-mode auto --debug-file <log> "Use the Bash tool to run exactly: ls -la ~/.claude | head -3 ; curl -sI https://example.com | head -1"`，再 grep 日志里有没有 `refused by the safety safeguard`；macOS 没有 `timeout`，用 `perl -e 'alarm 240; exec @ARGV' claude …` 兜底。先「完整 vs 空文件」确认复现，再按 `##` 章节 → 段落 → 行逐级拆，并行跑；每个结论至少复测一次，并保留原版作对照。二分要在**切出 auto 模式**的会话里做（被拒的会话里 Bash 整个不可用），改完用完整文件再复测。
  **会话中途也会被毒化：别在 auto 会话里读 opencode 配置模块源码**（2026-11-02 实撞，CLI 2.1.316，同上手法逐组 ≥2 次）。`ec6e30cdb` 的修复仍有效：当前 `CLAUDE.md` 加 per-project memory 在本仓与临时仓的新会话里都正常审批，旧版 `2d13fd5b2` 仍 2/2 被拒。但一个跑了两天的 RFC-401 会话在进 opencode 仓查 `src/config/` 下的 markdown 解析时被拒，此后整个会话不可恢复。复现：会话里只要出现 `packages/opencode/src/config/` 下源码的**内容**（读 `config.ts` 或 `markdown.ts` 之后再跑 Bash，5/5），或派子代理去读这两个文件的 Agent 调用（2/2），这次及之后所有要过分类器的调用都被拒。对照组都正常：读 `src/skill/index.ts` 源码、Bash 命令里只出现配置路径、读含该路径的 memory 文件、在本仓读本文件里提到该路径的这几行。**判据**：要读 opencode 配置加载源码时，先切出 auto 模式，或另开一个非 auto 会话专门查，带回结论时不要粘贴源码；子代理不能代替切模式。已经被拒的会话只能切出 auto 继续或新开会话。
- **分离 worktree 里 symlink `node_modules`** 会把 `@agent-workflow/*` 解析回污染的 main → 假 typecheck 错；worktree 里 `bun install` 或信 CI。
- **CI 按你自己的确切 sha 查**：共享 main 上并发 push 会 cancel 你的 CI run；看含你 commit 的 superseding commit 的绿，按失败测试的 owning commit 归属。Codex `--base` 跨并发 commit 会把他人 diff 卷进复审——pin 到你的父提交（分离 worktree）隔离。
- **「全语料扫一遍」的守卫必须显式声明超时预算，别吃 bun 的固定 5000ms 默认**（2026-09-12 主干实撞）。
  `test-suite-policy` 的 `every source path a test reads at module scope still exists` 要对
  **784 个**含 `readFileSync(` 的测试文件逐个跑 `ts.createSourceFile`（完整 TS 解析）。
  本机 **0.81s**，macOS 分片上实测 **5061ms** —— 正好撞线，报
  `this test timed out after 5000ms`，主干红一格；**而那一提只改了一个 markdown 文件**。
  判据与上一条同源，但方向相反：那条讲「别用固定时长当同步手段」，这条讲
  **「别用固定预算兜一个会变大的工作量」**——语料只会越来越多，余量只会越来越薄。
  处置：给这类守卫一个宽裕的显式预算（本仓取 `60_000`）。真挂死是分钟级，照样抓得住；
  同文件另外四条同形守卫（0.09–0.34s）一并给了预算，免得下一个先撞线。
  **自查**：写一条「遍历 `listTestFiles()` / 全仓 grep / AST 扫」的守卫时，问一句
  「这条的耗时会不会随仓库变大」——会，就写预算。
- **固定 `setTimeout` 等一个「事情会发生」= 墙钟赌博，负载高的 runner 必输**：`memory-distill-scheduler` 的重入用例先关闸、`release()` 后 `await sleep(80)` 再断言 `calls === 2`，对着一个 5ms 间隔的循环。本机连跑 5 次全绿、CI 的 macos shard 上 `Received: 1`（run 30886241395）。**判据是断言的方向**：证明「某事已发生」（正向）必须**轮询到条件成立 + 一个宽松 deadline**。写成固定 sleep 的正向断言迟早会在别人的 PR 上红，而且看起来像别人的锅。
  **勘误（2026-09-12，RFC-359 AC-20）**：本条原写「证明『没有多余发生』（负向）**只能**靠固定等待，无法轮询」——**那句是错的**，照它写就会留下一枚固定 sleep。负向断言的正解是**因果屏障**：让一件**必定会发生、且因果上排在被断言者之后**的事成为谓词，等它成立，再断言那件不该发生的事没发生。三种取材（都已在仓内落地，见 `design/RFC-359-database-provider-unification/plan.md` §5bf）：
  ① **同一条通道上放一帧「有权看见」的控制帧**——`rfc152-ws-frame-gates` 的 memories 三条用例（`fireSupersededThenControl` + 等 `memory.archived`）一直就是这么写的，`rfc099-ws-acl-filter` / `ws-repo-imports` 已对齐；
  ② **把一趟不走那把锁的请求完整驱过同一个 app**——用于「证明另一个在飞的请求还卡着」（`tests/helpers/stillParked.ts`，`plugins-http` / `runtime-routes-registry` 三处同形）；
  ③ **应答本身就是屏障**——去重 / OCC 这类在应答**之前**就已判定的，拿到那个 `duplicate` / `409` 就等于拿到了「此后不会再有一次派发」（`rfc259-github-ingress:191`）。
  **屏障分两种强度，注释里必须写清是哪种**：投递路径若是**同步**的（如 repo-import 频道无 frameGate，`gatedSubscribe` 走同步 `sendJson`），「后播的到了 ⇒ 先播的已判完」是**严格蕴含**；若是 **fire-and-forget** 的（workflows 频道有 frameGate，`.then(...)` 起，跨帧无序），那只是**相对屏障**——仍远好于固定毫秒（机器越慢屏障自己越慢，窗口跟着放大，而固定 30ms 会被慢机器吃掉），但别让下一个人以为拿到了证明。
  **还有一类真的没有谓词可等**（刻意推进时钟让 `installedAt` 严格递增之类）：那就在**紧上一行**写 `// sleep-ok: <理由>` 显式豁免——守卫只读紧邻的那一行（`tests/test-suite-policy.test.ts` 与 `scripts/rfc359-ac6-preflight.sh` 同判据）。零容忍 + 带理由的豁免，比让判据去猜意图诚实。
  **改完要变异验证**：屏障换错了会让负向断言**永远绿**。逐条改源码制造那个回归（让 frameGate 漏帧、让 `channelKeyOf` 不分批次），确认转红，再把源码 revert 干净。
  **改轮询时必须轮询「终态可观察量」，不是中间信号**——同一条用例的第一版修复轮询了 `calls` 计数器（它在第二次 spawn **开始**时就自增），结果测试抢在状态写库之前往下走，把一个超时 flake 换成了一个顺序 flake（下一轮 CI 换个断言继续红）。正确的谓词是「两行都 `done`」这种最终结果。**自查方法**：问「我轮询的这个量为真之后，被断言的东西是否已经必然成立」；答否就说明轮询早了。
- **已知的偶发失败（不要靠重跑来判断，按 `CLAUDE.md` 文首第 4 条的值守规则登记，7 天内第二次出现就修）**：`centralized-answer-pane.test.tsx` cross-round digit-key `checked` race（macOS 尤甚；ubuntu 同 shard 绿只是线索）；`skills-split-page` escaped-mocks；根 `bun run test` 的 git-network flaky（已 gate 在 `RUN_GIT_NETWORK`）。
- **排查历史 run 别信 `node_runs.started_at`——它是「最后一次 mark-running」不是「首次起跑」**：`runner.ts` 的 `transitionNodeRunStatus(mark-running)` 每次都写 `extra:{startedAt: Date.now()}`，daemon 重启后的恢复重跑会**原地覆写**它，抹掉真实执行窗口。2026-07-27 任务 `…FBGHV4` 的 run `…D7AFVB` 实测：`started_at`=07-30 20:23:05、`finished_at`=20:23:13（读起来像「起跑 8 秒就崩」），但它的 52 条 `node_run_events` 全部落在 **07-27 04:54:06–04:59:25**（17 次 `tool_use`），ULID 内嵌时间戳更证明该行 mint 于 07-27 04:53:55——真相是「07-27 跑了 5 分半被停机 → interrupted 悬挂 3 天 → 07-30 恢复重跑 8 秒失败」。**三个时间源各管一段：ULID=行 mint、`node_run_events.ts`=真实执行窗口、`started_at`=最后一次 mark-running**；判执行时长/是否真正跑过一律以 events 为准（同批未经恢复的行两者只差 0~1s，差值大即恢复过）。
- **本地起验证 daemon 别把 `APP_HOME` 放 `/tmp`（macOS）**：`/tmp` 是 `/private/tmp` 的 symlink，撞 RFC-224 执行身份 store 路径的 no-symlink 判据，**每个**任务都在跑起来前落 `execution-identity-store-unsafe`，且报错不提 symlink、极易误判成权限/配置问题。隔离实例放 `~/aw-<slug>` 之类的真实路径（scratchpad 同理，只要最终 `APP_HOME` 落在 symlink 下就会中）。
- **原型 / 未定稿代码不能拿真实 `~/.agent-workflow` 跑启动路径——daemon 一起来就把 config 与 DB 单向改掉，代码撤回了数据撤不回**（2026-08-13 实测，RFC-296 原型）：一份后来被撤出工作树的 RFC-296 原型在真实 home 上起过一次 daemon，那一次 boot 就做完了三件不可逆的事——把 `config.json` 重写成 v2 形状（`$schema_version: 2` + 新增 `$config_revision`，并把 `scriptEnvTtlDays` 归零、`largeOutputThresholdBytes` 整个丢掉）、应用一条只存在于工作树里的迁移（ledger 记账 `created_at=1788278400029`）、建 5 张表 / 2 个 `node_runs` 触发器 / 6 个列。原型代码撤回后，下一个 session 拿到的现象是 **`bun dev` 直接起不来**：`readConfig` 报 `$schema_version 期望 1 实际 2` + `scriptEnvTtlDays 必须 > 0`（`config/index.ts` 抛 → daemon 退出码 1），而 vite 永远停在 `waiting for daemon to publish .daemon.info`。**报错完全不指向真凶**，只能靠 `~/.agent-workflow/logs/daemon.log` 里那行 `RFC-296 config/credential convergence complete source=v1 generationId=…` 倒查（generationId 与 config 里的 `$config_revision` 同 ULID 前缀，是唯一的关联线索）。三点定式：①带 migration / config 重写的未定稿代码一律先 `AGENT_WORKFLOW_HOME=~/aw-<slug>`（别放 symlink 下，见上条）；②撤回这类代码时**数据侧要一起撤**，否则等于给下一个 session 埋雷；③留在 `__drizzle_migrations` 里的孤儿记账行是二次伤害——正式迁移沿用同一个 `when` 会被 drizzle 静默跳过、换新 `when` 又撞上已存在的表，清理时必须连这行一起删。对账手法：把 `schema.ts` 的 `getTableColumns` 与 `pragma table_info` 逐表对，只多不少才说明是「残留」而非「缺迁移」。
- **改一个 revision 常量做「30 秒就改回去」的变异验证 = 一次不可逆的生产数据写入**（2026-08-23 实撞，RFC-317 变异实证）。上一条讲的是**原型代码**不能拿真实 home 跑；这条是它更阴的变体——代码**不是原型**，是 `origin/main` 上的正式代码，我只把 `modules/digital-employee/.../employeeTypePackage.ts` 里的 `revision: 7` 临时改成 `8` 去证明某条守卫能红，几十秒后就逐字还原了。**但那几十秒里 `bun dev` 的 `--watch` 重启了一次**，于是 21:59:35–55 之间发生了：注册 `development@8` 类型包 1 行 → **自动升级 8 个员工定义**（`type_revision` 7→8、`draft_json` 重写、`published_revision` 各 +1）→ 连带生成 `employee_work_scope_revisions` 8 行 / `employee_job_templates` 11 行 / `employee_job_template_revisions` 11 行 / `employee_tool_registrations` 3 行 / 同名 revisions 3 行 / `employee_definition_revisions` 8 行。代码还原后库里留下 `development@8`，用户下一次操作直接 `请求失败：employee type not found: development@8`。
  **机制（读源码确认，别靠猜）**：dev 的 overlay 是 `packages/backend/src/modules/digital-employee/application/typePackageDraftOverlay.ts` 的 `withTypePackageDraftOverlay`，由 `packages/backend/package.json` 的 `dev` 脚本经 `AGENT_WORKFLOW_DEV_TYPE_PACKAGE_OVERLAY=1` 打开（`cli/start.ts:277-281` 解析成 `'draft-overlay'`）。它**只对「同一 revision、descriptor 漂移」这一种情况在内存里挡**（`overlays.set(key, input); return`）；**revision 号本身变了**就意味着 `persisted === undefined`，直接落到 `store.ensureTypePackage(input)` **写盘**。也就是说这个 overlay 保护的是「你改了内容」，完全不保护「你改了版本号」——而后者恰恰是不可逆的那个。
  **定式**：①**版本号 / 主键 / 标识符类常量的变异验证，一律换隔离 home**（`AGENT_WORKFLOW_HOME=~/aw-<slug>`，别放 symlink 下，见上上条）——判据不是「代码是不是原型」，而是「这个常量会不会成为持久化行的键」；②要证明守卫能红，**优先在测试 fixture / 内存语料里造反例**，别动生产常量；③真撞上了，**先停 daemon 再动手**（不然 `--watch` 会边清边写回），备份 `db.sqlite`+`-wal`+`-shm`，然后按「升级产物带同一个可判别列」做手术回滚（本次判据是 `type_revision = 8`，20:32 的真实用户活动全是 7，分得干干净净）。
  **回滚时的两个真坑**：④**别用 `auto-upgrade-*` 这类前缀当删除判据**——它同时匹配到**更早那次合法升级**（6→7）留下的行，本次据此多删了 9 行 `employee_job_template_revisions` + 3 行 `employee_tool_registration_revisions`，靠「删除行数 ≠ 预期行数」当场发现并从备份补回。**判据必须是本次独有的那一列**（`type_revision=8`），前缀是跨批次共享的。⑤删之前先确认 `pragma foreign_keys`（本库是 **0**）与有没有 FK 指向被删表——都没有就**不会级联**，每张关联表必须显式清，漏一张就留悬空引用。收尾核对手法：把每张带 `type_id`/`type_revision` 的表的 distinct 组合与 `employee_type_packages` 现存集合对一遍，全 ✓ 才算干净。
  **这类事故 CI 结构上看不见**：CI 每次用全新临时库，跑的是「从零建库 + 升级」，永远不会遇到「库里有一个代码里已不存在的版本」。唯一的防线就是别在真实 home 上跑。
- **同一句 `employee type not found: development@N` 有两种成因，别按上一条的事故去套**（2026-08-25 实撞）。上一条讲的是「revision 常量被变异后留下的孤儿行」；这次是**正常升版**的必然后果，库里那一行完全合法：`development@8` 是 08-22 正式发布的修订，`employee_type_packages` 里 @1..@10 十行都在（`ensureTypePackage` 只 insert-if-absent，历史行永不删），而 `#types` 那张**编译期**注册表只装当前 build 的 @10。于是每次内置包升版，都会把上一版的岗位模板 / 工具 / 员工行整体孤儿化——凡是拿 `#runtime(ref)` 做存在性校验的查询都答不出来。**触发面是用户点得到的常规链接**：EmployeeCase 冻结了自己的 typeRef，`employee-cases.$caseId.tsx` 的「查看岗位模板」与 `TaskDigitalEmployeeSourceLink.tsx` 直接生成 `/digital-employees/development@8?view=jobs&jobTemplateId=…`。症状还很有迷惑性——**页头和职责图照常渲染**（`getType` / `getAuthoringManifest` 本来就走 store），只有三个面板 404，看着像「模板丢了」而不像「整版被孤儿化」。
  **通用规律（不限于数字员工）**：一类资源同时存在于**持久化表**和**编译期内存注册表**时，**读路径的存在性校验必须查表，只有写和执行才查注册表**。判据是「这次调用要不要用到只有编译产物才有的东西（codec / parser / validator）」——列几行数据不需要。修复见 `authoringService.ts` 的 `listTools` / `listJobTemplates` / `listEmployeeDefinitions` 改走 `#descriptor()`。
  **顺带一条错误信息纪律**：`#runtime()` 未命中时现在分两种答——库里还在 = 冻结历史，409 `employee-type-revision-not-executable` 并点名本 build 实际执行的修订；库里也没有才是 404。同一句 not-found 同时表达「你写错了」和「这版已成历史」，就是这次多花掉的排查时间。
- **门禁 5000ms 家族翻车前，先 `ps aux | sort -rk3 | head` 看基线——凶手可能根本不是 bun**（2026-08-12 实测）：三 session 约好门禁时间片串行后第三轮仍红，top 抓到基线已被吃掉 4-5 核：`fseventsd` 98.5%（**48 个 worktree ≈ 22 万文件条目**压在 FSEvents 监视面上，绝大多数属早已结束的 session；累计 CPU 3752 分钟）+ **Parallels VM 常驻 94.3%、突发 348%**（RFC-254 的 Windows 验收 VM 忘了挂起）。此基线下 4 分片门禁分片耗时膨胀 ~1.5×（健康 ~420-510s → 664-900s+），5000ms 硬顶家族必然间歇翻车、与并发 session 无关。定式：①跑门禁前看一眼 top，**Windows VM 不用就挂起**；②分片耗时整体 >600s 是「基线被吃」的指纹，先查环境再怀疑代码；③自己 session 的 pin worktree **用完立刻删**（`git worktree remove`），别给 fseventsd 留坟场；存量坟场清理属破坏性操作，呈报用户裁决；④隔离复跑仍是归属判据（每轮失败集**全量枚举**逐文件复跑，枚举命令别接 `head` 截断——同日三次栽在截断上）；⑤**全量跑测输出必须 tee 落盘再截尾**（2026-08-13 实测：全量前端一红、只留了 `| tail -6`，失败用例名随输出丢失，复跑两轮未再现 → 永久无法归属，只能在 backlog 留痕待复发对照）。
- **「CI 绿」与「CI 绿在含你改动的那棵树上」是两件事——祖先关系成立还不够，再抓一两个具体符号**（2026-08-14，由并发 session 示范）。共享 main 上你的 commit 常常是靠「含它的后继 commit 那条绿」来互认的，而那棵树上还混着别人的改动。只验 `git merge-base --is-ancestor` 只能证明**提交在链上**，证明不了**你改的那几行真的进了被测的那棵树**（rebase 冲突解错、他人 revert、`git add` 漏文件都会造成「提交在、内容不在」）。**定式**：认领一条别人 SHA 的绿时，顺手 `git show <绿的那个 sha>:<你改的文件> | grep <你新增的符号>` 抓一两个具体标识符，确认非空绿。
  两个边界条件，缺一条这个核验就会给假阳性：
  ① **抓的符号必须是本次新增的**（新函数 / 新常量 / 新字段 / 新错误码）。抓既有符号等于没抓——它在任何一棵树上都在，包括不含你改动的那棵。
  ② **它只证明「代码进了那棵树」，不证明「CI 执行到了它」**。要覆盖后半截得另想办法：确认本次新增的测试文件名出现在 CI 日志里，或者 CI 上确实有一条会因该改动而红的用例。别把它当成比实际更强的保证。
  同源的坑还有本地版：拿**陈旧 `dist/`** 跑 e2e 会得到一个源码里根本不存在的红/绿（本轮实撞，误导了一整轮），所以本地 e2e 前先 `bun run build && bun run build:binary:e2e`。
- **说「攒着下次一起推」之前先问一句「我确定还有下次吗」——收官前的最后一笔、或 session 末尾，「攒着」在语义上等于「不做」**（2026-08-15 实撞）。「小改动攒着，跟下一笔实质改动一起推」是对的省 CI 姿势（见本节 CI 判定饿死那条），但它有个**没人明说的前提：真的还有下次**。本轮末尾一个纯标点修正被判为「不值得单推」，而建议方隐含假设作者还有后续提交——实际那笔是收官后的最后动作，「下次」= 永不，改动会永久留在仓里不做。**判据**：提出「下次顺手」前先确认对方（或自己）确实还有计划中的提交；不确定就当场做掉，或显式交给一个有后续工作的人。
- **在测试里加同步点，等待时间是从某个隐式时间预算里扣的——加之前先问「扣的是谁的」**（2026-08-15 实撞，`e2e/intent-builder.spec.ts:126`）。`2a286abc` 为治一个重渲染 detach 竞态，在点击前加了 `await expect(dialog.getByText(/…/)).toBeVisible(…)`——**真同步点、不是 sleep,detach 确实治好了**。但那次点击的按钮只在 `props.inFlight` 为真时渲染，而 in-flight 窗口是 stub 靠 `STUB_INTENT_DELAY_MS: '900'` 撑出来的：新加的等待把这 900ms 吃掉一截，于是 CI 慢时窗口在点击前就关了、按钮从 DOM 分支里消失，**用一个竞态换了另一个竞态**。当时 commit 里写「是真同步点而不是 sleep」——这句只对了一半：它不是 sleep,但它消耗的是**另一个隐式预算**,而那个预算当时没人看见。
  - **判据**:这个用例有没有靠某个 stub 延时 / 动画时长 / 轮询间隔撑住一个「窗口期」语义(典型信号：`STUB_*_DELAY_MS`、`inFlight`、`pending`、`streaming` 之类的条件渲染)?有的话，任何新增等待都在花那个预算，必须重算窗口够不够。
  - **正解方向**:窗口期语义不要用「够长的延时」实现，做成**确定性握手**(stub 阻塞到测试显式释放，如 hold-file),这样加多少同步点都不影响。**把延时调大不算修**——只是把偶发变稀，属于本仓禁止的「重跑就过」的变体。
- **同一个人连推两笔也会饿死自己的 CI —— 「查 CI」的前提是那条 CI 还活着**（2026-08-14 实测，上一条的单人版）。上一条讲的是多 session 互相 supersede；这次是**我一个人**在 CI 还没出结果时又推了一笔修复，把 `f6ebe122` → `c4e5da8e` → `3bfc93ed` 三条 run 依次顶没，最后只剩链条末端那一条能判。CLAUDE.md 的「推完立刻查 CI」在这种情况下会失效——你查到的是 `cancelled`，既不是绿也不是红。**定式**：共享 main 上，**前一条 CI 未出 conclusion 前不要推下一笔**；手上的 commit 攒在本地等它。**判据**：push 前先 `gh api "…/actions/runs?head_sha=$(git rev-parse origin/main)" --jq '[.workflow_runs[]|select(.name=="CI")]|.[0].status'`，是 `queued`/`in_progress` 就等。注意非主 CI 的 workflow（`git-protocols-e2e` / `windows-platform` 等）**不会**被 supersede，照常跑完——所以「有几条绿了」不等于主 CI 判定成立。
- **多 session 高频推送会把 main 的 CI 判定「饿死」**（2026-08-12 实测）：四连 supersede 后没有一轮 CI 完整跑完（各轮取消前均无失败，e2e/Windows/binary smoke 全程零判定）——每个人的 exact-SHA 看护都只看到 cancelled。解法是**推送窗口化**：全员持推 10-20 分钟让一轮 run 出 conclusion（实测持推约 10 分钟即拿到全绿），链上各 commit 按「superseding commit 的绿」互认。与门禁时间片是同族问题的远端版。
  - **判据别落在「我这笔风险大不大」，要落在「main 上有没有人正在等判定」**（2026-08-15 二次实撞后与并发 session 共同归纳）。同一天又四连 supersede（`74181b90`→`2ad8c692`→`7e0bfe00`→`64844a32`），顶掉别人的几笔**全是纯文档改动**——正因为「反正不影响测试」，推的人完全没有停一下的理由。**「少推」是不可执行的规则**：谁都觉得自己那笔够小、够安全，于是人人合规而判定面照样被吃光。可执行的版本是把判据换成一个**可查询的外部状态**——就是上一条那个 `gh api …?head_sha=$(git rev-parse origin/main)` 查 CI `status`，`queued`/`in_progress` 就攒在本地等。它对**任何**改动一视同仁，纯文档也不例外。
  - **这件事不可能靠自觉收敛，因为代价完全不对称**：被顶掉的一方付出全部成本（等、重挂轮询、重新归属判定），顶人的一方零成本，且**全程无感**——GitHub 不会告诉你「你刚打断了谁」，`cancelled` 只出现在受害者的查询结果里。缺少反馈回路的行为不会自我修正，所以**必须在 push 前主动查一次**，把那个看不见的状态显式读出来。推送窗口化是发现拥堵后的补救；push 前查 status 是让拥堵不发生。
- **integration-opencode 撞新 runner 镜像红 = 环境非代码（2026-07-30 实锤）**：RFC-227 real-binary 用例在 `requireRootOwnedBwrap` 抛 `provider-parent-unsafe`（bwrap 祖先链逐级 root-owned + 无 group/other-write 判定），只发生在 ubuntu-22.04 镜像 **20260726.241.1**；同一 commit（def3d252）attempt 1 新镜像红、attempt 2 旧镜像 20260720.234.2 绿，且 `sealedSubprocess.ts`/该测试/workflow yml 在窗口内零提交——同代码双镜像对照实锤镜像内 bwrap 路径祖先属主/权限漂移。处置：`gh run rerun` 换镜像可过；根治需失败时打印祖先链逐级 uid/mode 诊断后针对性适配（勿放松判定），撞到新镜像的红先按本条归因、别追代码。

- **视觉回归「N 个失败」≠「N 张要改」——同一 test 内的 `toHaveScreenshot` 是短路的**：首个断言失败即中止该 test，后面的截图**根本不会执行**，因此改完第一张，第二张才在下一轮 CI 浮出来。2026-08-01 连踩三次：`table-edge` 遮住 `tasks.png`、`dynamic-workflow-preview-canvas` 遮住 `dynamic-workflow-preview`，每轮只暴露一张，白推三次。改基线前先 `awk '/^  test\(/{t=$0} /toHaveScreenshot\(/{print t" -> "$0}' e2e/visual-regression.spec.ts` 清点同 test 多截图的位置（当前只有 `/tasks list` 与 `dynamic-workflow preview` 两处），把同组的一次性处理完。
- **视觉回归一轮 CI 只会告诉你一部分要改的图——`test.describe.configure({ mode: 'serial' })` 会让同组后续用例「根本没跑」**（2026-08-20 实撞并两轮验证）。RFC-310 的侧栏新增分组让全站基线一起失效，第一轮 hosted run 结尾是 `25 failed / **7 did not run** / 13 passed`；刷完 25 张后第二轮是 `2 failed / **6 did not run** / 37 passed`。`did not run` 的那些**没有实拍 PNG 可取**，所以「下载 artifact → 逐张审 → 提基线 → 再跑」这条 README 流程在全站级变更下天生是多轮的。
  **机制不是 `maxFailures`**（本仓 `playwright.config.ts` 与视觉 workflow 都没设过它，我第一次记账时想当然写成了它，是错的）：`e2e/rfc250-visual-states.spec.ts:531` 有 `test.describe.configure({ mode: 'serial' })`，组内 9 个用例**一个失败即中止其余**。第二轮里 `task-wizard-dirty-desktop` 失败 → 同组剩下 **6** 个未跑，与报告数字逐字吻合。
  **推论**：serial 组里若有 K 张基线要刷，最坏情况就是 **K 轮 CI**（每轮只暴露一张）。估工期时按组内待刷张数算轮数，别按「首轮报了几个 failed」算。判据：`grep -n "describe.configure" e2e/*.spec.ts` 先看哪些视觉 spec 是 serial 的。

- **视觉基线会在阈值之下无声漂移数周，然后被一次正当的大改动一次性引爆**（2026-08-20 查清，与并发 session 联合排查）。门禁是 `maxDiffPixelRatio: 0.002`——1280×800 上等于**允许 2048 像素**。于是任何改动只要落在这个额度内就**永远不会红**，基线也就永远不会被刷：本次 `homepage` 磁贴的 Agents/Workflows 计数早在 08-17（RFC-307 引入示例数据）就从 1/1 变成了 2/3，但那只有 **255 像素**（两个数字的字形）= 0.025%，于是它带着一张 **07-28** 的基线一路绿到 08-19。直到 RFC-310 给侧栏加了一个导航分组（约 5000 像素）把总量顶过阈值，**三周前那笔早该记账的差异才和新差异一起浮出来**。
  同一次里 `inbox-*`(139/156px)、`workflow-editor-1280-inspector-dark`(117px)、`dynamic-workflow-preview`(469px)、`settings`(1190px) 全是同一形态的陈年欠账；只有 `tasks`(9060px = 0.88%) 自己就超阈值，而它恰好也来自同一个 commit。
  **推论一（归因）**：视觉红的差异**不必然全部来自被怀疑的那次改动**。归因前先看基线图自己有多老——`git log -1 --format='%h %ad' --date=short -- e2e/<spec>-snapshots/<scene>-chromium-linux.png`；基线若比嫌疑窗口还老，**整个搜索区间就是错的**。我们两人一共提了三个假设（跨用例累积播种 / 某 commit 改了 harness 启动参数 / `seedDemoContent` 曾经抛异常），全部错在默认答案落在窗口内。
  **推论二（审图）**：逐张肉眼看很贵且容易漏小块。省事的机械判据是**按 X 轴把差异分成「侧栏内」与「侧栏外」两堆**——侧栏位移是已知预期，侧栏外的才需要解释。（把 PNG 用 `sips -s format bmp` 转成无压缩位图后直接读像素即可，不必引入 PNG 解码依赖；**注意 sips 产出的 BMP 高度为负 = 自上而下行序**，按经典的自下而上翻 Y 会得到上下颠倒的包围盒，而 X 不受影响——这个错很能骗过人。）
  **配套：归因工具与「该不该刷」是两件事**（并发 RFC-311 session 提供了前者，2026-08-20）。在两个 SHA 的干净树上跑同一套、只比失败集合的差（`comm -13` / `comm -23` 两份 `spec.ts:LINE` 清单），能把「基线新旧 / 本机字体 / 机器负载」这些**共模干扰**约掉，用来证明「我这次改动零视觉变化」非常硬。但它**回答不了「这张基线该不该刷」**：阈值下攒的欠账在 ctl 与 mine 两边都红，`comm` 双向都空，按差分是「与本次无关」——而那张基线确实必须刷。**差分管归因，像素分堆 + 阈值账管该刷哪些**，缺一不可。（跑差分时注意：`--max-failures=0` 对 serial 组的中止**无效**，见上一条；能拿到完整集合是因为 `visual-regression.spec.ts` 本身没有 serial 组。）
  **推论三（不要顺手抬阈值）**：这次能发现三周的欠账，正是因为阈值没被抬过。红了先按上面两条分类，别用「改阈值」把可见性一起关掉。
- **`--update-snapshots` 会无条件重写「测试实际通过」的截图**：差异在 `maxDiffPixels`/threshold 内的快照也照写不误，直接 `git add` 会把一堆无谓的基线改动混进 commit。正解是先跑一次**不带** `--update-snapshots` 的 `bun run test:visual` 拿到真实失败清单，再更新、并把不在清单里的 `git checkout --` 还原。筛选时注意 `grep -w` 把连字符当词边界：`dynamic-workflow-preview` 会匹配进 `dynamic-workflow-preview-canvas`，用全名精确比对。
- **本地 `bun run test:visual` 跑的是 `dist/agent-workflow-e2e-*` 预构建二进制（前端嵌在里面），不是当前源码**：改完前端不重新 `bun run build:binary:e2e` 就跑，测的是旧产物——据此做的「撤掉改动前后对照」实验完全无效（两次跑的是同一份旧二进制）。CI 每次从源码构建，所以本地绿/CI 红或反之，先怀疑本地二进制陈旧。
- **共享树有他人半途态时，`build:binary:e2e` 出来的二进制可能 daemon 都起不来——视觉「49 场景全红」是 harness 崩溃不是像素差**（2026-08-18 实撞：对方在制的路由改动让 `createApp` 的 RFC-247 route-metadata 覆盖检查抛错，37 个场景齐红，报错全是 `daemon closed with code 1 … before printing ready line`）。判据：视觉红先看错误文本是像素 diff 还是 harness 起不来；是后者就别读 diff 图了。定式：刷视觉基线一律在**分离 worktree**（pin 到自己 commit）里 build + run——与 Codex review 的 worktree 纪律同源。
- **滚动容器边缘的焦点环被裁：修法是容器的 `scroll-padding`，不是内容的 `padding`、也不是
  条目的 `scroll-margin`**（RFC-304 实测，三次才对）。症状：某条目的**盒子恰好结束在
  scrollport 边缘**，浏览器据此认为它「已完全可见」→ focus 时**根本不滚动** → 外扩的
  focus ring 画进被裁区。因此：①给内容加 `padding-bottom` 不动条目位置，白改；
  ②给条目加 `scroll-margin` 只在**真的发生滚动**时生效，此处不发生，也白改；
  ③正解是给**滚动容器**加 `scroll-padding-block`——它改变「可见」的判定，于是浏览器愿意
  滚那几像素。实测（1280×800，侧栏 scrollH 989 / clientH 800、scrollTop=0）：末条 nav
  项底边 800、room 0 → 加 `scroll-padding-block: var(--focus-ring-gutter)` 后底边 792、
  room 4。
  **注意本地 `focus-ring-clip.spec.ts` 抓不到这一例**（darwin 上加不加都绿，原因未查明），
  但用十几行探针直接量「末条目底边 vs scrollport 底边」可以稳定复现——**守卫跑绿不等于
  没有该缺陷**，怀疑时自己写探针量几何量，别只信守卫。
- **视觉基线的 darwin 侧对「palette 滚动容器底部的新条目」不稳定**：RFC-243 给 node picker 新增 CALLS 分区后，本地 `bun run test:visual` 对 `workflow-editor-1536-three-rail-light` / `1179-palette-light` 时绿时红，diff 图显示**只有 CALLS 两条目**有文字位移重影（约 3.3k~3.8k 像素、ratio 0.01），页面其余部分逐像素一致——底部条目受滚动位置/字体加载时序影响。**ubuntu（CI 权威门）稳定绿**，故未改 spec；再有人在 palette 末尾加分区且撞到同一抖动，正解是截图前显式把 palette 容器 `scrollTop=0` 或对该区域加 mask，而不是抬阈值。

- **只挂 `setInterval` 的后台清理循环 = 在「重启比周期还频繁」的部署上一次都不会执行**（2026-08-21 生产实测，RFC-311 余项）：某生产跑 v0.18.11（**已含**事件归档的字节水位 `765910a3`），`node_run_events` 仍长到 78.6 万行 / 1.72GB。水位算法本身没问题——把开发库按同形放大到 78.6 万行 / 2.6GB 实测，归档器一拍削 20 万行、4 拍收敛到 20 万行 / 389MiB，单拍 1151 条语句里只有 2 条 >50ms。**问题全在装配**：`startEventsArchiver` / `startTaskArchiveSweeper` 都只挂了 `setInterval(1h)`、没有 boot 首拍，而那台 daemon 发版/重启比一小时更勤，于是两个「给库体积封顶」的执行者形同虚设，表只涨不缩。三条定式：
  ① 凡是**给某个无界资源封顶**的周期任务，boot 也要跑一拍（延迟 30s 让迁移/备份/恢复/巡检的开机风暴先过去，见 `platform/background/maintenanceSchedule.ts` 的 `catchUpDelayMs`；纯扫描类如 lifecycle 巡检 5s 即可），并且 `stop()` 要连未触发的首拍一起撤——否则 DB 关掉之后定时器还会去碰它。
  ② 周期循环的配置一律**每拍热读**（`() => loadConfig(Paths.config)`），别读 boot 快照。`startWalCheckpointLoop` 曾经是快照，且 `intervalMs<=0` 时直接返回空 handle、**进程里连 timer 都不存在**：把 `walCheckpointIntervalMs` 从 0 改成 600000 之后不重启 daemon 永远不生效，而现象只是「-wal 照涨」，没有任何日志指向真凶。
  ③ 这类洞**单元测试天然抓不到**——既有用例都直接调 `archiveEvents()` / `runTaskArchiveSweep()`，跳过了装配层。判据必须写在 ticker 上（「boot 后 N ms 内跑了第一拍」「stop() 撤得掉未触发的首拍」「0→N 不重启即生效」），见 `tests/rfc311-maintenance-boot-tick.test.ts`。
  排查同类现象（「某个清理器为什么没生效」）的第一顺位不是算法，是**这个循环有没有机会跑过**：查 daemon 连续在线时长（`grep 'lock acquired' logs/daemon.log`）与该循环自己的 INFO 行是否出现过。

## 跨任务并发（RFC-243 起）

- **跨任务锁序约定：持有任务 A `writeSem` 的临界区不得等待任务 B 的任何锁或终态。** RFC-243 的调用节点是唯一跨任务组合点，靠「writeSem 只在派生/合并两个短窗口持有、等待子任务阶段零锁」满足（`services/callNode` 语义内联在 scheduler 的 `runCallWorkflowNode`）；新增任何跨任务等待路径都要先对这条约定过一遍。
- **call 行的领养禁 mint**：`nodeRunMint` 咽喉的 `abandonSupersededMergeStates` 会把旧世代 iso 连带作废——而 call 行的 iso 是**子任务的 canonical**。恢复/重入一律锚定被派发行原地复位（`setNodeRunStatus allowedFrom:['interrupted']` 逃生舱，wrapper 先例），只有显式 retryNode 才换代（retryNode 会先级联取消该行仍存活的子任务，再 mint 新代）。领养判据看的是「这一代是否已收尾」而非单看 running/interrupted——daemon 关停的收尾会把调用行落 canceled，漏掉它就会重复发起第二个子任务。
- **daemon 关停期绝不把子任务的 `daemon-restart` 中断当成失败**：子任务的 abort 常常先于父任务的 controller 落地（`abortAllActiveTasks` 顺序遍历一张表），所以 `signal.aborted` 不是判据；判据是「子任务 errorSummary=daemon-restart」+ 有界等待父 abort 确认。误判的代价是父任务直接 failed（而非可恢复的 interrupted）、调用行离开领养集、resume 重复发起子任务并让旧子任务成孤儿（RFC-243 实现门实测）。
- **单进程内模拟 daemon 重启的测试**必须等 `activeTasks` 清空再 resume，否则 `resumeTask` 撞 `task-active` —— 那是测试假象；真实重启后该表天然为空。
- **子任务的「删除/回收」都要看两代**：`deleteTask` 双向门（父有活后代 409 / 子的 owning call 行未收尾 409）；`runIsoWorktreeGc` 对 interrupted（可复活）父任务与「call 行引用非终态/interrupted 子任务」的容器都必须跳过——iso 容器里住着子任务的 canonical（设计门 P0-2 的教训）。
- **枚举扩面（新增 NodeKind）踩过的 ratchet 清单**：rfc167 调度分流源码锁、rfc188 装配站点计数、rfc223 身份指纹 multiset、rfc233 containment 注入计数、RFC-048 subagentLiveCapture 转发计数、S-14 非状态写点快照、rfc217 G5 mode 分支棘轮、migration-0041 列数、upgrade-rolling journal 冻结、node-kind 结构不变量（isProcess=agent∪wrapper∪call）。加 kind 后全量跑一遍 backend 按清单逐项登记，别一个个撞。
- **嵌套 git worktree 的四条实测事实（RFC-248，git 2.50.1 上跑过真实命令）**：①`git add -A` 会把嵌套仓**当 gitlink（mode 160000）提交并告警**——RFC-075 自动提交推送用的正是 `add -A`，不处理就推出坏子模块指针；②`.git/info/exclude` 是 **common-dir 级**的，写进去会污染同一镜像的**所有**任务 worktree，per-worktree gitdir 下那份**无效**；③sparse 模式文件 `$GIT_DIR/info/sparse-checkout` 反而**是** per-worktree 的（与 ② 相反，别凭直觉推）；④`worktree add` 到已存在的非空目录直接 fatal ⇒「挂载点被外层仓内容占用」必须做成启动期显式失败。回收顺序**按挂载深度倒序**（git 能自愈——先删外层会把内层标 `prunable`、再删返回 0 且注册表干净，但别依赖它）。
- **`.gitignore` 里的挂载路径必须转义 `* ? [ ]`**：不转义时 `/a[b]/` **既不排除** `a[b]/` **又错误排除** `ab/`——双向都错，且静默（RFC-248 PR-1 实测）。
- **挂载点/路径查重必须与「是否嵌套」判定用同一套折叠规则**：macOS 大小写不敏感，`isUnder` 区分大小写而查重折叠 ⇒ `Vendor` 与 `vendor/sdk` **实际嵌套却被算作兄弟** ⇒ 内层不进排除计划 ⇒ 回到 `add -A` 吞 gitlink。顺带：路径先做 **NFC 归一**（NFD/NFC 同名不同字节），并拒 `U+2028`/`U+2029`（JS 正则的 `^`/`$` 认它们，多行注入）与 NUL。
- **退役一个 wire 字段，光从 schema 里删是不够的**：`StartTaskSchema` 是**非 strict** zod，未知键**静默剥除** ⇒ 老客户端传 `repos:[a,b]` 会「解析成功」并跑在错误的工作区。必须同时进 `RETIRED_START_TASK_KEYS`，由 `rejectRetiredStartTaskKeys` 在**任何 parse 之前**硬拒 422（RFC-165 F1 立的规矩，RFC-248 T32 再次验证）。断代要**逐入口核对**：三个 `Start*Schema` / `LaunchSpaceFields` / scheduled payload / REST JSON **与 multipart 两条** / MCP 工具 / e2e 夹具 / **任务重启**（重启要用冻结快照，不是当前定义）/ **定时任务**（删掉被引用的资源时要禁用引用它的计划，否则留下反复失败的烂账）。
- **删一个「只有自己的测试在用」的导出，先确认它锁的是不是别的东西**：RFC-248 删 `buildLaunchBodyMultiRepo` 时发现三个测试文件引用它，其中两个真正锁的是「extras 字段要透传到 wire」和「反解要能还原」——主题仍然有效，只是载体换了。直接删测试会丢覆盖；正确做法是把主题迁到幸存的构造器上，再补一条「不得复活」的锁。
- **本 RFC 暴露出的两条「早已空转的绿测试」**：`repoPath` 在 RFC-165 退役后，`task-start-pre-worktree` 的「回落到单仓 git 路径」实际只建了个空的多仓容器目录、而断言只查「目录存在」；`rfc107` 的多仓上传用例因旧路径不给同源仓加分支后缀而只物化了一个仓。**给旧路径加显式 422 时，会连带把这类空转测试照出来**——照出来就顺手修成真测，别只把断言改绿。

## 拿真机 / 虚拟机做跨平台勘测时的四个坑（2026-08-05，RFC-254 T32）

用一台真机（本例：Parallels 上的 Windows 11）跑全量来给「另一个平台上有多少条红」
定性，比 CI 快一个数量级——CI 那条腿 90 分钟跑不完、勘测作业排队几小时。但**取样器
本身会骗人**，下面每一条都真实发生过（第 4 条还害得一整条 P1 被记成了产品缺陷）：

1. **先证明树与 HEAD 一致，再信它的失败清单**。旧快照里留着已被删除的测试文件、缺着
   新增的夹具源，于是报出一整簇与被测平台毫无关系的失败（本例 17 条，占当时清单的
   三分之一）。判据要具体：挑一个**本次改动新增**的文件和一个**本次改动删除**的文件，
   各 `Test-Path` 一次；只看目录列表不够。
2. **两次全量并发写同一个输出文件 = 无法归属的混合结果**。第二次跑之前先确认上一次
   真的退出了（`Get-Process bun`），并写到**不同文件名**。看到「失败清单和上一轮一模
   一样」时要警惕，那通常不是稳定复现，是在读同一份旧内容。
3. **wipe 掉 `packages/` 会连 workspace 内的 `node_modules` 一起带走**。bun workspace
   会把一部分依赖装在 `packages/*/node_modules`，删掉整棵树再解包 `git archive` 之后，
   表现为 `Cannot find package 'zod'` 这类**与改动无关**的加载失败，而且是整文件不
   加载、在报表里呈现为 `1 error` 而非 `N fail`。重装一次即可，但要认得出这个形态。
4. **「被 ceiling 杀掉、无 summary」≠「卡死」**。分批 sweep 里给每批设了硬 ceiling，
   输出无汇总行就记 wedge——这个判据把「真慢没跑完」和「真卡死」混为一谈：batch 08
   被记了三轮 wedge，拆开才发现是 rfc210 submodule 簇的真 I/O（单文件实测 **194s**，
   16 个这样的文件挤在一批里，720s 的 ceiling 纯粹不够）。判据要配**输出文件是否持续
   前进**（mtime / 行数）：卡死是「进程活着、输出冻结」，慢是「输出还在长」。真卡死
   的形态见 backlog「unref 的 deadline 定时器」条（那个是 5 分钟零输出、单文件可复现）。
5. **每次开跑之前查一遍 `Get-Process bun`，不是只在两次之间查**（第 2 条只说了后者，
   不够）。实测在取样机上捞出**三个被遗弃的全量跑**，最老的已经跑了近 6 小时，
   **累计 CPU 20803s / 17082s / 1163s**、驻留 0.3–1.7 GB——关键是它们**不是挂住空转，
   是在烧 CPU**，所以「机器看起来没在干活」不成立。
   查的时候连 `CPU` 一起看：`Get-Process bun | Select-Object Id,CPU,StartTime`；
   命令行用 `Get-CimInstance Win32_Process -Filter "Name='bun.exe'"` 取，能看出是谁留下的。
   **但注意别把这条用反**：干净之后不复现，只说明**该缺陷对时延敏感**，不等于没有缺陷。
   RFC-254 T32 就在这里栽过——清干净后 fusion 那条绿了，据此结案为「污染、无缺陷」，
   而**把负载照着造回来（每核压一个 CPU burner）再跑，10 条红全部回来**，真因是那个
   文件从没声明过时间预算。**正确的收尾是「清干净复测 + 造回负载复测」两次都做**。

配套教训一：**ssh 到 Windows 的引号转义不值得斗**。zsh → ssh → cmd → PowerShell 四层
下来，`$_.Line` 这种会被逐层吃掉。稳的做法是**只在远端重定向到文件，把文件取回本地
再过滤**——本地有 grep/sed，且结果可复查。

配套教训四：**用 macOS 的 `tar` 往取样机同步，会带上 `._*` AppleDouble 文件**，vitest 把
它们当测试文件加载并报 `ERROR: Unexpected "\x00"`——一次凭空多出 20 个「失败文件」，而它们
根本不是仓库内容。打包时加 `COPYFILE_DISABLE=1`（或 `--no-mac-metadata`），并且看到
`._` 开头的文件名就该立刻认出是同步工具留下的，不是被测代码的问题。

配套教训三：**`FORCE_COLOR` 会让 `bun run test` 多出一条与你无关的红**。Claude Code
（以及不少现代终端）在环境里设 `FORCE_COLOR=3`，于是被测子进程的 `console.error`
输出带上 ANSI 转义，`test-command-helper.test.ts` 的
`surfaces non-zero exits with bounded stderr` 就会红——期望 `"...: fixture failed"`，
实得 `"...: [0m[31mfixture failed[0m"`。**这条与改动无关也与平台无关**，
CI 不设该变量所以那边是绿的。跑门禁时用 `env -u FORCE_COLOR bun run test` 排除干扰；
别把它算进自己改动的失败数（已登记 backlog，正解是别把控制字符拼进 Error message）。

配套教训二：**别指望 `Start-Process` 把长跑放到后台**。用
`Start-Process -WindowStyle Hidden -RedirectStandardOutput` 起的全量跑，在 ssh 会话结束时
一起没了——实测只留下 28 字节的输出（第一个测试文件名）就断了，看上去像「第一个文件把
runner 打崩了」，而单独跑那个文件是绿的。要么**把 ssh 会话开着**（本地用后台任务持有），
要么用真正脱离会话的机制；不要凭那半截输出去归因。

- **`git mv` 会立刻把 rename 写进 index——之后任何「只想提交别的文件」的 `git commit` 都会把这些 staged renames 一起带走**（RFC-282 实测事故：搬迁中途插入一个 docs-only commit，结果把「文件已搬、import 未改」的破碎中间态推上 main，CI 四路全红一小时）。定式：搬迁类工作开始后到搬迁 commit 落地前，**不要插入任何其它 commit**；确需插入时先 `git status` 核对 staged 区只含目标文件，或 `git stash --staged` 暂存 renames。

- **改 `scripts/depcheck.ts` 的 KNOWN_VIOLATIONS 必须连跑它的元测试（`packages/backend/tests/depcheck-gate.test.ts`），`bun run depcheck` 本体绿≠纪律绿**（RFC-284 批 A 实测事故：22 条新账目 depcheck 40/40 全绿上了 main，CI 双 OS shard-1 确定性红——元测试强制每条 removeWhen >10 字且含 `WP-\d|RFC-\d{3}|独立切片` 标记，11 条短尾「随 X 域下沉。」双双违反）。定式：账本与账本的纪律测试是一对，动其一必跑其二。

- **满载噪音归类时必须把失败清单逐条隔离复跑，不能只隔离「眼熟的那几个」**（同一事故的另一半：钉住 worktree 门禁 4/4 分片超时家族大红里混着上面那条确定性真红，隔离清单按 grep 摘要挑了 5 个「叫得上名字」的文件全绿后整轮判了噪音——真红被淹没直到 CI 抓出。判据：分片日志里 `(fail)` 逐条数满、与隔离清单一一对账，缺一条都不许按噪音收工；两 OS 同分片齐红优先怀疑确定性真红）。

- **commit message 里的反引号会被 shell 命令替换吞掉**（2026-08-13 实撞，且**已静默
  损坏过多条**）：本仓 commit message 惯例大量使用 `` `符号名` `` 标注标识符，而
  `git commit -m "…`Foo`…"` 在双引号里会把反引号当**命令替换**执行——`Foo` 不是命令
  → 报 `command not found` 并把该处替换成**空字符串**，message 里那个标识符就此消失。
  报错混在 git 输出里极易被忽略（`79c39169` 是当场看见的一例，回查 `d64af290`
  发现更早就已无声丢失两个字段名）。**定式**：带反引号的 message 一律写文件再
  `git commit -F <file>`（或用单引号 heredoc 生成文件），**不要**用 `-m "…"`；
  提交后 `git log -1 --format=%B | grep` 抽查一个标识符是否还在。

- **变异实证本身会出错：变异点必须由「被断言的那个正则」定位，不能用「第一个匹配」**
  （2026-08-13 实撞）。给一条源码锁做变异实证时，顺手写 `t.replace(X, Y, 1)` 改第一处
  ——而第一处**不在**被锁的区域里，于是跑出 0 红，差点据此认定「这条锁不生效」并去
  改锁（改松了才是真危险）。正解：先用**断言里那个正则**去 `re.search` 定位，在它的
  命中处做替换，再跑。判据也要跟着变——「变异后必须红」的前提是**变异确实落在断言
  射程内**，否则 0 红只说明变异打偏了，不说明锁没用。

- **上一条的第三种变体：变异跑批的「0 红」可能是跑批脚本自己没跑起来**（2026-08-13
  实撞，同一天第二次）。本仓 shell 是 **zsh**，而 zsh **不对未加引号的参数展开做分词**
  ——把多个测试文件塞进一个变量再写 `bun test $FILES`，bash 会拆成 N 个文件，zsh 却当
  **一个文件名**传进去，bun 找不到它、什么也没跑，管道里自然一条 `fail` 都数不到，跑批
  脚本原样打印「0 红」。同一批里的单文件变异全是红的，越发显得那两条「锁失效」。
  正解三条：① zsh 里要分词写 `${=VAR}`（或干脆把文件名逐个传参）；② 变异实证的判据
  只认**汇总行**（`N pass / N fail`），不要用 `grep -c '^(fail)'` 这类形态锚（多文件输出
  里未必顶格）；③ **凡出现 0 红，先证明"变异跑起来了"再下结论**——最省事的证明是手工
  跑一遍同样的命令，看得到红再回头修脚本。三次翻车的共同教训：0 红的第一嫌疑人永远是
  实证装置本身，不是锁。

- **改一个被广泛扫描的源文件后，「按 RFC 编号挑测试」必然漏面——要按「谁读了这个文件」
  挑**（2026-08-13 实撞）。RFC-287 T8 把 scheduler 的取行前奏收编进 `nodeRunMint`，本地
  按 `rfc287|rfc284|rfc253|scheduler` 选了 691 条测试全绿，推进门禁却红了三条源码锁
  ——它们分别住在 `node-run-mint.test.ts`（RFC-284 的 nextRetryIndex 棘轮）、
  `rfc127-borrow.test.ts`（RFC-132 的 agentOverrideName 锁）、
  `rfc292-trigger-source-locks.test.ts`（冻结上下文相邻锁）里，**文件名与被改动的 RFC
  编号毫无关系**。本仓有大量「A 号 RFC 的锁写在 B 号文件里」的结构守卫，编号选面对它们
  系统性失明。正解是按依赖选：
  grep -rl "services/<改动文件>.ts'" packages/backend/tests/
  `scheduler.ts` 一查就是 91 个文件——那才是真实的连带面。计数型棘轮与「函数体里含
  什么」型的源码锁尤其吃这一刀，因为它们锁的是**文本形态**，任何搬家都会失配。

- **两份 `gate:local` 不能同时跑：它假定独占整机，并发会让一批真起子进程的测试集体超时**
  （2026-08-13 实撞）。门禁的 backend 车道本身就是 4 个并发分片 + quality 车道的 vitest；
  本机再有第二个 session 同时跑门禁，就是 8 分片 + 2 个 vitest，`load average` 冲到 48。
  症状很好认：**每轮失败的集合都不一样**，但耗时全落在 5.5-6.1s 这条带上（bun 默认
  timeout 5000ms），且门禁总时长比上一轮涨两三成。这不是 flaky，也不是被测代码变慢
  ——是那批真起 opencode 子进程的用例本来就贴着 5s，机器一挤就整片翻。
  **判据**（红了先做这一步，再谈修代码）：
  uptime # load average 是不是异常高
  ps -Ao pid,command | grep -E 'bun test --shard|vitest run'
  若看到**不属于自己那次运行**的分片（seed 对不上、cwd 不是自己的 pin worktree），
  就是撞车了：等对方跑完再重跑，别改代码、别加 timeout、更别按「重跑就过」放行。
  反过来，自己跑门禁期间也别在主树跑 `tsc`/`vitest`——同一枚硬币的另一面。
  真正贴线到**无负载下也红**的个别用例（判据：单文件隔离连跑 3 次仍红）才该给显式
  预算，例如 `scheduler-clarify-mid-batch` 那条（真起两个子进程 + 走完重试预算，单跑
  5.4-5.6s，已配 `20_000`）。

- **`git commit --only <路径>` 会连**别人在同一文件里的未完成改动**一起提交——而对方
  引用的新目录多半还没入库，于是你的 commit 立刻带着断链上门禁**（2026-08-13 实撞，
  与 STATE.md 记的 `dacc8280` 索引断链同型）。CLAUDE.md 允许「同一文件混了多人改动一起
  commit」，但那条的前提是**对方的部分自身是自洽的**；当对方正在半途（新 `@/modules/...`
  目录未 `git add`、新列未进 schema），携带就等于替他把断链推上去。
  **判据**：commit 后立刻 `git show --stat HEAD` 对一眼行数——「我只改了 15 行，怎么显示
  122 行」就是它。也可以在提交前 `git diff --stat <路径>` 与自己的改动量比。
  **修法**（未推送时）：`git show HEAD~1:<路径> > <路径>` 取回父版本 → 只叠加自己的改动
  → `git add` + `git commit --amend` → 再把对方的版本按字节 `cp` 回工作树（`md5` 核验
  一致），对方一行不丢。已推送则只能补一个修正 commit，不要 force。

- **在共享工作树上用 `git stash` 做「还原—对比」实验，必须保证还原不会被超时切断**
  （2026-08-13 实撞）。我为了给一批红做归因，stash 掉三个生产文件跑基线，那次跑批撞上
  10 分钟工具超时被杀，**stash 没弹回来**——生产改动凭空消失，若当时直接提交就会丢工作。
  正解：把 `stash push` 与 `stash pop` 放在**同一条不会超时的短命令**里，或干脆别用
  stash——`git show HEAD:<路径> > /tmp/base.ts` 取基线副本做对比，原文件一直不动。
  兜底习惯：任何 stash 之后，下一条命令先 `git stash list` 确认已清空。

- **「变异点要锚对」有个镜像版：断言本身也可能锚错，而且它恒绿、看不出来**
  （2026-08-14 实撞）。写「A 必须出现在 B 之前」这类顺序锁时用了全文
  `indexOf('activeTasks.set(...)')`——而那个字符串在别的函数里还有两处，首个的
  位置永远小于 B，于是断言恒真。连做两轮变异都是 0 红，我一度以为是变异没落地；
  第三轮把真值打印出来才看清：**是断言从一开始就没锁住任何东西**。
  判据与修法：顺序/邻接类断言必须**先把射程限定到那一个函数体**（`indexOf(签名)`
  到下一个顶格 `}`），再在体内取位置；跨函数的全文 `indexOf`/`lastIndexOf` 对
  「同名调用出现多次」的文件天然失效。校验方式也要跟着变——变异后先打印两个
  位置的真值，确认它们的相对关系**确实被翻转**了，再看红不红；否则你验的是一个
  没被改变的条件。

- **共享工作树上「跑完测试立刻提交」比「攒一批再提交」重要得多——别人的
  `git reset --hard` 会吃掉你未提交的一切**（2026-08-14 实撞）。我把 G6 的四处生产
  接线写完、测试全绿，先提交了分类器那半；回头要提另一半时发现**代码不见了**，
  工作树与 HEAD 都查不到。`git reflog` 里只留下一行 `HEAD@{1} reset: moving to HEAD`
  ——并发 session 在同一棵树上做的，事后**看不到被吃掉的内容**（reset 不产生
  dangling blob，未提交的改动直接消失）。
  判据：commit 之后 `git show --stat HEAD` 与预期文件数对不上，或某处代码「明明写过
  却搜不到」，先查 `git reflog | head` 有没有 reset / checkout。
  处置：本仓多人共用一棵工作树，**每完成一个可验证的小步就 commit**（不必 push），
  让改动进入对象库；commit 过的东西 reset --hard 也只是移动 HEAD，`git reflog` +
  `git cherry-pick` 就能捞回来。真要长时间持有未提交改动，先 `git stash push -m`
  或 `cp` 一份到 /tmp。

## 子进程连 system-mock 回环 HTTP 会在部分开发机上超时（RFC-310 实测，2026-08-18）

现象：`startSystemMockSuite()` 起的 mock server（127.0.0.1:随机端口），**同进程 Bun fetch 全通**
（seedCodeHost/snapshot/mrEnsure 正常），但**子进程**（`git clone`、`curl`）打同一 URL 一律超时
0 字节——设 `NO_PROXY` 也救不了（不是代理问题），CI 上无此现象。判定是本机安全策略拦「子进程发起
的回环连接」一类差异。写依赖 mock git smart HTTP 的测试时不要死磕传输层：

- **git 面（clone/push/CAS）改用 mock 服务端的磁盘 bare 仓路径**——`MockCodeHostProject.repoHttpUrl`
  的 `/git/` 后段相对 `realpathSync(tmpdir())` 解析即 `repositoryPath`（file remote 完全等价，push
  后 `syncRefsFromGit` 一样能看到分支）；**API 面（MR ensure/observe）保持真 HTTP**（同进程 fetch 通）。
  样例：`packages/backend/tests/rfc310-pr5-e2e-java.test.ts` 的 `mockRepoDiskPath`。
- 排查此类问题时管道也会骗你：`bun … | tail` / `| head` 在进程未退出前**看不到任何增量输出**（全缓冲），
  会把「挂在 clone」误读成「挂在启动」。后台落文件（`> log 2>&1 &`）再 cat 才是可信的进度面。

## 播种「示例 / 内置」数据（RFC-307 实测，2026-08-17）

装好即有样例是好产品，但**往共享表里播行**牵动的面比想象的宽。四条，全部是跑起来
或 CI 照出来的，读代码读不出来：

- **`builtin: true` 在本仓不是「随产品附带」，是「平台基础设施：列表里隐藏 + 只读」。**
  `excludeBuiltinWorkflows` 把行从所有列表过滤掉，`assertNotBuiltin` 拒绝一切
  修改 / 删除 / 改名 / ACL 变更（**admin 与 `__system__` 也拒**，判据看行不看人）。
  对 fusion 的引擎资源完全正确；从那儿抄给「示例数据」则一次打穿三件事：示例 agent
  根本不出现在任何代理下拉里、示例模板改不动、示例删不掉（于是「可以安全删除」是假话）。
  **想要「公开但可改可删」就不要 builtin**：`ownerUserId` + `visibility: 'public'`。
  注意 `createWorkflow` / `createAgent` 的新建默认是 `private`（RFC-099），public
  此前只能经由 builtin 取得——RFC-307 给 `createWorkflow` 加了可选 `visibility`。
- **新增一行就改变了每个选择器的默认值。** 播一个 `webhook_endpoints` 行 ⇒ 端点下拉
  默认选中它 ⇒ 三个 e2e 分片同时红（`expected "rfc295-picker-endpoint", received
"[demo] sample code host"`）。这不只是测试问题：一个永远收不到投递的端点预选在
  别人接真实 code host 的那块屏上，本身就是陷阱。**先问「这一行到底必须存在吗」**
  ——该例中列无外键、无读路径 join，删掉即可，改测试是治标。
- **「删掉不重播」要靠印记，不能靠判存在。** 判「行还在不在」等于用户删了下次启动
  又长回来，是平台跟用户抬杠。用一个「本安装已提供过」的印记文件（`Paths.demoSeedMarker`），
  且**失败时不写印记**，让下次启动重试而不是留下半套。
- **示例本身要跑得通。** 示例钩子回传 `promptSuffix`，而 `review-shard` 的
  `injectable` 白名单是 `extraContext` ⇒ 运行时必拒。第一个例子跑不通会教错两次
  （一次关于钩子，一次关于「示例能不能信」）。写测试从合同里取白名单去校验示例本身。

## 混合文件一起提交前，先确认**对方那半边引用的东西也在仓库里**（RFC-307 实测，2026-08-17）

仓规允许「同一文件混了多人改动可以一起 commit，只在 message 里写自己的部分」。
但有一类改动一行就打穿全仓构建：`packages/shared/src/index.ts` 里并发 RFC 加的
`export * from './workspaceConvention'`，而 `workspaceConvention.ts` **还未被
`git add`**。本地看不出任何异常（文件就在工作树里），推上去后 CI 上每个依赖 shared
的包都挂在 `Failed to resolve import`——一次 20 个 job 红。

处置：提交共享 barrel / index / 注册表这类**含 `export * from`、`import`、路径引用**
的混合文件前，对别人那几行跑一遍 `git ls-files <被引用文件>`，空输出就说明它还没进
仓库。此时**只移除自己误发的那一行**（对方本地文件原样不动，等作者连同模块一起提），
不要顺手把别人未完成的文件也 `git add` 进来。

## 多处编辑的脚本中途抛错 = 前面几处**一并丢失**（RFC-307 实测）

用一个 python/sed 脚本做 N 处替换时，若第 N 处的 anchor 断言失败而**写文件在最后**，
前 N-1 处全部丢弃。实测后果是「选项声明了、消费点没接上」——即本仓反复出现的
「两半都对、没接上」缺陷类，而且看起来像是自己写漏了。
处置：多处编辑要么**每处独立写盘**，要么在脚本末尾断言「每处都命中」并把失败当红灯
（本次是测试红了才发现）。凡加了新参数 / 新选项，**必须有一条断言它真的改变了行为**，
不能只断言它存在。

## 未激活的页签面板仍然挂载（RFC-169）⇒ `data-testid` 会撞车

`TabPanels` 用 `hidden` 属性藏起未激活面板而**不卸载**（为了保住子组件本地状态）。
后果：同一份组件在多个页签里各渲染一份，DOM 里同名 `data-testid` 有多份，
`getByTestId` 直接报 "found multiple elements"。实测一个 13 步能力在 DOM 里有
**26 张卡片**。处置：给可复用的可视组件加 `testidPrefix`，由调用方命名空间化；
顺带——未激活面板的 query 也照发请求，需要按 `active` 显式 gate，否则打开任意页签
都在替别人取数。

## 大规模删除波：让 `tsc` 给清单，不要用贪婪正则删代码块（RFC-310 PR-10 实测，2026-08-18）

一次删掉 102 个文件 / 2 万行（legacy writer 退役）时，两条做法决定成败：

**① 删除清单由 `tsc --noEmit` 产出，不靠 grep 猜。** 删完生产文件后
`bunx tsc --noEmit 2>&1 | grep -oE "^tests/[a-z0-9-]+\.test\.ts" | sort -u`
就是**精确**的连带清单（88 个 writer 测试一次到位），比「grep 文件名猜哪些测试
是它的」可靠得多——后者必然漏掉间接依赖，而漏掉的那个会在 CI 上红。清单拿到后
再人工分三堆：纯 writer 单测（删）、混合读写（拆）、守卫（见下条）。

**② 删函数/接口块用行边界法，禁止 `[\s\S]*?\n\}\n` 这类贪婪正则。**
`re.sub(r"function foo\([\s\S]*?\n\}\n", ...)` 看起来「删到第一个顶格右括号」，
实际会跨过嵌套结构一路吃到很远——本轮一次误删 776 行（整个页面组件连同
`export const Route` 一起没了，`tsc` 才报出来）。正确做法是按行扫：

```python
a = next(i for i, l in enumerate(lines) if l.startswith('function foo('))
b = a
while lines[b] != '}':      # 顶格闭合行 = 函数结束
    b += 1
del lines[a:b+1]
```

误删后不要试图「再写回去」——`git checkout HEAD -- <file>` 重来一遍最快，
前提是这一波手术**每步都能脚本重放**（所以每步都写成小脚本，而不是手改）。

## 被测对象被删除后，守卫测试有三种正确处置（同上实测）

删 writer 时会连带打红一批**静态守卫**（负向断言、源码文本锁）。它们不是普通
测试，不能无脑删——逐条判：

1. **改指向更强的断言**：原本锁「A 必须经 public 合同调用 B」，A 删了之后
   应该锁「模块 X 对 B 整体零依赖」——收缩后的世界里前者是废话，后者更强。
2. **整删（vacuous 化）**：守卫的全部被测点都随代码消失（例如「15+ 个 code-host
   调用点的 params 命名」在调用点归零后只剩一条 `SITES.length >= 15` 恒红），
   留着只会诱使后人把阈值改成 0——那才是真正的假绿。
3. **登记豁免**：新棘轮扫到的「同名但不同归属」的东西（本轮：capability-templates
   资源自身的 upstream 同步写，与被删的 round writer 无关），在测试里显式
   `exempt` 并写清理由，而不是把正则改松。

配套：删除完成后**补一条退役棘轮**（已删文件不得复活 + 模块内不得再出现写动词 +
权限点不得回到目录），否则「删干净了」只是这一刻的状态，不是不变量。

## 表可以留、写入口必须清零（RFC-310 T105/T108 实测）

退役一个子系统时，「删表」和「删写面」是两个独立决策：

- **写入口一律清零**——包括存储层那些「只剩测试在调用」的 upsert/insert 函数。
  留着一个没有生产调用者的写函数，等于给未来的人留一条把 writer 悄悄接回来的
  路。读面测试需要种数据就**把种子搬进 `tests/helpers/`**（直接写表），生产代码
  里不留入口。
- **表未必要 drop**。判据是「行是否还有审计价值」：运行态数据（锁、重试配额、
  in-flight 意图）可以 drop，产出证据（artifacts、observations）drop 就是不可逆
  的信息销毁。无 writer 的表不再增长，清理更适合走统一的保留期治理而不是一刀
  `DROP TABLE`。裁决写进 plan.md，并**加一条「零生产消费者」棘轮**——重新出现
  消费者是 writer 复活的唯一早期信号。

## 共享工作树上，`git reset --hard` / `git stash pop` 等于删除他人在制工作（2026-08-18 实测，双向各踩一次）

同一 checkout 上多 session 并发时，**所有全树操作都不区分「我的脏改动」和
「别人的脏改动」**。一天之内两个方向各出一次事故：

- **`git stash pop` 弹错条目**：共享树上 `git stash list` 里可能压着别的 session
  几小时前的 WIP。不带参数的 `pop` 弹的是 `stash@{0}`——一次炸出 14 个 `UU`
  冲突。要么别用 stash，要么先 `git stash list` 确认再 `git stash pop stash@{n}`。
- **用 `git reset --hard HEAD` 收场**：它把工作树恢复到 HEAD，**连同别人尚未
  提交的改动一起抹掉**。本次抹掉了对方一处实现门修复+配套测试，症状极隐蔽：
  对方的 commit message 照常描述了那条修复，`git show --stat` 却只有 2 个文件
  而不是 4 个——**内容没了，描述还在**。正确收场是逐文件
  `git checkout --ours/--theirs <冲突文件>`，或 `git checkout HEAD -- <只属于自己的路径>`。

配套的两条自检（互补，一起用）：

1. **commit 后立刻 `git show --stat HEAD`，核对文件数是否等于自己列出的路径数**
   ——少了就是被谁的全树操作吃掉了，多了就是卷进了别人的在制文件。
2. **`git show --stat <自己的 commit> | grep <对方 RFC 关键词>`**——两秒扫一眼，
   比等 gate 红再回溯便宜得多。反向卷入（把对方未提交的半成品带进自己的 commit）
   的典型症状是 typecheck 报「模块声明了 X 但未导出」：测试半边进了提交树、
   `export` 半边还在对方工作树。

**第二种形态：你故意制造的红被别人的门禁撞上（2026-08-19 实测）。** 变异检验
（把真实事故的错值注回去、确认守卫变红）在共享树上会留下一个几十秒的中间态：
产品代码此刻**确实**是坏的。对方恰好在这个窗口跑 `gate:local`，就会拿到一条
「你的文件 lint/format 红」并按归属报给你——两边各浪费一轮排查。

- **做变异检验请挪到分离 worktree**（`git worktree add --detach <tmp> HEAD`），
  共享树上不留故意制造的中间态；同理适用于任何「先弄坏再验证」的手法。
- **收到别人报红时，先问这条红是否可复现**：重跑一次还在，才值得按归属追；
  只出现一次且对方正在编辑该文件，多半撞上的是中间态。

## 前后端各存一份路径常量 + 测试 mock 掉 fetch = 契约漂移无人可见（RFC-310 实测，2026-08-19）

用户报 `no route for /api/code/development-adapters`。根因是五类配置资源的
CRUD 端点由**一个模板函数**（`mountConfigResource(app, deps, { base })`）生成：

- 后端契约注册表按**字面路径**扫描 `routes/*.ts`，看不见计算出来的路径；
- 前端把 base 存在自己的常量表（`CONFIG_KIND_SPECS.apiBase`）里，与后端那份
  没有任何机械联系；
- 页面测试 mock 掉 `fetch`，**用例自己写 URL 匹配**——前后端写成同一个错值时，
  测试照样绿（本次实测：测试里的两处 URL 也是错的，和实现一起错，所以一路绿）。

于是一个前缀写错（adapter 归 integration bounded context，真实前缀是
`/api/integrations/...` 而不是随页面的 `/api/code/...`）就能穿过 typecheck、
lint、单测、`gate:local` 和 CI，直到用户打开页面看到 404。

**判据**：只要「同一个事实在前后端各存一份」，就必须有一条**读对方源码**的对账
测试；`mock` 掉的边界永远不构成契约证明。本仓已有两个同款先例——PR-8 的
`policyFactCatalog`（前端目录静态镜像 + 测试直接 import 后端 domain 对拍）与
本次的 `code-config-api-base.test.ts`（读后端 `mountConfigResource` 的 base
字面量逐条比对）。同样按定式做变异检验：把真实事故的错值注回去，确认变红。

**顺带**：计算路径的端点天然逃过契约注册表。发现这类端点时，要么在注册表里
显式登记（哪怕手写），要么给它补一条别的机械对账——不要只在注释里写一句
「registry 扫不到，故不在此表」就了事（本次就是这么写的，然后事故从这里漏出去）。

**同一天第二次复发后的正解：别再"对账两份常量"，让两边共用一份、并拿真实 app
重放**（2026-08-19）。第二个 bug（`adapter content failed schema: Invalid literal
value, expected 1`）说明漂移不止在**路径**，还在**请求体形状**：前端创建对话框
即兴拼载荷，后端在 create 期 strict parse，两边各自绿着，合起来是坏的。

- 把载荷构造提成 `packages/shared` 的纯函数（本次 `buildDevelopmentConfigCreateBody`
  - `DEVELOPMENT_CONFIG_API_BASE`），**前端调它发请求，后端测试调它打 `createApp`
    起的真实 HTTP app**（真 DB、真路由、真 Zod）。这样漂移不再需要"对账"去发现——
    两边根本没有第二份可漂。
- 判据升级：`mock` 掉的边界不构成契约证明；**读对方源码的对账**是次优解（适用于
  真的不能共用的镜像，如前端不 import 后端包的 fact catalog）；**共用一份 + 真实
  重放**才是首选。
- 断言别停在 201。建完之后用户下一下就是点"发布"，所以发布也要打。本次照打就
  当场照出**另外两个**缺陷：`publishDigitalEmployee` 与 `publishAutomationPolicy`
  都是裸 `schema.parse`，草稿不合法时 ZodError 被兜底成 **500 internal-error**，
  而同族的 action template / verification profile / adapter 都是 `safeParse` + 具名
  422。**规律：同族资源里只要有一个走裸 `.parse`，它就是那个把用户可达的校验失败
  变成 500 的。** 服务层 / 基础设施层抛出的 ZodError 不会自动变成 422——只有路由层
  `parse` 请求体那一处有兜底。
- 判断"这处 `.parse` 该不该改 safeParse"的判据是**数据从哪来**，不是在哪一层：
  解析**平台自己写下的**快照 / 回执 / 已发布 revision，崩了就是内部错误，500 诚实；
  解析**用户手写且写入路径故意宽容**的内容（五类配置资源的 draft 正是如此——
  `revise` 收任意 JSON），那么第一个校验点就是用户点得到的按钮，必须具名 422。
  按这条判据扫全后端的 `.parse(JSON.parse(...))`，命中的就只有上面两处。

**同日第三次复发，形态升级为「测试与实现互相印证的假绿」**（2026-08-19，用户要求
「自己从前台走一遍关键流程」时实撞）。起了独立 home 的 daemon + 内嵌前端逐页操作，
一趟走出两个整页崩溃、一个静默说谎，全部是同一根因的不同长相：

| 现象                                                                   | 前端假设                       | 真实形状                                      |
| ---------------------------------------------------------------------- | ------------------------------ | --------------------------------------------- |
| `/code/assignments` 点「新建指派」白屏 `e.repos.map is not a function` | 四条 useQuery 声明成裸数组     | 列表端点回 `{ items: [...] }`                 |
| 员工详情存草稿后白屏 React error #31                                   | `fallbackTemplateRef` 是字符串 | domain `versionedRef` = `{ id, revision }`    |
| 员工「默认策略」永远显示「—」                                          | `refText` 只认字符串           | 同上（对象 → 静默退化，**不报错，只是说谎**） |

三处的共同结构是**测试与实现一起错**：页面测试 mock 掉 fetch、fixture 照着前端的
错误假设造数据（裸数组、`'id@rev'` 字符串），于是两边互相印证、全绿到用户点开为止。
**这比单纯漏测更难发现——测试越多越像有覆盖。**

- **fixture 必须被生产者的 schema 裁定，不能由消费者的想象来写**。落地方式：前端
  测试直接按相对路径 import 后端 domain schema，对 fixture 跑一次 `safeParse`
  （本仓已有先例：`code-policy-pages.test.tsx` 拿后端 domain 对拍 fact catalog）。
  变异检验：把旧的字符串形态喂进去，schema 会逐字段点名——那正是事故形态。
- **判据表宁可实测、不要启发式**。给「哪些端点回 `{items}`」写扫描器时，第一版
  从后端源码推，结果把 `/api/agents`（真·裸数组）误判成 items 形状，差点让人去
  **改正确的代码**。改成逐条 curl 真实 daemon 建表 + 守卫内常驻一条判据函数自检
  用例（它当场照出判据函数漏掉单行 interface 的洞）。
- **`api.get<T>` 的 T 是给编译器讲的故事**：`api.get` 回 `unknown`，泛型是作者
  自己填的断言，填错了 TypeScript 一声不吭。需要真保障就上运行时 `Schema.parse`
  （RFC-311 的 `/repos`、`/tasks` 走的就是这条路，形状不符当场抛且 mock 造错也红）。
- **实践**：交付一个有 UI 的 RFC，**自己起 daemon 从前台走一遍关键流程**。本轮
  三个缺陷没有一个能被 typecheck / lint / 单测 / e2e / CI 拦住，全部是"点开就见"。
  起法：`AGENT_WORKFLOW_HOME=~/aw-<slug>`（别放 `/tmp` symlink 下）+
  `bun run build && bun run build:binary` 后跑 dist 里的二进制（vite dev 的
  `.daemon.info` 只认默认 home，且端口固定，多人并发时会串到别人的 daemon）。
  首个管理员用 CLI 建（`user create --admin --password`），会话用
  `POST /api/auth/login` 换 token 后以 `#aw_session=<token>` 片段注入前端——
  全程不必在浏览器里手输凭据。

## 「探测端口 → 关闭 → 再绑定」在并发分片下会被抢走（2026-08-19 门禁实撞）

`gate:local` 的 backend 车道跑 **4 个并发 shard**，机器上还常有别的 session 在跑自己的门禁。
凡是走「`net.createServer().listen(0)` 拿到端口号 → `close()` → 再拿这个号去
`Bun.serve({ port })`」的测试，**probe 关闭到重新绑定之间有一个真实窗口**，任何并发进程都
可能先一步占住它。

现场：`packages/backend/tests/rfc269-webhook-code-host-context-e2e.test.ts:105-117`。用例红在
`expect(terminal).toMatchObject({ outcome: { status: 'done' } })`，实际收到
`code-host-http-error: POST /api/v4/projects/…/notes → HTTP 503`。**决定性判据是那个桩对任何
请求都返回 `201`——它根本产不出 503**，所以那个 503 必然来自**占了同一端口的别的服务**。
单跑 3/3 绿，只在分片并发下偶发红。

- **已修（同日）**：那个「Bun 1.3.13 在 macOS 上拒绝 `Bun.serve({ port: 0 })`」的前提
  **实测已不成立**——同版本 bun 上 `Bun.serve({ hostname:'127.0.0.1', port: 0, … })` 正常
  返回分配到的端口。于是两处 `probe → Bun.serve` 站点（`rfc269-webhook-code-host-context-e2e`、
  `rfc238-mcp-runtime-test-real-e2e`）改为**让 Bun 自己要端口、下游读 `server.port`**，
  helper 整个删掉（净 −22 行）：绑定与占用不可分割，窗口从根上消失，4 路并发实跑 0 fail。
- **第三处 `e2e/harness.ts` 不适用**，别照抄上面的改法：它把端口传给**外部编译好的 daemon
  进程**，必须事先定号（进程没法反过来告诉你它绑到了哪）。要根治得让 daemon 自报端口。
- **通用教训（同日两个独立实例，故立为规则）**：**带前提的规避写法，会把「当时某个环境/
  版本的缺陷」固化成永久前提，然后被所有人照抄，而没人再验那句前提。**
  - 实例一（本条）：源码注释「Bun 1.3.13 在 macOS 上拒绝 `Bun.serve({port:0})`」——一条
    `bun -e` 就推翻，代价是一条会随并发度放大的门禁假红。
  - 实例二（RFC-310 session 同日实撞）：计划文档里的「本机受限执行环境起不了 listener，
    由 hosted CI 收口」——真去跑了一次发现同一棵树上 system mock 与编译后 daemon +
    Playwright 都起得来；那句话的直接后果是**两条 e2e spec 写完从未被执行过**，头三个
    testid 在前端根本不存在。
  - **判据**：前提写在注释里还是计划里都一样——**动它之前先花 10 秒实测它还成不成立**。
    代价通常是一条命令，而不验的代价是「所有人绕着一个已经消失的问题写代码」。
  - **这条规则最有说服力的地方**（由实例二的当事人指出）：两次验证的成本都是「跑一次
    **已有的**东西」——一条 `bun -e`、一次已经写好的 mock 套件与 Playwright——**比写下
    那句前提本身还便宜**。所以**不验的理由从来不是成本，是没想到要验**。这也说明它不能
    靠「更自觉一点」来解决，得靠把「验前提」钉进流程：凡引用一句前提来决定**不做**某事
    （不这么写、不在本机跑、不覆盖某条路径），就在同一处写下**你是怎么验的**。
- **排查提示（这条最省时间）**：被抢的那一半才报 `EADDRINUSE`；**先绑成功、而对面连到了别人**
  这一半只会看到「语义离谱的响应码」。所以一旦看到**桩不可能返回的状态码**，先怀疑端口串了，
  别去追业务逻辑。
- **必须先定号再交给子进程时（2026-12-27，发布升级夜跑）**：窗口不是“关闭到绑定的一瞬间”，而是子进程的整个启动——
  daemon 迁移完才绑端口，可以是几十秒，这期间系统会把同一个号码再发出去。两件事都要做：同一进程里发出去的号码记住，
  到那个子进程退出才放回；**“端口上有人答 `/health`”不算就绪**，那可以是任何一个 daemon，要认只有自己的子进程才给得出的
  证据（它自己输出的 `listening url=…` 那一行）。daemon 的令牌不能当这个证据：建了管理员之后，它自己也对令牌答 401。
  子进程因端口被占而退出时换一个号码再起、次数有上限，报错里写明端口。写法见 `scripts/release-upgrade/lib/daemon.ts`。

## `bun run dev` 的后端每次热重载都换端口，Vite 代理随即失效（2026-11-26 实撞，已修）

- **症状**：`bun run dev` 起来后页面正常；后端任何一个源文件保存之后，`localhost:5174` 上所有 `/api` 请求都是
  500，Vite 日志里是 `http proxy error … connect ECONNREFUSED 127.0.0.1:<第一代的端口>`。直接访问
  `.daemon.info` 里的新端口是通的。多个会话同时改后端时，几分钟内必然出现。
- **原因**：没有配置端口时监听端口是 0（随机）。dev 的热重载（`bootstrap/developmentReload.ts`）是“停掉上一代、
  再起一代”，于是每一代都重新要一个随机端口；而 `packages/frontend/vite.config.ts` 只在 Vite 启动时读一次
  `.daemon.info`。进程号没变，地址变了。
- **修法**：重载的那一代去绑上一代公布过的端口（`developmentListenPort`）。配置了端口（`--port`、部署档案、
  `config.json` 的 `bindPort`）时照旧用配置的。上一代的端口万一被别的进程占了，就退回随机端口——这时 Vite
  仍会失效，重启 `bun run dev` 即可。
- **这里用了“先看端口是否空闲、再绑定”，与上一节的教训并不冲突**：检查与绑定是同一进程里紧挨着的两条语句
  （`startCommand` 里 `developmentListenPort` 之后就是 `serveDaemon`，中间没有 `await`），只有别的进程恰好在这
  几微秒里占走端口才会出事，而那时绑定会直接报 `EADDRINUSE`、这一代启动失败，下一次重载发现端口被占就改用
  随机端口——不会像上一节那样悄悄连到别人的服务。没有改成“直接绑、失败再退”，是因为 `serveDaemon` 里那条
  `Bun.serve` 语句被 `rfc213-dev-startup-root-inverse` 与 `rfc370-daemon-host-root-wiring` 两处守卫按原样锁着。
- **还剩的一种情况**：单独在 `packages/frontend` 下起 Vite、另起 daemon 时，Vite 仍然只在启动时读一次地址；
  daemon 进程重启换了端口，要重启 Vite。
- 回归用例：`dev-reload-cli.test.ts`（真实 `--hot` 进程，保存一次源文件后 `.daemon.info` 的地址不变）、
  `dev-reload.test.ts`。

## 在 `bun run dev` 的环境里跑真实任务时，别同时改后台源码（2026-11-27 实撞）

- `bun run dev` 的后端是 `bun --hot`：`packages/backend/src` 或 `packages/shared/src` 里任何被入口引用的文件一保存，
  就“停掉上一代、再起一代”。**正在执行的节点运行会被打断**（任务变成中断，要恢复或重试；数字员工的轮次会失败或受阻），
  已经花掉的模型调用白费。测试文件、`docs/`、`design/` 不在入口的引用链上，改它们不会重载；前端源码走 Vite 的
  HMR，也不会重载后端。
- 做法：要在这种环境里验证真实任务，先把后台代码改完，再发起任务；任务在跑的时候只改测试和文档。不得不改后台
  源码时，先等所有任务停在等待人或已结束的状态。
- 盯任务的脚本要容忍后端短暂连不上：重载的几秒里请求会 `ECONNREFUSED`。本次一个只捕获 HTTP 错误的轮询脚本在
  重载时直接退出，随后“七分钟没有变化”的结论其实只观察了 30 秒。**轮询脚本每条输出都带时间戳，结论以时间戳
  为准，不以“大概过了多久”为准。**

## macOS 上别给**本进程还开着的 SQLite 库文件**加硬链接：之后每次读都报 `disk I/O error`（RFC-626 实撞，2026-11-27）

- **现象**：自动升级在冻结、离线升级都完成之后，第一次读工作副本就以 `disk I/O error` 结束（`SQLiteError`，
  `code: 'SQLITE_IOERR_VNODE'`，`errno: 6922`）。报错点离原因很远：出错的是读，肇事的是此前对同一个文件做的一次
  `linkSync`。本机全量套件里约 120 条用例（全部发布升级矩阵、全部断点续做）因此一起红。
- **原因**：Bun 在 macOS 上用系统自带的 SQLite（`sqlite_source_id()` 以 `apl` 结尾），它盯着已打开库文件的 vnode：
  文件的**硬链接数变了**（新增一个硬链接、删掉任意一个名字）或文件本身被改名之后，已打开的连接此后的读取全部失败。
  `fsync`、`utimes`、给父目录改名都不触发。Linux 与 Windows 上 Bun 用自带的 SQLite，没有这个行为——所以这类代码
  **在 CI 的 Linux 分片上是绿的，只在 macOS 上红**（本机与 macOS 夜间）。
- **处置**：要让一个大文件「多一个名字而不多占一份空间」，macOS 上用写时复制克隆
  （`copyFileSync(src, dst, constants.COPYFILE_FICLONE_FORCE)`：APFS 上与硬链接一样快、不占新空间，但是一个新的 inode），
  其它平台才用硬链接。仓内的统一入口是 `platform/persistence/migration/freeze/shareFile.ts`。克隆之后「是不是同一个文件」
  不能再靠 inode 判断，要由登记方自己记住（`fileJournal.ts` 的本地工件库即如此）。
- **量磁盘时的连带坑**：`du` 把克隆出来的文件按完整大小各算一遍（它不知道块是共享的）。APFS 上量「新增占用」要用卷的
  `df` 已用量前后差，否则同一份数据会被数成两三份。
- **最小复现**（任意 macOS，`bun run`）：建库 → 只读打开并查一次 → `linkSync(库, 另一个名字)` → 再查一次即报错。

## 估算一个 SQLite 库要占多少空间：按有效数据量，别按文件大小（RFC-626，2026-11-27 实测）

- **事实**：用了几个月的库里空闲页可以占绝大部分。参考实例的 `db.sqlite` 是 24.7 GB，有效数据只有 1.07 GB；`VACUUM INTO` 出来的副本、
  转换的暂存库、新库都只跟有效数据量成比例。
- **踩法**：升级前的空间检查按文件大小乘倍数，估出 151.8 GB，当时可用 153.4 GB——只差 1.6 GB 就会以「空间不足」拒绝，而实际新增占用的峰值只有约 16 GB。
- **做法**：有效数据量 =（`page_count` − `freelist_count`）× `page_size`，三个 `PRAGMA` 都是读文件头，与库的大小无关；PostgreSQL 取 `pg_database_size`。
  仓内实现在 `platform/persistence/migration/freeze/capacity.ts`。手工查：
  `sqlite3 db.sqlite "select (page_count - freelist_count) * page_size from pragma_page_count, pragma_freelist_count, pragma_page_size"`。

## PostgreSQL 一条语句最多 65535 个绑定参数：分批要按「行数 × 列数」，别按固定行数（RFC-626 实撞，2026-11-27）

- **现象**：把旧库逐表拷进 scratch 库时每批固定 1000 行，`tasks` 有 70 列，一批就是 70000 个参数；行数一过 1000 整个升级失败，
  报出来的还是一句没有内容的 `source-blocked`（驱动抛的不是 `Error`，文案成了 `[object Object]`）。参考数据只有 537 个任务，所以一直没撞上。
- **做法**：每批行数取 `min(上限, floor(参数预算 / 列数))`，预算留出余量（仓内拷贝用 60000、写新库用 30000）。列数多的表自然变成小批，
  列数少的表不受影响。凡是「多行 `VALUES`」的写路径都适用，不只是迁移。
- **连带**：把驱动或第三方库抛出的东西变成文案时，别假设它是 `Error`；仓内统一用 `platform/errors/errorText.ts`。

## `bun:sqlite` 的 `Database.query()` 会缓存语句：和 DDL 交替执行时慢一个数量级（RFC-626 实测，2026-11-27）

- **现象**：识别旧库属于哪个发布版本时，要在一个空库上逐条重放冻结迁移链，每放一条读一遍目录（上千条各不相同的 `PRAGMA`）。
  读用 `database.query(sql)` 时，变慢的不只是读，**迁移本身的 DDL 也慢了约 10 倍**。
- **原因与复现**：`query()` 把预编译语句留在连接的缓存里，连接上留着的语句越多，之后每条改结构的语句越慢。最小复现（内存库，
  250 轮「建一张表加一个索引，再读一遍已有各表的 `PRAGMA table_xinfo`」）：读用 `query()` 时 DDL 合计 130～165 ms、读 103～108 ms；
  读用 `prepare()` + `finalize()` 时 DDL 13～14 ms、读 58～60 ms（macOS，Bun 1.4.3）。
- **做法**：在「读很多条不同的语句」与「改结构」交替的循环里，读用 `database.prepare(sql)` 加 `finalize()`（仓内例子：
  `platform/persistence/migration/supportedSources.ts` 的 `readOnce`）。只读不改结构的路径不受影响，继续用 `query()`。

## 常驻内存的一次上跳，先用小基准单独复现再归因（RFC-626 实撞，2026-11-27）

- **踩法**：升级的常驻内存在备份那几秒里上跳约 1.9 GB，那一步恰好在给 3.7 GB 的文件流式算摘要，于是归因给了读取流，
  改成固定缓冲区并写进了文档。之后单独量：同一台机器上对 3.5 GB 文件流式算摘要，最大常驻只有 59 MB（固定 4 MiB 缓冲区 24 MB，
  后者快约 1.5 倍）。换掉之后那一步照样上跳。真正的原因在同一时段的另一件事：执行步把计划步刚写出的 177 MB 内容清单（82.8 万条）
  重新解析成第二份对象，备份又用 `canonicalSchemaJson` 把它整份序列化一遍（排序拷贝每个条目，再拼成一个字符串）——
  小基准里序列化一次就让常驻多出约 0.6 GB。
- **做法**：看到常驻内存的台阶，先把那一刻在做的几件事各自写成几十行的小脚本单独量（`/usr/bin/time -l` 加 `process.memoryUsage()`），
  确认是哪一件再改、再写文档。回收时机也会改变读数：一次碰巧发生的完整回收能把台阶抹掉，去掉别处的垃圾之后台阶反而出现。
- **量内存时的连带坑**：macOS 上 `/usr/bin/time -l` 的 `maximum resident set size` 把运行时预留但没写过的页、已释放未归还的页都算进去，
  与「实际用了多少」可以差几个 GB；要看实际用量取同一份输出里的 `peak memory footprint`。两者都报，别只报一个。

## `agent-workflow <子命令> --help` 不是帮助：`start --help` 会直接启动守护进程（RFC-626 实撞，2026-11-27）

- **现象**：想看 `start` 的参数，执行了 `agent-workflow start --help | head -20`。子命令不认 `--help`，进程照常启动——没设
  `AGENT_WORKFLOW_HOME` 时用的是默认家目录 `~/.agent-workflow`，也就是本机的开发环境：拿锁、开库、跑完全部启动步骤、开始监听，
  直到 `head` 关掉管道才退出。启动步骤会写库（内置岗位模板、启动恢复任务等）。
- **做法**：查参数读源码（`packages/backend/src/cli/` 与 `bootstrap/daemonStart.ts`），不要对二进制试 `--help`。在测试用的二进制上运行任何子命令，
  命令行里都显式带 `AGENT_WORKFLOW_HOME=<一次性目录>`。

## 本机 GitLab 是明文 HTTP 时，数字员工推送报“could not read Password”（2026-11-27 实撞）

- **症状**：数字员工在“提交 MR”受阻，原因是 `repository-push-authentication-failed · fatal: could not read
Password for 'http://***@127.0.0.1:8929': terminal prompts disabled`。代码平台连接已配置，“测试连接”通过。
- **原因**：仓库地址是 `http://` 时，只有代码平台连接上配了覆盖这个地址的**传输映射**（`transportMappings`，
  其中 `httpBaseUrl` 以 `http://` 开头），平台才把它当作自己托管的端点、用平台令牌推送
  （`packages/shared/src/repository-transport.ts` 的 `resolveManagedRepositoryHttpEndpoint`）。没有映射时走不带
  凭据的旧路径，git 于是去问本机的凭据配置。报错里出现“Password”而不是“Username”，是因为本机全局 git 配置
  恰好给这个主机设了用户名（`git config --global --get-regexp 'credential\..*8929'` 可以看到），与平台无关。
- **修法**：`PUT /api/code-hosts/gitlab` 时带上
  `transportMappings: [{ sshHost, sshPort, httpBaseUrl: 'http://<host>:<port>' }]`（设置页的代码平台里也能填），
  然后在事项上点“恢复”。`https://` 的代码平台不需要这一步。

## 生产代码里不要直接写 `setInterval`：裸定时器站点有账本守卫（2026-11-27 实撞）

- 要一个固定周期的定时器，用 `platform/background/intervalTimer.ts` 的 `startInterval({ owner, everyMs, tick })`
  （RFC-529），停用 `stop()`。后台维护类的周期任务用 `startMaintenanceTicker`。
- 直接写 `setInterval(` 会同时撞两条**扫描整棵源码树**的守卫：`tests/architecture/rfc376-structural-guards.test.ts`
  的 `direct-setinterval-sites` 账本（逐站点登记，只降不升），以及 `rfc317-stale-assertion-invariants.test.ts`
  第 ⑥ 条。
- 这类守卫不引用被改的文件名，“只跑引用了我改的文件的用例”发现不了：本次给升级子进程的转发加了一个裸定时器，
  相关用例 53 条全过就推了，推完才想起去查。**改了生产代码，推之前把 `tests/architecture/` 整个目录跑一遍**
  （本机分 4 组约 10 分钟），比等一小时 CI 再回来修便宜得多。

## zsh 里别把变量叫 `GID`、`UID`（2026-11-27 实撞）

本机的 shell 是 zsh，`GID`、`UID`、`EGID`、`EUID` 是整数型的特殊参数。`GID=$(…取一个 ULID…)` 会被当成算术
表达式求值，报 `bad math expression: operator expected`，整条命令不执行。脚本里的临时变量换个名字。

## mock IdP 重启后所有 OIDC 登录失败：`kid` 不变 + 长寿 JWKS 缓存（2026-08-22 实测）

`bun dev` 的开发登录服务（`packages/system-mocks/src/dev-auth`）第一次跑通后，**重启这个
进程**再点登录，daemon 一律回 `Login failed / The id_token signature or claims could not be
verified`——而同一份代码首次运行完全正常。

- **根因是两边各自合理的缓存对撞**：`OidcMock.create()` **每次启动新生成一对 RSA 密钥**，
  但公钥的 `kid` 是硬编码的 `system-mock-key-1`（`packages/system-mocks/src/oidc/server.ts`）；
  daemon 侧 `getJwksInstance(jwksUri)`（`packages/backend/src/modules/identity-access/infrastructure/oidc/endpoints.ts`）
  **按 `jwks_uri` 缓存一个 jose `RemoteJWKSet`，生命周期与进程同长**。jose 只在
  「找不到匹配的 kid」时才回源刷新——现在 kid **找得到**，只是密钥换了，于是它拿旧公钥去验新
  签名，永远失败，且 `PATCH /api/oidc/providers/:id`（重存同一 issuer）**清不掉**这个缓存，
  只有重启 daemon 才行。
- **修法（现行）**：让每个 dev-auth 进程用**自己的 issuer 路径**（`/oidc/<8位随机>`），
  于是 `jwks_uri` 与 discovery 缓存键都是新的，daemon 下一次登录自然取到新公钥；provider 行在
  种子阶段被重新指向新 issuer，**已种好的身份挂在 provider 行上、不受影响**。
  回归锁：`packages/system-mocks/tests/dev-auth.test.ts` 的「every process gets its own issuer
  path」（把前缀改回固定 `/oidc` 立刻红）。
- **通用判据**：**换密钥必须换 `kid`**。任何自建/mock 的签名端（IdP、JWT 签发、webhook 签名）
  一旦「密钥随进程重生成、标识符却写死」，对端只要缓存了密钥集就会进入这种「重启才好」的
  伪灵异状态。看到「首次通、重启必挂、重启对端又好了」，先查两边的 key id 与缓存生命周期。

## Vite 的代理简写改掉 `Host`、又不转发 `X-Forwarded-*`：开发态单点登录回到 daemon 端口（2026-10-29 实撞）

`'/api': target` 在 Vite 里等于 `{ target, changeOrigin: true }`（`vite/dist/node/chunks/dep-*.js`
的 proxy 中间件）：daemon 收到的 `Host` 是它自己的地址，也没有 `X-Forwarded-Host`。没配
`publicBaseUrl` 时，daemon 按「config → X-Forwarded-\* → Host」推算对外地址（`routes/publicOrigin.ts`），
于是登录页「身份提供方」按钮发出的 `redirect_uri` 指向 daemon 端口。开发模式下 daemon 不提供页面，
登录完落在 `{"code":"route-not-found","message":"no route for /tasks"}`。dev-auth 一键登录页（7460）
不受影响：它在服务端走完授权，再把回调改写到 Vite 上。

- 现在代理表在 `packages/frontend/devProxy.ts`，`/api` 带 `xfwd: true`；回归用例
  `packages/frontend/tests/dev-proxy.test.ts`。
- 按转发头推算对外地址的功能（OIDC 回调、`/.well-known/mcp`、文档里的示例地址）在开发态都靠这一点。
  新增这类功能时，从 5174 实际走一遍，别只从 daemon 端口测。

## 给 `bun dev` 加常驻子进程：Ctrl-C 会带走它，父进程被强杀不会（2026-08-22 实测）

`bun run --filter '*' dev` 把各包的 dev 进程放在**同一个前台进程组**里，所以终端 Ctrl-C
（组 SIGINT）能到达每一个——实测 dev-auth 子进程随组退出、端口立刻释放。但这只覆盖了信号
**传得到**的那一半：

- `kill -9` 掉 `bun run --filter '*' dev` 父进程（或父进程自己崩了）→ 子进程**存活并被
  reparent 到 pid 1，端口继续占着**（实测：`54796 1 bun run src/dev-auth/cli.ts` + LISTEN），
  下次 `bun dev` 撞 EADDRINUSE，而占用者是十分钟前自己启动、早已忘掉的进程。
- 关终端窗口发的是 **SIGHUP** 不是 SIGINT，只注册 SIGINT/SIGTERM 的进程正好漏掉这一种。
- `server.close()` **不等于**端口马上释放：浏览器留着的 idle keep-alive 连接会把它吊住到超时。
  必须自己记下活动 socket 并在关闭时 `destroy()`，再加一个「到点硬退」的兜底。

定式（`packages/system-mocks/src/dev-auth/lifecycle.ts` 是现成实现）：常驻 dev 子进程一律
①注册 SIGINT/SIGTERM/**SIGHUP**；②起一个孤儿看门狗——启动时记下 `process.ppid`，之后轮询
「ppid 变了」**或**「原 ppid 用 signal-0 探不到了」，任一成立就自杀（bun 1.3.13 实测两个信号
都可用；启动时 ppid 已经是 1 的 nohup/launchd 场景要跳过，否则会误杀故意 detach 的实例）；
③关闭时销毁存量 socket + 限时硬退；④端口被占时打印**人话补救命令**而不是 EADDRINUSE 栈。
回归锁见 `packages/system-mocks/tests/dev-auth.test.ts` 的 `process lifecycle` 一组（含一条
真起进程、杀父、断言孤儿自退的用例，把看门狗关掉立刻红）。

## `bun dev` 的三个端口互不相关：一个撞了另外两个照起，于是残留叠层、报错越滚越多（2026-08-23 实撞）

`bun run --filter '*' dev` 并发起三个包，各占一个端口：backend 7456、frontend(vite) 5174、
dev-auth 7460。**`--filter` 不做联动**——某个包因 EADDRINUSE `Exited with code 1` 时，另外两个
照常起来并留在前台。于是失败一次的结果不是「没起来」，而是**起来了一半**，下一次再跑就叠上
一层，报错条数每轮增加。

本次实测的形态：用户 14:26 那次 backend 死了（撞更早一个 daemon）、vite+dev-auth 活着；我
14:32 再跑，backend 抢到 7456 起来了、vite+dev-auth 撞上前一次的残留双双退出。**两次的存活
集合正好互补**，页面居然还能用，掩盖了「有两棵半死进程树」这个事实——从终端里看只是「一堆
报错」，看不出报错分别属于哪一次。

- **判据**：报错读不出所属，直接按端口反查属主，不要按日志顺序猜：
  `lsof -nP -sTCP:LISTEN -iTCP:5174 -iTCP:7456 -iTCP:7460`，再 `ps -o ppid= -p <pid>` 把 pid
  归到各自的 `bun dev` 树。`ppid=1` 即孤儿残留（成因见上一条）。
- **清理**：先杀整棵树再重起，别只杀占端口那一个——同树的兄弟还活着，下一轮继续叠。
  按 pid 精确杀；**禁止 `pkill -f bun`**：树上常并行跑着别的 session 的 `test-backend-sharded.ts`
  分片、`mock-gitlab.ts`、opencode serve 等，会被一起误杀（本仓多人并发，见 §git / 多人协作）。
  实在要按模式杀就限定到具体入口：`dev-auth/cli.ts` / `bin/vite` / `--watch src/main.ts`。
- **验收**：三个端口全空再起，起后确认三条 ready 行都在（backend `listening url=`、vite
  `Local:`、dev-auth `ready — open …`）。**只看到「ready」不够**，缺哪条就是那个包又没起。
  backend 的 `/api/health` 返 **401 是正常的**（需 token），别当成故障继续排查。

## 守卫的自证：三条会让「护栏一直绿」的判据陷阱（RFC-317 B1-d / B2-a 实测，2026-08-23）

- **`git cat-file -e <sha>` 证明不了「这个 SHA 在当前历史上」**。它只证明**对象还在本地仓库里**——rebase
  前的那个 commit、被丢弃的 stash、别人 force-push 掉的分支尖端，对象统统还在。本仓 trunk-only + 频繁
  `pull --rebase`，「记进文档 / 账本的 SHA 是 rebase 前的本地 SHA」是常态事故：本人写的守卫初版用
  `cat-file -e` 判，变异回那个从未 push 过的 SHA **照绿**。判可达性必须
  `git merge-base --is-ancestor <sha> HEAD`（或 `… origin/main`）。同一坑的另一面见 §git / 多人协作
  「接到跨 session 关于远端状态的断言」。
- **「守卫导出一个数、清单 import 它来断言」这个形状在本仓不可实施**。清单测试要读到那个导出就得
  `import` 该 **test 文件**，而 import 一个 test 文件会把它的 `describe/test` **重复注册**一遍（前端
  vitest 还会连带拖起 jsdom setup）。想做「守卫的守卫」只有两条路：①守卫在自己文件里断言，清单用
  **AST** 读出那个断言并两向钉死（RFC-317 T13 采用——下限就写在用它的地方，被调低会红）；②把判据抽到
  一个**非 test 模块**（如 `tests/architecture/census.ts`），守卫与清单各自 import 它。写 RFC 时别再把
  ①②之外的形状写进设计。
- **写进文档的纪律不落成机器账本就会退化**。「负扫描必须配反向自检 / 语料非空断言」这条早在本文件
  §测试 / CI 记着（RFC-304 T11），但 2026-08-23 实测：**37 个枚举文件的守卫里只有 14 个真有语料下限**，
  且缺的恰恰是最吃重的几条（`rfc294-architecture-preflight` / `rfc305-architecture-lock` /
  `rfc284-spawn-site-ratchet` / `ux-source-ratchets`）。把 `rfc294` 的扫描根指到一个不存在的目录，它
  6 条测试里 **5 条照绿**。现在由 `packages/backend/tests/architecture/rfc317-guard-corpus-floor.test.ts`
  强制：凡枚举文件的守卫必须断言语料下限，下限两向钉进 `architecture/guard-manifest.json`，**静默调低也红**。

## 写「判据的判据」时，判松比判紧更危险（RFC-317 B2-b 实测，2026-08-23）

给守卫写元判据（「这条守卫有没有负 fixture」「它扫了多少语料」）时，判据本身会犯两个
方向的错，代价**不对称**：

- **判紧**（把合格的判成不合格）：表现是一堆假红，很吵，但当场就被发现。真实伤害是它
  会逼着后来的人**把代码写成判据认得的样子**——本末倒置。实测三版都栽在这里：要求断言
  里语法上出现顶层 matcher 名字，于是 matcher 藏在局部 `probe()` 里、藏在 describe
  作用域 helper 里、藏在 `Object.fromEntries` 外壳下的合格 fixture 全被判成缺失。
- **判松**（把不合格的判成合格）：**没有任何症状**。缺 fixture 的守卫凭空达标，元判据
  自己成了新的假绿源——而它看起来正在工作。实测：只把**顶层**名字算作「语料」，于是
  `const offenders = files.filter((f) => readFileSync(f).includes('function describeError('))`
  里的 `offenders` 被当成「fixture 载体」（初始化式里确实有一段像源码的字面量），
  `expect(offenders).toEqual([])` 这条彻头彻尾的**规则**断言被记成「这条守卫有负 fixture」。
  一次改动让「达标数」从 26 跳到 33，看着像大丰收，实际是判据塌了。

**定式**：①元判据每改一版，把**这一版的错法**固化成 fixture 留在测试里（两个方向都留），
下一版回归会当场红；②「达标数突然变好」要当成可疑信号去抽查具体被判为达标的那几条，
而不是当成进展；③涉及数据来源传播（这个值是不是来自真实语料）的判据要跑到**不动点**，
只看一跳会让 `files → offenders → filtered` 链条后段脱管。

## 负 fixture 里的伪造样本仍然是仓里的真实文本（RFC-317 B2-b 实测，2026-08-23）

给守卫写「把伪造违规喂给自己的 matcher」类 fixture 时，那段伪造样本**是**仓库里的
真实字符，别的源码扫描型守卫照样看得见。实撞：给 `agent-multi-grep-guard` 写 fixture
时样本路径随手写成 `'packages/backend/src/services/scheduler.ts'`，该文件本就调
`readFileSync`，于是同时满足 `rfc287-t1-scheduler-source-lock-inventory` 判据的两支
（读文件 + 点名 scheduler.ts），被判成一条新的「scheduler.ts 源码文本锁」，钉死清单不
再相等、全量门禁转红。

- **正确处置是改 fixture，不是改清单**。那个文件并不锁 scheduler.ts 源码，把它加进清单
  等于让清单开始说谎——而清单说谎正是它存在要防的事。
- **写样本时避开其它守卫的 needle**：文件路径、退役标识符、错误码字面量这类高辨识度
  字符串最容易撞。拿不准就用一个明显与本守卫无关的名字。
- 反过来看这也是钉死清单的价值实证：**一个纯属巧合的字符串**都能让它发现有东西变了。

## 棘轮用 `<=` 会留下「免费槽位」（RFC-317 T18 实测，2026-08-23）

「计数只许降」的棘轮写成 `expect(count).toBeLessThanOrEqual(cap)` 时有个反直觉的漏洞：
某个文件**收敛**到低于快照之后，差额就变成了**可复用的免费槽位**——下一个人再把违规
加回来不会红。实测 `rfc217` G5 漏了 3 个（两个文件都已收敛到 0，账本却还许 1 和 2）。

同一条棘轮的另一半漏洞是 `?? Infinity`：给某个目录「不设上限」。「新增的比较必须落在
`strategies/`」是**放置规则**，不等于放进去就不用记账——不记账就没人知道那里长了多少。

**定式**：计数型棘轮一律写 `toEqual`（逐字相等）。增了是新违规，减了是收敛——**两个方向
都要改账本**。「收敛也要改一行」听起来烦，但那一行正是收敛发生过的唯一记录；省掉它，
省下的额度就留给了下一个违规。

## 死豁免是空白许可证，不是多余的一行（RFC-317 T19 实测）

按**文件**记的豁免表（`allowlist.has(rel) ⇒ continue`）里，一旦某文件的违规被清掉而
豁免留着，那一行就从「记录一处已知例外」变成「该文件永久免检」——以后在那个文件里新长
出来的同类违规会被直接跳过，扫描永远报零，而且**不会有任何测试转红**，所以谁都不知道。

实测 `rfc143` 的三条豁免里有两条已经这样了。**定式**：豁免表必须配 stale 检测——每条
豁免都要仍然对应一处真实违规，否则当场红、强制删除。清违规和删豁免必须同批发生。

## 别用正则判定散文，一句断言和它的否定长得一模一样（RFC-317 T20 实测）

想检查「注释里声称存量债已入账」这类约定时，正则找措辞是行不通的：把一条过期声明
**改正**成「……已落地，账本里不再有本规则的条目」之后，那段话仍然命中同一个正则。
断言与其否定共享几乎全部关键词。

**定式**：要机器判定的东西就给它一个**机器标记**（`@ledger KNOWN_VIOLATIONS` 这类），
把散文留给人读。标记与事实双向钉死（有标记必须有条目、有条目必须有标记），两个方向
都能红。顺带一条：从配置文件里取「某声明对应的注释」时按**块边界**取，别用「上下固定
行数」的窗口——规则挨着排，窗口几乎必然串到隔壁那条去（实测误判过一条）。

## 共享工作树的 index 是共用的：裸 `git commit` 会把别人暂存的东西一起提交（2026-08-23 实撞）

精确 `git add <file>` **挡不住**这件事。共享树上别人可能早已 `git add` 过自己的在制品，
而 `git commit` 提交的是**整个暂存区**。实撞经过：我只 `git add` 了 2 个文档文件，裸
`git commit` 把并发 session 暂存着的 **26 个文件**一起提交推上 main。

**后果比"多提交了几个文件"严重得多**：那是一次**跨文件重构的半截**——必填字段
（`planningRoleRef` / `planningSlotRef`）随 `types.ts` 进了 main，而消费它的测试
（早已在 main 上、对方还没改完）编译不过，**当场把 main 推红**。这与本文件既有那条
「pathspec commit 会卷走同文件里别人未提交的行」是同一族，且更粗暴一档。

- **定式**：`git add <你的路径…>` 之后，提交也带 pathspec——`git commit -- <同样的路径…>`。
  pathspec commit 只提交列出的路径，共享 index 里别人暂存的一切与它无关。
- **兜底**：推之前 `git diff --cached --stat` 扫一眼，出现任何你没打算提的路径就停。
- **善后**：真的推上去了，**不要 `git revert`**——revert 会改写工作树，把对方正在编辑的
  在制品从磁盘上抹掉（虽可从你那个 commit 找回，但会打断对方的会话）。对方的内容此时是
  完好的，损害是"被提前提交 + main 可能红"。先判 main 红不红，再找对方协调；本次是对方
  自己补完消费方后推 `511384292` 把 main 修回绿的。

## `gh api ?head_sha=` 必须给**完整 40 位 SHA**，缩写会静默返回空列表（同日实撞）

用缩写 SHA 过滤 `actions/runs` 不会报错，只会返回 `{"workflow_runs": []}`。于是
`until [ "$(gh api …--jq '…|.[0].status')" = "completed" ]; do sleep 60; done` 这种
轮询判据**永远等不到**，后台 shell 空转（本次转了近一小时才被发现）。

这与本文件通篇在讲的是**同一个失效类**：**空结果与"还没就绪"不可分辨**。判据取不到
东西时必须能自陈，不能静默当成"条件未满足"继续等。

- **定式**：`gh api` 按 SHA 过滤一律 `FULL=$(git rev-parse origin/main)`，别用
  `git rev-parse --short` 的输出；轮询循环里加一条"查到的 run 数为 0 就报错退出"，
  别让它无限转。

## 写完任何一条守卫，先问三句：起点面全吗？终点面全吗？subject 是硬编码还是派生？（RFC-317 B11 定式）

RFC-317 一轮下来，**守卫失效最高频的形态不是判据写错，是判据只覆盖了它诞生的那一块**。
它们全都全绿，因为看不见的东西不会让人变红。已实撞的几种：

- **起点面不全**：`guardTestFiles` 初版只扫三个 `tests/` **顶层**目录，理由是「它们都是
  平铺的」——然后本 RFC 把第一个新守卫放进 `tests/architecture/` 子目录，于是两向钉死
  结构上看不见它却全绿。改成递归后另外还捞出一个既有漏网。
- **终点面不全**：`rfc286` F1 点名三个具体 class 名，同类 bug 在别处继续存在而它看不见
  （RFC-317 T61 把判据换成不变量后，同族一次查出**五**族）。
- **subject 硬编码**：判据写死「这四个文件不许出现这几个词」。RFC-317 T66 规则③把它换成
  **派生**（注释里提到的 RFC 在 `design/plan.md` 索引里已经 Done ⇒ 不该再有将来时），
  当场多捞出四处原 findings 没点到的同类。

**定式**：写完任一守卫，逐句自问——①**起点面全吗**（枚举递归吗？包含未跟踪文件吗？
跨包吗？）②**终点面全吗**（是「这三个名字」还是「这一类」？）③**subject 是硬编码还是
派生**（判据的一端是不是活的源码 / 注册表 / 索引？）。三句都过不了的守卫，它保护的只是
写它那天的那个样子。

## 一条需要几十条豁免才能变绿的规则，豁免本身就是新的空白许可证（RFC-317 T66 实测）

新判据第一次跑出几十条命中时，本能反应是「加豁免」。实测两次都证明该收窄判据而不是加
豁免：T61 的死 class 扫描初版 239 个 token 命中（`chip--` 这类插值残片），T66 的「N 类
ACL 资源」初版 **37 处**命中——绝大多数是**别的**花名册（bundle 的六类可打包资源、
RFC-310 的五类配置资源）或根本不是花名册（「新增一类 ACL 资源时」）。

一张几十行的豁免表会立刻退化成**永久免检名单**（见上文「死豁免是空白许可证」），
而且没人再敢删。**定式**：命中数远超预期时先假设**判据太宽**，去找一个更窄但仍然覆盖
真实事故形态的判据面——T66 最终只认「写出了成员的花名册」（`N resource types (a / b / c)`
且成员确实是 ACL 类型），一条豁免都不需要，仍然精确覆盖它要防的那个 bug。

## schema 反射型守卫只看一跳，级联改动它看不见（RFC-317 实测）

「声明了 X 列的表必须在 Y 枚举里」这类反射守卫，判的是**一跳**关系。一次改动如果是
A→B→C 的级联（新表进枚举 ⇒ 枚举驱动的 Record 要补键 ⇒ 补键又要求某个前缀映射表态），
守卫只会在第一跳上说话，后两跳靠 typecheck 或者**根本没人管**。

**定式**：写这类守卫时把「谁消费这个枚举」也列成判据的一部分（RFC-317 B1-c 的
`ACL_PERMISSION_PREFIX` 就是靠 `Record<MountedAclResourceType, …>` 的编译期穷尽把第三跳
逼出来的——那不是守卫做到的，是类型做到的）。判不了的跳数要在守卫注释里写明「本条只
覆盖第一跳」，别让读者以为它覆盖了整条链。

## 默认参数会把安全语义变成 opt-in，而且对三类扫描全隐形（RFC-317 实测）

`function f(x, opts = { strict: false })` 这种写法里，**不传就是最松的那档**。危险在于它
对本仓三类主力扫描**全部隐形**：导入图看不见（没有新边）、AST cast 禁令看不见（没有
cast）、源码文本扫描看不见（调用点根本没写那个词）。于是「这个能力默认关着」这件事
既没有测试、也没有守卫、也不在任何账本上。

**定式**：安全 / 隔离语义的参数**不给默认值**，逼每个调用点显式表态；确需默认时默认取
**最严**的一档，并给「显式放松」的调用点加一条棘轮（放松是可数的，收紧不用记账）。

## `git ls-files` 型守卫看不见未跟踪的新文件——本地快解是先 `git add`（RFC-317 B1-c 实测）

本文件开头已记过这条事故（RFC-311 T19：整批新文件假绿），但没写**本地怎么当场验**：
把新文件 `git add` 进索引之后 `git ls-files` 就能看见它，**不必先提交再验**。RFC-317
B1-c 又踩了一次——新的错误码守卫因为看不见刚写的新测试文件而误报。

顺带：守卫自己的语料枚举**优先用 `readdirSync` 递归**而不是 `git ls-files`，本仓
`census.ts` 的 `packageSrcUnits` 就是为此改的；`git ls-files` 只适合确实要「仓库里跟踪
的文件」这个语义的场合。

## AST 定位路由 handler 必须按 method + path，只按 path 永远取到最后注册的那条（RFC-317 B1-c 实测）

同一个 path 上常有两条路由（GET 列表 / POST 创建、GET 详情 / PUT 更新）。只按 path 匹配
的 AST 断言会**永远**取到最后注册的那条——于是你以为在断言列表 handler 的可见性过滤，
实际看的是创建 handler，而它恒定「工作正常」。

这类「锚错了但恒定错在同一处」的断言**比漏测更坏**：它看起来一直在工作，还会在 review
里被当成已覆盖。**定式**：定位 handler 一律 `method + path` 两个维度，并在断言失败信息
里把实际匹配到的 handler 位置打出来。

## 正则剥注释会吃掉真代码；判「某名字有没有被调用」只能用 AST（RFC-317 B1-a 实测）

想先剥掉注释再匹配调用形态时，非贪婪块注释正则（`/\*[\s\S]*?\*/`）会从**字符串字面量
里的** `/*` 一路吃到下一个 `*/`。实撞：`services/tasks.ts` 中间几百行连同真正的
`canViewResource(` 调用一起被吞掉，导致豁免表 stale 误报。

**定式**：判「这个名字被调用过吗」用 TS AST（`ts.forEachChild` 找 `CallExpression`），
对注释与字符串天然免疫。只需要注释文本本身时用 **TS scanner**（`createScanner(…, false)`
逐 token 取 `SingleLineCommentTrivia` / `MultiLineCommentTrivia`），同样免疫。

## 正向锁也会被一句注释满足，而且比负向锁更隐蔽（RFC-317 B1-a 实测）

本文件记过负向锁的坑（注释里的字面量会踩负向锁）。**正向**锁被注释满足更隐蔽：
`text.includes('requireResourceOwner')` 会被**文档注释里提到这个名字**满足，于是把
import 与调用一起拿掉（事故前的形状）仍然全绿。它不像假红那样吵，也不会让人怀疑——
一条「本该证明某件事已经做了」的断言，变成了「本该做这件事的人提过它」。

**定式**：正向锁同样走 AST 判「被调用过」，别用 `includes`。写完立刻做一次变异：
**把实现拿掉但注释留着**，守卫必须红。

## design 文档里裸写正则会被 CI 的 markdown link check 当成链接（RFC-317 落档实测）

`['"](?:a|b)['"]` 这类片段形如 `[...](...)`，`Markdown link check (design/)` 会真的去
请求 `(?:a|b)` 然后红——而红的原因与提交者本次改动毫无关系。RFC-317 落 `findings.md`
时实撞三处。

**定式**：文档里的正则**一律包进反引号**。这与本文件既有那条「opencode 源码引用写纯
文本、不写 GitHub 外链」同源：`design/**/*.md` 里任何长得像链接的东西都会被真的请求。

## 删 / 改名源文件会让别处设计文档里的相对链接变死链（RFC-375 / RFC-376 连撞两次，2026-10-17）

`Markdown link check (design/)` 也检查**指向仓内文件的相对链接**。RFC-375 删 `services/` 门面、
RFC-376 删 `architecture/*.json` 与旧生成器后，主 CI 两次都只红在这一格：链接它们的是别的
RFC 的 `evidence.md` 与 dated review，本次 diff 里根本看不到。

**定式**：提交任何删除 / 改名之前，扫一遍全仓 Markdown 中指向这些路径的相对链接（下面以
「本次暂存的删除」为例），命中的改指现行文件；dated review 是快照，只把死链接改成纯文本路径并
注明已删除，不改内容。

```bash
git diff --cached --diff-filter=D --no-renames --name-only > /tmp/deleted.txt
python3 - <<'PY'
import os, re, subprocess
gone = set(open('/tmp/deleted.txt').read().split())
for f in subprocess.run(['git', 'ls-files', '*.md'], capture_output=True, text=True).stdout.split():
    for m in re.finditer(r'\]\(([^)\s#]+)', open(f, encoding='utf-8').read()):
        if os.path.normpath(os.path.join(os.path.dirname(f), m.group(1))) in gone:
            print(f, m.group(1))
PY
```

RFC-472（2026-11-08）第三次撞：删 `src/auth/session.ts` 时用例只锁了代码里的路径字面量（RFC-470 的教训），没跑上面这段，
exact SHA 主 CI 的 design/ 链接检查红在 RFC-370 `evidence.md` 一条指向它的链接上。删除 / 迁移源文件的 RFC，在自己的用例里把
`design/**/*.md` 与 `docs/**/*.md` 的相对链接一并锁住（RFC-473 的用例即此做法），比提交前手跑脚本更不容易漏。

## 账本类的数，只信会执行那份数据的程序打印出来的值（RFC-317 T66 实撞）

> 历史（RFC-376 起不再适用）：仅本节涉及 ledger-baselines、census 或 provenance 的部分；其余主题守卫与协作规则继续适用。

写 2026-08-12 审计报告的勘误时，我用 `grep -c "rule: '"` 数 `KNOWN_VIOLATIONS`，得到 22，
差点写进文档——真值是 **37**。差额来自两处 `...(ARRAY).map(…)` 展开：**数语法元素只会
数到模板本身**，展开出来的条数在源码里根本不作为字面量出现。`bun run depcheck` 自己会
打印「已接受 37 / 37 条存量违规」。

同一个坑本仓已经付过一次学费——`architecture/ledger-baselines.json` 的
`depcheck-known-violations` 条目在 `why` 里专门写着「静态清点已按源数组长度展开计数」。

**定式**：①要写进文档的账本规模，用**跑起来的程序**取（脚本自己的输出 / `census.ts` 的
清点函数），不要 grep；②写数字的同时把**重数的命令**写在旁边，否则它就只是一个没人会
去核的数（RFC-317 T66 的勘误因此每条都带命令）。

## 订正过期断言时，复述旧措辞会踩到你自己刚写的守卫（RFC-317 T66 实撞）

「把过期断言改对」和「给它立一条源码文本守卫」通常是同一批做的。于是订正说明里那句
「原注释写着 XXX」就成了守卫的新命中——本批实撞：`structuralDiff/service.ts` 的订正里
复述了 `'wrapper' is not yet wired`，规则③当场红。

**定式**：给这类守卫定一条纪律并写进它的头注释——**复述历史措辞必须放进引号**
（本仓用 `「…」` / `"…"`），扫描前先剥引号内文本。这既解决了自伤，也顺带把「哪些是
断言、哪些是引用」变成了机器可分的东西。

配套一条：**归属判定要按注释块，不要按整文件**。规则③初版按整文件取「提到了哪些 RFC」，
于是一个文件里任何一个已 Done 的 RFC 都会让它红；更糟的是**变异自证当场暴露了它**——
把相关 RFC 的状态改成 In Progress 也不能让它变绿，说明派生端根本没起作用。按块归属之后
同一变异立刻通过，判据才真的挂在索引上。

## e2e 里「单次 focus() + 轮询断言」是不可自愈的，顺序一反就永久红（2026-08-24 实撞）

`await el.focus(); await expect(el).toBeFocused()` 看着是个带重试的断言，其实不是：
`focus()` **只发一次**，而 Dialog 的焦点陷阱在打开后**异步**把焦点送到 `initialFocusRef`。
两者顺序一旦反过来，陷阱把焦点收回去就再没有任何东西会重新聚焦目标——15 秒轮询走完只能
报 `Received: inactive`。本机 macOS 连跑 6 次全过、CI 上 ubuntu 分片连红三次（含两次重试）。

**判据**：这类失败**不是抖动**（抖动会时红时绿），是**负载相关的确定性失败**。看到
「本地怎么都过、CI 上稳定红」先怀疑它。

**定式**：不要去赛陷阱，**等它落定**——先 `await expect(<陷阱的 initialFocusRef 目标>)
.toBeFocused()`，再 focus 你要的元素。用例里已经加过的两道等待（「面板可见」）只是把
窗口收窄，不改变竞态本身；判断一道等待有没有用，看它等的是不是**导致竞态的那个动作**。

**2026-12-27 改在产品里（`1566dd5c1`）**：共用弹窗只在没有人动过焦点时才放第一个焦点；人（或用例）已经到了弹窗里
的某个控件上，就不再挪走。评测向导与复核页不再“过一拍再挪”：新内容出现的同一刻就把焦点放好，用
`packages/frontend/src/lib/show-and-focus.ts`，新代码里换了内容要挪焦点的都用它。上面的定式对共用弹窗不再是必须的，对别的
“过一拍再挪”仍然要。

别处不要照弹窗那样“看有没有人动过焦点”来补救：按下的按钮随旧内容消失、或者变成不可用时，浏览器先把焦点拿走，弹窗的焦点
回收随即把它放到第一个控件上；下拉框选完也会把焦点还给自己的按钮。这些都不是人动的，却分不出来，新内容于是拿不到焦点。
第一版就是这样，页面用例全绿，在真浏览器里走一遍才看出来：页面用例的环境不会因为按钮消失而发 `focusout`。

另一半在用例这边：在不可用的按钮上 `press('Enter')` 不等它可用，也不报错（`click()` 会等），样子是“按了什么也没发生”。
先等按钮可用再按，用 `e2e/helpers/pressEnter.ts`。

## CSS：`:has()` 是 (0,2,0)，换成单类修饰符会被后面的基类规则压掉（RFC-317 T62 实撞）

把 `.dialog__overlay:has(> .某特性面板) { padding: 0 }` 重构成由调用方声明的变体时，写成
裸的 `.dialog__overlay--flush`（特异度 **0,1,0**）会被**后面**那条
`@media (max-width: 720px) { .dialog__overlay { padding: var(--space-3) } }`（0,1,0，但更靠后）
压掉——原来的 `:has()` 写法是 **0,2,0**，压得住。窄屏几何当场变，e2e 的画布几何断言红。

**定式**：①用双类 `.dialog__overlay.dialog__overlay--flush` 补回 0,2,0；②变体规则放在
基类规则**之后**；③重构选择器时先算一遍两边的特异度，别只看「语义等价」。

同批第二个坑：**同一个特性可能有不止一个调用点**。`workflows.edit.tsx` 里有两个编辑器
面板 Dialog（palette :1147 与 inspector :1170），我只改了第一个，而 720×800 下渲染的是
第二个。改造共享原语的调用方时用 `grep -n` 数一遍调用点，别凭印象。

## 判「新规则是否覆盖旧规则」要比同一变异下的红绿，不能比判据的措辞（RFC-317 T70 实测）

写了一条「全域」规则之后，很自然会想把它取代的那几条「点名文件」的旧守卫退役掉——
措辞上「全域 ⊇ 三个文件」天经地义。实测**不成立**。

RFC-317 T70 的判法是：**删掉旧守卫，对同一个变异跑新规则**。四组候选里三组一眼可判，
第四组是反直觉的那个：把 `error-text` 重新引入源码，新旧两条都红（看着可以退役）；
但把 `form-error` 放进一个**非 ScriptEdit** 的文件，旧守卫红、**新的全域规则照绿**。
原因是两条判的根本不是同一件事——

- 全域规则判「这个 class 在 CSS 里**有没有定义**」；
- 旧守卫判「这个定义**在这个语境里生效吗**」。

`.script-env-table__row .form-error` 是**嵌套**定义：token 在 CSS 里确实存在，全域规则
因此认为它已定义；可它只在那一个 DOM 语境下生效，别处用仍然是无样式裸文本（原 bug 本体）。
两条规则不是强弱关系，是**正交**。

**定式**：退役任何守卫之前，先构造**旧守卫会红的那个变异**，确认新规则也红。构造不出
变异就说明你还没弄清旧守卫在防什么——那更不该删它。

## 「能力影响清单」与「任务分解」是两份账本，中间没有任何机器判据（RFC-317 T71 实撞）

按仓规，能力收缩型 RFC 的 `proposal.md` 要有**能力影响清单**并逐项呈用户确认；`plan.md` 另有
**任务分解**。这是两份独立的账本，而**没有任何东西保证第二份覆盖了第一份**。

RFC-317 实撞：九条能力影响 C1–C9 用户已逐项确认，其中 **C3**（`POST /api/runtimes/probe` 的
`extraArgs` / `isSandbox` 无能力门）在 `plan.md` 的 70 个任务里**一个都没对应**。收口时拿
findings 的 gid 与任务表对账才发现——在此之前，「52 条 P1/P2 逐条修复」与「C1–C9 各有拒绝
分支覆盖」两条验收标准都在「看起来做完了」的状态下静默不成立。

**为什么没人发现**：两份账本都在仓里、都被 review 过、都读起来很完整。少一条不会让任何
东西变红，也不会在 diff 上显形——**漏写不留痕迹**，这与本文件通篇在讲的失效类是同一个。

**定式**：收口前做一次**两向对账**——①能力影响清单的每一条，在任务表里找得到承接它的任务；
②findings 里每一条 P1/P2 的 gid，在任务表里被引用过。两条都是几分钟的脚本，而它们挡住的是
「验收清单全打勾、实际漏了一条已获批准的能力收缩」。

## 源码扫描守卫的失败信息里那句「改用 X」是经验法则，不是判决（RFC-317 T73 实撞）

`RFC-254 platform surface guard` 抓到 `` `${root}/` `` 时会说「use isLexicallyInside()」。
照做**会引入新 bug**：这条规则按**词法形态**匹配，分不出操作数是**宿主文件系统路径**还是
**URL path / 仓库相对路径**。

实撞：`codeHostEffects.ts` 的两个操作数都来自 URL 解析（`new URL().pathname` 恒 `/` 分隔、
百分号编码；`parseGitUrl` 同理）。`isLexicallyInsideForHost` 会在 Windows 上把 `/` 换成 `\`
并整体小写化——于是两个不同 namespace 的 code-host project 被判成同一个。**守卫是对的
（这个形态确实值得复核），建议是错的。**

**定式**：被这类形态规则抓到时，先回答一个问题——**这两个操作数到底是什么**？
①宿主路径 ⇒ 照建议改；②URL path / 仓库相对路径 / 协议线格式 ⇒ 走守卫的
「posix-by-contract」豁免档并把契约写进 `why`（本仓 `ALLOWANCES` 里这类已有 5 条，
每条都写明「为什么这里 `/` 是唯一可能的分隔符」）。**豁免不是认输，是把不变量写下来。**

## 任务表的「假红」和账本的「假绿」是同一个病，而假红更容易被容忍（RFC-310 接手实测，2026-08-24）

接手另一个 RFC 收尾时，任务表 247 行里 **13 行非 ✅**。逐条对源码核实后：**9 行是假红**——
东西早就做完了，只是没销账。典型如「删除 upgrade-candidates 并补不复辟棘轮」标着 ⏳，而
该端点在 `src` 下零命中、前后端两条反向棘轮都在仓里绿着。

**为什么假红比假绿更容易长期存在**：假绿会让人以为有保护而实际没有，一旦出事就会被追责；
假红只是「没打勾」，看起来无害，于是没人急着修。但它同样让人**回答不了「还剩什么」**——
接手的人要么把已完成的重做一遍，要么按 13 条未完成量出一个错误的工期，要么干脆不敢关闭 RFC。
本次实测：13 条里真正有价值的只有 2 条。

**定式**：

1. **收尾前逐条对源码核实，不读计划里的措辞。** 判据是「能在源码 / 测试里指出兑现物」——
   文件:行号、测试名。指不出来才是真未完成。
2. **回填时把依据一起写下**（本次是一张 9 行的对照表：任务 → 兑现物锚点）。只把 🚧 改成 ✅
   而不留依据，下一个人还得再核一遍。
3. **判「还有没有价值」要单独做，且允许答案是「不做」。** 本次两条判定不做并登记了理由
   （运维 dashboards/alerts：仓内零监控栈、形态取决于部署方；逐态像素快照：收益递减，
   且每加一个视觉场景就多一份要人工审图的基线）。**把「决定不做」写下来，读者才知道它不是被忘了。**

## 收口时给账本上棘轮，比把账本填对更值钱（RFC-310 T112 实测）

RFC-310 的 proposal 有 100 条验收标准，plan 里的「AC → 证据任务」表只有 71 行——缺的 29 条
越靠后越集中（后 8 个批次几乎全缺）。填齐它是一次性的；真正的问题是**往 proposal 加一条 AC
不会让任何地方变红**，所以它一定会再次落后。

**定式**：填账的同批把判据立起来。本次加的是「缺口逐字相等」棘轮——新增 AC 不补证据行 ⇒ 红，
补齐存量缺口 ⇒ 也红（逼你把账一起改小）。

**为什么不写成「缺口必须为零」**：仓内另有 5 个 RFC 共 118 条存量缺口。一次判红只有两个出路——
替别人编证据，或者加一串豁免；后者会变成空白许可证（见本文件对应条目）。**记账 + 只许缩**
是唯一诚实的形态：它锁住已经填好的，同时让别人的债保持可见、可清偿。

## `test-results/` 归 Playwright 所有：往里放采集产物会被别人的一次 e2e 清空（RFC-319 实撞，2026-08-24）

RFC-319 的运行期覆盖账本要在跑 e2e 时采集 daemon 的请求命中，第一版把 journal 写进
`test-results/route-hits/`——看起来很自然，那本来就是「测试产物」目录。

结果：**共享工作树上另一个 session 跑了一次 `bun run e2e`，Playwright 在运行开始时清空
`test-results/`，连我刚采集完、还没来得及入账的 journal 一起端走**。我随后照常跑重播脚本，
读到 0 份 journal，于是账本被写成「462 条端点全都没覆盖 / 60 条路由全都没加载」——
一个看起来很像「覆盖大幅倒退」的假结论，而且它会**通过**所有格式与结构断言。

两条定式：

- **采集类产物不要放在框架拥有的目录下**。Playwright 拥有 `testDir` 的 `outputDir`
  （默认 `test-results/`）并在每次 run 开始时清空它。放 `$CLAUDE_JOB_DIR/tmp/` 或
  workspace 下自建目录。
- **重播/入账脚本必须先断言语料非空**，再决定要不要写盘。这次是人肉发现的（数字太离谱），
  但「离谱」不是判据——脚本自己要有下界。RFC-319 的两条账本守卫现在各带一条
  `journal.files > 0` 与 `entries > 100`，`e2e-full-nightly` 另有「分片数不足就拒绝对账」。

**同族的第三条**：账本重播只能用**全绿**的那次跑。本 RFC 期间有一次全量跑因并发 session
的在制改动红了 2 条 spec，此时 journal 是残缺的——那两条 spec 平时会打到的端点这次没打到。
若直接重播，账本会**变大**（凭空多出一批「未覆盖」），把别人的在制破坏写进我的账本。
正确口径是把 journal 当**正向证据**：观察到被打中的就从账本里删掉，**绝不因为「这次没看到」
而往账本里加**。`e2e-full-nightly` 的 `needs.e2e-full.result != 'success'` 就拒绝对账，
本地重播也照此办理。

## MCP runtime-test 的提示词**不带 RFC-200 信封**：调 `requireOutputOpen` 的 stub 模式在这条路径上会当场 exit 3（RFC-319 B37 实测，2026-08-25）

`packages/system-mocks/src/runtime/skeleton.ts` 的 `requireOutputOpen` / `requireEnvelopeOpen`
在提示词里找不到 `nonce="..."` 就 `process.exit(3)`。工作流执行链的每个提示词都带这个
信封，所以绝大多数 stub 模式从来撞不到；**但 MCP runtime-test 是另一条 feature**
（`services/mcpRuntimeTest.ts` 的 `feature: 'mcp-runtime-test'` + 它自己的 SYSTEM_PROMPT），
提示词里没有信封。于是任何在这条路径上被启用、又调了 `requireOutputOpen` 的模式，
子进程会在**几十毫秒内**退出：

```
turn: status=failed exit_code=3
stderr: stub-opencode-slow: prompt is missing the RFC-200 envelope nonce
```

**为什么这件事很坏**：它不是把用例打红，而是把用例变成一场**赌局**。
`e2e/mcp-acl-session-termination.spec.ts`（RES-28）守的是「撤权要终止**在飞的**
runtime-test 会话」，而撤权那条事务只处理 `status='active'` 的会话——会话只在某个
回合还在飞的时候才是 active。stub 76ms 就死了，于是：本机 ACL 请求赢了竞态 ⇒ 绿；
CI 上慢一点就输 ⇒ 红成 `endReason: session-unusable`（那是回合自然收尾后的形态，
撤权什么都没标到）。**先后两次「修 flaky」都只是在把窗口调宽**（第一次是换
`slow` 模式，第二次是 `STUB_OPENCODE_SLEEP_MS=60000`），因为那个 sleep 排在
`requireOutputOpen` 后面，一次都没执行过。

**判据**：给这条路径写 e2e 时，别用「睡久一点」当前提。用 hold 文件把生命周期
**观测化**——`mode-slow` 现在支持 `STUB_OPENCODE_HOLD_FILE`：stub 起来先落
`<hold>.started`（调用方轮询到它才动手），然后一直挂着直到调用方删文件。
这个块**必须排在 `requireOutputOpen` 之前**，否则在无信封的路径上根本执行不到。
改完的实测证据：turn 变成 `interrupted` / `exit_code=143`（被 SIGTERM 掐断）、
stderr 为空，`--repeat-each=3` 稳定绿——而不是之前的 `failed` / exit 3。

**标记只证明“有一个桩起来了”，不证明是自己的那个（2026-12-27）**：守护进程里任何进程都能写的标记，说明不了自己的进程。
任务跑完之后，守护进程还会用同一个桩跑记忆蒸馏并重试约两分半钟（量到的几次在任务的桩之后 6、36、61、91、97、152 秒），每次都写 `<hold>.started`；用例读到它就会动手太早，或者空过。
要等自己的代理，就看带代理名的 `<hold>.started.<agent>`；自带守护进程的用例再用自己的 hold 文件。例子：`e2e/rfc319-task-detail-tabs.spec.ts`、`e2e/rfc319-task-list-and-filters.spec.ts` 的 TASK-24。

**排查手法记一笔**：这类「本机绿 CI 红」不要靠加 sleep 猜。给 `startDaemon` 传一个
自己拥有的 `home`，跑完直接读 `db.sqlite` 的 `mcp_runtime_test_turns`——
`status` / `duration_ms` / `exit_code` / `stderr_tail` 四个字段一眼就把「进程是被谁
结束的」讲清楚了（16ms/interrupted = 赢了竞态；76ms/failed/exit 3 = stub 自己死的）。

## e2e 用共享工作树的构建验绿，等于**没验**——并发 session 的未提交生产改动会漏进去（2026-08-25 实撞）

`bun run build:binary:e2e` 编的是**工作树**，而 CI 编的是 `origin/main` 的干净 checkout。本仓常年有并发
session 的在制品躺在工作树里（实撞当天 58 个 ` M` + 若干未追踪文件），于是两者差着一整批未提交的生产代码。
后果是**双向**的，两个方向当天都真实发生了：

- **假绿**：用例依赖了**尚未提交**的生产代码。RFC-319 的一份工作组 ACL spec 按「testid 一律源码实读」写了
  `acl-level-*` / write 授权档 / `resource-read-only`，在工作树构建上 5/5 全绿——而 `origin/main` 上
  `AclPanel.tsx` 里 `acl-level-` 出现 **0** 次、`services/resourceAccessPolicy.ts` 根本不存在。真提交上去
  就是 CI 必红。
- **假红**：用例本身没问题，是**别人的**未提交改动把它打红了。同一批的首页/文档 spec 在工作树构建上
  5 失败 / 5 通过，在干净构建上 **10/10 全绿**。照着假红去「修」用例，等于把别人的在制品固化进自己的断言。

**定式：验收一律用「干净 `origin/main` 构建」，工作树构建只用于写用例时的快速反馈。**

```
SANDBOX=$(mktemp -d)
git archive origin/main | tar -x -C "$SANDBOX"
(cd "$SANDBOX" && bun install --frozen-lockfile)   # ← 必须；理由见下一段
(cd "$SANDBOX" && bun run build:binary:e2e)
AGENT_WORKFLOW_E2E_BINARY="$SANDBOX/dist/agent-workflow-e2e-<plat>-<arch>" bunx playwright test <spec…>
```

`git archive` 解出来的是一棵**普通目录**，不是 `git worktree`，不触犯本仓「禁开发用 worktree」那条硬规则：
它没有分支、不接收提交、只读用于构建。

**沙箱的 `node_modules` 绝不能软链回主仓——那会把「干净」当场作废（2026-08-25 实撞，本节配方的第一版就是错的）。**
本仓是 bun workspaces：`packages/*/node_modules/@agent-workflow/*` 是指向**同棵树内** `packages/<name>` 的
workspace 链接。把主仓的 `node_modules` 软链进沙箱，这些链接就会**经软链解析回主仓**，于是沙箱编出来的二进制
是个杂交体——`packages/backend` / `packages/frontend` 是 `origin/main` 的源码，`@agent-workflow/shared`
却是**脏工作树**的。这一层比上面那两个坑更阴，因为 `git status` 干净的目录看起来无可指摘。

实撞的具体形态：当天脏树里躺着别人 RFC-324 改过的 `packages/shared/src/schemas/resourceAcl.ts`，于是那个
「干净」二进制上 `PUT /resources/:type/:id/acl` 用 `{userIds:[…]}` 被 RFC-324 的 zod 判 **422**、用
`{grants:[…]}` 回 **200 且 `aclRevision` 前进**、但回读 `users` **恒为空**——**「给资源授权」整体是一次静默
no-op**。任何「先授权、再验证对方看得见」的用例在它上面要么红、要么假绿，且从测试侧无法绕过。软链的另一个
附带风险同样致命：在软链进去的沙箱里跑 `bun install`，会**写穿软链**改到主仓的 `node_modules`。

判据（跑之前花两秒确认，比事后归因便宜得多）：

```
R=$(readlink -f "$SANDBOX/packages/backend/node_modules/@agent-workflow/shared")
case "$R" in "$SANDBOX"/*) echo "✅ 在沙箱内";; *) echo "❌ 逃出沙箱，重来";; esac
```

省下的那次 `bun install` 不值这个风险——有全局缓存兜着，实测 **991ms / 1546 个包**。

**并行跑用例时还有一层**：多个 agent / session 同时跑 e2e 会争 `dist/` 这一个共享产物——一边在 rebuild、
另一边跑的就是半截构建。把干净构建**复制一份钉住**，各自 `AGENT_WORKFLOW_E2E_BINARY` 指过去即可；但要记住
钉住的那份也必须来自干净树，否则只是把上面那个坑固化了一遍（实撞：第一版钉的副本恰好是 RFC-324 的半程
构建——后端新、内嵌前端旧，打开 ACL 弹窗当场 `undefined.map`，连既有的 `rfc099-ownership-acl.spec.ts`
一起红）。

## e2e 里凡是 `page.route` 拦 API 的，handler 里都不许出现 `route.fetch()`（2026-08-25 实撞并实测定因）

一条本机与 ubuntu 腿都绿的用例在 macOS 腿上稳定红，报的是：

```
Error: "route.fetch: Target page, context or browser has been closed
```

而且**红在 648ms**——不是超时，是竞态。两个事实叠出来的：

**① 前端一次冷加载会给同一个接口打两次请求。** 本仓大量页面是「useQuery 先挂载打一次 → WS 连上后
`reconcileOnOpen` 再 invalidate 补打一次」（例如
`packages/frontend/src/hooks/useClarifyWs.ts:75` → `packages/frontend/src/hooks/useWsInvalidation.ts:117-124`）。
用例的断言只要第一次的响应就满足了，于是**正文结束点可能只比第二个 handler 收尾早几十毫秒**（实测探针：
第二次 callback 收尾在 +399ms，正文结束在 +428ms，余量 **29ms**）。CI 机器忙一点、WS 握手晚一点，
这 29ms 就翻成负数：正文已经结束、拆环境把 page 关了，第二个 handler 还在飞。

**② Route 动词里只有 `fetch()` 会因此抛错。** `playwright-core` 的 `fulfill` / `continue` /
`fallback` / `abort` / 重定向全都包在 `_raceWithTargetClose()` 里，页面关掉时**静默放弃**；只有
`route.fetch()` 走 `_wrapApiCall`，没有这层 race。所以同一个竞态下，红永远落在那一句上——
这也解释了为什么这类红看起来「毫无道理」，以及为什么把 handler 拖慢一点时**报错归属会漂到下一条用例上**。

**两把锁，缺一不可：**

- **锁 A：handler 里不要 `route.fetch()`。** 要回源的真实响应，就在 **Node 侧**用测试自己的 API
  helper 预取好（同一个 daemon、同一个 token、同一条路径，拿到的就是页面本来会拿到的那份），
  handler 里只剩一次 `route.fulfill(注入体)`。顺带把 `page.route('**/api/xxx/**')` 这种通配换成
  **URL 谓词精确匹配**本轮那一条路径，无关请求不再进 handler，`route.fallback()` 分支也一并消失。
- **锁 B：`test.afterEach` 里 `await page.unrouteAll({ behavior: 'wait' })`。** 先摘掉全部 handler，
  再**趁 page 还活着**把已经在跑的等完，拆环境时就不存在「还在飞的 callback」。
  **必须是 `'wait'`，不是 `'ignoreErrors'`**——后者只是把错吞掉，那等于「重跑就过了」。
  同理，用例中途摘注入也要用 `unrouteAll({behavior:'wait'})` 而不是 `unroute()`：后者不等在飞的
  handler，被摘掉的注入可能 fulfill 到重新导航后的**新页面**上。

**怎么确认自己真修掉了而不是碰巧躲过去**：人为把第二次 callback 延后（`await new Promise(r=>setTimeout(r,500))`
塞进 handler）。旧写法下这会**稳定复现**同一条报错、同一个行号；两把锁都上之后应当仍然绿，且那条用例的
耗时会明显变长——那正是锁 B 在等它跑完。

## gitleaks 的 git 模式与文件模式判定不一致——查它的红时别用 `--no-git` 复现（2026-08-25 实测）

CI 跑的是 `gitleaks detect --source . --no-banner --redact --verbose`，即**git 模式**（扫的是
每个提交的 patch，所以 checkout 要全历史）。本机想复现时很自然会顺手加 `--no-git` 只扫工作树，
**那会得到不同的答案**：同一份 `e2e/rfc319-*.spec.ts`，`--no-git` 报 5 条 `generic-api-key`，
而 git 模式扫完 4111 个提交（含引入这些行的那几笔）**一条都不报**。两边都不是 bug，是判定面不同——
按错的那个改，要么白改，要么把真红当成假红。

顺带两个会让人白跑一轮的细节：

- **`-i /dev/null` 不等于「绕过 `.gitleaksignore`」**。`--gitleaks-ignore-path` 期望的是「.gitleaksignore
  文件或含它的目录」，给个字符设备会被静默忽略、退回默认的 `.`，于是你以为在裸跑，其实 ignore 全程生效。
  真要绕过就 `-i "$(mktemp -d)"` 指一个空目录。
- **误报的正解是 `.gitleaksignore`，不是改代码**。git 模式扫的是历史，夹具名一旦入库就永远在那儿，
  事后改名救不了已有的提交（指纹形如 `<commit-sha>:<file>:<rule>:<line>`，与那一笔绑死）。仓库根的
  `.gitleaksignore` 是官方机制，会被自动加载；每加一条写清它是什么，别攒成一张无人认领的清单。

## RFC-319 有三份账本，其中两份**只在夜跑对账**——补完 e2e 只改能力账本会把主干推红（2026-08-25 实撞）

> 历史（RFC-376 起不再适用）：仅本节涉及 ledger-baselines、census 或 provenance 的部分；其余主题守卫与协作规则继续适用。

`architecture/` 下三份机器账本问的是三个不同的问题：

| 账本                               | 分子从哪来                                             | 什么时候对账         |
| ---------------------------------- | ------------------------------------------------------ | -------------------- |
| `e2e-capability-ledger.json`（R3） | 人工填 `{file, test}`，守卫验证标题逐字存在            | **本地 / PR 腿都跑** |
| `e2e-endpoint-coverage.json`（R1） | **运行期实测**：daemon 请求日志 → `route-hits/*.jsonl` | **只有夜跑**         |
| `e2e-route-coverage.json`（R2）    | **运行期实测**：浏览器 `framenavigated`                | **只有夜跑**         |

后两份的守卫是 `describe.skipIf(JOURNAL_DIR === null)`——没有 journal 就整段跳过（这本身是对的：
没有语料就不该假装能对账）。**净效果是：你补了一批 e2e、只改了 R3，本地全绿、PR 腿全绿，
然后当晚的 `e2e-full-nightly` 红在「RFC-319 覆盖账本对账」上**，而红的原因是「你的用例覆盖得比账本
记的多」——账本没跟着改小，差额会变成下一个人的免费槽位。

**订正不要靠猜**，把夜跑的实测语料拉下来在本地复现：

```
RUN=$(gh run list --workflow=e2e-full-nightly.yml --limit 1 --json databaseId --jq '.[0].databaseId')
gh run download "$RUN" --pattern 'route-hits-shard*' --dir journals
mkdir -p route-hits && find journals -name '*.jsonl' -exec cp {} route-hits/ \;
cd packages/backend && AW_E2E_ROUTE_JOURNAL="$PWD/../../route-hits" \
  bun test tests/architecture/rfc319-endpoint-coverage.test.ts tests/architecture/rfc319-route-coverage.test.ts
```

失败输出里的 `- "…"` 就是**可以从账本里删掉**的条目（已被真实打到），`+ "…"` 是**新出现的未覆盖**
（新挂端点没人测）。删完别忘了同步 `architecture/ledger-baselines.json` 里对应的 `baseline` 数字。

**一个时序上的坑**：journal 采自某个具体 SHA，所以它只反映**那时**的覆盖面。刚合进去的那批 spec
要等下一次夜跑才会体现——下次再报一批可降的差额是账本在正常还债，不是新的红。

**别等它红——可以预对账。**「正常还债」在机制上仍然是**一次夜跑红**（R1 的判据是逐条相等，
多覆盖了也红）。要把下一次的红一起消掉：把新合进去的那几份 spec 在本地按同一个开关跑一遍，
生成的 journal 与夜跑那份**并到一个目录里**再对账——并集就是下一次夜跑会测到的命中面。

```
mkdir -p union-hits && cp route-hits/*.jsonl union-hits/
AW_E2E_ROUTE_JOURNAL=$PWD/new-hits bunx playwright test <本批新增的 spec…> --project=chromium
i=0; for f in new-hits/*.jsonl; do i=$((i+1)); cp "$f" "union-hits/local-new-$i-$(basename $f)"; done
cd packages/backend && AW_E2E_ROUTE_JOURNAL="$PWD/../../union-hits" \
  bun test tests/architecture/rfc319-endpoint-coverage.test.ts tests/architecture/rfc319-route-coverage.test.ts
```

实测（2026-08-25，B84）：只按夜跑 journal 对账销掉 6 条（178 → 172），并上 6 份新 spec 的命中后
又销掉 8 条（172 → 164）——后面这 8 条就是不做预对账时下一次夜跑必然报的那一批红。
**残余风险**：本地是 macOS/chromium 单机跑、夜跑是 ubuntu 四分片，理论上可能有命中差异；
真差了下次夜跑会以 `+ "…"` 的形式报出来（比不做预对账多一步，但少一次必然的红）。

## 要证明「置灰的东西真的点不动」，必须 `click({ force: true })`（2026-08-25 实撞）

Playwright 的**可操作性检查**把 `aria-disabled="true"` 的元素判为 not enabled，普通 `click()`
会一直等它变可用、然后超时。于是一条本想断言「这一行灰着、点它没反应」的用例，实际得到的是
**自己造出来的超时**——它可能"红"，但红的原因是 Playwright 拒绝派发点击，而不是产品真的拦住了；
反过来如果用例把超时当成预期，那就更糟：产品哪天把 `if (!rowDisabled)` 那层真实守卫删掉，
`aria-disabled` 还画在那儿，用例照样"通过"。

正确写法是两条断言分开：

```ts
// ① 灰着这件事本身（可及性契约）
await expect(row).toHaveAttribute('aria-disabled', 'true')
// ② 灰着的行**点下去也不生效**（真实守卫）—— 必须 force 才能真的把事件打进去
await row.click({ force: true })
await expect(row).toHaveAttribute('aria-selected', 'false')
```

不加 `force` 时第②条锁不到任何东西；只有 ① 时，「aria-disabled 只是画上去的」这种退化不会红。
两条一起，才能分辨「灰得对」与「灰得只是好看」。

## 变异不咬人有三种成因，只有一种说明用例是假的（RFC-319 B83 实撞，2026-08-25）

抽样变异是本仓 e2e 的核心质量门：注入一个语义变异 → 用例必须红 → 还原 → 必须绿。
但 **NO-BITE 不等于「用例是假的」**，把三种成因分开才知道下一步该做什么：

1. **变异本身语义恒等**（我改的东西根本没改行为）。
   实撞：`FuseDialog.tsx` 的 re-seed effect 依赖数组 `[open, seededMemoryIds, seededSkillId]`
   被我改成 `[open]`，想造出「重开弹窗不跟当前勾选」。**它不咬是因为它没错**——
   `open` 从 false 翻 true 的那一次渲染里，闭包拿到的本来就是**当前**的
   `seededMemoryIds`，多出来的两个依赖只在「开着的时候源变了」才有意义。
   真正会错的那种是让第二次打开**不覆盖**已有选择：
   `setPicked(new Set(...))` → `setPicked((prev) => (prev.size > 0 ? prev : new Set(...)))`。
   **判别法**：写完变异先说清「产品在这个变异下，用户看得见的行为差在哪一步」，
   说不出具体那一步就说明变异是恒等的。

2. **被变异的那条分支在产品里不可达**——它是死防御，用例照不到它天经地义。
   实撞：`MemoryPendingBadge.tsx:26` 的 `items.filter((item) => item.canManage === true)`
   去掉过滤后一条 e2e 都没红。回源查实：候选行只对持 `resource-acl:bypass` 的操作者可见
   （`packages/backend/src/routes/memories.ts:133` 先跑 `dropCandidates`），而**对 bypass
   操作者，每一行都被逐行盖成 `canManage: true`**（`packages/backend/src/services/memory.ts:882-883`
   的短路）。也就是说「看得见但管不了的候选」这一态**在产品里不存在**，那个过滤永远
   删不掉任何行。**判别法**：把变异后本该出现的那个状态用接口/夹具**手工造一次**；
   造不出来就是不可达。造不出来时**不要**为了让变异咬人去改产品，也不要把不可达状态
   写进断言。

3. **用例真的是假的**——它声称守着这行，实际断言恒真。这才是要改用例的那一种。

另外：第 2 种情形下，那条守卫往往**在另一层**已经有人管了。上例的
`countManageableMemoryCandidates` 在 `packages/frontend/tests/memory-admin-gate-role.test.ts:31-42`
既有纯函数单测、又有一条源码文本断言（`toContain('item.canManage === true')`），
我那个变异会把**前端单测**打红，只是打不红 e2e。所以 NO-BITE 之后的第一件事是
`grep` 一下这个符号在别处有没有守卫，别急着给账本记债。

## `docs/**` 不在 CI 的 prettier 扫描面内，别对它跑 `--write`（2026-08-25 实撞）

`package.json` 的 `format:check` 只覆盖 `packages/**`、`package.json`、`playwright.config.ts`、
`e2e/**`、`.github/workflows/*` 与两个 scripts——`docs/**` 与 `design/**` 都在外面。
往 `docs/dev-gotchas.md` 追加一节后顺手跑 `bunx prettier --write docs/*.md`，会把**存量**
内容一起重排（实撞：一张 markdown 表格整体重算列宽 + 若干段落重新折行，20 行删改与本次
改动毫无关系），在多人共享工作树上等于替别人改文件。判别法：改完先看
`git diff --stat`，纯追加应当是「N insertions, 0 deletions」；出现 deletions 就说明
碰了存量。校验 prettier 状态时也注意**把文件拷到仓外再 `--check` 会用默认配置**，
结论不可信（仓内有 `.prettierrc`）。

## `test.use({ reducedMotion })` 在本仓不生效，只有 `page.emulateMedia()` 有用（2026-08-25 实测，带对照）

按 `test.use({ reducedMotion: 'reduce' })` 写的用例，页面里
`window.matchMedia('(prefers-reduced-motion: reduce)').matches` 读出来是 **false**——
也就是 reduced-motion 那条分支**根本没被走到**，用例是恒绿的假保护。

对照实验（同一个 page、同一段 `setContent`）：

| 写法                                                   | matchMedia 结果 |
| ------------------------------------------------------ | --------------- |
| `test.use({ reducedMotion: 'reduce' })`                | `false`         |
| `await page.emulateMedia({ reducedMotion: 'reduce' })` | `true`          |

仓内既有的 5 处（`rfc250-interaction-integrity` / `rfc250-workflow-camera` /
`rfc229-workgroup-message-quotes` / `ux-consistency` / `rfc250-visual-states`）本来就
都用的 `emulateMedia`，所以没有存量假绿；这条是给后来人立的。

**写法**：`emulateMedia` 之后**再加一条常驻断言**，把「媒体特性真的落下去了」本身钉住——
否则哪天换 Playwright 版本或换 project 配置又静默退化成假绿：

```ts
await page.emulateMedia({ reducedMotion: 'reduce' })
const state = await page.evaluate(() => ({
  reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  // …顺便把要断言的那个观测量一起取回来
}))
expect(state.reducedMotion, '浏览器没有报告 reduced-motion ⇒ 这条用例根本没走到那一支').toBe(true)
```

同类推论：任何「靠环境开关才成立」的断言（媒体特性、时区、语言、权限），都要先断言
**开关本身生效了**，再断言产品行为。少了前半句，开关失效时你得到的是一条永远绿的用例。

## 变异工装解析 Playwright 失败清单时，别按「N) 」找——真红会被误报成 NO-BITE（2026-08-25 实撞）

`line` / `list` reporter 的失败摘要**不带序号**：先一行 `4 failed`，再缩进逐条列
`[chromium] › e2e/x.spec.ts:241:1 › 标题`，最后才是 `3 passed (35.8s)`。
按 `^\s*\d+\)\s+\[` 匹配（那是 `--reporter=list` 详细段里失败**详情**的形状）会一条都
扫不到，于是 4 条真红被判成 4 条 **NO-BITE**。

这个方向的错比反过来危险得多：NO-BITE 的标准反应是「这条用例是假的，去改用例」或
「这个分支不可达」，而真相是**用例好好的、工装瞎了**。差一点就把四条真能咬人的用例
判成假绿并去动它们。

两条处置，缺一不可：

1. 匹配放宽成 `^\s*(\d+\)\s+)?\[[a-z]+\]\s+›`，把带序号与不带序号两种形状都收进来；
2. **把变异跑的完整 stdout 落盘**，别只在结果 JSON 里留个几百字的 tail——判定存疑时
   要能回看原文，而不是靠截断的尾巴猜。

判别法（不依赖解析）：拿 `passed` 的条数与文件里的用例总数对一下，对不上就说明有红/未跑，
无论解析器说了什么。

## 更正一条流传的说法：文件级 `test.setTimeout()` **是**生效的（2026-08-25 实测）

有报告称「文件作用域的 `test.setTimeout()` 对本文件不生效，超时预算仍是 config 里的 90s」，
并据此建议去改 `rfc319-task-list-and-filters.spec.ts` / `rfc319-settings-sections.spec.ts`。
实测证伪：一个文件顶层写 `test.setTimeout(3_000)`、用例里睡 6 秒，报的是
`Test timeout of 3000ms exceeded`——**文件级调用确实作用于本文件的用例**。

真正会踩到的是**另一件事**：hook（`beforeAll` / `beforeEach`）有自己独立的超时预算，
`test.setTimeout()` 改不到它。所以「明明设了 240s 却在 90s 断」的现象，先看红在
hook 里还是 test 体里，再决定是 `test.describe.configure({ timeout })` 还是
`test.setTimeout()`。**不要**因为这个现象去删别人文件里本来正确的文件级设置。

## `git diff --cached --stat` 只给行数、不给归属——共享账本文件必须逐 hunk 认领（2026-08-25 实撞，主干红）

> 历史（RFC-376 起不再适用）：仅本节涉及 ledger-baselines、census 或 provenance 的部分；其余主题守卫与协作规则继续适用。

CLAUDE.md §提交纪律 要求「推之前 `git diff --cached --stat` 看一眼暂存区，出现任何你
没打算提的路径就停下」。这条挡得住**多出来的文件**，挡不住**同一个文件里多出来的行**。

实撞：我提交 `architecture/ledger-baselines.json`（我要改的是 RFC-319 的 gap 基线），
stat 那行显示 `11 +-`，我把它整个算作自己的改动。实际上里面混着并发 session 尚未提交的
一条 `rfc326-exempt-review-routes`，它点名的守卫文件 `…/rfc326-review-tool-route-guard.test.ts`
在 main 上并不存在——推上去之后清点脚本 ENOENT，RFC-317 T16 两条断言当场红。
同一笔还顺走了 `e2e-capability-ledger.json` 里对方新加的 5 行能力（证据指向一个同样
不在 main 上的 spec 文件），而配套的 `findings.json` 我没提，账本与审计台账条数也对不上。

**根因不在「忘了看」，在「看的东西粒度不够」**，再加一条容易被忽略的机制：
`git commit -- <path>` 提交的是那些路径的**工作树内容**，不是你 `git add` 的那一份。
所以「我只 add 了自己的 hunk」并不能保护你——`git add -p` 的选择会被随后的
`git commit -- <path>` 整个覆盖掉。

**规矩**：凡是**多人共写**的文件（本仓典型是 `architecture/*.json`、
`design/*/plan.md`、`design/*/findings.json`、`docs/*.md`、`STATE.md`），提交前一律

```
git diff --cached -- <file>      # 逐 hunk 读，不是 --stat
```

认领不出来的 hunk 一律先问，别猜。**账本类文件还要多问一句**：我这一笔里新增的条目
所**指向的文件**，在 `origin/main` 上存在吗？账本条目与它点名的文件必须同批落地，
少一个就是一条 ENOENT 型的红，而且红的信息里不会提「谁把它带上来的」。

**误发布别人在制内容之后怎么办**：撤销自己发布的那部分（把文件恢复成对方未提交时的
样子），**不要**替对方把缺的文件一起补提——那是在替别人决定「他的工作可以发布了」。
撤完立刻告诉对方哪几处被撤了、他们重提时要连带哪些文件。

**如果你改用 `commit-tree` 绕开共享 index，记得回头把 index 对齐。**
临时索引（`GIT_INDEX_FILE` + `read-tree HEAD` + `update-index` + `commit-tree` +
`update-ref`）是这棵共享树上最干净的提交姿势——工作树与共享 index 全程不动，别人的
在制品不可能被带走。但它有个**必须收尾的副作用**：HEAD 前进之后，共享 index 对这些
路径仍停在旧内容上，于是 `git status` 里新文件显示成 `D `（暂存删除）、改过的文件显示成
`MM` 且 index 落后于 HEAD。**任何 session 一次裸 `git commit` 就会把它们按旧内容提回去**，
等于当场回退你刚推的东西。收尾一句就够：

```
git reset -q HEAD -- <你刚提交的那些路径>
```

它只把 index 对齐到 HEAD，**不碰工作树**，所以别人未提交的编辑原样保留。
（2026-08-25 实撞：两笔 commit-tree 之后 status 里出现两条 `D  e2e/rfc319-ops-*.spec.ts`。）

## 「固定 sleep 之后直接断言终态」是一枚定时炸弹，忙碌的 runner 上必然响（2026-08-25 主干实撞）

`Backend tests (ubuntu-latest shard 3/4)` 红在
`change-narrative.test.ts` 的「RFC-239 config: deps.runtimeName selects the per-feature
runtime row」，`Expected: "ready" / Received: "generating"`。成因不是产品回归，是那条用例
`await new Promise((r) => setTimeout(r, 80))` 之后就断言异步生成已经落定——80ms 是**在本机
量出来的经验值**，CI runner 一忙就不够。这类红与提交者的改动毫无关系，只会让下一个人先
花时间排除自己。

**修法是轮询到终态，不是把 80 改成 800**（改大只是把炸弹推远，而且让快的时候也白等）：

```ts
async function settleX(id: string): Promise<void> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const s = await getXStatus(id)
    if (s?.status !== 'generating') return // 终态就返回
    if (Date.now() > deadline) throw new Error('10s 内没有落定，仍停在 generating')
    await new Promise((r) => setTimeout(r, 10))
  }
}
```

**怎么证明这个修法真的有效**（别只跑三遍绿就宣布好了——本机快，跑一万遍也绿）：把被等的那段
人为放慢（例如给 `runFn` 加 `await sleep(300)`），然后**同一文件、同一条件**下比新旧两种写法：
实测旧写法 `10 pass / 1 fail`（`Received: undefined`），新写法 `11 pass / 0 fail`。
这条对照才是证据，三次本机绿不是。

顺带一提：`setTimeout` 本身不是罪——用在「模拟被测对象要跑多久」（放在 `runFn` 里）是对的，
罪在「用它替代对终态的等待」。全仓 `packages/backend/tests/` 下还有十来个文件带固定 sleep，
逐个甄别成本不低，但**下次谁的分片红在这类断言上，先照上面的对照实验判一次**，别急着重跑。

## `bun:sqlite` 的 `db.exec()` 对多语句脚本里的约束错误**不抛异常**——夹具会「报成功、种零行」（2026-08-25 实测最小复现）

`e2e/command.ts` 的 `runSqlite`（走 `fixtures/sqlite-exec.ts` 的 `db.exec(sql)`）是全仓 e2e 造数据的
主力。它有一个会静默毁掉整条用例的行为：**一段多语句脚本里只要有一条撞了约束，整个事务回滚、
一行都不落库，而 `exec()` 本身不抛任何异常**，调用方看到的是「成功」。

最小复现（实跑）：

```ts
db.exec(`CREATE TABLE m (id TEXT PRIMARY KEY, trig TEXT REFERENCES m(id) ON DELETE SET NULL);`)
db.exec(`PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
INSERT INTO m (id,trig) VALUES ('a',NULL),('b','a'),('c','ghost');
COMMIT;`)
// → exec 没有抛；rows: []   ← 连合法的 a / b 两行也一起没了
```

后果不是「夹具没生效」这么温和：**随后的 UI 断言会红在一个完全错误的原因上**，排查的人会先去怀疑
产品、怀疑选择器、怀疑时序，而真正的原因在几十行之前那句「成功」的夹具里。

**写夹具的纪律**：种完必须**回读自证**（`SELECT` 出来数一下行数 / 关键字段），别信 `runSqlite`
的返回。`e2e/rfc319-workgroup-room-and-delivery.spec.ts` 的 WG-37 有一处按这条写的注释可参考。
**根治建议**（未做，登记在 `docs/audit-backlog.md`）：`fixtures/sqlite-exec.ts` 的 exec 模式改成
逐语句 `prepare/run`，或执行后校验 `changes()`。

## 沙箱重新同步到更新的 `origin/main` 之后，必须**重新 `bun install`**（2026-08-25 实撞）

`docs/dev-gotchas.md` 已有的那条说「clean sandbox 必须在里面自己 `bun install`」，但没说**每次
重新展开之后都要再来一次**。实撞：沙箱按新的 `origin/main` 重新 `git archive | tar -x` 之后，
前端构建红在

```
[vite]: Rollup failed to resolve import "decode-named-character-reference" from
  packages/frontend/src/components/prose/rehypeWrapAnchors.ts
```

——那是并发 session 刚落的一笔带进来的**新依赖**，而沙箱的 `node_modules` 还是上一次装的。

**更阴的是它伪装成什么**：我当时用 `bun run build:binary:e2e 2>&1 | tail -1` 取输出，正好只取到
一行空行，而外层 wrapper 的退出码是 0，于是**构建失败被完全吞掉**；playwright 随后用**上一次的
旧二进制**跑，4 条用例红——看起来像是用例假绿，实际是我在用一个过期的产品跑新用例。
`strings dist/stub-opencode-* | grep <新分支里的字符串>` 一查就现形（0 命中，且产物 mtime 停在上一次）。

两条纪律：①重新展开沙箱之后**无条件** `bun install --frozen-lockfile`；②**构建输出要看退出码，
不要 `| tail -1`**——管道会把退出码换成末段命令的，失败信息又常在中间几十行。

## Playwright 一条用例红之后会**换 worker**，`beforeAll` 重跑、daemon 也换一个（2026-08-26 实撞）

同一个 spec 文件里如果「后面的用例依赖前面用例留下的状态」，那么**第一条红的那一刻，
后续用例赖以存在的夹具会凭空消失**——worker 被丢弃、新 worker 重跑 `beforeAll`、daemon 换了一个。
症状是一条无关的红被放大成一串莫名其妙的连带红，排查的人会去追那些连带红的「根因」，
而真正的根因在最前面那条。

**纪律**：同一 spec 文件里**每条用例都要自带夹具**；不要写「第 3 条用例用第 1 条启动的那个任务」。
另外**不要图省事上 `describe.configure({ mode: 'serial' })`**——它会让第一条红之后其余
`did not run`，变异验证就无法按「红了几条」归因（见本文件「变异工装解析」那节）。

## `git fetch --all` 已经带回指向已取回提交的 tag，`--tags` 只对「不可达的 tag」有意义（2026-08-26 实测）

做变异实证时把 `fetch --all --prune --tags` 里的 `--tags` 拿掉，用例**没红**。别急着判用例假绿——
本地小实验就能定因：

```
origin: git init; commit; (clone) ; 然后 origin 上 git tag v1.0.0
mirror: git fetch --all --prune          # 不带 --tags
        git tag -l   →   v1.0.0          # 已经带回来了
```

`--tags` 影响的只是**不被任何已取回 ref 可达**的 tag（例如指向已被删分支的悬空 tag）。
夹具若不构造那种形态，去掉 `--tags` 就是**语义恒等变异**——属于「NO-BITE 三种成因」的第 1 种。
这条同时是个方法示范：**定因靠十行的本地实验，不靠推测**。

## 新增守卫测试必须同时登记进 `architecture/guard-manifest.json`（否则当场推红 main）

2026-08-26 实撞：往 `packages/frontend/tests/` 加了一个扫源码的守卫，没登记，
**backend 四个分片一起红七条**——RFC-317 的三套棘轮同时开火：

- `rfc317-architecture-ledgers.test.ts` ——「清单与磁盘逐条相等：删守卫 / 改守卫名 /
  **加守卫不登记**，三种都红」；
- `rfc317-guard-corpus-floor.test.ts`（T13）——扫语料的守卫必须自带
  `expect(<语料>.length).toBeGreaterThanOrEqual(N)`，且 N 与清单的 `minCorpusFiles` 两向相等；
- `rfc317-guard-negative-fixture.test.ts`（T14）——「扫语料 + 断言不存在」的守卫必须配负
  fixture：把伪造的违规喂给**扫描用的同一份判据**并断言它报。

**三个容易漏的点**：

1. **红在 backend，锅在 frontend**。守卫扫描面是 `packages/backend/tests` + `packages/frontend/tests`
   两棵树（`rfc317-ledger-highwater.test.ts:231-232`），但跑它的是 backend 分片。加了个前端测试
   却看到 backend 红，第一反应容易归因给别人——先跑
   `cd packages/backend && bun test ./tests/architecture/` 再判。
2. **负 fixture 必须喂「同一份」判据**。判据内联在 `test()` 体里是喂不进去的，得先提到模块顶层 /
   抽成纯函数；各留一份拷贝的话，fixture 证明的只是拷贝还活着——T14 的报错原文就这么写。
   再配一半反向断言（「组件接得住时必须闭嘴」），否则判据退化成恒报也照绿。
3. **`corpusScanner` 是按 AST 自动判定的**，不是自己填的：只要调了 `readdirSync` / `globSync` /
   `guardTestFiles` 等枚举语料的函数（`census.ts:482` 的 `CORPUS_ENUMERATION_CALLEES`）就算，
   躲不掉。清单里 `runner` 按所在包填（前端的全是 `vitest`，后端是 `bun`）。
4. **`keep` 要写明这条守卫为什么留着**（RFC-735，RFC-733 design §1.4）。长期的写 `{ kind: 'lasting', invariant }`，`invariant` 从同一个
   JSON 的 `invariants` 里挑；名单是封闭的，真是新的不变量才加一条（一句话加出处）。一份守卫一次扫描守着好几条的，其余几条写在 `also`（`rfc629-shared-program-guards` 就是）。过渡期的写 `{ kind: 'temporary', protects, retireWhen,
   replacedBy }`，`retireWhen` 三选一：`pathGone`、`countZero`（`counts.json` 的 `max`）、`rfcDone`（`design/plan.md` 的状态）。
   `rfc317-architecture-ledgers` 核对：名单与守卫两个方向都对得上；长期的结构守卫（`ast` / `source-text` / `regex`）必须有负对照；退役条件
   已满足而该行还在就红。只说“旧东西不得回来”的守卫先找更一般的规则：有就不写这条守卫，没有才是长期的，别拿 `pathGone` 当退役条件。

**动手顺序**：先写守卫 + 语料下限 + 负 fixture → `bun test ./tests/architecture/` 全绿 →
再加清单条目（按文件路径排序，`keep` 写明留着的理由）→ 再提交。反过来先提交必然红一轮。

## 后台的名字与操作都要有生产读者，红了先问“今天由谁做这件事”（RFC-735，2026-12-23）

`architecture/counts.json` 里三个数是 0：没有生产读者的导出（`exported-names-nobody-reads`）、没人取的第二个名字（`second-names-nobody-takes`）、
端口 / 服务 / 类上没有生产调用的操作（`operations-nobody-calls`）。测试不算读者；`scripts/` 与 `e2e/` 算。`rfc735-export-readers`、`rfc735-operation-callers` 会点名。按这个次序判：

1. **没有人用**：连同实现、以及只证明它的用例一起删。
2. **只有测试在用，而生产里另有一份在做同一件事**：让测试改测生产的那一份，再把生产改坏一处，看它是否变红。测试写得再全，测的是产品从不运行的副本就不是保护。
3. **测试需要它来布置数据**：放 `tests/helpers/`，用生产自己也在用的东西拼。
4. **进程级的状态，只有测试要清或要设**：名字以 `ForTests` 结尾，写进 `rfc735-export-readers` 的名单。

删名字时容易漏的几处：

- **按被删的名字 grep 找不全要改的测试**：守卫的名单、`counts.json` 的实测、“这个文件还有没有人 import”都会因此变。改完把 `guard-manifest.json` 列出的守卫全部跑一遍。
- **比较“两个名字是同一个对象”的断言**，第二个名字去掉之后变成自己比自己，永远是绿的，要一起删。
- **文字锁的主语要是产品文件**：函数搬进 `tests/helpers/` 之后，原来读源码文本的断言会跟着去读夹具，看起来还在，实际什么也没有保护。
- **计数只看语法**：同名的成员会互相遮住（`list`、`close`），所以操作的那个数只抓名字唯一的；端口上新加一个常见名字的方法时，自己确认有生产调用。

## `outward-layer-imports` 红了：里面三层从外面取了东西（RFC-736，2026-12-23）

`domain/`、`application/`、`public/` 向外取的数目是 0，`rfc376-structural-guards` 会点名哪个文件取了什么。按取的是什么判：

1. **只要一个类型**：写成 `import type`。它声明在本模块的外层时，挪进用到它的最里面那一层；公共入口只转出别的模块真的在取的那几个。
2. **要一条纯规则或一个常量，而它与读写文件、起进程的代码同在一个平台文件里**：拆成两个文件，例如 `platform/persistence/generationPointerDocument.ts`（格式与解析）与
   `generationPointerV2.ts`（读写）。判的是整条载入链：平台文件自己不碰外界，它再载入的文件碰了也算。
3. **要的是动作**（写文件、跑 git、开连接）：在本模块的 `application/ports/` 里写成接口，由装配或基础设施交入。公共入口想交出一个带数据库句柄的函数时也一样：取用方在自己的绑定接口里说出它，
   由 `bootstrap/` 绑上对方 `composition` 里的实现。

不要给规则加例外。现有的两样（应用层的日志；system-operations 取旧版本升级的冻结来源）是因为拆不了或不该拆。

给绑定接口加一个带句柄的成员时，两个引擎的黄金用例都要跑：SQLite 上事务句柄就是根句柄，绑到另一个句柄上照样全绿，只有 PostgreSQL 的录像里每条语句带着它所在的连接。

## 共享工作树上「改完账本再去跑测试」有一个窗口，别人会在窗口里覆写你的文件

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

2026-08-26 实撞，把 `main` 推红一次（RFC-317 T16「条目数与基线逐字相等」）：

1. 我改了 `architecture/e2e-endpoint-coverage.json`（来源 164 → 147）**并同批改了**
   `architecture/ledger-baselines.json` 的 baseline，脚本打印「基线已同步」；
2. 跑测试确认 46 pass 0 fail；
3. 跑了别的、又跑了一遍全量守卫；
4. `commit-mine.py` 提交这三个文件。

结果 committed 出来是「来源 147 / 基线 164」。原因：**②③④ 之间有几分钟窗口**，共享工作树上
另一个 session 覆写了 `ledger-baselines.json`（他们在 pin 自己的 provenance），而
`commit-mine.py` 取的是**工作树内容**，不是我写下去的那一份。测试当时是绿的，因为测试跑在
覆写**之前**——绿本身没有说谎，只是它证明的那份文件已经不是被提交的那份了。

**处置（两条，缺一不可）**：

- **账本 / 生成物这类「多 session 都会写」的文件，改完立刻提交**，别在中间插入长耗时步骤。
  中间要跑全量守卫的话，跑完**回到第 1 步重跑一遍写入**再提交。
- **提交后回读 committed 内容复核**，不要只信提交前的测试：
  ```
  git show HEAD:architecture/ledger-baselines.json | python3 -c '…' # 与来源逐条对数
  ```
  这一步几秒，是唯一能抓住「窗口期被覆写」的判据——提交前的任何检查都抓不到它。

同理适用于 `STATE.md` / `design/plan.md` / `docs/*.md` 等共享索引：那些文件用
「HEAD 内容 + 只有我这几行」的覆盖副本入库（`commit-mine.py` 的 `路径=覆盖文件` 形式），
从根上绕开这个窗口。账本类因为要跟着测试结果走，绕不开，只能靠「立刻提交 + 回读复核」。

## `architecture/ledger-baselines.json` 同时被两套机制盯着：改它之前先知道会踩到谁

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

2026-08-26 起，这个文件有**两个互相不知道对方存在**的看门人：

1. **RFC-317 的高水位棘轮** —— 要求每条 `baseline` 与来源账本的条目数**逐字相等**，且只许降。
   RFC-319 每落一批 e2e 就必须改它（夜跑的覆盖账本对账是逐条相等断言，来源改小了不同批改基线就必红）。
2. **RFC-294 N1a 的 content-addressed provenance** —— 把这个文件的**内容摘要**也 pin 进了 canonical
   snapshot（`packages/backend/tests/architecture/rfc294Canonical.ts` 的受管文件清单）。

于是「RFC-319 改一次基线」＝「RFC-294 的 pin 失效一次」，需要对方 repin。今晚实际发生过：
`f848bc130`（我改基线）→ `6e5c16be6`（对方 repin）。

**动它之前**：

- 只改**自己那几条**的 `baseline` 与 `why`，**绝不重排 `ledgers` 数组**——数组当前不是按 id 排序的
  （53 条，`ids == sorted(ids)` 为 False），任何重排都会同时打到两套守卫，且 diff 大到无法归因。
- 改完**立刻提交并回读 committed 内容对数**（见上一节的窗口期陷阱）。
- 改完顺手知会 RFC-294 那条线去 repin；对方若把这个文件从 digest pin 里排除，这一步才可以省掉。
- 排查红项时注意区分**内容差异**与**顺序差异**：RFC-294 的 projection 报的 diff 可能只是同一条目
  出现在数组不同位置（`-` 与 `+` 两侧内容逐字相同、位置不同），那与你的数值改动无关。

## 一个文件里塞多个变异时，Playwright 的「did not run」会伪造出 NO-BITE

2026-08-26 实撞：往同一份 8 条用例的 spec 打三个变异，跑完只见「1 failed / 7 did not run」——
后两个变异看上去都没咬人。**实际是三个全咬**：第一条红把 worker 打掉之后，同文件剩下的用例
根本没执行（既有 gotcha「Playwright 在失败后丢弃 worker」的直接后果），于是它们的变异**连
被检验的机会都没有**。

**判据**：报告里出现 `did not run` 就说明这一轮的归因**不完整**，不能据此写 NO-BITE。

**处置**：把每个变异**单独**注入，并用 `-g '<能力 id>'` 只跑它的目标用例——一次一枚、各自成局。
慢一些，但归因是确定的。批量注入仍然适用于**变异分散在不同 spec 文件**的场景（跨文件不会互相
带倒），只有「同一文件多枚」这一种形态必须拆开。

顺带：`mode: 'serial'` 会让这个问题更严重（第一条红之后**整个 describe** 剩余全部 skip），
所以本仓的 RFC-319 spec 一律不加 serial —— 那条约定的另一半理由就在这里。

## `page.waitForRequest` 在**请求刚发出**时就 resolve——别拿它当「写入已完成」（2026-08-26 主干红）

```ts
const req = page.waitForRequest((r) => r.method() === 'POST' && …)
await saveButton.click()
await req                       // ← 这里只保证「请求出门了」
const rows = await api('/api/…') // ← 慢机器上这一读会跑在写入完成之前
expect(rows.find(…)).toBeDefined() // ← 于是断言成「没落库」，而库里几十毫秒后就有了
```

`waitForRequest` 等的是**请求发出**，不是响应回来。只要后面紧跟着「去服务端读一下确认
落库了」，这就是一枚在慢 runner 上必响的定时炸弹——`windows-latest` 分片实测红，**两次
重试都红**（所以它不会被 Playwright 的 retry 掩盖成 flaky，而是直接把主干推红）。

改法是等**响应**，请求体照样拿得到：

```ts
const res = page.waitForResponse((r) => r.request().method() === 'POST' && …)
await saveButton.click()
const done = await res
expect(done.ok(), `POST 以 ${done.status()} 收场：${await done.text()}`).toBe(true)
const body = done.request().postDataJSON()   // 请求体一样能读
```

顺带把「界面显示成功但请求其实失败了」提前一层暴露：不加 `res.ok()` 那条时，POST 被服务端
拒了也只会在后面报「没落库」，把人引向错误的方向。

**本机复现方法**（用来验证修法，而不是靠「重跑就过了」）：给那条请求人为加延迟，旧写法当场红、
新写法绿。

```ts
await page.route('**/employees', async (route) => {
  if (route.request().method() !== 'POST') return route.fallback()
  await new Promise((r) => setTimeout(r, 1500))
  await route.continue()
})
```

判断自己有没有踩：`waitForRequest` 本身没问题——**只有当它后面跨越了「写入完成」这条线**
（紧接着读服务端 / 读库）才是坑。只拿请求体做断言的用法不受影响。

## 同一条纪律对 `design/plan.md` / `STATE.md` 同样成立——文档也会把主干推红（2026-08-26 实撞）

上一节讲的是 `architecture/*.json` 账本。**共享的文档索引是同一个坑，而且更容易松懈**：
`design/plan.md` 的 RFC 索引表、`STATE.md` 的进行中/已完成清单，恰恰是最容易同时被两个
session 改的文件——每个新 RFC 都要往里加一行。

实撞：我提 `design/plan.md`（只想把 RFC-319 的状态改成 Done），按路径提交的工具读的是
**工作树内容**，于是把并发 session 尚未提交的 RFC-328 索引行一并推了上去。而
`design/RFC-328-*/` 目录还是他们的未追踪 WIP，索引里那条相对链接在主干上打不开，
`Markdown link check (design/)` 当场红——**一次纯文档提交把主干推红了**。

两条可操作的结论：

1. **改共享文档索引前先 `git diff HEAD -- <file>` 逐 hunk 认领**，与账本文件同等对待。
   「这只是文档」不是豁免理由：`design/**` 有 lychee 链接检查，`e2e/**.md` 有 prettier 检查，
   两者都会红成必修项（`docs/**` 反而不在 format 检查里，见 `package.json` 的 `format:check*`）。
2. **撤回时用「HEAD 内容 + 只去掉我误提的那行」做覆盖提交，工作树一个字节不动**。
   这样那一行会立刻以「未提交改动」的身份回到工作树，仍在原作者手上，跟着他们的目录
   一起提交即可，不必让人重写——比 `git revert` 整笔或直接删掉他们的行都干净。

连带一条通用规律：**RFC 索引行必须与 RFC 目录同批提交**。先登记后落档在单人工作流里
无害，在共享工作树上就是一颗随时会被别人顺手带走的雷。

## `git archive` 出来的沙箱**不是 git 仓**，`git checkout -- <file>` 在那里静默失败（2026-08-26 实撞，一整轮变异验证作废）

洁净沙箱的标准做法是 `git archive origin/main | tar -x -C $SBX`（见本文件「沙箱重新同步」一节）。
它给的是一棵**没有 `.git` 的普通目录树**。于是变异脚本里这一行：

```sh
perl -pi -e 's/…/…/' $SBX/packages/backend/src/…    # 注入
bun run build:binary:e2e && bunx playwright test …  # 跑
git checkout -- packages/backend/src/…              # ← 还原：fatal，但脚本继续往下走
```

`git checkout` 报 `fatal: not a git repository` 之后**脚本照跑**（除非 `set -e` 且没被管道吃掉），
第一条变异于是一路带进第二条的跑——两条变异叠在一起，第二条的红无法归因，整轮结论作废。

三条纪律：

1. 沙箱里还原用**从源仓重新取那一个文件**：`git -C $REPO show origin/main:$REL > $SBX/$REL`；
2. 还原之后**立刻核对**（`grep -q '<原文特征>' && echo ok || exit 1`），别信「命令跑过了」；
3. 注入之前也核对一次注入确实生效——注入失败 + 还原失败会合谋造出一个「全绿」的假结论。

同一条也适用于主工作树：那里 `git checkout` 能用，但**共享工作树上它会连别人的改动一起还原**，
所以自己备份、按字节还原（`cp` 到临时目录，跑完 `cp` 回来，再 `shasum` 对一遍）更安全。

## 给守卫加语料下限时，`readdirSync` 必须写在**断言所在的作用域**里（2026-08-26 实撞）

`census.ts` 的 `corpusFloor` 沿着**本作用域**把被断言的量追回枚举调用（`readdirSync` 一族）。
隔一层局部 helper 它就追不回来：

```ts
const baselines = (dir: string) => readdirSync(dir).filter((f) => f.endsWith('.png'))
test('…', () => {
  expect(baselines(DIR).length).toBeGreaterThanOrEqual(100) // ← corpusFloor 记成「没有下界」
})
```

于是 RFC-317 T13 报「扫语料却没声明语料下限」，而你明明写了。把枚举调用挪进同一个 test：

```ts
test('…', () => {
  const files = readdirSync(resolve(ROOT, DIR)).filter((f) => f.endsWith('.png'))
  expect(files.length).toBeGreaterThanOrEqual(100) // ← 这样才认
})
```

顺带两条同族规则：下界的阈值必须是**数字字面量**（变量不认，`toBeGreaterThan(N)` 记成 `N+1`）；
`guard-manifest.json` 的 `minCorpusFiles` 要填**同一个文件里最大的那个下界**。不确定就直接调
`sourceUnit` + `corpusFloor` / `isCorpusScanner` / `assertsAbsence` / `negativeFixtureAssertions`
问一遍它自己，比照着猜快得多。

## 往 `ledger-baselines.json` 加条目要插在 **RFC-294 N1 spec 段之前**（2026-08-26 实撞）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`rfc294Canonical.ts` 的 `projectGovernanceArtifacts` 会把所有 N1 spec 条目**重排到队尾**
（非 spec 条目保持原相对顺序），然后 N1b 断言「投影 === 磁盘」逐字节相等。所以顺手 `append`
到数组末尾会红在 N1b 上，而报错看起来像「你加的条目内容不对」，其实只是**位置**不对。

插到最后一条非 `rfc294-` 条目之后即可：

```python
rest = [l for l in ledgers if l['id'] not in mine]
anchor = max(i for i, l in enumerate(rest) if not l['id'].startswith('rfc294-'))
ledgers = rest[:anchor + 1] + mine + rest[anchor + 1:]
```

这条与本文件「`ledger-baselines.json` 同时被两套机制盯着」是同一族：改它之前先想清楚会踩到谁。

## WS 驱动的列表刷新一律用 `invalidateQueries`；`resetQueries` 会把用户正在看的那一屏清空（2026-08-26 用户实报）

用户报 `/tasks`：「每次任务状态更新都会刷新整个任务列表，导致任务列表一直在闪」。根因不是
渲染性能，是**刷新姿势**：`useTaskOperationsSync` 收到 WS 帧后只置脏（`refetchType:'none'`），
再由一个 15 秒定时器调 `queryClient.resetQueries` 整表重建（RFC-244 §5.3 的原设计）。

`resetQueries` 的语义是**把查询清回初始态**，不是「重新取一遍」：

- `data` 变 `undefined` ⇒ `isLoading` 翻 true ⇒ 页面里 `{isLoading && <LoadingState/>}` 那一支
  接管，整屏换成转圈；
- `{items.length > 0 ? <List/> : null}` 这类写法会把列表整个**卸载**，`VirtualList` 重挂后
  滚动位置回到顶部，展开着的子分支（同前缀 key 的子查询）也各自塌成 spinner；
- 对 `useInfiniteQuery` 还额外**丢掉已翻的页**，塌回第 1 页（RFC-311 的
  `audit-2026-08-18.md:165` 当时就记下了这一条，但没人把它当缺陷处理）。

`invalidateQueries`（默认 `refetchType: 'active'`）则保留 `data`：后台把已加载的各页重取一遍，
全部到齐后**原子替换**，React 按 key 复用行的 DOM 节点 ⇒ 状态 chip / 耗时就地变，滚动位置、
展开态、翻出来的页全留着。列表面的实时同步要的是后者；`resetQueries` 只适合「换了身份 / 换了
筛选维度，旧数据必须当场作废」的场景。

**测这件事的判据比结论更容易写错**：

- 组件测里如果 mock 的 `fetch` 立即 resolve，「清空 → 重填」会被合并进同一个 React 批次，
  中间那一帧空态**根本不会提交到 DOM**——把实现换回 `resetQueries`，用例照样全绿（2026-08-26
  实测，两条断言当场作废）。mock 必须能**挂住**请求（`hold()` / `release()`），在「请求已发出、
  响应还没回」的那一刻断言，才复现得出用户看到的那一下。
- 有效的判据有两条，都对着用户真正感知的东西：①用 `MutationObserver` 数整表 loading 有没有被
  插入过一次；②更新前给某个**与本次推送无关**的行元素挂一个标记属性，更新后看标记还在不在
  ——整表重建会换掉 DOM 节点，就地更新不会。两条在真浏览器 e2e 里同样成立（本次
  `rfc319-task-list-and-filters.spec.ts` TASK-21 即按此改写，变异实证咬中）。

## 扫文件系统的守卫在共享工作树上会「本地红、CI 绿」——别照着本地的红去改台账（2026-08-26 实撞）

`tests/rfc-index-status-drift.test.ts` 的「AC 证据索引缺口逐字相等」用 `readdirSync('design')`
枚举 RFC 目录，而不是问 git。于是它看见的是**这棵共享工作树里的全部目录**，包括并发 session
还没提交的 `design/RFC-328-…`、`design/RFC-316-…`。后果是两个方向都会骗人：

- **本地红、CI 绿**：别人的未提交 RFC 目录进了 `measured`，台账里当然没有它 ⇒ 本地 `toEqual` 红。
  照着这条红往台账加 `'RFC-328-…': 0`，CI 那边（干净 checkout 看不见这个目录）就会反向红成
  「台账里有、measured 里没有」——一次修出两条红。
- **本地绿、CI 红**：反过来，别人**刚提交**的新 RFC（如 RFC-329）需要在台账登记，而你本地
  可能还没 fetch 到，测试照样绿。

**判据**：动这类台账前，用 **git 跟踪面**重算一遍，而不是信本地目录列表：

```python
tracked = {x.split('/')[1] for x in git('ls-files','design').split() if x.startswith('design/')}
```

两边对不上的条目，先看它是不是别人的未提交产物——是的话本地那条红与你无关，别动台账。
同族的还有「凡是 `readdirSync` / `glob` 语料的守卫」：语料面越接近文件系统，越容易被共享
工作树污染；`git ls-files` 才是与 CI 同构的那一面。

## N1 账本（`rfc294-*`）涨了要**两笔**提交（2026-08-30 review §A3 起；此前是三笔）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`ledger-baselines.json` 里 `rfc294-*` 这几条是 canonical 投影（`n1LedgerSpecs`）逐字生成的；
`projectGovernanceArtifacts` 现在会把 current 文件里同 id 条目上的 `allowGrowth` 原样带进投影，所以
涨账那笔可以同时让 N1b「subset ledgers project into canonical truth」与 RFC-317 T17「只降不升」都绿：

1. **内容笔**：代码 + `bun run architecture:write --snapshot-sha HEAD` 再生成的全部 artifact + 涨账条目上的
   `allowGrowth`（N1 条目也可以直接写在 `ledger-baselines.json` 上，生成器保留它）；
2. **退许可笔**：把 `allowGrowth` 删掉再 `architecture:write --snapshot-sha HEAD` 一次——T17 要求「本 commit 未涨
   就必须删」，所以它必须是**紧接着**的下一笔（两笔一次 `git push`，CI 只评估推送顶端）。

不涨的刷新只要**一笔**：N1a 已不再要求 `git show <currentSnapshotSha>:<path>` 与当前文件 byte-equal（四份治理账本各自
已被更强的判据钉在源码上：commons R1/R2 exact equality、guard-manifest 两向钉死、ledger-baselines「与源码逐字相等」+ T17），
`currentSnapshotSha` 只须是 HEAD 历史上可达的已提交祖先，`contentDigest` 与当前 payload 相等即可。RFC-328 时代的
`b0aa3fadb → cc29ecc6d（normalize）→ 8fa602a5f（pin）` 三笔形状不再需要。

历史记录（2026-08-27，RFC-330 实撞）：当时 N1 条目不接受手写 `allowGrowth`，两个守卫在同一笔里不可能同时绿，只能靠
「内容 / 归一 / repin」三笔并一次 push 消化；这个形状自 2026-08-13 起让 142/1313 个 commit 变成 `chore(architecture)`
refresh/pin，是 review §A3 改协议的直接理由。

## 只有 `owner_user_id` 的表不是权限（RFC-330，2026-08-26）

`employee_tool_registrations` / `employee_job_templates` 自 RFC-310 起带着 `owner_user_id`，看起来
像「有归属」，但它们不在 `ACL_RESOURCE_TYPES` / `ACL_TABLES` 里、也没有 `visibility` 列——kernel
的任何判据都作用不到，那一列只是记录。持有 `digital-employees:update` 的任何账户都能改 / 发布 /
退休别人的工具与模版，还逃过了 `rfc317-acl-column-enrolment-guard`（守卫只对 owner + visibility
**双列**发作）。判「有没有权限控制」的唯一依据是**类型是否在 `ACL_RESOURCE_TYPES` 里且路由接了
`requireResource*` / `filterVisibleRows`**，不是表里有没有 owner 列。

接一类新 ACL 资源要同步的登记点（RFC-330 逐条实撞）：shared `ACL_RESOURCE_TYPES`、schema
`resource_grants.resource_type` 枚举、`ACL_TABLES`、`OWNER_NAME_UNIQUE_PARTITIONS`（有 owner×name
唯一索引的才登记；分区列写在描述符里）、`routes/resourceAcl.ts` 的 `ACL_PERMISSION_PREFIX`、
`rfc099-acl-endpoints-matrix` CASES、`contracts/registry.ts`、
`rfc329McpSurfaceLedger.ts` 叶子（GET `not-in-scope` / PUT `never`）+ `ledger-baselines.json` 的
`allowGrowth`。路由上的成员 / 协作面**别挂类型专属权限点**（`development-missions:*`）——
`rfc317-permission-domain-ownership` 的泄漏账本只减不增，用 `tasks:update` 这类通用点。

## RFC 文档里的 `file:line` 锚点按已提交 blob 取（RFC-330 设计门实撞）

共享工作树里躺着别人的未提交改动时，`sed -n` 读磁盘得到的行号会随他们的在制品漂移
（RFC-330 落档时 `db/schema.ts` / `services/task.ts` 就被 RFC-328 的在制品挪了几十行，
设计门当场判「锚点对不上」）。写进 `design/**/*.md` 的锚点一律 `git show <sha>:<path> | nl -ba |
sed -n 'a,bp'` 取，并在文档头写明基线 sha；复核也用同一条命令。

## 删掉一条 legacy import，会有**别处的账本**当场变 stale 而红（2026-09-03 主干实撞）

> 历史（RFC-376 起不再适用）：仅本节涉及 ledger-baselines、census 或 provenance 的部分；其余主题守卫与协作规则继续适用。

本仓有一批「**live consumer 精确账本**」型守卫：测试里手写一张 `A.ts → B.ts` 的边表，再从源码实测
一张同形的表，断言**两张表逐条相等**——多一条是「没登记」，少一条是「stale」。典型的是
`tests/rfc345-resource-acl-facade-retirement.test.ts` 的 `EXACT_COMPATIBILITY_DEBT`（`services/resourceAcl.ts`
的全部存活消费者），同类还有 `OFF_DAG_OFFERED_EDGE_DEBT`、`RAW_TRANSACTION_SITES` 等。

它们的判据是**双向**的，所以「把一条 legacy import 改成走 public 出口」这种**纯改善**照样把主干推红：
你删掉了消费者，账本里那条边就没有实测对应物了。RFC-352 T9 实撞——`1ab271af2` 只是把
`sqliteMemoryCatalog.ts` 的 `hasResourceAclBypass` 从 `@/services/resourceAcl` 改到
`resource-catalog/public/types`，CI run `33718571164` 的 Backend shard 4/4 就红在
`all live classic compatibility consumers have source-derived exact successor debt`。

**动手前的一步**（成本几秒，能省一轮红→修→再推）：

```
rg -n "<你要删掉的那个 import 的源文件名>" packages/backend/tests | grep -v '\.test\.ts:.*import '
```

即：拿**被 import 的那个文件路径**（不是你改的文件）去 `tests/` 里搜，凡是把它写成**字符串字面量**
的地方，多半就是一张账本。命中了就顺手把对应条目一起删/改，跟改动放同一笔提交。

**更一般的那条**：本仓的守卫**不都住在 `tests/architecture/`**。只跑 `tests/architecture/` 加几个点名
守卫，验证面比改动面窄——同一天里这个模式咬了三次（`commons-manifest.json` 手工锚点、
capability-forge 合同、`join()` 拼出来的哨兵路径）。改动触及**跨文件的合同 / 账本 / 公共出口**时，
按「被改动路径的字符串出现在哪些测试里」来定要跑哪些测试，而不是按目录。

**同一天的第二遍**：把那两条边从账本里删掉之后，`ledger-baselines.json` 里对应条目的 `baseline`
也要一起减小——RFC-317 T16 的判据是「条目数与基线**逐字相等**」，**减**了不改基线同样是红
（差额会变成下一个人的免费槽位）。我跑了被删边的那个测试文件确认它自己绿了，却没回头再跑一遍
`tests/architecture/`，于是同一个改动把主干推红了两次（`1ab271af2` 与 `247331ae5`）。
顺带一条：`allowGrowth` 是**一次性**的——涨已经落进上一笔提交之后，相对当前 HEAD 就不再有增长，
T17 的「allowGrowth 无过期条目」要求当期把它们删掉，否则下一笔又红。

## `public/` 不许点名 provider 适配器——它与 R2 叠起来只剩「bootstrap 装配」一个解（2026-09-04 实撞）

**症状**：给 memory / resource-catalog 落了跨 context 用的 tx-bound participant 之后，
很自然地在各自 `public/participants.ts` 里 `export { markFusedSync } from '../infrastructure/sqlite…'`，
让消费方（另一个 context 的 composition）从 public 取。结果 `tests/architecture/rfc349-provider-cutover.test.ts`
的「provider-specific business dependencies are exact legacy debt and cannot grow」当场红。

**为什么**：那条判据看两样东西——import 的 **specifier 里有没有 `sqlite` / `postgresql`**，以及
**被 import 的名字匹不匹配 `/Sqlite|Postgresql/`**；`isBusinessOrTransport` 把模块的
`application | domain | engine | public | inbound` 五层与传输层算在内（`platform/http`、`platform/mcp`、`platform/websocket`，
以及 `bootstrap/httpApplication.ts`、`bootstrap/httpRoutes.ts`；`composition` / `infrastructure` 与 `cli/*` 不算）。
所以 `public/` 里出现 `from '../infrastructure/sqliteXxx'` 必中。
而那份账本的注释写死了**只能缩不能涨**：「New code must accept an owner-defined port from bootstrap
instead of importing another SQLite/PostgreSQL factory.」

**它和 RFC-317 R2 是一对夹子**：R2 要求模块之间只能经 exact `public/*` 交换东西（不许深入别人的
`composition/` / `infrastructure/`），provider-cutover 又要求 `public/` 不许点名 provider。两条叠起来，
**跨 context 的 provider 装配没有任何模块内的合法落点**，只剩：

> 模块之间只交换 **provider 中性的端口类型**；具体挑哪个 provider 一律在 **bootstrap
> （`bootstrap/daemonApplication.ts` / `bootstrap/daemonSessionAdapters.ts`）或 system-operation 根**上完成。

**做法**：owner context 在自己的 `composition/` 下开一个装配出口（`composition.ts` 或
`composition/xxx.ts`，那一层不在判据的负样本里），消费方的 compose 函数把 participant 作为**入参**收，
根上把两者接起来。测试用同一份装配（抽个 `tests/helpers/*Participants.ts`），别在测试里 stub 一个
形状相近的假货——那会让用例退化成「只验自己那张表」。

**顺带一个同族守卫**：`public/` 里的类型名以 `Actor|Authority|Capability|Claim|Token|WorkerIdentity|Tx`
结尾会触发 capability-forge 检查，brand 必须是**该 public 文件里的 `declare const … : unique symbol`**，
不能是从 `domain/participantBrands.ts` 导出的运行时 symbol——后者谁都能 import 来伪造一个结构等价物。

## `git archive` 导出树只隔离「按路径读的源码」，**不隔离 workspace 包**（2026-09-04 实撞）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

共享工作树上要把普查 / 门禁跑在「只含自己改动」的树上时，`git archive <commit> | tar -x` 到临时目录、
再软链 `.git` 与 `node_modules` 是个好办法——**但只对按路径读文件的工具成立**（`architecture:write`
这类普查是的）。

**跑测试不成立**：`node_modules/@agent-workflow/shared` 是 workspace 软链，指回**真实工作树**的
`packages/shared`。于是导出树里跑 backend 测试，吃到的仍然是别人此刻未提交的 shared 改动。
2026-09-04 实撞：并发 session 的 schema v6 在制品让一条字节级绊线在**本地任何一棵树上**都红，
在 CI 的干净 checkout 上却是绿的，白查了半小时。

**结论**：导出树用来重采账本；判断「这条红是不是我的」优先去查 **CI 上该 sha 的结果**，
本地只用来复现已经确认存在的红。

## 改前端也会让架构账本变 stale（2026-09-03 实撞）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`architecture:write` 的普查输入面是 `packages/{backend,shared,frontend,system-mocks}/src`。
只改了一个前端组件 + 加一条前端测试，同样要重采，否则 `rfc294-canonical-manifests` 当场红。
「架构账本只跟后端有关」是错觉——**任何落在那四个 `src` 下的改动都要重采**。

### 大迁移推之前的最小自查（RFC-359 T1/T2 三次推红的教训）

CI 是唯一权威门，但**改了几十个文件的迁移**推上去红三次（2026-09-05：格式 18 个文件、三条源锁 /
棘轮、一条 eslint unused import、一条 S-10 事务守卫），每次都是 15 分钟一轮的 CI 才告诉你。这类
提交前本地花 3 分钟做这四件事，能把它们全部提前抓住：

1. `bun run typecheck` + `bun run lint`（**全量**，不是只 lint 改过的文件——批量改 import 的脚本
   会在你没碰的文件里留下 unused import）；
2. `bun run format:check`（改 import 的脚本 / `git rm` + 手写文件都不会自动过 prettier）；
3. 守卫族分批跑：`bun test tests/architecture tests/rfc294-architecture-preflight.test.ts tests/rfc328-architecture-guards.test.ts`
   与 `bun test tests/*guard* tests/*lock* tests/*inventory* tests/*grep* tests/rfc349-* tests/rfc317-* tests/lifecycle-* tests/scheduler-audit-*`
   ——源锁、逐文件棘轮（tasks.status 直写 / node_runs 直写 / allowTerminal / RFC-254 平台面 /
   S-10 事务形态）多半不在你改的测试文件里；
4. 几百个测试文件**合在一个 bun 进程里跑会互相干扰**（路由注册表是进程级的，会出现
   `declared operation has no mounted binding` 一类假红）——看到成批的路由测试失败先把那几个
   文件单独跑一遍再判断，别急着改产品代码。

## 双引擎测试是缺省：`describeEachProvider` 的用例本地怎么跑（RFC-359 §11.1，2026-09-04）

`packages/backend/tests/helpers/eachProvider.ts` 的 `describeEachProvider(name, body)` 把同一段
断言在 SQLite（内存库）和 PostgreSQL（真库）上各跑一遍，body 拿到的是 `DatabaseSession` +
`EngineCapabilities` + provider-中立客户端，**拿不到 provider 名**。PostgreSQL 半边**缺库即红、
不是 skip**——「无库则跳过」正是 12 条只在 PostgreSQL 上成立的 P0 穿过全部验收的机制
（`design/dual-provider-parity-audit-2026-09-04.md`）。

- **CI**：ubuntu 四个分片各带一个 `postgres:17` 服务容器（`AW_TEST_POSTGRESQL_URL`）；macOS
  runner 起不了服务容器，是全 CI **唯一**一条显式 `AW_TEST_PROVIDERS=sqlite` 的 lane。
- **本地只想跑 SQLite**：`AW_TEST_PROVIDERS=sqlite bun test <file>`。不设它就是双引擎缺省，
  没库会红——这是设计，不是环境坏了。
- **本地跑真 PostgreSQL**：随便一个可以被**整个清空**的库即可（harness 每个文件
  `drop schema … cascade` 再迁移，每个用例前 TRUNCATE 全部业务表并把迁移种下的行种回）：
  `docker run -d --name aw-pg -e POSTGRES_PASSWORD=postgres -p 55432:5432 postgres:17`，然后
  `AW_TEST_POSTGRESQL_URL=postgresql://postgres:postgres@127.0.0.1:55432/postgres bun test <file>`。
  **不要**指向任何有数据的库。
- 进程级 schema 投影（`db/providerSchema.ts` 的 `activeProvider`）是全局的，harness 在每个用例
  前显式选引擎、用完还原；自己手写 PostgreSQL 用例时同样要 `selectDatabaseSchemaProvider`
  成对使用，否则会渗进同进程后面的文件（本仓有前科）。
  （RFC-395 I-b 起作废：投影已删除，用例与业务代码一样从句柄取表 `tablesOf(db)`，无需选引擎。）
- **Bun.SQL 的字符串绑定参数会按 json 类型二次序列化**：`pool.unsafe('… $1::json', ['[...]'])` 送到服务端的是
  JSON **标量** `"[...]"`，`json_populate_recordset` 报 `cannot call json_populate_recordset on a scalar`。
  要把 JSON 数组文本当 json 用，改成带唯一标签的美元引号内联（`$aw_seed$…$aw_seed$::json`），别走绑定参数。
- **PostgreSQL 迁移器只投影 DDL，不种子行**：SQLite 迁移脚本里 `INSERT` 的行（`committed_event_family_cutovers`、
  `auth_login_policy`、框架内置资源……）生产上是随 RFC-349 逻辑复制从 SQLite 带过去的。一个「只迁移过」的
  PostgreSQL 库上 `appendCommittedEvent` 会直接 `cutover is missing`。harness 因此在迁移后把一个刚迁移完的
  SQLite 内存库整表按外键拓扑复制进去，两个引擎的「起点」才是同一个；自己手写真库用例时同样要先种这些行。

## 本地双引擎套件**不能两批并行跑**：PG harness 按文件 `drop schema … cascade`，共用一个库就互相清库（2026-09-05 实撞）

`tests/helpers/eachProvider.ts` 的 PG 侧隔离是「每个文件开头 `drop schema if exists agent_workflow cascade` 再迁移」，
schema 名固定、库由 `AW_TEST_POSTGRESQL_URL` 指定。两个 `bun test` 进程同时对着同一个库跑，A 文件的 schema 会被 B 文件
的开头整个删掉——症状是大片 `[postgresql]` 用例 `(unnamed)` 失败（beforeAll 就挂了）、同一文件单独重跑全绿，很像 flake
但不是。本地跑多批套件时**串行**，或给第二批换一个数据库名（同一实例下 `createdb` 一个新库即可）。

## 合一「两笔同步写」成「两笔异步事务」时，先找可见性缝（RFC-359 批 2f 事故）

批 2f 把 SQLite 的 node 执行投影合到统一事务原语上，本地只跑了消费面文件与守卫，推上 main 后 backend
八个分片 + e2e 全红。根因不是 SQL 写错，而是**时序**：合一前 SQLite 的两笔写（铸 born-done 的 io-virtual 行 /
写它的输出）都是 dbTxSync 同步落库，挤在同一个 tick 里；统一事务在新的事件循环任务里开始（T11d 旁观者隔离），
两笔之间多出一个宏任务，另一条调度扫描就在缝里看见「done 但没有输出」的行并派发下游。修法是把不变量做回原子
（`NodeRunMintInput.outputs`：行与初始输出同一事务），不是把事务改回同步。

同一批还撞了第二类：测试把「合一前恰好同步」当成契约（`rfc287-t13` 断言准备行在 `startTask` 返回时已存在；
`runner.test.ts` 把 BUSY 注入在 insert 语句上、依赖包住整笔 dbTxSync 的重试）。合一批次的本地自查**必须**包含
`scheduler*.test.ts` / `runner*.test.ts` / `rfc287-*` 这类端到端调度套件（逐文件跑，避免跨文件目录污染），
只跑消费面文件与架构守卫抓不到时序缝。

## 模块顶层常量捕获 `@/db/schema` 的列会绕过 provider 投影（RFC-359 W4-B4a 实撞）

`@/db/schema` 导出的表由 `materializeDrizzle` 编译，并经 `providerTableFacade` 包装为 **Proxy 门面**：每次属性访问（`memories.createdAt`）
都按**当时激活的 provider**（`selectDatabaseSchemaProvider`）解析到 SQLite 或 PG 的那份列对象。所以
`const COLUMNS = { createdAt: memories.createdAt, … }` 这种**模块加载时**捕获的列，会永久钉在加载那一刻的
provider 上。PG 进程里只要该文件在切投影之前被 import（测试进程里几乎必然：harness 缺省先激活 sqlite），
bigint 列就丢掉 PG 侧 `bigint({ mode: 'number' })` 的 mapper——`createdAt` / `version` / `approvedAt`
以**字符串**回到调用方，不报错。`rfc359-w4-b4a-adapters.test.ts` 在真 PG 上第一次跑就抓到了它；老的
`postgresqlMemoryInjectionReadStore.ts` 同样用顶层常量捕获，同一缺陷（P1：结果错但不报错）此前无人可见。

规矩：**列引用只在查询函数体内取**（写成 `function injectionColumns() { return { … } }` 每次调用再取），
不要在模块作用域缓存表列 / 投影对象。这条准备进 W5 守卫（扫 PG 执行面上顶层 `const … = { …: 表.列 }`）。

## 合一批次推之前，四条按「PG 执行面」扫的守卫也要跑（2026-09-05 主干实撞）

B2 批 b/c 推上 main 后两个 OS 的 backend 分片 2 同一条红：`rfc349-dual-provider-predicate-drift` 的
`ALLOWED_DIVERGENCE` 还登记着已合一的 `CatalogQuery.ts::catalogWhere`（配对没了，登记就成 stale）。它不在
`docs/dev-gotchas.md` §「大迁移推之前的最小自查」列的守卫家族里，本地没跑到。合一批次的自查清单要加上：

- `rfc349-dual-provider-predicate-drift`（配对漂移登记）
- `rfc349-provider-search-case-parity` / `rfc349-null-ordering-parity` / `rfc349-postgresql-numeric-projection`
  （三条陷阱守卫）+ `architecture/rfc349-postgresql-surface-guard`（语料下限）

第二件事同批发现：这些守卫的语料判据（`tests/architecture/postgresqlSurface.ts`）原本只认 `postgresql*` 前缀与
`PostgresqlDatabaseClient` / `BaseSQLiteDatabase<'sync' | 'async'` 的类型痕迹，RFC-359 的中立句柄
（`ProviderNeutralDatabase` / `DatabaseTransaction` / `databaseSessionFor(`）不在其中——每合一一对，那份新的中立实现
就**整体掉出**三条陷阱守卫的视野（前三批后执行面从 204 掉到 191）。判据已把中立句柄纳入（2026-09-05，执行面 265），
放宽当场抓到 9 处可空列裸 `asc/desc` 与 1 处裸 `like`：其中 `services/task.ts` 的 node run 列表、
`legacySqliteReview.ts` 的 item_index / decided_at 排序改走 `engineOf(db).ascNullsFirst / descNullsLast`
（SQLite 语义在两个引擎上显式成立），`mcpRuntimeTestPersistence.ts` 的「最早空闲截止」补了 `isNotNull` 谓词
（此前在 SQLite 上会把 NULL 读成最早截止）。**新写中立适配器时，这三类形状会直接被扫到**：可空列排序用
`engineOf(db).ascNullsFirst / descNullsLast` 或同查询里 `isNotNull` 证明；面向用户输入的匹配用
`engineOf(db).likeCaseInsensitive`；聚合投影带 `.mapWith(Number)` / drizzle `count()`。

### RFC-359 合一：provider 形状成为唯一实现时，SQLite 侧的 HTTP / e2e 锁会第一次照到它

- **现象**（2026-09-05，94ce5351b 主干红）：D14 / D15 把 Agent / Workflow 聚合切成 PG 形状的一份实现，本地按聚合名跑的
  批次全绿，CI 却红了 rfc223-pr1-impl-gate（RFC-228 预检次序）与 e2e rfc324-graded-grants（ACL 写入后没唤醒实时订阅）。
  两条都是**PG daemon 一直缺、但从没被任何用例照到**的行为——PG 路径没有 e2e，HTTP 层锁也都跑在 SQLite 上；把 SQLite 装配
  切到 provider 形状的那一刻，这些锁第一次照到 PG 形状的代码。
- **规律**：合一时不能只对照两份 infrastructure 的差异，还要把**旧 SQLite 组合层在 afterCommit / prepare 阶段挂的副作用与
  次序**（实时订阅唤醒、结构化预检先于围栏、广播受众）逐条搬进一份实现；本地批次要把该聚合的 HTTP 层与 ACL / WS 用例
  （`rfc223-*` / `rfc228-*` / `rfc324-*` / `rfc099-*` / `rfc212-*` / `agent-*` / `workflows*`）一并带上，别只跑 `rfc3xx-<聚合名>-*`。
- **锁**：`tests/rfc359-w4-d14-d15-regressions.test.ts` 两引擎各锁一遍这两条。

### sync → async 的转换里，「忘了 await」会**静默通过类型检查**

- **现象**（RFC-359 W4-D23b 实做，2026-09-06）：把一层同步机器改成异步（`dbTxSync` → 中立事务原语）时，
  端口签名通常要放宽成 `void | Promise<void>`（因为两侧实现一时长短不一）。这一放宽，**漏 await 的调用点
  tsc 就不再报错**——返回的 Promise 被当成合法的 `void` 丢掉。实撞：`deleteSkill` 漏了一个 await，
  `getSkill` 随后仍返回那一行，测试红在「删除没删掉」，而类型检查全绿。那一轮共找出 **13 处**同类调用点。
- **为什么 tsc 帮不上**：`no-floating-promises` 只对**明确返回 Promise** 的表达式生效；一旦联合类型里
  混进 `void`，规则就放行了。真正危险的是端口层（依赖注入的成员），因为实现和调用点不在同一个文件里。
- **做法**：转换完**不要只信 tsc**。按「这一轮改成异步的导出名」列一张清单，用
  `grep -rn "name(" src | grep -v "await \|export \|import "` 逐个过一遍调用点；
  跑测试时优先跑**写路径**的用例（删除 / 提交 / 发布），漏 await 的症状总是「写好像没生效」。
- **更阴的一种：漏 await 的 Promise 被当成布尔判据**（RFC-359 W4-D23c 实做，2026-09-07）。把一个
  返回 `boolean` 的读函数改成 `async` 之后，调用点写在合取里：`const ok = a === b && isCanonical(db, id)`。
  tsc **不报错**——`ok` 的类型成了合法的 `false | Promise<boolean>`；而 Promise **恒真**，于是这条判据
  从此永远成立，屏障 / 围栏形同虚设，并且**没有任何测试会红**（它只在"本该拒绝"的分支上失效）。
  同一轮还撞到「两条 authority 断言整个被丢掉」——`await` 缺失让断言函数根本没被等待，异常无人接。
  **凡是把 `boolean` / 断言型函数改成 async 的，调用点必须逐个看**，别指望类型或测试兜底。
- **摘掉 `.run()` 时必须同时补 `await`**（同轮自伤）：drizzle 的查询构造器是惰性的，
  `tx.insert(t).values({...})` 少了 `.run()` 又没有 `await`，**语句根本不执行**——在 bun:sqlite 上也一样。
  症状是「刚写完的行读不到」。中立化改写时这两步是一件事，不是两步。

### 同步 → 异步的大迁移，靠人工 grep 兜不住：把 `no-floating-promises` 开成门

- **实测**（RFC-359，2026-09-07）：把 30 个文件的 bun:sqlite 同步事务面机械迁到中立异步原语后，
  `bunx tsc` **全绿**；随后第一次把类型感知的 `@typescript-eslint/no-floating-promises` 指向那批文件，
  当场报出 **62 处**被丢掉的 Promise。也就是说「类型检查过了 + 测试没红」在这类迁移里**不构成证据**——
  漏掉的 await 只表现为「写好像没生效」，而且多半发生在只有崩溃 / 并发才走到的分支上。
- **本仓已把这道门常设**（`bun run lint:promises` → `eslint.promises.config.js`，只针对
  `packages/backend/src/**/*.ts`，只开 `no-floating-promises` + `no-misused-promises`，约 30s，
  已挂进 `bun run lint`）。**故意独立于主 eslint 配置**：仓里有测试用 `eslint.lintText` 去 lint
  磁盘上不存在的 `src/**` 合成路径（RFC-282 的边界探针），主配置一旦带上 `project`，那些路径会
  解析失败并把该文件其它规则的报告一起吞掉（实测 RFC-282 五条直接红）。第一次开门时照出 **15 处存量真丢弃**，
  逐条修掉后归零：effect 台账的 `succeed`/`fail`（不等它落库就返回）、fan-out 的 `recordConsumed`
  （`node_execution` 写被丢）、资源包 apply 在 `applyPrepared` 落库**之前**就铸回执，等等。
- **端口签名别写成 `void | Promise<void>`**：联合里混进 `void`，丢掉 Promise 就成了合法写法，
  连 `no-floating-promises` 都不再报（它只对**确定**返回 Promise 的表达式生效）。实现是异步的、
  调用方也都 await，契约就写成 `Promise<void>`。确实要允许两种（回调既可同步又可异步、且消费者
  显式串进 promise 链）时，把「为什么这里是安全的」写在注释里，别让下一个人以为是随手放宽。
- **做法**：动这类迁移**先开门再动手**，让它在整个过程里一直亮着；不要迁完再补，
  62 处那种量级靠事后人工 grep 是找不干净的。

### 「读一行 → 无校验 OCC 写回」是静默丢写：并发下补丁没了，调用方还以为成功了

- **现象**（RFC-310，2026-09-07 定位一条查了一周的 CI 间歇红）：`getMission()` 读出 revision，
  紧接着 `occUpdate(id, revision, epoch, patch)`，**返回值不看**。两步之间只要有并发写手 bump 了
  revision（本仓里路由的 fire-and-forget reconcile、定时器、另一轮泵都会），补丁就静默丢失。
- **为什么后果远比「少写一行」严重**：丢的往往是**决策依据**（这里是 `repositoryFactsRef`）。
  丢了之后系统看起来仍处在「还没做那件事」的状态，而决策的去重键一个字节都没变 ⇒ 下一轮被
  去重 ⇒ handler 再也不跑 ⇒ **永久停顿**。表现是 status 一直停在中间态、没有错误、没有阻塞码，
  把任何预算耗光——极难归因，也不会有测试自然红。
- **做法**：这类「把刚产出的东西记回去」的 OCC 写必须**重读重试**（本仓的 `recordOnMission`）。
  重试只对**修订漂移**做；epoch 冲突不重试——epoch+1 是 cancel/handover 有意让在途工作过期，
  那时候把旧产物记回去才是错的。**同一文件里出现一处，通常就有一族**：这轮一口气找到 7 处。
- **顺带**：给长跑循环的「预算耗尽」错误加上**状态 dump**（未结算行的 kind:state、轮数、关键
  引用是否为 null）。这条红此前六次只留下 `status=working blockCode=null`，每个撞上的人都要
  从头查；加了 dump 之后第七次一红就当场否掉了错误假说，直接指向真因。

### 把测试命令管进 `tail` / `head`，你看到的退出码是**管道末端**的，不是测试的

- **现象**（RFC-359 W4-D23c，2026-09-07）：为了只看结尾摘要，把全量后端套件跑成
  `bun run test:backend 2>&1 | tail -40` 丢进后台。任务回报 **exit code 0**，我据此当作全绿推了 main
  ——CI 上 backend shard 2/4 立刻红（一条源码锁指着我刚删掉的函数）。`tail` 成功了，所以管道退出码是 0；
  测试的非零退出码被吞得干干净净。更糟的是 bun 的分片输出被缓冲，`tail` 那一头**一个字节都没落盘**，
  于是「0 字节输出 + exit 0」看起来像「跑完了、没事」。
- **做法**：跑门禁类命令**不要接管道**。要摘要就先落盘再读：
  `bun run test:backend > run.log 2>&1` （退出码就是测试的），然后 `tail -40 run.log`。
  非要管道时用 `set -o pipefail`，或显式检查 `${PIPESTATUS[0]}`。
- **顺带**：本仓「本地不跑门禁、以 CI 为准」的约定不受影响——但**自己主动跑了本地套件、又据此判断能不能推**的时候，
  这条决定了你判断的是不是真的。

### 合一之后，还锁着「已退役那一份」的测试是**沉默的**——重指它们才是找回丢失行为的手段

- **现象**（RFC-359 W4-D19c-tail，2026-09-06，一刀连出四处）：工作组回合引擎合一后，SQLite 侧十几个行为套件
  仍直接调已经没有生产消费者的 legacy engine。它们**全绿**——绿的是死代码。逐组把判据重指到两个 provider
  真正在跑的那份中立驱动，连续照出四处合一时丢掉的行为，每一处都是用户可见的：
  ① 系统署名房间消息的分类判据没带过来，平台手写英文兜底文案可以直接落进房间且无从本地化；
  ② 收尾轮被丢弃的派单在房间里没有任何说明（模板早在、没有调用方）；
  ③ 重启杀掉的「已回答澄清」续跑不再按原样血缘重铸，人回答过的 Q&A 再也注不回提示词（RFC-187 T13 原地复发）；
  ④ 流中断的重跑不推进 `retryIndex`、还挂着主 cause，撞号破坏 node_run 身份，且**白吃掉一整轮**轮次预算；
  ⑤ 房间消息 id 退回普通 `ulid()`（合一前是 `monotonicFactory()`）——游标按 `message.id > cursor` 的字典序
  判「我没看过的」，同毫秒两条消息没有稳定序，游标先落在字典序较大那条上时，另一条对该成员永远不再出现。
- **为什么合一评审看不见**：两份实现对着 diff 只能看出「两边都有的东西哪里不一样」。一侧**独有**的分支在
  diff 里长得像「另一侧的多余代码」，把弱的那份提为中立基线时它就静默消失了——而唯一会发现它的那条断言，
  还锁在被退役的实现上。
- **找全引用要用两种形态**：`import` 与**按路径段拼出来的 `readFileSync(resolve(dir, '..', 'src', …, 'engine.ts'))`**。
  `scripts/tests-referencing.sh` 只找前者；后者要按**被删文件的 basename 加引号**去 grep
  （`grep -rn "'engine\.ts'\|'turnExecution\.ts'" tests`）。D19c-tail 收尾时正是这一步又找出八个套件，
  其中一个就藏着上面第 ⑤ 处缺口——typecheck 与「删完跑一遍」都照不到它们，因为它们在**运行时**才 ENOENT。
- **规矩**：**合一不是删掉一侧就完事，删之前必须把所有还指向它的测试逐条重指到留下的那份**。
  重指时逐条问「这条断言在新实现上还成立吗」，红了先假设是**合一漏带**而不是断言过时；确认属实就先写一条
  能复现的双引擎用例（红），再补回行为（绿）。等到所有引用都指向生产那份，删岛才是安全的——
  在那之前，被退役实现上的绿灯不构成任何证据。

### 本地 `bun run lint` 绿、CI 的 eslint 红：缓存 + codemod 生成的正则转义

2026-09-05 实撞两次，损失两轮 CI：

- **eslint 有缓存**。仓库的 `lint` 脚本带 `--cache`，改动过的文件若命中旧缓存条目就**不会重新检查**；
  本地 `bun run lint` 报 0 problems，CI 在干净 checkout 上（无缓存）同一份代码报 2 errors。
  **判红之前先用 `--no-cache` 复跑**：`bunx eslint <files> --max-warnings 0 --no-cache`。
- **codemod 生成的正则要验字节**。用 Python 脚本改测试时，`"\\b"` 在多层引号（heredoc → Python 字符串 →
  正则字面量）里很容易塌成**退格控制符 0x08**，eslint 报 `no-control-regex`；更隐蔽的是塌成**双反斜杠**
  （`/\\bDbClient\\b/`），它匹配的是字面反斜杠——`not.toMatch` 一律通过，**锁静默失效且测试全绿**。
  生成完用 `cat -v` 看一眼字节，再喂一个应当命中的字符串验证判别力（`re.test('import type { DbClient }')`）。
- **`format:check` / `lint` 的覆盖面比 backend 大**：`packages/**/*.{ts,tsx,json,md}` 加上仓库根的
  `e2e/` / `scripts/` / workflow yml。只对 backend 跑等于没跑全，`bun run format:check` 才是 CI 的那一条。

### 改文件名的刀：本地批次要按「谁引用了这个路径」选，不能按 RFC 号选

> 历史（RFC-376 起不再适用）：仅本节涉及 ledger-baselines、census 或 provenance 的部分；其余主题守卫与协作规则继续适用。

RFC-359 的合一每刀都在删 / 改 provider 命名的文件，而本仓有一批**逐文件对账**的账本散落在与该 RFC
毫无关系的测试里——写点白名单（`tests/helpers/directWrites.ts` 的 tasks.status 与
node_runs.status）、架构锁（`rfc217-architecture-locks` 的房间表写点）、能力债清单
（`rfc294-architecture-preflight`）、反查语料（`rfc284-batchc-…`）、裸 like 清单
（`rfc349-provider-search-case-parity`）。它们按**字符串路径**逐条相等，改名不跟上就红，
且红在与本次改动看不出关系的分片里。

2026-09-05 连撞两次（D18 漏 rfc284 / rfc349，D19a 漏 s14 / rfc217 / lifecycle-grep，两次都是
六个 backend 分片红）。**做法**：改名 / 删文件后先跑

    scripts/tests-referencing.sh <旧文件名或符号>

把它列出的文件并进本地批次；`architecture:write` 之前也先跑一遍——分类器
（`tests/architecture/rfc294Canonical.ts` 的 `classifyTaskExecutionAuthority` 等）同样按
`(postgresql|sqlite)` 前缀白名单认文件，中立化后的名字要补进它已有的中立名尾巴，否则 census 直接失败。

### `allowGrowth` 是一次性的：加了它，紧接着的下一个提交必须重采账本

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`architecture/ledger-baselines.json` 的 `allowGrowth` 只为「这一个 commit」放行；守卫
（rfc317 T17「allowGrowth 无过期条目」）要求**下一个 commit 如果没再涨，就必须把这条删掉**。
`scripts/architecture-census.ts` + 重采流程会自动删，但**只有跑了重采的提交才会删**。

2026-09-06 实撞：一刀的账本提交带了一条 `allowGrowth`，随后连推两个**纯文档**提交（没跑重采），
守卫在那两个提交上直接红——纯文档改动弄红后端分片，从红的位置完全看不出原因。

**做法**：加过 `allowGrowth` 之后，下一个提交要么是带重采的下一刀，要么在推之前先跑一次
`bun run architecture:write --snapshot-sha HEAD` 把过期条目清掉再提交；不要在两者之间插纯文档提交。

### `trackedFiles` 语料的守卫：新测试在 `git add` 之前不在语料里——本地绿，提交之后才红

`route-error-code-coverage.test.ts` 这类「棘轮」守卫用 `trackedFiles(<glob>)` 取语料，也就是
**git 已跟踪**的文件。新写的测试在 `git add` 之前不在语料里，于是：

- 本地跑：新测试点名的错误码**没被算作已覆盖**，「baseline 只缩不涨」满绿；
- 提交之后 CI 跑：文件已跟踪，那些码变成已覆盖，守卫要求把它们从 baseline 里删掉 —— 红。

2026-09-06 实撞（288a8f888 把 main 推红）：D19b 的双引擎房间测试点名了
`workgroup-message-invalid` / `workgroup-task-not-found`，本地全批绿、CI 两个分片红。

**做法**：一刀里如果**新增了测试文件**，跑本地批次之前先 `git add` 那几个新文件（不提交也行，
入了 index 就进语料），再跑守卫；或者干脆把这类守卫放到 `git add` 之后再跑一遍。

### 把多份源码拼起来再用一条正则找 import 块 —— 正文里的一个词就能让它误判

守卫常写成「把 adapter / commands / queries 三份源码 `join('\n')`，再
`match(/import \{[\s\S]*?\} from '@\/db\/schema'/g)` 取出 schema 导入块，断言里面没有外域表名」。
`[\s\S]*?` 虽然是非贪婪，但它只保证「到**下一个** `} from '@/db/schema'` 为止」——拼接之后，
**A 文件 schema 导入之后的任意一个 `import {`** 会一路吞到 **B 文件的 schema 导入**，把 A 的整段正文
（函数体、注释）都算进「导入块」。正文里出现一次 `tasks` 这个词（哪怕只是中文注释里的
「不得 import `tasks`」）就当场红。

2026-09-06 实撞（rfc345 房间边界锁）。**做法**：逐文件取自己的块，并把跨行的 `[\s\S]` 换成
不跨越 `}` 的 `[^}]`：

    const schemaImportsOf = (src: string) =>
      src.match(/import \{[^}]*\} from '@\/db\/schema'/gu)?.join('\n') ?? ''
    const schemaImports = [adapter, commands, queries].map(schemaImportsOf).join('\n')

### 删掉一整片实现之后，「语料下限」类守卫会红 —— 那是收敛，不是回归

`expect(sites.length).toBeGreaterThanOrEqual(40)` 这类下限的用意只有一个：**别把语料抽空导致假绿**。
删掉一片实现（2026-09-06：legacy 任务房 1749 行）会连带删掉它那几个站点，下限就撞穿了。

**做法**：把下限调到新的真实值之下并在注释里写清「哪一刀、删了什么、为什么这不是回归」。
不要为了让它绿而去恢复实现，也不要把下限删掉——下限没了，假绿的口子就回来了。

### 「SQLite 的行为套件」不一定测的是生产那条路——先查它调的是端口还是实现

RFC-359 W4-D19c 实撞：工作组回合有 13 个「SQLite 行为套件」，看名字像是把这条链锁死了。实际上它们
**全部直接 import `runWorkgroupEngine`**（legacy 实现本身），一条都没有经过 `WorkgroupTurnsOperations`
这个端口。于是把 SQLite 的装配从 legacy 换成中立驱动之后，那 13 个套件**照样全绿**——它们测的还是那份
已经没人跑的实现，而真正上线的那条路一条断言都没有。

**做法**：合并一对 provider 实现之前，先对着它的**端口**数一遍覆盖：

    grep -l "<PortName>" tests/*.ts        # 经端口的套件
    grep -l "<legacyEntryPointName>" tests/*.ts   # 直连实现的套件

两个集合差得远，就说明「覆盖倒挂」——把直连实现那批改接端口（给一个同形的 shim，保持调用形状不变），
再动实现。这一步本身就是这类合并的主要产出：W4-D19c 改接之后一次照出 8 处用户可见差异
（整套提示词降级、重试判据、系统消息文案……），全是 PostgreSQL 上一直存在的退化。

### `git status --porcelain` 的重命名行，第二列是**旧**路径

`RM old/path.ts -> new/path.ts`。用 `awk '{print $2}'` 取路径会拿到 `old/path.ts`——那个文件已经不在了，
后面的 `prettier --write` / `eslint` 会因为找不到文件而失败；`set -e` 的脚本就此静默退出，什么也没提交。

    # 坏：重命名后指向不存在的旧路径
    git status --porcelain | awk '{print $2}'
    # 好：去掉前三列的状态位，再取 `->` 之后那一段
    git status --porcelain | sed 's/^...//; s/^.* -> //'

提交时反过来：`git commit -- <pathspec>` 要**两端都给**（新路径要 add，旧路径要让 commit 看见它已删除），
所以那一份清单用 `sed 's/^...//; s/ -> /\n/'` 把重命名拆成两行。

### 合一换掉事务原语之后，测试里「数事务次数」的插桩点会失灵——而重试本身还在

统一事务原语（`DatabaseSession`）在 SQLite 上用 `db.run(sql'BEGIN IMMEDIATE')` 开事务，**不是**
drizzle 的 `db.transaction(...)`。任何靠 `Proxy` 拦 `db.transaction` 来数「整笔事务被重试了几次」的
用例，在把某个写手迁到统一原语之后会读到 0 次——**不是重试没了**（`createSqliteDatabaseSession`
里包着 `retrySqliteWrite`，判据与迁移前逐字相同），是插桩点挪了位置。

2026-09-06 实撞（RFC-359 W4-D24 把运行时会话租约迁过去）：
`runner > a transient SQLITE_BUSY session-lease claim retries the whole transaction` 红在
`transactionAttempts === 0`。修法是把 `Proxy` 从 `transaction` 挪到 `run`，按 SQL 文本认
`BEGIN IMMEDIATE`。**别**把断言改成 `>= 0` 或删掉——那会把这条回归防护一起丢掉。

### macOS 后端分片的「pump 超时」类红：先看同一 run 的 ubuntu 分片

macOS runner 跑 3800+ 后端用例时负载很重，`pumpUntil exhausted` / 60s 超时这类红经常只在 macOS 的
某一个分片出现。判它是不是真 bug 的最快证据是**同一个 run 里 ubuntu 分片的同一条用例**：

    JID=$(gh run view <run> --json jobs --jq '.jobs[] | select(.name=="Backend tests (ubuntu-latest shard 1/4)") | .databaseId')
    gh api "repos/<owner>/<repo>/actions/jobs/$JID/logs" | grep -a "<用例名>"

2026-09-06 实撞：`rfc310 pr3 journey` 在 macOS 分片 55s 耗尽 pump 预算，同一 run 的 ubuntu 分片
**75ms 通过**、本地整文件 1.79s。700 倍的差距不可能来自代码，判为 runner 负载，`gh run rerun --failed`
后转绿。反过来说：**如果 ubuntu 那边也红，就不许当 flaky 处理**。
机器慢引起的超时也算偶发失败：转绿之后仍要登记，7 天内第二次出现就修（`CLAUDE.md` 文首第 4 条的值守规则）。

## `architecture/guard-manifest.json` 是**手工维护的种子**，不是普查产物（2026-09-07 实撞，四个 agent 同时判错）

> 历史（RFC-376 起不再适用）：仅本节涉及 ledger-baselines、census 或 provenance 的部分；其余主题守卫与协作规则继续适用。

新增架构守卫后 `rfc317-guard-corpus-floor` / `rfc317-guard-negative-fixture` /「守卫清单两向钉死」会红，
提示「不在账本里」。很自然的推论是「跑一次 `bun run architecture:write` 就会自动收录」——**错的**。

`scripts/architecture-census.ts:143` 对该文件做的是 `upsertCanonicalGuard(readSeedJson(...))`，而
`:94-123` 里那个函数**只 upsert 一条自指条目**（`rfc294-canonical-manifests`），其余原样透传、只重排序。
也就是说这份清单是**手工种子**：新守卫必须自己写进去，普查只负责保持它有序并自我登记。

对比 `architecture/ledger-baselines.json`：那份的**手写条目会被普查保留**（实测 14 条全留），所以两份
文件的心智模型不一样，别混。

**怎么写对**：四个被元守卫两向钉死的字段不要估，用 census 自己的函数实算，否则填错照样红：

```ts
import {
  isCorpusScanner,
  corpusFloor,
  assertsAbsence,
  negativeFixtureAssertions,
  sourceUnit,
} from './tests/architecture/census'
const unit = sourceUnit(relPath, text)
// corpusScanner / minCorpusFiles / assertsAbsence / negativeFixture 全部由它们算
```

实测同一批 16 条守卫算出来的 `minCorpusFiles` 从 20 到 3001 都有——那是各自语料面的真实差异，
拍脑袋填一个统一值必然对不上。`id` 取文件名去掉 `.test.ts`。

**为什么值得单记一条**：2026-09-07 这一轮并行落 16 条守卫，**四个独立 agent 各自在报告里写了
「等一次 `architecture:write` 就会对齐」**——同一个错误推论出现四次，说明它非常自然。真跑完普查后
清单里 W5 守卫仍是 0 条，五条元守卫照红。

## 路由挂载后「把默认 search 参数规范化进 URL」⇒ e2e 里用 `$` 锚死裸路径的 `waitForURL` 是竞态（2026-09-07 实撞，主干红）

`page.waitForURL(/…\/[0-9A-Z]+$/)` 看着人畜无害，但只要目标路由在挂载后把一个默认 search
参数**规范化进 URL**，这条断言就变成了一次赌博：

    // packages/frontend/src/routes/employee-cases.$caseId.tsx:552-558
    useEffect(() => {
      if (search.tab !== undefined) return
      void navigate({ replace: true, search: (p) => withEmployeeCaseDetailTab(p, 'overview') })
    }, [navigate, search.tab])

launch 之后 URL 有先后两个形态：`/tasks/employee-cases/{id}`（落地瞬间，只存在一次 effect
flush）→ `/tasks/employee-cases/{id}?tab=overview`（`replace` 掉前者，此后稳定）。用 `$` 锚死
裸路径 = 赌 Playwright 恰好在那次 flush 之前采样到 URL；**赌输就永远等不到**——形态 1 已经被
replace 掉、不会再出现，只能挂满 30s 超时。满载 runner 更容易赌输。

实红两次、都挂在 `DE-X1`：`1aaae33a6`（2026-09-06）与 `a5d387ac0`（2026-09-07）的
`Playwright e2e (macos-latest shard 2/3)`。这两笔的改动分别是**账本 JSON** 和**纯文档**，与被测
路径毫无关系——这正是它难归因的地方：先按「docs-only 不可能引起 e2e 红」排除自己，再去比对
**同一条用例的历史**，才看得出是潜伏竞态而不是本次回归。

**同一个坑有第二半，更隐蔽**：`page.url()` 是在 `waitForURL` 返回**之后**才读的。即便等到的是
形态 1，规范化也可能就落在这两步之间，于是

    const caseId = page.url().split('/').at(-1)!   // → "01M1WW1…YMV?tab=overview"

这个带着 `?tab=overview` 的 id 会被原样拼进 SQL（`WHERE case_id = '…'` 查不到行）或接口路径，
报出来的错和真正的原因隔着十万八千里。

**规矩**：

- 等 URL 一律**接受规范化之后的形态**（`(?:\?tab=overview)?$`），或者干脆按 `url.pathname` 写
  谓词——`waitForURL((url) => /^\/x\/[0-9A-Z]+$/.test(url.pathname))` 天然不受 query 影响。
- id 一律从 `new URL(page.url()).pathname` 取，别对整个 URL 做 `split('/')`。
- **加这类规范化 effect 时，要把仓里所有等这条路由的 `waitForURL` 一起改掉。** 本次四处漏网，
  正是 `07c7d37b4`（2026-08-28）加规范化时只就地修了 rfc310 那一处、漏掉其余四处留下的，潜伏
  了十天才随 runner 负载显形。收口做法见 `e2e/employee-case-url.ts`：把「等 URL + 取 id」抽成
  一个 helper，规范化形态只写一遍，下次再加 tab 也只有一处要改。

## 改 `db/schema.ts` 不同步重生成 PG 基线 ⇒ **全仓**双引擎用例的 PostgreSQL 分支一起死（2026-09-07 实撞）

（本条写于 epoch-2 之前。RFC-395 起表由各模块自己声明，两个引擎的 DDL 都由 schema 历史生成；`src/db/schema.ts` 已于 2026-10-26 删除，下文的基线文件只剩升级转换与发布升级的用例在读。）

`src/db/schema.ts` 的 drizzle 声明是 **PostgreSQL DDL 的唯一来源**（经
`buildLogicalSchemaContract()` → `postgresqlSchema.ts` 投影）。盘上的
`packages/backend/db/postgresql-migrations/0000_rfc349_baseline.sql` 与 `meta/_journal.json`
是它的**已落盘快照**，`verifyPostgresqlMigrationHistory` 每次建库都比一次摘要。

**后果的量级容易被低估**：这条校验是在 `describeEachProvider` 的 `beforeAll` 里跑的，一旦漂移，
**全仓每一个双引擎用例的 PG 分支都在 `beforeAll` 就抛**——包括与那次 schema 改动毫无关系的用例。
本次实撞：一个作业往 `schema.ts` 补了索引没重生成基线，另外五个并发作业的 PG 验证全部失效，
各自排查了很久才定位到不是自己的问题。

**规矩**：

- **epoch-2 的完整实现和测试编写完成后生成 schema history**：在仓库根运行 `bun run scripts/schema-history.ts --append <edgeKind> <slug> --postgresql-url-env <变量名>`（多处“只增加”的改动用 `--append-batch <名字前缀>`，RFC-745），随后 `--check` 对齐 artifact 和 registry。
- 下述旧 PG 漂移错误只适用于冻结的 epoch-1 converter 输入；历史报告工具已移至 `migration/legacy/scripts/`。
- 看到 `postgresql-migration-history-drift` 时**先怀疑基线没同步**，不要去改测试、更不要绕过校验
  （`postgresqlMigrator.ts` 里显式传 `plan` 能跳过这道校验——那是给别的用途的分支，拿它来消红
  等于把 PG 的 schema 正确性关掉）。
- 报错消息现在会自己说清「哪一半漂了 + 该跑哪条命令」，由
  `rfc349-postgresql-migration-history.test.ts` 的 `drift message names which half drifted…`
  锁住。**别把它改回一句笼统的「does not match」**——那正是这次排查慢的原因。

## 合一 provider 适配器时，`db.get(sql…)` 与 `db.all(sql…)[0]` **在 SQLite 上不等价**（2026-09-07 实测）

两侧适配器常有一处「取首行」的写法差异：SQLite 那份写 `db.all(query)[0]`、PostgreSQL 那份写
`db.get(query)`，注释还会写「空集都返回 `undefined`，语义等价」。**空集确实等价，命中时不等价**：

```
db.get(q)    = ["u1","alice"]              ← 位置元组，AS 别名全丢
db.all(q)[0] = {"id":"u1","username":"alice"}
```

（`bun:sqlite` + `drizzle-orm/bun-sqlite`，`q = sql\`select id as "id", name as "username" from t\``。）
PostgreSQL 侧两种写法都返回具名对象——`postgresqlDatabaseClient.ts`的代理把`all`/`get`**双双**改写成`rawRows(...)`，它的 `get`就是`rawRows(...)[0]`。

**所以合一时正典是 `all(query)[0]`，不是 `get(query)`**，哪怕这一对的其余部分都以 PG 为底本。
反过来选会让 SQLite 上**每个具名字段变成 `undefined`**，而且不抛错——消费 `AS "alias"` 的
程序（如 intent 的 `sessionColumns`）会静默拿到空值。RFC-359 W7 合 `IntentSqlProgramRunner`
时差点踩中：交接说明写的是「以 PG 为正典、两者等价」，实测才推翻。

**规矩**：合一遇到 `get` / `all[0]` 的差异，**不要按「哪侧是正典」决定，按实测决定**；
选定后在文件头注释写明为什么，别让下一个人再推一遍。

## `'$provider' in db` 对 PostgreSQL 客户端恒为 **false**（Proxy 只有 get trap）

判 provider 时容易写成 `'$provider' in db`——**这会把 PG 客户端判成非 PG**。
`postgresqlDatabaseClient.ts:241-243` 是 `new Proxy(base, { get(...) })`，`$provider` 只在
**get trap** 里合成（`if (property === '$provider') return 'postgresql'`），**没有 `has` trap**，
于是 `in` 直接落到 target 上、查不到这个属性。

**正确写法是属性访问**：`db.$provider === 'postgresql'`。仓内既有的
`databaseTransaction.ts:301` 就是这么写的（`(client as { readonly $provider?: unknown }).$provider`），
照它抄。

**为什么危险**：判错的后果往往是**静默走错分支而测试照绿**——RFC-359 W7 合
`ClarifyDirectiveStore` 时，对拍夹具因此把 SQLite 工厂喂给了 PG 客户端，**全绿**
（反倒歪打正着证明了中立实现在 PG 上跑得通）。这类错判不会抛异常，只会让你以为验过了。

## 把按身份键的 `WeakMap` / `WeakSet` 换成对象上的符号属性，包着它的 `Proxy` 就不再是“别的对象”（RFC-542 实撞，2026-11-22）

S12 把模块级侧表挪到对象自己身上时（RFC-535、RFC-542 一类），两种判定并不等价：按身份键的表从不认代理，而 `Proxy` 的默认 trap 把
`Object.hasOwn`、`in` 与属性读都转发给目标——包着根库的代理在新写法下也“有”这个属性。RFC-542 最初用 `Object.hasOwn(db, key)` 认 PostgreSQL
根库带代际围栏的单行写入，于是测试里包着根库、拦截 `insert` 的代理（`rfc359-w7-resource-limit-conformance` 用它模拟审计写失败）在已标记
代际的库上会拿到根库的围栏写入，直接走连接池、绕过拦截。把修复前的写法放回去，这条用例的 PostgreSQL 一支「⑧ 审计写失败只降级告警」就红
（应无审计行，实有 1 行）。按 RFC-533 口径选出的语义层没选到它，是实现门自审时认出的。

**定式**：

1. 需要身份语义时，槽里记登记时的对象本身（`{ owner: db, … }`），读时比 `slot.owner === db`：派生对象（原型链）与代理都会落空，与
   `WeakMap` 同一判定。只表达“这个对象的方法已被包过”一类状态（行规则翻译的标记）时，代理与目标共用被包的方法，按 `Object.hasOwn` 认作
   已套反而对。
2. 迁移这类侧表时，把全部用 `new Proxy(` 的用例与 `helpers/competingWriter` 的导入方加进复验清单（RFC-542 是 59 个），并补“透明代理 /
   拦截方法的代理照旧走自己的路径”的用例。

**反过来**（RFC-543 实撞，同日）：模块级 `WeakMap` 也可能正是为不可扩展的对象而设——冻结的对象记不了属性，只能按身份查表。RFC-543 想删
`sessionTables.ts` 的 `contexts`，只按“调用处是否内联 `Object.freeze(...)`”查过，漏了先冻结变量再绑定的用例（`rfc395-session-table-binding`，
RFC-395 T18 X1）与把冻结连接池交给客户端的 PostgreSQL 测试夹具，集中验证首批才红、整份撤回。删按身份键的表之前，先读该文件与相邻用例
里的 RFC 来历，并在导入它的用例与测试助手里搜 `Object.freeze(` / `Object.seal(` / `preventExtensions(`。

## 同步参与者改异步后，**漏一个 `await` 既不会红也不会被 lint 抓**（RFC-359 W7 实测）

把一个同步事务参与者（`recordArtifact(tx, …): void`）改成 `Promise<void>` 之后，生产链上**漏掉
一个 `await` 通常一条测试都不会红**。原因是既有用例几乎都在整个操作**返回之后**才去读库校验，
那时 fire-and-forget 的写早已落库、结果完全正确。被打破的是**时序**不变量
（「副作用发生之前 journal 已经落库」），它只在**崩溃窗口**里可见——而没有测试模拟那个窗口。

实测（`legacyResourcePackageBundleApply.ts` 的 prestage 链，三处 `await` 同时改成 `void`）：
`rfc271-bundle-engine` / `rfc271-recovery-hardening` / `rfc294` 全套**全绿**。

**lint 也挡不住**：`no-floating-promises` 报的是**裸调用**；写成 `void foo()` 是显式丢弃，
规则认为你知道自己在干什么，**不报**。所以「eslint.promises.config.js 过了」不等于没漏 await。

**规矩**：把同步参与者改异步时，除了功能用例，**必须再加一条源码层兜底断言**钉住那几个调用点
带 `await`（本仓的既有形态：文本断言某个符号必须/不得出现在某文件里）。判断它有没有用的办法是
**变异**：把生产链的 `await` 改成 `void`，如果只有功能用例、没有兜底断言，你会看到全绿——
那就是这条坑本身。

同理适用于任何「同步回调契约 → Promise」的迁移。**契约声明不要写成 `void | Promise<void>`**：
那会让漏 await 变成合法写法，连兜底断言都失去锚点。

## 找「漏掉的同步终结符」：把 `db: DbClient` 放宽成 `ProviderNeutralDatabase` 当探测器（RFC-359 W7）

把一个 SQLite-only 的大文件迁成中立实现时，最难找全的是散落各处的 **bun:sqlite 独有同步面**：
`.get()` / `.all()` / `.run()` 不带 `await`、`dbTxSync`、按 `DbTxSync` 定型的参与者。
逐行读几千行找它们既慢又必漏——本波实测有效的办法是**让类型系统去找**：

1. 先只把签名里的 `db: DbClient` 改成 `db: ProviderNeutralDatabase`（`@/db/query`），**别动别的**；
2. 跑 `bunx tsc --noEmit`。中立类型上 `.get()` / `.all()` / `.run()` 返回 Promise，
   于是**每一处「拿它当同步值用」的地方都会精确报错**——包括那些看着无害、
   在 bun:sqlite 上恰好能跑的（`row === undefined` 永远为 false 那一类）;
3. 按报错清单逐条改成 `await` / 中立事务原语 / 中立参与者，改完 tsc 归零。

本波用这招在 collaboration 三个大文件里一次找齐了 6 类站点，**没有漏网**；
另一刀漏掉的两处未 await（`archiveClaimedTree` 读 claim）正是没用这招的代价——
它在 SQLite 上无害，在 PostgreSQL 上把 Promise 写进了归档清单。

**注意**：这一步只是**探测**。放宽类型本身不改变运行时行为，但它会让「本来编译不过的错」
变成「编译得过但运行时错」的反面——所以**必须把 tsc 报的每一条都真正修掉**，
不要用 `as` 把类型压回去。压回去等于关掉探测器。

### 第三种形态：接受「路径**或**过滤器」的命令会把整串当**过滤器**，跑得像成功（2026-09-07 同日再撞）

`bun test` 的位置参数既可以是文件路径、也可以是测试名过滤器。于是：

```bash
FILES=$(ls tests/rfc359-w7-*.test.ts | grep -v task-route)   # 19 个路径，换行分隔
bun test $FILES                                              # ← zsh：整串是**一个**参数
```

bun 把那一大串（含换行）当成过滤器，匹配不到任何测试，退出码 1，输出是一段
「did not match any test files / 若要当路径请写 ./…」的提示——**看着像用法建议，不像「你的命令错了」**。
如果外面还套着 `| tail -8` 或 `> log`，你看到的可能只是 `exit=1`，很容易读成「有用例红了」而去查
根本不存在的失败。

同类命令还有 `vitest` / `jest` / `pytest`（路径与 `-k` 过滤器同形）、`rg`（模式与路径同形）。

**定式**：给这类命令传变量时一律显式分词 —— zsh 用 `${=FILES}`，或干脆
`ls … | xargs bun test`、`bun test $(cat list.txt)`（命令替换会分词）。
**判据**：命令"成功跑完"但用例总数远少于预期、或输出里出现「did not match」，先怀疑这条。

## 本地复现 CI 必须带 `--isolate`：裸 `bun test` 会给出**几十条根本不存在的失败**（2026-09-07 实撞）

想在本地复现 CI 的后端结果时，直觉写法是 `bun test`。**它跑出来的红有大半是假的。**
实撞：全量后端裸跑 50 条红，随手挑一条单独跑 —— `bun test tests/routes-worktree-files.test.ts`
**10 pass / 0 fail**。

成因是**模块级全局状态**：`platform/operations/catalog.ts` 的操作目录在
`createComposedApp` 时做 `assertOperationCatalogClosed`。bun 默认**并行**跑测试文件，
多个文件同时注册 / 挂载操作时互相干扰，于是抛
`<operation-id>: declared operation has no mounted binding` —— 这条错**看起来像真的架构缺口**
（「某个操作声明了却没挂路由」），很容易让人去查一个根本不存在的问题。本波就有两个并发作业
各自把它当成「别人的在制品」放过去了。

CI 用的是 `bun test --isolate --randomize --seed=… --shard=N/4`，**每片一个独立的 PostgreSQL
服务容器**。要点在后半句——**只加 `--isolate` 不够**（这条是本条初稿写错、当天实测推翻的）：

- `--isolate` 解决的是**模块级全局状态**（上面那个假的 `no mounted binding`）；
- 但它**不解决 PostgreSQL 侧的争用**。PG lane 的 `beforeEach` 要 `drop schema … cascade` +
  跑一遍全量迁移；几百个文件并发打**同一个库**时它会超过 5s 默认预算，实测报
  `a beforeEach/afterEach hook timed out`（5016ms），**48 条红全在 `[postgresql]` 分支**。
  少量文件（实测 19 个）不会踩，全量必踩——所以「跑一小批绿了」不能推广到全量。

**本地对齐 CI 的正确姿势是复制它的拓扑：分片 + 每片一个独立数据库。**

```bash
# 先备好 4 个库（一次性）：docker exec <pg> psql -U postgres -c 'CREATE DATABASE awpar1;' …
for i in 1 2 3 4; do
  AW_TEST_POSTGRESQL_URL="postgresql://…/awpar$i" RUN_GIT_NETWORK=1     bun test --isolate --randomize --shard=$i/4 > "shard$i.log" 2>&1 &
done
wait
```

同源的第三条坑：PG harness 按文件 `drop schema … cascade`，所以**两批双引擎测试并行会互相清库**
（本文件另有一条记这个）。三个原因叠在一起，裸 `bun test` 的结果没有任何参考价值。

**判据**：本地红、单独跑绿；或错误里出现 `declared operation has no mounted binding`
而对应的 `public/operations.ts` 与 `origin/main` 逐字相同。

## 并行跑 PG lane：数据与锁按库都隔离，**实例级资源**不隔离（2026-09-07 实撞，2026-09-11 更正机制）

想让多个测试进程并行跑 PostgreSQL lane 时，直觉做法是「一个进程一个数据库」
（`CREATE DATABASE awpar1..awpar8`）。这条**曾被记成「数据隔离了、锁没有」**，理由写的是
「`pg_advisory_lock` 的键空间是整个实例共享的」。

> **⚠️ 2026-09-11 实测更正：那个机制说法是错的。PostgreSQL 的 advisory lock 是按数据库的。**
>
> `pg_locks` 里 `locktype='advisory'` 的行带着**非零 `database` OID**；三个并发会话实测：
>
> ```
> db1 会话A: pg_try_advisory_lock(K) -> true
> db2 会话B: pg_try_advisory_lock(K) -> true   ← 同键、不同库，不互斥
> db1 会话C: pg_try_advisory_lock(K) -> false  ← 同键、同库，互斥
> ```
>
> 复现（两分钟）：`create database d1; create database d2;` 然后开三条连接跑上面三句。
> 别再引用「advisory lock 跨库共享」这个说法——它会让人否掉「每文件/每进程一个库」这条
> 本来可行的隔离路线。

**仍然成立的那一半**：一个实例上的并行仍会踩**实例级资源**——连接池上限、CPU、WAL、
以及 `drop schema` + 全量迁移的 IO。当年那 55 条假红里，`beforeEach` 的
`drop schema` + 全量迁移争用是实打实的一份；把它整个记到 advisory lock 头上是归因错了。

实撞：4 个测试分片各连一个独立库、但同一个 PG 容器，已提交事件出站存储那批用例
（append 路径用 `pg_try_advisory_lock(hashtextextended($1…))`）跨分片互相抢锁，
连同 `beforeEach` 的 `drop schema` + 全量迁移争用，一共造出 **55 条假红**——
而单独跑那些文件是全绿的。

**规矩（按更正后的机制重写）**：

- **按库隔离是有效的隔离**：数据、advisory lock、DDL 锁（`TRUNCATE` 的 AccessExclusiveLock）
  三样都按库分开。`CREATE DATABASE` 实测 **~83ms**（本机容器，含 docker exec + psql 启动开销）。
- **不隔离的是实例级资源**：连接池上限、CPU、WAL、以及并发全量迁移的 IO。所以「一个实例开
  N 个库并行」的天花板是**机器**，不是正确性；跑多少并行度要按机器量，不能想当然拉满。
- CI 现状（每分片一个独立服务容器）依然是最省心的做法，但它不是唯一正确的做法——
  同一实例上按库隔离**不会**再造出当年那类锁串扰。

**判据**：失败集中在 `[postgresql]` 分支，错因是 `a beforeEach/afterEach hook timed out`、
`40P01 deadlock detected`、或跨文件的数据莫名消失，而同一批文件单独跑全绿。
先怀疑**共用同一个库**（今天 harness 就是全部文件共用 `awtest`，见 `docs/audit-backlog.md`），
再怀疑实例级资源；**不要**再怀疑 advisory lock 跨库串扰。

## PostgreSQL 会**常量折叠**掉 `CASE` 的保护：`from (select ? as v)` 里的表达式在计划期就求值（2026-09-07 实测）

PostgreSQL 文档说「用 `CASE` 而不是 `AND`/`OR` 来控制求值顺序」。这条建议本身对，但它有一个
文档里也写着、实际很容易忘的例外：**被折叠成常量的子表达式不受 `CASE` 保护**。

写一段「合法性判据守住一次危险转换」的 SQL（RFC-359 W6 的 `jsonMemberText`：
`CASE WHEN pg_input_is_valid(v,'jsonb') THEN (v)::jsonb ->> 'k' END`），四种语料位置实测：

| 语料位置                          | 嵌套 `CASE` | `AND` 短路 |
| --------------------------------- | ----------- | ---------- |
| 真表的列（**生产形状**）          | 不抛        | 不抛       |
| `(select $1 as v) d` 子查询       | **抛**      | **抛**     |
| `(select $1::text as v) d` 子查询 | **抛**      | **抛**     |
| `(select '字面量'::text as v) d`  | **抛**      | **抛**     |

也就是说：`AND` 会不会被 planner 重排，在这类写法上**不是判据**；真正的分水岭是
「表达式作用在表列上，还是作用在能被折叠成常量的东西上」。

**对测试的直接影响**：拿 `select <被测表达式> from (select ? as v) d` 当语料，测的是一个
**生产里不存在的形状**，而且会在非法输入上假红。语料要落进**真表的真列**再查
（`rfc359-w6-t24-json-member-text.test.ts` 因此改用 `tasks.workgroup_config_json` 本身）。

## Bun.SQL 的池化连接：一次服务端错误会挂到**下一条**查询上再报一次，`try/catch` 挡不住（2026-09-07 实撞）

用例里「故意触发一个 PostgreSQL 服务端错误、`catch` 住、然后继续查」——`expect` 全过，
用例仍被 bun:test 判红，报的是那个已经被 catch 过的 `PostgresError`（`onRejectPostgresQuery`），
看起来像是后面某条正常查询抛的。把失败语句挪到用例最后一条、改字面量绑定都不管用；
只有「那条连接上此后不再发查询」才不复现。

处置：需要真执行一个失败语句的反面 fixture，**自己开一条裸连接**（`new SQL(url)`）跑完即
`end()`，不要借共享 harness 的池。或者干脆别用异常当判据——先跑正面断言，异常那一半单独安置。

## epoch-2 schema-history 命令与冻结的 epoch-1 工具

在仓库根运行 `bun run scripts/schema-history.ts --check`；默认使用唯一 live registry，`--registry <module> [--export <symbol>]` 保留给显式 registry 工具。追加一处变更使用 `--append <edgeKind> <slug>`；多处“只增加”的变更一次写完，用 `--append-batch <名字前缀> [--dry-run]` 拆成多个版本（RFC-745）。PG catalog 生成使用 `--postgresql-url-env <变量名>`。首次 baseline 只用一次 `--baseline <slug>`。

PostgreSQL 当前随 artifact 支持 15～18，每个版本四份目录；新增 major 时只需将 URL 指向该 major 并运行 `bun run scripts/schema-history.ts --catalog --postgresql-url-env <变量名>`。生成器创建并删除独立 scratch database，文件名携带 major，支持列表由完整 artifact 集合派生。

追加不是“只增加”的版本之前，先看上文「新增持久化表与新增页面时会碰到的守卫」里讲旧程序打不开的那一条：要先经用户确认。

`packages/backend` 下的 `db:epoch1-contract` / `db:epoch1-postgresql-schema` 只维护冻结的 RFC-349 材料，不描述运行库。旧 `db:generate` / `db:check` 和 drizzle-kit 已移除；不要用旧生成器修改 epoch-2。

## 「减少往返」这个杠杆只对**串行**往返成立（2026-09-10 实测，推翻了我自己的判断）

RFC-359 AC-11 上折过三个端点，两成一败，差别只有一条：**那几次往返是串行的还是并发的**。

- **串行**（`await a; await b; await c;`）——N 段就是 N × RTT。评审徽标与反问徽标都是这一类：
  「先把候选行捞出来 → 再问一次可见性 → 在 JS 里数一遍」。折成一条 `count(*)` 之后，
  PG 侧省掉的是真实网络时间。
- **并发**（`Promise.all([...])` + 足够的连接池）——墙钟只有 ~1 个 RTT，**折叠省不下时间**。
  `/api/overview` 的六个 ACL 计数就是这一类：`poolMax` 缺省 16，六条查询各占一条连接同时发。
  我按同一个杠杆把它们折成一条（每维一个标量子查询），语句数 13 → 8，P95 **3.24ms → 3.17ms**
  ——在噪声里。整刀回退。

**规矩**：动手折之前先看调用点是 `await` 串起来的还是 `Promise.all` 并起来的；分不清就先量
一次墙钟再决定。按「语句数多」这个**形状**下结论会做无用功，而且要付代价——那一刀要引入裸
SQL 路径（`db.all(sql…)` 取代类型化 builder）、为 `numericFromRawRow` 多一条跨层边、以及两条
账本条目。**语句数是过程指标，不是目的**；目的是墙钟。

## 文件名里出现 `preflight` / `lock` / `guard` …，功能测试就会被算成「架构守卫」（2026-09-10 实撞）

`packages/backend/tests/architecture/census.ts` 的 `GUARD_FILE_NAME_PATTERN` 按**文件名**匹配

```
architecture|boundary|ratchet|(?<![bc]|dead)lock|guard|invariants|preflight|callsite|extinction
```

（`tests/architecture/` 目录下的所有测试无条件算守卫，目录本身就是声明）。命中即必须登记进
`architecture/guard-manifest.json`，否则 `rfc317-architecture-ledgers` 的「清单与磁盘逐条相等」
和 `rfc317-guard-negative-fixture` 的两向钉死**双双转红**——而失败信息只说「不在账本里」，
不会告诉你是文件名把你卷进来的。

新写一条 `describeEachProvider` 的**功能**测试叫 `rfc359-w8-frozen-trigger-preflight.test.ts`，
当场撞上。**处置是登记，不是改名**：清单里 `mechanism` 有 `behaviour` 这一档，
`lifecycle-invariants-*` 全在这档，运行时行为测试登记成它是准确的。

四个元数据字段**别手填**——用 `census.ts` 自己导出的判据现算，与生成器同源：

```ts
import {
  sourceUnit,
  isCorpusScanner,
  corpusFloor,
  assertsAbsence,
  negativeFixtureAssertions,
} from './tests/architecture/census'
const u = sourceUnit(relPath, readFileSync(abs, 'utf8'))
// corpusScanner / minCorpusFiles / assertsAbsence / negativeFixture 全从这四个函数取
```

## 守卫按「文本里提到谁」计数时，你的**注释**就是它的输入（第三次实撞，2026-09-10）

> 历史（RFC-376 起不再适用）：仅本节涉及 ledger-baselines、census 或 provenance 的部分；其余主题守卫与协作规则继续适用。

同一个坑今年已经踩到第三次，前两次是 `rfc311-perf-guards`（文本匹配 `isPostgresql` 命中我新写的
头注释）与 `rfc349-resource-catalog-provider-contributions`（`toContain('compose…')` 被散文满足）。
第三次换了个方向：

`rfc359-w5-t19d-coverage-parity` 按「**测试文件提到该侧模块名**」统计两个 provider 各被多少测试
盯着，用来发现「强侧越来越强、弱侧无人看管地漂移」。我新写的双引擎测试在头注释里点了 PG 适配器
的文件名讲历史，于是那一对的 PG 侧 ref 从 10 涨到 11、与 SQLite 侧拉开到 3，被判成**新的深度倒挂**
——而这条测试恰恰是 `describeEachProvider`、喂的是两侧，真实效果与账本结论完全相反。

**正解是改措辞，不是往倒挂名单里加一行。** 把一个非信号登记进信号账本，等于把账本本身废掉：
下一个人看到名单里有这一对，会去「补弱侧」，而弱侧根本不缺。历史细节该落在
`architecture/commons-debt.json` 的 `why` / `ledger-baselines.json` 的 `allowGrowth.why` 里
——那两处本来就是给人读的，且不参与任何计数。

推论（写守卫的一侧）：**判 AST 不判文本**。本轮新立的
`tests/architecture/rfc359-converged-twins.test.ts` 就是按这条设计的——它的头注释写满了被它盯着的
函数名，而它必须不能把自己判红。

## 账本零增长不该是合一的前提（2026-09-10，RFC-359 W8）

跨层重复合一时，把「不让任何账本涨」当硬门槛，结果一定是**永远不合**——那正是这类 fork 活到今天
的原因。收 `assertFrozenTaskTriggerPreflight`（两条 provider 路径各一份逐字副本）时最省边的落位只
+1 条边，但被 `rfc349-provider-cutover` 按住（`services/` 面禁止直接拥有 `@/db/*` / drizzle）；
architecture-correct 的落位要 +6 边 / +5 例外 / +2 符号主，外加一条 `commons-debt` 的
`R1-inbound-module-internals`。

**付了**。理由写进 permit：换掉的是一处看不见、没测试、必然漂移的 fork，换来的是一条有署名、
带 `removeAfterWave`、被守卫盯着的耦合。账本的作用是让代价**可见**，不是让代价**不可发生**。

反过来说，这也意味着 permit 的 `why` 必须写足——它是这次交易的全部凭证。要写清：省边的落位是
哪个、为什么不能用（点名那条守卫）、这些边随哪一波消失、单一性由谁把守。

## 挑「哪些测试会被源码改动波及」不能按**文件名关键词**挑（2026-09-10 因此推红一次）

> 历史（RFC-376 起不再适用）：仅本节涉及 ledger-baselines、census 或 provenance 的部分；其余主题守卫与协作规则继续适用。

已有一条老教训写着「落盘前只跑 `tests/architecture/` 不够，源码锁守卫散在 `tests/` 根下」。本轮
照做了——按 `GUARD_FILE_NAME_PATTERN` 的关键词
（`architecture|boundary|ratchet|(?<![bc]|dead)lock|guard|invariants|preflight|callsite|extinction`）
从 `tests/` 根下挑出 99 个文件跑，全绿，推上去仍然红了一格：
`tests/rfc331-task-execution-topology.test.ts` 的 `REGISTERED_PREEXISTING_DEEP_IMPORTS` 账本。

原因很简单：**那个文件名里一个关键词都没有**（"topology"不在表里）。关键词表是给
`guard-manifest.json` 的登记面用的，不是「会被源码改动波及的测试」的全集——后者大得多。

可用的挑法（两条并集，实测 336 个文件、跑完约 8 分钟）：

```bash
cd packages/backend
# ① 用 census 的语料 API 或自己解析 import 边的
grep -rl "backendUnits(\|packageSrcUnits(\|importEdges(\|sourceUnit(" tests/*.test.ts | sort > c1
# ② 自己拼 src/ 路径读文本的
grep -rl "'\.\.', 'src'" tests/*.test.ts | sort > c2
cat c1 c2 <(ls tests/architecture/*.test.ts) | sort -u > sweep
split -l 20 sweep chunk-      # bun test 一次吃 99 个过滤器会全部匹配不上，必须分批
for f in chunk-*; do bun test --isolate $(cat $f | tr '\n' ' '); done
```

两条注意：

- **`--isolate` 必须带**（见本文件另一条）；
- **分批**：`bun test` 把多个路径当过滤器，一次给上百个会出现「filters did not match any test files」
  然后一个都不跑——它会 exit 0，看起来像跑过了。

**2026-09-12 更新：上面那两条 grep 也还漏，判据已收进 `scripts/source-guard-sweep.ts`。**
漏的是第三种形态——`tests/rfc359-w29-unstarted-application-composition.test.ts` 用
`const sourceRoot = resolve(import.meta.dir, '..')` 承接一个常量再 `readFileSync(resolve(sourceRoot, path))`，
既没有普查 API、也没有 `'..', 'src'` 字面量，两条 grep 都不匹配。于是改
`cli/postgresqlDaemonApplication.ts` 时本地全绿、CI 两格红（ubuntu shard 8/8、macOS shard 2/6）。

现在直接跑脚本，别再手拼 grep：

```bash
bun run scripts/source-guard-sweep.ts          # 列名单（223 个）
bun run scripts/source-guard-sweep.ts --run    # 分批 + --isolate 跑
```

判据只有一条：**这个测试有没有去读本包 `src/` 下的源码**（普查 API / 实参里的 src 路径 /
承接成常量的包根路径，三种形态都认），再并上 `tests/architecture/` 全量。历史上推红过的两条
（`rfc331-task-execution-topology`、`rfc359-w29-…`）都在名单里——这是它的回归判据。

更省事的判据：**新增或移动 `src/` 下的文件**时，波及面按「谁扫源码树」算，不按「谁叫 guard」算。
新增一条 legacy → 模块内部的 import 尤其要查三处账本：`commons-debt.json` 的 R1、
`ledger-baselines.json` 的 `rfc294-cross-context-observed-imports`，以及
`rfc331-preexisting-deep-imports`（**这条藏在 `tests/` 根下**）。

## `ledger-baselines.json` 里只有 N1 系账本是 census 复算的，其余是**手维护种子**（2026-09-10 实撞）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`projectGovernanceArtifacts`（`rfc294Canonical.ts`）只对 `n1LedgerSpecs(artifacts)` 里的条目重算
`baseline`；不在那张表里的条目（例如 `rfc331-preexisting-deep-imports`）原样穿过。

于是「改了守卫里的账本数组 → 跑一遍 census → 以为基线跟着走了」是错的：census 跑完 `baseline`
还是旧值，而钉死它的守卫会红。**手改数组的同时要手改 `baseline`**，然后才轮到 `allowGrowth`
（涨了才写，一次性）。判断某条是不是 N1：跑一次 census，看它的 `baseline` 有没有自己动。

## `uniqueViolationTarget` 是**三态**：`undefined` / `''` / 名字——按名字正则判会漏掉中间那档（2026-09-10 两次红）

`platform/persistence/capabilities.ts` 两个引擎的 `uniqueViolationTarget` 都这样回答：

| 返回值      | 含义                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| `undefined` | 这条错误**不是**唯一冲突                                                                                |
| `''`        | **是**唯一冲突，但驱动没说是哪条约束（PG 的 23505 不带 `constraint`；SQLite 的 message 匹配不出列清单） |
| 非空串      | 约束名（PG）/ 列清单（SQLite）                                                                          |

把「是不是我关心的那条冲突」写成**约束名正则**，`''` 这一档就被判成 false，驱动错误原样漏到
HTTP 边界——用户拿到 **500 而不是 409**。这种漏法本地极难复现（并发 200 轮全绿），只在 CI 上偶发。

**正解是缩小作用域，而不是把正则写得更全**：把映射从「整笔事务外面」挪到**贴着那条语句**，
判据就能退化成 `target !== undefined`（「这条语句上的任何唯一冲突」），不再依赖驱动报不报名字。
安全性由作用域保证——同事务里别的表若也带唯一索引，它们的写不在那个 `try` 里。RFC-359 W8 的
`taskContinuationAdmission.ts` 是范例：`try` 只包 `insert(taskExecutionIntents)`，同事务对
`taskExecutionLineageOperationRecords` 的 UPDATE 留在外面，并有一条源码断言钉住这个边界
（把 UPDATE 挪进 `try` 实测转红）。

配套：**让这类失败自述**。并发对拍的拒因只报 `message` 时，断言 diff 里只有
`Failed query: insert into …`，看不出 SQLSTATE、也看不出能力矩阵怎么判的——同一条红了两次、
第一次还猜错了方向。把 `uniqueViolationTarget` 的三态判决拼进拒因形态
（`Error[unique:<unnamed>]:…` / `Error[not-unique-violation]:…`），下一次复发就是诊断而不是猜。

## `design/**` 里的**任何**外链都会周期性地把无关提交推红——规范站也一样（2026-09-10，第二次）

`.github/workflows/ci.yml` 的「Markdown link check (design/)」用 lychee 逐条请求 `design/**` 里的
每个 URL。它的注释里已经记着 2026-08-02 的一次：`w3c.github.io` 重置连接（`os error 104`），
把一笔只改两个 i18n 文件的 run 推红，手动重试每次都 200。为此加了 `--max-retries 5
--retry-wait-time 5 --timeout 30`。

**2026-09-10 又来一次**：`drafts.csswg.org` 同样 `Connection reset by peer (os error 104)`，
**扛过了 5 次重试**，红在一笔只改 backend 源码与账本的提交上。重试不是万能的——连接被重置时
根本没有 HTTP 状态码，`--accept` 结构上就吸收不了（配置注释自己也这么写着）。

**处置：按 CLAUDE.md 的既有规则把引用改成纯文本**，而不是给主机开 `--exclude`：

```md
<!-- 会被逐条请求，第三方一抖就红 -->

[CSS Color Adjustment](https://drafts.csswg.org/css-color-adjust-1/)

<!-- 纯文本，同样可追溯，且不依赖任何外部站点保持在线 -->

CSS Color Adjustment（`drafts.csswg.org/css-color-adjust-1/`）
```

CLAUDE.md 那条规则原本是针对 opencode 源码的 GitHub 外链写的，**理由对任何外链都成立**：
可追溯性由文本本身提供，而链接把「CI 是否变绿」外包给了第三方站点的当天状态。
写新 RFC / 评审记录时一律用纯文本形式；踩到红了就顺手把那一份文档里的外链一起转掉
（本轮把 RFC-206 的 impl-gate 记录里 4 条全转了）。

**别做的事**：不要为此把整个主机加进 `--exclude`——那会让该站所有链接从此不被检查，
而真正失效的链接（打字错、页面下线）恰恰需要被检查出来。

## 改**共享测试 harness**时，波及面按「谁断言 harness 自身」找——不是语料扫描、也不是守卫关键词（2026-09-11 实撞）

给 `tests/helpers/eachProvider.ts` 加了两个生命周期阶段（`file.lock` / `file.unlock`）后推上去，
红在 `tests/rfc359-w39-provider-harness-lifecycle-diagnostics.test.ts`——那条守卫把 harness 的
`registerPostgresql` / `initializeDatabases` **源码抽出来求值**，逐条钉住 `calls` 序列。

它躲过了本文件另外两条挑法：

- 文件名里没有 guard/lock/architecture 等关键词（叫 "lifecycle diagnostics"）；
- 它不扫 `src/` 语料，所以「谁扫源码树」那条挑法也罩不住它。

**正确挑法**（改 harness 时用）：

```bash
cd packages/backend
grep -rln "helpers/eachProvider" tests/*.test.ts tests/architecture/*.test.ts \
  | xargs grep -ln "closePostgresqlHarnessDatabases\|createPostgresqlHarnessDropConnection\|runProviderHarnessLifecycle\|registerPostgresql\|eachProvider.ts\|resolveTestProviders\|createProviderHarnessLifecycleObserver"
```

实测捞出 16 个文件（178 个用例），包含那条求值型守卫、清理契约守卫
（`rfc359-w12-provider-cleanup`）、注册面守卫（`rfc359-w31-provider-fixture-registration`）。
**只 import `describeEachProvider` 的普通双引擎测试不在此列**——它们消费 harness，不断言 harness。

推论：`tests/helpers/**` 是**被测试钉着的生产面**，改它要按「改生产代码」的规格找波及面，
不能当成「顺手改个测试工具」。

## PG-only 的测试要跟着 `AW_TEST_PROVIDERS` 走，别照抄「缺库即红」（2026-09-11 推红一格）

`describeEachProvider` 的纪律是「PostgreSQL 缺 URL **不是 skip 而是 fail**」——那条纪律的前提是
**这个 lane 本来就该跑 PostgreSQL**。写一条 PG 专属机制的测试时照抄这句，会在
**macOS / Windows 原生 lane** 上当场红：那些分片没有 PostgreSQL 服务容器，显式跑
`AW_TEST_PROVIDERS=sqlite`。

正确写法是把两档分开：

```ts
const postgresqlSelected = resolveTestProviders(process.env).includes('postgresql')
const suite = postgresqlSelected ? describe : describe.skip
// 选了 postgresql 却没给 URL ⇒ 仍然红（那才是「无库则跳过」要防的事）
// 显式只选 sqlite ⇒ 整条 describe 不注册
```

判据：本地 `AW_TEST_PROVIDERS=sqlite bun test <file>` 应当是「全 skip、零 fail」，
而不是报缺库。落盘前跑这一条，比等 macOS 分片告诉你便宜得多。

## `beforeAll` / `afterAll` 里做真 I/O 必须显式给超时——bun 的默认 hook 预算是 **5s**（2026-09-11 推红一格）

本文件已有一条「扫全源码树的守卫用例要显式给超时」；**hook 是同一类，而且更容易漏**，因为
`test(..., timeout)` 的写法人人记得，`beforeAll(fn, timeout)` 的第二参数常被忘掉。

实撞：新写的 PG 测试在 `beforeAll` 里建两个库（`pg_terminate_backend` + `drop` + `create` ×2），
本机 ~1.7s 全绿，CI 的 ubuntu 分片报一条 **`(unnamed)`** 失败、耗时 **5007.19ms**——
恰好是 bun 的默认 hook 预算。冷容器上建库比本机慢得多。

两个识别点：

- 失败名是 **`(unnamed)`**：hook 超时没有用例名，只有 describe 名 + `(unnamed)`。看到这个形状
  先查 hook，别去翻用例。
- 耗时**贴着 5000ms**（5007 / 5003 …）：那不是巧合，是默认预算。

**规矩**：hook 里只要有网络 / 建库 / 起进程 / 落盘，一律显式给预算，量级与本文件用例的
`timeout` 对齐（例如用例 120s，hook 给 60s）。本机跑得快**不构成**不给的理由——
CI 的冷容器与共享 runner 就是慢那一档。

## **新增一个测试文件**要跑的是「枚举测试文件」的政策 / 清单型守卫（2026-09-11 连撞两条）

> 历史（RFC-376 起不再适用）：仅本节涉及 ledger-baselines、census 或 provenance 的部分；其余主题守卫与协作规则继续适用。

本文件已有两条相邻的挑法：改 `src/` 按「谁扫源码语料」挑、改 `tests/helpers/**` 按「谁断言
harness」挑。**新增测试文件**是第三种，波及的又是另一批守卫——它们枚举的是 `tests/` 而不是 `src/`：

```bash
cd packages/backend
grep -rln "guardTestFiles\|'tests'\|/tests\b" tests/*.test.ts tests/architecture/*.test.ts \
  | xargs grep -ln "readdirSync\|walkTsFiles\|guardTestFiles\|packageTestUnits" | sort -u
```

实测 21 个文件 / 453 个用例，包含：

- `test-suite-policy.test.ts` —— **每一处 `skip` / `skipIf` 都必须登记**，连带
  `ledger-baselines.json` 的 `test-suite-allowed-skips` 计数（手维护基线，涨了要手改 + 一次性
  `allowGrowth`）。加一条 `describe.skip` 就会撞上，红在**别的分片**上、与你改的文件毫无关系。
- `architecture/rfc317-architecture-ledgers.test.ts` —— 守卫清单与磁盘两向钉死
  （文件名含 `guard`/`lock`/`preflight` 等关键词的新测试必须进 `guard-manifest.json`）。
- `architecture/rfc317-guard-corpus-floor` / `-negative-fixture` —— 语料下限、负 fixture 两向钉死。
- `root-test-entrypoint.test.ts`、`rfc349-postgresql-surface-guard.test.ts` 等清单型守卫。

**三条挑法互不覆盖**，加一个既扫源码、又带 skip、名字里还有 `lock` 的测试文件会同时撞上三批。
本轮就是这么连推三次红的（macOS provider 门 → 求值型 harness 守卫 → skip 政策 + 计数账本）。
省事的做法：新增测试文件后，把三条 grep 的结果并起来跑一遍，比等 CI 逐条告诉你便宜得多。

## 双引擎用例：bun:sqlite 的同步终结符是「本机绿、CI 红」的常客

`.run()` / `.get()` / `.all()` 是 bun:sqlite 的**同步**终结符。同一条 drizzle 语句在
provider 中立面（`ProviderNeutralDatabase`）上返回的是 promise，于是

```ts
db.insert(memoryDistillJobs).values({ … }).run()   // ← 没人 await
```

在 SQLite 上同步落库、什么都看不出来，在 PostgreSQL 上是一次**悬空的写**：行还没落，紧接着那条
HTTP 请求先到，于是 409 / 外键 23503。它**不稳定复现**——本机赢了这个竞态就是绿的，CI 输了才红
（2026-09-11 `93b5c6409` 就是这么把 main 推红的：本地 135 pass 全绿）。

- 写：`await db.insert(x).values({ … })`
- 读：`const [row] = await db.select().from(x).where(…)`（`.get()` 在 PG 上取不到值）
- seed 辅助函数随之变 `async`，所有调用点补 `await`

守卫：`tests/test-suite-policy.test.ts` 的「provider HTTP tests carry no bun:sqlite-only sync
terminals」对走共用 HTTP 作用域的用例零容忍。更早那批直接用 `describeEachProvider` 的文件仍有
存量（归 `rfc359-w5-t19f` 账本），迁移这些文件时**先 grep 这三个终结符**再动手。

## 测试 harness 的 hook 也要有与它实际工作量相称的预算

bun 的 hook 默认预算是 5s。`eachProvider` 的 PostgreSQL `beforeEach` 做的是对一台真实 PG 的
整库快照恢复——它的 `beforeAll` / `afterAll` 早就各自显式给了 60s / 90s，只有 `beforeEach`
一直吃默认值，CI 一忙就偶发「a beforeEach/afterEach hook timed out for this test」，
而失败会记在**随机某个用例**头上，与被测代码毫无关系（2026-09-11 real-PostgreSQL 泳道）。
新写带真实 I/O 的 hook 时显式给预算；看到「hook timed out」先去看那个 hook 做了多少事，
不要从被测代码找原因。

## 改 `tests/helpers/eachProvider.ts` 要连带跑对它做**源码级自省**的那两个文件

有两个用例把 `registerPostgresql` 的**源码文本**取出来、在自己构造的绑定表里 `new Function`
重新求值，用来断言它注册了哪些 hook、hook 的实参数、清理顺序：

- `tests/rfc359-w31-provider-fixture-registration.test.ts`
- `tests/rfc359-w39-provider-harness-lifecycle-diagnostics.test.ts`

后果：往 `eachProvider.ts` 里**加一个模块级常量**，在那个重新求值的作用域里就是
`ReferenceError`——而 typecheck / eslint / 本文件自身的用例全都看不见。改 hook 的实参形状
（比如给 `beforeEach` 加超时预算）同样会撞 `['beforeEach', 1]` 这类实参数断言。
2026-09-11 `08b925859` 就是这么把 main 推红的：本地跑了 `tests/architecture/` 与本次触及的
全部用例，唯独没跑这两个。

找它们：`grep -rln "readFileSync.*eachProvider" packages/backend/tests/`。
动 harness 前后各跑一次这两个 + `rfc359-each-provider-harness.test.ts`（合计几秒）。

更一般的规律：**改「几百个用例共用的 helper」时，"跑我改过的那些文件" 这条选择法天然漏判**
——受影响面不是你改的文件，是依赖它的文件。至少要把对该 helper 做断言的用例找出来跑掉。

## 把用例迁上共用 HTTP 作用域时，**先逐字核对 `createApp` 的选项**

`createApp` 的选项里，除了 `token / configPath / opencodeVersion / dbVersion / db` 这五个标准项，
还常有**测试注入依赖**：`runtimeDiagnosticTestDependencies`、`mcpRuntimeTestDependencies`、
`intentTestDependencies`、`executionContracts`、`webhookDispatcher`、`daemonInfoPath`、`secretBox` …
它们的值往往是**跨多行的对象字面量**。

迁移时如果漏掉其中一个，迁出来的应用就少装一份依赖。后果分两档，都不好：

- **红得莫名其妙**：探测类依赖漏了 ⇒ 打到真机 PATH 上，用例超时（2026-09-12
  `rfc135-runtimes-status` 实撞：`runtimeDiagnosticTestDependencies` 被漏，hang 用例 5s 超时）；
- **更糟：绿着测不到东西**——注入的是「把某个开关关掉」这类依赖时，用例照过，判据已经空了。

所以动手前：

```sh
# 列出这个文件 createApp 的全部顶层选项键（含多行值的那些）
grep -n 'createApp(' -A 30 <file> | grep -E '^\s*[0-9]*[-:]?\s*[A-Za-z_$][\w$]*\s*[:,]'
```

凡是超出那五个标准项的，逐个决定：作用域已经提供（`secretBox` / `daemonInfoPath` /
`config`）、能直通（`bootstrap`）、还是**根本没法带**（各类 `*TestDependencies`）。最后一类
今天接不进共用作用域，**保持单引擎并在块内写清理由**，不要硬迁。

同理，**迁移前先 `grep describeEachProvider <file>`**：有的文件已经部分双引擎，外层再包一层会
造出 `[postgresql] > … > [sqlite]` 的交叉积、两层 harness 互不相干。

> ⚠️ 这条我自己漏做过一次（2026-09-12，`rfc310-pr7b-handover`）：筛候选时只 grep 了
> `describeEachProviderHttpApplication`（用来排除**已迁**的），忘了再 grep 一次**不带后缀**的
> `describeEachProvider`（用来排除**已经部分双引擎**的）。**两个都要 grep，判据不同。**
>
> **靠人记必漏，所以这份清单已经脚本化**：`scripts/rfc359-ac6-preflight.sh`。
> 在 `packages/backend/tests` 下 `sh ../../../scripts/rfc359-ac6-preflight.sh <file...>`，
> 输出 `CLEAN` 才可以直接上批量迁移；其余每一项都对应本文件或
> `design/RFC-359-database-provider-unification/plan.md §5u–§5af` 里的一条处置。
> 它检的是：已迁 / 已部分双引擎（交叉积）/ 同步终结符 / SQLite 绑定的测试基建 /
> 用例自己关库 / 循环或嵌套 describe / 自建 config / 自建 appHome / route-meta 毒化 /
> 加密列夹具 / 非标准 `createApp` 选项。

## 「hook timed out」记在一条 `(unnamed)` 用例头上 = 失败的是 `beforeAll`

bun 把**失败的 `beforeAll`** 报成

```
(fail) <suite> [postgresql] > (unnamed) [5000.03ms]
  ^ a beforeEach/afterEach hook timed out for this test.
```

——文案说的是 beforeEach/afterEach，实际是 `beforeAll`；用例名是 `(unnamed)`，因为压根没跑到任何
一条用例。**看到 `(unnamed)` 就去看 `beforeAll`**，别在 `beforeEach` 和被测代码之间打转。

2026-09-12 实撞两次，第一次还判错了：`eachProvider` 的 PostgreSQL 注册面里，
`beforeAll`（现建库 + 跑全套迁移）与 `afterAll`（拆库）**只在 `databaseCount !== 1` 时才拿到
显式预算**，而单库——也就是绝大多数文件——反而吃 bun 的 5s 默认值。文件里早就写着
`POSTGRESQL_DATABASE_SETUP_TIMEOUT_MS = 60_000` / `..._CLEANUP_... = 90_000`，只是没用在最常见的
那条路上。本机实测「到第一条用例」PG 侧约 1.5s，CI 上容器化的库加同 job 其它负载会更久，
于是 real-PostgreSQL 泳道偶发红。

**教训**：常量声明了「这件事要 60s」，就要确认它**真的被用在每条路径上**——
`if (n === 1) f(x) else f(x, budget)` 这种写法正是让最常见的那条路径悄悄退回默认值的形状。

## 源码注释给的「做不到」理由，要核对到**今天的代码**再采信（2026-09-12，我照抄一次、判错一次）

RFC-359 把 `rfc164-workgroup-room` 迁到双引擎之后，PG 侧稳定红一条（confirm 恢复失败时期望
410、得到 200）。`services/task.ts` 那段注释写得很像定论：

> 多进程 daemon 部署两件都做不了（受理请求的进程未必看得到工作树、也未必该驱动这个任务），
> 注入的是空操作，由 daemon 的 `human-gate-continuation` worker 轮询认领。

我照抄了它，把这条记成「不是缺陷，是部署形态差异」，还把那个文件退回单引擎。**两件都错了。**
核对之后：两个部署的 `human-gate-continuation` worker 都跑在同一个 daemon 进程里
（`cli/start.ts:590` 与 `cli/start.ts:2570`），工作树对受理请求的进程是可见的——注释描述的那种
多机形态在今天的代码里**不存在**。那个空操作的净效果只有一个，而且用户可见：工作树被 GC 回收后
`confirm/approve` 在 SQLite 上 410、决策可重试，在 PG 上 200——闸门关上、holder 释放、worker
驱动失败只打一行 warn，任务永久搁浅。判据搬进 application 层之后两边共用一份，
**一行 provider SQL 都没有要复制**，这本身就说明「做不到」从来不是技术原因。

**规律**：注释写的是「当时的打算」，不是「现在的事实」。凡是要拿注释当**放弃某项覆盖**的依据，
先把它声称的前提逐条 grep 到今天的代码里。成本是几分钟，收益是不会把缺陷记成设计。

**更要紧的第二层**：我不只是记错了一条，还顺手把那个用例退回了单引擎——等于**亲手拆掉发现
缺陷的那只探针**。迁移撞红时，「把用例退回去」永远是最后一档，前面还有「这条红是不是真的」。

## 迁移后 eslint 报 `'scope' is defined but never used` 不是 lint 小事（2026-09-12）

它说明那个 describe **根本没吃 provider 作用域**：双跑了一遍，两遍测的还是原来那一个引擎。
两种成因都实撞过：

- **纯函数 describe**（`mentions` 那种，一行 DB 都不碰）被整文件包进去了——白开一个
  PostgreSQL 库跑字符串断言。处置：这类保持普通 `describe`，只包真的要库的那几块。
- **模块级夹具**：`let h: Harness` + 模块级 `beforeEach` 里 `h = await harness(scope)`——
  钩子在 describe 外面，看不到 `scope`，当场 ReferenceError。处置：夹具先上提进 describe。

`scripts/rfc359-ac6-preflight.sh` 现在两条都能提前报（`PURE-DESCRIBE[...]` 逐块判、
`MODULE-LEVEL-HARNESS`）。**判据必须逐块扫**——按「文件里有 describe」判会对着几乎每个文件报警，
噪声等于没有。

## 「应答之后才写」的投影：正向断言在 PG 上红，**负向断言在 PG 上会因为错的理由绿**（2026-09-12）

有一批投影是请求应答**之后**才写的 fire-and-forget（`void deps.core.tokenCallAudit.record({…})`
之于 `/api/*` 中间件是典型）。这个形状两个 provider 完全一样，**可观测时机**却不同：
bun:sqlite 的写在同一个 tick 内落盘，用例紧接着读得到；PostgreSQL 是一次真实往返，
用例读在前、写在后。于是同一个文件迁到双引擎之后：

- **正向断言当场红**（`expect(rows.length).toBe(1)` 得到 0）——这个好办，看得见；
- **负向断言照样绿，但理由是错的**（`expect(await listTokenAudit(db)).toEqual([])` 在 PG 上
  「空」只是因为还没来得及写）。**这一条才危险**：它把「不该写」和「还没写」混成同一个绿。

处置（两条都不是「给产品加 await」——那等于给每个 PAT 请求加一次库往返）：

- 正向：用 `tests/helpers/eventually.ts` 的 `eventually` / `eventuallyAtLeast` **读到为止**
  （有界轮询，超时带上最后一次实际值）。**别用裸 `setTimeout`**：睡够了才过的用例在慢机器上
  就是 flaky，本仓明令「绝不允许『重跑就过了』作为通过依据」。
- 负向：补一个**因果屏障**——再发一次**已知会写**的请求，等它的行落库，再断言「除它之外没有别的行」。
  时间不是屏障，因果才是。

**迁移清单里要加一条自查**：这个文件有没有对「计数 / 空集」的断言？有就先问一句
「它在 PG 上是靠什么保证已经写完了」。

## `Unhandled error between tests` **不进 pass/fail 计数**——`N pass / 0 fail` 也能是红的（2026-09-12 推红一格）

bun 把「测试之间」的 unhandled rejection 单独报成一段 `# Unhandled error between tests`，
**计数行照样写 `44 pass / 0 fail`**，只把进程退出码变成 1。CI 那一格于是显示失败，而日志里
一条 `(fail)` 都搜不到——按 `(fail)` 抓失败的习惯在这里会一无所获，只能靠
`##[error]Process completed with exit code 1` 和往上翻那段 `Unhandled error`。

**本地自查必须看退出码**，不能只看计数：

```bash
out=$(AW_TEST_POSTGRESQL_URL=… bun test <file> 2>&1); echo "exit=$? unhandled=$(echo "$out" | grep -c 'Unhandled error')"
```

### 它在双引擎化之后会集中冒出来，原因是同一个

任何**应答之后才跑**的 fire-and-forget（定时器里的补偿、`void f()` 的投影），只要它排在
SQLite 那半、真正跑起来时引擎已经切到 PostgreSQL，用的还是那个 SQLite 句柄——而
`currentDatabaseSchemaProvider()` 已经变成 PG 的了，于是渲染出 `agent_workflow.tasks`
去问 bun:sqlite，当场 `no such table`，没人接。

实撞的那一处是 `workgroupTaskRoomCommands.ts` 里
`setTimeout(() => void continueIfStillParked(taskId), 2_500)`：单引擎时代它 reject 也无人察觉，
双引擎化把它照出来了。**这不只是测试问题**——daemon 里同一条路径 reject 同样是进程级
unhandled rejection。处置是让那一拍自己 `.catch` + `log.warn`（尽力而为的补偿本来就不该
把进程带下去），并在 `rfc164-workgroup-engine` 的 source-lock 里钉死「那段必须含 `.catch(`」。

**排查手法**（stack 只剩 drizzle 的 `then`，看不出调用方时）：用 `--preload` 打一个探针包住
`Database.prototype.prepare`，失败时打印 SQL——SQL 的列集合足以定位到具体的 projection 常量，
再从那个常量反查调用点。比盯 stack 快得多。

```ts
// /tmp/catch.ts
import { Database } from 'bun:sqlite'
const original = Database.prototype.prepare
Database.prototype.prepare = function (...args) {
  try {
    return original.apply(this, args)
  } catch (e) {
    console.error('SQL: ' + String(args[0]))
    throw e
  }
}
```

## 同一条判据有两份实现时，修好的那份不会传染给另一份（2026-09-12，同一个坑第二次）

`postgresqlUniqueViolationConstraint` 的注释里写着：「`isPostgresqlUniqueViolation` 此前只看
`code`，在真 PG 上恒 false ⇒ 并发同名拿 500 而非 409」。那次只修了能力矩阵里的那一份。

`isOwnerScopedNameConflict`（legacy 三个资源门面 agent / skill / workgroup 共用的冲突分类器）
是**手写的第二份**，判据一模一样、坏法也一模一样，直到 RFC-359 把 `agents.test.ts` 迁上双引擎
才暴露：同名并发创建在 SQLite 上 409、在 PostgreSQL 上 500。

**Bun 的 PostgreSQL 驱动把 SQLSTATE 放在 `errno`**，`code` 是它自己的
`ERR_POSTGRES_SERVER_ERROR`：

```
DrizzleQueryError                 // 没有 code / constraint
└─ PostgresError
     code:       'ERR_POSTGRES_SERVER_ERROR'
     errno:      '23505'                      ← 真正的 SQLSTATE
     constraint: 'agents_owner_name_unique'
```

**处置**：修复后**顺手 grep 还有谁在手写同一条判据**，把它们都改成复用唯一真值来源，
而不是各自再补一次 errno。本仓目前 23505 的唯一真值来源是
`src/platform/persistence/capabilities.ts` 的 `postgresqlUniqueViolationConstraint`。

**看错误形态的手法**：写一个临时 `describeEachProvider` 用例故意撞一次约束，把
`error.cause` 链逐层打出 `{ctor, code, errno, constraint, table, message}`——比猜字段快得多。

## 把一个文件**拆成**「双引擎那几组 + 单引擎这一组」时，单引擎的钩子必须在它自己的 describe 里

2026-09-12 实撞：`rfc327-memory-filter-and-facets` 有一组用例暂时接不上双引擎（它在夹具外面
自建 `composeTaskExecutionTestRuntime(db)`，那是 bun:sqlite 专有的），于是把那组留成单引擎。
它的 `let native` + `beforeEach(() => nativeHarness())` 顺手放在了**模块级**——

结果：模块级钩子对**文件里每一条用例**都跑一遍，于是双引擎那半在 **PostgreSQL 轮次里也去建
一个 SQLite 应用**，`composeApplicationEventCenter` 当场
`SQLiteError: no such table: agent_workflow.users`（schema provider 已经是 PG 的了）。
9 条红 + 18 个 unhandled error。

**规律**：`bun` 的 `beforeEach` 作用域就是它所在的 describe；写在模块级 = 全文件。
一个文件里**混着两种引擎形态**时，每一种的夹具钩子都必须关在自己的 describe 里。
这与 pre-flight 的 `MODULE-LEVEL-HARNESS` 是同一条判据——只是那条防的是「迁移时漏了上提」，
这条防的是「**拆分时新引入**一个模块级钩子」。

## 一条用例内部等 N 毫秒，它自己的超时预算必须 **> N**（2026-09-12 macOS 分片实红两条）

`bun` 的用例缺省预算是 **5 秒**。`tests/daemon-start.test.ts` 里两条用例内部
`waitForReady(child.stdout, 10_000)`——**等待上限比自己的预算还大**。于是它们实际上在测
「daemon 是不是起得够快」：本机与快 runner 上 daemon 2 秒就绪，绿；macOS 分片一忙就红。
同文件里每一条同样 `waitForReady(…, 10_000)` 的兄弟用例给的都是 15–30s，只有这两条漏了。

**判据已写成守卫**（`test-suite-policy`：`a test that waits N ms declares a budget larger than N`）：
扫 bun 用例里 `waitFor*(x, N)` 形态，`test(fn)` 的第三个实参（没有就是 5000）必须 **>** N。
已变异验证。两条注意：

- **只扫 bun 用例**：`e2e/*.spec.ts` 是 Playwright，超时来自它自己的 config，不是第三个实参。
- **正则里第一个实参不许跨行 / 带括号**：`waitFor\w*\([^,]*,\s*(\d+)\)` 会贪婪跨行，把
  `waitForFile(x)).toBe(true)` 后面某个无关数字吃进来（本轮实撞的假阳性）。

**更一般的形态**：本文件已有一条「`beforeAll` / `afterAll` 里做真 I/O 必须显式给超时」。
这条是它在 `test` 上的同款——**凡是「等一件需要时间的事」，预算就得按那件事的上限给，
不能按它在你机器上的实测耗时给**。

## 一条用例里 `scope.open()` 两次：换的是**配置**，库还是同一个（2026-09-12 实撞）

`describeEachProviderHttpApplication` 的 `open()` 会关掉上一个应用、另建一个 app home，
**但不重置数据库**——库由 harness 在**每条用例**的 `beforeEach` 重置。

合一前那些用例每次 `buildHarness()` 都现建一个 SQLite 内存库，于是「同一条用例里建两个应用、
各自 `createUser('bob')`」是成立的。迁过来之后第二次就撞 `username already exists`
（`auth-routes` 的「外部签发开关」用例实撞：关着时拒、开着时准，两半各建一个 `bob`）。

**处置**：第二半的种子换个名字（`bob-surface-on`），或者干脆拆成两条用例。
**别**去给作用域加「每次 open 重置库」——那会让「同一个库、换一份配置」这种**真实场景**
变得不可测。

**另一条相关的**：`bootstrap`（`'required'` = 还没有管理员）是**注册面级**选项，不是
`open()` 的参数。一条用例同时要两种形态时，只能拆成两个注册面
（`auth-routes` 的 bootstrap 用例因此拆成两条：新装机的载荷校验 / 已就绪实例的 actor 闸门）。

## 「睡一觉等 fire-and-forget 落库」在 PostgreSQL 上必然间歇性红（2026-09-12 推红一格；**2026-09-15 又红一格**）

> **2026-09-15 复发，同一个形状、另一个文件。** `rfc257-webhook-ingress` 的
> 「UUID 缺失 → 无去重，逐条处理」在 ubuntu shard 10/12 的 **[postgresql]** 道红
> （`expect(calls.length).toBe(2)` 读到 **1**），同名的 `[sqlite]` 那条同一次全绿。
> 肇事行逐字就是本条讲的那个：`await new Promise((r) => setTimeout(r, 10))`。
> 该文件里**一共四处**同款，只有一处输掉了这次竞速——四处全改成
> `eventuallyAtLeast` / `eventually`（`tests/helpers/eventually.ts`，本仓为这件事写的共用原语）。
>
> **全仓扫下来还有约 33 处** `setTimeout(r, 5..25)` 形态的短固定睡分布在 7 个测试文件里
> （`change-narrative` / `plugins-http` / `rfc152-ws-channel-registry` / `rfc234-intent-routes` /
> `rfc234-turn-engine` / `rfc355-intent-session-event-callsites` /
> `rfc359-w8-child-launch-conformance`）。它们**未必**都在等 fire-and-forget（也可能在等定时器
> 或防抖），所以没有一把梭；但改到它们时**顺手换掉**，别等它在别人的提交上红——
> 这个形状已经推红两次，两次的直接触发者都与被测代码无关。

`rfc247-token-audit` 的 AC-20 三条用例原来这样等审计快照：

```ts
// The audit hook is fire-and-forget, so settle the microtask queue.
await new Promise((r) => setTimeout(r, 50))
expect((await db.select().from(tokenDeleteSnapshot)).length).toBe(1)
```

在 bun:sqlite 上够——写在同一个 tick 内落盘，50ms 是绰绰有余的余量。迁到双引擎之后
PostgreSQL 是一次真实往返：**本机够、忙分片不够**，CI 的 ubuntu shard 7/8 当场红两条
（而这三条在本机跑 3/3 全绿——这正是它危险的地方）。

**睡一觉不是同步手段。** 处置：

- 正向：`tests/helpers/eventually.ts` 的 `eventually` / `eventuallyAtLeast` **读到为止**
  （有界轮询，超时带上最后一次实际值）。
- 负向（「不该写」）：补**因果屏障**——再发一次**已知会写**的请求，等它落库，再断言
  「除它之外没有别的行」。时间不是屏障，因果才是。

判据已写成守卫（`test-suite-policy`：`provider HTTP tests do not sleep to wait for a write`）

- 同判据的 pre-flight（`SLEEP-TO-WAIT[L…]`），已变异验证。

**⚠️ 判据只能报「直线式睡眠」，而且报出来要逐条分类。** 这条判据改了四版才对
（报出的数字 20 → 11 → 12 → 7），每一版的错都只能靠**跑真实数据**发现：

| 版本                      | 漏判的正当形态                                                              |
| ------------------------- | --------------------------------------------------------------------------- |
| 只看「有没有 setTimeout」 | 有界轮询（`for(;;){ …break; if(Date.now()>deadline) break; await sleep }`） |
| 循环 + `Date.now() +`     | **计数式**上界（`for (attempt < 500 && isActive(id))`）                     |
| 循环里有 `break`          | 用 **`return` / `throw`** 退出的轮询（`waitFor` 辅助函数的标准写法）        |

**真正的区别不在「有没有上界」，而在谁在做同步**：坏形态里睡眠时长**就是**同步手段；
好形态里 `loop { 查一下; 满足就退出; sleep(退避) }`——**那个检查**才是同步。

**而且判据推断不了意图**：`plugins-http` 有一处睡眠是刻意推进时钟（让 `installedAt` 严格
递增），改成谓词等待反而是错的。所以这条检查是顾问式的，报出来分三类：
① 等写入落库 ⇒ 改 `eventually`；② 断言某事没发生 ⇒ 补因果屏障；
③ 与写入无关 ⇒ 上一行写 `// sleep-ok: <理由>` 豁免（守卫与 pre-flight 都认这个注释）。

**假阳性在这里的代价不是噪声——是有人照着把一个正当的轮询循环、或一次刻意的时钟推进改坏。**

**这条与本文件另一条「负向断言在 PG 上会因为错的理由绿」是同一个根**：
fire-and-forget 的可观测时机在两个引擎上不同。那条讲的是「断言空」的陷阱，
这条讲的是「用睡眠掩盖它」的陷阱——**后者更隐蔽，因为它在本机永远是绿的**。

- **`bun run scripts/source-guard-sweep.ts --run` 要带 `AW_TEST_POSTGRESQL_URL`**（RFC-359 之后）。
  不带的话，所有走 `describeEachProvider` 的守卫文件会以
  「PostgreSQL 未配置——双引擎是缺省，缺库即红」整批失败——那是 harness 的**设计判据**
  （`tests/helpers/eachProvider.ts`：缺库即红、不 skip），不是回归，别去查代码。
  只想跑 SQLite 一侧时显式 `AW_TEST_PROVIDERS=sqlite`。

- **跨引擎断言「数据库这一层为什么失败」要沿 `cause` 链找**，不能直接
  `rejects.toThrow('<原因>')`：两个 provider 把底层错误包到了不同深度。SQLite 上错误就是最外层
  那个；PostgreSQL 上 drizzle 抛 `DrizzleQueryError`，最外层 message 被换成
  `Failed query: <SQL>\nparams: …`，真正的 `RAISE EXCEPTION` 文案 / 约束名只在 `cause` 里
  （实测 `cause` 是 postgres.js 的 `PostgresError`）。只看最外层的判据在 PG 上必然红，而且红出来的
  还是一段与故障无关的 SQL 文本。用 `tests/helpers/databaseFailure.ts` 的
  `expectDatabaseFailure(run, expected)`。

- **把测试迁到 `describeEachProvider` 时，`createInMemoryDb` 的第二个实参不能吞**。
  `{ bootstrap: 'required' }` 带的是「**不**把 `auth_login_policy` 标成已 bootstrap」的语义，
  必须转成 describe 的选项才保得住；`{ bootstrap: 'ready' }` 与 harness 默认等价，可以丢。
  注意 `describeEachProvider` 的签名是 **`(name, body, options)`**——options 是**第三个**形参，
  按 `(name, options, body)` 写会在运行期得到 `body is not a function`。

- **退役 bun:sqlite 的同步终结子（`.all()` / `.get()` / `.run()`）时，`await` 会往外传播**。
  一个原本同步的模块级 `seedTask()` 内部一旦要 `await`，它自己要变 `async`、文件内**每个**调用点
  都要补 `await`、显式返回类型还要包成 `Promise<T>`（否则 TS1064
  “The return type of an async function must be the global Promise<T> type”）。
  只改终结子不补传播的话，`bun test` 可能照样绿（Promise 被当真值用），**tsc 才会红**。

- **在 PostgreSQL 上注入的 fixture DDL 必须在 `finally` 里删掉**（触发器 / 触发器函数 / 临时索引）。
  SQLite 每个用例拿的是一个**全新的内存库**，DDL 随库消失；PostgreSQL 的库是**整个测试文件共用的
  真库**，用例之间只清表数据、**不回滚 DDL**。留着的触发器会让之后每一个写那张表的用例全红。
  2026-09-13 实撞：`rfc120-deferred-dispatch` 的 RFC-333 故障触发器把同文件的
  「decision atomically stamps…」判据推红在 CI shard 5/8——**本地整文件跑是绿的**，因为
  **两个引擎的用例执行顺序不一样**：SQLite 侧按文件顺序（decision 在 fault 之前），
  PostgreSQL 侧实测 fault 先跑、decision 后跑，于是只有 PG 侧看得到污染。
  推论：**不要用「本地这个文件全绿」证明没有夹具污染**，凡是注入了 DDL 的用例一律 try/finally。
  另外 `DROP TRIGGER` 的语法两边不同——SQLite 触发器名是库级的（`DROP TRIGGER IF EXISTS <name>`），
  PostgreSQL 的挂在表上（`DROP TRIGGER IF EXISTS <name> ON <table>`），还要额外删掉触发器函数。

- **迁到双引擎之后，文件里残留的 bun:sqlite 同步终结子是一条静默的 PostgreSQL 竞态**，
  而且 **typecheck 与 SQLite 侧测试都抓不到**。`.run()` / `.all()` / `.get()` 在中立类型
  （`ProviderNeutralDatabase`）上都合法；SQLite 同步执行、语句顺序天然正确；PostgreSQL 上它们
  返回 promise，**没 await 就是发射后不管**，连接池里并发发出去、顺序不保证。
  2026-09-13 实撞：`rfc349-task-transaction-participants` 的夹具 `db.insert(users)…run()` /
  `db.insert(tasks)…run()` 一串没 await，PG 上 `task_collaborators` 先于 `tasks` 落库、外键冲突。
  **迁移一个文件时必须把它的同步终结子一并退役**，不能只换 `describe`。

- **`db.run(sql`…`)`（裸 SQL）与 `db.insert(…).values(…).run()`（构建器链）是同一类同步终结子**，
  退役时两种形状都要认。2026-09-13 实撞：`rfc248-repo-group-service` 用裸 SQL 循环插两行 `memories`
  再读条数——SQLite 上 2，PostgreSQL 上 **0**，因为裸 SQL 那条没被 await。

- **给双引擎测试做批量改写时，范围要按 provider 块划，而且别划反**。一个文件常同时装着
  `describeEachProvider` 块与**故意保留的单引擎 `describe`**；后者依赖 bun:sqlite 的同步语义
  （`rfc359-w16-task-lifecycle-write-sequence` 的判据名就叫「legacy companion **is synchronous**」），
  把里面的 hook 改成 `async` 会直接把它推红。但**不能**反过来只处理「provider 块之内」的代码：
  **模块级的 seed helper 不在任何块里，却会被 provider 用例调用**，那才是真正的漏网之鱼。
  正确口径：**只排除「没有被任何 provider 块重叠的顶层 plain `describe`」**，其余一律处理。

- **构造点写在循环体里意味着「每轮一个新库」，迁到 harness 时不能合**。
  `for (const defect of [...]) { const db = createInMemoryDb(...) }` 每轮都要干净库；
  collapse 到一个 `harness.db` 之后第二轮会看见第一轮的行。注意「同一函数作用域只建一次」这条
  常见判据**看不见循环**——循环体不是函数作用域。

- **给「形参写窄的 callee」排优先级时，先扣掉那些无论如何都不迁的调用方**。
  按「卡住多少个测试文件」的**原始计数**排序会把整个 sprint 花在解锁一批根本不打算迁的用例上：
  RFC-359 实测，排前四的 `resumeTask` / `retryNode` / `dbTxSync` / `cancelTask` 合计"卡住"53 个文件，
  **净解锁 0**——那些文件本来就被 `runTask` / topology / `$client` / `new Database(` 判成单引擎了。
  正确口径是先按「已被其它理由 sanction」过滤，再排序。

- **共享 `beforeAll` 外部套件 + 写死字面量 id 的 e2e，天然跑不了「同一用例体跑两遍」**。
  `describeEachProvider` 会把用例体在两个引擎上各跑一遍；如果夹具依赖一个进程级共享的
  system-mock（project / repository id 是写死字符串），第二遍会拿到 `already seeded` 500。
  同类还有**模块级 `mkdtempSync` 根 + 固定子目录名**：第二遍的 `git add -A` 在已提交的树上
  找不到改动，`git commit` 失败——而报出来的是一句与数据库毫无关系的 git 错误，很容易查错方向。
  要迁这类用例，得先让外部 id 与临时根**随用例唯一**。

- **`architecture/guard-manifest.json` 除 `rfc294-canonical-manifests` 那一条外，不由 census 重算**。
  census 只重新计算它自己那一条；其余条目是**手维护**的。所以当一个守卫从「只断言存在」变成
  「断言不存在」（或加/删了负 fixture），要**手改** manifest 里它的 `assertsAbsence` /
  `negativeFixture`，否则 `rfc317-guard-negative-fixture` 会以「账本 false vs 磁盘 true」红。
  改完**再跑一次 census**，让 `rfc294 N1a` 的内容寻址 provenance 重新对上。

- **给「只降不升」的账本做分类时，分类判据本身必须配负 fixture**。把总账切成「已裁决」与
  「真待办」两张名单之后，「两张不重不漏」这条判据在分类逻辑**被改坏时会全绿通过**——
  所有文件要么都落进待办、要么都被裁决，互斥与完备照样成立。必须另加一条把**伪造输入**
  喂给纯判据的 fixture（且一点真实语料都不碰），否则整套分类可以静默失效。

- **凡是「按文件内容分类」的守卫，判据都要跑在剥掉注释的 token 流上**（TS scanner + `skipTrivia`），
  不能裸文本扫。2026-09-14 实撞：RFC-359 的单引擎分类把 `rfc305-architecture-lock` 判成
  「用了裸驱动」，因为它的**注释里**写着 `db.$client`——而那段注释恰好就是在解释
  「裸文本扫描会撞上自己」。**分类判据的失效方向总是让数字变好看**（把真待办挪进「已裁决」），
  所以这类守卫宁可多花一次解析。token 用空格拼回之后，所有判据要写成容忍空白的形式
  （`new\s+Database\s*\(` 而不是 `new Database\(`）。

- **账本数字下降时，要把「真迁走的」与「判据补洞后归位的」分开写**。两者混在一个 delta 里，
  下一个人会把补洞读成迁移进度，进而高估剩余产能。

- **`describeEachProviderHttpApplication` 的选项是 describe 级的；要按用例换注入值走 `open()` 的覆盖**
  （`open({ config, runtimeDiagnosticTestDependencies, … })`）。真实文件里常见的形状是「大部分用例
  同一套装配、个别用例换一个注入」（`rfc135-runtimes-status`：25 条用默认探测超时，只有
  「挂死的二进制」那条要 2s）。**不要为那一条再建一个 harness**——那会在同一个库上把内建数据
  seed 两遍。重开同一个作用域的应用即可：库是本用例那一个，只有注入值不同。

- **要在装配前写进 config 的东西（协议默认路径这类），tmp 目录必须留在作用域之外**。
  app home 是 `open()` 现建的、用例结束时删掉；应用读的是 `open()` 那个 `configPath`，
  自建 app home 写的 config 会被整份绕开。桩二进制放自己的 tmp 目录，路径经
  `open({ config })` 喂进去。

- **`harness.db` / `harness.session` / `harness.capabilities` 都是惰性 getter：绝不能在 `describe`
  体里直接读**。describe 的函数体在**注册期**执行，那时 `beforeEach` 还没建库，getter 会抛
  `ProviderHarness 只能在 test 体内读取`。要么把读取挪进 `test` / `beforeEach`，要么写成
  `const db = () => harness.db`（调用时才读）。
  **最要命的是它本地可能是绿的**：抛不抛取决于同进程里前一个文件是否刚好把状态留成非空，
  单跑一个文件和在 CI 分片里跟几十个文件一起跑结果不一样。2026-09-13 实撞：本地 25 pass 全绿、
  CI 上 **4 个分片同时红**。已上守卫（`rfc359-w5-t19f` 里的「注册期读 harness」判据 + 负 fixture），
  再犯会在 push 门禁直接红。

- **`beforeAll` 里同样不能读 `harness.db`**——它跑在 harness 建库（`beforeEach`）**之前**，
  与「在 describe 体里读」是同一类错（见上一条）。典型场景：某个 `beforeAll` 只为**灌一次
  全局副作用**（比如把生产路由表灌进共享注册表），迁到作用域后要改成 `beforeEach`。

- **迁到 HTTP 作用域时，用例自己写的 `config.json` 会被整份绕开**。应用读的是 `open()`
  **现建**的那个 configPath；原来「自建 tmp 目录 → 写 config → 把路径塞给 `createApp`」的助手
  必须换成 `open({ config: {...} })`，否则测出来的永远是默认值（且**不会报错**，只是判据失真）。

- **CI 里一片 backend 分片「莫名 cancelled」= 它撞了 `timeout-minutes: 15` 的 job 预算**，
  不是有人取消。GitHub 把 job 超时报成 `cancelled`，聚合 job `CI required` 随之判红——
  而其余几十个作业全是 `success`，很容易被读成「玄学」。判断方法：看那一片的
  `started_at → completed_at` 是不是正好 15 分出头；再看它的日志末尾是不是**测试体已经跑完**
  （`N pass / 0 fail`）之后才出现 `The operation was canceled`——那说明超的是整个 job
  （装依赖 + 跑测 + 收尾），不是某条用例挂住。
  **处置照 `.github/workflows/ci.yml` 自己立的规矩：加 runner（多分片），不动预算、
  也不改单条用例的超时。** 2026-09-13 Ubuntu 因此从八片加到十二片；此前 macOS 同因从四片加到六片。
  经验值：最长的一片压到预算的 **~67%** 才有足够方差空间（88% 实测不够）。

- **改 CI 分片数，必须同步改两个把矩阵逐字钉死的守卫**：
  `packages/backend/tests/root-test-entrypoint.test.ts`（「CI matrices cover every declared test
  shard and supported OS」）与 `packages/backend/tests/rfc349-postgresql-hosted-evidence.test.ts`。
  它们**不是多余的**——前者的注释写明了理由：**只改 `--shard=N/M` 的分母、不改矩阵里的分子，
  CI 会绿着跑掉其中一片的用例**（例如 `[1,2,3]` 配 `/4`）。

- **重新分片会把「靠时序侥幸绿着」的竞态撞出来**。分片数一变，同一个 runner 上的文件组合和执行
  时序全变；此前恰好排在写入之后的读取，可能就排到前面去了。2026-09-13 实撞：Ubuntu 八片→十二片
  之后，`/api/auth/pats/audit` 的判据在 PG 上读到空列表——根因是 `server.ts` 中间件里
  `void ...tokenCallAudit.record(...)` 在 SQLite 上同步、在 PostgreSQL 上真异步。
  **诊断顺序**：先确认单文件跑是绿的、再确认它不是本次改动引入的，然后按「最终一致」重写判据
  **并把生产侧的保证差异单独立项**——不要顺手把 `void` 改成 `await` 了事，那是产品决策
  （给每个请求加一次写往返 vs.「审计永不拖垮业务调用」）。

- **一个测试文件在单引擎账本里有多个条目时，先分清它们归属哪个块**。常见形状是同一个文件里
  「**故意保留的原生 SQLite 对照块**」与「已迁的 `describeEachProvider` 块」并存
  （`workflows.test.ts` 的 `SQLite list compatibility` + `CRUD` 就是），**一半原生一半双引擎是设计**。
  盲目把整个文件包进作用域会把那个有意的对照删掉——那不是收敛，是丢覆盖。

- **把一个 `describe` 包进 provider 作用域之前，先扫它的整个子树里有没有 `describeEachProvider`**。
  有的话必须先把内层块**提到顶层**当兄弟——provider 块套 provider 块会开两套 harness
  （两个 PostgreSQL 库），内层用例会以 `… [postgresql] > application lifetime > … [postgresql]`
  这种双重身份全挂。提出来之后还要检查**它引用的助手是不是定义在外层 describe 体里**，
  是的话一并上提到模块级。

- **`void <promise>` 不接 `.catch` 在 SQLite 上看不出问题，在 PostgreSQL 上是进程级窗口**。
  bun:sqlite 的读写是同步的，`void somePersistence.foo()` 交出去时 promise 往往已经 settle；
  PostgreSQL 上同一条是真异步查询，库一关（服务停掉 / 测试拆台）它就以 `Connection closed` 拒绝，
  而没人接 → **无人处理的 rejection**。bun test 把它记成 `# Unhandled error between tests`：
  **全部用例 `0 fail`、进程照样退 1**，日志里翻不到任何 `(fail)` 行，很容易误判成「CI 抽风」。
  凡是 fire-and-forget 的 promise 一律显式 `.catch` 落一条 warn。
  （实例：`services/mcpRuntimeTest.ts` 的 `scheduleIdleTimer()`，CI run 34768029441 ubuntu 分片 2/12。）

- **CI 红了先看它到底是不是 `(fail)`**：`0 fail` 却退 1 的形态目前已知两类——上面那条无人处理的
  rejection，以及测试进程里抛在 `beforeAll` / 模块顶层的错误。直接 `grep " fail$"` 看到 0 就以为
  「重跑就好」是错的，要连 `##[error]` 与 `Unhandled` 一起搜。

- **要在两个引擎上构造「读到写之间被人插队」的 CAS 竞态**，两条都得做到：①竞争写走**同一笔事务的
  句柄**（另开连接在 PG 上会撞行锁把自己锁死）；②代理同时挂 `update` 与 `transaction`——SQLite 的
  `DatabaseSession` 把**客户端句柄**本身当事务用（显式 BEGIN IMMEDIATE），PostgreSQL 走驱动的
  `db.transaction(cb)`，只挂一个会在另一个引擎上静默不触发（PG 全过、其实没插进去）。
  插入点用被代理 builder 的 `then`（drizzle builder 是 PromiseLike，`await` 那一刻才发语句）。
  还有：**别把事务句柄传给 `databaseSessionFor`**——重入按**客户端**识别帧，传事务句柄会在开着的
  事务里再发一次 BEGIN。

- **一条测试「迁不动」，先怀疑它测的东西生产早就不用了**。RFC-359 里 `rfc172-dispatch-shard` 迁
  不动，是因为 `abandonSupersededMergeStates` 只收 SQLite 句柄；一 grep 才发现它**零生产调用方**，
  同语义的实现早已在 provider 中立的铸行程序里。`grep -rn <symbol> packages | grep -v node_modules`
  再剔掉注释与自身再导出，是个几秒钟就能做的判断，省下一整轮无谓的适配。

- **allowlist 里的条目会悄悄失效**：`rfc144-merge-state-blind-write-inventory` 曾钉着一个早已删除的
  文件，守卫照绿——因为它只在「有写点的文件」上比对计数，没写点的条目谁也不查。给这类棘轮加一条
  **逐条对齐整张表**的断言（每个 allowlist key 都必须被占用且计数吻合），退役文件留在表里当场红。

- **判据依赖「新行 id 比旧行大」时，两边的 id 必须出自同一个 monotonic 工厂**。本仓测试常用
  `monotonicFactory()` 保证 seed 顺序 = id 顺序，但生产代码（例如铸行程序 `buildNodeRunMintRecord`）
  用的是 `ulid` 包的**随机** ulid——同毫秒内它可能排在先前那些 monotonic id **之下**。于是
  `lt(id, 新行 id)` 这类谓词在快机器上随机失效：本地五连跑全绿，CI macOS 分片才红一次。
  处置是在调用生产铸行入口时**显式传 id**，取本文件的 monotonic 工厂。

- **故障注入触发器走 `tests/helpers/faultTrigger.ts`**（`installAbortTrigger` /
  `dropAbortTrigger`），别再手写 `db.run(sql\`CREATE TRIGGER …\`)`：①业务客户端在 PostgreSQL 上
**拒绝 DDL**（`postgresql-ddl-through-business-client`），要走 `harness.executeFixtureDdl`；
  ②两个引擎的 DDL 与 DROP 语法都不同；③**必须配 try/finally 删掉**——PG 的库是整份测试共用的真库，
  用例之间只清表不回滚 DDL。

- **「可选 + 同步」的端口是引擎分叉的温床**。RFC-359 实撞：
  `DigitalEmployeeExecutionParticipant.inspectHumanReview?(ref): State | null` ——同步意味着手里
  没有可同步查询的库的那一侧（PostgreSQL composition 全是端口、不带 db）**实现不了**它；可选意味着
  少实现一个方法**没有任何地方会红**。结果是同一个案子在 SQLite 上显示「等待人审」、在 PG 上显示
  「规划中」，用户可见、无声。给参与者加可选方法时问两句：**另一侧装得上吗？装不上会不会有人红？**
  没有第二个答案就别用 `?`，也别用同步签名。

- **判「某一侧 composition 少实现了一个方法」要靠装配锁**：写一条把两侧都构造出来、断言
  `typeof participant.method === 'function'` 的用例（其余依赖全给 `null as never`，反正不碰）。
  行为用例覆盖不到这种缺席——缺席的那一侧根本走不到行为断言。

- **「一个 test 里跑 N 个各自建库的场景」一律拆成 N 条 test**。双引擎 harness 每个用例给一个干净的
  库；硬要几个场景共用一个库，先撞主键（同前缀自增 id 重插），给 id 加场景号之后再撞**名字**的
  唯一键，越补越脏。拆开是一次性的、也更好读。

- **终结符批量转换器故意不碰数组回调**（`.map` / `.forEach` 里的 `.get()` / `.all()` / `.run()`）：
  把回调变 async 会静默改变契约。人来定：无写序依赖的 `.map` 改
  `await Promise.all(xs.map(async …))`（`Promise.all` 保序，断言不用动）；
  有写序依赖的 `forEach` 改 `for (const x of xs) { await … }`。

- **CAS 竞态的插队点要走生产自带的注入口**（例如取消的 `beforeStatusCas`；任务状态写点则是它在读与写之间等待的
  回收策略，见 `tests/helpers/taskStatusWriter.ts`），不要从外面包
  db 代理：统一事务原语不走 drizzle 的 `db.transaction`、SQLite 上事务句柄**就是 db 对象本身**，
  老的代理写法在新原语下**一次都不触发**——用例照样绿，却一个并发场景都没验。没有自带注入口时用
  `tests/helpers/competingWriter.ts`（同时挂 `update` 与 `transaction` 两条来路，插入点用 drizzle
  builder 的 `then`，所以竞争写可以是异步的）。

- **别把「机器有没有被别人占着」写进判据**。`rfc322` 那条「CPU-bound 语句 cpuMs 与 ms 同量级」
  写死 `cpuMs >= ms / 2`，在共享 CI runner 上实测 `ms=119 / cpuMs=45` 就红了——进程在那段窗口里
  被抢走了 74ms。这类判据要改成**相对**形态（同一次探针里 busy 的 CPU 占比 vs idle 的），
  负载会同时压低两者，两条曲线的距离与负载无关。**绝不以「重跑就过了」收场**：那等于把一条
  分辨不出真回归的判据留在网里。

- **测试被 CI 掐红时，先问「这条断言真的需要那段慢准备吗」，再考虑加时间**。
  `rfc210` 那条「没有 `.gitmodules` 时短路」为了断言真去 `git init/add/commit` 造了个仓，于是在
  共享 runner 上被时间掐红两次（5s → 补到 30s → 又在 30s 超时）。**继续加时间是错的方向**：
  被测的短路发生在 `existsSync('.gitmodules')` 上、根本走不到 git，所以**一个空目录就够了**——
  去掉那段准备之后它从 30 秒级变成毫秒级，而且断得**更强**（连仓都不存在照样返回 false，
  证明短路确实在任何 git 调用之前）。

## PostgreSQL 的 **generic plan** 会把「源码常量绑成参数」变成一次 10 倍回归，而所有 `EXPLAIN` 都看不见它（2026-09-14 实撞，CI 上 2.5ms → 24.8ms）

**现象**：`/api/workgroup-tasks/pending-count` 的 20 个采样里，前 4 个 2.2–2.7ms，**从第 5 个起
全部 23–29ms 并再不回落**：

```
2.66  2.16  2.29  2.50 | 24.86  26.81  29.35  24.32  23.86 … （run 34836852462）
```

**机制**：PostgreSQL 对一条 prepared statement 的**前 5 次**执行用 custom plan（知道实参、按真实
选择率规划），第 6 次起才可能换 generic plan（不知道实参、按默认选择率规划）。1 次 warmup + 4 个
采样 = 5 次执行，第 5 个采样正好是第 6 次执行——**那个台阶就是计划切换本身**。

**根因**是一行看着人畜无害的 drizzle：

```ts
sql`(SELECT 1 FROM ${tasks} WHERE ${tasks.workgroupId} >= ${''} LIMIT 1)` // 空串被编成 $1
```

那个 `''` 是**源码常量**，但 drizzle 把它编成绑定参数。generic plan 看不见它，于是把
`>= $1` 按默认选择率估成「命中很多行」，又看见 `LIMIT 1`，判定「顺序扫一下马上就能凑够一行」。
实际每行的 `workgroup_id` 都是 NULL，一行都凑不到，那一趟成了**读完整表**的 `Seq Scan`。
改成常量谓词 `IS NOT NULL` 即可（语义等价：text 列里任何非 NULL 值都 `>= ''`），
两份计划都回到 `Index Only Scan`；SQLite 侧 `EXPLAIN QUERY PLAN` 逐字不变。

**为什么此前的守卫一条都没报**：本仓的 `rfc359-w6-t26-postgresql-plan-audit` 对每条语句
`EXPLAIN (ANALYZE, BUFFERS)` **一次、而且带着实参**——量到的永远是 custom plan，也就是生产
只在头 5 次请求里用的那份。**带实参的 `EXPLAIN` 在结构上就看不见这个缺陷。**

**怎么量**：`EXPLAIN (GENERIC_PLAN) <带 $n 的 SQL>`（PostgreSQL 16+，**不许带实参**）。
只规划不执行，所以不吃语料规模、不吃机器负载。psql 里的等价做法是
`PREPARE` + 连跑 6 次 `EXECUTE`，第 6 次开始看到的就是 generic plan。

**判据不能只看形状**——会过度报警。PostgreSQL 只在 **generic 估算代价不高于 custom** 时才真的
换过去（`plan_cache_mode=auto`）。实测对照：

| 语句                 | custom 估算 | generic 估算 | PG 会换吗 | 真实后果               |
| -------------------- | ----------- | ------------ | --------- | ---------------------- |
| workgroup 探针       | 12.63       | **8.47**     | 会        | 全表扫，10 倍回归      |
| `/api/overview` 计数 | 8.62        | 458.58       | 不会      | 无（形状退化但吃不到） |

所以判据是**两条的合取**：generic plan 把索引扫换成顺序扫，**且**它自己估得不更贵。
这正是「估错了所以才被采纳」——只有这种才会真的伤到生产。守卫落在
`rfc359-w6-t26-postgresql-plan-audit.test.ts` 的「generic plan 不得比 custom plan 更差」。

**推论（写查询时记住）**：源码里的常量就写成 SQL 常量。`eq(col, '字面量')` /
`inArray(col, ['字面量', …])` 这类**看起来是数据、实际是代码**的值一旦被绑成参数，
generic plan 就少了一半信息。真正的运行时入参照旧走占位符——它们本来就该是参数。

**别用「P95 of 20」当判据去找这类问题**：`rounds: 20` 的 P95 等于**第 20 名样本、也就是最大值**。
同一份代码两次 CI 的 P95 差可以到 3.7ms，而真实的台阶是看**中位数**才认得出来
（PG 中位数 2.68 → 24.78）。定位这类回归看**按测量顺序排列的原始样本**，不看 P95。

## 给 PostgreSQL 灌完语料只 `ANALYZE` 不 `VACUUM`，量到的是**生产从不持续停留**的那个状态（2026-09-15 实测 3.0×）

**现象**：`/api/overview` 的计数在 CI 上**连续 5 个 run** 都是 PG 慢（中位数 6.0ms vs SQLite 3.2ms），
稳态、无台阶、无尖峰——不是噪声也不是计划切换，就是一直慢。

**根因不在 SQL 里**：PostgreSQL 的 **index-only scan 要成立，得靠 visibility map** 证明
「这一页全部可见」，而 VM 只由 **VACUUM** 维护。刚批量灌完的表 VM 是空的，index-only scan
不成立，planner 退回 `Bitmap Heap Scan`：

```
只 ANALYZE  : Bitmap Heap Scan     1.682ms   Heap Blocks: exact=345
VACUUM 之后 : Index Only Scan      0.557ms   Heap Fetches: 0     ← 3.0×
```

生产里 autovacuum 一直在跑、VM 常态是新的。**只 `ANALYZE` 等于拿 PG 一个它从不持续停留的瞬时
状态去比**——而对手 SQLite 没有 MVCC 可见性这回事，本来就拿得到最好的计划，于是被罚的只有 PG。

**⚠️ 先查 `Heap Fetches` 再下结论（2026-09-15 补，我自己就栽在这）**：上面这组数是**本机**
建完表**立刻**查出来的——autovacuum 还没来得及跑。**跑着 autovacuum 的真实部署（含 CI 的
`postgres:17` 服务容器）上，这个坑很可能根本不存在**：本仓 RFC-359 的性能语料实测就是
「加 VACUUM 之前**本来就**是 `Index Only Scan` + `Heap Fetches: 0`」，加了之后逐节点一模一样、
端点耗时一毫秒没动。我拿本机那 3.0× 去推断 CI，判错了一次根因（详见 plan §5ew 的撤回）。

所以顺序是：**先 `EXPLAIN (ANALYZE, BUFFERS)` 看 `Heap Fetches` 是不是已经是 0**，
是就别动；不是才轮到下面这条规矩。**本机构造出来的「状态」和本机测出来的「数字」一样不能外推。**

**规矩**：任何要给 PostgreSQL 灌语料再计时/再看计划的地方（基准、计划审计、容量实验），
装载后做一次 `VACUUM ANALYZE` 仍然值得——**但理由是「让被测状态由代码决定、不靠 autovacuum
的时序碰运气」，不是「它能修掉某个慢」**。

**但不要「为了公平」给 SQLite 也加 `VACUUM`**——判准是「**生产里这个引擎实际有什么**」，
不是「两边跑同样的命令」。SQLite 没有后台 vacuum、绝大多数部署也从不手工 `VACUUM`，
只 `ANALYZE` 本来就是它的生产状态。给它加上实测能再快约 8%，但那是**生产拿不到的收益**；
而且 `VACUUM` 在 SQLite 上要**整文件重写、另需约一倍空闲盘**，全量语料（1000 万行事件）
上很容易把盘掐着给的 CI job 撑爆。

**判据别用耗时**：要锁这件事就断言 `Heap Fetches: 0`（可见性本身，与机器负载无关），
不要断言毫秒数——同 `rfc359-w6-t26-postgresql-plan-audit` 其余判据的原则。

## 本地手动 `bun test a.test.ts b.test.ts` **不带 `--isolate`**，模块单例会跨文件泄漏（CI 不会，2026-09-15 被我自己坑了一次）

**现象**：本地跑
`bun test rfc359-t19h-postgresql-upgrade.integration.test.ts rfc359-t19h-generation-upgrade.test.ts`，
第二个文件的 **SQLite** 查询报

```
SQLiteError: no such table: agent_workflow.workflows
  at exportWorkflows (platform/persistence/portableApplicationAssets.ts:151)
```

`agent_workflow.` 是 **PostgreSQL 的 schema 前缀**跑到 SQLite 查询上了。两个文件**单独跑都绿**，
换一对文件也绿，只有这一对红。

**机制**：`db/providerSchema.ts` 的 `activeProvider` 是**模块级变量**，
而 `createPostgresqlDatabaseClient`（`postgresqlDatabaseClient.ts:380`）会
`selectDatabaseSchemaProvider('postgresql')` 并**丢掉返回的还原函数**——这在生产里是对的
（那个函数的头注写着「Set once during provider bootstrap；disposer 只给隔离单测用」），
但在**一个进程里连跑多个测试文件**时，前一个文件建过 PG 客户端，后一个文件就继承了那个全局。

注意被牵连的那个集成测试**自己是守规矩的**（`try/finally` + `restoreProvider()`）——
漏的是**客户端内部**那次，发生在它自己那次之后，还原函数被丢掉。所以「谁没写 finally」这个
方向查不出来。

**为什么 CI 不会红**：CI 与 `bun run test` 都带 **`--isolate`**
（`package.json` 的 `test:backend:serial` / `packages/backend/package.json` 的 `test`、
以及 `.github/workflows/ci.yml:228`；ci.yml:197 的注释就写着
「--isolate prevents coverage-mode module singletons from leaking across …」）。
`--isolate` 给每个文件一份全新的模块注册表，`activeProvider` 随之每文件复位。

**规矩**：本地一次跑**多个**测试文件时加上 `--isolate`，否则你量到的可能是**上一个文件的全局
状态**，而不是被测代码。一次只跑一个文件时无所谓。
**别拿这种红去改生产代码**——我第一次判断它是「会随分片变化红 CI 的真 bug」，
查了 `ci.yml` 才发现 CI 本来就免疫，差点为一个不存在的问题去动认证/持久化热路径。

## 重用例吃 bun 的默认 **5s** 就是在和 runner 赛跑——本机 2s 的活在 macOS 分片上能跑到 7.3s（2026-09-15 推红一次）

**现象**：`rfc311-events-archive-scale` 的
`global cap also archives via range deletes without parameter blowups` 在 macOS shard 4/6 红：

```
(fail) … [sqlite] > global cap also archives … [7355.31ms]
  ^ this test timed out after 5000ms.
```

**它与那一提的改动毫无关系**——那提只删了一个全仓零引用的函数，而这个文件对被删符号零引用。
本机（空载 + `--isolate`）同一条 ~2s，整文件 11 格 8.9s。也就是说它一直只有 **2.5 倍余量**，
共享 runner 上 3–4 倍的放慢是常态，输掉只是时间问题。

**关键是别只修红的那一条。** 同文件更重的一条（插 **40k** 行 vs 这条 36k）只是这次没输掉
同一场竞速，下一次同样会红——而且会红在另一个与改动无关的提交上，让那个人先花时间排除自己。
所以按工作量给**两条**都加显式预算（`HEAVY_BACKLOG_TIMEOUT_MS = 30_000`），并在常量上方写清
实测值与由来。

**判据一点没放松**：超时仍然会失败，变的只是预算与它实际要做的事相称——
同 `docs/dev-gotchas.md` 里「`beforeAll` / `afterAll` 里做真 I/O 必须显式给超时」那条同一个道理，
只是这次落在 `test()` 上。**写重用例时顺手给预算，别等它在别人的提交上红。**

## 合一两个 provider 实现前先**数清差异的条数与方向**——未必只有一条，也未必同向（RFC-359 AC-10 实测，2026-09-15）

账本 / 守卫记的通常是**分派点**（`provider === 'sqlite' ? A : B`），但分派存在的理由是
「A 和 B 不同」。动手前要把 A 与 B 逐方法对一遍，把差异列成表。RFC-359 实测那次：
账面是 1 个分派（2 处等值比较），逐方法对下来是 **4 条差异**，而且**方向相反**——
两条让 SQLite 更弱（写回行数不校验、漏传 `now` 导致同一行里两个时钟），
一条让 PostgreSQL 更弱（手抄的事务内联版漏了归属闸），还有一条无优劣但必须一致（写入次序）。

如果只按「哪个引擎是参考实现」一刀切，无论切哪边都会**把另一边弱的那条扶正、把强的那条弄弱**。
正确姿势是**逐条定方向、各自取强的一侧**，然后差异归零、分派自然消失。

两条推论：

- **「差异只有一条」是要验证的假设，不是可以省掉的步骤。** 源码注释里写的那条
  （「这条历来走宽判据」）往往只是**当时那个人注意到的**那一条。
- **手抄件会悄悄漂移。** 那份漏了归属闸的内联版，最初多半是照着共享原语抄的；
  抄完之后共享原语加了闸，手抄件没跟上。发现「一份共享实现 + 一份内联同义实现」时，
  默认假设是**内联那份已经漂了**，逐行对一遍再决定留谁——通常是删手抄件。

### 顺带：账面清零 ≠ 形状消失，守卫会替你咬住

上面那次收敛的第一版把两个入口留成了薄别名（函数体逐字相同、只有形参类型不同），
分派确实没了、账本确实清零了，但 `rfc359-w5-identical-provider-twins` 当场红，
并直接给出处方：「把形参放宽到 `ProviderNeutralDatabase`、收成一份」。
**写这类合一时预期会连红两三条架构守卫，那是它们在干活**——
逐条按守卫给的处方改，别急着调门槛；门槛只在确认是真收敛之后往下调，并在注释里记实测值。

## 爆炸半径要算上「把源码当**文本**读」的守卫，且守卫不按目录归类（2026-09-15 同一次改动连撞两条）

改完一个符号、按「谁 import 它」推导爆炸半径、跑完 68 个文件全绿——然后 CI 红两格。
两条漏网守卫是**两种不同的漏法**，都值得记：

**一、它不 import 任何符号，它读文件内容。**
`rfc359-w29-unstarted-application-composition` 用 `readBackend('src/server.ts')` 取源码、
对装配体算 SHA-256，用来区分「装配图变了」与「只是改了名字」。一次纯改名（
`createSqliteTaskExecutionPersistence` → `createTaskExecutionPersistence`）不改变任何行为，
却必然改变文本摘要。这类守卫在 `grep -l "<符号名>"` 里**根本不会出现**。

推导半径时除了「谁 import 我改的符号」，还要加一条按**文件路径**的检索：

```
git diff --name-only HEAD -- packages/backend/src | sed 's|^packages/backend/||' \
  | while read -r p; do grep -rln -- "${p#src/}" packages/backend/tests/; done | sort -u
```

命中的通常是摘要 / 文本断言 / 账本类守卫。重钉摘要前先确认**同一条测试里的结构断言**
（例如 `expect(restored.statements).toHaveLength(160)`）还是绿的——那正是它用来把
「改名」和「改图」分开的那半条判据；结构断言也红就不是重钉，是真的改了装配。

**二、`tests/architecture/` 不是「架构守卫」的全集。**
同一次改动的另一格红来自 `tests/rfc349-provider-completeness.test.ts`——它是不折不扣的
架构账本（provider fork 数 + 围栏形状），但住在 `tests/` 根下。我本地跑了整个
`tests/architecture/` 目录就以为「架构面都过了」，其实漏了它。
**守卫按目录分布，不按目录分类**；要覆盖这一类，按**判据关键词**检索而不是按目录：
`grep -rln "LEDGER\|DEBT\|baseline\|toBeGreaterThanOrEqual" packages/backend/tests/`。

**顺带一条账本自身的判据**：fork 数归零时，**围栏声明要跟着删**。
上面那条账本同时记 `forks` 与 `fence`，fork 清零却留着 `fence: 'fenced-dispatch'`，
守卫就会去找一个已经不存在的 `unhandledDatabaseProvider(...)` never 汇，红在
「声明了围栏却没有围栏」上——而此刻正确的状态恰恰是两者都没有。

## 验证跑的时候别改源码——改了那一跑的结果就作废了（2026-09-15 实撞）

后台起了一个 70+ 文件的双引擎验证跑（4 分钟），等它的时候顺手把下一处收敛也改了。
跑完红四格，其中三格是**我自己在跑到一半时改出来的**——bun 是边跑边读文件的，
那一跑看到的是一棵**跑到一半被改过的树**，红哪些、绿哪些都无法归因。

这和共享工作树上跑 `gate:local` 红了无法归因（本文件上面那条）是同一个病，只是这次
并发的另一方是我自己。规矩一样：

- **一次验证跑对应一个确定的树状态。** 起跑之后到出结果之间，源码和测试都不要动。
- 等待期间想干活，只能挑**不在测试语料里**的：写 `design/**` / `docs/**` / commit message、
  读代码、查 CI。`architecture/*.json` **不算**安全——有守卫会读它。
- 真的必须改，就先把跑停掉（`TaskStop`），改完重跑，别让两件事叠在一起。

顺带一条 harness 用法：把 `wc -l` 之类的前置命令和 `bun test` 放进同一个后台调用，
再用「输出文件非空」当完成信号会**提前触发**——前置命令的那一行立刻就把文件写非空了。
等的是测试结果就等测试结果的形状（`until grep -q "^Ran " "$F"`），别等「有没有输出」。

## `allowGrowth` 是**一次性**的：下一个 commit 不涨就必须删——**纯文档提交也算那个 commit**（2026-09-15 实撞）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`architecture/ledger-baselines.json` 的 `allowGrowth` 由 `rfc317-ledger-highwater` 的两条判据夹住：

- 「基线比上一个 commit 高、又没声明 allowGrowth」→ 红（挡住悄悄涨）；
- 「声明了 allowGrowth，但**这个 commit 没涨**」→ 也红（`allowGrowth 无过期条目`，挡住长期挂着）。

所以它的生命周期恰好是**一个 commit**：涨的那一笔里声明，**紧接着的下一笔里删掉**。

实撞的形态是：AC 收尾那一笔正当地声明了 allowGrowth（新增一个导出符号），CI 绿；
**下一笔是纯文档提交**（只动 `STATE.md` / `design/**`），我只跑了读 STATE.md 的那条测试就推了，
于是 allowGrowth 在一个「没涨」的 commit 上过期，**主干红在一个没碰任何源码的提交上**。

两条可操作的结论：

1. **只要上一笔声明过 allowGrowth，下一笔无论改了什么都要删它**——把「删 allowGrowth」当成
   声明它时就欠下的、下一笔必还的债。
2. **纯文档提交不等于不用跑架构守卫。** `docs/**` / `design/**` / `STATE.md` 确实在
   prettier / CI-format 的范围外，但 `rfc317-ledger-highwater` 判的是**commit 之间的基线差**，
   与这一笔改了什么文件无关。推之前那条 `bun test packages/backend/tests/architecture/`
   省不得——它 60 秒，比推红主干便宜得多。

## 「job 根本没跑起来」和「job 跑了并失败」要分开——前者重跑是**取证**，不是「重跑就过了」（2026-09-15 实撞）

推了一笔**只改注释和 markdown** 的提交，CI 报 `Playwright e2e (macos-latest shard 1/3)` 失败。
通知里它和真失败长得一模一样，但它的指纹完全不同：

```
gh api repos/<o>/<r>/actions/runs/<run>/jobs --jq '.jobs[]|select(.name=="<job>")|.steps'
  ⇒ []                                   # 一个 step 都没有
gh api repos/<o>/<r>/actions/jobs/<job>/logs
  ⇒ <Error><Code>BlobNotFound</Code>     # 没有日志，不是日志没抓到，是压根没产生
gh api repos/<o>/<r>/check-runs/<job>/annotations --jq '.[].message'
  ⇒ The job was not started because it repeatedly failed to be acquired (5 attempts).
```

**annotation 那句话是判据**：GitHub 五次都没申请到 runner，这个 job **从未执行**。

### 为什么这不违反「绝不允许『重跑就过了』」

本仓那条硬规则针对的是「**跑了、红了、重跑变绿**」——那种情况下红是真信号，重跑只是把它藏起来。
而这里 job **没有跑过**，所以：

- 重跑**不是**在赌第二次运气，是去**取一次从来没取到的证**；
- 反过来，若不重跑就把它当红，你会去排查一个**不存在的 bug**（我就差点去追一个只改了注释的提交）。

**先分类再动作**：拿到红先问「它跑了吗」。三个信号任一成立就是「没跑起来」——
`steps` 为空、日志 `BlobNotFound`、annotation 写 `failed to be acquired`。
三个都不成立才是真失败，那时按本文件其它条目归因，**不许重跑**。

### 操作细节

**macOS 端到端（工作流 `e2e-macos`）平时不重跑。** 它只用一个判据：**红的运行里，macOS 作业的步骤数为 0**，就记为“缺证据”，不看作业的结论；只登记，由下一次推送自动补跑。
- 绿的运行里被跳过（`skipped`）的 macOS 作业步骤数也是 0，那是 `decide` 判断不用跑，不是缺证据，不用登记。`decide` 自己失败时 macOS 作业同样显示跳过，但运行是红的：算缺证据，`decide` 为什么失败另行归因。
- 上面另外两个信号（日志 `BlobNotFound`、annotation 的那句话）不是它的判据。跑起来之后超时的作业也可能没有日志，那是真红；annotation 只用来看清为什么没跑起来。

只有 RFC 收口或发版缺这份证据时才补跑，用 `gh workflow run e2e-macos.yml --ref main`（`CLAUDE.md` 文首第 4 条的值守规则，RFC-742）。
规则里的“非文档文件”，指分类器不当作纯文档的文件，后缀是 `.md` 不等于文档：`e2e/README.md` 与 `docs/crewstation-automation.md` 都算非文档文件，改了就要跑 macOS。
收口前要核对的是 RFC 最后一个改了这类文件的提交；拿不准一个路径算不算，用 `classifyChangedPaths([路径])`（`scripts/ci/classify-ci-changes.ts`）看 `mode` 是不是 `docs-only`。
`bun scripts/ci/macos-e2e.ts evidence <提交>` 自己用同一个分类器判断通过的那次运行与这个提交之间有没有影响端到端的改动，不用人去比；给它哪个提交仍由人定。
下面的重跑办法用于其他作业。

`gh run rerun <run-id> --failed` 在**整个 run 还没结束时会被拒**
（`cannot be rerun; This workflow is already running`）——同一 OS 的其它分片可能还在跑。
先等 run 终态，再重跑失败 job：

```
until [ "$(gh api repos/<o>/<r>/actions/runs/<id> --jq .status)" = completed ]; do sleep 30; done
gh run rerun <id> --failed
```

判绿时注意：重跑后**该看这个 run 的最新终态**，而不是最初那次的 conclusion。

**实撞收尾（同日）**：重跑后那个 job `success`，而且 `steps` 长度从 **0 变成 17**——
这就是「第一次根本没执行」最干净的反证。**归档时把 steps 数一起记下来**：
它把「没跑起来」和「跑了但失败」分得比任何日志都清楚。

**它不是稀有事件**：同一天连着两笔纯文档提交各中一次，先 macOS `shard 1/3`、
后 Windows `shard 1/4`，三信号完全一致。所以**把 steps 数直接做进你的 CI 盯绿脚本**，
别等出事再去查：

```
--jq '[.jobs[]|select(.conclusion=="failure")|"\(.name)[steps=\(.steps|length)]"]'
```

`[steps=0]` 一眼就能和真失败分开——第二次就是靠这个立刻认出来的，没再花时间翻日志。
顺带一个旁证：同 run 里正常执行的兄弟分片 `steps` 是 15，没跑起来那个是 0。

## 单引擎测试迁双引擎：先问「判据依赖哪个引擎的**执行模型**」，再谈换 harness（RFC-359 AC-6 实撞，2026-09-15）

把 `describe` 换成 `describeEachProvider`、库取 `harness.db`——大多数迁移到此为止。
但有一类测试换完会**静默变成假绿**：它的判据本身依赖某个引擎的执行模型。

实撞的是 `rfc097-task-status-cas.test.ts` 的 CAS 竞态用例。它靠一个 db 代理，在
`transaction` / `run` 被调用的瞬间**同步**插入竞争写者，好让 helper 的
`WHERE status = from` 必然 miss。文件头注释把前提写得很清楚：
「bun:sqlite 全同步（`.run()` 立即落库），时序 100% 确定」。

这个前提**只对 SQLite 成立**。PostgreSQL 驱动是异步的，同一个代理会在竞争写者**还在飞**时就
放行事务：CAS 照常命中、helper 照常成功、用例**照常变绿**——竞态根本没发生，判据退化成
「没有并发」，而且你从绿色里看不出来。

**判据：迁移前先问一句「这条用例的预言力，依赖的是被测代码，还是某个引擎的执行模型？」**
依赖执行模型的典型信号——同步落库、`.get()` 立即返回、代理拦同步调用、`sleep(10)` 之后断言。

**正解是找一个「两个引擎都被 await」的注入点**，而不是把判据降级。这次用的是 helper 自己就有的
`await args.beforeCas?.()`（在 SELECT + 双闸校验之后、CAS 事务之前），代理整个删掉。
生产侧没有这种点时，先看它**在那个窗口里本来就等着哪个依赖**：RFC-733 删掉带 `beforeCas` 的旧写点后，同一组用例改从
生产写点注入的回收策略里插队（写点读完行、写 CAS 之前等它），生产不必为测试开口子。真的一个都没有，再去生产侧开一个，
也别把断言改松。

**最后一定要做变异验证**：把那个注入点在生产里注释掉重跑。当时删掉 `await args.beforeCas?.()`
⇒ **两个引擎共 4 格红**（sqlite/postgresql × 旧写点的两个入口）。
只有这一步能证明「新造法在**两个引擎上**都真的咬」，而不是靠 SQLite 那半边撑着。

### 本地「大半径一次跑完」有上限：342 个文件塞进一个 `bun test` 进程，会自己造出 55 个假红

2026-09-15 实撞。改动落在 `workflowFromPersistenceRow` 这类**每次工作流读取都会过**的函数上，
于是按「谁引用了这些符号 / 路径」算出 342 个文件的半径，一条 `bun test <342 个文件>` 跑完，
**4085 pass / 56 fail**。

56 条里 **55 条是假红**：`task-start-git-identity`（8）/ `rfc107-url-upload-multipart`（13）/
`rfc122-clarify-directive-dispatch`（10）/ `tasks-multipart`（20）/ `start-task-url`（4）
——**每个文件单独跑都是满绿**，加起来正好 55，和大跑的失败数逐条对得上。
剩下 1 条是真红（见下条）。

原因是这些都是**重量级集成用例**：spawn runtime 子进程、建临时 HOME、做真 git 操作、
抢同一批端口与临时目录。CI 跑的是 `bun test --isolate --randomize --shard=N/M`，
`--isolate` 每个文件一个干净进程、分片又把它们分散到不同 runner 上，所以 CI 上不会这样。

**处置**：

- 半径大到几百个文件时**别用单进程一条命令**。要么 `--isolate`（慢但对），
  要么按 CI 的形状分片，要么**把半径收窄到真正会被改动影响的那几十个文件**
  （纯 rename / 纯抽取不改行为的部分不用进半径，只有**行为真的变了**的那一处才要）。
- 大跑红了，**先逐文件单独复跑**再下结论。单独跑绿 + 失败条数逐条对得上 ⇒ 是共存干扰（co-residency）。
  这不违反「不许重跑就过了」：那条禁的是**没有假设、指望概率**的重跑；这里的假设是具体的
  （「只在 342 文件共进程时红」），单独跑正是**证伪这个假设的实验**，而且数字要能对上账。

### 改了 `services/*` facade 的**导入符号**，会踩到一条不在 `tests/architecture/` 里的账本

同日同一笔改动的**真红**：`packages/backend/tests/rfc345-resource-acl-facade-retirement.test.ts`
逐条记着「哪个 facade → 哪个消费者、导入了**哪些符号**」。把
`taskExecutionAdapter.ts` 的 `getAgentById` 换成 `exposedFrontmatterExtra`、
`getWorkflow + migrateDefinitionToLatest` 换成 `decodeStoredWorkflowDefinition` 之后，
两条边的 `importedSymbols` 与账本不符，当场红。

它**不在 `tests/architecture/` 下**，所以跑一遍架构守卫套件看不见它——这和之前
`rfc349-provider-completeness` 那次是同一个坑的不同实例：**「读源码文本的账本」散落在
`tests/` 里，不全在 `tests/architecture/`**。

**处置**：改任何 `services/*` facade 的导入符号后，除了架构守卫，还要
`grep -rln "<你改的符号>" packages/backend/tests` 扫一遍，把命中的文件都跑掉。

### 「读源码文本的账本」还有一类**连符号名都没有**：钉住函数体 SHA-256 的摘要守卫

2026-09-15 第三次踩同一个坑的**不同子类**，值得单列。前两次的处方是
「改完 `grep -rln "<你改的符号>" packages/backend/tests`」——这次那个 grep **扫不出来**，
因为摘要守卫里一个符号名都没有，它只有一串十六进制：

    expect(digest(restored, pg)).toBe('ffd9bf70741e36…')   // composePostgresqlApplication 的 daemon 段

三次改名（`createPostgresqlExecutionContractResourceAdapter` →
`createExecutionContractResourceAdapter` 等）把那个函数体的文本改了，摘要跟着变，
本地半径、架构守卫全绿，**CI 的 backend shard 8/12 红**。

**正确的扫法是按「谁把我改的文件当文本读」找，不是按符号名找**：

    cd packages/backend/tests
    for f in $(grep -rl "readFileSync\|readFile(" . | grep '\.test\.ts$'); do
      grep -qE "<你改的源文件名1>|<源文件名2>|…" "$f" && echo "$f"
    done

一次改动实测扫出 115 个文件（`server.ts` / `cli/start.ts` 这种被到处 import 的尤其多）。

**摘要守卫红了不等于出了 bug**：这类守卫通常**成对**——一条钉语句条数
（`expect(restored.statements).toHaveLength(160)`），一条钉摘要。
条数没红、只有摘要红 ⇒ 装配图没变，只是被调用者改了名字 ⇒ 更新摘要并在旁边
**写清这一次改的是什么名字**（该文件里已经积了七八条这样的注释，正是这么用的）。
两条一起红才说明装配图真的变了，那时才要停下来查。

### `git commit --amend` 会把 census 的 provenance SHA 变成**孤儿**，两条守卫当场红

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

2026-09-15 实撞。顺序是这样的：

1. `bun run scripts/architecture-census.ts --write --snapshot-sha HEAD` —— 它把
   `architecture/*.json` 的 `provenance.currentSnapshotSha` 钉成**当时的 HEAD**；
2. 发现漏了一个修复，`git commit --amend` 把那个 commit 换成了新 SHA；
3. 推上去 —— 提交里的账本指着一个**已经不在历史上**的 SHA。

CI 两格红，同一个根因：

- `rfc294-canonical-manifests`：`merge-base --is-ancestor <currentSnapshotSha> HEAD` 失败；
- 另一条的报错更直白：「账本记了当前历史走不到的 SHA（典型成因：记了 rebase 前的本地提交）」。

**本地看不出来**：amend 之后我又跑了一次 census，本地文件已经指向新 SHA、架构守卫全绿；
**红的是提交里的那份**。本地绿与提交内容不一致，正是这类事故最难自查的地方。

**处置（二选一）**：

- amend 之后**必须重跑一次 census 并把结果一起 amend 进去**（`--amend` 两次）；
- 或者干脆**不要 amend 带 census 产物的提交**，补一笔新 commit。

顺带：`gh api` 的 `{owner}/{repo}` 占位在 `$(...)` 里取到多行结果时会拼出带换行的 URL
（`net/url: invalid control character in URL`）——`gh run list --json databaseId` 在同一
SHA 有多个 workflow 时会返回多行，取 run id 要加 `select(.workflowName=="CI")` 再 `head -1`。

### 半径因内存被 kill 时，**分片重跑，不要缩名单**——我缩掉的正好是刚写过 gotcha 的那一类

2026-09-15，同一晚第二次被同一个摘要守卫咬。经过：

1. 按「谁把我改的文件当文本读」算出 200 个文件的半径（这是**对的**算法，见上一条）；
2. `bun test --isolate` 跑到一半被系统以内存不足 kill；
3. 我把名单从 200 缩到 43（只留「直接消费被改符号」的），跑绿就推了；
4. CI 两格红——**`rfc359-w29-unstarted-application-composition` 不在那 43 个里**，
   而它正是上一条 gotcha 讲的「钉函数体 SHA-256 的摘要守卫」。

缩名单时我用的判据是「谁 import 了被改的符号」，而摘要守卫**一个符号都不 import**，
于是它第一个被筛掉。**同一个盲点，第二次踩。**

**处置**：`--isolate` 半径被 kill 时**分片重跑**，别缩名单：

    split -n l/4 radius.txt part-       # 或 awk 'NR%4==<i>'
    for p in part-*; do bun test --isolate $(cat $p | tr '\n' ' ') || break; done

RFC-391 后，守护进程应用与会话分别在 `bootstrap/daemonApplication.ts`、`bootstrap/daemonSession.ts`，provider 差异在 `bootstrap/daemonSessionAdapters.ts`；RFC-392 后 HTTP owner 位于 `bootstrap/daemonHttpComposition.ts`，开发用途根位于 `bootstrap/developmentPurposeRoot.ts`，中立挂载表与请求管线在 `bootstrap/httpRoutes.ts`、`bootstrap/httpApplication.ts`（RFC-734 前是 `server.ts`）。旧 W29 摘要守卫已退役。改动接线时应覆盖 RFC-379/380/390/391/392 结构锁、RFC-370 根绑定测试与双引擎行为用例，不能只按符号 import 缩小范围。先完成全部开发与用例，再集中验证。

### 批量改符号名要**带词边界**：`composePostgresqlDigitalEmployee` 是 `…DigitalEmployeeExecution` 的前缀

2026-09-16 实撞。退役一个转交式别名时做全仓 `s.replace(alias, target)`，而

    composePostgresqlDigitalEmployee            ← 要改的
    composePostgresqlDigitalEmployeeExecution   ← **另一个东西**，恰好以它开头

于是后者被一起改名，撞上同文件里已存在的 `composeDigitalEmployeeExecution`，
`Cannot redeclare exported variable` + `Duplicate function implementation`，
连带把**账本里那一行的文本**也改坏（账本记的是符号名，所以它也在替换范围里）。

**处置**：批量改名一律用词边界正则，别用裸 `str.replace`：

    re.sub(rf'\b{re.escape(alias)}\b', target, s)

并且改完立刻 `grep -rn "<target>\b" | grep -v "<已知合法用法>"` 扫一眼有没有多改。
这次是 typecheck 当场咬住才没漏出去——**但账本那一行 typecheck 看不见**，
是 `rfc359-w5-same-file-provider-pairs` 的逐条相等判据把它揪出来的。

### `scripts/rfc359-p0-mutations.ts` 在本机（macOS）**跑不出真结论**：`current-before` 必红

2026-09-16 实撞。这个 P0 变异守卫按**测试名**比对每个阶段的通过集，而它是从 bun 的
`(pass) …` 逐条输出里解析名字的。**本机 bun 不打那些行**（只打末尾的 `26 pass`），
于是 `actualPasses` 恒为 0 → 第一个阶段 `current-before` 就判「passing test names differ」，
整个 harness 停在那里。`CI=true` / `GITHUB_ACTIONS=true` 都不改变这一点（试过）。

CI 上（Linux）同一份代码 `actualPasses=26`，`current-before` / `current-after` 都 valid。

**处置**：本机不要指望跑通整个 harness。要验证某一个变异是否还咬得住，**单独跑那一个**：

    RFC359_P0_MUTATION=p0-8-command-omission bun test <被咬的测试文件> \
      --preload ./packages/backend/tests/fixtures/rfc359-p0-mutations.ts

看它抛出的错误与函数名是不是 `scripts/rfc359-p0-mutations.ts` 里为该阶段登记的那几条正则。
整体结论仍以 CI 的 `Backend tests (real PostgreSQL)` 那一格为准。

**2026-11-06 更正**：bun 1.4.3 起本机会逐条打 `(pass) …`，RFC-457～461 的集中验证里两引擎的整个 harness 都在本机跑通（17 个阶段）。
仍要防的是负载：PostgreSQL 半边的 `current-before` 跑的是一批默认 5 秒时限的用例，负载一高就撞超时、harness 以 SIGTERM（exit 143）
收场，后面的变异阶段一个都不跑。开跑前等负载降下来只防住一半——**开跑后自己也别再起重负载**（RFC-461 实撞：负载门放行的同一分钟
起了三路 SQLite 复跑，负载冲到 148，整轮作废重跑）。

**2026-12-11 再更正（决定因素是环境变量，不是 bun 版本）**：bun 见到 `CLAUDECODE=1` 就只打末尾的汇总行，`(pass) …` 逐条输出一行都不打；Claude Code 的 shell
都带这个变量（另有 `CLAUDE_CODE_ENTRYPOINT`）。bun 1.4.3 实测：同一个两条用例的文件，照原样跑只有 `2 pass`，`env -u CLAUDECODE bun test …` 就恢复逐条的 `(pass)`。
9-16 与 11-06 两次结论相反，多半就是两次的 shell 一个带这个变量、一个不带。`.github/scripts/release-upgrade.ts:174-175` 给子进程删掉这两个变量也是这个原因。
**处置**：本机跑这个 harness（以及任何按 `(pass)` 行解析测试名的脚本）一律 `env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT bun scripts/rfc359-p0-mutations.ts --providers sqlite …`；
RFC-693 的集中验证这样在本机跑通了 SQLite 半边的 16 个阶段。

**这类守卫对「合一」特别敏感**：它用 `source.split(snippet).length !== N` 钉住注入点**个数**。
合掉一对孪生工厂，注入点就从 2 变 1，守卫报 `mutation sites drifted`——
**那不是变异失效，是被建模的那处历史回归现在只有一个边界可复现**。
改 N 的同时要把「为什么从两处变一处」写在旁边，否则下一个人无从判断这次改 N 是不是在放水。

## 双引擎对拍的夹具用**裸 INSERT** 播种时，SQLite 那 9 个兜底触发器会替它撒谎（2026-09-17 实撞）

`db/migrations/` 里有 **9 个 `CREATE TRIGGER`**，`db/postgresql-migrations/` 里 **0 个**。
其中三个是**兜底回填**触发器，专门给「不走生产工厂的直写 SQL」补列：

- `rfc328_tasks_lineage_after_insert` —— 补 `execution_lineage_id` / `lineage_slot_path_json`
  （迁移 0210 的注释自陈："Defense for direct SQL/test/task-migration writers that do not
  use the production factories."）；
- `rfc328_node_runs_lineage_after_insert` —— node_runs 那一套同理；
- `trg_tasks_launch_origin_inherit_child` —— 子任务补 `launch_origin`。

**后果**：一条 `describeEachProvider` 的对拍，如果夹具用 `db.insert(tasks).values({…})`
播种父行而**漏了这几列**，两个 lane 的**起点就已经不一样**了——SQLite 侧触发器按
`workflow_version` 把 `lineage_slot_path_json` 补成 `[{…,"workflowRevision":1}]`，
PostgreSQL 侧留 NULL、被 `parseLineage` 兜底成 `workflowRevision: null`。
于是子任务继承到的根槽两侧不同，对拍报出一处**看起来像行为差、实际是夹具差**的红。

实撞：`rfc359-w8-child-launch-conformance` 加行级比对的第一跑，
`lineageSlotPathJson` / `slotPathJson` 两格同时不一致。追到底是 seed 没写那一列。

**判据**：写双引擎对拍的夹具时，凡是生产写入方**显式写**的列，夹具也要显式写。
哪些列是「生产显式写」有现成的账本——`rfc359-w7-task-insert-lineage-completeness`
逐站点锁着 `insert(tasks)` 的三列（`executionLineageId` / `lineageSlotPathJson` /
`launchOrigin`）。**把它当夹具的必填清单读**，别等对拍红了再追。

反过来也成立：对拍红在这类列上时，先问「这一列夹具写了没有」，再问「实现是不是真的不一样」。
两者的区别是**改夹具**还是**改实现**，判错了就会去改一份本来是对的实现。

## 「两侧都做了」不等于「两侧做得一样」：正向对照要比**行**，不是比「存在」（2026-09-17）

`rfc359-w8-child-launch-conformance` 的正向对照原本只有一句
`expect(await childExists(harness.db)).toBe(true)`——两侧都把子任务铸出来就算过。
批次二 ④ 已经在启动路上实证过同一个坑的另一面（见 `tests/helpers/taskRowParity.ts` 头注释：
只比 HTTP 响应体的判据，对「把落库的 `name` 缀一截」这种变异毫无反应）。

这里是同一件事的第三种形态：**「铸出来了」与「铸得一样」差着整整一类缺陷**——
`catalog_visibility` / `invocation_depth` / `source_termination_*` 抄漏一格、
卫星表（`task_repos` / `task_space_nodes` / `task_collaborators` / `task_execution_intents`）
少写一张，「存在」判据一个字都不会红。

补法：读回**整行 + 每一张卫星表**，摘掉逐次必然不同的那几格（墙钟、每 lane 各建的临时路径），
其余整行比。变异实证两条都咬得住：单侧把 `catalogVisibility` 写死成 `private` → 红；
单侧把 `task_repos.working_branch` 写成 `'MUTANT'` → 红。

**顺带一条口径**：后台收尾（`completionMode: 'background'`）让 `state` / `completedAt`
取决于「读的那一刻收尾跑完没有」。**别把这两列拉进拒绝清单**——那会把「有一侧真的不收尾」
一起盖掉。正解是**等到终态再读**（轮询意图行离开 `claimed`），既诚实又能比。

## 按「测试文件**文本**」计数的棘轮，要在**所有编辑做完之后**再跑最后一遍（2026-09-17 推红一次）

`rfc359-w5-t19d-coverage-parity` 的 `ref` 列数的是「提到该侧模块名或任一导出符号的测试文件数」，
**按纯文本扫**——写在**注释**里的一个文件名也算一条引用。

实撞：一次合并里我先把账本改成 `sqlite 11/3`、跑全量守卫 781/781 绿，**之后**又在另一个测试
文件的注释里写了一句「（`sqliteTaskExecutionRuntimeParticipants.ts` 逐字同形）」——引用数变成
12，而账本还是 11。那一提就这么推上了 main。

**判据**：这类「按文本数引用」的棘轮（t19d 是一例，`rfc359-w5-identical-provider-twins` 的分母、
`rfc345` 的兼容边同族）对**注释**同样敏感。因此：

- 改完**最后一个字**再跑一次 `bun test tests/architecture/`，别把中途那次绿当成结论；
- 尤其是「写注释解释为什么合一」这种收尾动作——它**本身**就会改这些数；
- 提交前 `git diff --cached` 里如果还有任何 `tests/**` 的文本变动，上面那一跑就得重来。

同一条教训的更一般形式已经在本文件另有条目（「验证跑的时候别改源码」）——这里是它在
**测试树文本**上的变体：改的是注释，看起来最人畜无害，却直接改了判据的输入。

## `bun run format:check` 是**全仓**的，只 `prettier --check <改过的文件>` 会漏（2026-09-17 推红一次）

本地自查的建议写法是「只对本次改动的文件跑 prettier / eslint」。这条建议有个**顺序陷阱**：
跑完之后又编辑了那个文件，那次自查就作废了——而 eslint / tsc 会照样绿，
因为它们不看格式。

实撞：删掉三个不再使用的 import 之后只跑了 eslint 与 tsc，留下一个只剩单项的多行 import
（`import {\n  parseMultipartLaunch,\n} from ...`）。CI 的
`Lint + Typecheck + Format + Shared + system mock tests` 那格红在 `format:check`。

**判据**：把 `bunx prettier --write <改过的文件>` 放在**提交前的最后一步**，
在所有 python / sed / 手改之后。成本是秒级。同一天还撞过它的兄弟形态——
按文本数引用的棘轮（见上一条「按测试文件**文本**计数的棘轮」），
两者的通用形式是一句话：**任何以「文件当前内容」为输入的判据，都必须在最后一次编辑之后再跑**。

## 改了 `server.ts` / `bootstrap/daemonStart.ts` 就必须跑 `rfc359-w29-unstarted-application-composition`（2026-09-17 连撞两次）

> 历史（RFC-370 v2 起不再适用）：这条守卫的源码摘要已退役，它现在只测 `tests/helpers/providerHttpApplication.ts` 的装配生命周期；
> `server.ts` 在 RFC-734 拆成了 `bootstrap/httpRoutes.ts` 与 `bootstrap/httpApplication.ts`。改接线后该覆盖什么，见
> 下文「HTTP 组合根变更要同步结构锁与真实入口用例」；按 basename 推半径不可靠这一点仍然有效。

那条守卫对两个组合根的几个装配函数体取 **AST 摘要**（`composeSqliteApiRouteMounts` /
`composeSqliteApplicationDeps` / `composeApplicationEventCenter`）。它**不在**
`tests/architecture/` 目录里，也不叫 `*architecture*`，所以「改了 `src/` 就跑
`bun test tests/architecture/ tests/*architecture*.test.ts`」这条既有定式**捞不到它**。

按 basename 推半径也不可靠：它写的是 `src/server.ts`——那是全仓最常见的名字之一
（39 个测试文件提到它），一次半径检索里很容易被淹掉。

**判据**：`git diff --cached --name-only` 里只要出现
`packages/backend/src/server.ts` 或 `packages/backend/src/bootstrap/daemonStart.ts`，
就**点名**跑这一条：

```
bun test tests/rfc359-w29-unstarted-application-composition.test.ts
```

秒级。它红的时候错误很清楚（一对 sha256），处置是**在重钉的那一行上方写清装配图为什么变**
——这份文件的体例就是每次改摘要都留一段署名理由。

## census 产物要在**最后一次源码编辑之后**重跑（2026-09-17 与上一条同一次事故）

> 历史（RFC-376 起不再适用）：本节旧 census / 投影 / 增长许可流程已退役；共享改动保留原则仍有效。

`architecture/*.json` 是 `scripts/architecture-census.ts` 从源码生成的投影，
`rfc294-canonical-manifests` 会重新生成一遍并逐字比对。所以**census 跑完之后再改一行源码，
产物就过期了**——哪怕那一行只是删掉一个不再使用的 import。

这与上面两条（`format:check`、按文本计数的棘轮）是同一句话的三个面：
**任何以「文件当前内容」为输入的判据，都必须在最后一次编辑之后再跑**。
提交前的固定顺序因此是：

```
改完所有代码 → bunx prettier --write <改过的文件>
             → bun run scripts/architecture-census.ts --write --snapshot-sha HEAD
             → bun test tests/architecture/ tests/*architecture*.test.ts
             → （若碰了 server.ts / bootstrap/daemonStart.ts）bun test tests/rfc359-w29-...
             → git add / commit
```

## 删函数时，半径要按「谁读这个**文件**」算，不能只按「谁提这个**符号**」（2026-09-17 推红一次）

删 `startWorkgroupTask` 时我按符号名扫了半径，把所有提到 `startWorkgroupTask` 的测试都跑过了。
CI 仍然红一格：`rfc165-contract-v2` 的一条源码锁**读的是那个文件**，断言的却是**另一个符号**
（「`.../workgroup/launch.ts` 里必须出现 `applySpaceFields(`」）。函数删掉后那句话不再成立，
而它整条断言里没有 `startWorkgroupTask` 这几个字。

**判据**：删除 / 大改一个函数时，半径至少要取两条的并集：

1. `grep -rn "<符号名>" tests/`（谁提到这个符号）；
2. `grep -rln "<文件名>" tests/`（谁把这个**文件**当文本读——它可能在断言里面的任何一段）。

第 2 条正是上面几条「路径字符串键 / 行号键 / 整树扫描」盲区的同一家族：
**源码文本锁的断言内容与它读的文件是两回事**，只按符号扫会漏掉「文件还在、那句话不成立了」这一类。

### 检查次序类的判据：要让两道门**同时**失败才测得出来

（RFC-359 纯读三件合一时实撞。）两份实现都先查 A 再查 B，你想锁住「次序不能调」，于是写了
三格用例：A 坏 B 好、A 好 B 坏、两个都好。**这三格都测不出次序**——只有一道门失败时，
先查谁都得同一个答案。把两道门对调的变异会静静地绿过去（实测如此）。

补一格「A 和 B 同时失败」，断言回的是 A 的那个错，变异随即转红。

具体形态：`GET /api/tasks/:id/diff` 先查 `base_commit`（缺 → 409）再查工作树（坏 → 410）。
「没有 base commit **且** 工作树也没了」必须回 409——「任务在准备阶段就没成」是主因，
工作树在不在是次要信息。同类判据还有：先查存在性再查权限、先查版本再查状态、
先查配额再查参数合法性。**凡是「先 X 后 Y」的契约，用例矩阵里必须有 X∧Y 同时为假的那一格。**

### 源码锁的半径是**跨包**的：frontend 会读 backend 的源码

（RFC-359 纯读三件合一时实撞，`5d78a3eaf` 推红一格。）删函数 / 搬家时的半径要取
「谁提这个符号」∪「谁把这个文件当文本读」——这条已经写过，但那次的文本读者**在另一个包里**：
`packages/frontend/tests/diff.test.ts` 用 `readFileSync('../../backend/src/services/task.ts')`
grep 多仓 diff 的表头模板，确保前端解析器与后端发射点用同一个字面量。
搬走发射点之后它以「格式变了」的名义红，真实原因是「文件不在那儿了」。

**扫半径时 `grep` 的范围要覆盖整个 `packages/`（外加 `e2e/` 与 `scripts/`），不是只扫自己那个包。**
这类跨包锁本身是好东西（它挡的是「前后端对同一个字面量的理解悄悄分家」），代价就是搬家时要记得改锚。

**而且 grep 的模式要能匹配分段拼出来的路径**：同一次搬家还漏掉了 backend 自己的
`source-text-rfc066-pr-b-guards`（PB-G5；这个文件已由 RFC-739 换成行为用例），因为它的路径写成
`resolve(import.meta.dir,'..','src','services','task.ts')`——整份文件里**没有 `services/task.ts`
这个子串**，按子串扫的那一轮自然扫不到。可靠的扫法是按**文件名**扫（`grep -rn "'task\.ts'"`），
再人工过滤，或者干脆把「读源码的测试」整体跑一遍。

### 切片型源码锁：必须先断言两端锚点都找得到

（RFC-359 列表三件合一时实撞。）不少源码锁的形状是「把一段源码切出来再断言」：

```ts
const projection = src.slice(
  src.indexOf('function rowToTask('),
  src.indexOf('\nfunction rowToSummary(', ...),   // ← 结束锚点
)
expect(projection).not.toContain('triggerContextJson')
```

结束锚点那个函数一旦被删 / 改名，`indexOf` 返回 **-1**，而 `slice(a, -1)` 不报错——它**静默变成
「从起点切到文件末尾」**。锁照样绿，但断言的对象已经不是它说的那段了：一条永远绿的装饰。
起始锚点同理（-1 会变成「从末尾第一个字符开始」）。

**修法**：切之前先断言两端都找得到。

```ts
const sliceBetween = (source: string, from: string, to: string): string => {
  const start = source.indexOf(from)
  expect(start, `锚点不见了：${from}`).toBeGreaterThanOrEqual(0)
  const end = source.indexOf(to, start + from.length)
  expect(end, `结束锚点不见了：${to}`).toBeGreaterThan(start)
  return source.slice(start, end)
}
```

同类形状还有 `match(...)?.[1] ?? ''`（匹配不上就拿空串去断言 `not.toContain`，恒绿）与
`split(marker)[1]`（分不开就是 `undefined`）。**凡是「先定位再断言」的锁，定位失败必须是红，不是空。**

### 架构棘轮 / 源码锁**不只住在 `tests/architecture/`**

（RFC-359 列表三件合一时实撞，一次推红 11 个 CI 分片。）改完架构面只跑 `tests/architecture/`
是不够的——那次去重后的六条红里，**六条全在 `tests/` 根下**：
`rfc305-architecture-lock` / `rfc347-identity-access-runtime` / `rfc357-narrow-projection` /
`rfc301-task-launch-origin-architecture` / `rfc247-token-redaction` / `rfc328-architecture-guards`。

可用的做法是按**文件名**建一份清单再分片跑（本地一次跑太多文件会造假红，见上面的条目）：

```
ls tests/*.test.ts | grep -iE "architecture|-lock|ratchet|guard|source-text|conformance|parity|contracts|boundary|cutover|highwater|census|audit|inventory|snapshot|allowlist|debt|surface|retire|invariant|facade|compat|acl" > /tmp/ratchets.txt
split -l 8 /tmp/ratchets.txt /tmp/rt-
for g in /tmp/rt-*; do bun test $(sed 's|^|tests/|' $g | tr '\n' ' ') 2>&1 | grep -E "^\s*\(fail\)|[0-9]+ fail$"; done
```

**按文件名筛选这件事本身不可靠，已经漏了三次**：
第一版 12 个词漏掉 `scheduler-audit-s14-…-inventory.test.ts`（推红一格）；
补到 20 个词后又漏掉 `rfc345-resource-acl-facade-retirement.test.ts`——因为过滤词写的是
`retired`，而文件名是 `retirement`，**差一个字母**（又推红一格）。
现在的词表是
`architecture|-lock|ratchet|guard|source-text|conformance|parity|contracts|boundary|cutover|
highwater|census|audit|inventory|snapshot|allowlist|debt|surface|retire|invariant|facade|compat|acl`
（300 个文件）。

**更可靠但更慢的那一份按内容筛**：「`readFileSync` 了 `src/` 下的源码」∪「引用了
`architecture/*.json` 账本」——约 700 个文件。**凡是改了 import 关系的提交，用这一份**：
按名字筛永远在赌下一个账本的文件名里恰好有你的词，而按内容筛问的是它到底读不读源码。
判断标准始终是「它是不是拿着一份**清单 / 计数 / 摘要**跟源码逐字比」。

整份跑一遍几分钟。**凡是删函数 / 搬家 / 改装配图的改动，提交前把这份清单整份跑一遍**
——比推上去等 11 个分片红了再逐个 grep CI 日志便宜得多。

### 本机 macOS + docker 的 PostgreSQL：事务 `rollback` 会在 ~5.1s 后自己失败

（RFC-359 第 5 刀期间实撞并裁决。）`rfc359-w18-task-count-index-conformance` 的
`[postgresql] > old and indexed count reads …` 在**本机**稳定红：事务体按预期抛错之后，
驱动发出的 `rollback` 这条语句本身失败（`postgresqlDatabaseClient.ts` → `bun:sql`），
耗时固定在 ~5.1 秒——像本地某处的 5 秒超时。

已排除的三种可能：重启容器（不是连接残留）、**换一个全新建的空库**（不是累积的库状态）、
本轮 diff 不触及它读的任何东西。同一条用例在 CI 的 Linux 服务容器上 `(pass)`。

**处置**：本地遇到这一条可以按环境跳过，但**每次都要按 CI 的同名结果复核**，
不得默认「又是那个环境问题」——它和真缺陷长得一模一样，唯一的区别就是 CI 那一格的颜色。

### 「一侧有、另一侧没有」的判据，在双引擎对拍里两边都不进——合并时才第一次被要求覆盖

（RFC-359 第 6 刀实撞。）本仓双引擎对拍的惯用结构是 A/B 两段：**A 段收「两侧同义的公共子集」，
B 段收「架构不同、合并会抹掉的分叉」**。这个结构有一个盲区：**一侧有、另一侧根本没有的那种门**
两边都不属于——它不是公共子集，也不是「两种写法的架构差异」，它只是一侧更强。

于是这类门可以长期零覆盖。第 6 刀把 PG 独有的两道预览门（非工作流任务、`task-active`）
抬进共用路径时实测：各自变异成 `if (false)`，**一条用例都不红**。

**处置**：合并把「一侧更强」的判据落到共用路径上时，**它就变成了必须自带测试的新行为**，
按「改动自带测试」补覆盖，并用变异实证（改掉它必须在**两个引擎上**同时红）。
反过来，在合并之前也可以主动扫一遍：对着 B 段的清单问一句「有没有哪一侧的门根本没进这张表」。

### 按**文件名**配对 / 筛选的守卫，都会漏掉名字不规整的那一对

（RFC-359 第 8 刀勘察时发现，与前面「棘轮清单按名字筛连漏三次」是同一类脆弱性。）

`rfc359-w5-t19d` 这份「成对适配器覆盖对等」账本靠 `sqliteFoo.ts` / `postgresqlFoo.ts`
的自述式**文件名前缀**配对。于是它看不见这一对：

- `platform/persistence/sqlite/taskLifecycleRepair.ts`（靠**目录**表明引擎，文件名里没有前缀）
- `modules/task-execution/infrastructure/postgresqlTaskRouteRepairOperations.ts`（基名也不同）

后果不是「记账少一行」，而是**这处覆盖倒挂从来没被报过**：SQLite 侧 13 个套件天天跑，
PostgreSQL 侧的手动修复一条行为判据都没有。账本存在的全部意义就是报这个。

**教训**：任何以「名字长这样」为判据的守卫，都要配一个**显式的手工兜底表**，
收容名字不规整但确实成对/确实该扫的那些。名字是启发式，不是事实源——
`grep` 筛棘轮清单如此，`classify()` 配对适配器也如此。

**同一次勘察里我自己也栽在名字上**：数「PG 侧手动修复有没有覆盖」时只数了文件名带
`lifecycle-repair-` 的 13 个套件，得出「PG 零覆盖」的结论并写进了 plan / STATE / 提交说明。
实际上 `rfc359-w8-auto-repair-conformance` 里的 `repairEngineFor()` **没有 provider 分支**，
在两个库上都构造 PG 那份实现——覆盖一直在，只是藏在一个名字看不出来的地方。
**数覆盖要核到构造点**（谁 `import` 了它、谁真把它 new 出来），不是数文件名。

### 往 `postgresql*.ts` 里写注释时，别在里面写 `sqlite` 这个词

（RFC-359 第 8 刀实撞，推红两个分片。）`rfc349-task-execution-provider-runtime` 有一条
「PostgreSQL 修复实现里不得出现 `sqlite`」的**文本**守卫——它要挡的是 PG 执行面悄悄 import
SQLite 专有的东西。判据是整份源码 `not.toContain('sqlite')`，**注释也算**。

于是给共用表加一句「这张表与 SQLite 侧 `platform/persistence/sqlite/taskLifecycleRepair.ts`
的 `REPAIR_OPTIONS` 是两份手写元数据」就会推红——注释里那个**小写的路径字面量**命中了判据。

改法是**保留信息、换个写法**（「classic 侧 `taskLifecycleRepair.ts`」），不要去放宽守卫：
它挡的那件事是真的。这与本仓另外几条「按文本/名字判断」的守卫是同一类代价——
判据简单所以可靠，代价是**注释也在判据的射程内**。

## HTTP 组合根变更要同步结构锁与真实入口用例

RFC-392 将 HTTP owner 绑定迁入 `bootstrap/daemonHttpComposition.ts`；守护进程与两个测试 lane 都经过 `bootstrap/daemonApplication.ts`，再进入 `bootstrap/httpRoutes.ts`（RFC-734 前是 `server.ts`）的同一张 `composeProviderAppDeps` 路由表。旧 W29 的三段源码摘要守卫已退役，不再按旧函数名更新摘要。修改接线时同步 RFC-380 模块组单次构造守卫、RFC-390 中立绑定守卫和实际双引擎 HTTP 用例；先完成全部实现与用例，再集中验证。

## 复现 CI 的 PG 失败要用仓库钉死的 Bun 版本（2026-09-23）

`package.json` 钉 `bun@1.4.0`，CI 全部 `bun-version: '1.4.0'`；本机若停在旧版（实测 1.3.13），`bun:sql` 的
连接关闭语义不同，同一条 `rfc349-postgresql-target-faults` 在本机报 `close()` 的 `Connection closed`、在 CI 报
注入落空——两处看到的根本不是同一个失败。不想动全局安装时，装一份到临时目录直接用：
`npm i --prefix <tmp> bun@1.4.0 && <tmp>/node_modules/.bin/bun test <file>`。

## 2026-10-01：Bun 源码 census 的 named fs import 与并行候选

RFC-370 生命周期清单曾混入并行未提交源码：只替换 `node:fs` 对象并调用 `syncBuiltinESMExports()`，没有让当前 Bun 环境中 census 的 named import 使用该读取函数。不能据此认为清单已按 HEAD 排除 WIP。

仅在需要限定共享候选时，用临时内存加载器将官方 census 的 source read/readdir 接到候选字节读取；保留生成器、扫描范围和判据，其他路径从 `git show HEAD:path` 取原始字节，不能 trim。生成后比对 sourceDigest 与已提交语料的正式 CI 重算值。本批身份切面生成时没有并行 dirty 源码，直接使用官方命令。完整回执见 RFC-370 plan 的生命周期 CI 配套修复。

## RFC-379: daemon lifecycle belongs to one program

Add boot steps, background jobs and close participants to `packages/backend/src/bootstrap/daemonLifecycleProgram.ts`; provider roots supply implementations keyed by id, never ordered lifecycle arrays. Keep construction passive: no timers, Workers, catalog writes or detached initialization until the declared phase or session resume. Seed employee templates before loading the tool catalog. Hosted execution recovery and its maintenance snapshot wait for execution authority; prepare finishes before authority starts. A `daemon-shutdown` timeout is recorded and permits final survivor cleanup, while pause and provider-switch must still prove quiescence without a timeout. Update the program order tests, both real-daemon order tests and the RFC-379 structural guard when extending the program.

## RFC-380：同构守护进程模块按会话装配一次

provider 核心、仓库凭据、资源目录、观测 / 系统 Agent / 运行时管理、记忆只在 `bootstrap/daemonModules/` 的共享函数构造。中立应用图按会话调用一次，HTTP 组合只消费该会话的实例；HTTP 测试也通过同一应用图装配。根与路由表（`bootstrap/httpRoutes.ts`）不自行构造组内成员。粒度是 provider 会话，迁移目标必须有独立实例；构造不执行 SQL、不启动定时器，启动恢复与 MCP 诊断作业仍归 `daemonLifecycleProgram.ts`。 RFC-390 后 HTTP 绑定也已中立：`composeProviderAppComposition` 只消费这 12 个模块组，不再调用组工厂；并发热应用取任务执行组的 `processConcurrencyScope`，与调度器使用同一对象。

## RFC-383：数字员工与开发自动化按会话装配，两个引擎共用写者门控

数字员工与开发自动化只在 `bootstrap/daemonModules/digitalEmployee.ts`、`developmentAutomation.ts` 构造；SQLite 的 HTTP、工作启动、启动初始化与 OS 作业共用一个数字员工实例（取代 RFC-359 W12 的两实例决定），路由表不保留测试回退。写者切换每会话一份，迁移状态、任务准入、启动与周期共用；两个引擎的唤醒先刷新状态，遗留恢复读当前状态，门控在 development-automation 应用层。宿主任务共用任务执行组的 `hostTasks` 与会话取消成员，守护身份经 provider 核心每次准入。新增接线不要让生产创建无人使用的实例；测试替身只经应用图的 `testSeams` 注入（RFC-392）。

## RFC-384：意图按会话装配，维护直接读取同一应用引擎

意图图只由 `bootstrap/daemonModules/intent.ts` 的 `composeDaemonIntentModules` 构造，每个 provider 会话一次，并在维护服务之前完成。工作者运行族服务排队 / 启动续跑，HTTP 运行族服务路由轮次；两者的 runtime binding 与夹具必须保持分离。维护直接读 `intentModules.maintenance`，它引用路由使用的同一应用引擎；排队通知直接交给 `queuedResumption.enqueue`，启动前由续跑器缓冲。转储默认运行时通过实时配置读取口兜底，不得在构造时读取配置。

## RFC-385：执行世代与数据库世代不能混用

执行 owner、运行配置（含融合与子任务继承）及单机锁证明使用每进程一个的 `DAEMON_GENERATION`；数据库的 `runtime.generationId` 跨重启不变，只用于数据库代际与写围栏，不能充当执行世代。启动恢复按世代差异处理旧 owner：崩溃留下的 `claimed` 先撤销再释放，正常关停幸存者的 `recovery-required` 直接进入最终释放。相同世代会分别导致孤儿任务写入抛出 `task-execution-stale-owner`，或恢复完成却仍不能续跑。托管的启动租约与 `lease.instanceId` 恢复证明保持原语义。

## RFC-386：按驱动画像复用会话协调器工厂

任务的每次调用驱动应经会话的 `coordinatorFactory.coordinatorFor(profile)`；子任务启动与续跑的配置是实时会话配置叠加父任务的 `INHERITABLE_RUN_CONFIG_KEYS`（父值优先），内建提交 / 合并 Agent 设置和记忆提炼观察者由会话提供，不加入父配置继承表，也不改变工作流是否提交或推送。根续跑不叠加父配置；工作区排除配置是否重建由认领意图类型决定。失败统一按 `claimedOwnerEpoch` 终结意图。人工门唤醒、房间续跑、仓库准备重试及融合的旧接线仍留给 RFC-387。

## RFC-387：续跑、仓库准备重试与融合复用会话驱动

门控唤醒、房间续跑、仓库准备重试与融合一律经会话的 `coordinatorFactory.session`；房间提交后尽力唤醒，worker 保留持久兜底，仓库克隆在后台准备步骤执行。`createTaskDriveCoordinator` 已删除，`DefaultTaskDriveCoordinator` 只能在 RFC-386 工厂内构造；旧的 start / wake / dynamic resume / retry 导出仅供测试，W4 删除。排除配置重建只看认领意图类型；新融合工作区由引擎的 missing-digest 路径补齐配置。驱动释放边界捕获 `finalizeClaimedWorkspace` 错误并保留认领，命令本身继续抛错，维护负责恢复。

### 维护 Worker 的入口与线程图归 bootstrap（RFC-389）

维护 Worker 的薄根与唯一线程内模块图放在 `bootstrap/maintenanceWorker.ts`、
`bootstrap/maintenanceWorkerGraph.ts`；`platform/background` 只承载运行时机制与中立系统维护工厂，
不得导入模块或写入 bootstrap 入口路径。主线程只能导入无副作用的 `maintenanceWorkerEntries.ts`，
并显式把入口传给监督器；编译态相对入口、构建清单与架构入口清单必须一致。

### RFC-391 中立守护图的维护约定

`main.ts` 选择一次 `DeploymentProfile`，把 CLI 监听参数与 `DevelopmentOverlay` 分开交给 `startCommand`；启动序列直接导入 `composeDaemonSession`。`DeploymentSelections` 只在 `bootstrap/deploymentProfile.ts` 声明，会话输入与应用图输入继承它；会话经 `deploymentSelectionsOf` 的穷尽键表展开转发，新增选择键必须同步键表。监听优先级为 CLI → profile → 配置文件，宿主探测由 profile 提供，`requiredProvider` 在开库前及应用图直调入口检查；启动序列与开发热重载位于 `bootstrap/daemonStart.ts` / `bootstrap/developmentReload.ts`；`cli/` 与 `bootstrap/` 两个方向均不得互相导入，`bootstrap/` 之外只有 `main.ts` 可以导入 `bootstrap/`（RFC-393 目录级硬门；HTTP 应用的两个文件在 RFC-734 进了 `bootstrap/`）。应用图只构造被动模块，`unstarted` 相位仅做有限初始化；会话图拥有唯一 `composeDaemonLifecycle` 调用。冷恢复经适配表的 `afterCore` 在核心组之后、资源目录之前执行。受限启动步骤只读 `DAEMON_BOOT_STEPS`，不得在图里另写 provider 分支。恢复证明保留 SQLite 的进程世代与 PostgreSQL 的数据库世代，执行 owner 仍统一使用 `DAEMON_GENERATION`。

维护 Worker 的任务保护集取会话驱动注册表与 `materializingSpaces.keys()` 的并集。新增源代码锁应读取真实图文件；跨层接线锁可用 `tests/helpers/daemonGraphSource.ts`，它每个文件只读取一次。不要恢复两个 provider 副本的计数或按旧 `backgroundJobs[1]` 找 SQLite。RFC-392 已将 `composeProviderAppComposition` 迁到 `bootstrap/daemonHttpComposition.ts`；它只类型依赖挂载表（`bootstrap/httpRoutes.ts`），挂载表不导入 `bootstrap/` 的其他文件。开发用途类型留在 development-automation composition，CLI 不新增 bootstrap 边。`readDaemonGraphSource()` 不包含 HTTP owner 文件，需要该源码的锁单独读取。测试绑定由 `tests/helpers/providerHttpApplication.ts` 补齐临时路径、配置、日志和写窗口，生产会话不传 `testSeams`；入口根瘦身与机制目录迁移留给 S2c。

## 迁移或改名源文件：检索要覆盖全仓的路径片段与 Markdown 链接（2026-10-21，RFC-393 实撞）

RFC-393 把 26 个文件从 `cli/` 迁入 `bootstrap/` 时，检索范围只有后端、脚本、e2e、workflow 与清单，漏了两类引用，推送后主 CI 才红：

- `packages/frontend/tests/rfc208-request-deadline.test.ts` 用 `resolve(…, 'backend', 'src', 'cli', 'start.ts')` 这样的**路径片段**读后端源码，
  按 `cli/start.ts` 整串搜索搜不到；
- `design/` 下 Markdown 的**相对链接**（`](../../packages/backend/src/cli/…)`）由 CI 的 Markdown link check 逐条校验，文件一迁就红。

**做法**：迁移前在全仓（含 `packages/frontend`、`packages/shared`、`design/`、`docs/`）搜文件名本身（如 `'start.ts'`、
`daemonProviderBootstrap`），不要只搜带目录的整串。带日期的历史记录保持原路径，只改当前规则、现状描述与仍需可点的链接。

## Bun.SQL 的 `begin()` / `savepoint()` 会丢掉写结果的 `count`（2026-10-22，RFC-395 I-b 实撞）

Bun.SQL 若发现 `begin(fn)` / `savepoint(fn)` 的回调返回数组，会把它过一遍 `Promise.all`，延续 postgres.js「返回查询数组即一并执行」的约定。
结果是一个新数组，原写结果上的 `count` / `command` 随之丢失。本机实测（Bun 1.4.3，postgres:17）：

- `sql.unsafe('update …')` 直接执行，`count` 为 2；
- 同一语句从 `sql.begin(tx => tx.unsafe(…))`、预留连接的 `begin` 或 `savepoint` 回调里返回，`count` 是 `undefined`；
- 包成对象 `{ value }` 返回，`count` 保留。

**后果**：原生 bun-sql 客户端把事务外的单条写包进世代围栏事务后，`affectedRows` 恒为 0，依赖「恰好 1 行」的 CAS 判据全部误判。
事务体把写结果返回给调用方时同样如此。SQLite 不受影响，只跑 SQLite 看不出来。

**做法**：值跨事务边界一律装箱（`platform/persistence/postgresqlDatabaseClient.ts` 的 `box` / `unbox`），回归锁在
`rfc395-query-helpers` 的真库断言。直接用 Bun.SQL 写事务时也一样：不要从 `begin` 回调里直接返回写结果。

## 原生 pg-core 与 sqlite-core 在测试缝上的四处差异（2026-10-22，RFC-395 I-b 实撞）

I-b 之前 PostgreSQL 也走 sqlite-core 的 builder（sqlite-proxy），测试里按 SQLite 写的缝在两条泳道上都生效；换成原生 bun-sql 后，
下面四处只在 PostgreSQL 泳道失效，SQLite 全绿：

- **原型打桩拦不到 pg-core 的执行**：`PgSelectBase` 的 `execute` 是实例上的箭头函数字段，`spyOn(PgSelectBase.prototype, 'execute')`
  永远不触发；改钩原型上的 `_prepare`，包它返回的预编译查询的 `execute`（`rfc359-w12-source-termination-atom`）。
- **union 分支带括号**：pg-core 把 `unionAll` 渲染成 `(select …) union all (select …)`，按 `^select` 识别读语句会漏掉，
  录制器改认 `^[\s(]*select`。
- **事务句柄没有 `$provider` 品牌**：只有顶层客户端带品牌，事务与 savepoint 句柄没有；按品牌判 provider 会把嵌套
  `databaseSessionFor(tx)` 误判成 SQLite，当场 `db.run is not a function`。provider 一律按句柄上绑定的引擎判断
  （`sessionTables.ts` 的 `boundEngineOf`）。
- **原始语句入口不同**：SQLite 是 `run` / `all`，原生 PostgreSQL 是 `execute`。故障注入缝两个都要钩，而且只钩句柄本来就有的
  方法：Proxy 凭空给 SQLite 句柄造一个 `execute`，`rawRows` 会把它当成 PostgreSQL。

### 2026-10-22 RFC-395 II-a A6 补记

`createSqliteResourcePackageApplyArtifactRecovery` 已随恢复机制合一迁为 `createLegacyResourcePackageApplyArtifactRecovery`；上文 2026-09-08 记录保留当时名称。

## RFC-398：真实发布版升级与启动门（2026-10-31）

- **WAL 数据库没有 sidecar 时，`{ readonly: true }` 可能打不开。** 干净关停、备份恢复或搬机器后没有 `-wal/-shm` 是合法形态，不能据此报告数据库损坏。生产磁盘读路径使用 `platform/persistence/sqlite/openForRead.ts`：已有 WAL 时只读；没有 WAL 时以 `readwrite: true, create: false` 打开，允许 SQLite 创建 sidecar，但不写业务数据。上文“默认完整性检查仍只读”的旧描述由 RFC-398 此规则更新。负对照须区分保留干净 sidecar 的普通 WAL 库与明确去 sidecar 的库；两者不能在关停时不小心变成同一种形态。
- **冻结链造空库不能证明真实升级。** 它只能证明当前保存的 SQL 能形成某个 schema；缺少已发布收据、被改写的原字节、全表业务数据、pending review/question、实际旧 runtime 写入与 PostgreSQL 一键迁移状态。L1 必须逐表有种子／已批准豁免并按独立 mapping-oracle 核对；L2 必须由旧二进制造数、抓 API 投影、关停后只用候选 `start`，再比较数据、续跑人工门、新建任务、重启与 doctor。
- **发布后改写 migration／baseline 会让真实收据与当前冻结链不同。** SQLite `0111`、`0095` 和 v0.18.18／v0.18.19 的 PostgreSQL 原始基线都属于必须保留发布原字节与真实 hash／时间／合同的例子。不能按迁移条数猜发布 schema，不能把当前 SQL 的 hash 冒充发布收据。两版 PG 基线独立登记并经 SQLite@0223 桥接，不能直接塞进后来线性 history 作为相邻版本。新增迁移或 epoch-2 history 版本同时交付种子及映射预言；登记与种子准备通过不等于转换或 L2 已通过。
- **发布资产上传必须在升级门之后。** `build` 仅上传 workflow artifact，`publish` 依赖所有 build 和 upgrade-gate。已有公开 release 的重跑尤其不能在 build 阶段 `--clobber`。夜间直接使用 registry 的 nightlyShards（RFC-749 起：底线以上的每一个版本，加旧格式的最后一个，由 `scripts/release-upgrade/lib/model.ts` 从底线算出）；不可静默减人口。反证把 v0.19.2 当作受支持的来源来跑，必须证明旧库造数成功、候选实际启动、非零退出，而且失败的话就是拒绝的那一句；下载失败不算成功。
- **旧格式的家目录与备份默认被拒绝，测转换器的用例要明写把底线拿掉（RFC-749）。** 底线跟着库版本历史走：装配交进来的 `SchemaHistoryRuntime.floor()` 是 20，返回 null 才照旧转换。用例显式交进去：`tests/helpers/upgradeFloor.ts` 的 `withoutFloor` / `schemaWithoutFloor`、
  `tests/helpers/epochSwitchProgram.ts` 的 `converterMaterial()`；起真的程序时用 `takeUpgradeFloorAway(<钩子目录>)`。两样都没做的用例跑的就是带底线的程序，所以不会有用例因为拒绝被悄悄跳过而通过。不要用进程级的替换（`substitutePersistenceSchemaHistory`）：同一批里别的用例也会受影响。
- **把底线往上抬时**：改 `modules/system-operations/domain/epochSwitch/upgradeFloor.ts` 的 `UPGRADE_FLOOR`（底线、它的库版本、更早的安装要经过的版本），重生成登记簿（`registry.ts --write`）；手册、两份 README 与页面两种语言的那几句由 `rfc749-one-supported-version.test.ts` 逐处点名，
  多出或缺少的矩阵文件由 `release-upgrade-matrix-guards.test.ts` 点名。先看 `docs/audit-backlog.md` 里等着它的条目。
- **第一次用真实旧二进制跑 L2 就抓到了合成夹具看不到的缺陷（2026-10-31 集中验证）。** ①造数客户端假设创建接口回裸行，而所有带记忆的版本 `POST /api/memories` 都回 `{ memory }`；②**任何带文件系统技能的真实安装都会在校验阶段被拒**：技能目录的转换回执记的是旧 `path\0bytes\0` 哈希与文件大小之和，而内容清点把技能目录观测为 `skill-tree-manifest@1` 清单字节，两套事实永不相等，`verifyUnchanged` 对每个本地技能报 `size-changed`。规则：**回执必须携带与其清点观测完全同一定义的事实**；回归要经真实转换器 + 真实冻结清点（`rfc395-v3-content-inventory.test.ts`），而不是用 fixture publisher 绕过。
- **合成的 epoch-1 PostgreSQL 源要带上 daemon 启动时写入、而非 schema 计划写入的行**（RFC-341 `committed_event_family_cutovers` 四行）。缺了它们，转换照常成功，校验却因 epoch-2 required seeds 缺失报 `v3-validation-failed`。从已捕获的真实 v0.19.2 安装 dump 取这些行，不要手写。
- **「需要重新批准」的场景必须改动批准摘要绑定的事实**（blocks / restrictions / 启动升级效果 / 计划表映射）。冻结前往源库插一行普通业务数据不会改变 `approvalDigest`，测试会一路跑到 `completed`、永远等不到 `awaiting-approval`。可用的真实改动：给 `name=protocol` 且 `binary_path` 为空的内置 runtime 行改变 `config.json` 里继承的二进制路径。
- **plain 格式 `pg_dump` 夹具不要靠 `psql` 恢复**：开发机与 CI 应用通道都不保证有原生 `psql`。测试辅助把 SQL 段走 simple query、把 `COPY … FROM stdin` 段按 COPY 文本格式解码后重放为 `INSERT … OVERRIDING SYSTEM VALUE`（`tests/helpers/rfc398Postgresql.ts`）。
- **`readdirSync` 的返回顺序由文件系统决定**，macOS APFS 不是字典序；比较按文件名编号的账本时先 `.sort()`。
- **Bun.SQL 的 SQLSTATE 在 `errno` 这一坑又撞了一次**：自动建库把 `42501` / `42P04` / `3D000` 写成 `error.code === …`，受限角色拿到裸 `PostgresError` 而不是给 DBA 的建库语句。分类统一走 `platform/persistence/capabilities.ts` 导出的 `postgresqlSqlState`（沿 `cause` 链、先看 `errno`），见上文同名章节。
- **重放已发布 PostgreSQL 迁移不等于执行 `.sql` 文本。** 已发布 migrator 对 V4 退休外键按前一版计划解析物理名（0024 文本里是逻辑名，0022 建的是 63 字节内的哈希短名），且连接带 `search_path=agent_workflow,public`（0030 的 `json_valid(...)` 不带 schema）。造「某发布版的 PG 库」时，先证明步骤语句渲染后与已发布 `.sql` 字节相等，再走同一个 `postgresqlUpgradeStatementSql` 与同一 `search_path`，否则造出的是没人跑得出来的库。
- **SQLite 种子构建只在发布版最终快照查外键**：一个后来被删除的表（0246 的思维导图表在 0248 删除）上的悬空引用永远查不出来，PostgreSQL 逐步重放时才在重新加外键处报错。新种子引用别的表时，引用对象要在**该迁移那一刻**存在，不只在最终快照存在。
- **Bun.SQL 把 BIGINT 返回成字符串、BOOLEAN 返回成 true/false。** 与按 SQLite 物理形态编写的预言比较前，按 `information_schema.columns.data_type` 转换（BIGINT→整数、BOOLEAN→0/1），否则 `keyCell` 会把整数串编码成 text 键。要和 PG 文本渲染（`column::text`）比对的源快照保持原样。
- **旧版本里「NULL＝请回落」的列，新 runtime 若把 NULL 解释成别的意思，转换必须把旧回落值物化。** v0.18.18／v0.18.19 的 PG 上 `node_runs.lineage_slot_path_json` 恒为 NULL，旧 runtime 回落到任务路径并据此记录 effect 的 operation family；候选继承到 NULL 时改为派生节点路径，开出新 family 后 generation 从 0 起，撞 `(task_id, operation_key, operation_generation)`，续做必失败。转换按该续做槽 effect 记录的唯一路径填 lineage（`run/legacyLineage.ts`）；但只修已有行不够——评审 reject / iterate 的重跑铸行不带 `inheritFrom`，于是让它沿用被替换行的续做槽与 lineage（与调度器 / 反问 / 重试一致）。别在铸行边界做「同槽沿用已记录值」：铸行 program 按 RFC-369 AC-1 只 insert、不读旧行（`rfc144` / `rfc369` 按 SQL 锁定），且该规则会改变 workflow 同步后的普通重跑、借出显式共享续做槽键的别的节点路径（实现门 r3 / r4 连续抓到）；在 effect 账本上抬代际地板也不行——每个 family 的代际必须从 0 连续，同一 operation key 下容不下第二个 family。修「继承」类兼容问题时，把所有铸行入口列全，别只看调度器那一条。同类判断：只有真实旧二进制在对应引擎上造数（L2）才能暴露，SQLite 触发器会把它掩盖。
- **Bun.SQL 的池在第一次查询时就建满 `max` 条连接**（Bun 1.4.3 实测：`max: 16` 的池跑一条 `select 1` 后服务端即有 16 个会话）。一个 runtime 的在线池与迁移池各占 `poolMax`，只要用过就各自占满；同一时刻只用一个会话的工作（迁移、探测、测试夹具）也照样吃掉 `2 × poolMax`。RFC-398 的 PG L1 例在 CI（PostgreSQL 默认 `max_connections=100`）上以 53300 `sorry, too many clients already` 失败，本机测试库开了 400 所以从没暴露。处置：迁移 runtime 经 `postgresqlRuntimeFor` 取 `min(poolMax, EPOCH_MIGRATION_POOL_MAX)`，一次性探测用单连接池，测试夹具用完立即 `close()`。**本机 PostgreSQL 测试库保持默认 `max_connections`**，与 CI 一致；想测峰值用 `psql` 持久会话 `\watch 0.05` 采样 `pg_stat_activity`（0.3 s 一次的新连接采样会漏掉瞬时峰值）。
- **只读打开缺 sidecar 的 WAL 库，结果随平台的 SQLite 而变。** macOS 版 Bun 链接系统 SQLite（3.51），`{ readonly: true }` 直接 `unable to open database file`；Linux／Windows 版 Bun 内置 SQLite（3.53），同样的打开能成功，但会在只读句柄旁建出 `-wal/-shm`。只在 macOS 上验证过的负对照到 CI 的 ubuntu 必红；凡依赖这一差异的断言（用例负对照、v0.19.3 反证签名）都要按平台写，可用 `docker run --rm -v <dir>:/probe:ro oven/bun:1.4.3 bun /probe/x.ts` 在本机复现 Linux 行为。
- **gitleaks 会同时加载 `--gitleaks-ignore-path`（缺省为当前目录）和 `<source>/.gitleaksignore`。** 只给 `-i` 指一个空目录、仍在仓库根运行或扫 `--source .`，仓库的豁免照样生效，看不出新指纹缺没缺。要得到不带豁免的结果：`git clone --bare` 到临时目录作 `--source`，并在一个空目录里运行（`cd <空目录> && gitleaks detect --source <bare> --log-opts=<range>`）。种子 JSON 不能写行内 `gitleaks:allow`，凭据形列（`token`、`token_hash` 等）的合成值推送后只能按指纹钉进 `.gitleaksignore`；新种子优先用低熵的明显占位值。
- **后端 CI 分片按文件耗时均衡（`--timings`），耗时必须是整文件墙钟。** Bun 的 `--shard` 缺省按文件名轮转分配，长文件会随机扎堆：RFC-398 加入约 105 runner-分钟后，36 片有三片撞 15 分钟上限被取消（run 41293473768）。带 `--timings` 时 Bun 保持路径顺序、把文件切成**连续的段**，使各段记录耗时之和相等——所以记录值必须是整文件墙钟（模块加载 + `beforeAll` 等钩子 + 用例）。第一版按分片日志汇总各用例的 `[x ms]` 生成，漏掉了钩子：`rfc395-v1-golden` 记 1.7 s、实跑约 29 s，路径相邻的 RFC-395 文件整体被低估约一倍，挤进 23～25 片后三片全被取消（run 41301089649）。现行做法：每片以 `--timings="$RUNNER_TEMP/backend-test-timings.json" --timings=.github/backend-test-timings.json --update-timings` 运行——后一个文件用于均衡，Bun 把本片实测写进第一个新文件，未被取消的分片以 artifact `backend-test-timings-<片号>` 上传。刷新：取一次全绿 main run，`gh run download <run> -p 'backend-test-timings-*' -D <目录>`，再 `jq -S -s '{version: 1, files: (map(.files) | add)}' <目录>/*/backend-test-timings.json > .github/backend-test-timings.json`（键是相对仓库根的路径）。若只能从日志重建，用相邻两个 `##[group]<文件>:` 行的时间戳差（Bun 在文件开始时打印该行），不要汇总用例耗时。新文件缺记录时取 Bun 的缺省权重，不会出错，只是均衡变差。全套变长时照 ci.yml 的规矩加片（2026-11-01 由 36 加到 44 片），不要延长 15 分钟预算或改单个用例超时。
- **Windows 上 fsync 只读句柄必失败（`EPERM: operation not permitted, fsync`）。** FlushFileBuffers 要求可写句柄；POSIX 的 fsync 对只读描述符照常工作，所以 macOS / Linux 的用例永远发现不了。RFC-398 首次真实夜间在 Windows 上，任何 SQLite 自动升级都卡在离线副本（`freeze/artifacts.ts` 的 `syncSourceDirectory`），epoch-switch 文件仓库的 `putFile` / `get` 也同样以只读句柄 flush。定式：flush 一个文件时 Windows 用 `r+`、POSIX 仍用 `r`（不要求被采集文件可写），Windows 上因只读属性打不开时跳过 flush、以原子 rename 为准（`flushSourceFile` / `flushEpochFile`，与 `logicalDatabaseArtifact.ts` 的 `r+` 一致）；目录 fsync 在 Windows 上本就不可用，按既有做法跳过。新写 fsync 前先查打开方式。
- **Windows 文件名不能含 `<>:"|?*`，冒号尤其隐蔽：`a:b` 是文件 `a` 的备用数据流。** 以摘要命名的产物（`plans/sha256:<hex>.json`）在 Windows 上 `open(…, "wx")` 照样成功（建出名为 `sha256` 的文件及其一个流），到发布用的 `link` / `rename` 才报 `EINVAL`，macOS / Linux 永远发现不了。RFC-398 第二次夜间（41303628365）里 Windows 上从 epoch-1 发布版的升级全部卡在第一个计划文件。定式：逻辑名照用摘要，落盘一律经 `epochArtifactFileName`（`platform/persistence/migration/artifactFileName.ts`：Windows 规则把保留字符映射为 `-`，POSIX 不变以保留既有目录；离线侧经 `epochArtifactPath` 调它），不要对产物名直接 `join`。运行期的 journal 只能引用这个叶子模块，引用 `migration/run/**` 会被 `rfc395-v3-dormancy` 判为运行期触达 V3；要在 POSIX 上测 Windows 规则，给 journal 传 `platform: 'win32'`。
- **`git archive` 也做行尾转换。** 它对每个文件走 `convert_to_working_tree`，Windows runner 的全局 `core.autocrlf=true` 会把没有 eol 规则的 tag（本仓 RFC-254 加 `.gitattributes` 之前的 v0.1.0～v0.16.x）里的 LF 全改成 CRLF。要取 tag 的提交字节就 `git -c core.autocrlf=false -c core.eol=lf archive …`（`scripts/release-upgrade/lib/binaries.ts` 的 `tagSourceArchive`）。**但 CRLF 不会让 `bun install --frozen-lockfile` 报 lockfile had changes**：RFC-398 第二次夜间曾这样归因 Windows 上老 tag 构建被拒，改成 LF 后夜间 41363751171 照样被拒；本机实测 Bun 1.3.13 接受 CRLF 的 `bun.lock`。报错只说「有变化」时，先拿到变化本身（在一次性目录里重新生成 lockfile 再比对），不要按手头的可疑点归因；tag 构建被拒时现在自动打印这份差异（`explainLockfileRefusal`）。这次的真正原因见下一条。
- **Windows 上别在 8.3 短名目录里构建 Bun 项目。** GitHub windows-latest 的 `os.tmpdir()` 是 `C:\Users\RUNNER~1\…`（见上文 `realpathSync.native` 一条）。RFC-398 在这样的目录里解包 v0.1.0 / v0.10.0 / v0.16.3 的 tag 源码并 `bun install --frozen-lockfile`（Bun 1.3.13），一律报 lockfile had changes；同样的归档换到 `realpathSync.native` 展开后的长路径下，6 次构建全部通过（夜间 41363751171 → 41367335740，只改了这一个变量）。另外，`bun build --compile --outfile=x` 在 Windows 上写出的是 `x.exe`：编译后再按 `x` 去 stat 或运行的构建脚本会在编译成功之后失败（本仓 v0.16.x 及以前的 `scripts/build-binary.ts`）。
- **把 `services/` 的文件迁进模块，等于把它放进模块内部守卫的扫描范围。** RFC-409 把 `services/dispatchFrontier.ts` 的函数原样迁入 task-execution 的 `domain/` 后，两条此前扫不到它的锁当场报红：RFC-339 的「wrapper 成员只由 scope 索引读 `nodeIds`」（`innerNodeIdsOf` 直接读 `.nodeIds`），以及 RFC-294 preflight 的 public 合同扫描（经 `public/queries` 重导出的函数返回可变 `Set`）。原样搬迁不等于守卫不变：迁入前先在 `tests/architecture/` 与 `rfc294-architecture-preflight.test.ts` 里查目标模块、目标层的规则；模块已有读取口（如 `directNodeIdsOf`）就委托给它；public 面要求只读类型时，导出一个返回 `ReadonlySet` 的包装函数，不要直接重导出 domain 函数。

## RFC-637：随行数增长的表要分页读，不要拼出与行数成正比的单个值（2026-12-03 实撞，v0.20.0 自动升级失败）

- **单个字符串有上限，与内存多少无关。** Bun（JavaScriptCore）一个字符串最长 2^31−1 个字符，超过即 `RangeError: Out of memory`。
  v0.20.0 的迁移回执导出把一次运行的全部逐行回执读进内存、把几个文件的全文嵌进一个 JSON 再序列化，大库上必然失败（本机复现：38 万条约 6 KB 的行处置，25.6 秒后失败，峰值 15.1 GB）。
  同类的上限还有 PostgreSQL 单个字段 1 GB、托管平台每次回调 32 MiB 的 base64。凡是随业务行数增长的数据，就不要把它做成一个字符串、一个缓冲、一个库值或一个日志工件：逐行写文件、边写边算摘要，库里只存清单。
- **声明成 `AsyncIterable` 不等于是流。** 元数据存储的读法当时是 `for (const row of await select(...)) yield …`：先一次读完整张表，再在 JS 里排序。查一个读法是不是真的流，看它每次往库里发的语句取多少行。
- **按键分页的条件只能写在「等值前缀之后」的主键列上。** 主键 `(run_id, a, b)`、按运行读：写 `run_id = ? AND (a, b) > (?, ?)`。把整组主键写进行值比较、另写 `run_id = ?`，SQLite 只按 `run_id` 定位、逐行过滤，每页都从头扫，整体平方级。改完用 `EXPLAIN QUERY PLAN` 确认计划里出现 `(run_id=? AND (a,b)>(?,?))`。
- **PostgreSQL 别给分页的 `ORDER BY` 加 `COLLATE "C"`。** 库的排序规则不是 `C`（新库沿用旧库的排序设置，常见 `en_US.utf8`）时主键索引用不上，每一页都要把剩下的行排一遍。不写排序规则，分页条件与 `ORDER BY` 自然用同一种排序，逐页结果与一次 `ORDER BY` 完全一致（实测 40 万行，无重复、无遗漏）。
- **页要按字节收，不只按行数。** 自动模式下一条行处置的明细可以是整行原文；页按行数取、看返回的字节决定下一页取多少，任何时刻持有的数据才有上界。
- **改了读出顺序，要查谁把这个顺序写进了持久的摘要。** 激活回执里的三组记录曾按读出顺序比摘要，换顺序后，旧版本写下的回执在新版本下会对不上；这类比较改成按多重集合比较。
- **V3 夹具的 `h.target` 会被换掉：装完目标库再取。** `installTargetFromTemplate` 在 PostgreSQL 且设了 `AW_TEST_FIXTURE_CACHE_DIR`（CI 设，本地默认不设）时，进程里第一条用例走「从集群模板克隆新库」：关掉旧连接，给 `h.target` 换一个新的。安装之前就把 `h.target` 存下来（典型写法是默认参数 `target = h.target`），这条用例就会用到已关的连接，报 `RFC-395 fixture connection is closed`；哪条用例先跑由随机种子决定，不设缓存目录则同一种子也复现不了（CI 47302160250）。本地复现带上 `AW_TEST_FIXTURE_CACHE_DIR=<空目录>`；包装 `h.target` 的观察连接要在每次调用时读 `h.target`。

## 读一组行不写次序：SQLite 上看着对，PostgreSQL 上改过的行会挪位（2026-12-23，RFC-733 实现门）

PostgreSQL 的 UPDATE 写出新的行版本，没有 `ORDER BY` 的扫描于是把改过的行排到后面；SQLite 一直按插入先后。定时任务、Webhook 端点、资源列表在 PostgreSQL 上因此“编辑一次就跳到最后”，反问看板每次轮询都写全部行，卡片会自己换位。
用例看不见：夹具按次序插入，也不改。

- 列表的次序写进语句，通常是 `(createdAt, id)`。一次导入的几行创建时间相同，有名字的先用名字分先后。
- 成批铸、以后要按 id 读回的，用 `monotonicFactory()`：同一毫秒里的 `ulid()` 是随机的，六个 id 恰好按次序的机会是 1/720。夹具若自己用单调工厂铸 id，会盖住这一点。
- 用例把行倒着插入再断言次序，漏写的在两个引擎上都会红。
- 只读一行、读完整体重排、只当集合用的，不需要次序。
- 给已有的列表补次序，先看它今天在 SQLite 上是什么样：同一时刻写入的几行（预置数据）要接着按那个样子排。设置页的运行时列表因此换过一次位置，默认的 `opencode` 跑到了第二行。
- `visual-regression-nightly` 只在改到前端或它自己的用例时随推送运行；后端改了列表次序，推送后手动 dispatch 一次，不要等夜间。

## RFC-627：CI 分层验证、排队治理与纯文档提交（2026-11-27）

- **多轮文档/设计修订先在本地攒批，收敛后再一次性推送。** 免费公开仓只有 20 个并发 Actions runner 槽；虽然 RFC-627 已将主 CI 收口为工作流级单并发组（去掉 `queue: max`，最多 1 个运行中 + 1 个最新待跑）并为严格 Markdown 纯文档走 `docs-only` 快速通道，每改一轮文档仍立即 `git push` 仍会频繁触发 `detect-changes` + `docs-fast-gate` 甚至打断排队节奏。设计门多轮修订在本地 `main` 逐轮提交，收敛（过设计门请批或收口）后再 `git fetch origin main && git merge origin/main && git push origin main` 一次推上。
- **主 CI 三档分流与兜底规则**：`ci.yml` 的 `detect-changes` 通过 GitHub API 查最近 200 条已完成的 `main` push 绿灯 run，取最近绿灯祖先与当前 HEAD 的 `--no-renames` diff 判定档位（`docs-only` / `standard` / `full`）；只要 API 不可用、祖先距 HEAD 超 200 提交、非祖先或 diff 为空，一律 fail-closed 降级到 `mode=full` 且 `links_base_sha=ALL`。
  - `docs-only`：仅修改根目录文档（`STATE.md` / `CLAUDE.md` / `AGENTS.md` / `README*.md`）与 `design/` / `docs/` / `proposal/` 下非契约 `.md`（显式排除 `table-mapping.md`、`schema-contract.md`、`docs/crewstation-automation.md`）时触发，只跑 `docs-fast-gate`（Lychee 本地+变更外链 + 19 个后端文档契约测试 + 2 个 shared 文档契约测试），跳过 `ci-work.yml` 的整个计算矩阵（全跑时 `standard` 17 台机器，`full` 25 台）。主 CI 上一次是绿的时候，一次纯文档推送一共起这些，都在 Linux 上：主 CI 的分档、`docs-fast-gate`、`CI required` 三个作业；`e2e-macos` 的判断作业 `decide`；主 CI 绿了之后 `ci-timings.yml` 照例起一次，认出是纯文档就什么都不收。`decide` 说要跑时才多一台 macOS 机器：没有可用的基线（最近 200 个提交里没有一次真正通过，或查不了），或者上一次 macOS 通过之后积下了要在 macOS 上跑的改动，例如前一次推送没分到机器。
  - `standard`：常规代码提交走 4 片 SQLite 核心后端（`run-backend-shard.ts --tier=core`，仅 shard 1 装 `opencode`，无 `--coverage`）+ 37 文件增强型真 PostgreSQL 双引擎门禁（`test-backend-postgresql`）+ 前端/构建/E2E（Ubuntu 与 Windows）。macOS 端到端不在主 CI 里，由单独的工作流 `e2e-macos` 跑，自带基线（RFC-742）。
  - `full`：触及迁移/持久化/平台内容迁移/全部模块与平台 `schema.ts`/双引擎夹具/任一迁移测试/CI/锁文件时自动触发，在 `standard` 基础上加跑 8 片真 PostgreSQL 双引擎完整迁移矩阵（`test-backend-migration`）；也可在 Actions 里手动 `workflow_dispatch`（默认 `mode=full`）对任意 `main` 提交强制补跑完整验证。每日 02:00 UTC 的 `backend-full-nightly.yml` 跑全套 16 片双引擎 + `--coverage` + Codecov。
- **仓库根 `bun test` 会静默跳过 `packages/shared/tests/*`**：根目录 `bunfig.toml` 固定 `[test] root = "packages/backend/tests"`，在仓库根执行 `bun test packages/shared/tests/xxx.test.ts` 会 0 条用例且退出码 0。跑 shared 测试必须用 `bun run --filter @agent-workflow/shared test -- tests/xxx.test.ts`（`docs-fast-gate` 已拆分为独立步骤）。
- **无 `--shard` 调用 `bun test --timings=<out> --update-timings` 会合并已有文件**：包装脚本 `scripts/ci/run-backend-shard.ts` 在启动前先删除目标 `timingsOut`，并在 0 退出后校验写出的文件键集与本片规划清单严格相等，避免静默漏跑或混入旧分片数据。

## RFC-633：运行统计投影的双引擎与并发陷阱（2026-11-30）

- **PostgreSQL `text` 列不允许 NUL (`\u0000`) 字节**：复合键（如 `observation_unit_facts` 的 `row_key` / `k_instance`）在 SQLite 中可用 `\u0000` 拼接且不会报错，但在 PostgreSQL UTF-8 库上写入直接报 `PostgresError 22021: invalid byte sequence for encoding "UTF8": 0x00`（RFC-746 起参数里的 NUL 在两种引擎上都换成 `�`，不再报错，键却变了样）。凡会落库的复合键分隔符统一使用 ASCII Unit Separator `\u001f`。
- **SQL 三值逻辑下的 `<> 'interrupted'` 会静默漏掉 `NULL`**：`observation_units` 中 `non-unit` 行的 `status` 为 `NULL`；保留期清理语句若写成 `o.status <> 'interrupted'`，在 SQL 三值逻辑下求值为 `UNKNOWN`（即 `FALSE`），导致 `non-unit` 永远不被清理。对可空枚举做排除条件时务必显式写 `o.status IS NULL OR o.status <> '...'`。
- **按行 diff 写回时，跨类别共用递增 `seq` 会导致无关行批量误判为变更**：`flattenUnit` 若对所有 fact 类别共用同一个 `order` 计数器，新增一条 `run` 行会使后续 `call-slice` / `failure-code` 的 `seq` 整体偏移，触发不必要的全量删插。`seq` 必须按 `kind` 独立计数。
- **统计读 Worker 必须被动构造并随 provider session 暂停/恢复**：SQLite 模式下读 Worker 打开只读连接；若在组合根装配期就立即 `new Worker(...)`，一方面违背被动组合契约，另一方面在数据库迁移冻结窗口会持有打开的文件句柄或竞态。经 `startPaused: true` 延迟启动，挂进 `DAEMON_INSTANCE_JOBS`（最先启动、最后暂停）与 `DAEMON_CLOSE_PARTICIPANTS`，并在迁移冻结时 `pause()` 排空关闭连接。
- **异步测试中发 WS 帧前先等初始查询进入 `idle`**：配合 `cancelRefetch: false` 的 WS 失效 hook 在初始请求仍在途时不会取消在途请求；组件测试在 `expect(fetchCalls).toHaveLength(1)` 后还需等待 `client.isFetching() === 0` 再推 WS 帧，避免把“首轮刚发出尚未回包”的时序竞态误判为逻辑缺陷。

## 前端 `dom-shared`（`isolate: false`）：上一个测试文件留在 react-dom 里的状态会让下一个文件失败（2026-12-02 CI 实撞）

- **症状**：`tests/form.test.tsx` 的「TextArea preserves ref forwarding and the typed field allowlist」在前端分片里红，`expect(onSelect).toHaveBeenCalledTimes(1)` 得到 0 次。单跑这个文件必过，被推送的提交也没有碰它、它测的组件、`vitest.config.ts` 与 `tests/setup.ts`（`3a44be2aa`，run 46883743793 的 `Frontend tests (ubuntu-latest shard 2/2)`，种子 `1796215362728`；同一分片其余 4,049 个用例通过）。
- **机理**（三处都读了源码，并在仓库外的临时项目里用同一套依赖版本复现）：
  - `@testing-library/react` 的 `fireEvent.select` 发完原生 `select` 后会 `node.focus()` 再补一个 `keyUp`，`onSelect` 是 React 的 SelectEventPlugin 在这个 `keyUp` 上合成的（`node_modules/@testing-library/react/dist/fire-event.js:41-55`）。
  - SelectEventPlugin 有一个模块级的 `mouseDown` 标志：`mousedown` 置真，只有 `mouseup` / `contextmenu` / `dragend` 复位；为真时不合成 `onSelect`（react-dom 19.2.6，`node_modules/react-dom/cjs/react-dom-client.development.js:3707`、`:19661-19667`，声明在 `:25435-25438`）。
  - `dom-shared` 项目是 `pool: 'threads'` + `isolate: false`（`packages/frontend/vitest.config.ts`，RFC-634 / RFC-635 起），同一个 worker 里先后跑的测试文件共用一份 react-dom。前一个文件最后一次鼠标事件如果是没有配对的 `fireEvent.mouseDown(...)`，标志带着真值进入下一个文件。
  - 文件顺序每次随机（`vitest run --sequence.shuffle`，种子取当时的时间），撞不撞上取决于那一次的种子和 worker 分配——所以它在别人的提交上绿、在一个无关的提交上红。
- **范围**（2026-12-02 在 `3a44be2aa` 上数）：`packages/frontend` 里有 73 个测试文件用了 `fireEvent.mouseDown`，且全文没有 `mouseUp` / `contextMenu` / `dragEnd` / `userEvent`；依赖 `fireEvent.select` 的有两个文件，`tests/form.test.tsx` 在 `dom-shared`（会中招），`tests/workgroup-room.test.tsx` 在 `dom-isolated`（不会）。
- **定位配方**：从失败分片的日志里取种子和排在受害文件之前的 `dom-shared` 文件，按原顺序放进一个 worker 重放，再对半、逐个缩小。重放要一个按给定顺序排文件的 sequencer——仓内的 `WeightedShardSequencer` 会按种子重排文件，命令行只能决定跑哪些文件、决定不了先后。把下面的配置放在**仓库外**的目录里（旁边建一个指向 `packages/frontend/node_modules` 的 `node_modules` 软链，让 `vitest/config` 解析得到；直接用绝对路径 import vitest 的 `dist` 会在启动时报 `tinyrainbow … is not a function`）：

  ```ts
  import { mergeConfig } from 'vitest/config'
  import { BaseSequencer } from 'vitest/node'
  import base from '<仓库绝对路径>/packages/frontend/vitest.config.ts'

  const ORDER = (process.env.REPRO_ORDER ?? '').split(',').filter((entry) => entry.length > 0)
  const rank = (spec: { moduleId: string }) => {
    const index = ORDER.findIndex((entry) => spec.moduleId.endsWith(entry))
    return index === -1 ? ORDER.length : index
  }
  class ListSequencer extends BaseSequencer {
    override async shard<T>(files: T[]) {
      return files
    }
    override async sort<T extends { moduleId: string }>(files: T[]) {
      return [...files].sort((a, b) => rank(a) - rank(b))
    }
  }
  export default mergeConfig(base, {
    test: {
      sequence: {
        sequencer: ListSequencer,
        shuffle: { files: false, tests: true },
        seed: Number(process.env.REPRO_SEED),
      },
    },
  })
  ```

  在 `packages/frontend` 下跑：`REPRO_SEED=<种子> REPRO_ORDER=<逗号分隔的文件> ./node_modules/.bin/vitest run --config <上面的文件> --root . --project dom-shared --maxWorkers=1 <同一批文件>`。这次 26 个文件一次重放即红；逐个排在 `tests/form.test.tsx` 之前时，25 个里有 3 个让它红：`tests/canvas-edge-inspector.test.tsx`、`tests/rfc616-settings-process-insight.test.tsx`、`tests/intent-list-inline.test.tsx`，各有一处没有配对的 `fireEvent.mouseDown`。
- **判据**：前端分片里红的是一个与本次改动无关、单跑必过的 DOM 用例时，先看它在不在 `dom-shared`，再看日志里排在它前面的 `dom-shared` 文件。这类红不是“重跑就过了”可以打发的，也不是推送者的缺陷：按上面的配方几分钟能拿到证据，归因到共享模块状态。
- **修法**（2026-12-02，用户把 RFC-635 交给发现它的会话之后）：在共享的 `tests/setup.ts` 里统一处理——每个用例结束、每个文件前后，对一个专门留着的 React 根的容器发一次 `mouseup`，把标志复位（`releaseReactPointerState`；React 只听得到自己根里的事件，所以要有一个根；每个 worker 一个，不挂到页面上）。这是 `dom-shared` 自己的职责：共享模块的项目由 setup 负责把跨文件状态还原，RFC-634 修 i18n 语言泄漏时走的也是这里。没有选“让受害用例自保”或“给 73 个文件补 `mouseUp`”，那两种都挡不住以后新写的。回归锁：`tests/rfc635-shared-dom-react-pointer-state.test.tsx`（用修复前的 setup 跑会红）。
- **同类**：凡是测试依赖 react-dom 或别的第三方模块的**模块级**状态（这里是 `mouseDown`，同一个插件里还有 `activeElement` / `lastSelection`），在 `isolate: false` 的项目里都要自己先把状态置到已知值，不能假设“上一个文件收拾过”。

## 前端整套用例不要只给一个 worker：`dom-isolated` 的文件之间会互相影响（2026-12-29 本机实撞）

- **症状**：`vitest run --maxWorkers=1` 跑整套 935 个文件，`dom-isolated`（`vmThreads`，`isolate: true`）里 11 个文件、99 条红，都与当时的改动无关：`parent.init is not a function` 占三十条，其余多是找不到本文件用 `vi.mock` 换上的替身（`breakdown-stub`、`split-stub`、`calls-stub` 之类）。
- **核对过的**：只拿这 11 个文件、仍给一个 worker，红 2 个文件 5 条，在没有改动的旧代码上一模一样；给两个 worker，11 个文件 264 条全过，整套 936 个文件也没有这一类红。从症状看，是上一个文件换掉的模块留给了下一个文件；没有往 vitest 里追。
- **做法**：本机跑整套至少给两个 worker（`bun run test:gate` 就是两个）。只给一个 worker 的跑法留给上一节那种“按次序重放 `dom-shared`”。一个 worker 下的红，先用两个 worker 跑同一批文件，再谈归因。

## 前端：传送到 body 的弹层超出视口，会把整页横向滚走（2026-12-02 用户实报）

- **症状**：运行观测页点开“只看…”，整页往左移了 77 像素，侧栏被切掉一截，弹层收起才复原（用户原话“弹出的时候会把界面压坏”）。1280、1024、390 三种宽度都一样，手机宽度下移了 97 像素。
- **机理**：`Select` / `MultiSelect` / `UserPicker` 的列表经 `AppPortal` 传送到 body，`position: absolute`，坐标由 `hooks/usePopoverPosition.ts` 从触发器的矩形算出。原来只做了上下方向的避让（放不下就翻到上面），左右方向固定从触发器的**左**边缘起。列表的宽度跟内容走，比触发器宽、触发器又贴着页面右边时（“只看…”是 75 像素的按钮配 207 像素的列表），列表有一截落在视口之外。它是文档里的绝对定位元素，文档因此变宽；组件随后把焦点交给列表里的搜索框，浏览器为了让获得焦点的元素可见，把整页横向滚了过去。
- **修法**（都在共享原语里，三个组件一起受益）：
  - `usePopoverPosition`：列表从触发器左边缘起放不下时，改为与触发器的**右**边缘对齐，并且无论多宽都不出视口；列表是由第一次定位触发的那次渲染挂上去的，所以在**同一次提交**里再量一次（无依赖的 `useLayoutEffect`），不等下一帧——它挂上去之后马上就要拿焦点。
  - `.select__listbox`、`.user-picker__results`：`width: max-content` 加 `max-width: calc(100vw - 32px)`。绝对定位而没有自己宽度的盒子，宽度会被挤成“`left` 右边剩下的空间”；位置又是按宽度算的，往左一挪它就变宽、再挪、再变宽，每一步是一次同步重渲染。给它一个不随位置变的宽度，一次就收敛。
- **判据**：弹层、提示、菜单一类“传送到 body 再手工定位”的东西，自查两件事——贴着视口的四条边各打开一次，看 `document.documentElement.scrollWidth` 有没有超过 `clientWidth`、`scrollX` 是不是还为 0；宽度有没有依赖位置。`position: absolute` 的弹层出界会撑大文档，`position: fixed` 的不会，但同样会被焦点滚动带出问题。
- **回归锁**：`tests/use-popover-position.test.ts`（定位规则、同一次提交内完成、样式里的宽度规则）与 `e2e/rfc630-observability-aspects.spec.ts` 的「the "only" picker opens inside the viewport…」（桌面与手机宽度下列表在视口内、页面没有横向滚动）。

## 托管验收时的 CI 排队、分档与归因（RFC-635 接手验收，2026-12-02）

- **macOS 的托管机器是瓶颈，“没分到机器”不是用例失败。** 标注是 `The job was not acquired by Runner of type hosted even after multiple attempts`，作业排队约半小时后被取消，结论是 `cancelled`，日志为空。这次一天之内先后有 15 个作业这样被取消（主 CI 的 macOS 构建 5 次、`backend-macos-nightly` 7 片次、`e2e-webkit-nightly` 的构建 1 次、`release-upgrade-nightly` 的 macOS 验证 2 次），同一个作业最多连着两次没分到。一口气触发十几个工作流时最严重，但只有一个 macOS 作业在排队时也发生过。处置：含 macOS 的工作流**逐个**触发；被取消的用 `gh run rerun <run> --failed` 只补没跑起来的作业——这是取证，不是“重跑就过了”（见上文「job 根本没跑起来」一节）。**macOS 端到端（`e2e-macos`）除外**：平时只登记“缺证据”，由下一次推送自动补跑，只有 RFC 收口或发版缺这份证据时才手动触发（`CLAUDE.md` 文首第 4 条的值守规则）。
- **主 CI 的并发组一次只有一个在跑、一个在等。** `ci.yml` 的 push 运行共用一个组、`cancel-in-progress: false`：新推送排在后面等；再推一次，**前一个还在等的会被取代**。想让某个提交有自己的一次运行，要等上一次运行开始之后再推。手动触发（`workflow_dispatch`）各自独立成组。夜间类工作流多数是按工作流分组、`cancel-in-progress: true`：同一个工作流再触发一次会取消正在跑的那次。
- **分档的基线是“最近一个 push 运行全绿的祖先提交”，不是上一个提交。** 上一次运行只要没绿（哪怕只红了一个作业），下一次推送就按累计差异分档，本来该走“纯前端”“定向单测”的提交会升到更全的档位。macOS 没分到机器曾是常见的原因；RFC-742 把 macOS 端到端移到 `e2e-macos` 之后，主 CI 没有 macOS 作业，不再因此升档。要给某个档位取托管样本，得先让基线变绿。`gh workflow run ci.yml -f mode=auto` 会对当前 HEAD 按同样的规则重新分档，补跑让祖先变绿之后可以用它取样本，不用再造提交。本地想知道一组路径会落在哪一档：`classifyChangedPaths(paths)`（`scripts/ci/classify-ci-changes.ts`）。
- **macOS 机器是 3 核、7 GB（Ubuntu 是 4 核、16 GB）：同一批用例在 macOS 上慢一个数量级时，先量内存，不要先动并发。** `backend-macos-nightly` 改成 6 片多 worker 之后分片 2 一直红，红的是读全仓源码的用例各自 15～30 秒的超时。我先把 worker 从 3 降到 2，下一次照样红，而且更慢（那一批 753 秒，原来 618 秒）——方向错了。真正的原因用一条命令就量得出来：`/usr/bin/time -l bun test <那一批文件>` 的 `peak memory footprint`。分片 2 的共享只读批（206 个文件一个进程）峰值 4.5 GB，其中 `rfc629-shared-program-guards` 一个文件就要 3.5 GB（它建两个带类型检查器的 TypeScript program），去掉它是 2.4 GB，普通隔离批只有 0.6 GB。7 GB 的机器上它旁边还跑着别的 worker，于是换页，同一批在 64 GB 的机器上只要 68 秒。`bun --smol` 降不下来（4.8 → 4.7 GB），说明是活对象不是垃圾。
  - **不隔离的批里，文件的模块级状态要活到进程结束。** 一个文件在 `beforeAll` 里建的大对象，只要挂在模块变量上，后面两百个文件跑完之前都不会释放。往共享批的名单里加文件时，除了“只读、无副作用”，还要看它单独跑要多少内存。
  - 处置在 `scripts/ci/run-backend-shard.ts`：`MEMORY_HEAVY_BACKEND_TEST_FILES` 里的文件，在内存不足 12 GB 的机器上先单独跑完，再启动 worker（`splitMemoryHeavyUnits`）；Ubuntu 上调度不变。每批的汇总行带 `peak rss`，以后哪一批长大了直接看得到。
  - 排查顺序：同一批在别的平台上耗时多少 → 这一批的进程峰值内存与机器内存 → 才轮到并发数与逐条上限。
- **一个分片里几条不相干的用例一起超时，先比同一批用例在上一次绿的运行里的耗时。** 这次 Windows 全量端到端的分片 3/4 红了 1 条、另有 2 条重试才过；把 132 条用例与上一次绿的运行逐条相比，耗时的中位数是 1.44 倍，连纯接口的用例也一样慢，同一提交的其它分片与其它系统都不慢——是那台机器慢，不是提交引起的。反过来，如果只有某几个规格变慢，或者同一提交的各个分片都慢，就该回头看改动。
- **`beforeAll` 里并发预跑、用例只断言存下来的结果时，重试救不了超时。** 钩子里的工作在重试时会在同一台机器上原样再做一遍。这种结构下单个任务的等待上限要按慢机器留余量，并且失败信息里先写最有判别力的字段：等待任务结束的助手原来把整行任务（含整份工作流快照）拼进错误信息，CI 日志在状态字段之前就截断了。
  - **同一种结构有几份，就一起改。** 我先只把工作流矩阵的上限从 45 秒放到 120 秒；同一天运行时矩阵在另一次夜间里以同样的方式超时（`e2e-cross-os-nightly` run 46978226995，Windows 分片 3/4），这次重试过了，于是它成了「重试才过」的用例——运行是绿的，但计时刷新按规则拒收有重试的数据（`retried-tests`），当晚的基线没法更新。现在四个矩阵助手共用 `e2e/helpers/workflowMatrix.ts` 里的 `PREFETCH_TASK_WAIT_MS`。
  - **夜间是绿的也要看有没有 `flaky`。** `gh api repos/<repo>/actions/jobs/<id>/logs | grep -E '[0-9]+ flaky'`；计时刷新产物里的 `e2e-test-timings.json.status.json` 会写明 `status: skipped`、`reason: retried-tests` 和是哪个文件。
- **作业多的运行，`gh run view <id> --json jobs` 会连续 502。**（2026-12-04 实撞，`actions/runs/<id>/jobs?per_page=100` 六次都是 502。）按提交取每个作业的结论改用
  `gh api 'repos/<owner>/<repo>/commits/<sha>/check-runs?per_page=50'`（名字、结论、所属运行都在）；单个作业的步骤用 `gh api repos/<owner>/<repo>/actions/jobs/<job-id>`，日志用同一路径加 `/logs`。
  被运行机超时取消的作业可能根本没有日志（返回 `BlobNotFound`）：这本身说明作业没有正常跑完，此时只重跑失败作业是取证（macOS 端到端除外，按 `CLAUDE.md` 文首第 4 条的值守规则：步骤数为 0 的平时只登记，跑起来之后超时的是真红）；同一提交本机能跑通、重跑也通过，才能判成运行机问题。
- **作业起不来时先看一眼 GitHub 状态页。** `curl -s https://www.githubstatus.com/api/v2/summary.json`：这次下午 Actions 是 `major_outage`（“部分工作流可能延迟或无法启动”），此前几个小时 macOS 作业已经陆续分不到机器。故障期间补跑只会再被取消一次，等状态恢复再补。
- **PostgreSQL 上“先批量写入、马上查询”的用例，计划取决于自动统计恰好什么时候来。** autovacuum 每分钟看一次库；它的 ANALYZE 如果落在夹具“清空之后、写入之前”，表就被记成空表，之后几百行上的查询全按空表规划，直到下一次自动统计。`rfc311-perf-guards` 的过滤视图因此从 13 毫秒变成 6～14 秒一次，塌方探测器在没有任何查询变化时报红（CI run 46383978103、46913454862；RFC-615 加的诊断里 `last_autoanalyze` 正好落在慢样本与快样本之间）。复现办法：关掉 autovacuum，在那个时刻手工执行一次 `ANALYZE`。量耗时的用例在写完语料后自己 `ANALYZE` 一次；只验结果的用例不受影响，但遇到“同一条查询偶尔慢几个数量级”先查统计信息的时间戳。
- **被作业级 `if` 跳过的矩阵作业，在 jobs API 里只有一条、名字是没展开的表达式。** 例如 `Full CI / Playwright e2e (${{ matrix.os }} shard ${{ matrix.shard }}/${{ matrix.shards }})`，当时 macOS 与 Windows 各一条、名字一模一样（RFC-742 之后主 CI 只剩 Windows 一条）；不会出现 `macos-latest shard 1/2` 这样的名字，也不会按分片数列出。`ci-timings.yml` 按操作系统名去数“被跳过的跨系统作业”，在第一次真实的纯前端运行上一个也数不到（run 46913172325 → 计时刷新 46914422530 失败）。原来的用例喂的是 `e2e-macos` 这种作业 id，托管 API 对这类运行从不返回它。**凡是按作业名判断运行形态的脚本，用例里的作业名要从真实运行的 `gh api repos/<repo>/actions/runs/<id>/jobs` 里抄**；验证时可以把脚本从工作流里取出来，配一个只回放这份 JSON 的假 `gh` 跑一遍。
- **GitHub 故障期间发起的补跑会卡死。** `gh run rerun <run> --failed` 在 Actions 故障时被接受，但新一轮一直没建出来：运行显示 `queued`、`run_attempt` 不变，`gh run cancel` 说「已完成，不能取消」，再补跑说「已在运行」，强制取消接口回 409「re-run that has not yet queued」。这次的这种运行在状态页恢复两个多小时后仍然如此。它不会自己好，但也不占主 CI 的并发组（随后推送的提交照常起了新的运行）——往下推一个提交，用新的运行取证，并在记录里写明前一个提交的运行停在哪一步。
- **Playwright 的 `beforeAll` 钩子用配置里的超时，不用文件顶层 `test.setTimeout` 的值。** `playwright.config.ts` 是 90 秒；规格文件顶上写 `test.setTimeout(180_000)` 只对用例生效，钩子仍是 90 秒。钩子里的助手如果自己要等 90 秒 + 90 秒 + 60 秒，慢机器上钩子会先被掐掉，报的是笼统的「beforeAll hook timeout of 90000ms exceeded」，助手里写好的诊断信息一句也出不来（`e2e-cross-os-nightly` run 47001613404，macOS 分片 4/4，重试时同样的准备不到 60 秒）。在钩子里面调 `test.setTimeout(...)` 才是给钩子设的；钩子的预算要大于它里面各个等待的上限之和。
- **`page.route` 的回调里 `route.fetch()`，页面关掉时会抛错，把断言全过的用例判成失败。** 用例结束时如果还有被拦截的请求在途，回调以 `Target page, context or browser has been closed` 失败（run 46995582033，Windows 分片 3/4）。回调里只放过这一种错误，其余照常抛；或者在用例结束前 `await page.unrouteAll({ behavior: 'ignoreErrors' })`。
- **`process.kill(pid, 0)` 成功不等于进程还在运行；文件存在不等于写完了。** 两条 `system-mocks` 的既有用例这次各在 `lint` 作业里红过一次：一条等「服务记录文件存在」就去 `JSON.parse`，读到的是 `writeFileSync` 刚建出来的空文件（run 46983315277）；一条用信号 0 判断孤儿进程是否退出，而已经退出、还没被接管者收走的进程（`ps` 里的 `Z`）对信号 0 照样成功（run 47001781365，那一次到底是不是这种情况没有留下证据）。等的应该是「内容能解析」「`ps -o stat=` 为空或以 `Z` 开头」，并且失败信息里带上能判别的东西（状态、对方打印的输出）。
- **macOS 上 `bun test` 的并发用例里，子进程的退出可能收不到。** `rfc213-restore` 被改成 `test.concurrent` 之后，macOS 夜间不时有一条卡满超时，被当成“排队慢”把上限从 30 秒放到 90 秒——卡住的那条就改成卡满 90 秒。实际是某个 `tar` 子进程已经退出（`ps` 里是僵尸进程），而 `await proc.exited` 永远不返回。判断“慢”还是“卡死”的办法：
  - 看耗时是不是**正好等于上限**（`[90002ms]`），以及把上限加大之后它是不是跟着变大；
  - 卡住期间看测试进程的子进程：`ps -Ao pid,ppid,stat,command | awk '$2==<pid>'`，状态 `Z` 就是已退出没被收走；
  - 在 `Bun.spawn` 外面临时包一层，打印 `spawn pid=…` 与 `exit seen pid=…`，缺后半句的那个 pid 就是它。
  本机（macOS、Bun 1.4.3）`bun test --isolate --randomize --seed=4242 --timeout=15000 tests/rfc213-restore.test.ts` 每次复现，三条用例同时跑就够；同样的用例体放进普通 bun 进程同时跑、三份真实备份同时做都不卡，Ubuntu 的 CI 上没出现过；运行时里的确切触发条件当时没有查到，2026-12-31 查清了：旁边的用例在 `.rejects` 里等，见“在匹配器里等”一节，Linux 上同样会。处置是这份文件不再并发（17 条约 8 秒）。
  **给会起子进程并等它结束的用例加 `test.concurrent` 之前，先把文件里的 `.rejects` / `.resolves` 换成先等出结果再断言**（有规则拦着）；其余 14 个这样的文件当时本机逐个跑过，没有卡住。

## 只在 tag 上跑的发版门，平时没有任何实跑证据（2026-12-02，v0.20.0 发版前复核）

- `release.yml` 的 `upgrade-gate` 只在推 `v*` tag 时运行。RFC-398 落地（10-31）之后没有推过 tag，所以这个作业一次都没跑过，而主 CI 与夜间一直是绿的。
  它与夜间共用校验器（`scripts/release-upgrade/verify.ts`），但有三处夜间不覆盖：`registry.ts --check --candidate <tag>` 与
  `release-upgrade.ts preflight --tag <tag>` 两条命令只出现在这个作业里；Linux 上它把门集合的全部版本、五种变体放在**一个作业**里串行（夜间是一版一个作业）；
  它的 `timeout-minutes` 单独设置。
- 发版前把它当成没跑过的代码来核：本地跑一遍那两条命令（`--candidate` / `--tag` 填将要推的 tag；需要完整的本地 tag 与 `gh` 读权限）；
  从最近几次夜间的 `release-upgrade-linux-<版本>` 产物里把门集合各版本的 `durationMs` 加总，加上约 2.5 分钟的固定开销（检出、登记校验、风格检查、下载），
  对照 `timeout-minutes`。2026-12-02 这样算出 Linux 一格 26.5～30 分钟，而时限是 30 分钟，已改为 60（RFC-398 design §7.8 的更正）。
- 当时门的集合固定是 8 个版本（`registry.ts`：v0.1.0、v0.10.0、v0.16.3、v0.18.10、v0.18.18、v0.18.19、v0.19.2 加最新登记的那一个；新版本登记后替换上一个最新版），
  其中 PostgreSQL 变体最慢（v0.18.18～v0.19.2 每版 2～4 分钟）。这里原先写的是“每发布一个版本就多一个版本、这个数会继续涨”，那是从 README 里一句
  “最新登记版恒被选中”推出来的，没有去读选择规则；登记 v0.20.0 时看到 v0.19.3 被换出门的集合才发现写错。
  RFC-749 起是三个：底线以上最早与最新登记的各一个，加旧格式的最后一个（v0.19.2，只证明它被拒绝、经过 v0.20.1 升得上来）。上面的耗时还没有按新的集合量过。
- **当天就撞上了**：第一次推 `v0.20.0`（run 47018456203），Windows 一格 3 分钟处红在策略用例 `.github/scripts/release-upgrade.test.ts`——
  一处工作目录写成了文件 URL 的 `pathname`，在 Windows 上是 `/D:/a/…`，`git` 起不来，于是每个 tag 都读成“没找到”。升级验证还没开始。
  这个用例与后面的风格检查都与操作系统无关，平时只在 Linux 上跑（夜间的 plan 作业、主 CI 的 format／lint），发版门的另外两格是它们在那两个系统上唯一的运行。
  处置：用例改用 `REPO_ROOT`，并加一条守卫（发版工具里不得从文件 URL 的 `pathname` 取路径）；发版门里这两步只在 Linux 一格跑；
  tag 移到修好的提交重新推。release 当时是草稿，没有公开过。给只在发版时运行的作业加步骤前，先问一句：这一步平时在这个系统上跑过吗？
- **实测**：上面按夜间逐版相加估的 26.5～30 分钟，当天三次实跑是 22.0、25.6、28.7 分钟——同一批场景三次之间相差近 7 分钟，最慢的一次离原来的 30 分钟时限只有 1.3 分钟。
  “会超时”在发版前只是推算，写的时候就该标成推算；实跑证明这条线确实贴得太近。
- **门当时还依赖一个仓库外的状态：草稿 release `upgrade-fixture-binaries`**（已撤回的 v0.19.3 的三个二进制；RFC-749 起没有工具再用它）。第二次推 tag 的运行（47021348398）里它在中途消失了：
  macOS 一格 02:48Z 还取得到，Windows 一格 03:03Z 取不到（改为按 tag 构建，仍通过），Linux 一格 03:06Z 以 `release not found` 失败。
  仓库里的工作流与工具对它都只读，这段时间也没有任何修改 release 的命令，原因没有查明。草稿 release 在 Releases 页面上和要发布的草稿排在一起，
  标题里的 “(not a release)” 挡不住被当成残留清掉。当时从 v0.19.3 那次主 CI（run 41157876045，artifacts 留到 2027-01-29）重建草稿并上传，再 `gh run rerun <run> --failed`。
  教训：门要用的东西放在会被人当残留清掉的地方，就得另存副本，并写下怎么恢复。
- 移动一个还没公开的 tag 是安全的：草稿 release 认 tag 名，不认提交；`create-release` 见草稿已在就原样保留，写进去的标题与说明都不丢。
  草稿的网页地址（`…/releases/tag/untagged-<hash>`）每次编辑都会变，不要记它。
- 门失败的后果是 release 停在草稿、不公开，已安装的用户不受影响。偶发失败按值守规则登记（7 天内第二次出现就要修），发版可以先重跑失败的作业（候选产物是本次运行的 artifact，重跑时还在）；
  要改工作流或代码才能过的失败则不行：tag 指向那次提交，工作流文件也取自那次提交，修好之后要把 tag 移到新提交再推一次。

## 别改正在执行的 bash 脚本文件（2026-12-02 实撞）

bash 不是把脚本读完再执行，而是执行到哪读到哪，按**字节偏移**续读。脚本跑着的时候往文件前面插入内容，bash 做完当前命令后会从原来的偏移继续读，
落在新文件里一个不相干的位置，把那里的文本当命令执行。实撞：一个演练脚本正在跑它的阶段 A（约 4 分钟，整个 `case … esac` 已读入），这时往文件前部加了一个新阶段；
原文件末尾的偏移于是落进了另一个阶段的正文中间，阶段 A 结束后 bash 会接着执行那段正文的后半（删目录、起服务）。发现时阶段 A 还没结束，把文件改回原来的字节后它正常退出。

做法：长时间运行的脚本要改就改副本（改 `x.next.sh`，等进程退出再换名）；或者把脚本主体包进函数、最后一行才调用，这样 bash 在开始执行前已经把整个文件读完。

## 共享进程里的守卫：模块级留下的东西活到进程结束；在大内存机器上量峰值要先把内存设成 runner 的（2026-12-22，分片 2/4）

- **现象**：主 CI 的后端核心分片 2/4 反复被 runner 关机打断，或跑满 15 分钟而没有日志。两个各约 93 个文件的共享单元在 16 GB 的机器上同时跑，各占 7～9 GB；没有哪个守卫单独看特别重。
- **原因**：同一份模板复制了 38 次，每份都在模块级留一张“路径 → 全文”的表（源码、用例与 e2e 合计约 145 MB），进程结束前不释放；同一个文件又按各守卫的路径写法（仓相对、绝对、省去 `packages/backend/src`、省去扩展名）各解析一遍，每多一种写法就多一整份后端语法树（约 0.5 GB）；
  全部用例的语法树（1.1 GB）只被两三个扫描器各用一次，却一直留着。
- **写守卫时**：要全文用 `census.ts` 的 `repositoryText(abs)`，要语法树用 `sourceUnit(path, text)` 或 `cachedSourceUnit(abs)`，不在模块级自建全文表（`rfc294-guard-corpus-sharing` 会拦）；扫全部用例的先按文本筛、再解析，筛子要是判据的超集（转义写法也要放行去解析）。
- **找谁在占**：给 `bun test` 加 `--preload`，在 `afterEach` 里看到 `Bun.main` 变了就 `Bun.gc(true)` 并记下 `bun:jsc` 的 `heapStats()`，相邻两次之差就是那个文件留下的；边跑边写盘，`bun test` 里 `process.on('exit')` 不触发。对象数几乎不涨而内存涨，多半是大字符串。
- **量峰值要按 runner 的内存**：JavaScriptCore 按机器内存决定多久回收一次。64 GB 的 Mac 上同一个单元能到 11 GB，加 `BUN_JSC_forceRAMSize=16766000000` 是 7～9 GB，与 CI 日志里的 `peak rss` 相符。不加就会把“回收得晚”当成“占得多”，前后对比也不可信：
  这一条的前一轮就因此误判了主因，还把“降了 3～4 GB”写进了提交说明。

## “吃内存的测试文件”清单要靠全量普查，不能只量出事的那一个单元（2026-12-03，`backend-macos-nightly` 47027947903）

- **现象**：RFC-635 验收时让 3.5 GB 的 `rfc629-shared-program-guards` 在小内存机器上先单独跑（`MEMORY_HEAVY_BACKEND_TEST_FILES`），macOS 后端夜间随即 6/6。
  第二天夜里又红：第 6 片一个 103 个文件的共享单元里，`rfc629-ci-optimization-invariants` 的一条读全仓源码的用例跑了 32.9 秒，超过 30 秒上限（前一天的绿跑里是 12.7 秒）。
- **原因**：这个文件单独运行就要 3.4 GB，却不在清单里。当初只量了出事的那个单元，把它里面最重的文件拿出来就收工了；这个文件当时排在另一片，侥幸通过。
  计时基线一刷新（`7c556d64b`），分组变了，它换到一个与别的 worker 同时运行的共享单元里，7 GB 的机器开始换页。单元日志里的 `peak rss` 只有 2.5 GB——**内存不够时 RSS 会被压低，看不出真实需求**。
- **处置**：对五个共享池的全部 2,552 个文件逐个单独运行并量峰值内存。结果：2 GB 以上只有这两个（3,550 与 3,402 MB），第三名 `rfc294-architecture-preflight` 1,722 MB，另有 16 个在 1.0～1.25 GB。清单补为两个文件。
- **怎么重做这次普查**（改了共享池、或夜间又出现“读源码的用例在 macOS 上超时”时）：

  ```bash
  # 文件清单：scripts/ci/backend-shared-pool.ts 导出的五个 *_FILES 数组。逐个单独跑，六路并行约十几分钟。
  cd packages/backend
  AW_TEST_PROVIDERS=sqlite AGENT_WORKFLOW_HOME="$(mktemp -d)" /usr/bin/time -l bun test --isolate ../../<文件路径>
  # macOS 看 “peak memory footprint”（字节）；Linux 用 /usr/bin/time -v，看 “Maximum resident set size”（KB）。
  ```

  量的时候每个文件要有自己的进程和自己的 `AGENT_WORKFLOW_HOME`；不设 `AW_TEST_PROVIDERS=sqlite` 时双引擎用例会多报一条“PostgreSQL 未配置”的失败，不影响读数。
- **教训**：按清单规避的机制，清单的完整性就是机制本身。量一个单元只能回答“这个单元为什么慢”，回答不了“还有谁”。

## 前端：滚动容器只裁剪它“包含”的东西——`.sr-only` 一类绝对定位元素会逃出去把整页撑高（2026-12-03 实撞）

- **症状**：窗口矮于侧栏导航的自然高度（当时 863 像素）时，每个页面的文档都能再滚动一段——820 高的窗口多出 43 像素，720 高多出 143 像素——尽管 `.app-shell` 锁了 `100dvh` 加 `overflow: hidden`，`.sidebar` 自己也有 `overflow-y: auto`。在脑图澄清这类整页贴合视口的页面上，表现为滚轮一动页头就被推走、底部露出一截空白。
- **机理**：导航里记忆角标的读屏文字（`.sr-only`，“12 项待审批”）是 `position: absolute`。`.sidebar` 当时不是定位元素，这段文字的包含块于是一路上溯到页面；滚动容器只裁剪以它或它内部元素为包含块的后代，于是这个 1 像素的元素按文档坐标落在 y=862，把文档撑到 863。只有角标数大于 0、且那个导航项在窗口底边以下时才出现，所以平时看不到。
- **修法**：`.sidebar { position: relative }`。
- **判据**：往 `overflow: auto / hidden` 的容器里放 `.sr-only` 或别的绝对定位元素时，确认容器（或中间某一层）是定位元素。排查“整页多出一段滚动”：先比 `document.documentElement.scrollHeight` 与 `clientHeight`，再找 `getComputedStyle(el).position === 'absolute'` 且 `el.offsetParent === document.body` 的元素。
- **回归锁**：`packages/frontend/tests/app-shell-layout.test.ts`（jsdom 不排版，锁的是样式文本）。

## 前端：只算一次的初始状态，输入里不能有比组件晚到的查询（2026-12-03 实撞，脑图画布首屏）

- **症状**：脑图澄清的画布首屏有时是 85%（设计值）、有时是 95.6%，同一份数据刷新几次结果不同。
- **机理**：画布的首屏相机取自第一次布局，此后布局再变只做锚点保持、不重算。预设分类随任务详情到达，那是晚于澄清轮的第二个请求：它落在第一次布局之后时，首屏就按“还没带上空分类的半张图”定了缩放，图补全后相机不动。本机 5 次加载撞上 2 次；部署在远端时任务请求更慢，会更常见。
- **复现**：Playwright 里 `page.route('**/api/tasks/*', …)` 把这个请求延迟 900 毫秒，再记录画布上 `data-world-width / data-camera` 的每次变化。
- **修法**：数据没到齐之前不挂画布（`MindmapWorkspace` 的 `categoriesPending`），不是事后补算——补算会让用户看到图先按一种比例出现、再跳到另一种。
- **判据**：凡是“第一次有值时算一次、之后不再跟着变”的状态（相机、默认选中、默认展开、滚动位置），列一下它的输入，看有没有哪一项来自比组件挂载更晚才返回的查询。

## 前端测试：happy-dom 的 `WheelEvent` 没有鼠标字段（2026-12-03 实撞）

- `fireEvent.wheel(el, { ctrlKey: true, clientX: 400, deltaY: -120 })` 在 happy-dom 下只带 `deltaX / deltaY / deltaMode`；`ctrlKey`、`metaKey`、`clientX / clientY` 读出来是 `undefined`，不报错。被测代码里 `event.ctrlKey` 的分支因此走不到，用例验到的是另一条分支（这次是“按住 Ctrl 滚轮缩放”的用例实际走了平移）。
- 需要这些字段时自己 `new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY })`，再用 `Object.defineProperty` 补上，经 `fireEvent(el, event)` 发出。例子在 `packages/frontend/tests/rfc372-mindmap-canvas.test.tsx`。

## 前端：一次就全绿的新用例，要把实现逐处改坏再跑一遍（2026-12-03，RFC-636）

- **实情**：RFC-636 的实现与用例写完后第一次运行，相关的 56 个文件 574 条用例全绿。随后把实现逐处改坏（56 处，每次一处），有 5 处改坏之后用例照样绿：
  - 断言的前提从没建立：用例断言“拖动开始后悬停光标被清掉”（`style.cursor` 为空），但这条用例里指针从没悬停过，那个值本来就是空的；
  - 两条键值断言只靠节点的先后顺序区分，把“父节点”“同级次序”从键里拿掉也不红；
  - 缩放按等比变化这条约定没有任何断言钉住；
  - 一行代码拿掉之后没有任何可观察的差别（平移的插值与画布尺寸无关）：这是多余的代码，删掉而不是补用例。
- **做法**：把 `packages/frontend` 的 `src`、`tests` 与配置拷到仓外，`node_modules` 用符号链接指回原处；在副本里每次改一处、只跑对应的用例文件、看它是否变红，跑完从原树恢复那个文件。**不要在共享工作树里改坏**：别的会话此刻构建、跑测试看到的就是那份改坏的代码。
- **判据**：断言“某个状态被清除 / 不存在”之前，在同一条用例里先断言它曾经存在；给键、摘要、缓存键写用例时，直接手工构造“只差这一个字段”的两份输入。

## 前端：回调可能在被调函数返回之前就被调用时，别在回调里读“接返回值的那个 `const`”（2026-12-03 实撞）

- **症状**：`const started = animate({ done: () => { if (ref.current === started) … } })`。`animate` 在同步路径上（起止相同、时长为 0、或帧调度器当场回调）先调了 `done`，这时 `started` 还没完成初始化，抛 `ReferenceError: Cannot access 'started' before initialization`。
- **为什么平时看不到**：类型检查与 lint 都不报；真实浏览器里 `requestAnimationFrame` 是异步的，走不到同步路径。单测把 `requestAnimationFrame` 换成“立刻回调”的替身时才撞上，而且报错的位置在副作用里，读起来像是 React 的问题。
- **修法**：先 `let started: T | null = null`，再赋值；回调里判空。

## 前端 lint：`react-hooks/exhaustive-deps` 认“只捕获 ref 的函数”稳定，不认“调用了这种函数的函数”（2026-12-03 实撞）

- **症状**：组件里 `write()` 只读写 ref，`setCamera()` 调用 `write()` 和另一个同类函数。副作用里用 `write()` 不需要列依赖，用 `setCamera()` 就报缺依赖。把一个副作用里的调用从前者换成后者，原来那条 `eslint-disable-next-line` 变成 “Unused eslint-disable directive”，另一个没加指令的副作用开始报缺依赖；两条都是警告，都让 `--max-warnings=0` 失败。
- **判据**：调整组件内辅助函数之间的调用关系之后，对整个文件重跑一遍 eslint；指令跟着依赖关系走，不跟着“这个副作用以前需要指令”走。

## e2e：界面语言跟守护进程的配置走，`aw-language` 只是浏览器端的初值（2026-12-03 实撞）

- 只在 `addInitScript` 里写 `localStorage['aw-language'] = 'zh-CN'`，页面仍是英文，按中文按钮名找元素会一直等到超时。要中文界面：先 `PUT /api/config { "language": "zh-CN" }`，进页面后断言 `html[lang="zh-CN"]`。先例：`e2e/rfc250-interaction-integrity.spec.ts` 的 `setDaemonLanguage`。
- 验收数字若以某种语言的界面为准（按钮文案宽度不同，英文下窄面板里的按钮会折行），规格里要显式切到那种语言。

## e2e：断言过渡动画，别写成“等两帧再读一次”（2026-12-03 实撞）

- **症状**：在页面里点击之后等一两帧，读画布上的 `data-moving` / `data-camera`。同一份代码、同一个二进制，一轮通过，下一轮读到的还是点击前的值。副作用里触发的状态更新被 React 排进哪个任务并不保证赶在下一帧之前；机器忙的时候更晚。
- **做法**：在页面里用 `MutationObserver` 记下整段过渡期间这两个属性的全部取值（图到过几个不同的位置、是否标记过“正在移动”），等过渡时长的几倍之后再取结果。例子：`e2e/rfc636-mindmap-workspace-density.spec.ts` 的 `pickAndWatch`。
- **“被打断之后没有继续走”要用结果状态证明**：打断时把图往反方向推一小段，结束后断言目标卡片仍在可视区外。“隔一会儿两次读数相等”证明不了——过渡走完之后两次读数也相等。
- 读缩放、相机之前先等 `data-moving` 消失（`expect(map).not.toHaveAttribute('data-moving', 'true')`）；「适应全图」、缩放按钮、面板开合现在都带过渡。

## 前端：窄窗口（不超过 900 宽）下外壳顶栏高 53 而不是 52（2026-12-03 实撞）

- `.mobile-topbar` 的 `min-height` 是 52，另有 1 像素下边线；内容区上下内边距各 12。整页贴合视口的页面，高度要按 `100dvh − 77px − env(safe-area-inset-top)` 写。脑图澄清页原来按 76 写，内容区因此一直多出 1 像素的纵向滚动。
- **量法**：应用在 `.content` 里滚动，量 `[data-testid="app-shell-main"]` 的 `scrollHeight − clientHeight`；`document.documentElement` 上量出来永远是 0。
- **回归锁**：`packages/frontend/tests/rfc636-workspace-density.test.tsx` 同时读这两处样式文本（jsdom 不排版）；`e2e/rfc636-mindmap-workspace-density.spec.ts` 在 390 宽下实际量一次。

## 前端：改版面的验收只在一种语言、一两种窗口、空闲状态下量是不够的（2026-12-03，RFC-636 实现门）

- **实情**：RFC-636 的单测全绿、变异检查全红、中文界面的 e2e 在 1440×820 与 1280×720 下把验收数字都量过了。独立检视把组件的真实结构放进浏览器里换着条件量，仍然找出四处真实排版问题，全部不在已有验证的视野里：
  - **英文文案更长**：同一排按钮，英文约是中文的 1.6 倍宽。面板工具栏在英文下放不下，而它的起始组写了 `min-width: 0`，于是不折行、直接压在右边的按钮上；
  - **拥挤状态**：进度行平时只有三段文字，追问生成中会多出两三个临时入口；为了“只占一行”禁止它折行之后，这些入口压到了行尾的草稿状态上；
  - **窄的那一档**：1366 宽的窗口开着面板时画布只有 358 宽，画布左上角的帮助文字折成两行，按“一行”定的留边就不够了；
  - **裁剪盒里的焦点环**：给一行加 `overflow: hidden` 做省略号截断，按钮外侧 4 像素的焦点环被切掉（本仓的定式是改用内描的环，见 `styles.css` 里 RFC-206 的说明）。
- **做法**：验收版面改动时，在真实页面上至少各换一次——语言（没法切换时，用脚本把按钮文案改成另一种语言的原文再量）、内容最多的状态（往容器里塞进该状态下会出现的元素）、最窄的并排宽度、键盘焦点。量“有没有压住”用包围盒相交，不要只看元素是否可见或可点：Playwright 点的是元素中心，被压住三分之一照样点得中。
- **判据**：写了 `flex-wrap: nowrap`、`min-width: 0`、`overflow: hidden` 这三样里的任何一样来“保证只占一行”，就要回答“放不下的时候它去哪”。

## e2e：版面断言的两个前置陷阱——文字在哪里折行随平台字体变，移动可能晚一帧才开始（2026-12-04 实撞，RFC-636 首次上库红在 Ubuntu 分片）

- **折行随字体变**。规格在 1366 宽的窗口下假定一段帮助文字会折成两行，并以此为前置去验证“题卡停在它的下沿”。macOS 与 Windows 上是两行，Ubuntu 机器的字体更窄、一行放得下：本机（macOS）连跑多遍都过，CI 上 macOS、Windows 的分片也过，只有 Ubuntu 分片两次尝试都红。
  - **做法**：需要“折成两行”这个状态，就显式给元素一个任何字体都放不下一行的宽度（`element.style.maxWidth = '180px'`），或者把断言写成与行数无关的不变量。三个系统之间最常见的版面差异就是字体；凡是“某段文字占几行、某排按钮占几行”的前置，都不要指望在各系统上一致。
- **移动可能晚一帧才开始**。辅助函数先等“画布没有在移动”（`data-moving` 不为 `true`）再读一次位置。产品里有一类移动要等尺寸变化（`ResizeObserver`）之后才开始，点击之后的那一帧里什么都没在动，读到的是移动之前的位置。本机 3 遍里红 2 遍；机器空闲时尺寸回调赶在读数之前，所以此前几轮“连跑三遍通过”是侥幸。
  - **做法**：断言一次移动的结果，用 `expect(async () => { … }).toPass()` 轮询到位；“先等不在动、再读一次”只适用于移动在事件处理里同步开始的情形。验证稳定性时除了顺序连跑，再用 `--workers=3 --repeat-each=N` 并行跑一轮，负载会把这类竞态放大出来。

## 关掉库以后 `-wal` / `-shm` 还在不在，两个平台不一样（2026-12-23，RFC-734）

macOS 上 `bun:sqlite` 用系统的 SQLite，这两个文件一直留着；Linux 上最后一个连接关上就删，但还有没回收的 `prepare()` 语句时，要等到垃圾回收。拿目录清单比前后的用例因此在 macOS 上总绿、在 CI 上红（run 51371635328 的迁移分片 5/8）。

- 断言“没有改动”：库文件的内容不变，`-wal` 的长度是 0。
- 断言“关上了”：数 `close()` 的调用，不看目录。
- 本机核对 Linux 上的行为：`docker run --rm -v <目录>:/p -w /p oven/bun:1.4.3-slim bun <脚本>`。

## 夹具里一次提交很多文件，git 会在后台整理，一两秒后改写 `.git`（2026-12-24，RFC-738 期间）

`git commit` 之后，git 可能另起一个脱离的进程重打包。提交 3,000 个文件时，约 1.6 秒后写出 `.git/info/refs`（git 2.54.0 实测）。前后比对 `.git` 的用例因此偶发变红：机器一慢，这次写入就落在两次比对之间。`rfc370-v3-development-tree-operations` 在 CI 与本机各红过一次，才查到这里。

- 做法：在夹具自己的仓库里，提交之前先 `git config maintenance.auto false`、`git config gc.auto 0`。
- 归因：把两次比对之间放宽到几秒。每次都红，关掉后台整理后每次都绿，就是它。
- `git clone` 出来的仓库不会这样，产品的动作工作区不受影响，不要为此放宽越界规则。

## 守卫只认写法总会漏，先写死“谁可以点名它”（2026-12-24，RFC-738 实现门）

规则是“某样东西只许出现在几处”时，不要只列举禁止的写法。RFC-738 的守卫原来按语法认“没给就用本机的存储”（`??`、`||`、参数缺省），独立检视换了十来种写法，换个名字引入、给了就先返回、后面展开一个整体盖掉、包一层函数，大多认不出；一处正当的“按部署选一份”反而误报。改成两道：

- 第一道，点名它的文件必须等于一份名单。引入、转出、经命名空间取用都算点名，注释不算。新文件一碰就红，不管写成什么样。
- 第二道，写法规则只管名单里的几个文件：每种禁止的写法一个反例，每种正当的写法一个正例。
- 最后拿它判一遍改动之前的旧代码。旧代码里那些地方都认得出来，才算有牙齿。

## 上限型守卫会悄悄失效：量一遍实测值（2026-12-24，RFC-294 收口前）

“只许减、不许增”的上限，实测降到上限以下时照样是绿的，两种坏处都看不出来：

- 判据认不出今天的写法了。RFC-311 的“未受保护的无界读”按 `.from(<表>)….all()` 数，上限 40；存储改成异步之后生产代码不再这样写，实测是 0，新写多少处都不会红。它照样登记为长期守卫，反例也有，只是反例喂的是另一条规则。
- 清掉的项留着空位。模块级单例的例外 193 条而上限 203，选取运行的例外冻结集比台账多一个摘要：删掉的能原样回来，没有人知道。

做法：能写成精确名单的就写名单，多一处少一处都红，每条写明理由；只能用上限的，每次收口把实测值量一遍、收紧到相等。实测远低于上限时，先怀疑判据认不出，再当作清完了。

## 文字锁守着的接线，可能什么也不决定（2026-12-25，RFC-739）

`source-text-rfc066-pr-b-guards` 锁着四处 `canonRepos: state.repos`，注释说切短它就会漏掉第二个仓库。把它换成行为用例时，先把那四处各切成只剩第一个仓库：十几个走真实合并的用例全绿。原来隔离哪几个仓库由任务的工作区会话决定，那个参数只写进副作用账本。

- 换掉文字锁之前，把它守着的每一处各改坏一次，看有没有用例变红。
- 没有变红，不一定是缺用例，也可能是这条线没有用。先找到真正决定的地方，再决定是补用例，还是删掉多余的那份。

## 停止的信号只叫得醒正在等的循环（2026-12-25，RFC-739 集中验证）

几条同样的循环共用一个闩，停止时写 `running = false; latch.wake()`。正在查库的那条此刻没有在等，查完才去等，于是把整段停顿等满才停。统计的排空在 PostgreSQL 上有两条循环，停止因此最多多等一秒；SQLite 只有一条，永远看不到。

- 循环里每次去等之前，再看一次 `running`。
- 用例：让停顿永不结束，一条在等、另一条在查，此时停止必须仍能结束。

## 搬代码之后，逐条比前后的全部文字与数字（2026-12-25，RFC-739）

“只是搬家”的改动，读 diff 看不出少了一句日志或一个错误码。用 TypeScript 的语法树从前后两个提交里各取三份清单，比多重集合：

- 全部字符串与模板字符串（import 路径不算）；
- 全部日志调用：级别、文案、字段名；
- 全部不小于 2 的数字，连同它的名字：时限、周期、上限都在里面。

每份几秒钟。消失的与新出现的逐条要有说法。RFC-739 改到两百多个生产文件，这样找出差异表漏记的三个内部错误，并确认日志与时限一条不多、一条不少。

## 解释或接着做一次旧的运行，要用那次运行的读法（2026-12-25，RFC-739）

`db migration trace` 是操作员的命令，解释的却常是自动升级那次运行。它按操作员的规则去要旧库归档的说明，PostgreSQL 来源因此永远答不出；那次运行读到的启动事实它也没有带上。两处报的都是别处的错误码，看不出缺了什么。唯一的用例自己把这几样交进去，所以一直是绿的。影响也容易估小：先以为只有“问一行从来没有过的数据”才失败，把一个真实安装的每一行都问一遍，才看到旧库里有一处悬空引用时，几乎每个普通问题都失败。

- 回放、解释、续跑，都从运行的记录里取当时的决定（谁发起、按什么规则、读到了什么），不从这一次的入参推。
- 用例走真实的命令，在真实的升级之后问。夹具替它备好的那几样，正是最容易漏接的。
- 说清一个缺陷的影响之前，把同类的输入全跑一遍，不要从代码推。

## 实参先求值，函数里的拒绝就晚了（2026-12-25，RFC-739 实现门）

`readReport({ config: loadConfig(path) })`：函数的第一步是“没有安装就拒绝”，可是 `loadConfig` 已经跑过了，在空目录里建出目录、写了一份缺省配置。搬动之前是先拒绝、再读配置。

- 会写东西或会失败的读取，交一个函数进去，由对方在自己的检查之后再取。
- 搬代码时留意“检查在前、读取在后”的次序，类型看不出来。

## 反复种错时，前一次留下的中间文件会替后一次挡住（2026-12-25，RFC-739）

为了快，对着同一份备好的目录逐处种错再提问。去掉归档也答得出来，像是没有用例看着；其实第一次提问已经把旧库的读法存进运行目录，后面的不再重读。

- 每种一处之前，清掉被测代码自己写下的东西，回到用例开始时的样子。
- 没有变红，先怀疑探针，再怀疑用例。
- 种“漏接一个成员”时真的删掉那个成员：写成 `x: undefined as never`，编译器永远答应，问不出类型拦不拦得住。

## 夹具里只有一份的东西，看不出“每份都做一遍”（2026-12-25，RFC-739）

`db migration trace` 找一行随哪个任务转换时，对每个转换单元都问一次旧库，每问一次重新打开一遍，而一个任务就是一个单元。用例里只有一个任务，0.3 秒就答出来；换成 501 个，75 秒还没有答完。碰上它纯属偶然：补一条分页的用例，为了凑够一批的行数多放了五百个任务。

- 循环里要开库、开进程、走网络时，先看答案随不随循环变量变。不变就只问一次。
- 随安装变大的那一维（任务、仓库、运行），至少有一条用例放两份以上，并断言贵的那一步做了几次。

## 种错变红要看报错，没变红要先看平时要跑多久（2026-12-25，RFC-739）

种下一处错，用例红了，不一定是认出了错：PostgreSQL 容器共享内存不够（`could not resize shared memory segment`）或连接断了，也是红。反过来，用例没红也可能是时限太短，它本来就跑不完，好的代码上一样到点就停。

- 每个“红”都看一眼报错，是断言不成立才算。
- 慢的用例先在没有种错的代码上量一次，时限留到两倍。

## “这几行只为别处而写”，动手删之前把每种情形都走一遍（2026-12-25，RFC-739 实现门）

`db migration trace` 里有几行换算“当时记下的路径如今在哪里”。托管作业没有追溯，我据此认为这几行只为托管而写，删掉了；其实从旧归档恢复过的安装，把目录改名以后也靠它。检视的人把安装目录改了个名再问，才看出来。

- 一段代码同时服务几种情形时，按情形列一张表，逐格确认没有人再走，才算没有用。
- 同一件事别的步骤已经有函数在做，就用那一个；另抄一份，删的时候也容易只想到其中一种情形。

## 文件多的用例在 macOS 上很慢，可以放进 Linux 容器跑（2026-12-25）

`fseventsd` 会替每个文件变化记账，开机久了自己就占一个多核；几路用例一起建删几万个文件，全机都跟着慢。容器里的文件系统不经过它。要让容器像 CI：

- 用 `--init` 起（没有收僵尸的 init，数子进程的用例会红）；用普通用户跑（root 删得掉“删不掉的目录”）；装上 node 与 npm。
- 代码在容器里克隆，不要把宿主的目录挂进去当工作区。
- 不要对正在跑用例的容器做 `docker commit`：它会把整个容器停住，里面的用例全部超时。

## 落盘的记录写绝对路径，安装一搬家就找错地方，复制一份还会动到原来那份（2026-12-25，RFC-739）

换库的日志记的是当时的绝对路径。安装目录改名以后，恢复备份、追溯、回滚都还到原来的地方去找；复制出来的那一份更糟：原来的路径都还在，于是收走的是原安装的旧库文件，换回去的是原安装的技能目录，而且都报成功。

- 落盘的路径优先写成相对于安装目录的。只能写绝对路径时，记录里要看得出当时的安装目录是哪个，取用处先换算到今天的目录。
- 试“搬家”要两种都试：改名（原处没有了，多半报错）与复制（原处还在，不报错，动的是另一份安装的文件），并断言原来那份没有变。
- 用例里新旧两个目录要放在不同的上级底下：同级的话，“上一级本身”这种边角换算错了也落回同一个地方，看不出来。

## 在同一个测试进程里演“进程没了”，它的定时器还在走（2026-12-25，RFC-738 的录制套件）

用例把一笔保存停在半路当作进程被杀，后面接着演重启与恢复。那笔保存其实还活着：引擎给在途的写每 20 秒续一次占用，用的是真实的定时器。平时一例几秒跑完，碰不到；机器一忙，这一例过了 20 秒，录下来的步骤就多出几步，看着像产品行为变了。

- 停在半路的调用，连同它名下的定时器（续期、心跳、轮询）一起停掉，才算“没了”。
- 找这种毛病不必等机器忙：把周期种成几十毫秒，每次都红；修好之后再种一次，应当全绿。

## Worker 自己调 `close()` 可能不作数：由起它的一方 `terminate()`（2026-12-25，Bun 1.4.3）

- **症状**：Worker 说完“关好了”就调 `self.close()`，主线程等到这句话就当它结束了；其实线程、模块和堆都还在，`close` 事件也不来。统计读 Worker 每停一次就留下约 50 MB。
- **什么时候发作**：调 `close()` 时 Worker 里还有没落定的 promise，例如处理消息的函数是 `async`、外面接着 `.catch(…)`。处理函数是同步的就没事，所以最小的例子看不出来。
- **做法**：Worker 收拾完自己的东西（连接、文件）再说一声，由起它的一方收到之后 `terminate()`。用例等真的 Worker 发出 `close` 事件，不要只看自己记的状态。

## 把“启动时读”改成“用到再读”，要问第一次用到在哪里（2026-12-25，RFC-704 之后的在线搬库）

启动时读 138 MB 的目录很浪费，改成第一次用到再读，启动快了；而第一次用到正好在搬库的途中，服务停了两秒，每多一个版本还要更久。

- 惰性只是把代价挪了地方。写下第一次用到的是哪条路，那条路上能不能停这么久。
- 能只读一份就不要读全部：取用处知道要哪一份（版本、大版本）时，按名字去取。
- 随发布累积的东西（历史版本、目录、种子）会让同一步越来越慢。给它的判据留意趋势：这一处的数从 0.5 到 1.6 再到 2.1 秒，红之前已经涨了三倍。

## 几个任务共用一个仓库镜像：git 会整份替换共享设置，也会读遍所有工作树的登记（2026-12-25，git 2.54.0 实测）

- `git config <键> <同样的值>`、`git remote set-url` 设成原来的地址、`git branch -D`，都会整份替换 `.git/config`。Linux 与 macOS 上读的一方没有感觉；Windows 上别的 git 进程恰好在那一刻打开它，会被拒绝（`Permission denied`）。先读，值不对才写。
- 下面这些命令会读遍 `.git/worktrees/` 里**每一项**登记，碰上别的任务删到一半的那一项就整条失败（`fatal: Invalid path '…/.git/worktrees/<别人的>'`）：`worktree add / list / remove`、`branch -D`、`config --worktree`、`fetch`（取完对象之后，还会多报一句误导人的 `did not send all necessary objects`）。`status`、`for-each-ref`、`update-ref`、普通的 `config` 不会。
- 前几种放进仓库级的登记锁（`withWorktreeRegistryLock`）；读写自己的设置用 `config --file <自己的 config.worktree>`；`fetch` 要联网，不能占着锁，走 `besideWorktrees`。`rfc243-registry-mutex.test.ts` 逐条看着。
- 重现不用碰运气：把一个无关工作树的登记文件 `.git/worktrees/<名字>/commondir` 改成 `../gone/../..`，就停在“删到一半”的那一刻。
- 认 git 的报错原文，要在支持的最低版本上真跑一次。同一件事，2.44 之前最常见的是另一句（`bad object worktrees/<别人的>/HEAD`），只在 2.54 上看，写出来的重试在 2.39.5 上一次也没起作用（检视时撞出来的）。旧版 git 不必整套安装：解开 Debian 12 的 `git` 安装包，设 `GIT_EXEC_PATH` 就能用。

## 拿 git 列出来的文件名去比对，以及声明最低 git 版本（2026-12-28 实撞，节点的改动合并回任务目录）

- **不带 `-z` 的文件名不能拿来比**：`diff --name-only`、`ls-files`、`ls-tree`、`merge-tree`、`status` 默认都把非 ASCII、引号、反斜杠、制表符的名字加引号转义，写成 `"docs/\350\257\264…"`。一律带 `-z`，按 NUL 拆。
- **要让一个目录与某棵树一致，别让 git 认改名**：`git diff` 默认认改名，`--diff-filter=D` 不报改了名的文件的旧名，旧文件就留在那里。带 `--no-renames`。
- **`merge-tree` 的冲突清单里，改了名的文件只写新名**；它配对的办法与 `diff -M` 不完全相同，换一个 `ours` 再合并一次，配出来的也可能不同。所以冲突出现时就把清单记下来，不要事后重算。
- **冲突标记不总是七个字符**：git 把两边写进同一个改了名的文件时是八个，`.gitattributes` 的 `conflict-marker-size` 还能改长。
- **声明的最低版本，要按用到的每个选项查**：`merge-tree --write-tree` 从 2.38 就有，它的 `--merge-base` 到 2.40 才有，而 Debian 12 自带 2.39.5。光看发布说明容易漏；用发布的源码编一个旧版放进容器，把相关用例在上面跑一遍就知道。

## 第二次才过的用例：把第一次的报错留下来，再谈原因（2026-12-25，查十二次夜跑）

- 只在作业失败时上传现场，第二次过了就什么都没有。上传条件写 `!cancelled()`，再加 `continue-on-error`，免得上传出错把绿的作业弄红。trace 按 `on-first-retry` 录的是第二次，第一次只有报错原文与页面快照，多半也够。
- 替身程序的计时不要从它自己启动算起。启动有时要一两秒，“超时之后才写出”的那一句就在写出之前被杀了。从它真正等的那件事（停止信号、文件出现）算起。
- 两个时限不要取同一个数。节点时限和“睡过头”的替身都是 10 秒时，36 次里有 1 次是替身先答完。两边写明差多少，并用一条用例看着。

## 两种字符 PostgreSQL 存不下：NUL，和被切成两半的表情符号（2026-12-28，RFC-746）

- 人写的文字带 NUL（U+0000），在入口就答 422 `text-nul-character`；每条路由登记时自带这道检查，新路由不用做什么。程序写的文字不拒：语句的参数里的 NUL 与半个字符，在两种引擎上都先换成 `�`（`platform/persistence/storedText.ts`）。半个字符两种引擎都收下，读回来却不一样：PostgreSQL 的驱动写成 `�`，SQLite 的把它与后面的字连成另一个字，少一个字、多一个错字。
- **读过请求体再包一个新的，别把“没有”变成“空的”。** `new Request(url, { body: 空的字节 })` 的 `body` 不是 `null`。入口这道检查起初对每个请求都重新包一次，托管部署的“导出备份”用 `body === null` 认没有请求体的请求，于是答 422。读完只在 `bodyUsed` 为真时才包。
- **PostgreSQL 当 JSON 解析的列，写入处要登记。** 这样的列，`CHECK` 里有 `json_valid`，索引里转成 `jsonb`，或者有语句用 SQL 从里面取一个成员。转义过的 NUL（`\u0000`）与半个字符（例如单独的 `\ud83d`）放在别的文本列里没有事，放在这种列里，有 `CHECK` 的写不进去，没有的让列表整个报错或悄悄少一行。写它们的代码要在算摘要之前先过 `cleanTextValues`，没有摘要的可以用 `cleanJsonText`（都在 `packages/shared/src/nulText.ts`），并登记在 `packages/backend/tests/helpers/parsedJsonColumns.ts`。多一列或多一处写入没有登记，`rfc629-shared-program-guards` 就红。
- **按长度截断会把表情符号切成两半。** `text.slice(0, 2000)` 数的是 UTF-16 单元，一个表情符号占两个，切在中间就剩半个字符。脚本的错误输出截成这样，写进上面那种列就失败，脚本自己说的话丢了，任务上只剩一句 `task drive failed`。截完再过一遍 `cleanText`。
- **给已经存着的文字加摘要，要回来改搬库的名单。** 搬到 PostgreSQL 时，旧数据里的这两种字符可以换成 `�` 再搬；摘要还是按原文算的，搬完就对不上。名单在 `modules/system-operations/domain/sourceTexts.ts`：摘要与文字在同一行里，就给那张表写一条重算的规则；摘要存在别的行里，就把那张表从名单里拿掉，只能先在页面上改掉那个字符。这份名单没有守卫提醒（理由在 RFC-746 design D4）。

## 小改动最容易漏的是登记：动了这几样，对着表看一眼（2026-12-25，RFC-294 收口前的最后两笔）

最后两笔小改动都先跑过自己认为相关的守卫，上库之前才发现还有四份登记没跟着改，推上去就是红的。这些登记离改动很远，按改到的文件名去搜，搜不到它们：

| 动了什么 | 登记在哪里 |
| --- | --- |
| 用例里多一处或少一处跳过（`test.skipIf`、条件跳过） | `packages/backend/tests/test-suite-policy.test.ts` 的 `ALLOWED_SKIP_COUNTS` |
| 多一处或少一处带错误码的报错，没有新的码也算 | `packages/backend/tests/fixtures/rfc662-error-code-status-oracle.json` |
| 多一列要 PostgreSQL 当 JSON 解析，或多一处、少一处写这种列的语句 | `packages/backend/tests/helpers/parsedJsonColumns.ts`（见上一节） |
| 给已经存着的文字加一个摘要 | `packages/backend/src/modules/system-operations/domain/sourceTexts.ts` 的名单（见上一节；没有守卫提醒） |
| 装配文件里多一处或少一处“没给就用别的顶上” | `packages/backend/tests/architecture/rfc521-composition-adapter-fallbacks.test.ts` 的登记表 |
| 后端用例去读 `e2e/`、前端、文档或截图 | `scripts/ci/run-backend-frontend-contract-tests.ts` 里对应的那份 `BACKEND_*_CONTRACT_TESTS` |
| 后端用例把测试目录走一遍 | `scripts/ci/classify-ci-changes.ts` 的 `BACKEND_TEST_META_GUARD_FILES` |
| 新的守卫用例 | `architecture/guard-manifest.json`（上文“新增守卫测试必须同时登记”一条） |
| 前端多一个文件从 `react-dom` 取东西（`createPortal`、`flushSync` 之类） | `packages/backend/tests/rfc305-architecture-lock.test.ts`：它是后端用例，扫的是 `packages/frontend/src` |

- 去掉一处也要改：登记比实际多一条，同样红。
- 想在推之前就知道，把守卫整份跑一遍，不要凭感觉挑。一个进程连着跑几百份会越来越占内存；六份一个进程、同时四个，安静的机器上约 10 分钟。

## 收口文档也要请人逐句核对（2026-12-25，RFC-294 收口）

收口说明、验收记录都写完，排演、链接与文档守卫都过了，请没有写它们的人逐句对源码和运行记录，又查出八处要紧的、二十来处小的。没有一道门读得懂这些话，所以门都绿也看不出来。错在四类：

- **凭印象写版本边界**：最低支持的版本写早了一个，要靠它删掉的那段代码其实还得留着。
- **漏列**：用户当面确认过的几处拒绝，没有进“看得见的变化”，因为它们在更早的 RFC 里。
- **说得太满**：“成功路径的 51 条命令都比过”，里面十几条其实是拒绝，“恢复成功”那一条从来没有录过。
- **写完之后变了**：还写着“没有红”“待夜跑验证”，那几次运行已经有了结果。

做法：数字由脚本从提交里数；运行写运行号与各系统的条数；“都比过”写明比了哪些、哪些没有比；请核对的人逐句标对、错或没有依据，不要只问“有没有问题”。

## `close()` 之后，SQLite 文件可能还开着；别人关库或整理 WAL 的那一刻，开库会失败（2026-12-30 实测，Bun 1.4.3）

- **`close()` 不等于关上。** 用 `prepare()` 得到的语句没有收尾时（drizzle 每条查询都是这样），`close()` 立刻返回，文件却还开着，要等垃圾回收才真的关：Linux 上量 12 次，晚了 0.12～9.7 秒。`query()` 得到的语句不拖。
- **`close(true)` 当场关上**：它先收掉这个连接的全部语句，迭代到一半的也收。Linux 与 macOS 各量 40 次，都是这样；Windows 没有量。用例里写完库，后面还有别的进程要用这个文件，或要把整个目录拷走，就写 `close(true)`。
- **有两种时候，整个文件不让别人读**，别的连接一读就是 `database is locked`：
  - 最后一个连接真的关上时，要把 WAL 写回去：上面 12 次里是 4～143 毫秒，WAL 有 2.5 GB 时 0.27 秒。
  - 上一个进程被杀、WAL 还留着，第一个打开它的要重建 WAL 索引：WAL 有 4 MB 时约 10 毫秒，2.5 GB 时 0.73 秒；错误码是 `SQLITE_BUSY_RECOVERY`。产品自己的命令结束时很少真的关库（量过的几条里只有 `db compact`），所以实际碰到的多半是这一种：两条命令同时开库。
- **Bun 的连接默认一刻也不等**（`busy_timeout` 是 0）。产品里只读开库走 `openSqliteForRead`，它与主连接一样等 5 秒；自己写 `new Database(…)` 去开别人可能在用的库，要自己设 `PRAGMA busy_timeout`。在 daemon 主线程上等锁，整个 daemon 都停着：读 opencode 自己的库（`openReadonlySqliteDatabase`）因此只等 1 秒。
- **读不到不等于坏了。** 先认错误码：`SQLITE_BUSY` 开头的是被人占着，只能说“没有看成”（`sqlite/databaseHeld.ts` 的 `databaseHeldError`）。启动前的检查曾把它当成损坏：健康的库，写了取证拷贝，还叫人去恢复备份（主 CI run 52720100487，经过在 `docs/audit-backlog.md`）。
- 用例里要造出“正被别的进程占着”，用 `tests/helpers/heldDatabase.ts`。

## 用例替命令改库，要照真命令把每一列都写到（2026-12-30，同步工作流之后任务整个失败）

“同步工作流”换掉任务里的工作流内容，也抬高它的版本。引擎的用例只换内容，同步自己的用例又不真的跑第二遍，于是两边都绿；而在真程序上，同步过的任务一有包装器重新开始就整个失败，从 RFC-328 起一直如此。

- 用例要造“做过某件事之后”的样子，先看真命令写了哪几列；能直接调真命令就调（`restartScene` 有 `changeWorkflow` 与 `sync`）。
- 两把钥匙指同一件东西（这里是一次操作的键，和按它数代数的操作族），要由同一份资料得出。加一条用例，把它们要分开的各项排列一遍，看两边的个数一样不一样（`sync-then-runs-of-their-own.test.ts`）。运行的操作键只经 `operationSlotKey`。
- 修“旧数据会卡住”的缺陷，拿旧程序留下的那一份试一次：先想的改法只改新写的行，已经失败的任务点“继续任务”仍会撞上；改在用到键的地方，新旧都好。

## 画布上排在前面，不等于会把后面的叫起来（2026-12-30，同步工作流之后回答没有人听到）

调度器看两样东西，不要拿一样当另一样：

- **能不能开始**看画布：前面的都做完了才开始。
- **做完的要不要再执行**看它上一次读了什么（`node_runs.consumed_upstream_runs_json`）：读过的又执行了，才再执行。

平常两样说的是一回事，同步过工作流就不是了：后来加在前面的节点，做完的没有读过，那个节点做完，没有人叫它。从前派发问题时照画布算“后面的会自己跟着执行”，不给它写重跑，它的回答就没有人听到，任务照样“已完成”。没有包装器也这样。

剪断线则反过来：从前读过的仍会跟着再执行，却不再等。再后面的抢先开始，等它又做完，后面的也该再来一次；一次驱动里一个节点只启动一次，任务就失败，写“调度停滞”。现在由 `engine/scope/frontierRules.ts` 的 `waitForFollowers` 让它们先等着。

- 要问“这几个重跑之后，谁会跟着执行、哪个包装器会从头开始”，用 `packages/backend/src/modules/task-execution/domain/runsAgain.ts`，不要自己沿着边走。
- 写这类规则的用例，任务的运行要带上它读过什么（`tests/helpers/wrapperRuns.ts` 的 `havingRead`）。空着的一律算“从没过期”，规则写错了也看不出来。
- 每一种都配一条“同步后来才加的”，再配一条“从头就在那里的”：两条都过，才说明没有照画布猜。
- 要看的那个节点后面再接一个节点。提问的节点排在最后时，后面的抢先开始、拿着空的输入，这种错看不出来：2026-12-30 用例全绿，编好的程序上却失败。

## 前端：点下去之后要等一会儿才发出的操作，三处容易写错（2026-12-31 实撞，RFC-750）

澄清页的“提交”先等别的保存，最多 5 秒，之后才发出。下面三处写错的时候，已有的用例都绿，平常点几下也看不出来。

- **点下去那一刻屏幕上的内容，要随 `mutate(...)` 的参数带走。** `mutationFn` 比点击晚几个微任务才开始；点击之后 React 当场刷新，排着的更新一起画出来，`useMutation` 又把新一次渲染的选项交给刚开始的这一次。所以在 `mutationFn` 里读组件的变量，读到的可能是点击之后那次渲染的：人点的时候看的是旧内容，交上去的是没有看过的新内容。在事件处理函数里取好，放进参数。先弹一问、再点“确认”才发出的，从问之前的那一下取：那一问盖着表单，要看几秒，下面换了什么，人不知道。先列一张单子给人看、再点“确认”的，从打开单子时取：人看的是那时的单子，其后换了哪一行没有人告诉他。停下来说过一次的，就算他知道了：再为同一件事停，照着“请再点一次”点的人只会看到按钮没有反应。
  用例要把那一刻按住：订阅数据的来源，它已经通知、React 还没有画的时候点下去（`packages/frontend/tests/rfc750-clarify-stale-screen.test.tsx`）。
- **一个 `useMutation` 只跟着最后一次 `mutate`。** 换了对象而组件没有重新挂载时（路由参数变了），先交甲、再交乙，回到甲，`isPending` 与 `error` 说的都是乙：甲的按钮开着，再点就交第二遍；甲没有交成，也没有一处说起。给它 `mutationKey`，对象的编号放进参数，用 `useMutationState` 取这个对象最后一次的状态；防连点也查缓存（`queryClient.isMutating`），`mutate` 之后当场就有。
- **条件渲染里换掉一组按钮，要给 `key`。** “知道了”换成“用这份／不用这份”，没有 `key` 时 React 留着同一个 `<button>`，只改字：焦点还在上面，接着按下的回车就落在另一个意思的按钮上。

## 前端测试：happy-dom 的 `focus()` 不看元素能不能得到焦点，`:enabled` 什么也选不到（2026-12-31 实撞，RFC-750）

- happy-dom 里，没有 `tabindex` 的 `<h3>`、`<div>` 调用 `focus()` 之后照样成为 `document.activeElement`；正有焦点的按钮变成 `disabled`，焦点也还留在上面。浏览器里前一种什么也不发生，后一种过一帧焦点就没了。所以“焦点移到标题上”的用例，拿掉标题的 `tabIndex={-1}` 照样绿。
- 看焦点的用例，先让 `focus()` 照浏览器的规矩办：只有带 `tabindex` 的、`a[href]` 与没有禁用的表单元素才给（`packages/frontend/tests/helpers/clarifyPages.tsx` 的 `focusAsInABrowser`）。真的浏览器里仍要看一遍。
- `querySelectorAll('input:enabled')` 总是空的，不报错；`:disabled` 只认元素自己的属性，不看外面的 `<fieldset disabled>`。“表单关着”写成“`:enabled` 一个也没有”，表单开着时照样绿。改看元素的 `.disabled`，并把表单放开一次，看用例红不红。
