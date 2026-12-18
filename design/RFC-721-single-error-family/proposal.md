# RFC-721 错误单一家族，platform 的 http / errors 去业务词（RFC-294 W9-C2 第一步）

- **状态**：Done（2026-12-18，`d8d4038d3`，CI run 50372772712 全绿；同日 Draft、设计门之后 In Progress）。依据：只读 subagent 的 W9-C2 调研（HEAD `431af5226`），本会话读码复核（`platform/http/errorResponse.ts`、`platform/operations/invoke.ts`、
  `identity-access/domain/userAccessError.ts` 与两个路由映射器、`nextNodeRunStatus` 的两处调用点与三处按码识别的捕获点、`routeRegistry.ts` 的覆盖检查、`errorStatus.ts`）。
  用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：按授权记为已批准，取舍由本会话裁定（design §0），可推翻；
  本 RFC 不关闭或收缩任何既有能力（§4）。设计门与实现门由本会话派生的只读 subagent 执行，只审功能；设计门 2026-12-18 通过（无 blocking，应改已折入 design §0 / §1 / §3，记录见 design §6）；实现门同日通过（design §8），集中验证见 design §7。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/plan.md) plan §4.6 的 W9-C2；plan §3 S21 的“余项与 owner”。

## 1. 背景

W9-C2（2026-12-09 对账新增）收 RFC-662、RFC-663 design §3 的余项和 W9-C 范围里没有进退出门的“logger / metrics / audit 端口”，要求逐条裁定做或不做，退出门写成可判定规则。
S21（2026-12-18 完成）又把 `platform/http`、`platform/errors` 里五处业务词交给 W9-C2。今天的情形：

- **错误有两套实现**。`DomainError` 一族带传输无关的类别（RFC-662）；identity-access 的 `UserAccessError` 是普通 `Error` 加 `kind`，`platform/http/errorResponse.ts`
  按名字与 `kind` 鸭子识别它，`platform/operations/invoke.ts` 按 `kind` 识别，identity-access 的两个路由映射器再把它转成 `DomainError` 子类。RFC-294 的 AC-4 要求错误只有一份实现。
- **同一输入给出不同的码**（RFC-294 design §4.4 记为缺陷，review F7）。账号错误（例如任务启动时取提交身份发现账号没有邮箱）经 HTTP 答的是它自己的码，而在受保护 MR 的 webhook 启动里，
  启动守卫按 `instanceof DomainError` 判别，记成通用的 `launch-failed`。
- **platform 认识业务**：`errorResponse.ts` 特判共享状态机的“节点运行非法迁移”和 `UserAccessError`；`routeRegistry.ts` 的 `EXEMPT_MOUNTS` 列着任务的挂载路径；
  `platform/http/multipartLaunch.ts` 是只有 task-execution 用的任务启动表单解析与五个 `task-multipart-*` 错误码；`domainErrors.ts` 的 `staleConflictError` 列举八种资源，
  `SkillQuarantinedError` 是 resource-catalog 的错误。
- RFC-294 design §4.4 称 `toPublicError` / `PublicErrorDTO` 是“唯一的 public 映射”，生产代码里没有调用方。

## 2. 目标

1. **W9-C2 逐条裁定**（design §0 第 1 条）：14 项（含后来交来的两项）每项写明做或不做、理由与重开条件；做的分三步，本 RFC 是第一步。
2. **一个错误家族**：`UserAccessError` 成为 `DomainError`（类别即 `kind`）；节点运行的非法迁移由 task-execution 在调用共享状态机处转成 `ValidationError`（码与消息不变）；
   platform 的两处特判与 identity-access 的两个映射器删去。
3. **platform 的 http / errors 不含业务词**：上述五处交还 owner（task-execution、identity-access、resource-catalog、各调用方）。
4. 删去没有调用方的第二套映射（`toPublicError` / `PublicErrorDTO`），RFC-294 design §4.4 的措辞按代码改正。

## 3. 非目标

- W9-C2 的第二步（任务命令的余项带上下文）与第三步（恢复记录发起请求），各自另立 RFC。
- 裁定为不做的项（design §0 第 1 条）；任何错误码的改名；REST / MCP / WebSocket 的响应体与状态码的任何变化。
- 安全相关的任何内容。

## 4. 能力影响清单

没有关闭或收缩任何既有能力。可观察的变化只有一处，按 RFC-294 design §4.4（F7）改正：

- 受保护 MR 的 webhook 启动因账号错误失败时，启动守卫记录（`webhook_mr_launch_guards.error` 列）写账号错误自己的码（例如 `git-identity-email-missing`），不再写 `launch-failed`——与同一错误经 HTTP 答的码一致。该列今天没有生产读者；fire 行的结果仍是 `launch-failed`、消息不变；定时启动不受影响。其余按 `instanceof` 判别的位置逐个核过、不变（design §1）。

## 5. 用户故事

- 作为 API 调用方：每一种错误的状态码与响应体与改动前逐字节相同（REST 与 MCP）。
- 作为排查 webhook 启动失败的运维：受保护 MR 的启动守卫记录里写的是账号问题自己的码，和同一错误经 HTTP 得到的码一样，不再是笼统的 `launch-failed`。
- 作为开发者：错误只有一个家族；platform 的 http / errors 不出现任务、账号、技能这些业务名字。

## 6. 验收标准

- **AC-1**：REST 的状态与响应体、MCP 的输出在改动前后逐字节相同：RFC-662 的对拍集（16 个类别与全部子类）、`UserAccessError` 的四种 `kind` 与伪造的 `kind`、
  经真实迁移路径抛出的非法迁移、Drizzle 包裹的错误、未知错误；`declaredErrorCode` 对领域类别、四种 `kind`、外来状态与 `CrewStationApiError` 的结果不变。改动前在 HEAD 上跑绿。
- **AC-2**：`platform/http`、`platform/errors` 的代码字面量与声明名不含业务词表（RFC-719 守卫的扫描扩到这两个目录，带负对照与中性对照）。
- **AC-3**：`UserAccessError` 是 `DomainError`、类别等于 `kind`；`errorResponse.ts` 只剩领域错误一支与内部错误兜底；identity-access 的两个映射器删去。
- **AC-4**：`EXEMPT_MOUNTS` 只有 `*` 与 `/api/mcp`；task-execution 带理由声明自己的精确路径中间件挂载；未声明的 `/api/` 精确路径 ALL 挂载仍让启动失败。
- **AC-5**：HTTP 之外的判别变化恰好是 design §1 列出的启动守卫两处写（webhook 一层与启动一层各有用例，两个引擎）；其余按 `instanceof` 判别的位置不变。
- **AC-6**：W9-C2 的逐条裁定（做 / 不做、理由、重开条件）记入 RFC-294 plan §4.6。
