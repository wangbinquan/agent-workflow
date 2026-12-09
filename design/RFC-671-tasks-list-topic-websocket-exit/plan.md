# RFC-671 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                     | 依赖   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| T1   | TE 主题工厂与别名、RM 的上下文类型文件与 `public/types` 转出、`RealtimeWebSocketTopics.tasksList`、`createRealtimeTopics()`、频道表经主题订阅（design §0 第 1 条）                                                       | —      |
| T2   | 投影器、删除与恢复（第 6 位参数）、路由操作、提供者运行时（`tasksList`、通知构造一次、`lifecycleAlerts`、`notices`）、模块包（删 `alerts`）、HTTP 路由（`lifecycleAlerts` 必填）（§0 第 2 条 L1～L5）                    | T1     |
| T3   | 告警写法函数与通知、会话 `relayLifecycleAlertDelta`；成员端口 `announceMembersChanged` 与根绑定；数字员工模块包与 `composeDigitalEmployeeRoutePersistence` 收主题（§0 第 2 条 L6～L9）                                   | T1     |
| T4   | platform 删 tasks-list 与 reset；`registry.ts` 对频道目录泛型（全部取 params / 帧 / 上下文 / 连接的成员为方法签名）、RM 的 `RealtimeChannelCatalog`（类型字面量）（§0 第 3 条）；commons 文字                            | T2、T3 |
| T5   | 用例与锁随改（design §2 清单：机械 91 + hook 导入 58、辅助 10、订阅改主题、只为编译、只在运行期才红）；`rfc629` 两份清单（§0 第 5 条）；新守卫与 guard-manifest                                                          | T1～T4 |
| T6   | 集中验证：tsgo、eslint、oxlint、prettier、depcheck、`architecture:report --gates`（门基线与 HEAD 逐字相同）、RFC-653 探针；后端全量；PostgreSQL 抽 design §2 的双引擎文件；共享应用池抽样（`AW_TEST_SHARED_APP_POOL=1`） | T5     |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                                                                                   | T6     |
| T8   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S18 进度（第二步完成、退出门 WebSocket 部分达成）；`STATE.md` 与 RFC 索引转 Done                                                                               | T7     |

## 2. 回滚

单个提交（约 161 个文件，27 个生产文件），`git revert` 即可；不改表、不改线上帧。
