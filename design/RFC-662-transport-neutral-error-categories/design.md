# RFC-662 技术设计：错误去 HTTP 状态

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `45a816527`（与 `b5a9113ee` 计数相同）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；按设计门修订）

1. **类别词汇**：一份 `AppErrorCategory`，放在新文件 `platform/errors/errorCategory.ts`（`publicError.ts` 与 `domainErrors.ts` 都取它，`domainErrors` 以 `export type` 转出；
   设计门的模拟把它留在 `publicError.ts` 并放宽了 RFC-371 的允许表，实现时按本条移出，允许表改认 `errorCategory`）。
   放在 `publicError.ts` 会让写出类别类型的模块多一条 `@/platform/errors/publicError` 依赖，碰闭集依赖守卫（实测 `rfc371-v2-observation-boundaries`），RFC-377 的叶子锁也按名
   禁止它。16 个类别：`invalid-request`（400）、`unauthenticated`（401）、`forbidden`（403）、`not-found`（404）、`conflict`（409）、`stale`（409）、`gone`（410）、
   `payload-too-large`（413）、`unsupported-media-type`（415）、`range-not-satisfiable`（416）、`validation`（422）、`rate-limited`（429）、`internal`（500）、`upstream-failed`（502）、
   `unavailable`（503）、`upstream-timeout`（504）。HEAD 与 v0.18.18、v0.19.0、v0.20.1 的状态全集都是这 15 个状态，全部覆盖；类别 → 状态可多对一。扩展不改 `toPublicError`
   与操作目录（它们按码）。`stale` 本 RFC 不启用：`staleConflictError` 仍返回 `ConflictError`（类别 `conflict`），否则未声明 `resource-operation-stale` 的操作
   （如 `RESOURCE_ACL_PUBLIC_ERRORS`，`catalogOperationDescriptors.ts:342-348`）会把 409 变成 500。
2. **`DomainError`**：构造参数改为 `(code, message, category, details?)`，`category` 必填、无默认；去掉 `status` 成员。状态固定的子类只改 `super(…)` 的第三个实参，调用方签名不变。
3. **映射表与处理器**：表与两个查找函数放在只有类型导入的叶子 `platform/http/errorStatus.ts`——`HTTP_STATUS_BY_CATEGORY`（`satisfies Record<AppErrorCategory, ContentfulStatusCode>`）、
   `httpStatusOf(category | error)`、由同一张表派生的 `categoryOfHttpStatus(status)`（每个状态取一个规范类别，不在表里的按段兜底：4xx → `invalid-request`、其余 → `internal`）。
   Hono `errorHandler` 单独放 `platform/http/errorResponse.ts`（从 `platform/errors/domainErrors.ts` 迁来；`server.ts`、`boundOperationInvoker.ts` 与用例改取）。拆成两个文件，是因为
   `source-control/infrastructure/local/gitRepository.ts` 受 RFC-377 叶子锁（`tests/rfc377-util-git-leaf-lock.test.ts:33-44`），要保留 `details.cause.status` 只能取一个不加载
   任何东西的叶子；该锁的 `BASE_PRIMITIVES` 加 `@/platform/http/errorStatus`。`UserAccessError` 的 kind 是类别的子集，经同一张表，保留它的四类显式允许清单（伪造的 kind 仍是
   500 `internal-error`）；`IllegalNodeRunTransition` 记为 `validation`；`diagnosticTextOf` 留在 `platform/errors`。`platform/operations` → `platform/http` 在 HEAD 已允许。
