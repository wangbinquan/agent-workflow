# RFC-641 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                 | 依赖   |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | `routes/resourceAcl.ts` 迁入 resource-catalog 的 `inbound/http/resourceAclRoutes.ts`；模块根转出 `mountAclEndpoints`；删除旧文件与空的 `routes/`                     | —      |
| T2   | code-capability：`capabilityTemplateAcl` 换成 `capabilityTemplateAclRoutes` 绑定，路由在原位置调用；bootstrap 实现绑定并沿 `daemonHttpComposition`、`server.ts` 接线 | T1     |
| T3   | bootstrap 两处改取 resource-catalog 的组合根                                                                                                                         | T1     |
| T4   | 按目录读 `routes/` 的用例与守卫改为容忍目录不存在，判据不放宽（design §2 清单）                                                                                      | T1     |
| T5   | 用例：新增 RFC-641 边界用例；改既有用例的说明符、依赖形状与读源码的锁；登记 guard-manifest 与 RFC-624 规则                                                           | T1～T4 |
| T6   | 账本与计数：`architecture/commons-debt.json` 锚点、`architecture/counts.json`                                                                                        | T1～T4 |
| T7   | 集中验证：tsc、eslint、oxlint、prettier；工作树架构报告；按路径与符号 grep 选出的用例，加 `tests/architecture/` 整目录与 `test-suite-policy`                         | T1～T6 |
| T8   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                               | T7     |
| T9   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S14 记进度；`STATE.md` 与 RFC 索引转 Done                                                               | T8     |

## 2. 验证清单

- `bun run typecheck` 0 错；eslint `--max-warnings 0`、oxlint、prettier 通过。
- 工作树架构报告：`legacy-horizontal-files` 13，其余计数不升，没有 R1、R2 边。
- 选出的用例全部通过（SQLite 本机；PostgreSQL 取 CI）；读 `git ls-files` 的用例在临时 index 上验。
- 推送后 exact SHA 的 GitHub Actions 全绿；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交，`git revert` 即可。没有 schema、数据或 API 变化。
