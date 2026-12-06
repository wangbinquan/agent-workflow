# RFC-662 技术设计：错误去 HTTP 状态

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `b5a9113ee`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；待设计门按模拟修订）

1. **类别词汇**：沿用 `platform/errors/publicError.ts` 的 `AppErrorCategory`（W0-R，已被操作目录使用），扩成能还原今天每个状态的一份词汇。拟增：
   `invalid-request`（400）、`unauthenticated`（401）、`gone`（410）、`payload-too-large`（413）、`unsupported-media-type`（415）、`range-not-satisfiable`（416）、
   `rate-limited`（429）、`upstream-failed`（502）、`upstream-timeout`（504）；既有 `validation`（422）、`forbidden`（403）、`not-found`（404）、`conflict`（409）、
   `stale`（409，`staleConflictError` 用）、`internal`（500）、`unavailable`（503）。类别 → 状态可多对一，不要求可逆。
2. **`DomainError`**：构造参数改为 `(code, message, category, details?)`，`category` 必填、无默认；去掉 `status` 成员。状态固定的子类只改 `super(…)` 的第三个实参，
   调用方签名不变（约 2,160 处不动）。
3. **映射表与处理器**：新文件 `platform/http/errorResponse.ts`——`HTTP_STATUS_BY_CATEGORY`（`satisfies Record<AppErrorCategory, ContentfulStatusCode>`）、`httpStatusOf(error)`、
   Hono `errorHandler`（从 `platform/errors/domainErrors.ts` 迁来，`server.ts` 与 `boundOperationInvoker.ts` 改取新位置）。`UserAccessError.kind` 是类别的子集，经同一张表；
   `IllegalNodeRunTransition` 记为 `validation`。`diagnosticTextOf` 留在 `platform/errors`。
4. **转交与跨进程**：
   - 8 处非字面量：转交另一个 `DomainError` 的改转 `category`；定价路由的二选一改为类别二选一；
   - CrewStation 工作区助手协议（`platform/crewstation/workspaceProtocol.ts:143-187`）：线上仍是 `status`；写出时用 `httpStatusOf`，读入时按协议适配器里的反查
     （每个状态取一个规范类别，状态不在表里按段兜底，proposal §4 声明的差异）；`integration/infrastructure/crewstation/eventContract.ts` 的 `CrewStationEventError` 同理；
   - 统计读 worker（`run-observability/infrastructure/statistics/readWorker/`）事件改带 `category`（同进程、同版本）。
5. **读者**：`workspace-insight/application/structuralDiff/taskStructuralDiff.ts:484,584` 改判 `category === 'gone'`；MCP 工具描述（`platform/mcp/tools.ts:703`）改用
   `HTTP_STATUS_BY_CATEGORY.conflict`；其余读 `.status` 的由 typecheck 列全。
6. **预言**：一次性提取脚本从 HEAD 源码（`new DomainError(` 的字面量状态 + 子类的固定状态）生成 `tests/fixtures/rfc662-error-code-status-oracle.json`（错误码 → 状态集合；
   非字面量的码按站点登记），入库；守卫在切换后的源码上提取（错误码 → 类别）、经映射表换成状态，与预言逐码相等。预言不由新表生成（同 RFC-398 的预言纪律）。

## 1. 改动

由设计门按模拟列全：`platform/errors`、新文件 `platform/http/errorResponse.ts`、163 处 `new DomainError(` 与约 20 个子类定义、8 处转交、读者、CrewStation 协议、
统计读 worker、`server.ts` / `boundOperationInvoker.ts` 的导入、构造或读 `DomainError.status` 的用例（13 个用例文件带状态构造）。

## 2. 测试策略

新增 `tests/rfc662-transport-neutral-error-categories.test.ts`（登记 guard-manifest）：

- `platform/errors/**` 不 import `hono`（负对照：合成文件加一行导入 → 红）；类型断言 `DomainError` 无 `status`（`tsgo` 下生效）；
- 唯一映射表：扫描 `src/` 里以类别或 kind 为键、值为 HTTP 状态的表与 `status:` 字面量写法，只许 `platform/http/errorResponse.ts`（负对照）；
- 预言逐码比对（负对照：改一处类别 → 红）；
- CrewStation 助手协议对每个类别往返、兜底钉住；统计读 worker 的错误状态；`errorHandler` 对 `DomainError`、`UserAccessError`、`IllegalNodeRunTransition`、未知错误的状态与 JSON
  与切换前逐字段相同（以 HEAD 的处理器行为为预言）。
- 既有路由用例（断言状态码与错误码的约两百个文件）在 CI 上全量跑。

## 3. 偏离与余项

- **偏离**：退出门原文是“按错误码映射”；这里按类别映射（错误带类别、入站一张类别表）。理由：同一个码在不同站点用不同状态的情形要先列清，按码建表会有数百条且与站点重复；
  按类别，表只有十几行、错误自己说明语义。设计门核对“同码多状态”的站点数，如为零可再议。
- **余项**：W9-C 的 `CommandContext` 一半另立；`UserAccessError` 并入 `DomainError` 一族不在本 RFC。

## 4. RFC-294 演进

- **本步承担**：W9-C 退出门前三条（`platform/errors` 不取 Hono、`DomainError` 无状态、映射表一份、REST / MCP 线上不变）。
- **留下**：W9-C 第四条（`CommandContext` 贯穿）。
