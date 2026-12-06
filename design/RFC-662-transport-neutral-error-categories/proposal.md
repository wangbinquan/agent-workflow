# RFC-662 错误去 HTTP 状态：DomainError 带传输无关的类别，HTTP 状态由入站适配器的唯一映射表给出（RFC-294 W9-C 第一步）

- **状态**：Done（2026-12-06，`87dc4fc49`）。exact SHA 的主 CI run 47666529548 第 2 次尝试全绿：第 1 次迁移分片 2/8 的 `rfc395-v2-integration-restart` 超时（35.8 s，即 `docs/audit-backlog.md` 登记的环境性红格；本提交只改一个用例文件与文档），只重跑该作业；实现提交 `7c0637ebe` 的 run 47665244981 红一格为本 RFC 引起，已在本提交修复（design §8）。
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §4.6 W9-C（2026-12-04 写成结构规则的退出门前三条）；
  顺序见 plan §5 的 2026-12-06 补充（RFC-660 之后先做 W9-C）。W9-C 的另一半——`CommandContext` 由入站适配器创建、写进 task / node 的事件与日志——另立 RFC。

## 1. 背景（HEAD `b5a9113ee` 实测，`45a816527` 上计数不变）

- `platform/errors/domainErrors.ts` 取 Hono 的 `ContentfulStatusCode` 类型，`DomainError` 带 HTTP 状态码（第三个构造参数，默认 400）；同一文件还放着 Hono 的
  `errorHandler`。domain / application 由此经 platform 间接依赖 Hono，分层门只看直接 import，看不到。
- `new DomainError(` 163 处全部显式传了状态：400 ×17、409 ×36、410 ×19、413 ×6、415 ×2、416 ×2、422 ×1、429 ×1、500 ×62、502 ×4、503 ×4、504 ×1，另 8 处经变量或条件
  ——真正转交另一个 `DomainError` 的只有 3 处（`repositoryMirrors.ts:44`、`workspaceMaterializer.ts:514`、`launchUploads.ts:68`），其余是格式边界（CrewStation 工作区助手的线上
  `status`、**持久化的仓库准备回执**、统计读 worker 事件、CrewStation 事件端口结果）与定价路由的条件二选一。`DomainError` 一族共 32 个类（`platform/errors` 内 8 个、其余 24 个），
  子类在 2,311 处构造（`ValidationError` 981、`ConflictError` 612、`NotFoundError` 472、`TaskExecutionError` 99 …）。
- HTTP 状态的映射有两份：`DomainError.status` 直出，以及 `errorHandler` 里给 identity-access 的 `UserAccessError` 用的 `kind → status` 表（identity-access 为了不带 HTTP 类型
  自己用了 kind）。`IllegalNodeRunTransition` 在处理器里写死 422。
- 读 `status` 的业务代码：`workspace-insight` 的结构 diff 两处判 `status === 410`；上面的转交与边界；`platform/operations/invoke.ts:22-52` 的 `declaredErrorCode`（结构化读
  `status`、typecheck 看不到，决定操作目录 `publicErrors` 的判定，REST、MCP 与 CLI 都经过它）；`gitRepository.ts:1163-1170` 把内层错误的 `status` 写进外层 500 的
  `details.cause`（属线上 JSON）；`fileRepositoryPreparationEffects.ts:85-99` 把 `status` 写进准备日志的 `diagnostics_json`（持久化）。MCP 工具描述里的「409」是字面量，
  由 `tests/rfc329-mcp-dead-paths.test.ts:180` 以 `new ConflictError(…).status` 钉住。
- REST 与 MCP 走同一个处理器：MCP 工具经 bound operation invoker 调操作，失败由同一个 `errorHandler` 渲染（`platform/operations/boundOperationInvoker.ts:174`）。
- RFC-294 W0-R 已有一套传输无关的类别 `AppErrorCategory`（7 个，`platform/errors/publicError.ts`），操作目录的 `publicErrors` 允许清单在用。

## 2. 目标

