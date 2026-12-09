# RFC-671 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                               | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------------------------ | ------ |
| T1   | tasks-list 主题工厂与上下文类型落位；`createRealtimeTopics()` 与频道表收 `tasksList`（design §0 第 1 条）          | —      |
| T2   | 九处发布方改为必填输入、接线到同一实例；告警合一；成员变更端口（第 2 条）                                          | T1     |
| T3   | platform 删 tasks-list 与 reset；`registry.ts` 泛型化（第 3 条）                                                   | T2     |
| T4   | 用例与锁随改（第 4 条）；新守卫（第 5 条）                                                                         | T1～T3 |
| T5   | 集中验证：tsgo、eslint、oxlint、prettier、depcheck、`architecture:report --gates`；后端全量；PostgreSQL 抽相关文件 | T1～T4 |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                             | T5     |
| T7   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S18 进度；`STATE.md` 与 RFC 索引转 Done                  | T6     |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上帧。
