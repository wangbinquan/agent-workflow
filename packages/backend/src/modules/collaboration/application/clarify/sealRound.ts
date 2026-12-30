// RFC-128 / RFC-349 — per-question answer seal use case. RFC-683 (RFC-294 S15 batch 5a): moved from HEAD da32c89e7's
// `infrastructure/clarify/seal.ts` (with the answer normalization `sealAnswersServerSide` from `clarify/service.ts`);
// the one transaction is the seal store's runner (`application/ports/clarifySeal.ts`), whose session members are HEAD's
// calls one by one. The callback below is HEAD's transaction body: it reads, decides and throws inside the transaction.
//
// This is the storage-layer vehicle the per-question answer endpoints (P2) and the
// centralized-answer pane (P4) build on. It seals a SUBSET of a clarify round's
// questions without minting any rerun (the defer/control channel; reruns are minted
// at dispatch, collaboration/application/questions/questionDispatch.ts). The ENTIRE sequence runs inside ONE
// DatabaseSession transaction (RFC-128 P2-1; RFC-359: one body, both engines): the round + its
// entries are re-read inside the transaction
// and every write commits atomically, so two overlapping seals on the same round cannot
// lose-update answers_json or land "all sealed but round still awaiting_human". For each
// call it:
//
//   1. seals the passed answers server-side (sealAnswersServerSide — option-label
//      forgery defense, unknown-question drop) and writes the changed
//      `clarify_answers` rows; answers stay the content SoT;
//   2. merges any per-question scope choice into the round's `question_scopes_json`
//      (scope is chosen when a cross question is answered — RFC-128 §4 / P2-3);
//   3. reconciles the round's task_questions entries (questioner/self always; a designer
//      entry per SEALED designer-scope question — RFC-128 P3 per-question gate, including
//      the just-sealed subset of THIS call, since the sealed_at stamp (4) runs after);
//   4. stamps `sealed_at` on the (question × role) entries sealed by THIS call;
//   5. flips the round → 'answered' ONLY when EVERY question is now sealed (T4); a
//      partial seal leaves the round 'awaiting_human' (partial is a pure derived state,
//      never a new DB status — protects RFC-126's failed→resume invariant).
//
// Golden-lock: sealing ALL of a virgin round's questions in one call reproduces the old
// whole-round seal byte-for-byte on the observable columns (answers_json content +
// status flip), since merge-into-empty == overwrite and all-sealed == flip.
//
// Re-sealing an already-sealed question is rejected (the quick channel + control
// channel share this per-question state — a question can be sealed exactly once) —
// EXCEPT the RFC-136 re-answer path: a sealed question whose every non-echo entry is
// still 待指派 (dispatched_at IS NULL AND staged_at IS NULL — e.g. moved back out of
// 待下发) may be RE-sealed, overwriting its answers_json value in place (用户拍板
// 直接覆盖；RFC-279 删除了从未实现的 reopen 持久状态。Any staged/dispatched entry
// keeps the 409.
import { ulid } from 'ulid'
import {
  ClarifyAnswerSchema,
  clarifyQuestionSetKey,
  cleanText,
  isClarifyAnswerConfirmed,
  isMindmapRound,
  withoutStaleClarifySkip,
  type ClarifyAnswer,
  type ClarifyDirective,
  type ClarifyQuestion,
  type TaskActorRole,
} from '@agent-workflow/shared'
import { committedEventGroupId, type CommittedEventRef } from '@/platform/events/committed/types'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import {
  classifyClarifyReseal,
  roundWaitsOnTheBoard,
  sealedClarifyQuestionIds,
  sealClarifyAnswers,
} from '../../domain/clarifyAnswers'
import { wgClarifyAskerKeyForRound } from '../../domain/workgroupClarifyAskerKey'
import type { ClarifySealStore } from '../ports/clarifySeal'
import type { ClarifySealDecisionParticipantInTx } from '../ports/clarifySealDecisionParticipant'

const log = createLogger('clarify')

