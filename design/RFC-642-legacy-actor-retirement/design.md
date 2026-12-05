# RFC-642 技术设计：退役 legacy `auth/actor.ts`

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `9413bd6e8`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **类型归 identity-access 已有的 public 类型，不新增名字**：
   - 生产代码里的 `Actor` 一律换成 identity-access `public/participants.ts` 的 `AuthenticatedAuthoritySnapshot`，以类型取；
   - `ActorUser` → `AuthenticatedAuthoritySnapshot['user']`，`ActorSource` → `AuthenticatedAuthoritySnapshot['source']`；
   - 理由：
     - RFC-294 design §3.4 不许 identity-access 把 full Actor 当跨界合同，也不许 `platform/contracts` 放 Actor；
     - RFC-400 已把 public 合同里的 legacy `Actor` 换成这个类型；
     - 所有 context 都可以以类型取 identity-access 的 public 参与者（`rfc294Gates.ts` 的 authority-type-only 边）；
   - 两个类型逐字段相同，`AuthenticatedAuthoritySnapshot` 多 `readonly`；需要可变的地方由 tsc 点名，逐个列入 §2。
2. **取用函数归 `platform/http/requestPrincipal.ts`，改为泛型**：
   - `requestPrincipalOf<P extends RequestPrincipal = RequestPrincipal>(c): P`：读 `REQUEST_PRINCIPAL_KEY`，不在时抛
     `UnauthorizedError('no actor on context')`，与旧 `actorOf` 同一读法与同一错误；
   - `tryRequestPrincipalOf<P …>(c): P | null` 同理；
   - 入站绑定写成 `requestPrincipalOf<AuthenticatedAuthoritySnapshot>(c)`。类型实参写明“认证中间件放进来的是 identity-access 铸的主体”，
     与旧函数里的强转同一信任边界；
   - 不放 identity-access：以值取会让多个 context 越 DAG（RFC-640 设计门 B1 的同一道理）。
3. **铸造函数不再在生产代码里共享**：
   - identity-access 自己不用 `buildActor`（它经 `projectDirectLegacyActor` 铸投影）；
   - 生产侧唯一的调用在 memory 的 `infrastructure/memoryCatalogOperations.ts:225`，改为本文件私有的同一组合：shared 的
     `resolveEffectiveAccountPermissions` / `resolveTokenPermissions`、同样的冻结与 PAT 用途缺省。它本来就自己读 identity-access 的表，
     这笔旧债归 S17，届时连同这个私有组合一起换成 identity-access 的参与者；
   - 用例的夹具改用 `tests/helpers/auth/actor.ts`。它原样提供 `buildActor`、`restoreActorSnapshot`、`actorOf` / `tryActorOf`
     与类型别名 `Actor`，用例只改 import 路径；用例不受架构门约束。
4. **`auth/actor.ts` 删除**，旧位置不留转出。

## 1. 文件去向

| 旧内容                                | 新位置                                                                                        |
| ------------------------------------- | --------------------------------------------------------------------------------------------- |
| `Actor` / `ActorUser` / `ActorSource` | identity-access `public/participants.ts` 的 `AuthenticatedAuthoritySnapshot`（已有）          |
| `actorOf` / `tryActorOf`              | `platform/http/requestPrincipal.ts` 的 `requestPrincipalOf` / `tryRequestPrincipalOf`（泛型） |
| `buildActor`                          | memory 的私有组合（生产）；`tests/helpers/auth/actor.ts`（用例）                              |
| `restoreActorSnapshot`                | `tests/helpers/auth/actor.ts`（生产侧无调用）                                                 |

## 2. 读者与改法

- **生产侧约 186 个文件**，在语法树上改：
  - 说明符 `@/auth/actor` → `@/modules/identity-access/public/participants`。identity-access 自己的文件改取本模块的相对路径；
  - 类型引用 `Actor` → `AuthenticatedAuthoritySnapshot`，`ActorUser` → `AuthenticatedAuthoritySnapshot['user']`，
    `ActorSource` → `AuthenticatedAuthoritySnapshot['source']`；
  - 调用 `actorOf(c)` → `requestPrincipalOf<AuthenticatedAuthoritySnapshot>(c)`，`tryActorOf(c)` 同理，
    `Parameters<typeof actorOf>[0]` → `Context`；
  - 与本模块同名的既有导入合并，字符串字面量不碰（RFC-639 的教训）。
- **legacy 目录里的读者**（`ws/`、`mcp/`、`server.ts`、`cli/`）取的是 identity-access 的 exact public，不算 R1。
- **用例约 335 个文件**：说明符改指 `tests/helpers/auth/actor.ts`。读 `auth/actor.ts` 原文的锁改指新位置，逐条点名（实现时 grep 补全），
  保留原意。

## 3. 行为对拍

- **取用**：同一个上下文键、同一次强转；缺主体时同一个 `UnauthorizedError` 与消息。
- **memory 的铸造**：与 `buildActor` 同一组合：
  - 账户权限经 `resolveEffectiveAccountPermissions`；
  - PAT 再经 `resolveTokenPermissions` 收窄；
  - 冻结用户与主体；
  - PAT 的用途缺省 `mcp_only`；
  - `authorityRevision` 缺省 0。
- **类型改名**：只改编译期，不改运行时对象。

## 4. 测试策略

新增 `tests/rfc642-legacy-actor-retirement-boundary.test.ts`：

1. **旧路径**：`auth/actor.ts` 不在；全仓说明符扫描登记为 `RFC642_RULE`。
2. **类型**：
   - 生产代码里没有名为 `Actor` / `ActorUser` / `ActorSource` 的类型声明或类型引用（语法树判定）；
   - identity-access 的 public 文件导出名不变。
3. **取用**：
   - 两个泛型取用函数在 `platform/http/requestPrincipal.ts`；
   - 缺主体时抛 401 且消息不变；
   - 返回的是放进上下文的同一个对象；
   - 生产代码里没有对上下文键的字面量读取。
4. **铸造**：
   - 生产代码里只有 memory 那一处私有组合铸主体；
   - 它与用例助手的 `buildActor` 对同一组输入给出相同的权限点集合与字段。
5. **负对照**：判据认得出伪造的违例。登记进 `architecture/guard-manifest.json`，带语料下限。

既有用例与账本：

- 按路径与符号 grep 选出：RFC-400 / RFC-305 / RFC-640 等钉 `auth/actor` 路径或名字的锁，RFC-624 规则清单 34 → 35；
- `counts.json` 收紧。

## 5. 偏离与余项

- **偏离**：RFC-294 plan S14 第 1 项写 `auth/` 归 identity-access。本步的处理：
  - 类型归 identity-access 已有的 public 类型；
  - 取用函数归 `platform/http`（以值跨界只能在 platform）；
  - 铸造函数不再共享。
- **余项**：memory 的私有铸造与表访问（S17）；入站绑定改走 `CommandContext` / `QueryContext`（W9-C）后，取用函数的类型实参随之消失。

## 6. RFC-294 演进

- **本步承担**：仓里取用最多的 legacy 文件退役；legacy `Actor` 名字从生产代码消失。
- **留下**：`auth/tokenRedaction.ts`（S14 下一步）、`ws/`、`mcp/`。
