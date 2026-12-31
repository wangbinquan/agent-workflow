// Who stands aside. An open wrapper works in a folder of its own, so nobody else sees yet what it has changed. When a node
// in front of it is to run again, that node needs the complete code: the wrapper brings back what it has first, the node
// runs, and the wrapper goes on from what that leaves, with the same run and in the same round.
//
// This is the one judgement of it. The scheduler asks it at every step (`engine/scope/dagFrontier.ts`), and the question
// board before a question is sent, to say what will happen (`rerunReach.ts`).
//
// PURE: the definition and the run rows.

import { isMergeStateSettled, isWrapperKind } from '@agent-workflow/shared'
import type { WorkflowDefinition } from '@agent-workflow/shared'
import type { Place, RunsByPlace } from './runsByPlace'
import { hasEnded, isOpenWrapperRun, type WrapperRun } from './wrapperBody'
import { nodesBefore } from './wrapperGraph'
import { hasHandedOver } from './wrapperProgress'

export type WrapperInTheWay<R extends WrapperRun> = {
  readonly nodeId: string
  /** Every node that lies before it, over any number of steps: none of them runs until the wrapper is out of the way. */
  readonly before: ReadonlySet<string>
} & (
  | {
      /** It has to stop, or to end, first. */
      readonly because: 'at-work'
    }
  | {
      /**
       * 'holds-work': it has to bring back what it has. 'merge-with-a-person': somebody settles its merge in its folder, and
       * nothing may touch that until they are done.
       */
      readonly because: 'holds-work' | 'merge-with-a-person'
      readonly run: R
    }
)

/**
 * The open wrappers of one level that a node in front of them has to wait for.
 *
 * @param newest by node, the newest run in the round that the level is in.
 * @param atWork nodes that somebody is running, whatever their runs say already.
 */
export function wrappersInTheWay<R extends WrapperRun>(
  newest: ReadonlyMap<string, R>,
  definition: WorkflowDefinition,
  atWork: ReadonlySet<string> = new Set(),
): readonly WrapperInTheWay<R>[] {
  const found: WrapperInTheWay<R>[] = []
  for (const { id: nodeId, kind } of definition.nodes) {
    if (!isWrapperKind(kind)) continue
    const run = newest.get(nodeId)
    if (atWork.has(nodeId) || run?.status === 'running')
      found.push({ nodeId, before: nodesBefore(nodeId, definition), because: 'at-work' })
    else if (run !== undefined && (isMergeWithAPerson(run) || holdsWork(run)))
      found.push({
        nodeId,
        before: nodesBefore(nodeId, definition),
        because: isMergeWithAPerson(run) ? 'merge-with-a-person' : 'holds-work',
        run,
      })
  }
  return found
}

/**
 * An open wrapper run with something that is not brought back yet, or that waits for a person. The merge tells, not the
 * status: one that has stood aside is `pending`, and `canceled` with its task like one that has not.
 */
export function holdsWork(
  run: Pick<WrapperRun, 'status' | 'mergeState' | 'supersededByReview'>,
): boolean {
  if (!isOpenWrapperRun(run) || run.mergeState === 'abandoned') return false
  return (
    run.status === 'awaiting_human' ||
    run.status === 'awaiting_review' ||
    !isMergeStateSettled(run.mergeState)
  )
}

/**
 * An open wrapper run that has stood aside: all it has is brought back, and it waits until the nodes before it are done.
 * Nobody is at work on it, so it does not go down with a service that is stopped meanwhile.
 */
export function waitsAside(run: Pick<WrapperRun, 'status' | 'mergeState'>): boolean {
  return run.status === 'pending' && run.mergeState === 'merged'
}

/**
 * The merge of this run waits for a person: the run of a node is done then, and that of a wrapper waits with it. Not when a
 * wrapper run was canceled or cut short meanwhile: nobody is at it any more, and it is merged once more.
 */
export function isMergeWithAPerson(run: Pick<WrapperRun, 'status' | 'mergeState'>): boolean {
  return (
    run.mergeState === 'conflict-human' &&
    (run.status === 'awaiting_human' || run.status === 'done')
  )
}

/**
 * Whether half of the work of the wrapper in this place lies in the folder around it: it has brought something back, and no
 * run of it there has ended since. One that has failed has not ended the work, neither has one that a review has replaced
 * while it was open, nor the one that started anew after it.
 */
export function hasLeftUnendedWork<R extends WrapperRun>(
  place: Place,
  runs: RunsByPlace<R>,
): boolean {
  let half = false
  for (const run of runs.at(place)) {
    if (run.status === 'skipped' || hasEnded(run)) half = false
    else if (hasHandedOver(run.wrapperProgressJson)) half = true
  }
  return half
}
