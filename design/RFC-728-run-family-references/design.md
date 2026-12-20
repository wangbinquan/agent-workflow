# RFC-728 设计：运行族的引用与托管最后一跳

路径相对 `packages/backend/src/`；SC = `modules/source-control/`，TE = `modules/task-execution/`。调研全文（只读 subagent，主树加 RFC-727 未提交的实现）在本会话的 scratch 里，结论与依据摘入本文。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；设计门 2026-12-20 的结论已折入，§5）

1. **带品牌、不新增铸造**：`TaskAgentRunScope.workspaceRef` 与 `taskMountRefs()`；`TaskScriptRunRequest.workspaceRef` 与 `repositories[].reference`；`TaskMechanicsState.scopeRoot` 与 `WrapperBodyMounts.scopeRoot`
   （来自 drive 加载的任务根与 `IsoHandle.containerPath`）；`ScriptTaskFacts.scopeRoot` 与 `.repos[].worktreePath`、`AgentTaskFacts.worktreePath`、`ChildCallTaskFacts.repos[].worktreePath`、`ReviewNodeExecutionPorts.scopeRoot`；
   `TaskAgentRunPolicy.templateMeta.repos[]`（`repoPath` 按存储的写法 `RepositoryRef | ''`）；TE 合并端口的 `runAgent(…, cwd)`；`TaskDeletionContentEffects.directories(…, workspaceReference?)`；`readTaskWorkspaceRef` 的返回类型；
   托管脚本族的 `path` 闭包参数。设计门补两处同样免费的：延迟准备结算投影的四个键（`application/ports/taskExecutionEffectStore.ts`，值来自 RFC-727 的物化空间）与节点运行写视图的
   `runtime.isoWorktreePath`（`application/ports/nodeRunWrites.ts` 的 `NodeRunMergeWrite` / `NodeRunProjectionWrite`，`WorkspaceRef | null`）。代码文本不变，rfc193 / rfc187 / rfc725 / rfc414 的钉点照过；
   引擎文件只用端口的索引类型，不 import SC。
2. **名为 `workspaceRef` 却不是或暂不打品牌的字段，分三类记进普查的放行表**（设计门 S2 按代码改定）：
   - **不是引用**：`ExecutionEffectRequest.workspaceRef`（本地执行绑定的令牌 `aw-execution-workspace:<ulid>`，`infrastructure/local/agentExecutionEffect.ts:54`，没有托管实现）。
   - **内容接收端的方言**（按层不同：本地的单次运行目的里是运行时管理铸造的别名 `aw-agent-workspace:<ulid>:working`，托管里是工作区引用，原生一层是原生路径）：`PortArtifactWorkspaceFile.workspaceRef`、
     `PortOutputValidationRequest.workspaceRef`、`PortOutputValidationContent.resolve(workspaceRef)`、`TaskAgentRunPurpose.outputWorkspaceRef`；`AgentTaskFacts.repoPath` 与 `templateMeta.repoPath` 是提示词变量
     `{{__repo_path__}}` 的文本。
   - **是引用、推迟**（collaboration 产出、collaboration 不持有 SC 类型）：`CollaborationReviewDispatchInput.scopeRoot`（打品牌还要改 domain 的修复动作，`domain/repairOptions.ts:69`）与 `PortArtifactReadRequest.fallbackWorkspaceRef`
     （读路由传任务根、collaboration 传作用域根，`inbound/http/portArtifactRoutes.ts:103`、`collaboration/application/review/reviewDispatch.ts:331`），去处写“collaboration 的评审派发与修复动作”。
   - 普查入口加 `portArtifactContent`、`portOutputValidation`、`taskAgentMaterial`、`executionEffect` 四个端口文件与对应的点名键，上面的字段都进得了普查。
