# RFC-663 技术设计：任务命令带上操作上下文

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `7c0637ebe`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；按设计门修订）

1. **入站创建**：task-execution 的端口 `application/ports/taskCommandContext.ts` 声明 `TaskCommandContext = { operation: CommandContext; transport: 'http' | 'mcp' }` 与工厂
   `TaskCommandContextFactory.forRequest(actor, transport)`（identity-access 的类型经此端口转出，`rfc588` 保持；传输另存一份，因为上下文自带的传输在 identity-access 私有的受信元数据里、
   task-execution 读不到）。bootstrap 以 `identityAccess.contexts.fromAuthority(directAuthority.authorityForLegacyProjection(actor), transport)` 实现并交入路由。传输由
   `platform/http/requestPrincipal.ts` 的 `requestTransportOf(c)` 统一读取 bound invoker 设的标记（路由注册表的两处也改用它，标记只剩一个读者）。覆盖 `taskRoutes.ts` 的启动
   （JSON、multipart）、取消、恢复、节点重试、同步工作流，以及 **agent / workgroup 启动**（`POST /api/agents/:id/tasks`、`/api/workgroups/:id/tasks`，同一启动内核与
   `task.created.v1`）。MCP 只到其中四个（`launch_task`〔仅 JSON〕、`cancel_task`、`resume_task`、`retry_node`）；multipart 与同步工作流只有 HTTP。上下文对象按引用传，不展开、
   不序列化；**每次命令调用一个上下文**（重试的生成与事件组以 operationId 命名，复用会撞重放检查）。
2. **命令带入**：`TaskRouteOperations` 的启动、重试、同步要求非空上下文；取消与恢复的参数必填但可为 `null`——数字员工的取消（`bootstrap/daemonModules/digitalEmployee.ts:269`、
   `application/digitalEmployeeExecution.ts:649`）与托管恢复的恢复（`composition/providerRuntime.ts:408`）没有入站请求，显式传 `null`，由此每个调用方都要表态。上下文一路到
   `children.cancel` / `resume`（可选字段）、启动内核与准入、节点重试的仓库准备分支（`RepositoryPreparationRetryAuthorization.context`，演员发起的重试必带）。
3. **事件身份**（约定写入 RFC-294 design §4.1 与 §12）：命令在自己事务里写的任务 / 节点已提交事件 `correlationRef` = 上下文的 correlationId、`causationRef` = 命令的
   operationId；`operationRef` 与事件组保持默认（`task-lifecycle:<taskId>:<rev>`，约 11 个用例文件钉着它，且级联取消每个任务各一条事件、默认组不会相撞）。节点重试的
   `task-retry:<taskId>:<…>` 与仓库准备分支的 `repo-prep-retry:<taskId>:<…>` 尾段用 operationId；恢复的意图 id（恢复生成的 `operation_ref`）取 operationId（持久命令保留自己的意图，
   内部恢复仍铸新 id），于是重新执行的节点运行连回请求。重试取消被取代的子任务时，这些取消也带重试的 id。事件时间仍取原来的时钟，不用 `ctx.now`。
4. **日志**：每个命令一行结构化日志（`loggedTaskCommand`，`application/taskCommandContext.ts`）：`command`、`outcome`（`ok` / `failed`）、失败时的 `errorCode`、`taskId`
   （启动成功时取新任务的 id，失败时为空）、`operationId`、`correlationId`、`causationId`、`transport`。失败也写——重试可能在提交准入与铸行之后、交接恢复时失败，事件已带上 operationId，
   日志必须也有。没有上下文的内部调用不写。agent / workgroup 启动经同一个函数（`task.launch-agent` / `task.launch-workgroup`）。

## 1. 改动

