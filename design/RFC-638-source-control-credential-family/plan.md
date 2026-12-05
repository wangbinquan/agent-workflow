# RFC-638 实施计划

单个 RFC、单批提交（按 CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                | 依赖     |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| T1   | 新建 source-control 的 `domain/repositoryUrlEscrow.ts`、`application/repositoryCredentialSealing.ts`、`infrastructure/repositoryUrlSealing.ts`，内容原样取自 `services/repoCredentials.ts`（design §2）；删除旧文件 | —        |
| T2   | source-control 模块内 7 个读者改指新位置；`composition.ts` 的封存闸门改取 application；`public/participants.ts` 撤回两个备份类型                                                                                    | T1       |
| T3   | 新建 `infrastructure/cachedRepositoryCredentialReads.ts`（`createDevelopmentRepositoryRemotes`、`createWebhookCachedRepositoryLookup`）；`composition.ts` 转出这两个工厂 | T1       |
| T4   | development-automation：新增 `DevelopmentRepositoryRemotes` 端口；交付 provider 改收 `repositories`，删去仓库表读取与解封                                                                                            | T3       |
| T5   | integration：新增 `WebhookCachedRepositoryLookup` 端口；仓库认领逻辑迁入 `application/webhookRepositoryResolution.ts`；`composeWebhookDispatchCore` 改收 lookup；删除旧 infrastructure 文件                         | T3       |
| T6   | system-operations：新增 `RepositoryBackupPreparation` 端口，`composition.ts` 改用它                                                                                                                                 | T2       |
| T7   | 账户推送凭据路由迁入 `inbound/http/accountRepositoryTransportCredentialRoutes.ts`，探测端口改为本文件声明；挂载函数经 `composition.ts` 转出，`server.ts` 改取；三个凭据类型迁入 domain，integration 的 `public/types.ts` 删除（design §0 第 7 条） | —        |
| T8   | `public/operations.ts` 删除，模块内 4 个读者改取 `ports/repositoryWorkspaceStore.ts`                                                                                                                               | T2       |
| T9   | bootstrap 接线：`daemonModules/repositoryCredentials.ts`、`daemonModules/integration.ts` 交入两个读取实现；system-operations 的装配照旧拿到 source-control 的参与者                                                 | T3～T6   |
| T10  | 用例：新增 `tests/rfc638-source-control-credential-family-boundary.test.ts`（design §5 的 1～5）；改既有用例的 import 与钉旧路径的锁                                                                               | T1～T9   |
| T11  | 账本与计数：RFC-395 模块表归属账本、RFC-552 入口清单、RFC-376 越 DAG 边的精确清单、RFC-294 review 的越 DAG 账本、`architecture/counts.json` 的上限收紧到实测；新守卫登记进 `architecture/guard-manifest.json`、旧路径规则登记进 RFC-624 的共用扫描。`architectureReport.ts` 的 legacy owner 表保留旧条目（报告要能在旧的 rev 上跑） | T1～T9   |
| T12  | 集中验证：tsc、eslint、prettier；按被改文件选出的用例传递闭包；架构报告；变异对照（见 §2）                                                                                                                          | T1～T11  |
| T13  | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                                              | T12      |
| T14  | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S14 记录进度；`STATE.md` 与 RFC 索引转 Done                                                                                                           | T13      |

## 2. 验证清单

- `bun run typecheck`（packages/backend）0 错；eslint `--max-warnings 0`、prettier 通过。
- 选出的用例全部通过；`rfc321-repository-transport-http`、`rfc204-*`、`rfc359-w4-d13-adapters`、webhook 分发相关用例逐个确认。
- 架构报告：
  - `legacy-service-implementations` 0、`legacy-horizontal-files` 40、`public-surface-deviations` 9、`off-dag-offered-file-context-pairs` 1；
  - 其余计数不升。
- 变异对照：每次只做一项，确认新用例变红。
  - 把一个旧文件恢复；
  - 让 integration 的认领文件重新读 `cachedRepos`；
  - 让 application 的封存闸门取 infrastructure；
  - 把 system-operations 的端口类型改回取 source-control 的 public。
- 推送后 exact SHA 的 GitHub Actions 全绿；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交，`git revert` 即可。没有 schema、数据或 API 变化。
