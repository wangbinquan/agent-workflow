# RFC-650 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。不拆两步：先原位拆分再迁路径会把同一批用例改两遍。

## 1. 任务

| 编号 | 任务                                                                                                              | 依赖   |
| ---- | ----------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | `platform/websocket/`：五个文件与 `ports.ts`，泛型化与两个新频道字段（design §0 第 1～3、6 条）                   | —      |
| T2   | runtime-management 的频道表、presence 端口、composition 与 public 撤回（第 4 条）                                 | T1     |
| T3   | identity-access 的围栏判定、运行时转出与 public 撤回（第 5 条）                                                   | T1     |
| T4   | bootstrap 装配与各发布方的路径（第 7 条）                                                                         | T1～T3 |
| T5   | 守卫、账本与用例（第 8 条）；新增 RFC-650 边界用例并登记 guard-manifest                                           | T1～T4 |
| T6   | 集中验证：tsgo、eslint、oxlint、prettier；工作树架构报告；按路径与符号选出的用例，加 `tests/architecture/` 整目录 | T1～T5 |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                            | T6     |
| T8   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S14 记进度；`STATE.md` 与 RFC 索引转 Done            | T7     |

## 2. 验证清单

- `bun run typecheck` 0 错；eslint `--max-warnings 0`、oxlint、prettier 通过；单二进制构建（CI）通过。
- 工作树架构报告：`legacy-horizontal-files` 0，其余计数不升；未消费的 public 名字各 context 为 0。
- 选出的用例全部通过（SQLite 本机；PostgreSQL 与 e2e 取 CI）。
- 推送后 exact SHA 的 GitHub Actions 全绿；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交，`git revert` 即可。没有 schema、数据或 API 变化。
