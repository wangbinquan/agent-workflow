# RFC-640 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                          | 依赖   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 新增 `platform/http/requestPrincipal.ts`；上下文键的写读方改用它的常量（design §0 第 1、2 条）                                                                                | —      |
| T2   | `routes/registry.ts`、`routes/operationRoute.ts` 迁入 `platform/http`，登记表改用 `tryRequestPrincipalOf`；删除旧文件                                                         | T1     |
| T3   | `DirectAuthorityBinding` 加 `authenticatedAuthorityForLegacyProjection` 并在 identity-access 实现；`routes/operationAuthority.ts` 删除，读者改为方法调用（design §0 第 4 条） | —      |
| T4   | platform 余下三处改用中立合同（design §0 第 5 条）                                                                                                                            | T1     |
| T5   | 读者改指：生产侧与用例、助手的说明符                                                                                                                                          | T2、T3 |
| T6   | 用例：新增 RFC-640 边界用例（design §4）；改读源码与钉旧路径的锁；登记 guard-manifest 与 RFC-624 规则                                                                         | T1～T5 |
| T7   | 账本与计数：`architecture/commons-manifest.json`、报告的单例排除正则、RFC-629 三处名单、错误码覆盖语料、RFC-305 外部消费者清单、`architecture/counts.json`                    | T1～T5 |
| T8   | 集中验证：tsc、eslint、oxlint、prettier；工作树架构报告；按路径与符号 grep 选出的用例，加 `tests/architecture/` 整目录与 `test-suite-policy`                                  | T1～T7 |
| T9   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                        | T8     |
| T10  | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S14 记进度并记下两条偏离（design §5）；`STATE.md` 与 RFC 索引转 Done                                             | T9     |

## 2. 验证清单

- `bun run typecheck` 0 错；eslint `--max-warnings 0`、oxlint、prettier 通过。
- 工作树架构报告：`legacy-horizontal-files` 14，其余计数不升，没有 R1、R2 边。
- 选出的用例全部通过（SQLite 本机；PostgreSQL 取 CI）；`route-error-code-coverage` 这类读 `git ls-files` 的用例在临时 index 上验。
- 推送后 exact SHA 的 GitHub Actions 全绿；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交，`git revert` 即可。没有 schema、数据或 API 变化。
