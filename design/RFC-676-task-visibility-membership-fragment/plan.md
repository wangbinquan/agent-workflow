# RFC-676 实施计划

单个 RFC、单批提交（设计门判定不拆：见 design §0 第 7 条）。

| 编号 | 任务                                                                                                                                                             | 依赖   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | collaboration `taskMembershipSubquery.ts`（子查询、成员行读逐字搬入）与 composition 转出（含 `hasMembership`）；task-execution 声明三个类型（design §0 第 2 条） | —      |
| T2   | 规则、各读模型与门的绑定函数改收入参；bootstrap 5 个文件接线（第 3、4 条）                                                                                       | T1     |
| T3   | 评审改 `hasActingMembership`，删 `canActOnTask`、两个授权工厂与六个 public 授权类型（第 5 条）                                                                   | T1     |
| T4   | 账本、门与 RFC-294 文档（第 6 条）；tsc 驱动的调用点、design §2 的只在运行期红的 11 份锁；新守卫与 `tests/helpers/taskMembershipFacts.ts`；guard-manifest        | T1～T3 |
| T5   | 集中验证：tsc、eslint、prettier、depcheck、lint:promises、`architecture:report --gates`；后端全量（每块独立 home）；PostgreSQL 抽相关文件；差分捕获复验          | T4     |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                           | T5     |
| T7   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S17 进度；`STATE.md` 与 RFC 索引转 Done                                                                | T6     |

回滚：单个提交，`git revert` 即可；不改表、不改线上行为。
