# RFC-644 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                              | 依赖   |
| ---- | ----------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 6 个文件迁入 `platform/mcp/`，内部相对引用随迁（design §1）                                                       | —      |
| T2   | `McpPrincipal` 与泛型传输、`McpSurfaceSettings` 读端口（design §0 第 3、4 条）                                    | T1     |
| T3   | legacy `server.ts` 改从新位置取 `mountMcpTransport`                                                               | T1     |
| T4   | 新增 RFC-644 边界用例；登记 guard-manifest 与 RFC-624 规则；既有用例改 import、锁与账本改指                       | T1～T3 |
| T5   | 账本与计数：`architecture/counts.json`、`commons-manifest.json`、rfc305、rfc639、`architectureReport.ts`          | T1     |
| T6   | 集中验证：tsgo、eslint、oxlint、prettier；工作树架构报告；按路径与符号选出的用例，加 `tests/architecture/` 整目录 | T1～T5 |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                            | T6     |
| T8   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S14 记进度；`STATE.md` 与 RFC 索引转 Done            | T7     |

## 2. 验证清单

- `bun run typecheck` 0 错；eslint `--max-warnings 0`、oxlint、prettier 通过。
- 工作树架构报告：`legacy-horizontal-files` 5，其余计数不升，没有 R1、R2 边，platform → modules 为 0。
- 选出的用例全部通过（SQLite 本机；PostgreSQL 取 CI）。
- 推送后 exact SHA 的 GitHub Actions 全绿；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交，`git revert` 即可。没有 schema、数据或 API 变化。
