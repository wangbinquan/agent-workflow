# RFC-729 设计：开发自动化的参与方与冲突合并的引用品牌

路径相对 `packages/backend/src/`；SC = `modules/source-control/`，DA = `modules/development-automation/`，TE = `modules/task-execution/`。调研全文（只读 subagent，HEAD `0fb3eff77`）在本会话的 scratch 里，
结论与依据摘入本文。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；设计门 2026-12-20 的结论已折入，§5）

1. **33 个成员带品牌、`discard` 删除（推迟的 34 项全部清掉），没有一项是“不是引用”**：托管里每个值都是 source-control 解析的 `cs-workspace:` 引用（`hostedVolumePaths`，`SC/infrastructure/crewstation/workspaceReference.ts:44-58`），本地是宿主路径。
   - `baselineRepoPath`（10 个）与冲突效果的 `baselineReference`（2 个）→ `RepositoryRef`（缓存仓库的 `cached_repos.local_path`，与任务挂载的 `repoPath` 同一个值）；
     例外 `CandidateDeliveryParticipant.push(input).baselineRepoPath` → `RepositoryRef | WorkspaceRef`（旧任务流直接从冲突场景推送合并提交，`DA/application/conflictRepairDelivery.ts:126-139`）。
   - 其余（案例根、场景工作副本、检查点根、叠加根、当前工作区、冲突场景与冲突存储根、`importCommit.sourceRepoPath`）→ `WorkspaceRef`。
2. **冲突合并的参与方进公开面**：9 个 `ConflictMergeWorkspaceEffects` 成员只在 source-control 内部调用（`SC/application/conflictMerge.ts`），真正跨模块的是 `bindConflictMergeParticipant`
   （`SC/composition/conflictMerge.ts:17-33`）给出的 `prepare` / `inspect` / `finish` / `discard`。从 `public/types` 交出 `ConflictMergeParticipant`（显式方法签名、带品牌），开发自动化的 `ConflictMergePort`
   改为它的 `Pick`（交出而没人用会让 source-control 的未消费公开符号计数 0 → 1，调研实测）。效果接口留在 source-control、照样带品牌（bootstrap 只选实现）。
3. **开发自动化复制的端口改为 source-control 参与方的 `Pick`**（`DA/application/ports/reconcilerPorts.ts` 的 `ChangeCandidatePort`、`CandidateDeliveryPort`、`ConflictMergePort`，`application/employeeWorkspace.ts`、
   `application/employeePlatformWorkItems.ts` 里的副本）：只给 source-control 一侧打品牌时，方法参数双变让两处 bootstrap 接缝悄悄编过（调研实测 `digitalEmployee.ts:344-345`、`developmentAutomation.ts:143`）。
   公开的 `CandidateDeliveryParticipant.commit` 补上实现与旧调用方已在传的 `contextEnvelope?`。七个端口（`reconcilerPorts.ts` 的 `ChangeCandidatePort` / `CandidateDeliveryPort` / `ConflictMergePort`，
   `employeeWorkspace.ts` 与 `employeePlatformWorkItems.ts` 各自的 `sourceControl` / `conflictMerge`）都改为 `Pick`，生产代码与 bootstrap 不用改。类型上的副作用（设计门 S5，接受）：手写端口要求的六个字段
   随 source-control 的合同变成可选（`push` / `fetchRemoteHead` 的 `publicationSubject`，`derive` 的 `uploadPlan` / `uploadsAlreadyPublished`，`commit` 的 `contextEnvelope` / `uploadPlan`）——以后漏传主体的调用方在运行时
   以 `publication-transport-unavailable` 失败；用例的替身要返回 source-control 完整的结果（推送回执带 `publication`、完整的候选回执、异步的 `checkpoint`）。
