# RFC-673 单例普查认出 const 持有、被导出函数改写的模块级实例（RFC-294 S18 第四步）

- **状态**：Done（2026-12-09，`4a7a9896`）。exact SHA 的主 CI run 48292948897 全绿（第 1 次尝试，21 个作业通过、4 个按范围跳过）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门（2026-12-09）按模拟定稿判据、分类、后继与 `rfc629` 的处置；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S18（退出门的最后一项；来由 review-2026-12-06 F29）。只改测试、账本与 RFC-294 的计划文档。

## 1. 背景（HEAD `07d980e1`，设计门模拟实测）

- 单例普查是 `packages/backend/tests/architecture/architectureReport.ts` 的 `mutableSingletons`（`:2686-2758`）；`buildArchitectureReport` 在 `:3035`
  把它记成报告的 `ambientWiring`，`scripts/architecture-report.ts` 只是命令行外壳。它只认两种形状：顶层 `let`，以及名字匹配
  `^(set|bind|reset|register|configure|install)[A-Z]`（`register(Route|Operation|BoundOperation)` 除外）且直接写顶层绑定（赋值、`++/--`、
  `.set/.add/.delete/.clear/.push/.pop/.splice`）的导出函数；按名字比对，不做作用域解析。账本 `architecture/module-singleton-exceptions.json`：
  28 个例外、0 个待迁（`MAX_EXCEPTIONS 28`、`MAX_PENDING 0`）。
- 盲区（实测）：
  - 经循环变量的 `.reset()`（RFC-668 之前的 `resetBroadcastersForTests`）——元素的类在语法上不可知，“对接收者调方法”的说法认不出它；
  - 名字不在前缀表里的改写函数：`__resetUserSidCacheForTests`、`__resetRecoveryCountersForTest`、`__setCachedGitCapabilitiesForTesting`、`clearPendingFlows`、
    `clearEndpointCaches`、`clearTaskDriverLifecycleForTesting`、`clearOpencodeModelsCache` 等；
  - const 持有、在模块求值之后被写的状态 96 处（`WeakMap` 36、`Map` 27、`WeakSet` 23、`Set` 2、对象字面量 1、后端类实例 5〔`KeyedSerialQueue` 4、
    `Semaphore` 1〕、工厂实例 2〔`createAtomicApplyLock()`〕），多数是按身份记的标记与侧表，另有 12 处活的服务状态；其中 11 处只经辅助函数的参数
    （`frozenCapability(value, takeoverProofs)`）或条件别名（`flag ? targetCache : cache`）被写；
  - 被别的文件写或按值取用的导出实例 3 处：`platform/workspace/materializingSpaces.ts` 的 `materializingSpaces`（source-control 与 task-execution 写），
    resource-catalog 组合层的 `mcpOperationCoordinator` / `pluginOperationCoordinator`（bootstrap 取用）。
- platform 导出的 reset / clear / …ForTest(s) 钩子 13 个：注册表 4（`routeRegistry` 1、`catalog` 3），RFC-546 的例外 5，旧判据看不见的 3
  （`win32Acl.__resetUserSidCacheForTests`、`recoveryCounters.__resetRecoveryCountersForTest`、`gitVersion.__setCachedGitCapabilitiesForTesting`），
  不写模块状态的测试接缝 1（`daemonLock.writePidFileForTest`）。
- `rfc629-ci-optimization-invariants` 的可变单例文件集 = 账本里非纯类别的例外与待迁的文件 + 手写的 18 个；放宽判据后照公式派生会多出 11 个早已在
  批跑池里跑着的文件，三个池的纯度断言变红。

## 2. 目标

- **普查补洞**（判据见 design D1）：导出声明不论名字都算改写者；写的形状覆盖容器改写调用、生命周期调用、赋值 / 自增 / `delete` / `Object.assign`
  一族与后端类 / 工厂的改写成员，经别名、条件别名、`for … of` 变量、迭代回调参数、取出的元素与辅助函数的参数抵达，按词法作用域解析；
  多两个种类：`module-instance`（const 持有、本文件模块求值之后被写）与 `exported-mutable-instance`（被别的文件写，或有状态的实例被按值取用）。
- **分类入账**：新认出的 207 条按 RFC-546 分“例外”（连原 28 条共 203 条，新增类别 4 个）与“待迁”（32 条、7 族，`removeWhen` 指向新立的
  RFC-294 S20）；上限按实测收紧为 203 / 32。
- **platform 的 reset 钩子**：只能在登记的注册表文件里（RFC-294 design §3 第 5 条），或是账本里的例外；`platform/mcp`、`platform/websocket`
  不导出钩子；不写模块状态的测试接缝逐个列名。S18 退出门的最后一项达成。
- **一致性**：`rfc629` 的可变单例文件集照旧由账本派生，新入账、已在批跑池里跑着且状态不跨用例文件的 11 个文件逐个列出理由；有效集合与 HEAD
  相同（24 个文件），CI 分批不变。

## 3. 非目标

- 迁移任何生产代码里的模块级状态（待迁由 S20 的后继处理）；改变 CI 分批；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无（只改测试、账本与计划文档）。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：判据认出 design D1 的全部形状（负对照逐形状报出；只读访问、局部状态、同名遮蔽、重绑局部别名、模块求值期的初始化、环境声明与
  全局别名不报）；全仓实测 235 条与账本逐项相等（例外 203 条带类别与理由，待迁 32 条带族、理由与以开放后继开头的 `removeWhen`）。
- **AC-2**：platform 的 13 个钩子全部是登记的注册表（4）或已入账的例外（8），不写状态的接缝（1）列名；`platform/mcp`、`platform/websocket` 没有钩子；
  `rfc673-singleton-census-boundary` 钉住并登记 guard-manifest。
- **AC-3**：`rfc629` 的有效可变单例文件集与 HEAD 相同，三个批跑池的纯度断言照旧；`architecture:report --gates` 除源 SHA 一行外不变
  （`report.json` 只有 `ambientWiring` 由 28 增至 235）。
- **AC-4**：随判据改动的他人锁（`rfc376`、`rfc535`、`rfc536`、`rfc541`、`rfc542`、`rfc548`、`rfc651`、`rfc652`）只补认新判据报出的条目或把断言收窄到
  自己的文件 / 一族，原意不变。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿。
