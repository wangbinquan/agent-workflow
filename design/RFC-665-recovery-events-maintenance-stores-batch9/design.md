# RFC-665 技术设计：S17 第九批

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `1dcb32b3`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；待设计门按模拟定稿）

1. **`recoveryEvents`**（task-execution 3 个文件）：system-operations 提供恢复事件的读写参与者（追加、按任务读、按任务删等，按语句列全），事务内的写交调用方的事务句柄；task-execution
   以自有端口取，bootstrap 交入。不改 owner（R22；RFC-656 的 owner 订正代价是 schema 历史版本）。
2. **`maintenanceState`**：`platform/persistence/maintenanceState.ts` 迁入 system-operations 的 infrastructure；平台调用方（归档、迁移）经平台声明的端口取，development-automation 的
   `cutoverStore.ts` / `migrationAssets.ts` 经自有端口取；bootstrap 交入。
3. **`maintenanceRuns`**：`platform/persistence/maintenanceRunStore.ts` 同上迁入，平台 worker 与适配器经平台声明的端口取。
4. **账本与门**：模块账本删 5 条、横向账本删 2 条，快照删 7 个哈希；`OPEN_SUCCESSORS` 删“S17 第 9 批”。专属锁走 `tests/helpers/closedTableCrossings.ts`。
5. **与 W9-E 的协调**：不改备份 / 恢复流程与其数据路径；被搬的 store 若被恢复路径使用，按原语义经端口接上。

## 1. 改动

由设计门按模拟列全（逐语句：读 / 写、事务、调用方、构造点）。

## 2. 测试策略

新增 `tests/rfc665-…-boundary.test.ts`（文件名匹配守卫命名规则，登记 guard-manifest）：批次键不在两份账本、改动文件不引用这三张表、owner 文件不越界（负对照只在改动文件上跑）；必填依赖
断言与锚定接线锁；双引擎对拍原语句（行、顺序、事务内写的可见性与回滚）。

## 3. 偏离与余项

- **偏离**：待设计门确认（平台声明端口的形状）。
- **余项**：无（待设计门确认）。

## 4. RFC-294 演进

- **本步承担**：S17 第 9 批；横向账本清空。
