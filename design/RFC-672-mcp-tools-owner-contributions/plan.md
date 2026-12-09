# RFC-672 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）；若设计门判定过大，按其建议拆分。

## 1. 任务

| 编号 | 任务                                                                                                               | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------------------------ | ------ |
| T1   | 在 HEAD 录制 golden（design §0 第 7 条）                                                                           | —      |
| T2   | owner 的 `inbound/mcp/` 工具与 kind 数据；`composition` 导出（第 2、3、5 条）                                      | T1     |
| T3   | `bootstrap/mcpToolContributions.ts` 汇总；`src/server.ts` 登记投影与挂载；platform/mcp 收成机制（第 1、4、6 条）   | T2     |
| T4   | 用例与锁随改；新守卫                                                                                               | T1～T3 |
| T5   | 集中验证：tsgo、eslint、oxlint、prettier、depcheck、`architecture:report --gates`；后端全量；PostgreSQL 抽相关文件 | T4     |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                             | T5     |
| T7   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S18 进度；`STATE.md` 与 RFC 索引转 Done                  | T6     |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
