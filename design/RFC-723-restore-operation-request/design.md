# RFC-723 设计：恢复操作记录发起请求

落点：system-operations 的 `domain/`（日志结构的可选字段、共享的请求上下文结构）、`application/`（接受时记录；备份与恢复共用的推导函数）、`inbound/http/` 与 CLI（交入上下文）。
不新增上下文边，不改数据库 schema（日志是文件）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **一份请求上下文**：备份的 `BackupRequestContextSchema` 与 `backupRequestContextOf` 改为备份与恢复共用——`domain/operationRequest.ts`（来源枚举与结构，`backupOperation.ts` 改用它）、
   `application/operationRequest.ts` 的 `operationRequestContextOf`（备份的旧名删去、不留别名）；保留完整的六个来源（同一个结构，今后加来源不必再改日志结构），恢复只会产生 `http` 与 `cli`。
   备份回执的字段与取值逐字节不变。推导函数一个定义，`systemOperations.ts` 的备份命令与两个恢复命令（暂存、立即）各调用一次——后两者今天丢掉了上下文（`execute(_context, …)`）。
2. **接受时记录一次**：`RestoreOperationPayloadSchema` 加 `request: OperationRequestContextSchema.optional()`（同 RFC-717 的 `worktreesSkipped` / `worktreesParked`：有才写；不能是
   `.nullable().default(null)`，那会改动每份旧日志的摘要）。路径：路由或 CLI → 命令 → `operationRequestContextOf(context, 'cli')` → 协调器 → `RestoreRequest.request` → `newRestoreOperation`。
   续做、重复请求、启动时的驱动都不是接受，不改写；已结束的操作被再次请求是一次新的接受，记新的请求（旧的随 `.history/` 留着）；接受的竞争里返回胜者的日志；
   采纳 RFC-715 之前的标记（`fileRestoreOperationJournal.ts`）与测试助手不记请求。
3. **投影**：视图契约是后台 `application/systemOperationContracts.ts` 的 `restoreOperationViewSchema`（严格，也是 `get-recovery-status.output.v1` 的输出编码）与 `domain/recovery.ts`，
   字段挂在 `operation` 上、须在契约里声明（漏了会让每个带请求的恢复状态读取失败）；仓内没有 shared 包类型，前端的私有接口忽略多出的键，不改。`restore status` 在 `rollback:` 前多一行
   （`request:    http (request id <id>)` 或 `request:    cli`），只在记有时打印；`restore resume` 与 `restore rollback`（同用 `describeOperation`）的输出不变。
4. **降级与回退**（设计门实测）：v0.20.1 及更早的发布版不读 `restore-operations/`，不受影响；RFC-715～722 之间从 main 构建的二进制拒绝**每一份**带 `request` 的日志——开着的与已结束的一样
   （读取器逐目录严格解析，启动的 `hasAny` 也读），“先结束或取消”无效。处理：发布与回退手册（`docs/release-upgrade-rollback.md`）§3e 写明实测事实，灾难恢复手册 §2.2 指过去；
   RFC-715～723 须进同一个发布版；RFC-716 的降级用例文件补一条“旧发布版无视本版日志”（运维提供旧 checkout 时运行，迁移层，CI 跳过）。
5. **记录的用途**：HTTP 记的 `requestId` 是接受它的那个命令的 id（与 RFC-716 备份回执记的同一种 id），今天不出现在任何日志里（入站请求 id 是 W9-C2 第 6 项，裁定不做）——
   所以记录回答的是“经 HTTP 还是 CLI 接受、是哪一次接受”，不承诺能对上请求日志；本 RFC 不加日志输出。
6. **退出门（可判定，各带会红的变异）**：
   - H1：两个引擎上，经 HTTP 接受的恢复记 `{ origin: 'http', requestId: <correlationId> }`，经 CLI 接受的记 `{ origin: 'cli', requestId: null }`；续做与重复请求不改写，已结束身份的再次请求记新的请求；
   - H2：没有 `request` 的日志照常读取、不被改写（字节与摘要与改动前相同）；
   - H3：请求结构一个定义、推导函数一个定义，备份命令与两个恢复命令各调用一次（守卫）；
   - H4：`restore status` 只在记有时多一行，`resume` / `rollback` 输出不变；视图的 `operation.request` 在契约里声明，既有字段改动前后逐字节相同；
   - H5：旧发布版无视本版日志的用例（运维提供旧 checkout 时运行）与手册 §3e。

## 1. 盘点（设计门实测）

