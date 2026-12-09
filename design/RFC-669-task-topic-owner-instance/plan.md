# RFC-669 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                       | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| T1   | task-execution 的主题工厂与类型、`composition.ts` 转出；`createRealtimeTopics()`、`RealtimeWebSocketTopics` 与频道表收 `task`（design §0 第 1、2 条）                                      | —      |
| T2   | 生命周期 / 协作投影器、提供者运行时、模块包、会话收主题（§0 第 3 条前两项）                                                                                                                | T1     |
| T3   | 节点状态：`publishNodeStatus` / `createNodeStatusEvents`；参与者构造端口并放进驱动选项与 owners；8 处端口包、包装器发布、工作组钩子；`TaskRunOwnerDependencies` 与两族（§0 第 3 条第三项） | T1     |
| T4   | 协作草稿 / 追问 / 撤销与路由操作、工作组房间、HTTP 装配；删 `saveClarifyDraft` 回落（§0 第 3 条后三项）                                                                                    | T1     |
| T5   | platform 删 task 的键与实例（§0 第 4 条）；`commons-manifest` 文字                                                                                                                         | T2～T4 |
| T6   | 用例与锁随改（design §2 清单，含 `rfc668` 守卫与 `rfc284-t20` 继承登记、两个运行期夹具）；新守卫与 RFC-653 正对照；guard-manifest                                                          | T1～T5 |
| T7   | 集中验证：tsgo、eslint、oxlint、prettier、depcheck、`architecture:report --gates`（门计数与 HEAD 逐项相同）；后端全量；PostgreSQL 抽 design §2 的双引擎文件                                | T6     |
| T8   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                     | T7     |
| T9   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S18 进度；`STATE.md` 与 RFC 索引转 Done                                                                                          | T8     |

## 2. 回滚

单个提交（约 96 个文件，36 个生产文件），`git revert` 即可；不改表、不改线上帧。
