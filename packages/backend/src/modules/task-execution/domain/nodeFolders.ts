// The folders that the nodes of a task work in, apart from the folder of the task itself. The hourly clean-up takes them away
// once the task is over. One that has failed may still go on, and then it needs what lies in there and nowhere else.
//
// PURE: the run rows only.

import { isClarifyRerunCause } from '@agent-workflow/shared'
import type { NodeRunRole } from './nodeRunRole'
import { runsByPlace } from './runsByPlace'
import { hasWrapperToTakeUp, type WrapperRun } from './wrapperBody'
import { isStillToBeMerged } from './wrapperOpening'

/**
 * Whether a task that has failed needs these folders when it goes on: a wrapper is taken up where it stopped, or a node has
 * changes that are not merged yet. A node whose merge a person settles is one of those, and so is an agent that has asked: it
 * goes on in its folder once it is told the answer. When it has been told and has not begun yet, its newest run has no folder,
 * and the one that it goes on in belongs to the run before.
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
    nodes.some(
      (run) => runs.newestAt(run) === run && (isStillToBeMerged(run) || goesOnAfterAnswer(run)),
    )
  )
}

const goesOnAfterAnswer = ({ status, rerunCause }: WrapperRun): boolean =>
  status === 'pending' && isClarifyRerunCause(rerunCause)
