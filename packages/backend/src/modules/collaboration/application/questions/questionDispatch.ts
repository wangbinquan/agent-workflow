// RFC-120 / RFC-349 SQLite §18 — one-click batch-dispatch of deferred designer
// questions via UPSTREAM-FRONTIER mint + per-node queue (NOT the old mint-all-upfront).
// RFC-689 (RFC-294 S15 batch 7b): moved from HEAD fdde7a191's `infrastructure/taskQuestionDispatch.ts` (deleted, no
// forwarder). The reads, the one transaction's statements and the deferred markers' clear are the ports'
// (`../ports/questionDispatch.ts`, implemented in `infrastructure/questions/questionDispatchStore.ts`); the commit's
// callback, its three refusals and the sentinels' mapping stay inline here, in HEAD's order; the pure rules are
// `../../domain/questionDispatchPlan.ts`.
//
// A deferred-dispatch task (tasks.deferred_question_dispatch) records a designer-scoped
// cross-clarify answer WITHOUT triggering the designer rerun (crossClarify
// .submitCrossClarifyAnswers → 'designer-deferred'); the round's designer task_questions
// rows are created undispatched (dispatched_at NULL) and the scheduler frontier parks the
// task awaiting_human (the scheduler's park read, taskDagCollaborationOperations.ts
// loadQuestionTargets, keyed on dispatched_at). dispatchTaskQuestions is the
// explicit "下发" the human triggers once the handlers are chosen:
//
//   1. Mark the SELECTED still-undispatched designer entries `dispatched_at` (committed
//      for execution) — this RELEASES the park (their effective handler nodes leave the
//      gate). `trigger_run_id` is NOT stamped here: binding happens at the node's RERUN
//      (buildExternalFeedbackContext), not at batch-dispatch.
//   2. Mint a rerun for ONLY the UPSTREAM FRONTIER of the affected handler-node set —
//      the affected nodes with NO affected ancestor in the dataflow DAG. A frontier node
//      A is upstream of an affected node B ⟹ mint A only; A's fresh `done` then makes B's
//      downstream draft STALE (RFC-074 provenance freshness) → the scheduler cascade
//      demotes + re-dispatches B against A's fresh output → B drains ITS queue. A and B
//      are NEVER minted-to-run simultaneously (the mint-all-upfront double-execution /
//      ordering / consumption-mismatch bugs are dissolved — §18.3).
//   3. Resume is the CALLER's job (resumeTask), mirroring the clarify route.
//
// The dispatched_at stamp + the frontier mints commit TOGETHER in one transaction (a crash
// between would either strand a released-but-un-minted frontier node — its draft is fresh
// so it never re-runs — or orphan a pending rerun while the gate still parks it; a
// concurrent dispatcher's SELECT-still-NULL guard sees a short group, throws, and rolls
// the whole tx back: no stamp, no mint, no orphan). Per-target consumption / C1 graph
// exclusion / dispatch-time trigger_run_id binding are GONE — the per-node queue model
// (buildExternalFeedbackContext / markClarifyRoundsConsumedBy) replaces them.
import {
  createRunHistorySnapshot,
  isTurnEngineTaskSubject,
  nextRetryIndex,
  taskSubjectFromDefinition,
  workgroupHasNoLeader,
  type NodeRunDispatchFacts,
  type RerunReach,
} from '@/modules/task-execution/public/queries'
import {
  humanGateNodeProjectionFence,
  type HumanGateNodeRunMintRequest,
} from '@/modules/task-execution/public/participants'
import { nodeRunMintIdentityForSlot } from '@/modules/task-execution/public/types'
import {
  canonicalHumanGateRequestHash,
  canonicalHumanGateValueJson,
  deriveHumanGateCompatibilityKey,
  type CanonicalHumanGateRequest,
} from '../../domain/canonicalGateRequest'
import {
  decodeQuestionDispatchManifest,
  decodeQuestionDispatchReceipt,
  encodeQuestionDispatchManifest,
  encodeQuestionDispatchReceipt,
  type QuestionDispatchManifest,
  type QuestionDispatchReceiptEnvelope,
} from '../../domain/questionDispatchDecision'
import { gateDecisionReceipt } from '../../domain/gateReceipt'
import { isClarifyQuestionSealed } from '../../domain/clarifyAnswers'
import {
  assertTaskAcceptsQuestions,
  QUESTION_DISPATCH_CLOSED_TASK_STATUSES,
} from '../../domain/taskQuestionAdmission'
import { TASK_QUESTION_CONFLICT } from '../../domain/taskQuestionConflicts'
import {
  CLOSED_LEDGER,
  decisionResultFromEnvelope,
  effectiveTarget,
  entryOriginIds,
  isBorrowHomeFor,
  isStillToReadItsAnswers,
  ledgerDesc,
  mapEntryShards,
  parseDefinition,
  questionDispatchPayload,
  resolveNodeAgentId,
  resolveNodeAgentName,
  type DispatchedRerun,
  type DispatchTaskQuestionsDecisionResult,
  type DispatchTaskQuestionsResult,
  type LedgerResolution,
} from '../../domain/questionDispatchPlan'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { HumanGateTaskLockPort } from '../../composition/required-ports'
import { ulid } from 'ulid'
import {
  type CauseClass,
  causeClassForEntry,
  isDispatchedEntryConsumed,
} from '../clarify/rerunLedger'
import { evaluateDesignerRerunReadiness } from '../clarify/designerReadiness'
import { nodesAtWork, rerunReachOf, waitingForAnother } from './rerunReach'
import { taskNodeHasRun } from './taskQuestionBoard'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { sha256Hex } from '@/platform/contracts/hash'
import { createLogger } from '@/platform/logging/logger'
import { committedEventGroupId, type CommittedEventRef } from '@/platform/events/committed/types'
import {
  isAgentNodeKind,
  type RunLineageView,
  type WorkflowDefinition,
  WORKGROUP_TURN_LEADER_NODE_ID as WG_LEADER_NODE_ID,
  WORKGROUP_TURN_MEMBER_NODE_ID as WG_MEMBER_NODE_ID,
} from '@agent-workflow/shared'
import type { BegunHumanGateOperation } from '../ports/humanGateOperationStore'
import type {
  DispatchTaskQuestionsActor,
  DispatchTaskQuestionsCommittedEventIdentity,
  DispatchTaskQuestionsDecisionArgs,
  QuestionDispatchDependencies,
  QuestionDispatchJournalPorts,
  QuestionDispatchReads,
  QuestionDispatchSession,
} from '../ports/questionDispatch'
import type { TaskQuestionEntry } from '../ports/taskQuestionBoard'

export type {
  DispatchTaskQuestionsActor,
  DispatchTaskQuestionsDecisionArgs,
  DispatchTaskQuestionsDecisionResult,
}

// RFC-311 (audit L2-5) — this file's per-task run fetches never consume the
// heavy columns (prompt_text, iso/inventory/startup JSON, pre-snapshots…), but
// two of them run INSIDE the dispatch write transaction, so the big-TEXT
// decode extended write-lock hold time. All four share this light projection;
// the compiler flags any future consumer of a column missing here.
type DispatchRunRow = NodeRunDispatchFacts

const log = createLogger('task-questions.dispatch')

interface PreparedQuestionDispatchDecision {
  readonly taskLock: HumanGateTaskLockPort
  readonly historyRestrictions: HistoryRestrictionPort
  readonly operationId: string
  readonly request: CanonicalHumanGateRequest
  readonly idempotencyKey: string
  readonly manifestJson: string
  readonly gateRef: string
  readonly capturedGateRevision: number
  readonly capture: { envelope?: QuestionDispatchReceiptEnvelope }
}

type TaskQuestionRow = TaskQuestionEntry

const EMPTY_RESULT: DispatchTaskQuestionsResult = {
  reruns: [],
  dispatchedEntryIds: [],
  deferred: [],
}

async function replayCommittedQuestionDispatch(input: {
  reads: QuestionDispatchReads
  taskId: string
  entryIds: readonly string[]
  actor: DispatchTaskQuestionsActor
  decision: DispatchTaskQuestionsDecisionArgs
}): Promise<DispatchTaskQuestionsDecisionResult | null> {
  const gateRef = `questions:${input.taskId}`
  const payload = questionDispatchPayload(input.entryIds)
  const rows = await input.reads.replayOperations(input.taskId, gateRef)
  const explicit = input.decision.idempotencyKey
  const candidate = rows.find((row) => {
    if (explicit !== undefined && row.idempotencyKey !== explicit) return false
    if (row.receiptJson === null || row.actorUserId !== input.actor.userId) return false
    let manifest: QuestionDispatchManifest
    try {
      manifest = decodeQuestionDispatchManifest(row.manifestJson)
    } catch {
      return false
    }
    const request: CanonicalHumanGateRequest = {
      schemaVersion: 1,
      taskId: input.taskId,
      gateKind: 'questions',
      operationKind: 'decide',
      gateRef,
      actorUserId: input.actor.userId,
      expectedTaskRevision: input.decision.expectedTaskRevision ?? row.expectedTaskRevision,
      expectedGateRevision: input.decision.expectedGateRevision ?? row.expectedGateRevision,
      payload,
    }
    return (
      canonicalHumanGateRequestHash(request) === row.requestHash &&
      canonicalHumanGateRequestHash(manifest.request) === row.requestHash
    )
  })
  if (candidate === undefined) {
    if (explicit !== undefined && rows.some((row) => row.idempotencyKey === explicit)) {
      throw new ConflictError(
        'human-gate-idempotency-conflict',
        'question dispatch idempotency key is already bound to another request',
      )
    }
    return null
  }
  return decisionResultFromEnvelope(decodeQuestionDispatchReceipt(candidate.receiptJson!), true)
}

async function ensureLegacyQuestionGateRevision(input: {
  session: QuestionDispatchSession
  journal: QuestionDispatchJournalPorts
  taskId: string
  expectedTaskRevision: number
  gateRef: string
  now: number
}): Promise<number> {
  const current = await input.session.latestGateRevision(input.journal, input.gateRef)
  if (current !== 0) return current
  const request: CanonicalHumanGateRequest = {
    schemaVersion: 1,
    taskId: input.taskId,
    gateKind: 'questions',
    operationKind: 'legacy-seed',
    gateRef: input.gateRef,
    actorUserId: null,
    expectedTaskRevision: input.expectedTaskRevision,
    expectedGateRevision: 0,
    payload: {
      kind: 'legacy-seed',
      factDigest: sha256Hex(
        canonicalHumanGateValueJson({ taskId: input.taskId, gateRef: input.gateRef }),
      ),
    },
  }
  const begun = await input.session.beginOperation(input.journal, {
    operationId: ulid(input.now),
    request,
    idempotencyKey: `legacy:${input.gateRef}:1`,
    now: input.now,
  })
  await input.session.commitOperation(input.journal, {
    operationId: begun.operation.id,
    expectedClaimEpoch: begun.operation.claimEpoch,
    receiptJson: canonicalHumanGateValueJson({
      schemaVersion: 1,
      kind: 'legacy-seed',
      gateRef: input.gateRef,
      gateRevision: 1,
    }),
    now: input.now,
  })
  await input.session.completeOperation(input.journal, {
    operationId: begun.operation.id,
    expectedClaimEpoch: begun.operation.claimEpoch,
    now: input.now,
  })
  return 1
}

/** Thrown inside the atomic tx to roll it back when a concurrent dispatcher already
 *  claimed part of the selection (→ no stamp, no mint, no orphan). */
class ConcurrentClaim extends Error {}

/** Thrown inside the atomic tx to roll it back when a concurrent dispatch already left an
 *  OPEN (unconsumed) dispatched question on an affected node (→ ConflictError). RFC-133: carries
 *  the blocker run (when one exists) so the ConflictError can surface WHAT to wait for. */
class NodeDispatchInFlight extends Error {
  constructor(readonly blocker: { nodeId: string; runId?: string; runStatus?: string }) {
    super(`node ${blocker.nodeId} already has an open (unconsumed) dispatched question`)
  }
}

/** Thrown inside the atomic tx to roll it back when a concurrent reassign/reconcile moved an
 *  entry's effective target (or origin) since the mint plan was computed (→ retryable
 *  ConflictError so the caller re-plans against the new target). */
class TargetChanged extends Error {
  constructor(readonly entryId: string) {
    super(`task_question ${entryId} effective target changed since the dispatch plan was computed`)
  }
}

// RFC-128 P5-BC (§5.2.12 F3) — the rerun-cause class an entry's dispatch mints, derived from its
// 承接 role. CauseClass + causeClassForEntry + the immediate-ledger oracle live in
// ../clarify/rerunLedger (RFC-133 moved causeClassForEntry there so the queued-entry
// cause guard shares the ONE definition).
// Auto-split dispatch priority (§5.2.13): self/questioner (blocking-output, §0) BEFORE designer.
const CAUSE_PRIORITY: Record<CauseClass, number> = {
  'clarify-answer': 0,
  'cross-clarify-questioner-rerun': 1,
  'cross-clarify-answer': 2,
}

/**
 * RFC-128 P5-BC dispatch readiness gate (F2, §5.2.11). Every CLARIFY-derived requested entry
 * must be SEALED before dispatch (manual entries are always sealed — the instruction IS the
 * content). Keyed on the seal MARKER: the entry's own `sealed_at` OR its round being 'answered'
 * (a full seal backfills no per-entry sealed_at on the designer rows it creates) — NOT
 * answerSummary (a partial round leaves it unreliable, Codex F3). Throws (fail-fast precondition,
 * nothing stamped) when ANY requested clarify entry is unsealed.
 */
async function assertRequestedEntriesSealed(
  reads: QuestionDispatchReads,
  requested: readonly TaskQuestionRow[],
): Promise<void> {
  const clarifyEntries = requested.filter((e) => e.sourceKind !== 'manual')
  const unsealed = clarifyEntries.filter((e) => !isClarifyQuestionSealed(undefined, e.sealedAt))
  if (unsealed.length === 0) return
  // The remaining (sealed_at NULL) entries may still be on a fully-answered round (full seal
  // backfills no per-entry sealed_at). Resolve those rounds; only entries on a non-answered
  // round are genuinely unsealed.
  const originIds = Array.from(new Set(unsealed.map((e) => e.originNodeRunId)))
  const rounds = await reads.roundStatuses(originIds)
  const answeredOrigins = new Set(
    rounds.filter((r) => isClarifyQuestionSealed(r.status, null)).map((r) => r.origin),
  )
  const stillUnsealed = unsealed.filter((e) => !answeredOrigins.has(e.originNodeRunId))
  if (stillUnsealed.length > 0) {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.notSealed,
      `cannot dispatch ${stillUnsealed.length} question(s) (${stillUnsealed
        .map((e) => e.id)
        .join(
          ', ',
        )}): their answer is not sealed yet. Seal (answer) every question before dispatching it.`,
    )
  }
}

/**
 * RFC-172 (route 2, S0) — each entry's fan-out SHARD (`../../domain/questionDispatchPlan.ts` keeps the rule): one
 * batched `IN(...)` read of the clarify origins' rounds, on whichever handle the reader stands on — the read port
 * (the root handle) or the commit's session (its in-transaction recheck).
 *
 * Returns entry.id → shardKey|null.
 */
export async function resolveEntryShardKeys(
  reader: Pick<QuestionDispatchReads, 'roundShards'>,
  entries: readonly TaskQuestionRow[],
): Promise<Map<string, string | null>> {
  const originIds = entryOriginIds(entries)
  const shardByOrigin = new Map<string, string | null>()
  if (originIds.length > 0) {
    const rounds = await reader.roundShards(originIds)
    for (const r of rounds) shardByOrigin.set(r.origin, r.askingShardKey)
  }
  return mapEntryShards(entries, shardByOrigin)
}

