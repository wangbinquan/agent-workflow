// RFC-332 — pure DAG frontier owner.
// RFC-409: moved verbatim from composition/dagFrontier.ts into the scope interpreter layer.

import type { MergeStateOrNull, WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import { buildWorkflowScopeParentMap, isMergeStateSettled } from '@agent-workflow/shared'
import {
  areTransitiveUpstreamsCompleted,
  buildFreshestSettledPerNode,
  isNodeRunFresh,
  type NodeRunRow,
} from '../../application/runProvenance'
import { createRunHistorySnapshot } from '../../application/runHistory'
import { decodeConsumedEdges, parseConsumedJson } from '../../domain/consumedInputs'
import type { Frame } from '../../application/ports/runSelection'
import { runsByPlace, type RunsByPlace } from '../../domain/runsByPlace'
import { holdsWork, wrappersInTheWay } from '../../domain/steppingAside'
import { keptRuns, unfinishedBodyRun } from '../../domain/wrapperBody'
import { wrapperInnerDescendants } from '../../domain/wrapperGraph'
import { isAgentAtWork } from '../../domain/wrapperOpening'
import {
  isDispatchable,
  isReviewSupersededRow,
  waitForFollowers,
  waitsForNoAnswer,
  waitsInTheQueue,
  WRAPPER_KINDS,
  wrapperRevivalEvidence,
} from './frontierRules'

export interface Frontier {
  /** done∧fresh ∪ exhausted(loop-max terminal, HIGH-2) ∪ settles-without-row leaves. */
  completed: Set<string>
  /**
   * transitive upstreams completed ∧ isDispatchable ∧ ∉ inFlight ∧ ∉ dispatchedThisInvocation. Without those that wait all
   * the same: for a wrapper (`stepsAside`), or for a node that is about to run again (`waitForFollowers`).
   */
  ready: string[]
  /**
   * Open wrappers (node id → its run) that bring back what they have before a node in front of them runs, which would be in
   * `ready` otherwise and waits (`domain/steppingAside.ts`); or before they go on themselves, when what they read has run
   * again.
   */
  stepsAside: Map<string, string>
  /**
   * RFC-092 (audit S-1): for every `ready` node whose latest row is `pending`,
   * that row's id. The caller records these into its per-invocation
   * `dispatchedPendingRowIds` set so each pending anchor row is released AT
   * MOST ONCE — an out-of-band rerun mint (clarify answer / review decision)
   * carries a fresh ULID and re-releases the node; a leaked pending row that a
   * dispatch failed to consume degrades back to the stall semantics instead of
   * hot-looping.
   *
   * RFC-098 B3 (audit S-3): a ready WRAPPER whose latest row is awaiting_*
   * contributes its inner revival-EVIDENCE row id here instead (the inner
   * pending rerun / approved review row, wrapperRevivalEvidence) — same
   * one-shot release contract, keyed on the evidence rather than the wrapper
   * row itself.
   */
  pendingAnchors: Map<string, string>
  /** latest awaiting_review / awaiting_human, NOT going to ready (terminal bubbling). */
  awaitingReview: string[]
  awaitingHuman: string[]
  /** Held back by questions that go by themselves, once what they wait for is through. Nobody has anything to do for them. */
  queued: string[]
  /** latest failed, NOT going to ready (a dispatchable failed row = pending resume, not terminal). */
  failed: string[]
  /** Those of `failed` that have done their work, but whose merge failed: nothing tries that again. With the run it was. */
  unmerged: Array<{ nodeId: string; runId: string }>
  /** latest 'exhausted' (loop-max) — a terminal FAILURE, surfaced when the scope is quiescent. */
  exhausted: string[]
  /**
   * RFC-095 (audit S-12): nodes whose upstreams are complete and which are not
   * in flight, yet are neither dispatchable nor in any park bucket — the old
   * silent black holes (orphaned running rows, supersede-marker canceled rows,
   * consumed pending anchors, skipped, …). Surfaced in the stalled diagnostic;
   * `reason` is free-text payload, not an API contract.
   */
  blocked: Array<{ nodeId: string; status: string; reason: string }>
  /** every in-scope node is completed ⇒ scope may return done. */
  allSettled: boolean
}

/**
 * RFC-306 (design-gate P1#7) — the upstream run that makes a stale skip stale.
 *
 * Returns the freshest settled run id among this node's structural upstreams
 * that the skip row did NOT consume. That id is the release key: it identifies
 * the generation of new evidence, so the release fires once per upstream re-run
 * rather than once per tick.
 */
async function freshestUpstreamEvidenceId(
  skippedRow: NodeRunRow,
  upstreams: readonly string[],
  freshestSettled: ReadonlyMap<string, NodeRunRow>,
): Promise<string | undefined> {
  const consumed = decodeConsumedEdges(skippedRow.consumedUpstreamRunsJson)
  const candidates = upstreams.flatMap((upstreamId) => {
    const current = freshestSettled.get(upstreamId)
    return current === undefined ||
      consumed.some(
        (edge) => edge.producerNodeId === upstreamId && edge.producerRunId === current.id,
      )
      ? []
      : [current]
  })
  return (await createRunHistorySnapshot('', candidates).familyHistory('', {})).at(-1)?.id
}

/** RFC-311 — the frontier consumes the freshness column contract (see
 *  `NodeRunRow` in services/freshness.ts); the per-tick query projects exactly
 *  those columns instead of dragging prompt_text / iso JSON along. */
export type FrontierRunRow = NodeRunRow

interface CurrentRuns {
  currentInFrame(
    taskId: string,
    frame: Frame,
  ): Promise<ReadonlyMap<string, { readonly id: string }>>
}

/** Each node's newest run in one round of the wrapper run around it, in the order in which the nodes have run there. */
export async function latestRunPerNode(
  selection: CurrentRuns,
  taskId: string,
  rows: ReadonlyArray<FrontierRunRow>,
  scopeIds: ReadonlySet<string>,
  frame: Frame,
  runs: RunsByPlace<FrontierRunRow> = runsByPlace(rows),
): Promise<ReadonlyMap<string, FrontierRunRow>> {
  const current = await selection.currentInFrame(taskId, frame)
  const latestPerNode = new Map<string, FrontierRunRow>()
  for (const row of rows) {
    if (
      !scopeIds.has(row.nodeId) ||
      latestPerNode.has(row.nodeId) ||
      row.parentNodeRunId !== null ||
      (row.containerRunId ?? null) !== frame.containerRunId ||
      row.iteration !== frame.iteration
    )
      continue
    const selectedId = current.get(row.nodeId)?.id
    if (selectedId === undefined) continue
    // The selection is read after the rows: a run that has come in between is not among them.
    const latest = runs.byId(selectedId) ?? runs.newestAt(row)
    if (latest !== undefined) latestPerNode.set(row.nodeId, latest)
  }
  return latestPerNode
}

/**
 * The settled runs that a node here can have read: those of its own round, and those around each wrapper that it is in.
 * What is around a wrapper only changes while the wrapper stands aside, or when it has finished and goes on later. What
 * its body has read there and was run again since is out of date like anything else.
 */
async function freshestVisible(
  rows: ReadonlyArray<FrontierRunRow>,
  runs: RunsByPlace<FrontierRunRow>,
  definition: WorkflowDefinition,
  scopeIds: ReadonlySet<string>,
  frame: Frame,
): Promise<ReadonlyMap<string, FrontierRunRow>> {
  const visible = new Map(await buildFreshestSettledPerNode(rows, scopeIds, frame, runs))
  const parents = buildWorkflowScopeParentMap(definition)
  for (let at = frame.containerRunId; at !== null; ) {
    const around = runs.byId(at)
    if (around === undefined) break
    // Not the wrapper itself: a run of it that has ended says nothing about what is in the body of the one at work.
    const beside = new Set(
      definition.nodes
        .map(({ id }) => id)
        .filter((id) => id !== around.nodeId && parents.get(id) === parents.get(around.nodeId)),
    )
    for (const [id, run] of await buildFreshestSettledPerNode(rows, beside, around, runs))
      if (!visible.has(id)) visible.set(id, run)
    at = around.containerRunId
  }
  return visible
}

/**
 * @param rows                     all node_runs for the task (filtered inside)
 * @param openClarifyNodeIds       clarify / clarify-cross-agent node ids with an
 *   UNANSWERED session (N6 positive evidence — caller queries clarify_sessions /
 *   cross_clarify_sessions). A no-row clarify leaf only settles when NOT here,
 *   closing the "agent done, createClarifyRound(kind='self') not yet written" window.
 * @param dispatchedThisInvocation nodes already dispatched this runScope call
 *   (N3 — recovers the old remaining.delete per-invocation dedup; pure status
 *   read can't tell "already-dispatched parked wrapper" from "fresh resume").
 * @param openClarifyNodeIds       clarify / cross-clarify NODE ids with an open
 *   session (N6 — see loadOpenClarify).
 * @param askingRunIds             node_run ids of asking agent / questioner runs
 *   with an open clarify session. Their `done` row is a clarify park, NOT a
 *   completion: excluded from `completed` and bucketed awaitingHuman until the
 *   answer mints a rerun (S12). See loadOpenClarify.
 * @param dispatchedPendingRowIds  pending row ids already released through the
 *   RFC-092 pending-anchor bypass this invocation (caller records
 *   `Frontier.pendingAnchors` of every dispatch). Bounds the bypass to one
 *   release per row — see Frontier.pendingAnchors.
 * @param stayedInTheWay           wrappers that were to step aside in this
 *   invocation and could not: they are not asked again, and what is in front of
 *   them keeps waiting (Frontier.stepsAside).
 * @param queuedNodeIds            of `deferredHandlerNodeIds`, those whose
 *   questions all go by themselves (Frontier.queued).
 */
export async function deriveFrontier(
  selection: CurrentRuns,
  taskId: string,
  rows: ReadonlyArray<FrontierRunRow>,
  definition: WorkflowDefinition,
  scopeNodes: WorkflowNode[],
  scopeIds: Set<string>,
  // RFC-354 — the FRAME being scheduled: the wrapper generation row this scope
  // runs in (null at the top) plus the round inside it. Rows of other frames —
  // an earlier round, a sibling generation, a nested wrapper's body — are
  // invisible here, which is exactly what makes nested loops safe (audit S-6).
  frame: { readonly containerRunId: string | null; readonly iteration: number },
  upstreamsOf: Map<string, string[]>,
  inFlight: ReadonlySet<string>,
  dispatchedThisInvocation: ReadonlySet<string>,
  openClarifyNodeIds: ReadonlySet<string>,
  askingRunIds: ReadonlySet<string> = new Set(),
  dispatchedPendingRowIds: ReadonlySet<string> = new Set(),
  // RFC-120 T9 (model A): effective handler nodes (override ?? designer) of a
  // deferred-dispatch task's undispatched designer task_questions. Each is kept
  // OUT of `completed` (its done draft is NOT a completion — downstream blocks)
  // and parked awaiting_human until batch-dispatch mints its rerun. Empty for
  // every non-deferred task → byte-for-byte today's frontier (golden-lock).
  deferredHandlerNodeIds: ReadonlySet<string> = new Set(),
  stayedInTheWay: ReadonlySet<string> = new Set(),
  queuedNodeIds: ReadonlySet<string> = new Set(),
): Promise<Frontier> {
  // Sorted once: what follows asks for every wrapper of the scope which runs are where.
  const runs = runsByPlace(rows)
  const latestPerNode = await latestRunPerNode(selection, taskId, rows, scopeIds, frame, runs)
  const freshestSettled = await freshestVisible(rows, runs, definition, scopeIds, frame)

  // Pass 1 — done∧fresh (old seed口径) + exhausted (loop-max true terminal,
  // HIGH-2). An asking agent's `done` run with an OPEN clarify session is NOT a
  // completion (it is mid-conversation, parked awaiting the answer) — excluded
  // here, bucketed awaitingHuman below (S12: matches the old batch model keeping
  // the asking agent out of `completed` via runOneNode's awaiting_human return).
  const completed = new Set<string>()
  // A wrapper that had finished, by the run in its body that is still to end: it goes on, and what is behind it waits.
  const goesOn = new Map<string, FrontierRunRow>()
  // A wrapper that had finished, and a question for a node in it is not sent yet: it waits, as that node would.
  const holdsUnsent = new Set<string>()
  const exhausted: string[] = []
  for (const [nodeId, r] of latestPerNode) {
    if (askingRunIds.has(r.id)) continue
    // RFC-120 T9: a deferred designer handler's done draft is NOT a completion —
    // exclude it from `completed` so its downstream stays blocked until dispatch.
    if (deferredHandlerNodeIds.has(nodeId)) continue
    // RFC-130 D15: an ISOLATED done run counts as complete ONLY once its delta has
    // been merged back into the canonical worktree (merge_state='merged'). A row
    // still in 'pending-merge' / 'conflict-*' / 'isolating' / 'merge-failed' has a
    // 'done' status (the runner set it) but its output never reached canonical —
    // gating downstream on merge_state closes the crash window (runner-done →
    // daemon crash → merge-back never ran). Legacy / passthrough rows leave
    // merge_state NULL and pass this gate byte-for-byte (golden-lock).
    if (
      r.status === 'done' &&
      (await isNodeRunFresh(r, freshestSettled)) &&
      // RFC-144: the settled set {NULL, merged} now derives from the shared
      // transition table (SETTLED_MERGE_STATES) — in-flight iso states
      // ('isolating' / 'pending-merge' / 'conflict-human' / 'merge-failed' /
      // 'abandoned') are gated out; null/'merged' pass (legacy golden-lock).
      isMergeStateSettled(r.mergeState)
    ) {
      const unfinished = unfinishedBodyRun(r, runs, definition)
      if (unfinished !== null) goesOn.set(nodeId, unfinished)
      else if (
        deferredHandlerNodeIds.size > 0 &&
        [...wrapperInnerDescendants(nodeId, definition)].some((id) =>
          deferredHandlerNodeIds.has(id),
        )
      )
        holdsUnsent.add(nodeId)
      else completed.add(nodeId)
    }
    // RFC-306: a fresh `skipped` row completes its node. The node did not run —
    // by design — and holding the scope open for it would turn every closed
    // branch into `scheduler stalled` (the pre-RFC-306 outcome of a node that
    // could never become ready). No merge_state gate: a skipped node spawns no
    // process and therefore owns no isolated worktree to merge back.
    //
    // Downstream is NOT force-skipped from here. Each downstream node becomes
    // ready and makes its OWN judgment at dispatch (runOneNode), because with
    // `joinMode: 'any'` a node fed by one skipped and one live upstream must
    // still run. Propagation is the emergent result of that per-node judgment,
    // never a graph walk that assumes it.
    else if (r.status === 'skipped' && (await isNodeRunFresh(r, freshestSettled))) {
      completed.add(nodeId)
    }
    // 'exhausted' (loop hit maxIterations without exit) is a TERMINAL FAILURE,
    // not a completion. Marking it completed made a resume invocation see an
    // exhausted top-level loop as done → the task silently flipped failed→done
    // and downstream consumed empty output. Bucket it as a failure so the scope
    // fails consistently on the first run AND any resume. See
    // scheduler-boundary-loop-exhausted-resume.test.ts.
    else if (r.status === 'exhausted') exhausted.push(nodeId)
  }
  // RFC-354 D7: there is no settles-without-row pass any more. A clarify gate
  // that nobody asked is dispatched like every other ready node and settles as
  // a `skipped` row (executor); one with an open session carries its
  // `awaiting_human` park row and is kept out of `ready` below.

  // RFC-092 (audit S-1, design §1.2b): node ids whose ASKING run still has an
  // open (un-answered) clarify session. submitClarifyAnswers mints the rerun
  // row BEFORE writing the answers / flipping the session (clarify.ts, no real
  // transaction under bun:sqlite) — releasing that pending row inside the
  // window would start the rerun without its answers. Derived from the rows we
  // already hold; the set empties the tick after the session flips answered.
  const openAskingNodeIds = new Set<string>()
  if (askingRunIds.size > 0) {
    for (const r of rows) {
      if (askingRunIds.has(r.id)) openAskingNodeIds.add(r.nodeId)
    }
  }

  // A question that a run of an earlier wrapper generation asked parks nothing in this one.
  const openHere =
    askingRunIds.size === 0 ||
    rows.some(
      (row) =>
        askingRunIds.has(row.id) &&
        (row.containerRunId ?? null) === frame.containerRunId &&
        row.iteration === frame.iteration,
    )

  const leftToAPerson = new Set(
    [...deferredHandlerNodeIds].filter((nodeId) => !queuedNodeIds.has(nodeId)),
  )
  const awaitingReview: string[] = []
  const awaitingHuman: string[] = []
  const queued: string[] = []
  const failed: string[] = []
  const unmerged: Frontier['unmerged'] = []
  const blocked: Array<{ nodeId: string; status: string; reason: string }> = []
  const ready: string[] = []
  const pendingAnchors = new Map<string, string>()
  const inTheirOwnWay = new Set<string>()
  let remainingCount = 0
  for (const n of scopeNodes) {
    if (completed.has(n.id)) continue
    remainingCount += 1
    // RFC-120 T9 (model A): a deferred designer handler parks awaiting_human until
    // batch-dispatch mints its rerun (mirrors the askingRunIds park below). Its
    // done draft is not (re-)dispatchable here — dispatchTaskQuestions stamps
    // trigger_run_id + mints the pending rerun, which the next tick picks up once
    // this node leaves the deferred set. Not when the merge of its run broke off:
    // that has failed the node, and no answer of a person makes up for it. Nor
    // when its agent is at work, and has outlived the service that started it: it
    // goes on, and nobody can send it the question before it is through.
    const latest = latestPerNode.get(n.id)
    if (
      holdsUnsent.has(n.id) ||
      (deferredHandlerNodeIds.has(n.id) &&
        latest?.mergeState !== 'merge-failed' &&
        !(latest !== undefined && isAgentAtWork(latest)))
    ) {
      const waitsForAPerson =
        latest?.mergeState === 'conflict-human' ||
        (latest !== undefined && askingRunIds.has(latest.id)) ||
        [n.id, ...wrapperInnerDescendants(n.id, definition)].some((id) => leftToAPerson.has(id))
      ;(waitsForAPerson ? awaitingHuman : queued).push(n.id)
      continue
    }
    // Asking agent parked on an open clarify: its `done` row is mid-conversation,
    // not a completion and not (re-)dispatchable — submitClarifyAnswers mints the
    // rerun. Park it in awaitingHuman so the scope bubbles awaiting_human (and so
    // a `done`-status latest doesn't fall through to no bucket → false stall).
    if (latest !== undefined && askingRunIds.has(latest.id)) {
      awaitingHuman.push(n.id)
      continue
    }
    // RFC-092 (audit S-1): a `pending` latest row is an explicit new-work
    // signal (out-of-band rerun mint by submitClarifyAnswers / review
    // iterate-reject, or a resume placeholder). The per-invocation node-level
    // dedup must NOT permanently mask it — that turned a mid-run clarify
    // answer into a false `scheduler stalled` failure. Release it once per
    // ROW (dispatchedPendingRowIds), and never while its asking session is
    // still open (answer-write race window — see openAskingNodeIds above).
    const pendingAnchorReleasable =
      latest !== undefined &&
      latest.status === 'pending' &&
      !dispatchedPendingRowIds.has(latest.id) &&
      !openAskingNodeIds.has(n.id)
    // RFC-098 B3 (audit S-3 + the RFC-092 documented limitation): a parked
    // WRAPPER row (awaiting_*) gets the same one-shot in-invocation release,
    // keyed on its inner REVIVAL EVIDENCE row (the pending rerun a mid-run
    // clarify answer minted, or the done∧fresh review row an approve flipped
    // — wrapperRevivalEvidence, frontierRules.ts). Without this, a wrapper
    // already in `dispatchedThisInvocation` could never pick up the human
    // action and the task fell back to awaiting_* needing a manual resume.
    //
    // No-busy-loop argument (five layers, mirrors RFC-092 §1.3):
    //   ① the evidence ROW id is recorded into dispatchedPendingRowIds on
    //      dispatch (pendingAnchors below) — the same evidence releases the
    //      wrapper at most once per invocation;
    //   ② a dispatched wrapper enters `inFlight` — no re-dispatch same tick;
    //   ③ the wrapper resume immediately flips its row running — `latest`
    //      leaves awaiting_*, this predicate stops matching while it runs;
    //   ④ the inner runScope consumes a pending evidence row via its
    //      pendingExisting reuse (row flips running → terminal) — the
    //      evidence disappears; NEW evidence can only be minted by a new
    //      human action (fresh ULID re-arms exactly one more release);
    //   ④' while the evidence node's clarify session is still OPEN (answers
    //      mid-write), openAskingNodeIds blocks the release — the next tick
    //      after the session flips answered releases it;
    //   ⑤ pathological leak (inner exits without consuming the pending row —
    //      the known RFC-092 shape): the anchor is already recorded, so no
    //      further release — degrades to the bounded park/stalled semantics.
    const wrapperEvidence =
      latest !== undefined &&
      (latest.status === 'awaiting_human' || latest.status === 'awaiting_review') &&
      WRAPPER_KINDS.has(n.kind)
        ? await wrapperRevivalEvidence(latest, rows, definition, runs)
        : null
    const wrapperAnchorReleasable =
      wrapperEvidence !== null &&
      !dispatchedPendingRowIds.has(wrapperEvidence.rowId) &&
      (wrapperEvidence.retried === true || !openAskingNodeIds.has(wrapperEvidence.nodeId))
    // RFC-306 (design-gate P1#7) — a STALE skip gets the same one-shot release.
    //
    // Without it: `N` is skipped early in an invocation; later in the SAME
    // invocation the deciding upstream re-runs (a review iterate released by a
    // pending anchor) and re-opens the branch. `N`'s skip is now stale, but `N`
    // is already in `dispatchedThisInvocation` and owns no pending row of its
    // own, so it can never go ready again — the scope quiesces and reports
    // `scheduler stalled`, i.e. a NORMAL branch flip surfaces as task failure.
    //
    // The release is keyed on the EVIDENCE — the upstream run that made the skip
    // stale — not on the skip row, so it is one-shot per new upstream generation
    // (layer ① of the RFC-092 no-busy-loop argument): the same upstream row can
    // release this node at most once per invocation, and a further release needs
    // a genuinely newer upstream run.
    const goesOnFor = goesOn.get(n.id)
    const goesOnReleasable = goesOnFor !== undefined && !dispatchedPendingRowIds.has(goesOnFor.id)
    const staleSkipEvidenceId =
      latest !== undefined &&
      latest.status === 'skipped' &&
      !(await isNodeRunFresh(latest, freshestSettled))
        ? ((await freshestUpstreamEvidenceId(
            latest,
            upstreamsOf.get(n.id) ?? [],
            freshestSettled,
          )) ?? null)
        : null
    const staleSkipReleasable =
      staleSkipEvidenceId !== null && !dispatchedPendingRowIds.has(staleSkipEvidenceId)
    // RFC-354 D7 (keeps RFC-076 N6): a clarify gate with no row yet whose
    // session is already open / imminent is NOT dispatched — the park row is
    // about to be minted by collaboration; visiting it now would settle it
    // idle (`skipped`) against a question that is being asked.
    const clarifyWindowOpen = latest === undefined && openHere && openClarifyNodeIds.has(n.id)
    // What an open wrapper reads has run again, and its folder lacks what that has changed: it is in its own way.
    const isInItsOwnWay =
      latest !== undefined &&
      WRAPPER_KINDS.has(n.kind) &&
      holdsWork(latest) &&
      !(await isNodeRunFresh(latest, freshestSettled))
    const dispatchable =
      !clarifyWindowOpen &&
      !(isInItsOwnWay && stayedInTheWay.has(n.id)) &&
      areTransitiveUpstreamsCompleted(n.id, upstreamsOf, completed) &&
      !inFlight.has(n.id) &&
      (pendingAnchorReleasable ||
        wrapperAnchorReleasable ||
        staleSkipReleasable ||
        goesOnReleasable ||
        !dispatchedThisInvocation.has(n.id)) &&
      (goesOnFor !== undefined ||
        (await isDispatchable(latest, n.kind, freshestSettled, rows, definition, runs)) ||
        (latest !== undefined &&
          WRAPPER_KINDS.has(n.kind) &&
          waitsForNoAnswer(latest, definition, runs, { askingRunIds, heldBack: leftToAPerson })))
    if (dispatchable) {
      ready.push(n.id)
      if (isInItsOwnWay) inTheirOwnWay.add(n.id)
      if (latest !== undefined && latest.status === 'pending') {
        pendingAnchors.set(n.id, latest.id)
      } else if (goesOnFor !== undefined) {
        pendingAnchors.set(n.id, goesOnFor.id)
      } else if (staleSkipEvidenceId !== null) {
        // Record the evidence on EVERY ready pass (same reasoning as the wrapper
        // anchor below): a re-skip against the same upstream generation must not
        // release the node a second time.
        pendingAnchors.set(n.id, staleSkipEvidenceId)
      } else if (wrapperEvidence !== null) {
        // Record the wrapper's evidence row EVERY time it goes ready (also on
        // the plain !dispatchedThisInvocation release) so layer ① holds: a
        // re-park at the same window with the same done-review evidence stays
        // parked instead of hot-looping.
        pendingAnchors.set(n.id, wrapperEvidence.rowId)
      }
      continue
    }
    // RFC-095 (audit S-12): EXHAUSTIVE bucketing over the full NodeRunStatus
    // universe — a new status fails compilation here instead of silently
    // becoming an undiagnosable "scheduler stalled". The three park buckets
    // collect UNCONDITIONALLY (pre-RFC-095 semantics: an awaiting/failed row
    // parks regardless of upstream readiness — quiescent priority awaiting_* >
    // failed depends on it; derive-frontier.test.ts locks the failed case).
    // Only the `blocked` diagnostic branches gate on "upstreams complete ∧ not
    // in flight" — waiting-on-upstream / in-flight nodes are not stuck points.
    switch (latest?.status) {
      case 'awaiting_review':
        awaitingReview.push(n.id)
        break
      case 'awaiting_human': {
        const isQueued = waitsInTheQueue(latest, definition, runs, {
          askingRunIds,
          heldBack: leftToAPerson,
          queued: queuedNodeIds,
        })
        ;(isQueued ? queued : awaitingHuman).push(n.id)
        break
      }
      case 'failed':
        failed.push(n.id)
        break
      case 'exhausted':
        break // already collected into the exhausted bucket in pass 1
      default: {
        if (!areTransitiveUpstreamsCompleted(n.id, upstreamsOf, completed)) break
        if (inFlight.has(n.id)) break
        const st = latest?.status
        switch (st) {
          case undefined:
            // clarify / cross-clarify graph-visit no-ops write no row; with an
            // open session pass 2 keeps them unsettled — a normal park, not a
            // dedup pathology. Anything else here was dispatched this
            // invocation and produced no row.
            blocked.push({
              nodeId: n.id,
              status: 'absent',
              reason: openClarifyNodeIds.has(n.id) ? 'open-clarify-window' : 'in-invocation-dedup',
            })
            break
          case 'pending':
            blocked.push({
              nodeId: n.id,
              status: st,
              reason: openAskingNodeIds.has(n.id)
                ? 'open-clarify-window'
                : 'pending-anchor-consumed',
            })
            break
          case 'running':
            blocked.push({
              nodeId: n.id,
              status: st,
              reason: 'orphaned-running-row (restart daemon to reap, audit S-12)',
            })
            break
          case 'canceled':
            // RFC-095: plain canceled rows are revival-dispatchable; only
            // review-supersede marker rows stay parked (see isDispatchable). A
            // plain canceled row lands here only via the per-invocation dedup.
            blocked.push({
              nodeId: n.id,
              status: st,
              reason: isReviewSupersededRow(latest!)
                ? 'review-superseded'
                : 'canceled-in-invocation-dedup',
            })
            break
          case 'skipped':
            blocked.push({
              nodeId: n.id,
              status: st,
              reason: 'skipped-has-no-dispatch-semantics',
            })
            break
          case 'done': {
            // RFC-130 §6.3 / RFC-144: exhaustive over MergeStateOrNull — a done row
            // parked at 'conflict-human' bubbles awaiting_human (decideScopeOutcome);
            // 'merge-failed' is a hard merge failure → the scope fails; 'abandoned'
            // (superseded generation, RFC-144) joins the stale-done dedup bucket like
            // every other stale row; a NEW merge state added to the union without a
            // bucket here is a compile error.
            const ms = (latest?.mergeState ?? null) as MergeStateOrNull
            switch (ms) {
              case 'conflict-human':
                awaitingHuman.push(n.id)
                break
              case 'merge-failed':
                failed.push(n.id)
                if (latest !== undefined) unmerged.push({ nodeId: n.id, runId: latest.id })
                break
              case null:
              case 'isolating':
              case 'pending-merge':
              case 'merged':
              case 'abandoned':
                blocked.push({
                  nodeId: n.id,
                  status: st,
                  reason: 'stale-done-in-invocation-dedup',
                })
                break
              default: {
                const _exhaustive: never = ms
                void _exhaustive
                // Runtime-unknown legacy value — same dedup bucket as before.
                blocked.push({
                  nodeId: n.id,
                  status: st,
                  reason: 'stale-done-in-invocation-dedup',
                })
              }
            }
            break
          }
          case 'interrupted':
            blocked.push({
              nodeId: n.id,
              status: st,
              reason: 'interrupted-in-invocation-dedup',
            })
            break
          default: {
            // awaiting_* / failed / exhausted were collected by the outer
            // switch — anything reaching here is a NEW NodeRunStatus value.
            const _exhaustive: never = st
            void _exhaustive
          }
        }
      }
    }
  }
  // What an open wrapper has changed is not there yet for a node in front of it, and that node needs the complete code.
  const inTheWay = wrappersInTheWay(latestPerNode, definition, inFlight)
  const stepsAside = new Map<string, string>()
  /** Those that run in this drive, as soon as a wrapper is out of their way. */
  const behindAWrapper = new Set<string>()
  const canStart = ready.filter((nodeId) => {
    const waitsFor = inTheWay.filter(
      ({ nodeId: wrapperId, before }) =>
        before.has(nodeId) || (wrapperId === nodeId && inTheirOwnWay.has(nodeId)),
    )
    if (waitsFor.length === 0) return true
    for (const wrapper of waitsFor)
      if (wrapper.because === 'holds-work' && !stayedInTheWay.has(wrapper.nodeId))
        stepsAside.set(wrapper.nodeId, wrapper.run.id)
    if (waitsFor.every(({ because, nodeId: id }) => because === 'at-work' || stepsAside.has(id)))
      behindAWrapper.add(nodeId)
    return false
  })
  const waiting = waitForFollowers(canStart, {
    atWork: new Set([...inFlight, ...behindAWrapper]),
    completed,
    upstreamsOf,
    wrappers: new Set(scopeNodes.flatMap(({ id, kind }) => (WRAPPER_KINDS.has(kind) ? [id] : []))),
    readBy: (nodeId) => {
      const last = latestPerNode.get(nodeId)
      if (last === undefined) return []
      // Its newest run may not name any more what those have read. Nobody starts a finished wrapper for that, though.
      const kept = canStart.includes(nodeId) ? keptRuns(last, runs, definition) : []
      return [last, ...kept].flatMap((run) =>
        Object.keys(parseConsumedJson(run.consumedUpstreamRunsJson)),
      )
    },
  })
  const starts = canStart.filter((nodeId) => !waiting.has(nodeId))
  for (const nodeId of ready) if (!starts.includes(nodeId)) pendingAnchors.delete(nodeId)
  return {
    completed,
    ready: starts,
    stepsAside,
    pendingAnchors,
    awaitingReview,
    awaitingHuman,
    queued,
    failed,
    unmerged,
    exhausted,
    blocked,
    allSettled: remainingCount === 0,
  }
}

/**
 * The nodes that have run, with everything in front of them, and that nothing here starts again: those of the scope, and the
 * ones in its wrappers.
 */
export function nodesThatAreThrough(
  { completed, blocked }: Pick<Frontier, 'completed' | 'blocked'>,
  definition: WorkflowDefinition,
  upstreamsOf: Map<string, string[]>,
): ReadonlySet<string> {
  const haveRun = [
    ...[...completed].filter((id) => areTransitiveUpstreamsCompleted(id, upstreamsOf, completed)),
    // One that has asked something does not count as completed before it has run with the answer.
    ...blocked.flatMap(({ nodeId, status }) => (status === 'done' ? [nodeId] : [])),
  ]
  return new Set(haveRun.flatMap((id) => [id, ...wrapperInnerDescendants(id, definition)]))
}
