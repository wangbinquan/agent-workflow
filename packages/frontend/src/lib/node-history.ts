// Builds the unified "Run history / 运行历史" list shown in the
// NodeDetailDrawer Stats tab.
//
// Background: a single workflow node id may produce many node_runs that
// differ on any of several orthogonal counters — loop `iteration`, RFC-005
// `reviewIteration`, process `retryIndex` — plus the clarify "generation".
// RFC-074 PR-C retired the `clarifyIteration` column; the clarify round is now
// DERIVED from mint seq order (RFC-374), mirroring the scheduler's canonical
// `priorDoneGenerationsForRun`: the round is the count of prior COMPLETED
// generations — top-level `done` rows of the same node at the same (iteration,
// reviewIteration) minted before this run. This is retry-AGNOSTIC (see
// clarifyRoundForRun for why retryIndex===0 under-counted cross-clarify designer
// reruns). We render one unified, always-visible timeline with the active row
// highlighted.

import {
  PROCESS_CAUSE_GROUP_OF,
  compareNodeRunMintOrder,
  processCauseOf,
  type ProcessCauseGroup,
} from '@agent-workflow/shared'
import type { NodeRun } from '@agent-workflow/shared'

/**
 * All sibling node_runs of the same workflow node, sorted by
 * (iteration, reviewIteration, mint order). RFC-374: seq defines mint order,
 * with an ID fallback for legacy NULL rows. *Includes* the current run so the active row can be
 * highlighted in place. Excludes multi-process shard children (they belong to a
 * separate "shards" section above).
 */
export function nodeRunHistory(current: NodeRun, runs: readonly NodeRun[]): NodeRun[] {
  return runs
    .filter((r) => r.nodeId === current.nodeId && r.parentNodeRunId === null)
    .sort((a, b) => {
      // RFC-354: the flat order stands; frame grouping is a separate pass
      // (`groupHistoryByFrame`, generations in creation order by oldest seq).
      if (a.iteration !== b.iteration) return a.iteration - b.iteration
      if (a.reviewIteration !== b.reviewIteration) return a.reviewIteration - b.reviewIteration
      return compareNodeRunMintOrder(a, b)
    })
}

// ---------------------------------------------------------------------------
// RFC-354 — frames. A run's frame is `(containerRunId, iteration)`: the wrapper
// generation row it hangs off plus the round inside it. Two runs of the same
// node at the same `iteration` number are DIFFERENT lineages when they belong
// to different generations (loop-in-loop: outer round 1 / inner round 0 vs
// outer round 2 / inner round 0), so every "sibling" filter below scopes on the
// frame, never on the bare iteration counter. `scopePath` is the derived
// root→here breadcrumb (`outer:1/inner:0`, '' at the top scope) the daemon
// writes at mint time; payloads from older daemons default it to ''.
// ---------------------------------------------------------------------------

/** Same frame ⇔ same generation row AND same round inside it. */
export function sameFrame(
  a: Pick<NodeRun, 'containerRunId' | 'iteration'>,
  b: Pick<NodeRun, 'containerRunId' | 'iteration'>,
): boolean {
  return (a.containerRunId ?? null) === (b.containerRunId ?? null) && a.iteration === b.iteration
}

/** Stable key of a run's frame — the same shape the scheduler uses. */
export function frameKeyOf(run: Pick<NodeRun, 'containerRunId' | 'iteration'>): string {
  return `${run.containerRunId ?? ''}#${run.iteration}`
}

export interface ScopeSegment {
  /** The wrapper node id whose generation this segment is. */
  nodeId: string
  /** The round inside that wrapper. */
  iteration: number
}

/**
 * Parse the daemon's `scope_path` breadcrumb (`outer:1/inner:0`) into
 * segments. Tolerant by construction: '' → [], a segment without a numeric
 * round keeps the whole text as the node id with round 0 (node ids may not
 * contain '/', but a corrupt / hand-edited value must never throw in a render).
 */
export function parseScopePath(scopePath: string | null | undefined): ScopeSegment[] {
  if (scopePath === null || scopePath === undefined || scopePath === '') return []
  return scopePath.split('/').map((segment) => {
    const at = segment.lastIndexOf(':')
    const round = at === -1 ? Number.NaN : Number(segment.slice(at + 1))
    return Number.isInteger(round) && round >= 0
      ? { nodeId: segment.slice(0, at), iteration: round }
      : { nodeId: segment, iteration: 0 }
  })
}

