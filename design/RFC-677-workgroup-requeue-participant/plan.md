# RFC-677 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                            | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | task-execution：请求类型（`application/ports/humanGateTaskParticipants.ts`）、品牌接口（`public/participants.ts`）、`humanGateTaskParticipants.ts` 里的语句与闭包工厂（不写登记表）、`composition.ts` 转出（design §0 第 1 条） | —      |
| T2   | collaboration 的绑定成员与原位置调用；`crossContextClosure.ts`、`tests/helpers/taskExecutionParticipantBindings.ts`、`tests/rfc359-w55-clarify-execution-context.test.ts` 的绑定（第 2、3 条）                                  | T1     |
| T3   | 账本（JSON、`INITIAL_DEBT`）、rfc217 T6、rfc400 `OWNER_FACTORIES`；新守卫与 `architecture/guard-manifest.json` 登记（第 4、5 条）                                                                                               | T1、T2 |
| T4   | 集中验证：tsgo、eslint、prettier、depcheck、lint:promises、`architecture:report --gates`；后端全量（每块独立 home）；PostgreSQL 抽相关文件                                                                                      | T3     |
| T5   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                                                          | T4     |
| T6   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 加一行、§3 S17 进度加一行（见下）；`design/plan.md` RFC 索引与 `STATE.md` 转 Done                                                                                               | T5     |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