/**
 * Batch-dispatch the deferred designer task_questions in `entryIds`: stamp them
 * dispatched_at, mint the upstream-frontier handler reruns, leave the rest to the
 * scheduler cascade. Resume is the caller's job.
 */
export async function dispatchTaskQuestions(
  dependencies: QuestionDispatchDependencies,
  taskId: string,
  entryIds: string[],
  actor: DispatchTaskQuestionsActor,
  committedEventIdentity?: DispatchTaskQuestionsCommittedEventIdentity,
  /** `mayWait`: what cannot go now waits in the queue, and is sent by itself later. Otherwise it is refused. */
  { mayWait = false }: { readonly mayWait?: boolean } = {},
): Promise<DispatchTaskQuestionsResult> {
  if (entryIds.length === 0) return EMPTY_RESULT
  // RFC-140 W2 (Codex design-gate rounds 3-4): the QUESTION-WRITE lock (B) is acquired HERE —
  // around the WHOLE read→plan→stamp pipeline — not just the stamp+mint tx. The auto-dispatch
  // deferred marker is stamped from the pre-tx `deferredEntries` plan; with the lock only on the
  // tx, a stage/unstage could interleave between the plan read and the stamp and resurrect a
  // withdrawn dispatch intent (a millisecond-timestamp CAS was rejected as the guard — same-ms
  // unstage+re-stage collides). Lock discipline: callers MUST NOT hold lock B when calling this
  // (the semaphore is non-reentrant); stageTaskQuestion takes the same lock (RFC-140).
  const permits = dependencies.permits
  return await permits
    .getTaskQuestionWriteSem(taskId)
    .run(() =>
      dispatchTaskQuestionsLocked(
        dependencies,
        taskId,
        entryIds,
        actor,
        undefined,
        committedEventIdentity,
        mayWait,
      ),
    )
}

/** RFC-333 T9 — route/MCP decision entry. Domain stamping, rerun minting,
 * lifecycle release, one canonical continuation, and the replay receipt share
 * the same transaction. The returned continuation ref is composition-only. */
export async function dispatchTaskQuestionsWithDecision(
  dependencies: QuestionDispatchDependencies,
  taskId: string,
  entryIds: string[],
  actor: DispatchTaskQuestionsActor,
  decision: DispatchTaskQuestionsDecisionArgs,
  taskLock: HumanGateTaskLockPort,
  options: { readonly historyRestrictions: HistoryRestrictionPort },
): Promise<DispatchTaskQuestionsDecisionResult> {
  if (entryIds.length === 0) {
    throw new ValidationError(
      'entry-ids-required',
      'entryIds (a non-empty array of task_question ids) is required',
    )
  }
  const { reads } = dependencies
  const replay = await replayCommittedQuestionDispatch({
    reads,
    taskId,
    entryIds,
    actor,
    decision,
  })
  // Whoever sends the same again without a key of the request means what is there now. What that dispatch has held back may
  // have been taken out of the queue since, and put in again; and its node may be through.
  const heldBack = replay?.deferred.map(({ entryId }) => entryId) ?? []
  const isStillToBeSent =
    decision.idempotencyKey === undefined &&
    heldBack.length > 0 &&
    (await reads.requestedEntries(taskId, heldBack)).length > 0
  if (replay !== null && !isStillToBeSent) return replay

  const capture: PreparedQuestionDispatchDecision['capture'] = {}
  try {
    await dependencies.permits.getTaskQuestionWriteSem(taskId).run(() =>
      dispatchTaskQuestionsLocked(dependencies, taskId, entryIds, actor, {
        args: decision,
        capture,
        taskLock,
        historyRestrictions: options?.historyRestrictions,
      }),
    )
  } catch (error) {
    // Nothing has changed for them: they wait in the queue, and are sent by themselves.
    if (replay !== null && error instanceof ConflictError) {
      const queued = new Set((await reads.deferredEntryIds(taskId)).map(({ id }) => id))
      const left = await reads.requestedEntries(taskId, heldBack)
      if (left.every(({ id }) => queued.has(id))) return replay
    }
    throw error
  }
  if (capture.envelope === undefined) {
    throw new ConflictError(
      'question-dispatch-conflict',
      `task question dispatch for task ${taskId} did not commit a durable decision`,
    )
  }
  return decisionResultFromEnvelope(capture.envelope, false)
}

/** RFC-140 W2 (Codex impl-gate P1) — the auto-redispatch entry: SELECT the deferred
 *  set (marker + undispatched + still staged) and dispatch it in ONE lock-B holding. The tick's
 *  select and the dispatch MUST share the lock: a pre-selected id list handed to the public
 *  dispatchTaskQuestions would race a concurrent unstage — the withdrawn entry's marker/staged
 *  are cleared, but dispatch filters on neither, so the stale id would still dispatch withdrawn
 *  work. Returns EMPTY_RESULT when nothing is queued. */
export async function dispatchDeferredTaskQuestions(
  dependencies: QuestionDispatchDependencies,
  taskId: string,
  actor: DispatchTaskQuestionsActor,
  opts?: {
    /** Codex impl-gate round-2 P2 — when the dispatch fails with a ConflictError whose code
     *  this predicate accepts, clear the markers of THIS attempt's selected ids INSIDE the same
     *  lock-B holding (then rethrow, if nothing is left in the queue). Clearing after the lock is released races a queued user
     *  dispatch that stamps FRESH markers — a task-wide post-hoc clear would wipe those too.
     *  When the refusal names the entries that cannot be sent (`details.entryIds`), only their rounds leave
     *  the queue, and the rest goes. */
    clearMarkersOn?: (conflictCode: string) => boolean
    /** The nodes that are at work in the drive which asks. While one of the questions is for one of them, the whole set
     *  waits: it must not be split (see `autoDispatchDeferredQuestions`). For what this drive has only found, see
     *  `nodesNotThroughYet`. */
    atWork?: ReadonlySet<string>
  },
): Promise<DispatchTaskQuestionsResult> {
  const permits = dependencies.permits
  return await permits.getTaskQuestionWriteSem(taskId).run(async () => {
    const deferred = await dependencies.reads.deferredEntryIds(taskId)
    if (deferred.length === 0) return EMPTY_RESULT
    // A node's row says `done` as soon as its agent has ended; its change is merged into the task's folder after that. A
    // new run would take the place of that one: the merge would be refused, and whoever needs the folder would wait for
    // good. Nothing else sends questions while the task runs.
    let queue = await dependencies.reads.requestedEntries(
      taskId,
      deferred.map(({ id }) => id),
    )
    if (queue.some((entry) => opts?.atWork?.has(effectiveTarget(entry) ?? ''))) return EMPTY_RESULT
    const mayHandBack = (code: string): boolean => opts?.clearMarkersOn?.(code) === true
    const handBack = async (
      isHandedBack: (entry: TaskQuestionRow) => boolean,
      why: ConflictError | string,
    ): Promise<void> => {
      const handedBack = queue.filter(isHandedBack).map(({ id }) => id)
      await dependencies.store.clearDeferredMarkers(handedBack, Date.now())
      queue = queue.filter((entry) => !isHandedBack(entry))
      if (queue.length === 0 && typeof why !== 'string') throw why
      log.warn('deferred task questions that cannot be sent are left to a person', {
        taskId,
        reason: typeof why === 'string' ? why : why.code,
        entryCount: handedBack.length,
      })
    }
    // A round is not split (RFC-163 AC-3). Else the agent that has asked would go on before those that its questions were
    // given to as well. And when it was told to stop asking, nothing would keep the task until a person has sent them theirs.
    const isOfOneOf =
      (rounds: { has(origin: string): boolean }) =>
      (entry: TaskQuestionRow): boolean =>
        rounds.has(entry.originNodeRunId)

    // Each time at least one of them leaves the queue. It may have been what another one waited for.
    for (; queue.length > 0; ) {
      const notThrough = await nodesNotThroughYet(
        dependencies,
        taskId,
        new Set(queue.flatMap((entry) => effectiveTarget(entry) ?? [])),
      )
      const later = queue.filter((entry) => notThrough.has(effectiveTarget(entry) ?? ''))
      // What waits is refused only once it is sent. For a round that was given to several nodes that is certain now.
      if (
        later.some(
          ({ roleKind, sourceKind }) => roleKind === 'designer' && sourceKind !== 'manual',
        ) &&
        mayHandBack(TASK_QUESTION_CONFLICT.roundMultiTarget)
      ) {
        const isOfASplitRound = isOfOneOf(
          roundsForSeveralNodes(await dependencies.reads.openDesignerEntries(taskId)),
        )
        if (queue.some(isOfASplitRound)) {
          await handBack(isOfASplitRound, TASK_QUESTION_CONFLICT.roundMultiTarget)
          continue
        }
      }
      const ids = queue.filter((entry) => !later.includes(entry)).map(({ id }) => id)
      if (ids.length === 0) break
      try {
        return await dispatchTaskQuestionsLocked(dependencies, taskId, ids, actor)
      } catch (err) {
        if (!(err instanceof ConflictError) || !mayHandBack(err.code)) throw err
        const refused = (err.details as { readonly entryIds?: readonly string[] } | undefined)
          ?.entryIds
        const rounds = new Set(
          queue.flatMap(({ id, originNodeRunId }) =>
            ids.includes(id) && refused?.includes(id) === true ? [originNodeRunId] : [],
          ),
        )
        await handBack(rounds.size === 0 ? ({ id }) => ids.includes(id) : isOfOneOf(rounds), err)
      }
    }
    return EMPTY_RESULT
  })
}

/** The rounds of which the questions were given to more than one node. A round goes to one (RFC-128 §5.2.13): none of its questions can be
 *  sent before a person has given them all to the same node. By the run of the gate that the round waits at; `open`: what is not sent yet. */
function roundsForSeveralNodes(
  open: readonly TaskQuestionRow[],
): ReadonlyMap<string, readonly TaskQuestionRow[]> {
  const rounds = new Map<string, TaskQuestionRow[]>()
  for (const entry of open)
    rounds.set(entry.originNodeRunId, [...(rounds.get(entry.originNodeRunId) ?? []), entry])
  return new Map(
    [...rounds].filter(
      ([, entries]) => new Set(entries.flatMap((entry) => effectiveTarget(entry) ?? [])).size > 1,
    ),
  )
}

/** Takes out of the queue whatever is still in it: it stays in 待下发, for a person to send. Returns how many that were. */
export async function handBackDeferredTaskQuestions(
  dependencies: QuestionDispatchDependencies,
  taskId: string,
): Promise<number> {
  const { permits, reads, store } = dependencies
  return await permits.getTaskQuestionWriteSem(taskId).run(async () => {
    const queued = (await reads.deferredEntryIds(taskId)).map(({ id }) => id)
    if (queued.length > 0) await store.clearDeferredMarkers(queued, Date.now())
    return queued.length
  })
}

/** Gives a run to those of these nodes that have not heard what they were sent. They were to hear it behind another one of
 *  their batch, and a sync has taken that one away since, or the way from it. Those of them that are behind another one of
 *  them now hear theirs when they run behind that one, as in any batch.
 *  A run is bound to the questions it reads (`triggerRunId`). So the last run of a node has not read these, also if it ended
 *  after they were sent: it was at work already. One that was skipped reads nothing. If that was before the sending, the branch
 *  was to be decided anew, and nobody does that now; if it was after it, the branch has been.
 *  Only an agent reads any. A sync may have put a script in its place, or a call of another workflow: it would do its work over
 *  and over again. */
export async function dispatchTaskQuestionsLeftBehind(
  dependencies: QuestionDispatchDependencies,
  taskId: string,
  actor: DispatchTaskQuestionsActor,
  nodeIds: ReadonlySet<string>,
): Promise<DispatchTaskQuestionsResult> {
  const { permits, reads, boardReads } = dependencies
  return await permits.getTaskQuestionWriteSem(taskId).run(async () => {
    const untold = (await reads.dispatchedEntries(taskId)).filter(
      (entry) =>
        entry.triggerRunId === null &&
        entry.confirmation === 'open' &&
        nodeIds.has(effectiveTarget(entry) ?? ''),
    )
    if (untold.length === 0) return EMPTY_RESULT
    const { snapshot = '' } = (await reads.dispatchContexts(taskId))[0] ?? {}
    const definition = parseDefinition(snapshot)
    if (definition === null) return EMPTY_RESULT
    const agents = new Set(
      definition.nodes.flatMap(({ id, kind }) => (isAgentNodeKind(kind) ? [id] : [])),
    )
    const reach = await rerunReachOf(boardReads, taskId, definition)
    const runs = await reads.listDispatchFacts(taskId)
    const rounds = await reads.roundStatuses(untold.map(({ originNodeRunId }) => originNodeRunId))
    // An answer whose round was taken back is told to nobody.
    const takenBack = new Set(
      rounds.flatMap(({ origin, status }) =>
        status === 'canceled' || status === 'abandoned' ? [origin] : [],
      ),
    )
    const leftBehind = untold.filter(({ dispatchedAt, ...entry }) => {
      const nodeId = effectiveTarget(entry)!
      if (!agents.has(nodeId) || takenBack.has(entry.originNodeRunId)) return false
      const lastId = reach.lastRun(nodeId)?.id
      const last = runs.find(({ id }) => id === lastId)
      return (
        last?.status === 'done' ||
        (last?.status === 'skipped' && (last.finishedAt ?? 0) < (dispatchedAt ?? 0))
      )
    })
    if (leftBehind.length === 0) return EMPTY_RESULT
    const plan = await planBatch(dependencies, taskId, snapshot, leftBehind, {
      whenHeldUp: 'refuse',
      isWorkgroup: false,
    })
    return await commitDispatchPlan(dependencies, taskId, actor, { ...plan, isSent: true })
  })
}

/** The nodes whose question waits although nobody is at work on them, since their last run is not through yet:
 *  - It has asked something itself. The agent goes on with that answer first. A run for another question would stand in its
 *    way: the answer could not be sent before that one had ended.
 *  - Its change is not in the folder. The service stopped before the merge, or that waits for a person, or it broke off, and
 *    the task fails for it. A new run would take the place of that one, and the change would be lost without a word.
 *  Who is behind such a node waits with it, and hears its question when it runs behind that one. The others are sent on: the
 *  wrapper around the node may wait for one of them, and brings the change in only when it goes on itself. */
async function nodesNotThroughYet(
  { reads, boardReads }: Pick<QuestionDispatchDependencies, 'reads' | 'boardReads'>,
  taskId: string,
  targets: ReadonlySet<string>,
): Promise<ReadonlySet<string>> {
  const definition = parseDefinition((await reads.dispatchContexts(taskId))[0]?.snapshot ?? '')
  if (definition === null) return new Set()
  const reach = await rerunReachOf(boardReads, taskId, definition)
  const asking = new Set(
    (await boardReads.rounds(taskId)).flatMap(({ status, askingNodeRunId }) =>
      status === 'awaiting_human' || status === 'answered' ? [askingNodeRunId] : [],
    ),
  )
  const held = [...targets].filter((nodeId) => {
    const last = reach.lastRun(nodeId)
    return last !== null && (last.isNotMerged || asking.has(last.id))
  })
  return new Set(
    [...targets].filter((nodeId) =>
      held.some((other) => other === nodeId || reach.waitsFor(nodeId).has(other)),
    ),
  )
}

