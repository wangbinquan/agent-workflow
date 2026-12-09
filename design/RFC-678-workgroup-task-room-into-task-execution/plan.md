# RFC-678 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。依赖 RFC-677 先落地（两者都改模块账本、`rfc217` T6 与参与者绑定附近）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                                     | 依赖    |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| T1   | 在实现基线上按 design §2.4 重录 HEAD 黄金（两个引擎），与设计门的夹具比较                                                                                                                                                                | RFC-677 |
| T2   | resource-catalog：`infrastructure/workgroupRoomAgentVisibility.ts` 与 composition 交出；动态工作流实现与形状保留；撤回房间的挂载、工具与引用                                                                                             | T1      |
| T3   | task-execution：房间基础设施、驱动与合同、活跃用户适配、投影（domain）、端口（含鉴权类型 `WorkgroupOperationContext`；`actor.ts` 不动，RFC-642）、composition、HTTP 路由与引用、MCP 工具迁入；public 撤回六个类型；参与者两文件改 import | T2      |
| T4   | bootstrap：`daemonHttpComposition.ts`（交可见性工厂、路由依赖移到 `taskExecutionRoutes`）、`mcpToolContributions.ts`、`server.ts`；测试辅助与 8 个用例的 import                                                                          | T3      |
| T5   | 账本与锁（design §1 全表）；SPI 豁免机制删除；rfc624 登记 RFC-678 规则；新守卫、黄金助手与夹具、guard-manifest 一行                                                                                                                      | T4      |
| T6   | 集中验证：tsgo、eslint、prettier、depcheck、lint:promises、`architecture:report --gates`（与基线逐行比）；后端全量（每块独立 home）；PostgreSQL 跑房间行为文件与新守卫                                                                   | T5      |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                                                                   | T6      |
| T8   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 与 S17 进度、S15 范围加一行（偏离 1）、`design/plan.md` 与 `STATE.md` 转 Done                                                                                                            | T7      |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
