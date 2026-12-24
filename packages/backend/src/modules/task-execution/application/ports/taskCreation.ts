import type { TaskCreationInput, TaskCreationReceipt } from '../../domain/taskCreation'

export interface TaskCreationParticipantInTx {
  create(input: TaskCreationInput): Promise<TaskCreationReceipt>
}
