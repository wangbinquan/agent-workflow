# RFC-728 设计：运行族的引用与托管最后一跳

路径相对 `packages/backend/src/`；SC = `modules/source-control/`，TE = `modules/task-execution/`。调研全文（只读 subagent，主树加 RFC-727 未提交的实现）在本会话的 scratch 里，结论与依据摘入本文。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **带品牌、不新增铸造**（调研在 scratch 副本里整批改、`tsgo` 生产代码零错）：`TaskAgentRunScope.workspaceRef` 与 `taskMountRefs()`；`TaskScriptRunRequest.workspaceRef` 与 `repositories[].reference`；
   `TaskMechanicsState.scopeRoot` 与 `WrapperBodyMounts.scopeRoot`（来自 drive 加载的任务根与 `IsoHandle.containerPath`）；`ScriptTaskFacts.scopeRoot` 与 `.repos[].worktreePath`、`AgentTaskFacts.worktreePath`、
   `ChildCallTaskFacts.repos[].worktreePath`、`ReviewNodeExecutionPorts.scopeRoot`；`TaskAgentRunPolicy.templateMeta.repos[]`（`repoPath` 按存储的写法 `RepositoryRef | ''`）；TE 合并端口的 `runAgent(…, cwd)`；
   `TaskDeletionContentEffects.directories(…, workspaceReference?)`；`readTaskWorkspaceRef` 的返回类型；托管脚本族的 `path` 闭包参数。代码文本不变，rfc193 / rfc187 / rfc725 的钉点照过。
2. **不打品牌，记为“不是引用”**（普查的放行表逐项写原因）：
   - 内容接收端的方言：`PortArtifactWorkspaceFile.workspaceRef`、`PortArtifactReadRequest.fallbackWorkspaceRef`、`PortOutputValidationRequest.workspaceRef`、`PortOutputValidationContent.resolve(workspaceRef)`、
     `TaskAgentRunPurpose.outputWorkspaceRef`——本地部署里是运行时管理铸造的别名 `aw-agent-workspace:<ulid>:working`（`modules/runtime-management/infrastructure/local/agentMaterialWorkspace.ts:94-96`），
     同一记录还在四处装原生路径（`composition/portArtifacts.ts:57-61,86`、`crewstation/taskImageExecution.ts:48-51`、本地家族的别名翻译）；托管里才是工作区引用。
   - `ExecutionEffectRequest.workspaceRef`：本地执行绑定的令牌 `aw-execution-workspace:<ulid>`（`infrastructure/local/agentExecutionEffect.ts:54`），没有托管实现。
   - `AgentTaskFacts.repoPath` 与 `templateMeta.repoPath`：提示词变量 `{{__repo_path__}}` 的值，混着 iso 工作树与任务的仓库路径。
   - `CollaborationReviewDispatchInput.scopeRoot`：面向 collaboration，打品牌要在 TE domain 再加一处 SC 类型 import 或一个铸造点（外加 6 个用例文件），随修复动作另议。
3. **托管最后一跳**：`hostedVolumeLocation(locations, ref: WorkspaceRef | '', relative?)` 用不铸造的 `workspaceRefOrNull`（`''` → `null` 与今天的解码相同，拒绝文本 `hosted-workspace-reference-required` 不变；
   RFC-725 对拍的 `hosted-locations` 块与托管适配器的转写在调研里照过）。收方言值的三个托管接收端在知道“托管里它是工作区引用”的地方以 `storedWorkspaceRef` 解码：`crewstation/portArtifactContent.ts`（三处）、
   `crewstation/taskAgentRunScope.ts`（输出校验）、`crewstation/taskDeletionContent.ts`（`removeIfPresent` 的非保留期分支）。点名清单 21 → 23（去 `hostedVolumeLocation.ts`，加这三个）。
   先滤掉未绑定的调用方（`executionWorkspaces`、`taskDeletionContent`、`taskArchiveSources`）不动。
4. **`removeIfPresent` 保持 `string`**：两个调用方分别给清理计划里的工作树（`infrastructure/taskDeleteRecovery.ts:127`）与内容目录（`:140`，托管是保留期引用、本地是原生目录）；拆方法或另立目录品牌都不是只改类型。
5. **上传留下**：`TaskRoutePreparedWorkspace` 改联合类型也去不掉——`MaterializedSpace` 里 `earlyError` 与 `worktreePath` 没有成败关联（17 个文件带 `earlyError`），“上传 ⇒ 不延迟”是两个变量间的关联、类型收窄不了，
   借用的宿主工作区路径归 W5 第三步；要去掉得做运行时收窄或重构启动管线（约 25～30 个文件）。它的理由（RFC-727 记的上传规则）就是终态。
