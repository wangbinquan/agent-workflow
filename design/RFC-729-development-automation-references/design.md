# RFC-729 设计：开发自动化的参与方与冲突合并的引用品牌

路径相对 `packages/backend/src/`；SC = `modules/source-control/`，DA = `modules/development-automation/`，TE = `modules/task-execution/`。调研全文（只读 subagent，HEAD `0fb3eff77`）在本会话的 scratch 里，
结论与依据摘入本文。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **34 个成员都带品牌，没有一项是“不是引用”**：托管里每个值都是 source-control 解析的 `cs-workspace:` 引用（`hostedVolumePaths`，`SC/infrastructure/crewstation/workspaceReference.ts:44-58`），本地是宿主路径。
   - `baselineRepoPath`（10 个）与冲突效果的 `baselineReference`（2 个）→ `RepositoryRef`（缓存仓库的 `cached_repos.local_path`，与任务挂载的 `repoPath` 同一个值）；
     例外 `CandidateDeliveryParticipant.push(input).baselineRepoPath` → `RepositoryRef | WorkspaceRef`（旧任务流直接从冲突场景推送合并提交，`DA/application/conflictRepairDelivery.ts:126-139`）。
   - 其余（案例根、场景工作副本、检查点根、叠加根、当前工作区、冲突场景与冲突存储根、`importCommit.sourceRepoPath`）→ `WorkspaceRef`。
2. **冲突合并的参与方进公开面**：9 个 `ConflictMergeWorkspaceEffects` 成员只在 source-control 内部调用（`SC/application/conflictMerge.ts`），真正跨模块的是 `bindConflictMergeParticipant`
   （`SC/composition/conflictMerge.ts:17-33`）给出的 `prepare` / `inspect` / `finish` / `discard`。从 `public/types` 交出 `ConflictMergeParticipant`（显式方法签名、带品牌），开发自动化的 `ConflictMergePort`
   改为它的 `Pick`（交出而没人用会让 source-control 的未消费公开符号计数 0 → 1，调研实测）。效果接口留在 source-control、照样带品牌（bootstrap 只选实现）。
3. **开发自动化复制的端口改为 source-control 参与方的 `Pick`**（`DA/application/ports/reconcilerPorts.ts` 的 `ChangeCandidatePort`、`CandidateDeliveryPort`、`ConflictMergePort`，`application/employeeWorkspace.ts`、
   `application/employeePlatformWorkItems.ts` 里的副本）：只给 source-control 一侧打品牌时，方法参数双变让两处 bootstrap 接缝悄悄编过（调研实测 `digitalEmployee.ts:344-345`、`developmentAutomation.ts:143`）。
   公开的 `CandidateDeliveryParticipant.commit` 补上实现与旧调用方已在传的 `contextEnvelope?`。
4. **铸造的位置**：
   - 开发自动化的一个场景布局文件（新，`DA/application/sceneLocations.ts`；案例目录、场景根、重新推导的工作副本、检查点、冲突与动作的存储根、图开发的案例根都在这里由应用根推导）——开发自动化
     按案例 / 轮次 / 尝试决定布局、不存这些路径，先例是 task-execution 的 `domain/taskMountPath.ts`；
   - 开发自动化对存储 JSON 的解码：图开发的工作区状态（`infrastructure/graph-development/employeeWorkspace.ts`）、合并请求交接记录（`mrCare.ts` / `deliveryBridge.ts`）、序列化的前状态
     （`employeeWorkspace.ts`）、冲突校验的 zod 模式（按 RFC-727 的写法给字符串模式打品牌）、尝试的前状态（`agentActionOrchestrator.ts`、`missionDeliveryChain.ts`）；
   - 本地动作场景的分配（`DA/application/actionWorkspace.ts`；托管的结果已是 source-control 铸造的引用）。
   - 仓库引用在 source-control 读缓存仓库的地方铸造（source-control 内部）。