4. **跨边界与转交**：
   - 3 处真转交（`repositoryMirrors.ts:44`、`workspaceMaterializer.ts:514`、`launchUploads.ts:68`）改转 `category`；定价路由（`pricingRoutes.ts:70`）改为类别二选一；
   - CrewStation 工作区助手协议（`platform/crewstation/workspaceProtocol.ts:143-187`）：线上仍是 `status`，写出用 `httpStatusOf`、读入用 `categoryOfHttpStatus`；
   - **持久化的仓库准备回执**（`fileRepositoryPreparationEffects.ts:85-99` 写进 `repository_preparations.diagnostics_json`，`workspaceMaterializer.ts:1247-1262` 的
     `workspaceReceiptSchema` 要求 `status`，`repositoryPreparationBridge.ts:315-325` 与 `restoreScratch`（`:165-170`）读回）：落库字段保持 `status`，写入用 `httpStatusOf`、
     读出用 `categoryOfHttpStatus`，带往返用例——否则升级中的准备或 `git revert` 之后，另一版本写的行 zod 解析失败，调用方拿到 500 而不是原来的拒绝；
   - `gitRepository.ts:1163-1170` 的 `working-branch-attach-cleanup-incomplete` 把内层错误的状态放进 500 的 `details.cause.status`：保持数字（`httpStatusOf`）；
   - `CrewStationEventError`（`integration/infrastructure/crewstation/eventContract.ts`）不是协议：直接带类别（`'invalid-request' | 'unauthenticated' | 'payload-too-large' |
'validation'`），8 个构造点、`eventContract.ts:422,427,428` 的读者、`crewStationEventIngress.ts:102` 与端口类型 `CrewStationEventRoute` / `CrewStationRecordOutcome`
     （`application/ports/crewStationEventInbox.ts:40,62`，`status: 400 | 422` → `category: 'invalid-request' | 'validation'`，不落库）一起改；
   - 统计读 worker（`statisticsReadSupervisor.ts:121`、`statisticsReadWorkerHandler.ts:135`）事件改带 `category`：同二进制同进程，协议版本不升；RFC-371 的允许表随之加
     `errorCategory`。
5. **读者**（typecheck 只列得出带类型的读者）：
   - 改读类别：`workspace-insight/application/structuralDiff/taskStructuralDiff.ts:484,584`（`category === 'gone'`）及上面第 4 条各处；
   - **`platform/operations/invoke.ts:22-52` 的 `declaredErrorCode`**：它以结构化方式读 `status`，typecheck 看不到（HEAD 的 `invoke.ts` 对新 `DomainError` 照样 0 错编译）。
     改为 `instanceof DomainError` 时按类别查表：`forbidden → forbidden`、`not-found → not-found`、`conflict` / `stale` / `gone → conflict`、`validation → validation-failed`、
     `unavailable → unavailable`、其余 → `internal-error`——逐个等于 HEAD 按状态的结果（HEAD 的 412 分支对 `DomainError` 不可达）；`UserAccessError` 的 kind 走同一张表。
     漏改的后果：每个 `DomainError` 都被判成 `internal-error`，只声明 `['validation-failed', 'internal-error']` 的操作（`system-operations/application/operationDescriptors.ts:169`）
     抛冲突时由今天的 500 变成 409。
     不是 `DomainError`、但带远端调用 HTTP 状态的外来错误（出站客户端的 `CrewStationApiError`、带 `status` 的普通错误）保持 RFC-662 之前按状态的判定（`foreignStatusCode`，
     与 HEAD 的状态分支逐字相同；它读外来错误自己的状态，不是类别表）——否则它们从“声明的错误”变成 `OperationContractViolation`，REST / MCP 仍是 500，但 CLI 与恢复路由
     打出的消息会变（实现门第 1 条）。
   - MCP：`tests/rfc329-mcp-dead-paths.test.ts:180` 的 `new ConflictError(…).status` 改为 `httpStatusOf(new ConflictError(…))`（`platform/mcp/tools.ts:703` 只是注释）。
   - `system-operations` 的 `autoUpgrade.ts` 以结构化方式读错误字段：`describeFailure` 的 `category` 是 RFC-626 的迁移失败类别（另一套词汇），对 `DomainError` 不读，
     失败说明的文字与 HEAD 相同（守卫以源码断言钉住）；`describeError` 把错误自身字段展开成升级会话 `verify-failed` 记录的 `detail`（`unknown`，只作诊断、无人回读字段），
     遇到 `DomainError` 时其中的 `status` 变为 `category`——声明的差异（proposal §4），不为它把 HTTP 状态带进 system-operations 的 application 层。
