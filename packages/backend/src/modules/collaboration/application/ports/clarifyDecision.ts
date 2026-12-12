// RFC-693 (RFC-294 S15 batch 11) — the ports of the quick clarify decision's replay and preparation
// (`application/clarify/clarifyDecision.ts`), implemented in `infrastructure/clarify/clarifyDecisionStore.ts`:
//   · the reads on the root handle — one member per HEAD fccd590 statement of `infrastructure/clarifyDecision.ts`,
//     handed back as is;
//   · the session on the answer seal's transaction: the decision participant (`ClarifySealDecisionParticipantInTx`,
//     unchanged; the seal session hands it its transaction) opens it through the dependency member `session`, and each
//     member is one HEAD call — the decision journal (RFC-685 / RFC-689 naming; stateless, its members take the
//     deployment's task lock and history restriction port), task-execution's node-run projection and gate decision
//     participant (each built in its member, where HEAD built it) and the committed decision event.
// The use cases read, decide and throw where HEAD did; the members decide nothing.
import type { ClarifyAnswer, ClarifyDirective, TaskActorRole } from '@agent-workflow/shared'
import type {
  AcceptHumanGateDecisionInput,
  AcceptedHumanGateDecision,
} from '@/modules/task-execution/public/participants'
import type { TaskNodeRunReads } from '@/modules/task-execution/public/types'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import type { HumanGateTaskLockPort } from '../../composition/required-ports'
import type { CanonicalHumanGateRequest } from '../../domain/canonicalGateRequest'
import type { ClarifyDecisionReceiptEnvelope } from '../../domain/clarifyDecision'
import type { HumanGateOperationSnapshot } from '../../domain/humanGateOperation'
import type { ClarifySealDecisionEvent } from './clarifySeal'
import type { ClarifySealDecisionParticipantInTx } from './clarifySealDecisionParticipant'
import type { BegunHumanGateOperation } from './humanGateOperationStore'

/** The quick decision's optimistic arguments (expected revisions, idempotency key). */
export interface ClarifyDecisionArgs {
  readonly expectedTaskRevision?: number
  readonly expectedGateRevision?: number
  readonly idempotencyKey?: string
}

/** The decision log's request facts (the replay looks a committed one up; the prepare opens a new one). */
export type ClarifyDecisionRequest = Readonly<{
  taskId: string
  originNodeRunId: string
  roundId: string
  actorUserId: string
  actorRole: TaskActorRole
  answers: readonly ClarifyAnswer[]
  directive: ClarifyDirective
  decision: ClarifyDecisionArgs
}>

/** A prepared clarify decision: its operation, the in-transaction participant and what the participant captured. */
export interface PreparedClarifyDecision {
  readonly operationId: string
  readonly participant: ClarifySealDecisionParticipantInTx
  readonly capture: {
    envelope?: ClarifyDecisionReceiptEnvelope
    eventRefs?: readonly CommittedEventRef[]
  }
}

/** What the decision journal's session members take: the deployment's task lock and history restriction port. */
export type ClarifyDecisionJournalPorts = Readonly<{
  taskLock: HumanGateTaskLockPort
  historyRestrictions: HistoryRestrictionPort
}>

/** The collaboration gate operation columns the replay reads of a decision row. */
export type ClarifyDecisionOperationRow = Readonly<{
  idempotencyKey: string
  requestHash: string
  actorUserId: string | null
  expectedTaskRevision: number
  expectedGateRevision: number
  manifestJson: string
  receiptJson: string | null
}>

/** The decision's reads on the root handle: each member is one HEAD statement, handed back as is. */
export interface ClarifyDecisionReads {
  /** The task's decide operations of the clarify gate, newest first (`ORDER BY created_at DESC`, no `LIMIT`). */
  decisionOperations(
    taskId: string,
    gateRef: string,
  ): PromiseLike<readonly ClarifyDecisionOperationRow[]>
  /** The clarify gate's latest result revision (`ORDER BY result_gate_revision DESC LIMIT 1`). */
  latestGateRevisions(
    gateRef: string,
  ): PromiseLike<readonly Readonly<{ revision: number | null }>[]>
}

/** The transaction the seal hands the decision participant (the session opens on it). */
export type ClarifySealDecisionTransaction = Parameters<
  ClarifySealDecisionParticipantInTx['acceptTx']
>[0]['tx']

/**
 * The decision participant's statements on the seal's transaction: each member is one call of HEAD's `acceptTx` body,
 * verbatim. The members decide nothing.
 */
export interface ClarifyDecisionSession {
  /** The decision journal's latest revision of the clarify gate. */
  latestGateRevision(journal: ClarifyDecisionJournalPorts, gateRef: string): Promise<number>
  /** The decision journal's begin (an operation, or the one its idempotency key replays; it locks the task first). */
  beginOperation(
    journal: ClarifyDecisionJournalPorts,
    input: Readonly<{
      operationId: string
      request: CanonicalHumanGateRequest
      idempotencyKey: string
      now: number
    }>,
  ): Promise<BegunHumanGateOperation>
  /** The decision journal's `preparing` → `prepared` with the manifest. */
  markOperationPrepared(
    journal: ClarifyDecisionJournalPorts,
    input: Readonly<{
      operationId: string
      expectedClaimEpoch: number
      manifestJson: string
      now: number
    }>,
  ): Promise<HumanGateOperationSnapshot>
  /** The decision journal's commit with the receipt. */
  commitOperation(
    journal: ClarifyDecisionJournalPorts,
    input: Readonly<{
      operationId: string
      expectedClaimEpoch: number
      receiptJson: string
      now: number
    }>,
  ): Promise<HumanGateOperationSnapshot>
  /** The decision journal's completion (the legacy seed's and the decision's). */
  completeOperation(
    journal: ClarifyDecisionJournalPorts,
    input: Readonly<{ operationId: string; expectedClaimEpoch: number; now: number }>,
  ): Promise<HumanGateOperationSnapshot>
  /** The origin run's human-gate projection (task-execution's node-run read on this transaction). */
  humanGateProjection(runIds: string[]): ReturnType<TaskNodeRunReads['humanGateProjection']>
  /** task-execution accepts the gate decision on this transaction (release, continuation, events). */
  acceptGateDecision(input: AcceptHumanGateDecisionInput): Promise<AcceptedHumanGateDecision>
  /** Appends the decision's committed event. */
  appendDecisionEvent(input: ClarifySealDecisionEvent): Promise<CommittedEventRef | null>
}

/** Everything the decision's replay and preparation take: the root reads and the session opener. */
export interface ClarifyDecisionDependencies {
  readonly reads: ClarifyDecisionReads
  /** Opens the decision's session on the transaction the seal hands its participant. */
  session(tx: ClarifySealDecisionTransaction): ClarifyDecisionSession
}