3. **托管最后一跳**：`hostedVolumeLocation(locations, ref: WorkspaceRef | '', relative?)` 用不铸造的 `workspaceRefOrNull`（对每个输入都等于今天的解码，含运行时的 `null` / `undefined`；拒绝文本 `hosted-workspace-reference-required` 不变）。
   收方言值的三个托管接收端以 `storedWorkspaceRef` 解码（`''` 照样被拒）：`crewstation/portArtifactContent.ts`（一个局部解码函数）、`crewstation/taskAgentRunScope.ts`（输出校验）、`crewstation/taskDeletionContent.ts`
   （`removeIfPresent` 的非保留期分支）。点名清单 21 → 23。三处解码比在最后一跳统一解码好：最后一跳若收字符串，以后任何没带品牌的字符串都能悄悄过去而守卫看不见（设计门实测两种写法字节相同）。
4. **`removeIfPresent` 保持 `string`**：两个调用方分别给清理计划里的工作树与内容目录（托管是保留期引用、本地是原生目录）；拆方法或另立目录品牌都不是只改类型。
5. **上传留下**：`TaskRoutePreparedWorkspace` 改联合类型也去不掉（`MaterializedSpace` 里 `earlyError` 与 `worktreePath` 没有成败关联、“上传 ⇒ 不延迟”是两个变量间的关联、借用的宿主工作区路径归 W5 第三步），
   它的理由（RFC-727 记的上传规则）就是终态。
6. **删除 `resolveWorkspaceRef`**：没有生产读者，由守护进程一侧计算、不在托管线上（设计门四种变体探针：辅助命令的请求与回答、命令日志字节不变）；SC 的端口与本地 / 托管实现、TE 的视图，用例 3 个
   （`rfc370-isolation-workspace-bindings` 在 `expect<unknown>` 里断言它，只在运行时报错）。**唯一的可见差异**：任务镜像若回了格式不对的 resolve 路径（自家代码，实际到不了），今天在合并代理跑完后以
   `hosted-workspace-path-invalid` 失败（托管适配器为这个没人读的字段解析路径），删除后冲突转人工处理；回答里干脆没有这个字段时今天抛 `TypeError`，删除后照常走（`resolved` 为真按已解决，否则转人工）——同版本的任务镜像总是带上它（`nodeIsolation.ts` 的 `finishConflictResolution`），实际到不了（实现门 N2）。`isolationRef` 留下（删它会改托管 `isolation` 的请求与回答 JSON 与命令日志）。
7. **守卫**（`tests/architecture/rfc726-workspace-ref-brand-boundary.test.ts`）：
   - 普查入口 6 → 19（端口 12 个与 `engine/wrapper/wrapperBodyScope.ts`）；名字正则加 `scopeRoot`（`resolveWorkspaceRef` 留在正则里，重新加成裸字段会被抓到），无名清单加 5 个键；普查 106 → 150 个键；
     DEFERRED 35 → 47（第 2 条的三类，各写原因或去处）；点名清单 23；带品牌的记录按源码精确（约 112）。
   - 精度修正，各带负对照：数组按元素类型判；键的路径跳过 TypeScript 库的工具类型别名（今天的 106 个键不变）；带品牌的记录按声明、按字段认（`Pick` / `Omit` / 索引访问只在保留带品牌字段时算，
     同名记录按 import 解析；纯语法，约 0.6 s、不建程序），去掉 9 个假阳性；品牌作调用的类型实参算铸造（构造调用不算，今天没有这种写法；带品牌的记录作类型实参不算——`runAssembly<…, IsoHandle>`、
     `createWrapperScopeDriver<TaskMechanicsState>` 这类合法的实例化长得一样，实现门 S2 试过会误报）；行内 `import('…').WorkspaceRef` 与这样引进来的带品牌记录照样算（实现门 S1：改写检测时丢了，已补回并加负对照）。
   - **不做** `any` 流入的扫描（设计门 S1）：类型检查器版本精确、零误报，但完整版单跑 31 s / 7.0 GB、只查有注解目标的版本 7.6 s / 3.5 GB，放进共享进程池会压垮小内存 runner
     （`tests/rfc635-memory-heavy-units-on-small-runners.test.ts` 记过），而显式 `any` 已是 lint 失败，剩下的缺口只有 `JSON.parse` 直接赋给带品牌变量，记为余项。
