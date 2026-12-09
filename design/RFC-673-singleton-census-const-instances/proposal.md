# RFC-673 单例普查认出 const 持有、被导出函数改写的模块级实例（RFC-294 S18 第四步）

- **状态**：Draft（2026-12-09）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S18（退出门的最后一项；来由 review-2026-12-06 F29）。只改测试与账本。

## 1. 背景（HEAD 在 RFC-672 之后，只读调研）

- 单例普查（`scripts/architecture-report.ts` 的 `ambientWiring`，约 `:2680-2758`）只认两种形状：顶层 `let`，以及名字匹配
  `^(set|bind|reset|register|configure|install)[A-Z]` 且直接写顶层绑定（赋值、`++/--`、`.set/.add/.delete/.clear/.push/.pop/.splice`）的导出函数。
  账本 `architecture/module-singleton-exceptions.json`：28 个例外、0 个待迁（`MAX_EXCEPTIONS 28`、`MAX_PENDING 0`，RFC-546 的分类）。
- 盲区（调研实测）：经循环变量或别的方法改写（RFC-668 之前的 `resetBroadcastersForTests` 调 `.reset()`）；名字不在前缀表里的改写函数
  （`__resetUserSidCacheForTests`、`__resetRecoveryCountersForTest`、`clearPendingFlows`、`clearEndpointCaches`、`clearTaskDriverLifecycleForTesting`、
  `clearOpencodeModelsCache` 等）；被别的文件改写的导出实例（RFC-668～671 已撤掉的广播器即此类）。按启发式，bootstrap 之外约 88 个模块级
  `const new Map/Set/WeakMap/WeakSet` 在本文件里被改写，其中约 50 个由导出函数（任意名字）改写，多数是 WeakMap / WeakSet 身份标记，少数是实时服务状态。
- `rfc629-ci-optimization-invariants` 另有一份手写的可变单例文件清单，与普查各说各的。

## 2. 目标

- **普查补洞**：导出函数无论名字都算改写者；经方法调用（`.reset()` 等）与循环变量的改写算写；导出的 `new` 实例若被别的文件改写算单例；const 持有、被导出函数改写的模块级容器列入普查。
- **分类入账**：新认出的条目按 RFC-546 的方式分“例外”（身份标记、只增缓存等，写明理由）与“待迁”（实时服务状态，归入有开放后继的族），计数上限按实测收紧。
- **platform 的 reset 钩子**：`platform` 里导出的 reset / clear / …ForTest(s) 钩子必须是登记的注册表（RFC-294 design §3 第 5 条）或已入账的例外；S18 退出门的最后一项达成。
- **一致性**：`rfc629` 的手写清单与普查对齐（由普查派生或交叉核对，设计门裁定）。

## 3. 非目标

- 迁移任何生产代码里的模块级状态（待迁条目由各自的后继处理）；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无（只改测试与账本）。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：普查认出上述形状（负对照：各形状的伪造样例都被报出）；全仓实测的新条目全部入账（例外带理由、待迁带族与后继），账本与普查逐项相等。
- **AC-2**：`platform` 的 reset 钩子全部是登记的注册表或已入账的例外；守卫钉住。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿。
