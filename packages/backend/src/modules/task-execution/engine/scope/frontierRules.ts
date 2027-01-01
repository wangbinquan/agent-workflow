// RFC-076 PR-A — trim-B dispatch predicates (PURE; LIVE since PR-B wired
// deriveFrontier into runScope — scheduler.ts consumes isDispatchable every
// dispatch tick; RFC-094 removed the stale "currently UNWIRED" claim that
// post-dated the wiring, audit S-26).
//
// These are the two NOVEL predicates the dispatch frontier needs, on top
// of fix A's areTransitiveUpstreamsCompleted (application/runProvenance.ts).
// They are the much-reviewed (3 adversarial rounds) corrections to the original
// full-B sketch:
//
//   - isDispatchable(latestRow, kind, …) — the per-node status gate. The crux
//     (round-2 N1): `failed`/`interrupted` MUST be dispatchable — they are the
//     resume / retry / daemon-restart re-mint signal (resumeTask leaves the
//     failed row and lets the scheduler mint retry_index=max+1; reapOrphanRuns
//     flips running→interrupted). Excluding them — as full-B did — would turn
//     every resume into "scheduler stalled". `exhausted` (loop-max, a true
//     terminal, round-3 HIGH-2) is NOT dispatchable. A FRESH leaf `awaiting_*`
//     stays parked (round-1 C2 busy-loop fix); a STALE one (upstream advanced)
//     re-dispatches like a stale `done` (S8/S11/S12 — re-park the review against
//     the fresh upstream). A WRAPPER's `awaiting_*` IS dispatchable (round-2 N2
//     resume anchor), but only when its inner scope has fresh post-answer work.
//
//   - wrapperRevivalEvidence(wrapperRow, rows, definition) — round-3 HIGH-1,
//     extended by RFC-098 B3 (audit S-3), re-based on frames by RFC-354. A
//     parked wrapper's revival evidence (the pending rerun / the fresh done
//     review minted on answer) is any such row among the generation's MEMBERS
//     — every row whose frame chain passes through the wrapper generation row
//     (`RunsByPlace.within`), at any nesting depth. The old scan read ONE
//     iteration window off the wrapper progress payload and therefore could
//     not see evidence born inside a nested loop (the depth-1 blind spot).
//     `wrapperHasFreshInnerWork` is the boolean shell kept for the existing
//     predicate consumers.
//
// PURE module: only types + freshness primitives (isNodeRunFresh /
// buildFreshestSettledPerNode, task-execution/application/runProvenance.ts) +
// the rules about the runs of a wrapper (domain/). No DB / scheduler
// import. The frontier ORCHESTRATION (read rows → latestPerNode → freshestSettled
// → completed → ready) lives in dagFrontier.ts deriveFrontier (PR-B, live).
// Pure-function locks: dispatch-frontier.test.ts + derive-frontier.test.ts.
//
// RFC-409: moved from services/dispatchFrontier.ts with the DAG scope interpreter; the definition-only
// wrapper graph is in domain/wrapperGraph.ts.

import { isMergeStateSettled, WRAPPER_NODE_KINDS } from '@agent-workflow/shared'
import type { NodeKind, WorkflowDefinition } from '@agent-workflow/shared'
import { createRunHistorySnapshot } from '../../application/runHistory'
import {
  buildFreshestSettledPerNode,
  isNodeRunFresh,
  type NodeRunRow,
} from '../../application/runProvenance'
import { runsByPlace, type RunsByPlace } from '../../domain/runsByPlace'
import { isMergeWithAPerson } from '../../domain/steppingAside'
import { bodyFrameOf, isWhereItsNodeRunsNow } from '../../domain/wrapperBody'
import { wrapperInnerDescendants } from '../../domain/wrapperGraph'

/** The container kinds whose parked rows are resume anchors (exported for
 *  deriveFrontier's wrapper-anchor release and retryNode's ⑥-11 carve-out).
 *  flag-audit W0: membership now derives from shared WRAPPER_NODE_KINDS. */
export const WRAPPER_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(WRAPPER_NODE_KINDS)

/**
 * Whether the clean half of this run's change lies in the worktree while the other half is not decided: a person has yet
 * to resolve the conflict, or chose to repeat the node instead and the repetition has not been merged either.
 */
