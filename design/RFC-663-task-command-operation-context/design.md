# RFC-663 技术设计：任务命令带上操作上下文

源码路径如无特别说明均相对 `packages/backend/`；行号取 HEAD `7c0637ebe`。

## 0. 本次裁定（按用户 2026-12-04 授权，可推翻；待设计门按模拟修订）

1. **入站创建**：task-execution 声明自己的上下文工厂端口（类型经 task-execution 的端口文件转出，同 `application/ports/actor.ts` 的先例，`rfc588` 只许 `taskRoutes.ts` 取本模块文件），
   bootstrap 用 identity-access 的 `fromAuthority` 实现并交入路由；传输取 `c.get('operationTransport') === 'mcp' ? 'mcp' : 'http'`。覆盖 `taskRoutes.ts` 的启动（JSON :280-354、
   multipart :296）、取消（:397-413）、恢复（:549-568）、节点重试（:681-708）、同步工作流（:593-623）。上下文对象不展开、不序列化（展开后的副本不再受信，
   `operationContext.ts:452-458`），只在落库与写日志处取出三个 id。
2. **命令带入**：`TaskRouteOperations`（`public/commands.ts:234-314`）这五个方法加必填的上下文参数，一路传到 `children.cancel` / `resume`
   （`application/ports/taskExecutionRuntimeParticipants.ts:13-29`）与 `appendTask*CommittedEvent` 的 `identity`。
3. **事件身份**：命令在自己事务里写的任务 / 节点已提交事件 `identity: { correlationRef: ctx.correlationId, causationRef: ctx.operationId }`；`operationRef` 与 `eventGroupId` 保持默认
   （`taskLifecycleCommittedEvents.ts:32-48`），避免级联取消与“重试后恢复”在 `(event_group_id, ordinal)` 上相撞、触发“重放与不可变事件冲突”。节点重试的 operationRef
   （`taskRouteOperations.ts:2288`）尾段用 `ctx.operationId`。事件时间仍取原来的时钟，不用 `ctx.now`（不改时间戳）。
4. **日志**：每个命令在既有 logger 上写一行结构化日志：`taskId`、`operationId`、`correlationId`、`causationId`、`transport`。平台 logger 不改。
5. **约定**：`correlationRef` 在不同生产者里含义不一（任务生命周期今天为空，collaboration 写 `human-gate-node-run:<id>`，工作组任务房写 `eventGroupId`）；本 RFC 只定任务入站命令这一类，
   记入 RFC-294 design §4.4 旁注。

## 1. 改动

由设计门按模拟列全：task-execution 的入站路由、端口、`TaskRouteOperations` 实现与子任务生命周期参与者、事件追加处；bootstrap 的工厂接线；直接调用这些操作的用例
（`rfc109-sync-task-workflow`、`rfc370-task-resume-presence`、`rfc359-w10-resume-admission-parity`、`rfc395-af2-daemon-wiring`、`rfc359-w9-retry-rollback-parity`、
`rfc359-w8-child-launch-conformance`、`rfc359-w8-task-route-capability-parity`、`rfc602-task-children-page`、`rfc359-w7-task-route-conformance` 等）；`rfc569` 钉住的路由源码行。

## 2. 测试策略

新增 `tests/rfc663-task-command-operation-context-boundary.test.ts`（登记 guard-manifest）：经 HTTP 与 MCP（bound invoker）各跑五个命令，断言已提交事件的身份、重试生成行的
`operation_ref` 与日志字段；负对照（路由不建上下文、命令丢上下文、事件不带身份、日志漏字段）各自变红；未覆盖路径的事件身份仍为空（不变）。

## 3. 偏离与余项

- **偏离**：无。
- **余项**：驱动在命令返回后写的事件不带 id（意图载荷参与请求哈希，不能放 id；需持久的关联列，另议）；查询的 `QueryContext`；修复、删除等其余命令；入站请求 id 头（RFC-294 design
  :645-646 只说在入站边缘映射到 operationId，今天没有这类头）。

## 4. RFC-294 演进

- **本步承担**：W9-C 退出门第四条的同步部分（入站创建、经 command 传入、写进任务 / 节点事件与日志）。
- **留下**：上面的余项；W9-C 由此关闭与否由设计门与实现门后裁定。
