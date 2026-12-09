# RFC-670 技术设计：S18 第三步之一（路由声明操作 id）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `f431a338`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；待设计门按模拟定稿）

1. **引用是纯值**：`platform/operations` 增加无副作用的构造函数（例如 `httpOperationRef({ id, method, path, kind? })`，返回冻结值）；
   `RouteMeta`（`platform/http/routeRegistry.ts:137-172`）增加可选 `operation`；`registerRoute` 在 `registerHttpOperationProjection`
   （`:350`）之前调 `declareHttpOperation`（与 `operationRoute.ts:68-74` 同法），引用的方法 / 路径与元数据不符即抛错；`sameMeta`（`:211-221`）比较引用。
2. **owner 声明**：各 owner 在入站目录放一个操作引用文件（例如 `modules/<owner>/inbound/http/operations.ts`；development-automation 的路由在
   `infrastructure/http/graphDesignRoutes.ts`，引用放在它旁边），14 个路由文件的 75 条路由元数据带上引用。id、方法、路径、kind 与 HEAD 的绑定表逐字相同。
3. **绑定表**：`operationBindings.ts` 本步不动（仍在加载时声明同一批 id；与路由的声明相同即空操作，谁先谁后都一样），第二步随工具离开 platform。
4. **预加载**：删 `tests/helpers/sharedPoolReset.ts:4-6` 的预加载与 `tests/setup.ts` 的相关说明；仍保留的合成路由用例（`rfc247-route-registry`、
   `rfc247-token-purpose`）照旧在用例间重置。
5. **不改名**：前缀与路由 owner 不一致的 id（工作组房间、融合的 `collaboration.*`，`scheduled-task.*`，`capability-catalog.*`）是能力名而非模块名，
   本步不改。
6. **约束**：`tests/api-contract-coverage.test.ts:44-46` 的扫描不许 `path` 前出现 `}`——引用用标识符传入；保留字面量 `path: '…'` 行（rfc333:73-95）；
   resource-catalog 的描述符路由不动（rfc345:1978-1986 依赖邻接）。

## 1. 改动

由设计门按模拟列全。

## 2. 测试策略

新增 `tests/rfc670-…-boundary.test.ts`（文件名匹配守卫命名规则，登记 guard-manifest）：75 个兼容 id 各由恰一条 owner 路由元数据声明、引用文件在
owner 的入站目录；两种加载顺序（先绑定表 / 先路由）下操作目录逐项相同；引用与元数据方法 / 路径不符抛错（负对照）；构造引用不写目录（无副作用）；
`tools/list` 与分派对拍 HEAD。

## 3. 偏离与余项

- **偏离**：待设计门确认。
- **余项**：绑定表与工具定义（第二步）、资源 kind（第三步）。

## 4. RFC-294 演进

- **本步承担**：S18 第三步之一。
