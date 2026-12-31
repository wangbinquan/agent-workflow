// The body of a wrapper run: the runs of the wrapper's nodes, round by round. They carry the id of the wrapper run that has
// started the body. When a wrapper has finished, a person may still want a node in it to run again: they give it a question,
// repeat it, or send a document back. The wrapper goes on then. It gets another run, so that everything behind it is out of
// date as after any other rerun, and that run takes the body over: the runs in it stay where they are.
//
// So whoever looks for the body of a wrapper run asks here for its id (`wrapperBodyRunId`) and for its round
// (`stoppedRound`), or for both (`bodyFrameOf`).
//
// PURE: the definition and the run rows. Who acts on it: `engine/scope/dagFrontier.ts` (when a wrapper goes on),
// `wrapperOpening.ts` (with which run), `rerunReach.ts` (what becomes of a rerun inside a wrapper).

import {
  canonicalJson,
  isMergeStateSettled,
  isWrapperKind,
  readContinueOnMaxIterations,
} from '@agent-workflow/shared'
import type {
  NodeKind,
  NodeRunStatus,
  RerunCause,
  WorkflowDefinition,
  WorkflowEdge,
} from '@agent-workflow/shared'
import { sha256Hex } from '@/platform/contracts/hash'
import { runsByPlace, type PlacedRun, type RunsByPlace } from './runsByPlace'
import type { Frame } from './runSelection/slots'
import { innerNodeIdsOf, wrapperInnerDescendants } from './wrapperGraph'
import {
  decodeWrapperProgress,
  hasHandedOver,
  readWrapperRevivalIteration,
} from './wrapperProgress'

/** The cause of a wrapper run that goes on with the body of the run before it. */
export const WRAPPER_GOES_ON = 'wrapper-goes-on' satisfies RerunCause

/** What tells which run goes on from which. */
export interface RunWithCause extends PlacedRun {
  readonly rerunCause: string | null
}

/** And in which round of its body it is. */
export interface RunWithRound extends RunWithCause {
  readonly wrapperProgressJson: string | null
}

/** All that the rules about wrappers read of a run. */
export interface WrapperRun extends RunWithRound {
  readonly status: NodeRunStatus
  readonly mergeState: string | null
  readonly supersededByReview: string | null
}

/** The run that this one goes on from: the one right before it in its place. Null when it has started its body itself. */
export function goesOnFrom<R extends RunWithCause>(run: R, runs: RunsByPlace<R>): R | null {
  if (run.rerunCause !== WRAPPER_GOES_ON) return null
  return (
    runs
      .at(run)
      .filter((other) => other.seq < run.seq)
      .at(-1) ?? null
  )
}

/** The id that the runs of the body carry: this run's own, or that of the one which has started the body it goes on with. */
export function wrapperBodyRunId<R extends RunWithCause>(run: R, runs: RunsByPlace<R>): string {
  const from = goesOnFrom(run, runs)
  return from === null ? run.id : wrapperBodyRunId(from, runs)
}

/** The round of its body that a wrapper run begins with: a loop that goes on does so where the run before it stopped. */
export function firstRound<R extends RunWithRound>(
  run: R,
  runs: RunsByPlace<R>,
  kind: NodeKind | undefined,
): number {
  if (kind !== 'wrapper-loop') return run.iteration
  const from = goesOnFrom(run, runs)
  return from === null ? 0 : stoppedRound(from, runs, kind)
}

/**
 * The round of its body that a wrapper run is in, or has stopped in. A loop counts its own rounds and writes down where it
 * is; the body of the others is in the round that they are in themselves.
 */
export function stoppedRound<R extends RunWithRound>(
  run: R,
  runs: RunsByPlace<R>,
  kind: NodeKind | undefined,
): number {
  const written =
    kind === 'wrapper-loop' ? readWrapperRevivalIteration(run.wrapperProgressJson) : null
  return written ?? firstRound(run, runs, kind)
}

/** Where the nodes of a wrapper run now, or ran last: in this round of the body of its run. */
export function bodyFrameOf<R extends RunWithRound>(
  run: R,
  runs: RunsByPlace<R>,
  kind: NodeKind | undefined,
): Frame {
  return {
    containerRunId: wrapperBodyRunId(run, runs),
    iteration: stoppedRound(run, runs, kind),
  }
}

/**
 * Whether the scheduler looks here when it drives the wrappers around this run: each of them is in this round of this body
 * still. In a round before, or in the body of a run that another one has replaced, nothing is started any more.
 */
