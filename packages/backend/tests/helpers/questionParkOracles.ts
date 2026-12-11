// RFC-688 (RFC-294 S15 batch 7a) — the per-role deferred-dispatch park oracles of HEAD a7c921f7f's
// `infrastructure/taskQuestions.ts`, moved verbatim (signatures and statements). They had no production caller: the
// scheduler parks through `taskDagCollaborationOperations.ts` (`loadUndispatchedParkTargets`, all roles together) and the
// recovery reads through `taskCollaborationReads.ts` / task-execution's own copy. The suites use them as oracles that ask
// one ROLE at a time (20 designer calls, 9 self / questioner calls); pointing them at the all-role production function
// would change what they assert, so the oracles stay — here, as test helpers. HEAD's all-role oracle
// (`loadUndispatchedParkTargets`; its two callers in `rfc128-p5-d-autodispatch` now call the scheduler's production
// function) and `hasUndispatchedDesignerQuestions` (no caller at HEAD) are not carried over.
//
// Divergence from production (pre-existing, kept): these read the task's runs through `list({ taskId })`; the scheduler
// reads them through `familyHistory`. The two differ only on history-only rows written by the migration, which the live
// engine never writes.
//
// RFC-120 §18 (model A, corrected) — deferred-dispatch park gate (read-only).
//
// A deferred-dispatch task parks awaiting_human while it has ANY designer-role
// task_questions entry whose source round is answered, not yet dispatched
// (dispatched_at IS NULL) and not confirmed. The scheduler frontier keeps the
// entry's effective handler node (override ?? default designer) OUT of
// `completed` and bubbles awaiting_human; the T2 invariant + S2 stuck detector
// treat that park as VALID (not corrupt/stuck). RFC-120 §18: the gate key is
// `dispatched_at` (committed for execution) — NOT `trigger_run_id` (which now binds
// at the node's RERUN, after dispatch). Dispatching the entry sets dispatched_at →
// it leaves the gate; the frontier then mints only the upstream-frontier handlers
// and the scheduler cascade re-dispatches the rest.
//
// RFC-132 (universal deferred model): the per-task `deferred_question_dispatch`
// flag is DELETED — every task takes this park path (T8 flag 停读; the immediate
// designer-rerun-at-submit path no longer exists).
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm'
import {
  resolveHandlerRun,
  type NodeRunFactSnapshot,
} from '@/modules/task-execution/public/queries'
import { runIdsWithOutput } from '@/modules/collaboration/infrastructure/nodeRunOutputPresence'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { RunLineageView } from '@agent-workflow/shared'

type NodeRunRow = NodeRunFactSnapshot

/** Effective handler nodes (override ?? default designer) that should PARK a
 *  deferred-dispatch task. A node parks only when it has ≥1 UNDISPATCHED designer entry
 *  (`dispatched_at` NULL) AND NO IN-FLIGHT one (Codex H1 re-gate).
 *
 *  Per-question dispatch (部分或全部问题) means a node can hold q1 dispatched (in-flight)
 *  AND q2 staged at the same time. Parking such a node would STRAND q1's already-minted
 *  rerun (deriveFrontier keeps a parked node out of `ready`), so a node with an in-flight
 *  dispatched designer question is NOT parked — it RUNS for q1; q2 stays staged for a later
 *  dispatch that reruns the node again. A dispatched question is IN-FLIGHT until consumed
 *  (its handler run, via the same resolveHandlerRun lineage the read-side uses, reaches
 *  done+output); once consumed, a still-undispatched sibling re-parks the node so a later
 *  dispatch isn't stranded. Empty for any non-deferred task (golden-lock). */
export async function loadUndispatchedDesignerTargets(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
): Promise<Set<string>> {
  // RFC-132 PR-D' 步骤1 (T8 flag 停读): 所有任务走 deferred park 语义（旧 flag 门移除）。
  const entries = await fetchDesignerParkEntries(db, taskId)
  if (entries.length === 0) return new Set()

  const runs = await taskExecutionParticipants.createNodeRunQueries(db).list({ taskId: taskId })
  const outputRunIds = await runIdsWithOutput(
    db,
    taskExecutionParticipants,
    runs.map((r) => r.id),
  )
  return await partitionUndispatchedParkTargets(entries, runs, outputRunIds)
}

/** RFC-120 §18 designer park ENTRIES (clarify answered+continue designer rows + manual designer
 *  rows), the projection partitionUndispatchedParkTargets consumes. */
