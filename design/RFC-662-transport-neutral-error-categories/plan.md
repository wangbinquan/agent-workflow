# RFC-662 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                    | 依赖   |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 预言提取脚本 `tests/architecture/errorCategoryCensus.ts` 与 HEAD 上状态模式一次性生成的预言（多重集、表达式文本键、转交键，design §0 第 6 条）                                          | —      |
| T2   | `errorCategory.ts` 与扩展的 `AppErrorCategory`、`DomainError` 改带类别、子类定义（第 1、2 条）                                                                                          | —      |
| T3   | `platform/http/errorStatus.ts`（表与两个查找，叶子）与 `errorResponse.ts`（迁来的处理器）；`server.ts` / `boundOperationInvoker.ts` 改取（第 3 条）                                     | T2     |
| T4   | 163 处构造、3 处转交、定价路由、CrewStation 协议与事件端口类型、持久化准备回执、`gitRepository.ts` details、统计 worker 与 RFC-371 允许表、`invoke.ts` 的类别表、其余读者（第 4、5 条） | T2、T3 |
| T5   | 用例：新守卫；约 143 个用例文件（74 个 typecheck 可见 + 约 69 个运行时）；P0 变异脚本与判定用例；design §1 列的守卫与账本                                                               | T1～T4 |
| T6   | 集中验证：tsgo、eslint、prettier；选出的用例 SQLite 全量；PostgreSQL 抽相关文件；P0 变异只能在 CI 的 PostgreSQL 门验证，以 exact SHA 的该步骤为准                                       | T1～T5 |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                  | T6     |
| T8   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§4.6 记 W9-C 进度；`STATE.md` 与 RFC 索引转 Done                                                                              | T7     |

## 2. 回滚

单个提交，`git revert` 即可：线上格式不变、无数据迁移——前提是持久化的仓库准备回执与 500 details 保留 `status` 字段（design §0 第 4 条），两个版本都能读对方写的行。