/** A question that waits until its node has done what it was sent before. It is sent on by itself then. */
type HeldBack = DispatchTaskQuestionsResult['deferred'][number]

interface SelectedBatch {
  dispatchEntries: TaskQuestionRow[]
  deferredEntries: HeldBack[]
  byTarget: Map<string, TaskQuestionRow[]>
}

/** RFC-217 T9 (§8.3 拆函数) — steps 3–4b: group the requested entries by
 *  (effective target, rerun-cause class) and AUTO-SPLIT mixed-cause homes
 *  (aging fairness, R3-2). Pure — no IO. Returns the batch to dispatch now,
 *  the deferred remainder, and the per-target grouping (empty ⇒ nothing to do). */
function selectDispatchBatch(requested: readonly TaskQuestionRow[]): SelectedBatch {
  // 3. Group the requested entries by (TARGET node, rerun-cause class). RFC-131 T4 去借壳: mint the
  //    rerun on the EFFECTIVE TARGET (override ?? default) — a reassign MOVES the run to the target
  //    node, which runs its OWN agent (no RFC-127 借壳). A non-reassigned entry (override NULL) has
  //    effectiveTarget == default, so it still mints on the origin designer (golden-lock unchanged).
  //    RFC-128 P5-BC: the cause class (self→clarify-answer / questioner→cross-clarify-questioner-rerun
  //    / designer→cross-clarify-answer) discriminates which entries can share ONE rerun — a single
  //    node_run carries ONE rerun_cause (§5.2.12 F3), so different causes on the same target are
  //    SEPARATE reruns that must serialize, never collapse.
  const byHomeCause = new Map<string, Map<CauseClass, TaskQuestionRow[]>>()
  for (const e of requested) {
    const home = effectiveTarget(e)
    if (home === null) continue
    const cause = causeClassForEntry(e)
    const causes = byHomeCause.get(home) ?? new Map<CauseClass, TaskQuestionRow[]>()
    const list = causes.get(cause) ?? []
    list.push(e)
    causes.set(cause, list)
    byHomeCause.set(home, causes)
  }
  if (byHomeCause.size === 0) {
    return { dispatchEntries: [], deferredEntries: [], byTarget: new Map() }
  }

  // 4a. RFC-131 T4 去借壳: NO single-borrow gate. Pre-131 a (home, cause) group minted ONE borrowed
  //     rerun that ran ONE agent, so a group naming >1 agent was rejected (task-question-home-multi-
  //     borrow). De-borrow keys the group on the EFFECTIVE TARGET and mints on that node running its
  //     OWN agent — every reassigned question goes to its own target (never sharing one rerun's
  //     borrowed agent), so the gate is obsolete. A mixed native+reassigned group on one target all
  //     rides that target's per-node queue (buildNodeQueueExternalFeedback) into its single rerun.

  // 4b. RFC-128 P5-BC route auto-split (R2-3, §5.2.13): a home with MIXED cause classes (e.g. a
  //     sealed self question + a sealed designer question both staged onto the same node) cannot
  //     dispatch both in one batch — they are separate reruns with mutually-exclusive causes
  //     (§5.2.12). Because §11.1 made "批量下发 = ALL staged" (no per-card checkbox),整批 reject
  //     would dead-loop the user (全量提交 → 全量 reject). Instead AUTO-SPLIT: dispatch ONE cause
  //     class per home this batch, DEFER the rest (stays staged). Each home keeps ≥1 cause, so the
  //     affected-home set is UNCHANGED (only WHICH entries on a home dispatch changes). The next
  //     "批量下发" dispatches the deferred cause once the first batch's rerun is done+output (the
  //     in-flight gate releases it). Manual/single-cause homes are a no-op (golden-lock).
  //
  //     R3-2 (Codex design gate round 3, anti-starvation FAIRNESS): the cause to dispatch is the
  //     one whose OLDEST queued entry is oldest (aging by `staged_at ?? created_at`). A fixed
  //     "self/questioner ALWAYS first" order would starve an older delayed designer if a NEW
  //     same-home self/questioner keeps getting (re-)staged after each batch — the next "all
  //     staged" would forever re-pick self/questioner. Aging guarantees the delayed cause wins
  //     once its entries are older than the newcomers. Ties (equal age) break to self/questioner
  //     first (§0 blocking-output) so a fresh mixed batch keeps the intended ordering.
  const dispatchEntries: TaskQuestionRow[] = []
  const deferredEntries: HeldBack[] = []
  const byTarget = new Map<string, TaskQuestionRow[]>()
  for (const [home, causes] of byHomeCause) {
    // Aging key per cause = the OLDEST queued entry's (staged_at ?? created_at). The cause with
    // the smallest key (oldest waiting) is dispatched first; CAUSE_PRIORITY tiebreaks equal ages.
    const causeAge = (cause: CauseClass): number =>
      Math.min(...causes.get(cause)!.map((e) => e.stagedAt ?? e.createdAt))
    const sortedCauses = [...causes.keys()].sort((a, b) => {
      const ageDiff = causeAge(a) - causeAge(b)
      return ageDiff !== 0 ? ageDiff : CAUSE_PRIORITY[a] - CAUSE_PRIORITY[b]
    })
    const selected = sortedCauses[0]!
    byTarget.set(home, causes.get(selected)!)
    for (const cause of sortedCauses) {
      if (cause === selected) {
        dispatchEntries.push(...causes.get(cause)!)
      } else {
        for (const e of causes.get(cause)!) {
          deferredEntries.push({
            entryId: e.id,
            homeNodeId: home,
            reason: `node '${home}' is dispatching a different question type first (${selected}); dispatch this one after that rerun finishes (done with output).`,
          })
        }
      }
    }
  }

  return { dispatchEntries, deferredEntries, byTarget }
}

interface HeldUp {
  readonly blocker: OpenDispatchBlocker
  /** Those of the batch that come after that node and have never run. They have no run to go on from, and start behind it. */
  readonly startBehindIt: ReadonlySet<string>
  /**
   * Nobody else of the batch waits for it. The run that it owes never comes: a sync has taken the node away, or nothing runs
   * any more where it is now. Or it comes behind one of them, which need not wait for it. (If that run is still to come, it
   * waits for the one in front, and both would wait for good.)
   */
  readonly holdsUpNobody: boolean
}

interface FrontierPlan {
  blocker: null
  dispatchEntries: TaskQuestionRow[]
  /** What the batch has for the nodes that take a question of another kind first. */
  comeLater: HeldBack[]
  affected: ReadonlySet<string>
  mintPlans: Awaited<ReturnType<typeof buildFrontierMintPlan>>[]
  mintCauseByTarget: ReadonlyMap<string, CauseClass>
  queuedCauseByTarget: ReadonlyMap<string, CauseClass>
  mintShardsByTarget: Map<string, Set<string | null>>
  shardOf: (e: TaskQuestionRow) => string | null
}

/** RFC-217 T9 (§8.3 拆函数) — steps 4–6 frontier 计划: parse the snapshot,
 *  compute the upstream frontier, run the readiness/safety/in-flight
 *  prechecks, hold back what comes after an earlier question of another kind,
 *  resolve per-entry shards, and precompute the mint plans (all async reads
 *  happen HERE so the commit tx body stays purely synchronous).
 *  A node that still owes a run to what it was sent before stops the plan, and so does one that is at work: it is what
 *  comes back then. */
async function planDispatchFrontier(
  dependencies: QuestionDispatchDependencies,
  taskId: string,
  snapshot: string,
  { byTarget, dispatchEntries: batchEntries }: SelectedBatch,
  isWorkgroup: boolean,
): Promise<FrontierPlan | HeldUp> {
  const reads = dependencies.reads
  // 4. The UPSTREAM FRONTIER of the affected set (the only nodes we mint).
  const definition = parseDefinition(snapshot)
  if (definition === null) {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.snapshotUnparseable,
      `task ${taskId} workflow snapshot is not valid JSON; cannot compute dispatch frontier`,
    )
  }
  const targets = new Set(byTarget.keys())
  const reach = await rerunReachOf(dependencies.boardReads, taskId, definition)
  //    The others run by themselves behind those, and find their answers then. A rerun in a wrapper that is over brings
  //    nobody anything: it waits for that wrapper, until the next round of a loop, or for good. The agent behind it goes on
  //    now, with its answers. Left to wait as well, it was passed over in the round that it is in.
  const frontier = new Set(reach.needARerun(targets))
  //    One of them may wait for another all the same: that one is before the wrapper around it, or a sync has put it before
  //    the node. An answer that was sent alone may have got it a rerun already, and then that takes these too
  //    (findOpenDispatchTarget).
  const waiting = waitingForAnother(frontier, reach)
  if (waiting.length > 0) {
    const runs = await reads.listDispatchFacts(taskId)
    for (const nodeId of waiting)
      if (areStillToReadTheirAnswers(await openRunsOf(nodeId, runs))) frontier.delete(nodeId)
  }

  // 5. Multi-source readiness — for EVERY affected GRAPH-DESIGNER node (frontier AND
  //    non-frontier), BEFORE stamping any dispatched_at (Codex H2 re-gate). The deferred
  //    submit skipped the immediate multi-source readiness gate, so dispatch is the ONLY
  //    guard: a non-frontier affected graph designer would otherwise get dispatched_at with
  //    no check, then the scheduler cascade runs it with a sibling cross-clarify source
  //    still awaiting_human → partial feedback. assertDesignerReady self-scopes to the
  //    graph-designer subset of the group (default_target == node), so a pure-override
  //    target is a no-op (it rides the per-node queue, not the graph siblings). Reject the
  //    WHOLE dispatch if any affected graph designer isn't ready (fail fast, nothing stamped).
  for (const nodeId of targets) {
    await assertDesignerReady(dependencies, taskId, nodeId, byTarget.get(nodeId) ?? [], definition)
  }

  // 5b. Safety (prior node_run to inherit) — on the FRONTIER nodes only (the ones we mint
  //     here). A frontier mint inherits the node's freshest run, so a never-run frontier
  //     target is rejected (safe first-run minting is the deferred F3 item). Cascade
  //     (non-frontier) affected nodes are minted by the scheduler (first-run / demote
  //     naturally), so they carry no prior-run precondition here.
  for (const nodeId of frontier) {
    await assertSafeFrontierTarget(dependencies, taskId, nodeId, byTarget.get(nodeId) ?? [])
  }
  // 5c. Codex (ship-gate) — DO NOT mint a second cross-clarify-answer rerun on a node that
  //     already holds an OPEN (unconsumed) dispatched designer question: two reruns on the
  //     same (node, iteration) conflict (ULID freshness picks the newer, the older's bound
  //     question strands; a NEWER rerun also becomes the upper bound of the prior question's
  //     lineage window, so a failed-then-revived run never re-renders its feedback). REJECT
  //     the dispatch when ANY affected target node has an open dispatched question — open ==
  //     NOT consumed, where "consumed" is the SAME resolveHandlerRun lineage the read-side
  //     uses. This covers a pending/running rerun AND a FAILED one.
  //     RFC-133 (live deadlock QMGP5): a QUEUED (trigger NULL) entry is open only while its
  //     target owes a RUN OBLIGATION (non-done top-level run) or this batch mints an ALIEN
  //     cause there — a never-run / all-done target releases (its next run binds the queue).
  //     mintCauseByTarget = the cause this batch mints per FRONTIER node (non-frontier
  //     affected nodes are not minted here → pure run-obligation check for them, which a
  //     rerun of the same class that is still to read its answers passes: it takes these too).
  const mintCauseByTarget: ReadonlyMap<string, CauseClass> = new Map(
    [...frontier].map((n) => [n, causeClassForEntry(byTarget.get(n)![0]!)]),
  )
  //     queuedCauseByTarget = the same for the nodes behind the frontier, whose answers only queue here.
  const queuedCauseByTarget: ReadonlyMap<string, CauseClass> = new Map(
    [...targets]
      .filter((n) => !frontier.has(n))
      .map((n) => [n, causeClassForEntry(byTarget.get(n)![0]!)]),
  )
  // RFC-172 (route 2, S2a): resolve each dispatched entry's fan-out shard (null for every
  // non-workgroup path — one group per node, byte-equivalent to today). A workgroup member node
  // (__wg_member__) fans out to one mint per assignment shard so each rerun carries the CORRECT
  // shard_key (P1-1), instead of one node-wide rerun inheriting the globally-freshest member's shard.
  // RFC-172b (T5): this now also feeds the in-flight gate, so it is resolved BEFORE it.
  const entryShardById = await resolveEntryShardKeys(reads, batchEntries)
  const shardOf = (e: TaskQuestionRow): string | null => entryShardById.get(e.id) ?? null
  // RFC-172b (T5): the (target → shards this batch mints) map. Keyed by byTarget (== `targets`), so
  // every target the gate reaches is present. Non-workgroup: {home → {null}} → shard-blind
  // (golden-lock). Workgroup member: {__wg_member__ → {the dispatched member's shard}} → a SIBLING
  // member's in-flight rerun (a different shard) no longer blocks this dispatch.
  const mintShardsByTarget = new Map<string, Set<string | null>>()
  for (const [home, homeEntries] of byTarget) {
    mintShardsByTarget.set(home, new Set(homeEntries.map(shardOf)))
  }
  const { blocker, anotherKindFirst } = await findWhatWasSentBefore(
    reads,
    taskId,
    batchEntries,
    targets,
    mintCauseByTarget,
    queuedCauseByTarget,
    mintShardsByTarget,
  )
  const heldUpBy = async (inTheWay: OpenDispatchBlocker): Promise<HeldUp> => {
    const itself = new Set([inTheWay.nodeId])
    const inFrontOfIt = reach.waitsFor(inTheWay.nodeId)
    const holdsUpNobody =
      !definition.nodes.some(({ id }) => itself.has(id)) ||
      [...targets].some((nodeId) => inFrontOfIt.has(nodeId)) ||
      reach.outOfReach({ nodes: targets, given: itself, startable: new Set() }) !== null
    const startBehindIt = new Set<string>()
    for (const nodeId of holdsUpNobody ? [] : targets)
      if (
        reach.waitsFor(nodeId).has(inTheWay.nodeId) &&
        !(await taskNodeHasRun(dependencies.boardReads, taskId, nodeId))
      )
        startBehindIt.add(nodeId)
    return { blocker: inTheWay, startBehindIt, holdsUpNobody }
  }
  if (blocker !== null) return await heldUpBy(blocker)
  // A node may be at work while the task waits for a person: when one asks something, those beside it go on (RFC-333). The
  // run for this question would take the place of that one, and what it has done would be lost. One that still waits for
  // its turn takes the question along. (Of a workgroup several members are at work on one node, each for itself in its own
  // shard.)
  const isForMembers =
    isWorkgroup ||
    [...mintShardsByTarget.values()].some((shards) => [...shards].some((shard) => shard !== null))
  const alone = isForMembers ? [] : [...frontier]
  const [busy] = await nodesAtWork(dependencies.boardReads, taskId, reach, alone)
  if (busy !== undefined) return await heldUpBy({ ...busy, isAtWork: true })
  // (Should it begin before this is written, it has not read the question: `dispatchTaskQuestionsLeftBehind` then gives it
  // another run.)
  const takeItAlong = new Set(alone.filter((nodeId) => reach.lastRun(nodeId)?.isYetToBegin))
  const isLater = (e: TaskQuestionRow): boolean => anotherKindFirst.has(effectiveTarget(e) ?? '')
  const dispatchEntries = batchEntries.filter((e) => !isLater(e))
  // (RFC-132 ③: the 5d immediate-ledger precheck is gone with the immediate quick channel.)

  // 6. Pre-compute each frontier mint's inherited values (async reads) BEFORE the tx so the
  //    tx body is purely synchronous (atomic with the dispatched_at stamp).
  const mintPlans = await Promise.all(
    // RFC-131 T4 去借壳: NO borrow — the rerun is minted ON the effective target, which runs its OWN
    // agent (pass null, never an agent_override_name). RFC-128 P5-BC: one ROLE-derived cause per
    // target (auto-split). RFC-172: split by shard — `null` (every non-workgroup group) is passed as
    // `undefined` to keep the shard-blind inheritance/mint byte-identical to today.
    [...frontier].flatMap((nodeId) => {
      if (takeItAlong.has(nodeId)) return []
      const nodeEntries = dispatchEntries.filter((e) => effectiveTarget(e) === nodeId)
      const cause = causeClassForEntry(nodeEntries[0]!)
      const shards = [...new Set(nodeEntries.map(shardOf))]
      return shards.map((sk) =>
        buildFrontierMintPlan(
          reads,
          taskId,
          nodeId,
          null,
          cause,
          definition,
          sk === null ? undefined : sk,
          reach.openFrameAround(nodeId),
        ),
      )
    }),
  )

  return {
    blocker: null,
    dispatchEntries,
    comeLater: batchEntries.filter(isLater).map((e) => {
      const homeNodeId = effectiveTarget(e)!
      return {
        entryId: e.id,
        homeNodeId,
        reason: `node '${homeNodeId}' was sent a question of a different type before, which it has not answered yet; dispatch this one after that rerun finishes (done with output).`,
      }
    }),
    affected: new Set([...targets].filter((nodeId) => !anotherKindFirst.has(nodeId))),
    mintPlans,
    mintCauseByTarget,
    queuedCauseByTarget,
    mintShardsByTarget,
    shardOf,
  }
}