5. **借来的宿主工作区**（调研 Q4）：经 task-execution 的宿主启动端口带品牌（8 个生产文件、不新增铸造），`TaskRoutePreparedWorkspace.worktreePath` 改为 `WorkspaceRef | ''`；上传的铸造留下
   （`UploadPlan.worktreePath` 仍是原生层的 `string`，RFC-728 的另两个阻碍不变），理由补一句“借来的场景在上游已带品牌”。
6. **删除 `EmployeeCaseWorkspaceParticipant.discard`**：没有生产调用方（只有两个用例），连同本地 / 托管实现与任务镜像的处理一起删；没有任何生产路径的行为变化。
7. **守卫**：DEFERRED 47 → 13；名字正则加 `workspacesRoot`（冲突存储根今天漏过）；普查纳入 `ConflictMergeParticipant`；点名铸造加开发自动化的场景布局、几处存储解码与本地动作场景（约 23 → 32）；
   带品牌的记录按源码精确增；RFC-495 ④ 与 RFC-496 ⑤ 的闭合 import 集合放进 `@/modules/source-control/public/types`（只引类型）。
8. **行为不变**：值、存储、摘要、托管辅助命令的输入与输出、错误文本逐字节不变；开发自动化的案例工作区、候选、交付与冲突合并的用例与 RFC-724～728 的对拍两个引擎全过。

## 1. 盘点（调研实测）

- 34 个推迟项：员工案例工作区 18、变更候选 2、候选交付 5、冲突合并工作区效果 9；生产方与消费方都在开发自动化（加 bootstrap 接线与 source-control 内部），code-capability / digital-employee /
  task-execution / integration 都不碰（digital-employee 只把冲突场景存在它从不解析的 JSON 列里，它到 source-control 也不是图上的边）。
- 分步模拟：只改 source-control 公开面——生产 55 个错、用例 25 个；推荐的核心——生产 0、用例 202 个错（36 个文件）；加借来的宿主工作区——生产 0、用例 239 个错（47 个文件）。
- 规模：核心 30 个生产文件（开发自动化 17，含 1 个新文件；source-control 13），+272 / −208；借来的宿主工作区另 8 个；每处改动都是注解或强转，没有运行时值的变化。
- 行为（模拟，SQLite）：35 个受影响的行为文件 311 / 311 过；源码锁与借来的宿主工作区一组 178 个文件 1,910 过、6 个失败（守卫 4 个与两个闭合 import 集合的锁）。depcheck 过；交出的参与方被消费后架构计数在上限内。

## 2. 测试策略

- **守卫**：§0 第 7 条的改动，每条带负对照（参与方成员回裸、开发自动化端口重新写一份形状、点名清单外的铸造、冲突存储根）。
- **行为**：开发自动化的案例工作区、候选、交付与冲突合并（本地与托管），借来的宿主工作区的启动；两个引擎的部分在集中验证里另跑 PostgreSQL 半边。
- **改锁**：RFC-495 ④、RFC-496 ⑤ 的闭合 import 集合；guard-manifest 行数；删除 `discard` 的两个用例。

## 3. RFC-294 演进

W5 第三步：source-control 公开面上的工作区 / 仓库引用全部带品牌，冲突合并的跨模块合同成为显式的公开参与方，开发自动化不再复制参与方的形状。W5 的退出门（跨 context 不进 source-control 内部、
绝对路径不穿 public 合同、引用在类型上不透明）至此达成；余下的是终态的铸造点（上传规则、collaboration 的解码）与随 collaboration 推迟的两项。

## 4. 偏离与余项

- **偏离**：开发自动化的场景布局文件是铸造点（开发自动化决定布局、source-control 只操作它）；`push` 的输入是仓库或工作区两种引用之一。
- **余项**：托管的冲突分配忽略开发自动化算出的存储根（今天的行为）；开发自动化在 9 处里有 8 处不用 source-control 返回的场景路径、自己再推导（行为相同）；W4-E8、W4-E5；W5 推迟清单剩下的 13 项。