export function isWhereItsNodeRunsNow<R extends RunWithRound>(
  run: R,
  runs: RunsByPlace<R>,
  definition: WorkflowDefinition,
): boolean {
  if (run.containerRunId === null) return true
  const madeBy = runs.byId(run.containerRunId)
  const around = madeBy === undefined ? undefined : runs.newestAt(madeBy)
  if (around === undefined) return false
  const kind = definition.nodes.find((node) => node.id === around.nodeId)?.kind
  const { containerRunId, iteration } = bodyFrameOf(around, runs, kind)
  return (
    containerRunId === run.containerRunId &&
    iteration === run.iteration &&
    isWhereItsNodeRunsNow(around, runs, definition)
  )
}

/**
 * The round that a loop's run does not reach any more; rounds count from 0. A run may go `maxIterations` rounds, and one
 * that goes on has as many again from the round that it begins with. A loop that may end with its rounds used up gets no
 * new ones: it has what was left of them, and ends the round that it is in.
 */
export function loopRoundLimit(
  loop: { readonly maxIterations: number; readonly continueOnMaxIterations: boolean },
  firstRoundOfTheRun: number,
): number {
  return loop.continueOnMaxIterations
    ? Math.max(loop.maxIterations, firstRoundOfTheRun + 1)
    : firstRoundOfTheRun + loop.maxIterations
}

/**
 * The newest run of each node in the round that a git or loop wrapper is in or has stopped in, in the order of its nodes.
 * One that was put into an inner wrapper later, by a sync of the workflow, has its run here as well.
 */
function lastRoundOf<R extends WrapperRun>(
  wrapperRun: R,
  runs: RunsByPlace<R>,
  definition: WorkflowDefinition,
): readonly R[] {
  const kind = definition.nodes.find((node) => node.id === wrapperRun.nodeId)?.kind
  if (kind !== 'wrapper-git' && kind !== 'wrapper-loop') return []
  const frame = bodyFrameOf(wrapperRun, runs, kind)
  return [...wrapperInnerDescendants(wrapperRun.nodeId, definition)].flatMap(
    (nodeId) => runs.newestAt({ nodeId, ...frame }) ?? [],
  )
}

/**
 * The run that a finished wrapper still has to end, at any depth; the first one in the order of its nodes. A body is over
 * only when every node in it is done or skipped. So there is such a run only if somebody asked for it afterwards.
 */
export function unfinishedBodyRun<R extends WrapperRun>(
  wrapperRun: R,
  runs: RunsByPlace<R>,
  definition: WorkflowDefinition,
): R | null {
  for (const run of lastRoundOf(wrapperRun, runs, definition)) {
    if (run.status === 'skipped') continue
    const unfinished = run.status === 'done' ? unfinishedBodyRun(run, runs, definition) : run
    if (unfinished !== null) return unfinished
  }
  return null
}

/** The runs that a wrapper keeps when it goes on in the round that this run of it is in, at any depth. */
export const keptRuns = <R extends WrapperRun>(
  wrapperRun: R,
  runs: RunsByPlace<R>,
  definition: WorkflowDefinition,
): readonly R[] =>
  lastRoundOf(wrapperRun, runs, definition).flatMap((run) => [
    run,
    ...keptRuns(run, runs, definition),
  ])

const OPEN: ReadonlySet<NodeRunStatus> = new Set([
  'pending',
  'running',
  'awaiting_human',
  'awaiting_review',
  'interrupted',
  'canceled',
])

/** A wrapper run that has not ended: the wrapper takes it up again. A review that sends it back has a new one written. */
export function isOpenWrapperRun(run: Pick<WrapperRun, 'status' | 'supersededByReview'>): boolean {
  return OPEN.has(run.status) && run.supersededByReview === null
}

/**
 * A wrapper run that has ended and brought back all its work. A review may have sent the wrapper back since: that puts an end
 * to an open run as well, which has not.
 */
export function hasEnded(
  run: Pick<WrapperRun, 'status' | 'mergeState' | 'supersededByReview' | 'wrapperProgressJson'>,
): boolean {
  if (run.status === 'done') return true
  if (run.supersededByReview === null || !isMergeStateSettled(run.mergeState)) return false
  const progress = decodeWrapperProgress(run.wrapperProgressJson, () => {})
  return progress !== null && progress.merging?.handsOver !== true
}

/**
 * A wrapper run that has failed and is not over. What its body has done since the wrapper had finished, or since it stood
 * aside, lies only in the folder of this run, and the node that was asked has heard its question already. So it is taken up
 * where it stopped as well, as long as that leads anywhere (`wrapperOpening.ts`).
 */
export function isTakenUpAfterFailure(
  run: Pick<WrapperRun, 'status' | 'rerunCause' | 'wrapperProgressJson'>,
): boolean {
  return (
    run.status === 'failed' &&
    (run.rerunCause === WRAPPER_GOES_ON || hasHandedOver(run.wrapperProgressJson))
  )
}