设计门模拟 33 个文件（15 个生产文件含 2 个新文件、17 个用例文件含 2 个新文件、guard-manifest），加 agent / workgroup 扩展（7 个生产文件与 `rfc349-task-route-launch-postgresql-adapter`），
再加本会话：失败也写日志的 `loggedTaskCommand`、恢复的意图取 operationId、仓库准备分支带上下文、`requestTransportOf` 统一读取。随改的用例与锁：`rfc359-w7` / `w8` / `w9` /
`w10`、`rfc370-task-resume-presence`、`rfc395-af2`、`rfc395-a2-task-definition`、`rfc109`、`rfc602`、`rfc396-execution-result`（经 `helpers/taskCancellation.ts`）、`helpers/retryEngine.ts`
（17 个用例共用）、`rfc104-builtin-readonly.test.ts:709-711,742` 与 `rfc103-launch-config-passthrough.test.ts:207` 的文本锁、`tests/fixtures/rfc395-direct-read-ledger.json`
（守卫直读 `task_execution_generations`）、`rfc305-architecture-lock.test.ts:467` 的 identity-access 取用清单（守卫文件，manifest 行数随之）；`rfc165-agent-launch`、
`rfc164-workgroup-engine` 加创建事件的身份断言。`rfc569`、`rfc588`、`rfc359-w8-auto-repair`（钉住的空身份信封，AC-3 的锚）不变。

## 2. 测试策略

新增 `tests/rfc663-task-command-operation-context-boundary.test.ts`（登记 guard-manifest）：

- 声明：五个操作的上下文必填（只有取消、恢复可为 `null`），负对照（缺、可选、可空、无类型）；路由每个命令建一个上下文、经 `requestTransportOf`；
- 约定：三个不同 id 的单元用例钉住“关联 = correlationId、因果 = operationId”（直接上下文两者相等，端到端分不出对调）；
- 日志：失败也写（带 `errorCode`、重抛）、启动取新任务 id、无上下文不写；agent / workgroup 启动经同一函数；
- 仓库准备分支：源码锁（准备卡住的任务夹具太重；代码路径由 rfc287 带上下文跑到）；
- 行为（两个 provider）：经 HTTP 与 MCP 跑启动、取消（含级联子任务）、恢复（含恢复生成的 `operation_ref` = operationId）、节点重试（生成、两条重试事件与交接的恢复）、同步工作流，
  断言已提交事件身份与日志；守护进程内部的取消：空身份、不写日志。
- agent / workgroup 启动的创建事件身份在 `rfc165-agent-launch`、`rfc164-workgroup-engine` 里经 HTTP 断言。

## 3. 偏离与余项

- **偏离**：无。
- **余项**：驱动在命令返回后写的事件不带 id（意图载荷参与请求哈希，不能放 id；需持久的关联列，另议）；命令里失败路径上的写（重试中子任务取消失败时 `runtimeLifecycle.trySet`
  置 failed、`escalateUnsafeContinuation`）不带 id；子任务 / call、定时、webhook、事件自动化的启动由驱动或委托上下文发起（`forCall` 已带 correlation / causation，是自然的后继）；
  查询的 `QueryContext`；修复、删除等其余命令；入站请求 id 头；`causation_ref` 无索引（今天无人按它读）；collaboration 与工作组任务房的 `correlationRef` 向本约定收敛。

## 4. RFC-294 演进

- **本步承担**：W9-C 退出门第四条的同步部分（入站创建、经 command 传入、写进任务 / 节点事件与日志）。
- **留下**：上面的余项；W9-C 由此关闭与否由设计门与实现门后裁定。

## 5. 设计门记录

派生只读 subagent（只审功能）在临时副本（`87dc4fc49`）整批模拟：核心设计两个引擎端到端可行，`rfc588` 不破；守卫 SQLite + PostgreSQL 16 例过，17 种突变全部变红；
`tests/architecture/` 1,520 例过（唯一的红是直读账本，已修）；72 个核心文件 750 例、PostgreSQL 子集 12 个文件 319 例、宽集 462 个文件 3,945 例过（`rfc305` 已修，`rfc321` 需真实
git 历史、环境性）。逐命令核对了重放安全：各命令都不重写同组同序号的事件，带上两个 id 处处安全；保持 `operationRef` 默认是对的，重试的 operationRef 用 operationId 安全。

