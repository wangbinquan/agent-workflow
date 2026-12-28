// Whether anything comes of a rerun that is asked for from outside the scheduler, and where it has to wait.
//
// An answer, and a question that a person gives to a node, ask for a rerun with a run that waits; the nodes behind it are
// to follow by themselves. The scheduler looks at the runs of a wrapper's body only while it drives that wrapper, and
// then only at those of the round that the wrapper is in. So such a run waits where the scheduler comes next: in the
// round that is open around its node now (`openFrameAround`). The node's newest run may be in an earlier one: since then
// a loop has gone round again, or a wrapper has started anew.
//
// And there are cases in which nothing comes of it (`outOfReach`):
//
//   · 'in-a-fan-out': each part of a fan-out gets one item and what all of them share. No node in it reads a question.
//   · 'will-not-rerun': a wrapper around the node is over, and nothing makes it start anew. The same for a node whose
//     branch was not taken: its rerun is skipped for the same reason as the last time.
//   · 'open-wrapper': a node reruns before a wrapper that is still open, together with one inside it. An open wrapper is
//     taken up where it stopped, and only for a run that waits in its own body: the node inside that was to follow the
//     one before never gets its turn. Even if it has a run that waits, the wrapper is out of date as soon as it ends.
//     Not so when the node before does not run in this round at all (`waitsForItsWrapper`).
//
// A wrapper that is over does run again, as a new generation, and the node in it with what it was asked, when
//   · a loop around it has another round to go, or a wrapper around it failed and starts anew when the task goes on;
//   · something before it, or before a wrapper around it, ran later or is still to run.
//
// PURE: the definition and the run rows. The scheduler's side of it: `engine/scope/frontierRules.ts` (`isDispatchable`,
// `wrapperRevivalEvidence`) and `engine/wrapper/wrapperRunLedger.ts` (`openGeneration`).
//
// Locks: tests/rerun-out-of-reach.test.ts.

import { buildWorkflowScopeParentMap } from '@agent-workflow/shared'
import type { NodeRunStatus, WorkflowDefinition } from '@agent-workflow/shared'
import type { ContainedRunRow } from './containerMembership'
import type { Frame } from './runSelection/slots'
import { wrapperExternalUpstreamSources, wrapperInnerDescendants } from './wrapperGraph'
import { wrapperBodyRound } from './wrapperProgress'

export interface RerunReachRow extends ContainedRunRow {
  readonly nodeId: string
  readonly status: NodeRunStatus
  readonly wrapperProgressJson: string | null
}

export type RerunOutOfReach =
  | {
      readonly reason: 'in-a-fan-out'
      readonly nodeId: string
      readonly wrapperNodeId: string
    }
  | {
      readonly reason: 'will-not-rerun'
      readonly nodeId: string
      /** The outermost wrapper that is over; null when the node's branch was not taken. */
      readonly wrapperNodeId: string | null
    }
  | {
      readonly reason: 'open-wrapper'
      /** The node inside the open wrapper. */
      readonly nodeId: string
      readonly wrapperNodeId: string
      /** The node before the wrapper that reruns with it. */
      readonly beforeNodeId: string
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
   * The round that is open around a node now. Null when no wrapper is around it, when one of them is over there or has
   * not started yet, and in a fan-out: that hands its body out in parts, and each part has runs of its own.
   */
  openFrameAround(nodeId: string): Frame | null
  /**
   * Does the node's rerun wait for a wrapper around it to start anew? That one is over in the round that is open around
   * it now. So nobody has to wait for this rerun: it may start in the next round of a loop, or never.
   */
  waitsForItsWrapper(nodeId: string): boolean
}

/** A wrapper run in one of these states is not taken up again; only the ones that failed start anew by themselves. */
const OVER: ReadonlySet<NodeRunStatus> = new Set(['done', 'skipped', 'exhausted'])
const isOpen = (status: NodeRunStatus) => !OVER.has(status) && status !== 'failed'

/** Where the nodes run that no wrapper is around. */
const TOP: Frame = { containerRunId: null, iteration: 0 }

/** Every node whose rerun puts this one out of date: what it, or a wrapper's body, reads, and what that comes from. */
function nodesBefore(nodeId: string, definition: WorkflowDefinition): Set<string> {
  const before = new Set<string>()
  const open = [nodeId]
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    for (const source of wrapperExternalUpstreamSources(next, definition)) {
      if (before.has(source)) continue
      before.add(source)
      wrapperInnerDescendants(source, definition, before)
      open.push(source)
    }
  }
  return before
}

