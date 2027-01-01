// Which run a wrapper works on when it is started: the one that it has left open, one that goes on with the body of the
// run that had finished, or one that starts anew. The ledger (`engine/wrapper/wrapperRunLedger.ts`) carries it out.
//
// PURE: the definition and the run rows.

import { isMergeStateSettled } from '@agent-workflow/shared'
import type { NodeRunStatus, WorkflowDefinition } from '@agent-workflow/shared'
import { readsAreCurrent } from './consumedInputs'
import type { Place, RunsByPlace } from './runsByPlace'
import {
  fitsItsBody,
  hasDeadEnd,
  isOpenWrapperRun,
  isTakenUpAfterFailure,
  wrapperBodyRunId,
  type WrapperRun,
} from './wrapperBody'

export interface OpenableWrapperRun extends WrapperRun {
  readonly consumedUpstreamRunsJson: string | null
}

type WhichRun<R extends OpenableWrapperRun> =
  | {
      readonly kind: 'take-up'
      readonly run: R
      /**
       * It has no folder of its own, or has brought back what was in it. So it sees what is around it now, and that is what
       * it reads from here on. One that has a folder still goes on with what it has read.
       */
      readonly readsAnew: boolean
    }
  | { readonly kind: 'go-on'; readonly from: R }
  | { readonly kind: 'start-anew' }

export type WrapperOpening<R extends OpenableWrapperRun> = WhichRun<R> & {
  readonly leftBehind: LeftBehind<R>
}

/** The runs of this wrapper that are given up, and what is in their bodies, at any depth: what of it is still open. */
export interface LeftBehind<R extends OpenableWrapperRun> {
  /** Has not begun, or waits for a person. */
  readonly notEnded: readonly R[]
  /** Has run, and still has to be merged, by a person or after a stop. */
  readonly notMerged: readonly R[]
}

/**
 * @param reads by node outside, the run that the body would read now. Null for a fan-out: it finds the parts that it can
 *   use again by itself, and never goes on with a body as it is.
 */
export function wrapperOpening<R extends OpenableWrapperRun>(
  place: Place,
  runs: RunsByPlace<R>,
  definition: WorkflowDefinition,
  reads: Readonly<Record<string, string>> | null,
): WrapperOpening<R> {
  const opening = whichRun(place, runs, definition, reads)
  const worksOn =
    opening.kind === 'start-anew'
      ? null
      : wrapperBodyRunId(opening.kind === 'take-up' ? opening.run : opening.from, runs)
  const givenUp =
    reads === null
      ? []
      : runs
          .at(place)
          .filter((run) => wrapperBodyRunId(run, runs) !== worksOn)
          .flatMap((run) => [run, ...runs.within(run.id)])
  return {
    ...opening,
    leftBehind: {
      notEnded: givenUp.filter(({ status }) => NOT_ENDED.has(status)),
      notMerged: givenUp.filter(isStillToBeMerged),
    },
  }
}

/**
 * Would the wrapper start anew if it were started now? `run` is the newest one in its place, and `reads` as above. For who
 * tells what becomes of a wrapper before anybody has asked for something in it.
 */
export const wouldStartAnew = <R extends OpenableWrapperRun>(
  run: R,
  runs: RunsByPlace<R>,
  definition: WorkflowDefinition,
  reads: Readonly<Record<string, string>> | null,
): boolean => whichRun(run, runs, definition, reads).kind === 'start-anew'

function whichRun<R extends OpenableWrapperRun>(
  place: Place,
  runs: RunsByPlace<R>,
  definition: WorkflowDefinition,
  reads: Readonly<Record<string, string>> | null,
): WhichRun<R> {
  const readsTheSame = (run: R) =>
    reads === null || readsAreCurrent(run.consumedUpstreamRunsJson, (nodeId) => reads[nodeId])
  const takeUp = (run: R): WhichRun<R> => ({
    kind: 'take-up',
    run,
    readsAnew: reads !== null && isMergeStateSettled(run.mergeState),
  })

  const newest = runs.newestAt(place)
  // One that was given up has lost its folder (`WrapperFolderGone`).
  if (newest !== undefined && newest.mergeState !== 'abandoned') {
    if (isOpenWrapperRun(newest)) return takeUp(newest)
    const canGoOn = readsTheSame(newest) && fitsItsBody(newest, runs, definition)
    if (isTakenUpAfterFailure(newest) && canGoOn && !hasDeadEnd(newest, runs, definition))
      return takeUp(newest)
    // Nothing before it has changed. It was started only because a node in its body is to run again (`unfinishedBodyRun`).
    if (newest.status === 'done' && canGoOn && reads !== null)
      return { kind: 'go-on', from: newest }
  }
  return { kind: 'start-anew' }
}

/** One that is at work is not among them: it writes its own end. */
const NOT_ENDED: ReadonlySet<NodeRunStatus> = new Set([
  'pending',
  'awaiting_human',
  'awaiting_review',
])

/**
 * Is the agent of this run at work? It is as soon as it has a folder of its own; one that waits for its turn has none. An
 * agent that outlives its service waits with its folder for the next one, which goes on with it.
 */
export function isAgentAtWork({
  status,
  mergeState,
}: Pick<OpenableWrapperRun, 'status' | 'mergeState'>): boolean {
  return status === 'running' || (status === 'pending' && mergeState === 'isolating')
}

/** A run whose change has not reached the folder around it, although nothing is left to do but that. */
export function isStillToBeMerged({ status, mergeState }: WrapperRun): boolean {
  return (
    mergeState === 'conflict-human' ||
    mergeState === 'pending-merge' ||
    (mergeState === 'isolating' && status === 'done')
  )
}
