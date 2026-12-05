# RFC-646 public 面偏差收口五条（RFC-294 S14 第九步）

- **状态**：Done（2026-12-05，`5f7022f80`）。exact SHA 的主 CI run 47518771125：首次 27 成功、3 跳过、2 失败——迁移分片 2/8 中 RFC-395 V2 full-assembly restart binding [postgresql] 超时（36.3 s，上限 35 s），CI required 随之失败；只重跑失败分片仍超时（35.9 s）。归因为环境：此前四次跑迁移分片时该用例 PostgreSQL 21～28 s、SQLite 9～35 s，本次 SQLite 也慢一倍（20～23 s）；本机在 RFC-642 与本 RFC 两份代码上交替对拍，PostgreSQL 10.2 / 10.5 s 对 10.8 / 10.4 s、SQLite 3.8 / 3.7 s 对 3.8 / 3.8 s，无差别；本 RFC 只改类型。该用例不是本会话引入的，按规则不代改，证据留存。设计门后拆分，本 RFC 收五条，余下三条归 RFC-647。
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14 第 6 项；接
  [RFC-645](../RFC-645-source-termination-mint-port/proposal.md)（S14 第八步）。

## 1. 背景

架构报告的 `public-surface-deviations` 还剩 8 条：从模块 public 能走到的类型里，有开放类型（函数类型、`object`、`unknown`、`Partial`）或
platform 的非指定类型。RFC-604～606 定了收口规则：

- platform 的指定合同类型不算债（`Logger`、`OpaqueIdentity`、`JsonValue` / `JsonObject`）；
- 输入里的函数型成员改成方法签名；
- 键集闭合的映射类型是有限对象类型。

| #   | 位置                                                             | 偏差                                                    |
| --- | ---------------------------------------------------------------- | ------------------------------------------------------- |
| 1   | identity-access `HttpAuthenticationParticipant`                  | 请求入参的 `header` 是函数型成员                        |
| 2   | identity-access `WebSocketAuthenticationParticipant`             | 同上                                                    |
| 3   | identity-access `WebSocketCredential`                            | `object`                                                |
| 4   | resource-catalog `IntentSkillArtifactOwner`（经 public 转出）    | `commitInTransaction` 收 platform 的 `PersistenceTx`    |
| 5   | resource-catalog `HostedIntentResourceArtifacts`                 | `publishSkill` / `discardSkill` 返回 `Promise<unknown>` |
| 6   | source-control `repositoryScopeExistenceReads`（经 public 转出） | 实例化为 `RepositoryScopeExistenceReads<PersistenceTx>` |
| 7   | system-operations `ExecutionAuthorityPort`（经 public 转出）     | `unavailableGroups` 用 `Partial`                        |
| 8   | 同上                                                             | `onLost` 返回匿名函数类型                               |

## 2. 目标

- **G1**：#1、#2、#5、#7、#8 五条收口，`public-surface-deviations` 8 → 3。余下 #3（WebSocket 凭据句柄）与 #4、#6（事务句柄）归 RFC-647：
  设计门查明它们需要各自的设计（design §7），本步不做。
- **G2**：只用 RFC-604～606 的既有规则与 RFC-402 的既有写法，不改门禁规则。
- **G3**：只改类型，运行期逐字不变。

## 3. 非目标

- 认证、凭据与执行权的任何判定改动；
- 任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`public-surface-deviations` 为 3，恰好是留给 RFC-647 的三条；preflight 的 `PUBLIC_SURFACE_DEBT` 去掉五条并留销账说明。
- **AC-2**：不新增 context 之间的值边；各 public 不新增名字（新增的闭合类型放在声明处的模块内部）；其余各门不升，`counts.json` 收紧。
- **AC-3**：既有用例照常通过；新增 RFC-646 边界用例并登记。
- **AC-4**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因、如实记录。