/**
 * Human-facing frame breadcrumb: `outer#1 › inner#0`. '' for a top-scope run
 * (callers fall back to the bare iteration counter there — a flat workflow
 * keeps reading exactly as before RFC-354).
 */
export function formatFrameBreadcrumb(run: Pick<NodeRun, 'scopePath'>): string {
  return parseScopePath(run.scopePath)
    .map((segment) => `${segment.nodeId}#${segment.iteration}`)
    .join(' › ')
}

export interface FrameGroup {
  key: string
  scopePath: string
  containerRunId: string | null
  iteration: number
  runs: NodeRun[]
}

/**
 * Group a node's history by frame, groups in first-appearance order of their
 * runs (seq-first mint order) and runs inside a group in the caller's
 * order. A flat workflow yields one group, so the drawer renders headers only
 * when there are several.
 */
export function groupHistoryByFrame(history: readonly NodeRun[]): FrameGroup[] {
  const groups = new Map<string, FrameGroup>()
  for (const run of history) {
    const key = frameKeyOf(run)
    const group = groups.get(key)
    if (group !== undefined) {
      group.runs.push(run)
      continue
    }
    groups.set(key, {
      key,
      scopePath: run.scopePath ?? '',
      containerRunId: run.containerRunId ?? null,
      iteration: run.iteration,
      runs: [run],
    })
  }
  return [...groups.values()].sort((a, b) => {
    const firstA = a.runs.reduce(
      (min, r) => (compareNodeRunMintOrder(r, min) < 0 ? r : min),
      a.runs[0]!,
    )
    const firstB = b.runs.reduce(
      (min, r) => (compareNodeRunMintOrder(r, min) < 0 ? r : min),
      b.runs[0]!,
    )
    return compareNodeRunMintOrder(firstA, firstB)
  })
}

/**
 * The runs minted before this one in its lineage: the same node under the same parent run (a
 * wrapper's shards and its aggregator hang off the wrapper's run; top-level runs off none), in the
 * same frame, review iteration and shard. Workgroup member runs all sit on the shared
 * `__wg_member__` node and are told apart ONLY by shardKey (assignment id / `msg:*`).
 */
function lineageOf(run: NodeRun, runs: readonly NodeRun[]): NodeRun[] {
  return runs.filter(
    (r) =>
      r.nodeId === run.nodeId &&
      (r.parentNodeRunId ?? null) === (run.parentNodeRunId ?? null) &&
      sameFrame(r, run) &&
      r.reviewIteration === run.reviewIteration &&
      (r.shardKey ?? null) === (run.shardKey ?? null) &&
      compareNodeRunMintOrder(r, run) < 0,
  )
}

/**
 * The class of a run's cause, as the observation page names it (RFC-630 proposal §7). Null for a
 * row from before rerun causes were recorded, and for a row that is not an execution at all (a
 * manual retry's placeholder, a park, a virtual row).
 */
function causeGroupOf(run: NodeRun): ProcessCauseGroup | null {
  if (run.rerunCause === null) return null
  const cause = processCauseOf(run.rerunCause)
  return cause === null ? null : PROCESS_CAUSE_GROUP_OF[cause]
}

/** A row that ran (or was to run) something: not a placeholder, park or virtual row. */
function isExecution(run: NodeRun): boolean {
  return run.rerunCause === null || processCauseOf(run.rerunCause) !== null
}

/**
 * Reruns that only carry on whatever their predecessor was: a crash retry, a revival, and a
 * workgroup turn re-run because its output broke the turn protocol (`workgroupTurns.ts` mints the
 * retries of every turn, an adopted answer turn included, so).
 */
const TECHNICAL_CONTINUATIONS: ReadonlySet<string> = new Set([
  'process-retry',
  'revival',
  'wg-protocol-retry',
])

/** Workgroup host runs: their turn kind leads the label; `retryIndex` is a turn ordinal there. */
function isWorkgroupHost(run: NodeRun): boolean {
  return run.nodeId === '__wg_leader__' || run.nodeId === '__wg_member__'
}

/** The lineage newest first, starting with the run itself. */
function chainOf(run: NodeRun, lineage: readonly NodeRun[]): NodeRun[] {
  return [run, ...[...lineage].sort((a, b) => compareNodeRunMintOrder(b, a))]
}

