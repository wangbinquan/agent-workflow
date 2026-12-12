// RFC-693 (RFC-294 S15 batch 11) — the quick clarify decision's adapters (`application/ports/clarifyDecision.ts`; the use
// cases are `application/clarify/clarifyDecision.ts`), moved from HEAD fccd590's `infrastructure/clarifyDecision.ts`:
//   · the reads on the root handle: each member is one statement of HEAD's replay and preparation, verbatim, handed back
//     as is;
//   · the session on the answer seal's transaction (the decision participant opens it on the transaction the seal session
//     hands it): each member is one call of HEAD's `acceptTx` body — the decision journal (stateless, built per call with
//     the ports the member is given, as RFC-689's question dispatch session builds it), task-execution's node-run read and
//     gate decision participant (built in the member, on the transaction, where HEAD built them) and the committed
//     decision event.
// It decides nothing: no business error is built or thrown here.
import { and, desc, eq, isNotNull } from 'drizzle-orm'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type {
  ClarifyDecisionDependencies,
  ClarifyDecisionJournalPorts,
  ClarifyDecisionReads,
  ClarifyDecisionSession,
} from '../../application/ports/clarifyDecision'
import { appendHumanGateDecisionCommittedEvent } from '../collaborationCommittedEvents'
import { DatabaseHumanGateOperationJournal } from '../humanGateOperationJournal'
import type { TaskExecutionParticipantBindings } from '../taskExecutionParticipantBindings'

/** The decision's reads on the root handle. Statement reads hand back the pending query (it runs when awaited). */
export function createClarifyDecisionReads(db: PersistenceDb): ClarifyDecisionReads {
  return Object.freeze<ClarifyDecisionReads>({
    decisionOperations(taskId, gateRef) {
      const { collaborationGateOperations } = tablesOf(db)
      return db
        .select()
        .from(collaborationGateOperations)
        .where(
          and(
            eq(collaborationGateOperations.taskId, taskId),
            eq(collaborationGateOperations.gateKind, 'clarify'),
            eq(collaborationGateOperations.gateRef, gateRef),
            eq(collaborationGateOperations.operationKind, 'decide'),
          ),
        )
        .orderBy(desc(collaborationGateOperations.createdAt))
    },
    latestGateRevisions(gateRef) {
      const { collaborationGateOperations } = tablesOf(db)
      return db
        .select({ revision: collaborationGateOperations.resultGateRevision })
        .from(collaborationGateOperations)
        .where(
          and(
            eq(collaborationGateOperations.gateKind, 'clarify'),
            eq(collaborationGateOperations.gateRef, gateRef),
            isNotNull(collaborationGateOperations.resultGateRevision),
          ),
        )
        .orderBy(desc(collaborationGateOperations.resultGateRevision))
        .limit(1)
    },
  })
}

/** The decision journal on this transaction (stateless: the deployment's task lock and history restriction port). */
function decisionJournalOf(
  journal: ClarifyDecisionJournalPorts,
): DatabaseHumanGateOperationJournal {
  return new DatabaseHumanGateOperationJournal(journal.taskLock, journal.historyRestrictions)
}

/** The decision participant's statements on the seal's transaction. */
export function createClarifyDecisionSession(
  tx: PersistenceTx,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
): ClarifyDecisionSession {
  return Object.freeze<ClarifyDecisionSession>({
    latestGateRevision(journal, gateRef) {
      return decisionJournalOf(journal).latestGateRevisionTx({ tx, gateKind: 'clarify', gateRef })
    },
    beginOperation(journal, begin) {
      return decisionJournalOf(journal).beginTx({ tx, ...begin })
    },
    markOperationPrepared(journal, prepared) {
      return decisionJournalOf(journal).markPreparedTx({ tx, ...prepared })
    },
    commitOperation(journal, commit) {
      return decisionJournalOf(journal).commitTx({ tx, ...commit })
    },
    completeOperation(journal, complete) {
      return decisionJournalOf(journal).completeTx({ tx, ...complete })
    },
    humanGateProjection(runIds) {
      return taskExecutionParticipants.createNodeRunQueries(tx).humanGateProjection(runIds)
    },
    acceptGateDecision(input) {
      return taskExecutionParticipants
        .createTaskDecisionParticipantInTx(tx)
        .acceptGateDecisionTx(input)
    },
    appendDecisionEvent(input) {
      return appendHumanGateDecisionCommittedEvent(tx, input)
    },
  })
}

/** The decision's dependencies on the caller's handle (the automatic dispatch's dependencies build one per call). */
export function createClarifyDecisionDependencies(
  input: Readonly<{
    db: PersistenceDb
    taskExecutionParticipants: TaskExecutionParticipantBindings
  }>,
): ClarifyDecisionDependencies {
  return Object.freeze<ClarifyDecisionDependencies>({
    reads: createClarifyDecisionReads(input.db),
    session: (tx) => createClarifyDecisionSession(tx, input.taskExecutionParticipants),
  })
}
