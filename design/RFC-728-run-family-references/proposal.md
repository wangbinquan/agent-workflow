# RFC-728 运行族的引用与托管最后一跳（RFC-294 W5 第二步下·三）

- **状态**：Done（2026-12-20，实现 `0fb3eff77` + CI 修复 `92bf8e269`，CI 全绿，design §8；同日 Draft、设计门、实现门）。依据：只读 subagent 的调研（主树 HEAD `986f6a7ba` 加 RFC-727 未提交的实现，Q1～Q9，`file:line` 逐条，并在 scratch 副本里整批模拟、`tsgo` 实测）。用户 2026-12-04
  「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；本 RFC 不关闭或收缩任何既有能力（§4）。设计门与实现门由本会话派生的只读
  subagent 执行，只审功能；设计门 2026-12-20 在 RFC-727 提交之后跑、通过（无 blocking，应改已折入 design §0～§2，记录见 design §5）；实现门同日通过（无 blocking，处置与复验见 design §7），集中验证见 design §6。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/plan.md) plan §4.3 的 W5；承接 [RFC-727](../RFC-727-isolation-family-references/proposal.md) 的余项（design §0 第 3、6、8 条与 §4：
  运行族端口的引用与托管最后一跳、引擎的 `scopeRoot`）。

## 1. 背景

RFC-727 之后，引擎的挂载、任务根与隔离句柄都带品牌，但运行族的端口（代理运行的作用域、脚本运行请求、删除的内容效果）与引擎的 `scopeRoot`、各执行器的事实端口仍是裸 `string`，于是托管的最后一跳
`hostedVolumeLocation` 要对收到的字符串解码（RFC-726 点名的八条边里最宽的一条）。调研另发现：几处名为 `workspaceRef` 的字段并不是 source-control 的工作区引用——内容接收端的“方言”在本地部署里是运行时管理的别名
`aw-agent-workspace:<ulid>:working`、同一记录还装原生路径，执行效果请求里的是本地执行绑定的令牌 `aw-execution-workspace:<ulid>`。这些字段应当明确记为“不是引用”，而不是打品牌。

## 2. 目标

1. 运行族端口、引擎的 `scopeRoot` 与事实端口里携带 source-control 工作区引用的字段改用品牌类型，不新增铸造点（值都来自 RFC-727 已带品牌的任务根、挂载与隔离句柄）。
2. `hostedVolumeLocation` 只收 `WorkspaceRef | ''`、用不铸造的 `workspaceRefOrNull`；收方言值的三个托管接收端在知道自己部署语义的地方解码。
3. 名为 `workspaceRef` 却不是或暂不打品牌的字段在类型普查里分三类逐项记明（不是引用 / 内容接收端的方言 / 是引用但随 collaboration 推迟）；守卫补上精度缺口（数组、工具类型的键、按声明与字段认带品牌的记录、品牌作类型实参）。
4. 删除没有读者、也不上线的 `resolveWorkspaceRef`。

## 3. 非目标

- 上传的铸造（只有重构启动管线才能在类型上去掉，留下并记明规则）；`IsolationWorkspace.isolationRef`（删除会改托管线上与持久化的字节）；`removeIfPresent` 的拆分（两种值，不是只改类型）；
  面向 collaboration 的 `CollaborationReviewDispatchInput.scopeRoot`（要在 TE domain 再加一处 SC 类型 import 或一个铸造点，随修复动作另议）；开发自动化三个参与方与冲突合并（W5 第三步）。
- 任何值的字节、存储列、摘要、对外输出（REST / MCP / WebSocket、提示词变量、脚本环境、托管辅助命令的输入与输出、错误文本、日志）的变化；schema 变化。
- 安全相关的任何内容。

## 4. 能力影响清单

没有关闭或收缩任何既有能力：品牌只在类型上，运行时的值逐字节不变；删除的 `resolveWorkspaceRef` 没有生产读者、由守护进程一侧计算，不出现在托管线上。

## 5. 用户故事

- 作为维护者：代理与脚本运行拿到的工作目录、引擎的作用域根都是引用类型；名为 `workspaceRef` 却装着别名或令牌的字段在类型普查里写明“不是引用”，不会再被当成工作区引用。
- 作为运维：升级前后行为与输出完全一样。

## 6. 验收标准

- **AC-1**：design §0 第 1 条的字段带品牌，除三个托管接收端的解码外不新增铸造；`hostedVolumeLocation` 不再铸造（点名清单 21 → 23 个文件，去一加三）。
- **AC-2**：类型普查覆盖运行族、事实与内容接收端所在的 TE 端口文件；没打品牌的字段在放行表里逐项写原因或去处，带负对照。
- **AC-3**：`resolveWorkspaceRef` 删除，托管的请求与回答字节不变；唯一的边角差异（任务镜像回了格式不对的 resolve 路径时冲突转人工，而不是报错）记在 design §0 第 6 条。
- **AC-4**：守卫的精度修正各带负对照（今天的普查键不变；带品牌的记录按声明与字段认，假阳性去掉；品牌作类型实参算铸造）；`any` 流入的扫描不做，记余项。
- **AC-5**：两个引擎、两种部署形态上的行为与输出改动前后逐字节相同（AC-3 的边角除外；RFC-724 / 725 对拍、托管适配器的转写、REST 金样与 MCP 面不动且全过）。