export interface SealRoundQuestionsArgs {
  questionSetKey?: string
  wholeRound?: boolean
  /** The clarify round's intermediary node_run id (= clarify_rounds.intermediaryNodeRunId
   *  = task_questions.originNodeRunId). Locates the round to seal into. */
  originNodeRunId: string
  /** The answers to seal in THIS call (a subset of the round's questions, or all of
   *  them). Sealed + merged into the round's answers_json; only known question ids are
   *  honored (unknowns dropped, matching sealAnswersServerSide). */
  answers: ClarifyAnswer[]
  /** Audit-only setter id (RFC-099 — NEVER enters an agent prompt). Stamped on the
   *  sealed entries' sealed_by and, when the round flips, on the round's answered_by. */
  sealedBy?: string
  /** Durable relationship role captured with sealedBy in the same decision transaction. */
  sealedByRole?: TaskActorRole
  /** RFC-128 P2 (Codex P2-2) — round-level directive ('continue' | 'stop'), threaded from
   *  the answer body so the control channel matches the quick path's directive semantics:
   *  it is persisted to clarify_rounds.directive (+ the legacy session) and FEEDS the
   *  reconcile designer gate (a 'stop' round produces NO designer entries). When the round
   *  fully seals with 'stop' the canvas directive (RFC-123 nodeStopOverride) is also written in the
   *  same transaction. When omitted the
   *  round's existing directive is preserved, defaulting to 'continue' — NB this default is
   *  also what the §18 designer park requires (the scheduler's park read,
   *  taskDagCollaborationOperations.ts loadParkEntries, filters directive='continue'), so a
   *  full continue-seal correctly parks until board dispatch. */
  directive?: ClarifyDirective
  /** RFC-128 (用户 2026-07-01) — AUTO-STAGE: when true, stamp `staged_at` on THIS call's sealed
   *  entries INSIDE the seal tx, so a sealed question lands directly in 待下发 (staged) — ready for
   *  the board's "批量下发全下" (dispatchTaskQuestions = ALL staged) — instead of 待指派 (pending,
   *  which needs a manual 移入待下发). Opted in ONLY by the centralized-answer control channel
   *  (collaboration/inbound/http/clarifyRoutes.ts defer=true branch). NOT passed by autoDispatchClarifyRound
   *  (P5-D dispatches immediately — staging is unnecessary and could perturb its flow; a round that waits is the
   *  exception, see `stageIfItWaits`) nor the raw primitive, so a
   *  non-autoStage seal is BYTE-FOR-BYTE unchanged (golden-lock). Same target set + IS-NULL
   *  idempotency as the `sealed_at` stamp (step 4); `staged_by` mirrors `sealed_by` (RFC-099
   *  audit-only setter id — NEVER enters an agent prompt). Does NOT affect the park sources
   *  (loadUndispatched{Designer,SelfQuestioner}Targets key on round status / sealed_at, not
   *  staged_at) → RFC-076 定序 / P5 park behaviour unchanged. */
  autoStage?: boolean
  /** The quick channel: the round's entries go to 待下发 as well when the round waits on the board, because one of its
   *  questions was given to another node (`roundWaitsOnTheBoard`). Without it a person would have to move every card
   *  before the board offers to send them. A round that does not wait is sent at once and is not staged. */
  stageIfItWaits?: boolean
  /** RFC-136 (D7, Codex 实现门 P2 fold) — per-question re-answer DECLARATION: a sealed
   *  question may be RE-sealed (overwritten in place) ONLY when (a) its id is in this set
   *  AND (b) its every non-echo entry is still 待指派 (un-staged, un-dispatched). Only the
   *  centralized-answer control channel (collaboration/inbound/http/clarifyRoutes.ts defer=true) forwards the
   *  client's `resubmitQuestionIds` here — the declaration means the pane SHOWED the
   *  committed answer and the user edited it on purpose. A per-question set (not a route
   *  boolean) closes the cross-channel race: a pane submission landing inside a QUICK
   *  submit's seal→dispatch lock-B window sees the question sealed, but the pane user
   *  never declared it (they thought it fresh) → exactly-once 409 → no silent overwrite
   *  of the in-flight answer. The quick channel itself never passes this (its own
   *  double-submit stays 409 → no double-mint, rfc128-p5-bc §5.2.14 finding 1).
   *  Omitted/empty ⇒ pre-RFC-136 behaviour byte-for-byte. */
  allowResealFor?: readonly string[]
  /** RFC-333 T9 — purpose-specific in-transaction decision participant. The
   * quick channel supplies it so answer sealing and durable continuation
   * admission share one commit; the deferred control channel omits it. */
  decisionParticipant?: ClarifySealDecisionParticipantInTx
  /** RFC-341 compiled-E2E seam. Invoked in the seal primitive immediately after the seal
   * transaction commits, before this frame reaches any other await/yield or publishes post-commit
   * events. */
  afterCommit?: () => Promise<void>
  now?: () => number
}

