# RFC-680 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。存储搬迁、端口、组合入参与 bootstrap 接线互相依赖，拆批会留下半接线的中间态，因此不拆。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                                 | 依赖 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| T1   | development-automation：`infrastructure/developmentAdapterDefinitionRows.ts`（HEAD integration 存储逐字，结构化类型）与 `composition/developmentAdapterDefinitionRows.ts`（只转出）                                                  | —    |
| T2   | integration：工厂端口；组合函数改为必填入参；工具连接读取改为经端口的适配；删 `infrastructure/developmentAdapterStore.ts`                                                                                                            | T1   |
| T3   | bootstrap 五个生产装配点交入 owner 工厂                                                                                                                                                                                              | T2   |
| T4   | design §2.2 的锁、账本与用例随改；新守卫（含两个引擎的对拍）并登记 guard-manifest；RFC-624 迁移规则                                                                                                                                  | T3   |
| T5   | 集中验证：tsgo、eslint `--max-warnings 0`、prettier、depcheck、lint:promises、`architecture:report --gates`；后端全量（每块独立 home、`--randomize`）；PostgreSQL 跑行为套件与守卫；按 `git ls-files` 取语料的用例在已提交的副本里跑 | T4   |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                                                               | T5   |
| T7   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S17 进度与计数；RFC-654 附录 A 注明；`design/plan.md` 与 `STATE.md` 转 Done                                                                                                | T6   |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
