// RFC-692 (RFC-294 S15 batch 8) — the task cancel's persistence adapters (`application/ports/taskCancel.ts`; the use case
// is `application/taskCancel.ts`), moved from `infrastructure/childTaskLifecycleParticipant.ts` (HEAD 1ac7db6):
//   · the review mutation slot: the application's queue's synchronous reservation (`reviewMutationQueue.reserve`, RFC-711);
//   · the reads on the root handle: the prune source and the session's prune policy (fail-open);
//   · the runner: forwards, inline, to HEAD's primitive (`withSerializableTaskExecution`) and opens the session on its
//     transaction; each session member is one statement (or one write protocol call) of HEAD's callback, verbatim;
//   · the stop surface is the task driver registry itself, the ownership port is the session persistence's, and the
//     publication hands committed events to the after-commit pump on the root handle.
// It decides nothing: no business error is built or thrown here (the node-run write protocol refuses a moved run itself,
// as in HEAD).
import { CANCELABLE_TASK_STATUSES, allowedFromStatusesForEvent } from '@agent-workflow/shared'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type {
  TaskCancelDependencies,
  TaskCancelLifecycleTransitionEvent,
  TaskCancelReads,
  TaskCancelSession,
  TaskCancelStopPort,
  TaskCancelTransactions,
} from '../application/ports/taskCancel'
import type { TaskExecutionPersistence } from '../application/ports/taskExecutionPersistence'
import { compareAndWriteNodeRunInTx } from './nodeRunWriteProtocol'
import type { TaskReviewMutationQueueInstance } from './reviewMutationQueue'
import { terminalizeTaskExecutionIntentsInTx } from './taskExecutionIntentTerminalPersistence'
import type { ProviderTaskExecutionModule } from './taskExecutionModule'
import {
  appendTaskLifecycleTransitionCommittedEvent,
  type TaskLifecycleTransitionCommittedEventInput,
} from './taskLifecycleCommittedEvents'
import { withSerializableTaskExecution } from './taskLifecycleTransaction'
import { taskReadColumns } from './taskRepositorySql'
import { resolveTerminalWorkspacePruneDecision } from './terminalWorkspacePrune'

const NODE_CANCELABLE_STATUSES = allowedFromStatusesForEvent({ kind: 'mark-canceled' })

// The port's lifecycle event and the write protocol's input are the same shape, both ways.
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const lifecycleEventShape: Mutual<
  TaskCancelLifecycleTransitionEvent,
  Omit<
    TaskLifecycleTransitionCommittedEventInput,
    'sourceTerminationEffectRef' | 'continuationHandoff'
  >
> = true
void lifecycleEventShape

/** The cancel's statements on its serializable transaction. Reads hand back the pending query (it runs when awaited). */
export function createTaskCancelSession(tx: PersistenceTx): TaskCancelSession {
  return Object.freeze<TaskCancelSession>({
    findTask(taskId) {
      const { tasks } = tablesOf(tx)
      return tx
        .select({
          status: tasks.status,
          lifecycleEventRevision: tasks.lifecycleEventRevision,
          errorSummary: tasks.errorSummary,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
    },
    stampCascadeOrigin(taskId, errorMessage) {
      const { tasks } = tablesOf(tx)
      return tx
        .update(tasks)
        .set({ errorMessage })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, 'canceled')))
    },
    findOwner(taskId) {
      const { taskExecutionOwners } = tablesOf(tx)
      return tx.select().from(taskExecutionOwners).where(eq(taskExecutionOwners.taskId, taskId))
    },
    revokeOwner(owner, updatedAt) {
      const { taskExecutionOwners } = tablesOf(tx)
      return tx
        .update(taskExecutionOwners)
        .set({
          state: 'revoked',
          revision: owner.revision + 1,
          recoveryCode: 'terminal-control-cancel',
          updatedAt,
        })
        .where(
          and(
            eq(taskExecutionOwners.taskId, owner.taskId),
            eq(taskExecutionOwners.ownerId, owner.ownerId),
            eq(taskExecutionOwners.daemonGeneration, owner.daemonGeneration),
            eq(taskExecutionOwners.epoch, owner.epoch),
            eq(taskExecutionOwners.revision, owner.revision),
            eq(taskExecutionOwners.state, 'claimed'),
          ),
        )
        .returning({ revision: taskExecutionOwners.revision })
    },
    cancelStatus(input) {
      const { tasks } = tablesOf(tx)
      const prune = input.prune
      return tx
        .update(tasks)
        .set({
          status: 'canceled',
          finishedAt: input.now,
          errorSummary: input.errorSummary,
          errorMessage: input.errorMessage,
          ...(prune.prune
            ? { workspacePruningAt: input.now, workspacePruneCause: prune.cause }
            : {}),
          lifecycleEventRevision: input.lifecycleEventRevision,
        })
        .where(
          and(
            eq(tasks.id, input.taskId),
            eq(tasks.status, input.from),
            // 认领是**一次性**的：已经有人盖过就别再盖（与写序列的守卫逐字同形）。
            ...(prune.prune
              ? [
                  isNull(tasks.workspacePruningAt),
                  isNull(tasks.workspacePruneCause),
                  isNull(tasks.workspacePrunedAt),
                ]
              : []),
          ),
        )
        .returning({ id: tasks.id })
    },
    listCancelableRuns(taskId) {
      const { nodeRuns } = tablesOf(tx)
      return tx
        .select({ id: nodeRuns.id, nodeId: nodeRuns.nodeId, status: nodeRuns.status })
        .from(nodeRuns)
        .where(and(eq(nodeRuns.taskId, taskId), inArray(nodeRuns.status, NODE_CANCELABLE_STATUSES)))
    },
    cancelRun(run, finishedAt, errorMessage) {
      const { nodeRuns } = tablesOf(tx)
      return compareAndWriteNodeRunInTx(tx, run.id, eq(nodeRuns.status, run.status), {
        status: 'canceled',
        finishedAt,
        errorMessage,
      })
    },
    terminalizeIntents(input) {
      return terminalizeTaskExecutionIntentsInTx(tx, input)
    },
    listCancelableChildren(taskId) {
      const { tasks } = tablesOf(tx)
      return tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.parentTaskId, taskId), inArray(tasks.status, CANCELABLE_TASK_STATUSES)))
    },
    appendLifecycleTransition(input) {
      return appendTaskLifecycleTransitionCommittedEvent(tx, input)
    },
  })
}