export interface SealRoundQuestionsResult {
  /** Question ids FRESH-sealed by THIS call (after dropping unknowns + de-dup). RFC-136:
   *  re-sealed (re-answer) ids are NOT in here — see resealedQuestionIds. */
  sealedQuestionIds: string[]
  /** RFC-136 — question ids RE-sealed by this call (a previously-sealed 待指派 question
   *  whose answer was overwritten in place). Empty on a pure fresh seal (golden-lock). */
  resealedQuestionIds: string[]
  /** True when, after this call, EVERY question of the round is sealed → the round was
   *  flipped to 'answered'. False = partial seal (round stays 'awaiting_human'). */
  roundFullySealed: boolean
}

function parseQuestions(json: string): ClarifyQuestion[] {
  try {
    const v = JSON.parse(json)
    return Array.isArray(v) ? (v as ClarifyQuestion[]) : []
  } catch {
    return []
  }
}

/** RFC-128 §7/§10 — seal a subset of a clarify round's questions (control channel; no
 *  rerun mint). The whole sequence runs in ONE transaction (P2-1): the round + entries are
 *  re-read inside the transaction (no TOCTOU) and all writes commit atomically. RFC-359: the
 *  transaction is a `DatabaseSession` transaction — one body, both engines; PostgreSQL
 *  serializes seals on the clarify round while drafts hold it against transitions. Rejects
 *  cleanly when a guard throws. See the file header for the full contract. */