- **应修（全部采纳，见 §0）**：1 非路由调用方 → 取消 / 恢复必填可空；2 MCP 只到四个命令；3 日志的传输另存、失败也写；4 仓库准备分支带上上下文；5 命令里失败路径的写记为余项；
  6 约定的落点是 RFC-294 design §4.1 与 §12；7 改动面列全；8 三个不同 id 的单元用例；9 agent / workgroup 启动纳入。
- **小项（采纳）**：恢复的意图取 operationId（连回重新执行的节点运行）；`requestTransportOf` 共用；§0 第 3 条“相撞”理由改写；`causation_ref` 无索引记为余项；重试取消子任务带重试的 id；
  每次命令调用一个上下文。

## 6. 集中验证（2026-12-06）

- **候选**：设计门模拟补丁与 agent / workgroup 扩展原样应用到 HEAD `c3035e579`（干净应用），再加 §0 里本会话的改动。
- **静态**：tsgo 0 错，49 个改动路径 eslint `--max-warnings 0`、prettier 无告警；`bun run depcheck` 通过（4,889 个模块，0 条违规）。
- **后端全量（SQLite，按 RFC-662 的教训不用选集）**：3,320 个用例文件 27,934 例过、2 例红，都由本次引起：
  - `rfc103-launch-config-passthrough` 的源码锁钉着模拟里重试的写法，本会话把它包进 `logged(...)` 后对不上 → 改认新写法；
  - `route-error-code-coverage`：路由新抛的 `task-command-contexts-not-composed` 没有用例点名（新守卫是未追踪文件，不进它按 `git ls-files` 取的语料）→ 守卫加一条组合用例：
    缺上下文工厂时 `mountTaskRoutes` 抛这个码（同 `rfc602` 对 `task-children-query-not-composed` 的写法），提交后被点名。
    修复后两个文件 36 例过。
- PostgreSQL 一半：设计门在两个引擎上跑过守卫与 12 个文件的子集（319 例），本会话之后的改动不涉及 SQL；以 exact SHA 的 CI 为准。

## 7. 实现门记录（2026-12-06）

另起的派生只读 subagent（只审功能）：**通过，带一条应修**，无阻断。逐个追加点核对了事件身份（创建事件覆盖四种启动、取消与每个级联子任务、恢复准入、重试的两条事件与交接的恢复、
同步、仓库准备分支），`operationRef` / 事件组除两个重试名外与 HEAD 相同；生成、意图主键、持久恢复命令、PostgreSQL 序列化重试、事件重放检查都无相撞；内部调用方不变、唯一的生产装配点
接对；每个命令恰好一行日志、错误原样重抛；响应、状态码、WS 帧、任务行与时间戳不变，访问检查在建上下文之前。30 种突变 29 种变红。SQLite 90 个相关文件 1,268 例与
`tests/architecture/` 1,521 例过（候选在临时副本里提交后，`route-error-code-coverage` 也过）；SQLite + PostgreSQL 17.12 22 个文件 574 例过。

- **应修（采纳）**：重试取消被取代的子任务时带重试的 id——代码对，但去掉这个参数没有用例会红 → 守卫加“重试取消子任务带重试身份”一例（父任务的失败节点挂着运行中的子任务）。
- **小项（采纳）**：仓库准备分支此前只有源码锁、注释说的“rfc287 带上下文跑到”不成立（那条辅助自铸上下文）→ 守卫加经生产重试命令的运行时用例（三个不同 id）；失败日志加三个守护进程级
  用例（HTTP 取消终态任务、MCP 恢复运行中任务、启动不存在的工作流）；`loggedTaskCommand` 对 `undefined` 也不写（与 `taskCommandEventIdentity` 一致）；启动参与者的 agent / workgroup
  分支也转交上下文；命令行统一记在 `task-command` 服务名下；守卫里取消的正则改为能匹配带括号的参数。
- **复验**：守卫（含合入的三例）、`rfc103`、`rfc165`、`rfc164`、`rfc370-task-resume-presence`、`rfc359-w9` 在 SQLite + PostgreSQL 17.12 上 6 个文件 178 例过；tsgo、eslint 无告警。