- **G1**：`DomainError` 带必填的 `category`（传输无关的错误类别），不再带 `status`；`platform/errors` 不 import `hono`。类别沿用并扩展 W0-R 的 `AppErrorCategory`（一份词汇），
  覆盖今天用到的每个状态。
- **G2**：HTTP 状态只由一张表给出——`platform/http` 里的 `HTTP_STATUS_BY_CATEGORY`（Hono `errorHandler` 随之迁到入站侧）；`UserAccessError` 与 `IllegalNodeRunTransition` 也经这张表，
  `src/` 里不再有第二张类别 / kind → 状态表。
- **G3**：跨边界的格式不变：CrewStation 工作区助手协议的线上 `status`（助手与控制面可能版本不同）、**持久化的仓库准备回执**（`workspaceReceiptSchema` 要求 `status`，
  升级中的准备与 `git revert` 回滚都会读到另一版本写的行）、`working-branch-attach-cleanup-incomplete` 的 `details.cause.status`——写入用 `httpStatusOf`、读出用由唯一的表派生的
  `categoryOfHttpStatus`。不跨版本的改带类别：统计读 worker（同二进制同进程）的事件、`CrewStationEventError`（不是协议）与 integration 的两个端口类型（不落库）。
- **G4**：REST 与 MCP 对外的错误 JSON 与状态码逐个不变：从 HEAD 源码冻结每个错误码的状态集合作预言，切换后逐码比对。
- **G5**：读 `status` 的业务代码改读类别（design §0 第 5 条列全；typecheck 只列得出带类型的读者，结构化读者与用例里的运行时断言另列）；`declaredErrorCode` 改按类别查表，
  逐个等于 HEAD 按状态的结果。

## 3. 非目标

- `CommandContext` / operation、correlation、causation id 贯穿 task / node 事件与日志（W9-C 另一半，另立）。
- 改任何错误码、消息或 details；改 CrewStation 助手的线上格式；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。线上行为只有一处声明的差异：CrewStation 助手回报了一个不在映射表里的状态时，控制面按状态段落到兜底类别（4xx → 请求无效、5xx → 内部错误），
对外状态随之为 400 / 500，而不是原样转出——本仓 HEAD 与 v0.18.18、v0.19.0、v0.20.1 产生的状态全集相同且都在表里，所以实际不会发生。准备回执与 500 details 的 `status`
字段原样保留，无落库格式变化。另一处只涉诊断：自动升级把核验失败的错误展开成会话记录的 `detail`（自由形状、无人回读其字段），遇到 `DomainError` 时其中的 `status` 变为 `category`。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`platform/errors` 不 import `hono`，`DomainError` 没有 `status` 成员——各有会红的负对照。
- **AC-2**：`src/` 只有一张类别 → HTTP 状态表（`platform/http/errorStatus.ts`）。“表”的判据：键是类别（或 identity-access 的 kind）、值是 100～599 字面量的对象；
  `switch` 类别 / kind 返回状态字面量；按类别的条件表达式。`categoryOfHttpStatus` 由这张表派生、不另写反查；`httpStatusOf` / `categoryOfHttpStatus` / `errorHandler` 的读者是精确清单。
  入站适配器自有的结果词汇（如 `webhookIngressRoutes.ts:86-99` 按 `outcome.kind` 回 404 / 429 / 413）不在此列。再加一张表门会红。
- **AC-3**：HEAD 冻结的“错误码 → {状态: 构造点数}”预言（多重集；从 HEAD 源码的字面量与子类提取，不由新表生成）与切换后逐码相等；非字面量码按“类名 | 码表达式文本”登记、
  转交站点同样按键计数，都不用文件:行号。改任一构造点的类别门会红（含同码多状态里少数的那一处）。生命周期：后继 RFC 增删既有码的构造点或删码时同一提交更新计数，新码不比对。
- **AC-4**：CrewStation 助手协议与持久化准备回执对每个类别往返不变，兜底一条钉住；统计读 worker 的错误状态与切换前相同；`declaredErrorCode` 对 16 个类别的结果与 HEAD 逐个相同。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