4. **铸造的位置**：
   - 开发自动化的一个场景布局文件（新，`DA/application/sceneLocations.ts`；案例目录、场景根、重新推导的工作副本、检查点、冲突与动作的存储根、图开发的案例根都在这里由应用根推导）——开发自动化
     按案例 / 轮次 / 尝试决定布局、不存这些路径，先例是 task-execution 的 `domain/taskMountPath.ts`；只有 `applicationSceneRoot(factory, appHome)` 收普通字符串、铸造应用根，`sceneLocation` 只从引用推导
     （设计门 S2：否则任何开发自动化文件都能经它把任意字符串变成引用，而守卫看不见）。这三个函数的调用也算铸造，调用它们的五个文件点名（实现门 S1），守卫另钉住它们的第二个参数（只有应用根收字符串）；
     交给 source-control 参与方的场景位置都在这里推导，开发自动化在同一根下的其他路径（种子、动作存储根、冻结的产物）仍是普通字符串、从不进带品牌的成员（实现门 N2 更正）；
   - 开发自动化对存储 JSON 的解码：图开发的工作区状态（`infrastructure/graph-development/employeeWorkspace.ts`）、合并请求交接记录（`mrCare.ts` / `deliveryBridge.ts`）、序列化的前状态
     （`employeeWorkspace.ts`）、冲突校验的 zod 模式（按 RFC-727 的写法给字符串模式打品牌）、尝试的前状态（`agentActionOrchestrator.ts`、`missionDeliveryChain.ts`）；
   - 本地动作场景的分配与托管树操作无类型结果的解码（`DA/application/actionWorkspace.ts` 的两处断言）。
   - 仓库引用在 source-control 读缓存仓库的地方铸造（source-control 内部）。
5. **借来的宿主工作区**（调研 Q4）：经 task-execution 的宿主启动端口带品牌（8 个生产文件、不新增铸造），`TaskRoutePreparedWorkspace.worktreePath` 改为 `WorkspaceRef | ''`；上传的铸造留下
   （`UploadPlan.worktreePath` 仍是原生层的 `string`，RFC-728 的另两个阻碍不变），理由补一句“借来的场景在上游已带品牌”。
6. **删除 `EmployeeCaseWorkspaceParticipant.discard`**：没有生产调用方，连同本地 / 托管实现与任务镜像的处理一起删；没有任何生产路径的行为变化。随之（设计门 S3，都到不了生产）：完整性检查
   `requireEmployeeCaseWorkspaceOperations` 不再要求它；任务镜像的 `employee-case` 命令拒绝 `discard`（`hosted-employee-case-operation-unknown`）；`hosted-workspace-root-removal-refused` 随命令一起消失。
   两个用例改写而不是删掉：选中范围不完整时以 `employee-case-workspace-effects-incomplete` 失败且只关闭一次、托管命令的转写与镜像的 `outside-work-volume` 拒绝都改由 `checkpoint` 承担，并加托管 `discard` 已是未知方法的断言。
7. **守卫**：DEFERRED 47 → 13；名字正则加 `workspacesRoot`（冲突存储根今天漏过）；普查纳入 `ConflictMergeParticipant` 与 `ConflictMergeWorkspaceEffects.allocate=>`（普查 150 → 156）；点名铸造加开发自动化的 9 个文件
   （23 → 33，含调用场景函数的 `composition.ts`）；带品牌的记录按源码精确（114 → 136）；**新的 T3**：七个端口与 14 个持有它们或内联同样形状的接缝（`ReconcilerPorts` 与 `DevelopmentAutomationProviders` 的三个成员、
   图开发各工厂参数里的 `sourceControl` / `candidates`）都必须是从 `@/modules/source-control/public/types` 引进来的某个 `*Participant`、它的 `Pick`、它们的交，或列出的端口别名，带负对照（设计门 S1：
   端口改回手写形状时 tsgo 照过、品牌在接缝处悄悄丢掉；实现门 S2 补上持有者与内联参数）；一个成员同时带两种品牌只许 `push` 的来源（实现门 N3）；RFC-495 ④ 与 RFC-496 ⑤ 的闭合 import 集合放进 `@/modules/source-control/public/types` 且只许类型 import（带负对照）。
8. **行为不变**：值、存储、摘要、托管辅助命令的输入与输出、错误文本逐字节不变；开发自动化的案例工作区、候选、交付与冲突合并的用例与 RFC-724～728 的对拍两个引擎全过。

