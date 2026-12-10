// RFC-683 (RFC-294 S15 batch 5a) — the ports of the clarify answer seal (`application/clarify/sealRound.ts`), implemented
// in `infrastructure/clarify/sealStore.ts`:
//   · the transaction runner — HEAD da32c89e7's one `databaseSessionFor(db).transaction` of `clarify/seal.ts`, opened with
//     the session below, whose members are one HEAD call each (a statement, a participant call or one shared helper);
//   · the round identity read before the transaction, on the root handle;
//   · the follow-up activity check (the in-process registry of follow-up generations; it refuses itself);
//   · the after-commit publication of the deferred flip's committed events.
// The use case reads, decides and throws inside the runner's callback: a throw there rolls the seal back.
import type {
  ClarifyDirective,
  ClarifyRoundStatus,
  TaskQuestionRoleKind,
  TaskStatus,
} from '@agent-workflow/shared'
import type { HumanGateTaskNodeStatusesRequest } from '@/modules/task-execution/public/participants'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import type {
  ClarifyAnswerState,
  ClarifySealEntry,
  sealClarifyAnswers,
} from '../../domain/clarifyAnswers'
import type {
  CollaborationEventFamily,
  CollaborationGateRefV1,
  HumanGateDecisionCommittedPayloadV1,
} from '../../domain/collaborationCommittedEvent'
import type { ClarifySealDecisionParticipantInTx } from './clarifySealDecisionParticipant'

/**
 * The clarify round the seal reads inside its transaction: every column of `clarify_rounds`, structurally (the session
 * hands the row back to the entry reconcile and the answer projection, which take the whole row). A type alias, not an
 * interface; `infrastructure/clarify/sealStore.ts` checks it against the table, key for key.
 */
export type ClarifySealRound = {
  readonly id: string
  readonly taskId: string
  readonly kind: 'self' | 'cross'
  readonly askingNodeId: string
  readonly askingNodeRunId: string
  readonly askingShardKey: string | null
  readonly intermediaryNodeId: string
  readonly intermediaryNodeRunId: string
  readonly targetConsumerNodeId: string | null
  readonly loopIter: number
  readonly containerRunId: string | null
  readonly iteration: number
  readonly questionsJson: string
  readonly directive: ClarifyDirective | null
  readonly status: ClarifyRoundStatus
  readonly truncationWarningsJson: string | null
  readonly designerRunTriggeredAt: number | null
  readonly abandonedAt: number | null
  readonly createdAt: number
  readonly answeredAt: number | null
  readonly answeredBy: string | null
  readonly submittedByRole: string | null
  readonly questionsRevision: number
  readonly sealedQuestionSetKey: string | null
  readonly answersRecorded: boolean
  readonly draftsRecorded: boolean
  readonly attributionsRecorded: boolean
  readonly legacyAnswersJson: string | null
}

/** One task question entry's seal facts (with its role), as the seal reads them in its transaction. */
export type ClarifySealEntryState = ClarifySealEntry & {
  readonly roleKind: TaskQuestionRoleKind
}

/** The committed `collaboration.human-gate-decision-committed.v1` event a deferred flip appends in the transaction. */
export type ClarifySealDecisionEvent = Readonly<{
  family: CollaborationEventFamily
  gate: CollaborationGateRefV1
  decision: HumanGateDecisionCommittedPayloadV1['decision']
  gateStatus: HumanGateDecisionCommittedPayloadV1['gateStatus']
  continuationRef: string | null
  occurredAt: number
  identity: Readonly<{
    operationRef: string
    eventGroupId?: string
    eventGroupOrdinal?: number
    correlationRef?: string | null
  }>
}>

/** The seal's stamp of `task_questions` columns on one origin's entries (`sealed_at` / `staged_at` with their setter). */
export type ClarifySealStamp = Readonly<{
  originNodeRunId: string
  questionIds: readonly string[]
  setBy: string | null
  now: number
}>

