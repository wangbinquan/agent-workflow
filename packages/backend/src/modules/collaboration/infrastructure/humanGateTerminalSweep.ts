import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
// RFC-359 W4-B3 —— 任务终态时的人工门清扫（澄清轮次封存 / 作废 + 挂起 run 取消 + node-statuses committed event）：
// 一份实现，两个 provider 共用。SQLite 此前经 dbTxSync + 同步 committed-event 参与者，PG 经 SERIALIZABLE；现在同走统一写事务。
// RFC-693 (RFC-294 S15 batch 11): the sweep is application's (`application/humanGateTerminalSweep.ts`). This file keeps
// the transaction runner (forwarding inline to `databaseSessionFor(db).transaction`), the session (each member one call
// of HEAD fccd590's transaction callback, verbatim) and the command's binding factory, whose signature the daemon, the
// composition root and the behaviour suites keep. It decides nothing.

import { createClarifyAnswerWritePort } from './clarifyAnswerWrite'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq } from 'drizzle-orm'

import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { sweepTerminalHumanGates } from '../application/humanGateTerminalSweep'
import type {
  HumanGateTerminalSweepCommand,
  HumanGateTerminalSweepDependencies,
  HumanGateTerminalSweepSession,
} from '../application/ports/humanGateTerminalSweep'

/** The sweep's statements on its one transaction. The read hands back the pending query itself. */
export function createHumanGateTerminalSweepSession(
  db: PersistenceDb,
  tx: PersistenceTx,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): HumanGateTerminalSweepSession {
  return Object.freeze<HumanGateTerminalSweepSession>({
    openRounds(taskId) {
      const { clarifyRounds } = tablesOf(tx)
      return tx
        .select({
          id: clarifyRounds.id,
          kind: clarifyRounds.kind,
          intermediaryNodeId: clarifyRounds.intermediaryNodeId,
          intermediaryNodeRunId: clarifyRounds.intermediaryNodeRunId,
        })
        .from(clarifyRounds)
        .where(and(eq(clarifyRounds.taskId, taskId), eq(clarifyRounds.status, 'awaiting_human')))
    },
    humanGate() {
      return taskExecutionParticipants.createHumanGatePersistenceParticipantInTx(tx)
    },
    transitionRound(input) {
      return createClarifyAnswerWritePort(db).transition(input, tx)
    },
    appendNodeStatusEvent(input) {
      return taskExecutionParticipants.createTaskNodeStatusEventsParticipantInTx(tx).append(input)
    },
  })
}

/** The sweep's dependencies on the root handle: the runner forwards inline to HEAD's primitive and opens the session. */
export function createHumanGateTerminalSweepDependencies(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): HumanGateTerminalSweepDependencies {
  return Object.freeze<HumanGateTerminalSweepDependencies>({
    transaction: <T>(body: (session: HumanGateTerminalSweepSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).transaction(async (tx) =>
        body(createHumanGateTerminalSweepSession(db, tx, taskExecutionParticipants)),
      ),
    publishAfterCommit(eventRefs) {
      return publishCommittedEventsAfterCommit(db, eventRefs)
    },
  })
}

/** The terminal sweep command (the task-lifecycle consumer runs it): the use case on this handle's dependencies. */
export function createHumanGateTerminalSweepCommand(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): HumanGateTerminalSweepCommand {
  return {
    run(input) {
      return sweepTerminalHumanGates(
        createHumanGateTerminalSweepDependencies(db, taskExecutionParticipants),
        input,
      )
    },
  }
}