export async function leavesHalfAChange(
  run: NodeRunRow,
  rows: readonly NodeRunRow[],
): Promise<boolean> {
  if (run.mergeState !== 'abandoned') return run.mergeState === 'conflict-human'
  const repetitions = await createRunHistorySnapshot('', rows).familyHistory(
    '',
    { nodeId: run.nodeId },
    { statusIn: ['done'], after: run },
  )
  return !repetitions.some((repetition) => isMergeStateSettled(repetition.mergeState))
}

/**
 * RFC-095 — keeps review-superseded canceled rows PARKED (the pending rerun
 * row minted right after carries the revival — dispatching the superseded row
 * inside the supersede→mint await window would run the agent without its
 * review context). LOAD-BEARING dispatch contract.
 *
 * RFC-145: the judgment reads the structured `superseded_by_review` column
 * (written by review.ts in the same atomic supersede write; legacy rows were
 * backfilled by migration 0077). The old errorMessage prefix marker remains
 * as human breadcrumbs only — machine reads of errorMessage are forbidden by
 * the rfc145 source guard. The startsWith edge cases (null / empty / partial
 * prefix / embedded note) are structurally gone: a row is superseded iff the
 * column is non-null.
 */
export function isReviewSupersededRow(row: Pick<NodeRunRow, 'supersededByReview'>): boolean {
  // Normalize undefined (plain test-fixture rows) → null (real DB column):
  // a row is superseded iff the column carries a decision.
  return (row.supersededByReview ?? null) !== null
}

/**
 * RFC-354 — the wrapper generation's MEMBERSHIP in the round it is parked on (every row whose frame chain reaches this
 * generation row through a direct member of that round, at any depth). Evidence born inside a nested loop lives in that
 * loop's own frame and is found here all the same — the depth-1 blind spot (RFC-098 §B3 revision #8) is gone. The round
 * is the loop counter the progress recorded when it parked; git / fan-out bodies run at the wrapper row's own iteration.
 * A row that goes on from another one has the body of that one.
 */
function wrapperBodyMembers(
  wrapperRow: NodeRunRow,
  runs: RunsByPlace<NodeRunRow>,
  definition: WorkflowDefinition,
): readonly NodeRunRow[] {
  const kind = definition.nodes.find((n) => n.id === wrapperRow.nodeId)?.kind
  const { containerRunId, iteration } = bodyFrameOf(wrapperRow, runs, kind)
  return containerRunId === null ? [] : runs.within(containerRunId, iteration)
}

/**
 * An open wrapper waits for an answer, and nothing in it does any more: the question that held one of its nodes back has been
 * given to a node outside. No run in its body tells of that, so nothing else would take the wrapper up again. What goes by
 * itself does not count (`heldBack`): with a question like that in it the wrapper had stayed as it was, and nobody saw that a
 * node in it had failed meanwhile, or that a document in it waited for a review (2026-12-31).
 */
export function waitsForNoAnswer(
  wrapperRow: NodeRunRow,
  definition: WorkflowDefinition,
  runs: RunsByPlace<NodeRunRow>,
  waiting: {
    /** The runs whose questions are still open. */
    readonly askingRunIds: ReadonlySet<string>
    /** The nodes that a question holds back which a person has not sent yet. */
    readonly heldBack: ReadonlySet<string>
  },
): boolean {
  if (wrapperRow.status !== 'awaiting_human' || isMergeWithAPerson(wrapperRow)) return false
  const inner = wrapperInnerDescendants(wrapperRow.nodeId, definition)
  if ([...inner].some((nodeId) => waiting.heldBack.has(nodeId))) return false
  // A wrapper in it is asked the same once this one is at work.
  const wrappers = new Set(
    definition.nodes.filter(({ kind }) => WRAPPER_KINDS.has(kind)).map(({ id }) => id),
  )
  return !wrapperBodyMembers(wrapperRow, runs, definition).some(
    (run) =>
      waiting.askingRunIds.has(run.id) ||
      (run.status === 'awaiting_human' && !wrappers.has(run.nodeId)),
  )
}