| 位置                                                                     | 今天                                              | 之后                                                           |
| ------------------------------------------------------------------------ | ------------------------------------------------- | -------------------------------------------------------------- |
| `domain/restoreOperation.ts` 的载荷（严格）与 `newRestoreOperation`      | 没有请求字段                                      | `request` 可选，给了才写                                       |
| `domain/operationRequest.ts`（新）                                       | —                                                 | 来源枚举与请求结构（由 `backupOperation.ts` 移来，备份改用它） |
| `application/operationRequest.ts`（新）                                  | `backupOperations.ts` 的 `backupRequestContextOf` | `operationRequestContextOf`（旧函数删去）                      |
| `application/systemOperations.ts`                                        | 暂存与立即恢复的命令丢掉上下文                    | 三个命令都推导，两个恢复命令交给协调器                         |
| `ports/adminRestoreCoordinator.ts`、`ports/restoreOperations.ts`         | —                                                 | 可选的上下文 / 请求                                            |
| `application/restoreOperations.ts`                                       | —                                                 | 只在接受或再次接受时写                                         |
| `infrastructure/local/restoreOperationCoordinator.ts`                    | —                                                 | 转交上下文；视图只在有时带 `request`                           |
| `application/systemOperationContracts.ts`（严格）与 `domain/recovery.ts` | —                                                 | 可选 `request`                                                 |
| `cli/restore.ts`                                                         | —                                                 | `status` 的一行                                                |
| `inbound/http/restoreRoutes.ts`、CLI 的命令                              | 已交入上下文                                      | 不变                                                           |
| 手册                                                                     | —                                                 | 发布与回退手册 §3e、灾难恢复手册 §2.2                          |

接受的各条路径：`POST /api/restore`（两个引擎的守护进程）记 `{ http, correlationId }`（不超过 200 个字符）；CLI `restore --stage` 与立即恢复记 `{ cli, null }`；启动时采纳旧标记、启动驱动、
`restore resume`、对开着的操作的立即请求、重复请求都不写；托管的 CrewStation Job 没有日志（不在本 RFC）；epoch-1 的 `restore-backup` 是纪元切换，不是恢复操作。

## 2. 测试策略

- **先写、先在 HEAD 上跑绿**：备份回执（HTTP、CLI、定时、失败尝试，两个协调器；迁移前拷贝）与恢复的既有回答、视图既有字段、`restore status` 既有行在两个引擎上的对拍；
  没有 `request` 的日志与 HEAD 的字面字节相同。改后的值（日志的 `request`、视图的新字段、状态的新行）钉改后的值。
- H1～H5 各有用例：推导函数的单元用例（今天的备份推导没有用例，把 HTTP 一支换成兜底时 13 个文件照过）、请求 id 的长度上限、续做 / 重复 / 再次接受 / 竞争 / 采纳旧标记、
  两个 kill 矩阵断言 `request: cli`、视图契约的声明；守卫（一个定义、三处调用、无别名、日志不另声明请求结构）带负对照。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`tests/architecture/` 全目录、守卫清单、共享池（与 RFC-722 同改两个账本，两者都落地后重跑同步）；
  恢复相关的迁移层用例（`rfc715-*` 的 kill 矩阵）。

## 3. RFC-294 演进

W9-C2 第三步：恢复与备份一样能追回发起它的请求，补上 RFC-715 记的 AC-17“物理恢复与诊断”缺口；W9-C2 三步至此齐。

## 4. 偏离与余项

- **偏离**：无。
- **余项**：续做各记请求、托管恢复 Job 的请求记录不在本 RFC；记下的请求 id 要能对上日志，需随 W9-C2 第 6 项（入站请求 id）重开；恢复日志结构对未知键的前向兼容（RFC-715 起严格）另议。

## 5. 设计门（2026-12-18，本会话派生的只读 subagent，只审功能）

在 `227e4e0fd` 的 scratch 副本里整批模拟实现（26 个文件），补丁在 `227e4e0fd` 上干净应用（也能叠在 RFC-722 改两个账本之后）；结论**通过（有应改，无 blocking）**：两个引擎上除了日志的可选字段、
视图的可选字段与 `status` 的一行，什么都没变（15 项观测、38 处原始差异全是这三样）。应改已按上文改定：

- **S1** 降级与回退的处方不成立：实测 RFC-715～722 的 main 构建拒绝每一份带 `request` 的日志（开着的与已结束的一样），`status` 与 `start` 都退出 1；v0.20.1 不读这个目录、不受影响 →
  §0 第 4 条按实测改写，手册 §3e、同一发布版的要求、降级用例；
- **S2** “能对上请求日志”做不到：记的 id 不出现在任何日志里 → 用途按实情写（§0 第 5 条），不加日志输出，余项记下；
- **S3** 盘点指错了文件：视图契约是后台严格的 `restoreOperationViewSchema`，须在那里声明（漏声明的变异让 11 个用例红，含两个引擎的 RFC-359 W8 一致性）→ §0 第 3 条、§1 改写；
- **小项**：推导函数三处调用（备份与两个恢复命令）；保留六个来源；再次接受、竞争、采纳旧标记三种情形写明；只有 `status` 多一行；视图字段挂在 `operation` 上；降级用例只在运维提供旧 checkout 时运行；
  与 RFC-722 同改两个账本。另：今天的备份推导没有用例，新用例补上。
- **实测**：门禁前后都过；SQLite 541 个文件、两个引擎 9 个文件、SQLite 与 PostgreSQL 两个 kill 矩阵（各补 `request` 断言）、共享进程都过；变异 27 个全抓（全在推送的核心层；H5 只在运维提供旧 checkout 时由降级用例抓）。
