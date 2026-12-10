# RFC-682 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。读适配、工厂迁移、`doc_versions` 方法与旧文件删除互相依赖，拆开会留下两份工厂或半接线的中间态，
因此不拆。实现排在 RFC-681 提交之后（同一个文件）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                   | 依赖 |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| T1   | collaboration：`TaskNodeRunClarifyNavPort.reviewDocumentVersions`（语句原样迁入，非 async）；两个用例桩                                                                                | —    |
| T2   | infrastructure：读适配 `taskRouteReads.ts`（读投影语句与映射逐字、单飞合并）；application：读端口、工厂与访问门、multipart、diff、内建候选工作流                                       | T1   |
| T3   | composition：`composition/taskRouteOperations.ts` 接手依赖类型并装配读适配、命令存储与修复存储；调用方改取；删旧文件与 RFC-681 的临时导出                                              | T2   |
| T4   | 账本、单例清单、RFC-624 规则与 design §2 的锁随改；新守卫（含 `doc_versions` 的双引擎对拍），登记 guard-manifest                                                                       | T3   |
| T5   | 集中验证：tsgo、eslint、prettier、depcheck、lint:promises、架构报表门（在提交后的副本里）；后端全量（`--randomize`，提交后的副本）；PostgreSQL 跑行为套件与守卫；前台的 `diff.test.ts` | T4   |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings；提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2、S15 / S17 进度；`design/plan.md` 与 `STATE.md` 转 Done                        | T5   |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
