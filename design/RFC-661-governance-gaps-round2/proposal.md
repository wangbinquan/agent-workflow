# RFC-661 治理补洞第二轮：门的射程跟上代码（RFC-294 S19，只改测试）

- **状态**：In Progress（2026-12-06：设计门已过、按其修订；实现与用例已写完，集中验证中）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S19；来由 [review-2026-12-06](../RFC-294-backend-layered-target-architecture/review-2026-12-06.md)
  F30、F31、F32、F33、R21、R22。

## 1. 背景

2026-12-06 的对账发现四处门的射程落后于代码，今天都不出错，但回归时不会红：

- **DB 访问规则键在已删除的路径上**：分层门的 `schema-table-import` 只认 `src/db/schema`（2026-10-26 已删），`inbound-db-import`、`domain-adapter-import` 只认 `src/db/`；
  报告的 `route-to-db` 只认已不存在的 `routes/`，`transport-to-db` 与 depcheck 的 `no-transport-to-db` 只认 `src/db/`。现行的表访问一律经 `@/platform/persistence/sessionTables`
  （HEAD `45a816527` 上 425 个生产文件）与模块的表定义文件，这些规则看不见。
- **表归属门的开账快照没有收紧**：“只减不增”按 199 / 30 条的开账快照判，已清偿的键只要连同账本条目一起加回，全局门照过；防回退靠各批各写一份锁、各做一次全仓扫描。
- **余下账本条目的出路不可追溯**：RFC-660 之后两份账本 49 + 2 = 51 条，其中 40 条的 `removeWhen` 仍写着已完结的 RFC-395 T11；门也认不出已完结的后继。
- **RFC-552 的锁允许旧债回来**：`public/operations` 的入口清单仍有 `debt` 类。

## 2. 目标

- **G1**：分层门、报告与 depcheck 的 DB 规则加上持久化面（design §0 第 1 条列全的 46 个文件：表对象与表行类型的来源），domain / engine / inbound / application / 传输目录
  各带负对照；今天唯一的直接取用（`task-execution/application/ports/taskSplit.ts` 以类型取插入行形状）精确登记、计数可见；旧的 `src/db` 规则保留，已无源目录的注明为墓碑。
- **G2**：表归属门的两个开账快照改为当前账本的哈希集合；此后每次清偿同批删哈希（门的自检钉住“快照 = 账本”）。S17 余下各批的专属锁不再各做一次全仓扫描。
- **G3**：余下账本条目的 `removeWhen` 改指各自的 S17 批次（或 W4-E8 / S15 / 收门）；门以开放后继词表判定，已完结的后继不能再写入，词表随最后一条清偿同批删。
- **G4**：RFC-552 的锁去掉 `debt` 类（或断言为空）。

## 3. 非目标

- 生产代码的任何改动；S17 的清偿本身；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无（只改测试与账本元数据）。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：四项各有负对照（合成文件 / 伪造条目让门变红）；今天的代码在新门下全绿。
- **AC-2**：RFC-294 design §3 常驻规则 1、3、9，§13.1 两处“route / transport→DB”与 §14 一行改写为“入站 / 传输 → 持久化面”；RFC-294 plan S17 的做法写明
  清偿时同批删哈希与后继词、批次锁不扫全仓；RFC-654 附录 A 末段补注。
- **AC-3**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
