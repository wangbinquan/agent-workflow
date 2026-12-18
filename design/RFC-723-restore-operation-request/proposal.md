# RFC-723 恢复操作记录发起请求（RFC-294 W9-C2 第三步）

- **状态**：Draft（2026-12-18）。依据：只读 subagent 的 W9-C2 调研（HEAD `431af5226`，RFC-721 design §0 第 1 条的第 13 项）与本会话读码
  （`system-operations/domain/restoreOperation.ts` 的日志结构、`domain/backupOperation.ts` 的请求上下文、`application/backupOperations.ts` 的 `backupRequestContextOf`、
  `inbound/http/restoreRoutes.ts` 的命令上下文）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定
  （design §0），可推翻；本 RFC 不关闭或收缩任何既有能力（§4）。设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/plan.md) plan §4.6 的 W9-C2；RFC-715 design 记的 AC-17“物理恢复与诊断”缺口“请求 id 进操作记录”。

## 1. 背景

RFC-715 把恢复做成 system-operations 的一份持久操作：日志 `restore-operations/<op>/` 记阶段、步骤、持有者、新旧代次与结果，`restore status` 与 `GET /api/restore/pending`
从它投影。RFC-716 的备份尝试在回执里记了发起它的请求（`{ origin, requestId }`：HTTP 请求的 correlationId，或 CLI / 定时 / 启动等来源），恢复日志没有——一次恢复无法追回到发起它的请求，
RFC-715 把这一项记为 AC-17 的缺口、交给 W9-C2。

## 2. 目标

1. 恢复操作在被接受时记下发起它的请求：来源（HTTP 或 CLI）与请求 id（HTTP 请求的 correlationId；CLI 没有时为空）。
2. 备份与恢复经同一个函数从命令上下文得出请求上下文。
3. `restore status` 与 `GET /api/restore/pending` 显示它（API 视图加一个可选字段，既有字段不变）。

## 3. 非目标

- 每一次续做各记一次请求（续做沿用接受时的操作身份；需要时另议）；托管恢复 Job 的请求记录；任何安全相关的内容。

## 4. 能力影响清单

没有关闭或收缩任何既有能力。可观察的变化：

- 新接受的恢复操作，日志多一个 `request` 字段（没有时不写，旧日志照常读取、不改写）；
- `GET /api/restore/pending` 的视图多一个可选字段 `request`，`restore status` 多一行；
- **降级兼容**：日志结构是严格的，比本 RFC 旧的二进制读到一份带 `request`、仍未结束的恢复日志会拒绝它（RFC-717 的可选字段同理）。设计门实测并给出处理（降级用例与说明）。

## 5. 用户故事

- 作为排查一次失败恢复的运维：`restore status` 告诉我是哪次请求（或 CLI）发起的这次恢复，能对上请求日志。
- 作为 API 调用方：`/api/restore/pending` 的既有字段不变，多了一个可选的 `request`。

## 6. 验收标准

- **AC-1**：两个引擎上，经 HTTP 接受的恢复记 `{ origin: 'http', requestId: <命令上下文的 correlationId> }`，经 CLI 接受的记 CLI 来源；重复接受（同一操作续做）不改写。
- **AC-2**：没有 `request` 的旧日志照常读取、不被改写（结构与摘要不变）。
- **AC-3**：备份与恢复经同一个函数得出请求上下文（守卫）。
- **AC-4**：`restore status` 与 `GET /api/restore/pending` 显示它；视图既有字段逐字节不变。
- **AC-5**：降级行为有用例与说明（设计门定）。
