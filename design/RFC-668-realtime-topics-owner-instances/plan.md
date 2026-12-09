# RFC-668 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                 | 依赖   |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | platform：`broadcaster.ts` 只留机制与第二步的两个单例；`registry.ts` 删业务上下文映射、上下文改为表的类型参数、`frameGate` 改方法签名（design §0 第 1、2 条）        | —      |
| T2   | owner：6 个 owner 的主题工厂与上下文类型（resource-catalog `public/types` 转出三个）；频道表收 `topics`（第 3、4 条）                                                | T1     |
| T3   | 组合根：`bootstrap/realtimeTopics.ts`（登记 `BOOTSTRAP_FILES`）；`daemonApplication.ts` 构造一次并按 §0 第 5 条交出，句柄挂 `realtimeTopics`；会话的观测转发         | T2     |
| T4   | 发布方改为必填输入（§0 第 6 条；删 `?? createWorkgroupEvents()` 回落与批量导入的单例回落；内建工作流目录移到资源目录模块包）                                         | T2     |
| T5   | 用例与锁随改（design §2 清单）；新守卫与 RFC-653 夹具正对照；guard-manifest；RFC-294 plan S18 退出门订正（第 9 条）                                                  | T1～T4 |
| T6   | 集中验证：tsgo、eslint、prettier、depcheck、`bun run architecture:report`（计数应与 HEAD 逐项相同）；后端全量；PostgreSQL 抽相关文件（设计门清单的 53 个双引擎文件） | T1～T5 |
| T7   | 实现门（派生只读 subagent，只审功能），修本人 findings                                                                                                               | T6     |
| T8   | 提交推送，按 exact SHA 跟 CI；RFC-294 plan §1.2 追加一行、S18 进度；`STATE.md` 与 RFC 索引转 Done                                                                    | T7     |

## 2. 回滚

单个提交（约 124 个文件，37 个生产文件），`git revert` 即可；不改表、不改线上帧。