export async function sealRoundQuestions(
  store: ClarifySealStore,
  args: SealRoundQuestionsArgs,
): Promise<SealRoundQuestionsResult> {
  const ts = (args.now ?? Date.now)()
  const [roundIdentity] = await store.findRoundIdentity(args.originNodeRunId)
  const runSealTx = async () => {
    const committed = await store.transaction(async (session) => {
      // Quick decisions have no execution-owner context. L-1 therefore starts
      // at the task root, before the round and any node-run writes. The control
      // channel keeps only the round lock for independent question editing.
      if (args.decisionParticipant && roundIdentity) await session.lockTask(roundIdentity.taskId)
      if (roundIdentity) await session.lockRound(roundIdentity.id)
      // Re-read the round INSIDE the tx so a concurrent seal's committed answers/status are
      // observed (TOCTOU-free).
      const round = (await session.findRound(args.originNodeRunId))[0]
      if (round === undefined) {
        throw new NotFoundError(
          'clarify-round-not-found',
          `no clarify_round for origin node_run ${args.originNodeRunId}`,
        )
      }
      // RFC-126: a terminal/aborted round is not sealable (it produces no actionable
      // entries; sealing it would resurrect a dead round).
      if (round.status === 'canceled' || round.status === 'abandoned') {
        throw new ConflictError(
          'clarify-round-terminal',
          `clarify_round ${round.id} is '${round.status}'; cannot seal questions on it`,
        )
      }
      // RFC-202 T2 write-path guard: the read-path terminal filter and the
      // terminal sweep can both be raced or (hook failure) missed — the WRITE
      // must independently refuse to persist answers into a task that is
      // already done/canceled. Same-tx read keeps it TOCTOU-free. failed /
      // interrupted stay answerable (revivable, design §1).
      const owningTask = (await session.taskStatuses(round.taskId))[0]
      if (
        owningTask !== undefined &&
        (owningTask.status === 'done' || owningTask.status === 'canceled')
      ) {
        throw new ConflictError(
          'task-terminal',
          `task ${round.taskId} is '${owningTask.status}'; this clarify round is sealed and no longer accepts answers`,
        )
      }

      const questions = parseQuestions(round.questionsJson)
      // Both quick submission and centralized per-question sealing change the
      // branch context. Neither may race an active follow-up for this round.
      if (isMindmapRound(questions)) store.assertFollowupIdle(args.originNodeRunId)
      const questionIds = new Set(questions.map((q) => q.id))

      // Seal the passed answers (option-label forgery defense + unknown-question drop), then
      // keep only those that target a real question of this round.
      const sealedSubset = sealAnswersServerSide(questions, args.answers).filter((a) =>
        questionIds.has(a.questionId),
      )
      const sealingSet = new Set(sealedSubset.map((a) => a.questionId))
      if (sealingSet.size === 0) {
        throw new ValidationError(
          'clarify-seal-empty',
          'no sealable answers (the subset references no known question of this round)',
        )
      }

      // Which questions are ALREADY sealed: the whole round answered (all) OR an entry with
      // a sealed_at marker. Read inside the tx so the check + the stamp below are atomic
      // (no double-seal race). RFC-136 — per-question triage instead of a blanket reject:
      //   fresh    not sealed yet → the unchanged exactly-once path (golden-lock);
      //   reseal   sealed, and EVERY non-echo entry of the (origin, question) is still
      //            待指派 (dispatched_at IS NULL AND staged_at IS NULL — e.g. moved back
      //            out of 待下发) → overwrite the answer in place (用户拍板 直接覆盖);
      //   rejected everything else (staged / dispatched / no visible entry) → 409, the
      //            pre-RFC-136 behaviour. echo entries (RFC-134, born-dispatched) neither
      //            veto nor get re-stamped: the receipt card reads the injection face, not
      //            the seal face.
      const existingEntries = await session.listEntryStates(args.originNodeRunId)
      const alreadySealed = sealedClarifyQuestionIds(questions, round.status, existingEntries)
      if (isMindmapRound(questions) && args.wholeRound) {
        if (args.questionSetKey !== clarifyQuestionSetKey(questions)) {
          throw new ConflictError(
            'clarify-question-set-changed',
            'Questions changed. Refresh and review the new questions before submitting.',
          )
        }
        const provided = new Map(args.answers.map((answer) => [answer.questionId, answer]))
        for (const question of questions) {
          if (
            !alreadySealed.has(question.id) &&
            !isClarifyAnswerConfirmed(question, provided.get(question.id))
          ) {
            throw new ConflictError(
              'clarify-confirmation-required',
              `Review and confirm question ${question.id} before submitting.`,
            )
          }
        }
      }
      const classification = classifyClarifyReseal(
        sealingSet,
        alreadySealed,
        existingEntries,
        args.allowResealFor,
      )
      if (classification.rejected !== null) {
        throw new ConflictError(
          'clarify-question-already-sealed',
          `question '${classification.rejected}' is already sealed; only a 待指派 (pending, un-staged, un-dispatched) question explicitly declared for re-answer can be overwritten`,
        )
      }
      const resealSet = classification.resealed
      const freshSet = classification.fresh
      const transition = sealClarifyAnswers({
        state: (await session.readAnswerProjection(round)).state,
        questions,
        status: round.status,
        alreadySealed,
        incoming: sealedSubset,
        directive: round.directive,
        requestedDirective: args.directive,
        sealedBy: args.sealedBy,
        sealedByRole: args.sealedByRole,
        now: ts,
      })
      const { fullySealed, flipNow, directive: effectiveDirective } = transition

      // RFC-132 PR-B (universal deferred model, §6) — the RFC-128 P5-0 stranding guard is REMOVED.
      // It rejected a self/questioner FULL seal on a NON-deferred task (no park/dispatch release path
      // → the quick channel's continuation would strand). Under the universal deferred model EVERY
      // task has the self/questioner park source (loadUndispatchedParkTargets) + control-channel
      // dispatch release path, so a full seal parks (never strands) for all tasks — the guard is
      // lifted universally. The former opt-in guard arg (a no-op after the lift) was deleted in
      // the flag audit W0 (design/flag-audit-2026-07-07.md §3); the `deferredQuestionDispatch`
      // flag is no longer read here.

      await session.writeSeal(round.id, transition)

      // RFC-217 T8（真 T17）—— 双写退役：clarify_rounds 即唯一数据源。

      // RFC-128 P2 (Codex P1) — on FULL seal, close the intermediary clarify/cross-clarify
      // node_run (awaiting_human → done) ATOMICALLY with the round flip (same transaction).
      // Without this the answered round's clarify node_run stays awaiting_human and
      // deriveFrontier buckets it into awaitingHuman FOREVER: loadOpenClarify keys off the
      // SESSION status (already flipped to answered here), but the node_run's own
      // awaiting_human status is an INDEPENDENT park signal (task-execution/engine/scope/dagFrontier.ts
      // deriveFrontier) — so the deferred round parks permanently, unresolvable even by a later board dispatch of
      // the staged designer questions. DEFER semantics are kept: NO rerun is minted and NO
      // resumeTask runs — the designer reruns fire later via board dispatch (P3 借壳), held
      // meanwhile by the §18 designer park (directive='continue' written above). The CAS on
      // status='awaiting_human' makes it a safe no-op if the node already left that state.
      // (RFC-136: flipNow — an answered round's node_run is already closed; the CAS would
      // no-op anyway, the gate just keeps the re-answer path free of flip side effects.)
      if (flipNow) {
        await session.completeClarifyRun(args.originNodeRunId, ts)
      }

      // (3) Reconcile against the EFFECTIVE round (status reflects the writes above). RFC-162:
      // reconcile emits only the ONE asker (self/questioner) entry per question — no designer
      // gate, no seal/scope/directive inputs. The questioner/self rows are unconditional; their
      // `sealed_at` is stamped in step (4) below. Done on the SAME tx (transactions don't nest).
      await session.reconcileRoundEntries({
        ...round,
        status: fullySealed ? 'answered' : round.status,
        // RFC-136: keep the committed answeredAt on a re-answer (flipNow only).
        answeredAt: flipNow ? ts : round.answeredAt,
      })

      // (4) Stamp sealed_at on the (question × role) entries sealed by THIS call that are
      // not yet stamped. Idempotent via IS NULL. (Designer entries created above for a
      // fully-sealed round derive `sealed` from round.status — no backfill needed.)
      await session.stampSealed({
        originNodeRunId: args.originNodeRunId,
        questionIds: [...sealingSet],
        setBy: args.sealedBy ?? null,
        now: ts,
      })

      // (4a) RFC-136 — RE-seal stamp: a re-answered question's entries get their
      // sealed_at/sealed_by moved to THIS call (unconditional — they are already stamped, the
      // IS-NULL write above skips them). (RFC-162: the echo exemption is gone — echo deleted.)
      if (resealSet.size > 0) {
        await session.stampResealed({
          originNodeRunId: args.originNodeRunId,
          questionIds: [...resealSet],
          setBy: args.sealedBy ?? null,
          now: ts,
        })
      }

      // (4b) RFC-128 (用户 2026-07-01) — AUTO-STAGE: opt-in (centralized-answer control channel).
      // Stamp `staged_at` on THIS call's sealed entries in the SAME tx so a sealed question lands
      // directly in 待下发 (staged) — pickup-ready for the board's "批量下发全下" — instead of 待指派
      // (pending, which needs a manual 移入待下发). Target set + IS-NULL idempotency MIRROR (4)'s
      // sealed_at stamp. staged_by mirrors sealed_by (RFC-099 audit-only). The quick channel does the
      // same for a round that waits on the board (stageIfItWaits). Otherwise NOT set → golden-lock:
      // autoDispatch / raw-primitive seals are byte-for-byte unchanged, and the park sources are
      // unaffected (they key on round status / sealed_at).
      // RFC-136 (D4): reseal ids are in sealingSet too — the reseal guard proved staged_at IS NULL
      // on every non-echo entry, so a re-answered question auto-stages back into 待下发 exactly
      // like a fresh answer (改完即待发); echo rows keep their stamp via the IS-NULL guard.
      const unsent = existingEntries.filter((entry) => entry.dispatchedAt === null)
      const waits = roundWaitsOnTheBoard(
        // What is sealed only now was not sent either; its entry may be as new as that.
        [...unsent.filter((entry) => entry.roleKind !== 'designer'), ...sealedSubset],
        unsent.filter((entry) => entry.roleKind === 'designer'),
      )
      if (args.autoStage === true || (args.stageIfItWaits === true && waits)) {
        await session.stampStaged({
          originNodeRunId: args.originNodeRunId,
          questionIds: [...sealingSet],
          setBy: args.sealedBy ?? null,
          now: ts,
        })
      }

      // RFC-341 — stop is part of the committed decision fact, not an async
      // post-commit side effect that can be lost at the commit-before-wake edge.
      if (flipNow && effectiveDirective === 'stop' && round.askingNodeId) {
        await session.setDirective(
          round.taskId,
          round.askingNodeId,
          'stop',
          args.sealedBy ?? 'local',
          wgClarifyAskerKeyForRound(round.askingNodeId, round.askingShardKey ?? null),
          ts,
        )
      }

      const eventRefs: CommittedEventRef[] = []
      if (flipNow && args.decisionParticipant === undefined) {
        const operationRef = `clarify-seal:${round.id}:${ulid(ts)}`
        const eventGroupId = committedEventGroupId('collaboration', operationRef)
        const taskEventRef = await session.appendNodeStatusEvent({
          taskId: round.taskId,
          reason: 'human-gate',
          nodeChanges: [
            {
              nodeRunId: args.originNodeRunId,
              nodeId: round.intermediaryNodeId,
              status: 'done',
              cause: 'clarify-deferred-answer',
            },
          ],
          occurredAt: ts,
          identity: {
            operationRef,
            eventGroupId,
            eventGroupOrdinal: 0,
            correlationRef: `human-gate-node-run:${args.originNodeRunId}`,
          },
        })
        if (taskEventRef !== null) eventRefs.push(taskEventRef)
        const collaborationEventRef = await session.appendDecisionEvent({
          family: 'clarify',
          gate: {
            taskId: round.taskId,
            nodeRunId: args.originNodeRunId,
            gateKind: 'clarify',
            gateId: `clarify:${args.originNodeRunId}`,
            roundId: round.id,
          },
          decision: { gateKind: 'clarify', kind: effectiveDirective },
          gateStatus: 'deferred',
          continuationRef: null,
          occurredAt: ts,
          identity: {
            operationRef,
            eventGroupId,
            eventGroupOrdinal: 1,
            correlationRef: `human-gate-node-run:${args.originNodeRunId}`,
          },
        })
        if (collaborationEventRef !== null) eventRefs.push(collaborationEventRef)
      }

      await session.acceptDecision(args.decisionParticipant, {
        taskId: round.taskId,
        roundId: round.id,
        originNodeRunId: args.originNodeRunId,
        roundKind: round.kind,
        directive: effectiveDirective,
        sealedQuestionIds: [...freshSet],
        roundFullySealed: fullySealed,
        now: ts,
      })

      return {
        // RFC-136: fresh-only — reseal ids are reported separately (quick-path consumers
        // like autoDispatch count fresh seals; a reseal never happens on their virgin rounds).
        sealedQuestionIds: [...freshSet],
        resealedQuestionIds: [...resealSet],
        roundFullySealed: fullySealed,
        eventRefs,
      }
    })
    // RFC-341: this call must be the first operation after the transaction commits.
    // The compiled E2E callback writes its marker synchronously and then freezes the whole thread,
    // so neither the continuous event dispatcher nor the continuation worker can claim the durable
    // intent before the harness SIGKILLs the daemon (a promise that only parked this request let the
    // worker wake the task first; see humanGateDecisionE2eBarrier.ts). Production builds return from
    // the seam at once.
    await args.afterCommit?.()
    return committed
  }
  const txResult = await runSealTx()

  await store.publishAfterCommit(txResult.eventRefs)
  return {
    sealedQuestionIds: txResult.sealedQuestionIds,
    resealedQuestionIds: txResult.resealedQuestionIds,
    roundFullySealed: txResult.roundFullySealed,
  }
}

