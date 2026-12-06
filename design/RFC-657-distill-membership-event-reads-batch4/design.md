# RFC-657 技术设计：蒸馏来源、成员探查与已提交事件读改经 owner

源码路径如无特别说明均相对 `packages/backend/src/`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **逐条去向**：

   | 表                  | 文件                                                                        | 读什么                                                           | 去向                         |
   | ------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------- |
   | `docVersions`       | `memory/infrastructure/memoryDistillReadStore.ts`（`listReviewSources`）    | 评审文档的 id、任务、决定、版本                                  | collaboration 的蒸馏来源查询 |
   | `taskFeedback`      | 同上（`listFeedbackSources`）                                               | 反馈的 id、任务、正文                                            | 同上                         |
   | `docVersions`       | `memory/infrastructure/memoryDistillWorkStore.ts`（`listReviewSources`）    | 评审文档连同内容                                                 | 同上                         |
   | `reviewComments`    | 同上（`listReviewComments`）                                                | 文档的评论连同内容与锚点，按锚点排序                             | 同上                         |
   | `taskFeedback`      | 同上（`listFeedbackSources`）                                               | 反馈                                                             | 同上                         |
   | `taskCollaborators` | `integration/infrastructure/webhookDeliveryQueries.ts`（`terminalControl`） | 操作者在哪些目标任务上有成员行                                   | collaboration 的成员批量探查 |
   | `committedEvents`   | `collaboration/infrastructure/collaborationCommittedEventWsProjector.ts`    | collaboration 自己的问题派发已提交事件（时间之后、按序、限 256） | 平台的已提交事件读接口       |

2. **形状**：
   - **collaboration 的 public 查询**：在 `public/queries.ts` 旁新增蒸馏来源查询（与既有 `ClarifyAnswerQueries` 同一做法：类型在 collaboration 的 application 端口、
     public 导出类型，实现在 collaboration 的 infrastructure，SQL 与内容解码逐字搬），memory 的组合入参在 `clarifyAnswers` 旁加一项，由 bootstrap 交入；
     memory 两份存储改调它。
   - **成员批量探查**：integration 的投递查询改收一个消费端口（`memberTaskIds(userId, taskIds)` 之类），collaboration 实现（查询逐字搬），bootstrap 交入。
   - **平台的已提交事件读**：`platform/events/committed/` 加一个只读查询（按 producer / family / 事件类型 / 起始时间、排序与上限，SQL 逐字搬），collaboration 直接调用
     ——平台是共享内核，模块调平台不是跨 context。
   - 具体名字、文件与接线由设计门按模拟确定；原则同 RFC-654 / 655：消费方声明端口、owner 实现、bootstrap 唯一装配，不新增模块间依赖边。
3. **账本**：JSON 账本删这 7 条（87 → 80）。

## 1. 改动

由设计门按模拟列全。

## 2. 行为对拍

每条与原查询逐项同结果、同语句数、同排序，两个引擎一致；蒸馏读到的内容（含内联字节与内容引用解码）不变。

## 3. 测试策略

新增 `tests/rfc657-distill-membership-event-reads-boundary.test.ts`（登记 guard-manifest）：7 个键不在门的集合与账本里（语料下限、负对照）；每个新查询与内联的原 SQL
双引擎对拍（播种被过滤掉的行：别的任务的反馈、别的文档的评论、别的 producer / 类型 / 更早时间的事件、非成员）；接线的源码锁与“交替身即变红”的突变检查（RFC-654 §9 的教训）。

## 4. 偏离与余项

- **无偏离**。
- **余项**：S17 其余批次（RFC-654 design 附录 A）。

## 5. RFC-294 演进

- **本步承担**：S17 第四批，模块 JSON 账本 87 → 80。
- **留下**：见 §4。
