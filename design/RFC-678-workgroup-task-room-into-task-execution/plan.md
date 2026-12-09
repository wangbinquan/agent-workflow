# RFC-678 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。依赖 RFC-677 先落地（两者都改模块账本、`rfc217` T6 与参与者绑定附近）。

## 1. 任务

| 编号 | 任务                                                                                                                                       | 依赖    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| T1   | 设计门在 RFC-677 之后的 HEAD 上录 HEAD 黄金（七个命令、两个查询，两个引擎）                                                                | RFC-677 |
| T2   | resource-catalog：代理可见性新文件与 composition 交出；动态工作流端口实现保留                                                              | T1      |
| T3   | task-execution：房间基础设施、用例、合同、投影、端口、composition、HTTP 路由与操作引用、MCP 工具迁入；public 撤回                          | T2      |
| T4   | bootstrap：`daemonHttpComposition.ts`、`mcpToolContributions.ts`、`server.ts` 改从 task-execution 取；resource-catalog 删除迁出文件与转出  | T3      |
| T5   | 账本与锁（design §0 第 4 条）；新守卫与 guard-manifest 登记（第 5 条）                                                                     | T4      |
| T6   | 集中验证：tsgo、eslint、prettier、depcheck、lint:promises、`architecture:report --gates`；后端全量（每块独立 home）；PostgreSQL 抽相关文件 | T5      |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                     | T6      |
| T8   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 与 S17 进度、`design/plan.md` 与 `STATE.md` 转 Done                                        | T7      |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
