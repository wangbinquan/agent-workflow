// RFC-692 (RFC-294 S15 batch 8) — the task deletion's store (`application/ports/taskDeletion.ts`; the use case is
// `application/taskDeletion.ts`), moved from `infrastructure/taskDelete.ts` (HEAD 1ac7db6, deleted):
//   · on the root handle: the deletion's reads (`createTaskDeletionQueries`), the terminal maintenance claims
//     (`DrizzleTerminalMaintenancePersistence`), the after-commit statistics notice, the best-effort disk cleanup
//     (`cleanupDeletedTaskResources`) and the `task.deleted` frames on the application's tasks-list topic;
//   · the transaction: forwards, inline, to HEAD's primitive (`databaseSessionFor(db).transaction`; SQLite replays the
//     callback on writer contention, PostgreSQL does not replay) and opens the session on it — the claim check and
//     finalisation (the claim protocol), the deletion participant and collaboration's half (built where HEAD built
//     them) and the statistics projection's half (present only when the deployment binds one).
// It decides nothing: no business error is built or thrown here (the claim protocol refuses a moved claim itself).
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import type {
  TaskDeletionDependencies,
  TaskDeletionSession,
  TaskDeletionStore,
} from '../application/ports/taskDeletion'
import type { TaskDeletionCollaborationInTx } from '../application/ports/taskDeletionCollaboration'
import type { TaskDeletionEffects } from '../application/ports/taskDeletionContentEffects'
import type { TaskExecutionPermits } from '../application/ports/taskExecutionPermits'
import type { ActiveTaskExecutionParticipant } from '../application/ports/taskExecutionRuntimeParticipants'
import type { TaskDeletionObservationPort } from '../application/ports/taskStatisticsProjection'
import type { TasksListRealtimeTopic } from './realtimeTopics'
import { createTaskDeletionParticipantInTx } from './taskDeletionParticipant'
import { createTaskDeletionQueries } from './taskDeletionQueries'
import { cleanupDeletedTaskResources } from './taskDeleteRecovery'
import {
  assertTerminalMaintenanceClaimTx,
  transitionTerminalMaintenanceClaimTx,
} from './terminalMaintenanceClaim'
import { DrizzleTerminalMaintenancePersistence } from './terminalMaintenancePersistence'

/** The deletion's calls on its transaction. */
export function createTaskDeletionSession(
  tx: PersistenceTx,
  collaboration: TaskDeletionCollaborationInTx,
  observation: TaskDeletionObservationPort | undefined,
): TaskDeletionSession {
  return Object.freeze<TaskDeletionSession>({
    assertClaim(claim) {
      return assertTerminalMaintenanceClaimTx(tx, { claim, expectedState: 'io-complete' })
    },
    participants() {
      return {
        deletion: createTaskDeletionParticipantInTx(tx),
        collaboration: collaboration(tx),
      }
    },
    ...(observation === undefined
      ? {}
      : { observeDeleted: (input) => observation.deletedInTx(tx, input) }),
    finalizeClaim(claim, now) {
      return transitionTerminalMaintenanceClaimTx(tx, { claim, to: 'db-finalized', now })
    },
  })
}

/** The deletion's store on one root handle. */
export function createTaskDeletionStore(
  input: Readonly<{
    db: PersistenceDb
    /** RFC-476: collaboration's in-transaction deletion participant, injected by the composition root. */
    collaboration: TaskDeletionCollaborationInTx
    /** RFC-671: the application's tasks-list topic; the `task.deleted` frames go there after the cleanup. */
    tasksList: TasksListRealtimeTopic
    /** RFC-633 §7.2: the run statistics projection's half of the deletion (absent: none). */
    observation?: TaskDeletionObservationPort
  }>,
): TaskDeletionStore {
  const { db, collaboration, tasksList, observation } = input
  return Object.freeze<TaskDeletionStore>({
    queries: () => createTaskDeletionQueries(db),
    maintenance: () => new DrizzleTerminalMaintenancePersistence(db),
    transaction: <T>(body: (session: TaskDeletionSession) => Promise<T>): Promise<T> =>
      databaseSessionFor(db).transaction(async (tx) =>
        body(createTaskDeletionSession(tx, collaboration, observation)),
      ),
    afterDeletedCommit(taskIds) {
      observation?.afterDeletedCommit(taskIds)
    },
    cleanup: (plan, effects) => cleanupDeletedTaskResources(plan, effects),
    announceDeleted(audience) {
      tasksList.publish(
        { type: 'task.deleted', taskId: audience.taskId },
        {
          kind: 'task.deleted-audience',
          taskId: audience.taskId,
          visibleUserIds: audience.visibleUserIds,
        },
      )
    },
  })
}

/** RFC-692 —— the deletion's dependencies (the route operations' `delete`, bound by the composition root). */
export function createTaskDeletionDependencies(
  input: Readonly<{
    db: PersistenceDb
    executionPermits: TaskExecutionPermits
    activity: ActiveTaskExecutionParticipant
    /** RFC-526: the deployment's deletion effects (required; the daemon gives its selection's). */
    effects: TaskDeletionEffects
    collaboration: TaskDeletionCollaborationInTx
    tasksList: TasksListRealtimeTopic
    observation?: TaskDeletionObservationPort
  }>,
): TaskDeletionDependencies {
  return Object.freeze<TaskDeletionDependencies>({
    store: createTaskDeletionStore(input),
    executionPermits: input.executionPermits,
    activity: input.activity,
    effects: input.effects,
  })
}
