// Where the runs of a task are, and what they have read: what the question board and a returned review go by when they ask
// for a rerun.
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskRunPlace } from '../application/ports/taskQuestionBoard'
import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'

export function readTaskRunPlaces(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
): Promise<readonly TaskRunPlace[]> {
  return taskExecutionParticipants
    .createNodeRunQueries(db)
    .listFields({ taskId }, [
      'id',
      'seq',
      'nodeId',
      'status',
      'containerRunId',
      'iteration',
      'parentNodeRunId',
      'wrapperProgressJson',
      'rerunCause',
      'mergeState',
      'supersededByReview',
      'consumedUpstreamRunsJson',
    ])
}
