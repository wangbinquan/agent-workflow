# RFC-675 技术设计：S15 第二批（任务修复）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `88720c75`（与 `61e11ed7` 对该文件相同）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；待设计门按模拟定稿）

1. **落位**：`application/repair/`（或 `application/taskRepair.ts`）承接 `repairOptions`、`applyRepair`、`automaticRepair` 与 `preflight` / `applyAction` / `setTask` 的编排；
   `domain/repairOptions.ts` 承接 `OPTION_DEFINITIONS`、`option()`、`TERMINAL_NON_DONE`、`ACTIVITY_GATED_OPTIONS` 与细节解析（纯）。
2. **端口**：一个修复存储端口（读告警、任务、节点运行，写审计，列开着的告警，消解告警并记事实），infrastructure 原样持有 SQL；已有的写端口（生命周期、节点运行、评审 / 澄清修复、
   评审分派）与告警通知照旧交入。
3. **装配**：`createTaskRouteRepairOperations` 的取用方（`taskRouteOperations.ts`、提供者运行时、`taskLifecycleAutoRepairCommand.ts`）改取 application 的工厂；形状尽量不变。
4. **锁与账本**：`rfc317-allow-terminal-ledger`（本文件 11 处）、转移表预言、选择语义账本、`scripts/ci/rfc359-p0-mutations-core.ts` 的变异清单、commons-manifest 的路径随文件移动；
   这些只换位置、不放宽判据。RFC-673 的普查：本批不应新增模块级状态。
5. **守卫**：新增 `tests/rfc675-…-boundary.test.ts`：名字只在新文件声明、旧位置不取不转出；application 不取 infrastructure / drizzle / 会话表 / 发布运行时；domain 纯；写的顺序锚定；负对照。

## 1. 改动

由设计门按模拟列全。

## 2. 测试策略

新守卫（上节第 5 条）；随改的用例与锁由设计门按 tsgo 与运行结果列全；诊断 / 修复 / 自动修复在两个引擎上对拍 HEAD（含审计行、告警与通知帧）。

## 3. 偏离与余项

- **偏离**：待设计门确认。
- **余项**：S15 其余批次。

## 4. RFC-294 演进

- **本步承担**：S15 第二批。
