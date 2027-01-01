import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { HumanGatePersistenceParticipantInTx } from '@/modules/task-execution/public/participants'
import { DatabaseHumanGateOperationJournal } from './humanGateOperationJournal'
import { DatabaseHumanGateOpenParticipantInTx } from './humanGateOpenParticipant'

/** One journal per task lifecycle persistence; participants stay inside its transaction. */
export function createHumanGateOpenParticipantScope(input: {
  // RFC-654: the journal takes its task lock and the projection its gate-opened text event from this participant.
  readonly taskPersistenceInTransaction: (
    tx: PersistenceTx,
  ) => Pick<HumanGatePersistenceParticipantInTx, 'lockTask' | 'appendTextEvent'>
  readonly historyRestrictions: ConstructorParameters<typeof DatabaseHumanGateOperationJournal>[1]
}) {
  const journal = new DatabaseHumanGateOperationJournal(
    input.taskPersistenceInTransaction,
    input.historyRestrictions,
  )
  return {
    inTransaction: (
      tx: PersistenceTx,
      participants: {
        readonly mint: ConstructorParameters<typeof DatabaseHumanGateOpenParticipantInTx>[2]
        readonly lifecycle: ConstructorParameters<typeof DatabaseHumanGateOpenParticipantInTx>[3]
        readonly consumedInputs: ConstructorParameters<
          typeof DatabaseHumanGateOpenParticipantInTx
        >[4]
        readonly nodeRuns: ConstructorParameters<typeof DatabaseHumanGateOpenParticipantInTx>[5]
        readonly tasks: ConstructorParameters<typeof DatabaseHumanGateOpenParticipantInTx>[6]
      },
    ) =>
      new DatabaseHumanGateOpenParticipantInTx(
        tx,
        journal,
        participants.mint,
        participants.lifecycle,
        participants.consumedInputs,
        participants.nodeRuns,
        participants.tasks,
        input.historyRestrictions,
        input.taskPersistenceInTransaction(tx),
      ),
  }
}
