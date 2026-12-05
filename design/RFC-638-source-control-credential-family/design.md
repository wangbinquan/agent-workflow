# RFC-638 技术设计：source-control 的仓库凭据一族归位

源码路径如无特别说明均相对 `packages/backend/src/`；行号取 HEAD `50fe71edd`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **封存闸门按内容分层**，三部分各归其层：
   - `ensureCredentialsSealed` 是用例：读快照、算出变更、写回、压实、记日志。进 application。
   - 旧版托管值（`aw-legacy-url-hex-v1:`）的解码是纯规则，进 domain。
   - 解封与易失 URL 是端口实现：SecretBox 调用加按句柄身份记的 `WeakMap`。进 infrastructure。

   不原样停放到 infrastructure（RFC-294 C10）。
2. **跨 context 的两处读取改为消费方端口**：
   - development-automation 与 integration 各自声明只答本用途的端口，source-control 实现，bootstrap 交入，结构上满足；
   - 不往 source-control 的 public 加符号（C7、D15），不加 DAG 边。
3. **integration 的仓库认领逻辑进 application**：端口注入后它不再做任何 IO，按 C10 归 application；原 infrastructure 文件删除，
   函数名 `createWebhookRepositoryResolver` 不变（RFC-359 AC-1 的命名约定）。
4. **账户推送凭据路由进 source-control 的 `inbound/http`**：
   - 凭据服务本来就在 source-control（RFC-321）；身份探测改为路由依赖里声明的端口，integration 的探测由 bootstrap 交入。
   - 当前主体解析照旧取 identity-access 的 public 类型：这是任何 context 都允许的 authority-type-only 边
     （`tests/architecture/architectureReport.ts:888-893`）。
   - 路由对 `@/auth/actor` 与 `@/routes/registry` 的 legacy 依赖留给 S14 后续步骤。
5. **`public/operations.ts` 删除**：模块内的四个读者改取 `ports/repositoryWorkspaceStore.ts`；bootstrap 本来就从 `composition.ts` 取这些类型。
6. **备份准备端口由 system-operations 声明**，source-control 的参与者结构上满足：
   - source-control public 撤回 `RepositoryBackupPreparationParticipant` 与 `RepositoryCredentialSealingReceipt`，两者移进 source-control 的 application；
   - 模块根 `composition.ts` 照旧给 bootstrap。
7. **路由迁入后收回它在模块外读过的 public 类型**（设计门 B1）：
   - 架构报告把 legacy 目录里的读者算作 public 符号的消费方；路由迁进 source-control 后，`OwnRepositoryCredentialSubject`、
     `RepositoryTransportCredentialError` 在模块外不再有读者，integration 的 `public/types.ts` 也不再有任何读者；
   - 处置：source-control 的三个凭据类型迁入 `domain/repositoryTransportCredential.ts`（`RepositoryCredentialSubject` 取自 shared，
     domain 可取），模块内三处读者改指；integration 的 `public/types.ts` 删除；
   - 未消费 public 符号保持 0，不可达生产文件保持 4（按工作树实测）。

## 1. 现状

