# RFC-706 resource-catalog 的操作协调器、代理启动保留与资源包应用锁归应用实例（RFC-294 S20 第四族：resource-catalog）

- **状态**：In Progress（2026-12-16：设计门通过〔整批模拟；一个应用内两个引擎 0 差异，两个应用之间只有预期的差异，“无”的归类成立；2 条应改与 8 条细项已并入，design §5〕；叠在 RFC-699 之后实施）。Draft 时的记载：2026-12-15：调研完成〔只读 subagent，HEAD `33ada77fd`；关键事实本会话复核过源码〕，待设计门。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：
  按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能）。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S20（2026-12-13 R35 修订：组合根按 design §10.4 确定 owner 与生存期，每族声明共享键、创建与释放方，按 plan §7
  AC-15 对拍正反场景）。前三族：RFC-697（collaboration，按应用）、RFC-698（identity-access，按守护进程）、RFC-699（intent，按应用，设计门中）；本 RFC 是第四族（resource-catalog）。

## 1. 背景（调研于 HEAD `33ada77fd`）

- **四个对象**（账本 `architecture/module-singleton-exceptions.json` 族 `resource-operations` 的 7 条 `pending`）：
  - 代理启动保留（`application/agents/agentLaunchReservation.ts`，按代理 id 计数的 Map）：任务启动从解析代理到插入任务行期间持有（`taskLaunchArms.ts`，`finally` 释放）；代理删除语义的第一项检查（在仓储事务载入行与 fence 检查之后，实现门细项），
    持有中即 409 `agent-launching`；
  - MCP 与插件两个操作协调器（`composition/resourceOperationCoordinators.ts` 的两个模块级实例，bootstrap 取用）：按资源 id 的先进先出锁、同 id 同哈希的去重、代次与逻辑时钟，id 空闲即删；
  - 资源包应用锁（`infrastructure/resourcePackageAtomicApply.ts` 的模块级 `createAtomicApplyLock()`，按“用户:预览令牌”排队；进程内排队只省重复工作，journal 的持久唯一键决定认领）。
- **一个进程里的两个应用**：测试（应用池里同批文件共用这四个对象，只因键按用例新铸、条目自清才算池安全）与 RFC-349 的提供方切换。切换时多数持有者——HTTP 请求、定时 / webhook 派发 / 事件自动化的
  作业节拍——被冻结排空；但有两类排不空（设计门 S1，HEAD 上两个引擎实测）：MCP 工具调用（`/api/mcp` 在工具跑完之前就返回流式应答，准入只计到应答返回）与 webhook 入站 / 重放的通知（`/webhooks/...`
  冻结时放行，通知不等）。这些晚到的持有者只写源库与每次操作新铸的路径，候选的实例是新的——按应用依然正确；今天它们与候选共用这四个对象，见 §4。
- **物理资源**（RFC-294 design §10.4“共享资源另判”）：这四个对象串行的写都不落在共享的可变目标上——插件安装写进每次操作新铸的 `plugins/{id}/generations/{opId}`（安装器“从不共享可变目录或在途结果”），
  更新检查用 `mkdtemp`，探测进程不写文件；资源包应用的互斥由持久认领决定。（MCP 运行时测试的目录按会话 id、迁移后的库带同样的 id，割接后源与候选可能动同一个目录——但那从来不归这四个对象串行，
  记为余项，见 design §3。）

## 2. 目标

- **四个对象归实例**：`createAgentLaunchReservation()`（同文件工厂，`acquire` / `release` / `isLaunching` 方法体逐字）、`createResourceOperationCoordinator()`（同路径，不再有模块级实例）、应用锁挪进
  `createResourcePackageAtomicApplyOperations` 的函数体。
- **每个应用造一次**：MCP 协调器在 `composeDaemonApplication` 里（紧挨 `mcpProbe`：观察包里的诊断先于资源目录包组合、构造时就要它），交到观察包、资源目录包与 HTTP 的探测用例；插件协调器与代理
  启动保留在 `composeDaemonResourceCatalogModules` 里，保留经包的返回值交到任务执行的两个启动臂（路由启动与启动参与者共用）与代理删除的持久化语义。每个字段必填，一个绑定名一以贯之。
- **账本收口**：7 条 `pending` 删除、`resource-operations` 族清零；`rfc546`、批纯度分析器的三张清单、rfc629 清单、另一会话 `rfc700` 测试钉的两个计数随之收紧。
- **不变**：一个应用内每条语句、错误（409 `agent-launching`；构造点不变的 409 `resource-operation-superseded` 在一个应用内经 HTTP 本就到不了——配置哈希含 `updatedAt`、同哈希的探测合并，只有跨应用共享代次
  时才出现，本 RFC 之后实际上不再出现，设计门 N1）、应答、键与时序；排队、去重与代次的语义。

## 3. 非目标

- 其余 S20 族；删除没有生产调用方的 `composeDatabaseAgentCatalog`（余项）；改协调器的语义；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。一个应用内语义不变；两个应用之间（测试，与 RFC-349 切换窗口——那时持有者已排空）今天的耦合都落在两个独立的库上，逐项：

- 代理启动保留：A 里在途的启动不再让 B 删除同 id 的代理 409（两个库里是两个代理）。
- 协调器：B 同哈希的探测不再搭 A 的承诺（今天 B 拿到 A 的回执、B 的库里却没有探测行），B 较新的探测不再让 A 409 被取代；MCP 的写时钟不再跨应用递增；同 id 的写不再跨应用排队（各写各的库，
  插件目录按代次新铸）。
- 资源包应用锁：同一用户与预览令牌在两个引擎里不再排队，各自库里的持久认领决定（这把锁从未提供跨进程互斥）。

切换窗口里 HEAD 还多耦合几处（设计门 S1）：源上在途的 MCP 工具对插件或 MCP 的写会让候选同 id 的写排队、与候选共用探测代次；源上 webhook 入站派生的启动会让候选删除复制过去的那个代理 409。

都属 S20 要消除的跨应用耦合（与 RFC-697、699 同一归类），不是既有能力；RFC-698 那种跨切换完成的流程这里没有。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1 无模块状态**：三个文件不再有模块级状态与旧的导出；生产里 MCP 协调器只在 `composeDaemonApplication`、插件协调器与代理启动保留只在 `composeDaemonResourceCatalogModules` 各造一次，应用锁只在引擎
  的函数体里；同一个实例到达各自的每个消费点。
- **AC-2 AC-15 的正反场景**（两个引擎）：同一应用的两个入口共用（路由启动与启动参与者持同一个保留、删除看得见；观察包、目录包与 HTTP 探测用同一个 MCP 协调器）；同宿主两个应用隔离（启动与删除、
  同哈希探测、较新探测、同 id 插件写、同令牌的资源包应用互不影响）。
- **AC-3 行为**：资源目录、MCP、插件、代理启动与资源包套件两个引擎全过；一个应用内对 HEAD 0 差异。
- **AC-4 账本与门**：`pending` 少 7、`resource-operations` 族清零；单例普查、`architecture:report --gates` 通过；新守卫登记 guard-manifest。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿（他人引入的红按归因单列）。