async function fetchDesignerParkEntries(
  db: PersistenceDb,
  taskId: string,
): Promise<ParkTargetEntry[]> {
  const { taskQuestions } = tablesOf(db)
  const { clarifyRounds } = tablesOf(db)
  const clarifyDesigner = await db
    .select({
      dispatchedAt: taskQuestions.dispatchedAt,
      triggerRunId: taskQuestions.triggerRunId,
      defaultTargetNodeId: taskQuestions.defaultTargetNodeId,
      overrideTargetNodeId: taskQuestions.overrideTargetNodeId,
    })
    .from(taskQuestions)
    .innerJoin(
      clarifyRounds,
      eq(taskQuestions.originNodeRunId, clarifyRounds.intermediaryNodeRunId),
    )
    .where(
      and(
        eq(taskQuestions.taskId, taskId),
        eq(taskQuestions.roleKind, 'designer'),
        ne(taskQuestions.confirmation, 'confirmed'),
        eq(clarifyRounds.status, 'answered'),
        // RFC-120 T9 (Codex H2): a directive='stop' round skips the designer rerun —
        // never park on it (defense; reconcile no longer creates such designer rows).
        eq(clarifyRounds.directive, 'continue'),
      ),
    )
  // RFC-120 §15 (Codex impl-gate H1): a MANUAL designer row has a synthetic origin with NO
  // clarify round, so the INNER JOIN above misses it — yet an undispatched manual row with a
  // handler MUST park its node exactly like a clarify designer row (else the scheduler can
  // complete the task past it, and a later dispatch can't resume a `done` task → the
  // instruction is lost / a rerun is minted post-completion). Manual content is always
  // ready (the instruction IS the content), so it joins NO round — just the same designer
  // park columns, fed through the IDENTICAL undispatched/in-flight/consumed classification.
  const manualDesigner = await db
    .select({
      dispatchedAt: taskQuestions.dispatchedAt,
      triggerRunId: taskQuestions.triggerRunId,
      defaultTargetNodeId: taskQuestions.defaultTargetNodeId,
      overrideTargetNodeId: taskQuestions.overrideTargetNodeId,
    })
    .from(taskQuestions)
    .where(
      and(
        eq(taskQuestions.taskId, taskId),
        eq(taskQuestions.roleKind, 'designer'),
        eq(taskQuestions.sourceKind, 'manual'),
        ne(taskQuestions.confirmation, 'confirmed'),
      ),
    )
  return [...clarifyDesigner, ...manualDesigner]
}

/** The minimal park-source entry projection both the designer (clarify + manual) and the
 *  RFC-128 P5-BC self/questioner park sources feed to {@link partitionUndispatchedParkTargets}. */
interface ParkTargetEntry {
  dispatchedAt: number | null
  triggerRunId: string | null
  defaultTargetNodeId: string | null
  overrideTargetNodeId: string | null
}

/** Shared HOME-node park classification (RFC-120 §18 Codex H1; RFC-128 P5-BC reuse). A home
 *  node parks iff it has ≥1 UNDISPATCHED entry (`dispatched_at` NULL) AND NO IN-FLIGHT one.
 *  A dispatched entry is in-flight UNTIL consumed (its handler run, via the SAME
 *  resolveHandlerRun lineage the read-side uses, reaches `done` — incl. done-no-output, a clarify-ask
 *  follow-up round; 2026-07-01 deadlock fix, mirrors isDispatchedEntryConsumed 'in-flight'); once consumed a
 *  still-undispatched sibling re-parks the node so a later dispatch isn't stranded. Parking
 *  a node with an in-flight dispatched entry would STRAND its already-minted rerun
 *  (deriveFrontier keeps a parked node out of `ready`), so such a node is NOT parked — it
 *  RUNS; the undispatched sibling stays staged for a later dispatch that reruns the node
 *  again. RFC-131 T4 去借壳: keys on the EFFECTIVE TARGET (override ?? default — where the rerun is
 *  minted; a reassign moves the run to the target node), not the origin home, else a reassigned
 *  question would park its origin node while its rerun is in flight on the target. */