| 文件                                                                    | 内容                                                                          | 读者                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/repoCredentials.ts`（406 行）                                 | `sealRepoUrl`、`unsealRepoUrl`、`remember/forgetVolatileRepoUrl`、`ensureCredentialsSealed`（只在两条备份路径上调用：`modules/system-operations/composition.ts:206-211`、`bootstrap/repositoryBackupPreparation.ts`）、`SealResult` | source-control 7 个（`composition.ts`、`composition/repositoryMirrors.ts`、`infrastructure/crewstation/{developmentRepository,repositoryPreparation}.ts`、`infrastructure/local/{developmentWorkspaceRepositoryPreparation,repositoryMirrorCache}.ts`、`infrastructure/workspaceMaterializer.ts`）；development-automation 1；integration 1；用例 11 个 |
| `modules/development-automation/infrastructure/developmentDeliveryProvider.ts` | `directoryOf(db).repository(id)` 直接读 `cached_repos`（`id`、`urlEnc`、`defaultBranch`），`unsealRepoUrl(row, secretBox) ?? unsealRepoUrl(row, undefined, db)`（`:48-51`、`:118`） | `bootstrap/daemonModules/repositoryCredentials.ts:62`                                                                                                                                                                                |
| `modules/integration/infrastructure/webhookRepositoryResolver.ts`       | 按事件的 HTTP / SSH URL 算哈希，直接读 `cached_repos`，解封后核对 canonical；四种结局（`:26-64`）               | `modules/integration/composition/webhookDispatch.ts:96`（`composeWebhookDispatchCore(db, secretBox, …)`，bootstrap 在 `bootstrap/daemonModules/integration.ts:125` 调）                                                               |
| `routes/accountRepositoryTransportCredentials.ts`（257 行）             | 四个端点：列表、写入（限流）、测试身份（限流）、删除（限流）                    | `server.ts:88`、`:546`；依赖由 `bootstrap/daemonHttpComposition.ts:706-712` 装配                                                                                                                                                    |
| `modules/source-control/public/operations.ts`                           | 转出 `ports/repositoryWorkspaceStore.ts` 的六个类型                            | 模块内 4 个 infrastructure 文件、`services/repoCredentials.ts`、用例 3 个                                                                                                                                                           |
| `modules/source-control/public/participants.ts:3-15`                    | `RepositoryCredentialSealingReceipt`、`RepositoryBackupPreparationParticipant` | source-control `composition.ts`；system-operations `composition.ts:87`（越 DAG offered 边）                                                                                                                                       |

## 2. 目标结构

| 新位置                                                                         | 内容                                                                                                          | 层             |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- | -------------- |
| `modules/source-control/domain/repositoryUrlEscrow.ts`                          | `LEGACY_URL_ESCROW_PREFIX`、`isLegacyUrlEscrow`、`decodeLegacyUrlEscrow`（原 `:39`、`:73-93`，错误码与文案不变；取 `node:util` 的 `TextDecoder`，分层门只禁 fs 与 child_process） | domain         |
| `modules/source-control/domain/repositoryTransportCredential.ts`（已有文件）     | 追加 `OwnRepositoryCredentialSubject`、`RepositoryTransportCredentialErrorKind`、`RepositoryTransportCredentialError`（原在 `public/types.ts:45-61`） | domain         |
| `modules/source-control/application/repositoryCredentialSealing.ts`             | `ensureCredentialsSealed`、`SealResult`、`RepositoryCredentialSealingReceipt`、`RepositoryBackupPreparationParticipant`；原 `sealRepoUrl(secretBox, url)` 在这里直接写 `secretBox.seal(url)` | application    |
| `modules/source-control/infrastructure/repositoryUrlSealing.ts`                 | `sealRepoUrl`、`unsealRepoUrl`、`rememberVolatileRepoUrl`、`forgetVolatileRepoUrl`、`VolatileRepositoryScope` 与按句柄身份的 `WeakMap` | infrastructure |
| `modules/source-control/infrastructure/cachedRepositoryCredentialReads.ts`      | `createDevelopmentRepositoryRemotes({ db, secretBox })`、`createWebhookCachedRepositoryLookup({ db, secretBox })`：两处读 `cached_repos` 并解封，原样取自两个消费方 | infrastructure |
| `modules/source-control/inbound/http/accountRepositoryTransportCredentialRoutes.ts` | 原路由全文；`connectionProbe` 的类型改为本文件声明的 `RepositoryCredentialIdentityProbe`                       | inbound        |
| `modules/development-automation/application/ports/developmentRepositoryRemotes.ts` | `DevelopmentRepositoryRemotes`                                                                                | application    |
| `modules/integration/application/ports/webhookCachedRepositoryLookup.ts`        | `WebhookCachedRepositoryLookup`                                                                               | application    |
| `modules/integration/application/webhookRepositoryResolution.ts`               | `createWebhookRepositoryResolver(lookup)`：循环、碰撞核对、日志与自动登记规则，原样取自旧文件                   | application    |
| `modules/system-operations/application/ports/repositoryBackupPreparation.ts`    | `RepositoryBackupPreparation`                                                                                 | application    |

删除：`services/repoCredentials.ts`（`services/` 下从此没有源文件）、`routes/accountRepositoryTransportCredentials.ts`、
`modules/source-control/public/operations.ts`、`modules/integration/infrastructure/webhookRepositoryResolver.ts`、
`modules/integration/public/types.ts`。

## 3. 接口

```ts
// development-automation/application/ports/developmentRepositoryRemotes.ts
export interface DevelopmentRepositoryRemotes {
  resolve(repositoryId: string): Promise<{
    readonly remoteUrl: string
    readonly defaultBranch: string | null
  } | null>
}

// integration/application/ports/webhookCachedRepositoryLookup.ts
export interface WebhookCachedRepositoryLookup {
  /** 按 git URL 的缓存键哈希取缓存仓库；url 是解封后的原始 URL，解封不了时为 null。 */
  findByUrlHash(urlHash: string): Promise<{ readonly id: string; readonly url: string | null } | null>
}

// system-operations/application/ports/repositoryBackupPreparation.ts
export interface RepositoryBackupPreparation {
  prepare(input?: { readonly blockOnCredentialedPath?: boolean }): Promise<{
    readonly sealed: number
    readonly linked: number
    readonly scrubbed: number
  }>
}

