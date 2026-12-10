# RFC-681 任务路由的命令用例归位 application（RFC-294 S15 第四批之一）

- **状态**：Done（2026-12-10，`48971783`）。exact SHA `48971783` 的主 CI run 48508062779 第 1 次尝试全绿（29 成功、3 跳过）。用户 2026-12-04「你继续长稳推进RFC294，中间的架构你以最优架构进行判断，不用询问我」：
  按授权记为已批准，取舍由本会话裁定（design §0），可推翻；设计门与实现门由本会话派生的只读 subagent 执行，只审功能。
- **母 RFC**：[RFC-294](../RFC-294-backend-layered-target-architecture/proposal.md) plan §3 S15（存量用例归位）第四批之一；S15 清单的 `task-execution/infrastructure/taskRouteOperations.ts`
  与 `application/ports/taskSplit.ts`（[review-2026-12-09](../RFC-294-backend-layered-target-architecture/review-2026-12-09.md) R33 补入清单）。

## 1. 背景（HEAD `de57b4fc`，只读调研）

- `taskRouteOperations.ts`（2,838 行）把任务路由的用例与语句写在一起：重试节点、同步工作流（连同同步的七道门与预览）、续跑安全（终态源、升级、回滚基线、回滚）、
  人工执行门，以及列表、详情、节点运行、事件、stdout、diff 等读投影与 `createTaskRouteOperations` 工厂。它在 infrastructure，违反 RFC-294 proposal C10 / design §3 规则 10。
- 四笔事务都是先读后判：重试的快照读（404、`history-only` 409）、重试准入的可串行化 CAS（`task-still-running` 409，PostgreSQL 整段重放）、重试铸行的聚合写（锁根 → 逐节点继承读与
  铸行 → 节点状态事件）、同步的可串行化定义写（`task-not-syncable` 409）。其中两笔在语句之间调外部端口（历史限制判定）；每个 404 / 409 都在事务回调里抛，事务因此回滚。
- `application/ports/taskSplit.ts` 以 `PersistenceTables[...]` 类型描述任务创建的七种行，是模块分层门 `module-layer-violations` 唯一的一条（RFC-661 登记给 S15）。
- 规模：整份文件迁完约 2,840 行、约 75 个测试与锁文件。按调研拆两批：本 RFC 迁命令（约 1,125 行）与 `taskSplit.ts`；RFC-682 迁读投影、工厂与它带着的 S17 一条（`doc_versions`），
  删掉旧文件。命令先行的中间态更干净：工厂暂留 infrastructure、调用 application 的命令用例（RFC-675 用过、记为余项）。

## 2. 目标

- **命令用例进 application**：重试节点、同步工作流（连同七道门与预览）、续跑安全、人工执行门、可见工作流读取与同步摘要，进 `task-execution/application/`；纯规则（重试的节点集合、
  可重试状态）进 `domain/`。
- **基础设施只留端口实现**：事务运行器（每个原语一处转交，逐字）、事务内会话（每个成员是 HEAD 的一条语句）、事务外的读与回滚效应端口，放在新的 infrastructure 文件里；
  四笔事务的回调由 application 的用例内联写，404 / 409 仍在回调里抛。
- **`taskSplit.ts` 清零**：任务创建的七种行改为 domain 里的结构化类型，端口文件删除；`module-layer-violations` 1 → 0。
- **不变**：每笔事务的原语、边界与语句（SQL、绑定值、次序）、外部端口调用的位置、时钟与 id 的次数与位置、错误码与构造点、提交后的发布 → 子任务取消 → 铸行 → 发布 → 续跑 → 回读次序、
  已提交事件的身份、HTTP / MCP 的请求与应答。

## 3. 非目标

- 读投影、工厂、`doc_versions` 跨越与删除旧文件（RFC-682）；W9-C2 的余项（失败路径的写、`QueryContext` 等）；任何行为修正；任何安全加固（CLAUDE.md 2026-08-26 硬规则）。

## 4. 能力影响清单

无。

## 5. 用户可见变化

无（路由、MCP 工具、请求 / 应答、错误码与消息、已提交事件与帧不变）。

## 6. 验收标准

- **AC-1 落位**：命令用例的入口在 application，原 infrastructure 的命令函数删除、不留转出；新的 infrastructure 文件只有运行器、会话与端口实现，不抛业务错误、不决定写什么（经它原样调用的共用助手里仍抛的 `history-only`、`trigger-context-invalid` 是余项，design §3）；
  `application/ports/taskSplit.ts` 删除。
- **AC-2 分层**：新的 application / domain 文件不 import infrastructure / composition / inbound、`drizzle-orm`、`hono` 与持久化表面；`module-layer-violations` 实测 0、`counts.json` 上限收到 0、
  rfc376 的已知违规清单为空；RFC-673 单例普查不增。
- **AC-3 行为**：两个引擎上对 HEAD 做完整对拍（设计门与实现门各一次）0 差异；新增入库的双引擎黄金钉住重试与同步的语句流；既有的双引擎行为套件全部通过。
- **AC-4 门的计数**：RFC-653 的作用域、入口声明、转交包装不降、未解析回调不升、发现为 0（收口时按实测收紧）；RFC-662 错误码预言零漂移；`architecture:report --gates` 通过。
- **AC-5**：推送后 exact SHA 的 GitHub Actions 全绿（本会话推送前另跑本机后端全量）。
