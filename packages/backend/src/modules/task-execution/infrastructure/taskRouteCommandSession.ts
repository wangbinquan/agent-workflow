// RFC-681 (RFC-294 S15 batch 4a) — the task route commands' persistence and workspace adapters
// (`application/ports/taskRouteCommands.ts`; the use cases are in `application/taskRoutes/`):
//   · the transaction runner: each member forwards, inline, to the primitive HEAD 68a8a1b0's `taskRouteOperations.ts`
//     called (`databaseSessionFor(db).snapshotRead`, `withSerializableTaskExecution`,
//     `withTaskExecutionAggregateWrite`) and opens the session on that transaction;
//   · the session: each member is one statement (or one participant call) of HEAD's transaction callbacks, verbatim;
//   · the reads outside the transactions, on the root handle, and the continuation's workspace effects (the rollback
//     target carries no database handle, so the reset journals nothing, as in HEAD);
//   · the after-commit publication.
// It decides nothing: no business error is built or thrown here. RFC-694: the history executable check and the trigger
// preflight decide in application (`application/taskHistoryExecutable.ts`, `application/taskRoutes/taskRouteGates.ts`);
// the session composes the history check's statements (`infrastructure/taskHistoryExecutableSession.ts`, the one
// implementation) and the reads carry the frozen trigger row.
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import { killStaleRunProcessTree } from '@/platform/execution/local/process'
import { createLogger } from '@/platform/logging/logger'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type {
  TaskRouteCommandReads,
  TaskRouteCommandSession,
  TaskRouteCommandStore,
  TaskRouteCommandTransactions,
  TaskRouteContinuationEffects,
} from '../application/ports/taskRouteCommands'
import type { WorkflowExecutionQueriesFactory } from './executionResourceReads'
import { loadRollbackTargetFrom, rollbackNodeRunWorktrees } from './nodeRollback'
import type { WorkspaceGitOperations } from '@/modules/source-control/public/participants'
import { createNodeRunMintParticipantInTx } from './nodeRunMintParticipant'
import { createNodeRunQueries } from './nodeRunQueries'
import { withTaskExecutionAggregateWrite } from './ownedTaskExecution'
import { createRunSelectionReader } from './runSelection/table/reader'
import {
  appendTaskLifecycleTransitionCommittedEvent,
  appendTaskNodeStatusesCommittedEvent,
} from './taskLifecycleCommittedEvents'
import { withSerializableTaskExecution } from './taskLifecycleTransaction'
import {
  createTaskDefinitionWriteParticipantInTx,
  taskAggregateWrite,
} from './taskDefinitionWriteParticipant'
import { createTaskHistoryExecutableSession } from './taskHistoryExecutableSession'
import { taskReadColumns } from './taskRepositorySql'
import { DrizzleTaskRollbackQueries } from './taskRollbackQueries'
import { createWorkflowSyncPreviewReads } from './workflowSyncPreviewReads'

const log = createLogger('task-execution.postgresql-task-routes')

/** The task route commands' statements on one transaction. Reads hand back the pending query (it runs when awaited). */
export function createTaskRouteCommandSession(
  tx: PersistenceTx,
  historyRestrictions: HistoryRestrictionPort,
): TaskRouteCommandSession {
  return Object.freeze<TaskRouteCommandSession>({
    ...createTaskHistoryExecutableSession(tx, historyRestrictions),
    findTaskRun(taskId, nodeRunId) {
      const { nodeRuns } = tablesOf(tx)
      return tx
        .select({ id: nodeRuns.id })
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, taskId), eq(nodeRuns.id, nodeRunId)))
        .limit(1)
    },
    listRunsWithCheckpoints(taskId) {
      return createNodeRunQueries(tx).listWithCheckpoints({ taskId })
    },
    interruptForRetry(input) {
      const { tasks } = tablesOf(tx)
      return tx
        .update(tasks)
        .set({
          status: 'interrupted',
          finishedAt: input.now,
          lifecycleEventRevision: sql`${tasks.lifecycleEventRevision} + 1`,
        })
        .where(
          and(
            eq(tasks.id, input.taskId),
            eq(tasks.status, input.expectedStatus),
            eq(tasks.lifecycleEventRevision, input.expectedLifecycleRevision),
            // 重试的 `assertNotSourceTerminated` 是快失败门（给得出对的错误码）；栅栏进谓词
            // 才是真判据——否则栅栏在读到写之间落下时重试仍会得手。
            isNull(tasks.sourceTerminationFence),
          ),
        )
        .returning({ revision: tasks.lifecycleEventRevision })
    },
    appendLifecycleTransition(input) {
      return appendTaskLifecycleTransitionCommittedEvent(tx, input)
    },
    lockTaskAggregate(taskId) {
      return taskAggregateWrite.lockTaskAggregateRoot(tx, taskId)
    },
    mintNodeRun(input) {
      return createNodeRunMintParticipantInTx(tx).mint(input)
    },
    appendNodeStatuses(input) {
      return appendTaskNodeStatusesCommittedEvent(tx, input)
    },
    syncDefinition(input) {
      return createTaskDefinitionWriteParticipantInTx(tx).syncWorkflow(input)
    },
  })
}

