# RFC-649 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                              | 依赖   |
| ---- | ----------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 连接实例、撤销端口、registry 生命周期槽、server.ts 依赖（design §0 第 1～4 条）                                   | —      |
| T2   | 写点：bootstrap、resource-catalog 与 collaboration 的自有端口及逐层传入（第 5 条）                                | T1     |
| T3   | 用例与助手（第 8 条）                                                                                             | T1、T2 |
| T4   | 新增 RFC-649 边界用例；登记 guard-manifest；单例账本、rfc546、RFC-629 清单与共享池重置（第 7 条）                 | T1～T3 |
| T5   | 集中验证：tsgo、eslint、oxlint、prettier；工作树架构报告；按路径与符号选出的用例，加 `tests/architecture/` 整目录 | T1～T4 |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                            | T5     |
| T7   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S14 记进度；`STATE.md` 与 RFC 索引转 Done            | T6     |

## 2. 验证清单

- `bun run typecheck` 0 错；eslint `--max-warnings 0`、oxlint、prettier 通过。
- 工作树架构报告：可变单例去掉 `ws/` 的 6 条，其余计数不升。
- 选出的用例全部通过（SQLite 本机；PostgreSQL 取 CI）。
- 推送后 exact SHA 的 GitHub Actions 全绿；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交，`git revert` 即可。没有 schema、数据或 API 变化。