async function partitionUndispatchedParkTargets(
  entries: ReadonlyArray<ParkTargetEntry>,
  runs: ReadonlyArray<NodeRunRow>,
  outputRunIds: ReadonlySet<string>,
): Promise<Set<string>> {
  if (entries.length === 0) return new Set()
  const lineageViews = runs.map(
    (r): RunLineageView => ({
      id: r.id,
      seq: r.seq,
      nodeId: r.nodeId,
      iteration: r.iteration,
      loopIter: 0,
      rerunCause: r.rerunCause,
      status: r.status,
      startedAt: r.startedAt,
      hasOutput: outputRunIds.has(r.id),
      parentNodeRunId: r.parentNodeRunId,
      shardKey: r.shardKey ?? null, // RFC-172b T1
    }),
  )
  const hasUndispatched = new Set<string>()
  const hasInFlight = new Set<string>()
  for (const e of entries) {
    const target = e.overrideTargetNodeId ?? e.defaultTargetNodeId
    if (target === null || target === '') continue
    if (e.dispatchedAt === null) {
      hasUndispatched.add(target)
      continue
    }
    // Dispatched → in-flight UNTIL consumed (handler run done, via lineage — see park-note).
    if (e.triggerRunId === null) {
      hasInFlight.add(target) // queued (frontier rerun pending; not yet bound)
      continue
    }
    const anchorRow = runs.find((r) => r.id === e.triggerRunId)
    if (!anchorRow) {
      hasInFlight.add(target) // stamped but run GC'd → treat as in-flight, not consumed
      continue
    }
    const hr = await resolveHandlerRun({
      effectiveTargetNodeId: anchorRow.nodeId,
      iteration: anchorRow.iteration,
      loopIter: 0,
      triggerRunId: e.triggerRunId,
      runs: lineageViews,
      // RFC-172b (T4): scope the park in-flight check to the anchor's shard — a workgroup member's
      // park must not be released/held by a SIBLING member's run. null (non-member) → undefined =
      // shard-blind (golden-lock).
      shardKey: anchorRow.shardKey === null ? undefined : anchorRow.shardKey,
    })
    // in-flight consume bar (RFC-128 2026-07-01 deadlock fix — mirrors isDispatchedEntryConsumed
    // 'in-flight'): a done handler, INCLUDING done-no-output (a clarify-ask follow-up round;
    // runner.ts:1321 — done PERMANENTLY without a <workflow-output> port), has terminated → NOT
    // in-flight → the node may park (it is not running a rerun, so parking strands nothing). Only
    // NON-done (pending/running/failed) keeps it in-flight. Keying on done+output here would strand
    // the node in-flight forever across a multi-round clarify chain (its handler is done-no-output).
    const consumed = hr !== null && hr.status === 'done'
    if (!consumed) hasInFlight.add(target)
  }
  const out = new Set<string>()
  for (const t of hasUndispatched) if (!hasInFlight.has(t)) out.add(t)
  return out
}

/**
 * RFC-128 P5-BC (clean-path ③) — the self/questioner mirror of
 * {@link loadUndispatchedDesignerTargets}. Effective HOME nodes (default asking/questioner
 * node ?? override) that should PARK a deferred-dispatch task because they hold a
 * control-channel-SEALED but not-yet-dispatched self/questioner question.
 *
 * Differs from the designer source on the readiness key: a self/questioner park keys on the
 * entry's OWN `sealed_at IS NOT NULL` (control-channel seal), NOT a `clarify_rounds.status =
 * 'answered'` join. A PARTIAL seal leaves the round 'awaiting_human' forever (RFC-128 §2
 * partial is pure-derived), so the designer source's `status='answered'` + `directive='continue'`
 * join would miss every partial-sealed self/questioner question. `sealed_at` is the exact
 * "answered (control channel), awaiting dispatch" marker — set ONLY by sealRoundQuestions
 * (RFC-132 deleted the quick-channel immediate-mint path, so every continuation flows
 * through a seal).
 *
 * The undispatched / in-flight / consumed classification is the SHARED
 * {@link partitionUndispatchedParkTargets} (byte-for-byte the designer source's tail).
 */
export async function loadUndispatchedSelfQuestionerTargets(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
): Promise<Set<string>> {
  // RFC-132 PR-D' 步骤1 (T8 flag 停读): 所有任务走 deferred park 语义。
  const entries = await fetchSelfQuestionerParkEntries(db, taskId)
  if (entries.length === 0) return new Set()

  const runs = await taskExecutionParticipants.createNodeRunQueries(db).list({ taskId: taskId })
  const outputRunIds = await runIdsWithOutput(
    db,
    taskExecutionParticipants,
    runs.map((r) => r.id),
  )
  return await partitionUndispatchedParkTargets(entries, runs, outputRunIds)
}

/** RFC-128 P5-BC self/questioner park ENTRIES (control-channel SEALED, not-confirmed self/q rows),
 *  the projection partitionUndispatchedParkTargets consumes.
 *  RFC-128 P5-BC §5.2.14 mixed-path step 2 (park-starve fix): a home that was sealed-undispatched
 *  (q1, control channel) but whose round got QUICK-finalized no longer parks here — the quick
 *  finalize CONSUMES (marks `confirmation='confirmed'`) the round's sealed-undispatched self/q
 *  entries, and this query excludes `confirmation='confirmed'`. So the superseded q1 drops out
 *  automatically (no starvation, no re-park duplicate). */
async function fetchSelfQuestionerParkEntries(
  db: PersistenceDb,
  taskId: string,
): Promise<ParkTargetEntry[]> {
  const { taskQuestions } = tablesOf(db)
  return db
    .select({
      dispatchedAt: taskQuestions.dispatchedAt,
      triggerRunId: taskQuestions.triggerRunId,
      defaultTargetNodeId: taskQuestions.defaultTargetNodeId,
      overrideTargetNodeId: taskQuestions.overrideTargetNodeId,
    })
    .from(taskQuestions)
    .where(
      and(
        eq(taskQuestions.taskId, taskId),
        inArray(taskQuestions.roleKind, ['self', 'questioner']),
        ne(taskQuestions.confirmation, 'confirmed'),
        isNotNull(taskQuestions.sealedAt),
      ),
    )
}