const NOTHING_TO_SEND: Omit<FrontierPlan, 'comeLater'> = {
  blocker: null,
  dispatchEntries: [],
  affected: new Set(),
  mintPlans: [],
  mintCauseByTarget: new Map(),
  queuedCauseByTarget: new Map(),
  mintShardsByTarget: new Map(),
  shardOf: () => null,
}

/**
 * A node that still owes a run to what it was sent before takes nothing else until then, nor does one that is at work. What
 * becomes of a batch that has something for such a node:
 * - `refuse`: nothing of it goes, unless nobody has to wait for that node (`HeldUp.holdsUpNobody`): then the rest goes.
 * - `wait`: all of it waits. An answer goes by itself, and nobody is there to send it once more.
 * - `split`: what it has for that node waits, like the second kind of a mixed batch, and so does what it has for the nodes
 *   behind that one which have never run: they cannot be sent anything without it. The rest goes, also to a node behind it that
 *   has run: that one goes on from its own run, and not before the other is through. The page sends everything that is
 *   staged, and a question which a person has written holds the task until it is sent. While the batch was refused for one of
 *   its nodes, nothing could be sent, and nothing was at work that would have changed that. With nothing left that can go,
 *   the batch is refused: whoever sent it can send it once the node is through. Unless no service drives the task: then no
 *   node gets through before the task goes on. The run for the earlier question has failed, or a service that started anew
 *   has cut it short, and the task still waits for a person because the agent had asked once more. This batch lets the task
 *   go on, and all of it waits. (It was refused time and again until 2026-12-31, and the page did not say what else to do.)
 */
type WhenHeldUp = 'refuse' | 'wait' | 'split'

/** What goes now, and what is held back. */
async function planBatch(
  dependencies: QuestionDispatchDependencies,
  taskId: string,
  snapshot: string,
  requested: readonly TaskQuestionRow[],
  { whenHeldUp, isWorkgroup }: { readonly whenHeldUp: WhenHeldUp; readonly isWorkgroup: boolean },
): Promise<Omit<FrontierPlan, 'comeLater'> & { deferredEntries: HeldBack[] }> {
  const waiting: HeldBack[] = []
  let left = requested
  let refusal: ConflictError | undefined
  for (;;) {
    const batch = selectDispatchBatch(left)
    if (batch.byTarget.size === 0) {
      if (refusal !== undefined && (await dependencies.reads.isTaskDriven(taskId))) throw refusal
      return { ...NOTHING_TO_SEND, deferredEntries: waiting }
    }
    const planned = await planDispatchFrontier(dependencies, taskId, snapshot, batch, isWorkgroup)
    if (planned.blocker === null) {
      const { comeLater, ...plan } = planned
      return { ...plan, deferredEntries: [...batch.deferredEntries, ...comeLater, ...waiting] }
    }
    const { blocker, startBehindIt, holdsUpNobody } = planned
    refusal ??= new ConflictError(
      TASK_QUESTION_CONFLICT.nodeDispatchInFlight,
      blocker.isAtWork === true
        ? `cannot dispatch to '${blocker.nodeId}': it is at work (run ${blocker.runId}). Dispatch the question after that run finishes.`
        : `cannot dispatch to '${blocker.nodeId}': it has an unfinished rerun obligation${
            blocker.runStatus !== undefined ? ` (run ${blocker.runId}: ${blocker.runStatus})` : ''
          } or an open dispatched question of a different kind. Dispatch the remaining questions after that node's run finishes.`,
      blocker,
    )
    if (whenHeldUp === 'refuse' && !holdsUpNobody) throw refusal
    const why =
      blocker.isAtWork === true
        ? `node '${blocker.nodeId}' is at work; dispatch this one after that run finishes.`
        : `node '${blocker.nodeId}' still owes a run to a question it was sent before; dispatch this one after that rerun finishes (done with output).`
    const holdBack = (entry: TaskQuestionRow, reason = why): void => {
      waiting.push({ entryId: entry.id, homeNodeId: effectiveTarget(entry) ?? '', reason })
    }
    if (whenHeldUp === 'wait') {
      for (const entry of left) holdBack(entry)
      return { ...NOTHING_TO_SEND, deferredEntries: waiting }
    }
    const inTheWay = new Set(batch.byTarget.get(blocker.nodeId))
    const canGo: TaskQuestionRow[] = []
    for (const entry of left) {
      const nodeId = effectiveTarget(entry) ?? ''
      if (inTheWay.has(entry)) holdBack(entry)
      else if (startBehindIt.has(nodeId))
        holdBack(
          entry,
          `node '${nodeId}' has never run, and starts behind '${blocker.nodeId}': ${why}`,
        )
      else canGo.push(entry)
    }
    left = canGo
  }
}

async function dispatchTaskQuestionsLocked(
  dependencies: QuestionDispatchDependencies,
  taskId: string,
  entryIds: string[],
  actor: DispatchTaskQuestionsActor,
  decision?: {
    readonly taskLock: HumanGateTaskLockPort
    readonly historyRestrictions: HistoryRestrictionPort
    readonly args: DispatchTaskQuestionsDecisionArgs
    readonly capture: PreparedQuestionDispatchDecision['capture']
  },
  committedEventIdentity?: DispatchTaskQuestionsCommittedEventIdentity,
  mayWait = false,
): Promise<DispatchTaskQuestionsResult> {
  const reads = dependencies.reads
  // 0. RFC-132 PR-B (universal deferred model): every task dispatches through this ONE path now
  //    (the route routes ALL clarify answers to autoDispatchClarifyRound → dispatchTaskQuestions).
  //    The legacy immediate-mint path is route-unreachable, so there is no double-mint risk to gate
  //    against; the `deferredQuestionDispatch` flag is no longer read. Only the not-found + terminal
  //    guards remain.
  const taskRow = (await reads.dispatchContexts(taskId))[0]
  if (taskRow === undefined) {
    throw new NotFoundError('task-not-found', `task ${taskId} not found`)
  }
  // RFC-120 §15 (Codex re-gate): reject on a TERMINAL task (done/canceled) BEFORE stamping
  // dispatched_at or minting any node_run — a finished task has no scheduler to run the rerun
  // (resumeTask can't resume done/canceled), so a mint here would strand a pending rerun.
  assertTaskAcceptsQuestions(taskId, taskRow.status)

  // 1. The requested still-undispatched entries (dispatched_at IS NULL). RFC-128 P5-BC: the
  //    designer-only filter is GONE — self/questioner entries dispatch too. Role-specific gating
  //    (readiness, single-cause, single-borrow, in-flight, mint cause) is applied below.
  //    RFC-128 P5-BC §5.2.14 step 2 — the read skips SUPERSEDED entries (`confirmation='open'`).
  const requested = await reads.requestedEntries(taskId, entryIds)
  if (requested.length === 0) {
    if (decision === undefined) return EMPTY_RESULT
    const prepared = await prepareQuestionDispatchDecision({
      reads,
      taskId,
      entryIds,
      actor,
      taskRevision: taskRow.lifecycleEventRevision,
      rerunNodeRunIds: [],
      args: decision.args,
      capture: decision.capture,
      taskLock: decision.taskLock,
      historyRestrictions: decision.historyRestrictions,
    })
    return commitDispatchPlan(
      dependencies,
      taskId,
      actor,
      {
        dispatchEntries: [],
        deferredEntries: [],
        affected: new Set(),
        mintPlans: [],
        mintCauseByTarget: new Map(),
        queuedCauseByTarget: new Map(),
        mintShardsByTarget: new Map(),
        shardOf: () => null,
      },
      prepared,
      committedEventIdentity,
    )
  }

  // 1a. RFC-128 P5-BC dispatch readiness gate (F2, §5.2.11): every CLARIFY-derived requested
  //     entry must be SEALED before dispatch — otherwise a not-yet-answered question would be
  //     dispatched + bound (no answer exists) → an empty rerun that also suppresses the whole-
  //     round path (read-side dispatched exclusion). Self/questioner entries are reconciled
  //     UNCONDITIONALLY (not seal-gated like designer), so this is the real guard the broadening
  //     needs. Keyed on `sealed_at` (or the whole round 'answered' — a full seal backfills no
  //     per-entry sealed_at on designer rows) — NOT answerSummary (unreliable on a partial round,
  //     Codex F3). Manual entries are always sealed (no clarify round). Fail-fast (precondition).
  await assertRequestedEntriesSealed(reads, requested)

  // 1b. RFC-172 R2-T5 (Codex impl-gate P1) — DISPATCH backstop for the shared-member ban. The create
  //     + reassign guards (the question board's) stop NEW manual rows from targeting '__wg_member__', but
  //     a row created BEFORE this fix could already target it. The invariant this enforces is the
  //     fundamental one: NO shard-less entry may dispatch to the shared '__wg_member__' host node —
  //     minting there inherits the global-freshest member's shard and hijacks that assignment. A
  //     legit member entry ALWAYS carries a non-null shard (its per-member clarify round), so this
  //     never over-rejects; it catches manual entries (always null) AND any exotic null-shard entry
  //     (e.g. a leader-round question borrow-reassigned onto the member node). Gated on the task
  //     actually being a turn-engine workgroup so an ordinary workflow with a coincidentally-named
  //     node is unaffected (P2). Fail-fast (reject the batch) rather than silently hijack.
  const hasTurnEngine = isTurnEngineTaskSubject(
    taskSubjectFromDefinition(taskRow),
    taskRow.workgroupConfig?.launch.mode,
  )
  if (hasTurnEngine) {
    // A question for the leader of a group that has none: one from before the board refused it, or a member's question
    // that was given to the "leader". Its turn would fail the task for good.
    if (
      workgroupHasNoLeader(taskRow.workgroupConfig?.launch.mode) &&
      requested.some((e) => effectiveTarget(e) === '__wg_leader__')
    ) {
      throw new ValidationError(
        'workgroup-question-without-leader',
        `cannot dispatch to '__wg_leader__': this workgroup has no leader. Mention a member (\`@name\`) in the room instead.`,
      )
    }
    const toSharedMember = requested.filter((e) => effectiveTarget(e) === '__wg_member__')
    if (toSharedMember.length > 0) {
      const shardByEntry = await resolveEntryShardKeys(reads, toSharedMember)
      const shardless = toSharedMember.find((e) => shardByEntry.get(e.id) == null)
      if (shardless !== undefined) {
        throw new ValidationError(
          'workgroup-member-shardless-dispatch',
          `cannot dispatch '${shardless.sourceKind}' entry ${shardless.id} to the shared workgroup member host node '__wg_member__': it has no shard binding to select a member (manual questions and non-member-round entries resolve to a null shard). Reassign or withdraw it.`,
        )
      }
    }
  }

  // 2. Per-origin single-target validation — a cross round must not be split across
  //    handlers in v1 (its session is shared). Checked against ALL still-open (un-
  //    dispatched) designer entries of each TOUCHED origin, not just the requested subset
  //    (so dispatching q1→X of a round whose q2→default-designer is rejected, not silently
  //    split). Fail fast — no partial dispatch.
  //
  //    RFC-128 P5-BC (Codex impl-gate, F4 mixed-role scoping): this is a DESIGNER-only constraint
  //    (the designer session is consumed as a unit). Scope it to the origins of the requested
  //    DESIGNER entries — NOT all requested origins. After the designer-only filter was removed
  //    from `requested`, a pure self/questioner dispatch from a cross round would otherwise pull in
  //    that round's split/undispatched DESIGNER entries and reject — even though the questioner
  //    rerun neither consumes nor mints them. A pure self/questioner dispatch carries no designer
  //    multi-target constraint.
  const touchedDesignerOrigins = new Set(
    requested.filter((e) => e.roleKind === 'designer').map((e) => e.originNodeRunId),
  )
  const allOpen = touchedDesignerOrigins.size === 0 ? [] : await reads.openDesignerEntries(taskId)
  for (const [roundOrigin, roundEntries] of roundsForSeveralNodes(allOpen)) {
    if (!touchedDesignerOrigins.has(roundOrigin)) continue
    const targets = new Set(roundEntries.flatMap((entry) => effectiveTarget(entry) ?? []))
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.roundMultiTarget,
      `round ${roundOrigin} has open designer questions for multiple handler nodes (${[...targets].join(', ')}); a cross-clarify round is consumed as a unit in v1 — reassign its designer questions to a single handler before dispatching.`,
      { entryIds: roundEntries.map(({ id }) => id) },
    )
  }

  // The page sends everything that is staged at once. An engine that sends nothing on by itself gets it all or nothing.
  const plan = await planBatch(dependencies, taskId, taskRow.snapshot, requested, {
    whenHeldUp: hasTurnEngine
      ? 'refuse'
      : decision !== undefined
        ? 'split'
        : mayWait
          ? 'wait'
          : 'refuse',
    isWorkgroup: hasTurnEngine,
  })
  if (
    plan.dispatchEntries.length === 0 &&
    plan.deferredEntries.length === 0 &&
    decision === undefined
  )
    return EMPTY_RESULT

  const prepared =
    decision === undefined
      ? undefined
      : await prepareQuestionDispatchDecision({
          reads,
          taskId,
          entryIds,
          actor,
          taskRevision: taskRow.lifecycleEventRevision,
          rerunNodeRunIds: plan.mintPlans.map((mint) => mint.preId),
          args: decision.args,
          capture: decision.capture,
          taskLock: decision.taskLock,
          historyRestrictions: decision.historyRestrictions,
        })
  return commitDispatchPlan(dependencies, taskId, actor, plan, prepared, committedEventIdentity)
}

