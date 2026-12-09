# RFC-672 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。设计门评估过拆成“工具”与“kind + 退出门”两步（RFC-670 当初的计划）：
工具部分约占生产改动的八成（50 个工具约 1,700 行迁入 owner、20 个用例文件的取用替换），kind 部分约两成（5 个 kind 文件约 190 行、30 个描述符引用
172 行、通用工具改为在汇总的 kind 上运行）；分开要留一个中间态（通用工具与 kind 表仍在 platform、绑定表的
`RESOURCE_OPERATIONS` 仍在加载时声明），两轮 golden、两轮门与 CI，投影登记时点的变化仍落在第一步；合并后对拍已证明线上逐字节不变，故不拆。

## 1. 任务

| 编号 | 任务                                                                                                                                                                   | 依赖   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 在 HEAD 录制 golden（design §0 第 8 条；桩与真实应用两套，见 §2 第 7 条）                                                                                              | —      |
| T2   | platform/mcp 六个文件收成机制（§0 第 1 条）                                                                                                                            | T1     |
| T3   | owner 的 12 个 MCP 文件、9 个 `composition/mcp.ts`、resource-catalog 的 30 个描述符引用（§0 第 2、3、5 条）                                                            | T2     |
| T4   | `bootstrap/mcpToolContributions.ts`（含通用工具文字）、`daemonHttpComposition.ts` 与 `server.ts` 的 `mcpTools` 接线；`census.ts` 的 `BOOTSTRAP_FILES`（§0 第 4、6 条） | T3     |
| T5   | 用例助手、随改的 23 个用例与锁（§1）；新守卫与 fixture，登记 guard-manifest                                                                                            | T2～T4 |
| T6   | 集中验证：tsgo、eslint、oxlint、prettier、depcheck、`architecture:report --gates`；后端全量；共享应用池（35 个文件一块）；PostgreSQL 抽相关文件；T1 golden 一次性对拍  | T5     |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                 | T6     |
| T8   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S18 进度；`STATE.md` 与 RFC 索引转 Done                                                                      | T7     |

## 2. 回滚

单个提交，`git revert` 即可；不改表、不改线上行为。