6. **删除 `resolveWorkspaceRef`**：没有生产读者（TE 的端口结果类型早已丢掉它），由守护进程一侧计算、不在托管线上；4 个生产文件、2 个用例。`isolationRef` 留下：删它会改托管 `isolation` 的请求与回答 JSON
   以及托管命令日志的 `request_json` / `outcome_json`。
7. **守卫**（`tests/architecture/rfc726-workspace-ref-brand-boundary.test.ts`）：
   - 普查入口 6 → 15（加 9 个 TE 端口文件）；名字正则加 `scopeRoot`，无名清单加 3 个键；普查 106 → 145 个键；DEFERRED 35 → 47（加第 2 条的 12 项，原因逐项）。
   - MINT_SITES 21 → 23（第 3 条）；BRANDED_RECORDS 按源码精确。
   - 三处精度修正，各带负对照：`isBranded` 拆开数组（`taskMountRefs=>` 打印成 `readonly WorkspaceRef[]`）；键的路径跳过 TypeScript 库里的工具类型别名（`Readonly.repoPath`、`Partial.isoWorktreePath`、
     `Omit.scopeRoot` 得到准确路径，今天的 106 个键不变）；带品牌的记录按声明、按字段认（`Pick` 了不含引用字段的别名、索引访问不再算），去掉 9 个假阳性名字，记录清单落到 108 个。
   - RFC-727 实现门 N4 的两个盲点一并处理：品牌作类型实参的铸造（`z.custom<WorkspaceRef>(…)`、`f<RepositoryRef>(…)`）在点名清单外报出；`any` 流进带品牌位置的铸造语法上看不见，由类型检查器对点名清单外的文件做一遍“返回 / 赋值 / 实参的源类型是 `any`、目标类型带品牌”的扫描（带负对照）。普查里只有 `""` / `null` / `undefined` 的成员 RFC-727 已改为报裸。
8. **行为不变**：值、存储、摘要、托管辅助命令的输入与输出、错误文本逐字节不变；RFC-724 / 725 对拍、托管适配器 / 归档 / 拒绝、REST 金样与 MCP 面两个引擎全过。

## 1. 盘点（调研实测）

- 规模：约 33 个路径——生产 18 个文件（全在 TE：端口 9、composition 1、engine 2、infrastructure 6，其中 3 个是第 3 条的解码），用例 12 个（`wsRef` / `storedWorkspaceRef` / `expect<unknown>`，含 2 个助手），
  守卫与 guard-manifest；第 6 条另加 4 个生产文件、2 个用例。
- 模拟的整批改动：`tsgo` 通过；点到改动文件的 106 个用例文件 SQLite 下 864 过、5 失败——2 个是本 RFC 要改的守卫用例，3 个来自调研的 scratch 环境本身（没有 git 历史、shared 包重复、缺根目录文件）。
- PostgreSQL：推送时 PostgreSQL 通道覆盖 RFC-724 / 725 对拍、RFC-725 归档来源与 RFC-727 的用例；改到的四个按引擎参数化的文件（rfc414 端口绑定、rfc370 继承工作区、评审执行上下文、代理家族驱动）在集中验证里另跑 PostgreSQL 半边。

## 2. 测试策略

- **守卫**：第 7 条的改动与三处精度修正，各带负对照（运行族字段回裸、放行表里的“不是引用”被改成品牌或消失、点名清单外的解码、`readonly string[]` 的数组成员、工具类型别名的键、只 `Pick` 非引用字段的别名不算带品牌）。
- **行为**：托管最后一跳对 `''` 的拒绝与今天相同（对拍与托管适配器的转写不动）；三个托管接收端对方言值的解码与今天的结果相同；删除 `resolveWorkspaceRef` 后托管合并冲突解决的请求与回答字节不变。
- **既有用例**：RFC-724 / 725 对拍、RFC-726 / 727 的用例、REST 金样与 MCP 面不动且全过。

## 3. RFC-294 演进

W5 第二步下（三）：运行族与引擎作用域的引用在类型上不透明，托管最后一跳不再铸造；名为 `workspaceRef` 的非引用字段明确划出。W5 第二步（引用不穿合同、类型上不透明）至此收口，余下 W5 第三步（开发自动化三个参与方与冲突合并）。

## 4. 偏离与余项

- **偏离**：三个托管接收端各自解码（比在最后一跳统一解码多两个点名文件），换来最后一跳只收带品牌的值、方言值的解码落在知道部署语义的地方。
- **余项**：上传的铸造（终态，见第 5 条）；`isolationRef`（删除改线上字节）；`removeIfPresent` 的两种值；`CollaborationReviewDispatchInput.scopeRoot`；W5 第三步；W4-E5。
