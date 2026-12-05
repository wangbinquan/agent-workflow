# RFC-648 public 面余下两处事务句柄由提供方绑定（RFC-294 S14 第十一步）

- **状态**：In Progress（2026-12-05：实现与用例已写完，设计门与实现门已过，待 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14 第 6 项；接
  [RFC-646](../RFC-646-public-surface-deviations-closed/proposal.md)（第九步）与 [RFC-647](../RFC-647-websocket-credential-opaque-handle/proposal.md)（第十步）。

## 1. 背景

public 面偏差余下两条，都是 platform 的事务句柄 `PersistenceTx` 出现在 public 合同里：

1. resource-catalog 的技能工件 owner（`application/intent/artifactOwners.ts`，经 `public/participants.ts` 转出）：`stage()` 给出的发布对象带
   `commitInTransaction(transaction: PersistenceTx, versionIndex)`。intent 只把这个 owner 从部署选择一路带回 resource-catalog 的 apply 资源端口，
   在事务里调用它的只有 resource-catalog 自己。
2. source-control 的 `public/participants.ts` 转出了事实读取器 `repositoryScopeExistenceReads`（类型 `RepositoryScopeExistenceReads<PersistenceTx>`，
   一个 infrastructure 值）和授权 participant 的 owner 工厂；memory 的目录操作拿它们自己铸 participant。

RFC-646 的设计门已经裁定：不能把 `PersistenceTx` 列为指定合同类型（与 RFC-604 的禁令本意相反），要改结构。RFC-294 给了形状（design §3.2、§4.3，
proposal D15）：跨 context 的事务协作经“owner 在调用方事务内构造的 tx-bound participant”，事务类型由各 provider 绑定；public 不导出仓储实现。
本仓已有的写法：

- source-control 的 `RepositoryScopeAuthorizationInTx<Transaction>`、resource-catalog 的 `RuntimeProfileTestInvalidationInTx<Transaction>`；
- memory 的资源访问 participant 由 resource-catalog 的 composition 构造（`composeResourceScopeAccessParticipant`），bootstrap 交给 memory。

## 2. 目标

- **G1**：resource-catalog 的技能工件合同按事务类型泛型（`IntentSkillPublication<Transaction>`、`IntentSkillArtifactOwner<Transaction>`、
  `HostedIntentResourceArtifacts<Transaction>`），`artifactOwners.ts` 不再取 platform 的持久化类型；实现与装配处绑定 `PersistenceTx`。
- **G2**：source-control 的授权 participant 改由自己的 composition 构造（`composeRepositoryScopeAuthorization()`），bootstrap 经 memory 的目录绑定
  交入；memory 不再自己铸；source-control 的 public 撤回读取器、工厂和读取器类型三个名字。
- **G3**：public 面偏差 2 → 0：RFC-294 S14 第 6 项完成，D15 的“类型污染清单为空”成立。行为逐字不变。

## 3. 非目标

- 事务语义、技能发布与提交的顺序、scope 授权判据的任何改动；
- 任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。撤回的三个 public 名字只有 memory 一个生产使用方，改由装配交入同一个对象。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`public-surface-deviations` 为 0；preflight 的 `PUBLIC_SURFACE_DEBT` 为空（销账说明保留）；`counts.json` 上限 0；RFC-646 用例的余项清单清空。
- **AC-2**：
  - `artifactOwners.ts` 不取 `@/platform/persistence/`；
  - source-control 的 public 不转出读取器与工厂；memory 的生产文件对 source-control 只以类型取；
  - owner 工厂在生产代码里只在 source-control 的 composition 调用一次；
  - 不新增越 DAG 边；各 public 不新增名字；未消费的 public 名字不增加。
- **AC-3**：既有的意图 apply、技能工件、记忆目录与 scope 授权用例照常通过；新增 RFC-648 边界用例并登记。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因、如实记录。
