# RFC-726 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。设计门由本会话派生的只读 subagent 执行（只审功能），在 scratch 副本里整批模拟实现并实测；
实现以它的模拟补丁为起点。集中验证在与共享主树逐文件一致的 scratch 副本里进行。排在 RFC-725 之后。设计门已跑（2026-12-19，design §5）：实现以它的模拟补丁（146 个文件）为起点。实现门已跑（2026-12-19，design §7）：第 21 个铸造点与更宽的检测、按联合成员的普查、两处未绑定文本的用例。实现 `e4c85dc6b`，CI 全绿（design §8），Done。

## 1. 任务

| 编号 | 任务                                                                                             | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------ | ------ |
| T1   | 品牌与编解码（source-control domain，`public/types` 交出）与编解码的单元用例                     | —      |
| T2   | 改类型的公开成员与 task-execution / workspace-insight / bootstrap 的使用方；collaboration 的端口 | T1     |
| T3   | 铸造收拢到 source-control 与点名的行映射                                                         | T2     |
| T4   | 守卫 T1 / T2（负对照）；guard-manifest、共享池                                                   | T2、T3 |
| T5   | 集中验证、实现门、提交推送、按 exact SHA 跟 CI；`design/plan.md` 与 `STATE.md` 转 Done           | T1～T4 |

## 2. 回滚

单个提交，`git revert` 即可：只有类型变化，运行时的值与存储不变。