8. **行为不变**：值、存储、摘要、托管辅助命令的输入与输出、错误文本逐字节不变（第 6 条的边角除外）；RFC-724 / 725 对拍、托管适配器 / 归档 / 拒绝、REST 金样与 MCP 面两个引擎全过。

## 1. 盘点（设计门实测）

- 设计门在 `2bcc37dc8` 上的整批模拟：42 个路径——生产 23（TE 20：端口 10 / composition 1 / engine 2 / infrastructure 7；SC 3，删 `resolveWorkspaceRef`），用例 17（含 3 个助手），守卫与 guard-manifest。
  生产代码 +92 / −62 行；全部包 `tsgo` 通过，静态门禁不变。本 RFC 在其上再带上节点运行写视图（约 7 个用例文件、12 个字面量）与托管脚本请求的钉点。
- 普查（模拟）：19 个入口、150 个键、49 项推迟（写视图带品牌后 47）；点名铸造 23 个文件；带品牌的记录 110（写视图带品牌后另增）。
- 行为（模拟）：66 个行为文件两个引擎 1,035 → 1,040 过（只多守卫的新用例）；受影响的 766 个文件 SQLite、511 个按引擎参数化的文件 PostgreSQL 全过。

## 2. 测试策略

- **守卫**：第 7 条的改动与精度修正，各带负对照（运行族字段回裸、推迟项变成过期、最后一跳又解码、点名清单外的解码、数组成员、工具类型别名的键、只 `Pick` 非引用字段的别名不算带品牌、品牌作类型实参）。
- **行为**：托管最后一跳对 `''` 的拒绝与今天相同；三个托管接收端的解码结果与今天相同；托管 `run-script` 请求冻结的 `worktreePath` 与 `repos`（设计门 S4：此前没有用例，把仓库路径换成工作区也全过）。
- **既有用例**：RFC-724 / 725 对拍、RFC-726 / 727 的用例、REST 金样与 MCP 面不动且全过。

## 3. RFC-294 演进

W5 第二步下（三）：运行族与引擎作用域的引用在类型上不透明，托管最后一跳不再铸造；名为 `workspaceRef` 的非引用字段明确划出。W5 第二步（引用不穿合同、类型上不透明）至此收口，余下 W5 第三步（开发自动化三个参与方与冲突合并）。

## 4. 偏离与余项

- **偏离**：三个托管接收端各自解码（比在最后一跳统一解码多两个点名文件），换来最后一跳只收带品牌的值、方言值的解码落在知道部署语义的地方；删除 `resolveWorkspaceRef` 带一处边角差异（第 6 条）。
- **余项**：T2 是语法检查，看不见（实现门 S2）：`any` 或 `as never` 流进带品牌位置（第 7 条；`as never` 在 `src` 里约 70 处、lint 不管）、由注解推断出的类型实参（`const r: WorkspaceRef = cast(…)`）、带品牌的记录作调用的类型实参、`Parameters<…>` / `ReturnType<…>` 派生的别名（`IsolationRestoreRequest`、`ScopeConflictInput`、`TaskReadRow`、`TaskRow` 等 5 个，对它们的强转不报，改动前后一样）；“引擎文件不 import SC”今天成立但不是每个引擎目录都有守卫（`engine/wrapper/wrapperBodyScope.ts` 加一行 SC import 能过全部架构用例，实现门 N4）；上传的铸造（终态）；`isolationRef`；`removeIfPresent` 的两种值；`CollaborationReviewDispatchInput.scopeRoot` 与 `PortArtifactReadRequest.fallbackWorkspaceRef`（随 collaboration）；
  W5 第三步；W4-E5。

