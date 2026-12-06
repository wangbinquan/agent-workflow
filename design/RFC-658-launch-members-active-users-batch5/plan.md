# RFC-658 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | identity-access 活跃用户读（含事务内形状）；collaboration 事务内成员种子参与者（design §0）                         | —      |
| T2   | task-execution 五个文件改调；恢复读成员改用 RFC-654 的成员端口；bootstrap 交入                                      | T1     |
| T3   | 账本删 9 条；新增 RFC-658 边界用例并登记；随改的用例                                                                | T1、T2 |
| T4   | 集中验证：tsgo、eslint、oxlint、prettier；架构报告前后对比；按路径与符号选出的用例，加 `tests/architecture/` 整目录 | T1～T3 |
| T5   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                              | T4     |
| T6   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S17 记进度；`STATE.md` 与 RFC 索引转 Done              | T5     |

## 2. 验证清单

- `bun run typecheck` 0 错；eslint `--max-warnings 0`、oxlint、prettier 通过。
- 架构报告各门计数不升；表归属门的集合少 9 条。
- 选出的用例全部通过（SQLite 本机；PostgreSQL 取实现门与 CI）。
- 推送后 exact SHA 的 GitHub Actions 全绿；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交，`git revert` 即可。没有 schema、数据或 API 变化。
