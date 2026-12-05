# RFC-639 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                                                             | 依赖   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 迁移 `auth/application/*`、`auth/infrastructure/*`、`auth/passwords.ts` 到 design §1 的位置；`hashAuthToken` 拆进 domain；`auth/composition.ts` 并入模块根，标记读取移进 infrastructure；删除旧文件与 `compatibleAuthRuntime.ts`，凭据准入函数只收 `AuthRuntime` | —      |
| T2   | 迁移 `auth/oidc/*`；OIDC provider 服务拆成 application、探测端口与探测实现，组合根加 `createOidcProvidersFor`（design §3）                                                                                                                                       | T1     |
| T3   | 迁移五个路由到 `inbound/http`；配置端口在 `authRoutes.ts` 声明一次                                                                                                                                                                                               | T1、T2 |
| T4   | 组合根转出工厂、类型与挂载函数；bootstrap 与 `server.ts` 改取组合根；`cli/` 两个文件改用结构类型，`hashPassword` 由 `commandBootstraps.ts` 注入                                                                                                                  | T1～T3 |
| T5   | public 收口（design §0 第 5 条）：撤回七个名字、删除 `public/commands.ts`；`UserAccessError` 迁入 domain，模块内 10 个读者改指；`public/types` 加三个脱敏值；`mcp/server.ts` 自声明审计端口；`auth/tokenRedaction.ts` 改指                                       | T1     |
| T6   | 用例：新增 RFC-639 边界用例（design §5）；按路径与符号 grep 改既有用例、助手与锁；登记 guard-manifest 与 RFC-624 规则                                                                                                                                            | T1～T5 |
| T7   | 账本与计数：RFC-395 横向目录账本、RFC-552 清单、public 类型偏差清单、`architecture/counts.json`                                                                                                                                                                  | T1～T5 |
| T8   | 集中验证：tsc、eslint、prettier；工作树架构报告；按路径与符号 grep 选出的用例，加 `tests/architecture/` 整目录                                                                                                                                                   | T1～T7 |
| T9   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                                                                                           | T8     |
| T10  | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S14 记进度；`STATE.md` 与 RFC 索引转 Done                                                                                                                                                           | T9     |

## 2. 验证清单

- `bun run typecheck` 0 错；eslint `--max-warnings 0`、prettier 通过。
- 工作树架构报告：`legacy-horizontal-files` 17、`public-surface-deviations` 8，其余计数不升，没有 R1、R2 边；RFC-395 横向目录账本 2 条。
- 受影响用例全部通过（SQLite 本机；PostgreSQL 取 CI）。
- 推送后 exact SHA 的 GitHub Actions 全绿；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交，`git revert` 即可。没有 schema、数据或 API 变化。
