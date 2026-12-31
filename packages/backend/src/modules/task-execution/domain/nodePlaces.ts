// Where the nodes of a task run now: which wrappers are around a node, and which run of each of them the scheduler works
// on, or goes on with when something in it is to run again. And what a run has read, and what has run again since. The rules
// about reruns that somebody asks for from outside the scheduler are made of these (`rerunReach.ts`, `runsAgain.ts`).
//
// PURE: the definition and the run rows.

import { buildWorkflowScopeParentMap } from '@agent-workflow/shared'
import type { NodeKind, WorkflowDefinition } from '@agent-workflow/shared'
import { parseConsumedJson, readsOutdated } from './consumedInputs'
import { resolveSourceFrame } from './environmentChain'
import { newestSettledAt, runsByPlace, type Place, type RunsByPlace } from './runsByPlace'
import type { Frame } from './runSelection/slots'
import { bodyFrameOf, goesOnInside } from './wrapperBody'
import { nodesBefore, wrapperExternalUpstreamSources } from './wrapperGraph'
import { wouldStartAnew, type OpenableWrapperRun } from './wrapperOpening'

/** Where the nodes run that no wrapper is around. */
export const TOP: Frame = { containerRunId: null, iteration: 0 }

export interface NodePlaces<R extends OpenableWrapperRun> {
  readonly definition: WorkflowDefinition
  readonly runs: RunsByPlace<R>
  readonly kindOf: (nodeId: string) => NodeKind | undefined
  /** The wrappers around a node, the outermost first. */
  readonly wrappersAround: (nodeId: string) => readonly string[]
  /** The wrapper runs around a node now, the outermost first, up to one that nothing goes on in. */
  readonly runsAround: (nodeId: string) => readonly R[]
  /** Whom a node waits for, by the canvas: all that is before it, or before a wrapper around it. */
  readonly waitsFor: (nodeId: string) => ReadonlySet<string>
  /**
   * Where a run finds what another node has done: beside it, or beside a wrapper around it. Null when it cannot see the
   * node. That one is in a wrapper of its own then, and the run of that wrapper tells what goes on in there.
   */
  readonly placeSeenFrom: (run: R, nodeId: string) => Place | null
  /** The nodes that this run has read. */
  readonly readBy: (run: R) => readonly string[]
  /** Those of them that have run again since. The run is out of date then, and does not stay the last one. */
  readonly ranAgainSince: (run: R) => readonly string[]
  /** The nodes outside that a wrapper, or something in it, reads as the workflow is now. */
  readonly bodyReads: (wrapperNodeId: string) => ReadonlySet<string>
  /** Would the wrapper start over if it were started now, and not go on from this run, its newest one there? */
  readonly startsOver: (run: R) => boolean
}

/** The workflow and the runs stay as they are, and a board asks the same thing again for each of its cards. */
function remembered<K, V>(answer: (asked: K) => V): (asked: K) => V {
  const known = new Map<K, V>()
  return (asked) => {
    if (!known.has(asked)) known.set(asked, answer(asked))
    return known.get(asked) as V
  }
}

export function nodePlaces<R extends OpenableWrapperRun>(
  definition: WorkflowDefinition,
  rows: readonly R[],
): NodePlaces<R> {
  const parents = buildWorkflowScopeParentMap(definition)
  const kinds = new Map(definition.nodes.map(({ id, kind }) => [id, kind]))
  const kindOf = (nodeId: string) => kinds.get(nodeId)
  const runs = runsByPlace(rows)

  const wrappersAround = remembered((nodeId: string): readonly string[] => {
    const wrappers: string[] = []
    for (let part = parents.get(nodeId); part !== undefined; part = parents.get(part)) {
      if (wrappers.includes(part)) break
      wrappers.unshift(part)
    }
    return wrappers
  })

  const placeSeenFrom = (run: R, nodeId: string): Place | null => {
    const found = resolveSourceFrame({
      sourceNodeId: nodeId,
      targetNodeId: run.nodeId,
      parents,
      frame: { containerRunId: run.containerRunId, iteration: run.iteration },
      containerRows: { get: runs.byId },
    })
    return found.ok ? { nodeId, ...found.frame } : null
  }
  const newestSeenFrom = (run: R, nodeId: string): R | undefined => {
    const place = placeSeenFrom(run, nodeId)
    return place === null ? undefined : newestSettledAt(place, runs)
  }

  const bodyReads = remembered((wrapperNodeId: string) =>
    wrapperExternalUpstreamSources(wrapperNodeId, definition),
  )

  return {
    definition,
    runs,
    kindOf,
    wrappersAround,

    runsAround(nodeId) {
      const around: R[] = []
      let frame = TOP
      for (const wrapper of wrappersAround(nodeId)) {
        const run = runs.newestAt({ nodeId: wrapper, ...frame })
        if (run === undefined) break
        around.push(run)
        if (!goesOnInside(run)) break
        frame = bodyFrameOf(run, runs, kindOf(wrapper))
      }
      return around
    },

    waitsFor: remembered(
      (nodeId) =>
        new Set(
          [nodeId, ...wrappersAround(nodeId)].flatMap((part) => [...nodesBefore(part, definition)]),
        ),
    ),

    placeSeenFrom,
    readBy: remembered((run) => Object.keys(parseConsumedJson(run.consumedUpstreamRunsJson))),
    ranAgainSince: remembered((run) =>
      readsOutdated(run.consumedUpstreamRunsJson, (nodeId) => newestSeenFrom(run, nodeId)?.id),
    ),
    bodyReads,

    startsOver: remembered((run) => {
      // What the ledger finds when it opens the wrapper (`engine/wrapper/wrapperRunLedger.ts`, `captureReads`).
      const readsNow = Object.fromEntries(
        [...bodyReads(run.nodeId)].flatMap((nodeId) => {
          const newest = newestSeenFrom(run, nodeId)
          return newest === undefined ? [] : [[nodeId, newest.id]]
        }),
      )
      const isFanOut = kindOf(run.nodeId) === 'wrapper-fanout'
      return wouldStartAnew(run, runs, definition, isFanOut ? null : readsNow)
    }),
  }
}
