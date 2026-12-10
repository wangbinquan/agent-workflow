// RFC-681 (RFC-294 S15 batch 4a) — the pure rules of a node retry, moved verbatim from
// `infrastructure/taskRouteOperations.ts`: which task statuses a retry may start from, and which nodes it re-arms.
import type { TaskStatus, WorkflowDefinition } from '@agent-workflow/shared'

export const RETRYABLE_TASK_STATUSES = [
  'done',
  'failed',
  'canceled',
  'interrupted',
  'awaiting_review',
  'awaiting_human',
] as const satisfies readonly TaskStatus[]

export function retryNodeIds(
  definition: WorkflowDefinition,
  targetNodeId: string,
  cascade: boolean,
): ReadonlySet<string> {
  const affected = new Set([targetNodeId])
  if (!cascade) return affected
  const adjacency = new Map<string, string[]>()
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
    const existing = adjacency.get(edge.source.nodeId)
    if (existing === undefined) adjacency.set(edge.source.nodeId, [edge.target.nodeId])
    else if (!existing.includes(edge.target.nodeId)) existing.push(edge.target.nodeId)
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
  return affected
}