/**
 * An open wrapper waits, and nobody has anything to do in it: a question for one of its nodes has been sent, and goes by
 * itself once what it waits for is through. That may be a node outside. When that one fails, the task has failed.
 */
export function waitsInTheQueue(
  wrapperRow: NodeRunRow,
  definition: WorkflowDefinition,
  runs: RunsByPlace<NodeRunRow>,
  waiting: Parameters<typeof waitsForNoAnswer>[3] & {
    /** The nodes whose questions all go by themselves. */
    readonly queued: ReadonlySet<string>
  },
): boolean {
  return (
    [...wrapperInnerDescendants(wrapperRow.nodeId, definition)].some((nodeId) =>
      waiting.queued.has(nodeId),
    ) &&
    waitsForNoAnswer(wrapperRow, definition, runs, waiting) &&
    !wrapperBodyMembers(wrapperRow, runs, definition).some(
      (run) => run.status === 'awaiting_review' || isMergeWithAPerson(run),
    )
  )
}

/** The revival-evidence row a parked wrapper may be released on. */
export interface WrapperRevivalEvidence {
  /** node_run id of the evidence row — the one-shot release key. */
  rowId: string
  /** inner node the evidence row belongs to — the open-asking race guard key. */
  nodeId: string
  /** Somebody retries the node: a question of it that is still open was asked by the run before, and holds nothing up. */
  retried?: true
}

/**
 * Does the body of a parked wrapper hold what a person has done since it parked? Returns the newest run that says so: the
 * key of the one release that deriveFrontier gives for it. Null when the wrapper has to stay parked.
 *
 * Such a run is one of the wrapper's members (`wrapperBodyMembers`), and it is
 *   - `pending`: the rerun that an answer has left, or a review that sent its document back; or
 *   - `done` and fresh, and the node is a review: an approval ends the review's run and leaves no other one (audit S-3).
 *     No other kind counts: with the finished run of any inner agent the wrapper would be released at once, and no question
 *     in it could park it (dispatch-frontier.test.ts N2); or
 *   - what a retry has left in the round that its node is in, and nothing has run there since.
 *
 * CONTRACT (RFC-098 adversarial-review revision #8): whether a review's run is fresh is judged with a map of its own round,
 * built in here. The caller's map belongs to the wrapper's round and misjudges the later rounds of a loop.
 */
export async function wrapperRevivalEvidence(
  wrapperRow: NodeRunRow,
  rows: readonly NodeRunRow[],
  definition: WorkflowDefinition,
  runs: RunsByPlace<NodeRunRow> = runsByPlace(rows),
): Promise<WrapperRevivalEvidence | null> {
  const kindById = new Map(definition.nodes.map((n) => [n.id, n.kind]))
  const inner = wrapperInnerDescendants(wrapperRow.nodeId, definition)
  // A done review row is evidence only while it is the FRESH settled row of
  // its node inside its own frame; the map is built lazily per frame.
  const freshestByFrame = new Map<string, ReadonlyMap<string, NodeRunRow>>()
  const candidates: NodeRunRow[] = []
  for (const r of wrapperBodyMembers(wrapperRow, runs, definition)) {
    if (!inner.has(r.nodeId)) continue
    let qualifies = false
    if (r.status === 'pending') {
      qualifies = true
    } else if (isRetryPlaceholder(r)) {
      qualifies = runs.newestAt(r) === r && isWhereItsNodeRunsNow(r, runs, definition)
    } else if (r.status === 'done' && kindById.get(r.nodeId) === 'review') {
      const frame = { containerRunId: r.containerRunId, iteration: r.iteration }
      const key = `${frame.containerRunId ?? ''}#${frame.iteration}`
      let freshest = freshestByFrame.get(key)
      if (freshest === undefined) {
        freshest = await buildFreshestSettledPerNode(rows, inner, frame, runs)
        freshestByFrame.set(key, freshest)
      }
      qualifies = await isNodeRunFresh(r, freshest)
    }
    if (!qualifies) continue
    candidates.push(r)
  }
  const best = (
    await createRunHistorySnapshot(
      '',
      candidates.map((row) => ({ ...row, taskId: '' })),
    ).familyHistory('', {})
  ).at(-1)
  return best === undefined
    ? null
    : {
        rowId: best.id,
        nodeId: best.nodeId,
        ...(isRetryPlaceholder(best) ? { retried: true as const } : {}),
      }
}

