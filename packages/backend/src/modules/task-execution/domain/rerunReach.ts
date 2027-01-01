// Whether anything comes of a rerun that is asked for from outside the scheduler, and where it has to wait.
//
// An answer, a question that a person gives to a node, and a review that is sent back ask for a rerun with a run that
// waits; the nodes behind it are to follow by themselves. The scheduler looks at the runs of a wrapper's body only while it
// drives that wrapper, and then only at those of the round that the wrapper is in. So such a run waits where the scheduler
// comes next (`openFrameAround`): in the round that is open around its node now, or in the last one of a wrapper that has
// finished, which goes on for it (`wrapperBody.ts`). The node's newest run may be in an earlier one: since then a loop has
// gone round again, or a wrapper has started anew.
//
// And there are cases in which nothing comes of it (`outOfReach`):
//
//   · 'in-a-fan-out': each part of a fan-out gets one item and what all of them share. No node in it reads a question.
//   · 'will-not-rerun': the branch of the node, or of a wrapper around it, was not taken: its rerun is skipped for the same
//     reason as the last time. Or a loop around it has used up its rounds.
//
// Such a node runs again all the same, with what it was asked, when
//   · a loop around it is open and has another round to go, or a wrapper around it failed and starts anew when the task
//     goes on;
//   · a wrapper around it starts over, as it does when something runs again that it has read (`runsAgain.ts`). One that is
//     open does not: it goes on in its round with whatever has changed for the nodes in it;
//   · its own branch was not taken, and something before it ran later or is still to run.
// A loop that has used up its rounds stays as it is, whatever runs again before it: only a person starts that one anew.
//
// PURE: the definition and the run rows. The scheduler's side of it: `engine/scope/dagFrontier.ts` and
// `wrapperOpening.ts`.
//
// Locks: tests/rerun-out-of-reach.test.ts.

import { isMergeStateSettled, readContinueOnMaxIterations } from '@agent-workflow/shared'
import type {
  WorkflowDefinition,
  WorkflowNode,
  WrapperGoesOn,
  WrapperStartsOver,
  WrapperWaitsFor,
} from '@agent-workflow/shared'
import { nodePlaces, TOP, type NodePlaces } from './nodePlaces'
import { runsAgainAfter } from './runsAgain'
import type { Frame } from './runSelection/slots'
import { isMergeWithAPerson, wrappersInTheWay } from './steppingAside'
import {
  bodyFrameOf,
  firstRound,
  goesOnInside,
  isOpenWrapperRun,
  isOver,
  loopRoundLimit,
  stoppedRound,
  unfinishedBodyRun,
} from './wrapperBody'
import { nodesBefore } from './wrapperGraph'
import { isAgentAtWork, isStillToBeMerged, type OpenableWrapperRun } from './wrapperOpening'

export type RerunOutOfReach =
  | {
      readonly reason: 'in-a-fan-out'
      readonly nodeId: string
      readonly wrapperNodeId: string
    }
  | {
      readonly reason: 'will-not-rerun'
      readonly nodeId: string
      /** The outermost wrapper that nothing goes on in any more; null when it is the node's own branch that was not taken. */
      readonly wrapperNodeId: string | null
    }

/** What the nodes of a task are to hear, beside the one question that somebody is about to send. */
export interface OtherQuestions {
  /** The nodes that are sent something along with it, whatever else is sent. */
  readonly sentAlong: ReadonlySet<string>
  /** The nodes with a question that holds them back: neither they nor what is behind them goes on before it is sent. */
  readonly heldBack: ReadonlySet<string>
  /** The runs that have asked something and have no answer yet: that holds their nodes back as well. */
  readonly askingRunIds: ReadonlySet<string>
  /** The nodes of all other questions that can be sent together with it. */
  readonly canBeSent: ReadonlySet<string>
}

