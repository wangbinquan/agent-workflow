# RFC-662 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                      | 依赖   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 预言提取脚本与 HEAD 冻结的预言文件（design §0 第 6 条）                                                                                   | —      |
| T2   | `AppErrorCategory` 扩展、`DomainError` 改带类别、子类定义（第 1、2 条）                                                                   | —      |
| T3   | `platform/http/errorResponse.ts`：映射表、`httpStatusOf`、迁来的 `errorHandler`；`server.ts` / `boundOperationInvoker.ts` 改取（第 3 条） | T2     |
| T4   | 163 处构造、8 处转交、读者、CrewStation 协议与事件、统计读 worker（第 4、5 条）                                                           | T2、T3 |
| T5   | 用例：新守卫、改造或读状态的既有用例                                                                                                      | T1～T4 |
| T6   | 集中验证：tsgo、eslint、prettier；选出的用例 SQLite 全量，PostgreSQL 抽相关文件                                                           | T1～T5 |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                    | T6     |
| T8   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§4.6 记 W9-C 进度；`STATE.md` 与 RFC 索引转 Done                                | T7     |

## 2. 回滚

单个提交，`git revert` 即可；线上格式不变，无数据迁移。