/** A wrapper run that nothing goes on in any more: its branch was not taken, or it has used up its rounds. */
export const isOver = ({ status }: Pick<WrapperRun, 'status'>): boolean =>
  status === 'skipped' || status === 'exhausted'

/**
 * A rerun in the body of this wrapper run is reached: it is open, or has finished and goes on for that. One that has failed
 * starts anew instead, unless it is taken up where it stopped.
 */
export const goesOnInside = (run: WrapperRun): boolean =>
  isOpenWrapperRun(run) || run.status === 'done' || isTakenUpAfterFailure(run)

/**
 * Whether a task that has failed would take up one of these wrapper runs where it stopped. The wrappers around all others
 * tell: when one of them starts anew, so does all that is in it.
 */
export function hasWrapperToTakeUp<
  R extends PlacedRun &
    Pick<WrapperRun, 'status' | 'rerunCause' | 'wrapperProgressJson' | 'supersededByReview'>,
>(outermost: readonly R[]): boolean {
  const runs = runsByPlace(outermost)
  return outermost.some(
    (run) => runs.newestAt(run) === run && (isOpenWrapperRun(run) || isTakenUpAfterFailure(run)),
  )
}

/**
 * Something in the last round of a body ends every attempt to go on with it: a loop has used up its rounds, or the change
 * of a node could not be merged. Nothing starts either of them again.
 */
export function hasDeadEnd<R extends WrapperRun>(
  wrapperRun: R,
  runs: RunsByPlace<R>,
  definition: WorkflowDefinition,
): boolean {
  return lastRoundOf(wrapperRun, runs, definition).some(
    (run) =>
      run.status === 'exhausted' ||
      (run.status === 'done' && run.mergeState === 'merge-failed') ||
      ((isOpenWrapperRun(run) || isTakenUpAfterFailure(run)) && hasDeadEnd(run, runs, definition)),
  )
}

/** How a wrapper is drawn; its nodes are compared by themselves. */
const NOT_A_SETTING: ReadonlySet<string> = new Set(['title', 'position', 'size', 'nodeIds'])

/**
 * What of the workflow a body depends on, as a digest: the settings of the wrapper, its nodes, and the edges among them,
 * from its inputs to them, and to the wrapper itself. A body goes on only in the wrapper that it was made for. What the
 * nodes are told does not count, nor do the edges that leave the wrapper or lead from outside straight to a node in it.
 */
export function wrapperStructure(definition: WorkflowDefinition, wrapperId: string): string {
  const wrapper = definition.nodes.find((node) => node.id === wrapperId)
  const nodeIds = [...innerNodeIdsOf(wrapper)].sort()
  const inBody = ({ source, target, boundary }: WorkflowEdge) =>
    target.nodeId === wrapperId ||
    (nodeIds.includes(target.nodeId) &&
      (nodeIds.includes(source.nodeId) ||
        (source.nodeId === wrapperId && boundary === 'wrapper-input')))
  return sha256Hex(
    canonicalJson({
      settings: {
        ...Object.fromEntries(
          Object.entries(wrapper ?? {}).filter(([key]) => !NOT_A_SETTING.has(key)),
        ),
        // The page writes it down once somebody has touched the switch; until then it is off without a word.
        continueOnMaxIterations: readContinueOnMaxIterations(wrapper ?? {}),
      },
      nodeIds,
      edges: definition.edges
        .filter(inBody)
        .map(
          ({ source, target, boundary }) =>
            `${source.nodeId}.${source.portName}->${target.nodeId}.${target.portName}|${boundary ?? ''}`,
        )
        .sort(),
    }),
  )
}

/**
 * Whether the wrapper still looks as it did when the body of this run was made. Where that was not written down, it does,
 * unless there is a wrapper in it that has never run in this body: one that had finished had run them all.
 */
export function fitsItsBody<R extends WrapperRun>(
  run: R,
  runs: RunsByPlace<R>,
  definition: WorkflowDefinition,
): boolean {
  const made = decodeWrapperProgress(run.wrapperProgressJson, () => {})?.structure
  if (made !== undefined) return made === wrapperStructure(definition, run.nodeId)
  const nodes = new Map(definition.nodes.map((node) => [node.id, node]))
  const wrapper = nodes.get(run.nodeId)
  const frame = bodyFrameOf(run, runs, wrapper?.kind)
  return innerNodeIdsOf(wrapper).every(
    (nodeId) =>
      !isWrapperKind(nodes.get(nodeId)?.kind) || runs.newestAt({ nodeId, ...frame }) !== undefined,
  )
}
