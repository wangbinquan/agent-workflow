# RFC-684 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。开轮、就绪、短路与工作组澄清共用同一个读端口、轮次投影与测试助手，两个旧文件要整删才算出清单；
拆开会留下半个 `service.ts` 或两份轮次映射，因此本批内不再拆。设计门与实现排在 RFC-683 提交之后。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                    | 依赖 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| T1   | domain：设计者重跑就绪的纯判定与类型                                                                                                                                                                    | —    |
| T2   | 端口文件：`ClarifyRoundDto` 与读端口、短路与自治撤销的会话和运行器、停门端口、依赖（命令上下文工厂、广播）                                                                                              | T1   |
| T3   | application：开轮与同轮门运行查找、就绪、短路与停止判定、反问许可、自治撤销（回调内联、错误原处抛、提交后发帧）                                                                                         | T2   |
| T4   | infrastructure：读端口、运行器与会话的实现（语句逐字）、轮次投影、停门端口；删 `clarify/service.ts` 与 `collaborationWorkgroupClarify.ts`；运行期机制适配与问题派发改取 application                     | T3   |
| T5   | design §2 的锁与用例随改；`tests/helpers/clarifyUseCases.ts` 补七个包装；新守卫与双引擎黄金（在 HEAD 上录），登记 guard-manifest；RFC-624 迁移规则                                                      | T4   |
| T6   | 集中验证：tsgo、eslint `--max-warnings 0`、prettier、depcheck、lint:promises、`architecture:report --gates`（提交后的副本）；后端全量（`--randomize`，提交后的副本）；PostgreSQL 跑行为套件、守卫与黄金 | T5   |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings；提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 一行、S15 进度、RFC-653 下限按实测收紧；`design/plan.md` 与 `STATE.md` 转 Done                  | T6   |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
