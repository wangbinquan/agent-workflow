# RFC-711 task-execution 的评审改写队列、驱动心跳与脚本依赖构建归实例（RFC-294 S20 第七族：task-execution，S20 收尾）

- **状态**：In Progress（2026-12-16：设计门通过〔整批模拟、叠在 RFC-709 / 710 的候选上；一个守护进程内两个引擎 0 差异、两个应用之间恰好是预期的差异，没有对象需要换归属；2 条应改〔心跳表的停止挂在任务执行
  后台的终态停止 / 关闭、排空之后；测试夹具的心跳泄漏〕与 5 条细项已并入，design §5〕；叠在 RFC-709、RFC-710 之后实施）。Draft 时的记载：2026-12-16：调研完成〔只读 subagent，origin/main `ea4e0ec4a` 的后端代码〕，待设计门。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能）。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S20（R35：“task-execution 区分驱动代次、改写队列和依赖目录”）。S20 的最后一族；落地后账本 `pending` 为空、`rfc546` 的
  `OPEN_SUCCESSORS` 去掉 `RFC-294 S20`，S20 的退出门成立。叠在 RFC-709、RFC-710 之后。

## 1. 背景（调研于 `ea4e0ec4a` 的代码）

账本族 `task-execution-runtime` 的 7 条 `pending` 是三个不同的对象，按 R35 分开判范围：

- **评审改写队列**（`infrastructure/reviewMutationQueue.ts`：`taskTails`、`inflightScopeLookups`、`serializeAfterTaskLookup`）：按任务的先进先出，串行同一个应用库上的评审行、取消、属主认领与接驱动的写（底下还有
  CAS、可串行化事务与 epoch fence）。调用方是每一次驱动接入、引擎的终态取消、取消（HTTP、MCP、路由、fusion、webhook、数字员工、资源回收与空闲超时作业、父级级联）、webhook MR 终态，以及 collaboration
  的成员、评审派发、评论 / 选择与决定。等待不拒绝、不超时。
- **驱动心跳计时器**（`infrastructure/taskDriverLifecycle.ts`：`ownerHeartbeatTimers` 与测试复位钩子）：按属主令牌（任务、属主、守护进程代次、epoch）每 15 秒一次的持久心跳，被 fence 即中止驱动；在接入时起、
  释放时停。驱动归应用（每个应用一个驱动生命周期端口）。
- **脚本依赖构建**（`infrastructure/local/scriptDepsEnv.ts`：`inFlight` 与 `ensureScriptDepsEnv`）：按内容哈希合并在途构建，目录在应用 home 下（`script-envs/<lang>/<hash>`），以唯一的构建目录 + 原子 rename +
  校验胜者的清单发布（跨进程也成立）。

## 2. 目标

- **评审改写队列归应用**：同一文件里的工厂，每个应用在任务执行包里造一次（紧挨同为按应用、按任务写锁的 `createExecutionPermitRegistry()`），一个绑定名交到每个消费点；维护 worker 的组合自己一份。
- **心跳归驱动生命周期端口**：计时器表在 `createTaskDriverLifecyclePort` 里（每个应用一个，表里按执行代次的令牌一个条目），端口的停止由任务执行后台的终态停止 / 关闭在排空驱动之后调用（创建者登记停止动作，
  design §10.4；应用本身没有停止）；生产里的测试复位钩子删除，测试夹具自己停它们造的端口。
- **脚本依赖构建归宿主**：部署配置（`standaloneSelections`）造一次、交给它自己的任务运行选择（不进 `hostState`：只有配置自己的运行选择用它，托管从不在本地构建）；任务镜像每条命令一份（等同今天新进程里的空表）。
- **S20 收尾**：7 条 `pending` 删除，账本清空；`rfc546` 的 `MAX_PENDING` 0、`FAMILIES` 空、`OPEN_SUCCESSORS` 去掉 `RFC-294 S20`；分析器清单、rfc629 清单与 rfc700 计数随之收紧；RFC-294 plan 的 S20 转 Done。
- **不变**：一个守护进程内每条语句、错误（`cancel-transition-starved`、`review-not-found`、`task-execution-stale-owner`、`script-deps-install-failed` 等）、应答与时序；排队、合并与发布的语义。

## 3. 非目标

- 让脚本构建按 `rootDir` 而不是哈希合并（同一守护进程内等价，只在一个实例服务两个 home 时才有区别）；任何持久认领；任何安全加固。

## 4. 能力影响清单

无。一个守护进程内语义不变。两个应用之间：评审改写队列不再耦合——提供方切换里源与候选写的是两个库（只有 SQLite → PostgreSQL 一种同 epoch 的切换），共享一张队列只会让候选排在源上注定作废的工作后面（同
RFC-699 的归类）；心跳本就按令牌、互不相撞；脚本依赖构建照旧在同一个宿主里合并（按应用会让两次构建抢同一个目录，design §10.4“共享资源另判”）。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 无模块状态**：三个文件不再有模块级状态与旧的导出；生产里评审队列只在任务执行包（与维护 worker 的组合）里造，心跳表只在驱动生命周期端口里，脚本构建只在 `standaloneSelections`（与任务镜像的命令）里；同一个
  实例到达各自的每个消费点。
- **AC-2 AC-15 的正反场景**：同一应用的各入口共用一张评审队列；两个应用（两个库、同一任务 id）互不阻塞；心跳互不相干、fence 中止驱动；一个配置交给两个应用时同一哈希只装一次、分别组合的配置各装各的；
  后台停止时它的心跳计时器全部停下。
- **AC-3 行为**：评审、取消、驱动、脚本节点相关套件与 RFC-685 / 686 / 687 / 692 的黄金（夹具逐字不变）两个引擎全过；一个守护进程内对 HEAD 0 差异。
- **AC-4 账本与门**：账本 `pending` 为空、`rfc546` 的 S20 后继关闭；单例普查、`architecture:report --gates` 通过；新守卫登记 guard-manifest。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿（他人引入的红按归因单列）。
