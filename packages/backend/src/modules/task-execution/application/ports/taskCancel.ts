// RFC-692 (RFC-294 S15 batch 8) — the ports of the task cancel (`application/taskCancel.ts`, moved from
// `infrastructure/childTaskLifecycleParticipant.ts` at HEAD 1ac7db6). Everything the use case takes from persistence, the
// review mutation queue, the runtime registry and the event pump is here, implemented in
// `infrastructure/taskCancelStore.ts`:
//   · the review mutation slot (the process-local per-task FIFO it shares with review writes; reserved synchronously);
//   · the reads on the root handle before the slot is entered (the prune source and the prune decision);
//   · the serializable runner, which opens the session on HEAD's primitive (`withSerializableTaskExecution`; PostgreSQL
//     replays the whole callback on a serialization failure), whose members are one HEAD statement or write protocol call
//     each;
//   · the runtime stop surface (the task driver registry's tokens, stop request and wait), the ownership reads and marks,
//     and the after-commit publication of committed events.
import type { NodeRunStatus, TaskStatus } from '@agent-workflow/shared'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import type { OwnershipToken, OwnershipTuple } from '../../domain/ownership'
import type { TaskStopCause } from '../../domain/sourceTermination'
import type { TaskNodeChangeV1 } from '../../domain/taskLifecycleCommittedEvent'
import type {
  TerminalWorkspacePruneCandidate,
  TerminalWorkspacePruneDecision,
} from '../../domain/terminalWorkspacePrune'
import type { TerminalizeTaskExecutionIntentsInput } from '../terminalizeExecutionIntent'
import type { TaskOwnershipPersistence } from './taskOwnershipPersistence'

/** What the cancel reads before its transaction to ask the prune policy (`LIMIT 1`; empty when the task is gone). */
export type TaskCancelPruneSource = Omit<TerminalWorkspacePruneCandidate, 'taskId'>

/** The task row the cancel transaction reads first. */
export interface TaskCancelTaskRow {
  readonly status: TaskStatus
  readonly lifecycleEventRevision: number
  readonly errorSummary: string | null
}

/** The task's execution owner row (every column; the cancel reads these and hands the row to the stop surface). */
export interface TaskCancelOwnerRow extends OwnershipTuple {
  readonly state: string
  readonly revision: number
}

/** A node run the cancel transaction settles. */
export interface TaskCancelRunRow {
  readonly id: string
  readonly nodeId: string
  readonly status: NodeRunStatus
}

/** The cancel's status CAS: the task row to `canceled`, with the prune claim when the policy decided to prune. */
export interface TaskCancelStatusWrite {
  readonly taskId: string
  /** The status the transaction read (the CAS predicate). */
  readonly from: TaskStatus
  readonly now: number
  readonly errorSummary: string
  readonly errorMessage: string
  readonly prune: TerminalWorkspacePruneDecision
  readonly lifecycleEventRevision: number
}

/** The identity a task command's committed event carries (the lifecycle event helper's identity, structurally). */
export interface TaskCancelEventIdentity {
  readonly operationRef?: string
  readonly eventGroupId?: string
  readonly eventGroupOrdinal?: number
  readonly correlationRef?: string | null
  readonly causationRef?: string | null
}

/** The `task.lifecycle-transitioned.v1` event the cancel appends in its transaction. */
export interface TaskCancelLifecycleTransitionEvent {
  readonly taskId: string
  readonly lifecycleRevision: number
  readonly previousStatus: TaskStatus
  readonly status: TaskStatus
  readonly errorSummary: string | null
  readonly nodeChanges?: readonly TaskNodeChangeV1[]
  readonly workspacePruneClaim?: Readonly<{ claimedAt: string; cause: string }> | null
  readonly occurredAt: number
  readonly identity?: TaskCancelEventIdentity
}

/**
 * The cancel's statements inside its serializable transaction: each member is one statement (or one write protocol
 * call) of HEAD's transaction callback, verbatim; the use case decides. Reads hand back the pending query itself (it runs
 * when awaited).
 */