async function prepareQuestionDispatchDecision(input: {
  taskLock: HumanGateTaskLockPort
  historyRestrictions: HistoryRestrictionPort
  reads: QuestionDispatchReads
  taskId: string
  entryIds: readonly string[]
  actor: DispatchTaskQuestionsActor
  taskRevision: number
  rerunNodeRunIds: readonly string[]
  args: DispatchTaskQuestionsDecisionArgs
  capture: PreparedQuestionDispatchDecision['capture']
}): Promise<PreparedQuestionDispatchDecision> {
  const gateRef = `questions:${input.taskId}`
  const latestGateRevision = (await input.reads.latestGateRevision(gateRef))?.revision ?? 0
  const capturedGateRevision =
    input.args.expectedGateRevision ?? (latestGateRevision === 0 ? 1 : latestGateRevision)
  const request: CanonicalHumanGateRequest = {
    schemaVersion: 1,
    taskId: input.taskId,
    gateKind: 'questions',
    operationKind: 'decide',
    gateRef,
    actorUserId: input.actor.userId,
    expectedTaskRevision: input.args.expectedTaskRevision ?? input.taskRevision,
    expectedGateRevision: capturedGateRevision,
    payload: questionDispatchPayload(input.entryIds),
  }
  const manifest: QuestionDispatchManifest = {
    schemaVersion: 1,
    kind: 'question-dispatch',
    request,
    rerunNodeRunIds: [...input.rerunNodeRunIds],
  }
  return {
    operationId: ulid(),
    request,
    idempotencyKey: input.args.idempotencyKey ?? deriveHumanGateCompatibilityKey(request),
    manifestJson: encodeQuestionDispatchManifest(manifest),
    gateRef,
    capturedGateRevision,
    capture: input.capture,
    taskLock: input.taskLock,
    historyRestrictions: input.historyRestrictions,
  }
}

/** RFC-217 T9 (§8.3 拆函数) — step 7 锁编排: the ONE transaction (terminal recheck
 *  → CAS stamp → snapshot re-verify → in-tx in-flight recheck → mint) + the
 *  retryable-error mapping and post-commit broadcasts/result assembly. Runs
 *  with question-write lock B held by the dispatchTaskQuestions entry. */
async function commitDispatchPlan(
  dependencies: QuestionDispatchDependencies,
  taskId: string,
  actor: DispatchTaskQuestionsActor,
  plan: {
    dispatchEntries: TaskQuestionRow[]
    deferredEntries: Array<{ entryId: string; homeNodeId: string; reason: string }>
    affected: ReadonlySet<string>
    mintPlans: Awaited<ReturnType<typeof buildFrontierMintPlan>>[]
    mintCauseByTarget: ReadonlyMap<string, CauseClass>
    queuedCauseByTarget: ReadonlyMap<string, CauseClass>
    mintShardsByTarget: ReadonlyMap<string, Set<string | null>>
    shardOf: (e: TaskQuestionRow) => string | null
    /** The entries have been sent before, and only their nodes get the run that did not come. */
    isSent?: true
  },
  decision?: PreparedQuestionDispatchDecision,
  committedEventIdentity?: DispatchTaskQuestionsCommittedEventIdentity,
): Promise<DispatchTaskQuestionsResult> {
  const { dispatchEntries, deferredEntries, affected, mintPlans } = plan
  const { mintCauseByTarget, queuedCauseByTarget, mintShardsByTarget, shardOf } = plan
  // 7. ONE transaction: CAS-stamp dispatched_at on the requested entries + insert the frontier
  //    node_runs. A concurrent dispatcher that already claimed ≥1 → ConcurrentClaim →
  //    rollback (no stamp, no mint, no orphan). The open-dispatch check is RE-RUN
  //    synchronously here as the concurrency net (SAME oracle as the async pre-check): two
  //    dispatches that both pass the async check serialize at the tx — the second sees the
  //    first's freshly-committed open dispatched question and rolls back (NodeDispatchInFlight
  //    → the same ConflictError; no double-mint). It reads PRIOR dispatched entries only (this
  //    batch is stamped BELOW). Within ONE dispatch the byTarget grouping already yields
  //    exactly one rerun per node (q1+q2 to the same node → one mint plan → one rerun).
  // RFC-128 P5-BC: stamp + plan only the AUTO-SPLIT-selected entries (dispatchEntries), not the
  // full requested set — the deferred (lower-cause) entries stay staged for a follow-up batch.
  const dispatchIds = dispatchEntries.map((e) => e.id)
  const toBeSent = plan.isSent === true ? [] : dispatchIds
  // Codex (ship-gate) — the snapshot the mint plan was computed from: each entry's effective
  // target (override ?? default) + origin round. A concurrent reassignTaskQuestion can change
  // override_target_node_id while dispatched_at is NULL (between this read and the tx below),
  // which would make the planned frontier mint serve a STALE handler — the entry's NEW handler
  // gets no rerun + the old node's queue won't bind it → stranded `processing`. The tx re-
  // verifies this snapshot is still current before stamping.
  const plannedByEntry = new Map(
    dispatchEntries.map((e) => [e.id, { target: effectiveTarget(e), origin: e.originNodeRunId }]),
  )
  const gateNodeRunId =
    dispatchEntries[0]?.originNodeRunId ??
    (deferredEntries[0] === undefined
      ? undefined
      : (await dependencies.reads.entryOrigin(deferredEntries[0].entryId))[0]?.originNodeRunId) ??
    `questions:${taskId}`
  const pendingProjectionNodeChanges = mintPlans
    .filter(
      (plan) => plan.input.nodeId === WG_LEADER_NODE_ID || plan.input.nodeId === WG_MEMBER_NODE_ID,
    )
    .map((plan) => ({
      nodeRunId: plan.preId,
      nodeId: plan.input.nodeId,
      status: 'pending' as const,
      cause: plan.input.cause,
    }))
  const dispatchedReruns: DispatchedRerun[] = mintPlans.map((plan) => ({
    targetNodeId: plan.nodeId,
    nodeRunId: plan.preId,
    // RFC-172 (route 2, S2a): one node may have multiple shard reruns. Keep
    // each committed question-dispatch fact bound to its exact minted run.
    entryIds: dispatchEntries
      .filter((entry) => effectiveTarget(entry) === plan.nodeId && shardOf(entry) === plan.shardKey)
      .map((entry) => entry.id),
  }))
  const now = Date.now()
  let committed = false
  let replayed = false
  let committedEventRefs: readonly CommittedEventRef[] = []
  try {
    // RFC-128 §5.2.14 final-gate (user-authorized): the per-task QUESTION-WRITE lock (B) protects
    // this stamp+mint tx from a clarify/cross-clarify SUBMIT's {precheck→rollback→tx} interleave —
    // closing the submit-side stale-precheck/rollback-clobber + double-mint window. B only
    // (dispatch never touches the worktree / never runs an agent → no worktree write lock A
    // needed). Lock order: dispatch takes B alone; the submit takes A ≻ B; no B→A here → no
    // deadlock. RFC-140 W2: the lock is now acquired at the dispatchTaskQuestions ENTRY (whole
    // read→plan→stamp pipeline) — see the wrapper above; this block runs lock-held.
    {
      await dependencies.store.transaction(async (session) => {
        // PostgreSQL READ COMMITTED 下「先 SELECT 再 CAS」要靠任务聚合根行锁在同任务的并发派发之间串行；
        // SQLite 的 BEGIN IMMEDIATE 本就全库独占（no-op）。
        await session.lockTask(taskId)
        // (Codex re-gate H2): the terminal pre-check (assertTaskAcceptsQuestions, above) is a
        // TOCTOU window — the scheduler can write done / canceled between it and this
        // tx. Re-read tasks.status INSIDE the tx and roll back the WHOLE tx (no stamp, no mint)
        // if the task went terminal, so nothing is minted onto a finished task. Reuses the SAME
        // terminal set as the pre-check (no drift).
        const curTask = (await session.taskContexts(taskId))[0]
        if (curTask === undefined || QUESTION_DISPATCH_CLOSED_TASK_STATUSES.has(curTask.status)) {
          throw new ConflictError(
            'task-terminal',
            `task ${taskId} became ${curTask?.status ?? 'missing'} before dispatch committed; nothing stamped or minted`,
          )
        }
        let begun: BegunHumanGateOperation | undefined
        const journal: QuestionDispatchJournalPorts | undefined =
          decision === undefined
            ? undefined
            : { taskLock: decision.taskLock, historyRestrictions: decision.historyRestrictions }
        if (decision !== undefined && journal !== undefined) {
          const currentGateRevision = await ensureLegacyQuestionGateRevision({
            session,
            journal,
            taskId,
            expectedTaskRevision: decision.request.expectedTaskRevision,
            gateRef: decision.gateRef,
            now,
          })
          if (currentGateRevision !== decision.capturedGateRevision) {
            throw new ConflictError(
              'human-gate-operation-stale',
              `question gate revision changed (expected ${decision.capturedGateRevision}, current ${currentGateRevision})`,
            )
          }
          begun = await session.beginOperation(journal, {
            operationId: decision.operationId,
            request: decision.request,
            idempotencyKey: decision.idempotencyKey,
            now,
          })
          if (begun.replayed) {
            if (begun.operation.receiptJson === null) {
              throw new ConflictError(
                'human-gate-operation-conflict',
                `question dispatch operation '${begun.operation.id}' has not committed`,
              )
            }
            decision.capture.envelope = decodeQuestionDispatchReceipt(begun.operation.receiptJson)
            replayed = true
            committed = true
            return
          }
          await session.markOperationPrepared(journal, {
            operationId: begun.operation.id,
            expectedClaimEpoch: begun.operation.claimEpoch,
            manifestJson: decision.manifestJson,
            now,
          })
        }
        // RFC-128 P5-BC §5.2.14 (Codex impl-gate finding B): the CAS re-checks `confirmation='open'`
        // too, NOT just `dispatched_at IS NULL`. A quick whole-round finalize that committed between
        // the async `requested` read and this tx CONSUMES (confirms) the round's sealed-undispatched
        // self/q entries; once its continuation is done+output the open-ledger recheck no longer
        // blocks, so without this predicate a now-confirmed entry would still pass the CAS (its
        // `dispatched_at` is still NULL) and get stamped/minted → duplicate rerun. A confirmed entry
        // now shrinks `stillNull` → ConcurrentClaim → whole-tx rollback (nothing stamped/minted).
        const stillNull = toBeSent.length === 0 ? [] : await session.claimCheck(toBeSent)
        if (stillNull.length !== toBeSent.length) throw new ConcurrentClaim()
        // Re-verify the planned snapshot is unchanged (atomic with the stamp+mint). A concurrent
        // reassign/reconcile that moved any entry's effective target (or origin) → retryable
        // rollback; the caller re-plans against the new target and retries (nothing stamped/minted).
        for (const c of stillNull) {
          const planned = plannedByEntry.get(c.id)
          const curTarget = c.override ?? c.def
          if (
            planned === undefined ||
            curTarget !== planned.target ||
            c.origin !== planned.origin
          ) {
            throw new TargetChanged(c.id)
          }
        }
        // In-tx in-flight recheck (synchronous concurrency net, SAME oracles as the async prechecks)
        // — re-run BOTH ledger gates inside the tx so a concurrent dispatch / quick-channel answer
        // committed between the prechecks and here can't slip a double-mint past. Fetch the task's
        // runs + output ids ONCE for both.
        const txRuns = await session.listDispatchFacts(taskId)
        const txOutputIds: ReadonlySet<string> =
          txRuns.length === 0
            ? new Set<string>()
            : new Set(
                (await session.runsWithOutput(txRuns.map((r) => r.id))).map((r) => r.nodeRunId),
              )
        // (a) RFC-128 P5-BC (R2-2, §5.2.12 contract 3): the in-flight recheck spans ANY deferred role
        //     (self/questioner/designer) DISPATCHED entry — the cross-batch serialization half.
        //     (RFC-162: 'echo' role deleted; the three deferred roles are the whole set now.)
        const txDispatched = withoutThoseOf(
          dispatchEntries,
          await session.dispatchedEntries(taskId),
        )
        if (txDispatched.length > 0) {
          // RFC-172b (T5): the in-tx recheck must be shard-aware too — else a concurrent sibling
          // member dispatch that committed between the pre-check and here would re-block THIS member
          // node-wide. Sync-resolve the (possibly newly-appeared) in-flight entries' shards; reuse
          // the pre-tx `mintShardsByTarget` (built from dispatchEntries, which don't change).
          const txInflightShards = await resolveEntryShardKeys(session, txDispatched)
          const before = await findOpenDispatchTarget(
            affected,
            {
              entries: txDispatched,
              runs: txRuns,
              outputRunIds: txOutputIds,
            },
            mintCauseByTarget,
            queuedCauseByTarget,
            mintShardsByTarget,
            (e) => txInflightShards.get(e.id) ?? null,
          )
          // The plan has left out the nodes that take another kind first. One of them here has come in between.
          const [another] = before.anotherKindFirst
          const blocker = before.blocker ?? (another === undefined ? null : { nodeId: another })
          if (blocker !== null) throw new NodeDispatchInFlight(blocker)
        }
        // RFC-132 ③: the in-tx IMMEDIATE (quick-channel) recheck is GONE with the immediate
        // ledger — nothing mints quick continuations anymore (autoDispatchClarifyRound is the
        // only answer path and it dispatches), so the dispatched-ledger recheck above is complete.
        if (toBeSent.length > 0) {
          // §5.2.14 finding B: confirmation='open' mirrors the CAS guard — never stamp a SUPERSEDED
          // (quick-finalize-confirmed) entry (the CAS above already threw ConcurrentClaim if any
          // dispatchId got confirmed; this keeps the write itself self-consistent).
          await session.stampDispatched({ entryIds: toBeSent, dispatchedBy: actor.userId, now })
        }
        // RFC-140 W2 — stamp the auto-serial redispatch marker on the DEFERRED entries
        // (same tx = atomic with the batch's dispatched_at stamp; lock B is held across the whole
        // read→plan→stamp pipeline, so the plan cannot be stale vs a concurrent stage/unstage).
        // The user expressed dispatch intent for the WHOLE batch; the scheduler tick auto-
        // dispatches these once the node that they wait for is through. dispatched_at IS NULL
        // keeps a concurrently-claimed row inert (its marker would be inert anyway).
        if (deferredEntries.length > 0) {
          const entryIds = deferredEntries.map((d) => d.entryId)
          await session.stampDeferredMarkers({ entryIds, now })
          // The tick sends what waits in the queue. A question that was sent by its name need not have been there, nor is an
          // answer that goes by itself.
          await session.stampStaged({ entryIds, stagedBy: actor.userId, now })
        }
        const nodeRunMint = session.nodeRunMint()
        for (const p of mintPlans) {
          await nodeRunMint.mint({
            ...p.input,
            executionGeneration: {
              kind: 'operation',
              cause: 'clarify-rerun',
              operationRef:
                decision?.operationId ??
                `clarify-dispatch:${taskId}:${[...dispatchIds].sort().join(',')}`,
            },
          })
        }
        // This is the run that they were still to get. They get no other one, also if the agent is not told one of them after
        // all: it would be found again each time the agent is through.
        if (plan.isSent === true)
          for (const { nodeRunId, entryIds } of dispatchedReruns)
            await session.bindTriggerRun({ entryIds, triggerRunId: nodeRunId, now })
        // RFC-134 §3.1 (retained) — seal 行戳归一化：本批 stamp 的 clarify 行若 sealed_at NULL
        // （能过 assertRequestedEntriesSealed 只因源轮已 answered——契约「已下发 ≠ 可渲染」），
        // 同事务补行戳，凡下发必可被 selectAgentQueue 渲染。sealed_by 留 NULL =「answered 轮证据
        // 落戳」审计语义；manual 不补（无 seal 概念）；已 sealed 不改写（黄金锁）；forward-only。
        if (dispatchIds.length > 0) {
          await session.stampSealed({ entryIds: dispatchIds, now })
        }
        if (decision !== undefined && journal !== undefined && begun !== undefined) {
          const rerunNodeRunIds = mintPlans.map((plan) => plan.preId)
          const projectionRows =
            rerunNodeRunIds.length === 0 ? [] : await session.humanGateProjection(rerunNodeRunIds)
          const accepted = await session.acceptGateDecision({
            taskId,
            // Task-execution owns only the two runtime park kinds. Question
            // dispatch releases the clarify park while collaboration keeps
            // its finer `questions` audit identity.
            gate: { kind: 'clarify', ref: decision.gateRef },
            expectedTaskRevision: decision.request.expectedTaskRevision,
            expectedNodeProjection: humanGateNodeProjectionFence(projectionRows),
            continuationLineage: { sourceNodeRunIds: [], rerunNodeRunIds },
            operationId: begun.operation.id,
            now,
            nodeChanges: pendingProjectionNodeChanges,
          })
          const envelope: QuestionDispatchReceiptEnvelope = {
            schemaVersion: 1,
            kind: 'question-dispatch',
            decision: gateDecisionReceipt({
              operationId: begun.operation.id,
              gate: { kind: 'questions', ref: decision.gateRef },
              gateRevision: decision.capturedGateRevision + 1,
              taskRevision: accepted.taskRevision,
              acceptedAt: now,
              replayed: false,
            }),
            result: {
              taskId,
              continuationRef: accepted.continuationRef,
              reruns: dispatchedReruns,
              dispatchedEntryIds: dispatchIds,
              deferred: deferredEntries,
            },
          }
          await session.commitOperation(journal, {
            operationId: begun.operation.id,
            expectedClaimEpoch: begun.operation.claimEpoch,
            receiptJson: encodeQuestionDispatchReceipt(envelope),
            now,
          })
          await session.completeOperation(journal, {
            operationId: begun.operation.id,
            expectedClaimEpoch: begun.operation.claimEpoch,
            now,
          })
          const gate = {
            taskId,
            nodeRunId: gateNodeRunId,
            gateKind: 'questions' as const,
            gateId: decision.gateRef,
            roundId: null,
          }
          const eventGroupId = committedEventGroupId('collaboration', begun.operation.id)
          const decisionEventRef = await session.appendDecisionEvent({
            family: 'questions',
            gate,
            decision: { gateKind: 'questions', kind: 'dispatched' },
            gateStatus: 'committed',
            continuationRef: accepted.continuationRef,
            occurredAt: now,
            identity: {
              operationRef: begun.operation.id,
              eventGroupId,
              eventGroupOrdinal: 1,
              correlationRef: `human-gate-node-run:${gateNodeRunId}`,
            },
          })
          const questionEventRef = await session.appendQuestionDispatchEvent({
            gate,
            questionIds: [...dispatchIds, ...deferredEntries.map((entry) => entry.entryId)],
            reruns: dispatchedReruns.map((rerun) => ({
              nodeRunId: rerun.nodeRunId,
              nodeId: rerun.targetNodeId,
              entryIds: rerun.entryIds,
            })),
            dispatchMode:
              dispatchIds.length > 0 && deferredEntries.length > 0
                ? 'mixed'
                : dispatchIds.length > 0
                  ? 'immediate'
                  : deferredEntries.length > 0
                    ? 'deferred'
                    : 'none',
            occurredAt: now,
            identity: {
              operationRef: begun.operation.id,
              eventGroupId,
              eventGroupOrdinal: 2,
              correlationRef: `human-gate-node-run:${gateNodeRunId}`,
            },
          })
          committedEventRefs = [
            ...accepted.eventRefs,
            ...(decisionEventRef === null ? [] : [decisionEventRef]),
            ...(questionEventRef === null ? [] : [questionEventRef]),
          ]
          decision.capture.envelope = envelope
        } else if (dispatchIds.length > 0) {
          // (An answer of which nothing goes yet has announced itself. It is dispatched once more before the task goes on, as
          // the same operation: that dispatch announces what it sends.)
          const operationRef =
            committedEventIdentity?.operationRef ?? `question-dispatch:${taskId}:${ulid(now)}`
          const eventGroupId = committedEventGroupId('collaboration', operationRef)
          const taskEventOrdinal = committedEventIdentity?.eventGroupOrdinal ?? 0
          const questionEventOrdinal =
            committedEventIdentity === undefined ? 1 : committedEventIdentity.eventGroupOrdinal + 1
          const taskEventRef =
            pendingProjectionNodeChanges.length === 0
              ? null
              : await session.appendNodeStatusEvent({
                  taskId,
                  reason: 'human-gate',
                  nodeChanges: pendingProjectionNodeChanges,
                  occurredAt: now,
                  identity: {
                    operationRef,
                    eventGroupId,
                    eventGroupOrdinal: taskEventOrdinal,
                    correlationRef: `human-gate-node-run:${gateNodeRunId}`,
                  },
                })
          const questionEventRef = await session.appendQuestionDispatchEvent({
            gate: {
              taskId,
              nodeRunId: gateNodeRunId,
              gateKind: 'questions',
              gateId: `questions:${taskId}`,
              roundId: null,
            },
            questionIds: [...dispatchIds, ...deferredEntries.map((entry) => entry.entryId)],
            reruns: dispatchedReruns.map((rerun) => ({
              nodeRunId: rerun.nodeRunId,
              nodeId: rerun.targetNodeId,
              entryIds: rerun.entryIds,
            })),
            dispatchMode: deferredEntries.length > 0 ? 'mixed' : 'immediate',
            occurredAt: now,
            identity: {
              operationRef,
              eventGroupId,
              eventGroupOrdinal: questionEventOrdinal,
              correlationRef: `human-gate-node-run:${gateNodeRunId}`,
            },
          })
          committedEventRefs = [
            ...(taskEventRef === null ? [] : [taskEventRef]),
            ...(questionEventRef === null ? [] : [questionEventRef]),
          ]
        }
        // RFC-162: the asker-echo (roleKind='echo') materialization is DELETED. Reassign no
        // longer MOVES the asker's entry (it keeps it + ADDS a designer handler), so the asker
        // always reruns and gets the Q&A — there is no strand to compensate with a receipt.
        committed = true
      })
    }
  } catch (e) {
    if (e instanceof ConcurrentClaim) return EMPTY_RESULT
    if (e instanceof NodeDispatchInFlight) {
      throw new ConflictError(
        TASK_QUESTION_CONFLICT.nodeDispatchInFlight,
        `cannot dispatch to '${e.blocker.nodeId}': it has an unfinished rerun obligation${
          e.blocker.runStatus !== undefined
            ? ` (run ${e.blocker.runId}: ${e.blocker.runStatus})`
            : ''
        } or an open dispatched question of a different kind (a concurrent dispatch won). Dispatch the remaining questions after that node's run finishes.`,
        e.blocker,
      )
    }
    if (e instanceof TargetChanged) {
      throw new ConflictError(
        TASK_QUESTION_CONFLICT.targetChanged,
        `task question ${e.entryId} was reassigned to a different handler while this dispatch was being planned. Re-run the dispatch to plan against the new target.`,
      )
    }
    throw e
  }
  if (!committed) return EMPTY_RESULT
  if (!replayed && decision?.capture.envelope !== undefined) {
    await dependencies.waitAtHumanGateDecisionCommitBarrier({
      kind: 'questions',
      taskId: decision.capture.envelope.result.taskId,
      operationId: decision.capture.envelope.decision.operationId,
    })
  }
  await dependencies.publishAfterCommit(committedEventRefs)
  if (replayed && decision?.capture.envelope !== undefined) {
    const envelope = decision.capture.envelope
    return {
      reruns: envelope.result.reruns.map((rerun) => ({
        ...rerun,
        entryIds: [...rerun.entryIds],
      })),
      dispatchedEntryIds: [...envelope.result.dispatchedEntryIds],
      deferred: envelope.result.deferred.map((entry) => ({ ...entry })),
    }
  }

  const reruns = dispatchedReruns
  log.info('task questions dispatched', {
    taskId,
    actorUserId: actor.userId,
    dispatchedEntryCount: dispatchIds.length,
    deferredEntryCount: deferredEntries.length,
    affectedNodeCount: affected.size,
    frontierRerunCount: reruns.length,
  })
  return { reruns, dispatchedEntryIds: dispatchIds, deferred: deferredEntries }
}

