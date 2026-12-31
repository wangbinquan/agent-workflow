// What runs again by itself once some nodes have run again, and which wrappers start over for that.
//
// What is still to run waits for all that is before it on the canvas, and runs then. But for a node that has finished, to be
// behind another one is not enough. The scheduler starts it again when something has run again that its last run has read, and
// a finished wrapper when that is something its body had read (`isNodeRunFresh`). A sync of the workflow can put a node, or
// only an edge, in front of what has finished by then: that has not read the new node, and does not follow when it has run.
// Whoever took it for a follower left it without a rerun: the answer to its question was never heard, and the task ended as if
// nothing had been asked.
//
// PURE: the definition and the run rows. The scheduler's side of it: `engine/scope/dagFrontier.ts` and `wrapperOpening.ts`.
//
// Locks: tests/rerun-out-of-reach.test.ts.

import { isWrapperKind } from '@agent-workflow/shared'
import type { NodeRunStatus } from '@agent-workflow/shared'
import { TOP, type NodePlaces } from './nodePlaces'
import { bodyFrameOf, goesOnInside, isOpenWrapperRun, isOver } from './wrapperBody'
import type { OpenableWrapperRun } from './wrapperOpening'

export interface RunsAgain {
  /** The nodes that run once those are done, and the wrappers around everything that runs. */
  readonly nodes: ReadonlySet<string>
  /** The wrappers that begin a new body instead of going on: everything in them runs anew. */
  readonly startOver: ReadonlySet<string>
}

/** A node whose newest run is one of these is started again in any case, whatever that has read. */
const RUNS_ANYWAY: ReadonlySet<NodeRunStatus> = new Set([
  'pending',
  'interrupted',
  'failed',
  'canceled',
])

/** @param first the nodes that run again. One in a wrapper that is over does not: its run waits there, and starts nothing. */
export function runsAgainAfter<R extends OpenableWrapperRun>(
  first: Iterable<string>,
  places: NodePlaces<R>,
): RunsAgain {
  const { definition, runs, kindOf, wrappersAround, runsAround } = places
  /** Everything that runs: those, and whoever follows. */
  const again = new Set([...first].filter((nodeId) => !runsAround(nodeId).some(isOver)))
  const nodes = new Set<string>()
  const startOver = new Set<string>()
  const follows = (nodeId: string): void => {
    again.add(nodeId)
    nodes.add(nodeId)
  }

  /** The newest run of a node where the scheduler comes to it then. Undefined: it has none there. Null: nobody comes to it. */
  const runThere = (nodeId: string): R | undefined | null => {
    let frame = TOP
    for (const wrapper of wrappersAround(nodeId)) {
      const around = runs.newestAt({ nodeId: wrapper, ...frame })
      if (around === undefined || startOver.has(wrapper)) return undefined
      // One that has finished is started for something in it, or for what it has read.
      if (!goesOnInside(around) || (around.status === 'done' && !again.has(wrapper))) return null
      frame = bodyFrameOf(around, runs, kindOf(wrapper))
    }
    return runs.newestAt({ nodeId, ...frame })
  }

  const runsAfterThem = (nodeId: string): boolean => {
    const newest = runThere(nodeId)
    if (newest === null || newest?.status === 'exhausted') return false
    if (newest !== undefined && places.readBy(newest).some((other) => again.has(other))) return true
    const isStillToRun =
      newest === undefined ||
      RUNS_ANYWAY.has(newest.status) ||
      (isWrapperKind(kindOf(nodeId)) && isOpenWrapperRun(newest)) ||
      places.ranAgainSince(newest).length > 0
    return isStillToRun && [...again].some((other) => places.waitsFor(nodeId).has(other))
  }

  /** Of a wrapper that is started: could it not go on anyway, or has it ended, and read one of them? */
  const startsOver = (run: R): boolean => {
    const outdatedBy = places.readBy(run).filter((other) => again.has(other))
    // Its branch was not taken. That is judged anew for what it has read, and for nothing else.
    if (run.status === 'skipped')
      return outdatedBy.length > 0 || places.ranAgainSince(run).length > 0
    if (places.startsOver(run)) return true
    const reads = places.bodyReads(run.nodeId)
    return !isOpenWrapperRun(run) && outdatedBy.some((other) => reads.has(other))
  }

  // Each step may bring others with it, or make a wrapper start over, and then what did not follow before does after all.
  for (let known = -1; known !== nodes.size + startOver.size; ) {
    known = nodes.size + startOver.size
    for (const nodeId of again) wrappersAround(nodeId).forEach(follows)
    for (const { id, kind } of definition.nodes) {
      if (runsAfterThem(id)) follows(id)
      if (!isWrapperKind(kind) || !again.has(id)) continue
      const newest = runThere(id)
      if (newest !== undefined && newest !== null && startsOver(newest)) startOver.add(id)
    }
  }
  return { nodes, startOver }
}
