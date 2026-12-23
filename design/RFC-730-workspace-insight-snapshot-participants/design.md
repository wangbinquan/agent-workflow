# RFC-730 设计：workspace-insight 的快照参与方与叙述运行端口

路径相对 `packages/backend/src/`；WI = `modules/workspace-insight/`，TE = `modules/task-execution/`，SC = `modules/source-control/`，RM = `modules/runtime-management/`。调研全文（只读 subagent，HEAD `9fb911a36`）
在本会话的 scratch 里，结论与依据摘入本文。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；设计门 2026-12-20 的结论已折入，§5）

1. **W4-E5 拆两步**：本 RFC 只做参与方与运行端口（无 schema、无 API 变化）；持久的叙述作业（表、幂等启动、取消、中断恢复、失败可见性）是 RFC-731，涉及用户可见的产品选择，等用户回答后再立。
2. **任务快照**：TE 在 `public/types` 交出 `TaskInsightSnapshotQuery.find(taskId, include?)`——taskId、status、spaceKind、generation（终态且有 `finishedAt`；与 status 分开，持久化判定只看 status）、
   worktreePath（存储的写法 `WorkspaceRef | ''`，错误文本照旧印 `''`）、baseCommit、repos（按 ordinal；无挂载行为根仓一条，等价于旧定位器的 `[]` → `['']`）；`include.nodeRuns` 读**本任务**的节点运行
   （全部，或按 id 指定的那一条——包装作用域只要它问的那条，实现门 N4；每条是 id、seq、startedAt、检查点、已解码的包装进度基线），`include.narrative` 读名称与节点意图（经任务详情用的同一投影 `projectWorkflowSnapshotForRead`，promptHead 首行 ≤200）。按需取：设计门在 1,500 个节点运行的任务上实测
   全量读取 SQLite 30 ms / PostgreSQL 134 ms，基本读取 0.18 / 1.4 ms，代码智能、符号、文件内容与调用目标的每次点击不该付全量。替代 WI 的四种读取；退役 TE 不再有消费者的公开符号
   （`TaskCodeWorkspaceQueries` 一族、`TaskCallGraphWorkspace(ReadModel)`、`TaskWorktreeLocator` 等，未消费公开符号仍为 0），`readWrapperGitBaseline` 移到 domain。
3. **系统运行时快照**：RM 在 `public/participants` 交出 `SystemRuntimeSnapshotParticipant.freeze({ purpose: 'change-narrative', runtimeName, defaultRuntime })` → 不含秘密的冻结值；
   **冻结于生成开始**（今天 bootstrap 闭包解析的位置），冻结失败 ＝ 生成失败（POST 照旧 202、GET 答 `failed`；若冻结在受理时，解析失败会变成 POST 的 500——设计门的变异抓到，补了用例）；RFC-731 持久化作业时再挪到受理。
   重绑规则：有观测身份的已登记运行时按冻结名取二进制，否则用协议的默认二进制（不会误取种子行里名为 `opencode` 的运行时，用例钉住）。bootstrap 的解析闭包退场；用上 WI → RM 的边。
4. **内容快照标识与索引能力**：SC 的内容视图给出 `snapshot()`（品牌化的 `WorkspaceContentSnapshotRef`，取自今天的 `snapshotDigest`，托管线上方法名 `snapshot-digest` 不变），`capabilities.indexRoot: string` 换成
   `capabilities.indexTarget: WorkspaceIndexTarget`（类型品牌，只在 `infrastructure/deep` 解释）。调用图缓存每根一条：**终态的任务按（根，generation）作键、不读标识；运行中的任务按标识作键**，内容变了索引重建
   （调研 F5）。**标识每根 5 秒内只读一次**（缓存的 `identityFor`，并发与随后的请求共用、失败不留、单调时钟；实现门 S1）：序列图一次要按顺序展开几十个被调用者，逐次读标识会把它从 2 秒拖到 5～12 秒。
   所以索引最多比内容旧 5 秒，托管的内容视图自己还有 5 秒记忆，合计最多 10 秒。标识的 `git status` 不取可选锁（代理正在同一工作树里工作，写回刷新过的索引会短暂占住 `index.lock`，它的 `git add` 会失败），
   1 MiB 以上的文件按流哈希（不占住事件循环；摘要不变）。成本见 §7：平时点击与 RFC-730 之前相同，内容变了之后的第一次点击付一次标识读取与重建（1.4 万文件约 1 秒）。
