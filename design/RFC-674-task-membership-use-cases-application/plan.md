# RFC-674 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                | 依赖   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 成员用例与闸门的编排进 application，规则进 domain（design §0 第 1 条）                                                              | —      |
| T2   | 成员持久化端口与 infrastructure 实现（事务体原样）；账户读改经账户端口（第 2、3 条）                                                | T1     |
| T3   | 装配与 bootstrap 接线（第 4 条）；账本删条目                                                                                        | T1、T2 |
| T4   | 用例与锁随改；新守卫（第 5 条）                                                                                                     | T1～T3 |
| T5   | 集中验证：tsgo、eslint、oxlint、prettier、depcheck、`architecture:report --gates`；后端全量（每块独立 home）；PostgreSQL 抽相关文件 | T4     |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                              | T5     |
| T7   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S15 与 S17 进度；`STATE.md` 与 RFC 索引转 Done                            | T6     |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
