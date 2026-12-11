// RFC-359 W4-D26 —— 手工提问的开启写面：一份实现，两个引擎共用。
//
// 合一前 `sqliteManualQuestionOpenWriter.ts` 走 `SqliteHumanGateOperationStore` 的
// `beginTx` / `markPreparedTx` 记账，`postgresqlManualQuestionOpenWriter.ts` 把这两步**内联重写**
// 成裸 INSERT + UPDATE：不查幂等键回放、claimEpoch 恒写 1、也不比 requestHash。正典取 SQLite 的
// 记账语义，而它早有中立副本 `DatabaseHumanGateOperationJournal`——直接用，PG 侧顺带补齐这三条。
//
// 事务用中立 `serializable`：SQLite 是 BEGIN IMMEDIATE（本来就全库独占），PG 抬到 SERIALIZABLE 并按
// 40001 重放，与合一前两侧各自的隔离级别逐字相同。
//
// RFC-688 (RFC-294 S15 batch 7a): the open's judgement and assembly moved to the application use case
// (`application/createManualQuestionOpen.ts`); this file is its store (`application/ports/manualQuestionOpenWriter.ts`):
//   · the serializable runner forwards, inline, to HEAD a7c921f7f's `databaseSessionFor(db).serializable` and opens the
//     session on that transaction;
//   · the session: each member is one call of HEAD's transaction callback, verbatim (the decision journal stays here);
//   · the after-commit publication on the root handle.
// The session has its own factory, apart from the question board's: the unique-insert scan (`rfc359-w8-t29`) takes a
// function with a `tx` parameter as one scope, and this insert has no `onConflictDo*`.
// It decides nothing: no business error is built or thrown here.

import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'

import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type {
  ManualQuestionOpenSession,
  ManualQuestionOpenStore,
} from '../application/ports/manualQuestionOpenWriter'
import { appendHumanGateOpenedCommittedEvent } from './collaborationCommittedEvents'
import type { HumanGateOperationJournal } from './humanGateOperationJournal'

/** The open's statements on its one serializable transaction. */
export function createManualQuestionOpenSession(
  tx: PersistenceTx,
  journal: HumanGateOperationJournal,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ManualQuestionOpenSession {
  return Object.freeze<ManualQuestionOpenSession>({
    taskContexts(taskId) {
      return taskExecutionParticipants
        .createTaskGateQueries(tx)
        .listContexts([taskId])
        .then((rows) =>
          rows.map((row) => ({
            status: row.status,
            lifecycleEventRevision: row.lifecycleEventRevision,
          })),
        )
    },
    beginOperation(begin) {
      return journal.beginTx({ tx, ...begin })
    },
    async insertQuestion(question) {
      const { taskQuestions } = tablesOf(tx)
      await insertOne(tx, taskQuestions, question)
    },
    markOperationPrepared(prepared) {
      return journal.markPreparedTx({ tx, ...prepared })
    },
    appendOpenedEvent(event) {
      return appendHumanGateOpenedCommittedEvent(tx, event)
    },
  })
}

/** The open's store on the root handle: the runner forwards inline to HEAD's primitive and opens the session. */
export function createManualQuestionOpenStore(
  input: Readonly<{
    db: PersistenceDb
    journal: HumanGateOperationJournal
    taskExecutionParticipants: TaskExecutionParticipantBindings
  }>,
): ManualQuestionOpenStore {
  const db = input.db
  return Object.freeze<ManualQuestionOpenStore>({
    serializable: <T>(body: (session: ManualQuestionOpenSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).serializable(async (tx) =>
        body(createManualQuestionOpenSession(tx, input.journal, input.taskExecutionParticipants)),
      ),
    publishAfterCommit(eventRefs) {
      return publishCommittedEventsAfterCommit(db, eventRefs)
    },
  })
}
