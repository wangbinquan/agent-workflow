# RFC-646 技术设计：public 面偏差清零

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `eae715c16`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **#1、#2 函数型成员改方法签名**（RFC-604 规则，RFC-569 的写法）：
   - 两处请求入参里的 `readonly header: (name: string) => string | null` 改成 `header(name: string): string | null`；
   - 调用方传的对象字面量（箭头函数属性）照样满足，运行期不变。
2. **#3 `WebSocketCredential` 改为 platform 的 `OpaqueIdentity<'websocket-credential'>`**（RFC-605 规则）：
   - 它正是“签发方发出、使用方只携带并交还”的句柄：`resolveUpgrade` 签发，WebSocket 层按连接保存，交还给 `reresolve` /
     `revalidationKey`；
   - 两个签发方（local、crewstation 的 WebSocket 认证适配）各在自己的工厂闭包里持一张 `WeakMap<WebSocketCredential, 本适配的凭据数据>`，
     签发时铸一个句柄、把原来的数据挂上；原来按形状强转读回的地方改为按句柄查。数据本身、指纹、到期判定不变；
   - WebSocket 层只携带、不读凭据字段（实现时核实，列入 §8）。
3. **#4、#6 把 `PersistenceTx` 列为 platform 指定合同类型**（RFC-604 规则一，与 `Logger`、`OpaqueIdentity`、`JsonValue` 同类）：
   - RFC-294 design §3.4 把“事务”列为 platform 的中性合同；RFC-395 I-b 让 `PersistenceTx` 成为不带品牌的中性查询接口，事务内参与者
     跨 context 交接它是设计本意（RFC-609 也以它为事务类型）；
   - 门禁 `rfc294Gates.ts` 的 `PLATFORM_CONTRACT_INTERFACES` 增加 `@/platform/persistence/persistenceDb#PersistenceTx`；两处代码不改；
   - 不把它挪进 `platform/contracts/`：那是牵动全仓的改名，收益只是目录名。
4. **#5 两个返回值收成 `Promise<void>`**：
   - 消费方 intent 自己的端口写的就是 `void | Promise<void>`，没有人读这个值；
   - crewstation 的实现由直接转交改为 `async (identity) => { await skills.recovery.publish(identity) }`，等待与报错行为不变。
5. **#7、#8 执行权端口**：
   - `Partial<Record<ExecutionGroup, string>>` 改成键集闭合的映射类型 `{ readonly [G in ExecutionGroup]?: string }`（RFC-606 规则三），
     语义相同；
   - `onLost` 返回值从匿名的 `() => void` 改成本端口声明的具名可调用接口 `ExecutionAuthorityUnsubscribe { (): void }`：运行期仍返回函数
     （`rfc370-m0-hosted-control-plane.test.ts:142` 钉着 `typeof … === 'function'`），生产调用方都不用返回值。

## 1. 改动

| #    | 文件                                                                                                                                                             | 改动                             |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| 1、2 | `modules/identity-access/public/participants.ts`                                                                                                                 | 两处 `header` 改方法签名         |
| 3    | 同上；`modules/identity-access/infrastructure/local/webSocketAuthentication.ts`、`local/localCredentialAdmission.ts`、`crewstation/crewStationAuthentication.ts` | 句柄类型；两个签发方改 WeakMap   |
| 4、6 | `packages/backend/tests/architecture/rfc294Gates.ts`                                                                                                             | 指定合同类型增加 `PersistenceTx` |
| 5    | `modules/resource-catalog/public/participants.ts`、`infrastructure/crewstation/crewstationArtifacts.ts`                                                          | `Promise<void>`；实现等待后返回  |
| 7、8 | `modules/system-operations/application/ports/executionAuthority.ts`                                                                                              | 闭合映射类型；具名可调用接口     |

## 2. 读者与锁

- preflight 的 `PUBLIC_SURFACE_DEBT` 清空并留销账说明，自检照 RFC-645 加伪造项兜底并钉住为空；
- `counts.json`：`public-surface-deviations` 8 → 0；
- 其余按名字与路径 grep（读这些声明原文的锁、凭据形状的用例夹具），实现时逐条列入 §8。

## 3. 行为对拍

- #1、#2、#4、#6、#7、#8 只改类型或门禁，运行期不变；
- #3：新用例对 local 与 crewstation 两个签发方，签发后 `reresolve` 与 `revalidationKey` 的结局与改动前相同（含到期、daemon 凭据）；
- #5：新用例确认 crewstation 的实现等待下层完成、透传异常。

## 4. 测试策略

新增 `tests/rfc646-public-surface-deviations-closed-boundary.test.ts`：

1. `publicSurfaceViolations` 对全仓 public 为空；`PersistenceTx` 列为指定合同类型；
2. 每条偏差的新形状（语法树判定）：方法签名、句柄类型、`Promise<void>`、闭合映射类型、具名可调用接口；
3. 行为：见 §3；
4. 负对照：检测器认得出伪造的函数型成员、`object`、`Partial`、匿名函数返回与非指定的 platform 类型。登记进 `architecture/guard-manifest.json`。

## 5. 偏离与余项

- **无偏离**：按 RFC-294 plan S14 第 6 项与 RFC-604～606 的规则收口。
- **余项**：S14 剩 `ws/`（5 个文件、6 条待迁单例）与其余 3 条待迁单例。

## 6. RFC-294 演进

- **本步承担**：public 面偏差清零。
- **留下**：见 §5。
