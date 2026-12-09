# RFC-679 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。十个操作共用加载、轮次、事件身份与运行器，拆批会让基础设施反向 import application
或让同一批锁改两遍，因此不拆。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                              | 依赖 |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| T1   | 端口文件加会话、运行器、继续驱动、房间事件、命令依赖子集与行类型；`domain/workgroup/roomRules.ts`；`application/workgroup/taskRoomLoad.ts`                                                                        | —    |
| T2   | `application/workgroup/taskRoomCommands.ts` 与 `taskRoomQueries.ts`（用例体逐字，语句换成会话调用，design §0 第 4 条的不变量）                                                                                    | T1   |
| T3   | `infrastructure/workgroupTaskRoom.ts` 改为运行器 + 会话实现（语句逐字、读方法非 async）；删三个旧文件；组合文件改 import                                                                                          | T2   |
| T4   | design §2.2 的锁与用例随改；新守卫并登记 guard-manifest                                                                                                                                                           | T3   |
| T5   | 集中验证：tsgo、eslint `--max-warnings 0`、prettier、depcheck、lint:promises、`architecture:report --gates`（与基线比）；后端全量（每块独立 home）；PostgreSQL 跑房间行为文件与守卫；两个引擎上对 HEAD 的完整对拍 | T4   |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                                            | T5   |
| T7   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S15 进度；`design/plan.md` 与 `STATE.md` 转 Done；到期对账（§1.2 分隔行之后第 20 个后继）                                                               | T6   |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
