// RFC-333 — exact persistence port for a manual question and its park obligation.
// RFC-688 (RFC-294 S15 batch 7a) — the store of the manual question open (the use case is `../createManualQuestionOpen.ts`),
// implemented in `infrastructure/manualQuestionOpenWriter.ts`:
//   · the serializable runner — HEAD a7c921f7f's one `databaseSessionFor(db).serializable` of the writer, opened with the
//     session below, whose members are one HEAD call each (the task context read, the decision journal's begin and mark,
//     the question insert, the gate-opened event);
//   · the after-commit publication of that event.
// The use case reads, decides and throws inside the runner's callback; the members decide nothing.

import type { TaskStatus } from '@agent-workflow/shared'
import type { CanonicalHumanGateRequest } from '../../domain/canonicalGateRequest'
import type {
  CollaborationEventFamily,
  CollaborationGateRefV1,
} from '../../domain/collaborationCommittedEvent'
import type { HumanGateOperationSnapshot } from '../../domain/humanGateOperation'
import type {
  ManualQuestionOpenManifest,
  ManualQuestionProjection,
} from '../../domain/manualQuestionOpen'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import type { BegunHumanGateOperation } from './humanGateOperationStore'

export interface CreateManualQuestionOpenInput {
  readonly taskId: string
  readonly title: string
  readonly body: string
  readonly targetNodeId: string
  readonly actorUserId: string
  readonly now?: number
}

export interface CreatedManualQuestionOpen {
  readonly id: string
  readonly operation: HumanGateOperationSnapshot
  readonly manifest: ManualQuestionOpenManifest
  readonly eventRefs: readonly CommittedEventRef[]
}

/** The committed `collaboration.human-gate-opened.v1` event the open appends in its transaction. */
export type ManualQuestionOpenedEvent = Readonly<{
  family: CollaborationEventFamily
  gate: CollaborationGateRefV1
  occurredAt: number
  identity: Readonly<{ operationRef: string }>
}>

/**
 * The open's statements inside its one serializable transaction: each member is one call of HEAD's transaction
 * callback, verbatim (a task-execution participant call, a decision journal call, the insert or the event append).
 */
export interface ManualQuestionOpenSession {
  /** The task's status and lifecycle revision (task-execution's gate context on this transaction; empty when gone). */
  taskContexts(
    taskId: string,
  ): Promise<readonly Readonly<{ status: TaskStatus; lifecycleEventRevision: number }>[]>
  /** The decision journal's begin (an operation, or the one its idempotency key replays). */
  beginOperation(
    input: Readonly<{
      operationId: string
      request: CanonicalHumanGateRequest
      idempotencyKey: string
      now: number
    }>,
  ): Promise<BegunHumanGateOperation>
  /** Inserts the manual question's entry. */
  insertQuestion(question: ManualQuestionProjection): Promise<void>
  /** The decision journal's `preparing` → `prepared` with the manifest. */
  markOperationPrepared(
    input: Readonly<{
      operationId: string
      expectedClaimEpoch: number
      manifestJson: string
      now: number
    }>,
  ): Promise<HumanGateOperationSnapshot>
  /** Appends the gate-opened committed event. */
  appendOpenedEvent(event: ManualQuestionOpenedEvent): Promise<CommittedEventRef | null>
}

/** The manual question open's store: its serializable runner and the after-commit publication. */
export interface ManualQuestionOpenStore {
  /** Opens the open's serializable transaction with its session (PostgreSQL replays it on 40001). A throw rolls back. */
  serializable<T>(body: (session: ManualQuestionOpenSession) => Promise<T>): Promise<T>
  /** Hands committed events to the after-commit pump of the database the open committed on. */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
}
