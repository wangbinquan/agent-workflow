# RFC-653 技术设计：事务内外发事件的精确门

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `eb31f6689`。调研原型与实测数据：会话临时目录 `s16-research/`（本 RFC 落地时把判据移进仓库）。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻）

1. **落位**：
   - 判据：`tests/architecture/transactionEffects.ts`（给定类型程序与检查器，返回事务回调范围与发现）；
   - 全仓扫描：`tests/architecture/rfc629-shared-program-guards.test.ts` 加一例，复用 `requireBackendLoaded()`，CI 不再多建一个程序；
   - 专用用例：`tests/architecture/rfc653-transaction-effects.test.ts`，放例外清单、内存夹具（同 `rfc359-w5-t18-bare-transaction.test.ts:52-75` 的写法）
     与正负对照；登记 `architecture/guard-manifest.json`，更新 rfc629 一条的 `lines`。
2. **事务入口**：
   - 原语登记表：`DatabaseSession` 的 `transaction` / `serializable` / `snapshotRead`（`src/platform/persistence/databaseTransaction.ts:107-135`）、
     `nativeTransactionSync`、`withNativeTransaction` 与其 `savepoint`、`atomicScratch`、手写 BEGIN / SAVEPOINT 的几个函数、驱动层的 `transaction`；
   - 转交包装的不动点：形参在回调位置、并把它交给某个事务入口的函数（含模块的本地闭包与端口成员——端口的实现转交时，端口成员本身也算入口），
     按回调形参的下标迭代到不动点（调研实测 67 个包装、155 个入口声明）；
   - 回调范围：入口回调位置上的实参——函数字面量，或经声明跟到的具名函数；嵌套的函数字面量也在范围内；`queueAfterCommit(handle, run)` 的 `run`
     不在范围内（它在最外层提交之后才跑，回滚即丢）。
3. **副作用目标**（按声明所在模块与符号，不按名字）：
   - WebSocket 广播：`src/platform/websocket/broadcaster.ts` 的 `TypedBroadcaster.broadcast`、Bun 的 `ServerWebSocket.send`；
   - 已提交事件发布：`src/events/committed/runtime.ts` 的 `publishCommittedEventsAfterCommit`、事件泵的 `publishNow` / `nudge`；
   - 事实信号：`src/platform/contracts/processFactChanges.ts` 的 `ProcessFactChangeSink.changed`（总是注入的接收器，按接口声明认）；
   - 进程：`Bun.spawn` / `spawnSync`、`node:child_process`；
   - 网络：全局 `fetch`（不含 `Hono.fetch`）；
   - 写文件：`node:fs` / `node:fs/promises` 的改写类 API、`Bun.write`；
   - git：`src/platform/execution/local/gitProcess.ts` 的 `runGit`。
     读文件不在内（非目标）；事务内追加已提交事件（`appendCommittedEvent` 一族，写进事务的发件箱）不是目标。
4. **跟进**：普通函数调用逐层跟进（防环、设深度上限）；端口成员只跟一跳——它的某个绑定实现直接调到目标才算（认得出 `dependencies.broadcast(...)`）；
   `src/platform/logging/**` 不跟进（否则每个记日志的函数都成了写文件链）。
5. **例外清单**：`TRANSACTION_EFFECT_EXCEPTIONS`（今天为空），条目形如
   `{ site: '<src 路径>#<顶层符号>[#n]', category, target, successor: /RFC-\d+|S\d+/, reason: '…（> 20 字）' }`；用 `exactAllowlist` 双向核对；
   空清单用伪造项证明双向成立（同 `tests/rfc294-architecture-preflight.test.ts:493-508`）。
6. **架构报告**：删去 `transactionExternalEffects`（`tests/architecture/architectureReport.ts:2445-2447`、`:2464-2521`、`:3103`）——报告在没有类型检查器
   的 git 快照上跑，无法用同一判据；`counts.json` 不加项（精确的空清单就是度量）。
7. **文档**：RFC-294 design §14 该行（`:742`）改为“0，RFC-653 的门实测”，§3 常驻规则 6（`:130`）指向本门；RFC-294 plan §3 S16 记进度。

## 1. 改动

| 文件                                                          | 改动                 |
| ------------------------------------------------------------- | -------------------- |
| `tests/architecture/transactionEffects.ts`（新）              | 判据                 |
| `tests/architecture/rfc629-shared-program-guards.test.ts`     | 全仓扫描一例         |
| `tests/architecture/rfc653-transaction-effects.test.ts`（新） | 例外清单、夹具与对照 |
| `tests/architecture/architectureReport.ts`                    | 删启发式             |
| `architecture/guard-manifest.json`、RFC-294 design / plan     | 登记与文档           |

## 2. 读者与锁

由设计门按模拟结果列出（报告用例、rfc629 账本、guard-manifest）；集中验证与实现门补全。

## 3. 行为对拍

不改生产代码。门的判别力由 §4 的正负对照与语料下限证明；全仓实测今天为 0。

## 4. 测试策略

- 语料下限：事务回调 ≥ 550（实测 602）、入口声明 ≥ 50、每类副作用至少解析到一个目标（防类型声明路径漂移）。
- 正对照：直接广播、别名导入的发布、命名空间导入的 `fs.writeFileSync`、`spawnSync`、一跳本地辅助函数、`fetch`、带类型的 `sink.changed`、绑定到广播实现的
  端口、转交包装、端口事务入口。
- 负对照：等待事务之后的广播、`appendCommittedEvent(tx)`、日志调用、含“publish”的字符串与注释、`queueAfterCommit` 的回调、局部对象的 `.broadcast()`、
  数组的 `push`。
- 耗时：在共享程序上实测（调研约 10～20 秒），写进 CI 分片预算的说明。

## 5. 偏离与余项

- **无偏离**。
- **余项**：端口的多跳实现与注入式回调不在门里（风险见调研）；若日后要把读文件也纳入，另立后继。

## 6. RFC-294 演进

- **本步承担**：S16 完成；design §14“事务内外发事件”一行由启发式改为门的实测值。
- **留下**：S17、S15。
