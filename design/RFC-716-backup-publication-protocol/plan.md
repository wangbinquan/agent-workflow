# RFC-716 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。集中验证按 RFC-294 plan §0 第 7 条在共享 main 上进行、不建临时副本，确切提交以托管 CI 为准。
W9-E 的第二批（第一批 RFC-715 收恢复）；归档成员与托管对齐是下一批（design §5）。备份改动数据路径：生产切换避开发版窗口（RFC-294 plan §5）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | domain：备份尝试的阶段、身份、回执与尝试记录的 schema、目录分类、保留决定、指引排序、取证去重（纯函数与单元用例）                                                   | —      |
| T2   | 发布机制：暂存、回读验证、不覆盖的发布、回执、尝试记录、清扫（含 RFC-715 的恢复临时项）；platform 只留中性步骤                                                      | T1     |
| T3   | application：`requestBackup` / 迁移前与恢复前拷贝 / `listBackups` / `verifyBackup` / 清扫；PostgreSQL 备份并入；legacy 适配器删去；保留与迁移前策略从 platform 移走 | T1, T2 |
| T4   | 读者：`doctor`、损坏与 schema 漂移指引、保留、恢复的计划与门（`restore-artifact-damaged`）                                                                          | T3     |
| T5   | 迁移前拷贝：失败的明确报错（fail closed）、损坏分支上拷贝失败不盖掉指引、取证去重；降级路径的测试                                                                   | T3     |
| T6   | 入站：CLI `backup`（加字段）、`backup list`、`backup verify [--deep]`；HTTP `POST /api/backup`（加字段）、独立部署的 `GET /api/backup`；前端显示备份 id（两种语言） | T3, T4 |
| T7   | 文档：`docs/disaster-recovery.md` 与配置注释改正                                                                                                                    | T4, T5 |
| T8   | design §3 的测试：两个引擎的真实进程杀点矩阵、缺陷回归、单元、读者、兼容与守卫；随改的既有用例、夹具、账本、池、guard-manifest 与 RFC-627 分层；nightly e2e 的措辞  | T1～T7 |
| T9   | 集中验证（共享 main）、实现门（派生只读 subagent，只审功能），提交推送，按 exact SHA 跟 CI；RFC-294 plan 记账、`design/plan.md` 与 `STATE.md` 转 Done               | T8     |

## 2. 回滚

单个提交，`git revert` 即可：归档格式、清单与文件名不变，回执与尝试记录是旁车文件（回滚之后被忽略，可手动删）；回滚之后的备份又直接写最终名。