export interface TaskCancelSession {
  /** T1: the task's status, lifecycle revision and error summary (`LIMIT 1`). */
  findTask(taskId: string): PromiseLike<readonly TaskCancelTaskRow[]>
  /** T2: stamp the cascade origin on a task a parent cascade found already `canceled` (`WHERE status = 'canceled'`). */
  stampCascadeOrigin(taskId: string, errorMessage: string): PromiseLike<unknown>
  /** T3: the task's execution owner rows. */
  findOwner(taskId: string): PromiseLike<readonly TaskCancelOwnerRow[]>
  /** T4: revoke the exact claimed owner (`terminal-control-cancel`); the new revision, empty when it moved. */
  revokeOwner(
    owner: TaskCancelOwnerRow,
    updatedAt: number,
  ): PromiseLike<readonly Readonly<{ revision: number }>[]>
  /** T5: the status CAS to `canceled`; the task id, empty when the task moved (or the prune claim was already taken). */
  cancelStatus(input: TaskCancelStatusWrite): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** T6: the task's node runs in a cancelable status (no `ORDER BY`: the read's own order). */
  listCancelableRuns(taskId: string): PromiseLike<readonly TaskCancelRunRow[]>
  /** T7: the node run's status CAS to `canceled` (the node-run write protocol; it refuses a moved run itself). */
  cancelRun(run: TaskCancelRunRow, finishedAt: number, errorMessage: string): Promise<void>
  /** T8: terminalize the task's execution intents (the intent terminal sequence). */
  terminalizeIntents(input: TerminalizeTaskExecutionIntentsInput): Promise<void>
  /** T9: the task's children in a cancelable status (no `ORDER BY`: the read's own order). */
  listCancelableChildren(taskId: string): PromiseLike<readonly Readonly<{ id: string }>[]>
  /** T10: append the lifecycle transition's committed event. */
  appendLifecycleTransition(
    input: TaskCancelLifecycleTransitionEvent,
  ): Promise<CommittedEventRef | null>
}

/** Opens the cancel's serializable transaction with its session (a throw in the body rolls back). */
export interface TaskCancelTransactions {
  serializable<T>(body: (session: TaskCancelSession) => Promise<T>): Promise<T>
}

/** The reads on the root handle before the cancel enters its slot. */
export interface TaskCancelReads {
  /** R1: what the prune policy reads (`LIMIT 1`; empty when the task is gone). */
  pruneSource(taskId: string): PromiseLike<readonly TaskCancelPruneSource[]>
  /** P1: the session's terminal workspace prune policy on a task about to be canceled (fail-open). */
  pruneDecision(candidate: TerminalWorkspacePruneCandidate): Promise<TerminalWorkspacePruneDecision>
}

/** The review mutation queue's per-task FIFO, reserved synchronously (the position is fixed at the call). */
export interface TaskCancelMutationSlots {
  reserve(taskId: string): <T>(work: () => Promise<T>) => Promise<T>
}

/**
 * The task driver registry's stop surface: the token of the task's live driver (or of a claimed owner row), the sticky
 * stop request and the wait for the driver to stop.
 */
export interface TaskCancelStopPort<TTicket = unknown> {
  tokenForTask(taskId: string): OwnershipToken | null
  tokenForOwner(owner: OwnershipTuple): OwnershipToken | null
  requestStop(token: OwnershipToken, cause: TaskStopCause): TTicket
  awaitStopped(ticket: TTicket): Promise<unknown>
}

/** The cancel's whole dependency surface (built by `createTaskCancelDependencies`). */
export interface TaskCancelDependencies {
  readonly slots: TaskCancelMutationSlots
  readonly reads: TaskCancelReads
  readonly transactions: TaskCancelTransactions
  readonly stop: TaskCancelStopPort
  readonly ownership: Pick<TaskOwnershipPersistence, 'read' | 'markRecoveryRequired'>
  /** Hands committed events to the after-commit pump (after the transaction that wrote them). */
  publishAfterCommit(eventRefs: readonly CommittedEventRef[]): Promise<boolean>
}

/**
 * 取消的测试接缝。**生产一律不传**。
 */
export interface TaskCancelOptions {
  /**
   * 取消 CAS 之前的注入点。只有锁「CAS 被别的生命周期写者持续挤掉时必须报 starved、
   * 而不是把失败当成功」的那条回归判据传。
   */
  readonly beforeStatusCas?: () => void | Promise<void>
}

/** The cancel's cause (the `children` port's vocabulary). */
export type TaskCancelCause =
  | Readonly<{ readonly kind: 'user' }>
  | Readonly<{ readonly kind: 'parent-cascade'; readonly parentTaskId: string }>
  | Readonly<{
      readonly kind: 'resource-reaped'
      readonly summary: string
      readonly message: string
    }>
