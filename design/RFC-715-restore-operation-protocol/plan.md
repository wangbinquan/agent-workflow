# RFC-715 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。集中验证按 RFC-294 plan §0 第 7 条在共享 main 上进行、不建临时副本，确切提交以托管 CI 为准。
W9-E 的第一批；备份与落位余项是后继（design §5）。恢复改动数据路径：生产切换避开发版窗口（RFC-294 plan §5）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                       | 依赖   |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | domain：恢复操作的阶段、合法转移、操作与代次 id、准入 / 启动 / 退回的判定（纯函数与单元用例）                                                                              | —      |
| T2   | 日志：`restore-operations/` 的原子接受、CAS 重写、列出与清理、旧格式暂存的接管                                                                                             | T1     |
| T3   | application：`requestRestore` / `applyDueRestoreOperation` / `cancelStagedRestore` / `rollbackRestore` / `restoreStatus`；互斥读与三处调用（恢复、提供方迁移、纪元切换）   | T1, T2 |
| T4   | SQLite 适配器：新代次目录的暂存、逐步记账的替换、指针写入、验证、退回、保留；从 platform 搬入恢复的用例部分；`retainGenerationPointer` 补 fsync                            | T3     |
| T5   | PostgreSQL 适配器：新代次 id、各目标阶段可续、配置技能挪到激活之后、指针总是改写、验证与 `markFinalized`                                                                   | T3     |
| T6   | owner 归一参与方推广到独立部署（两个 provider）；删 platform 的任务挂起；恢复事件两个 provider 都记                                                                        | T4, T5 |
| T7   | 启动：一个预开恢复步骤（两个 provider，数据库准备之前），删 PostgreSQL 的 `afterCore` 应用；CLI 与 HTTP 走新用例，`restore status` / `rollback`；前端文案（两种语言）      | T3～T6 |
| T8   | design §3 的测试：两个引擎的真实进程杀点矩阵、失败与退回、缺陷回归、兼容与守卫；随改的既有用例、夹具、账本、池与 guard-manifest；删去 legacy 恢复路径与 `postOpenRecovery` | T1～T7 |
| T9   | 集中验证（共享 main）、实现门（派生只读 subagent，只审功能），提交推送，按 exact SHA 跟 CI；RFC-294 plan 记账、`design/plan.md` 与 `STATE.md` 转 Done                      | T8     |

## 2. 回滚

单个提交，`git revert` 即可。已按本 RFC 完成的恢复：指针是 v2 既有字段，较早的二进制照读；`restore-operations/` 被忽略；保留的原代次目录可手动删。在途的恢复操作须先续完或退回再回退代码。
