# RFC-723 设计：恢复操作记录发起请求

落点：system-operations 的 `domain/`（日志结构的可选字段、共享的请求上下文结构）、`application/`（接受时记录；备份与恢复共用的推导函数）、`inbound/http/` 与 CLI（交入上下文）。
不新增上下文边，不改数据库 schema（日志是文件）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **一份请求上下文**：`domain/backupOperation.ts` 的 `BackupRequestContextSchema`（`{ origin, requestId }`）与 `application/backupOperations.ts` 的 `backupRequestContextOf` 改为备份与恢复共用
   （中性命名，例如 `OperationRequestContext` / `operationRequestContextOf`，落在 system-operations 的 domain 与 application；备份回执的字段与取值不变）。恢复的来源取其中的 `http` 与 `cli`。
2. **接受时记录一次**：`RestoreOperationPayloadSchema` 加可选的 `request`（同 RFC-717 的 `worktreesSkipped` / `worktreesParked`：有才写，旧日志省略）。操作身份由备份摘要与接受时的代次决定，
   重复接受即续做——续做不改写 `request`（记的是接受它的那次请求）。
3. **投影**：`restore status` 多一行（来源与请求 id）；`GET /api/restore/pending` 的视图加可选字段 `request`（共享类型加可选字段，前端不改）；既有字段逐字节不变。
4. **降级**：日志结构是严格的，旧二进制读到带 `request` 的未结束日志会拒绝。设计门实测今天 RFC-717 的可选字段在同样情形下的行为，给出处理：沿用 RFC-716 的降级用例
   （`tests/rfc716-downgrade-restore.integration.test.ts`）补一条，并在发布与回退手册里写明“降级前先结束或取消进行中的恢复”（若手册已有同类说明则引用）。
5. **退出门（可判定，各带会红的变异）**：
   - H1：两个引擎上，经 HTTP 接受的恢复记 `{ origin: 'http', requestId: <correlationId> }`，经 CLI 接受的记 CLI 来源；续做不改写；
   - H2：没有 `request` 的日志照常读取、不被改写（摘要不变）；
   - H3：备份与恢复经同一个推导函数（守卫：只有一个定义，两处调用）；
   - H4：`restore status` 与 `GET /api/restore/pending` 显示它；视图的既有字段改动前后逐字节相同；
   - H5：降级用例（设计门定）。

## 1. 盘点（调研与读码，设计门复核）

| 位置                                                                                                                       | 今天           | 之后                       |
| -------------------------------------------------------------------------------------------------------------------------- | -------------- | -------------------------- |
| `domain/restoreOperation.ts` 的 `RestoreOperationPayloadSchema`（严格）                                                    | 没有请求字段   | 可选 `request`             |
| `domain/backupOperation.ts` 的 `BackupRequestContextSchema`、`application/backupOperations.ts` 的 `backupRequestContextOf` | 只供备份       | 备份与恢复共用（中性命名） |
| `application/restoreOperations.ts` 的接受（`deps.journal.accept`）                                                         | 不收请求上下文 | 接受时记下                 |
| `inbound/http/restoreRoutes.ts`（已创建命令上下文）、CLI 的恢复命令                                                        | 上下文不进日志 | 交入                       |
| `infrastructure/local/restoreOperationCoordinator.ts` 的视图、`restore status`                                             | 无             | 显示                       |

## 2. 测试策略

- **先写、先在 HEAD 上跑绿**：视图既有字段与 `restore status` 既有行的对拍（两个引擎）；旧日志的读取与不改写。改后的值（日志的 `request`、视图的新字段、状态的新行）钉改后的值。
- H1～H5 各有用例；守卫带负对照。
- 门禁：tsgo、eslint、prettier、`lint:promises`、depcheck、`architecture-report --gates`、`tests/architecture/` 全目录、守卫清单、共享池；恢复相关的迁移层用例（`rfc715-*`）随改动的范围跑。

## 3. RFC-294 演进

W9-C2 第三步：恢复与备份一样能追回发起它的请求，补上 RFC-715 记的 AC-17“物理恢复与诊断”缺口；W9-C2 三步至此齐。

## 4. 偏离与余项

- **偏离**：无。
- **余项**：续做各记请求、托管恢复 Job 的请求记录不在本 RFC。