/** The commands' transaction runner: each member forwards inline to HEAD's primitive and opens the session. */
export function createTaskRouteCommandTransactions(
  dependencies: Readonly<{ db: PersistenceDb; historyRestrictions: HistoryRestrictionPort }>,
): TaskRouteCommandTransactions {
  return Object.freeze<TaskRouteCommandTransactions>({
    snapshotRead: <T>(body: (session: TaskRouteCommandSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(dependencies.db).snapshotRead(async (tx) =>
        body(createTaskRouteCommandSession(tx, dependencies.historyRestrictions)),
      ),
    serializable: <T>(body: (session: TaskRouteCommandSession) => Promise<T>): Promise<T> =>
      withSerializableTaskExecution(dependencies.db, async (tx) =>
        body(createTaskRouteCommandSession(tx, dependencies.historyRestrictions)),
      ),
    aggregateWrite: <T>(body: (session: TaskRouteCommandSession) => Promise<T>): Promise<T> =>
      withTaskExecutionAggregateWrite(dependencies.db, async (tx) =>
        body(createTaskRouteCommandSession(tx, dependencies.historyRestrictions)),
      ),
  })
}

/**
 * The commands' reads on the root handle. The task detail projection and the workflow identity are the read adapter's
 * (`taskRouteReads.ts`; RFC-682: the composition hands them in, the identity through the application's built-in
 * candidate read).
 */
export function createTaskRouteCommandReads(
  dependencies: Readonly<{
    db: PersistenceDb
    createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
    loadTask: TaskRouteCommandReads['loadTask']
    workflowIdentity: TaskRouteCommandReads['workflowIdentity']
  }>,
): TaskRouteCommandReads {
  const db = dependencies.db
  return Object.freeze<TaskRouteCommandReads>({
    loadTask: dependencies.loadTask,
    findTaskRow(taskId) {
      const { tasks } = tablesOf(db)
      return db.select(taskReadColumns(db)).from(tasks).where(eq(tasks.id, taskId)).limit(1)
    },
    workflowIdentity: dependencies.workflowIdentity,
    workflowVersions(workflowId) {
      return dependencies
        .createWorkflowExecutionQueries(db)
        .summaries([workflowId])
        .then((rows) => rows.map((row) => ({ version: row.version })))
    },
    callRowStatus(callRowId) {
      const { nodeRuns } = tablesOf(db)
      return db
        .select({ status: nodeRuns.status })
        .from(nodeRuns)
        .where(eq(nodeRuns.id, callRowId))
        .limit(1)
    },
    listRunsWithCheckpoints(taskId) {
      return createNodeRunQueries(db).listWithCheckpoints({ taskId })
    },
    runSelection: () => createRunSelectionReader(db),
    producedPorts(nodeRunIds) {
      const { nodeRunOutputs } = tablesOf(db)
      return db
        .select({ nodeRunId: nodeRunOutputs.nodeRunId, portName: nodeRunOutputs.portName })
        .from(nodeRunOutputs)
        .where(inArray(nodeRunOutputs.nodeRunId, [...nodeRunIds]))
    },
    frozenTrigger(taskId) {
      const { tasks } = tablesOf(db)
      return db
        .select({
          workflowSnapshot: taskReadColumns(db).workflowSnapshot,
          refClosureJson: taskReadColumns(db).refClosureJson,
          triggerContextJson: taskReadColumns(db).triggerContextJson,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
    },
    syncPreviewReads: () => createWorkflowSyncPreviewReads(db),
  })
}

/**
 * The continuation's workspace effects (HEAD's rollback target loader: no database handle on the target). RFC-725: the
 * snapshot check and the rollback run on the deployment's workspace git operations.
 */
export function createTaskRouteContinuationEffects(
  db: PersistenceDb,
  git: WorkspaceGitOperations,
): TaskRouteContinuationEffects {
  return Object.freeze<TaskRouteContinuationEffects>({
    loadRollbackTarget: (taskId) =>
      loadRollbackTargetFrom(new DrizzleTaskRollbackQueries(db), taskId),
    checkRollbackBaseline: (target, run) =>
      rollbackNodeRunWorktrees(target, run.rollback, { checkOnly: true }, log, git),
    killRunProcessTree: (run) => killStaleRunProcessTree(run),
    rollbackRunWorktrees: (target, run) =>
      rollbackNodeRunWorktrees(target, run.rollback, {}, log, git),
  })
}

/** The whole store the task route commands take (bound to one root handle). */
export function createTaskRouteCommandStore(
  dependencies: Readonly<{
    db: PersistenceDb
    createWorkflowExecutionQueries: WorkflowExecutionQueriesFactory
    historyRestrictions: HistoryRestrictionPort
    loadTask: TaskRouteCommandReads['loadTask']
    workflowIdentity: TaskRouteCommandReads['workflowIdentity']
    /** RFC-725: the deployment's workspace git operations (the retry's and the sync's node rollback). */
    workspaceGitOperations: WorkspaceGitOperations
  }>,
): TaskRouteCommandStore {
  return Object.freeze<TaskRouteCommandStore>({
    transactions: createTaskRouteCommandTransactions(dependencies),
    reads: createTaskRouteCommandReads(dependencies),
    continuation: createTaskRouteContinuationEffects(
      dependencies.db,
      dependencies.workspaceGitOperations,
    ),
    publishAfterCommit: (eventRefs) =>
      publishCommittedEventsAfterCommit(dependencies.db, eventRefs),
  })
}