6. **预言**：一次性提取脚本 `tests/architecture/errorCategoryCensus.ts` 在 HEAD 上以“状态模式”生成 `tests/fixtures/rfc662-error-code-status-oracle.json`：错误码 →
   {状态: 构造点数}（多重集；集合语义下 20 个同码多状态的码里改一处可能不变红——实测把 `task-not-found` 的 56 个 404 之一改成 409，集合仍是 {404, 409}）；非字面量码按
   “类名 | 码表达式文本”登记（解析常量后 41 个键，搬文件不变），8 处状态转交按 6 个键计数；条件表达式（`TaskExecutionError`、定价路由）由提取器判定两支。守卫在切换后的源码上
   以“类别模式”提取、经映射表换成状态，与预言逐键相等。预言不由新表生成（同 RFC-398 的预言纪律）。生命周期：后继 RFC 增删既有码的构造点或删码时同一提交更新计数；新码不比对。

## 1. 改动（设计门模拟实测，222 个文件）

- 生产：64 个已有 `src` 文件 + 2 个新文件（`platform/http/errorStatus.ts`、`errorResponse.ts`）+ `platform/errors/errorCategory.ts`；取 Hono 状态类型的文件由 3 个
  （`domainErrors.ts`、`workspaceProtocol.ts`、`workspaceMaterializer.ts`）变为 1 个（`errorStatus.ts`）。
- 删掉 `status` 后 typecheck 283 处（src 188 / 57 个文件，用例 95 / 74 个文件；其中 43 个用例文件只是 `errorHandler` 的导入）；另约 69 个用例文件只在运行时红
  （`rejects.toMatchObject({ status: 409 })`、`(e as { status?: number }).status`、RFC-401 四个错误矩阵的结构化投影等）。不能机械替换：`McpCallError`、`CrewStationApiError`、
  `OperationResult` 桩保留 `status`。
- CI 专属：`scripts/ci/rfc359-p0-mutations-core.ts:326,337,505,521` 的正则匹配 Bun 打印的错误对象（`status: 409,` → ` category: "conflict",`）与
  `tests/rfc359-w14-p0-mutation-verdict.test.ts` 的转录样本同批改；只在 PostgreSQL 门的 P0 变异步骤里跑。
- 钉旧位置 / 旧形状的守卫与账本：`tests/helpers/rfc624MigrationReferenceRules.ts:238-259`、`tests/rfc377-util-git-leaf-lock.test.ts`、
  `tests/architecture/rfc371-v2-observation-boundaries.test.ts:81-100`、`tests/rfc344-operation-catalog.test.ts:660-690`（412 用例改为遍历 16 个类别）、
  `architecture/commons-manifest.json:538`、`architecture/commons-debt.json:784-785`、`architecture/guard-manifest.json` 里被改守卫的行数、`tests/contracts/README.md:87`、
  `packages/frontend/src/api/client.ts:253`（注释）。

## 2. 测试策略

新增 `tests/rfc662-transport-neutral-error-categories-boundary.test.ts`（文件名须匹配 `tests/architecture/census.ts:499-500` 的 `GUARD_FILE_NAME_PATTERN`；它枚举文件，声明语料
下限 3,500，登记 guard-manifest）：

- `platform/errors/**` 不取 `hono`；`DomainError` 无 `status`（类型断言，`tsgo` 下生效）；
- 唯一映射表（proposal AC-2 的判据：对象、`switch`、条件表达式三种写法各有负对照），`categoryOfHttpStatus` 由表派生，三个函数的读者是精确清单；
- 预言逐键比对（负对照：单一状态码的一处、多状态码里少数的一处、`task-not-found` 56 处之一、表的一个值、`TaskExecutionError` 的条件、`CrewStationEventError` 的一处、
  转交站点换成字面量）；
- `declaredErrorCode` 的 16 类别表；CrewStation 助手协议与持久化准备回执对每个类别往返、兜底钉住；统计读 worker 的错误状态；`UserAccessError` 的四类清单（伪造 kind 仍 500）；
- 线上对拍（设计门实测 53 例零差异）：每个类别的 `DomainError`、每个子类、`UserAccessError` 四类与伪造一类、`IllegalNodeRunTransition`、一层与两层 `DrizzleQueryError` 包裹、
  未知错误——REST 状态与 body、MCP `McpCallError` 的状态 / 码 / 消息、bound invoker 的 body 与 HEAD 逐字段相同。
- 既有路由用例（断言状态码与错误码的约两百个文件）在 CI 上全量跑；P0 变异以 exact SHA 的 PostgreSQL 门为准。

