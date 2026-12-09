# RFC-670 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                                                                                           | 依赖   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | platform：`HttpOperationRef`（contracts）、`httpOperationRef`（catalog）、`RouteMeta.operation`、`validate` / `sameMeta` / `registerRoute` 的声明与校验（design §0 第 1、2 条）                                                                                                                | —      |
| T2   | 9 个 owner 的 `operationRefs.ts`，14 个路由文件 75 条元数据带上引用（第 3 条）                                                                                                                                                                                                                 | T1     |
| T3   | 删用例预加载并改 `setup.ts` 说明（第 5 条）；随改 5 个锁（design §1 第 4 条）；新守卫并登记 guard-manifest                                                                                                                                                                                     | T1、T2 |
| T4   | 集中验证：后端全量（SQLite）；tsgo、改动文件的 eslint `--max-warnings 0` 与 prettier、depcheck、`architecture:report --gates` 与 HEAD 比对；`tests/architecture/`、动到的路由 / MCP / 操作目录 / 路由注册表用例；共享应用池分块；MCP 与目录对拍（design §2 第 3、4 条）；PostgreSQL 抽相关文件 | T1～T3 |
| T5   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                                                                                                                         | T4     |
| T6   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S18 进度；`STATE.md` 与 RFC 索引转 Done                                                                                                                                                                                              | T5     |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
