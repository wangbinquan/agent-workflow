# RFC-643 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                               | 依赖   |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | shared 新增 `tokenReadRedaction.ts`（design §0 第 3 条），包入口转出；shared 的单元用例                                                            | —      |
| T2   | resource-catalog、task-execution 各新增 `domain/tokenReadRedaction.ts`；task-execution 模块根转出 `redactEventPayload`                             | T1     |
| T3   | 读者改指（design §2）；`mcp/server.ts` 改调 `redactSensitiveString`；identity-access 收回三个 public 值、审计改取 shared                           | T1、T2 |
| T4   | 删除 `auth/tokenRedaction.ts`；注释改指新位置                                                                                                      | T3     |
| T5   | 新增 RFC-643 边界用例；登记 guard-manifest 与 RFC-624 规则；既有用例改 import、锁改指                                                              | T4     |
| T6   | 账本与计数：`architecture/counts.json`，rfc305、rfc639、rfc440、`architectureReport.ts`                                                            | T4     |
| T7   | 集中验证：tsgo、eslint、oxlint、prettier（含前台与 shared）；工作树架构报告；按路径与符号选出的用例，加 `tests/architecture/` 整目录与 shared 用例 | T1～T6 |
| T8   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                             | T7     |
| T9   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S14 记进度；`STATE.md` 与 RFC 索引转 Done                                             | T8     |

## 2. 验证清单

- `bun run typecheck`（backend、shared、frontend）0 错；eslint `--max-warnings 0`、oxlint、prettier 通过。
- 工作树架构报告：`legacy-horizontal-files` 11，其余计数不升，没有 R1、R2 边。
- 选出的用例全部通过（SQLite 本机；PostgreSQL 取 CI）。
- 推送后 exact SHA 的 GitHub Actions 全绿；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交，`git revert` 即可。没有 schema、数据或 API 变化。
