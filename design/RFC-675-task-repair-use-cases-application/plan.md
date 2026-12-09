# RFC-675 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                                                                                                                                                                | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | `domain/repairOptions.ts`（规则逐字、`parseAlertDetail`、`ACTIVITY_GATED_OPTIONS` 标 `ReadonlySet`）；`application/ports/taskRepairStore.ts`；`application/taskRepair.ts`（用例逐字，九处语句换成存储调用，`loadAlert` / `loadTask` 的拒绝与 `writeAudit` 的 id / 时钟留在用例）；`application/recovery/autoRepair.ts` 增绑定类型与命令工厂（design §0 第 1、2 条） | —      |
| T2   | `infrastructure/taskRepairStore.ts`（九处语句逐字）；删 `taskRouteRepairOperations.ts` 与 `taskLifecycleAutoRepairCommand.ts`（第 2 条）                                                                                                                                                                                                                            | T1     |
| T3   | `taskRouteOperations.ts` 改取与构造、`providerRuntime.ts` 类型来源、`composition/taskLifecycleRepair.ts` 转出来源；两处协作注释；锁与账本随移动更新（allowTerminal、转移表、选择语义、注册表的 `direct`、P0 `sourceFiles`、commons-manifest）（第 3、4 条）                                                                                                         | T1、T2 |
| T4   | design §2 两个清单里的用例与锁；新守卫并登记 guard-manifest（`minCorpusFiles` 与守卫里断言的下限一致）                                                                                                                                                                                                                                                              | T1～T3 |
| T5   | 集中验证：tsgo、eslint `--max-warnings 0`、prettier、depcheck、lint:promises、`architecture:report --gates`（与基线逐字相同）；后端全量（每块独立 home）；PostgreSQL 跑 design §2 的对拍清单；RFC-359 P0（SQLite 半本机，PostgreSQL 半取 CI）                                                                                                                       | T4     |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                                                                                                                                                                                              | T5     |
| T7   | 提交推送（RFC-674 已在 `7a78ecec5` 落地；guard-manifest 与 `rfc633` 两个共改文件按落地后的树改），按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S15 进度；`STATE.md` 与 RFC 索引转 Done                                                                                                                                                                           | T6     |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