## 5. 设计门（2026-12-20，本会话派生的只读 subagent，只审功能）

- **对象**：`2bcc37dc8` 上的三件套。门在 scratch 副本里整批模拟实现（42 个路径，补丁在 `2bcc37dc8` 上干净应用、两种方式得到同一棵树）。
- **结论**：通过、无 blocking；应改四条，均已折入上文：S1 `any` 流入的扫描精确但太重，不做、记余项（第 7 条）；S2 “不是引用”的划分与代码不符——六项新推迟其实是引用（结算投影免费带品牌，写视图同样免费），
  两项总是引用的字段改记推迟，四个点名字段原本进不了普查（第 1、2 条）；S3 删除 `resolveWorkspaceRef` 涉及 3 个用例、带一处边角差异（第 6 条）；S4 托管脚本请求的仓库路径没有用例（§2）。
  细节：计数更正、记录分析的残余盲点、类型实参规则只看调用、HEAD 上 RFC-727 的夹具账本两条红（`6a271258b` 已修）。
- **实测**：66 个行为文件两个引擎基线 1,035 → 候选 1,040，同名、零状态变化；托管最后一跳 10 个输入 × 2、三个接收端 8 个输入、托管输出校验、托管冲突解决四种变体与本地别名翻译的 1,180 行 JSON
  除第 6 条外逐字节相同；托管 `run-script` 命令的输入与拒绝相同。静态门禁全过；守卫单跑 3.3 s / 1.13 GB → 3.9 s / 1.39 GB。变异 41 个抓 40 个（tsgo 14、守卫 18、行为 8），存活的一个即 S4。
- **实现**以门的模拟补丁为起点，在其上给节点运行写视图带品牌、补托管脚本请求的钉点。

## 6. 集中验证（2026-12-20，scratch 副本，与主树逐文件一致）

- **静态**（候选 `a67624cfc`）：全部包的 `tsgo`、改动的 TS 文件 eslint `--max-warnings 0`、prettier、`lint:promises`、depcheck（5,169 个模块，0 违规）、`sync:backend-pool --check`、`architecture-report --gates` 全过。
- **核心层**（CI 同形的 SQLite 四分片）：26,666 过、1 失败——节点运行写视图带品牌后多出四个带品牌的记录（两个写视图与给它们起别名的两个端口补丁），守卫的记录清单没跟上；补进清单（`f775d6271`），复跑守卫、
  guard-manifest 与夹具读写边界的守卫 79 过。
- **PostgreSQL 半边**（设计门列出的按引擎参数化的受影响文件、本 RFC 改到的用例与 CI PostgreSQL 通道的文件，共 533 个，一个进程）：4,948 过、8 跳过、0 失败；`rfc311-perf-guards` 两个引擎一起跑 15 / 15 过。

## 7. 实现门（2026-12-20，本会话派生的只读 subagent，只审功能）

- **对象**：候选 `f775d6271`（`ce4db9cda` 之上 50 个路径）。结论：通过、无 blocking；两个引擎、两种部署形态上行为与基线相同，只差记下的 resolve 路径边角与它没记的一面（N2）。
  每个带品牌的字段的值都来自已带品牌的来源，没有哪种部署把方言值送进带品牌的字段；三类划分与代码一致。探针 243 条转写（最后一跳 16 个输入 × 5 个相对路径、三个接收端、保留期引用、托管运行与校验、本地别名翻译）
  除托管合并冲突的 8 个变体外逐字节相同，那 8 个里请求、回答与合并代理的工作目录都相同，差异只在删除的字段与记下的边角。SQLite 定向 187 个文件 1,961 过、回归集 500 个文件 4,205 过；
  两个引擎 270 个文件 4,358 过（2 个是并行建模板库撞车，单跑基线与候选都过）；CI 同形的 24 个核心单元 10,040 过（一条 5 s 超时的用例在两边都受负载影响）。变异 49 个抓 38 个。
