// RFC-395 II-b W0: T implements the participant; N consumes its generations. Dormant.
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import type {
  TaskExecutionGeneration,
  TaskExecutionGenerationCause,
} from '../../domain/taskExecutionGeneration'

export interface OpenTaskExecutionGeneration {
  readonly taskId: string
  readonly cause: TaskExecutionGenerationCause
  /** Stable operation identity; replay returns the original row, including its time. */
  readonly operationRef: string
  readonly previousGenerationSeq: number
  readonly createdAt: number
}

export interface TaskExecutionGenerationsParticipantInTx {
  /** Caller holds the task root lock. Allocate above every persisted generation,
   * and write the new runs and affected selections in this same transaction.
   * Reject a stale predecessor or an operationRef reused with different facts;
   * an identical replay returns its original generation. Never advance this axis
   * for an ordinary mint, attempt increment, or daemon ownership generation.
   */
  openGeneration(
    tx: PersistenceTx,
    input: OpenTaskExecutionGeneration,
  ): Promise<TaskExecutionGeneration>
}
