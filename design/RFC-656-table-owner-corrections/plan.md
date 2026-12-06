# RFC-656 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                      | 依赖   |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 四张表的定义搬到新 owner，`owner` 改值；schema 导出与汇总随改（design §0 第 2 条）                                                                        | —      |
| T2   | 逐表生成 schema history 0021～0024（编译器判据放宽、PostgreSQL 行桥折 owner 边）；RFC-398 种子；`targetSchemaRoster.json` 同步（design §0 第 3、4、8 条） | T1     |
| T3   | 告警读与 Doctor 告警计数搬到 task-execution，bootstrap 拼 `ProcessAlertFacts`（第 5 条）                                                                  | T1     |
| T4   | 账本删 21 条、订正 3 条 owner 与说明；`table-mapping.md` 四个单元格（第 6、9 条）                                                                         | T1     |
| T5   | 新增 RFC-656 边界用例并登记；随改的用例                                                                                                                   | T1～T4 |
| T6   | 集中验证：tsgo、eslint、oxlint、prettier；架构报告前后对比；按路径与符号选出的用例，加 `tests/architecture/` 与迁移 / history / 升级用例                  | T1～T5 |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                    | T6     |
| T8   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、§3 S17 记进度；`STATE.md` 与 RFC 索引转 Done                                                    | T7     |

## 2. 验证清单

- `bun run typecheck` 0 错；eslint `--max-warnings 0`、oxlint、prettier 通过。
- 架构报告各门计数不升；表归属门的集合少 21 条。
- 选出的用例全部通过（SQLite 本机；PostgreSQL 取实现门与 CI，含迁移矩阵）。
- 推送后 exact SHA 的 GitHub Actions 全绿（主 CI 会按改动范围进入全量档）；红格按 job / step / 日志归因，如实记录。

## 3. 回滚

推送之后只能向前：再出四个 owner 元数据版本把 owner 改回去，并反向搬定义（design §3）。推送之前可直接丢弃改动。
