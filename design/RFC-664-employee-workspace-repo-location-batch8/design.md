# RFC-664 技术设计：S17 第八批

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `3416b803`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；待设计门按模拟修订）

1. **doctor**：system-operations 声明窄端口（列出密封的仓库 URL 密文），source-control 提供实现（原生 SQL 原样迁入 source-control 的 infrastructure，两个引擎各一句），bootstrap 交入；
   system-operations 不取 source-control 的任何文件。
2. **development-automation 读 `cachedRepos`**（4 个文件）：按语句判——只按 id 取名称 / 路径的，改为 source-control 的按句柄读（handle-taking 工厂）经 DA 的端口交入，在内存里拼；
   联表的投影若拆开会改变排序或分页，按语句列出并选择：拆成“先取本表、再按 id 批量取仓库”保持顺序，或留待第 12 批的读模型登记（不在本批清偿，账本条目改指收门）。
3. **development-automation 读写 digital-employee 的表**（6 条）：先判这两份持久化文件是不是实质上属于 digital-employee（只服务它的表、调用方是谁）——是则整段迁回 digital-employee
   的 infrastructure、DA 经端口取；否则 digital-employee 提供事务内参与者（读写都在调用方事务里）。保持事务边界与排序。
4. **账本与门**：删 11 条与对应快照哈希；`OPEN_SUCCESSORS` 删“S17 第 8 批”（若有条目改指收门，则词表随之）。新增专属锁走 RFC-661 的 `tests/helpers/closedTableCrossings.ts`，不扫全仓。

## 1. 改动

由设计门按模拟列全。

## 2. 测试策略

新增 `tests/rfc664-…-boundary.test.ts`（文件名匹配守卫命名规则，登记 guard-manifest）：批次键不在账本、改动文件不引用这些表、owner 文件不越界（负对照只在改动文件上跑）；必填依赖断言；
双引擎对拍原语句（行、顺序、事务内写的可见性与回滚）；doctor 诊断输出对拍。

## 3. 偏离与余项

- **偏离**：无（待设计门确认）。
- **余项**：留到读模型登记的联合投影（若有）。

## 4. RFC-294 演进

- **本步承担**：S17 第 8 批。
