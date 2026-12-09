# RFC-667 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                               | 依赖   |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | resource-catalog：端口 `resourceAclContributions.ts`、`ResourceCatalogTableAclType`、名册收成六张、`OWNER_NAME_UNIQUE_TYPES`；ACL 读写端口与 `composeResourceCatalogFor` 的必填贡献；按次助手收窄  | —      |
| T2   | owner：code-capability 的 ACL identity 与包行（RFC-609 owner 臂带 rows），development-automation 的四类 identity；composition 薄导出；`bootstrap/resourceAclContributions.ts` 与 daemon 模块包接线 | T1     |
| T3   | 包读 / 查找 / apply 读者改经包行；随改既有用例（typecheck 56 个文件 80 处、运行期源码锁 8 个文件）；账本、快照、开放后继词表；ACL 列入网守卫；新守卫与 guard-manifest                              | T1、T2 |
| T4   | 集中验证：tsgo、eslint、prettier、depcheck；后端全量；PostgreSQL 抽相关文件；RFC-653 扫描与架构报告对照                                                                                            | T1～T3 |
| T5   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                             | T4     |
| T6   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S17 进度与退出门的名册一句；`STATE.md` 与 RFC 索引转 Done                                                                                | T5     |

## 2. 回滚

单个提交，`git revert` 即可；不改表。
