# RFC-721 实施计划

单个 RFC、单批提交（CLAUDE.md 文首第 1 条：先写完全部实现与用例，再集中验证）。设计门由本会话派生的只读 subagent 执行（只审功能），在 scratch 副本里整批模拟实现并实测 design §1 的可观察变化；
实现以它的模拟补丁为起点。集中验证在与共享主树逐文件一致的 scratch 副本里进行。
设计门已跑（2026-12-18，design §6）：实现以它的模拟补丁（43 个文件）为起点，按 design §0 / §1 的改定补齐。

**状态**：T1～T7 全部完成（2026-12-18）——实现 `d8d4038d3`，集中验证与实现门见 design §7、§8，CI run 50372772712 全绿（design §9）。

## 1. 任务

| 编号 | 任务                                                                                                                                                                                                                                                        | 依赖   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| T1   | 对拍先行：RFC-662 的对拍集扩到账号错误的四种与伪造 `kind`、经真实迁移路径的非法迁移（两个引擎）、`declaredErrorCode` 的结果表；HTTP 之外判别变化的用例（design §1）；在 HEAD 上跑绿（变化的用例除外，它们钉改后的值）                                       | —      |
| T2   | `UserAccessError` 入族；`errorResponse.ts`、`invoke.ts` 的账号特判删去或改中性；identity-access 的两个映射器删去                                                                                                                                            | T1     |
| T3   | task-execution `domain/` 的迁移拒绝转译，两处调用点改用它；`errorResponse.ts` 的非法迁移一支删去；够得着的描述符补声明（若设计门发现）                                                                                                                      | T1     |
| T4   | S21 交来的其余三处：启动表单解析移到 task-execution `inbound/http/`；`EXEMPT_MOUNTS` 与 owner 声明的挂载（`registerRouteMiddleware` 的理由、`server.ts` 的传递）；`staleConflictError` 的 `string`；`SkillQuarantinedError` 移到 resource-catalog `domain/` | T1     |
| T5   | 删去 `toPublicError` / `PublicErrorDTO` 与其用例；RFC-294 design §4.4 的措辞按代码改写（plan §0 第 12 条登记）                                                                                                                                              | T2～T4 |
| T6   | 守卫与账本：RFC-719 的词汇扫描扩到两个目录、挂载与入族与位置的检查（负对照）、RFC-662 预言与读者清单、guard-manifest、commons-manifest、共享池；RFC-294 plan §4.6 写入 W9-C2 的逐条裁定                                                                     | T2～T5 |
| T7   | 集中验证、实现门（派生只读 subagent，只审功能）、提交推送、按 exact SHA 跟 CI；`design/plan.md` 与 `STATE.md` 转 Done                                                                                                                                       | T1～T6 |

## 2. 回滚

单个提交，`git revert` 即可：没有 schema、合同或对外输出的变化（HTTP 之外的失败码变化随之回到通用码）。
