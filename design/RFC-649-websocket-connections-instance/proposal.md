# RFC-649 WebSocket 连接登记与重新校验改为组合根实例（RFC-294 S14 第十二步）

- **状态**：In Progress（2026-12-05：实现与用例已写完，设计门与实现门已过，待 CI）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14 第 3 项的前一半（“6 条待迁单例改为组合根构造的
  实例”）；后一半（`ws/` 整体迁入 platform）归 RFC-650。

## 1. 背景

`ws/` 的 6 条待迁单例（`architecture/module-singleton-exceptions.json` 的 `websocket-registry` 一族）都在模块加载时设置、整个进程共用：

| 单例                                                   | 位置                           | 作用                                                       |
| ------------------------------------------------------ | ------------------------------ | ---------------------------------------------------------- |
| `revalidationEpoch`                                    | `ws/connections.ts:44`         | 每次撤销加一，升级时先记下、打开时比对，发现撤销与升级赛跑 |
| `resetConnectionsForTest`                              | `ws/connections.ts:99`         | 用例清空连接集                                             |
| `onExpiredCredential` 与 `setExpiredCredentialHandler` | `ws/registry.ts:1095-1100`     | 帧路径发现凭据过期、授权围栏失败时关连接                   |
| `impl` 与 `registerRevalidationTrigger`                | `ws/revalidationHook.ts:30-34` | 写点触发重新校验的全局钩子                                 |

`connections.ts` 在加载时登记后两者（`:132`、`:292`），没加载就静默不触发。写点（bootstrap 的凭据吊销与权限修订、计划任务、resource-catalog
的 ACL 写、collaboration 的成员变更）直接 import `ws/revalidationHook` 的三个触发函数。

## 2. 目标

- **G1**：`ws/connections.ts` 提供 `createWebSocketConnections()`，实例持有连接集、撤销代数、关闭顺序、重新校验与撤销端口；自由函数与用例重置撤除。
- **G2**：`ws/revalidationHook.ts` 只留原因 / 目标类型与 `WebSocketRevalidation` 端口声明；登记的实现、登记函数与三个触发函数撤除。写点经注入拿端口：
  bootstrap 自己的三处；resource-catalog 声明自有的 ACL 变更通知端口，经它的 ACL 装配传入；collaboration 声明自有的成员变更端口，经
  `composeTaskMembershipOperations` 传入。
- **G3**：registry 的过期处理与 setter 撤除：帧路径与授权围栏经连接数据上的生命周期槽（server.ts 用连接实例填）关连接；`buildWebSocketAdapter`
  的依赖增加连接实例。
- **G4**：待迁单例 9 → 3；行为逐字不变。

## 3. 非目标

- `ws/` 迁入 platform（RFC-650）；频道策略与广播器实例（广播器不在单例计数里）；其余 3 条待迁单例（S14 第 8 项）。
- 任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`module-singleton-exceptions.json` 的 `pending` 去掉 `websocket-registry` 一族 6 条（9 → 3）；`rfc546` 的上限随之收紧；不新增单例。
- **AC-2**：`ws/` 以外的生产代码不再取 `ws/revalidationHook` 的值（只取类型）；resource-catalog 与 collaboration 不再为重新校验 import `ws/`。
- **AC-3**：行为不变，既有用例照常通过：撤销后关闭或刷新连接、撤销与升级赛跑的检测、帧路径过期以 4401 `auth-expired` 关闭、围栏失败关闭、
  按账户的权限修订重扫、重扫失败时对冻结连接一律关闭、ACL 变更通知、成员变更后等待重扫。
- **AC-4**：新增 RFC-649 边界用例并登记；推送后 exact SHA 的 GitHub Actions 全绿，环境性红格逐格归因。