/** The cancel's runner: forwards inline to HEAD's serializable primitive and opens the session on its transaction. */
export function createTaskCancelTransactions(db: PersistenceDb): TaskCancelTransactions {
  return Object.freeze<TaskCancelTransactions>({
    serializable: <T>(body: (session: TaskCancelSession) => Promise<T>): Promise<T> =>
      withSerializableTaskExecution(db, async (tx) => body(createTaskCancelSession(tx))),
  })
}

/** The cancel's reads on the root handle (before its slot is entered). */
export function createTaskCancelReads(
  db: PersistenceDb,
  persistence: Pick<TaskExecutionPersistence, 'terminalWorkspacePrune'>,
): TaskCancelReads {
  return Object.freeze<TaskCancelReads>({
    pruneSource(taskId) {
      const { tasks } = tablesOf(db)
      return db
        .select({
          spaceKind: taskReadColumns(db).spaceKind,
          workspacePruningAt: tasks.workspacePruningAt,
          workspacePruneCause: tasks.workspacePruneCause,
          workspacePrunedAt: tasks.workspacePrunedAt,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
    },
    pruneDecision(candidate) {
      // RFC-534: the session's policy, carried by its Task Execution persistence.
      return resolveTerminalWorkspacePruneDecision(
        persistence.terminalWorkspacePrune,
        candidate,
        'canceled',
      )
    },
  })
}

/**
 * RFC-692 —— the cancel's dependencies on one root handle: the review mutation slot, the reads, the runner, the task
 * driver registry's stop surface (⚠️ the **task driver** registry — `taskExecutionModule.runtimeRegistry` — not the
 * runtime profile registry of `platform/runtime-registry`), the session persistence's ownership port and the
 * publication.
 */
export function createTaskCancelDependencies(
  input: Readonly<{
    db: PersistenceDb
    persistence: TaskExecutionPersistence
    stop: ProviderTaskExecutionModule['runtimeRegistry']
    /** RFC-711: the application's review mutation queue (its synchronous reservation is the cancel's slot). */
    reviewMutationQueue: Pick<TaskReviewMutationQueueInstance, 'reserve'>
  }>,
): TaskCancelDependencies {
  const stop: TaskCancelStopPort = input.stop
  return Object.freeze<TaskCancelDependencies>({
    slots: { reserve: input.reviewMutationQueue.reserve },
    reads: createTaskCancelReads(input.db, input.persistence),
    transactions: createTaskCancelTransactions(input.db),
    stop,
    ownership: input.persistence.ownership,
    publishAfterCommit: (eventRefs) => publishCommittedEventsAfterCommit(input.db, eventRefs),
  })
}
