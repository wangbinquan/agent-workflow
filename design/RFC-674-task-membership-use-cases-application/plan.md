# RFC-674 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                                    | 依赖   |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | `domain/membersReplacement.ts`（逐字）；`application/ports/taskMembershipStore.ts`、`taskReviewMutationLock.ts`；`application/taskMembership.ts`（用例、闸门、私有校验，保留局部名 `realtime`，取号前无 await）（design §0 第 1、2 条） | —      |
| T2   | `infrastructure/taskMembershipStore.ts`（三条读逐字、`findTask`、事务体逐字）；`reviewMutationLock.ts` 增工厂；`taskCollaborationReads.ts` 改取；删除 `taskCollab.ts` 与三个死导出；账户读改经 `ReviewerAccountReads`（第 2、3 条）     | T1     |
| T3   | composition 五参数与依赖对象、`planMembersReplacement` 转出改源；bootstrap 交 `core.accountReads(db)`；注释改指；模块账本删条目、`INITIAL_DEBT` 删哈希；RFC-662 预言两处计数（第 4 条、§1 第 5 条）                                     | T1、T2 |
| T4   | 随改的用例与锁（design §2 两个清单）、`tests/helpers/taskMembership.ts`；新守卫并登记 guard-manifest（`minCorpusFiles` 与守卫里断言的下限一致）                                                                                         | T1～T3 |
| T5   | 集中验证：tsgo、eslint `--max-warnings 0`、prettier、depcheck、lint:promises、`architecture:report --gates`（与基线逐字相同）；后端全量（每块独立 home）；PostgreSQL 跑 design §2 的对拍清单                                            | T4     |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                                                                  | T5     |
| T7   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S15 与 S17 进度（S17 模块账本 18 → 17）；`STATE.md` 与 RFC 索引转 Done                                                                                                        | T6     |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
