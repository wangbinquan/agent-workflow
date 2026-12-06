# RFC-656 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                     | 依赖   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 四张表的定义搬到新 owner，`owner` 改值；schema 导出与汇总随改（design §0 第 2 条）                                                       | —      |
| T2   | 生成 schema history 0021；RFC-398 种子与映射预言；`targetSchemaRoster.json`、`rfc395-owner-map.json` 同步（第 3 条）                     | T1     |
| T3   | 告警读搬到 task-execution，bootstrap 拼 `ProcessAlertFacts`（第 4 条）                                                                   | T1     |
| T4   | 账本删 21 条、订正 3 条 owner；`table-mapping.md` 四行注记（第 5、6 条）                                                                 | T1     |
| T5   | 新增 RFC-656 边界用例并登记；随改的用例                                                                                                  | T1～T4 |
| T6   | 集中验证：tsgo、eslint、oxlint、prettier；架构报告前后对比；按路径与符号选出的用例，加 `tests/architecture/` 与迁移 / history / 升级用例 | T1～T5 |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                   | T6     |
| T8   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S17 记进度；`STATE.md` 与 RFC 索引转 Done                                   | T7     |

## 2. 验证清单

- `bun run typecheck` 0 错；eslint `--max-warnings 0`、oxlint、prettier 通过。
- 架构报告各门计数不升；表归属门的集合少 21 条。
- 选出的用例全部通过（SQLite 本机；PostgreSQL 取实现门与 CI，含迁移矩阵）。
- 推送后 exact SHA 的 GitHub Actions 全绿（主 CI 会按改动范围进入全量档）；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

单个提交 `git revert` 回退代码与生成物；已经应用了 0021 的库保留该版本记录（只改元数据，物理 schema 不变），回滚后的程序按其版本兼容规则处理——由设计门确认。
