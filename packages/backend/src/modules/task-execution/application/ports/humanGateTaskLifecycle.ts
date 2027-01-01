import type { PreparedHumanGateRef } from '../../domain/humanGateContinuation'
import type { TaskExecutionPostCommitEventRef } from '../../domain/postCommitEventRef'
import type { OwnershipToken } from '../../domain/ownership'
import type { TaskRuntimeLifecyclePersistence } from './taskRuntimeLifecyclePersistence'

export interface HumanGateTaskParkResult {
  readonly taskRevision: number
  readonly gateRevision: number
  readonly nodeProjectionDigest: string
  readonly committedEventRef: string
  readonly eventRefs: readonly TaskExecutionPostCommitEventRef[]
}

/** Named cross-context atomic operations. Provider adapters compose the task,
 * ownership, collaboration gate and committed-event participants privately. */
export interface HumanGateTaskLifecycle {
  parkPrepared(input: {
    readonly prepared: PreparedHumanGateRef
    readonly token?: OwnershipToken
    readonly now: number
  }): Promise<HumanGateTaskParkResult>
  /**
   * Another question or review stopped the task again after a person had answered the one before, and before that
   * answer was carried on (the drive before it still had nodes at work). The answer goes first: the task leaves its
   * stop, in the state the answer had put it in. The other gate stays open, and the task stops for it again when
   * nothing else is left to do. False if the task does not wait for a person, or no accepted answer waits to be
   * carried on by this continuation.
   */
  releaseForAcceptedDecision(input: {
    readonly taskId: string
    readonly continuationRef: string
    readonly now: number
  }): Promise<boolean>
  /**
   * Consume the task's obligations to stop for a manual question, and park it if one of those questions is still open.
   * `dueOnly` leaves the obligation of a question that cannot be dispatched yet for a later check: its node still owes
   * another question its rerun, or is at work itself, and a task that stopped here would never get to the end of that.
   * The page of a workgroup says why it stopped, and what a person can do: send the question, or first let the leader
   * repeat its turn. `reasonWritten`: the group's turns stopped it themselves and have written why.
   */
  settleManualQuestionParks(input: {
    readonly taskId: string
    readonly token?: OwnershipToken
    readonly now: number
    readonly dueOnly?: boolean
    readonly reasonWritten?: boolean
  }): Promise<
    Readonly<{
      parked: boolean
      taskRevision: number | null
      operationIds: readonly string[]
      eventRefs: readonly TaskExecutionPostCommitEventRef[]
    }>
  >
  /** `dueOnly` as above: the obligation of a question that cannot be dispatched yet does not stand in the way. */
  trySetWhenNoManualQuestionParks(
    input: Parameters<TaskRuntimeLifecyclePersistence['trySet']>[0] & {
      readonly dueOnly?: boolean
    },
  ): Promise<
    Readonly<{ kind: 'settled'; won: boolean }> | Readonly<{ kind: 'manual-question-pending' }>
  >
}
