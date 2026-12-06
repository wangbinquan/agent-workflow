# RFC-662 错误去 HTTP 状态：DomainError 带传输无关的类别，HTTP 状态由入站适配器的唯一映射表给出（RFC-294 W9-C 第一步）

- **状态**：Draft（2026-12-06）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，
  取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §4.6 W9-C（2026-12-04 写成结构规则的退出门前三条）；
  顺序见 plan §5 的 2026-12-06 补充（RFC-660 之后先做 W9-C）。W9-C 的另一半——`CommandContext` 由入站适配器创建、写进 task / node 的事件与日志——另立 RFC。

## 1. 背景（HEAD `b5a9113ee` 实测）

- `platform/errors/domainErrors.ts` 取 Hono 的 `ContentfulStatusCode` 类型，`DomainError` 带 HTTP 状态码（第三个构造参数，默认 400）；同一文件还放着 Hono 的
  `errorHandler`。domain / application 由此经 platform 间接依赖 Hono，分层门只看直接 import，看不到。
- `new DomainError(` 163 处全部显式传了状态：400 ×17、409 ×36、410 ×19、413 ×6、415 ×2、416 ×2、422 ×1、429 ×1、500 ×62、502 ×4、503 ×4、504 ×1，另 8 处经变量或条件
  （转交另一个错误的 `status`、CrewStation 工作区助手协议的 `status`、统计读 worker 事件的 `status`、定价路由按码二选一）。状态固定的子类（`ValidationError`、`ConflictError`、
  `NotFoundError`、`ForbiddenError`、`UnauthorizedError`、`GoneError` 等）在约 2,160 处构造，另有约 20 个模块内子类。
- HTTP 状态的映射有两份：`DomainError.status` 直出，以及 `errorHandler` 里给 identity-access 的 `UserAccessError` 用的 `kind → status` 表（identity-access 为了不带 HTTP 类型
  自己用了 kind）。`IllegalNodeRunTransition` 在处理器里写死 422。
- 读 `status` 的业务代码：`workspace-insight` 的结构 diff 两处判 `status === 410`；转交 `status` 的 8 处；MCP 工具描述从 `new ConflictError(…).status` 取状态（`platform/mcp/tools.ts:703`）。
- REST 与 MCP 走同一个处理器：MCP 工具经 bound operation invoker 调操作，失败由同一个 `errorHandler` 渲染（`platform/operations/boundOperationInvoker.ts:174`）。
- RFC-294 W0-R 已有一套传输无关的类别 `AppErrorCategory`（7 个，`platform/errors/publicError.ts`），操作目录的 `publicErrors` 允许清单在用。

## 2. 目标

- **G1**：`DomainError` 带必填的 `category`（传输无关的错误类别），不再带 `status`；`platform/errors` 不 import `hono`。类别沿用并扩展 W0-R 的 `AppErrorCategory`（一份词汇），
  覆盖今天用到的每个状态。
- **G2**：HTTP 状态只由一张表给出——`platform/http` 里的 `HTTP_STATUS_BY_CATEGORY`（Hono `errorHandler` 随之迁到入站侧）；`UserAccessError` 与 `IllegalNodeRunTransition` 也经这张表，
  `src/` 里不再有第二张类别 / kind → 状态表。
- **G3**：跨进程边界：CrewStation 工作区助手协议的线上 `status` 字段不变（助手与控制面可能版本不同），由协议适配器在边界两头换算；统计读 worker（同进程 worker）的事件改带类别。
- **G4**：REST 与 MCP 对外的错误 JSON 与状态码逐个不变：从 HEAD 源码冻结每个错误码的状态集合作预言，切换后逐码比对。
- **G5**：读 `status` 的业务代码改读类别。

## 3. 非目标

- `CommandContext` / operation、correlation、causation id 贯穿 task / node 事件与日志（W9-C 另一半，另立）。
- 改任何错误码、消息或 details；改 CrewStation 助手的线上格式；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无能力收缩。线上行为只有一处声明的差异：CrewStation 助手回报了一个不在映射表里的状态（本仓任何版本都不产生）时，控制面按状态段落到兜底类别
（4xx → 请求无效、5xx → 内部错误），对外状态随之为 400 / 500，而不是原样转出。

## 5. 用户可见变化

无。

## 6. 验收标准

- **AC-1**：`platform/errors` 不 import `hono`，`DomainError` 没有 `status` 成员——各有会红的负对照。
- **AC-2**：`src/` 只有一张类别 → HTTP 状态表；再加一张（或在入站之外按类别 / kind 写状态）门会红。
- **AC-3**：HEAD 冻结的“错误码 → 状态集合”预言（从 HEAD 源码的字面量与子类提取，不由新表生成）与切换后逐码相等；改一处类别门会红。
- **AC-4**：CrewStation 助手协议对每个类别往返不变，兜底一条钉住；统计读 worker 的错误状态与切换前相同。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿；环境性红格逐格归因。
