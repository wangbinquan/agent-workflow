# RFC-730 workspace-insight 的快照参与方与叙述运行端口（RFC-294 W4-E5 第一步）

- **状态**：Done（2026-12-22，实现 `0d3d1c834`，CI 除依赖审计门报无关的新公告外全过，后继 `cdfe38c74` 全绿，design §8；2026-12-20 Draft、设计门）。依据：只读 subagent 的调研（HEAD `9fb911a36`，Q1～Q5，`file:line` 逐条）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：
  本 RFC 只动架构（参与方、端口、依赖方向），按授权记为已批准，取舍由本会话裁定（design §0），可推翻；本 RFC 不关闭或收缩任何既有能力（§4）。W4-E5 的第二步（持久、幂等、可取消的叙述作业）
  改变用户可见的行为，等用户回答产品问题后另立 RFC-731。设计门与实现门由本会话派生的只读 subagent 执行，只审功能；设计门 2026-12-20 通过（无 blocking，应改已折入 design §0～§4，记录见 design §5）。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/plan.md) plan 的 W4-E5（design §3.4：workspace-insight “消费 task / source-control / runtime 的不可变快照 participant”，
  不跨界的是“repo 路径、DB client、live worktree 写、无界文件正文、进程 / 模型句柄”）；承接 [RFC-453](../RFC-453-workspace-insight-module/proposal.md) 留下的债。

## 1. 背景

workspace-insight 今天经四种不同形状读任务（代码工作区查询、工作树定位、调用图工作区读模型、整份任务 DTO），经一个按活工作树读的内容视图读代码（应用层还拿到宿主路径 `indexRoot`），
运行时由 bootstrap 的闭包在运行时解析，叙述的模型运行直接用 task-execution 的系统代理运行族（进程 / 模型句柄）。目标架构要它只消费各上下文为它这个用途给出的不可变快照参与方，
不持有路径与进程句柄；RFC-294 给 workspace-insight → runtime-management 定了边，至今没用上。

## 2. 目标

1. task-execution 给出一个为洞察用途的任务快照查询（`TaskInsightSnapshot`），替代四种任务读取。
2. runtime-management 给出系统用途的运行时快照参与方（冻结所选运行时、不含秘密的值），workspace-insight 经它取运行时；bootstrap 的解析闭包退场。
3. source-control 的内容视图带快照标识（品牌化，取自今天的快照摘要），workspace-insight 的缓存按它作键；应用层不再拿宿主路径，索引改走不透明的能力。
4. 叙述的模型运行走 task-execution 交出的叙述运行参与方（task-execution → workspace-insight 不是图上的边，所以不是 workspace-insight 自有的端口），workspace-insight 不再持有系统代理运行族。

## 3. 非目标

- 持久、幂等、可取消的叙述作业，失败 / 中断的可见性，按存储产物生成，并发上限（RFC-731，等用户回答产品问题）；洞察事件；API 与 schema 变化。
- 每次读取都走钉住的不可变快照（结构 diff 与代码智能对运行中的任务仍是活查询，记为偏离）。
- 安全相关的任何内容。

## 4. 能力影响清单

没有关闭或收缩任何既有能力。两处有意的行为变化：运行中任务的调用图索引按内容快照标识作键、内容变了随之重建（调研 F5：今天按工作树路径缓存会过期；标识每根 5 秒内只读一次，索引最多晚 5 秒、托管最多 10 秒，终态的任务不读标识）；
拿别的任务的节点运行 id 查包装作用域由 200 变 404。随之删除 code-capability 里没有调用方的旧读取三件（不可达）。

## 5. 用户故事

- 作为维护者：workspace-insight 读什么、从谁读，都在为它这个用途给出的参与方里写清，不再摸到路径、进程句柄与别人的整份 DTO。
- 作为用户：变更叙述、结构 diff、代码智能与文件内容的结果照旧；运行中的任务改了代码，调用图不再停在旧的索引。

## 6. 验收标准

- **AC-1**：workspace-insight 不 import 系统代理运行族，应用层没有宿主路径，用到 runtime-management 的参与方（守卫，带负对照）。
- **AC-2**：任务读取只经一个洞察快照查询；运行时经系统运行时快照参与方冻结。
- **AC-3**：叙述、结构 diff、代码智能、文件内容与调用目标的对外输出改动前后逐字节相同（两个引擎、两种部署），只有两处有意的变化：运行中任务的调用图索引随内容快照刷新（成本写在 design §0 第 4 条）、别的任务的节点运行 id 答 404。