/** The newest run of a node in the place where that one runs now. */
export interface LastRun {
  readonly id: string
  /**
   * Its agent has ended, and its change is not in the folder around it: the service stopped before the merge, or that waits
   * for a person, or it broke off. Another run would take its place, and the change would be lost.
   */
  readonly isNotMerged: boolean
  /**
   * Its agent is at work, or its change is on the way into the folder around it: now, or as soon as the task goes on after a
   * stop of the service. Another run would take its place, and what it does would be lost. A run that has asked something
   * looks the same, which is for the caller to know: its change stays where it is until it has its answer.
   */
  readonly isAtWork: boolean
  /** Its change is not in the folder around it, and a person has to bring it in. */
  readonly isMergeWithAPerson: boolean
  /** It waits for its turn, without a folder of its own yet. What its node is sent now, it reads when it begins. */
  readonly isYetToBegin: boolean
}

export interface RerunReach {
  /**
   * The first rerun of a batch that nothing would come of, or null. `nodes`: every node that is to run again. `given`:
   * those that somebody gave a question to (an asker's own answers go back to where it asked). `startable`: the nodes
   * that somebody can still start in another way.
   */
  outOfReach(batch: {
    readonly nodes: ReadonlySet<string>
    readonly given: ReadonlySet<string>
    readonly startable: ReadonlySet<string>
  }): RerunOutOfReach | null
  /**
   * The round that is open around a node now, or that a wrapper which has finished goes on in; the top for a node that no
   * wrapper is around. Null when there is none: a wrapper around it is over there, has failed or has not started yet. And
   * in a fan-out: that hands its body out in parts, and each part has runs of its own.
   *
   * A sync may put a wrapper around the node into one that has finished. That one is asked for then, in its last round: it
   * starts anew for what waits there, and comes to the node in its new body.
   */
  openFrameAround(nodeId: string): Frame | null
  /** Null when the node has not run where it runs now, or runs nowhere now (`openFrameAround`). */
  lastRun(nodeId: string): LastRun | null
  /**
   * Does the node's rerun wait for a wrapper around it to start anew? That one is over in the round that is open around
   * it now. So nobody has to wait for this rerun: it may start in the next round of a loop, or never.
   */
  waitsForItsWrapper(nodeId: string): boolean
  /**
   * The nodes that a rerun of this one waits for, as long as they are to run or have a question that is not sent yet: those
   * before it, and those before a wrapper around it, which stands aside for them or goes on behind them.
   */
  waitsFor(nodeId: string): ReadonlySet<string>
  /**
   * Those of some nodes that are to run again which get a rerun of their own. The others wait for one of those, and run by
   * themselves behind it. Not everyone who waits for a node does that: one that has run before a sync put that node in front
   * of it has not read it (`runsAgain.ts`). Nor does everyone wait who runs again behind it (`stillInFront`).
   */
  needARerun(nodes: ReadonlySet<string>): ReadonlySet<string>
  /**
   * Has the node never run, and is the wrapper that it is in over and done? A sync has put it there then. Nothing that goes
   * on in that wrapper comes to it, unless a node before it runs again.
   */
  isNewInAFinishedWrapper(nodeId: string): boolean
  /**
   * The open wrappers that bring back what they have changed before the node runs again: those behind it, and those behind
   * a wrapper around it, which come first. Never a fan-out: it has no folder of its own, and so nothing to bring back.
   */
  stepsAsideFor(nodeId: string): readonly string[]
  /**
   * Is the node done anew in a new body once these nodes have run again? A wrapper around it that is not open any more has
   * read what one of them does, or what ran again since, or a sync has changed its structure.
   */
  isInANewBodyAfter(nodeId: string, runAgain: ReadonlySet<string>): boolean
  /**
   * What goes on when the node is sent a question: the wrappers around it that have finished. Null when none of them has,
   * and when its rerun is not reached there. Each of them waits for the nodes before it that are still to run: `others`
   * tells which nodes are, beside those that the runs show. It starts over if it has read what one of them does.
   */
  goesOnAround(nodeId: string, others: OtherQuestions): WrapperGoesOn | null
}

/** How often a loop may go round; null for any other node, and for a loop that does not say. */
function roundsOf(node: WorkflowNode | undefined) {
  const maxIterations = (node as { readonly maxIterations?: unknown } | undefined)?.maxIterations
  return node?.kind === 'wrapper-loop' && typeof maxIterations === 'number'
    ? { maxIterations, continueOnMaxIterations: readContinueOnMaxIterations(node) === true }
    : null
}

