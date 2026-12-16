# RFC-699 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。集中验证按 RFC-294 plan §0 第 7 条（2026-12-13 修订）在共享 main 上进行、不建临时副本，按 `git ls-files` 取语料的用例标明实际覆盖范围，确切提交以托管 CI 为准。叠在 RFC-698 之上（共账本、`rfc546`、rfc629 的清单与注释计数、分析器清单、池文件与 guard-manifest），后落地的一方重数。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                | 依赖 |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| T1   | `turnEngine.ts` 改工厂（方法体逐字）；`cancelIntentTurn` / `settleReservedIntentTurnStartFailure` 收实例；派发与路由依赖加必填的 `turnActivity`；`composition/dispatch.ts` 一行转出 | —    |
| T2   | `composeDaemonIntentModules` 造一次交给派发与路由；应用锁挪进引擎、删测试钩子                                                                                                       | T1   |
| T3   | design §2 的测试随改；新守卫与两个应用的双引擎测试；账本、上限、分析器清单、rfc629 清单、guard-manifest、池文件                                                                     | T2   |
| T4   | 集中验证：tsgo、eslint、prettier、depcheck、lint:promises、`architecture:report --gates`；后端全量（`--randomize`，提交后的副本）；PostgreSQL 跑 intent 套件与新测试                | T3   |
| T5   | 实现门（派生只读 subagent，只审功能），修本人 findings；提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 一行、S20 进度；`design/plan.md` 与 `STATE.md` 转 Done                      | T4   |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
