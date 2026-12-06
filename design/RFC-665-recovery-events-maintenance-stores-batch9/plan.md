# RFC-665 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                               | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| T1   | `recoveryEvents` 的读写改经 system-operations（design §0 第 1 条）；`createTaskExecutionPersistence` 的必填依赖带来约 104 个用例文件的机械随改                     | —      |
| T2   | `maintenanceState` store 迁入 system-operations；事件归档 store 拆两半、bootstrap 拼合；development-automation 的自有端口；`scripts/perf-bench.ts` 随改（第 2 条） | —      |
| T3   | `maintenanceRuns` store 迁入 system-operations、平台加工厂类型；`scripts/rfc338-maintenance-soak.ts` 与夜间 soak workflow 两处 `paths:`（第 3 条）                 | —      |
| T4   | 账本、快照、开放后继词表；rfc317 横向两例改写；census `BOOTSTRAP_FILES`；专属锁（第 4 条）                                                                         | T1～T3 |
| T5   | 集中验证：tsgo、eslint、prettier、depcheck；后端全量；PostgreSQL 抽相关文件                                                                                        | T1～T4 |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                             | T5     |
| T7   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S17 进度；`STATE.md` 与 RFC 索引转 Done                                                                  | T6     |

## 2. 回滚

单个提交，`git revert` 即可；不改表。
