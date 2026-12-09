# RFC-673 实施计划

单个 RFC、单批提交（只改测试、账本与 RFC-294 计划文档）。判据与账本必须同批（`rfc546` 钉二者逐项相等）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                 | 依赖   |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 判据重写（design D1），导出 `SINGLETON_REGISTRY_FILES`                                                                                                               | —      |
| T2   | 全仓实测，235 条入账（D2），`rfc546` 的种类 / 类别 / 族 / `OPEN_SUCCESSORS` / 上限 203 / 32 与负对照                                                                 | T1     |
| T3   | `rfc673-singleton-census-boundary`（D3 与判据负对照），登记 guard-manifest                                                                                           | T1、T2 |
| T4   | `rfc629` 的池安全清单与交叉核对（D4）；随判据改动的八处锁（D5）                                                                                                      | T1、T2 |
| T5   | RFC-294 plan：新立 S20、S14 补注；design §14 该行（保留 `rfc546` 读的两段）                                                                                          | T2     |
| T6   | 集中验证：tsgo、eslint `--max-warnings 0`、prettier、depcheck、`architecture:report --gates`（与基线只差 SHA 行）、`T/architecture/` 全部与读判据 / 账本的 21 个用例 | T1～T5 |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                               | T6     |
| T8   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S18 收口；`STATE.md` 与 RFC 索引转 Done                                                                    | T7     |

## 2. 回滚

单个提交，`git revert` 即可；不改生产代码。
