# RFC-717 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。集中验证按 RFC-294 plan §0 第 7 条在共享 main 上进行；需要构建二进制的 e2e 与发布门用例在 scratch 副本里构建（共享主树的 `dist/` 别的会话也在用），副本与候选逐文件核对一致。
W9-E 的第三批（RFC-715 恢复、RFC-716 备份之后）；托管的对齐是 RFC-718。

## 1. 任务

| 编号 | 任务                                                                                                                                                                             | 依赖   |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 字节预言先行：按调研 §2.4 手写工作流 YAML、工作区元数据、捕获条目、重建结果、回执 `members` 与恢复日志的预言（两个引擎、托管 YAML 相等），在挪动之前对现状跑绿                   | —      |
| T2   | 端口（`application/ports/backupArchiveMembers.ts`）与 domain 判定（D2 重做、D3 停放）                                                                                            | —      |
| T3   | resource-catalog：工作流导出、技能成员（贡献、校验、暂存、互换、退回），保留链接的复制                                                                                           | T2     |
| T4   | task-execution：工作区成员（捕获、重建含 D2、退回停放 D3），tar 机制随迁                                                                                                         | T2     |
| T5   | system-operations：组装与配置助手自 platform 挪入；两个 provider 的备份与恢复适配器改调参与方；PostgreSQL 恢复门加技能校验；`--skip-integrity-check` 两个引擎都越过技能校验      | T3, T4 |
| T6   | bootstrap：`backupArchiveMembers.ts` 与全部装配点（两个守护进程、CLI、`LocalRestoreDrivers`、托管构建者、测试助手）；platform 的成员代码删去                                     | T5     |
| T7   | 用例：缺陷回归（D2、D3、技能门、符号链接）、杀点矩阵加任务与工作区夹具和工作区步骤的杀点、守卫与账本（RFC-317 清零、位置 / 源码锁、RFC-562、守护进程绑技能校验）、随改的既有用例 | T1～T6 |
| T8   | 文档：`docs/disaster-recovery.md`（退回停放、符号链接、技能门）                                                                                                                  | T5, T6 |
| T9   | 集中验证、实现门（派生只读 subagent，只审功能）、提交推送、按 exact SHA 跟 CI；RFC-294 plan 记账、`design/plan.md` 与 `STATE.md` 转 Done                                         | T7, T8 |

## 2. 回滚

单个提交，`git revert` 即可：回执、恢复日志的 schema 与归档格式不变（符号链接变回绝对只影响之后新写的归档）；新增的工作目录标记（`work/worktrees/*`）在回滚后被忽略。