// source-control/inbound/http/accountRepositoryTransportCredentialRoutes.ts
export interface RepositoryCredentialIdentityProbe {
  probe(credential: {
    readonly provider: CodeHostProvider
    readonly baseUrl: string
    readonly token: string
    readonly rejectUnauthorized: boolean
  }): Promise<CodeHostTestResult> // 均取自 @agent-workflow/shared
}
```

- source-control 的模块根 `composition.ts` 转出两个工厂 `createDevelopmentRepositoryRemotes`、`createWebhookCachedRepositoryLookup`，
  两个 bundle 各在自己里面构造一份（都无状态）：
  - `bootstrap/daemonModules/repositoryCredentials.ts` 把前者交给 `createDevelopmentDeliveryProvider` 的新入参 `repositories`；
  - `bootstrap/daemonModules/integration.ts` 把后者作为 `composeWebhookDispatchCore` 的第二个参数（顶替原来的 `secretBox`）。
- 两个工厂收的 `db` 必须是 daemon 交给 `providerCore` 的同一个 `input.db`：仓储的 `runtimeIdentity` 就是它
  （`modules/source-control/infrastructure/repositoryWorkspaceStore.ts:106`），易失 URL 按这个身份记与取。两个 bundle 拿到的正是它。
- 两个工厂进 RFC-380 的 `FACTORIES`：只能在 bundle 里构造，应用根不得直接调。
- 两个消费方随之删去不再需要的 `secretBox` 入参。
- `composeWebhookDispatchCore` 原有的 `db` 入参还要给 dispatch / delivery persistence 用，保留。
- 账户推送凭据路由的挂载函数经 source-control 的 `composition.ts` 转出，`server.ts` 从那里取（RFC-578 的做法）。

## 4. 行为对拍

- **交付面的远端解析**：source-control 的实现逐字保留两步解封与易失回退：先 `unsealRepoUrl(row, secretBox)`，失败再
  `unsealRepoUrl(row, undefined, db)`，易失表按同一个 `db` 句柄身份取。查询列与 `limit 1` 不变。
- **webhook 仓库认领**：source-control 只做“按哈希读一行、解封”（解封不带易失作用域，同原实现）。循环顺序（先 HTTP 后 SSH）、
  canonical 核对、两条告警日志与自动登记规则留在 integration 的 application，代码逐字迁移。四种结局不变：已核对、哈希碰撞、
  无法核对、未登记 / URL 自动登记。
- **封存闸门**：
  - 步骤 1～4 的顺序、阻断条件（`backup-credentialed-path` 两处）、`DomainError` 的错误码、文案与状态码、日志文本都不变；
  - 闸门不再经 infrastructure 的 `sealRepoUrl` 中转，直接调 `secretBox.seal`。原函数体本来就是这一行，行为相同。
- **账户推送凭据路由**：路径、方法、`RouteMeta`（权限 `account:self`、`tokenAccess: 'never'`、摘要）、错误映射与响应原样。限流是
  每用户每分钟 20 次，限流器照旧在挂载函数里构造（每份应用一个），不改为模块级。
- **日志**：两个 source-control 文件的服务名仍是 `repo-credentials`，integration 的认领仍是 `webhook-repository-resolver`。

## 5. 测试策略

新增用例 `tests/rfc638-source-control-credential-family-boundary.test.ts`：

1. **旧路径不在**：四个旧文件不存在，`services/` 下没有源文件（判据不要求目录消失：git 不跟踪空目录，同 RFC-437 / RFC-443）。
   全仓“没有说明符再解析到它们”的扫描按 RFC-624 / RFC-629 的约定登记为 `RFC638_RULE`，由共用的
   `architecture/rfc624-migration-reference-guard.test.ts` 一次扫完（含别名、相对路径、动态 import、`require` 与 `mock.module`，
   共用扫描自带负对照）。
2. **新位置按层**：
   - source-control 的封存闸门与 integration 的认领用例两个 application 文件，import 逐条钉住，不取 infrastructure / composition；
   - domain 的托管值文件只取 `platform/errors` 与 `node:util`；
   - `unsealRepoUrl` 与易失表只在 `infrastructure/repositoryUrlSealing.ts` 声明。
3. **跨 context 读取消失**：
   - development-automation 的交付 provider 与 integration 的仓库认领文件里没有 `cachedRepos`、`unsealRepoUrl`；认领文件也没有
     `tablesOf`（交付 provider 仍用 `tablesOf` 读本模块的 MR 事实表）；
   - 两者不取 source-control 的任何文件；
   - system-operations 不取 source-control 的 public。
4. **行为**：
   - 用 fake 端口驱动 integration 的 `createWebhookRepositoryResolver`，覆盖六种情形：已核对、碰撞后转下一条 URL、无法核对按哈希认领、
     两条 URL 都没有命中且不自动登记、按端点偏好自动登记 SSH / HTTP、`file://` 拒绝自动登记；
   - 用两种 provider 的真实库驱动 source-control 的两个读取实现：
     - 交付面的远端：未缓存 → null；无密文无易失 → null；按句柄与按仓储身份记的易失 URL 都取得到；别的句柄记的取不到；密文解封并带
       默认分支；旧版托管值 → null；
     - webhook 查询：未命中 → null；解封成功 → `{ id, url }`；换了密钥、旧版托管值 → `{ id, url: null }`（即“无法核对、按哈希认领”）；
       不读易失 URL → `{ id, url: null }`。
   - 日志服务名与限流器的构造位置用源码锁钉住。
