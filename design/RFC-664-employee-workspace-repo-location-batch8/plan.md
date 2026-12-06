# RFC-664 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                              | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------- | ------ |
| T1   | doctor 的密封 URL 读改经 source-control（design §0 第 1 条）                                      | —      |
| T2   | development-automation 的 `cachedRepos` 读（第 2 条）                                             | —      |
| T3   | development-automation 对 digital-employee 表的读写（第 3 条）                                    | —      |
| T4   | 账本、快照、开放后继词表；专属锁（第 4 条）                                                       | T1～T3 |
| T5   | 集中验证：tsgo、eslint、prettier、depcheck；后端全量；PostgreSQL 抽相关文件                       | T1～T4 |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings                                            | T5     |
| T7   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S17 进度；`STATE.md` 与 RFC 索引转 Done | T6     |

## 2. 回滚

单个提交，`git revert` 即可；不改表。
