import type { DagScopeArgs, DagScopePorts } from '../../application/ports/dagScope'
import { isMergeWithAPerson, wrappersInTheWay } from '../../domain/steppingAside'
import type { TaskScopeOutcome } from '../../domain/taskEngine'
import { latestRunPerNode } from './dagFrontier'

/**
 * The body of a wrapper that brings back what it has. No node is started in it. But the open wrappers in it bring back what
 * they have first, into the folder of this one. When a person still has to settle a merge in it, of a wrapper or of a node,
 * nothing is moved and this one waits: half of that change is in its folder already.
 */
export async function handOverScope(
  ports: DagScopePorts,
  args: DagScopeArgs,
): Promise<TaskScopeOutcome> {
  const { taskId, definition } = ports.task
  const { scopeIds, containerRunId, iteration, log } = args
  const rows = await ports.persistence.nodeExecution.list({ taskId })
  const newest = await latestRunPerNode(ports.persistence.selection, taskId, rows, scopeIds, {
    containerRunId,
    iteration,
  })
  const unsettled = [...newest.values()].find(isMergeWithAPerson)
  if (unsettled !== undefined)
    return {
      kind: 'awaiting_human',
      detail: { summary: '', message: 'merge-conflict', nodeId: unsettled.nodeId },
    }
  const nodes = new Map(definition.nodes.map((node) => [node.id, node]))
  for (const { nodeId } of wrappersInTheWay(newest, definition)) {
    const node = nodes.get(nodeId)
    if (node === undefined) continue
    const outcome = await ports.executeNode({
      node,
      containerRunId,
      iteration,
      log,
      handOver: true,
    })
    if (outcome.kind !== 'ok')
      return {
        kind: outcome.kind,
        detail: { summary: outcome.summary, message: outcome.message, nodeId },
        ...(outcome.brokeOff === true ? { brokeOff: true } : {}),
        ...(outcome.processUnreaped === true ? { processUnreaped: true } : {}),
      }
  }
  return { kind: 'ok' }
}