/** The placeholders a manual retry mints (`failed`, never started) for the picked node and below. */
const MANUAL_RETRY_CAUSES: ReadonlySet<string> = new Set(['retry-node', 'retry-node-cascade'])

/**
 * Whether a run carries on a clarify generation, read from the causes of its lineage newest
 * first: technical continuations are skipped and the first substantive cause decides, as the
 * scheduler's `continuesClarifyLineage` (task-execution `clarifyRules.ts`) decides it for agent
 * nodes — and, for workgroup turns, across their protocol retries too. A manual retry
 * (`retry-node`) and a re-dispatch (`stale-redispatch`) start anew. Clarify reruns are the
 * observation page's "反问后续跑" (`clarify-answer`, the cross-clarify designer and questioner
 * reruns). A row without a recorded cause cannot tell, and keeps the derived round.
 */
function continuesClarify(run: NodeRun, lineage: readonly NodeRun[]): boolean {
  const chain = chainOf(run, lineage)
  for (let index = 0; index < chain.length; index++) {
    const r = chain[index]!
    if (r.rerunCause === null) return true
    if (TECHNICAL_CONTINUATIONS.has(r.rerunCause)) continue
    // Before RFC-187 (2026-07) a workgroup turn that re-ran a failed one carried its turn's own
    // cause: it carries on what the failed attempt was, as a protocol retry does now.
    if (isWorkgroupHost(r) && causeGroupOf(r) === 'first' && chain[index + 1]?.status === 'failed')
      continue
    return processCauseOf(r.rerunCause) === 'clarify-rerun'
  }
  return false
}

/**
 * Whether a run is, or carries on, a rerun that neither a review, an answer nor a failure asked
 * for — a revival, a re-dispatch: "其它重跑", as the observation page names it. A crash retry of
 * one is still that rerun, as a crash retry of a rerun after answers is still that.
 */
function carriesOtherRerun(run: NodeRun, lineage: readonly NodeRun[]): boolean {
  for (const r of chainOf(run, lineage)) {
    if (r.rerunCause === null) return false
    if (causeGroupOf(r) === 'other-rerun') return true
    if (TECHNICAL_CONTINUATIONS.has(r.rerunCause)) continue
    return false
  }
  return false
}

/**
 * What a wrapper's own run did when it is not the first in its place: it went on with the body of the run before, or
 * started over with an empty one. Null for the first, and for every other run.
 */
function wrapperRunKind(run: NodeRun, runs: readonly NodeRun[]): 'went-on' | 'started-over' | null {
  if (run.rerunCause === 'wrapper-goes-on') return 'went-on'
  return run.rerunCause === 'wrapper-init' && lineageOf(run, runs).some(isExecution)
    ? 'started-over'
    : null
}

/** The FAILED executions of a lineage minted after its last `done` row. */
function failedSinceLastDone(lineage: readonly NodeRun[]): number {
  let lastDone: NodeRun | undefined
  for (const r of lineage) {
    if (r.status === 'done' && (lastDone === undefined || compareNodeRunMintOrder(r, lastDone) > 0))
      lastDone = r
  }
  return lineage.filter(
    (r) =>
      r.status === 'failed' && (lastDone === undefined || compareNodeRunMintOrder(r, lastDone) > 0),
  ).length
}

/**
 * RFC-074 PR-C: derive a run's clarify round (the value the retired `clarifyIteration` counter
 * held) from mint order. The round = the number of prior COMPLETED generations: `done` rows in
 * the run's lineage (`lineageOf`) minted before it. This mirrors the backend's canonical
 * `priorDoneGenerationsForRun` (which scopes on shardKey too) so the chip, the scheduler's
 * `clarifyGeneration`, and `memoryInject`'s anchor all agree. Without the shardKey scope,
 * workgroup member runs counted each other's parallel assignments as prior "generations" and
 * rendered as spurious 反问#N.
 *
 * The count itself is retry-AGNOSTIC: a clarify-driven rerun follows the prior generation's
 * `done` row (counted); a process / envelope-followup retry only fires after a `failed` attempt
 * (not counted — same generation). The earlier `retryIndex === 0` filter under-counted
 * cross-clarify DESIGNER reruns, which `triggerDesignerRerun` mints at retryIndex = max+1.
 * But a run that does not carry on a clarify generation has no round, however many `done` rows
 * precede it (RFC-630 local check, 2026-11-28: a re-dispatch after a finished run, and a
 * workgroup turn re-run because its output broke the protocol, read "反问后续跑 #1").
 * 0 = first generation, or no clarify generation at all.
 *
 * Workgroup leader host runs are excluded outright: their successive `done`
 * rows at the same (iteration, shardKey=null) tuple are LEADER ROUNDS minted
 * by the turn machinery (`wg-leader-round`), not clarify generations.
 */