/** The decision participant's acceptance input, without the transaction (the session supplies its own). */
export type ClarifySealDecisionAcceptance = Omit<
  Parameters<ClarifySealDecisionParticipantInTx['acceptTx']>[0],
  'tx'
>

/**
 * The seal's statements inside its one transaction: each member is one call of HEAD's transaction callback, verbatim
 * (a statement, a task-execution participant call or one shared helper). Reads hand back the pending query itself (it
 * runs when awaited). The members decide nothing: the use case picks the round, the rows and the values they write.
 */
export interface ClarifySealSession {
  /** The task aggregate root lock (the quick decision path only, before the round lock). */
  lockTask(taskId: string): Promise<void>
  /** The exclusive clarify round lock. */
  lockRound(roundId: string): Promise<void>
  /** The round of the origin node run (`LIMIT 1`); empty when it is not there. */
  findRound(originNodeRunId: string): PromiseLike<readonly ClarifySealRound[]>
  /** The owning task's status (empty when the task is gone). */
  taskStatuses(taskId: string): Promise<readonly Readonly<{ status: TaskStatus }>[]>
  /** The seal facts of the origin's task question entries. */
  listEntryStates(originNodeRunId: string): PromiseLike<readonly ClarifySealEntryState[]>
  /** The round's recorded answers, drafts and attributions. */
  readAnswerProjection(round: ClarifySealRound): Promise<Readonly<{ state: ClarifyAnswerState }>>
  /** The answer write port's seal of the transition. */
  writeSeal(roundId: string, transition: ReturnType<typeof sealClarifyAnswers>): Promise<void>
  /** The clarify run `awaiting_human` → `done` CAS (a no-op when it already left). */
  completeClarifyRun(originNodeRunId: string, now: number): Promise<void>
  /** The round's asker entries, upserted against the effective round. */
  reconcileRoundEntries(round: ClarifySealRound): Promise<void>
  /** `sealed_at` on the entries not yet stamped. */
  stampSealed(stamp: ClarifySealStamp): PromiseLike<unknown>
  /** `sealed_at` moved to this call on the re-answered entries. */
  stampResealed(stamp: ClarifySealStamp): PromiseLike<unknown>
  /** `staged_at` on the entries not yet staged (the control channel's auto-stage). */
  stampStaged(stamp: ClarifySealStamp): PromiseLike<unknown>
  /** The asking node's clarify directive, in the transaction (task-execution's directive persistence `setInTx`). */
  setDirective(
    taskId: string,
    nodeId: string,
    directive: ClarifyDirective,
    setBy: string,
    shardKey: string | null,
    now: number,
  ): Promise<void>
  /** The deferred flip's `task.node-statuses-transitioned.v1` event (ordinal 0). */
  appendNodeStatusEvent(input: HumanGateTaskNodeStatusesRequest): Promise<CommittedEventRef | null>
  /** The deferred flip's human-gate decision event (ordinal 1). */
  appendDecisionEvent(input: ClarifySealDecisionEvent): Promise<CommittedEventRef | null>
  /** The quick channel's decision participant (when there is one) accepts the seal on this transaction. */
  acceptDecision(
    participant: ClarifySealDecisionParticipantInTx | undefined,
    input: ClarifySealDecisionAcceptance,
  ): Promise<void> | undefined
}

/** Everything the seal takes from persistence, the follow-up registry and the event pump. */
export interface ClarifySealStore {
  /** The round's id and task on the root handle, before the transaction (`LIMIT 1`); empty when there is none. */
  findRoundIdentity(
    originNodeRunId: string,
  ): PromiseLike<readonly Readonly<{ id: string; taskId: string }>[]>
  /** Opens the seal's transaction with its session. A throw in the body rolls back. */
  transaction<T>(body: (session: ClarifySealSession) => Promise<T>): Promise<T>
  /** Refuses (`clarify-followup-busy`) while a follow-up is being generated for the round. */
  assertFollowupIdle(originNodeRunId: string): void
  /** Hands committed events to the after-commit pump of the database the seal committed on. */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
}
