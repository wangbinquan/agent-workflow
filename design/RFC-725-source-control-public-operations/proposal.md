# RFC-725 源码控制的公开面只交参与方：工作区操作、位置解析与存储根归 owner（RFC-294 W5 第二步上）

- **状态**：Draft（2026-12-18）。依据：只读 subagent 的 W5 第二步调研（HEAD `2a9399157` 加 RFC-724 的工作树改动），本会话读码复核。用户 2026-12-04「你继续长稳推进RFC294，
  中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；本 RFC 不关闭或收缩任何既有能力（§4）。设计门与实现门由本会话派生的只读
  subagent 执行，只审功能。排在 RFC-724 之后。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/plan.md) plan §4.3 的 W5（“绝对路径不穿 public 合同”）。

## 1. 背景

W5 要求 source-control 对外只给不透明的工作区引用、绝对路径不穿公开合同。今天离这一步还差两层：

- **公开面上有本地实现**：`public/participants.ts` 把 infrastructure / composition 里按路径工作的函数直接转出——`rollbackToSnapshot`、`worktreeFilesChanged`（task-execution 的节点回滚与
  零改动告警、collaboration 的评审回滚经 bootstrap 绑定）、`composeLocalRepositoryRevisionContent` 与 `openContainedFileWithin`（workspace-insight 在 application 里当本地默认值）、
  `hostedWorkspaceOwnerFromReference`；`composition.ts` 还有三个 RFC-308 的路径绑定器（生产里没有模块外的读者）。其中两处本地实现对两种部署都绑定（`composition/nodeExecution.ts`、
  `bootstrap/crossContextClosure.ts`）：托管部署里它们拿到 `cs-workspace:` 引用，git 失败——零改动告警吞掉错误、评审回滚的执行回 `rollback-failed`（推断，设计门实测）。
- **引用由使用方自己解析与拼装**：最后一跳要真实路径的适配器（代理与脚本的工作目录、端口输出校验与产物、删除兜底、合并代理、SCIP 索引）各自拿 bootstrap 交来的 `locate` / `reference`
  闭包或直接把引用当路径用；task-execution 把 `appHome` 当 `storageRootRef` 传给 source-control，`deferredRepositoryPreparation` 还自己按 `{appHome}/worktrees/{slug}/{taskId}` 拼工作区。

把引用本身改成品牌类型（`WorkspaceRef`）是 W5 第二步的下半（另立）；本 RFC 先把操作、解析与存储根收回 owner——不改任何值的表示。

## 2. 目标

1. source-control 的公开面只交参与方与类型：按路径工作的本地函数与三个路径绑定器不再从 `public/*` / `composition.ts` 转出；节点回滚、零改动告警与评审回滚改经一个按部署选择的工作区 git
   操作参与方。
2. 最后一跳的真实路径经 source-control 的位置解析参与方取得（只有点名的 infrastructure 适配器可以用，守卫钉住），代替 bootstrap 交出的 `locate` / `reference` 闭包。
3. 存储根归 source-control：task-execution 不再传 `storageRootRef`；陈旧准备的回收与 `{appHome}/worktrees` 的布局知识移进 source-control 的准备绑定。

## 3. 非目标

- 引用的品牌类型、参与方签名里的值改类型（W5 第二步下）；开发自动化的三个参与方与冲突合并的工作区效果（W5 第三步，与 W4-E8 同改）；task-execution 交给 workspace-insight 的读模型（W4-E5）。
- 托管部署新增 git 操作（需要任务镜像的新命令）：本 RFC 只把今天的结果显式化，见 §4。
- 任何存储值、摘要、对外输出（REST / MCP / WebSocket、提示词变量、脚本环境、错误文本）的变化；schema 变化。
- 安全相关的任何内容。

## 4. 能力影响清单

没有关闭或收缩任何既有能力。托管部署里节点回滚之外的两处 git 操作（零改动告警、评审回滚）今天经本地实现失败；本 RFC 改为托管部署显式选择“不支持”的实现，**结果与今天相同**
（告警照旧不触发、评审回滚照旧 `rollback-failed`；文案若有差异由设计门实测后在 design 写明），托管里补上这两个操作另立（能力增加，不在本 RFC）。

## 5. 用户故事

- 作为维护者：source-control 的公开面只有合同；按部署选哪份实现在 bootstrap 一处，托管与本地的差异不再藏在“两边都绑同一个本地函数”里。
- 作为运维：升级前后，节点回滚、零改动告警、评审回滚、工作区上传与准备回收的行为与输出一样。

## 6. 验收标准

- **AC-1**：`public/*` 的导出不解析到 source-control 的 `infrastructure/**` 或 `composition/**`；`composition.ts` 不导出三个路径绑定器（守卫，带负对照）。
- **AC-2**：节点回滚、零改动告警与评审回滚经按部署选择的工作区 git 操作参与方；与部署无关的装配与两个 daemon 根不绑定 source-control 的本地实现。
- **AC-3**：最后一跳的真实路径只经位置解析参与方取得，调用方限于点名的适配器清单（守卫，带负对照）。
- **AC-4**：source-control 之外没有 `storageRootRef`；准备回收的布局知识在 source-control。
- **AC-5**：两个引擎、两种部署形态上的行为与输出改动前后逐字节相同（存储值、摘要、托管辅助命令参数、REST / MCP / WebSocket、提示词变量与错误文本）。