export function clarifyRoundForRun(run: NodeRun, runs: readonly NodeRun[]): number {
  if (run.nodeId === '__wg_leader__') return 0
  const lineage = lineageOf(run, runs)
  if (!continuesClarify(run, lineage)) return 0
  // A workgroup turn whose output broke the protocol ends `done` and is re-run by a protocol
  // retry: the two are one generation, and the first does not count as a finished one.
  const ordered = [...lineage, run].sort(compareNodeRunMintOrder)
  return lineage.filter(
    (r) =>
      r.status === 'done' && ordered[ordered.indexOf(r) + 1]?.rerunCause !== 'wg-protocol-retry',
  ).length
}

/**
 * Derive the RETRY ordinal to display for a run: which failure retry it is in its lineage.
 *
 * A run whose cause is a failure retry (`process-retry`, `wg-protocol-retry`) is #1 after the
 * attempt that failed and one more for every failure retry just before it — whether the attempt
 * before it failed or (a workgroup turn whose output broke the protocol) finished. Any other
 * recorded cause is no failure retry: 0 — except an old workgroup turn, below. A row from before
 * rerun causes were recorded counts the FAILED executions before it, minted after the last `done`
 * row of its lineage (a failure belongs to the generation it crashed in; a clarify-answer resume
 * follows a `done` row and is NOT a retry).
 *
 * The attempt counter on the row (`retryIndex`) is not this: workgroup host runs mint it as an
 * ordinal of all prior turns (`driveLeaderTurn`, message turns in workgroupRunner.ts), so a
 * normal second leader round carries retryIndex=1 with zero retries; and on regular nodes a
 * clarify-answer rerun and a cross-clarify designer rerun move it too (RFC-630 local check,
 * 2026-11-28, real data: a reviewer's rerun after answers read "失败重试 #1" though nothing had
 * failed). BACKFILLED pre-0095 workgroup rows also have wg_round stamped while their retryIndex
 * still holds the old count+attempt mix. A manual retry's placeholder (minted `failed`, never
 * started) is no attempt and is not counted.
 */
export function displayRetryForRun(run: NodeRun, runs: readonly NodeRun[]): number {
  const lineage = lineageOf(run, runs).filter(isExecution)
  if (run.rerunCause === null) return failedSinceLastDone(lineage)
  const group = causeGroupOf(run)
  if (group === 'auto-retry') {
    let ordinal = 1
    for (const r of [...lineage].sort((a, b) => compareNodeRunMintOrder(b, a))) {
      if (causeGroupOf(r) !== 'auto-retry') break
      ordinal++
    }
    return ordinal
  }
  // A workgroup turn minted before RFC-187 (2026-07) carried its turn's own cause also when it
  // re-ran a failed turn: the failed attempts before it still say it is a retry.
  if (isWorkgroupHost(run) && group === 'first') return failedSinceLastDone(lineage)
  return 0
}

interface IterationLabelOpts {
  t: (key: string, vars?: Record<string, string | number>) => string
}

/**
 * Joins the non-zero loop / review / clarify counters into a single label.
 * The failure-retry suffix is appended only to a run whose cause is a failure
 * retry (`process-retry`, `wg-protocol-retry`), or to an old workgroup turn that
 * re-ran a failed one (see `displayRetryForRun`); a revival or re-dispatch, and a
 * crash retry of one when `runs` is given, reads "other rerun". A row without a
 * recorded cause keeps the old rule: the suffix when the retry count is >0.
 * Nothing else → `initial` — the very first attempt, no iteration counter ever
 * bumped.
 *
 * RFC-074 PR-C: the clarify round is no longer read off the row; the caller
 * passes the derived `clarifyRound` (see `clarifyRoundForRun`). The label
 * `iterClarify` covers both self- and cross-clarify flows.
 *
 * A wrapper has two names of its own, in place of "other rerun" and of "first execution": it
 * went on, or it started over. Side by side in one history nothing else tells them apart.
 *
 * `retryOrdinal` overrides the retry suffix; callers with the sibling list
 * pass `displayRetryForRun(run, runs)`. When omitted, workgroup host runs
 * suppress the suffix entirely — their raw `retryIndex` is a turn ordinal
 * (see `displayRetryForRun`), and "领导轮 · 重试#1" on a normal second
 * leader round is a lie. Regular nodes keep the raw `retryIndex`.
 */