## 3. 偏离与余项

- **偏离（按类别映射，不按码）**：同码多状态实测 20 个字面量码（145 个构造点，23 个在少数状态上）+ 定价路由的动态码（404 | 409），按码建表不可行。RFC-294 design §4.4 本身
  就按类别（`toPublicError` / `PublicErrorDTO` 的 `category`）映射；plan §4.6 退出门第二条的措辞同步改为“按错误类别映射”。
- **余项**：W9-C 的 `CommandContext` 一半另立；`UserAccessError` 并入 `DomainError` 一族不在本 RFC；`stale` 类别的启用另议（第 1 条）。

## 4. RFC-294 演进

- **本步承担**：W9-C 退出门前三条（`platform/errors` 不取 Hono、`DomainError` 无状态、映射表一份、REST / MCP 线上不变）。
- **留下**：W9-C 第四条（`CommandContext` 贯穿）。

## 5. 设计门记录

派生只读 subagent（只审功能）在临时副本（HEAD `45a816527`）整批模拟 222 个文件，线上 53 例零差异；tsgo 0 错，214 个改动的 TS 文件 eslint / prettier 无告警，143 个改动的用例文件
1,655 例过；架构目录 1,505 例过，RFC-653 的扫描与基线相同（601 / 162 / 67 / 25 / 0）；守卫 15 种突变全部变红。

- **阻断（已改，第 4、5 条）**：B1 仓库准备回执是持久化格式，不是内存里的转交；B2 `declaredErrorCode` 以结构化方式读 `status`，typecheck 看不到。
- **应修（全部采纳）**：S1 `details.cause.status` 与叶子锁 → 表放叶子 `errorStatus.ts`；S2 `CrewStationEventError` 直接带类别；S3 用例与 CI 的波及面（§1）；S4 预言改多重集与表达式
  文本键；S5 守卫文件名与语料下限；S6 词汇放 `errorCategory.ts`；S7 本 RFC 不启用 `stale`；S8 表的判据与读者清单；S9 MCP 的钉子在用例里；S10 迁处理器波及的文件（§1）。
- **小项（采纳）**：背景计数、只有 3 处真转交、`autoUpgrade.ts` 的结构化读者（第 5 条末项）、保留 `UserAccessError` 四类清单、统计 worker 协议不升版本、引用的 HEAD、偏离的依据。
- 设计门的模拟里另有两处与本 RFC 无关的红：`rfc321` 需要真实 git 历史（导出的副本没有），`rfc502` 两例是 `45a816527` 上 RFC-660 的漏改（已在 `7e61b562f` 修复）。

## 6. 集中验证（2026-12-06）

- **候选**：设计门模拟补丁原样应用到 HEAD `f76e7c174`（RFC-661 之后，干净应用），再加本会话的改动：词汇移入 `platform/errors/errorCategory.ts`（模拟留在 `publicError.ts`），
  `domainErrors` 不转出类型（只一条取用路径）；`autoUpgrade.ts` 的失败说明对 `DomainError` 不读类别（守卫钉住）；以及下面集中验证查出的三处。
- **静态**：tsgo 0 错，227 个改动路径 eslint `--max-warnings 0`、prettier 无告警；`bun run depcheck` 通过（4,887 个模块，0 条违规）。
- **SQLite**：选出 992 个用例文件 9,316 例过、7 例红，逐一归因：
  - `rfc349-provider-cutover` 1 例——RFC-661 把 `platform/http` 认作传输目录，迁来的处理器为拆 Drizzle 包裹直接取 `drizzle-orm`：两个 RFC 的交互，设计门在 RFC-661 之前模拟、看不到。
    新增 `platform/persistence/queryErrorCause.ts` 的 `unwrapQueryError`，处理器经它拆包，传输适配器不再认识查询构造器；
  - `rfc575` 2 例——`domainErrors` 的依赖由 `./publicError` 变为 `./errorCategory`、多出类型转出：钉住的依赖改指新文件，去掉转出（见上）；
  - 本 RFC 守卫 AC-1 的 `platform/errors` 文件数 2 → 3（多了 `errorCategory.ts`）；
  - `module-contract-workspace-insight.test.ts:145` 以变量断言 `rejects.toMatchObject({ code, status })`——typecheck 看不到、模拟的字面量检索也漏掉的运行时读者，改为类别；
    同形检索另找到两处（`rfc370-v3-task-quota-wait`、`rfc396-limitation-review-mcp`），断言的是保留 `status` 的 `CrewStationApiError` / `McpCallError`，不改；
  - `rfc167-dynamic-workflow-engine` 1 例为既有时序余量。
    修复后：上述用例单跑全过，`tests/architecture/` 与读 guard-manifest 的用例 1,607 例过。