5. **叙述运行参与方**：TE 在 `public/participants` 交出 `ChangeNarrativeRunParticipant.run({ taskId, attempt, systemPrompt, prompt, runtime, signal, log? })` → `{ ok: true, text } | { ok: false, status, resultError? }`
   （WI 照旧拼出 `narrative agent run failed: …`）；运行前取运行族的 `forget`、吞掉退役失败与它的诊断失败、不传 `timeoutMs`（现有用例钉住）；attempt 仍由 WI 铸 `<digest>:<ulid>`（RFC-370 F8 不动）。
   不是 WI 自有、TE 实现的端口（设计门 S1）：TE → WI 不是图上的边，那样就是跨上下文内部 import；RFC-616 那样做是因为 TE → run-observability 是图上的边。WI 不再 import `SystemAgentRunFamily`。
6. **结构 diff 与代码智能对运行中的任务仍是活查询**（消费任务快照值，终态的照旧先读存储产物），记为偏离。
7. **守卫**（新 `tests/architecture/rfc730-…-boundary.test.ts`）：WI 不 import 退役的形状（系统代理运行族、四种任务读取、存储写法的解码）、WI 对 TE 的 import 限于白名单、WI 对 RM 只经 `public/participants` 且至少一处、
   后端源码不再出现 `indexRoot`、SC 的能力恰好是 `{ indexing, indexTarget }`、深索引端口带品牌、路由不读任务 DTO；各有负对照，语料下限 3,000 个文件。
   2026-12-22 补（RFC-294 对账 F62 / R52）：`application/ports/` 导出的声明与裸字符串成员的名字都是点名的——换个名字回来的宿主路径、新声明的进程端口、抄来的参与方形状都会报。
8. **行为**：叙述（受理、轮询、失败的 60 秒记忆、存储、模型运行请求）、结构 diff、代码智能、文件内容与调用目标的对外输出逐字节相同，两个引擎、两种部署；**两处有意的行为变化**：运行中任务的调用图索引随内容快照刷新
   （最多晚 5 秒，托管最多 10 秒）；拿别的任务的节点运行 id 查包装作用域由 200 变 404（设计门 S4：旧的按 id 全局查，快照里的节点运行属于本任务；节点作用域本来就答 404）。
9. **随之删除**：bootstrap 不再组 `codeReads`，code-capability 的 `composition/legacyCodeReads.ts` 与 `capabilityParamRead`（端口与实现）不可达，一并删除（连同 `rfc304-cell-params` 与三个适配器用例里的参数部分），
   不可达文件计数保持 4（设计门 S5）。

## 1. 盘点（调研与设计门实测）

- WI：49 个文件 / 6,645 行，7 个 HTTP 端点、0 个 MCP；从 WI 出去的 import：TE 12、SC 10、identity-access 1、RM 0。
- 规模（设计门的整批模拟，`08a01300a` 上 85 个文件：12 新增、6 删除、67 修改，+2,619 / −1,132）：WI 12、TE 15（6 新）、SC 6、RM 4、bootstrap 1、code-capability 删 3；用例 2 个新、约 37 个改，
  另有 RFC-395 的三份账本夹具、guard-manifest 一行与共享池文件。
- 钉着今天形状的用例与守卫约 30 个（WI 的组合与路由、TE 的读取形状与账本、品牌守卫与源码锁、行为用例），名单见设计门记录。

## 2. 测试策略

- **守卫**：§0 第 7 条，带负对照。
- **行为**：叙述端到端（本地 / 托管）、结构 diff 与代码智能（运行中 / 终态）、文件内容与调用目标的现有用例不动且全过。
- **新用例**（`rfc730-workspace-insight-snapshot-participants`，两个引擎）：任务快照与四种旧读取逐字段一致（含非终态任务即使有残留 `finishedAt` 也没有 generation、挂载按 ordinal 而非名称排序、无挂载的旧任务读成一条根仓、
  平台来源的定义按任务详情的投影解码）、按需取的节点运行与叙述主题、系统运行时快照与旧闭包解析结果一致、冻结失败的语义（POST 202、GET `failed`）、重绑规则、托管的 `snapshot()` 命令、
  经组合应用配置 `changeNarrativeRuntime` 的叙述（锁住 bootstrap 接线）、别的任务或不存在的节点运行 id 在包装与节点作用域都答 404、各作用域只要它需要的节点运行；`call-graph-worktree`：终态按 generation 作键、不读内容标识，
  generation 变了重建，运行中按标识作键且 5 秒内只读一次；`rfc258-code-intel`：标识不写 git 的索引、大文件按流哈希的摘要不变；`change-narrative`：失败的运行显示状态与运行时的错误文本。
  这个新用例构造只有历史上才有的行（无挂载的旧任务、平台来源的定义），夹具构造器不造这些形状，所以登记在 RFC-395 读写账本的 `target-model-contract` 类别下。
