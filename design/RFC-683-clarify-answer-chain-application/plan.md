# RFC-683 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。落定、自动派发与重跑账本是一条链（自动派发调落定、两者都用重跑账本），平台的按操作读与账本清零
随自动派发一起走，拆开会留下半接线的中间态，因此本批内不再拆；S15 第五批整体拆为本 RFC（答复链与 S17 收口）与 RFC-684（开轮、交叉澄清短路、运行期机制）。设计门与实现排在
RFC-682 提交之后（共享表归属账本、`rfc317`、RFC-624 迁移规则、guard-manifest 与 RFC-653 下限）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                    | 依赖 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| T1   | domain：派发结果合并与澄清节点解析；平台：`listCommittedEventPayloadsByOperation`（语句逐字）                                                                                                           | —    |
| T2   | 端口文件：落定的会话与运行器、自动派发的读端口与依赖、提交屏障                                                                                                                                          | T1   |
| T3   | application：落定（回调内联、错误原处抛）与作答整理、自动派发四个入口、重跑账本规则                                                                                                                     | T2   |
| T4   | infrastructure：会话与读端口实现（语句逐字）、四个适配改取 application；删三个旧文件                                                                                                                    | T3   |
| T5   | 表归属账本清零与依赖它的守卫、design §2 的锁与用例随改；`tests/helpers/clarifyUseCases.ts`；新守卫与双引擎黄金（在 HEAD 上录），登记 guard-manifest                                                     | T4   |
| T6   | 集中验证：tsgo、eslint `--max-warnings 0`、prettier、depcheck、lint:promises、`architecture:report --gates`（提交后的副本）；后端全量（`--randomize`，提交后的副本）；PostgreSQL 跑行为套件、守卫与黄金 | T5   |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings；提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 一行、S15 进度、S17 转 Done、RFC-653 下限按实测收紧；`design/plan.md` 与 `STATE.md` 转 Done     | T6   |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
