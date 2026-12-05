# RFC-652 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。排在 RFC-650 之后（两者都改 `bootstrap/daemonApplication.ts`）。

## 1. 任务

| 编号 | 任务                                                                                                              | 依赖   |
| ---- | ----------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 实例、按句柄挂载与取用、复核经选项收实例（design §0 第 1、2 条）                                                  | —      |
| T2   | 15 个消费文件与装配改为经句柄取；bootstrap 构造与挂载（第 3～5 条）                                               | T1     |
| T3   | 用例、脚本与账本（第 6、7 条）；新增 RFC-652 边界用例并登记 guard-manifest                                        | T1、T2 |
| T4   | 集中验证：tsgo、eslint、oxlint、prettier；工作树架构报告；按路径与符号选出的用例，加 `tests/architecture/` 整目录 | T1～T3 |
| T5   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                            | T4     |
| T6   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S14 记进度；`STATE.md` 与 RFC 索引转 Done            | T5     |

## 2. 验证清单

- `bun run typecheck` 0 错；eslint `--max-warnings 0`、oxlint、prettier 通过。
- 工作树架构报告：可变单例去掉 `skillBootVerify.ts` 两条，其余计数不升。
- 选出的用例全部通过（SQLite 本机；PostgreSQL 取 CI）；`docs/audit-backlog.md:4352-4366` 的复现通过。
- 推送后 exact SHA 的 GitHub Actions 全绿；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交，`git revert` 即可。没有 schema、数据或 API 变化。