/** What a retry leaves for a node that is to run once more. */
const isRetryPlaceholder = (run: NodeRunRow): boolean =>
  run.status === 'failed' &&
  (run.rerunCause === 'retry-node' || run.rerunCause === 'retry-node-cascade')

/**
 * Boolean shell over `wrapperRevivalEvidence` — kept under the original name
 * for the predicate consumers (isDispatchable below,
 * dispatch-frontier-fanout-fresh.test.ts imports it directly).
 */
export async function wrapperHasFreshInnerWork(
  wrapperRow: NodeRunRow,
  rows: readonly NodeRunRow[],
  definition: WorkflowDefinition,
  runs: RunsByPlace<NodeRunRow> = runsByPlace(rows),
): Promise<boolean> {
  return (await wrapperRevivalEvidence(wrapperRow, rows, definition, runs)) !== null
}

/**
 * RFC-076 trim-B per-node dispatch gate. Given a node's LATEST top-level run
 * row (or undefined if it never ran), its workflow kind, the current
 * freshest-done map, and the full row set + definition (for the wrapper
 * carve-out), decide whether the node may be (re-)dispatched.
 *
 *   undefined            → true   (never ran)
 *   pending              → true   (out-of-band mint / placeholder)
 *   done ∧ !fresh        → true   (stale-done re-run; fix A multi-hop demote)
 *   failed | interrupted → true   (resume / retry re-mint signal — N1; the
 *                                  scheduler mints retry_index=max+1, bounded by
 *                                  runOneNode's attempt ≤ retryIndex+maxRetries)
 *   canceled             → !superseded (RFC-095 / audit S-22 — revival signal,
 *                                  same class as interrupted; review-supersede
 *                                  marker rows stay parked)
 *   wrapper awaiting_*   → wrapperHasFreshInnerWork (N2 resume anchor + HIGH-1;
 *                                  RFC-098 S-3 extends the evidence to inner
 *                                  review done∧fresh rows — see
 *                                  wrapperRevivalEvidence), or a conflict that a
 *                                  person resolves: the wrapper's own, once it has
 *                                  merged, or one in its body, which only the
 *                                  wrapper can merge into its worktree; or !fresh:
 *                                  what the wrapper reads has run again since
 *   leaf awaiting_*      → !fresh (stale parked re-runs; fresh parked stays — C2)
 *   skipped              → !fresh (RFC-306: a closed branch is settled, not
 *                                  terminal — a stale skip re-evaluates)
 *   exhausted | running  → false  (loop-max true terminal / in flight)
 *
 * In-pass busy-loop protection does NOT come from this gate — it comes from the
 * scheduler's per-invocation `dispatchedThisInvocation` set (N3) + runOneNode
 * minting a `pending` row on dispatch. This gate only decides eligibility.
 */