## 1. 盘点（调研与设计门实测）

- 34 个推迟项：员工案例工作区 18、变更候选 2、候选交付 5、冲突合并工作区效果 9；生产方与消费方都在开发自动化（加 bootstrap 接线与 source-control 内部），code-capability / digital-employee /
  integration 不碰（digital-employee 只把冲突场景存在它从不解析的 JSON 列里，它到 source-control 也不是图上的边）。
- 规模（设计门的整批模拟，`cdf0e498a` 上 87 个文件）：生产 38 个（开发自动化 17，含 1 个新文件；source-control 14；task-execution 7），+332 / −528（`Pick` 删掉约 200 行复制的形状），bootstrap 0；
  生产改完后用例 48 个文件 246 个 `tsgo` 错。去掉类型编译成 JS 后 38 个生产文件里 27 个逐字节相同，其余 11 个只差恒等的包装函数与 `discard` 的删除。
- 守卫：推迟 47 → 13，普查 150 → 156，点名铸造 23 → 32，带品牌的记录 114 → 136，无名清单 12 → 13，T3 七个端口；守卫单跑峰值 1.37～1.49 GB → 1.33～1.44 GB，分片 2 的只读单元不增。

## 2. 测试策略

- **守卫**：§0 第 7 条的改动，每条带负对照（参与方成员回裸、开发自动化端口重新写一份形状、点名清单外的铸造、冲突存储根）。
- **行为**：开发自动化的案例工作区、候选、交付与冲突合并（本地与托管），借来的宿主工作区的启动；两个引擎的部分在集中验证里另跑 PostgreSQL 半边。
- **改锁**：RFC-495 ④、RFC-496 ⑤ 的闭合 import 集合；guard-manifest 行数；删除 `discard` 的两个用例。

## 3. RFC-294 演进

W5 第三步：source-control 公开面上的工作区 / 仓库引用全部带品牌，冲突合并的跨模块合同成为显式的公开参与方，开发自动化不再复制参与方的形状。W5 的退出门（跨 context 不进 source-control 内部、
绝对路径不穿 public 合同、引用在类型上不透明）至此达成；余下的是终态的铸造点（上传规则、collaboration 的解码）与随 collaboration 推迟的两项。

## 4. 偏离与余项

- **偏离**：开发自动化的场景布局文件是铸造点（开发自动化决定布局、source-control 只操作它）；`push` 的输入是仓库或工作区两种引用之一。
- **余项**：托管的冲突分配忽略开发自动化算出的存储根（今天的行为）；开发自动化在 9 处里有 8 处不用 source-control 返回的场景路径、自己再推导（行为相同）；source-control 合同里 `publicationSubject` 等字段可选
  （第 3 条；若对所有调用方都是必填，应在 source-control 的合同里改必填，另议）；开发自动化记录里单个字段回裸而记录仍带品牌时守卫看不见（按设计，tsgo 会抓）；点名铸造按文件放行，
  一个已点名的大文件里再多一处同类断言不报（实现门 N1；`employeePlatformWorkItems.ts`、`missionDeliveryChain.ts`、`actionWorkspace.ts`）；T3 按点名的声明检查，别处新写的复制形状要新点名；W4-E8、W4-E5；W5 推迟清单剩下的 13 项。

## 5. 设计门（2026-12-20，本会话派生的只读 subagent，只审功能）

- **对象**：`cdf0e498a` 上的三件套。门在 scratch 副本里整批模拟实现（87 个文件，补丁在 `cdf0e498a` 上干净应用）。
- **结论**：通过、无 blocking；应改五条，均已折入上文：S1 `Pick` 规则要有自己的检测（调研补丁只改了七个端口里的一个，改回手写形状时 tsgo 照过）→ T3（第 7 条）；S2 场景位置函数收普通字符串等于开放铸造 →
  只有应用根收字符串（第 4 条）；S3 `discard` 的两个用例要改写、不能删，并记下随之消失的三点（第 6 条）；S4 不照搬调研补丁（eslint 会红、缺四个 `Pick` 与 `contextEnvelope?`、没改用例）→ 以门的补丁为起点；
  S5 `Pick` 让六个字段变成可选（第 3 条，接受）。细节：33 + 1 的计数、本地绑定器的结果类型（`rfc321` 的用例改在绑定器上给传输）、`actionWorkspace` 两处断言、`allocate=>` 进普查、闭合 import 集合只许类型 import。
