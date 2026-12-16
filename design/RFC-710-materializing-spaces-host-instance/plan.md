# RFC-710 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。叠在 RFC-709 之后（沿用其宿主状态组；共账本、`rfc546`、分析器、池与 guard-manifest）。集中验证按 RFC-294 plan §0 第 7 条在共享 main 上
进行、不建临时副本，确切提交以托管 CI 为准。

## 1. 任务

| 编号 | 任务                                                                                                                                                           | 依赖 |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| T1   | `materializingSpaces.ts` 改工厂；写者（任务执行的准备、source-control 的物化器与效果）与读者（会话快照）收实例                                                 | —    |
| T2   | 宿主状态组加 `materializingSpaces`；两个部署配置各造一次、谓词用同一个实例；worker 组合各自一份；应用与任务执行包交下去                                        | T1   |
| T3   | design §2 的测试随改；新守卫与两个应用的测试；账本、`rfc546`、分析器、guard-manifest、池文件                                                                   | T2   |
| T4   | 集中验证（共享 main）：tsgo、eslint、prettier、depcheck、lint:promises；后端全量（`--randomize`）；PostgreSQL 跑相关套件                                       | T3   |
| T5   | 实现门（派生只读 subagent，只审功能），修本人 findings；提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 一行、S20 进度；`design/plan.md` 与 `STATE.md` 转 Done | T4   |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
