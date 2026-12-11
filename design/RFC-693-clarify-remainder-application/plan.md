# RFC-693 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。五项共用一组测试与账本，拆开要让 `rfc395-clarify-answer-boundary`、`rfc341`、RFC-624 规则与 guard-manifest
各多改几次；若设计门对第 1 项的会话打开方式有异议，第 1 项拆出另立（design §0.1）。设计门与实现排在 RFC-687 提交之后，候选叠在 RFC-687 上。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                    | 依赖 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| T1   | domain：决定载荷（逐字）；端口文件：决定、草稿、追问的读端口 / 会话 / 运行器 / 依赖，扫门端口扩展                                                                                                       | —    |
| T2   | application：快捷决定的重放与准备（回调体、遗留种子）、终态扫门、草稿保存、追问的读与追加的判定、工作组反问许可的规则                                                                                   | T1   |
| T3   | infrastructure：读端口、会话、运行器的实现（语句逐字），草稿写入协议改为在调用方的事务上写，草稿入口；删 `clarifyDecision.ts`、去掉 `saveClarifyDraft`；绑定工厂改调用例；删扫门的两个无人用别名        | T2   |
| T4   | design §2 的锁随改；`tests/helpers/clarifyUseCases.ts`（HEAD 签名的包装）；新守卫与双引擎黄金（在 HEAD 上录），登记 guard-manifest；RFC-624 迁移规则                                                    | T3   |
| T5   | 集中验证：tsgo、eslint `--max-warnings 0`、prettier、depcheck、lint:promises、`architecture:report --gates`（提交后的副本）；后端全量（`--randomize`，提交后的副本）；PostgreSQL 跑行为套件、守卫与黄金 | T4   |
| T6   | 实现门（派生只读 subagent，只审功能），修本人 findings；提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 一行、S15 进度、RFC-653 下限按实测收紧；`design/plan.md` 与 `STATE.md` 转 Done                  | T5   |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
