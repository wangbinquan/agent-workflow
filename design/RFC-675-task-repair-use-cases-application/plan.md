# RFC-675 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                | 依赖   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 修复用例的编排进 application，选项规则进 domain（design §0 第 1 条）                                                                | —      |
| T2   | 修复存储端口与 infrastructure 实现（SQL 原样）（第 2 条）                                                                           | T1     |
| T3   | 装配与取用方改取（第 3 条）；锁与账本随移动更新（第 4 条）                                                                          | T1、T2 |
| T4   | 用例与锁随改；新守卫（第 5 条）                                                                                                     | T1～T3 |
| T5   | 集中验证：tsgo、eslint、oxlint、prettier、depcheck、`architecture:report --gates`；后端全量（每块独立 home）；PostgreSQL 抽相关文件 | T4     |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                              | T5     |
| T7   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S15 进度；`STATE.md` 与 RFC 索引转 Done                                   | T6     |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