- **PostgreSQL 17.12 + SQLite**（一次性 tmpfs 容器，已删）：仓库准备的 scratch 效果、延后准备、仓库组、本 RFC 守卫、`rfc311` 性能守卫、操作目录与两个错误矩阵，8 个文件 179 例全过。
- P0 变异的正则与转录只在 CI 的 PostgreSQL 门里跑，以 exact SHA 的该步骤为准。

## 7. 实现门记录（2026-12-06）

另起的派生只读 subagent（只审功能）：**通过，带一条应修**，无阻断。它在 HEAD 与候选两份副本里跑同一个探针，326 次比对（16 个类别的 `DomainError` 带 / 不带 / 空 details，
32 个类含 `TaskExecutionError` 的两支与 `CrewStationEventError` 的四个类别，`UserAccessError` 四类与六个伪造 kind，`IllegalNodeRunTransition`，一层与两层 `DrizzleQueryError`
包裹，未知错误），REST 与 bound invoker 两条路径的状态与 body 全部逐字节相同；以 HEAD 的 `src` 重跑提取器得到的预言与入库文件完全相同（1,140 个码、41 个动态键、6 个转交键）；
19 种突变 18 种变红；读了全部 756 行改动的用例断言，没有被削弱的。

- **应修（采纳，§0 第 5 条）**：`declaredErrorCode` 原来对任何带数字 `status` 的对象都按状态判定，候选只认 `DomainError` 与四类 kind，外来错误（`CrewStationApiError` 404 / 412 / 503
  等）由“声明的错误”变成 `OperationContractViolation`——线上不变，但日志、CLI 打出的消息与恢复路由的 body 会变。改为外来错误保持 HEAD 的状态判定，守卫加用例钉住（403 / 404 / 409 /
  410 / 412 / 422 / 503 与 400 / 500 两个兜底）。
- **小项**：2 守卫的线上对拍只有一层 Drizzle 包裹 → 加两层包裹与“包着普通错误”两例（采纳；模块子类与 `McpCallError` 由探针实测相同，不另加）；3 定价路由的条件以 `error.code`
  判定、提取器只能按两支计数，交换两支时本守卫不红，由 `rfc630-observation-http.test.ts` 钉住（记为余项）。
- **另**：伪造的 `UserAccessError` 若 kind 是对象的内建键（`toString`、`constructor` 等），HEAD 会因 `kind in USER_ACCESS_STATUS` 命中继承键而答 HTTP 200 带错误 body，候选答 500
  `internal-error`——类型化的类走不到这里，属顺带修正，不另立项。
- **复验**：守卫 17 例、操作目录与托管控制面等 3 个文件 54 例过；tsgo 0 错。

## 8. CI 记录

- **exact SHA `7c0637ebe`（run 47665244981）红一格，为本 RFC 引起**：`Backend tests (shard 1/4)` 里 `tests/rfc370-task-resume-presence.test.ts` 7 例——它对恢复路径抛出的
  `DomainError` 以多行条件表达式期望 `status: present ? 409 : 410`，typecheck 看不到，设计门与本会话的文本检索（字面量、简写、变量）都漏了这种写法；它只经辅助函数触达改动的代码，
  本地选集也没选到。三处改为类别（409 → `conflict`、410 → `gone`），单跑 8 例过。其余三个后端分片、迁移分片与 PostgreSQL 门全绿，所以这是全量里唯一的漏网。
- **教训**：改的是一个被广泛读取的运行时形状（错误对象的字段）时，本地按 import 与路径的选集不够，应在推送前跑全量后端用例。
- **修复提交**的 exact SHA 与 run 见 STATE。
