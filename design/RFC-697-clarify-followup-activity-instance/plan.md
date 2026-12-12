# RFC-697 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。与 RFC-692 / 694 / 695 只共生成的与索引类文件（池文件、guard-manifest、STATE、plan），与另一会话的 CI RFC-696 共
分析器的手工清单、rfc629 的清单与池文件——逐文件避让，后落地的一方重数。

## 1. 任务

| 编号 | 任务                                                                                                                                                                   | 依赖 |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| T1   | 在途表改工厂（逐字），空闲检查收实例；collaboration 的组合、封存存储、自动派发、续跑收敛与决定命令的输入加实例                                                         | —    |
| T2   | `bootstrap/daemonModules/taskExecution.ts` 造一次、交给决定命令与续跑支持、挂在包上；`daemonHttpComposition.ts` 交给路由操作                                           | T1   |
| T3   | design §2 的测试随改；新守卫与两个应用不串的双引擎测试；账本、上限、分析器清单、rfc629 清单、SHA 锁、guard-manifest、池文件                                            | T2   |
| T4   | 集中验证：tsgo、eslint、prettier、depcheck、lint:promises、`architecture:report --gates`；后端全量（`--randomize`，提交后的副本）；PostgreSQL 跑澄清套件、守卫与新测试 | T3   |
| T5   | 实现门（派生只读 subagent，只审功能），修本人 findings；提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 一行、S20 进度；`design/plan.md` 与 `STATE.md` 转 Done         | T4   |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
