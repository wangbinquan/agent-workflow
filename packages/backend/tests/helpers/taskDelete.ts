// RFC-692 (RFC-294 S15 batch 8) — the task deletion with HEAD 1ac7db6's signature (`deleteTask(db, taskId, options)` of the
// deleted `infrastructure/taskDelete.ts`), for the suites that drive it directly. It builds the production dependencies
// (`createTaskDeletionDependencies`, the composition root's factory) and runs the application's use case.
import { deleteTask as deleteTaskUseCase } from '@/modules/task-execution/application/taskDeletion'
import type { TaskDeletionResult } from '@/modules/task-execution/application/ports/taskDeletion'
import type { TaskDeletionCollaborationInTx } from '@/modules/task-execution/application/ports/taskDeletionCollaboration'
import type { TaskDeletionEffects } from '@/modules/task-execution/application/ports/taskDeletionContentEffects'
import type { TaskExecutionPermits } from '@/modules/task-execution/application/ports/taskExecutionPermits'
import type { ActiveTaskExecutionParticipant } from '@/modules/task-execution/application/ports/taskExecutionRuntimeParticipants'
import type { TaskDeletionObservationPort } from '@/modules/task-execution/application/ports/taskStatisticsProjection'
import type { TasksListRealtimeTopic } from '@/modules/task-execution/infrastructure/realtimeTopics'
import { createTaskDeletionDependencies } from '@/modules/task-execution/infrastructure/taskDeletionStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

/** Hard-delete a terminal task (HEAD's signature and options). */
export async function deleteTask(
  db: PersistenceDb,
  taskId: string,
  options: Readonly<{
    executionPermits: TaskExecutionPermits
    activity: ActiveTaskExecutionParticipant
    /** RFC-526: the deployment's deletion effects (required; the daemon gives its selection's). */
    effects: TaskDeletionEffects
    collaboration: TaskDeletionCollaborationInTx
    /** RFC-671: the application's tasks-list topic; the `task.deleted` frames go there after the cleanup. */
    tasksList: TasksListRealtimeTopic
    /** RFC-633 §7.2: the run statistics projection's half of the deletion (absent: none). */
    observation?: TaskDeletionObservationPort
  }>,
): Promise<TaskDeletionResult> {
  return await deleteTaskUseCase(
    createTaskDeletionDependencies({
      db,
      executionPermits: options.executionPermits,
      activity: options.activity,
      effects: options.effects,
      collaboration: options.collaboration,
      tasksList: options.tasksList,
      ...(options.observation === undefined ? {} : { observation: options.observation }),
    }),
    taskId,
  )
}
