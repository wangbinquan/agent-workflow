import type { WorkgroupTaskRoomClarifyParticipantInTx } from '../public/commands'
import type { WorkgroupTaskRoomTaskParticipantInTx } from '../application/ports/workgroupTaskRoom'
import { createWorkgroupTaskRoomTaskParticipantInTx } from '../infrastructure/workgroupTaskRoomTaskParticipant'
import type { TaskExecutionTransaction } from '../infrastructure/ownedTaskExecution'
import type { TaskMembershipSeedInTx } from '../application/ports/taskMemberAdmission'
import type { TaskMembershipSubquery } from '../infrastructure/taskAuthorization'

/**
 * RFC-359 W4-D19a —— 工作组任务房里 TaskExecution 那一半的参与者工厂：一份装配，两个 provider 共用。
 * Collaboration 的那一半由 bootstrap 注入，两半共用调用方持有的同一笔事务。
 */
export interface WorkgroupTaskRoomClarifyParticipantFactory {
  inTransaction(transaction: TaskExecutionTransaction): WorkgroupTaskRoomClarifyParticipantInTx
}

export interface WorkgroupTaskRoomTaskParticipantFactory {
  inTransaction(transaction: TaskExecutionTransaction): WorkgroupTaskRoomTaskParticipantInTx
}

export function composeWorkgroupTaskRoomTaskParticipantFactory(input: {
  readonly collaboration: WorkgroupTaskRoomClarifyParticipantFactory
  /** RFC-658: collaboration's member rows (the room adds its human members), bound to the same transaction. */
  readonly seedMembers: TaskMembershipSeedInTx
  /** RFC-676: collaboration's member task ids subquery (the room's visibility checks). */
  readonly memberTaskIds: TaskMembershipSubquery
}): WorkgroupTaskRoomTaskParticipantFactory {
  return Object.freeze({
    inTransaction: (transaction: TaskExecutionTransaction) =>
      createWorkgroupTaskRoomTaskParticipantInTx(
        transaction,
        input.collaboration.inTransaction(transaction),
        input.seedMembers(transaction),
        input.memberTaskIds,
      ),
  })
}