- **S1（守卫丢了行内 import 类型的铸造）**：改写检测时 `import('…').WorkspaceRef`、这样引进来的带品牌记录、作类型实参的这种写法都不再报（基线报）→ 补回两处检测并加负对照；把这种强转写进
  `crewstation/taskDeletionContent.ts` 的变异现被守卫抓到。
- **S2（余项清单把 T2 的盲点说少了）**：`as never` 转发、注解推断的类型实参、带品牌的记录作类型实参都能过 → §4 与守卫文件头照实列出；试过把记录也算进类型实参的规则，生产里的合法实例化
  （`runAssembly<…, IsoHandle>` 五处、`createWrapperScopeDriver<TaskMechanicsState>`）会被误报，保留只认品牌本身。
- **细节**：N1 推迟清单用例标题的计数改为 47；N2 边角的另一面记进 §0 第 6 条；N3 边角与删掉的字段在本地适配器上没有用例钉住——输入对同版本的任务镜像不可达，不为它钉住偶然行为，记下；
  N4 引擎目录 import 规则的覆盖缺口记进 §4；N5 方言一组的去处改写成“内容接收端的方言（只有托管里是引用）”，与 §0 第 2 条的三类一致。
- **复验**：守卫、guard-manifest、rfc317 三个与夹具读写边界的守卫 79 过；S1 的变异被抓到；静态检查改动文件全过。

## 8. CI（2026-12-20）

- 实现提交 `0fb3eff77`（与本地已提交的 RFC-727 Done、RFC-728 设计门文档一起推送）：主 CI run 50578799888 中分片 2/4 第三次被 runner 关机信号打断（exit 143，开跑约 3 分 50 秒），其余 26 格通过、3 格按分档跳过；
  integration-opencode run 50578799812、windows-platform run 50578799800 成功。
- **归因**（`2bcc37dc8`、`6a271258b`、`0fb3eff77` 连续三次，12-19 六次全绿之后）：RFC-700 记过分片 2/4 在 16 GB runner 上内存吃紧（两个 92 个文件的语料单元并发，上一次全绿时 CI 峰值 7.3 + 6.9 GB）。
  两个高内存单元的文件清单在 `e4c85dc6b` 与 `0fb3eff77` 完全相同；守卫 `rfc726-workspace-ref-brand-boundary` 就在其中一个里，它对约 3,800 个生产文件自己再解析一遍语法树（同单元的其他语料守卫共用
  `census.ts` 的进程缓存），RFC-727 / 728 又让它的普查程序与记录分析变重。本地同种子单跑这个单元（macOS 计数）：基线 13.1 / 13.6 GB，本 RFC 改前 13.5 / 13.8 GB，守卫改用 `census.ts` 的语料缓存后
  11.7 / 10.0 GB（827 条全过）——依据指向内存，由本 session 修（守卫是 RFC-726～728 的产出），同时 12-18 的四次说明分片 2/4 本来就贴着上限（R31 一类）。
- **修复**：守卫的 T2 语料改用 `census.ts` 的 `backendUnits` 缓存（`92bf8e269`），守卫 16 条照过。`92bf8e269` 的主 CI run 50580939153 **全绿**（28 格；3 格按分档跳过），分片 2/4 跑完（9 分 16 秒），
  两个 92 个文件的单元在 CI 上峰值 6.3 / 8.2 GB（RFC-727 之前最后一次全绿是 7.3 / 6.9 GB）。一次全绿不足以证明原因：本地实测守卫的重复解析确实占内存、修后少 2～3.5 GB，但 CI 上的总量与之前相近，
  分片 2/4 依然贴着 16 GB runner 的上限（RFC-700 与 12-18 的四次已说明，R31 一类），后续再被打断时仍按 R31 记录，不以重跑追绿。
