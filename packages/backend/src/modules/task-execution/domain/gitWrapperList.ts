// What a git wrapper lists: the files that it has changed itself. Its work is a row of stretches: the first start, and
// every time that it goes on in a new folder, after something before it ran again, after it had finished, or after a
// person settled its merge. At the end of each stretch:
//
//   list := changed since the first start  ∩  ( the list before  ∪  changed since this stretch began )
//
// The first part leaves out what was changed and changed back, the second one what others have changed between two
// stretches. In the first stretch both are the same. A stretch is over when it has been merged into the folder around the
// wrapper: until then the list before holds, and the stretch goes on in its folder.
//
// PURE: the progress and the run rows. Which files have changed is asked by `engine/wrapper/gitStrategy.ts`.

import { isMergeStateSettled } from '@agent-workflow/shared'
import type { Place, RunsByPlace } from './runsByPlace'
import { hasEnded, wrapperBodyRunId, type WrapperRun } from './wrapperBody'
import { progressOf, type WrapperProgress } from './wrapperProgress'

/** What lay in the folder at one moment, by repository: its commit, and what differed from that. */
export interface GitState {
  readonly baselines: Readonly<Record<string, string>>
  readonly preDirtyByRepo: Readonly<Record<string, Readonly<Record<string, string>>>>
}

export interface GitWrapperList {
  /** What was there when the wrapper first started. */
  readonly first: GitState
  /** The repository that `baseline` and `preDirty` stand for: their readers know only one. */
  readonly mainRepo: string
  /** What it had changed when the last stretch ended, as the list shows the paths; null in the first stretch. */
  readonly listed: readonly string[] | null
  /** What was there when the open stretch began; null when none has. */
  readonly start: GitState | null
}

/** What a run has listed and brought back. */
export interface ListedRun {
  readonly runId: string
  /** `listed` is null when the run is from before the progress kept it: it is only in what the run has handed on then. */
  readonly list: GitWrapperList
}

/** Null when the progress is not that of a git wrapper, or does not say what was there. */
export function readGitWrapperList(progress: WrapperProgress | null): GitWrapperList | null {
  if (progress?.kind !== 'git' || progress.baseline === undefined) return null
  const baselines = progress.baselines ?? { '': progress.baseline }
  const first = {
    baselines,
    preDirtyByRepo: progress.preDirtyByRepo ?? { '': progress.preDirty ?? {} },
  }
  const mainRepo =
    Object.keys(baselines).find((mountPath) => baselines[mountPath] === progress.baseline) ?? ''
  return progress.listed === undefined
    ? { first, mainRepo, listed: null, start: first }
    : { first, mainRepo, listed: progress.listed, start: progress.start ?? null }
}

export function gitWrapperListProgress({ first, mainRepo, listed, start }: GitWrapperList) {
  const copyOf = ({ baselines, preDirtyByRepo }: GitState) => ({
    baselines: { ...baselines },
    preDirtyByRepo: Object.fromEntries(
      Object.entries(preDirtyByRepo).map(([mountPath, paths]) => [mountPath, { ...paths }]),
    ),
  })
  return {
    baseline: first.baselines[mainRepo] ?? '',
    preDirty: { ...first.preDirtyByRepo[mainRepo] },
    ...copyOf(first),
    ...(listed === null
      ? {}
      : { listed: [...listed], start: start === null ? null : copyOf(start) }),
  }
}

/**
 * The list of a run whose last stretch is over. `output`: what it has handed on as `git_diff`, null when it did not get
 * there. A run from before the progress kept the list has it there only.
 */
export function endedList(list: GitWrapperList, output: string | null): GitWrapperList {
  const paths = (output ?? '').split('\n').filter((path) => path !== '')
  return { ...list, listed: list.listed ?? paths, start: null }
}

/** What a run begins with that takes over the lists of others, the oldest first; null when there are none. */
export function joinedLists(lists: readonly GitWrapperList[]): GitWrapperList | null {
  const [oldest] = lists
  return oldest === undefined
    ? null
    : { ...oldest, listed: [...new Set(lists.flatMap(({ listed }) => listed ?? []))], start: null }
}