/** Minimal projection both the async pre-check and the in-tx recheck pass to the pure
 *  predicate, so "unconsumed" is defined IDENTICALLY in both (and to the read-side). */
interface OpenDispatchInputs {
  /** Every dispatched (dispatched_at-set) task_question of the task. */
  entries: ReadonlyArray<
    Pick<
      TaskQuestionRow,
      // RFC-172b (T5): `id` lets the gate look up each in-flight entry's shard (resolved outside,
      // keyed by id) so a sibling member's entry can be shard-excluded.
      | 'id'
      | 'triggerRunId'
      | 'defaultTargetNodeId'
      | 'overrideTargetNodeId'
      | 'roleKind'
      | 'sourceKind'
    >
  >
  /** Every node_run of the task (RFC-311: the dispatchRunColumns projection —
   *  this gate never reads the heavy prompt/iso columns). */
  runs: ReadonlyArray<DispatchRunRow>
  /** node_run ids that captured ≥1 <workflow-output> row (the "done == consumed" signal). */
  outputRunIds: ReadonlySet<string>
}

/** RFC-133: the blocker surfaced by the in-flight gate — the node plus (when one exists) the
 *  open run the user is actually waiting on, so the 409 is actionable. */
interface OpenDispatchBlocker {
  nodeId: string
  runId?: string
  runStatus?: string
  /** It owes nothing to an earlier question: it is just at work. */
  isAtWork?: true
}

/** What was sent before this batch and has not been worked off yet. */
interface SentBefore {
  /** The batch cannot go. */
  readonly blocker: OpenDispatchBlocker | null
  /**
   * The batch can go, but for what it has for these nodes. They run behind the first ones, and still owe a run to
   * questions of another kind.
   */
  readonly anotherKindFirst: ReadonlySet<string>
}

/**
 * The node-wide open run obligation — the top-level runs that still owe work. Codex rounds 5-6:
 *   • ACTIVE runs (pending/running/awaiting_*) are executable and adopted by the scheduler /
 *     workgroup engine even when a NEWER done row exists in the same shard (recovery/legacy) →
 *     ALWAYS a live obligation.
 *   • A REVIVABLE-TERMINAL run (failed/canceled/interrupted) owes a retry ONLY while it has NOT
 *     been superseded — i.e. it is still the freshest (max-id) row of its shard. A failed attempt
 *     followed by a newer done retry is dead (else the stale failed row deadlocks the legacy
 *     ledger forever, round-4/5).
 *   • done/skipped/exhausted → finished, no obligation.
 */
async function openRunsOf(
  nodeId: string,
  runs: ReadonlyArray<DispatchRunRow>,
): Promise<readonly DispatchRunRow[]> {
  const history = await createRunHistorySnapshot(
    '',
    runs.map((row) => ({ ...row, taskId: '' })),
  ).familyHistory('', { nodeId }, { topLevelOnly: true })
  const freshestByShard = new Map(history.map((row) => [row.shardKey, row]))
  return runs.filter((r) => {
    if (r.nodeId !== nodeId || r.parentNodeRunId !== null) return false
    if (r.status === 'pending' || r.status === 'running') return true
    if (r.status === 'awaiting_review' || r.status === 'awaiting_human') return true
    if (r.status === 'failed' || r.status === 'canceled' || r.status === 'interrupted') {
      return freshestByShard.get(r.shardKey ?? null)?.id === r.id // revivable only while not superseded
    }
    return false // done / skipped / exhausted → finished
  })
}

/** There is one, and none of them has started: what is sent to the node now is read as well. */
const areStillToReadTheirAnswers = (openRuns: readonly DispatchRunRow[]): boolean =>
  openRuns.length > 0 && openRuns.every(({ status }) => isStillToReadItsAnswers(status))

/**
 * Codex (ship-gate) — the FIRST affected node that already holds an OPEN (unconsumed)
 * dispatched question, or null. "Unconsumed" is the SAME oracle the read-side uses
 * (resolveHandlerRun lineage): a dispatched entry is open while its handler run is
 * pending/running, or FAILED (revivable — a newer mint would clobber its lineage window).
 * RFC-133: a QUEUED (trigger NULL) entry is open only while its target owes a run obligation
 * (non-done top-level run) or `mintCauseByTarget` says this batch mints an ALIEN cause there
 * (Codex design-gate P2) — a never-run / all-done target no longer wedges the dispatch
 * (isDispatchedEntryConsumed §RFC-133).
 * A node behind the frontier is not in the way either while its rerun is of the class this batch queues there and is
 * still to read its answers (see the check). When it still owes a run to questions of another class, only its own part of
 * the batch waits, as in a mixed batch: a run takes one class. Until 2026-12-31 that part was let through while no run of
 * the node was open. Both classes were then in its queue, its start was refused (`resolveBorrowForNode`), and neither
 * resuming the task nor retrying the node got past that.
 */
