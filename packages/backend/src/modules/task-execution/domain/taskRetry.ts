// RFC-681 (RFC-294 S15 batch 4a) — the pure rules of a node retry, moved verbatim from
// `infrastructure/taskRouteOperations.ts`: which task statuses a retry may start from, and which nodes it re-arms.
import { isClarifyChannelEdge } from '@agent-workflow/shared'
import type { TaskStatus, WorkflowDefinition, WorkflowEdge } from '@agent-workflow/shared'

export const RETRYABLE_TASK_STATUSES = [
  'done',
  'failed',
  'canceled',
  'interrupted',
  'awaiting_review',
  'awaiting_human',
] as const satisfies readonly TaskStatus[]

/**
 * The nodes that a retry starts again: the one that is retried and, with `cascade`, everything behind it.
 *
 * `isOpen`: whether a git or loop wrapper is not over. Such a one is left out, for it brings back what it has and goes on
 * by itself. In its place come the nodes in it that take what it is given, with those behind them: they keep no record of
 * what came in, so nothing else tells them that it has changed.
 */
export function retryNodeIds(
  definition: WorkflowDefinition,
  targetNodeId: string,
  cascade: boolean,
  isOpen: (wrapperId: string) => boolean,
): ReadonlySet<string> {
  const affected = new Set([targetNodeId])
  if (!cascade) return affected
  /** A node, or an open wrapper and whoever in it takes what comes in at this port. */
  const reachedAt = ({ nodeId, portName }: WorkflowEdge['target']): readonly string[] =>
    nodeId === targetNodeId || !isOpen(nodeId)
      ? [nodeId]
      : [
          nodeId,
          ...definition.edges
            .filter(
              ({ boundary, source }) =>
                boundary === 'wrapper-input' &&
                source.nodeId === nodeId &&
                source.portName === portName,
            )
            .flatMap(({ target }) => reachedAt(target)),
        ]
  const adjacency = new Map<string, Set<string>>()
  for (const edge of definition.edges) {
    // RFC-359 AC-1（第 9 刀）：**wrapper 边界边不是数据流边，不参与重试级联**。
    //
    // `wrapper-output` 边由 `migrateWorkflowDefinitionToLatest` 从 wrapper 的
    // `outputBindings` 合成（`inner → wrapper`），`wrapper-input` 同理。它表达的是
    // 「这个内层端口喂 wrapper 的输出」，**不是**「wrapper 是要重跑的下游节点」。
    // 顺着它级联会给**容器自己**铸一条 failed 占位行，而那条占位行会盖住 wrapper
    // 那条可复活的 canceled / interrupted 行 ⇒ wrapper 从第 0 轮重来，而不是从中断处续跑
    // （正是 RFC-095 / RFC-098 B3 要防的形态）。
    //
    // 实撞：`rfc095-wrapper-canceled-revival` 在 retry 合一之后当场红——退役那份读的是
    // **未迁移**的原始快照（`edges: []`）所以撞不到，而边界边一旦落进快照（当前版本的定义
    // 都带），同一个坑对两个引擎都成立。
    if (edge.boundary !== undefined) continue
    // The way that a question takes: whoever was asked has nothing to do with the asker's being started again.
    if (isClarifyChannelEdge(edge)) continue
    const next = adjacency.get(edge.source.nodeId) ?? new Set()
    for (const nodeId of reachedAt(edge.target)) next.add(nodeId)
    adjacency.set(edge.source.nodeId, next)
  }
  const pending = [targetNodeId]
  while (pending.length > 0) {
    const current = pending.pop()!
    for (const next of adjacency.get(current) ?? []) {
      if (affected.has(next)) continue
      affected.add(next)
      pending.push(next)
    }
  }
  return new Set([...affected].filter((nodeId) => nodeId === targetNodeId || !isOpen(nodeId)))
}