export async function isDispatchable(
  row: NodeRunRow | undefined,
  kind: NodeKind,
  freshestSettledPerUpstream: ReadonlyMap<string, NodeRunRow>,
  rows: readonly NodeRunRow[],
  definition: WorkflowDefinition,
  runs: RunsByPlace<NodeRunRow> = runsByPlace(rows),
): Promise<boolean> {
  if (row === undefined) return true
  // RFC-095: exhaustive switch over the FULL NodeRunStatus universe — adding a
  // new status fails compilation here instead of silently falling into the
  // "not dispatchable" black hole (audit S-12: five historical bucket misses).
  switch (row.status) {
    case 'pending':
      return true
    case 'done':
      return !(await isNodeRunFresh(row, freshestSettledPerUpstream))
    case 'failed':
    case 'interrupted':
      return true
    case 'canceled':
      // RFC-095 (audit S-22): a canceled row is a REVIVAL signal, same class
      // as interrupted — execution was externally cut short (task cancel keeps
      // the worktree; retryNode on a canceled task is a designed UI flow).
      // EXCEPT a review-supersede marker: submitReviewDecision flips the old
      // author row to canceled BEFORE minting the pending rerun (review.ts) —
      // dispatching inside that await window would run the agent without its
      // review context. The marker row stays parked; the rerun row (fresh
      // ULID) carries the revival.
      return !isReviewSupersededRow(row)
    case 'awaiting_human':
    case 'awaiting_review': {
      if (WRAPPER_KINDS.has(kind)) {
        // A person is at its own merge: nothing in its body takes it up before that is settled.
        if (isMergeWithAPerson(row)) return false
        return (
          // A person has resolved the wrapper's own conflict: it has merged, and only has to end.
          row.mergeState === 'merged' ||
          // Something that its body reads has run again since it was opened: it goes on from that.
          !(await isNodeRunFresh(row, freshestSettledPerUpstream)) ||
          wrapperBodyMembers(row, runs, definition).some(
            (member) => member.mergeState === 'conflict-human',
          ) ||
          wrapperHasFreshInnerWork(row, rows, definition, runs)
        )
      }
      // Leaf parked (review / clarify). C2 keeps a FRESH parked leaf parked — it
      // is genuinely waiting on a human, and re-dispatching it every tick would
      // busy-loop. But a parked leaf whose consumed upstream has since advanced is
      // STALE: the artifact under review changed out from under the pending human
      // decision. It must re-dispatch (re-park a fresh review against the new
      // upstream), exactly like a stale `done` row — symmetric with the line
      // above. Approving a stale parked review would otherwise leave it consuming
      // an obsolete upstream run, surfacing as a spurious re-review on the next
      // scope entry (the RFC-074 demote-the-stale-parked-review path the old batch
      // model performed via recomputeFreshnessAndDemote; combination-scenarios
      // S8/S11/S12 lock this). `dispatchedThisInvocation` (N3) still bounds it to
      // one re-dispatch per invocation, so no busy-loop.
      return !(await isNodeRunFresh(row, freshestSettledPerUpstream))
    }
    case 'exhausted':
      // loop-max true terminal (RFC-076 HIGH-2) — never re-dispatched.
      return false
    case 'running':
      // In flight (or an orphaned row — surfaced via Frontier.blocked, not here).
      return false
    case 'skipped':
      // RFC-306 answers the question this branch was left open for.
      //
      // A `skipped` row records "the branch feeding this node was closed, so it
      // did not run". That is a SETTLED answer about a specific generation of
      // upstream output — not a terminal fact about the node. So it gets exactly
      // the `done` treatment: fresh ⇒ leave it alone; stale (an upstream has
      // since produced newer output) ⇒ re-dispatch, which re-evaluates the branch
      // and may now run the node for real. That is what makes a skip reversible
      // by a retry of the deciding node, instead of a dead end only a new task
      // could escape (RFC-306 D10 / AC-10).
      //
      // Load-bearing prerequisite: the mint MUST stamp consumed_upstream_runs_json
      // (task-execution/application/nodeBranchActivation.ts branch-skip mint). Without provenance `isNodeRunFresh`
      // treats the row as never-fresh and the frontier re-dispatches it on every
      // single tick — a busy loop that looks like "the branch keeps flapping".
      return !(await isNodeRunFresh(row, freshestSettledPerUpstream))
    default: {
      const _exhaustive: never = row.status
      return _exhaustive
    }
  }
}

/**
 * The ready nodes that wait all the same: a node before them is complete, but will run again. It has read one that is at
 * work or starts now, or somebody who follows such a one. A sync has cut an edge in between. The node does not wait for
 * that one any more, but what its last run has read still counts, so it follows (RFC-109 D2). Whoever is behind it would
 * start with a result that does not stay, and would have to start again in the same drive. A node starts once in a drive:
 * the task failed.
 *
 * A wrapper among them waits as well for what it has read itself, or a run that it keeps: it goes on with those. Any other
 * node runs anew, and reads what is before it now.
 *
 * When nothing is at work and all of the ready ones would wait for each other, none does, as before: several edges have been
 * turned round, and no order is right.
 */
