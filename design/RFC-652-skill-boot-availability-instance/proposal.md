# RFC-652 技能启动复核改为挂在会话数据库句柄上的实例（RFC-294 S14 第十五步）

- **状态**：In Progress（2026-12-05：实现与用例已写完，设计门与实现门已过，待 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14 第 8 项的最后一条（第一条是
  [RFC-651](../RFC-651-legacy-test-database-explicit-seam/proposal.md)）。

## 1. 背景

`modules/resource-catalog/infrastructure/legacy/skillBootVerify.ts` 持模块级状态：本次启动已复核的技能集合 `bootVerifiedSet`（`:35`）与
复核是否已启用 `bootReverifyActivated`（`:37`）。daemon 启动时“技能可用性闸门”一步先清空再启用（`activateBootReverify`），启动后后台复核整库；
启用后，列表 / 详情 / 闭包只认本次启动复核过的托管技能（`isSkillAvailableThisBoot`），拉起时的注入同理（`isSkillInjectableThisBoot`）。15 个
resource-catalog 文件直接读写它。这是 `architecture/module-singleton-exceptions.json` 余下的两条待迁单例（`skill-boot-reverify` 一族）。

单例普查只看顶层 `let` 与具名写函数，看不见 `const` 的集合与 `mark*` / `activate*` 写函数；模块级状态还让同一进程里的多个应用（换数据库
provider 后的第二个会话、用例）共用一份标记。`docs/audit-backlog.md:4352-4366` 记着“同一进程跑全部技能用例时出现 `skill-not-found`”，
疑因正是这份状态。

## 2. 目标

- **G1**：`SkillBootAvailability` 实例（启用、已复核标记、可用 / 可注入判定）由 bootstrap 为每个会话构造，挂在会话的数据库句柄上
  （RFC-548 的按库状态，RFC-633 由 bootstrap 挂事实接收器的先例）；消费方经句柄取，模块里不再有可变状态。
- **G2**：没挂实例的句柄（维护进程、CLI、托管维护、用例）行为同今天“未启用”：不设闸、标记忽略；对它启用即报错（daemon 的闸门一步若漏挂，
  启动以失败收场，而不是放出未复核的技能）。
- **G3**：行为逐字不变：先清空再启用、后台复核只启用不清空、恢复期间的标记被随后的清空抹掉（现状，不顺手修）；唯一例外是换 provider 时候选
  会话不再清空源会话的集合（改进，见 design §0 第 5 条）；待迁单例 2 → 0，S14 第 8 项完成。

## 3. 非目标

- 复核判据、内容哈希与 CAS 的任何改动；顺手修“恢复标记被清空”的现状。
- 任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`skillBootVerify.ts` 不再有模块级可变状态（守卫直接判定，不只靠单例普查）；`pending` 为空，`rfc546` 的族清单为空、上限 0。
- **AC-2**：daemon 每个会话在组装各模块之前构造并挂上实例；维护进程与 CLI 不挂，行为同“未启用”。
- **AC-3**：既有的技能可用性、注入、复核、恢复与包导出用例照常通过（用例各自挂、启用、卸下自己的实例）；`docs/audit-backlog.md` 那条销账为
  “不再复现”（设计门实测改动前后都通过，不归功于本 RFC）；新增 RFC-652 边界用例并登记。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
