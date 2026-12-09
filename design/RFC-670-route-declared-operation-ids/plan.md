# RFC-670 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                               | 依赖   |
| ---- | -------------------------------------------------------------------------------------------------- | ------ |
| T1   | platform：纯值引用构造函数、`RouteMeta.operation`、`registerRoute` 声明与校验（design §0 第 1 条） | —      |
| T2   | 9 个 owner 的引用文件，14 个路由文件 75 条元数据带上引用（第 2 条）                                | T1     |
| T3   | 删用例预加载（第 4 条）；用例与锁随改；新守卫                                                      | T1、T2 |
| T4   | 集中验证：tsgo、eslint、prettier、depcheck；后端全量；PostgreSQL 抽相关文件                        | T1～T3 |
| T5   | 实现门（派生只读 subagent，只审功能），修本人 findings                                             | T4     |
| T6   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S18 进度；`STATE.md` 与 RFC 索引转 Done  | T5     |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
