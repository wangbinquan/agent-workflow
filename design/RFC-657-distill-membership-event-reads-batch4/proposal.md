# RFC-657 蒸馏来源、成员探查与已提交事件读改经 owner（RFC-294 S17 第四批）

- **状态**：Done（2026-12-05，`cc1c1a886`）。exact SHA 的主 CI run 47616933534 第 1 次两格红、与本次改动无关（后端分片 3/4 的 rfc258-file-symbols 多仓用例在 cpSync 复制活动仓库时撞上 git 后台维护刚删掉的 .git/objects/maintenance.lock，ENOENT；迁移分片 2/8 的 RFC-395 V2 restart [postgresql] 超时 36.4 s，上限 35 s，此前三次 14.8～27.0 s），归因见 STATE；只重跑失败作业的第 2 次全绿（该两例 12.5 s、133 ms）。
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S17；分批见
  [RFC-654 design 附录 A](../RFC-654-te-collab-table-access-batch1/design.md)（第 4 批）。

## 1. 背景

S17 前三批之后，表归属门的跨 context 集合还有 87 条。第四批是 7 条读：

- memory 的记忆蒸馏读写两份存储（`memoryDistillReadStore.ts`、`memoryDistillWorkStore.ts`）直接读 collaboration 的 `docVersions`、`reviewComments`、
  `taskFeedback` 作为蒸馏来源（5 条）。它们读澄清答案已经走 collaboration 的 public 查询 `ClarifyAnswerQueries`，评审文档、评审评论与反馈没有。
- integration 的 webhook 投递查询（`webhookDeliveryQueries.ts` 的 `terminalControl`）为判断操作者能否看见目标任务，直接读 collaboration 的 `taskCollaborators`（1 条）。
- collaboration 的已提交事件 WebSocket 投影（`collaborationCommittedEventWsProjector.ts`）按 producer / family / 类型 / 时间直接读平台的 `committedEvents`（1 条）。

## 2. 目标

- **G1**：7 条改经 owner：collaboration 提供蒸馏来源的 public 查询与成员批量探查（composition 出口，bootstrap 交入），平台提供已提交事件的读接口（直接调用）。
  模块 JSON 账本 87 → 80。
- **G2**：行为逐字不变：蒸馏读到的来源行与内容、投递详情里可见 / 隐藏的目标、WebSocket 投影找到的重跑节点不变，两个引擎相同。

## 3. 非目标

- S17 其余批次；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：门的跨 context 集合少这 7 条、不多一条；账本只删不加。
- **AC-2**：不新增越 DAG 边、跨 context 内部文件对、未消费的 public 名字与 public 面偏差。
- **AC-3**：既有的记忆蒸馏、webhook 投递详情与协作 WebSocket 投影用例照常通过（只因接线随改的列在 design）；新增 RFC-657 边界用例并登记。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