/** The list at the end of a stretch; both arguments: what differs in the folder now from what was there at that moment. */
export function listAtTheEnd(
  changedSinceTheFirstStart: readonly string[],
  listed: readonly string[],
  changedSinceThisStretchBegan: readonly string[],
): readonly string[] {
  const own = new Set([...listed, ...changedSinceThisStretchBegan])
  return changedSinceTheFirstStart.filter((path) => own.has(path))
}

/**
 * The lists that a run takes over that has written none yet, the oldest first. That is the last one in its place of which
 * something has come out. There is none if a wrapper around it has started anew: every run in the new body is a first
 * one. Then, when it lists for the first time in that body, it takes over what it had listed in the body before, in every
 * round, as far as that has come out to where the new body starts.
 */
export function listedBefore<R extends WrapperRun>(
  place: Place,
  runs: RunsByPlace<R>,
): readonly ListedRun[] {
  const here = lastListAt(place, runs)
  if (here !== undefined) return [here]
  // Down from the wrapper that is looked at to the git wrapper.
  const path = [place.nodeId]
  let around = runAround(place, runs)
  while (around !== undefined) {
    const { seq } = around
    // In another round of this body it has listed something already. Each round lists its own.
    if (listsInBody(wrapperBodyRunId(around, runs), path, runs).length > 0) return []
    const earlier = runs.at(around).filter((run) => run.seq < seq)
    const lists = listsByBody(earlier, path, runs)
      .filter(({ length }) => length > 0)
      .at(-1)
    if (lists !== undefined) return lists
    path.unshift(around.nodeId)
    around = runAround(around, runs)
  }
  return []
}

const runAround = <R extends WrapperRun>(place: Place, runs: RunsByPlace<R>): R | undefined =>
  place.containerRunId === null ? undefined : runs.byId(place.containerRunId)

/** The last list in this place, as it was when `until` was the newest run of the task (`seq`). */
const lastListAt = <R extends WrapperRun>(
  place: Place,
  runs: RunsByPlace<R>,
  until = Number.POSITIVE_INFINITY,
): ListedRun | undefined =>
  runs
    .at(place)
    .flatMap((run) => (run.seq <= until ? (listOfRun(run, until) ?? []) : []))
    .at(-1)

/** What the run had listed by then, as far as that has come out; null when nothing of it has. */
function listOfRun(run: WrapperRun, until: number): ListedRun | null {
  const progress = progressOf(run, { until })
  const list = readGitWrapperList(progress)
  if (progress === null || list === null) return null
  // What it brought back at its end counts only when it had ended by then.
  const cameOut =
    progress.handedOver !== undefined || (hasEnded(run) && progress.merging === undefined)
  return cameOut ? { runId: run.id, list } : null
}

/** What the git wrapper at the end of the path has listed in one body, round by round. */
function listsInBody<R extends WrapperRun>(
  bodyRunId: string,
  [nodeId, ...inner]: readonly string[],
  runs: RunsByPlace<R>,
  until = Number.POSITIVE_INFINITY,
): readonly ListedRun[] {
  if (nodeId === undefined) return []
  return runs
    .placesIn(bodyRunId, nodeId)
    .flatMap((place) =>
      inner.length === 0
        ? (lastListAt(place, runs, until) ?? [])
        : listsByBody(runs.at(place), inner, runs, until).flat(),
    )
}

/**
 * The same for every body that the runs of one wrapper have made in a place, the oldest first, and only what has come out
 * of it: what a run that failed has done lies in its folder. Several runs can share a body, each with a part of the work.
 */
function listsByBody<R extends WrapperRun>(
  wrapperRuns: readonly R[],
  path: readonly string[],
  runs: RunsByPlace<R>,
  until = Number.POSITIVE_INFINITY,
): readonly (readonly ListedRun[])[] {
  const cameOut = new Map<string, number>()
  wrapperRuns.forEach((run, index) => {
    const bodyRunId = wrapperBodyRunId(run, runs)
    const upTo = isMergeStateSettled(run.mergeState)
      ? (wrapperRuns[index + 1]?.seq ?? Number.POSITIVE_INFINITY)
      : (progressOf(run)?.handedOver ?? 0)
    cameOut.set(bodyRunId, Math.max(upTo, cameOut.get(bodyRunId) ?? 0))
  })
  return [...cameOut].map(([bodyRunId, upTo]) =>
    listsInBody(bodyRunId, path, runs, Math.min(upTo, until)),
  )
}