export function waitForFollowers(
  ready: readonly string[],
  scope: {
    /** The nodes that are at work, and those that run in this drive without being among the ready ones. */
    readonly atWork: ReadonlySet<string>
    readonly completed: ReadonlySet<string>
    readonly upstreamsOf: ReadonlyMap<string, readonly string[]>
    readonly wrappers: ReadonlySet<string>
    /** The nodes that the last run of a node has read; of a wrapper that is ready, also those that the runs in it have. */
    readonly readBy: (nodeId: string) => readonly string[]
  },
): ReadonlySet<string> {
  const { atWork, completed, upstreamsOf, wrappers, readBy } = scope
  const nodesBefore = (nodeId: string): ReadonlySet<string> => {
    const before = new Set<string>()
    const open = [nodeId]
    for (let next = open.pop(); next !== undefined; next = open.pop())
      for (const upstream of upstreamsOf.get(next) ?? [])
        if (!before.has(upstream)) {
          before.add(upstream)
          open.push(upstream)
        }
    return before
  }
  // Nearly always there is nothing to do: as long as no edge is cut, a node has read only what is before it, and nobody
  // behind it is ready until all of that is complete.
  const isCutOff = (nodeId: string): boolean =>
    readBy(nodeId).some(
      (other) =>
        upstreamsOf.has(other) &&
        upstreamsOf.get(nodeId)?.includes(other) !== true &&
        !nodesBefore(nodeId).has(other),
    )
  const goOn = ready.filter((nodeId) => wrappers.has(nodeId))
  if (ready.length === 0 || ![...completed, ...goOn].some(isCutOff)) return new Set()

  /** Those that a node runs after: it has read them, or they are before it, however far, and it is not complete yet. */
  const runsAfter = [...upstreamsOf.keys()].map((nodeId) => ({
    nodeId,
    others: [...readBy(nodeId), ...(completed.has(nodeId) ? [] : nodesBefore(nodeId))],
  }))
  /** What runs while this node waits: all that is at work or starts, and then who runs after one of those. */
  const runsBeside = (waits: string): ReadonlySet<string> => {
    const running = new Set([...atWork, ...ready].filter((nodeId) => nodeId !== waits))
    for (let known = -1; known !== running.size; ) {
      known = running.size
      for (const { nodeId, others } of runsAfter)
        if (nodeId !== waits && others.some((other) => running.has(other))) running.add(nodeId)
    }
    return running
  }
  const waiting = ready.filter((nodeId) => {
    const running = runsBeside(nodeId)
    const waitsFor = [...nodesBefore(nodeId), ...(wrappers.has(nodeId) ? readBy(nodeId) : [])]
    return waitsFor.some((other) => running.has(other))
  })
  const nothingElseRuns =
    waiting.length === ready.length && ![...atWork].some((nodeId) => upstreamsOf.has(nodeId))
  return new Set(nothingElseRuns ? [] : waiting)
}

// -----------------------------------------------------------------------------
// RFC-095 — decideScopeOutcome (pure; audit WP-2 / S-1 structural finish)
// -----------------------------------------------------------------------------

export interface BlockedNode {
  nodeId: string
  status: string
  reason: string
}

export interface ScopeOutcomeInput {
  awaitingHuman: readonly string[]
  /** Nobody has anything to do for these: their questions go by themselves, once what they wait for is through. */
  queued: readonly string[]
  awaitingReview: readonly string[]
  exhausted: readonly string[]
  failed: readonly string[]
  /** Those of `failed` that have done their work, but whose merge failed, with the run that it was. */
  unmerged: readonly { readonly nodeId: string; readonly runId: string }[]
  blocked: readonly BlockedNode[]
  allSettled: boolean
}

/** Why a scope fails; `nodeId`: which node it was. */
export interface ScopeFailure {
  summary: string
  message: string
  nodeId?: string
}

export type ScopeOutcome =
  | { kind: 'ok' }
  | { kind: 'awaiting_human' | 'awaiting_review'; nodeId: string }
  | { kind: 'failed'; detail: ScopeFailure }

/**
 * The first merge that the recovery right before this drive has tried in vain (`tried`: by run, with the reason). It counts
 * like that of a run that ends in the drive, unless the node has done its work once more since.
 */
export function failedInRecovery(
  unmerged: ScopeOutcomeInput['unmerged'],
  tried: ReadonlyMap<string, { readonly reason: string }> = new Map(),
): ScopeFailure | undefined {
  for (const [runId, { reason }] of tried) {
    const nodeId = unmerged.find((run) => run.runId === runId)?.nodeId
    if (nodeId !== undefined) return { summary: reason, message: reason, nodeId }
  }
  return undefined
}