async function findOpenDispatchTarget(
  affected: ReadonlySet<string>,
  inputs: OpenDispatchInputs,
  /** cause this batch will mint per FRONTIER node; absent key = no mint on that node. */
  mintCauseByTarget: ReadonlyMap<string, CauseClass>,
  /** the class of the answers this batch queues per node behind the frontier. */
  queuedCauseByTarget: ReadonlyMap<string, CauseClass>,
  /** RFC-172b (T5): the (target, shard) combos this batch WILL mint. An in-flight entry conflicts
   *  only when its own (target, shard) is one this batch mints — so a sibling workgroup member's
   *  in-flight rerun (they share `__wg_member__`, keyed by shard) does not block THIS member's
   *  dispatch. `undefined` (legacy) = shard-blind: every affected target blocks regardless of shard
   *  (pre-172b). Null shards collapse: a non-workgroup batch is `{target → {null}}` and every entry
   *  resolves to null → `null ∈ {null}` → identical to today. */
  mintShardsByTarget?: ReadonlyMap<string, ReadonlySet<string | null>>,
  /** in-flight entry → its shard (asking_shard_key; manual → null). Required with mintShardsByTarget.
   *  Keyed by entry id (shard resolved by the caller from full rows). */
  shardOfEntry?: (e: { id: string }) => string | null,
): Promise<SentBefore> {
  const blockers: OpenDispatchBlocker[] = []
  const anotherKindFirst = new Set<string>()
  const lineageViews: RunLineageView[] = inputs.runs.map((r) => ({
    id: r.id,
    seq: r.seq,
    nodeId: r.nodeId,
    iteration: r.iteration,
    loopIter: 0,
    rerunCause: r.rerunCause,
    status: r.status,
    startedAt: r.startedAt,
    hasOutput: inputs.outputRunIds.has(r.id),
    parentNodeRunId: r.parentNodeRunId,
    shardKey: r.shardKey ?? null, // RFC-172b T1
  }))
  for (const e of inputs.entries) {
    // RFC-131 T4 去借壳: in-flight is tracked on the EFFECTIVE TARGET (override ?? default) — the
    // node where the rerun is minted (a reassign moves the run to the target, not the origin home).
    const target = e.overrideTargetNodeId ?? e.defaultTargetNodeId
    if (target === null || target === '' || !affected.has(target)) continue
    // RFC-172b (T5): a sibling shard's in-flight entry does not conflict with this batch's mint.
    // Codex impl-gate P2: only a RESOLVABLE (non-null) sibling shard is safe to skip. A null-shard
    // ledger on the shared host is a pre-RFC-172 legacy row whose member we cannot tell — it may
    // actually belong to THIS mint's shard, so treat it as a node-wide blocker (never skip). This
    // also keeps golden-lock: every non-workgroup entry is null-shard → never skipped → checked,
    // exactly as pre-172b.
    const eShard = shardOfEntry !== undefined ? shardOfEntry(e) : null
    const mintShards = mintShardsByTarget?.get(target)
    if (
      mintShardsByTarget !== undefined &&
      eShard !== null &&
      !(mintShards?.has(eShard) ?? false)
    ) {
      continue
    }
    // Codex impl-gate P2/P1 (rounds 2-4): a null-shard ledger on a MULTI-SHARD host is a pre-RFC-172
    // BROADCAST/legacy row (manual is shard-exempt in selectAgentQueue; its trigger_run_id is REBOUND
    // per render, so it is NOT a stable shard identity — narrowing to it can hide an active sibling
    // and permit a duplicate mint). We cannot safely determine its consumption per-shard, so block it
    // CONSERVATIVELY across all shards — but ONLY WHILE A NODE-WIDE RUN OBLIGATION REMAINS (a non-done
    // top-level run). Once the host is idle (every generation done) the legacy ledger's work is
    // provably finished, so it must RELEASE — else every later member answer on an upgraded task
    // deadlocks forever (round-4). When there is an obligation the maskable per-shard consumption
    // check is skipped (block); when there is none there is nothing to mask (all done → consumed →
    // released via the normal check below). Golden-lock: a null entry on a null-shard-only host
    // (leader / non-workgroup) is NOT multi-shard → normal consumption check, byte-identical to today.
    const nullOnMultiShardHost =
      mintShardsByTarget !== undefined &&
      eShard === null &&
      mintShards !== undefined &&
      [...mintShards].some((s) => s !== null)
    const openRuns = await openRunsOf(target, inputs.runs)
    const openRun = openRuns[0] // also the surfaced blocker below
    // Nothing is minted here: an earlier node of the batch goes first. So a rerun that is still to read its answers takes
    // these too: one that waits, and one that was cut short, by a restart of the service or by a failure, and starts
    // again. It is the one that an answer sent alone got while that earlier node still waited for its own: it cannot
    // start before the batch goes, and refusing the batch until it is done would leave both waiting for good.
    const queuedCause = queuedCauseByTarget.get(target)
    if (queuedCause === causeClassForEntry(e) && areStillToReadTheirAnswers(openRuns)) {
      continue
    }
    if (
      (nullOnMultiShardHost && openRun !== undefined) ||
      !(await isDispatchedEntryConsumed(
        e,
        inputs.runs,
        lineageViews,
        'in-flight',
        // A node behind the frontier gets no run here, but its next one cannot take two classes either.
        mintCauseByTarget.get(target) ?? queuedCause,
        // null collapses to shard-blind (undefined) → non-workgroup consumption is byte-identical to
        // today; a real member shard scopes the anchor lineage + run-obligation scan to that member.
        eShard === null ? undefined : eShard,
      ))
    ) {
      if (queuedCause !== undefined && queuedCause !== causeClassForEntry(e)) {
        anotherKindFirst.add(target)
        continue
      }
      // Best-effort blocker run: the open (non-done top-level) run on the target — present for
      // the run-obligation & bound-handler cases, absent for a pure cause-serialization block.
      const blockerRun = openRun
      blockers.push(
        blockerRun !== undefined
          ? { nodeId: target, runId: blockerRun.id, runStatus: blockerRun.status }
          : { nodeId: target },
      )
    }
  }
  return {
    blocker: blockers.find(({ nodeId }) => !anotherKindFirst.has(nodeId)) ?? null,
    anotherKindFirst,
  }
}

/** The entries of a batch are not in their own way: those that were left behind have been sent before (`isSent`). */
function withoutThoseOf(
  batch: readonly TaskQuestionRow[],
  sent: readonly TaskQuestionRow[],
): readonly TaskQuestionRow[] {
  const ids = new Set(batch.map(({ id }) => id))
  return sent.filter(({ id }) => !ids.has(id))
}

/**
 * Async pre-check: does ANY affected target node already have an OPEN
 * (unconsumed) dispatched question — a pending/running/FAILED handler rerun, a queued entry
 * whose target still owes a run obligation, or a queued entry this batch would collapse into
 * an alien-cause mint (RFC-133)? What is for that node is dispatched AFTER its
 * open run finishes (`planBatch`). The exceptions are in findOpenDispatchTarget.
 */
async function findWhatWasSentBefore(
  reads: QuestionDispatchReads,
  taskId: string,
  batch: readonly TaskQuestionRow[],
  affected: ReadonlySet<string>,
  mintCauseByTarget: ReadonlyMap<string, CauseClass>,
  queuedCauseByTarget: ReadonlyMap<string, CauseClass>,
  /** RFC-172b (T5): the (target, shard) combos this batch mints — a sibling shard's in-flight entry
   *  does not block. `undefined` = shard-blind (pre-172b). See findOpenDispatchTarget. */
  mintShardsByTarget?: ReadonlyMap<string, ReadonlySet<string | null>>,
): Promise<SentBefore> {
  // RFC-128 P5-BC (R2-2, §5.2.12 contract 3): span ANY deferred role (self/questioner/designer),
  // not designer-only — a home with an in-flight self/questioner dispatch must block a later
  // designer dispatch (and vice-versa), or the same-home reruns double-mint (cross-batch
  // serialization). isDispatchedEntryConsumed / findOpenDispatchTarget are already role-agnostic
  // (they key on the HOME = default ?? override + trigger_run_id lineage).
  // RFC-162: 'echo' role deleted; self/questioner/designer are the whole deferred set.
  const entries = withoutThoseOf(batch, await reads.dispatchedEntries(taskId))
  if (entries.length === 0) return { blocker: null, anotherKindFirst: new Set() }
  const runs = await reads.listDispatchFacts(taskId)
  const outputRunIds = await reads.runIdsWithOutput(runs.map((r) => r.id))
  // RFC-172b (T5): resolve the IN-FLIGHT entries' shards so a sibling member does not block. Only
  // when the batch is shard-aware (mintShardsByTarget provided) — else stay node-wide (golden-lock).
  const inflightShards =
    mintShardsByTarget !== undefined ? await resolveEntryShardKeys(reads, entries) : undefined
  return await findOpenDispatchTarget(
    affected,
    { entries, runs, outputRunIds },
    mintCauseByTarget,
    queuedCauseByTarget,
    mintShardsByTarget,
    inflightShards !== undefined ? (e) => inflightShards.get(e.id) ?? null : undefined,
  )
}

/**
 * RFC-127 borrow authority for scheduler dispatch.
 *
 * Two ledgers feed the SAME scheduler borrow point (scheduler.runOneNode), because the
 * two reassign flows consume on different signals:
 *   - **designer** (deferred dispatch): the durable source is the node's still-open
 *     dispatched task_question (dispatched_at + trigger_run_id consumption) — queued /
 *     failed => keep open for retry/revival; done (regardless of output — RFC-139) =>
 *     consumed; non-frontier cascade mint => resolve this home node's own queued one.
 *     Keyed on task_questions.loop_iter (= round.loop_iter, the real wrapper-loop index for
 *     cross rounds).
 *   - **self / questioner** (immediate clarify-round continuation): the entry never
 *     touches dispatched_at; consumption rides the round's RFC-070 stamp (round-based,
 *     resolveImmediateBorrowForNode). Keyed on the round's ASKING run iteration (self rows
 *     project loop_iter=0, so loop_iter can't gate the wrapper loop — P2-3).
 *
 * The scheduler resolves the agent BEFORE the pending row's rerun cause is known (and a
 * retry/revival loses the original clarify cause), so it cannot tell a clarify-answer /
 * questioner rerun (immediate ledger) from a cross-clarify-answer designer dispatch (designer
 * ledger). The two ledgers must therefore NOT both claim the same home at the same iteration —
 * if they do, the borrowed agent is ambiguous and we reject (P2-2). Throws ConflictError on an
 * unresolvable borrow (multi-borrow within a home — P2-1; or dual-ledger overlap — P2-2); the
 * scheduler converts it to a node-level failure.
 */
export async function resolveBorrowForNode(
  reads: QuestionDispatchReads,
  taskId: string,
  nodeId: string,
  iteration: number,
  workflowDef: WorkflowDefinition,
): Promise<string | null> {
  // Hot-path gate: both remaining ledgers (designer + deferred self/questioner) are
  // dispatched-only — a task with NO dispatched entries has no ledger at all → no borrow, no
  // conflict. (RFC-132 ③: the immediate quick-channel ledger is gone; RFC-131 T4 already made
  // both dispatched ledgers move-semantics, so borrowAgentName is structurally null — the
  // remaining value of this resolver is the multi-ledger duplicate-execution reject below.)
  const hasDispatched = (await reads.hasDispatchedEntry(taskId))[0] !== undefined
  if (!hasDispatched) return null

  // Dispatched entries exist → FULL open-detection on both ledgers (counting OPEN RUN-SELF).
  const designer = await resolveDesignerBorrowForNode(reads, taskId, nodeId, iteration, workflowDef)
  // RFC-128 P5-BC (clean-path ④ / §5.2.12 F3): the THIRD ledger — control-channel DISPATCHED
  // self/questioner reruns (deferred per-question dispatch; dispatched_at + trigger_run_id
  // consumption, mirroring the designer ledger but keyed by the asking run's iteration for the
  // self loop_iter=0 projection — P2-3).
  const deferredSelfQ = await resolveDeferredSelfQuestionerBorrowForNode(
    reads,
    taskId,
    nodeId,
    iteration,
    workflowDef,
  )
  // P2-2 (Codex impl-gate, 2 rounds) + RFC-128 §5.2.12 F3 (collapse 推翻, dual→triple ledger) +
  // Codex impl-gate run-self fix (§5.2.3④): two reruns OPEN on the SAME home+iteration across ANY
  // two ledgers are SEPARATE pending node_runs with MUTUALLY-EXCLUSIVE causes (clarify-answer /
  // cross-clarify-questioner-rerun [isClarifyRerun TRUE] vs cross-clarify-answer [FALSE]).
  // runOneNode consumes/binds by NODE, not by ledger — the first run to fire binds, and the other
  // pending row runs later as stale duplicate work (or orphans, per ULID order). So EVEN when two
  // ledgers borrow the SAME agent — OR when one (or both) is OPEN RUN-SELF (no borrow) — the
  // EXECUTION is ambiguous (duplicate work) AND a single node_run carries ONE rerun_cause that
  // cannot serve two roles. Reject by counting OPEN ledgers (NOT non-null borrow agents — that
  // early shape missed open run-self). The borrow returned is the single open ledger's (null =
  // run self). The user serializes them (dispatch single-cause gate + the in-flight gate).
  //
  // RFC-139 ② (anchor coalescing): duplicate execution is a property of HANDLER CHAINS, not
  // ledger count. Once a released rerun starts, buildClarifyQueueContext → bindTriggerRun rebinds
  // EVERY injected entry (across both ledgers) to that one run; if it then fails / is interrupted,
  // both ledgers point at the SAME chain — its revival is ONE rerun serving both, and killing it
  // here would dead-loop every revival attempt (QMGP5 post-bind shape, Codex design-gate P1). So
  // reject only when the open ledgers' anchor sets are DISJOINT (incl. an all-queued ledger, whose
  // empty anchor set means its rerun is NOT yet on the other ledger's chain — the dual-queued /
  // hand-crafted divergent-bound shapes stay rejected).
  const openLedgers = [designer, deferredSelfQ].filter((l) => l.open)
  if (openLedgers.length > 1) {
    const [a, b] = openLedgers as [LedgerResolution, LedgerResolution]
    const coalesced = [...a.anchorRunIds].some((id) => b.anchorRunIds.has(id))
    if (!coalesced) {
      throw new ConflictError(
        TASK_QUESTION_CONFLICT.borrowLedgerConflict,
        `node '${nodeId}' (iter ${iteration}) has multiple open reassignment ledgers (dispatched designer ${ledgerDesc(designer)}, dispatched self/questioner ${ledgerDesc(deferredSelfQ)}); they are separate pending reruns with mutually-exclusive causes that would duplicate execution — resolve / serialize them before the node reruns.`,
      )
    }
  }
  return openLedgers[0]?.borrowAgentName ?? null
}

/**
 * RFC-128 P5-BC (clean-path ④, §5.2.12 F3) — the deferred self/questioner borrow ledger.
 * Control-channel DISPATCHED self/questioner reruns (dispatched_at set by dispatchTaskQuestions),
 * mirroring resolveDesignerBorrowForNode's `isDispatchedEntryConsumed` consumption (dispatched_at
 * + trigger_run_id lineage → done = consumed regardless of output [RFC-139]; queued/failed = keep
 * open). Unlike the designer ledger (keyed on task_questions.loop_iter), self rows project
 * loop_iter=0, so the wrapper-loop iteration is matched via the round's ASKING run iteration
 * (P2-3, same as the immediate ledger). Single-borrow gate (P2-1) rejects a home reassigned to
 * conflicting agents in one continuation. Returns the borrowed agentName, or null.
 */
