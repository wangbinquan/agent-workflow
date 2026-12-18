# RFC-718 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。设计门在 RFC-717 落地（`70348108`）之后跑过（2026-12-18，design §5），实现以它的模拟补丁为起点，按 design §0 的改定补齐。集中验证在与共享主树逐文件一致的 scratch 副本里进行（构建与依赖 `git ls-files` 的检查需要提交）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                                             | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| T1   | platform/content：`HostedObjectPublishOptions.readBack`，在围栏翻转之前调用，失败走既有失败路径                                                                                                                                                  | —      |
| T2   | (a) 托管备份传入读回（`objects.open` 完整下载一次、客户端核对摘要与大小，不落盘）；装配的 `objects` 改为 `Pick<…, 'open'>`                                                                                                                       | T1     |
| T3   | (b) 目录验证下载并读回（RFC-716 一遍读回）、查托管归档的形状、比清单与行；新码 `backup-archive-damaged`（含今天的事实不符）；共享 schema 注释                                                                                                    | —      |
| T4   | (c) 构建心跳（`startInterval`，围栏续 `updatedAt`）、`recover()` 的时限规则（一条带条件的更新）、清理写的进程内重试、目录把超时行呈现为失败                                                                                                      | —      |
| T5   | (d) `hosted-restore` 回执记 owner 归一名单与计数；验证要求 bootstrap 为恢复 Job 绑定的每个 owner；恢复 Job 打印结果行                                                                                                                            | —      |
| T6   | (e) 装配交出 `retire`（加存在检查，不存在 404）；`DELETE /api/backup/:backupId`（托管）、操作目录、合同登记（不进 MCP 面账本）；设置页卡片的删除与确认、中英文案                                                                                 | —      |
| T7   | 用例：design §3 全部（含 (d) 的托管恢复集成用例进推送档的 PostgreSQL 通道）；随改的既有用例、钉与账本（design §3 的清单：`rfc370-hosted-backups` 夹具、合同登记、RFC-662 预言、RFC-518 导出钉、PostgreSQL 通道与共享池、`overlay-ux-inventory`） | T1～T6 |
| T8   | 文档：`docs/disaster-recovery.md` 托管一节、RFC-370 保留矩阵                                                                                                                                                                                     | T1～T6 |
| T9   | 集中验证、实现门（派生只读 subagent，只审功能）、提交推送、按 exact SHA 跟 CI；RFC-294 plan 记账、`design/plan.md` 与 `STATE.md` 转 Done                                                                                                         | T7, T8 |

## 2. 回滚

单个提交，`git revert` 即可：无 schema 变化；`hosted-restore` 回执的新增字段是可选的，回滚后旧代码照读（严格 schema 的话由设计门核对）；验证回执的形状与字节不变。