// ---------------------------------------------------------------------------
// Answer sealing (shared by self quick path, seal path, dispatch path).
// ---------------------------------------------------------------------------

/**
 * Rebuild selectedOptionLabels from selectedOptionIndices + question.options.
 * Clients post both fields; only the indices are trusted. This defends
 * against clients trying to inject custom labels (e.g. for prompt injection
 * attacks) when the underlying question never offered that string.
 *
 * Additionally drops indices that point outside the question's options
 * array and drops answers whose questionId is unknown to the round
 * (silently — the agent's next-round prompt will simply not see them).
 *
 * RFC-128 §1/§7: this is a pure SUBSET sealer — it validates+normalises exactly the
 * answers passed in (whether the whole round or a single question) and returns them;
 * per-question merging into the round's `answers_json` is the caller's job (via
 * mergeSealedAnswers). A non-array payload throws `clarify-answers-not-array`
 * (runtime guard, kept). An EMPTY array is a no-op that returns `[]` (NOT an error —
 * the loop simply doesn't run); this is locked by rfc128-p0-whole-round-seal-net.
 */
export function sealAnswersServerSide(
  questions: ClarifyQuestion[],
  answers: ClarifyAnswer[],
): ClarifyAnswer[] {
  if (!Array.isArray(answers)) {
    throw new ValidationError('clarify-answers-not-array', 'answers payload must be an array')
  }
  const byId = new Map(questions.map((q) => [q.id, q]))
  const sealed: ClarifyAnswer[] = []
  for (const ans of answers) {
    const parsed = ClarifyAnswerSchema.safeParse(ans)
    if (!parsed.success) {
      throw new ValidationError(
        'clarify-answer-malformed',
        `answer for question '${ans?.questionId}': ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      )
    }
    const a = parsed.data
    const q = byId.get(a.questionId)
    if (q === undefined) {
      // Unknown question id — defensive drop. We don't throw because a
      // future migration that adds id renames shouldn't break old drafts.
      log.warn('clarify answer references unknown question id', { questionId: a.questionId })
      continue
    }
    const indices = a.selectedOptionIndices.filter((i) => i >= 0 && i < q.options.length)
    // An old question can hold characters that a text column refuses; the answer does not carry them on.
    const labels = indices
      .map((i) => cleanText(q.options[i]?.label ?? ''))
      .filter((s) => s.length > 0)
    // RFC-490 design §2.2: whole-round submit, per-question seal and re-answer all seal
    // through here. An answer that carries a real choice next to a skip status is sealed
    // as that choice; it is judged on the indices that survived the range filter above.
    sealed.push(
      withoutStaleClarifySkip({
        questionId: a.questionId,
        selectedOptionIndices: indices,
        selectedOptionLabels: labels,
        customText: a.customText,
        ...(a.decision ? { decision: a.decision } : {}),
        ...(a.confirmedBasis ? { confirmedBasis: a.confirmedBasis } : {}),
      }),
    )
  }
  return sealed
}
