# RFC-651 旧测试库的 daemon 令牌放行改为显式测试入参（RFC-294 S14 第十三步）

- **状态**：In Progress（2026-12-05：实现与用例已写完，设计门与实现门已过，待 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14 第 8 项（其余 3 条待迁单例）的第一条。

## 1. 背景

`db/client.ts` 有一个模块级 `WeakSet`（`:446-461`）：`createInMemoryDb` 造出的 'ready' 测试库登记进去（`:477`），identity-access 组装认证运行时时
按数据库句柄查它（`infrastructure/legacyDaemonTestAccess.ts` → `composition.ts:298`），决定 `AuthRuntime.allowLegacyDaemonTestAccess`：为真时，
已完成首管理员设置的库上 daemon 令牌仍解析为 daemon 身份（`localCredentialAdmission.ts:128`、`:170`、`:278`），WebSocket 升级也不以
`bootstrap-admin-required` 拒绝（`webSocketAuthentication.ts:49`）。生产的 `openDb()` 从不登记，所以生产恒为假。

这是 `architecture/module-singleton-exceptions.json` 的待迁单例 `registerLegacyDaemonTestFixture`（`legacy-test-database` 一族），账本写的
“随旧数据库客户端退役”不会自然发生：`openDb` 仍在生产使用。

## 2. 目标

- **G1**：`createAuthRuntimeFor` 的入参增加可选的 `legacyDaemonTestAccess`（缺省为假），认证运行时直接读它；撤除 `WeakSet`、两个函数、
  `createInMemoryDb` 里的登记与 identity-access 的转接文件。
- **G2**：bootstrap 经 daemon 应用的测试接缝（`DaemonApplicationTestSeams`）与 provider core 的入参转交；CLI 仍不传（为假）。
- **G3**：测试夹具与助手显式传入：按 'ready' / 'required' 夹具推出该值，直接组装认证运行时的用例按需传真。
- **G4**：待迁单例 3 → 2；生产行为不变。

## 3. 非目标

- 认证判定本身的任何改动；技能启动复核的两条单例（S14 第 8 项的另一条后继）。
- 任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩：生产从未登记过任何数据库，开关恒为假；测试里每条路径的结局逐个保持原样（少数路径的值变了但不出示 daemon 令牌，见 design §7）。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`db/client.ts` 没有模块级登记表；`legacyDaemonTestAccess.ts` 删除；`module-singleton-exceptions.json` 的 `pending` 去掉
  `legacy-test-database` 一族（3 → 2），`rfc546` 上限随之收紧。
- **AC-2**：生产代码里只有测试接缝能把开关置真（缺省为假）；CLI 与生产启动路径不传。
- **AC-3**：既有用例照常通过（'ready' 夹具上的 daemon 令牌用例仍得 daemon 身份，'required' 夹具仍按首管理员规则拒绝）；钉住旧登记表的用例
  改为钉新的显式入参；新增 RFC-651 边界用例并登记。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