async function resolveDeferredSelfQuestionerBorrowForNode(
  reads: QuestionDispatchReads,
  taskId: string,
  nodeId: string,
  iteration: number,
  workflowDef: WorkflowDefinition,
): Promise<LedgerResolution> {
  // Control-channel DISPATCHED self/questioner entries (dispatched_at set). Include no-override
  // rows so a "borrow X + run self" mix on one home is DETECTED (P2-1), not first-picked, AND so
  // an OPEN RUN-SELF dispatch is counted as an open ledger (Codex impl-gate run-self fix).
  const entries = await reads.dispatchedAskerEntries(taskId)
  // RFC-131 T4 去借壳: match on the EFFECTIVE TARGET (override ?? default) — a reassigned entry's
  // rerun is minted on the target node, so its ledger belongs to the target, not the origin home.
  const homeEntries = entries.filter((e) => effectiveTarget(e) === nodeId)
  if (homeEntries.length === 0) return CLOSED_LEDGER
  // NB: NO "no borrow → return early" fast path — we must read to detect an OPEN RUN-SELF ledger
  // (the early fast path returned null for run-self → it went uncounted in the multi-ledger reject).

  const rounds = await reads.roundsOfOrigins(
    taskId,
    homeEntries.map((e) => e.originNodeRunId),
  )
  const roundByOrigin = new Map(rounds.map((r) => [r.intermediaryNodeRunId, r]))
  const runs = await reads.listDispatchFacts(taskId)
  const runById = new Map(runs.map((r) => [r.id, r]))
  const outputRunIds = await reads.runIdsWithOutput(runs.map((r) => r.id))
  const lineageViews: RunLineageView[] = runs.map((r) => ({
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
  }))
  // OPEN (unconsumed) home entries at THIS loop iteration, matched via the asking run (P2-3),
  // consumed via the dispatched-entry lineage (isDispatchedEntryConsumed, same oracle the
  // read-side resolveDispatchedEntryHandler + park source use).
  const openFlags = await Promise.all(
    homeEntries.map(async (e) => {
      const round = roundByOrigin.get(e.originNodeRunId)
      if (round === undefined) return false
      const askingRun = runById.get(round.askingNodeRunId)
      if (askingRun === undefined || askingRun.iteration !== iteration) return false
      return !(await isDispatchedEntryConsumed(e, runs, lineageViews, 'revivable'))
    }),
  )
  const open = homeEntries.filter((_, index) => openFlags[index])
  if (open.length === 0) return CLOSED_LEDGER

  const borrows = new Set(
    open.map((e) => (isBorrowHomeFor(e, nodeId) ? e.overrideTargetNodeId : null)),
  )
  if (borrows.size > 1) {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.homeMultiBorrow,
      `node '${nodeId}' (iter ${iteration}) has dispatched self/questioner questions reassigned to conflicting handlers (${[
        ...borrows,
      ]
        .map((b) => b ?? '(self)')
        .join(
          ', ',
        )}) in one continuation; a single rerun runs one agent — align them to one handler.`,
    )
  }
  // Ledger is OPEN (≥1 unconsumed dispatched entry). Borrow = the single named agent, or null
  // (run self) — both are an OPEN ledger that the multi-ledger reject must count.
  const borrowNode = [...borrows][0] ?? null
  return {
    open: true,
    borrowAgentName: borrowNode === null ? null : resolveNodeAgentName(workflowDef, borrowNode),
    // RFC-139 ②: open BOUND entries' triggers = this ledger's handler-chain anchors (queued → none).
    anchorRunIds: new Set(
      open.map((e) => e.triggerRunId).filter((id): id is string => id !== null),
    ),
  }
}

/**
 * RFC-127 designer borrow (deferred dispatch ledger). Consumption is dispatched_at +
 * trigger_run_id (isDispatchedEntryConsumed); keyed on task_questions.loop_iter (= round.loop_iter,
 * the real wrapper-loop index for cross rounds).
 *
 * Codex impl-gate run-self fix (§5.2.3④): selects ALL dispatched designer home entries — NOT only
 * `override IS NOT NULL` ones. The early override-only filter MISSED a run-self designer dispatch
 * (no override) → it was reported CLOSED even when it was an open pending rerun, so a run-self
 * designer + another open ledger on one home escaped the multi-ledger reject. Now an OPEN run-self
 * designer dispatch is reported `{ open: true, borrowAgentName: null }`.
 */
async function resolveDesignerBorrowForNode(
  reads: QuestionDispatchReads,
  taskId: string,
  nodeId: string,
  iteration: number,
  workflowDef: WorkflowDefinition,
): Promise<LedgerResolution> {
  const entries = await reads.dispatchedDesignerEntries(taskId, iteration)
  // RFC-131 T4 去借壳: EFFECTIVE TARGET match (override ?? default == nodeId) — includes run-self
  // designer dispatches (override NULL), so an open run-self designer ledger is counted. A reassigned
  // entry's ledger belongs to the target node (where its rerun is minted), not the origin home.
  const candidates = entries.filter((e) => effectiveTarget(e) === nodeId)
  if (candidates.length === 0) return CLOSED_LEDGER

  const runs = await reads.listDispatchFacts(taskId)
  const outputRunIds = await reads.runIdsWithOutput(runs.map((r) => r.id))
  const lineageViews: RunLineageView[] = runs.map((r) => ({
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
  }))
  const openCandidates = candidates.slice().sort((a, b) => a.id.localeCompare(b.id))

  const consumedFlags = await Promise.all(
    openCandidates.map(
      async (e) => await isDispatchedEntryConsumed(e, runs, lineageViews, 'revivable'),
    ),
  )
  const unconsumedCandidates = openCandidates.filter((_, index) => !consumedFlags[index])
  if (unconsumedCandidates.length === 0) return CLOSED_LEDGER
  // The dispatch per-home single-borrow gate (dispatchTaskQuestions step 4a) ensures the open
  // designer entries on a home agree on ONE handler (one rerun runs one agent). Pick the borrowed
  // one if any (else all run-self → null). The ledger is OPEN either way.
  const borrowEntry = unconsumedCandidates.find((e) => isBorrowHomeFor(e, nodeId))
  const borrowNode = borrowEntry?.overrideTargetNodeId ?? null
  return {
    open: true,
    borrowAgentName: borrowNode === null ? null : resolveNodeAgentName(workflowDef, borrowNode),
    // RFC-139 ②: open BOUND entries' triggers = this ledger's handler-chain anchors (queued → none).
    anchorRunIds: new Set(
      unconsumedCandidates.map((e) => e.triggerRunId).filter((id): id is string => id !== null),
    ),
  }
}

/**
 * A frontier mint inherits the node's freshest run. Reject a never-run target — safe
 * first-run minting for never-run frontier targets is the deferred F3 item (a never-run
 * NON-frontier target is fine: the scheduler first-runs it when its upstream frontier
 * completes). The old "override TO a node that itself has a feedback edge" reject is GONE:
 * the per-node queue (buildExternalFeedbackContext) injects by effective handler, so an
 * override to ANY agent node — designer or not — carries the answer without a graph edge.
 */
async function assertSafeFrontierTarget(
  dependencies: QuestionDispatchDependencies,
  taskId: string,
  targetNodeId: string,
  entries: readonly TaskQuestionRow[],
): Promise<void> {
  // Shared predicate (RFC-120 §15 Codex re-gate): create / reassign / dispatch all agree on
  // "runnable" via taskNodeHasRun, so a manual/override target accepted upstream is dispatchable.
  if (!(await taskNodeHasRun(dependencies.boardReads, taskId, targetNodeId))) {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.unsafeDispatchTarget,
      `cannot dispatch to frontier '${targetNodeId}': no prior node_run to inherit. Safe first-run minting for never-run frontier targets is the next layer (RFC-120 §16 F3).`,
      { nodeId: targetNodeId, entryIds: entries.map(({ id }) => id) },
    )
  }
}

/**
 * Codex H3 — a GRAPH-designer frontier dispatch must satisfy the SAME multi-source
 * readiness the immediate path enforces: every sibling cross-clarify node pointing at the
 * designer (within the round's loop_iter) must be resolved before the designer reruns.
 * Dispatching while a sibling is still awaiting_human would mint a PARTIAL rerun and force
 * a second rerun when it answers. Reject instead.
 *
 * Re-gate fix (mixed batch): the readiness gate keys on the GRAPH-DESIGNER subset of the
 * group — the entries whose `default_target_node_id == targetNodeId` (the genuine rounds
 * this node owns by graph). It must NOT be skipped just because the group ALSO contains an
 * override-TO this node (an entry whose default was elsewhere). Skip readiness only when
 * that subset is EMPTY (a pure-override group rides the per-node queue with its own
 * question set, not the graph designer's siblings).
 */
async function assertDesignerReady(
  dependencies: QuestionDispatchDependencies,
  taskId: string,
  targetNodeId: string,
  group: TaskQuestionRow[],
  definition: WorkflowDefinition,
): Promise<void> {
  // RFC-128 P5-BC: scope to DESIGNER rows — a self/questioner home (self/cross-questioner entries)
  // is NOT a cross-clarify graph designer, so multi-source designer readiness does not apply to it
  // (assertDesignerReady 对 self/q 跳过, §5.2.12). A pure-override / self/q group → empty → skip.
  const graphSubset = group.filter(
    (e) => e.defaultTargetNodeId === targetNodeId && e.roleKind === 'designer',
  )
  if (graphSubset.length === 0) return // pure-override or self/questioner group — not the graph designer
  // RFC-128 P3: the rounds we are dispatching FROM are exempt from the awaiting_human "pending"
  // gate — their sealed questions are the whole point of this dispatch (a partial-seal round
  // stays awaiting_human). origin_node_run_id == cross_clarify_sessions.cross_clarify_node_run_id,
  // so the readiness scan can match the dispatched sessions and skip them; an UNRESOLVED sibling
  // (not in this set) still rejects the dispatch (golden lock H3/H2 multi-source readiness).
  const dispatchedOrigins = new Set(graphSubset.map((e) => e.originNodeRunId))
  // RFC-354: readiness is scoped per FRAME (loop_iter + the generation row the
  // cross-clarify run hangs off). The origin run's frame IS the round's frame, so
  // the rounds of a nested loop's different outer rounds never gate (or satisfy)
  // each other.
  const originFrames = new Map<string, string | null>()
  for (const row of await dependencies.reads.originFrames([...dispatchedOrigins])) {
    originFrames.set(row.id, row.containerRunId)
  }
  const frames = new Map<string, { loopIter: number; containerRunId: string | null }>()
  for (const e of graphSubset) {
    const containerRunId = originFrames.get(e.originNodeRunId) ?? null
    frames.set(`${e.loopIter}|${containerRunId ?? ''}`, { loopIter: e.loopIter, containerRunId })
  }
  for (const { loopIter, containerRunId } of frames.values()) {
    const readiness = await evaluateDesignerRerunReadiness(dependencies.readinessReads, {
      taskId,
      designerNodeId: targetNodeId,
      definition,
      loopIter,
      containerRunId,
      dispatchedOrigins,
    })
    if (!readiness.ready) {
      throw new ConflictError(
        TASK_QUESTION_CONFLICT.designerNotReady,
        `cannot dispatch designer '${targetNodeId}' (loop ${loopIter}): sibling cross-clarify node(s) still awaiting an answer (${readiness.pendingCrossClarifyNodeIds.join(', ')}). Answer all of the designer's cross-clarify rounds before dispatching so it reruns with the full feedback in one batch.`,
      )
    }
  }
}

interface FrontierMintPlan {
  nodeId: string
  preId: string
  /** RFC-172 (route 2, S3): the fan-out shard this rerun serves (null for every non-workgroup
   *  path). Used to filter which dispatched entries map to this rerun (reruns[].entryIds). */
  shardKey: string | null
  input: HumanGateNodeRunMintRequest
}

/**
 * Pre-build a frontier node's pending rerun values (cause 'cross-clarify-answer',
 * inheriting the node's freshest run, retry_index = prior-top-level-max + 1, startedAt
 * NULL) with a PREALLOCATED id, so the provider participant can mint inside
 * the same dispatch transaction.
 *
 * The rerun waits in the round that is open around the node now. That may be a later one than its freshest run is in: a
 * loop has gone round again since, or a wrapper has started anew. The scheduler looks nowhere else, so what waited in
 * the earlier round was never run, and the task, which had stopped in the new round for the question, never went on. It
 * is the node's first run there then, and starts like any first run: with nothing to inherit.
 */
export async function buildFrontierMintPlan(
  reads: QuestionDispatchReads,
  taskId: string,
  targetNodeId: string,
  // RFC-127 借壳: the node whose agent X is borrowed (null = home runs its own agent).
  borrowOverrideNodeId: string | null,
  // RFC-128 P5-BC (F3): the role-derived rerun cause (self→clarify-answer / questioner→
  // cross-clarify-questioner-rerun / designer→cross-clarify-answer). The whole batch on a home
  // is one cause (auto-split). Replaces the old hardcoded 'cross-clarify-answer'.
  cause: CauseClass,
  definition: WorkflowDefinition,
  // RFC-172 (route 2, S3): the fan-out SHARD this rerun serves. `undefined` = today's shard-blind
  // behavior (every non-workgroup path — one mint per node, inherit the node's global freshest
  // run). A workgroup member passes its assignment id: the inheritance source is filtered to the
  // SAME shard (in-memory, no eq(col,null) SQL hazard) and the rerun's shard_key is OVERWRITTEN,
  // so member A's rerun can never inherit member B's shard (P1-1). NOTE: pass `undefined` (never
  // `null`) for null-shard groups — filtering `r.shardKey === null` would empty the manual-to-
  // member inheritance set and regress it to `unsafe-dispatch-target`.
  shardKey: string | null | undefined,
  /** The round that is open around the node now (`RerunReach.openFrameAround`). */
  openFrame: ReturnType<RerunReach['openFrameAround']> = null,
): Promise<FrontierMintPlan> {
  const targetRuns = await reads.targetRuns(taskId, targetNodeId)
  const history = await reads.targetFamilyHistory(taskId, targetNodeId, shardKey)
  const byId = new Map(targetRuns.map((row) => [row.id, row]))
  const scoped = history.flatMap((ref) => {
    const run = byId.get(ref.id)
    return run ? [run] : []
  })
  const last = scoped.at(-1)
  if (last === undefined) {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.unsafeDispatchTarget,
      `cannot dispatch to frontier '${targetNodeId}'${shardKey !== undefined ? ` (shard '${shardKey}')` : ''}: no prior node_run to inherit`,
      { nodeId: targetNodeId },
    )
  }
  const firstIn =
    openFrame !== null &&
    !scoped.some(
      (run) =>
        run.containerRunId === openFrame.containerRunId && run.iteration === openFrame.iteration,
    )
      ? openFrame
      : null
  const iteration = firstIn?.iteration ?? last.iteration
  // RFC-284 T21：口径=顶层行 + 这次重跑的同迭代，收编 nextRetryIndex（参数化）。
  const retryIndex = nextRetryIndex(scoped, { topLevelOnly: true, iteration })
  const preId = ulid()
  // RFC-127 借壳: resolve the borrowed node's agentName from the frozen snapshot (the SAME
  // source canReassign validated against). null = no borrow → the home runs its own agent.
  // RFC-223 (PR-3a): stamp the borrowed node's CANONICAL id too (rename/ABA-safe attribution).
  const agentOverrideName =
    borrowOverrideNodeId === null ? null : resolveNodeAgentName(definition, borrowOverrideNodeId)
  const agentOverrideId =
    borrowOverrideNodeId === null ? null : resolveNodeAgentId(definition, borrowOverrideNodeId)
  const input: HumanGateNodeRunMintRequest = {
    ...nodeRunMintIdentityForSlot(
      firstIn !== null
        ? { kind: 'node', nodeId: targetNodeId, frame: firstIn }
        : last.slot.kind === 'shard' || last.slot.kind === 'workgroup-host'
          ? { ...last.slot, shardKey: shardKey === undefined ? last.shardKey : shardKey }
          : last.slot,
      { kind: 'operation', cause: 'clarify-rerun', operationRef: `clarify-rerun:${preId}` },
    ),
    id: preId,
    taskId,
    nodeId: targetNodeId,
    status: 'pending',
    cause,
    retryIndex,
    iteration,
    ...(firstIn !== null
      ? { containerRunId: firstIn.containerRunId }
      : {
          inheritFrom: {
            reviewIteration: last.reviewIteration,
            shardKey: last.shardKey,
            parentNodeRunId: last.parentNodeRunId,
            containerRunId: last.containerRunId,
            checkpointInheritance: last.checkpointInheritance,
            continuationSlotKey: last.continuationSlotKey,
            lineageSlotPathJson: last.lineageSlotPathJson,
            operationGeneration: last.operationGeneration,
          },
        }),
    // RFC-172: overwrite shard_key only for a shard-scoped (member) mint; undefined inherits `last`.
    overrides: {
      identity: {
        startedAt: null,
        ...(shardKey !== undefined ? { shardKey } : {}),
      },
      config: {
        agentOverrideName,
        agentOverrideId,
      },
    },
  }
  return {
    nodeId: targetNodeId,
    preId,
    shardKey: shardKey ?? null,
    input,
  }
}
