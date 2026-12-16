# RFC-709 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。叠在 RFC-706 之后；与 RFC-710 共宿主状态组与清单，本 RFC 先落地。集中验证按 RFC-294 plan §0 第 7 条在共享 main 上进行、不建临时副本，
确切提交以托管 CI 为准。

## 1. 任务

| 编号 | 任务                                                                                                                                                           | 依赖 |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| T1   | `callTargets.ts` 改工厂（方法体逐字）、`getCallTargets` / `worktreeExpandCtx` 收实例；`composition.ts` 转出                                                    | —    |
| T2   | 部署选择加 `hostState` 组；两个部署配置各造一次、失效接线指向同一个实例；worker 给自己的空操作；应用与 HTTP 组合交下去                                         | T1   |
| T3   | design §2 的测试随改；新守卫与两个应用的测试；账本、`rfc546`、分析器、选择键计数、guard-manifest、池文件                                                       | T2   |
| T4   | 集中验证（共享 main）：tsgo、eslint、prettier、depcheck、lint:promises；后端全量（`--randomize`）；PostgreSQL 跑相关套件                                       | T3   |
| T5   | 实现门（派生只读 subagent，只审功能），修本人 findings；提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 一行、S20 进度；`design/plan.md` 与 `STATE.md` 转 Done | T4   |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