export function createRerunReach<R extends OpenableWrapperRun>(
  definition: WorkflowDefinition,
  rows: readonly R[],
): RerunReach {
  const places = nodePlaces(definition, rows)
  const { runs, kindOf, wrappersAround, runsAround, waitsFor, placeSeenFrom, ranAgainSince } =
    places
  const nodesById = new Map(definition.nodes.map((node) => [node.id, node]))
  /** By node: its last run (`seq`), wherever that was. */
  const lastRun = new Map<string, number>()
  for (const { nodeId, seq } of rows)
    lastRun.set(nodeId, Math.max(seq, lastRun.get(nodeId) ?? Number.NEGATIVE_INFINITY))

  /**
   * The same, but a run has read only what is still before its node: a sync may have cut an edge since, or turned it round.
   * The node runs again behind such a one as well, but does not wait for it. Should that one fail, the node would be complete
   * with a run that has only asked something, and whoever is behind the node would start with that.
   */
  const stillInFront: NodePlaces<R> = {
    ...places,
    readBy: (run) => places.readBy(run).filter((other) => waitsFor(run.nodeId).has(other)),
  }

  const fanOutAround = (nodeId: string): string | undefined =>
    wrappersAround(nodeId).find((id) => kindOf(id) === 'wrapper-fanout')

  /** An open loop goes round again, unless it has come to the last round that it is allowed. */
  const goesRoundAgain = (run: R): boolean => {
    const node = nodesById.get(run.nodeId)
    if (node?.kind !== 'wrapper-loop' || !isOpenWrapperRun(run)) return false
    const rounds = roundsOf(node)
    return (
      rounds === null ||
      stoppedRound(run, runs, node.kind) + 1 <
        loopRoundLimit(rounds, firstRound(run, runs, node.kind))
    )
  }

  const openFrameAround = (nodeId: string): Frame | null => {
    const wrappers = wrappersAround(nodeId)
    if (wrappers.length === 0) return TOP
    if (fanOutAround(nodeId) !== undefined) return null
    const around = runsAround(nodeId)
    const innermost = around.at(-1)
    if (innermost === undefined || !goesOnInside(innermost)) return null
    return around.length === wrappers.length || innermost.status === 'done'
      ? bodyFrameOf(innermost, runs, kindOf(innermost.nodeId))
      : null
  }

  /** The full rounds that a finished loop may still go when it goes on, after the one that it had ended with. */
  const roundsLeft = (run: R): number => {
    const rounds = roundsOf(nodesById.get(run.nodeId))
    if (rounds === null) return 0
    const stopped = stoppedRound(run, runs, 'wrapper-loop')
    return loopRoundLimit(rounds, stopped) - (stopped + 1)
  }

  /**
   * The node has something to do yet that nobody has to ask it for: its run is to end, or to bring back what it did, or
   * another one follows because something before it has run again.
   */
  const isStillToRun = (newest: R | undefined): boolean =>
    newest !== undefined &&
    (ranAgainSince(newest).length > 0 ||
      (newest.status !== 'skipped' &&
        (newest.status !== 'done' ||
          !isMergeStateSettled(newest.mergeState) ||
          unfinishedBodyRun(newest, runs, definition) !== null)))
  const newestInOpenFrame = (nodeId: string): R | undefined => {
    const frame = openFrameAround(nodeId)
    return frame === null ? undefined : runs.newestAt({ nodeId, ...frame })
  }
  /** The same where the node runs now. A loop that has used up its rounds does nothing more unless somebody asks for it. */
  const runsByItself = (nodeId: string): boolean => {
    const newest = newestInOpenFrame(nodeId)
    return newest?.status !== 'exhausted' && isStillToRun(newest)
  }

  /**
   * What becomes of this finished wrapper when a node in it is to run again. It waits for the nodes before it that are still
   * to run, or have to hear a question first. Then it goes on, unless it has read what one of them does.
   */
  const openingOf = (
    run: R,
    others: OtherQuestions,
  ): Pick<WrapperGoesOn, 'startsOver' | 'waitsFor'> => {
    const { nodeId: wrapperNodeId } = run
    const before = nodesBefore(wrapperNodeId, definition)
    const nodesInFront = definition.nodes.filter(({ id }) => before.has(id))

    const hasNoAnswer = (nodeId: string) =>
      [...others.askingRunIds].some((runId) => {
        const asked = runs.byId(runId)
        return asked?.nodeId === nodeId && runs.newestAt(asked) === asked
      })
    const held = nodesInFront.filter(
      ({ id }) => others.heldBack.has(id) || (hasNoAnswer(id) && !others.sentAlong.has(id)),
    )
    const toRun = nodesInFront.filter(({ id, kind }) => {
      if (others.sentAlong.has(id)) return true
      const place = placeSeenFrom(run, id)
      if (place === null) return false
      const newest = runs.newestAt(place)
      // A sync has put a node there that has no run yet. What somebody enters at the launch is no work to wait for.
      return newest === undefined ? kind !== 'input' : isStillToRun(newest)
    })
    const waitsFor: WrapperWaitsFor | null =
      held[0] !== undefined
        ? { wrapperNodeId, reason: 'waits-for-question', nodeId: held[0].id }
        : toRun[0] !== undefined
          ? { wrapperNodeId, reason: 'waits-for-node', nodeId: toRun[0].id }
          : null

    const comeFirst = [...held, ...toRun].map(({ id }) => id)
    if (!places.startsOver(run) && !runsAgainAfter(comeFirst, places).startOver.has(wrapperNodeId))
      return { startsOver: null, waitsFor }
    return { startsOver: waitsFor ?? whyItStartsOver(run), waitsFor: null }
  }

  /** It would have started over already, had it not waited for something else, or had the task not stopped. */
  const whyItStartsOver = (run: R): WrapperStartsOver => {
    const { nodeId: wrapperNodeId } = run
    const reads = places.bodyReads(wrapperNodeId)
    const ranAgain = ranAgainSince(run)
    const outdatedBy = definition.nodes.find(({ id }) => reads.has(id) && ranAgain.includes(id))
    return outdatedBy === undefined
      ? { wrapperNodeId, reason: 'structure-changed' }
      : { wrapperNodeId, reason: 'node-ran-again', nodeId: outdatedBy.id }
  }

  /** The newest runs of the nodes that stand on one level with this one, in this round of the wrapper around them. */
  const newestBeside = (nodeId: string, frame: Frame): ReadonlyMap<string, R> => {
    const newest = new Map<string, R>()
    for (const { id } of definition.nodes) {
      if (wrappersAround(id).at(-1) !== wrappersAround(nodeId).at(-1)) continue
      const run = runs.newestAt({ nodeId: id, ...frame })
      if (run !== undefined) newest.set(id, run)
    }
    return newest
  }

  return {
    outOfReach({ nodes, given, startable }) {
      const runAgain = new Set([...nodes, ...startable])
      const stillToRun = definition.nodes.map(({ id }) => id).filter(runsByItself)
      const { startOver } = runsAgainAfter([...runAgain, ...stillToRun], places)
      const isBehindOneThatRunsAgain = (nodeId: string, newest: R) =>
        [...nodesBefore(nodeId, definition)].some(
          (other) =>
            runAgain.has(other) || (lastRun.get(other) ?? Number.NEGATIVE_INFINITY) > newest.seq,
        )
      /** Another run of the wrapper begins with a new body. It is started for the question, unless it is over. */
      const startsAnew = (wrapper: string, newest: R): boolean => {
        if (startOver.has(wrapper)) return true
        // One that is only started by itself stays skipped.
        if (newest.status === 'skipped') return false
        return (
          startable.has(wrapper) || (newest.status !== 'exhausted' && places.startsOver(newest))
        )
      }

      const willNotRerun = (nodeId: string): RerunOutOfReach | null => {
        let frame = TOP
        for (const wrapper of wrappersAround(nodeId)) {
          const newest = runs.newestAt({ nodeId: wrapper, ...frame })
          // Not run yet where the wrapper around it is now: that wrapper goes on, and gets there.
          if (newest === undefined || startsAnew(wrapper, newest)) return null
          if (isOver(newest)) return { reason: 'will-not-rerun', nodeId, wrapperNodeId: wrapper }
          if (!goesOnInside(newest) || goesRoundAgain(newest)) return null
          frame = bodyFrameOf(newest, runs, kindOf(wrapper))
        }
        const newest = runs.newestAt({ nodeId, ...frame })
        // The branch of the node itself is judged anew, by whatever is before it now.
        return newest?.status === 'skipped' && !isBehindOneThatRunsAgain(nodeId, newest)
          ? { reason: 'will-not-rerun', nodeId, wrapperNodeId: null }
          : null
      }

      for (const nodeId of given) {
        const fanOut = fanOutAround(nodeId)
        if (fanOut !== undefined) return { reason: 'in-a-fan-out', nodeId, wrapperNodeId: fanOut }
        const found = willNotRerun(nodeId)
        if (found !== null) return found
      }
      return null
    },

    openFrameAround,

    lastRun(nodeId) {
      const newest = newestInOpenFrame(nodeId)
      if (newest === undefined) return null
      const { id, status, mergeState } = newest
      const isToBeMerged = isStillToBeMerged(newest)
      const itsAgentIs = isAgentAtWork(newest)
      return {
        id,
        isNotMerged: isToBeMerged || mergeState === 'merge-failed',
        isAtWork: itsAgentIs || (isToBeMerged && mergeState !== 'conflict-human'),
        isMergeWithAPerson: isMergeWithAPerson(newest),
        isYetToBegin: status === 'pending' && !itsAgentIs,
      }
    },

    waitsForItsWrapper(nodeId) {
      const last = runsAround(nodeId).at(-1)
      return last !== undefined && isOver(last)
    },

    waitsFor,

    needARerun(nodes) {
      // Whoever follows is taken out at once, so nobody is left out for a node that is left out for it: of two in a wrapper that
      // starts over, each may run anew for the rerun of the other. There is nothing to rerun of a node that has never run, so
      // those are asked about first.
      const started = new Set(nodes)
      const neverRunFirst = [...nodes].sort(
        (a, b) => Number(lastRun.has(a)) - Number(lastRun.has(b)),
      )
      for (const nodeId of neverRunFirst) {
        const others = [...started].filter((other) => other !== nodeId)
        if (runsAgainAfter(others, stillInFront).nodes.has(nodeId)) started.delete(nodeId)
      }
      return started
    },

    isNewInAFinishedWrapper: (nodeId) =>
      !lastRun.has(nodeId) && runsAround(nodeId).at(-1)?.status === 'done',

    goesOnAround(nodeId, others) {
      if (openFrameAround(nodeId) === null) return null
      const finished = runsAround(nodeId).filter(({ status }) => status === 'done')
      const outermost = finished[0]
      if (outermost === undefined) return null
      // The one that starts over counts its rounds from the first again, and so does every loop in it.
      const kept: R[] = []
      let startsOver: WrapperStartsOver | null = null
      let waitsFor: WrapperWaitsFor | null = null
      for (const run of finished) {
        const opening = openingOf(run, others)
        startsOver = opening.startsOver
        if (startsOver !== null) break
        waitsFor ??= opening.waitsFor
        kept.push(run)
      }
      const { startOver: together } = runsAgainAfter(others.canBeSent, places)
      return {
        wrapperNodeId: outermost.nodeId,
        startsOver,
        waitsFor,
        loops: kept
          .map((run) => ({ wrapperNodeId: run.nodeId, moreRounds: roundsLeft(run) }))
          .filter(({ moreRounds }) => moreRounds > 0),
        startsOverWithOthers: kept.find((run) => together.has(run.nodeId))?.nodeId ?? null,
      }
    },

    stepsAsideFor(nodeId) {
      const around = wrappersAround(nodeId)
      const frames = [
        TOP,
        ...runsAround(nodeId)
          .filter(goesOnInside)
          .map((run) => bodyFrameOf(run, runs, kindOf(run.nodeId))),
      ]
      return frames.flatMap((frame, level) => {
        const runsAgain = around[level] ?? nodeId
        return wrappersInTheWay(newestBeside(runsAgain, frame), definition)
          .filter((wrapper) => wrapper.before.has(runsAgain))
          .map((wrapper) => wrapper.nodeId)
          .filter((wrapper) => kindOf(wrapper) !== 'wrapper-fanout')
      })
    },

    isInANewBodyAfter(nodeId, runAgain) {
      const { startOver } = runsAgainAfter([...runAgain, nodeId], places)
      return runsAround(nodeId).some((run) => startOver.has(run.nodeId))
    },
  }
}