- **两个引擎**：按引擎参数化的部分在集中验证里另跑 PostgreSQL 半边。

## 3. RFC-294 演进

W4-E5 第一步：workspace-insight 只消费为它这个用途给出的参与方（任务快照、系统运行时快照、带快照标识的内容视图），不再持有路径与进程 / 模型句柄；WI → RM 的边用上。第二步（RFC-731）在这些参与方上建持久的叙述作业。

## 4. 偏离与余项

- **偏离**：结构 diff 与代码智能对运行中的任务仍是活查询（第 6 条）；运行中任务的调用图最多比内容旧 5 秒（托管 10 秒，第 4 条）。
- **随键的选择而来**：任务一结束，键从标识换成 generation，结束后的第一次展开多重建一次索引（1.4 万文件约 1 秒），之后不再重建。
- **余项（RFC-731，等用户回答）**：持久、幂等、可取消的叙述作业；调研的功能缺口——工作树回收后生成叙述报误导的“没有改动”（F1）、失败 60 秒后消失且有旧叙述时不显示（F2）、在途的生成在重启 / 提供方切换 /
  托管交接时无声消失（F3）、“过期”状态下 POST 的错误不显示（F4）、托管叙述序号的竞争（F6）、托管 POST 总要枚举任务卷（F7）。RFC-731 把冻结挪到受理之后，从冻结到运行可能隔很久（重启后续跑）：
  那时按冻结名重绑二进制要先确认登记仍是冻结时的那一条（今天两步相隔毫秒，不必）。

## 5. 设计门（2026-12-20，本会话派生的只读 subagent，只审功能）

- **对象**：`08a01300a` 上的三件套。门在 scratch 副本里整批模拟实现（85 个文件，补丁干净应用）。
- **结论**：通过、无 blocking；应改七条，均已折入上文：S1 运行端口的归属与图冲突 → TE 的公开参与方（第 5 条）；S2 快照的形状（按需取、存储的写法、去掉 `repoKey`、status 与 generation 分开、基线已解码、
  意图走任务详情的投影，第 2 条）；S3 标识作缓存键每次点击都有成本 → 终态按 generation 作键、写明运行中任务的成本（第 4 条）；S4 第二处行为变化（别的任务的节点运行 id 由 200 变 404，第 8 条）；
  S5 盘点缺口——code-capability 三个文件不可达要删、TE 退役没有消费者的公开符号（第 2、9 条）；S6 冻结于生成开始、写明重绑规则（第 3 条）；S7 补五个变异暴露的用例（§2）。
- **实测**：聚焦 SQLite 76 个文件 1,225 过 → 78 个文件 1,243 过；按引擎参数化的 23 → 24 个文件两个引擎 387 → 407 过；任务路由金样两个引擎 233 条前后相同；经组合的守护进程对七个端点、运行中与终态、
  两种部署、两个引擎的 REST 探针逐字节相同（只差两处有意的变化）。静态门禁全过、架构计数不变（WI → RM 的边出现，未消费公开符号 0，不可达文件 4）。变异 28 个抓 27 个。
- **实现**以门的模拟补丁为起点，在其上加“终态的任务按（根，generation）作键、不读内容标识”（`callTargets.ts`，RFC-709 的锚点随之更新），新用例的账本登记照门的做法（理由见 §2）。

## 6. 集中验证（2026-12-20，scratch 副本，与主树逐文件一致）

- **静态**（候选 `1072e0cf3`）：全部包的 `tsgo`、改动的 TS 文件 eslint `--max-warnings 0`、prettier、`lint:promises`、depcheck（5,175 个模块，0 违规）、`sync:backend-pool --check`、`architecture-report --gates` 全过。
- **核心层**（CI 同形的 SQLite 四分片）：26,688 过、2 失败，都是本 RFC 在门的补丁之上加的“终态按 generation 作键”带出来的——新的 `call-graph-worktree` 用例对冻结的内容视图用了 `Object.create` 再赋值
  （改为展开包装）；RFC-709 两个应用的用例里那个任务是终态，门把它的断言翻成“索引随标识刷新”，终态改按 generation 作键后回到 RFC-730 之前的断言（另一个应用仍用自己的旧索引——这份用例要锁的正是实例互不相干）。
- **PostgreSQL 半边**（门的聚焦与金样清单里按引擎参数化的文件、本 RFC 改到的这类用例与 CI PostgreSQL 通道的文件，共 60 个）：770 过、2 跳过、1 失败（同上的 RFC-709 用例）。
- **复验**（`8b9c918c7`）：调用图一族、RFC-709 两个用例与 RFC-730 的用例两个引擎 73 过、0 失败；改动文件的 `tsgo`、eslint、prettier 全过。
- **实现门的修复之后**（2026-12-22，scratch 提交 `0acfc8005`，与主树逐文件一致）：静态门禁全过（同上七项）；核心层四个分片 26,697 过、0 失败；PostgreSQL 半边（63 个文件，含这次改到的按引擎参数化的用例）788 过、2 跳过、0 失败；
  变异 19 个（门报告存活的五个，加针对修复新写的十四个）全部抓到。