- **实测**：SQLite 聚焦 158 个文件 1,405 → 1,408（只多守卫的三条）；两个引擎 91 个文件 1,650 → 1,650；托管辅助命令 36 次请求与回答及存储的合并请求交接解码逐字节相同（只差绑定的案例参与方没有 `discard`）；
  直接使用者 845 个文件 7,412 过；CI 同形的 30 个共享单元 10,220 过。静态门禁全过、架构计数不变（未消费公开符号 0）。变异 26 个全抓（tsgo、守卫、两把锁与行为用例，都在每次推送时跑）。
- **实现**以门的模拟补丁为起点。

## 6. 集中验证（2026-12-20，scratch 副本，与主树逐文件一致）

- **静态**（候选 `c1135f9c5`）：全部包的 `tsgo`、改动的 TS 文件 eslint `--max-warnings 0`、prettier、`lint:promises`、depcheck（5,170 个模块，0 违规）、`sync:backend-pool --check`、`architecture-report --gates` 全过。
- **核心层**（CI 同形的 SQLite 四分片，含扫用例语料的守卫）：26,670 过、0 失败、62 跳过。
- **PostgreSQL 半边**（设计门的两个引擎聚焦清单、本 RFC 改到的按引擎参数化的用例与 CI PostgreSQL 通道的文件，共 117 个，一个进程）：1,250 过、2 跳过、0 失败。

## 7. 实现门（2026-12-20，本会话派生的只读 subagent，只审功能）

- **对象**：候选 `c1135f9c5`（`37324a288` 之上 87 个路径）。结论：通过、无 blocking；生产路径的行为除规定删掉的 `discard` 外不变（去掉类型的 JS、托管辅助命令的 38 次请求与回答、场景布局与存储状态的探针、两个引擎）。
  聚焦 SQLite 158 个文件 1,405 → 1,408、两个引擎 91 个文件 1,650 → 1,650；CI 同形的 30 个共享单元 10,220 过；守卫单跑与分片 2 的只读单元内存不增。变异 38 个抓 33 个。
- **S1（场景布局文件是守卫看不见的铸造函数）**：从未点名的文件调用 `applicationSceneRoot` / `sceneLocation`、或把 `sceneLocation` 的基改回字符串都能过 → 三个函数的调用算铸造，调用它们的五个文件点名
  （`composition.ts` 新进清单，点名 33 个文件），守卫另钉住三个函数的第二个参数（只有应用根收字符串），各带负对照。
- **S2（T3 只锁七个声明）**：`ReconcilerPorts.conflictMerge` 改成内联复制、图开发 `createGraphMrCare` 的参数改成复制形状都能过 → T3 接受列出的端口别名、认得函数参数的内联类型，补 14 个接缝（共 21 个），带负对照。
- **细节**：N1 按文件放行的粒度记入 §4；N2 场景布局文件与 §0 第 4 条的措辞更正（只有交给参与方的位置在这里推导）；N3 一个成员同时带两种品牌只许 `push` 的来源（负对照）；N4 一个用例的替身仍用部分回执（无害，留着）。
- **复验**：门报告存活的六个变异（字符串基、未点名文件里的两种场景调用、两处内联复制、两种品牌并用）全被守卫抓到；守卫、guard-manifest 与 rfc317 的守卫 78 过；`tsgo` 通过。

## 8. CI（2026-12-20）

- 实现提交 `3655e2b05`（与本地已提交的 RFC-728 Done、RFC-729 Draft 与设计门文档一起推送）：主 CI run 50604258846 **全绿**（19 格通过、4 格按分档跳过），Backend 四个分片都跑完（分片 2/4 7 分 12 秒）；
  windows-platform run 50604258765、CI timing refresh run 50604947399 都成功。没有需要归因的红。
