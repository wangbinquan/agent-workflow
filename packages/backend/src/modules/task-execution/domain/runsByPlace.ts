// Where the runs of a task are. A run of a node takes its place in one round of the wrapper run around it, or outside of
// all wrappers, and a later one there takes over from it. The rules about wrappers ask for little else: which run is the
// newest in a place, which one came before it, what the body of a wrapper run holds. The scheduler asks at every step and
// for every wrapper, in tasks with thousands of runs. So the runs are sorted once, and every question is a lookup.
//
// PURE: the run rows only.

import type { NodeRunStatus } from '@agent-workflow/shared'
import { compareRunSequence } from './runSelection/ordering'
import type { Frame } from './runSelection/slots'

/** Where a node runs. */
export interface Place extends Frame {
  readonly nodeId: string
}

export interface PlacedRun extends Place {
  readonly id: string
  readonly seq: number
  /** Set for a run that another one has started for itself, as the parts of a fan-out are: it has no place of its own. */
  readonly parentNodeRunId: string | null
}

export interface RunsByPlace<R extends PlacedRun> {
  byId(runId: string): R | undefined
  /** The runs of a node in one place, the oldest first. */
  at(place: Place): readonly R[]
  newestAt(place: Place): R | undefined
  /** The places of a node in the body of a wrapper run, the first round first; only those where it has run. */
  placesIn(wrapperRunId: string, nodeId: string): readonly Place[]
  /** All that hangs off a wrapper run, however deep, in no order; `round`: only what that round of it holds. */
  within(wrapperRunId: string, round?: number): readonly R[]
}

/** The newest run in a place that others can have read: it is done, or its branch was not taken. */
export function newestSettledAt<R extends PlacedRun & { readonly status: NodeRunStatus }>(
  place: Place,
  runs: RunsByPlace<R>,
): R | undefined {
  return runs
    .at(place)
    .filter(({ status }) => status === 'done' || status === 'skipped')
    .at(-1)
}

const keyOf = ({ nodeId, containerRunId, iteration }: Place): string =>
  `${containerRunId ?? ''}#${iteration}#${nodeId}`

export function runsByPlace<R extends PlacedRun>(rows: readonly R[]): RunsByPlace<R> {
  const byId = new Map<string, R>()
  const places = new Map<string, R[]>()
  const bodies = new Map<string, R[]>()
  const put = (groups: Map<string, R[]>, key: string, row: R): void => {
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [row])
    else group.push(row)
  }
  for (const row of rows) {
    byId.set(row.id, row)
    if (row.parentNodeRunId === null) put(places, keyOf(row), row)
    if (row.containerRunId !== null) put(bodies, row.containerRunId, row)
  }
  for (const group of places.values()) group.sort(compareRunSequence)

  const at = (place: Place): readonly R[] => places.get(keyOf(place)) ?? []
  return {
    byId: (runId) => byId.get(runId),
    at,
    newestAt: (place) => at(place).at(-1),
    placesIn(wrapperRunId, nodeId) {
      const rounds = (bodies.get(wrapperRunId) ?? [])
        .filter((row) => row.nodeId === nodeId && row.parentNodeRunId === null)
        .map((row) => row.iteration)
      return [...new Set(rounds)]
        .sort((left, right) => left - right)
        .map((iteration) => ({ nodeId, containerRunId: wrapperRunId, iteration }))
    },
    within(wrapperRunId, round) {
      const direct = bodies.get(wrapperRunId) ?? []
      const found = new Set(
        round === undefined ? direct : direct.filter((row) => row.iteration === round),
      )
      // The walk reaches what is added on the way, and nothing twice.
      for (const row of found) for (const deeper of bodies.get(row.id) ?? []) found.add(deeper)
      return [...found]
    },
  }
}