## 7. 实现门（2026-12-20～22，本会话派生的只读 subagent，只审功能）

- **对象**：候选 `8b9c918c7`。**结论**：通过、无 blocking；三条应改与六条小项全部接受，已修（下列）。
- **证据**：聚焦 108 个文件，基线 1,700 过、候选 1,719 过、0 失败；另 541 个文件 5,254 过；43 个文件两个引擎，基线 905 过、候选 925 过、0 失败；CI 形状的共享进程池 302 个文件 2,906 过、0 失败。
  七个端点、两个引擎、两种部署的 REST 探针只差两处有意的变化（托管的帮助命令 68 → 73 条，都是标识读取）。变异 32 个抓 26 个，一个等价，其余由下面的用例与守卫补上。
- **S1 运行中任务的点击变慢**：每次展开都读一次标识。1.4 万文件的仓库里一次点击 54 → 145 ms，工作树多出 2,000 个未跟踪文件时 212 ms、再加一个 256 MiB 文件时 376 ms；一张 33 次请求的序列图 2.0 秒 → 5.2 / 7.1 / 12.2 秒；
  而且标识的 `git status` 会短暂占住 `index.lock`（并发 200 次 `git add` 失败 6 次，不取可选锁时 0 次）。**改**：标识每根 5 秒内只读一次、不取可选锁、大文件按流哈希（第 0 节第 4 条）。
  **复测**（同一探针）：点击 54～63 ms，序列图 2.2 秒，与同一次运行里的终态任务（54～56 ms、2.2～2.5 秒）相同。
- **S2 / S3 缺的用例**：别的任务的包装运行 id 答 404 没有行为用例（变异 M20 存活）；失败运行的错误文本穿过 task-execution 的映射没有用例（M11 存活）。补上，后者在映射与用户看到的消息两处各锁一次。
- **小项**：N1 守卫看不见 `import('…')` 类型与动态 import、相对路径的 import，路由换个名字持有整份任务操作也看不见（M27、M31）→ 都算 import，路由只许 `Pick<TaskRouteOperations, 'requireOperator'>`；N2 第 0 节第 8 条的括注写错
  （节点作用域本来就答 404）；N3 注释把先读标识的理由写反；N4 包装作用域读了全部节点运行（1,501 条时 SQLite 4 → 36 ms、PostgreSQL 23 → 176 ms）→ 只读它问的那条（复测 2 ms / 15 ms）；N5 本地内容交给索引器的目标没有用例（M28 存活）→ 补；
  N6 任务结束后多一次重建没有写明 → 第 4 节。

## 8. CI（2026-12-22）

- 实现提交 `0d3d1c834`（与本地已提交的 RFC-729 Done、RFC-730 Draft 与设计门文档一起推送）：主 CI run 51216503571 的 26 个作业通过、3 个按分档跳过、2 个红——静态检查，与随之红的汇总作业 `CI required`。
  Backend 四个分片（分片 2/4 4 分 31 秒）、PostgreSQL 通道、迁移八个分片、前端、构建与三个平台的 e2e 全过；windows-platform run 51216502932 成功。
- **归因**：静态检查红在依赖审计门，报两条新收录的公告——es-toolkit 1.46.1 的 GHSA-mc5p-3gj7-h877（2026-12-22 18:43Z 发布，经 mermaid 引入）与 parse5 7.3.0 的 GHSA-wp8c-jm64-5g84（2026-12-21 19:30Z 审定，经 hast-util-from-html 引入）。
  与本 RFC 无关：推送的四个提交不改任何依赖文件，同一份锁文件在 2026-12-20 的 run 50604258846 上通过。上报用户后升级，单独提交 `cdfe38c74`（根 overrides 钉 es-toolkit 1.53.1、hast-util-from-html 2.1.0，后者带来 parse5 8.1.1）。
- 审计门先失败，同一作业里后面的两步（设计文档的本地链接与外部链接）没有跑，CI 对它们没有证据；本地核对：`0d3d1c834` 的 3,962 个相对链接没有新断的，推送也没有新增外部链接。
- **后继证据**：`cdfe38c74` 包含本 RFC 的全部内容（其间只多 Done 记录与上面的升级），主 CI run 51223827487 **全绿**——28 个作业通过、3 个按分档跳过，审计门与两步链接检查都在内。
