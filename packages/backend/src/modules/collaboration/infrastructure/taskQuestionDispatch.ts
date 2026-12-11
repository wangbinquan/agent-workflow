import { nextRetryIndex } from '@/modules/task-execution/public/queries'
import type { HumanGateNodeRunMintRequest } from '@/modules/task-execution/public/participants'
import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
import {
  canonicalHumanGateRequestHash,
  canonicalHumanGateValueJson,
  deriveHumanGateCompatibilityKey,
} from '@/modules/collaboration/domain/canonicalGateRequest'
import {
  decodeQuestionDispatchManifest,
  decodeQuestionDispatchReceipt,
  encodeQuestionDispatchManifest,
  encodeQuestionDispatchReceipt,
  type QuestionDispatchManifest,
  type QuestionDispatchReceiptEnvelope,
} from '@/modules/collaboration/domain/questionDispatchDecision'
import { gateDecisionReceipt } from '@/modules/collaboration/domain/gateReceipt'
import {
  createRunHistorySnapshot,
  type NodeRunDispatchFacts,
  isTurnEngineTaskSubject,
  taskSubjectFromDefinition,
} from '@/modules/task-execution/public/queries'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { HumanGateTaskLockPort } from '../composition/required-ports'
// RFC-120 / RFC-349 SQLite §18 — one-click batch-dispatch of deferred designer
// questions via UPSTREAM-FRONTIER mint + per-node queue (NOT the old mint-all-upfront).
//
// A deferred-dispatch task (tasks.deferred_question_dispatch) records a designer-scoped
// cross-clarify answer WITHOUT triggering the designer rerun (crossClarify
// .submitCrossClarifyAnswers → 'designer-deferred'); the round's designer task_questions
// rows are created undispatched (dispatched_at NULL) and the scheduler frontier parks the
// task awaiting_human (the scheduler's park read, taskDagCollaborationOperations.ts
// loadUndispatchedParkTargets, keyed on dispatched_at). dispatchTaskQuestions is the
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
// The dispatched_at stamp + the frontier mints commit TOGETHER in one dbTxSync (a crash
// between would either strand a released-but-un-minted frontier node — its draft is fresh
// so it never re-runs — or orphan a pending rerun while the gate still parks it; a
// concurrent dispatcher's SELECT-still-NULL guard sees a short group, throws, and rolls
// the whole tx back: no stamp, no mint, no orphan). Per-target consumption / C1 graph
// exclusion / dispatch-time trigger_run_id binding are GONE — the per-node queue model
// (buildExternalFeedbackContext / markClarifyRoundsConsumedBy) replaces them.

import { humanGateNodeProjectionFence } from '@/modules/task-execution/public/participants'

import { isClarifyQuestionSealed } from '../domain/clarifyAnswers'

import { nodeRunMintIdentityForSlot } from '@/modules/task-execution/public/types'

