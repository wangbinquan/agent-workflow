# RFC-719 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。设计门由本会话派生的只读 subagent 执行（只审功能），实现以它的模拟补丁为起点。集中验证在与共享主树逐文件一致的 scratch 副本里进行（构建与依赖 `git ls-files` 的检查需要提交）。
与 RFC-718 无源码重叠（共用的只有 `architecture/guard-manifest.json`、RFC-294 plan、`STATE.md` 等账本），发布串行。

## 1. 任务

| 编号 | 任务                                                                                                                                                       | 依赖   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 身份预言（`/api/docs/api` 三种角色、MCP 输出、WebSocket 行为矩阵、操作目录），先在 HEAD 上跑绿                                                             | —      |
| T2   | apiDocs：矩阵行由种类与共享矩阵推出；REST 示例路径由 task-execution 经装配交入                                                                             | T1     |
| T3   | WebSocket：`RevalidationTrigger` / `RevalidationNotice`；resource-catalog、collaboration 交出触发，bootstrap 交入；删 3 个死原因与转出；用到它们的用例迁移 | T1     |
| T4   | development-automation：路由依赖接口进 `application/ports`，三个文件进 `inbound/`，composition 改引用                                                      | —      |
| T5   | 兼容 id：13 个 `collaboration.*` 改名；RFC-670 / 678 / 672 只改这 13 行                                                                                    | T1     |
| T6   | 退出门守卫（词表、负对照、位置检查、前缀登记表），登记 `guard-manifest.json`                                                                               | T2～T5 |
| T7   | 随改的守卫与账本（design §2 的清单）；RFC-294 plan §3 S21 退出门改写与 `platform/http`、`platform/errors` 的遗留记 owner                                   | T2～T6 |
| T8   | 集中验证、实现门（派生只读 subagent，只审功能）、提交推送、按 exact SHA 跟 CI；RFC-294 plan 记账、`design/plan.md` 与 `STATE.md` 转 Done                   | T1～T7 |

## 2. 回滚

单个提交，`git revert` 即可：没有 schema、合同或对外输出的变化；改名的兼容 id 只在进程内。