5. **装配**：bootstrap 把两个读取实现分别交给交付 provider 与 webhook 分发；账户推送凭据路由经 source-control 的组合层转出。
   既有路由用例（`rfc321-repository-transport-http`）照常通过。

改动的既有用例与锁（实际改到的）：
- 改 import 路径的用例：`tests/rfc204-*`、`rfc213-credential-brick`、`rfc248-materialize-group`、`rfc279-database-redundancy-cleanup`、
  `rfc287-t13/t14`、`rfc359-w4-d13-adapters`、`rfc370-development-invalid-body`、`repo-prep-retry-secretbox`、
  `rfc359-w8-t29-unique-insert-conflict`、`rfc447-*`、`rfc451-*`、`rfc321-repository-transport-http`，以及
  `tests/helpers/singleMemberWorkspaceFixture.ts`；webhook 分发的八个用例改给 `composeWebhookDispatchCore` 传 source-control 的查询；
- 读旧路径或钉旧形状的锁：`rfc279`、`rfc305-architecture-lock`、`rfc321-repository-publication-ratchet`、`rfc349-*`（两个）、`rfc450-*`、
  `rfc551-public-unconsumed-sweep-lock`（正对照换成 `IsoWorkspaceBlockedError`）、`rfc552-public-operations-exemption-lock`、
  `rfc561-*`（system-operations 不再有越界边）、`rfc565-*` 与 `rfc566-*`（两个模块的 public 文件数下限 5 → 4、4 → 3）、
  `rfc577-*`（只对已删的 integration `public/types.ts` 取空表）、`rfc294-architecture-preflight`、`rfc380-daemon-module-bundles`（两个新工厂进
  `FACTORIES`）；
- 目录扫描在 `src/services/` 不存在时取空表（clean checkout 没有这个目录）：`rfc212-revalidation-behavior`、
  `rfc345-resource-acl-facade-retirement`、`rfc345-classic-facade-provider-neutralization`；
- 账本：RFC-395 模块表归属账本删两条；`rfc376-structural-guards` 与 `rfc294-review-offered-edge-dag` 的越 DAG 边各删一条；
  `architecture/counts.json` 四项上限收紧；`architecture/guard-manifest.json` 登记新守卫；RFC-624 的旧路径规则表增 `RFC638_RULE`。

具体文件以实现时“按被改文件的路径在 `tests/` 里的传递闭包”选出为准（`docs/dev-gotchas.md`）。

## 6. 偏离与取舍

- **不把两个读取端口放进 source-control 的 public**：development-automation → source-control 本在 offered DAG 上，放进 public 也合规；
  但 integration 没有这条边，两处还是要分开处理。统一为消费方声明端口、bootstrap 交入，public 不为单一读者增加符号（C7），
  也与近期后继的做法一致（RFC-565、RFC-566）。
- **integration 的认领逻辑迁 application 而不是留在 infrastructure**：迁移后它只调端口，按 C10 属用例；这一步不改任何判断。
- **路由的 legacy 依赖不在本步处理**：`actorOf`、`registerRoute` 有约 260 个读者，迁移它们是 S14 的独立一步，混在这里会把改动面放大十倍。

## 7. RFC-294 演进与留下的债

- **本步承担**：
  - W9-D 的 `services/` 清零；
  - W5 的 `repoCredentials` 收进 source-control；
  - S9 余项里 source-control 的两条类型偏差与 `public/operations` 旧债；
  - 一条越 DAG offered 边；
  - RFC-395 表归属账本的两条。
- **留下**：
  - 路由对 `auth/actor`、`routes/registry` 的依赖（S14 后续步）；
  - `repositoryScopeExistenceReads` 的 `PersistenceTx` 偏差（S14 的作用域与能力一步）；
  - 其他模块对 `cached_repos` 的非凭据读取（S17）。
