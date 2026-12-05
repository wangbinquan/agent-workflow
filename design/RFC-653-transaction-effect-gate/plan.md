# RFC-653 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。只改测试、报告与文档。

## 1. 任务

| 编号 | 任务                                                                                                   | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------------ | ------ |
| T1   | 判据模块 `transactionEffects.ts`（design §0 第 2～4 条）                                               | —      |
| T2   | 共享程序扫描一例；专用用例（例外清单、夹具、正负对照、语料下限）；登记 guard-manifest（第 1、5 条）    | T1     |
| T3   | 删去架构报告的启发式；RFC-294 design §14 与 §3 规则 6（第 6、7 条）                                    | T1     |
| T4   | 集中验证：tsgo、eslint、prettier；`tests/architecture/` 整目录与报告用例；实测耗时                     | T1～T3 |
| T5   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                 | T4     |
| T6   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S16 记进度；`STATE.md` 与 RFC 索引转 Done | T5     |

## 2. 验证清单

- `bun run typecheck` 0 错；eslint `--max-warnings 0`、prettier 通过。
- 新门在本地共享程序上为 0 发现，耗时在预算内；正负对照与语料下限全过。
- 推送后 exact SHA 的 GitHub Actions 全绿；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交，`git revert` 即可。没有生产代码、schema、数据或 API 变化。
