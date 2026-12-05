# RFC-638 source-control 的仓库凭据一族归位（RFC-294 S14 第一步）

- **状态**：Done（2026-12-04，`765cc9303`）。exact SHA 的主 CI run 47467836424 除依赖审计（上游当天发布的 cross-spawn 公告，与本提交无关）外全绿；
  包含本提交、修掉审计的后继 `e879d97a9` 的 run 47469042401 全绿（30 成功、3 跳过）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」
  （此前 2026-11-25 已有「过程中你以最优架构进行自行判断不用提交给我审批，不要每个RFC就停下来，你要持续推进」）：按授权记为已批准，
  取舍由本会话裁定（design §6），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S14（认证 / 凭据 / 能力一族归位，
  [review-2026-12-04](../RFC-294-backend-layered-target-architecture/review-2026-12-04.md) F22、R14、proposal D18）。

## 1. 背景

`services/` 只剩一个文件 `services/repoCredentials.ts`（406 行），它是 RFC-204 的仓库 URL 封存：

- `cached_repos.url_enc` 的封存与解封；
- 无密钥嵌入时按数据库句柄记住的“易失 URL”；
- 备份前的封存闸门 `ensureCredentialsSealed`：守护进程的备份与 CLI 的 `agent-workflow backup` 两条路径调用它
  （`modules/system-operations/composition.ts:206-211`、`bootstrap/repositoryBackupPreparation.ts`）。RFC-395 起它不在启动时跑，
  `tests/rfc395-epoch2-boot-step-contract.test.ts:53` 锁定了这一点。

它的读者散在三个 context：
- source-control 自己的 7 个文件；
- development-automation 的 `infrastructure/developmentDeliveryProvider.ts`；
- integration 的 `infrastructure/webhookRepositoryResolver.ts`。

后两个各自直接读 source-control 的 `cached_repos` 表，再自己解封 URL。

同一族的另外三处：

| 余项                                                         | 现状                                                                                                                       |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `routes/accountRepositoryTransportCredentials.ts`（257 行）  | RFC-321 的“个人代码平台推送凭据”路由，凭据服务在 source-control，路由却在 legacy `routes/`，还取 integration 的 public 类型 |
| source-control 的 `public/operations.ts`                      | 只导出仓储存储与记录类型，RFC-552 入账为“带后继的旧债”；模块外唯一的生产读者是 `services/repoCredentials.ts`              |
| system-operations → source-control 的越 DAG offered 边        | `modules/system-operations/composition.ts` 取 source-control 的 `RepositoryBackupPreparationParticipant` 类型（备份前的封存闸门） |

## 2. 目标

- **G1**：`services/repoCredentials.ts` 按内容分层迁入 source-control，旧位置不留转出，`services/` 目录消失：
  - 封存闸门 `ensureCredentialsSealed` 是用例，进 application；
  - 旧版托管值的解码是纯规则，进 domain；
  - 解封与易失 URL 是端口实现，进 infrastructure。
- **G2**：development-automation 与 integration 不再读 `cached_repos`，也不再自己解封。各自声明一个只答本用途的端口，source-control
  实现，bootstrap 交入：
  - development-automation 按仓库 id 取远端 URL 与默认分支；
  - integration 按 URL 哈希取缓存仓库与可核对的 URL。
- **G3**：账户推送凭据路由迁入 source-control 的 `inbound/http`。身份探测改由 source-control 声明的端口接收（integration 的实现结构上满足，
  由装配交入），路由不再取 integration 的类型。
- **G4**：source-control 的 `public/operations.ts` 删除，模块内部改从端口文件取类型；RFC-552 的入口清单删去这一项。
- **G5**：system-operations 用自己声明的备份准备端口，source-control 的参与者结构上满足；越 DAG offered 边 2 → 1，
  source-control public 撤回只剩这一个读者的类型。
- **G6**：账户推送凭据路由迁入后，它在模块外读过的 public 类型随之收回，不留没有读者的 public 符号（C7、D15）：
  - source-control 的 `OwnRepositoryCredentialSubject`、`RepositoryTransportCredentialErrorKind`、`RepositoryTransportCredentialError`
    迁入 `domain/repositoryTransportCredential.ts`；
  - integration 的 `public/types.ts` 只剩探测类型，没有读者了，整个删除。
- **G7**：行为逐字不变：
  - REST 路径、权限、错误码与响应不变；
  - 封存闸门的结果、日志与阻断条件不变；
  - webhook 仓库认领的四种结局（已核对、哈希碰撞、无法核对、未登记）不变；
  - 交付面的远端解析与易失回退不变。

## 3. 非目标

- `auth/actor`、`routes/registry` 等 legacy 依赖的迁移：迁入的路由照旧取它们，由 S14 后续步骤处理。
- `repositoryScopeExistenceReads` 的 `PersistenceTx` 类型偏差：属作用域与能力一族，由 S14 后续步骤处理。
- 其他模块直接读 `cached_repos` 的非凭据读取（review-2026-12-04 F26）：由 S16 的门给出清单后另立。
- 封存算法、易失 URL 语义或任何权限的改动；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。没有关闭或收窄任何既有能力。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：以下五个文件不存在，`src` / `tests` / `scripts` 里没有说明符再解析到它们：
  - `services/repoCredentials.ts`；
  - `routes/accountRepositoryTransportCredentials.ts`；
  - `modules/source-control/public/operations.ts`；
  - `modules/integration/infrastructure/webhookRepositoryResolver.ts`；
  - `modules/integration/public/types.ts`。
- **AC-2**：新位置按层：
  - application 文件不取 infrastructure / composition；
  - domain 文件不取 IO；
  - 解封与易失 URL 只在 infrastructure。
- **AC-3**：development-automation 与 integration 的两个文件不再出现 `cachedRepos`，也不取 source-control 的内部或任何 legacy 目录；
  两个端口由各自模块声明、bootstrap 交入。
- **AC-4**：system-operations 不再 import source-control 的 public；越 DAG offered 边只剩归 W5 的一条。
- **AC-5**：架构计数：
  - `legacy-service-implementations` 1 → 0；
  - `legacy-horizontal-files` 42 → 40；
  - `public-surface-deviations` 11 → 9；
  - `off-dag-offered-file-context-pairs` 2 → 1；
  - RFC-395 模块表归属账本删去 development-automation 与 integration 读 `cached_repos` 的两条（116 → 114）；
  - 未消费 public 符号、不可达生产文件与其余计数不升；
  - 对应 `max` 收紧到实测，精确清单随之改。
- **AC-6**：以下行为都有用例覆盖，新增 RFC-638 用例并登记：
  - webhook 仓库认领的四种结局；
  - 交付面的远端解析与易失回退，含按仓储身份记住的易失 URL；
  - webhook 查询不读易失 URL；
  - 封存闸门；
  - 账户推送凭据的四个端点；
  - 限流器按挂载构造；
  - 日志服务名不变。
- **AC-7**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因、如实记录。
