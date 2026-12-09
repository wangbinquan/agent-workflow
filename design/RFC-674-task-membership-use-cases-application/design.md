# RFC-674 技术设计：S15 第一批（任务成员）

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `61e11ed7`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；待设计门按模拟定稿）

1. **落位**：collaboration 的 `application/taskMembers.ts`（或按用例拆分）承接 `updateTaskMembers`、`getTaskMembers`、`canViewTask`、`requireTaskOperator`、
   `assertCanReplaySourceTask` 的编排；`planMembersReplacement` 进 `domain/`（数字员工经 collaboration 的 composition 取用不变）；`requireTaskMember`（无生产调用方）、
   `buildLaunchCollabRows` / `recordLaunchContext`（只被用例用）按设计门实测决定删去或移到 `tests/helpers/`。
2. **端口**：成员持久化一个 application 端口（例如 `TaskMembershipStore`：读任务成员、事务内替换成员与转移 owner 的一次调用、存在性读），infrastructure 实现原样持有
   SQL 与事务体；评审 FIFO 锁、实时撤销与公告经已有端口（`TaskMembershipRealtimeRevalidation` 保持原文件，RFC-671 的 RFC-653 目标行按源路径匹配它）。
3. **账户读**：`users` 的三处读改经 collaboration 自有的账户端口（RFC-659 的 `reviewerAccountReads` 复用或扩展，bootstrap 绑定 identity-access 的
   `createAccountDirectoryReads`）；模块账本删该条与 `INITIAL_DEBT` 里的哈希，`OPEN_SUCCESSORS` 保留 S15（其余两条仍在）。
4. **装配**：`composeTaskMembershipOperations` 的形状尽量不变（`rfc649` 的四参数锁）；需要多交依赖时随锁订正并写明理由。
5. **守卫**：新增 `tests/rfc674-…-boundary.test.ts`：清单内的名字只在新文件声明、旧位置不取不转出；application 不取 infrastructure / drizzle / 会话表 / 发布运行时；
   事务顺序锚定；`closedTableCrossings` 认该批次键已出账本；负对照。

## 1. 改动

由设计门按模拟列全。

## 2. 测试策略

新守卫（上节第 5 条）；随改的用例与锁由设计门按 tsgo 与运行结果列全（`rfc649` 四参数锁、`helpers/o2Closure.ts`、`rfc359-w8-t29` 的插入清单、RFC-671 的成员帧 golden 等）；
成员读写在两个引擎上对拍 HEAD。

## 3. 偏离与余项

- **偏离**：待设计门确认。
- **余项**：S15 其余批次。

## 4. RFC-294 演进

- **本步承担**：S15 第一批；S17 模块账本 18 → 17。
