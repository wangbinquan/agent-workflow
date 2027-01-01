// Where the runs of a task are, and what they have read: what the question board and a returned review go by when they ask
// for a rerun.
import type { TaskNodeRunReads } from '@/modules/task-execution/public/types'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TaskRunPlace } from '../application/ports/taskQuestionBoard'
import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'

export function readTaskRunPlaces(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  taskId: string,
): Promise<readonly TaskRunPlace[]> {
  return taskRunPlaces(taskExecutionParticipants.createNodeRunQueries(db), taskId)
}

/** The same with the reads of a transaction that has begun already. */
export function taskRunPlaces(
  nodeRuns: TaskNodeRunReads,
  taskId: string,
): Promise<readonly TaskRunPlace[]> {
  return nodeRuns.listFields({ taskId }, [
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
