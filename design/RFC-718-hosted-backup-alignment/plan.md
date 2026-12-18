# RFC-718 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。在 RFC-717 落地之后开设计门（两者都动 `composition/crewstationDatabaseBackups.ts`）。集中验证按 RFC-294 plan §0 第 7 条在共享 main 上进行。

## 1. 任务

| 编号 | 任务                                                                                                                                     | 依赖   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | platform/content：`HostedObjectPublishOptions.readBack`，在围栏翻转之前调用，失败走既有失败路径                                          | —      |
| T2   | (a) 托管备份传入读回（`objects.open` + RFC-716 一遍读回）；装配放宽 `objects`                                                            | T1     |
| T3   | (b) 目录验证下载并读回、比清单与行；新码 `backup-archive-damaged`；共享 schema 注释                                                      | —      |
| T4   | (c) 构建心跳（围栏续 `updatedAt`）、`recover()` 的时限规则、清理写的进程内重试、目录读取解开超时行                                       | —      |
| T5   | (d) `hosted-restore` 回执记 owner 归一名单与计数；验证要求任务 owner；恢复 Job 打印结果行                                                | —      |
| T6   | (e) 装配交出 `retire`；`DELETE /api/backup/:backupId`（托管）、操作目录、合同登记、MCP 面账本；设置页卡片的删除与确认、中英文案          | —      |
| T7   | 用例：design §3 全部；随改的既有用例（`rfc370-hosted-backups`、`rfc370-m3-hosted-database-restore.integration` 等）                      | T1～T6 |
| T8   | 文档：`docs/disaster-recovery.md` 托管一节、RFC-370 保留矩阵                                                                             | T1～T6 |
| T9   | 集中验证、实现门（派生只读 subagent，只审功能）、提交推送、按 exact SHA 跟 CI；RFC-294 plan 记账、`design/plan.md` 与 `STATE.md` 转 Done | T7, T8 |

## 2. 回滚

单个提交，`git revert` 即可：无 schema 变化；`hosted-restore` 回执的新增字段是可选的，回滚后旧代码照读（严格 schema 的话由设计门核对）；验证回执的形状与字节不变。