import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { first } from '@/platform/persistence/queryHelpers'
import { and, desc, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm'
import { ulid } from 'ulid'

import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
// RFC-311 (audit L2-5) — this file's per-task run fetches never consume the
// heavy columns (prompt_text, iso/inventory/startup JSON, pre-snapshots…), but
// two of them run INSIDE the dispatch write transaction, so the big-TEXT
// decode extended write-lock hold time. All four share this light projection;
// the compiler flags any future consumer of a column missing here.
type DispatchRunRow = NodeRunDispatchFacts
import {
  type CauseClass,
  causeClassForEntry,
  isDispatchedEntryConsumed,
} from '../application/clarify/rerunLedger'
import { evaluateDesignerRerunReadiness } from '../application/clarify/designerReadiness'
import { createClarifyRoundReads } from './clarify/roundStore'
// RFC-688: the task admission rule is collaboration's domain; `taskNodeHasRun` is the question board's (application),
// called with the board's read port built on this handle.
import {
  assertTaskAcceptsQuestions,
  QUESTION_DISPATCH_CLOSED_TASK_STATUSES,
} from '../domain/taskQuestionAdmission'
import { taskNodeHasRun } from '../application/questions/taskQuestionBoard'
import { createTaskQuestionBoardReads } from './questions/taskQuestionBoardStore'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { sha256Hex } from '@/platform/contracts/hash'
import { createLogger } from '@/platform/logging/logger'
import { TASK_QUESTION_CONFLICT } from '../domain/taskQuestionConflicts'
import type { CanonicalHumanGateRequest } from '@/modules/collaboration/domain/canonicalGateRequest'
import type { GateDecisionReceipt } from '../domain/gateReceipt'

import {
  appendHumanGateDecisionCommittedEvent,
  appendQuestionDispatchCommittedEvent,
} from './collaborationCommittedEvents'
import {
  DatabaseHumanGateOperationJournal,
  type HumanGateOperationJournal,
} from './humanGateOperationJournal'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import { waitAtHumanGateDecisionCommitBarrier } from './humanGateDecisionE2eBarrier'
import { committedEventGroupId, type CommittedEventRef } from '@/platform/events/committed/types'
import {
  isClarifyChannelEdge,
  type RunLineageView,
  type TaskActorRole,
  type WorkflowDefinition,
  WORKGROUP_TURN_LEADER_NODE_ID as WG_LEADER_NODE_ID,
  WORKGROUP_TURN_MEMBER_NODE_ID as WG_MEMBER_NODE_ID,
} from '@agent-workflow/shared'
import { runIdsWithOutput } from './nodeRunOutputPresence'

const log = createLogger('task-questions.dispatch')

/** Audit-only actor identity. NEVER enters a prompt (RFC-099 prompt-isolation). */
export interface DispatchTaskQuestionsActor {
  userId: string
  role: TaskActorRole
}

export interface DispatchedRerun {
  /** Frontier handler node the rerun was minted for. */
  targetNodeId: string
  /** The freshly minted handler rerun (cause 'cross-clarify-answer', pending). */
  nodeRunId: string
  /** dispatched entry ids whose effective handler is this frontier node. */
  entryIds: string[]
}

export interface DispatchTaskQuestionsResult {
  /** The frontier reruns minted this call (downstream affected nodes are NOT here — the
   *  scheduler cascade mints them against the frontier's fresh output). */
  reruns: DispatchedRerun[]
  /** EVERY entry stamped dispatched_at this call (frontier + cascade handler nodes). */
  dispatchedEntryIds: string[]
  /** RFC-128 P5-BC (R2-3 auto-split, §5.2.13): entries NOT dispatched this batch because their
   *  home is serializing a different cause class first (a sealed designer + sealed self on the
   *  same node). They stay STAGED — the next "批量下发" dispatches them once the first batch's
   *  rerun is done+output (the in-flight gate releases it). Empty in the common single-cause
   *  case (golden-lock). */
  deferred: Array<{ entryId: string; homeNodeId: string; reason: string }>
}

/** RFC-341 — lets a post-decision dispatch join the immutable decision event group. */
export interface DispatchTaskQuestionsCommittedEventIdentity {
  readonly operationRef: string
  readonly eventGroupOrdinal: number
}

export interface DispatchTaskQuestionsDecisionArgs {
  readonly expectedTaskRevision?: number
  readonly expectedGateRevision?: number
  readonly idempotencyKey?: string
}

export interface DispatchTaskQuestionsDecisionResult extends DispatchTaskQuestionsResult {
  readonly taskId: string
  readonly receipt: GateDecisionReceipt
  /** Composition-only wake hand-off; REST/MCP receive only the business receipt. */
  readonly continuationRef: string | null
}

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

type TaskQuestionRow = PersistenceTables['taskQuestions']['$inferSelect']

const EMPTY_RESULT: DispatchTaskQuestionsResult = {
  reruns: [],
  dispatchedEntryIds: [],
  deferred: [],
}

function questionDispatchPayload(entryIds: readonly string[]) {
  return {
    kind: 'question-dispatch' as const,
    entryIds: [...new Set(entryIds)].sort(),
  }
}

function decisionResultFromEnvelope(
  envelope: QuestionDispatchReceiptEnvelope,
  replayed: boolean,
): DispatchTaskQuestionsDecisionResult {
  return {
    taskId: envelope.result.taskId,
    receipt: gateDecisionReceipt({ ...envelope.decision, replayed }),
    continuationRef: envelope.result.continuationRef,
    reruns: envelope.result.reruns.map((rerun) => ({
      ...rerun,
      entryIds: [...rerun.entryIds],
    })),
    dispatchedEntryIds: [...envelope.result.dispatchedEntryIds],
    deferred: envelope.result.deferred.map((entry) => ({ ...entry })),
  }
}

async function replayCommittedQuestionDispatch(input: {
  db: PersistenceDb
  taskId: string
  entryIds: readonly string[]
  actor: DispatchTaskQuestionsActor
  decision: DispatchTaskQuestionsDecisionArgs
}): Promise<DispatchTaskQuestionsDecisionResult | null> {
  const gateRef = `questions:${input.taskId}`
  const payload = questionDispatchPayload(input.entryIds)
  const { collaborationGateOperations } = tablesOf(input.db)
  const rows = await input.db
    .select()
    .from(collaborationGateOperations)
    .where(
      and(
        eq(collaborationGateOperations.taskId, input.taskId),
        eq(collaborationGateOperations.gateKind, 'questions'),
        eq(collaborationGateOperations.gateRef, gateRef),
        eq(collaborationGateOperations.operationKind, 'decide'),
      ),
    )
    .orderBy(desc(collaborationGateOperations.createdAt))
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

async function ensureLegacyQuestionGateRevisionTx(input: {
  tx: PersistenceTx
  operations: HumanGateOperationJournal
  taskId: string
  expectedTaskRevision: number
  gateRef: string
  now: number
}): Promise<number> {
  const current = await input.operations.latestGateRevisionTx({
    tx: input.tx,
    gateKind: 'questions',
    gateRef: input.gateRef,
  })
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
  const begun = await input.operations.beginTx({
    tx: input.tx,
    operationId: ulid(input.now),
    request,
    idempotencyKey: `legacy:${input.gateRef}:1`,
    now: input.now,
  })
  await input.operations.commitTx({
    tx: input.tx,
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
  await input.operations.completeTx({
    tx: input.tx,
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

function parseDefinition(snapshot: string): WorkflowDefinition | null {
  try {
    return JSON.parse(snapshot) as WorkflowDefinition
  } catch {
    return null
  }
}

/** The handler that actually runs this entry: the override target if reassigned, else
 *  the graph designer (default). */
function effectiveTarget(e: TaskQuestionRow): string | null {
  return e.overrideTargetNodeId ?? e.defaultTargetNodeId
}

// RFC-127 借壳: the "home" node a borrowed designer rerun is MINTED on (run.node_id).
// A clarify-designer keeps the GRAPH designer (default) — an override only swaps the
// brain, not the run's node; manual (no default) falls back to its override (its own
// node). This翻转s the old `override ?? default` so override no longer moves the home.
function homeTarget(e: TaskQuestionRow): string | null {
  return e.defaultTargetNodeId ?? e.overrideTargetNodeId
}

// RFC-128 P5-BC (§5.2.12 F3) — the rerun-cause class an entry's dispatch mints, derived from its
// 承接 role. CauseClass + causeClassForEntry + the immediate-ledger oracle live in
// ../application/clarify/rerunLedger (RFC-133 moved causeClassForEntry there so the queued-entry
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
  db: PersistenceDb,
  requested: TaskQuestionRow[],
): Promise<void> {
  const clarifyEntries = requested.filter((e) => e.sourceKind !== 'manual')
  const unsealed = clarifyEntries.filter((e) => !isClarifyQuestionSealed(undefined, e.sealedAt))
  if (unsealed.length === 0) return
  // The remaining (sealed_at NULL) entries may still be on a fully-answered round (full seal
  // backfills no per-entry sealed_at). Resolve those rounds; only entries on a non-answered
  // round are genuinely unsealed.
  const originIds = Array.from(new Set(unsealed.map((e) => e.originNodeRunId)))
  const { clarifyRounds } = tablesOf(db)
  const rounds = await db
    .select({
      origin: clarifyRounds.intermediaryNodeRunId,
      status: clarifyRounds.status,
    })
    .from(clarifyRounds)
    .where(inArray(clarifyRounds.intermediaryNodeRunId, originIds))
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
 * RFC-172 (route 2, S0) — resolve each entry's fan-out SHARD.
 *
 * A clarify entry's shard is its origin round's `asking_shard_key`
 * (`origin_node_run_id → clarify_rounds.intermediary_node_run_id → asking_shard_key`). The
 * workgroup member self-round records `asking_shard_key = assignment id` per shard (one independent
 * clarify node_run per shard), so this losslessly separates concurrent members on the shared
 * `__wg_member__` node. Every OTHER path resolves to `null` — 普通 agent-single self
 * (`asking_shard_key` NULL), cross-clarify (always NULL), manual §15 (no round) — so a `(home,
 * null)` composite key collapses BYTE-FOR-BYTE to today's home-only keying (golden-lock). One
 * batched `IN(...)` query for all clarify origins.
 *
 * Returns entry.id → shardKey|null.
 */
/** Non-manual entries' distinct clarify-round origins (the join key → asking_shard_key). */
function entryOriginIds(entries: TaskQuestionRow[]): string[] {
  return Array.from(
    new Set(entries.filter((e) => e.sourceKind !== 'manual').map((e) => e.originNodeRunId)),
  )
}

/** Pure: entry → shard, given the per-origin shard map. Manual entries carry no clarify round →
 *  null (RFC-172 §15). Shared by the async + sync resolvers so both define shard identically. */
function mapEntryShards(
  entries: TaskQuestionRow[],
  shardByOrigin: ReadonlyMap<string, string | null>,
): Map<string, string | null> {
  const byEntry = new Map<string, string | null>()
  for (const e of entries) {
    byEntry.set(
      e.id,
      e.sourceKind === 'manual' ? null : (shardByOrigin.get(e.originNodeRunId) ?? null),
    )
  }
  return byEntry
}

export async function resolveEntryShardKeys(
  db: PersistenceDb,
  entries: TaskQuestionRow[],
): Promise<Map<string, string | null>> {
  const originIds = entryOriginIds(entries)
  const shardByOrigin = new Map<string, string | null>()
  if (originIds.length > 0) {
    const { clarifyRounds } = tablesOf(db)
    const rounds = await db
      .select({
        origin: clarifyRounds.intermediaryNodeRunId,
        askingShardKey: clarifyRounds.askingShardKey,
      })
      .from(clarifyRounds)
      .where(inArray(clarifyRounds.intermediaryNodeRunId, originIds))
    for (const r of rounds) shardByOrigin.set(r.origin, r.askingShardKey)
  }
  return mapEntryShards(entries, shardByOrigin)
}

// RFC-147: the private fourth variant was byte-equivalent to the shared
// side-respecting classifier `isClarifyChannelEdge` — replaced. Semantics
// note kept: dropping channel edges UNIFORMLY (no target-kind nuance) is
// exact for AGENT ancestry — two agent handler nodes are never connected
// through a cross-clarify node (both hops are channel edges), so the
// nuanced keep of questioner→cross that dispatch gating needs never
// affects agent-to-agent reachability here.

/** Does `node` have ANY node in `affected` as a transitive dataflow ancestor? */
function hasAffectedAncestor(
  node: string,
  upstreams: Map<string, string[]>,
  affected: ReadonlySet<string>,
  seen: Set<string> = new Set(),
): boolean {
  for (const up of upstreams.get(node) ?? []) {
    if (seen.has(up)) continue
    seen.add(up)
    if (affected.has(up)) return true
    if (hasAffectedAncestor(up, upstreams, affected, seen)) return true
  }
  return false
}

/** RFC-120 §18 — the UPSTREAM FRONTIER of `affected`: the affected nodes with NO affected
 *  node as a transitive dataflow ancestor. Only these get minted; the scheduler cascade
 *  re-dispatches the rest against the frontier's fresh output. */
function computeUpstreamFrontier(
  definition: WorkflowDefinition,
  affected: ReadonlySet<string>,
): Set<string> {
  const upstreams = new Map<string, string[]>()
  for (const e of definition.edges ?? []) {
    if (isClarifyChannelEdge(e)) continue
    const list = upstreams.get(e.target.nodeId) ?? []
    if (!list.includes(e.source.nodeId)) list.push(e.source.nodeId)
    upstreams.set(e.target.nodeId, list)
  }
  const frontier = new Set<string>()
  for (const n of affected) {
    if (!hasAffectedAncestor(n, upstreams, affected)) frontier.add(n)
  }
  return frontier
}

/**
 * Batch-dispatch the deferred designer task_questions in `entryIds`: stamp them
 * dispatched_at, mint the upstream-frontier handler reruns, leave the rest to the
 * scheduler cascade. Resume is the caller's job.
 */
export async function dispatchTaskQuestions(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  entryIds: string[],
  actor: DispatchTaskQuestionsActor,
  committedEventIdentity?: DispatchTaskQuestionsCommittedEventIdentity,
): Promise<DispatchTaskQuestionsResult> {
  if (entryIds.length === 0) return EMPTY_RESULT
  // RFC-140 W2 (Codex design-gate rounds 3-4): the QUESTION-WRITE lock (B) is acquired HERE —
  // around the WHOLE read→plan→stamp pipeline — not just the stamp+mint tx. The auto-dispatch
  // deferred marker is stamped from the pre-tx `deferredEntries` plan; with the lock only on the
  // tx, a stage/unstage could interleave between the plan read and the stamp and resurrect a
  // withdrawn dispatch intent (a millisecond-timestamp CAS was rejected as the guard — same-ms
  // unstage+re-stage collides). Lock discipline: callers MUST NOT hold lock B when calling this
  // (the semaphore is non-reentrant); stageTaskQuestion takes the same lock (RFC-140).
  const permits = taskExecutionParticipants.executionPermits
  return await permits
    .getTaskQuestionWriteSem(taskId)
    .run(() =>
      dispatchTaskQuestionsLocked(
        db,
        taskExecutionParticipants,
        taskId,
        entryIds,
        actor,
        undefined,
        committedEventIdentity,
      ),
    )
}

/** RFC-333 T9 — route/MCP decision entry. Domain stamping, rerun minting,
 * lifecycle release, one canonical continuation, and the replay receipt share
 * the same transaction. The returned continuation ref is composition-only. */
export async function dispatchTaskQuestionsWithDecision(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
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
  const replay = await replayCommittedQuestionDispatch({ db, taskId, entryIds, actor, decision })
  if (replay !== null) return replay

  const capture: PreparedQuestionDispatchDecision['capture'] = {}
  await taskExecutionParticipants.executionPermits.getTaskQuestionWriteSem(taskId).run(() =>
    dispatchTaskQuestionsLocked(db, taskExecutionParticipants, taskId, entryIds, actor, {
      args: decision,
      capture,
      taskLock,
      historyRestrictions: options?.historyRestrictions,
    }),
  )
  if (capture.envelope === undefined) {
    throw new ConflictError(
      'question-dispatch-conflict',
      `task question dispatch for task ${taskId} did not commit a durable decision`,
    )
  }
  return decisionResultFromEnvelope(capture.envelope, false)
}

/** RFC-140 W2 (Codex impl-gate P1) — the auto-redispatch entry: SELECT the auto-split-deferred
 *  set (marker + undispatched + still staged) and dispatch it in ONE lock-B holding. The tick's
 *  select and the dispatch MUST share the lock: a pre-selected id list handed to the public
 *  dispatchTaskQuestions would race a concurrent unstage — the withdrawn entry's marker/staged
 *  are cleared, but dispatch filters on neither, so the stale id would still dispatch withdrawn
 *  work. Returns EMPTY_RESULT when nothing is queued. */
export async function dispatchDeferredTaskQuestions(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  actor: DispatchTaskQuestionsActor,
  opts?: {
    /** Codex impl-gate round-2 P2 — when the dispatch fails with a ConflictError whose code
     *  this predicate accepts, clear the markers of THIS attempt's selected ids INSIDE the same
     *  lock-B holding (then rethrow). Clearing after the lock is released races a queued user
     *  dispatch that stamps FRESH markers — a task-wide post-hoc clear would wipe those too. */
    clearMarkersOn?: (conflictCode: string) => boolean
  },
): Promise<DispatchTaskQuestionsResult> {
  const permits = taskExecutionParticipants.executionPermits
  return await permits.getTaskQuestionWriteSem(taskId).run(async () => {
    const { taskQuestions } = tablesOf(db)
    const deferred = await db
      .select({ id: taskQuestions.id })
      .from(taskQuestions)
      .where(
        and(
          eq(taskQuestions.taskId, taskId),
          isNotNull(taskQuestions.autoDispatchDeferredAt),
          isNull(taskQuestions.dispatchedAt),
          isNotNull(taskQuestions.stagedAt),
        ),
      )
    if (deferred.length === 0) return EMPTY_RESULT
    const ids = deferred.map((d) => d.id)
    try {
      return await dispatchTaskQuestionsLocked(db, taskExecutionParticipants, taskId, ids, actor)
    } catch (err) {
      if (
        err instanceof ConflictError &&
        opts?.clearMarkersOn !== undefined &&
        opts.clearMarkersOn(err.code)
      ) {
        await db
          .update(taskQuestions)
          .set({ autoDispatchDeferredAt: null, updatedAt: Date.now() })
          .where(and(inArray(taskQuestions.id, ids), isNull(taskQuestions.dispatchedAt)))
      }
      throw err
    }
  })
}

/** RFC-217 T9 (§8.3 拆函数) — steps 3–4b: group the requested entries by
 *  (effective target, rerun-cause class) and AUTO-SPLIT mixed-cause homes
 *  (aging fairness, R3-2). Pure — no IO. Returns the batch to dispatch now,
 *  the deferred remainder, and the per-target grouping (empty ⇒ nothing to do). */
function selectDispatchBatch(requested: TaskQuestionRow[]): {
  dispatchEntries: TaskQuestionRow[]
  deferredEntries: Array<{ entryId: string; homeNodeId: string; reason: string }>
  byTarget: Map<string, TaskQuestionRow[]>
} {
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
  const deferredEntries: Array<{ entryId: string; homeNodeId: string; reason: string }> = []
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

/** RFC-217 T9 (§8.3 拆函数) — steps 4–6 frontier 计划: parse the snapshot,
 *  compute the upstream frontier, run the readiness/safety/in-flight
 *  prechecks, resolve per-entry shards, and precompute the mint plans (all
 *  async reads happen HERE so the commit tx body stays purely synchronous). */
async function planDispatchFrontier(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  snapshot: string,
  byTarget: Map<string, TaskQuestionRow[]>,
  dispatchEntries: TaskQuestionRow[],
): Promise<{
  affected: ReadonlySet<string>
  mintPlans: Awaited<ReturnType<typeof buildFrontierMintPlan>>[]
  mintCauseByTarget: ReadonlyMap<string, CauseClass>
  mintShardsByTarget: Map<string, Set<string | null>>
  shardOf: (e: TaskQuestionRow) => string | null
}> {
  // 4. The UPSTREAM FRONTIER of the affected set (the only nodes we mint).
  const definition = parseDefinition(snapshot)
  if (definition === null) {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.snapshotUnparseable,
      `task ${taskId} workflow snapshot is not valid JSON; cannot compute dispatch frontier`,
    )
  }
  const affected = new Set(byTarget.keys())
  const frontier = computeUpstreamFrontier(definition, affected)

  // 5. Multi-source readiness — for EVERY affected GRAPH-DESIGNER node (frontier AND
  //    non-frontier), BEFORE stamping any dispatched_at (Codex H2 re-gate). The deferred
  //    submit skipped the immediate multi-source readiness gate, so dispatch is the ONLY
  //    guard: a non-frontier affected graph designer would otherwise get dispatched_at with
  //    no check, then the scheduler cascade runs it with a sibling cross-clarify source
  //    still awaiting_human → partial feedback. assertDesignerReady self-scopes to the
  //    graph-designer subset of the group (default_target == node), so a pure-override
  //    target is a no-op (it rides the per-node queue, not the graph siblings). Reject the
  //    WHOLE dispatch if any affected graph designer isn't ready (fail fast, nothing stamped).
  for (const nodeId of affected) {
    await assertDesignerReady(
      db,
      taskExecutionParticipants,
      taskId,
      nodeId,
      byTarget.get(nodeId) ?? [],
      definition,
    )
  }

  // 5b. Safety (prior node_run to inherit) — on the FRONTIER nodes only (the ones we mint
  //     here). A frontier mint inherits the node's freshest run, so a never-run frontier
  //     target is rejected (safe first-run minting is the deferred F3 item). Cascade
  //     (non-frontier) affected nodes are minted by the scheduler (first-run / demote
  //     naturally), so they carry no prior-run precondition here.
  for (const nodeId of frontier) {
    await assertSafeFrontierTarget(db, taskExecutionParticipants, taskId, nodeId)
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
  //     affected nodes are not minted here → pure run-obligation check for them).
  const mintCauseByTarget: ReadonlyMap<string, CauseClass> = new Map(
    [...frontier].map((n) => [n, causeClassForEntry(byTarget.get(n)![0]!)]),
  )
  // RFC-172 (route 2, S2a): resolve each dispatched entry's fan-out shard (null for every
  // non-workgroup path — one group per node, byte-equivalent to today). A workgroup member node
  // (__wg_member__) fans out to one mint per assignment shard so each rerun carries the CORRECT
  // shard_key (P1-1), instead of one node-wide rerun inheriting the globally-freshest member's shard.
  // RFC-172b (T5): this now also feeds the in-flight gate, so it is resolved BEFORE it.
  const entryShardById = await resolveEntryShardKeys(db, dispatchEntries)
  const shardOf = (e: TaskQuestionRow): string | null => entryShardById.get(e.id) ?? null
  // RFC-172b (T5): the (target → shards this batch mints) map. Keyed by byTarget (== `affected`), so
  // every target the gate reaches is present. Non-workgroup: {home → {null}} → shard-blind
  // (golden-lock). Workgroup member: {__wg_member__ → {the dispatched member's shard}} → a SIBLING
  // member's in-flight rerun (a different shard) no longer blocks this dispatch.
  const mintShardsByTarget = new Map<string, Set<string | null>>()
  for (const [home, homeEntries] of byTarget) {
    mintShardsByTarget.set(home, new Set(homeEntries.map(shardOf)))
  }
  await assertNoInFlightDispatch(
    db,
    taskExecutionParticipants,
    taskId,
    affected,
    mintCauseByTarget,
    mintShardsByTarget,
  )
  // (RFC-132 ③: the 5d immediate-ledger precheck is gone with the immediate quick channel.)

  // 6. Pre-compute each frontier mint's inherited values (async reads) BEFORE the tx so the
  //    tx body is purely synchronous (atomic with the dispatched_at stamp).
  const mintPlans = await Promise.all(
    // RFC-131 T4 去借壳: NO borrow — the rerun is minted ON the effective target, which runs its OWN
    // agent (pass null, never an agent_override_name). RFC-128 P5-BC: one ROLE-derived cause per
    // target (auto-split). RFC-172: split by shard — `null` (every non-workgroup group) is passed as
    // `undefined` to keep the shard-blind inheritance/mint byte-identical to today.
    [...frontier].flatMap((nodeId) => {
      const nodeEntries = dispatchEntries.filter((e) => effectiveTarget(e) === nodeId)
      const cause = causeClassForEntry(nodeEntries[0]!)
      const shards = [...new Set(nodeEntries.map(shardOf))]
      return shards.map((sk) =>
        buildFrontierMintPlan(
          db,
          taskExecutionParticipants,
          taskId,
          nodeId,
          null,
          cause,
          definition,
          sk === null ? undefined : sk,
        ),
      )
    }),
  )

  return { affected, mintPlans, mintCauseByTarget, mintShardsByTarget, shardOf }
}

async function dispatchTaskQuestionsLocked(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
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
): Promise<DispatchTaskQuestionsResult> {
  const { taskQuestions } = tablesOf(db)
  // 0. RFC-132 PR-B (universal deferred model): every task dispatches through this ONE path now
  //    (the route routes ALL clarify answers to autoDispatchClarifyRound → dispatchTaskQuestions).
  //    The legacy immediate-mint path is route-unreachable, so there is no double-mint risk to gate
  //    against; the `deferredQuestionDispatch` flag is no longer read. Only the not-found + terminal
  //    guards remain.
  const taskRow = (
    await taskExecutionParticipants
      .createTaskGateQueries(db)
      .listDispatchContexts([taskId])
      .then((rows) =>
        rows.map((row) => ({
          snapshot: row.workflowSnapshot,
          status: row.status,
          lifecycleEventRevision: row.lifecycleEventRevision,
          subjectKind: row.subjectKind,
          sourceId: row.sourceId,
          sourceName: row.sourceName,
          workgroupConfig: row.workgroupConfig,
        })),
      )
  )[0]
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
  const requested = await db
    .select()
    .from(taskQuestions)
    .where(
      and(
        inArray(taskQuestions.id, entryIds),
        eq(taskQuestions.taskId, taskId),
        isNull(taskQuestions.dispatchedAt),
        // RFC-128 P5-BC §5.2.14 step 2 — skip SUPERSEDED entries. A quick whole-round finalize marks
        // its round's sealed-undispatched self/q entries `confirmation='confirmed'` (their answer is
        // already in the whole-round continuation); re-dispatching one would double-execute. Normal
        // entries are 'open' at dispatch time (confirmTaskQuestion only runs post-handler), so this
        // is golden-lock for every non-superseded dispatch.
        eq(taskQuestions.confirmation, 'open'),
      ),
    )
  if (requested.length === 0) {
    if (decision === undefined) return EMPTY_RESULT
    const prepared = await prepareQuestionDispatchDecision({
      db,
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
      db,
      taskExecutionParticipants,
      taskId,
      actor,
      {
        dispatchEntries: [],
        deferredEntries: [],
        affected: new Set(),
        mintPlans: [],
        mintCauseByTarget: new Map(),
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
  await assertRequestedEntriesSealed(db, requested)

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
  if (
    isTurnEngineTaskSubject(
      taskSubjectFromDefinition(taskRow),
      taskRow.workgroupConfig?.launch.mode,
    )
  ) {
    const toSharedMember = requested.filter((e) => effectiveTarget(e) === '__wg_member__')
    if (toSharedMember.length > 0) {
      const shardByEntry = await resolveEntryShardKeys(db, toSharedMember)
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
  const allOpen =
    touchedDesignerOrigins.size === 0
      ? []
      : await db
          .select()
          .from(taskQuestions)
          .where(
            and(
              eq(taskQuestions.taskId, taskId),
              eq(taskQuestions.roleKind, 'designer'),
              isNull(taskQuestions.dispatchedAt),
            ),
          )
  const openByOrigin = new Map<string, TaskQuestionRow[]>()
  for (const e of allOpen) {
    if (!touchedDesignerOrigins.has(e.originNodeRunId)) continue
    const list = openByOrigin.get(e.originNodeRunId) ?? []
    list.push(e)
    openByOrigin.set(e.originNodeRunId, list)
  }
  for (const [roundOrigin, roundEntries] of openByOrigin) {
    const targets = new Set(
      roundEntries.map(effectiveTarget).filter((t): t is string => t !== null),
    )
    if (targets.size > 1) {
      throw new ConflictError(
        TASK_QUESTION_CONFLICT.roundMultiTarget,
        `round ${roundOrigin} has open designer questions for multiple handler nodes (${[...targets].join(', ')}); a cross-clarify round is consumed as a unit in v1 — reassign its designer questions to a single handler before dispatching.`,
      )
    }
  }

  const { dispatchEntries, deferredEntries, byTarget } = selectDispatchBatch(requested)
  if (byTarget.size === 0) {
    if (decision === undefined) return EMPTY_RESULT
    const prepared = await prepareQuestionDispatchDecision({
      db,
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
      db,
      taskExecutionParticipants,
      taskId,
      actor,
      {
        dispatchEntries: [],
        deferredEntries,
        affected: new Set(),
        mintPlans: [],
        mintCauseByTarget: new Map(),
        mintShardsByTarget: new Map(),
        shardOf: () => null,
      },
      prepared,
      committedEventIdentity,
    )
  }

  const { affected, mintPlans, mintCauseByTarget, mintShardsByTarget, shardOf } =
    await planDispatchFrontier(
      db,
      taskExecutionParticipants,
      taskId,
      taskRow.snapshot,
      byTarget,
      dispatchEntries,
    )

  const prepared =
    decision === undefined
      ? undefined
      : await prepareQuestionDispatchDecision({
          db,
          taskId,
          entryIds,
          actor,
          taskRevision: taskRow.lifecycleEventRevision,
          rerunNodeRunIds: mintPlans.map((plan) => plan.preId),
          args: decision.args,
          capture: decision.capture,
          taskLock: decision.taskLock,
          historyRestrictions: decision.historyRestrictions,
        })
  return commitDispatchPlan(
    db,
    taskExecutionParticipants,
    taskId,
    actor,
    {
      dispatchEntries,
      deferredEntries,
      affected,
      mintPlans,
      mintCauseByTarget,
      mintShardsByTarget,
      shardOf,
    },
    prepared,
    committedEventIdentity,
  )
}

async function prepareQuestionDispatchDecision(input: {
  taskLock: HumanGateTaskLockPort
  historyRestrictions: HistoryRestrictionPort
  db: PersistenceDb
  taskId: string
  entryIds: readonly string[]
  actor: DispatchTaskQuestionsActor
  taskRevision: number
  rerunNodeRunIds: readonly string[]
  args: DispatchTaskQuestionsDecisionArgs
  capture: PreparedQuestionDispatchDecision['capture']
}): Promise<PreparedQuestionDispatchDecision> {
  const gateRef = `questions:${input.taskId}`
  const { collaborationGateOperations } = tablesOf(input.db)
  const latestGateRevision =
    (
      await first(
        input.db
          .select({ revision: collaborationGateOperations.resultGateRevision })
          .from(collaborationGateOperations)
          .where(
            and(
              eq(collaborationGateOperations.gateKind, 'questions'),
              eq(collaborationGateOperations.gateRef, gateRef),
              isNotNull(collaborationGateOperations.resultGateRevision),
            ),
          )
          .orderBy(desc(collaborationGateOperations.resultGateRevision))
          .limit(1),
      )
    )?.revision ?? 0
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

/** RFC-217 T9 (§8.3 拆函数) — step 7 锁编排: the ONE dbTxSync (terminal recheck
 *  → CAS stamp → snapshot re-verify → in-tx in-flight recheck → mint) + the
 *  retryable-error mapping and post-commit broadcasts/result assembly. Runs
 *  with question-write lock B held by the dispatchTaskQuestions entry. */
async function commitDispatchPlan(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  actor: DispatchTaskQuestionsActor,
  plan: {
    dispatchEntries: TaskQuestionRow[]
    deferredEntries: Array<{ entryId: string; homeNodeId: string; reason: string }>
    affected: ReadonlySet<string>
    mintPlans: Awaited<ReturnType<typeof buildFrontierMintPlan>>[]
    mintCauseByTarget: ReadonlyMap<string, CauseClass>
    mintShardsByTarget: ReadonlyMap<string, Set<string | null>>
    shardOf: (e: TaskQuestionRow) => string | null
  },
  decision?: PreparedQuestionDispatchDecision,
  committedEventIdentity?: DispatchTaskQuestionsCommittedEventIdentity,
): Promise<DispatchTaskQuestionsResult> {
  const { dispatchEntries, deferredEntries, affected, mintPlans } = plan
  const { mintCauseByTarget, mintShardsByTarget, shardOf } = plan
  // 7. ONE dbTxSync: CAS-stamp dispatched_at on the requested entries + insert the frontier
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
  // Codex (ship-gate) — the snapshot the mint plan was computed from: each entry's effective
  // target (override ?? default) + origin round. A concurrent reassignTaskQuestion can change
  // override_target_node_id while dispatched_at is NULL (between this read and the tx below),
  // which would make the planned frontier mint serve a STALE handler — the entry's NEW handler
  // gets no rerun + the old node's queue won't bind it → stranded `processing`. The tx re-
  // verifies this snapshot is still current before stamping.
  const plannedByEntry = new Map(
    dispatchEntries.map((e) => [e.id, { target: effectiveTarget(e), origin: e.originNodeRunId }]),
  )
  const { taskQuestions } = tablesOf(db)
  const gateNodeRunId =
    dispatchEntries[0]?.originNodeRunId ??
    (deferredEntries[0] === undefined
      ? undefined
      : (
          await db
            .select({ originNodeRunId: taskQuestions.originNodeRunId })
            .from(taskQuestions)
            .where(eq(taskQuestions.id, deferredEntries[0].entryId))
            .limit(1)
        )[0]?.originNodeRunId) ??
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
      await databaseSessionFor(db).transaction(async (tx) => {
        const { taskQuestions } = tablesOf(tx)
        const taskHumanGate =
          taskExecutionParticipants.createHumanGatePersistenceParticipantInTx(tx)
        // PostgreSQL READ COMMITTED 下「先 SELECT 再 CAS」要靠任务聚合根行锁在同任务的并发派发之间串行；
        // SQLite 的 BEGIN IMMEDIATE 本就全库独占（no-op）。
        await taskHumanGate.lockTask(taskId)
        // (Codex re-gate H2): the terminal pre-check (assertTaskAcceptsQuestions, above) is a
        // TOCTOU window — the scheduler can trySetTaskStatus(done/canceled) between it and this
        // tx. Re-read tasks.status INSIDE the tx and roll back the WHOLE tx (no stamp, no mint)
        // if the task went terminal, so nothing is minted onto a finished task. Reuses the SAME
        // terminal set as the pre-check (no drift).
        const curTask = (
          await taskExecutionParticipants
            .createTaskGateQueries(tx)
            .listContexts([taskId])
            .then((rows) =>
              rows.map((row) => ({
                status: row.status,
                lifecycleEventRevision: row.lifecycleEventRevision,
              })),
            )
        )[0]
        if (curTask === undefined || QUESTION_DISPATCH_CLOSED_TASK_STATUSES.has(curTask.status)) {
          throw new ConflictError(
            'task-terminal',
            `task ${taskId} became ${curTask?.status ?? 'missing'} before dispatch committed; nothing stamped or minted`,
          )
        }
        let begun: Awaited<ReturnType<HumanGateOperationJournal['beginTx']>> | undefined
        const operations =
          decision === undefined
            ? undefined
            : new DatabaseHumanGateOperationJournal(decision.taskLock, decision.historyRestrictions)
        if (decision !== undefined && operations !== undefined) {
          const currentGateRevision = await ensureLegacyQuestionGateRevisionTx({
            tx,
            operations,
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
          begun = await operations.beginTx({
            tx,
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
          await operations.markPreparedTx({
            tx,
            operationId: begun.operation.id,
            expectedClaimEpoch: begun.operation.claimEpoch,
            manifestJson: decision.manifestJson,
            now,
          })
        }
        const stillNull =
          dispatchIds.length === 0
            ? []
            : await tx
                .select({
                  id: taskQuestions.id,
                  override: taskQuestions.overrideTargetNodeId,
                  def: taskQuestions.defaultTargetNodeId,
                  origin: taskQuestions.originNodeRunId,
                })
                .from(taskQuestions)
                // RFC-128 P5-BC §5.2.14 (Codex impl-gate finding B): the CAS re-checks `confirmation='open'`
                // too, NOT just `dispatched_at IS NULL`. A quick whole-round finalize that committed between
                // the async `requested` read and this tx CONSUMES (confirms) the round's sealed-undispatched
                // self/q entries; once its continuation is done+output the open-ledger recheck no longer
                // blocks, so without this predicate a now-confirmed entry would still pass the CAS (its
                // `dispatched_at` is still NULL) and get stamped/minted → duplicate rerun. A confirmed entry
                // now shrinks `stillNull` → ConcurrentClaim → whole-tx rollback (nothing stamped/minted).
                .where(
                  and(
                    inArray(taskQuestions.id, dispatchIds),
                    isNull(taskQuestions.dispatchedAt),
                    eq(taskQuestions.confirmation, 'open'),
                  ),
                )
        if (stillNull.length !== dispatchIds.length) throw new ConcurrentClaim()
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
        const txRuns = await taskExecutionParticipants
          .createNodeRunQueries(tx)
          .listDispatchFacts({ taskId })
        const txOutputIds: ReadonlySet<string> =
          txRuns.length === 0
            ? new Set<string>()
            : new Set(
                (
                  await taskExecutionParticipants
                    .createNodeOutputQueries(tx)
                    .runsWithOutput(txRuns.map((r) => r.id))
                    .then((runIds) => [...runIds].map((nodeRunId) => ({ nodeRunId })))
                    .then((rows) => rows.map((row) => ({ nodeRunId: row.nodeRunId })))
                ).map((r) => r.nodeRunId),
              )
        // (a) RFC-128 P5-BC (R2-2, §5.2.12 contract 3): the in-flight recheck spans ANY deferred role
        //     (self/questioner/designer) DISPATCHED entry — the cross-batch serialization half.
        //     (RFC-162: 'echo' role deleted; the three deferred roles are the whole set now.)
        const txDispatched = await tx
          .select()
          .from(taskQuestions)
          .where(
            and(
              eq(taskQuestions.taskId, taskId),
              inArray(taskQuestions.roleKind, ['self', 'questioner', 'designer']),
              isNotNull(taskQuestions.dispatchedAt),
            ),
          )
        if (txDispatched.length > 0) {
          // RFC-172b (T5): the in-tx recheck must be shard-aware too — else a concurrent sibling
          // member dispatch that committed between the pre-check and here would re-block THIS member
          // node-wide. Sync-resolve the (possibly newly-appeared) in-flight entries' shards; reuse
          // the pre-tx `mintShardsByTarget` (built from dispatchEntries, which don't change).
          const txInflightShards = await resolveEntryShardKeys(tx, txDispatched)
          const blocker = await findOpenDispatchTarget(
            affected,
            {
              entries: txDispatched,
              runs: txRuns,
              outputRunIds: txOutputIds,
            },
            mintCauseByTarget,
            mintShardsByTarget,
            (e) => txInflightShards.get(e.id) ?? null,
          )
          if (blocker !== null) throw new NodeDispatchInFlight(blocker)
        }
        // RFC-132 ③: the in-tx IMMEDIATE (quick-channel) recheck is GONE with the immediate
        // ledger — nothing mints quick continuations anymore (autoDispatchClarifyRound is the
        // only answer path and it dispatches), so the dispatched-ledger recheck above is complete.
        if (dispatchIds.length > 0) {
          await tx
            .update(taskQuestions)
            .set({ dispatchedAt: now, dispatchedBy: actor.userId, updatedAt: now })
            // §5.2.14 finding B: confirmation='open' mirrors the CAS guard — never stamp a SUPERSEDED
            // (quick-finalize-confirmed) entry (the CAS above already threw ConcurrentClaim if any
            // dispatchId got confirmed; this keeps the write itself self-consistent).
            .where(
              and(
                inArray(taskQuestions.id, dispatchIds),
                isNull(taskQuestions.dispatchedAt),
                eq(taskQuestions.confirmation, 'open'),
              ),
            )
        }
        // RFC-140 W2 — stamp the auto-serial redispatch marker on the auto-split-DEFERRED entries
        // (same tx = atomic with the batch's dispatched_at stamp; lock B is held across the whole
        // read→plan→stamp pipeline, so the plan cannot be stale vs a concurrent stage/unstage).
        // The user expressed dispatch intent for the WHOLE batch; the scheduler tick auto-
        // dispatches these once their home's in-flight rerun finishes. dispatched_at IS NULL
        // keeps a concurrently-claimed row inert (its marker would be inert anyway).
        if (deferredEntries.length > 0) {
          await tx
            .update(taskQuestions)
            .set({ autoDispatchDeferredAt: now, updatedAt: now })
            .where(
              and(
                inArray(
                  taskQuestions.id,
                  deferredEntries.map((d) => d.entryId),
                ),
                isNull(taskQuestions.dispatchedAt),
              ),
            )
        }
        const nodeRunMint = taskExecutionParticipants.createHumanGateNodeRunMintParticipantInTx(tx)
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
        // RFC-134 §3.1 (retained) — seal 行戳归一化：本批 stamp 的 clarify 行若 sealed_at NULL
        // （能过 assertRequestedEntriesSealed 只因源轮已 answered——契约「已下发 ≠ 可渲染」），
        // 同事务补行戳，凡下发必可被 selectAgentQueue 渲染。sealed_by 留 NULL =「answered 轮证据
        // 落戳」审计语义；manual 不补（无 seal 概念）；已 sealed 不改写（黄金锁）；forward-only。
        if (dispatchIds.length > 0) {
          await tx
            .update(taskQuestions)
            .set({ sealedAt: now, updatedAt: now })
            .where(
              and(
                inArray(taskQuestions.id, dispatchIds),
                isNull(taskQuestions.sealedAt),
                ne(taskQuestions.sourceKind, 'manual'),
              ),
            )
        }
        if (decision !== undefined && operations !== undefined && begun !== undefined) {
          const rerunNodeRunIds = mintPlans.map((plan) => plan.preId)
          const projectionRows =
            rerunNodeRunIds.length === 0
              ? []
              : await taskExecutionParticipants
                  .createNodeRunQueries(tx)
                  .humanGateProjection(rerunNodeRunIds)
          const accepted = await taskExecutionParticipants
            .createTaskDecisionParticipantInTx(tx)
            .acceptGateDecisionTx({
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
          await operations.commitTx({
            tx,
            operationId: begun.operation.id,
            expectedClaimEpoch: begun.operation.claimEpoch,
            receiptJson: encodeQuestionDispatchReceipt(envelope),
            now,
          })
          await operations.completeTx({
            tx,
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
          const decisionEventRef = await appendHumanGateDecisionCommittedEvent(tx, {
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
          const questionEventRef = await appendQuestionDispatchCommittedEvent(tx, {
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
        } else if (dispatchIds.length > 0 || deferredEntries.length > 0) {
          const operationRef =
            committedEventIdentity?.operationRef ?? `question-dispatch:${taskId}:${ulid(now)}`
          const eventGroupId = committedEventGroupId('collaboration', operationRef)
          const taskEventOrdinal = committedEventIdentity?.eventGroupOrdinal ?? 0
          const questionEventOrdinal =
            committedEventIdentity === undefined ? 1 : committedEventIdentity.eventGroupOrdinal + 1
          const taskEventRef =
            pendingProjectionNodeChanges.length === 0
              ? null
              : await taskExecutionParticipants
                  .createTaskNodeStatusEventsParticipantInTx(tx)
                  .append({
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
          const questionEventRef = await appendQuestionDispatchCommittedEvent(tx, {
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
            dispatchMode:
              dispatchIds.length > 0 && deferredEntries.length > 0
                ? 'mixed'
                : dispatchIds.length > 0
                  ? 'immediate'
                  : 'deferred',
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
    await waitAtHumanGateDecisionCommitBarrier({
      kind: 'questions',
      taskId: decision.capture.envelope.result.taskId,
      operationId: decision.capture.envelope.decision.operationId,
    })
  }
  await publishCommittedEventsAfterCommit(db, committedEventRefs)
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
}

/**
 * Codex (ship-gate) — the FIRST affected node that already holds an OPEN (unconsumed)
 * dispatched question, or null. "Unconsumed" is the SAME oracle the read-side uses
 * (resolveHandlerRun lineage): a dispatched entry is open while its handler run is
 * pending/running, or FAILED (revivable — a newer mint would clobber its lineage window).
 * RFC-133: a QUEUED (trigger NULL) entry is open only while its target owes a run obligation
 * (non-done top-level run) or `mintCauseByTarget` says this batch mints an ALIEN cause there
 * (Codex design-gate P2) — a never-run / all-done target no longer wedges the dispatch
 * (isDispatchedEntryConsumed §RFC-133).
 */
async function findOpenDispatchTarget(
  affected: ReadonlySet<string>,
  inputs: OpenDispatchInputs,
  /** cause this batch will mint per FRONTIER node; absent key = no mint on that node. */
  mintCauseByTarget: ReadonlyMap<string, CauseClass>,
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
): Promise<OpenDispatchBlocker | null> {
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
    // The node-wide open run obligation — a top-level run that still owes work. Codex rounds 5-6:
    //   • ACTIVE runs (pending/running/awaiting_*) are executable and adopted by the scheduler /
    //     workgroup engine even when a NEWER done row exists in the same shard (recovery/legacy) →
    //     ALWAYS a live obligation.
    //   • A REVIVABLE-TERMINAL run (failed/canceled/interrupted) owes a retry ONLY while it has NOT
    //     been superseded — i.e. it is still the freshest (max-id) row of its shard. A failed attempt
    //     followed by a newer done retry is dead (else the stale failed row deadlocks the legacy
    //     ledger forever, round-4/5).
    //   • done/skipped/exhausted → finished, no obligation.
    // (openRun is also the surfaced blocker below.)
    const history = await createRunHistorySnapshot(
      '',
      inputs.runs.map((row) => ({ ...row, taskId: '' })),
    ).familyHistory('', { nodeId: target }, { topLevelOnly: true })
    const freshestByShard = new Map(history.map((row) => [row.shardKey, row]))
    const openRun = inputs.runs.find((r) => {
      if (r.nodeId !== target || r.parentNodeRunId !== null) return false
      if (r.status === 'pending' || r.status === 'running') return true
      if (r.status === 'awaiting_review' || r.status === 'awaiting_human') return true
      if (r.status === 'failed' || r.status === 'canceled' || r.status === 'interrupted') {
        return freshestByShard.get(r.shardKey ?? null)?.id === r.id // revivable only while not superseded
      }
      return false // done / skipped / exhausted → finished
    })
    if (
      (nullOnMultiShardHost && openRun !== undefined) ||
      !(await isDispatchedEntryConsumed(
        e,
        inputs.runs,
        lineageViews,
        'in-flight',
        mintCauseByTarget.get(target),
        // null collapses to shard-blind (undefined) → non-workgroup consumption is byte-identical to
        // today; a real member shard scopes the anchor lineage + run-obligation scan to that member.
        eShard === null ? undefined : eShard,
      ))
    ) {
      // Best-effort blocker run: the open (non-done top-level) run on the target — present for
      // the run-obligation & bound-handler cases, absent for a pure cause-serialization block.
      const blockerRun = openRun
      return blockerRun !== undefined
        ? { nodeId: target, runId: blockerRun.id, runStatus: blockerRun.status }
        : { nodeId: target }
    }
  }
  return null
}

/**
 * Async pre-check: reject the dispatch when ANY affected target node already has an OPEN
 * (unconsumed) dispatched question — a pending/running/FAILED handler rerun, a queued entry
 * whose target still owes a run obligation, or a queued entry this batch would collapse into
 * an alien-cause mint (RFC-133). The user dispatches the remaining questions AFTER that
 * node's open run finishes.
 */
async function assertNoInFlightDispatch(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  affected: ReadonlySet<string>,
  mintCauseByTarget: ReadonlyMap<string, CauseClass>,
  /** RFC-172b (T5): the (target, shard) combos this batch mints — a sibling shard's in-flight entry
   *  does not block. `undefined` = shard-blind (pre-172b). See findOpenDispatchTarget. */
  mintShardsByTarget?: ReadonlyMap<string, ReadonlySet<string | null>>,
): Promise<void> {
  const { taskQuestions } = tablesOf(db)
  // RFC-128 P5-BC (R2-2, §5.2.12 contract 3): span ANY deferred role (self/questioner/designer),
  // not designer-only — a home with an in-flight self/questioner dispatch must block a later
  // designer dispatch (and vice-versa), or the same-home reruns double-mint (cross-batch
  // serialization). isDispatchedEntryConsumed / findOpenDispatchTarget are already role-agnostic
  // (they key on the HOME = default ?? override + trigger_run_id lineage).
  const entries = await db
    .select()
    .from(taskQuestions)
    .where(
      and(
        eq(taskQuestions.taskId, taskId),
        // RFC-162: 'echo' role deleted; self/questioner/designer are the whole deferred set.
        inArray(taskQuestions.roleKind, ['self', 'questioner', 'designer']),
        isNotNull(taskQuestions.dispatchedAt),
      ),
    )
  if (entries.length === 0) return
  const runs = await taskExecutionParticipants
    .createNodeRunQueries(db)
    .listDispatchFacts({ taskId })
  const outputRunIds = await runIdsWithOutput(
    db,
    taskExecutionParticipants,
    runs.map((r) => r.id),
  )
  // RFC-172b (T5): resolve the IN-FLIGHT entries' shards so a sibling member does not block. Only
  // when the batch is shard-aware (mintShardsByTarget provided) — else stay node-wide (golden-lock).
  const inflightShards =
    mintShardsByTarget !== undefined ? await resolveEntryShardKeys(db, entries) : undefined
  const blocker = await findOpenDispatchTarget(
    affected,
    { entries, runs, outputRunIds },
    mintCauseByTarget,
    mintShardsByTarget,
    inflightShards !== undefined ? (e) => inflightShards.get(e.id) ?? null : undefined,
  )
  if (blocker !== null) {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.nodeDispatchInFlight,
      `cannot dispatch to '${blocker.nodeId}': it has an unfinished rerun obligation${
        blocker.runStatus !== undefined ? ` (run ${blocker.runId}: ${blocker.runStatus})` : ''
      } or an open dispatched question of a different kind. Dispatch the remaining questions after that node's run finishes.`,
      blocker,
    )
  }
}

/** node_run ids (within `runIds`) that captured ≥1 <workflow-output> row. */
/** RFC-127 借壳: a borrowed override entry is "home" on `nodeId` when its run is minted
 *  there (home = default ?? override) and the override genuinely names a DIFFERENT node
 *  whose agent is borrowed. Shared by the designer + self/questioner resolvers. */
function isBorrowHomeFor(e: TaskQuestionRow, nodeId: string): boolean {
  const home = homeTarget(e)
  return home === nodeId && e.overrideTargetNodeId !== null && e.overrideTargetNodeId !== home
}

/** RFC-127 借壳: resolve a node's agentName from the frozen workflow snapshot (the SAME
 *  source canReassign validated against). null = unresolvable / non-agent node. */
function resolveNodeAgentName(def: WorkflowDefinition, nodeId: string): string | null {
  return (
    ((def.nodes ?? []).find((n) => n.id === nodeId) as { agentName?: string } | undefined)
      ?.agentName ?? null
  )
}

/** RFC-223 (PR-3a): the borrowed node's CANONICAL agent id from the frozen snapshot —
 *  stamped beside `agentOverrideName` so the borrow is attributed by id
 *  (rename/ABA-safe). null = unstamped legacy node / non-agent node. */
function resolveNodeAgentId(def: WorkflowDefinition, nodeId: string): string | null {
  return (
    ((def.nodes ?? []).find((n) => n.id === nodeId) as { agentId?: string } | undefined)?.agentId ??
    null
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
/** RFC-128 P5-BC (Codex impl-gate, §5.2.3④ run-self) — a ledger's OPEN status + its borrow.
 *  Distinguishes the THREE states the multi-ledger reject needs: CLOSED (no open rerun), OPEN
 *  RUN-SELF (an open rerun that runs the home's OWN agent — no borrow), OPEN BORROWED (an open
 *  rerun that borrows X). The early `string | null` shape conflated CLOSED with OPEN-RUN-SELF
 *  (both null), so a run-self ledger went UNCOUNTED — a run-self ledger + another open ledger on
 *  the same home escaped the reject (two separate pending reruns → duplicate execution). */
interface LedgerResolution {
  /** An open (unconsumed) pending/in-flight rerun exists for this ledger on (home, iteration). */
  open: boolean
  /** The borrowed agentName (null = run the home's OWN agent). Meaningful only when `open`. */
  borrowAgentName: string | null
  /** RFC-139 ②: the open BOUND entries' trigger_run_ids — the ledger's 承接锚 (handler-chain
   *  anchors). Queued entries mint NO anchor (not yet on any chain). Two open ledgers whose
   *  anchor sets INTERSECT share one handler chain (bindTriggerRun rebinds every injected entry
   *  across ledgers to the same run): one pending rerun serves both — NOT duplicate execution. */
  anchorRunIds: ReadonlySet<string>
}
const CLOSED_LEDGER: LedgerResolution = {
  open: false,
  borrowAgentName: null,
  anchorRunIds: new Set(),
}

/** Human-readable ledger state for the conflict error (audit-only; no attribution). */
function ledgerDesc(l: LedgerResolution): string {
  if (!l.open) return '(none)'
  return l.borrowAgentName !== null ? `→ ${l.borrowAgentName}` : 'open (run self)'
}

export async function resolveBorrowForNode(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  nodeId: string,
  iteration: number,
  workflowDef: WorkflowDefinition,
): Promise<string | null> {
  const { taskQuestions } = tablesOf(db)
  // Hot-path gate: both remaining ledgers (designer + deferred self/questioner) are
  // dispatched-only — a task with NO dispatched entries has no ledger at all → no borrow, no
  // conflict. (RFC-132 ③: the immediate quick-channel ledger is gone; RFC-131 T4 already made
  // both dispatched ledgers move-semantics, so borrowAgentName is structurally null — the
  // remaining value of this resolver is the multi-ledger duplicate-execution reject below.)
  const hasDispatched =
    (
      await db
        .select({ id: taskQuestions.id })
        .from(taskQuestions)
        .where(and(eq(taskQuestions.taskId, taskId), isNotNull(taskQuestions.dispatchedAt)))
        .limit(1)
    )[0] !== undefined
  if (!hasDispatched) return null

  // Dispatched entries exist → FULL open-detection on both ledgers (counting OPEN RUN-SELF).
  const designer = await resolveDesignerBorrowForNode(
    db,
    taskExecutionParticipants,
    taskId,
    nodeId,
    iteration,
    workflowDef,
  )
  // RFC-128 P5-BC (clean-path ④ / §5.2.12 F3): the THIRD ledger — control-channel DISPATCHED
  // self/questioner reruns (deferred per-question dispatch; dispatched_at + trigger_run_id
  // consumption, mirroring the designer ledger but keyed by the asking run's iteration for the
  // self loop_iter=0 projection — P2-3).
  const deferredSelfQ = await resolveDeferredSelfQuestionerBorrowForNode(
    db,
    taskExecutionParticipants,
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
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  nodeId: string,
  iteration: number,
  workflowDef: WorkflowDefinition,
): Promise<LedgerResolution> {
  const { taskQuestions } = tablesOf(db)
  const { clarifyRounds } = tablesOf(db)
  // Control-channel DISPATCHED self/questioner entries (dispatched_at set). Include no-override
  // rows so a "borrow X + run self" mix on one home is DETECTED (P2-1), not first-picked, AND so
  // an OPEN RUN-SELF dispatch is counted as an open ledger (Codex impl-gate run-self fix).
  const entries = await db
    .select()
    .from(taskQuestions)
    .where(
      and(
        eq(taskQuestions.taskId, taskId),
        inArray(taskQuestions.roleKind, ['self', 'questioner']),
        isNotNull(taskQuestions.dispatchedAt),
      ),
    )
  // RFC-131 T4 去借壳: match on the EFFECTIVE TARGET (override ?? default) — a reassigned entry's
  // rerun is minted on the target node, so its ledger belongs to the target, not the origin home.
  const homeEntries = entries.filter((e) => effectiveTarget(e) === nodeId)
  if (homeEntries.length === 0) return CLOSED_LEDGER
  // NB: NO "no borrow → return early" fast path — we must read to detect an OPEN RUN-SELF ledger
  // (the early fast path returned null for run-self → it went uncounted in the multi-ledger reject).

  const rounds = await db
    .select()
    .from(clarifyRounds)
    .where(
      and(
        eq(clarifyRounds.taskId, taskId),
        inArray(
          clarifyRounds.intermediaryNodeRunId,
          homeEntries.map((e) => e.originNodeRunId),
        ),
      ),
    )
  const roundByOrigin = new Map(rounds.map((r) => [r.intermediaryNodeRunId, r]))
  const runs = await taskExecutionParticipants
    .createNodeRunQueries(db)
    .listDispatchFacts({ taskId })
  const runById = new Map(runs.map((r) => [r.id, r]))
  const outputRunIds = await runIdsWithOutput(
    db,
    taskExecutionParticipants,
    runs.map((r) => r.id),
  )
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
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  nodeId: string,
  iteration: number,
  workflowDef: WorkflowDefinition,
): Promise<LedgerResolution> {
  const { taskQuestions } = tablesOf(db)
  const entries = await db
    .select()
    .from(taskQuestions)
    .where(
      and(
        eq(taskQuestions.taskId, taskId),
        eq(taskQuestions.roleKind, 'designer'),
        eq(taskQuestions.loopIter, iteration),
        isNotNull(taskQuestions.dispatchedAt),
      ),
    )
  // RFC-131 T4 去借壳: EFFECTIVE TARGET match (override ?? default == nodeId) — includes run-self
  // designer dispatches (override NULL), so an open run-self designer ledger is counted. A reassigned
  // entry's ledger belongs to the target node (where its rerun is minted), not the origin home.
  const candidates = entries.filter((e) => effectiveTarget(e) === nodeId)
  if (candidates.length === 0) return CLOSED_LEDGER

  const runs = await taskExecutionParticipants
    .createNodeRunQueries(db)
    .listDispatchFacts({ taskId })
  const outputRunIds = await runIdsWithOutput(
    db,
    taskExecutionParticipants,
    runs.map((r) => r.id),
  )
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
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
  targetNodeId: string,
): Promise<void> {
  // Shared predicate (RFC-120 §15 Codex re-gate): create / reassign / dispatch all agree on
  // "runnable" via taskNodeHasRun, so a manual/override target accepted upstream is dispatchable.
  if (
    !(await taskNodeHasRun(
      createTaskQuestionBoardReads({ db, taskExecutionParticipants }),
      taskId,
      targetNodeId,
    ))
  ) {
    throw new ConflictError(
      TASK_QUESTION_CONFLICT.unsafeDispatchTarget,
      `cannot dispatch to frontier '${targetNodeId}': no prior node_run to inherit. Safe first-run minting for never-run frontier targets is the next layer (RFC-120 §16 F3).`,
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
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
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
  for (const row of await taskExecutionParticipants
    .createNodeRunQueries(db)
    .listFields({ runIds: [...dispatchedOrigins] }, ['id', 'seq', 'containerRunId'])) {
    originFrames.set(row.id, row.containerRunId)
  }
  const frames = new Map<string, { loopIter: number; containerRunId: string | null }>()
  for (const e of graphSubset) {
    const containerRunId = originFrames.get(e.originNodeRunId) ?? null
    frames.set(`${e.loopIter}|${containerRunId ?? ''}`, { loopIter: e.loopIter, containerRunId })
  }
  for (const { loopIter, containerRunId } of frames.values()) {
    const readiness = await evaluateDesignerRerunReadiness(
      createClarifyRoundReads({ db, taskExecutionParticipants }),
      {
        taskId,
        designerNodeId: targetNodeId,
        definition,
        loopIter,
        containerRunId,
        dispatchedOrigins,
      },
    )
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
  iteration: number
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
 */
export async function buildFrontierMintPlan(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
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
): Promise<FrontierMintPlan> {
  const targetRuns = await taskExecutionParticipants.createNodeRunQueries(db).listWithCheckpoints({
    taskId,
    nodeId: targetNodeId,
  })
  const history = await taskExecutionParticipants
    .createRunSelectionReader(db)
    .familyHistory(taskId, {
      nodeId: targetNodeId,
      ...(shardKey === undefined ? {} : { shardKey }),
    })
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
    )
  }
  // RFC-284 T21：口径=顶层行 + last 同迭代，收编 nextRetryIndex（参数化）。
  const retryIndex = nextRetryIndex(scoped, { topLevelOnly: true, iteration: last.iteration })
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
      last.slot.kind === 'shard' || last.slot.kind === 'workgroup-host'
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
    iteration: last.iteration,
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
    iteration: last.iteration,
    shardKey: shardKey ?? null,
    input,
  }
}
