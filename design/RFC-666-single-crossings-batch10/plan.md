# RFC-666 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                                                            | 依赖   |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 六对 context 的 8 条读写改经 owner（design §0 第 1～6 条）：owner 文件 3 个新增、2 个扩展；消费方端口 4 个新文件，另在 runtime-management 的 `application/ports/realtimeStore.ts` 与 resource-catalog 的 `agentBranchPorts.ts` 各加一个；bootstrap 7 个文件接线 | —      |
| T2   | 必填依赖随改：约 160 个用例文件（typecheck 列全）；运行期源码锁（design §1）                                                                                                                                                                                    | T1     |
| T3   | 账本、快照、开放后继词表与负对照（第 8 条）；新守卫与 guard-manifest                                                                                                                                                                                            | T1     |
| T4   | 集中验证：tsgo、eslint、prettier、oxlint、depcheck；`tests/architecture/`；后端全量（SQLite）；PostgreSQL 17.12 上新守卫与双引擎相关文件；RFC-653 扫描计数                                                                                                      | T1～T3 |
| T5   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                                                                                          | T4     |
| T6   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S17 进度；`STATE.md` 与 RFC 索引转 Done                                                                                                                                                               | T5     |

## 2. 回滚

单个提交，`git revert` 即可；不改表。