export function formatIterationLabel(
  run: NodeRun,
  opts: IterationLabelOpts,
  clarifyRound = 0,
  retryOrdinal?: number,
  /** Every run of the task: a crash retry of a revival or a re-dispatch is still "其它重跑". */
  runs?: readonly NodeRun[],
): string {
  const isWgHost = isWorkgroupHost(run)
  const retry = retryOrdinal ?? (isWgHost ? 0 : run.retryIndex)
  const parts: string[] = []
  // RFC-182 P1-3 — workgroup host runs lead with their turn kind (领导轮 /
  // 派发轮 / 被 @ 轮) so the drawer's member-scoped history reads as rounds
  // instead of generic "initial"; the raw shardKey never SURFACES (a prefix
  // check mirrors the backend's shape classifier — impl-gate P2: keying off
  // rerunCause missed clarify-answer reruns, which keep the shard lineage
  // but carry cause='clarify-answer').
  if (run.nodeId === '__wg_leader__') {
    parts.push(opts.t('workgroups.room.turnKindLeader'))
  } else if (run.nodeId === '__wg_member__' && run.shardKey !== null) {
    parts.push(
      run.shardKey.startsWith('msg:')
        ? opts.t('workgroups.room.turnKindMessage')
        : opts.t('workgroups.room.turnKindAssignment'),
    )
  }
  // RFC-354: inside a wrapper the frame breadcrumb names the generation
  // (`outer#1 › inner#0`) — a bare `loop#N` cannot tell two generations at the
  // same round apart. Rows from pre-frame daemons carry no scopePath and keep
  // the legacy counter.
  const breadcrumb = formatFrameBreadcrumb(run)
  if (breadcrumb !== '') parts.push(breadcrumb)
  else if (run.iteration > 0) parts.push(opts.t('nodeDrawer.iterLoop', { n: run.iteration }))
  if (run.reviewIteration > 0)
    parts.push(opts.t('nodeDrawer.iterReview', { n: run.reviewIteration }))
  if (clarifyRound > 0) parts.push(opts.t('nodeDrawer.iterClarify', { n: clarifyRound }))
  // RFC-630 proposal §7: the causes are named as the observation page names them. A run neither
  // a review, an answer nor a failure asked for (a revival after a manual retry, a re-dispatch)
  // is "其它重跑"; "失败重试" is only a run the platform re-ran after a failure, whatever the
  // attempt counter says. A row from before rerun causes were recorded keeps the counter.
  const group = causeGroupOf(run)
  const wrapperRun = wrapperRunKind(run, runs ?? [])
  const otherRerun =
    runs === undefined ? group === 'other-rerun' : carriesOtherRerun(run, lineageOf(run, runs))
  if (wrapperRun === 'went-on') parts.push(opts.t('nodeDrawer.iterWentOn'))
  else if (wrapperRun === 'started-over') parts.push(opts.t('nodeDrawer.iterStartedOver'))
  else if (otherRerun) parts.push(opts.t('nodeDrawer.iterOtherRerun'))
  // The placeholder a manual retry mints is the user's retry, not a first execution.
  if (run.rerunCause !== null && MANUAL_RETRY_CAUSES.has(run.rerunCause))
    parts.push(opts.t('nodeDrawer.iterManualRetry'))
  if (parts.length === 0) parts.push(opts.t('nodeDrawer.iterInitial'))
  const failureRetry =
    run.rerunCause === null
      ? retry > 0
      : group === 'auto-retry' || (isWgHost && group === 'first' && retry > 0)
  if (failureRetry) parts.push(opts.t('nodeDrawer.iterRetry', { n: Math.max(1, retry) }))
  return parts.join(' · ')
}
