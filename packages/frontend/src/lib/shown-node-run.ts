// RFC-737 (D12): which run of a node the task page shows when nobody picked one: the canvas colours the node by it, a
// click on the node or the jump to the failed node opens it, and the output panel reads its ports.
//
// A run that is at work comes first: a node may have several shards, some at work and some waiting. Of several that
// qualify the one minted last wins (`seq`, the order the server uses), not the one whose clock says it started last. A
// run is minted with a start time, except the rerun a person asked for (a review sent back, a question answered): that
// one has none until it really starts, and until then the page keeps showing the run it will replace.

import { newestNodeRun, type NodeRun } from '@agent-workflow/shared'

/** `runs` are the runs of one node. */
export function shownNodeRun(runs: readonly NodeRun[]): NodeRun | undefined {
  const atWork = runs.filter((run) => run.status === 'running')
  if (atWork.length > 0) return newestNodeRun(atWork)
  return newestNodeRun(runs.filter((run) => run.startedAt !== null)) ?? newestNodeRun(runs)
}

/** The shown run of every node that has a run, by the node's id. */
export function shownNodeRunByNode(runs: readonly NodeRun[]): Map<string, NodeRun> {
  const byNode = new Map<string, NodeRun[]>()
  for (const run of runs) {
    const ofNode = byNode.get(run.nodeId)
    if (ofNode === undefined) byNode.set(run.nodeId, [run])
    else ofNode.push(run)
  }
  return new Map([...byNode].map(([nodeId, ofNode]) => [nodeId, shownNodeRun(ofNode)!]))
}
