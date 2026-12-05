# RFC-642 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                        | 依赖   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | `platform/http/requestPrincipal.ts` 的两个取用函数改为泛型，`requestPrincipalOf` 新增（design §0 第 2 条）；17 个 context 各加 `application/ports/actor.ts` | —      |
| T2   | memory 的组合抽成 application 的纯函数 `actorFromAccount`（design §0 第 3 条）；resource-catalog 两个作者门改用 domain 投影                                 | —      |
| T3   | 生产侧在语法树上改说明符、类型名与取用函数（design §2）；删除 `auth/actor.ts`                                                                               | T1、T2 |
| T4   | 新增 `tests/helpers/auth/actor.ts`；用例改 import 路径；读原文的锁改指新位置                                                                                | T3     |
| T5   | 新增 RFC-642 边界用例；登记 guard-manifest 与 RFC-624 规则                                                                                                  | T3、T4 |
| T6   | 账本与计数：`architecture/counts.json`，以及 grep 到的名单                                                                                                  | T3     |
| T7   | 集中验证：tsc、eslint、oxlint、prettier；工作树架构报告；按路径与符号选出的用例（这一步面大，接近全量），加 `tests/architecture/` 整目录                    | T1～T6 |
| T8   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                      | T7     |
| T9   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S14 记进度；`STATE.md` 与 RFC 索引转 Done                                                      | T8     |

## 2. 验证清单

- `bun run typecheck` 0 错；eslint `--max-warnings 0`、oxlint、prettier 通过。
- 工作树架构报告：`legacy-horizontal-files` 12，其余计数不升，没有 R1、R2 边。
- 选出的用例全部通过（SQLite 本机；PostgreSQL 取 CI）。
- 推送后 exact SHA 的 GitHub Actions 全绿；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交，`git revert` 即可。没有 schema、数据或 API 变化。