/**
 * The quiescent-scope decision runScope makes once nothing is in flight and
 * nothing is newly ready, extracted from the inline if-chain so the priority
 * order is table-testable (rfc095-scope-outcome.test.ts). Priority is
 * byte-equivalent to the pre-RFC-095 block:
 *
 *   awaitingHuman > awaitingReview > firstFailureDetail > exhausted
 *   > allSettled→ok > stalled
 *
 * The only increment: the stalled summary now carries the Frontier.blocked
 * diagnostics (audit S-12 — "scheduler stalled" used to name no node at all);
 * the message stays 'no ready nodes in scope' for machine-facing stability.
 *
 * A merge that has failed is told from the rest since 2026-12-31. Having the task go on does not try it again, whether it failed
 * in this drive or before: the node has to do its work once more. It was called stalled when it had failed before. A wrapper
 * (`within`) starts over by itself, so what happens in it is said like any other failure.
 *
 * What only waits in the queue comes after every failure. It waits for another node, and when that one fails, the task has
 * failed: said to wait for a person, it had shown neither the failure nor anything that a person could do.
 */
export function decideScopeOutcome(
  f: ScopeOutcomeInput,
  firstFailureDetail?: ScopeFailure,
  within: 'task' | 'wrapper' = 'task',
): ScopeOutcome {
  if (f.awaitingHuman.length > 0) {
    return { kind: 'awaiting_human', nodeId: f.awaitingHuman[0]! }
  }
  if (f.awaitingReview.length > 0) {
    return { kind: 'awaiting_review', nodeId: f.awaitingReview[0]! }
  }
  if (firstFailureDetail !== undefined) {
    const { nodeId, summary } = firstFailureDetail
    const isUnmerged = within === 'task' && f.unmerged.some((run) => run.nodeId === nodeId)
    return {
      kind: 'failed',
      detail: isUnmerged
        ? { ...firstFailureDetail, summary: `merge failed: ${nodeId} — ${summary}` }
        : firstFailureDetail,
    }
  }
  // A terminal 'exhausted' loop in this scope is a failure even on a resume
  // invocation where it wasn't (re-)dispatched this call (so firstFailureDetail
  // is unset) — never let it fall through to allSettled→ok.
  if (f.exhausted.length > 0) {
    const exId = f.exhausted[0]!
    return {
      kind: 'failed',
      detail: {
        summary: `wrapper-loop ${exId} exhausted (max iterations reached)`,
        message: 'wrapper-loop-exhausted',
        nodeId: exId,
      },
    }
  }
  if (f.allSettled) {
    return { kind: 'ok' }
  }
  const [unmerged] = f.unmerged
  if (unmerged !== undefined && f.blocked.length === 0) {
    const nodes = f.unmerged.map(({ nodeId }) => nodeId).join(', ')
    const [summary, todo] =
      within === 'task'
        ? [`merge failed: ${nodes} — before the task went on`, 'retry the node']
        : [`a merge in the wrapper failed before: ${nodes}`, 'the wrapper has to start over']
    return {
      kind: 'failed',
      detail: {
        summary,
        message: `what '${unmerged.nodeId}' has done was not merged, and that is not tried again: ${todo}`,
        nodeId: unmerged.nodeId,
      },
    }
  }
  if (f.queued.length > 0) {
    return { kind: 'awaiting_human', nodeId: f.queued[0]! }
  }
  // Stalled — surface WHICH nodes are stuck and why (the diagnostic payload is
  // free text for humans/logs, not an API contract; tests prefix-match only).
  const blockedPart =
    f.blocked.length > 0
      ? ` — blocked nodes: ${f.blocked.map((b) => `${b.nodeId}(${b.status}: ${b.reason})`).join(', ')}`
      : ''
  const failedPart = f.failed.length > 0 ? `; failed parked: ${f.failed.join(', ')}` : ''
  return {
    kind: 'failed',
    detail: {
      summary: `scheduler stalled${blockedPart}${failedPart}`,
      message: 'no ready nodes in scope',
      ...(f.blocked.length > 0 ? { nodeId: f.blocked[0]!.nodeId } : {}),
    },
  }
}
