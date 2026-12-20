# RFC-727 隔离一族与引擎状态的引用品牌（RFC-294 W5 第二步下·二）

- **状态**：Done（2026-12-20，实现 `2bcc37dc8` + CI 修复 `6a271258b`，design §8：分片 2/4 两次被 runner 关机信号打断，后继 `92bf8e269` 的 CI 全绿补上证据（design §8）；2026-12-19 Draft、设计门、实现门）。依据：只读 subagent 的调研（HEAD `e4c85dc6b`，Q1～Q7，`file:line` 逐条），本会话读码复核关键结论（platform 合同与 26 个生产引用方、18 处 `as IsoHandle`、drive 只在准备答 `ready`
  后启动、node_runs 的 iso 根只写容器路径且历史上从未写 `''`）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），
  可推翻；本 RFC 不关闭或收缩任何既有能力（§4）。设计门与实现门由本会话派生的只读 subagent 执行，只审功能；设计门 2026-12-19 通过（无 blocking，应改已折入 design §0～§2，记录见 design §5）；实现门同日通过（无 blocking，处置与复验见 design §7），集中验证见 design §6。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/plan.md) plan §4.3 的 W5（“对外只给不透明的工作区引用，绝对路径不穿 public 合同”）；承接
  [RFC-726](../RFC-726-workspace-ref-brand/proposal.md) 的余项（design §4：隔离一族、`IsoHandle`、引擎与启动状态、物化空间，同时去掉它点名的边）。

## 1. 背景

RFC-726 给工作区 / 仓库引用加了只在类型上的品牌，但隔离一族、物化空间与 source-control 内部的三段文件系统共 29 个公开成员仍是裸 `string`（守卫的推迟清单写着去处），引擎的状态也带不了品牌：
隔离句柄族 `IsoHandle` 放在 platform 合同里（platform 不能引用模块的类型），drive 的挂载是 platform 的 `TaskRepositoryMount`。于是 RFC-726 只能在八处“边”上就地铸造（`boundWorkspaceRef` 等）。
调研确认：platform 合同其实是两个所有者各自的内部表示碰巧同形——source-control 的原生隔离代码与 task-execution 引擎各用一份，二者只经 source-control 公开的隔离端口相接（两边各自翻译）。

## 2. 目标

1. 删除 platform 的隔离合同：引擎的句柄族归 task-execution（端口层，带品牌），原生句柄族归 source-control 内部；task-execution 与 source-control 之间只剩 source-control 公开的隔离端口。
2. 隔离端口的 19 个成员、物化空间的 7 个成员（两份副本一起）与 source-control 内部三段文件系统的 3 个成员改用品牌类型；推迟清单 64 → 35。
3. 引擎的挂载带品牌，在 drive 加载挂载的地方铸造一次；RFC-726 点名的八条边去掉五条（canonicalDelta、commitPushBinding、taskEngineApplication、commitPushAttempt、nodeRollback），
   上传与 collaboration 两条按其不变量改记理由，托管最后一跳随下一步。

## 3. 非目标

- 运行族端口的引用与托管最后一跳（`hostedVolumeLocation`）、引擎任务级的 scope root（下一步，W5 第二步下·三）；开发自动化的三个参与方与冲突合并（W5 第三步）；workspace-insight 的读模型（W4-E5）。
- 删除没有读者的成员（`IsolationWorkspace.isolationRef`、`resolveWorkspaceRef`）——会改托管的线上字节，不是只改类型。
- 任何值的字节、存储列、摘要、对外输出（REST / MCP / WebSocket、提示词变量、脚本环境、托管辅助命令的输入与输出、错误文本、日志）的变化；schema 变化。
- 安全相关的任何内容。

## 4. 能力影响清单

没有关闭或收缩任何既有能力：品牌只在类型上，运行时的值逐字节不变；`repositoryIdentity` 改必填只影响类型（生产总是给它）。

## 5. 用户故事

- 作为维护者：引擎拿到的工作区、隔离句柄里的路径与物化记录都是引用类型，凭空造引用过不了类型检查；隔离句柄的形状由各自的所有者定义，不再挂在 platform。
- 作为运维：升级前后行为与输出完全一样。

## 6. 验收标准

- **AC-1**：`platform/contracts/isolationWorkspace.ts` 删除；引擎句柄族在 task-execution `application/ports`、原生句柄族在 source-control 内部；架构门（platform → 模块 0、越图边 0、不可达文件账本）不变。
- **AC-2**：§2 第 2 条的 29 个成员用品牌类型；类型普查守卫的推迟清单 35 项（W5 第三步 34、共享 DTO 1），普查覆盖引擎句柄与引擎挂载所在的端口文件，带负对照。
- **AC-3**：铸造只在 source-control 与点名的文件里；五条边从点名清单里消失，新增的铸造点只在 task-execution 的 infrastructure（drive 的加载、零挂载合成的包装、iso 根的解码、回滚计划的条目），守卫带负对照。
- **AC-4**：两个引擎、两种部署形态上的行为与输出改动前后逐字节相同（RFC-724 / 725 对拍、REST 金样与 MCP 面不动且全过）。
