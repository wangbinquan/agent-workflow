// The folders that the nodes of a task work in, apart from the folder of the task itself. The hourly clean-up takes them away
// once the task is over. One that has failed may still go on, and then it needs what lies in there and nowhere else.
//
// PURE: the run rows only.

import type { NodeRunRole } from './nodeRunRole'
import { runsByPlace } from './runsByPlace'
import { hasWrapperToTakeUp, type WrapperRun } from './wrapperBody'
import { isStillToBeMerged } from './wrapperOpening'

/**
 * Whether a task that has failed needs these folders when it goes on: a wrapper is taken up where it stopped, or a node has
 * changes that are not merged yet. An agent that has asked is one of those, for the next drive takes over what it had written
 * by then, and so is a node whose merge a person settles.
 *
 * `outermost`: the runs outside of all wrappers, which tell for what is in them. The turns of a workgroup do not count: nobody
 * can have one go on that has failed.
 */
export function needsNodeFolders(
  outermost: readonly (WrapperRun & { readonly role: NodeRunRole | null })[],
): boolean {
  const nodes = outermost.filter(({ role }) => role === 'node-attempt')
  const runs = runsByPlace(nodes)
  return (
    hasWrapperToTakeUp(outermost.filter(({ role }) => role === 'container')) ||
    nodes.some((run) => isStillToBeMerged(run) && runs.newestAt(run) === run)
  )
}