/** `rows`: the task's runs, the oldest first. */
export function createRerunReach<R extends RerunReachRow>(
  definition: WorkflowDefinition,
  rows: readonly R[],
): RerunReach {
  const parents = buildWorkflowScopeParentMap(definition)
  const nodesById = new Map(definition.nodes.map((node) => [node.id, node]))
  // The later run of a node takes the place of the earlier one.
  const newest = new Map(rows.map((row, index) => [row.nodeId, index]))

  /** The wrappers around a node, the outermost first. */
  const wrappersAround = (nodeId: string): string[] => {
    const wrappers: string[] = []
    for (let part = parents.get(nodeId); part !== undefined; part = parents.get(part)) {
      if (wrappers.includes(part)) break
      wrappers.unshift(part)
    }
    return wrappers
  }

  /** The node's newest run in one round of the wrapper run around it. */
  const newestIn = (frame: Frame, nodeId: string): { row: R; index: number } | null => {
    const index = rows
      .map(
        (row) =>
          row.nodeId === nodeId &&
          (row.containerRunId ?? null) === frame.containerRunId &&
          (row.iteration ?? 0) === frame.iteration,
      )
      .lastIndexOf(true)
    return index === -1 ? null : { row: rows[index]!, index }
  }

  /** The round of its body that a wrapper run is in. */
  const bodyOf = (wrapper: R): Frame => ({
    containerRunId: wrapper.id,
    iteration: wrapperBodyRound(wrapper, nodesById.get(wrapper.nodeId)?.kind),
  })

  /** The wrapper runs around a node now, the outermost first, up to one that is not open: nothing goes on inside that. */
  const runsAround = (nodeId: string): R[] => {
    const around: R[] = []
    let frame = TOP
    for (const wrapper of wrappersAround(nodeId)) {
      const row = newestIn(frame, wrapper)?.row
      if (row === undefined) break
      around.push(row)
      if (!isOpen(row.status)) break
      frame = bodyOf(row)
    }
    return around
  }

  const fanOutAround = (nodeId: string): string | undefined =>
    wrappersAround(nodeId).find((id) => nodesById.get(id)?.kind === 'wrapper-fanout')

  const waitsForItsWrapper = (nodeId: string): boolean => {
    const last = runsAround(nodeId).at(-1)
    return last !== undefined && OVER.has(last.status)
  }

  /** An open loop goes round again, unless it has come to the last round that it is allowed. */
  const goesRoundAgain = (wrapper: R): boolean => {
    const node = nodesById.get(wrapper.nodeId)
    if (node?.kind !== 'wrapper-loop') return false
    const { maxIterations } = node as { readonly maxIterations?: unknown }
    return typeof maxIterations !== 'number' || bodyOf(wrapper).iteration + 1 < maxIterations
  }

  return {
    outOfReach({ nodes, given, startable }) {
      /** Something makes the node start anew after its newest run. One that is only started by itself stays skipped. */
      const startsAnew = (nodeId: string, latest: { readonly row: R; readonly index: number }) =>
        (startable.has(nodeId) && latest.row.status !== 'skipped') ||
        [...nodesBefore(nodeId, definition)].some(
          (other) =>
            nodes.has(other) || startable.has(other) || (newest.get(other) ?? -1) > latest.index,
        )

      const willNotRerun = (nodeId: string): RerunOutOfReach | null => {
        let frame = TOP
        for (const wrapper of wrappersAround(nodeId)) {
          const latest = newestIn(frame, wrapper)
          // Not run yet where the wrapper around it is now: that wrapper goes on, and gets there.
          if (latest === null || startsAnew(wrapper, latest)) return null
          const { status } = latest.row
          if (OVER.has(status)) return { reason: 'will-not-rerun', nodeId, wrapperNodeId: wrapper }
          if (status === 'failed' || goesRoundAgain(latest.row)) return null
          frame = bodyOf(latest.row)
        }
        const latest = newestIn(frame, nodeId)
        return latest?.row.status === 'skipped' && !startsAnew(nodeId, latest)
          ? { reason: 'will-not-rerun', nodeId, wrapperNodeId: null }
          : null
      }

      for (const nodeId of given) {
        const fanOut = fanOutAround(nodeId)
        if (fanOut !== undefined) return { reason: 'in-a-fan-out', nodeId, wrapperNodeId: fanOut }
        const found = willNotRerun(nodeId)
        if (found !== null) return found
      }

      const inThisRound = [...nodes].filter((nodeId) => !waitsForItsWrapper(nodeId))
      for (const nodeId of nodes) {
        for (const wrapper of runsAround(nodeId).reverse()) {
          if (!isOpen(wrapper.status)) continue
          const before = nodesBefore(wrapper.nodeId, definition)
          const first = inThisRound.find((other) => before.has(other))
          if (first !== undefined) {
            return {
              reason: 'open-wrapper',
              nodeId,
              wrapperNodeId: wrapper.nodeId,
              beforeNodeId: first,
            }
          }
        }
      }
      return null
    },

    openFrameAround(nodeId) {
      const wrappers = wrappersAround(nodeId)
      const around = runsAround(nodeId)
      const innermost = around.at(-1)
      if (innermost === undefined || around.length < wrappers.length) return null
      const inAFanOut = fanOutAround(nodeId) !== undefined
      return isOpen(innermost.status) && !inAFanOut ? bodyOf(innermost) : null
    },

    waitsForItsWrapper,
  }
}
